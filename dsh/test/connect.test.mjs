import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { NeedwingRuntime } from "../lib/runtime.js";
import { apply } from "../lib/index.js";
import { PENDING_KEY, grantFromToken, savePending } from "../lib/connect.js";
import { copyFor } from "../lib/copy.js";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { readJson, writeJson } from "../lib/state.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";

const origin = "https://127.0.0.1:4567";
const session = "session-tests";
const code = "BCDF-GHJK";
const selected = "0123456789abcdef";
const token = { access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600 };
const challenge = { device_code: "synthetic-device", user_code: code, verification_uri: origin + "/activate", interval: 1, expires_in: 3 };
const toolNames = ["needwing_account", "needwing_send", "needwing_verify", "needwing_sign_in", "needwing_inbox"];

async function fixture(t, locale = "en") {
  const { dir, work } = await scratch(t);
  process.env.NODE_ENV = "test";
  process.env.NEEDWING_TEST_MODE = "1";
  process.env.NEEDWING_STATE_DIR = dir;
  const credentials = new MemoryCredentials();
  const tools = new Map();
  const calls = [];
  const logs = [];
  const signal = new AbortController().signal;
  const ctx = {
    credentials,
    logger: { warn: (message) => logs.push(message) },
    agents: { withoutInitiator: (fn) => fn() },
    tools: {
      schemas: () => [...tools.values()],
      get: (name) => tools.get(name),
      register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
    },
    get: () => undefined,
  };
  const runtime = new NeedwingRuntime(ctx, origin, locale);
  runtime.start();
  t.after(() => runtime.stop());
  return {
    ctx, runtime, credentials, tools, work, dir, calls, logs,
    command: (input, id = session) => runtime.command(input, id, work, signal),
    call: (name, args = {}, id = session) => tools.get("mcp__needwing__" + name).execute(args, { signal, agent: { session: { id } } }),
    mock(handle, respondToMcp) {
      t.mock.method(globalThis, "fetch", async (url, init) => {
        switch (url.pathname) {
          case "/v4/connect/version": return json({ service: "4.1.0" });
          case "/mcp": {
            if (init?.method === "GET") return new Response(null, { status: 405 });
            const rpc = typeof init?.body === "string" ? JSON.parse(init.body) : null;
            if (!rpc || rpc.id === undefined) return new Response(null, { status: 202 });
            let result;
            if (rpc.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "needwing", version: "4.1.0" } };
            if (rpc.method === "tools/list") result = { tools: toolNames.map((name) => ({ name, inputSchema: { type: "object", properties: { agent: { type: "string" } } } })) };
            if (rpc.method === "tools/call") {
              const response = respondToMcp?.(rpc, init);
              if (response) return response;
              calls.push(rpc.params);
              result = { content: [{ type: "text", text: "Done." }] };
            }
            if (!result) return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown method" } });
            return json({ jsonrpc: "2.0", id: rpc.id, result });
          }
          default: return handle(url, init);
        }
      });
    },
  };
}

