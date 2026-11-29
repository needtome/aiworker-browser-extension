import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function interpreter(state = {}, log = []) {
  return new Interpreter({
    job: { program: { steps: [] }, domains: ["facebook.com"], targets: [], params: {}, state },
    driver: { url: async () => "https://www.facebook.com/groups/example" },
    api: {},
    log: (row) => log.push(row),
  });
}

test("watchdog passes on a truthy list with enough fresh rows and records evidence", async () => {
  const log = [];
  const posts = [{ title: "New post", url: "https://facebook.com/groups/example/posts/1", date: new Date().toISOString() }];
  const it = interpreter({ posts }, log);

  await it.run([{ op: "watchdog", check: "posts", min_count: 1, max_age_hours: 24, date: "date", problem: "No recent posts" }]);

  assert.equal(it.watchdogPassed, true);
  assert.equal(log.at(-1).kind, "watchdog");
  assert.equal(log.at(-1).outcome, "passed");
  assert.equal(log.at(-1).evidence.qualifying_count, 1);
  assert.equal(log.at(-1).evidence.page_url, "https://www.facebook.com/groups/example");
});

test("watchdog parses Facebook Unix timestamps and applies min_count", async () => {
  const seconds = Math.floor(Date.now() / 1000);
  const it = interpreter({ posts: [{ date: `${seconds}` }, { date: `${seconds - 90_000}` }] });

  await assert.rejects(
    it.run([{ op: "watchdog", check: "posts", min_count: 2, max_age_hours: 24, date: "date", problem: "No recent posts" }]),
    (error) => error.code === "WATCHDOG_FAILED" && /No recent posts/.test(error.message),
  );
  assert.equal(it.watchdogEvidence[0].observed_count, 2);
  assert.equal(it.watchdogEvidence[0].qualifying_count, 1);
});

test("watchdog accepts an if-style variable expression and rejects an empty check", async () => {
  const passing = interpreter({ page: { state: "ok" } });
  await passing.run([{ op: "watchdog", check: { var: "page.state", eq: "ok" } }]);
  assert.equal(passing.watchdogPassed, true);

  const failing = interpreter({ posts: [] });
  await assert.rejects(
    failing.run([{ op: "watchdog", check: "posts", min_count: 1 }]),
    (error) => error.code === "WATCHDOG_FAILED" && error.evidence.observed_count === 0,
  );
});

test("watchdog compares a numeric variable directly with min_count", async () => {
  const passing = interpreter({ fresh_count: 4 });
  await passing.run([{ op: "watchdog", check: "fresh_count", min_count: 3 }]);
  assert.equal(passing.watchdogPassed, true);
  assert.equal(passing.watchdogEvidence[0].observed_count, 4);
});
