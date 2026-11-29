import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const check = async (driver, state = {}) => {
  const program = { auth_check: { selector: "app-logged-in-shell", timeout: 1 }, steps: [{ op: "check_auth" }] };
  const it = new Interpreter({ driver, program, job: { params: {}, state, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
  try { await it.run(program.steps); return { error: null, it }; } catch (error) { return { error, it }; }
};
const run = async (driver, state = {}) => (await check(driver, state)).error;

test("a closed page during the login check is a page error, not «signed out»", async () => {
  const e = await run({ count: async () => 0, isClosed: async () => true, reload: async () => {} });
  assert.ok(e); assert.notEqual(e.constructor.name, "AuthRequiredError"); assert.match(e.message, /закрылась/);
});

test("a login marker that appears after one reload passes the check", async () => {
  let reloaded = false;
  const { error, it } = await check({ count: async () => (reloaded ? 1 : 0), isClosed: async () => false, reload: async () => { reloaded = true; } }, {
    _authenticated_send_at: new Date().toISOString(), _auth_check_miss_at: new Date(Date.now() - 30000).toISOString(),
  });
  assert.equal(error, null);
  assert.equal(it.kept._auth_check_miss_at, null, "a successful check clears the prior transient miss");
});

test("still no marker after the reload stops the task for a login", async () => {
  const e = await run({ count: async () => 0, isClosed: async () => false, reload: async () => {} });
  assert.equal(e?.constructor?.name, "AuthRequiredError");
});

test("one missing marker after a recent authenticated send is a retryable page error", async () => {
  const { error, it } = await check({ count: async () => 0, isClosed: async () => false, reload: async () => {} }, {
    _authenticated_send_at: new Date().toISOString(),
  });
  assert.equal(error?.code, "AUTH_CHECK_TRANSIENT");
  assert.equal(error?.retry, true);
  assert.notEqual(error?.constructor?.name, "AuthRequiredError");
  assert.ok(it.kept._auth_check_miss_at);
});

test("a second miss ten minutes later is still transient and keeps the first miss time", async () => {
  const first = new Date(Date.now() - 10 * 60000).toISOString();
  const { error, it } = await check({ count: async () => 0, isClosed: async () => false, reload: async () => {} }, {
    _authenticated_send_at: new Date(Date.now() - 20 * 60000).toISOString(), _auth_check_miss_at: first,
  });
  assert.equal(error?.code, "AUTH_CHECK_TRANSIENT");
  assert.equal(it.kept._auth_check_miss_at, first);
  assert.equal(it.kept._auth_check_misses, 2);
});

test("three misses spanning half an hour become auth_required", async () => {
  const e = await run({ count: async () => 0, isClosed: async () => false, reload: async () => {} }, {
    _authenticated_send_at: new Date(Date.now() - 60 * 60000).toISOString(), _auth_check_miss_at: new Date(Date.now() - 31 * 60000).toISOString(), _auth_check_misses: 2,
  });
  assert.equal(e?.constructor?.name, "AuthRequiredError");
});

test("three quick misses within minutes stay transient", async () => {
  const e = await run({ count: async () => 0, isClosed: async () => false, reload: async () => {} }, {
    _authenticated_send_at: new Date(Date.now() - 60 * 60000).toISOString(), _auth_check_miss_at: new Date(Date.now() - 5 * 60000).toISOString(), _auth_check_misses: 2,
  });
  assert.equal(e?.code, "AUTH_CHECK_TRANSIENT");
});

test("a check on the empty tab first opens the task's site instead of reporting «signed out»", async () => {
  let at = "about:blank";
  const driver = { url: async () => at, goto: async (u) => { at = u; }, count: async () => (at.startsWith("https://x.com/") ? 1 : 0), isClosed: async () => false, reload: async () => {} };
  const program = { auth_check: { selector: "a.profile", timeout: 1 }, steps: [{ op: "check_auth" }] };
  const it = new Interpreter({ driver, program, job: { params: {}, state: {}, limits: { actions: 10 }, domains: ["x.com"] }, api: {}, human: new Pacing({ fast: true }) });
  await it.run(program.steps);
  assert.equal(at, "https://x.com/");
});
