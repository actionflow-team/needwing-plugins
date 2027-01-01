// The texts people and models read: rules that must stay in them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { copyFor, copyKeys } from "../lib/copy.js";

const lastLine = (text) => text.split("\n").at(-1);

test("every alert ends with the rule for the summary's language, whatever language the computer picked", () => {
  const rules = {
    en: "Language: write the summary in the language I use in this chat, not the language of the messages or of this computer. "
      + "Needwing notices like this one do not count. If the chat shows none, use the language of the messages.",
    "zh-CN": "语言：总结要用我在这个对话里使用的语言，不要按消息的语言或这台电脑的语言。这类 Needwing 通知不能代表我的语言。如果对话里看不出，就用消息的语言。",
  };
  for (const [locale, rule] of Object.entries(rules)) {
    const copy = copyFor(locale);
    for (const key of ["guiRead", "bellPrompt", "bellOne", "bell", "watchWake"]) {
      assert.equal(lastLine(copy(key, { what: "1", readStep: "R", ackStep: "A", count: 3, id: "w1" })), rule, `${locale} ${key}`);
    }
  }
});

test("the automatic setting is named for what it does: it summarizes, it does not answer people", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const shown = [
    ...["en", "zh-CN"].flatMap((locale) => copyKeys().map((key) => copyFor(locale)(key))),
    ...["../client/client.js", "../src/index.ts", "../README.md", "../README.zh.md"].map(read),
  ].join("\n");
  assert.doesNotMatch(shown, /replies on its own|automatic (assistant )?repl|auto-reply|reply automatically|自动回复|自动发起回复/i);
  for (const [path, label] of [["../client/client.js", "auto: 'Summarize new messages automatically'"], ["../client/client.js", "auto: '自动总结新消息'"],
    ["../README.md", "**Summarize new messages automatically**"], ["../README.zh.md", "「自动总结新消息」"]]) {
    assert.ok(read(path).includes(label), `${path} names ${label}`);
  }
  assert.match(copyFor("en")("bellQuestionOn"), /^Summarize new messages automatically\?/);
  assert.match(copyFor("zh-CN")("bellQuestionOn"), /^开启自动总结新消息？/);
});

test("the listening mode's alert tells the person first and answers nobody unasked", () => {
  const en = copyFor("en")("watchWake", { id: "w1" });
  assert.match(en, /Tell me in plain words what arrived\. Do not answer anyone unless I ask you to\./);
  assert.doesNotMatch(en, /Answer any message/);
  const zh = copyFor("zh-CN")("watchWake", { id: "w1" });
  assert.match(zh, /先用通俗的话告诉我收到了什么；除非我要求，否则不要回复任何人。/);
  assert.doesNotMatch(zh, /并回复需要回答的消息/);
});
