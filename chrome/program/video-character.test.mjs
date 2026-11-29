import test from "node:test";
import assert from "node:assert/strict";
import { characterCameras, CHARACTER_PLANS, characterDirectorInstruction, assertCharacterComplete, CHARACTER_CAMERAS, characterEstimate, characterFraming, characterFrameKey, characterFrameKeys, characterFramePrompt, parseCharacterScenes, prepareCharacterFrames } from "./video-character.mjs";

const scenes = [{ text: "Первое." }, { text: "Второе." }, { text: "Третье." }];
const plan = JSON.stringify({ scenes: [
  { action: "repairs a television with a small wrench", setting: "workshop", camera: CHARACTER_CAMERAS[0] },
  { action: "waters a glowing cable plant", setting: "roof garden", camera: CHARACTER_CAMERAS[0] },
  { action: "rides a paper plane", setting: "evening sky", camera: "unknown" }] });

function fixture({ checks = {}, cached = {}, fail = {}, load = {} } = {}) {
  const log = [], created = [];
  return { log, created, run: (extra = {}) => prepareCharacterFrames({ scenes, stepPath: "1", scriptContext: "Сценарий", personaIds: [7], aspect: "9:16", cap: 12, dailyLimit: 60,
    interpreter: { log: (m) => log.push(m) }, api: { ai: async () => ({ text: plan }) },
    request: async (payload) => {
      if (payload.action === "character_context") return { characters: [{ persona_id: 7, name: "Robot", appearance: "violet bubble head" }] };
      if (payload.action === "character_lookup") return { frames: Object.fromEntries(payload.character_keys.map((k, i) => [k, cached[i]]).filter(([, v]) => v)), seconds_per_image: 60, used_today: 0, daily_limit: 60, ...load };
      created.push(payload);
      if (fail[payload.scene_index]) throw new Error("generator is down");
      return payload;
    },
    wait: async (payload) => ({ status: "done", url: `u${payload.scene_index}-${payload.character_attempt}`, prompt: payload.prompt, check: (checks[payload.scene_index] || [])[payload.character_attempt] }), ...extra }) };
}

