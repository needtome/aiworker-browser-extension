import { resolveExternalAiTemplates, storeExternalAiFile } from "./external-ai.mjs";
import { createHash, randomUUID } from "node:crypto";

export const VIDEO_PRICES_USD_SEC = Object.freeze({
  "gemini:gemini-omni-1.2-flash": 0.07,
  "kling:kling-2.6": 0.042, "kling:kling-3.0": 0.084, "kling:kling-3.0-turbo": 0.07,
  "minimax:MiniMax-Hailuo-2.3-Fast": 0.032, "runway:gen4_turbo": 0.05,
  "fal:fal-ai/minimax/hailuo-3.0/standard": 0.08,
});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const contentUrl = value => typeof value === "string" ? value : value?.url || value?.video?.url || value?.video_url || "";
const hosts = { fal: ["fal.media", "fal.ai"], kling: ["klingai.com", "kling.com"], gemini: ["googleapis.com"], runway: ["runwayml.com"], minimax: ["minimax.io", "hailuoai.com"] };
const COREMIND_ROOT = "https://api.coremind.ru/v1";
function providerMediaHost(provider, value) {
  try {
    const url = new URL(value); if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const allowed = hosts[provider] || ["replicate.delivery"];
    return allowed.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`)) ? url.hostname : null;
  } catch { return null; }
}
function keyFor(provider) {
  return ({ kling: ["KLING_API_KEY"], gemini: ["GEMINI_API_KEY"], runway: ["RUNWAY_API_KEY"], minimax: ["MINIMAX_API_KEY"], fal: ["FAL_KEY"] })[provider] || [];
}
function ownVideoCredential(interpreter, secretName, provider) {
  const token = String(interpreter.secrets?.[secretName] || "").trim();
  if (!token) throw new Error(`${provider} requires the client's own key in Connected APIs (${secretName}); platform keys are disabled for video jobs`);
  return { token, key_source: "tenant" };
}
function estimateCost(provider, model, seconds, audio) {
  const rate = VIDEO_PRICES_USD_SEC[`${provider}:${model}`] ?? VIDEO_PRICES_USD_SEC[`${provider}:${model.split("/").pop()}`];
  return Number.isFinite(rate) ? Number((rate * seconds * (audio && provider === "kling" ? 2 : 1)).toFixed(4)) : null;
}
async function falSubmit({ model, prompt, referenceImages, duration, aspect, audio, token, fetchImpl, sleepImpl, now, waitSeconds = 1200 }) {
  const root = `https://queue.fal.run/${model}`;
  const headers = { Authorization: `Key ${token}`, "Content-Type": "application/json" };
  const body = { prompt, duration: `${duration}`, aspect_ratio: aspect, generate_audio: !!audio, ...(referenceImages[0] ? { image_url: referenceImages[0] } : {}) };
  const submit = await fetchImpl(root, { method: "POST", headers, body: JSON.stringify(body) });
  if (!submit.ok) throw new Error(`fal.ai submit failed (HTTP ${submit.status})`);
  let job = await submit.json();
  if (!job.request_id || !safeFalUrl(job.status_url) || !safeFalUrl(job.response_url)) throw new Error("fal.ai returned an invalid async job");
  const deadline = now() + waitSeconds * 1000;
  while (now() < deadline) {
    await sleepImpl(10000);
    const status = await fetchImpl(job.status_url, { headers });
    if (!status.ok) throw new Error(`fal.ai poll failed (HTTP ${status.status})`);
    const state = await status.json();
    if (["FAILED", "ERROR", "CANCELLED"].includes(state.status) || (state.status === "COMPLETED" && state.error)) throw new Error("fal.ai video generation failed");
    if (["COMPLETED", "SUCCEEDED"].includes(state.status)) {
      const response = await fetchImpl(job.response_url, { headers });
      if (!response.ok) throw new Error(`fal.ai result failed (HTTP ${response.status})`);
      return { job_id: job.request_id, result: await response.json() };
    }
  }
  throw new Error(`Video generation timed out; provider job ${String(job.request_id).slice(0, 128)}`);
}
function safeFalUrl(value) { try { const url = new URL(value); return url.protocol === "https:" && url.hostname === "queue.fal.run" && !url.port && !url.username && !url.password; } catch { return false; } }
async function runwaySubmit({ model, prompt, referenceImages, duration, aspect, audio, token, fetchImpl, sleepImpl, now, waitSeconds = 1200 }) {
  const root = "https://api.dev.runwayml.com/v1";
  const headers = { Authorization: `Bearer ${token}`, "X-Runway-Version": "2024-11-06", "Content-Type": "application/json", Accept: "application/json" };
  const endpoint = referenceImages[0] ? "image_to_video" : "text_to_video";
  const ratio = referenceImages[0] ? ({ "9:16": "768:1280", "16:9": "1280:768" }[aspect] || null) : aspect;
  if (!ratio) throw new Error("Runway image-to-video supports 9:16 or 16:9 aspect ratios only");
  const body = { model, promptText: prompt, ratio, duration, ...(audio ? { audio: true } : {}), ...(referenceImages[0] ? { promptImage: referenceImages[0] } : {}) };
  const submit = await fetchImpl(`${root}/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!submit.ok) throw new Error(`Runway submit failed (HTTP ${submit.status})`);
  const job = await submit.json();
  if (!job.id || !/^[0-9a-f-]{16,64}$/i.test(job.id)) throw new Error("Runway returned an invalid task id");
  const deadline = now() + waitSeconds * 1000;
  while (now() < deadline) {
    await sleepImpl(10000);
    const response = await fetchImpl(`${root}/tasks/${encodeURIComponent(job.id)}`, { headers });
    if (!response.ok) throw new Error(`Runway poll failed (HTTP ${response.status})`);
    const state = await response.json();
    if (["FAILED", "CANCELLED", "CANCELED"].includes(state.status)) throw new Error("Runway video generation failed");
    if (["SUCCEEDED", "COMPLETED"].includes(state.status)) {
      const url = Array.isArray(state.output) ? state.output.find(v => typeof v === "string") : state.output?.url || state.video_url;
      if (!url) throw new Error("Runway completed without a video URL");
      return { job_id: job.id, video_url: url, result: state, cost_usd: state.cost_usd };
    }
  }
  throw new Error(`Video generation timed out; provider job ${job.id}`);
}
async function klingSubmit({ model, prompt, referenceImages, duration, aspect, audio, token, fetchImpl, sleepImpl, now, waitSeconds = 1200 }) {
  const root = "https://api-singapore.klingai.com";
  const modelName = model.toLowerCase().replace(/^kling-/, "kling-");
  const endpoint = referenceImages[0] ? "image-to-video" : "text-to-video";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };
  const body = { ...(referenceImages[0] ? { contents: [{ type: "text", text: prompt }, { type: "image", image_url: referenceImages[0], role: "first_frame" }] } : { prompt }), settings: { aspect_ratio: aspect, duration, audio: audio ? "native" : "off", resolution: "720p" } };
  const submit = await fetchImpl(`${root}/${endpoint}/${encodeURIComponent(modelName)}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!submit.ok) throw new Error(`Kling submit failed (HTTP ${submit.status})`);
  const accepted = await submit.json(), taskId = accepted?.data?.id;
  if (accepted?.code !== 0 || !taskId) throw new Error("Kling returned an invalid video task");
  const deadline = now() + waitSeconds * 1000;
  while (now() < deadline) {
    await sleepImpl(10000);
    const response = await fetchImpl(`${root}/tasks?task_ids=${encodeURIComponent(taskId)}`, { headers });
    if (!response.ok) throw new Error(`Kling poll failed (HTTP ${response.status})`);
    const state = await response.json(), task = state?.data?.[0];
    if (state?.code !== 0 || !task) throw new Error("Kling returned an invalid task status");
    if (task.status === "failed") throw new Error("Kling video generation failed");
    if (task.status === "succeeded") {
      const url = task.outputs?.find(item => item.type === "video")?.url;
      if (!url) throw new Error("Kling completed without a video URL");
      return { job_id: taskId, video_url: url, result: task };
    }
  }
  throw new Error(`Video generation timed out; provider job ${String(taskId).slice(0, 128)}`);
}
async function geminiSubmit({ model, prompt, referenceImages, duration, aspect, token, fetchImpl, sleepImpl, now, waitSeconds = 1200 }) {
  if (!/omni/i.test(model)) throw new Error("Google Veo requires Vertex AI credentials; this runtime currently accepts Gemini Omni Flash models only");
  const root = "https://generativelanguage.googleapis.com/v1beta";
  const headers = { "x-goog-api-key": token, "Content-Type": "application/json", Accept: "application/json" };
  const images = [];
  for (const uri of referenceImages) images.push(await readPrivateReferenceImage(uri));
  const input = [...images, { type: "text", text: prompt }];
  if (aspect === "1:1") throw new Error("Gemini video supports 9:16 or 16:9 aspect ratios only");
  const submit = await fetchImpl(`${root}/interactions`, { method: "POST", headers, body: JSON.stringify({ model, input,
    response_format: { type: "video", duration: `${Math.max(3, Math.min(15, Number(duration) || 10))}s`, aspect_ratio: aspect === "9:16" ? "9:16" : "16:9" }, background: true }) });
  if (!submit.ok) throw new Error(`Gemini video submit failed (HTTP ${submit.status})`);
  const job = await submit.json(); if (!job.id) throw new Error("Gemini returned an invalid video operation");
  const deadline = now() + waitSeconds * 1000;
  while (now() < deadline) {
    await sleepImpl(10000);
    const response = await fetchImpl(`${root}/interactions/${encodeURIComponent(job.id)}`, { headers });
    if (!response.ok) throw new Error(`Gemini video poll failed (HTTP ${response.status})`);
    const state = await response.json();
    if (["failed", "cancelled", "canceled"].includes(String(state.status).toLowerCase())) throw new Error("Gemini video generation failed");
    if (["completed", "succeeded"].includes(String(state.status).toLowerCase())) {
      const modelOutput = (Array.isArray(state.steps) ? state.steps : []).find(step => step.type === "model_output" || step.role === "model_output")?.content;
      const videoContent = (Array.isArray(modelOutput) ? modelOutput : []).find(item => item.type === "video" || item.video);
      const base64 = state.output_video?.data || state.outputVideo?.data || videoContent?.data || videoContent?.video?.data;
      if (base64) return { job_id: job.id, result: state, file: { bytes: new Uint8Array(Buffer.from(base64, "base64")), mime: state.output_video?.mime_type || "video/mp4" } };
      const url = state.video?.uri || state.video?.url || state.output?.video?.uri || state.output?.video?.url || state.outputs?.find?.(item => item.type === "video")?.uri || videoContent?.uri || videoContent?.url || videoContent?.video?.uri || videoContent?.video?.url;
      if (!url) throw new Error("Gemini completed without a video result");
      return { job_id: job.id, video_url: url, result: state };
    }
  }
  throw new Error(`Video generation timed out; provider job ${String(job.id).slice(0, 128)}`);
}
async function readPrivateReferenceImage(uri) {
  const filesHost = String(uri || "").trim();
  const fileUrl = new URL(filesHost);
  const [{ downloadAsset }, fs, os, path] = await Promise.all([import("./video-render-node.mjs"), import("node:fs/promises"), import("node:os"), import("node:path")]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiworker-gemini-ref-"));
  try {
    const file = await downloadAsset(filesHost, { resolve: name => path.join(dir, name) }, [fileUrl.hostname], { maxBytes: 12 * 1024 * 1024, timeoutMs: 45000, image: true, returnInfo: true });
    return { type: "image", data: Buffer.from(await fs.readFile(file.path)).toString("base64"), mime_type: file.mime || "image/jpeg" };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
async function minimaxSubmit({ model, prompt, referenceImages, duration, token, fetchImpl, sleepImpl, now, waitSeconds = 1200 }) {
  const root = "https://api.minimax.io/v1";
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };
  const body = { model, prompt, duration, resolution: "768P", ...(referenceImages[0] ? { first_frame_image: referenceImages[0] } : {}) };
  const submit = await fetchImpl(`${root}/video_generation`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!submit.ok) throw new Error(`MiniMax submit failed (HTTP ${submit.status})`);
  const created = await submit.json(), jobId = created.task_id || created.id;
  if (!jobId) throw new Error("MiniMax returned an invalid video task");
  const deadline = now() + waitSeconds * 1000;
  while (now() < deadline) {
    await sleepImpl(10000);
    const response = await fetchImpl(`${root}/query/video_generation?task_id=${encodeURIComponent(jobId)}`, { headers });
    if (!response.ok) throw new Error(`MiniMax poll failed (HTTP ${response.status})`);
    const state = await response.json(), status = String(state.status || state.task_status || "").toLowerCase();
    if (["failed", "fail", "error"].includes(status)) throw new Error("MiniMax video generation failed");
    if (["success", "succeeded", "completed"].includes(status)) {
      let url = state.video_url || state.file?.download_url || state.output?.url;
      const fileId = state.file_id || state.output?.file_id;
      if (!url && fileId) {
        const fileResponse = await fetchImpl(`${root}/files/retrieve?file_id=${encodeURIComponent(fileId)}`, { headers });
        if (!fileResponse.ok) throw new Error(`MiniMax file lookup failed (HTTP ${fileResponse.status})`);
        const file = await fileResponse.json(); url = file.download_url || file.url;
      }
      if (!url) throw new Error("MiniMax completed without a downloadable video URL");
      return { job_id: jobId, video_url: url, result: state, cost_usd: state.cost_usd };
    }
  }
  throw new Error(`Video generation timed out; provider job ${String(jobId).slice(0, 128)}`);
}

function coreMindMessage(code, userMessage, response) {
  if (response?.status === 429 || code === "rate_limited") {
    const wait = Math.max(1, Number(response?.headers?.get?.("Retry-After")) || 1);
    return `CoreMind временно ограничил частоту запросов. Повторите через ${wait} сек.`;
  }
  const known = {
    invalid_api_key: "CoreMind отклонил API key. Проверьте ключ и его права.", unauthorized: "CoreMind отклонил API key. Проверьте ключ и его права.",
    payment_required: "Для ключа CoreMind нужен активный тариф или достаточный баланс.", insufficient_credits: "На счёте CoreMind недостаточно кредитов.",
    invalid_request: "CoreMind не принял параметры генерации. Проверьте модель, формат и длительность.",
    sandbox_unsupported: "Sandbox ключ CoreMind не поддерживает этот режим. Для проверки используйте видео без promo_mode.",
    moderation_blocked: "CoreMind отклонил запрос модерацией. Измените промпт или изображение.",
    generation_failed: "CoreMind не смог создать это видео.", provider_error: "CoreMind временно не смог создать это видео.",
  };
  return known[code] || userMessage || "CoreMind временно недоступен. Повторите попытку позже.";
}

function coreMindError(data, response) {
  const err = data?.error || {};
  return new Error(coreMindMessage(String(err.code || ""), String(err.user_message || ""), response));
}

function hasCoreMindFreeQuota(me, model, now = Date.now()) {
  const quotas = Array.isArray(me?.free_quotas) ? me.free_quotas : [];
  return quotas.some(q => {
    const kind = String(q?.type || "").toLowerCase();
    const appliesToModel = !q?.model || q.model === model || q.fallback_model === model;
    if (kind !== "video" || !appliesToModel) return false;
    const expires = Date.parse(String(q?.unlimited_expires_at || ""));
    if (Number.isFinite(expires) && expires <= now) return false;
    const dailyCap = Number(q?.daily_cap), dailyUsed = Number(q?.daily_used || 0);
    if (Number.isFinite(dailyCap) && dailyCap > 0 && dailyUsed >= dailyCap) return false;
    const mode = String(q?.mode || "counted");
    if (mode === "unlimited") return true;
    if (mode === "timed" && (q?.unlimited_expires_at || (Number.isFinite(dailyCap) && dailyCap > 0))) return true;
    const remaining = Number(q?.remaining ?? (Number(q?.limit) - Number(q?.used || 0)));
    return Number.isFinite(remaining) && remaining > 0;
  });
}

async function readCoreMindReference(uri, readReferenceImpl) {
  if (readReferenceImpl) return readReferenceImpl(uri);
  const raw = String(uri || "");
  if (raw.length > 2048) throw new Error("Ссылка на референс CoreMind превышает ограничение API (2048 символов).");
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || (parsed.port && parsed.port !== "443")) throw new Error("Для CoreMind нужны публичные HTTPS-ссылки на изображения без логина и нестандартного порта.");
  const [{ downloadAsset }, fs, os, path] = await Promise.all([import("./video-render-node.mjs"), import("node:fs/promises"), import("node:os"), import("node:path")]);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiworker-coremind-ref-"));
  try {
    const file = await downloadAsset(parsed.toString(), { resolve: name => path.join(dir, name) }, [parsed.hostname], { maxBytes: 40 * 1024 * 1024, timeoutMs: 45000, image: true, returnInfo: true });
    return { bytes: new Uint8Array(await fs.readFile(file.path)), mime: file.mime };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function uploadCoreMindReference(uri, { request, fetchImpl, readReferenceImpl }) {
  const image = await readCoreMindReference(uri, readReferenceImpl);
  const bytes = image?.bytes instanceof Uint8Array ? image.bytes : new Uint8Array(image?.bytes || []);
  const mime = String(image?.mime || "").split(";")[0].trim().toLowerCase();
  if (!bytes.byteLength || bytes.byteLength > 40 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(mime)) {
    throw new Error("CoreMind принимает референсы JPEG, PNG или WebP размером до 40 МБ.");
  }
  const ticketResponse = await request("POST", "/uploads", { kind: "image", content_type: mime, content_length: bytes.byteLength });
  const ticket = await ticketResponse.json().catch(() => ({}));
  if (ticketResponse.status !== 200) throw coreMindError(ticket, ticketResponse);
  const ticketHeaders = Object.fromEntries(Object.entries(ticket.headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
  if (typeof ticket.reference !== "string" || !ticket.reference || typeof ticket.url !== "string" || !ticket.url || typeof ticket.proxy_path !== "string"
    || !ticket.proxy_path || typeof ticket.expires_at !== "string" || !ticket.expires_at || !ticket.headers || typeof ticket.headers !== "object"
    || !Object.values(ticket.headers).every(value => typeof value === "string")
    || ticketHeaders["content-type"] !== mime || Number(ticketHeaders["content-length"]) !== bytes.byteLength || ticketHeaders["if-none-match"] !== "*") {
    throw new Error("CoreMind вернул неполный билет загрузки изображения.");
  }
  let ticketUrl;
  try { ticketUrl = new URL(ticket.url); } catch { throw new Error("CoreMind вернул неверный адрес загрузки изображения."); }
  if (ticketUrl.protocol !== "https:" || ticketUrl.username || ticketUrl.password || (ticketUrl.port && ticketUrl.port !== "443")) throw new Error("CoreMind вернул небезопасный адрес загрузки изображения.");
  const uploaded = await fetchImpl(ticket.url, { method: "PUT", headers: ticket.headers, body: bytes, redirect: "manual" });
  if (!uploaded.ok || (uploaded.status >= 300 && uploaded.status < 400)) throw new Error(`CoreMind не сохранил изображение (HTTP ${uploaded.status}). Возьмите новый билет и повторите запуск.`);
  const reference = String(ticket.reference);
  if (reference.length > 2048) throw new Error("CoreMind вернул ссылку на загруженный референс длиннее ограничения GenerationCreate.");
  return reference;
}

function publishedCoreMindOutputUrl(value, generationId) {
  const raw = typeof value === "string" ? value : String(value?.url || "");
  if (!raw) throw new Error("CoreMind не опубликовал ссылку на результат видео.");
  let url;
  try { url = new URL(raw, `${COREMIND_ROOT}/`); } catch { throw new Error("CoreMind вернул неверную ссылку на результат видео."); }
  const prefix = `/v1/generations/${encodeURIComponent(generationId)}/outputs/video/`;
  if (url.protocol !== "https:" || url.origin !== "https://api.coremind.ru" || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix) || !/^\d+$/.test(url.pathname.slice(prefix.length))) {
    throw new Error("CoreMind вернул ссылку на видео вне своего защищённого output API.");
  }
  return url.toString();
}

async function coreMindLedgerCost(request, generationId, sleepImpl) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let cursor = "", rows = [];
    for (let page = 0; page < 3; page++) {
      const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
      const response = await request("GET", `/billing/transactions?${query.toString()}`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 429) { await sleepImpl(Math.max(1, Number(response.headers?.get?.("Retry-After")) || 1) * 1000); break; }
        throw coreMindError(data, response);
      }
      if (!Array.isArray(data.data) || !(data.next_cursor === null || typeof data.next_cursor === "string")) throw new Error("CoreMind returned a billing transaction page that does not match its API schema.");
      const pageRows = data.data;
      for (const row of pageRows) if (row?.generation_id === generationId && ["spend", "refund"].includes(String(row.type || ""))
        && !Number.isSafeInteger(row.amount_cc)) throw new Error("CoreMind returned a billing amount that does not match its API schema.");
      rows.push(...pageRows.filter(row => row?.generation_id === generationId && ["spend", "refund"].includes(String(row.type || ""))));
      if (rows.length || !data.next_cursor) break;
      cursor = String(data.next_cursor);
    }
    if (rows.length) {
      const signedCc = rows.reduce((sum, row) => sum + Number(row.amount_cc || 0), 0);
      if (!Number.isFinite(signedCc)) throw new Error("CoreMind вернул некорректную операцию списания.");
      return { costCc: Math.max(0, -signedCc), basis: "billing_transaction" };
    }
    if (attempt < 2) await sleepImpl(1000 * (attempt + 1));
  }
  return null;
}

async function coreMindSubmit({ model, prompt, referenceImages, duration, aspect, resolution, sound, token, keySource, fetchImpl, sleepImpl, now, waitSeconds = 1200, idempotencyKey, readReferenceImpl, heartbeatQueue, maxCostUsd = 2 }) {
  if (typeof model !== "string" || model.length < 2 || model.length > 80 || typeof prompt !== "string" || prompt.length > 100000
    || !Array.isArray(referenceImages) || referenceImages.length > 30 || typeof aspect !== "string" || aspect.length > 20
    || typeof resolution !== "string" || resolution.length > 10) throw new Error("CoreMind video parameters do not match the GenerationCreate schema.");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };
  const request = async (method, path, body, extra = {}) => {
    for (let attempt = 0; ; attempt++) {
      await heartbeatQueue?.();
      const response = await fetchImpl(`${COREMIND_ROOT}${path}`, {
        method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual",
      });
      const error = response.status === 429 && typeof response.clone === "function" ? await response.clone().json().catch(() => ({})) : {};
      if ((response.status !== 429 && error?.error?.code !== "rate_limited") || attempt >= 2) return response;
      const retryAfter = Number(response.headers?.get?.("Retry-After"));
      const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(30, retryAfter) : Math.min(30, 2 ** attempt);
      await sleepImpl(backoff * 1000);
    }
  };
  const [whoResponse, meResponse, modelsResponse] = await Promise.all([
    request("GET", "/whoami"), request("GET", "/me"), request("GET", "/models?type=video"),
  ]);
  const who = await whoResponse.json().catch(() => ({}));
  const me = await meResponse.json().catch(() => ({}));
  const models = await modelsResponse.json().catch(() => ({}));
  for (const [response, data] of [[whoResponse, who], [meResponse, me], [modelsResponse, models]]) if (!response.ok) throw coreMindError(data, response);
  const selected = (Array.isArray(models.data) ? models.data : []).find(row => row?.type === "video" && row?.id === model);
  if (!selected) throw new Error("Эта модель CoreMind больше недоступна. Обновите список моделей и выберите другую.");
  const constraints = selected.constraints || {};
  if (constraints.requires_video || constraints.requires_audio) throw new Error("Эта модель CoreMind требует исходное видео или аудио, которых нет в шаге генерации.");
  const maxDuration = Number(constraints.duration_max || 30), minDuration = Number(constraints.duration_min || 1);
  const allowedDurations = Array.isArray(constraints.durations) ? constraints.durations.map(Number) : [];
  if (!Number.isInteger(duration) || duration < Math.max(1, minDuration) || duration > Math.min(30, maxDuration) || (allowedDurations.length && !allowedDurations.includes(duration))) {
    const range = allowedDurations.length ? allowedDurations.join(", ") : `${constraints.duration_min || 1}–${Math.min(30, maxDuration)}`;
    throw new Error(`Для модели CoreMind выберите длительность ${range} секунд.`);
  }
  const imageInput = String(constraints.image_input || "none");
  const minImages = Math.max(imageInput === "required" ? 1 : 0, Number(constraints.min_reference_images || 0));
  const maxImages = Math.min(30, Number(constraints.max_reference_images || 30));
  if (referenceImages.length < minImages || referenceImages.length > maxImages || (imageInput === "none" && referenceImages.length)) {
    throw new Error(imageInput === "required" ? "Этой модели CoreMind нужен хотя бы один референс изображения." : "Количество референсов изображения не подходит выбранной модели CoreMind.");
  }
  if ((constraints.requires_prompt && !prompt.trim()) || (constraints.prompt_limit && prompt.length > Number(constraints.prompt_limit))
    || (constraints.prompt_min && prompt.length < Number(constraints.prompt_min))) throw new Error(`Промпт не соответствует ограничениям выбранной модели CoreMind.`);
  if (Array.isArray(constraints.aspect_ratios) && constraints.aspect_ratios.length && !constraints.aspect_ratios.includes(aspect)) throw new Error(`Для модели CoreMind выберите формат: ${constraints.aspect_ratios.join(", ")}.`);
  if (Array.isArray(constraints.resolutions) && constraints.resolutions.length && !constraints.resolutions.includes(resolution)) throw new Error(`Для модели CoreMind выберите разрешение: ${constraints.resolutions.join(", ")}.`);
  if (sound && !constraints.has_sound) throw new Error("Эта модель CoreMind не поддерживает генерацию звука.");
  const uploadedImages = [];
  for (const uri of referenceImages) uploadedImages.push(await uploadCoreMindReference(uri, { request, fetchImpl, readReferenceImpl }));
  const body = { type: "video", model, prompt, duration, aspect, resolution, ...(uploadedImages.length ? { image_urls: uploadedImages } : {}), ...(constraints.has_sound ? { sound: !!sound } : {}) };
  const estimateResponse = await request("POST", "/pricing/estimate", body);
  const estimateData = await estimateResponse.json().catch(() => ({}));
  if (!estimateResponse.ok) throw coreMindError(estimateData, estimateResponse);
  const estimateCc = Number(estimateData.price_cc);
  const breakdown = estimateData.breakdown;
  if (estimateData.type !== "video" || estimateData.model_id !== model || estimateData.currency !== "credits" || !breakdown
    || !Number.isFinite(breakdown.units) || !Number.isFinite(breakdown.surcharge_cc)
    || !(breakdown.variant === null || typeof breakdown.variant === "string") || typeof estimateData.price_cc !== "number" || !Number.isFinite(estimateCc) || estimateCc < 0) {
    throw new Error("CoreMind вернул оценку цены, которая не соответствует схеме API.");
  }
  const estimateUsd = estimateCc / 100 * 2.50 / 82.313;
  if (estimateUsd > maxCostUsd) throw new Error(`Estimated video cost $${estimateUsd.toFixed(2)} exceeds this run cap $${maxCostUsd.toFixed(2)}`);
  const freeQuota = !who.sandbox && hasCoreMindFreeQuota(me, model, now());
  const submittedBody = freeQuota ? { ...body, promo_mode: "queue" } : body;
  const submitResponse = await request("POST", "/generations", submittedBody, { "Idempotency-Key": idempotencyKey || randomUUID() });
  const accepted = await submitResponse.json().catch(() => ({}));
  if (submitResponse.status !== 202) throw coreMindError(accepted, submitResponse);
  const job = accepted.generation || accepted.data || accepted;
  if (!job.id) throw new Error("CoreMind не вернул номер задачи.");
  if (!new Set(["QUEUED", "PENDING", "RUNNING", "MODERATION_PENDING", "DONE", "FAILED"]).has(String(job.status || "").toUpperCase())) {
    throw new Error("CoreMind вернул неизвестный статус видео-задачи.");
  }
  const deadline = now() + waitSeconds * 1000;
  let generation = job;
  let failedRecheck = false;
  let retryFailedRecheck = false;
  while (now() < deadline) {
    const currentStatus = String(generation.status || "").toUpperCase();
    if (currentStatus === "DONE") break;
    if (currentStatus === "FAILED") {
      if (failedRecheck) throw coreMindError(generation, { status: 200, headers: { get: () => null } });
      failedRecheck = true;
      if (!retryFailedRecheck) await sleepImpl(30000);
      retryFailedRecheck = false;
    } else await sleepImpl(5000);
    const response = await request("GET", `/generations/${encodeURIComponent(job.id)}`);
    const state = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 429) {
        if (currentStatus === "FAILED") { failedRecheck = false; retryFailedRecheck = true; }
        await sleepImpl(Math.max(1, Number(response.headers?.get?.("Retry-After")) || 1) * 1000); continue;
      }
      throw coreMindError(state, response);
    }
    generation = state.generation || state.data || state;
    const status = String(generation.status || "").toUpperCase();
    if (!new Set(["QUEUED", "PENDING", "RUNNING", "MODERATION_PENDING", "DONE", "FAILED"]).has(status)) throw new Error("CoreMind вернул неизвестный статус видео-задачи.");
    if (status === "FAILED" && failedRecheck) throw coreMindError(generation, response);
  }
  if (String(generation.status || "").toUpperCase() !== "DONE") throw new Error(`Истекло время ожидания CoreMind. Номер задачи: ${String(job.id).slice(0, 100)}`);
  if (generation.id !== job.id || generation.type !== "video" || typeof generation.sandbox !== "boolean"
    || typeof generation.cost_cc !== "number" || !Number.isFinite(generation.cost_cc) || generation.cost_cc < 0) throw new Error("CoreMind вернул результат, который не соответствует схеме GenerationDto.");
  const actualCc = Number(generation.cost_cc);
  const outputs = generation.output_urls;
  const outputList = Array.isArray(outputs?.video) ? outputs.video : [];
  const output = outputList.find(value => typeof value === "string");
  if (!output) throw new Error("CoreMind завершил генерацию без результата видео.");
  const outputUrl = publishedCoreMindOutputUrl(output, job.id);
  const download = await fetchImpl(outputUrl, { method: "GET", headers, redirect: "manual" });
  if (!download.ok) throw coreMindError(await download.json().catch(() => ({})), download);
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (!bytes.byteLength) throw new Error("CoreMind вернул пустой файл видео.");
  let billedCc = Number.isFinite(actualCc) && actualCc >= 0 ? actualCc : estimateCc, costBasis = "generation_cost_fallback";
  if (!who.sandbox && keySource === "platform") {
    try {
      const ledger = await coreMindLedgerCost(request, String(job.id), sleepImpl);
      if (ledger) { billedCc = ledger.costCc; costBasis = ledger.basis; }
    } catch { /* GenerationDto.cost_cc is the cost fallback when the linked ledger read is unavailable. */ }
  }
  return { job_id: job.id, file: { bytes, mime: download.headers?.get?.("Content-Type") || "video/mp4" },
    cost_cc: billedCc, cost_basis: who.sandbox ? "sandbox_quote" : costBasis, estimated_cost_cc: estimateCc,
    free_quota: freeQuota, sandbox: Boolean(generation.sandbox || who.sandbox), key_source: keySource, result: generation };
}

