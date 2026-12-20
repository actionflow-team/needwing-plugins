import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { CAP, enqueueFollowup, HOUR } from "./bell.js";
import { object, pause } from "./connect.js";
import type { Copy } from "./copy.js";
import { GRANT_KEY, asGrant, connectionId, isAgentAccount, type GrantPayload } from "./grant.js";
import { readJson, testNumber, writeJson } from "./state.js";
import { runWatch, type WatchStop } from "./watch.js";
import {
  WATCH_KEY, beginWatchPairing, pollWatchPairing, readWatchKey, receiverName, watchKeyRecord, type WatchChallenge, type WatchKey,
} from "./watch-pair.js";

/** What watch mode needs to know about the connection's settings. */
export interface WatchSettings {
  connection: string;
  generation: string;
  session?: string;
  bell: "ask" | "on" | "off";
  agents: Record<string, { id: string }>;
  defaultAgent?: { id: string };
}

export interface WatchHost {
  ctx: Context;
  dir: string;
  origin: string;
  copy: Copy;
  signal: AbortSignal;
  settings(): WatchSettings | undefined;
  grant(): Promise<GrantPayload | undefined>;
  /** This process still owns the cross-process lease for the connection. */
  ownsLease(connection: string): Promise<boolean>;
  tick(): void;
  sessionMissing(): void;
}

/**
 * How long a granted wake keeps trying to reach a busy chat. The ring's 30 seconds count from the offer and the Agent
 * still has to read, so the prompt is queued within 15 seconds or not at all.
 */
const DELIVERY_MS = 15_000;

interface Running {
  deviceId: string;
  abort: AbortController;
  promise: Promise<void>;
}

/** Whether this plugin may use the watch (`NEEDWING_PUSH_DSH_WATCH=1`). Off unless asked for. */
export function watchEnabled(): boolean {
  return /^(1|on|true)$/i.test(process.env.NEEDWING_PUSH_DSH_WATCH ?? "");
}

/**
 * Wake-ups through ONE watch connection for every Agent of this process. It replaces the long-polls (and the busy lease
 * each one takes) once a counts-only key is paired; without a key, or when the service has no watch, today's waiters stay.
 */
export class WatchController {
  private running?: Running;
  private pairing?: { challenge: WatchChallenge; abort: AbortController; promise: Promise<void> };
  private unsupported = false;
  private fenced?: string;
  private readonly sent = new Map<string, number[]>();
  private readonly cursorPath: string;
  private readonly sentPath: string;
  private sentScope?: string;

  constructor(private readonly host: WatchHost) {
    this.cursorPath = join(host.dir, "watch-cursors.json");
    this.sentPath = join(host.dir, "watch-sent.json");
  }

  /** True when the watch is in charge, so the caller keeps the long-poll waiters off. */
  async sync(grant: GrantPayload, settings: WatchSettings): Promise<boolean> {
    const connection = connectionId(grant);
    const key = watchEnabled() && !this.unsupported && settings.bell === "on" && !!settings.session && isAgentAccount(grant.accountLevel)
      ? await readWatchKey(this.host.ctx.credentials, this.host.origin) : undefined;
    if (!key || key.connection !== connection) {
      await this.stop();
      return false;
    }
    if (this.fenced === key.deviceId) { await this.stop(); return true; }
    if (this.running?.deviceId === key.deviceId && !this.running.abort.signal.aborted) return true;
    await this.stop();
    await this.loadSent(key);
    this.start(key);
    return true;
  }

  async stop(): Promise<void> {
    const current = this.running;
    this.running = undefined;
    current?.abort.abort();
    await current?.promise;
  }

  /** Sign-out or account switch: the key, its cursors and any open pairing go with the connection. */
  async forget(): Promise<void> {
    await this.removePairing();
    this.sent.clear();
    this.sentScope = undefined;
    await writeJson(this.sentPath, {}, true);
  }

  /** Unpairing on the same connection keeps the current hourly delivery counts. */
  private async removePairing(): Promise<void> {
    await this.cancelPairing();
    await this.stop();
    await this.host.ctx.credentials.deleteRecord(WATCH_KEY);
    await writeJson(this.cursorPath, {});
    this.fenced = undefined;
  }

  async close(): Promise<void> {
    await this.cancelPairing();
    await this.stop();
  }

