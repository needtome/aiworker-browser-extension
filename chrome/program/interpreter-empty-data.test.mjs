import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function makeInterpreter(steps) {
  const driver = {
    url: async () => "https://example.com/",
    extractList: async () => [],
    outerHtml: async () => "<main></main>",
  };
  const program = { start_url: "https://example.com/", steps };
  return new Interpreter({ driver, program, job: { domains: ["example.com"], params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
}

test("an empty list inside try stays an empty-source observation even when min_items is set", async () => {
  const interpreter = makeInterpreter([{ op: "try", steps: [
    { op: "extract_list", item: ".post", fields: { title: "h2" }, min_items: 1, into: "posts" },
  ], catch: [{ op: "set", var: "caught", value: true }] }]);

  await interpreter.run(interpreter.program.steps);

  assert.deepEqual(interpreter.vars.posts, []);
  assert.equal(interpreter.vars.caught, undefined, "the empty list is not a step failure to catch");
  assert.equal(interpreter.sourcesReport()[0].status, "empty", "the source remains visible as an observation");
  assert.match(interpreter.extractIssues[0], /пустой результат оставлен как наблюдение/);
});

test("an explicitly optional empty list with min_items remains an observation outside try", async () => {
  const interpreter = makeInterpreter([
    { op: "extract_list", item: ".post", fields: { title: "h2" }, min_items: 1, optional: true, into: "posts" },
  ]);

  await interpreter.run(interpreter.program.steps);

  assert.deepEqual(interpreter.vars.posts, []);
  assert.equal(interpreter.sourcesReport()[0].status, "empty");
  assert.match(interpreter.extractIssues[0], /карточек не найдено — пустой результат оставлен как наблюдение/);
});
