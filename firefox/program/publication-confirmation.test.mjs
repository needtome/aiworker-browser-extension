import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { matchingPublication, publicationTextPrefix, toastPostUrl, xStatusTimeMs } from "./publication-confirmation.mjs";

test("publication confirmation matches a text prefix when X shortens the link to t.co", () => {
  const posts = [{ text: "Seafarer vacancy ETO on a LPG vessel\nApply today https://t.co/abc123 #Jobs", url: "https://x.com/GloapNet/status/123", created_at: "2026-11-19T12:00:01Z" }];
  assert.equal(publicationTextPrefix(" Seafarer   vacancy ETO on a LPG vessel https://example.test/job #Vacancy "), "seafarer vacancy eto on a lpg vessel");
  assert.equal(matchingPublication(posts, "Seafarer vacancy ETO on a LPG vessel https://example.test/job", { attemptedAt: "2026-11-19T11:59:00Z" })?.url, posts[0].url);
});

test("publication confirmation rejects a different newest post", () => {
  assert.equal(matchingPublication([{ text: "Another vacancy", url: "https://x.com/a/status/2" }], "Seafarer vacancy ETO"), null);
});

test("strict X confirmation rejects shared prefixes, skips pinned posts, and accepts exact text among the newest posts", () => {
  const attemptedAt = "2026-11-19T12:00:00.000Z";
  const options = { attemptedAt, mode: "exact_or_url", pinnedField: "pinned" };
  const expected = "ETO vacancy 432114 https://jobs.example/432114";
  assert.equal(matchingPublication([{ text: "ETO vacancy 432115 https://jobs.example/432115", url: "https://x.com/a/status/3", created_at: "2026-11-19T12:00:02Z" }], expected, options), null);
  assert.equal(matchingPublication([
    { text: expected, pinned: "Pinned", url: "https://x.com/a/status/pinned", created_at: "2026-11-19T12:00:02Z" },
    { text: "ETO vacancy 432114 https://jobs.example/432114", pinned: "", url: "https://x.com/a/status/new", created_at: "2026-11-19T12:00:03Z" },
  ], expected, options)?.url, "https://x.com/a/status/new");
  assert.equal(matchingPublication([{ text: "Link card text", vacancy_url: "https://jobs.example/432114", url: "https://x.com/a/status/link", created_at: "2026-11-19T12:00:03Z" }],
    expected, { ...options, linkField: "vacancy_url" })?.url, "https://x.com/a/status/link");
});

test("required text match rejects a matching URL with different publication text", () => {
  const attemptedAt = "2026-11-19T12:00:00.000Z";
  const options = { attemptedAt, mode: "exact_or_url", linkField: "vacancy_url", requireTextMatch: true };
  const expected = "ETO vacancy 432114 https://jobs.example/432114";
  const permalink = "https://x.com/a/status/new";
  assert.equal(matchingPublication([{ text: "Different vacancy wording", vacancy_url: "https://jobs.example/432114", url: permalink,
    created_at: "2026-11-19T12:00:02Z" }], expected, options), null);
  assert.equal(matchingPublication([{ text: "ETO   vacancy 432114 https://jobs.example/432114", vacancy_url: "https://jobs.example/432114", url: permalink,
    created_at: "2026-11-19T12:00:02Z" }], expected, options)?.url, permalink);
});

test("exact source URL alone confirms a truncated X card through its expanded vacancy link", () => {
  const source = "https://gloap.net/en/vacancy/item/433000/";
  const post = { text: "Seafarer vacancy 2nd Engineer on a Bulk Carrier…", vacancy_url: source,
    url: "https://x.com/GloapNet/status/433000", created_at: "2026-11-23T17:34:00Z" };
  assert.equal(matchingPublication([post], source, { attemptedAt: "2026-11-23T17:33:57Z", mode: "exact_or_url", linkField: "vacancy_url" })?.url, post.url);
  assert.equal(matchingPublication([{ ...post, vacancy_url: "https://gloap.net/en/vacancy/item/432999/" }], source,
    { attemptedAt: "2026-11-23T17:33:57Z", mode: "exact_or_url", linkField: "vacancy_url" }), null);
});

