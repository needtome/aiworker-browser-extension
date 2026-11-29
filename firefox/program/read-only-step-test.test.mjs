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

test("Stripe email_send forwards only its event, recipient, and step path to the server action", async () => {
  let sent = null;
  const interpreter = new Interpreter({
    job: { program: { steps: [] }, domains: [], targets: [], params: {} },
    api: { demoEmail: async (payload) => { sent = payload; return { status: "sent", sent: 1 }; } },
    dry: true,
    log: () => {},
  });
  interpreter.vars.item = { id: 42, payload: { stripe_event_id: "evt_fake_001" } };

  await interpreter.run([{ op: "email_send", purpose: "stripe_payment", recipient: "buyer", event_id: "{{item.payload.stripe_event_id}}", into: "buyer_email" }]);

  assert.deepEqual(sent, {
    purpose: "stripe_payment",
    recipient: "buyer",
    event_id: "evt_fake_001",
    step_path: "step:1|row:42",
  });
  assert.equal(interpreter.vars.buyer_email.status, "sent");
});

test("template_test runs safe disclosure clicks, refuses form submits and skips delivery operations", async () => {
  const calls = [];
  const refused = [];
  const interpreter = new Interpreter({
    job: { program: { steps: [] }, domains: ["example.invalid"], targets: [], params: { step_run_test_mode: true } },
    api: {
      demoChat: async () => calls.push("demo_chat"),
      demoEmail: async () => calls.push("email_send"),
      request: async () => calls.push("api"),
    },
    driver: {
      waitFor: async () => {}, count: async () => 1, isVisible: async () => true,
      dismissOverlays: async () => 0, isFormControl: async () => false,
      submitsForm: async (selector) => selector === "button[type=submit]",
      enterSubmitsForm: async () => true,
      findByText: async () => 0,
      click: async (selector) => calls.push(`click:${selector}`),
      press: async (key) => calls.push(`press:${key}`),
      waitForLoad: async () => {}, url: async () => "https://example.invalid/video",
    },
    human: { between: async () => {}, wait: async () => {}, read: async () => {} },
    dry: true,
    readOnly: true,
    log: (message) => refused.push(message),
  });

  await interpreter.run([
    { op: "click", selector: "#ok" },
    { op: "click_text", selector: "button", text: "Show transcript" },
    { op: "click", selector: "button[type=submit]" },
    { op: "press", key: "Enter" },
    { op: "demo_chat", site_url: "https://example.invalid/" },
    { op: "email_send", demo: "demo" },
    { op: "api", method: "POST", url: "https://example.invalid/write" },
  ]);

  assert.deepEqual(calls, ["click:#ok", "click:button"]);
  assert.ok(refused.some((message) => `${message?.m || message}`.includes("отправляет форму")));
  assert.deepEqual(interpreter.would.map((step) => step.op), ["demo_chat", "email_send", "api"]);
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
