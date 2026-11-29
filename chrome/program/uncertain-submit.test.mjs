import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const pendingJob = { params: {}, seen_keys: ["post-1"], seen_meta: { "post-1": { status: "pending_verification", pending_verification: true } }, limits: { actions: 20 } };

function makeInterpreter(program, { driver = {}, job = pendingJob, journal } = {}) {
  return new Interpreter({ driver, program, job, api: {}, journal, human: new Pacing({ fast: true }) });
}

test("pending item bypasses stale dedupe, is held without a safe verifier, and blocks cursor writes", async () => {
  const program = { steps: [
    { op: "for_each", list: "items", as: "item", only_new: true, steps: [{ op: "save", item: "item" }] },
    { op: "storage_set", key: "gloap/facebook-vacancies-advance", value: "next" },
  ] };
  const it = makeInterpreter(program, { job: { ...pendingJob, seen_keys: ["other", "post-1"], params: {}, limits: { actions: 20 } } });
  it.vars.items = [{ key: "post-1", data: { html: "A post" } }];
  await it.run(program.steps);
  assert.equal(it.saved.length, 0, "the ordinary item path did not run");
  assert.equal(it.pendingVerifications.length, 1);
  assert.match(it.pendingVerifications[0].reason, /verify/);
  assert.equal(it.sent.length, 0, "an unknown result is never recorded as sent");
  assert.deepEqual(it.unreachedAdvances().map((row) => row.target), ["gloap/facebook-vacancies-advance"]);
  assert.ok(it.rows.some((row) => /не записано состояние/.test(row.m)));
});

test("a caught submit interruption still blocks a later advance write in the same run", async () => {
  const program = { steps: [{ op: "storage_set", key: "gloap/facebook-vacancies-advance", value: "next" }] };
  const it = makeInterpreter(program);
  it.vars.item = { key: "post-1" };
  it.permitKey = "post-1";
  await assert.rejects(it.submitting({ op: "click", submit: true }, async () => { throw new Error("locator.boundingBox timeout"); }));
  await it.record("post-1", false, "locator.boundingBox timeout");
  await it.run(program.steps);
  assert.equal(it.sent[0].outcome, "uncertain");
  assert.deepEqual(it.unreachedAdvances().map((row) => row.target), ["gloap/facebook-vacancies-advance"]);
  assert.ok(it.rows.some((row) => /не записано состояние/.test(row.m)));
});

test("a verifier that confirms publication records sent with verification proof and skips normal steps", async () => {
  const journaled = [];
  const program = { steps: [{ op: "for_each", list: "items", as: "item", only_new: true, steps: [{ op: "save", item: "item" }] }],
    procedures: { verify: [{ op: "set", var: "verification.status", value: "sent" }] } };
  const it = makeInterpreter(program, { journal: { sent: async (entry) => journaled.push(entry) } });
  it.vars.items = [{ key: "post-1", data: { html: "A post" } }];
  await it.run(program.steps);
  assert.equal(it.saved.length, 0);
  assert.equal(it.sent.length, 1);
  assert.equal(it.sent[0].outcome, "sent");
  assert.deepEqual(it.sent[0].detail, { verification: true });
  assert.equal(journaled[0].outcome, "sent");
});

test("a verifier that confirms absence records not_sent before allowing the normal item path", async () => {
  const journaled = [];
  const program = { steps: [{ op: "for_each", list: "items", as: "item", only_new: true, steps: [{ op: "save", item: "item" }] }],
    procedures: { verify: [{ op: "set", var: "verification.status", value: "not_sent" }] } };
  const it = makeInterpreter(program, { journal: { sent: async (entry) => journaled.push(entry) } });
  it.vars.items = [{ key: "post-1", data: { html: "A post" } }];
  await it.run(program.steps);
  assert.equal(it.saved.length, 1);
  assert.equal(it.sent[0].outcome, "not_sent");
  assert.deepEqual(it.sent[0].detail, { verification: true });
  assert.equal(journaled[0].ok, false);
});

test("an unrelated pending-approval notice leaves the Facebook item uncertain", async () => {
  const journaled = [];
  const program = { steps: [{ op: "for_each", list: "items", as: "item", only_new: true, steps: [{ op: "save", item: "item" }] }],
    procedures: { verify: [
      { op: "set", var: "verification_expected", value: "{{item.data.html}}", as_text: true },
      { op: "regex", from: "{{verification_expected}}", pattern: "^\\s*([^\\n]{10,120})", into: "verification_marker" },
      { op: "set", var: "verification_feed", value: "Another post. Your post is pending approval." },
      { op: "if", cond: { var: "verification_marker", ne: "" }, then: [
        { op: "if", cond: { var: "verification_feed", contains: "{{verification_marker}}" }, then: [
          { op: "set", var: "verification.status", value: "sent" },
        ] },
      ] },
    ] } };
  const it = makeInterpreter(program, { journal: { sent: async (entry) => journaled.push(entry) } });
  it.vars.items = [{ key: "post-1", data: { html: "This exact title belongs to the missing post." } }];
  await it.run(program.steps);
  assert.equal(it.saved.length, 0, "the ordinary send path stays blocked");
  assert.equal(it.verificationBlocked, true);
  assert.equal(it.pendingVerifications.length, 1);
  assert.equal(it.sent.length, 0, "no sent or not_sent outcome is manufactured");
  assert.deepEqual(journaled, []);
});

