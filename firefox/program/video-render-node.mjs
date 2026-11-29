// Node-only media implementation. Loaded through dynamic import by video.mjs so browser-extension bundles stay Node-free.
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { publicAddresses } from "./public-net.mjs";
import { animationHtml, titleOverlayParams } from "./video-templates.mjs";
import { buildOverlayHtml, fitTitleLayout, seekAllToTime } from "./video-pdx-title.mjs";
import { formatStyle, effectiveVideoStyle, logoOverlayPosition, logoPlateFilter, transitionTimeline, subtitleHtml, subtitleZone, growSubtitlePlate, fitSubtitleText, sceneTextAnimation, splitSubtitleChunks, scheduleVisualBeats, MIN_SUBTITLE_AUTO_SIZE, AI_WORKER_TEXT_SUBTITLE_MIN_PX, scaleSubtitleFontSizePx, n, hex, esc } from "./video-style.mjs";
import { buildAss, assEscape, assTime, VIDEO_FORMATS } from "./video.mjs";
import { buildFinalCardWebsiteOverlay } from "./video-final-card.mjs";
import { musicVolumeUnderSpeech, parseLoudness } from "./video-music-level.mjs";
import { motionFilter, movedBox, sequenceMotions } from "./video-motion.mjs";
import { coverStyleLayers, fitCoverTitle, pickCoverBandTreatment, pickCoverTextTreatment } from "./video-cover.mjs";

const MIME_VIDEO = new Set(["video/mp4", "video/quicktime", "video/webm", "application/octet-stream", "binary/octet-stream"]);
const MIME_IMAGE = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
const LOCK = process.env.AIWORKER_VIDEO_LOCK || path.join(os.tmpdir(), "aiworker-video-render.lock");

export function resolveVideoMusicSelection(settings = {}) {
  if (String(settings.musicUrl || "").trim()) return { kind: "url", url: String(settings.musicUrl), trackId: settings.musicTrackId ?? null };
  if (settings.musicTrack) return { kind: "style_library", trackId: settings.musicTrack.id };
  return null;
}

export async function readVisualAssetData(assetPath, assetMime = '') {
  if (!assetPath) return '';
  try {
    const stat = await fs.stat(assetPath);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return '';
    const bytes = await fs.readFile(assetPath);
    const declared = String(assetMime || '').split(';')[0].trim().toLowerCase();
    let mime = ['image/jpeg', 'image/png', 'image/webp'].includes(declared) ? declared : '';
    if (!mime) {
      if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = 'image/jpeg';
      else if (bytes[0] === 0x89 && bytes.subarray(1, 4).toString() === 'PNG') mime = 'image/png';
      else if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
      else mime = ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' })[path.extname(assetPath).toLowerCase()] || '';
    }
    return mime ? `data:${mime};base64,${bytes.toString('base64')}` : '';
  } catch { return ''; }
}

// owner 16.11.2026: a second video on a node that is rendering another one waited for nothing — it failed at once and raised
// a critical alert («Свой ролик по популярному видео» behind the AI news video). It now waits for the node, polling the lock.
export async function acquireRenderLock(lockPath = LOCK, { waitMs = Number(process.env.AIWORKER_VIDEO_LOCK_WAIT_MS) || 25 * 60 * 1000, pollMs = 15000 } = {}) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try { return await acquireRenderLockOnce(lockPath); }
    catch (error) {
      if (error?.code !== "ENVIRONMENT" || error?.renderBusy !== true || Date.now() + pollMs > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

async function acquireRenderLockOnce(lockPath) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(16).toString("hex");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() })); await handle.close();
      let released = false;
      return { path: lockPath, async release() {
        if (released) return; released = true;
        try { const state = JSON.parse(await fs.readFile(lockPath, "utf8")); if (state.token === token) await fs.unlink(lockPath); } catch {}
      } };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let stale = false;
      try { const state = JSON.parse(await fs.readFile(lockPath, "utf8")); try { process.kill(Number(state.pid), 0); } catch (e) { stale = e?.code === "ESRCH"; } }
      catch { const stat = await fs.stat(lockPath).catch(() => null); stale = !!stat && Date.now() - stat.mtimeMs > 6 * 60 * 60 * 1000; }
      if (stale && attempt === 0) { await fs.unlink(lockPath).catch(() => {}); continue; }
      const busy = new Error("на этом узле уже выполняется сборка другого видео; задание будет повторено после освобождения узла"); busy.code = "ENVIRONMENT"; busy.renderBusy = true; throw busy;
    }
  }
  throw new Error("не удалось получить блокировку сборки видео");
}

export async function withVideoWorkspace(fn, { minFreeBytes = Number(process.env.AIWORKER_VIDEO_MIN_FREE_BYTES) || 2 * 1024 ** 3 } = {}) {
  const root = process.env.AIWORKER_VIDEO_TMP || os.tmpdir();
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  try {
    const stat = await fs.statfs(root);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (free < minFreeBytes) { const err = new Error(`недостаточно свободного места для рендеринга видео: нужно не меньше ${Math.ceil(minFreeBytes / 1024 ** 3)} ГБ`); err.code = "ENVIRONMENT"; throw err; }
  } catch (e) { if (e?.code === "ENVIRONMENT") throw e; }
  const dir = await fs.mkdtemp(path.join(root, "aiworker-video-"));
  try { return await fn({ dir, resolve: (...parts) => path.join(dir, ...parts) }); }
  finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export async function assetFileExists(file) {
  if (typeof file !== "string" || !file) return false;
  try { const stat = await fs.stat(file); return stat.isFile() && stat.size > 0; }
  catch { return false; }
}

async function requireAssetFile(file, label = "медиафайл") {
  if (await assetFileExists(file)) return file;
  const error = new Error(`${label}: локальный файл отсутствует или пустой`);
  error.code = "VIDEO_ASSET_MISSING";
  throw error;
}

export async function ensureAssetFile(asset, workspace, allowedHosts = [], assetLoader = downloadAsset) {
  if (await assetFileExists(asset?.path)) return asset.path;
  if (!asset || typeof asset.url !== "string" || !asset.url) return requireAssetFile(asset?.path, "медиа сцены");
  try {
    asset.path = await assetLoader(asset.url, workspace, Array.isArray(asset.downloadHosts) ? asset.downloadHosts : allowedHosts,
      { maxBytes: asset.kind === "photo" ? 100 * 1024 * 1024 : 250 * 1024 * 1024, timeoutMs: 45000, image: asset.kind === "photo" });
    return await requireAssetFile(asset.path, "повторно загруженное медиа сцены");
  } catch (cause) {
    const error = new Error(`локальный файл сцены недоступен; повторная загрузка не удалась: ${String(cause?.message || cause).slice(0, 180)}`);
    error.code = "VIDEO_ASSET_MISSING";
    error.cause = cause;
    throw error;
  }
}

export function buildFfmpegInvocation(binary, args, { threads = 1, cores = os.cpus().length, memoryMaxMb = 2048, systemd = false, nice = true, ionice = true } = {}) {
  const safeArgs = [...args];
  if (!safeArgs.includes("-threads")) safeArgs.unshift("-threads", String(threads));
  let command = binary, prefix = [];
  if (systemd) {
    command = "systemd-run";
    prefix = ["--scope", "--quiet", "--collect", `--property=CPUQuota=${Math.max(50, Math.floor(cores * 50))}%`, `--property=MemoryMax=${Math.max(512, memoryMaxMb)}M`, "--"];
  }
  if (systemd) {
    if (ionice) prefix.push("ionice", "-c3");
    if (nice) prefix.push("nice", "-n", "15");
    prefix.push(binary);
  } else {
    if (ionice) { command = "ionice"; prefix.push("-c3"); }
    if (nice) {
      if (command === binary) command = "nice";
      else prefix.push("nice");
      prefix.push("-n", "15");
    }
    if (command !== binary) prefix.push(binary);
  }
  return { command, args: [...prefix, ...safeArgs], limits: { threads, cpu_quota: systemd ? Math.max(50, Math.floor(cores * 50)) : null, memory_max_mb: systemd ? memoryMaxMb : null } };
}

/**
 * timeoutMs is the socket's inactivity limit; deadlineMs bounds the whole download, redirects included (a server that
 * trickles a byte every few seconds must not hold the node's render lock for hours — revmux 04-program-steps,
 * 12.11.2026); signal (the run's abort) ends it at once.
 */
export async function downloadAsset(url, workspace, allowedHosts, { maxBytes = 100 * 1024 * 1024, timeoutMs = 45000, deadlineMs = null, signal = null, image = false, audio = false, media = false, returnInfo = false } = {}) {
  let current = String(url || "");
  const deadline = Date.now() + (Number(deadlineMs) > 0 ? Number(deadlineMs) : Math.max(120000, timeoutMs * 5));
  for (let hop = 0; hop <= 4; hop++) {
    if (signal?.aborted) throw new Error("загрузка файла остановлена вместе с запуском");
    if (Date.now() >= deadline) throw new Error("загрузка файла превысила общий лимит времени");
    const parsed = await validatePublicUrl(current, allowedHosts);
    const response = await requestToFile(parsed, workspace.resolve(`asset-${crypto.randomBytes(8).toString("hex")}`), { maxBytes, timeoutMs, deadline, signal, image, audio, media });
    if (response.redirect) { current = new URL(response.redirect, parsed.url).toString(); continue; }
    if (!response.path) throw new Error(`загрузка файла вернула HTTP ${response.status}`);
    return returnInfo ? { path: response.path, mime: response.mime, size: response.bytes } : response.path;
  }
  throw new Error("у файла слишком много перенаправлений");
}

async function validatePublicUrl(raw, allowedHosts) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("адрес файла неверен"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !["", "80", "443"].includes(url.port)) throw new Error("разрешены только публичные http(s)-адреса без логина, пароля и нестандартного порта");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!allowedHosts.some((entry) => host === String(entry).toLowerCase() || host.endsWith(`.${String(entry).toLowerCase()}`))) throw new Error(`домен файла не входит в список разрешённых: ${host}`);
  // the node's one public-address rule (public-net.mjs); the copy that lived here missed 192.0.2/24, 240/4, 6to4 and more
  const addresses = await publicAddresses(host);
  if (!addresses) throw new Error("адрес файла указывает на закрытую или локальную сеть");
  return { url, host, addresses };
}

function requestToFile(parsed, filePath, { maxBytes, timeoutMs, deadline = Infinity, signal = null, image, audio, media }) {
  const transport = parsed.url.protocol === "https:" ? https : http, addr = parsed.addresses[0];
  let timer = null, onAbort = null;
  return new Promise((resolve, reject) => {
    // the overall deadline and the run's abort destroy the request and its response (pipeline then rejects and unlinks)
    const stop = (message) => { const error = new Error(message); req.destroy(error); reject(error); };
    const remaining = deadline - Date.now();
    if (Number.isFinite(remaining)) timer = setTimeout(() => stop("загрузка файла превысила общий лимит времени"), Math.max(0, remaining));
    if (signal) { onAbort = () => stop("загрузка файла остановлена вместе с запуском"); signal.addEventListener("abort", onAbort, { once: true }); }
    const req = transport.request(parsed.url, { method: "GET", timeout: timeoutMs, lookup: (_host, opts, cb) => (opts?.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)), headers: { Accept: image ? "image/jpeg,image/png,image/webp,image/avif" : audio ? "audio/mpeg,audio/wav,audio/*" : media ? "image/*,video/*,audio/*,application/octet-stream" : "video/mp4,video/webm,video/quicktime,application/octet-stream" } }, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400 && res.headers.location) { res.resume(); resolve({ redirect: res.headers.location }); return; }
      if (status < 200 || status >= 300) { res.resume(); resolve({ status }); return; }
      const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const ext = path.extname(parsed.url.pathname).toLowerCase();
      const genericMediaExtension = /\.(?:png|jpe?g|webp|avif|mp4|mov|webm|mp3|wav|ogg|m4a|aac|flac)$/i.test(ext);
      const allowedMime = image ? MIME_IMAGE.has(type) : audio ? type.startsWith("audio/") || type === "application/octet-stream" : media
        ? MIME_IMAGE.has(type) || MIME_VIDEO.has(type) || type.startsWith("audio/") || ((type === "application/octet-stream" || type === "binary/octet-stream") && genericMediaExtension)
        : MIME_VIDEO.has(type);
      if (!allowedMime) { res.destroy(); reject(new Error(`тип скачанного файла не разрешён: ${type || "неизвестен"}`)); return; }
      const size = Number(res.headers["content-length"] || 0);
      if (size > maxBytes) { res.destroy(); reject(new Error("файл превышает разрешённый размер")); return; }
      let bytes = 0;
      res.on("data", (chunk) => { bytes += chunk.length; if (bytes > maxBytes) { res.destroy(new Error("файл превышает разрешённый размер")); } });
      const out = createWriteStream(filePath, { flags: "wx", mode: 0o600 });
      pipeline(res, out).then(() => resolve({ path: filePath, status, bytes, mime: type }), async (e) => { await fs.unlink(filePath).catch(() => {}); reject(e); });
    });
    req.on("timeout", () => req.destroy(new Error("загрузка файла превысила лимит времени")));
    req.on("error", reject); req.end();
  }).finally(() => { clearTimeout(timer); if (onAbort) signal.removeEventListener("abort", onAbort); }).then(async (result) => {
    if (result.path && result.bytes < 1) { await fs.unlink(result.path).catch(() => {}); throw new Error("скачанный файл пустой"); }
    return result;
  });
}

export async function mediaDuration(file) {
  const result = await runTool("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file], { timeoutMs: 15000, nice: false, ionice: false });
  const value = Number(result.stdout.trim());
  if (!Number.isFinite(value) || value <= 0) throw new Error("ffprobe не определил длительность аудио");
  return value;
}

/** Integrated loudness of a part of a file; null when it cannot be measured (the chosen music volume is then kept). */
export async function integratedLoudness(ffmpeg, file, start, duration) {
  try {
    const report = await runTool(ffmpeg, ["-hide_banner", "-nostats", "-ss", String(start), "-t", String(duration), "-i", file, "-map", "0:a:0", "-af", "ebur128", "-f", "null", "-"], { timeoutMs: 60000, nice: false, ionice: false });
    return parseLoudness(report.stderr);
  } catch { return null; }
}

export async function mediaInfo(file) {
  const r = await runTool("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file], { timeoutMs: 15000, nice: false, ionice: false });
  let data; try { data = JSON.parse(r.stdout); } catch { throw new Error("ffprobe не прочитал скачанный клип"); }
  return { duration: Math.max(0, Number(data.format?.duration) || 0), video: (data.streams || []).some((x) => x.codec_type === "video"), audio: (data.streams || []).some((x) => x.codec_type === "audio") };
}

/** Normalize an uploaded talking video to H.264/AAC at no more than 1080p, retaining its original orientation and audio. */
export async function normalizeBrollSource(input, workspace, { maxDuration = 600, name = "broll-normalized.mp4" } = {}) {
  const raw = await runTool("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", input], { timeoutMs: 20000, nice: false, ionice: false });
  const probe = JSON.parse(raw.stdout), video = (probe.streams || []).find((s) => s.codec_type === "video"), audio = (probe.streams || []).find((s) => s.codec_type === "audio");
  const duration = Number(probe.format?.duration || 0);
  if (!video || !audio) throw new Error("для монтажа нужно видео со звуковой дорожкой");
  if (!(duration > 1 && duration <= maxDuration)) throw new Error(`длительность исходного видео должна быть от 1 до ${maxDuration} секунд`);
  const output = workspace.resolve(name);
  await runFfmpeg(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0",
    "-vf", "scale=w='if(gte(iw/ih,1),min(1080,iw),-2)':h='if(gte(iw/ih,1),-2,min(1080,ih))',setsar=1", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output], { threads: 2, timeoutMs: Math.max(120000, duration * 1000 * 4) });
  const rotation = Number(video.tags?.rotate ?? (video.side_data_list || []).find((row) => Number(row.rotation))?.rotation ?? 0);
  const rotated = Math.abs(rotation) % 180 === 90, width = Number(rotated ? video.height : video.width) || 0, height = Number(rotated ? video.width : video.height) || 0;
  return { path: output, duration, width, height, format: width >= height ? "16:9" : "9:16" };
}

