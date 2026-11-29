import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { brollClipIds, runVideoBrollOp } from "./video.mjs";
import { withVideoWorkspace, normalizeBrollSource, concatBrollSources } from "./video-render-node.mjs";

// ADR 671: a B-roll montage of several owner clips.

test("clip list: ordered IDs, the single source without a list, the master always alone", () => {
  assert.deepEqual(brollClipIds("12, 9,30", 12), [12, 9, 30]);
  assert.deepEqual(brollClipIds("", 7), [7]);
  assert.deepEqual(brollClipIds("12,9", 44, true), [44]);
  assert.throws(() => brollClipIds("1,1", 1), /неверный список/);
  assert.throws(() => brollClipIds("1,x", 1), /неверный список/);
  assert.throws(() => brollClipIds(Array.from({ length: 11 }, (_, i) => i + 1).join(","), 1), /неверный список/);
});

test("montage op fetches every clip in order, joins them and reports the joins to the planner", async () => {
  const reports = [], calls = [];
  const api = {
    file: async ({ runtime_report: report }) => {
      reports.push(report);
      if (report.action === "video_broll_source") return { url: `https://store.example/v/${report.source_video_id}.mp4`, host: "store.example" };
      if (report.action === "video_broll_transcribe_plan") return { transcript: { segments: [{ start: 0, end: 1, text: "hi" }] }, cutaways: [] };
      return { ok: true };
    },
  };
  const workspace = { resolve: (name) => `/tmp/ws/${name}` };
  const renderer = {
    acquireRenderLock: async () => ({ release: async () => {} }),
    withVideoWorkspace: async (fn) => fn(workspace),
    downloadAsset: async (url) => { calls.push(["download", url]); return `/tmp/ws/${path.basename(url)}`; },
    normalizeBrollSource: async (input, _ws, options) => { calls.push(["normalize", path.basename(input), options.name]); return { path: `/tmp/ws/${options.name}`, duration: 5, width: 720, height: 1280, format: "9:16" }; },
    concatBrollSources: async (clips) => { calls.push(["concat", clips.map((clip) => path.basename(clip.path))]); return { path: "/tmp/ws/broll-joined.mp4", duration: 15, width: 720, height: 1280, format: "9:16", clip_starts: [0, 5, 10] }; },
    extractBrollAudio: async () => "/tmp/ws/a.mp3", brollAudioBase64: async () => "QUJD",
    readAndStoreVideo: async (file, _api, _format, meta) => { calls.push(["store", path.basename(file), meta.purpose]); return { video_id: meta.purpose === "broll_master" ? 501 : 502 }; },
    writeBrollSubtitles: async () => "/tmp/ws/s.ass",
    renderBrollVideo: async ({ source }) => { calls.push(["render", path.basename(source)]); return "/tmp/ws/out.mp4"; },
  };
  const interpreter = { api, job: {}, vars: {}, place: "server", redact: (value) => value, log: () => {}, progress: () => {}, checkStop: () => {}, currentStep: { path: "1" } };
  const result = await runVideoBrollOp(interpreter, { op: "video_broll", request_id: "9", source_video_id: "31", source_video_ids: "31,30,32", source_is_master: "false", title: "Clips" }, async () => renderer);
  assert.deepEqual(reports.filter((r) => r.action === "video_broll_source").map((r) => r.source_video_id), [31, 30, 32]);
  assert.deepEqual(calls.filter((c) => c[0] === "concat"), [["concat", ["broll-clip-1.mp4", "broll-clip-2.mp4", "broll-clip-3.mp4"]]]);
  const plan = reports.find((r) => r.action === "video_broll_transcribe_plan");
  assert.equal(plan.duration_seconds, 15); assert.deepEqual(plan.clip_starts, [0, 5, 10]);
  assert.deepEqual(calls.filter((c) => c[0] === "store" || c[0] === "render"), [["store", "broll-joined.mp4", "broll_master"], ["render", "broll-joined.mp4"], ["store", "out.mp4", "broll_output"]]);
  assert.equal(result.duration_seconds, 15);
});

