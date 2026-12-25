// Codex host adapter for the Needwing local receiver (T20b).
//
// Transport: one long-lived `codex app-server` child speaking JSON-RPC over stdio (JSONL).
// Wake: thread/resume -> (turn/steer when a turn WE started is running, else turn/start); resolves when the turn is accepted.
//
// Protocol facts below were checked against codex-cli 0.172.0 itself (`codex app-server generate-ts`/`generate-json-schema`,
// a scratch-CODEX_HOME probe, `--strict-config`) and the vendor sources named in the PR description. Method and field names are
// never guessed; where the protocol cannot express something the comment says so ("GAP").

import { execFile } from "node:child_process";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { wakePrompt, type DetectResult, type HostAdapter, type ThreadRef, type WakeOutcome, type WakeRequest } from "../adapter.js";
import { hostEnv } from "../host-env.js";
import { RpcClosedError, RpcConnection, RpcError, type RpcHandlers } from "./codex-rpc.js";

/** First codex-cli release whose protocol this adapter was verified against. Older builds answer `unsupported_version`. */
/** The empty folder new Codex threads start in: `~/.needwing/mesh/codex-workspace` (preview builds used `~/.needwing/receiver/`; a stored thread keeps its own cwd). */
export const defaultCodexWorkspaceDir = (home: string = homedir()): string => join(home, ".needwing", "mesh", "codex-workspace");

export const MIN_CODEX_VERSION = "0.172.0";

/**
 * R16: the policy every unattended turn runs under. Nobody is at the keyboard, so a prompt would hang the turn; and the turn only
 * has to read and answer Needwing mail, so it gets no write access and no shell network.
 *
 * - `approvalPolicy: "never"`: the host never asks a human. (`AskForApproval` = untrusted | on-request | granular | never.)
 * - `approvalsReviewer: "user"`: approval requests are never routed to the automatic-review sub-agent, which could approve things.
 * - `sandbox: "read-only"` (thread level) / `sandboxPolicy: { type: "readOnly", networkAccess: false }` (turn level): shell and
 *   patch tools cannot write and shell commands have no network. MCP tools run in the host process, outside this sandbox.
 */
export const CODEX_UNATTENDED_POLICY = Object.freeze({
  approvalPolicy: "never",
  approvalsReviewer: "user",
  sandbox: "read-only",
  sandboxPolicy: Object.freeze({ type: "readOnly", networkAccess: false }),
} as const);

/**
 * R16 (T26j): the read-only sandbox still lets a shell READ the whole disk (~/.ssh, ~/.aws) while a Needwing tool is auto-approved, so a
 * prompt-injected wake could read a secret and send it out through `needwing_send`. The shell is therefore switched off for every turn
 * this adapter runs; only MCP tools remain.
 *
 * `features.shell_tool = false` is the vendor's own switch: openai/codex `codex-rs/core/src/tools/spec_plan.rs::add_shell_tools` returns
 * before registering `exec_command` / `write_stdin` when `Feature::ShellTool` (key `shell_tool`, stable, default on) is off, so the model is
 * never offered a shell. Checked on codex-cli 0.172.0 by capturing the `tools` a turn sends to a local mock model server: with the key
 * the list has no `exec_command`/`write_stdin`; without it it does. `view_image` (reads any image file on disk) and `multi_agent`
 * (sub-agents) are switched off too; those two are best effort (a future release may drop the key), the shell key is verified at startup.
 * Passed as `-c` on our own child, so it applies to every thread it loads (new or resumed) and never edits the user's config.toml.
 */
export const CODEX_UNATTENDED_FEATURES = Object.freeze({ shell_tool: false, view_image: false, multi_agent: false } as const);

/**
 * GAP (protocol): `approvalPolicy: "never"` + a read-only sandbox does NOT let an MCP tool run. Vendor source
 * `codex-rs/codex-mcp/src/mcp/mod.rs::mcp_permission_prompt_is_auto_approved` auto-approves an MCP prompt only when the tool's
 * `approval_mode` is `approve`, or the policy is `never` AND the sandbox allows full disk write. Otherwise the prompt is unanswerable
 * and the call is cancelled, so the assistant could never reach `needwing_inbox`. We do not loosen the sandbox. Instead the Needwing MCP
 * server's tools are approved by config (`mcp_servers.<name>.default_tools_approval_mode` / `.tools.<tool>.approval_mode`, enum
 * auto|prompt|writes|approve; the key is recognised by 0.172.0). It is passed as `-c` launch overrides on our own dedicated child, so
 * it applies to this child only and never edits the user's config.toml.
 */
