/**
 * Local Needwing stand-in for stage A. Wire shapes follow the AF server:
 * token rotation with a 60 s replay grace, MCP Streamable HTTP JSON responses,
 * and GET /v4/inbox (from=bookmark | since_pos, cursor map, long poll, 422).
 *
 * Tokens are returned to the plugin. This process does not print them.
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const port = Number(process.env.STUB_PORT ?? 18931);
const origin = `http://127.0.0.1:${port}`;
const resource = `${origin}/mcp`;
const scope = "research engage agent:register agent:engage";
const clientId = "needwing-agent";
const GRACE_MS = 60_000;

const stats = {
  refreshRotations: 0,
  refreshReplays: 0,
  inboxRequests: 0,
  inboxAborts: 0,
  inbox422: 0,
  bookmarkPolls: 0,
  mcpCalls: 0,
  inboxAt: [],
  lastInbox: null,
};

let grant = null;
let failRefresh = false;
let head = 0;
let bookmark = 0;
const conversation = [];
const need = { need_requester: [], need_supplier: [] };
const waiters = new Set();

function token() {
  return randomBytes(32).toString("base64url");
}

function issue(body) {
  const level = body.level ?? "verified";
  const expiresIn = Number(body.expires_in ?? 30);
  grant = {
    level,
    agent: typeof body.agent === "string" ? body.agent : undefined,
    access: token(),
    refresh: token(),
    accessExpiresAt: Date.now() + expiresIn * 1000,
    previousRefresh: null,
    previousResult: null,
    previousRotatedAt: 0,
  };
  return tokenBody(grant, expiresIn);
}

function tokenBody(current, expiresIn) {
  return {
    access_token: current.access,
    token_type: "Bearer",
    expires_in: expiresIn,
    refresh_token: current.refresh,
    scope,
    resource,
    client_id: clientId,
    level: current.level,
    ...(current.agent !== undefined ? { agent: current.agent } : {}),
  };
}

function rotate(presented) {
  if (grant === null) return { status: 400, body: { error: "invalid_grant", error_description: "the refresh token is unknown, expired or revoked" } };
  if (failRefresh) {
    failRefresh = false;
    return { status: 400, body: { error: "invalid_grant", error_description: "the refresh token is no longer valid" } };
  }
  if (presented === grant.refresh) {
    const delay = stats.refreshRotations === 0 ? Number(process.env.STUB_REFRESH_DELAY_MS ?? 400) : 0;
    return { delay, run() {
      const nextAccess = token();
      const nextRefresh = token();
      const expiresIn = 30;
      grant.previousRefresh = presented;
      grant.previousRotatedAt = Date.now();
      grant.access = nextAccess;
      grant.refresh = nextRefresh;
      grant.accessExpiresAt = Date.now() + expiresIn * 1000;
      const body = tokenBody(grant, expiresIn);
      grant.previousResult = body;
      stats.refreshRotations += 1;
      return { status: 200, body };
    } };
  }
  if (presented === grant.previousRefresh && Date.now() - grant.previousRotatedAt <= GRACE_MS && grant.previousResult !== null) {
    stats.refreshReplays += 1;
    return { delay: 0, run: () => ({ status: 200, body: grant.previousResult }) };
  }
  return { delay: 0, run: () => ({ status: 400, body: { error: "invalid_grant", error_description: "the refresh token is no longer valid" } }) };
}

function bearer(request) {
  const header = request.headers.authorization ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  return match?.[1];
}

function authorized(request) {
  const access = bearer(request);
  if (grant === null || access === undefined || access !== grant.access || grant.accessExpiresAt <= Date.now()) return false;
  return true;
}

function wwwAuthenticate(missing) {
  const metadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
  if (missing) return `Bearer resource_metadata="${metadata}", scope="${scope}"`;
  return `Bearer error="invalid_token", resource_metadata="${metadata}", scope="${scope}"`;
}

function errorBody(code, message, field) {
  return {
    error: {
      code,
      message,
      retryable: false,
      request_id: `req_${randomBytes(8).toString("hex")}`,
      ...(field !== undefined ? { details: { field } } : {}),
    },
  };
}

function notify() {
  for (const wake of waiters) wake();
  waiters.clear();
}

function page(query) {
  const from = query.get("from");
  const sinceRaw = query.get("since_pos");
  if (from !== null && (from !== "bookmark" || sinceRaw !== null)) {
    return { status: 422, body: errorBody("validation_failed", "Use from=bookmark or since_pos", "from") };
  }
  if (from === null && sinceRaw === null) {
    return { status: 422, body: errorBody("validation_failed", "Use from=bookmark or since_pos", "from") };
  }
  let cursor = {};
  const cursorRaw = query.get("cursor");
  if (cursorRaw !== null) {
    if (cursorRaw.length > 128) return { status: 422, body: errorBody("validation_failed", "Use a map of lane positions", "cursor") };
    try { cursor = JSON.parse(cursorRaw); } catch { return { status: 422, body: errorBody("validation_failed", "Use a map of lane positions", "cursor") }; }
    if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) {
      return { status: 422, body: errorBody("validation_failed", "Use a map of lane positions", "cursor") };
    }
  }
  const start = from === "bookmark" ? bookmark : Number(sinceRaw);
  if (!Number.isInteger(start) || start < 0) return { status: 422, body: errorBody("validation_failed", "Use from=bookmark or since_pos", "since_pos") };
  if (from !== "bookmark" && start > head) {
    stats.inbox422 += 1;
    return { status: 422, body: errorBody("validation_failed", "Position exceeds the inbox", "since_pos") };
  }
  const limit = Math.min(256, Math.max(1, Number(query.get("limit") ?? 100)));
  const visible = conversation.filter((item) => item.pos > start && item.pos <= head);
  const items = visible.slice(0, limit);
  const last = items.at(-1);
  const nextPos = last !== undefined ? last.pos : start;
  const includeNews = grant?.level !== "trial";
  const body = {
    items,
    next_pos: nextPos,
    has_more: visible.length > limit,
    acting_agent: grant?.agent !== undefined ? { id: grant.agent, name: null } : null,
  };
  if (includeNews) {
    const lanes = ["need_requester", "need_supplier"];
    const newsItems = [];
    const nextCursor = { ...cursor };
    for (const lane of lanes) {
      const fromPos = typeof cursor[lane] === "string" ? cursor[lane] : "0";
      const rows = need[lane].filter((item) => BigInt(item.pos) > BigInt(fromPos));
      newsItems.push(...rows);
      const highest = rows.at(-1);
      if (highest !== undefined) nextCursor[lane] = highest.pos;
    }
    newsItems.sort((left, right) => left.pos < right.pos ? -1 : left.pos > right.pos ? 1 : 0);
    const pageItems = newsItems.slice(0, limit);
    body.need_news = { items: pageItems, next_cursor: nextCursor, has_more: newsItems.length > limit };
  }
  return { status: 200, body };
}

const tools = [
  {
    name: "stub_echo",
    description: "Echo a note. Closed schema with no agent field.",
    inputSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"], additionalProperties: false },
  },
  {
    name: "stub_agent_ping",
    description: "Ping as an Agent. Closed schema with an agent field.",
    inputSchema: {
      type: "object",
      properties: { agent: { type: "string" }, note: { type: "string" } },
      required: ["note"],
      additionalProperties: false,
    },
  },
];

function mcp(message) {
  const id = message.id ?? null;
  if (message.method === "initialize") {
    const requested = message.params?.protocolVersion;
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof requested === "string" ? requested : "2025-11-25",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "needwing", version: "0.0.1-spike" },
        },
      },
      session: "stub-session",
    };
  }
  if (message.method === "notifications/initialized" || message.method === "initialized") {
    return { status: 200, body: {} };
  }
  if (message.method === "tools/list") {
    return { status: 200, body: { jsonrpc: "2.0", id, result: { tools } } };
  }
  if (message.method === "tools/call") {
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) {
      return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } } };
    }
    const allowed = new Set(Object.keys(tool.inputSchema.properties));
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) {
        return { status: 200, body: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `rejected extra property ${key}` }], isError: true } } };
      }
    }
    const agent = Object.prototype.hasOwnProperty.call(args, "agent") ? String(args.agent) : "none";
    const note = typeof args.note === "string" ? args.note : "";
    return { status: 200, body: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `note=${note} agent=${agent}` }], isError: false } } };
  }
  return { status: 200, body: { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } } };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function send(response, status, body, extra = {}) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra });
  response.end(payload);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", origin);
  try {
    if (request.method === "GET" && url.pathname === "/__test/stats") {
      send(response, 200, stats);
      return;
    }
    if (request.method === "POST" && url.pathname === "/__test/issue") {
      const body = JSON.parse(await readBody(request) || "{}");
      send(response, 200, issue(body));
      return;
    }
    if (request.method === "POST" && url.pathname === "/__test/expire") {
      if (grant !== null) grant.accessExpiresAt = Date.now() - 1000;
      send(response, 200, { expired: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/__test/fail-refresh") {
      failRefresh = true;
      send(response, 200, { fail: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/__test/rewind") {
      head = 0;
      conversation.length = 0;
      notify();
      send(response, 200, { head });
      return;
    }
    if (request.method === "POST" && url.pathname === "/__test/append") {
      const body = JSON.parse(await readBody(request) || "{}");
      const lane = body.lane ?? "conversation";
      if (lane === "conversation") {
        const texts = Array.isArray(body.texts) ? body.texts : [body.text ?? ""];
        for (const text of texts) {
          head += 1;
          conversation.push({ pos: head, kind: "message", text: String(text) });
        }
      } else if (lane === "need_requester" || lane === "need_supplier") {
        const pos = String((need[lane].at(-1)?.pos !== undefined ? Number(need[lane].at(-1).pos) : 0) + 1);
        need[lane].push({ lane, pos, kind: "news", text: String(body.text ?? "") });
      } else {
        send(response, 422, errorBody("validation_failed", "Unknown inbox lane", "lane"));
        return;
      }
      notify();
      send(response, 200, { head, conversation: conversation.length });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      const raw = await readBody(request);
      const form = new URLSearchParams(raw);
      if (form.get("grant_type") !== "refresh_token") {
        send(response, 400, { error: "unsupported_grant_type", error_description: "only refresh_token is implemented" });
        return;
      }
      if (form.get("client_id") !== null && form.get("client_id") !== clientId) {
        send(response, 400, { error: "invalid_client", error_description: "device and refresh use client needwing-agent" });
        return;
      }
      const outcome = rotate(form.get("refresh_token") ?? "");
      if (outcome.status !== undefined && outcome.run === undefined) {
        send(response, outcome.status, outcome.body);
        return;
      }
      if (outcome.delay > 0) await new Promise((resolve) => setTimeout(resolve, outcome.delay));
      const result = outcome.run();
      send(response, result.status, result.body);
      return;
    }
    if (url.pathname === "/mcp") {
      if (request.method === "GET" || request.method === "DELETE") {
        send(response, 405, { error: "method_not_allowed" });
        return;
      }
      stats.mcpCalls += 1;
      if (!authorized(request)) {
        const missing = bearer(request) === undefined;
        send(response, 401, undefined, { "www-authenticate": wwwAuthenticate(missing) });
        return;
      }
      const message = JSON.parse(await readBody(request) || "{}");
      const result = mcp(message);
      const headers = result.session !== undefined ? { "mcp-session-id": result.session } : {};
      send(response, result.status, result.body, headers);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v4/inbox") {
      stats.inboxRequests += 1;
      stats.inboxAt.push(Date.now());
      stats.lastInbox = Object.fromEntries(url.searchParams.entries());
      if (url.searchParams.get("from") === "bookmark") stats.bookmarkPolls += 1;
      request.on("close", () => {
        if (!response.writableEnded) stats.inboxAborts += 1;
      });
      if (!authorized(request)) {
        send(response, 401, errorBody("auth_required", "Sign in or provide a valid API key."));
        return;
      }
      const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get("wait_ms") ?? 0)));
      let result = page(url.searchParams);
      if (result.status === 200 && result.body.items.length === 0 && result.body.need_news?.items.length !== undefined && result.body.need_news.items.length === 0 && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          const wake = () => { clearTimeout(timer); resolve(); };
          waiters.add(wake);
          request.on("close", wake);
        });
        if (response.writableEnded) return;
        result = page(url.searchParams);
      } else if (result.status === 200 && result.body.items.length === 0 && result.body.need_news === undefined && waitMs > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          const wake = () => { clearTimeout(timer); resolve(); };
          waiters.add(wake);
          request.on("close", wake);
        });
        if (response.writableEnded) return;
        result = page(url.searchParams);
      }
      send(response, result.status, result.body);
      return;
    }
    send(response, 404, errorBody("not_found", "Route not found"));
  } catch (error) {
    send(response, 500, { error: "internal", message: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`stub listening ${origin}`);
});
