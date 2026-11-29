import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function interpreter(driver, options = {}) {
  return new Interpreter({
    driver,
    program: options.program || { steps: [] },
    job: { domains: ["freelancer.com"], params: {}, state: { tpl: {} }, ...(options.job || {}) },
    api: options.api || {},
    human: new Pacing({ fast: true }),
  });
}

const retryTargetGuard = (url) => ({ target: { selector: "#submit", allowSubmit: true }, fingerprint: "retry-target",
  page_fingerprint: "retry-document", url, submits_form: true });
const retryTargetState = (url) => ({ status: "unique", fingerprint: "retry-target", page_fingerprint: "retry-document", url,
  submits_form: true, consent_labels: ["Submit bid"], consent_required: false, consent_evidence_complete: true });

function confirmationDriver({ text = "Project details", modal = false, fields = [] } = {}) {
  return {
    url: async () => "https://www.freelancer.com/projects/123/example/",
    pageText: async () => text,
    count: async (selector) => modal && selector === '[role="dialog"]' ? 1 : 0,
    isVisible: async (selector) => modal && selector === '[role="dialog"]',
    fieldErrors: async () => fields,
    read: async () => "",
  };
}

test("Freelancer form copy does not confirm a bid and times out uncertain", async () => {
  const it = interpreter(confirmationDriver({ text: "Project details\nYour bid\nEdit your bid" }));
  await assert.rejects(it.confirmSubmit({ gone: '[role="dialog"]', timeout: 1 }, { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "uncertain");
});

test("Freelancer's success notice alone leaves the outcome uncertain", async () => {
  const it = interpreter({
    url: async () => "https://www.freelancer.com/projects/123/example/proposals",
    pageText: async () => "You've successfully placed a bid. View your performance with the new Bid Insights.",
    count: async () => 0, isVisible: async () => false, read: async () => "", fieldErrors: async () => [],
  });
  await assert.rejects(it.confirmSubmit({ gone: "#proposal-form", timeout: 1 }, { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "uncertain");
});

test("the pending-submit verify path ignores a Freelancer success notice without public proof", async () => {
  const driver = {
    url: async () => "https://www.freelancer.com/projects/123/example/proposals",
    pageText: async () => "You've successfully placed a bid. View your performance with the new Bid Insights.",
    pageHtml: async () => "",
    count: async () => 0, isVisible: async () => false, fieldErrors: async () => [], read: async () => "",
  };
  const program = { steps: [], procedures: { verify: [{ op: "set", var: "verification.status", value: "not_sent" }] } };
  const it = interpreter(driver, { program });
  const result = await it.verifyPendingItem({ key: "project-123", url: "https://www.freelancer.com/projects/123/example/" }, "project-123");
  assert.equal(result, "pending");
  assert.equal(it.verificationBlocked, true);
  assert.equal(it.sent.some((entry) => entry.key === "project-123"), false);
});

test("pending Freelancer verification does not use a success notice from another project", async () => {
  const driver = {
    url: async () => "https://www.freelancer.com/projects/999/other-project/proposals",
    pageText: async () => "You've successfully placed a bid.",
    pageHtml: async () => "",
  };
  const program = { steps: [], procedures: { verify: [{ op: "set", var: "verification.status", value: "unknown" }] } };
  const it = interpreter(driver, { program });
  const result = await it.verifyPendingItem({ key: "project-123", url: "https://www.freelancer.com/projects/123/example/" }, "project-123");
  assert.equal(result, "pending");
  assert.equal(it.verificationBlocked, true);
  assert.equal(it.sent.some((entry) => entry.key === "project-123"), false);
});

test("an explicit proposal length refusal rewrites the form once and retries the bid once", async () => {
  const original = "This is a long proposal. ".repeat(90).trim();
  const short = "I can build your responsive WordPress website and booking flow. I can start this week.";
  let clicks = 0, current = original, rewrites = 0;
  const driver = {
    url: async () => clicks > 1 ? "https://www.freelancer.com/projects/123/example/proposals" : "https://www.freelancer.com/projects/123/example/",
    pageText: async () => clicks > 1 ? "You've successfully placed a bid." : "Project details",
    pageHtml: async () => clicks > 1 ? '<section class="bid-card" data-user-id="9971"><h2>Your bid</h2></section>' : "",
    waitFor: async () => {}, count: async (selector) => selector === "#place-bid" ? 1 : selector === "[role=\"dialog\"]" ? 1 : 0,
    isVisible: async (selector) => selector === "#place-bid" || selector === '[role="dialog"]',
    interruptionTarget: async () => retryTargetState("https://www.freelancer.com/projects/123/example/"),
    isFormControl: async () => true,
    click: async () => { clicks++; },
    clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; },
    fieldErrors: async () => clicks === 1 ? [{ field: "Proposal", message: "Your proposal must not be greater than 1500 characters" }] : [],
    aiFillFormSnapshot: async () => ({ controls: [{ ref: "f1", type: "textarea", label: "Proposal" }], _refs: { controls: { f1: "#proposal" } } }),
    read: async (selector, { attr = "text" } = {}) => selector === "#proposal" && attr === "value" ? current : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      if (mutation.selector === "#proposal") current = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
  };
  const program = { steps: [{ op: "click", selector: "#place-bid", submit: true,
    confirm: { gone: "#proposal-form", timeout: 1, timeout_outcome: "uncertain" } }] };
  const it = interpreter(driver, { program, job: { params: { freelancer_user_id: "9971" } }, api: {
    ai: async ({ instruction, data }) => { rewrites++; assert.match(instruction, /1500/); assert.equal(data.max_chars, 1500); return { text: short }; },
  } });
  it.allowSubmit = true;
  it.vars.item = { key: "project-123", url: "https://www.freelancer.com/projects/123/example/" };
  it.vars.d = { reply: original };

  await it.run(program.steps);

  assert.equal(clicks, 2);
  assert.equal(rewrites, 1);
  assert.equal(current, short);
  assert.equal(it.vars.d.reply, short);
  assert.equal(it.submitted, true);
});

test("Freelancer bid validation errors inside the modal are not_sent with the site's text", async () => {
  const it = interpreter(confirmationDriver({ modal: true, fields: [{ field: "Bid amount", message: "Minimum bid is $75" }] }));
  await assert.rejects(
    it.confirmSubmit({ gone: '[role="dialog"]', timeout: 1, timeout_outcome: "uncertain", minimum_retry: {} }, { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "not_sent" && /Minimum bid is \$75/u.test(error.message),
  );
});

test("Freelancer's visible proposal length message is a definite not_sent result even outside a modal", async () => {
  const it = interpreter({
    url: async () => "https://www.freelancer.com/projects/123/example/",
    pageText: async () => "Your proposal must not be greater than 1500 characters.",
    count: async () => 0, isVisible: async () => false, read: async () => "", fieldErrors: async () => [],
  });
  await assert.rejects(it.confirmSubmit({ gone: "#proposal-form", timeout: 1 }, { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "not_sent" && /proposal must not be greater than 1500 characters/iu.test(error.message));
});

test("Freelancer bid without a success marker or modal error stays uncertain", async () => {
  const it = interpreter(confirmationDriver());
  await assert.rejects(
    it.confirmSubmit({ gone: '[role="dialog"]', timeout: 1, timeout_outcome: "uncertain" }, { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "uncertain",
  );
});

test("Freelancer checks the public bids API and matches the configured account ID", async () => {
  const requests = [];
  const driver = {
    url: async () => "https://www.freelancer.com/projects/mern/41999/informational-website/",
    pageText: async () => "Project details",
    pageHtml: async () => '<main data-project-id="41999">Project details</main>',
    request: async (url) => {
      requests.push(url);
      return { ok: true, status: 200, body: JSON.stringify(url.includes("/bids/")
        ? { result: { bids: [{ bidder_id: 9971 }] } }
        : { result: { project: { status: "active" } } }) };
    },
    count: async () => 0, isVisible: async () => false, read: async () => "", fieldErrors: async () => [],
  };
  const it = interpreter(driver, { job: { params: { freelancer_user_id: "9971" } } });
  const result = await it.freelancerBidStatus("Project details");
  assert.equal(result?.success, true);
  assert.ok(requests.some((url) => url === "https://www.freelancer.com/api/projects/0.1/projects/41999/bids/?limit=100&offset=0"));
});

test("Freelancer marks a closed project not_sent when the bid API has no own row", async () => {
  const driver = {
    url: async () => "https://www.freelancer.com/projects/mern/41999/informational-website/",
    pageText: async () => "Project details",
    pageHtml: async () => '<main data-project-id="41999">Project details</main>',
    request: async (url) => ({ ok: true, status: 200, body: JSON.stringify(url.includes("/bids/")
      ? { result: { bids: [] } }
      : { result: { project: { status: "frozen" } } }) }),
    count: async () => 0, isVisible: async () => false, read: async () => "", fieldErrors: async () => [],
  };
  const it = interpreter(driver, { job: { params: { freelancer_user_id: "9971" } } });
  await assert.rejects(it.confirmSubmit({ gone: "#bid-form", timeout: 2 }, { op: "click" }, "Project details"),
    (error) => error.code === "BID_TARGET_SKIPPED" && error.deliveryOutcome === "not_sent"
      && /закрыт или заморожен/u.test(error.skipReason) && /Не отправлено/u.test(error.message));
});

test("Freelancer confirmation reloads the project and accepts the refreshed own-bid card", async () => {
  let html = "<main><p>Project details</p></main>";
  let reloads = 0;
  const driver = {
    url: async () => "https://www.freelancer.com/projects/123/example/",
    pageText: async () => "Project details",
    pageHtml: async () => html,
    reload: async () => {
      reloads += 1;
      html = '<main><section class="bid-card" data-user-id="9971"><h2>Your bid</h2><button>Edit bid</button></section></main>';
    },
    count: async () => 0,
    isVisible: async () => false,
    read: async () => "",
    fieldErrors: async () => [],
  };
  const it = interpreter(driver, { job: { params: { freelancer_user_id: "9971" } } });
  await it.confirmSubmit({ reload_project: true, timeout: 2, timeout_outcome: "uncertain" }, { op: "click" }, "Project details");
  assert.equal(reloads, 1);
});

test("a generic success phrase on the project page is not bid confirmation", async () => {
  const it = interpreter(confirmationDriver({ text: "Project details" }));
  await assert.rejects(
    it.confirmSubmit({ gone: '[role="dialog"]', success_text: "Project details", timeout: 1, timeout_outcome: "uncertain" },
      { op: "click" }, "Project details"),
    (error) => error.deliveryOutcome === "uncertain",
  );
});

test("the bid stays at project budget unless the form shows a higher minimum", async () => {
  let bid = "40";
  const driver = {
    url: async () => "https://www.freelancer.com/projects/123/example/",
    read: async (selector, { attr = "text" } = {}) => selector === "#bid" && attr === "value" ? bid
      : selector === "#minimum" ? "Minimum bid: $75" : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      if (mutation.selector === "#bid") bid = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
  };
  const it = interpreter(driver);
  it.vars.bid_amount = "40";
  it.interruptionTargetGuard = retryTargetGuard("https://www.freelancer.com/projects/123/example/");
  await it.prepareMinimumBid({ minimum_retry: { currency: "USD", price_var: "bid_amount", expected_price_var: "expected_bid",
    selector: "#bid", minimum_selector: "#minimum" } });
  assert.equal(bid, "75");
  assert.equal(it.vars.bid_amount, "75");
  assert.equal(it.vars.expected_bid, "75");
});

test("the amount field is set to the project budget when its default differs", async () => {
  let bid = "10";
  const driver = {
    url: async () => "https://www.freelancer.com/projects/123/example/",
    read: async (selector, { attr = "text" } = {}) => selector === "#bid" && attr === "value" ? bid
      : selector === "#minimum" ? "Minimum bid: $30" : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      if (mutation.selector === "#bid") bid = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
  };
  const it = interpreter(driver);
  it.vars.bid_amount = "40";
  it.interruptionTargetGuard = retryTargetGuard("https://www.freelancer.com/projects/123/example/");
  await it.prepareMinimumBid({ minimum_retry: { currency: "USD", price_var: "bid_amount", expected_price_var: "expected_bid",
    selector: "#bid", minimum_selector: "#minimum" } });
  assert.equal(bid, "40");
  assert.equal(it.vars.expected_bid, "40");
});

test("minimum-bid preparation checks its guarded form destination before changing the amount", async () => {
  let currentUrl = "https://www.freelancer.com/projects/123/example/", bid = "10", rawWrites = 0, guardedWrites = 0;
  const driver = {
    url: async () => currentUrl,
    read: async (selector, { attr = "text" } = {}) => {
      if (selector === "#bid" && attr === "value") return bid;
      if (selector === "#minimum") { currentUrl = "https://www.freelancer.com/projects/changed/999/"; return "Minimum bid: $75"; }
      return "";
    },
    setValue: async (_selector, value) => { rawWrites++; bid = String(value); },
    setValueVerifiedTarget: async (_target, expected, _mutation) => {
      guardedWrites++;
      return currentUrl === expected.url ? { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url } : { status: "stale" };
    },
  };
  const it = interpreter(driver);
  it.vars.bid_amount = "40";
  it.interruptionTargetGuard = { ...retryTargetGuard("https://www.freelancer.com/projects/123/example/"),
    target: { selector: "#submit", allowSubmit: true } };
  await assert.rejects(() => it.prepareMinimumBid({ minimum_retry: { currency: "USD", price_var: "bid_amount", expected_price_var: "expected_bid",
    selector: "#bid", minimum_selector: "#minimum" } }),
  (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(guardedWrites, 1, "the amount mutation is one atomic target-and-destination operation");
  assert.equal(rawWrites, 0, "a changed route never receives an unguarded setter");
  assert.equal(bid, "10");
});

test("Freelancehunt retries one too-low bid at the project budget and records the price change", async () => {
  let price = "350", clicks = 0;
  const driver = {
    url: async () => "https://freelancehunt.com/en/project/example/123.html",
    interruptionTarget: async () => retryTargetState("https://freelancehunt.com/en/project/example/123.html"),
    pageText: async () => clicks ? "Your bid has been submitted successfully." : "The budget you entered is too low.",
    count: async () => 0, isVisible: async () => false,
    semanticSelector: async () => "#cost",
    read: async (selector, { attr = "text" } = {}) => selector === "#cost" && attr === "value" ? price : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      if (expected.url !== "https://freelancehunt.com/en/project/example/123.html") return { status: "stale" };
      if (mutation.selector === "#cost") price = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
    clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; },
    click: async () => { clicks++; },
  };
  const it = interpreter(driver);
  it.vars.fh_price = "350"; it.vars.fh_expected_price = "350"; it.vars.fh_budget = "555";
  it.interruptionTargetGuard = retryTargetGuard("https://freelancehunt.com/en/project/example/123.html");
  it.vars.item = { key: "fh-123", bid_pricing: { price: 350, currency: "USD", median: 350, sample_size: 5, source: "median" }, data: { preserved: true } };
  const step = { op: "click", submit: true, confirm: { gone: "#bid-form", success_text: "bid has been submitted successfully", timeout: 1,
    minimum_retry: { currency: "USD", price_var: "fh_price", expected_price_var: "fh_expected_price", budget_var: "fh_budget", selector: "#cost" } } };
  const error = Object.assign(new Error("field Cost * USD: The budget you entered is too low."), { deliveryOutcome: "not_sent" });

  assert.equal(await it.retryMinimumAfterRefusal(step, "#submit", error), true);
  assert.equal(clicks, 1);
  assert.equal(price, "555");
  assert.equal(it.vars.fh_price, "555");
  assert.deepEqual({ price: it.vars.item.bid_pricing.price, source: it.vars.item.bid_pricing.source, old_price: it.vars.item.bid_pricing.old_price,
    new_price: it.vars.item.bid_pricing.new_price, retry_reason: it.vars.item.bid_pricing.retry_reason },
  { price: 555, source: "site_budget", old_price: 350, new_price: 555, retry_reason: "site_rejected_price_as_below_minimum" });
  assert.equal(it.vars.item.data.preserved, true);
  assert.equal(it.vars.item.data.bid_pricing.new_price, 555);
});

test("Freelancehunt retries at the exact minimum when the refusal states it", async () => {
  let price = "350", clicks = 0;
  const driver = {
    url: async () => "https://freelancehunt.com/en/project/example/123.html",
    interruptionTarget: async () => retryTargetState("https://freelancehunt.com/en/project/example/123.html"),
    pageText: async () => clicks ? "Your bid has been submitted successfully." : "",
    count: async () => 0, isVisible: async () => false, semanticSelector: async () => "#cost",
    read: async (selector, { attr = "text" } = {}) => selector === "#cost" && attr === "value" ? price : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      if (expected.url !== "https://freelancehunt.com/en/project/example/123.html") return { status: "stale" };
      if (mutation.selector === "#cost") price = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
    clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; }, click: async () => { clicks++; },
  };
  const it = interpreter(driver);
  it.vars.fh_price = "350"; it.vars.fh_expected_price = "350"; it.vars.fh_budget = "555";
  it.interruptionTargetGuard = retryTargetGuard("https://freelancehunt.com/en/project/example/123.html");
  it.vars.item = { bid_pricing: { price: 350, currency: "USD", source: "median" } };
  const step = { op: "click", submit: true, confirm: { gone: "#bid-form", success_text: "bid has been submitted successfully", timeout: 1,
    minimum_retry: { currency: "USD", price_var: "fh_price", expected_price_var: "fh_expected_price", budget_var: "fh_budget", selector: "#cost" } } };
  const error = Object.assign(new Error("Minimum project budget is 600 USD"), { deliveryOutcome: "not_sent" });

  assert.equal(await it.retryMinimumAfterRefusal(step, "#submit", error), true);
  assert.equal(clicks, 1);
  assert.equal(price, "600");
  assert.deepEqual([it.vars.item.bid_pricing.source, it.vars.item.bid_pricing.old_price, it.vars.item.bid_pricing.new_price,
    it.vars.item.bid_pricing.minimum], ["site_minimum", 350, 600, 600]);
});

test("a minimum-bid retry atomically binds its target before form mutation and refuses a changed destination", async () => {
  let price = "350", currentUrl = "https://freelancehunt.com/en/project/example/123.html", setCalls = 0, rawClicks = 0, guardedClicks = 0, targetChecks = 0;
  const originalUrl = currentUrl;
  const driver = {
    url: async () => currentUrl,
    pageText: async () => "",
    interruptionTarget: async () => { targetChecks++; return retryTargetState(currentUrl); },
    read: async (selector, { attr = "text" } = {}) => selector === "#cost" && attr === "value" ? price : "",
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      setCalls++;
      if (currentUrl !== expected.url) return { status: "stale" };
      price = String(mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
    click: async () => { rawClicks++; },
    clickVerifiedTarget: async (_target, expected) => {
      guardedClicks++;
      return { status: currentUrl === expected.url ? "clicked" : "stale" };
    },
  };
  const it = interpreter(driver);
  it.vars.fh_price = "350"; it.vars.fh_expected_price = "350"; it.vars.fh_budget = "555";
  it.interruptionPermitPassed = true;
  const step = { op: "click", selector: "#submit", submit: true, confirm: { minimum_retry: { currency: "USD", price_var: "fh_price",
    expected_price_var: "fh_expected_price", budget_var: "fh_budget", selector: "#cost" } } };
  await it.captureInterruptionTargetForStep(step);
  assert.deepEqual(it.interruptionTargetGuard, retryTargetGuard(originalUrl), "minimum-retry steps pin a target even without declared overlay handlers");
  currentUrl = "https://freelancehunt.com/en/project/changed/999.html";
  const refusal = Object.assign(new Error("Minimum project bid is 600 USD"), { deliveryOutcome: "not_sent" });

  await assert.rejects(() => it.retryMinimumAfterRefusal(step, "#submit", refusal),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(targetChecks, 1, "the target is captured before the retry; mutation revalidates it inside its one-shot page operation");
  assert.equal(setCalls, 1, "the guarded mutation is sent exactly once and rejects the changed destination atomically");
  assert.equal(price, "350", "a changed destination is rejected before the new form receives a value");
  assert.equal(guardedClicks, 0, "the stale target never reaches click");
  assert.equal(rawClicks, 0, "a changed destination never receives the raw fallback click");
});

test("a minimum-bid retry fails fatally when its guarded setter is unavailable", async () => {
  let price = "350", rawWrites = 0, clicks = 0;
  const driver = {
    url: async () => "https://freelancehunt.com/en/project/example/123.html",
    pageText: async () => "",
    semanticSelector: async () => "#cost",
    read: async (selector, { attr = "text" } = {}) => selector === "#cost" && attr === "value" ? price : "",
    setValue: async (_selector, value) => { rawWrites++; price = String(value); },
    clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; },
  };
  const it = interpreter(driver);
  it.vars.fh_price = "350"; it.vars.fh_expected_price = "350"; it.vars.fh_budget = "555";
  it.interruptionTargetGuard = retryTargetGuard("https://freelancehunt.com/en/project/example/123.html");
  const step = { op: "click", submit: true, confirm: { minimum_retry: { currency: "USD", price_var: "fh_price",
    expected_price_var: "fh_expected_price", budget_var: "fh_budget", selector: "#cost" } } };
  const refusal = Object.assign(new Error("Minimum project bid is 600 USD"), { deliveryOutcome: "not_sent" });

  await assert.rejects(() => it.retryMinimumAfterRefusal(step, "#submit", refusal),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(rawWrites, 0, "an unsupported executor never falls back to a raw field write");
  assert.equal(price, "350");
  assert.equal(clicks, 0, "missing atomic setter stops before the retry submit");
});

test("a Freelancer length retry pins the submit target before asynchronous rewriting and rejects a changed route before mutation", async () => {
  const originalUrl = "https://www.freelancer.com/projects/123/example/";
  let currentUrl = originalUrl, text = "This proposal is intentionally much longer than the site limit.", guardedWrites = 0, rawWrites = 0, clicks = 0;
  const driver = {
    url: async () => currentUrl,
    interruptionTarget: async () => retryTargetState(currentUrl),
    aiFillFormSnapshot: async () => ({ controls: [{ ref: "proposal", type: "textarea", label: "Bid proposal" }],
      _refs: { controls: { proposal: "#proposal" } } }),
    read: async (selector, { attr = "text" } = {}) => selector === "#proposal" && attr === "value" ? text : "",
    setValue: async (_selector, value) => { rawWrites++; text = String(value); },
    setValueVerifiedTarget: async (_target, expected, mutation) => {
      guardedWrites++;
      if (currentUrl !== expected.url) return { status: "stale" };
      text = mutation.value;
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
    clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; },
  };
  const it = interpreter(driver, { api: { ai: async () => {
    currentUrl = "https://www.freelancer.com/projects/changed/999/";
    return { text: "Short proposal." };
  } } });
  it.interruptionPermitPassed = true;
  it.vars.d = { reply: text };
  const step = { op: "click", selector: "#submit", submit: true, confirm: { timeout: 1 } };
  const refusal = Object.assign(new Error("Proposal must not be greater than 20 characters"), { deliveryOutcome: "not_sent" });

  await assert.rejects(() => it.retryFreelancerLengthAfterRefusal(step, "#submit", refusal),
    (error) => error.code === "FATAL" && error.deliveryOutcome === "not_sent");
  assert.equal(guardedWrites, 1, "the rewrite is applied only through the guarded one-shot mutation");
  assert.equal(rawWrites, 0, "no raw setter targets the replacement page");
  assert.equal(text, "This proposal is intentionally much longer than the site limit.");
  assert.equal(clicks, 0, "a changed route stops before the retry click");
});

test("a contradictory persona skip reason cannot authorize a Freelancer bid", async () => {
  let clicks = 0, asks = 0;
  const program = { steps: [
    { op: "persona_reply", text: "{{item.description}}", instruction: "Assess the project", into: "d" },
    { op: "click", selector: "#place-bid", submit: true },
  ] };
  const driver = {
    url: async () => "https://www.freelancer.com/projects/123/example/",
    pageText: async () => "We need an informational website.",
    click: async () => { clicks++; },
    count: async () => 0,
    isVisible: async () => false,
  };
  const it = interpreter(driver, { program, api: { personaReply: async () => ++asks === 1
    ? { decision: "respond", reason: "пропуск: не подходит", reply: "A bid that must not be sent." }
    : { decision: "respond", reason: "Needs owner review", reply: "", status: "pending_approval" } } });
  it.vars.item = { key: "project-123", url: "https://www.freelancer.com/projects/123/example/", description: "We need an informational website." };
  it.allowSubmit = true;
  it.decision = { action: "send", allow_submit: true, reply: "stale prior reply" };
  await assert.rejects(it.run(program.steps), (error) => error.code === "APPROVAL_DRAFT");
  assert.equal(asks, 2, "rejected skip evidence gets exactly one second ask");
  assert.equal(it.vars.d.decision, "respond");
  assert.notEqual(it.vars.d.allow_submit, true);
  assert.equal(it.vars.d.reply, "A bid that must not be sent.", "a second empty answer keeps the first draft for owner review");
  assert.equal(it.allowSubmit, false);
  assert.equal(it.submitted, false);
  assert.equal(clicks, 0);
  assert.equal(it.sent.length, 0);
});

test("a structured Freelancer skip remains terminal", async () => {
  let asks = 0, clicks = 0;
  const program = { steps: [
    { op: "persona_reply", text: "{{item.description}}", instruction: "Assess the project", into: "d" },
    { op: "click", selector: "#place-bid", submit: true },
  ] };
  const driver = { url: async () => "https://www.freelancer.com/projects/123/example/", pageText: async () => "Must use Python.",
    click: async () => { clicks++; }, count: async () => 0, isVisible: async () => false };
  const it = interpreter(driver, { program, api: { personaReply: async () => { asks++; return {
    decision: "skip", skip_policy: "closed_list", skip_reason_code: "mandatory_python", skip_quote: "Must use Python.", reason: "Required Python.", reply: "",
  }; } } });
  it.vars.item = { key: "project-123", url: "https://www.freelancer.com/projects/123/example/", description: "Must use Python." };
  await it.run(program.steps);
  assert.equal(asks, 1);
  assert.equal(it.vars.d.decision, "skip");
  assert.equal(it.allowSubmit, false);
  assert.equal(clicks, 0);
});