export const DEFAULT_MCP_SERVER_NAME = "needwing";

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

export interface CodexLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

export interface CodexAdapterOptions {
  /** The codex executable. Default `codex`. */
  readonly command?: string;
  /**
   * Empty directory the app-server child and every NEW thread run in, so a project's own config and files are never in reach.
   * Default `~/.needwing/mesh/codex-workspace`, created mode 0700. (Resumed threads keep their own cwd: it is the user's.)
   */
  readonly workspaceDir?: string;
  /** The environment the child starts from. `NEEDWING_*` entries are always removed. Default: the receiver's own. */
  readonly env?: NodeJS.ProcessEnv;
  /** Name of the Needwing MCP server in the user's Codex config (`[mcp_servers.<name>]`). Default `needwing`. */
  readonly mcpServerName?: string;
  /**
   * Tighten the MCP approval to these tools only (`needwing_inbox`, ...). Default: every tool of the Needwing server.
   * Tools not listed keep Codex's own mode, which under approval `never` means the call is cancelled.
   */
  readonly approveTools?: readonly string[];
  /** Replace the whole spawn (tests, wrappers). The policy pins in {@link codexLaunchArgs} are then the caller's job. */
  readonly launch?: CodexLaunch;
  /** Hard cap for one `wake()`; the adapter contract is ~10 s. Default 9000 ms. */
  readonly wakeTimeoutMs?: number;
  /** Timeout for `initialize` and for `detect()` probes. Default 8000 ms. */
  readonly startupTimeoutMs?: number;
  /**
   * A `queued` wake is dropped with `failed/timeout` this long after `wake()` was called (an absolute deadline: re-queueing never
   * extends it). Default 30 s, the arbiter's ring deadline.
   */
  readonly queuedMaxAgeMs?: number;
  /** Most wakes held while their threads are busy, across all threads. More are `failed/host_unavailable`. Default 32. */
  readonly queueMax?: number;
  /** Content-free diagnostics: codes and ids only, never host output. */
  readonly log?: (event: CodexLogEvent) => void;
}

export type CodexLogEvent =
  | { readonly event: "wake"; readonly outcome: WakeOutcome["kind"]; readonly reason?: string; readonly threadId: string }
  | { readonly event: "turn_completed"; readonly threadId: string; readonly status: string }
  | { readonly event: "server_request_declined"; readonly method: string }
  | { readonly event: "child_closed" }
  | { readonly event: "rpc_error"; readonly method: string; readonly code: number };

/** Why `chooseThread` could not produce a thread. */
export class CodexAdapterError extends Error {
  constructor(
    readonly code: "host_unavailable" | "thread_gone" | "policy_refused" | "timeout" | "protocol_error",
  ) {
    super(code);
    this.name = "CodexAdapterError";
  }
}

/**
 * Launch arguments for the dedicated app-server child. `-c key=value` is the documented dotted-path override
 * (`codex app-server --help`); values are TOML.
 */
export function codexLaunchArgs(options: Pick<CodexAdapterOptions, "mcpServerName" | "approveTools"> = {}): string[] {
  const server = options.mcpServerName ?? DEFAULT_MCP_SERVER_NAME;
  if (!BARE_KEY.test(server)) throw new TypeError("mcpServerName must be a bare TOML key");
  const args = ["app-server", "-c", `approval_policy="${CODEX_UNATTENDED_POLICY.approvalPolicy}"`, "-c", `sandbox_mode="${CODEX_UNATTENDED_POLICY.sandbox}"`];
  for (const [feature, enabled] of Object.entries(CODEX_UNATTENDED_FEATURES)) args.push("-c", `features.${feature}=${enabled}`);
  if (options.approveTools === undefined) {
    args.push("-c", `mcp_servers.${server}.default_tools_approval_mode="approve"`);
  } else {
    // A narrow list: pin the server default to `prompt` (cancelled under approval `never`) so a wider default in the user's
    // config.toml cannot approve the tools that are not listed.
    args.push("-c", `mcp_servers.${server}.default_tools_approval_mode="prompt"`);
    for (const tool of options.approveTools) {
      if (!BARE_KEY.test(tool)) throw new TypeError("approveTools entries must be bare TOML keys");
      args.push("-c", `mcp_servers.${server}.tools.${tool}.approval_mode="approve"`);
    }
  }
  return args;
}

