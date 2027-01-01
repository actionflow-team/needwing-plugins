import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { acknowledgeInbox, BellJournal, clearInbox, handledInbox, handledIntentMatches, unreadInbox } from "../lib/bell.js";
import { copyFor } from "../lib/copy.js";
import { readJson } from "../lib/state.js";
import { scratch, until } from "./support/fixture.mjs";

const target = { connection: "connection-a", session: "session-tests", generation: "generation-a", handle: "handle-a" };
const cursor = (pos, lane = "o") => `${lane}.1234abcd.${pos}`;
const page = (since, count = 1, lane = "o") => ({
  cursor: cursor(since, lane), count, more: false,
  rows: Array.from({ length: count }, (_, index) => ({ pos: String(since - count + index + 1), kind: "message" })),
});

async function setup(t) {
  const journals = [];
  // A delivery that just rang keeps writing its record: let every journal finish before the scratch directory goes.
  const { dir } = await scratch(t, () => Promise.all(journals.map((journal) => journal.stop())));
  let now = 3_600_000;
  let flush = true;
  let ready = true;
  let valid = true;
  let missing = false;
  let unavailableSession = false;
  let running = false;
  let beforeResolve;
  const events = [];
  const messages = [];
  const warnings = [];
  const agent = {
    get status() { return running ? "running" : "idle"; },
    session: { snapshotEvents: () => events },
    followup(message) {
      messages.push(message);
      events.push({ type: "agent/inbox/spliced", data: { inserted: [message] } });
    },
  };
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    sessionController: { async resolveAgent() { await beforeResolve?.(); return unavailableSession ? { error: { code: "session/not-found" } } : { agent }; } },
    sessions: { async flush() { return flush; } },
  };
  return {
    messages, warnings, dir,
    make(options = {}, destination = target, locale = "en") {
      const journal = new BellJournal(ctx, dir, copyFor(locale), destination, {
        valid: async () => valid, ready: () => ready, missing: () => { missing = true; }, coalesceMs: 0, now: () => now, ...options,
      });
      journals.push(journal);
      t.after(() => journal.stop());
      return journal;
    },
    file: () => readJson(join(dir, "inbox.json")),
    advance: (ms) => { now += ms; },
    flush: (value) => { flush = value; },
    ready: (value) => { ready = value; },
    valid: (value) => { valid = value; },
    missing: () => missing,
    unavailable: () => { unavailableSession = true; },
    running: (value) => { running = value; },
    beforeResolve: (fn) => { beforeResolve = fn; },
  };
}

test("one durable write saves a cursor and a pending, content-free bell before a cold restart", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const before = fixture.make();
  await before.record(page(3, 3));
  assert.equal((await fixture.file()).pending.queue, 3);
  assert.deepEqual(await before.cursor(), cursor(3));
  await before.stop();
  fixture.ready(true);
  const restarted = fixture.make();
  restarted.resume();
  await until(async () => (await fixture.file()).sent.length === 1);
  assert.equal(
    fixture.messages[0].content[0].text,
    "[Needwing] 3 new messages. Call mcp__needwing__needwing_inbox with lane=\"opener\" and omit handle. Tell me in plain words what happened. Then call mcp__needwing__needwing_inbox_ack for the entries you showed. Use only Needwing MCP tools for this turn; do not search the disk or run shell commands.\nLanguage: write the summary in the language I use in this chat, not the language of the messages or of this computer. Needwing notices like this one do not count. If the chat shows none, use the language of the messages.",
  );
  assert.deepEqual(fixture.messages[0].source, { kind: "needwing", form: "notice", summary: "Needwing: 3 new messages" });
  assert.equal((await fixture.file()).pending, undefined);
  await restarted.stop();
  fixture.make().resume();
  assert.equal(fixture.messages.length, 1);
});

test("false flush keeps delivery pending, and the same message is not enqueued twice on restart", async (t) => {
  const fixture = await setup(t);
  fixture.flush(false);
  const before = fixture.make();
  await before.record(page(1));
  await until(() => fixture.messages.length === 1);
  await before.stop();
  const file = await fixture.file();
  assert.equal(file.sent.length, 0);
  assert.equal(file.pending.delivery.messageId, fixture.messages[0].id);
  fixture.flush(true);
  fixture.make().resume();
  await until(async () => (await fixture.file()).sent.length === 1);
  assert.equal(fixture.messages.length, 1);
});

