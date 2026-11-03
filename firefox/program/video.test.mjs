import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  splitSentences, sceneDuration, findSceneAsset, chooseCandidate, buildAss, PROVIDER_ORDER, searchStock,
} from "./video.mjs";
import { animationHtml, VIDEO_ANIMATION_TEMPLATES } from "./video-templates.mjs";
import {
  acquireRenderLock, withVideoWorkspace, buildFfmpegInvocation, renderVideo, downloadAsset,
} from "./video-render-node.mjs";

test("sentence segmentation splits long clauses near an eight second reading window and merges short sentences", () => {
  const text = "Да. Это короткое предложение. " + "Это длинный текст, который содержит много слов и важные подробности, а также продолжение истории и ещё несколько деталей, чтобы проверить деление сцен по длительности чтения. ".repeat(3);
  const scenes = splitSentences(text, { charsPerSecond: 15, maxSeconds: 8, maxScenes: 40 });
  assert.ok(scenes.length > 2);
  assert.match(scenes[0], /Да\. Это короткое предложение\./);
  assert.ok(scenes.every((scene) => scene.length <= 120));
  assert.throws(() => splitSentences("One sentence with enough words to exceed the minimum scene length. Another sentence with enough words to exceed the minimum.", { maxScenes: 1 }), { code: "VIDEO_SCENES_LIMIT" });
});

test("scene duration uses ffprobe audio duration plus the configured pause", () => {
  assert.equal(sceneDuration({ audioDuration: 2.35, text: "spoken sentence", pause: 0.4 }), 2.75);
  assert.equal(sceneDuration({ text: "1234567890", charsPerSecond: 10, pause: 0 }), 1);
});

test("provider fallback is Pexels video, Pixabay video, then the three photo sources", async () => {
  const order = [];
  const result = await findSceneAsset(async (provider) => { order.push(provider); return provider === "unsplash_photo" ? { url: "https://images.unsplash.com/a.jpg" } : null; });
  assert.deepEqual(order, PROVIDER_ORDER.slice(0, 4));
  assert.equal(result.url, "https://images.unsplash.com/a.jpg");
  const used = new Set();
  assert.equal(findAssetWithCandidates("pexels_video", used), "https://cdn/video-long.mp4");
});

test("stock fallback uses mocked API responses and reaches Pexels photos after both video APIs miss", async () => {
  const requests = [], interpreter = { secrets: { PEXELS_API_KEY: "test", PIXABAY_API_KEY: "test", UNSPLASH_ACCESS_KEY: "test" }, job: {}, domains: [], vars: {},
    async apiRequest(request) {
      requests.push(new URL(request.url).hostname + new URL(request.url).pathname);
      const result = request.url.includes("pexels.com/v1/videos") ? { videos: [] } : request.url.includes("pixabay.com/api/videos") ? { hits: [] }
        : request.url.includes("pexels.com/v1/search") ? { photos: [{ width: 1080, height: 1920, photographer: "Test artist", url: "https://www.pexels.com/photo/42/", src: { large: "https://images.pexels.com/test.jpg" } }] } : {};
      interpreter.vars[request.into] = result;
    } };
  const used = new Set();
  const found = await findSceneAsset((provider) => searchStock(interpreter, provider, ["test query"], "9:16", used, 5));
  assert.equal(found.provider, "Pexels");
  assert.equal(found.kind, "photo");
  assert.deepEqual(requests, ["api.pexels.com/v1/videos/search", "pixabay.com/api/videos/", "api.pexels.com/v1/search"]);
});

test("candidate choice prefers a matching format and a stock clip long enough for the scene", () => {
  const rows = [
    { url: "short.mp4", width: 720, height: 1280, duration: 3, video_files: [{ link: "https://videos.pexels.com/short.mp4", width: 720, height: 1280 }] },
    { url: "long.mp4", width: 720, height: 1280, duration: 14, video_files: [{ link: "https://videos.pexels.com/long.mp4", width: 720, height: 1280 }] },
  ];
  assert.equal(chooseCandidate("pexels_video", rows, "9:16", new Set(), 8)?.url, "https://videos.pexels.com/long.mp4");
});

