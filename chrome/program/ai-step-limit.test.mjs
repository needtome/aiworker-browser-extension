import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function programRun(api) {
  const program = { steps: [
    { op: "ai", into: "generated", instruction: "Write a title and summary.", input: ["item"] },
    { op: "set", var: "news.summary_en", value: "{{generated}}" },
    { op: "save", item: "news" },
  ] };
  return new Interpreter({ program, driver: {}, api, human: new Pacing({ fast: true }),
    job: { params: {}, state: { item: { title: "A story" }, news: { summary: "Russian summary" } }, limits: { actions: 20 } } });
}


test("the AI call limit keeps the empty answer: a program guards its own save", async () => {
  const interpreter = programRun({ ai: async () => ({ text: "", error: "limit reached", limit: true }) });
  interpreter.program.steps.splice(1);
  await interpreter.run(interpreter.program.steps);
  assert.equal(interpreter.vars.generated, "");
});
