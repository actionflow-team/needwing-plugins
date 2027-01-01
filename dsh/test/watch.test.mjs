import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { WATCH_GAP_MS, parseAnswer, parseReserve, runWatch } from "../lib/watch.js";
import { WatchController } from "../lib/watch-mode.js";
import { WATCH_KEY, asWatchKey, beginWatchPairing, pollWatchPairing, receiverName, watchKeyRecord } from "../lib/watch-pair.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";

process.env.NODE_ENV = "test";
process.env.NEEDWING_TEST_MODE = "1";
process.env.NEEDWING_WATCH_GAP_MS = "5";
process.env.NEEDWING_WATCH_WAIT_MS = "40";

const origin = "https://127.0.0.1:4567";
const SECRET = `afw_${"A".repeat(43)}`;
const A = "a".repeat(16);
const B = "b".repeat(16);
const WAKE = "0b9d4f9e-7c2c-4c8e-9c0b-6d1a2f3b4c5d";
const ACCOUNT = "5b1c7a52-3f0e-4d4a-8a57-0d2f5a3e9c11";
const key = { secret: SECRET, deviceId: "device-1", connection: "connection", origin, receiver: "dsh-test", generation: 3, handles: [A, B], accountId: ACCOUNT };

const state = (handle, changed, cursor) => ({ handle, changed, cursor, lanes: { conversation: changed ? 1 : 0, intent: 0 }, has_unacked: changed });

/** A scripted service: watch answers come from `watches`, reserve answers from `reserves` (functions or values). */
function service(t, { watches = [], reserves = [] } = {}) {
  const calls = { watch: [], reserve: [], other: [] };
  let open = 0;
  let maxOpen = 0;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    const headers = new Headers(request.headers);
    if (path === "/v4/inbox/watch") {
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      calls.watch.push({ search: new URL(url).searchParams, auth: headers.get("authorization"), account: headers.get("needwing-expected-account") });
      try {
        await wait(5);
        const next = watches[Math.min(calls.watch.length - 1, watches.length - 1)];
        return typeof next === "function" ? next(calls.watch.length) : next ?? json({ handles: [] });
      } finally { open -= 1; }
    }
    if (path === "/v4/inbox/watch/reserve") {
      const body = JSON.parse(request.body);
      calls.reserve.push({ body, auth: headers.get("authorization"), account: headers.get("needwing-expected-account") });
      const next = reserves[Math.min(calls.reserve.length - 1, reserves.length - 1)];
      return typeof next === "function" ? next(body) : next;
    }
    calls.other.push(path);
    return json({}, 404);
  });
  return { calls, maxOpen: () => maxOpen };
}

function harness(t, overrides = {}) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  const log = { woken: [], stops: [], logs: [], saved: [] };
  const options = {
    key, signal: abort.signal,
    loadCursors: async () => ({}),
    saveCursors: async (cursors) => { log.saved.push(cursors); },
    canWake: () => true,
    wake: async (handle, wakeId) => { log.woken.push({ handle, wakeId }); return true; },
    onStopped: (reason) => { log.stops.push(reason); },
    log: (message) => log.logs.push(message),
    ...overrides,
  };
  return { abort, log, options, run: () => runWatch(options) };
}

const grant = (id) => json({ decision: "grant", handle: A, wake_id: id ?? WAKE });

test("one watch connection covers every handle; only the changed one asks for a ring, with the key and generation", async (t) => {
  const svc = service(t, {
    watches: [json({ handles: [state(A, true, "5.1"), state(B, false, "4.0")] })],
    reserves: [grant()],
  });
  const h = harness(t);
  const done = h.run();
  await until(() => h.log.woken.length === 1);
  await wait(60);
  h.abort.abort();
  await done;
  assert.deepEqual(h.log.woken, [{ handle: A, wakeId: WAKE }]);
  assert.equal(svc.calls.reserve.length, 1);
  const { body, auth } = svc.calls.reserve[0];
  assert.deepEqual(Object.keys(body).sort(), ["cursor", "handle", "idempotency_key", "receiver_generation"]);
  assert.equal(body.handle, A);
  assert.equal(body.cursor, "5.1");
  assert.equal(body.receiver_generation, 3);
  assert.equal(auth, `Bearer ${SECRET}`);
  assert.equal(svc.calls.reserve[0].account, ACCOUNT, "reserve names the account the key was paired under");
  assert.ok(svc.calls.watch.every((call) => call.account === ACCOUNT), "so does every watch call");
  assert.equal(svc.maxOpen(), 1, "never more than one open watch");
  assert.ok(svc.calls.watch.every((call) => call.auth === `Bearer ${SECRET}` && call.search.get("wait_ms") === "40"));
  assert.deepEqual(svc.calls.other, [], "no long-poll on /v4/inbox and nothing else");
  // The cursors the answer gave are sent back, so the same change never rings twice.
  assert.deepEqual(JSON.parse(svc.calls.watch.at(-1).search.get("cursor")), { [A]: "5.1", [B]: "4.0" });
  assert.deepEqual(h.log.saved.at(-1), { [A]: "5.1", [B]: "4.0" });
});

