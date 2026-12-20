import QRCode from "qrcode";
import { activateLink, object, type Pending } from "./connect.js";
import type { CopyKey } from "./copy.js";

export type NewsLane = "intent_requester";

export interface InboxRow {
  pos: string;
  lane?: NewsLane;
  who?: string;
  topic?: string;
  kind: "message" | "update" | "need";
  side?: "provider" | "initiator";
  time?: number;
  /** Used by the index to tell what the Agent already read; never shown or sent to the browser. */
  conversation?: string;
  seq?: number;
}

export function displayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim().replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120);
  return label && !/^@[a-f\d]{4,16}$/i.test(label) ? label : undefined;
}

/** Select named metadata only. The message body never enters a GUI row. */
export function inboxRows(body: Record<string, unknown>): InboxRow[] {
  const rows: InboxRow[] = [];
  for (const item of Array.isArray(body.items) ? body.items : []) {
    const entry = object(item);
    if (typeof entry.pos !== "number" || !Number.isSafeInteger(entry.pos) || entry.pos <= 0) continue;
    const time = typeof entry.received_at === "string" ? Date.parse(entry.received_at) : NaN;
    rows.push({
      pos: String(entry.pos),
      kind: entry.kind === "message" ? "message" : "update",
      // The service names an entry's side `opener` or `answerer` (a system entry has `system`); the plugin keeps its own two names.
      side: entry.side === "opener" ? "initiator" : entry.side === "answerer" ? "provider" : undefined,
      who: displayLabel(entry.sender_name),
      topic: displayLabel(entry.topic),
      time: Number.isFinite(time) ? time : undefined,
      ...(typeof entry.conversation_id === "string" && /^[\w-]{1,64}$/.test(entry.conversation_id)
        && typeof entry.seq === "number" && Number.isSafeInteger(entry.seq) && entry.seq > 0
        ? { conversation: entry.conversation_id, seq: entry.seq } : {}),
    });
  }
  const news = object(body.intent_news).items;
  for (const item of Array.isArray(news) ? news : []) {
    const entry = object(item);
    const lane = entry.lane;
    if (lane !== "intent_requester") continue;
    if (typeof entry.pos !== "string" || !/^[1-9]\d{0,18}$/.test(entry.pos)) continue;
    const time = typeof entry.created_at === "string" ? Date.parse(entry.created_at) : NaN;
    rows.push({ pos: entry.pos, lane, kind: "need", who: displayLabel(entry.sender_name),
      topic: displayLabel(entry.title), time: Number.isFinite(time) ? time : undefined });
  }
  return rows;
}

export interface GuiAgent {
  id: string;
  name?: string;
  isDefault?: boolean;
  selected: boolean;
}

export type GuiAction =
  | { action: "connect"; session?: string } | { action: "read"; session: string; requestId: string }
  | { action: "alerts"; session?: string; value: boolean } | { action: "autoReply"; session?: string; value: boolean }
  | { action: "agents" }
  | { action: "agent"; id: string }
  | { action: "disconnect"; confirmed: true };

export function guiAction(input: unknown): GuiAction | undefined {
  const { action, session, id, value, confirmed, requestId } = object(input);
  const chat = typeof session === "string" && /^[a-z\d_-]{1,128}$/i.test(session) ? session : undefined;
  switch (action) {
    case "connect": return session === undefined || chat ? { action, session: chat } : undefined;
    case "read": return chat && typeof requestId === "string" && /^[a-f\d]{32}$/.test(requestId)
      ? { action, session: chat, requestId } : undefined;
    case "alerts":
    case "autoReply": return typeof value === "boolean" && (session === undefined || chat) ? { action, value, session: chat } : undefined;
    case "agents": return { action };
    case "agent": return typeof id === "string" && /^[a-f\d-]{4,64}$/i.test(id) ? { action, id } : undefined;
    case "disconnect": return confirmed === true ? { action, confirmed } : undefined;
    default: return undefined;
  }
}

export function guiAuth(
  origin: string,
  state: CopyKey,
  issue: CopyKey | undefined,
  notice: CopyKey | undefined,
  pending?: Pending,
  now = Date.now(),
) {
  const operation = pending?.operation;
  const active = operation;
  const terminal = notice === "expired" || notice === "denied" || notice === "accountMismatch" || notice === "cancelled"
    ? notice : undefined;
  const usable = state === "limited" || state === "verified" || state === "owner";
  // A stored trial connection (`trialEnded`) is fixed like a lost one: the person signs in again, with an account.
  const problem = issue === "scopeInsufficient" ? issue : state === "reconnectNeeded" || state === "trialEnded" ? state : undefined;
  const waiting = active ? active.expiresAt > now : state === "devicePending" && !operation;
  const auth = waiting ? "pending" : state === "signedOut" || active ? "signed_out" : problem || !usable ? "problem" : "connected";
  const signIn = active && pending && active.expiresAt > now ? {
    session: pending.session, fromChat: pending.fromChat === true, url: activateLink(origin, active.userCode, active.completeUrl),
    code: active.userCode, expiresAt: active.expiresAt,
  } : undefined;
  return { auth, problem, issue, terminal: active && !signIn ? "expired" : terminal, signIn };
}

let lastQr: { url: string; size: number; path: string } | undefined;

export function qrFor(url: string) {
  if (lastQr?.url !== url) {
    const { modules } = QRCode.create(url, { errorCorrectionLevel: "M" });
    const { size } = modules;
    let path = "";
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (modules.get(y, x)) path += `M${x} ${y}h1v1h-1z`;
      }
    }
    lastQr = { url, size, path };
  }
  const { size, path } = lastQr;
  return { size, path };
}
