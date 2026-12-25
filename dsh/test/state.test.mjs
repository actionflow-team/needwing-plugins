import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { copyFor } from "../lib/copy.js";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { WaiterLease } from "../lib/lease.js";
import { appendMissingFields, fillSessionHandle } from "../lib/mcp-bridge.js";
import { privateDirectory, testNumber, writeJson } from "../lib/state.js";
import { MemoryCredentials, scratch } from "./support/fixture.mjs";

test("state directories and records exclude other local users, and waits ignore unguarded overrides", async (t) => {
  delete process.env.NODE_ENV;
  delete process.env.NEEDWING_TEST_MODE;
  const { dir } = await scratch(t);
  await privateDirectory(dir);
  const file = join(dir, "subdirectory", "state.json");
  await writeJson(file, { value: 1 }, true);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  process.env.NEEDWING_INBOX_WAIT_MS = "1";
  assert.equal(testNumber("NEEDWING_INBOX_WAIT_MS", 20_000), 20_000);
  process.env.NEEDWING_TEST_MODE = "1";
  assert.equal(testNumber("NEEDWING_INBOX_WAIT_MS", 20_000), 20_000);
  process.env.NODE_ENV = "test";
  assert.equal(testNumber("NEEDWING_INBOX_WAIT_MS", 20_000), 1);
});

test("two hosts contend for one background lease and the second can take over after release", async (t) => {
  const { dir } = await scratch(t);
  const credentials = new MemoryCredentials();
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord({
    accessToken: "synthetic", refreshToken: "synthetic", accessExpiresAt: Date.now() + 5000,
    connectionId: "shared", origin: "https://127.0.0.1", accountLevel: "trial", state: "signed-in",
  }));
  const first = new WaiterLease(credentials, dir);
  const second = new WaiterLease(credentials, dir);
  assert.deepEqual(await Promise.all([first.claim("shared"), second.claim("shared")]), [true, false]);
  await first.release();
  assert.equal(await second.claim("shared"), true);
  assert.equal(await first.owns("shared"), false);
  await second.release();
});

test("the text fallback exposes only bounded fields and the acting handle", () => {
  const result = appendMissingFields({
    content: [{ type: "text", text: "Returned 2 items." }],
    structuredContent: {
      next_seq: 2, conversation_id: "conversation-a", refresh_token: "synthetic-sensitive-data",
      options: [{ id: "option-a", label: "untrusted field" }, { id: "x".repeat(500) }],
    },
  }, copyFor("en"), "handle-a");
  const prose = result.content.at(-1).text;
  assert.match(prose, /next_seq = 2/);
  assert.match(prose, /Acting handle: handle-a/);
  assert.match(prose, /option-a/);
  assert.doesNotMatch(prose, /sensitive|untrusted|x{500}/);
  assert.ok(prose.length < 1024);
});

test("the acting handle label survives when its ID already occurs inside another ID", () => {
  const projected = appendMissingFields({
    content: [{ type: "text", text: "conversation_id: desktop-0123456789abcdef" }],
    structuredContent: { acting_handle: { id: "0123456789abcdef" } },
  }, copyFor("en"), "0123456789abcdef");
  assert.match(projected.content.at(-1).text, /Acting handle: 0123456789abcdef/);
});

test("session binding enforcement leaves trials and explicitly unbound tools alone", () => {
  const selected = { id: "0123456789abcdef", name: "Selected" };
  const trial = {};
  const list = { action: "handles" };
  assert.equal(fillSessionHandle("needwing_inbox", trial, "trial", selected), trial);
  assert.equal(fillSessionHandle("needwing_account", list, "verified", selected), list);
  const explicit = { handle: "agent-chosen-in-model" };
  assert.equal(fillSessionHandle("needwing_inbox", explicit, "verified"), explicit);
});
