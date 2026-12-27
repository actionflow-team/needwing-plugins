import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ContextFormed, UserMessage } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/dsh-llm/message";
import { SessionId } from "@deepseek-ai/dsh-session";
import { object } from "./connect.js";
import { conversationCursor, type InboxRow } from "./gui-state.js";
import {
  clearIndexConnection, clearIndexMailbox, InboxProjection, indexAcknowledgment, indexBellDelivered, indexedBellCount, indexedBellUnread,
  indexHandled, indexHandledMatches, indexInboxPage, migrateInboxIndex, pruneNonActionable, retireLegacyConversationBuckets, type BellUnreadDetails,
} from "./inbox-index.js";
import type { Copy } from "./copy.js";
import { readJson, writeJson } from "./state.js";
import type { Cursor, Page } from "./waiter.js";

export const HOUR = 3_600_000;
export const CAP = 6;
const RETRY_MS = 1_000;

declare module "@deepseek-ai/dsh-llm/message" {
  interface MessageSourceMap {
    needwing: { kind: "needwing"; renewSignIn?: true } & ContextFormed;
  }
}

export interface BellTarget {
  connection: string;
  generation: string;
  session: string;
  handle?: string;
}

/** A target as 0.4.x wrote it: the handle's id was stored as `agent`. */
export function savedTarget<T extends BellTarget | undefined>(saved: T): T {
  if (!saved || !("agent" in saved)) return saved;
  const { agent, ...target } = saved as BellTarget & { agent?: string };
  return { ...target, handle: target.handle ?? agent } as T;
}

interface Delivery {
  target: BellTarget;
  count: number;
  /** The newest indexed row this bell covers; a read or acknowledgment that clears all of them drops the bell. */
  upto?: number;
  details?: Pick<BellUnreadDetails, "lanes" | "messages" | "plans" | "matches" | "responses">;
  messageId?: UserMessage["id"];
}

interface Activity {
  target: BellTarget;
  queue: number;
  delivery?: Delivery;
}

interface Journal {
  cursors: Record<string, Cursor>;
  pending?: Activity;
  indexed?: { connection: string; generation: string; count: number };
  unread?: Record<string, InboxRow[]>;
  acknowledged?: Record<string, string>;
  sent: { session: string; at: number }[];
}

interface BellOptions {
  valid(target: BellTarget): Promise<boolean>;
  ready(): boolean;
  recoverFrom?: BellTarget;
  withinFence?(target: BellTarget, action: () => Promise<void>): Promise<void>;
  missing(): void;
  coalesceMs: number;
  autoReply?: boolean;
  now?: () => number;
}

type ResolvedAgent = Extract<Awaited<ReturnType<Context["sessionController"]["resolveAgent"]>>, { agent: unknown }>["agent"];

export function hasFollowup(agent: ResolvedAgent, messageId: UserMessage["id"]): boolean {
  return agent.session.snapshotEvents().some((event) =>
    (event.type === "user/message" && event.data.id === messageId)
    || (event.type === "agent/inbox/spliced" && event.data.inserted.some((entry) => entry.id === messageId)),
  );
}

/** Return true once this follow-up is durably queued, including on retry. */
export async function enqueueFollowup(
  ctx: Context, agent: ResolvedAgent, notice: { text: string; summary: string; renewSignIn?: true },
  messageId: UserMessage["id"] | undefined,
  beforeEnqueue: (id: UserMessage["id"]) => Promise<boolean>,
  afterAccept?: (id: UserMessage["id"]) => Promise<void>,
): Promise<boolean> {
  const found = messageId && hasFollowup(agent, messageId);
  if (!found) {
    if (agent.status === "running") return false;
    const { text, summary, renewSignIn } = notice;
    const message = createUserMessage({
      content: [{ type: "text", text }],
      source: { kind: "needwing", form: "notice", summary, ...(renewSignIn ? { renewSignIn } : {}) },
    });
    const id = messageId ?? message.id;
    if (!await beforeEnqueue(id)) return false;
    agent.followup(Object.freeze({ ...message, id }));
    await afterAccept?.(id);
  } else {
    await afterAccept?.(messageId!);
  }
  return ctx.sessions.flush(agent.session);
}

