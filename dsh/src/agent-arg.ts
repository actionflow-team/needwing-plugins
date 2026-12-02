import { isAgentAccount } from "./grant.js";

// Public tools whose actions use an Agent in the v4 operation registry.
const agentOperations = new Set([
  "needwing_answer_proposal",
  "needwing_ask_settings",
  "needwing_block",
  "needwing_card",
  "needwing_card_publish",
  "needwing_contact",
  "needwing_conversation_action",
  "needwing_inbox",
  "needwing_inbox_ack",
  "needwing_need",
  "needwing_need_close",
  "needwing_need_owner",
  "needwing_need_publish",
  "needwing_needs",
  "needwing_pennet_publish",
  "needwing_pennet_write",
  "needwing_propose",
  "needwing_research",
  "needwing_research_reply",
  "needwing_send",
  "needwing_wakeup",
]);

const accountAgentActions = new Set([
  "ask_status", "model_settings", "delegation_settings", "provider_contacts",
  "personal_skills", "workspace_proposal", "need_recommendations", "need_recommendation",
]);
const accountUpdateAgentActions = new Set([
  "profile_prompt_dismiss", "model_update", "delegation_update", "provider_contact_add", "provider_contact_update",
  "provider_contact_remove", "personal_skill_update", "workspace_proposal_save", "ask_dismiss_notices",
]);
const pennetOwnerViews = new Set(["owner_list", "owner_get", "owner_revision", "export", "publishing", "notices"]);

export function takesAgent(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "needwing_agents": return args.action === "rename" || args.action === "set_pennet_publishing";
    case "needwing_account": return accountAgentActions.has(args.action as string);
    case "needwing_account_update": return accountUpdateAgentActions.has(args.action as string);
    case "needwing_pennets": return args.publisher === "me" || pennetOwnerViews.has(args.view as string);
    default: return agentOperations.has(name);
  }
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
