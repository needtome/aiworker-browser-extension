import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calculateFreelancehuntBidPricing } from "./freelancehunt-bid-pricing.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

test("uses the median of three visible offers and median delivery days", () => {
  const result = calculateFreelancehuntBidPricing({ text: fixture("freelancehunt-bids-visible.html"), currency: "UAH" });
  assert.deepEqual({ price: result.price, median: result.median, sample_size: result.sample_size, days: result.days, source: result.source },
    { price: 1200, median: 1200, sample_size: 3, days: 6, source: "median" });
});

test("uses an odd and an even five-bid sample median and rounds up so price never falls below it", () => {
  const text = "Bids (5)\nA 1 201 UAH 2 days\nB 1 206 UAH 4 days\nC 1 219 UAH 6 days\nD 1 240 UAH 8 days\nE 1 299 UAH 10 days";
  const result = calculateFreelancehuntBidPricing({ text, currency: "UAH" });
  assert.equal(result.median, 1219); assert.equal(result.price, 1220); assert.equal(result.sample_size, 5); assert.equal(result.days, 6);
});

test("converts mixed UAH and USD offers through NBU rates before computing the median", () => {
  const result = calculateFreelancehuntBidPricing({ text: "Bids\nA 100 USD 2 days\nB 4 000 UAH 4 days\nC 110 USD 6 days", currency: "UAH", rates: [{ cc: "USD", rate: 40 }] });
  assert.equal(result.sample_size, 3); assert.equal(result.median, 4000); assert.equal(result.price, 4000);
});

test("reads the saved Freelancehunt Proposals card where currency precedes the amount", () => {
  const result = calculateFreelancehuntBidPricing({ text: fixture("freelancer-bid-proposals-tab.html"), currency: "USD" });
  assert.deepEqual([result.price, result.median, result.sample_size, result.source], [250, 250, 1, "median"]);
});

test("uses project budget or fallback with the stated minimum when there are no visible bids", () => {
  assert.equal(calculateFreelancehuntBidPricing({ text: "Project\nBudget 500 UAH", currency: "UAH", budget: "500", fallback: "777", minimum: "600" }).price, 600);
  assert.equal(calculateFreelancehuntBidPricing({ text: "Project\nБюджет 5 000 грн", currency: "UAH", fallback: "777" }).price, 5000);
  const fallback = calculateFreelancehuntBidPricing({ text: "Project", currency: "USD", fallback: "30" });
  assert.deepEqual([fallback.price, fallback.sample_size, fallback.source], [30, 0, "fallback"]);
});

test("raises a visible median to the stated minimum and retains the project budget", () => {
  const text = "Project\nBudget: 500 USD\nMinimum project budget is 600 USD\nBids (3)\nA 300 USD\nB 350 USD\nC 400 USD";
  const result = calculateFreelancehuntBidPricing({ text, currency: "USD" });
  assert.deepEqual([result.price, result.median, result.minimum, result.project_budget, result.sample_size], [600, 350, 600, 500, 3]);
  assert.equal(calculateFreelancehuntBidPricing({ text, currency: "USD", minimum: "625" }).price, 625);
});

test("records hidden bids and uses the protected fallback when bid amounts are not visible", () => {
  const result = calculateFreelancehuntBidPricing({ text: fixture("freelancehunt-bids-hidden.html"), currency: "USD", fallback: "30" });
  assert.deepEqual([result.price, result.sample_size, result.source], [30, 0, "hidden_fallback"]);
});

// the hidden «Proposals» tab of a live project page, 24.11.2026: 18 of 43 bids went out at the 777 fallback because it was never read
const CARDS = ["Illia N. 0 0 Projects - Rating - Rating 479 Budget: 1200 UAH Deadline: 1 day Вітаю! Зроблю за 1200 грн за 1 день",
  "Serhii H.\nRating\n329\n\nBudget:\n700 UAH\nDeadline:\n3 days\n\nВітаю!", "Serhii F. Rating 1 199 Бюджет: 2 000 UAH Термін: 2 дні Вітаю",
  "Ivan Budget: 800 UAH Deadline: 1 day", "Daniil Budget: 1500 UAH Deadline: 2 days"];

test("the median comes from the proposal cards of the hidden tab, not from the fallback price", () => {
  const result = calculateFreelancehuntBidPricing({ text: "Proposals\n184\nDiscussions", bids: CARDS, currency: "UAH", fallback: "777" });
  assert.deepEqual([result.price, result.median, result.sample_size, result.days, result.source], [1200, 1200, 5, 2, "median"]);
});

