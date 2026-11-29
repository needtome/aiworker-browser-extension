import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureFrame, openIsolatedPage, renderCleanCoverImage } from "./video-render-node.mjs";

test("HTML rendering resolves its context on demand and closes only the isolated context", async () => {
  let resolutions = 0, sharedClosed = 0, isolatedClosed = 0, pagesClosed = 0, newContextOptions;
  const page = { close: async () => { pagesClosed++; } };
  const isolated = { newPage: async () => page, close: async () => { isolatedClosed++; } };
  const shared = { browser: () => ({ newContext: async options => { newContextOptions = options; return isolated; } }), close: async () => { sharedClosed++; } };
  const provider = async () => { resolutions++; return shared; };
  assert.equal(resolutions, 0, "providing the callback does not acquire Chromium");
  const opened = await openIsolatedPage(provider);
  assert.equal(resolutions, 1);
  assert.deepEqual(newContextOptions, { javaScriptEnabled: true, serviceWorkers: "block" });
  await opened.close();
  assert.equal(pagesClosed, 1);
  assert.equal(isolatedClosed, 1);
  assert.equal(sharedClosed, 0);
});

test("a frame that times out once is retried with a longer budget (task 197, 10.11.2026)", async () => {
  const calls = [];
  const page = { screenshot: async (o) => { calls.push(o.timeout); if (calls.length === 1) throw new Error("page.screenshot: Timeout 5000ms exceeded."); return Buffer.from("png"); } };
  await captureFrame(page, "/tmp/f.png");
  assert.deepEqual(calls, [5000, 20000]);
});

test("a non-timeout error is not retried", async () => {
  let n = 0;
  const page = { screenshot: async () => { n++; throw new Error("Target closed"); } };
  await assert.rejects(captureFrame(page, "/tmp/f.png"), /Target closed/);
  assert.equal(n, 1);
});

test("clean cover JPEG stays within the 1 MiB upload contract", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "aiworker-clean-cover-test-"));
  try {
    const width = 1080, height = 1920;
    const pixels = Buffer.alloc(width * height * 3);
    let seed = 0x1428;
    for (let i = 0; i < pixels.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = seed >>> 24;
    }
    const source = path.join(root, "detailed-source.ppm");
    await fs.writeFile(source, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]));
    const cover = await renderCleanCoverImage({ backgroundPath: source, workspace: { resolve: (...parts) => path.join(root, ...parts) } });
    const bytes = await fs.readFile(cover);
    assert.ok(bytes.length <= 1024 * 1024, `rendered ${bytes.length} bytes`);
    assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
