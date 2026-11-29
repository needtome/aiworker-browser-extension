import test from "node:test";
import assert from "node:assert/strict";
import { dispatchInterruptions, interruptionHostAllowed } from "./interruption-dispatcher.mjs";
import { FatalError } from "./errors.mjs";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const handler = (max_times = 1) => ({ id: "threads-not-now", match: { text: "Privacy notice", selector: ".draft-dialog" },
  action: { type: "close", selector: "button.close" }, max_times });

function interruptDriver({ probeStatus = "match", actStatus = "closed", targetCount = 1, targetFingerprints = ["stable", "stable"],
  program = { interruptions: [handler()], steps: [] }, job = { domains: ["threads.com"], params: {}, limits: { actions: 10 } }, api = {} } = {}) {
  let currentUrl = "https://www.threads.com/compose";
  let overlayOpen = true;
  const calls = { probes: 0, acts: 0, clicks: 0, types: 0, selects: 0, extracts: 0, hovers: 0, targetChecks: 0, logs: [], order: [] };
  const driver = {
    url: async () => currentUrl,
    probeInterruption: async () => { calls.probes += 1; calls.order.push("probe"); return overlayOpen ? { status: probeStatus, url: currentUrl,
      page_fingerprint: "document-1", fingerprint: "overlay-1" } : { status: "no_match", url: currentUrl, page_fingerprint: "document-1" }; },
    actInterruption: async () => { calls.acts += 1; calls.order.push("dismiss"); if (actStatus === "closed") overlayOpen = false;
      return { status: actStatus, url: currentUrl, page_fingerprint: "document-1" }; },
    waitFor: async () => { calls.targetChecks += 1; calls.order.push("wait-target"); },
    count: async () => { calls.targetChecks += 1; calls.order.push("count-target"); return targetCount; },
    isVisible: async () => true,
    isEnabled: async () => true,
    interruptionTarget: async () => { calls.targetChecks += 1; return { status: targetCount === 0 ? "missing" : targetCount > 1 ? "ambiguous" : "unique",
      fingerprint: targetFingerprints.shift() || "stable", submits_form: false, consent_labels: ["Continue"], consent_required: false,
      consent_evidence_complete: true, page_fingerprint: "document-1", url: currentUrl }; },
    read: async (_selector, { attr } = {}) => attr === "text" ? "Continue" : "",
    isFormControl: async () => false,
    submitsForm: async () => false,
    click: async () => { calls.clicks += 1; calls.order.push("click"); },
    type: async () => { calls.types += 1; },
    select: async () => { calls.selects += 1; },
    extract: async () => { calls.extracts += 1; return { title: "visible article" }; },
    hover: async () => { calls.hovers += 1; },
    clickVerifiedTarget: async (_target, expected) => {
      calls.targetChecks += 1;
      const current = { status: targetCount === 0 ? "missing" : targetCount > 1 ? "ambiguous" : "unique", fingerprint: targetFingerprints.shift() || "stable",
        submits_form: false, page_fingerprint: "document-1", url: currentUrl };
      if (current.status !== "unique" || current.fingerprint !== expected.fingerprint || current.page_fingerprint !== expected.page_fingerprint || current.url !== expected.url)
        return { status: "stale" };
      calls.clicks += 1; calls.order.push("click"); return { status: "clicked" };
    },
    waitForLoad: async () => {},
  };
  const interpreter = new Interpreter({ driver, program, job, api, human: new Pacing({ fast: true }), log: (row) => calls.logs.push(row) });
  return { driver, interpreter, calls, setProbe: (value) => { probeStatus = value; }, setAct: (value) => { actStatus = value; } };
}

test("the runner handles a declared overlay before the action and reacquires the target afterward", async () => {
  const { interpreter, calls } = interruptDriver();
  await interpreter.run([{ op: "click", selector: "#continue" }]);
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 1);
  assert.ok(calls.targetChecks >= 2, "wait and unique/visible/enabled checks run after dismissal");
  assert.ok(calls.order.indexOf("probe") < calls.order.indexOf("dismiss"));
  assert.ok(calls.order.indexOf("count-target") < calls.order.indexOf("click"));
  assert.ok(calls.order.indexOf("dismiss") < calls.order.indexOf("click"));
  assert.equal(calls.logs[0].interruption.id, "threads-not-now");
  assert.equal(calls.logs[0].interruption.outcome, "closed");
});

