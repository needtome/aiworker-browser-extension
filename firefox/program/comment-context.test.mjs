import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const sourceUrl = "https://www.threads.net/@brand/post/post-a";
const otherUrl = "https://www.threads.net/@brand/post/post-b";

function pageDriver() {
  let current = otherUrl;
  const reads = [];
  return {
    reads,
    url: async () => current,
    goto: async (url) => { current = url; },
    pageText: async () => "",
    read: async (selector) => {
      reads.push({ url: current, selector });
      return current === sourceUrl ? (selector.includes("og:title") ? "Source post A" : "Description A") : "Wrong post B";
    },
  };
}

test("comment context reads the exact source publication instead of another post on the same host", async () => {
  const driver = pageDriver();
  let personaPayload;
  const persona = new Interpreter({ driver, program: { steps: [] }, job: { tenant_id: 6, domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: { personaReply: async (payload) => { personaPayload = payload; return { decision: "skip", skip_policy: "off", reply: "", lang: "en" }; } }, log: () => {} });
  persona.vars.item = { key: "comment-a", comment_id: "comment-a", source_post_id: "post-a", tenant_id: 6, channel: "threads", post_url: sourceUrl, text: "Question on post A" };
  await persona.step({ op: "persona_reply", url: sourceUrl, text: "", instruction: "Reply", persona_id: "1" });

  assert.ok(driver.reads.length > 0);
  assert.ok(driver.reads.every((read) => read.url === sourceUrl));
  assert.equal(personaPayload.text.includes("Source post A"), true);
  assert.equal(personaPayload.text.includes("Wrong post B"), false);
  assert.deepEqual(personaPayload.item.comment_target, { source_post_id: "post-a", tenant_id: "6", channel: "threads" });
  assert.equal(await driver.url(), otherUrl, "the prior browser page is restored after reading the source post");

  const decideDriver = pageDriver();
  let judged;
  const decision = new Interpreter({ driver: decideDriver, program: { steps: [] }, job: { tenant_id: 6, domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: { decide: async (item) => { judged = item; return { action: "skip", score: 0, reason: "test" }; } }, log: () => {} });
  decision.vars.item = { key: "comment-a", comment_id: "comment-a", source_post_id: "post-a", tenant_id: 6, channel: "threads", post_url: sourceUrl, text: "Question on post A" };
  await decision.step({ op: "decide", input: ["item"] });

  assert.ok(decideDriver.reads.length > 0);
  assert.ok(decideDriver.reads.every((read) => read.url === sourceUrl));
  assert.match(judged.data.comment_context, /Source post A/u);
  assert.doesNotMatch(judged.data.comment_context, /Wrong post B/u);
  assert.deepEqual(judged.data.comment_target, { source_post_id: "post-a", tenant_id: "6", channel: "threads" });
  assert.equal(await decideDriver.url(), otherUrl, "the prior page is restored after decide reads the exact source post");
});

test("failed source navigation does not attach metadata from the page that remained open", async () => {
  const driver = pageDriver();
  driver.goto = async () => { throw new Error("navigation rejected"); };
  let judged;
  const interpreter = new Interpreter({ driver, program: { steps: [] }, job: { domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: { decide: async (item) => { judged = item; return { action: "skip", score: 0, reason: "test" }; } }, log: () => {} });
  interpreter.vars.item = { key: "comment-a", comment_id: "comment-a", post_url: sourceUrl, text: "Question on post A" };

  await interpreter.step({ op: "decide", input: ["item"] });

  assert.equal(driver.reads.length, 0);
  assert.doesNotMatch(judged.data.comment_context, /Wrong post B/u);
  assert.equal(await driver.url(), otherUrl);
});

test("comment replies reject an item from another tenant before calling the model", async () => {
  const driver = pageDriver();
  let calls = 0;
  const interpreter = new Interpreter({ driver, program: { steps: [] }, job: { tenant_id: 6, domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: {
      personaReply: async () => { calls += 1; return { decision: "skip", skip_policy: "off", reply: "", lang: "en" }; },
      decide: async () => { calls += 1; return { action: "skip", score: 0, reason: "test" }; },
    }, log: () => {} });
  interpreter.vars.item = { comment_id: "comment-a", source_post_id: "post-a", tenant_id: 7, post_url: sourceUrl, text: "Question" };

  await assert.rejects(interpreter.step({ op: "persona_reply", url: sourceUrl, text: "Question", instruction: "Reply", persona_id: "1" }), /tenant комментария/u);
  await assert.rejects(interpreter.step({ op: "decide", input: ["item"] }), /tenant комментария/u);
  assert.equal(calls, 0);
  assert.equal(driver.reads.length, 0);
});

const replyOn = (driver, vars, step = {}) => {
  const sent = [];
  const persona = new Interpreter({ driver, program: { steps: [] }, job: { tenant_id: 6, domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: { personaReply: async (payload) => { sent.push(payload); return { decision: "skip", skip_policy: "off", reply: "", lang: "en" }; } }, log: () => {} });
  Object.assign(persona.vars, vars);
  return { sent, run: () => persona.step({ op: "persona_reply", text: "", instruction: "Reply", persona_id: "1", ...step }) };
};

test("a comment without text never takes the text of another open page", async () => {
  const driver = { ...pageDriver(), goto: async () => {}, pageText: async () => "Wrong post B body" };
  const { sent, run } = replyOn(driver, { item: { key: "c", comment_id: "c", tenant_id: 6, post_url: sourceUrl } }, { url: sourceUrl });
  await assert.rejects(run, /нет текста для оценки/u);
  assert.equal(sent.length, 0);
});

test("a step URL does not confirm itself for a comment that names no publication", async () => {
  const driver = pageDriver();
  const { sent, run } = replyOn(driver, { item: { key: "c", comment_id: "c", tenant_id: 6, text: "Question" } }, { url: otherUrl });
  await run();
  assert.equal(driver.reads.length, 0);
  assert.doesNotMatch(sent[0].text, /Wrong post B/u);
});

test("a step URL that carries the comment's post id is its publication", async () => {
  const driver = pageDriver();
  const { sent, run } = replyOn(driver, { item: { key: "c", comment_id: "c", tenant_id: 6, source_post_id: "post-a", text: "Question" } }, { url: sourceUrl });
  await run();
  assert.match(sent[0].text, /Source post A/u);
});

test("a stale comment variable does not replace the selected item", async () => {
  const driver = pageDriver();
  const { sent, run } = replyOn(driver, { item: { key: "a", comment_id: "a", tenant_id: 6, post_url: sourceUrl, text: "Question A" },
    comment: { key: "b", comment_id: "b", tenant_id: 6, post_url: otherUrl, text: "Question B" } }, { url: sourceUrl });
  await run();
  assert.equal(sent[0].item_key, "a");
  assert.match(sent[0].text, /Question A/u);
  assert.doesNotMatch(sent[0].text, /Question B|Wrong post B/u);
});

test("the open page is read for a project without text as before", async () => {
  const driver = { ...pageDriver(), pageText: async () => "Project page" };
  const { sent, run } = replyOn(driver, { item: { key: "p", title: "Project" } }, { url: otherUrl });
  await run();
  assert.match(sent[0].text, /Project page/u);
});

test("a nested activeEachRows helper loop keeps the outer project as persona context", async () => {
  const driver = pageDriver();
  const sent = [];
  const interpreter = new Interpreter({ driver, program: { steps: [] }, job: { tenant_id: 6, domains: ["threads.net"], params: {}, limits: { actions: 20 } },
    human: new Pacing({ fast: true }), api: { personaReply: async (payload) => { sent.push(payload); return { decision: "skip", skip_policy: "off", reply: "", lang: "en" }; } }, log: () => {} });
  interpreter.vars.projects = [{ key: "project-a", title: "Outer project A", description: "Project brief A" }];
  interpreter.vars.activeEachRows = [{ key: "helper-a", title: "Helper row A" }, { key: "helper-b", title: "Helper row B" }];
  await interpreter.step({ op: "for_each", list: "projects", as: "item", steps: [
    { op: "for_each", list: "activeEachRows", as: "activeEachRow", steps: [
      { op: "persona_reply", text: "", instruction: "Reply", persona_id: "1" },
    ] },
  ] });

  assert.equal(sent.length, 2);
  for (const payload of sent) {
    assert.equal(payload.item_key, "project-a");
    assert.match(payload.text, /Outer project A/u);
    assert.match(payload.text, /Project brief A/u);
    assert.doesNotMatch(payload.text, /Helper row/u);
  }
});
