import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";
import { bound, programPlaces } from "./places.mjs";

function make(api, extra = {}) {
  const browserCalls = [];
  const driver = { url: async () => { browserCalls.push("url"); return ""; }, title: async () => "", isPaused: async () => false,
    goto: async () => { browserCalls.push("goto"); throw new Error("phone actions must not use a browser"); } };
  const interpreter = new Interpreter({ driver, job: { state: { item: { key: "profile:owner" } }, domains: [], params: {}, limits: {} },
    api: { permit: async () => ({ ok: true, key: "profile:owner", action_id: "a:1" }), ...api }, human: new Pacing({ fast: true }), ...extra });
  interpreter.allowSubmit = true;
  return { interpreter, browserCalls };
}

test("Threads phone follow asks for a permit and sends bounded search inputs to the phone queue", async () => {
  const calls = [];
  const { interpreter, browserCalls } = make({
    permit: async (...args) => { calls.push(["permit", ...args]); return { ok: true, key: "profile:owner", action_id: "follow:1" }; },
    phonePublish: async (payload) => { calls.push(["publish", payload]); return { status: "sent", job_id: 91,
      result: { followed_handles: [{ handle: "@ai_builder" }], follow_attempts: 1 } }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  interpreter.vars.item.topic = "AI tools";
  await interpreter.run([{ op: "threads_phone_follow", where: "phone", submit: true, device_id: 8,
    expected_handle: "@ai_kra_name", queries: ["{{item.topic}}", "ChatGPT"], count: 2, min_pause_seconds: 20, max_pause_seconds: 60,
    exclude_handles: ["@owner"], into: "follows", _ai_path: "steps[0]" }]);

  assert.equal(calls[0][0], "permit");
  assert.equal(calls[0][3], "threads_phone_follow");
  assert.deepEqual(calls[1], ["publish", { device_id: 8, platform: "threads", destination: "threads_follow",
    queries: ["AI tools", "ChatGPT"], count: 2, min_pause_seconds: 20, max_pause_seconds: 60, exclude_handles: ["@owner"],
    expected_handle: "@ai_kra_name", key: "profile:owner", action_id: "follow:1", step_path: "steps[0]" }]);
  assert.equal(interpreter.vars.follows.status, "sent");
  assert.deepEqual(browserCalls, []);
});

test("Threads phone bio supports the 150-codepoint limit and sends only the bio edit action", async () => {
  const calls = [];
  const { interpreter } = make({
    phonePublish: async (payload) => { calls.push(payload); return { status: "sent", job_id: 92, result: { bio_verified: true } }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  const bio = "😀".repeat(150);
  await interpreter.run([{ op: "threads_phone_bio", where: "phone", submit: true, device_id: 8, expected_handle: "@ai_kra_name", bio, into: "bio_result", _ai_path: "steps[1]" }]);
  assert.deepEqual(calls, [{ device_id: 8, platform: "threads", destination: "threads_profile_bio", bio,
    expected_handle: "@ai_kra_name", key: "profile:owner", action_id: "a:1", step_path: "steps[1]" }]);
  assert.equal(interpreter.vars.bio_result.status, "sent");
});

test("Threads phone profile actions reject unsafe input and remain unavailable in a dry run", async () => {
  let contacted = false;
  const { interpreter } = make({
    permit: async () => { contacted = true; return { ok: true }; },
    phonePublish: async () => { contacted = true; return { status: "sent" }; },
    phonePublishStatus: async () => { contacted = true; return { status: "sent" }; },
  });
  await assert.rejects(() => interpreter.run([{ op: "threads_phone_follow", where: "phone", submit: true, device_id: 8,
    queries: ["AI"], count: 11 }]), /Threads follow/);
  assert.equal(contacted, false);

  const dry = make({ phonePublish: async () => { contacted = true; }, phonePublishStatus: async () => { contacted = true; } }, { dry: true });
  await dry.interpreter.run([{ op: "threads_phone_bio", where: "phone", submit: true, device_id: 8, bio: "A useful AI bio" }]);
  assert.equal(contacted, false);
});

test("phone-only placement excludes Threads profile actions from the browser lane", () => {
  const program = { steps: [{ op: "threads_phone_follow", where: "phone" }, { op: "threads_phone_bio", where: "phone" }] };
  assert.equal(bound(program.steps[0]), false);
  assert.deepEqual(programPlaces(program), []);
});
