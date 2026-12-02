import type { CredentialProvider } from "@deepseek-ai/dsh-credentials";
import { object, pause } from "./connect.js";
import { asGrant, connectionId, GRANT_KEY, isAgentAccount, type GrantPayload } from "./grant.js";
import { inboxRows, type InboxRow } from "./gui-state.js";
import { boundedSignal, proxiedFetch } from "./http.js";
import { refreshIfNeeded, requireReconnect } from "./refresh.js";
import { testNumber } from "./state.js";

export interface Cursor {
  since: number;
  need: Record<string, string>;
}

export interface Page {
  cursor: Cursor;
  count: number;
  more: boolean;
  mailboxes?: string[];
  rows?: InboxRow[];
}

interface Options {
  credentials: CredentialProvider;
  dir: string;
  origin: string;
  connection: string;
  agent?: string;
  mailbox?: string;
  signal: AbortSignal;
  loadCursor(): Promise<Cursor | undefined>;
  onPage(page: Page): Promise<void>;
  onReseed(): Promise<void>;
  onStopped(reason: "agentRemoved" | "scopeInsufficient"): void;
  onRefreshing(): void;
  onAuthState(): void;
}

export const MIXED_WAIT_MS = 20_000;
export const PROVIDER_WAIT_MS = 55_000;

export async function runWaiter(options: Options): Promise<void> {
  const { credentials, signal, connection, origin, dir } = options;
  let attempt = 0;
  // Discover provider mailboxes on boot even when the mixed cursor survived.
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
        const page = parsePage(body, cursor, options.mailbox === undefined);
        await options.onPage(page);
        draining = page.more;
        attempt = 0;
        continue;
      }
      const error = object(body.error);
      const details = object(error.details);
      if (response.status === 422 && cursor && (details.field === "since_pos"
        || (typeof error.message === "string" && /position.*exceeds/i.test(error.message)))) {
        await options.onReseed();
        draining = false;
        continue;
      }
      if (response.status === 409 && error.code === "agent_required") {
        await pause(1_000, signal);
        continue;
      }
      if (error.code === "agent_removed") {
        options.onStopped("agentRemoved");
        return;
      }
      if (response.status === 403) {
        options.onStopped("scopeInsufficient");
        return;
      }
      if (options.mailbox && response.status === 404) return;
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
  const max = options.mailbox ? PROVIDER_WAIT_MS : MIXED_WAIT_MS;
  const wait = cursor && !draining ? Math.min(max, testNumber("NEEDWING_INBOX_WAIT_MS", max, 1)) : 0;
  if (cursor) url.searchParams.set("since_pos", String(cursor.since));
  else url.searchParams.set("from", "bookmark");
  if (options.mailbox) url.searchParams.set("provider_external_id", options.mailbox);
  else if (cursor && grant.accountLevel !== "trial") url.searchParams.set("cursor", JSON.stringify(cursor.need));
  url.searchParams.set("wait_ms", String(wait));
  url.searchParams.set("limit", String(Math.min(256, testNumber("NEEDWING_INBOX_LIMIT", 100, 1))));
  const headers: Record<string, string> = { authorization: `Bearer ${grant.accessToken}`, accept: "application/json" };
  if (isAgentAccount(grant.accountLevel) && options.agent) headers["Needwing-Agent"] = options.agent;
  return proxiedFetch(url, { headers, signal: boundedSignal(options.signal, wait + 10_000) });
}

export function parsePage(body: Record<string, unknown>, prior?: Cursor, mixed = true): Page {
  const need = object(body.need_news);
  const needCursor = Object.fromEntries(Object.entries(object(need.next_cursor)).filter(([lane, pos]) =>
    (lane === "need_requester" || lane === "need_supplier") && typeof pos === "string" && /^\d{1,19}$/.test(pos),
  )) as Record<string, string>;
  const since = typeof body.next_pos === "number" && Number.isSafeInteger(body.next_pos) && body.next_pos >= 0
    ? body.next_pos : prior?.since ?? 0;
  const count = (Array.isArray(body.items) ? body.items.length : 0) + (Array.isArray(need.items) ? need.items.length : 0);
  const providers = mixed && Array.isArray(body.provider_mailboxes) ? body.provider_mailboxes : [];
  const mailboxes = [...new Set(providers.flatMap((row) => {
    const id = object(row).provider_external_id;
    return typeof id === "string" && /^[a-z][a-z0-9-]{1,62}$/.test(id) ? [id] : [];
  }))].slice(0, 3);
  const rows = inboxRows(body);
  return {
    ...(rows.length ? { rows } : {}),
    cursor: { since, need: { ...prior?.need, ...needCursor } },
    count,
    more: body.has_more === true || need.has_more === true,
    ...(mixed ? { mailboxes } : {}),
  };
}