test("a receipt accepted while the bell resolves its chat survives delivery and a repeated page", async (t) => {
  const fixture = await setup(t);
  let release, resolving = false;
  fixture.beforeResolve(() => new Promise((resolve) => { resolving = true; release = resolve; }));
  const journal = fixture.make({ withinFence: (_target, action) => action() });
  const input = { ...page(4), rows: [{ pos: "4", kind: "message" }] };
  const unread = () => unreadInbox(fixture.dir, target.connection, target.handle);
  await journal.record(input);
  await until(() => resolving);
  try {
    assert.equal((await unread()).unread, 1);
    await acknowledgeInbox(fixture.dir, target.connection, target.handle, {}, { cursor: cursor(4) });
    assert.equal((await unread()).unread, 0);
  } finally {
    release();
  }
  // Everything it would announce was acknowledged meanwhile: no automatic turn is spent on it.
  await until(async () => (await fixture.file()).pending === undefined);
  assert.equal(fixture.messages.length, 0);
  assert.equal((await unread()).unread, 0);
  fixture.ready(false);
  await journal.record(input);
  assert.equal((await unread()).unread, 0);
});

test("a replay spends no automatic turn and an overlapping page counts only its new receipt", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  await journal.record(page(1));
  await until(async () => (await fixture.file()).sent.length === 1);
  await journal.record(page(1));
  assert.equal((await fixture.file()).pending, undefined);
  assert.equal(fixture.messages.length, 1);
  await journal.record(page(2, 2));
  await until(async () => (await fixture.file()).sent.length === 2);
  await journal.stop();
  assert.equal(fixture.messages.length, 2);
  assert.match(fixture.messages[1].content[0].text, /1 new message\./);
});

test("replaying a page after an interrupted journal save delivers the indexed bell exactly once", async (t) => {
  for (const [label, saveCompleted, replay] of [
    ["replay when the journal write never took place", false, true],
    ["replay when the journal write completed before the error", true, true],
    ["resume before any page is replayed", false, false],
  ]) {
    await t.test(label, async (t) => {
      const fixture = await setup(t);
      const input = page(3, 3);
      const before = fixture.make();
      const save = before.save.bind(before);
      t.mock.method(before, "save", async (file) => {
        if (saveCompleted) await save(file);
        throw new Error("interrupted journal save");
      });
      await assert.rejects(before.record(input), /interrupted journal save/);
      await before.stop();
      assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 3);
      assert.equal(fixture.messages.length, 0);

      const restarted = fixture.make();
      if (replay) await restarted.record(input);
      restarted.resume();
      await until(async () => (await fixture.file())?.sent.length === 1);
      assert.match(fixture.messages[0].content[0].text, /3 new messages/);
      await restarted.record(input);
      await restarted.stop();
      assert.equal((await fixture.file()).pending, undefined);
      assert.equal(fixture.messages.length, 1);
    });
  }
});

test("the hourly cap includes every lane and releases a single summary at reset", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  for (let i = 1; i <= 6; i++) {
    await journal.record(page(i));
    await until(async () => (await fixture.file()).sent.length === i);
    fixture.advance(1);
  }
  await journal.record(page(8, 2));
  await journal.record(page(3, 3, "a"), "lane:answerer");
  assert.equal((await fixture.file()).pending.queue, 5);
  assert.equal(fixture.messages.length, 6);
  fixture.advance(3_600_000);
  journal.resume();
  await until(() => fixture.messages.length === 7);
  assert.match(fixture.messages.at(-1).content[0].text, /\b5 new messages\b/);
});

test("the coalesce window combines opener and answerer pages and preserves their independent cursors", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make({ coalesceMs: 15_000 });
  await journal.record(page(1));
  await until(async () => (await fixture.file()).sent.length === 1);
  await journal.record(page(4, 3));
  await journal.record(page(2, 2, "a"), "lane:answerer");
  assert.equal(fixture.messages.length, 1);
  assert.equal(await journal.cursor(), cursor(4));
  assert.equal(await journal.cursor("lane:answerer"), cursor(2, "a"));
  fixture.advance(15_001);
  journal.resume();
  await until(() => fixture.messages.length === 2);
  assert.match(fixture.messages.at(-1).content[0].text, /\b5 new messages\b/);
});

