import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

async function clickSubmit(webhookTemplateSubmit, { nestedLoop = false } = {}) {
  const clicks = [], permits = [], logs = [];
  const driver = {
    url: async () => "https://www.drupal.org/project/example/releases/1.0.7",
    waitFor: async (selector) => selector,
    read: async () => "",
    isFormControl: async () => true,
    submitsForm: async () => true,
    click: async (selector) => { clicks.push(selector); },
    waitForLoad: async () => {},
  };
  const interpreter = new Interpreter({ driver, human: new Pacing({ fast: true }),
    job: { type: "run", kind: "web", webhook_template_submit: webhookTemplateSubmit, events: [{ key: "evt:16011" }], targets: ["release"], domains: ["drupal.org"], params: { mode: webhookTemplateSubmit ? "send" : "fill_only" }, limits: {} },
    // This is the runtime shape of a mapped webhook template: WebhookTaskInputs substitutes
    // the event's inputs and Program::expand replaces `use` with stamped template steps.
    // In particular, there is no synthetic `for_each events` around these steps.
    program: { steps: [{ op: "click", selector: "#edit-submit", submit: true,
      _template: { slug: "drupal_org_release", version_id: 163, step_path: "steps[7]" } }] },
    api: { permit: async (...args) => { permits.push(args); return { ok: true, key: "evt:16011", action_id: "action-1" }; } },
    log: (message) => logs.push(message.m),
  });
  const steps = nestedLoop
    ? [{ op: "for_each", list: "targets", as: "item", steps: interpreter.program.steps }]
    : interpreter.program.steps;
  await interpreter.run(steps);
  return { clicks, permits, logs, interpreter };
}

test("an expanded owner-approved webhook template clicks submit without an events loop", async () => {
  const { clicks, permits, logs, interpreter } = await clickSubmit(true);
  assert.deepEqual(clicks, ["#edit-submit"], logs);
  assert.equal(permits.length, 1);
  assert.deepEqual(permits[0], ["", "a:1", "click"]);
  assert.equal(interpreter.submitted, true);
});

test("an expanded webhook template keeps its send grant inside its own loop", async () => {
  const { clicks, permits, logs, interpreter } = await clickSubmit(true, { nestedLoop: true });
  assert.deepEqual(clicks, ["#edit-submit"], logs);
  assert.equal(permits.length, 1);
  assert.deepEqual(permits[0], ["", "a:1", "click"]);
  assert.equal(interpreter.submitted, true);
});

test("a webhook template without the core submit grant remains fill-only", async () => {
  const { clicks, permits, logs, interpreter } = await clickSubmit(false);
  assert.deepEqual(clicks, []);
  assert.deepEqual(permits, []);
  assert.ok(logs.some((message) => message.includes("отправка остановлена:") && message.includes("владелец не разрешил отправку webhook-шаблона") && message.includes("fill_only")));
  assert.equal(interpreter.submitted, false);
});
