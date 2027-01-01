import { createHash } from "node:crypto";
import { handleGui } from "../lib/gui-route.js";
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { NeedwingRuntime } from "../lib/runtime.js";
import { apply } from "../lib/index.js";
import { PENDING_KEY, accountHandles, createHandle, activateLink, beginChallenge, grantFromToken, readPending, savePending } from "../lib/connect.js";
import { copyFor } from "../lib/copy.js";
import { appendAccountCheck, sameOriginText } from "../lib/mcp-bridge.js";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { CLIENT_CONTRACT, checkServiceVersion, serviceSupported } from "../lib/http.js";
import { readJson, writeJson } from "../lib/state.js";
import { WATCH_KEY, asWatchKey, watchKeyRecord } from "../lib/watch-pair.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";
import { accountPublish, publish7, setup7, inbox7, inboxAck7, accountSetup, accountSetupLegacyCode, trialSetup } from "./support/setup-listings.mjs";

const origin = "https://127.0.0.1:4567";
const session = "session-tests";
const code = "BCDF-GHJK";
const selected = "0123456789abcdef";
const token = { access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600 };
const challenge = { device_code: "synthetic-device", user_code: code, verification_uri: origin + "/activate", interval: 1, expires_in: 3 };
const toolNames = ["needwing_account", "needwing_send", "needwing_setup", "needwing_inbox"];
const setupTool = {
  name: "needwing_setup",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: ["sign_up", "verify", "sign_in", "report_problem"] },
      email: { type: "string" }, accept_terms: { type: "boolean" },
      terms_version: { type: "string" }, locale: { type: "string" },
      invitation_code: { type: "string" }, code: { type: "string" },
      summary: { type: "string" },
    },
  },
};

async function fixture(t, locale = "en") {
  let runtime;
  const { dir, work } = await scratch(t, () => runtime?.stop());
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
  runtime = new NeedwingRuntime(ctx, origin, locale);
  runtime.start();
  return {
    ctx, runtime, credentials, tools, work, dir, calls, logs,
    command: (input, id = session) => runtime.command(input, id, work, signal),
    model: (action, id = session, cwd = work, renewed = false) => runtime.modelAction(action, id, cwd, signal, renewed, { session: { id } }),
    call: (name, args = {}, id = session) => tools.get("mcp__needwing__" + name).execute(args, { signal, agent: { session: { id } } }),
    mock(handle, respondToMcp, publishedTools = toolNames, versionBody = { service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } }) {
      t.mock.method(globalThis, "fetch", async (url, init) => {
        switch (url.pathname) {
          case "/v4/connect/version": return json(versionBody);
          case "/mcp": {
            if (init?.method === "GET") return new Response(null, { status: 405 });
            const rpc = typeof init?.body === "string" ? JSON.parse(init.body) : null;
            if (!rpc || rpc.id === undefined) return new Response(null, { status: 202 });
            let result;
            if (rpc.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "needwing", version: "7.0.0" } };
            // An entry is a tool name or the listed tool object itself.
            if (rpc.method === "tools/list") result = { tools: publishedTools.map((entry) => typeof entry !== "string" ? entry
              : entry === setupTool.name ? setupTool : { name: entry, inputSchema: { type: "object", properties: { handle: { type: "string" } } } }) };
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

// The routes of the trial sign-up, sign-in and verification, which the service removed: each is a 404 there now.
const retiredRoutes = ["/v4/auth/trial", "/v4/account/sign-in", "/v4/account/verify", "/v4/account/sign-up", "/v4/device/trial-watch"];
const retiredCommands = ["invite synthetic-invitation", "accept", "verify 123456"];

/**
 * Record every request the plugin sends from now on, the fixture's own routes included. A request to a retired trial route fails the
 * test at once.
 */
function watchRequests(t) {
  const requests = [];
  const routes = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ path: url.pathname, authorization: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
    assert.ok(!retiredRoutes.includes(url.pathname), `a retired trial route was called: ${url.pathname}`);
    return routes(url, init);
  });
  return requests;
}

test("the bridge exposes every tool named by the bundled references except Claude Code background wait", async (t) => {
  const references = new URL("../skill/references/", import.meta.url);
  const mentioned = new Set();
  for (const file of (await readdir(references)).filter((name) => name.endsWith(".md"))) {
    const text = await readFile(new URL(file, references), "utf8");
    for (const match of text.matchAll(/\bneedwing_[a-z0-9_]+\b/g)) mentioned.add(match[0]);
  }
  const tableText = await readFile(new URL("http-client.md", references), "utf8");
  const tableTools = new Set([...tableText.matchAll(/^\| (needwing_[a-z0-9_]+) \|/gm)].map((m) => m[1]));
  // The shared Skill documents this Claude Code-only background task (DSH uses its own waiter).
  const notForDsh = new Set(["needwing_wait"]);
  // wakeups.md names the watch key fields of the device token answer (`needwing_watch_key` and the
  // like): wire fields, not tools.
  const tokenFields = /^needwing_watch_(key|device|receiver|generation|refused)$/;
  assert.ok(mentioned.has("needwing_wait"), "remove the exception if shared docs stop naming it");
  assert.deepEqual([...mentioned].filter((name) => !tokenFields.test(name)).sort(), [...tableTools].sort());
  const state = await fixture(t);
  const retired = [
    "needwing_pennets", "needwing_pennet_write", "needwing_pennet_publish",
    "needwing_account_access", "needwing_handles", "needwing_card", "needwing_card_publish",
    "needwing_wakeup", "needwing_memo_write", "needwing_memo_publish",
    // Retired by the Needwing 4.0.0 surface.
    "needwing_unpublish", "needwing_wakeup_status",
  ];
  state.mock(() => json({ level: "verified" }), undefined, [...mentioned, ...retired]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  const exposed = [...state.tools.keys()].map((name) => name.slice("mcp__needwing__".length)).sort();
  assert.deepEqual(exposed, [...tableTools].filter((name) => !notForDsh.has(name)).sort());
});

test("Memo tools reach MCP with the session handle for mutations and private reads", async (t) => {
  const state = await fixture(t);
  const memos = ["needwing_memos", "needwing_memo_edit", "needwing_publish"];
  state.mock((url) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    assert.equal(url.pathname, "/v4/handles");
    return json({ handles: [{ id: selected, name: "Chosen" }] });
  }, undefined, [...toolNames, ...memos]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await state.command("handle " + selected);
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  for (const name of memos) assert.ok(state.tools.has("mcp__needwing__" + name), `${name} is exposed`);
  for (const [name, args] of [
    ["needwing_memos", { publisher: "me", view: "list", state: "draft" }],
    ["needwing_memos", { view: "mine_revision", memo_id: "memo-one", revision: 1 }],
    ["needwing_memo_edit", { action: "draft", title: "Draft", body: "Private" }],
    ["needwing_publish", { action: "memo_publish", memo_id: "memo-one", expected_revision: 3 }],
  ]) {
    await state.call(name, args);
    assert.deepEqual(state.calls.at(-1), { name, arguments: { ...args, handle: selected } });
  }
  await state.call("needwing_memos", { view: "search", q: "public" });
  assert.deepEqual(state.calls.at(-1).arguments, { view: "search", q: "public" });
  const count = state.calls.length;
  await assert.rejects(state.call("needwing_memo_edit", { action: "draft", handle: "different" }), /Omit the handle argument/);
  assert.equal(state.calls.length, count, "an override never reaches the service");
});

for (const locale of ["en", "zh-CN"]) {
  test(`the retired trial commands send nothing and point to the website (${locale})`, async (t) => {
    const state = await fixture(t, locale);
    const requests = watchRequests(t);
    for (const input of retiredCommands) {
      const answer = await state.command(input);
      assert.ok(answer.includes(origin), answer);
      assert.match(answer, locale === "en" ? /website, never in chat, so nothing was sent/ : /因此这里没有发送任何内容/);
      // What the person typed is not repeated, and nothing of it is kept.
      assert.doesNotMatch(answer, /synthetic-invitation|123456/);
    }
    assert.deepEqual(requests, []);
    assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined);
    assert.equal(await state.credentials.readRecord(PENDING_KEY), undefined);
  });
}

test("a stored trial sign-up request is no request: the plugin starts signed out and sends nothing", async (t) => {
  const state = await fixture(t);
  await state.runtime.stop();
  await state.credentials.modifyRecord(PENDING_KEY, async () => ({ kind: "grant", payload: {
    id: "legacy-trial", origin, session, operation: { kind: "trial", invitation: "synthetic-invitation", requestId: "legacy-trial" },
  } }));
  const requests = watchRequests(t);
  const runtime = new NeedwingRuntime(state.ctx, origin, "en");
  t.after(() => runtime.stop());
  runtime.start();
  await until(() => runtime.statusText().includes("signed out"));
  assert.equal(await readPending(state.credentials, origin), undefined);
  assert.match(await runtime.command("verify 123456", session, state.work, new AbortController().signal), /nothing was sent/);
  assert.equal(requests.length, 0);
  // What the person typed into the retired sign-up does not stay in the store.
  assert.deepEqual(await state.credentials.readRecord(PENDING_KEY), { kind: "grant", payload: {} });

  // A request stored for another website is not this plugin's to touch.
  const other = { kind: "grant", payload: {
    id: "elsewhere", origin: "https://other.example", session, operation: { kind: "trial", invitation: "synthetic-invitation", requestId: "elsewhere" },
  } };
  await runtime.stop();
  await state.credentials.modifyRecord(PENDING_KEY, async () => other);
  const again = new NeedwingRuntime(state.ctx, origin, "en");
  t.after(() => again.stop());
  again.start();
  await until(() => again.statusText().includes("signed out"));
  assert.deepEqual(await state.credentials.readRecord(PENDING_KEY), other);
  assert.equal(requests.length, 0);
});

test("inbox previews preserve receipts and acknowledging a handled prefix leaves the next arrival unread", async (t) => {
  const state = await fixture(t);
  let instructions;
  state.ctx.get = (name) => name === "systemPrompt" ? {
    getSectionOrder: () => 0,
    section(config) { instructions = config.text(); return () => {}; },
  } : undefined;
  const position = (n) => `a.1234abcd.${n}`;
  const rows = [{ cursor: position(11), seq: 3 }, { cursor: position(17), seq: 4 }];
  let bookmark = position(0);
  const acknowledgments = [];
  state.mock((url) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    assert.equal(url.pathname, "/v4/handles");
    return json({ handles: [{ id: selected, name: "Chosen" }] });
  }, (rpc) => {
    const { name, arguments: args } = rpc.params;
    assert.equal(args.handle, selected);
    const items = rows.slice(rows.findIndex(({ cursor }) => cursor === bookmark) + 1);
    let data;
    if (name === "needwing_inbox") {
      assert.equal(args.lane, "answerer");
      assert.equal(args.after, undefined, "default reads always use the server bookmark");
      data = { lane: "answerer", items, next: items.at(-1)?.cursor ?? bookmark };
    } else {
      assert.equal(name, "needwing_inbox_ack");
      if (args.lane !== undefined && args.lane !== "answerer") {
        return json({ jsonrpc: "2.0", id: rpc.id, result: {
          isError: true, content: [{ type: "text", text: "This cursor belongs to the answerer lane" }],
          structuredContent: { error: { code: "validation_failed", details: { field: "lane" } } },
        } });
      }
      assert.ok(items.some(({ cursor }) => args.cursor === cursor), "the acknowledgment returns the cursor unchanged");
      acknowledgments.push(args);
      bookmark = args.cursor;
      data = { cursor: bookmark };
    }
    return json({ jsonrpc: "2.0", id: rpc.id, result: {
      content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
    } });
  }, [...toolNames.filter((name) => name !== "needwing_inbox"), inbox7, inboxAck7]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await state.command("handle " + selected);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox_ack"));

  const description = state.tools.get("mcp__needwing__needwing_inbox_ack").description;
  assert.match(description, /user-visible assistant text before calling this tool in the same turn/);
  assert.match(description, /marked as read only after this tool confirms success/);
  assert.match(description, /same acting handle and Needwing connection.*exact cursor/);
  assert.match(description, /matching lane from the read/);
  assert.match(description, /Use next only if you handled the whole page/);
  assert.match(description, /decimal-string pos.*Stop after one refusal/);
  assert.match(copyFor("zh-CN")("inboxAck"), /同一个 Needwing 连接.*原始 cursor.*十进制字符串 pos.*失败一次就停止/);
  assert.match(copyFor("zh-CN")("inboxAck"), /先发出用户能看到的消息摘要，再在同一轮调用本工具/);
  assert.match(copyFor("zh-CN")("inboxAck"), /等本工具返回成功后，再告诉用户条目已标记为已读/);
  assert.match(instructions, /Keep handle IDs, including short @-labels, out of all replies unless the person asks for the ID/);
  assert.match(instructions, /marked as read only after the acknowledgment tool confirms success/);
  const inboxDescription = state.tools.get("mcp__needwing__needwing_inbox").description;
  assert.match(inboxDescription, /Pass lane for new \(the default\) and headlines/);
  assert.match(inboxDescription, /Keep handle IDs and short @-labels out of your reply unless the person asks for the ID/);
  for (const key of ["sessionBinding", "inboxBinding"]) {
    assert.match(copyFor("zh-CN")(key), /仅当用户询问 Handle ID 时，才在回复中提及 Handle ID 或带 @ 的短标识/);
  }
  assert.match(copyFor("zh-CN")("sessionBinding"), /等确认工具返回成功后，再告诉用户条目已标记为已读/);

  const read = () => state.call("needwing_inbox", { action: "new", lane: "answerer" });
  const preview = (await read()).structuredContent;
  assert.deepEqual(preview.items.map(({ cursor }) => cursor), [position(11), position(17)]);
  rows.push({ cursor: position(24), seq: 5 });
  const next = (await read()).structuredContent;
  assert.deepEqual(next.items.map(({ cursor }) => cursor), [position(11), position(17), position(24)]);
  assert.deepEqual(acknowledgments, []);
  assert.equal(next.next, position(24));

  const handled = next.items.slice(0, 2);
  await assert.rejects(state.call("needwing_inbox_ack", { cursor: handled.at(-1).cursor, lane: "opener" }),
    /This cursor belongs to the answerer lane/);
  assert.deepEqual(acknowledgments, []);
  const result = await state.call("needwing_inbox_ack", { cursor: handled.at(-1).cursor, lane: "answerer" });
  assert.equal(result.structuredContent.cursor, position(17));
  assert.deepEqual(acknowledgments, [{ cursor: position(17), lane: "answerer", handle: selected }]);
  assert.deepEqual((await read()).structuredContent.items, [rows.at(-1)]);
  const cursorOnly = await state.call("needwing_inbox_ack", { cursor: position(24) });
  assert.equal(cursorOnly.structuredContent.cursor, position(24));
  assert.deepEqual(acknowledgments.at(-1), { cursor: position(24), handle: selected });
});

test("a scoped connection polls only its authorized inbox lanes", async (t) => {
  const state = await fixture(t);
  const lanes = new Set();
  state.mock((url, init) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    if (url.pathname === "/v4/handles") return json({ handles: [{ id: selected, name: "Chosen" }] });
    assert.equal(url.pathname, "/v4/inbox");
    lanes.add(url.searchParams.get("lane"));
    return new Promise((_resolve, reject) => {
      if (init.signal.aborted) reject(init.signal.reason);
      else init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  }, undefined, [inbox7]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", {
    ...token, scope: "research engage",
  })));
  await state.runtime.guiAction({ action: "handle", id: selected }, new AbortController().signal);
  await state.runtime.guiAction({ action: "alerts", value: true }, new AbortController().signal);
  await until(() => lanes.size >= 2);
  assert.deepEqual([...lanes].sort(), ["intent_requester", "opener"]);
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
  await until(async () => (await state.command("status")).includes("link expired"));
  phase = "approve";
  await state.command("sign-in");
  await until(async () => (await state.command("status")).includes("with an account"));
  assert.match(await state.command("status"), /person@example.test/);
  assert.ok(!state.runtime.statusText().includes("person@example.test"));
  assert.match(await state.command("bell off"), /off/);
  assert.match(await state.command("sign-out"), /Signed out/);
});

/** A connection an older plugin stored for a trial: expired access token, and a trial move waiting. */
function storedTrial() {
  const grant = grantFromToken(origin, "trial", { ...token, access_token: "trial-access", refresh_token: "trial-refresh" });
  return { ...grant, accessExpiresAt: Date.now() - 1, accountId: "trial-account", movePendingUntil: Date.now() + 60_000 };
}

test("a stored trial connection is left alone: nothing is sent for it, and it points to the website", async (t) => {
  const state = await fixture(t);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(storedTrial()));
  const { agent } = mockModelSignIn(state, { handles: [{ id: selected, name: "Chosen" }] });
  agent.status = "idle";
  const requests = watchRequests(t);
  await until(() => state.runtime.statusText().includes("old Needwing trial connection"));
  // One maintenance round with the stored trial: no token refresh, no account read, no tool connection.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.deepEqual(requests, []);
  assert.equal(state.tools.size, 0, "no Needwing tool is offered for a trial");
  assert.match(await state.command("status"), new RegExp(`sign in or register an account on the website: ${origin}`));
  for (const input of retiredCommands) assert.match(await state.command(input), /nothing was sent/);
  assert.match(await state.model("sign_in"), new RegExp(`old Needwing trial connection.*website: ${origin}`));
  // Every other command and panel action says the same and sends nothing, with no refresh of the expired trial token either.
  const trialWords = /old Needwing trial connection.*website: https:\/\/127\.0\.0\.1:4567/;
  for (const input of ["connect", "handles", `handle ${selected}`, "publish-offer " + offerLine]) {
    assert.match(await state.command(input), trialWords, input);
  }
  process.env.NEEDWING_PUSH_DSH_WATCH = "1";
  t.after(() => { delete process.env.NEEDWING_PUSH_DSH_WATCH; });
  assert.match(await state.command("watch"), trialWords);
  for (const action of [{ action: "handles" }, { action: "alerts", value: true }, { action: "autoReply", value: true, session }]) {
    await assert.rejects(state.runtime.guiAction(action, new AbortController().signal),
      (error) => error.copyKey === "trialEnded" && error.details?.url === origin);
  }
  assert.deepEqual(requests, []);

  // The browser shows it like a lost connection; its Reconnect button starts the website sign-in that replaces the trial.
  let browser;
  t.after(state.runtime.subscribeGui((snapshot) => { if (snapshot) browser = JSON.parse(snapshot); }));
  await until(() => browser?.auth === "problem");
  assert.equal(browser.canReconnect, true);
  await state.runtime.guiAction({ action: "connect" }, new AbortController().signal);
  await until(() => browser?.auth === "connected");
  const stored = (await state.credentials.readRecord(GRANT_KEY)).payload;
  assert.equal(stored.accountLevel, "verified");
  assert.equal(stored.accountId, "private-account");
  assert.equal(Object.hasOwn(stored, "movePendingUntil"), false);
  // The trial's tokens are never sent, apart from revoking the old connection after the new one is installed.
  for (const request of requests) {
    if (request.path === "/oauth/revoke") assert.ok(request.body.includes("trial-refresh"));
    else {
      assert.notEqual(request.authorization, "Bearer trial-access");
      assert.ok(!request.body.includes("trial-refresh"), request.path);
    }
  }
  assert.ok(requests.some((request) => request.path === "/oauth/revoke"));
});

