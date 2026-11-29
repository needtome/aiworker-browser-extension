import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function interpreter(permit) {
  return new Interpreter({ driver: { url: async () => "https://freelancer.com/projects/174" }, program: {},
    job: { params: {}, domains: ["freelancer.com"], limits: { actions: 20 } }, api: { permit }, human: new Pacing({ fast: true }) });
}

test("pacing refusals with skipped=true increment and preserve the run summary counter", async () => {
  const it = interpreter(async () => ({ ok: false, skipped: true, reason: "bid limit reached" }));
  it.vars.item = { key: "freelancer:174" };

  assert.equal(await it.permitted({ submit: true, op: "click" }), false);
  assert.equal(it.skippedByLimit, 1);
  const entry = await it.record("freelancer:174", false, "step did not send");
  assert.equal(entry.outcome, "skipped");
  assert.equal(entry.detail.skip_code, "rule_skip");
  assert.match(entry.error, /^Пропущено штатно:/);

  const handover = it.handoverState({ where: "server", op: "click", path: [] });
  const resumed = interpreter(async () => ({ ok: false, reason: "other refusal" }));
  resumed.restore(handover);
  assert.equal(resumed.skippedByLimit, 1);
});

test("a rule permit refusal carries its skip code into the reported element outcome", async () => {
  const it = interpreter(async () => ({ ok: false, skipped: true, skip_code: "article_text_missing", reason: "текст статьи не извлечён" }));
  it.vars.item = { key: "evt:21371" };

  assert.equal(await it.permitted({ submit: true, op: "tg_post" }), false);
  const entry = await it.record("evt:21371", false, "step did not send");

  assert.equal(entry.outcome, "skipped");
  assert.equal(entry.detail.skip_code, "article_text_missing");
  assert.match(entry.error, /^Пропущено штатно:/);
});
