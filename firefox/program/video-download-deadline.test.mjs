// Review 04-program-steps (12.11.2026): a media server that trickles a byte every few seconds stays under the socket's
// inactivity timeout and used to hold the node's render lock for hours. A download has an overall deadline and ends with
// the run's abort.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { downloadAsset } from "./video-render-node.mjs";

async function withTricklingServer(fn) {
  const oldLookup = dns.lookup, oldRequest = http.request;
  const state = { destroyed: null, timer: null };
  dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  http.request = (_url, _options, callback) => {
    const request = new EventEmitter();
    const body = new Readable({ read() {} });
    body.statusCode = 200; body.headers = { "content-type": "video/mp4" };
    request.destroy = (error) => { state.destroyed = error || new Error("destroyed"); clearInterval(state.timer); body.destroy(error); };
    request.end = () => {
      callback(body);
      state.timer = setInterval(() => body.push(Buffer.from("x")), 20);   // well under any inactivity timeout
    };
    return request;
  };
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-deadline-"));
  try { return await fn({ resolve: (name) => path.join(root, name) }, state); }
  finally { clearInterval(state.timer); dns.lookup = oldLookup; http.request = oldRequest; await rm(root, { recursive: true, force: true }); }
}

test("a trickling download ends at its overall deadline and the request is destroyed", async () => {
  await withTricklingServer(async (workspace, state) => {
    const started = Date.now();
    await assert.rejects(downloadAsset("http://cdn.example.test/slow.mp4", workspace, ["example.test"], { timeoutMs: 60000, deadlineMs: 250 }),
      /общий лимит времени/);
    assert.ok(Date.now() - started < 3000, "it does not wait for the inactivity timeout");
    assert.ok(state.destroyed, "the HTTP request is destroyed, not left running");
  });
});

test("the run's abort ends a download at once", async () => {
  await withTricklingServer(async (workspace, state) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(downloadAsset("http://cdn.example.test/slow.mp4", workspace, ["example.test"], { timeoutMs: 60000, signal: controller.signal }),
      /остановлена вместе с запуском/);
    assert.ok(state.destroyed);
    await assert.rejects(downloadAsset("http://cdn.example.test/slow.mp4", workspace, ["example.test"], { signal: controller.signal }),
      /остановлена вместе с запуском/, "an already aborted run does not start a download");
  });
});

test("an interpreter's abort reaches the signal its video step hands to downloads", async () => {
  const { Interpreter } = await import("./interpreter.mjs");
  const it = new Interpreter({ driver: null, program: { steps: [] }, job: { params: {} } });
  const signal = it.abortSignal;
  assert.equal(signal.aborted, false);
  it.abort("watchdog");
  assert.equal(signal.aborted, true);
  const late = new Interpreter({ driver: null, program: { steps: [] }, job: { params: {} } });
  late.abort("stopped before the step");
  assert.equal(late.abortSignal.aborted, true);
});