test("Facebook submit succeeds only after the dialog closes and a post is read back", async () => {
  let pageText = "Old posts";
  const counts = { "[role=dialog]": 1, "[role=main] [role=article]": 1 };
  const driver = { count: async (selector) => counts[selector] || 0, isVisible: async (selector) => (counts[selector] || 0) > 0,
    pageText: async () => pageText };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = { gone: "[role=dialog]", appear: "[role=main] [role=article]", appear_changed: true,
    success_text: "(Your post is pending|Ваш пост ожидает одобрения)", success_text_changed: true, require_gone_for_success: true, timeout: 1, timeout_outcome: "uncertain" };
  await it.textBeforeSubmit(confirm);
  counts["[role=dialog]"] = 0; counts["[role=main] [role=article]"] = 2; pageText = "Old posts\nNew post";
  await it.confirmSubmit(confirm, { op: "click" }, "Old posts");
});

test("pending approval text by itself does not confirm while the Facebook dialog remains open", async () => {
  const counts = { "[role=dialog]": 1, "[role=main] [role=article]": 1 };
  const driver = { count: async (selector) => counts[selector] || 0, isVisible: async (selector) => (counts[selector] || 0) > 0,
    pageText: async () => "Your post is pending" };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = { gone: "[role=dialog]", appear: "[role=main] [role=article]", appear_changed: true,
    success_text: "Your post is pending", success_text_changed: true, require_gone_for_success: true, timeout: 1, timeout_outcome: "uncertain" };
  await assert.rejects(it.confirmSubmit(confirm, { op: "click" }, ""), (error) => error.deliveryOutcome === "uncertain");
});

test("a newly appearing pending-approval message confirms after the Facebook dialog closes", async () => {
  const counts = { "[role=dialog]": 0, "[role=main] [role=article]": 1 };
  const driver = { count: async (selector) => counts[selector] || 0, isVisible: async (selector) => (counts[selector] || 0) > 0,
    pageText: async () => "Your post is pending" };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = { gone: "[role=dialog]", appear: "[role=main] [role=article]", appear_changed: true,
    success_text: "Your post is pending", success_text_changed: true, require_gone_for_success: true, timeout: 1, timeout_outcome: "uncertain" };
  await it.confirmSubmit(confirm, { op: "click" }, "No pending notice yet");
});

test("Freelancehunt success wins when the rerendered project description matches bid error heuristics", async () => {
  let formPresent = true;
  let pageText = "Project description before submitting";
  let scopeText = "Bid form";
  const driver = {
    count: async (selector) => selector === "#bid-form" && formPresent ? 1 : 0,
    isVisible: async (selector) => selector === "#bid-form" && formPresent,
    read: async (selector) => {
      if (selector === "#bid-form" && formPresent) return scopeText;
      throw new Error("scope is gone");
    },
    pageText: async () => pageText,
  };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = {
    gone: "#bid-form", scope: "#bid-form", success_text: "Proposal submitted!", success_text_changed: true,
    error_text: "(мінімальн[\\p{L}]*\\s+бюджет|buttons on the form)",
    minimum_retry: { currency: "UAH" }, timeout: 1, timeout_outcome: "uncertain",
  };
  const before = await it.textBeforeSubmit(confirm);
  formPresent = false;
  scopeText = "";
  pageText = "Project description: мінімальний бюджет 2500 UAH, buttons on the form. Proposal submitted!";
  await it.confirmSubmit(confirm, { op: "click" }, before);
});

test("Freelancehunt body error heuristics ignore a matching phrase outside confirm.scope", async () => {
  let pageText = "Project description before submitting";
  const scopeText = "Bid form with a valid price";
  const driver = {
    count: async (selector) => selector === "#bid-form" ? 1 : 0,
    isVisible: async (selector) => selector === "#bid-form",
    read: async (selector) => selector === "#bid-form" ? scopeText : "",
    pageText: async () => pageText,
  };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = {
    gone: "#bid-form", scope: "#bid-form", success_text: "Proposal submitted!", success_text_changed: true,
    error_text: "(мінімальн[\\p{L}]*\\s+бюджет|buttons on the form)",
    minimum_retry: { currency: "UAH" }, timeout: 1, timeout_outcome: "uncertain",
  };
  const before = await it.textBeforeSubmit(confirm);
  pageText = "Project description: мінімальний бюджет 2500 UAH, buttons on the form.";
  await assert.rejects(it.confirmSubmit(confirm, { op: "click" }, before), (error) => error.deliveryOutcome === "uncertain");
});

test("Freelancehunt still fails when the scoped bid form itself shows an error without success", async () => {
  let scopeText = "Bid form with a valid price";
  let pageText = "Project description";
  const driver = {
    count: async (selector) => selector === "#bid-form" ? 1 : 0,
    isVisible: async (selector) => selector === "#bid-form",
    read: async (selector) => selector === "#bid-form" ? scopeText : "",
    fieldErrors: async () => [],
    pageText: async () => pageText,
  };
  const it = makeInterpreter({ steps: [] }, { driver });
  const confirm = {
    gone: "#bid-form", scope: "#bid-form", success_text: "Proposal submitted!", success_text_changed: true,
    error_text: "(мінімальн[\\p{L}]*\\s+бюджет|buttons on the form)",
    minimum_retry: { currency: "UAH" }, timeout: 1, timeout_outcome: "uncertain",
  };
  const before = await it.textBeforeSubmit(confirm);
  scopeText = "Помилка форми: мінімальний бюджет 2500 UAH";
  pageText = "Project description";
  await assert.rejects(it.confirmSubmit(confirm, { op: "click" }, before), (error) => {
    assert.equal(error.deliveryOutcome, "not_sent");
    assert.match(error.message, /мінімальн/iu);
    return true;
  });
});

test("verification readback matches a post heading despite Facebook whitespace changes", async () => {
  const it = makeInterpreter({ steps: [] });
  it.vars.verification_feed = "Group name\n\nNew vacancies   for seafarers\nMore post text";
  assert.equal(await it.cond({ var: "verification_feed", contains: "New vacancies for seafarers" }), true);
});
