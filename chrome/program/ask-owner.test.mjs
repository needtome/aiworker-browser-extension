import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function interpreter(program, resume = null) {
  return new Interpreter({
    driver: {}, program,
    job: { params: {}, state: {}, limits: { actions: 10 }, ...(resume ? { resume } : {}) },
    api: {}, human: new Pacing({ fast: true }),
  });
}

test("ask_owner persists a question and resumes the same step with its reply in into", async () => {
  const program = { steps: [{ op: "ask_owner", question: "Which version?", options: ["Short", "Full"], into: "draft.style" }] };
  const first = interpreter(program);
  let question;
  await assert.rejects(first.run(program.steps), (error) => {
    question = error;
    assert.equal(error.code, "OWNER_QUESTION");
    assert.equal(error.question, "Which version?");
    assert.deepEqual(error.options, ["Short", "Full"]);
    assert.equal(error.into, "draft.style");
    return true;
  });

  const resumed = interpreter(program, {
    path: question.path,
    state: question.state,
    question_answer: { step_path: question.step_path, into: "stored.reply", value: "Full" },
  });
  await resumed.run(program.steps);
  assert.equal(resumed.vars.stored.reply, "Full");
});

test("await_user defaults its resumed reply to owner_answer", async () => {
  const program = { steps: [{ op: "await_user", message: "Finish the page check" }] };
  const first = interpreter(program);
  let question;
  await assert.rejects(first.run(program.steps), (error) => { question = error; return error.code === "OWNER_QUESTION"; });
  const resumed = interpreter(program, { path: question.path, state: question.state,
    question_answer: { step_path: question.step_path, value: true } });
  await resumed.run(program.steps);
  assert.equal(resumed.vars.owner_answer, true);
});
