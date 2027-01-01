# Metric Sensei for JavaScript and TypeScript

The official SDK for the two Metric Sensei APIs:

- the **Admin API** (`AdminClient`): clients, people, data sources, connections, tracking, billing views and
  the paid services' operations;
- the **API/MCP Gateway** (`GatewayClient`): a client's connected data, read through tools.

It is generated from the APIs' own contracts (Admin API 2026-12-28, gateway
2026-12-05), so every operation has a method named after it (`list_clients` is
`listClients`), and it pins those versions so an API change never surprises your code. It uses the
built-in `fetch` and has no dependencies. On **Node.js 22, 24 and 26** it loads both ways, as an ES module
(`import`) and as CommonJS (`require`), and signs with Node's own `crypto`; it also runs on Deno, Bun and edge
runtimes (Web Crypto there).

## Install

The package is not on npm yet, so install it from this repository (npm builds it while it installs):

    npm install "git+https://github.com/Mycrom-Systems/metricsensei-js.git#v2026.1228.1"

npm 12 refuses packages from git unless you allow them: add `--allow-git=root` to the command. npm 10 needs nothing
extra.

## Five-minute quickstart

1. **Create a key.** Sign in to the admin page, open your account menu (your picture at the top right),
   choose **API Keys**, then **Create API key**. Copy its key ID (`msk_u_...`) and secret: the secret is shown only once.
   Keep both on a server; never ship them to a browser.

2. **Make a call** (Node, as an ES module; with the key in `METRICSENSEI_KEY_ID` and `METRICSENSEI_SECRET`,
   `new MetricSensei()` finds it by itself).

   ```ts
   import { MetricSensei } from "@metricsensei/sdk";

   const ms = new MetricSensei({ keyId: process.env.METRICSENSEI_KEY_ID, secret: process.env.METRICSENSEI_SECRET });
   console.log(await ms.admin.getMyAccess()); // your clients, your role in each, the token you called with

   for await (const client of ms.admin.iterClients({ fields: "client,name" })) {
     console.log(client.client, client.name);
   }
   ```

   CommonJS works the same way:

   ```js
   const { MetricSensei } = require("@metricsensei/sdk");
   const ms = new MetricSensei(); // the key from METRICSENSEI_KEY_ID and METRICSENSEI_SECRET
   ```

3. **Read a client's data.** The Admin API sets things up; the gateway reads a client's data. The same key
   works on both: on the gateway, name the client.

   ```ts
   const acme = ms.forClient("acme");

   for await (const connection of acme.gateway.iterConnections()) console.log(connection); // what is connected

   const found = await acme.gateway.searchTools({ query: "search console top queries" }); // which tools read it
   console.log(await acme.gateway.describeTool({ name: "list_connections" })); // what one takes

   const answer = await acme.gateway.callTool("list_connections", {}); // run any tool by name
   ```

## What the SDK does for you

- **Sign-in with a key.** `keyId` + `secret`: the SDK swaps the secret at `/oauth/token` (OAuth 2.0 client
  credentials) for a token that lasts 15 to 60 minutes, keeps it in memory, renews it a minute before it runs
  out and once more if the API says it is no longer valid, then tries the call again. The secret only ever goes
  to `/oauth/token`, and it is never shown when the client is logged or printed. Both APIs share one token.
- **Signed requests.** `signRequests: true` signs every request instead (Signature Version 4, service and
  region `metricsensei`), so no reusable token travels at all. Every try is
  signed again, and a signature the API saw already is signed again once. A key made before signing existed
  must be rotated once first.
- **Other ways in.** `token` takes a short-lived `msst_...` token or an OAuth access token (or a function
  returning a fresh one for each call). A retired credential is answered `401 key_retired`. The gateway also
  gets `Metric-Sensei-Client` from `client` (a key limited to one client may leave it out).
- **Versions.** Each client sends `Metric-Sensei-Version` with the version this SDK was generated for.
  `version: "2026-12-28"` pins a version explicitly, `version: null` follows the latest. Each API lists
  the versions it still serves at `/versions` (for example https://api.metricsensei.com/versions).
- **Errors.** Every failure is an `ApiError` with the API's own fields: `code`, `message`, `requestId`,
  `field`, `retryable`, `providerStatus`, and `status`. Subclasses name the common ones (`NotFoundError`,
  `PermissionDeniedError`, `RateLimitError` ...).

  ```ts
  import { ApiError } from "@metricsensei/sdk";

  try {
    await ms.admin.getClient({ client: "nope" });
  } catch (error) {
    if (error instanceof ApiError) console.log(error.code, error.message, error.requestId);
  }
  ```
- **Paging.** Every list takes `limit` and `cursor` and answers `next_cursor` and `has_more`. Each list
  also has an `iter...` method that walks all pages: `for await (const c of ms.admin.iterClients())`.
- **Safe retries.** Creates and sends carry an `Idempotency-Key` (yours, via `{ idempotencyKey }` in the
  second argument, or a new one), the same on every try, so a retry is never done twice. Calls are tried
  again (twice by default, `maxRetries`) after an error marked `retryable`, a `429` (waiting for
  `Retry-After`) or a `502`/`503`/`504`.
- **Background work.** Operations that start work which finishes later answer a `job`. Wait for it:

  ```ts
  const started = await ms.admin.runReport({ client: "acme", report: "weekly" });
  const job = await ms.admin.waitForJob(started); // polls until done; throws JobFailedError
  const result = await ms.admin.jobResult(job);
  ```
- **Leaving things out.** Arguments that are `undefined` are left out of the request; `null` is sent as
  JSON `null` where a field takes it.
- **Types.** Arguments and answers are typed from the contract: `AdminTypes.ListClientsResponse`,
  `GatewayTypes.DataQueryParams`. Field names are the API's own (`next_cursor`, `start_date`).

## Other addresses

    new MetricSensei({ keyId, secret, adminUrl: "https://api.stage.metricsensei.com",
                       gatewayUrl: "https://gateway.api.stage.metricsensei.com" })

## Tests

    npm install && npm run build && npm test && npm run test:node

`npm test` uses a fake `fetch` and never calls the APIs; it runs the TypeScript sources directly, which
needs Node 22.6 or newer. `npm run test:node` loads the built package both by `import` and by `require` and
signs in against a small local server; it runs on Node 22 too.

## Without an SDK

Both APIs answer plain HTTPS, so anything that sends a request works. With curl (7.75 or later signs the
request itself, no token to keep):

```sh
curl -s https://api.metricsensei.com/me --aws-sigv4 "aws:amz:metricsensei:metricsensei" --user "$METRICSENSEI_KEY_ID:$METRICSENSEI_SECRET"
curl -s https://gateway.api.metricsensei.com/connections --aws-sigv4 "aws:amz:metricsensei:metricsensei" \
  --user "$METRICSENSEI_KEY_ID:$METRICSENSEI_SECRET" -H "Metric-Sensei-Client: acme"
```

Postman: import https://api.metricsensei.com/docs/postman.json (Admin API) and https://gateway.api.metricsensei.com/docs/postman.json
(gateway). Each collection signs in with your key by itself.

## Changes

[CHANGELOG.md](CHANGELOG.md) lists what changed in each API version, newest first. It is made from the same
change notes the APIs serve at `/versions`.

## Reference

Every operation, argument and answer: https://api.metricsensei.com/docs (Admin API) and https://gateway.api.metricsensei.com/docs (gateway).

The SDKs for Python, JavaScript and TypeScript, Go, PHP, Java and .NET are made by one generator from the same
contracts and published together, with the same version number, after each release of the APIs. This package
is generated; changes belong in the generator, not in these files.
