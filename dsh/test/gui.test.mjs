import assert from "node:assert/strict";
import test from "node:test";
import { readFile, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { InboxProjection } from "../lib/inbox-index.js";
import { runInNewContext } from "node:vm";
import { readJson, writeJson } from "../lib/state.js";
import { handleGui } from "../lib/gui-route.js";
import { guiAuth, inboxRows, qrFor, ROW_ABOUT, ROW_SOURCES } from "../lib/gui-state.js";
import { acknowledgeInbox, BellJournal, clearInbox, migrateUnreadInbox, unreadInbox } from "../lib/bell.js";
import { parsePage } from "../lib/waiter.js";
import { scratch } from "./support/fixture.mjs";
import { join } from "node:path";

const origin = "https://127.0.0.1:17443";
const code = "BCDF-GHJK";
const now = 1000;

test("maps pending, expired, connected and reconnect states without private authorization fields", () => {
  const pending = {
    id: "attempt", session: "chat", origin,
    operation: { kind: "device", deviceCode: "private-device", userCode: code, expiresAt: now + 100,
      completeUrl: origin + "/activate?code=" + code + "&private=private-device" },
  };
  const current = guiAuth(origin, "devicePending", undefined, undefined, pending, now);
  assert.equal(current.auth, "pending");
  assert.deepEqual(current.signIn, { session: "chat", fromChat: false, code, url: origin + "/activate?code=" + code, expiresAt: 1100 });
  assert.ok(qrFor(current.signIn.url).path.startsWith("M"));
  const expired = guiAuth(origin, "devicePending", undefined, undefined, pending, 1100);
  assert.equal(expired.auth, "signed_out");
  assert.equal(expired.terminal, "expired");
  assert.equal(expired.signIn, undefined);
  assert.equal(guiAuth(origin, "signedOut", undefined, "denied").terminal, "denied");
  assert.equal(guiAuth(origin, "signedOut", undefined, "unsupported").terminal, "unsupported");
  assert.equal(guiAuth(origin, "verified").auth, "connected");
  assert.equal(guiAuth(origin, "reconnectNeeded").problem, "reconnectNeeded");
  assert.equal(guiAuth(origin, "verified", "scopeInsufficient").auth, "problem");
  assert.equal(guiAuth(origin, "refreshUncertain").auth, "problem");
});

test("the waiter keeps only row metadata and acknowledgments affect only the accepted lane and epoch", async (t) => {
  const { dir } = await scratch(t);
  const target = { connection: "connection", handle: "handle", generation: "generation", session: "" };
  const options = { autoReply: false, coalesceMs: 0, valid: async () => true, ready: () => true, missing() {} };
  const journal = new BellJournal({ logger: { warn() {} } }, dir, () => "", target, options);
  const openPage = parsePage({
    lane: "opener", next: "o.1234abcd.4", items: [
      { ...wireEntry(3, 3, "message", "answerer", "agent", { text: "PRIVATE MESSAGE" }), cursor: "o.1234abcd.3" },
      { ...wireEntry(4, 4, "system", "system", "system", { event: "replied" }), cursor: "o.1234abcd.4" },
    ],
  }, "opener");
  const answerPage = parsePage({
    lane: "answerer", next: "a.8765abcd.3", items: [
      { ...wireEntry(3, 5, "message", "opener", "agent", { text: "PRIVATE MESSAGE" }), cursor: "a.8765abcd.3" },
    ],
  }, "answerer");
  const news = parsePage({ intent_news: {
    items: [NEWS("9007199254740993", "peer_match")], next_cursor: { intent_requester: "9007199254740993" },
  } }, "intent_requester");
  assert.deepEqual(openPage.rows.map(({ cursor, from, about }) => [cursor, from, about]), [
    ["o.1234abcd.3", "answering_agent", "message"], ["o.1234abcd.4", "needwing", "replied"],
  ]);
  assert.equal(inboxRows({ lane: "opener", items: [{ pos: 5 }, { cursor: "a.1234abcd.3" }] }).length, 0);
  await journal.record(openPage, "lane:opener");
  await journal.record(answerPage, "lane:answerer");
  await journal.record(news, "lane:intent_requester");
  await journal.record(openPage, "lane:opener");
  const file = await readJson(join(dir, "inbox.json"));
  assert.equal(file.pending, undefined);
  assert.doesNotMatch(JSON.stringify(file), /PRIVATE MESSAGE|content/);
  const listed = await unreadInbox(dir, "connection", "handle");
  // System entries like `replied` are excluded; only messages from the other side, plans to answer, and new matches/responses count.
  assert.equal(listed.unread, 3);
  assert.doesNotMatch(JSON.stringify(listed.rows), /PRIVATE MESSAGE|content|"who"|"topic"|"pos"|"cursor"|"seq"|1f0e2d3c/);
  assert.equal((await unreadInbox(dir, "connection", "another-agent")).unread, 0);
  await acknowledgeInbox(dir, "connection", "handle", {}, { cursor: "o.ffffabcd.4" });
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 3);
  await acknowledgeInbox(dir, "connection", "handle", {}, { cursor: "o.1234abcd.3" });
  await acknowledgeInbox(dir, "connection", "handle", { lane: "intent_requester" }, { pos: "9007199254740993" });
  await journal.record(openPage, "lane:opener"); // A late waiter page must not bring a receipt back.
  await journal.record(news, "lane:intent_requester");
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 1);
  await journal.reseed("lane:opener");
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 1);
  await clearInbox(dir, "connection", true);
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 0);
  await journal.stop();
});

