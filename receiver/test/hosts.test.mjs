import assert from "node:assert/strict";
import test from "node:test";
import { decidePermission } from "../lib/adapters/antigravity.js";
import { codexLaunchArgs } from "../lib/adapters/codex.js";
import { WAKE_TOOLS, createAdapter, isHostKind, wakePermissionPolicy } from "../lib/hosts.js";

const OPTIONS = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
const mcp = (tool) => ({ toolCallId: "c", title: tool, kind: "other", _meta: { is_mcp_tool_call: true, mcp: { server: "needwing", tool } } });

test("a wake may call the inbox, the acknowledgement and the reply, and no other Needwing tool", () => {
  assert.deepEqual([...WAKE_TOOLS], ["needwing_inbox", "needwing_inbox_ack", "needwing_send"]);
  const policy = wakePermissionPolicy();
  for (const tool of WAKE_TOOLS) assert.equal(decidePermission({ sessionId: "s", toolCall: mcp(tool), options: OPTIONS }, policy, true).allow, true, tool);
  for (const tool of ["needwing_card", "needwing_research", "needwing_account", "needwing_wait"]) {
    assert.equal(decidePermission({ sessionId: "s", toolCall: mcp(tool), options: OPTIONS }, policy, true).allow, false, `${tool} is not approved for an unattended wake`);
  }
});

test("Codex is launched with per-tool approvals for exactly those tools, never the whole server", () => {
  const args = codexLaunchArgs({ approveTools: WAKE_TOOLS });
  const approvals = args.filter((arg) => arg.includes(".tools.") && arg.includes("approval_mode"));
  assert.deepEqual(approvals, WAKE_TOOLS.map((tool) => `mcp_servers.needwing.tools.${tool}.approval_mode="approve"`));
  const defaults = args.filter((arg) => arg.includes("default_tools_approval_mode"));
  assert.equal(defaults.some((arg) => arg.includes('"approve"')), false, "the server default is never approve");
});

test("createAdapter builds the adapter of each host kind", async () => {
  assert.equal(isHostKind("codex"), true);
  assert.equal(isHostKind("vim"), false);
  for (const kind of ["codex", "antigravity"]) {
    const adapter = createAdapter(kind);
    assert.equal(adapter.kind, kind);
    await adapter.close();
  }
});
