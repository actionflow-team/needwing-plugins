// JSON-RPC 2.0 over newline-delimited stdio, as spoken by `codex app-server` (default `--listen stdio://`).
// Vendor reference: https://developers.openai.com/codex/app-server (Protocol: "newline-delimited JSON (JSONL)", the
// `"jsonrpc":"2.0"` header is omitted on the wire). Nothing here knows about Needwing; the Codex adapter owns the policy.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** A JSON-RPC error answered by the server. `message` is host text: log it at most, never forward it. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** The child ended, could not start, or the call was cut off locally. */
export class RpcClosedError extends Error {
  constructor(
    readonly why: "spawn" | "exit" | "closed" | "timeout" | "aborted" | "write",
    message: string,
  ) {
    super(message);
    this.name = "RpcClosedError";
  }
}

export interface RpcSpawnOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface RpcHandlers {
  /** A server notification (no id). */
  onNotification(method: string, params: unknown): void;
  /**
   * A server-initiated request. The return value is sent as the JSON-RPC result; throw {@link RpcError} to answer with an error.
   * Every server request must be answered or the host turn waits for it forever.
   */
  onServerRequest(method: string, params: unknown): unknown | Promise<unknown>;
  /** The child is gone (exit, crash or a broken pipe). Called at most once. */
  onClose(): void;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

/** One spawned app-server child and its request/response bookkeeping. */
export class RpcConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  /** No more traffic: set by close() and by any failure. NOT the same as the child being gone (see `exited`). */
  private closed = false;
  /** The child process has really ended (`exit` event). */
  private exited = false;
  private closing: Promise<void> | undefined;

  private constructor(child: ChildProcessWithoutNullStreams, private readonly handlers: RpcHandlers) {
    this.child = child;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.onLine(line));
    // The host logs on stderr; it can carry anything, so it is drained and dropped, never stored or forwarded.
    child.stderr.on("data", () => {});
    // A broken pipe or a child error ends the connection, but the process may live on (with its MCP servers): stop it too.
    const failAndStop = (reason: RpcClosedError): void => {
      this.shutdown(reason);
      void this.close();
    };
    child.stdin.on("error", () => failAndStop(new RpcClosedError("write", "write to app-server failed")));
    child.on("error", () => failAndStop(new RpcClosedError("spawn", "app-server could not start")));
    child.on("exit", () => {
      this.exited = true;
      this.shutdown(new RpcClosedError("exit", "app-server exited"));
    });
  }

  /** Spawn the child. Rejects with {@link RpcClosedError} (`spawn`) when the binary cannot be started. */
  static open(options: RpcSpawnOptions, handlers: RpcHandlers): Promise<RpcConnection> {
    return new Promise((resolve, reject) => {
      const child = spawn(options.command, [...options.args], {
        stdio: ["pipe", "pipe", "pipe"],
        env: options.env ?? process.env,
        cwd: options.cwd,
        windowsHide: true,
      });
      const failed = (): void => reject(new RpcClosedError("spawn", "app-server could not start"));
      child.once("error", failed);
      child.once("spawn", () => {
        child.off("error", failed);
        resolve(new RpcConnection(child as ChildProcessWithoutNullStreams, handlers));
      });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Send a request and wait for its response. */
  request<T = unknown>(method: string, params: unknown, options: { timeoutMs: number; signal?: AbortSignal }): Promise<T> {
    if (this.closed) return Promise.reject(new RpcClosedError("closed", "app-server connection is closed"));
    if (options.signal?.aborted) return Promise.reject(new RpcClosedError("aborted", "aborted"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const finish = (fn: () => void): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new RpcClosedError("timeout", `${method} timed out`))), options.timeoutMs);
      const onAbort = (): void => finish(() => reject(new RpcClosedError("aborted", "aborted")));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => finish(() => resolve(value as T)),
        reject: (reason) => finish(() => reject(reason)),
      });
      if (!this.write({ method, id, params })) finish(() => reject(new RpcClosedError("write", "write to app-server failed")));
    });
  }

  /** Send a notification (no response). */
  notify(method: string, params: unknown = {}): void {
    this.write({ method, params });
  }

  /**
   * Stop the child. Idempotent. Closing stdin lets app-server exit on its own, SIGTERM asks it to, and SIGKILL after `graceMs` is the
   * backstop (mirrors acp/rpc.ts). A connection that already failed for another reason (a broken pipe, a spawn error) has `closed`
   * set but may still have a live child, so this never returns early on `closed`, only once the child has really exited.
   */
  close(graceMs = 1500): Promise<void> {
    if (this.exited) return Promise.resolve();
    this.closing ??= new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, graceMs);
      killer.unref();
      this.child.once("exit", () => {
        clearTimeout(killer);
        resolve();
      });
      this.shutdown(new RpcClosedError("closed", "app-server connection closed"));
      this.child.kill("SIGTERM");
    });
    return this.closing;
  }

  private write(message: Record<string, unknown>): boolean {
    if (this.closed || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private onLine(line: string): void {
    if (line.trim() === "") return;
    let message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      message = JSON.parse(line);
    } catch {
      return; // not a protocol line; the server only ever writes JSON to stdout
    }
    const { id, method } = message;
    if (typeof method === "string") {
      if (typeof id === "number" || typeof id === "string") void this.answerServerRequest(id, method, message.params);
      else this.handlers.onNotification(method, message.params);
      return;
    }
    if (typeof id !== "number") return;
    const waiting = this.pending.get(id);
    if (!waiting) return;
    if (message.error) {
      const { code, message: text } = message.error;
      waiting.reject(new RpcError(typeof code === "number" ? code : -32603, typeof text === "string" ? text : "rpc error"));
    } else {
      waiting.resolve(message.result);
    }
  }

  private async answerServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onServerRequest(method, params);
      this.write({ id, result: result ?? {} });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      const text = error instanceof RpcError ? error.message : "internal error";
      this.write({ id, error: { code, message: text } });
    }
  }

  private shutdown(reason: RpcClosedError): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of [...this.pending.values()]) waiting.reject(reason);
    this.pending.clear();
    try {
      this.child.stdin.end();
    } catch {
      // already gone
    }
    this.handlers.onClose();
  }
}
