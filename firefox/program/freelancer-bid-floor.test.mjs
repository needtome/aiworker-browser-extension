import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { freelancerBidReference, freelancerBidRefusal } from "./freelancer-bid-floor.mjs";

// the texts of the live pages read on 24.11.2026
const PAGE = "Informative Business Site Creation\nOpen\n\nBids\n\n74\n\nAverage bid\n\n₹948 INR\n\nDetails\nProposals\nProject Details\n\n₹750.00 – 1,250.00 INR per hour\n\n BIDDING ENDS IN 6 DAYS";
const CARD = "AI-Powered Portfolio Site Build\nBudget ₹12,500 – 37,500 INR\n45 bids\n₹18,294 INR\naverage bid\nI need a developer";

test("the reference is the project's average bid from the page or from the listing card", () => {
  assert.deepEqual(freelancerBidReference({ text: PAGE }), { value: 948, source: "project_average", currency: "INR" });
  assert.deepEqual(freelancerBidReference({ card: CARD }), { value: 18294, source: "project_average", currency: "INR" });
  assert.equal(freelancerBidReference({ card: "Budget $2 – 8 USD per hour\n22 bids\n$8 USD per hour\naverage bid" }).value, 8);
});

test("without an average bid the reference is the middle of the budget, not its lower bound", () => {
  assert.deepEqual(freelancerBidReference({ text: "Bids\n\n0\n\nAverage bid\n\nDetails\nProposals\nProject Details\n\n$250.00 – 750.00 USD" }),
    { value: 500, source: "budget_middle", currency: "USD" });
  assert.deepEqual(freelancerBidReference({ text: "Bids\n\n149\n\nAverage bid\n\nDetails\nProposals" }).value, null, "a half-loaded page is not a reference");
});

test("half of the average, a lower budget bound and an unknown reference are refused", () => {
  const average = freelancerBidReference({ card: CARD });
  assert.match(freelancerBidRefusal(12500, average), /ниже 90% средней ставки/u);
  assert.equal(freelancerBidRefusal(18294, average), null);
  assert.equal(freelancerBidRefusal(17000, average), null);
  assert.match(freelancerBidRefusal(250, { value: 500, source: "budget_middle" }), /середины бюджета/u);
  assert.match(freelancerBidRefusal(250, { value: null }), /не с чем сверить/u);
  assert.match(freelancerBidRefusal(Number.NaN, average), /не прочитана/u);
});

function submit(price, text, step = { op: "click", selector: "#place-bid", submit: true }) {
  let clicks = 0;
  const driver = {
    url: async () => "https://www.freelancer.com/projects/cms/example/details", pageText: async () => text, pageHtml: async () => "",
    waitFor: async () => {}, waitForLoad: async () => {}, isFormControl: async () => true, fieldErrors: async () => [],
    count: async (selector) => ["#place-bid", "#bidAmountInput"].includes(selector) ? 1 : 0,
    isVisible: async (selector) => selector === "#place-bid",
    read: async (selector, { attr = "text" } = {}) => selector === "#bidAmountInput" ? `${price}` : selector === "main" && attr === "text" ? text : "",
    interruptionTarget: async () => ({ status: "unique", fingerprint: "t", page_fingerprint: "p", url: "https://www.freelancer.com/projects/cms/example/details",
      submits_form: true, consent_labels: ["Place Bid"], consent_required: false, consent_evidence_complete: true }),
    press: async () => { clicks++; }, enterSubmitsForm: async () => true,
    click: async () => { clicks++; }, clickVerifiedTarget: async () => { clicks++; return { status: "clicked" }; },
  };
  const program = { steps: [step] };
  const it = new Interpreter({ driver, program, job: { domains: ["freelancer.com"], params: {}, state: { tpl: {} } }, api: {}, human: new Pacing({ fast: true }) });
  it.allowSubmit = true;
  it.vars.item = { key: "p", url: "https://www.freelancer.com/projects/cms/example" };
  return { it, run: () => it.run(program.steps), clicks: () => clicks };
}

test("the runtime does not click Place Bid for a dumping price and keeps the reason", async () => {
  const s = submit(750, PAGE);
  await assert.rejects(s.run(), (error) => error.deliveryOutcome === "not_sent" && /Ставка не отправлена: 750 ниже/u.test(error.message));
  assert.equal(s.clicks(), 0);
  assert.equal(s.it.submitted, false);
});

test("a bid at the project's average is clicked once and its basis is kept on the item", async () => {
  const s = submit(948, PAGE);
  await s.run();
  assert.equal(s.clicks(), 1);
  assert.deepEqual([s.it.vars.item.bid_pricing.price, s.it.vars.item.bid_pricing.source], [948, "project_average"]);
});

test("Enter on the bid form meets the same floor as the button", async () => {
  const low = submit(750, PAGE, { op: "press", key: "Enter", submit: true });
  await assert.rejects(low.run(), (error) => error.deliveryOutcome === "not_sent" && /Ставка не отправлена: 750 ниже/u.test(error.message));
  assert.equal(low.clicks(), 0);
  const fine = submit(948, PAGE, { op: "press", key: "Enter", submit: true });
  await fine.run();
  assert.equal(fine.clicks(), 1);
});
