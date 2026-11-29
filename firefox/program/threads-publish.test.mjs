import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("threads_publish sends the approved API fields and waits for the core result", async () => {
  const calls = [];
  const interpreter = new Interpreter({
    driver: { isPaused: async () => false },
    program: { steps: [{ op: "for_each", list: "events", as: "item", steps: [
      { op: "decide", judge: false, into: "d" },
      { op: "threads_publish", submit: true, account: "14", media_type: "carousel", caption: "{{item.data.caption}}", topic_tag: "yoga",
        media_items: [{ type: "IMAGE", url: "https://cdn.example.test/one.jpg", alt_text: "First image" }, { type: "VIDEO", url: "https://cdn.example.test/two.mp4" }],
        reply_control: "followers_only", location_id: "place-1", is_made_with_ai: true, is_spoiler_media: true, into: "threads" },
    ] }] },
    job: { type: "run", params: {}, limits: { actions: 10 }, events: [{ key: "evt:threads:1", data: { caption: "Approved copy" } }] },
    api: {
      permit: async (key, actionId, op) => { calls.push(["permit", key, actionId, op]); return { ok: true, key, action_id: actionId }; },
      decide: async ({ key }) => ({ action: "send", allow_submit: true, key, score: 100 }),
      threadsPublish: async (payload) => { calls.push(["post", payload]); return { status: "pending", post_id: 92 }; },
      threadsPublishStatus: async (postId) => { calls.push(["status", postId]); return { status: "sent", media_id: "thread-92", permalink: "https://www.threads.net/@test/post/abc" }; },
    },
    human: new Pacing({ fast: true }),
  });

  await interpreter.run(interpreter.program.steps);

  assert.deepEqual(calls[0], ["permit", "evt:threads:1", "a:1", "threads_publish"]);
  assert.equal(calls[1][0], "post");
  assert.deepEqual({ ...calls[1][1], action_id: undefined, step_path: undefined }, {
    account_id: 14, media_type: "carousel", media_url: "", text: "Approved copy",
    media_items: [{ type: "IMAGE", url: "https://cdn.example.test/one.jpg", alt_text: "First image" }, { type: "VIDEO", url: "https://cdn.example.test/two.mp4" }],
    topic_tag: "yoga", link_attachment: "", alt_text: "", reply_control: "followers_only", location_id: "place-1",
    is_made_with_ai: true, is_spoiler_media: true, key: "evt:threads:1", action_id: undefined, step_path: undefined,
  });
  assert.deepEqual(calls[2], ["status", 92]);
  assert.equal(interpreter.vars.threads.media_id, "thread-92");
  assert.deepEqual(interpreter.eventsDone, ["evt:threads:1"]);
});