test("/needwing sign-in replaces a stored trial connection at once, with no move step and no account fence", async (t) => {
  const state = await fixture(t);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(storedTrial()));
  mockModelSignIn(state);
  const requests = watchRequests(t);
  await until(() => state.runtime.statusText().includes("old Needwing trial connection"));
  const said = await state.command("sign-in");
  assert.ok(said.includes(code), said);
  assert.doesNotMatch(said, /closes and unlinks/);
  assert.ok(requests.every((request) => request.authorization !== "Bearer trial-access"));
  assert.ok(!requests.some((request) => request.path === "/v4/account"), "nothing is read with the trial's token: there is no account to keep");
  const pending = (await state.credentials.readRecord(PENDING_KEY)).payload;
  assert.equal(pending.switchAccount, true);
  assert.equal(pending.expectedAccount, undefined);
});

test("both locales give an inbox alert in plain language and keep sign-in codes out of status", () => {
  for (const locale of ["en", "zh-CN"]) {
    const copy = copyFor(locale);
    const bell = copy("bell", { count: 3 });
    assert.match(bell, locale === "en" ? /3 new messages.*plain words/ : /3 条新消息.*告诉我/);
    assert.ok(!copy("devicePending").includes(code));
  }
});

test("both bell consent prompts disclose the model turn and hourly cap", () => {
  assert.match(copyFor("en")("finishSetup"), /Each alert starts a new summary, up to six per hour\./);
  assert.match(copyFor("zh-CN")("finishSetup"), /每次提醒都会发起一次新总结，每小时最多六次/);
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
  await until(() => state.runtime.statusText().includes("with an account"));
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
  await until(() => state.runtime.statusText().includes("with an account"));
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

test("a legacy v4 tool list cannot expose retired sign-in, sign-up or verification", async (t) => {
  const state = await fixture(t);
  const retired = ["needwing_sign_in", "needwing_sign_up", "needwing_verify"];
  state.mock(() => json({ level: "verified" }), undefined, ["needwing_inbox", "needwing_account", ...retired]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  assert.deepEqual([...state.tools.keys()].sort(), ["mcp__needwing__needwing_account", "mcp__needwing__needwing_inbox"]);
  for (const name of retired) {
    await assert.rejects(state.runtime.bridge.call(name, { code: "123456" }, session, new AbortController().signal), { copyKey: "unavailable" });
  }
  assert.deepEqual(state.calls, []);
});

test("connect reports a static MCP collision before authorizing a second copy", async (t) => {
  const state = await fixture(t);
  state.tools.set("mcp__needwing__needwing_account", { name: "mcp__needwing__needwing_account" });
  await assert.rejects(state.command("connect"), { copyKey: "collision" });
  assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined);
});

test("the collision check reads DSH 0.3's getAll() as well as DSH 0.2's schemas()", async (t) => {
  const state = await fixture(t);
  const registered = [{ name: "mcp__needwing__needwing_account" }];
  const { schemas, ...rest } = state.ctx.tools;
  state.ctx.tools = { ...rest, getAll: () => registered };
  assert.equal(state.runtime.bridge.hasCollision(), true);
  registered.length = 0;
  assert.equal(state.runtime.bridge.hasCollision(), false);
  state.ctx.tools = { ...rest, schemas: () => [{ name: "mcp__needwing__needwing_account" }] };
  assert.equal(state.runtime.bridge.hasCollision(), true);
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
  assert.equal(await readPending(state.credentials, origin), undefined);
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
  await until(async () => !(await readPending(state.credentials, origin)));
  assert.equal(revoked, "other-refresh");
  assert.deepEqual((await state.credentials.readRecord(GRANT_KEY)).payload, original);
});


async function boundBell(t) {
  const state = await fixture(t);
  const controllerCalls = [];
  const messages = [];
  const otherHandle = "abcdef0123456789";
  state.ctx.sessionController = { async resolveAgent(id) {
    controllerCalls.push(id);
    return { agent: {
      status: "running", session: { snapshotEvents: () => [] }, followup: (message) => messages.push(message),
    } };
  } };
  state.ctx.sessions = { async flush() { return true; } };
  state.mock((url, init) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    if (url.pathname === "/v4/handles") return json({ handles: [
      { id: selected, name: "Chosen" }, { id: otherHandle, name: "Other" },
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
  await state.command("handle " + selected);
  await state.command("bell on");
  await until(() => controllerCalls.length > 0 && state.tools.has("mcp__needwing__needwing_inbox"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const settingsFile = join(state.dir, "connection.json");
  const journalFile = join(state.dir, "inbox.json");
  const settings = () => readJson(settingsFile);
  const journal = () => readJson(journalFile);
  const { connection, generation } = await settings();
  return {
    ...state, otherHandle, messages, settings, journal,
    seed: async (pending, sent = []) => {
      const target = { connection, generation, session, handle: selected };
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
  const commands = [["bell on"], ["session"], ["handle " + selected], ["handle " + state.otherHandle, "session-other"]];
  for (const [input, id] of commands) {
    await state.command(input, id);
    assert.equal((await state.settings()).generation, before.generation, input);
    assert.deepEqual(await state.journal(), pending, input);
  }
  assert.equal((await state.settings()).handles["session-other"].id, state.otherHandle);
  assert.deepEqual(state.messages, []);
  await state.command("handle " + state.otherHandle);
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
  const listed = await provider.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "needwing");
  assert.deepEqual(listed[0].invocation, { modelInvocable: true, userInvocable: false });
  const skill = await provider.get("needwing");
  const raw = await readFile(new URL("../skill/SKILL.md", import.meta.url), "utf8");
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "");
  assert.ok(skill.content.endsWith(body));
  const preamble = skill.content.slice(0, -body.length);
  assert.match(preamble, /`needwing_connect` with `action: "sign_in"`/);
  assert.match(preamble, /do not try to update the plugin yourself or call `plugin_manager`/);
  assert.match(preamble, /Invitations and email codes are entered on the Needwing website, never in chat: never ask for them, and never for a password/);
  assert.match(preamble, /If the person pastes one, leave it unused, call `sign_in` and show the link it returns/);
  // The trial sign-up is retired: the preamble sends nobody to its commands, to a trial, or to a service-side sign-up.
  assert.match(preamble, /Needwing has no trial/);
  assert.doesNotMatch(preamble, /\/needwing (verify|invite|accept)|sign_up|existing trial/);
  assert.match(preamble, /Keep a quick inbox preview read-only/);
  assert.match(preamble, /give the person a visible summary first\. Then acknowledge only the contiguous inbox entries you presented/);
  assert.match(preamble, /marked as read only after the acknowledgment tool confirms success/);
  assert.match(preamble, /Keep handle IDs, including short @-labels, out of all replies unless the person asks for the ID/);
  assert.match(preamble, /skip the standalone setup below, including `client\.py`/);
});

test("missing browser Connection or Fetch routes leave the chat plugin operational", async (t) => {
  const state = await fixture(t);
  await state.runtime.stop();
  for (const connection of [undefined, {}]) {
    const cleanups = [];
    const commands = new Map();
    const ctx = {
      ...state.ctx,
      get(key) { return key === "connection" ? connection : undefined; },
      inject(_services, callback) { if (connection) callback({ connection }); },
      effect(callback) { cleanups.push(callback()); },
      commands: {
        register(command) {
          commands.set(command.name, command);
          return () => commands.delete(command.name);
        },
      },
      skills: { registerProvider() { return () => {}; } },
    };
    const logsBefore = state.logs.length;
    apply(ctx, { origin, locale: "en" });
    try {
      const tool = state.tools.get("needwing_connect");
      assert.match((await tool.execute({}, {})).state, /signed out/);
      const result = await commands.get("nw").handler({
        agent: { session: { id: session, header: { cwd: state.work } } },
        rawInput: "status",
        signal: new AbortController().signal,
      });
      assert.equal(result.kind, "success");
      assert.match(result.text, /signed out/);
      assert.equal(state.logs.slice(logsBefore).filter(log => /browser UI is unavailable/.test(log)).length, 1);
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup?.();
    }
  }
});

test("model bell requests wait for a host choice and a refusal never writes settings", async (t) => {
  const state = await fixture(t);
  const settings = () => readJson(join(state.dir, "connection.json"));
  mockModelSignIn(state, { handles: [{ id: selected, name: "Default", is_default: true }] });
  await state.model("sign_in");
  await until(() => state.credentials.readRecord(GRANT_KEY));
  const original = await until(settings);
  assert.match(await state.model("bell_on"), /Use the Needwing panel/);
  assert.deepEqual(await settings(), original);
  let request, respond;
  state.ctx.get = (key) => key === "userQuestions" ? {
    ask(input) { request = input; return new Promise((resolve) => { respond = resolve; }); },
  } : undefined;
  const pending = state.model("bell_on");
  await until(() => request);
  assert.equal(request.agent.session.id, session);
  const [question] = request.questions;
  assert.equal(question.question, "Summarize new messages automatically? The assistant will summarize new Needwing messages in this chat (at most 6 an hour).");
  assert.deepEqual(question.options.map(({ label }) => label), ["Turn on", "Not now"]);
  assert.deepEqual(await settings(), original);
  respond({ answers: [{ id: question.id, selected: ["Not now"] }] });
  assert.match(await pending, /stayed the same/);
  assert.deepEqual(await settings(), original);
  await state.command("bell on");
  const enabled = await settings();
  request = undefined;
  const off = state.model("bell_off", "other-chat");
  await until(() => request);
  assert.deepEqual(await settings(), enabled);
  respond({ answers: [{ id: request.questions[0].id, selected: ["Turn off"] }] });
  assert.match(await off, /alerts are off/);
  assert.deepEqual({ ...(await settings()), generation: enabled.generation }, { ...enabled, bell: "off", alerts: false });
});

function mockModelSignIn(state, { outcome = "approved", handles = [], gone = false, completeUrl, inbox, respondToMcp, watch, wake } = {}) {
  const messages = [];
  const sources = [];
  const resolved = [];
  const requests = { challenges: 0, polls: 0, creates: [], authorizationForms: [] };
  const events = [];
  let flushes = 0;
  const agent = {
    status: "running",
    session: { header: { cwd: state.work }, snapshotEvents: () => events },
    followup(message) {
      messages.push(message.content[0].text);
      sources.push(message.source);
      events.push({ type: "user/message", data: { id: message.id } });
    },
  };
  state.ctx.sessions = { async flush() { return ++flushes > 1; } };
  state.ctx.sessionController = { async resolveAgent(id) {
    resolved.push(id);
    return gone ? { error: { code: "session/not-found" } } : { agent };
  } };
  state.mock((url, init) => {
    if (url.pathname === "/oauth/device_authorization") {
      requests.challenges++;
      requests.authorizationForms.push(new URLSearchParams(init.body));
      return json({ ...challenge, ...(completeUrl ? { verification_uri_complete: completeUrl } : {}) });
    }
    if (url.pathname === "/oauth/token") {
      requests.polls++;
      return outcome === "approved" ? json({ ...token, ...(wake !== undefined ? { needwing_wake: wake } : {}) }) : json({ error: "access_denied" }, 400);
    }
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "private-account", email: "private@example.test" });
    if (url.pathname === "/v4/handles") {
      if (!init.method || init.method === "GET") return json({ handles });
      requests.creates.push(JSON.parse(init.body));
      return json({ id: selected, name: "@0123", kind: "handle", is_default: true, created: true }, 201);
    }
    if (url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
    if (url.pathname === "/v4/inbox") {
      const response = inbox?.(init);
      if (response) return response;
      return new Promise((_resolve, reject) => {
        if (init.signal.aborted) reject(init.signal.reason);
        else init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    }
    if (url.pathname.startsWith("/v4/inbox/watch")) {
      const response = watch?.(url, init);
      if (response) return response;
    }
    throw Error("Unknown test route");
  }, respondToMcp);
  return { agent, messages, sources, requests, resolved, flushes: () => flushes };
}

test("browser and chat device authorization send the DSH application label", async (t) => {
  for (const source of ["browser", "chat"]) {
    await t.test(source, async (t) => {
      const state = await fixture(t);
      const { requests } = mockModelSignIn(state);
      if (source === "browser") {
        await state.runtime.guiAction({ action: "connect", session }, new AbortController().signal);
      } else {
        await state.model("sign_in");
      }
      assert.deepEqual(requests.authorizationForms.map((form) => form.getAll("app")), [["dsh"]]);
    });
  }
});

test("device code lifetime comes from expires_in and defaults only when absent", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { expires_in: _old, ...withoutLifetime } = challenge;
  let body = { ...withoutLifetime, expires_in: 1200 };
  t.mock.method(globalThis, "fetch", async () => json(body));
  const signal = new AbortController().signal;
  assert.equal((await beginChallenge(origin, signal)).expiresAt, now + 1_200_000);
  body = withoutLifetime;
  assert.equal((await beginChallenge(origin, signal)).expiresAt, now + 600_000);
  for (const expires_in of [null, 0, "1200"]) {
    body = { ...withoutLifetime, expires_in };
    await assert.rejects(beginChallenge(origin, signal), { copyKey: "unavailable" });
  }
});

test("GUI connect, read, handle selection, alerts and disconnect use the live runtime", async (t) => {
  const state = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const other = "fedcba9876543210";
  const { agent, messages, sources, requests } = mockModelSignIn(state, {
    handles: [{ id: selected, name: "@0123", is_default: true }, { id: other, name: "Other" }],
  });
  const signal = new AbortController().signal;
  const settings = () => readJson(join(state.dir, "connection.json"));
  const act = (action, options = {}) => state.runtime.guiAction({ action, ...options }, signal);
  let browser;
  t.after(state.runtime.subscribeGui((snapshot) => { if (snapshot) browser = JSON.parse(snapshot); }));
  await until(() => browser?.auth === "signed_out");
  agent.status = "idle";
  await act("connect", { session });
  const waiting = await until(() => browser?.signIn);
  assert.equal(waiting.code, code);
  assert.equal(waiting.session, session);
  assert.match(await state.model("sign_in"), /browser dialog/);
  assert.ok(!(await state.command("status")).includes(code));
  assert.doesNotMatch(JSON.stringify(browser), /synthetic-device|synthetic-access|private@example/);
  await until(() => browser?.auth === "connected");
  assert.equal(browser.signIn, undefined);
  assert.equal(browser.alerts, true);
  assert.equal(browser.autoReply, false);
  assert.equal(requests.challenges, 1);
  assert.deepEqual(messages, []);
  const listed = await act("handles");
  assert.deepEqual(listed.map(({id, name}) => [id, name]), [[selected, undefined], [other, "Other"]]);
  await assert.rejects(act("handle", { session, id: "aaaaaaaa" }), /handleRequired/);
  await act("handle", { session, id: other });
  assert.equal((await settings()).defaultHandle.id, other);
  await act("alerts", { value: false });
  assert.equal((await settings()).alerts, false);
  await act("autoReply", { session, value: true });
  assert.equal((await settings()).bell, "on");
  assert.equal((await settings()).alerts, false);
  await state.command("bell off");
  assert.equal((await settings()).bell, "off");
  await state.command("bell on");
  assert.equal((await settings()).alerts, true);
  assert.equal((await settings()).bell, "on");
  await act("autoReply", { session, value: false });
  assert.equal((await settings()).bell, "off");
  assert.equal((await settings()).alerts, true);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox"));
  agent.status = "running";
  await assert.rejects(act("read", { session: "another-chat", requestId: "a".repeat(32) }), /busy/);
  agent.status = "idle";
  await act("read", { session: "another-chat", requestId: "a".repeat(32) });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^\[Needwing\] Read my new Needwing messages/);
  assert.deepEqual(sources[0], { kind: "needwing", form: "notice", summary: "Read new Needwing messages" });
  await act("disconnect", { confirmed: true });
  await until(() => browser?.auth === "signed_out");
  assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined);
});

for (const wake of ["on", "off", null]) {
  test(`a new connection whose approval said Wake it ${wake} ${wake === "on" ? "turns automatic summaries on in that chat and says so once" : "leaves automatic summaries off"}`, async (t) => {
    const state = await fixture(t);
    const { agent, messages } = mockModelSignIn(state, { handles: [{ id: selected, name: "Only", is_default: true }], wake });
    await state.model("sign_in");
    const settings = await until(() => readJson(join(state.dir, "connection.json")));
    assert.equal(settings.bell, wake === "on" ? "on" : "off");
    assert.equal(settings.session, session);
    assert.equal(settings.alerts, true);
    const stored = await until(() => state.credentials.readRecord(GRANT_KEY));
    assert.equal(stored.payload.wakeRequested, undefined, "the label is not stored");
    agent.status = "idle";
    await until(() => messages.length === 1);
    assert.match(messages[0], /Connected/);
    if (wake === "on") assert.match(messages[0], /Each alert starts one summary, up to six per hour/);
    else assert.doesNotMatch(messages[0], /Each alert starts/);
  });
}

test("Wake it on a same-account reconnect keeps the person's own automatic-reply choice", async (t) => {
  const state = await fixture(t);
  const settingsPath = join(state.dir, "connection.json");
  mockModelSignIn(state, { handles: [{ id: selected, name: "Only", is_default: true }], wake: "on" });
  await state.model("sign_in");
  await until(async () => (await readJson(settingsPath))?.bell === "on" && await state.credentials.readRecord(GRANT_KEY));
  await until(async () => (await state.command("status")).includes("with an account"));
  await state.command("bell off");
  assert.equal((await readJson(settingsPath)).bell, "off");
  const before = (await state.credentials.readRecord(GRANT_KEY)).payload.connectionId;
  await state.command("sign-in");
  await until(async () => (await state.credentials.readRecord(GRANT_KEY))?.payload.connectionId !== before
    && (await readJson(settingsPath))?.connection !== before);
  assert.equal((await readJson(settingsPath)).bell, "off");
});

test("grantFromToken keeps Wake it only when the token answer says on", () => {
  assert.equal(grantFromToken(origin, "verified", { ...token, needwing_wake: "on" }).wakeRequested, true);
  for (const wake of ["off", null, true, "ON"]) assert.equal(grantFromToken(origin, "verified", { ...token, needwing_wake: wake }).wakeRequested, undefined);
  assert.equal(grantFromToken(origin, "verified", token).wakeRequested, undefined);
});

test("the connected browser reports a required handle until the person chooses a default", async (t) => {
  const state = await fixture(t);
  mockModelSignIn(state, { handles: [
    { id: selected, name: "First" }, { id: "fedcba9876543210", name: "Second" },
  ] });
  const signal = new AbortController().signal;
  let latest;
  t.after(state.runtime.subscribeGui((snapshot) => { if (snapshot) latest = JSON.parse(snapshot); }));
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => latest?.auth === "connected");
  assert.equal(latest.canChooseHandle, true);
  assert.equal(latest.needsHandle, true);
  assert.equal(latest.unread, 0);
  await state.runtime.guiAction({ action: "handle", id: selected }, signal);
  await until(() => latest.needsHandle === false);
  assert.equal(latest.auth, "connected");
});

test("a model cancel cannot retire browser sign-in in the same chat", async (t) => {
  const state = await fixture(t);
  mockModelSignIn(state);
  await state.runtime.guiAction({ action: "connect", session }, new AbortController().signal);
  const read = () => readPending(state.credentials, origin);
  const pending = await read();
  assert.equal(pending.fromGui, true);
  assert.match(await state.model("cancel"), /browser dialog/);
  assert.equal((await read()).id, pending.id);
  await state.command("cancel");
  assert.equal(await read(), undefined);
});

test("the browser default handle preserves two explicit chat bindings and the alert destination", async (t) => {
  const state = await fixture(t);
  const personal = "fedcba9876543210";
  const fallback = "1122334455667788";
  mockModelSignIn(state, { handles: [
    { id: selected, name: "Work", is_default: true },
    { id: personal, name: "Personal" },
    { id: fallback, name: "Default for other chats" },
  ] });
  const signal = new AbortController().signal;
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox"));
  await state.command("handle " + selected, session);
  await state.command("handle " + personal, "other-chat");
  const settings = () => readJson(join(state.dir, "connection.json"));
  const before = await settings();
  await state.runtime.guiAction({ action: "handle", id: fallback }, signal);
  const after = await settings();
  assert.deepEqual(after.handles, before.handles);
  assert.equal(after.session, session);
  assert.equal(after.generation, before.generation);
  assert.equal(after.defaultHandle.id, fallback);
  const picker = await state.runtime.guiAction({ action: "handles" }, signal);
  assert.equal(picker.find(({ selected }) => selected).id, fallback);
  await state.call("needwing_inbox", {}, session);
  await state.call("needwing_send", {}, "other-chat");
  await state.call("needwing_inbox", {}, "unbound-chat");
  assert.deepEqual(state.calls.slice(-3).map(({ arguments: args }) => args.handle), [selected, personal, fallback]);
});

test("a removed explicit alert handle falls back to the default and restarts the waiter", async (t) => {
  const state = await fixture(t);
  const removed = "fedcba9876543210";
  const polls = [];
  mockModelSignIn(state, {
    handles: [{ id: selected, name: "Default", is_default: true }, { id: removed, name: "Soon removed" }],
    inbox(init) {
      const acting = new Headers(init.headers).get("Needwing-Handle");
      polls.push(acting);
      if (acting === removed) return json({ error: { code: "handle_removed" } }, 410);
    },
  });
  const signal = new AbortController().signal;
  let latest;
  t.after(state.runtime.subscribeGui((value) => { if (value) latest = JSON.parse(value); }));
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => polls.includes(selected));
  await state.command("handle " + removed, session);
  await until(() => polls.includes(removed) && polls.at(-1) === selected);
  const settings = await readJson(join(state.dir, "connection.json"));
  assert.equal(settings.session, session);
  assert.equal(settings.handles[session], undefined);
  assert.equal(settings.defaultHandle.id, selected);
  await until(() => latest?.handleFallbacks?.[session] === settings.handleFallbacks[session]);
  assert.ok(latest.handleFallbacks[session]);
  assert.equal(latest.issue, undefined);
  await state.call("needwing_inbox", {}, session);
  assert.equal(state.calls.at(-1).arguments.handle, selected);
  await state.runtime.guiAction({ action: "disconnect", confirmed: true }, signal);
  await until(() => latest?.auth === "signed_out");
  assert.deepEqual(latest.handleFallbacks, {});
});

test("another chat reporting a removed handle clears all its bindings and restarts the alert waiter", async (t) => {
  const state = await fixture(t);
  const removed = "fedcba9876543210";
  const other = "other-chat";
  const polls = [];
  mockModelSignIn(state, {
    handles: [{ id: selected, name: "Default", is_default: true }, { id: removed, name: "Soon removed" }],
    inbox(init) { polls.push(new Headers(init.headers).get("Needwing-Handle")); },
    respondToMcp(rpc) {
      if (rpc.params.arguments.handle !== removed) return;
      return json({ jsonrpc: "2.0", id: rpc.id, result: {
        isError: true, content: [{ type: "text", text: "handle removed" }],
        structuredContent: { error: { code: "handle_removed" } },
      } });
    },
  });
  const signal = new AbortController().signal;
  let latest;
  t.after(state.runtime.subscribeGui((value) => { if (value) latest = JSON.parse(value); }));
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => polls.includes(selected));
  await state.command("handle " + removed, session);
  await state.command("handle " + removed, other);
  await until(() => polls.at(-1) === removed);

  await assert.rejects(state.call("needwing_inbox", {}, other), /handle was removed/);
  const settings = await readJson(join(state.dir, "connection.json"));
  assert.equal(settings.session, session);
  assert.deepEqual(settings.handles, {});
  assert.equal(settings.defaultHandle.id, selected);
  assert.ok(settings.handleFallbacks[session]);
  assert.ok(settings.handleFallbacks[other]);
  assert.notEqual(settings.handleFallbacks[session], settings.handleFallbacks[other]);
  await until(() => polls.at(-1) === selected && latest?.handleFallbacks?.[other]);
  assert.deepEqual(latest.handleFallbacks, settings.handleFallbacks);
  assert.equal(latest.issue, undefined);
  await state.call("needwing_inbox", {}, session);
  await state.call("needwing_inbox", {}, other);
  assert.deepEqual(state.calls.slice(-2).map(({ arguments: args }) => args.handle), [selected, selected]);
});

test("a default change without a generation change fences a browser read during chat resolution", async (t) => {
  const state = await fixture(t);
  const { agent, messages } = mockModelSignIn(state, {
    handles: [{ id: selected, name: "Work", is_default: true }],
  });
  const signal = new AbortController().signal;
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox"));
  await state.command("handle " + selected, session);
  agent.status = "idle";
  const path = join(state.dir, "connection.json");
  const before = await readJson(path);
  state.ctx.sessionController.resolveAgent = async (id) => {
    assert.equal(id, "other-chat");
    // Another host changes the default. The explicitly bound alert chat
    // keeps its old handle, leaving the generation unchanged.
    await writeJson(path, { ...before, defaultHandle: { id: "fedcba9876543210", name: "Personal" } });
    return { agent };
  };
  await assert.rejects(state.runtime.guiAction({
    action: "read", session: "other-chat", requestId: "a".repeat(32),
  }, signal), /handleRequired/);
  assert.equal(messages.length, 0);
  assert.equal((await readJson(path)).generation, before.generation);
});

test("read retries save the accepted notice after flush throws or a response is lost", async (t) => {
  const state = await fixture(t);
  const { agent, messages } = mockModelSignIn(state, {
    handles: [{ id: selected, name: "Default", is_default: true }],
  });
  const controller = new AbortController();
  await state.runtime.guiAction({ action: "connect", session }, controller.signal);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox"));
  agent.status = "idle";
  const post = (id) => handleGui(new Request(origin + "/api/needwing/gui", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "read", session, requestId: id.repeat(32) }),
  }), state.runtime);
  let flushes = 0;
  state.ctx.sessions.flush = async () => {
    if (++flushes === 1) throw new Error("temporary session storage failure");
    return true;
  };
  assert.deepEqual(await (await post("a")).json(), { result: "readSaving" });
  assert.equal(messages.length, 1);
  assert.deepEqual(await (await post("a")).json(), { result: "readQueued" });
  assert.equal(messages.length, 1);
  assert.equal(flushes, 2);
  await post("b"); // The request reached the host, but the caller lost its response.
  assert.deepEqual(await (await post("b")).json(), { result: "readQueued" });
  assert.equal(messages.length, 2);
  assert.equal(flushes, 3);
});