/**
 * ADR 671: join the owner's normalized clips in the given order into one continuous talking source. Every clip is fitted
 * into the first clip's frame (letterboxed, never cropped), 30 fps, audio resampled to 48 kHz stereo, so the B-roll plan,
 * subtitles and render see a single video. One clip is returned unchanged.
 */
export async function concatBrollSources(clips, workspace, { maxDuration = 600, threads = 2 } = {}) {
  const rows = (Array.isArray(clips) ? clips : []).filter((clip) => clip?.path);
  if (!rows.length) throw new Error("нет клипов для монтажа");
  if (rows.length === 1) return { ...rows[0], clip_starts: [0] };
  const total = rows.reduce((sum, clip) => sum + Math.max(0, Number(clip.duration) || 0), 0);
  if (!(total > 1 && total <= maxDuration)) throw new Error(`общая длительность клипов должна быть от 1 до ${maxDuration} секунд`);
  const even = (value) => Math.max(2, Math.round((Number(value) || 0) / 2) * 2);
  const width = even(rows[0].width || 1080), height = even(rows[0].height || 1920);
  const args = ["-hide_banner", "-loglevel", "error", "-y"], graph = [];
  rows.forEach((clip) => args.push("-i", clip.path));
  rows.forEach((_, i) => graph.push(`[${i}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[v${i}]`,
    `[${i}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`));
  graph.push(`${rows.map((_, i) => `[v${i}][a${i}]`).join("")}concat=n=${rows.length}:v=1:a=1[v][a]`);
  const output = workspace.resolve("broll-joined.mp4");
  await runFfmpeg(process.env.AIWORKER_FFMPEG || "ffmpeg", [...args, "-filter_complex", graph.join(";"), "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output],
  { threads, timeoutMs: Math.max(120000, total * 1000 * 4) });
  const starts = []; let at = 0;
  for (const clip of rows) { starts.push(Math.round(at * 1000) / 1000); at += Math.max(0, Number(clip.duration) || 0); }
  let duration = total; try { duration = await mediaDuration(output); } catch {}
  return { path: output, duration, width, height, format: width >= height ? "16:9" : "9:16", clip_starts: starts };
}

export async function extractBrollAudio(source, workspace) {
  const output = workspace.resolve("broll-audio.mp3");
  await runFfmpeg(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", output]);
  const stat = await fs.stat(output);
  if (stat.size < 100 || stat.size > 15 * 1024 * 1024) throw new Error("аудиодорожка для транскрибации превышает лимит 15 МБ");
  return output;
}

export async function brollAudioBase64(file) { return (await fs.readFile(file)).toString("base64"); }

/** A long spoken phrase becomes several captions of at most two lines; each takes its share of the time by length. */
export function splitCaption(row, maxChars) {
  const start = Number(row.start), end = Number(row.end), words = String(row.text || "").trim().split(/\s+/u).filter(Boolean), parts = [];
  for (const word of words) { const last = parts.at(-1); if (last && `${last} ${word}`.length <= maxChars) parts[parts.length - 1] = `${last} ${word}`; else parts.push(word); }
  const total = parts.reduce((sum, part) => sum + part.length, 0) || 1; let at = start;
  return parts.map((text) => { const length = (end - start) * text.length / total, out = { text, start: at, end: at + length, duration: length }; at += length; return out; });
}

export async function writeBrollSubtitles(transcript, format, options, workspace) {
  const limit = options.maxChars || ({ "9:16": 17, "4:5": 17, "1:1": 17 }[format] || 42);
  const rows = (Array.isArray(transcript) ? transcript : []).filter((row) => Number(row?.end) > Number(row?.start)).flatMap((row) => splitCaption(row, limit * 2));
  const ass = buildAss(rows, { format, style: options.style || "bottom_bar", font: options.font || "Arial", size: options.size || 58,
    color: options.color || "#FFFFFF", highlight: options.highlight || "#F6D65E", background: options.background !== false,
    position: options.position || "bottom", // 42 characters of the 58 px font are wider than a vertical frame: the line ran off both edges
    maxWords: options.maxWords || 8, maxChars: limit, autoSize: true });
  const file = workspace.resolve("broll-subtitles.ass"); await fs.writeFile(file, ass, { mode: 0o600 }); return file;
}

/** Overlay cutaways on a continuous normalized base; the original audio is mapped from t=0 to the full output duration. */
export async function renderBrollVideo({ source, overlays = [], subtitlesPath = null, logoPath = null, format, duration, workspace, threads = 2 }) {
  const [width, height] = VIDEO_FORMATS[format] || [];
  if (!width || !height) throw new Error(`неподдерживаемый B-roll формат ${format}`);
  const total = Math.max(1, Number(duration) || 0), ffmpeg = process.env.AIWORKER_FFMPEG || "ffmpeg", args = ["-hide_banner", "-loglevel", "error", "-y", "-i", source];
  const entries = overlays.filter((x) => x && Number(x.end) > Number(x.start) && (x.kind === "zoom" || x.path));
  for (const row of entries) {
    if (row.kind === "zoom") { args.push("-i", source); continue; }
    if (!row.path) continue;
    if (row.image) args.push("-loop", "1", "-framerate", "30", "-i", row.path);
    else args.push("-stream_loop", "-1", "-i", row.path);
  }
  const logoIndex = logoPath ? entries.length + 1 : -1;
  if (logoPath) args.push("-i", logoPath);
  const graph = [`[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1[base]`];
  let prior = "base", inputIndex = 1;
  for (let index = 0; index < entries.length; index++) {
    const row = entries[index], start = Math.max(0, Number(row.start) || 0), end = Math.min(total, Number(row.end) || start), durationRow = Math.max(.1, end - start);
    if (row.kind === "zoom") {
      const zoom = Math.max(1.08, Math.min(1.45, Number(row.zoom) || 1.18)), x = Math.max(0, Math.min(1, Number(row.focus_x) || .5)), y = Math.max(0, Math.min(1, Number(row.focus_y) || .5));
      graph.push(`[${inputIndex}:v]trim=start=${start.toFixed(3)}:end=${end.toFixed(3)},setpts=PTS-STARTPTS,crop=iw/${zoom}:ih/${zoom}:(iw-ow)*${x}:(ih-oh)*${y},scale=${width}:${height},setsar=1,setpts=PTS+${start.toFixed(3)}/TB[z${index}]`); inputIndex++;
      graph.push(`[${prior}][z${index}]overlay=0:0:eof_action=pass:enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'[v${index}]`);
    } else {
      graph.push(`[${inputIndex}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,trim=duration=${durationRow.toFixed(3)},setpts=PTS-STARTPTS+${start.toFixed(3)}/TB[o${index}]`); inputIndex++;
      graph.push(`[${prior}][o${index}]overlay=0:0:eof_action=pass:enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'[v${index}]`);
    }
    prior = `v${index}`;
  }
  if (logoPath) {
    graph.push(`[${logoIndex}:v]scale=${Math.round(width * .12)}:-1:force_original_aspect_ratio=decrease[brandlogo]`);
    graph.push(`[${prior}][brandlogo]overlay=${Math.round(width * .04)}:${Math.round(height * .04)}:eof_action=pass[vlogo]`); prior = "vlogo";
  }
  const subtitle = subtitlesPath ? `subtitles=filename='${filterPath(subtitlesPath)}',` : "";
  graph.push(`[${prior}]${subtitle}format=yuv420p[vout]`);
  graph.push(`[0:a:0]apad,atrim=duration=${total.toFixed(3)},asetpts=PTS-STARTPTS[aout]`);
  const output = workspace.resolve(`broll-${format.replace(":", "x")}.mp4`);
  await runFfmpeg(ffmpeg, [...args, "-filter_complex_threads", "1", "-filter_complex", graph.join(";"), "-map", "[vout]", "-map", "[aout]", "-t", total.toFixed(3), "-threads", String(Math.max(1, Math.min(8, threads))),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output],
    { threads: Math.max(1, Math.min(8, threads)), timeoutMs: Math.max(120000, total * 1000 * 5) });
  return output;
}

export async function renderAnimation(context, workspace, name, params = {}, format = "9:16") {
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  const opened = await openIsolatedPage(context), page = opened.page;
  try {
    await page.setViewportSize({ width, height });
    await page.setContent(animationHtml(name, params, { width, height }), { waitUntil: "load", timeout: 10000 });
    await page.waitForTimeout(850);
    const target = workspace.resolve(`animation-${crypto.randomBytes(6).toString("hex")}.png`);
    await page.screenshot({ path: target, omitBackground: true, animations: "disabled" });
    return target;
  } finally { await opened.close(); }
}

export async function renderCustomAnimation(context, workspace, definition = {}, params = {}, format = "9:16") {
  const html = String(definition.html || "").slice(0, 10000), css = String(definition.css || "").slice(0, 8000), js = String(definition.js || "").slice(0, 4000);
  if (!html.trim()) throw new Error("custom_animation.html не должен быть пустым");
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  const opened = await openIsolatedPage(context, { blockRequests: true }), page = opened.page, target = workspace.resolve(`custom-animation-${crypto.randomBytes(6).toString("hex")}.png`);
  try {
    await page.setViewportSize({ width, height });
    const values = JSON.stringify(params && typeof params === "object" ? params : {}).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const markup = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "").replace(/<object\b[\s\S]*?<\/object>/gi, "");
    const script = js.replace(/<\/script/gi, "<\\/script");
    const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; navigate-to 'none"><style>*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}body{position:relative}${css}</style></head><body>${markup}<script>window.params=${values};${script}</script></body></html>`;
    await opened.load(doc, 5000);
    await page.waitForTimeout(Math.max(250, Math.min(3500, Number(definition.capture_after_ms) || 850)));
    await page.screenshot({ path: target, omitBackground: true, animations: "disabled", timeout: 5000 });
    return target;
  } finally { await opened.close(); }
}

/** Capture versioned HTML/CSS/JS motion as transparent frames and encode a small alpha WebM for a scene or overlay. */
export async function renderAnimationClip(context, workspace, name, params = {}, format = "9:16", duration = 4, opts = {}) {
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  return captureAnimationVideo(context, workspace, animationHtml(name, params, { width, height }), { width, height, duration, ...opts });
}

export async function renderCustomAnimationClip(context, workspace, definition = {}, params = {}, format = "9:16", duration = 4, opts = {}) {
  const html = String(definition.html || "").slice(0, 10000), css = String(definition.css || "").slice(0, 8000), js = String(definition.js || "").slice(0, 4000);
  if (!html.trim()) throw new Error("custom_animation.html не должен быть пустым");
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  const values = JSON.stringify(params && typeof params === "object" ? params : {}).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const markup = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "").replace(/<object\b[\s\S]*?<\/object>/gi, "");
  const script = js.replace(/<\/script/gi, "<\\/script");
  const document = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; navigate-to 'none"><style>*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent;position:relative}${css}</style></head><body>${markup}<script>window.params=${values};${script}</script></body></html>`;
  return captureAnimationVideo(context, workspace, document, { width, height, duration, ...opts, blockRequests: true, initialDelay: Number(definition.capture_after_ms) || 0 });
}

async function captureAnimationVideo(context, workspace, html, { width, height, duration = 4, ffmpeg = process.env.AIWORKER_FFMPEG || "ffmpeg", threads = 1, timeoutMs = 120000, blockRequests = false, initialDelay = 0, pdx = null } = {}) {
  const seconds = Math.max(1, Math.min(pdx ? 60 : 6, Number(duration) || 4)), fps = 15, frames = Math.max(15, Math.ceil(seconds * fps));
  const frameDir = workspace.resolve(`animation-frames-${crypto.randomBytes(5).toString("hex")}`), output = workspace.resolve(`animation-${crypto.randomBytes(5).toString("hex")}.webm`);
  await fs.mkdir(frameDir, { mode: 0o700 });
  const opened = await openIsolatedPage(context, { blockRequests });
  try {
    const { page } = opened;
    if (pdx) await page.route("**/*", route => {
      let host = ""; try { host = new URL(route.request().url()).hostname; } catch {}
      return ["fonts.googleapis.com", "fonts.gstatic.com"].includes(host) ? route.continue() : route.abort();
    });
    await page.setViewportSize({ width, height });
    if (blockRequests) await opened.load(html, 10000);
    else await page.setContent(html, { waitUntil: "load", timeout: 10000 });
    if (pdx) {
      await page.evaluate(() => document.fonts.ready);
      const fitResult = await page.evaluate(fitSubtitleText);
      if (fitResult?.overflow) throw new Error(`Субтитры ${fitResult.size}px не помещаются в безопасную область кадра (${fitResult.textHeight}px текста из ${fitResult.maxHeight}px).`);
      await page.evaluate(growSubtitlePlate);
      await page.evaluate(() => { const el = document.querySelector('.pdx-subtitle-text:not([data-fit-max]):not([data-fit-fixed-size])'); if (el) { let size = parseFloat(el.style.fontSize); while (el.scrollHeight > el.parentElement.clientHeight - 140 && size > 56) { size -= 16/3; el.style.fontSize = `${size}px`; } } });
    }
    if (initialDelay > 0) await page.waitForTimeout(Math.max(0, Math.min(3500, initialDelay)));
    await page.evaluate(() => document.getAnimations().forEach((animation) => animation.pause()));
    for (let frame = 0; frame < frames; frame++) {
      await page.evaluate((time) => document.getAnimations().forEach((animation) => { animation.pause(); animation.currentTime = time; }), frame / fps * 1000);
      if (pdx) {
        await seekAllToTime(page, frame / fps);
        await page.evaluate(({t, title, seed}) => {
          const el = document.getElementById('pdx-title'); if (!el) return;
          const wm = document.getElementById('pdx-watermark');
          if (wm && wm.dataset.moving === '1') {
            const W=innerWidth,H=innerHeight,w=wm.offsetWidth,h=wm.offsetHeight;
            wm.style.left = `${(W-w)/2+(W-w)/2.35*Math.sin(t*(.31+(seed%4)*.04)+.7+(seed%7)*.41)}px`;
            // under the logo and above the caption plate: the mark never lies on either of them
            const bound = Number(wm.dataset.zoneTop) || 0, tall = wm.getBoundingClientRect().height, from = H*.12, room = bound - from - tall;
            const bandTop = Number(wm.dataset.bandTop) || 0, bandBottom = Number(wm.dataset.bandBottom) || 0;
            if (bandBottom > bandTop) {
              // the padding of the mark is empty: only its letters must stay inside the band
              if (!wm.dataset.fitted) { wm.dataset.fitted = '1'; wm.style.padding = '0'; let size = parseFloat(getComputedStyle(wm).fontSize); while (size > 24 && (wm.getBoundingClientRect().height > bandBottom - bandTop || wm.getBoundingClientRect().width > W * .9)) { size -= 4; wm.style.fontSize = `${size}px`; } }
              const hh = wm.offsetHeight, rect = wm.getBoundingClientRect(), slack = Math.max(0, bandBottom - bandTop - rect.height);
              wm.style.left = `${(W-wm.offsetWidth)/2 + Math.max(0,(W-rect.width)/2)*.8*Math.sin(t*(.31+(seed%4)*.04)+.7+(seed%7)*.41)}px`;
              wm.style.top = `${bandTop + (rect.height-hh)/2 + slack/2*(1+Math.cos(t*(.23+(seed%3)*.05)+1.1+(seed%5)*.53))}px`;
            } else if (bound > 0) wm.style.top = `${from + (tall-h)/2 + Math.max(0,room)/2 * (1 + Math.cos(t*(.23+(seed%3)*.05)+1.1+(seed%5)*.53))}px`;
            else wm.style.top = `${(H-h)/2+(H-h)/2.8*Math.cos(t*(.23+(seed%3)*.05)+1.1+(seed%5)*.53)}px`;
          }
          const d = title.duration, fade = Math.min(.3, d / 3);
          el.style.opacity = String((title.hide_effect !== 'none' && t >= d) ? 0 : (title.effect === 'fade' ? Math.min(1, t / fade) : 1) * (title.hide_effect === 'fade' ? Math.min(1, Math.max(0,(d-t)/fade)) : 1));
          el.style.transform = title.effect === 'zoom' ? `scale(${.7 + .3 * Math.min(1,t/fade)})` : '';
        }, {t: frame / fps, title: pdx.title, seed: pdx.seed || 0});
      }
      await captureFrame(page, path.join(frameDir, `frame-${String(frame).padStart(4, "0")}.png`));
    }
  } finally { await opened.close(); }
  try {
  await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-framerate", String(fps), "-i", path.join(frameDir, "frame-%04d.png"), "-an", "-t", seconds.toFixed(3), "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "5", "-threads", String(threads), "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", output], { threads, timeoutMs });
  } finally { await fs.rm(frameDir, { recursive: true, force: true }); }
  return output;
}