/**
 * Notifications the adapter never needs. Opting out keeps message and tool content out of this process altogether (R1) and keeps
 * the pipe quiet. We keep turn/started, turn/completed, thread/status/changed and error.
 */
const OPT_OUT_NOTIFICATIONS = [
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "item/commandExecution/terminalInteraction",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/mcpToolCall/progress",
  "item/autoApprovalReview/started",
  "item/autoApprovalReview/completed",
  "rawResponseItem/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "thread/tokenUsage/updated",
  "command/exec/outputDelta",
  "process/outputDelta",
] as const;

/**
 * Nobody is at the keyboard, so every request the host sends us is answered with a refusal. An unanswered server request would
 * park the turn forever (openai/codex#45361: an unanswered `mcpServer/elicitation/request` hung every later turn).
 * Returns the JSON-RPC result, or throws {@link RpcError} for methods that have no refusal shape.
 */
export function declineServerRequest(method: string): unknown {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { decision: { denied: { rejection: "unattended" } } };
    default:
      // item/tool/call, account/chatgptAuthTokens/refresh, attestation/generate and anything new.
      throw new RpcError(-32601, "not supported by this client");
  }
}

interface ThreadState {
  /** thread/resume (or thread/start) succeeded in this child and the policy echo matched. */
  ready: boolean;
  status: "idle" | "active" | "unknown";
  /** The thread waits on approval or user input: someone is engaged with it. */
  blocked: boolean;
  activeTurnId?: string;
  /** Turns this adapter started, i.e. turns that run under {@link CODEX_UNATTENDED_POLICY}. */
  readonly ours: Set<string>;
  /** The last turn ids that completed. `turn/completed` can arrive before the `turn/start` response; such a turn must not be marked active. */
  readonly completed: Set<string>;
  /** Serialises wakes per thread so two rings never both `turn/start`. */
  lock: Promise<unknown>;
}

interface Session {
  readonly rpc: RpcConnection;
  readonly threads: Map<string, ThreadState>;
  /** The empty directory new threads start in. */
  readonly workspace: string;
}

/** One wake as the adapter carries it: the request plus the absolute deadline fixed when `wake()` was called. */
interface WakeContext {
  readonly handleId: string;
  readonly wakeId: string;
  readonly threadId: string;
  readonly signal: AbortSignal | undefined;
  /** Epoch ms. Never moved: a wake that is queued again keeps the deadline it started with. */
  readonly expiresAt: number;
}

interface QueuedWake extends WakeContext {
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
}

type Deadline = AbortSignal;

const COMPLETED_MEMORY = 64;

const failed = (reason: Extract<WakeOutcome, { kind: "failed" }>["reason"]): WakeOutcome => ({ kind: "failed", reason });

export class CodexAdapter implements HostAdapter {
  readonly kind = "codex" as const;

  private readonly command: string;
  private readonly launch: CodexLaunch;
  private readonly wakeTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly queuedMaxAgeMs: number;
  private readonly queueMax: number;
  private readonly workspaceDir: string;
  private session?: Promise<Session>;
  private liveSession?: Session;
  private closed = false;
  private readonly queue = new Map<string, QueuedWake[]>();
  private readonly listeners: Array<(handleId: string, wakeId: string, outcome: WakeOutcome) => void> = [];

