import assert from "node:assert/strict";
import test from "node:test";
import { NeedwingApi } from "../lib/api.js";
import { PairingError, pairDevice } from "../lib/pairing.js";
import { HANDLE, DROP, KEY, reply, startFakeAf } from "./support/fake-af.mjs";

/** Virtual time: a sleep returns at once and moves the clock. */
function clock() {
  const state = { now: 1_000_000, sleeps: [] };
  return { state, now: () => state.now, sleep: async (ms, signal) => { if (signal?.aborted) throw new Error("aborted"); state.sleeps.push(ms); state.now += ms; } };
}
const pending = () => reply(400, { error: "authorization_pending" });
const tokens = (...answers) => (_call, index) => answers[Math.min(index, answers.length - 1)];
const SUCCESS = reply(200, { access_token: KEY, token_type: "Bearer", device_id: "dev_9", handles: [HANDLE], receiver_generation: 4 });

test("the device flow: kind=watch with the device name and receiver, the code is shown once, and the token is returned", async (t) => {
  const server = await startFakeAf(t, { token: tokens(pending(), pending(), SUCCESS) });
  const c = clock();
  const shown = [];
  const token = await pairDevice({ api: new NeedwingApi({ origin: server.origin }), deviceName: "Work laptop", receiver: "codex-laptop", clock: c, onCode: (code) => shown.push(code) });
  assert.deepEqual(token, { access_token: KEY, device_id: "dev_9", handles: [HANDLE], receiver_generation: 4 });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].user_code, "BCDF-GHJK");
  assert.deepEqual(server.calls.device[0].form, { client_id: "needwing-agent", kind: "watch", device_name: "Work laptop", receiver: "codex-laptop" });
  assert.deepEqual(c.state.sleeps, [5000, 5000, 5000], "polls at the server's interval");
  assert.equal(server.calls.token[0].form.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(server.calls.token[0].form.device_code, "dc_1");
});

test("slow_down raises the interval by 5 s for every later poll", async (t) => {
  const server = await startFakeAf(t, { token: tokens(pending(), reply(400, { error: "slow_down" }), pending(), SUCCESS) });
  const c = clock();
  await pairDevice({ api: new NeedwingApi({ origin: server.origin }), clock: c, onCode: () => undefined });
  assert.deepEqual(c.state.sleeps, [5000, 5000, 10000, 10000]);
});

test("access_denied and expired_token end the pairing with their own code", async (t) => {
  for (const code of ["access_denied", "expired_token"]) {
    const server = await startFakeAf(t, { token: () => reply(400, { error: code }) });
    await assert.rejects(pairDevice({ api: new NeedwingApi({ origin: server.origin }), clock: clock(), onCode: () => undefined }), (error) => error instanceof PairingError && error.code === code);
  }
});

test("a code that is never approved expires on the clock", async (t) => {
  const server = await startFakeAf(t, { token: pending });
  await assert.rejects(pairDevice({ api: new NeedwingApi({ origin: server.origin }), clock: clock(), onCode: () => undefined }), (error) => error instanceof PairingError && error.code === "expired_token");
});

test("a dropped poll is asked again, not treated as an answer", async (t) => {
  const server = await startFakeAf(t, { token: (_call, index) => (index === 0 ? DROP : SUCCESS) });
  const token = await pairDevice({ api: new NeedwingApi({ origin: server.origin }), clock: clock(), onCode: () => undefined });
  assert.equal(token.device_id, "dev_9");
  assert.equal(server.calls.token.length, 2);
});

test("an aborted pairing says so", async (t) => {
  const server = await startFakeAf(t, { token: pending });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pairDevice({ api: new NeedwingApi({ origin: server.origin }), signal: controller.signal, onCode: () => undefined }), (error) => error instanceof PairingError && error.code === "aborted");
});

test("the origin must be https (http only for localhost) and a bare origin", async () => {
  assert.throws(() => new NeedwingApi({ origin: "http://needwing.example" }), /https/);
  assert.throws(() => new NeedwingApi({ origin: "https://needwing.example/path" }), /bare origin/);
  assert.throws(() => new NeedwingApi({ origin: "https://user:pw@needwing.example" }), /bare origin/);
  assert.doesNotThrow(() => new NeedwingApi({ origin: "https://needwing.ai" }));
  assert.doesNotThrow(() => new NeedwingApi({ origin: "http://127.0.0.1:4000" }));
});