test("a declared overlay can be dismissed explicitly before type, select, and extract steps", async () => {
  const steps = [
    { op: "type", selector: "#field", text: "hello" },
    { op: "select", selector: "#field", value: "option" },
    { op: "extract", fields: { title: { selector: "h1" } }, into: "page" },
  ];
  for (const step of steps) {
    const { interpreter, calls } = interruptDriver();
    await interpreter.run([{ op: "dismiss_overlays" }, step]);
    assert.equal(calls.acts, 1, `${step.op} has an explicit declared-overlay close immediately before it`);
    assert.equal(calls[`${step.op === "type" ? "types" : step.op === "select" ? "selects" : "extracts"}`], 1);
  }
});

test("a later broad selector is not blocked by the previous step's overlay dismissal", async () => {
  const { interpreter, driver, calls } = interruptDriver();
  driver.count = async (selector) => selector === ".broad" ? 2 : 1;
  await interpreter.run([{ op: "click", selector: "#continue" }, { op: "hover", selector: ".broad" }]);
  assert.equal(calls.acts, 1);
  assert.equal(calls.hovers, 1);
});

test("a guarded click that unloads its document waits for navigation and advances once", async () => {
  const { interpreter, driver, calls } = interruptDriver();
  let loadWaits = 0;
  driver.clickVerifiedTarget = async () => { calls.clicks += 1; return { status: "navigation_started" }; };
  driver.waitForLoad = async () => { loadWaits += 1; };

  await interpreter.run([{ op: "click", selector: "#continue" }, { op: "set", var: "after_click", value: "continued" }]);

  assert.equal(calls.clicks, 1, "the one-shot guarded click is not duplicated");
  assert.equal(loadWaits, 1, "the normal page-load wait still runs");
  assert.equal(interpreter.vars.after_click, "continued", "the next step runs after the navigation outcome");
});

test("a handler acts at most max_times and records exhaustion in the trail", async () => {
  const rule = handler(1), counts = new Map(), events = [];
  let open = true, acts = 0;
  const driver = { url: async () => "https://www.threads.com/", probeInterruption: async () => open
    ? { status: "match", url: "https://www.threads.com/", page_fingerprint: "doc", fingerprint: "overlay" }
    : { status: "no_match", url: "https://www.threads.com/", page_fingerprint: "doc" },
    actInterruption: async () => { acts += 1; open = false; return { status: "closed", url: "https://www.threads.com/", page_fingerprint: "doc" }; } };
  const first = await dispatchInterruptions({ handlers: [rule], counts, driver, domains: ["threads.com"], log: (event) => events.push(event) });
  assert.equal(first.handled, true);
  assert.equal(acts, 1);
  open = true;
  await assert.rejects(() => dispatchInterruptions({ handlers: [rule], counts, driver, domains: ["threads.com"], log: (event) => events.push(event) }),
    (error) => error instanceof FatalError && /max_times=1/.test(error.message));
  assert.equal(acts, 1);
  assert.equal(events.at(-1).outcome, "max_times");
});

test("max_times counters survive a mixed browser handover", async () => {
  const first = interruptDriver();
  first.interpreter.interruptionCounts.set("threads-not-now", 1);
  const checkpoint = first.interpreter.handoverState({ where: "server", op: "wait", path: [0] });
  const resumed = interruptDriver();
  resumed.interpreter.restore(checkpoint);
  await assert.rejects(() => resumed.interpreter.dispatchInterruptions(), /исчерпан max_times=1/);
  assert.equal(resumed.calls.acts, 0);
  assert.equal(resumed.calls.clicks, 0);
  assert.equal(resumed.calls.logs[0].interruption.outcome, "max_times");
});

test("a stale overlay or failed close stops before a target click or submit", async () => {
  for (const [actStatus, outcome] of [["no_match", "stale"], ["close_failed", "close_failed"]]) {
    const { interpreter, calls } = interruptDriver({ actStatus });
    interpreter.allowSubmit = true;
    await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]), new RegExp(outcome));
    assert.equal(calls.clicks, 0, outcome);
    assert.equal(calls.acts, 1, outcome);
    assert.equal(calls.logs[0].interruption.outcome, outcome);
  }
});

