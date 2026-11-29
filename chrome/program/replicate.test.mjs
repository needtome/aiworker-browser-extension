import test from "node:test";
import assert from "node:assert/strict";
import { runReplicateOp } from "./replicate.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const outputUrl = "https://replicate.delivery/test/output.webp";

function interpreter({ token = "tenant-secret-replicate-123", shared = null, file = async () => ({ url: "https://files.test/private/stored.webp" }) } = {}) {
  return { place: "server", defPlace: "server", vars: { item: { prompt: "A red boat" } }, secrets: { REPLICATE_API_TOKEN: token },
    job: { shared_keys: shared ? { REPLICATE_API_TOKEN: shared } : {} }, api: { file }, log: () => {} };
}

test("replicate_run posts templated input, polls success, stores image privately, and prefers account token", async () => {
  const requests = [], shared = { host: "api.replicate.com", hosts: ["api.replicate.com"], value: "platform-secret-9876", budget: 3, used: 0, ref: 41 };
  const files = [];
  const interp = interpreter({ shared, file: async (file) => { files.push(file); return { url: "https://files.test/private/stored.webp" }; } });
  const fetchImpl = async (url, options) => {
    requests.push({ url: `${url}`, options });
    if (`${url}`.includes("/models/")) return json({ id: "prediction-1", status: "processing", urls: { get: "https://api.replicate.com/v1/predictions/prediction-1" } });
    if (`${url}`.includes("/v1/predictions/")) return json({ id: "prediction-1", status: "succeeded", output: [outputUrl], metrics: { predict_time: 2.75 } });
    throw new Error("Unexpected fake URL");
  };
  const result = await runReplicateOp(interp, { op: "replicate_run", model: "owner/model", input: { prompt: "{{item.prompt}}" }, into: "generated", wait_seconds: 3 }, {
    fetchImpl, sleepImpl: async () => {}, downloadImpl: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: "image/webp", extension: "webp" }),
  });
  assert.equal(result.status, "succeeded");
  assert.equal(result.metrics.model, "owner/model");
  assert.equal(result.metrics.predict_time, 2.75);
  assert.deepEqual(result.output[0], { url: "https://files.test/private/stored.webp", name: "replicate-prediction-1-1.webp", mime: "image/webp", size: 3 });
  assert.equal(result.urls.length, 1);
  assert.equal(interp.vars.generated.prediction_id, "prediction-1");
  assert.equal(requests[0].options.headers.Authorization, "Bearer tenant-secret-replicate-123");
  assert.equal(requests[0].options.headers.Prefer, "wait=30");
  assert.equal(JSON.parse(requests[0].options.body).input.prompt, "A red boat");
  assert.equal(shared.used, 0, "the shared platform key is untouched when the account key exists");
  assert.equal(files.length, 1);
  assert.equal(JSON.stringify(result).includes("tenant-secret-replicate-123"), false);
});

test("replicate_run returns terminal failure without exposing provider error details", async () => {
  const fetchImpl = async (url) => {
    assert.match(`${url}`, /\/models\/owner\/model\/predictions$/);
    return json({ id: "prediction-failed", status: "failed", error: "private provider diagnostics", output: null, metrics: { predict_time: 0.4 } });
  };
  const interp = interpreter();
  const result = await runReplicateOp(interp, { model: "owner/model", input: {}, into: "r" }, { fetchImpl });
  assert.equal(result.status, "failed");
  assert.equal(result.output, null);
  assert.equal(JSON.stringify(result).includes("private provider diagnostics"), false);
});

test("replicate_run preserves an empty JSON input object after PHP program decoding", async () => {
  let payload;
  const interp = interpreter();
  const result = await runReplicateOp(interp, { model: "owner/model", input: [] }, {
    fetchImpl: async (_url, options) => { payload = JSON.parse(options.body); return json({ id: "empty-input", status: "failed" }); },
  });
  assert.equal(result.status, "failed");
  assert.deepEqual(payload.input, {});
});

test("replicate_run stops polling at wait_seconds and returns timeout", async () => {
  let now = 100, calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return json({ id: "prediction-pending", status: "processing", urls: { get: "https://api.replicate.com/v1/predictions/prediction-pending" } });
  };
  const interp = interpreter();
  const result = await runReplicateOp(interp, { model: "owner/model", input: {}, wait_seconds: 2 }, {
    fetchImpl, nowImpl: () => now, sleepImpl: async (ms) => { now += ms; },
  });
  assert.equal(result.status, "timeout");
  assert.ok(calls <= 2, "request count remains bounded by the wait deadline");
});

test("replicate_run rejects a file download over 15 MB before storing it", async () => {
  const fetchImpl = async (url) => {
    if (`${url}`.includes("/models/")) return json({ id: "prediction-large", status: "succeeded", output: outputUrl, metrics: { predict_time: 1 } });
    throw new Error("Unexpected fake URL");
  };
  let stored = false;
  const interp = interpreter({ file: async () => { stored = true; return { url: "https://files.test/private/oversize.webp" }; } });
  await assert.rejects(() => runReplicateOp(interp, { model: "owner/model", input: {} }, {
    fetchImpl, downloadImpl: async () => ({ bytes: new Uint8Array(15 * 1024 * 1024 + 1), mime: "image/webp", extension: "webp" }),
  }), /15 MB per file limit/);
  assert.equal(stored, false);
});

test("replicate_run uses the platform key only within its authorized shared budget", async () => {
  const shared = { host: "api.replicate.com", hosts: ["api.replicate.com"], value: "platform-token-987", budget: 1, used: 0, ref: 72 };
  let authorization = "";
  const interp = interpreter({ token: "", shared });
  const fetchImpl = async (_url, options) => { authorization = options.headers.Authorization; return json({ id: "prediction-platform", status: "succeeded", output: "done", metrics: {} }); };
  const result = await runReplicateOp(interp, { model: "owner/model", input: {} }, { fetchImpl });
  assert.equal(result.status, "succeeded");
  assert.equal(authorization, "Bearer platform-token-987");
  assert.equal(shared.used, 1);
  assert.equal(interp.replicateUsage[0].key_source, "platform");
});
