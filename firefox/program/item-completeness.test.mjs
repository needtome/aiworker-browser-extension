import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interpreter } from "./interpreter.mjs";

const wpFixture = JSON.parse(readFileSync(new URL("../../webhub/test/fixtures/gallery/wordpress_jobs/case.json", import.meta.url), "utf8"));
const wpVacancyHtml = readFileSync(new URL(`../../webhub/test/fixtures/gallery/wordpress_jobs/${wpFixture.pages["https://jobs.wordpress.net/job/lead-web-developer-8/"]}`, import.meta.url), "utf8");

async function inspectDetailPage({ text, passwordFieldVisible = false }) {
  const itemUrl = "https://news.example/article/42";
  let currentUrl = "https://news.example/search";
  let decisionInput = null;
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = itemUrl; return { final_url: itemUrl }; },
    extractList: async () => [{ title: "Public story", url: itemUrl, description: "Listing summary." }],
    extract: async () => ({ title: "Public story", description: "Full story content." }),
    count: async (selector) => selector.includes("password") && passwordFieldVisible ? 1 : 0,
    isVisible: async (selector) => selector.includes("password") && passwordFieldVisible,
    pageText: async () => text,
    textLength: async () => text.length,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://news.example/search", steps: [] }, domains: ["news.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 90, action: "draft", reason: "Public story", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a", description: ".summary" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "extract", fields: { title: "h1", description: ".description" }, into: "detail" },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);

  return decisionInput.data;
}

test("an item becomes complete after its own redirected detail page is extracted", async () => {
  const itemUrl = "https://jobs.example/projects/40797151";
  const finalUrl = "https://jobs.example/en/projects/40797151/";
  const canonicalUrl = "https://jobs.example/projects/40797151.html";
  let decisionInput = null;
  let currentUrl = "https://jobs.example/search";
  const driver = {
    url: async () => currentUrl,
    goto: async (url) => { currentUrl = finalUrl; return { final_url: finalUrl }; },
    extractList: async () => [{ title: "WordPress website", url: itemUrl, description: "Short card excerpt" }],
    extract: async () => ({ title: "WordPress website", description: "Build a multilingual business website." }),
    count: async (selector) => selector.includes("canonical") ? 1 : 0,
    read: async (selector, { attr }) => selector.includes("canonical") && attr === "href" ? canonicalUrl : "",
    pageText: async () => "WordPress website Build a multilingual business website. Includes pages, forms, and responsive layout.",
    textLength: async () => 80,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://jobs.example/search", steps: [] }, domains: ["jobs.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 92, action: "draft", reason: "Fits", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "extract", fields: { title: "h1", description: ".description" }, into: "detail" },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);

  assert.equal(decisionInput.data._source_complete, true);
  assert.equal(decisionInput.data._final_url, finalUrl);
  assert.equal(decisionInput.data._canonical_url, canonicalUrl);
  assert.match(decisionInput.data.description, /responsive layout/);
  assert.match(decisionInput.data._project_text, /multilingual business website/);
});

test("WordPress Jobs reads the fixture vacancy page before scoring and drafting, and names only vacancy skills", async () => {
  const listingUrl = "https://jobs.wordpress.net/", vacancyUrl = "https://jobs.wordpress.net/job/lead-web-developer-8/";
  let currentUrl = listingUrl, decisionInput = null, replyInput = null;
  const body = wpVacancyHtml.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const card = { key: vacancyUrl, url: vacancyUrl, title: "Lead Web Developer", company: "Urban Land Institute", description: "Lead Web Developer Urban Land Institute Washington D.C. Full Time" };
  const driver = { url: async () => currentUrl, goto: async (url) => { currentUrl = url; }, newTab: async () => {}, closeTab: async () => { currentUrl = listingUrl; },
    extractList: async () => [card], read: async (selector, { attr } = {}) => selector === "h1" && attr === "text" ? "Lead Web Developer — WordPress Platform" : selector === "body" && attr === "text" ? body : "",
    pageText: async () => body, count: async () => 0, isVisible: async () => false, textLength: async () => body.length };
  const program = { steps: [{ op: "extract_list", item: "a.job-card", fields: { title: { selector: ".job-card__title", attr: "text" }, url: { selector: ":self", attr: "href" } }, key: "url", into: "items", enrich_full_card: true },
    { op: "for_each", list: "items", as: "item", only_new: true, steps: [
      { op: "decide", input: ["item"], into: "d" }, { op: "persona_reply", url: "{{item.url}}", instruction: "Prepare an application.", into: "reply" },
    ] }] };
  const interpreter = new Interpreter({ driver, job: { domains: ["jobs.wordpress.net"], events: [], seen_keys: [], limits: { actions: 20 } }, program,
    dry: true, log: () => {}, human: { between: async () => {}, read: async () => {}, wait: async () => {} }, api: {
      decide: async (input) => { decisionInput = input; return { action: "draft", score: 90 }; },
      personaReply: async (input) => { replyInput = input; return { decision: "respond", reply: "I have experience developing WordPress sites and plugins with PHP.", lang: "en", approval_required: true }; },
    } });

  await interpreter.run(program.steps);

  assert.equal(decisionInput.data._source_complete, true);
  assert.equal(decisionInput.data.title, "Lead Web Developer — WordPress Platform");
  assert.match(decisionInput.data.description, /Requirements[\s\S]*PHP and WordPress plugin development/);
  assert.match(replyInput.text, /Requirements[\s\S]*PHP and WordPress plugin development/);
  assert.match(replyInput.instruction, /не упоминай в отклике навык, которого нет в тексте вакансии/i);
  assert.doesNotMatch(interpreter.vars.reply.reply, /back\s?end/i, "the draft does not add an absent skill");
});

test("a blank detail extract does not complete an item", async () => {
  const itemUrl = "https://jobs.example/project/1";
  let decisionInput = null;
  let currentUrl = "https://jobs.example/search";
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = itemUrl; return { final_url: itemUrl }; },
    extractList: async () => [{ title: "Project", url: itemUrl }],
    extract: async () => ({ description: "" }),
    count: async () => 0,
    pageText: async () => "Project title only",
    textLength: async () => 18,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://jobs.example/search", steps: [] }, domains: ["jobs.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 90, action: "draft", reason: "Need details", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "extract", fields: { description: ".description" }, into: "detail", optional: true },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);

  assert.equal(decisionInput.data._source_complete, false);
  assert.equal(decisionInput.data._project_text, undefined);
});

