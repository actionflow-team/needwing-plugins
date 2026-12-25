import assert from "node:assert/strict";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { wakePrompt } from "../lib/adapter.js";
import { RpcConnection } from "../lib/adapters/codex-rpc.js";
import { CODEX_UNATTENDED_FEATURES, CODEX_UNATTENDED_POLICY, CodexAdapter, CodexAdapterError, codexLaunchArgs, defaultCodexWorkspaceDir, compareVersions, declineServerRequest, MIN_CODEX_VERSION } from "../lib/adapters/codex.js";
import { fakeAdapter, fakeCodexBinary, request, scratch, until, FAKE_SERVER } from "./support/fixture.mjs";

const PINNED = { approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } };

// A thread stored by the receiver core from an earlier run: this child has not seen it yet, so the first wake resumes it.
const STORED = { id: "thr_stored", title: "Needwing" };

async function stored(t, scenario, options, env) {
  return { ...(await fakeAdapter(t, scenario, options, env)), thread: STORED };
}

async function pair(t, scenario, options, env) {
  const fixture = await fakeAdapter(t, scenario, options, env);
  const thread = await fixture.adapter.chooseThread({});
  return { ...fixture, thread };
}

test("chooseThread starts a thread titled Needwing under the pinned policy", async (t) => {
  const { adapter, calls, thread } = await pair(t, "normal");
  assert.deepEqual(thread, { id: "thr_1", title: "Needwing" });
  const [start] = await calls("thread/start");
  assert.equal(start.params.approvalPolicy, "never");
  assert.equal(start.params.approvalsReviewer, "user");
  assert.equal(start.params.sandbox, "read-only");
  const [name] = await calls("thread/name/set");
  assert.deepEqual(name.params, { threadId: "thr_1", name: "Needwing" });
  assert.deepEqual(await adapter.chooseThread({ title: "Inbox" }), { id: "thr_2", title: "Inbox" });
});

test("initialize stays on the stable API and opts out of item content", async (t) => {
  const { calls } = await pair(t, "normal");
  const [init] = await calls("initialize");
  assert.equal(init.params.capabilities.experimentalApi, false);
  const optOut = init.params.capabilities.optOutNotificationMethods;
  for (const method of ["item/started", "item/completed", "item/agentMessage/delta"]) assert.ok(optOut.includes(method), method);
  for (const method of ["turn/started", "turn/completed", "thread/status/changed"]) assert.ok(!optOut.includes(method), method);
  assert.equal((await calls("initialized")).length, 1);
});

test("wake resumes the thread and starts a turn with the wake prompt and the full policy", async (t) => {
  const { adapter, calls, thread } = await stored(t, "normal");
  const outcome = await adapter.wake(request(thread, "w-1"));
  assert.deepEqual(outcome, { kind: "started" });
  const [resume] = await calls("thread/resume");
  assert.deepEqual(resume.params, { threadId: "thr_stored", approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only", excludeTurns: true });
  const [start] = await calls("turn/start");
  assert.deepEqual(start.params, { threadId: "thr_stored", input: [{ type: "text", text: wakePrompt("w-1"), text_elements: [] }], ...PINNED });
});

test("the wake id is the only variable in anything sent to the host", async (t) => {
  const { adapter, read, thread } = await pair(t, "normal");
  await adapter.wake(request(thread, "w-1", { handleId: "agent-secret-id" }));
  const wire = JSON.stringify(await read());
  assert.ok(!wire.includes("agent-secret-id"));
  assert.ok(wire.includes(wakePrompt("w-1")));
});

test("a second wake steers the running turn it started instead of starting another", async (t) => {
  const { adapter, calls, thread } = await stored(t, "normal");
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "started" });
  assert.deepEqual(await adapter.wake(request(thread, "w-2")), { kind: "steered" });
  assert.equal((await calls("turn/start")).length, 1);
  const [steer] = await calls("turn/steer");
  assert.deepEqual(steer.params, { threadId: "thr_stored", expectedTurnId: "turn_1", input: [{ type: "text", text: wakePrompt("w-2"), text_elements: [] }] });
  assert.ok(!("sandboxPolicy" in steer.params), "turn/steer takes no policy override, so only our own turns are ever steered");
  assert.equal((await calls("thread/resume")).length, 1, "the thread is resumed once per child");
});

