// needwing-mesh: pair this computer with a Needwing account, then start a turn in Codex or Antigravity when mail arrives for one of its handles.
//
//   needwing-mesh pair [--origin URL] [--name DEVICE] [--id NAME] [--host codex|antigravity] [--thread ID] [--thread-title TITLE]
//   needwing-mesh run
//   needwing-mesh status [--json]
//   needwing-mesh unpair
//
// Exit codes: 0 done · 1 failed · 2 usage · 3 fenced out (a newer pairing of this computer exists: pair again) · 4 the watch key was revoked
// (pair again) · 5 the host is not usable · 6 the host thread or its policy cannot be used (pair again).

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import type { HostAdapter, HostKind, ThreadRef } from "./adapter.js";
import { AbortedError, ApiError, DEFAULT_ORIGIN, NeedwingApi, NetworkError, normalizeOrigin, type FetchLike } from "./api.js";
import { ConfigError, configPath, deleteConfig, describeConfig, legacyConfigPath, loadConfig, saveConfig, type ReceiverConfig } from "./config.js";
import { HOSTS, WAKE_TOOLS, createAdapter, isHostKind } from "./hosts.js";
import { PairingError, pairDevice, type PairingClock } from "./pairing.js";
import { runReceiver, type LogEvent, type RunnerTiming, type StopReason } from "./runner.js";

export const EXIT = { ok: 0, failed: 1, usage: 2, fencedOut: 3, keyRevoked: 4, hostUnavailable: 5, hostConfig: 6 } as const;

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface CliDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly io?: CliIo;
  readonly fetch?: FetchLike;
  readonly createAdapter?: (kind: HostKind) => HostAdapter;
  readonly clock?: PairingClock;
  readonly timing?: Partial<RunnerTiming>;
  /** Aborting it stops `run` the way SIGINT does. The real entry point wires the signals to it. */
  readonly signal?: AbortSignal;
  readonly hostname?: () => string;
}

const USAGE = `needwing-mesh: connects this computer to your Needwing account and starts a turn in Codex or Antigravity when a message arrives for one of your handles.

  needwing-mesh pair   [--origin URL] [--name DEVICE] [--id NAME] [--host ${HOSTS.join("|")}] [--thread ID] [--thread-title TITLE]
  needwing-mesh run
  needwing-mesh status [--json]
  needwing-mesh unpair

The pairing file is ${"$"}XDG_CONFIG_HOME/needwing/mesh.json (mode 0600). The origin defaults to ${DEFAULT_ORIGIN} or ${"$"}NEEDWING_ORIGIN.
`;

interface Parsed {
  readonly command: string;
  readonly flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["origin", "name", "id", "receiver", "host", "thread", "thread-title"]);
const BOOLEAN_FLAGS = new Set(["json", "help"]);

const HELP_WORDS = new Set(["help", "--help", "-h"]);
const VERSION_WORDS = new Set(["version", "--version", "-v"]);

function parseArgs(argv: readonly string[]): Parsed | string {
  const [first, ...rest] = argv;
  if (first === undefined) return "";
  // `--help` / `-h` / `--version` / `-v` in the command position mean the command of that name.
  const command = HELP_WORDS.has(first) ? "help" : VERSION_WORDS.has(first) ? "version" : first;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--")) return `unexpected argument: ${arg}`;
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? rest[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("--"))) return `--${name} needs a value`;
      flags.set(name, value);
    } else {
      return `unknown option: --${name}`;
    }
  }
  return { command, flags };
}

const flag = (parsed: Parsed, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
};

function safeLabel(value: string): string {
  return value.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64) || "device";
}

export function formatLog(event: LogEvent): string {
  const parts = [event.event];
  if (event.handle !== undefined) parts.push(`handle=${event.handle}`);
  if (event.code !== undefined && event.code !== "") parts.push(`code=${event.code}`);
  if (event.detail !== undefined) parts.push(event.detail);
  return `[${event.level}] ${parts.join(" ")}`;
}