  constructor(private readonly options: CodexAdapterOptions = {}) {
    this.command = options.command ?? "codex";
    this.launch = options.launch ?? { command: this.command, args: codexLaunchArgs(options) };
    this.wakeTimeoutMs = options.wakeTimeoutMs ?? 9000;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 8000;
    this.queuedMaxAgeMs = options.queuedMaxAgeMs ?? 30_000;
    this.queueMax = options.queueMax ?? 32;
    this.workspaceDir = resolve(options.workspaceDir ?? defaultCodexWorkspaceDir());
  }

  // ---- HostAdapter -------------------------------------------------------------------------------------------------------

  async detect(): Promise<DetectResult> {
    try {
      const version = await this.cliVersion();
      if (version === "not_installed") return { available: false, reason: "not_installed" };
      if (version === undefined) return { available: false, reason: "error" };
      if (compareVersions(version, MIN_CODEX_VERSION) < 0) return { available: false, reason: "unsupported_version" };
      const signal = AbortSignal.timeout(this.startupTimeoutMs);
      const session = await this.ensureSession(signal);
      // `account/read` without refresh answers locally; account null + requiresOpenaiAuth means nobody is signed in.
      const account = (await session.rpc.request("account/read", { refreshToken: false }, { timeoutMs: this.startupTimeoutMs, signal })) as {
        account?: unknown;
        requiresOpenaiAuth?: unknown;
      };
      if (account.account === null && account.requiresOpenaiAuth === true) return { available: false, reason: "not_signed_in" };
      return { available: true, version };
    } catch {
      return { available: false, reason: "error" };
    }
  }

  async chooseThread(choice: { readonly existingId?: string; readonly title?: string }): Promise<ThreadRef> {
    const signal = AbortSignal.timeout(this.startupTimeoutMs);
    try {
      const session = await this.ensureSession(signal);
      if (choice.existingId !== undefined) {
        const resumed = await this.resume(session, choice.existingId, signal);
        return { id: choice.existingId, title: resumed.name ?? choice.title ?? "Needwing" };
      }
      const title = choice.title ?? "Needwing";
      const { approvalPolicy, approvalsReviewer, sandbox } = CODEX_UNATTENDED_POLICY;
      const started = (await session.rpc.request(
        "thread/start",
        { approvalPolicy, approvalsReviewer, sandbox, cwd: session.workspace },
        { timeoutMs: this.startupTimeoutMs, signal },
      )) as StartLike;
      this.requirePinned(started);
      const id = started.thread?.id;
      if (typeof id !== "string") throw new CodexAdapterError("protocol_error");
      // Verified on 0.172.0: a named, not-yet-used thread is persisted and can be resumed from a later process.
      await session.rpc.request("thread/name/set", { threadId: id, name: title }, { timeoutMs: this.startupTimeoutMs, signal });
      const state = this.threadState(session, id);
      state.ready = true;
      state.status = "idle";
      return { id, title };
    } catch (error) {
      throw error instanceof CodexAdapterError ? error : new CodexAdapterError(this.classify(error, "resume"));
    }
  }

  async wake(request: WakeRequest): Promise<WakeOutcome> {
    const ctx: WakeContext = { handleId: request.handleId, wakeId: request.wakeId, threadId: request.thread.id, signal: request.signal, expiresAt: Date.now() + this.queuedMaxAgeMs };
    const outcome = await this.safeDeliver(ctx);
    this.options.log?.({ event: "wake", outcome: outcome.kind, ...(outcome.kind === "failed" ? { reason: outcome.reason } : {}), threadId: request.thread.id });
    return outcome;
  }

