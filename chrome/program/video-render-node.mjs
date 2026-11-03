// Node-only media implementation. Loaded through dynamic import by video.mjs so browser-extension bundles stay Node-free.
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { animationHtml } from "./video-templates.mjs";
import { buildAss, VIDEO_FORMATS } from "./video.mjs";

const MIME_VIDEO = new Set(["video/mp4", "video/quicktime", "video/webm", "application/octet-stream", "binary/octet-stream"]);
const MIME_IMAGE = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const LOCK = process.env.AIWORKER_VIDEO_LOCK || path.join(os.tmpdir(), "aiworker-video-render.lock");

export async function acquireRenderLock(lockPath = LOCK) {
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
      const busy = new Error("на этом узле уже выполняется сборка другого видео; задание будет повторено после освобождения узла"); busy.code = "ENVIRONMENT"; throw busy;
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

export async function downloadAsset(url, workspace, allowedHosts, { maxBytes = 100 * 1024 * 1024, timeoutMs = 45000, image = false, audio = false } = {}) {
  let current = String(url || "");
  for (let hop = 0; hop <= 4; hop++) {
    const parsed = await validatePublicUrl(current, allowedHosts);
    const response = await requestToFile(parsed, workspace.resolve(`asset-${crypto.randomBytes(8).toString("hex")}`), { maxBytes, timeoutMs, image, audio });
    if (response.redirect) { current = new URL(response.redirect, parsed.url).toString(); continue; }
    if (!response.path) throw new Error(`загрузка файла вернула HTTP ${response.status}`);
    return response.path;
  }
  throw new Error("у файла слишком много перенаправлений");
}

async function validatePublicUrl(raw, allowedHosts) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("адрес файла неверен"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || !["", "80", "443"].includes(url.port)) throw new Error("разрешены только публичные http(s)-адреса без логина, пароля и нестандартного порта");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!allowedHosts.some((entry) => host === String(entry).toLowerCase() || host.endsWith(`.${String(entry).toLowerCase()}`))) throw new Error(`домен файла не входит в список разрешённых: ${host}`);
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((row) => !isPublicAddress(row.address))) throw new Error("адрес файла указывает на закрытую или локальную сеть");
  return { url, host, addresses };
}

function isPublicAddress(address) {
  if (net.isIPv4(address)) {
    const n = address.split(".").map(Number), [a, b, c] = n;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  const v = String(address).toLowerCase();
  if (v.startsWith("::ffff:")) return isPublicAddress(v.slice(7));
  return !["::", "::1"].includes(v) && !v.startsWith("fc") && !v.startsWith("fd") && !v.startsWith("fe8") && !v.startsWith("fe9") && !v.startsWith("fea") && !v.startsWith("feb") && !v.startsWith("ff") && !v.startsWith("2001:db8:");
}

function requestToFile(parsed, filePath, { maxBytes, timeoutMs, image, audio }) {
  const transport = parsed.url.protocol === "https:" ? https : http, addr = parsed.addresses[0];
  return new Promise((resolve, reject) => {
    const req = transport.request(parsed.url, { method: "GET", timeout: timeoutMs, lookup: (_host, opts, cb) => (opts?.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)), headers: { Accept: image ? "image/jpeg,image/png,image/webp,image/avif" : audio ? "audio/mpeg,audio/wav,audio/*" : "video/mp4,video/webm,video/quicktime,application/octet-stream" } }, (res) => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400 && res.headers.location) { res.resume(); resolve({ redirect: res.headers.location }); return; }
      if (status < 200 || status >= 300) { res.resume(); resolve({ status }); return; }
      const type = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const allowedMime = image ? MIME_IMAGE.has(type) : audio ? type.startsWith("audio/") || type === "application/octet-stream" : MIME_VIDEO.has(type);
      if (!allowedMime) { res.destroy(); reject(new Error(`тип скачанного файла не разрешён: ${type || "неизвестен"}`)); return; }
      const size = Number(res.headers["content-length"] || 0);
      if (size > maxBytes) { res.destroy(); reject(new Error("файл превышает разрешённый размер")); return; }
      let bytes = 0;
      res.on("data", (chunk) => { bytes += chunk.length; if (bytes > maxBytes) { res.destroy(new Error("файл превышает разрешённый размер")); } });
      const out = createWriteStream(filePath, { flags: "wx", mode: 0o600 });
      pipeline(res, out).then(() => resolve({ path: filePath, status, bytes }), async (e) => { await fs.unlink(filePath).catch(() => {}); reject(e); });
    });
    req.on("timeout", () => req.destroy(new Error("загрузка файла превысила лимит времени")));
    req.on("error", reject); req.end();
  }).then(async (result) => {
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

export async function mediaInfo(file) {
  const r = await runTool("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file], { timeoutMs: 15000, nice: false, ionice: false });
  let data; try { data = JSON.parse(r.stdout); } catch { throw new Error("ffprobe не прочитал скачанный клип"); }
  return { duration: Math.max(0, Number(data.format?.duration) || 0), video: (data.streams || []).some((x) => x.codec_type === "video"), audio: (data.streams || []).some((x) => x.codec_type === "audio") };
}

export async function renderAnimation(context, workspace, name, params = {}, format = "9:16") {
  if (!context?.newPage) throw new Error("для HTML-анимации узлу нужен Playwright/Chromium");
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width, height });
    await page.setContent(animationHtml(name, params, { width, height }), { waitUntil: "load", timeout: 10000 });
    await page.waitForTimeout(850);
    const target = workspace.resolve(`animation-${crypto.randomBytes(6).toString("hex")}.png`);
    await page.screenshot({ path: target, omitBackground: true, animations: "disabled" });
    return target;
  } finally { await page.close().catch(() => {}); }
}

