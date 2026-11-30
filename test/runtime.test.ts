/** What every call shares: sign-in headers, version pinning, errors, retries, idempotency keys, paging, jobs. */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ADMIN_API_VERSION,
  AdminClient,
  ApiConnectionError,
  ApiError,
  GATEWAY_API_VERSION,
  GatewayClient,
  JobFailedError,
  JobTimeoutError,
  MetricSensei,
  NotFoundError,
  RateLimitError,
  SDK_VERSION,
} from "../src/index.ts";
import { FakeFetch } from "./fake.ts";

const ADMIN = new AdminClient({ token: "x" }).baseUrl;
const GATEWAY = new GatewayClient({ token: "x" }).baseUrl;

/** An Admin API client on the fake fetch. */
function admin(fake: FakeFetch, options: object = {}): AdminClient {
  return new AdminClient({ token: "msst_test", fetch: fake.fetch, sleep: fake.sleep, ...options });
}

/** A gateway client on the fake fetch. */
function gateway(fake: FakeFetch, options: object = {}): GatewayClient {
  return new GatewayClient({ token: "msst_test", fetch: fake.fetch, sleep: fake.sleep, ...options });
}

/** An error answer in the APIs' shared shape. */
function error(code: string, more: object = {}): object {
  return { error: { code, message: `${code} happened`, request_id: "req-1", retryable: false, ...more } };
}

/** An answer carrying the shared job object. */
function job(status: string): { job: { id: string; status: string; status_url: string; result_url: string } } {
  return { job: { id: "r1", status, status_url: `${ADMIN}/jobs/r1`, result_url: `${ADMIN}/jobs/r1/result` } };
}

test("sign-in and version headers", async () => {
  const fake = new FakeFetch();
  await admin(fake).listClients();
  const sent = fake.sent[0]!;
  assert.equal(sent.method, "GET");
  assert.equal(sent.url, `${ADMIN}/clients`);
  assert.equal(sent.headers.Authorization, "Bearer msst_test");
  assert.equal(sent.headers["Metric-Sensei-Version"], ADMIN_API_VERSION);
  assert.equal(sent.headers["Metric-Sensei-Client"], undefined);
  assert.ok(sent.headers["User-Agent"]!.startsWith(`metricsensei-js/${SDK_VERSION}`));
});

test("the gateway names the client", async () => {
  const fake = new FakeFetch();
  await gateway(fake, { client: "acme" }).listConnections();
  assert.equal(fake.sent[0]!.url, `${GATEWAY}/connections`);
  assert.equal(fake.sent[0]!.headers["Metric-Sensei-Client"], "acme");
  assert.equal(fake.sent[0]!.headers["Metric-Sensei-Version"], GATEWAY_API_VERSION);
});

test("the version can be pinned or left to the latest", async () => {
  const fake = new FakeFetch();
  await admin(fake, { version: "2030-01-01" }).listClients();
  await admin(fake, { version: null }).listClients();
  assert.equal(fake.sent[0]!.headers["Metric-Sensei-Version"], "2030-01-01");
  assert.equal(fake.sent[1]!.headers["Metric-Sensei-Version"], undefined);
});

test("the API address must be https", () => {
  for (const bad of ["http://api.metricsensei.com", "api.metricsensei.com", "ftp://x.example"]) {
    assert.throws(() => new AdminClient({ token: "x", baseUrl: bad }), TypeError);
  }
  assert.equal(new AdminClient({ token: "x", baseUrl: "http://localhost:8000" }).baseUrl, "http://localhost:8000");
});

test("the token can be a function and the address can change", async () => {
  const fake = new FakeFetch();
  const tokens = ["first", "second"];
  const client = admin(fake, { token: async () => tokens.shift()!, baseUrl: "https://api.stage.example/" });
  await client.listClients();
  await client.listClients();
  assert.deepEqual(fake.sent.map((s) => s.headers.Authorization), ["Bearer first", "Bearer second"]);
  assert.equal(fake.sent[0]!.url, "https://api.stage.example/clients");
});

