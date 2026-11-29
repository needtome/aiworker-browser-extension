import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const projectText = "Требуется только Python для обработки данных.";

async function runPersonaReply(result) {
  const item = { key: "skip-check", title: "Проект", description: projectText, url: "https://freelance.example/p/skip-check" };
  const program = { steps: [{ op: "for_each", list: "events", as: "item", steps: [
    { op: "persona_reply", persona_id: "756", url: "{{item.url}}", text: "{{item.description}}", into: "d" },
  ] }] };
  const interpreter = new Interpreter({ driver: { pageText: async () => projectText },
    job: { domains: ["freelance.example"], events: [item], limits: { actions: 10 } }, program,
    human: new Pacing({ fast: true }), api: { personaReply: async () => result } });
  await interpreter.run(program.steps);
  return interpreter;
}

test("persona_reply requires a closed-list code and an exact project quote for skip", async (t) => {
  await t.test("contradicting skip without a structured reason becomes respond", async () => {
    const interpreter = await runPersonaReply({ decision: "skip", reason: "Проект подходит, поэтому отклик.",
      reply: "Здравствуйте! Готов взяться за задачу.", lang: "ru" });
    assert.equal(interpreter.vars.d.decision, "respond");
    assert.ok(interpreter.rows.some((row) => row.m === "пропуск без основания из списка — отклик"));
  });

  await t.test("a valid closed-list skip with an exact quote remains skip", async () => {
    const interpreter = await runPersonaReply({ decision: "skip", reason: "Обязательный Python.", skip_reason_code: "mandatory_python",
      skip_quote: "Требуется только Python", reply: "", lang: "ru" });
    assert.equal(interpreter.vars.d.decision, "skip");
  });

  await t.test("a quote absent from the project becomes respond", async () => {
    const interpreter = await runPersonaReply({ decision: "skip", reason: "Обязательный Django.", skip_reason_code: "mandatory_django",
      skip_quote: "Требуется только Django", reply: "Здравствуйте! Могу помочь с проектом.", lang: "ru" });
    assert.equal(interpreter.vars.d.decision, "respond");
  });
});

test("persona_reply preserves an off-policy suitability skip without structured grounds", async () => {
  const interpreter = await runPersonaReply({ decision: "skip", skip_policy: "off", reason: "Недостаточно опыта.", reply: "", lang: "ru" });
  assert.equal(interpreter.vars.d.decision, "skip");
});

test("persona_reply records author dry runs as skipped without generating a draft", async () => {
  let calls = 0;
  const item = { key: "author-dry-run", title: "Проект", description: projectText, url: "https://freelance.example/p/dry-run" };
  const program = { steps: [{ op: "for_each", list: "events", as: "item", steps: [
    { op: "persona_reply", persona_id: "756", url: "{{item.url}}", text: "{{item.description}}", into: "d" },
  ] }] };
  const interpreter = new Interpreter({ driver: { pageText: async () => projectText },
    job: { domains: ["freelance.example"], events: [item], limits: { actions: 10 } }, program,
    human: new Pacing({ fast: true }), api: { personaReply: async () => {
      calls++;
      return { ok: true, status: "skipped", outcome: "author_dry_run", reason: "persona_reply пропущен при составлении сценария." };
    } } });

  await interpreter.run(program.steps);

  assert.equal(calls, 1);
  assert.deepEqual(interpreter.vars.d, { status: "skipped", dry: true, outcome: "author_dry_run", reason: "persona_reply пропущен при составлении сценария." });
  assert.ok(interpreter.rows.some((row) => row.m === "persona_reply пропущен при составлении сценария."));
});

test("a Freelancer skip by the three classifier answers is final: no second question, no draft", async () => {
  let calls = 0;
  const item = { key: "jev-skip", title: "Проект", description: projectText, url: "https://www.freelancer.com/projects/php/jev-skip" };
  const program = { steps: [{ op: "for_each", list: "events", as: "item", steps: [
    { op: "persona_reply", persona_id: "756", url: "{{item.url}}", text: "{{item.description}}", jev_offer: { questions: {} }, into: "d" },
  ] }] };
  const interpreter = new Interpreter({ driver: { pageText: async () => projectText },
    job: { domains: ["www.freelancer.com"], events: [item], limits: { actions: 10 } }, program, human: new Pacing({ fast: true }),
    api: { personaReply: async () => { calls++; return { decision: "skip", reason: "лендинг — нет (0.1)", reply: "", lang: "", status: "skipped" }; } } });
  await interpreter.run(program.steps);
  assert.equal(interpreter.vars.d.decision, "skip");
  assert.equal(interpreter.vars.d.action, "skip");
  assert.equal(calls, 1);
});
