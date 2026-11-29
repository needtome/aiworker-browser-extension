import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function batchProgram() {
  const stop = (reason) => [{ op: "stop", mode: "error", reason }];
  const pushCandidate = [{ op: "push", list: "candidate_events", value: "event" }];
  const dateWindow = [{ op: "if", cond: { var: "event_day", eq_var: "utc_today" }, then: pushCandidate, else: [
    { op: "if", cond: { var: "event_day", eq_var: "utc_yesterday" }, then: [
      { op: "regex", from: "{{event_date_input}}", pattern: "(?:T|\\s)([0-9]{2}:[0-9]{2}:[0-9]{2})", into: "event_clock" },
      { op: "regex", from: "{{event_clock}}", pattern: "^([0-9]{2}):[0-9]{2}:[0-9]{2}", into: "event_hour" },
      { op: "regex", from: "{{event_clock}}", pattern: "^[0-9]{2}:([0-9]{2}):[0-9]{2}", into: "event_minute" },
      { op: "regex", from: "{{event_clock}}", pattern: "^[0-9]{2}:[0-9]{2}:([0-9]{2})", into: "event_second" },
      { op: "calc", var: "event_seconds", expr: "{{event_hour}} * 3600 + {{event_minute}} * 60 + {{event_second}}" },
      { op: "calc", var: "cutoff_seconds", expr: "{{cutoff_hour}} * 3600 + {{cutoff_minute}} * 60 + {{cutoff_second}}" },
      { op: "calc", var: "window_delta", expr: "{{event_seconds}} - {{cutoff_seconds}}" },
      { op: "if", cond: { var: "window_delta", gte: 0 }, then: pushCandidate },
    ] },
  ] }];
  const refusalMarkers = ["Не могу составить дайджест", "Недостаточно данных", "не предоставлены", "не переданы", "отсутствуют", "не указаны"];
  return {
    steps: [
      { op: "if", cond: { var: "events.length", eq: 0 }, then: stop("T449: нет новостей за последние 24 часа") },
      { op: "date", from: "{{now}}", into: "utc_today" },
      { op: "date", from: "{{now}}", add_days: -1, into: "utc_yesterday" },
      { op: "regex", from: "{{now}}", pattern: "T([0-9]{2}):[0-9]{2}:[0-9]{2}", into: "cutoff_hour" },
      { op: "regex", from: "{{now}}", pattern: "T[0-9]{2}:([0-9]{2}):[0-9]{2}", into: "cutoff_minute" },
      { op: "regex", from: "{{now}}", pattern: "T[0-9]{2}:[0-9]{2}:([0-9]{2})", into: "cutoff_second" },
      { op: "for_each", list: "events", as: "event", limit: 50, steps: [
        { op: "set", var: "event_date_input", value: "{{event.received_at}}" },
        { op: "if", cond: { var: "event.data.date", ne: "" }, then: [{ op: "set", var: "event_date_input", value: "{{event.data.date}}" }] },
        { op: "date", from: "{{event_date_input}}", into: "event_day" },
        ...dateWindow,
      ] },
      { op: "filter", list: "candidate_events", as: "event", cond: { var: "event.data.title", ne: "" }, into: "titled_events" },
      { op: "filter", list: "titled_events", as: "event", cond: { var: "event.data.summary", ne: "" }, into: "summarized_events" },
      { op: "filter", list: "summarized_events", as: "event", cond: { var: "event.data.url", contains: "https://" }, into: "recent_events" },
      { op: "if", cond: { var: "recent_events.length", eq: 0 }, then: stop("T449: в Google Таблице нет пригодных новостей в последние 24 часа") },
      { op: "for_each", list: "recent_events", as: "event", limit: 50, steps: [
        { op: "set", var: "news_title", value: "{{event.data.title}}", max_chars: 100 },
        { op: "set", var: "news_summary", value: "{{event.data.summary}}", max_chars: 145 },
        { op: "set", var: "news_date", value: "{{event.data.date}}", max_chars: 80 },
        { op: "if", cond: { var: "news_date", eq: "" }, then: [{ op: "set", var: "news_date", value: "{{event.received_at}}", max_chars: 40 }] },
        { op: "set", var: "news_line", value: "KEY: {{event.key}}\nTITLE: {{news_title}}\nDATE: {{news_date}}\nSUMMARY: {{news_summary}}" },
        { op: "push", list: "news_inputs", value: "news_line" },
      ] },
      { op: "ai", input: ["news_inputs"], max_chars: 2200, into: "digest", instruction: "Выбери до 8 наиболее важных новостей. Для каждой верни одну краткую фактическую суть только из SUMMARY, без URL и выдумок. Строго одна строка на новость: точный KEY|краткая суть. Не нумеруй строки; не добавляй заголовки или пояснения." },
      { op: "regex", from: "{{digest}}", pattern: "\\S", into: "digest_nonempty" },
      { op: "if", cond: { var: "digest_nonempty", eq: "" }, then: [
        { op: "ai", input: ["news_inputs"], max_chars: 2200, into: "digest_retry", ai_model: "tenant|claude_cli|sonnet",
          instruction: "Резервная попытка: выбери до 8 наиболее важных новостей. Для каждой верни одну краткую фактическую суть только из SUMMARY, без URL и выдумок. Строго одна строка на новость: точный KEY|краткая суть. Не нумеруй строки; не добавляй заголовки или пояснения." },
        { op: "set", var: "digest", value: "{{digest_retry}}" },
        { op: "regex", from: "{{digest}}", pattern: "\\S", into: "digest_retry_nonempty" },
        { op: "if", cond: { var: "digest_retry_nonempty", eq: "" }, then: stop("T449: основная и резервная модели вернули пустую сводку; черновик не создан") },
      ] },
      ...refusalMarkers.map((marker) => ({ op: "if", cond: { var: "digest", contains: marker }, then: stop("T449: отказ ИИ") })),
      { op: "if", cond: { var: "digest", contains: "https://" }, then: stop("T449: ИИ вернул ссылку в сводке; ссылки формируются из источника") },
      { op: "if", cond: { var: "digest", contains: "http://" }, then: stop("T449: ИИ вернул ссылку в сводке; ссылки формируются из источника") },
      { op: "regex", from: "{{digest}}", pattern: "(?:^|\\n)([^\\r\\n]+)", all: true, into: "digest_rows" },
      { op: "if", cond: { var: "digest_rows.length", eq: 0 }, then: stop("T449: модель не вернула строк KEY|суть; черновик не создан") },
      { op: "if", cond: { var: "digest_rows.length", gte: 9 }, then: stop("T449: модель вернула больше 8 новостей; черновик не создан") },
      { op: "set", var: "digest_text", value: "Новости ИИ за {{today}}" },
      { op: "for_each", list: "digest_rows", as: "digest_row", limit: 8, steps: [
        { op: "regex", from: "{{digest_row}}", pattern: "^([^|]+)\\|\\s*(.+)$", into: "digest_key" },
        { op: "regex", from: "{{digest_row}}", pattern: "^[^|]+\\|\\s*(.+)$", into: "digest_summary" },
        { op: "if", cond: { var: "digest_key", eq: "" }, then: stop("T449: модель вернула строку без ключа источника; черновик не создан") },
        { op: "if", cond: { var: "digest_summary", eq: "" }, then: stop("T449: модель вернула пустую суть новости; черновик не создан") },
        { op: "filter", list: "recent_events", as: "event", cond: { var: "event.key", eq_var: "digest_key" }, into: "exact_source_events" },
        { op: "if", cond: { var: "exact_source_events.length", eq: 0 }, then: stop("T449: модель указала неизвестный ключ источника; черновик не создан") },
        { op: "if", cond: { var: "exact_source_events.length", ne: 1 }, then: stop("T449: ключ источника неоднозначен; черновик не создан") },
        { op: "filter", list: "used_keys", as: "used_key", cond: { var: "used_key", eq_var: "digest_key" }, into: "duplicate_keys" },
        { op: "if", cond: { var: "duplicate_keys.length", ne: 0 }, then: stop("T449: модель повторила ключ новости; черновик не создан") },
        { op: "push", list: "used_keys", value: "digest_key" },
        { op: "for_each", list: "exact_source_events", as: "source_event", limit: 1, steps: [
          { op: "set", var: "source_title", value: "{{source_event.data.title}}", max_chars: 100 },
          { op: "set", var: "source_url", value: "{{source_event.data.url}}", max_chars: 450 },
        ] },
        { op: "set", var: "digest_text", value: "{{digest_text}}\n\n{{source_title}}\n{{digest_summary}}\n{{source_url}}" },
      ] },
      { op: "if", cond: { var: "digest_text.length", lte: 2600 }, then: [], else: stop("T449: сводка длиннее 2600 знаков; черновик не создан") },
      { op: "set", var: "item.key", value: "linkedin-ai-news-{{today}}" },
      { op: "set", var: "item.title", value: "Новости ИИ за {{today}}" },
      { op: "set", var: "item.text", value: "{{digest_text}}" },
      { op: "decide", judge: false, input: ["item"], into: "d" },
    ],
    procedures: { respond: [{ op: "linkedin_post", submit: true, content_type: "text", text: "{{item.text}}", content_language: "ru", into: "linkedin" }] },
  };
}