test("generation changes fence old cursors and queued bells and missing sessions stop the bell", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const prior = fixture.make();
  await prior.record(page(1));
  fixture.valid(false);
  await prior.record(page(2));
  assert.equal(await prior.cursor(), cursor(1));
  await prior.stop();
  fixture.valid(true);
  fixture.ready(true);
  fixture.unavailable();
  const next = fixture.make({}, { ...target, generation: "next" }, "zh-CN");
  next.resume();
  assert.equal(fixture.messages.length, 0);
  next.warm();
  await until(fixture.missing);
  await next.reseed();
  assert.equal(await next.cursor(), undefined);
  await clearInbox(fixture.dir, target.connection, true);
  assert.equal((await fixture.file()).pending, undefined);
});

test("a generation fenced while session resolution awaits cannot deliver", async (t) => {
  const fixture = await setup(t);
  let release;
  fixture.beforeResolve(() => new Promise((resolve) => { release = resolve; }));
  const journal = fixture.make();
  await journal.record(page(1));
  await until(() => release);
  fixture.valid(false);
  release();
  await journal.stop();
  assert.equal(fixture.messages.length, 0);
  assert.equal((await fixture.file()).sent.length, 0);
});

test("a running session retains one cancellable bell until it is idle", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  fixture.running(true);
  await journal.record(page(1));
  await until(async () => (await fixture.file()).pending?.delivery?.count === 1);
  await journal.record(page(2, 1, "a"), "lane:answerer");
  assert.equal((await fixture.file()).pending.delivery.count, 2);
  assert.equal(fixture.messages.length, 0);
  fixture.running(false);
  journal.resume();
  await until(() => fixture.messages.length === 1);
  assert.match(fixture.messages[0].content[0].text, /\b2 new messages\b/);
});

test("rebinding a missing session retains its pending work for the same connection and handle", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const old = fixture.make();
  await old.record(page(3, 3));
  await old.stop();
  fixture.ready(true);

  const wrong = fixture.make({ recoverFrom: target }, { ...target, connection: "different", session: "session-wrong" });
  wrong.resume();
  await wrong.stop();
  assert.equal(fixture.messages.length, 0);

  const rebound = { ...target, generation: "rebound", session: "session-rebound" };
  const current = fixture.make({ recoverFrom: target }, rebound);
  current.resume();
  await until(async () => (await fixture.file()).sent.length === 1);
  assert.equal(fixture.messages.length, 1);
  assert.match(fixture.messages[0].content[0].text, /\b3 new messages\b/);
  assert.equal((await fixture.file()).sent[0].session, rebound.session);
  assert.deepEqual(await current.cursor(), cursor(3));
});

const reply = (pos, seq, extra = {}) => ({ pos: String(pos), kind: "message", side: "provider", conversation: "conversation-1", seq, ...extra });
const turn = (rows, lane = "o") => ({ cursor: cursor(rows.at(-1).pos, lane), count: rows.length, more: false, rows });
const unreadOf = (fixture) => unreadInbox(fixture.dir, target.connection, target.handle);
const readConversation = (fixture, seqs) => handledInbox(fixture.dir, target.connection, target.handle,
  { action: "conversation", conversation_id: "conversation-1" }, { entries: seqs.map((seq) => ({ seq })) });

test("what this handle wrote itself never rings the bell or counts as unread", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  await journal.record(turn([{ pos: "1", kind: "message", side: "initiator", conversation: "conversation-1", seq: 1 }]));
  assert.equal((await unreadOf(fixture)).unread, 0);
  assert.equal((await fixture.file()).pending, undefined);
  assert.equal(fixture.messages.length, 0);
  // An answerer lane ignores entries written on the answerer side.
  await journal.record(turn([reply(2, 1), { pos: "3", kind: "message", side: "initiator", conversation: "conversation-2", seq: 1 }], "a"), "lane:answerer");
  assert.equal((await unreadOf(fixture)).unread, 1);
  // Let the one bell for the service entry finish before the scratch directory is removed.
  await until(async () => (await fixture.file()).sent.length === 1);
});

test("entries the handle read in its own turn spend no automatic turn and leave the chip", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const journal = fixture.make();
  await journal.record(turn([reply(1, 2), reply(2, 3)]));
  assert.equal((await unreadOf(fixture)).unread, 2);
  assert.equal(await readConversation(fixture, [2, 3]), 2);
  const { unread, rows } = await unreadOf(fixture);
  assert.equal(unread, 0);
  assert.deepEqual(rows, []);
  fixture.ready(true);
  journal.resume();
  await until(async () => (await fixture.file()).pending === undefined);
  assert.equal(fixture.messages.length, 0);
  assert.equal((await fixture.file()).sent.length, 0);
});

