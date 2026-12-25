import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GRANT_KEY, grantRecord } from "../lib/grant.js";
import { parsePage, runWaiter } from "../lib/waiter.js";
import { json, MemoryCredentials, scratch, until } from "./support/fixture.mjs";

const origin = "https://127.0.0.1:4567";
const sample = {
  accessToken: "synthetic", refreshToken: "synthetic-refresh", accessExpiresAt: Date.now() + 60_000,
  clientId: "needwing-agent", origin, resource: origin + "/mcp",
  connectionId: "connection", accountLevel: "verified", scope: "research engage", state: "signed-in",
};

async function setup(t, overrides = {}) {
  const { dir } = await scratch(t);
  const abort = new AbortController();
  const credentials = new MemoryCredentials();
  await credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...sample, ...overrides }));
  let cursor;
  const pages = [];
  const stops = [];
  let reseeds = 0;
  return {
    abort, credentials, pages, stops,
    reseeds: () => reseeds,
    async options() {
      return {
        credentials, dir, origin, connection: sample.connectionId, lane: "opener", signal: abort.signal,
        loadCursor: async () => cursor,
        onPage: async (page) => { cursor = page.cursor; pages.push(page); },
        onReseed: async () => { reseeds++; cursor = undefined; },
        onStopped: (reason) => { stops.push(reason); abort.abort(); },
        onRefreshing: () => {}, onAuthState: () => {},
      };
    },
  };
}

const cursor = (n) => `o.1234abcd.${n}`;
const conversation = (n, extras = {}) => ({ lane: "opener", next: cursor(n), items: [], ...extras });

test("the Intent lane keeps its own decimal cursor and news", () => {
  const result = parsePage({ intent_news: {
    items: [{ lane: "intent_requester", pos: "9223372036854775807" }],
    next_cursor: { intent_requester: "9223372036854775807", extra: "9" }, has_more: true,
  } }, "intent_requester");
  assert.deepEqual(result.cursor, { intent_requester: "9223372036854775807" });
  assert.equal(result.count, 1);
  assert.equal(result.more, true);
  assert.throws(() => parsePage(conversation(1), "answerer"), /Invalid Needwing/);
});

test("the opener waiter passes opaque cursors unchanged, and restarts at the bookmark on stale_cursor", async (t) => {
  const fixture = await setup(t);
  const calls = [];
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push([Object.fromEntries(url.searchParams), request.headers.get("Needwing-Handle")]);
    switch (calls.length) {
      case 1: return json(conversation(4, { has_more: true }));
      case 2: return json({ error: { code: "stale_cursor" } }, 409);
      case 3: return json(conversation(1));
      default:
        await wait(30_000, undefined, { signal: request.signal }).catch(() => { aborted = true; });
        return json(conversation(1));
    }
  });
  const done = runWaiter({ ...await fixture.options(), handle: "a-saved-agent" });
  await until(() => calls.length === 4);
  fixture.abort.abort();
  await done;
  assert.equal(aborted, true);
  assert.equal(fixture.reseeds(), 1);
  assert.equal(fixture.pages.length, 2);
  assert.deepEqual(calls.map(([params]) => params.after), [undefined, cursor(4), undefined, cursor(1)]);
  assert.deepEqual(calls.map(([params]) => params.wait_ms), ["0", "0", "0", "20000"]);
  assert.ok(calls.every(([params, handle]) => params.lane === "opener" && handle === "a-saved-agent"
    && Object.keys(params).every((key) => ["lane", "after", "wait_ms", "limit"].includes(key))));
});

test("answerer waits select the answerer lane and stop on removal", async (t) => {
  const fixture = await setup(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push([Object.fromEntries(url.searchParams), request.headers.get("Needwing-Handle")]);
    return calls.length === 1 ? json({ lane: "answerer", next: "a.abc12345.2", items: [] })
      : json({ error: { code: "handle_removed" } }, 410);
  });
  await runWaiter({ ...await fixture.options(), handle: "selected-agent", lane: "answerer" });
  assert.deepEqual(calls[1], [{ lane: "answerer", after: "a.abc12345.2", wait_ms: "55000", limit: "100" }, "selected-agent"]);
  assert.deepEqual(fixture.stops, ["handleRemoved"]);
});

test("bare inbox 401 refreshes once and a later sign-in resumes the waiter after a refused refresh", async (t) => {
  const fixture = await setup(t);
  let requests = 0;
  let rotations = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname === "/oauth/token") {
      rotations++;
      return json({ error: "invalid_grant" }, 400);
    }
    if (++requests === 1) return json({}, 401);
    fixture.abort.abort();
    return json(conversation(3));
  });
  const done = runWaiter(await fixture.options());
  await until(async () => (await fixture.credentials.readRecord(GRANT_KEY)).payload.state === "reconnect-needed");
  await fixture.credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...sample, accessToken: "replacement" }));
  await done;
  assert.equal(rotations, 1);
  assert.equal(requests, 2);
});

test("Intent polling sends its position map without a conversation cursor", async (t) => {
  const fixture = await setup(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(Object.fromEntries(url.searchParams));
    if (calls.length === 2) fixture.abort.abort();
    return json({ intent_news: { items: [], next_cursor: { intent_requester: "7" } } });
  });
  await runWaiter({ ...await fixture.options(), handle: "selected-agent", lane: "intent_requester",
    loadCursor: async () => ({ intent_requester: "7" }) });
  assert.deepEqual(calls, [
    { lane: "intent_requester", cursor: '{"intent_requester":"7"}', wait_ms: "0", limit: "100" },
    { lane: "intent_requester", cursor: '{"intent_requester":"7"}', wait_ms: "20000", limit: "100" },
  ]);
});