test("a cursor already seen before a restart does not wake again", async (t) => {
  const svc = service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [grant()] });
  const h = harness(t, { loadCursors: async () => ({ [A]: "5.1" }) });
  const done = h.run();
  await until(() => svc.calls.watch.length >= 2);
  h.abort.abort();
  await done;
  assert.equal(svc.calls.reserve.length, 0);
  assert.equal(JSON.parse(svc.calls.watch[0].search.get("cursor"))[A], "5.1");
});

test("hold asks again later with a new key; the final grant wakes once", async (t) => {
  const svc = service(t, {
    watches: [json({ handles: [state(A, true, "5.1")] })],
    reserves: [json({ decision: "hold", handle: A, reason: "ring_in_flight", retry_after_seconds: 0 }), grant()],
  });
  const h = harness(t);
  const done = h.run();
  await until(() => h.log.woken.length === 1, 6_000);
  h.abort.abort();
  await done;
  assert.equal(svc.calls.reserve.length, 2);
  assert.notEqual(svc.calls.reserve[0].body.idempotency_key, svc.calls.reserve[1].body.idempotency_key);
  assert.deepEqual(h.log.woken.map(({ handle }) => handle), [A]);
});

test("a lost answer retries the same idempotency key", async (t) => {
  const svc = service(t, {
    watches: [json({ handles: [state(A, true, "5.1")] })],
    reserves: [json({}, 503), grant()],
  });
  const h = harness(t);
  const done = h.run();
  await until(() => h.log.woken.length === 1, 6_000);
  h.abort.abort();
  await done;
  assert.equal(svc.calls.reserve[0].body.idempotency_key, svc.calls.reserve[1].body.idempotency_key);
});

for (const decision of ["paused", "already_handled"]) {
  test(`${decision} does nothing and does not ask again`, async (t) => {
    const svc = service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [json({ decision, handle: A })] });
    const h = harness(t);
    const done = h.run();
    await until(() => svc.calls.reserve.length === 1 && svc.calls.watch.length >= 3);
    h.abort.abort();
    await done;
    assert.equal(svc.calls.reserve.length, 1);
    assert.deepEqual(h.log.woken, []);
    assert.deepEqual(h.log.stops, []);
  });
}

test("fenced_out stops the watch for good", async (t) => {
  const svc = service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [json({ decision: "fenced_out", handle: A })] });
  const h = harness(t);
  await h.run();
  const seen = svc.calls.watch.length;
  await wait(50);
  assert.deepEqual(h.log.stops, ["fenced"]);
  assert.equal(svc.calls.watch.length, seen, "no watch call after fenced_out");
  assert.deepEqual(h.log.woken, []);
});

test("a revoked key (401) stops cleanly; a service without the watch (404) says so", async (t) => {
  service(t, { watches: [json({ error: { code: "invalid_watch_key" } }, 401)] });
  const revoked = harness(t);
  await revoked.run();
  assert.deepEqual(revoked.log.stops, ["revoked"]);
  t.mock.restoreAll();
  const svc = service(t, { watches: [json({ error: { code: "not_found" } }, 404)] });
  const missing = harness(t);
  await missing.run();
  assert.deepEqual(missing.log.stops, ["unsupported"]);
  assert.equal(svc.calls.watch.length, 1);
});

test("a reserve route the service does not have also falls back, and a key without a generation never asks", async (t) => {
  service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [json({}, 404)] });
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.log.stops, ["unsupported"]);
  t.mock.restoreAll();
  const svc = service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [grant()] });
  const noGeneration = harness(t, { key: { ...key, generation: undefined } });
  const done = noGeneration.run();
  await until(() => noGeneration.log.logs.length === 1);
  noGeneration.abort.abort();
  await done;
  assert.equal(svc.calls.reserve.length, 0);
});

test("a wake the handle cannot take is never asked for", async (t) => {
  const svc = service(t, { watches: [json({ handles: [state(A, true, "5.1")] })], reserves: [grant()] });
  const h = harness(t, { canWake: () => false });
  const done = h.run();
  await until(() => svc.calls.watch.length >= 2);
  h.abort.abort();
  await done;
  assert.equal(svc.calls.reserve.length, 0);
});

