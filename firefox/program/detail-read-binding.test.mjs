import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function makeInterpreter(items, { mismatch = new Set(), taskId = 0 } = {}) {
  let currentUrl = "https://news.example/list", currentTitle = "AI news";
  const decisions = [];
  const driver = {
    url: async () => currentUrl,
    title: async () => currentTitle,
    goto: async (url) => {
      const item = items.find((candidate) => candidate.url === url);
      if (mismatch.has(url)) {
        currentUrl = "https://news.example/unrelated";
        currentTitle = "Unrelated article";
      } else {
        currentUrl = url;
        currentTitle = `${item?.title || ""} details`;
      }
      return { status: 200, url: currentUrl };
    },
    pageState: async () => "ok",
    textLength: async () => 100,
    pageText: async () => `${currentTitle}. Body text.`,
    count: async () => 0,
    extract: async () => ({ text: `${currentTitle}: full article text` }),
  };
  const program = {
    steps: [{ op: "for_each", list: "items", as: "item", steps: [
      { op: "call", name: "read_article" },
      { op: "decide", input: ["item", "article.text"], into: "decision" },
    ] }],
    procedures: { read_article: [{ op: "try", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "extract", into: "article", optional: true, fields: { text: { selector: "article, main, body", attr: "text" } } },
    ], catch: [] }] },
  };
  const interpreter = new Interpreter({ driver, program, job: { task_id: taskId, state: { items }, params: {}, domains: ["news.example"], limits: { actions: 30 } },
    api: { decide: async (payload) => { decisions.push(payload); return { score: 90, action: "draft", reply: "" }; } },
    human: new Pacing({ fast: true }) });
  return { interpreter, decisions };
}

test("detail text is cleared between items and an unrelated loaded page cannot reuse the prior article", async () => {
  const items = [
    { key: "first", title: "First story", url: "https://news.example/first" },
    { key: "second", title: "Second story", url: "https://news.example/second" },
  ];
  const { interpreter, decisions } = makeInterpreter(items, { mismatch: new Set([items[1].url]) });

  await interpreter.run(interpreter.program.steps);

  assert.equal(decisions.length, 2);
  assert.match(decisions[0].data["article.text"], /First story details: full article text/);
  assert.equal(decisions[1].data["article.text"], undefined, "a caught failed detail read does not retain the previous item's text");
});

test("T176 retries one temporary article navigation failure and keeps the verified source URL", async () => {
  const items = [{ key: "retry", title: "Retry story", url: "https://news.example/retry" }];
  const { interpreter, decisions } = makeInterpreter(items, { taskId: 176 });
  interpreter.driver.read = async (selector, options) => selector === 'link[rel="canonical"]' && options?.attr === "href"
    ? "https://news.example/canonical-retry?utm_source=feed" : "";
  const goto = interpreter.driver.goto;
  let calls = 0;
  interpreter.driver.goto = async (url) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("net::ERR_TIMED_OUT"), { code: "ETIMEDOUT" });
    return goto(url);
  };

  await interpreter.run(interpreter.program.steps);

  assert.equal(calls, 2);
  assert.match(decisions[0].data["article.text"], /full article text/);
  assert.equal(decisions[0].data.canonical_url, "https://news.example/canonical-retry?utm_source=feed");
});

test("T176 records a read error after its single temporary retry is exhausted", async () => {
  const items = [{ key: "retry-failed", title: "Retry failed story", url: "https://news.example/retry-failed" }];
  const { interpreter, decisions } = makeInterpreter(items, { taskId: 176 });
  let calls = 0;
  interpreter.driver.goto = async () => { calls += 1; throw Object.assign(new Error("net::ERR_TIMED_OUT"), { code: "ETIMEDOUT" }); };

  await interpreter.run(interpreter.program.steps);

  assert.equal(calls, 2);
  assert.equal(decisions[0].data.article_read_error, "article_source_read_failed");
  assert.equal(decisions[0].data["article.text"], undefined);
});

