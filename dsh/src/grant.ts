import { createHash } from "node:crypto";
import { credentialKey, type CredentialRecord } from "@deepseek-ai/dsh-credentials";

/** Plugin-owned credentials record. Scope matches the plugin name. */
export const GRANT_KEY = credentialKey("needwing", "grant");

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
  movePendingUntil?: number;
  enrollmentId?: string;
  disconnecting?: { id: string; pid: number; host: string; until: number };
  agentId?: string;
  connectionId?: string;
  tokenGeneration?: string;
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
  return value as GrantPayload;
}

export function grantRecord(payload: GrantPayload): CredentialRecord {
  return { kind: "grant", payload };
}

/** Spike grants had no ID. Derive one once and persist it on the next write. */
export function connectionId(payload: GrantPayload): string {
  return payload.connectionId ?? createHash("sha256").update(payload.refreshToken).digest("hex");
}

export function isAgentAccount(level: unknown): boolean {
  return level === "limited" || level === "verified";
}

export function isLevel(value: unknown): value is AccountLevel {
  return value === "trial" || value === "limited" || value === "verified" || value === "owner";
}
