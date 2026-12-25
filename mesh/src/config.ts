// The pairing file: where the watch key and the chosen host thread live on this machine.
//
// `$XDG_CONFIG_HOME/needwing/mesh.json` (else `~/.config/needwing/mesh.json`), the directory 0700 and the file 0600, written
// atomically. Preview builds called it `receiver.json`; `loadConfig(path, legacy)` moves such a file over on first use.
// The watch key is a secret: it is never logged, never printed (`describeConfig` leaves it out), and a file other users can
// read is refused instead of used.

import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HostKind, ThreadRef } from "./adapter.js";

export interface ReceiverConfig {
  readonly version: 1;
  /** The Needwing origin the device was paired with, no trailing slash. */
  readonly origin: string;
  readonly device_id: string;
  /** The watch key (`afw_…`). Secret. */
  readonly key: string;
  /** This computer's stable identity on the server (the `receiver` field of the pairing API); pairing the same name again makes the next generation. */
  readonly receiver: string;
  readonly receiver_generation: number;
  /** Public ids of the handles the owner approved for this device. */
  readonly handles: readonly string[];
  readonly host: HostKind;
  readonly thread: ThreadRef;
  readonly device_name?: string;
  readonly paired_at: string;
}

/** What is safe to show: everything except the key. */
export type PublicConfig = Omit<ReceiverConfig, "key"> & { readonly key: "stored" };

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** An explicit path from the environment: `NEEDWING_MESH_CONFIG`, else the preview name `NEEDWING_RECEIVER_CONFIG`. */
function explicitPath(env: NodeJS.ProcessEnv): string | undefined {
  for (const value of [env.NEEDWING_MESH_CONFIG, env.NEEDWING_RECEIVER_CONFIG]) if (value !== undefined && value !== "") return value;
  return undefined;
}

function defaultDir(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(homedir(), ".config");
  return join(base, "needwing");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return explicitPath(env) ?? join(defaultDir(env), "mesh.json");
}

/** Where the preview builds kept the pairing (`receiver.json`), or `undefined` when the path is set explicitly (no fallback then). */
export function legacyConfigPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return explicitPath(env) === undefined ? join(defaultDir(env), "receiver.json") : undefined;
}

const WATCH_KEY = /^afw_[A-Za-z0-9_-]{43}$/;
const HANDLE_ID = /^[0-9a-f]{16}$/;
const RECEIVER = /^[A-Za-z0-9._:-]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates a parsed file. Throws `ConfigError` naming the field (never its value: the key must not leak into an error). */
export function parseConfig(raw: unknown): ReceiverConfig {
  if (!isObject(raw)) throw new ConfigError("the pairing file is not an object");
  const bad = (field: string): never => { throw new ConfigError(`the pairing file has a missing or invalid "${field}"; pair again`); };
  if (raw.version !== 1) bad("version");
  if (typeof raw.origin !== "string" || !/^https?:\/\/[^/\s]+$/.test(raw.origin)) bad("origin");
  if (typeof raw.device_id !== "string" || raw.device_id.length === 0 || raw.device_id.length > 128) bad("device_id");
  if (typeof raw.key !== "string" || !WATCH_KEY.test(raw.key)) bad("key");
  if (typeof raw.receiver !== "string" || !RECEIVER.test(raw.receiver)) bad("receiver");
  if (typeof raw.receiver_generation !== "number" || !Number.isSafeInteger(raw.receiver_generation) || raw.receiver_generation < 1) bad("receiver_generation");
  // A pairing made before Needwing 7 stored these ids as `agents`; it stays valid, and the next save writes `handles`.
  const handles = raw.handles ?? raw.agents;
  if (!Array.isArray(handles) || handles.length === 0 || !handles.every((id) => typeof id === "string" && HANDLE_ID.test(id))) bad("handles");
  if (raw.host !== "codex" && raw.host !== "antigravity") bad("host");
  const thread = raw.thread;
  // An empty id means "no session yet": only Antigravity, after a migration from the preview folder (`run` makes a new session).
  const emptyOk = raw.host === "antigravity";
  if (!isObject(thread) || typeof thread.id !== "string" || (thread.id === "" && !emptyOk) || typeof thread.title !== "string") bad("thread");
  if (raw.device_name !== undefined && typeof raw.device_name !== "string") bad("device_name");
  if (typeof raw.paired_at !== "string") bad("paired_at");
  const t = thread as Record<string, unknown>;
  return {
    version: 1,
    origin: raw.origin as string,
    device_id: raw.device_id as string,
    key: raw.key as string,
    receiver: raw.receiver as string,
    receiver_generation: raw.receiver_generation as number,
    handles: handles as string[],
    host: raw.host as HostKind,
    thread: { id: t.id as string, title: t.title as string },
    ...(typeof raw.device_name === "string" ? { device_name: raw.device_name } : {}),
    paired_at: raw.paired_at as string,
  };
}

/** The stored pairing, or `undefined` when there is none. A file that other users can read is refused (`ConfigError`). */
export async function loadConfig(path: string, legacyPath?: string): Promise<ReceiverConfig | undefined> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return legacyPath === undefined ? undefined : migrateLegacy(path, legacyPath);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new ConfigError(`${path} holds the watch key and can be read by other users; run: chmod 600 ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConfigError(`${path} is not valid JSON; pair again`);
    throw error;
  }
  return parseConfig(parsed);
}

/**
 * `path` is missing: take the old file instead. It gets the same checks as any pairing file (other users must not read it); it is
 * written to `path` first (0600, in a 0700 directory) and only then removed, so a failure part-way never loses the pairing.
 */
async function migrateLegacy(path: string, legacyPath: string): Promise<ReceiverConfig | undefined> {
  const old = await loadConfig(legacyPath);
  if (old === undefined) return undefined;
  // The preview kept Antigravity sessions in its own folder, which Needwing Mesh no longer uses and its cwd check refuses: forget the
  // session id so `run` makes a fresh one. (A Codex thread keeps its own cwd and stays.)
  const config: ReceiverConfig = old.host === "antigravity" ? { ...old, thread: { id: "", title: old.thread.title } } : old;
  await saveConfig(path, config);
  if (process.platform !== "win32") await chmod(dirname(path), 0o700);
  await rm(legacyPath, { force: true });
  return config;
}

/** Writes the pairing atomically: directory 0700, file 0600 from the first byte (temp file, then rename). */
export async function saveConfig(path: string, config: ReceiverConfig): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Removes the pairing file. Returns whether there was one. */
export async function deleteConfig(path: string): Promise<boolean> {
  try {
    await rm(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function describeConfig(config: ReceiverConfig): PublicConfig {
  return { ...config, key: "stored" };
}