function story(index, date, { summary = `Проверяемый факт по новости ${index}.`, url = `https://news.example/${index}`, received = date } = {}) {
  const title = `Новость ${index}: заметное обновление ИИ`;
  return { key: `evt:${index}`, title, received_at: received, data: { title, date, summary, url } };
}

function makeInterpreter(events, answer, drafts, posts, aiCalls, fallbackAnswer = null) {
  const program = batchProgram();
  return new Interpreter({
    program, job: { type: "run", params: { events_mode: "batch", today_timezone: "Europe/Kyiv" }, events, limits: { actions: 200 } },
    api: {
      ai: async ({ data, step_path }) => {
        aiCalls.push({ step_path, news_inputs: data.news_inputs });
        return { text: aiCalls.length === 2 ? (fallbackAnswer ?? "") : answer };
      },
      decide: async ({ data }) => { drafts.push(data); return { action: "draft", allow_submit: false, score: 100 }; },
      permit: async (key, action_id) => ({ ok: true, key, action_id }),
      linkedinPost: async (payload) => { posts.push(payload); return { status: "pending", post_id: 91 }; },
      linkedinPostStatus: async () => ({ status: "sent", post_urn: "urn:li:share:91", url: "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A91" }),
    }, human: new Pacing({ fast: true }), driver: { isPaused: async () => false, url: async () => "about:blank" },
  });
}