test("a token is required", () => {
  assert.throws(() => new AdminClient({ token: "" }), TypeError);
});

test("one sign-in for both APIs", async () => {
  const fake = new FakeFetch();
  const ms = new MetricSensei({ token: "msst_test", client: "acme", fetch: fake.fetch });
  await ms.admin.listClients();
  await ms.gateway.listConnections();
  await ms.forClient("other").gateway.listConnections();
  assert.ok(fake.sent[0]!.url.startsWith(ADMIN));
  assert.equal(fake.sent[1]!.headers["Metric-Sensei-Client"], "acme");
  assert.equal(fake.sent[2]!.headers["Metric-Sensei-Client"], "other");
});

test("arguments left out are not sent", async () => {
  const fake = new FakeFetch();
  await admin(fake).listClients({ limit: 5, fields: undefined });
  assert.deepEqual(fake.sent[0]!.query, { limit: "5" });
  assert.equal(fake.sent[0]!.body, undefined);
});

test("path values are escaped and required", async () => {
  const fake = new FakeFetch();
  await admin(fake).getClient({ client: "a/b c" });
  assert.ok(fake.sent[0]!.url.endsWith("/clients/a%2Fb%20c"));
  await assert.rejects(admin(fake).getClient({ client: "" }), TypeError);
});

test("an error answer is a typed exception", async () => {
  const fake = new FakeFetch();
  fake.reply(404, error("not_found", { field: "client" }));
  await assert.rejects(admin(fake).getClient({ client: "nope" }), (found: unknown) => {
    assert.ok(found instanceof NotFoundError && found instanceof ApiError);
    assert.deepEqual(
      [found.status, found.code, found.requestId, found.field, found.retryable, found.providerStatus],
      [404, "not_found", "req-1", "client", false, undefined],
    );
    assert.match(found.message, /not_found happened/);
    return true;
  });
  assert.equal(fake.sent.length, 1); // not retryable: asked once
});

test("an error without the shared object still throws", async () => {
  const fake = new FakeFetch();
  fake.reply(418, undefined, { "Metric-Sensei-Request-Id": "req-9" });
  await assert.rejects(admin(fake, { maxRetries: 0 }).listClients(), (found: unknown) => {
    assert.ok(found instanceof ApiError);
    assert.deepEqual([found.status, found.code, found.requestId], [418, "http_error", "req-9"]);
    return true;
  });
});

test("the provider's status is kept", async () => {
  const fake = new FakeFetch();
  fake.reply(422, error("provider_refused", { provider_status: 403 }));
  await assert.rejects(gateway(fake).callTool("ga4_run_report"), (found: unknown) => {
    return found instanceof ApiError && found.providerStatus === 403;
  });
});

test("retryable errors are tried again", async () => {
  const fake = new FakeFetch();
  fake.reply(503, error("service_unavailable", { retryable: true }));
  fake.reply(200, { clients: [] });
  assert.deepEqual(await admin(fake).listClients(), { clients: [] });
  assert.equal(fake.sent.length, 2);
  assert.ok(fake.waits.length === 1 && fake.waits[0]! > 0 && fake.waits[0]! < 1000);
});

test("a rate limit waits for Retry-After", async () => {
  const fake = new FakeFetch();
  fake.reply(429, error("rate_limited", { retryable: true }), { "Retry-After": "7" });
  fake.reply(200, {});
  await admin(fake).listClients();
  assert.deepEqual(fake.waits, [7000]);
});

test("retries stop at the limit", async () => {
  const fake = new FakeFetch();
  for (let i = 0; i < 3; i += 1) fake.reply(429, error("rate_limited", { retryable: true }), { "Retry-After": "1" });
  await assert.rejects(admin(fake).listClients(), (found: unknown) => {
    return found instanceof RateLimitError && found.retryAfter === 1;
  });
  assert.equal(fake.sent.length, 3); // the call and two retries
  assert.deepEqual(fake.waits, [1000, 1000]);
});

