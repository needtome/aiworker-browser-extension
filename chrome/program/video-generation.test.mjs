import test from "node:test";
import assert from "node:assert/strict";
import { runVideoGeneration, VIDEO_PRICES_USD_SEC } from "./video-generation.mjs";

const MODEL = { kling: "kling-2.6", gemini: "gemini-omni-1.2-flash", runway: "gen4_turbo", minimax: "MiniMax-Hailuo-2.3-Fast", fal: "fal-ai/minimax/hailuo-3.0/standard", replicate: "owner/video-model" };
const base = (provider = "fal") => ({ provider, model: MODEL[provider], prompt: "A lighthouse at sunrise", duration: 10, aspect: "9:16", max_cost_usd: 2, into: "clip" });
const fakeInterpreter = () => ({ secrets: {}, vars: {}, api: { file: async payload => ({ url: `private://${payload.name}` }) }, log() {} });
const fakeResponse = (status, payload = {}, headers = {}, bytes = new Uint8Array()) => ({ status, ok: status >= 200 && status < 300,
  headers: { get: name => headers[name] || headers[name.toLowerCase()] || null }, json: async () => payload, arrayBuffer: async () => bytes.buffer });

test("price estimates are bounded before submit", async () => {
  const i = fakeInterpreter(); let called = false;
  await assert.rejects(runVideoGeneration(i, { ...base("runway"), max_cost_usd: 0.1 }, { submit: async () => { called = true; }, downloadImpl: async () => ({ bytes: new Uint8Array([1]) }) }), /exceeds this run cap/);
  assert.equal(called, false);
  assert.equal(VIDEO_PRICES_USD_SEC["runway:gen4_turbo"] * 10, 0.5);
});

for (const provider of ["kling", "gemini", "runway", "minimax", "fal"]) {
  test(`${provider} async video result is stored privately and exposed as output`, async () => {
    const i = fakeInterpreter();
    const urls = { kling: "https://media.klingai.com/result.mp4", gemini: "https://storage.googleapis.com/result.mp4", runway: "https://assets.runwayml.com/result.mp4", minimax: "https://cdn.hailuoai.com/result.mp4", fal: "https://media.fal.media/result.mp4" };
    const out = await runVideoGeneration(i, base(provider), {
      submit: async request => ({ job_id: `${provider}-job`, video_url: urls[provider], cost_usd: 0.41, request }),
      downloadImpl: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: "video/mp4" }),
    });
    assert.equal(out.video_url.startsWith("private://"), true);
    assert.equal(out.provider_job_id, `${provider}-job`);
    assert.equal(out.cost_usd, 0.41);
    assert.equal(i.vars.clip.video_url, out.video_url);
  });
}
test("Replicate generation refuses an unknown per-second model price before billable submit", async () => {
  const i = fakeInterpreter(); let called = false;
  await assert.rejects(runVideoGeneration(i, base("replicate"), { submit: async () => { called = true; } }), /No configured price estimate/);
  assert.equal(called, false);
});

test("catalog fal default model has a configured estimate before submission", async () => {
  const model = "fal-ai/minimax/hailuo-3.0/standard";
  assert.equal(VIDEO_PRICES_USD_SEC[`fal:${model}`], 0.08);
  const i = fakeInterpreter(); let submitted = false;
  await runVideoGeneration(i, { ...base("fal"), model }, { submit: async () => { submitted = true; return { job_id: "priced", video_url: "https://media.fal.media/out.mp4" }; },
    downloadImpl: async () => ({ bytes: new Uint8Array([1]) }) });
  assert.equal(submitted, true);
});

test("unavailable Vertex Veo option has no price path and fails before provider HTTP", async () => {
  const i = fakeInterpreter(); i.secrets.GEMINI_API_KEY = "test"; let requests = 0;
  await assert.rejects(runVideoGeneration(i, { ...base("gemini"), model: "veo-3.1-fast-generate-001" }, { fetchImpl: async () => { requests++; } }), /No configured price estimate/);
  assert.equal(requests, 0);
});

