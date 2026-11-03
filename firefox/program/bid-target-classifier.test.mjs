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

function sendInterpreter({ host, url, status, html }) {
  let currentUrl = `https://${host}/search`;
  const pageText = () => fixture(html);
  const driver = {
    url: async () => currentUrl,
    goto: async (next) => { currentUrl = next; return { status, url: next }; },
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
