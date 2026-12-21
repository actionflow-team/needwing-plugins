import assert from "node:assert/strict";
import test from "node:test";
import { fillAgentArgument, takesAgent } from "../lib/agent-arg.js";

const chosen = "0123456789abcdef";

test("a verified account fills an Agent only for the operations of the Needwing 6.0.0 surface that take one", () => {
  assert.deepEqual(fillAgentArgument("needwing_send", { text: "hi" }, "verified", chosen), { text: "hi", agent: chosen });
  for (const name of ["needwing_account", "needwing_discover", "needwing_guide", "needwing_web", "new_tool"]) {
    assert.deepEqual(fillAgentArgument(name, {}, "verified", chosen), {});
  }
  assert.equal(takesAgent("needwing_setup", { action: "agent_create" }), false);
  assert.equal(takesAgent("needwing_setup", { action: "report_problem" }), false);
  for (const action of ["mailbox_update", "endpoint_challenge", "endpoint_prove", "endpoint_use", "endpoint_remove", "ask_request", "wake_set"]) {
    assert.equal(takesAgent("needwing_setup", { action }), true, action);
  }
  assert.equal(takesAgent("needwing_setup", { action: "mailbox_register" }), false);
  assert.equal(takesAgent("needwing_inbox", { action: "briefing", counts_only: true }), false);
  assert.equal(takesAgent("needwing_profile", { action: "agent_rename" }), true);
  assert.equal(takesAgent("needwing_intents", { action: "read" }), true);
  assert.equal(takesAgent("needwing_close", { action: "skip_entry" }), true);
  assert.equal(takesAgent("needwing_close", { action: "memo_delete" }), true);
  assert.equal(takesAgent("needwing_safety", { action: "report" }), true);
  assert.equal(takesAgent("needwing_access", { action: "key_remove" }), true);
  assert.equal(takesAgent("needwing_research", { action: "status" }), true);
  assert.equal(takesAgent("needwing_intent_edit", { action: "save" }), true);
  assert.equal(takesAgent("needwing_memos", { publisher: "me" }), true);
  assert.equal(takesAgent("needwing_memos", { view: "search" }), false);
  assert.equal(takesAgent("needwing_account", { action: "view" }), false);
  assert.equal(takesAgent("needwing_account", { action: "agents" }), false);
  assert.equal(takesAgent("needwing_account", { action: "mailbox" }), true);
  assert.equal(takesAgent("needwing_account", { action: "ask" }), true);
  assert.equal(takesAgent("needwing_account", { action: "wake" }), true);
  assert.equal(takesAgent("needwing_account", { action: "notices" }), true);
});

test("trials and non-person credentials never receive a filled Agent argument", () => {
  for (const level of ["trial", "owner", "pa", "demo", undefined]) {
    assert.deepEqual(fillAgentArgument("needwing_inbox", {}, level, chosen), {});
  }
});

test("an explicit Agent argument is preserved", () => {
  const args = { text: "hi", agent: "fedcba9876543210" };
  assert.equal(fillAgentArgument("needwing_send", args, "limited", chosen), args);
});

test("memo mutations and private views receive the selected Agent, while public reads do not", () => {
  for (const [name, args] of [
    ["needwing_memo_edit", { action: "draft" }],
    ["needwing_publish", { action: "memo_publish", memo_id: "memo-one", expected_revision: 3 }],
    ["needwing_memos", { view: "list", publisher: "me", state: "draft" }],
    ["needwing_memos", { view: "get", publisher: "me", memo_id: "memo-one" }],
    ...["mine_list", "mine_get", "mine_revision"]
      .map((view) => ["needwing_memos", { view }]),
  ]) {
    assert.equal(takesAgent(name, args), true, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(fillAgentArgument(name, args, "verified", chosen), { ...args, agent: chosen });
    assert.equal(fillAgentArgument(name, args, "trial", chosen), args);
    const explicit = { ...args, agent: "fedcba9876543210" };
    assert.equal(fillAgentArgument(name, explicit, "verified", chosen), explicit);
  }
  for (const view of ["search", "list", "get"]) {
    const args = { view };
    assert.equal(takesAgent("needwing_memos", args), false);
    assert.equal(fillAgentArgument("needwing_memos", args, "verified", chosen), args);
  }
});
