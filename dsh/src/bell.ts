import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ContextFormed, UserMessage } from "@deepseek-ai/dsh-llm";
import { createUserMessage } from "@deepseek-ai/dsh-llm/message";
import { SessionId } from "@deepseek-ai/dsh-session";
import { object } from "./connect.js";
import type { InboxRow } from "./gui-state.js";
import type { Copy } from "./copy.js";
import { readJson, writeJson } from "./state.js";
import type { Cursor, Page } from "./waiter.js";

const HOUR = 3_600_000;
const CAP = 6;
const RETRY_MS = 1_000;

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    needwing: { kind: "needwing"; renewSignIn?: true } & ContextFormed;
  }
}

export interface BellTarget {
  connection: string;
  generation: string;
  session: string;
  agent?: string;
}

interface Delivery {
  target: BellTarget;
  count: number;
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

/** Return true once this follow-up is durably queued, including on retry. */
export async function enqueueFollowup(
  ctx: Context, agent: ResolvedAgent, notice: { text: string; summary: string; renewSignIn?: true },
  messageId: UserMessage["id"] | undefined,
  beforeEnqueue: (id: UserMessage["id"]) => Promise<boolean>,
  afterAccept?: (id: UserMessage["id"]) => Promise<void>,
): Promise<boolean> {
  const found = messageId && agent.session.snapshotEvents().some((event) =>
    (event.type === "user/message" && event.data.id === messageId)
    || (event.type === "agent/inbox/spliced" && event.data.inserted.some((entry) => entry.id === messageId)),
  );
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
    dir: string,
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
      const recovered = this.recoverPending(file);
      const key = this.cursorKey(mailbox);
      const prior = file.cursors[key];
      const changed = JSON.stringify(prior) !== JSON.stringify(page.cursor);
      if (!changed && !page.count && !recovered) return;
      file.cursors[key] = page.cursor;
      if (page.rows?.length) {
        const rows = new Map((file.unread?.[key] ?? []).map((row) => [rowKey(row), row]));
        for (const row of page.rows) {
          const watermark = file.acknowledged?.[ackKey(key, row.lane)];
          if (!watermark || BigInt(row.pos) > BigInt(watermark)) rows.set(rowKey(row), row);
        }
        (file.unread ??= {})[key] = [...rows.values()];
      }
      if (page.count && this.options.autoReply !== false) {
        if (!sameTarget(file.pending?.target, this.target)) file.pending = { target: this.target, queue: 0 };
        const pending = file.pending!;
        if (pending.delivery && !pending.delivery.messageId) pending.delivery.count += page.count;
        else pending.queue += page.count;
      }
      await this.save(file);
      this.resume();
    }));
  }

  reseed(mailbox?: string): Promise<void> {
    return this.serial(() => this.withinFence(async () => {
      const file = await this.load();
      const key = this.cursorKey(mailbox);
      delete file.cursors[key];
      if (file.unread) delete file.unread[key];
      for (const id of Object.keys(file.acknowledged ?? {})) {
        if (JSON.parse(id)[0] === key) delete file.acknowledged![id];
      }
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
      if (this.recoverPending(file)) await this.save(file);
      const pending = file.pending;
      if (!pending || !sameTarget(pending.target, target)) return;
      if (!this.options.ready()) { this.schedule(RETRY_MS); return; }
      const now = this.clock();
      file.sent = file.sent.filter(({ at }) => at > now - HOUR);
      const times = file.sent.filter(({ session }) => session === target.session).map(({ at }) => at);
      const next = Math.max(times.length >= CAP ? times[0]! + HOUR : now, (times.at(-1) ?? 0) + this.options.coalesceMs);
      if (!pending.delivery && next > now) { this.schedule(next - now); return; }
      if (!pending.delivery) {
        if (pending.queue <= 0) return;
        pending.delivery = { target, count: pending.queue };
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
      // Keep a single pending bell in the journal until the session can start it.
      // A fenced pending bell therefore never sits in the host's next-turn queue.
      const count = { count: delivery.count };
      const notice = delivery.count === 1
        ? { text: this.copy("bellOne"), summary: this.copy("bellOneSummary") }
        : { text: this.copy("bell", count), summary: this.copy("bellSummary", count) };
      const flushed = await enqueueFollowup(this.ctx, agent, notice, delivery.messageId, async (id) => {
        if (!delivery.messageId) {
          delivery.messageId = id;
          await this.save(file);
        }
        return this.options.valid(target);
      });
      if (!flushed) { this.schedule(RETRY_MS); return; }
      file.sent.push({ session: target.session, at: this.clock() });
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

  private recoverPending(file: Journal): boolean {
    const old = this.options.recoverFrom;
    const pending = file.pending;
    if (!old || old.connection !== this.target.connection || old.agent !== this.target.agent
      || !pending || !sameTarget(pending.target, old)) return false;
    file.pending = { target: this.target, queue: pending.queue + (pending.delivery?.count ?? 0) };
    return true;
  }

  private cursorKey(mailbox?: string): string {
    const { connection, agent } = this.target;
    return inboxKey(connection, agent, mailbox);
  }

  private load(): Promise<Journal> {
    return readJson<Journal>(this.path).then((file) => file ?? { cursors: {}, sent: [] });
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
  if (!file) return;
  if (file.pending?.target.connection === connection) delete file.pending;
  if (clearCursors) {
    for (const keys of [file.cursors, file.unread ?? {}]) {
      for (const key of Object.keys(keys)) {
        if (JSON.parse(key)[0] === connection) delete keys[key];
      }
    }
    for (const key of Object.keys(file.acknowledged ?? {})) {
      if (JSON.parse(JSON.parse(key)[0])[0] === connection) delete file.acknowledged![key];
    }
  }
  await writeJson(path, file, true);
}

function sameTarget(a: BellTarget | undefined, b: BellTarget): boolean {
  return !!a && a.connection === b.connection && a.agent === b.agent && a.generation === b.generation && a.session === b.session;
}

function inboxKey(connection: string, agent?: string, mailbox?: string): string {
  return JSON.stringify([connection, agent ?? "", mailbox ?? ""]);
}

function rowKey(row: InboxRow): string { return JSON.stringify([row.lane, row.pos]); }

function ackKey(inbox: string, lane?: InboxRow["lane"]): string { return JSON.stringify([inbox, lane]); }

export async function unreadInbox(dir: string, connection: string, agent?: string) {
  const file = await readJson<Journal>(join(dir, "inbox.json"));
  const rows = Object.entries(file?.unread ?? {}).flatMap(([key, entries]) => {
    const [owner, acting] = JSON.parse(key);
    if (owner !== connection || acting !== (agent ?? "")) return [];
    return entries.map(({ pos, lane, ...row }) => ({
      ...row,
      // Stable only within this connection and mailbox. No service identifiers leave the host.
      key: createHash("sha256").update(JSON.stringify([key, lane, pos])).digest("hex").slice(0, 24),
    }));
  });
  rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0) || a.key.localeCompare(b.key));
  return { unread: rows.length, rows: rows.slice(0, 100) };
}

/** Called under the grant lock when the server accepts an acknowledgment. */
export async function acknowledgeInbox(
  dir: string, connection: string, agent: string | undefined, args: Record<string, unknown>, result: unknown,
): Promise<void> {
  const { pos } = object(result);
  const lane = args.lane === "need_requester" || args.lane === "need_supplier" ? args.lane : undefined;
  if (lane ? typeof pos !== "string" || !/^\d{1,19}$/.test(pos)
    : typeof pos !== "number" || !Number.isSafeInteger(pos) || pos < 0) return;
  const mailbox = typeof args.provider_external_id === "string" ? args.provider_external_id : undefined;
  const path = join(dir, "inbox.json");
  const file = await readJson<Journal>(path) ?? { cursors: {}, sent: [] };
  const key = inboxKey(connection, agent, mailbox);
  const watermark = ackKey(key, lane);
  const receipts = file.acknowledged ??= {};
  const accepted = String(pos);
  if (receipts[watermark] && BigInt(receipts[watermark]) >= BigInt(accepted)) return;
  receipts[watermark] = accepted;
  if (file.unread?.[key]) {
    file.unread[key] = file.unread[key].filter((row) => row.lane !== lane || BigInt(row.pos) > BigInt(accepted));
  }
  await writeJson(path, file, true);
}
