import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { credentialKey, type CredentialProvider, type CredentialRecord } from "@deepseek-ai/dsh-credentials";
import { isLevel, type AccountLevel, type GrantPayload } from "./grant.js";
import { boundedSignal, linkedUrl, proxiedFetch } from "./http.js";
import { interpretDevicePoll } from "./device-poll.js";
import { NeedwingError, type Locale } from "./copy.js";

export const CLIENT_ID = "needwing-agent";
export const FULL_SCOPE = "research engage agent:register agent:engage";
export const PENDING_KEY = credentialKey("needwing", "pending");

export interface Challenge {
  kind: "device" | "move";
  deviceCode?: string;
  userCode: string;
  url: string;
  completeUrl?: string;
  intervalSeconds: number;
  expiresAt: number;
}

export interface Terms {
  version: string;
  terms: string;
  privacy: string;
  email: string;
}

interface TrialRequest {
  kind: "trial";
  invitation: string;
  requestId: string;
  consent?: Terms;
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
  operation: TrialRequest | Challenge;
}

function asPending(record: CredentialRecord | undefined, origin: string): Pending | undefined {
  if (record?.kind !== "grant") return undefined;
  const value = record.payload as unknown as Pending;
  return value?.origin === origin && typeof value.session === "string" && typeof value.id === "string" && value.operation ? value : undefined;
}

export async function readPending(credentials: CredentialProvider, origin: string): Promise<Pending | undefined> {
  return asPending(await credentials.readRecord(PENDING_KEY), origin);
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

export async function requestTrial(
  credentials: CredentialProvider,
  origin: string,
  session: string,
  locale: Locale,
  signal: AbortSignal,
  input?: string,
): Promise<{ terms: Terms } | { grant: GrantPayload }> {
  const initial = await credentials.modifyRecord(PENDING_KEY, async (record) => {
    const existing = asPending(record, origin);
    if (existing) {
      if (existing.session !== session || existing.operation.kind !== "trial") throw new NeedwingError("busy");
      if (input === undefined || input === existing.operation.invitation) return undefined;
    }
    if (!input) throw new NeedwingError("invitation");
    const requestId = randomUUID();
    return pendingRecord({ origin, session, id: requestId, operation: { kind: "trial", invitation: input, requestId } });
  });
  const attempt = asPending(initial, origin);
  if (!attempt || attempt.operation.kind !== "trial") throw new NeedwingError("invitation");

  let refusal: NeedwingError | undefined;
  const completed = await credentials.modifyRecord(PENDING_KEY, async (value) => {
    const pending = asPending(value, origin);
    if (!pending || pending.id !== attempt.id || pending.operation.kind !== "trial") throw new NeedwingError("busy");
    if (pending.approved || signal.aborted) return;
    const request = pending.operation;
    const accepted = input === undefined ? request.consent : undefined;
    const response = await proxiedFetch(`${origin}/v4/auth/trial`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        request_id: request.requestId,
        invitation_code: request.invitation,
        client_name: "Needwing",
        locale: locale === "zh-CN" ? "zh" : "en",
        ...(accepted ? { accept_terms: true, terms_version: accepted.version } : {}),
      }),
      signal: boundedSignal(signal),
    });
    const body = object(await response.json());
    if (response.ok) {
      const accountId = accountIdentity(body.level === "trial" ? body.trial_account_id : body.account_id);
      const approved = {
        ...grantFromToken(origin, body.level, object(body.token)), enrollmentId: request.requestId,
        ...(accountId ? { accountId } : {}),
      };
      return pendingRecord({ ...pending, approved });
    }

    const error = object(body.error);
    const details = object(error.details);
    const email = typeof details.email_hint === "string" ? displayText(details.email_hint, 80) : "";
    if (error.code === "terms_required" || error.code === "terms_outdated") {
      const terms = object(details.terms);
      const termsUrl = linkedUrl(terms.terms_url, origin);
      const privacy = linkedUrl(terms.privacy_url, origin);
      if (typeof terms.version !== "string" || !termsUrl || !privacy) throw new NeedwingError("unavailable");
      return pendingRecord({
        ...pending, operation: { ...request, consent: { terms: termsUrl, privacy, email, version: terms.version } },
      });
    }
    if (response.status >= 500 || response.status === 429) throw new NeedwingError("unavailable");
    refusal = new NeedwingError(error.code === "invitation_email_registered" ? "invitationRegistered" : "invitationRejected", email ? { email } : undefined);
    return undefined;
  });
  signal.throwIfAborted();
  const result = asPending(completed, origin);
  if (refusal) {
    if ((await readPending(credentials, origin))?.id === attempt.id) await credentials.deleteRecord(PENDING_KEY);
    throw refusal;
  }
  if (result?.approved) return { grant: result.approved };
  if (result?.operation.kind === "trial" && result.operation.consent) return { terms: result.operation.consent };
  throw new NeedwingError("unavailable");
}

