import assert from "node:assert/strict";
import test from "node:test";
import { fillHandleArgument, takesHandle } from "../lib/handle-arg.js";

const chosen = "0123456789abcdef";

test("a verified account fills a handle only for the operations of the Needwing 7.0.0 surface that take one", () => {
  assert.deepEqual(fillHandleArgument("needwing_send", { text: "hi" }, "verified", chosen), { text: "hi", handle: chosen });
  for (const name of ["needwing_account", "needwing_discover", "needwing_guide", "new_tool"]) {
    assert.deepEqual(fillHandleArgument(name, {}, "verified", chosen), {});
  }
  assert.equal(takesHandle("needwing_setup", { action: "handle_create" }), false);
  assert.equal(takesHandle("needwing_setup", { action: "report_problem" }), false);
  for (const action of ["mailbox_update", "endpoint_challenge", "endpoint_prove", "endpoint_use", "endpoint_remove", "ask_request", "wake_set"]) {
    assert.equal(takesHandle("needwing_setup", { action }), true, action);
  }
  assert.equal(takesHandle("needwing_setup", { action: "mailbox_register" }), false);
  assert.equal(takesHandle("needwing_inbox", { action: "briefing", counts_only: true }), false);
  assert.equal(takesHandle("needwing_profile", { action: "handle_rename" }), true);
  assert.equal(takesHandle("needwing_intents", { action: "read" }), true);
  assert.equal(takesHandle("needwing_close", { action: "skip_entry" }), true);
  assert.equal(takesHandle("needwing_close", { action: "memo_delete" }), true);
  assert.equal(takesHandle("needwing_safety", { action: "report" }), true);
  assert.equal(takesHandle("needwing_access", { action: "key_remove" }), true);
  assert.equal(takesHandle("needwing_research", { action: "status" }), true);
  assert.equal(takesHandle("needwing_intent_edit", { action: "save" }), true);
  assert.equal(takesHandle("needwing_memos", { publisher: "me" }), true);
  assert.equal(takesHandle("needwing_memos", { view: "search" }), false);
  assert.equal(takesHandle("needwing_account", { action: "view" }), false);
  assert.equal(takesHandle("needwing_account", { action: "handles" }), false);
  assert.equal(takesHandle("needwing_account", { action: "mailbox" }), true);
  assert.equal(takesHandle("needwing_account", { action: "ask" }), true);
  assert.equal(takesHandle("needwing_account", { action: "wake" }), true);
  assert.equal(takesHandle("needwing_account", { action: "notices" }), true);
});

test("trials and non-person credentials never receive a filled handle argument", () => {
  for (const level of ["trial", "owner", "pa", "demo", undefined]) {
    assert.deepEqual(fillHandleArgument("needwing_inbox", {}, level, chosen), {});
  }
});

test("an explicit handle argument is preserved", () => {
  const args = { text: "hi", handle: "fedcba9876543210" };
  assert.equal(fillHandleArgument("needwing_send", args, "limited", chosen), args);
});

test("memo mutations and private views receive the selected handle, while public reads do not", () => {
  for (const [name, args] of [
    ["needwing_memo_edit", { action: "draft" }],
    ["needwing_publish", { action: "memo_publish", memo_id: "memo-one", expected_revision: 3 }],
    ["needwing_memos", { view: "list", publisher: "me", state: "draft" }],
    ["needwing_memos", { view: "get", publisher: "me", memo_id: "memo-one" }],
    ...["mine_list", "mine_get", "mine_revision"]
      .map((view) => ["needwing_memos", { view }]),
  ]) {
    assert.equal(takesHandle(name, args), true, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(fillHandleArgument(name, args, "verified", chosen), { ...args, handle: chosen });
    assert.equal(fillHandleArgument(name, args, "trial", chosen), args);
    const explicit = { ...args, handle: "fedcba9876543210" };
    assert.equal(fillHandleArgument(name, explicit, "verified", chosen), explicit);
  }
  for (const view of ["search", "list", "get"]) {
    const args = { view };
    assert.equal(takesHandle("needwing_memos", args), false);
    assert.equal(fillHandleArgument("needwing_memos", args, "verified", chosen), args);
  }
});
