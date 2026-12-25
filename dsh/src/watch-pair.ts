import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { credentialKey, type CredentialProvider, type CredentialRecord } from "@deepseek-ai/dsh-credentials";
import { CLIENT_ID, activateLink, formPost, object, positiveInteger } from "./connect.js";
import { interpretDevicePoll } from "./device-poll.js";
import { linkedUrl } from "./http.js";

/** The counts-only watch key (`afw_…`) and what the pairing told us about it. Never logged, never shown. */
export const WATCH_KEY = credentialKey("needwing", "watch");

const SECRET = /^afw_[A-Za-z0-9_-]{43}$/;
const HANDLE_ID = /^[0-9a-f]{16}$/;
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WatchKey {
  secret: string;
  deviceId: string;
  /** The grant this key was paired under; a key never outlives a sign-out or an account switch. */
  connection: string;
  origin: string;
  /** The generation the pairing gave this receiver (`receiver_generation`); absent when the service predates reserve. */
  generation?: number;
  receiver: string;
  /** Public ids of the handles the owner let this device watch. */
  handles: string[];
  /** The account the sign-in belonged to at pairing; sent as `Needwing-Expected-Account` so a moved sign-in never acts for another account. */
  accountId?: string;
}

export function watchKeyRecord(key: WatchKey): CredentialRecord {
  return { kind: "grant", payload: key as unknown as Record<string, unknown> };
}

export function asWatchKey(record: CredentialRecord | undefined, origin: string): WatchKey | undefined {
  if (record?.kind !== "grant") return undefined;
  const value = object(record.payload);
  // Up to 0.4.x the watched ids were stored as `agents`; pairing again is not needed.
  const handles = value.handles ?? value.agents;
  if (typeof value.secret !== "string" || !SECRET.test(value.secret) || value.origin !== origin
    || typeof value.deviceId !== "string" || typeof value.connection !== "string" || typeof value.receiver !== "string"
    || !Array.isArray(handles)) return undefined;
  const generation = typeof value.generation === "number" && Number.isSafeInteger(value.generation) && value.generation >= 1
    ? value.generation : undefined;
  return {
    secret: value.secret, deviceId: value.deviceId, connection: value.connection, origin, receiver: value.receiver,
    ...(generation ? { generation } : {}),
    ...(typeof value.accountId === "string" && ACCOUNT_ID.test(value.accountId) ? { accountId: value.accountId } : {}),
    handles: handles.filter((id): id is string => typeof id === "string" && HANDLE_ID.test(id)),
  };
}

/**
 * The stable name this install pairs under: pairing the same name again replaces the earlier device (the older
 * one is fenced out), so two DSH processes on one machine never ring each other. Derived, not the host name itself.
 */
export function receiverName(stateDir: string): string {
  return `dsh-${createHash("sha256").update(`${hostname()}\n${stateDir}`).digest("hex").slice(0, 24)}`;
}

export interface WatchChallenge {
  deviceCode: string;
  userCode: string;
  url: string;
  completeUrl: string;
  intervalSeconds: number;
  expiresAt: number;
  receiver: string;
}

export async function beginWatchPairing(origin: string, receiver: string, deviceName: string, signal: AbortSignal): Promise<WatchChallenge> {
  const response = await formPost(origin, "/oauth/device_authorization", {
    client_id: CLIENT_ID, kind: "watch", device_name: deviceName.slice(0, 80), receiver,
  }, signal);
  const body = object(await response.json().catch(() => undefined));
  const url = linkedUrl(body.verification_uri, origin);
  const { user_code: userCode, device_code: deviceCode } = body;
  if (!response.ok || !url || typeof deviceCode !== "string" || typeof userCode !== "string"
    || !/^[A-Z0-9-]{4,32}$/i.test(userCode)) throw new Error("watch pairing unavailable");
  return {
    deviceCode, userCode, url, receiver,
    completeUrl: activateLink(origin, userCode, body.verification_uri_complete),
    intervalSeconds: positiveInteger(body.interval, 5),
    expiresAt: Date.now() + positiveInteger(body.expires_in, 600) * 1000,
  };
}

export type WatchPairingStep =
  | { kind: "pending" | "slow-down"; intervalSeconds: number }
  | { kind: "denied" | "expired" | "failed" }
  | { kind: "paired"; secret: string; deviceId: string; handles: string[]; generation?: number };

/** One poll of `/oauth/token`. The secret is returned once by the service, so the caller stores it before anything else. */
export async function pollWatchPairing(origin: string, challenge: WatchChallenge, signal: AbortSignal): Promise<WatchPairingStep> {
  if (Date.now() >= challenge.expiresAt) return { kind: "expired" };
  const response = await formPost(origin, "/oauth/token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: challenge.deviceCode, client_id: CLIENT_ID,
  }, signal);
  const body = object(await response.json().catch(() => undefined));
  const step = interpretDevicePoll(response.status, body, challenge.intervalSeconds);
  if (step.kind !== "tokens") return step.kind === "pending" || step.kind === "slow-down" || step.kind === "denied" || step.kind === "expired"
    ? step : { kind: "failed" };
  const { access_token: secret, device_id: deviceId, handles, receiver_generation: generation } = body;
  if (typeof secret !== "string" || !SECRET.test(secret) || typeof deviceId !== "string" || !Array.isArray(handles)) return { kind: "failed" };
  return {
    kind: "paired", secret, deviceId,
    handles: handles.filter((id): id is string => typeof id === "string" && HANDLE_ID.test(id)),
    ...(typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 1 ? { generation } : {}),
  };
}

export async function readWatchKey(credentials: CredentialProvider, origin: string): Promise<WatchKey | undefined> {
  return asWatchKey(await credentials.readRecord(WATCH_KEY), origin);
}