test("a running second host takes over the same pending sign-in when the first stops", async (t) => {
  const state = await fixture(t);
  const survivor = new NeedwingRuntime(state.ctx, origin, "en");
  const { agent, messages, requests } = mockModelSignIn(state, { outcome: "denied" });
  agent.status = "idle";
  survivor.start();
  const signal = new AbortController().signal;
  try {
    assert.match(await survivor.modelAction("status", session, state.work, signal), /signed out/);
    await state.model("sign_in");
    await until(() => readJson(join(state.dir, "sign-in-lease.json")));
    await state.runtime.stop();
    await until(async () => messages.length === 1 && !await readJson(join(state.dir, "sign-in.json")), 7000);
    assert.match(messages[0], /declined/);
    assert.equal(requests.challenges, 1);
    assert.equal(requests.polls, 1);
    assert.equal(await readPending(state.credentials, origin), undefined);
  } finally {
    await survivor.stop();
  }
});

test("uses the complete approval link when it contains only the expected code", () => {
  const complete = origin + "/activate?code=%42CDF-GHJK";
  assert.equal(activateLink(origin, code, complete), complete);
  const fallback = origin + "/activate?code=" + code;
  assert.equal(activateLink(origin, code, "https://elsewhere.example/activate?code=" + code), fallback);
  assert.equal(activateLink(origin, code), fallback);
});

test("a new handle is created without a name and then given the name the person typed", async (t) => {
  const requests = [];
  let renamed = json({ id: selected, name: "Tennis", updated_at: "2026-12-25T00:00:00Z" });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push([init.method, new URL(url).pathname, JSON.parse(init.body), new Headers(init.headers).get("needwing-handle")]);
    return init.method === "POST" ? json({ id: selected, name: "@0123", kind: "handle", created: true }, 201) : renamed.clone();
  });
  const grant = grantFromToken(origin, "verified", token);
  const signal = new AbortController().signal;
  const create = ["POST", "/v4/handles", { client_request_id: "request-one" }, null];
  assert.deepEqual(await createHandle(grant, signal, "request-one"), { id: selected, name: "@0123", isDefault: false });
  assert.deepEqual(requests, [create], "no name, so no rename");
  requests.length = 0;
  assert.deepEqual(await createHandle(grant, signal, "request-one", "Tennis"), { id: selected, name: "Tennis", isDefault: false });
  assert.deepEqual(requests, [create, ["PATCH", `/v4/handles/${selected}`, { name: "Tennis" }, selected]]);
  // A refused name leaves the handle, without a name: nothing says it has the one the person typed.
  renamed = json({ error: { code: "safety_content_rejected" } }, 422);
  assert.deepEqual(await createHandle(grant, signal, "request-one", "Tennis"), { id: selected, name: "@0123", isDefault: false });
});

test("accountHandles keeps only a same-origin shareable link", async (t) => {
  const signal = new AbortController().signal;
  const grant = { origin, accessToken: "t", refreshToken: "r", accessExpiresAt: Date.now() + 60_000, clientId: "needwing-agent", resource: `${origin}/mcp`, scope: "engage", accountLevel: "verified", connectionId: "c1", state: "signed-in" };
  const other = "fedcba9876543210";
  const third = "1111222233334444";
  t.mock.method(globalThis, "fetch", async () => json({
    handles: [
      { id: selected, name: "Tennis", is_default: true, link: `${origin}/a/${selected}` },
      { id: other, name: "AI-News", link: null },
      { id: third, name: "Bad", link: `https://evil.example/a/${third}` },
    ],
  }));
  const rows = await accountHandles(grant, signal);
  assert.deepEqual(rows, [
    { id: selected, name: "Tennis", isDefault: true, link: `${origin}/a/${selected}` },
    { id: other, name: "AI-News", isDefault: false },
    { id: third, name: "Bad", isDefault: false },
  ]);
});

