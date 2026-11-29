import test from "node:test";
import assert from "node:assert/strict";
import { coverStyleLayers, fitCoverTitle, normalizeCoverTitle, parseCoverCandidates, pickCoverBandTreatment, pickCoverTextTreatment, sampleCoverBand } from "./video-cover.mjs";

test("cover contrast chooses readable text and adds a plate when a saturated highlight needs it", () => {
  const light = pickCoverTextTreatment(Array.from({ length: 20 }, () => [255, 255, 255]));
  assert.equal(light.treatment, "dark_semitransparent_plate");
  assert.ok(light.contrast_ratio >= 4.5);
  assert.ok(light.highlight_contrast_ratio >= 4.5);
  assert.equal(pickCoverTextTreatment(Array.from({ length: 20 }, () => [12, 14, 18])).text_color, "#FFFFFF");
});

test("busy mid-tone cover uses a verified dark plate and saturated highlight keeps WCAG contrast", () => {
  const busy = [[0, 0, 0], [255, 255, 255], [112, 112, 112], [180, 150, 130]];
  const treatment = pickCoverTextTreatment(busy, "#39FF14");
  assert.equal(treatment.treatment, "dark_semitransparent_plate");
  assert.ok(treatment.contrast_ratio >= 4.5);
  assert.match(treatment.highlight_color, /^#[\da-f]{6}$/iu);
  assert.ok(treatment.highlight_contrast_ratio >= 4.5);
  assert.ok(pickCoverTextTreatment([[255, 255, 255]], "#39FF14").highlight_contrast_ratio >= 4.5);
});

test("band samples a calm image colour and chooses title and accent colours at 4.5:1", () => {
  const flat = sampleCoverBand([[224, 230, 235], [226, 228, 236], [225, 229, 234]]);
  assert.equal(flat.uniform, true);
  assert.equal(flat.color, "#E1E5EB");
  const treatment = pickCoverBandTreatment([[224, 230, 235], [226, 228, 236]], "#39FF14");
  assert.equal(treatment.treatment, "none");
  assert.equal(treatment.plate_color, null);
  assert.equal(treatment.text_color, "#111111");
  assert.ok(treatment.contrast_ratio >= 4.5);
  assert.ok(treatment.highlight_contrast_ratio >= 4.5);
});

test("gray cover bands are adjusted to a rendered color with readable title and highlight", () => {
  const treatment = pickCoverBandTreatment([[120, 120, 120], [121, 121, 121], [119, 119, 119]], "#777777");
  assert.equal(treatment.sampled_color, "#787878");
  assert.notEqual(treatment.color, treatment.sampled_color);
  assert.equal(treatment.treatment, "contrast_adjusted_band");
  assert.ok(treatment.contrast_ratio >= 4.5);
  assert.ok(treatment.highlight_contrast_ratio >= 4.5);
});

test("band never draws a plate while the explicit legacy plate style can", () => {
  assert.deepEqual(coverStyleLayers("band", "dark_plate_failsafe"), { band: true, plate: false });
  assert.deepEqual(coverStyleLayers("plate", "dark_semitransparent_plate"), { band: false, plate: true });
  assert.deepEqual(coverStyleLayers("plate", "none"), { band: false, plate: false });
});

test("cover title stays within five words and thirty-two characters and fits two or three lines", () => {
  assert.equal(normalizeCoverTitle("Это очень длинный заголовок для обложки, который точно должен обрезаться безопасно").split(/\s+/u).length <= 5, true);
  assert.ok(Array.from(normalizeCoverTitle("Это очень длинный заголовок для обложки, который точно должен обрезаться безопасно")).length <= 32);
  assert.ok(fitCoverTitle("Маяк изменит порт").font_size >= 72);
  const layout = fitCoverTitle("Короткий заголовок на русском языке", { maxWidth: 900 });
  assert.ok(layout.lines.length >= 2 && layout.lines.length <= 3);
  assert.ok(layout.font_size >= 72 && layout.font_size <= 132);
});

test("three cover candidates are ranked, normalized, and malformed sets fall back", () => {
  const parsed = parseCoverCandidates({ candidates: [
    { rank: 3, title: "Третий вариант", image_prompt: "third", reason: "last" },
    { rank: 1, title: "Первый вариант", image_prompt: "first", reason: "best" },
    { rank: 2, title: "Второй вариант", image_prompt: "second", reason: "middle" },
  ] });
  assert.deepEqual(parsed.map(candidate => candidate.title), ["Первый вариант", "Второй вариант", "Третий вариант"]);
  assert.equal(parseCoverCandidates({ candidates: [{ title: "one", image_prompt: "bad" }] }).length, 0);
});

test("a reported contrast ratio is cut, never rounded up to the passing 4.5", () => {

  for (let grey = 0; grey <= 255; grey++) {
    for (const treatment of [pickCoverBandTreatment([[grey, grey, grey]]), pickCoverTextTreatment([[grey, grey, grey]])]) {
      assert.ok(Number.isFinite(treatment.contrast_ratio) && treatment.contrast_ratio >= 4.5, `grey ${grey}`);
      assert.ok(treatment.highlight_contrast_ratio >= 4.5, `highlight on grey ${grey}`);
    }
  }
});

test("the previously failing saturated cover band is adjusted before contrast is reported", () => {
  const treatment = pickCoverBandTreatment([[5, 200, 128]]);
  assert.equal(treatment.sampled_color, "#05C880");
  assert.notEqual(treatment.color, treatment.sampled_color);
  assert.ok(treatment.contrast_ratio >= 4.5);
  assert.ok(treatment.highlight_contrast_ratio >= 4.5);
});