test("an ambiguous original target is rejected before dismiss or click", async () => {
  const { interpreter, calls } = interruptDriver({ targetCount: 2 });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]), /исходная цель до проверки overlay отсутствует/);
  assert.equal(calls.acts, 0, "the overlay is not dismissed when the original target is ambiguous");
  assert.equal(calls.clicks, 0);
});

test("a target signature that changes while the overlay closes fails before clicking", async () => {
  const { interpreter, calls } = interruptDriver({ targetFingerprints: ["before", "before", "before", "after"] });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]), /destination изменились после закрытия overlay/);
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 0);
  assert.equal(calls.logs[0].interruption.outcome, "target_changed");
});

test("a target destination change immediately before click fails without clicking the replacement", async () => {
  const { interpreter, calls } = interruptDriver({ targetFingerprints: ["same", "same", "same", "same", "replacement"] });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 0);
});

test("an overlay found after a timeout is recorded, and the original action is never replayed", async () => {
  let overlay = false;
  const calls = { waits: 0, clicks: 0, logs: [] };
  const driver = { url: async () => "https://www.threads.com/compose",
    probeInterruption: async () => overlay ? { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }
      : { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "doc" },
    actInterruption: async () => { overlay = false; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "doc" }; },
    interruptionTarget: async () => ({ status: "unique", fingerprint: "stable", page_fingerprint: "doc", url: "https://www.threads.com/compose" }),
    waitFor: async () => { calls.waits += 1; overlay = true; throw new Error("timeout waiting for #continue"); },
    reload: undefined,
  };
  const program = { interruptions: [handler()], steps: [] };
  const interpreter = new Interpreter({ driver, program, job: { domains: ["threads.com"], params: {}, limits: {} }, api: {},
    human: new Pacing({ fast: true }), log: (row) => calls.logs.push(row) });
  await assert.rejects(() => interpreter.run([{ op: "wait", selector: "#continue", timeout: 0.01 }]), /исходный шаг не повторён автоматически/);
  assert.equal(calls.waits, 1);
  assert.ok(calls.logs.some((row) => row.interruption?.outcome === "closed_after_error"));
});

test("the T172 Russian covered-element failure is handled after one click and never resends", async () => {
  let overlay = false;
  const calls = { clicks: 0, targetChecks: 0, logs: [] };
  const driver = { url: async () => "https://www.threads.com/compose",
    probeInterruption: async () => overlay ? { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }
      : { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "doc" },
    actInterruption: async () => { overlay = false; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "doc" }; },
    interruptionTarget: async () => { calls.targetChecks += 1; return { status: "unique", fingerprint: "same-post-button", consent_labels: ["Post"],
      consent_required: false, consent_evidence_complete: true, page_fingerprint: "doc", url: "https://www.threads.com/compose" }; },
    waitFor: async () => {}, count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
    read: async () => "Post", isFormControl: async () => false, submitsForm: async () => false,
    clickVerifiedTarget: async () => { calls.clicks += 1; overlay = true; throw new Error("Элемент перекрыт другим элементом страницы (DIV), нажатие не выполнено"); },
  };
  const program = { interruptions: [handler()], steps: [] };
  const interpreter = new Interpreter({ driver, program, job: { type: "run", kind: "web", webhook_template_submit: true,
    domains: ["threads.com"], params: {}, limits: {} }, api: {}, human: new Pacing({ fast: true }), log: (row) => calls.logs.push(row) });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#post", submit: true }]), (error) => error.deliveryOutcome === "not_sent");
  assert.equal(calls.clicks, 1);
  assert.ok(calls.targetChecks >= 5, "the same target is checked before and after the close, without replaying its click");
  assert.ok(calls.logs.some((row) => row.interruption?.outcome === "closed_after_error"));
});