const REUSE_WARNINGS: Record<HostKind, string> = {
  codex:
    "Note: an existing thread is reused. The unattended policy stays on that thread after pairing: every turn started in it, also by you, keeps Needwing Mesh's settings\n" +
    `(approval never, read-only sandbox, and only ${WAKE_TOOLS.join(", ")} pre-approved). Neither host reports when you are typing, so a wake can land while you work there.\n` +
    "The thread's earlier context stays visible to the unattended turn while needwing_send is pre-approved, so a message could get the assistant to send parts of it out.\n" +
    "Pair with a new \"Needwing\" thread (the default) unless you want that.",
  antigravity:
    "Note: an existing session is only accepted if it lives in Needwing Mesh's own empty workspace (the kind it creates itself).\n" +
    "A session in one of your projects is refused: Antigravity reads files and runs sandboxed commands in a session's workspace without asking, so a message\n" +
    `could get the assistant to send them out with the pre-approved ${WAKE_TOOLS.join(", ")}. Neither host reports when you are typing, so a wake can land while you work there.\n` +
    "Pair without --thread to get a new session.",
};

/** Shown for every Codex pairing, new thread or reused: what an unattended Codex turn can still reach after Needwing Mesh switched the shell off. */
const CODEX_REACH_NOTE =
  "Note: unattended Codex turns have no shell, but tools of other MCP servers that you auto-approved in ~/.codex/config.toml, and Codex's hosted web_search,\n" +
  "stay reachable to them.";

/** The version of the installed package (`lib/cli.js` sits one level below package.json, as does `src/cli.ts` in the repo). */
function packageVersion(): string {
  try {
    const raw = readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" ? version : "unknown";
  } catch {
    return "unknown";
  }
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const io: CliIo = deps.io ?? { out: (text) => process.stdout.write(`${text}\n`), err: (text) => process.stderr.write(`${text}\n`) };
  const parsed = parseArgs(argv);
  if (typeof parsed !== "string" && parsed.command === "version") {
    io.out(packageVersion());
    return EXIT.ok;
  }
  if (typeof parsed === "string" || parsed.command === "help" || parsed.flags.has("help")) {
    if (typeof parsed === "string" && parsed !== "") io.err(parsed);
    (typeof parsed === "string" && parsed !== "" ? io.err : io.out)(USAGE.trimEnd());
    return typeof parsed === "string" && parsed !== "" ? EXIT.usage : EXIT.ok;
  }
  const path = configPath(env);
  const legacy = legacyConfigPath(env);
  try {
    switch (parsed.command) {
      case "pair": return await pair(parsed, path, legacy, env, io, deps);
      case "run": return await run(path, legacy, io, deps);
      case "status": return await status(parsed, path, legacy, io);
      case "unpair": return await unpair(path, legacy, io);
      default:
        io.err(`unknown command: ${parsed.command}`);
        io.err(USAGE.trimEnd());
        return EXIT.usage;
    }
  } catch (error) {
    return fail(error, io);
  }
}

function fail(error: unknown, io: CliIo): number {
  if (error instanceof ConfigError) io.err(error.message);
  else if (error instanceof PairingError) io.err(`Pairing stopped: ${error.message}.`);
  else if (error instanceof ApiError) io.err(`Needwing answered ${error.status}${error.code ? ` (${error.code})` : ""}.`);
  else if (error instanceof NetworkError) io.err(`Could not reach Needwing (${error.message}).`);
  else if (error instanceof AbortedError) io.err("Stopped.");
  else io.err(`Failed: ${error instanceof Error ? error.message : "unknown error"}`);
  return EXIT.failed;
}

async function pickHost(requested: string | undefined, create: (kind: HostKind) => HostAdapter, io: CliIo): Promise<{ kind: HostKind; adapter: HostAdapter } | undefined> {
  const candidates: HostKind[] = requested === undefined ? [...HOSTS] : isHostKind(requested) ? [requested] : [];
  if (candidates.length === 0) {
    io.err(`--host must be one of: ${HOSTS.join(", ")}`);
    return undefined;
  }
  const reasons: string[] = [];
  for (const kind of candidates) {
    const adapter = create(kind);
    const result = await adapter.detect();
    if (result.available) return { kind, adapter };
    reasons.push(`${kind}: ${result.reason}`);
    await adapter.close();
  }
  io.err(`No usable host found (${reasons.join("; ")}). Install and sign in to Codex (0.172.0 or newer) or Antigravity, then pair again.`);
  return undefined;
}

