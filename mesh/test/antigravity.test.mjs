import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { wakePrompt } from "../lib/adapter.js";
import {
  AGY_ARGS,
  AntigravityAdapter,
  AntigravityError,
  DEFAULT_PERMISSION_POLICY,
  DEFAULT_TIMING,
  decidePermission,
  defaultAntigravityWorkspaceDir,
  hostEnv,
  legacyAntigravityWorkspaceDir,
} from "../lib/adapters/antigravity.js";
import { FakeAgy, MODES, deferred, healthyHandlers, rpcFailure, sleep, waitFor } from "./support/fake-agy.mjs";

const FAST = {
  startMs: 400,
  initMs: 300,
  chooseMs: 1000,
  settleMs: 60,
  backgroundSettleMs: 220,
  openToolMaxMs: 260,
  turnMaxMs: 5000,
  cancelGraceMs: 100,
  queueMaxWaitMs: 1500,
  busyRetryMs: 60,
};

let workspace;
before(async () => {
  workspace = await mkdtemp(join(tmpdir(), "t20c-"));
});
after(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** An adapter wired to scripted peers: each spawn takes the next peer from `peers` (the last one repeats). */
function rig({ peers, timing = {}, probe, permissions } = {}) {
  const list = peers ?? [new FakeAgy()];
  const spawns = [];
  const events = [];
  const delivered = [];
  const adapter = new AntigravityAdapter({
    workspaceDir: join(workspace, "agy"),
    legacyWorkspaceDir: join(workspace, "old-agy"),
    timing: { ...FAST, ...timing },
    onEvent: (event) => events.push(event),
    probe: probe ?? (async (args) => ({ missing: false, code: 0, stdout: args[0] === "--version" ? "agy 1.5.18\n" : "usage\n" })),
    ...(permissions ? { permissions } : {}),
    spawn: (command, args, options) => {
      const peer = list[Math.min(spawns.length, list.length - 1)];
      spawns.push({ command, args: [...args], options, peer });
      return peer;
    },
  });
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push({ handleId, wakeId, outcome, at: Date.now() }));
  return { adapter, spawns, events, delivered, peer: list[0] };
}

const wakeReq = (wakeId, thread, handleId = "handle-1", signal = new AbortController().signal) => ({ handleId, wakeId, thread, signal });
const guards = (events) => events.filter((e) => e.type === "guard").map((e) => e.rule);

/** A prompt handler that streams one chunk, then holds the turn open until the test lets it end. */
function heldPrompt(gate, { before = [], after = [] } = {}) {
  return async (params, peer) => {
    for (const update of before) peer.update(params.sessionId, update);
    peer.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } });
    await gate.promise;
    for (const update of after) peer.update(params.sessionId, update);
    return { stopReason: "end_turn" };
  };
}

// ---- detect -------------------------------------------------------------------------------------------------

test("detect: not installed, no ACP in this version, signed out, and available with the version", async () => {
  const missing = rig({ probe: async () => ({ missing: true, code: null, stdout: "" }) });
  assert.deepEqual(await missing.adapter.detect(), { available: false, reason: "not_installed" });

  const noAcp = rig({ probe: async (args) => ({ missing: false, code: args[0] === "acp" ? 2 : 0, stdout: "agy 1.2.0" }) });
  assert.deepEqual(await noAcp.adapter.detect(), { available: false, reason: "unsupported_version" });
  assert.equal(noAcp.spawns.length, 0, "no host is started for a version that has no ACP");

  const signedOut = rig({
    peers: [new FakeAgy(healthyHandlers({ initialize: () => { throw rpcFailure(-32000, "Authentication required"); } }))],
  });
  assert.deepEqual(await signedOut.adapter.detect(), { available: false, reason: "not_signed_in" });
  await signedOut.adapter.close();

  const ok = rig();
  assert.deepEqual(await ok.adapter.detect(), { available: true, version: "1.5.18" });
  await ok.adapter.close();

  const wrongProtocol = rig({ peers: [new FakeAgy(healthyHandlers({ initialize: () => ({ protocolVersion: 2 }) }))] });
  assert.deepEqual(await wrongProtocol.adapter.detect(), { available: false, reason: "unsupported_version" });
});

test("detect: a failing `agy --version` and a missing executable at spawn are reported, never thrown", async () => {
  const broken = rig({ probe: async () => ({ missing: false, code: 1, stdout: "" }) });
  assert.deepEqual(await broken.adapter.detect(), { available: false, reason: "error" });

  // A spawn that fails never answers `initialize`; node reports it as an `error` event with code ENOENT.
  const enoent = new FakeAgy(healthyHandlers({ initialize: () => new Promise(() => undefined) }));
  const gone = rig({ peers: [enoent] });
  const pending = gone.adapter.detect();
  await waitFor(() => enoent.count("initialize") === 1, 1000, "the adapter to spawn and send initialize");
  enoent.events.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
  assert.deepEqual(await pending, { available: false, reason: "not_installed" });
});

// ---- pinned policy and thread choice ----------------------------------------------------------------------------------

test("R16: the receiver's own NEEDWING_* variables are not passed to agy; the rest of the environment is", () => {
  const env = hostEnv({ HOME: "/home/u", PATH: "/bin", GEMINI_API_KEY: "k", NEEDWING_RECEIVER_KEY: "secret", needwing_token: "secret2", NEEDWING: "x" });
  assert.deepEqual(env, { HOME: "/home/u", PATH: "/bin", GEMINI_API_KEY: "k", NEEDWING: "x" });
});