test("a timeout with no matching overlay is still written to the interruption trail", async () => {
  const calls = { clicks: 0, logs: [] };
  const driver = { url: async () => "https://www.threads.com/compose",
    probeInterruption: async () => ({ status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "doc" }),
    actInterruption: async () => ({ status: "no_match" }),
    waitFor: async () => { throw new Error("Timeout 500ms exceeded"); }, count: async () => 1, isVisible: async () => true, isEnabled: async () => true,
    read: async () => "Continue", isFormControl: async () => false, submitsForm: async () => false,
  };
  const program = { interruptions: [handler()], steps: [] };
  const interpreter = new Interpreter({ driver, program, job: { type: "run", kind: "web", domains: ["threads.com"], params: {}, limits: {} },
    api: {}, human: new Pacing({ fast: true }), log: (row) => calls.logs.push(row) });
  await assert.rejects(() => interpreter.run([{ op: "wait", selector: "#continue" }]), /не найден элемент/);
  assert.equal(calls.clicks, 0);
  const event = calls.logs.find((row) => row.interruption?.outcome === "no_match_after_error")?.interruption;
  assert.deepEqual(event, { id: "threads-not-now", match: "text:Privacy notice & selector:.draft-dialog",
    action: "close:button.close", outcome: "no_match_after_error", error: "timeout" });
});

test("ambiguous and malformed runtime matches fail closed", async () => {
  const rule = handler(), counts = new Map(), events = [];
  const driver = { url: async () => "https://www.threads.com/", probeInterruption: async () => ({ status: "ambiguous", url: "https://www.threads.com/", page_fingerprint: "doc" }),
    actInterruption: async () => ({ status: "closed" }) };
  await assert.rejects(() => dispatchInterruptions({ handlers: [rule], counts, driver, domains: ["threads.com"], log: (event) => events.push(event) }),
    /ambiguous/);
  assert.equal(events[0].outcome, "ambiguous");
  await assert.rejects(() => dispatchInterruptions({ handlers: [{ ...rule, action: { type: "click", selector: "button" } }], counts, driver, domains: ["threads.com"] }),
    /runtime safety validation/);
});

test("all matching rules are checked before an overlapping close can act", async () => {
  const rules = [handler(), { ...handler(), id: "same-notice-second" }]; let acts = 0;
  const driver = { url: async () => "https://www.threads.com/compose",
    probeInterruption: async () => ({ status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }),
    actInterruption: async () => { acts++; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "doc" }; } };
  await assert.rejects(() => dispatchInterruptions({ handlers: rules, counts: new Map(), driver, domains: ["threads.com"] }), /пересекаются/);
  assert.equal(acts, 0);
});

test("all preflight rules must share one document even when one says no_match", async () => {
  const rules = [handler(), { ...handler(), id: "same-notice-second" }]; let probes = 0, acts = 0;
  const driver = { url: async () => "https://www.threads.com/compose",
    probeInterruption: async () => ++probes === 1
      ? { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "old-document" }
      : { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "replacement-document", fingerprint: "overlay" },
    actInterruption: async () => { acts++; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "replacement-document" }; } };
  await assert.rejects(() => dispatchInterruptions({ handlers: rules, counts: new Map(), driver, domains: ["threads.com"] }), /изменился документ или URL/);
  assert.equal(acts, 0);
});

test("a target absent before dismissal cannot be replaced by the first later match", async () => {
  const { interpreter, calls, driver } = interruptDriver();
  let targetReads = 0;
  driver.interruptionTarget = async () => {
    targetReads++;
    return targetReads === 1
      ? { status: "missing", page_fingerprint: "document-1", url: "https://www.threads.com/compose" }
      : { status: "unique", fingerprint: "new-first-match", submits_form: false, page_fingerprint: "document-1", url: "https://www.threads.com/compose" };
  };
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]), /исходная цель до проверки overlay отсутствует/);
  assert.equal(targetReads, 1, "a later first match is never substituted for the missing original target");
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
});

test("a URL change between the full preflight and close fails before the action", async () => {
  let urls = 0, acts = 0;
  const driver = { url: async () => (++urls < 2 ? "https://www.threads.com/compose" : "https://www.threads.com/other"),
    probeInterruption: async () => ({ status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }),
    actInterruption: async () => { acts++; return { status: "closed" }; } };
  await assert.rejects(() => dispatchInterruptions({ handlers: [handler()], counts: new Map(), driver, domains: ["threads.com"] }), /адрес страницы изменился/);
  assert.equal(acts, 0);
});

