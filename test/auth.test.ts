/** Signing in with a key ID and secret: short-lived tokens that renew themselves, and signed requests. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  AdminClient,
  AuthenticationError,
  GatewayClient,
  KeyCredentials,
  MetricSensei,
  PermissionDeniedError,
  sigv4Headers,
} from "../src/index.ts";
import { FakeFetch } from "./fake.ts";

interface SigningCase {
  name: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  region: string;
  authorization: string;
  x_amz_date: string;
  content_sha256: string;
}
const CASES = JSON.parse(readFileSync(new URL("./sigv4_cases.json", import.meta.url), "utf8")) as {
  key_id: string;
  secret: string;
  now: number;
  cases: SigningCase[];
};
const KEY_ID = "msk_u_0123456789abcdef";
const SECRET = "s3cret/with+chars=";

/** A clock the test moves by hand (milliseconds). */
function clock(start = 1_000_000_000): { now: () => number; move: (ms: number) => void } {
  let at = start;
  return { now: () => at, move: (ms) => (at += ms) };
}

/** Test credentials on a controlled clock. */
function keys(now: () => number = Date.now, signRequests = false): KeyCredentials {
  return new KeyCredentials(KEY_ID, SECRET, { now, signRequests });
}

/** What /oauth/token answers. */
function tokenAnswer(fake: FakeFetch, token: string, lasts = 1800): void {
  fake.reply(200, { access_token: token, token_type: "Bearer", expires_in: lasts });
}

/** An error answer in the APIs' shared shape. */
function refuse(fake: FakeFetch, code: string, status = 401): void {
  fake.reply(status, { error: { code, message: `${code} happened`, request_id: "r" } });
}

/** An Admin API client on the fake fetch with the given credentials. */
function admin(fake: FakeFetch, credentials: KeyCredentials): AdminClient {
  return new AdminClient({ credentials, fetch: fake.fetch, sleep: fake.sleep });
}

for (const item of CASES.cases) {
  test(`signature: ${item.name}`, async () => {
    const signed = await sigv4Headers(item.method, item.url, item.headers, item.body, CASES.key_id, CASES.secret, item.region, CASES.now * 1000);
    assert.equal(signed.Authorization, item.authorization);
    assert.equal(signed["X-Amz-Date"], item.x_amz_date);
    assert.equal(signed["X-Amz-Content-Sha256"], item.content_sha256);
  });
}

test("the secret is swapped for a token once and kept", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  const client = admin(fake, keys());
  await client.listClients();
  await client.listClients();
  const [exchange, first, second] = fake.sent;
  assert.equal(exchange!.method, "POST");
  assert.equal(exchange!.url, `${client.baseUrl}/oauth/token`);
  assert.equal(exchange!.body, "grant_type=client_credentials");
  const [user, password] = atob(exchange!.headers.Authorization!.split(" ")[1]!).split(":");
  assert.deepEqual([decodeURIComponent(user!), decodeURIComponent(password!.replace(/\+/g, " "))], [KEY_ID, SECRET]);
  assert.equal(first!.headers.Authorization, "Bearer msst_one");
  assert.equal(second!.headers.Authorization, "Bearer msst_one");
  assert.ok(!JSON.stringify([first!.headers, second!.headers]).includes("s3cret"));
});

test("a token is renewed a minute before it runs out", async () => {
  const fake = new FakeFetch();
  const time = clock();
  tokenAnswer(fake, "msst_one", 900);
  const client = admin(fake, keys(time.now));
  await client.listClients();
  time.move(839_000);
  await client.listClients();
  time.move(2_000);
  tokenAnswer(fake, "msst_two");
  await client.listClients();
  const used = fake.sent.filter((s) => !s.url.endsWith("/oauth/token")).map((s) => s.headers.Authorization);
  assert.deepEqual(used, ["Bearer msst_one", "Bearer msst_one", "Bearer msst_two"]);
});

test("calls at once share one renewal", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  const client = admin(fake, keys());
  await Promise.all([client.listClients(), client.listClients(), client.listClients()]);
  assert.equal(fake.sent.filter((s) => s.url.endsWith("/oauth/token")).length, 1);
});

test("a token the API no longer knows is renewed once and the call tried again", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  refuse(fake, "unauthorized");
  tokenAnswer(fake, "msst_two");
  fake.reply(200, { clients: [] });
  assert.deepEqual(await admin(fake, keys()).listClients(), { clients: [] });
  assert.deepEqual(fake.sent.map((s) => s.url.endsWith("/oauth/token")), [true, false, true, false]);
  assert.equal(fake.sent[3]!.headers.Authorization, "Bearer msst_two");
  assert.deepEqual(fake.waits, []);
});

test("only one renewal per call", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  refuse(fake, "unauthorized");
  tokenAnswer(fake, "msst_two");
  refuse(fake, "unauthorized");
  await assert.rejects(admin(fake, keys()).listClients(), (e: unknown) => e instanceof AuthenticationError && e.code === "unauthorized");
  assert.equal(fake.sent.length, 4);
});

