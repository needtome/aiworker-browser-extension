import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function makeInterpreter({ answer, dry = false, blockTest = false, optional = false, args = { title: "{{params.title}}" }, journal = null }) {
  const calls = [];
  const program = { steps: [{ op: "site_write", site: 7, ability: "news/update", args, into: "write_result", optional, submit: true, _ai_path: "1" }] };
  const interpreter = new Interpreter({
    driver: { url: async () => "" }, program,
    job: { task_id: 8, run_id: 51, params: { title: "Prepared" }, limits: { actions: 10 } },
    api: { siteRead: async (request) => { calls.push(request); return answer; } },
    human: new Pacing({ fast: true }), dry, blockTest, journal,
  });
  return { interpreter, calls, program };
}

test("site_write resolves args, stores the result, logs the step, and consumes an action", async () => {
  const { interpreter, calls, program } = makeInterpreter({ answer: { ok: true, status: "ok", result: { id: 42, title: "Updated" }, permit_key: "site_write:51:1:success" } });

  await interpreter.run(program.steps);

  assert.deepEqual(calls, [{ write: true, site: 7, ability: "news/update", args: { title: "Prepared" }, step_path: "1" }]);
  assert.deepEqual(interpreter.vars.write_result, { id: 42, title: "Updated" });
  assert.equal(interpreter.actions, 1);
  assert.equal(interpreter.submitted, true);
  assert.equal(interpreter.failureError, null);
  assert.match(interpreter.rows.at(-1).m, /запись «news\/update» на подключённый сайт выполнена/);
});

test("a site confirmation request becomes pending in into and is not reported as success", async () => {
  const { interpreter, calls, program } = makeInterpreter({ answer: { ok: false, status: "pending_confirmation", pending: true, permit_key: "site_write:51:1:pending" } });

  await interpreter.run(program.steps);

  assert.equal(calls.length, 1);
  assert.equal(interpreter.vars.write_result.status, "pending_confirmation");
  assert.equal(interpreter.vars.write_result.ok, false);
  assert.equal(interpreter.submitted, false);
  assert.equal(interpreter.warnings[0].kind, "site_write");
  assert.match(interpreter.warnings[0].text, /ожидает подтверждения/);
  // the site owner may still confirm it: never a definite «not sent» that would release it for a resend
  assert.equal(interpreter.submits.get("site_write:51:1:pending").state, "uncertain");
  assert.equal(interpreter.verificationBlocked, true);
});

test("a site HTTP 409 is a clear warning and does not fail an earlier publication", async () => {
  const { interpreter, calls, program } = makeInterpreter({ answer: { ok: false, code: "site_conflict", error: "untrusted remote text", permit_key: "site_write:51:1:conflict" } });

  await interpreter.run(program.steps);

  assert.equal(calls.length, 1);
  assert.equal(interpreter.failureError, null);
  assert.equal(interpreter.vars.write_result.status, "failed");
  assert.equal(interpreter.vars.write_result.code, "site_conflict");
  assert.doesNotMatch(JSON.stringify(interpreter.vars.write_result), /untrusted remote text/);
  assert.equal(interpreter.submitted, false);
  assert.equal(interpreter.warnings[0].kind, "site_write");
  assert.equal(interpreter.submits.get("site_write:51:1:conflict").state, "uncertain");
});

test("a loop journals an uncertain conflict and then a successful site write under their core permit keys", async () => {
  const answers = [
    { ok: false, code: "site_conflict", permit_key: "site_write:51:1.2:first" },
    { ok: true, status: "ok", result: { id: 22 }, permit_key: "site_write:51:1.2:second" },
  ];
  const calls = [], journalEntries = [];
  const program = { steps: [{ op: "for_each", list: "items", as: "item", steps: [
    { op: "decide", judge: false },
    { op: "site_write", site: 7, ability: "news/update", args: { id: "{{item.id}}" }, into: "write_result", submit: true, _ai_path: "1.2" },
  ] }] };
  const interpreter = new Interpreter({
    driver: { url: async () => "" }, program,
    job: { task_id: 8, run_id: 51, params: {}, limits: { actions: 10 } },
    api: {
      decide: async () => ({ action: "send", allow_submit: true, score: 100 }),
      siteRead: async (request) => { calls.push(request); return answers.shift(); },
    },
    human: new Pacing({ fast: true }),
    journal: { intent: async () => {}, done: async () => {}, sent: async (entry) => journalEntries.push(entry) },
  });
  interpreter.vars.items = [{ id: 11, key: "item-11" }, { id: 22, key: "item-22" }];

  await interpreter.run(program.steps);

  assert.deepEqual(calls.map((call) => call.args), [{ id: 11 }, { id: 22 }]);
  assert.deepEqual(journalEntries.map(({ key, outcome }) => ({ key, outcome })), [
    { key: "site_write:51:1.2:first", outcome: "uncertain" },
    { key: "site_write:51:1.2:second", outcome: "sent" },
  ]);
  assert.equal(interpreter.submits.size, 0);
});

test("a rejected site write reports not_sent under the core permit key so its reservation can be released", async () => {
  const permitKey = "site_write:51:1:rejected";
  const journalEntries = [];
  const journal = { intent: async () => {}, done: async () => {}, sent: async (entry) => journalEntries.push(entry) };
  const { interpreter, program } = makeInterpreter({ answer: { ok: false, code: "invalid_arguments", permit_key: permitKey }, journal });

  await assert.rejects(interpreter.run(program.steps));
  await interpreter.settle();

  assert.deepEqual(journalEntries.map(({ key, outcome }) => ({ key, outcome })), [{ key: permitKey, outcome: "not_sent" }]);
  assert.equal(interpreter.submits.size, 0);
});

test("site_write never calls the connected site in dry runs or block tests", async () => {
  for (const mode of [{ dry: true }, { blockTest: true }]) {
    const { interpreter, calls, program } = makeInterpreter({ answer: { ok: true, result: {} }, ...mode });
    await interpreter.run(program.steps);
    assert.equal(calls.length, 0);
    assert.equal(interpreter.failureError, null);
  }
});

test("an optional site_write records a bounded failure state and continues", async () => {
  const { interpreter, calls, program } = makeInterpreter({ optional: true, answer: { ok: false, code: "invalid_arguments", error: "private remote details", permit_key: "site_write:51:1:optional" } });

  await interpreter.run(program.steps);

  assert.equal(calls.length, 1);
  assert.equal(interpreter.failureError, null);
  assert.equal(interpreter.vars.write_result.status, "failed");
  assert.equal(interpreter.vars.write_result.code, "invalid_arguments");
  assert.doesNotMatch(JSON.stringify(interpreter.vars.write_result), /private remote details/);
  assert.equal(interpreter.warnings[0].kind, "site_write");
});

test("a whole-value placeholder keeps the number type the site's schema requires", async () => {
  const { interpreter, calls, program } = makeInterpreter({ answer: { ok: true, status: "ok", result: {}, permit_key: "site_write:51:1:typed" }, args: { after_id: "{{params.after}}", through_id: "{{params.through}}", note: "до {{params.through}}" } });
  interpreter.vars.params = { ...(interpreter.vars.params || {}), after: 428562, through: 428719 };
  await interpreter.run(program.steps);
  assert.deepEqual(calls[0].args, { after_id: 428562, through_id: 428719, note: "до 428719" });
});