/** Provider transport is injectable so every submission/poll terminal branch is tested without real credentials. */
export async function runVideoGeneration(interpreter, step, options = {}) {
  const provider = String(step.provider || ""), model = String(provider === "coremind" ? (step.coremind_model || step.model || "") : (step.model || "")), seconds = Number(step.duration) || 10;
  const prompt = String(step.prompt || "");
  const referenceImages = Array.isArray(step.reference_images) ? step.reference_images : [];
  const estimate = provider === "coremind" ? 0 : estimateCost(provider, model, seconds, !!step.audio);
  const cap = Number(step.max_cost_usd) || 2;
  if (provider !== "coremind" && estimate === null) throw new Error("No configured price estimate for the selected video model; set a known model and price before running");
  if (provider !== "coremind" && estimate > cap) throw new Error(`Estimated video cost $${estimate.toFixed(2)} exceeds this run cap $${cap.toFixed(2)}`);
  const fetchImpl = options.fetchImpl || globalThis.fetch, sleepImpl = options.sleepImpl || sleep, now = options.nowImpl || Date.now;
  let result, keySource = "tenant";
  if (options.submit) {
    result = await options.submit({ provider, model, prompt, referenceImages, seconds, aspect: step.aspect || "9:16", audio: !!step.audio });
  } else if (provider === "coremind") {
    const platform = String(interpreter.secrets?.COREMIND_PLATFORM_API_KEY || "").trim();
    const token = platform;
    if (!token) throw new Error(`Платформенный CoreMind пока не настроен. Вы можете использовать CoreMind на своём сайте: https://coremind.ru?ref=STAXVDDZ.`);
    keySource = "platform";
    const idempotencyMaterial = [interpreter.job?.task_id || 0, interpreter.job?.run_id || 0, interpreter.currentStep?.path || "video_generate",
      interpreter.vars?.item?.key || interpreter.vars?.item?.id || "", model, prompt, referenceImages, seconds, step.aspect || "9:16", step.resolution || "720p"];
    const idempotencyKey = options.idempotencyKey || `aiworker-${createHash("sha256").update(JSON.stringify(idempotencyMaterial)).digest("hex")}`;
    const queueApi = keySource === "platform" ? (options.coreMindQueue || interpreter.api?.coremindQueue) : null;
    let queueTicket = null, generationOk = false;
    let queueOwnerToken = null;
    try {
      if (queueApi) {
        const stepPath = String(interpreter.currentStep?.path || "video_generate");
        const queued = await queueApi({ action: "enqueue", step_path: stepPath });
        queueTicket = Number(queued?.ticket_id) || null;
        if (!queueTicket) throw new Error("Не удалось встать в общую очередь CoreMind.");
        queueOwnerToken = randomUUID();
        let lastPosition = 0;
        for (;;) {
          const state = await queueApi({ action: "claim", step_path: stepPath, ticket_id: queueTicket, owner_token: queueOwnerToken });
          if (state?.granted) break;
          if (state?.status !== "queued") throw new Error("Запрос CoreMind больше не стоит в общей очереди.");
          const position = Math.max(1, Number(state?.position || state?.queue_position) || 1);
          if (position !== lastPosition) {
            lastPosition = position;
            interpreter.log(`CoreMind: место ${position} в общей очереди, ожидание до старта около ${Math.max(0, Number(state?.estimated_wait_seconds) || 0)} сек.`);
          }
          await sleepImpl(1000);
        }
      }
      result = await coreMindSubmit({ model, prompt, referenceImages, duration: seconds, aspect: step.aspect || "9:16", resolution: step.resolution || "720p", sound: !!step.audio, token,
        keySource, fetchImpl, sleepImpl, now, waitSeconds: 1200, idempotencyKey, readReferenceImpl: options.readCoreMindReferenceImpl,
        heartbeatQueue: queueTicket ? () => queueApi({ action: "heartbeat", step_path: String(interpreter.currentStep?.path || "video_generate"), ticket_id: queueTicket, owner_token: queueOwnerToken }) : null,
        maxCostUsd: cap });
      generationOk = true;
    } finally {
      if (queueTicket) await queueApi({ action: "release", step_path: String(interpreter.currentStep?.path || "video_generate"), ticket_id: queueTicket, owner_token: queueOwnerToken, success: generationOk }).catch(() => {});
    }
  } else if (provider === "fal") {
    const key = ownVideoCredential(interpreter, "FAL_KEY", "fal.ai"); keySource = key.key_source;
    result = options.submit ? await options.submit({ provider, model, prompt, referenceImages, seconds, aspect: step.aspect || "9:16", audio: !!step.audio }) :
      await falSubmit({ model, prompt, referenceImages, duration: seconds, aspect: step.aspect || "9:16", audio: !!step.audio, token: key.token, fetchImpl, sleepImpl, now, waitSeconds: 1200 });
  } else if (provider === "runway") {
    const key = ownVideoCredential(interpreter, "RUNWAY_API_KEY", "Runway"); keySource = key.key_source;
    result = await runwaySubmit({ model, prompt, referenceImages, duration: seconds, aspect: step.aspect || "9:16", audio: !!step.audio, token: key.token, fetchImpl, sleepImpl, now, waitSeconds: 1200 });
  } else if (provider === "kling") {
    const key = ownVideoCredential(interpreter, "KLING_API_KEY", "Kling"); keySource = key.key_source;
    result = await klingSubmit({ model, prompt, referenceImages, duration: seconds, aspect: step.aspect || "9:16", audio: !!step.audio, token: key.token, fetchImpl, sleepImpl, now, waitSeconds: 1200 });
  } else if (provider === "gemini") {
    const key = ownVideoCredential(interpreter, "GEMINI_API_KEY", "Google Gemini API"); keySource = key.key_source;
    result = await geminiSubmit({ model, prompt, referenceImages, duration: seconds, aspect: step.aspect || "9:16", token: key.token, fetchImpl, sleepImpl, now, waitSeconds: 1200 });
  } else if (provider === "minimax") {
    const key = ownVideoCredential(interpreter, "MINIMAX_API_KEY", "MiniMax"); keySource = key.key_source;
    result = await minimaxSubmit({ model, prompt, referenceImages, duration: seconds, token: key.token, fetchImpl, sleepImpl, now, waitSeconds: 1200 });
  } else if (provider === "replicate") {
    const { runReplicateOp } = await import("./replicate.mjs");
    const modelInput = { prompt, duration: seconds, aspect_ratio: step.aspect || "9:16", generate_audio: !!step.audio, ...(referenceImages.length ? { image: referenceImages[0] } : {}) };
    await runReplicateOp(interpreter, { op: "replicate_run", model, input: modelInput, into: "__video_gen", wait_seconds: 1200 }, options.replicateOptions || {});
    const raw = interpreter.vars.__video_gen; result = { job_id: raw.prediction_id, result: raw.output, video_url: raw.urls?.[0]?.url };
  } else {
    const secret = keyFor(provider)[0];
    if (!secret) throw new Error("Unsupported video provider");
    ownVideoCredential(interpreter, secret, provider);
    throw new Error(`Provider transport for ${provider} is not available in this runtime version`);
  }
  const videoUrl = result.video_url || contentUrl(result.result?.video) || contentUrl(result.result?.video_url) || contentUrl(result.result?.output) || contentUrl(result.result);
  if (!videoUrl && !result.file?.bytes) throw new Error("Video provider finished without a downloadable MP4 result");
  const deliveryHost = videoUrl ? providerMediaHost(provider, videoUrl) : null;
  if (videoUrl && !deliveryHost) throw new Error("Video provider returned an output outside its allowed HTTPS delivery domain");
  let file;
  if (result.file?.bytes) file = result.file;
  else if (options.downloadImpl) file = await options.downloadImpl(videoUrl);
  else {
    const { downloadAsset } = await import("./video-render-node.mjs");
    const fs = await import("node:fs/promises"), os = await import("node:os"), path = await import("node:path");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiworker-video-gen-"));
    try {
      const downloaded = await downloadAsset(videoUrl, { resolve: name => path.join(dir, name) }, [deliveryHost], { maxBytes: 250 * 1024 * 1024, timeoutMs: 60000, deadlineMs: 1200000, media: true, returnInfo: true });
      file = { bytes: new Uint8Array(await fs.readFile(downloaded.path)), mime: downloaded.mime || "video/mp4" };
    } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  }
  const stored = await storeExternalAiFile(interpreter, { name: `video-${provider}-${result.job_id || "result"}.mp4`, mime: file.mime || "video/mp4", bytes: file.bytes });
  const reported = Number(result.cost_usd ?? result.result?.cost_usd);
  const actual = provider === "coremind" ? null : (Number.isFinite(reported) && reported >= 0 ? reported : estimate);
  const output = { video_url: stored.url, seconds, provider, model, provider_job_id: result.job_id || null, estimated_cost_usd: estimate, cost_usd: actual,
    ...(provider === "coremind" ? { coremind_cost_cc: result.cost_cc, coremind_estimate_cc: result.estimated_cost_cc, coremind_free_quota: result.free_quota, sandbox: result.sandbox } : {}),
    cost_basis: provider === "coremind" ? result.cost_basis : (Number.isFinite(reported) && reported >= 0 ? "provider_reported" : "estimated"), key_source: provider === "coremind" ? result.key_source : keySource };
  interpreter.vars[step.into || "clip"] = output;
  interpreter.videoUsage ||= []; interpreter.videoUsage.push({ ...output, status: "succeeded" });
  const quote = provider === "coremind" ? `≈ ${result.estimated_cost_cc} кредитов по прайсу модели` : `estimated $${estimate.toFixed(2)}`;
  interpreter.log(`video generated by ${provider}/${model}; ${quote}${provider === "coremind" && keySource === "platform" && !result.sandbox ? `; actual ${result.cost_cc} credits billed` : ""}`);
  return output;
}

export async function runVideoGenerationOp(interpreter, step, options = {}) {
  const resolved = resolveExternalAiTemplates(step, interpreter.vars);
  return runVideoGeneration(interpreter, resolved, options);
}