test("a trial starts through an invitation, keeps codes out of model status, and transitions after in-chat verification", async (t) => {
  const state = await fixture(t);
  let level = "trial";
  let invite;
  let revoked = false;
  state.mock((url, init) => {
    if (url.pathname === "/v4/auth/trial") {
      invite = JSON.parse(init.body);
      return json({ level, token }, 201);
    }
    if (url.pathname === "/v4/account") return json({ level });
    if (url.pathname === "/v4/agents") return json({ agents: [{ id: selected, name: "Chosen" }] });
    if (url.pathname === "/oauth/revoke") { revoked = true; return new Response(null, { status: 200 }); }
    throw Error("Unknown test route");
  });
  assert.match(await state.command("connect"), /invitation/);
  await assert.rejects(state.runtime.command("invite synthetic-code", session, state.dir, new AbortController().signal), { copyKey: "sessionMissing" });
  assert.match(await state.command("invite synthetic-code"), /trial account/);
  assert.equal(invite.request_id.length, 36);
  await until(() => state.tools.has("mcp__needwing__needwing_send"));
  await state.call("needwing_send", { text: "hi" });
  assert.equal(state.calls.at(-1).arguments.agent, undefined);
  await assert.rejects(state.call("needwing_sign_in"), /\/needwing sign-in/);
  level = "limited";
  await state.call("needwing_verify");
  await until(() => state.runtime.statusText().includes("limited"));
  await assert.rejects(state.call("needwing_send", { text: "hi" }), /choose or create/);
  assert.match(await state.command("agent " + selected), /Chosen/);
  await state.call("needwing_send", { text: "hi" });
  assert.equal(state.calls.at(-1).arguments.agent, selected);
  assert.match(state.runtime.statusText(session), /acts as Agent 0123456789abcdef/);
  assert.ok(!state.runtime.statusText("session-other").includes(selected));
  await state.call("needwing_send", { text: "hi", agent: "Chosen" });
  assert.equal(state.calls.at(-1).arguments.agent, selected);
  const previousCalls = state.calls.length;
  await assert.rejects(state.call("needwing_send", { text: "hi", agent: "different" }), /Omit the agent argument/);
  assert.equal(state.calls.length, previousCalls, "a model-supplied override never reached the service");
  await state.call("needwing_account");
  assert.equal(state.calls.at(-1).arguments.agent, undefined);
  await assert.rejects(state.call("needwing_send", { text: "hi" }, "session-other"), /choose or create/);
  assert.match(await state.command("disconnect"), /Disconnected/);
  assert.equal(revoked, true);
  assert.equal(state.tools.size, 0);
  assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined);
});

test("a bound invitation asks for localized consent and retries with the same durable request id", async (t) => {
  const state = await fixture(t, "zh-CN");
  const enrollment = [];
  state.mock((url, init) => {
    if (url.pathname !== "/v4/auth/trial") throw Error("Unknown test route");
    const input = JSON.parse(init.body);
    enrollment.push(input);
    if (!input.accept_terms) return json({ error: { code: "terms_required", details: { email_hint: "p***@example.test", terms: {
      terms_url: origin + "/terms", privacy_url: origin + "/privacy", version: "reviewed",
    } } } }, 400);
    return json({ level: "limited", token }, 201);
  });
  const consent = await state.command("invite synthetic-invitation");
  assert.match(consent, /隐私政策/);
  assert.ok(consent.includes("/terms") && consent.includes("/privacy"));
  assert.ok(!state.runtime.statusText().includes("p***"));
  assert.ok(!consent.includes("synthetic-invitation"));
  assert.equal(enrollment[0].accept_terms, undefined);
  assert.match(await state.command("accept"), /受限账号/);
  assert.equal(enrollment[1].accept_terms, true);
  assert.equal(enrollment[1].terms_version, "reviewed");
  assert.equal(enrollment[1].request_id, enrollment[0].request_id);
  assert.equal(await state.credentials.readRecord(PENDING_KEY), undefined);
});

