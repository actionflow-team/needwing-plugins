// A scripted ACP peer standing in for `agy acp`: newline-delimited JSON-RPC over in-memory stdio streams.
// It satisfies the RpcChild shape (stdin/stdout/stderr, on("exit"|"error"), kill) so the adapter's real framing code runs.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitFor(condition, ms = 2000, what = "condition") {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export const MODES = {
  currentModeId: "default",
  availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "plan" }],
};

/** Default behaviour of a healthy agy 1.5.x; a test overrides the methods it cares about. */
export function healthyHandlers(overrides = {}) {
  return {
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {} } },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.18" },
      authMethods: [],
    }),
    "session/new": () => ({ sessionId: "sess-1", modes: MODES }),
    "session/resume": () => ({ modes: { ...MODES, currentModeId: "accept-edits" } }),
    "session/load": () => ({ modes: MODES }),
    "session/list": () => ({ sessions: [{ sessionId: "sess-1", cwd: "/work/project", title: "Existing chat" }] }),
    "session/set_mode": () => ({}),
    "session/prompt": (params, peer) => {
      peer.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return { stopReason: "end_turn" };
    },
    ...overrides,
  };
}

export class FakeAgy {
  constructor(handlers = healthyHandlers()) {
    this.handlers = handlers;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.events = new EventEmitter();
    this.received = [];
    this.killed = [];
    this.exited = false;
    this.asked = new Map();
    this.nextAsk = 1000;
    let buffer = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim()) this.#message(JSON.parse(line));
        newline = buffer.indexOf("\n");
      }
    });
    this.stdin.on("error", () => undefined);
  }

  // --- RpcChild
  on(event, listener) {
    this.events.on(event, listener);
    return this;
  }
  kill(signal) {
    this.killed.push(signal);
    queueMicrotask(() => this.exit(null, signal));
    return true;
  }

  // --- scripting
  exit(code = 1, signal = null) {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.events.emit("exit", code, signal);
  }
  crash() {
    this.exit(1, null);
  }
  send(message) {
    if (!this.exited) this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
  notify(method, params) {
    this.send({ method, params });
  }
  update(sessionId, update) {
    this.notify("session/update", { sessionId, update });
  }
  /** An agent-to-client request; resolves with the whole response message. */
  ask(method, params) {
    const id = this.nextAsk++;
    const reply = deferred();
    this.asked.set(id, reply);
    this.send({ id, method, params });
    return reply.promise;
  }
  count(method) {
    return this.received.filter((m) => m.method === method).length;
  }
  of(method) {
    return this.received.filter((m) => m.method === method);
  }

  async #message(message) {
    if (message.method === undefined) {
      this.asked.get(message.id)?.resolve(message);
      this.asked.delete(message.id);
      return;
    }
    this.received.push({ method: message.method, params: message.params, at: Date.now() });
    if (message.id === undefined) return;
    const handler = this.handlers[message.method];
    if (!handler) return this.send({ id: message.id, error: { code: -32601, message: "Method not found" } });
    try {
      this.send({ id: message.id, result: await handler(message.params, this) });
    } catch (error) {
      if (this.exited) return;
      this.send({ id: message.id, error: { code: error.code ?? -32603, message: error.message ?? "error" } });
    }
  }
}

export const rpcFailure = (code, message) => Object.assign(new Error(message), { code });
