import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { HOUR } from "../lib/bell.js";
import { runWatch } from "../lib/watch.js";
import { WatchController } from "../lib/watch-mode.js";
import { WATCH_KEY, watchKeyRecord } from "../lib/watch-pair.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";

process.env.NODE_ENV = "test";
process.env.NEEDWING_TEST_MODE = "1";
process.env.NEEDWING_WATCH_GAP_MS = "1";
process.env.NEEDWING_WATCH_WAIT_MS = "0";
const A = "a".repeat(16);
const WAKE = "0b9d4f9e-7c2c-4c8e-9c0b-6d1a2f3b4c5d";
const origin = "https://offline.invalid";
const key = { secret: `afw_${"A".repeat(43)}`, deviceId: "device", connection: "connection", origin, receiver: "dsh-test", generation: 3, handles: [A] };

// Match the service: ack never moves arrival cursors; unread alone does not imply changed.
function service(t, snapshot, reserve = () => json({ decision: "grant", handle: A, wake_id: WAKE })) {
  const calls = { watch: 0, reserve: [] };
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v4/inbox/watch/reserve") {
      calls.reserve.push(JSON.parse(request.body));
      return reserve(calls.reserve.length);
    }
    assert.equal(parsed.pathname, "/v4/inbox/watch");
    const { cursor = "7.0", unread = true } = snapshot(++calls.watch);
    const sent = JSON.parse(parsed.searchParams.get("cursor") ?? "{}");
    return json({ handles: [{ handle: A, cursor, has_unacked: unread, changed: unread && sent[A] !== cursor }] });
  });
  return calls;
}

function runner(t, stored, canWake = () => true) {
  const abort = new AbortController();
  const woken = [];
  let done;
  const close = async () => { abort.abort(); await done; };
  t.after(close);
  done = runWatch({
    key, signal: abort.signal,
    loadCursors: async () => stored.cursors ?? {}, loadPending: async () => stored.pending ?? {},
    saveCursors: async (cursors, pending) => { Object.assign(stored, { cursors, pending }); },
    canWake, wake: async (handle, wakeId) => { woken.push({ handle, wakeId }); return true; },
    onStopped: () => {}, log: () => {},
  });
  return { woken, close };
}

test("the capped seventh arrival wakes once after capacity returns without a new arrival", async (t) => {
  let available = false;
  const calls = service(t, () => ({}));
  const stored = {};
  const run = runner(t, stored, () => available);
  await until(() => calls.watch >= 3);
  assert.deepEqual(stored, { cursors: { [A]: "7.0" }, pending: { [A]: "7.0" } });
  assert.equal(calls.reserve.length, 0);
  available = true;
  await until(() => run.woken.length === 1 && calls.watch >= 6);
  await run.close();
  assert.equal(calls.reserve.length, 1);
  assert.deepEqual(stored.pending, {});
});

test("a deferred arrival survives restart, but an attempted wake does not replay", async (t) => {
  const calls = service(t, () => ({}));
  const stored = {};
  const capped = runner(t, stored, () => false);
  await until(() => stored.pending?.[A] === "7.0");
  await capped.close();
  const recovered = runner(t, stored);
  await until(() => recovered.woken.length === 1);
  await recovered.close();
  const afterDelivery = runner(t, stored);
  const before = calls.watch;
  await until(() => calls.watch >= before + 3);
  await afterDelivery.close();
  assert.equal(calls.reserve.length, 1);
  assert.deepEqual(afterDelivery.woken, []);
});

test("manual acknowledgement clears a saved deferral without moving its arrival cursor", async (t) => {
  let unread = false;
  const calls = service(t, () => ({ unread }));
  const stored = { cursors: { [A]: "7.0" }, pending: { [A]: "7.0" } };
  const run = runner(t, stored);
  await until(() => calls.watch >= 3);
  assert.deepEqual(stored.pending, {});
  unread = true;
  const before = calls.watch;
  await until(() => calls.watch >= before + 3);
  await run.close();
  assert.equal(calls.reserve.length, 0, "unread alone cannot recreate a consumed deferral");
});

test("an acknowledged newer arrival clears the older pending wake", async (t) => {
  const calls = service(t, () => ({ cursor: "8.0", unread: false }));
  const stored = { cursors: { [A]: "7.0" }, pending: { [A]: "7.0" } };
  const run = runner(t, stored);
  await until(() => calls.watch >= 3);
  await run.close();
  assert.deepEqual(stored, { cursors: { [A]: "8.0" }, pending: {} });
  assert.equal(calls.reserve.length, 0);
});

test("capacity exhausted during a hold defers the retry until a fresh unread watch", async (t) => {
  let available = true;
  const calls = service(t, () => ({}), (n) => {
    if (n > 1) return json({ decision: "grant", handle: A, wake_id: WAKE });
    available = false;
    return json({ decision: "hold", retry_after_seconds: 0 });
  });
  const stored = {};
  const run = runner(t, stored, () => available);
  await until(() => calls.reserve.length === 1 && stored.pending?.[A] === "7.0");
  available = true;
  await until(() => run.woken.length === 1);
  await run.close();
  assert.equal(calls.reserve.length, 2);
});

test("manual acknowledgement cancels a hold even though its cursor is unchanged", async (t) => {
  let unread = true;
  const calls = service(t, () => ({ unread }), () => {
    unread = false;
    return json({ decision: "hold", retry_after_seconds: 0 });
  });
  const stored = {};
  const run = runner(t, stored);
  await until(() => calls.reserve.length === 1 && calls.watch >= 3);
  await run.close();
  assert.equal(calls.reserve.length, 1);
  assert.deepEqual(stored.pending, {});
  assert.deepEqual(run.woken, []);
});

