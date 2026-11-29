import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("SKIP_ITEM completes the current event key", async () => {
  const skipped = Object.assign(new Error("skip this event"), { code: "SKIP_ITEM" });
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [{ op: "persona_reply", text: "{{item.title}}", instruction: "Review", into: "reply" }] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:skip:1", title: "skip me" }] },
    api: { personaReply: async () => { throw skipped; } }, human: new Pacing({ fast: true }),
  });
  await interpreter.run(interpreter.program.steps);
  assert.deepEqual(interpreter.eventsDone, ["evt:skip:1"]);
});

test("linkedin_post sends the approved video copy and waits for the core result", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "linkedin_post", submit: true, content_type: "video", video: "{{item.data.video_id}}",
        text: "{{item.data.copy.text}}", title: "{{item.data.title}}", first_comment: "Comment: {{item.data.copy.text}}", into: "linkedin" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:linkedin:1", title: "Course intro",
      data: { video_id: 42, title: "Course intro", copy: { text: "Owner approved copy." } } }] },
    api: {
      permit: async (key, actionId, op) => { calls.push(["permit", key, actionId, op]); return { ok: true, key, action_id: actionId }; },
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      linkedinPost: async (payload) => { calls.push(["post", payload]); return { status: "pending", post_id: 91 }; },
      linkedinPostStatus: async (postId) => { calls.push(["status", postId]); return { status: "sent", post_urn: "urn:li:share:91", url: "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A91" }; },
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.equal(calls[0][0], "permit");
  assert.deepEqual(calls[0].slice(1), ["evt:linkedin:1", "a:1", "linkedin_post"]);
  assert.equal(calls[1]?.[0], "post");
  assert.deepEqual({ ...calls[1][1], step_path: undefined }, { content_type: "video", text: "Owner approved copy.", title: "Course intro", destination: "", content_language: "", first_comment: "Comment: Owner approved copy.",
    document_url: "", document_title: "", poll_question: "", poll_options: [], poll_duration: "THREE_DAYS", alt_text: "", visibility: "PUBLIC", images: [],
    key: "evt:linkedin:1", action_id: "a:1", step_path: undefined, video_id: 42 });
  assert.match(calls[1][1].step_path, /step:1\/item:1\/step:2/);
  assert.deepEqual(calls[2], ["status", 91]);
  assert.equal(interpreter.vars.linkedin.post_urn, "urn:li:share:91");
  assert.deepEqual(interpreter.eventsDone, ["evt:linkedin:1"]);
});

test("linkedin_post forwards poll fields, accessibility text and visibility", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "linkedin_post", submit: true, content_type: "poll", text: "Choose one", poll_question: "Which?",
        poll_options: ["Option A", "Option B"], poll_duration: "SEVEN_DAYS", alt_text: "A simple poll", visibility: "CONNECTIONS", into: "linkedin" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:linkedin:poll", title: "Poll" }] },
    api: {
      permit: async (key, actionId, op) => ({ ok: true, key, action_id: actionId, op }),
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      linkedinPost: async (payload) => { calls.push(payload); return { status: "pending", post_id: 93 }; },
      linkedinPostStatus: async () => ({ status: "sent", post_urn: "urn:li:share:93", url: "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A93" }),
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.equal(calls.length, 1);
  assert.deepEqual({ content_type: calls[0].content_type, poll_question: calls[0].poll_question, poll_options: calls[0].poll_options,
    poll_duration: calls[0].poll_duration, alt_text: calls[0].alt_text, visibility: calls[0].visibility }, {
    content_type: "poll", poll_question: "Which?", poll_options: ["Option A", "Option B"], poll_duration: "SEVEN_DAYS", alt_text: "A simple poll", visibility: "CONNECTIONS",
  });
});

test("an approved Instagram album sends every image to LinkedIn with its language destination", async () => {
  const calls = [];
  const images = Array.from({ length: 10 }, (_, index) => `{{item.data.source_media.linkedin_media_urls.${index}}}`);
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "if", cond: { var: "item.data.source_media.id", ne: "" }, then: [{
        op: "if", cond: { var: "item.data.source_media.media_type", eq: "CAROUSEL_ALBUM" }, then: [{
        op: "if", cond: { var: "item.data.source_media.linkedin_content_type", eq: "multi_image" }, then: [{
            op: "linkedin_post", submit: true, content_type: "multi_image", images, text: "{{item.data.copy.text}}",
            destination: "{{item.data.destination_targets.0}}", content_language: "{{item.data.content_language}}", into: "linkedin",
          }],
        }],
      }] },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:linkedin:album-1", title: "Three photos",
      data: { title: "Three photos", copy: { text: "Approved album copy." }, content_language: "it", destination_targets: ["urn:li:organization:987654"],
        source_media: { id: "album-1", media_type: "CAROUSEL_ALBUM", linkedin_content_type: "multi_image", linkedin_media_urls: [
          "https://private.test/album-1.jpg", "https://private.test/album-2.jpg", "https://private.test/album-3.jpg",
        ] } } }] },
    api: {
      permit: async (key, actionId, op) => ({ ok: true, key, action_id: actionId, op }),
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      linkedinPost: async (payload) => { calls.push(payload); return { status: "pending", post_id: 92 }; },
      linkedinPostStatus: async () => ({ status: "sent", post_urn: "urn:li:share:92", url: "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A92" }),
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].images, ["https://private.test/album-1.jpg", "https://private.test/album-2.jpg", "https://private.test/album-3.jpg"]);
  assert.equal(calls[0].destination, "urn:li:organization:987654");
  assert.equal(calls[0].content_language, "it");
});
