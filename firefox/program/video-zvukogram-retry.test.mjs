import test from "node:test";
import assert from "node:assert/strict";
import { pollZvukogramResult, synthesizeZvukogram, zvukogramReason } from "./video.mjs";

test("Zvukogram resumes the persisted async ID after poll timeout without creating a second voiceover", async () => {
  const vars = {}, reports = [], requests = [];
  let jobId = null, resultPolls = 0, fakeNow = 0;
  const interpreter = {
    secrets: { ZVUKOGRAM_EMAIL: "voice@example.test" }, vars,
    api: { file: async ({ runtime_report }) => {
      reports.push(runtime_report.action);
      if (runtime_report.action === "speech_job_get") return { hit: jobId !== null, state: jobId ? "queued" : undefined, job_id: jobId };
      if (runtime_report.action === "speech_job_begin") return { ok: true };
      if (runtime_report.action === "speech_job_put") { jobId = runtime_report.job_id; return { ok: true }; }
      return { ok: true };
    } },
    apiRequest: async request => {
      requests.push(request);
      if (request.url.endsWith("api/longtext")) vars[request.into] = { status: 0, id: "4153594" };
      else {
        resultPolls++;
        if (resultPolls <= 3) throw new Error("request timeout");
        fakeNow += 1300; // delayed fake network response
        vars[request.into] = resultPolls < 5 ? { status: 0, id: "4153594" } : { status: 1, id: "4153594", file: "https://zvukogram.com/result.mp3", cost: 1 };
      }
    },
  };
  const args = { interpreter, settings: { voice: "Joanna", speed: 1 }, text: "news ".repeat(300), workspace: {}, index: 0, cacheKey: "a".repeat(64), sleep: async ms => { fakeNow += ms; } };
  await assert.rejects(synthesizeZvukogram(args), /не удался после 3 попыток/);
  assert.equal(jobId, "4153594", "the accepted remote job ID survives a failed run");
  const result = await synthesizeZvukogram(args);
  assert.equal(result.response.status, 1);
  assert.equal(jobId, "4153594");
  assert.equal(requests.filter(request => request.url.endsWith("api/longtext")).length, 1);
  assert.equal(requests.filter(request => request.url.endsWith("api/result")).length, 5);
  assert.match(requests[0].url, /api\/longtext$/);
  assert.equal(requests[0].timeout, 60);
  assert.ok(fakeNow >= 14600);
  assert.deepEqual(reports, ["speech_job_get", "speech_job_begin", "speech_job_put", "speech_job_get"]);
});

test("an unacknowledged generation POST is not repeated on the next run", async () => {
  let state = null, createCalls = 0;
  const interpreter = {
    secrets: { ZVUKOGRAM_EMAIL: "voice@example.test" }, vars: {},
    api: { file: async ({ runtime_report }) => {
      if (runtime_report.action === "speech_job_get") return state ? { hit: true, state } : { hit: false };
      if (runtime_report.action === "speech_job_begin") { state = "submitting"; return { ok: true }; }
      return { ok: true };
    } },
    apiRequest: async () => { createCalls++; throw new Error("request timeout"); },
  };
  const args = { interpreter, settings: { voice: "Joanna", speed: 1 }, text: "news", workspace: {}, index: 0, cacheKey: "b".repeat(64), sleep: async () => {} };
  await assert.rejects(synthesizeZvukogram(args), /не получено подтверждение создания озвучки/);
  await assert.rejects(synthesizeZvukogram(args), /мог быть принят.*повтор запрещён/);
  assert.equal(createCalls, 1);
});

test("Zvukogram async polling survives a slow HTTP provider response without resubmitting generation", async () => {
  let now = 0, calls = 0;
  const delays = [];
  const result = await pollZvukogramResult({ id: "job-42", status: 0 }, async id => {
    assert.equal(id, "job-42");
    calls++;
    // Simulate slow HTTP response times on the read-only /result endpoint.
    now += 1700;
    return calls < 3 ? { id, status: 0 } : { id, status: 1, file: "https://zvukogram.com/audio.mp3" };
  }, { chars: 2400, now: () => now, sleep: async ms => { delays.push(ms); now += ms; } });
  assert.equal(result.status, 1);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 4000, 8000]);
});

test("Zvukogram polling retries only bounded safe reads and reports a clear terminal error", async () => {
  let now = 0, calls = 0;
  const delays = [];
  await assert.rejects(pollZvukogramResult({ id: "job-timeout", status: 0 }, async () => {
    calls++;
    throw new Error("request timeout");
  }, { chars: 10, now: () => now, sleep: async ms => { delays.push(ms); now += ms; } }), /опрос результата озвучки job-timeout не удался после 3 попыток/);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 4000, 8000]);
});

test("Zvukogram polling deadline grows with text length and is bounded at 30 minutes", async () => {
  let now = 0;
  await assert.rejects(pollZvukogramResult({ id: "job-pending", status: 0 }, async () => ({ id: "job-pending", status: 0 }), {
    chars: 2_000_000, now: () => now, sleep: async ms => { now += ms; },
  }), /не завершилась за 30 мин/);
  assert.equal(now, 30 * 60_000);
});

test("Zvukogram service failure clears the saved job and exposes its reason", async () => {
  const vars = {}, reports = [];
  let savedJobId = null;
  const interpreter = {
    secrets: { ZVUKOGRAM_EMAIL: "voice@example.test" }, vars,
    api: { file: async ({ runtime_report }) => {
      reports.push(runtime_report.action);
      if (runtime_report.action === "speech_job_get") return { hit: savedJobId !== null, job_id: savedJobId };
      if (runtime_report.action === "speech_job_begin") return { ok: true };
      if (runtime_report.action === "speech_job_put") { savedJobId = runtime_report.job_id; return { ok: true }; }
      if (runtime_report.action === "speech_job_clear") { savedJobId = null; return { ok: true }; }
      return { ok: true };
    } },
    apiRequest: async request => {
      vars[request.into] = request.url.endsWith("api/longtext")
        ? { status: 0, id: "failed-job" }
        : { status: -1, id: "failed-job", error: "Voice limit reached" };
    },
  };
  const result = await synthesizeZvukogram({ interpreter, settings: { voice: "Joanna", speed: 1 }, text: "news", workspace: {}, index: 0, cacheKey: "c".repeat(64), sleep: async () => {} });
  assert.equal(result.response.status, -1);
  assert.equal(zvukogramReason(result.response), "Voice limit reached");
  assert.equal(savedJobId, null);
  assert.deepEqual(reports, ["speech_job_get", "speech_job_begin", "speech_job_put", "speech_job_clear"]);
});

test("the service reason is short and single-line", () => {
  assert.equal(zvukogramReason({ error: "  Голос\n не найден  " }), "Голос не найден");
  assert.equal(zvukogramReason({}), "");
});

test("longtext accepted with status 1 and no file keeps polling until the file appears (18.11.2026)", async () => {
  const { pollZvukogramResult } = await import("./video.mjs");
  const replies = [{ id: "7", status: 1, parts: 20, parts_done: 5 }, { id: "7", status: 1, file: "https://zvukogram.com/x.mp3", parts: 20, parts_done: 20 }];
  let calls = 0;
  const result = await pollZvukogramResult({ id: "7", status: 1, parts: 20, parts_done: 0 }, async () => replies[calls++], { chars: 1400, sleep: async () => {}, now: () => 0 });
  assert.equal(calls, 2);
  assert.equal(result.file, "https://zvukogram.com/x.mp3");
});