test("every sentence gets its own frame, neighbouring cameras and camera moves differ, the look comes first", async () => {
  const f = fixture({ checks: { 0: [{ ok: true }], 1: [{ ok: true }], 2: [{ ok: true }] } });
  const frames = await f.run();
  assert.equal(frames.size, 3);
  const motions = scenes.map((s) => frames.get(s).motion);
  assert.notEqual(motions[0], motions[1]); assert.notEqual(motions[1], motions[2]);
  assert.match(f.created[0].prompt, /^CHARACTERS \(consistent identity; do not redesign\):\nRobot: violet bubble head/);
  assert.match(f.created[1].prompt, /Must look different from the previous frame \(repairs a television/);
  assert.match(f.created[0].prompt, /No text, letters, numbers/);
  assert.match(f.log[0], /нужно 3, из кэша 0/);
});

test("a rejected frame is remade with the named defects, at most twice, then the sentence takes stock", async () => {
  const bad = { ok: false, issues: ["third arm"] };
  const f = fixture({ checks: { 0: [bad, { ok: true }], 1: [bad, bad, bad], 2: [{ ok: true }] } });
  const frames = await f.run();
  assert.deepEqual([frames.has(scenes[0]), frames.has(scenes[1]), frames.has(scenes[2])], [true, false, true]);
  assert.equal(frames.get(scenes[0]).attempts, 2);
  assert.match(f.created[1].prompt, /previous attempt was rejected, fix this: third arm/);
  assert.equal(f.created.filter((x) => x.scene_index === 1).length, 3);
});

test("cached frames are not generated again and need no director", async () => {
  const done = (i) => ({ status: "done", url: `c${i}`, prompt: "p", check: { ok: true } });
  const f = fixture({ cached: { 0: done(0), 1: done(1), 2: done(2) } });
  const frames = await f.run({ api: { ai: async () => { throw new Error("must not be asked"); } } });
  assert.equal(frames.size, 3); assert.equal(f.created.length, 0); assert.equal(frames.get(scenes[1]).cached, true);
});

test("cached and fresh character frames need a successful verification", async () => {
  const f = fixture({ cached: { 0: { status: "done", url: "unchecked", prompt: "p" } },
    checks: { 0: [null, { ok: true }], 1: [{ ok: true }], 2: [{ ok: true }] } });
  const frames = await f.run();
  assert.equal(frames.get(scenes[0]).image.url, "u0-1", "an unverified cached frame is regenerated");
  assert.equal(f.created.filter(row => row.scene_index === 0).length, 2, "a fresh frame without a check is retried");
  assert.ok(f.log.some(message => message.includes("character verification missing")));
});

test("limits: regenerations never take the first attempt of a later sentence; the daily limit leaves the rest to stock", async () => {
  const bad = { ok: false, issues: ["x"] };
  const f = fixture({ checks: { 0: [bad, bad, bad], 1: [{ ok: true }], 2: [{ ok: true }] } });
  const frames = await f.run({ cap: 3 });
  assert.equal(f.created.length, 3); assert.equal(frames.size, 2);
  const g = fixture({ load: { used_today: 59 }, checks: { 0: [{ ok: true }] } });
  assert.equal((await g.run()).size, 1); assert.equal(g.created.length, 1);
  const full = fixture({ load: { used_today: 60 } });
  assert.equal((await full.run()).size, 0); assert.equal(full.created.length, 0);
});

test("a dead generator stops after two failures; an unavailable character or director means stock, not a broken video", async () => {
  const f = fixture({ fail: { 0: true, 1: true, 2: true } });
  assert.equal((await f.run()).size, 0); assert.equal(f.created.length, 2);
  assert.equal((await fixture().run({ request: async () => { throw new Error("no persona"); } })).size, 0);
  assert.equal((await fixture().run({ api: { ai: async () => ({ text: "нет" }) } })).size, 0);
  assert.equal((await fixture().run({ personaIds: [] })).size, 0);
  await assert.rejects(fixture().run({ interpreter: { log() {}, checkStop() { throw new Error("stopped"); } } }), /stopped/);
});

test("plan, key, prompt and estimate", () => {
  const parsed = parseCharacterScenes("```json\n" + plan + "\n```", scenes);
  assert.notEqual(parsed[0].camera, parsed[1].camera); assert.ok(CHARACTER_CAMERAS.includes(parsed[2].camera));
  assert.throws(() => parseCharacterScenes('{"scenes":[]}', scenes));
  const key = { sentence: "a", script: "s", index: 0, aspect: "9:16", style: {}, personaIds: [1] };
  assert.equal(characterFrameKey(key), characterFrameKey({ ...key })); assert.notEqual(characterFrameKey(key), characterFrameKey({ ...key, personaIds: [2] }));
  assert.ok(!/previous attempt/.test(characterFramePrompt({ context: {}, scene: parsed[0], sentence: "x", topic: "t", aspect: "9:16" })));
  assert.deepEqual(characterEstimate({ count: 8, cached: 2, secondsPerImage: 60, dailyLimit: 5, cap: 12 }), { needed: 6, allowed: 5, cached: 2, max_images: 5, minutes: 5, to_stock: 1 });
});

test("plans: neighbours never share a view; a third three-quarter frame is redone and the last one is kept instead of stock", async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({ text: `Фраза ${i}.` }));
  const same = JSON.stringify({ scenes: many.map((_, i) => ({ action: `unique${"abcdefgh"[i].repeat(5)} thing`, setting: "x", camera: CHARACTER_CAMERAS[0] })) });
  const parsed = parseCharacterScenes(same, many);
  for (let i = 1; i < parsed.length; i++) assert.notEqual(parsed[i].view, parsed[i - 1].view);
  const prompts = [];
  const frames = await prepareCharacterFrames({ scenes: many.slice(0, 3), stepPath: "1", scriptContext: "s", personaIds: [1], aspect: "9:16", cap: 12, dailyLimit: 60, interpreter: { log() {} },
    api: { ai: async () => ({ text: same }) },
    request: async (p) => p.action === "character_context" ? { characters: [{ name: "R", appearance: "a" }] } : p.action === "character_lookup" ? { frames: {}, used_today: 0, daily_limit: 60 } : (prompts.push(p), p),
    wait: async (p) => ({ status: "done", url: `${p.scene_index}-${p.character_attempt}`, check: { ok: true, view: "three_quarter" } }) });
  assert.equal(frames.size, 3);
  assert.deepEqual(prompts.map(p => p.scene_index), [0, 1, 2, 2, 2]);
  assert.match(prompts[3].prompt, /must be a back view/);
  assert.equal(prompts[2].character_view, "back");
});

test("framing keeps the head inside the cropped frame and tells where it is", () => {
  const f = characterFraming([0.05, 0.1, 0.55, 0.5], 2 / 3, 9 / 16);
  assert.equal(f.focus_x, 0); assert.ok(f.head_box[0] > 0.05 && f.head_box[2] < 0.66); assert.deepEqual([f.head_box[1], f.head_box[3]], [0.1, 0.5]);
  assert.equal(characterFraming([0.4, 0.1, 0.95, 0.5], 2 / 3, 9 / 16).focus_x, 1);
  assert.equal(characterFraming(null, 2 / 3, 9 / 16), null); assert.equal(characterFraming([0.5, 0.5, 0.4, 0.6], 2 / 3, 9 / 16), null);
});

