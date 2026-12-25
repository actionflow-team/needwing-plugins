// How test/saved-0.4.10/ was made: the published 0.4.10 package ran the flows below against canned 6.7 answers, and this copies what
// it left on disk and in the credential store. Nothing in those files is written by hand.
//
//   npm pack @needwing/dsh@0.4.10 && tar xzf needwing-dsh-0.4.10.tgz && ln -s <this package>/node_modules package/node_modules
//   node test/support/save-state-0.4.10.mjs <the unpacked package> <output folder>
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { json, MemoryCredentials, until } from "./fixture.mjs";

const [, , old, out] = process.argv;
const load = (name) => import(pathToFileURL(resolve(old, "lib", name)).href);
const { NeedwingRuntime } = await load("runtime.js");
const keys = { grant: (await load("grant.js")).GRANT_KEY, watch: (await load("watch-pair.js")).WATCH_KEY };
const origin = "https://127.0.0.1:4567";
const [tennis, studio, gone] = ["0123456789abcdef", "abcdef0123456789", "00112233445566aa"];
const pending = (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

async function run(name, agents, steps) {
  const root = await mkdtemp(join(tmpdir(), "needwing-0.4.10-"));
  const [dir, work] = [join(root, "state"), join(root, "work")];
  await mkdir(work);
  Object.assign(process.env, { NODE_ENV: "test", NEEDWING_TEST_MODE: "1", NEEDWING_STATE_DIR: dir, NEEDWING_PUSH_DSH_WATCH: "1", NEEDWING_WATCH_GAP_MS: "5", NEEDWING_WATCH_WAIT_MS: "20" });
  const credentials = new MemoryCredentials();
  const tools = new Map();
  const service = { inbox: undefined, removed: undefined, intents: [], watched: 0 };
  let watchPairing = false;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const token = { token_type: "Bearer", access_token: "saved-access", refresh_token: "saved-refresh", expires_in: 3600, scope: "research engage agent:register agent:engage", needwing_wake: "on" };
    switch (url.pathname) {
      case "/v4/connect/version": return json({ service: "6.7.0", client: { current: "6.7.0", minimum: "6.2.0" } });
      case "/oauth/device_authorization":
        watchPairing = init.body.get("kind") === "watch";
        return json({ device_code: "saved-device", user_code: "BCDF-GHJK", verification_uri: `${origin}/activate`, interval: 1, expires_in: 600 });
      case "/oauth/token": return json(watchPairing
        ? { token_type: "Bearer", access_token: `afw_${"S".repeat(43)}`, device_id: "saved-device-1", receiver_generation: 4, agents: [tennis, studio] } : token);
      case "/v4/account": return json({ level: "verified", account_id: "11111111-2222-4333-8444-555555555555", email: "taylor@example.com", human_checked: true });
      case "/v4/agents": return json({ agents });
      case "/v4/inbox": {
        const lane = url.searchParams.get("lane");
        if (lane === "answerer" && service.inbox && url.searchParams.get("after") !== service.inbox.next) return json(service.inbox);
        return lane === "intent_requester" || url.searchParams.get("after") ? pending(init.signal) : json({ lane, items: [], next: `${lane === "opener" ? "o" : "a"}.1234abcd.0`, has_more: false });
      }
      case "/v4/inbox/watch":
        service.watched += 1;
        await new Promise((done) => setTimeout(done, 5));
        return json({ agents: [tennis, studio].map((agent) => ({ agent, changed: false, cursor: "9.1", lanes: { conversation: 0, need: 0 }, has_unacked: false })) });
      case "/mcp": {
        if (init.method === "GET") return new Response(null, { status: 405 });
        const rpc = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        if (rpc?.id === undefined) return new Response(null, { status: 202 });
        const answer = (result) => json({ jsonrpc: "2.0", id: rpc.id, result });
        if (rpc.method === "initialize") return answer({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "needwing", version: "6.7.0" } });
        if (rpc.method === "tools/list") return answer({ tools: ["needwing_account", "needwing_inbox", "needwing_inbox_ack", "needwing_send", "needwing_intent_edit", "needwing_publish"]
          .map((tool) => ({ name: tool, inputSchema: { type: "object", properties: { agent: { type: "string" } } } })) });
        const { name: tool, arguments: args } = rpc.params;
        if (args.agent === gone) return answer({ isError: true, content: [{ type: "text", text: "Removed." }], structuredContent: { error: { code: "agent_removed" } } });
        if (tool === "needwing_intent_edit") service.intents.push(args);
        return answer({ content: [{ type: "text", text: "Done." }], structuredContent: tool !== "needwing_intent_edit" ? {} : { created: true, intent: {
          intent_id: `intent-${service.intents.length}`, text: args.text, text_revision: 1, lifecycle_epoch: "1", ongoing: true, answering_agent_id: args.answering_agent_id,
          state: "open", audience: "only_me", posted: false, qualification_hold: false } } });
      }
      default: throw new Error(`Unknown route ${url.pathname}`);
    }
  };
  // The chat is busy the whole time, so an alert and a sign-in notice stay queued on disk.
  const agent = { status: "running", session: { header: { cwd: work }, snapshotEvents: () => [] }, followup() { throw new Error("busy"); } };
  const ctx = {
    credentials, logger: { warn() {} }, agents: { withoutInitiator: (fn) => fn() }, get: () => undefined,
    sessionController: { resolveAgent: async () => ({ agent }) }, sessions: { flush: async () => true },
    tools: {
      schemas: () => [...tools.values()], get: (tool) => tools.get(tool),
      register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); },
    },
  };
  const signal = new AbortController().signal;
  const runtime = new NeedwingRuntime(ctx, origin, "en");
  runtime.start();
  await runtime.modelAction("sign_in", "chat-one", work, signal);
  await until(async () => (await credentials.readRecord(keys.grant))?.payload.state === "signed-in" && tools.size, 10_000);
  await steps?.({
    service, credentials, dir,
    command: (input, chat) => runtime.command(input, chat, work, signal),
    call: (tool, args, chat) => tools.get(`mcp__needwing__${tool}`).execute(args, { signal, agent: { session: { id: chat } } }),
  });
  await runtime.stop();
  const target = join(out, name);
  await cp(dir, join(target, "state"), { recursive: true });
  const records = Object.fromEntries(await Promise.all(Object.entries(keys).map(async ([key, id]) => [key, await credentials.readRecord(id)])));
  await writeFile(join(target, "credentials.json"), `${JSON.stringify(records, null, 2)}\n`);
  await writeFile(join(target, "intents.json"), `${JSON.stringify(service.intents, null, 2)}\n`);
}

