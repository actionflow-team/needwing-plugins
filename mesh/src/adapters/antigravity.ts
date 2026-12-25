// needwing-plugins: mesh/src/adapters/antigravity.ts
// Antigravity CLI host adapter: wakes an idle Antigravity session by prompting it through `agy acp`, the Agent Client
// Protocol (ACP) server of Antigravity CLI (JSON-RPC over stdio). Content-free (R1): the only text ever sent is
// `wakePrompt(wakeId)`; nothing the host says is logged, stored or returned.
//
// Vendor sources (read 2026-12-07; nothing here comes from memory):
//   ACP v1 spec   https://github.com/agentclientprotocol/handle-client-protocol/tree/main/docs/protocol/v1
//                 (initialization, session-setup, session-modes, session-list, prompt-turn, tool-calls, transports, error)
//   agy ACP guide https://antigravity.google/docs/ide/extensions/acp   (command, flags, permissions, sessions, steering)
//                 https://antigravity.google/docs/cli/acp              (`agy acp`, stdio, `agy acp --help` to confirm support)
//   agy permissions https://antigravity.google/docs/permissions        (presets, deny/ask/allow lists, terminal sandbox)
//   Early `end_turn` (vendor tracker and forum; agy 1.4.x to 1.5.x):
//     https://github.com/stablyai/orca/issues/40447                    end_turn once the planner step goes IDLE while background
//                                                                       tasks or subagents still run; their later reactive wake-up
//                                                                       emits no session/update until the next prompt
//     https://discuss.ai.google.dev/t/add-wire-level-boundaries-read-receipts-and-capability-signaling-for-mid-turn-steering-agy-acp/210161
//                                                                       a second prompt during a turn steers it; the first prompt
//                                                                       answers end_turn before its chunks finish, and a prompt sent
//                                                                       while a permission/question is pending fails with -32603
//     https://github.com/google-antigravity/antigravity-cli/issues/1581 empty end_turn (zero updates) repeating forever on a wedged
//                                                                       session; a tool call left `pending` across end_turn
//     https://github.com/google-antigravity/antigravity-cli/issues/1487 a cancelled step ends the turn as an empty end_turn
//   Permission request shape and gaps:
//     https://github.com/google-antigravity/antigravity-cli/issues/1897 (title `Run mcp_<server>_<tool>`, kind `other`, options allow_once/reject_once)
//     https://github.com/google-antigravity/antigravity-cli/issues/1450 (some versions run MCP calls without asking)
//     https://github.com/google-antigravity/antigravity-cli/issues/1785 and /1781 (settings allow/deny rules are not honoured under ACP)
//     https://github.com/google-antigravity/antigravity-cli/issues/1443 (modes over ACP: default, accept-edits, plan)
//
// R16 policy pinned for every turn this adapter starts (Antigravity cannot filter tools per turn):
//   1. `agy acp --sandbox`: terminal sandbox restrictions on. `--dangerously-skip-permissions` is never passed.
//   2. Session mode pinned to `default` ("ask before edits and commands"), re-pinned before each prompt if the host moved it.
//   3. Every `session/request_permission` is answered here. Only an MCP tool call of the Needwing server whose tool name is a
//      Needwing tool is allowed, and only with an `allow_once` option. Everything else gets `reject_once` (never an `*_always`
//      option, which the host would remember). Unknown agent-to-client requests (fs/*, terminal/*) get "method not found";
//      the client advertises no capabilities.
//   4. New sessions open in a dedicated empty workspace directory, so "workspace only" file access means nothing of the user's.
//   5. An existing session is used only if the host reports its cwd and that cwd is the receiver's own workspace (T26o). The Default
//      preset reads files and runs sandboxed commands inside a session's workspace WITHOUT a `session/request_permission`, so the gate in 3
//      never sees them; in the user's project that is `.env`, readable while `needwing_send` is allowed. Unknown location = refused.

import { execFile, spawn as nodeSpawn } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { wakePrompt } from "../adapter.js";
import type { DetectResult, HostAdapter, ThreadRef, WakeOutcome, WakeRequest } from "../adapter.js";
import { ConnectionClosedError, RpcError, RpcPeer, RpcTimeoutError } from "../acp/rpc.js";
import { hostEnv } from "../host-env.js";
import type { RpcChild } from "../acp/rpc.js";

/** The arguments `agy` is always started with. Fixed here so no caller can loosen the policy. */
export const AGY_ARGS: readonly string[] = Object.freeze(["acp", "--sandbox"]);

/** The most restrictive session mode that still lets the assistant call the Needwing tools (see header). */
export const PINNED_MODE_ID = "default";

/** Tool output that says the step went to the background: more work may follow the `end_turn` (Orca #40447). */
const BACKGROUND_HINT = /running as a background task/i;

/** Session updates that mean the host is working, as opposed to bookkeeping (usage, commands, titles, mode). */
const CONTENT_UPDATES: ReadonlySet<string> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

const TOOL_KINDS: ReadonlySet<string> = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);

/**
 * The ACP tool kinds a verified Needwing MCP call may carry (`undefined` = the host sent none). Hosts label an MCP call by what the
 * tool does, not by a fixed kind, so a read-only Needwing tool arrives as `read`, `search` or `fetch`. `execute`, `edit`, `delete`,
 * `move` and `switch_mode` are refused even when `_meta.mcp` names Needwing: those describe the host running a command or changing
 * files or its own mode, which a Needwing tool call never is (a forged `_meta` on such a call must not get an allow). `think` is not a call.
 */
