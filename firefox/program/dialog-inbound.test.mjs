import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("dialog_inbound emits one marker per source and message id", async () => {
  const program = { steps: [] };
  const messages = [
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-1", text: "Hello" },
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-1", text: "duplicate" },
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-2", text: "Again" },
  ];
  const interpreter = new Interpreter({ job: { program, params: {}, targets: [], state: { messages } }, program, api: {}, log: () => {} });
  await interpreter.run([{ op: "dialog_inbound", messages: "messages", where: "server" }]);
  assert.equal(interpreter.saved.length, 2);
  assert.deepEqual(interpreter.saved.map((item) => item.data._dialog_inbound.message_id), ["m-1", "m-2"]);
});

test("dialog_unread_check queues only when the unread selector matches", async () => {
  const program = { steps: [] };
  const driver = { count: async () => 1 };
  const interpreter = new Interpreter({ driver, job: { id: 60, program, params: {}, targets: [], state: {} }, program, api: {}, log: () => {} });
  await interpreter.run([{ op: "dialog_unread_check", selector: ".unread", where: "client_browser" }]);
  assert.equal(interpreter.vars.unread_messages, true);
  assert.equal(interpreter.saved.length, 1);
  assert.equal(interpreter.saved[0].data._fh_unread_check, true);
  driver.count = async () => 0;
  const clear = new Interpreter({ driver, job: { id: 60, program, params: {}, targets: [], state: {} }, program, api: {}, log: () => {} });
  await clear.run([{ op: "dialog_unread_check", selector: ".unread", where: "client_browser" }]);
  assert.equal(clear.vars.unread_messages, false);
  assert.equal(clear.saved.length, 0);
});
