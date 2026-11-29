import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function make({ pageState = "ok", awaitUser } = {}) {
  let reads = 0;
  const driver = {
    async url() { return "https://boards.example/register"; },
    async pageState() { reads++; return Array.isArray(pageState) ? pageState[Math.min(reads - 1, pageState.length - 1)] : pageState; },
  };
  const interpreter = new Interpreter({ job: { task_id: 200, run_id: 2, program: { steps: [] }, params: {}, domains: ["boards.example"], limits: { actions: 50 } }, driver,
    api: { awaitUser }, log: () => {} });
  return { interpreter, driver };
}

test("await_user sends validated prompt data to the extension and saves the human answer", async () => {
  let request;
  const { interpreter } = make({ awaitUser: async (details) => { request = details; return { action: "done", value: "email@example.test" }; } });
  await interpreter.run([{ op: "await_user", where: "client_browser", message: "Введите почту", highlight: "input[name=email]", expect: "text", options: [], timeout: 15, into: "owner_answer" }]);
  assert.equal(request.message, "Введите почту");
  assert.equal(request.highlight, "input[name=email]");
  assert.equal(request.expect, "text");
  assert.equal(interpreter.vars.owner_answer, "email@example.test");
});

test("await_user preserves the owner's optional sidebar message in the task run context", async () => {
  const ownerTurn = { state: "message", text: "Вошёл в кабинет", at: "2026-11-21T12:30:00.000Z", tab_id: 42 };
  const { interpreter } = make({ awaitUser: async () => ({ action: "done", value: true, owner_turn: ownerTurn }) });
  await interpreter.run([{ op: "await_user", message: "Войдите", where: "client_browser" }]);
  assert.deepEqual(interpreter.vars.owner_turn, ownerTurn);
});

test("verification values stay out of traces, logs, and executor handoff state", () => {
  const { interpreter } = make();
  const code = "SYNTHETIC-4821";
  interpreter.protectEmailValue(code);
  interpreter.vars.email_result = { status: "matched", kind: "code", value: code };
  interpreter.vars.copied_code = `copied ${code}`;
  interpreter.kept = { saved_code: code, nested: { confirmation: `https://boards.example/activate/${code}` } };
  assert.deepEqual(interpreter.redact({ prompt: `Enter ${code}` }), { prompt: "Enter [email-value]" });
  interpreter.trace = [];
  interpreter.traceStep({ op: "await_email", into: "email_result", _p: "steps[2]" }, 1);
  assert.equal(JSON.stringify(interpreter.trace).includes(code), false);
  const handoff = interpreter.handoverState({ where: "server", op: "page_state", path: [] });
  assert.equal(JSON.stringify(handoff).includes(code), false);
  assert.equal(JSON.stringify(handoff).includes("[email-value]"), true);
  assert.equal(interpreter.vars.email_result.value, code, "the live browser run can still use the value");
});

test("await_user timeout follows its on_fail stop reason", async () => {
  const { interpreter } = make({ awaitUser: async () => ({ status: "timeout" }) });
  await assert.rejects(interpreter.run([{ op: "await_user", where: "client_browser", message: "Продолжите", on_fail: { mode: "stop", reason: "не удалось" } }]), /не удалось/);
});

test("page_state waits for a person on login/challenge and checks the page again", async () => {
  const prompts = [];
  const { interpreter } = make({ pageState: ["challenge", "ok"], awaitUser: async (details) => { prompts.push(details); return { action: "done" }; } });
  await interpreter.run([{ op: "page_state", into: "state" }]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /CAPTCHA/);
  assert.equal(interpreter.vars.state, "ok");
});

test("clicking a consent control waits for the person and never clicks it", async () => {
  let clicked = 0, prompt;
  const { interpreter, driver } = make({ awaitUser: async (details) => { prompt = details; return { action: "done" }; } });
  Object.assign(driver, { count: async () => 1, isVisible: async () => true, waitFor: async () => true,
    read: async () => "Accept the Terms and Conditions", isFormControl: async () => false, click: async () => { clicked++; } });
  await interpreter.run([{ op: "click", selector: "#accept-terms" }]);
  assert.equal(clicked, 0);
  assert.equal(prompt.highlight, "#accept-terms");
  assert.match(prompt.message, /Проверьте действие.*сами/);
});