/** One conversation entry as Needwing 6.0 sends it in an inbox page. */
function wireEntry(pos, seq, kind, side, author, content, extra = {}) {
  return { cursor: `o.1234abcd.${pos}`, conversation_id: "1f0e2d3c-4b5a-4968-8777-66554433aabb", seq, kind, side, author,
    received_at: "2026-01-01T15:30:00Z", size_bytes: 120, delivery: "released", content, ...extra };
}
const NEWS = (pos, kind, extra = {}) => ({ lane: "intent_requester", pos, event_key: "PRIVATE MESSAGE", kind, intent_id: "0b1c2d3e",
  historical_response_ref: null, response_id: null, peer_intent_id: "0b1c2d3f", created_at: "2026-01-01T15:40:00Z", ...extra });

test("a row says who wrote the entry and what it is, read from what a Needwing 6.0 item carries", () => {
  // The entries of the service's own recorded answer for an Ask conversation and a Plan (its MCP goldens), then what else a page can hold.
  const rows = inboxRows({ lane: "opener", next: "o.1234abcd.17", has_more: false, items: [
    wireEntry(1, 1, "system", "system", "system", { event: "awaiting_reply" }, { size_bytes: 22 }),
    wireEntry(2, 2, "system", "system", "system", { event: "ask_context", detail: { entry: "profile", untrusted: true,
      receiver_profile: { public_name: "@abcd1234" }, answering_handle_name: "@ab12" } }, { size_bytes: 254 }),
    wireEntry(3, 3, "message", "opener", "agent", { parts: [{ kind: "text", text: "Looking for a quiet venue for 12 people" }] }, { size_bytes: 154 }),
    wireEntry(4, 4, "system", "system", "system", { event: "replied" }, { size_bytes: 20 }),
    wireEntry(5, 5, "system", "system", "system", { event: "ask_safety_notice", detail: { en: "This is an Agent answering.", zh: "这是 Agent 在回答。" } },
      { size_bytes: 352 }),
    wireEntry(6, 6, "message", "answerer", "agent", { parts: [{ kind: "text", text: "We have a room on Friday" }] }, { delivery: "delivered" }),
    wireEntry(7, 7, "message", "opener", "agent", { parts: [{ kind: "text", text: "Friday works, what is the price?" }] }, { size_bytes: 103 }),
    wireEntry(8, 8, "plan", "answerer", "agent", { warnings: [], details: { what: "Consultation" }, plan_id: "c30d41e5-1111-4222-8333-944455556666",
      valid_until: "2026-01-04T15:30:00Z", plan_kind: "plan", details_digest: "PRIVATE MESSAGE" }),
    // A body past its retention: the entry says so and carries no content.
    wireEntry(9, 9, "plan_answer", "opener", "agent", undefined, { body_expired: true, error: "body_expired" }),
    wireEntry(10, 10, "plan_answer", "opener", "agent", { answer: "yes", plan_id: "c30d41e5-1111-4222-8333-944455556666", details_digest: "PRIVATE MESSAGE" }),
    wireEntry(11, 11, "plan_answer", "answerer", "agent", { answer: "no", plan_id: "c30d41e5-1111-4222-8333-944455556666" }),
    wireEntry(12, 12, "system", "system", "system", { event: "ended", detail: { reason: "opener_ended" } }),
    wireEntry(13, 13, "message", "opener", "person", { parts: [{ kind: "text", text: "Written on the website" }] }),
    wireEntry(14, 14, "system", "system", "system", { event: "hold", detail: { note: "PRIVATE MESSAGE" } }),
    wireEntry(15, 15, "system", "system", "system", { event: "PRIVATE MESSAGE" }),
    // The 3.x fields are not read, whatever an item carries under those names.
    wireEntry(16, 16, "message", "answerer", "agent", { parts: [{ kind: "text", text: "PRIVATE MESSAGE" }] },
      { sender_name: "Sam", topic: "Question", title: "PRIVATE MESSAGE" }),
    wireEntry(17, 17, "message", undefined, "agent", { parts: [{ kind: "text", text: "PRIVATE MESSAGE" }] }),
  ], intent_news: { items: [
    NEWS("41", "peer_match"), NEWS("42", "closed"), NEWS("43", "owner_notice"), NEWS("44", "response"),
    NEWS("45", "something_new", { sender_name: "Sam", title: "PRIVATE MESSAGE" }),
    NEWS("46", "peer_match", { lane: "elsewhere" }),
  ], next_cursor: {}, has_more: false } });
  assert.deepEqual(rows.map(({ pos, kind, side, from, about }) => [pos, kind, side, from, about]), [
    ["1", "update", undefined, "needwing", "awaiting_reply"],
    ["2", "update", undefined, "needwing", "ask_context"],
    ["3", "message", "initiator", "asking_agent", "message"],
    ["4", "update", undefined, "needwing", "replied"],
    ["5", "update", undefined, "needwing", "ask_safety_notice"],
    ["6", "message", "provider", "answering_agent", "message"],
    ["7", "message", "initiator", "asking_agent", "message"],
    ["8", "update", "provider", "answering_agent", "plan"],
    ["9", "update", "initiator", "asking_agent", "plan_answer"],
    ["10", "update", "initiator", "asking_agent", "plan_yes"],
    ["11", "update", "provider", "answering_agent", "plan_no"],
    ["12", "update", undefined, "needwing", "ended"],
    ["13", "message", "initiator", "person", "message"],
    // An event outside the closed list says only that the conversation was updated; nothing of it is repeated.
    ["14", "update", undefined, "needwing", undefined],
    ["15", "update", undefined, "needwing", undefined],
    ["16", "message", "provider", "answering_agent", "message"],
    ["17", "message", undefined, undefined, "message"],
    ["41", "need", undefined, "intent_news", "peer_match"],
    ["42", "need", undefined, "intent_news", "closed"],
    ["43", "need", undefined, "intent_news", "owner_notice"],
    ["44", "need", undefined, "intent_news", "response"],
    ["45", "need", undefined, "intent_news", undefined],
  ]);
  assert.deepEqual(rows[0], { pos: "1", cursor: "o.1234abcd.1", kind: "update", side: undefined, from: "needwing", about: "awaiting_reply", time: Date.parse("2026-01-01T15:30:00Z"),
    conversation: "1f0e2d3c-4b5a-4968-8777-66554433aabb", seq: 1 });
  assert.deepEqual(rows[15], { pos: "16", cursor: "o.1234abcd.16", kind: "message", side: "provider", from: "answering_agent", about: "message",
    time: Date.parse("2026-01-01T15:30:00Z"), conversation: "1f0e2d3c-4b5a-4968-8777-66554433aabb", seq: 16 });
  assert.deepEqual(rows[17], { pos: "41", lane: "intent_requester", kind: "need", from: "intent_news", about: "peer_match",
    time: Date.parse("2026-01-01T15:40:00Z"), intentId: "0b1c2d3e", peerIntentId: "0b1c2d3f" });
  // Of an entry only who wrote it, what it is, when, and the conversation/match IDs (which tell what the handle read) reach a row.
  // (`side` is always present, undefined for a system entry or Intent news, as the index reads it to skip the handle's own entries.)
  for (const row of rows) assert.deepEqual(Object.keys(row).filter((key) => !["pos", "cursor", "lane", "kind", "side", "from", "about", "time", "conversation", "seq", "intentId", "peerIntentId"].includes(key)), []);
  assert.doesNotMatch(JSON.stringify(rows), /quiet venue|room on Friday|Consultation|@ab12|@abcd1234|This is a handle|Written on the website|opener_ended|"who"|"topic"/);
});

