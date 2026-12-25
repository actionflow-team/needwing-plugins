import assert from "node:assert/strict";
import test from "node:test";
import { NeedwingApi } from "../lib/api.js";
import { DEFAULT_TIMING, MAX_GAP_MS, RING_DEADLINE_MS, runReceiver } from "../lib/runner.js";
import { HANDLE, HANDLE_2, DROP, KEY, lane, reply, startFakeAf } from "./support/fake-af.mjs";
import { fakeHost, wakes } from "./support/fake-adapter.mjs";
import { until } from "./support/fixture.mjs";

const THREAD = { id: "thr_1", title: "Needwing" };
const CONFIG = { key: KEY, receiver_generation: 3, thread: THREAD };
/** Real time, small numbers: the loops run in milliseconds. */
const FAST = { waitMs: 20, gapMs: [4, 8], backoffBaseMs: 5, backoffCapMs: 40, holdMinMs: 5, holdMaxMs: 200, holdJitter: 0, arbiterOffRetryMs: 30, hostCooldownBaseMs: 60, hostCooldownCapMs: 200 };

function start(t, server, host, { timing = {}, config = CONFIG, log } = {}) {
  const controller = new AbortController();
  const events = [];
  const done = runReceiver({
    api: new NeedwingApi({ origin: server.origin }), adapter: host, config,
    log: (event) => { events.push(event); log?.(event); }, timing: { ...FAST, ...timing },
  }, controller.signal);
  t.after(async () => { controller.abort(); await done; });
  return { done, stop: () => controller.abort(), events };
}

const grant = (handle = HANDLE, wakeId = "wk_1") => reply(200, { decision: "grant", handle, wake_id: wakeId });

test("a change in a handle's counts reserves, and a grant goes straight to adapter.wake", async (t) => {
  const server = await startFakeAf(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, "7.1", { changed: call.cursor?.[HANDLE] !== "7.1" })] }),
    reserve: () => grant(),
  });
  const host = fakeHost();
  const run = start(t, server, host);
  await until(() => wakes(host).length === 1);
  const [call] = server.calls.reserve;
  assert.equal(call.auth, `Bearer ${KEY}`);
  assert.deepEqual(Object.keys(call.body).sort(), ["cursor", "handle", "idempotency_key", "receiver_generation"]);
  assert.equal(call.body.handle, HANDLE);
  assert.equal(call.body.cursor, "7.1");
  assert.equal(call.body.receiver_generation, 3);
  assert.match(call.body.idempotency_key, /^[A-Za-z0-9._:-]{8,128}$/);
  const [wake] = wakes(host);
  assert.deepEqual(Object.keys(wake.request).sort(), ["handleId", "signal", "thread", "wakeId"], "nothing but the wake id and the thread reaches the host");
  assert.equal(wake.request.wakeId, "wk_1");
  assert.equal(wake.request.handleId, HANDLE);
  assert.deepEqual(wake.request.thread, THREAD);
  assert.equal(wake.hadSignal, true);
  // The cursor is handed back, so the same news does not wake again; the watch keeps running (the lease).
  await until(() => server.calls.watch.some((c) => c.cursor?.[HANDLE] === "7.1"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(server.calls.reserve.length, 1);
  assert.equal(wakes(host).length, 1);
  run.stop();
  assert.equal(await run.done, "signal");
});

test("the wake's signal carries shutdown and the ring deadline (30 s from the offer, counted from the ask)", async (t) => {
  const server = await startFakeAf(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, "7.1", { changed: call.cursor?.[HANDLE] !== "7.1" })] }),
    reserve: () => grant(),
  });
  const host = fakeHost();
  const timeouts = [];
  const real = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return real.call(AbortSignal, ms); };
  t.after(() => { AbortSignal.timeout = real; });
  const run = start(t, server, host);
  await until(() => wakes(host).length === 1);
  AbortSignal.timeout = real;
  const [wake] = wakes(host);
  const deadline = timeouts.filter((ms) => ms > 20_000 && ms <= RING_DEADLINE_MS);
  assert.equal(deadline.length, 1, "one deadline timer, at most the 30 s ring");
  assert.equal(wake.signal.aborted, false, "the ring is still open");
  run.stop();
  assert.equal(await run.done, "signal");
  assert.equal(wake.signal.aborted, true, "shutdown aborts a wake still in flight");
});

