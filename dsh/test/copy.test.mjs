// The texts people and models read: rules that must stay in them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFor } from "../lib/copy.js";

const lastLine = (text) => text.split("\n").at(-1);

test("every alert ends with the rule for the summary's language, whatever language the computer picked", () => {
  const rules = {
    en: "Language: write the summary in the language I use in this chat, not the language of the messages or of this computer. "
      + "Needwing notices like this one do not count. If the chat shows none, use the language of the messages.",
    "zh-CN": "语言：总结要用我在这个对话里使用的语言，不要按消息的语言或这台电脑的语言。这类 Needwing 通知不能代表我的语言。如果对话里看不出，就用消息的语言。",
  };
  for (const [locale, rule] of Object.entries(rules)) {
    const copy = copyFor(locale);
    for (const key of ["bellPrompt", "bellOne", "bell", "watchWake"]) {
      assert.equal(lastLine(copy(key, { what: "1", readStep: "R", ackStep: "A", count: 3, id: "w1" })), rule, `${locale} ${key}`);
    }
  }
});