test("a batch sends no links to AI, maps its summaries to exact source rows, and keeps one approved draft", async () => {
  const now = Date.now();
  const events = Array.from({ length: 8 }, (_, index) => story(index + 1, new Date(now - (index + 1) * 60 * 60 * 1000).toISOString()));
  for (let index = 8; index < 25; index += 1) {
    const stale = new Date(now - (28 + index) * 60 * 60 * 1000).toISOString();
    events.push(story(index + 1, stale));
  }
  const answer = events.slice(0, 8).map((event) => `${event.key}|${event.data.summary}`).join("\n");
  const drafts = [], posts = [], aiCalls = [];
  const interpreter = makeInterpreter(events, answer, drafts, posts, aiCalls);

  await interpreter.run(batchProgram().steps);

  assert.equal(aiCalls.length, 1);
  assert.equal(aiCalls[0].step_path, "step:13");
  assert.equal(aiCalls[0].news_inputs.length, 8, "news older than 24 hours never reaches the model");
  assert.ok(aiCalls[0].news_inputs.every((entry, index) => entry.includes(`KEY: ${events[index].key}`)
    && entry.includes(`TITLE: ${events[index].data.title}`) && entry.includes(`SUMMARY: ${events[index].data.summary}`)));
  assert.doesNotMatch(JSON.stringify(aiCalls[0].news_inputs), /https?:\/\//, "source URLs never reach the model");
  assert.equal(drafts.length, 1, "all recent source events become one owner-review item");
  assert.match(drafts[0].text, /^Новости ИИ за \d{4}-\d{2}-\d{2}/);
  for (const event of events.slice(0, 8)) {
    assert.ok(drafts[0].text.includes(event.data.title));
    assert.ok(drafts[0].text.includes(event.data.summary));
    assert.ok(drafts[0].text.includes(event.data.url), "the exact source URL is added by the program");
  }
  assert.doesNotMatch(drafts[0].text, /evt:/, "internal source keys are not included in the digest");
  assert.equal(posts.length, 0, "draft mode does not publish before owner approval");

  await interpreter.sendApproved([{ key: drafts[0].key, title: drafts[0].title, data: drafts[0] }]);
  assert.equal(posts.length, 1, "the approved send path publishes once");
  assert.equal(posts[0].text, drafts[0].text);
});

test("an empty primary answer retries once through a different Claude CLI model and stays a draft", async () => {
  const event = story(1, new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
  const drafts = [], posts = [], aiCalls = [];
  const interpreter = makeInterpreter([event], "", drafts, posts, aiCalls, `${event.key}|${event.data.summary}`);

  await interpreter.run(batchProgram().steps);

  assert.deepEqual(aiCalls.map((call) => call.step_path), ["step:13", "step:15/branch:then/step:1"]);
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].text.includes(event.data.title));
  assert.ok(drafts[0].text.includes(event.data.url));
  assert.equal(posts.length, 0, "fallback creates a review draft and does not publish it");
});

