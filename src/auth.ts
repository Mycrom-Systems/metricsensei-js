/**
 * Signing in: a fixed token, or a key ID and secret (short-lived tokens that renew themselves, or signed
 * requests).
 *
 * - A token (`token: "..."` or a function returning one) is sent as `Authorization: Bearer ...`.
 * - A key ID and secret (the usual way): the secret is swapped at `POST /oauth/token` (OAuth 2.0 client
 *   credentials) for a token that lasts 15 to 60 minutes. It is kept in memory, renewed about a minute before
 *   it runs out, and renewed once more if the API says it is no longer valid (code `unauthorized`). The secret
 *   itself only ever goes to /oauth/token.
 * - A key ID and secret with `signRequests: true`: every try of every request is signed with Signature
 *   Version 4 (service `metricsensei`), so no reusable token travels at all. A changing request's signature
 *   works once, so a retry is always signed again.
 *
 * On Node the hashing uses Node's own `node:crypto`; elsewhere (browsers, Deno, Bun, edge workers) the Web
 * Crypto API. Keep secrets on a server: anything in a web page can be read by whoever opens it.
 */

/** The SigV4 service name both APIs check. */
export const SIGNING_SERVICE = "metricsensei";
/** The region in a signature's scope: always "metricsensei", the only one the APIs accept. */
export const DEFAULT_REGION = "metricsensei";
/** Renew a short-lived token this many milliseconds before it runs out. */
export const RENEW_BEFORE_MS = 60_000;
/** Environment variables read (on Node, Deno and Bun) when nothing else is given. */
export const ENV_KEY_ID = "METRICSENSEI_KEY_ID";
export const ENV_SECRET = "METRICSENSEI_SECRET";
export const ENV_TOKEN = "METRICSENSEI_TOKEN";
/**
 * Headers signed beside host, x-amz-date and x-amz-content-sha256 when a request carries them, so nobody on
 * the way can change which client, version or idempotency key a signed request names.
 */
const SIGNED_EXTRA = ["content-type", "idempotency-key", "metric-sensei-client", "metric-sensei-version"];

/** A fixed token, or a function that returns a fresh one for each request. */
export class BearerAuth {
  readonly signs = false;
  readonly exchanges = false;
  private readonly given: string | (() => string | Promise<string>);

  constructor(token: string | (() => string | Promise<string>)) {
    if (!token) throw new TypeError("A token is required.");
    this.given = token;
  }

  /** The token to send now. */
  async token(): Promise<string> {
    return typeof this.given === "function" ? await this.given() : this.given;
  }
}

/** How to make KeyCredentials. */
export interface KeyCredentialsOptions {
  /** Sign every request (Signature Version 4) instead of using short-lived tokens. */
  signRequests?: boolean;
  /** The region in signatures' scope (default "metricsensei", the only one the APIs accept). */
  region?: string;
  /** Renew a token this many milliseconds before it runs out (default 60000). */
  renewBeforeMs?: number;
  /** The time now in milliseconds (tests pass a fake). */
  now?: () => number;
}

/**
 * A key ID and its secret, with the short-lived token they were last swapped for. One instance can be shared
 * by several clients (MetricSensei does): they then share one token, which works on both APIs.
 */
export class KeyCredentials {
  /** The key's public ID (msk_u_... your own key, msk_s_... a server key). */
  readonly keyId: string;
  /** True when requests are signed rather than sent with a token. */
  readonly signs: boolean;
  /** True when the secret is swapped for short-lived tokens. */
  readonly exchanges: boolean;
  /** The Region named in signatures. */
  readonly region: string;
  readonly renewBeforeMs: number;
  readonly now: () => number;
  // Kept off the object's enumerable fields so logging the object never shows them.
  readonly #secret: string;
  #token: string | undefined;
  #until = 0;
  #renewing: Promise<string> | undefined;

  constructor(keyId: string, secret: string, options: KeyCredentialsOptions = {}) {
    if (!keyId || !secret) throw new TypeError("Both a key ID and its secret are required.");
    this.keyId = keyId;
    this.#secret = secret;
    this.signs = options.signRequests === true;
    this.exchanges = !this.signs;
    this.region = options.region ?? DEFAULT_REGION;
    this.renewBeforeMs = options.renewBeforeMs ?? RENEW_BEFORE_MS;
    this.now = options.now ?? Date.now;
  }

  /** Never shows the secret or the token (also what console.log and util.inspect print). */
  toString(): string {
    return `KeyCredentials(${this.keyId}${this.signs ? ", signed requests" : ""})`;
  }