/** One frame: a busy node (ffmpeg of another scene) can miss 5 s once; retry with a longer budget before failing the whole render. */
export async function captureFrame(page, target, timeouts = [5000, 20000]) {
  let last;
  for (const timeout of timeouts) {
    try { return await page.screenshot({ path: target, omitBackground: true, timeout }); }
    catch (error) { last = error; if (!/Timeout/i.test(String(error?.message || error))) throw error; }
  }
  throw last;
}

/** The address a client's animation document is served at: never fetched, the page's route answers it. */
export const SANDBOXED_ANIMATION_URL = "https://custom-animation.invalid/";

/**
 * A page for one animation, in its own browser context when the browser allows it. blockRequests (client HTML/CSS/JS):
 * page.route alone does not see a popup's first request (Playwright), so (revmux 04-program-steps, 12.11.2026):
 * - the document is served with CSP «sandbox allow-scripts» — no popups (window.open, target=_blank) and no top navigation;
 * - every other request of the page, and of the isolated context, is refused before any page exists;
 * - a popup that appears anyway is closed at once.
 */
export async function openIsolatedPage(context, { blockRequests = false } = {}) {
  const source = typeof context === "function" ? await context() : context;
  const browser = typeof source?.browser === "function" ? source.browser() : null;
  const isolated = browser ? await browser.newContext({ javaScriptEnabled: true, serviceWorkers: "block" }) : source;
  if (!isolated?.newPage) throw new Error("для HTML-анимации узлу нужен Playwright/Chromium");
  if (blockRequests && isolated !== source) await isolated.route("**/*", (route) => route.abort().catch(() => {}));
  const page = await isolated.newPage();
  let html = "";
  if (blockRequests) {
    await page.route("**/*", (route) => {
      const request = route.request();
      if (request.url() === SANDBOXED_ANIMATION_URL && request.isNavigationRequest() && request.frame() === page.mainFrame() && html)
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", headers: { "Content-Security-Policy": "sandbox allow-scripts" }, body: html }).catch(() => {});
      return route.abort().catch(() => {});
    });
    page.on("popup", (popup) => { popup.close().catch(() => {}); });
  }
  return {
    page,
    /** Load the client's document sandboxed (blockRequests) — it is served once; a reload or navigation is refused. */
    async load(doc, timeout) {
      html = doc;
      try { await page.goto(SANDBOXED_ANIMATION_URL, { waitUntil: "load", timeout }); }
      finally { html = ""; }
    },
    async close() { await page.close().catch(() => {}); if (isolated !== source) await isolated.close().catch(() => {}); },
  };
}

function hasRenderContext(context) {
  return typeof context === "function" || !!context?.newPage;
}

/** Render, inspect every output, and allow exactly one parameter-corrected retry. */
export async function renderVideo(options) {
  const run = await runWithQualityRetry(async (settings, attempt) => renderVideoOnce({ ...options, settings, attempt }),
    (file, attempt, settings) => checkRenderedVideo(file, { ...options, settings }, attempt), options.settings || {}, options.scenes || []);
  return { path: run.result, quality: run.quality, samples: run.quality.samples, rerender_count: run.rerender_count, warning: run.warning };
}

export async function runWithQualityRetry(renderOnce, checkOnce, settings = {}, scenes = []) {
  let result = await renderOnce(settings, 0), quality = await checkOnce(result, 0, settings);
  const correction = qualityRetrySettings(quality, settings, scenes);
  let rerenderCount = 0;
  if (!quality.passed && correction) {
    rerenderCount = 1;
    const correctedSettings = { ...settings, ...correction };
    result = await renderOnce(correctedSettings, 1);
    const second = await checkOnce(result, 1, correctedSettings);
    quality = { ...second, attempts: [quality, second] };
  }
  const warning = quality.passed ? null : quality.checks.filter((x) => x.status === "failed").map((x) => x.reason).join("; ");
  return { result, quality, rerender_count: rerenderCount, warning };
}

export function qualityRetrySettings(quality, settings = {}, scenes = []) {
  const failed = new Set((quality?.checks || []).filter((x) => x.status === "failed").map((x) => x.code));
  if (!failed.size) return null;
  const patch = {};
  if (failed.has("hook_text")) {
    if (Number(settings.hookDuration || 1.6) > 2) patch.hookDuration = 1.6;
  }
  if (failed.has("subtitle_size")) {
    const current = Number(settings.subtitleOverrides?.pixel_size || settings.fontSize || 0);
    patch.subtitleOverrides = { ...(settings.subtitleOverrides || {}), pixel_size: Math.max(current, 68) };
  }
  if (failed.has("subtitle_contrast")) patch.subtitleOverrides = { ...(patch.subtitleOverrides || settings.subtitleOverrides || {}), box_opacity: 1, box_color: "#000000", text_color: "#FFFFFF" };
  if (failed.has("subtitle_safe_zone")) patch.subtitleOverrides = { ...(patch.subtitleOverrides || settings.subtitleOverrides || {}), position: "bottom", offset_left: 8, offset_right: 8, offset_bottom: 22 };
  if (failed.has("hook_safe_zone")) patch.hookTop = 12;
  if (failed.has("audio_loudness")) { patch.loudnessTarget = -16; patch.loudnessTruePeak = -2; }
  return Object.keys(patch).length ? patch : null;
}