export async function renderCustomAnimation(context, workspace, definition = {}, params = {}, format = "9:16") {
  if (!context?.newPage) throw new Error("для HTML/CSS/JS-анимации узлу нужен Playwright/Chromium");
  const html = String(definition.html || "").slice(0, 10000), css = String(definition.css || "").slice(0, 8000), js = String(definition.js || "").slice(0, 4000);
  if (!html.trim()) throw new Error("custom_animation.html не должен быть пустым");
  const [width, height] = VIDEO_FORMATS[format] || VIDEO_FORMATS["9:16"];
  const page = await context.newPage(), target = workspace.resolve(`custom-animation-${crypto.randomBytes(6).toString("hex")}.png`);
  try {
    await page.route("**/*", (route) => route.abort().catch(() => {}));
    await page.setViewportSize({ width, height });
    const values = JSON.stringify(params && typeof params === "object" ? params : {}).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    const markup = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "").replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "").replace(/<object\b[\s\S]*?<\/object>/gi, "");
    const script = js.replace(/<\/script/gi, "<\\/script");
    const doc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; navigate-to 'none"><style>*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}body{position:relative}${css}</style></head><body>${markup}<script>window.params=${values};${script}</script></body></html>`;
    await page.setContent(doc, { waitUntil: "load", timeout: 5000 });
    await page.waitForTimeout(Math.max(250, Math.min(3500, Number(definition.capture_after_ms) || 850)));
    await page.screenshot({ path: target, omitBackground: true, animations: "disabled", timeout: 5000 });
    return target;
  } finally { await page.close().catch(() => {}); }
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

async function captureAnimationVideo(context, workspace, html, { width, height, duration = 4, ffmpeg = process.env.AIWORKER_FFMPEG || "ffmpeg", threads = 1, timeoutMs = 120000, blockRequests = false, initialDelay = 0 } = {}) {
  const seconds = Math.max(1, Math.min(6, Number(duration) || 4)), fps = 15, frames = Math.max(15, Math.ceil(seconds * fps));
  const frameDir = workspace.resolve(`animation-frames-${crypto.randomBytes(5).toString("hex")}`), output = workspace.resolve(`animation-${crypto.randomBytes(5).toString("hex")}.webm`);
  await fs.mkdir(frameDir, { mode: 0o700 });
  const opened = await openIsolatedPage(context);
  try {
    const { page } = opened;
    if (blockRequests) await page.route("**/*", (route) => route.abort().catch(() => {}));
    await page.setViewportSize({ width, height });
    await page.setContent(html, { waitUntil: "load", timeout: 10000 });
    if (initialDelay > 0) await page.waitForTimeout(Math.max(0, Math.min(3500, initialDelay)));
    await page.evaluate(() => document.getAnimations().forEach((animation) => animation.pause()));
    for (let frame = 0; frame < frames; frame++) {
      await page.evaluate((time) => document.getAnimations().forEach((animation) => { animation.pause(); animation.currentTime = time; }), frame / fps * 1000);
      await page.screenshot({ path: path.join(frameDir, `frame-${String(frame).padStart(4, "0")}.png`), omitBackground: true, timeout: 5000 });
    }
  } finally { await opened.close(); }
  await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-framerate", String(fps), "-i", path.join(frameDir, "frame-%04d.png"), "-an", "-t", seconds.toFixed(3), "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "5", "-threads", String(threads), "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", output], { threads, timeoutMs });
  return output;
}