  /** What JSON.stringify writes: the key ID only. */
  toJSON(): { keyId: string; signRequests: boolean } {
    return { keyId: this.keyId, signRequests: this.signs };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  /** The kept token while it has more than renewBeforeMs left, else undefined (time to renew). */
  current(): string | undefined {
    return this.#token && this.now() < this.#until - this.renewBeforeMs ? this.#token : undefined;
  }

  /** Drop the kept token (only if it is still `token`, so a token another call just got is kept). */
  forget(token?: string): void {
    if (token === undefined || token === this.#token) {
      this.#token = undefined;
      this.#until = 0;
    }
  }

  /**
   * The kept token, or a new one from `exchange` (which sends the request `exchangeRequest` describes). Calls
   * that arrive while a renewal runs wait for that one instead of starting their own.
   */
  async token(exchange: () => Promise<unknown>): Promise<string> {
    const found = this.current();
    if (found) return found;
    if (!this.#renewing) {
      this.#renewing = exchange()
        .then((answer) => this.remember(answer))
        .finally(() => {
          this.#renewing = undefined;
        });
    }
    return this.#renewing;
  }

  /** The POST /oauth/token request that swaps the secret for a token, on baseUrl's host. */
  exchangeRequest(baseUrl: string, userAgent: string): { url: string; headers: Record<string, string>; body: string } {
    const basic = `${formEncode(this.keyId)}:${formEncode(this.#secret)}`;
    return {
      url: `${new URL(baseUrl).origin}/oauth/token`,
      headers: {
        Authorization: `Basic ${base64(basic)}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      body: "grant_type=client_credentials",
    };
  }

  /** Keep the token from an exchange's answer and return it. */
  remember(answer: unknown): string {
    const found = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
    const token = found.access_token;
    if (typeof token !== "string" || !token) throw new TypeError("The token answer has no access_token.");
    const lasts = Number(found.expires_in);
    this.#token = token;
    // A missing lifetime is read as the shortest the APIs give (15 minutes).
    this.#until = this.now() + (Number.isFinite(lasts) && lasts > 0 ? lasts : 900) * 1000;
    return token;
  }

  /** `headers` plus the SigV4 headers for this one try (`url` holds the whole query string). */
  sign(method: string, url: string, headers: Record<string, string>, body: string | undefined): Promise<Record<string, string>> {
    return sigv4Headers(method, url, headers, body, this.keyId, this.#secret, this.region, this.now());
  }
}

/** The ways a client can be told to sign in. */
export interface SignInOptions {
  /** A token to send as it is (a short-lived msst_ token or an OAuth access token). */
  token?: string | (() => string | Promise<string>);
  /** An API key's ID (msk_u_... your own, msk_s_... a server key). Use with `secret`. */
  keyId?: string;
  /** The key's secret, shown once when it was made or rotated. */
  secret?: string;
  /** Sign every request instead of using short-lived tokens (needs a key made or rotated since 30 Nov 2026). */
  signRequests?: boolean;
  /** The region in signatures' scope (default "metricsensei", the only one the APIs accept). */
  region?: string;
  /** Credentials to share with other clients (they then share one token). */
  credentials?: KeyCredentials | BearerAuth;
}

/**
 * The sign-in a client was given: `credentials`, else a key ID and secret, else a token, else the
 * environment (METRICSENSEI_KEY_ID + METRICSENSEI_SECRET, or METRICSENSEI_TOKEN).
 */
export function credentialsFrom(options: SignInOptions): KeyCredentials | BearerAuth {
  if (options.credentials) return options.credentials;
  const keyOptions = { signRequests: options.signRequests, region: options.region };
  if (options.keyId || options.secret) return new KeyCredentials(options.keyId ?? "", options.secret ?? "", keyOptions);
  if (options.token) return new BearerAuth(options.token);
  const env = environment();
  if (env[ENV_KEY_ID] && env[ENV_SECRET]) return new KeyCredentials(env[ENV_KEY_ID], env[ENV_SECRET], keyOptions);
  if (env[ENV_TOKEN]) return new BearerAuth(env[ENV_TOKEN]);
  throw new TypeError("Sign in with keyId and secret (or a token): none was given.");
}

/** The process's environment variables where there is one (Node, Bun, Deno with --allow-env), else {}. */
function environment(): Record<string, string | undefined> {
  const found = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return found ?? {};
}

// ---- Signature Version 4 ----------------------------------------------------------------------------------

/** RFC 3986 encoding as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ as %XX. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** application/x-www-form-urlencoded encoding of one value (spaces as +), for HTTP Basic in OAuth. */
function formEncode(value: string): string {
  return uriEncode(value).replace(/%20/g, "+");
}

/** Decode a query part the way a server does (+ is a space). */
function decodeQueryPart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** A query string (without "?") in SigV4's canonical form: each part decoded, encoded again, then sorted. */
export function canonicalQuery(query: string): string {
  const pairs: [string, string][] = [];
  for (const item of query.split("&")) {
    if (!item) continue;
    const at = item.indexOf("=");
    const name = at < 0 ? item : item.slice(0, at);
    const value = at < 0 ? "" : item.slice(at + 1);
    pairs.push([uriEncode(decodeQueryPart(name)), uriEncode(decodeQueryPart(value))]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

/** A path encoded once more, as AWS does for services other than S3 (the APIs accept once or twice). */
function canonicalPath(path: string): string {
  return (path || "/").replace(/[^A-Za-z0-9\-_.~/]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** The X-Amz-Date form of a moment: 20261130T052000Z. */
function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * `headers` plus X-Amz-Date, X-Amz-Content-Sha256 and the SigV4 Authorization header for one request.
 * The payload hash is always the real body's SHA-256 (UNSIGNED-PAYLOAD is refused).
 */
export async function sigv4Headers(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string | Uint8Array | undefined,
  keyId: string,
  secret: string,
  region: string,
  nowMs: number,
): Promise<Record<string, string>> {
  const parsed = new URL(url);
  const date = amzDate(nowMs);
  const day = date.slice(0, 8);
  const data = typeof body === "string" ? new TextEncoder().encode(body) : (body ?? new Uint8Array());
  const payload = hex(await sha256(data));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!["authorization", "x-amz-date", "x-amz-content-sha256"].includes(name.toLowerCase())) out[name] = value;
  }
  out["X-Amz-Date"] = date;
  out["X-Amz-Content-Sha256"] = payload;
  // URL.host leaves out the default port, as the Host header does.
  const signed: Record<string, string> = { host: parsed.host, "x-amz-date": date, "x-amz-content-sha256": payload };
  for (const [name, value] of Object.entries(out)) {
    const lower = name.toLowerCase();
    if (SIGNED_EXTRA.includes(lower)) signed[lower] = String(value).trim().replace(/\s+/g, " ");
  }
  const names = Object.keys(signed).sort();
  const canonical = [
    method.toUpperCase(),
    canonicalPath(parsed.pathname),
    canonicalQuery(parsed.search.replace(/^\?/, "")),
    names.map((name) => `${name}:${signed[name]}\n`).join(""),
    names.join(";"),
    payload,
  ].join("\n");
  const scope = `${day}/${region}/${SIGNING_SERVICE}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", date, scope, hex(await sha256(new TextEncoder().encode(canonical)))].join("\n");
  let key: Uint8Array = new TextEncoder().encode(`AWS4${secret}`);
  for (const part of [day, region, SIGNING_SERVICE, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  out.Authorization = `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return out;
}

// ---- hashing: Node's crypto on Node, Web Crypto elsewhere --------------------------------------------------

interface NodeCrypto {
  createHash(name: string): { update(data: Uint8Array): { digest(): Uint8Array } };
  createHmac(name: string, key: Uint8Array): { update(data: Uint8Array): { digest(): Uint8Array } };
}

let nodeCrypto: Promise<NodeCrypto | undefined> | undefined;

/** Node's crypto module when running on Node (or Bun/Deno's Node layer), else undefined. */
function loadNodeCrypto(): Promise<NodeCrypto | undefined> {
  if (!nodeCrypto) {
    const versions = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions;
    // The module name is built at run time so bundlers for browsers don't try to include it.
    const name = ["node", "crypto"].join(":");
    nodeCrypto = versions?.node
      ? import(/* webpackIgnore: true */ /* @vite-ignore */ name).then(
          (found: Partial<NodeCrypto> & { default?: NodeCrypto }) =>
            typeof found.createHmac === "function" ? (found as NodeCrypto) : found.default,
          () => undefined,
        )
      : Promise.resolve(undefined);
  }
  return nodeCrypto;
}

/** SHA-256 of some bytes. */
async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const node = await loadNodeCrypto();
  if (node) return new Uint8Array(node.createHash("sha256").update(data).digest());
  return new Uint8Array(await subtle().digest("SHA-256", data as BufferSource));
}

/** HMAC-SHA256 of a text under a key. */
async function hmac(key: Uint8Array, text: string): Promise<Uint8Array> {
  const data = new TextEncoder().encode(text);
  const node = await loadNodeCrypto();
  if (node) return new Uint8Array(node.createHmac("sha256", key).update(data).digest());
  const imported = await subtle().importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle().sign("HMAC", imported, data as BufferSource));
}

/** The Web Crypto API, or an error saying there is none. */
function subtle(): SubtleCrypto {
  const found = globalThis.crypto?.subtle;
  if (!found) throw new TypeError("Signing needs Node's crypto or the Web Crypto API; neither is available here.");
  return found;
}

/** Bytes as lower-case hex. */
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Base64 of a text's UTF-8 bytes. */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
