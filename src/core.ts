/**
 * The HTTP side both clients share: sign-in headers, version pinning, errors, retries, paging and job
 * polling. AdminClient and GatewayClient (generated from the APIs' contracts) are thin: each method names
 * its address and arguments and hands them to BaseClient.call here.
 */

import { BearerAuth, KeyCredentials, credentialsFrom, uriEncode, type SignInOptions } from "./auth.ts";

export const VERSION_HEADER = "Metric-Sensei-Version";
export const CLIENT_HEADER = "Metric-Sensei-Client";
export const IDEMPOTENCY_HEADER = "Idempotency-Key";
/** The version of this package. */
export const SDK_VERSION = "2026.1205.16";
/** Never wait longer than this for one retry, whatever Retry-After says. */
const MAX_RETRY_WAIT_MS = 60_000;

/**
 * How to make a client. Sign in with `keyId` and `secret` (an API key: the secret is swapped for a short-lived
 * token that renews itself), add `signRequests: true` to sign every request instead, or pass a `token`. With
 * none of them, METRICSENSEI_KEY_ID and METRICSENSEI_SECRET (or METRICSENSEI_TOKEN) are read from the
 * environment.
 */
export interface ClientOptions extends SignInOptions {
  /** The client whose data you want (gateway only; may be left out with a key limited to one client). */
  client?: string;
  /** The API's address, if not production (for example the stage address). */
  baseUrl?: string;
  /**
   * The API version to pin, a date that the API still serves (its /versions address lists them). Left
   * out: the version this SDK was generated for. null: follow the latest.
   */
  version?: string | null;
  /** How many times a call is tried again after a retryable error (default 2). */
  maxRetries?: number;
  /** Milliseconds to wait for each answer (default 30000). */
  timeoutMs?: number;
  /** The fetch to use (default: the global one). Tests pass a fake. */
  fetch?: typeof fetch;
  /** Added to the User-Agent header. */
  userAgent?: string;
  /** How to wait between tries (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
}

/** Per-call options. */
export interface RequestOptions {
  /** Your own key for a safe retry of a create or a send (a new one is made when left out). */
  idempotencyKey?: string;
  /** Cancels the call. */
  signal?: AbortSignal;
}

/** How one operation is sent: which arguments go where. Written by the generator. */
export interface OperationSpec {
  method: string;
  path: string;
  /** Names of the arguments in the address. */
  pathParams?: readonly string[];
  /** Names of the arguments in the query string. */
  query?: readonly string[];
  /** Names of the arguments sent as headers. */
  headers?: readonly string[];
  /** Names of the arguments that are fields of the JSON body. */
  body?: readonly string[];
  /** True when the argument `body` is the whole JSON body. */
  wholeBody?: boolean;
  /** True when the argument `extraBody` holds further fields of the body. */
  extraBody?: boolean;
  /** True for a create or a send: it carries an Idempotency-Key. */
  takesKey?: boolean;
}

/** What each generated client tells the base: its API's address and version. */
export interface ApiDefaults {
  baseUrl: string;
  version: string;
  /** True for the gateway: it takes the Metric-Sensei-Client header. */
  sendsClient: boolean;
}

/** The shared job object of operations whose work carries on after the answer. */
export interface Job {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  status_url: string;
  result_url: string;
  [key: string]: unknown;
}

/** Hosts a plain http:// address may name: a test server on this computer, which nobody else can listen in on. */
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/**
 * The address itself when it is https:// (or http:// on this computer); otherwise a TypeError, because a plain
 * http address would send the token and every answer unencrypted.
 */
export function httpsOnly(url: string): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (parsed && parsed.hostname && (parsed.protocol === "https:" || (parsed.protocol === "http:" && LOCAL_HOSTS.includes(parsed.hostname)))) {
    return url;
  }
  throw new TypeError(`The API address must start with https:// (got ${JSON.stringify(url)}).`);
}

/** Error codes after which one more try signed in afresh can work: a token the API no longer knows. */
const RENEW_CODES = ["unauthorized"];
/** ... and a signed request the API saw before (it is signed again). */
const RESIGN_CODES = ["replayed_request"];

/** Every error this SDK throws. */
export class MetricSenseiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The API could not be reached (no network, DNS, a timeout), after the retries. */
export class ApiConnectionError extends MetricSenseiError {}