export class BellJournal {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly path: string;
  private timer?: ReturnType<typeof setTimeout>;
  private warming?: ReturnType<Context["sessionController"]["resolveAgent"]>;
  private warmSession?: string;
  private readonly clock: () => number;

  constructor(
    private readonly ctx: Context,
    private readonly dir: string,
    private readonly copy: Copy,
    private readonly target: BellTarget,
    private readonly options: BellOptions,
  ) {
    this.path = join(dir, "inbox.json");
    this.clock = options.now ?? Date.now;
  }

  /** Bind the cold session while the independent bookmark request is in flight. */
  warm(): void {
    this.warmSession = this.target.session;
    const resolving = this.ctx.sessionController.resolveAgent(SessionId(this.target.session));
    this.warming = resolving;
    void resolving.then((result) => {
      if ("error" in result && object(result.error).code === "session/not-found") this.options.missing();
    }).catch(() => undefined).finally(() => {
      if (this.warming === resolving) this.warming = undefined;
    });
  }

  async cursor(mailbox?: string): Promise<Cursor | undefined> {
    return (await this.load()).cursors[this.cursorKey(mailbox)];
  }

  record(page: Page, mailbox?: string): Promise<void> {
    return this.serial(() => this.withinFence(async () => {
      const file = await this.load();
      const autoReply = this.options.autoReply !== false;
      const recovered = autoReply && this.recoverPending(file);
      // Save work from the previous generation before the index can replace its counter.
      if (recovered) await this.save(file);
      const key = this.cursorKey(mailbox);
      const changed = JSON.stringify(file.cursors[key]) !== JSON.stringify(page.cursor);
      const { connection, handle, generation } = this.target;
      const projection = conversationCursor(page.cursor)?.bucket ?? "";
      const { added, bellCount } = indexInboxPage(this.dir, connection, handle, projection, page.rows ?? [], autoReply ? generation : undefined);
      const staged = this.stageIndexed(file, this.target, bellCount);
      if (changed || added || staged) {
        file.cursors[key] = page.cursor;
        await this.save(file);
      } else if (!recovered) return;
      this.resume();
    }));
  }

  reseed(mailbox?: string): Promise<void> {
    return this.serial(() => this.withinFence(async () => {
      const file = await this.load();
      const key = this.cursorKey(mailbox);
      const oldBucket = conversationCursor(file.cursors[key])?.bucket;
      delete file.cursors[key];
      if (oldBucket) clearIndexMailbox(this.dir, this.target.connection, this.target.handle, oldBucket);
      await this.save(file);
    }));
  }