test("a non-empty get on the item's own redirected page completes it", async () => {
  const itemUrl = "https://jobs.example/project/2";
  const finalUrl = "https://jobs.example/project/2/details";
  let currentUrl = "https://jobs.example/search";
  let decisionInput = null;
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = finalUrl; return { final_url: finalUrl }; },
    extractList: async () => [{ title: "Project 2", url: itemUrl }],
    read: async (selector) => selector === ".description" ? "A detailed project description." : "",
    count: async () => 0,
    pageText: async () => "Project 2. A detailed project description. Requirements and scope.",
    textLength: async () => 58,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://jobs.example/search", steps: [] }, domains: ["jobs.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 90, action: "draft", reason: "Fits", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "get", selector: ".description", into: "description" },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);

  assert.equal(decisionInput.data._source_complete, true);
  assert.equal(decisionInput.data._final_url, finalUrl);
  assert.match(decisionInput.data.description, /Requirements and scope/);
});

test("a project card redirected to login keeps its listing data and is not marked complete", async () => {
  const itemUrl = "https://jobs.example/project/one";
  const loginUrl = "https://jobs.example/login?next=%2Fproject%2Fone";
  let currentUrl = "https://jobs.example/search";
  let decisionInput = null;
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = loginUrl; return { final_url: loginUrl }; },
    extractList: async () => [{ title: "Project one", url: itemUrl, description: "Original card description." }],
    extract: async () => ({ title: "Sign in", description: "Sign in to continue. Email and password." }),
    count: async (selector) => selector.includes("canonical") ? 1 : 0,
    read: async (selector, { attr }) => selector.includes("canonical") && attr === "href" ? loginUrl : "",
    pageText: async () => "Sign in to continue. Email and password.",
    textLength: async () => 39,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://jobs.example/search", steps: [] }, domains: ["jobs.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 60, action: "draft", reason: "Incomplete", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });

  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a", description: ".summary" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "extract", fields: { title: "h1", description: ".description" }, into: "detail" },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);

  assert.equal(decisionInput.data.title, "Project one");
  assert.equal(decisionInput.data.description, "Original card description.");
  assert.equal(decisionInput.data._source_complete, false);
  assert.equal(decisionInput.data._incomplete_reason, "страница требует входа");
  assert.equal(decisionInput.data._final_url, undefined);
  assert.equal(decisionInput.data._canonical_url, undefined);
  assert.doesNotMatch(JSON.stringify(decisionInput.data), /Sign in to continue|jobs\.example\/login/);
});

