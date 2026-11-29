// ffmpeg work of «Создать» (video-kit.mjs).
import { VIDEO_FORMATS } from "./video.mjs";
import { integratedLoudness, loopableImage, mediaDuration, buildMusicFilterGraph, runFfmpeg, runTool } from "./video-render-node.mjs";
import { motionFilter, sequenceMotions } from "./video-motion.mjs";
import { musicVolumeUnderSpeech } from "./video-music-level.mjs";

const FFMPEG = () => process.env.AIWORKER_FFMPEG || "ffmpeg";
const BASE = ["-hide_banner", "-loglevel", "error", "-y"];
const OUT = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart"];
const SLIDESHOW_LUFS = -16;

export async function kitVideoInfo(file) {
  const raw = await runTool("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { timeoutMs: 20000, nice: false, ionice: false });
  const probe = JSON.parse(raw.stdout), video = (probe.streams || []).find((s) => s.codec_type === "video");
  if (!video) throw new Error("в файле нет видео");
  const turn = Number(video.tags?.rotate ?? (video.side_data_list || []).find((row) => Number(row.rotation))?.rotation ?? 0), rotated = Math.abs(turn) % 180 === 90;
  return { duration: Number(probe.format?.duration) || 0, audio: (probe.streams || []).some((s) => s.codec_type === "audio"),
    width: Number(rotated ? video.height : video.width) || 0, height: Number(rotated ? video.width : video.height) || 0 };
}

const KIT_STILL = .86, even = (value) => Math.floor(value / 2) * 2;
/** The picture takes the middle 86% of the frame and none of it leaves the frame. */
export function kitMotion(index, seed = "") { return sequenceMotions(Array.from({ length: index + 1 }, () => ({ range: [.06, .074] })), seed)[index]; }

/** One visual in the output frame: shown whole over its own blurred copy, with its sound or with silence. */
export async function renderKitPart(item, { format, duration, muted, index, workspace, seed = "" }) {
  const [width, height] = VIDEO_FORMATS[format], output = workspace.resolve(`kit-part-${index}.mp4`), ffmpeg = FFMPEG();
  const args = [...BASE], image = item.kind === "image", keep = !image && !muted && item.audio;
  if (image) args.push("-loop", "1", "-framerate", "30", "-i", await loopableImage(item.path, ffmpeg, 2, 60000));
  else args.push("-i", item.path);
  if (!keep) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
  // a still moves inside a margin of its own blurred copy: the whole picture (a slide with text too) stays in the frame
  const inner = image ? KIT_STILL : 1, motion = image ? kitMotion(index, seed) : null;
  const graph = [`[0:v]fps=30,split=2[bg][fg]`,
    `[bg]scale=${width / 4}:${height / 4}:force_original_aspect_ratio=increase,crop=${width / 4}:${height / 4},boxblur=12:2,scale=${width}:${height},eq=brightness=-0.12[blur]`,
    `[fg]scale=${even(width * inner)}:${even(height * inner)}:force_original_aspect_ratio=decrease[fit]`,
    `[blur][fit]overlay=(W-w)/2:(H-h)/2,tpad=stop_mode=clone:stop_duration=${duration.toFixed(3)},trim=duration=${duration.toFixed(3)},setpts=PTS-STARTPTS,format=yuv420p${motion ? `,${motionFilter(motion, duration)}` : ""},setsar=1[v]`,
    `[${keep ? "0:a:0" : "1:a"}]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${duration.toFixed(3)},asetpts=PTS-STARTPTS[a]`];
  await runFfmpeg(ffmpeg, [...args, "-filter_complex_threads", "1", "-filter_complex", graph.join(";"), "-map", "[v]", "-map", "[a]", "-t", duration.toFixed(3), ...OUT, output],
    { threads: 2, timeoutMs: Math.max(120000, duration * 5000) });
  return { path: output, duration: await mediaDuration(output), width, height };
}

/** Spoken sentences → one track with short pauses, and the captions at the real times. */
export async function joinKitSpeech(rows, workspace, pause = 0.25) {
  const args = [...BASE], graph = [], segments = []; let at = 0;
  rows.forEach((row, i) => {
    args.push("-i", row.path);
    graph.push(`[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,apad=pad_dur=${pause}[s${i}]`);
    segments.push({ start: at, end: at + row.duration, text: row.text }); at += row.duration + pause;
  });
  graph.push(`${rows.map((_, i) => `[s${i}]`).join("")}concat=n=${rows.length}:v=0:a=1[a]`);
  const path = workspace.resolve("kit-voice.wav");
  await runFfmpeg(FFMPEG(), [...args, "-filter_complex", graph.join(";"), "-map", "[a]", path], { threads: 2, timeoutMs: 120000 });
  return { path, segments };
}

export async function replaceKitAudio(video, audio, duration, workspace) {
  const output = workspace.resolve("kit-voiced.mp4");
  await runFfmpeg(FFMPEG(), [...BASE, "-i", video, "-i", audio, "-filter_complex", `[1:a:0]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${Number(duration).toFixed(3)}[a]`,
    "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", output], { threads: 2, timeoutMs: 180000 });
  return output;
}

/** True when the track has something to hear; a silent one is not sent to speech recognition. */
export async function kitHasSound(file) { return (await integratedLoudness(FFMPEG(), file, 0, 600)) !== null; }

/** Music at least 20 dB under the voice; without any voice it plays at the usual loudness. */
export async function addKitMusic(video, music, workspace) {
  const duration = await mediaDuration(video), track = await mediaDuration(music), ffmpeg = FFMPEG();
  const voice = await integratedLoudness(ffmpeg, video, 0, 600), own = await integratedLoudness(ffmpeg, music, 0, 600);
  const volume = voice === null ? (own === null ? 0.5 : Math.min(1, Number((10 ** ((SLIDESHOW_LUFS - own) / 20)).toFixed(4)))) : own === null ? 0.05 : musicVolumeUnderSpeech(1, voice, own);
  const graph = buildMusicFilterGraph({ input: 1, videoDuration: duration, trackDuration: track, volume }).filter;
  const output = workspace.resolve("kit-music.mp4");
  await runFfmpeg(ffmpeg, [...BASE, "-i", video, "-i", music, "-filter_complex", `${graph};[0:a:0]aresample=48000[main];[bg]aresample=48000[quiet];[main][quiet]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97[a]`,
    "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", output], { threads: 2, timeoutMs: Math.max(180000, duration * 2000) });
  return { path: output, volume, voice_lufs: voice, music_lufs: own };
}
