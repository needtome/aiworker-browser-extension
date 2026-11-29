// «Работа с роликами → Создать» (owner, 24.11.2026): a set of videos, pictures, audio, subtitles and a script becomes one
// continuous base video. The inserts, subtitles and the review after it are the ones of the B-roll montage (video.mjs).
import { VIDEO_FORMATS } from "./video.mjs";

export const KIT_MAX_SECONDS = 600;

/** How long every visual stays on screen. narration 0 = no voice; textSeconds — the reading time of each picture's text. */
export function kitDurations(items, { narration = 0, slideSeconds = 0, textSeconds = [], cuesEnd = 0 } = {}) {
  const pictures = items.filter((item) => item.kind === "image").length;
  const videoTotal = items.reduce((sum, item) => sum + (item.kind === "video" ? Math.max(0, Number(item.duration) || 0) : 0), 0);
  let slide = Number(slideSeconds) > 0 ? Number(slideSeconds) : 4;
  const target = Math.max(Number(narration) || 0, Number(cuesEnd) || 0);
  if (!(Number(slideSeconds) > 0) && pictures && target > 0) slide = narration > 0 ? Math.max(2, (target - videoTotal) / pictures) : Math.max(4, (target - videoTotal) / pictures);
  let picture = 0;
  const out = items.map((item) => (item.kind === "video" ? Math.max(0.1, Number(item.duration) || 0.1) : Math.max(slide, Number(textSeconds[picture++]) || 0)));
  // the voice or the subtitles must not be cut: the last shot stays until they end
  const total = out.reduce((a, b) => a + b, 0);
  if (out.length && total < target) out[out.length - 1] += target - total;
  return out.map((value) => Math.round(value * 1000) / 1000);
}

/** One sentence — one caption and one spoken piece; a long sentence is cut at a comma, else between words. */
export function splitSpoken(text, max = 160) {
  const clean = String(text ?? "").replace(/\s+/gu, " ").trim(); if (!clean) return [];
  const sentences = [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(clean)].map((x) => x.segment.trim()).filter(Boolean);
  return sentences.flatMap((sentence) => {
    const out = []; let rest = sentence;
    while (rest.length > max) {
      const head = rest.slice(0, max), comma = Math.max(head.lastIndexOf(", "), head.lastIndexOf("; "), head.lastIndexOf(" — "));
      const at = comma > max / 3 ? comma + 1 : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : max;
      out.push(rest.slice(0, at).trim()); rest = rest.slice(at).trim();
    }
    return rest ? [...out, rest] : out;
  });
}

/** Sentences spread over the pictures in order: [[sentence…]…], and the reading seconds of each picture. */
export function spreadSentences(sentences, pictures) {
  const groups = Array.from({ length: Math.max(1, pictures) }, () => []);
  sentences.forEach((text, i) => groups[Math.min(groups.length - 1, Math.floor((i * groups.length) / Math.max(sentences.length, groups.length)))].push(text));
  return { groups, seconds: groups.map((rows) => (rows.length ? rows.reduce((sum, text) => sum + Math.max(1.8, text.length / 15), 0) + 0.4 : 0)) };
}

/** Timed captions of a slide show: each picture's time is shared by its sentences by length. */
export function slideCaptions(groups, durations) {
  const out = []; let at = 0;
  durations.forEach((length, i) => {
    const rows = groups[i] || [], chars = rows.reduce((sum, text) => sum + text.length, 0) || 1; let from = at;
    for (const text of rows) { const part = (length * text.length) / chars; out.push({ start: from, end: Math.max(from + 0.2, from + part - 0.05), text }); from += part; }
    at += length;
  });
  return out;
}

export function kitFormat(kit, items) {
  if (VIDEO_FORMATS[kit?.format]) return kit.format;
  const video = items.find((item) => item.kind === "video" && item.width && item.height);
  return video && video.width > video.height ? "16:9" : "9:16";
}

/**
 * Download the set and build its base. deps: { speak } from video.mjs.
 * Returns { path, duration, format, clip_starts, segments (ready captions or null), voice (there is speech to transcribe) }.
 */
export async function buildKitBase({ node, kit, workspace, download, stage, checkStop, log, deps }) {
  const items = [];
  await stage("download");
  for (const row of Array.isArray(kit.items) ? kit.items : []) {
    checkStop();
    const path = await download(row.id);
    if (row.kind === "image") items.push({ kind: "image", path });
    else items.push({ kind: "video", path, ...await node.kitVideoInfo(path) });
  }
  if (!items.length) throw new Error("в наборе нет видео и картинок");
  const clips = items.filter((item) => item.kind === "video");
  if (clips.some((clip) => !(clip.duration > 0))) throw new Error("видеофайл не читается: сохраните его как MP4 и добавьте ещё раз");
  if (clips.reduce((sum, clip) => sum + clip.duration, 0) > KIT_MAX_SECONDS) throw new Error("общая длительность видео больше 10 минут");
  const format = kitFormat(kit, items), pictures = items.length - clips.length;
  const cues = Array.isArray(kit.cues) ? kit.cues : [], cuesEnd = cues.reduce((end, cue) => Math.max(end, Number(cue.end) || 0), 0);
  let segments = cues.length ? cues : null, narration = null, durations;
  if (kit.mode === "narrated") {
    await stage("voice");
    if (kit.narration_id) narration = { path: await download(kit.narration_id) };
    else {
      const sentences = splitSpoken(kit.script);
      if (!sentences.length) throw new Error("нет текста для озвучки");
      const spoken = [];
      for (const [index, text] of sentences.entries()) { checkStop(); spoken.push({ text, ...await deps.speak(text, index, kit.voice || {}) }); }
      narration = await node.joinKitSpeech(spoken, workspace);
      segments = narration.segments;
    }
    narration.duration = await node.mediaDuration(narration.path);
    if (narration.duration > KIT_MAX_SECONDS) throw new Error("озвучка длиннее 10 минут: сократите текст");
    durations = kitDurations(items, { narration: narration.duration, slideSeconds: kit.slide_seconds });
  } else if (kit.mode === "slideshow") {
    const sentences = kit.script ? splitSpoken(kit.script) : [], { groups, seconds } = spreadSentences(sentences, items.length);
    durations = kitDurations(items, { slideSeconds: kit.slide_seconds, textSeconds: seconds, cuesEnd });
    if (sentences.length) segments = slideCaptions(groups, durations);
    segments ||= [];
  } else durations = kitDurations(items, { slideSeconds: kit.slide_seconds, cuesEnd: pictures ? cuesEnd : 0 });
  if (durations.reduce((a, b) => a + b, 0) > KIT_MAX_SECONDS + 1) throw new Error("ролик получается длиннее 10 минут: уберите часть материалов");
  await stage("join");
  const parts = [];
  for (const [index, item] of items.entries()) {
    checkStop();
    parts.push(await node.renderKitPart(item, { format, duration: durations[index], muted: kit.mode !== "montage", index, workspace, seed: kit.seed || String(kit.script || items.length) }));
  }
  log(`«Создать»: собрано частей ${parts.length}, формат ${format}`);
  let base = await node.concatBrollSources(parts, workspace, { maxDuration: KIT_MAX_SECONDS + 5, threads: 2 });
  if (narration) base = { ...base, path: await node.replaceKitAudio(base.path, narration.path, base.duration, workspace) };
  return { ...base, format, segments, voice: kit.mode !== "slideshow" };
}