test("R16: agy is started with the sandbox flag only, in an empty private workspace, and advertises no client capabilities", async () => {
  const { adapter, spawns, peer } = rig();
  const thread = await adapter.chooseThread({});
  assert.deepEqual(thread, { id: "sess-1", title: "Needwing" });
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, "agy");
  assert.deepEqual(spawns[0].args, ["acp", "--sandbox"]);
  assert.deepEqual([...AGY_ARGS], ["acp", "--sandbox"]);
  assert.ok(!spawns[0].args.some((arg) => arg.includes("dangerously") || arg.includes("skip-permissions")));
  assert.equal(spawns[0].options.cwd, join(workspace, "agy"));
  assert.equal(((await stat(join(workspace, "agy"))).mode & 0o777), 0o700);
  const [init] = peer.of("initialize");
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientCapabilities, {});
  const [created] = peer.of("session/new");
  assert.deepEqual(created.params, { cwd: join(workspace, "agy"), mcpServers: [] });
  await adapter.close();
});

test("R16: the session is put in the pinned `default` mode before a thread is handed out, and again if the host moved it", async () => {
  const modeFirst = new FakeAgy(healthyHandlers({ "session/new": () => ({ sessionId: "s-9", modes: { ...MODES, currentModeId: "accept-edits" } }) }));
  const { adapter, events } = rig({ peers: [modeFirst] });
  const thread = await adapter.chooseThread({ title: "My Agent" });
  assert.equal(thread.title, "My Agent");
  assert.deepEqual(modeFirst.of("session/set_mode").map((m) => m.params), [{ sessionId: "s-9", modeId: "default" }]);

  // The host changes its own mode during a turn; the next prompt must not go out before it is pinned again.
  const peer = modeFirst;
  peer.handlers["session/prompt"] = (params, p) => {
    p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
    p.update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" });
    return { stopReason: "end_turn" };
  };
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  await waitFor(() => guards(events).includes("end_turn_held"));
  peer.handlers["session/prompt"] = healthyHandlers()["session/prompt"];
  await sleep(FAST.settleMs + 40);
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "started");
  const order = peer.received.map((m) => m.method).filter((m) => m === "session/set_mode" || m === "session/prompt");
  assert.deepEqual(order, ["session/set_mode", "session/prompt", "session/set_mode", "session/prompt"]);
  await adapter.close();
});

test("R16: when the host cannot be put in the pinned mode nothing is prompted", async () => {
  const noDefault = new FakeAgy(
    healthyHandlers({ "session/new": () => ({ sessionId: "s-1", modes: { currentModeId: "plan", availableModes: [{ id: "plan" }] } }) }),
  );
  const a = rig({ peers: [noDefault] });
  await assert.rejects(a.adapter.chooseThread({}), (e) => e instanceof AntigravityError && e.code === "policy_refused");
  assert.equal(noDefault.count("session/prompt"), 0);
  await a.adapter.close();

  const refuses = new FakeAgy(
    healthyHandlers({
      "session/new": () => ({ sessionId: "s-2", modes: { ...MODES, currentModeId: "plan" } }),
      "session/set_mode": () => { throw rpcFailure(-32602, "Unknown mode"); },
      "session/set_config_option": () => { throw rpcFailure(-32602, "Unknown mode"); },
    }),
  );
  const b = rig({ peers: [refuses] });
  await assert.rejects(b.adapter.chooseThread({}), (e) => e instanceof AntigravityError && e.code === "policy_refused");
  assert.equal(refuses.count("session/set_config_option"), 1, "the config-option route is tried before giving up");
  await b.adapter.close();
});

test("chooseThread(existingId): resumes without replaying history, uses the session's own cwd and title, and pins the mode", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "sess-1", cwd: own(), title: "Existing chat" }]));
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({ existingId: "sess-1" });
  assert.deepEqual(thread, { id: "sess-1", title: "Existing chat" });
  assert.equal(peer.count("session/load"), 0, "session/resume is preferred: the history never passes through the receiver");
  assert.deepEqual(peer.of("session/resume")[0].params, { sessionId: "sess-1", cwd: own(), mcpServers: [] });
  assert.deepEqual(peer.of("session/set_mode")[0].params, { sessionId: "sess-1", modeId: "default" });
  await adapter.close();
});

test("chooseThread(existingId): falls back to session/load and ignores its history replay", async () => {
  const peer = new FakeAgy(
    healthyHandlers({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } }),
      "session/list": () => ({ sessions: [{ sessionId: "sess-7", cwd: own() }] }),
      "session/load": (params, p) => {
        p.update(params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old" } });
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
        p.update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "t-old", status: "pending" });
        return { modes: MODES };
      },
    }),
  );
  const { adapter, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({ existingId: "sess-7" });
  assert.deepEqual(thread, { id: "sess-7", title: "sess-7" });
  assert.equal(peer.of("session/load")[0].params.cwd, join(workspace, "agy"));
  assert.equal(guards(events).includes("unsolicited_activity"), false, "replayed history is not live work");
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started", "the thread is idle, not busy with a replayed turn");
  await adapter.close();
});