test("concurrent wakes never start two turns", async (t) => {
  const { adapter, calls, thread } = await pair(t, "normal");
  const outcomes = await Promise.all(["a", "b", "c"].map((id) => adapter.wake(request(thread, id))));
  assert.deepEqual(outcomes.map((o) => o.kind).sort(), ["started", "steered", "steered"]);
  assert.equal((await calls("turn/start")).length, 1);
});

test("every turn/start carries the pinned policy, including after a turn completed", async (t) => {
  const { adapter, calls, thread } = await pair(t, "normal", {}, { FAKE_TURN_MS: "50" });
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "started");
  await until(async () => (await adapter.wake(request(thread, `w-${Date.now()}`))).kind === "started");
  const starts = await calls("turn/start");
  assert.ok(starts.length >= 2);
  for (const start of starts) {
    assert.equal(start.params.approvalPolicy, CODEX_UNATTENDED_POLICY.approvalPolicy);
    assert.equal(start.params.approvalsReviewer, CODEX_UNATTENDED_POLICY.approvalsReviewer);
    assert.deepEqual(start.params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  }
});

test("a turn the user is running is queued, then delivered once the thread is idle", async (t) => {
  const { adapter, calls, read, thread } = await stored(t, "user-busy", {}, { FAKE_USER_TURN_MS: "300" });
  const delivered = [];
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push({ handleId, wakeId, outcome }));
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "queued" });
  assert.equal((await calls("turn/start")).length, 0);
  assert.equal((await calls("turn/steer")).length, 0, "a turn we did not start is never steered");
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { handleId: "handle-1", wakeId: "w-1", outcome: { kind: "started" } });
  const methods = (await read()).map((entry) => entry.method);
  assert.ok(methods.indexOf("turn/start") > methods.indexOf("thread/resume"));
  const [start] = await calls("turn/start");
  assert.equal(start.params.approvalPolicy, "never");
});

test("a thread waiting on approval is queued even when the running turn is ours", async (t) => {
  const { adapter, calls, thread } = await pair(t, "block-after-start");
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "started" });
  await until(async () => (await adapter.wake(request(thread, "w-2"))).kind === "queued");
  assert.equal((await calls("turn/steer")).length, 0);
});

test("a queued wake that never gets an idle thread is dropped with failed/timeout", async (t) => {
  const { adapter, thread } = await stored(t, "user-busy", { queuedMaxAgeMs: 150 }, { FAKE_USER_TURN_MS: "60000" });
  const delivered = [];
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push(outcome));
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "queued");
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { kind: "failed", reason: "timeout" });
});

test("a thread that no longer exists maps to failed/thread_gone", async (t) => {
  const { adapter } = await fakeAdapter(t, "normal");
  assert.deepEqual(await adapter.wake(request({ id: "missing", title: "Needwing" }, "w-1")), { kind: "failed", reason: "thread_gone" });
  await assert.rejects(adapter.chooseThread({ existingId: "missing" }), (error) => error instanceof CodexAdapterError && error.code === "thread_gone");
});

test("chooseThread can resume an existing thread", async (t) => {
  const { adapter } = await fakeAdapter(t, "normal");
  assert.deepEqual(await adapter.chooseThread({ existingId: "thr_9" }), { id: "thr_9", title: "Needwing" });
});

test("a host that answers nothing times out within the wake deadline", async (t) => {
  const { adapter, thread } = await pair(t, "hang", { wakeTimeoutMs: 300 });
  const began = Date.now();
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "timeout" });
  assert.ok(Date.now() - began < 2000);
});

test("an aborted wake request is failed/timeout", async (t) => {
  const { adapter, thread } = await pair(t, "hang");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  assert.deepEqual(await adapter.wake(request(thread, "w-1", { signal: controller.signal })), { kind: "failed", reason: "timeout" });
});

test("a child that crashes mid-wake is failed/host_unavailable, and the next wake starts a fresh child", async (t) => {
  const { adapter, thread } = await pair(t, "crash");
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "host_unavailable" });
  // The scenario crashes on every turn/start; the point is that the adapter respawns and tries again rather than staying broken.
  assert.deepEqual(await adapter.wake(request(thread, "w-2")), { kind: "failed", reason: "host_unavailable" });
});

