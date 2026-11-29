import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("tiktok_publish requires selected privacy and submits an approved video ID", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "tiktok_publish", submit: true, account: "19", video: "{{item.data.video_id}}", caption: "{{item.data.caption}}",
        privacy_level: "SELF_ONLY", disable_comment: true, is_aigc: true, brand_content_toggle: false, brand_organic_toggle: false, into: "tiktok" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:tiktok:1", data: { video_id: 22, caption: "Approved copy" } }] },
    api: {
      permit: async (key, actionId, op) => { calls.push(["permit", key, actionId, op]); return { ok: true, key, action_id: actionId }; },
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      tiktokPublish: async (payload) => { calls.push(["post", payload]); return { status: "pending", post_id: 93 }; },
      tiktokPublishStatus: async (postId) => { calls.push(["status", postId]); return { status: "sent", publish_id: "pub-93", public_post_ids: ["post-93"] }; },
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.deepEqual(calls[0], ["permit", "evt:tiktok:1", "a:1", "tiktok_publish"]);
  assert.deepEqual({ ...calls[1][1], action_id: undefined, step_path: undefined }, {
    account_id: 19, media_url: "", caption: "Approved copy", privacy_level: "SELF_ONLY", disable_comment: true,
    disable_duet: false, disable_stitch: false, is_aigc: true, brand_content_toggle: false, brand_organic_toggle: false, video_cover_timestamp_ms: "",
    key: "evt:tiktok:1", action_id: undefined, step_path: undefined, video_id: 22,
  });
  assert.deepEqual(calls[2], ["status", 93]);
  assert.equal(interpreter.vars.tiktok.publish_id, "pub-93");
  assert.deepEqual(interpreter.vars.tiktok.public_post_ids, ["post-93"]);
});

test("tiktok_publish sends a public HTTPS video URL as the source", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "tiktok_publish", submit: true, account: "19", video: "https://media.example.test/video.mp4", privacy_level: "SELF_ONLY" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:tiktok:2", data: {} }] },
    api: {
      permit: async () => ({ ok: true }), decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      tiktokPublish: async (payload) => { calls.push(payload); return { status: "sent", publish_id: "unused" }; },
      tiktokPublishStatus: async () => ({ status: "sent", publish_id: "unused" }),
    },
    human: new Pacing({ fast: true }),
  });
  await interpreter.run(interpreter.program.steps);
  assert.equal(calls[0].media_url, "https://media.example.test/video.mp4");
  assert.equal(calls[0].video_id, undefined);
  assert.equal(calls[0].privacy_level, "SELF_ONLY");
});

test("tiktok_publish refuses a blank privacy selection before calling the API", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "tiktok_publish", submit: true, account: "19", video: "https://media.example.test/video.mp4", privacy_level: "" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:tiktok:3", data: {} }] },
    api: {
      permit: async () => ({ ok: true }), decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      tiktokPublish: async (payload) => { calls.push(payload); return { status: "sent", publish_id: "unexpected" }; },
      tiktokPublishStatus: async () => ({ status: "sent", publish_id: "unexpected" }),
    },
    human: new Pacing({ fast: true }),
  });
  await assert.rejects(interpreter.run(interpreter.program.steps), /выберите приватность/iu);
  assert.deepEqual(calls, []);
});
