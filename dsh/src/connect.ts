import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { credentialKey, type CredentialProvider, type CredentialRecord } from "@deepseek-ai/dsh-credentials";
import { isLevel, type AccountLevel, type GrantPayload } from "./grant.js";
import { boundedSignal, linkedUrl, proxiedFetch } from "./http.js";
import { interpretDevicePoll } from "./device-poll.js";
import { NeedwingError } from "./copy.js";

export const CLIENT_ID = "needwing-agent";
export const FULL_SCOPE = "research engage handle:register handle:engage";
export const PENDING_KEY = credentialKey("needwing", "pending");

/** A website sign-in waiting for the person's approval: the device grant of the Needwing service. */
export interface Challenge {
  kind: "device";
  deviceCode: string;
  userCode: string;
  url: string;
  completeUrl?: string;
  intervalSeconds: number;
  expiresAt: number;
}

export interface Pending {
  origin: string;
  session: string;
  previous?: string;
  expectedAccount?: string;
  switchAccount?: true;
  fromChat?: true;
  fromGui?: true;
  renewed?: true;
  id: string;
  approved?: GrantPayload;
  operation: Challenge;
}

function asPending(record: CredentialRecord | undefined, origin: string): Pending | undefined {
  if (record?.kind !== "grant") return undefined;
  const value = record.payload as unknown as Pending;
  // A stored request of the retired trial sign-up or trial move is no request: the person signs in on the website instead.
  return value?.origin === origin && typeof value.session === "string" && typeof value.id === "string"
    && value.operation?.kind === "device" ? value : undefined;
}

export async function readPending(credentials: CredentialProvider, origin: string): Promise<Pending | undefined> {
  return asPending(await credentials.readRecord(PENDING_KEY), origin);
}

/**
 * A request of the retired trial sign-up or trial move that an older plugin left in the store is no request, and it may still hold
 * what the person typed then (an invitation): it is retired at start. A record of another origin is not this plugin's to touch.
 */
export async function retireLegacyPending(credentials: CredentialProvider, origin: string): Promise<void> {
  await credentials.modifyRecord(PENDING_KEY, async (record) => {
    const value = record?.kind === "grant" ? record.payload as Partial<Pending> : undefined;
    return value?.origin === origin && value.operation && value.operation.kind !== "device" ? { kind: "grant", payload: {} } : undefined;
  });
}

function pendingRecord(pending: Pending): CredentialRecord {
  const { previous, ...rest } = pending;
  return { kind: "grant", payload: { ...rest, ...(previous ? { previous } : {}) } };
}

export async function savePending(credentials: CredentialProvider, pending: Pending): Promise<void> {
  await credentials.modifyRecord(PENDING_KEY, async (record) => {
    if (asPending(record, pending.origin)) throw new NeedwingError("busy");
    return pendingRecord(pending);
  });
}

export async function reuseOrStartSignIn(
  credentials: CredentialProvider,
  origin: string,
  start: () => Promise<Pending>,
): Promise<Pending> {
  const record = await credentials.modifyRecord(PENDING_KEY, async (current) =>
    asPending(current, origin) ? undefined : pendingRecord(await start()),
  );
  return asPending(record, origin)!;
}

export async function retirePending(
  credentials: CredentialProvider,
  origin: string,
  matches: (pending: Pending) => boolean | Promise<boolean>,
): Promise<boolean> {
  let retired = false;
  await credentials.modifyRecord(PENDING_KEY, async (record) => {
    const active = asPending(record, origin);
    if (!active || !await matches(active)) return;
    retired = true;
    // A conditional write avoids deleting a newer request from another host.
    return { kind: "grant", payload: {} };
  });
  return retired;
}