test("T176 navigation-only extraction is not marked complete and carries the existing read-error signal", async () => {
  const items = [{ key: "chrome-only", title: "TechCrunch outage story", url: "https://news.example/chrome-only", description: "Latest / Startups / Venture / AI / Apps" }];
  const { interpreter, decisions } = makeInterpreter(items, { taskId: 176 });
  let usedArticleExtraction = false;
  interpreter.driver.extract = async (fields) => {
    usedArticleExtraction = fields.text.article_body === true;
    return { text: "" };
  };

  await interpreter.run(interpreter.program.steps);

  assert.equal(usedArticleExtraction, true, "the selected T176 runtime must use the semantic article extractor");
  assert.equal(decisions[0].data.article_read_error, "article_source_read_failed");
  assert.equal(decisions[0].data["article.text"], undefined, "navigation is not sent as article text");
  assert.equal(items[0]._source_complete, undefined, "page chrome must not mark the source item complete");
});

test("T176 stores article paragraphs as the source description instead of the page shell", async () => {
  const items = [{ key: "article-body", title: "A real news story", url: "https://news.example/article-body", description: "Listing teaser" }];
  const { interpreter, decisions } = makeInterpreter(items, { taskId: 176 });
  const article = "Engineers restored the service after identifying a configuration error. The company said customer records were not affected.";
  interpreter.driver.pageText = async () => "Latest / Startups / Venture / Apple / Security / AI / Apps";
  interpreter.driver.extract = async () => ({ text: article });

  await interpreter.run(interpreter.program.steps);

  assert.equal(items[0].description, article);
  assert.equal(items[0]._source_complete, true);
  assert.equal(decisions[0].data["article.text"], article);
});

test("a page with the requested URL but a different title is not accepted as the item's detail", async () => {
  const items = [{ key: "first", title: "First story", url: "https://news.example/first" }];
  const { interpreter, decisions } = makeInterpreter(items);
  const originalGoto = interpreter.driver.goto;
  interpreter.driver.goto = async (url) => { await originalGoto(url); interpreter.driver.title = async () => "Unrelated article"; return { status: 200, url }; };

  await interpreter.run(interpreter.program.steps);

  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].data["article.text"], undefined, "title mismatch blocks text even when the URL is reused");
});

test("a single-page site that titles every project with its own name still matches on the exact item URL (task 174)", async () => {
  const items = [{ key: "p1", title: "Elementor Designer – Two Landing Pages", url: "https://news.example/projects/elementor/p1" }];
  const { interpreter, decisions } = makeInterpreter(items);
  const originalGoto = interpreter.driver.goto;
  interpreter.driver.goto = async (url) => { await originalGoto(url); interpreter.driver.title = async () => "News"; return { status: 200, url }; };

  await interpreter.run(interpreter.program.steps);

  assert.equal(decisions.length, 1);
  assert.match(decisions[0].data["article.text"] || "", /full article text/, "the site-name title on the exact URL is accepted");
});


test("a site-name title on the item's own path with a logged-in suffix (…/details) is accepted too (task 174)", async () => {
  const items = [{ key: "p2", title: "Stabilize Existing API Websites", url: "https://news.example/projects/api/p2" }];
  const { interpreter, decisions } = makeInterpreter(items);
  interpreter.driver.goto = async (url) => {
    interpreter.driver.url = async () => `${url}/details`;
    interpreter.driver.title = async () => "News";
    return { status: 200, url: `${url}/details` };
  };

  await interpreter.run(interpreter.program.steps);

  assert.equal(decisions.length, 1);
  assert.match(decisions[0].data["article.text"] || "", /full article text/);
});