  onQueuedDelivered(listener: (handleId: string, wakeId: string, outcome: WakeOutcome) => void): void {
    this.listeners.push(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.dropAllQueued("host_unavailable");
    const pending = this.session;
    this.session = undefined;
    this.liveSession = undefined;
    if (pending) {
      try {
        await (await pending).rpc.close();
      } catch {
        // never started
      }
    }
  }

  // ---- delivery ----------------------------------------------------------------------------------------------------------

  /** Never throws: every error becomes a `failed` outcome. */
  private async safeDeliver(ctx: WakeContext): Promise<WakeOutcome> {
    if (this.closed) return failed("host_unavailable");
    // The wake's own absolute deadline bounds the delivery too: a wake picked up from the queue just before it expires must not
    // be started up to `wakeTimeoutMs` after its ring is over.
    const signals = [AbortSignal.timeout(Math.max(1, Math.min(this.wakeTimeoutMs, ctx.expiresAt - Date.now())))];
    if (ctx.signal) signals.push(ctx.signal);
    const deadline = AbortSignal.any(signals);
    try {
      const session = await this.ensureSession(deadline);
      const state = this.threadState(session, ctx.threadId);
      return await this.serialised(state, () => this.deliver(session, state, ctx, deadline));
    } catch (error) {
      return failed(this.classify(error, "turn"));
    }
  }

  private async deliver(session: Session, state: ThreadState, ctx: WakeContext, deadline: Deadline): Promise<WakeOutcome> {
    const { wakeId, threadId } = ctx;
    if (!state.ready) await this.resume(session, threadId, deadline);

    // The user (or anything we did not start) is on the thread: never interrupt, never add input to a turn that runs under a
    // looser policy than ours. `turn/steer` accepts no policy override (vendor docs: "doesn't accept turn-level overrides"), so
    // steering a foreign turn would run our prompt under the user's policy.
    const foreignTurn = state.activeTurnId !== undefined && !state.ours.has(state.activeTurnId);
    if (state.blocked || foreignTurn || (state.status === "active" && state.activeTurnId === undefined)) {
      return this.enqueue(ctx);
    }

    if (state.activeTurnId !== undefined) {
      try {
        await this.call(session, "turn/steer", { threadId, expectedTurnId: state.activeTurnId, input: textInput(wakeId) }, deadline);
        return { kind: "steered" };
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        this.options.log?.({ event: "rpc_error", method: "turn/steer", code: error.code });
        // Verified message on 0.172.0: "no active turn to steer" (the turn ended between our bookkeeping and the call).
        if (!/no active turn/i.test(error.message)) {
          state.activeTurnId = undefined;
          state.status = "unknown";
          return this.enqueue(ctx);
        }
        state.activeTurnId = undefined;
        state.status = "idle";
      }
    }

    const { approvalPolicy, approvalsReviewer, sandboxPolicy } = CODEX_UNATTENDED_POLICY;
    // The full policy rides on every turn/start; turn-level overrides persist for later turns of the thread too.
    const started = (await this.call(session, "turn/start", { threadId, input: textInput(wakeId), approvalPolicy, approvalsReviewer, sandboxPolicy }, deadline)) as {
      turn?: { id?: unknown; status?: unknown };
    };
    const turnId = started.turn?.id;
    if (typeof turnId !== "string") return failed("protocol_error");
    // `turn/completed` may have been read before this response: such a turn is over and must not become the active one.
    if (!state.completed.has(turnId)) {
      state.ours.add(turnId);
      if (started.turn?.status === "inProgress") {
        state.activeTurnId = turnId;
        state.status = "active";
      }
    }
    return { kind: "started" };
  }

  /** `thread/resume` under the pinned policy, then check the host echoed exactly that policy back. */
  private async resume(session: Session, threadId: string, signal: AbortSignal): Promise<{ name: string | null }> {
    const { approvalPolicy, approvalsReviewer, sandbox } = CODEX_UNATTENDED_POLICY;
    const resumed = (await this.call(session, "thread/resume", { threadId, approvalPolicy, approvalsReviewer, sandbox, excludeTurns: true }, signal)) as StartLike;
    this.requirePinned(resumed);
    const state = this.threadState(session, threadId);
    const status = resumed.thread?.status;
    state.ready = true;
    if (status?.type === "active") {
      state.status = "active";
      state.blocked = Array.isArray(status.activeFlags) && status.activeFlags.length > 0;
    } else {
      state.status = status?.type === "idle" || status?.type === "notLoaded" ? "idle" : "unknown";
      state.blocked = false;
    }
    return { name: typeof resumed.thread?.name === "string" ? resumed.thread.name : null };
  }

  /**
   * The host may clamp our overrides (managed requirements). A wake must not run unless the effective policy is exactly the pinned one.
   * GAP: turn/start's response does not echo the effective policy, so this check covers thread/start and thread/resume only.
   */
  private requirePinned(response: StartLike): void {
    const sandbox = response.sandbox;
    const ok =
      response.approvalPolicy === CODEX_UNATTENDED_POLICY.approvalPolicy &&
      response.approvalsReviewer === CODEX_UNATTENDED_POLICY.approvalsReviewer &&
      sandbox?.type === "readOnly" &&
      sandbox.networkAccess === false;
    if (!ok) throw new CodexAdapterError("policy_refused");
  }

  private async call(session: Session, method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    try {
      return await session.rpc.request(method, params, { timeoutMs: this.wakeTimeoutMs, signal });
    } catch (error) {
      if (error instanceof RpcError) this.options.log?.({ event: "rpc_error", method, code: error.code });
      throw error;
    }
  }

  private serialised<T>(state: ThreadState, work: () => Promise<T>): Promise<T> {
    const run = state.lock.then(work, work);
    state.lock = run.catch(() => undefined);
    return run;
  }

  /**
   * GAP (protocol): there is no "user is typing" signal. The closest facts app-server exposes are the thread status (`active`,
   * flags `waitingOnApproval` / `waitingOnUserInput`) and turn ids; those only cover activity inside THIS app-server process.
   * A user driving the same thread from another Codex process is invisible here. So "queued" means: a turn we did not start is
   * running, or the thread waits on approval/input, or we cannot tell. We deliver when `thread/status/changed` or `turn/completed`
   * says the thread went idle.
   */
  private enqueue(ctx: WakeContext): WakeOutcome {
    // Abort and the deadline are checked first: a wake nobody waits for any more must not sit in the queue.
    if (ctx.signal?.aborted || Date.now() >= ctx.expiresAt) return failed("timeout");
    const list = this.queue.get(ctx.threadId) ?? [];
    if (list.some((entry) => entry.handleId === ctx.handleId && entry.wakeId === ctx.wakeId)) return { kind: "queued" };
    if (this.queuedCount() >= this.queueMax) return failed("host_unavailable");
    const entry: QueuedWake = { ...ctx };
    // The timer runs to the wake's own absolute deadline, never `now + max age`, so queueing again cannot extend it.
    entry.timer = setTimeout(() => this.drop(entry), Math.max(1, ctx.expiresAt - Date.now()));
    entry.timer.unref();
    if (ctx.signal) {
      entry.onAbort = () => this.drop(entry);
      ctx.signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    list.push(entry);
    this.queue.set(ctx.threadId, list);
    return { kind: "queued" };
  }

  private queuedCount(): number {
    let count = 0;
    for (const list of this.queue.values()) count += list.length;
    return count;
  }

  private disarm(entry: QueuedWake): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.onAbort = undefined;
  }

  /** The deadline passed or the request was aborted while the wake waited for an idle thread. */
  private drop(entry: QueuedWake): void {
    const list = this.queue.get(entry.threadId) ?? [];
    const index = list.indexOf(entry);
    if (index < 0) return;
    list.splice(index, 1);
    if (list.length === 0) this.queue.delete(entry.threadId);
    this.disarm(entry);
    this.emit(entry.handleId, entry.wakeId, failed("timeout"));
  }

  private dropAllQueued(reason: Extract<WakeOutcome, { kind: "failed" }>["reason"]): void {
    const all = [...this.queue.values()].flat();
    this.queue.clear();
    for (const entry of all) {
      this.disarm(entry);
      this.emit(entry.handleId, entry.wakeId, failed(reason));
    }
  }

  private emit(handleId: string, wakeId: string, outcome: WakeOutcome): void {
    for (const listener of this.listeners) {
      try {
        listener(handleId, wakeId, outcome);
      } catch {
        // a listener must not break delivery
      }
    }
  }

  /** The thread went idle: deliver what waited, oldest first. The first becomes a turn; the rest steer into it. */
  private async flush(threadId: string): Promise<void> {
    const list = this.queue.get(threadId);
    if (!list || list.length === 0) return;
    this.queue.delete(threadId);
    for (const entry of list) this.disarm(entry);
    for (const [index, entry] of list.entries()) {
      // Disarmed while earlier entries deliver, so check here whether this one is still wanted.
      const outcome = entry.signal?.aborted || Date.now() >= entry.expiresAt ? failed("timeout") : await this.safeDeliver(entry);
      if (outcome.kind === "queued") {
        // Still busy: safeDeliver re-queued it under its ORIGINAL deadline. Keep the rest behind it, in order.
        for (const rest of list.slice(index + 1)) {
          const again = this.enqueue(rest);
          if (again.kind !== "queued") this.emit(rest.handleId, rest.wakeId, again);
        }
        return;
      }
      this.options.log?.({ event: "wake", outcome: outcome.kind, ...(outcome.kind === "failed" ? { reason: outcome.reason } : {}), threadId });
      this.emit(entry.handleId, entry.wakeId, outcome);
    }
  }

  // ---- session -----------------------------------------------------------------------------------------------------------

  private ensureSession(signal: AbortSignal): Promise<Session> {
    if (this.closed) return Promise.reject(new RpcClosedError("closed", "adapter closed"));
    this.session ??= this.openSession().catch((error) => {
      this.session = undefined;
      throw error;
    });
    return raceAbort(this.session, signal);
  }

  private async openSession(): Promise<Session> {
    const session: { current?: Session } = {};
    const handlers: RpcHandlers = {
      onNotification: (method, params) => session.current && this.onNotification(session.current, method, params),
      onServerRequest: (method) => {
        this.options.log?.({ event: "server_request_declined", method });
        return declineServerRequest(method);
      },
      onClose: () => {
        if (this.liveSession === session.current) {
          this.session = undefined;
          this.liveSession = undefined;
        }
        this.options.log?.({ event: "child_closed" });
        if (!this.closed) this.dropAllQueued("host_unavailable");
      },
    };
    const workspace = await this.prepareWorkspace();
    const rpc = await RpcConnection.open({ command: this.launch.command, args: this.launch.args, env: hostEnv(this.options.env ?? process.env), cwd: workspace }, handlers);
    const opened: Session = { rpc, threads: new Map(), workspace };
    session.current = opened;
    try {
      await rpc.request(
        "initialize",
        {
          clientInfo: { name: "needwing_mesh", title: "Needwing Mesh", version: "0.0.0" },
          capabilities: { experimentalApi: false, requestAttestation: false, optOutNotificationMethods: [...OPT_OUT_NOTIFICATIONS] },
        },
        { timeoutMs: this.startupTimeoutMs },
      );
      rpc.notify("initialized", {});
      await this.requireShellOff(rpc, workspace);
    } catch (error) {
      await rpc.close();
      throw error;
    }
    this.liveSession = opened;
    return opened;
  }

  /**
   * The empty, owner-only directory the child runs in. Created on first use; an existing one must be a real directory we own (not a
   * symlink someone planted) and is tightened to 0700.
   */
  private async prepareWorkspace(): Promise<string> {
    const dir = this.workspaceDir;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const info = await lstat(dir);
      if (!info.isDirectory()) throw new CodexAdapterError("host_unavailable");
      if (process.platform !== "win32") {
        if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new CodexAdapterError("host_unavailable");
        if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
      }
      return dir;
    } catch (error) {
      throw error instanceof CodexAdapterError ? error : new CodexAdapterError("host_unavailable");
    }
  }