test("a child that dies at startup is host_unavailable, then recovers once it can run", async (t) => {
  const { adapter } = await fakeAdapter(t, "crash-once");
  const thread = { id: "thr_1", title: "Needwing" };
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "host_unavailable" });
  assert.deepEqual(await adapter.wake(request(thread, "w-2")), { kind: "started" }, "a second child must be started");
});

test("a binary that cannot be started is host_unavailable", async (t) => {
  const adapter = new CodexAdapter({ launch: { command: "/nonexistent/needwing-codex", args: [] }, workspaceDir: join(await scratch(t), "ws") });
  t.after(() => adapter.close());
  assert.deepEqual(await adapter.wake(request({ id: "thr_1", title: "Needwing" }, "w-1")), { kind: "failed", reason: "host_unavailable" });
});

test("a host that clamps the policy is refused before any turn starts", async (t) => {
  const { adapter, calls } = await fakeAdapter(t, "clamp");
  assert.deepEqual(await adapter.wake(request({ id: "thr_1", title: "Needwing" }, "w-1")), { kind: "failed", reason: "policy_refused" });
  assert.equal((await calls("turn/start")).length, 0);
  await assert.rejects(adapter.chooseThread({}), (error) => error.code === "policy_refused");
});

test("a host that rejects the turn on policy grounds is failed/policy_refused", async (t) => {
  const { adapter, thread } = await pair(t, "policy-error");
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "policy_refused" });
});

test("every server request is refused, never left hanging", async (t) => {
  const { adapter, read, thread } = await pair(t, "elicit");
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "started");
  const answer = await until(async () => (await read()).find((entry) => entry.id === 1001 && entry.method === undefined));
  assert.deepEqual(answer.result, { action: "decline", content: null, _meta: null });
});

test("declineServerRequest covers the approval requests and rejects unknown methods", () => {
  assert.deepEqual(declineServerRequest("item/commandExecution/requestApproval"), { decision: "decline" });
  assert.deepEqual(declineServerRequest("item/fileChange/requestApproval"), { decision: "decline" });
  assert.deepEqual(declineServerRequest("item/permissions/requestApproval"), { permissions: {}, scope: "turn" });
  assert.deepEqual(declineServerRequest("item/tool/requestUserInput"), { answers: {} });
  assert.deepEqual(declineServerRequest("execCommandApproval"), { decision: { denied: { rejection: "unattended" } } });
  assert.throws(() => declineServerRequest("item/tool/call"), { code: -32601 });
});

test("launch arguments pin approval, sandbox, the shell switch and the Needwing MCP approval", () => {
  const pins = ["-c", 'approval_policy="never"', "-c", 'sandbox_mode="read-only"', "-c", "features.shell_tool=false", "-c", "features.view_image=false", "-c", "features.multi_agent=false"];
  assert.deepEqual(codexLaunchArgs(), ["app-server", ...pins, "-c", 'mcp_servers.needwing.default_tools_approval_mode="approve"']);
  // A narrow list also pins the server default to `prompt`, so a wider default in the user's config cannot approve the other tools.
  assert.deepEqual(codexLaunchArgs({ mcpServerName: "nw", approveTools: ["needwing_inbox", "needwing_send"] }), [
    "app-server",
    ...pins,
    "-c", 'mcp_servers.nw.default_tools_approval_mode="prompt"',
    "-c", 'mcp_servers.nw.tools.needwing_inbox.approval_mode="approve"',
    "-c", 'mcp_servers.nw.tools.needwing_send.approval_mode="approve"',
  ]);
  assert.deepEqual(codexLaunchArgs({ approveTools: [] }).slice(-2), ["-c", 'mcp_servers.needwing.default_tools_approval_mode="prompt"']);
  assert.throws(() => codexLaunchArgs({ mcpServerName: 'x"\n[evil]' }), TypeError);
  assert.throws(() => codexLaunchArgs({ approveTools: ["a.b"] }), TypeError);
});

test("the shell switch is part of the frozen policy", () => {
  assert.equal(CODEX_UNATTENDED_FEATURES.shell_tool, false);
  assert.equal(CODEX_UNATTENDED_FEATURES.view_image, false);
  assert.ok(Object.isFrozen(CODEX_UNATTENDED_FEATURES));
});

