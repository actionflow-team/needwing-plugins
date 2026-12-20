import assert from "node:assert/strict";
import test from "node:test";
import { readFile, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { InboxProjection } from "../lib/inbox-index.js";
import { runInNewContext } from "node:vm";
import { readJson, writeJson } from "../lib/state.js";
import { handleGui } from "../lib/gui-route.js";
import { guiAuth, inboxRows, qrFor } from "../lib/gui-state.js";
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
  assert.equal(guiAuth(origin, "verified").auth, "connected");
  assert.equal(guiAuth(origin, "reconnectNeeded").problem, "reconnectNeeded");
  assert.equal(guiAuth(origin, "verified", "scopeInsufficient").auth, "problem");
  assert.equal(guiAuth(origin, "refreshUncertain").auth, "problem");
});

test("the waiter journal keeps only row metadata and removes only accepted mailbox and lane prefixes", async (t) => {
  const { dir } = await scratch(t);
  const ctx = { logger: { warn() {} } };
  const target = { connection: "connection", agent: "agent", generation: "generation", session: "" };
  const options = { autoReply: false, coalesceMs: 0, valid: async () => true, ready: () => true, missing() {} };
  const journal = new BellJournal(ctx, dir, () => "", target, options);
  const page = parsePage({
    items: [
      // The service names the side `opener` or `answerer`; a system entry has `system`.
      { pos: 3, kind: "message", side: "answerer", sender_name: "Sam", topic: "Question",
        received_at: "2026-01-01T15:30:00Z", content: { text: "PRIVATE MESSAGE" } },
      { pos: 4, kind: "system", content: { sender_name: "PRIVATE MESSAGE" } },
    ],
    next_pos: 4,
    intent_news: { items: [{ pos: "9007199254740993", lane: "intent_requester", content: "PRIVATE MESSAGE" }] },
  });
  assert.equal(page.count, 3);
  assert.equal(page.rows[0].who, "Sam");
  assert.equal(page.rows[0].topic, "Question");
  assert.equal(page.rows[0].time, Date.parse("2026-01-01T15:30:00Z"));
  assert.equal(inboxRows({ items: [{ pos: "5" }, { pos: -10 }] }).length, 0);
  assert.deepEqual(inboxRows({ items: [
    { pos: 1, kind: "message", side: "opener" }, { pos: 2, kind: "message", side: "answerer" }, { pos: 3, kind: "system", side: "system" },
  ] }).map((row) => row.side), ["initiator", "provider", undefined]);
  await journal.record(page);
  await journal.record(page, "provider");
  await journal.record(page); // A replay of a waiter page is idempotent.
  const file = await readJson(join(dir, "inbox.json"));
  assert.equal(file.pending, undefined);
  assert.doesNotMatch(JSON.stringify(file), /PRIVATE MESSAGE|content/);
  assert.equal((await unreadInbox(dir, "connection", "agent")).unread, 5); // the provider mailbox skips the row its own side wrote
  assert.equal((await unreadInbox(dir, "connection", "another-agent")).unread, 0);
  await acknowledgeInbox(dir, "connection", "agent", { provider_external_id: "provider" }, { pos: 3 });
  await acknowledgeInbox(dir, "connection", "agent", { lane: "intent_requester" }, { pos: "9007199254740993" });
  await journal.record(page, "provider"); // A late waiter page must not bring a receipt back.
  await journal.record(page);
  const inbox = await unreadInbox(dir, "connection", "agent");
  assert.equal(inbox.unread, 4);
  assert.ok(inbox.rows.every(row => row.key && !Object.hasOwn(row, "pos")));
  await clearInbox(dir, "connection", true);
  assert.equal((await unreadInbox(dir, "connection", "agent")).unread, 0);
  await journal.stop();
});

