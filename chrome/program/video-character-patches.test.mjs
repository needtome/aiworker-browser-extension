import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatches, characterPatches, findField, inspectPatches, patchFile, patchPrompt, readPicture, writePicture } from "./video-character-patches.mjs";
import { characterFramePrompt, characterSceneRules, prepareCharacterFrames } from "./video-character.mjs";
import { subtitleZone } from "./video-style.mjs";

const W = 320, H = 480;
function picture(bg = [235, 120, 30]) { const data = new Uint8Array(W * H * 3); for (let i = 0; i < W * H; i++) data.set(bg, i * 3); return { data, width: W, height: H }; }
function poly(p, q, color) {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    if (q.every((a, i) => { const b = q[(i + 1) % q.length]; return (b[0] - a[0]) * (y + .5 - a[1]) - (b[1] - a[1]) * (x + .5 - a[0]) >= 0; })) p.data.set(color, (y * W + x) * 3);
  return p;
}
const at = (p, x, y) => [...p.data.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
const QUAD = [[80, 200], [240, 210], [236, 270], [84, 262]], PINK = [250, 0, 245];
const art = { width: 200, height: 80, data: new Uint8Array(200 * 80 * 3).map((_, i) => (Math.floor(i / 3) % 200 < 100 ? [250, 250, 250] : [20, 30, 60])[i % 3]) };
const patch = { key: "vest", color: [255, 0, 255], hue: 300, plain: [235, 120, 30], views: ["front"], maxBottom: .58, place: "vest placard" };

test("a clean field takes the artwork by perspective; no key colour is left", () => {
  const p = poly(picture(), QUAD, PINK), found = findField(p, 300);
  assert.equal(found.status, "ok");
  for (let i = 0; i < 4; i++) assert.ok(Math.hypot(found.quad[i][0] - QUAD[i][0], found.quad[i][1] - QUAD[i][1]) < 4, `corner ${i}`);
  assert.deepEqual(applyPatches(p, [patch], new Map([["vest", art]])), { vest: "art" });
  assert.ok(at(p, 110, 235)[0] > 220 && at(p, 110, 235)[1] > 220, "left half is the light half");
  assert.ok(at(p, 215, 240)[0] < 60, "right half is the dark half");
  assert.equal(findField(p, 300).status, "absent");
  assert.deepEqual(at(p, 20, 20), [235, 120, 30]);
});

test("a covered field, two fields or a twisted one is painted over, never half drawn", () => {
  const covered = poly(poly(picture(), QUAD, PINK), [[60, 190], [150, 190], [150, 250], [60, 250]], [200, 150, 120]);
  assert.equal(findField(covered, 300).status, "bad");
  assert.deepEqual(applyPatches(covered, [patch], new Map([["vest", art]])), { vest: "plain" });
  assert.equal(findField(covered, 300).status, "absent");
  const near = at(covered, 200, 240); assert.ok(Math.abs(near[0] - 235) < 25 && Math.abs(near[1] - 120) < 25);
  const two = poly(poly(picture(), QUAD, PINK), [[20, 400], [80, 400], [80, 440], [20, 440]], PINK);
  assert.match(findField(two, 300).reason, /more than one place/);
});

test("a sign under the captions is painted over, a cover has no captions and keeps it", () => {
  const low = () => poly(picture(), QUAD.map(([x, y]) => [x, y + 150]), PINK);
  assert.deepEqual(applyPatches(low(), [patch], new Map([["vest", art]])), { vest: "plain" });
  assert.deepEqual(applyPatches(low(), [{ ...patch, maxBottom: null }], new Map([["vest", art]])), { vest: "art" });
});

test("a pink sky and a dull green container are not fields", () => {
  const sky = poly(picture(), [[0, 0], [320, 0], [320, 150], [0, 150]], [226, 130, 190]);
  assert.equal(findField(sky, 300).status, "absent");
  assert.equal(findField(poly(picture(), QUAD, [60, 120, 55]), 120).status, "absent");
});

test("inspection names what to redo: missing in a view that shows it, too low, broken", () => {
  assert.equal(inspectPatches(poly(picture(), QUAD, PINK), [patch], "front").ok, true);
  assert.match(inspectPatches(picture(), [patch], "front").issues[0], /missing/);
  assert.equal(inspectPatches(picture(), [patch], "back").ok, true);
  assert.match(inspectPatches(poly(picture(), QUAD.map(([x, y]) => [x, y + 150]), PINK), [patch], "front").issues[0], /too low/);
});

test("bad entries are dropped, the prompt names the fields and the owner's scene rules reach the director", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const context = { characters: [{ name: "R", appearance: "a", scene_rules: "No smiles in accidents.", patches: [{ key: "vest", color: "#ff00ff", art: png, place: "vest placard" }, { color: "#808080", art: png }, { color: "#00ff00", art: "http://x" }] }] };
  assert.deepEqual(characterPatches(context).map(p => p.key), ["vest"]);
  assert.match(patchPrompt(characterPatches(context)), /vest placard: one flat blank.*#FF00FF/);
  const args = { scene: { action: "a", camera: "c", view: "front" }, sentence: "s", topic: "t", aspect: "9:16" };
  assert.match(characterFramePrompt({ context, ...args }), /sign on the chest between 36% and 54%[\s\S]*EMPTY SIGN FIELDS/);
  assert.doesNotMatch(characterFramePrompt({ context: { characters: [{ name: "R", appearance: "a" }] }, ...args }), /SIGN FIELDS|sign on the chest/);
  const closeup = characterFramePrompt({ context, ...args, scene: { action: "a", camera: "c", view: "closeup" } });
  assert.match(closeup, /sign on the chest is NOT visible/); assert.doesNotMatch(closeup, /between 36% and 54%/);
  assert.match(characterSceneRules(context), /No smiles in accidents/);
});

test("a frame with a broken sign is redone twice at most and then kept for painting over", async () => {
  const scenes = [{ text: "One." }], made = [], log = [];
  const run = (verdicts) => { made.length = 0; return prepareCharacterFrames({ scenes, stepPath: "1", scriptContext: "s", personaIds: [7], aspect: "9:16", cap: 12, dailyLimit: 60, interpreter: { log: m => log.push(m) },
    api: { ai: async () => ({ text: JSON.stringify({ scenes: [{ action: "speaks on the deck" }] }) }) },
    request: async p => p.action === "character_context" ? { characters: [{ name: "R", appearance: "a" }] } : p.action === "character_lookup" ? { frames: {}, used_today: 0, daily_limit: 60 } : (made.push(p), p),
    wait: async p => ({ status: "done", url: `u${p.character_attempt}`, check: { ok: true, view: "front" } }), inspect: async image => ({ ok: verdicts[Number(image.url.slice(1))], issues: ["vest field: covered"] }) }); };
  assert.equal((await run([false, true])).get(scenes[0]).image.url, "u1");
  assert.match(made[1].prompt, /fix this: vest field: covered/);
  assert.equal((await run([false, false, false])).get(scenes[0]).image.url, "u2"); assert.equal(made.length, 3);
});

test("captions of a signed character start below the sign", () => {
  const texts = ["A short line of the story for the sea"];
  const zone = subtitleZone(texts, { subtitle: { mode: "box" } }, 1080, 1920, 1.5, { highest: .58, lowest: .64, bottom: .84 });
  assert.ok(zone.top >= 1920 * .58 && zone.bottom <= 1920 * .84 + 1);
  assert.ok(subtitleZone(texts, { subtitle: { mode: "box" } }, 1080, 1920, 1.5).top < zone.top);
});

test("a file goes through ffmpeg and back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "signs-")), source = join(dir, "f.png"), artFile = join(dir, "a.png");
  await writePicture(poly(picture(), QUAD, PINK), source); await writePicture(art, artFile);
  const { readFile } = await import("node:fs/promises");
  const done = await patchFile(source, [{ ...patch, art: await readFile(artFile) }]);
  assert.deepEqual(done.fields, { vest: "art" });
  assert.equal(findField(await readPicture(done.path), 300).status, "absent");
});