test("the pinned policy is the most restrictive one that still reaches MCP tools", () => {
  assert.equal(CODEX_UNATTENDED_POLICY.approvalPolicy, "never");
  assert.equal(CODEX_UNATTENDED_POLICY.sandbox, "read-only");
  assert.deepEqual(CODEX_UNATTENDED_POLICY.sandboxPolicy, { type: "readOnly", networkAccess: false });
  assert.equal(CODEX_UNATTENDED_POLICY.approvalsReviewer, "user");
  assert.ok(Object.isFrozen(CODEX_UNATTENDED_POLICY));
});

test("detect: not installed, too old, signed out, available", async (t) => {
  assert.deepEqual(await new CodexAdapter({ command: "/nonexistent/codex" }).detect(), { available: false, reason: "not_installed" });

  const old = await fakeCodexBinary(t, "0.171.0");
  assert.deepEqual(await new CodexAdapter({ command: old }).detect(), { available: false, reason: "unsupported_version" });

  const current = await fakeCodexBinary(t, MIN_CODEX_VERSION);
  const launch = { command: process.execPath, args: [FAKE_SERVER] };
  const workspaceDir = join(await scratch(t), "ws");
  const signedOut = new CodexAdapter({ command: current, launch, workspaceDir, env: { ...process.env, FAKE_SCENARIO: "signed-out" }, startupTimeoutMs: 3000 });
  t.after(() => signedOut.close());
  assert.deepEqual(await signedOut.detect(), { available: false, reason: "not_signed_in" });

  const ready = new CodexAdapter({ command: current, launch, workspaceDir, env: { ...process.env, FAKE_SCENARIO: "normal" }, startupTimeoutMs: 3000 });
  t.after(() => ready.close());
  assert.deepEqual(await ready.detect(), { available: true, version: MIN_CODEX_VERSION });
});

test("close is idempotent and a closed adapter fails wakes without spawning", async (t) => {
  const { adapter, thread } = await pair(t, "normal");
  await adapter.close();
  await adapter.close();
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "host_unavailable" });
});

test("version comparison", () => {
  assert.ok(compareVersions("0.172.0", "0.172.0") === 0);
  assert.ok(compareVersions("0.172.1", "0.172.0") > 0);
  assert.ok(compareVersions("0.99.0", "0.172.0") < 0);
  assert.ok(compareVersions("1.0.0", "0.172.0") > 0);
});

// ---- T26j: hardening ----------------------------------------------------------------------------------------------------

test("the child runs in an empty 0700 workspace with NEEDWING_* scrubbed from its environment", async (t) => {
  const { adapter, calls, dir } = await fakeAdapter(t, "normal", {}, { NEEDWING_RECEIVER_KEY: "nw-secret", needwing_lower: "x", KEEP_ME: "1" });
  await adapter.chooseThread({});
  const [child] = await calls("__child");
  const workspace = join(dir, "workspace");
  assert.equal(await realpath(child.cwd), await realpath(workspace));
  assert.equal((await stat(workspace)).mode & 0o777, 0o700);
  assert.deepEqual(child.needwingEnv, [], "no NEEDWING_* variable reaches the host");
});

test("an existing workspace with loose permissions is tightened to 0700, and a file in its place is refused", async (t) => {
  const { chmod, mkdir, writeFile } = await import("node:fs/promises");
  const base = await scratch(t);
  await mkdir(join(base, "open"), { mode: 0o755 });
  await chmod(join(base, "open"), 0o755);
  const loose = await fakeAdapter(t, "normal", { workspaceDir: join(base, "open") });
  await loose.adapter.chooseThread({});
  assert.equal((await stat(join(base, "open"))).mode & 0o777, 0o700);

  await writeFile(join(base, "file"), "x");
  const blocked = await fakeAdapter(t, "normal", { workspaceDir: join(base, "file") });
  assert.deepEqual(await blocked.adapter.wake(request({ id: "thr_1", title: "Needwing" }, "w-1")), { kind: "failed", reason: "host_unavailable" });
  assert.equal((await blocked.calls("initialize")).length, 0, "nothing was spawned");
});

