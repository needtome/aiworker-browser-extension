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
function solidArt(color) { const data = new Uint8Array(16 * 16 * 3); for (let i = 0; i < 16 * 16; i++) data.set(color, i * 3); return { data, width: 16, height: 16 }; }
function hsvHex(hue, saturation, value) {
  const chroma = value * saturation, x = chroma * (1 - Math.abs((hue / 60 % 2) - 1)), m = value - chroma;
  const [r, g, b] = [[chroma, x, 0], [x, chroma, 0], [0, chroma, x], [0, x, chroma], [x, 0, chroma], [chroma, 0, x]][Math.floor(hue / 60)];
  return `#${[r, g, b].map(channel => Math.round((channel + m) * 255).toString(16).padStart(2, "0")).join("")}`;
}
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
  const context = { characters: [{ name: "R", appearance: "a", scene_rules: "No smiles in accidents.", patches: [{ key: "vest", color: "#ff00ff", art: png, place: "vest placard" }, { color: "#00ff00", art: "http://x" }] }] };
  assert.deepEqual(characterPatches(context).map(p => p.key), ["p1_vest"]);
  assert.match(patchPrompt(characterPatches(context)), /vest placard: one flat blank.*#FF00FF/);
  const args = { scene: { action: "a", camera: "c", view: "front" }, sentence: "s", topic: "t", aspect: "9:16" };
  assert.match(characterFramePrompt({ context, ...args }), /sign on the chest between 36% and 54%[\s\S]*EMPTY SIGN FIELDS/);
  assert.doesNotMatch(characterFramePrompt({ context: { characters: [{ name: "R", appearance: "a" }] }, ...args }), /SIGN FIELDS|sign on the chest/);
  const closeup = characterFramePrompt({ context, ...args, scene: { action: "a", camera: "c", view: "closeup" } });
  assert.match(closeup, /sign on the chest is NOT visible/); assert.doesNotMatch(closeup, /between 36% and 54%/);
  assert.match(characterSceneRules(context), /No smiles in accidents/);
});

test("unsupported saturation and indistinguishable sign hues fail visibly", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  assert.throws(() => characterPatches({ characters: [{ patches: [{ color: "#808080", art: png }] }] }), /vivid key colour/);
  assert.throws(() => characterPatches({ characters: [{ patches: [{ color: hsvHex(0, .5, .9), art: png }] }] }), /vivid key colour/);
  assert.throws(() => characterPatches({ characters: [{ patches: [{ color: hsvHex(0, 1, .3), art: png }] }] }), /bright, vivid key colour/);
  assert.throws(() => characterPatches({ characters: [{ patches: [{ color: "#ff00ff", art: png }, { color: "#dd00dd", art: png }] }] }), /distinct key colour/);
});

test("eight characters retain 32 unique signs across shared local keys", () => {
  const colors = [];
  for (let hue = 0; hue < 360; hue += 45) for (const saturation of [.8, .99]) for (const value of [.65, .99]) colors.push(hsvHex(hue, saturation, value));
  const png = "data:image/png;base64,iVBORw0KGgo=", characters = [];
  for (let i = 0; i < 8; i++) characters.push({ persona_id: i + 1, patches: colors.slice(i * 4, i * 4 + 4).map(color => ({ key: "vest", color, art: png })) });
  const patches = characterPatches({ characters });
  assert.equal(patches.length, 32);
  assert.equal(new Set(patches.map(patch => patch.key)).size, 32);
});

test("same-hue key fields remain independently detectable by saturation and value", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", characters = [{ persona_id: 7, patches: [
    { key: "dark", color: hsvHex(0, .8, .65), art: png }, { key: "bright", color: hsvHex(0, .99, .99), art: png },
  ] }];
  const [dark, bright] = characterPatches({ characters });
  const secondQuad = [[20, 200], [70, 200], [70, 250], [20, 250]];
  const frame = poly(poly(picture(), QUAD, dark.color), secondQuad, bright.color);
  assert.equal(findField(frame, dark).status, "ok");
  assert.equal(findField(frame, bright).status, "ok");
});

