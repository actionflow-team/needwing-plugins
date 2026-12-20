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
        credentials, dir, origin, connection: sample.connectionId, signal: abort.signal,
        loadCursor: async () => cursor,
        onPage: async (page) => { cursor = page.cursor; pages.push(page); },
        onReseed: async () => { reseeds++; cursor = undefined; },
        onStopped: (reason) => { stops.push(reason); abort.abort(); },
        onRefreshing: () => {}, onAuthState: () => {},
      };
    },
  };
}

test("the mixed page merges typed Need lanes and discovers up to three provider mailboxes", () => {
  const prior = { since: 1, need: { intent_requester: "11" } };
  const result = parsePage({
    next_pos: 2, items: [{}], has_more: false,
    intent_news: { items: [{ lane: "intent_requester" }], next_cursor: { intent_requester: "9223372036854775807", extra: "9" }, has_more: true },
    answering_mailboxes: ["provider-a", "provider-b", "provider-a", "provider-c", "provider-d"].map((provider_external_id) => ({ provider_external_id })),
  }, prior);
  assert.deepEqual(result, {
    cursor: { since: 2, need: { intent_requester: "9223372036854775807" } },
    count: 2, more: true, mailboxes: ["provider-a", "provider-b", "provider-c"],
  });
  assert.deepEqual(parsePage({ next_pos: 1, items: [], has_more: false }), {
    cursor: { since: 1, need: {} }, count: 0, more: false, mailboxes: [],
  });
});

test("seeds, drains, reseeds on 422, and aborts an in-flight mixed wait with the lane cursor, as the chosen Agent", async (t) => {
  const fixture = await setup(t);
  const paths = [];
  const params = [];
  let aborted = false;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    paths.push(url.search);
    params.push({ wait: url.searchParams.get("wait_ms"), agent: request.headers.get("Needwing-Agent") });
    switch (paths.length) {
      case 1: return json({ next_pos: 1, items: [{}], has_more: true });
      case 2: return json({ error: { details: { field: "since_pos" } } }, 422);
      case 3: return json({ next_pos: 1, items: [] });
      default:
        await wait(30_000, undefined, { signal: request.signal }).catch(() => { aborted = true; });
        return json({ next_pos: 1, items: [] });
    }
  });
  const done = runWaiter({ ...await fixture.options(), agent: "a-saved-agent" });
  await until(() => paths.length === 4);
  fixture.abort.abort();
  await done;
  assert.equal(aborted, true);
  assert.equal(fixture.reseeds(), 1);
  assert.equal(fixture.pages.length, 2);
  assert.match(paths[0], /from=bookmark/);
  assert.match(paths[1], /since_pos=1/);
  assert.match(paths[2], /from=bookmark/);
  assert.equal(params[1].wait, "0");
  assert.equal(params[3].wait, "20000");
  // The lane cursor rides the two requests that continue a read; the two that start from the bookmark carry none.
  assert.deepEqual(paths.map((path) => path.includes("cursor")), [false, true, false, true]);
  assert.ok(params.every(({ agent }) => agent === "a-saved-agent"));
});

test("provider waits name the mailbox, act as the chosen verified Agent, and stop on removal", async (t) => {
  const fixture = await setup(t, { accountLevel: "verified" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push([Object.fromEntries(url.searchParams), request.headers.get("Needwing-Agent")]);
    return calls.length === 1 ? json({ next_pos: 2, items: [] }) : json({ error: { code: "agent_removed" } }, 410);
  });
  await runWaiter({ ...await fixture.options(), agent: "selected-agent", mailbox: "provider-a" });
  assert.equal(calls[1][0].provider_external_id, "provider-a");
  assert.equal(calls[1][0].wait_ms, "55000");
  assert.equal(calls[1][0].cursor, undefined);
  assert.equal(calls[1][1], "selected-agent");
  assert.deepEqual(fixture.stops, ["agentRemoved"]);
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
    return json({ next_pos: 3, items: [] });
  });
  const done = runWaiter(await fixture.options());
  await until(async () => (await fixture.credentials.readRecord(GRANT_KEY)).payload.state === "reconnect-needed");
  await fixture.credentials.modifyRecord(GRANT_KEY, async () => grantRecord({ ...sample, accessToken: "replacement" }));
  await done;
  assert.equal(rotations, 1);
  assert.equal(requests, 2);
});

test("a resumed mixed cursor discovers mailboxes immediately before the product long wait", async (t) => {
  const fixture = await setup(t, { accountLevel: "verified" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push([url.searchParams.get("since_pos"), url.searchParams.get("wait_ms")]);
    if (calls.length === 2) fixture.abort.abort();
    return json({ next_pos: 7, items: [], answering_mailboxes: [{ provider_external_id: "provider-a" }] });
  });
  await runWaiter({ ...await fixture.options(), agent: "selected-agent",
    loadCursor: async () => ({ since: 7, need: { intent_requester: "2" } }),
  });
  assert.deepEqual(calls, [["7", "0"], ["7", "20000"]]);
  assert.deepEqual(fixture.pages[0].mailboxes, ["provider-a"]);
});