test("Gemini request passes selected controls and extracts video data from REST model_output steps", async () => {
  const i = fakeInterpreter(); i.secrets.GEMINI_API_KEY = "test"; let time = 0, submittedBody;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") { submittedBody = JSON.parse(init.body); return { ok: true, json: async () => ({ id: "gemini-steps-job" }) }; }
    return { ok: true, json: async () => ({ status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: Buffer.from("mp4bytes").toString("base64") }] }] }) };
  };
  const out = await runVideoGeneration(i, { ...base("gemini"), duration: 12, aspect: "9:16" }, { fetchImpl, nowImpl: () => time,
    sleepImpl: async ms => { time += ms; }, downloadImpl: async () => { throw new Error("inline model_output must not download"); } });
  assert.deepEqual(submittedBody.response_format, { type: "video", duration: "12s", aspect_ratio: "9:16" });
  assert.equal(out.provider_job_id, "gemini-steps-job");
});

test("Runway image-to-video maps UI ratios to pinned API ratios", async () => {
  const i = fakeInterpreter(); i.secrets.RUNWAY_API_KEY = "test"; let time = 0, body;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === "POST") { body = JSON.parse(init.body); return { ok: true, json: async () => ({ id: "497f6eca-6276-4993-bfeb-53cbbbba6f08" }) }; }
    return { ok: true, json: async () => ({ status: "SUCCEEDED", output: ["https://assets.runwayml.com/result.mp4"] }) };
  };
  await runVideoGeneration(i, { ...base("runway"), reference_images: ["https://example.com/ref.jpg"], aspect: "9:16" }, { fetchImpl,
    nowImpl: () => time, sleepImpl: async ms => { time += ms; }, downloadImpl: async () => ({ bytes: new Uint8Array([1]) }) });
  assert.equal(body.ratio, "768:1280");
});

test("Kling image-to-video builds the documented contents first_frame payload", async () => {
  const i = fakeInterpreter(); i.secrets.KLING_API_KEY = "test"; let time = 0, body;
  const fetchImpl = async (_url, init = {}) => {
    if (init.method === "POST") { body = JSON.parse(init.body); return { ok: true, json: async () => ({ code: 0, data: { id: "kling-image-job" } }) }; }
    return { ok: true, json: async () => ({ code: 0, data: [{ status: "succeeded", outputs: [{ type: "video", url: "https://media.klingai.com/result.mp4" }] }] }) };
  };
  await runVideoGeneration(i, { ...base("kling"), reference_images: ["https://example.com/ref.jpg"] }, { fetchImpl,
    nowImpl: () => time, sleepImpl: async ms => { time += ms; }, downloadImpl: async () => ({ bytes: new Uint8Array([1]) }) });
  assert.deepEqual(body.contents, [{ type: "text", text: "A lighthouse at sunrise" }, { type: "image", image_url: "https://example.com/ref.jpg", role: "first_frame" }]);
  assert.equal("image" in body, false);
});

test("provider failure is surfaced without submitting a fallback", async () => {
  const i = fakeInterpreter(); let submits = 0;
  await assert.rejects(runVideoGeneration(i, base("fal"), { submit: async () => { submits++; throw new Error("provider failed"); } }), /provider failed/);
  assert.equal(submits, 1);
});

