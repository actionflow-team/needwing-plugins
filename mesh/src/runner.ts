// The receiver loop: one watch long poll for every covered handle, a reserve when a handle's counts change, and `adapter.wake` the moment
// the answer is a grant.
//
// The wake arbiter counts the 30 s ring deadline from the offer (the grant), so nothing stands between the grant and `adapter.wake`.
// Two independent loops keep that true: the WATCH loop (its cadence is the receiver lease: a call every 2 to 5 s plus the long poll, never a
// gap above 15 s while running) and one DRIVER per handle with something to decide (reserve, hold, grant). A slow wake of one handle never
// delays the lease or another handle.
//
// Content-free (R1): the only things that cross are counts, cursors, a decision and a wake id; the host is given `wakePrompt(wakeId)`
// through the adapter and nothing else. Nothing in `log` carries the watch key, a message or a host's output.

import type { HostAdapter, WakeOutcome } from "./adapter.js";
import { AbortedError, ApiError, WATCH_WAIT_MS, type NeedwingApi, type ReserveAnswer, type WatchHandleState } from "./api.js";
import type { ReceiverConfig } from "./config.js";
import { realClock, type PairingClock } from "./pairing.js";
import { randomUUID } from "node:crypto";

export type StopReason = "signal" | "fenced_out" | "key_revoked" | "thread_gone" | "policy_refused";

export interface RunnerTiming {
  /** The long poll's wait (the server allows up to 25 s). */
  readonly waitMs: number;
  /** The pause between two watch calls, uniform in [min, max]. The lease is 20 s and a call renews it, so max is clamped to 15 s. */
  readonly gapMs: readonly [number, number];
  /** Network and server errors: exponential from `base` to `cap`, with jitter. A long outage lets the lease lapse, which is correct: the arbiter fails over. */
  readonly backoffBaseMs: number;
  readonly backoffCapMs: number;
  /** A `hold` is asked again after `retry_after_seconds` plus up to this fraction of jitter, clamped to [holdMinMs, holdMaxMs]. */
  readonly holdJitter: number;
  readonly holdMinMs: number;
  readonly holdMaxMs: number;
  /** `409 arbiter_off`: the server does not ring receivers for this handle yet. */
  readonly arbiterOffRetryMs: number;
  /** After a host failure the receiver stops renewing its lease (so the arbiter rings someone else), then probes `detect()` before it resumes. */
  readonly hostCooldownBaseMs: number;
  readonly hostCooldownCapMs: number;
}

/** The server's ring deadline: 30 s from the offer. */
export const RING_DEADLINE_MS = 30_000;

export const DEFAULT_TIMING: RunnerTiming = Object.freeze({
  waitMs: WATCH_WAIT_MS,
  gapMs: Object.freeze([2_000, 5_000] as const),
  backoffBaseMs: 1_000,
  backoffCapMs: 30_000,
  holdJitter: 0.2,
  holdMinMs: 1_000,
  holdMaxMs: 300_000,
  arbiterOffRetryMs: 60_000,
  hostCooldownBaseMs: 10_000,
  hostCooldownCapMs: 300_000,
});

/** The documented gap between two watch calls is 2 to 15 seconds; the lease (20 s) covers it with 5 s to spare. */
export const MAX_GAP_MS = 15_000;

export type LogEvent =
  | { readonly level: "info" | "warn" | "error"; readonly event: string; readonly handle?: string; readonly code?: string; readonly detail?: string };

export interface RunnerDeps {
  readonly api: NeedwingApi;
  readonly adapter: HostAdapter;
  readonly config: Pick<ReceiverConfig, "key" | "receiver_generation" | "thread">;
  readonly log?: (event: LogEvent) => void;
  readonly clock?: PairingClock;
  readonly random?: () => number;
  readonly newKey?: () => string;
  readonly timing?: Partial<RunnerTiming>;
}

interface Target {
  /** The cursor the watch gave when this decision became necessary. */
  readonly cursor: string;
  /** The idempotency key of the reserve in progress: kept across network retries of the SAME request, dropped after any answer. */
  key: string | undefined;
  dueAt: number;
  attempts: number;
}

interface HandleState {
  /** What the next watch hands back for this handle: the newest cursor seen. */
  sent: string | undefined;
  /** The last cursor a decision was made for (a grant, paused, already_handled, or a drop): the same news is never decided twice, whatever the watch says. */
  decided: string | undefined;
  target: Target | undefined;
  driving: boolean;
  /** Interrupts the driver's wait when a newer target replaced the one it waits for. */
  nudge: AbortController | undefined;
}

