import { externalAiCredential, resolveExternalAiTemplates, storeExternalAiFile } from "./external-ai.mjs";

const API = "https://api.replicate.com/v1";
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_FILES = 12;
const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mimeExtension = (mime, url) => {
  const byMime = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
    "video/mp4": "mp4", "video/webm": "webm", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a" };
  return byMime[mime] || (new URL(url).pathname.split("/").pop()?.match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase()) || "bin";
};
const safeOutputUrl = (value) => {
  let u;
  try { u = new URL(value); } catch { return false; }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && (u.hostname === "replicate.delivery" || u.hostname.endsWith(".replicate.delivery"));
};

async function secureDownloadOutput(url) {
  const [{ downloadAsset }, fs, os, path] = await Promise.all([
    import("./video-render-node.mjs"), import("node:fs/promises"), import("node:os"), import("node:path"),
  ]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiworker-replicate-"));
  try {
    const workspace = { resolve: (name) => path.join(dir, name) };
    const downloaded = await downloadAsset(url, workspace, ["replicate.delivery"], {
      maxBytes: MAX_FILE_BYTES, timeoutMs: 60000, media: true, returnInfo: true,
    });
    const bytes = new Uint8Array(await fs.readFile(downloaded.path));
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Replicate output exceeds the 15 MB per file limit");
    return { bytes, mime: downloaded.mime, extension: mimeExtension(downloaded.mime, url) };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function downloadOutput(url, fetchImpl, downloadImpl) {
  if (!safeOutputUrl(url)) throw new Error("Replicate returned a file URL outside its allowed delivery domain");
  if (downloadImpl) {
    const file = await downloadImpl(url, MAX_FILE_BYTES);
    if (!file) return null;
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes || []);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("Replicate output exceeds the 15 MB per file limit");
    if (!bytes.byteLength) throw new Error("Replicate returned an empty output file");
    return { bytes, mime: file.mime || "application/octet-stream", extension: file.extension || mimeExtension(file.mime || "", url) };
  }
  if (fetchImpl !== globalThis.fetch) throw new Error("Replicate output downloader was not configured for the fake fetch");
  return secureDownloadOutput(url);
}

function collectUrls(output, out = [], depth = 0) {
  if (depth > 20 || out.length >= MAX_FILES) return out;
  if (typeof output === "string" && /^https:\/\//i.test(output)) out.push(output);
  else if (Array.isArray(output)) for (const entry of output) collectUrls(entry, out, depth + 1);
  else if (output && typeof output === "object") for (const entry of Object.values(output)) collectUrls(entry, out, depth + 1);
  return out;
}

/** Execute one bounded Replicate prediction. fetchImpl/clock/sleep are injectable for deterministic tests. */
export async function runReplicatePrediction({ model, input, token, fetchImpl = globalThis.fetch, sleepImpl = sleep, nowImpl = Date.now, waitSeconds = 300, onPrediction = () => {} }) {
  const name = `${model || ""}`.trim();
  const match = name.match(/^([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9_-]{0,99})(?::([A-Za-z0-9_-]{8,128}))?$/i);
  if (!match) throw new Error("Replicate model must be owner/name or owner/name:version");
  const owner = match[1], modelName = match[2], version = match[3] || "";
  const modelForUsage = version ? `${owner}/${modelName}:${version}` : `${owner}/${modelName}`;
  const seconds = Math.max(1, Math.min(1800, Number(waitSeconds) || 300));
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", Prefer: "wait=30" };
  const url = version ? `${API}/predictions` : `${API}/models/${owner}/${modelName}/predictions`;
  const body = version ? { version, input } : { input };
  const started = nowImpl();
  let prediction = null, attempted = false;
  const request = async (target, options, timeoutMs = 60000) => {
    const response = await fetchImpl(target, { ...options, headers: { ...headers, ...(options.headers || {}) }, signal: AbortSignal.timeout(Math.min(60000, Math.max(1000, timeoutMs))) });
    if (!response.ok) throw new Error(`Replicate API returned HTTP ${response.status}`);
    try { return await response.json(); } catch { throw new Error("Replicate API returned an invalid response"); }
  };
  try {
    attempted = true;
    prediction = await request(url, { method: "POST", body: JSON.stringify(body) });
    if (!prediction || typeof prediction !== "object" || typeof prediction.status !== "string") throw new Error("Replicate API returned an invalid prediction");
    if (!TERMINAL.has(prediction.status)) {
      const getUrl = prediction.urls?.get;
      if (!getUrl || !safeApiGetUrl(getUrl)) throw new Error("Replicate prediction has no safe polling URL");
      const deadline = started + seconds * 1000;
      while (!TERMINAL.has(prediction.status) && nowImpl() < deadline) {
        await sleepImpl(Math.min(1000, Math.max(0, deadline - nowImpl())));
        if (nowImpl() >= deadline) break;
        prediction = await request(getUrl, { method: "GET" }, deadline - nowImpl());
        if (!prediction || typeof prediction.status !== "string") throw new Error("Replicate API returned an invalid prediction");
      }
      if (!TERMINAL.has(prediction.status)) prediction = { ...prediction, status: "timeout" };
    }
    const predictTime = Number(prediction.metrics?.predict_time);
    const result = { status: prediction.status, output: prediction.status === "succeeded" ? (prediction.output ?? null) : null,
      urls: [], prediction_id: typeof prediction.id === "string" ? prediction.id.slice(0, 128) : null,
      metrics: { model: modelForUsage, ...(Number.isFinite(predictTime) && predictTime >= 0 ? { predict_time: predictTime } : {}) } };
    onPrediction({ model: modelForUsage, prediction_id: result.prediction_id, predict_time: Number.isFinite(predictTime) && predictTime >= 0 ? predictTime : null, status: result.status, ok: result.status === "succeeded" });
    return result;
  } catch (error) {
    if (attempted) onPrediction({ model: modelForUsage, prediction_id: prediction?.id, predict_time: Number.isFinite(Number(prediction?.metrics?.predict_time)) ? Number(prediction.metrics.predict_time) : null, status: "failed", ok: false });
    throw error;
  }
}

function safeApiGetUrl(value) {
  try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "api.replicate.com" && url.port === "" && /^\/v1\/predictions\/[A-Za-z0-9_-]+\/?$/.test(url.pathname); }
  catch { return false; }
}

/** Runtime op: resolve only input values, keep tokens out of templates/vars/logs, persist media through the task file API. */
export async function runReplicateOp(interpreter, step, options = {}) {
  if ((interpreter.place || interpreter.defPlace) !== "server") throw new Error("replicate_run is available only on the server node");
  const model = `${step.model || ""}`.trim();
  let input = resolveExternalAiTemplates(step.input && typeof step.input === "object" ? step.input : {}, interpreter.vars);
  if (Array.isArray(input) && input.length === 0) input = {}; // PHP JSON casts an empty `{}` to `[]` while decoding stored programs.
  if (Array.isArray(input) || !input || typeof input !== "object") throw new Error("Replicate input must be an object");
  const credential = externalAiCredential(interpreter, "REPLICATE_API_TOKEN", "api.replicate.com", "Replicate");
  const token = credential.token, keySource = credential.key_source;
  const usage = (interpreter.replicateUsage ||= []);
  const run = options.runPrediction || runReplicatePrediction;
  const result = await run({ model, input, token, waitSeconds: step.wait_seconds ?? 300,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}), ...(options.nowImpl ? { nowImpl: options.nowImpl } : {}),
    onPrediction: (prediction) => usage.push({ ...prediction, key_source: keySource }) });
  if (result.status === "succeeded") {
    let fileCount = 0, totalBytes = 0;
    const fetched = new Map();
    const outputUrls = collectUrls(result.output);
    for (const url of outputUrls) {
      if (fetched.has(url)) continue;
      if (!safeOutputUrl(url)) throw new Error("Replicate returned an output URL outside its allowed delivery domain");
      const file = await downloadOutput(url, options.fetchImpl || globalThis.fetch, options.downloadImpl);
      if (!file) continue;
      if (++fileCount > MAX_FILES) throw new Error("Replicate returned too many output files");
      totalBytes += file.bytes.byteLength;
      if (totalBytes > 50 * 1024 * 1024) throw new Error("Replicate outputs exceed the 50 MB total limit");
      const name = `replicate-${result.prediction_id || "prediction"}-${fileCount}.${file.extension}`;
      const ref = await storeExternalAiFile(interpreter, { name, mime: file.mime, bytes: file.bytes });
      fetched.set(url, ref); result.urls.push(ref);
    }
    const replace = (value, depth = 0) => {
      if (depth > 20) return null;
      if (typeof value === "string") return fetched.get(value) || value;
      if (Array.isArray(value)) return value.map((entry) => replace(entry, depth + 1));
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replace(entry, depth + 1)]));
      return value;
    };
    result.output = replace(result.output);
  }
  interpreter.vars[step.into || "replicate"] = result;
  return result;
}