test("an exact expanded X link still confirms when the card text is hidden", () => {
  const source = "https://gloap.net/en/vacancy/item/433119/";
  const post = { text: "", vacancy_url: source, url: "https://x.com/GloapNet/status/433119", created_at: "2026-11-24T08:35:30Z" };
  const options = { attemptedAt: "2026-11-24T08:35:29Z", mode: "exact_or_url", linkField: "vacancy_url" };
  assert.equal(matchingPublication([post], source, options)?.url, post.url);
  assert.equal(matchingPublication([post], source, { ...options, requireTextMatch: true }), null);
});

test("publication_match step enforces required normalized text before confirming", async () => {
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://x.com/profile" },
    program: {}, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.expected = "ETO vacancy 432114 https://jobs.example/432114";
  it.vars.publication_attempt_at = "2026-11-19T12:00:00.000Z";
  it.vars.newest_posts = [{ text: "Different vacancy", vacancy_url: "https://jobs.example/432114", url: "https://x.com/a/status/new",
    created_at: "2026-11-19T12:00:02Z" }];

  await assert.rejects(it.run([{ op: "publication_match", posts: "newest_posts", expected: "expected", mode: "exact_or_url", link_field: "vacancy_url", require_text_match: true }]),
    (error) => error.deliveryOutcome === "uncertain");

  assert.notEqual(it.vars.publish_confirmed, true);
  assert.equal(it.vars.published_url, undefined);
});

test("publication confirmation only accepts a post created after this attempt and requires its own HTTPS permalink", () => {
  const attemptedAt = "2026-11-19T12:00:00.000Z";
  assert.equal(matchingPublication([{ text: "Same vacancy text", url: "https://x.com/a/status/old", created_at: "2026-11-19T11:59:59.000Z" }],
    "Same vacancy text", { attemptedAt }) , null);
  assert.equal(matchingPublication([{ text: "Same vacancy text", url: "", created_at: "2026-11-19T12:00:01.000Z" }],
    "Same vacancy text", { attemptedAt }), null);
  assert.equal(matchingPublication([{ text: "Same vacancy text", url: "https://x.com/a/status/new", created_at: "2026-11-19T12:00:01.000Z" }],
    "Same vacancy text", { attemptedAt })?.url, "https://x.com/a/status/new");
});