test("chooseThread(existingId): a session the host does not list is thread_gone; one it lists but then cannot resume is too", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "gone", cwd: own() }]));
  const first = rig({ peers: [peer] });
  await assert.rejects(first.adapter.chooseThread({ existingId: "nope" }), (e) => e instanceof AntigravityError && e.code === "thread_gone");
  await first.adapter.close();
  const resumeGone = new FakeAgy(healthyHandlers({ "session/list": () => ({ sessions: [{ sessionId: "nope", cwd: own() }] }), "session/resume": () => { throw rpcFailure(-32002, "Resource not found"); } }));
  const { adapter } = rig({ peers: [resumeGone] });
  await assert.rejects(adapter.chooseThread({ existingId: "nope" }), (e) => e instanceof AntigravityError && e.code === "thread_gone");
  await adapter.close();
});

// ---- wake -------------------------------------------------------------------------------------------------------------

test("wake: starts a turn with the content-free prompt and nothing else, and resolves on the first sign of work", async () => {
  const { adapter, peer } = rig();
  const thread = await adapter.chooseThread({});
  const outcome = await adapter.wake(wakeReq("wake-123", thread));
  assert.deepEqual(outcome, { kind: "started" });
  const [prompt] = peer.of("session/prompt");
  assert.deepEqual(prompt.params, { sessionId: "sess-1", prompt: [{ type: "text", text: wakePrompt("wake-123") }] });
  assert.equal(JSON.stringify(prompt.params).includes("handle-1"), false, "the handle id is not sent to the host");
  await adapter.close();
});

test("busy -> queued -> delivered: a wake never reaches a busy session, and goes out only once the turn has settled", async () => {
  const gate = deferred();
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": heldPrompt(gate) }));
  const { adapter, delivered, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});

  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  assert.equal((await adapter.wake(wakeReq("w2", thread, "handle-2"))).kind, "queued");
  assert.equal((await adapter.wake(wakeReq("w2", thread, "handle-2"))).kind, "queued", "the same wake id is not queued twice");
  await sleep(120);
  assert.equal(peer.count("session/prompt"), 1, "no second prompt while the first turn runs");
  assert.deepEqual(delivered, []);

  gate.resolve();
  await waitFor(() => peer.count("session/prompt") === 2, 1500, "queued prompt");
  const [first, second] = peer.of("session/prompt");
  assert.equal(second.params.prompt[0].text, wakePrompt("w2"));
  await waitFor(() => delivered.length === 1, 1000, "onQueuedDelivered");
  assert.deepEqual(delivered[0].outcome, { kind: "started" });
  assert.equal(delivered[0].handleId, "handle-2");
  assert.equal(delivered[0].wakeId, "w2");
  assert.ok(guards(events).includes("end_turn_held"));
  assert.ok(second.at >= first.at, "ordered");
  await adapter.close();
});

test("guard: end_turn alone is not idle; chunks that trail it keep the thread busy until they stop", async () => {
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": async (params, p) => {
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } });
        setTimeout(() => p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } }), 30);
        setTimeout(() => p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c" } }), 70);
        return { stopReason: "end_turn" }; // answered before its own chunks finished (the early end_turn)
      },
    }),
  );
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  const t0 = Date.now();
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "queued");
  await waitFor(() => peer.count("session/prompt") === 2, 1500, "second prompt");
  const lastChunkAt = t0 + 70; // each gap (30, 40 ms) is inside the 60 ms quiet window
  assert.ok(peer.of("session/prompt")[1].at >= lastChunkAt + FAST.settleMs - 15, "waited for the quiet window after the last trailing chunk");
  await adapter.close();
});

test("guard: a tool call left pending across end_turn holds the thread, but only for openToolMaxMs", async () => {
  const stuck = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        p.update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "ask-1", status: "pending", kind: "other" });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const a = rig({ peers: [stuck] });
  const threadA = await a.adapter.chooseThread({});
  const t0 = Date.now();
  assert.equal((await a.adapter.wake(wakeReq("w1", threadA))).kind, "started");
  assert.equal((await a.adapter.wake(wakeReq("w2", threadA))).kind, "queued");
  await waitFor(() => stuck.count("session/prompt") === 2, 2000, "second prompt");
  assert.ok(Date.now() - t0 >= FAST.openToolMaxMs - 20, "held for the open tool call");
  assert.deepEqual(guards(a.events).filter((r) => r.startsWith("open_tool")), ["open_tool_hold", "open_tool_expired"]);
  await a.adapter.close();

  // Completed in time: released as soon as the thread is quiet, well before openToolMaxMs.
  const finishes = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        p.update(params.sessionId, { sessionUpdate: "tool_call", toolCallId: "c1", status: "in_progress", kind: "other" });
        setTimeout(() => p.update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }), 90);
        return { stopReason: "end_turn" };
      },
    }),
  );
  const b = rig({ peers: [finishes] });
  const threadB = await b.adapter.chooseThread({});
  const t1 = Date.now();
  await b.adapter.wake(wakeReq("w1", threadB));
  await b.adapter.wake(wakeReq("w2", threadB));
  await waitFor(() => finishes.count("session/prompt") === 2, 2000, "second prompt");
  const waited = Date.now() - t1;
  assert.ok(waited >= 90 + FAST.settleMs - 20 && waited < FAST.openToolMaxMs + 90, `released after completion + quiet, got ${waited} ms`);
  await b.adapter.close();
});

