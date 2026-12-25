import { randomUUID } from "node:crypto";
import { object, pause } from "./connect.js";
import { boundedSignal, proxiedFetch } from "./http.js";
import { testNumber } from "./state.js";
import type { WatchKey } from "./watch-pair.js";

/** The longest wait the service allows for one watch call. */
export const WATCH_WAIT_MS = 25_000;
/** Gap between two watch calls: 2 to 15 seconds, which the service's 20-second receiver lease covers with 5 seconds to spare. */
export const WATCH_GAP_MS = { min: 2_000, max: 15_000 } as const;
/** How long one change keeps asking to be rung (holds included). The arbiter's own ring deadline is 30 seconds. */
export const RESERVE_WINDOW_MS = 45_000;
const HOLD_RETRY_MS = { min: 1_000, max: 15_000 } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE_ID = /^[0-9a-f]{16}$/;
const CURSOR = /^[0-9]{1,18}\.[0-9]{1,18}$/;

export interface WatchedHandle {
  handle: string;
  changed: boolean;
  cursor: string;
  hasUnacked: boolean;
}

export type ReserveAnswer =
  | { decision: "grant"; wakeId: string }
  | { decision: "hold"; retryAfterSeconds: number }
  | { decision: "paused" | "already_handled" | "fenced_out" };

export type WatchStop = "revoked" | "unsupported" | "fenced";

/** The ask for a ring. Kept behind one function so the HTTP shape lives in one place. */
export interface ReserveRequest {
  handle: string;
  cursor: string;
  idempotencyKey: string;
  generation: number;
}

export type ReserveOutcome =
  | { kind: "answer"; answer: ReserveAnswer }
  | { kind: "revoked" | "unsupported" | "refused" | "retry" };

interface Options {
  key: WatchKey;
  signal: AbortSignal;
  /** Last observed arrival positions, independently of whether a wake was deferred. */
  loadCursors(): Promise<Record<string, string>>;
  /** Only locally deferred wakes, scoped to this pairing by the host. */
  loadPending?(): Promise<Record<string, string>>;
  /** Save both records atomically; advancing a cursor does not mean a wake was delivered. */
  saveCursors(cursors: Record<string, string>, pending: Record<string, string>): Promise<void>;
  /** Whether a wake for this handle can land at all (a bound chat, replies on, under the hourly cap). */
  canWake(handle: string): boolean;
  /** Deliver the content-free prompt. Resolves once it is queued, or false if it could not be before the ring ran out. */
  wake(handle: string, wakeId: string, signal: AbortSignal): Promise<boolean>;
  onStopped(reason: WatchStop): void;
  log(message: string): void;
  reserve?(origin: string, key: WatchKey, request: ReserveRequest, signal: AbortSignal): Promise<ReserveOutcome>;
}

/**
 * One watch connection for every handle the key covers. It only observes counts; a change asks the arbiter for a ring
 * (`reserve`), and only a grant starts a turn. No message text is read, sent or kept here.
 */