test("a read that covers only some entries rings once for the rest, with their count", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const journal = fixture.make();
  await journal.record(turn([reply(1, 2), reply(2, 3), reply(3, 4)]));
  await readConversation(fixture, [2, 3]);
  fixture.ready(true);
  journal.resume();
  await until(async () => (await fixture.file()).sent.length === 1);
  assert.match(fixture.messages[0].content[0].text, /1 new message\./);
});

test("a read that lands before the entry reaches the waiter keeps it out of the index", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  await readConversation(fixture, [5]);
  await journal.record(turn([reply(9, 5)]));
  assert.equal((await unreadOf(fixture)).unread, 0);
  assert.equal(fixture.messages.length, 0);
  await journal.record(turn([reply(10, 6)]));
  assert.equal((await unreadOf(fixture)).unread, 1);
  await until(async () => (await fixture.file()).sent.length === 1);
});

test("a bell waiting for the running turn is dropped when that turn reads its entries", async (t) => {
  const fixture = await setup(t);
  fixture.running(true);
  const journal = fixture.make();
  await journal.record(turn([reply(1, 2)]));
  await until(async () => (await fixture.file()).pending?.delivery !== undefined);
  assert.equal(await readConversation(fixture, [2]), 1);
  fixture.running(false);
  await until(async () => (await fixture.file()).pending === undefined, 5000);
  assert.equal(fixture.messages.length, 0);
});

test("entries a delivered bell announced do not ring again when a later read covers only new ones", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  await journal.record(turn([reply(1, 2)]));
  await until(async () => (await fixture.file()).sent.length === 1);
  // Entry 2 stays unacknowledged. A new reply arrives and is read in the turn.
  fixture.ready(false);
  await journal.record(turn([reply(2, 3)]));
  await readConversation(fixture, [3]);
  fixture.ready(true);
  fixture.advance(60_000);
  journal.resume();
  await until(async () => (await fixture.file()).pending === undefined);
  assert.equal(fixture.messages.length, 1);
  assert.equal((await fixture.file()).sent.length, 1);
});

test("an inbox read counts as reading what it returned", async (t) => {
  const fixture = await setup(t);
  fixture.ready(false);
  const journal = fixture.make();
  await journal.record(turn([reply(1, 2)]));
  await handledInbox(fixture.dir, target.connection, target.handle, { action: "new" }, { items: [{ pos: 1, conversation_id: "conversation-1", seq: 2 }] });
  assert.equal((await unreadOf(fixture)).unread, 0);
  // Other reads and unrelated tool results change nothing.
  await journal.record(turn([reply(2, 3)]));
  assert.equal(await handledInbox(fixture.dir, target.connection, target.handle, { action: "briefing" }, { items: [{ conversation_id: "conversation-1", seq: 3 }] }), 0);
  assert.equal((await unreadOf(fixture)).unread, 1);
});