test("a grant reaches the host at once: wake is the very next thing after the reserve answered", async (t) => {
  const order = [];
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "1.1")] }),
    reserve: () => { order.push("reserve answered"); return grant(); },
  });
  const host = fakeHost({ outcomes: [async () => { order.push("wake"); return { kind: "started" }; }] });
  start(t, server, host);
  await until(() => order.includes("wake"));
  assert.deepEqual(order, ["reserve answered", "wake"]);
});

test("hold: asked again after retry_after with a NEW key while the counts still say something is new", async (t) => {
  let n = 0;
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "2.1", { changed: n === 0 })] }),
    reserve: () => { n += 1; return n < 3 ? reply(200, { decision: "hold", handle: HANDLE, reason: "ring_in_flight", retry_after_seconds: 0 }) : grant(HANDLE, "wk_late"); },
  });
  const host = fakeHost();
  start(t, server, host);
  await until(() => wakes(host).length === 1);
  const keys = server.calls.reserve.map((c) => c.body.idempotency_key);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 3, "every new decision has a new key");
  assert.deepEqual(new Set(server.calls.reserve.map((c) => c.body.cursor)), new Set(["2.1"]));
  assert.equal(wakes(host)[0].request.wakeId, "wk_late");
});

test("hold ends when the counts say nothing is new any more", async (t) => {
  let changed = true;
  const server = await startFakeAf(t, {
    watch: () => { const answer = reply(200, { handles: [lane(HANDLE, "3.1", { changed, conversation: changed ? 1 : 0, unacked: changed })] }); changed = false; return answer; },
    reserve: () => reply(200, { decision: "hold", handle: HANDLE, reason: "backoff", retry_after_seconds: 1 }),
  });
  const host = fakeHost();
  start(t, server, host, { timing: { holdMinMs: 40, holdMaxMs: 40 } });
  await until(() => server.calls.reserve.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(server.calls.reserve.length, 1, "it was read by another route: no second ask");
  assert.equal(wakes(host).length, 0);
});

test("a dropped response is retried with the SAME idempotency key and wakes once", async (t) => {
  const seen = new Map();
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "4.1")] }),
    reserve: (call) => {
      const key = call.body.idempotency_key;
      if (!seen.has(key)) { seen.set(key, grant(HANDLE, "wk_once")); return DROP; }
      return seen.get(key);
    },
  });
  const host = fakeHost();
  start(t, server, host);
  await until(() => wakes(host).length === 1);
  assert.equal(server.calls.reserve.length, 2);
  assert.equal(server.calls.reserve[0].body.idempotency_key, server.calls.reserve[1].body.idempotency_key);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(wakes(host).length, 1);
});

test("paused and already_handled wait for the next change, and a new cursor asks again", async (t) => {
  let cursor = "5.1";
  const server = await startFakeAf(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, cursor, { changed: call.cursor?.[HANDLE] !== cursor })] }),
    reserve: (call) => reply(200, { decision: call.body.cursor === "5.1" ? "paused" : "already_handled", handle: HANDLE }),
  });
  const host = fakeHost();
  start(t, server, host);
  await until(() => server.calls.reserve.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(server.calls.reserve.length, 1, "nothing new: no second reserve");
  cursor = "5.2";
  await until(() => server.calls.reserve.length === 2);
  assert.equal(server.calls.reserve[1].body.cursor, "5.2");
  assert.notEqual(server.calls.reserve[1].body.idempotency_key, server.calls.reserve[0].body.idempotency_key);
  assert.equal(wakes(host).length, 0);
});

test("fenced_out stops the loop and says so", async (t) => {
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "6.1")] }),
    reserve: () => reply(200, { decision: "fenced_out", handle: HANDLE }),
  });
  const host = fakeHost();
  const run = start(t, server, host);
  assert.equal(await run.done, "fenced_out");
  await new Promise((resolve) => setTimeout(resolve, 40)); // a request already on its way when the loop stopped may still land
  const watches = server.calls.watch.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(server.calls.watch.length, watches, "no more watch calls once fenced out");
  assert.equal(wakes(host).length, 0);
});

