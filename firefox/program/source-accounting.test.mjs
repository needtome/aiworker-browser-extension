import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const task174Steps = [
  { op: "check_auth", selector: ".logged-in" },
  { op: "goto", url: "https://freelancer.com/membership" },
  { op: "pause", min: 0, max: 0 },
  { op: "extract", fields: { body: "body" }, into: "bidpage", optional: true },
  { op: "goto", url: "https://freelancer.com/dashboard" },
  { op: "pause", min: 0, max: 0 },
  { op: "extract", fields: { body: "body" }, into: "bidpage2", optional: true },
  { op: "ai", instruction: "Read bids left", into: "bids_left" },
  { op: "if", cond: { var: "bids_left", eq: "0" }, then: [{ op: "stop", mode: "ok" }] },
  { op: "try", steps: [
    { op: "goto", url: "https://freelancer.com/search/projects" },
    { op: "wait", selector: "app-search-results-projects", timeout: 1 },
    { op: "extract_list", item: ".project", fields: { title: "h2", url: "a" }, into: "items" },
  ], catch: [] },
  { op: "for_each", list: "items", as: "item", steps: [] },
];

function makeInterpreter(bidsLeft = "12", listCount = 20, steps = task174Steps) {
  let currentUrl = "about:blank";
  const visited = [];
  const driver = {
    url: async () => currentUrl,
    goto: async (url) => { currentUrl = url; visited.push(url); return { status: 200, url }; },
    count: async () => 1,
    waitFor: async () => {},
    extract: async () => ({ body: "membership details" }),
    extractList: async () => Array.from({ length: listCount }, (_, i) => ({ title: `Project ${i}`, url: `https://freelancer.com/projects/${i}` })),
    outerHtml: async () => "<div class='project'></div>",
    textLength: async () => 200,
    pageText: async () => "Freelancer project listing",
    title: async () => "Freelancer",
  };
  const interpreter = new Interpreter({
    driver,
    program: { start_url: "https://freelancer.com/", steps },
    job: { domains: ["freelancer.com"], targets: [], params: {} },
    api: { ai: async () => ({ text: bidsLeft }) },
    human: new Pacing({ fast: true }),
    log: () => {},
  });
  return { interpreter, visited };
}

test("task 174 helper pages and scalar reads produce one list source row", async () => {
  const { interpreter } = makeInterpreter();
  await interpreter.run(task174Steps);

  const rows = interpreter.sourcesReport();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "freelancer.com");
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].found, 20);
});

test("template provenance does not turn scalar helper pages into source rows", async () => {
  const templated = task174Steps.map((step) => ({ ...step, _src: "Freelancer task", _srci: 1 }));
  const { interpreter } = makeInterpreter("12", 20, templated);
  await interpreter.run(templated);

  const rows = interpreter.sourcesReport();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Freelancer task");
  assert.equal(rows[0].found, 20);
});

test("the bids-left stop gate still stops before the listing source", async () => {
  const { interpreter, visited } = makeInterpreter("0");

  await assert.rejects(interpreter.run(task174Steps), (error) => error.code === "STOP_RUN");
  assert.deepEqual(visited, ["https://freelancer.com/membership", "https://freelancer.com/dashboard"]);
  assert.deepEqual(interpreter.sourcesReport(), []);
});

test("an actual empty list read remains one empty source", async () => {
  const { interpreter } = makeInterpreter("12", 0);
  await interpreter.run(task174Steps);

  const rows = interpreter.sourcesReport();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "empty");
  assert.equal(rows[0].found, 0);
});

test("Freelancer project search reloads once when its results element is missed after navigation", async () => {
  let reloads = 0, attempts = 0;
  const driver = {
    url: async () => "https://www.freelancer.com/search/projects",
    scroll: async () => {},
    waitFor: async () => { attempts++; if (!reloads) throw new Error("timeout waiting for selector app-search-results-projects"); },
    reload: async () => { reloads++; },
    extractList: async () => [],
    outerHtml: async () => "<div class='project'></div>",
    pageState: async () => "normal", textLength: async () => 400,
  };
  const source = { op: "try", _src: "Freelancer task", _srci: 1,
    steps: [{ op: "scroll", times: 1 }, { op: "wait", selector: "app-search-results-projects", timeout: 0.001 },
      { op: "extract_list", item: ".project", fields: { title: "h2" }, into: "items" }], catch: [] };
  const steps = [source];
  const interpreter = new Interpreter({ driver, program: { steps }, job: { params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });

  await interpreter.run(steps);

  assert.equal(reloads, 1);
  assert.equal(attempts, 2);
});

test("a failed Freelancer search source records challenge and empty-shell evidence after its one reload", async () => {
  for (const [pageState, textLength, expected] of [["challenge", 240, /challenge page after one reload/u], ["empty", 0, /empty shell after one reload/u]]) {
    let reloads = 0;
    const driver = {
      url: async () => "https://www.freelancer.com/search/projects",
      scroll: async () => {},
      waitFor: async () => { throw new Error("timeout waiting for selector app-search-results-projects"); },
      reload: async () => { reloads++; }, extractList: async () => [],
      pageState: async () => pageState, textLength: async () => textLength,
    };
    const source = { op: "try", _src: "Freelancer task", _srci: 1,
      steps: [{ op: "scroll", times: 1 }, { op: "wait", selector: "app-search-results-projects", timeout: 0.001 },
        { op: "extract_list", item: ".project", fields: { title: "h2" }, into: "items" }], catch: [] };
    const steps = [source];
    const interpreter = new Interpreter({ driver, program: { steps }, job: { params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });

    await interpreter.run(steps).catch((error) => assert.match(error.message, /ни один источник не прочитан/u));

    const row = interpreter.sourcesReport()[0];
    assert.equal(reloads, 1);
    assert.equal(row.status, "error");
    assert.match(row.error, expected);
  }
});