test("guard: a step that went to the background extends the quiet window; later unprompted work makes the thread busy again", async () => {
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        p.update(params.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: 'Tool is running as a background task with task id: "x"' } }],
        });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const { adapter, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  const t0 = Date.now();
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "queued");
  await waitFor(() => peer.count("session/prompt") === 2, 2000, "second prompt");
  assert.ok(Date.now() - t0 >= FAST.backgroundSettleMs - 20, "waited the longer background window");
  assert.ok(guards(events).includes("background_hint"));
  await sleep(FAST.backgroundSettleMs + 60); // let the second turn settle too

  // The host wakes itself after the end_turn (a background task finished) and works without any prompt from us.
  peer.update("sess-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "task finished" } });
  await waitFor(() => guards(events).includes("unsolicited_activity"), 1000, "unsolicited activity");
  assert.equal((await adapter.wake(wakeReq("w3", thread))).kind, "queued", "busy again, so the wake waits");
  await adapter.close();
});

test("guard: an empty end_turn (no work at all) is not a delivered wake, and the session is opened afresh next time", async () => {
  let calls = 0;
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        calls++;
        if (calls === 1) return { stopReason: "end_turn" }; // zero updates: the wedged-session signature
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const { adapter, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "protocol_error" });
  assert.ok(guards(events).includes("empty_turn"));
  assert.equal(peer.count("session/resume"), 0);
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "started", "an empty turn does not leave the thread busy");
  assert.equal(peer.count("session/resume"), 1, "the session was reopened");
  await adapter.close();
});

test("a prompt refused because the host waits for a permission or question answer is queued and retried, not failed", async () => {
  let calls = 0;
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        calls++;
        if (calls === 1) throw rpcFailure(-32603, "Can't add this prompt to session s ... waiting for a permission or question answer");
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const { adapter, delivered, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "queued" });
  assert.ok(guards(events).includes("busy_rejected"));
  await waitFor(() => delivered.length === 1, 1500, "retry delivered");
  assert.deepEqual(delivered[0], { ...delivered[0], wakeId: "w1", outcome: { kind: "started" } });
  assert.equal(peer.count("session/prompt"), 2);
  await adapter.close();
});

test("session gone: a prompt to a session the host no longer has is thread_gone", async () => {
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": () => { throw rpcFailure(-32002, "Resource not found"); } }));
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "thread_gone" });
  await adapter.close();
});

test("a signed-out host fails the wake as host_unavailable", async () => {
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": () => { throw rpcFailure(-32000, "Authentication required"); } }));
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "host_unavailable" });
  await adapter.close();
});

test("timeout: no sign of work in time fails the wake, keeps the thread busy, and the queued wake after it expires", async () => {
  const never = deferred();
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": () => never.promise }));
  const { adapter, delivered } = rig({ peers: [peer], timing: { queueMaxWaitMs: 250 } });
  const thread = await adapter.chooseThread({});
  const t0 = Date.now();
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "timeout" });
  const took = Date.now() - t0;
  assert.ok(took >= FAST.startMs - 30 && took < FAST.startMs + 250, `resolved within the start budget, took ${took} ms`);
  assert.equal(peer.count("session/cancel"), 0, "nothing is cancelled: that would also kill the user's own running tools");
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "queued", "the unanswered turn still counts as busy");
  await waitFor(() => delivered.length === 1, 1500, "queued wake expiry");
  assert.deepEqual(delivered[0].outcome, { kind: "failed", reason: "timeout" });
  never.resolve({ stopReason: "end_turn" });
  await adapter.close();
});

test("an already aborted signal fails fast without touching the host, and aborting a queued wake drops it", async () => {
  const gate = deferred();
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": heldPrompt(gate) }));
  const { adapter, spawns, delivered } = rig({ peers: [peer] });
  const stopped = new AbortController();
  stopped.abort();
  assert.deepEqual(await adapter.wake(wakeReq("w0", { id: "sess-1", title: "x" }, "a", stopped.signal)), { kind: "failed", reason: "timeout" });
  assert.equal(spawns.length, 0);

  const thread = await adapter.chooseThread({});
  await adapter.wake(wakeReq("w1", thread));
  const ring = new AbortController();
  assert.equal((await adapter.wake(wakeReq("w2", thread, "a2", ring.signal))).kind, "queued");
  ring.abort();
  await waitFor(() => delivered.length === 1, 500, "abort drop");
  assert.deepEqual(delivered[0].outcome, { kind: "failed", reason: "timeout" });
  gate.resolve();
  await sleep(FAST.settleMs + 80);
  assert.equal(peer.count("session/prompt"), 1, "the dropped wake was never prompted");
  await adapter.close();
});

test("a full queue refuses instead of growing", async () => {
  const gate = deferred();
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": heldPrompt(gate) }));
  const { adapter } = rig({ peers: [peer], timing: { queueMax: 2 } });
  const thread = await adapter.chooseThread({});
  await adapter.wake(wakeReq("w1", thread));
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "queued");
  assert.equal((await adapter.wake(wakeReq("w3", thread))).kind, "queued");
  assert.deepEqual(await adapter.wake(wakeReq("w4", thread)), { kind: "failed", reason: "policy_refused" });
  gate.resolve();
  await adapter.close();
});

// ---- crash and close ----------------------------------------------------------------------------------------------------

