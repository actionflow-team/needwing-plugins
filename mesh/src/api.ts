// The Needwing calls a local receiver makes: the device flow (RFC 8628, `kind=watch`), the counts-only watch and the reserve.
//
// Everything here is content-free by construction (the server answers counts, cursors, a decision and at most a wake id). The watch key
// travels only in the `Authorization` header, never in a URL, and no error message carries it.

export const DEFAULT_ORIGIN = "https://needwing.ai";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const CLIENT_ID = "needwing-agent";

export const WATCH_WAIT_MS = 20_000;

export interface WatchLanes { readonly conversation: number; readonly intent: number }
export interface WatchHandleState {
  readonly handle: string;
  readonly changed: boolean;
  readonly lanes: WatchLanes;
  readonly cursor: string;
  readonly has_unacked: boolean;
}
export interface WatchAnswer { readonly handles: readonly WatchHandleState[] }

export type ReserveAnswer =
  | { readonly decision: "grant"; readonly handle: string; readonly wake_id: string }
  | { readonly decision: "hold"; readonly handle: string; readonly reason: string; readonly retry_after_seconds: number }
  | { readonly decision: "paused" | "already_handled" | "fenced_out"; readonly handle: string };

export interface DeviceAuthorization {
  readonly device_code: string;
  readonly user_code: string;
  readonly verification_uri: string;
  readonly verification_uri_complete?: string;
  readonly expires_in: number;
  readonly interval: number;
}

export interface PairingToken {
  readonly access_token: string;
  readonly device_id: string;
  readonly handles: readonly string[];
  readonly receiver_generation: number;
}

