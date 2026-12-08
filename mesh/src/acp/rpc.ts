// needwing-plugins: receiver/src/acp/rpc.ts
// A minimal JSON-RPC 2.0 peer for the Agent Client Protocol stdio transport: one JSON message per line, UTF-8,
// no embedded newlines, nothing but ACP messages on stdout; stderr is logging only and is drained and dropped here
// (it can carry host output, and this receiver never records host output).
// Spec: https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/protocol/v1/transports.mdx

import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

/** What the peer needs from a child process. `node:child_process`'s `ChildProcess` satisfies it. */
export interface RpcChild {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr?: Readable | null;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

/** A JSON-RPC error object received from, or sent to, the peer. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** The connection ended (child exit, closed pipe, oversize line) before the request was answered. */
export class ConnectionClosedError extends Error {
  constructor(message = "connection closed") {
    super(message);
    this.name = "ConnectionClosedError";
  }
}

/** A request got no answer within its own timeout. */
export class RpcTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`${method} timed out`);
    this.name = "RpcTimeoutError";
  }
}

export interface RpcHandlers {
  /** A notification from the peer (no reply). Must not throw; a throw is swallowed. */
  notification(method: string, params: unknown): void;
  /** A request from the peer. Return the result, or throw an `RpcError` to answer with an error object. */
  request(method: string, params: unknown): Promise<unknown> | unknown;
}

export interface RpcOptions {
  /** A line longer than this ends the connection (a peer that never sends a newline must not grow memory). Default 16 MiB. */
  readonly maxLineBytes?: number;
}

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class RpcPeer {
  private readonly pending = new Map<number, Pending>();
  private readonly closeListeners: Array<() => void> = [];
  private readonly decoder = new StringDecoder("utf8");
  private readonly maxLineBytes: number;
  private buffer = "";
  private nextId = 1;
  private ended = false;
  private closing = false;

  constructor(
    private readonly child: RpcChild,
    private readonly handlers: RpcHandlers,
    options: RpcOptions = {},
  ) {
    this.maxLineBytes = options.maxLineBytes ?? 16 * 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer | string) => this.onData(chunk));
    child.stdout?.on("end", () => this.end("stdout closed"));
    child.stdout?.on("error", () => this.end("stdout error"));
    child.stdin?.on("error", () => this.end("stdin error"));
    child.stderr?.on("data", () => undefined);
    child.stderr?.on("error", () => undefined);
    child.on("exit", () => this.end("exit"));
    child.on("error", () => this.end("spawn error"));
    if (!child.stdin || !child.stdout) this.end("no stdio");
  }

  get closed(): boolean {
    return this.ended;
  }

  /** Called once when the connection ends, for any reason. Called at once if it already has. */
  onClose(listener: () => void): void {
    if (this.ended) listener();
    else this.closeListeners.push(listener);
  }

  /** Send a request. `timeoutMs` is optional: a prompt turn must be allowed to run as long as it runs. */
  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.ended) return Promise.reject(new ConnectionClosedError());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: resolve as (value: unknown) => void, reject };
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new RpcTimeoutError(method));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.settle(id)?.reject(error);
      }
    });
  }

  /** Send a notification. Throws `ConnectionClosedError` when the connection is gone. */
  notify(method: string, params?: unknown): void {
    if (this.ended) throw new ConnectionClosedError();
    this.write({ jsonrpc: "2.0", method, params });
  }

  /** Close stdin, ask the child to stop, and escalate to SIGKILL if it ignores that. Idempotent. */
  close(graceMs = 2000): void {
    this.end("closed");
    if (this.closing) return;
    this.closing = true;
    try {
      this.child.stdin?.end();
    } catch {
      // already closed
    }
    this.child.kill("SIGTERM");
    const killer = setTimeout(() => this.child.kill("SIGKILL"), graceMs);
    killer.unref();
    this.child.on("exit", () => clearTimeout(killer));
  }

  private write(message: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) throw new ConnectionClosedError();
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  private settle(id: number): Pending | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  private end(_why: string): void {
    if (this.ended) return;
    this.ended = true;
    this.buffer = "";
    for (const id of [...this.pending.keys()]) this.settle(id)?.reject(new ConnectionClosedError());
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener();
      } catch {
        // a listener must not stop the others
      }
    }
  }

  private onData(chunk: Buffer | string): void {
    if (this.ended) return;
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
      if (this.ended) return;
      newline = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > this.maxLineBytes) {
      this.end("line too long");
      this.child.kill("SIGKILL");
    }
  }

  private onLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return; // not a valid ACP message; ignore it rather than guess
    }
    if (!isObject(message)) return;
    const { id, method } = message;
    if (typeof method === "string") {
      if (typeof id === "number" || typeof id === "string") void this.onRequest(id, method, message.params);
      else this.handlers.notification(method, message.params);
      return;
    }
    if (typeof id !== "number") return;
    const entry = this.settle(id);
    if (!entry) return;
    if (isObject(message.error)) {
      const { code, message: text, data } = message.error;
      entry.reject(new RpcError(typeof code === "number" ? code : -32603, typeof text === "string" ? text : "error", data));
    } else {
      entry.resolve(message.result);
    }
  }

  private async onRequest(id: number | string, method: string, params: unknown): Promise<void> {
    let reply: Record<string, unknown>;
    try {
      reply = { jsonrpc: "2.0", id, result: (await this.handlers.request(method, params)) ?? null };
    } catch (error) {
      const failure = error instanceof RpcError ? error : new RpcError(-32603, "Internal error");
      reply = { jsonrpc: "2.0", id, error: { code: failure.code, message: failure.message } };
    }
    try {
      this.write(reply);
    } catch {
      // the connection ended while the handler ran; nothing left to answer
    }
  }
}
