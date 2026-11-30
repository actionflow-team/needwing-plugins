import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { refreshIfNeeded } from "../lib/refresh.js";
import { readJson, writeJson } from "../lib/state.js";
import { json, MemoryCredentials, scratch } from "./support/fixture.mjs";

const origin = "https://127.0.0.1:4567";
const template = {
  accessToken: "synthetic-access", refreshToken: "synthetic-refresh", clientId: "needwing-agent",
  origin, resource: origin + "/mcp", scope: "research engage", accountLevel: "trial",
  connectionId: "id", state: "signed-in",
};

async function setup(t) {
  const { dir } = await scratch(t);
  const credentials = new MemoryCredentials();
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...template, accessExpiresAt: Date.now() - 1 }));
  return { dir, credentials, options: { dir, connection: "id", origin } };
}

test("an interrupted rotation leaves a content-free durable marker, and the retry recovers within grace", async (t) => {
  const { dir, credentials, options } = await setup(t);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const marker = await readJson(join(dir, "refresh.json"));
    assert.deepEqual(Object.keys(marker).sort(), ["connection", "generation", "startedAt"]);
    if (++requests === 1) throw Error("transient interruption");
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 });
  });
  assert.equal((await refreshIfNeeded(credentials, options)).payload.state, "refresh-uncertain");
  const calls = await Promise.all([refreshIfNeeded(credentials, options), refreshIfNeeded(credentials, options)]);
  assert.equal(requests, 2);
  assert.ok(calls.every(({ payload }) => payload.state === "signed-in"));
  assert.equal(calls.filter(({ refreshed }) => refreshed).length, 1);
});

test("an expired in-flight marker never replays and invalid_grant is terminal", async (t) => {
  const { dir, credentials, options } = await setup(t);
  await writeJson(join(dir, "refresh.json"), { connection: "id", generation: "initial", startedAt: Date.now() - 60_001 });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return json({ error: "invalid_grant" }, 400); });
  assert.equal((await refreshIfNeeded(credentials, options)).payload.state, "reconnect-needed");
  assert.equal(requests, 0);
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...template, accessExpiresAt: 0, tokenGeneration: "next" }));
  for (let i = 0; i < 2; i++) assert.equal((await refreshIfNeeded(credentials, options)).payload.state, "reconnect-needed");
  assert.equal(requests, 1);
});