test("the logo leaves the corner where the head is; the watermark stays under the captions of a character frame", async () => {
  const { sceneLogoCorner, characterMarkBand } = await import("./video-render-node.mjs");
  const rect = { x0: 0, x1: 0.36, y0: 0.045, y1: 0.12 };
  assert.equal(sceneLogoCorner({ head_box: [0.1, 0.1, 0.55, 0.4] }, "top_left", rect), "top_right");
  assert.equal(sceneLogoCorner({ head_box: [0.1, 0.3, 0.55, 0.5] }, "top_left", rect), "top_left");
  assert.equal(sceneLogoCorner({ head_box: [0.05, 0.02, 0.95, 0.5] }, "top_left", rect), "top_left");
  assert.equal(sceneLogoCorner({}, "top_left", rect), "top_left");
  assert.deepEqual(characterMarkBand({ character_frame: true }, { bottom: 1497 }, 1920), { top: 1497, bottom: 1862 });
  assert.equal(characterMarkBand({}, { bottom: 1497 }, 1920), null);
});

test("a head under the captions is redone; the highest head wins when the attempts run out", async () => {
  const bottoms = { "0-0": 0.64, "0-1": 0.45, "1-0": 0.64, "1-1": 0.58, "1-2": 0.6 };
  const f = fixture();
  const frames = await f.run({ scenes: scenes.slice(0, 2), wait: async (p) => ({ status: "done", url: `${p.scene_index}-${p.character_attempt}`, check: { ok: true, view: "front", head_box: [0.2, 0.2, 0.7, bottoms[`${p.scene_index}-${p.character_attempt}`]] } }) });
  assert.equal(frames.get(scenes[0]).image.url, "0-1"); assert.equal(frames.get(scenes[1]).image.url, "1-1");
  assert.match(f.created[1].prompt, /head is too low/);
});

test("with fallback stop a video that misses a character frame is not built", async () => {
  const f = fixture({ checks: { 0: [{ ok: true }], 1: [{ ok: false }, { ok: false }, { ok: false }], 2: [{ ok: true }] } });
  const frames = await f.run();
  assert.throws(() => assertCharacterComplete(scenes, frames), /сцен: 2;/);
  assert.doesNotThrow(() => assertCharacterComplete([scenes[0], scenes[2]], frames));
});

test("an antenna under the logo is redone; the cover goes down until the head is under the title band", async () => {
  const f = fixture();
  const frames = await f.run({ scenes: scenes.slice(0, 1), wait: async (p) => ({ status: "done", url: `${p.character_attempt}`, check: { ok: true, view: "closeup", head_box: [0.07, [0.03, 0.14][p.character_attempt], 0.8, 0.5] } }) });
  assert.equal(frames.get(scenes[0]).image.url, "1"); assert.match(f.created[1].prompt, /antenna is too high/);
  const { coverSubjectShift } = await import("./video-render-node.mjs");
  assert.equal(coverSubjectShift([0.1, 0.22, 0.6, 0.55], "band"), 0.17); assert.equal(coverSubjectShift([0.1, 0.5, 0.6, 0.8], "band"), 0);
  assert.equal(coverSubjectShift(null, "band"), 0); assert.equal(coverSubjectShift([0.1, 0.2, 0.6, 0.5], "plate"), 0);
});

test("a character scene is lowered under the logo and its camera is anchored at the top", async () => {
  const { characterPlacement } = await import("./video-render-node.mjs");
  assert.equal(characterPlacement({ head_box: [0.05, 0.094, 0.75, 0.482] }).drop, 0.031);
  assert.equal(characterPlacement({ head_box: [0.05, 0.16, 0.75, 0.5] }).drop, 0);
  assert.equal(characterPlacement({ head_box: [0.05, 0.02, 0.75, 0.4] }).drop, 0.008, "only background is mirrored");
  assert.equal(characterPlacement({ head_box: [0.05, 0.09, 0.75, 0.55] }).drop, 0.01, "the chin stays above the captions");
  assert.equal(characterPlacement({}).drop, 0);
});