export async function runWatch(options: Options): Promise<void> {
  const { key, signal } = options;
  const cursors = { ...await options.loadCursors() };
  const pending = { ...await options.loadPending?.() };
  for (const handle of Object.keys(pending)) {
    if (!key.handles.includes(handle) || pending[handle] !== cursors[handle]) delete pending[handle];
  }
  // Reserve tasks and watch answers may both write. Preserve their order, including at shutdown.
  let saved = Promise.resolve();
  const save = () => {
    const snapshot = [{ ...cursors }, { ...pending }] as const;
    saved = saved.then(() => options.saveCursors(...snapshot));
    return saved;
  };
  const tasks = new Map<string, { abort: AbortController; promise: Promise<void> }>();
  const stop = (reason: WatchStop) => {
    if (signal.aborted) return;
    options.onStopped(reason);
    inner.abort();
  };
  const inner = new AbortController();
  const live = AbortSignal.any([signal, inner.signal]);
  let attempt = 0;
  try {
    while (!live.aborted) {
      let response: Response | undefined;
      try {
        response = await readWatch(key, cursors, live);
      } catch {
        if (live.aborted) break;
      }
      if (response) {
        attempt = 0;
        if (response.status === 200) {
          const answer = parseAnswer(await response.json().catch(() => undefined));
          if (live.aborted) break;
          if (answer) {
            let moved = false;
            const ready: WatchedHandle[] = [];
            for (const state of answer) {
              const known = cursors[state.handle];
              if (known !== state.cursor) {
                cursors[state.handle] = state.cursor;
                moved = true;
                // `changed` is relative to the sent arrival cursor, not to acknowledgements.
                if (state.changed && state.hasUnacked) pending[state.handle] = state.cursor;
                else delete pending[state.handle];
                tasks.get(state.handle)?.abort.abort();
              }
              if (!state.hasUnacked) {
                if (pending[state.handle]) { delete pending[state.handle]; moved = true; }
                tasks.get(state.handle)?.abort.abort();
              } else if (pending[state.handle] === state.cursor && options.canWake(state.handle) && !tasks.has(state.handle)) {
                // Revalidate a saved deferral with a fresh unread snapshot, even when changed=false.
                ready.push(state);
              }
            }
            if (moved) await save();
            if (!live.aborted) for (const state of ready) startReserve(state);
          }
          await pause(gap(), live);
          continue;
        }
        const error = object(object(await response.json().catch(() => undefined)).error);
        if (response.status === 404) { stop("unsupported"); break; }
        // 409 account_changed: the sign-in moved to another account, so this key no longer belongs to it.
        if (response.status === 401 || response.status === 403 || error.code === "account_changed") { stop("revoked"); break; }
        if (response.status === 422 && Object.keys(cursors).length) {
          // The service does not know a cursor we sent: start over from "anything pending".
          for (const id of Object.keys(cursors)) delete cursors[id];
          for (const id of Object.keys(pending)) delete pending[id];
          for (const task of tasks.values()) task.abort.abort();
          await save();
          continue;
        }
        const retry = Number(response.headers.get("Retry-After"));
        if (response.status === 429 && (error.code === "watch_in_progress" || (Number.isFinite(retry) && retry > 0))) {
          await pause(Math.min(60_000, Math.max(5_000, (Number.isFinite(retry) ? retry : 5) * 1000)), live);
          continue;
        }
      }
      attempt += 1;
      await pause(Math.round(Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random())), live);
    }
  } finally {
    inner.abort();
    for (const task of tasks.values()) task.abort.abort();
    await Promise.allSettled([...tasks.values()].map((task) => task.promise));
    await saved;
  }

  function startReserve(state: WatchedHandle): void {
    tasks.get(state.handle)?.abort.abort();
    const abort = new AbortController();
    const reserveSignal = AbortSignal.any([live, abort.signal]);
    const promise = reserveLoop(state, reserveSignal)
      .catch(() => options.log("A Needwing wake request failed"))
      .finally(() => { if (tasks.get(state.handle)?.abort === abort) tasks.delete(state.handle); });
    tasks.set(state.handle, { abort, promise });
  }

  async function reserveLoop(state: WatchedHandle, reserveSignal: AbortSignal): Promise<void> {
    const generation = key.generation;
    if (!generation) {
      delete pending[state.handle];
      await save();
      options.log("This Needwing pairing has no receiver generation, so it cannot ask for a wake");
      return;
    }
    const reserve = options.reserve ?? httpReserve;
    const deadline = Date.now() + testNumber("NEEDWING_RESERVE_WINDOW_MS", RESERVE_WINDOW_MS, 1);
    let idempotencyKey = randomUUID();
    let failures = 0;
    while (!reserveSignal.aborted && Date.now() < deadline) {
      if (!options.canWake(state.handle)) {
        // The cap can fill while a hold is waiting. Recheck unread state in the next watch before retrying.
        if (!reserveSignal.aborted && cursors[state.handle] === state.cursor) {
          pending[state.handle] = state.cursor;
          await save();
        }
        return;
      }
      if (pending[state.handle] === state.cursor) {
        // Once an attempt starts, the bounded reserve loop owns it. A restart must not replay a delivered ring.
        delete pending[state.handle];
        await save();
        if (reserveSignal.aborted) return;
        if (!options.canWake(state.handle)) continue;
      }
      const outcome = await reserve(key.origin, key, {
        handle: state.handle, cursor: state.cursor, idempotencyKey, generation,
      }, reserveSignal).catch((): ReserveOutcome => ({ kind: "retry" }));
      if (reserveSignal.aborted) return;
      if (outcome.kind !== "answer") {
        if (outcome.kind === "revoked") stop("revoked");
        else if (outcome.kind === "unsupported") stop("unsupported");
        else if (outcome.kind === "refused") options.log("Needwing refused a wake request");
        else {
          // Same key: the service answers a repeated key the same way, so a lost answer is not a second ring.
          failures += 1;
          if (failures <= 3) { await pause(500 * 2 ** failures, reserveSignal); continue; }
        }
        return;
      }
      failures = 0;
      const { answer } = outcome;
      switch (answer.decision) {
        case "grant":
          if (!await options.wake(state.handle, answer.wakeId, reserveSignal)
            && !reserveSignal.aborted && !options.canWake(state.handle) && cursors[state.handle] === state.cursor) {
            pending[state.handle] = state.cursor;
            await save();
          }
          return;
        case "hold": {
          const wait = Math.min(HOLD_RETRY_MS.max, Math.max(HOLD_RETRY_MS.min, answer.retryAfterSeconds * 1000));
          if (Date.now() + wait >= deadline) return;
          await pause(wait, reserveSignal);
          idempotencyKey = randomUUID();
          break;
        }
        case "fenced_out":
          // Another generation of this receiver owns the wakes now.
          stop("fenced");
          return;
        default:
          // paused, already_handled: nothing to do.
          return;
      }
    }
  }
}