async function pair(parsed: Parsed, path: string, legacy: string | undefined, env: NodeJS.ProcessEnv, io: CliIo, deps: CliDeps): Promise<number> {
  const existing = await loadConfig(path, legacy);
  const origin = normalizeOrigin(flag(parsed, "origin") ?? env.NEEDWING_ORIGIN ?? existing?.origin ?? DEFAULT_ORIGIN);
  const create = deps.createAdapter ?? createAdapter;
  const requested = flag(parsed, "host");
  const picked = await pickHost(requested, create, io);
  if (picked === undefined) return requested !== undefined && !isHostKind(requested) ? EXIT.usage : EXIT.hostUnavailable;
  const { kind, adapter } = picked;
  try {
    const explicitThread = flag(parsed, "thread");
    const sameHost = existing?.host === kind;
    const reused = explicitThread !== undefined ? explicitThread : sameHost && existing.thread.id !== "" ? existing.thread.id : undefined;
    if (reused !== undefined) io.err(REUSE_WARNINGS[kind]);
    if (kind === "codex") io.err(CODEX_REACH_NOTE);
    let thread: ThreadRef;
    try {
      thread = await adapter.chooseThread({
        ...(reused !== undefined ? { existingId: reused } : {}),
        ...(flag(parsed, "thread-title") !== undefined ? { title: flag(parsed, "thread-title")! } : {}),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (reused === undefined || (code !== "policy_refused" && code !== "thread_gone")) throw error;
      // Nothing is asked of the owner yet: the device flow starts only after the thread is settled.
      io.err(
        code === "thread_gone"
          ? `The ${kind} thread ${reused} no longer exists. Pair without --thread to create a new one.`
          : kind === "antigravity"
            ? `The Antigravity session ${reused} is not in Needwing Mesh's own workspace, so it was not used (an unattended turn there could read your project's files). Pair without --thread to create a new session.`
            : `The host would not run thread ${reused} under Needwing Mesh's unattended settings (a managed policy may override them). Pair without --thread to create a new thread.`,
      );
      return EXIT.hostConfig;
    }
    const receiver = flag(parsed, "id") ?? flag(parsed, "receiver") ?? (sameHost ? existing.receiver : safeLabel(`${kind}-${(deps.hostname ?? hostname)()}`));
    const deviceName = flag(parsed, "name") ?? safeLabel((deps.hostname ?? hostname)()).slice(0, 80);
    const api = new NeedwingApi({ origin, ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}) });
    const token = await pairDevice({
      api, deviceName, receiver,
      ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      onCode: (code) => {
        io.out(`Open ${code.verification_uri_complete ?? code.verification_uri} and approve this device${code.verification_uri_complete === undefined ? ` with the code ${code.user_code}` : ""}.`);
        io.out(`Code: ${code.user_code} (valid ${Math.round(code.expires_in / 60)} minutes). Choose the handles this computer may watch. Waiting for approval…`);
      },
    });
    const config: ReceiverConfig = {
      version: 1, origin, device_id: token.device_id, key: token.access_token, receiver, receiver_generation: token.receiver_generation,
      handles: token.handles, host: kind, thread, device_name: deviceName, paired_at: new Date().toISOString(),
    };
    await saveConfig(path, config);
    io.out(`Paired as ${receiver} (generation ${token.receiver_generation}) for ${token.handles.length} handle${token.handles.length === 1 ? "" : "s"}; host ${kind}, thread "${thread.title}".`);
    io.out("Start it with: needwing-mesh run");
    return EXIT.ok;
  } finally {
    await adapter.close();
  }
}

/** Only the Antigravity adapter has it: swap a session stored from the preview's old folder for a fresh one (see the adapter). */
interface LegacySessionReplacer {
  replaceLegacySession?(stored: ThreadRef): Promise<ThreadRef | undefined>;
}

