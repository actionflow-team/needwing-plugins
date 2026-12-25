import { isHandleAccount } from "./grant.js";

// Public tools whose actions use a handle in the v4 operation registry.
const handleOperations = new Set([
  "needwing_access",
  "needwing_answer_plan",
  "needwing_close",
  "needwing_contact",
  "needwing_dismiss",
  "needwing_inbox_ack",
  "needwing_memo_edit",
  "needwing_intent_edit",
  "needwing_intents",
  "needwing_profile",
  "needwing_suggest_plan",
  "needwing_publish",
  "needwing_research",
  "needwing_research_reply",
  "needwing_safety",
  "needwing_send",
]);

const accountHandleActions = new Set([
  "profile", "connections", "keys", "mailbox", "ask", "contacts", "notices", "wake", "wake_routes",
]);
const setupHandleActions = new Set([
  "mailbox_update", "endpoint_challenge", "endpoint_prove", "endpoint_use", "endpoint_remove", "ask_request",
  "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove", "wake_watch",
]);
const memoOwnerViews = new Set(["mine_list", "mine_get", "mine_revision"]);

export function takesHandle(name: string, args: Record<string, unknown>): boolean {
  switch (name) {
    case "needwing_inbox": return !(args.action === "briefing" && args.counts_only === true);
    case "needwing_account": return accountHandleActions.has(args.action as string);
    case "needwing_setup": return setupHandleActions.has(args.action as string);
    case "needwing_memos": return args.publisher === "me" || memoOwnerViews.has(args.view as string);
    default: return handleOperations.has(name);
  }
}

export function fillHandleArgument(
  name: string,
  args: Record<string, unknown>,
  accountLevel: string | undefined,
  handle: string | undefined,
): Record<string, unknown> {
  if (!takesHandle(name, args) || !isHandleAccount(accountLevel) || !handle || args.handle !== undefined) return args;
  return { ...args, handle };
}
