import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

// Task 285 (17.11.2026): TikTok's tag page shows a slider CAPTCHA to the server's browser a moment after it loads; the list came
// back empty and the source was reported «пусто» for a week, alerting «хотя раньше находил».
function run(state, { place } = {}) {
  let currentUrl = "about:blank";
  const notes = [];
  const driver = {
    url: async () => currentUrl,
    goto: async (url) => { currentUrl = url; return { status: 200, url }; },
    pageState: (() => { let calls = 0; return async () => (calls++ === 0 ? "ok" : state); })(),
    count: async () => 0,
    waitFor: async () => {},
    extractList: async () => [],
    outerHtml: async () => "",
    textLength: async () => 120,
    pageText: async () => "#ai Log in",
    title: async () => "#ai | TikTok",
  };
  const steps = [
    { op: "try", steps: [
      { op: "goto", url: "https://www.tiktok.com/tag/ai" },
      { op: "extract_list", item: "[data-e2e=\"challenge-item\"]", fields: { url: { selector: "a", attr: "href" } }, key: "url", into: "tt_ai" },
    ], catch: [{ op: "set", var: "caught", value: "{{error}}" }] },
  ];
  const interpreter = new Interpreter({
    driver, program: { start_url: "https://www.tiktok.com/", steps },
    job: { domains: ["tiktok.com"], targets: [], params: {}, ...(place ? { place } : {}) },
    api: {}, human: new Pacing({ fast: true }), log: (m) => notes.push(m), challengeWaitMs: 0,
  });
  return { interpreter, steps, notes };
}

test("an empty list on a page that turned into a CAPTCHA fails its source with the reason", async () => {
  const { interpreter, steps } = run("challenge");
  // the only source read nothing, so the run is not «успешно» either — it ends with the same reason
  await assert.rejects(interpreter.run(steps), /ни один источник не прочитан.*CAPTCHA/s);
  const [row] = interpreter.sourcesReport();
  assert.equal(row.status, "error");
  assert.match(row.error, /CAPTCHA/);
  assert.match(row.error, /tiktok\.com/);
  assert.match(row.error, /браузере клиента/);
  assert.match(`${interpreter.vars.caught}`, /CAPTCHA/);
});

test("an empty list on an ordinary page stays an empty source", async () => {
  const { interpreter, steps } = run("ok");
  await interpreter.run(steps);
  const [row] = interpreter.sourcesReport();
  assert.equal(row.status, "empty");
  assert.equal(interpreter.vars.caught, undefined);
});
