import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { normalizeThreadsCommentRows, postThreadsReply, readThreadsActivity } from "./threads-comments.mjs";

const fixture = JSON.parse(await readFile(new URL("./fixtures/threads-comments.json", import.meta.url), "utf8"));
const activityFixture = JSON.parse(await readFile(new URL("./fixtures/threads-activity.json", import.meta.url), "utf8"));
const now = Date.parse("2026-11-12T12:00:00.000Z");
const profileUrl = "https://www.threads.com/@gloap.net_official";

test("normalizes stable comment ids, deduplicates, filters own and stale replies, and keeps thread roots", () => {
  const rows = normalizeThreadsCommentRows(fixture, { accountHandle: "@Gloap.Net_Official", days: 14, now });
  assert.deepEqual(rows.map((row) => row.comment_id), ["comment-1", "comment-2", "comment-3", "unstable-comment"]); // a row without a comment link is kept since 0.7.1: the phone Activity feed never shows links (13.11.2026)
  assert.equal(rows[0].key, "threads:comment-1");
  assert.equal(rows[0].text, "Подскажите, пожалуйста, как с вами связаться?");
  assert.equal(rows[1].parent_comment_id, "comment-1");
  assert.equal(rows[1].thread_id, "comment-1");
  assert.equal(rows[2].parent_comment_id, "comment-own");
  assert.equal(rows[2].thread_id, "comment-1", "a follow-up under the company reply stays in the original thread");
  assert.equal(rows[0].author_handle, "@customer.one");
  assert.equal(rows[0].post_url, "https://www.threads.com/@gloap.net_official/post/post-1");
});

test("Activity reader skips a pinned old item, stops at the saved cursor, and never scans profile posts", async () => {
  const visits = [], gotos = [];
  const cursor = { comment_id: "cursor-comment", comment_url: activityFixture[2].comment_url, created_at: activityFixture[2].created_at };
  const driver = {
    goto: async (url) => gotos.push(url),
    page: { evaluate: async (fn) => fn.name === "extractThreadsActivityInPage" ? activityFixture : [] },
  };
  const human = { between: async () => {}, wait: async () => {} };
  const result = await readThreadsActivity({ driver, human, visit: (url) => visits.push(url), profileUrl, cursor, now, allowedHosts: ["threads.net"] });
  assert.deepEqual(gotos, ["https://www.threads.com/activity"]);
  assert.deepEqual(visits, ["https://www.threads.com/activity"]);
  assert.deepEqual(result.comments.map((row) => row.comment_id), ["fresh-comment"]);
  assert.deepEqual(result.cursor, { comment_id: "fresh-comment", comment_url: activityFixture[1].comment_url, created_at: activityFixture[1].created_at });
});

test("Activity reader opens only the matching thread when an activity row has no comment text", async () => {
  const visits = [], gotos = [];
  const activity = [{ comment_id: "comment-1", comment_url: fixture[0].comment_url, author_handle: fixture[0].author_handle, text: "",
    created_at: fixture[0].created_at, post_url: fixture[0].post_url, activity_type: "reply" }];
  const driver = {
    goto: async (url) => gotos.push(url),
    page: { evaluate: async (fn) => fn.name === "extractThreadsActivityInPage" ? activity : fixture.slice(0, 1) },
  };
  const result = await readThreadsActivity({ driver, human: { between: async () => {}, wait: async () => {} },
    visit: (url) => visits.push(url), profileUrl, now, allowedHosts: ["threads.com"] });
  assert.deepEqual(gotos, ["https://www.threads.com/activity", fixture[0].post_url]);
  assert.deepEqual(visits, gotos);
  assert.equal(result.comments[0].text, fixture[0].text);
  assert.equal(result.cursor.comment_id, "comment-1");
});

test("reply submission types the answer and confirms it in the comment thread", async () => {
  let clicked = false, typed = "", submissionStep = null;
  const driver = {
    goto: async () => {},
    count: async (selector) => selector === "textarea" ? 1 : 1,
    type: async (_selector, value) => { typed = value; },
    click: async () => { clicked = true; },
    page: {
      locator: () => ({ nth: () => ({ isVisible: async () => true, innerText: async () => "Reply", getAttribute: async () => "", isDisabled: async () => false }) }),
      evaluate: async (fn) => fn.name === "readThreadsProfileHandle" ? "gloap.net_official"
        : fn.name === "findThreadsReplyPermalink" ? "https://www.threads.com/@gloap.net_official/post/reply-post" : clicked,
    },
  };
  const result = await postThreadsReply({ driver, human: { between: async () => {}, wait: async () => {} }, visit: () => {}, checkStop: () => {},
    commentUrl: fixture[0].comment_url, replyText: "Спасибо за вопрос!", expectedHandle: "@Gloap.Net_Official", allowedHosts: ["threads.com"],
    submit: async (act) => { submissionStep = true; return act(); } });
  assert.equal(typed, "Спасибо за вопрос!");
  assert.equal(submissionStep, true);
  assert.equal(result.confirmed, true);
  assert.equal(result.status, "sent");
  assert.equal(result.reply_url, "https://www.threads.com/@gloap.net_official/post/reply-post");
});