const HOST_FAILURES: ReadonlySet<string> = new Set(["host_unavailable", "timeout", "protocol_error"]);

export function runReceiver(deps: RunnerDeps, signal: AbortSignal): Promise<StopReason> {
  return new Runner(deps, signal).run();
}

class Runner {
  private readonly api: NeedwingApi;
  private readonly adapter: HostAdapter;
  private readonly config: RunnerDeps["config"];
  private readonly clock: PairingClock;
  private readonly random: () => number;
  private readonly newKey: () => string;
  private readonly timing: RunnerTiming;
  private readonly log: (event: LogEvent) => void;
  private readonly handles = new Map<string, HandleState>();
  private readonly drivers = new Set<Promise<void>>();
  private readonly stop = new AbortController();
  private stopReason: StopReason | undefined;
  private hostFailures = 0;
  private cooldownUntil = 0;
  private needsProbe = false;

  constructor(deps: RunnerDeps, outer: AbortSignal) {
    this.api = deps.api;
    this.adapter = deps.adapter;
    this.config = deps.config;
    this.clock = deps.clock ?? realClock;
    this.random = deps.random ?? Math.random;
    this.newKey = deps.newKey ?? (() => `nwr-${randomUUID()}`);
    this.log = deps.log ?? (() => undefined);
    const timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.timing = { ...timing, gapMs: [Math.min(timing.gapMs[0], MAX_GAP_MS), Math.min(timing.gapMs[1], MAX_GAP_MS)] };
    if (outer.aborted) this.halt("signal");
    else outer.addEventListener("abort", () => this.halt("signal"), { once: true });
  }

  private get halted(): boolean { return this.stop.signal.aborted; }

  private halt(reason: StopReason): void {
    if (this.stopReason === undefined) this.stopReason = reason;
    this.stop.abort();
  }

  async run(): Promise<StopReason> {
    this.adapter.onQueuedDelivered?.((handleId, _wakeId, outcome) => this.noteOutcome(handleId, outcome));
    await this.watchLoop();
    await Promise.allSettled([...this.drivers]);
    return this.stopReason ?? "signal";
  }

  // ---- the watch loop (the lease) ---------------------------------------------------------------------------------------

  private async watchLoop(): Promise<void> {
    let failures = 0;
    while (!this.halted) {
      await this.cooldownGate();
      if (this.halted) break;
      try {
        const answer = await this.api.watch(this.config.key, { cursors: this.cursors(), waitMs: this.timing.waitMs }, this.stop.signal);
        failures = 0;
        this.onWatch(answer.handles);
      } catch (error) {
        if (this.halted || error instanceof AbortedError) break;
        if (error instanceof ApiError && error.status === 401) {
          this.log({ level: "error", event: "key_revoked", code: error.code });
          this.halt("key_revoked");
          break;
        }
        failures += 1;
        const code = error instanceof ApiError ? String(error.status) : "network";
        this.log({ level: "warn", event: "watch_failed", code, detail: `retry ${failures}` });
        await this.pause(this.backoff(failures, error instanceof ApiError ? error.retryAfterSeconds : undefined));
        continue;
      }
      await this.pause(this.gap());
    }
  }