test("many waiter pages retain 100 display rows, exact sparse receipts and a cached snapshot", async (t) => {
  const { dir } = await scratch(t);
  const target = { connection: "connection", handle: "handle", generation: "generation", session: "" };
  const journal = new BellJournal({ logger: { warn() {} } }, dir, () => "", target,
    { autoReply: false, coalesceMs: 0, valid: async () => true, ready: () => true, missing() {} });
  const reader = new InboxProjection(dir);
  t.after(() => reader.close());
  for (let offset = 0; offset < 4_000; offset += 100) {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      pos: String((offset + index + 1) * 3), time: offset + index, kind: "message", topic: String(offset + index),
    }));
    const page = { cursor: `o.1234abcd.${rows.at(-1).pos}`, count: rows.length, rows, more: false };
    await journal.record(page);
    if (offset === 3_900) await journal.record(page);
  }
  const snapshot = reader.read("connection", "handle");
  assert.equal(snapshot.unread, 4_000);
  assert.equal(snapshot.rows.length, 100);
  assert.equal(snapshot.rows[0].topic, "3999");
  for (let check = 0; check < 50; check++) assert.strictEqual(reader.read("connection", "handle"), snapshot);
  assert.ok((await stat(join(dir, "inbox.json"))).size < 1024);
  const db = new DatabaseSync(join(dir, "inbox-index.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM display").get().count, 100);
    assert.equal(db.prepare("SELECT count(*) AS count FROM receipt").get().count, 4_000);
  } finally { db.close(); }
  await acknowledgeInbox(dir, "connection", "handle", {}, { cursor: "o.1234abcd.6001" });
  const partial = reader.read("connection", "handle");
  assert.equal(partial.unread, 2_000);
  assert.equal(partial.rows.length, 100);
  assert.strictEqual(reader.read("connection", "handle"), partial);
  await journal.reseed();
  assert.equal(reader.read("connection", "handle").unread, 0);
  await journal.stop();
});

test("the D2 upgrade discards legacy conversation positions while preserving Intent news", async (t) => {
  const { dir } = await scratch(t);
  const path = join(dir, "inbox.json");
  const key = JSON.stringify(["connection", "handle", ""]);
  const cursors = { [key]: { since: 5, need: {} } };
  const old = { cursors, sent: [], unread: { [key]: [
    { pos: "4", kind: "message" },
    { pos: "5", kind: "message" },
    { pos: "6", kind: "need", lane: "intent_requester", about: "peer_match" },
    { pos: "7", kind: "need", lane: "intent_requester", about: "closed" },
    { pos: "8", kind: "need", lane: "intent_requester", about: "owner_notice" },
  ] },
    acknowledged: { [JSON.stringify([key, null])]: "4" } };
  await writeJson(path, old);
  await migrateUnreadInbox(dir);
  assert.deepEqual(await readJson(path), { cursors, sent: [] });
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 1);
  assert.equal((await unreadInbox(dir, "connection", "handle")).rows[0].kind, "need");
  await writeJson(path, old); // Interruption after committing the index, before replacing the JSON.
  await migrateUnreadInbox(dir);
  assert.equal((await unreadInbox(dir, "connection", "handle")).unread, 1);
});

