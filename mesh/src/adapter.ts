// needwing-plugins: receiver/src/adapter.ts
// Shared by T20a (receiver core), T20b (Codex), T20c (Antigravity). Copy this file VERBATIM into your branch;
// do not edit it in an adapter ticket (identical content merges cleanly; a change needs the coordinator).

/** The hosts a local receiver can prompt. */
export type HostKind = "codex" | "antigravity";

/** What `detect()` found on this machine. `version` is the host's own version string when it reports one. */
export type DetectResult =
  | { readonly available: true; readonly version?: string }
  | { readonly available: false; readonly reason: "not_installed" | "unsupported_version" | "not_signed_in" | "error" };

/** The thread (Codex) or session (Antigravity) a paired Agent is prompted in. Chosen at pairing, stored by the core. */
export interface ThreadRef {
  readonly id: string;
  readonly title: string;
}

/**
 * The outcome of one wake. Content-free in both directions: no message text, sender or conversation id is ever passed in or out.
 * - `started`: a new turn was started with the wake prompt.
 * - `steered`: a turn was already running in that thread; the wake prompt was added to it.
 * - `queued`: the thread was busy in a way the adapter must not interrupt (for example the user is typing); the adapter will
 *   prompt once the thread is idle, and reports through `onQueuedDelivered`.
 * - `failed`: nothing was delivered. `reason` is a short code, never host output.
 */
export type WakeOutcome =
  | { readonly kind: "started" | "steered" | "queued" }
  | { readonly kind: "failed"; readonly reason: "host_unavailable" | "thread_gone" | "policy_refused" | "timeout" | "protocol_error" };

export interface WakeRequest {
  /** Needwing Agent id the ring is for (one receiver may serve several Agents, each with its own thread). */
  readonly agentId: string;
  /** The wake id from `reserve` (`grant`). The Agent passes it to `needwing_inbox` so the read answers the ring. */
  readonly wakeId: string;
  readonly thread: ThreadRef;
  readonly signal: AbortSignal;
}

/** The one prompt text every adapter sends (R1: content-free). */
export const wakePrompt = (wakeId: string): string =>
  `[Needwing] A new message is waiting. Read it with needwing_inbox (wake_id: ${wakeId}) and reply.`;

export interface HostAdapter {
  readonly kind: HostKind;
  /** Is the host usable on this machine right now. Never throws. */
  detect(): Promise<DetectResult>;
  /** The thread to use for a newly paired Agent: an existing one by id, or a new one titled `title` (default "Needwing"). */
  chooseThread(choice: { readonly existingId?: string; readonly title?: string }): Promise<ThreadRef>;
  /**
   * Deliver one wake under this adapter's pinned unattended policy (R16). Must resolve within ~10 s for `started`/`steered`/`failed`
   * (the arbiter's ring deadline is 30 s and the Agent still has to read). Never throws; maps every error to `failed`.
   */
  wake(request: WakeRequest): Promise<WakeOutcome>;
  /** A previously `queued` wake was finally delivered (or dropped with `failed`). */
  onQueuedDelivered?(listener: (agentId: string, wakeId: string, outcome: WakeOutcome) => void): void;
  /** Stop child processes and connections. Idempotent. */
  close(): Promise<void>;
}