test("a URL change during close fails before the original target action", async () => {
  let changed = false, acts = 0;
  const driver = { url: async () => changed ? "https://www.threads.com/next" : "https://www.threads.com/compose",
    probeInterruption: async () => ({ status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }),
    actInterruption: async () => { acts++; changed = true; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "doc" }; } };
  await assert.rejects(() => dispatchInterruptions({ handlers: [handler()], counts: new Map(), driver, domains: ["threads.com"] }), /после закрытия изменился URL/);
  assert.equal(acts, 1);
  assert.equal(changed, true);
});

test("a transition to a non-web URL after close still fails closed", async () => {
  let urlCalls = 0, open = true, acts = 0;
  const driver = {
    url: async () => (++urlCalls <= 3 ? "https://www.threads.com/compose" : "about:blank"),
    probeInterruption: async () => open
      ? { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "doc", fingerprint: "overlay" }
      : { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "doc" },
    actInterruption: async () => { acts++; open = false; return { status: "closed", url: "https://www.threads.com/compose", page_fingerprint: "doc" }; },
  };
  await assert.rejects(() => dispatchInterruptions({ handlers: [handler()], counts: new Map(), driver, domains: ["threads.com"] }), /URL изменился между закрытиями/);
  assert.equal(acts, 1);
});

test("read-only handlers do not dismiss, and denied submit permission does not invoke them", async () => {
  const readOnly = interruptDriver();
  readOnly.interpreter.readOnly = true; readOnly.interpreter.blockTest = true;
  await readOnly.interpreter.step({ op: "dismiss_overlays" });
  assert.equal(readOnly.calls.acts, 0);

  const denied = interruptDriver({ api: { permit: async () => ({ ok: false, reason: "not approved" }) } });
  denied.interpreter.allowSubmit = true;
  await denied.interpreter.run([{ op: "click", selector: "#submit", submit: true }]);
  assert.equal(denied.calls.acts, 0);
  assert.equal(denied.calls.clicks, 0);
  assert.equal(denied.calls.probes, 0, "the dispatcher runs only after permit has passed");
});

test("an approved submit passes its owner permit before probing and closing an overlay", async () => {
  const order = [];
  const { interpreter, calls, driver } = interruptDriver({ api: { permit: async () => { order.push("permit"); return { ok: true, key: "approved" }; } } });
  interpreter.allowSubmit = true;
  const probe = driver.probeInterruption;
  driver.probeInterruption = async (...args) => { order.push("probe"); return probe(...args); };
  await interpreter.run([{ op: "click", selector: "#continue", submit: true }]);
  assert.ok(order.indexOf("permit") >= 0 && order.indexOf("permit") < order.indexOf("probe"));
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 1);
});

test("an unapproved form submitter cannot close an overlay before its target is sent", async () => {
  const { interpreter, calls, driver } = interruptDriver();
  driver.interruptionTarget = async () => ({ status: "unique", fingerprint: "post-submitter", submits_form: true,
    page_fingerprint: "document-1", url: "https://www.threads.com/compose" });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#submitter" }]), /исходная цель до проверки overlay отсутствует/);
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
});

test("a semantic click keeps the selector and identity resolved before the consent check", async () => {
  const { interpreter, calls, driver } = interruptDriver({ api: { awaitUser: async () => ({ action: "done" }) } });
  let bindings = 0, clicked = ""; const seenTargets = [];
  driver.semanticSelector = async () => (++bindings === 1 ? "#normal" : "#consent");
  driver.read = async (selector, { attr } = {}) => selector === "#normal" ? (attr === "text" ? "Continue" : "Continue") : "Accept terms";
  driver.interruptionTarget = async (target) => {
    seenTargets.push(target.selector);
    return { status: "unique", fingerprint: target.selector, submits_form: false, consent_labels: ["Continue"], consent_required: false,
      consent_evidence_complete: true, page_fingerprint: "document-1", url: "https://www.threads.com/compose" };
  };
  driver.clickVerifiedTarget = async (target) => { clicked = target.selector; calls.clicks++; return { status: "clicked" }; };
  await interpreter.run([{ op: "click", selector: { by: "name", any: ["Continue", "Accept terms"] } }]);
  assert.equal(bindings, 1);
  assert.ok(seenTargets.every((selector) => selector === "#normal"));
  assert.equal(clicked, "#normal");
  assert.equal(calls.acts, 1);
});