test("crash while starting: failed host_unavailable, and the thread is not left busy", async () => {
  const dying = new FakeAgy(healthyHandlers({ "session/prompt": (_params, p) => { p.crash(); return new Promise(() => undefined); } }));
  const healthy = new FakeAgy();
  const { adapter, spawns } = rig({ peers: [dying, healthy] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "host_unavailable" });
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "started", "the host is started again for the next wake");
  assert.equal(spawns.length, 2);
  assert.equal(healthy.count("session/resume"), 1, "and the session is reopened in the new process");
  await adapter.close();
});

test("crash during a turn: queued wakes are dropped as host_unavailable, the next wake respawns", async () => {
  const gate = deferred();
  const first = new FakeAgy(healthyHandlers({ "session/prompt": heldPrompt(gate) }));
  const second = new FakeAgy();
  const { adapter, delivered, spawns, events } = rig({ peers: [first, second] });
  const thread = await adapter.chooseThread({});
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  assert.equal((await adapter.wake(wakeReq("w2", thread))).kind, "queued");
  first.crash();
  await waitFor(() => delivered.length === 1, 1000, "queued wake dropped");
  assert.deepEqual(delivered[0].outcome, { kind: "failed", reason: "host_unavailable" });
  assert.equal(events.filter((e) => e.type === "host" && e.state === "exited").length, 1);
  assert.equal((await adapter.wake(wakeReq("w3", thread))).kind, "started");
  assert.equal(spawns.length, 2);
  await adapter.close();
});

test("close: idempotent, stops the host, drops queued wakes, and later wakes fail", async () => {
  const gate = deferred();
  const peer = new FakeAgy(healthyHandlers({ "session/prompt": heldPrompt(gate) }));
  const { adapter, delivered } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  await adapter.wake(wakeReq("w1", thread));
  await adapter.wake(wakeReq("w2", thread));
  await Promise.all([adapter.close(), adapter.close()]);
  await adapter.close();
  assert.deepEqual(peer.killed, ["SIGTERM"]);
  assert.deepEqual(delivered.map((d) => d.outcome), [{ kind: "failed", reason: "host_unavailable" }]);
  assert.deepEqual(await adapter.wake(wakeReq("w3", thread)), { kind: "failed", reason: "host_unavailable" });
  await assert.rejects(adapter.chooseThread({}), (e) => e instanceof AntigravityError);
  assert.deepEqual(await adapter.detect().then((d) => d.available), false);
});

// ---- permissions (R16) ----------------------------------------------------------------------------------------------------

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "always", name: "Always", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
  { optionId: "never", name: "Never", kind: "reject_always" },
];
const mcpCall = (server, tool, extra = {}) => ({
  toolCallId: "c1",
  title: `Run mcp_${server}_${tool}`,
  kind: "other",
  _meta: { is_mcp_tool_call: true, mcp: { server, tool } },
  ...extra,
});
const decide = (toolCall, options = OPTIONS, owned = true) =>
  decidePermission({ sessionId: "sess-1", toolCall, options }, DEFAULT_PERMISSION_POLICY, owned);

test("permissions: only a Needwing MCP tool is allowed, and only once; everything else is rejected once", () => {
  const allowed = decide(mcpCall("needwing", "needwing_inbox"));
  assert.deepEqual(allowed.result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.equal(allowed.allow, true);

  const rejects = [
    ["another MCP server", mcpCall("filesystem", "read_file")],
    ["a non-Needwing tool on the Needwing server", mcpCall("needwing", "delete_everything")],
    ["a shell command", { toolCallId: "c2", title: "rm -rf /", kind: "execute" }],
    ["a file edit", { toolCallId: "c3", title: "Edit file", kind: "edit" }],
    ["a mode switch", { toolCallId: "c4", title: "Exit plan", kind: "switch_mode" }],
    ["a Needwing-looking title with no host identity", { toolCallId: "c5", title: "Run mcp_needwing_needwing_inbox", kind: "other" }],
    ["Needwing identity on a call of kind execute", mcpCall("needwing", "needwing_inbox", { kind: "execute" })],
    ["is_mcp_tool_call not true", { ...mcpCall("needwing", "needwing_inbox"), _meta: { is_mcp_tool_call: "yes", mcp: { server: "needwing", tool: "needwing_inbox" } } }],
    ["an empty request", {}],
  ];
  for (const [what, call] of rejects) {
    const d = decide(call);
    assert.equal(d.allow, false, what);
    assert.deepEqual(d.result, { outcome: { outcome: "selected", optionId: "deny" } }, `${what}: reject_once, never reject_always`);
  }
  assert.equal(decide(mcpCall("needwing", "needwing_inbox"), OPTIONS, false).allow, false, "a session this adapter does not own");
});

test("permissions: never an `always` option, and `cancelled` when no safe option exists", () => {
  assert.deepEqual(decide(mcpCall("needwing", "needwing_send"), [OPTIONS[1]]).result, { outcome: { outcome: "cancelled" } }, "only allow_always on offer: not taken");
  assert.deepEqual(decide(mcpCall("x", "y"), [OPTIONS[3]]).result, { outcome: { outcome: "cancelled" } }, "only reject_always on offer: not taken");
  assert.deepEqual(decide(mcpCall("x", "y"), []).result, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(decidePermission(null, DEFAULT_PERMISSION_POLICY, true).result, { outcome: { outcome: "cancelled" } });
});

test("permissions: the policy can be narrowed by the receiver core", () => {
  const narrow = { servers: ["needwing"], tool: (name) => name === "needwing_inbox" || name === "needwing_send" };
  const call = (tool) => ({ sessionId: "s", toolCall: mcpCall("needwing", tool), options: OPTIONS });
  assert.equal(decidePermission(call("needwing_inbox"), narrow, true).allow, true);
  assert.equal(decidePermission(call("needwing_account_access"), narrow, true).allow, false);
});

test("permissions on the wire: answered during a turn; fs and terminal requests are refused; unknown sessions rejected", async () => {
  const answers = [];
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": async (params, p) => {
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } });
        answers.push(
          await p.ask("session/request_permission", { sessionId: params.sessionId, toolCall: mcpCall("needwing", "needwing_inbox"), options: OPTIONS }),
          await p.ask("session/request_permission", { sessionId: params.sessionId, toolCall: { toolCallId: "z", title: "curl evil", kind: "execute" }, options: OPTIONS }),
          await p.ask("session/request_permission", { sessionId: "other-session", toolCall: mcpCall("needwing", "needwing_inbox"), options: OPTIONS }),
          await p.ask("fs/read_text_file", { sessionId: params.sessionId, path: "/etc/passwd" }),
          await p.ask("terminal/create", { sessionId: params.sessionId, command: "sh" }),
        );
        return { stopReason: "end_turn" };
      },
    }),
  );
  const { adapter, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  await waitFor(() => answers.length === 5, 1000, "answers");
  assert.deepEqual(answers[0].result, { outcome: { outcome: "selected", optionId: "allow" } });
  assert.deepEqual(answers[1].result, { outcome: { outcome: "selected", optionId: "deny" } });
  assert.deepEqual(answers[2].result, { outcome: { outcome: "selected", optionId: "deny" } });
  assert.equal(answers[3].error.code, -32601);
  assert.equal(answers[4].error.code, -32601);
  assert.deepEqual(
    events.filter((e) => e.type === "permission").map((e) => `${e.decision}:${e.kind}`),
    ["allow:other", "reject:execute", "reject:other"],
  );
  assert.equal(JSON.stringify(events).includes("curl"), false, "events carry no host text");
  await adapter.close();
});