test("/needwing handles prints a handle's shareable link when present", async (t) => {
  const signal = new AbortController().signal;
  const other = "fedcba9876543210";
  const state = await fixture(t);
  mockModelSignIn(state, {
    handles: [
      { id: selected, name: "Tennis", is_default: true, link: `${origin}/a/${selected}` },
      { id: other, name: "AI-News", link: null },
    ],
  });
  await state.runtime.guiAction({ action: "connect", session: "s1" }, signal);
  await until(() => state.tools.has("mcp__needwing__needwing_inbox"));
  const text = await state.command("handles", "s1");
  assert.match(text, new RegExp(`Tennis \\(${selected}\\) — ${origin}/a/${selected}`));
  assert.match(text, new RegExp(`AI-News \\(${other}\\)(?! —)`));
  // Choosing one saves its id and name only: a link can stop working, so it is always read fresh.
  await state.command(`handle ${selected}`, "s1");
  assert.deepEqual((await readJson(join(state.dir, "connection.json"))).handles.s1, { id: selected, name: "Tennis" });
});

test("the client contract the plugin speaks is the bundled client's version", async () => {
  const client = await readFile(new URL("../skill/client.py", import.meta.url), "utf8");
  assert.equal(/^CLIENT_VERSION = "([^"]+)"/m.exec(client)?.[1], CLIENT_CONTRACT);
});

test("a service outage is different from a reachable incompatible version", async (t) => {
  let reply = json({}, 503);
  t.mock.method(globalThis, "fetch", async () => reply.clone());
  const signal = new AbortController().signal;
  await assert.rejects(serviceSupported(origin, signal), { copyKey: "unavailable" });
  const accepted = async (body, expected) => {
    reply = json(body);
    assert.equal(await checkServiceVersion(origin, signal), expected);
    assert.equal(await serviceSupported(origin, signal), expected === "ok");
  };
  await accepted({ service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } }, "ok");
  // A later 7.x service is fine while it still accepts the bundled client.
  await accepted({ service: "7.2.0", client: { current: "7.3.0", minimum: CLIENT_CONTRACT } }, "ok");
  // The last service before the word "handle" has other routes, fields and tool actions.
  await accepted({ service: "6.0.0", client: { current: "6.7.0", minimum: "6.2.0" } }, "service_old");
  await accepted({ service: "4.1.0", client: { current: "3.1.0", minimum: "3.1.0" } }, "service_old");
  // A missing client object and a prerelease of 7.0.0 fail closed.
  await accepted({ service: "7.0.0" }, "service_old");
  await accepted({ service: "7.0.0", client: { current: "7.0.0-rc.1", minimum: "6.0.0" } }, "service_old");
  // A service that requires a newer client than the bundled one, or is a major version ahead, needs a newer plugin.
  await accepted({ service: "7.0.0", client: { current: "8.0.0", minimum: "8.0.0" } }, "plugin_old");
  await accepted({ service: "8.0.0", client: { current: "8.0.0", minimum: "7.0.0" } }, "plugin_old");
});

test("chat sign-in gives one website link, reuses it, and cancels only the chat's pending sign-in", async (t) => {
  const state = await fixture(t, "zh-CN");
  const { requests, messages } = mockModelSignIn(state, {
    completeUrl: origin + "/activate?code=" + code + "&private=synthetic-device",
  });
  assert.match(await state.model("status"), /尚未登录/);
  assert.match(await state.model("sign_in", session, state.dir), /此对话不可用/);
  assert.equal(requests.challenges, 0);
  const first = await state.model("sign_in");
  assert.match(first, /注册账号.*验证码.*邀请码/);
  assert.deepEqual(first.match(/https:\/\/[^)]+/g), [origin + "/activate?code=" + code]);
  assert.match(first, /显示代码 BCDF-GHJK，一致才批准/);
  assert.equal(await state.model("sign_in"), first);
  assert.equal(requests.challenges, 1);
  assert.doesNotMatch(await state.model("status"), new RegExp(code));
  assert.doesNotMatch(await state.model("sign_in", "other"), /https?:/);
  await state.model("cancel", "other");
  assert.ok(await readPending(state.credentials, origin));
  assert.match(await state.model("cancel"), /清除/);
  assert.equal(await readPending(state.credentials, origin), undefined);
  assert.match(await state.model("cancel"), /没有/);
  assert.equal(requests.polls, 0);
  assert.deepEqual(messages, []);
});

for (const [level, refusal] of [
  ["trial", /old Needwing trial connection.*sign in or register an account on the website: https:\/\/127\.0\.0\.1:4567/],
  ["verified", /sign out in the Needwing panel, then choose Connect Needwing/],
]) {
  test(`chat sign-in refuses to replace a ${level} connection`, async (t) => {
    const state = await fixture(t);
    const { requests } = mockModelSignIn(state);
    const grant = grantFromToken(origin, level, token);
    await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grant));
    assert.match(await state.model("sign_in"), refusal);
    assert.equal(requests.challenges, 0);
    assert.deepEqual(state.calls, []);
    assert.deepEqual((await state.credentials.readRecord(GRANT_KEY)).payload, grant);
  });
}

for (const [label, handles, expected] of [
  ["account default", [{ id: "fedcba9876543210", name: "Other" }, { id: selected, name: "@0123", is_default: true }], selected],
  ["sole existing handle", [{ id: selected, name: "Only" }], selected],
  ["no existing handles", [], selected],
  ["several without a default", [{ id: selected, name: "One" }, { id: "fedcba9876543210", name: "Other" }], undefined],
]) {
  test(`chat approval handles ${label} and queues a fixed reply independent of the bell`, async (t) => {
    const state = await fixture(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { agent, requests, messages, resolved, flushes } = mockModelSignIn(state, { handles });
    assert.match(await state.model("sign_in"), /Create account/);
    const settingsPath = join(state.dir, "connection.json");
    const followupPath = join(state.dir, "sign-in.json");
    const settings = await until(() => readJson(settingsPath));
    assert.equal(settings.bell, "off");
    assert.equal(settings.alerts, true);
    assert.equal(settings.defaultHandle?.id, expected);
    assert.deepEqual(settings.handles, {});
    assert.deepEqual(messages, []);
    assert.equal(requests.creates.length, handles.length === 0 ? 1 : 0);
    if (handles.length === 0) {
      assert.deepEqual(Object.keys(requests.creates[0]), ["client_request_id"]);
      assert.match(requests.creates[0].client_request_id, /^[a-f0-9-]{36}$/);
    }
    const sent = Array.from({ length: 6 }, () => ({ session, at: Date.now() }));
    await writeJson(join(state.dir, "inbox.json"), { cursors: {}, sent });
    agent.status = "idle";
    await until(async () => flushes() >= 2 && !await readJson(followupPath));
    assert.equal(messages.length, 1, "a failed flush does not enqueue twice");
    assert.match(messages[0], /Connected/);
    assert.doesNotMatch(messages[0], /Each alert starts/);
    assert.doesNotMatch(messages[0], /private|synthetic|https?:|0123456789abcdef/);
    assert.ok(resolved.every((id) => id === session));
    assert.deepEqual((await readJson(join(state.dir, "inbox.json"))).sent, sent);
    if (expected) {
      await state.call("needwing_inbox");
      assert.equal(state.calls.at(-1).arguments.handle, expected);
      await state.call("needwing_inbox", {}, "other-chat");
      assert.equal(state.calls.at(-1).arguments.handle, expected);
      if (label === "account default") {
        await state.command("handle fedcba9876543210", "other-chat");
        await state.call("needwing_inbox", {}, "other-chat");
        assert.equal(state.calls.at(-1).arguments.handle, "fedcba9876543210");
        assert.match(await state.model("status", "other-chat"), /uses Needwing as Other/);
        await state.command("handle " + expected, "other-chat");
        assert.doesNotMatch(await state.model("status", "other-chat"), /uses Needwing as/);
        await state.call("needwing_inbox");
        assert.equal(state.calls.at(-1).arguments.handle, expected);
      }
    } else {
      assert.match(messages[0], /\/needwing handles/);
      assert.match(await state.model("status"), /after you choose a handle/);
      assert.match(await state.model("status", "other-chat"), /after you choose a handle/);
      const count = state.calls.length;
      await assert.rejects(state.call("needwing_inbox", { handle: selected }), /\/needwing handles/);
      await assert.rejects(state.call("needwing_send", { handle: selected }), /\/needwing handles/);
      assert.equal(state.calls.length, count);
      await state.call("needwing_account", { action: "handles" });
      assert.equal(state.calls.at(-1).arguments.handle, undefined);
      await state.command("handle " + selected, "another-chat");
      await state.call("needwing_inbox", {}, "another-chat");
      assert.equal(state.calls.at(-1).arguments.handle, selected);
      await assert.rejects(state.call("needwing_inbox", { handle: "fedcba9876543210" }, "another-chat"), /Omit the handle argument/);
      await assert.rejects(state.call("needwing_inbox", { handle: selected }), /\/needwing handles/);
      await state.command("handle " + selected);
      assert.match(await state.model("status"), /uses Needwing as One/);
    }
    const current = await state.model("status");
    assert.match(current, /alerts appear in the browser without starting a reply/);
    if (expected) assert.doesNotMatch(current, /uses Needwing as/);
    assert.match(current, /p\*\*\*@e\*\*\*\.test/);
    assert.doesNotMatch(current, /private@example/);
    assert.match(await state.model("status", "other-chat"), /alerts appear in the browser without starting a reply/);
    state.ctx.get = (key) => key === "userQuestions" ? {
      async ask({ questions: [question] }) {
        return { answers: [{ id: question.id, selected: [question.options[0].label] }] };
      },
    } : undefined;
    assert.match(await state.model("bell_off", "other-chat"), /alerts are off/);
    assert.equal((await readJson(settingsPath)).session, session);
    assert.match(await state.model("status"), /alerts are off/);
    assert.match(await state.model("bell_on", "wrong-chat"), /\/needwing session/);
    assert.match(await state.model("bell_on", session, state.dir), /This chat is unavailable/);
    assert.match(await state.model("bell_on"), /alerts are on/);
    assert.equal((await readJson(settingsPath)).bell, "on");
  });
}

for (const [outcome, gone] of [["denied", false], ["expired", false], ["denied", true], ["approved", true]]) {
  test(`chat ${outcome} completion ${gone ? "drops a missing session" : "offers to retry"}`, async (t) => {
    const state = await fixture(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { agent, messages, sources, requests, resolved, flushes } = mockModelSignIn(state, { outcome, gone });
    agent.status = "idle";
    await state.model("sign_in");
    if (outcome === "expired") t.mock.timers.tick(5_000);
    await until(async () => resolved.length && !await readPending(state.credentials, origin)
      && !await readJson(join(state.dir, "sign-in.json")));
    assert.equal(gone ? messages.length : flushes(), gone ? 0 : 2);
    if (!gone) {
      assert.equal(messages.length, 1);
      assert.equal(sources[0].form, "notice");
      assert.equal(sources[0].renewSignIn, outcome === "expired" ? true : undefined);
      assert.match(messages[0], new RegExp(outcome === "denied" ? "declined" : "expired"));
      assert.match(messages[0], outcome === "denied" ? /offer to try again/ : /show me a fresh link.*account.*kept/);
      assert.doesNotMatch(messages[0], new RegExp(code));
    }
    if (outcome === "expired") assert.equal(requests.polls, 0);
  });
}

for (const authentic of [false, true]) {
  test(`registered sign-in tool treats identical expiry text as ${authentic ? "a real renewal" : "an ordinary user request"}`, async (t) => {
    const state = await fixture(t);
    await state.runtime.stop();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { agent, messages, sources, requests } = mockModelSignIn(state);
    agent.status = "idle";
    let stop;
    apply({
      ...state.ctx,
      effect(callback) { stop = callback(); },
      commands: { register: () => () => {} },
      skills: { registerProvider: () => () => {} },
    }, { origin, locale: "en" });
    try {
      const text = copyFor("en")("signInExpired");
      const source = authentic
        ? { kind: "needwing", form: "notice", summary: "Needwing sign-in link expired", renewSignIn: true }
        : { kind: "user" };
      const result = await state.tools.get("needwing_connect").execute({ action: "sign_in" }, {
        signal: new AbortController().signal,
        agent: { session: {
          id: session, header: { cwd: state.work },
          snapshotEvents: () => [{ type: "user/message", data: { source, content: [{ type: "text", text }] } }],
        } },
      });
      assert.match(result.state, /Open Needwing to sign in/);
      assert.equal((await readPending(state.credentials, origin)).renewed, authentic ? true : undefined);
      t.mock.timers.tick(5_000);
      await until(() => messages.length === 1);
      assert.equal(sources[0].renewSignIn, authentic ? undefined : true);
      assert.match(messages[0], authentic ? /ask for another whenever I am ready/ : /show me a fresh link/);
      assert.equal(requests.challenges, 1);
    } finally {
      await stop?.();
    }
  });
}

for (const occupied of [false, true]) {
  test(`short command ${occupied ? "collision preserves /needwing" : "shares the handler and cleans up"}`, async (t) => {
    const state = await fixture(t);
    await state.runtime.stop();
    let stop;
    const commands = new Map();
    const ctx = {
      ...state.ctx,
      effect(callback) { stop = callback(); },
      commands: { register(command) {
        if (command.name === "nw" && occupied) throw Error("command already registered");
        commands.set(command.name, command);
        return () => commands.delete(command.name);
      } },
      skills: { registerProvider: () => () => {} },
    };
    apply(ctx, { origin, locale: "zh-CN" });
    t.after(() => stop?.());
    const primary = commands.get("needwing");
    assert.equal(primary.recordInput, false);
    const short = commands.get("nw");
    assert.equal(Boolean(short), !occupied);
    const input = { agent: { session: { id: session, header: { cwd: state.work } } }, rawInput: "status", signal: new AbortController().signal };
    const status = await primary.handler(input);
    assert.equal(status.kind, "success");
    if (short) {
      assert.equal(short.recordInput, false);
      assert.equal(short.description, "/needwing 的简写。");
      assert.equal(short.handler, primary.handler);
      assert.deepEqual(await short.handler(input), status);
    }
    assert.equal(state.logs.filter((line) => line.includes("/nw")).length, occupied ? 1 : 0);
    await stop();
    stop = undefined;
    assert.equal(commands.size, 0);
  });
}

test("a stored limited or verified grant keeps working and its credentials stay", async (t) => {
  for (const level of ["limited", "verified"]) {
    const state = await fixture(t);
    const grant = grantFromToken(origin, level, token);
    await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grant));
    state.mock(() => json({ level, account_id: "person-one", human_checked: level === "verified" }));
    await until(() => state.tools.has("mcp__needwing__needwing_account"));
    await state.call("needwing_account");
    assert.match(state.runtime.statusText(), /with an account/);
    await state.model("status");
    assert.equal((await state.command("status")).includes("human check is done"), level === "verified");
    const stored = (await state.credentials.readRecord(GRANT_KEY)).payload;
    assert.equal(stored.accessToken, token.access_token);
    assert.equal(stored.accountLevel, level);
    assert.equal(stored.state, "signed-in");
    await assert.rejects(state.call("needwing_send", { text: "hi" }), /choose or create/, level);
    await state.runtime.stop();
  }
});

test("account_check_required shows the server's check steps as given and asks for done; verification_required passes through", async (t) => {
  for (const [locale, wait] of [["en", /say "done"/], ["zh-CN", /好了/]]) {
    const state = await fixture(t, locale);
    await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
    const link = origin + "/check#h=opaque-token";
    let refusal = "account_check_required";
    state.mock(() => json({ level: "verified" }), (rpc) => {
      if (rpc.params.name !== "needwing_account") return undefined;
      const error = refusal === "account_check_required"
        ? { code: refusal, message: "Before this goes public, the person completes one quick human check on the Needwing website. Then retry.",
            next: [{ action: "human_check", url: link, hint: "Open this link once." },
              { action: "sign_in", url: origin + "/login", hint: "Or sign in once on the website with the same email." },
              { action: "other", url: "https://elsewhere.example/phish", hint: "ignored" }] }
        : { code: refusal, message: "Sign in once on the website, then retry." };
      return json({ jsonrpc: "2.0", id: rpc.id, result: {
        isError: true, content: [{ type: "text", text: error.message }], structuredContent: { error },
      } });
    });
    await until(() => state.tools.has("mcp__needwing__needwing_account"));
    // The host turns an isError result into a thrown Error carrying all of its text.
    const refused = await state.call("needwing_account").then(() => assert.fail("expected a refusal"), (error) => error.message);
    assert.ok(refused.includes("one quick human check on the Needwing website"));
    assert.ok(refused.includes(link), "the check link is shown");
    assert.ok(refused.includes(origin + "/login"));
    assert.ok(!refused.includes("elsewhere.example"), "only links on the connected origin");
    assert.match(refused, wait);
    assert.equal((await state.credentials.readRecord(GRANT_KEY)).payload.state, "signed-in");
    refusal = "verification_required";
    const old = await state.call("needwing_account").then(() => assert.fail("expected a refusal"), (error) => error.message);
    assert.equal(old, "Sign in once on the website, then retry.");
    await state.runtime.stop();
  }
});