test("video jobs refuse shared platform keys when the client's own key is missing", async () => {
  const i = fakeInterpreter(); i.job = { shared_keys: { FAL_KEY: { value: "platform-key", host: "queue.fal.run", hosts: ["queue.fal.run"], budget: 10 } } };
  let calls = 0;
  await assert.rejects(runVideoGeneration(i, base("fal"), { fetchImpl: async () => { calls++; } }), /client's own key.*platform keys are disabled/);
  assert.equal(calls, 0);
});

test("fal submits, polls to completion, and stops on provider failure", async () => {
  const i = fakeInterpreter(); i.secrets.FAL_KEY = "test-fal-key";
  let time = 0, polls = 0;
  const fetchImpl = async (url, options = {}) => {
    if (url === "https://queue.fal.run/fal-ai/minimax/hailuo-3.0/standard") return { ok: true, json: async () => ({ request_id: "j1", status_url: "https://queue.fal.run/status/j1", response_url: "https://queue.fal.run/result/j1" }) };
    if (String(url).includes("/status/")) { polls++; return { ok: true, json: async () => ({ status: polls === 1 ? "IN_PROGRESS" : "COMPLETED" }) }; }
    if (String(url).includes("/result/")) return { ok: true, json: async () => ({ video: { url: "https://media.fal.media/clip.mp4" } }) };
    throw new Error(`unexpected fake URL ${url}`);
  };
  const out = await runVideoGeneration(i, base("fal"), { fetchImpl, nowImpl: () => time, sleepImpl: async ms => { time += ms; }, downloadImpl: async () => ({ bytes: new Uint8Array([1]), mime: "video/mp4" }) });
  assert.equal(out.provider_job_id, "j1"); assert.equal(polls, 2);
  let failedPolls = 0;
  await assert.rejects(runVideoGeneration(i, base("fal"), { fetchImpl: async url => {
    if (String(url).includes("status")) { failedPolls++; return { ok: true, json: async () => ({ status: "FAILED" }) }; }
    return { ok: true, json: async () => ({ request_id: "j2", status_url: "https://queue.fal.run/status/j2", response_url: "https://queue.fal.run/result/j2" }) };
  }, nowImpl: () => 0, sleepImpl: async () => {}, downloadImpl: async () => ({ bytes: new Uint8Array([1]) }) }), /generation failed/);
  assert.equal(failedPolls, 1);
});

for (const provider of ["kling", "gemini", "runway", "minimax"]) {
  test(`${provider} uses its submit and poll HTTP contract`, async () => {
    const i = fakeInterpreter(); let time = 0, calls = 0;
    const secret = { kling: "KLING_API_KEY", gemini: "GEMINI_API_KEY", runway: "RUNWAY_API_KEY", minimax: "MINIMAX_API_KEY" }[provider];
    i.secrets[secret] = "test-provider-key";
    const outputUrl = { kling: "https://media.klingai.com/result.mp4", gemini: "https://storage.googleapis.com/result.mp4", runway: "https://assets.runwayml.com/result.mp4", minimax: "https://cdn.hailuoai.com/result.mp4" }[provider];
    const fetchImpl = async (url, init = {}) => {
      calls++;
      if (provider === "runway" && init.method === "POST") return { ok: true, json: async () => ({ id: "497f6eca-6276-4993-bfeb-53cbbbba6f08" }) };
      if (provider === "runway") return { ok: true, json: async () => ({ status: "SUCCEEDED", output: [outputUrl] }) };
      if (provider === "kling" && init.method === "POST") return { ok: true, json: async () => ({ code: 0, data: { id: "kling-job" } }) };
      if (provider === "kling") return { ok: true, json: async () => ({ code: 0, data: [{ id: "kling-job", status: "succeeded", outputs: [{ type: "video", url: outputUrl }] }] }) };
      if (provider === "gemini" && init.method === "POST") return { ok: true, json: async () => ({ id: "gemini-job" }) };
      if (provider === "gemini") return { ok: true, json: async () => ({ status: "completed", video: { uri: outputUrl } }) };
      if (provider === "minimax" && url.endsWith("/video_generation")) return { ok: true, json: async () => ({ task_id: "minimax-job" }) };
      if (provider === "minimax") return { ok: true, json: async () => ({ status: "success", video_url: outputUrl }) };
      throw new Error(`unexpected fake provider request: ${url}`);
    };
    const out = await runVideoGeneration(i, base(provider), { fetchImpl, nowImpl: () => time, sleepImpl: async ms => { time += ms; },
      downloadImpl: async () => ({ bytes: new Uint8Array([1, 2]), mime: "video/mp4" }) });
    assert.equal(out.video_url.startsWith("private://"), true);
    assert.ok(out.provider_job_id);
    assert.equal(calls, 2);
  });
  test(`${provider} provider failure stops without a fallback call`, async () => {
    const i = fakeInterpreter(); let time = 0, calls = 0;
    const secret = { kling: "KLING_API_KEY", gemini: "GEMINI_API_KEY", runway: "RUNWAY_API_KEY", minimax: "MINIMAX_API_KEY" }[provider]; i.secrets[secret] = "test-provider-key";
    const fetchImpl = async (url, init = {}) => {
      calls++;
      if (provider === "runway" && init.method === "POST") return { ok: true, json: async () => ({ id: "497f6eca-6276-4993-bfeb-53cbbbba6f08" }) };
      if (provider === "runway") return { ok: true, json: async () => ({ status: "FAILED" }) };
      if (provider === "kling" && init.method === "POST") return { ok: true, json: async () => ({ code: 0, data: { id: "kling-job" } }) };
      if (provider === "kling") return { ok: true, json: async () => ({ code: 0, data: [{ id: "kling-job", status: "failed" }] }) };
      if (provider === "gemini" && init.method === "POST") return { ok: true, json: async () => ({ id: "gemini-job" }) };
      if (provider === "gemini") return { ok: true, json: async () => ({ status: "failed" }) };
      if (provider === "minimax" && url.endsWith("/video_generation")) return { ok: true, json: async () => ({ task_id: "minimax-job" }) };
      if (provider === "minimax") return { ok: true, json: async () => ({ status: "failed" }) };
      throw new Error(`unexpected fake provider request: ${url}`);
    };
    await assert.rejects(runVideoGeneration(i, base(provider), { fetchImpl, nowImpl: () => time, sleepImpl: async ms => { time += ms; } }), /generation failed/);
    assert.equal(calls, 2);
  });
}

test("CoreMind defaults to the platform key, uploads image refs, uses exact output index and reads actual ledger cost", async () => {
  const i = fakeInterpreter(); i.secrets.COREMIND_API_KEY = "cmk_client-disabled-key"; i.secrets.COREMIND_PLATFORM_API_KEY = "cmk_platform-test-key";
  i.job = { task_id: 1995, run_id: 27 }; i.currentStep = { path: "steps.0" }; let time = 0, polls = 0, submitted, estimateBody, downloadPath, putHeaders;
  const fetchImpl = async (url, init = {}) => {
    if (url.startsWith("https://storage.coremind.test/")) {
      putHeaders = init.headers; assert.equal(init.method, "PUT"); assert.equal("Authorization" in init.headers, false);
      assert.deepEqual(init.headers, { "Content-Type": "image/png", "Content-Length": "3", "If-None-Match": "*" });
      return fakeResponse(200);
    }
    assert.equal(init.headers.Authorization, "Bearer cmk_platform-test-key");
    if (url.endsWith("/whoami")) return fakeResponse(200, { sandbox: false });
    if (url.endsWith("/me")) return fakeResponse(200, { plan: { id: "CREATOR" }, free_quotas: [] });
    if (url.endsWith("/models?type=video")) return fakeResponse(200, { data: [{ id: "core-video", type: "video", constraints: { image_input: "required", min_reference_images: 1, max_reference_images: 1, duration_min: 1, duration_max: 30, aspect_ratios: ["9:16"], resolutions: ["720p"], has_sound: true, requires_prompt: true, prompt_limit: 1200, prompt_min: 1 } }] });
    if (url.endsWith("/uploads")) {
      assert.deepEqual(JSON.parse(init.body), { kind: "image", content_type: "image/png", content_length: 3 });
      return fakeResponse(200, { url: "https://storage.coremind.test/upload/one", headers: { "Content-Type": "image/png", "Content-Length": "3", "If-None-Match": "*" }, reference: "private-image-ref", proxy_path: "/v1/uploads/private-image-ref", expires_at: "2026-11-26T12:00:00Z" });
    }
    if (url.endsWith("/pricing/estimate")) {
      estimateBody = JSON.parse(init.body); assert.equal(estimateBody.duration, 8);
      return fakeResponse(200, { type: "video", model_id: "core-video", currency: "credits", price_cc: 2400, breakdown: { variant: null, units: 8, surcharge_cc: 0 } });
    }
    if (url.endsWith("/generations")) {
      submitted = JSON.parse(init.body); assert.equal("promo_mode" in submitted, false);
      assert.match(init.headers["Idempotency-Key"], /^aiworker-[a-f0-9]{64}$/);
      return fakeResponse(202, { generation: { id: "core-job-1", status: "QUEUED" } });
    }
    if (url.endsWith("/generations/core-job-1")) {
      polls++;
      if (polls === 1) return fakeResponse(429, { error: { code: "rate_limited" } }, { "Retry-After": "2" });
      return fakeResponse(200, { generation: { id: "core-job-1", type: "video", status: "DONE", sandbox: false, cost_cc: 2400, output_urls: { video: ["https://api.coremind.ru/v1/generations/core-job-1/outputs/video/7"] } } });
    }
    if (url.endsWith("/billing/transactions?limit=100")) return fakeResponse(200, { data: [
      { id: "tx-spend", type: "spend", amount_cc: -2400, generation_id: "core-job-1" },
      { id: "tx-refund", type: "refund", amount_cc: 200, generation_id: "core-job-1" },
    ], next_cursor: null });
    if (url.endsWith("/generations/core-job-1/outputs/video/7")) { downloadPath = url; return fakeResponse(200, {}, { "Content-Type": "video/mp4" }, new Uint8Array([0, 1, 2])); }
    throw new Error(`unexpected CoreMind fake request ${url}`);
  };
  const out = await runVideoGeneration(i, { provider: "coremind", coremind_model: "core-video", prompt: "A lighthouse at sunrise", reference_images: ["https://images.example.test/ref.png"], duration: 8, aspect: "9:16", resolution: "720p", audio: true, into: "clip" },
    { fetchImpl, nowImpl: () => time, sleepImpl: async ms => { time += ms; }, readCoreMindReferenceImpl: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: "image/png" }) });
  assert.equal(submitted.type, "video"); assert.deepEqual(submitted.image_urls, ["private-image-ref"]); assert.deepEqual(estimateBody, { type: "video", model: "core-video", prompt: "A lighthouse at sunrise", duration: 8, aspect: "9:16", resolution: "720p", image_urls: ["private-image-ref"], sound: true });
  assert.equal(polls, 2); assert.equal(time, 7000); assert.ok(downloadPath); assert.equal(putHeaders["If-None-Match"], "*");
  assert.equal(out.provider, "coremind"); assert.equal(out.key_source, "platform"); assert.equal(out.coremind_cost_cc, 2200); assert.equal(out.cost_basis, "billing_transaction");
  assert.equal(downloadPath.endsWith("/outputs/video/7"), true);
  assert.equal(out.video_url.startsWith("private://"), true); assert.equal(i.videoUsage[0].key_source, "platform");
});

