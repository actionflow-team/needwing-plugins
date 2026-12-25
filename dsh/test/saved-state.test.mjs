// What 0.4.10 left on a computer (`saved-0.4.10/`, made by the published package; see `support/save-state-0.4.10.mjs`) under today's
// plugin: nobody signs in again, picks again or posts twice.
import assert from "node:assert/strict";
import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { copyFor } from "../lib/copy.js";
import { GRANT_KEY } from "../lib/grant.js";
import { NeedwingRuntime } from "../lib/runtime.js";
import { WATCH_KEY } from "../lib/watch-pair.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";

const origin = "https://127.0.0.1:4567";
const [tennis, studio] = ["0123456789abcdef", "abcdef0123456789"];
const copy = copyFor("en");
const offer = "I can restring rackets on weekends.";
const readSaved = async (name, file) => JSON.parse(await readFile(new URL(`saved-0.4.10/${name}/${file}`, import.meta.url), "utf8"));
const held = (signal) => new Promise((_resolve, reject) => {
  if (signal.aborted) reject(signal.reason);
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

/** Today's plugin on a copy of the saved state, against a service that answers under today's names only. */
async function upgraded(t, name, { service = "7.0.0", expired = false, pending = false, watch = false } = {}) {
  let runtime;
  const { dir, work } = await scratch(t, () => runtime?.stop());
  await cp(fileURLToPath(new URL(`saved-0.4.10/${name}/state`, import.meta.url)), dir, { recursive: true });
  Object.assign(process.env, { NODE_ENV: "test", NEEDWING_TEST_MODE: "1", NEEDWING_STATE_DIR: dir, NEEDWING_WATCH_GAP_MS: "5" });
  if (watch) process.env.NEEDWING_PUSH_DSH_WATCH = "1"; else delete process.env.NEEDWING_PUSH_DSH_WATCH;
  t.after(() => { delete process.env.NEEDWING_PUSH_DSH_WATCH; });
  const credentials = new MemoryCredentials();
  const records = await readSaved(name, "credentials.json");
  records.grant.payload.accessExpiresAt = Date.now() + (expired ? -1_000 : 3_600_000);
  if (pending) {
    records.grant.payload.accountPending = true;
    delete records.grant.payload.accountId;
  }
  await credentials.modifyRecord(GRANT_KEY, async () => records.grant);
  if (records.watch) await credentials.modifyRecord(WATCH_KEY, async () => records.watch);
  const version = { service, client: { current: service === "7.0.0" ? "7.0.0" : "6.7.0", minimum: service === "7.0.0" ? "7.0.0" : "6.2.0" } };
  const requests = [];
  const rows = new Map();
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    const acting = new Headers(init.headers).get("needwing-handle");
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), acting, auth: new Headers(init.headers).get("authorization") });
    switch (url.pathname) {
      case "/v4/connect/version": return json(version);
      case "/oauth/token": return json({ token_type: "Bearer", access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600,
        scope: "research engage handle:register handle:engage" });
      case "/v4/account": return json({ level: "verified", account_id: "11111111-2222-4333-8444-555555555555", email: "taylor@example.com", human_checked: true });
      case "/v4/handles": return json({ handles: [{ id: tennis, name: "Tennis", is_default: name === "in-use" }, { id: studio, name: "Studio", is_default: false }] });
      case "/v4/inbox": return held(init.signal);
      case "/v4/inbox/watch": return json({ handles: [tennis, studio].map((handle) => (
        { handle, changed: false, cursor: "9.1", lanes: { conversation: 0, intent: 0 }, has_unacked: false })) });
      case "/mcp": {
        if (init.method === "GET") return new Response(null, { status: 405 });
        const rpc = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        if (rpc?.id === undefined) return new Response(null, { status: 202 });
        const answer = (result) => json({ jsonrpc: "2.0", id: rpc.id, result });
        if (rpc.method === "initialize") return answer({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "needwing", version: "7.0.0" } });
        if (rpc.method === "tools/list") return answer({ tools: ["needwing_account", "needwing_inbox", "needwing_inbox_ack", "needwing_send", "needwing_intent_edit", "needwing_publish"]
          .map((tool) => ({ name: tool, inputSchema: { type: "object", properties: { handle: { type: "string" } } } })) });
        const { name: tool, arguments: args } = rpc.params;
        Object.assign(requests.at(-1), { tool, args });
        if (tool === "needwing_intent_edit") {
          // The row of the saved request id is the one 0.4.10 made; any other id is a second Intent.
          const saved = rows.get(args.request_id);
          const intent = saved ?? { intent_id: `new-${rows.size}`, text: args.text, text_revision: 1, lifecycle_epoch: "1", ongoing: true,
            answering_handle_id: args.answering_handle_id, state: "open", audience: "only_me", posted: false, qualification_hold: false };
          rows.set(args.request_id, intent);
          return answer({ content: [{ type: "text", text: "Done." }], structuredContent: { created: !saved, intent } });
        }
        if (tool === "needwing_publish") {
          const intent = [...rows.values()].find(({ intent_id: id }) => id === args.intent_id);
          Object.assign(intent, { audience: "public", posted: true, lifecycle_epoch: "2" });
          return answer({ content: [{ type: "text", text: "Done." }], structuredContent: { intent } });
        }
        return answer({ content: [{ type: "text", text: "Done." }] });
      }
      default: throw new Error(`Unknown route ${url.pathname}`);
    }
  });
  const events = [];
  const messages = [];
  const agent = {
    status: "idle", session: { header: { cwd: work }, snapshotEvents: () => events },
    followup(message) { messages.push(message.content[0].text); events.push({ type: "user/message", data: { id: message.id } }); },
  };
  const tools = new Map();
  const logs = [];
  const ctx = {
    credentials, logger: { warn: (message) => logs.push(message) }, agents: { withoutInitiator: (fn) => fn() }, get: () => undefined,
    sessionController: { resolveAgent: async () => ({ agent }) }, sessions: { flush: async () => true },
    tools: {
      schemas: () => [...tools.values()], get: (tool) => tools.get(tool),
      register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
    },
  };
  const signal = new AbortController().signal;
  const start = () => { runtime = new NeedwingRuntime(ctx, origin, "en"); runtime.start(); return runtime; };
  start();
  return {
    dir, credentials, requests, rows, version, messages, tools, logs,
    connected: () => until(() => tools.has("mcp__needwing__needwing_publish")),
    command: (input, chat) => runtime.command(input, chat, work, signal),
    modelStatus: (chat) => runtime.modelAction("status", chat, work, signal),
    choose: (id) => runtime.guiAction({ action: "handle", id }, signal),
    call: (tool, args, chat) => tools.get(`mcp__needwing__${tool}`).execute(args, { signal, agent: { session: { id: chat } } }),
    actingIn: async (chat) => {
      await tools.get("mcp__needwing__needwing_send").execute({ text: "Hi" }, { signal, agent: { session: { id: chat } } });
      return requests.findLast(({ tool }) => tool === "needwing_send").args.handle;
    },
    restart: async () => { await runtime.stop(); tools.clear(); return start(); },
    file: async (file) => JSON.parse(await readFile(join(dir, file), "utf8")),
    paths: () => new Set(requests.map(({ path }) => path)),
  };
}