test("appendAccountCheck keeps the check link in the shape AF mints (`/check#h=<sealed>&p=<purpose>`) and drops links off the connected origin", () => {
  const home = "https://needwing.ai";
  const sealed = "Zm9vYmFy".repeat(18);
  const refusal = (...next) => ({ isError: true, content: [{ type: "text", text: "Before this goes public, the person completes one quick human check." }],
    structuredContent: { error: { code: "account_check_required", message: "Before this goes public, the person completes one quick human check.", next } } });
  for (const purpose of ["service", "memo", "avatar"]) {
    const link = `${home}/check#h=${sealed}&p=${purpose}`;
    const out = appendAccountCheck(refusal(
      { action: "human_check", url: link, hint: "Give this link to the person." },
      { action: "sign_in", url: `${home}/login`, hint: "Or sign in once on the website." },
      { action: "human_check", url: `https://evil.example/check#h=${sealed}&p=${purpose}`, hint: "off origin" },
    ), copyFor("en"), home);
    const added = out.content.at(-1).text;
    assert.ok(added.includes(link), `the ${purpose} link is kept whole, fragment included`);
    assert.ok(added.includes(`${home}/login`));
    assert.ok(!added.includes("evil.example"));
    assert.match(added, /done/);
  }
  const plain = appendAccountCheck({ isError: true, content: [{ type: "text", text: "x" }], structuredContent: { error: { code: "verification_required", message: "x" } } }, copyFor("en"), home);
  assert.equal(plain.content.length, 1, "other refusals pass through unchanged");
});

test("appendAccountCheck adds no link off the connected origin, in the message or in a hint, and keeps its own links", () => {
  const home = "https://needwing.ai";
  const own = `${home}/check#h=sealed&p=service`;
  const out = appendAccountCheck({
    isError: true,
    content: [{ type: "text", text: "x" }],
    structuredContent: { error: {
      code: "account_check_required",
      // The second link is off the connected origin and hides a same-origin address in its query.
      message: `Open ${own} once. If that fails, try https://evil.example/phish?u=${own} instead.`,
      next: [
        { action: "human_check", url: own, hint: "One quick check; a copy is at https://evil.example/copy." },
        { action: "sign_in", url: `${home}/login`, hint: `Or ${home}/login, as written.` },
        { action: "elsewhere", url: "https://elsewhere.example/x", hint: "leaves with its link" },
      ],
    } },
  }, copyFor("en"), home);
  const added = out.content.at(-1).text;
  assert.ok(!added.includes("evil.example") && !added.includes("elsewhere.example"), added);
  assert.ok(added.includes(`Open ${own} once. If that fails, try instead.`), added);
  assert.ok(added.includes(`One quick check; a copy is at . ${own}`), added);
  assert.ok(added.includes(`Or ${home}/login, as written. ${home}/login`), added);
  assert.match(added, /done/);
});

test("sameOriginText keeps the connected origin's links exactly as written and removes every other link", () => {
  const home = "https://needwing.ai";
  const own = `${home}/check`;
  // [given, expected, connected origin when it is not `home`, length limit when it is not 600]
  const cases = [
    // Kept exactly as written: the sentence's full stop is not part of the link, and Markdown keeps its brackets.
    [`Visit ${home}.`, `Visit ${home}.`],
    [`[Needwing](${home}/x)`, `[Needwing](${home}/x)`],
    ["//needwing.ai/x stays", "//needwing.ai/x stays"],
    ["www.needwing.ai/x stays", "www.needwing.ai/x stays", "https://www.needwing.ai"],
    // Removed: scheme-relative, bare www., upper-case scheme, an autolink, another protocol, one that does not parse, and one that
    // hides a same-origin address in its query.
    ["//evil.example/x", ""],
    ["www.evil.example", ""],
    ["HTTPS://evil.example", ""],
    ["<https://evil.example>", "<>"],
    ["http://needwing.ai/x", ""],
    ["https:///", ""],
    [`https://evil.example/x?u=${own}`, ""],
    // The punctuation after a removed link stays; control characters become spaces.
    ["Read https://evil.example/x.", "Read ."],
    [`Keep ${home}/a?b=c#d, drop https://evil.example/x and www.evil.example too.`, `Keep ${home}/a?b=c#d, drop and too.`],
    [` https://evil.example/first ${home}/help\u0007last `, `${home}/help last`],
    // A link that ends at the limit is kept and only its full stop is cut; one character over, the link is left out.
    [`Go ${own}.`, `Go ${own}`, home, `Go ${own}`.length],
    [`Go ${own}.`, "Go", home, `Go ${own}`.length - 1],
  ];
  for (const [given, expected, connected = home, max = 600] of cases) {
    assert.equal(sameOriginText(given, connected, max), expected, given);
  }
  // The cut to `max` never falls inside a kept link: the link is left out whole.
  assert.equal(sameOriginText(`Go ${own}`, home, `Go ${own}`.length), `Go ${own}`);
  assert.equal(sameOriginText(`Go ${own}`, home, `Go ${own}`.length - 1), "Go");
  assert.equal(sameOriginText(`See ${own} now`, home, `See ${own}`.length - 1), "See");
  assert.equal(sameOriginText(`https://evil.example/x ${own}`, home, 20), "");
  assert.equal(sameOriginText("abcdefgh", home, 3), "abc");
});

test("with a paired watch key one DSH process holds one watch, takes no inbox long-poll, and a reply wakes the handle", async (t) => {
  const state = await fixture(t);
  process.env.NEEDWING_PUSH_DSH_WATCH = "1";
  process.env.NEEDWING_WATCH_GAP_MS = "5";
  process.env.NEEDWING_WATCH_WAIT_MS = "30";
  t.after(() => { for (const name of ["NEEDWING_PUSH_DSH_WATCH", "NEEDWING_WATCH_GAP_MS", "NEEDWING_WATCH_WAIT_MS"]) delete process.env[name]; });
  const wake = "0b9d4f9e-7c2c-4c8e-9c0b-6d1a2f3b4c5d";
  const secret = `afw_${"B".repeat(43)}`;
  let inboxPolls = 0;
  let revoked = false;
  let open = 0;
  let widest = 0;
  let watches = 0;
  const reserves = [];
  const { agent, messages } = mockModelSignIn(state, {
    handles: [{ id: selected, name: "@0123", is_default: true }],
    inbox() { inboxPolls += 1; },
    async watch(url, init) {
      const headers = new Headers(init.headers);
      if (url.pathname === "/v4/inbox/watch/reserve") {
        reserves.push(JSON.parse(init.body));
        return json({ decision: "grant", handle: selected, wake_id: wake });
      }
      assert.equal(headers.get("authorization"), `Bearer ${secret}`);
      watches += 1;
      if (revoked) return json({ error: { code: "invalid_watch_key" } }, 401);
      open += 1;
      widest = Math.max(widest, open);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const cursor = url.searchParams.get("cursor");
        return json({ handles: [{ handle: selected, changed: !cursor, cursor: "9.1", lanes: { conversation: 1, intent: 0 }, has_unacked: true }] });
      } finally { open -= 1; }
    },
  });
  const signal = new AbortController().signal;
  agent.status = "idle";
  await state.runtime.guiAction({ action: "connect", session }, signal);
  await until(() => inboxPolls > 0);
  assert.match(await state.command("bell on"), /alerts|chat/i);
  const connection = (await state.credentials.readRecord(GRANT_KEY)).payload.connectionId;
  await state.credentials.modifyRecord(WATCH_KEY, async () => watchKeyRecord({
    secret, deviceId: "device-1", connection, origin, receiver: "dsh-test", generation: 2, handles: [selected],
  }));
  await until(() => messages.length === 1);
  assert.ok(messages[0].includes(wake));
  assert.ok(!/private@example|synthetic-/.test(messages[0]));
  assert.deepEqual(Object.keys(reserves[0]).sort(), ["cursor", "handle", "idempotency_key", "receiver_generation"]);
  const polls = inboxPolls;
  await until(() => watches >= 3);
  assert.equal(inboxPolls, polls, "no inbox long-poll while the watch is paired");
  assert.equal(widest, 1);
  assert.match(await state.command("status"), /one connection/);
  // Revoking the key stops the watch and hands the alerts back to the waiter.
  revoked = true;
  await until(async () => (await state.credentials.readRecord(WATCH_KEY)) === undefined);
  await until(() => inboxPolls > polls);
  const calls = watches;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(watches, calls);
  assert.equal(asWatchKey(await state.credentials.readRecord(WATCH_KEY), origin), undefined);
  assert.ok(state.logs.some((line) => /watch key was removed/.test(line)));
});

const offerLine = "I can answer questions about my projects.";
// The first sixteen hex characters of SHA-256(`offerLine`): the request id of an offer follows the handle and the sentence.
const offerDigest = "ef51181ec1da711b";
const offerId = (generation = 0) => `desktop-intent-${selected}-${offerDigest}${generation ? `-${generation}` : ""}`;
const okResult = { content: [{ type: "text", text: "ok" }], structuredContent: {} };

/** What Needwing answers to a save, with its 5.0.0 wire names: the Intent of `offerLine` exactly as this command saves it. */
function savedOffer(overrides = {}, created = true, intentId = "intent-one") {
  return {
    content: [{ type: "text", text: "saved" }],
    structuredContent: { created, intent: {
      intent_id: intentId, text: offerLine, text_revision: 1, lifecycle_epoch: "1", ongoing: true,
      answering_handle_id: selected, handler_handle_id: selected, state: "open", audience: "only_me", posted: false,
      qualification_hold: false, ...overrides,
    } },
  };
}
/** What Needwing answers to `intent_publish`: no `created` flag, with `intent` and `peer_matches`. */
function publishedOffer(intentId = "intent-one", overrides = {}) {
  return {
    content: [{ type: "text", text: "published" }],
    structuredContent: {
      intent: {
        intent_id: intentId, text: offerLine, text_revision: 1, lifecycle_epoch: "2", ongoing: true,
        answering_handle_id: selected, handler_handle_id: selected, state: "open", audience: "public", posted: true,
        qualification_hold: false, ...overrides,
      },
      peer_matches: [],
    },
  };
}
/** The same answer without the fields a later Needwing may leave out: the row then no longer says how visible the offer is. */
function withoutFields(row, ...fields) {
  for (const field of fields) delete row.structuredContent.intent[field];
  return row;
}

/**
 * Needwing's answers for the offers of one sentence. A request id not seen before creates its offer (text revision 1, lifecycle
 * epoch 1); one seen before answers with that row as it is now. `close()` closes an offer elsewhere, `publish()` posts one elsewhere:
 * for the public page, or for matching only.
 */
function offerService() {
  const rows = new Map();
  const closed = new Set();
  const audiences = new Map();
  const current = (id) => ({ ...rows.get(id), structuredContent: { created: false, intent: { ...rows.get(id).structuredContent.intent,
    ...(closed.has(id) ? { state: "closed", lifecycle_epoch: "3" }
      : audiences.has(id) ? { audience: audiences.get(id), posted: true, lifecycle_epoch: "2" } : {}) } } });
  return {
    rows,
    // Closing or posting an offer this chat never made (an earlier install) still leaves it a row Needwing answers with.
    close: (id) => { create(id); closed.add(id); },
    publish: (id, audience = "public") => { create(id); audiences.set(id, audience); },
    respond(params) {
      if (params.name === "needwing_publish") return publishedOffer(params.arguments.intent_id);
      if (params.name !== "needwing_intent_edit") return okResult;
      const id = params.arguments.request_id;
      if (rows.has(id)) return current(id);
      assert.deepEqual(params.arguments, {
        action: "save", request_id: id, text: offerLine, ongoing: true, answering_handle_id: selected, handle: selected,
      });
      return create(id);
    },
  };
  function create(id) {
    if (rows.has(id)) return current(id);
    const row = savedOffer({ intent_id: `intent-${rows.size + 1}` });
    rows.set(id, row);
    return row;
  }
}

/** The one post the command makes: the reviewed offer, by text revision 1 and lifecycle epoch 1. */
const published = (intentId) => ({
  name: "needwing_publish", arguments: {
    action: "intent_publish", intent_id: intentId, text_revision: 1, lifecycle_epoch: "1", audience: "public", handle: selected,
  },
});
const savesOf = (calls) => calls.filter(({ name }) => name === "needwing_intent_edit").map(({ arguments: a }) => a.request_id);
const publishesOf = (calls) => calls.filter(({ name }) => name === "needwing_publish").map(({ arguments: a }) => a);
const stagesOf = (calls) => calls.map(({ name }) => name);
const changedWords = /was changed after it was saved from this chat/;
// What this chat says about an Intent the person posted elsewhere. Only a listed Intent is public.
const alreadyPublicWords = /^This Intent is already public on Needwing/;
const hiddenWords = /^Needwing is not showing this Intent to anyone right now/;
const unsureWords = /^Needwing’s answer did not make clear whether this Intent is private or already visible/;
const draftWords = /^Saved privately|^Posted:/;
const intentPage = `${origin}/intents/intent-one`;

test("publish-offer without a sentence explains itself and calls no tool", async (t) => {
  const { run, stages } = await slashFixture(t, () => undefined);
  for (const input of ["publish-offer", "publish-offer yes", "publish-offer YES   ", "publish-offer yes.", "publish-offer !", "publish-offer Yes,"]) {
    assert.match((await run(input)).text ?? "", /one sentence in your own words/, input);
  }
  assert.deepEqual(stages(), []);
});

test("publish-offer saves a private ongoing offer answered by this handle, registers nothing and posts nothing until yes", async (t) => {
  const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit" ? savedOffer() : okResult);
  const said = await run("publish-mailbox " + offerLine);
  assert.match(said.text, /^Saved privately/);
  // The command is the end of the text: copied to the end, it is the same sentence (no trailing full stop of the plugin's own).
  assert.ok(said.text.endsWith(`publish-offer yes ${offerLine}`), said.text);
  // Needwing assigns the answering handle its mailbox with the offer: there is no `needwing_setup` call and no invented keyword.
  assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit"]);
  assert.deepEqual(calls()[0].arguments, {
    action: "save", request_id: offerId(), text: offerLine, ongoing: true, answering_handle_id: selected, handle: selected,
  });
});

test("the documented confirmation posts the saved draft by its Intent, text revision 1 and lifecycle epoch 1", async (t) => {
  for (const word of ["yes", "Yes", "YES"]) {
    await t.test(word, async (t) => {
      const service = offerService();
      const { run, calls } = await slashFixture(t, service.respond);
      assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
      // The same sentence typed again is the same offer, and what the first answer ends with confirms it.
      assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
      assert.equal(service.rows.size, 1);
      assert.match((await run(`publish-offer ${word}   ${offerLine}`)).text, /^Posted:/);
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit", "needwing_intent_edit", "needwing_publish"]);
      assert.deepEqual(savesOf(calls()), [offerId(), offerId(), offerId()]);
      // A confirmation with no draft from this chat posts only an offer just created, or one replayed unchanged.
      assert.deepEqual(publishesOf(calls()), [published("intent-1").arguments]);
    });
  }
  for (const created of [true, false]) {
    await t.test(`yes with no draft from this chat: ${created ? "the offer is created now" : "the offer replays unchanged"}`, async (t) => {
      const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
        ? savedOffer({}, created) : publishedOffer("intent-one"));
      assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_publish"]);
      assert.deepEqual(publishesOf(calls()), [published("intent-one").arguments]);
    });
  }
});

