import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as pageFunctions from "./page-functions.mjs";
import { extractInPage, isSensitiveFieldEl, publicationDiagnosticsInPage } from "./page-functions.mjs";

function field({ type = "text", name = "", className = "", attrs = {}, labels = [] } = {}) {
  return {
    tagName: "INPUT", type, name, id: "", className, nodeType: 1, parentElement: null, labels,
    matches: (selector) => selector === "input,textarea,select",
    closest: () => null,
    getAttribute: (key) => attrs[key] ?? null,
  };
}

test("sensitive password, code and payment fields cannot become published_text", () => {
  assert.equal(isSensitiveFieldEl(field({ type: "password" })), true);
  assert.equal(isSensitiveFieldEl(field({ attrs: { autocomplete: "one-time-code" } })), true);
  assert.equal(isSensitiveFieldEl(field({ attrs: { placeholder: "Recovery code" } })), true);
  assert.equal(isSensitiveFieldEl(field({ name: "cc-number" })), true);
  assert.equal(isSensitiveFieldEl(field({ className: "api-key-input" })), true);
});

test("ordinary text inputs remain eligible for the per-item published text", () => {
  assert.equal(isSensitiveFieldEl(field({ attrs: { placeholder: "Post text" } })), false);
});

test("article body extraction prefers article prose over navigation in an earlier main element", () => {
  const previous = globalThis.document;
  const story = "The company reported that its engineering team restored service after an unexpected outage. ".repeat(2).trim();
  const nav = "Latest / Startups / Venture / Apple / Security / AI / Apps";
  const related = "A different story elsewhere on the page describes another product and a separate company announcement. ".repeat(4).trim();
  const paragraph = (text, insideNav = false) => ({ innerText: text, textContent: text,
    closest: (selector) => insideNav && selector.includes("nav") ? {} : null });
  const article = { closest: () => null, querySelectorAll: () => [paragraph(story)] };
  const main = { closest: () => null, querySelectorAll: () => [paragraph(nav, true), paragraph(related)] };
  const body = { closest: () => null, querySelectorAll: () => [paragraph(nav, true), paragraph(related)] };
  globalThis.document = {
    querySelector: () => main,
    querySelectorAll: (selector) => selector === "article" ? [article] : selector === "main" ? [main] : selector === "body" ? [body] : [],
  };
  try {
    assert.deepEqual(extractInPage({ text: { selector: "article, main, body", article_body: true } }), { text: story });
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test("article body extraction returns empty for navigation-only page chrome", () => {
  const previous = globalThis.document;
  const nav = { innerText: "Latest / Startups / Venture / Apple / Security / AI / Apps", textContent: "Latest / Startups / Venture / Apple / Security / AI / Apps",
    closest: (selector) => selector.includes("nav") ? {} : null };
  const main = { closest: () => null, querySelectorAll: () => [nav] };
  globalThis.document = { querySelector: () => main, querySelectorAll: (selector) => selector === "main" || selector === "body" ? [main] : [] };
  try {
    assert.deepEqual(extractInPage({ text: { selector: "article, main, body", article_body: true } }), { text: "" });
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test("article body extraction excludes a longer CSS-hidden duplicate and hidden paragraphs", () => {
  const previous = globalThis.document, previousStyle = globalThis.getComputedStyle;
  const visibleStory = "The visible article explains how the company restored service after a brief outage. ".repeat(2).trim();
  const hiddenStory = "A hidden duplicate contains a much longer article that should never replace the visible source. ".repeat(8).trim();
  const paragraph = (text, parent, display = "block") => ({ innerText: text, textContent: text, parentElement: parent,
    cssDisplay: display, getAttribute: () => null, closest: () => null });
  const hiddenParent = { cssDisplay: "none", parentElement: null, hidden: false, getAttribute: () => null, closest: () => null };
  const hiddenArticle = { parentElement: hiddenParent, closest: () => null, querySelectorAll: () => [paragraph(hiddenStory, hiddenParent)] };
  const visibleArticle = { parentElement: null, closest: () => null, querySelectorAll: () => [
    paragraph(hiddenStory, null, "none"), paragraph(visibleStory, null),
  ] };
  globalThis.document = { querySelector: () => hiddenArticle,
    querySelectorAll: (selector) => selector === "article" ? [hiddenArticle, visibleArticle] : [] };
  globalThis.getComputedStyle = (node) => ({ display: node?.cssDisplay || "block", visibility: "visible", opacity: "1", contentVisibility: "visible" });
  try {
    assert.deepEqual(extractInPage({ text: { selector: "article", article_body: true } }), { text: visibleStory });
  } finally {
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
    if (previousStyle === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = previousStyle;
  }
});

test("publication diagnostics keep only visible notices and capture composer state", () => {
  const previous = globalThis.document;
  const element = (copy, shown = true, parent = null) => ({ innerText: copy, hidden: !shown, offsetWidth: shown ? 10 : 0, offsetHeight: shown ? 10 : 0,
    getClientRects: () => shown ? [{}] : [], getAttribute: (name) => name === "aria-hidden" ? null : null, closest: () => parent });
  const dialog = element("", true);
  const composer = element("Vacancy text", true, dialog);
  const nodes = [element("Whoops! You already said that"), element("stale hidden error", false)];
  globalThis.document = { querySelectorAll: () => nodes, querySelector: () => composer };
  try {
    assert.deepEqual(publicationDiagnosticsInPage({ platform: "x", composerSelector: "[data-testid=tweetTextarea_0]" }), {
      platform: "x", notices: ["Whoops! You already said that"],
      composer: { visible: true, dialog_open: true, has_text: true, text_preview: "Vacancy text" },
    });
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test("publication diagnostics record a visible Threads retry control", () => {
  const previous = globalThis.document;
  const button = { innerText: "Try again", hidden: false, offsetWidth: 10, offsetHeight: 10, getClientRects: () => [{}], getAttribute: () => null };
  globalThis.document = { querySelectorAll: (selector) => selector.startsWith("button") ? [button] : [], querySelector: () => null };
  try {
    assert.deepEqual(publicationDiagnosticsInPage({ platform: "threads", composerSelector: "[role=dialog] [contenteditable=true]" }).notices, ["Try again"]);
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test("every page function is self-contained: it is serialized alone and cannot see the module's other names", () => {
  // extractInPage once called a module-level helper: the direct call above passed, the page threw ReferenceError and T176 lost every article.
  const source = readFileSync(new URL("./page-functions.mjs", import.meta.url), "utf8");
  const names = [...source.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm)].map((match) => match[1]);
  const escapes = [];
  for (const [name, fn] of Object.entries(pageFunctions)) {
    if (typeof fn !== "function") continue;
    const body = `${fn}`.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
    for (const other of names) {
      if (other === name || !new RegExp(`(?<![\\w$.])${other}\\s*\\(`).test(body)) continue;
      if (new RegExp(`(?:function|const|let)\\s+${other}\\b`).test(body)) continue;
      escapes.push(`${name} -> ${other}`);
    }
  }
  assert.deepEqual(escapes, []);
});

test("article body extraction works from its serialized source, as page.evaluate runs it", () => {
  const story = "Engineers restored the service after identifying a configuration error in the gateway. ".repeat(2).trim();
  const p = { innerText: story, textContent: story, closest: () => null, getAttribute: () => null };
  const article = { closest: () => null, querySelectorAll: () => [p], getAttribute: () => null };
  const document = { querySelector: () => article, querySelectorAll: (selector) => selector === "article" ? [article] : [] };
  const run = new Function("document", `return (${extractInPage})({ text: { selector: "article, main, body", article_body: true } });`);
  assert.deepEqual(run(document), { text: story });
});

test("prose of related stories inside main is not the article, the page's own prose next to it is (card 176)", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("./fixtures/t176-related-only-main.html", import.meta.url), "utf8");
  const section = { getAttribute: (name) => name === "class" ? "related-stories" : null, hidden: false };
  const related = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(([, text]) => ({ innerText: text, closest: () => null, parentElement: section }));
  assert.equal(related.length, 2);
  const own = { innerText: "The requested article explains in its own words what the company changed and why it matters to customers.", closest: () => null, parentElement: null };
  const run = (paragraphs) => {
    const main = { closest: () => null, getAttribute: () => null, querySelectorAll: () => paragraphs };
    section.parentElement = main; own.parentElement = main;
    const document = { querySelector: () => main, querySelectorAll: (selector) => selector === "main" || selector === "body" ? [main] : [] };
    return new Function("document", `return (${extractInPage})({ text: { selector: "article, main, body", article_body: true } });`)(document).text;
  };
  assert.equal(run(related), "");
  assert.equal(run([...related, own]), own.innerText);
});

test("publication diagnostics return the link of X's success toast", () => {
  const previous = globalThis.document;
  const link = { href: "https://x.com/GloapNet/status/123", hidden: false, offsetWidth: 10, offsetHeight: 10, getClientRects: () => [{}], getAttribute: () => null };
  globalThis.document = { querySelectorAll: (selector) => selector.includes('a[href*="/status/"]') ? [link] : [], querySelector: () => null };
  try {
    assert.deepEqual(publicationDiagnosticsInPage({ platform: "x", composerSelector: "[data-testid=tweetTextarea_0]" }).toast_links, ["https://x.com/GloapNet/status/123"]);
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});