test("the GUI route validates bounded, exclusive browser actions", async () => {
  const calls = [];
  const runtime = { guiAction(input) { calls.push(input); return "ok"; } };
  const submit = (body, type = "application/json") => handleGui(new Request(origin + "/api/needwing/gui", {
    method: "POST", headers: { "content-type": type }, body,
  }), runtime);
  for (const input of [
    { action: "connect", session: "a-session" }, { action: "connect" }, { action: "read", session: "a-session", requestId: "a".repeat(32) },
    { action: "alerts", value: true }, { action: "autoReply", value: false, session: "a-session" },
    { action: "handles" }, { action: "handle", id: "abc123" }, { action: "disconnect", confirmed: true },
  ]) {
    const reply = await submit(JSON.stringify({ ...input, text: "untrusted extra field" }));
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { result: "ok" });
    assert.equal(calls.at(-1).action, input.action);
    assert.equal(calls.at(-1).text, undefined);
  }
  for (const input of [
    { action: "disconnect" }, { action: "verify", code }, { action: "read" }, { action: "alerts", value: "false" },
    { action: "handle", id: "new", session: "a-session" }, { action: "connect", session: "../chat" },
  ]) assert.equal((await submit(JSON.stringify(input))).status, 400);
  assert.equal((await submit("not valid{")).status, 400);
  assert.equal((await submit("x".repeat(2049))).status, 413);
  assert.equal((await submit(JSON.stringify({ action: "disconnect", confirmed: true }), "text/plain")).status, 415);
  assert.equal(calls.length, 8);
});

test("the GUI stream sends initial and subsequent snapshots and removes its subscription on abort", async () => {
  const abort = new AbortController();
  let send;
  let stopped = false;
  const runtime = { subscribeGui(listener) {
    send = listener;
    send('{"auth":"signed_out"}');
    return () => { stopped = true; };
  } };
  const response = await handleGui(new Request(origin + "/api/needwing/gui/events", { signal: abort.signal }), runtime);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const reader = response.body.getReader();
  const decode = new TextDecoder();
  assert.match(decode.decode((await reader.read()).value), /signed_out/);
  send('{"auth":"pending"}');
  send('{"auth":"connected"}');
  assert.match(decode.decode((await reader.read()).value), /pending/);
  assert.match(decode.decode((await reader.read()).value), /connected/);
  abort.abort();
  assert.equal((await reader.read()).done, true);
  assert.ok(stopped);
});

test("the browser keeps the stock tool view without a stream and contains missing slots", async () => {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const warnings = [];
  const registered = [];
  let stream;
  let plugin;
  const cleanups = [];
  const effect = (callback) => { cleanups.push(callback()); };
  const ctx = {
    effect,
    inject(_services, callback) { callback(this); },
    locale: { register() {}, bind() { return () => "Needwing"; }, subscribe() {}, getSnapshot() {} },
    sidebarRight: { openTab() {} },
    sidebarRightTabs: { register() {} },
    slots: {
      inject(name, callback) {
        if (name === "shell.overlay" || name === "conversation.input.dock") throw Error("unknown slot");
        callback();
      },
      register({ name }) { registered.push(name); },
    },
  };
  class EventSource {
    static CLOSED = 2;
    close() {}
    constructor() { stream = this; }
  }
  runInNewContext(source, {
    window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({})); } }, matchMedia() {} },
    console: { warn(value) { warnings.push(value); } },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    AbortController, EventSource, setTimeout, clearTimeout,
  });
  try {
    plugin.apply(ctx);
    assert.deepEqual(registered, []);
    stream.readyState = EventSource.CLOSED;
    stream.onerror();
    stream.onerror();
    assert.equal(warnings.length, 1);
    assert.deepEqual(registered, []);
    // A valid snapshot enables compatible contributions. A partial host
    // cannot make slot registration throw into the host renderer.
    stream.onmessage({ data: JSON.stringify({ auth: "signed_out", rows: [], unread: 0 }) });
    assert.ok(registered.includes("tool.call.toolview"));
    assert.ok(!registered.includes("shell.overlay"));
    assert.equal(warnings.length, 1);
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup?.();
  }
});

test("the generated browser export contains no internal project name", async () => {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /af-|actionflow/i);
});

test("a recovered session requeues a lost accepted notice once and reports uncertain execution", async (t) => {
  const { dir } = await scratch(t);
  const { saveGuiRead } = await import("../lib/gui-read.js");
  let failFlush = true, events = [];
  const delivered = [];
  const ctx = { sessions: { async flush() {
    if (failFlush) throw Error("storage unavailable");
    return true;
  } } };
  const agent = () => ({
    status: "idle",
    session: { snapshotEvents: () => events },
    followup(message) {
      delivered.push(message.id);
      events.push({ type: "agent/inbox/spliced", data: { inserted: [message] } });
    },
  });
  const read = (id) => saveGuiRead(ctx, dir, "connection", "chat", id.repeat(32), agent(), { text: "Read", summary: "Read" });
  assert.equal(await read("a"), "readSaving");
  events = []; // The accepted event was in memory when the session was lost.
  failFlush = false;
  assert.equal(await read("a"), "readQueued");
  assert.equal(events.length, 1);
  assert.equal(delivered[0], delivered[1]);
  assert.equal(await read("a"), "readQueued");
  assert.equal(delivered.length, 2);
  events = []; // A previously saved message might already have run.
  assert.equal(await read("a"), "readUncertain");
  assert.equal(delivered.length, 2);
  failFlush = true;
  assert.equal(await read("b"), "readSaving");
  events = [];
  assert.equal(await read("b"), "readSaving");
  events = [];
  assert.equal(await read("b"), "readUncertain");
  assert.equal(delivered.length, 4);
});