test("device denial, cancellation, expiry and approval preserve or replace the grant as specified", async (t) => {
  const state = await fixture(t);
  let phase = "deny";
  let devicePolls = 0;
  state.mock((url) => {
    if (url.pathname === "/oauth/device_authorization") return json(challenge);
    if (url.pathname === "/oauth/token") {
      devicePolls++;
      if (phase === "deny") return json({ error: "access_denied" }, 400);
      if (phase === "expire") return json({ error: "expired_token" }, 400);
      return json(token);
    }
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one", email: "person@example.test" });
    if (url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
    throw Error("Unknown test route");
  });
  assert.ok((await state.command("sign-in")).includes(code));
  assert.ok(!state.runtime.statusText().includes(code));
  assert.ok(!(await state.command("status", "session-other")).includes(code));
  await until(async () => (await state.command("status")).includes("declined"));
  phase = "approve";
  await state.command("sign-in");
  assert.match(await state.command("cancel"), /cleared/);
  assert.equal(devicePolls, 1);
  phase = "expire";
  await state.command("sign-in");
  await until(async () => (await state.command("status")).includes("code expired"));
  phase = "approve";
  await state.command("sign-in");
  await until(async () => (await state.command("status")).includes("verified"));
  assert.match(await state.command("status"), /person@example.test/);
  assert.ok(!state.runtime.statusText().includes("person@example.test"));
  assert.match(await state.command("bell off"), /off/);
  assert.match(await state.command("sign-out"), /Signed out/);
});

test("moving a trial requires an explicit yes and reads the existing grant's new account and scope", async (t) => {
  const state = await fixture(t);
  let moved = false;
  let requests = 0;
  state.mock((url) => {
    if (url.pathname === "/v4/auth/trial") return json({ level: "trial", trial_account_id: "trial-one", token }, 201);
    if (url.pathname === "/v4/account/sign-in") {
      requests++;
      return json({ ...challenge, device_code: undefined });
    }
    if (url.pathname === "/v4/account") return json({ level: moved ? "verified" : "trial", account_id: moved ? "person-one" : "trial-one" });
    if (url.pathname === "/oauth/token") return json({ ...token, scope: "research engage" });
    throw Error("Unknown test route");
  });
  await state.command("invite synthetic-code");
  const previous = (await state.credentials.readRecord(GRANT_KEY)).payload.connectionId;
  assert.match(await state.command("sign-in"), /closes and unlinks/);
  assert.equal(requests, 0);
  assert.ok((await state.command("sign-in yes")).includes(code));
  assert.ok(!state.runtime.statusText().includes(code));
  moved = true;
  await until(() => state.runtime.statusText().includes("verified"));
  const active = (await state.credentials.readRecord(GRANT_KEY)).payload;
  assert.equal(active.connectionId, previous);
  assert.equal(active.scope, "research engage");
  assert.equal(active.accountId, "person-one");
  assert.equal(requests, 1);
});

test("the two locales carry the same intended tool name and never pull codes or account fields into status", () => {
  const defaultCards = { en: "Desktop mailbox", "zh-CN": "桌面收件箱" };
  for (const [locale, defaultCard] of Object.entries(defaultCards)) {
    const copy = copyFor(locale);
    const bell = copy("bell", { count: 3, tool: "mcp__needwing__needwing_inbox" });
    assert.ok(bell.includes("3") && bell.includes("mcp__needwing__needwing_inbox"));
    assert.ok(!copy("devicePending").includes(code));
    assert.equal(copy("defaultCard"), defaultCard);
  }
});

test("both bell consent prompts disclose the model turn and hourly cap", () => {
  assert.match(copyFor("en")("finishSetup"), /Each alert starts a model turn; at most six per hour\./);
  assert.match(copyFor("zh-CN")("finishSetup"), /每次提醒都会启动一轮模型处理，每小时最多提醒六次/);
});

test("a consumed device grant is recovered from the credential record without redeeming twice", async (t) => {
  const { redeemDevice, readPending, savePending } = await import("../lib/connect.js");
  const credentials = new MemoryCredentials();
  const pending = { id: "device-expected", session, origin, operation: {
    kind: "device", deviceCode: "synthetic", userCode: code, url: origin + "/activate",
    intervalSeconds: 1, expiresAt: Date.now() + 10_000,
  } };
  await savePending(credentials, pending);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return json(token); });
  const signal = new AbortController().signal;
  const results = await Promise.all([redeemDevice(credentials, pending, signal), redeemDevice(credentials, pending, signal)]);
  assert.ok(results.every((value) => value.kind === "approved"));
  assert.equal(requests, 1);
  assert.equal((await readPending(credentials, origin)).approved.enrollmentId, pending.id);
});

