import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { WebExtDriver, Human } from "../../../extension/src/driver-webext.mjs";
import { fakeExt } from "../../../extension/test/fakes.mjs";

function interpreter(driver, steps) {
  const program = { steps };
  return new Interpreter({ driver, program, job: { params: {}, state: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
}

test("recruiting auth check distinguishes a visible login form", async () => {
  const it = interpreter({ pageState: async () => "ok", count: async (sel) => sel === "input[type=password]" ? 1 : 0 },
    [{ op: "auth_check", login_selector: "input[type=password]", auth_selector: ".account", into: "auth" }]);
  await it.run(it.program.steps);
  assert.equal(it.vars.auth, "login_required");
});

test("recruiting auth check returns uncertain when no auth marker is configured or found", async () => {
  const it = interpreter({ pageState: async () => "ok", count: async () => 0 },
    [{ op: "auth_check", login_selector: "input[type=password]", auth_selector: ".account", into: "auth" }]);
  await it.run(it.program.steps);
  assert.equal(it.vars.auth, "uncertain");
});

test("site lookup tries synonyms until the autocomplete provides an exact option", async () => {
  const typed = [];
  let optionText = "";
  const driver = {
    count: async (sel) => sel === "input[name=rank]" || (sel === ".option" && optionText === "Second Engineer") ? 1 : 0,
    setValue: async (_sel, v) => { typed.push(v); optionText = v === "Second Engineer" ? v : ""; },
    findByText: async (_sel, { pattern }) => (new RegExp(pattern, "iu")).test(optionText) ? 0 : -1,
    read: async () => "rank-17",
  };
  const it = interpreter(driver, [{ op: "site_lookup", selector: "input[name=rank]", options_selector: ".option", variants: ["2nd Engineer", "Second Engineer"], into: "rank" }]);
  await it.run(it.program.steps);
  assert.deepEqual(typed, ["2nd Engineer", "Second Engineer"]);
  assert.deepEqual(it.vars.rank, { value: "Second Engineer", id: "rank-17" });
});

test("site lookup reports missing selectors instead of silently returning an empty match", async () => {
  const it = interpreter({ count: async () => 0 }, [{ op: "site_lookup", selector: ".missing", options_selector: ".options", variants: ["Captain"] }]);
  await assert.rejects(() => it.run(it.program.steps), /selector not found/);
});

test("recruiting attachment download returns bounded base64 payload for Gloap", async () => {
  const it = interpreter({ url: async () => "https://crewell.net/en/seafarers/", request: async () => ({ ok: true, status: 200, headers: { "content-type": "application/pdf" }, body: new Uint8Array([37, 80, 68, 70]) }) },
    [{ op: "download", url: "https://crewell.net/files/cv.pdf", into_base64: true, into: "cv" }]);
  it.domains = ["crewell.net"];
  await it.run(it.program.steps);
  assert.deepEqual(it.vars.cv, { name: "cv.pdf", mime: "application/pdf", base64: "JVBERg==", size: 4 });
});

test("recruiting attachment download rejects unsupported file types", async () => {
  const it = interpreter({ url: async () => "https://crewell.net/en/seafarers/", request: async () => ({ ok: true, status: 200, headers: {}, body: new Uint8Array([1]) }) },
    [{ op: "download", url: "https://crewell.net/files/cv.exe", into_base64: true, into: "cv" }]);
  it.domains = ["crewell.net"];
  await assert.rejects(() => it.run(it.program.steps), /поддерживаются только PDF, DOC и DOCX/);
});

test("Gloap page import API sends the new payload shape and reads its token from task secrets", async () => {
  let request;
  const it = interpreter({ api: async (value) => { request = value; return { status: 200, headers: {}, body: '{"ok":true}' }; } }, [{
    op: "api", method: "POST", url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page",
    headers: { Authorization: "Bearer {{secret.GLOAP_IMPORT_TOKEN}}", "Content-Type": "application/json" },
    body: '{"vacancy_id":"vacancy-1","source":"crewell","url":"https://crewell.net/cv/1","html":"<main>CV</main>","links":[],"fetched_at":"2026-11-14T10:00:00.000Z","task_ref":"job-1","summary":{"position":"Captain","citizenship":"X","available_from":"2026-12-01","last_contract_date":"2026-05-01"},"skipped":[]}',
    into: "result",
  }]);
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps);
  assert.equal(request.url, "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page");
  assert.equal(request.headers.Authorization, "Bearer test-secret");
  assert.deepEqual(JSON.parse(request.body), {
    vacancy_id: "vacancy-1", source: "crewell", url: "https://crewell.net/cv/1", html: "<main>CV</main>", links: [], fetched_at: "2026-11-14T10:00:00.000Z", task_ref: "job-1",
    summary: { position: "Captain", citizenship: "X", available_from: "2026-12-01", last_contract_date: "2026-05-01" },
    skipped: [],
  });
});

test("Gloap file import API uses the separate bounded file payload", async () => {
  let request;
  const it = interpreter({ api: async (value) => { request = value; return { status: 200, headers: {}, body: '{"queued":true,"id":4}' }; } }, [{
    op: "api", method: "POST", url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file",
    headers: { Authorization: "Bearer {{secret.GLOAP_IMPORT_TOKEN}}", "Content-Type": "application/json" },
    body: '{"vacancy_id":"vacancy-1","source":"crewell","url":"https://crewell.net/cv.pdf","filename":"cv.pdf","mime":"application/pdf","content_base64":"JVBERg=="}',
  }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps);
  assert.equal(request.url, "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file");
  assert.deepEqual(JSON.parse(request.body), { vacancy_id: "vacancy-1", source: "crewell", url: "https://crewell.net/cv.pdf", filename: "cv.pdf", mime: "application/pdf", content_base64: "JVBERg==" });
});

test("Crewell search reports row skips, checkpoints each viewed card, and sends a final status", async () => {
  const reports = [];
  let current = "https://crewell.net/en/seafarers/";
  const driver = {
    goto: async (url) => { current = url; return { status: 200 }; },
    url: async () => current,
    pageState: async () => "ok",
    extractList: async () => [
      { url: "https://crewell.net/en/seafarer/known", rank: "Captain", type: "Tanker", citizenship: "Ukraine", last_contract_date: "2025-01-01" },
      { url: "https://crewell.net/en/seafarer/1", rank: "Captain", type: "Tanker", citizenship: "Ukraine", last_contract_date: "2025-01-01" },
    ],
    count: async () => 0,
    newTab: async () => {}, closeTab: async () => { current = "https://crewell.net/en/seafarers/"; },
    waitFor: async () => {}, scroll: async () => {}, extract: async () => ({ position: "Captain", citizenship: "Ukraine", available_from: "2026-12-01", last_contract_date: "2025-01-01" }),
    capturePageHtml: async () => ({ html: "<main>CV</main>", title: "Crew", url: "https://crewell.net/en/seafarer/1", truncated: false }),
    api: async (request) => { reports.push({ url: request.url, body: JSON.parse(request.body) }); return { status: 200, headers: {}, body: '{"queued":true,"id":1}' }; },
  };
  const it = interpreter(driver, [{ op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "a", rank_selector: "input[name=rank]", rank_options_selector: ".option", rank_variants: "[\"Captain\"]", rank_row_selector: ".rank", type_selector: ".type", citizenship_selector: ".citizenship", row_contract_date_selector: ".date", full_profile_selector: ".profile", hidden_contact_selector: ".hidden", stars_selector: ".stars", position_selector: ".position", available_from_selector: ".available", last_contract_date_selector: ".contract", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", vacancy_id: "vacancy-1", task_ref: "job-1", task_criteria: "{\"rank\":[\"Captain\"],\"type\":[\"Tanker\"],\"citizenship\":[\"Ukraine\"]}", known_profiles: "[{\"url\":\"https://crewell.net/en/seafarer/known\",\"last_contract_date\":\"2025-01-01\"}]", excluded_urls: "[]", last_contract_cutoff_date: "2023-11-14", resume_limit: 1, continuation_point: "{}" }]);
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  it.job.task_id = 9; it.job.run_id = 11;
  await it.run(it.program.steps);
  assert.ok(reports.length >= 1, JSON.stringify({ reports, rows: it.rows, result: it.vars.crewell_result }));
  assert.equal(reports[0].url.endsWith("/import/page"), true);
  assert.deepEqual(reports[0].body.skipped, [{ url: "https://crewell.net/en/seafarer/known", skip_reason: "known_on_gloap" }]);
  assert.equal(reports[0].body.vacancy_id, "vacancy-1");
  assert.equal(reports[0].body.source, "crewell");
  assert.equal(Buffer.from(reports[0].body.html_b64, "base64").toString("utf8"), "<main>CV</main>");
  assert.equal(reports[0].body.html, undefined, "page HTML is sent base64 only (Gloap WAF)");
  assert.equal(reports[0].body.task_ref, "job-1");
  assert.deepEqual(it.kept.crewell_continuation, { last_url: "https://crewell.net/en/seafarer/1", viewed_count: 1, next_url: "https://crewell.net/en/seafarers/", resume_limit: 1, page_url: "https://crewell.net/en/seafarers/" });
  const webhook = reports.at(-1).body;
  assert.equal(reports.at(-1).url.endsWith("/run-finished"), true);
  assert.deepEqual({ task_id: webhook.task_id, task_ref: webhook.task_ref, run_id: webhook.run_id, status: webhook.status }, { task_id: 9, task_ref: "job-1", run_id: 11, status: "ok" });
  assert.deepEqual(webhook.counters, { viewed: 1, imported: 1, skipped: 1, files: 0 });
  assert.equal(webhook.detail.page_kind, "results");
  assert.equal(webhook.detail.rows_matched_page_1, 2);
  assert.deepEqual(webhook.detail.skipped_reasons, { known_on_gloap: 1 });
  assert.ok(webhook.finished_at);
});

test("Crewell skips a transient unavailable, persistently missing, and oversized profile, then imports the next and finishes", async () => {
  const reports = [], profileNavigations = new Map(), htmlCaptures = new Map();
  const listingUrl = "https://crewell.net/en/seafarers/";
  let current = listingUrl;
  const urls = [
    "https://crewell.net/en/seafarer/unavailable",
    "https://crewell.net/en/seafarer/html-missing",
    "https://crewell.net/en/seafarer/oversized",
    "https://crewell.net/en/seafarer/imported-next",
  ];
  const driver = {
    goto: async (url) => {
      if (urls.includes(url)) {
        const attempts = (profileNavigations.get(url) || 0) + 1;
        profileNavigations.set(url, attempts);
        if (url === urls[0] && attempts === 1) throw new Error("Timeout 45000ms exceeded");
      }
      current = url;
      return { status: 200 };
    },
    url: async () => current,
    pageState: async () => current === urls[0] ? "unavailable" : "ok",
    extractList: async ({ item } = {}) => item === ".row" ? urls.map((url) => ({ url, rank: "Captain", type: "Tanker", citizenship: "Ukraine" })) : [],
    count: async () => 0,
    newTab: async () => {}, closeTab: async () => { current = listingUrl; },
    waitFor: async () => {}, scroll: async () => {}, extract: async () => ({ position: "Captain", citizenship: "Ukraine" }),
    capturePageHtml: async () => {
      htmlCaptures.set(current, (htmlCaptures.get(current) || 0) + 1);
      if (current === urls[1]) return null;
      if (current === urls[2]) return { html: "", links: [], url: current, truncated: true };
      return { html: "<main>Next sailor</main>", links: [], url: current, truncated: false };
    },
    api: async (request) => {
      const body = JSON.parse(request.body);
      reports.push({ url: request.url, body });
      return { status: 200, headers: {}, body: '{"ok":true,"queued":true}' };
    },
  };
  const it = interpreter(driver, [{
    op: "crewell_search", search_url: listingUrl, row_selector: ".row", card_link_selector: "a", full_profile_selector: ".profile",
    position_selector: ".position", citizenship_selector: ".citizenship", available_from_selector: ".available", last_contract_date_selector: ".contract",
    gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page",
    gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file",
    gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished",
    vacancy_id: "vacancy-1", task_ref: "job-1", resume_limit: 4,
  }]);
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  it.job.task_id = 446; it.job.run_id = 5055;

  await it.run(it.program.steps);

  const pageImport = reports.find((report) => report.url.endsWith("/import/page"));
  const webhook = reports.find((report) => report.url.endsWith("/run-finished"));
  assert.equal(profileNavigations.get(urls[0]), 2, "the transient navigation failure gets exactly one retry");
  assert.equal(profileNavigations.get(urls[1]), 2, "unavailable profile HTML gets exactly one page retry");
  assert.equal(htmlCaptures.get(urls[1]), 2, "persistent missing HTML is skipped after two capture attempts");
  assert.equal(profileNavigations.get(urls[2]), 1, "oversized HTML is skipped without a redundant retry");
  assert.equal(Buffer.from(pageImport.body.html_b64, "base64").toString("utf8"), "<main>Next sailor</main>");
  assert.equal(pageImport.body.url, urls[3], "the following profile is the one imported");
  assert.deepEqual(pageImport.body.skipped, [
    { url: urls[0], skip_reason: "profile_html_unavailable_after_retry" },
    { url: urls[1], skip_reason: "profile_html_unavailable_after_retry" },
    { url: urls[2], skip_reason: "profile_html_over_3_mib" },
  ]);
  assert.equal(webhook.body.status, "ok");
  assert.equal(webhook.body.counters.viewed, 4);
  assert.equal(webhook.body.counters.imported, 1);
  assert.equal(webhook.body.counters.skipped, 3);
  assert.equal(it.kept.crewell_continuation.viewed_count, 4);
  assert.equal(it.kept.crewell_continuation.last_url, urls[3]);
  assert.ok(reports.every((report) => report.body.status !== "running"));
});

test("Crewell dictionary mode opens only the filtered results URL and fails on an unexplained empty result page", async () => {
  const navigations = [], requests = [];
  let current = "";
  const driver = {
    goto: async (url) => { navigations.push(url); current = url; return { status: 200 }; },
    url: async () => current, pageState: async () => "ok",
    read: async (_selector, { attr } = {}) => attr === "data-search-url" ? "/en/seafarers/?action=search" : "",
    pageFetchJson: async (url) => url.includes("seaman_position") ? [{ item_id: 23, title: "2nd Engineer" }] : [{ item_id: 13, title: "General Cargo" }],
    extractList: async () => [],
    api: async (request) => { requests.push(JSON.parse(request.body)); return { status: 200, headers: {}, body: "{}" }; },
  };
  const it = interpreter(driver, [{ op: "crewell_search", dictionary_search: true, search_url: "https://crewell.net/en/seafarers/", row_selector: ".seaman-item", card_link_selector: "h3 a[href]", full_profile_selector: "main", task_criteria: '{"rank":["2nd Engineer"],"type":["General Cargo"]}', gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", vacancy_id: "vacancy-1", task_ref: "job-1" }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await assert.rejects(it.run(it.program.steps), /Crewell: на странице результатов не найдено строк/);
  assert.equal(navigations[0], "https://crewell.net/en/seafarers/");
  const resultUrl = new URL(navigations[1]);
  assert.equal(resultUrl.searchParams.get("pos[]"), "23");
  assert.equal(resultUrl.searchParams.get("vt[]"), "13");
  assert.ok(requests.length, JSON.stringify({ logs: it.rows, result: it.vars.crewell_result, error: it.vars.error }));
  assert.equal(requests.at(-1).status, "error");
  assert.match(requests.at(-1).error, /не найдено строк.*\.seaman-item.*https:\/\/crewell\.net/);
  assert.equal(requests.at(-1).detail.page_kind, "unknown");
});

test("Crewell dictionary mode reads later filtered result pages and records page counters", async () => {
  const navigations = [], reports = [];
  let current = "";
  const driver = {
    goto: async (url) => { current = url; navigations.push(url); return { status: 200 }; },
    url: async () => current, pageState: async () => "ok", pageText: async () => "Seafarer search results",
    read: async (_selector, { attr } = {}) => attr === "data-search-url" ? "/en/seafarers/?action=search" : "",
    pageFetchJson: async (url) => url.includes("seaman_position") ? [{ item_id: 23, title: "2nd Engineer" }] : [{ item_id: 13, title: "General Cargo" }],
    count: async (selector) => selector === "h3 a[href]" ? 1 : 0,
    extractList: async ({ item }) => {
      if (item === ".row") return [{ url: `https://crewell.net/en/seafarers/${current.includes("page=2") ? "2" : "1"}`, text: "candidate" }];
      if (item === "a.page-link[href]") return current.includes("page=2") ? [] : [{ href: "/en/seafarers/?action=search&page=2" }];
      return [];
    },
    api: async (request) => { reports.push(JSON.parse(request.body)); return { status: 200, headers: {}, body: '{"ok":true}' }; },
  };
  const it = interpreter(driver, [{ op: "crewell_search", dictionary_search: true, search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "h3 a[href]",
    full_profile_selector: "main", task_criteria: '{"rank":["2nd Engineer"],"type":["General Cargo"]}', excluded_urls: '["https://crewell.net/en/seafarers/1","https://crewell.net/en/seafarers/2"]',
    gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page",
    gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", vacancy_id: "vacancy-1", task_ref: "job-1" }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps);
  const final = reports.at(-1);
  assert.equal(navigations.length, 3, "start page, filtered page one, then filtered page two");
  assert.equal(new URL(navigations[2]).searchParams.get("page"), "2");
  assert.equal(final.status, "ok");
  assert.equal(final.detail.pages_read, 2);
  assert.equal(final.detail.rows_matched_page_1, 1);
  assert.equal(final.detail.chosen_rank.dictionary_id, 23);
  assert.equal(final.detail.chosen_type.dictionary_id, 13);
  assert.deepEqual(final.detail.skipped_reasons, { excluded_url: 2 });
});

test("Crewell explicit empty-results fixture remains a valid empty search", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const text = await readFile(fileURLToPath(new URL("./fixtures/crewell-empty.html", import.meta.url)), "utf8");
  const reports = [];
  const driver = { goto: async () => ({ status: 200 }), url: async () => "https://crewell.net/en/seafarers/?action=search", pageState: async () => "empty", pageText: async () => text,
    extractList: async () => [], api: async (request) => { reports.push(JSON.parse(request.body)); return { status: 200, headers: {}, body: "{}" }; } };
  const it = interpreter(driver, [{ op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "a",
    gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", task_criteria: "{}" }]);
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps);
  assert.equal(reports.at(-1).status, "ok");
  assert.equal(reports.at(-1).detail.page_kind, "empty_filter");
  assert.equal(reports.at(-1).detail.rows_matched_page_1, 0);
});

test("Crewell login fixture reports auth_required", async () => {
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const text = await readFile(fileURLToPath(new URL("./fixtures/crewell-login.html", import.meta.url)), "utf8");
  const reports = [];
  const driver = { goto: async () => ({ status: 200 }), url: async () => "https://crewell.net/en/login", pageState: async () => "login", pageText: async () => text,
    api: async (request) => { reports.push(JSON.parse(request.body)); return { status: 200, headers: {}, body: "{}" }; } };
  const it = interpreter(driver, [{ op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "a",
    gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", task_criteria: "{}" }]);
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await assert.rejects(it.run(it.program.steps), (error) => error.code === "AUTH_REQUIRED");
  assert.equal(reports.at(-1).status, "auth_required");
  assert.equal(reports.at(-1).detail.page_kind, "login");
});

test("Crewell dictionary mode stops with closest titles instead of searching unfiltered", async () => {
  const navigations = [];
  let finalStatus;
  const driver = {
    goto: async (url) => { navigations.push(url); return { status: 200 }; }, pageState: async () => "ok",
    read: async () => "/en/seafarers/?action=search",
    pageFetchJson: async (url) => url.includes("seaman_position") ? [{ item_id: 23, title: "2nd Engineer" }] : [{ item_id: 13, title: "General Cargo" }],
    api: async (request) => { finalStatus = JSON.parse(request.body); return { status: 200, headers: {}, body: "{}" }; },
  };
  const it = interpreter(driver, [{ op: "crewell_search", dictionary_search: true, search_url: "https://crewell.net/en/seafarers/", row_selector: ".seaman-item", card_link_selector: "h3 a[href]", full_profile_selector: "main", task_criteria: '{"rank":["Master"],"type":["General Cargo"]}', gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", vacancy_id: "vacancy-1", task_ref: "job-1" }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await assert.rejects(it.run(it.program.steps), /Crewell position «Master» was not found/);
  assert.deepEqual(navigations, ["https://crewell.net/en/seafarers/"]);
  assert.equal(finalStatus.status, "error");
  assert.match(finalStatus.error, /Master.*2nd Engineer/);
});

test("Crewell sends retry/login/captcha statuses through the run webhook", async () => {
  for (const { pageState, navigationStatus, navigationError, expected } of [
    { pageState: "login", expected: "auth_required" },
    { pageState: "challenge", expected: "captcha" },
    { pageState: "unavailable", expected: "retry" },
    { pageState: "ok", navigationStatus: 403, expected: "blocked" },
    { pageState: "ok", navigationError: new Error("unexpected navigation failure"), expected: "error" },
  ]) {
    let final;
    const driver = { goto: async () => { if (navigationError) throw navigationError; return { status: navigationStatus || 200 }; }, pageState: async () => pageState, api: async (request) => { final = JSON.parse(request.body); return { status: 200, headers: {}, body: '{"queued":true}' }; } };
    const it = interpreter(driver, [{ op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "a", rank_selector: "input[name=rank]", rank_options_selector: ".option", full_profile_selector: ".profile", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", vacancy_id: "vacancy-1", task_ref: "job-1" }]);
    it.domains = ["crewell.net", "gloap.net"];
    it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
    await assert.rejects(() => it.run(it.program.steps), (error) => error?.code === (expected === "auth_required" ? "AUTH_REQUIRED" : "STEP_FAILED") && (expected === "auth_required" || error.step?.op === "crewell_search"));
    assert.equal(final.status, expected);
  }
});

test("expanded Crewell step with a missing search_url reaches WebExtension goto as empty, reports to Gloap, then fails", async () => {
  const reports = [], navigations = [];
  // The core's Crewell normalization used to omit search_url from its expanded claim, despite the `use` params containing it.
  const searchStep = { op: "crewell_search", row_selector: "div.seaman-item", card_link_selector: "h3 a", gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", task_ref: "job-352" };
  const ext = fakeExt(), driver = new WebExtDriver({ ext, human: new Human({ fast: true }) });
  const goto = driver.goto.bind(driver);
  driver.goto = async (url, options) => { navigations.push(url); return goto(url, options); };
  const it = interpreter(driver, [searchStep]);
  it.job.task_id = 352; it.job.run_id = 999;
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  it.apiRequest = async (request) => {
    reports.push(JSON.parse(request.body));
    it.vars[request.into] = { status: 200, headers: {}, body: '{"ok":true}' };
  };

  await assert.rejects(() => it.run(it.program.steps), (error) => error?.code === "STEP_FAILED" && error.step?.op === "crewell_search");
  assert.deepEqual(navigations, [""], "the claimed step omitted its absolute search_url");
  assert.equal(reports.at(-1).status, "error", "the failure reaches the Gloap webhook first");
  assert.match(reports.at(-1).error, /адрес страницы/);
  assert.equal(it.currentStep.op, "crewell_search");
  assert.equal(ext.tabsMap.size, 0, JSON.stringify({ navigations, tabs: [...ext.tabsMap.entries()] }));
});

test("Crewell with an empty row selector fails with «пустой селектор» before any page and reports it to Gloap", async () => {
  const reports = [], navigations = [];
  const searchStep = { op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: "", card_link_selector: "h3 a", gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", task_ref: "job-372" };
  const ext = fakeExt(), driver = new WebExtDriver({ ext, human: new Human({ fast: true }) });
  const goto = driver.goto.bind(driver);
  driver.goto = async (url, options) => { navigations.push(url); return goto(url, options); };
  const it = interpreter(driver, [searchStep]);
  it.job.task_id = 372; it.job.run_id = 1000;
  it.domains = ["crewell.net", "gloap.net"];
  it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  it.apiRequest = async (request) => { reports.push(JSON.parse(request.body)); it.vars[request.into] = { status: 200, headers: {}, body: '{"ok":true}' }; };
  await assert.rejects(() => it.run(it.program.steps), (error) => error?.code === "STEP_FAILED");
  assert.deepEqual(navigations, [], "no page is opened with an incomplete step");
  assert.match(reports.at(-1).error, /пустой селектор row_selector/);
});

test("Crewell marks 413 pages too_large and retries 429 using Retry-After", async () => {
  const posted = [];
  let pageAttempts = 0, current = "https://crewell.net/en/seafarers/";
  const driver = {
    goto: async (url) => { current = url; return { status: 200 }; }, url: async () => current, pageState: async () => "ok",
    extractList: async () => [{ url: "https://crewell.net/en/seafarer/large", rank: "Captain", type: "Tanker", citizenship: "Ukraine" }],
    count: async () => 0, newTab: async () => {}, closeTab: async () => { current = "https://crewell.net/en/seafarers/"; },
    waitFor: async () => {}, scroll: async () => {}, extract: async () => ({}),
    capturePageHtml: async () => ({ html: "x".repeat(20), links: [{ href: "https://crewell.net/en/seafarer/large", text: "Profile" }], url: "https://crewell.net/en/seafarer/large", truncated: false }),
    api: async (request) => {
      const body = JSON.parse(request.body); posted.push({ url: request.url, body });
      if (request.url.endsWith("/import/page") && pageAttempts++ === 0) return { status: 429, headers: { "retry-after": "0" }, body: "{}" };
      if (request.url.endsWith("/import/page") && body.html_b64) return { status: 413, headers: {}, body: "{}" };
      return { status: 200, headers: {}, body: '{"queued":true,"duplicate":true}' };
    },
  };
  const it = interpreter(driver, [{ op: "crewell_search", search_url: "https://crewell.net/en/seafarers/", row_selector: ".row", card_link_selector: "a", rank_selector: "", rank_options_selector: "", full_profile_selector: ".profile", position_selector: ".position", citizenship_selector: ".citizenship", available_from_selector: ".available", last_contract_date_selector: ".contract", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", vacancy_id: "vacancy-1", task_ref: "job-1", resume_limit: 1 }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps);
  const pagePosts = posted.filter((item) => item.url.endsWith("/import/page"));
  assert.equal(pageAttempts, 3);
  assert.equal(Buffer.from(pagePosts[0].body.html_b64, "base64").toString("utf8").length, 20);
  assert.equal(Buffer.from(pagePosts[1].body.html_b64, "base64").toString("utf8").length, 20);
  assert.equal(pagePosts[2].body.html_b64, "");
  assert.equal(pagePosts[2].body.url, "https://crewell.net/en/seafarers/");
  assert.ok(pagePosts[2].body.skipped.some((row) => row.skip_reason === "too_large"));
});

test("Crewell dictionary mode ignores a continuation that points at the bare search page (20.11.2026, Gloap «Oiler»)", async () => {
  const navigations = [];
  let current = "";
  const driver = {
    goto: async (url) => { navigations.push(url); current = url; return { status: 200 }; },
    url: async () => current, pageState: async () => "ok",
    read: async (_selector, { attr } = {}) => attr === "data-search-url" ? "/en/seafarers/?action=search" : "",
    pageFetchJson: async (url) => url.includes("seaman_position") ? [{ title: "Engine (86564)", item_id: 2, children: [{ item_id: 33, title: "Motorman/Oiler (11522)" }] }] : [{ item_id: 9, title: "Reefer" }],
    extractList: async () => [],
    api: async () => ({ status: 200, headers: {}, body: "{}" }),
  };
  const it = interpreter(driver, [{ op: "crewell_search", dictionary_search: true, search_url: "https://crewell.net/en/seafarers/", row_selector: ".seaman-item", card_link_selector: "h3 a[href]", full_profile_selector: "main", task_criteria: '{"rank":["Oiler"],"type":["Reefer"]}', continuation_point: '{"next_url":"https://crewell.net/en/seafarers/","viewed_count":0}', gloap_run_webhook_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/run-finished", gloap_import_page_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/page", gloap_import_file_url: "https://gloap.net/wp-json/pdx-ai-recruiter/v1/external-search/import/file", vacancy_id: "vacancy-1", task_ref: "job-1" }]);
  it.domains = ["crewell.net", "gloap.net"]; it.secrets = { GLOAP_IMPORT_TOKEN: "test-secret" };
  await it.run(it.program.steps).catch(() => {});
  const filtered = navigations.map((u) => new URL(u)).find((u) => u.searchParams.get("action") === "search");
  assert.ok(filtered, JSON.stringify(navigations));
  assert.equal(filtered.searchParams.get("pos[]"), "33", "Oiler is resolved through the dictionary as Motorman/Oiler");
  assert.equal(filtered.searchParams.get("vt[]"), "9");
});
