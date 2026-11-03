import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function interpreter(taskVariables = {}, accountVariables = {}) {
  return new Interpreter({
    job: {
      program: { start_url: "https://example.test/", steps: [] },
      domains: ["example.test"], targets: [], params: {},
      task_variables: taskVariables, account_variables: accountVariables,
    },
    driver: {}, api: {}, log: () => {},
  });
}

test("a run expands task variables in any step field and keeps account variables in their own namespace", async () => {
  const run = interpreter({ Email: "task@example.test" }, { Email: "account@example.test" });

  await run.run([{ op: "set", var: "filled", value: "{{task.Email}}|{{account.Email}}" }]);

  assert.equal(run.vars.filled, "task@example.test|account@example.test");
});

test("an unknown task variable fails with a Russian missing-variable error", async () => {
  const run = interpreter();
  await assert.rejects(run.run([{ op: "set", var: "filled", value: "{{task.Unknown}}" }]), /нет переменной задания Unknown/);
});

test("task variable values are redacted from runtime diagnostics", () => {
  const run = interpreter({ Email: "person@example.test" });
  assert.equal(run.redact("filled person@example.test"), "filled ***");
});
