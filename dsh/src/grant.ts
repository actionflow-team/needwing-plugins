import { createHash } from "node:crypto";
import { credentialKey, type CredentialRecord } from "@deepseek-ai/dsh-credentials";

/** Plugin-owned credentials record. Scope matches the plugin name. */
export const GRANT_KEY = credentialKey("needwing", "grant");

/**
 * `trial` is only a connection stored before Needwing moved to registered accounts: the service has no trials and lists no tool for
 * one, so the plugin sends nothing for it and points the person to the website (`trialEnded`).
 */
export type AccountLevel = "trial" | "limited" | "verified" | "owner";

export interface GrantPayload {
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds when the access token stops being sent. */
  accessExpiresAt: number;
  clientId: string;
  origin: string;
  resource: string;
  scope: string;
  accountLevel: AccountLevel;
  accountId?: string;
  accountPending?: boolean;
  enrollmentId?: string;
  disconnecting?: { id: string; pid: number; host: string; until: number };
  connectionId?: string;
  tokenGeneration?: string;
  /**
   * The person ticked "Wake it" on the approval page (`needwing_wake: "on"` in the token answer). Read once, when the
   * connection is installed, to turn on automatic replies; never stored with the installed grant.
   */
  wakeRequested?: true;
  state: "signed-in" | "refresh-uncertain" | "reconnect-needed";
}

export function asGrant(record: CredentialRecord | undefined): GrantPayload | undefined {
  if (record === undefined || record.kind !== "grant") return undefined;
  const payload = record.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = payload as Partial<GrantPayload>;
  if (typeof value.accessToken !== "string" || typeof value.refreshToken !== "string") return undefined;
  if (typeof value.accessExpiresAt !== "number" || typeof value.origin !== "string") return undefined;
  if (value.state !== "signed-in" && value.state !== "refresh-uncertain" && value.state !== "reconnect-needed") return undefined;
  if (!isLevel(value.accountLevel)) return undefined;
  // A legacy trial's pending move to an account is not read any more: it is dropped here, as the next account read used to.
  const { movePendingUntil: _move, ...grant } = value as Partial<GrantPayload> & { movePendingUntil?: number };
  // Up to 0.4.x the two handle scopes were stored as `agent:*`. The permission is the same, so it is read under today's name.
  return { ...grant, scope: typeof grant.scope === "string" ? grant.scope.replace(/\bagent:(register|engage)\b/g, "handle:$1") : grant.scope } as GrantPayload;
}

/** The grant as installed: the one-time "Wake it" label is dropped. */
export function installedGrant(payload: GrantPayload): GrantPayload {
  const { wakeRequested: _wake, ...installed } = payload;
  return installed;
}

export function grantRecord(payload: GrantPayload): CredentialRecord {
  return { kind: "grant", payload };
}

/** Spike grants had no ID. Derive one once and persist it on the next write. */
export function connectionId(payload: GrantPayload): string {
  return payload.connectionId ?? createHash("sha256").update(payload.refreshToken).digest("hex");
}

export function isHandleAccount(level: unknown): boolean {
  return level === "limited" || level === "verified";
}

export function isLevel(value: unknown): value is AccountLevel {
  return value === "trial" || value === "limited" || value === "verified" || value === "owner";
}
