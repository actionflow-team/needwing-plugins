// A fake Needwing server for the Needwing Mesh tests: the device flow, the counts-only watch and the reserve, each scripted by the test.
// It records every request (including the Authorization header) so a test can check what crossed the wire.

import { createServer } from "node:http";

export const KEY = `afw_${"k".repeat(43)}`;
export const HANDLE = "a1b2c3d4e5f60718";
export const HANDLE_2 = "0123456789abcdef";

const readBody = (request) => new Promise((resolve) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
});

/** `reply(status, body)` answers; `DROP` closes the socket without an answer (a lost response). */
export const DROP = Symbol("drop");
export const reply = (status, body, headers = {}) => ({ status, body, headers });

export async function startFakeAf(t, scripts = {}) {
  const calls = { device: [], token: [], watch: [], reserve: [] };
  const handlers = {
    device: scripts.device ?? (() => reply(200, { device_code: "dc_1", user_code: "BCDF-GHJK", verification_uri: "https://needwing.test/activate", verification_uri_complete: "https://needwing.test/activate?user_code=BCDF-GHJK", expires_in: 1200, interval: 5 })),
    token: scripts.token ?? (() => reply(200, { access_token: KEY, token_type: "Bearer", device_id: "dev_1", handles: [HANDLE], receiver_generation: 1 })),
    watch: scripts.watch ?? (() => reply(200, { handles: [] })),
    reserve: scripts.reserve ?? (() => reply(200, { decision: "already_handled", handle: HANDLE })),
  };
  const sockets = new Set();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://x");
    const text = await readBody(request);
    const base = { at: Date.now(), auth: request.headers.authorization, path: url.pathname };
    let name, call;
    if (request.method === "POST" && url.pathname === "/oauth/device_authorization") { name = "device"; call = { ...base, form: Object.fromEntries(new URLSearchParams(text)) }; }
    else if (request.method === "POST" && url.pathname === "/oauth/token") { name = "token"; call = { ...base, form: Object.fromEntries(new URLSearchParams(text)) }; }
    else if (request.method === "GET" && url.pathname === "/v4/inbox/watch") {
      name = "watch";
      const cursor = url.searchParams.get("cursor");
      call = { ...base, waitMs: Number(url.searchParams.get("wait_ms")), cursor: cursor === null ? undefined : JSON.parse(cursor), url: request.url };
    } else if (request.method === "POST" && url.pathname === "/v4/inbox/watch/reserve") { name = "reserve"; call = { ...base, body: JSON.parse(text) }; }
    else { response.writeHead(404).end("{}"); return; }
    calls[name].push(call);
    const result = await handlers[name](call, calls[name].length - 1, calls);
    if (result === DROP) { request.socket.destroy(); return; }
    response.writeHead(result.status, { "content-type": "application/json", ...result.headers });
    response.end(JSON.stringify(result.body));
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, calls, set: (name, fn) => { handlers[name] = fn; } };
}

/** One handle's entry in a watch answer. */
export const lane = (handle, cursor, { changed = true, conversation = 1, intent = 0, unacked = true } = {}) => ({
  handle, changed, cursor, has_unacked: unacked, lanes: { conversation, intent },
});