test("cards converted to another currency and cards with unreadable prices", () => {
  assert.equal(calculateFreelancehuntBidPricing({ bids: ["Budget: 100 USD Deadline: 2 days"], currency: "UAH", rates: [{ cc: "USD", rate: 40 }], fallback: "777" }).price, 4000);
  assert.throws(() => calculateFreelancehuntBidPricing({ bids: ["Illia N. new layout"], currency: "UAH", fallback: "777" }), /цены не прочитаны/u);
  assert.equal(calculateFreelancehuntBidPricing({ bids: ["Bid is hidden"], currency: "UAH", fallback: "777" }).source, "hidden_fallback");
});

test("a page that shows bids but yields no readable prices still gets the budget, and says so", () => {
  const result = calculateFreelancehuntBidPricing({ text: "Bids (58)\nsomething unreadable here", currency: "UAH", budget: "5000", rule: "median" });
  assert.equal(result.source, "project_budget"); assert.equal(result.price, 5000);
  assert.equal(result.bids_declared, 58); assert.equal(result.bids_unread, true); assert.equal(result.sample_size, 0);
  const noBids = calculateFreelancehuntBidPricing({ text: "Bids (0)\nno offers yet", currency: "UAH", budget: "5000", rule: "median" });
  assert.equal(noBids.bids_unread, undefined); assert.equal(noBids.sample_size, 0);
  const read = calculateFreelancehuntBidPricing({ text: "Bids (3)\nA 100 UAH 2 days\nB 200 UAH 4 days\nC 300 UAH 6 days", currency: "UAH" });
  assert.equal(read.sample_size, 3); assert.equal(read.bids_declared, undefined); assert.equal(read.bids_unread, undefined);
});

const offers = (...prices) => prices.map((price) => `Freelancer\nBudget: ${price} UAH Deadline: 3 days`);
const priced = (prices, extra = {}) => calculateFreelancehuntBidPricing({ text: "", currency: "UAH", bids: offers(...prices), statistic: "average", ...extra });

test("statistic average takes the average of the visible offers and rounds up", () => {
  const result = priced([1000, 2000, 4500]);
  assert.deepEqual([result.price, result.average, result.median, result.source, result.sample_size], [2500, 2500, 2000, "average", 3]);
  assert.equal(priced([1000, 1001]).price, 1010);
  assert.equal(calculateFreelancehuntBidPricing({ text: "", currency: "UAH", bids: offers(1000, 2000, 4500) }).price, 2000, "without the setting the price is the median");
});

test("one very high offer does not lift the average above the project's budget", () => {
  assert.equal(priced([1000, 2000, 9000], { budget: "3000" }).price, 3000, "fewer than four offers: the budget holds the average");
  assert.equal(priced([1000, 1500, 2000], { budget: "3000" }).price, 1500, "an average below the budget stays");
  assert.equal(priced([4000, 4000, 4000], { budget: "3000" }).price, 4000, "offers that are all above the budget keep the price of today's median rule");
  assert.equal(priced([1000, 1500, 2000], { minimum: "2500" }).price, 2500, "the form's minimum still goes first");
});

test("without offers, with hidden offers or with the budget rule the average changes nothing", () => {
  assert.deepEqual([priced([], { budget: "5000" }).price, priced([], { budget: "5000" }).source], [5000, "project_budget"]);
  assert.equal(priced([], { fallback: "777" }).price, 777);
  assert.equal(priced([1000, 2000], { budget: "5000", rule: "budget" }).price, 5000);
  assert.throws(() => calculateFreelancehuntBidPricing({ text: "", currency: "UAH", bids: ["unreadable card"], budget: "5000", statistic: "average" }), /цены не прочитаны/u);
});

test("absurd offers are left out of the average of four and more", () => {
  assert.equal(priced([1000, 1500, 2000, 90000]).price, 1500, "median 1750: 90 000 is over five times");
  assert.equal(priced([1000, 1500, 2000, 90000], { budget: "3000" }).price, 1500);
  assert.equal(priced([1, 1000, 1500, 2000]).price, 1500, "median 1250: 1 is under a fifth");
  assert.equal(priced([1000, 1000, 1000, 5000]).price, 2000, "exactly five times stays");
  assert.equal(priced([1000, 1000, 1000, 5001]).price, 1000);
  assert.equal(priced([200, 1000, 1000, 1000]).price, 800, "exactly a fifth stays");
  assert.equal(priced([1000, 1500, 90000]).price, 30840, "three offers are averaged as they are");
  assert.equal(priced([1000, 1500, 2000, 90000]).sample_size, 4, "the sample still says how many offers were read");
});