test("the default workspace is ~/.needwing/mesh/codex-workspace, and a new thread starts there", async (t) => {
  assert.equal(defaultCodexWorkspaceDir("/home/u"), "/home/u/.needwing/mesh/codex-workspace");
  const home = await scratch(t);
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  const { adapter, calls } = await fakeAdapter(t, "normal", { workspaceDir: undefined });
  await adapter.chooseThread({});
  const [start] = await calls("thread/start");
  assert.equal(await realpath(start.params.cwd), await realpath(join(home, ".needwing", "mesh", "codex-workspace")));
});

test("a new thread starts in the workspace; a resumed one keeps its own cwd", async (t) => {
  const { adapter, calls, dir } = await fakeAdapter(t, "normal");
  await adapter.chooseThread({});
  const [start] = await calls("thread/start");
  assert.equal(start.params.cwd, join(dir, "workspace"));
  await adapter.chooseThread({ existingId: "thr_9" });
  const [resume] = await calls("thread/resume");
  assert.ok(!("cwd" in resume.params), "the user's thread keeps the user's working directory");
});

test("the effective config is read back and a host that still has a shell is refused before any thread or turn", async (t) => {
  for (const scenario of ["shell-on", "shell-unreported"]) {
    const { adapter, calls } = await fakeAdapter(t, scenario);
    assert.deepEqual(await adapter.wake(request({ id: "thr_1", title: "Needwing" }, "w-1")), { kind: "failed", reason: "policy_refused" }, scenario);
    await assert.rejects(adapter.chooseThread({}), (error) => error instanceof CodexAdapterError && error.code === "policy_refused", scenario);
    assert.equal((await calls("thread/start")).length + (await calls("thread/resume")).length + (await calls("turn/start")).length, 0, scenario);
  }
  const { adapter, calls } = await fakeAdapter(t, "normal");
  await adapter.chooseThread({});
  const [read] = await calls("config/read");
  assert.equal(read.params.includeLayers, false);
});

test("an aborted request is never queued, and one aborted while queued is dropped with failed/timeout", async (t) => {
  const { adapter, thread } = await stored(t, "user-busy", {}, { FAKE_USER_TURN_MS: "60000" });
  const delivered = [];
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push({ wakeId, outcome }));
  const controller = new AbortController();
  assert.equal((await adapter.wake(request(thread, "w-1", { signal: controller.signal }))).kind, "queued");
  controller.abort();
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { wakeId: "w-1", outcome: { kind: "failed", reason: "timeout" } });

  // Aborted while the host answered "busy": nobody waits, so the wake is failed outright instead of queued.
  const late = new AbortController();
  const pending = adapter.wake(request(thread, "w-2", { signal: late.signal }));
  late.abort();
  assert.deepEqual(await pending, { kind: "failed", reason: "timeout" });
  assert.equal(delivered.length, 1, "w-2 was never queued, so nothing is reported for it later");
});

test("a re-queued wake keeps its original deadline", async (t) => {
  const { adapter, thread } = await stored(t, "user-busy-twice", { queuedMaxAgeMs: 700 }, { FAKE_USER_TURN_MS: "250" });
  const delivered = [];
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push({ at: Date.now(), outcome }));
  const began = Date.now();
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "queued");
  await until(() => delivered.length === 1, 4000);
  const took = delivered[0].at - began;
  assert.deepEqual(delivered[0].outcome, { kind: "failed", reason: "timeout" });
  // First idle at ~250 ms re-queues it; a re-armed timer would end at ~250 + 700. The original deadline is 700.
  assert.ok(took >= 600 && took < 900, `dropped at the original deadline, took ${took} ms`);
});

test("delivery is bounded by the wake's own deadline, not only by the wake timeout", async (t) => {
  // The host never answers turn/start. wakeTimeoutMs alone would hold the wake for 3 s; its ring is over after 300 ms.
  const { adapter, thread } = await pair(t, "hang", { queuedMaxAgeMs: 300, wakeTimeoutMs: 3000 });
  const began = Date.now();
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "failed", reason: "timeout" });
  assert.ok(Date.now() - began < 1500, `took ${Date.now() - began} ms`);
});

