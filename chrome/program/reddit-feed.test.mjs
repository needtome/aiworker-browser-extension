import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const URL = "https://www.reddit.com/r/LocalLLaMA/.rss";
function make(response) {
  let requests = 0;
  const driver = { url: async () => "about:blank", request: async (_url, options) => { requests++; assert.equal(options.inspectNotFound, true); return response; } };
  const interpreter = new Interpreter({ driver, program: { steps: [{ op: "feed", url: URL, into: "items" }] },
    job: { domains: ["reddit.com"], params: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
  return { interpreter, requests: () => requests };
}

test("Reddit 404 Atom Not Found stays a failed source with explicit block and recovery instructions", async () => {
  const { interpreter } = make({ ok: false, status: 404, body: "<feed><title>Not Found</title></feed>", url: URL, headers: {} });
  await assert.rejects(interpreter.run(interpreter.program.steps), /Reddit ограничил чтение источника \(HTTP 404\).*Источник не удалён.*Подключите Reddit API.*Моём браузере/s);
  assert.equal(interpreter.sourcesReport()[0].status, "error");
  assert.match(interpreter.sourcesReport()[0].error, /Источник не удалён/);
});

test("Reddit 403 and 429 are classified as access limits, not removed feeds", async () => {
  for (const status of [403, 429]) {
    const { interpreter } = make({ ok: false, status, body: "", url: URL, headers: {} });
    await assert.rejects(interpreter.run(interpreter.program.steps), new RegExp(`Reddit ограничил чтение источника \\(HTTP ${status}\\)`));
    assert.equal(interpreter.sourcesReport()[0].status, "error");
  }
});

test("a configured Reddit OAuth reader supplies listing rows without touching the RSS endpoint", async () => {
  const { interpreter, requests } = make({ ok: false, status: 404, url: URL, headers: {} });
  interpreter.api.redditFeed = async () => ({ available: true, ok: true, items: [{ key: "post1", title: "A model release", url: "https://www.reddit.com/r/LocalLLaMA/comments/abc123/post/", description: "Details" }] });
  await interpreter.run(interpreter.program.steps);
  assert.equal(requests(), 0);
  assert.equal(interpreter.vars.items[0].title, "A model release");
  assert.equal(interpreter.sourcesReport()[0].status, "ok");
});

test("without Reddit OAuth, ordinary feed reading uses the executor browser request context", async () => {
  const { interpreter, requests } = make({ ok: true, status: 200, body: "<rss><channel><item><title>News</title><link>https://www.reddit.com/r/LocalLLaMA/comments/abc123/post/</link></item></channel></rss>", url: URL, headers: {} });
  await interpreter.run(interpreter.program.steps);
  assert.equal(requests(), 1);
  assert.equal(interpreter.vars.items[0].title, "News");
});