  /**
   * R16: an unattended turn must not have a shell. A `-c` override that the host does not recognise is only a warning, and managed
   * requirements can force a feature on, so read the EFFECTIVE config back and refuse to run unless the shell is off.
   */
  private async requireShellOff(rpc: RpcConnection, workspace: string): Promise<void> {
    const response = (await rpc.request("config/read", { includeLayers: false, cwd: workspace }, { timeoutMs: this.startupTimeoutMs })) as {
      config?: { features?: Record<string, unknown> | null } | null;
    };
    if (response?.config?.features?.shell_tool !== false) throw new CodexAdapterError("policy_refused");
  }

  private onNotification(session: Session, method: string, params: unknown): void {
    const body = (params ?? {}) as { threadId?: unknown; turn?: { id?: unknown; status?: unknown }; status?: { type?: unknown; activeFlags?: unknown } };
    const threadId = typeof body.threadId === "string" ? body.threadId : undefined;
    if (threadId === undefined) return;
    const state = session.threads.get(threadId);
    if (!state) return;
    if (method === "turn/started" && typeof body.turn?.id === "string") {
      if (state.completed.has(body.turn.id)) return; // read out of order: that turn is already over
      state.activeTurnId = body.turn.id;
      state.status = "active";
    } else if (method === "turn/completed" && typeof body.turn?.id === "string") {
      state.completed.add(body.turn.id);
      if (state.completed.size > COMPLETED_MEMORY) state.completed.delete(state.completed.values().next().value as string);
      // Also when we never saw which turn is active (status active, id unknown): a completion then ends what we could not name.
      if (state.activeTurnId === undefined || state.activeTurnId === body.turn.id) {
        state.activeTurnId = undefined;
        state.status = "idle";
        state.blocked = false;
      }
      state.ours.delete(body.turn.id);
      this.options.log?.({ event: "turn_completed", threadId, status: typeof body.turn.status === "string" ? body.turn.status : "unknown" });
      void this.flush(threadId);
    } else if (method === "thread/status/changed" && body.status && typeof body.status.type === "string") {
      if (body.status.type === "active") {
        state.status = "active";
        state.blocked = Array.isArray(body.status.activeFlags) && body.status.activeFlags.length > 0;
      } else {
        state.status = body.status.type === "idle" || body.status.type === "notLoaded" ? "idle" : "unknown";
        state.blocked = false;
        if (state.status === "idle") {
          state.activeTurnId = undefined;
          void this.flush(threadId);
        }
      }
    }
  }