test("the frame key follows the sentence, not the script around it", () => {
  const options = { aspect: "9:16", style: {}, personaIds: [1] };
  const before = characterFrameKeys([{ text: "Первое." }, { text: "Второе." }], options), after = characterFrameKeys([{ text: "Новое начало." }, { text: "Третье." }, { text: "Второе." }], options);
  assert.equal(after[2], before[1], "a sentence keeps its frame after it moves to another position");
  assert.equal(new Set(after).size, 3, "equal sentences of one video get their own frames");
});

test("captions of the whole video start under the lowest visible face", async () => {
  const { characterCaptionBand } = await import("./video-render-node.mjs");
  const { subtitleZone } = await import("./video-style.mjs");
  const face = (bottom, head_view = "overhead") => ({ character_frame: true, head_box: [0.1, 0.2, 0.7, bottom], head_view });
  const band = characterCaptionBand([face(0.4, "front"), face(0.5)], null);
  assert.ok(Math.abs(band.highest - 0.504) < 1e-9);
  const zone = subtitleZone(["Короткая фраза."], { subtitle: { mode: "box" } }, 1080, 1920, 1.5, band);
  assert.ok(zone.top >= Math.floor(0.504 * 1920)); assert.ok(zone.bottom - zone.top > 400);
  assert.equal(characterCaptionBand([face(0.58, "back"), face(0.4)], null), null);
  assert.equal(characterCaptionBand([{ head_box: [0, 0, 1, 0.9] }], null), null);
  assert.ok(characterCaptionBand([face(0.5)], { highest: 0.58, lowest: 0.62, bottom: 0.82 }).highest === 0.58);
});

test("a character whose owner forbids views is never planned from them", async () => {
  const context = { characters: [{ scene_views: ["front", "three_quarter", "side"] }] }, cameras = characterCameras(context);
  assert.ok(cameras.length >= 3 && cameras.every(c => ["front", "three_quarter", "side"].includes(CHARACTER_PLANS[c])));
  assert.equal(characterCameras({ characters: [{}] }).length, CHARACTER_CAMERAS.length);
  assert.equal(characterCameras({ characters: [{ scene_views: ["back"] }] }).length, CHARACTER_CAMERAS.length, "one view alone is not enough to plan");
  assert.doesNotMatch(characterDirectorInstruction(5, cameras), /со спины/);
  const back = CHARACTER_CAMERAS.find(c => CHARACTER_PLANS[c] === "back");
  const raw = JSON.stringify({ scenes: Array.from({ length: 8 }, (_, i) => ({ action: `does thing number ${i}`, camera: back })) });
  const planned = parseCharacterScenes(raw, Array(8).fill("x"), cameras);
  assert.ok(planned.every(x => x.view !== "back" && x.view !== "overhead"));
  for (let i = 1; i < planned.length; i++) assert.notEqual(planned[i].camera, planned[i - 1].camera);
  const sent = [], list = Array.from({ length: 4 }, (_, i) => ({ text: `S${i}.` }));
  await prepareCharacterFrames({ scenes: list, stepPath: "1", scriptContext: "s", personaIds: [1], aspect: "9:16", cap: 20, dailyLimit: 60, interpreter: { log() {} },
    api: { ai: async () => ({ text: raw }) }, request: async p => p.action === "character_context" ? { characters: [{ name: "R", appearance: "a", ...context.characters[0] }] } : p.action === "character_lookup" ? { frames: {}, used_today: 0, daily_limit: 60 } : (sent.push(p), p),
    wait: async p => ({ status: "done", url: `${p.scene_index}`, check: { ok: true, view: "three_quarter" } }) });
  assert.ok(sent.length >= 4 && sent.every(p => ["front", "three_quarter", "side"].includes(p.character_view)));
});

test("a frame that shows a forbidden back is redone", async () => {
  const sent = [], scene = [{ text: "One." }];
  const frames = await prepareCharacterFrames({ scenes: scene, stepPath: "1", scriptContext: "s", personaIds: [1], aspect: "9:16", cap: 9, dailyLimit: 60, interpreter: { log() {} },
    api: { ai: async () => ({ text: JSON.stringify({ scenes: [{ action: "speaks" }] }) }) },
    request: async p => p.action === "character_context" ? { characters: [{ name: "R", appearance: "a", scene_views: ["front", "side", "three_quarter"] }] } : p.action === "character_lookup" ? { frames: {}, used_today: 0, daily_limit: 60 } : (sent.push(p), p),
    wait: async p => ({ status: "done", url: `u${p.character_attempt}`, check: { ok: true, view: p.character_attempt ? "front" : "back" } }) });
  assert.equal(frames.get(scene[0]).image.url, "u1"); assert.match(sent[1].prompt, /face must be visible/);
});