test("CoreMind compares its exact USD quote to the step cap before submitting a generation", async () => {
  const i = fakeInterpreter(); i.secrets.COREMIND_PLATFORM_API_KEY = "cmk_platform-test-key";
  let generationSubmitted = false;
  const fetchImpl = async (url) => {
    if (url.endsWith("/whoami")) return fakeResponse(200, { sandbox: false });
    if (url.endsWith("/me")) return fakeResponse(200, { plan: { id: "CREATOR" }, free_quotas: [] });
    if (url.endsWith("/models?type=video")) return fakeResponse(200, { data: [{ id: "core-video", type: "video", constraints: {
      image_input: "none", duration_min: 1, duration_max: 30, aspect_ratios: ["9:16"], resolutions: ["720p"], requires_prompt: true,
    } }] });
    if (url.endsWith("/pricing/estimate")) return fakeResponse(200, { type: "video", model_id: "core-video", currency: "credits", price_cc: 100000,
      breakdown: { variant: null, units: 10, surcharge_cc: 0 } });
    if (url.endsWith("/generations")) { generationSubmitted = true; return fakeResponse(202, { generation: { id: "should-not-start" } }); }
    throw new Error(`unexpected request: ${url}`);
  };

  await assert.rejects(runVideoGeneration(i, { ...base("coremind"), model: "core-video", max_cost_usd: 1 }, { fetchImpl }), /exceeds this run cap/);
  assert.equal(generationSubmitted, false);
});

