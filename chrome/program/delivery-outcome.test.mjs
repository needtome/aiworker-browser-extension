// Review 04-program-steps (12.11.2026): an outcome a submitting step learned survives a restart, an ambiguous answer is
// never a definite «not sent», an approved element keeps its verdict through a helper loop, a bid that may have gone out is
// not relabelled «skipped» by page text, and a scraped business website must resolve to public addresses.
import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Outbox, MemoryStore } from "./outbox.mjs";
import { Pacing } from "./pacing.mjs";

const job = { task_id: 8, run_id: 51, attempt: "51.1", params: {}, limits: { actions: 10 } };

function lenientDriver(extra = {}) {
  return new Proxy({ url: async () => "https://api.example.com/", textLength: async () => 2000, ...extra },
    { get: (t, k) => (k in t ? t[k] : k === "then" ? undefined : async () => null) });
}

function siteWriteRun(answer, journal) {
  const program = { steps: [{ op: "site_write", site: 7, ability: "news/update", args: { id: 1 }, into: "w", submit: true, _ai_path: "1" }] };
  return new Interpreter({ driver: lenientDriver(), program, job: { ...job }, journal, human: new Pacing({ fast: true }),
    api: { siteRead: async () => answer } });
}

/** The process falls after the step and before record(): what does the next start report for the element? */
async function outcomeAfterCrash(answer) {
  const store = new MemoryStore(), posted = [];
  const box = new Outbox({ store, post: async (route, body) => { posted.push(body); } });
  const it = siteWriteRun(answer, box.forRun(job));
  await it.run(it.program.steps).catch(() => {});
  // no settle(): the runtime stopped here
  const restarted = new Outbox({ store, post: async (route, body) => { posted.push(body); } });
  await restarted.recover();
  return posted.map((b) => b.outcome);
}

test("a refused, pending or ambiguous site_write is not reported «sent» after a restart before its record", async () => {
  assert.deepEqual(await outcomeAfterCrash({ ok: false, code: "invalid_arguments", delivery: "not_sent", permit_key: "site_write:51:1:a" }), ["not_sent"]);
  assert.deepEqual(await outcomeAfterCrash({ ok: false, status: "pending_confirmation", pending: true, delivery: "uncertain", permit_key: "site_write:51:1:b" }), ["unknown"]);
  assert.deepEqual(await outcomeAfterCrash({ ok: false, code: "site_conflict", delivery: "uncertain", permit_key: "site_write:51:1:c" }), ["unknown"]);
  assert.deepEqual(await outcomeAfterCrash({ ok: false, code: "site_unreachable", delivery: "uncertain", permit_key: "site_write:51:1:d" }), ["unknown"]);
  assert.deepEqual(await outcomeAfterCrash({ ok: true, status: "ok", result: {}, permit_key: "site_write:51:1:e" }), ["sent"]);
});

test("an intent left «started» is still «unknown» and a done one without an outcome is «sent» (older records)", async () => {
  const store = new MemoryStore(), posted = [];
  await store.put("r9-i1", { type: "intent", task_id: 1, run_id: 9, seq: 1, key: "a", state: "started" });
  await store.put("r9-i2", { type: "intent", task_id: 1, run_id: 9, seq: 2, key: "b", state: "done" });
  await new Outbox({ store, post: async (route, body) => { posted.push(body); } }).recover();
  assert.deepEqual(posted.map(({ key, outcome }) => [key, outcome]), [["a", "unknown"], ["b", "sent"]]);
});

test("site_write: a timeout, 5xx or lost connection after a possible commit is «uncertain», never «not_sent»", async () => {
  for (const answer of [
    { ok: false, code: "site_unreachable", delivery: "uncertain", permit_key: "site_write:51:1:x" },
    { ok: false, code: "site_rate_limited", delivery: "uncertain", permit_key: "site_write:51:1:x" },
    { ok: false, code: "site_unreachable", permit_key: "site_write:51:1:x" },      // a core without the delivery field
    { ok: false, code: "invalid_result", delivery: "uncertain", permit_key: "site_write:51:1:x" },
    null,
  ]) {
    const sent = [];
    const it = siteWriteRun(answer, { intent: async () => {}, done: async () => {}, sent: async (e) => sent.push(e) });
    await assert.rejects(it.run(it.program.steps), /могла пройти/);
    await it.settle();
    assert.deepEqual(sent.map((e) => e.outcome), ["uncertain"], JSON.stringify(answer));
    assert.equal(it.verificationBlocked, true);
    assert.equal(it.vars.w.uncertain, true);
  }
  // an unreachable site the core knows was never called stays «not_sent»
  const sent = [];
  const it = siteWriteRun({ ok: false, code: "site_unreachable", delivery: "not_sent", permit_key: "site_write:51:1:y" }, { intent: async () => {}, done: async () => {}, sent: async (e) => sent.push(e) });
  await assert.rejects(it.run(it.program.steps));
  await it.settle();
  assert.deepEqual(sent.map((e) => e.outcome), ["not_sent"]);
});

