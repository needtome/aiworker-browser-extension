import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function run(answers) {
  const calls = [], waits = [];
  const human = new Pacing({ fast: true });
  human.wait = async (ms) => { waits.push(ms); };
  const it = new Interpreter({ driver: { url: async () => "" }, program: { steps: [] }, job: { domains: ["jobs.example"], params: {}, limits: { actions: 5 } }, human,
    api: { email: async (payload) => { calls.push(payload); return answers[Math.min(calls.length - 1, answers.length - 1)]; } }, log: () => {} });
  it.submitBlocked = () => false;
  it.permitted = async () => { it.permitKey = "k"; it.permitActionId = "a"; return true; };
  it.submitting = async (step, send) => send();
  it.pauseCancellable = async (seconds) => { waits.push(seconds); };
  return { calls, waits, it, go: () => it.step({ op: "email", to: "a@b.test", subject: "S", text: "T" }) };
}

test("the email step waits for the sender's interval and repeats the same action", async () => {
  const { calls, waits, it, go } = run([{ status: "waiting", retry_after: 150 }, { status: "waiting", retry_after: 900 }, { ok: true, status: "sent" }]);
  await go();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0], calls[2]);
  assert.equal(calls[0].pace, true);
  assert.deepEqual(waits, [150, 240]);
  assert.equal(it.vars.email.status, "sent");
});

test("a sender busy for hours ends as not sent, never as sent", async () => {
  const { calls, go } = run([{ status: "waiting", retry_after: 240 }]);
  await assert.rejects(go, (error) => error.deliveryOutcome === "not_sent");
  assert.equal(calls.length, 61);
});