test("Freelancehunt accepts a translated title and changed slug when the project ID matches (task 60, 13.11.2026)", async () => {
  const items = [{ key: "fh", title: "Collect prices for auto parts from avto.pro (831 items, Excel) - 900UAH", url: "https://freelancehunt.com/en/project/collect-prices-for-auto-parts-from/1664652.html" }];
  const { interpreter, decisions } = makeInterpreter(items);
  interpreter.domains = ["freelancehunt.com"];
  const originalGoto = interpreter.driver.goto;
  interpreter.driver.goto = async (url) => {
    await originalGoto(url);
    interpreter.driver.url = async () => "https://freelancehunt.com/project/zibraty-tsiny-na-avtozapchastyny/1664652.html";
    interpreter.driver.title = async () => "Зібрати ціни на автозапчастини з avto.pro (831 позиція, Excel) – freelance job • Data Parsing | Customer Ievhen Likhachev";
    return { status: 200, url: "https://freelancehunt.com/project/zibraty-tsiny-na-avtozapchastyny/1664652.html" };
  };
  await interpreter.run(interpreter.program.steps);
  assert.equal(decisions.length, 1);
  assert.match(decisions[0].data["article.text"] || "", /full article text/, "same stable ID accepts locale and slug changes despite title translation");

  const other = makeInterpreter([{ key: "fh2", title: "Collect prices for auto parts from avto.pro (831 items, Excel) - 900UAH", url: "https://freelancehunt.com/en/project/collect-prices-for-auto-parts-from/1664652.html" }]);
  other.interpreter.domains = ["freelancehunt.com"];
  const otherGoto = other.interpreter.driver.goto;
  other.interpreter.driver.goto = async (url) => { await otherGoto(url); other.interpreter.driver.url = async () => "https://freelancehunt.com/uk/project/collect-prices/1664653.html"; other.interpreter.driver.title = async () => "Зібрати ціни на автозапчастини з avto.pro (831 позиція, Excel)"; return { status: 200, url: "https://freelancehunt.com/uk/project/collect-prices/1664653.html" }; };
  await other.interpreter.run(other.interpreter.program.steps);
  assert.equal(other.decisions[0].data["article.text"], undefined, "a different project ID is rejected even when title entities and numbers match");
});

test("Freelancehunt resolves a missing expected URL from the current item and rejects a different project ID (task 60, 14.11.2026)", async () => {
  const item = { key: "fh", title: "Collect prices for auto parts from avto.pro (831 items, Excel) - 900UAH",
    url: "https://freelancehunt.com/en/project/zibrati-tsini-na-avtozapchastini-avto-pro/1664652.html?utm_source=rss&utm_medium=feed&utm_campaign=new_projects" };
  const actualUrl = "https://freelancehunt.com/project/zibrati-tsini-na-avtozapchastini-avto-pro/1664652.html";
  const actualTitle = "Зібрати ціни на автозапчастини з avto.pro (831 позиція, Excel) – freelance job • Data Parsing | Customer Ievhen Likhachev";
  const matching = makeInterpreter([item]);
  matching.interpreter.domains = ["freelancehunt.com"];
  const matchingGoto = matching.interpreter.driver.goto;
  matching.interpreter.driver.goto = async (url) => {
    await matchingGoto(url);
    matching.interpreter.itemDetailRead.expectedUrl = "";
    matching.interpreter.driver.url = async () => actualUrl;
    matching.interpreter.driver.title = async () => actualTitle;
    return { status: 200, url: actualUrl };
  };
  await matching.interpreter.run(matching.interpreter.program.steps);
  assert.match(matching.decisions[0].data["article.text"] || "", /full article text/, "the item URL supplies the missing expected ID despite translated title and slug");

  const different = makeInterpreter([item]);
  different.interpreter.domains = ["freelancehunt.com"];
  const differentGoto = different.interpreter.driver.goto;
  different.interpreter.driver.goto = async (url) => {
    await differentGoto(url);
    different.interpreter.itemDetailRead.expectedUrl = "";
    different.interpreter.driver.url = async () => actualUrl.replace("1664652", "1664653");
    different.interpreter.driver.title = async () => actualTitle;
    return { status: 200, url: actualUrl.replace("1664652", "1664653") };
  };
  await different.interpreter.run(different.interpreter.program.steps);
  assert.equal(different.decisions[0].data["article.text"], undefined, "a different project ID is rejected even with the expected URL field missing");
});

test("translated title fallback ignores a budget suffix and matches shared numbers and named entities when URLs have no ID", async () => {
  const items = [{ key: "fh-no-id", title: "Collect prices for auto parts from avto.pro (831 items, Excel) - 900UAH", url: "https://freelancehunt.com/project/collect-prices.html" }];
  const { interpreter, decisions } = makeInterpreter(items);
  interpreter.domains = ["freelancehunt.com"];
  const originalGoto = interpreter.driver.goto;
  interpreter.driver.goto = async (url) => {
    await originalGoto(url);
    interpreter.driver.url = async () => "https://freelancehunt.com/uk/project/collect-prices-new.html";
    interpreter.driver.title = async () => "Зібрати ціни на автозапчастини з avto.pro (831 позиція, Excel)";
    return { status: 200, url: "https://freelancehunt.com/uk/project/collect-prices-new.html" };
  };
  await interpreter.run(interpreter.program.steps);
  assert.match(decisions[0].data["article.text"] || "", /full article text/);
});