test("click_text consent uses the actual matched element label, not the search phrase", async () => {
  let asks = 0, reads = 0;
  const { interpreter, calls, driver } = interruptDriver({ api: { awaitUser: async () => { asks++; return { action: "done" }; } } });
  driver.findByText = async () => 0;
  driver.read = async (_selector, { attr } = {}) => { reads++; return attr === "label" ? "Continue" : "Continue"; };
  driver.interruptionTarget = async () => ({ status: "unique", fingerprint: "visible-consent-target", submits_form: false,
    consent_labels: ["Continue to Accept terms", "Accept terms"], consent_required: true, consent_evidence_complete: true,
    page_fingerprint: "document-1", url: "https://www.threads.com/compose" });
  await interpreter.run([{ op: "click_text", selector: "#consent", text: "Continue" }]);
  assert.equal(asks, 1);
  assert.equal(reads, 0, "the unrelated first nth is not used for the consent decision");
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
});

test("a truncated verified label still requires owner confirmation", async () => {
  let asks = 0;
  const { interpreter, calls, driver } = interruptDriver({ api: { awaitUser: async () => { asks++; return { action: "done" }; } } });
  driver.interruptionTarget = async () => ({ status: "unique", fingerprint: "long-consent", submits_form: false,
    consent_labels: [`${"Continue ".repeat(20)} … [обрезано]`], consent_required: true, consent_evidence_complete: true,
    page_fingerprint: "document-1", url: "https://www.threads.com/compose" });
  await interpreter.run([{ op: "click", selector: "#consent" }]);
  assert.equal(asks, 1);
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
});

test("an atomic click context failure cannot fall through into a try catch action", async () => {
  const { interpreter, calls, driver } = interruptDriver(); let atomic = 0;
  driver.clickVerifiedTarget = async () => { atomic++; throw new Error("Execution context was destroyed"); };
  await assert.rejects(() => interpreter.run([{ op: "try", steps: [{ op: "click", selector: "#continue" }],
    catch: [{ op: "click", selector: "#fallback" }] }]), (error) => error.code === "FATAL" && !error.deliveryOutcome);
  assert.equal(atomic, 1);
  assert.equal(calls.clicks, 0, "no fallback or repeated click runs after a context failure");
  assert.equal(calls.acts, 1);
});

test("a consent target fails closed when no owner confirmation channel exists", async () => {
  const { interpreter, calls, driver } = interruptDriver();
  driver.interruptionTarget = async () => ({ status: "unique", fingerprint: "consent", submits_form: false,
    consent_labels: ["Accept terms"], consent_required: true, consent_evidence_complete: true,
    page_fingerprint: "document-1", url: "https://www.threads.com/compose" });
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#consent" }]),
    (error) => error.code === "FATAL" && /подтверждение владельца недоступно/.test(error.message));
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
  assert.equal(calls.probes, 0);
});

test("a failed human consent confirmation cannot dispatch a close handler", async () => {
  const { interpreter, calls, driver } = interruptDriver({ api: { awaitUser: async () => { throw new Error("confirmation timeout"); } } });
  driver.interruptionTarget = async () => ({ status: "unique", fingerprint: "purchase", submits_form: false, consent_labels: ["Purchase"], consent_required: true,
    consent_evidence_complete: true,
    page_fingerprint: "document-1", url: "https://www.threads.com/compose" });
  driver.read = async (_selector, { attr } = {}) => attr === "label" ? "Purchase" : "Purchase";
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#purchase" }]), /confirmation timeout/);
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
  assert.equal(calls.probes, 0);
});

test("an await_user timeout cannot use the generic catch path to dismiss an overlay", async () => {
  const { interpreter, calls } = interruptDriver({ api: { awaitUser: async () => { throw new Error("confirmation timeout"); } } });
  await assert.rejects(() => interpreter.run([{ op: "await_user", where: "client_browser", message: "Confirm", timeout: 1 }]), /confirmation timeout/);
  assert.equal(calls.acts, 0);
  assert.equal(calls.clicks, 0);
  assert.equal(calls.probes, 0);
});

