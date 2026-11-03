import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function interpreter(api, extra = {}) {
  return new Interpreter({ job: { program: { steps: [] }, params: { profile: "WordPress" }, targets: [], state: { item: { text: "Senior PHP developer for a WordPress project" } } },
    program: { steps: [] }, api, log: () => {}, ...extra });
}

test("classify sends rendered yes/no inputs to the core and stores its probability", async () => {
  const calls = [];
  const it = interpreter({ classify: async (payload) => { calls.push(payload); return { p: 0.94, label: "yes", choice: null, probabilities: {} }; } });
  await it.run([{ op: "classify", text: "{{item.text}}", question: "Does this fit {{params.profile}}?", type: "yes_no", into: "fit.classification" }]);
  assert.deepEqual(calls, [{ text: "Senior PHP developer for a WordPress project", question: "Does this fit WordPress?", type: "yes_no", key_source: "auto", step_path: "step:1" }]);
  assert.deepEqual(it.vars.fit.classification, { p: 0.94, label: "yes", choice: null, probabilities: {} });
});

test("classify sends a bounded choice list and stores the selected label and probabilities", async () => {
  let payload;
  const it = interpreter({ classify: async (body) => { payload = body; return { p: 0.83, label: "jobs", choice: "jobs", probabilities: { jobs: 0.83, courses: 0.17 } }; } });
  await it.run([{ op: "classify", text: "{{item.text}}", question: "Which category?", type: "choice", choices: ["jobs", "courses"], into: "category" }]);
  assert.deepEqual(payload.choices, ["jobs", "courses"]);
  assert.equal(payload.key_source, "auto");
  assert.deepEqual(it.vars.category, { p: 0.83, label: "jobs", choice: "jobs", probabilities: { jobs: 0.83, courses: 0.17 } });
});

test("optional classify stores errors, required classify throws, and read-only tests skip the service", async () => {
  const it = interpreter({ classify: async () => { throw new Error("timeout"); } });
  await it.run([{ op: "classify", text: "x", question: "q", type: "yes_no" }]);
  assert.deepEqual(it.vars.classify, { error: "timeout" });

  const required = interpreter({ classify: async () => ({ error: "not_configured" }) });
  await assert.rejects(required.run([{ op: "classify", text: "x", question: "q", type: "yes_no", required: true }]), /Быстрая классификация Jev/);

  let calls = 0;
  const readonly = interpreter({ classify: async () => { calls++; return { p: 1, label: "yes" }; } }, { readOnly: true });
  await readonly.run([{ op: "classify", text: "x", question: "q", type: "yes_no" }]);
  assert.equal(calls, 0);
  assert.deepEqual(readonly.would.map((step) => step.op), ["classify"]);
});