test("a 0.4.10 connection goes on: the sign-in, each chat's choice, the inbox places and the queued alert", async (t) => {
  for (const expired of [false, true]) {
    await t.test(expired ? "after the access token ran out" : "with a valid access token", async (t) => {
      const state = await upgraded(t, "in-use", { expired });
      await state.connected();
      // Two chats keep the handle they had; the chat whose choice was removed keeps the default.
      assert.equal(await state.actingIn("chat-one"), tennis);
      assert.equal(await state.actingIn("chat-two"), studio);
      assert.equal(await state.actingIn("chat-three"), tennis);

      // The same three inbox lanes, from the saved places, as the saved handle. The answerer lane needs the stored scope under today's name.
      const lanes = () => new Map(state.requests.filter(({ path }) => path === "/v4/inbox").map((request) => [request.query.lane, request]));
      await until(() => lanes().size === 3);
      assert.deepEqual([...lanes().keys()].sort(), ["answerer", "intent_requester", "opener"]);
      assert.equal(lanes().get("answerer").query.after, "a.1234abcd.11");
      assert.equal(lanes().get("opener").query.after, "o.1234abcd.0");
      for (const request of lanes().values()) assert.equal(request.acting, tennis);

      // The alert that was waiting for the busy chat arrives, once, and the sign-in notice too.
      await until(() => state.messages.length === 2);
      assert.equal(state.messages.filter((text) => text.includes("1 new message")).length, 1, state.messages.join("\n"));
      await until(async () => !(await state.file("inbox.json")).pending);
      await state.restart();
      await state.connected();
      assert.equal(await state.actingIn("chat-two"), studio);
      assert.equal(state.messages.length, 2, "a restart tells nothing twice");
      assert.ok(!state.paths().has("/oauth/device_authorization"), "nobody signs in again");
      assert.equal(state.requests.filter(({ path }) => path === "/oauth/token").length, expired ? 1 : 0);
    });
  }
});