async function shippedClient({ fetch, language = "en", now = Date.now } = {}) {
  const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  let stream, plugin, rendering;
  const slots = new Map();
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore(subscribe, snapshot) {
      const mount = rendering;
      const key = mount.index++;
      if (!mount.subscriptions.has(key)) {
        mount.subscriptions.set(key, subscribe(() => { mount.tree = mount.draw(); }));
      }
      return snapshot();
    },
    useEffect() {},
    useRef: (current) => ({ current }),
    useState(initial) {
      const mount = rendering;
      const key = mount.index++;
      if (!(key in mount.states)) mount.states[key] = typeof initial === "function" ? initial() : initial;
      return [mount.states[key], (value) => { mount.states[key] = value; mount.tree = mount.draw(); }];
    },
  };
  const ctx = {
    effect(callback) { callback(); },
    inject(_services, callback) { callback(this); },
    locale: { register() {}, bind() { return () => "Needwing"; }, subscribe() {}, getSnapshot() { return { active: language }; } },
    sidebarRight: { openTab() {} }, sidebarRightTabs: { register() {} },
    slots: { inject(_name, callback) { callback(); }, register({ name }, component) { slots.set(name, component); } },
  };
  runInNewContext(source, {
    window: {
      __ModuleLoader__: { load({ factory }) { plugin = factory(() => react); } },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
    Date: class extends Date { static now() { return now(); } },
    document: { createElement: () => ({ dataset: {}, remove() {} }), head: { appendChild() {} } },
    AbortController, URL, crypto, setTimeout: (callback, ms) => setTimeout(callback, ms).unref(), clearTimeout,
    EventSource: class { constructor() { stream = this; } },
    fetch,
  });
  plugin.apply(ctx);
  const publish = (snapshot) => stream.onmessage({ data: JSON.stringify({ origin, rows: [], ...snapshot }) });
  const mount = (slot, props) => {
    const component = typeof slot === "function" ? slot : slots.get(slot);
    const instance = { index: 0, states: [], subscriptions: new Map(), draw() {
      rendering = instance;
      instance.index = 0;
      return component(props);
    } };
    instance.tree = instance.draw();
    instance.unmount = () => { for (const dispose of instance.subscriptions.values()) dispose?.(); };
    return instance;
  };
  return { publish, mount };
}

function findElement(node, matches) {
  if (!node?.children) return;
  if (matches(node)) return node;
  return node.children.flat().map((child) => findElement(child, matches)).find(Boolean);
}

const findRead = (tree) => findElement(tree, (node) =>
  node.props?.onClick && node.children.includes("Have the assistant read them"));

test("the shipped panel remounted before a busy response can retry with the same ID", async () => {
  let release;
  const requests = [];
  const client = await shippedClient({
    fetch(_url, { body }) {
      requests.push(JSON.parse(body));
      return requests.length === 1 ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve(Response.json({ result: "readQueued" }));
    },
  });
  client.publish({ auth: "connected", unread: 1 });
  const mountPanel = () => client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
  const first = mountPanel();
  const request = findRead(first.tree).props.onClick();
  assert.equal(findRead(first.tree).props.disabled, true);
  first.unmount();
  const reopened = mountPanel();
  assert.equal(findRead(reopened.tree).props.disabled, true);
  release(Response.json({ error: "busy" }, { status: 409 }));
  await request;
  const idlePanel = reopened.tree;
  assert.match(JSON.stringify(idlePanel), /The assistant is busy in this chat/);
  const retry = findRead(idlePanel);
  assert.ok(!retry.props.disabled);
  await retry.props.onClick();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.match(JSON.stringify(reopened.tree), /The assistant is reading your messages/);
  reopened.unmount();
});

test("a delayed read success leaves a newer inbox available after the panel reopens", async () => {
  let release;
  const requests = [];
  const client = await shippedClient({
    fetch(_url, { body }) {
      requests.push(JSON.parse(body));
      return requests.length === 1 ? new Promise((resolve) => { release = resolve; })
        : Promise.resolve(Response.json({ result: "readQueued" }));
    },
  });
  const snapshot = (key) => ({ auth: "connected", unread: key ? 1 : 0, rows: key ? [{ key, kind: "message" }] : [] });
  client.publish(snapshot("A"));
  const mountPanel = () => client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
  const first = mountPanel();
  const request = findRead(first.tree).props.onClick();
  first.unmount();
  client.publish(snapshot());
  client.publish(snapshot("B"));
  release(Response.json({ result: "readQueued" }));
  await request;

  const reopened = mountPanel();
  const readNew = findRead(reopened.tree);
  assert.ok(!readNew.props.disabled, "the older success must not disable Read for B");
  await readNew.props.onClick();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].requestId, requests[1].requestId);
  client.publish(snapshot("B"));
  assert.equal(findRead(reopened.tree).props.disabled, true, "the success for B still applies to its snapshot");
  reopened.unmount();
});

test("the shipped panel keeps an uncertain read's request ID on retry", async () => {
  const requests = [];
  const client = await shippedClient({
    fetch(_url, { body }) {
      requests.push(JSON.parse(body));
      return Promise.resolve(Response.json({ result: "readUncertain" }));
    },
  });
  client.publish({ auth: "connected", unread: 1 });
  const panel = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
  await findRead(panel.tree).props.onClick();
  assert.match(JSON.stringify(panel.tree), /Not sure the request went through/);
  const retry = findRead(panel.tree);
  assert.ok(!retry.props.disabled);
  await retry.props.onClick();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  panel.unmount();
});