/** Ask the service for one device sign-in: the person approves it on the website, and registration lives there too. */
export async function beginChallenge(origin: string, signal: AbortSignal): Promise<Challenge> {
  const response = await formPost(origin, "/oauth/device_authorization", {
    client_id: CLIENT_ID,
    resource: `${origin}/mcp`,
    scope: FULL_SCOPE,
    app: "dsh",
  }, signal);
  const body = await response.json() as JsonObject;
  const url = linkedUrl(body.verification_uri, origin);
  const { user_code: userCode, device_code: deviceCode, interval, expires_in: expiresIn } = body;
  const lifetime = expiresIn === undefined ? 600 : positiveInteger(expiresIn, 0);
  if (!response.ok || !url || !lifetime || typeof userCode !== "string" || !/^[A-Z0-9-]{4,32}$/i.test(userCode)
    || typeof deviceCode !== "string") throw new NeedwingError("unavailable");
  return {
    kind: "device",
    deviceCode,
    userCode,
    url,
    completeUrl: activateLink(origin, userCode, body.verification_uri_complete),
    intervalSeconds: positiveInteger(interval, 5),
    expiresAt: Date.now() + lifetime * 1000,
  };
}

export function activateLink(origin: string, userCode: string, complete?: unknown): string {
  const linked = linkedUrl(complete, origin);
  const url = new URL(linked ?? "/activate", origin);
  if (url.pathname !== "/activate" || url.searchParams.size !== 1
    || url.searchParams.get("code") !== userCode || url.hash) {
    const fallback = new URL("/activate", origin);
    fallback.searchParams.set("code", userCode);
    return fallback.href;
  }
  return url.href;
}

/** Save redeemed tokens before doing any other network or state work. */
export async function redeemDevice(credentials: CredentialProvider, pending: Pending, signal: AbortSignal, owns?: () => Promise<boolean>) {
  let outcome: Awaited<ReturnType<typeof pollDeviceOnce>> | undefined;
  const record = await credentials.modifyRecord(PENDING_KEY, async (value) => {
    const current = asPending(value, pending.origin);
    if (!current || current.id !== pending.id || current.operation.kind !== "device" || current.approved
      || signal.aborted || owns && !await owns()) return;
    outcome = await pollDeviceOnce(pending.origin, current.operation, signal);
    if (outcome.kind === "approved") {
      return pendingRecord({ ...current, approved: { ...outcome.grant, enrollmentId: pending.id } });
    }
    if (outcome.kind === "slow-down") {
      return pendingRecord({ ...current, operation: { ...current.operation, intervalSeconds: outcome.intervalSeconds } });
    }
    return undefined;
  });
  const active = asPending(record, pending.origin);
  if (active?.id !== pending.id) return { kind: "cancelled" } as const;
  if (active.approved) return { kind: "approved", grant: active.approved } as const;
  return outcome ?? { kind: "cancelled" } as const;
}

async function pollDeviceOnce(origin: string, challenge: Challenge, signal: AbortSignal) {
  if (Date.now() >= challenge.expiresAt) return { kind: "expired" } as const;
  const response = await formPost(origin, "/oauth/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: challenge.deviceCode,
    client_id: CLIENT_ID,
    resource: `${origin}/mcp`,
  }, signal);
  const body = await response.json() as JsonObject;
  const result = interpretDevicePoll(response.status, body, challenge.intervalSeconds);
  if (result.kind !== "tokens") return result;
  // A device grant is consumed on redemption. Save the pair immediately, and
  // resolve the account level after storage, so a failed account read is safe.
  return { kind: "approved", grant: grantFromToken(origin, "verified", body, true) } as const;
}

export function formPost(origin: string, path: string, body: Record<string, string>, signal: AbortSignal) {
  return proxiedFetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body),
    signal: boundedSignal(signal),
  });
}

export function revokeGrant(grant: GrantPayload, signal: AbortSignal): Promise<Response> {
  return formPost(grant.origin, "/oauth/revoke", {
    client_id: grant.clientId,
    token: grant.refreshToken,
    token_type_hint: "refresh_token",
  }, signal);
}

