// A scripted `codex app-server` peer: newline-delimited JSON-RPC on stdio, no network, no model.
// Every line the client sends is appended to FAKE_LOG as one JSON object so tests can assert on the exact wire traffic.
// Behaviour is selected with FAKE_SCENARIO (see the switch statements); the shapes follow the schema that
// `codex app-server generate-ts` emits for codex-cli 0.172.0.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.FAKE_SCENARIO ?? "normal";
const logFile = process.env.FAKE_LOG;
const turnMs = Number(process.env.FAKE_TURN_MS ?? 60_000);
const userTurnMs = Number(process.env.FAKE_USER_TURN_MS ?? 200);
const record = (entry) => logFile && appendFileSync(logFile, JSON.stringify(entry) + "\n");
const out = (message) => process.stdout.write(JSON.stringify(message) + "\n");

if (scenario === "crash-once") {
  const marker = process.env.FAKE_MARKER;
  if (!existsSync(marker)) {
    writeFileSync(marker, "x");
    process.exit(3); // dies before answering anything
  }
}

const threads = new Map(); // id -> { activeTurn?: string }
let nextThread = 0;
let nextTurn = 0;
let nextServerRequest = 1000;

const policyEcho = (params) => {
  const clamped = scenario === "clamp";
  return {
    approvalPolicy: clamped ? "on-request" : (params.approvalPolicy ?? "on-request"),
    approvalsReviewer: params.approvalsReviewer ?? "user",
    sandbox: params.sandbox === "read-only" && !clamped ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  };
};

const thread = (id, status, name = null) => ({ id, name, status, turns: [] });

function completeTurn(threadId, turnId, status = "completed") {
  const state = threads.get(threadId);
  if (state?.activeTurn === turnId) state.activeTurn = undefined;
  out({ method: "turn/completed", params: { threadId, turn: { id: turnId, status } } });
  out({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  const message = JSON.parse(line);
  record(message);
  const { id, method, params = {} } = message;
  if (method === undefined) return; // a response to one of our server requests
  const reply = (result) => out({ id, result });
  const fail = (code, text) => out({ id, error: { code, message: text } });
  switch (method) {
    case "initialize":
      return reply({ userAgent: "fake/0.172.0", codexHome: "/fake", platformFamily: "unix", platformOs: "linux" });
    case "initialized":
      return;
    case "account/read":
      return reply(scenario === "signed-out" ? { account: null, userId: null, requiresOpenaiAuth: true } : { account: { type: "apiKey" }, userId: null, requiresOpenaiAuth: false });
    case "thread/start": {
      const threadId = `thr_${++nextThread}`;
      threads.set(threadId, {});
      return reply({ thread: thread(threadId, { type: "idle" }), ...policyEcho(params) });
    }
    case "thread/name/set":
      return reply({});
    case "thread/resume": {
      if (params.threadId === "missing") return fail(-32600, `no rollout found for thread id ${params.threadId}`);
      const state = threads.get(params.threadId) ?? {};
      threads.set(params.threadId, state);
      let status = state.activeTurn ? { type: "active", activeFlags: [] } : { type: "idle" };
      if (scenario === "user-busy" && !state.userTurnScheduled) {
        // The user is in this thread with a turn we did not start.
        state.userTurnScheduled = true;
        state.activeTurn = "user_turn_1";
        status = { type: "active", activeFlags: [] };
        setTimeout(() => completeTurn(params.threadId, "user_turn_1"), userTurnMs);
      }
      return reply({ thread: thread(params.threadId, status, "Needwing"), ...policyEcho(params) });
    }
    case "turn/start": {
      if (scenario === "crash") process.exit(4);
      if (scenario === "hang") return; // never answers
      if (scenario === "policy-error") return fail(-32600, "approval policy is not allowed by requirements");
      const state = threads.get(params.threadId);
      if (!state) return fail(-32600, `thread not loaded: ${params.threadId}`);
      if (state.activeTurn) return fail(-32600, "turn already active"); // the adapter must steer instead
      const turnId = `turn_${++nextTurn}`;
      state.activeTurn = turnId;
      out({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId, status: "inProgress" } } });
      if (scenario === "elicit") out({ id: ++nextServerRequest, method: "mcpServer/elicitation/request", params: { threadId: params.threadId } });
      if (scenario === "block-after-start") out({ method: "thread/status/changed", params: { threadId: params.threadId, status: { type: "active", activeFlags: ["waitingOnApproval"] } } });
      setTimeout(() => completeTurn(params.threadId, turnId), turnMs).unref();
      return reply({ turn: { id: turnId, status: "inProgress", items: [] } });
    }
    case "turn/steer": {
      const state = threads.get(params.threadId);
      if (!state?.activeTurn) return fail(-32600, "no active turn to steer");
      if (state.activeTurn !== params.expectedTurnId) return fail(-32600, "expected turn id does not match the active turn");
      return reply({ turnId: state.activeTurn });
    }
    default:
      return fail(-32601, `unknown method ${method}`);
  }
});