test("reply confirmation does not reuse the source comment URL when no reply permalink is exposed", async () => {
  let clicked = false, reads = 0;
  const driver = {
    goto: async () => {}, count: async () => 1, type: async () => {}, click: async () => { clicked = true; },
    page: {
      locator: () => ({ nth: () => ({ isVisible: async () => true, innerText: async () => "Reply", getAttribute: async () => "", isDisabled: async () => false }) }),
      evaluate: async (fn) => {
        if (fn.name === "readThreadsProfileHandle") return "gloap.net_official";
        if (fn.name === "findThreadsReplyPermalink") return "";
        reads++;
        return clicked && reads > 1 ? 2 : 1;
      },
    },
  };
  const result = await postThreadsReply({ driver, human: { between: async () => {}, wait: async () => {} }, visit: () => {}, checkStop: () => {},
    commentUrl: fixture[0].comment_url, replyText: "Спасибо за вопрос!", expectedHandle: "gloap.net_official", allowedHosts: ["threads.com"],
    submit: async (act) => act() });
  assert.equal(result.status, "sent");
  assert.equal(Object.hasOwn(result, "reply_url"), false);
  assert.equal(result.comment_url, fixture[0].comment_url);
});

test("reply submission requires the expected signed-in Threads profile before preparing a send", async () => {
  let typed = "", submitted = false;
  const driver = {
    goto: async () => {},
    pageState: async () => "ok",
    page: { evaluate: async (fn) => fn.name === "readThreadsProfileHandle" ? "another.account" : "" },
    type: async (_selector, value) => { typed = value; },
  };
  await assert.rejects(() => postThreadsReply({ driver, human: { between: async () => {} }, visit: () => {},
    commentUrl: fixture[0].comment_url, replyText: "Спасибо за вопрос!", expectedHandle: "gloap.net_official", allowedHosts: ["threads.com"],
    submit: async (act) => { submitted = true; return act(); } }), (error) => error.code === "AUTH_REQUIRED");
  assert.equal(typed, "");
  assert.equal(submitted, false);
});

test("server reply verifies the profile before permission and reserves permission only at submit", async () => {
  const events = [];
  let clicked = false;
  const driver = {
    goto: async () => events.push("goto"),
    pageState: async () => "ok",
    count: async (selector) => selector === "textarea" || selector === 'button,[role="button"]' ? 1 : 0,
    type: async () => events.push("type"),
    click: async () => { events.push("click"); clicked = true; },
    page: {
      locator: () => ({ nth: () => ({ isVisible: async () => true, innerText: async () => "Reply", getAttribute: async () => "", isDisabled: async () => false }) }),
      evaluate: async (fn) => fn.name === "readThreadsProfileHandle" ? "gloap.net_official"
        : fn.name === "findThreadsReplyPermalink" ? "https://www.threads.com/@gloap.net_official/post/reply-post" : clicked,
    },
  };
  const interpreter = new Interpreter({ driver, human: new Pacing({ fast: true }),
    job: { type: "send", state: { item: { key: "threads:comment-1" } }, domains: ["threads.com"],
      params: { threads_comments: { owner_handle: "@gloap.net_official" } }, limits: {} },
    api: { permit: async () => { events.push("permit"); return { ok: true, key: "threads:comment-1", action_id: "reply:1" }; } },
    journal: { intent: async () => events.push("intent"), done: async () => events.push("done") },
  });
  interpreter.allowSubmit = true;
  interpreter.vars.item = { key: "threads:comment-1", comment_url: fixture[0].comment_url };
  interpreter.vars.d = { reply: "Approved answer" };
  await interpreter.run([{ op: "threads_reply_post", where: "server", submit: true,
    comment_url: "{{item.comment_url}}", reply_text: "{{d.reply}}" }]);

  assert.ok(events.indexOf("type") < events.indexOf("permit"), events.join(","));
  assert.ok(events.indexOf("permit") < events.indexOf("intent"), events.join(","));
  assert.ok(events.indexOf("intent") < events.indexOf("click"), events.join(","));
  assert.equal(interpreter.publishedUrl, "https://www.threads.com/@gloap.net_official/post/reply-post");
  assert.equal(interpreter.publishConfirmed, true);
  assert.equal(interpreter.vars.threads_reply.confirmed, true);
});