/** A response the server gave that is not a success. `code` is the server's error code (`invalid_watch_key`, `slow_down`, …), `""` when it gave none. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfterSeconds?: number) {
    super(`HTTP ${status}${code ? ` ${code}` : ""}`);
    this.name = "ApiError";
  }
}

/** The request never got a usable answer (offline, reset, timeout, a body that is not JSON). Worth retrying. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

export type FetchLike = typeof fetch;

export interface ApiOptions {
  readonly origin: string;
  readonly fetch?: FetchLike;
}

export function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`not a URL: ${value}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("the Needwing origin must be https (http only for localhost)");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("the Needwing origin is a bare origin: no path, query, credentials or fragment");
  }
  return url.origin;
}

function errorCode(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const record = body as Record<string, unknown>;
  if (typeof record.error === "string") return record.error;
  const nested = record.error;
  if (typeof nested === "object" && nested !== null && typeof (nested as Record<string, unknown>).code === "string") return (nested as Record<string, string>).code;
  return "";
}

export class NeedwingApi {
  private readonly origin: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: ApiOptions) {
    this.origin = normalizeOrigin(options.origin);
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** RFC 8628 §3.1 for a watch device. */
  startDeviceAuthorization(input: { readonly deviceName?: string; readonly receiver?: string }, signal?: AbortSignal): Promise<DeviceAuthorization> {
    const form = new URLSearchParams({ client_id: CLIENT_ID, kind: "watch" });
    if (input.deviceName !== undefined) form.set("device_name", input.deviceName);
    if (input.receiver !== undefined) form.set("receiver", input.receiver);
    return this.request("POST", "/oauth/device_authorization", { form, signal, timeoutMs: 15_000, parse: parseDeviceAuthorization });
  }

  /** RFC 8628 §3.4: one poll. Resolves with the token pair once; `authorization_pending`, `slow_down`, `access_denied`, `expired_token` are `ApiError`s (status 400). */
  pollToken(deviceCode: string, signal?: AbortSignal): Promise<PairingToken> {
    const form = new URLSearchParams({ grant_type: DEVICE_GRANT_TYPE, device_code: deviceCode, client_id: CLIENT_ID });
    return this.request("POST", "/oauth/token", { form, signal, timeoutMs: 15_000, parse: parsePairingToken });
  }

  /** The counts-only long poll. `cursors` maps a handle's public id to the cursor already handled for it. */
  watch(key: string, input: { readonly cursors: Readonly<Record<string, string>>; readonly waitMs: number }, signal?: AbortSignal): Promise<WatchAnswer> {
    const query = new URLSearchParams({ wait_ms: String(input.waitMs) });
    if (Object.keys(input.cursors).length > 0) query.set("cursor", JSON.stringify(input.cursors));
    return this.request("GET", `/v4/inbox/watch?${query.toString()}`, { key, signal, timeoutMs: input.waitMs + 10_000, parse: parseWatchAnswer });
  }

  reserve(key: string, body: { readonly handle: string; readonly cursor: string; readonly idempotency_key: string; readonly receiver_generation: number }, signal?: AbortSignal): Promise<ReserveAnswer> {
    return this.request("POST", "/v4/inbox/watch/reserve", { key, json: body, signal, timeoutMs: 15_000, parse: parseReserveAnswer });
  }

  private async request<T>(method: string, path: string, options: {
    readonly key?: string; readonly form?: URLSearchParams; readonly json?: unknown; readonly signal: AbortSignal | undefined;
    readonly timeoutMs: number; readonly parse: (body: unknown) => T;
  }): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.key !== undefined) headers.authorization = `Bearer ${options.key}`;
    let body: string | undefined;
    if (options.form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = options.form.toString();
    } else if (options.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal, redirect: "error" });
    } catch (error) {
      if (options.signal?.aborted) throw new AbortedError();
      throw new NetworkError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request failed");
    }
    let parsed: unknown;
    try {
      const text = await response.text();
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch (error) {
      if (options.signal?.aborted) throw new AbortedError();
      if (response.ok) throw new NetworkError("the answer was not JSON");
      parsed = undefined;
      void error;
    }
    if (!response.ok) {
      const retry = Number(response.headers.get("retry-after"));
      throw new ApiError(response.status, errorCode(parsed), Number.isFinite(retry) && retry > 0 ? retry : undefined);
    }
    try {
      return options.parse(parsed);
    } catch {
      throw new NetworkError("the answer had an unexpected shape");
    }
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (): never => { throw new Error("shape"); };

function parseDeviceAuthorization(body: unknown): DeviceAuthorization {
  if (!isObject(body)) return fail();
  const { device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval } = body;
  if (typeof device_code !== "string" || typeof user_code !== "string" || typeof verification_uri !== "string" || typeof expires_in !== "number") return fail();
  return {
    device_code, user_code, verification_uri, expires_in,
    interval: typeof interval === "number" && interval >= 1 ? interval : 5,
    ...(typeof verification_uri_complete === "string" ? { verification_uri_complete } : {}),
  };
}

function parsePairingToken(body: unknown): PairingToken {
  if (!isObject(body)) return fail();
  const { access_token, device_id, handles, receiver_generation } = body;
  if (typeof access_token !== "string" || !access_token.startsWith("afw_") || typeof device_id !== "string" || typeof receiver_generation !== "number") return fail();
  if (!Array.isArray(handles)) return fail();
  const ids = handles.map((handle) => (typeof handle === "string" ? handle : isObject(handle) && typeof handle.public_id === "string" ? handle.public_id : fail()));
  return { access_token, device_id, handles: ids, receiver_generation };
}

function parseWatchAnswer(body: unknown): WatchAnswer {
  if (!isObject(body) || !Array.isArray(body.handles)) return fail();
  return {
    handles: body.handles.map((entry): WatchHandleState => {
      if (!isObject(entry) || typeof entry.handle !== "string" || typeof entry.changed !== "boolean" || typeof entry.cursor !== "string") return fail();
      const lanes = isObject(entry.lanes) ? entry.lanes : {};
      return {
        handle: entry.handle,
        changed: entry.changed,
        cursor: entry.cursor,
        has_unacked: entry.has_unacked === true,
        lanes: { conversation: typeof lanes.conversation === "number" ? lanes.conversation : 0, intent: typeof lanes.intent === "number" ? lanes.intent : 0 },
      };
    }),
  };
}

function parseReserveAnswer(body: unknown): ReserveAnswer {
  if (!isObject(body) || typeof body.handle !== "string") return fail();
  switch (body.decision) {
    case "grant":
      if (typeof body.wake_id !== "string" || body.wake_id === "") return fail();
      return { decision: "grant", handle: body.handle, wake_id: body.wake_id };
    case "hold":
      return { decision: "hold", handle: body.handle, reason: typeof body.reason === "string" ? body.reason : "", retry_after_seconds: typeof body.retry_after_seconds === "number" ? body.retry_after_seconds : 5 };
    case "paused":
    case "already_handled":
    case "fenced_out":
      return { decision: body.decision, handle: body.handle };
    default:
      return fail();
  }
}