const NEEDWING_CALL_KINDS: ReadonlySet<string | undefined> = new Set([undefined, "other", "read", "fetch", "search"]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export type AntigravityErrorCode =
  | "not_installed"
  | "not_signed_in"
  | "unsupported_version"
  | "host_unavailable"
  | "thread_gone"
  | "policy_refused"
  | "timeout"
  | "protocol_error";

/** Thrown by `chooseThread`; `wake` and `detect` map the same codes to their own result types and never throw. */
export class AntigravityError extends Error {
  constructor(readonly code: AntigravityErrorCode) {
    super(code);
    this.name = "AntigravityError";
  }
}

export interface Timing {
  /**
   * Budget for one wake to reach `started`/`failed` (connect, open session, first sign of work). A slow first token is normal for an
   * agent, so this sits well above the interface's ~10 s hint but inside the arbiter's 30 s ring deadline (the assistant still has to read).
   */
  readonly startMs: number;
  /** Budget for `initialize`. */
  readonly initMs: number;
  /** Budget for `chooseThread`. */
  readonly chooseMs: number;
  /** The guard: quiet time after a turn's `end_turn` before the thread counts as idle. */
  readonly settleMs: number;
  /** The same, when the turn started a background task (more work may follow on its own). */
  readonly backgroundSettleMs: number;
  /** The guard: how long a tool call still `pending`/`in_progress` after `end_turn` keeps the thread busy. */
  readonly openToolMaxMs: number;
  /** A turn that never ends is cancelled after this long. */
  readonly turnMaxMs: number;
  /** After that cancel, the thread is freed this long later even if the host never answers. */
  readonly cancelGraceMs: number;
  /** A queued wake older than this is dropped with `failed: timeout` (the ring it answers is over after 30 s). */
  readonly queueMaxWaitMs: number;
  /** Most wakes held per thread. */
  readonly queueMax: number;
  /** Wait before retrying a prompt the host refused because it waits for a permission or question answer. */
  readonly busyRetryMs: number;
  /** Budget for each `agy --version` / `agy acp --help` probe. */
  readonly probeMs: number;
}

export const DEFAULT_TIMING: Timing = Object.freeze({
  startMs: 20_000,
  initMs: 6_000,
  chooseMs: 20_000,
  settleMs: 3_000,
  backgroundSettleMs: 20_000,
  openToolMaxMs: 20_000,
  turnMaxMs: 15 * 60_000,
  cancelGraceMs: 5_000,
  queueMaxWaitMs: 30_000,
  queueMax: 8,
  busyRetryMs: 2_000,
  probeMs: 5_000,
});

/** Content-free observations, for the receiver's own log. Never carries host output, titles, paths or ids. */
export type AdapterEvent =
  | { readonly type: "host"; readonly state: "started" | "exited" }
  | { readonly type: "permission"; readonly decision: "allow" | "reject"; readonly kind: string }
  | {
      readonly type: "guard";
      readonly rule:
        | "end_turn_held"
        | "empty_turn"
        | "background_hint"
        | "open_tool_hold"
        | "open_tool_expired"
        | "unsolicited_activity"
        | "busy_rejected"
        | "start_timeout"
        | "turn_max";
    };

export type SpawnFn = (command: string, args: readonly string[], options: { readonly cwd: string }) => RpcChild;
export interface ProbeResult {
  readonly missing: boolean;
  readonly code: number | null;
  readonly stdout: string;
}
export type ProbeFn = (args: readonly string[]) => Promise<ProbeResult>;

export interface PermissionPolicy {
  /** MCP server names (as the user's `agy` config calls them) that are Needwing. */
  readonly servers: readonly string[];
  /** Which tools of those servers an unattended turn may call. */
  readonly tool: (name: string) => boolean;
}

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = Object.freeze({
  servers: Object.freeze(["needwing"]),
  tool: (name: string) => /^needwing_[a-z0-9_]+$/.test(name),
});

export interface AntigravityAdapterOptions {
  /** The `agy` executable. Default `agy` from PATH. */
  readonly command?: string;
  /** Empty directory new sessions run in. Default `~/.needwing/mesh/antigravity-workspace`, created mode 0700. */
  readonly workspaceDir?: string;
  /** The preview's workspace; only used by `replaceLegacySession` to recognise a session stored from then. Default `~/.needwing/receiver/antigravity-workspace`. */
  readonly legacyWorkspaceDir?: string;
  readonly permissions?: PermissionPolicy;
  readonly timing?: Partial<Timing>;
  readonly onEvent?: (event: AdapterEvent) => void;
  readonly clientVersion?: string;
  /** Test seams. */
  readonly spawn?: SpawnFn;
  readonly probe?: ProbeFn;
}

export interface PermissionDecision {
  readonly allow: boolean;
  readonly kind: string;
  /** The JSON-RPC result for `session/request_permission`. */
  readonly result: { readonly outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" } };
}

/**
 * R16: decide one `session/request_permission`. Allow only an MCP call of a Needwing server for a Needwing tool, and only
 * through an `allow_once` option. The identity comes from the host's `_meta.mcp` on the tool call, never from `title`
 * (ACP: automatic approval must not rely only on the title). Anything else, including a missing `_meta`, is rejected.
 */
export function decidePermission(params: unknown, policy: PermissionPolicy, sessionOwned: boolean): PermissionDecision {
  const request = isObject(params) ? params : {};
  const call = isObject(request.toolCall) ? request.toolCall : {};
  const options = Array.isArray(request.options) ? request.options.filter(isObject) : [];
  const kind = typeof call.kind === "string" && TOOL_KINDS.has(call.kind) ? call.kind : "unknown";
  const meta = isObject(call._meta) ? call._meta : {};
  const mcp = isObject(meta.mcp) ? meta.mcp : {};
  const needwing =
    sessionOwned &&
    meta.is_mcp_tool_call === true &&
    (call.kind === undefined || (typeof call.kind === "string" && NEEDWING_CALL_KINDS.has(call.kind))) &&
    typeof mcp.server === "string" &&
    policy.servers.includes(mcp.server) &&
    typeof mcp.tool === "string" &&
    policy.tool(mcp.tool);
  const pick = (optionKind: string) => options.find((o) => o.kind === optionKind && typeof o.optionId === "string" && o.optionId !== "");
  if (needwing) {
    const allow = pick("allow_once");
    if (allow) return { allow: true, kind, result: { outcome: { outcome: "selected", optionId: allow.optionId as string } } };
  }
  const reject = pick("reject_once");
  if (reject) return { allow: false, kind, result: { outcome: { outcome: "selected", optionId: reject.optionId as string } } };
  return { allow: false, kind, result: { outcome: { outcome: "cancelled" } } };
}

interface Capabilities {
  readonly resume: boolean;
  readonly loadSession: boolean;
  readonly list: boolean;
}

interface Connection {
  readonly peer: RpcPeer;
  readonly caps: Capabilities;
}

type StartOutcome = WakeOutcome | { readonly kind: "busy" };

interface Turn {
  readonly wakeId: string;
  readonly phantom: boolean;
  sawContent: boolean;
  responded: boolean;
  respondedAt: number;
  lastActivityAt: number;
  background: boolean;
  done: boolean;
  heldOpenTool: boolean;
  readonly open: Set<string>;
  start?: (outcome: StartOutcome) => void;
  settleTimer?: NodeJS.Timeout;
  maxTimer?: NodeJS.Timeout;
  cancelTimer?: NodeJS.Timeout;
}

interface Queued {
  readonly handleId: string;
  readonly wakeId: string;
  readonly signal: AbortSignal;
  readonly expiresAt: number;
  timer?: NodeJS.Timeout;
  onAbort?: () => void;
}

class ThreadState {
  ready = false;
  modeId: string | undefined;
  availableModes: readonly string[] | undefined;
  cwd: string | undefined;
  busy = false;
  replaying = false;
  turn: Turn | undefined;
  retryTimer: NodeJS.Timeout | undefined;
  queue: Queued[] = [];
  constructor(readonly sessionId: string) {}
}

const failed = (reason: Extract<WakeOutcome, { kind: "failed" }>["reason"]): WakeOutcome => ({ kind: "failed", reason });

/** The empty folder new sessions run in: `~/.needwing/mesh/antigravity-workspace`. */
export const defaultAntigravityWorkspaceDir = (home: string = homedir()): string => join(home, ".needwing", "mesh", "antigravity-workspace");

/** Where preview builds kept it: a session stored from then lives here and is replaced by a fresh one in the new folder. */
export const legacyAntigravityWorkspaceDir = (home: string = homedir()): string => join(home, ".needwing", "receiver", "antigravity-workspace");

/** Same directory, however either side spells it (trailing slash, `.` segments, a symlinked parent). */
async function sameDirectory(a: string, b: string): Promise<boolean> {
  if (resolve(a) === resolve(b)) return true;
  try {
    return (await realpath(a)) === (await realpath(b));
  } catch {
    return false; // one of them does not exist (yet): not the same place
  }
}

/** Map any error to the wake failure reasons the shared interface allows. */
function failureFor(error: unknown): WakeOutcome {
  if (error instanceof AntigravityError) {
    switch (error.code) {
      case "thread_gone":
      case "policy_refused":
      case "timeout":
      case "protocol_error":
        return failed(error.code);
      default:
        return failed("host_unavailable");
    }
  }
  if (error instanceof RpcTimeoutError) return failed("timeout");
  if (error instanceof ConnectionClosedError) return failed("host_unavailable");
  if (error instanceof RpcError) {
    if (error.code === -32000) return failed("host_unavailable"); // authentication required
    if (error.code === -32002) return failed("thread_gone");
  }
  return failed("protocol_error");
}

/** The same mapping, as a thrown error for `chooseThread`. */
function toAntigravityError(error: unknown): AntigravityError {
  if (error instanceof AntigravityError) return error;
  if (error instanceof RpcError && error.code === -32000) return new AntigravityError("not_signed_in");
  if (error instanceof RpcError && error.code === -32002) return new AntigravityError("thread_gone");
  const outcome = failureFor(error);
  return new AntigravityError(outcome.kind === "failed" ? outcome.reason : "protocol_error");
}

export { hostEnv };

const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, [...args], { cwd: options.cwd, env: hostEnv(process.env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

const defaultProbe =
  (command: string, timeoutMs: number): ProbeFn =>
  (args) =>
    new Promise((resolve) => {
      execFile(command, [...args], { timeout: timeoutMs, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
        if (!error) return resolve({ missing: false, code: 0, stdout: String(stdout) });
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return resolve({ missing: true, code: null, stdout: "" });
        resolve({ missing: false, code: typeof code === "number" ? code : 1, stdout: String(stdout ?? "") });
      });
    });

const parseVersion = (text: string): string | undefined => /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(text)?.[1];

const withBudget = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AntigravityError("timeout")), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

export class AntigravityAdapter implements HostAdapter {
  readonly kind = "antigravity" as const;

  private readonly command: string;
  private readonly workspaceDir: string;
  private readonly legacyWorkspaceDir: string;
  private readonly policy: PermissionPolicy;
  private readonly timing: Timing;
  private readonly spawnHost: SpawnFn;
  private readonly probe: ProbeFn;
  private readonly clientVersion: string;
  private readonly onEvent: ((event: AdapterEvent) => void) | undefined;
  private readonly threads = new Map<string, ThreadState>();
  private readonly listeners: Array<(handleId: string, wakeId: string, outcome: WakeOutcome) => void> = [];
  private conn: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(options: AntigravityAdapterOptions = {}) {
    this.command = options.command ?? "agy";
    this.workspaceDir = options.workspaceDir ?? defaultAntigravityWorkspaceDir();
    this.legacyWorkspaceDir = options.legacyWorkspaceDir ?? legacyAntigravityWorkspaceDir();
    this.policy = options.permissions ?? DEFAULT_PERMISSION_POLICY;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.spawnHost = options.spawn ?? defaultSpawn;
    this.probe = options.probe ?? defaultProbe(this.command, this.timing.probeMs);
    this.clientVersion = options.clientVersion ?? "0.1.0";
    this.onEvent = options.onEvent;
  }

  // ---- HostAdapter ----------------------------------------------------------------------------------------------

  async detect(): Promise<DetectResult> {
    try {
      const version = await this.probe(["--version"]);
      if (version.missing) return { available: false, reason: "not_installed" };
      if (version.code !== 0) return { available: false, reason: "error" };
      // The vendor's own check that an installed agy includes ACP.
      const help = await this.probe(["acp", "--help"]);
      if (help.missing) return { available: false, reason: "not_installed" };
      if (help.code !== 0) return { available: false, reason: "unsupported_version" };
      await this.connection(Date.now() + this.timing.initMs);
      const found = parseVersion(version.stdout);
      return found === undefined ? { available: true } : { available: true, version: found };
    } catch (error) {
      const code = error instanceof AntigravityError ? error.code : toAntigravityError(error).code;
      if (code === "not_installed" || code === "not_signed_in" || code === "unsupported_version") return { available: false, reason: code };
      return { available: false, reason: "error" };
    }
  }

  async chooseThread(choice: { readonly existingId?: string; readonly title?: string }): Promise<ThreadRef> {
    const deadline = Date.now() + this.timing.chooseMs;
    try {
      const conn = await withBudget(this.connection(deadline), deadline - Date.now());
      if (choice.existingId !== undefined) {
        const id = choice.existingId;
        const known = this.threads.has(id);
        const thread = this.thread(id);
        try {
          // R16: only a session that lives in the receiver's own empty workspace may be used (see requireOwnWorkspace).
          let listed: string | undefined;
          if (thread.cwd === undefined) {
            const own = await this.requireOwnWorkspace(conn, id, deadline);
            thread.cwd = own.cwd;
            listed = own.title;
          }
          thread.ready = false;
          await this.prepareSession(thread, conn, deadline);
          return { id, title: choice.title ?? listed ?? id };
        } catch (error) {
          if (!known) this.threads.delete(id);
          throw error;
        }
      }
      const created = await conn.peer.request("session/new", { cwd: this.workspaceDir, mcpServers: [] }, Math.max(1, deadline - Date.now()));
      const sessionId = isObject(created) && typeof created.sessionId === "string" && created.sessionId !== "" ? created.sessionId : undefined;
      if (sessionId === undefined) throw new AntigravityError("protocol_error");
      const thread = this.thread(sessionId);
      thread.cwd = this.workspaceDir;
      thread.ready = true;
      this.applyModes(thread, created);
      try {
        await this.ensureMode(thread, conn, deadline);
      } catch (error) {
        this.threads.delete(sessionId);
        throw error;
      }
      return { id: sessionId, title: choice.title ?? "Needwing" };
    } catch (error) {
      throw toAntigravityError(error);
    }
  }

  /**
   * A stored session from the preview lives in the old workspace folder, which the cwd check (`requireOwnWorkspace`) rightly refuses.
   * Instead of weakening that check: when `stored` is empty (dropped on migration) or the host reports its cwd as the old workspace, make a
   * fresh session in the current workspace and return it for the caller to store. Any other session is left alone (`undefined`).
   */
  async replaceLegacySession(stored: ThreadRef): Promise<ThreadRef | undefined> {
    if (stored.id !== "") {
      const deadline = Date.now() + this.timing.chooseMs;
      let info;
      try {
        info = await this.lookup(await withBudget(this.connection(deadline), deadline - Date.now()), stored.id, deadline);
      } catch (error) {
        throw toAntigravityError(error);
      }
      if (info === "absent" || info?.cwd === undefined || !(await sameDirectory(info.cwd, this.legacyWorkspaceDir))) return undefined;
    }
    return this.chooseThread({ title: stored.title });
  }

  async wake(request: WakeRequest): Promise<WakeOutcome> {
    try {
      if (this.closed) return failed("host_unavailable");
      if (request.signal.aborted) return failed("timeout");
      const thread = this.thread(request.thread.id);
      const entry: Queued = {
        handleId: request.handleId,
        wakeId: request.wakeId,
        signal: request.signal,
        expiresAt: Date.now() + this.timing.queueMaxWaitMs,
      };
      if (thread.turn && !thread.turn.phantom && thread.turn.wakeId === entry.wakeId) return { kind: thread.turn.sawContent ? "started" : "queued" };
      if (thread.queue.some((queued) => queued.wakeId === entry.wakeId)) return { kind: "queued" };
      // Never prompt a busy session: the host would steer the running turn and answer the earlier prompt with an early end_turn.
      if (thread.busy) return this.enqueue(thread, entry, false);
      thread.busy = true;
      const outcome = await this.deliver(thread, entry);
      if (outcome.kind === "busy") return this.enqueue(thread, entry, true);
      return outcome;
    } catch (error) {
      return failureFor(error);
    }
  }

  onQueuedDelivered(listener: (handleId: string, wakeId: string, outcome: WakeOutcome) => void): void {
    this.listeners.push(listener);
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  // ---- connection -----------------------------------------------------------------------------------------------

  private emit(event: AdapterEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // an observer must not break delivery
    }
  }

  private thread(sessionId: string): ThreadState {
    let state = this.threads.get(sessionId);
    if (!state) {
      state = new ThreadState(sessionId);
      this.threads.set(sessionId, state);
    }
    return state;
  }

  private connection(_deadline: number): Promise<Connection> {
    if (this.closed) return Promise.reject(new AntigravityError("host_unavailable"));
    if (this.conn && !this.conn.peer.closed) return Promise.resolve(this.conn);
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connect(): Promise<Connection> {
    await mkdir(this.workspaceDir, { recursive: true, mode: 0o700 });
    const child = this.spawnHost(this.command, AGY_ARGS, { cwd: this.workspaceDir });
    let spawnError: NodeJS.ErrnoException | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    const peer: RpcPeer = new RpcPeer(child, {
      notification: (method, params) => {
        if (method === "session/update") this.onSessionUpdate(params);
      },
      request: (method, params) => this.onAgentRequest(method, params),
    });
    peer.onClose(() => this.onHostGone(peer));
    this.emit({ type: "host", state: "started" });
    try {
      const init = await peer.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "needwing-mesh", title: "Needwing Mesh", version: this.clientVersion },
        },
        this.timing.initMs,
      );
      if (!isObject(init) || init.protocolVersion !== 1) throw new AntigravityError("unsupported_version");
      const agent = isObject(init.agentCapabilities) ? init.agentCapabilities : {};
      const sessions = isObject(agent.sessionCapabilities) ? agent.sessionCapabilities : {};
      const caps: Capabilities = {
        resume: isObject(sessions.resume),
        loadSession: agent.loadSession === true,
        list: isObject(sessions.list),
      };
      if (this.closed) throw new AntigravityError("host_unavailable");
      this.conn = { peer, caps };
      return this.conn;
    } catch (error) {
      peer.close();
      if (spawnError?.code === "ENOENT") throw new AntigravityError("not_installed");
      throw toAntigravityError(error);
    }
  }

  private onHostGone(peer: RpcPeer): void {
    if (this.conn && this.conn.peer !== peer) return;
    this.conn = undefined;
    this.emit({ type: "host", state: "exited" });
    for (const thread of this.threads.values()) {
      thread.ready = false;
      thread.modeId = undefined;
      // The host is gone, so a queued wake cannot be delivered "when idle": drop it and let the arbiter ring again.
      this.failQueue(thread, "host_unavailable");
      if (thread.turn) {
        thread.turn.start?.(failed("host_unavailable"));
        this.finishTurn(thread, thread.turn);
      }
    }
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    for (const thread of this.threads.values()) {
      this.failQueue(thread, "host_unavailable");
      if (thread.retryTimer) clearTimeout(thread.retryTimer);
      thread.retryTimer = undefined;
      if (thread.turn) {
        thread.turn.start?.(failed("host_unavailable"));
        this.finishTurn(thread, thread.turn);
      }
      thread.busy = false;
    }
    const conn = this.conn;
    this.conn = undefined;
    conn?.peer.close();
    const connecting = this.connecting;
    if (connecting) await connecting.then((c) => c.peer.close(), () => undefined);
  }

  // ---- requests from the host -----------------------------------------------------------------------------------

  private onAgentRequest(method: string, params: unknown): unknown {
    if (method === "session/request_permission") {
      const sessionId = isObject(params) && typeof params.sessionId === "string" ? params.sessionId : "";
      const decision = decidePermission(params, this.policy, this.threads.has(sessionId));
      this.emit({ type: "permission", decision: decision.allow ? "allow" : "reject", kind: decision.kind });
      // The host is working (it got as far as wanting a tool), whatever we answer: that is the first sign of life a slow start needs.
      const thread = this.threads.get(sessionId);
      if (thread && !thread.replaying) this.markActivity(thread);
      return decision.result;
    }
    // The client advertises no fs or terminal capability, so these must not be sent; refuse rather than guess.
    throw new RpcError(-32601, "Method not found");
  }

  // ---- sessions -------------------------------------------------------------------------------------------------

  private applyModes(thread: ThreadState, result: unknown): void {
    const modes = isObject(result) && isObject(result.modes) ? result.modes : undefined;
    if (!modes) return;
    if (typeof modes.currentModeId === "string") thread.modeId = modes.currentModeId;
    if (Array.isArray(modes.availableModes)) {
      thread.availableModes = modes.availableModes.filter(isObject).flatMap((mode) => (typeof mode.id === "string" ? [mode.id] : []));
    }
  }

  /** `"absent"`: the host listed every session and this one is not among them. `undefined`: it could not be determined. */
  private async lookup(conn: Connection, sessionId: string, deadline: number): Promise<{ cwd?: string; title?: string } | "absent" | undefined> {
    if (!conn.caps.list) return undefined;
    try {
      let cursor: string | undefined;
      // A refusal is permanent for the pairing, so look further than a first page: the receiver's own session may be old.
      for (let page = 0; page < 20; page++) {
        const result = await conn.peer.request("session/list", cursor === undefined ? {} : { cursor }, Math.max(1, deadline - Date.now()));
        if (!isObject(result)) return undefined;
        for (const session of Array.isArray(result.sessions) ? result.sessions : []) {
          if (isObject(session) && session.sessionId === sessionId) {
            return {
              ...(typeof session.cwd === "string" ? { cwd: session.cwd } : {}),
              ...(typeof session.title === "string" ? { title: session.title } : {}),
            };
          }
        }
        if (typeof result.nextCursor !== "string") return "absent";
        cursor = result.nextCursor;
      }
    } catch (error) {
      if (error instanceof ConnectionClosedError) throw error;
    }
    return undefined;
  }

  /**
   * R16: the working directory of an existing session, but only if it is the receiver's own workspace; otherwise `policy_refused`.
   * agy's Default preset reads files and runs sandboxed commands inside a session's workspace WITHOUT a `session/request_permission`,
   * so the permission gate never sees them. In the user's project that is `.env` and the like, readable by an unattended turn while
   * `needwing_send` is pre-approved. A session whose location the host cannot report is refused too: unknown is not "ours".
   */
  private async requireOwnWorkspace(conn: Connection, sessionId: string, deadline: number): Promise<{ cwd: string; title?: string }> {
    const info = await this.lookup(conn, sessionId, deadline);
    if (info === "absent") throw new AntigravityError("thread_gone");
    if (info?.cwd === undefined || !(await sameDirectory(info.cwd, this.workspaceDir))) throw new AntigravityError("policy_refused");
    return { cwd: this.workspaceDir, ...(info.title !== undefined ? { title: info.title } : {}) };
  }

  private async prepareSession(thread: ThreadState, conn: Connection, deadline: number): Promise<void> {
    if (!thread.ready) {
      // Without the history replay of session/load when the host offers session/resume: the history never passes through here.
      const method = conn.caps.resume ? "session/resume" : conn.caps.loadSession ? "session/load" : undefined;
      if (method === undefined) throw new AntigravityError("protocol_error");
      thread.replaying = true;
      try {
        const cwd = thread.cwd ?? (await this.requireOwnWorkspace(conn, thread.sessionId, deadline)).cwd;
        const result = await conn.peer.request(method, { sessionId: thread.sessionId, cwd, mcpServers: [] }, Math.max(1, deadline - Date.now()));
        thread.cwd = cwd;
        this.applyModes(thread, result);
        thread.ready = true;
      } finally {
        thread.replaying = false;
      }
    }
    await this.ensureMode(thread, conn, deadline);
  }

  /** R16: the session must be in the pinned mode before any prompt. If the host cannot be put there, nothing is sent. */
  private async ensureMode(thread: ThreadState, conn: Connection, deadline: number): Promise<void> {
    if (thread.modeId === PINNED_MODE_ID) return;
    if (thread.availableModes !== undefined && !thread.availableModes.includes(PINNED_MODE_ID)) throw new AntigravityError("policy_refused");
    const remaining = () => Math.max(1, deadline - Date.now());
    const pinFailed = (error: unknown): never => {
      if (error instanceof RpcError && error.code !== -32000 && error.code !== -32002) throw new AntigravityError("policy_refused");
      throw error;
    };
    try {
      await conn.peer.request("session/set_mode", { sessionId: thread.sessionId, modeId: PINNED_MODE_ID }, remaining());
    } catch (error) {
      if (!(error instanceof RpcError) || (error.code !== -32601 && error.code !== -32602)) return pinFailed(error);
      try {
        await conn.peer.request("session/set_config_option", { sessionId: thread.sessionId, configId: "mode", value: PINNED_MODE_ID }, remaining());
      } catch (second) {
        return pinFailed(second);
      }
    }
    thread.modeId = PINNED_MODE_ID;
  }

  // ---- one wake -------------------------------------------------------------------------------------------------

  /** The caller has set `thread.busy`. Always ends by freeing it (now, after the turn settles, or after a busy-retry delay). */
  private async deliver(thread: ThreadState, entry: Queued): Promise<StartOutcome> {
    const deadline = Date.now() + this.timing.startMs;
    let turn: Turn | undefined;
    try {
      const conn = await withBudget(this.connection(deadline), deadline - Date.now());
      await this.prepareSession(thread, conn, deadline);
      if (entry.signal.aborted || Date.now() >= entry.expiresAt) {
        this.release(thread);
        return failed("timeout");
      }
      const started = this.beginTurn(thread, entry.wakeId, false);
      turn = started.turn;
      conn.peer
        .request("session/prompt", { sessionId: thread.sessionId, prompt: [{ type: "text", text: wakePrompt(entry.wakeId) }] })
        .then(
          (result) => this.onPromptResult(thread, started.turn, result),
          (error: unknown) => this.onPromptError(thread, started.turn, error),
        )
        .catch(() => {
          // a bug in the handlers must not leave the thread busy for ever
          started.turn.start?.(failed("protocol_error"));
          this.finishTurn(thread, started.turn);
        });
      const outcome = await Promise.race([
        started.first,
        new Promise<StartOutcome>((resolve) => {
          const timer = setTimeout(() => resolve(failed("timeout")), Math.max(1, deadline - Date.now()));
          void started.first.then(() => clearTimeout(timer));
        }),
      ]);
      // No sign of work in time: report it, but leave the turn tracked and the thread busy until it really ends.
      if (outcome.kind === "failed" && outcome.reason === "timeout") this.emit({ type: "guard", rule: "start_timeout" });
      return outcome;
    } catch (error) {
      if (turn) this.finishTurn(thread, turn);
      else this.release(thread);
      return failureFor(error);
    }
  }

  private beginTurn(thread: ThreadState, wakeId: string, phantom: boolean): { turn: Turn; first: Promise<StartOutcome> } {
    const now = Date.now();
    const turn: Turn = {
      wakeId,
      phantom,
      sawContent: phantom,
      responded: phantom,
      respondedAt: now,
      lastActivityAt: now,
      background: false,
      done: false,
      heldOpenTool: false,
      open: new Set(),
    };
    const first = new Promise<StartOutcome>((resolve) => {
      turn.start = (outcome) => {
        turn.start = undefined;
        resolve(outcome);
      };
    });
    turn.maxTimer = setTimeout(() => {
      this.emit({ type: "guard", rule: "turn_max" });
      try {
        this.conn?.peer.notify("session/cancel", { sessionId: thread.sessionId });
      } catch {
        // already gone
      }
      turn.cancelTimer = setTimeout(() => {
        thread.ready = false; // the host never answered the cancel: open the session afresh next time
        this.finishTurn(thread, turn);
      }, this.timing.cancelGraceMs);
    }, this.timing.turnMaxMs);
    thread.turn = turn;
    return { turn, first };
  }

  private onPromptResult(thread: ThreadState, turn: Turn, result: unknown): void {
    if (turn.done) return;
    const stop = isObject(result) && typeof result.stopReason === "string" ? result.stopReason : "unknown";
    const now = Date.now();
    turn.responded = true;
    turn.respondedAt = now;
    turn.lastActivityAt = now;
    if (!turn.sawContent) {
      // An end_turn with no work at all is not a delivered wake: it is the signature of a wedged session or a cancelled step.
      this.emit({ type: "guard", rule: "empty_turn" });
      thread.ready = false;
      turn.start?.(failed(stop === "refusal" ? "policy_refused" : "protocol_error"));
      this.finishTurn(thread, turn);
      return;
    }
    turn.start?.({ kind: "started" });
    // The guard: end_turn alone never means idle.
    this.emit({ type: "guard", rule: "end_turn_held" });
    this.scheduleSettle(thread, turn);
  }

  private onPromptError(thread: ThreadState, turn: Turn, error: unknown): void {
    if (turn.done) return;
    // Documented host reply when a prompt arrives while it waits for a permission or question answer: the session is busy.
    if (error instanceof RpcError && error.code === -32603 && /waiting for a permission|question answer/i.test(error.message)) {
      this.emit({ type: "guard", rule: "busy_rejected" });
      turn.start?.({ kind: "busy" });
      this.finishTurn(thread, turn, this.timing.busyRetryMs);
      return;
    }
    if (error instanceof RpcError && error.code === -32002) thread.ready = false;
    turn.start?.(failureFor(error));
    this.finishTurn(thread, turn);
  }

  /** Re-evaluate whether the turn is really over. Called when the prompt is answered and on every later activity. */
  private scheduleSettle(thread: ThreadState, turn: Turn): void {
    if (turn.done) return;
    if (turn.settleTimer) clearTimeout(turn.settleTimer);
    const now = Date.now();
    const quiet = turn.background ? this.timing.backgroundSettleMs : this.timing.settleMs;
    let wait = turn.lastActivityAt + quiet - now;
    if (wait <= 0) {
      const limit = turn.respondedAt + this.timing.openToolMaxMs;
      if (turn.open.size > 0 && now < limit) {
        if (!turn.heldOpenTool) this.emit({ type: "guard", rule: "open_tool_hold" });
        turn.heldOpenTool = true;
        wait = limit - now;
      } else {
        if (turn.open.size > 0) this.emit({ type: "guard", rule: "open_tool_expired" });
        this.finishTurn(thread, turn);
        return;
      }
    }
    turn.settleTimer = setTimeout(() => this.scheduleSettle(thread, turn), Math.max(1, wait));
  }

  private onSessionUpdate(params: unknown): void {
    if (!isObject(params) || typeof params.sessionId !== "string" || !isObject(params.update)) return;
    const thread = this.threads.get(params.sessionId);
    if (!thread || thread.replaying) return;
    const update = params.update;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "current_mode_update" && typeof update.currentModeId === "string") {
      thread.modeId = update.currentModeId; // re-pinned before the next prompt if it moved
      return;
    }
    if (!CONTENT_UPDATES.has(kind)) return;
    this.markActivity(thread, kind === "tool_call" || kind === "tool_call_update" ? update : undefined);
  }

  /**
   * The host did something that proves it is working on the thread: output, a tool call, or a request for permission to run one.
   * Feeds the start signal (`sawContent`), the settle guard (`lastActivityAt`) and the open-tool bookkeeping.
   */
  private markActivity(thread: ThreadState, toolUpdate?: Record<string, unknown>): void {
    let turn = thread.turn;
    if (!turn || turn.done) {
      if (thread.busy) return; // a wake is still being set up; this is not its output
      // Work the host started on its own after an end_turn (a background task finishing): the thread is busy again.
      this.emit({ type: "guard", rule: "unsolicited_activity" });
      thread.busy = true;
      turn = this.beginTurn(thread, "", true).turn;
    }
    turn.sawContent = true;
    turn.lastActivityAt = Date.now();
    if (toolUpdate) this.trackTool(turn, toolUpdate);
    turn.start?.({ kind: "started" });
    if (turn.responded) this.scheduleSettle(thread, turn);
  }

  private trackTool(turn: Turn, update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const status = typeof update.status === "string" ? update.status : update.sessionUpdate === "tool_call" ? "pending" : "";
    if (id !== "") {
      if (status === "completed" || status === "failed") turn.open.delete(id);
      else if (status === "pending" || status === "in_progress") turn.open.add(id);
    }
    if (!turn.background && this.mentionsBackground(update)) {
      turn.background = true;
      this.emit({ type: "guard", rule: "background_hint" });
    }
  }

  /** Looks at tool output only to decide how long to wait; the text is never kept or sent anywhere. */
  private mentionsBackground(update: Record<string, unknown>): boolean {
    const texts: unknown[] = [update.rawOutput];
    if (Array.isArray(update.content)) {
      for (const item of update.content) {
        if (isObject(item) && isObject(item.content)) texts.push(item.content.text);
      }
    }
    return texts.some((text) => typeof text === "string" && BACKGROUND_HINT.test(text.slice(0, 4096)));
  }

  private finishTurn(thread: ThreadState, turn: Turn, retryAfterMs?: number): void {
    turn.done = true;
    for (const timer of [turn.settleTimer, turn.maxTimer, turn.cancelTimer]) if (timer) clearTimeout(timer);
    if (thread.turn === turn) thread.turn = undefined;
    this.release(thread, retryAfterMs);
  }

  /** Free the thread (or, after a busy refusal, free it after a delay), then deliver the next queued wake. */
  private release(thread: ThreadState, retryAfterMs?: number): void {
    if (thread.retryTimer) clearTimeout(thread.retryTimer);
    thread.retryTimer = undefined;
    if (retryAfterMs !== undefined && !this.closed) {
      thread.busy = true;
      thread.retryTimer = setTimeout(() => {
        thread.retryTimer = undefined;
        thread.busy = false;
        this.drain(thread);
      }, retryAfterMs);
      return;
    }
    thread.busy = false;
    this.drain(thread);
  }

  // ---- queue ----------------------------------------------------------------------------------------------------

  private enqueue(thread: ThreadState, entry: Queued, front: boolean): WakeOutcome {
    if (this.closed) return failed("host_unavailable");
    // Nobody waits for an aborted or expired wake. Checked before anything is armed: `abort` never fires again on a signal that
    // is already aborted, so an entry queued behind one would sit there until its timer.
    if (entry.signal.aborted || Date.now() >= entry.expiresAt) return failed("timeout");
    if (thread.queue.length >= this.timing.queueMax) return failed("policy_refused");
    this.arm(thread, entry);
    if (front) thread.queue.unshift(entry);
    else thread.queue.push(entry);
    return { kind: "queued" };
  }

  private arm(thread: ThreadState, entry: Queued): void {
    const expire = () => {
      const index = thread.queue.indexOf(entry);
      if (index === -1) return;
      thread.queue.splice(index, 1);
      this.disarm(entry);
      this.emitDelivered(entry.handleId, entry.wakeId, failed("timeout"));
    };
    entry.timer = setTimeout(expire, Math.max(1, entry.expiresAt - Date.now()));
    entry.onAbort = expire;
    entry.signal.addEventListener("abort", expire, { once: true });
  }

  private disarm(entry: Queued): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
    entry.onAbort = undefined;
  }

  private failQueue(thread: ThreadState, reason: Extract<WakeOutcome, { kind: "failed" }>["reason"]): void {
    for (const entry of thread.queue.splice(0)) {
      this.disarm(entry);
      this.emitDelivered(entry.handleId, entry.wakeId, failed(reason));
    }
  }

  private drain(thread: ThreadState): void {
    if (this.closed || thread.busy) return;
    const entry = thread.queue.shift();
    if (!entry) return;
    this.disarm(entry);
    if (entry.signal.aborted || Date.now() >= entry.expiresAt) {
      // Its ring is over (the timer or abort listener has not run yet): never prompt for it.
      this.emitDelivered(entry.handleId, entry.wakeId, failed("timeout"));
      this.drain(thread);
      return;
    }
    thread.busy = true;
    void this.deliver(thread, entry).then(
      (outcome) => {
        if (outcome.kind === "busy") {
          const requeued = this.enqueue(thread, entry, true);
          if (requeued.kind !== "queued") this.emitDelivered(entry.handleId, entry.wakeId, requeued);
        } else this.emitDelivered(entry.handleId, entry.wakeId, outcome);
      },
      () => this.emitDelivered(entry.handleId, entry.wakeId, failed("protocol_error")),
    );
  }

  private emitDelivered(handleId: string, wakeId: string, outcome: WakeOutcome): void {
    for (const listener of this.listeners) {
      try {
        listener(handleId, wakeId, outcome);
      } catch {
        // a listener must not stop delivery
      }
    }
  }
}
