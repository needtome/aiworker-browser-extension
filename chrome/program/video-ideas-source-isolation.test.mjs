import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

test("one failed video source is caught while the next source still saves tagged items", async () => {
  const visited = [];
  const logs = [];
  const program = { steps: [{ op: "for_each", list: "params.video_idea_sources", as: "source", limit: 100, steps: [
    { op: "set", var: "items", value: [] },
    { op: "try", steps: [
      { op: "goto", url: "{{source.account}}", where: "server" },
      { op: "extract_list", item: "a.video", key: "url", limit: 30, into: "items", fields: { title: { selector: ":self", attr: "text" }, url: { selector: ":self", attr: "href" } } },
    ], catch: [{ op: "notify", text: "Источник {{source.id}}: {{error}}" }] },
    { op: "for_each", list: "items", as: "item", only_new: true, limit: 100, steps: [
      { op: "set", var: "item.key", value: "{{source.id}}:{{item.key}}" },
      { op: "set", var: "item.video_idea_source_id", value: "{{source.id}}" },
      { op: "save", item: "item" },
    ] },
  ] }] };
  const interpreter = new Interpreter({
    program,
    job: { params: { video_idea_sources: [
      { id: "bad-source", account: "https://www.youtube.com/@broken" },
      { id: "good-source", account: "https://www.youtube.com/@working" },
    ] }, domains: ["youtube.com"], limits: { actions: 30 } },
    driver: {
      goto: async (url) => { visited.push(url); if (url.includes("broken")) throw new Error("source unavailable"); },
      url: async () => "https://www.youtube.com/@working",
      extractList: async () => [{ key: "video-1", title: "A video", url: "https://www.youtube.com/watch?v=one" }],
      textLength: async () => 100,
    },
    human: { between: async () => {}, wait: async () => {}, read: async () => {} },
    log: (row) => logs.push(row),
  });

  await interpreter.run(program.steps);

  assert.deepEqual(visited, ["https://www.youtube.com/@broken", "https://www.youtube.com/@working"]);
  assert.equal(interpreter.saved.length, 1);
  assert.equal(interpreter.saved[0].data.video_idea_source_id, "good-source");
  assert.ok(logs.some((row) => `${row?.m || row}`.includes("[source:bad-source]")));
  assert.equal(interpreter.failureError, null);
});

test("all failed Instagram idea sources fail the run instead of reporting ok", async () => {
  const program = { steps: [
    { op: "set", var: "video_idea_source_attempts", value: [] },
    { op: "set", var: "video_idea_source_failures", value: [] },
    { op: "for_each", list: "params.video_idea_sources", as: "source", steps: [
      { op: "push", list: "video_idea_source_attempts", value: "source.id" },
      { op: "try", steps: [{ op: "goto", url: "{{source.account}}", where: "server" }, { op: "extract_list", item: "a", into: "items" }], catch: [
        { op: "push", list: "video_idea_source_failures", value: "source.id" },
      ] },
    ] },
    { op: "video_ideas_validate", minimum_sources: 2 },
  ] };
  const interpreter = new Interpreter({ program, job: { params: { video_idea_sources: [
    { id: "profile-a", account: "https://www.instagram.com/a" }, { id: "profile-b", account: "https://www.instagram.com/b" },
  ] }, domains: ["instagram.com"], limits: { actions: 30 } },
  driver: { goto: async () => { throw new Error("profile unavailable"); }, url: async () => "https://www.instagram.com/" },
  human: { between: async () => {}, wait: async () => {}, read: async () => {} } });

  await assert.rejects(() => interpreter.run(program.steps), (error) => error.code === "STEP_FAILED"
    && error.message.includes("Instagram: все источники поиска завершились ошибкой")
    && error.message.includes("profile unavailable"));
  assert.deepEqual(interpreter.vars.video_idea_source_attempts, ["profile-a", "profile-b"]);
  assert.deepEqual(interpreter.vars.video_idea_source_failures, ["profile-a", "profile-b"]);
});

test("caught failures on every idea source fail the run with the first error while keeping catch notifications", async () => {
  const logs = [];
  const program = { steps: [{ op: "for_each", list: "params.video_idea_sources", as: "source", steps: [
    { op: "try", steps: [{ op: "goto", url: "{{source.account}}" }, { op: "extract_list", item: "a", fields: { title: { selector: ":self" } }, into: "items" }], catch: [{ op: "notify", text: "Источник {{source.id}}: {{error}}" }] },
  ] }] };
  const interpreter = new Interpreter({ program, job: { params: { video_idea_sources: [
    { id: "first", account: "https://example.com/first" }, { id: "second", account: "https://example.com/second" },
  ] }, domains: ["example.com"], limits: { actions: 20 } },
  driver: { goto: async (url) => { throw new Error(url.includes("first") ? "phone_job_restart_loop" : "second_source_failed"); }, url: async () => "https://example.com/" },
  api: {}, human: { between: async () => {}, wait: async () => {}, read: async () => {} }, log: (row) => logs.push(row) });

  await assert.rejects(() => interpreter.run(program.steps), (error) => error.code === "STEP_FAILED"
    && error.message.includes("phone_job_restart_loop"));
  assert.equal(interpreter.caughtTryErrors.length, 2);
  assert.equal(interpreter.failureError.code, "STEP_FAILED");
  assert.ok(interpreter.failureStep);
  assert.ok(logs.some((row) => String(row?.m || row).includes("ошибка поймана [source:second]")));
});