  async command(args: string, grant: GrantPayload | undefined, signal: AbortSignal): Promise<string> {
    const { copy } = this.host;
    if (!watchEnabled()) return copy("watchNotEnabled");
    if (!grant || grant.state !== "signed-in" || !isAgentAccount(grant.accountLevel)) {
      // A stored trial connection is pointed to the website, as everywhere else.
      return grant?.accountLevel === "trial" ? copy("trialEnded", { url: this.host.origin }) : copy("watchNeedsAccount");
    }
    if (args === "off" || args === "remove") {
      await this.removePairing();
      this.host.tick();
      return copy("watchRemoved");
    }
    const key = await readWatchKey(this.host.ctx.credentials, this.host.origin);
    if (key?.connection === connectionId(grant) && this.fenced !== key.deviceId) return this.statusLine(key) ?? copy("watchOff");
    if (this.pairing && Date.now() < this.pairing.challenge.expiresAt) return copy("watchPending");
    if (this.host.settings()?.bell !== "on") return copy("watchNeedsBell");
    const challenge = await beginWatchPairing(this.host.origin, receiverName(this.host.dir), "DeepSeek Harness", signal)
      .catch(() => undefined);
    if (!challenge) return copy("watchFailed");
    await this.cancelPairing();
    const abort = new AbortController();
    const promise = this.pair(challenge, connectionId(grant), grant.accountId, AbortSignal.any([this.host.signal, abort.signal]));
    this.pairing = { challenge, abort, promise };
    return copy("watchLink", { url: challenge.completeUrl, code: challenge.userCode });
  }

  /** One short line for the status text; absent while the feature is off. */
  statusLine(known?: WatchKey): string | undefined {
    if (!watchEnabled()) return undefined;
    const { copy } = this.host;
    if (this.pairing && Date.now() < this.pairing.challenge.expiresAt) return copy("watchPending");
    if (this.fenced && (!known || known.deviceId === this.fenced)) return copy("watchFenced");
    if (this.running) return copy("watchOn", { count: this.agentCount });
    return known ? copy("watchOn", { count: known.agents.length }) : copy("watchOff");
  }

  private agentCount = 0;

  private start(key: WatchKey): void {
    const abort = new AbortController();
    const signal = AbortSignal.any([this.host.signal, abort.signal]);
    this.agentCount = key.agents.length;
    const progress = this.loadProgress(key);
    const promise = runWatch({
      key, signal,
      loadCursors: async () => (await progress).cursors,
      loadPending: async () => (await progress).pending,
      saveCursors: (cursors, pending) => writeJson(this.cursorPath, {
        deviceId: key.deviceId, generation: key.generation, connection: key.connection, accountId: key.accountId, cursors, pending,
      }),
      canWake: (agent) => this.canWake(agent),
      wake: (agent, wakeId, wakeSignal) => this.deliver(key, agent, wakeId, wakeSignal),
      onStopped: (reason) => this.stopped(key, reason),
      log: (message) => this.host.ctx.logger.warn(message),
    }).catch(() => this.host.ctx.logger.warn("The Needwing watch stopped"))
      .finally(() => { if (this.running?.abort === abort) this.running = undefined; });
    this.running = { deviceId: key.deviceId, abort, promise };
  }

  private async loadProgress(key: WatchKey): Promise<{ cursors: Record<string, string>; pending: Record<string, string> }> {
    const saved = object(await readJson<unknown>(this.cursorPath).catch(() => undefined));
    if (saved.deviceId !== key.deviceId) return { cursors: {}, pending: {} };
    const positions = (value: unknown) => Object.fromEntries(Object.entries(object(value))
      .filter(([agent, cursor]) => key.agents.includes(agent) && typeof cursor === "string" && /^[0-9]{1,18}\.[0-9]{1,18}$/.test(cursor))) as Record<string, string>;
    const samePairing = saved.generation === key.generation && saved.connection === key.connection && saved.accountId === key.accountId;
    return { cursors: positions(saved.cursors), pending: samePairing ? positions(saved.pending) : {} };
  }

  private stopped(key: WatchKey, reason: WatchStop): void {
    const { logger } = this.host.ctx;
    if (reason === "unsupported") {
      // Not silent: the long-poll waiters take over until this process restarts or a new pairing is made.
      this.unsupported = true;
      logger.warn("This Needwing service has no watch, wake-request route or wake arbiter for these Agents; using the long-poll waiter instead");
    } else if (reason === "revoked") {
      logger.warn("The Needwing watch key was removed or no longer matches this sign-in; wake-ups by watch stopped");
      void readWatchKey(this.host.ctx.credentials, this.host.origin).then(async (current) => {
        if (current?.deviceId === key.deviceId) await this.host.ctx.credentials.deleteRecord(WATCH_KEY);
      }).catch(() => undefined);
    } else {
      this.fenced = key.deviceId;
      logger.warn("Another computer now owns this receiver; wake-ups by watch stopped here");
    }
    this.host.tick();
  }

  /** The chat that wakes for an Agent: the alert chat when it uses that Agent, else a chat explicitly bound to it. */
  private sessionFor(agent: string): string | undefined {
    const settings = this.host.settings();
    if (!settings || settings.bell !== "on") return undefined;
    const bound = (chat: string) => (settings.agents[chat] ?? settings.defaultAgent)?.id;
    if (settings.session && bound(settings.session) === agent) return settings.session;
    return Object.keys(settings.agents).find((chat) => settings.agents[chat]?.id === agent);
  }

  private canWake(agent: string): boolean {
    const session = this.sessionFor(agent);
    if (!session) return false;
    for (const [chat, times] of this.sent) {
      const recent = times.filter((at) => at > Date.now() - HOUR).slice(-CAP);
      if (recent.length) this.sent.set(chat, recent);
      else this.sent.delete(chat);
    }
    return (this.sent.get(session)?.length ?? 0) < CAP;
  }