test("checkbox consent detection includes its associated label", async () => {
  let clicked = 0, prompt;
  const { interpreter, driver } = make({ awaitUser: async (details) => { prompt = details; return { action: "done" }; } });
  Object.assign(driver, { count: async () => 1, isVisible: async () => true, waitFor: async () => true,
    read: async (_selector, { attr }) => attr === "label" ? "I agree to the terms" : "", isChecked: async () => false, click: async () => { clicked++; } });
  await interpreter.run([{ op: "check", selector: "#terms" }]);
  assert.equal(clicked, 0);
  assert.match(prompt.message, /terms/i);
});

test("set_value pauses before writing a sensitive field", async () => {
  let writes = 0, prompt;
  const { interpreter, driver } = make({ awaitUser: async (details) => { prompt = details; return { action: "done" }; } });
  Object.assign(driver, { count: async () => 1, isVisible: async () => true, waitFor: async () => true,
    isSensitiveField: async () => true, setValue: async () => { writes++; } });
  await interpreter.run([{ op: "set_value", selector: "input[type=password]", value: "secret" }]);
  assert.equal(writes, 0);
  assert.equal(prompt.reason, "human_sensitive_input");
});

test("aborting a manual type pause cancels the final step", async () => {
  let interpreter;
  const setup = make({ awaitUser: async () => { interpreter.abort("owner stopped"); return { status: "aborted" }; } });
  interpreter = setup.interpreter;
  const { driver } = setup;
  Object.assign(driver, { count: async () => 1, isVisible: async () => true, waitFor: async () => true, isSensitiveField: async () => true, type: async () => {} });
  await assert.rejects(interpreter.run([{ op: "type", selector: "input[type=password]", text: "secret" }]), /owner stopped|aborted/i);
});

test("aborting a consent pause cancels the final check step", async () => {
  let interpreter, clicked = 0;
  const setup = make({ awaitUser: async () => { interpreter.abort("owner stopped"); return { status: "aborted" }; } });
  interpreter = setup.interpreter;
  Object.assign(setup.driver, { count: async () => 1, isVisible: async () => true, waitFor: async () => true,
    read: async () => "I agree to the terms", isChecked: async () => false, click: async () => { clicked++; } });
  await assert.rejects(interpreter.run([{ op: "check", selector: "#terms" }]), /owner stopped|aborted/i);
  assert.equal(clicked, 0);
});

test("skip_item advances for_each after a persona decision or timeout policy", async () => {
  let prompted = 0;
  const { interpreter } = make({ awaitUser: async () => {
    prompted++;
    if (prompted === 1) return { decision: { decision: "skip_item" } };
    if (prompted === 2) return { status: "timeout" };
    return { decision: { decision: "continue" } };
  } });
  interpreter.vars.items = ["persona-skip", "timeout-skip", "continue"];
  await interpreter.run([{ op: "for_each", list: "items", as: "item", steps: [{ op: "await_user", where: "client_browser", message: "Review", on_fail: { mode: "skip_item" } }, { op: "push", list: "visited", value: "item" }] }]);
  assert.equal(prompted, 3);
  assert.deepEqual(interpreter.vars.visited, ["continue"]);
});

test("block tests record await_user without opening the panel or waiting", async () => {
  let called = false;
  const { interpreter } = make({ pageState: "challenge", awaitUser: async () => { called = true; } });
  interpreter.blockTest = true;
  await interpreter.run([{ op: "await_user", message: "Подтвердите отправку", where: "client_browser" },
    { op: "ai_fill_form" }, { op: "audience_row_status" }, { op: "email_confirm_wait" }]);
  assert.equal(called, false);
  assert.deepEqual(interpreter.would.map((row) => row.op), ["await_user", "ai_fill_form", "audience_row_status", "email_confirm_wait"]);
  await interpreter.run([{ op: "page_state", into: "state" }]);
  assert.equal(called, false);
  assert.equal(interpreter.vars.state, "challenge");
});
