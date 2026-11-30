import { isAgentAccount } from "./grant.js";

// MCP operations marked takesAgent in the v4 operation registry.
const agentOperations = new Set([
  "needwing_agreement",
  "needwing_answer_introduction",
  "needwing_answer_proposal",
  "needwing_block",
  "needwing_case_statement",
  "needwing_cases",
  "needwing_close",
  "needwing_contact",
  "needwing_conversation",
  "needwing_inbox",
  "needwing_inbox_ack",
  "needwing_need",
  "needwing_need_close",
  "needwing_need_read",
  "needwing_need_update",
  "needwing_needs",
  "needwing_provider_need_leads",
  "needwing_research_need",
  "needwing_open_case",
  "needwing_pennet_draft",
  "needwing_pennet_like",
  "needwing_pennet_publish",
  "needwing_proposal",
  "needwing_propose",
  "needwing_provider_hosted_reply",
  "needwing_provider_publish",
  "needwing_provider_retire",
  "needwing_provider_status",
  "needwing_register_card",
  "needwing_research",
  "needwing_research_evidence",
  "needwing_research_reply",
  "needwing_research_status",
  "needwing_research_stop",
  "needwing_send",
  "needwing_wakeup",
  "needwing_withdraw_proposal",
]);

export function takesAgent(name: string, args: Record<string, unknown>): boolean {
  if (name === "needwing_agents") {
    return args.action === "rename" || args.action === "set_public_name" || args.action === "set_pennet_publishing";
  }
  return agentOperations.has(name);
}

export function fillAgentArgument(
  name: string,
  args: Record<string, unknown>,
  accountLevel: string | undefined,
  agent: string | undefined,
): Record<string, unknown> {
  if (!takesAgent(name, args) || !isAgentAccount(accountLevel) || !agent || args.agent !== undefined) return args;
  return { ...args, agent };
}
