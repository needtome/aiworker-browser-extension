import test from "node:test";
import assert from "node:assert/strict";
import { gateCommentRows } from "./comment-gate.mjs";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("comment age gate keeps only comments inside the configured window and retains skipped rows for seen tracking", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  const rows = gateCommentRows([
    { key: "recent", created_at: "2026-11-19T12:00:00Z" },
    { key: "old", created_at: "2026-10-01T12:00:00Z" },
    { key: "unknown" },
  ], 30, now);
  assert.deepEqual(rows.map((row) => row.collect_status), ["eligible", "skip", "skip"]);
  assert.deepEqual(rows.map((row) => row.collect_skip_reason), ["", "too_old", "unknown_age"]);
  assert.equal(rows[1].key, "old");
});

test("comment owner-reply gate suppresses a recent thread without judging it", () => {
  const now = Date.parse("2026-11-20T12:00:00Z");
  const rows = gateCommentRows([
    { key: "answered-flag", created_at: "2026-11-19T12:00:00Z", owner_replied: true },
    { key: "answered-author", created_at: "2026-11-19T12:00:00Z", owner_reply_authors: "reader, MyChannel" },
  ], 30, now, "@mychannel");
  assert.deepEqual(rows.map((row) => row.collect_status), ["skip", "skip"]);
  assert.deepEqual(rows.map((row) => row.collect_skip_reason), ["owner_replied", "owner_replied"]);
});

test("for_each skips gated comments while remembering their keys", async () => {
  const judged = [];
  const rows = [
    { key: "old-comment", created_at: "2026-01-01T00:00:00Z" },
    { key: "fresh-comment", created_at: "2026-11-20T11:00:00Z" },
    { key: "already-answered", created_at: "2026-11-20T11:00:00Z", skip_reason: "owner_replied" },
  ];
  const program = { steps: [
    { op: "comment_gate", list: "comments", max_age_days: 30 },
    { op: "for_each", list: "comments", as: "item", only_new: true, steps: [{ op: "decide", input: ["item"] }] },
  ] };
  const interpreter = new Interpreter({ driver: {}, program, job: { params: {}, state: { comments: rows }, limits: { actions: 10 } },
    api: { decide: async ({ key }) => { judged.push(key); return { action: "skip", score: 0, reason: "test" }; } }, human: new Pacing({ fast: true }), log: () => {} });

  await interpreter.run(program.steps);

  assert.deepEqual(judged, ["fresh-comment"]);
  assert.ok(interpreter.seen.has("old-comment"));
  assert.ok(interpreter.seen.has("already-answered"));
  assert.ok(interpreter.skippedKeys.has("old-comment"));
  assert.ok(interpreter.skippedKeys.has("already-answered"));
});
