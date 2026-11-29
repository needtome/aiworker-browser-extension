import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { bound, programPlaces } from "./places.mjs";

const cursor = { comment_id: "old-1234", comment_url: "https://www.threads.com/@ai_kra_name/post/p-1/old-1234", created_at: "2026-11-12T08:00:00.000Z" };
const comment = { comment_id: "new-5678", comment_url: "https://www.threads.com/@ai_kra_name/post/p-1/new-5678",
  author_handle: "@customer", text: "How can I contact you?", created_at: new Date().toISOString(),
  post_url: "https://www.threads.com/@ai_kra_name/post/p-1", post_text: "We are hiring" };

function make(api, extra = {}) {
  const browserCalls = [];
  const driver = { url: async () => { browserCalls.push("url"); return ""; }, goto: async () => { browserCalls.push("goto"); throw new Error("browser must not be used"); },
    title: async () => "", isPaused: async () => false, page: { evaluate: async () => { browserCalls.push("evaluate"); throw new Error("browser must not be used"); } } };
  const interpreter = new Interpreter({ driver, job: { state: { item: { key: "threads:new-5678" } }, domains: ["threads.com"], params: {}, limits: {} },
    api: { permit: async () => ({ ok: true, key: "threads:new-5678", action_id: "reply:1" }), ...api }, human: new Pacing({ fast: true }), ...extra });
  interpreter.vars.params = { threads_comments: { activity_cursor: cursor } };
  return { interpreter, browserCalls };
}

test("Threads phone reading queues phone_read, normalizes rows, and returns the saved cursor without a browser", async () => {
  const calls = [];
  const { interpreter, browserCalls } = make({
    phoneRead: async (payload) => { calls.push(["read", payload]); return { status: "pending", job_id: 42 }; },
    phoneReadStatus: async (jobId) => { calls.push(["status", jobId]); return { status: "completed", job_id: jobId, rows: [comment], cursor: { comment_id: comment.comment_id,
      comment_url: comment.comment_url, created_at: comment.created_at } }; },
  });
  await interpreter.run([{ op: "threads_comments_read", where: "phone", device_id: 6, profile_url: "https://www.threads.com/@ai_kra_name",
    max_items: 30, max_minutes: 8, into: "comments", _ai_path: "1" }]);

  assert.equal(calls[0][0], "read");
  assert.deepEqual(calls[0][1], { device_id: 6, destination: "threads_activity", profile_url: "https://www.threads.com/@ai_kra_name",
    cursor, max_items: 30, max_minutes: 8, step_path: "1" });
  assert.deepEqual(calls[1], ["status", 42]);
  assert.equal(interpreter.vars.comments[0].key, "threads:new-5678");
  assert.equal(interpreter.vars.comments[0].author_handle, "@customer");
  assert.equal(interpreter.vars.threads_activity_cursor._threads_activity_cursor.comment_id, "new-5678");
  assert.deepEqual(browserCalls, []);
});