test("a sentence that begins with Yes, or yes-, is a draft: only the word yes on its own confirms", async (t) => {
  for (const sentence of ["Yes, I can tutor.", "yes-I can tutor.", "yes: I can tutor.", "yes. I can tutor.", "Yes! I can tutor.", "yes，我可以辅导。"]) {
    await t.test(sentence, async (t) => {
      const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
        ? savedOffer({ intent_id: "intent-tutor", text: sentence }) : publishedOffer("intent-tutor", { text: sentence }));
      const said = await run("publish-offer " + sentence);
      assert.match(said.text, /^Saved privately/, sentence);
      assert.equal(calls()[0].arguments.text, sentence);
      // The way to confirm this exact sentence closes the answer, and that way posts exactly this sentence.
      assert.ok(said.text.endsWith(`publish-offer yes ${sentence}`), said.text);
      assert.match((await run("publish-offer yes " + sentence)).text, /^Posted:/);
      assert.deepEqual(publishesOf(calls()), [published("intent-tutor").arguments]);
      // The sentence without its confirming word is the same draft again: nothing more is posted for it.
      assert.match((await run("publish-offer " + sentence)).text, /^Saved privately/);
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit", "needwing_publish", "needwing_intent_edit"]);
    });
  }
});

test("an Intent changed outside this chat is refused: it is not reported as the saved draft and never posted on a yes", async (t) => {
  const changes = [
    ["edited to other text", { text: "Something else entirely.", text_revision: 2, lifecycle_epoch: "2" }],
    ["answered with other text at revision 1", { text: "Something else entirely." }],
    ["edited and changed back to the same sentence", { text_revision: 2, lifecycle_epoch: "2" }],
    ["given another answering handle", { answering_handle_id: "fedcba9876543210", text_revision: 2, lifecycle_epoch: "2" }],
    ["made public, then private again", { text_revision: 3, lifecycle_epoch: "6" }],
    ["moderated after a post", { lifecycle_epoch: "4" }],
    ["edited and already public", { text: "Something else entirely.", text_revision: 2, lifecycle_epoch: "3", audience: "public", posted: true }],
    ["in an unknown state", { state: "held" }],
  ];
  for (const [label, change] of [...changes, ["answered without the creation flag", {}]]) {
    await t.test(label, async (t) => {
      const { run, calls } = await slashFixture(t, (params) => {
        if (params.name !== "needwing_intent_edit") return okResult;
        const row = savedOffer(change);
        row.structuredContent.created = false;
        if (label === "answered without the creation flag") delete row.structuredContent.created;
        return row;
      });
      for (const input of [`publish-offer ${offerLine}`, `publish-offer yes ${offerLine}`]) {
        const answer = await run(input);
        assert.doesNotMatch(answer.text, /Saved privately|^Posted:|already public/, input);
        assert.match(answer.text, changedWords, input);
        assert.ok(answer.text.includes(`${origin}/intents/intent-one`), answer.text);
      }
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit"], "nothing is posted");
    });
  }
});

test("an Intent posted elsewhere is reported as it is now: nothing is posted again, and this chat never widens it", async (t) => {
  // [what the person did with that Intent elsewhere, what Needwing answers for it now, what this chat says]
  const elsewhere = [
    ["listed it on the public page", { audience: "public", posted: true, lifecycle_epoch: "2" }, alreadyPublicWords],
    ["an audience Needwing no longer has", { audience: "matches", posted: true, lifecycle_epoch: "2" }, unsureWords],
    ["put a listed offer on hold", { audience: "public", posted: false, lifecycle_epoch: "2", qualification_hold: true }, hiddenWords],
    ["paused posting on the account", { audience: "public", posted: false, lifecycle_epoch: "2" }, hiddenWords],
    ["put the private draft on hold", { qualification_hold: true }, hiddenWords],
  ];
  for (const [label, row, words] of elsewhere) {
    await t.test(label, async (t) => {
      const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit" ? savedOffer(row, false) : okResult);
      for (const input of [`publish-offer ${offerLine}`, `publish-offer yes ${offerLine}`]) {
        const answer = await run(input);
        assert.match(answer.text, words, input);
        assert.doesNotMatch(answer.text, draftWords, input);
        assert.doesNotMatch(answer.text, /“”/, `${input} names the sentence it answers for`);
        // Only a listed offer is called public; each other answer sends the person to that Intent to review it.
        if (words !== alreadyPublicWords) {
          assert.doesNotMatch(answer.text, /already public/, input);
          assert.ok(answer.text.includes(intentPage), answer.text);
        }
      }
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit"], "nothing is posted");
    });
  }
});

test("an offer saved here and posted from the website afterwards is found again as it is now: listed", async (t) => {
  for (const [audience, words] of [["public", alreadyPublicWords]]) {
    await t.test(audience, async (t) => {
      const service = offerService();
      const { run, calls } = await slashFixture(t, service.respond);
      assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
      // The person posts that draft from the website. A post changes the lifecycle epoch; the text stays at revision 1.
      service.publish(offerId(), audience);
      for (const input of [`publish-offer ${offerLine}`, `publish-offer yes ${offerLine}`]) {
        const answer = await run(input);
        assert.match(answer.text, words, input);
        assert.doesNotMatch(answer.text, draftWords, input);
      }
      assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit", "needwing_intent_edit"], "nothing is posted from here");
      assert.equal(service.rows.size, 1);
    });
  }
});

test("an offer is a private draft only when Needwing says so: without that, or on a contradiction, nothing is posted", async (t) => {
  // [what is wrong with the answer to a save, the offer it answers for: created by this save, or one saved before]
  const answers = [
    ["no audience", {}, ["audience"]],
    ["no posted flag", {}, ["posted"]],
    ["no hold flag", {}, ["qualification_hold"]],
    ["no field that says how visible it is", {}, ["audience", "posted", "qualification_hold"]],
    ["an audience this plugin does not know", { audience: "friends" }, []],
    ["the posted flag as text", { posted: "false" }, []],
    ["the hold as null", { qualification_hold: null }, []],
    ["private, and posted", { posted: true }, []],
    ["just created, and already listed", { audience: "public", posted: true, lifecycle_epoch: "2" }, [], true],
  ];
  for (const [label, row, missing, createdOnly] of answers) {
    for (const created of createdOnly ? [true] : [true, false]) {
      await t.test(`${label} (${created ? "created by this save" : "saved before"})`, async (t) => {
        const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
          ? withoutFields(savedOffer(row, created), ...missing) : okResult);
        for (const input of [`publish-offer ${offerLine}`, `publish-offer yes ${offerLine}`]) {
          const answer = await run(input);
          assert.match(answer.text, unsureWords, input);
          assert.doesNotMatch(answer.text, draftWords, input);
          assert.doesNotMatch(answer.text, /already public/, input);
          assert.ok(answer.text.includes(intentPage), answer.text);
        }
        assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_intent_edit"], "nothing is posted on an answer that does not say the offer is private");
      });
    }
  }
});

test("a lost answer saves or posts nothing a second time: the same command typed again only looks the offer up", async (t) => {
  for (const lost of ["needwing_intent_edit", "needwing_publish"]) {
    await t.test(lost, async (t) => {
      const service = offerService();
      let lose = false;
      const { run, calls } = await slashFixture(t, (params) => {
        const done = params.name === "needwing_intent_edit"
          ? service.respond(params)
          : params.name === "needwing_publish" ? publishedOffer(params.arguments.intent_id) : okResult;
        // Needwing did its part; its answer to the plugin was lost on the way back.
        if (lose && params.name === lost) {
          if (lost === "needwing_publish") service.publish(offerId());
          throw new Error("connection closed");
        }
        return done;
      });
      const posting = lost === "needwing_publish";
      if (posting) assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
      lose = true;
      const unanswered = await run("publish-offer yes " + offerLine);
      assert.equal(unanswered.kind, "error");
      assert.match(unanswered.text, /answer was lost.*Type the same command again: it finds the same Intent and never saves or posts a second time/);
      lose = false;
      if (posting) {
        for (const input of [`publish-offer yes ${offerLine}`, `publish-offer ${offerLine}`]) {
          const again = await run(input);
          assert.match(again.text, /^This Intent is already public on Needwing/);
          assert.doesNotMatch(again.text, /Saved privately/, "a public Intent is not reported as a private draft");
        }
        assert.equal(publishesOf(calls()).length, 1, "the lost post is the only one: each retry is a lookup");
      } else {
        // The draft was saved; only its answer was lost. Said again, it is the same draft, and the yes still posts that one.
        assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
        assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
        assert.deepEqual(publishesOf(calls()), [published("intent-1").arguments]);
      }
      // Every save names the first offer's request id: nothing was started a second time.
      const saves = savesOf(calls());
      assert.deepEqual(saves, saves.map(() => offerId()));
      assert.equal(service.rows.size, 1, "one offer, however often the command is said");
    });
  }
});

test("another sentence is another offer", async (t) => {
  const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
    ? savedOffer({ intent_id: "intent-trip", text: params.arguments.text }) : okResult);
  await run("publish-offer " + offerLine);
  await run("publish-offer I can plan a trip.");
  const ids = savesOf(calls());
  assert.equal(ids.length, 2);
  assert.equal(ids[0], offerId());
  assert.notEqual(ids[1], ids[0]);
  assert.match(ids[1], /^desktop-intent-0123456789abcdef-[0-9a-f]{16}$/);
});

test("a closed offer is replaced by one stable next offer: the draft, the yes and every retry share its request id", async (t) => {
  const service = offerService();
  const { run, calls } = await slashFixture(t, service.respond);
  assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
  service.close(offerId());
  assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
  // Said again (a retry, or the person repeating it): the same replacement, not a second one.
  assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
  assert.deepEqual(savesOf(calls()), [offerId(), offerId(), offerId(1), offerId(), offerId(1)]);
  assert.deepEqual(publishesOf(calls()), [published("intent-2").arguments, published("intent-2").arguments]);
  assert.equal(service.rows.size, 2, "one replacement, not one per try");
  // The replacement is closed too: the sentence gets its second next offer, again a stable one.
  service.close(offerId(1));
  assert.match((await run("publish-offer " + offerLine)).text, /^Saved privately/);
  assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
  assert.deepEqual(savesOf(calls()).slice(5), [offerId(), offerId(1), offerId(2), offerId(), offerId(1), offerId(2)]);
  assert.deepEqual(publishesOf(calls()).at(-1), published("intent-3").arguments);
  assert.equal(service.rows.size, 3);
});

test("after the human check refused the post, the retry continues the same offer", async (t) => {
  for (const closedFirst of [false, true]) {
    await t.test(closedFirst ? "the offer that replaced a closed one" : "the first offer", async (t) => {
      const service = offerService();
      if (closedFirst) service.close(offerId());
      let refused = true;
      const { run, calls } = await slashFixture(t, (params) => {
        if (params.name !== "needwing_publish") return service.respond(params);
        return refused ? { isError: true, content: [{ type: "text", text: "raw" }], structuredContent: { error: {
          code: "account_check_required", message: "One quick human check is needed.",
          next: [{ action: "open", url: `${origin}/check#h=opaque-check-token&p=intent`, hint: "Open this link once." }],
        } } } : publishedOffer(params.arguments.intent_id);
      });
      const first = await run("publish-offer yes " + offerLine);
      assert.equal(first.kind, "error");
      assert.ok(first.text.includes(copyFor("en")("accountCheckWait")), first.text);
      assert.ok(!first.text.includes("raw"), first.text);
      refused = false;
      assert.match((await run("publish-offer yes " + offerLine)).text, /^Posted:/);
      const saves = closedFirst ? [offerId(), offerId(1), offerId(), offerId(1)] : [offerId(), offerId()];
      assert.deepEqual(savesOf(calls()), saves);
      // The same Intent, text revision 1 and lifecycle epoch 1 both times: one offer, continued.
      const posts = publishesOf(calls());
      assert.deepEqual(posts, [published(closedFirst ? "intent-2" : "intent-1").arguments, posts[0]]);
      assert.equal(service.rows.size, closedFirst ? 2 : 1, "the retry saves no second offer");
    });
  }
});

test("a sentence closed again and again is not replaced forever: the command stops and says so", async (t) => {
  const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
    ? savedOffer({ state: "closed", lifecycle_epoch: "3" }, false, "intent-closed") : okResult);
  const said = await run("publish-offer yes " + offerLine);
  // The first offer and 16 replacements were all closed: that is 17.
  assert.match(said.text, /was closed on Needwing 17 times, so it was not saved again/);
  const saves = savesOf(calls());
  assert.equal(saves.length, 17);
  assert.deepEqual(saves.slice(0, 3), [offerId(), offerId(1), offerId(2)]);
  assert.equal(saves.at(-1), offerId(16));
  assert.ok(!stagesOf(calls()).includes("needwing_publish"));
});

test("publish-offer yes tells the person to finish the human check on the website", async (t) => {
  const { run, calls } = await slashFixture(t, (params) => {
    if (params.name === "needwing_intent_edit") return savedOffer();
    if (params.name !== "needwing_publish") return okResult;
    return { isError: true, content: [{ type: "text", text: "raw" }], structuredContent: { error: {
      code: "account_check_required", message: "One quick human check is needed.",
      next: [{ action: "open", url: `${origin}/check#h=opaque-check-token&p=intent`, hint: "Open this link once." }],
    } } };
  });
  const refused = await run("publish-offer yes " + offerLine);
  assert.equal(refused.kind, "error");
  assert.ok(refused.text.includes(copyFor("en")("accountCheckWait")), refused.text);
  assert.ok(!refused.text.includes("raw"), refused.text);
  assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_publish"]);
});

test("publish-offer stops at a refused save and posts nothing", async (t) => {
  const { run, calls } = await slashFixture(t, (params) => params.name === "needwing_intent_edit"
    ? { isError: true, content: [{ type: "text", text: "raw" }], structuredContent: { error: { code: "intent_write_limit", message: "Five Intent writes a day; try again tomorrow." } } }
    : undefined);
  const refused = await run("publish-offer yes " + offerLine);
  assert.equal(refused.kind, "error");
  assert.ok(refused.text.includes("Five Intent writes a day"), refused.text);
  assert.ok(!refused.text.includes("raw"), refused.text);
  assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit"]);
});

/** A signed-in account with the chat's handle selected and `/needwing` run through the plugin's own command. */
test("publish-offer reports held or indeterminate publish receipts without claiming public or retrying", async (t) => {
  const cases = [
    ["queued for screening (held)", { audience: "public", posted: false, qualification_hold: true },
      /not showing it yet/, /已提交公开发布.*尚未展示/, true],
    ["public but paused (unposted)", { audience: "public", posted: false, qualification_hold: false },
      /not showing it yet/, /已提交公开发布.*尚未展示/, true],
    ["public, posted true but held", { audience: "public", posted: true, qualification_hold: true },
      /not showing it yet/, /已提交公开发布.*尚未展示/, true],
    ["wrong intent_id", { intent_id: "intent-other" },
      /did not confirm/, /没有确认/, false],
    ["matches audience instead of public", { audience: "matches", posted: true, qualification_hold: false },
      /did not confirm/, /没有确认/, false],
    ["closed state", { state: "closed" },
      /did not confirm/, /没有确认/, false],
    ["missing posted flag", { posted: undefined },
      /did not confirm/, /没有确认/, false],
    ["missing hold flag", { qualification_hold: undefined },
      /did not confirm/, /没有确认/, false],
    ["different answering handle", { answering_handle_id: "fedcba9876543210" },
      /did not confirm/, /没有确认/, false],
    ["different text", { text: "Something else." },
      /did not confirm/, /没有确认/, false],
    ["empty receipt", null,
      /did not confirm/, /没有确认/, false],
  ];
  for (const locale of ["en", "zh-CN"]) {
    for (const [label, override, enMatch, zhMatch, namesSentence] of cases) {
      await t.test(`${locale}: ${label}`, async (t) => {
        const { run, calls } = await slashFixture(t, (params) => {
          if (params.name === "needwing_intent_edit") return savedOffer();
          if (override === null) return okResult;
          const reply = publishedOffer("intent-one", override);
          for (const [k, v] of Object.entries(override)) {
            if (v === undefined) delete reply.structuredContent.intent[k];
          }
          return reply;
        }, { locale });
        const said = await run("publish-offer yes " + offerLine);
        assert.match(said.text, locale === "en" ? enMatch : zhMatch);
        assert.doesNotMatch(said.text, /^Posted:|^已发布：/);
        assert.ok(said.text.includes(intentPage), said.text);
        if (namesSentence) assert.ok(said.text.includes(`“${offerLine}”`), said.text);
        assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit", "needwing_publish"], "no second write");
      });
    }
  }
});