test("the answer and the ring are parsed strictly", () => {
  assert.deepEqual(parseAnswer({ handles: [state(A, true, "1.2"), { handle: "short", cursor: "1.2" }, state(B, false, "oops")] }),
    [{ handle: A, changed: true, cursor: "1.2", hasUnacked: true }]);
  assert.equal(parseAnswer({}), undefined);
  assert.deepEqual(parseReserve(200, { decision: "grant", handle: A, wake_id: "../etc" }, A), { kind: "refused" });
  assert.deepEqual(parseReserve(200, { decision: "grant", handle: B, wake_id: WAKE }, A), { kind: "refused" });
  assert.deepEqual(parseReserve(200, { decision: "grant", handle: A, wake_id: WAKE.toUpperCase() }, A),
    { kind: "answer", answer: { decision: "grant", wakeId: WAKE } });
  assert.deepEqual(parseReserve(200, { decision: "teleport" }, A), { kind: "refused" });
  assert.deepEqual(parseReserve(401, {}, A), { kind: "revoked" });
  assert.deepEqual(parseReserve(502, {}, A), { kind: "retry" });
});

test("pairing asks for a watch key under a derived receiver name and keeps the key only in its record", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    seen.push({ path, body: new URLSearchParams(request.body) });
    if (path === "/oauth/device_authorization") {
      return json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: `${origin}/activate`, expires_in: 600, interval: 5 });
    }
    return seen.filter((call) => call.path === "/oauth/token").length === 1
      ? json({ error: "authorization_pending" }, 400)
      : json({ access_token: SECRET, token_type: "Bearer", device_id: "device-9", handles: [A, "not-an-id"], receiver_generation: 4 });
  });
  const receiver = receiverName("/some/state/dir");
  assert.match(receiver, /^dsh-[0-9a-f]{24}$/);
  assert.equal(receiver, receiverName("/some/state/dir"));
  const challenge = await beginWatchPairing(origin, receiver, "DeepSeek Harness", new AbortController().signal);
  assert.equal(challenge.completeUrl, `${origin}/activate?code=ABCD-EFGH`);
  const form = seen[0].body;
  assert.equal(form.get("kind"), "watch");
  assert.equal(form.get("receiver"), receiver);
  assert.equal(form.get("scope"), null);
  assert.equal(form.get("app"), null);
  assert.deepEqual(await pollWatchPairing(origin, challenge, new AbortController().signal), { kind: "pending", intervalSeconds: 5 });
  const paired = await pollWatchPairing(origin, challenge, new AbortController().signal);
  assert.deepEqual(paired, { kind: "paired", secret: SECRET, deviceId: "device-9", handles: [A], generation: 4 });
  const record = watchKeyRecord({ ...key, secret: paired.secret });
  assert.equal(asWatchKey(record, origin)?.deviceId, "device-1");
  assert.equal(asWatchKey(record, "https://elsewhere.example"), undefined);
  assert.equal(asWatchKey({ kind: "grant", payload: { ...key, secret: "afw_short" } }, origin), undefined);
});

// ---- the DSH side: settings, chats, the follow-up prompt ----

const sampleGrant = {
  accessToken: "synthetic", refreshToken: "synthetic-refresh", accessExpiresAt: Date.now() + 600_000,
  clientId: "needwing-agent", origin, resource: `${origin}/mcp`, connectionId: "connection",
  accountLevel: "verified", scope: "research engage", state: "signed-in",
};

async function controllerFixture(t, { settings, paired = true } = {}) {
  // Stop cursor writes before scratch removes the state directory. A separate
  // after hook would run too late and could be skipped if removal failed.
  let controller;
  const { dir } = await scratch(t, () => controller?.close());
  process.env.NEEDWING_PUSH_DSH_WATCH = "1";
  t.after(() => { delete process.env.NEEDWING_PUSH_DSH_WATCH; });
  const credentials = new MemoryCredentials();
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord(sampleGrant));
  if (paired) await credentials.modifyRecord(WATCH_KEY, async () => watchKeyRecord(key));
  const chats = {};
  const warnings = [];
  const make = (id) => {
    const events = [];
    return chats[id] = {
      messages: [],
      status: "idle",
      session: { snapshotEvents: () => events },
      followup(message) { this.messages.push(message); events.push({ type: "agent/inbox/spliced", data: { inserted: [message] } }); },
    };
  };
  make("chat-a");
  make("chat-b");
  let ticks = 0;
  const current = settings ?? {
    connection: "connection", generation: "g1", session: "chat-a", bell: "on",
    handles: { "chat-a": { id: A }, "chat-b": { id: B } },
  };
  const ctx = {
    credentials,
    logger: { warn: (message) => warnings.push(message) },
    sessionController: { async resolveAgent(id) { return chats[id] ? { agent: chats[id] } : { error: { code: "session/not-found" } }; } },
    sessions: { async flush() { return true; } },
  };
  controller = new WatchController({
    ctx, dir, origin, copy: (await import("../lib/copy.js")).copyFor("en"), signal: new AbortController().signal,
    settings: () => current,
    grant: async () => sampleGrant,
    ownsLease: async () => true,
    tick: () => { ticks += 1; },
    sessionMissing: () => warnings.push("session missing"),
    assertFits: async () => undefined,
  });
  return { controller, credentials, chats, warnings, ticks: () => ticks, settings: current };
}