test("fair capped reader covers every source across runs and reshuffles each batch", async () => {
  const sources = Array.from({ length: 40 }, (_, i) => ({ id: `source-${i + 1}` }));
  const program = { steps: [{ op: "for_each", list: "params.video_idea_sources", as: "source", fair_cap: 20,
    fair_cursor: "youtube", shuffle: true, steps: [{ op: "goto", url: "https://example.com/{{source.id}}" }] }] };
  const allOrders = [];
  let kept = {};
  for (let run = 0; run < 2; run++) {
    const visited = [];
    const interpreter = new Interpreter({ program, job: { params: { video_idea_sources: sources }, state: kept, domains: ["example.com"] },
      driver: { goto: async (url) => visited.push(url.split("/").pop()), url: async () => "https://example.com/", textLength: async () => 100 },
      human: { between: async () => {}, wait: async () => {}, read: async () => {} } });
    interpreter.kept = kept;
    await interpreter.run(program.steps);
    kept = interpreter.kept;
    assert.equal(visited.length, 20);
    allOrders.push(visited);
  }
  assert.equal(new Set(allOrders.flat()).size, 40);
  assert.notDeepEqual(allOrders[0], allOrders[1]);

  const repeatOrders = [];
  for (let run = 0; run < 2; run++) {
    const visited = [];
    const interpreter = new Interpreter({ program: { steps: [{ op: "for_each", list: "params.video_idea_sources", as: "source", fair_cap: 40,
      shuffle: true, steps: [{ op: "goto", url: "https://example.com/{{source.id}}" }] }] },
      job: { params: { video_idea_sources: sources }, domains: ["example.com"] },
      driver: { goto: async (url) => visited.push(url.split("/").pop()), url: async () => "https://example.com/", textLength: async () => 100 },
      human: { between: async () => {}, wait: async () => {}, read: async () => {} } });
    await interpreter.run(interpreter.program.steps);
    repeatOrders.push(visited);
  }
  assert.notDeepEqual(repeatOrders[0], repeatOrders[1]);
});

test("reader pauses use configured short and occasional long source ranges", async () => {
  const program = { steps: [{ op: "for_each", list: "params.video_idea_sources", as: "source", limit: 10,
    between_min: "{{source.min}}", between_max: "{{source.max}}", long_pause_chance: "{{source.long_chance}}",
    long_pause_min: "{{source.long_min}}", long_pause_max: "{{source.long_max}}", steps: [] }] };
  const ranges = [];
  const interpreter = new Interpreter({ program, job: { params: { video_idea_sources: [
    { id: "long-a", min: 20, max: 90, long_chance: 1, long_min: 120, long_max: 300 },
    { id: "short-b", min: 20, max: 90, long_chance: 0, long_min: 120, long_max: 300 },
    { id: "short-c", min: 20, max: 90, long_chance: 0, long_min: 120, long_max: 300 },
  ] }, domains: [] }, driver: {}, human: { between: async () => {}, wait: async () => {}, read: async () => {} } });
  interpreter.pauseCancellable = async (min, max) => ranges.push([min, max]);
  await interpreter.run(program.steps);
  assert.equal(ranges.length, 2);
  assert.deepEqual(ranges[0], [120, 300]);
  assert.deepEqual(ranges[1], [20, 90]);
});

test("the day's YouTube quota stops an idea search at the first refusal", async () => {
  let calls = 0;
  const program = { steps: [{ op: "for_each", list: "params.video_idea_topics", as: "topic", limit: 10, steps: [
    { op: "try", steps: [{ op: "youtube", action: "search_videos", query: "{{topic.query}}", into: "items" }], catch: [{ op: "set", var: "e", value: "{{error}}" }] }] }] };
  const run = (origin) => new Interpreter({ program, job: { params: { video_idea_topics: [{ query: "a" }, { query: "b" }, { query: "c" }], ...(origin ? { video_idea_origin: origin } : {}) }, domains: [], limits: { actions: 30 } },
    api: { youtube: async () => { calls++; return { error: "Квота YouTube на сегодня исчерпана", code: "quota" }; } },
    driver: { url: async () => "" }, human: { between: async () => {}, wait: async () => {}, read: async () => {} }, log: () => {} }).run(program.steps);
  await assert.rejects(run({ type: "search_reader" }), /Квота YouTube/);
  assert.equal(calls, 1);
});