export function accountFetch(grant: GrantPayload, endpoint: string, init: RequestInit = {}, handle?: string) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${grant.accessToken}`);
  headers.set("accept", "application/json");
  if (handle) headers.set("Needwing-Handle", handle);
  return proxiedFetch(`${grant.origin}${endpoint}`, { ...init, headers, signal: boundedSignal(init.signal ?? undefined) });
}

export interface Account {
  id?: string;
  level: AccountLevel;
  email?: string;
  /** The server's `human_checked`: the one quick human check is done. Absent on an older server. */
  humanChecked?: boolean;
}

export async function readAccount(grant: GrantPayload, signal?: AbortSignal): Promise<Account | undefined> {
  const response = await accountFetch(grant, "/v4/account", { signal });
  if (response.status === 401) throw new NeedwingError("reconnectNeeded");
  if (!response.ok) return undefined;
  return parseAccount(object(await response.json()));
}

function parseAccount(body: JsonObject): Account | undefined {
  const id = accountIdentity(body.account_id);
  return isLevel(body.level)
    ? {
        level: body.level,
        ...(id ? { id } : {}),
        ...(typeof body.email === "string" ? { email: displayText(body.email, 200) } : {}),
        ...(typeof body.human_checked === "boolean" ? { humanChecked: body.human_checked } : {}),
      }
    : undefined;
}

function accountIdentity(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export interface AccountHandle {
  id: string;
  name: string;
  isDefault: boolean;
  link?: string;
}

/** The account's live handles. */
export async function accountHandles(grant: GrantPayload, signal: AbortSignal): Promise<AccountHandle[]> {
  const response = await accountFetch(grant, "/v4/handles", { signal });
  if (!response.ok) throw new NeedwingError("unavailable");
  const { handles } = object(await response.json());
  if (!Array.isArray(handles)) throw new NeedwingError("unavailable");
  return handles.flatMap((row) => accountHandle(row, grant.origin) ?? []);
}

/** Create a handle. An app creates it without a name; a name the person typed is set right after. */
export async function createHandle(grant: GrantPayload, signal: AbortSignal, requestId: string, name?: string): Promise<AccountHandle> {
  const send = (method: string, path: string, body: Record<string, unknown>, handle?: string) => accountFetch(grant, path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  }, handle);
  const response = await send("POST", "/v4/handles", { client_request_id: requestId });
  const created = response.ok ? accountHandle(await response.json(), grant.origin) : undefined;
  if (!created) throw new NeedwingError("unavailable");
  if (!name) return created;
  // The handle exists either way: when the name is refused it stays unnamed, and the answer shows the tag it has.
  const named = await send("PATCH", `/v4/handles/${created.id}`, { name }, created.id).then((answer) => answer.ok, () => false);
  return named ? { ...created, name: displayText(name, 80) } : created;
}

function accountHandle(row: unknown, origin: string): AccountHandle | undefined {
  const { id, name, is_default: isDefault, link } = object(row);
  const safeLink = typeof link === "string" && /^https?:\/\//i.test(link.trim()) ? linkedUrl(link.trim(), origin) : undefined;
  return typeof id === "string" && /^[a-f\d]{16}$/i.test(id) && typeof name === "string"
    ? { id, name: displayText(name, 80), isDefault: isDefault === true, ...(safeLink ? { link: safeLink } : {}) } : undefined;
}

type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

export function displayText(value: string, length: number): string {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, length);
}

export function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) throw error;
  });
}

export function grantFromToken(origin: string, level: unknown, token: JsonObject, accountPending = false): GrantPayload {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, scope } = token;
  if (!isLevel(level) || typeof accessToken !== "string" || !accessToken || typeof refreshToken !== "string"
    || !refreshToken || !positiveInteger(expiresIn, 0)) throw new NeedwingError("unavailable");
  return {
    accessToken,
    refreshToken,
    accessExpiresAt: Date.now() + Number(expiresIn) * 1000,
    clientId: CLIENT_ID,
    origin,
    resource: `${origin}/mcp`,
    scope: typeof scope === "string" ? scope : FULL_SCOPE,
    accountLevel: level,
    connectionId: randomUUID(),
    ...(accountPending ? { accountPending } : {}),
    ...(token.needwing_wake === "on" ? { wakeRequested: true as const } : {}),
    state: "signed-in",
  };
}