test("ASS subtitles contain safe zones and karaoke word timing", () => {
  const ass = buildAss([{ text: "Защищённый текст", start: 0, end: 2.4 }], { format: "9:16", style: "karaoke", font: "Arial", maxChars: 16 });
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /MarginV, Encoding/);
  assert.match(ass, /\\k[1-9][0-9]*/);
  assert.match(ass, /Защищённый/);
  assert.doesNotMatch(ass, /fake\/font/);
  const reveal = buildAss([{ text: "one two three", start: 0, end: 3 }], { format: "4:5", style: "reveal" });
  assert.equal((reveal.match(/Dialogue:/g) || []).length, 3);
  assert.match(reveal, /Dialogue: 0,0:00:00\.00,0:00:01\.00,Default,,0,0,0,,one/);
  assert.match(reveal, /Dialogue: 0,0:00:01\.00,0:00:02\.00,Default,,0,0,0,,one two/);
  assert.match(reveal, /Dialogue: 0,0:00:02\.00,0:00:03\.00,Default,,0,0,0,,one two three/);
  assert.match(reveal, /Alignment, MarginL/);
  assert.match(buildAss([{ text: "x", start: 0, end: 1 }], { format: "4:5", style: "auto" }), /Style: Default,[^\n]*,1,2,72,72,140,1/);
});

async function withMockDownload(responses, verifyLookup, fn) {
  const oldLookup = dns.lookup, oldRequest = http.request;
  const count = { requests: 0 };
  dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  http.request = (url, options, callback) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      count.requests++;
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error);
        verifyLookup?.(addresses, count.requests);
        const response = responses.shift();
        assert.ok(response, "unexpected additional download request");
        const stream = Readable.from([Buffer.from(response.body || "")]);
        stream.statusCode = response.status;
        stream.headers = response.headers || {};
        callback(stream);
      });
    };
    return request;
  };
  try { return await fn(count); }
  finally { dns.lookup = oldLookup; http.request = oldRequest; }
}

