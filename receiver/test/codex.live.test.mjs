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

  const first = new CodexAdapter({ env, startupTimeoutMs: 20_000 });
  t.after(() => first.close());
  const detected = await first.detect();
  // A scratch CODEX_HOME has no login, so the honest answer is not_signed_in; an unsupported/missing binary is a real failure.
  assert.ok(detected.available || detected.reason === "not_signed_in", JSON.stringify(detected));

  const thread = await first.chooseThread({});
  assert.equal(thread.title, "Needwing");
  await first.close();

  const second = new CodexAdapter({ env, startupTimeoutMs: 20_000 });
  t.after(() => second.close());
  const again = await second.chooseThread({ existingId: thread.id });
  assert.equal(again.id, thread.id);
  assert.equal(again.title, "Needwing");
  assert.ok(MIN_CODEX_VERSION);
});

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
