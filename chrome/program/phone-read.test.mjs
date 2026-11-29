import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const row = { url: "https://www.instagram.com/reel/abc", author: "creator", caption: "A useful recipe", views: 1200, likes: null, posted_at: null, duration_s: 31 };
const step = { op: "phone_read", where: "phone", device_id: 9, platform: "instagram", destination: "instagram_reels_search",
  query: "#topic", max_items: 15, max_minutes: 8, into: "items", _ai_path: "1", _p: "steps[0]" };

function make(api, extra = {}) {
  return new Interpreter({ driver: { url: async () => "", title: async () => "", isPaused: async () => false },
    job: { state: {}, domains: [], params: {}, limits: {} }, api, human: new Pacing({ fast: true }), ...extra });
}

test("phone_read queues without a permit and emits rows as collection items", async () => {
  const calls = [];
  const it = make({
    permit: async () => { throw new Error("read-only phone jobs must not request a permit"); },
    phoneRead: async (payload) => { calls.push(["read", payload]); return { status: "pending", job_id: 12 }; },
    phoneReadStatus: async (jobId) => { calls.push(["status", jobId]); return { status: "completed", job_id: jobId, rows: [row] }; },
  });
  await it.run([step]);
  assert.deepEqual(calls[0][1], { device_id: 9, destination: "instagram_reels_search", query: "#topic", max_items: 15, max_minutes: 8,
    pause_min_seconds: 2, pause_max_seconds: 8, step_path: "1" });
  assert.deepEqual(calls[1], ["status", 12]);
  assert.equal(it.vars.items.length, 1);
  assert.equal(it.vars.items[0].key, `${row.url}|${row.author}|${row.caption}`);
  assert.equal(it.vars.items[0].data.views, 1200);
  assert.equal(it.found, 1);
});

test("phone_read keeps waiting while the phone job is queued behind another job", async () => {
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  let clock = 1_000_000;
  let polls = 0;
  Date.now = () => clock;
  globalThis.setTimeout = (callback) => { callback(); return 0; };
  try {
    const it = make({
      phoneRead: async () => ({ status: "pending", phase: "queued", job_id: 18 }),
      phoneReadStatus: async () => {
        polls++;
        if (polls === 1) { clock += 14 * 60 * 1000; return { status: "pending", phase: "queued", job_id: 18 }; }
        return { status: "completed", job_id: 18, rows: [] };
      },
    });
    await it.run([step]);
    assert.equal(polls, 2);
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("phone_read forwards min_views and accepts an empty completed result", async () => {
  let payload;
  const it = make({ phoneRead: async (value) => { payload = value; return { status: "completed", job_id: 13, rows: [] }; }, phoneReadStatus: async () => { throw new Error("unexpected poll"); } });
  await it.run([{ ...step, min_views: 5000 }]);
  assert.equal(payload.min_views, 5000);
  assert.deepEqual(it.vars.items, []);
  assert.equal(it.warnings?.[0]?.kind, "instagram_reels_empty");
});

test("only an all-empty Instagram search run warns once; any Reel result clears the run-level warning", async () => {
  const emptyCalls = [];
  const allEmpty = make({ phoneRead: async (payload) => { emptyCalls.push(payload.query); return { status: "completed", rows: [] }; }, phoneReadStatus: async () => null });
  await allEmpty.run([{ ...step, query: "yoga" }, { ...step, query: "health" }]);
  assert.deepEqual(emptyCalls, ["yoga", "health"]);
  assert.equal(allEmpty.warnings?.filter((warning) => warning.kind === "instagram_reels_empty").length, 1);

  let request = 0;
  const mixed = make({ phoneRead: async () => ({ status: "completed", rows: request++ === 0 ? [] : [row] }), phoneReadStatus: async () => null });
  await mixed.run([{ ...step, query: "yoga" }, { ...step, query: "health" }]);
  assert.equal((mixed.warnings || []).some((warning) => warning.kind === "instagram_reels_empty"), false);
});

test("phone_read dispatches Instagram comment jobs with profile and recipe and does not require a search query", async () => {
  let payload;
  const commentStep = { ...step, destination: "instagram_comments_read", query: "", profile_url: "https://www.instagram.com/creator/",
    recipe: [{ op: "extract", fields: { comment_id: "comment_id" } }] };
  const it = make({ phoneRead: async value => { payload = value; return { status: "completed", rows: [] }; }, phoneReadStatus: async () => null });
  await it.run([commentStep]);
  assert.equal(payload.destination, "instagram_comments_read");
  assert.equal(payload.profile_url, commentStep.profile_url);
  assert.deepEqual(payload.recipe, commentStep.recipe);
  assert.equal("query" in payload, true);
});

test("phone_read preserves TikTok comment destination and post URL in the queued request", async () => {
  let payload;
  const tiktokStep = { ...step, destination: "tiktok_comments", query: "", post_url: "https://www.tiktok.com/@owner/video/123",
    recipe: [{ op: "extract", fields: { comment_id: "comment_id" } }] };
  const it = make({ phoneRead: async value => { payload = value; return { status: "completed", rows: [] }; }, phoneReadStatus: async () => null });
  await it.run([tiktokStep]);
  assert.equal(payload.destination, "tiktok_comments");
  assert.equal(payload.post_url, tiktokStep.post_url);
  assert.deepEqual(payload.recipe, tiktokStep.recipe);
});

test("phone_read raises the auth-required path with the Instagram account name", async () => {
  const it = make({ phoneRead: async () => ({ status: "failed", job_id: 14, code: "not_logged_in", error: "Instagram requires a signed-in account." }),
    phoneReadStatus: async () => { throw new Error("unexpected poll"); } });
  await assert.rejects(() => it.run([{ ...step, query: "@gloap.net_official" }]), (error) => error.code === "AUTH_REQUIRED"
    && error.message === "Instagram на телефоне: вы вышли из аккаунта gloap.net_official — нужен вход владельца");
});