test("full-card enrichment records a login redirect as incomplete without replacing the card", async () => {
  const itemUrl = "https://jobs.example/project/two";
  const loginUrl = "https://jobs.example/sign-in";
  let currentUrl = "https://jobs.example/search";
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = loginUrl; return { final_url: loginUrl }; },
    extractList: async () => [{ title: "Project two", url: itemUrl, description: "Second original excerpt." }],
    read: async () => "Please sign in to continue. Email and password.",
    pageText: async () => "Please sign in to continue. Email and password.",
    count: async () => 0,
    textLength: async () => 45,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://jobs.example/search", steps: [] }, domains: ["jobs.example"], targets: [], params: {} },
    api: {}, dry: true, log: () => {},
  });
  interpreter.blockTest = true;

  await interpreter.run([{ op: "extract_list", item: ".card", fields: { title: "a", url: "a", description: ".summary" }, enrich_full_card: true, into: "items" }]);
  const item = interpreter.vars.items[0];

  assert.equal(item.title, "Project two");
  assert.equal(item.description, "Second original excerpt.");
  assert.equal(item._source_complete, false);
  assert.equal(item._incomplete_reason, "страница требует входа");
  assert.equal(item._final_url, undefined);
  assert.equal(item._canonical_url, undefined);
  assert.doesNotMatch(JSON.stringify(item), /Please sign in|jobs\.example\/sign-in/);
});

test("a long public article with a Sign in navigation link is complete", async () => {
  const article = `Sign in\n${"This public article contains reporting, context, and detailed information for readers. ".repeat(25)}`;
  const item = await inspectDetailPage({ text: article });

  assert.equal(item._source_complete, true);
  assert.equal(item._incomplete_reason, undefined);
  assert.match(item.description, /public article contains reporting/);
});

test("a long public Russian article with a Войти navigation link is complete", async () => {
  const article = `Войти\n${"Эта публичная статья содержит подробный материал, факты и контекст для читателей. ".repeat(25)}`;
  const item = await inspectDetailPage({ text: article });

  assert.equal(item._source_complete, true);
  assert.equal(item._incomplete_reason, undefined);
  assert.match(item.description, /публичная статья содержит подробный материал/);
});

test("a short English sign-in prompt is incomplete", async () => {
  const item = await inspectDetailPage({ text: "Please sign in to continue" });

  assert.equal(item._source_complete, false);
  assert.equal(item._incomplete_reason, "страница требует входа");
});

test("a short Russian sign-in prompt is incomplete", async () => {
  const item = await inspectDetailPage({ text: "Пожалуйста, войдите, чтобы продолжить" });

  assert.equal(item._source_complete, false);
  assert.equal(item._incomplete_reason, "страница требует входа");
});

test("a visible password field keeps a long page incomplete", async () => {
  const pageText = "Secure account access. Enter your credentials to proceed. ".repeat(20);
  const item = await inspectDetailPage({ text: pageText, passwordFieldVisible: true });

  assert.equal(item._source_complete, false);
  assert.equal(item._incomplete_reason, "страница требует входа");
});

test("reading an attribute on the item page (og:image) keeps the feed description: no page text replaces it", async () => {
  const itemUrl = "https://recipes.example/recipes/tart/";
  let currentUrl = "https://recipes.example/feed";
  let decisionInput = null;
  const driver = {
    url: async () => currentUrl,
    goto: async () => { currentUrl = itemUrl; return { final_url: itemUrl }; },
    extractList: async () => [{ title: "Tart", url: itemUrl, description: "Short feed description of the tart." }],
    count: async () => 0,
    read: async (selector, { attr }) => attr === "content" ? "https://recipes.example/tart.jpg" : "",
    pageText: async () => "Tart: keto recipe — menu Recipes Products Nutrients … ingredients … " + "x".repeat(7000),
    textLength: async () => 7000,
  };
  const interpreter = new Interpreter({
    driver,
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    job: { program: { start_url: "https://recipes.example/feed", steps: [] }, domains: ["recipes.example"], targets: [], params: {} },
    api: { decide: async (input) => { decisionInput = input; return { score: 100, action: "draft", reason: "ok", allow_submit: false }; } },
    dry: true,
    log: () => {},
  });
  await interpreter.run([
    { op: "extract_list", item: ".card", fields: { title: "a", url: "a", description: ".d" }, into: "items" },
    { op: "for_each", list: "items", as: "item", steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "get", selector: "meta[property=\"og:image\"]", attr: "content", into: "og_image" },
      { op: "decide", input: ["item"], into: "d" },
    ] },
  ]);
  assert.equal(decisionInput.data.description, "Short feed description of the tart.");
  assert.equal(decisionInput.data._listing_description, undefined);
});
