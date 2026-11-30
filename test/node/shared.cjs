/**
 * The checks both Node tests run, once with the package loaded by import (ES module) and once by require
 * (CommonJS): sign-in with a key on a real HTTP server, signing with Node's crypto, and the exports.
 */
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { start } = require("./server.cjs");

const CASES = JSON.parse(readFileSync(path.join(__dirname, "..", "sigv4_cases.json"), "utf8"));
const KEY_ID = "msk_u_0123456789abcdef";
const SECRET = "s3cret/with+chars=";

/** Register the tests for one loaded copy of the package (`sdk`), named `how` ("import" or "require"). */
function checks(test, sdk, how) {
  test(`${how}: the package exposes its clients and signing`, () => {
    for (const name of ["MetricSensei", "AdminClient", "GatewayClient", "KeyCredentials", "sigv4Headers", "ApiError"]) {
      assert.equal(typeof sdk[name], "function", name);
    }
    assert.match(sdk.SDK_VERSION, /^\d+\.\d+\.\d+$/);
  });

  test(`${how}: signatures match the shared cases with Node's crypto`, async () => {
    for (const item of CASES.cases) {
      const signed = await sdk.sigv4Headers(item.method, item.url, item.headers, item.body, CASES.key_id, CASES.secret, item.region, CASES.now * 1000);
      assert.equal(signed.Authorization, item.authorization, item.name);
    }
  });

  test(`${how}: a key is swapped for a token on a real server and both APIs use it`, async () => {
    const server = await start();
    try {
      const ms = new sdk.MetricSensei({ keyId: KEY_ID, secret: SECRET, client: "acme", adminUrl: server.url, gatewayUrl: server.url });
      await ms.admin.listClients();
      await ms.gateway.listConnections();
      const calls = server.seen.filter((s) => s.url !== "/oauth/token");
      assert.equal(server.seen.filter((s) => s.url === "/oauth/token").length, 1);
      assert.deepEqual(calls.map((s) => s.headers.authorization), ["Bearer msst_local", "Bearer msst_local"]);
      assert.equal(calls[1].headers["metric-sensei-client"], "acme");
    } finally {
      await server.close();
    }
  });

  test(`${how}: a signed request reaches the server exactly as signed`, async () => {
    const server = await start();
    try {
      const admin = new sdk.AdminClient({ keyId: KEY_ID, secret: SECRET, signRequests: true, baseUrl: server.url });
      await admin.listClients({ limit: 5, cursor: "a/b c" });
      const got = server.seen[0];
      assert.equal(got.url, "/clients?limit=5&cursor=a%2Fb%20c");
      const plain = {};
      for (const name of ["accept", "user-agent", "metric-sensei-version"]) if (got.headers[name]) plain[name] = got.headers[name];
      const again = await sdk.sigv4Headers("GET", server.url + got.url, plain, "", KEY_ID, SECRET, "metricsensei", Date.parse(
        got.headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"),
      ));
      assert.equal(got.headers.authorization, again.Authorization);
    } finally {
      await server.close();
    }
  });
}

module.exports = { checks };
