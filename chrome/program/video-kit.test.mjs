import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runVideoBrollOp } from "./video.mjs";
import { kitDurations, kitFormat, slideCaptions, splitSpoken, spreadSentences } from "./video-kit.mjs";
import * as render from "./video-render-node.mjs";
import * as kitNode from "./video-kit-node.mjs";

test("durations: the voice and the subtitles are never cut, pictures share the voice", () => {
  const image = { kind: "image" }, video = { kind: "video", duration: 10 };
  assert.deepEqual(kitDurations([image, image, image], {}), [4, 4, 4]);
  assert.deepEqual(kitDurations([image, image], { narration: 20 }), [10, 10]);
  assert.deepEqual(kitDurations([video, image], { narration: 5 }), [10, 2], "the owner's video is not shortened to the voice");
  assert.deepEqual(kitDurations([video], { narration: 14 }), [14], "the last shot stays until the voice ends");
  assert.deepEqual(kitDurations([image, image], { slideSeconds: 3, narration: 8 }), [3, 5]);
  assert.deepEqual(kitDurations([image, image], { textSeconds: [6, 2] }), [6, 4]);
});

test("script over pictures: the order is kept and every caption lies inside its picture", () => {
  const { groups } = spreadSentences(["a one", "b two", "c three", "d four"], 2);
  assert.deepEqual(groups, [["a one", "b two"], ["c three", "d four"]]);
  const captions = slideCaptions(groups, [5, 6]);
  assert.equal(captions.length, 4); assert.equal(captions[0].start, 0); assert.ok(captions[1].end <= 5); assert.equal(captions[2].start, 5); assert.ok(captions[3].end <= 11);
  assert.deepEqual(spreadSentences(["one"], 3).groups, [["one"], [], []]);
});

test("a long sentence is cut at a comma and no word is lost", () => {
  const long = "Это длинное предложение, " + "слово ".repeat(60) + "конец.";
  const rows = splitSpoken("Коротко. " + long);
  assert.equal(rows[0], "Коротко."); assert.ok(rows.every((row) => row.length <= 160)); assert.equal(rows.join(" "), ("Коротко. " + long).replace(/\s+/g, " "));
});

test("a long phrase is several captions that keep every word and the phrase's time", () => {
  const rows = render.splitCaption({ start: 1, end: 5, text: "Сегодня мы говорим о йоге и здоровом дыхании каждое утро" }, 34);
  assert.equal(rows.length, 2); assert.equal(rows.map((r) => r.text).join(" "), "Сегодня мы говорим о йоге и здоровом дыхании каждое утро");
  assert.equal(rows[0].start, 1); assert.ok(Math.abs(rows[1].end - 5) < 1e-9); assert.ok(rows.every((r) => r.text.length <= 34));
});

test("format: the wish, else the first video's frame, pictures alone are vertical", () => {
  assert.equal(kitFormat({ format: "1:1" }, []), "1:1");
  assert.equal(kitFormat({}, [{ kind: "video", width: 1920, height: 1080 }]), "16:9");
  assert.equal(kitFormat({}, [{ kind: "image" }]), "9:16");
});

const ready = spawnSync("ffmpeg", ["-filters"], { encoding: "utf8" }).stdout?.includes(" subtitles ");

async function run(kit, files, { cutaways = [], speech = null, keep = null } = {}) {
  const reports = [], stored = [];
  const api = { file: async ({ runtime_report: r }) => {
    reports.push(r);
    if (r.action === "video_create_kit") return { kit };
    if (r.action === "video_broll_source") return { url: `https://store.example/${r.source_video_id}`, host: "store.example" };
    if (r.action === "video_broll_transcribe_plan") return { transcript: { segments: speech || [] }, cutaways };
    return { ok: true };
  } };
  const loaded = { ...render, ...kitNode, acquireRenderLock: async () => ({ release: async () => {} }),
    downloadAsset: async (url, workspace) => { const out = workspace.resolve(`dl-${path.basename(url)}`); await copyFile(files[path.basename(url)], out); return out; },
    readAndStoreVideo: async (file, _api, format, meta) => {
      const info = await kitNode.kitVideoInfo(file); stored.push({ format, purpose: meta.purpose, ...info, lufs: await render.integratedLoudness("ffmpeg", file, 0, 600) });
      if (keep && meta.purpose === "broll_output") await copyFile(file, keep);
      return { video_id: stored.length };
    } };
  const interpreter = { api, job: {}, vars: {}, place: "server", secrets: {}, redact: (v) => v, log: () => {}, progress: () => {}, checkStop: () => {}, currentStep: { path: "1" } };
  await runVideoBrollOp(interpreter, { op: "video_broll", kit: true, request_id: "9", source_video_id: String(kit.items[0].id), source_is_master: "false", title: "Set" }, async () => loaded);
  return { reports, stored, output: stored.find((row) => row.purpose === "broll_output") };
}