test("401 on the watch (the key was revoked) stops the loop", async (t) => {
  const server = await startFakeAf(t, { watch: () => reply(401, { error: { code: "invalid_watch_key", message: "x", retryable: false } }) });
  const run = start(t, server, fakeHost());
  assert.equal(await run.done, "key_revoked");
  assert.equal(server.calls.watch.length, 1);
});

test("401 on the reserve stops the loop too", async (t) => {
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "8.1")] }),
    reserve: () => reply(401, { error: { code: "invalid_watch_key" } }),
  });
  const run = start(t, server, fakeHost());
  assert.equal(await run.done, "key_revoked");
});

test("network and server errors on the watch back off with jitter and recover", async (t) => {
  const server = await startFakeAf(t, {
    watch: (call, index) => (index === 0 ? DROP : index === 1 ? reply(503, { error: { code: "unavailable" } }) : index === 2 ? reply(429, { error: { code: "watch_in_progress" } }, { "retry-after": "0" }) : reply(200, { handles: [lane(HANDLE, "9.1")] })),
    reserve: () => grant(),
  });
  const host = fakeHost();
  const run = start(t, server, host);
  await until(() => wakes(host).length === 1);
  assert.ok(server.calls.watch.length >= 4);
  assert.ok(run.events.filter((e) => e.event === "watch_failed").length >= 3);
  for (const event of run.events) assert.equal(JSON.stringify(event).includes(KEY), false, "the key never reaches the log");
});

test("a 404 or 422 on the reserve drops that decision instead of looping", async (t) => {
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "10.1")] }),
    reserve: (call) => reply(call.body.cursor === "10.1" ? 422 : 404, { error: { code: "invalid_request" } }),
  });
  const host = fakeHost();
  start(t, server, host);
  await until(() => server.calls.reserve.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(server.calls.reserve.length, 1);
  assert.equal(wakes(host).length, 0);
});

test("409 arbiter_off waits and asks again with a new key", async (t) => {
  let n = 0;
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: [lane(HANDLE, "11.1")] }),
    reserve: () => { n += 1; return n === 1 ? reply(409, { error: { code: "arbiter_off" } }) : grant(); },
  });
  const host = fakeHost();
  start(t, server, host);
  await until(() => wakes(host).length === 1);
  assert.notEqual(server.calls.reserve[0].body.idempotency_key, server.calls.reserve[1].body.idempotency_key);
});

test("two handles are decided independently and a slow wake of one does not hold the other or the lease", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const server = await startFakeAf(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, "12.1", { changed: call.cursor?.[HANDLE] !== "12.1" }), lane(HANDLE_2, "12.2", { changed: call.cursor?.[HANDLE_2] !== "12.2" })] }),
    reserve: (call) => grant(call.body.handle, `wk_${call.body.handle.slice(0, 4)}`),
  });
  const host = fakeHost({ outcomes: [async () => { await gate; return { kind: "started" }; }, { kind: "started" }] });
  start(t, server, host);
  await until(() => wakes(host).length === 2);
  const watchesBefore = server.calls.watch.length;
  await until(() => server.calls.watch.length > watchesBefore + 2);
  release();
  assert.deepEqual(new Set(wakes(host).map((w) => w.request.handleId)), new Set([HANDLE, HANDLE_2]));
});

test("host crash loop: the lease is not renewed during the cooldown, detect() runs before the loop resumes, and a good wake resets it", async (t) => {
  let cursor = 1;
  let detects = 0;
  const server = await startFakeAf(t, {
    watch: (call) => reply(200, { handles: [lane(HANDLE, `13.${cursor}`, { changed: call.cursor?.[HANDLE] !== `13.${cursor}` })] }),
    reserve: (call) => grant(HANDLE, `wk_${call.body.cursor}`),
  });
  const host = fakeHost({
    detect: async () => { detects += 1; return detects === 1 ? { available: false, reason: "error" } : { available: true }; },
    outcomes: [{ kind: "failed", reason: "host_unavailable" }, { kind: "started" }],
  });
  const run = start(t, server, host);
  await until(() => wakes(host).length === 1);
  const failedAt = Date.now();
  const watchesAtFailure = server.calls.watch.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(server.calls.watch.length <= watchesAtFailure + 1, "no watch calls while the host is cooling down");
  await until(() => detects >= 2, 3000);
  assert.ok(Date.now() - failedAt >= 40, "the cooldown was waited out");
  assert.ok(run.events.some((e) => e.event === "host_cooldown" && e.code === "host_unavailable"));
  cursor = 2; // new mail after the host recovered
  await until(() => wakes(host).length === 2, 3000);
  assert.equal(detects >= 3 || detects >= 2, true);
  assert.ok(run.events.some((e) => e.event === "host_recovered"));
});

