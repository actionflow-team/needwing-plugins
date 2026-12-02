import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import manifest from "../package.json" with { type: "json" };
import dsh from "@deepseek-ai/dsh-llm/package.json" with { type: "json" };
import { grantFromToken } from "../lib/connect.js";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { McpBridge } from "../lib/mcp-bridge.js";
import { MemoryCredentials } from "./support/fixture.mjs";
import { decideRoute } from "../lib/http.js";

function routeFor(url) {
  const host = url.hostname;
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  return loopback ? { proxied: false } : { proxied: true, proxy: "http://proxy.internal:8080" };
}

test("loopback bypasses the proxy and a public host uses the route", () => {
  assert.deepEqual(decideRoute(new URL("https://127.0.0.1:12345/mcp"), routeFor), { proxied: false, host: "127.0.0.1:12345" });
  assert.deepEqual(decideRoute(new URL("https://example.com/mcp"), routeFor), { proxied: true, host: "example.com" });
});

test("the decision keeps the host and drops the proxy URL", () => {
  const decision = decideRoute(new URL("https://example.com/mcp"), routeFor);
  assert.equal(JSON.stringify(decision).includes("proxy.internal"), false);
});

test("every outbound request uses the plugin and host versions and forbids credential redirects", async (t) => {
  const { proxiedFetch } = await import("../lib/http.js");
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.headers.get("user-agent"), `needwing-dsh/${manifest.version} (dsh/${dsh.version})`);
    assert.equal(init.redirect, "error");
    return new Response(null, { status: 204 });
  });
  const response = await proxiedFetch("http://127.0.0.1:12345/v4/connect/version", {
    headers: { "user-agent": "test override" },
  });
  assert.equal(response.status, 204);
});


test("an authenticated MCP connection refuses even a same-origin HTTP redirect", async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push({ path: request.url, bearer: request.headers.authorization });
    if (request.url === "/mcp") {
      response.writeHead(307, { location: "/unexpected" }).end();
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const credentials = new MemoryCredentials();
  const grant = grantFromToken(origin, "verified", {
    access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600,
  });
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grant));
  const bridge = new McpBridge(
    { credentials, tools: { schemas: () => [] } },
    { onAuthState() {} },
  );
  t.after(() => bridge.close());
  await assert.rejects(bridge.connect(grant, AbortSignal.timeout(2_000)));
  assert.deepEqual(requests, [{ path: "/mcp", bearer: "Bearer synthetic-access" }]);
});