test("Threads phone reading waits through the real phone queue before its execution window", async () => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  let clock = 2_000_000;
  let polls = 0;
  Date.now = () => clock;
  globalThis.setTimeout = (callback) => { callback(); return 0; };
  try {
    const { interpreter } = make({
      phoneRead: async () => ({ status: "pending", phase: "queued", job_id: 44 }),
      phoneReadStatus: async () => {
        polls++;
        if (polls === 1) { clock += 14 * 60 * 1000; return { status: "pending", phase: "queued", job_id: 44 }; }
        return { status: "completed", job_id: 44, rows: [], cursor };
      },
    });
    await interpreter.run([{ op: "threads_comments_read", where: "phone", device_id: 6, profile_url: "https://www.threads.com/@ai_kra_name",
      max_items: 30, max_minutes: 8, into: "comments", _ai_path: "1" }]);
    assert.equal(polls, 2);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("Threads phone timeout rows and cursor continue through the normal save steps", async () => {
  const calls = [];
  const nextCursor = { comment_id: comment.comment_id, comment_url: "", created_at: comment.created_at };
  const urlFreeComment = { ...comment, comment_url: "", post_url: "" };
  const { interpreter, browserCalls } = make({
    phoneRead: async () => ({ status: "failed", job_id: 43, code: "threads_activity_timeout", error: "partial read", rows: [urlFreeComment], cursor: nextCursor }),
    phoneReadStatus: async () => { calls.push("unexpected poll"); throw new Error("unexpected poll"); },
  });
  await interpreter.run([{ op: "threads_comments_read", where: "phone", device_id: 6, profile_url: "https://www.threads.com/@ai_kra_name",
    max_items: 30, max_minutes: 8, into: "comments", _ai_path: "1" }]);

  assert.equal(interpreter.vars.comments[0].key, "threads:new-5678");
  assert.equal(interpreter.vars.comments[0].comment_url, "");
  assert.equal(interpreter.vars.comments[0].post_url, "");
  assert.equal(interpreter.vars.threads_activity_cursor._threads_activity_cursor.comment_id, "new-5678");
  assert.equal(interpreter.vars.threads_activity_cursor._threads_activity_cursor.comment_url, "");
  assert.deepEqual(calls, []);
  assert.deepEqual(browserCalls, []);
});

test("Threads phone reading drops a malformed saved cursor with a warning", async () => {
  let payload;
  const { interpreter } = make({
    phoneRead: async (value) => { payload = value; return { status: "completed", rows: [], cursor: null }; },
    phoneReadStatus: async () => { throw new Error("unexpected poll"); },
  });
  interpreter.vars.params.threads_comments.activity_cursor = { comment_id: "", created_at: "not-a-date" };
  await interpreter.run([{ op: "threads_comments_read", where: "phone", device_id: 6,
    profile_url: "https://www.threads.com/@ai_kra_name", max_items: 30, max_minutes: 8, _ai_path: "1" }]);

  assert.equal(Object.hasOwn(payload, "cursor"), false);
  assert.equal(interpreter.warnings[0].kind, "threads_activity_cursor");
  assert.match(interpreter.warnings[0].text, /ignored/);
});

test("Threads phone reply rejects non-send runs before asking permission or contacting the phone", async () => {
  let called = false;
  const { interpreter } = make({ permit: async () => { called = true; return { ok: true }; }, phonePublish: async () => { called = true; } });
  await assert.rejects(() => interpreter.run([{ op: "threads_reply_post", where: "phone", submit: true, device_id: 6,
    comment_url: comment.comment_url, author_handle: comment.author_handle, comment_text: comment.text, reply_text: "Approved reply" }]), /одобренного ответа/);
  assert.equal(called, false);
});

test("Threads phone reply sends the exact owner-approved draft through the existing phone job and permit", async () => {
  const sent = [];
  const { interpreter, browserCalls } = make({
    permit: async (...args) => ({ ok: true, key: "threads:new-5678", action_id: "reply:1", called: sent.push(["permit", ...args]) }),
    phonePublish: async (payload) => { sent.push(["publish", payload]); return { status: "sent", job_id: 52, result: { post_confirmed: true } }; },
    phonePublishStatus: async () => { throw new Error("unexpected polling"); },
  }, { job: { type: "send", state: { item: { key: "threads:new-5678" } }, domains: ["threads.com"], params: {}, limits: {} } });
  interpreter.allowSubmit = true;
  await interpreter.run([{ op: "threads_reply_post", where: "phone", submit: true, device_id: 6,
    comment_url: comment.comment_url, author_handle: comment.author_handle, comment_text: comment.text,
    reply_text: "Please send us a direct message.", into: "reply", _ai_path: "respond:1" }]);

  assert.equal(sent[0][0], "permit");
  assert.equal(sent[0][3], "threads_reply_post");
  assert.equal(sent[1][0], "publish");
  assert.deepEqual(sent[1][1], { device_id: 6, platform: "threads", destination: "threads_reply", caption: "Please send us a direct message.",
    comment_url: comment.comment_url, author_handle: "@customer", comment_text: "How can I contact you?", key: "threads:new-5678",
    action_id: "reply:1", step_path: "respond:1" });
  assert.equal(interpreter.vars.reply.status, "sent");
  assert.deepEqual(browserCalls, []);
});

test("phone placement removes Threads steps from the browser-bound path", () => {
  const program = { steps: [{ op: "threads_comments_read", where: "phone" }, { op: "threads_reply_post", where: "phone" }] };
  assert.equal(bound(program.steps[0]), false);
  assert.deepEqual(programPlaces(program), []);
  assert.equal(bound({ op: "threads_comments_read", where: "server" }), true);
});