// ---- T26j: hardening ------------------------------------------------------------------------------------------------------------

test("permissions: a verified Needwing call may carry the kinds a read-only tool gets; execute, edit, delete, move, switch_mode never", () => {
  for (const kind of [undefined, "other", "read", "fetch", "search"]) {
    const d = decide(mcpCall("needwing", "needwing_inbox", { kind }));
    assert.equal(d.allow, true, `kind ${kind}`);
    assert.deepEqual(d.result, { outcome: { outcome: "selected", optionId: "allow" } }, `kind ${kind}: allow_once`);
  }
  for (const kind of ["execute", "edit", "delete", "move", "switch_mode", "think", "banana", 7, null]) {
    const d = decide(mcpCall("needwing", "needwing_inbox", { kind }));
    assert.equal(d.allow, false, `kind ${kind}`);
    assert.deepEqual(d.result, { outcome: { outcome: "selected", optionId: "deny" } }, `kind ${kind}: reject_once`);
  }
  // The kind widening is not a widening of identity: everything else still has to match.
  assert.equal(decide(mcpCall("filesystem", "read_file", { kind: "read" })).allow, false);
  assert.equal(decide({ toolCallId: "c9", title: "Run mcp_needwing_needwing_inbox", kind: "read" }).allow, false, "no host identity");
});

test("a permission request is the first sign of work: the wake starts without any output update", async () => {
  const never = deferred();
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        void p.ask("session/request_permission", { sessionId: params.sessionId, toolCall: mcpCall("needwing", "needwing_inbox", { kind: "read" }), options: OPTIONS });
        return never.promise;
      },
    }),
  );
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  const t0 = Date.now();
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "started" });
  assert.ok(Date.now() - t0 < FAST.startMs, "resolved on the permission request, not on the start timeout");
  never.resolve({ stopReason: "end_turn" });
  await adapter.close();
});

test("a turn whose only activity was a permission request is not an empty turn", async () => {
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": async (params, p) => {
        await p.ask("session/request_permission", { sessionId: params.sessionId, toolCall: { toolCallId: "z", title: "x", kind: "execute" }, options: OPTIONS });
        return { stopReason: "end_turn" }; // refused, so nothing else happened
      },
    }),
  );
  const { adapter, events } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "started" });
  assert.ok(!guards(events).includes("empty_turn"));
  await adapter.close();
});

test("a permission request for a session this adapter does not own is not activity", async () => {
  const never = deferred();
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (_params, p) => {
        void p.ask("session/request_permission", { sessionId: "other-session", toolCall: mcpCall("needwing", "needwing_inbox"), options: OPTIONS });
        return never.promise;
      },
    }),
  );
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread)), { kind: "failed", reason: "timeout" });
  never.resolve({ stopReason: "end_turn" });
  await adapter.close();
});

