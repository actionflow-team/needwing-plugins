import type { CredentialProvider } from "@deepseek-ai/dsh-credentials";
import { object, pause } from "./connect.js";
import { asGrant, connectionId, GRANT_KEY, isHandleAccount, type GrantPayload } from "./grant.js";
import { conversationCursor, inboxRows, type InboxRow } from "./gui-state.js";
import { boundedSignal, proxiedFetch } from "./http.js";
import { refreshIfNeeded, requireReconnect } from "./refresh.js";
import { testNumber } from "./state.js";

export const LANE_SCOPES = {
  opener: "engage",
  answerer: "handle:engage",
  intent_requester: "research",
} as const;
export type InboxLane = keyof typeof LANE_SCOPES;
export type Cursor = string | { intent_requester?: string };

export interface Page {
  cursor: Cursor;
  count: number;
  more: boolean;
  rows?: InboxRow[];
}

interface Options {
  credentials: CredentialProvider;
  dir: string;
  origin: string;
  connection: string;
  handle?: string;
  lane: InboxLane;
  signal: AbortSignal;
  loadCursor(): Promise<Cursor | undefined>;
  onPage(page: Page): Promise<void>;
  onReseed(): Promise<void>;
  onStopped(reason: "handleRemoved" | "scopeInsufficient"): void;
  onRefreshing(): void;
  onAuthState(): void;
}

const OPENER_WAIT_MS = 20_000;
const ANSWERER_WAIT_MS = 55_000;

export async function runWaiter(options: Options): Promise<void> {
  const { credentials, signal, connection, origin, dir } = options;
  let attempt = 0;
  // Catch up before starting the long poll.
  let draining = true;
  while (!signal.aborted) {
    try {
      let grant = asGrant(await credentials.readRecord(GRANT_KEY));
      if (!grant || connectionId(grant) !== connection || grant.origin !== origin) return;
      if (grant.state === "reconnect-needed") {
        await pause(1_000, signal);
        continue;
      }
      if (grant.state === "refresh-uncertain" || grant.accessExpiresAt <= Date.now()) {
        grant = (await refreshIfNeeded(credentials, {
          connection, origin, dir, signal, onRefreshing: options.onRefreshing,
        })).payload;
        options.onAuthState();
        if (grant?.state !== "signed-in") {
          await pause(1_000, signal);
          continue;
        }
      }
      const cursor = await options.loadCursor();
      let response = await read(grant, options, cursor, draining);
      if (response.status === 401) {
        await response.body?.cancel();
        const result = await refreshIfNeeded(credentials, {
          connection, origin, dir, signal, force: true, rejectedAccess: grant.accessToken, onRefreshing: options.onRefreshing,
        });
        options.onAuthState();
        if (result.payload?.state !== "signed-in") {
          await pause(1_000, signal);
          continue;
        }
        response = await read(result.payload, options, cursor, draining);
        if (response.status === 401) {
          await response.body?.cancel();
          await requireReconnect(credentials, result.payload);
          options.onAuthState();
          await pause(1_000, signal);
          continue;
        }
      }
      const body = object(await response.json().catch(() => undefined));
      if (signal.aborted) return;
      if (response.ok) {
        const page = parsePage(body, options.lane, cursor);
        await options.onPage(page);
        draining = page.more;
        attempt = 0;
        continue;
      }
      const error = object(body.error);
      if (response.status === 409 && error.code === "stale_cursor" && typeof cursor === "string") {
        await options.onReseed();
        draining = true;
        continue;
      }
      if (response.status === 409 && error.code === "handle_required") {
        await pause(1_000, signal);
        continue;
      }
      if (error.code === "handle_removed") {
        options.onStopped("handleRemoved");
        return;
      }
      if (response.status === 403) {
        options.onStopped("scopeInsufficient");
        return;
      }
      const retry = Number(response.headers.get("Retry-After"));
      if (response.status === 429 && Number.isFinite(retry) && retry > 0) {
        await pause(Math.min(300_000, retry * 1000), signal);
        continue;
      }
    } catch {
      if (signal.aborted) return;
    }
    attempt += 1;
    await pause(Math.round(Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random())), signal);
  }
}

function read(grant: GrantPayload, options: Options, cursor: Cursor | undefined, draining: boolean) {
  const url = new URL("/v4/inbox", grant.origin);
  const { lane } = options;
  const max = lane === "answerer" ? ANSWERER_WAIT_MS : OPENER_WAIT_MS;
  const wait = cursor !== undefined && !draining ? Math.min(max, testNumber("NEEDWING_INBOX_WAIT_MS", max, 1)) : 0;
  url.searchParams.set("lane", lane);
  if (lane === "intent_requester") {
    if (cursor && typeof cursor !== "string") url.searchParams.set("cursor", JSON.stringify(cursor));
  } else if (typeof cursor === "string") {
    url.searchParams.set("after", cursor);
  }
  url.searchParams.set("wait_ms", String(wait));
  url.searchParams.set("limit", String(Math.min(256, testNumber("NEEDWING_INBOX_LIMIT", 100, 1))));
  const headers: Record<string, string> = { authorization: `Bearer ${grant.accessToken}`, accept: "application/json" };
  if (isHandleAccount(grant.accountLevel) && options.handle) headers["Needwing-Handle"] = options.handle;
  return proxiedFetch(url, { headers, signal: boundedSignal(options.signal, wait + 10_000) });
}

export function parsePage(body: Record<string, unknown>, lane: InboxLane, prior?: Cursor): Page {
  if (lane === "intent_requester") {
    const news = object(body.intent_news);
    const pos = object(news.next_cursor).intent_requester;
    const cursor = typeof pos === "string" && /^\d{1,19}$/.test(pos) ? { intent_requester: pos }
      : typeof prior === "object" ? prior : {};
    const rows = inboxRows({ intent_news: news });
    return { cursor, rows, count: rows.length, more: news.has_more === true };
  }
  if (body.lane !== lane || typeof body.next !== "string" || conversationCursor(body.next)?.lane !== lane) {
    throw new Error("Invalid Needwing conversation inbox page");
  }
  const rows = inboxRows({ lane, items: body.items });
  return { cursor: body.next, rows, count: rows.length, more: body.has_more === true };
}
