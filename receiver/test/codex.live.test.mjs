// Opt-in smoke tests against the real `codex` binary. Skipped unless NEEDWING_RECEIVER_LIVE_CODEX=1.
//
//   NEEDWING_RECEIVER_LIVE_CODEX=1 node --test test/codex.live.test.mjs
//     Handshake only, no model turn, no account: runs the real app-server with a throwaway CODEX_HOME
//     (initialize, account/read, thread/start + name, thread/resume from a second process, policy echo check).
//
//   NEEDWING_RECEIVER_LIVE_CODEX=1 NEEDWING_RECEIVER_LIVE_CODEX_TURN=1 node --test test/codex.live.test.mjs
//     Also delivers one real wake. This starts a REAL Codex turn with whatever account the machine's CODEX_HOME is signed in to.
//     Run it deliberately, on a machine and account meant for it. The thread must already have the Needwing MCP server configured.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexAdapter, MIN_CODEX_VERSION } from "../lib/adapters/codex.js";

const live = process.env.NEEDWING_RECEIVER_LIVE_CODEX === "1";
const liveTurn = live && process.env.NEEDWING_RECEIVER_LIVE_CODEX_TURN === "1";

test("live: real app-server handshake, thread create and resume (no model turn)", { skip: !live }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "receiver-live-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // The Needwing server entry must exist for the `-c mcp_servers.needwing...` override to merge into; `true` exits at once.
  await writeFile(join(home, "config.toml"), '[mcp_servers.needwing]\ncommand = "true"\n');
  const env = { ...process.env, CODEX_HOME: home, NODE_DISABLE_COMPILE_CACHE: "1" };

  const first = new CodexAdapter({ env, workspaceDir: join(home, "workspace"), startupTimeoutMs: 20_000 });
  t.after(() => first.close());
  const detected = await first.detect();
  // A scratch CODEX_HOME has no login, so the honest answer is not_signed_in; an unsupported/missing binary is a real failure.
  assert.ok(detected.available || detected.reason === "not_signed_in", JSON.stringify(detected));

  const thread = await first.chooseThread({});
  assert.equal(thread.title, "Needwing");
  await first.close();

  const second = new CodexAdapter({ env, workspaceDir: join(home, "workspace"), startupTimeoutMs: 20_000 });
  t.after(() => second.close());
  const again = await second.chooseThread({ existingId: thread.id });
  assert.equal(again.id, thread.id);
  assert.equal(again.title, "Needwing");
  assert.ok(MIN_CODEX_VERSION);
});

// The tools a turn offers the model, captured from the request the real app-server sends to a LOCAL stand-in for the model API
// (a scratch CODEX_HOME whose provider points at 127.0.0.1, a dummy key). No account, no network, no real model: it proves the
// R16 claim "an unattended turn has no shell" against the vendor's own binary rather than against our fake.
test("live: a wake offers the model no shell and no file viewer (local mock model, no account)", { skip: !live }, async (t) => {
  const seen = [];
  const mock = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST" && /responses/.test(req.url ?? "")) {
        try {
          seen.push((JSON.parse(body).tools ?? []).map((tool) => tool.name ?? tool.type));
        } catch {
          // not JSON: ignore
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        event("response.created", { response: { id: "resp_1" } });
        event("response.completed", { response: { id: "resp_1", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
        res.end();
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => mock.close());
  const home = await mkdtemp(join(tmpdir(), "receiver-live-mock-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "config.toml"),
    [
      'model = "gpt-5"',
      'model_provider = "mock"',
      "[model_providers.mock]",
      'name = "mock"',
      `base_url = "http://127.0.0.1:${mock.address().port}/v1"`,
      'env_key = "MOCK_KEY"',
      'wire_api = "responses"',
      "[mcp_servers.needwing]",
      'command = "true"',
      // The user's own config tries to switch the shell back on: our launch override must win.
      "[features]",
      "shell_tool = true",
      "view_image = true",
      "",
    ].join("\n"),
  );
  const env = { ...process.env, CODEX_HOME: home, MOCK_KEY: "dummy", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", NODE_DISABLE_COMPILE_CACHE: "1" };
  const adapter = new CodexAdapter({ env, workspaceDir: join(home, "workspace"), startupTimeoutMs: 20_000, wakeTimeoutMs: 20_000 });
  t.after(() => adapter.close());
  const thread = await adapter.chooseThread({});
  const outcome = await adapter.wake({ agentId: "mock", wakeId: "mock-wake", thread, signal: new AbortController().signal });
  assert.equal(outcome.kind, "started", JSON.stringify(outcome));
  await until(() => seen.length > 0);
  const tools = seen[0];
  assert.ok(tools.length > 0, "the model was offered some tools");
  for (const forbidden of ["exec_command", "write_stdin", "shell", "local_shell", "view_image", "multi_agent_v1"]) assert.ok(!tools.includes(forbidden), `${forbidden} must not be offered: ${tools.join(",")}`);
});

async function until(check, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("live: one real wake (STARTS A REAL TURN)", { skip: !liveTurn }, async () => {
  const adapter = new CodexAdapter();
  try {
    const detected = await adapter.detect();
    assert.equal(detected.available, true, JSON.stringify(detected));
    const thread = await adapter.chooseThread({});
    const outcome = await adapter.wake({ agentId: "live-smoke", wakeId: "live-smoke-wake", thread, signal: new AbortController().signal });
    assert.ok(["started", "steered", "queued"].includes(outcome.kind), JSON.stringify(outcome));
  } finally {
    await adapter.close();
  }
});
