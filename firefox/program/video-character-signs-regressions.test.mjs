import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { applyPatches, characterPatches, coverField, findField, inspectPatches, patchPrompt, readArt } from "./video-character-patches.mjs";
import { characterFramePrompt } from "./video-character.mjs";

const W = 320, H = 480, QUAD = [[80, 200], [240, 210], [236, 270], [84, 262]];
const png = "data:image/png;base64,iVBORw0KGgo=";
function picture(bg = [235, 120, 30]) { const data = new Uint8Array(W * H * 3); for (let i = 0; i < W * H; i++) data.set(bg, i * 3); return { data, width: W, height: H }; }
function poly(p, q, color) {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
    if (q.every((a, i) => { const b = q[(i + 1) % q.length]; return (b[0] - a[0]) * (y + .5 - a[1]) - (b[1] - a[1]) * (x + .5 - a[0]) >= 0; })) p.data.set(color, (y * W + x) * 3);
  return p;
}
const at = (p, x, y) => [...p.data.subarray((y * W + x) * 3, (y * W + x) * 3 + 3)];
const sign = (key, color, views = []) => ({ key, color, views, art: png, place: key });

test("all 32 character signs fit and prompts follow the requested view", () => {
  const colors = ["#E8B020", "#2098B0", "#204858", "#E01058", "#00F810", "#A84090", "#40A858", "#9808E0", "#5018C0", "#0000E0", "#606020", "#982838", "#08F0C8", "#98E838", "#58B000", "#0050D8", "#F030E8", "#C87048", "#4868F8", "#D83808", "#60F8F8", "#00A808", "#F85088", "#58F8A0", "#A058E8", "#005810", "#18F070", "#F0F058", "#A88000", "#180088", "#680000", "#E000A8"];
  const context = { characters: Array.from({ length: 8 }, (_, character) => ({ patches: colors.slice(character * 4, character * 4 + 4).map((color, i) => sign(`sign${character}_${i}`, color, character === 0 ? ["front"] : ["back"])) })) };
  assert.equal(characterPatches(context).length, 32);
  assert.equal(characterPatches(context, "front").length, 4);
  assert.equal(characterPatches(context, "back").length, 28);
  assert.match(patchPrompt(characterPatches(context, "front"), "front"), /sign0/);
  assert.doesNotMatch(patchPrompt(characterPatches(context, "front"), "front"), /sign1_0/);
  const prompt = characterFramePrompt({ context, scene: { action: "waves", camera: "straight frontal", view: "front" }, sentence: "hello", topic: "greeting", aspect: "9:16" });
  assert.match(prompt, /sign0_0/);
  assert.doesNotMatch(prompt, /sign1_0/);
});

test("same-hue red fields are matched by RGB instead of colliding by hue", () => {
  const p = poly(poly(picture(), QUAD, [255, 0, 0]), [[40, 350], [170, 352], [168, 410], [42, 408]], [128, 0, 0]);
  assert.equal(findField(p, [255, 0, 0]).status, "ok");
  assert.equal(findField(p, [128, 0, 0]).status, "ok");
});

test("a sign is only inspected and applied in views where it is allowed", () => {
  const front = { key: "front", color: [255, 0, 255], hue: 300, plain: [20, 80, 120], views: ["front"], maxBottom: null };
  const back = { key: "back", color: [0, 255, 255], hue: 180, plain: [20, 80, 120], views: ["back"], maxBottom: null };
  const p = poly(poly(picture(), QUAD, front.color), [[100, 340], [220, 342], [218, 400], [102, 398]], back.color);
  assert.deepEqual(Object.keys(inspectPatches(p, [front, back], "back").fields), ["back"]);
  assert.deepEqual(applyPatches(p, [front, back], new Map(), "back"), { back: "plain" });
  assert.deepEqual(at(p, 120, 220), front.color, "the front-only field is left untouched in a back view");
});

test("transparent PNG artwork is decoded as RGBA and composited over the plain garment colour", async () => {
  const rgba = Buffer.from([255, 0, 0, 255, 0, 0, 255, 0]);
  const bytes = execFileSync("ffmpeg", ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "2x1", "-i", "pipe:0", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-pix_fmt", "rgba", "pipe:1"], { input: rgba });
  const art = await readArt(bytes);
  assert.equal(art.channels, 4);
  assert.deepEqual([...art.data], [...rgba]);
  const p = poly(picture([40, 40, 44]), QUAD, [255, 0, 255]), found = findField(p, [255, 0, 255]);
  coverField(p, found, { color: [255, 0, 255], hue: 300, plain: [20, 120, 40] }, art);
  assert.ok(at(p, 110, 235)[0] > 220, "opaque red artwork is kept");
  const transparent = at(p, 210, 235);
  assert.ok(Math.abs(transparent[0] - 20) < 8 && Math.abs(transparent[1] - 120) < 8 && Math.abs(transparent[2] - 40) < 8, "transparent pixels show the plain fabric colour");
});
