/** Race two processes through the production local credential backend. */
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { mkdtemp, rm, access, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import { LocalCredentialProvider } from "@deepseek-ai/dsh-credentials-local";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";

const port = "18941";
const stub = spawn(process.execPath, [new URL("./stub/server.mjs", import.meta.url).pathname], {
  env: { ...process.env, STUB_PORT: port, STUB_REFRESH_DELAY_MS: "500" },
  stdio: ["ignore", "pipe", "ignore"],
});
const home = await mkdtemp(join(tmpdir(), "needwing-refresh-"));
const children = [];
try {
  const [startup] = await once(stub.stdout, "data", { signal: AbortSignal.timeout(5_000) });
  assert.match(String(startup), /listening/);
  const filename = join(home, "credentials.yaml");
  const origin = `http://127.0.0.1:${port}`;
  const issued = await fetch(`${origin}/__test/issue`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ level: "verified", expires_in: -1 }),
  });
  assert.equal(issued.status, 200);
  const token = await issued.json();
  const ctx = new Context();
  await ctx.plugin(LocalCredentialProvider, { path: filename, dshHome: home, watch: false });
  await ctx.credentials.modifyRecord(GRANT_KEY, async () => grantRecord({
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    accessExpiresAt: Date.now() - 1_000,
    clientId: "needwing-agent", origin, resource: `${origin}/mcp`, scope: "research engage",
    accountLevel: "verified", state: "signed-in",
  }));

  const go = join(home, "go");
  const ready = ["a", "b"].map((label) => join(home, label + ".ready"));
  const results = ready.map((path) => {
    const worker = fork(new URL("./refresh-worker.mjs", import.meta.url), [filename, home, path, go], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(worker);
    return once(worker, "message", { signal: AbortSignal.timeout(10_000) }).then(([result]) => result);
  });
  const startupDeadline = Date.now() + 5_000;
  for (const path of ready) {
    while (!await access(path).then(() => true, () => false)) {
      if (Date.now() >= startupDeadline) throw Error("A refresh worker failed to start");
      await delay(20);
    }
  }
  await writeFile(go, "go\n");
  const [left, right] = await Promise.all(results);
  const stats = await (await fetch(`${origin}/__test/stats`)).json();
  assert.equal(stats.refreshRotations, 1);
  assert.equal(stats.refreshReplays, 0);
  assert.ok(left.generation && left.generation === right.generation);
  assert.ok([left, right].every((result) => result.state === "signed-in" && result.accessChanged));
  console.log("Two processes shared one rotation and no refresh replays.");
} finally {
  for (const child of children) child.kill();
  stub.kill();
  await rm(home, { recursive: true, force: true });
}
