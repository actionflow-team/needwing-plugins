// The hosts the receiver can prompt, each behind its adapter, with the narrowest tool approval a wake needs.

import type { HostAdapter, HostKind } from "./adapter.js";
import { AntigravityAdapter, type PermissionPolicy } from "./adapters/antigravity.js";
import { CodexAdapter } from "./adapters/codex.js";

export const HOSTS: readonly HostKind[] = ["codex", "antigravity"];

/**
 * The Needwing MCP tools an unattended wake turn may call, and no others: read the inbox with the wake id, acknowledge, reply. The
 * unattended turn runs under approval "never", so a tool that is not approved here is cancelled by the host, not asked about.
 */
export const WAKE_TOOLS: readonly string[] = Object.freeze(["needwing_inbox", "needwing_inbox_ack", "needwing_send"]);

export const isHostKind = (value: string): value is HostKind => (HOSTS as readonly string[]).includes(value);

/** Antigravity cannot filter tools per turn, so the permission gate the adapter answers allows exactly {@link WAKE_TOOLS} of the `needwing` server. */
export const wakePermissionPolicy = (): PermissionPolicy => ({ servers: ["needwing"], tool: (name) => WAKE_TOOLS.includes(name) });

export function createAdapter(kind: HostKind): HostAdapter {
  switch (kind) {
    case "codex":
      return new CodexAdapter({ approveTools: WAKE_TOOLS });
    case "antigravity":
      return new AntigravityAdapter({ permissions: wakePermissionPolicy() });
  }
}