test("many waiter pages retain 100 display rows, exact sparse receipts and a cached snapshot", async (t) => {
  const { dir } = await scratch(t);
  const target = { connection: "connection", agent: "agent", generation: "generation", session: "" };
  const journal = new BellJournal({ logger: { warn() {} } }, dir, () => "", target,
    { autoReply: false, coalesceMs: 0, valid: async () => true, ready: () => true, missing() {} });
  const reader = new InboxProjection(dir);
  t.after(() => reader.close());
  for (let offset = 0; offset < 4_000; offset += 100) {
    const rows = Array.from({ length: 100 }, (_, index) => ({
      pos: String((offset + index + 1) * 3), time: offset + index, kind: "message", topic: String(offset + index),
    }));
    const page = { cursor: { since: Number(rows.at(-1).pos), need: {} }, count: rows.length, rows, more: false };
    await journal.record(page);
    if (offset === 3_900) await journal.record(page);
  }
  const snapshot = reader.read("connection", "agent");
  assert.equal(snapshot.unread, 4_000);
  assert.equal(snapshot.rows.length, 100);
  assert.equal(snapshot.rows[0].topic, "3999");
  for (let check = 0; check < 50; check++) assert.strictEqual(reader.read("connection", "agent"), snapshot);
  assert.ok((await stat(join(dir, "inbox.json"))).size < 1024);
  const db = new DatabaseSync(join(dir, "inbox-index.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM display").get().count, 100);
    assert.equal(db.prepare("SELECT count(*) AS count FROM receipt").get().count, 4_000);
  } finally { db.close(); }
  await acknowledgeInbox(dir, "connection", "agent", {}, { pos: 6_001 });
  const partial = reader.read("connection", "agent");
  assert.equal(partial.unread, 2_000);
  assert.equal(partial.rows.length, 100);
  assert.strictEqual(reader.read("connection", "agent"), partial);
  await journal.reseed();
  assert.equal(reader.read("connection", "agent").unread, 0);
  await journal.stop();
});

test("legacy inbox rows, watermarks and cursors migrate without losing receipts or reimporting rows", async (t) => {
  const { dir } = await scratch(t);
  const path = join(dir, "inbox.json");
  const key = JSON.stringify(["connection", "agent", ""]);
  const cursors = { [key]: { since: 5, need: {} } };
  const old = { cursors, sent: [], unread: { [key]: [{ pos: "4", kind: "message" }, { pos: "5", kind: "message" }] },
    acknowledged: { [JSON.stringify([key, null])]: "4" } };
  await writeJson(path, old);
  await migrateUnreadInbox(dir);
  assert.deepEqual(await readJson(path), { cursors, sent: [] });
  assert.equal((await unreadInbox(dir, "connection", "agent")).unread, 1);
  await writeJson(path, old); // Interruption after committing the index, before replacing the JSON.
  await migrateUnreadInbox(dir);
  assert.equal((await unreadInbox(dir, "connection", "agent")).unread, 1);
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
    { action: "agents" }, { action: "agent", id: "abc123" }, { action: "disconnect", confirmed: true },
  ]) {
    const reply = await submit(JSON.stringify({ ...input, text: "untrusted extra field" }));
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { result: "ok" });
    assert.equal(calls.at(-1).action, input.action);
    assert.equal(calls.at(-1).text, undefined);
  }
  for (const input of [
    { action: "disconnect" }, { action: "verify", code }, { action: "read" }, { action: "alerts", value: "false" },
    { action: "agent", id: "new", session: "a-session" }, { action: "connect", session: "../chat" },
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

test("the connected dialog says automatic replies are on, with the cap and where to turn them off", async () => {
  for (const [language, connect, on, off] of [
    ["en", "Connect Needwing", "Assistant replies on its own is on (up to 6 an hour). Turn it off in the Needwing panel.", /Assistant replies on its own/],
    ["zh", "连接 Needwing", "「助手自动回复」已开启（每小时最多 6 次）。可在 Needwing 面板里关闭。", /助手自动回复/],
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

test("a stored trial connection reads as a lost one in the panel, and its answer is never the fallback text", async () => {
  // Both string tables carry the same keys, so no answer of the plugin shows a missing one in either language.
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
  assert.deepEqual([...zh.keys()].sort(), [...en.keys()].sort());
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