test("a dropped connection is tried again, then thrown", async () => {
  const fake = new FakeFetch();
  fake.fail();
  fake.reply(200, { ok: true });
  assert.deepEqual(await admin(fake).listClients(), { ok: true });
  fake.fail();
  fake.fail();
  await assert.rejects(admin(fake, { maxRetries: 1 }).listClients(), ApiConnectionError);
});

test("a PATCH without a key is sent again only after a rate limit", async () => {
  const fake = new FakeFetch();
  fake.reply(503, error("service_unavailable", { retryable: true }));
  await assert.rejects(admin(fake).updateMyProfile({ name: "Jo" }), ApiError);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0]!.method, "PATCH");
  fake.fail();
  await assert.rejects(admin(fake).updateMyProfile({ name: "Jo" }), ApiConnectionError);
  assert.equal(fake.sent.length, 2);
  fake.reply(429, error("rate_limited", { retryable: true }), { "Retry-After": "0" });
  fake.reply(200, {});
  await admin(fake).updateMyProfile({ name: "Jo" });
  assert.equal(fake.sent.length, 4);
});

test("creates carry an idempotency key kept across retries", async () => {
  const fake = new FakeFetch();
  fake.reply(503, error("service_unavailable", { retryable: true }));
  fake.reply(201, { client: "acme" });
  await admin(fake).createClient({ client: "acme" });
  const [first, second] = fake.sent as [typeof fake.sent[0] & {}, typeof fake.sent[0] & {}];
  assert.equal(first.method, "POST");
  assert.deepEqual(first.json, { client: "acme" });
  assert.equal(first.headers["Content-Type"], "application/json");
  assert.ok(first.headers["Idempotency-Key"]!.length >= 32);
  assert.equal(second.headers["Idempotency-Key"], first.headers["Idempotency-Key"]);
});

test("your own idempotency key is used, and reads have none", async () => {
  const fake = new FakeFetch();
  const client = admin(fake);
  await client.createClient({ client: "acme" }, { idempotencyKey: "my-key" });
  await client.createClient({ client: "acme" });
  await client.listClients();
  assert.equal(fake.sent[0]!.headers["Idempotency-Key"], "my-key");
  assert.notEqual(fake.sent[1]!.headers["Idempotency-Key"], "my-key");
  assert.equal(fake.sent[2]!.headers["Idempotency-Key"], undefined);
});

test("paging walks every page, lazily", async () => {
  const fake = new FakeFetch();
  fake.reply(200, { clients: [{ client: "a" }, { client: "b" }], next_cursor: "c2", has_more: true });
  fake.reply(200, { clients: [{ client: "c" }], next_cursor: null, has_more: false });
  const pages = admin(fake).iterClients({ limit: 2 });
  assert.equal((await pages.next()).value!.client, "a");
  assert.equal(fake.sent.length, 1);
  const rest: unknown[] = [];
  for await (const client of pages) rest.push(client.client);
  assert.deepEqual(rest, ["b", "c"]);
  assert.deepEqual(fake.sent[0]!.query, { limit: "2" });
  assert.deepEqual(fake.sent[1]!.query, { limit: "2", cursor: "c2" });
});

