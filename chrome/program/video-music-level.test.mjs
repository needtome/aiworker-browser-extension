import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { renderVideo, withVideoWorkspace } from "./video-render-node.mjs";
import { musicVolumeUnderSpeech, parseLoudness } from "./video-music-level.mjs";

test("music stays 20 LU below the voice whatever the track loudness, and is never raised", () => {
  const level = (volume, music) => music + 20 * Math.log10(musicVolumeUnderSpeech(volume, -18, music));
  for (const music of [-8, -14, -23]) assert.ok(level(.16, music) <= -37.9, `${music}`);
  assert.equal(musicVolumeUnderSpeech(.02, -18, -8), .02, "a quiet choice is kept");
  assert.equal(musicVolumeUnderSpeech(.1, -18, -30), .1);
  assert.equal(musicVolumeUnderSpeech(0, -18, -8), 0);
  assert.ok(musicVolumeUnderSpeech(.12, -30, -9) < musicVolumeUnderSpeech(.12, -18, -9), "a quiet voice lowers the music further");
});

test("an unmeasured voice or track keeps the chosen volume", () => {
  assert.equal(musicVolumeUnderSpeech(.12, null, -9), .12);
  assert.equal(musicVolumeUnderSpeech(.12, -18, null), .12);
});

test("the summary of the ffmpeg report is read, silence is not a level", () => {
  const report = (value) => `[Parsed_ebur128_0] t: 1 I: -33.0 LUFS\n  Integrated loudness:\n    I:         ${value} LUFS\n    Threshold: -27.8 LUFS`;
  assert.equal(parseLoudness(report("-17.6")), -17.6);
  assert.equal(parseLoudness(report("-70.0")), null);
  assert.equal(parseLoudness(""), null);
});

test("a rendered narrated video lowers a loud track under the voice", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg) return t.skip("ffmpeg not installed");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-music-level-"));
  const previous = { tmp: process.env.AIWORKER_VIDEO_TMP, ffmpeg: process.env.AIWORKER_FFMPEG }, info = console.info, seen = [];
  process.env.AIWORKER_VIDEO_TMP = root; process.env.AIWORKER_FFMPEG = ffmpeg;
  console.info = (...parts) => { if (`${parts[0]}`.startsWith("video music selected")) seen.push(JSON.parse(parts[1])); };
  try {
    await withVideoWorkspace(async (workspace) => {
      const make = (args) => assert.equal(spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" }).status, 0);
      const voice = workspace.resolve("voice.wav"), music = workspace.resolve("music.wav"), photo = workspace.resolve("photo.png");
      make(["-f", "lavfi", "-i", "sine=300:d=3", "-af", "volume=-6dB", "-ar", "44100", "-ac", "2", voice]);
      make(["-f", "lavfi", "-i", "anoisesrc=d=8:c=pink:a=0.9", "-af", "loudnorm=I=-9:TP=-0.5", "-ar", "44100", "-ac", "2", music]);
      make(["-f", "lavfi", "-i", "color=c=red:s=360x640", "-frames:v", "1", photo]);
      const render = (scene, volume) => renderVideo({ scenes: [{ text: "Narration", duration: 3, asset: { path: photo, kind: "photo" }, ...scene }], format: "9:16",
        settings: { transition: "cut", threads: 1, musicUrl: "https://example.com/m.wav", musicVolume: volume }, workspace, context: null, assetLoader: async () => music });
      await render({ audio_path: voice }, .5);
      await render({ audio_path: voice }, .01);
      await render({}, .5);
    }, { minFreeBytes: 0 });
  } finally {
    console.info = info;
    for (const [key, value] of [["AIWORKER_VIDEO_TMP", previous.tmp], ["AIWORKER_FFMPEG", previous.ffmpeg]]) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(seen.length, 3);
  const [loud, quiet, noVoice] = seen;
  assert.ok(loud.levels.voice !== null && loud.levels.music !== null);
  assert.ok(loud.levels.music + 20 * Math.log10(loud.volume) <= loud.levels.voice - 19.9, JSON.stringify(loud));
  assert.equal(quiet.volume, .01);
  assert.equal(noVoice.volume, .5, "a video without narration keeps the chosen volume");
});