test("empty output, unusable sources, refusals, bad keys, duplicate rows, and model links stop before a draft", async () => {
  const now = Date.now();
  const recent = story(1, new Date(now - 2 * 60 * 60 * 1000).toISOString());
  const stale = story(2, new Date(now - 30 * 60 * 60 * 1000).toISOString());
  const drafts = [], posts = [];
  const run = async (events, answer, fallback = "") => makeInterpreter(events, answer, drafts, posts, [], fallback).run(batchProgram().steps);
  const stopped = (error) => error.code === "STOP_RUN" && error.mode === "error";

  await assert.rejects(run([], ""), stopped);
  await assert.rejects(run([stale], ""), stopped);
  await assert.rejects(run([{ ...recent, data: { ...recent.data, summary: "" } }], ""), stopped);
  await assert.rejects(run([recent], "", "   "), (error) => stopped(error) && /основная и резервная модели вернули пустую сводку/.test(error.message));
  await assert.rejects(run([recent], "Не могу составить дайджест: события не предоставлены."), stopped);
  await assert.rejects(run([recent], "Недостаточно данных: события отсутствуют."), stopped);
  await assert.rejects(run([recent], `${recent.key}|Суть https://changed.example/story`), (error) => stopped(error) && /ссылку в сводке/.test(error.message));
  await assert.rejects(run([recent], `unknown-key|${recent.data.summary}`), (error) => stopped(error) && /неизвестный ключ/.test(error.message));
  await assert.rejects(run([recent], `malformed model output`), (error) => stopped(error) && /без ключа источника/.test(error.message));
  await assert.rejects(run([recent], `${recent.key}|Кратко\n${recent.key}|Повтор`), (error) => stopped(error) && /повторила ключ/.test(error.message));
  assert.equal(drafts.length, 0, "invalid or empty model output never creates a draft");
  assert.equal(posts.length, 0, "invalid model output never publishes");
});