test("a relative workspaceDir is resolved once, so the child cwd and thread cwd agree", async (t) => {
  const { adapter, calls, dir } = await fakeAdapter(t, "normal", { workspaceDir: "./rel-ws-" + process.pid });
  t.after(() => import("node:fs/promises").then((fs) => fs.rm("./rel-ws-" + process.pid, { recursive: true, force: true })));
  await adapter.chooseThread({});
  const [child] = await calls("__child");
  const [start] = await calls("thread/start");
  assert.ok(start.params.cwd.startsWith("/"), start.params.cwd);
  assert.equal(await realpath(child.cwd), await realpath(start.params.cwd));
  assert.ok(dir);
});

test("the queue is bounded", async (t) => {
  const { adapter, thread } = await stored(t, "user-busy", { queueMax: 1 }, { FAKE_USER_TURN_MS: "60000" });
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "queued");
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "queued", "the same wake is not queued twice");
  assert.deepEqual(await adapter.wake(request(thread, "w-2")), { kind: "failed", reason: "host_unavailable" });
});

test("turn/completed ends an active thread whose turn id we never saw", async (t) => {
  // No thread/status/changed follows the completion here, so the turn/completed notification alone must free the thread.
  const { adapter, thread } = await stored(t, "user-busy", {}, { FAKE_USER_TURN_MS: "200", FAKE_NO_STATUS: "1" });
  const delivered = [];
  adapter.onQueuedDelivered((handleId, wakeId, outcome) => delivered.push(outcome));
  assert.equal((await adapter.wake(request(thread, "w-1"))).kind, "queued");
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { kind: "started" });
});

test("a turn that completed before the turn/start response is not left marked active", async (t) => {
  const { adapter, calls, thread } = await pair(t, "instant-turn");
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "started" });
  assert.deepEqual(await adapter.wake(request(thread, "w-2")), { kind: "started" }, "a new turn, not a steer into a finished one");
  assert.equal((await calls("turn/start")).length, 2);
  assert.equal((await calls("turn/steer")).length, 0);
});

// ---- RpcConnection.close ----------------------------------------------------------------------------------------------

// Prints "ready" once the SIGTERM handler is installed; before that SIGTERM would simply kill it and the SIGKILL path would go untested.
const STUBBORN = ["-e", "process.on('SIGTERM',()=>{});process.stdin.resume();setInterval(()=>{},1000);console.log('ready')"];
const untilReady = (rpc) => new Promise((resolve) => rpc.child.stdout.once("data", resolve));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const noHandlers = { onNotification() {}, onServerRequest: () => ({}), onClose() {} };

test("close() escalates to SIGKILL when the child ignores SIGTERM and stdin EOF", async () => {
  const rpc = await RpcConnection.open({ command: process.execPath, args: STUBBORN }, noHandlers);
  const pid = rpc.child.pid;
  await untilReady(rpc);
  const began = Date.now();
  await rpc.close(250);
  const took = Date.now() - began;
  assert.ok(took >= 200 && took < 2000, `the child ignored SIGTERM, so close() waited for the SIGKILL backstop (took ${took} ms)`);
  await until(() => !alive(pid));
});

test("a connection that fails on a write error stops its child instead of leaking it", async () => {
  let closedCalls = 0;
  const rpc = await RpcConnection.open({ command: process.execPath, args: STUBBORN }, { ...noHandlers, onClose: () => closedCalls++ });
  const pid = rpc.child.pid;
  await untilReady(rpc);
  rpc.child.stdin.destroy(new Error("broken pipe")); // marks the connection closed; the child ignores EOF and SIGTERM
  await until(() => rpc.isClosed);
  await until(() => !alive(pid), 5000); // SIGKILL backstop (default 1.5 s)
  await rpc.close(); // still resolves, and is a no-op now
  assert.equal(closedCalls, 1, "onClose is reported once");
});

test("close() is idempotent, shares one shutdown, and resolves at once for a child that already exited", async () => {
  const rpc = await RpcConnection.open({ command: process.execPath, args: ["-e", "process.stdin.resume()"] }, noHandlers);
  const [a, b] = [rpc.close(), rpc.close()];
  assert.strictEqual(a, b);
  await a;
  const began = Date.now();
  await rpc.close();
  assert.ok(Date.now() - began < 100);
});