function apiSubmitRun(status, journal) {
  const program = { steps: [{ op: "api", method: "POST", url: "https://api.example.com/answer", body: "{}", submit: true, into: "r" }] };
  const it = new Interpreter({ driver: lenientDriver({ api: async () => ({ status, body: "{}", headers: {} }) }), program,
    job: { ...job, domains: ["api.example.com"] }, journal, human: new Pacing({ fast: true }),
    api: { permit: async (key) => ({ ok: true, key: key || "answer-1" }) } });
  it.allowSubmit = true;
  return it;
}

test("api submit: a 4xx is «not_sent», a 5xx (the change may be made) is «uncertain», both journaled before the record", async () => {
  for (const [status, outcome, journaled] of [[422, "not_sent", "not_sent"], [503, "uncertain", "uncertain"], [201, "sent", undefined]]) {
    const sent = [], done = [];
    const it = apiSubmitRun(status, { intent: async () => {}, done: async (d) => done.push(d.outcome), sent: async (e) => sent.push(e) });
    await it.run(it.program.steps).catch(() => {});
    assert.deepEqual(done, [journaled], `HTTP ${status}`);
    await it.settle();
    assert.deepEqual(sent.map((e) => e.outcome), [outcome], `HTTP ${status}`);
  }
});

test("an approved element keeps its permission through a helper loop in procedures.respond and is reported «sent»", async () => {
  const calls = [];
  const program = { steps: [], procedures: { respond: [
    { op: "for_each", list: "item.tags", as: "tag", steps: [{ op: "set", var: "last_tag", value: "{{tag}}" }] },
    { op: "api", method: "POST", url: "https://api.example.com/answer", body: "{}", submit: true, into: "r" },
  ] } };
  const it = new Interpreter({ driver: lenientDriver({ api: async (r) => { calls.push(r.url); return { status: 200, body: "{}", headers: {} }; } }), program,
    job: { ...job, domains: ["api.example.com"] }, human: new Pacing({ fast: true }),
    api: { permit: async (key) => ({ ok: true, key }) } });
  await it.sendApproved([{ key: "item-1", url: "https://api.example.com/p/1", reply: "Hello", data: { tags: ["a", "b"] } }]);
  assert.equal(calls.length, 1, "the approved reply is published");
  assert.deepEqual(it.sent.map(({ key, outcome }) => [key, outcome]), [["item-1", "sent"]]);
  assert.equal(it.decision, null, "the verdict does not outlive the send run");
});

test("a successful form send reports the last non-sensitive text entered, never a password field", async () => {
  const values = new Map(), sent = [];
  const program = { steps: [], procedures: { respond: [
    { op: "type", selector: '[contenteditable="true"]', text: "{{d.reply}}" },
    { op: "type", selector: 'input[type="password"]', text: "do-not-report-this-secret" },
    { op: "click", selector: "button.post", submit: true },
  ] } };
  const driver = lenientDriver({
    url: async () => "https://x.com/compose/post",
    waitFor: async () => {}, type: async (selector, value) => values.set(selector, value),
    isSensitiveField: async (selector) => selector.includes("password"),
    read: async (selector) => values.get(selector) || "", click: async () => {}, waitForLoad: async () => {},
  });
  const it = new Interpreter({ driver, program, job: { ...job, domains: ["x.com"] }, human: new Pacing({ fast: true }),
    api: { permit: async (key) => ({ ok: true, key }) }, journal: { sent: async (entry) => sent.push(entry) } });
  await it.sendApproved([{ key: "x-post-1", reply: "The final caption was actually typed into the post composer." }]);

  assert.equal(sent[0].outcome, "sent");
  assert.equal(sent[0].detail.published_text, "The final caption was actually typed into the post composer.");
  assert.doesNotMatch(JSON.stringify(sent[0]), /do-not-report-this-secret/);
});