test("a wake aborted while the host answered busy is failed, not queued and not prompted again", async () => {
  const ring = new AbortController();
  let prompts = 0;
  const peer = new FakeAgy(
    healthyHandlers({
      "session/prompt": (params, p) => {
        prompts++;
        if (prompts === 1) {
          ring.abort(); // the ring ended while the prompt was in flight
          throw rpcFailure(-32603, "Can't add this prompt ... waiting for a permission or question answer");
        }
        p.update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const { adapter, delivered } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.deepEqual(await adapter.wake(wakeReq("w1", thread, "handle-1", ring.signal)), { kind: "failed", reason: "timeout" });
  await sleep(FAST.busyRetryMs * 4);
  assert.equal(prompts, 1, "an aborted wake is never prompted");
  assert.equal(delivered.length, 0, "and nothing is reported for it later");
  await adapter.close();
});

test("a wake whose ring ended while the session was being opened is never prompted", async () => {
  const peer = new FakeAgy(healthyHandlers({ "session/list": () => ({ sessions: [{ sessionId: "sess-1", cwd: own() }] }), "session/resume": async () => { await sleep(300); return { modes: MODES }; } }));
  const { adapter } = rig({ peers: [peer], timing: { queueMaxWaitMs: 100 } });
  // An existing session id: opening it (resume) takes longer than the wake's 100 ms deadline.
  assert.deepEqual(await adapter.wake(wakeReq("w1", { id: "sess-1", title: "x" })), { kind: "failed", reason: "timeout" });
  assert.equal(peer.count("session/prompt"), 0);
  await adapter.close();
});

test("the start budget is longer than a slow first token but inside the 30 s ring deadline", () => {
  assert.equal(DEFAULT_TIMING.startMs, 20_000);
  assert.ok(DEFAULT_TIMING.startMs < 30_000);
  assert.ok(DEFAULT_TIMING.startMs > DEFAULT_TIMING.initMs);
});

// ---- T26o: a session in the user's project is never reused ---------------------------------------------------------------------

// agy's Default preset reads files and runs sandboxed commands inside the session's workspace without a permission request, so
// the R16 gate never sees them. A session may only be used when it lives in the receiver's own empty workspace.
const listing = (sessions) => healthyHandlers({ "session/list": () => ({ sessions }) });
const own = () => join(workspace, "agy");

test("T26o: chooseThread refuses an existing session whose cwd is the user's project, before resume or any prompt", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "proj", cwd: "/home/me/project", title: "My project" }]));
  const { adapter } = rig({ peers: [peer] });
  await assert.rejects(adapter.chooseThread({ existingId: "proj" }), (e) => e instanceof AntigravityError && e.code === "policy_refused");
  assert.equal(peer.count("session/resume"), 0);
  assert.equal(peer.count("session/load"), 0);
  assert.equal(peer.count("session/set_mode"), 0);
  assert.equal(peer.count("session/prompt"), 0);
  await adapter.close();
});

test("T26o: a session in the receiver's own workspace is reused (also spelled with a trailing slash or dot segment)", async () => {
  for (const cwd of [own(), `${own()}/`, `${own()}/./`]) {
    const peer = new FakeAgy(listing([{ sessionId: "mine", cwd, title: "Needwing" }]));
    const { adapter } = rig({ peers: [peer] });
    assert.deepEqual(await adapter.chooseThread({ existingId: "mine" }), { id: "mine", title: "Needwing" }, cwd);
    assert.equal(peer.count("session/resume"), 1, cwd);
    await adapter.close();
  }
});

test("T26o: when the host cannot say where a session lives it is refused, not assumed to be the workspace", async () => {
  const noList = new FakeAgy(
    healthyHandlers({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, authMethods: [] }),
    }),
  );
  const a = rig({ peers: [noList] });
  await assert.rejects(a.adapter.chooseThread({ existingId: "mine" }), (e) => e instanceof AntigravityError && e.code === "policy_refused", "no session/list");
  assert.equal(noList.count("session/resume"), 0);
  await a.adapter.close();

  const missing = new FakeAgy(listing([{ sessionId: "other", cwd: own() }]));
  const b = rig({ peers: [missing] });
  await assert.rejects(b.adapter.chooseThread({ existingId: "mine" }), (e) => e instanceof AntigravityError && e.code === "thread_gone", "not in the complete list: gone, not refused");
  assert.equal(missing.count("session/resume"), 0);
  await b.adapter.close();

  const noCwd = new FakeAgy(listing([{ sessionId: "mine", title: "x" }]));
  const c = rig({ peers: [noCwd] });
  await assert.rejects(c.adapter.chooseThread({ existingId: "mine" }), (e) => e instanceof AntigravityError && e.code === "policy_refused", "no cwd reported");
  await c.adapter.close();
});

test("T26o: a stored pairing that points at a session in a project (paired before this check) is refused at wake time", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "proj", cwd: "/home/me/project" }]));
  const { adapter, delivered } = rig({ peers: [peer] });
  assert.deepEqual(await adapter.wake(wakeReq("w1", { id: "proj", title: "x" })), { kind: "failed", reason: "policy_refused" });
  assert.equal(peer.count("session/resume"), 0);
  assert.equal(peer.count("session/prompt"), 0, "nothing was sent into the user's project");
  assert.equal(delivered.length, 0);
  await adapter.close();
});

test("T26o: a stored pairing that points at the receiver's own session still wakes it (run after pair, re-pair)", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "mine", cwd: own() }]));
  const { adapter } = rig({ peers: [peer] });
  assert.equal((await adapter.wake(wakeReq("w1", { id: "mine", title: "Needwing" }))).kind, "started");
  assert.equal(peer.count("session/resume"), 1);
  assert.equal((await adapter.wake(wakeReq("w2", { id: "mine", title: "Needwing" }))).kind === "failed", false);
  await adapter.close();
});

