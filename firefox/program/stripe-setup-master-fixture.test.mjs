import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { WebExtDriver } from "../../../extension/src/driver-webext.mjs";

test("Stripe setup master pauses for client login and transfers the key outside the run trace", async () => {
  const key = `rk_test_${"fixtureKey7".repeat(4)}`;
  const checks = Object.fromEntries(["webhook_endpoints:write", "webhook_endpoints:read", "products:read", "prices:read",
    "checkout_sessions:read", "payment_intents:read", "invoices:read", "charges:read"].map((name) => [name, "ok"]));
  const waits = [], transfers = [], logs = [];
  let loggedIn = false, pageStateCalls = 0, marked = false;
  const driver = Object.create(WebExtDriver.prototype);
  driver.setupMaster = "stripe"; driver.checkAbort = () => {}; driver.human = { wait: async () => {} };
  driver.goto = async (url) => { assert.equal(url, "https://dashboard.stripe.com/apikeys"); };
  driver.url = async () => "https://dashboard.stripe.com/apikeys";
  driver.pageState = async () => (++pageStateCalls === 1 || loggedIn ? "ok" : "login");
  driver.textLength = async () => 0;
  driver.inPage = async (fn) => {
    assert.equal(fn, "stripeSetupStepInPage"); marked = true;
    return { status: "key", key };
  };
  driver.closeAll = async () => {};
  const program = { start_url: "https://dashboard.stripe.com/apikeys", steps: [
    { op: "goto", where: "client_browser", url: "https://dashboard.stripe.com/apikeys" },
    { op: "page_state", where: "client_browser", into: "stripe_page_state" },
    { op: "stripe_setup", where: "client_browser" },
  ] };
  const interpreter = new Interpreter({ driver, place: "client_browser", program, job: { task_id: 2101, run_id: 12, params: { run_on: "client_browser", setup_master: "stripe" },
    domains: ["dashboard.stripe.com"], targets: [], state: {}, limits: { actions: 20 } },
  api: {
    awaitUser: async (request) => { waits.push(request); loggedIn = true; return { action: "done" }; },
    stripeSecretTransfer: async (value) => { transfers.push(value); return { saved: true, permissions: { ok: true, checks, missing: [] } }; },
  }, log: (line, detail) => logs.push({ line, detail }) });

  await interpreter.run(program.steps);

  assert.equal(waits.length, 1);
  assert.equal(marked, true);
  assert.match(waits[0].message, /Войдите на сайт в открытой вкладке|Войдите в Stripe в открытой вкладке/);
  assert.deepEqual(transfers, [key]);
  assert.equal(interpreter.vars.stripe_page_state, "ok");
  const trace = JSON.stringify({ logs, vars: interpreter.vars });
  assert.equal(trace.includes(key), false);
  assert.match(trace, /права webhook и чтения каталога подтверждены/);
});