export async function beginChallenge(origin: string, signal: AbortSignal, trial?: GrantPayload): Promise<Challenge> {
  const response = trial
    ? await accountFetch(trial, "/v4/account/sign-in", { method: "POST", signal })
    : await formPost(origin, "/oauth/device_authorization", {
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
    || (!trial && typeof deviceCode !== "string")) throw new NeedwingError("unavailable");
  return {
    kind: trial ? "move" : "device",
    ...(typeof deviceCode === "string" ? { deviceCode } : {}),
    userCode,
    url,
    ...(!trial ? { completeUrl: activateLink(origin, userCode, body.verification_uri_complete) } : {}),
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
    device_code: challenge.deviceCode!,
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

export function accountFetch(grant: GrantPayload, endpoint: string, init: RequestInit = {}, agent?: string) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${grant.accessToken}`);
  headers.set("accept", "application/json");
  if (agent) headers.set("Needwing-Agent", agent);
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

export async function verifyTrial(grant: GrantPayload, code: string, signal: AbortSignal): Promise<Account> {
  const response = await accountFetch(grant, "/v4/account/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
    signal,
  });
  if (response.status === 401) throw new NeedwingError("reconnectNeeded");
  const body = object(await response.json().catch(() => undefined));
  if (!response.ok) {
    const reason = object(body.error).code;
    throw new NeedwingError(reason === "invalid_code" || response.status === 410 && reason === "code_expired"
      ? "verifyInvalid" : "unavailable");
  }
  const account = parseAccount(body);
  // An older server answers `limited`; the current one answers `verified`. Either is a finished sign-up.
  if (!account?.id || (account.level !== "verified" && account.level !== "limited")) throw new NeedwingError("unavailable");
  return account;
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

export interface AccountAgent {
  id: string;
  name: string;
  isDefault: boolean;
}

export async function accountAgents(grant: GrantPayload, signal: AbortSignal, name?: string, requestId?: string): Promise<AccountAgent[]> {
  const create = (body: Record<string, unknown>) => accountFetch(grant, "/v4/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  let response = name === undefined ? await accountFetch(grant, "/v4/agents", { signal })
    : await create({ name, client_request_id: requestId });
  if (name !== undefined && response.status === 422) {
    const error = object(object(await response.json()).error);
    const { issues } = object(error.details);
    const unknown = (field: string) => Array.isArray(issues) && issues.some((entry) => {
      const { path, code } = object(entry);
      return path === field && code === "unknown_property";
    });
    // Current apps create unnamed Agents. Older services accept the local default name.
    if (unknown("/name")) response = await create({ client_request_id: requestId });
    else if (requestId && unknown("/client_request_id")) response = await create({ name });
  }
  if (!response.ok) throw new NeedwingError("unavailable");
  const body = await response.json() as JsonObject;
  if (name === undefined && !Array.isArray(body.agents)) throw new NeedwingError("unavailable");
  const rows = name === undefined ? body.agents as unknown[] : [body.agent ?? body];
  return rows.flatMap((row: unknown) => {
    const { id, name: agentName, is_default: isDefault } = object(row);
    return typeof id === "string" && /^[a-f\d]{16}$/i.test(id) && typeof agentName === "string"
      ? [{ id, name: displayText(agentName, 80), isDefault: isDefault === true }]
      : [];
  });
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
