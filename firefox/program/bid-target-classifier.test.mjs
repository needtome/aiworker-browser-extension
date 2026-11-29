import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Interpreter } from "./interpreter.mjs";
import { classifyBidTarget } from "./bid-target-classifier.mjs";

function fixture(name) {
  const html = readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
  return html.replace(/<script\b[\s\S]*?<\/script>/giu, "").replace(/<br\s*\/?\s*>/giu, "\n")
    .replace(/<\/(?:main|section|div|p|h[1-6]|li|span|strong)>/giu, "\n").replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;/giu, " ").replace(/[ \t]+/gu, " ").replace(/\n\s+/gu, "\n").trim();
}

test("Freelancehunt closed status is skipped while an accepting status remains eligible", () => {
  const closed = classifyBidTarget({ url: "https://freelancehunt.com/project/1662310", text: fixture("freelancehunt-closed.html") });
  assert.equal(closed.status, "skipped");
  assert.equal(closed.kind, "closed");
  assert.match(closed.reason, /Terms approval|In progress/);
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/1", text: fixture("freelancehunt-open.html") }), null);
});

test("Freelancer closed markers and an HTTP 404 classify as removed/closed targets", () => {
  const closed = classifyBidTarget({ url: "https://www.freelancer.com/projects/1/build-a-website", text: fixture("freelancer-closed.html") });
  assert.equal(closed.status, "skipped");
  assert.equal(closed.kind, "closed");

  const removed = classifyBidTarget({ url: "https://www.freelancer.com/projects/9/old", status: 404, text: fixture("freelancer-404.html") });
  assert.equal(removed.status, "skipped");
  assert.equal(removed.kind, "removed");
  assert.match(removed.reason, /HTTP 404/);
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/9", pageState: "http_error" }).kind, "removed");
});

test("Freelancer verification restrictions are skipped, while an expired payment notice is not a bid blocker", () => {
  const restricted = classifyBidTarget({ url: "https://www.freelancer.com/projects/1/build-a-website",
    text: "Bidding on this project is restricted. You must be Verified by Freelancer to bid." });
  assert.equal(restricted.status, "skipped");
  assert.equal(restricted.kind, "verification_required");
  assert.match(restricted.reason, /Verified by Freelancer to bid/);
  assert.equal(classifyBidTarget({ url: "https://www.freelancer.com/projects/1/build-a-website",
    text: "Additional information required: your payment method has expired. [Close]" }), null);
});

function sendInterpreter({ host, url, status, html, finalUrl = "" }) {
  let currentUrl = `https://${host}/search`;
  const pageText = () => fixture(html);
  const driver = {
    url: async () => currentUrl,
    goto: async (next) => { currentUrl = finalUrl || next; return { status, url: currentUrl }; },
    pageText: async () => pageText(),
    textLength: async () => 350,
    count: async () => 0,
    isVisible: async () => false,
    findByText: async () => -1,
    title: async () => "Project",
    snapshot: async () => ({}),
    fieldErrors: async () => [],
  };
  return new Interpreter({
    driver,
    program: { steps: [], procedures: { respond: [
      { op: "goto", url: "{{item.url}}" },
      { op: "click_text", selector: "button", text: "Make a bid / Place a bid", submit: true },
    ] } },
    job: { domains: [host], targets: [], params: { profile: "" } },
    api: { decide: async () => ({ score: 100, action: "send", reason: "Fits", allow_submit: true }), permit: async () => ({ ok: true }) },
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    log: () => {},
  });
}

test("a missing bid form on a closed or removed target records skipped without throwing", async () => {
  const cases = [
    { host: "freelancehunt.com", url: "https://freelancehunt.com/project/1662310", status: 200, html: "freelancehunt-closed.html", kind: "closed" },
    { host: "freelancer.com", url: "https://freelancer.com/projects/9/old", status: 404, html: "freelancer-404.html", kind: "removed" },
  ];
  for (const sample of cases) {
    const interpreter = sendInterpreter(sample);
    await interpreter.sendApproved([{ key: "project-1", title: "Project", url: sample.url, reply: "Bid", data: {} }]);
    assert.equal(interpreter.sent.length, 1, sample.host);
    assert.equal(interpreter.sent[0].outcome, "skipped", sample.host);
    assert.match(interpreter.sent[0].error, /^Пропущено: проект/);
    assert.equal(interpreter.skippedKeys.has("project-1"), true);
  }
});

test("an unexpected missing form on an open project remains a failure", async () => {
  const interpreter = sendInterpreter({ host: "freelancehunt.com", url: "https://freelancehunt.com/project/1", status: 200, html: "<main><h1>Open project</h1><p>Details</p></main>" });
  await interpreter.sendApproved([{ key: "project-1", title: "Project", url: "https://freelancehunt.com/project/1", reply: "Bid", data: {} }]);
  assert.equal(interpreter.sent[0].outcome, "not_sent");
  assert.equal(interpreter.skippedKeys.has("project-1"), false);
});

test("a redirect away from a project with no bid form records an unavailable skip", async () => {
  const interpreter = sendInterpreter({ host: "freelancer.com", url: "https://www.freelancer.com/projects/9/old",
    finalUrl: "https://www.freelancer.com/dashboard", status: 200, html: "<main><h1>Dashboard</h1></main>" });
  await interpreter.sendApproved([{ key: "removed-project", title: "Old project", url: "https://www.freelancer.com/projects/9/old", reply: "Bid", data: {} }]);

  assert.equal(interpreter.sent.length, 1);
  assert.equal(interpreter.sent[0].outcome, "skipped");
  assert.match(interpreter.sent[0].error, /проект недоступен/i);
  assert.equal(interpreter.skippedKeys.has("removed-project"), true);
});

test("the step state under an open Freelancehunt step does not close the project", () => {
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/x/1.html", text: "Status\n2/6\nOpen for proposals\nIn progress\nClient" }), null);
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/x/1.html", text: "Status\n3/6\nTerms approval\nIn progress\nClient" }).kind, "closed");
});

test("a counter after a status label does not close a Freelancehunt project", () => {
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/x/1.html", text: "Status\n3/3\nPlace a bid" }), null);
  assert.equal(classifyBidTarget({ url: "https://freelancehunt.com/project/x/1.html", text: "Статус: 2/6" }), null);
});

test("a captcha in the markup of a full page is not a browser check", async () => {
  const { pageStateInPage } = await import("./page-functions.mjs");
  const page = (text, widgets, title = "Project") => ({ title, body: { innerText: text }, documentElement: { className: "" }, querySelectorAll: () => widgets, querySelector: () => null });
  const visible = [{ offsetWidth: 300, offsetHeight: 70 }];
  const original = globalThis.document;
  try {
    globalThis.document = page("a".repeat(3000), visible);
    assert.equal(pageStateInPage(), "ok");
    globalThis.document = page("a".repeat(3000), []);
    assert.equal(pageStateInPage(), "ok");
    globalThis.document = page("Verify you are human", visible);
    assert.equal(pageStateInPage(), "challenge");
    globalThis.document = page("", [], "Just a moment...");
    assert.equal(pageStateInPage(), "challenge");
  } finally { globalThis.document = original; }
});