/**
 * The API answered with an error. Both APIs answer every failure with one object,
 * {"error": {code, message, request_id, field, retryable, provider_status}}; its fields are here.
 */
export class ApiError extends MetricSenseiError {
  /** The HTTP status. */
  readonly status: number;
  /** The stable machine code (not_found, rate_limited ...). */
  readonly code: string;
  /** Identifies the call if you contact support. */
  readonly requestId: string | undefined;
  /** The argument that is wrong, when there is one. */
  readonly field: string | undefined;
  /** Whether sending the same call again later can work. */
  readonly retryable: boolean;
  /** The HTTP status of the outside provider that refused, when one did. */
  readonly providerStatus: number | undefined;
  /** The whole answer (some errors carry more beside `error`). */
  readonly body: unknown;
  /** The answer's headers, names in lower case. */
  readonly headers: Record<string, string>;

  constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
    // The token address answers in OAuth's own shape: {"error": "invalid_client", "error_description": ...}.
    const oauth: Record<string, unknown> | undefined =
      isRecord(body) && typeof body.error === "string" ? { code: body.error, message: body.error_description } : undefined;
    const found: Record<string, unknown> = oauth ?? (isRecord(body) && isRecord(body.error) ? body.error : {});
    const code = typeof found.code === "string" && found.code ? found.code : "http_error";
    const text = typeof found.message === "string" && found.message ? found.message : `The API answered HTTP ${status}.`;
    super(`${code} (${status}): ${text}`);
    this.status = status;
    this.code = code;
    this.requestId =
      typeof found.request_id === "string" && found.request_id ? found.request_id : headers["metric-sensei-request-id"];
    this.field = typeof found.field === "string" ? found.field : undefined;
    this.retryable = found.retryable === true;
    this.providerStatus = typeof found.provider_status === "number" ? found.provider_status : undefined;
    this.body = body;
    this.headers = headers;
  }

  /** Seconds to wait before the next call, from the Retry-After header (undefined without one). */
  get retryAfter(): number | undefined {
    const asked = Number.parseFloat(this.headers["retry-after"] ?? "");
    return Number.isFinite(asked) ? asked : undefined;
  }
}

/** 400: a missing or wrong argument (see `field`), a bad cursor, an unknown version. */
export class BadRequestError extends ApiError {}
/**
 * 401: no token, or it is wrong, expired or revoked; a key ID and secret that don't match (invalid_client); a
 * suspended (key_suspended), expired (key_expired) or retired (key_retired) key; a bad signature (bad_signature).
 */
export class AuthenticationError extends ApiError {}
/** 402: a charge failed or the client's services are paused. */
export class PaymentRequiredError extends ApiError {}
/**
 * 403: your role or a read-only token doesn't allow this; the key isn't allowed from this address
 * (ip_not_allowed); the client takes only signed requests (signature_required).
 */
export class PermissionDeniedError extends ApiError {}
/** 404: no such client, record, tool or address. */
export class NotFoundError extends ApiError {}
/** 409: a conflict, for example an idempotency key reused with other input. */
export class ConflictError extends ApiError {}
/** 429: too many calls; `retryAfter` says how long to wait. */
export class RateLimitError extends ApiError {}
/** 5xx: the API or an outside provider failed; usually worth trying again later. */
export class ServerError extends ApiError {}

/** Background work ended with the status "failed". `job` is the job object as last read. */
export class JobFailedError extends MetricSenseiError {
  readonly job: Job;
  constructor(job: Job) {
    super(`Job ${job.id} failed.`);
    this.job = job;
  }
}

/** Background work was still going when the wait ran out. `job` is the job object as last read. */
export class JobTimeoutError extends MetricSenseiError {
  readonly job: Job;
  constructor(job: Job) {
    super(`Job ${job.id} is still ${job.status}.`);
    this.job = job;
  }
}

/** The right ApiError subclass for an error answer. */
export function errorFor(status: number, body: unknown, headers: Record<string, string>): ApiError {
  switch (status) {
    case 400:
      return new BadRequestError(status, body, headers);
    case 401:
      return new AuthenticationError(status, body, headers);
    case 402:
      return new PaymentRequiredError(status, body, headers);
    case 403:
      return new PermissionDeniedError(status, body, headers);
    case 404:
      return new NotFoundError(status, body, headers);
    case 409:
      return new ConflictError(status, body, headers);
    case 429:
      return new RateLimitError(status, body, headers);
    default:
      return status >= 500 ? new ServerError(status, body, headers) : new ApiError(status, body, headers);
  }
}