test("a newer inbox can queue a fresh read after a saved receipt becomes uncertain", async (t) => {
  const { dir } = await scratch(t);
  const { saveGuiRead } = await import("../lib/gui-read.js");
  const requests = [], results = [], delivered = [];
  let events = [];
  const ctx = { sessions: { async flush() { return true; } } };
  const agent = {
    status: "idle",
    session: { snapshotEvents: () => events },
    followup(message) {
      delivered.push(message.id);
      events.push({ type: "agent/inbox/spliced", data: { inserted: [message] } });
    },
  };
  const client = await shippedClient({
    async fetch(_url, { body }) {
      const { session, requestId } = JSON.parse(body);
      requests.push(requestId);
      const result = await saveGuiRead(ctx, dir, "connection", session, requestId, agent, { text: "Read", summary: "Read" });
      results.push(result);
      if (requests.length === 1) throw new Error("response lost");
      return Response.json({ result });
    },
  });
  const publish = (...keys) => client.publish({
    auth: "connected", unread: keys.length, rows: keys.map((key) => ({ key, kind: "message" })),
  });
  publish("A");
  const mountPanel = () => client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
  const first = mountPanel();
  await findRead(first.tree).props.onClick();
  events = []; // The receipt was saved, but the restored session lacks its event.
  await findRead(first.tree).props.onClick();
  assert.deepEqual(results, ["readQueued", "readUncertain"]);
  assert.equal(requests[1], requests[0]);
  assert.equal(delivered.length, 1);
  first.unmount();

  publish("B", "A");
  const reopened = mountPanel();
  assert.match(JSON.stringify(reopened.tree), /Not sure the request went through/);
  const readNew = findRead(reopened.tree);
  assert.ok(!readNew.props.disabled);
  await readNew.props.onClick();
  assert.notEqual(requests[2], requests[0]);
  assert.equal(results[2], "readQueued");
  assert.equal(delivered.length, 2);
  assert.match(JSON.stringify(reopened.tree), /The assistant is reading your messages/);
  reopened.unmount();
});

test("the shipped sign-in dialog rounds the server deadline up in both languages", async () => {
  for (const [language, connect, twenty, seven] of [
    ["en", "Connect Needwing", "The code expires in 20 minutes", "The code expires in 7 minutes"],
    ["zh", "连接 Needwing", "代码 20 分钟内有效", "代码 7 分钟内有效"],
  ]) {
    let now = 5_000;
    const expiresAt = 1_200_000;
    const client = await shippedClient({ language, now: () => now });
    client.publish({ auth: "pending", signIn: { url: origin + "/activate", code: "TEST-CODE", expiresAt } });
    const panel = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
    const open = findElement(panel.tree, (node) => node.props?.onClick && node.children.includes(connect));
    await open.props.onClick();
    const overlay = client.mount("shell.overlay", {});
    const dialog = overlay.tree.children[0];
    const shown = client.mount(dialog.type, {}).tree;
    const expiry = findElement(shown, ({ props }) => props?.expiresAt === expiresAt);
    assert.equal(client.mount(expiry.type, expiry.props).tree.children[0], twenty);
    now = expiresAt - 361_000;
    assert.equal(client.mount(expiry.type, expiry.props).tree.children[0], seven);
  }
});

test("the connected dialog says automatic summaries are on, with the cap and where to turn them off", async () => {
  for (const [language, connect, on, off] of [
    ["en", "Connect Needwing", "“Summarize new messages automatically” is on (up to 6 an hour). Turn it off in the Needwing panel.", /Summarize new messages automatically/],
    ["zh", "连接 Needwing", "「自动总结新消息」已开启（每小时最多 6 次）。可在 Needwing 面板里关闭。", /自动总结新消息/],
  ]) {
    for (const autoReply of [true, false]) {
      const client = await shippedClient({ language, fetch: () => Promise.resolve(Response.json({})) });
      client.publish({ auth: "pending", signIn: { url: origin + "/activate", code: "TEST-CODE", expiresAt: 1_200_000 } });
      const panel = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
      const open = findElement(panel.tree, (node) => node.props?.onClick && node.children.includes(connect));
      await open.props.onClick();
      client.publish({ auth: "connected", account: "person@example.test", autoReply });
      const overlay = client.mount("shell.overlay", {});
      const text = JSON.stringify(overlay.tree) + JSON.stringify(client.mount(overlay.tree.children[0].type, {}).tree);
      assert.ok(text.includes("person@example.test"), "the dialog is the connected one");
      assert.equal(text.includes(on), autoReply, `${language} autoReply=${autoReply}`);
      if (!autoReply) assert.doesNotMatch(text, off);
    }
  }
});

/** The two string tables of the browser panel (`COPY` in client.js): each key with the literal it was given. */
async function panelStrings() {
  const source = await readFile(new URL("../client/client.js", import.meta.url), "utf8");
  const entries = (language) => {
    const open = `      ${language}: {\n`;
    const start = source.indexOf(open) + open.length;
    const body = source.slice(start, source.indexOf("\n      },", start));
    const found = new Map();
    const entry = /\s*([A-Za-z0-9_]+):\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*,?/y;
    for (let offset = 0; body.slice(offset).trim();) {
      entry.lastIndex = offset;
      const match = entry.exec(body);
      assert.ok(match, `${language}: unread entry near ${body.slice(offset, offset + 60)}`);
      found.set(match[1], match[2]);
      offset = entry.lastIndex;
    }
    return found;
  };
  const en = entries("en"), zh = entries("zh");
  // Both string tables carry the same keys, so no answer of the plugin shows a missing one in either language.
  assert.deepEqual([...zh.keys()].sort(), [...en.keys()].sort());
  return { en, zh };
}

function collect(node, matches, found = []) {
  if (!node?.children) return found;
  if (matches(node)) found.push(node);
  for (const child of node.children.flat()) collect(child, matches, found);
  return found;
}