test("an explicit dismissal cannot carry a submit marker around the submit gate", async () => {
  const { interpreter, calls } = interruptDriver({ api: { permit: async () => ({ ok: false }) } });
  await assert.rejects(() => interpreter.run([{ op: "dismiss_overlays", submit: true }]), /cannot be marked as submit actions/);
  assert.equal(calls.acts, 0);
  assert.equal(calls.probes, 0);
});

test("wait steps that can dispatch an interruption cannot carry a submit marker", async () => {
  for (const step of [
    { op: "wait", selector: "#ready", submit: true },
    { op: "wait_until", cond: { text: "Ready" }, submit: true },
  ]) {
    const { interpreter, calls } = interruptDriver();
    await assert.rejects(() => interpreter.run([step]), /wait steps that may dispatch interruptions cannot be marked as submit actions/);
    assert.equal(calls.probes, 0, step.op);
    assert.equal(calls.acts, 0, step.op);
  }
});

test("an unbound Enter press cannot be enabled by dismissing an overlay first", async () => {
  const { interpreter, calls, driver } = interruptDriver();
  let presses = 0;
  driver.press = async () => { presses++; };
  await interpreter.run([{ op: "press", key: "Enter" }]);
  assert.equal(calls.acts, 0);
  assert.equal(presses, 1);
});

test("fatal close failure escapes program try/catch and prevents later actions", async () => {
  const { interpreter, calls } = interruptDriver({ actStatus: "close_failed" });
  await assert.rejects(() => interpreter.run([{ op: "try", steps: [{ op: "dismiss_overlays" }],
    catch: [{ op: "click", selector: "#catch" }] }, { op: "click", selector: "#after" }]), (error) => error.code === "FATAL");
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 0);
});

test("a fatal close failure whose handler id contains timeout is not dismissed again", async () => {
  const failingRule = { ...handler(2), id: "dismiss-timeout" };
  const { interpreter, calls } = interruptDriver({ program: { interruptions: [failingRule], steps: [] }, actStatus: "close_failed" });
  await assert.rejects(() => interpreter.run([{ op: "try", steps: [{ op: "dismiss_overlays" }],
    catch: [{ op: "click", selector: "#catch" }] }, { op: "click", selector: "#after" }]), (error) => error.code === "FATAL");
  assert.equal(calls.acts, 1);
  assert.equal(calls.clicks, 0);
});