/** True for a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What every client does the same way. Use AdminClient or GatewayClient, not this. */
export class BaseClient {
  /** The client whose data the gateway reads. */
  readonly client: string | undefined;
  /** The API's address. */
  readonly baseUrl: string;
  /** The pinned API version (null: the latest). */
  readonly version: string | null;
  protected readonly options: ClientOptions;
  /** How this client signs in (never shows a secret or a token). */
  readonly credentials: KeyCredentials | BearerAuth;
  private readonly sendsClient: boolean;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ClientOptions, defaults: ApiDefaults) {
    this.credentials = credentialsFrom(options ?? {});
    // The secret and token live only inside `credentials`, so logging a client never shows them.
    const { token: _token, keyId: _keyId, secret: _secret, ...kept } = options ?? {};
    this.options = kept;
    this.client = options.client;
    this.baseUrl = httpsOnly((options.baseUrl ?? defaults.baseUrl).replace(/\/+$/, ""));
    this.version = options.version === undefined ? defaults.version : options.version;
    this.sendsClient = defaults.sendsClient;
    this.maxRetries = options.maxRetries ?? 2;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** The User-Agent header: this package and its version, then yours. */
  private agent(): string {
    const agent = `metricsensei-js/${SDK_VERSION}`;
    return this.options.userAgent ? `${agent} ${this.options.userAgent}` : agent;
  }

  /**
   * The headers every call carries apart from the sign-in (added for each try by `signedIn`): the pinned
   * version, the client, who is calling.
   */
  private baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": this.agent() };
    if (this.version) headers[VERSION_HEADER] = this.version;
    if (this.sendsClient && this.client) headers[CLIENT_HEADER] = this.client;
    return headers;
  }

  /**
   * Run one operation and return its answer (parsed JSON; undefined when there is no content).
   * Arguments that are undefined are left out; null is sent as JSON null. A create or a send gets an
   * Idempotency-Key (yours or a new one), the same for every try, so a retry is never done twice.
   */
  protected async call<T>(spec: OperationSpec, params: object = {}, options: RequestOptions = {}): Promise<T> {
    const given = params as Record<string, unknown>;
    let path = spec.path;
    for (const name of spec.pathParams ?? []) {
      const value = given[name];
      if (value === undefined || value === null || String(value) === "") {
        throw new TypeError(`${name} is required.`);
      }
      path = path.replace(`{${name}}`, encodeURIComponent(String(value)));
    }
    const search = new URLSearchParams();
    for (const name of spec.query ?? []) addQuery(search, name, given[name]);
    const headers = this.baseHeaders();
    for (const name of spec.headers ?? []) {
      if (given[name] !== undefined) headers[name] = String(given[name]);
    }
    let body: string | undefined;
    if (spec.wholeBody) {
      if (given.body !== undefined) body = JSON.stringify(given.body);
    } else if (spec.body || spec.extraBody) {
      const payload: Record<string, unknown> = spec.extraBody && isRecord(given.extraBody) ? { ...given.extraBody } : {};
      for (const name of spec.body ?? []) {
        if (given[name] !== undefined) payload[name] = given[name];
      }
      body = JSON.stringify(payload);
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (spec.takesKey) headers[IDEMPOTENCY_HEADER] = options.idempotencyKey ?? crypto.randomUUID();
    // Signed requests write the query exactly as the signature reads it (%20, never +), so what is sent is
    // byte for byte what was signed.
    const signing = this.credentials instanceof KeyCredentials && this.credentials.signs;
    const query = signing
      ? Array.from(search, ([name, value]) => `${uriEncode(name)}=${uriEncode(value)}`).join("&")
      : search.toString();
    const url = this.baseUrl + path + (query ? `?${query}` : "");
    return (await this.send(spec.method, url, headers, body, options.signal)) as T;
  }

  /**
   * Send a request, trying again after retryable errors, and return the parsed answer. Tried again: an
   * answer whose error says retryable, a 429, a 502, 503 or 504, and a request that got no answer. The
   * wait is the Retry-After header when there is one, else it doubles from half a second.
   */
  private async send(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let renewed = false;
    // A PATCH may add to what is there: without an Idempotency-Key one that may have run is never sent again,
    // only one a 429 turned away (nothing was done).
    const guarded =
      method.toUpperCase() !== "PATCH" || Object.keys(headers).some((name) => name.toLowerCase() === "idempotency-key");
    for (let attempt = 0; ; attempt += 1) {
      const { token, sent } = await this.signedIn(method, url, headers, body);
      let answer: Response;
      try {
        answer = await this.fetchOnce(method, url, sent, body, signal);
      } catch (cause) {
        if (signal?.aborted) throw cause; // the caller cancelled: not a failure to retry
        if (attempt >= this.maxRetries || !guarded) {
          throw new ApiConnectionError(cause instanceof Error ? cause.message : String(cause));
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }
      const { parsed, lowered } = await read(answer);
      if (answer.status >= 200 && answer.status < 300) return parsed;
      const error = errorFor(answer.status, parsed, lowered);
      if (!renewed && this.again(error, token)) {
        renewed = true;
        attempt -= 1; // signing in again is not one of the retries
        continue;
      }
      const again = guarded ? error.retryable || [429, 502, 503, 504].includes(error.status) : error.status === 429;
      if (attempt >= this.maxRetries || !again) throw error;
      const asked = error.retryAfter;
      await this.sleep(asked === undefined ? backoffMs(attempt) : Math.max(0, Math.min(asked * 1000, MAX_RETRY_WAIT_MS)));
    }
  }

  /** One fetch with the client's timeout (and the caller's signal). */
  private fetchOnce(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    const doFetch = this.options.fetch ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return doFetch(url, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  /**
   * One try's headers with its sign-in: a bearer token (the fixed one, the kept short-lived one, or a new one
   * swapped for the secret), or a fresh SigV4 signature. `token` is what was used, so a refusal forgets it.
   */
  private async signedIn(
    method: string,
    url: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<{ token: string | undefined; sent: Record<string, string> }> {
    const auth = this.credentials;
    if (auth instanceof KeyCredentials && auth.signs) return { token: undefined, sent: await auth.sign(method, url, headers, body) };
    const token = auth instanceof KeyCredentials ? await auth.token(() => this.exchange(auth)) : await auth.token();
    return { token, sent: { ...headers, Authorization: `Bearer ${token}` } };
  }

  /**
   * True when `error` says the sign-in, not the request, was the trouble and one more try signed in afresh can
   * work. A short-lived token is forgotten so the next try gets a new one.
   */
  private again(error: ApiError, token: string | undefined): boolean {
    const auth = this.credentials;
    if (!(auth instanceof KeyCredentials)) return false;
    if (auth.signs) return RESIGN_CODES.includes(error.code);
    if (!RENEW_CODES.includes(error.code)) return false;
    auth.forget(token);
    return true;
  }

  /**
   * Swap the secret for a short-lived token: the answer of POST /oauth/token (tried again after no answer, a
   * 429 or a 5xx; a refused secret throws AuthenticationError at once).
   */
  private async exchange(auth: KeyCredentials): Promise<unknown> {
    const request = auth.exchangeRequest(this.baseUrl, this.agent());
    for (let attempt = 0; ; attempt += 1) {
      let answer: Response;
      try {
        answer = await this.fetchOnce("POST", request.url, request.headers, request.body);
      } catch (cause) {
        if (attempt >= this.maxRetries) {
          throw new ApiConnectionError(cause instanceof Error ? cause.message : String(cause));
        }
        await this.sleep(backoffMs(attempt));
        continue;
      }
      const { parsed, lowered } = await read(answer);
      if (answer.status >= 200 && answer.status < 300) return parsed;
      const error = errorFor(answer.status, parsed, lowered);
      const again = error.retryable || [429, 502, 503, 504].includes(error.status);
      if (attempt >= this.maxRetries || !again) throw error;
      const asked = error.retryAfter;
      await this.sleep(asked === undefined ? backoffMs(attempt) : Math.max(0, Math.min(asked * 1000, MAX_RETRY_WAIT_MS)));
    }
  }

  /**
   * GET an address the API gave us (a job's status_url), which must be on this API's host: the token is
   * never sent anywhere else.
   */
  private async getUrl(url: string): Promise<unknown> {
    const origin = new URL(this.baseUrl).origin;
    const target = new URL(url, origin);
    if (target.origin !== origin) {
      throw new TypeError(`${url} is not on ${origin}; refusing to send the token there.`);
    }
    return this.send("GET", target.toString(), this.baseHeaders(), undefined);
  }

  /**
   * Every item of a list, fetching page after page (cursor in, next_cursor out). `key` is the answer's
   * field that holds the items; when the contract doesn't say, it is the one field that is a list.
   */
  protected async *paginate<Item>(
    fetchPage: (params: any) => Promise<unknown>,
    key: string | null,
    params: object = {},
  ): AsyncGenerator<Item, void, undefined> {
    let cursor: string | undefined;
    for (;;) {
      const page = await fetchPage(cursor === undefined ? params : { ...params, cursor });
      if (!isRecord(page)) return;
      const items = page[key ?? listField(page)];
      if (Array.isArray(items)) yield* items as Item[];
      const next = page.next_cursor;
      if (typeof next !== "string" || !next || page.has_more === false) return;
      cursor = next;
    }
  }

  /**
   * Wait for background work to finish and return its job object. Operations that start work which
   * carries on after the answer (a report run, an import, a site audit) answer {job: {id, status,
   * status_url, result_url}}. Pass that answer (or the job itself); status_url is read every
   * pollIntervalMs until the status is done or failed. Throws JobFailedError on failed (unless
   * throwOnFailure is false) and JobTimeoutError after timeoutMs. Read the result with jobResult.
   */
  async waitForJob(
    answer: object,
    options: { timeoutMs?: number; pollIntervalMs?: number; throwOnFailure?: boolean } = {},
  ): Promise<Job> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const pollIntervalMs = options.pollIntervalMs ?? 2_000;
    let job = jobOf(answer);
    let waited = 0;
    while (job.status !== "done" && job.status !== "failed") {
      if (waited >= timeoutMs) throw new JobTimeoutError(job);
      await this.sleep(pollIntervalMs);
      waited += pollIntervalMs;
      const latest = await this.getUrl(job.status_url);
      const found = isRecord(latest) ? latest.job : undefined;
      if (!isRecord(found)) {
        // The status address says no work is running any more: nothing left to wait for.
        job = { ...job, status: "done" };
        break;
      }
      job = { ...job, ...found } as Job;
    }
    if (job.status === "failed" && options.throwOnFailure !== false) throw new JobFailedError(job);
    return job;
  }

  /** The result of finished background work: what its result_url answers. */
  async jobResult<T = unknown>(job: object): Promise<T> {
    return (await this.getUrl(jobOf(job).result_url)) as T;
  }
}

/** The job inside an answer (or the job itself). */
function jobOf(answer: object): Job {
  const given = answer as Record<string, unknown>;
  const job = isRecord(given.job) ? given.job : given;
  if (typeof job.status_url !== "string") throw new TypeError("This answer has no job (no status_url).");
  return job as Job;
}

/**
 * Add one query argument: left-out ones dropped, true/false as text, a list comma-joined, an object
 * spread as further arguments.
 */
function addQuery(search: URLSearchParams, name: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) search.append(name, value.map(String).join(","));
  else if (isRecord(value)) for (const [key, inner] of Object.entries(value)) addQuery(search, key, inner);
  else search.append(name, String(value));
}

/** An answer's parsed body and its headers with names in lower case. */
async function read(answer: Response): Promise<{ parsed: unknown; lowered: Record<string, string> }> {
  const lowered: Record<string, string> = {};
  answer.headers.forEach((value, name) => {
    lowered[name.toLowerCase()] = value;
  });
  return { parsed: parse(await answer.text()), lowered };
}

/** An answer's body: parsed JSON, undefined when empty, the text itself when it isn't JSON. */
function parse(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Milliseconds before the next try: 500, 1000, 2000 ... with a little spread. */
function backoffMs(attempt: number): number {
  return Math.min(MAX_RETRY_WAIT_MS, 500 * 2 ** attempt) * (1 + Math.random() / 4);
}

/** The one field of a page that is a list. */
function listField(page: Record<string, unknown>): string {
  const lists = Object.keys(page).filter((name) => Array.isArray(page[name]));
  if (lists.length !== 1) {
    throw new TypeError(`Can't tell which field holds the items (lists: ${lists.join(", ")}); page through it yourself.`);
  }
  return lists[0] as string;
}