test("a missing profile readback after submission records uncertain and never sent", async () => {
  let submitClicks = 0;
  const program = { procedures: { respond: [
    { op: "click", selector: "button", submit: true },
    { op: "publication_match", posts: "newest_posts", expected: "item.post_text" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "Post", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => { submitClicks++; }, waitForLoad: async () => {}, url: async () => "https://x.com/compose/post" },
    program, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.newest_posts = [{ text: "A different post", url: "https://x.com/GloapNet/status/88" }];
  await it.sendApproved([{ key: "vacancy-1", data: { post_text: "Seafarer vacancy ETO on a LPG vessel" } }]);
  assert.equal(it.sent.length, 1);
  assert.equal(it.sent[0].outcome, "uncertain");
  assert.equal(submitClicks, 1, "readback failure settles the item after its single submit");
  assert.match(it.sent[0].error, /не подтверждён|может отображаться с задержкой/);
});

test("a matching recent profile post confirms the submitted item", async () => {
  const program = { procedures: { respond: [
    { op: "click", selector: "button", submit: true },
    { op: "publication_match", posts: "newest_posts", expected: "item.post_text", mode: "exact_or_url", pinned_field: "pinned" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "Post", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://x.com/compose/post" },
    program, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.newest_posts = [{ text: "ETO vacancy 432114", pinned: "", url: "https://x.com/GloapNet/status/432114", created_at: new Date(Date.now() + 1000).toISOString() }];
  await it.sendApproved([{ key: "vacancy-432114", data: { post_text: "ETO vacancy 432114" } }]);
  assert.equal(it.sent[0].outcome, "sent");
  assert.equal(it.sent[0].detail.published_url, "https://x.com/GloapNet/status/432114");
});

test("a template parameter bound at runtime is readable by publication_match through tpl.post_text", async () => {
  const it = new Interpreter({ driver: { url: async () => "https://x.com/GloapNet" },
    job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.item = { payload: { data: { post_text: "Seafarer vacancy 4th Engineer on a VLCC: 12 670 $ per month." } } };
  it.vars.publication_attempt_at = new Date(Date.now() - 1000).toISOString();
  it.vars.newest_posts = [{ text: "Seafarer vacancy 4th Engineer on a VLCC: 12 670 $ per month.",
    url: "https://x.com/GloapNet/status/1171", created_at: new Date(Date.now() + 1000).toISOString() }];

  await it.run([
    { op: "set", var: "tpl.post_text", value: "{{item.payload.data.post_text}}" },
    { op: "publication_match", posts: "newest_posts", expected: "tpl.post_text" },
  ]);

  assert.equal(it.vars.tpl.post_text, it.vars.newest_posts[0].text);
  assert.equal(it.vars.publish_confirmed, true);
  assert.equal(it.vars.published_url, "https://x.com/GloapNet/status/1171");
});

test("an X error toast is retained as the reason when profile confirmation fails", async () => {
  const program = { procedures: { respond: [
    { op: "click", selector: "button", submit: true },
    { op: "publication_diagnostics", platform: "x", into: "publish_evidence", composer_selector: "[data-testid=tweetTextarea_0]" },
    { op: "publication_match", posts: "newest_posts", expected: "item.post_text", diagnostics: "publish_evidence", mode: "exact_or_url" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "Post", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://x.com/compose/post",
    page: { evaluate: async () => ({ platform: "x", notices: ["You are over the daily limit"], composer: {} }) } },
    program, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.newest_posts = [];
  await it.sendApproved([{ key: "vacancy-limit", data: { post_text: "ETO vacancy 432114" } }]);
  assert.equal(it.sent[0].outcome, "uncertain");
  assert.match(it.sent[0].error, /You are over the daily limit/);
  assert.deepEqual(it.sent[0].detail.publication_evidence.notices, ["You are over the daily limit"]);
});

test("an older identical profile post cannot confirm a failed repeat attempt", async () => {
  const program = { procedures: { respond: [
    { op: "click", selector: "button", submit: true },
    { op: "publication_match", posts: "newest_posts", expected: "item.post_text" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "Post", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://x.com/compose/post" },
    program, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.newest_posts = [{ text: "Same vacancy text", url: "https://x.com/GloapNet/status/old", created_at: new Date(Date.now() - 10000).toISOString() }];
  await it.sendApproved([{ key: "vacancy-repeat", data: { post_text: "Same vacancy text" } }]);
  assert.equal(it.sent[0].outcome, "uncertain");
  assert.notEqual(it.sent[0].published_url, "https://x.com/GloapNet/status/old");
});

test("duplicate-content notices become a specific rejection with evidence in the item and run log", async () => {
  const logs = [];
  const program = { procedures: { respond: [
    { op: "click", selector: "button", submit: true },
    { op: "publication_diagnostics", platform: "x", into: "publish_evidence", composer_selector: "[data-testid=tweetTextarea_0]" },
    { op: "publication_fail", reason: "generic", evidence: "publish_evidence" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "Post", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://x.com/compose/post",
    page: { evaluate: async () => ({ platform: "x", notices: ["Whoops! You already said that"], composer: { visible: true, dialog_open: true, has_text: true, text_preview: "Draft" } }) },
    screenshot: async () => new Uint8Array([1, 2, 3]) },
    program, job: { params: {}, domains: ["x.com"], limits: { actions: 20 } }, api: { file: async () => ({ url: "https://files.example/run/evidence.png" }) },
    log: (row) => logs.push(row), human: new Pacing({ fast: true }) });
  await it.sendApproved([{ key: "vacancy-duplicate", data: { post_text: "Same vacancy text" } }]);
  assert.equal(it.sent[0].outcome, "not_sent");
  assert.match(it.sent[0].error, /Whoops! You already said that/);
  assert.ok(it.sent[0].detail?.publication_evidence, JSON.stringify(it.sent[0]));
  assert.equal(it.sent[0].detail.publication_evidence.screenshot_reference, "https://files.example/run/evidence.png");
  assert.ok(logs.some((row) => JSON.stringify(row).includes("Whoops! You already said that")));
});

test("publication failure evidence is cleared before the next approved item", async () => {
  const program = { procedures: { respond: [
    { op: "publication_fail", reason: "generic", evidence: "item.evidence" },
  ] } };
  const it = new Interpreter({ driver: { waitFor: async () => {}, read: async () => "", isFormControl: async () => false,
    submitsForm: async () => false, click: async () => {}, waitForLoad: async () => {}, url: async () => "https://example.com/" },
    program, job: { params: {}, domains: ["example.com"], limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  await it.sendApproved([
    { key: "first", data: { evidence: { notices: ["first item only"], screenshot_reference: "https://files.example/first.png" } } },
    { key: "second", data: {} },
  ]);
  assert.ok(it.sent[0].detail.publication_evidence);
  assert.equal(Object.hasOwn(it.sent[1].detail, "publication_evidence"), false);
  assert.doesNotMatch(JSON.stringify(it.sent[1]), /first item only|first\.png/);
});

const snowflake = (ms) => `${(BigInt(ms) - 1288834974657n) << 22n}`;
const SUBMIT = Date.parse("2026-11-25T12:00:00Z");

test("toast link: a fresh X status confirms, with the platform's success toast beside it", () => {
  const id = snowflake(SUBMIT + 3000);
  assert.equal(xStatusTimeMs(id), SUBMIT + 3000);
  assert.equal(toastPostUrl({ links: [`https://x.com/GloapNet/status/${id}`], notices: ["Your post was sent. View"], submitAtMs: SUBMIT, nowMs: SUBMIT + 5000 }), `https://x.com/GloapNet/status/${id}`);
  assert.equal(toastPostUrl({ links: [`https://twitter.com/GloapNet/status/${id}/`], notices: [], submitAtMs: SUBMIT, nowMs: SUBMIT + 5000 }), `https://x.com/GloapNet/status/${id}`);
});

test("toast link: an error or any other notice, a foreign host, a non-numeric id or an older post confirm nothing", () => {
  const fresh = snowflake(SUBMIT + 3000), old = snowflake(SUBMIT - 3600000);
  const base = { submitAtMs: SUBMIT, nowMs: SUBMIT + 5000 };
  assert.equal(toastPostUrl({ ...base, links: [`https://x.com/a/status/${fresh}`], notices: ["Your post was sent. View", "Something went wrong"] }), "");
  assert.equal(toastPostUrl({ ...base, links: [`https://x.com/a/status/${fresh}`], notices: ["Bella liked your post"] }), "");
  assert.equal(toastPostUrl({ ...base, links: [`https://evil.example/a/status/${fresh}`], notices: [] }), "");
  assert.equal(toastPostUrl({ ...base, links: ["https://x.com/a/status/abc"], notices: [] }), "");
  assert.equal(toastPostUrl({ ...base, links: ["https://x.com/a/status/123"], notices: [] }), "");
  assert.equal(toastPostUrl({ ...base, links: [`https://x.com/a/status/${old}`], notices: [] }), "", "an older post's link in a toast");
  assert.equal(toastPostUrl({ links: [`https://x.com/a/status/${fresh}`], notices: [], submitAtMs: 0, nowMs: SUBMIT }), "", "no submit time, no proof");
});

test("toast link: a clock difference within the tolerance is accepted, beyond it is not", () => {
  const nearlyBefore = snowflake(SUBMIT - 60000), farBefore = snowflake(SUBMIT - 300000);
  assert.ok(toastPostUrl({ links: [`https://x.com/a/status/${nearlyBefore}`], notices: [], submitAtMs: SUBMIT, nowMs: SUBMIT + 1000 }));
  assert.equal(toastPostUrl({ links: [`https://x.com/a/status/${farBefore}`], notices: [], submitAtMs: SUBMIT, nowMs: SUBMIT + 1000 }), "");
});

const diagnosticsInterpreter = (evaluate) => new Interpreter({ driver: { url: async () => "https://x.com/GloapNet", page: { evaluate }, screenshot: async () => null },
  program: { steps: [] }, job: { params: {}, domains: ["x.com"], limits: { actions: 5 } }, api: {}, human: new Pacing({ fast: true }) });
const evidenceWith = (extra = {}) => ({ platform: "x", notices: [], composer: { visible: false, dialog_open: false, has_text: false, text_preview: "" }, ...extra });
const step = { op: "publication_diagnostics", platform: "x", into: "publish_evidence", confirm_from_toast: true, toast_wait_ms: 0 };

test("publication_diagnostics confirms from a fresh toast link only when asked to", async () => {
  const fresh = `https://x.com/GloapNet/status/${snowflake(Date.now() + 1000)}`;
  const on = diagnosticsInterpreter(async () => evidenceWith({ notices: ["Your post was sent. View"], toast_links: [fresh] }));
  on.lastSubmitAt = Date.now();
  await on.step(step);
  assert.equal(on.vars.publish_confirmed, true);
  assert.equal(on.vars.published_url, fresh);
  const off = diagnosticsInterpreter(async () => evidenceWith({ toast_links: [fresh] }));
  off.lastSubmitAt = Date.now();
  await off.step({ ...step, confirm_from_toast: undefined });
  assert.notEqual(off.vars.publish_confirmed, true);
});

test("a confirmation left by the previous item is not this submit's: the second, silent item is not confirmed", async () => {
  const fresh = `https://x.com/GloapNet/status/${snowflake(Date.now() + 1000)}`;
  let answer = evidenceWith({ notices: ["Your post was sent. View"], toast_links: [fresh] });
  const it = diagnosticsInterpreter(async () => answer);
  it.lastSubmitAt = Date.now();
  await it.step(step);
  assert.equal(it.vars.publish_confirmed, true);
  answer = evidenceWith(); // the second submit: the toast is gone or never came
  it.lastSubmitAt = Date.now();
  await it.step(step);
  assert.notEqual(it.vars.publish_confirmed, true);
  assert.equal(it.vars.published_url, "");
  assert.equal(it.publishConfirmed, false);
});

test("an old post's link in a toast, or an error beside it, goes on to the profile read", async () => {
  const old = `https://x.com/GloapNet/status/${snowflake(Date.now() - 3600000)}`;
  const it = diagnosticsInterpreter(async () => evidenceWith({ toast_links: [old] }));
  it.lastSubmitAt = Date.now();
  await it.step(step);
  assert.notEqual(it.vars.publish_confirmed, true);
  const fresh = `https://x.com/GloapNet/status/${snowflake(Date.now() + 1000)}`;
  const failed = diagnosticsInterpreter(async () => evidenceWith({ notices: ["Whoops! You already said that"], toast_links: [fresh] }));
  failed.lastSubmitAt = Date.now();
  await failed.step(step);
  assert.notEqual(failed.vars.publish_confirmed, true);
  assert.deepEqual(failed.vars.publish_evidence.notices, ["Whoops! You already said that"]);
});

test("the toast read waits a bounded time for a late toast, and an already closed toast is harmless", async () => {
  const fresh = `https://x.com/GloapNet/status/${snowflake(Date.now() + 1000)}`;
  let calls = 0;
  const late = diagnosticsInterpreter(async () => (++calls < 3 ? evidenceWith() : evidenceWith({ notices: ["Your post was sent. View"], toast_links: [fresh] })));
  late.lastSubmitAt = Date.now();
  await late.step({ ...step, toast_wait_ms: 4000 });
  assert.equal(late.vars.publish_confirmed, true);
  assert.equal(calls, 3);
  let closedCalls = 0;
  const closed = diagnosticsInterpreter(async () => { closedCalls += 1; return evidenceWith(); });
  closed.lastSubmitAt = Date.now();
  const started = Date.now();
  await closed.step({ ...step, toast_wait_ms: 1200 });
  assert.ok(Date.now() - started < 3000, "the wait is bounded");
  assert.ok(closedCalls >= 2);
  assert.notEqual(closed.vars.publish_confirmed, true);
});