test("CoreMind sandbox video uses the platform key without promo mode and exposes no token charge", async () => {
  const i = fakeInterpreter(); i.secrets.COREMIND_CLIENT_KEY_ENABLED = "1"; i.secrets.COREMIND_API_KEY = "cmk_sandbox-client-key"; i.secrets.COREMIND_PLATFORM_API_KEY = "cmk_sandbox-test-key"; let submitted;
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.Authorization, "Bearer cmk_sandbox-test-key");
    if (url.endsWith("/whoami")) return fakeResponse(200, { sandbox: true });
    if (url.endsWith("/me")) return fakeResponse(200, { plan: { id: "SANDBOX" }, free_quotas: [{ type: "video", model: "core-video", remaining: 99 }] });
    if (url.endsWith("/models?type=video")) return fakeResponse(200, { data: [{ id: "core-video", type: "video", constraints: { duration_min: 1, duration_max: 30 } }] });
    if (url.endsWith("/pricing/estimate")) return fakeResponse(200, { type: "video", model_id: "core-video", currency: "credits", price_cc: 3000, breakdown: { variant: null, units: 3, surcharge_cc: 0 } });
    if (url.endsWith("/generations")) { submitted = JSON.parse(init.body); return fakeResponse(202, { generation: { id: "sandbox-job", type: "video", status: "DONE", sandbox: true, cost_cc: 3000, output_urls: { video: ["https://api.coremind.ru/v1/generations/sandbox-job/outputs/video/0"] } } }); }
    if (url.endsWith("/generations/sandbox-job/outputs/video/0")) return fakeResponse(200, {}, { "Content-Type": "video/mp4" }, new Uint8Array([1]));
    throw new Error(`unexpected CoreMind sandbox fake request ${url}`);
  };
  const out = await runVideoGeneration(i, { provider: "coremind", model: "core-video", prompt: "A red kite", duration: 3, into: "clip" }, { fetchImpl });
  assert.equal("promo_mode" in submitted, false); assert.equal(out.sandbox, true); assert.equal(out.key_source, "platform");
  assert.equal(i.videoUsage[0].sandbox, true); assert.equal(i.videoUsage[0].cost_basis, "sandbox_quote");
});