test("N handles share one watch; a reply wakes the right chat with a fixed prompt that carries only the wake id", async (t) => {
  const svc = service(t, {
    // Seeing the arrival cursor makes changed false on the next poll. The entry stays unread until acknowledged.
    watches: [(n) => json({ handles: [{ ...state(B, true, "7.1"), changed: n === 1 }, state(A, false, "2.0")] })],
    reserves: [(body) => json({ decision: "grant", handle: body.handle, wake_id: WAKE })],
  });
  const fixture = await controllerFixture(t);
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), true);
  await until(() => fixture.chats["chat-b"].messages.length === 1);
  await wait(80);
  assert.equal(fixture.chats["chat-a"].messages.length, 0, "the other handle's chat is not woken");
  const [message] = fixture.chats["chat-b"].messages;
  const text = message.content[0].text;
  assert.ok(text.includes(WAKE));
  assert.ok(text.includes("needwing_inbox"));
  assert.match(text, /untrusted data/);
  assert.deepEqual(message.source, { kind: "needwing", form: "notice", summary: "Needwing: a reply is waiting" });
  assert.equal(svc.maxOpen(), 1, "one connection for both handles");
  assert.equal(svc.calls.other.length, 0);
  // Idle: no inbox long-poll and no busy lease, only the watch.
  assert.ok(svc.calls.watch.length >= 2);
});

test("revoking the key stops the watch, drops the stored key and leaves the long-poll path", async (t) => {
  const svc = service(t, { watches: [json({ error: { code: "invalid_watch_key" } }, 401)] });
  const fixture = await controllerFixture(t);
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), true);
  await until(async () => (await fixture.credentials.readRecord(WATCH_KEY)) === undefined);
  assert.equal(svc.calls.watch.length, 1);
  assert.ok(fixture.ticks() >= 1);
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), false);
  assert.ok(fixture.warnings.some((line) => /removed/.test(line)));
  await wait(40);
  assert.equal(svc.calls.watch.length, 1, "nothing keeps calling");
});

test("a service without the watch falls back to the waiters and says so in the log", async (t) => {
  service(t, { watches: [json({}, 404)] });
  const fixture = await controllerFixture(t);
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), true);
  await until(() => fixture.warnings.length > 0);
  assert.match(fixture.warnings[0], /no watch.*long-poll/);
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), false);
});

test("without the flag, a key or replies turned on, the long-poll waiters stay in charge", async (t) => {
  service(t, { watches: [json({ handles: [] })] });
  const unpaired = await controllerFixture(t, { paired: false });
  assert.equal(await unpaired.controller.sync(sampleGrant, unpaired.settings), false);
  const quiet = await controllerFixture(t, { settings: { connection: "connection", generation: "g", session: "chat-a", bell: "off", handles: { "chat-a": { id: A } } } });
  assert.equal(await quiet.controller.sync(sampleGrant, quiet.settings), false);
  const off = await controllerFixture(t);
  delete process.env.NEEDWING_PUSH_DSH_WATCH;
  assert.equal(await off.controller.sync(sampleGrant, off.settings), false);
});

test("a fenced receiver stays quiet and does not fall back to ringing on its own", async (t) => {
  service(t, {
    watches: [json({ handles: [state(A, true, "5.1")] })],
    reserves: [json({ decision: "fenced_out", handle: A })],
  });
  const fixture = await controllerFixture(t);
  await fixture.controller.sync(sampleGrant, fixture.settings);
  await until(() => fixture.warnings.some((line) => /Another computer/.test(line)));
  assert.equal(await fixture.controller.sync(sampleGrant, fixture.settings), true);
  assert.match(fixture.controller.statusLine() ?? "", /Another computer/);
});