test("same-account sign-in rejects the wrong account while explicit switch installs it", async (t) => {
  const state = await fixture(t);
  const revoked = [];
  let issued = "first";
  let oldAccountStatus = 200;
  state.mock((url, init) => {
    if (url.pathname === "/oauth/device_authorization") return json(challenge);
    if (url.pathname === "/oauth/token") return json({ ...token, access_token: issued, refresh_token: issued + "-refresh" });
    if (url.pathname === "/v4/account") {
      const isFirst = init.headers.get("authorization") === "Bearer first";
      if (isFirst && oldAccountStatus !== 200) return json({}, oldAccountStatus);
      return json({ level: "verified", account_id: isFirst ? "person-one" : "person-two" });
    }
    if (url.pathname === "/oauth/revoke") {
      revoked.push(init.body.get("token"));
      return new Response(null, { status: 200 });
    }
    throw Error("Unknown test route");
  });
  await state.command("sign-in");
  await until(() => state.runtime.statusText().includes("verified"));
  const original = (await state.credentials.readRecord(GRANT_KEY)).payload;
  assert.equal(original.accountId, "person-one");
  const oldConnection = original.connectionId;
  issued = "second";
  oldAccountStatus = 503;
  await state.command("sign-in");
  await until(async () => (await state.command("status")).includes("different account"));
  assert.equal((await state.credentials.readRecord(GRANT_KEY)).payload.connectionId, oldConnection);
  assert.deepEqual(revoked, ["second-refresh"]);

  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...original, state: "reconnect-needed" }));
  oldAccountStatus = 401;
  await state.command("sign-in");
  await until(async () => (await state.command("status")).includes("different account"));
  assert.equal((await state.credentials.readRecord(GRANT_KEY)).payload.state, "reconnect-needed");
  assert.equal((await state.credentials.readRecord(GRANT_KEY)).payload.connectionId, oldConnection);
  assert.deepEqual(revoked, ["second-refresh", "second-refresh"]);

  await state.command("switch");
  await until(async () => (await state.credentials.readRecord(GRANT_KEY)).payload.connectionId !== oldConnection);
  await until(() => state.runtime.statusText().includes("verified"));
  assert.equal((await state.credentials.readRecord(GRANT_KEY)).payload.accountId, "person-two");
  await until(() => revoked.length === 3);
  assert.deepEqual(revoked, ["second-refresh", "second-refresh", "first-refresh"]);
});

test("the MCP bridge refreshes once on a bare 401 and retries the call with the new bearer", async (t) => {
  const state = await fixture(t);
  const grant = grantFromToken(origin, "verified", token);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grant));
  const seen = [];
  let refreshes = 0;
  state.mock((url, init) => {
    assert.equal(url.pathname, "/oauth/token");
    assert.equal(init.body.get("grant_type"), "refresh_token");
    assert.equal(init.body.get("refresh_token"), token.refresh_token);
    assert.equal(init.redirect, "error");
    refreshes++;
    return json({ ...token, access_token: "rotated-access", refresh_token: "rotated-refresh" });
  }, (_rpc, init) => {
    assert.equal(init.redirect, "error");
    const bearer = init.headers.get("authorization");
    seen.push(bearer);
    if (bearer === "Bearer " + grant.accessToken) return new Response(null, { status: 401 });
  });
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  await state.call("needwing_account");
  assert.equal(refreshes, 1);
  assert.deepEqual(seen, ["Bearer " + grant.accessToken, "Bearer rotated-access"]);
  const stored = (await state.credentials.readRecord(GRANT_KEY)).payload;
  assert.equal(stored.accessToken, "rotated-access");
  assert.equal(stored.connectionId, grant.connectionId);
});

test("connect reports a static MCP collision before authorizing a second copy", async (t) => {
  const state = await fixture(t);
  state.tools.set("mcp__needwing__needwing_account", { name: "mcp__needwing__needwing_account" });
  await assert.rejects(state.command("connect"), { copyKey: "collision" });
  assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined);
});


test("same-account sign-in refuses a legacy grant whose account cannot be identified", async (t) => {
  const state = await fixture(t);
  const original = grantFromToken(origin, "verified", token);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(original));
  let accountReads = 0;
  let response = json({}, 503);
  state.mock((url) => {
    assert.equal(url.pathname, "/v4/account", "no device challenge or refresh should start");
    accountReads++;
    return response;
  });
  await assert.rejects(state.command("sign-in"), { copyKey: "accountUnknown" });
  assert.deepEqual((await state.credentials.readRecord(GRANT_KEY)).payload, original);
  response = json({ level: "verified", account_id: " " });
  await assert.rejects(state.command("sign-in"), { copyKey: "accountUnknown" });
  assert.equal(accountReads, 2);

  const reconnect = { ...original, state: "reconnect-needed" };
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(reconnect));
  await assert.rejects(state.command("sign-in"), { copyKey: "accountUnknown" });
  assert.equal(accountReads, 2, "a terminal grant cannot be refreshed");
  assert.deepEqual((await state.credentials.readRecord(GRANT_KEY)).payload, reconnect);
  assert.equal(await state.credentials.readRecord(PENDING_KEY), undefined);
});

