import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { MOTION_GROUPS, motionFilter, movedBox, planMotion, sequenceMotions } from "./video-motion.mjs";
import { characterCaptionBand, stillMotionOptions, stillMotions } from "./video-render-node.mjs";
import { kitMotion } from "./video-kit-node.mjs";

const span = (m) => Math.max(Math.abs(Math.max(m.to.size / m.from.size, m.from.size / m.to.size) - 1), Math.abs(m.to.x - m.from.x) / m.from.size, Math.abs(m.to.y - m.from.y) / m.from.size);
const group = (effect) => Object.keys(MOTION_GROUPS).find(g => MOTION_GROUPS[g].includes(effect));
const kinds = (plans) => plans.map(plan => plan.effect).join(" ");

test("the same seed gives the same moves, another seed other ones; kinds never repeat in a row and all of them occur", () => {
  const free = Array.from({ length: 10 }, () => ({}));
  assert.deepEqual(sequenceMotions(free, "197:1"), sequenceMotions(free, "197:1"));
  const orders = new Set(); let firsts = new Set();
  for (let seed = 0; seed < 40; seed++) {
    const plans = sequenceMotions(free, `197:${seed}`);
    orders.add(kinds(plans)); firsts.add(plans[0].effect);
    assert.equal(new Set(plans.slice(0, 5).map(plan => group(plan.effect))).size, 5, kinds(plans));
    plans.forEach((plan, i) => { assert.ok(span(plan) >= 0.079 && span(plan) <= 0.141, `${plan.effect} ${span(plan)}`); if (i) assert.notEqual(group(plan.effect), group(plans[i - 1].effect)); });
  }
  assert.ok(orders.size >= 38, `${orders.size}`); assert.ok(firsts.size >= 6, [...firsts].join());
});

test("characters move up, down and diagonally too; a head is never more than a fifth out and is whole at one moment", () => {
  const boxes = [[0.107, 0.145, 0.723, 0.435], [0.2, 0.26, 0.8, 0.57], [0.13, 0.05, 0.735, 0.4], [0.044, 0.07, 0.956, 0.58], [0.31, 0.15, 0.65, 0.43], [0.02, 0.1, 0.4, 0.36], [0.5, 0.09, 1, 0.4]];
  const seen = new Set();
  for (let seed = 0; seed < 60; seed++) {
    const scenes = boxes.map(head_box => ({ character_frame: true, head_box, head_view: "front" })), plans = sequenceMotions(scenes.map(stillMotionOptions), seed);
    plans.forEach((plan, i) => {
      seen.add(group(plan.effect)); assert.ok(span(plan) >= 0.06 && span(plan) <= 0.141, `${plan.effect} ${span(plan)} ${boxes[i]}`);
      const width = boxes[i][2] - boxes[i][0], height = boxes[i][3] - boxes[i][1];
      for (const r of [plan.from, plan.to]) {
        const outX = Math.max(0, r.x - boxes[i][0], boxes[i][2] - r.x - r.size), outY = Math.max(0, r.y - boxes[i][1] - 0.08, boxes[i][3] - r.y - r.size);
        assert.ok(outX <= width * 0.23 + 0.01 && outY <= height * 0.23 + 0.01, `${plan.effect} ${boxes[i]} ${JSON.stringify(r)}`);
      }
      if (i) assert.notEqual(group(plan.effect), group(plans[i - 1].effect));
    });
    const band = characterCaptionBand(scenes, null, new Map(scenes.map((scene, i) => [scene, plans[i]])));
    assert.ok(!band || band.highest <= 0.6);
  }
  assert.deepEqual([...seen].sort(), Object.keys(MOTION_GROUPS).sort());
});

test("stills are chosen by the file; clips, the final card, the cover and an explicit «none» keep their own way", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiw-motion-")), png = path.join(dir, "a.png");
  try {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=16x16", "-frames:v", "1", png]);
    const asset = { path: png, kind: "photo" }, scenes = [{ asset }, { asset, image_effect: "none" }, { asset, is_final: true }, { asset: { path: "", kind: "video" } }, { asset, character_frame: true, image_effect: "none", head_box: [0.1, 0.2, 0.6, 0.5] }, { asset }];
    const motions = await stillMotions(scenes, 7);
    assert.deepEqual(scenes.map(scene => !!motions.get(scene)), [true, false, false, false, true, true]);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("slides of a kit move and stay whole", () => {
  for (const seed of ["a", "b"]) for (let i = 0; i < 10; i++) { const plan = kitMotion(i, seed); assert.ok(span(plan) >= 0.055, plan.effect);
    for (const out of movedBox([0.07, 0.07, 0.93, 0.93], plan)) assert.ok(out.left >= -1e-3 && out.top >= -1e-3 && out.right <= 1.001 && out.bottom <= 1.001, `${plan.effect} ${JSON.stringify(out)}`);
    if (i) assert.notEqual(group(plan.effect), group(kitMotion(i - 1, seed).effect)); }
});

test("real frames: every move goes on from frame to frame in equal small steps", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aiw-motion-")), png = path.join(dir, "p.png");
  try {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=360x640,drawbox=x=170:y=310:w=20:h=20:color=white:t=fill,gblur=2", "-frames:v", "1", png]);
    for (const effect of ["zoom_in", "zoom_out", "pan_right", "pan_up", "diagonal_down_left"]) {
      const plan = planMotion(effect, { focus: { x: 0, y: 0 } });
      const raw = execFileSync("ffmpeg", ["-v", "error", "-loop", "1", "-framerate", "30", "-t", "2", "-i", png, "-vf", `format=yuv420p,${motionFilter(plan, 2)},format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 28 });
      const centres = [];
      for (let f = 0; f < 60; f++) { let sum = 0, sx = 0, sy = 0; for (let y = 0; y < 640; y++) for (let x = 0; x < 360; x++) { const v = raw[f * 360 * 640 + y * 360 + x]; if (v > 24) { sum += v; sx += v * x; sy += v * y; } } centres.push([sx / sum, sy / sum]); }
      const total = Math.hypot(centres[59][0] - centres[0][0], centres[59][1] - centres[0][1]), steps = centres.slice(1).map((c, i) => Math.hypot(c[0] - centres[i][0], c[1] - centres[i][1]));
      assert.ok(total > 15, `${effect} moved ${total}`);
      assert.ok(Math.max(...steps) < (total / 59) * 1.8 && Math.min(...steps) > (total / 59) * 0.4, `${effect} steps ${Math.min(...steps)}..${Math.max(...steps)} of ${total / 59}`);
    }
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