test("a single clip keeps the old path: no join and no clip_starts", async () => {
  const reports = [], concat = [];
  const renderer = {
    acquireRenderLock: async () => ({ release: async () => {} }), withVideoWorkspace: async (fn) => fn({ resolve: (n) => `/tmp/ws/${n}` }),
    downloadAsset: async () => "/tmp/ws/src.mp4", normalizeBrollSource: async (_i, _w, o) => ({ path: `/tmp/ws/${o.name}`, duration: 8, width: 720, height: 1280, format: "9:16" }),
    concatBrollSources: async () => { concat.push(1); }, extractBrollAudio: async () => "a", brollAudioBase64: async () => "QUJD",
    readAndStoreVideo: async () => ({ video_id: 1 }), writeBrollSubtitles: async () => "s", renderBrollVideo: async () => "o",
  };
  const api = { file: async ({ runtime_report: r }) => { reports.push(r); return r.action === "video_broll_source" ? { url: "https://store.example/v.mp4", host: "store.example" } : { transcript: { segments: [] }, cutaways: [] }; } };
  await runVideoBrollOp({ api, job: {}, vars: {}, place: "server", redact: (v) => v, log: () => {}, progress: () => {}, checkStop: () => {} },
    { op: "video_broll", request_id: "3", source_video_id: "5", source_video_ids: "", source_is_master: "false" }, async () => renderer);
  assert.equal(concat.length, 0);
  const plan = reports.find((r) => r.action === "video_broll_transcribe_plan");
  assert.equal(plan.duration_seconds, 8); assert.equal("clip_starts" in plan, false);
});

test("joined clips of different orientation keep the first frame, both audio parts and the total length", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-broll-join-"));
  const previousTmp = process.env.AIWORKER_VIDEO_TMP, previousFfmpeg = process.env.AIWORKER_FFMPEG;
  process.env.AIWORKER_VIDEO_TMP = root; process.env.AIWORKER_FFMPEG = ffmpeg;
  try {
    await withVideoWorkspace(async (workspace) => {
      const make = (name, size, seconds, rate) => {
        const file = workspace.resolve(name);
        const made = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=green:s=${size}:r=25`, "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${rate}`,
          "-t", String(seconds), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file], { encoding: "utf8" });
        assert.equal(made.status, 0, made.stderr); return file;
      };
      const first = await normalizeBrollSource(make("a.mp4", "360x640", 2, 44100), workspace, { name: "clip-1.mp4" });
      const second = await normalizeBrollSource(make("b.mp4", "640x360", 3, 48000), workspace, { name: "clip-2.mp4" });
      const joined = await concatBrollSources([first, second], workspace, { threads: 1 });
      assert.equal(joined.format, "9:16"); assert.deepEqual([joined.width, joined.height], [360, 640]);
      assert.deepEqual(joined.clip_starts.map((x) => Math.round(x)), [0, 2]);
      assert.ok(joined.duration > 4.8 && joined.duration < 5.3, `joined duration ${joined.duration}`);
      const probed = JSON.parse(spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", joined.path], { encoding: "utf8" }).stdout).streams;
      assert.deepEqual(probed.map((s) => s.codec_type).sort(), ["audio", "video"]);
      assert.deepEqual([probed.find((s) => s.codec_type === "video").width, probed.find((s) => s.codec_type === "video").height], [360, 640]);
      await assert.rejects(concatBrollSources([{ ...first, duration: 400 }, { ...second, duration: 300 }], workspace), /600/);
    }, { minFreeBytes: 0 });
  } finally {
    if (previousTmp === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previousTmp;
    if (previousFfmpeg === undefined) delete process.env.AIWORKER_FFMPEG; else process.env.AIWORKER_FFMPEG = previousFfmpeg;
    await rm(root, { recursive: true, force: true });
  }
});