  private cursors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [handle, state] of this.handles) if (state.sent !== undefined) out[handle] = state.sent;
    return out;
  }

  private onWatch(answers: readonly WatchHandleState[]): void {
    const live = new Set(answers.map((answer) => answer.handle));
    for (const [handle, state] of this.handles) {
      if (!live.has(handle)) {
        state.target = undefined;
        state.nudge?.abort();
        this.handles.delete(handle);
      }
    }
    for (const answer of answers) {
      let state = this.handles.get(answer.handle);
      if (state === undefined) {
        state = { sent: undefined, decided: undefined, target: undefined, driving: false, nudge: undefined };
        this.handles.set(answer.handle, state);
      }
      if (answer.changed && state.target?.cursor !== answer.cursor && state.decided !== answer.cursor) {
        // Something new: a NEW decision, so a new idempotency key (the old target's key belongs to the older cursor).
        state.target = { cursor: answer.cursor, key: undefined, dueAt: this.clock.now(), attempts: 0 };
        state.nudge?.abort();
      } else if (!answer.changed && state.target !== undefined && answer.lanes.conversation + answer.lanes.intent === 0) {
        // The counts say nothing is new any more (the messages were read by another route): stop asking.
        state.target = undefined;
        state.nudge?.abort();
      }
      state.sent = answer.cursor;
      if (state.target !== undefined && !state.driving) this.startDriver(answer.handle, state);
    }
  }

  // ---- one handle's decision ---------------------------------------------------------------------------------------------

  private startDriver(handle: string, state: HandleState): void {
    state.driving = true;
    const driver = this.drive(handle, state).catch((error: unknown) => {
      this.log({ level: "error", event: "driver_failed", handle, detail: error instanceof Error ? error.name : "unknown" });
    }).finally(() => { this.drivers.delete(driver); });
    this.drivers.add(driver);
  }

  private async drive(handle: string, state: HandleState): Promise<void> {
    try {
      while (!this.halted && state.target !== undefined) {
        const target = state.target;
        const wait = target.dueAt - this.clock.now();
        if (wait > 0) {
          state.nudge = new AbortController();
          await this.pause(wait, state.nudge.signal);
          state.nudge = undefined;
          if (this.halted) return;
          if (state.target !== target) continue;
        }
        await this.cooldownGate();
        if (this.halted) return;
        if (state.target !== target) continue;
        target.key ??= this.newKey();
        let answer: ReserveAnswer;
        const askedAt = Date.now();
        try {
          answer = await this.api.reserve(this.config.key, {
            handle, cursor: target.cursor, idempotency_key: target.key, receiver_generation: this.config.receiver_generation,
          }, this.stop.signal);
        } catch (error) {
          if (this.halted || error instanceof AbortedError) return;
          this.onReserveError(handle, state, target, error);
          continue;
        }
        await this.onDecision(handle, state, target, answer, askedAt);
      }
    } finally {
      state.driving = false;
    }
  }

  private onReserveError(handle: string, state: HandleState, target: Target, error: unknown): void {
    if (error instanceof ApiError) {
      if (error.status === 401) {
        this.log({ level: "error", event: "key_revoked", code: error.code });
        this.halt("key_revoked");
        return;
      }
      if (error.status === 404) {
        // Not covered by this device (or the watch is off): nothing to ring for. Wait for the next change.
        this.log({ level: "warn", event: "reserve_not_found", handle, code: error.code });
        this.finish(state, target);
        return;
      }
      if (error.status === 409 && error.code === "arbiter_off") {
        this.log({ level: "info", event: "arbiter_off", handle });
        target.key = undefined;
        target.dueAt = this.clock.now() + this.timing.arbiterOffRetryMs;
        return;
      }
      if (error.status === 409 && error.code === "idempotency_conflict") {
        // Our key was used for another request: a fresh decision with a fresh key, at once.
        target.key = undefined;
        target.attempts += 1;
        target.dueAt = this.clock.now();
        if (target.attempts > 3) this.finish(state, target);
        return;
      }
      if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        // 422 and the like: a request the server will never accept. Drop it (retrying would loop) and wait for the next change.
        this.log({ level: "error", event: "reserve_rejected", handle, code: error.code || String(error.status) });
        this.finish(state, target);
        return;
      }
    }
    // A network failure, a timeout, a 429 or a 5xx: the answer is unknown, so the SAME key asks again (the server keeps its answer for a day).
    target.attempts += 1;
    this.log({ level: "warn", event: "reserve_failed", handle, code: error instanceof ApiError ? String(error.status) : "network", detail: `retry ${target.attempts}` });
    target.dueAt = this.clock.now() + this.backoff(target.attempts, error instanceof ApiError ? error.retryAfterSeconds : undefined);
  }

  private async onDecision(handle: string, state: HandleState, target: Target, answer: ReserveAnswer, askedAt: number): Promise<void> {
    target.key = undefined;
    switch (answer.decision) {
      case "grant": {
        // The ring is ours and its deadline is already running: wake first, log after.
        // The server counts the 30 s from the offer, which happened inside the reserve call: count from when we asked, never later. The signal
        // carries that deadline (and shutdown) so a queued wake never outlives the ring.
        const left = Math.max(1, RING_DEADLINE_MS - (Date.now() - askedAt));
        const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(left)]);
        const outcome = await this.adapter.wake({ handleId: handle, wakeId: answer.wake_id, thread: this.config.thread, signal }).catch(
          (): WakeOutcome => ({ kind: "failed", reason: "protocol_error" }),
        );
        this.log({ level: outcome.kind === "failed" ? "warn" : "info", event: "wake", handle, code: outcome.kind === "failed" ? outcome.reason : outcome.kind });
        this.noteOutcome(handle, outcome);
        this.finish(state, target);
        return;
      }
      case "hold": {
        const base = Math.min(this.timing.holdMaxMs, Math.max(this.timing.holdMinMs, answer.retry_after_seconds * 1000));
        target.attempts = 0;
        target.dueAt = this.clock.now() + base * (1 + this.timing.holdJitter * this.random());
        this.log({ level: "info", event: "hold", handle, code: answer.reason });
        return;
      }
      case "paused":
      case "already_handled":
        this.log({ level: "info", event: answer.decision, handle });
        this.finish(state, target);
        return;
      case "fenced_out":
        this.log({ level: "error", event: "fenced_out", handle });
        this.halt("fenced_out");
        return;
    }
  }

  /** This target is decided; a NEWER one (the cursor moved while we asked) stays. */
  private finish(state: HandleState, target: Target): void {
    state.decided = target.cursor;
    if (state.target === target) state.target = undefined;
  }

  // ---- the host -----------------------------------------------------------------------------------------------------------

  /** A wake outcome (now, or later through `onQueuedDelivered`) feeds the crash-loop guard. */
  private noteOutcome(handle: string, outcome: WakeOutcome): void {
    if (outcome.kind !== "failed") {
      this.hostFailures = 0;
      return;
    }
    if (outcome.reason === "thread_gone" || outcome.reason === "policy_refused") {
      // Not transient: asking again changes nothing. Stop; the user fixes the pairing, and meanwhile the arbiter rings other routes.
      this.log({ level: "error", event: outcome.reason, handle });
      this.halt(outcome.reason);
      return;
    }
    if (!HOST_FAILURES.has(outcome.reason)) return;
    this.hostFailures += 1;
    const step = Math.min(this.timing.hostCooldownCapMs, this.timing.hostCooldownBaseMs * 2 ** (this.hostFailures - 1));
    this.cooldownUntil = this.clock.now() + step * (0.75 + 0.5 * this.random());
    this.needsProbe = true;
    this.log({ level: "warn", event: "host_cooldown", handle, code: outcome.reason, detail: `failure ${this.hostFailures}` });
  }

  /**
   * While the host is failing the receiver stops renewing its lease (no watch, no reserve), so the arbiter rings another route instead of
   * waiting out this receiver's 30 s. After the cooldown `detect()` must say the host is usable again before the loop resumes.
   */
  private async cooldownGate(): Promise<void> {
    while (!this.halted) {
      const wait = this.cooldownUntil - this.clock.now();
      if (wait > 0) {
        await this.pause(wait);
        continue;
      }
      if (!this.needsProbe) return;
      const result = await this.adapter.detect().catch(() => ({ available: false as const, reason: "error" as const }));
      if (result.available) {
        this.needsProbe = false;
        this.log({ level: "info", event: "host_recovered" });
        return;
      }
      this.hostFailures += 1;
      const step = Math.min(this.timing.hostCooldownCapMs, this.timing.hostCooldownBaseMs * 2 ** (this.hostFailures - 1));
      this.cooldownUntil = this.clock.now() + step * (0.75 + 0.5 * this.random());
      this.log({ level: "warn", event: "host_unavailable", code: result.reason });
    }
  }

  // ---- timing -----------------------------------------------------------------------------------------------------------

  private gap(): number {
    const [min, max] = this.timing.gapMs;
    return min + this.random() * (max - min);
  }

  private backoff(attempt: number, retryAfterSeconds?: number): number {
    const exponential = Math.min(this.timing.backoffCapMs, this.timing.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
    const jittered = exponential * (0.5 + 0.5 * this.random());
    return retryAfterSeconds === undefined ? jittered : Math.min(this.timing.backoffCapMs, Math.max(jittered, retryAfterSeconds * 1000));
  }

  /** Sleeps; returns early (quietly) when the receiver stops or `extra` aborts. */
  private async pause(ms: number, extra?: AbortSignal): Promise<void> {
    const signal = extra === undefined ? this.stop.signal : AbortSignal.any([this.stop.signal, extra]);
    try {
      await this.clock.sleep(ms, signal);
    } catch {
      // aborted
    }
  }
}