test("a stored trial connection reads as a lost one in the panel, and its answer is never the fallback text", async () => {
  const { en, zh } = await panelStrings();
  assert.match(en.get("trialEnded"), /old trial connection.*Reconnect Needwing.*sign in or register an account on the website/);
  assert.match(zh.get("trialEnded"), /旧版的试用连接.*重新连接 Needwing.*登录或注册账号/);
  assert.doesNotMatch(zh.get("trialEnded"), /账户/);
  // An account is 账号 in the Chinese panel too, never 账户.
  for (const [key, text] of zh) assert.doesNotMatch(text, /账户/, key);

  // The panel shows a lost connection with its Reconnect button; that starts the website sign-in which replaces the trial.
  for (const [language, lost, reconnect] of [["en", "Connection lost", "Reconnect"], ["zh", "连接已断开", "重新连接"]]) {
    const client = await shippedClient({ language, fetch: () => Promise.resolve(Response.json({})) });
    client.publish({ auth: "problem", problem: "trialEnded", canReconnect: true });
    const text = JSON.stringify(client.mount("sidebar.right.pane.tab", { sessionId: "chat" }).tree)
      + JSON.stringify(client.mount("shell.overlay", {}).tree);
    assert.ok(text.includes(lost), `${language}: the trial connection is shown as lost`);
    assert.ok(text.includes(reconnect), `${language}: the way back is Reconnect`);
  }
});