test("later sign detection uses the original frame, not earlier inserted artwork", () => {
  const red = { key: "red", color: [255, 0, 0], hue: 0, saturation: 1, value: 1, plain: [235, 120, 30], views: [], maxBottom: null };
  const green = { key: "green", color: [0, 255, 0], hue: 120, saturation: 1, value: 1, plain: [235, 120, 30], views: [], maxBottom: null };
  const frame = poly(poly(picture(), QUAD, red.color), [[20, 350], [150, 352], [148, 410], [22, 408]], green.color);
  const result = applyPatches(frame, [red, green], new Map([["red", solidArt(green.color)], ["green", solidArt([0, 0, 255])]]));
  assert.deepEqual(result, { red: "art", green: "art" });
  assert.ok(at(frame, 120, 230)[1] > 220, "the first sign's green artwork remains intact");
  assert.ok(at(frame, 80, 380)[2] > 220, "the second sign gets its own blue artwork");
});

test("overlapping shaded key windows are assigned to the closest configured colour", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", [bright, dark] = characterPatches({ characters: [{ persona_id: 1, patches: [
    { key: "bright", color: "#FF0000", art: png }, { key: "dark", color: "#CC0000", art: png },
  ] }] });
  const frame = poly(poly(picture(), QUAD, [235, 0, 0]), [[20, 350], [150, 352], [148, 410], [22, 408]], dark.color);
  const result = applyPatches(frame, [bright, dark], new Map([[bright.key, solidArt([0, 255, 0])], [dark.key, solidArt([0, 0, 255])]]));
  assert.deepEqual(result, { [bright.key]: "art", [dark.key]: "art" });
  assert.ok(at(frame, 120, 230)[1] > 220, "the brighter shaded field keeps its green artwork");
  assert.ok(at(frame, 80, 380)[2] > 220, "the darker field gets its blue artwork");
});

test("the darkest supported palette colour is accepted and detectable", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", [field] = characterPatches({ characters: [{ persona_id: 1, patches: [{ key: "dark", color: "#680000", art: png }] }] });
  assert.equal(findField(poly(picture(), QUAD, field.color), field).status, "ok");
});

test("minimum shading on an accepted dark key stays detectable below the general brightness floor", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", [field] = characterPatches({ characters: [{ persona_id: 1, patches: [{ key: "dark", color: "#570000", art: png }] }] });
  const frame = poly(picture(), QUAD, [85, 0, 0]);
  assert.equal(findField(frame, field).status, "ok");
  assert.equal(applyPatches(frame, [field], new Map([[field.key, solidArt([0, 0, 255])]]))[field.key], "art");
});

test("shaded key-colour edges stay in the paint mask", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", raw = { key: "vest", color: "#FF00FF", art: png };
  const [field] = characterPatches({ characters: [{ persona_id: 1, patches: [raw] }] });
  const center = [QUAD.reduce((s, p) => s + p[0], 0) / 4, QUAD.reduce((s, p) => s + p[1], 0) / 4];
  const inner = QUAD.map(([x, y]) => [center[0] + (x - center[0]) * .7, center[1] + (y - center[1]) * .7]);
  const frame = poly(poly(picture(), QUAD, [221, 0, 221]), inner, [255, 0, 255]);
  assert.equal(findField(frame, field).status, "ok");
  assert.equal(applyPatches(frame, [field], new Map([[field.key, art]]))[field.key], "art");
  for (let i = 0; i < frame.data.length; i += 3)
    assert.notDeepEqual([...frame.data.subarray(i, i + 3)], [221, 0, 221], `unpainted shaded key pixel at ${i / 3}`);
});

test("a shaded field without a strict seed is cleaned but never receives artwork", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", raw = { key: "vest", color: "#FF00FF", art: png };
  const [field] = characterPatches({ characters: [{ persona_id: 1, patches: [raw] }] });
  const frame = poly(picture(), QUAD, [221, 0, 221]);
  assert.equal(findField(frame, field).status, "bad");
  assert.equal(applyPatches(frame, [field], new Map([[field.key, art]]))[field.key], "plain");
  for (let i = 0; i < frame.data.length; i += 3)
    assert.notDeepEqual([...frame.data.subarray(i, i + 3)], [221, 0, 221], `unpainted shaded key pixel at ${i / 3}`);
});

test("duplicate local keys cannot collide with explicit suffixed keys", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=", colors = ["#FF0000", "#00FF00", "#0000FF"];
  const patches = colors.map((color, i) => ({ key: i < 2 ? "vest" : "vest_2", color, art: png }));
  const keys = characterPatches({ characters: [{ persona_id: 7, patches }] }).map(patch => patch.key);
  assert.deepEqual(keys, ["p7_vest", "p7_vest_2", "p7_vest_2_2"]);
  assert.equal(new Set(keys).size, keys.length);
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