const signedIn = { accessToken: "synthetic", refreshToken: "synthetic", accessExpiresAt: Date.now() + HOUR,
  clientId: "needwing-agent", origin, resource: `${origin}/mcp`, connectionId: "connection", accountLevel: "verified", scope: "research engage", state: "signed-in" };

async function controller(t, saved, quota) {
  let instance;
  const { dir } = await scratch(t, () => instance?.close());
  const path = join(dir, "watch-cursors.json");
  if (saved) await writeFile(path, JSON.stringify(saved));
  const quotaPath = join(dir, "watch-sent.json");
  if (quota) await writeFile(quotaPath, JSON.stringify(quota));
  const credentials = new MemoryCredentials();
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord(signedIn));
  await credentials.modifyRecord(WATCH_KEY, async () => watchKeyRecord(key));
  process.env.NEEDWING_PUSH_DSH_WATCH = "1";
  t.after(() => { delete process.env.NEEDWING_PUSH_DSH_WATCH; });
  const messages = [];
  const events = [];
  const agent = { status: "idle", session: { snapshotEvents: () => events }, followup(message) {
    messages.push(message); events.push({ type: "agent/inbox/spliced", data: { inserted: [message] } });
  } };
  const settings = { connection: "connection", generation: "g1", session: "chat", bell: "on", handles: { chat: { id: A } } };
  const host = {
    dir, origin, signal: new AbortController().signal,
    ctx: { credentials, logger: { warn() {} }, sessionController: { async resolveAgent() { return { agent }; } }, sessions: { async flush() { return true; } } },
    copy: (await import("../lib/copy.js")).copyFor("en"), settings: () => settings,
    grant: async () => signedIn, ownsLease: async () => true, tick() {}, sessionMissing() {}, async assertFits() {},
  };
  instance = new WatchController(host);
  await instance.sync(signedIn, settings);
  return {
    get instance() { return instance; }, messages, read: async () => JSON.parse(await readFile(path, "utf8")),
    readQuota: async () => JSON.parse(await readFile(quotaPath, "utf8")),
    restart: async () => {
      await instance.close();
      instance = new WatchController(host);
      await instance.sync(signedIn, settings);
    },
  };
}

test("the real hourly cap holds at six and the seventh wakes once when the hour expires", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let fixture;
  const calls = service(t, () => ({ cursor: `${Math.min(7, (fixture?.messages.length ?? 0) + 1)}.0` }));
  fixture = await controller(t);
  await until(async () => fixture.messages.length === 6 && (await fixture.read()).pending?.[A] === "7.0"
    && (await fixture.readQuota()).sent.chat?.length === 6);
  assert.equal(calls.reserve.length, 6);
  assert.equal((await fixture.readQuota()).sent.chat.length, 6);
  await fixture.restart();
  const restarted = calls.watch;
  await until(() => calls.watch >= restarted + 3);
  assert.equal(fixture.messages.length, 6, "restarting must not reset the cap for the deferred seventh arrival");
  assert.equal(calls.reserve.length, 6);
  now += HOUR + 1;
  await until(() => fixture.messages.length === 7);
  const before = calls.watch;
  await until(() => calls.watch >= before + 3);
  await fixture.instance.close();
  assert.equal(calls.reserve.length, 7);
  assert.equal(fixture.messages.length, 7);
  assert.deepEqual((await fixture.read()).pending, {});
  assert.equal((await fixture.readQuota()).sent.chat.length, 1, "expired quota entries are removed");
});

for (const [name, scope] of [["same connection", {}], ["another connection", { connection: "old" }], ["another account", { accountId: "old" }]]) {
  test(`persisted hourly quota scope: ${name}`, async (t) => {
    const calls = service(t, () => ({}));
    const quota = { connection: key.connection, sent: { chat: Array(6).fill(Date.now()) }, ...scope };
    const fixture = await controller(t, undefined, quota);
    if (name === "same connection") await until(() => calls.watch >= 3);
    else await until(() => fixture.messages.length === 1);
    await fixture.instance.close();
    assert.equal(fixture.messages.length, name === "same connection" ? 0 : 1);
  });
}

for (const [name, scope] of [
  ["same pairing", {}], ["another device", { deviceId: "old-device" }],
  ["another generation", { generation: 2 }], ["another connection", { connection: "old-connection" }],
  ["another account", { accountId: "old-account" }],
]) {
  test(`saved deferral scope: ${name}`, async (t) => {
    const calls = service(t, () => ({ unread: name !== "another device" }));
    const saved = { deviceId: key.deviceId, generation: key.generation, connection: key.connection,
      cursors: { [A]: "7.0" }, pending: { [A]: "7.0" }, ...scope };
    const fixture = await controller(t, saved);
    if (name === "same pairing") await until(() => fixture.messages.length === 1);
    else await until(() => calls.watch >= 3);
    await fixture.instance.close();
    assert.equal(fixture.messages.length, name === "same pairing" ? 1 : 0);
  });
}

test("disconnect clears both deferred cursors and the signed-out account's delivery times", async (t) => {
  const calls = service(t, () => ({}));
  const fixture = await controller(t, undefined, { connection: key.connection, sent: { chat: Array(6).fill(Date.now()) } });
  await until(() => calls.watch >= 3);
  await fixture.instance.forget();
  assert.deepEqual(await fixture.read(), {});
  assert.deepEqual(await fixture.readQuota(), {});
});
