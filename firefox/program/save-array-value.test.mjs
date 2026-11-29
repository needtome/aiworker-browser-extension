import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("save accepts an array stored in the variable named by save.item", async () => {
  const items = [{ key: "first", title: "First item" }, { key: "second", title: "Second item" }];
  const interpreter = new Interpreter({
    driver: {},
    program: { steps: [] },
    job: { params: {}, limits: { actions: 10 } },
    log: () => {},
  });
  interpreter.vars.items = items;

  await interpreter.run([{ op: "save", item: "items" }]);

  assert.deepEqual(interpreter.saved.map(({ key, data }) => [key, data.title]), [
    ["first", "First item"],
    ["second", "Second item"],
  ]);
});