for (const code of ["key_suspended", "key_expired", "key_retired", "bad_signature"]) {
  test(`${code} is never retried`, async () => {
    const fake = new FakeFetch();
    tokenAnswer(fake, "msst_one");
    refuse(fake, code);
    await assert.rejects(admin(fake, keys()).listClients(), (e: unknown) => e instanceof AuthenticationError && e.code === code);
    assert.equal(fake.sent.length, 2);
  });
}

test("a refused secret throws with OAuth's own error", async () => {
  const fake = new FakeFetch();
  fake.reply(401, { error: "invalid_client", error_description: "That key ID and secret don't match." });
  await assert.rejects(
    admin(fake, keys()).listClients(),
    (e: unknown) => e instanceof AuthenticationError && e.code === "invalid_client" && e.message.includes("don't match"),
  );
  assert.equal(fake.sent.length, 1);
});

test("both APIs share one token", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  const ms = new MetricSensei({ keyId: KEY_ID, secret: "s", client: "acme", fetch: fake.fetch, sleep: fake.sleep });
  await ms.admin.listClients();
  await ms.gateway.listConnections();
  await ms.forClient("other").gateway.listConnections();
  assert.equal(fake.sent.filter((s) => s.url.endsWith("/oauth/token")).length, 1);
  assert.equal(fake.sent[2]!.headers.Authorization, "Bearer msst_one");
  assert.equal(fake.sent[2]!.headers["Metric-Sensei-Client"], "acme");
  assert.equal(fake.sent[3]!.headers["Metric-Sensei-Client"], "other");
});

test("signed requests carry no token and every try is signed again", async () => {
  const fake = new FakeFetch();
  const time = clock(CASES.now * 1000);
  fake.reply(503, { error: { code: "unavailable", message: "x", retryable: true } });
  const client = new GatewayClient({
    credentials: keys(time.now, true),
    client: "acme",
    fetch: fake.fetch,
    sleep: async () => time.move(1000),
  });
  await client.listConnections();
  assert.equal(fake.sent.length, 2);
  for (const sent of fake.sent) {
    assert.ok(sent.headers.Authorization!.startsWith(`AWS4-HMAC-SHA256 Credential=${KEY_ID}/`));
    assert.ok(sent.headers.Authorization!.includes("metric-sensei-client"));
    assert.equal(sent.headers["X-Amz-Content-Sha256"], CASES.cases[0]!.content_sha256);
  }
  assert.notEqual(fake.sent[0]!.headers["X-Amz-Date"], fake.sent[1]!.headers["X-Amz-Date"]);
});

test("a signed request's query is sent exactly as signed", async () => {
  const fake = new FakeFetch();
  const client = admin(fake, keys(() => CASES.now * 1000, true));
  await client.listClients({ limit: 5, cursor: "a/b c" });
  const sent = fake.sent[0]!;
  assert.ok(sent.fullUrl.endsWith("/clients?limit=5&cursor=a%2Fb%20c"), sent.fullUrl);
  const plain = Object.fromEntries(Object.entries(sent.headers).filter(([k]) => !/^(authorization|x-amz-)/i.test(k)));
  const expected = await sigv4Headers("GET", sent.fullUrl, plain, undefined, KEY_ID, SECRET, "metricsensei", CASES.now * 1000);
  assert.equal(sent.headers.Authorization, expected.Authorization);
});

test("a replayed signature is signed again once", async () => {
  const fake = new FakeFetch();
  refuse(fake, "replayed_request");
  fake.reply(200, { ok: true });
  assert.deepEqual(await admin(fake, keys(Date.now, true)).listClients(), { ok: true });
  assert.equal(fake.sent.length, 2);
});

test("signature_required is thrown as it is", async () => {
  const fake = new FakeFetch();
  tokenAnswer(fake, "msst_one");
  refuse(fake, "signature_required", 403);
  await assert.rejects(admin(fake, keys()).listClients(), (e: unknown) => e instanceof PermissionDeniedError && e.code === "signature_required");
});

test("keys come from the environment", async () => {
  const fake = new FakeFetch();
  process.env.METRICSENSEI_KEY_ID = "msk_s_0011223344556677";
  process.env.METRICSENSEI_SECRET = "from-env";
  try {
    tokenAnswer(fake, "msst_env");
    await new AdminClient({ fetch: fake.fetch, sleep: fake.sleep }).listClients();
    assert.equal(fake.sent[1]!.headers.Authorization, "Bearer msst_env");
  } finally {
    delete process.env.METRICSENSEI_KEY_ID;
    delete process.env.METRICSENSEI_SECRET;
  }
});

test("no sign-in at all is refused", () => {
  assert.throws(() => new AdminClient({}), TypeError);
  assert.throws(() => new AdminClient({ keyId: "msk_u_1" }), TypeError);
});

test("the secret is never shown", async () => {
  const credentials = keys();
  const { inspect } = await import("node:util");
  for (const shown of [String(credentials), JSON.stringify(credentials), inspect(credentials), inspect(new AdminClient({ credentials }))]) {
    assert.ok(!shown.includes("s3cret"), shown);
  }
});
