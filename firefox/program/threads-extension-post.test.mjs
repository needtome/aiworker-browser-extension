import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("the extension's shared browser interpreter rewrites a long Threads composer value once", async () => {
  const values = [], prompts = [];
  const driver = { url: async () => "https://www.threads.com/", waitFor: async () => {},
    setValue: async (_selector, value) => values.push(value) };
  const interpreter = new Interpreter({ driver, job: { domains: ["threads.com"], params: {}, limits: { actions: 10 } }, human: new Pacing({ fast: true }),
    api: { ai: async (input) => { prompts.push(input); return { text: "Короткий пост с сохранённой ссылкой https://example.test/a" }; } } });
  const value = `${"Очень длинный текст. ".repeat(30)}https://example.test/a`;
  await interpreter.run([{ op: "set_value", selector: "[contenteditable=true]", value }]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].instruction, /Сократи текст до 500 знаков/);
  assert.deepEqual(values, ["Короткий пост с сохранённой ссылкой https://example.test/a"]);
});

test("the extension never fills Threads with text that remains over the limit", async () => {
  let filled = false;
  const driver = { url: async () => "https://www.threads.net/", waitFor: async () => {},
    setValue: async () => { filled = true; } };
  const interpreter = new Interpreter({ driver, job: { domains: ["threads.net"], params: {}, limits: { actions: 10 } }, human: new Pacing({ fast: true }),
    api: { ai: async () => ({ text: "x".repeat(501) }) } });
  await assert.rejects(() => interpreter.run([{ op: "set_value", selector: "textarea", value: "x".repeat(501) }]), /после одной попытки ИИ текст всё ещё длиннее 500/);
  assert.equal(filled, false);
});