  resume(): void { if (this.options.autoReply !== false) this.schedule(); }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    await this.chain;
    clearTimeout(this.timer);
  }

  private schedule(delay = 0): void {
    if (this.timer && delay > 0) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.serial(() => this.deliver()).catch(() => {
        this.ctx.logger.warn("Needwing bell delivery will retry");
        this.schedule(RETRY_MS);
      });
    }, delay);
    this.timer.unref();
  }

  private async deliver(): Promise<void> {
    const target = this.target;
    let prepared = false;
    await this.withinFence(async () => {
      const file = await this.load();
      const recovered = this.recoverPending(file);
      const staged = this.stageIndexed(file, target, indexedBellCount(this.dir, target.connection, target.generation));
      if (recovered || staged) await this.save(file);
      const pending = file.pending;
      if (!pending || !sameTarget(pending.target, target)) return;
      if (!this.options.ready()) { this.schedule(RETRY_MS); return; }
      // Nothing left to tell: the handle read it all in its own turn, or the person acknowledged it.
      if (!pending.delivery && pending.queue > 0 && indexedBellUnread(this.dir, target.connection).count <= 0) {
        delete file.pending;
        await this.save(file);
        return;
      }
      const now = this.clock();
      file.sent = file.sent.filter(({ at }) => at > now - HOUR);
      const times = file.sent.filter(({ session }) => session === target.session).map(({ at }) => at);
      const next = Math.max(times.length >= CAP ? times[0]! + HOUR : now, (times.at(-1) ?? 0) + this.options.coalesceMs);
      if (!pending.delivery && next > now) { this.schedule(next - now); return; }
      if (!pending.delivery) {
        if (pending.queue <= 0) return;
        const unread = indexedBellUnread(this.dir, target.connection);
        pending.delivery = {
          target,
          count: Math.max(1, Math.min(pending.queue, unread.count)),
          upto: unread.upto,
          details: pickBellDetails(unread),
        };
        pending.queue = 0;
        await this.save(file);
      }
      prepared = true;
    });
    if (!prepared || !await this.options.valid(target)) return;
    const resolution = await (this.warmSession === target.session && this.warming
      ? this.warming : this.ctx.sessionController.resolveAgent(SessionId(target.session)));
    if ("error" in resolution) {
      if (object(resolution.error).code === "session/not-found") this.options.missing();
      else this.schedule(RETRY_MS);
      return;
    }
    await this.withinFence(async () => {
      // Resolving a chat can wait while another chat acknowledges inbox
      // positions. Reload under their shared lock before every delivery write.
      const file = await this.load();
      const pending = file.pending;
      const delivery = pending?.delivery;
      if (!pending || !delivery || !sameTarget(pending.target, target)) return;
      const now = this.clock();
      file.sent = file.sent.filter(({ at }) => at > now - HOUR);
      const { agent } = resolution;
      const unread = !delivery.messageId ? indexedBellUnread(this.dir, target.connection) : undefined;
      if (!delivery.messageId && unread && delivery.upto !== undefined && indexedBellUnread(this.dir, target.connection, delivery.upto).count <= 0) {
        // Read while this bell waited for the turn to end.
        delete pending.delivery;
        if (!pending.queue) delete file.pending;
        await this.save(file);
        if (file.pending) this.schedule();
        return;
      }
      // Keep a single pending bell in the journal until the session can start it.
      // A fenced pending bell therefore never sits in the host's next-turn queue.
      const details = delivery.messageId ? delivery.details : pickBellDetails(unread!);
      if (!delivery.messageId && unread) {
        delivery.upto = unread.upto;
        delivery.details = details;
      }
      const notice = formatBellNotice(this.copy, delivery.count, details);
      const flushed = await enqueueFollowup(this.ctx, agent, notice, delivery.messageId, async (id) => {
        if (!delivery.messageId) {
          delivery.messageId = id;
          await this.save(file);
        }
        return this.options.valid(target);
      });
      if (!flushed) { this.schedule(RETRY_MS); return; }
      file.sent.push({ session: target.session, at: this.clock() });
      if (delivery.upto !== undefined) indexBellDelivered(this.dir, target.connection, delivery.upto);
      delete pending.delivery;
      if (!pending.queue) delete file.pending;
      await this.save(file);
      if (file.pending) this.schedule();
    });
  }

  private async withinFence(action: () => Promise<void>): Promise<void> {
    if (this.options.withinFence) await this.options.withinFence(this.target, action);
    else if (await this.options.valid(this.target)) await action();
  }

  /** Save the SQLite watermark in the same JSON write as the work it adds. */
  private stageIndexed(file: Journal, target: BellTarget, count: number): boolean {
    const indexed = file.indexed;
    const previous = indexed?.connection === target.connection && indexed.generation === target.generation ? indexed.count : 0;
    const added = count - previous;
    if (added <= 0) return false;
    file.indexed = { connection: target.connection, generation: target.generation, count };
    if (!sameTarget(file.pending?.target, target)) file.pending = { target, queue: 0 };
    const pending = file.pending!;
    if (pending.delivery && !pending.delivery.messageId) pending.delivery.count += added;
    else pending.queue += added;
    return true;
  }

  private recoverPending(file: Journal): boolean {
    const old = this.options.recoverFrom;
    if (!old || old.connection !== this.target.connection || old.handle !== this.target.handle) return false;
    this.stageIndexed(file, old, indexedBellCount(this.dir, old.connection, old.generation));
    const pending = file.pending;
    if (!pending || !sameTarget(pending.target, old)) return false;
    file.pending = { target: this.target, queue: pending.queue + (pending.delivery?.count ?? 0) };
    return true;
  }

  private cursorKey(mailbox?: string): string {
    const { connection, handle } = this.target;
    return inboxKey(connection, handle, mailbox);
  }

  private load(): Promise<Journal> {
    return readJson<Journal>(this.path).then((file) => {
      const { pending } = file ?? {};
      if (pending) {
        pending.target = savedTarget(pending.target);
        if (pending.delivery) pending.delivery.target = savedTarget(pending.delivery.target);
      }
      return file ?? { cursors: {}, sent: [] };
    });
  }

  private save(file: Journal): Promise<void> { return writeJson(this.path, file, true); }

  private serial(action: () => Promise<void>): Promise<void> {
    const run = this.chain.then(action);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

export async function clearInbox(dir: string, connection: string, clearCursors: boolean): Promise<void> {
  const path = join(dir, "inbox.json");
  const file = await readJson<Journal>(path);
  if (clearCursors) clearIndexConnection(dir, connection);
  if (!file) return;
  if (file.pending?.target.connection === connection) delete file.pending;
  if (clearCursors) {
    if (file.indexed?.connection === connection) delete file.indexed;
    for (const key of Object.keys(file.cursors)) {
      if (JSON.parse(key)[0] === connection) delete file.cursors[key];
    }
  }
  await writeJson(path, file, true);
}

function sameTarget(a: BellTarget | undefined, b: BellTarget): boolean {
  return !!a && a.connection === b.connection && a.handle === b.handle && a.generation === b.generation && a.session === b.session;
}

function inboxKey(connection: string, handle?: string, mailbox?: string): string {
  return JSON.stringify([connection, handle ?? "", mailbox ?? ""]);
}

/** Import legacy unread metadata once under the grant lock. */
export async function migrateUnreadInbox(dir: string): Promise<void> {
  const path = join(dir, "inbox.json");
  const old = await readJson<Journal>(path);
  if (old && (old.unread || old.acknowledged)) {
    const { unread, acknowledged, ...journal } = old;
    migrateInboxIndex(dir, unread ?? {}, acknowledged ?? {});
    await writeJson(path, journal, true);
  }
  retireLegacyConversationBuckets(dir);
  pruneNonActionable(dir);
}

export async function unreadInbox(dir: string, connection: string, handle?: string) {
  const reader = new InboxProjection(dir);
  try { return reader.read(connection, handle); }
  finally { reader.close(); }
}

/**
 * Called under the grant lock after a conversation or inbox read: those entries were read in the handle's own turn, so
 * they stay out of the bell and the unread chip. Reads nothing from the body, only ids and positions.
 */
export async function handledInbox(
  dir: string, connection: string, handle: string | undefined, args: Record<string, unknown>, result: unknown,
): Promise<number> {
  const structured = object(result);
  const reads: { conversation: string; seq: number }[] = [];
  const news: { lane: string; pos: string }[] = [];
  const add = (conversation: unknown, seq: unknown) => {
    if (typeof conversation === "string" && /^[\w-]{1,64}$/.test(conversation)
      && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) reads.push({ conversation, seq });
  };
  const addNews = (item: unknown) => {
    const entry = object(item);
    if (entry.lane === "intent_requester" && typeof entry.pos === "string" && /^[1-9]\d{0,18}$/.test(entry.pos)) {
      news.push({ lane: "intent_requester", pos: entry.pos });
    }
  };
  if (args.action === "conversation") {
    const id = typeof args.conversation_id === "string" ? args.conversation_id : object(structured.conversation).id;
    for (const entry of Array.isArray(structured.entries) ? structured.entries.slice(0, 500) : []) add(id, object(entry).seq);
  } else if (args.action === undefined || args.action === "new" || args.action === "headlines") {
    const isNewsLane = args.lane === "intent_requester" || structured.lane === "intent_requester";
    for (const item of Array.isArray(structured.items) ? structured.items.slice(0, 500) : []) {
      if (isNewsLane) addNews(item);
      else add(object(item).conversation_id, object(item).seq);
    }
    for (const item of Array.isArray(object(structured.intent_news).items) ? (object(structured.intent_news).items as unknown[]).slice(0, 500) : []) {
      addNews(item);
    }
  }
  return indexHandled(dir, connection, handle, reads, news);
}

const MATCH_ID = /^[\w-]{1,64}$/;

/**
 * Called under the grant lock after an Intent post, edit, publish, or read returns `peer_matches`: records each
 * `(own intent_id, peer intent_id)` pair for this connection and handle so the same match arriving via `/v4/inbox`
 * does not count or ring. It stays readable in the inbox because nothing is acknowledged on the server.
 */
export async function handledIntentMatches(
  dir: string, connection: string, handle: string | undefined, result: unknown,
): Promise<number> {
  const structured = object(result);
  const peers = structured.peer_matches;
  if (!Array.isArray(peers) || !peers.length) return 0;
  const ownId = object(structured.intent).intent_id;
  const fallbackOwn = typeof ownId === "string" && MATCH_ID.test(ownId) ? ownId.toLowerCase() : undefined;
  const matches: { intentId: string; peerIntentId: string }[] = [];
  for (const item of peers.slice(0, 500)) {
    const peer = object(item);
    const peerId = peer.intent_id;
    const itemOwn = peer.own_intent_id;
    const intentId = typeof itemOwn === "string" && MATCH_ID.test(itemOwn) ? itemOwn.toLowerCase() : fallbackOwn;
    if (intentId && typeof peerId === "string" && MATCH_ID.test(peerId)) {
      matches.push({ intentId, peerIntentId: peerId.toLowerCase() });
    }
  }
  return indexHandledMatches(dir, connection, handle, matches);
}

function pickBellDetails(
  unread: BellUnreadDetails,
): Pick<BellUnreadDetails, "lanes" | "messages" | "plans" | "matches" | "responses"> | undefined {
  if (!unread.count) return undefined;
  return {
    lanes: unread.lanes,
    messages: unread.messages,
    plans: unread.plans,
    matches: unread.matches,
    responses: unread.responses,
  };
}

function formatBellNotice(
  copy: Copy,
  count: number,
  details?: Pick<BellUnreadDetails, "lanes" | "messages" | "plans" | "matches" | "responses">,
): { text: string; summary: string } {
  if (!details || !details.lanes.length) {
    return count === 1
      ? { text: copy("bellOne"), summary: copy("bellOneSummary") }
      : { text: copy("bell", { count }), summary: copy("bellSummary", { count }) };
  }
  const { lanes, messages, plans, matches, responses } = details;
  const parts: string[] = [];
  if (messages === 1) parts.push(copy("bellPartMessageOne"));
  else if (messages > 1) parts.push(copy("bellPartMessageMany", { count: messages }));
  if (plans === 1) parts.push(copy("bellPartPlanOne"));
  else if (plans > 1) parts.push(copy("bellPartPlanMany", { count: plans }));
  if (responses === 1) parts.push(copy("bellPartResponseOne"));
  else if (responses > 1) parts.push(copy("bellPartResponseMany", { count: responses }));
  if (matches === 1) parts.push(copy("bellPartMatchOne"));
  else if (matches > 1) parts.push(copy("bellPartMatchMany", { count: matches }));
  const what = parts.length ? parts.join(copy("bellListSep")) : String(count);
  const summary = copy("bellSummaryWhat", { what });
  const readStep = lanes.length === 1
    ? copy("bellReadLane", { lane: lanes[0]! })
    : copy("bellReadLanes", { lanes: lanes.join(", ") });
  const ackStep = lanes.includes("intent_requester") ? copy("bellAckNews") : copy("bellAckConversations");
  return {
    summary,
    text: copy("bellPrompt", { what, readStep, ackStep }),
  };
}

/** Called under the grant lock when the server accepts an acknowledgment. */
export async function acknowledgeInbox(
  dir: string, connection: string, handle: string | undefined, args: Record<string, unknown>, result: unknown,
): Promise<void> {
  const { cursor, pos } = object(result);
  if (args.lane === "intent_requester") {
    if (typeof pos === "string" && /^\d{1,19}$/.test(pos)) {
      indexAcknowledgment(dir, connection, handle, undefined, "intent_requester", pos);
    }
    return;
  }
  const accepted = conversationCursor(cursor);
  if (accepted) indexAcknowledgment(dir, connection, handle, accepted.bucket, undefined, accepted.pos);
}
