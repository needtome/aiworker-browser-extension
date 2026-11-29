import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("dialog_inbound emits one marker per source and message id", async () => {
  const program = { steps: [] };
  const at = new Date().toISOString();
  const messages = [
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-1", at, text: "Hello" },
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-1", at, text: "duplicate" },
    { source: "freelancehunt", platform: "Freelancehunt", message_id: "m-2", at, text: "Again" },
  ];
  const interpreter = new Interpreter({ job: { program, params: {}, targets: [], state: { messages } }, program, api: {}, log: () => {} });
  await interpreter.run([{ op: "dialog_inbound", messages: "messages", where: "server" }]);
  assert.equal(interpreter.saved.length, 2);
  assert.deepEqual(interpreter.saved.map((item) => item.data._dialog_inbound.message_id), ["m-1", "m-2"]);
});

test("dialog_inbound starts with 72 hours, advances a per-thread cursor, and imports only later messages", async () => {
  const program = { steps: [] };
  const thread = "https://freelancehunt.com/mailbox/read/thread/9168313";
  const recent = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  const older = new Date(Date.now() - 96 * 60 * 60 * 1000).toISOString();
  const firstMessages = [
    { message_id: "old", source: "freelancehunt", author: "client", at: older, text: "too old" },
    { message_id: "m-1", source: "freelancehunt", author: "client", at: recent, text: "first" },
    { message_id: "m-2", source: "freelancehunt", author: "client", at: new Date().toISOString(), text: "latest" },
    { message_id: "own", source: "freelancehunt", author_id: "owner-1", at: new Date(Date.now() + 500).toISOString(), text: "owner reply" },
  ];
  const first = new Interpreter({ job: { program, params: {}, targets: [], state: { messages: firstMessages } }, program, api: {}, log: () => {} });
  await first.run([{ op: "dialog_inbound", messages: "messages", conversation: thread, conversation_url: thread, source: "freelancehunt", platform: "Freelancehunt", exclude_author: "owner-1" }]);
  assert.deepEqual(first.saved.map((item) => item.data._dialog_inbound.message_id), ["m-1", "m-2"]);
  assert.equal(first.vars.freelancehunt_dialog_cursors[thread].message_id, "m-2");
  assert.equal(first.saved[0].data._dialog_inbound.conversation_id, "9168313");

  const state = { freelancehunt_dialog_cursors: first.vars.freelancehunt_dialog_cursors, messages: firstMessages };
  const second = new Interpreter({ job: { program, params: {}, targets: [], state }, program, api: {}, log: () => {} });
  await second.run([{ op: "dialog_inbound", messages: "messages", conversation: thread, conversation_url: thread, source: "freelancehunt", platform: "Freelancehunt", exclude_author: "owner-1" }]);
  assert.deepEqual(second.saved, [], "a second run with the same history does not import the messages again");

  const third = new Interpreter({ job: { program, params: {}, targets: [], state: {
    freelancehunt_dialog_cursors: second.vars.freelancehunt_dialog_cursors,
    messages: [...firstMessages, { message_id: "m-3", source: "freelancehunt", author: "client", at: new Date(Date.now() + 1000).toISOString(), text: "new after cursor" }],
  } }, program, api: {}, log: () => {} });
  await third.run([{ op: "dialog_inbound", messages: "messages", conversation: thread, conversation_url: thread, source: "freelancehunt", platform: "Freelancehunt", exclude_author: "owner-1" }]);
  assert.deepEqual(third.saved.map((item) => item.data._dialog_inbound.message_id), ["m-3"]);
  assert.equal(third.vars.freelancehunt_dialog_cursors[thread].message_id, "m-3");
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
