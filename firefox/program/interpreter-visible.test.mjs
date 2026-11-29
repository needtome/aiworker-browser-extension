import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("a missing wait inside try preserves the current page for the catch branch", async () => {
  let reloads = 0;
  const driver = {
    waitFor: async () => { throw new Error("timeout waiting for selector #loaded"); },
    reload: async () => { reloads += 1; },
  };
  driver.scroll = async () => {};
  const program = { steps: [{ op: "try", steps: [{ op: "scroll", times: 1 }, { op: "wait", selector: "#loaded", timeout: 0.001 }],
    catch: [{ op: "set", var: "probe_caught", value: "yes" }] }] };
  const interpreter = new Interpreter({ driver, program, job: { params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });

  await interpreter.run(program.steps);

  assert.equal(reloads, 0);
  assert.equal(interpreter.vars.probe_caught, "yes");
});

test("a missing wait inside try on a page nobody moved still gets its one reload (slow listing render, card 392)", async () => {
  let reloads = 0, tries = 0;
  const driver = {
    waitFor: async () => { tries += 1; if (reloads === 0) throw new Error("timeout waiting for selector app-search-results-projects"); },
    reload: async () => { reloads += 1; },
  };
  const program = { steps: [{ op: "try", steps: [{ op: "wait", selector: "app-search-results-projects", timeout: 0.001 }], catch: [] }] };
  const interpreter = new Interpreter({ driver, program, job: { params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
  await interpreter.run(program.steps);
  assert.equal(reloads, 1);
});