test("real render: two clips, one with sound and one silent", { skip: !ready, timeout: 240000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kit-")), ff = (args) => assert.equal(spawnSync("ffmpeg", ["-v", "error", "-y", ...args]).status, 0);
  try {
    ff(["-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-shortest", "-pix_fmt", "yuv420p", `${dir}/1.mp4`]);
    ff(["-f", "lavfi", "-i", "testsrc2=size=360x640:rate=30:duration=2", "-pix_fmt", "yuv420p", `${dir}/2.mov`]);
    const made = await run({ mode: "montage", items: [{ id: 1, kind: "video" }, { id: 2, kind: "video" }], cues: [], speech: true, cutaways: true, subtitles: true },
      { 1: `${dir}/1.mp4`, 2: `${dir}/2.mov` }, { speech: [{ start: 0.2, end: 2.5, text: "Привет, это первый клип" }], keep: process.env.KIT_KEEP_CLIPS });
    assert.ok(Math.abs(made.output.duration - 5) < 0.25, String(made.output.duration)); assert.equal(made.output.format, "16:9"); assert.ok(made.output.audio);
    const plan = made.reports.find((r) => r.action === "video_broll_transcribe_plan");
    assert.equal(plan.cutaways, true); assert.equal(plan.clip_starts.length, 2);
    assert.deepEqual([...new Set(made.reports.filter((r) => r.action === "video_create_stage").map((r) => r.stage))], ["download", "join", "speech", "render"]);
    // nothing to hear anywhere: recognition is not called and the video is still made
    const quiet = await run({ mode: "montage", items: [{ id: 2, kind: "video" }], cues: [], speech: true, cutaways: true, subtitles: true }, { 2: `${dir}/2.mov` });
    assert.ok(quiet.output); assert.ok(!quiet.reports.some((r) => r.action === "video_broll_transcribe_plan"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("real render: three pictures with text and music; music under an uploaded voice stays 20 dB lower", { skip: !ready, timeout: 240000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kit-")), ff = (args) => assert.equal(spawnSync("ffmpeg", ["-v", "error", "-y", ...args]).status, 0);
  try {
    for (const [i, color] of ["red", "green", "blue"].entries()) ff(["-f", "lavfi", "-i", `color=${color}:size=800x600`, "-frames:v", "1", `${dir}/${i + 1}.png`]);
    ff(["-f", "lavfi", "-i", "sine=frequency=220:duration=4", `${dir}/music.mp3`]);
    ff(["-f", "lavfi", "-i", "sine=frequency=900:duration=9", "-af", "volume=0.5", `${dir}/voice.wav`]);
    const items = [1, 2, 3].map((id) => ({ id, kind: "image" })), files = { 1: `${dir}/1.png`, 2: `${dir}/2.png`, 3: `${dir}/3.png`, 8: `${dir}/music.mp3`, 9: `${dir}/voice.wav` };
    const slides = await run({ mode: "slideshow", items, script: "Первая картинка. Вторая картинка. Третья картинка.", cues: [], speech: true, subtitles: true, music_id: 8 }, files, { keep: process.env.KIT_KEEP_SLIDES });
    assert.equal(slides.output.format, "9:16"); assert.ok(Math.abs(slides.output.duration - 12) < 0.4, String(slides.output.duration)); assert.ok(slides.output.lufs > -25, "music is heard");
    assert.ok(!slides.reports.some((r) => r.action === "video_broll_transcribe_plan"));
    const voiced = await run({ mode: "narrated", items, narration_id: 9, cues: [{ start: 0, end: 3, text: "Голос" }], subtitles: true, speech: false }, files);
    assert.ok(Math.abs(voiced.output.duration - 9) < 0.4, String(voiced.output.duration));
    const mixed = await kitNode.addKitMusic(`${dir}/voice.wav`.replace("voice.wav", "v.mp4"), files[8], { resolve: (n) => `${dir}/${n}` }).catch(() => null);
    assert.equal(mixed, null);
    ff(["-f", "lavfi", "-i", "color=black:size=320x240:duration=9", "-i", `${dir}/voice.wav`, "-shortest", `${dir}/v.mp4`]);
    const level = await kitNode.addKitMusic(`${dir}/v.mp4`, files[8], { resolve: (n) => `${dir}/${n}` });
    assert.ok(20 * Math.log10(level.volume) + level.music_lufs <= level.voice_lufs - 19.9, JSON.stringify(level));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