test("the next save writes today's names and keeps what was saved", async (t) => {
  const state = await upgraded(t, "in-use");
  await state.connected();
  const before = await readSaved("in-use", "state/connection.json");
  await state.command("bell off", "chat-one");
  const { agents, defaultAgent, agentFallbacks, ...rest } = before;
  const saved = await state.file("connection.json");
  assert.deepEqual({ ...saved, generation: before.generation }, { ...rest, bell: "off", alerts: false, handles: agents, defaultHandle: defaultAgent, handleFallbacks: agentFallbacks });
  // A choice made after the update is the one that counts.
  await state.command(`handle ${tennis}`, "chat-two");
  await state.restart();
  await state.connected();
  assert.equal(await state.actingIn("chat-two"), tennis);
  assert.doesNotMatch(JSON.stringify(await state.file("connection.json")), /agent/i);
});

test("an offer 0.4.10 saved is posted once, and never saved a second time", async (t) => {
  const state = await upgraded(t, "in-use");
  await state.connected();
  const [saved] = await readSaved("in-use", "intents.json");
  const { action: _action, request_id: requestId, answering_agent_id: answering, agent: _agent, ...fields } = saved;
  assert.equal(answering, studio);
  state.rows.set(requestId, { ...fields, intent_id: "saved-intent", text_revision: 1, lifecycle_epoch: "1", answering_handle_id: answering,
    state: "open", audience: "only_me", posted: false, qualification_hold: false });
  assert.equal(await state.command(`publish-offer ${offer}`, "chat-two"), copy("mailboxSaved", { line: offer }));
  assert.equal(await state.command(`publish-offer yes ${offer}`, "chat-two"), copy("mailboxPosted", { line: offer }));
  assert.equal(await state.command(`publish-offer yes ${offer}`, "chat-two"), copy("mailboxAlreadyPosted", { line: offer }));
  assert.deepEqual([...state.rows.keys()], [requestId], "the same request id, so the same Intent");
  assert.deepEqual(state.requests.filter(({ tool }) => tool === "needwing_publish").map(({ args }) => args.intent_id), ["saved-intent"]);
});

