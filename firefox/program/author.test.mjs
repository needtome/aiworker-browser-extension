import test from "node:test";
import assert from "node:assert/strict";
import { authorScenario, isolateAuthoredSources } from "./author.mjs";
import { Interpreter } from "./interpreter.mjs";

test("authoring opens the first public URL from a linked collection when task.targets is empty", async () => {
  const opened = [], reads = [], requests = [];
  let interpreted;
  let current = "about:blank";
  const ctx = {
    job: { task_id: 55, run_id: 901, targets: [], audience_start_url: "https://boards.example/list", domains: ["boards.example"], limits: { author_steps: 1 } },
    url: async () => current,
    goto: async (url) => { opened.push(url); current = url; },
    read: async (ms) => reads.push(ms),
    snapshot: async () => ({ url: current, title: "Boards", text: "Public listing", elements: [] }),
    author: async (body) => { requests.push(body); return { status: "done", program: { start_url: "https://boards.example/list", steps: [] } }; },
    interpreter: ({ program }) => { interpreted = program; return { run: async () => {}, extractProblem: () => "" }; },
    hostAllowed: (url, domains) => new URL(url).hostname === domains[0],
    log() {}, sleep: async () => {},
  };
  await authorScenario(ctx);
  assert.deepEqual(opened, ["https://boards.example/list"]);
  assert.equal(interpreted.start_url, null);
  assert.deepEqual(interpreted.steps[0].steps.map((step) => step.op), ["goto"]);
  assert.deepEqual(reads, [3000]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].snapshot.url, "https://boards.example/list");
});

test("authoring wraps each source and lets the interpreter open start_url inside the guard", async () => {
  const start = "https://boards.example/list", opened = [];
  const program = isolateAuthoredSources({ start_url: start, steps: [
    { op: "goto", url: start }, { op: "dismiss" }, { op: "extract_list", item: ".job" }, { op: "push", into: "all" },
  ] });
  assert.equal(program.start_url, null);
  assert.deepEqual(program.steps.map((step) => step.op), ["try", "push"]);
  assert.deepEqual(program.steps[0].steps.map((step) => step.op), ["goto", "dismiss", "extract_list"]);
  const ctx = {
    job: { task_id: 1, run_id: 2, targets: [start], domains: ["boards.example"], limits: { author_steps: 1 } },
    url: async () => start, goto: async (url) => opened.push(url), read: async () => {},
    snapshot: async () => ({ url: start, text: "listing" }),
    author: async () => ({ status: "done", program }),
    interpreter: () => ({ run: async () => {}, extractProblem: () => null }),
    hostAllowed: () => true, log() {}, sleep: async () => {},
  };
  await authorScenario(ctx);
  assert.deepEqual(opened, []);
});

test("an implicit start_url is moved inside the first source guard", () => {
  const start = "https://boards.example/list";
  const program = isolateAuthoredSources({ start_url: start, steps: [
    { op: "dismiss" }, { op: "extract_list", item: ".job" },
  ] });
  assert.equal(program.start_url, null);
  assert.deepEqual(program.steps[0].steps.map((step) => step.op), ["goto", "dismiss", "extract_list"]);
});

test("source failures are caught independently and global aggregation stays outside the guard", () => {
  const result = isolateAuthoredSources({ steps: [
    { op: "goto", url: "https://first.example" }, { op: "dismiss" }, { op: "extract_list" },
    { op: "goto", url: "https://second.example" }, { op: "dismiss" }, { op: "extract_list" }, { op: "push" },
  ] });
  assert.deepEqual(result.steps.map((step) => step.op), ["try", "try", "push"]);
});

test("a failed first source navigation is reported and the next source still runs", async () => {
  const first = "https://first.example/jobs", second = "https://second.example/jobs", opened = [];
  const program = isolateAuthoredSources({ steps: [
    { op: "goto", url: first }, { op: "dismiss" }, { op: "extract_list", item: ".job", into: "first" },
    { op: "goto", url: second }, { op: "dismiss" }, { op: "extract_list", item: ".job", into: "second" },
    { op: "push", list: "first", value: "{{item}}", into: "all" },
  ] });
  const driver = {
    goto: async (url) => { opened.push(url); if (url === first) throw new Error("first source timed out"); return { status: 200 }; },
    url: async () => second,
    textLength: async () => 100,
    extractList: async () => [],
    outerHtml: async () => "<main></main>",
    dismiss: async () => {},
  };
  const interpreter = new Interpreter({
    driver,
    program,
    job: { program, targets: [], domains: ["first.example", "second.example"], limits: { actions: 30 } },
    api: {},
    human: { between: async () => {}, read: async () => {}, wait: async () => {}, ms: (value) => value },
  });

  await interpreter.run(program.steps);

  assert.deepEqual(opened, [first, second]);
  assert.equal(interpreter.sourcesReport()[0].status, "error");
  assert.match(interpreter.sourcesReport()[0].error, /first source timed out/);
  assert.notEqual(interpreter.sourcesReport()[1].status, "error");
});

test("a source that fails after its dismissal is contained and dismissal never uses a blanket close", async () => {
  const first = "https://first.example/jobs", second = "https://second.example/jobs", opened = [];
  let blanketDismissals = 0;
  let current = "about:blank";
  const program = isolateAuthoredSources({ steps: [
    { op: "goto", url: first }, { op: "dismiss" }, { op: "extract_list", item: ".job", into: "first" },
    { op: "goto", url: second }, { op: "dismiss" }, { op: "extract_list", item: ".job", into: "second" },
    { op: "push", list: "first", value: "{{item}}", into: "all" },
  ] });
  const driver = {
    goto: async (url) => { opened.push(url); current = url; return { status: 200 }; },
    url: async () => current,
    textLength: async () => 100,
    extractList: async () => { if (current === first) throw new Error("first source list timed out"); return []; },
    outerHtml: async () => "<main></main>",
    // since 24.11.2026 only handlers declared by the program close overlays; the driver's blanket dismiss is not called
    dismiss: async () => { blanketDismissals++; },
  };
  const interpreter = new Interpreter({
    driver,
    program,
    job: { program, targets: [], domains: ["first.example", "second.example"], limits: { actions: 30 } },
    api: {},
    human: { between: async () => {}, read: async () => {}, wait: async () => {}, ms: (value) => value },
  });

  await interpreter.run(program.steps);

  assert.deepEqual(opened, [first, second]);
  assert.match(interpreter.sourcesReport()[0].error, /first source list timed out/);
  assert.equal(blanketDismissals, 0);
  assert.notEqual(interpreter.sourcesReport()[1].status, "error");
});
