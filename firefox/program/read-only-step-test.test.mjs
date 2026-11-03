import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("email_send uses the DemoChat record id, not its linked WebChat id", async () => {
  let sent = null;
  const interpreter = new Interpreter({
    job: { program: { steps: [] }, domains: [], targets: [], params: {} },
    api: { demoEmail: async (payload) => { sent = payload; return { status: "queued" }; } },
    dry: true,
    log: () => {},
  });
  interpreter.vars.demo = { chat_id: 14, demo_chat_id: 39 };

  await interpreter.run([{ op: "email_send", demo: "demo" }]);

  assert.equal(sent.demo_chat_id, 39);
});

test("template_test read-only jobs skip click, press, demo and delivery operations", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    job: { program: { steps: [] }, domains: [], targets: [], params: {} },
    api: {
      demoChat: async () => calls.push("demo_chat"),
      demoEmail: async () => calls.push("email_send"),
      request: async () => calls.push("api"),
    },
    driver: { click: async () => calls.push("click"), press: async () => calls.push("press") },
    dry: true,
    readOnly: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "click", selector: "#ok" },
    { op: "press", key: "Enter" },
    { op: "demo_chat", site_url: "https://example.invalid/" },
    { op: "email_send", demo: "demo" },
    { op: "api", method: "POST", url: "https://example.invalid/write" },
  ]);

  assert.deepEqual(calls, []);
  assert.deepEqual(interpreter.would.map((step) => step.op), ["click", "press", "demo_chat", "email_send", "api"]);
});

test("template_test collects save rows as samples while other block tests still skip save", async () => {
  const item = { key: "https://example.com/post/1", title: "Example post", url: "https://example.com/post/1" };
  const steps = [{ op: "for_each", list: "items", as: "item", steps: [{ op: "save", item: "item" }] }];
  const run = async (params) => {
    const interpreter = new Interpreter({
      job: { program: { steps: [] }, params, state: { items: [item] } },
      api: {},
      dry: true,
      readOnly: true,
      blockTest: true,
      log: () => {},
    });
    await interpreter.run(steps);
    return interpreter;
  };

  const templateTest = await run({ step_run_test_mode: true });
  assert.deepEqual(templateTest.saved, [{ key: item.key, data: item }]);
  assert.deepEqual(templateTest.would, []);

  const ordinaryBlockTest = await run({});
  assert.deepEqual(ordinaryBlockTest.saved, []);
  assert.deepEqual(ordinaryBlockTest.would.map((step) => step.op), ["save"]);
});