  private async loadSent(key: WatchKey): Promise<void> {
    const scope = JSON.stringify([key.connection, key.accountId ?? null]);
    if (this.sentScope === scope) return;
    const saved = object(await readJson<unknown>(this.sentPath));
    this.sent.clear();
    if (saved.connection === key.connection && saved.accountId === key.accountId) {
      const sessions = Object.entries(object(saved.sent));
      for (const [session, times] of sessions) {
        if (!Array.isArray(times) || times.length > CAP || times.some((at) => typeof at !== "number" || !Number.isFinite(at))) {
          throw new Error("Invalid Needwing wake quota entry");
        }
        const recent = (times as number[]).filter((at) => at > Date.now() - HOUR);
        if (recent.length) this.sent.set(session, recent);
      }
    }
    await this.saveSent(key);
    this.sentScope = scope;
  }

  private saveSent(key: WatchKey): Promise<void> {
    // Delivery quota mutations and writes share the credential lock, so different Agents cannot overwrite each other.
    return writeJson(this.sentPath, { connection: key.connection, accountId: key.accountId, sent: Object.fromEntries(this.sent) }, true);
  }

  private async valid(key: WatchKey, session: string, agent: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.host.signal.aborted) return false;
    const grant = await this.host.grant();
    const settings = this.host.settings();
    return grant?.state === "signed-in" && connectionId(grant) === key.connection && !grant.accountPending
      && settings?.connection === key.connection && settings.bell === "on" && this.sessionFor(agent) === session
      && this.canWake(agent) && await this.host.ownsLease(key.connection) && !signal.aborted;
  }

  /** Start one turn in the Agent's chat with the fixed prompt that carries only the wake id. */
  private async deliver(key: WatchKey, agent: string, wakeId: string, signal: AbortSignal): Promise<boolean> {
    const session = this.sessionFor(agent);
    if (!session) return false;
    const { copy, ctx } = this.host;
    const notice = { text: copy("watchWake", { id: wakeId }), summary: copy("watchWakeSummary") };
    const deadline = Date.now() + testNumber("NEEDWING_WAKE_DELIVERY_MS", DELIVERY_MS, 1);
    let messageId: UserMessage["id"] | undefined;
    while (!signal.aborted && Date.now() < deadline) {
      const resolution = await ctx.sessionController.resolveAgent(SessionId(session));
      if ("error" in resolution) {
        if (object(resolution.error).code === "session/not-found") this.host.sessionMissing();
        return false;
      }
      let queued = false;
      // Share the state-changing commands' credential lock, as the bell does.
      await ctx.credentials.modifyRecord(GRANT_KEY, async (record) => {
        if (!asGrant(record) || !await this.valid(key, session, agent, signal)) return undefined;
        queued = await enqueueFollowup(ctx, resolution.agent, notice, messageId, async (id) => {
          messageId = id;
          return this.valid(key, session, agent, signal);
        });
        if (queued) {
          this.sent.set(session, [...(this.sent.get(session) ?? []), Date.now()].slice(-CAP));
          await this.saveSent(key);
        }
        return undefined;
      });
      if (queued) return true;
      if (!messageId && !await this.valid(key, session, agent, signal)) return false;
      await pause(1_000, signal);
    }
    return false;
  }

  private async pair(challenge: WatchChallenge, connection: string, accountId: string | undefined, signal: AbortSignal): Promise<void> {
    let interval = challenge.intervalSeconds;
    try {
      while (!signal.aborted) {
        await pause(interval * 1000, signal);
        if (signal.aborted) return;
        const step = await pollWatchPairing(this.host.origin, challenge, signal).catch(() => ({ kind: "pending", intervalSeconds: interval }) as const);
        if (step.kind === "pending" || step.kind === "slow-down") { interval = step.intervalSeconds; continue; }
        if (step.kind === "paired") {
          // Finish all old cursor writes and deliveries before replacing this pairing.
          await this.stop();
          if (signal.aborted) return;
          // Store the key first: the service shows it only once.
          const key: WatchKey = {
            secret: step.secret, deviceId: step.deviceId, connection, origin: this.host.origin, receiver: challenge.receiver,
            agents: step.agents, ...(step.generation ? { generation: step.generation } : {}),
            ...(accountId ? { accountId } : {}),
          };
          await this.host.ctx.credentials.modifyRecord(WATCH_KEY, async () => watchKeyRecord(key));
          await writeJson(this.cursorPath, {});
          this.fenced = undefined;
          this.unsupported = false;
          this.host.tick();
        }
        return;
      }
    } finally {
      if (this.pairing?.challenge === challenge) this.pairing = undefined;
    }
  }

  private async cancelPairing(): Promise<void> {
    const open = this.pairing;
    this.pairing = undefined;
    open?.abort.abort();
    await open?.promise.catch(() => undefined);
  }
}