test("CoreMind re-reads FAILED generations because the record can recover to DONE", async () => {
  const i = fakeInterpreter(); i.secrets.COREMIND_CLIENT_KEY_ENABLED = "1"; i.secrets.COREMIND_API_KEY = "cmk_unused-client-key"; i.secrets.COREMIND_PLATFORM_API_KEY = "cmk_recover-test-key";
  let time = 0, reads = 0;
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("/whoami")) return fakeResponse(200, { sandbox: false });
    if (url.endsWith("/me")) return fakeResponse(200, { free_quotas: [] });
    if (url.endsWith("/models?type=video")) return fakeResponse(200, { data: [{ id: "recover-model", type: "video", constraints: { image_input: "none", duration_min: 1, duration_max: 30 } }] });
    if (url.endsWith("/pricing/estimate")) return fakeResponse(200, { type: "video", model_id: "recover-model", currency: "credits", price_cc: 400, breakdown: { variant: null, units: 4, surcharge_cc: 0 } });
    if (url.endsWith("/generations")) return fakeResponse(202, { generation: { id: "recover-job", status: "FAILED" } });
    if (url.endsWith("/generations/recover-job")) {
      reads++;
      if (reads === 1) return fakeResponse(429, { error: { code: "rate_limited" } }, { "Retry-After": "2" });
      return fakeResponse(200, { generation: { id: "recover-job", type: "video", status: "DONE", sandbox: false, cost_cc: 360, output_urls: { video: ["https://api.coremind.ru/v1/generations/recover-job/outputs/video/2"] } } });
    }
    if (url.endsWith("/generations/recover-job/outputs/video/2")) return fakeResponse(200, {}, { "Content-Type": "video/mp4" }, new Uint8Array([1, 2]));
    throw new Error(`unexpected CoreMind fake request ${url}`);
  };
  const out = await runVideoGeneration(i, { provider: "coremind", model: "recover-model", prompt: "A red kite", duration: 4 },
    { fetchImpl, nowImpl: () => time, sleepImpl: async ms => { time += ms; } });
  assert.equal(reads, 2); assert.equal(time, 32000); assert.equal(out.provider_job_id, "recover-job");
  assert.equal(out.coremind_cost_cc, 360); assert.equal(out.cost_basis, "generation_cost_fallback");
});

test("CoreMind surfaces create rate limits with Retry-After and never prints the key", async () => {
  const i = fakeInterpreter(); i.secrets.COREMIND_CLIENT_KEY_ENABLED = "1"; i.secrets.COREMIND_API_KEY = "cmk_unused-client-key"; i.secrets.COREMIND_PLATFORM_API_KEY = "cmk_never-print-this";
  let submits = 0, waited = 0;
  const fetchImpl = async (url, init = {}) => {
    assert.equal(init.headers.Authorization, "Bearer cmk_never-print-this");
    if (url.endsWith("/whoami")) return fakeResponse(200, { sandbox: false });
    if (url.endsWith("/me")) return fakeResponse(200, { free_quotas: [] });
    if (url.endsWith("/models?type=video")) return fakeResponse(200, { data: [{ id: "core-video", type: "video", constraints: { duration_min: 1, duration_max: 30 } }] });
    if (url.endsWith("/pricing/estimate")) return fakeResponse(200, { type: "video", model_id: "core-video", currency: "credits", price_cc: 3000, breakdown: { variant: null, units: 3, surcharge_cc: 0 } });
    if (url.endsWith("/generations")) { submits++; return fakeResponse(429, { error: { code: "rate_limited" } }, { "Retry-After": "9" }); }
    throw new Error(`unexpected CoreMind fake request ${url}`);
  };
  await assert.rejects(runVideoGeneration(i, { provider: "coremind", model: "core-video", prompt: "A red kite", duration: 3 },
    { fetchImpl, sleepImpl: async ms => { waited += ms; } }), /9 сек\./);
  assert.equal(submits, 3); assert.equal(waited, 18000);
});