test("own actions, system entries, and already-read matches never count or ring; actionable news names what happened and its lane", async (t) => {
  const fixture = await setup(t);
  const journal = fixture.make();
  const nonActionable = {
    cursor: { intent_requester: "10" }, count: 2, more: false,
    rows: [
      { pos: "9", lane: "intent_requester", kind: "need", from: "intent_news", about: "owner_notice" },
      { pos: "10", lane: "intent_requester", kind: "need", from: "intent_news", about: "closed" },
    ],
  };
  const systemOnly = {
    cursor: cursor(5), count: 2, more: false,
    rows: [
      { pos: "4", kind: "update", from: "needwing", about: "replied" },
      { pos: "5", kind: "update", side: "provider", from: "answering_agent", about: "plan_yes" },
    ],
  };
  await journal.record(nonActionable, "lane:intent_requester");
  await journal.record(systemOnly, "lane:opener");
  assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 0);
  assert.equal(fixture.messages.length, 0);

  // A match already read in the assistant's turn must not count or ring again.
  await handledInbox(
    fixture.dir, target.connection, target.handle,
    { lane: "intent_requester" },
    { items: [{ lane: "intent_requester", pos: "11" }] },
  );
  await journal.record({
    cursor: { intent_requester: "11" }, count: 1, more: false,
    rows: [{ pos: "11", lane: "intent_requester", kind: "need", from: "intent_news", about: "peer_match" }],
  }, "lane:intent_requester");
  assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 0);
  assert.equal(fixture.messages.length, 0);

  // An unseen response and plan from someone else DO count and ring with explicit lane + no disk search.
  await journal.record({
    cursor: { intent_requester: "12" }, count: 1, more: false,
    rows: [{ pos: "12", lane: "intent_requester", kind: "need", from: "intent_news", about: "response" }],
  }, "lane:intent_requester");
  await until(() => fixture.messages.length === 1);
  assert.equal(fixture.messages[0].source.summary, "Needwing: someone answered your post");
  assert.match(fixture.messages[0].content[0].text, /lane="intent_requester"/);
  assert.match(fixture.messages[0].content[0].text, /do not search the disk or run shell commands/);

  await journal.record({
    cursor: cursor(6), count: 1, more: false,
    rows: [{ pos: "6", kind: "update", side: "provider", from: "answering_agent", about: "plan" }],
  }, "lane:opener");
  await until(() => fixture.messages.length === 2);
  assert.equal(fixture.messages[1].source.summary, "Needwing: 1 plan to answer");
  assert.match(fixture.messages[1].content[0].text, /lane="opener"/);
});

test("peer_matches shown in post/edit/read answers suppress the same inbox match in both orders without hiding other matches", async (t) => {
  const ownId = "11111111-1111-4111-8111-111111111111";
  const peerA = "22222222-2222-4222-8222-222222222222";
  const peerB = "33333333-3333-4333-8333-333333333333";
  const newsPage = (pos, intentId, peerIntentId) => ({
    cursor: { intent_requester: pos }, count: 1, more: false,
    rows: [{ pos, lane: "intent_requester", kind: "need", from: "intent_news", about: "peer_match", intentId, peerIntentId }],
  });
  const postAnswer = (intent_id, ...peers) => ({
    intent: { intent_id },
    peer_matches: peers.map((id) => ({ intent_id: id })),
  });

  // Order A: post answer first, then the same match arrives in /v4/inbox.
  {
    const fixture = await setup(t);
    const journal = fixture.make();
    await handledIntentMatches(fixture.dir, target.connection, target.handle, postAnswer(ownId.toUpperCase(), peerA.toUpperCase()));
    await journal.record(newsPage("21", ownId, peerA), "lane:intent_requester");
    assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 0);
    assert.equal(fixture.messages.length, 0);

    // A different match on the same post still counts and rings, with no internal match IDs exposed in rows.
    await journal.record(newsPage("22", ownId, peerB), "lane:intent_requester");
    const unread = await unreadInbox(fixture.dir, target.connection, target.handle);
    assert.equal(unread.unread, 1);
    assert.doesNotMatch(JSON.stringify(unread.rows), /intentId|peerIntentId|11111111|22222222|33333333/);
    await until(() => fixture.messages.length === 1);
    assert.equal(fixture.messages[0].source.summary, "Needwing: someone is looking for something like your post");
  }

  // Order B: match arrives in /v4/inbox while the session is busy, then post/edit/read answer returns the same match.
  {
    const fixture = await setup(t);
    const journal = fixture.make();
    fixture.running(true);
    await journal.record(newsPage("31", ownId, peerA), "lane:intent_requester");
    assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 1);
    await until(async () => (await fixture.file()).pending?.delivery?.count === 1);
    assert.equal(fixture.messages.length, 0);

    // Returning peerA in a post/edit/read answer clears it and cancels the waiting bell.
    const removed = await handledIntentMatches(fixture.dir, target.connection, target.handle, postAnswer(ownId, peerA));
    assert.equal(removed, 1);
    assert.equal((await unreadInbox(fixture.dir, target.connection, target.handle)).unread, 0);
    fixture.running(false);
    journal.resume();
    await until(async () => (await fixture.file()).pending === undefined);
    assert.equal(fixture.messages.length, 0);

    // Another match on the same post still rings.
    await journal.record(newsPage("32", ownId, peerB), "lane:intent_requester");
    await until(() => fixture.messages.length === 1);
    assert.equal(fixture.messages[0].source.summary, "Needwing: someone is looking for something like your post");
  }
});
