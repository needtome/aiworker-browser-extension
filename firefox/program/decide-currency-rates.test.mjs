import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("currency_rates output is attached to budget-guard decide data", async () => {
  const rates = [{ cc: "USD", rate: 42 }, { cc: "INR", rate: 0.5 }];
  let judged;
  const interpreter = new Interpreter({
    driver: { fetchPage: async () => ({ status: 200, t: JSON.stringify(rates), url: "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json" }) },
    program: { steps: [], procedures: {} },
    job: { domains: [], params: {}, limits: {} },
    api: { decide: async (item) => { judged = item; return { action: "skip", score: 0, reason: "test" }; } },
    log: () => {},
  });

  await interpreter.currencyRates({ into: "freelancer_rates" });
  interpreter.vars.item = { key: "project-15923", card: "Budget ₹750 – 1,250 INR per hour" };
  await interpreter.step({ op: "decide", guards: { min_hourly_budget_usd: 15 } });

  assert.deepEqual(interpreter.vars.freelancer_rates, rates);
  assert.deepEqual(judged.data.currency_rates, rates);
});
