import test from "node:test";
import assert from "node:assert/strict";
import { fitChars, Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("fitChars keeps short text and cuts long text at a word boundary within the limit", () => {
  assert.equal(fitChars("Короткий заголовок", 70), "Короткий заголовок");
  const long = "Google DeepMind представила AlphaGenome 2: новая модель показывает, как ДНК влияет на гены в клетках человека";
  const cut = fitChars(long, 70);
  assert.ok(cut.length <= 70, `${cut.length}`);
  assert.ok(cut.endsWith("…"));
  assert.ok(long.startsWith(cut.slice(0, -1).trim()));
  assert.ok(!/\sпоказывае…$/.test(cut));
});

test("an AI draft on a Freelancer project gets the platform's 1500-character cap", async () => {
  const long = "A".repeat(1600), calls = [];
  const program = { steps: [{ op: "ai", into: "proposal", instruction: "Write a bid", input: ["item"] }] };
  const interpreter = new Interpreter({
    driver: { url: async () => "https://www.freelancer.com/projects/123/example/" },
    program, job: { params: {}, limits: { actions: 10 } }, human: new Pacing({ fast: true }),
    api: { ai: async (request) => { calls.push(request); return { text: calls.length === 1 ? long : "A shorter proposal." }; } },
  });
  interpreter.vars.item = { url: "https://www.freelancer.com/projects/123/example/" };
  await interpreter.run(program.steps);

  assert.equal(calls.length, 2);
  assert.match(calls[1].instruction, /1500/);
  assert.equal(interpreter.vars.proposal, "A shorter proposal.");
});

test("an AI rewrite that remains over its platform cap fails instead of truncating", async () => {
  const program = { steps: [{ op: "ai", into: "post", max_chars: 500, instruction: "Write a Threads post", input: ["item"] }] };
  let calls = 0;
  const interpreter = new Interpreter({ driver: { url: async () => "https://www.threads.com/" }, program,
    job: { params: {}, limits: { actions: 10 } }, human: new Pacing({ fast: true }),
    api: { ai: async () => ({ text: "x".repeat(++calls === 1 ? 501 : 501) }) } });
  await assert.rejects(() => interpreter.run(program.steps), /после одной попытки ИИ текст всё ещё длиннее 500/);
  assert.equal(calls, 2);
});