for (const expired of [false, true]) {
  test(`same-account sign-in learns a legacy account after ${expired ? "expiry" : "a 401"}`, async (t) => {
    const state = await fixture(t);
    const original = {
      ...grantFromToken(origin, "verified", token),
      ...(expired ? { accessExpiresAt: Date.now() - 1 } : {}),
    };
    await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(original));
    const requests = [];
    state.mock((url, init) => {
      if (url.pathname === "/oauth/device_authorization") { requests.push("challenge"); return json(challenge); }
      if (url.pathname === "/oauth/token") {
        assert.equal(init.body.get("grant_type"), "refresh_token");
        requests.push("refresh");
        return json({ ...token, access_token: "rotated" });
      }
      if (url.pathname === "/v4/account") {
        const old = init.headers.get("authorization") === "Bearer " + token.access_token;
        requests.push(old ? "old account" : "current account");
        return old ? json({}, 401) : json({ level: "verified", account_id: "person-one" });
      }
      throw Error("Unknown test route");
    });
    assert.match(await state.command("sign-in"), new RegExp(code));
    assert.deepEqual(requests, [...(expired ? [] : ["old account"]), "refresh", "current account", "challenge"]);
    const current = (await state.credentials.readRecord(GRANT_KEY)).payload;
    const pending = (await state.credentials.readRecord(PENDING_KEY)).payload;
    assert.equal(current.connectionId, original.connectionId);
    assert.equal(current.accountId, "person-one");
    assert.equal(pending.expectedAccount, current.accountId);
    assert.equal(pending.previous, original.connectionId);
  });
}

test("a legacy approved replacement without an account fence cannot install on startup", async (t) => {
  const state = await fixture(t);
  await state.runtime.stop();
  const original = { ...grantFromToken(origin, "verified", token), accountId: "person-one" };
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(original));
  await savePending(state.credentials, {
    id: "legacy-replacement", session, origin, previous: original.connectionId,
    operation: { kind: "device", deviceCode: "synthetic", userCode: code, url: origin + "/activate", intervalSeconds: 1, expiresAt: Date.now() + 10_000 },
    approved: { ...grantFromToken(origin, "verified", { ...token, refresh_token: "other-refresh" }, true), enrollmentId: "legacy-replacement" },
  });
  let revoked;
  state.mock((url, init) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-two" });
    if (url.pathname === "/oauth/revoke") {
      revoked = init.body.get("token");
      return new Response(null, { status: 200 });
    }
    throw Error("Unknown test route");
  });
  const runtime = new NeedwingRuntime(state.ctx, origin, "en");
  t.after(() => runtime.stop());
  runtime.start();
  await until(async () => !(await state.credentials.readRecord(PENDING_KEY)));
  assert.equal(revoked, "other-refresh");
  assert.deepEqual((await state.credentials.readRecord(GRANT_KEY)).payload, original);
});