async function openIsolatedPage(context) {
  const browser = typeof context?.browser === "function" ? context.browser() : null;
  const isolated = browser ? await browser.newContext({ javaScriptEnabled: true, serviceWorkers: "block" }) : context;
  if (!isolated?.newPage) throw new Error("для HTML-анимации узлу нужен Playwright/Chromium");
  const page = await isolated.newPage();
  return { page, async close() { await page.close().catch(() => {}); if (isolated !== context) await isolated.close().catch(() => {}); } };
}

export async function renderVideo({ scenes, format, settings, workspace, context, onProgress = () => {} }) {
  const ffmpeg = process.env.AIWORKER_FFMPEG || "ffmpeg", dimensions = VIDEO_FORMATS[format];
  if (!dimensions) throw new Error(`неподдерживаемый формат ${format}`);
  const [width, height] = dimensions, cores = Math.max(1, os.cpus().length);
  const nodeLimit = Math.max(1, Math.min(cores, Number(process.env.AIWORKER_VIDEO_MAX_THREADS) || cores));
  const requested = Number(settings.threads) || Math.max(1, Math.floor(cores / 2));
  const threads = Math.max(1, Math.min(nodeLimit, requested));
  const preset = ["ultrafast", "superfast", "veryfast", "faster", "fast"].includes(process.env.AIWORKER_VIDEO_X264_PRESET) ? process.env.AIWORKER_VIDEO_X264_PRESET : "veryfast";
  const timeoutMs = Math.max(30, Math.min(1800, Number(process.env.AIWORKER_VIDEO_TIMEOUT_SECONDS) || 600)) * 1000;
  const renderScenes = [];
  for (const source of scenes) {
    const scene = { ...source, asset: source.asset ? { ...source.asset } : {} };
    if (scene.custom_animation) {
      scene.asset.path = await renderCustomAnimationClip(context, workspace, scene.custom_animation, scene.animation_params || scene, format, scene.duration, { ffmpeg, threads, timeoutMs });
    } else if (scene.animation) {
      scene.asset.path = await renderAnimationClip(context, workspace, scene.animation, { ...scene, text: scene.text }, format, scene.duration, { ffmpeg, threads, timeoutMs });
    }
    if (scene.overlay_custom_animation) {
      scene.overlay_path = await renderCustomAnimationClip(context, workspace, scene.overlay_custom_animation, scene.overlay_custom_params || scene.overlay_params || scene, format, scene.duration, { ffmpeg, threads, timeoutMs });
    } else if (scene.overlay_animation) {
      scene.overlay_path = await renderAnimationClip(context, workspace, scene.overlay_animation, scene.overlay_params || { ...scene, text: scene.text }, format, scene.duration, { ffmpeg, threads, timeoutMs });
    }
    renderScenes.push(scene);
  }
  if (settings.intro) renderScenes.unshift({ text: settings.intro, duration: 2.5, asset: { path: await renderAnimationClip(context, workspace, "kinetic_title", { text: settings.intro, color: settings.titleColor }, format, 2.5, { ffmpeg, threads, timeoutMs }), kind: "video" }, title_card: true });
  if (settings.outro) renderScenes.push({ text: settings.outro, duration: 2.5, asset: { path: await renderAnimationClip(context, workspace, "logo_sting", { text: settings.outro, logo_text: "●" }, format, 2.5, { ffmpeg, threads, timeoutMs }), kind: "video" }, title_card: true });
  const logo = settings.logoUrl ? await downloadAsset(settings.logoUrl, workspace, settings.allowedHosts || [], { maxBytes: 12 * 1024 * 1024, timeoutMs: 30000, image: true }) : null;
  const music = settings.musicUrl ? await downloadAsset(settings.musicUrl, workspace, settings.allowedHosts || [], { maxBytes: 30 * 1024 * 1024, timeoutMs: 30000, audio: true }) : null;
  const segments = [];
  let cursor = 0;
  for (let i = 0; i < renderScenes.length; i++) {
    onProgress(`рендер сцены ${i + 1} из ${renderScenes.length}`);
    const scene = renderScenes[i], target = workspace.resolve(`segment-${String(i).padStart(3, "0")}-${format.replace(":", "x")}.mp4`);
    scene.start = cursor; cursor += Number(scene.duration) || 1; scene.end = cursor;
    await renderSegment(scene, target, { ffmpeg, workspace, format, width, height, threads, preset, timeoutMs, transition: settings.transition, ownSound: settings.ownSound });
    segments.push(target);
  }
  const concatFile = workspace.resolve(`concat-${format.replace(":", "x")}.txt`);
  await fs.writeFile(concatFile, segments.map((x) => `file '${quoteConcatPath(x)}'`).join("\n") + "\n", { mode: 0o600 });
  const base = workspace.resolve(`base-${format.replace(":", "x")}.mp4`);
  await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", concatFile, "-c", "copy", "-movflags", "+faststart", base], { threads, timeoutMs });
  const baseScenes = renderScenes.map((x) => ({ ...x, text: x.title_card ? "" : x.text }));
  const ass = workspace.resolve(`subtitles-${format.replace(":", "x")}.ass`);
  await fs.writeFile(ass, buildAss(baseScenes, { format, style: settings.style, font: settings.font, size: settings.fontSize, color: settings.color, highlight: settings.highlight,
    outline: settings.outline, background: settings.background, position: settings.position, marginH: settings.marginH, marginV: settings.marginV, maxChars: settings.maxChars, uppercase: settings.uppercase }), { mode: 0o600 });
  const final = workspace.resolve(`video-${format.replace(":", "x")}.mp4`), filters = [], args = ["-hide_banner", "-loglevel", "error", "-y", "-i", base];
  let next = 1, videoLabel = "0:v";
  const fontsDir = process.env.AIWORKER_VIDEO_FONTS_DIR || "/usr/share/fonts/truetype";
  let assFilter = `subtitles=filename='${filterPath(ass)}'`;
  try { await fs.access(fontsDir); assFilter += `:fontsdir='${filterPath(fontsDir)}'`; } catch {}
  filters.push(`[0:v]${assFilter}[vsub]`); videoLabel = "vsub";
  if (logo) {
    args.push("-i", logo); const idx = next++;
    filters.push(`[${idx}:v]scale=${Math.round(width * 0.17)}:-1[watermark]`);
    filters.push(`[${videoLabel}][watermark]overlay=W-w-${Math.round(width * 0.04)}:H-h-${Math.round(height * 0.04)}:format=auto[vout]`); videoLabel = "vout";
  }
  let audioMap = "0:a";
  if (music) {
    args.push("-i", music); const idx = next++;
    filters.push(`[${idx}:a]volume=0.16[bg]`);
    filters.push(`[bg][0:a]sidechaincompress=threshold=0.03:ratio=8:attack=12:release=350[duck]`);
    filters.push(`[0:a][duck]amix=inputs=2:duration=first:normalize=0[aout]`); audioMap = "[aout]";
  }
  if (filters.length) args.push("-filter_complex", filters.join(";"));
  const maxVideoKbps = Math.max(300, Math.min(8000, Math.floor((14 * 1024 * 1024 * 8 / Math.max(1, cursor)) / 1000) - 96));
  args.push("-map", `[${videoLabel}]`, "-map", audioMap, "-c:v", "libx264", "-preset", preset, "-crf", "28", "-maxrate", `${maxVideoKbps}k`, "-bufsize", `${maxVideoKbps * 2}k`, "-threads", String(threads), "-pix_fmt", "yuv420p",
    "-r", "30", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", "-t", cursor.toFixed(3), final);
  onProgress(`сборка MP4 ${format}`);
  await runFfmpeg(ffmpeg, args, { threads, timeoutMs });
  return final;
}

async function renderSegment(scene, target, opts) {
  const { ffmpeg, width, height, threads, preset, timeoutMs, transition, ownSound } = opts;
  const source = scene.asset?.path;
  if (!source) throw new Error("у сцены нет локального медиафайла");
  const duration = Math.max(1, Math.min(60, Number(scene.duration) || 5)), speed = Math.max(0.5, Math.min(2, Number(scene.speed) || 1));
  const isImage = scene.asset.kind === "photo", info = !isImage ? await mediaInfo(source) : { audio: false, video: true };
  const audioPath = scene.audio_path || scene.voice_path || "";
  const useOriginal = !audioPath && !isImage && ownSound && scene.keep_original_audio !== false && info.audio;
  const args = ["-hide_banner", "-loglevel", "error", "-y", "-threads", String(Math.min(2, threads))];
  if (isImage) args.push("-loop", "1", "-framerate", "30", "-i", source);
  else { if (Number(scene.trim_start) > 0) args.push("-ss", String(Number(scene.trim_start))); args.push("-stream_loop", "-1", "-i", source); }
  let audioIndex;
  if (audioPath) { args.push("-i", audioPath); audioIndex = 1; }
  else if (useOriginal) audioIndex = 0;
  else { args.push("-f", "lavfi", "-t", String(duration), "-i", "anullsrc=channel_layout=stereo:sample_rate=44100"); audioIndex = 1; }
  let overlayIndex = null;
  if (scene.overlay_path) { args.push("-stream_loop", "-1", "-i", scene.overlay_path); overlayIndex = audioIndex === 0 ? 1 : 2; }
  const frames = Math.ceil(duration * 30), videoFilter = isImage
    ? `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},zoompan=z='min(zoom+0.0007,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=30,trim=duration=${duration},setpts=PTS-STARTPTS,fps=30,setsar=1`
    : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=30,setpts=(PTS-STARTPTS)/${speed},trim=duration=${duration},setpts=PTS-STARTPTS,setsar=1`;
  const fade = transition === "fade" ? `,fade=t=in:st=0:d=0.22,fade=t=out:st=${Math.max(0.1, duration - 0.22)}:d=0.22` : "";
  const filters = [];
  if (overlayIndex !== null) {
    filters.push(`[0:v]${videoFilter}${fade}[vbase]`);
    filters.push(`[${overlayIndex}:v]scale=${width}:${height}[ov]`);
    filters.push(`[vbase][ov]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[vout]`);
  } else filters.push(`[0:v]${videoFilter}${fade},format=yuv420p[vout]`);
  const audioFilter = useOriginal ? `[0:a]${speed === 1 ? "" : `atempo=${speed},`}apad,atrim=duration=${duration},asetpts=PTS-STARTPTS[aout]`
    : `[${audioIndex}:a]${speed === 1 ? "" : `atempo=${speed},`}apad,atrim=duration=${duration},asetpts=PTS-STARTPTS[aout]`;
  filters.push(audioFilter);
  args.push("-filter_complex", filters.join(";"), "-map", "[vout]", "-map", "[aout]", "-t", String(duration), "-frames:v", String(frames), "-c:v", "libx264", "-preset", preset, "-crf", "24", "-threads", String(threads), "-pix_fmt", "yuv420p", "-r", "30", "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-movflags", "+faststart", target);
  await runFfmpeg(ffmpeg, args, { threads, timeoutMs });
}

export async function renderAnimationForInterpreter(context, workspace, name, params, format) { return renderAnimation(context, workspace, name, params, format); }

export async function readAndStore(filePath, api, format) {
  const bytes = await fs.readFile(filePath);
  const max = 15 * 1024 * 1024;
  if (bytes.length > max) throw new Error(`MP4 ${format} занял ${Math.ceil(bytes.length / 1024 / 1024)} МБ; один файл задания ограничен 15 МБ, сократите длину или выберите один формат`);
  const result = await api?.file?.({ name: `video-${format.replace(":", "x")}.mp4`, mime: "video/mp4", data: bytes.toString("base64") });
  if (!result?.url) throw new Error(result?.error || "файл видео не принят хранилищем задания");
  return { url: result.url, bytes: bytes.length };
}

export async function readSpeechCache({ account, voice, speed, text, workspace }) {
  const root = cacheRoot(), key = speechKey(account, voice, speed, text), target = path.join(root, `${key}.mp3`);
  try { const stat = await fs.stat(target); if (stat.isFile() && stat.size > 0 && Date.now() - stat.mtimeMs < 30 * 86400000) { const local = workspace.resolve(`cached-voice-${key}.mp3`); await fs.copyFile(target, local); return { path: local }; } }
  catch {}
  return null;
}

export async function writeSpeechCache({ account, voice, speed, text, source }) {
  const root = cacheRoot(), target = path.join(root, `${speechKey(account, voice, speed, text)}.mp3`);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = `${target}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.copyFile(source, tmp); await fs.rename(tmp, target).catch(async () => { await fs.unlink(tmp).catch(() => {}); });
  const files = (await fs.readdir(root).catch(() => [])).filter((x) => x.endsWith(".mp3"));
  const stats = await Promise.all(files.map(async (name) => ({ name, ...(await fs.stat(path.join(root, name)).catch(() => ({ size: 0, mtimeMs: 0 }))) })));
  let total = stats.reduce((n, x) => n + x.size, 0);
  for (const entry of stats.sort((a, b) => a.mtimeMs - b.mtimeMs)) if (total > 256 * 1024 * 1024) { await fs.unlink(path.join(root, entry.name)).catch(() => {}); total -= entry.size; }
}

function speechKey(account, voice, speed, text) { return crypto.createHash("sha256").update(`${account}\0${voice}\0${speed}\0${text}`).digest("hex"); }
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

async function runTool(command, args, { timeoutMs = 60000, nice = true, ionice = true } = {}) {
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