function startedBid({ pageText, errorText, state = "intent", deliveryOutcome }) {
  const it = new Interpreter({ driver: lenientDriver({ url: async () => "https://www.freelancer.com/projects/1/site", pageText: async () => pageText }),
    program: { steps: [] }, job: { ...job }, human: new Pacing({ fast: true }) });
  it.allowSubmit = true; it.vars.d = { action: "send" }; it.vars.item = { key: "p1", url: "https://www.freelancer.com/projects/1/site" };
  it.submits.set("p1", { state, seq: 1 });
  const error = new Error(errorText); if (deliveryOutcome) error.deliveryOutcome = deliveryOutcome;
  return it.closedBidFailure(error);
}

test("a bid whose submit started is not relabelled «skipped» by restriction text in the project description", async () => {
  const description = "We need a dev. Note: bidding on this project requires verification and is restricted to verified users.";
  assert.equal(await startedBid({ pageText: description, errorText: "обрыв: timeout waiting for selector .bid-confirmation" }), null);
  // the click itself reported the restriction, or the site's known refusal comes with it: a safe skip
  assert.match(await startedBid({ pageText: description, errorText: "You must be verified by Freelancer to bid" }), /^Пропущено: Freelancer ограничил ставки/);
  assert.match(await startedBid({ pageText: description, errorText: "waiting for selector failed", state: "not_sent", deliveryOutcome: "not_sent" }), /^Пропущено/);
});

test("a task that posts an item of one site on another reports its failure instead of «project unavailable» (T170)", async () => {
  const failure = (itemUrl, pageUrl, requested) => {
    const it = new Interpreter({ driver: lenientDriver({ url: async () => pageUrl, pageText: async () => "Create a pin" }),
      program: { steps: [] }, job: { ...job }, human: new Pacing({ fast: true }) });
    it.allowSubmit = true; it.vars.d = { action: "send" }; it.vars.item = { key: "p1", url: itemUrl };
    it.lastRequestedUrl = requested;
    return it.closedBidFailure(new Error("не дождались элемента [data-test-id=board-row]"));
  };
  const pin = "https://www.pinterest.com/pin-creation-tool/", recipe = "https://o-keto.com/recipes/soup/";
  assert.equal(await failure(recipe, pin, pin), null);
  // the project's own page that opened something else stays a skip, also when the site redirects to another host
  assert.match(await failure("https://www.freelancer.com/projects/1/site", "https://www.freelancer.com/search", "https://www.freelancer.com/projects/1/site"), /^Пропущено: проект недоступен/);
  assert.match(await failure("https://jobs.example/1", "https://login.other.example/", "https://jobs.example/1"), /^Пропущено: проект недоступен/);
});

test("google_maps_business opens a scraped website only when its host resolves to public addresses", async () => {
  const opened = [], guards = [];
  const make = (publicHost, place = "server") => {
    const program = { collection_algorithm: { slug: "google_maps_business", dynamic_websites: true }, steps: [] };
    const it = new Interpreter({ driver: lenientDriver({ goto: async (u) => { opened.push(u); }, guardPublicOnly: async (on) => { guards.push(on); } }),
      program, job: { ...job, domains: ["google.com"] }, human: new Pacing({ fast: true }), publicHost, place });
    return it;
  };
  // the navigate callback runCollectionAlgorithm receives
  const navigateOf = (it, url) => it.collectionNavigate(url);
  const internal = make(async (host) => host !== "10-0-0-5.nip.io");
  await assert.rejects(navigateOf(internal, "https://10-0-0-5.nip.io/"), /закрытую сеть/);
  assert.equal(opened.length, 0, "nothing is opened for a name that resolves to a private address");
  assert.equal(internal.domains.includes("10-0-0-5.nip.io"), false);
  await navigateOf(internal, "https://shop.example.org/");
  assert.deepEqual(opened, ["https://shop.example.org/"]);
  assert.deepEqual(guards, [true], "the tab is guarded against private hosts while it loads");
  await assert.rejects(navigateOf(make(null), "https://shop.example.org/"), /нет проверки DNS/);
});
