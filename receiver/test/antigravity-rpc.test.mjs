import assert from "node:assert/strict";
import test from "node:test";
import { ConnectionClosedError, RpcError, RpcPeer, RpcTimeoutError } from "../lib/acp/rpc.js";
import { FakeAgy, sleep, waitFor } from "./support/fake-agy.mjs";

const peerFor = (fake, handlers = {}) =>
  new RpcPeer(fake, { notification: handlers.notification ?? (() => undefined), request: handlers.request ?? (() => ({})) }, handlers.options);

test("rpc: answers requests, maps error objects, and times out one request without ending the connection", async () => {
  const fake = new FakeAgy({
    ping: () => ({ pong: true }),
    boom: () => { throw Object.assign(new Error("nope"), { code: -32002 }); },
    slow: () => new Promise(() => undefined),
  });
  const peer = peerFor(fake);
  assert.deepEqual(await peer.request("ping", {}), { pong: true });
  await assert.rejects(peer.request("boom", {}), (e) => e instanceof RpcError && e.code === -32002);
  await assert.rejects(peer.request("slow", {}, 30), (e) => e instanceof RpcTimeoutError);
  assert.deepEqual(await peer.request("ping", {}), { pong: true }, "still usable");
  peer.close();
});

test("rpc: a line that is not JSON is ignored, one message may arrive in pieces, several in one chunk", async () => {
  const seen = [];
  const fake = new FakeAgy({});
  const peer = peerFor(fake, { notification: (method, params) => seen.push([method, params]) });
  fake.stdout.write("not json at all\n");
  fake.stdout.write('{"jsonrpc":"2.0","method":"a","params":1}\n{"jsonrpc":"2.0",');
  fake.stdout.write('"method":"b","params":2}\n');
  await waitFor(() => seen.length === 2, 500, "two notifications");
  assert.deepEqual(seen, [["a", 1], ["b", 2]]);
  peer.close();
});

test("rpc: requests from the host get the handler's result, an RpcError's code, or a generic internal error", async () => {
  const fake = new FakeAgy({});
  const peer = peerFor(fake, {
    request: (method) => {
      if (method === "ok") return { fine: 1 };
      if (method === "refuse") throw new RpcError(-32601, "Method not found");
      throw new Error("secret detail that must not be echoed");
    },
  });
  const ok = await fake.ask("ok", {});
  const refuse = await fake.ask("refuse", {});
  const crash = await fake.ask("bug", {});
  assert.deepEqual(ok.result, { fine: 1 });
  assert.equal(refuse.error.code, -32601);
  assert.equal(crash.error.code, -32603);
  assert.equal(crash.error.message, "Internal error");
  peer.close();
});

test("rpc: when the child exits, pending requests reject and onClose fires once", async () => {
  const fake = new FakeAgy({ hang: () => new Promise(() => undefined) });
  const peer = peerFor(fake);
  let closed = 0;
  peer.onClose(() => closed++);
  const pending = peer.request("hang", {});
  await sleep(10);
  fake.crash();
  await assert.rejects(pending, (e) => e instanceof ConnectionClosedError);
  await assert.rejects(peer.request("again", {}), (e) => e instanceof ConnectionClosedError);
  assert.throws(() => peer.notify("x"), (e) => e instanceof ConnectionClosedError);
  peer.onClose(() => closed++); // already closed: called at once
  assert.equal(closed, 2);
});

test("rpc: a line longer than the limit ends the connection and kills the child", async () => {
  const fake = new FakeAgy({});
  const peer = peerFor(fake, { options: { maxLineBytes: 64 } });
  fake.stdout.write("x".repeat(200));
  await waitFor(() => peer.closed, 500, "close on oversize line");
  assert.ok(fake.killed.includes("SIGKILL"));
});

test("rpc: close is idempotent and escalates from SIGTERM", async () => {
  const fake = new FakeAgy({});
  fake.kill = (signal) => {
    fake.killed.push(signal); // ignores SIGTERM
    if (signal === "SIGKILL") queueMicrotask(() => fake.exit(null, signal));
    return true;
  };
  const peer = peerFor(fake);
  peer.close(30);
  peer.close(30);
  await waitFor(() => fake.exited, 500, "killed");
  assert.deepEqual(fake.killed, ["SIGTERM", "SIGKILL"]);
});