function gap(): number {
  const { min, max } = WATCH_GAP_MS;
  const base = testNumber("NEEDWING_WATCH_GAP_MS", 0, 1);
  return base || min + Math.round(Math.random() * (max - min));
}

function readWatch(key: WatchKey, cursors: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const wait = testNumber("NEEDWING_WATCH_WAIT_MS", WATCH_WAIT_MS, 0);
  const url = new URL("/v4/inbox/watch", key.origin);
  url.searchParams.set("wait_ms", String(Math.min(WATCH_WAIT_MS, wait)));
  if (Object.keys(cursors).length) url.searchParams.set("cursor", JSON.stringify(cursors));
  return proxiedFetch(url, {
    headers: keyHeaders(key),
    signal: boundedSignal(signal, wait + 10_000),
  });
}

function keyHeaders(key: WatchKey): Record<string, string> {
  return {
    authorization: `Bearer ${key.secret}`, accept: "application/json",
    ...(key.accountId ? { "needwing-expected-account": key.accountId } : {}),
  };
}

/** Keep only well-formed handle states; anything else the service might add is ignored. */
export function parseAnswer(body: unknown): WatchedHandle[] | undefined {
  const handles = object(body).handles;
  if (!Array.isArray(handles)) return undefined;
  return handles.flatMap((row): WatchedHandle[] => {
    const value = object(row);
    if (typeof value.handle !== "string" || !HANDLE_ID.test(value.handle)
      || typeof value.cursor !== "string" || !CURSOR.test(value.cursor)) return [];
    return [{ handle: value.handle, changed: value.changed === true, cursor: value.cursor, hasUnacked: value.has_unacked === true }];
  });
}

export function parseReserve(status: number, body: unknown, handle: string): ReserveOutcome {
  const error = object(object(body).error);
  // 404 for a handle the device does not cover is a refusal; any other 404 means the route is not served.
  if (status === 404) return object(error.details).resource === "handle" ? { kind: "refused" } : { kind: "unsupported" };
  if (status === 405) return { kind: "unsupported" };
  // The arbiter is not on for this handle, so there is no ring to ask for: the long-poll waiters keep it covered.
  if (status === 409 && error.code === "arbiter_off") return { kind: "unsupported" };
  if (status === 409 && error.code === "account_changed") return { kind: "revoked" };
  if (status === 401 || status === 403) return { kind: "revoked" };
  if (status >= 500 || status === 429) return { kind: "retry" };
  if (status !== 200) return { kind: "refused" };
  const value = object(body);
  if (value.handle !== undefined && value.handle !== handle) return { kind: "refused" };
  switch (value.decision) {
    case "grant":
      return typeof value.wake_id === "string" && UUID.test(value.wake_id)
        ? { kind: "answer", answer: { decision: "grant", wakeId: value.wake_id.toLowerCase() } } : { kind: "refused" };
    case "hold": {
      const seconds = typeof value.retry_after_seconds === "number" && Number.isFinite(value.retry_after_seconds) ? value.retry_after_seconds : 5;
      return { kind: "answer", answer: { decision: "hold", retryAfterSeconds: seconds } };
    }
    case "paused":
    case "already_handled":
    case "fenced_out":
      return { kind: "answer", answer: { decision: value.decision } };
    default:
      return { kind: "refused" };
  }
}

/** `POST /v4/inbox/watch/reserve` with the watch key. */
export async function httpReserve(origin: string, key: WatchKey, request: ReserveRequest, signal: AbortSignal): Promise<ReserveOutcome> {
  const response = await proxiedFetch(new URL("/v4/inbox/watch/reserve", origin), {
    method: "POST",
    headers: { ...keyHeaders(key), "content-type": "application/json" },
    body: JSON.stringify({
      handle: request.handle, cursor: request.cursor, idempotency_key: request.idempotencyKey, receiver_generation: request.generation,
    }),
    signal: boundedSignal(signal),
  });
  const body = await response.json().catch(() => undefined);
  return parseReserve(response.status, body, request.handle);
}