export async function checkRenderedVideo(file, options, attempt = 0) {
  const { format, scenes = [], settings = {}, workspace } = options;
  const checks = [], samples = {};
  const add = (code, ok, reason, evidence = null) => checks.push({ code, status: ok ? "passed" : "failed", reason, ...(evidence === null ? {} : { evidence }) });
  let probe = null;
  try {
    const raw = await runTool("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { timeoutMs: 20000, nice: false, ionice: false });
    probe = JSON.parse(raw.stdout);
  } catch (error) { add("probe", false, `ffprobe не прочитал MP4: ${String(error.message).slice(0, 180)}`); }
  const video = (probe?.streams || []).find((x) => x.codec_type === "video"), audio = (probe?.streams || []).find((x) => x.codec_type === "audio");
  const duration = Number(probe?.format?.duration || 0), [expectedWidth, expectedHeight] = VIDEO_FORMATS[format] || [];
  add("format", !!video && video.width === expectedWidth && video.height === expectedHeight && video.codec_name === "h264",
    video ? `Формат ${video.width}×${video.height}, ожидался ${expectedWidth}×${expectedHeight} H.264.` : "В MP4 отсутствует видеодорожка.", video ? { width: video.width, height: video.height, codec: video.codec_name } : null);
  add("duration", duration > 0.5 && duration <= 600, `Длительность ${duration.toFixed(2)} с${duration > 0.5 && duration <= 600 ? "" : ", допустимо 0.5–600 с"}.`, duration);
  try {
    const marks = [Math.min(.65, Math.max(.1, duration * .08)), Math.max(.1, duration * .5), Math.max(.1, duration - .25)];
    for (const [index, name] of ["hook", "subtitles", "end_card"].entries()) {
      const target = workspace.resolve(`quality-${format.replace(":", "x")}-${attempt}-${name}.jpg`);
      await runTool(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", marks[index].toFixed(3), "-i", file, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "3", target], { timeoutMs: 30000, nice: false, ionice: false });
      const stat = await fs.stat(target); samples[name] = target;
      add(`sample_${name}`, stat.size > 500, `Кадр «${name}» сохранён для проверки (${stat.size} байт).`, { bytes: stat.size, at: marks[index] });
    }
  } catch (error) { add("sample_frames", false, `Не удалось извлечь проверочные кадры: ${String(error.message).slice(0, 180)}`); }

  const profile = settings.professionalProfile !== false;
  const brandSettings = formatStyle(settings.brandStyle, format);
  const effective = effectiveVideoStyle(brandSettings, format, { enabled: profile, overrides: { subtitle: settings.subtitleOverrides || {} } });
  const sub = effective.subtitle || {};
  const vertical = ["9:16", "4:5"].includes(format);
  const safe = vertical ? (Number(sub.offset_bottom ?? 22) >= 18 && Number(sub.offset_left ?? 8) >= 6 && Number(sub.offset_right ?? 8) >= 6 && Number(sub.offset_top ?? 12) >= 8)
    : (Number(sub.offset_bottom ?? 10) >= 6 && Number(sub.offset_left ?? 6) >= 4 && Number(sub.offset_right ?? 6) >= 4 && Number(sub.offset_top ?? 7) >= 4);
  add("subtitle_safe_zone", sub.mode === "none" || safe, safe ? "Текстовые поля находятся внутри безопасных полей формата." : "Позиция титров выходит за заданные безопасные поля.", { format, offsets: { left: sub.offset_left, right: sub.offset_right, top: sub.offset_top, bottom: sub.offset_bottom } });
  const hookRequired = !!String(settings.hookText || "").trim();   // owner 04.11.2026: no automatic hook, it repeated the first subtitle
  const titleTop = Number(settings.hookTop ?? effective.title?.offset_top ?? (vertical ? 12 : 7));
  const titleSafe = !hookRequired || (titleTop >= (vertical ? 12 : 7) && titleTop <= (vertical ? 68 : 80));
  add("hook_safe_zone", titleSafe, !hookRequired ? "Хук отключён настройкой; проверка не требуется." : titleSafe ? `Хук расположен в безопасной зоне (${titleTop}% сверху).` : `Хук на отметке ${titleTop}% выходит из безопасной зоны.`, { configured: hookRequired, offset_top: titleTop, format });
  const fontScale = Number(settings.subtitleFontScale) || 1;
  const size = scaleSubtitleFontSizePx(Number(sub.pixel_size || settings.fontSize || sub.fallback_pixel_size || 58), fontScale), minSize = fontScale > 1 ? AI_WORKER_TEXT_SUBTITLE_MIN_PX : vertical ? 48 : 36;
  const contrast = contrastRatio(String(sub.text_color || settings.color || "#FFFFFF"), String(sub.box_color || "#000000"));
  const boxOpacity = Number(sub.box_opacity ?? (settings.background === false ? 0 : .82)), outline = Number(sub.outline ?? settings.outline ?? 3);
  add("subtitle_size", sub.mode === "none" || size >= minSize, `Размер титров ${size || "не задан"} px; минимум ${minSize} px для ${format} (${expectedWidth}×${expectedHeight}).`, { size, min: minSize, frame_width: expectedWidth, frame_height: expectedHeight });
  const contrastOk = (boxOpacity >= .5 && contrast >= 4.5) || (contrast >= 4.5 && outline >= 3);
  add("subtitle_contrast", sub.mode === "none" || contrastOk,
    `Контраст текста ${contrast.toFixed(1)}:1; непрозрачность плашки ${boxOpacity.toFixed(2)}, обводка ${outline} px.`, { ratio: contrast, box_opacity: boxOpacity, outline });
  const hook = String(settings.hookText || "").trim();
  add("hook_text", !hookRequired || (!!hook && Number(settings.hookDuration || 1.6) <= 2), !hookRequired ? "Хук отключён настройкой; проверка не требуется." : hook ? `Хук задан в первые ${Number(settings.hookDuration || 1.6).toFixed(1)} с.` : "В первые секунды отсутствует текст хука.", { configured: hookRequired, text: hook.slice(0, 120), duration: Number(settings.hookDuration || 1.6) });
  const hasEndCard = !!settings.outro || !!brandSettings.final_frame?.image_asset_id || !!brandSettings.final_frame?.video_asset_id || scenes.some((x) => x.is_final || x.is_postfinal_scene);
  const requiresEndCard = !!(brandSettings.final_frame?.image_asset_id || brandSettings.final_frame?.video_asset_id || settings.outro);
  add("end_card", !requiresEndCard || hasEndCard, requiresEndCard ? (hasEndCard ? "Настроенная финальная карточка присутствует в сборке." : "Настроенная финальная карточка не попала в сборку.") : "Финальная карточка для этого стиля не настроена; проверка не требуется.", { configured: requiresEndCard, present: hasEndCard });
  if (!audio) add("audio", false, "В MP4 отсутствует аудиодорожка.");
  else {
    let loudness = null;
    try {
      const measured = await runTool(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", `loudnorm=I=${Number(effective.loudness_target ?? -14)}:TP=${Number(effective.loudness_true_peak ?? -1)}:LRA=11:print_format=json`, "-f", "null", "-"], { timeoutMs: 60000, nice: false, ionice: false });
      const json = measured.stderr.match(/\{[\s\S]*?\}/g)?.at(-1); loudness = json ? JSON.parse(json) : null;
    } catch {}
    const integrated = Number(loudness?.input_i), truePeak = Number(loudness?.input_tp), target = Number(settings.loudnessTarget ?? effective.loudness_target ?? -14);
    const peakTarget = Number(settings.loudnessTruePeak ?? effective.loudness_true_peak ?? -1), maxTruePeak = Math.min(0, peakTarget + 1.2);
    const measuredOk = Number.isFinite(integrated) && Number.isFinite(truePeak) && Math.abs(integrated - target) <= 2 && truePeak <= maxTruePeak;
    add("audio_loudness", measuredOk, loudness ? `Громкость ${integrated.toFixed(1)} LUFS (цель ${target}), пик ${truePeak.toFixed(1)} dBTP (допустимо не выше ${maxTruePeak.toFixed(1)} dBTP с учётом AAC).` : "Не удалось измерить LUFS и true peak.", loudness ? { integrated, true_peak: truePeak, target, peak_target: peakTarget, maximum_true_peak: maxTruePeak } : null);
  }
  return { passed: checks.every((x) => x.status === "passed"), checks, duration, format, samples, rerender_count: attempt };
}

export async function qualityFramesBase64(samples) {
  const rows = [];
  for (const label of ["hook", "subtitles", "end_card"]) {
    const file = samples?.[label];
    if (!file) continue;
    const bytes = await fs.readFile(file);
    rows.push({ label, mime_type: "image/jpeg", base64: bytes.toString("base64") });
  }
  return rows;
}

function contrastRatio(foreground, background) {
  const luminance = (color) => {
    const values = (String(color).match(/^#([0-9a-f]{6})$/i)?.[1] || "ffffff").match(/../g).map((x) => parseInt(x, 16) / 255).map((x) => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
    return .2126 * values[0] + .7152 * values[1] + .0722 * values[2];
  };
  const [a, b] = [luminance(foreground), luminance(background)].sort((x, y) => y - x);
  return (a + .05) / (b + .05);
}

export async function extractCoverFrame(source, workspace, atSeconds = 0) {
  await requireAssetFile(source, "источник обложки");
  const target = workspace.resolve(`cover-frame-${crypto.randomBytes(5).toString("hex")}.jpg`);
  if (await sniffMediaKind(source) === "image") { await fs.copyFile(source, target); return target; }
  await runFfmpeg(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(Math.max(0, Number(atSeconds) || 0)), "-i", source,
    "-frames:v", "1", "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920", "-q:v", "2", target], { threads: 1, timeoutMs: 45000 });
  await requireAssetFile(target, "кадр обложки");
  return target;
}

export async function renderCleanCoverImage({ backgroundPath, workspace }) {
  await requireAssetFile(backgroundPath, "фон чистой обложки");
  const target = workspace.resolve("clean-cover.jpg");
  // AutomationVideos::storeCleanCover accepts at most 1 MiB after base64 decoding.
  // Encode progressively so a detailed source frame cannot turn that contract into HTTP 422.
  const encodings = [
    [1080, 1920, 2], [1080, 1920, 6], [1080, 1920, 10], [1080, 1920, 14], [1080, 1920, 18],
    [720, 1280, 12], [720, 1280, 18], [720, 1280, 24], [480, 854, 24], [480, 854, 31],
  ];
  for (const [width, height, quality] of encodings) {
    await runFfmpeg(process.env.AIWORKER_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", backgroundPath,
      "-frames:v", "1", "-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`, "-q:v", String(quality), target], { threads: 1, timeoutMs: 45000 });
    await requireAssetFile(target, "чистая JPEG-обложка");
    const stat = await fs.stat(target);
    const bytes = await fs.readFile(target);
    if (stat.size <= 1024 * 1024 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return target;
  }
  throw new Error("чистая JPEG-обложка не помещается в лимит загрузки 1 МБ даже после сжатия");
}

/** How far the cover picture goes down so that the subject's head starts under the title band (which is solid to 34% of the height). */
export function coverSubjectShift(headBox, style) {
  const top = Array.isArray(headBox) ? Number(headBox[1]) : NaN;
  return style === "band" && Number.isFinite(top) ? Math.max(0, Math.min(.3, Number((.39 - top).toFixed(3)))) : 0;
}

export async function renderCoverImage({ backgroundPath, title, accent = "", coverStyle = "band", context, workspace, subject = null }) {
  await requireAssetFile(backgroundPath, "фон обложки");
  const bytes = await fs.readFile(backgroundPath);
  if (bytes.length > 30 * 1024 * 1024) throw new Error("фон обложки больше 30 МБ");
  let mime = "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = "image/png";
  else if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") mime = "image/webp";
  else if (bytes.subarray(4, 12).toString().includes("avif")) mime = "image/avif";
  const layout = fitCoverTitle(title, { maxWidth: 900, maxLines: 3 });
  const style = coverStyle === "plate" ? "plate" : "band";
  const keyWord = String(title || "").split(/\s+/u).filter(Boolean).sort((a, b) => Array.from(b).length - Array.from(a).length)[0] || "";
  let highlighted = false;
  const safeText = layout.lines.map(line => `<span>${line.split(/(\s+)/u).map(part => {
    if (!highlighted && part.toLocaleLowerCase() === keyWord.toLocaleLowerCase()) { highlighted = true; return `<b class="key">${esc(part)}</b>`; }
    return esc(part);
  }).join("")}</span>`).join("");
  const opened = await openIsolatedPage(context), page = opened.page;
  try {
    await page.setViewportSize({ width: 1080, height: 1920 });
    await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box}html,body{margin:0;width:1080px;height:1920px;overflow:hidden;background:#111}
      #bg{position:absolute;inset:0;width:1080px;height:1920px;object-fit:cover;object-position:${Math.round((Number(subject?.focus_x ?? .5)) * 100)}% 50%;transform:translateY(${Math.round(coverSubjectShift(subject?.head_box, style) * 1920)}px)}
      #band{position:absolute;inset:0 0 auto;height:42%;display:none;background:linear-gradient(180deg,var(--cover-band,#202630) 0%,var(--cover-band,#202630) 82%,transparent 100%)}
      #box{position:absolute;left:5%;right:5%;top:${style === "band" ? "15%" : "22%"};height:${style === "band" ? "15%" : "auto"};min-height:${style === "band" ? "0" : "25%"};max-height:${style === "band" ? "15%" : "56%"};display:flex;align-items:center;justify-content:center;padding:${style === "band" ? "8px 40px" : "48px 40px"};border-radius:${style === "band" ? "0" : "28px"}}
      #title{font-family:"DejaVu Sans","Noto Sans",Arial,sans-serif;font-weight:900;font-size:${layout.font_size}px;line-height:1.02;letter-spacing:-.035em;text-align:center;color:#fff;${style === "plate" ? "-webkit-text-stroke:1px rgba(0,0,0,.5);text-shadow:0 4px 0 rgba(0,0,0,.5),0 9px 24px rgba(0,0,0,.8);" : "text-shadow:0 1px 2px rgba(255,255,255,.22);"}display:flex;flex-direction:column;gap:.08em;overflow-wrap:anywhere;position:relative}
      #title .key{font-weight:1000;color:var(--cover-highlight,#FFD400);${style === "plate" ? "-webkit-text-stroke:1px rgba(0,0,0,.35)" : ""}}
      #plate{position:absolute;inset:0;border-radius:22px;display:none;background:rgba(0,0,0,.82)}
    </style></head><body><img id="bg" src="data:${mime};base64,${bytes.toString("base64")}"><div id="band"></div><canvas id="sample" width="1080" height="1920" style="display:none"></canvas><div id="box"><div id="plate"></div><div id="title">${safeText}</div></div></body></html>`, { waitUntil: "load", timeout: 30000 });
    // measured fit (owner, 17.11.2026: «…вместе с» — the last words of the title fell outside the plate): every line stays
    // one line and the whole title fits the box; the font shrinks until it does, never a dropped word
    const fittedFont = await page.evaluate(() => {
      const title = document.getElementById('title'), box = document.getElementById('box');
      for (const span of title.children) span.style.whiteSpace = 'nowrap';
      title.style.overflowWrap = 'normal';
      const maxW = box.clientWidth - 80, maxH = box.clientHeight - (box.style.padding ? 16 : 96);
      let size = parseFloat(getComputedStyle(title).fontSize);
      const fits = () => [...title.children].every(span => span.scrollWidth <= maxW) && title.scrollHeight <= maxH;
      while (size > 36 && !fits()) { size -= 2; title.style.fontSize = size + 'px'; }
      return size;
    });
    const samples = await page.evaluate(async () => {
      const image = document.getElementById('bg');
      if (!image.complete) await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
      const canvas = document.getElementById('sample'), ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const box = document.getElementById('box').getBoundingClientRect();
      const x0 = Math.max(0, Math.floor(box.left)), x1 = Math.min(canvas.width, Math.ceil(box.right));
      const y0 = Math.max(0, Math.floor(box.top)), y1 = Math.min(canvas.height, Math.ceil(box.bottom));
      const data = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data, out = [];
      const sx = Math.max(1, Math.floor((x1 - x0) / 40)), sy = Math.max(1, Math.floor((y1 - y0) / 40));
      for (let y = 0; y < y1 - y0; y += sy) for (let x = 0; x < x1 - x0; x += sx) { const i = (y * (x1 - x0) + x) * 4; out.push([data[i], data[i + 1], data[i + 2]]); }
      return out;
    });
    const treatment = style === "band" ? pickCoverBandTreatment(samples, accent) : pickCoverTextTreatment(samples, accent);
    await page.evaluate(({ textColor, highlightColor, plateColor, showPlate, bandColor, bandMode }) => {
      document.getElementById('title').style.color = textColor;
      document.getElementById('title').style.setProperty('--cover-highlight', highlightColor);
      if (bandMode) { const band = document.getElementById('band'); band.style.display = 'block'; band.style.setProperty('--cover-band', bandColor); }
      const plate = document.getElementById('plate');
      if (showPlate) { plate.style.display = 'block'; if (plateColor === '#111111') plate.style.background = plateColor; }
    }, { textColor: treatment.text_color, highlightColor: treatment.highlight_color, plateColor: treatment.plate_color,
      showPlate: coverStyleLayers(style, treatment.treatment).plate, bandColor: treatment.color, bandMode: coverStyleLayers(style, treatment.treatment).band });
    const target = workspace.resolve("cover.jpg");
    await page.screenshot({ path: target, type: "jpeg", quality: 91, fullPage: false });
    return { path: target, title: String(title || ""), checks: { ...treatment, font_size: fittedFont, line_count: layout.lines.length, lines: layout.lines, safe_zone: { top_percent: 14, bottom_percent: 22 } } };
  } finally { await opened.close(); }
}

export async function coverImageBase64(filePath) {
  const bytes = await fs.readFile(filePath);
  if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error("JPEG обложки отсутствует или больше 15 МБ");
  return bytes.toString("base64");
}

async function renderVideoOnce({ scenes, format, settings, workspace, context, onProgress = () => {}, assetLoader = downloadAsset }) {
  const ffmpeg = process.env.AIWORKER_FFMPEG || "ffmpeg", dimensions = VIDEO_FORMATS[format];
  if (!dimensions) throw new Error(`неподдерживаемый формат ${format}`);
  const [width, height] = dimensions, cores = Math.max(1, os.cpus().length);
  const nodeLimit = Math.max(1, Math.min(cores, Number(process.env.AIWORKER_VIDEO_MAX_THREADS) || cores));
  const requested = Number(settings.threads) || Math.max(1, Math.floor(cores / 2));
  const threads = Math.max(1, Math.min(nodeLimit, requested));
  const preset = ["ultrafast", "superfast", "veryfast", "faster", "fast"].includes(process.env.AIWORKER_VIDEO_X264_PRESET) ? process.env.AIWORKER_VIDEO_X264_PRESET : "veryfast";
  const timeoutMs = Math.max(30, Math.min(1800, Number(process.env.AIWORKER_VIDEO_TIMEOUT_SECONDS) || 600)) * 1000;
  const brand = settings.brandStyle, accountStyle = formatStyle(brand, format);
  const style = effectiveVideoStyle(accountStyle, format, { enabled: settings.professionalProfile !== false,
    overrides: { subtitle: settings.subtitleOverrides || {}, ...(settings.hookTop !== undefined ? { title: { offset_top: settings.hookTop } } : {}) } });
  settings = { ...settings, transition: settings.transition || style.transition_mode || "cut", transitionDuration: style.transition_duration ?? settings.transitionDuration,
    musicDuckingThreshold: settings.musicDuckingThreshold ?? style.music_ducking_threshold, musicDuckingRatio: settings.musicDuckingRatio ?? style.music_ducking_ratio,
    loudnessTarget: settings.loudnessTarget ?? style.loudness_target ?? -14, loudnessTruePeak: settings.loudnessTruePeak ?? style.loudness_true_peak ?? -1,
    hookText: settings.hookText || "", hookDuration: settings.hookDuration || (settings.professionalProfile !== false ? style.hook_duration : null) || 1.6,
    fontSize: settings.fontSize ?? style.subtitle?.pixel_size ?? style.subtitle?.fallback_pixel_size, color: settings.color || style.subtitle?.text_color || "#FFFFFF",
    highlight: settings.highlight || style.subtitle?.highlight_color || "#F6D65E" };
  const assetById = id => (brand?.assets || []).find(a => Number(a.id) === Number(id));
  const fetchStyleAsset = async id => {
    const asset = assetById(id); if (!asset) return null;
    return assetLoader(asset.url, workspace, settings.allowedHosts || [], { maxBytes: 100 * 1024 * 1024, image: asset.mime.startsWith('image/'), audio: asset.mime.startsWith('audio/') });
  };
  let renderScenes = [];
  const visibleScenes = scenes.filter(scene => !scene.hidden_from_render && !(style.disable_postfinal && scene.is_postfinal_scene));
  const motions = await stillMotions(visibleScenes, motionSeed(settings, visibleScenes));
  const captionZone = subtitleZone(visibleScenes.map(scene => scene.text || '').filter(Boolean), style, width, height, settings.subtitleFontScale, characterCaptionBand(visibleScenes, settings.captionBand || null, motions));
  for (const source of visibleScenes) {
    // The hook is the opening line of the whole video: only the first rendered scene carries it; later scenes keep the style's own title
    const sceneStyle = renderScenes.length === 0 && String(settings.hookText || "").trim() ? { ...style, title: { ...(style.title || {}), text: settings.hookText, duration: settings.hookDuration } } : style;
    const scene = { ...source, asset: source.asset ? { ...source.asset } : {} };
    if (scene.hidden_from_render) continue;
    scene.keep_original_audio ??= !!settings.ownSound && !scene.no_voice;
    scene.speed = n(scene.video_playback_speed ?? scene.speed ?? style.video_playback_speed, 1, .5, 2);
    if (motions.has(source)) scene.motion = motions.get(source);
    scene.image_effect ??= style.image_effect;
    if (style.visual_pacing?.preset === 'calm' && (!scene.image_effect || scene.image_effect === 'none')) scene.image_effect = 'zoom_in';
    scene.pause_after = n(scene.custom_pause_after ?? settings.pause ?? style.scene_pause ?? 1, 1, 0, 5);
    const durationWithPause = Number(scene.duration || 5) + scene.pause_after;
    scene.duration = settings.professionalProfile !== false && !source._duration_explicit
      ? Math.max(n(style.min_scene_seconds, 1.5, 1, 8), Math.min(n(style.max_scene_seconds, 8, 2, 15), durationWithPause))
      : Math.min(60, durationWithPause);
    if (brand && !hasRenderContext(context)) {
      if (!settings.staticStylePreview) throw new Error('Для видео-стиля нужен Chromium на узле. Рендер остановлен: упрощённый вид не заменяет выбранный стиль.');
      scene.style_ass = workspace.resolve(`style-${renderScenes.length}-${format.replace(":","x")}.ass`);
      const subtitleDelay = renderScenes.length === 0 && settings.professionalProfile !== false && String(settings.hookText || "").trim() ? Number(settings.hookDuration) || 1.6 : 0; // no hook text, no wait: the first subtitle starts with the voice
      await fs.writeFile(scene.style_ass, buildStaticStyleAss(scene, sceneStyle, format, { subtitleDelay, fontScale: settings.subtitleFontScale }));
    }
    if (brand && hasRenderContext(context)) {
      const title = { ...(sceneStyle.title || {}) };
      for (const key of ['text','duration','size','font_family','text_color','stroke_color','stroke_width','curve','effect','hide_effect','offset_top','animation','text_effect']) if (scene[`title_${key}`] !== undefined) title[key] = scene[`title_${key}`];
      title.duration = n(title.duration, 2, .2, 10);
      const titleHtml = title.text && !scene.overlay_animation ? buildOverlayHtml({ text: String(title.text).slice(0,2000), width, height, fontSize: n(title.size,42,20,130)*2.15,
        fontFamily: title.font_family, curve: n(title.curve,28,0,100), offsetTop: n(title.offset_top,4.5,0,90), textColor: hex(title.text_color), strokeColor: hex(title.stroke_color,'#000000'), strokeWidth: n(title.stroke_width,3,0,12)*2, animation: title.animation, textEffect: title.text_effect }) : '<html><head></head><body></body></html>';
      const subtitleDelay = renderScenes.length === 0 && settings.professionalProfile !== false && String(settings.hookText || "").trim() ? Number(settings.hookDuration) || 1.6 : 0; // no hook text, no wait: the first subtitle starts with the voice
      const visualAssetData = style.visual_pacing?.object_cutaways !== false && scene.asset?.path
        ? await readVisualAssetData(scene.asset.path, scene.asset.mime || scene.asset.mime_type || '') : '';
      const extra = subtitleHtml({...scene, visual_asset_data: visualAssetData, subtitle_delay: subtitleDelay, text_animation: sceneTextAnimation(scene, style, renderScenes.length)}, style, width, height, format, scene.text, { fontScale: settings.subtitleFontScale, zone: captionZone });
      const watermark = styleWatermarkHtml(style, width, height, !!scene.is_final, captionZone, characterMarkBand(scene, captionZone, height));
      const doc = titleHtml.replace('</head>', '<style>*{box-sizing:border-box}html,body{margin:0;overflow:hidden;background:transparent}</style></head>').replace('<body>', '<body><div id="pdx-title" style="position:absolute;inset:0">').replace('</body>', `</div>${watermark}${extra}</body>`);
      if (title.text || extra || watermark) scene.style_overlay_path = await captureAnimationVideo(context, workspace, doc, { width, height, duration: scene.duration, ffmpeg, threads, timeoutMs, pdx: {title, seed: renderScenes.length} });
    }
    if (scene.custom_animation) {
      scene.asset.path = await renderCustomAnimationClip(context, workspace, scene.custom_animation, scene.animation_params || scene, format, scene.duration, { ffmpeg, threads, timeoutMs });
    } else if (scene.animation) {
      scene.asset.path = await renderAnimationClip(context, workspace, scene.animation, { ...scene, text: scene.text }, format, scene.duration, { ffmpeg, threads, timeoutMs });
    }
    if (scene.overlay_custom_animation) {
      scene.overlay_path = await renderCustomAnimationClip(context, workspace, scene.overlay_custom_animation, scene.overlay_custom_params || scene.overlay_params || scene, format, scene.duration, { ffmpeg, threads, timeoutMs });
    } else if (scene.overlay_animation) {
      scene.overlay_path = await renderAnimationClip(context, workspace, scene.overlay_animation, titleOverlayParams(scene), format, scene.duration, { ffmpeg, threads, timeoutMs });
    }
    if (scene.asset?.path || scene.asset?.url) await ensureAssetFile(scene.asset, workspace, settings.allowedHosts || [], assetLoader);
    renderScenes.push(scene);
  }
  if (settings.intro) renderScenes.unshift({ text: settings.intro, duration: 2.5, asset: { path: await renderAnimationClip(context, workspace, "kinetic_title", { text: settings.intro, color: settings.titleColor }, format, 2.5, { ffmpeg, threads, timeoutMs }), kind: "video" }, title_card: true });
  if (settings.outro) renderScenes.push({ text: settings.outro, duration: 2.5, asset: { path: await renderAnimationClip(context, workspace, "logo_sting", { text: settings.outro, logo_text: "●" }, format, 2.5, { ffmpeg, threads, timeoutMs }), kind: "video" }, title_card: true });
  if (brand && !style.skip_final_frame) {
    const frame = style.final_frame || {}, media = assetById(frame.video_asset_id || frame.image_asset_id);
    const website = String(frame.website_text || '').trim(), audio = await fetchStyleAsset(frame.audio_asset_id);
    const source = media ? await fetchStyleAsset(media.id) : null;
    const info = media?.mime.startsWith('video/') ? await mediaInfo(source) : null;
    const duration = n(Number(frame.duration) || info?.duration || (audio ? await mediaDuration(audio) : 3), 3, .1, 60);
    if (media || website) {
      if (website && !hasRenderContext(context) && !settings.staticStylePreview) throw new Error('Для адреса сайта в финальной заставке нужен Chromium на узле.');
      let finalAsset = source, finalKind = info ? 'video' : 'photo';
      const websiteHtml = website ? buildFinalCardWebsiteOverlay({ text: website, width, height, fontFamily: frame.website_font || 'Noto Sans', size: frame.website_size,
        color: frame.website_color, bottomOffset: frame.website_offset_bottom }) : '';
      if (!media && website && hasRenderContext(context)) {
        finalAsset = await captureAnimationVideo(context, workspace, websiteHtml, { width, height, duration, ffmpeg, threads, timeoutMs,
          pdx: { title: { duration, effect: 'fade', hide_effect: 'none' }, seed: 0 } });
        finalKind = 'video';
      } else if (!media && website) {
        finalAsset = workspace.resolve(`final-card-bg-${format.replace(':','x')}.mp4`);
        await runFfmpeg(ffmpeg, ['-hide_banner','-loglevel','error','-y','-f','lavfi','-i',`color=c=0x10131c:s=${width}x${height}:r=30:d=${duration}`,'-an','-t',String(duration),'-c:v','libx264','-preset',preset,'-crf','24','-pix_fmt','yuv420p',finalAsset],{threads,timeoutMs});
      }
      const finalScene = { text: '', duration, asset: {path: finalAsset, kind: finalKind}, audio_path: audio, keep_original_audio: true, is_final: true, image_effect: 'none', transition_mode: 'cut' };
      if (media && website) {
        if (hasRenderContext(context)) finalScene.style_overlay_path = await captureAnimationVideo(context, workspace, websiteHtml, { width, height, duration, ffmpeg, threads, timeoutMs,
          pdx: { title: { duration, effect: 'fade', hide_effect: 'none' }, seed: 0 } });
        else {
          const fontSize = Math.round(n(frame.website_size,40,20,100)*2.15*Math.min(width,height)/1080);
          const top = Math.max(0,100-n(frame.website_offset_bottom,9,0,25)-fontSize/height*120);
          const websiteStyle = {...style,text_animation:'all',subtitle:{...(style.subtitle||{}),mode:'none'},title:{...(style.title||{}),text:website,font_family:frame.website_font||'Noto Sans',size:n(frame.website_size,40,20,100),text_color:hex(frame.website_color),stroke_color:'#101820',stroke_width:3,curve:0,offset_top:top,animation:'',text_effect:''}};
          finalScene.style_ass = workspace.resolve(`final-card-website-${format.replace(':','x')}.ass`);
          await fs.writeFile(finalScene.style_ass,buildStaticStyleAss({text:'',duration},websiteStyle,format),{mode:0o600});
        }
      } else if (!media && website && settings.staticStylePreview) {
        const fontSize = Math.round(n(frame.website_size,40,20,100)*2.15*Math.min(width,height)/1080);
        const top = Math.max(0,100-n(frame.website_offset_bottom,9,0,25)-fontSize/height*120);
        const websiteStyle = {...style,text_animation:'all',subtitle:{...(style.subtitle||{}),mode:'none'},title:{...(style.title||{}),text:website,font_family:frame.website_font||'Noto Sans',size:n(frame.website_size,40,20,100),text_color:hex(frame.website_color),stroke_color:'#101820',stroke_width:3,curve:0,offset_top:top,animation:'',text_effect:''}};
        finalScene.style_ass = workspace.resolve(`final-card-website-${format.replace(':','x')}.ass`);
        await fs.writeFile(finalScene.style_ass,buildStaticStyleAss({text:'',duration},websiteStyle,format),{mode:0o600});
      }
      const postIndex = renderScenes.findIndex(x => x.is_postfinal_scene);
      if (postIndex >= 0) finalScene.transition_mode = 'default';
      if (postIndex >= 0) renderScenes.splice(postIndex, 0, finalScene); else renderScenes.push(finalScene);
    }
  }
  if (settings.coverPath && Number(settings.coverSeconds) > 0) renderScenes.unshift({ text: "", duration: Math.min(1.5, Number(settings.coverSeconds)), asset: { path: settings.coverPath, kind: "photo" },
    is_cover: true, _duration_explicit: true, pause_after: 0, image_effect: "none", transition_mode: "cut", keep_original_audio: false });
  const logo = settings.logoUrl ? await assetLoader(settings.logoUrl, workspace, settings.allowedHosts || [], { maxBytes: 12 * 1024 * 1024, timeoutMs: 30000, image: true }) : style.logo_asset_id ? await fetchStyleAsset(style.logo_asset_id) : null;
  // A URL returned by the core is the selected track. Do not let a stale style selection
  // silently win when settings contain both values (seen on task 327 / video 168).
  const musicSelection = resolveVideoMusicSelection(settings);
  const music = musicSelection?.kind === "url" ? await assetLoader(musicSelection.url, workspace, settings.allowedHosts || [], { maxBytes: 100 * 1024 * 1024, timeoutMs: 30000, audio: true })
    : musicSelection?.kind === "style_library" ? await fetchStyleAsset(musicSelection.trackId) : null;
  if (logo) await requireAssetFile(logo, "логотип видео");
  if (music) await requireAssetFile(music, "фоновая музыка");
  renderScenes = transitionTimeline(renderScenes, settings);
  let videoDuration = renderScenes.reduce((end, scene) => Math.max(end, Number(scene.end) || 0), 0);
  const segments = [];
  let cursor = 0;
  for (let i = 0; i < renderScenes.length; i++) {
    onProgress(`рендер сцены ${i + 1} из ${renderScenes.length}`);
    const scene = renderScenes[i], target = workspace.resolve(`segment-${String(i).padStart(3, "0")}-${format.replace(":", "x")}.mp4`);
    cursor = scene.end;
    const previous = renderScenes[i-1];
    if (previous?.continue_embedded_audio_to_next && (previous.carry_audio_path || (!previous.audio_path && !previous.embedded_audio_muted))) {
      scene.carry_audio_path = previous.carry_audio_path || previous.embedded_audio_path || previous.asset.path;
      scene.carry_audio_start = (previous.carry_audio_path ? previous.carry_audio_start : Math.max(0,n(previous.trim_start,0,0,86400)-n(previous.embedded_audio_offset,0,-60,60))) + Number(previous.duration) * (previous.carry_audio_path ? 1 : n(previous.speed,1,.5,2));
      scene.carry_audio_volume = previous.carry_audio_path ? previous.carry_audio_volume : n(previous.embedded_audio_volume,1,0,1);
    }
    if (scene.is_final && scene.carry_audio_path && renderScenes[i+1]?.is_postfinal_scene) scene.continue_embedded_audio_to_next = true;
    await renderSegment(scene, target, { ffmpeg, workspace, format, width, height, threads, preset, timeoutMs, transition: "none", ownSound: settings.ownSound,
      allowedHosts: settings.allowedHosts || [], assetLoader });
    await requireAssetFile(target, `сегмент сцены ${i + 1}`);
    segments.push(target);
  }
  const concatFile = workspace.resolve(`concat-${format.replace(":", "x")}.txt`);
  await fs.writeFile(concatFile, segments.map((x) => `file '${quoteConcatPath(x)}'`).join("\n") + "\n", { mode: 0o600 });
  const base = workspace.resolve(`base-${format.replace(":", "x")}.mp4`);
  if (renderScenes.some(x => x.overlap > 0)) {
    const inputs = segments.flatMap(file => ['-i',file]), graph = [];
    segments.forEach((_,i) => { graph.push(`[${i}:v]settb=AVTB,setpts=PTS-STARTPTS,fps=30[v${i}]`); graph.push(`[${i}:a]aresample=44100,asetpts=PTS-STARTPTS[a${i}]`); });
    let v = 'v0', a = 'a0';
    for (let i=1;i<segments.length;i++) {
      const scene = renderScenes[i], nv = `joinv${i}`, na = `joina${i}`;
      if (scene.overlap > 0) {
        graph.push(`[${v}][v${i}]xfade=transition=${scene.pairMode === 'fade_black' ? 'fadeblack' : 'fade'}:duration=${scene.overlap.toFixed(3)}:offset=${scene.start.toFixed(3)}[${nv}]`);
        graph.push(`[a${i}]adelay=${Math.round(scene.start * 1000)}:all=1[delay${i}]`);
        graph.push(`[${a}][delay${i}]amix=inputs=2:duration=longest:normalize=0[${na}]`);
      } else graph.push(`[${v}][${a}][v${i}][a${i}]concat=n=2:v=1:a=1[${nv}raw][${na}];[${nv}raw]fps=30,settb=AVTB[${nv}]`);
      v=nv; a=na;
    }
    await runFfmpeg(ffmpeg, ['-hide_banner','-loglevel','error','-y',...inputs,'-filter_complex_threads','1','-filter_complex',graph.join(';'),'-map',`[${v}]`,'-map',`[${a}]`,'-c:v','libx264','-preset',preset,'-crf','24','-pix_fmt','yuv420p','-c:a','aac','-r','30','-t',cursor.toFixed(3),base],{threads,timeoutMs});
  } else await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", concatFile, "-c", "copy", "-movflags", "+faststart", base], { threads, timeoutMs });
  await requireAssetFile(base, "промежуточное видео");
  const baseScenes = renderScenes.map((x) => ({ ...x, text: x.title_card ? "" : x.text }));
  const ass = workspace.resolve(`subtitles-${format.replace(":", "x")}.ass`);
  await fs.writeFile(ass, buildAss(baseScenes, { format, style: brand ? "none" : (style.text_animation === "words" ? "reveal" : settings.style), font: settings.subtitleOverrides?.font || style.subtitle?.font || settings.font, size: settings.fontSize, autoSize: style.subtitle?.auto_size !== false, color: settings.color, highlight: settings.highlight,
    outline: settings.outline ?? style.subtitle?.outline, background: settings.background ?? Number(style.subtitle?.box_opacity ?? .82) > 0, position: settings.position === "auto" ? style.subtitle?.position : settings.position,
    marginH: settings.marginH ?? width * Number(style.subtitle?.offset_left ?? 8) / 100, marginV: settings.marginV ?? height * Number(style.subtitle?.offset_bottom ?? 22) / 100,
    maxChars: settings.maxChars, maxWords: settings.maxWords ?? style.subtitle?.max_words_per_line, uppercase: settings.uppercase,
    hookText: settings.hookText, hookDuration: settings.hookDuration, hookTop: settings.hookTop ?? style.title?.offset_top ?? 12, hookSize: style.title?.size, fontScale: settings.subtitleFontScale }), { mode: 0o600 });
  const final = workspace.resolve(`video-${format.replace(":", "x")}.mp4`), filters = [], args = ["-hide_banner", "-loglevel", "error", "-y", "-i", base];
  await requireAssetFile(base, "вход промежуточного видео");
  let next = 1, videoLabel = "0:v";
  const fontsDir = process.env.AIWORKER_VIDEO_FONTS_DIR || "/usr/share/fonts/truetype";
  let assFilter = `subtitles=filename='${filterPath(ass)}'`;
  try { await fs.access(fontsDir); assFilter += `:fontsdir='${filterPath(fontsDir)}'`; } catch {}
  filters.push(`[0:v]${assFilter}[vsub]`); videoLabel = "vsub";
  if (logo) {
    args.push("-i", logo); const idx = next++;
    const flushToEdge = style.logo_flush_to_edge === true;
    const logoWidth = n(style.logo_size_percent,17,4,40)/100, corner = style.logo_corner || "bottom_right", bottomCorner = String(corner).startsWith("bottom");
    // where the logo lies in fractions of the frame; its height is taken with a margin for any usual logo
    const tall = logoWidth * .42 * width / height, inset = n(style.logo_offset_percent,4,0,20)/100, sideInset = flushToEdge ? 0 : inset;
    const left = String(corner).endsWith("right") ? 1 - sideInset - logoWidth : sideInset, top = bottomCorner ? 1 - inset * width / height - tall : inset * width / height;
    const rect = { x0: left, x1: left + logoWidth, y0: top, y1: top + tall };
    const moved = renderScenes.filter(scene => sceneLogoCorner(scene, corner, rect) !== corner);
    const other = String(corner).endsWith("right") ? String(corner).replace("right", "left") : String(corner).replace("left", "right");
    const between = moved.map(scene => `gte(t,${scene.start.toFixed(3)})*lt(t,${scene.end.toFixed(3)})`).join("+");
    const places = moved.length ? [[corner, `not(${between})`], [other, between]] : [[corner, ""]];
    filters.push(`[${idx}:v]scale=${Math.round(width * logoWidth)}:-1${places.length > 1 ? ",split=2[logo0][logo1]" : "[logo0]"}`);
    places.forEach(([at, enable], i) => {
      const plate = logoPlateFilter(at, flushToEdge), [lx,ly] = logoOverlayPosition(at, style.logo_offset_percent, width, flushToEdge), out = i === places.length - 1 ? "vout" : `vlogo${i}`;
      filters.push(`[logo${i}]${plate || "null"}[watermark${i}]`);
      filters.push(`[${videoLabel}][watermark${i}]overlay=${lx}:${ly}:format=auto${enable ? `:enable='${enable}'` : ""}[${out}]`); videoLabel = out;
    });
  }
  let audioMap = "0:a";
  if (music) {
    const trackDuration = await mediaDuration(music);
    const musicStart = Math.min(n(settings.musicTrack?.start,0,0,86400), Math.max(0,trackDuration-.05));
    args.push("-ss", String(musicStart), "-i", music); const idx = next++;
    const mute = renderScenes.filter(x=>x.disable_background_music).map(x=>`between(t,${x.start.toFixed(3)},${x.end.toFixed(3)})`).join('+');
    let musicVolume = n(settings.musicTrack?.volume ?? settings.musicVolume ?? style.music_volume,.16,0,1), musicLevels = null;
    // narration only: the sound of the clips themselves (own sound) is not known to be speech
    if (musicVolume > 0 && renderScenes.some((x) => !x.is_final && !x.is_postfinal_scene && (x.audio_path || x.voice_path))) {
      musicLevels = { voice: await integratedLoudness(ffmpeg, base, 0, videoDuration), music: await integratedLoudness(ffmpeg, music, musicStart, videoDuration), chosen: musicVolume };
      musicVolume = musicVolumeUnderSpeech(musicVolume, musicLevels.voice, musicLevels.music);
    }
    const musicGraph = buildMusicFilterGraph({ input: idx, videoDuration, trackDuration, volume: musicVolume, mute });
    filters.push(musicGraph.filter);
    console.info("video music selected for ffmpeg", JSON.stringify({ track_id: musicSelection?.trackId ?? settings.musicTrack?.id ?? null, source: musicSelection?.kind || "none", input_file: music, video_duration_seconds: videoDuration, track_duration_seconds: trackDuration, mode: musicGraph.mode, volume: musicVolume, levels: musicLevels }));
    const hasVoice = !!settings.ownSound || renderScenes.some((x) => x.audio_path || x.voice_path || x.embedded_audio_path);
    if (style.music_ducking !== false && hasVoice) {
      filters.push('[0:a]asplit=2[voice][side]');
      filters.push(`[bg][side]sidechaincompress=threshold=${n(settings.musicDuckingThreshold,.025,.001,.5)}:ratio=${n(settings.musicDuckingRatio,10,1,20)}:attack=12:release=350[duck]`);
      filters.push(`[voice][duck]amix=inputs=2:duration=first:normalize=0[aout]`);
    } else filters.push('[0:a][bg]amix=inputs=2:duration=first:normalize=0[aout]');
    audioMap = '[aout]';
  }
  const hasAudioContent = !!(music || renderScenes.some((x) => x.audio_path || x.voice_path || x.embedded_audio_path || (settings.ownSound && x.keep_original_audio)));
  if (settings.professionalProfile !== false && hasAudioContent) {
    const source = audioMap === "0:a" ? "[0:a]" : audioMap;
    filters.push(`${source}loudnorm=I=${n(settings.loudnessTarget,-14,-24,-8)}:TP=${n(settings.loudnessTruePeak ?? style.loudness_true_peak,-1,-6,0)}:LRA=11,aresample=48000,alimiter=limit=0.794:attack=2:release=60:level=disabled[norm]`);   // −2 dBFS before AAC: the encoder adds up to 1 dB, the file stays under −1 dBTP
    audioMap = "[norm]";
  }
  if (filters.length) args.push("-filter_complex_threads", "1", "-filter_complex", filters.join(";"));
  if (Number(style.target_duration) > 0) { cursor = Math.min(cursor, Number(style.target_duration)); videoDuration = Math.min(videoDuration, Number(style.target_duration)); }
  const maxVideoKbps = Math.max(300, Math.min(8000, Math.floor((14 * 1024 * 1024 * 8 / Math.max(1, cursor)) / 1000) - 96));
  args.push("-map", `[${videoLabel}]`, "-map", audioMap, "-c:v", "libx264", "-preset", preset, "-crf", "28", "-maxrate", `${maxVideoKbps}k`, "-bufsize", `${maxVideoKbps * 2}k`, "-threads", String(threads), "-pix_fmt", "yuv420p",
    "-r", "30", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "-t", cursor.toFixed(3), final);
  onProgress(`сборка MP4 ${format}`);
  await runFfmpeg(ffmpeg, args, { threads, timeoutMs });
  await requireAssetFile(final, "готовое видео");
  return final;
}

/** Build a duration-aware music graph. Shorter clips are joined with equal-power crossfades. */
export function buildMusicFilterGraph({ input, videoDuration, trackDuration, volume = .16, mute = "", crossfadeSeconds = 2.5, fadeSeconds = 1.2 }) {
  const video = Math.max(.1, Number(videoDuration) || .1), track = Math.max(.1, Number(trackDuration) || .1);
  const gain = Math.max(0, Math.min(1, Number(volume) || 0));
  const muteFilter = mute ? `,volume=0:enable='${mute}'` : "";
  if (video <= track - 1) {
    const fade = Math.max(1, Math.min(1.5, Number(fadeSeconds) || 1.2, video));
    return { mode: "single_fade_out", filter: `[${input}:a]asetpts=PTS-STARTPTS,atrim=duration=${video.toFixed(3)},volume=${gain}${muteFilter},afade=t=out:st=${Math.max(0, video - fade).toFixed(3)}:d=${fade.toFixed(3)}[bg]` };
  }
  const crossfade = Math.max(2, Math.min(3, Number(crossfadeSeconds) || 2.5, Math.max(2, track - .05)));
  const step = Math.max(.1, track - crossfade);
  const copies = Math.max(2, Math.ceil(Math.max(0, video - track) / step) + 1);
  const labels = Array.from({ length: copies }, (_, i) => `music${i}`);
  const graph = [`[${input}:a]asplit=${copies}${labels.map(label => `[${label}src]`).join("")}`];
  labels.forEach((label) => graph.push(`[${label}src]atrim=duration=${track.toFixed(3)},asetpts=PTS-STARTPTS,volume=${gain}[${label}]`));
  let current = labels[0];
  for (let i = 1; i < labels.length; i++) {
    const joined = `musicjoin${i}`;
    graph.push(`[${current}][${labels[i]}]acrossfade=d=${crossfade.toFixed(3)}:c1=exp:c2=exp[${joined}]`);
    current = joined;
  }
  graph.push(`[${current}]atrim=duration=${video.toFixed(3)}${muteFilter}[bg]`);
  return { mode: "equal_power_crossfade_loop", filter: graph.join(";") };
}

export async function sniffMediaKind(file) {
  try {
    const handle = await fs.open(file, "r"); const head = Buffer.alloc(16);
    try { await handle.read(head, 0, 16, 0); } finally { await handle.close(); }
    const box = head.slice(4, 8).toString("latin1"), brand = head.slice(8, 12).toString("latin1");
    if (box === "ftyp") return /^avi[fs]/.test(brand) ? "image" : "video";
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video";
    if (head[0] === 0xff && head[1] === 0xd8) return "image";
    if (head.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image";
    if (head.slice(0, 4).toString("latin1") === "RIFF" && head.slice(8, 12).toString("latin1") === "WEBP") return "image";
    if (head.slice(0, 3).toString("latin1") === "GIF") return "image";
  } catch { /* unreadable: requireAssetFile already reported a missing file */ }
  return null;
}

/** A still ffmpeg can loop: AVIF is opened by the mov demuxer (no «-loop»), so it is decoded to PNG first. */
export async function loopableImage(file, ffmpeg, threads, timeoutMs) {
  const named = await imageWithExtension(file);
  if (!/\.avif$/i.test(named)) return named;
  const png = named.replace(/\.avif$/i, ".png");
  await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", named, "-frames:v", "1", png], { threads, timeoutMs });
  return png;
}

async function imageWithExtension(file) {
  if (/\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(file)) return file;
  let ext = "";
  try {
    const handle = await fs.open(file, "r"); const head = Buffer.alloc(16);
    try { await handle.read(head, 0, 16, 0); } finally { await handle.close(); }
    if (head[0] === 0xff && head[1] === 0xd8) ext = ".jpg";
    else if (head.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ext = ".png";
    else if (head.slice(0, 4).toString("latin1") === "RIFF" && head.slice(8, 12).toString("latin1") === "WEBP") ext = ".webp";
    else if (head.slice(0, 3).toString("latin1") === "GIF") ext = ".gif";
    else if (head.slice(4, 12).toString("latin1").startsWith("ftypavi")) ext = ".avif";
  } catch { return file; }
  if (!ext) return file;
  const named = `${file}${ext}`;
  try { await fs.copyFile(file, named); return named; } catch { return file; }
}

async function renderSegment(scene, target, opts) {
  const { ffmpeg, width, height, threads, preset, timeoutMs, transition, ownSound, workspace, allowedHosts = [], assetLoader = downloadAsset } = opts;
  if (scene.asset?.path || scene.asset?.url) await ensureAssetFile(scene.asset, workspace, allowedHosts, assetLoader);
  const source = scene.asset?.path;
  await requireAssetFile(source, "медиа сцены");
  for (const file of [scene.audio_path, scene.voice_path, scene.embedded_audio_path, scene.overlay_path, scene.style_overlay_path, scene.carry_audio_path].filter(Boolean))
    await requireAssetFile(file, "дополнительный файл сцены");
  const duration = Math.max(scene.is_cover ? .05 : 1, Math.min(scene.is_cover ? 1.5 : 60, Number(scene.duration) || 5)), speed = Math.max(0.5, Math.min(2, Number(scene.speed) || 1));
  // the file decides, not the label: a «photo» that is really an MP4/WebM clip got «-loop 1» and ffmpeg failed with «Option loop
  // not found» (o-keto bone broth short, 09.11.2026)
  const sniffed = await sniffMediaKind(source);
  const isImage = sniffed ? sniffed === "image" : scene.asset.kind === "photo", info = !isImage ? await mediaInfo(source) : { audio: false, video: true };
  const audioPath = scene.audio_path || scene.voice_path || "";
  const useOriginal = !audioPath && !isImage && ownSound && scene.keep_original_audio !== false && !scene.embedded_audio_muted && info.audio;
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-threads", String(Math.min(2, threads))];
  const trimStart = n(scene.trim_start,0,0,86400), trimEnd = n(scene.trim_end,0,0,86400);
  // a downloaded picture is stored without an extension; ffmpeg then opens it with a *_pipe demuxer that has no «-loop» and
  // fails («Option loop not found», o-keto 09.11.2026): give it its real extension so the image2 demuxer reads it
  if (isImage) args.push("-loop", "1", "-framerate", "30", "-i", await loopableImage(source, ffmpeg, threads, timeoutMs));
  else { if (trimStart > 0) args.push("-ss", String(trimStart)); if (trimEnd > trimStart) args.push('-t',String(trimEnd-trimStart)); args.push("-stream_loop", "-1", "-i", source); }
  let next = 1, audioIndex;
  if (audioPath || scene.embedded_audio_path) { args.push("-i", audioPath || scene.embedded_audio_path); audioIndex = next++; }
  else if (useOriginal) audioIndex = 0;
  else { args.push("-f", "lavfi", "-t", String(duration), "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"); audioIndex = next++; }
  const overlays = [];
  for (const file of [scene.overlay_path, scene.style_overlay_path].filter(Boolean)) { args.push('-c:v','libvpx-vp9','-i',file); overlays.push(next++); }
  let carryIndex = null;
  if (scene.carry_audio_path && (await mediaInfo(scene.carry_audio_path)).audio) { args.push('-ss',String(scene.carry_audio_start || 0),'-i',scene.carry_audio_path); carryIndex = next++; }
  const character = scene.media_type !== "video" && scene.character_frame ? characterPlacement(scene) : null;
  const frames = Math.ceil(duration * 30), fx = n(scene.focus_x,.5,0,1), fy = character ? 0 : n(scene.focus_y,.5,0,1), zoom = n(scene.zoom,1,1,3);
  const sw = Math.ceil(width*zoom/2)*2, sh = Math.ceil(height*zoom/2)*2;
  let effect = scene.image_effect ?? 'zoom_in'; if (effect === 'random') effect = Math.random() < .5 ? 'zoom_in' : 'zoom_out';
  // a video clip keeps its own optional zoom; a still picture moves by its plan (cover, final card and an explicit «none» of a scene stay)
  const at = `min(1,on/${Math.max(1, frames - 1)})`, motion = effect === 'zoom_in' ? `1+0.1*${at}` : effect === 'zoom_out' ? `1.1-0.1*${at}` : '1';
  const move = isImage && scene.motion ? `,${motionFilter(scene.motion, duration)}` : '';
  const ss = 1;
  const baseFilter = `scale=${sw*ss}:${sh*ss}:force_original_aspect_ratio=increase,crop=${width*ss}:${height*ss}:(iw-ow)*${fx}:(ih-oh)*${fy}`;
  // the picture goes down by a strip of its own mirrored background, so that the antenna is below the logo
  const drop = character ? Math.round(character.drop * height * ss / 2) * 2 : 0;
  const lowered = drop > 0 ? `,split=2[chbody][chtop];[chtop]crop=${width*ss}:${drop}:0:0,vflip[chstrip];[chstrip][chbody]vstack,crop=${width*ss}:${height*ss}:0:0` : '';
  // a final card made for another frame format is shown whole on a blurred backdrop: cropping cut its text at the edges
  const card = isImage && scene.is_final;
  const imageFilter = card
    ? `split=2[cardbg][cardfg];[cardbg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=30:2[cardblur];[cardfg]scale=${width}:${height}:force_original_aspect_ratio=decrease[cardfit];[cardblur][cardfit]overlay=(W-w)/2:(H-h)/2`
    : `${baseFilter}${lowered}`;
  const videoFilter = isImage
    ? `${imageFilter},format=yuv420p${move},trim=duration=${duration},setpts=PTS-STARTPTS,fps=30,setsar=1`
    : effect === 'zoom_in' || effect === 'zoom_out'
      ? `${baseFilter},fps=30,zoompan=z='${motion}':x='(iw-iw/zoom)*${fx}':y='(ih-ih/zoom)*${fy}':d=1:s=${width}x${height}:fps=30,setpts=(PTS-STARTPTS)/${speed},tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration},setpts=PTS-STARTPTS,setsar=1`
      : `${baseFilter},fps=30,setpts=(PTS-STARTPTS)/${speed},tpad=stop_mode=clone:stop_duration=${duration},trim=duration=${duration},setpts=PTS-STARTPTS,setsar=1`;
  const filters = [`[0:v]${videoFilter}[vbase]`];
  let video = 'vbase';
  // the 15 fps caption layer can end a frame or two before the scene: without «repeat» the plate blinked off at every cut
  for (let i=0;i<overlays.length;i++) { filters.push(`[${overlays[i]}:v]scale=${width}:${height}[ov${i}]`); filters.push(`[${video}][ov${i}]overlay=0:0:eof_action=${scene.style_overlay_path && i === overlays.length - 1 ? 'repeat' : 'pass'}:format=auto[vo${i}]`); video=`vo${i}`; }
  filters.push(`[${video}]${scene.style_ass ? `subtitles=filename='${filterPath(scene.style_ass)}',` : ""}format=yuv420p[vout]`);
  const embedded = !audioPath && (useOriginal || scene.embedded_audio_path), offset = embedded ? n(scene.embedded_audio_offset,0,-60,60) : 0;
  const offsetFilter = offset > 0 ? `adelay=${Math.round(offset*1000)}:all=1,` : offset < 0 ? `atrim=start=${-offset},asetpts=PTS-STARTPTS,` : '';
  const volume = embedded ? (scene.embedded_audio_muted ? 0 : n(scene.embedded_audio_volume,1,0,1)) : 1;
  // TTS speed was applied by the provider. Only embedded media follows video playback speed.
  filters.push(`[${audioIndex}:a]${embedded && speed !== 1 ? `atempo=${speed},` : ''}${offsetFilter}volume=${volume},aresample=44100,aformat=channel_layouts=stereo,apad,atrim=duration=${duration},asetpts=PTS-STARTPTS[amain]`);
  if (carryIndex !== null) { filters.push(`[${carryIndex}:a]volume=${n(scene.carry_audio_volume,1,0,1)},apad,atrim=duration=${duration},asetpts=PTS-STARTPTS[carry]`); filters.push('[amain][carry]amix=inputs=2:duration=first:normalize=0[aout]'); }
  else filters.push('[amain]anull[aout]');
  args.push("-filter_complex_threads", "1", "-filter_complex", filters.join(";"), "-map", "[vout]", "-map", "[aout]", "-t", String(duration), "-frames:v", String(frames), "-c:v", "libx264", "-preset", preset, "-crf", "24", "-threads", String(threads), "-pix_fmt", "yuv420p", "-r", "30", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-movflags", "+faststart", target);
  await runFfmpeg(ffmpeg, args, { threads, timeoutMs });
}

export async function renderAnimationForInterpreter(context, workspace, name, params, format) { return renderAnimation(context, workspace, name, params, format); }

/** Stream a rendered MP4 to the core as resumable, checksum-verified B2 parts. */
export async function readAndStoreVideo(filePath, api, format, metadata = {}) {
  const stat = await fs.stat(filePath), maxBytes = 1024 * 1024 * 1024, chunkBytes = 8 * 1024 * 1024;
  if (stat.size < 1 || stat.size > maxBytes) throw new Error(`MP4 ${format} занял ${Math.ceil(stat.size / 1024 / 1024)} МБ; предел хранения видео — 1024 МБ`);
  if (!api?.videoStart || !api?.videoChunk || !api?.videoFinish) throw new Error('узел не поддерживает потоковую загрузку видео; обновите runtime');
  const fullHash = crypto.createHash('sha256');
  for await (const part of createReadStream(filePath)) fullHash.update(part);
  const sha256 = fullHash.digest('hex');
  const stepPath = String(metadata.step_path || 'video').slice(0, 500);
  const uploadKey = crypto.createHash('sha256').update(`${stepPath}\0${format}\0${sha256}`).digest('hex');
  const start = await api.videoStart({ name: `video-${format.replace(':', 'x')}.mp4`, title: String(metadata.title || `Видео ${format}`).slice(0, 255),
    mime_type: 'video/mp4', format, duration_seconds: Number(metadata.duration_seconds) || 0, size_bytes: stat.size, sha256, upload_key: uploadKey, step_path: stepPath,
    ...(typeof metadata.spoken_text === 'string' ? { spoken_text: metadata.spoken_text.slice(0, 12000) } : {}),
    ...(typeof metadata.source_text === 'string' ? { source_text: metadata.source_text.slice(0, 12000) } : {}),
    ...(metadata.pronunciation_map && typeof metadata.pronunciation_map === 'object' ? { pronunciation_map: metadata.pronunciation_map } : {}),
    ...(metadata.purpose ? { purpose: metadata.purpose } : {}), ...(metadata.broll_request_id ? { broll_request_id: Number(metadata.broll_request_id) } : {}) });
  if (start.status === 'ready' && start.video) return { ...start.video, bytes: stat.size };
  const uploadId = Number(start.upload_id);
  if (!Number.isInteger(uploadId) || uploadId < 1) throw new Error('core did not return a video upload ID');
  const state = await api.videoStatus(uploadId), received = new Set((state.received_parts || start.received_parts || []).map(Number));
  const partSize = Number(state.chunk_size || start.chunk_size || chunkBytes);
  if (partSize < 5 * 1024 * 1024 || partSize > 32 * 1024 * 1024) throw new Error('core returned an unsupported video chunk size');
  const handle = await fs.open(filePath, 'r');
  try {
    for (let index = 0; index < Number(state.chunk_count || start.chunk_count); index++) {
      if (received.has(index)) continue;
      const length = Math.min(partSize, stat.size - index * partSize);
      const bytes = Buffer.allocUnsafe(length); let offset = 0;
      while (offset < length) {
        const read = await handle.read(bytes, offset, length - offset, index * partSize + offset);
        if (!read.bytesRead) throw new Error(`не удалось прочитать часть видео ${index + 1}`);
        offset += read.bytesRead;
      }
      const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await api.videoChunk(uploadId, index, bytes, checksum); lastError = null; break; }
        catch (error) { lastError = error; if (error?.status && error.status < 500 && error.status !== 429) throw error; await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1))); }
      }
      if (lastError) throw lastError;
    }
  } finally { await handle.close(); }
  const result = await api.videoFinish(uploadId);
  if (!result?.video_id || !result?.panel_url || !result?.expires_at) throw new Error('core did not finish the private video upload');
  if (metadata.preview_base64 && api.videoPreview) await api.videoPreview(result.video_id, metadata.preview_base64).catch(() => null);
  return { ...result, bytes: stat.size };
}

/** Small uncompressed ZIP, bounded by the same per-artifact limit as automation files. */
export function createSpeechZip(entries) {
  let offset = 0; const local = [], central = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.bytes), name = Buffer.from(entry.name);
    if (!/^[a-zA-Z0-9._-]+$/.test(entry.name)) throw new Error('Invalid archive entry name');
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let bit=0;bit<8;bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(33,12);header.writeUInt32LE(crc,14);header.writeUInt32LE(data.length,18);header.writeUInt32LE(data.length,22);header.writeUInt16LE(name.length,26);
    const directory=Buffer.alloc(46);directory.writeUInt32LE(0x02014b50);directory.writeUInt16LE(20,4);directory.writeUInt16LE(20,6);directory.writeUInt16LE(33,14);directory.writeUInt32LE(crc,16);directory.writeUInt32LE(data.length,20);directory.writeUInt32LE(data.length,24);directory.writeUInt16LE(name.length,28);directory.writeUInt32LE(offset,42);
    local.push(header,name,data);central.push(directory,name);offset+=header.length+name.length+data.length;
    if(offset>15*1024*1024)throw new Error('Архив озвучки превышает лимит файла задания 15 МБ.');
  }
  const tail=Buffer.alloc(22);tail.writeUInt32LE(0x06054b50);tail.writeUInt16LE(entries.length,8);tail.writeUInt16LE(entries.length,10);tail.writeUInt32LE(central.reduce((n,b)=>n+b.length,0),12);tail.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...central,tail]);
}

export async function exportSpeechArchive(scenes, api, workspace) {
  const entries=[];
  for (const [index,scene] of scenes.entries()) if(scene.audio_path) {
    const name=`scene-${String(index+1).padStart(3,'0')}.mp3`, file=workspace.resolve(name);
    await runFfmpeg(process.env.AIWORKER_FFMPEG || 'ffmpeg',['-hide_banner','-loglevel','error','-y','-i',scene.audio_path,'-vn','-c:a','libmp3lame','-b:a','128k',file]);
    entries.push({name,bytes:await fs.readFile(file)});
  }
  if (!entries.length) throw new Error('Нет озвучки для аудиоархива. Подключите голос или добавьте аудио сцен.');
  entries.push({name:'scenes.json',bytes:JSON.stringify(scenes.map(scene=>({text:scene.text,audio_text:scene.audio_text||scene.text})),null,2)});
  const bytes=createSpeechZip(entries),result=await api.file({name:'speech.zip',mime:'application/zip',data:bytes.toString('base64')});
  if(!result?.url)throw new Error(result?.error||'Аудиоархив не принят хранилищем задания.');
  return result.url;
}

export async function readSpeechCache({ account, voice, speed, text, provider = "zvukogram", workspace }) {
  const root = cacheRoot(), key = speechCacheKey(account, voice, speed, text, provider), target = path.join(root, `${key}.mp3`);
  try { const stat = await fs.stat(target); if (stat.isFile() && stat.size > 0 && Date.now() - stat.mtimeMs < 30 * 86400000) { const local = workspace.resolve(`cached-voice-${key}.mp3`); await fs.copyFile(target, local); return { path: local }; } }
  catch {}
  return null;
}

export async function writeSpeechCache({ account, voice, speed, text, provider = "zvukogram", source }) {
  const root = cacheRoot(), target = path.join(root, `${speechCacheKey(account, voice, speed, text, provider)}.mp3`);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.copyFile(source, tmp); await fs.rename(tmp, target).catch(async () => { await fs.unlink(tmp).catch(() => {}); });
  const files = (await fs.readdir(root).catch(() => [])).filter((x) => x.endsWith(".mp3"));
  const stats = await Promise.all(files.map(async (name) => ({ name, ...(await fs.stat(path.join(root, name)).catch(() => ({ size: 0, mtimeMs: 0 }))) })));
  let total = stats.reduce((n, x) => n + x.size, 0);
  for (const entry of stats.sort((a, b) => a.mtimeMs - b.mtimeMs)) if (total > 256 * 1024 * 1024) { await fs.unlink(path.join(root, entry.name)).catch(() => {}); total -= entry.size; }
}

export async function readSpeechCacheData(source) { return (await fs.readFile(source)).toString("base64"); }

/** Save core-returned mp3 bytes in the workspace and the same 30-day local cache used by paid calls. */
export async function importSpeechCache({ account, voice, speed, text, provider = "zvukogram", data, workspace }) {
  const bytes = Buffer.from(String(data || ""), "base64");
  if (!bytes.length || bytes.length > 15 * 1024 * 1024 || bytes.toString("base64") !== data) throw new Error("invalid shared speech cache bytes");
  const target = workspace.resolve(`core-voice-${speechCacheKey(account, voice, speed, text, provider)}.mp3`);
  await fs.writeFile(target, bytes, { mode: 0o600 });
  await writeSpeechCache({ account, voice, speed, text, provider, source: target });
  return { path: target };
}

/** Keep clone audio only in the render workspace so every new synthesis rechecks consent at the core. */
export async function writeManagedSpeech(data, workspace) {
  const bytes = Buffer.from(String(data || ""), "base64");
  if (bytes.length > 10 * 1024 * 1024 || bytes.toString("base64") !== data || !isMp3Bytes(bytes)) {
    throw new Error("ElevenLabs вернул повреждённый MP3-файл.");
  }
  const target = workspace.resolve(`clone-speech-${crypto.randomBytes(8).toString("hex")}.mp3`);
  await fs.writeFile(target, bytes, { mode: 0o600 });
  return target;
}

export function speechCacheKey(account, voice, speed, text, provider = "zvukogram") {
  const legacy = `${account}\0${voice}\0${speed}\0${text}`;
  return crypto.createHash("sha256").update(provider === "zvukogram" ? legacy : `${provider}\0${legacy}`).digest("hex");
}
export function speechReportKey(runId, stepPath, index, cacheKey, provider = "zvukogram") {
  return crypto.createHash("sha256").update(`${provider}\0${runId}\0${stepPath}\0${index}\0${cacheKey}`).digest("hex");
}

/** Direct node-only ElevenLabs call. API keys and generated bytes never go through the browser extension. */
export async function synthesizeElevenLabs({ apiKey, voiceId, modelId = "eleven_multilingual_v2", text, speed = 1, workspace,
  fetchImpl = globalThis.fetch?.bind(globalThis), timeoutMs = 45000 } = {}) {
  const key = String(apiKey || "").trim(), voice = String(voiceId || "").trim(), input = String(text ?? "");
  if (!key) throw new Error("ElevenLabs не подключён: добавьте API-ключ в «Интеграции → Подключённые API».");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(voice)) throw new Error("Укажите корректный ID голоса ElevenLabs в поле «Голос».");
  if (typeof fetchImpl !== "function") throw new Error("На серверном узле недоступен HTTP-клиент ElevenLabs.");
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || 45000));
  let response, bytes;
  try {
    response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
      method: "POST", headers: { "xi-api-key": key, "Content-Type": "application/json", Accept: "audio/mpeg" },
      body: JSON.stringify({ text: input, model_id: String(modelId || "eleven_multilingual_v2"), voice_settings: { speed: Math.max(0.7, Math.min(1.2, Number(speed) || 1)) } }),
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      const reason = response.status === 401 || response.status === 403 ? "проверьте API-ключ"
        : response.status === 404 ? "проверьте ID голоса" : response.status === 422 ? "проверьте текст, модель и ID голоса" : "проверьте ключ и квоту аккаунта";
      throw new Error(`ElevenLabs не создал озвучку (HTTP ${response.status}); ${reason}.`);
    }
    const type = String(response.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!/^audio\/(?:mpeg|mp3)$/.test(type) && !["application/octet-stream", "binary/octet-stream"].includes(type)) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("ElevenLabs вернул ответ не в формате MP3.");
    }
    bytes = await boundedResponseBytes(response, 30 * 1024 * 1024);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("ElevenLabs ")) throw error;
    throw new Error("ElevenLabs не ответил на запрос озвучки.");
  } finally { clearTimeout(timer); }
  if (!isMp3Bytes(bytes)) throw new Error("ElevenLabs вернул повреждённый MP3-файл.");
  const output = workspace.resolve(`elevenlabs-${crypto.randomBytes(8).toString("hex")}.mp3`);
  await fs.writeFile(output, bytes, { mode: 0o600 });

  const headerCost = Number(response.headers?.get?.("character-cost"));
  const cost = Number.isFinite(headerCost) && headerCost >= 0 ? headerCost : Array.from(input).length;
  const balance = await elevenLabsRemaining(key, fetchImpl);
  return { path: output, balance, cost };
}

async function elevenLabsRemaining(apiKey, fetchImpl) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetchImpl("https://api.elevenlabs.io/v1/user/subscription", { method: "GET", headers: { "xi-api-key": apiKey, Accept: "application/json" }, signal: controller.signal });
    if (!response.ok) { await response.body?.cancel?.().catch(() => {}); return null; }
    const data = await response.json();
    const limit = Number(data?.character_limit), count = Number(data?.character_count);
    return Number.isFinite(limit) && limit >= 0 && Number.isFinite(count) && count >= 0 ? Math.max(0, limit - count) : null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

async function boundedResponseBytes(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel?.().catch(() => {}); throw new Error("ElevenLabs MP3 exceeds the file size limit."); }
  if (!response.body?.getReader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("ElevenLabs MP3 exceeds the file size limit.");
    return bytes;
  }
  const reader = response.body.getReader(), chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("ElevenLabs MP3 exceeds the file size limit."); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

function isMp3Bytes(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > 0 && (bytes.subarray(0, 3).toString("ascii") === "ID3"
    || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
}
function cacheRoot() { return process.env.AIWORKER_VIDEO_TTS_CACHE || path.join(os.homedir(), ".cache", "aiworker", "video-tts"); }

export async function runFfmpeg(binary, args, opts = {}) {
  const cores = Math.max(1, os.cpus().length), threads = Math.max(1, Number(opts.threads) || 1), timeoutMs = Number(opts.timeoutMs) || 600000;
  const systemd = await commandExists("systemd-run"), ionice = await commandExists("ionice"), nice = await commandExists("nice");
  const invocations = [buildFfmpegInvocation(binary, args, { threads, cores, memoryMaxMb: Number(process.env.AIWORKER_VIDEO_MEMORY_MAX_MB) || 3072, systemd, nice, ionice })];
  if (systemd) invocations.push(buildFfmpegInvocation(binary, args, { threads, cores, nice, ionice }));
  // Some managed/macOS environments expose `nice` but forbid lowering priority.
  // Render once at normal priority in that case instead of failing the task.
  invocations.push(buildFfmpegInvocation(binary, args, { threads, cores, systemd: false, nice: false, ionice: false }));
  let last;
  for (const call of invocations) {
    try { return await runTool(call.command, call.args, { timeoutMs, nice: false, ionice: false }); }
    catch (error) {
      last = error;
      const message = `${error?.message || ""}`;
      const scopeUnavailable = systemd && /transient scope|systemd-run|failed to start|not been booted with systemd/i.test(message);
      const priorityUnavailable = /operation not permitted|permission denied/i.test(message) && call.command !== binary;
      if (!scopeUnavailable && !priorityUnavailable) throw error;
    }
  }
  throw last;
}

export function buildFfmpegArgsExample({ input = "input.mp4", output = "output.mp4", width = 1080, height = 1920, threads = 2, ass = "subtitles.ass" } = {}) {
  return ["-hide_banner", "-y", "-i", input, "-vf", `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},subtitles=${filterPath(ass)}`, "-threads", String(threads), "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-movflags", "+faststart", output];
}

export async function runTool(command, args, { timeoutMs = 60000, nice = true, ionice = true } = {}) {
  if (nice || ionice) {
    const wrappers = [];
    if (ionice && await commandExists("ionice")) wrappers.push("ionice", "-c3");
    if (nice && await commandExists("nice")) wrappers.push("nice", "-n", "15");
    if (wrappers.length) { command = wrappers[0]; args = [...wrappers.slice(1), command === "ionice" || command === "nice" ? args.shift() : "", ...args].filter(Boolean); }
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", done = false;
    const append = (target, data) => (target === "out" ? stdout = (stdout + data.toString()).slice(-1024 * 1024) : stderr = (stderr + data.toString()).slice(-1024 * 1024));
    child.stdout.on("data", (x) => append("out", x)); child.stderr.on("data", (x) => append("err", x));
    const timer = setTimeout(() => { if (!done) child.kill("SIGKILL"); }, timeoutMs); timer.unref?.();
    child.on("error", (e) => { done = true; clearTimeout(timer); const err = new Error(`${command} could not start: ${e.message}`); err.code = "ENVIRONMENT"; reject(err); });
    child.on("close", (code, signal) => {
      done = true; clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else { const err = new Error(signal === "SIGKILL" ? `${command} превысил лимит времени` : `${command} завершился с ошибкой${stderr.trim() ? `: ${stderr.trim().slice(-1000)}` : ` (${code})`}`); err.code = code === null ? "ENVIRONMENT" : "VIDEO_RENDER"; reject(err); }
    });
  });
}

async function commandExists(command) { try { await new Promise((resolve, reject) => { const c = spawn("sh", ["-c", `command -v ${command} >/dev/null 2>&1`], { stdio: "ignore" }); c.on("close", (code) => code === 0 ? resolve() : reject()); c.on("error", reject); }); return true; } catch { return false; } }
function quoteConcatPath(value) { return String(value).replace(/\\/g, "\\\\").replace(/'/g, "'\\''"); }
function filterPath(value) { return String(value).replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/,/g, "\\,").replace(/\[/g, "\\[").replace(/\]/g, "\\]"); }

/** Where a drawn character stands: the camera is anchored at the top (a centred zoom pushed the antenna under the logo) and the picture is
 * lowered until the head starts below it, as far as the background above the head and the captions under it allow. */
export const CHARACTER_CLEAR_TOP = .125;
export function characterPlacement(scene) {
  const box = Array.isArray(scene?.head_box) ? scene.head_box.map(Number) : null;
  if (!box || box.length !== 4 || !box.every(Number.isFinite)) return { drop: 0 };
  const room = Math.max(0, Math.min(box[1] - .012, .56 - box[3]));
  return { drop: Number(Math.max(0, Math.min(CHARACTER_CLEAR_TOP - box[1], room, .07)).toFixed(4)) };
}

/** Same run, same video: a re-render moves the same way; another video moves its own way. */
export function motionSeed(settings, scenes) { return settings.motionSeed ? String(settings.motionSeed) : scenes.map(scene => scene.text || "").join("|"); }

/** The head of a drawn character (lowered by its strip): it stays mostly in the frame; under the logo or the captions it may go for a moment. */
export function stillMotionOptions(scene) {
  const box = Array.isArray(scene.head_box) && scene.head_box.length === 4 ? scene.head_box.map(Number) : null;
  if (!scene.character_frame || !box || !box.every(Number.isFinite)) return { focus: { x: n(scene.focus_x,.5,0,1), y: n(scene.focus_y,.5,0,1) } };
  const drop = characterPlacement(scene).drop;
  return { keep: { left: box[0], right: box[2], top: box[1] + drop, bottom: box[3] + drop }, focus: { x: clampUnit((box[0] + box[2]) / 2), y: .3 } };
}
const clampUnit = (value) => Math.max(0, Math.min(1, value));

/** Motions of the stills of a video in their order. The file decides what is a still; a scene that says «none» itself keeps still. */
export async function stillMotions(scenes, seed = "") {
  const stills = [];
  for (const scene of scenes) {
    if (scene.is_final || scene.is_cover || scene.title_card || (scene.image_effect === "none" && !scene.character_frame)) continue;
    const kind = scene.asset?.path ? await sniffMediaKind(scene.asset.path).catch(() => null) : null;
    if ((kind || (scene.asset?.kind === "photo" ? "image" : "")) === "image") stills.push(scene);
  }
  const plans = sequenceMotions(stills.map(scene => stillMotionOptions(scene)), seed);
  return new Map(stills.map((scene, i) => [scene, plans[i]]).filter(([, plan]) => plan));
}

/** Captions of the whole video start under the lowest face where its move shows it best (the other end may be under the plate for a moment). */
export function characterCaptionBand(scenes, band, motions = new Map()) {
  const faces = scenes.filter(scene => scene.character_frame && Array.isArray(scene.head_box) && scene.head_view !== "back").map(scene => {
    const box = scene.head_box.map(Number), drop = characterPlacement(scene).drop, motion = motions.get(scene);
    return motion ? Math.min(...movedBox([box[0], box[1] + drop, box[2], box[3] + drop], motion).map(end => end.bottom)) : box[3] + drop;
  });
  const need = Math.min(.6, Math.max(0, ...faces) + .004);
  if (!(need > .44)) return band;
  return { ...(band || {}), highest: Math.max(Number(band?.highest) || 0, need), lowest: Math.max(Number(band?.lowest) || .56, need), bottom: Number(band?.bottom) || .8 };
}

/** A drawn character keeps its face clear: the moving mark stays under the caption plate. Null for other scenes. */
export function characterMarkBand(scene, zone, height) {
  if (!scene?.character_frame) return null;
  return { top: Math.round(zone?.bottom ?? height * .78), bottom: Math.round(height * .97) };
}

/** Corner of the logo in each scene: the style's own unless the character's head (with the camera move) comes under it and the other corner is clear. */
export function sceneLogoCorner(scene, corner, rect) {
  const box = scene?.head_box;
  if (!Array.isArray(box) || box.length !== 4 || !rect) return corner;
  const pad = .05, hits = (x0, x1) => box[0] - pad < x1 && box[2] + pad > x0 && box[1] - pad < rect.y1 && box[3] + pad > rect.y0;
  const right = String(corner).endsWith("right"), w = rect.x1 - rect.x0, mirrored = [1 - rect.x1, 1 - rect.x0];
  if (!hits(rect.x0, rect.x1) || hits(mirrored[0], mirrored[0] + w)) return corner;
  return String(corner).replace(right ? "right" : "left", right ? "left" : "right");
}

function styleWatermarkHtml(s, width, height, final = false, zone = null, band = null) {
  let html = '';
  if (s.watermark_text && !s.no_watermark && !final) {
    const offset = width * n(s.watermark_offset_percent,4,0,20)/100;
    const size = n(s.watermark_size,72,24,180);
    const mode = s.watermark_mode || 'moving';
    const position = mode === 'moving' ? `left:${offset}px;top:${offset}px` : `${mode.endsWith('right')?'right':'left'}:${offset}px;${mode.startsWith('bottom')?'bottom':'top'}:${offset}px`;
    html += `<style>@keyframes wm{0%{transform:translate(0,0)}50%{transform:translate(${width*.35}px,${height*.65}px)}100%{transform:translate(${width*.1}px,${height*.4}px)}}</style><div id="pdx-watermark" data-moving="${mode === 'moving' ? 1 : 0}"${band ? ` data-band-top="${band.top}" data-band-bottom="${band.bottom}"` : ''}${zone ? ` data-zone-top="${zone.top}"` : ''} style="position:absolute;${position};font:${size*4/3}px Arial;color:rgba(255,255,255,.0965);text-shadow:3px 3px rgba(0,0,0,.052);padding:50px 80px;white-space:pre;text-align:center;transform:rotate(-18deg)">${esc(s.watermark_text)}</div>`;
  }
  if (s.brand_text) { const c = s.brand_text_corner || 'top_left'; html += `<div style="position:absolute;${c.endsWith('right')?'right':'left'}:4%;${c.startsWith('bottom')?'bottom':'top'}:4%;font:${n(s.brand_text_size,22,12,60)*3}px Arial;color:white;text-shadow:2px 2px #0008">${esc(s.brand_text)}</div>`; }
  return html;
}

/** Explicit no-browser fallback for basic layouts; decorative title effects require Chromium. */
export function buildStaticStyleAss(scene, style, format, { subtitleDelay = 0, fontScale = 1 } = {}) {
  const title = {...style.title};
  for (const key of ['text','duration','size','font_family','text_color','stroke_color','stroke_width','offset_top','animation','text_effect']) if (scene[`title_${key}`] !== undefined) title[key] = scene[`title_${key}`];
  if (title.animation || title.text_effect || Number(title.curve) > 0 || style.text_animation === 'letters') throw new Error('Chromium is required for decorative titles, curved titles and letter reveal.');
  const [width,height] = VIDEO_FORMATS[format], sub = style.subtitle || {};
  const hasSubtitlePlate = n(sub.box_opacity,.65,0,1)>0, subtitleOutline = n(sub.outline,3,0,12);
  const pacing = style.visual_pacing || {}, active = (pacing.preset || 'off') !== 'off';
  const chunks = active ? splitSubtitleChunks(scene.text || '', { size: Math.ceil(n(sub.pixel_size,76,MIN_SUBTITLE_AUTO_SIZE,160)*.8), width: width*(1-n(sub.offset_left,7.4,0,20)/100-n(sub.offset_right,7.4,0,20)/100)*.9, maxLines:2, safety:.9 }) : [scene.text || ''];
  const weights = chunks.map(text => Math.max(1,[...text].length)), totalWeight = weights.reduce((a,b)=>a+b,0), total = Math.max(.1,Number(scene.duration)||4), captionDuration = Math.max(0,total-Math.max(0,subtitleDelay));
  let cursor=Math.max(0,subtitleDelay);
  const captionRows=chunks.map((text,index)=>{const start=cursor;cursor+=captionDuration*weights[index]/totalWeight;return {...scene,text,start,end:cursor,duration:cursor-start};});
  let ass = buildAss(captionRows, {format,style: sub.mode === 'none' ? 'none' : style.text_animation === 'words' ? 'reveal' : sub.position === 'center' ? 'center' : 'bottom_bar',font:sub.font || 'Arial',size:sub.pixel_size ? n(sub.pixel_size,76,MIN_SUBTITLE_AUTO_SIZE,160) : n(sub.size,24,17,35)*4,autoSize:sub.auto_size !== false,color:hex(sub.text_color),background:hasSubtitlePlate,backgroundColor:hex(sub.box_color,'#000000'),backgroundOpacity:n(sub.box_opacity,.65,0,1),outline:hasSubtitlePlate ? Math.max(12, subtitleOutline) : subtitleOutline,position:sub.position || 'bottom',marginH:width*n(sub.offset_left,7.4,0,20)/100,marginV:height*n(sub.offset_bottom,8,0,35)/100,maxWords:sub.max_words_per_line ?? 6,subtitleDelay:0,fontScale}).replace("WrapStyle: 2", "WrapStyle: 0");
  const defaultStyle = ass.split("\n").find(line => line.startsWith("Style: Default,"));
  const titleStyle = defaultStyle.split(","); titleStyle[0] = "Style: Title"; titleStyle[9] = "1";
  ass = ass.replace("[Events]", titleStyle.join(",") + "\n[Events]");
  const color = hex => `&H00${hex.slice(5,7)}${hex.slice(3,5)}${hex.slice(1,3)}&`;
  if (active) for (const beat of scheduleVisualBeats(scene.text || '',captionDuration,pacing.interval,{numberCallouts:pacing.number_callouts!==false,keywordCallouts:pacing.object_cutaways!==false,size:n(sub.pixel_size,76,MIN_SUBTITLE_AUTO_SIZE,160),width:width*(1-n(sub.offset_left,7.4,0,20)/100-n(sub.offset_right,7.4,0,20)/100)*.9}).map(row=>({...row,start:row.start+subtitleDelay,end:row.end+subtitleDelay}))) {
    const text=beat.text, end=Math.min(total,beat.end), atX=Math.round(width/2), atY=Math.round(height*.43);
    const phraseColor = beat.type === 'number' ? hex(sub.highlight_color,'#ffc400') : hex(sub.text_color,'#ffffff'), phraseSize = Math.round(Math.min(width,height)*(beat.type === 'number' ? .14 : .09));
    ass += `Dialogue: 3,${assTime(beat.start)},${assTime(end)},Title,,0,0,0,,{\\an5\\pos(${atX},${atY})\\bord6\\shad2\\3c${color('#10151a')}\\1c${color(phraseColor)}\\fs${phraseSize}\\fad(100,180)}${assEscape(text)}\n`;
  }
  if (title.text) {
    const titleLayout = fitTitleLayout(title.text, n(title.size,42,20,130)*2.15, width*.82, title.font_family || '', 4);
    ass += `Dialogue: 2,0:00:00.00,${assTime(n(title.duration,2,.2,10))},Title,,0,0,0,,{\\an8\\pos(${Math.round(width/2)},${Math.round(height*n(title.offset_top,4.5,0,90)/100)})\\bord${n(title.stroke_width,3,0,12)*2}\\shad0\\3c${color(hex(title.stroke_color,'#000000'))}\\1c${color(hex(title.text_color))}\\fs${titleLayout.fontSize}\\fad(200,200)}${assEscape(titleLayout.lines.join('\n'))}\n`;
  }
  if (style.watermark_text && !style.no_watermark) ass += `Dialogue: 1,0:00:00.00,${assTime(scene.duration)},Title,,0,0,0,,{\\an7\\pos(${Math.round(width*.1)},${Math.round(height*.35)})\\frz18\\bord0\\shad0\\alpha&HDD&\\fs${n(style.watermark_size,72,24,180)*4/3}}${assEscape(style.watermark_text)}\n`;
  return ass;
}
