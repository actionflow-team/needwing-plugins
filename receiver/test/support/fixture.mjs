import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAdapter } from "../../lib/adapters/codex.js";

export const FAKE_SERVER = fileURLToPath(new URL("./fake-app-server.mjs", import.meta.url));

export async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "receiver-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** An adapter wired to the fake app-server. `read()` returns every request the fake received, in order. */
export async function fakeAdapter(t, scenario = "normal", options = {}, env = {}) {
  const dir = await scratch(t);
  const logFile = join(dir, "wire.jsonl");
  await writeFile(logFile, "");
  const adapter = new CodexAdapter({
    launch: { command: process.execPath, args: [FAKE_SERVER] },
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1", FAKE_SCENARIO: scenario, FAKE_LOG: logFile, FAKE_MARKER: join(dir, "marker"), ...env },
    workspaceDir: join(dir, "workspace"),
    wakeTimeoutMs: 3000,
    startupTimeoutMs: 3000,
    ...options,
  });
  t.after(() => adapter.close());
  const read = async () =>
    (await readFile(logFile, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const calls = async (method) => (await read()).filter((entry) => entry.method === method);
  return { adapter, dir, read, calls };
}

/** A stand-in `codex` executable that only answers `--version`. */
export async function fakeCodexBinary(t, version) {
  const dir = await scratch(t);
  const file = join(dir, "codex");
  await writeFile(file, `#!/bin/sh\necho "codex-cli ${version}"\n`);
  await chmod(file, 0o755);
  return file;
}

export async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const request = (thread, wakeId, extra = {}) => ({ agentId: "agent-1", wakeId, thread, signal: new AbortController().signal, ...extra });