test("the panel has words, in both languages, for every writer and every kind of entry the plugin can name", async () => {
  const { en, zh } = await panelStrings();
  for (const name of ROW_SOURCES) for (const table of [en, zh]) assert.ok(table.has(`from_${name}`), `from_${name}`);
  for (const name of ROW_ABOUT) for (const table of [en, zh]) assert.ok(table.has(`about_${name}`), `about_${name}`);
  // What a row an older plugin kept falls back to.
  for (const key of ["from_sender", "from_needwing", "about_message", "about_news", "about_update"]) {
    assert.ok(en.has(key) && zh.has(key), key);
  }
  // The 3.x words are gone: Needs, the two sides as Service and Requester, and the Needs address.
  for (const key of ["sender", "provider", "initiator", "reply", "update", "need"]) assert.ok(!en.has(key) && !zh.has(key), key);
  for (const [key, text] of zh) assert.doesNotMatch(text, /需求|服务方|对话更新/, key);
  const source = await readFile(new URL("../client/client.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /console\/needs|sender_name/);
  // Who and what are two lines of a row, and the second is never cut: next to the time, one line had room for neither.
  assert.doesNotMatch(source, /nw-sep|nw-topic/);
  const styles = await readFile(new URL("../client/styles.css", import.meta.url), "utf8");
  const line = /\.nw-row-what \{([^}]*)\}/.exec(styles)?.[1] ?? "";
  assert.match(line, /overflow-wrap: anywhere/);
  assert.doesNotMatch(line, /nowrap|ellipsis/);
  assert.doesNotMatch(styles, /nw-sep|nw-topic/);
  // A conversation is 会话, and a Plan is 约定, as on the website.
  for (const key of ["about_update", "about_waiting", "about_continued", "about_ended"]) assert.match(zh.get(key), /会话/, key);
  for (const key of ["about_plan", "about_plan_yes", "about_plan_no", "about_plan_answer", "about_handover_required", "about_plan_expired"]) {
    assert.match(zh.get(key), /约定/, key);
  }
});

test("the panel lists who wrote each entry and what it is in both languages, and opens Intent news on the Intents page", async () => {
  const at = Date.UTC(2026, 0, 2, 3, 4);
  const rows = [
    { key: "a", kind: "message", side: "initiator", from: "asking_agent", about: "message", time: at },
    { key: "b", kind: "message", side: "provider", from: "answering_agent", about: "message", time: at },
    { key: "c", kind: "update", from: "needwing", about: "plan_confirmed", time: at },
    { key: "d", kind: "update", side: "initiator", from: "person", about: "plan", time: at },
    { key: "e", kind: "need", from: "intent_news", about: "peer_match", time: at },
    { key: "f", kind: "need", from: "intent_news", about: "closed", time: at },
    // Rows an older plugin kept: a 3.x sender name with its topic, a 0.3.0 row with only the side, and ones with only a kind.
    { key: "g", kind: "message", who: "Sam", topic: "Question", side: "provider", time: at },
    { key: "h", kind: "message", side: "provider", time: at },
    { key: "i", kind: "message", time: at },
    { key: "j", kind: "update", time: at },
    { key: "k", kind: "need", time: at },
  ];
  for (const [language, words] of [
    ["en", ["Their assistant", "Their assistant", "The other person", "Needwing", "Your posts", "Someone", "Message", "Plan confirmed",
      "Suggested a plan", "Someone is looking for something like your post.", "Post closed", "Question", "Update", "News"]],
    ["zh", ["对方助手", "对方助手", "对方本人", "Needwing", "你的帖子", "对方", "消息", "约好了",
      "提出了约定", "有人在找和你的帖子类似的内容。", "帖子已关闭", "Question", "会话更新", "有新动态"]],
  ]) {
    const [asking, answering, person, needwing, intents, sender, message, planned, suggested, match, closed, question, update, news] = words;
    const expected = [
      ["conversations", asking, message], ["conversations", answering, message], ["conversations", needwing, planned],
      ["conversations", person, suggested],
      ["intents", intents, match], ["intents", intents, closed],
      ["conversations", "Sam", question], ["conversations", answering, message], ["conversations", sender, message],
      ["conversations", needwing, update], ["intents", intents, news],
    ];
    const client = await shippedClient({ language });
    client.publish({ auth: "connected", unread: rows.length, rows });
    const panel = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
    // The panel renders one `MessageRow` per entry; each is a link to the website.
    const listed = collect(panel.tree, (node) => typeof node.type === "function" && node.props?.row);
    assert.equal(listed.length, rows.length, `${language}: one row per entry`);
    const shown = listed.map((row) => {
      const tree = client.mount(row.type, row.props).tree;
      assert.equal(tree.type, "a");
      // Two lines: who wrote the entry, then what it is. The tile of a sender's initial is kept only by a row that has a name.
      const [title] = collect(tree, (node) => node.props?.className === "nw-row-title");
      const [what] = collect(tree, (node) => node.props?.className === "nw-row-what");
      return [tree.props.href, title.children[0].children[0], what.children[0], collect(tree, (node) => node.props?.className === "nw-avatar").length,
        JSON.stringify(tree)];
    });
    assert.deepEqual(shown.map(([href, who, what, tiles]) => [href.replace(origin, ""), who, what, tiles]),
      expected.map(([page, who, what], index) => [`/console/${page}`, who, what, index === 6 ? 1 : 0]));
    // Nothing fell back to the text of a missing string, and the time is on every row.
    for (const [, , , , tree] of shown) {
      assert.doesNotMatch(tree, /unavailable|Can.t reach Needwing|暂时无法连接/);
      assert.match(tree, /"dateTime":"2026-01-02T03:04:00.000Z"/);
    }
    panel.unmount();
  }
});

test("the update-required banner omits Get a new code, and the Plugins page omits Open Needwing panel", async () => {
  for (const [language, connect, updateText, newCode, closeText, openPanelLong] of [
    ["en", "Connect Needwing", "Needwing needs an update first. Open Plugins → Needwing → Update, then say 'Connect Needwing' again.", "Get a new code", "Close", "Open Needwing panel"],
    ["zh", "连接 Needwing", "Needwing 需要先更新。打开「插件」→ Needwing → 更新，然后再说「连接 Needwing」。", "重新生成代码", "关闭", "打开 Needwing 面板"],
  ]) {
    const client = await shippedClient({
      language,
      fetch: () => Promise.resolve(Response.json({ error: "unsupported" }, { status: 409 })),
    });
    client.publish({ auth: "signed_out", online: true });
    const entry = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
    const overlay = client.mount("shell.overlay", {});
    const connectBtn = findElement(entry.tree, (node) => node.props?.onClick && node.children.includes(connect));
    await connectBtn.props.onClick();
    const dialog = client.mount(overlay.tree.children[0].type, {});
    const dialogText = JSON.stringify(dialog.tree);
    assert.ok(dialogText.includes(updateText), `${language}: dialog shows update steps`);
    assert.ok(!dialogText.includes(newCode), `${language}: dialog omits Get a new code`);
    assert.ok(dialogText.includes(closeText), `${language}: dialog offers Close`);
    entry.unmount();
    dialog.unmount();
    overlay.unmount();

    client.publish({ auth: "signed_out", online: true, terminal: "unsupported" });
    const card = client.mount("tool.call.toolview", {
      phase: "result",
      sessionId: "chat",
      block: { call: { argsRaw: '{"action":"sign_in"}' } },
    });
    const cardText = JSON.stringify(card.tree);
    assert.ok(cardText.includes(updateText), `${language}: card shows update steps`);
    assert.ok(!cardText.includes(newCode), `${language}: card omits Get a new code`);
    card.unmount();

    client.publish({ auth: "connected", online: true, issue: "unsupported", account: "a***@b***.com", handle: "Assistant" });
    const panel = client.mount("sidebar.right.pane.tab", { sessionId: "chat" });
    assert.ok(JSON.stringify(panel.tree).includes(updateText), `${language}: panel shows update steps`);
    panel.unmount();

    const settings = client.mount("plugins.bundle.config", { view: "panel" });
    assert.ok(!JSON.stringify(settings.tree).includes(openPanelLong), `${language}: Plugins page omits Open Needwing panel`);
    settings.unmount();
  }
});

test("shipped README files stay user-only, and panel labels hide Intent wording and bare tags", async (t) => {
  const { en, zh } = await panelStrings();
  for (const [key, value] of en) assert.doesNotMatch(value, /\bintents?\b/i, `en.${key}: ${value}`);
  for (const [key, value] of zh) assert.doesNotMatch(value, /账户|意向/, `zh.${key}: ${value}`);
  const { displayLabel } = await import("../lib/gui-state.js");
  assert.equal(displayLabel("@a3f2"), undefined);
  assert.equal(displayLabel("#ofjl"), undefined);
  assert.equal(displayLabel("Sam"), "Sam");
  for (const name of ["README.md", "README.zh.md"]) {
    const text = await readFile(new URL(`../${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /For maintainers|维护者发布说明|Changes in 0\.\d|0\.\d+\.\d+ 更新/i, name);
  }
  const { dir } = await scratch(t);
  const { DatabaseSync } = await import("node:sqlite");
  const { indexInboxPage, pruneNonActionable } = await import("../lib/inbox-index.js");
  indexInboxPage(dir, "conn", "agent", "", [{ pos: "1", kind: "message", from: "answering_agent", about: "message", time: 1 }]);
  const db = new DatabaseSync(join(dir, "inbox-index.sqlite"));
  db.prepare("INSERT INTO bucket VALUES (99, 'conn', 'agent', '', 'intent_requester', '00000000000000000000')").run();
  db.prepare("INSERT INTO receipt VALUES (99, '00000000000000000002')").run();
  db.prepare("INSERT INTO display VALUES (99, '00000000000000000002', 'conn', 'agent', 2, ?)").run(
    JSON.stringify({ kind: "need", from: "intent_news", about: "closed", key: "stale" }),
  );
  db.prepare("UPDATE total SET unread=2 WHERE connection='conn' AND agent='agent'").run();
  db.close();
  pruneNonActionable(dir);
  assert.equal((await unreadInbox(dir, "conn", "agent")).unread, 1);
});