test("T176 save attaches the body of the page just read to the composed news element", async () => {
  const items = [
    { key: "https://news.example/a", title: "Story A", url: "https://news.example/a" },
    { key: "https://news.example/b", title: "Story B", url: "https://news.example/b" },
  ];
  const { interpreter } = makeInterpreter(items, { taskId: 176, mismatch: new Set([items[1].url]) });
  interpreter.program.steps[0].steps.push(
    { op: "set", var: "news.url", value: "{{item.url}}" },
    { op: "set", var: "news.key", value: "{{item.url}}" },
    { op: "save", item: "news" },
  );

  await interpreter.run(interpreter.program.steps);

  assert.match(interpreter.saved[0].data.article_text, /full article text/);
  assert.equal(interpreter.saved[1].data.article_text, undefined, "an unread page must not reuse the previous article");
});

test("a save of another element or task never receives the article body", async () => {
  const items = [{ key: "https://news.example/a", title: "Story A", url: "https://news.example/a" }];
  for (const [taskId, url] of [[176, "https://news.example/other"], [42, "{{item.url}}"]]) {
    const { interpreter } = makeInterpreter(items, { taskId });
    interpreter.program.steps[0].steps.push({ op: "set", var: "news.url", value: url }, { op: "save", item: "news" });
    await interpreter.run(interpreter.program.steps);
    assert.equal(interpreter.saved[0].data.article_text, undefined);
  }
});

test("a feed link to another site is skipped inside «Попробовать» and stops the run outside it", async () => {
  const items = [
    { key: "off", title: "Elsewhere", url: "https://other.example/story" },
    { key: "on", title: "Story", url: "https://news.example/on" },
  ];
  const { interpreter, decisions } = makeInterpreter(items);
  const visited = [], goto = interpreter.driver.goto;
  interpreter.driver.goto = async (url) => { visited.push(url); return goto(url); };
  await interpreter.run(interpreter.program.steps);
  assert.deepEqual(visited, ["https://news.example/on"]);
  assert.equal(decisions.length, 2);

  const bare = makeInterpreter(items).interpreter;
  await assert.rejects(bare.run([{ op: "goto", url: "https://other.example/story" }]), { code: "FATAL" });
});

test("a page opened after the submit is a confirmation page, not the element's own page", async () => {
  const items = [{ key: "a", title: "vacancy.created", url: "https://news.example/a" }];
  const { interpreter } = makeInterpreter(items, { mismatch: new Set([items[0].url]) });
  interpreter.currentItem = () => items[0];
  interpreter.submitted = true;
  await interpreter.run([{ op: "goto", url: items[0].url }]);
  assert.equal(interpreter.itemDetailRead, null);
  await interpreter.verifyItemDetailPage();
});

test("a 429 waits (Retry-After, capped) and asks again twice, then goes on with the last answer (card 1789)", async () => {
  const items = [{ key: "hub", title: "Hub list", url: "https://news.example/hub" }];
  const { interpreter } = makeInterpreter(items);
  const waits = []; interpreter.rateLimitSleep = async (ms) => { waits.push(ms); };
  let calls = 0;
  interpreter.driver.goto = async (url) => { calls += 1; return calls < 3 ? { status: 429, url, headers: calls === 1 ? { "retry-after": "10" } : {} } : { status: 200, url }; };
  await interpreter.run(interpreter.program.steps);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [10000, 15000]);
  const limited = makeInterpreter(items);
  const waits2 = []; limited.interpreter.rateLimitSleep = async (ms) => { waits2.push(ms); };
  let calls2 = 0;
  limited.interpreter.driver.goto = async (url) => { calls2 += 1; return { status: 429, url, headers: { "retry-after": "900" } }; };
  await limited.interpreter.run(limited.interpreter.program.steps);
  assert.equal(calls2, 3, "two repeats at most");
  assert.deepEqual(waits2, [30000, 30000], "Retry-After is capped");
});
