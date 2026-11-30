import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CredentialProvider } from "@deepseek-ai/dsh-credentials";
import { GRANT_KEY, asGrant, connectionId, grantRecord, type GrantPayload } from "./grant.js";
import { proxiedFetch } from "./http.js";
import { pluginStateDir, readJson, writeJson } from "./state.js";

const EXPIRY_SKEW_MS = 5_000;
const REFRESH_GRACE_MS = 60_000;
const HTTP_TIMEOUT_MS = 8_000;

interface RefreshMarker {
  readonly connection: string;
  readonly generation: string;
  readonly startedAt: number;
}

export interface RefreshOptions {
  readonly force?: boolean;
  readonly rejectedAccess?: string;
  readonly connection?: string;
  readonly origin?: string;
  readonly dir?: string;
  readonly signal?: AbortSignal;
  readonly onRefreshing?: () => void;
}

export interface RefreshResult {
  readonly payload: GrantPayload | undefined;
  readonly refreshed: boolean;
}

/** The host holds its credential lock through the marker write, HTTP call and replacement. */
export async function refreshIfNeeded(credentials: CredentialProvider, options: RefreshOptions = {}): Promise<RefreshResult> {
  let refreshed = false;
  const record = await credentials.modifyRecord(GRANT_KEY, async (current) => {
    const payload = asGrant(current);
    if (!payload || payload.state === "reconnect-needed" || options.signal?.aborted) return undefined;
    const connection = connectionId(payload);
    if (options.connection !== undefined && connection !== options.connection) return undefined;
    if (options.origin !== undefined && payload.origin !== options.origin) return undefined;

    const generation = payload.tokenGeneration ?? "initial";
    const path = join(options.dir ?? pluginStateDir(), "refresh.json");
    const stored = await readJson<RefreshMarker>(path);
    const marker = stored?.connection === connection && stored.generation === generation ? stored : undefined;
    if (!marker && payload.state === "signed-in") {
      if (!options.force && payload.accessExpiresAt > Date.now() + EXPIRY_SKEW_MS) return undefined;
      if (options.force && options.rejectedAccess !== undefined && payload.accessToken !== options.rejectedAccess) return undefined;
    }

    // Keep the first timestamp on retries. A timed-out retry might still reach the server.
    const marked = { ...payload, connectionId: connection };
    const now = Date.now();
    if ((marker && (now < marker.startedAt || now + HTTP_TIMEOUT_MS >= marker.startedAt + REFRESH_GRACE_MS))
        || (!marker && payload.state === "refresh-uncertain")) {
      return grantRecord({ ...marked, state: "reconnect-needed" });
    }
    if (!marker) await writeJson(path, { connection, generation, startedAt: now }, true);
    options.onRefreshing?.();
    refreshed = true;
    const outcome = await requestRefresh(payload, options.signal);
    if (outcome.kind !== "success") {
      return grantRecord({ ...marked, state: outcome.kind === "refused" ? "reconnect-needed" : "refresh-uncertain" });
    }
    return grantRecord({
      ...marked,
      accessToken: outcome.accessToken,
      refreshToken: outcome.refreshToken,
      accessExpiresAt: Date.now() + outcome.expiresIn * 1000,
      scope: outcome.scope ?? payload.scope,
      tokenGeneration: randomUUID(),
      state: "signed-in",
    });
  });
  const payload = asGrant(record);
  if (payload && ((options.connection !== undefined && connectionId(payload) !== options.connection)
    || (options.origin !== undefined && payload.origin !== options.origin))) return { payload: undefined, refreshed };
  return { payload, refreshed };
}

type RefreshOutcome = { kind: "refused" | "uncertain" } | {
  kind: "success";
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope?: string;
};

async function requestRefresh(payload: GrantPayload, abort?: AbortSignal): Promise<RefreshOutcome> {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  try {
    const response = await proxiedFetch(`${payload.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: payload.refreshToken,
        client_id: payload.clientId,
        resource: payload.resource,
      }),
      signal: abort ? AbortSignal.any([abort, timeout]) : timeout,
    });
    const body = await response.json() as Record<string, unknown>;
    if (!response.ok) return { kind: body.error === "invalid_grant" ? "refused" : "uncertain" };
    if (typeof body.access_token !== "string" || !body.access_token || typeof body.refresh_token !== "string" || !body.refresh_token
      || typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) return { kind: "uncertain" };
    return {
      kind: "success",
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn: body.expires_in,
      ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
    };
  } catch {
    return { kind: "uncertain" };
  }
}

/** A retried 401 fences this pair without overwriting a newer rotation. */
export async function requireReconnect(credentials: CredentialProvider, rejected: GrantPayload): Promise<void> {
  await credentials.modifyRecord(GRANT_KEY, async (record) => {
    const current = asGrant(record);
    if (!current || connectionId(current) !== connectionId(rejected) || current.accessToken !== rejected.accessToken) return;
    return grantRecord({ ...current, state: "reconnect-needed" });
  });
}
