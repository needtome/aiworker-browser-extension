import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, Outbox } from "./outbox.mjs";

test("a stale handover report cannot settle and delete the next segment's report", async () => {
  const store = new MemoryStore(), delivered = [];
  const box = new Outbox({ store, post: async (_route, body) => {
    if (body.attempt === "old-attempt") { const error = new Error("stale executor"); error.status = 403; throw error; }
    delivered.push(body.attempt);
    return { ok: true };
  }, now: () => 1_000_000 });

  await store.put("r41-report", { type: "report", task_id: 7, run_id: 41, attempt: "old-attempt", segment: 1,
    body: { run_id: 41, attempt: "old-attempt", status: "handover" }, tries: 0, next_at: 0, at: 1_000_000 });
  await store.put("r41-g3-report", { type: "report", task_id: 7, run_id: 41, attempt: "later-attempt", segment: 3,
    body: { run_id: 41, attempt: "later-attempt", status: "ok" }, tries: 0, next_at: 0, at: 1_000_000 });

  await box.flush();

  assert.deepEqual(delivered, ["later-attempt"], "the stale attempt is refused, while the newer segment reaches the core");
  assert.deepEqual(await box.pending(), []);
});
