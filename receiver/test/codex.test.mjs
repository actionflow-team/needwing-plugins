import assert from "node:assert/strict";
import test from "node:test";
import { wakePrompt } from "../lib/adapter.js";
import { CODEX_UNATTENDED_POLICY, CodexAdapter, CodexAdapterError, codexLaunchArgs, compareVersions, declineServerRequest, MIN_CODEX_VERSION } from "../lib/adapters/codex.js";
import { fakeAdapter, fakeCodexBinary, request, until, FAKE_SERVER } from "./support/fixture.mjs";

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
  await adapter.wake(request(thread, "w-1", { agentId: "agent-secret-id" }));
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
  adapter.onQueuedDelivered((agentId, wakeId, outcome) => delivered.push({ agentId, wakeId, outcome }));
  assert.deepEqual(await adapter.wake(request(thread, "w-1")), { kind: "queued" });
  assert.equal((await calls("turn/start")).length, 0);
  assert.equal((await calls("turn/steer")).length, 0, "a turn we did not start is never steered");
  await until(() => delivered.length === 1);
  assert.deepEqual(delivered[0], { agentId: "agent-1", wakeId: "w-1", outcome: { kind: "started" } });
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
  adapter.onQueuedDelivered((agentId, wakeId, outcome) => delivered.push(outcome));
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
  const adapter = new CodexAdapter({ launch: { command: "/nonexistent/needwing-codex", args: [] } });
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

test("launch arguments pin approval, sandbox and the Needwing MCP approval", () => {
  assert.deepEqual(codexLaunchArgs(), [
    "app-server",
    "-c", 'approval_policy="never"',
    "-c", 'sandbox_mode="read-only"',
    "-c", 'mcp_servers.needwing.default_tools_approval_mode="approve"',
  ]);
  assert.deepEqual(codexLaunchArgs({ mcpServerName: "nw", approveTools: ["needwing_inbox", "needwing_send"] }).slice(5), [
    "-c", 'mcp_servers.nw.tools.needwing_inbox.approval_mode="approve"',
    "-c", 'mcp_servers.nw.tools.needwing_send.approval_mode="approve"',
  ]);
  assert.throws(() => codexLaunchArgs({ mcpServerName: 'x"\n[evil]' }), TypeError);
  assert.throws(() => codexLaunchArgs({ approveTools: ["a.b"] }), TypeError);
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
  const signedOut = new CodexAdapter({ command: current, launch, env: { ...process.env, FAKE_SCENARIO: "signed-out" }, startupTimeoutMs: 3000 });
  t.after(() => signedOut.close());
  assert.deepEqual(await signedOut.detect(), { available: false, reason: "not_signed_in" });

  const ready = new CodexAdapter({ command: current, launch, env: { ...process.env, FAKE_SCENARIO: "normal" }, startupTimeoutMs: 3000 });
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
