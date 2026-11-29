import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("connected-site reads feed stable IDs into for_each only_new across runs", async () => {
  const calls = [];
  const items = [
    { id: "news-1", lang: "en", fields: { name: "First story" } },
    { id: "news-2", lang: "en", title: "Second story", url: "https://site.example/news/2" },
  ];
  const program = { steps: [
    { op: "site_read", site: 7, ability: "news/list", args: { lang: "{{params.lang}}" }, into: "news" },
    { op: "for_each", list: "news", as: "item", only_new: true, steps: [{ op: "save", item: "item" }] },
  ] };
  const siteRead = async (request) => { calls.push(request); return { ok: true, items }; };
  const first = new Interpreter({ driver: { url: async () => "" }, program, job: { params: { lang: "en" }, seen_keys: [], limits: { actions: 10 } },
    api: { siteRead }, human: new Pacing({ fast: true }) });
  await first.run(program.steps);
  assert.deepEqual(calls[0], { site: 7, ability: "news/list", args: { lang: "en" } });
  assert.equal(first.vars.news[0].key, "news-1");
  assert.equal(first.vars.news[0].title, "First story");
  assert.equal(first.vars.news[1].key, "news-2");
  assert.equal(first.saved.length, 2);

  const second = new Interpreter({ driver: { url: async () => "" }, program, job: { params: { lang: "en" }, seen_keys: [...first.seen], limits: { actions: 10 } },
    api: { siteRead }, human: new Pacing({ fast: true }) });
  await second.run(program.steps);
  assert.equal(calls.length, 2);
  assert.equal(second.saved.length, 0, "stable IDs already seen in the prior run are skipped");
  assert.equal(second.seenBefore, 2);
});

test("an empty connected-site list is a normal read with no saved items", async () => {
  const program = { steps: [{ op: "site_read", site: 7, ability: "news/list", args: { lang: "en" }, into: "news" }] };
  const it = new Interpreter({ driver: {}, program, job: { params: {}, limits: { actions: 10 } },
    api: { siteRead: async () => ({ ok: true, items: [] }) }, human: new Pacing({ fast: true }) });
  await it.run(program.steps);
  assert.deepEqual(it.vars.news, []);
  assert.equal(it.saved.length, 0);
  assert.equal(it.failureError, null);
});

test("args saved by PHP as [] (an empty object) are read as no arguments", async () => {
  const calls = [];
  const program = { steps: [{ op: "site_read", site: 1, ability: "gloap/facebook-vacancies", args: [], into: "items" }] };
  const it = new Interpreter({ driver: {}, program, job: { params: {}, limits: { actions: 10 } },
    api: { siteRead: async (r) => { calls.push(r); return { ok: true, items: [] }; } }, human: new Pacing({ fast: true }) });
  await it.run(program.steps);
  assert.equal(it.failureError, null);
  assert.deepEqual(calls[0].args, {});
});

test("an optional semantic get skips a control that is not on the form", async () => {
  const program = { steps: [{ op: "get", selector: { by: "role", role: ["combobox", "listbox"], any: ["Currency"] },
    attr: "selected_label", into: "currency", optional: true }] };
  const it = new Interpreter({ driver: { semanticSelector: async () => null }, program,
    job: { params: {}, limits: { actions: 10 } }, human: new Pacing({ fast: true }) });
  await it.run(program.steps);
  assert.equal(it.vars.currency, "");
  assert.equal(it.failureError, null);
});
