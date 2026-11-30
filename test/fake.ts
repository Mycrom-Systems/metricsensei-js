/** A fake fetch for the tests, so none of them ever calls the real APIs. */

/** One request the fake received. */
export interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
  /** The request body as parsed JSON (undefined without a body). */
  json: unknown;
  /** The query arguments. */
  query: Record<string, string>;
  /** The whole address, query included, exactly as sent. */
  fullUrl: string;
}

type Answer = { status: number; body: unknown; headers: Record<string, string> } | "fail";

/**
 * Answers requests from a queue of prepared answers and remembers what was sent. With an empty queue
 * every request gets 200 {} (or what `decide` returns).
 */
export class FakeFetch {
  readonly sent: Sent[] = [];
  /** The waits the client asked for, in milliseconds (the fake sleep only records them). */
  readonly waits: number[] = [];
  decide: ((request: Sent) => { status: number; body: unknown }) | undefined;
  private readonly queue: Answer[] = [];

  /** Queue one answer. */
  reply(status = 200, body: unknown = undefined, headers: Record<string, string> = {}): void {
    this.queue.push({ status, body, headers });
  }

  /** Queue a request that gets no answer (a dropped connection). */
  fail(): void {
    this.queue.push("fail");
  }

  /** The function to pass as `fetch`. */
  readonly fetch = (async (input: unknown, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const url = String(input);
    const request: Sent = {
      method: init.method ?? "GET",
      url: url.split("?")[0] as string,
      headers: { ...(init.headers ?? {}) },
      body: init.body,
      json: parseJson(init.body),
      query: Object.fromEntries(new URL(url).searchParams),
      fullUrl: url,
    };
    this.sent.push(request);
    const next = this.queue.shift() ?? { status: 200, body: {}, headers: {}, ...(this.decide ? this.decide(request) : {}) };
    if (next === "fail") throw new TypeError("fetch failed");
    const empty = next.body === undefined || next.status === 204;
    return new Response(empty ? null : JSON.stringify(next.body), { status: next.status, headers: next.headers });
  }) as unknown as typeof fetch;

  /** The function to pass as `sleep`. */
  readonly sleep = async (ms: number): Promise<void> => {
    this.waits.push(ms);
  };
}

/** A request body as JSON (undefined without one, or when it isn't JSON, like the token request's form). */
function parseJson(body: string | undefined): unknown {
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
