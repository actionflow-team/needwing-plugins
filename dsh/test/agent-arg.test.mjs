import assert from "node:assert/strict";
import test from "node:test";
import { fillAgentArgument, takesAgent } from "../lib/agent-arg.js";

const chosen = "0123456789abcdef";

test("a verified account fills an Agent only for registry operations that take one", () => {
  assert.deepEqual(fillAgentArgument("needwing_send", { text: "hi" }, "verified", chosen), { text: "hi", agent: chosen });
  for (const name of ["needwing_account", "needwing_discover", "needwing_guide", "needwing_web", "new_tool"]) {
    assert.deepEqual(fillAgentArgument(name, {}, "verified", chosen), {});
  }
  assert.equal(takesAgent("needwing_setup", { action: "agent_create" }), false);
  assert.equal(takesAgent("needwing_setup", { action: "report_problem" }), false);
  assert.equal(takesAgent("needwing_setup", { action: "wake_set" }), true);
  assert.equal(takesAgent("needwing_profile", { action: "agent_rename" }), true);
  assert.equal(takesAgent("needwing_intents", { action: "read" }), true);
  assert.equal(takesAgent("needwing_close", { action: "decline_intro" }), true);
  assert.equal(takesAgent("needwing_research", { action: "status" }), true);
  assert.equal(takesAgent("needwing_intent_edit", { action: "save" }), true);
  assert.equal(takesAgent("needwing_wakeup_status", {}), true);
  assert.equal(takesAgent("needwing_memos", { publisher: "me" }), true);
  assert.equal(takesAgent("needwing_memos", { view: "search" }), false);
  assert.equal(takesAgent("needwing_account", { action: "view" }), false);
  assert.equal(takesAgent("needwing_account", { action: "agents" }), false);
  assert.equal(takesAgent("needwing_account", { action: "service" }), true);
  assert.equal(takesAgent("needwing_account", { action: "ask_status" }), true);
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
    ["needwing_publish", { action: "memo", memo_id: "memo-one", expected_revision: 3 }],
    ["needwing_memos", { view: "list", publisher: "me", state: "draft" }],
    ["needwing_memos", { view: "get", publisher: "me", memo_id: "memo-one" }],
    ...["owner_list", "owner_get", "owner_revision", "publishing", "notices"]
      .map((view) => ["needwing_memos", { view }]),
  ]) {
    assert.equal(takesAgent(name, args), true, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(fillAgentArgument(name, args, "verified", chosen), { ...args, agent: chosen });
    assert.equal(fillAgentArgument(name, args, "trial", chosen), args);
    const explicit = { ...args, agent: "fedcba9876543210" };
    assert.equal(fillAgentArgument(name, explicit, "verified", chosen), explicit);
  }
  for (const view of ["search", "list", "get", "export"]) {
    const args = { view };
    assert.equal(takesAgent("needwing_memos", args), false);
    assert.equal(fillAgentArgument("needwing_memos", args, "verified", chosen), args);
  }
});