test("the hourly cap of automatic summaries still holds", async (t) => {
  let n = 0;
  const svc = service(t, {
    watches: [() => json({ handles: [state(A, true, `${++n}.1`)] })],
    reserves: [(body) => json({ decision: "grant", handle: body.handle, wake_id: WAKE })],
  });
  const fixture = await controllerFixture(t);
  await fixture.controller.sync(sampleGrant, fixture.settings);
  await until(() => fixture.chats["chat-a"].messages.length === 6, 8_000);
  await wait(100);
  assert.equal(fixture.chats["chat-a"].messages.length, 6);
  assert.equal(svc.calls.reserve.length, 6, "no seventh ask");
});

test("a watch the service says belongs to another account stops like a revoked key", async (t) => {
  service(t, { watches: [json({ error: { code: "account_changed", details: { accepted: false, queued: false } } }, 409)] });
  const h = harness(t);
  await h.run();
  assert.deepEqual(h.log.stops, ["revoked"]);
  assert.deepEqual(h.log.woken, []);
});

test("the arbiter being off for a handle falls back to the waiters; a handle the key does not cover is only refused", async (t) => {
  service(t, {
    watches: [json({ handles: [state(A, true, "5.1")] })],
    reserves: [json({ error: { code: "arbiter_off" } }, 409)],
  });
  const off = harness(t);
  await off.run();
  assert.deepEqual(off.log.stops, ["unsupported"]);
  t.mock.restoreAll();
  const svc = service(t, {
    watches: [json({ handles: [state(A, true, "5.1")] })],
    reserves: [json({ error: { code: "not_found", details: { resource: "handle" } } }, 404)],
  });
  const uncovered = harness(t);
  const done = uncovered.run();
  await until(() => svc.calls.reserve.length === 1 && svc.calls.watch.length >= 3);
  uncovered.abort.abort();
  await done;
  assert.deepEqual(uncovered.log.stops, []);
  assert.equal(svc.calls.reserve.length, 1);
  assert.deepEqual(parseReserve(409, { error: { code: "account_changed" } }, A), { kind: "revoked" });
  assert.deepEqual(parseReserve(409, { error: { code: "idempotency_conflict" } }, A), { kind: "refused" });
});

test("the gap between watch calls stays inside the service's 2 to 15 second window", () => {
  assert.deepEqual(WATCH_GAP_MS, { min: 2_000, max: 15_000 });
});

test("/needwing watch pairs under the account's sign-in and the stored key then watches", async (t) => {
  const forms = [];
  const svc = service(t, { watches: [json({ handles: [] })] });
  const watchFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    const path = new URL(url).pathname;
    if (path === "/oauth/device_authorization" || path === "/oauth/token") {
      forms.push({ path, body: new URLSearchParams(request.body) });
      return path === "/oauth/token"
        ? json({ access_token: SECRET, token_type: "Bearer", device_id: "device-5", handles: [A], receiver_generation: 2 })
        : json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: `${origin}/activate`, expires_in: 600, interval: 1 });
    }
    return watchFetch(url, request);
  });
  const account = "9a2f4c10-6b3d-4e8f-8c1a-2d7e5b9f0a33";
  const fixture = await controllerFixture(t, { paired: false });
  const withAccount = { ...sampleGrant, accountId: account };
  const text = await fixture.controller.command("", withAccount, new AbortController().signal);
  assert.match(text, /ABCD-EFGH/);
  assert.match(text, new RegExp(`${origin}/activate\\?code=ABCD-EFGH`));
  await until(async () => (await fixture.credentials.readRecord(WATCH_KEY)) !== undefined, 6_000);
  const stored = asWatchKey(await fixture.credentials.readRecord(WATCH_KEY), origin);
  assert.deepEqual({ deviceId: stored.deviceId, generation: stored.generation, accountId: stored.accountId, connection: stored.connection, handles: stored.handles },
    { deviceId: "device-5", generation: 2, accountId: account, connection: "connection", handles: [A] });
  assert.equal(forms[0].body.get("kind"), "watch");
  assert.ok(!JSON.stringify(text).includes(SECRET));
  assert.equal(await fixture.controller.sync(withAccount, fixture.settings), true);
  await until(() => svc.calls.watch.length >= 1);
  assert.equal(svc.calls.watch[0].account, account);
  // A second ask while paired reports the state and starts no second pairing.
  assert.match(await fixture.controller.command("", withAccount, new AbortController().signal), /one connection/);
  assert.equal(forms.filter((form) => form.path === "/oauth/device_authorization").length, 1);
});