async function boundBell(t) {
  const state = await fixture(t);
  const controllerCalls = [];
  const messages = [];
  const otherAgent = "abcdef0123456789";
  state.ctx.sessionController = { async resolveAgent(id) {
    controllerCalls.push(id);
    return { agent: {
      status: "running", session: { snapshotEvents: () => [] }, followup: (message) => messages.push(message),
    } };
  } };
  state.ctx.sessions = { async flush() { return true; } };
  state.mock((url, init) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    if (url.pathname === "/v4/agents") return json({ agents: [
      { id: selected, name: "Chosen" }, { id: otherAgent, name: "Other" },
    ] });
    if (url.pathname === "/v4/inbox") return new Promise((_resolve, reject) => {
      if (init.signal.aborted) reject(init.signal.reason);
      else init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
    throw Error("Unknown test route");
  });
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord({
    ...grantFromToken(origin, "verified", token), accountId: "person-one",
  }));
  await state.command("session");
  await state.command("agent " + selected);
  await state.command("bell on");
  await until(() => controllerCalls.length > 0 && state.tools.has("mcp__needwing__needwing_inbox"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const settingsFile = join(state.dir, "connection.json");
  const journalFile = join(state.dir, "inbox.json");
  const settings = () => readJson(settingsFile);
  const journal = () => readJson(journalFile);
  const { connection, generation } = await settings();
  return {
    ...state, otherAgent, messages, settings, journal,
    seed: async (pending, sent = []) => {
      const target = { connection, generation, session, agent: selected };
      const key = JSON.stringify([connection, selected, ""]);
      const file = { cursors: { [key]: { since: 8, need: {} } }, pending: { target, ...pending(target) }, sent };
      await writeJson(journalFile, file, true);
      return file;
    },
  };
}

test("unchanged bell commands retain pending delivery and its message ID while the bound session is busy", async (t) => {
  const state = await boundBell(t);
  const before = await state.settings();
  const pending = await state.seed((target) => ({
    queue: 2, delivery: { target, count: 6, messageId: "already-reserved-message" },
  }));
  const commands = [["bell on"], ["session"], ["agent " + selected], ["agent " + state.otherAgent, "session-other"]];
  for (const [input, id] of commands) {
    await state.command(input, id);
    assert.equal((await state.settings()).generation, before.generation, input);
    assert.deepEqual(await state.journal(), pending, input);
  }
  assert.equal((await state.settings()).agents["session-other"].id, state.otherAgent);
  assert.deepEqual(state.messages, []);
  await state.command("agent " + state.otherAgent);
  assert.notEqual((await state.settings()).generation, before.generation);
  assert.deepEqual(await state.journal(), { cursors: pending.cursors, sent: [] });
});

test("a rate-capped queued summary survives repeated consent and binding until the bell is switched off", async (t) => {
  const state = await boundBell(t);
  const before = await state.settings();
  const sent = Array.from({ length: 6 }, (_, index) => ({ session, at: Date.now() - (6 - index) * 1000 }));
  const pending = await state.seed(() => ({ queue: 8 }), sent);
  await state.command("bell yes");
  await state.command("session");
  assert.equal((await state.settings()).generation, before.generation);
  assert.deepEqual(await state.journal(), pending);
  assert.deepEqual(state.messages, []);
  await state.command("bell off");
  assert.notEqual((await state.settings()).generation, before.generation);
  assert.equal((await state.settings()).bell, "off");
  assert.deepEqual(await state.journal(), { cursors: pending.cursors, sent });
});

test("the signed-out plugin projects DSH setup guidance ahead of the pinned skill body", async (t) => {
  const state = await fixture(t);
  await state.runtime.stop();
  let cleanup;
  let provider;
  const ctx = {
    ...state.ctx,
    effect(callback) { cleanup = callback(); },
    commands: { register: () => () => {} },
    skills: { registerProvider(create) { provider = create(); return () => { provider = undefined; }; } },
  };
  apply(ctx, { origin, locale: "en" });
  t.after(() => cleanup?.());
  assert.deepEqual([...state.tools.keys()], ["needwing_connect"]);
  const status = await state.tools.get("needwing_connect").execute({}, {});
  assert.match(status.state, /signed out/);
  const skill = await provider.get("needwing");
  const raw = await readFile(new URL("../skill/SKILL.md", import.meta.url), "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "");
  assert.ok(skill.content.endsWith(body));
  const preamble = skill.content.slice(0, -body.length);
  assert.match(preamble, /use it to check the connection and direct the person to `\/needwing`/);
  assert.match(preamble, /`needwing_connect` tool/);
  assert.match(preamble, /Never ask for invitation or device codes in chat/);
  assert.match(preamble, /Never run `client\.py` to set up this plugin's connection/);
});
