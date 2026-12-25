import QRCode from "qrcode";
import { activateLink, object, type Pending } from "./connect.js";
import type { CopyKey } from "./copy.js";

export type NewsLane = "intent_requester";

/** Decode the local index coordinates only. Store and return the service's original cursor on the wire. */
export function conversationCursor(value: unknown) {
  const parts = typeof value === "string" ? /^([oa])\.([a-f0-9]{8})\.(\d{1,15})$/.exec(value) : null;
  if (!parts) return undefined;
  const lane = parts[1] === "o" ? "opener" : "answerer";
  return { lane, bucket: `lane:${lane}:${parts[2]}`, pos: parts[3]! } as const;
}

/**
 * Who wrote an entry, from the fields the service sends with every entry since Needwing 4.0.0: `author` (a person writing on the
 * website, an AI app, or Needwing itself for a system entry) and, for an app, the side it wrote on. Items carry no sender name, so
 * the browser client words each of these in its own language (`from_<name>` in its string tables).
 */
export const ROW_SOURCES = ["needwing", "person", "asking_agent", "answering_agent", "intent_news"] as const;
export type RowSource = (typeof ROW_SOURCES)[number];

/**
 * What an entry is: its `kind`, and for a system entry, a Plan answer or Intent news one of the service's own words from this closed
 * list. A word that is not listed is left out, and the browser client says only that the conversation was updated
 * (`about_<name>` in its string tables).
 */
export const ROW_ABOUT = [
  "message", "plan", "plan_yes", "plan_no", "plan_answer",
  "awaiting_reply", "first_message_received", "replied", "handover_required", "plan_confirmed", "plan_expired",
  "waiting", "continued", "ended", "ask_context", "ask_safety_notice", "entry_unknown", "entry_skipped",
  "peer_match", "response", "closed", "owner_notice",
] as const;
export type RowAbout = (typeof ROW_ABOUT)[number];

/**
 * The service's own words for a system entry that say what happened in the conversation. Each is worded as a fact of the conversation,
 * because Needwing writes a system entry to both sides.
 */
const SYSTEM_EVENTS = new Set<string>([
  "awaiting_reply", "first_message_received", "replied", "handover_required", "plan_confirmed", "plan_expired",
  "waiting", "continued", "ended", "ask_context", "ask_safety_notice", "entry_unknown", "entry_skipped",
]);
/** What a piece of Intent news is. */
const NEWS_KINDS = new Set<string>(["peer_match", "response", "closed", "owner_notice"]);

export interface InboxRow {
  pos: string;
  cursor?: string;
  lane?: NewsLane;
  /** Only on rows kept from before 0.3.1: the sender's name as the service sent it then. Items carry no name since Needwing 4.0.0. */
  who?: string;
  topic?: string;
  kind: "message" | "update" | "need";
  side?: "provider" | "initiator";
  from?: RowSource;
  about?: RowAbout;
  time?: number;
  /** Used by the index to tell what the assistant already read; never shown or sent to the browser. */
  conversation?: string;
  seq?: number;
  intentId?: string;
  peerIntentId?: string;
}

export function displayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim().replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 120);
  return label && !/^(?:@[a-f\d]{4,16}|#[a-z\d]{4,16})$/i.test(label) ? label : undefined;
}

function sourceOf(entry: Record<string, unknown>): RowSource | undefined {
  if (entry.author === "system" || entry.kind === "system" || entry.side === "system") return "needwing";
  if (entry.author === "person") return "person";
  if (entry.author !== "agent") return undefined;
  return entry.side === "answerer" ? "answering_agent" : entry.side === "opener" ? "asking_agent" : undefined;
}

/** From the entry's `kind` and, for a system entry or a Plan answer, one listed word of the service. Nothing else of `content` is read. */
function aboutOf(entry: Record<string, unknown>): RowAbout | undefined {
  if (entry.kind === "message") return "message";
  if (entry.kind === "plan") return "plan";
  if (entry.kind === "plan_answer") {
    const answer = object(entry.content).answer;
    return answer === "yes" ? "plan_yes" : answer === "no" ? "plan_no" : "plan_answer";
  }
  const event = object(entry.content).event;
  return typeof event === "string" && SYSTEM_EVENTS.has(event) ? event as RowAbout : undefined;
}

const newsId = (value: unknown) => typeof value === "string" && /^[\w-]{1,64}$/.test(value) ? value.toLowerCase() : undefined;

/**
 * Select named metadata only. The message body never enters a GUI row: of an entry's `content` one listed word is read (the event
 * of a system entry, the yes or no of a Plan answer), and message text is never touched.
 */
export function inboxRows(body: Record<string, unknown>): InboxRow[] {
  const rows: InboxRow[] = [];
  for (const item of Array.isArray(body.items) ? body.items : []) {
    const entry = object(item);
    const cursor = conversationCursor(entry.cursor);
    if (!cursor || cursor.lane !== body.lane || Number(cursor.pos) <= 0) continue;
    const time = typeof entry.received_at === "string" ? Date.parse(entry.received_at) : NaN;
    const from = sourceOf(entry);
    const about = aboutOf(entry);
    rows.push({
      pos: cursor.pos,
      cursor: entry.cursor as string,
      kind: entry.kind === "message" ? "message" : "update",
      // The service names an entry's side `opener` or `answerer` (a system entry has `system`); the plugin keeps its own two names.
      side: entry.side === "opener" ? "initiator" : entry.side === "answerer" ? "provider" : undefined,
      ...(from ? { from } : {}),
      ...(about ? { about } : {}),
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
    const kind = entry.kind;
    const intentId = newsId(entry.intent_id);
    const peerIntentId = newsId(entry.peer_intent_id);
    rows.push({ pos: entry.pos, lane, kind: "need", from: "intent_news",
      ...(typeof kind === "string" && NEWS_KINDS.has(kind) ? { about: kind as RowAbout } : {}),
      time: Number.isFinite(time) ? time : undefined,
      ...(intentId && peerIntentId ? { intentId, peerIntentId } : {}) });
  }
  return rows;
}

export interface GuiHandle {
  id: string;
  name?: string;
  isDefault?: boolean;
  selected: boolean;
}

export type GuiAction =
  | { action: "connect"; session?: string } | { action: "read"; session: string; requestId: string }
  | { action: "alerts"; session?: string; value: boolean } | { action: "autoReply"; session?: string; value: boolean }
  | { action: "handles" }
  | { action: "handle"; id: string }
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
    case "handles": return { action };
    case "handle": return typeof id === "string" && /^[a-f\d-]{4,64}$/i.test(id) ? { action, id } : undefined;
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
    || notice === "unsupported" || notice === "serviceOld" ? notice : undefined;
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
