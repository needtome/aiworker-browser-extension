import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function makeInterpreter({ state = {}, steps = [], api = {} } = {}) {
  return new Interpreter({
    job: { program: { steps }, domains: [], targets: [], params: {}, state, limits: { steps: 100 } },
    driver: {}, api, log: () => {},
  });
}

test("router evaluates all route filters before running matching branches and runs each match", async () => {
  const run = makeInterpreter({ state: { priority: "urgent" }, steps: [{ op: "router", into: "routes", steps: [
    { op: "if", route_name: "first", cond: { var: "priority", eq: "urgent" }, then: [{ op: "set", var: "priority", value: "changed" }] },
    { op: "if", route_name: "second", cond: { var: "priority", eq: "urgent" }, then: [{ op: "set", var: "second_branch", value: true }] },
    { op: "if", route_name: "no_match", cond: { var: "priority", eq: "normal" }, then: [{ op: "set", var: "bad_branch", value: true }] },
  ] }] });

  await run.run(run.program.steps);

  assert.deepEqual(run.vars.routes, ["first", "second"]);
  assert.equal(run.vars.priority, "changed");
  assert.equal(run.vars.second_branch, "true");
  assert.equal(run.vars.bad_branch, undefined);
});

test("task data store reads, lists, replaces, deletes, and persists JSON values between runs", async () => {
  const first = makeInterpreter({ state: {}, steps: [] });
  first.vars.item = { id: "lead-1", fields: { email: "lead@example.test" } };
  await first.run([
    { op: "data_store", action: "set", key: "{{item.id}}", value: "{{item|json}}", into: "written" },
    { op: "data_store", action: "list", into: "rows" },
  ]);
  assert.deepEqual(first.vars.written, first.vars.item);
  assert.deepEqual(first.vars.rows, [{ key: "lead-1", value: first.vars.item }]);
  assert.deepEqual(first.kept.__task_data_store, { "lead-1": first.vars.item });

  const second = makeInterpreter({ state: first.kept, steps: [] });
  await second.run([
    { op: "data_store", action: "get", key: "lead-1", into: "read_back" },
    { op: "data_store", action: "delete", key: "lead-1", into: "deleted" },
    { op: "data_store", action: "get", key: "lead-1", into: "missing" },
  ]);
  assert.deepEqual(second.vars.read_back, first.vars.item);
  assert.equal(second.vars.deleted, true);
  assert.equal(second.vars.missing, null);
  assert.deepEqual(second.kept.__task_data_store, {});
});

test("task data store rejects prototype keys and clears the task-local store", async () => {
  const run = makeInterpreter({ state: {}, steps: [] });
  await assert.rejects(run.run([{ op: "data_store", action: "set", key: "__proto__", value: "1" }]), /недопустимый ключ/);

  const clearable = makeInterpreter({ state: { __task_data_store: { a: 1 } }, steps: [] });
  await clearable.run([{ op: "data_store", action: "clear", into: "cleared" }, { op: "data_store", action: "list", into: "rows" }]);
  assert.equal(clearable.vars.cleared, true);
  assert.deepEqual(clearable.vars.rows, []);
  assert.deepEqual(clearable.kept.__task_data_store, {});
});

test("implicit AI input excludes the internal task data store", async () => {
  let sent;
  const run = makeInterpreter({ state: { __task_data_store: { private: "value" }, public_value: "ok" }, steps: [], api: {
    ai: async (request) => { sent = request.data; return { text: "done" }; },
  } });

  await run.run([{ op: "ai", instruction: "summarize", into: "answer" }]);

  assert.equal(sent.public_value, "ok");
  assert.equal(Object.hasOwn(sent, "__task_data_store"), false);
});
