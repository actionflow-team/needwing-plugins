import assert from "node:assert/strict";
import test from "node:test";
import { fillAgentArgument, takesAgent } from "../lib/agent-arg.js";

const chosen = "0123456789abcdef";

test("a verified account fills an Agent only for registry operations that take one", () => {
  assert.deepEqual(fillAgentArgument("needwing_send", { text: "hi" }, "verified", chosen), { text: "hi", agent: chosen });
  for (const name of ["needwing_account", "needwing_discover", "needwing_web_search", "new_tool"]) {
    assert.deepEqual(fillAgentArgument(name, {}, "verified", chosen), {});
  }
  assert.equal(takesAgent("needwing_agents", { action: "create" }), false);
  assert.equal(takesAgent("needwing_agents", { action: "rename" }), true);
  assert.equal(takesAgent("needwing_needs", { action: "read" }), true);
  assert.equal(takesAgent("needwing_conversation_action", { action: "decline" }), true);
  assert.equal(takesAgent("needwing_research", { action: "status" }), true);
  assert.equal(takesAgent("needwing_card", { action: "status" }), true);
  assert.equal(takesAgent("needwing_pennets", { publisher: "me" }), true);
  assert.equal(takesAgent("needwing_pennets", { view: "search" }), false);
  assert.equal(takesAgent("needwing_account", { action: "view" }), false);
  assert.equal(takesAgent("needwing_account", { action: "model_settings" }), true);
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