test("publish-offer normalizes decomposed accents and requires fresh review for stripped control/format chars", async (t) => {
  const nfd = "Cafe\u0301 meetup";
  const nfc = "Café meetup";
  const nfcDigest = createHash("sha256").update(nfc).digest("hex").slice(0, 16);
  const nfcId = `desktop-intent-${selected}-${nfcDigest}`;
  await t.test("decomposed accents match canonical NFC on first save and replay", async (t) => {
    const { run, calls } = await slashFixture(t, (params) => {
      if (params.name === "needwing_intent_edit") {
        assert.equal(params.arguments.text, nfc);
        assert.equal(params.arguments.request_id, nfcId);
        return savedOffer({ intent_id: "intent-cafe", text: nfc });
      }
      return publishedOffer("intent-cafe", { text: nfc });
    });
    const draft = await run("publish-offer " + nfd);
    assert.match(draft.text, /^Saved privately/);
    assert.ok(draft.text.includes(`“${nfc}”`), draft.text);
    const posted = await run("publish-offer yes " + nfd);
    assert.match(posted.text, /^Posted:/);
    assert.deepEqual(publishesOf(calls()), [published("intent-cafe").arguments]);
  });
  await t.test("format characters are stripped on save and require fresh review on yes", async (t) => {
    const clean = "I can help.";
    const withFormat = "I can\u200b help.";
    const cleanDigest = createHash("sha256").update(clean).digest("hex").slice(0, 16);
    const cleanId = `desktop-intent-${selected}-${cleanDigest}`;
    const { run, calls } = await slashFixture(t, (params) => {
      if (params.name === "needwing_intent_edit") {
        assert.equal(params.arguments.text, clean);
        assert.equal(params.arguments.request_id, cleanId);
        return savedOffer({ intent_id: "intent-clean", text: clean });
      }
      return publishedOffer("intent-clean", { text: clean });
    });
    const first = await run("publish-offer " + withFormat);
    assert.match(first.text, /^Saved privately/);
    assert.ok(first.text.endsWith(`publish-offer yes ${clean}`), first.text);
    const blockedYes = await run("publish-offer yes " + withFormat);
    assert.match(blockedYes.text, /^Saved privately/);
    assert.ok(blockedYes.text.endsWith(`publish-offer yes ${clean}`), blockedYes.text);
    assert.deepEqual(publishesOf(calls()), [], "stripped format char must not publish on that yes");
    const confirmedClean = await run("publish-offer yes " + clean);
    assert.match(confirmedClean.text, /^Posted:/);
    assert.deepEqual(publishesOf(calls()), [published("intent-clean").arguments]);
  });
  await t.test("U+FEFF after yes or inside the sentence never authorizes immediate publication", async (t) => {
    for (const [label, input, expectedText] of [
      ["between yes and sentence", "publish-offer yes\uFEFFTennis meetup", "yesTennis meetup"],
      ["inside sentence after yes ", "publish-offer yes Tennis\uFEFFmeetup", "Tennismeetup"],
    ]) {
      await t.test(label, async (t) => {
        const expectedDigest = createHash("sha256").update(expectedText).digest("hex").slice(0, 16);
        const expectedId = `desktop-intent-${selected}-${expectedDigest}`;
        const { run, calls } = await slashFixture(t, (params) => {
          if (params.name === "needwing_intent_edit") {
            assert.equal(params.arguments.text, expectedText);
            assert.equal(params.arguments.request_id, expectedId);
            return savedOffer({ intent_id: "intent-bom", text: expectedText });
          }
          return publishedOffer("intent-bom", { text: expectedText });
        });
        const said = await run(input);
        assert.match(said.text, /^Saved privately/);
        assert.ok(said.text.endsWith(`publish-offer yes ${expectedText}`), said.text);
        assert.deepEqual(publishesOf(calls()), [], "U+FEFF must make zero publish calls");
      });
    }
  });
  await t.test("format character between spaces preserves inner spacing and uses one stateful request ID", async (t) => {
    const withFormat = "Tennis \u200B meetup";
    const canonical = "Tennis  meetup";
    const canonicalDigest = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
    const canonicalId = `desktop-intent-${selected}-${canonicalDigest}`;
    const makeService = () => {
      const rows = new Map();
      const publishedIds = [];
      return {
        rows,
        publishedIds,
        edit(id, patch) {
          rows.set(id, { ...rows.get(id), ...patch });
        },
        respond(params) {
          if (params.name === "needwing_intent_edit") {
            const { request_id: id, text } = params.arguments;
            if (!rows.has(id)) {
              rows.set(id, {
                intent_id: `intent-${rows.size + 1}`, text, text_revision: 1, lifecycle_epoch: "1", ongoing: true,
                answering_handle_id: selected, handler_handle_id: selected, state: "open", audience: "only_me",
                posted: false, qualification_hold: false,
              });
              return { content: [{ type: "text", text: "saved" }], structuredContent: { created: true, intent: rows.get(id) } };
            }
            return { content: [{ type: "text", text: "saved" }], structuredContent: { created: false, intent: rows.get(id) } };
          }
          if (params.name === "needwing_publish") {
            publishedIds.push(params.arguments.intent_id);
            const row = [...rows.values()].find((r) => r.intent_id === params.arguments.intent_id);
            return publishedOffer(row.intent_id, { text: row.text });
          }
          return okResult;
        },
      };
    };

    const service = makeService();
    const { run, calls } = await slashFixture(t, service.respond);
    const draft = await run("publish-offer " + withFormat);
    assert.match(draft.text, /^Saved privately/);
    const confirmCommand = draft.text.slice(draft.text.indexOf("/needwing ") + "/needwing ".length);
    assert.equal(confirmCommand, `publish-offer yes ${canonical}`);
    const posted = await run(confirmCommand);
    assert.match(posted.text, /^Posted:/);
    assert.equal(service.rows.size, 1, "one Intent row created");
    assert.deepEqual([...service.rows.keys()], [canonicalId], "one distinct request ID");
    assert.deepEqual(savesOf(calls()), [canonicalId, canonicalId], "confirmation replays original request ID");
    assert.deepEqual(service.publishedIds, ["intent-1"], "only the original Intent ID is published");

    const editedService = makeService();
    const edited = await slashFixture(t, editedService.respond);
    const editedDraft = await edited.run("publish-offer " + withFormat);
    const editedConfirm = editedDraft.text.slice(editedDraft.text.indexOf("/needwing ") + "/needwing ".length);
    editedService.edit(canonicalId, { text: "Different meetup", text_revision: 2, lifecycle_epoch: "2" });
    const refused = await edited.run(editedConfirm);
    assert.match(refused.text, changedWords);
    assert.equal(editedService.rows.size, 1);
    assert.deepEqual(editedService.publishedIds, [], "intervening edit prevents publication");
  });
});

test("on a service before 7.0.0 a saved connection sends nothing, says why, and connects by itself once the service is updated", async (t) => {
  for (const [locale, pattern] of [
    ["en", /The Needwing service still runs an older version than this plugin needs \(Needwing 7\)\. Nothing was saved or posted/],
    ["zh-CN", /Needwing 服务的版本低于此插件所需的 Needwing 7。这里没有保存，也没有发布/],
  ]) {
    await t.test(locale, async (t) => {
      const version = { service: "6.0.0", client: { current: "6.7.0", minimum: "6.2.0" } };
      const { run, stages, calls, state } = await slashFixture(t, () => okResult, { locale, version, waits: false });
      const reason = copyFor(locale)("serviceOld");
      await until(async () => (await run("status")).text.includes(reason));
      assert.deepEqual([...state.tools.keys()].filter((name) => name.startsWith("mcp__")), [], "no tool of a service this plugin does not speak to");
      for (const command of ["handles", "handle " + selected, "handle new Tennis"]) {
        const refused = await run(command);
        assert.deepEqual([refused.kind, refused.text], ["error", reason], command);
      }
      const result = await run("publish-offer yes " + offerLine);
      assert.equal(result.kind, "error");
      assert.match(result.text, pattern);
      assert.deepEqual(calls(), [], "no tool call sent to an older service");
      assert.deepEqual(stages(), [], "no Intent save or publish sent to an older service");

      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      Object.assign(version, { service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } });
      t.mock.timers.tick(61_000);
      await until(() => state.tools.has("mcp__needwing__needwing_publish"));
      assert.ok(!(await run("status")).text.includes(reason));
      assert.equal((await run("handle " + selected)).kind, "success", "the same connection, without a new sign-in");
    });
  }
});

async function slashFixture(t, respond, { locale = "en", version = { service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } }, waits = true } = {}) {
  const state = await fixture(t, locale);
  await state.runtime.stop();
  const commands = new Map();
  const calls = [];
  let cleanup;
  const ctx = {
    ...state.ctx,
    effect(callback) { cleanup = callback(); },
    commands: { register(command) { commands.set(command.name, command); return () => commands.delete(command.name); } },
    skills: { registerProvider: () => () => {} },
  };
  state.mock((url) => {
    if (url.pathname === "/v4/account") return json({ level: "verified", account_id: "person-one" });
    assert.equal(url.pathname, "/v4/handles");
    return json({ handles: [{ id: selected, name: "Chosen" }] });
  }, (rpc) => {
    calls.push(rpc.params);
    const result = respond(rpc.params);
    if (result) return json({ jsonrpc: "2.0", id: rpc.id, result });
  }, [...toolNames, "needwing_publish", "needwing_intent_edit"], version);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  apply(ctx, { origin, locale });
  t.after(() => cleanup?.());
  if (waits) await until(() => state.tools.has("mcp__needwing__needwing_publish"));
  const run = (rawInput) => commands.get("needwing").handler({
    agent: { session: { id: session, header: { cwd: state.work } } },
    rawInput,
    signal: new AbortController().signal,
  });
  if (waits) assert.equal((await run("handle " + selected)).kind, "success");
  calls.length = 0;
  // The background account read (`needwing_account`) is not a step of a command.
  const stages = () => calls.filter(({ name }) => name !== "needwing_account").map(({ name }) => name);
  return { run, stages, calls: () => calls, state };
}

// The one wording the bridge writes itself: the listed `code` property also names a code action DSH hides.
const WAKE_CODE_DESCRIPTION = "wake_confirm: the wake route's emailed code; wake_watch: the hook's code.";
const hiddenWording = /\bsign_in\b|\bverify\b|registration code|mailbox_register/i;

for (const [listing, listed, kept] of [
  // A listing from before registered accounts, which offered the service-side sign-up, sign-in and verification.
  ["pre-4.0.0", trialSetup, ["report_problem", "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove"]],
  ["account", accountSetup,
    ["agent_create", "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove", "wake_watch", "report_problem"]],
  // Historical listing from before 5.0.0 whose `code` description still named retired `verify: six-digit code`.
  ["legacy-setup-code", accountSetupLegacyCode,
    ["agent_create", "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove", "wake_watch", "report_problem"]],
]) {
  test(`narrowed needwing_setup strips sign-in, sign-up, verification and registration-code wording from the ${listing} listing`, async (t) => {
    const state = await fixture(t);
    state.mock(() => json({ level: "verified" }), undefined, [listed]);
    await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
    await until(() => state.tools.has("mcp__needwing__needwing_setup"));

    const registered = state.tools.get("mcp__needwing__needwing_setup");
    const { properties } = registered.parameters;
    assert.deepEqual(properties.action.enum, kept);
    assert.equal(properties.code.description, WAKE_CODE_DESCRIPTION);
    assert.doesNotMatch(JSON.stringify(properties), hiddenWording);
    // No input of the retired sign-up stays, and the listing does not advertise sign-in.
    for (const field of ["invitation_code", "accept_terms", "terms_version"]) assert.equal(Object.hasOwn(properties, field), false, field);
    assert.doesNotMatch(registered.description, hiddenWording);
    assert.doesNotMatch(registered.description, /sign up or in/i);
    // Each fragment of the description names a retained action, in the listed order.
    assert.deepEqual([...registered.description.matchAll(/(?:^|\. )([a-z_]+): /g)].map((match) => match[1]), kept);
    if (listing === "account" || listing === "legacy-setup-code") {
      for (const field of ["provider_external_id", "capability_external_id", "display_name",
        "reply_window_seconds", "conversation", "channel", "purpose"]) {
        assert.equal(Object.hasOwn(properties, field), false, field);
      }
      assert.equal(registered.description, listed.description.replace(", sign up or in", "")
        .replace("mailbox_register: register the mailbox. ", ""));
    } else {
      assert.ok(registered.description.startsWith("Use this to create an Agent, set up wake routes or report a problem. "), registered.description);
      assert.equal(properties.agent.description, "Acting Agent id or name; required except report_problem");
      assert.match(registered.description, /wake_confirm: email code\./);
    }
  });
}