test("a 0.4.10 watch key keeps watching its handles from the saved place", async (t) => {
  const state = await upgraded(t, "in-use", { watch: true });
  await state.connected();
  const watch = await until(() => state.requests.find(({ path }) => path === "/v4/inbox/watch"));
  assert.equal(watch.auth, `Bearer afw_${"S".repeat(43)}`);
  assert.deepEqual(JSON.parse(watch.query.cursor), { [tennis]: "9.1", [studio]: "9.1" });
  assert.equal(await until(async () => {
    const text = await state.command("watch", "chat-one");
    return text === copy("watchOn", { count: 2 }) && text;
  }), copy("watchOn", { count: 2 }));
  assert.ok(!state.paths().has("/oauth/device_authorization"), "no new pairing");
  assert.ok(!state.paths().has("/v4/inbox"), "the watch replaces the inbox reads, as before");
});

test("a person 0.4.10 had asked to choose is still asked, once, and the choice holds", async (t) => {
  const state = await upgraded(t, "choice");
  await state.connected();
  await until(() => state.messages.length);
  assert.deepEqual(state.messages.map((text) => text.includes("Agent")), [false]);
  assert.match(state.messages[0], /handle/);
  // Until then the model cannot pick one for the person either.
  for (const args of [{ text: "Hi" }, { text: "Hi", handle: tennis }]) {
    await assert.rejects(state.call("needwing_send", args, "chat-one"), { message: copy("handleRequired") });
  }
  await state.choose(studio);
  assert.equal(await state.actingIn("chat-one"), studio);
  await state.restart();
  await state.connected();
  assert.equal(await state.actingIn("chat-one"), studio);
  assert.equal(state.messages.length, 1);
});

test("on the service before the update nothing saved is touched or lost, and the plugin goes on by itself afterwards", async (t) => {
  const cases = { "with a valid access token": {}, "after the access token ran out": { expired: true }, "with an account still to confirm": { pending: true } };
  for (const [name, saved] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const state = await upgraded(t, "in-use", { service: "6.0.0", watch: true, ...saved });
      const grant = await state.credentials.readRecord(GRANT_KEY);
      await state.credentials.deleteRecord(WATCH_KEY); // So `watch` would start a pairing.
      // Asked at once, before the first background check, and again after it: by the person, the model and the panel.
      for (let round = 0; round < 2; round++) {
        await assert.rejects(state.choose(studio), { message: "serviceOld" });
        for (const input of ["handles", "watch"]) await assert.rejects(state.command(input, "chat-one"), { message: "serviceOld" });
        assert.ok((await state.modelStatus("chat-one")).includes(copy("serviceOld")));
        await until(async () => (await state.command("status", "chat-one")).includes(copy("serviceOld")));
      }
      assert.deepEqual([...state.paths()], ["/v4/connect/version"], "only the version is asked");
      assert.deepEqual(await state.credentials.readRecord(GRANT_KEY), grant);
      assert.deepEqual(await state.file("connection.json"), await readSaved("in-use", "state/connection.json"));
      assert.deepEqual(await state.file("inbox.json"), await readSaved("in-use", "state/inbox.json"));
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      Object.assign(state.version, { service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } });
      t.mock.timers.tick(61_000);
      await state.connected();
      assert.ok(!(await state.command("status", "chat-one")).includes(copy("serviceOld")));
      assert.equal(await state.actingIn("chat-two"), studio);
      assert.ok(!state.paths().has("/oauth/device_authorization"));
    });
  }
});

test("a plugin stopped while it takes the inbox lease gives it back, so a reload in the same process goes on at once", async (t) => {
  const state = await upgraded(t, "in-use");
  await state.connected();
  const stopping = await state.restart();
  const claim = stopping.lease.claim.bind(stopping.lease);
  let claiming, open;
  const reached = new Promise((done) => { claiming = done; });
  const gate = new Promise((done) => { open = done; });
  stopping.lease.claim = async (connection) => { claiming(); await gate; return claim(connection); };
  await reached;
  const reloaded = state.restart();
  open();
  await reloaded;
  state.requests.length = 0;
  await until(() => new Set(state.requests.filter(({ path }) => path === "/v4/inbox").map(({ query }) => query.lane)).size === 3);
});
