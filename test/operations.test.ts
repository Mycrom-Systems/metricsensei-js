/**
 * Every generated method, called once: it must send its operation's method, address and arguments.
 * operations.json (written by the generator beside this file) lists each operation of both APIs with a
 * made-up value for every argument.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { AdminClient, GatewayClient } from "../src/index.ts";
import { FakeFetch } from "./fake.ts";

interface Arg {
  key: string;
  wire: string;
  where?: string;
  sample: unknown;
}
interface Entry {
  name: string;
  tool?: string;
  method: string;
  path: string;
  takesKey: boolean;
  noContent: boolean;
  args: Arg[];
  iterator?: string;
  listKey?: string | null;
}

const OPERATIONS = JSON.parse(readFileSync(new URL("./operations.json", import.meta.url), "utf8")) as Record<
  "admin" | "gateway",
  Entry[]
>;

/** A client of one API on a fake fetch. */
function clientFor(api: "admin" | "gateway", fake: FakeFetch): any {
  const options = { token: "msst_test", client: "acme", fetch: fake.fetch, sleep: fake.sleep };
  return api === "admin" ? new AdminClient(options) : new GatewayClient(options);
}

/** The method's arguments: every argument's made-up value under its key. */
function argumentsOf(entry: Entry, skip = ""): Record<string, unknown> {
  return Object.fromEntries(entry.args.filter((a) => a.wire !== skip).map((a) => [a.key, a.sample]));
}

/** Call a generated method the way its signature asks: without `params` when it takes no arguments. */
function invoke(client: any, name: string, entry: Entry, params: Record<string, unknown>): unknown {
  return entry.args.length ? client[name](params) : client[name]();
}

for (const api of ["admin", "gateway"] as const) {
  test(`${api}: every method sends its operation`, async () => {
    for (const entry of OPERATIONS[api]) {
      const fake = new FakeFetch();
      if (entry.noContent) fake.reply(204);
      const client = clientFor(api, fake);
      const answer = await invoke(client, entry.name, entry, argumentsOf(entry));
      assert.equal(fake.sent.length, 1, entry.name);
      const sent = fake.sent[0]!;
      if (entry.tool) {
        // A gateway tool's typed helper: the arguments are the body of POST /tools/<tool>.
        assert.equal(sent.method, "POST", entry.name);
        assert.equal(sent.url, `${client.baseUrl}/tools/${entry.tool}`, entry.name);
        assert.deepEqual(sent.json, Object.fromEntries(entry.args.map((a) => [a.wire, a.sample])), entry.name);
        continue;
      }
      let path = entry.path;
      for (const a of entry.args) if (a.where === "path") path = path.replace(`{${a.wire}}`, String(a.sample));
      assert.equal(sent.method, entry.method, entry.name);
      assert.equal(sent.url, client.baseUrl + path, entry.name);
      const query = Object.fromEntries(entry.args.filter((a) => a.where === "query").map((a) => [a.wire, String(a.sample)]));
      assert.deepEqual(sent.query, query, entry.name);
      for (const a of entry.args) if (a.where === "header") assert.equal(sent.headers[a.wire], String(a.sample), entry.name);
      const whole = entry.args.find((a) => a.where === "body_whole");
      const fields = Object.fromEntries(entry.args.filter((a) => a.where === "body").map((a) => [a.wire, a.sample]));
      const extra = entry.args.find((a) => a.where === "body_extra");
      if (whole) assert.deepEqual(sent.json, whole.sample, entry.name);
      else if (extra || Object.keys(fields).length) {
        assert.deepEqual(sent.json, { ...((extra?.sample as object) ?? {}), ...fields }, entry.name);
      } else assert.equal(sent.body, undefined, entry.name);
      assert.equal("Idempotency-Key" in sent.headers, entry.takesKey, entry.name);
      assert.deepEqual(answer, entry.noContent ? undefined : {}, entry.name);
    }
  });

  test(`${api}: every list has an iterator that follows the cursor`, async () => {
    for (const entry of OPERATIONS[api].filter((e) => e.iterator)) {
      const fake = new FakeFetch();
      const key = entry.listKey ?? "items";
      fake.reply(200, { [key]: [1, 2], next_cursor: "next-page", has_more: true });
      fake.reply(200, { [key]: [3], next_cursor: null, has_more: false });
      const found: unknown[] = [];
      for await (const item of clientFor(api, fake)[entry.iterator!](argumentsOf(entry, "cursor"))) found.push(item);
      assert.deepEqual(found, [1, 2, 3], entry.iterator);
      const second = fake.sent[1]!;
      const cursor = entry.tool ? (second.json as { cursor?: string }).cursor : second.query.cursor;
      assert.equal(cursor, "next-page", entry.iterator);
    }
  });

  test(`${api}: no method is missing from the list`, () => {
    const shared = new Set(["constructor", "waitForJob", "jobResult", "callTool"]);
    const known = new Set(OPERATIONS[api].flatMap((e) => (e.iterator ? [e.name, e.iterator] : [e.name])));
    const kind = api === "admin" ? AdminClient : GatewayClient;
    const methods = Object.getOwnPropertyNames(kind.prototype).filter((name) => !shared.has(name));
    assert.deepEqual(new Set(methods), known);
  });
}
