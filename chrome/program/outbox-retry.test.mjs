import test from "node:test";
import assert from "node:assert/strict";
import { Outbox, MemoryStore } from "./outbox.mjs";

test("a retryable 503 keeps a finished report until the core accepts it", async () => {
  let now = 2_000_000, accept = false, calls = 0;
  const post = async () => {
    calls++;
    if (!accept) { const error = new Error("503 busy"); error.status = 503; throw error; }
    return { ok: true };
  };
  const box = new Outbox({ store: new MemoryStore(), post, now: () => now, backoff: [1000] });
  const delivery = box.forRun({ task_id: 7, run_id: 41, attempt: "attempt-1" });

  assert.equal(await delivery.report({ run_id: 41, status: "ok" }), false);
  assert.equal((await box.pending())[0].tries, 1);
  accept = true; now += 1001;
  await box.flush();

  assert.equal(calls, 2);
  assert.deepEqual(await box.pending(), []);
});

test("a failed-send detail is carried unchanged through the durable sent event", async () => {
  const store = new MemoryStore();
  let body = null;
  const box = new Outbox({ store, post: async (_route, payload) => { body = payload; return { ok: true }; } });
  const journal = box.forRun({ task_id: 7, run_id: 42, attempt: "attempt-detail" });
  const detail = { reason: "Проект закрыт, ставка не отправлялась.", step: { index: 18, op: "stop" }, snapshot: { url: "https://projects.example/8", status: "Closed" } };

  await journal.sent({ seq: 3, key: "project-8", outcome: "not_sent", error: detail.reason, detail });
  await box.flush();

  assert.deepEqual(body.detail, detail);
  assert.equal(body.outcome, "not_sent");
});
