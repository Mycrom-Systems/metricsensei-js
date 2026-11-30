/**
 * A small local server standing in for both APIs in the Node tests: /oauth/token swaps a key for a token, and
 * every other address answers what it was sent, so a test can see exactly what reached the server.
 */
const http = require("node:http");

/** Start the server; resolves to { url, seen, close }. */
function start() {
  const seen = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers, body });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/oauth/token") {
        const basic = Buffer.from((request.headers.authorization || "").replace(/^Basic /, ""), "base64").toString();
        const ok = basic === "msk_u_0123456789abcdef:s3cret%2Fwith%2Bchars%3D" && body === "grant_type=client_credentials";
        response.statusCode = ok ? 200 : 401;
        response.end(JSON.stringify(ok ? { access_token: "msst_local", token_type: "Bearer", expires_in: 1800 } : { error: "invalid_client" }));
        return;
      }
      response.end(JSON.stringify({ clients: [], path: request.url }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

module.exports = { start };
