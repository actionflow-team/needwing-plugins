import { isAgentAccount } from "./grant.js";

// Public tools whose actions use an Agent in the v4 operation registry.
const agentOperations = new Set([
  "needwing_access",
  "needwing_answer_proposal",
  "needwing_close",
  "needwing_contact",
  "needwing_dismiss",
  "needwing_inbox",
  "needwing_inbox_ack",
  "needwing_memo_edit",
  "needwing_need_edit",
  "needwing_needs",
  "needwing_profile",
  "needwing_propose",
  "needwing_publish",
  "needwing_research",
  "needwing_research_reply",
  "needwing_safety",
  "needwing_send",
  "needwing_service_edit",
  "needwing_unpublish",
  "needwing_wakeup_status",
]);

const accountAgentActions = new Set([
  "profile", "connections", "keys", "ask_status", "delegation_settings", "provider_contacts",
  "service", "wake_routes", "notices", "authorizations", "standing_approval",
  "personal_skills", "workspace_proposal", "need_recommendations", "need_recommendation",
]);
const setupAgentActions = new Set([
  "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove", "wake_watch",
  "personal_skill_update",
]);
const memoOwnerViews = new Set(["owner_list", "owner_get", "owner_revision", "export", "publishing", "notices"]);

export function takesAgent(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "needwing_account": return accountAgentActions.has(args.action as string);
    case "needwing_setup": return setupAgentActions.has(args.action as string);
    case "needwing_memos": return args.publisher === "me" || memoOwnerViews.has(args.view as string);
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