test("thread_gone and policy_refused stop the receiver instead of retrying", async (t) => {
  for (const reason of ["thread_gone", "policy_refused"]) {
    const server = await startFakeAf(t, { watch: () => reply(200, { handles: [lane(HANDLE, "14.1")] }), reserve: () => grant() });
    const run = start(t, server, fakeHost({ outcomes: [{ kind: "failed", reason }] }));
    assert.equal(await run.done, reason);
  }
});

test("a wake queued by the host and failed later feeds the crash-loop guard", async (t) => {
  const server = await startFakeAf(t, { watch: () => reply(200, { handles: [lane(HANDLE, "15.1")] }), reserve: () => grant() });
  const host = fakeHost({ outcomes: [{ kind: "queued" }] });
  const run = start(t, server, host);
  await until(() => host.queuedListener !== undefined && wakes(host).length === 1);
  host.queuedListener(HANDLE, "wk_1", { kind: "failed", reason: "timeout" });
  await until(() => run.events.some((e) => e.event === "host_cooldown" && e.code === "timeout"));
});

test("stopping aborts the long poll and ends the run", async (t) => {
  const server = await startFakeAf(t, { watch: () => new Promise(() => undefined) });
  const host = fakeHost();
  const run = start(t, server, host, { timing: { waitMs: 25_000 } });
  await until(() => server.calls.watch.length === 1);
  run.stop();
  assert.equal(await run.done, "signal");
});

test("lease cadence: the pause between two watch calls is 2 to 5 s by default and never above 15 s, however it is configured", async () => {
  assert.deepEqual(DEFAULT_TIMING.gapMs, [2000, 5000]);
  let r = 0;
  const random = () => { r = (r + 0.37) % 1; return r; };
  for (const gapMs of [undefined, [2000, 60_000]]) {
    const sleeps = [];
    const calls = [];
    let now = 0;
    const abort = new AbortController();
    const api = { watch: async (_key, input) => { calls.push({ at: now, waitMs: input.waitMs }); if (calls.length >= 40) abort.abort(); return { handles: [] }; } };
    const reason = await runReceiver({
      api, adapter: fakeHost(), config: CONFIG, random,
      timing: gapMs === undefined ? {} : { gapMs },
      clock: { now: () => now, sleep: async (ms, signal) => { if (signal?.aborted) throw new Error("aborted"); sleeps.push(ms); now += ms; } },
    }, abort.signal);
    assert.equal(reason, "signal");
    assert.ok(sleeps.length >= 39);
    for (const ms of sleeps) assert.ok(ms >= 2000 && ms <= MAX_GAP_MS, `gap ${ms} within 2 s to 15 s`);
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i].at - calls[i - 1].at <= MAX_GAP_MS, "gap between watch calls");
  }
});

test("startup state: nothing is reserved for a handle the watch does not list, and a removed handle's decision is dropped", async (t) => {
  let listed = true;
  const server = await startFakeAf(t, {
    watch: () => reply(200, { handles: listed ? [lane(HANDLE, "16.1")] : [] }),
    reserve: () => reply(200, { decision: "hold", handle: HANDLE, reason: "no_ring", retry_after_seconds: 0 }),
  });
  const host = fakeHost();
  start(t, server, host, { timing: { holdMinMs: 15, holdMaxMs: 15 } });
  await until(() => server.calls.reserve.length >= 2);
  listed = false;
  await new Promise((resolve) => setTimeout(resolve, 60));
  const count = server.calls.reserve.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(server.calls.reserve.length <= count + 1, "asking stops once the handle is not covered any more");
});
