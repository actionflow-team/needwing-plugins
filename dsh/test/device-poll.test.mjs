import assert from "node:assert/strict";
import test from "node:test";
import { interpretDevicePoll } from "../lib/device-poll.js";

test("a pending poll keeps the current interval", () => {
  assert.deepEqual(interpretDevicePoll(400, { error: "authorization_pending" }, 5), { kind: "pending", intervalSeconds: 5 });
});

test("slow_down adopts the server interval", () => {
  assert.deepEqual(interpretDevicePoll(400, { error: "slow_down", interval: 10 }, 5), { kind: "slow-down", intervalSeconds: 10 });
});

test("denial and expiry are terminal and carry no code", () => {
  assert.deepEqual(interpretDevicePoll(400, { error: "access_denied" }, 5), { kind: "denied" });
  assert.deepEqual(interpretDevicePoll(400, { error: "expired_token" }, 5), { kind: "expired" });
});

test("a 200 is a token response", () => {
  assert.deepEqual(interpretDevicePoll(200, { token_type: "Bearer" }, 5), { kind: "tokens" });
});