test("fatal close failure stops the current item batch even when the click was not sent", async () => {
  const { interpreter, calls, driver } = interruptDriver({ actStatus: "close_failed", job: { type: "run", kind: "web", webhook_template_submit: true,
    domains: ["threads.com"], params: {}, limits: {} } });
  interpreter.vars.items = [{ key: "first" }, { key: "second" }];
  interpreter.allowSubmit = true;
  driver.probeInterruption = async () => calls.clicks > 0
    ? { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "document-1", fingerprint: "overlay" }
    : { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "document-1" };
  driver.clickVerifiedTarget = async () => { calls.clicks++; throw new Error("click intercepted by overlay"); };
  await assert.rejects(() => interpreter.run([{ op: "for_each", list: "items", steps: [{ op: "click", selector: "#submit", submit: true }] }]),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(calls.clicks, 1, "the failed click is not repeated and the next batch item does not run");
  assert.equal(calls.acts, 1, "the fail-closed dismissal itself is attempted once");
});

test("fatal close failure stops approved-send before the next approved item", async () => {
  const program = { interruptions: [handler()], procedures: { respond: [{ op: "click", selector: "#submit", submit: true }] }, steps: [] };
  const { interpreter, calls, driver } = interruptDriver({ program, actStatus: "close_failed",
    job: { type: "send", kind: "web", domains: ["threads.com"], params: {}, limits: {} } });
  driver.probeInterruption = async () => calls.clicks > 0
    ? { status: "match", url: "https://www.threads.com/compose", page_fingerprint: "document-1", fingerprint: "overlay" }
    : { status: "no_match", url: "https://www.threads.com/compose", page_fingerprint: "document-1" };
  driver.clickVerifiedTarget = async () => { calls.clicks++; throw new Error("click intercepted by overlay"); };
  await assert.rejects(() => interpreter.sendApproved([
    { key: "first", reply: "approved first", data: {} },
    { key: "second", reply: "approved second", data: {} },
  ]), (error) => error.code === "FATAL");
  assert.equal(calls.clicks, 1, "a failed closed-dismiss path cannot send the next approved item");
  assert.equal(calls.acts, 1);
});

test("an extension PAGE_RECOVERED after dismissal stops approved-send despite not_sent", async () => {
  const program = { interruptions: [handler()], procedures: { respond: [{ op: "click", selector: "#submit", submit: true }] }, steps: [] };
  const { interpreter, calls, driver } = interruptDriver({ program,
    job: { type: "send", kind: "web", domains: ["threads.com"], params: {}, limits: {} } });
  driver.clickVerifiedTarget = async () => {
    calls.clicks++;
    throw Object.assign(new Error("страница перезагрузилась при проверке; действие не отправлено"), {
      code: "PAGE_RECOVERED", nothing_done: true, deliveryOutcome: "not_sent",
    });
  };
  await assert.rejects(() => interpreter.sendApproved([
    { key: "first", reply: "approved first", data: {} },
    { key: "second", reply: "approved second", data: {} },
  ]), (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(calls.acts, 1, "the first overlay closes once before the extension preflight recovery");
  assert.equal(calls.clicks, 1, "the next approved item is not sent after PAGE_RECOVERED");
});

test("pending verification never runs dismissal handlers", async () => {
  const program = { interruptions: [handler()], procedures: { verify: [{ op: "wait", selector: "#status", timeout: 0.01 }] }, steps: [] };
  const { interpreter, calls } = interruptDriver({ program, actStatus: "close_failed" });
  assert.equal(await interpreter.verifyPendingItem({ key: "uncertain", url: "https://www.threads.com/compose" }, "uncertain"), "pending");
  assert.equal(calls.acts, 0);
});

test("Threads task-domain aliases preserve the program allowlist", () => {
  assert.equal(interruptionHostAllowed("https://www.threads.com/", ["threads.net"]), true);
  assert.equal(interruptionHostAllowed("https://other.example/", ["threads.net"]), false);
});

// card 64: T60 Freelancehunt bids stopped at «проверенная цель изменилась перед click» although nothing was clicked
test("a verified click refused as stale or overlay_present takes a fresh snapshot and retries exactly once", async () => {
  for (const refusal of ["stale", "overlay_present"]) {
    const { driver, interpreter, calls } = interruptDriver();
    const statuses = [refusal, "clicked"];
    driver.clickVerifiedTarget = async () => { const status = statuses.shift(); if (status === "clicked") calls.clicks++; return { status }; };
    await interpreter.run([{ op: "click", selector: "#continue" }]);
    assert.equal(calls.clicks, 1, refusal);
    assert.ok(calls.logs.some((row) => /одна повторная попытка/.test(JSON.stringify(row))), refusal);
  }
});

test("a second refusal after the fresh snapshot still stops without clicking", async () => {
  const { driver, interpreter, calls } = interruptDriver();
  let attempts = 0;
  driver.clickVerifiedTarget = async () => { attempts++; return { status: "stale" }; };
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(attempts, 2);
  assert.equal(calls.clicks, 0);
});

test("a different element in place of the target after the fresh snapshot is never clicked", async () => {
  const { driver, interpreter, calls } = interruptDriver();
  const labels = [["Continue"], ["Continue"], ["Continue"], ["Delete account"]];
  const original = driver.interruptionTarget;
  driver.interruptionTarget = async (target) => ({ ...(await original(target)), consent_labels: labels.length > 1 ? labels.shift() : labels[0] });
  let attempts = 0;
  driver.clickVerifiedTarget = async () => { attempts++; return { status: "stale" }; };
  await assert.rejects(() => interpreter.run([{ op: "click", selector: "#continue" }]), /другой элемент/);
  assert.equal(attempts, 1);
  assert.equal(calls.clicks, 0);
});