test("gateway callTool and the typed helpers", async () => {
  const fake = new FakeFetch();
  const client = gateway(fake, { client: "acme" });
  fake.reply(200, { rows: [1] });
  assert.deepEqual(await client.callTool("ga4_run_report", { connection: "main", skip: undefined }), { rows: [1] });
  assert.equal(fake.sent[0]!.method, "POST");
  assert.equal(fake.sent[0]!.url, `${GATEWAY}/tools/ga4_run_report`);
  assert.deepEqual(fake.sent[0]!.json, { connection: "main" });
  assert.ok(fake.sent[0]!.headers["Idempotency-Key"]);

  await client.searchTools({ query: "orders", limit: 5 });
  assert.ok(fake.sent[1]!.url.endsWith("/tools/search_tools"));
  assert.deepEqual(fake.sent[1]!.json, { query: "orders", limit: 5 });

  await client.describeTool({ name: "data_query" });
  assert.ok(fake.sent[2]!.url.endsWith("/tools/describe_tool"));
  assert.deepEqual(fake.sent[2]!.json, { name: "data_query" });

  await client.dataQuery({ dataset: "ga4_traffic_daily", start_date: "2026-01-01" });
  assert.ok(fake.sent[3]!.url.endsWith("/tools/data_query"));
  assert.deepEqual(fake.sent[3]!.json, { dataset: "ga4_traffic_daily", start_date: "2026-01-01" });
});

test("gateway helpers page too", async () => {
  const fake = new FakeFetch();
  fake.reply(200, { columns: ["day"], rows: [{ day: 1 }], next_cursor: "n", has_more: true });
  fake.reply(200, { columns: ["day"], rows: [{ day: 2 }], next_cursor: null, has_more: false });
  const rows: unknown[] = [];
  for await (const row of gateway(fake).iterDataQuery({ dataset: "ga4_traffic_daily" })) rows.push(row);
  assert.deepEqual(rows, [{ day: 1 }, { day: 2 }]);
  assert.deepEqual(fake.sent[1]!.json, { dataset: "ga4_traffic_daily", cursor: "n" });
});

test("waiting for a job polls until it is done", async () => {
  const fake = new FakeFetch();
  fake.reply(200, job("running"));
  fake.reply(200, job("done"));
  fake.reply(200, { rows: 3 });
  const client = admin(fake);
  const done = await client.waitForJob(job("queued"), { pollIntervalMs: 5000 });
  assert.equal(done.status, "done");
  assert.deepEqual(fake.sent.map((s) => s.url), [`${ADMIN}/jobs/r1`, `${ADMIN}/jobs/r1`]);
  assert.deepEqual(fake.waits, [5000, 5000]);
  assert.deepEqual(await client.jobResult(done), { rows: 3 });
  assert.ok(fake.sent[2]!.url.endsWith("/jobs/r1/result"));
  assert.equal(fake.sent[2]!.headers.Authorization, "Bearer msst_test");
});

test("a finished job is not polled; a failed one throws unless told not to", async () => {
  const fake = new FakeFetch();
  assert.equal((await admin(fake).waitForJob(job("done"))).status, "done");
  assert.equal(fake.sent.length, 0);
  fake.reply(200, job("failed"));
  await assert.rejects(admin(fake).waitForJob(job("running")), JobFailedError);
  assert.equal((await admin(fake).waitForJob(job("failed"), { throwOnFailure: false })).status, "failed");
});

test("a job that takes too long times out", async () => {
  const fake = new FakeFetch();
  fake.decide = () => ({ status: 200, body: job("running") });
  await assert.rejects(admin(fake).waitForJob(job("running"), { timeoutMs: 10_000, pollIntervalMs: 5000 }), JobTimeoutError);
  assert.equal(fake.sent.length, 2);
});

test("job addresses can be paths but never another host", async () => {
  const fake = new FakeFetch();
  fake.reply(200, job("done"));
  await admin(fake).waitForJob({ job: { id: "r1", status: "running", status_url: "/jobs/r1", result_url: "/jobs/r1" } });
  assert.equal(fake.sent[0]!.url, `${ADMIN}/jobs/r1`);
  const elsewhere = { job: { id: "r1", status: "running", status_url: "https://evil.example/x", result_url: "" } };
  await assert.rejects(admin(fake).waitForJob(elsewhere), TypeError);
  assert.equal(fake.sent.length, 1); // the token went nowhere else
  await assert.rejects(admin(fake).waitForJob({ ok: true }), TypeError);
});
