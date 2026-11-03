import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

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
