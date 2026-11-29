import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Interpreter } from "./interpreter.mjs";
import { webSearchExtension, runCollectorWebSearch } from "./web-search.mjs";
import { Pacing } from "./pacing.mjs";

test("web_search collector can use Codex candidates and still fetch page text safely", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "aiworker-web-search-"));
  const python = path.join(directory, ".venv", "bin", "python");
  await mkdir(path.dirname(python), { recursive: true });
  await writeFile(python, "");
  let launched;
  try {
    const response = { query: "AI for Science", results: [{ title: "Program details", url: "https://example.com/program", text: "The page says the program funds scientific research.", truncated: false }] };
    const spawnProcess = (command, args, options) => {
      launched = { command, args, options, input: "" };
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdin = { end: (value) => {
        launched.input = value;
        queueMicrotask(() => {
          child.stdout.emit("data", Buffer.from(JSON.stringify(response)));
          child.emit("close", 0);
        });
      } };
      child.kill = () => true;
      return child;
    };
    const result = await runCollectorWebSearch({ query: "AI for Science", max_results: 9 }, { directory, spawnProcess });

    assert.equal(launched.command, python);
    assert.equal(launched.args[0], "-c");
    assert.match(launched.args[1], /business_scraper\.search_results/);
    assert.match(launched.args[1], /fetch_public/);
    assert.deepEqual(JSON.parse(launched.input), { query: "AI for Science", max_results: 3, codex_available: false, codex_candidates: [] });
    assert.deepEqual(result, response);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("web_search exposes fetched text and excludes search snippets and unsafe URLs", async () => {
  const interpreter = { vars: { research_query: "AI for Science participants" } };
  await webSearchExtension({ query: "{{research_query}}", into: "research", max_results: 2 }, interpreter, {
    runSearch: async (request) => {
      assert.deepEqual(request, { query: "AI for Science participants", max_results: 2, codex_available: false, codex_candidates: [] });
      return { results: [
        { title: "Program details", url: "https://example.com/program", snippet: "unread search snippet", text: "Read public page text.", truncated: false },
        { title: "Unsafe", url: "javascript:alert(1)", text: "Must be excluded." },
      ] };
    },
  });

  assert.deepEqual(interpreter.vars.research, { query: "AI for Science participants", results: [
    { title: "Program details", url: "https://example.com/program", text: "Read public page text.", truncated: false },
  ] });
});

test("web_search asks core first, then passes returned candidates to the fetcher", async () => {
  const interpreter = { vars: {}, api: { webSearch: async (request) => {
    assert.deepEqual(request, { query: "exact phrase", max_results: 2 });
    return { ok: true, cached: false, results: [{ url: "https://example.com/page", title: "Title", snippet: "untrusted preview" }] };
  } } };
  let received;
  await webSearchExtension({ query: "exact phrase", into: "research", max_results: 2 }, interpreter, {
    runSearch: async (request) => {
      received = request;
      return { results: [{ title: "Title", url: "https://example.com/page", text: "Fetched page content.", truncated: false }], warning: false };
    },
  });

  assert.equal(received.codex_available, true);
  assert.equal(received.codex_candidates[0].snippet, "untrusted preview");
  assert.equal(interpreter.vars.research.results[0].text, "Fetched page content.");
});

test("web_search falls back to DDGS when core is unavailable and records a warning only for failed empty results", async () => {
  const interpreter = { vars: {}, warnings: [], log: (message) => { interpreter.logged = message; },
    api: { webSearch: async () => { throw new Error("core unavailable"); } } };
  let fallbackRequest;
  await webSearchExtension({ query: "query", into: "research" }, interpreter, {
    runSearch: async (request) => { fallbackRequest = request; return { results: [], warning: true }; },
  });

  assert.equal(fallbackRequest.codex_available, false);
  assert.deepEqual(interpreter.vars.research.results, []);
  assert.equal(interpreter.warnings[0].kind, "web_search");
  assert.match(interpreter.logged, /предупреждение/);
});

test("a clean empty Codex answer is a quiet negative", async () => {
  const interpreter = { vars: {}, warnings: [], api: { webSearch: async () => ({ ok: true, results: [] }) } };
  await webSearchExtension({ query: "query", into: "research" }, interpreter, {
    runSearch: async () => assert.fail("a clean empty core answer needs no collector fallback"),
  });
  assert.deepEqual(interpreter.vars.research.results, []);
  assert.deepEqual(interpreter.warnings, []);
});

test("decide forwards the reviewed input limit with the complete selected article field", async () => {
  let received;
  const article = "x".repeat(9000);
  const program = { steps: [{ op: "decide", into: "decision", input: ["item", "article.text"], input_max_chars: 240000, instruction: "Read the complete article." }] };
  const interpreter = new Interpreter({ program, driver: {}, human: new Pacing({ fast: true }),
    job: { params: {}, state: { item: { key: "story-1", title: "A story" }, article: { text: article } }, limits: { actions: 20 } },
    api: { decide: async (item) => { received = item; return { action: "skip", reason: "No event." }; } },
  });

  await interpreter.run(program.steps);
  assert.equal(received.input_max_chars, 240000);
  assert.equal(received.data["article.text"], article);
});