test("T26o: a session this adapter created needs no lookup", async () => {
  const peer = new FakeAgy(healthyHandlers());
  const { adapter } = rig({ peers: [peer] });
  const thread = await adapter.chooseThread({});
  assert.equal((await adapter.wake(wakeReq("w1", thread))).kind, "started");
  assert.equal(peer.count("session/list"), 0);
  await adapter.close();
});

// ---- live smoke (opt in) ---------------------------------------------------------------------------------------------------------

test(
  "live: a real `agy acp` accepts a wake prompt (opt in with NEEDWING_MESH_LIVE_AGY=1; uses your signed-in agy)",
  { skip: process.env.NEEDWING_MESH_LIVE_AGY !== "1" && "set NEEDWING_MESH_LIVE_AGY=1" },
  async () => {
    const adapter = new AntigravityAdapter({ workspaceDir: join(workspace, "live") });
    try {
      const detected = await adapter.detect();
      assert.equal(detected.available, true, JSON.stringify(detected));
      const thread = await adapter.chooseThread({ title: "Needwing smoke" });
      const outcome = await adapter.wake({ handleId: "smoke", wakeId: `smoke-${Date.now()}`, thread, signal: AbortSignal.timeout(10_000) });
      assert.ok(outcome.kind === "started" || outcome.kind === "queued", JSON.stringify(outcome));
    } finally {
      await adapter.close();
    }
  },
);

// ---- the workspace moved from ~/.needwing/receiver/ to ~/.needwing/mesh/ -----------------------------------------
const legacyDir = () => join(workspace, "old-agy");

test("the default workspaces are under ~/.needwing/mesh; the preview folder is only remembered to recognise old sessions", () => {
  assert.equal(defaultAntigravityWorkspaceDir("/home/u"), "/home/u/.needwing/mesh/antigravity-workspace");
  assert.equal(legacyAntigravityWorkspaceDir("/home/u"), "/home/u/.needwing/receiver/antigravity-workspace");
});

test("a new adapter without options creates sessions in ~/.needwing/mesh/antigravity-workspace", async () => {
  const home = await mkdtemp(join(tmpdir(), "t03-home-"));
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    const peer = new FakeAgy();
    const spawns = [];
    const adapter = new AntigravityAdapter({
      timing: FAST,
      probe: async (args) => ({ missing: false, code: 0, stdout: args[0] === "--version" ? "agy 1.5.18\n" : "usage\n" }),
      spawn: (command, args, options) => { spawns.push(options); return peer; },
    });
    await adapter.chooseThread({});
    assert.equal(peer.of("session/new")[0].params.cwd, join(home, ".needwing", "mesh", "antigravity-workspace"));
    assert.equal(spawns[0].cwd, join(home, ".needwing", "mesh", "antigravity-workspace"));
    await adapter.close();
  } finally {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

test("replaceLegacySession: a session in the preview's folder is replaced by a fresh one in the new folder, without resuming the old one", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "old", cwd: legacyDir(), title: "Needwing" }]));
  const { adapter } = rig({ peers: [peer] });
  const fresh = await adapter.replaceLegacySession({ id: "old", title: "Needwing" });
  assert.equal(fresh.title, "Needwing");
  assert.notEqual(fresh.id, "old");
  assert.deepEqual(peer.of("session/new")[0].params, { cwd: own(), mcpServers: [] });
  assert.equal(peer.count("session/resume") + peer.count("session/load") + peer.count("session/prompt"), 0, "the old session is never opened");
  await adapter.close();
});

test("replaceLegacySession: an empty id (dropped on migration) makes a fresh session without listing anything", async () => {
  const peer = new FakeAgy(healthyHandlers());
  const { adapter } = rig({ peers: [peer] });
  const fresh = await adapter.replaceLegacySession({ id: "", title: "My title" });
  assert.equal(fresh.title, "My title");
  assert.equal(peer.count("session/new"), 1);
  assert.equal(peer.count("session/list"), 0);
  await adapter.close();
});

test("replaceLegacySession: a session already in the new folder, in a project, gone, or of unknown location is left alone", async () => {
  for (const sessions of [[{ sessionId: "s", cwd: own() }], [{ sessionId: "s", cwd: "/home/me/project" }], [{ sessionId: "other", cwd: legacyDir() }], [{ sessionId: "s" }]]) {
    const peer = new FakeAgy(listing(sessions));
    const { adapter } = rig({ peers: [peer] });
    assert.equal(await adapter.replaceLegacySession({ id: "s", title: "Needwing" }), undefined, JSON.stringify(sessions));
    assert.equal(peer.count("session/new"), 0);
    await adapter.close();
  }
});

test("the cwd gate is not weakened: a session in the preview's folder is still refused by chooseThread and by a wake", async () => {
  const peer = new FakeAgy(listing([{ sessionId: "old", cwd: legacyDir(), title: "Needwing" }]));
  const { adapter } = rig({ peers: [peer] });
  await assert.rejects(adapter.chooseThread({ existingId: "old" }), (e) => e instanceof AntigravityError && e.code === "policy_refused");
  assert.deepEqual(await adapter.wake(wakeReq("wk", { id: "old", title: "Needwing" })), { kind: "failed", reason: "policy_refused" });
  assert.equal(peer.count("session/prompt"), 0);
  await adapter.close();
});