test("pinned downloader lookup returns the address list requested by Node 20", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-lookup-"));
  try {
    const addresses = [{ address: "93.184.216.34", family: 4 }];
    await withMockDownload([{ status: 200, headers: { "content-type": "video/mp4", "content-length": "5" }, body: "video" }], (result) => {
      assert.deepEqual(result, addresses);
    }, async () => {
      const file = await downloadAsset("http://cdn.example.test/video.mp4", { resolve: (name) => path.join(root, name) }, ["example.test"]);
      assert.equal(await (await import("node:fs/promises")).readFile(file, "utf8"), "video");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("relative media redirects resolve against the validated URL and download successfully", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-redirect-"));
  try {
    await withMockDownload([
      { status: 302, headers: { location: "/media/final.mp4" } },
      { status: 200, headers: { "content-type": "video/mp4", "content-length": "5" }, body: "video" },
    ], null, async (count) => {
      const file = await downloadAsset("http://cdn.example.test/start.mp4", { resolve: (name) => path.join(root, name) }, ["example.test"]);
      assert.equal(count.requests, 2);
      assert.equal(await (await import("node:fs/promises")).readFile(file, "utf8"), "video");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("video compose scenes discard caller-supplied renderer paths", async () => {
  const { normalizeComposeScene } = await import("./video.mjs");
  assert.equal(typeof normalizeComposeScene, "function");
  const scene = normalizeComposeScene({ clip_url: "https://cdn.example.test/a.mp4", text: "Safe", duration: 5, speed: 1.2,
    audio_path: "http://127.0.0.1:80/private", voice_path: "/etc/passwd", overlay_path: "http://10.0.0.1/a.webm", asset: { path: "/tmp/secret" } });
  assert.deepEqual(scene, { clip_url: "https://cdn.example.test/a.mp4", text: "Safe", duration: 5, speed: 1.2 });
});

test("built-in animation catalogue is versioned and escapes text", () => {
  assert.ok(Object.keys(VIDEO_ANIMATION_TEMPLATES).length >= 5);
  assert.match(animationHtml("kinetic_title", { text: "<script>alert(1)</script>" }), /&lt;script&gt;/);
  assert.doesNotMatch(animationHtml("kinetic_title", { text: "<script>alert(1)</script>" }), /<h1><script>/);
});

test("ffmpeg command builder wraps in low priority and applies thread, CPU, memory and subtitle args", () => {
  const call = buildFfmpegInvocation("ffmpeg", ["-vf", "subtitles=subtitles.ass", "out.mp4"], { threads: 3, cores: 8, nice: true, ionice: true });
  assert.equal(call.command, "ionice");
  assert.deepEqual(call.args.slice(0, 5), ["-c3", "nice", "-n", "15", "ffmpeg"]);
  assert.ok(call.args.includes("-threads"));
  assert.ok(call.args.includes("subtitles=subtitles.ass"));
  const scope = buildFfmpegInvocation("ffmpeg", ["out.mp4"], { threads: 2, cores: 4, memoryMaxMb: 3072, systemd: true, nice: true, ionice: false });
  assert.equal(scope.command, "systemd-run");
  assert.ok(scope.args.includes("--property=CPUQuota=200%"));
  assert.ok(scope.args.includes("--property=MemoryMax=3072M"));
  assert.ok(scope.args.includes("-n"));
});

test("only one renderer gets the node lock and workspace cleanup runs after an error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-test-lock-"));
  const lockPath = path.join(root, "renderer.lock");
  const first = await acquireRenderLock(lockPath);
  await assert.rejects(acquireRenderLock(lockPath), { code: "ENVIRONMENT" });
  await first.release();
  const tempRoot = path.join(root, "tmp");
  const previous = process.env.AIWORKER_VIDEO_TMP;
  process.env.AIWORKER_VIDEO_TMP = tempRoot;
  try {
    await assert.rejects(withVideoWorkspace(async ({ dir, resolve }) => {
      await writeFile(resolve("partial"), "partial");
      throw new Error("simulated renderer failure");
    }, { minFreeBytes: 0 }), /simulated renderer failure/);
    assert.deepEqual(await readdir(tempRoot), []);
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("render a two-scene vertical MP4 with burned subtitles when local ffmpeg and libass exist", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const filters = spawnSync(ffmpeg, ["-filters"], { encoding: "utf8" }).stdout;
  if (!filters.includes(" subtitles ")) return t.skip("local ffmpeg has no libass subtitles filter");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-e2e-"));
  const previous = process.env.AIWORKER_VIDEO_TMP;
  process.env.AIWORKER_VIDEO_TMP = root;
  try {
    await withVideoWorkspace(async (workspace) => {
      const clips = [];
      for (const [i, color] of ["red", "blue"].entries()) {
        const clip = workspace.resolve(`source-${i}.mp4`);
        const made = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=360x640:r=30`, "-f", "lavfi", "-i", "sine=frequency=700:sample_rate=44100", "-t", "0.7", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip], { encoding: "utf8" });
        assert.equal(made.status, 0, made.stderr);
        clips.push({ text: `Scene ${i + 1}`, duration: 1, asset: { path: clip, kind: "video" } });
      }
      const output = await renderVideo({ scenes: clips, format: "9:16", settings: { style: "bottom_bar", font: "DejaVu Sans", fontSize: 36, background: true, transition: "none", threads: 1 }, workspace, context: null });
      const probed = spawnSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output], { encoding: "utf8" });
      assert.equal(probed.status, 0, probed.stderr);
      assert.ok(Number(probed.stdout.trim()) > 1.8 && Number(probed.stdout.trim()) < 2.3, probed.stdout);
    }, { minFreeBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    await rm(root, { recursive: true, force: true });
  }
});

function findAssetWithCandidates(provider, used) {
  return chooseCandidate(provider, [
    { url: "short", duration: 2, width: 720, height: 1280, video_files: [{ link: "https://cdn/video-short.mp4", width: 720, height: 1280 }] },
    { url: "long", duration: 12, width: 720, height: 1280, video_files: [{ link: "https://cdn/video-long.mp4", width: 720, height: 1280 }] },
  ], "9:16", used, 8)?.url;
}

test("an empty Zvukogram voice falls back to the plugin's defaults by alphabet", async () => {
  const { defaultVoice } = await import("./video.mjs");
  assert.equal(defaultVoice("Проверка озвучки"), "Марфа");
  assert.equal(defaultVoice("Перевірка їжака"), "Марфа");
  assert.equal(defaultVoice("Voice check"), "Joanna");
});

test("the centered preset is large by default", async () => {
  const { buildAss } = await import("./video.mjs");
  const ass = buildAss([{ text: "Google ответил обновлением Gemini.", duration: 2 }], { style: "center" });
  assert.match(ass, /Style: Default,Arial,84,/);
  assert.match(buildAss([{ text: "x", duration: 1 }], { style: "center", size: 70 }), /Style: Default,Arial,70,/);
});
