import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const approved = { key: "event:stable-key-841", url: "https://news.example/story/841", title: "Approved item",
  reply: "Owner-approved text", data: { caption: "Approved caption", media_id: "41", url: "https://news.example/story/841", title: "Approved item" } };

function publicationProgram(platform, destination) {
  return { steps: [{ op: "for_each", list: "events", as: "item", only_new: true, steps: [
    { op: "if", cond: { var: "item.url", truthy: true }, then: [
      { op: "decide", input: ["item"] },
      { op: "ai", into: "generated_caption", instruction: "Write the approved publication caption.", input: ["item"] },
      { op: "if", cond: { var: "d.action", eq: "send" }, then: [{ op: "phone_publish", where: "phone", submit: true,
        device_id: 9, platform, destination, media_id: "{{item.media_id}}", caption: "{{generated_caption}}", into: "published" }] },
    ] },
  ] }] };
}

async function runApproved(platform, destination, { alreadySent = false } = {}) {
  const permits = [], jobs = []; let aiCalls = 0;
  const interpreter = new Interpreter({
    driver: { url: async () => "", title: async () => "", isPaused: async () => false },
    job: { type: "send", state: {}, domains: [], params: {}, limits: {}, seen_keys: [approved.key] },
    program: publicationProgram(platform, destination), human: new Pacing({ fast: true }),
    api: {
      permit: async (...args) => { permits.push(args); return alreadySent ? { ok: false, reason: "already sent" } : { ok: true, key: approved.key, action_id: "permit-1" }; },
      phonePublish: async (body) => { jobs.push(body); return { status: "sent", job_id: 71, result: { post_confirmed: true } }; },
      phonePublishStatus: async () => { throw new Error("unexpected status poll"); },
      ai: async () => { aiCalls += 1; return { text: "Generated approved caption" }; },
    },
  });
  await interpreter.sendApproved([approved]);
  await interpreter.settle();
  return { interpreter, permits, jobs, aiCalls };
}

test("approved sends re-enter each supported phone publication branch without judging again", async (t) => {
  for (const [task, platform, destination] of [[841, "threads", "threads_post"], [330, "tiktok", "tiktok_video"], [305, "instagram", "instagram_reel"]]) {
    await t.test(`task ${task}`, async () => {
      const { interpreter, permits, jobs, aiCalls } = await runApproved(platform, destination);
      assert.equal(permits.length, 1, "the normal submission permit is requested once");
      assert.equal(permits[0][0], approved.key, "permit keeps the approved item key");
      assert.equal(jobs.length, 1, "one phone publish job is queued");
      assert.equal(jobs[0].key, approved.key);
      assert.equal(jobs[0].platform, platform);
      assert.equal(jobs[0].destination, destination);
      assert.equal(jobs[0].caption, "Generated approved caption", "the main branch's AI and publication steps still run");
      assert.equal(aiCalls, 1);
      assert.equal(interpreter.decided, 0, "the approved item does not call decide again");
      assert.equal(interpreter.sent.length, 1);
      assert.equal(interpreter.sent[0].key, approved.key);
    });
  }
});

test("an item already sent is rejected by the existing permit and never queues a second phone job", async () => {
  const { permits, jobs } = await runApproved("threads", "threads_post", { alreadySent: true });
  assert.equal(permits.length, 1);
  assert.equal(permits[0][0], approved.key);
  assert.equal(jobs.length, 0);
});

test("tasks without respond and without an unambiguous main send branch stay blocked", async () => {
  const interpreter = new Interpreter({ driver: {}, job: { state: {}, params: {} }, program: { steps: [] }, api: {} });
  await assert.rejects(interpreter.sendApproved([approved]), /нет безопасного пути отправки/);
});
