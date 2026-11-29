import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Interpreter } from "./interpreter.mjs";
import { fetchInPage } from "./page-functions.mjs";
import { Pacing } from "./pacing.mjs";

const fixture = (name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8")
  .replace(/<[^>]*>/gu, " ").replace(/[ \t]+/gu, " ").replace(/\s*\n\s*/gu, "\n").trim();
const definition = JSON.parse(readFileSync(fileURLToPath(new URL("../../../laravel/resources/automation-templates/fh_bid.json", import.meta.url)), "utf8"));
const rates = JSON.parse(fixture("freelancehunt-nbu-rates.json").replace(/\s+/gu, " "));

function makeRuntime({ currency = "PLN", formFixture = "freelancehunt-bid-pln.html", firstMinimum = "", secondMinimum = "", price = "30", projectText = "Open for proposals\nBudget: 500 EUR" } = {}) {
  let state = "project", attempts = 0, permitCalls = 0, fxCalls = 0, value = "";
  const formText = fixture(formFixture);
  const fieldLabel = formText.match(/Cost \* (?:UAH|USD|EUR|PLN|GBP)/u)?.[0] || `Cost * ${currency}`;
  const pageText = () => state === "project" ? projectText : state === "success" ? fixture("freelancehunt-bid-success.html")
    : state === "minimum" ? fixture(firstMinimum) : state === "minimum-next" ? fixture(secondMinimum) : formText;
  const driver = {
    url: async () => "https://freelancehunt.com/project/test-project/",
    title: async () => "Open project",
    goto: async (url) => ({ status: 200, url }),
    waitForLoad: async () => {},
    pageState: async () => "ok",
    pageText: async () => pageText(),
    textLength: async () => pageText().length,
    semanticSelector: async (binding) => {
      const names = (binding.any || []).join(" ");
      if (binding.by === "button" && binding.pick === "submit") return "submit-button";
      if (binding.by === "button" && /Make a bid|Place a bid|Сделать ставку|Зробити ставку/.test(names)) return "open-button";
      if (binding.by === "role" && /Proposal text|Comment/.test(names)) return "text-input";
      if (binding.by === "role" && (binding.role === "textbox" || binding.role?.includes?.("textbox")) && /Cost|Price|Budget|Цена|Стоимость|Вартість/.test(names)) return "price-input";
      if (binding.by === "role" && (binding.role === "textbox" || binding.role?.includes?.("textbox")) && /Completion time|Days|Срок|Термін/.test(names)) return "days-input";
      if (binding.by === "label" && /Proposal|Comment|Message|Текст ставки/.test(names)) return "text-input";
      if (binding.by === "role" && /Войти|Увійти|Log in|Sign in/.test(names)) return null;
      return null;
    },
    count: async (selector) => selector === "#bid-form" ? (state === "success" ? 0 : 1) : ["open-button", "submit-button", "price-input", "days-input", "text-input"].includes(selector) ? 1 : 0,
    isVisible: async (selector) => (await driver.count(selector)) > 0,
    read: async (selector, { attr = "text" } = {}) => {
      if (selector === "body") return pageText();
      if (selector === "price-input" && attr === "label") return fieldLabel;
      if (selector === "price-input" && attr === "value") return value;
      if (selector === "text-input" && attr === "value") return "Approved bid text";
      if (selector === "days-input" && attr === "value") return "3";
      return "";
    },
    setValue: async (selector, next) => { if (selector === "price-input") value = `${next}`; },
    click: async (selector) => {
      if (selector === "open-button") { state = "form"; return; }
      if (selector !== "submit-button") return;
      attempts += 1;
      const minimum = attempts === 1 ? firstMinimum : attempts === 2 ? secondMinimum : "";
      state = minimum ? (attempts === 1 ? "minimum" : "minimum-next") : "success";
    },
    // the guarded driver calls (24.11.2026): the target is bound to one document and destination; the value and the click go through it
    interruptionTarget: async (target) => ({ status: "unique", fingerprint: `target:${target.selector}`, stable_fingerprint: `stable:${target.selector}`,
      page_fingerprint: "document-1", url: await driver.url(), submits_form: target.selector === "submit-button", consent_labels: ["Send bid"],
      consent_required: false, consent_evidence_complete: true }),
    setValueVerifiedTarget: async (target, expected, mutation) => {
      assert.equal(target.selector, "submit-button"); assert.equal(expected.fingerprint, "target:submit-button");
      await driver.setValue(mutation.selector, mutation.value);
      return { status: "updated", page_fingerprint: expected.page_fingerprint, url: expected.url };
    },
    clickVerifiedTarget: async (target, expected) => {
      assert.equal(expected.fingerprint, `target:${target.selector}`);
      await driver.click(target.selector);
      return { status: "clicked" };
    },
    fieldErrors: async () => {
      const message = state === "minimum" ? pageText() : state === "minimum-next" ? pageText() : "";
      return message ? [{ field: `Cost * ${currency}`, message }] : [];
    },
    fetchPage: async ({ url, credentials, sameHost, timeout }) => {
      fxCalls += 1;
      assert.match(url, /^https:\/\/bank\.gov\.ua\/NBUStatService\/v1\/statdirectory\/exchange\?json$/);
      assert.equal(credentials, "omit", "the public API must not receive the Freelancehunt session cookies");
      assert.equal(sameHost, "bank.gov.ua", "redirects must remain on the fixed public API host");
      assert.equal(timeout, 15000);
      return { status: 200, ok: true, t: JSON.stringify(rates), url };
    },
    screenshot: async () => new Uint8Array([1, 2, 3]),
  };
  const interpreter = new Interpreter({ driver, program: { start_url: "https://freelancehunt.com/", steps: definition.steps },
    job: { domains: definition.domains, params: {}, state: { tpl: { project_url: "https://freelancehunt.com/project/test-project/", text: "Approved bid text", price, price_uah: "777", days: "3", currency: "", sample_title: "", mode: "submit" } } },
    api: { permit: async () => { permitCalls += 1; return { ok: true, key: "project-1", action_id: "approved" }; } }, human: new Pacing({ fast: true }) });
  interpreter.allowSubmit = true;
  return { interpreter, stats: () => ({ attempts, permitCalls, fxCalls, price: value, state }) };
}

async function runToStop(interpreter) {
  await assert.rejects(interpreter.run(interpreter.program.steps), (error) => error.code === "STOP_RUN" && error.mode === "ok");
}

test("a PLN price field is read from its own label and 30 USD converts to PLN rounded up", async () => {
  const { interpreter, stats } = makeRuntime();
  await runToStop(interpreter);
  assert.deepEqual(stats(), { attempts: 1, permitCalls: 1, fxCalls: 1, price: "118", state: "success" });
});

test("the bid submit log renders its structured button selector as readable text", async () => {
  const { interpreter } = makeRuntime();
  await runToStop(interpreter);
  const sent = interpreter.rows.find((row) => row.m.startsWith("отправлено:"));
  assert.equal(sent?.m, "отправлено: Отправить ставку / Подать ставку / Сделать ставку");
  assert.ok(sent.m.length <= 120);
  assert.doesNotMatch(sent?.m || "", /\[object Object\]/);
});

test("a project budget in the form currency replaces the default price", async () => {
  for (const [line, price] of [["2 470 PLN", "2470"], ["2,470 PLN", "2470"], ["900 PLN", "900"]]) {
    const { interpreter, stats } = makeRuntime({ projectText: `Open for proposals\nWhat categories?\n${line}` });
    await runToStop(interpreter);
    assert.equal(stats().price, price);
  }
});

test("a project budget in another currency keeps the default price", async () => {
  const { interpreter, stats } = makeRuntime({ projectText: "Open for proposals\nWhat categories?\n500 USD" });
  await runToStop(interpreter);
  assert.equal(stats().price, "118");
});

test("the fixed public rate fetch omits site cookies and refuses redirects away from HTTPS NBU", async () => {
  const originalFetch = globalThis.fetch;
  let seenOptions;
  try {
    globalThis.fetch = async (_url, options) => {
      seenOptions = options;
      return { url: "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json", ok: true, status: 200, text: async () => "[]" };
    };
    await fetchInPage({ url: "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json", credentials: "omit", sameHost: "bank.gov.ua", timeout: 15000 });
    assert.equal(seenOptions.credentials, "omit");
    assert.ok(seenOptions.signal instanceof AbortSignal, "the public rates request has a timeout");
    globalThis.fetch = async () => ({ url: "https://other.example/rates", ok: true, status: 200, text: async () => "[]" });
    const redirected = await fetchInPage({ url: "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json", credentials: "omit", sameHost: "bank.gov.ua" });
    assert.equal(redirected.unsafeRedirect, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("UAH uses price_uah and USD uses price without conversion", async () => {
  for (const sample of [
    { currency: "UAH", formFixture: "freelancehunt-bid-uah.html", expected: "777" },
    { currency: "USD", formFixture: "freelancehunt-bid-usd.html", expected: "30" },
  ]) {
    const { interpreter, stats } = makeRuntime(sample);
    await runToStop(interpreter);
    assert.deepEqual(stats(), { attempts: 1, permitCalls: 1, fxCalls: 0, price: sample.expected, state: "success" });
  }
});

test("explicit English, Russian, and Ukrainian minimum refusals retry once using the form currency", async () => {
  const cases = [
    { currency: "PLN", formFixture: "freelancehunt-bid-pln.html", firstMinimum: "freelancehunt-minimum-budget-pln-en.html", expected: "75", price: "10" },
    { currency: "PLN", formFixture: "freelancehunt-bid-pln.html", firstMinimum: "freelancehunt-minimum-budget-pln-ru.html", expected: "75", price: "10" },
    { currency: "EUR", formFixture: "freelancehunt-bid-eur.html", firstMinimum: "freelancehunt-minimum-budget-eur-uk.html", expected: "60", price: "10" },
  ];
  for (const sample of cases) {
    const { interpreter, stats } = makeRuntime(sample);
    await runToStop(interpreter);
    assert.deepEqual(stats(), { attempts: 2, permitCalls: 1, fxCalls: 1, price: sample.expected, state: "success" });
  }
});

test("a second minimum refusal does not cause a third submit attempt", async () => {
  const { interpreter, stats } = makeRuntime({ firstMinimum: "freelancehunt-minimum-budget-pln-en.html", secondMinimum: "freelancehunt-minimum-budget-pln-next.html", price: "10" });
  await assert.rejects(interpreter.run(interpreter.program.steps), (error) => error.deliveryOutcome === "not_sent" && /minimum project budget/i.test(error.message));
  assert.deepEqual(stats(), { attempts: 2, permitCalls: 1, fxCalls: 1, price: "75", state: "minimum-next" });
});
