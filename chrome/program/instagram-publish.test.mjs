import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("instagram_publish submits the approved API options and waits for the core result", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "instagram_publish", submit: true, account: "12", media_type: "image", format: "feed", media_url: "{{item.data.media_url}}",
        caption: "{{item.data.caption}}", alt_text: "A garden path", collaborators: ["author_one"], user_tags: [{ username: "friend", x: 0.2, y: 0.5 }],
        location_id: "12345", share_to_feed: "true", into: "instagram" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:instagram:1", data: { media_url: "https://cdn.example.test/photo.jpg", caption: "Approved copy" } }] },
    api: {
      permit: async (key, actionId, op) => { calls.push(["permit", key, actionId, op]); return { ok: true, key, action_id: actionId }; },
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      instagramPublish: async (payload) => { calls.push(["post", payload]); return { status: "pending", post_id: 91 }; },
      instagramPublishStatus: async (postId) => { calls.push(["status", postId]); return { status: "sent", media_id: "media-91", permalink: "https://www.instagram.com/p/abc123/" }; },
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.deepEqual(calls[0], ["permit", "evt:instagram:1", "a:1", "instagram_publish"]);
  assert.equal(calls[1][0], "post");
  assert.deepEqual({ ...calls[1][1], action_id: undefined, step_path: undefined }, {
    account_id: 12, media_type: "image", format: "feed", media_url: "https://cdn.example.test/photo.jpg", caption: "Approved copy",
    collaborators: ["author_one"], user_tags: [{ username: "friend", x: 0.2, y: 0.5 }], media_items: [],
    key: "evt:instagram:1", action_id: undefined, step_path: undefined, location_id: "12345", alt_text: "A garden path", share_to_feed: "true",
  });
  assert.deepEqual(calls[2], ["status", 91]);
  assert.equal(interpreter.vars.instagram.media_id, "media-91");
  assert.deepEqual(interpreter.eventsDone, ["evt:instagram:1"]);
});
