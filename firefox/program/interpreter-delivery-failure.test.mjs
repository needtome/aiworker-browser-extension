import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function make(respond, snapshot = {}) {
  const driver = {
    url: async () => "https://projects.example/8?access_token=private#secret",
    title: async () => "Project 8",
    snapshot: async () => snapshot,
    diagnosticSnapshot: async () => ({
      form_fields: (snapshot.form_fields || []).map(({ label, filled, masked }) => ({ label, filled, ...(masked ? { masked: true } : {}) })),
      ...(snapshot.status_excerpt ? { status_excerpt: snapshot.status_excerpt } : {}),
      ...(snapshot.visible_excerpt ? { visible_excerpt: snapshot.visible_excerpt } : {}),
    }),
    fieldErrors: async () => [
      { field: "Proposal text", message: "required" },
      { field: "Card number", message: "Invalid card number 4111111111111111" },
    ],
    waitFor: async (selector) => { throw new Error(`timeout waiting for ${selector}`); },
    count: async () => 0,
    isVisible: async () => false,
  };
  const interpreter = new Interpreter({ driver, program: { procedures: { respond } }, job: { domains: ["projects.example"], params: {}, limits: {} },
    api: { permit: async () => ({ ok: true }) }, human: new Pacing({ fast: true }) });
  return interpreter;
}

test("an ok stop in an approved send records the stop reason as not sent", async () => {
  const why = "Проект закрыт, ставка не отправлялась.";
  const interpreter = make([{ op: "stop", mode: "ok", reason: why }]);
  await assert.rejects(interpreter.sendApproved([{ key: "project-8", url: "https://projects.example/8", reply: "Good day", data: {} }]), (error) => error.code === "STOP_RUN" && error.mode === "ok");
  assert.equal(interpreter.sent[0].outcome, "not_sent");
  assert.equal(interpreter.sent[0].error, why);
  assert.equal(interpreter.sent[0].detail.reason, why);
  assert.equal(interpreter.sent[0].detail.step.op, "stop");
});

test("the last failed step error is preserved for an approved send", async () => {
  const interpreter = make([{ op: "click", selector: "#submit" }]);
  await interpreter.sendApproved([{ key: "project-8", url: "https://projects.example/8", reply: "Good day", data: {} }]);
  assert.equal(interpreter.sent[0].outcome, "not_sent");
  assert.match(interpreter.sent[0].error, /не найден элемент/);
  assert.equal(interpreter.sent[0].detail.reason, interpreter.sent[0].error);
  assert.equal(interpreter.sent[0].detail.step.index, 1);
  assert.equal(interpreter.sent[0].detail.step.op, "click");
});

test("a send that reaches no submit identifies the missing step", async () => {
  const interpreter = make([{ op: "click", selector: "#submit", submit: true, optional: true }]);
  await interpreter.sendApproved([{ key: "project-8", url: "https://projects.example/8", reply: "Good day", data: {} }]);
  assert.equal(interpreter.sent[0].outcome, "not_sent");
  assert.match(interpreter.sent[0].error, /Шаг отправки не достигнут/);
  assert.equal(interpreter.sent[0].detail.step.not_reached, true);
  assert.equal(interpreter.sent[0].detail.step.op, "click");
});

test("the diagnostic snapshot stays bounded and omits password, card and one-time-code values", async () => {
  const snapshot = {
    form_fields: [
      { label: "Password", filled: true, masked: true, value: "PASSWORD-CANARY" },
      { label: "Card number", filled: true, masked: true, value: "4111111111111111" },
      { label: "One-time code", filled: true, masked: true, value: "OTP-CANARY" },
      ...Array.from({ length: 30 }, (_, i) => ({ label: `Comment ${i}`, filled: true, value: "visible field value ".repeat(20) })),
    ],
    status_excerpt: "Status · 4/6 · Reservation · In progress",
  };
  const interpreter = make([{ op: "stop", mode: "ok", reason: "project closed; card number 4111111111111111" }], snapshot);
  await assert.rejects(interpreter.sendApproved([{ key: "project-8", url: "https://projects.example/8", reply: "Good day", data: {} }]));
  const detail = interpreter.sent[0].detail;
  assert.ok(new TextEncoder().encode(JSON.stringify(detail.snapshot)).length <= 1800);
  assert.equal(interpreter.sent[0].error, detail.reason);
  assert.doesNotMatch(detail.reason, /4111111111111111/);
  const encoded = JSON.stringify(detail.snapshot);
  assert.doesNotMatch(encoded, /access_token|private|secret/);
  assert.doesNotMatch(encoded, /PASSWORD-CANARY|4111111111111111|OTP-CANARY/);
  assert.equal(detail.snapshot.fields[0].masked, true);
  assert.equal(detail.snapshot.fields[1].masked, true);
  assert.equal(detail.snapshot.fields[2].masked, true);
  assert.match(detail.snapshot.status, /Reservation · In progress/);
});

test("a diagnostic snapshot failure does not prevent recording a stopped send", async () => {
  const interpreter = make([{ op: "stop", mode: "ok", reason: "project closed" }]);
  interpreter.deliveryFailureDetail = async () => { throw new Error("diagnostic formatter failed"); };
  await assert.rejects(interpreter.sendApproved([{ key: "project-8", url: "https://projects.example/8", reply: "Good day", data: {} }]),
    (error) => error.code === "STOP_RUN");
  assert.equal(interpreter.sent.length, 1);
  assert.equal(interpreter.sent[0].outcome, "not_sent");
  assert.equal(interpreter.sent[0].error, "project closed");
  assert.equal(interpreter.sent[0].detail.reason, "project closed");
  assert.deepEqual(interpreter.sent[0].detail.snapshot, { url: "https://projects.example/8", title: "Project 8" });
});