  private threadState(session: Session, threadId: string): ThreadState {
    let state = session.threads.get(threadId);
    if (!state) {
      state = { ready: false, status: "unknown", blocked: false, ours: new Set(), completed: new Set(), lock: Promise.resolve() };
      session.threads.set(threadId, state);
    }
    return state;
  }

  // ---- errors and probes -------------------------------------------------------------------------------------------------

  /**
   * GAP (protocol): app-server answers every client mistake with code -32600 and a free-text message, so "thread gone" and
   * "policy refused" are recognised by message. Verified messages on 0.172.0: `no rollout found for thread id <id>`,
   * `invalid session id: ...`, `thread not loaded: <id>`, `no active turn to steer`.
   */
  private classify(error: unknown, phase: "resume" | "turn"): Extract<WakeOutcome, { kind: "failed" }>["reason"] {
    if (error instanceof CodexAdapterError) return error.code;
    if (error instanceof RpcClosedError) return error.why === "timeout" || error.why === "aborted" ? "timeout" : "host_unavailable";
    if (error instanceof RpcError) {
      if (/no rollout found|invalid session id|thread not (loaded|found)/i.test(error.message)) return "thread_gone";
      if (phase === "turn" && /approval|sandbox|permission|requirement|not allowed|constrain/i.test(error.message)) return "policy_refused";
    }
    return "protocol_error";
  }

  private cliVersion(): Promise<string | "not_installed" | undefined> {
    return new Promise((resolve) => {
      execFile(this.command, ["--version"], { timeout: this.startupTimeoutMs, env: this.options.env, windowsHide: true }, (error, stdout) => {
        if (error) return resolve((error as NodeJS.ErrnoException).code === "ENOENT" ? "not_installed" : undefined);
        resolve(/(\d+\.\d+\.\d+)/.exec(String(stdout))?.[1]);
      });
    });
  }
}

interface StartLike {
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: { type?: unknown; networkAccess?: unknown };
  thread?: { id?: unknown; name?: unknown; status?: { type?: unknown; activeFlags?: unknown } };
}

/** The wake prompt is the only text that ever leaves this adapter (R1). */
const textInput = (wakeId: string): unknown[] => [{ type: "text", text: wakePrompt(wakeId), text_elements: [] }];

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RpcClosedError("aborted", "aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RpcClosedError("aborted", "aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createCodexAdapter(options: CodexAdapterOptions = {}): CodexAdapter {
  return new CodexAdapter(options);
}
