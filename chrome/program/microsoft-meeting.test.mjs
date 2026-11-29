import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function runtime(answer = { status: "scheduled" }) {
  const calls = [], log = [];
  const it = new Interpreter({ driver: { url: async () => "" }, program: { steps: [] },
    job: { type: "run", kind: "web", params: {}, limits: {} },
    api: { microsoftMeeting: async (payload) => { calls.push(payload); return answer; } },
    log: (message) => log.push(message) });
  it.submitBlocked = () => false;
  let permits = 0, submits = 0;
  it.permitted = async () => { permits++; it.permitKey = "lead-7"; it.permitActionId = "action-9"; return true; };
  it.submitting = async (_step, send) => { submits++; return send(); };
  return { calls, it, log, counts: () => ({ permits, submits }) };
}

test("Microsoft meeting writes carry permission and stable CRM item context", async () => {
  const { calls, it, counts } = runtime({ result: { status: "scheduled", join_url: "https://teams.test/join" } });
  await it.step({ op: "microsoft_meeting", action: "schedule", subject: "Intro", client_name: "A Client",
    client_email: "client@example.test", starts_at: "2026-12-01T10:00:00Z", ends_at: "2026-12-01T10:30:00Z",
    timezone: "Europe/Sofia", pipedrive_deal_id: "deal-3" });
  assert.deepEqual(counts(), { permits: 1, submits: 1 });
  assert.deepEqual(calls, [{ action: "schedule", subject: "Intro", client_name: "A Client", client_email: "client@example.test",
    starts_at: "2026-12-01T10:00:00Z", ends_at: "2026-12-01T10:30:00Z", timezone: "Europe/Sofia",
    pipedrive_deal_id: "deal-3", item_key: "lead-7", action_id: "action-9", step_path: "step:1|lead-7" }]);
  assert.equal(it.vars.meeting.status, "scheduled");
});

test("Microsoft meeting availability is a read and does not request a write permit", async () => {
  const { calls, it, counts } = runtime({ available: true, slots: [] });
  await it.step({ op: "microsoft_meeting", action: "availability", starts_at: "2026-12-01T10:00:00Z",
    ends_at: "2026-12-01T10:30:00Z", into: "availability" });
  assert.deepEqual(counts(), { permits: 0, submits: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "availability");
  assert.equal(calls[0].action_id, undefined);
  assert.equal(it.vars.availability.available, true);
});