async function run(path: string, legacy: string | undefined, io: CliIo, deps: CliDeps): Promise<number> {
  let config = await loadConfig(path, legacy);
  if (config === undefined) {
    io.err("This computer is not paired. Run: needwing-mesh pair");
    return EXIT.failed;
  }
  const adapter = (deps.createAdapter ?? createAdapter)(config.host);
  const controller = new AbortController();
  const stopNow = (): void => controller.abort();
  if (deps.signal !== undefined) {
    if (deps.signal.aborted) stopNow();
    else deps.signal.addEventListener("abort", stopNow, { once: true });
  }
  try {
    // Warm the host before the first ring: a cold start (Antigravity) can take longer than a wake is allowed to.
    const detected = await adapter.detect();
    if (!detected.available) {
      io.err(`The ${config.host} host is not usable (${detected.reason}). Fix that, then run again; until then Needwing uses another wake route, if you have one.`);
      return EXIT.hostUnavailable;
    }
    const replacer = adapter as HostAdapter & LegacySessionReplacer;
    if (replacer.replaceLegacySession !== undefined) {
      try {
        const fresh = await replacer.replaceLegacySession(config.thread);
        if (fresh !== undefined) {
          config = { ...config, thread: fresh };
          await saveConfig(path, config);
          io.err("Needwing Mesh now keeps its Antigravity folder in ~/.needwing/mesh/antigravity-workspace. The earlier session was in the old folder, so a fresh session was created here (this happens once).");
        }
      } catch (error) {
        io.err(`Could not create a new Antigravity session (${(error as { code?: unknown } | null)?.code ?? "error"}). Run again, or pair again: needwing-mesh pair`);
        return EXIT.hostUnavailable;
      }
    } else if (config.thread.id === "") {
      io.err("This pairing has no session. Pair again: needwing-mesh pair");
      return EXIT.hostConfig;
    }
    io.err(`Needwing Mesh running: ${config.host}${detected.version !== undefined ? ` ${detected.version}` : ""}, ${config.handles.length} handle${config.handles.length === 1 ? "" : "s"}. Ctrl-C stops it.`);
    const reason: StopReason = await runReceiver({
      api: new NeedwingApi({ origin: config.origin, ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}) }),
      adapter, config, log: (event) => io.err(formatLog(event)),
      ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
      ...(deps.timing !== undefined ? { timing: deps.timing } : {}),
    }, controller.signal);
    return explain(reason, io);
  } finally {
    await adapter.close();
  }
}

function explain(reason: StopReason, io: CliIo): number {
  switch (reason) {
    case "signal":
      io.err("Stopped.");
      return EXIT.ok;
    case "fenced_out":
      io.err("A newer pairing of this computer exists, so this one is fenced out. Pair again here only if this is the pairing you want: needwing-mesh pair");
      return EXIT.fencedOut;
    case "key_revoked":
      io.err("Needwing no longer accepts this device's watch key (it was removed in your account). Pair again: needwing-mesh pair");
      return EXIT.keyRevoked;
    case "thread_gone":
      io.err("The host thread is gone. Pair again to choose a new one: needwing-mesh pair");
      return EXIT.hostConfig;
    case "policy_refused":
      io.err("The host refused Needwing Mesh's unattended settings (a managed policy may override them). Needwing Mesh will not loosen them.");
      return EXIT.hostConfig;
  }
}

async function status(parsed: Parsed, path: string, legacy: string | undefined, io: CliIo): Promise<number> {
  const config = await loadConfig(path, legacy);
  if (config === undefined) {
    io.out(`Not paired (no file at ${path}). Run: needwing-mesh pair`);
    return EXIT.ok;
  }
  const info = describeConfig(config);
  if (parsed.flags.has("json")) {
    io.out(JSON.stringify({ path, ...info }, null, 2));
    return EXIT.ok;
  }
  io.out(`Paired: ${info.origin}`);
  io.out(`  name:       ${info.receiver} (generation ${info.receiver_generation})`);
  io.out(`  device:     ${info.device_id}${info.device_name !== undefined ? ` (${info.device_name})` : ""}`);
  io.out(info.thread.id === "" ? `  host:       ${info.host}, no session yet (a new one is created when you run)` : `  host:       ${info.host}, thread "${info.thread.title}" (${info.thread.id})`);
  io.out(`  handles:    ${info.handles.length} (${info.handles.join(", ")})`);
  io.out(`  paired at:  ${info.paired_at}`);
  io.out(`  key:        stored in ${path} (not shown)`);
  return EXIT.ok;
}

async function unpair(path: string, legacy: string | undefined, io: CliIo): Promise<number> {
  const removed = (await deleteConfig(path)) || (legacy !== undefined && (await deleteConfig(legacy)));
  io.out(removed ? `Removed ${path}.` : "Nothing to remove: this computer was not paired.");
  io.out("The device still exists in your Needwing account until you remove it there (Settings, devices); removing it revokes the key.");
  return EXIT.ok;
}