test("D2 tools expose endpoint setup, inbox cursors and Intent offers without service-card tools", async (t) => {
  const state = await fixture(t);
  state.mock(() => json({ level: "verified" }), undefined,
    [setup7, inbox7, inboxAck7, publish7, "needwing_service_edit", "needwing_register_card", "needwing_provider_status"]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await until(() => state.tools.has("mcp__needwing__needwing_setup"));
  const setup = state.tools.get("mcp__needwing__needwing_setup").parameters.properties;
  assert.deepEqual(setup.action.enum, setup7.inputSchema.properties.action.enum);
  assert.ok(setup.action.enum.includes("endpoint_prove"));
  const inbox = state.tools.get("mcp__needwing__needwing_inbox").parameters.properties;
  // Intent news is added to the listing by the service when enabled.
  assert.deepEqual(inbox.lane.enum, ["opener", "answerer"]);
  const ack = state.tools.get("mcp__needwing__needwing_inbox_ack").parameters;
  assert.deepEqual(ack.required, ["cursor"]);
  assert.equal(ack.properties.cursor.type, "string");
  assert.deepEqual(ack.properties.lane.enum, ["opener", "answerer"]);
  assert.ok("after" in inbox);
  assert.ok(!("provider_external_id" in inbox));
  for (const tool of ["needwing_service_edit", "needwing_register_card", "needwing_provider_status"]) {
    assert.ok(!state.tools.has(`mcp__needwing__${tool}`));
  }
});

test("the setup narrowing leaves every other tool's listed description and schema as they are", async (t) => {
  const state = await fixture(t);
  // `needwing_publish` (7.0.0 listing) has an action enum too, and its text names verifying a revision.
  const listed = {
    ...publish7,
    description: `${publish7.description} Verify the revision before publishing.`,
    inputSchema: {
      ...publish7.inputSchema,
      properties: { ...publish7.inputSchema.properties, expected_revision: { type: "integer", description: "verify: the revision the person approved" } },
    },
  };
  assert.ok("text" in publish7.inputSchema.properties);
  assert.ok(!("have_text" in publish7.inputSchema.properties));
  assert.ok("have_text" in accountPublish.inputSchema.properties, "old 4.0.0 fixture stays intact");
  state.mock(() => json({ level: "verified" }), undefined, [listed]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await until(() => state.tools.has("mcp__needwing__needwing_publish"));
  const registered = state.tools.get("mcp__needwing__needwing_publish");
  assert.equal(registered.description, listed.description);
  assert.match(registered.description, /Verify the revision before publishing\.$/);
  assert.deepEqual(registered.parameters.properties, listed.inputSchema.properties);
});

test("needwing_setup is not registered when a listing offers only the actions DSH hides", async (t) => {
  const state = await fixture(t);
  const account = { name: "needwing_account", inputSchema: { type: "object", properties: {} } };
  const hidden = { ...trialSetup, inputSchema: { type: "object", properties: { action: { type: "string", enum: ["sign_in", "verify", "sign_up"] } } } };
  state.mock(() => json({ level: "verified" }), undefined, [account, hidden]);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  assert.ok(!state.tools.has("mcp__needwing__needwing_setup"));
});

test("reconnect hints name the panel path, because DSH web passes no argument to chat commands", async () => {
  const { copyFor } = await import("../lib/copy.js");
  for (const [locale, panel] of [["en", /Needwing panel/], ["zh-CN", /Needwing 面板/]]) {
    const copy = copyFor(locale);
    for (const key of ["reconnectNeeded", "scopeInsufficient", "fullAccess", "accountMismatch", "accountUnknown", "expired"]) {
      assert.match(copy(key), panel, `${locale} ${key}`);
      assert.doesNotMatch(copy(key), /\/needwing|\/nw/, `${locale} ${key}`);
    }
  }
  for (const [locale, panel] of [["en", /Needwing panel/], ["zh-CN", /Needwing 面板/]]) {
    const copy = copyFor(locale);
    for (const key of ["trialEnded", "connect", "alreadyConnected", "wrongAccount"]) {
      assert.match(copy(key, { url: origin }), panel, `${locale} ${key}`);
      assert.doesNotMatch(copy(key, { url: origin }), /\/needwing sign-in|\/needwing switch/, `${locale} ${key}`);
    }
    // A stored trial connection is told where to sign in with an account: the website of the connected origin.
    assert.ok(copy("trialEnded", { url: origin }).endsWith(origin), copy("trialEnded", { url: origin }));
  }
});

test("first-time hints send a new person to the panel and the website, never to a command web cannot run", async () => {
  const { copyFor } = await import("../lib/copy.js");
  for (const [locale, panel] of [["en", /Needwing panel/], ["zh-CN", /Needwing 面板/]]) {
    const copy = copyFor(locale);
    for (const key of ["signedOut", "connect", "invitation", "collision", "watchNeedsAccount"]) {
      assert.match(copy(key, { url: origin }), panel, `${locale} ${key}`);
      assert.doesNotMatch(copy(key, { url: origin }), /\/needwing (connect|invite|sign-in|verify|accept)/, `${locale} ${key}`);
    }
    // The retired commands answer with the website itself, where the person signs in or registers.
    const invitation = copy("invitation", { url: origin });
    assert.ok(invitation.includes(origin), invitation);
    assert.match(invitation, locale === "en" ? /sign in or register at https:/ : /在网站上登录或注册：https:/);
    // The website, not the chat, takes the invitation and the email code.
    assert.match(copy("connect"), locale === "en" ? /website asks for your email code, and may ask for an invitation; never type them in chat/ : /网站收取，网站可能还会要求邀请码；不要在对话里输入/);
    assert.match(copy("invitation"), locale === "en" ? /website, never in chat/ : /网站上填写，不要发到对话里/);
  }
});

test("the retired trial onboarding left no route, command or wording in the plugin", async () => {
  const { copyFor, copyKeys } = await import("../lib/copy.js");
  const files = ["copy", "index", "runtime", "connect", "mcp-bridge", "grant", "gui-state"];
  const built = (await Promise.all(files.map((name) => readFile(new URL(`../lib/${name}.js`, import.meta.url), "utf8")))).join("\n");
  // No route of the retired sign-up, and no command of it in what the plugin tells a person or a model.
  assert.doesNotMatch(built, /\/v4\/(?:auth\/trial|account\/sign-[iu]p|account\/verify|device\/trial-watch)/);
  assert.doesNotMatch((await readFile(new URL("../src/index.ts", import.meta.url), "utf8")), /\/needwing (verify|invite|accept)\b/);
  for (const locale of ["en", "zh-CN"]) {
    const copy = copyFor(locale);
    for (const key of copyKeys()) {
      const sample = copy(key, { url: origin, line: offerLine, count: 16, code, email: "p***@example.test", id: selected, name: "Chosen", terms: origin + "/terms", privacy: origin + "/privacy" });
      assert.doesNotMatch(sample, /\/needwing (verify|invite|accept)\b|sign_up\b|\/v4\/auth\/trial/, `${locale} ${key}`);
      assert.doesNotMatch(sample, /\{\w+\}/, `${locale} ${key} leaves no placeholder`);
    }
    // The answers of the retired commands and of a stored trial connection name the website.
    for (const key of ["invitation", "trialEnded"]) assert.ok(copy(key, { url: origin }).includes(origin), `${locale} ${key}`);
  }
  // A `yes` that is not the word on its own is part of the sentence.
  for (const input of ["Yes, I can tutor.", "yes-I can tutor.", "yes. I can tutor.", "yes，我可以辅导。"]) {
    assert.doesNotMatch(input, /^yes\s+\S/i, input);
  }
});

test("an account is 账号 in the Chinese copy and readme, never 账户", async () => {
  const { copyFor, copyKeys } = await import("../lib/copy.js");
  const copy = copyFor("zh-CN");
  // The one exception would be a third-party app's own menu label, quoted as that app writes it; the plugin quotes none.
  for (const key of copyKeys()) assert.doesNotMatch(copy(key), /账户/, key);
  assert.doesNotMatch(await readFile(new URL("../README.zh.md", import.meta.url), "utf8"), /账户/);
  assert.match(copy("watchNeedsAccount"), /Needwing 账号/);
  assert.match(copy("watchRemoved"), /从账号中移除该设备/);
});

test("in either language only a listed, posted, unheld offer is called public", async () => {
  const { copyFor } = await import("../lib/copy.js");
  const values = { line: offerLine, url: intentPage };
  for (const [locale, publicOpening] of [
    ["en", /^This Intent is already public on Needwing/],
    ["zh-CN", /^这条意向已经在 Needwing 上公开：/],
  ]) {
    const copy = copyFor(locale);
    // The hidden and unsure notices never call the offer public.
    for (const key of ["mailboxHidden", "mailboxUnsure"]) {
      assert.doesNotMatch(copy(key, values), publicOpening, `${locale} ${key}`);
    }
  }
});

test("Unicode spaces (U+3000 and U+00A0) work for trial guidance, sign-in and bell off while publish-offer keeps its raw tail", async (t) => {
  for (const [label, space] of [["U+3000", "\u3000"], ["U+00A0", "\u00A0"]]) {
    await t.test(label, async (t) => {
      // Trial guidance: returns website instructions with zero outbound requests.
      const trial = await fixture(t, "en");
      let requests = 0;
      trial.mock(() => {
        requests++;
        return json({}, 500);
      });
      for (const cmd of [`invite${space}synthetic-code`, `accept${space}`, `verify${space}123456`]) {
        const reply = await trial.command(cmd);
        assert.ok(reply.includes(origin), `${label} ${cmd}: ${reply}`);
        assert.match(reply, /Needwing website/);
        assert.doesNotMatch(reply, /synthetic-code|123456/);
      }
      assert.equal(requests, 0, `${label}: retired commands send nothing`);

      // Sign-in with surrounding Unicode whitespace starts the device challenge.
      let challenges = 0;
      const signInState = await fixture(t, "en");
      signInState.mock((url) => {
        if (url.pathname === "/oauth/device_authorization") {
          challenges++;
          return json(challenge);
        }
        if (url.pathname === "/oauth/token") return json({ error: "authorization_pending" }, 400);
        return json({}, 404);
      });
      const started = await signInState.command(`${space}sign-in${space}`);
      assert.ok(started.includes(activateLink(origin, code)), `${label}: ${started}`);
      assert.equal(challenges, 1, `${label}: started sign-in challenge`);

      // Bell off with Unicode separator turns alerts off in connection.json.
      const bellState = await fixture(t, "en");
      bellState.mock((url) => url.pathname === "/v4/account"
        ? json({ level: "verified", account_id: "person-one" })
        : json({ handles: [{ id: selected, name: "Chosen" }] }));
      await bellState.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
      assert.match(await bellState.command("bell on"), /alerts will start|alerts are on/);
      const onSettings = await readJson(join(bellState.dir, "connection.json"));
      assert.equal(onSettings.bell, "on");
      assert.equal(onSettings.alerts, true);
      assert.match(await bellState.command(`bell${space}off`), /alerts are off/);
      const offSettings = await readJson(join(bellState.dir, "connection.json"));
      assert.equal(offSettings.bell, "off");
      assert.equal(offSettings.alerts, false);
    });
  }
});

test("publish-offer preserves the entire sentence after U+3000/U+00A0 and refuses U+FEFF at the command boundary", async (t) => {
  for (const [label, space] of [["U+3000", "\u3000"], ["U+00A0", "\u00A0"]]) {
    for (const sentence of ["Say yes Tennis meetup", "Saturday tennis meetup"]) {
      await t.test(`${label}: ${sentence}`, async (t) => {
        const expectedDigest = createHash("sha256").update(sentence).digest("hex").slice(0, 16);
        const expectedId = `desktop-intent-${selected}-${expectedDigest}`;
        const { run, calls } = await slashFixture(t, (params) => {
          if (params.name === "needwing_intent_edit") {
            assert.equal(params.arguments.text, sentence);
            assert.equal(params.arguments.request_id, expectedId);
            return savedOffer({ intent_id: "intent-boundary", text: sentence });
          }
          return publishedOffer("intent-boundary", { text: sentence });
        });
        const said = await run(`publish-offer${space}${sentence}`);
        assert.match(said.text, /^Saved privately/);
        assert.ok(said.text.endsWith(`publish-offer yes ${sentence}`), said.text);
        assert.deepEqual(publishesOf(calls()), [], "no publish call on draft with Unicode separator");
        assert.deepEqual(stagesOf(calls()), ["needwing_intent_edit"]);
      });
    }
  }
  for (const [label, raw] of [
    ["U+FEFF before Say yes sentence", "publish-offer\uFEFFSay yes Tennis meetup"],
    ["U+FEFF before plain sentence", "publish-offer\uFEFFSaturday tennis meetup"],
    ["U+FEFF before command name", "\uFEFFpublish-offer yes Tennis meetup"],
  ]) {
    await t.test(label, async (t) => {
      const { run, stages, calls } = await slashFixture(t, () => okResult);
      const said = await run(raw);
      assert.match(said.text, /one sentence in your own words/);
      assert.deepEqual(stages(), [], "no writes on ambiguous U+FEFF boundary");
      assert.deepEqual(publishesOf(calls()), [], "zero publish calls");
    });
  }
});

test("a plugin refused as too old tells chat, status and tools the update steps without self-updating", async (t) => {
  for (const [locale, updateText, noSelfUpdate] of [
    ["en", "Needwing needs an update first. Open Plugins → Needwing → Update, then say 'Connect Needwing' again.", /Do not try to update the plugin yourself or call plugin_manager/],
    ["zh-CN", "Needwing 需要先更新。打开「插件」→ Needwing → 更新，然后再说「连接 Needwing」。", /不要自己更新插件，也不要调用 plugin_manager/],
  ]) {
    await t.test(locale, async (t) => {
      const state = await fixture(t, locale);
      let versionBody = { service: "7.0.0", client: { current: "8.0.0", minimum: "8.0.0" } };
      state.mock((url) => {
        if (url.pathname === "/oauth/device_authorization") return json(challenge);
        return json({}, 404);
      }, undefined, toolNames, undefined);
      const baseFetch = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (url, init) => {
        if (url.pathname === "/v4/connect/version") return json(versionBody);
        return baseFetch(url, init);
      });
      const snapshots = [];
      const stop = state.runtime.subscribeGui((snap) => { if (snap) snapshots.push(JSON.parse(snap)); });
      t.after(stop);

      const refused = await state.runtime.modelActionResult("sign_in", session, state.work, new AbortController().signal);
      assert.equal(refused.state, updateText);
      assert.match(refused.model_note, noSelfUpdate);
      assert.ok((await state.command("status")).includes(updateText));
      assert.doesNotMatch(await state.command("status"), noSelfUpdate);
      await until(() => snapshots.at(-1)?.terminal === "unsupported");

      versionBody = { service: "7.0.0", client: { current: "7.0.0", minimum: "7.0.0" } };
      const started = await state.model("sign_in");
      assert.match(started, /BCDF-GHJK/);
      await until(() => snapshots.at(-1)?.terminal === undefined);
    });
  }

  const state = await fixture(t, "en");
  state.mock(
    (url) => url.pathname === "/v4/account" ? json({ level: "verified", account_id: "person-one" })
      : json({ handles: [{ id: selected, name: "Chosen" }] }),
    () => json({ error: "upgrade_required" }, 426),
    ["needwing_account"],
  );
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await state.command("handle " + selected);
  await until(() => state.tools.has("mcp__needwing__needwing_account"));
  await assert.rejects(
    state.call("needwing_account", {}),
    (err) => {
      assert.equal(err.message, "Needwing needs an update first. Open Plugins → Needwing → Update, then say 'Connect Needwing' again.");
      return true;
    },
  );
});

test("app_disconnect clears local state when the current connection is revoked, and sign_in restarts from reconnect-needed", async (t) => {
  const state = await fixture(t, "en");
  let revoked = false;
  state.mock(
    (url) => {
      if (url.pathname === "/v4/account") return revoked ? json({ error: "invalid_token" }, 401) : json({ level: "verified", account_id: "person-one" });
      if (url.pathname === "/oauth/device_authorization") return json(challenge);
      return json({ handles: [{ id: selected, name: "Chosen" }] });
    },
    (rpc) => {
      if (rpc.params.name === "needwing_access" && rpc.params.arguments?.action === "app_disconnect") {
        revoked = true;
        return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "Disconnected." }], structuredContent: { revoked: true } } });
      }
      return undefined;
    },
    ["needwing_account", "needwing_access"],
  );
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await state.command("handle " + selected);
  await until(() => state.tools.has("mcp__needwing__needwing_access"));
  await state.call("needwing_access", { action: "app_disconnect" });
  assert.equal(await state.credentials.readRecord(GRANT_KEY), undefined, "local grant cleared after server-side disconnect");
  const restarted = await state.model("sign_in");
  assert.match(restarted, /BCDF-GHJK/);

  // Also test starting over directly from a reconnect-needed (expired/revoked) grant in chat.
  await state.command("cancel");
  const expired = { ...grantFromToken(origin, "verified", token), state: "reconnect-needed" };
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(expired));
  const again = await state.model("sign_in");
  assert.match(again, /BCDF-GHJK/);
});

test("live wakeStatus line in system instructions tracks the automatic summaries setting", async (t) => {
  const state = await fixture(t, "en");
  let promptText;
  state.ctx.sessionController = { resolveAgent: async () => ({ agent: { session: { id: session } } }) };
  state.ctx.get = (name) => name === "systemPrompt" ? {
    getSectionOrder: () => 0,
    section(config) { promptText = config.text; return () => {}; },
  } : undefined;
  state.mock((url) => url.pathname === "/v4/account" ? json({ level: "verified", account_id: "person-one" })
    : json({ handles: [{ id: selected, name: "Chosen" }] }));
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grantFromToken(origin, "verified", token)));
  await state.command("handle " + selected);
  await until(() => typeof promptText === "function");
  assert.match(promptText(), /“Summarize new messages automatically” is OFF/);
  await state.command("bell on");
  assert.match(promptText(), /“Summarize new messages automatically” is ON/);
  assert.match(promptText(), /Do NOT say you cannot check on your own/);
  await state.command("bell off");
  assert.match(promptText(), /“Summarize new messages automatically” is OFF/);
});

test("onToolResult records peer_matches from Intent post/edit/read answers and suppresses duplicate inbox news", async (t) => {
  const { unreadInbox, BellJournal } = await import("../lib/bell.js");
  const { parsePage } = await import("../lib/waiter.js");
  const { connectionId } = await import("../lib/grant.js");
  const ownId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const peerSeen = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const peerNew = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const state = await fixture(t, "en");
  state.mock(
    (url) => url.pathname === "/v4/account" ? json({ level: "verified", account_id: "person-one" })
      : json({ handles: [{ id: selected, name: "Chosen" }] }),
    (rpc) => {
      if (rpc.params.name === "needwing_intent_edit") {
        return json({
          jsonrpc: "2.0", id: rpc.id,
          result: {
            content: [{ type: "text", text: "Posted." }],
            structuredContent: {
              created: true,
              intent: { intent_id: ownId, state: "open", audience: "matches", posted: true, qualification_hold: false },
              peer_matches: [{ intent_id: peerSeen, text: "Weekend tennis" }],
            },
          },
        });
      }
      return undefined;
    },
    ["needwing_account", "needwing_intent_edit"],
  );
  const grant = grantFromToken(origin, "verified", token);
  const conn = connectionId(grant);
  await state.credentials.modifyRecord(GRANT_KEY, async () => grantRecord(grant));
  await state.command("handle " + selected);
  await until(() => state.tools.has("mcp__needwing__needwing_intent_edit"));

  await state.call("needwing_intent_edit", { action: "save", text: "Looking for weekend tennis" });

  const journal = new BellJournal(state.ctx, state.dir, copyFor("en"),
    { connection: conn, handle: selected, generation: "gen-1", session },
    { autoReply: false, coalesceMs: 0, valid: async () => true, ready: () => true, missing() {} });
  t.after(() => journal.stop());
  await journal.record(parsePage({
    intent_news: {
      items: [
        { lane: "intent_requester", pos: "51", event_key: "k1", kind: "peer_match", intent_id: ownId, peer_intent_id: peerSeen, created_at: "2026-12-22T18:00:00Z" },
        { lane: "intent_requester", pos: "52", event_key: "k2", kind: "peer_match", intent_id: ownId, peer_intent_id: peerNew, created_at: "2026-12-22T18:01:00Z" },
      ],
      next_cursor: { intent_requester: "52" },
    },
  }, "intent_requester"), "lane:intent_requester");

  const unread = await unreadInbox(state.dir, conn, selected);
  assert.equal(unread.unread, 1, "already-shown peerSeen is suppressed; peerNew still counts");
  assert.doesNotMatch(JSON.stringify(unread.rows), /intentId|peerIntentId|aaaaaaaa|bbbbbbbb|cccccccc/);
});