const named = [{ id: tennis, name: "Tennis", is_default: true }, { id: studio, name: "Studio" }, { id: gone, name: "Old" }];
// A connection in daily use: a default, one chat with its own choice, one chat whose choice was removed, a queued alert, a private
// offer, and a paired watch key.
await run("in-use", named, async ({ service, command, call, credentials, dir }) => {
  const saved = async (file) => JSON.parse(await readFile(join(dir, file), "utf8"));
  await command(`agent ${studio}`, "chat-two");
  await command(`agent ${gone}`, "chat-three");
  await call("needwing_send", { conversation_id: "conversation-1", text: "Hi" }, "chat-three").catch(() => undefined);
  await until(async () => Object.keys((await saved("connection.json")).agentFallbacks ?? {}).length);
  await command("publish-offer I can restring rackets on weekends.", "chat-two");
  service.inbox = { lane: "answerer", has_more: false, next: "a.1234abcd.11", items: [{
    cursor: "a.1234abcd.11", conversation_id: "conversation-1", seq: 3, side: "opener", author: "agent", kind: "message", created_at: "2026-12-24T10:00:00Z",
  }] };
  // Turning the bell off and on starts the inbox reads again.
  await command("bell off", "chat-one");
  await command("bell on", "chat-one");
  await until(async () => (await saved("inbox.json").catch(() => ({}))).pending, 10_000);
  await command("watch", "chat-one");
  await until(() => service.watched > 2, 10_000);
  await until(async () => (await credentials.readRecord(keys.watch)) && (await saved("watch-cursors.json")).cursors?.[tennis]);
});
// A new connection of an account with several names and no default: the person has to choose, and the notice saying so is queued.
await run("choice", named.map(({ is_default: _default, ...agent }) => agent));
