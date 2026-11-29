/**
 * «Знаки на одежде и предметах персонажа»: the image model draws an empty field of one key colour, the real artwork is laid into it by perspective.
 * A model never draws letters or logos. A field that is not a clean quadrilateral is painted over with the plain colour of the thing.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

export const PATCH_MAX = 32, PATCH_ART_BYTES = 400 * 1024;
const MIN_AREA = 0.0006, MIN_WIDTH = 24, MIN_FILL = 0.88, MAX_PIXELS = 6_000_000, LOW_TOLERANCE = 0.04;
const KEY_HUE_TOLERANCE = 17, KEY_SV_TOLERANCE = 0.09, KEY_PAINT_VALUE_TOLERANCE = 0.16;
const KEY_MIN_SATURATION = 0.60, KEY_MIN_VALUE = 0.34;

const hexColor = (value) => { const m = /^#([0-9a-f]{6})$/i.exec(String(value || "").trim()); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null; };

export function hsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, max ? d / max : 0, max / 255];
}

/** The fields of every character of the video; unsupported key colours stop with a visible configuration error. */
const visibleIn = (patch, view) => !view || !patch.views.length || patch.views.includes(view);

export function characterPatches(context, view = "") {
  const out = [], keys = new Set(), characters = Array.isArray(context?.characters) ? context.characters : [];
  for (const [characterIndex, character] of characters.entries()) for (const raw of Array.isArray(character?.patches) ? character.patches : []) {
    const color = hexColor(raw?.color), art = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(raw?.art || ""));
    if (!color || !art || art[1].length > PATCH_ART_BYTES * 1.4) continue;
    const [hue, saturation, value] = hsv(...color);
    if (saturation < KEY_MIN_SATURATION || value < KEY_MIN_VALUE) throw new Error("Choose a bright, vivid key colour for every character sign.");
    const owner = Number(character?.persona_id) > 0 ? Number(character.persona_id) : characterIndex + 1;
    const localKey = String(raw.key || `field${out.length + 1}`).replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || `field${out.length + 1}`;
    const patch = { key: `p${owner}_${localKey}`, color, hue, saturation, value, art: Buffer.from(art[1], "base64"),
      plain: hexColor(raw.plain) || [40, 40, 44], place: String(raw.place || "").replace(/\s+/g, " ").trim().slice(0, 300),
      views: (Array.isArray(raw.views) ? raw.views : []).map(String), maxBottom: Number(raw.max_bottom) > 0 ? Math.min(1, Number(raw.max_bottom)) : null };
    if (!visibleIn(patch, view)) continue;
    const candidate = { hue, saturation, value };
    if (out.some(existing => indistinguishableKeyColor(candidate, existing))) throw new Error("Choose a distinct key colour for every character sign.");
    let key = patch.key, occurrence = 2;
    while (keys.has(key)) key = `${patch.key}_${occurrence++}`;
    keys.add(key);
    out.push({ ...patch, key });
    if (out.length > PATCH_MAX) throw new Error(`A video can contain at most ${PATCH_MAX} character signs.`);
  }
  return out;
}

export function patchPrompt(patches, view = "") {
  patches = patches.filter(patch => visibleIn(patch, view));
  if (!patches.length) return "";
  return "EMPTY SIGN FIELDS (decisive, real artwork is added later): " + patches.map(p => `${p.place || p.key}: one flat blank four-cornered field of perfectly uniform pure ${"#" + p.color.map(x => x.toString(16).padStart(2, "0")).join("").toUpperCase()}, crisp straight edges, all four corners visible, nothing overlaps it, nothing is drawn on it`).join("; ")
    + ". These exact colours appear nowhere else in the picture.";
}

const hueDistance = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
const indistinguishableKeyColor = (a, b) => hueDistance(a.hue, b.hue) <= KEY_HUE_TOLERANCE
  && Math.abs(a.saturation - b.saturation) <= KEY_SV_TOLERANCE && Math.abs(a.value - b.value) <= KEY_PAINT_VALUE_TOLERANCE;
const keyColorMatches = (hue, saturation, value, target) => hueDistance(hue, Number(target?.hue)) <= KEY_HUE_TOLERANCE
  && Math.abs(saturation - Number(target?.saturation)) <= KEY_SV_TOLERANCE
  && Math.abs(value - Number(target?.value)) <= KEY_PAINT_VALUE_TOLERANCE;
const keyColorScore = (hue, saturation, value, target) => (hueDistance(hue, Number(target.hue)) / KEY_HUE_TOLERANCE) ** 2
  + ((saturation - Number(target.saturation)) / KEY_SV_TOLERANCE) ** 2
  + ((value - Number(target.value)) / KEY_SV_TOLERANCE) ** 2;

/** @returns {{status:"absent"|"ok"|"bad", reason?:string, quad?:number[][], fill?:number, mask:Uint8Array, box?:number[]}} */
export function findField({ data, width, height }, keyColor, keyColors = []) {
  const targetColor = Array.isArray(keyColor) ? keyColor : null;
  const hue = typeof keyColor === "number" ? keyColor : Number(keyColor?.hue);
  const rawSaturation = targetColor || typeof keyColor === "number" ? NaN : Number(keyColor?.saturation);
  const rawValue = targetColor || typeof keyColor === "number" ? NaN : Number(keyColor?.value);
  const saturation = Number.isFinite(rawSaturation) ? rawSaturation : null;
  const value = Number.isFinite(rawValue) ? rawValue : null;
  const size = width * height, mask = new Uint8Array(size), seedMask = new Uint8Array(size);
  for (let i = 0, p = 0; i < size; i++, p += 3) {
    const r = data[p], g = data[p + 1], b = data[p + 2], max = Math.max(r, g, b), min = Math.min(r, g, b);
    if ((targetColor || typeof keyColor === "number") && (max < 85 || max - min < max * 0.55)) continue;
    if (!max) continue;
    if (targetColor) {
      if (Math.hypot(r - targetColor[0], g - targetColor[1], b - targetColor[2]) <= 52) mask[i] = seedMask[i] = 1;
      continue;
    }
    const [pixelHue, pixelSaturation, pixelValue] = hsv(r, g, b);
    if (hueDistance(pixelHue, hue) > KEY_HUE_TOLERANCE
      || (saturation !== null && Math.abs(pixelSaturation - saturation) > KEY_SV_TOLERANCE)) continue;
    if (value !== null && Math.abs(pixelValue - value) > KEY_PAINT_VALUE_TOLERANCE) continue;
    if (value !== null && keyColors.length) {
      // Seed and paint windows can overlap; each pixel belongs to the nearest configured key.
      const ownIndex = keyColors.indexOf(keyColor), ownScore = keyColorScore(pixelHue, pixelSaturation, pixelValue, keyColor);
      let claimed = false;
      for (let candidateIndex = 0; candidateIndex < keyColors.length; candidateIndex++) {
        const candidate = keyColors[candidateIndex];
        if (candidate === keyColor || !keyColorMatches(pixelHue, pixelSaturation, pixelValue, candidate)) continue;
        const score = keyColorScore(pixelHue, pixelSaturation, pixelValue, candidate);
        if (score < ownScore || (score === ownScore && candidateIndex < ownIndex)) { claimed = true; break; }
      }
      if (claimed) continue;
    }
    if (value === null || Math.abs(pixelValue - value) <= KEY_SV_TOLERANCE) seedMask[i] = 1;
    mask[i] = 1;
  }
  // components
  const label = new Int32Array(size), stack = new Int32Array(size), parts = []; let last = 0;
  for (let start = 0; start < size; start++) {
    if (!mask[start] || label[start]) continue;
    const id = ++last; let top = 0, area = 0, strong = 0, seeds = 0, x0 = width, x1 = 0, y0 = height, y1 = 0; stack[top++] = start; label[start] = id;
    while (top) {
      const at = stack[--top], x = at % width, y = (at - x) / width, r = data[at * 3], g = data[at * 3 + 1], b = data[at * 3 + 2], max = Math.max(r, g, b), spread = max - Math.min(r, g, b);
      area++; if (seedMask[at]) seeds++;
      if (targetColor ? max >= 85 && spread >= max * 0.55 : seedMask[at] || (max >= KEY_MIN_VALUE * 255 && spread >= max * KEY_MIN_SATURATION)) strong++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[at - 1] && !label[at - 1]) { label[at - 1] = id; stack[top++] = at - 1; }
      if (x < width - 1 && mask[at + 1] && !label[at + 1]) { label[at + 1] = id; stack[top++] = at + 1; }
      if (y > 0 && mask[at - width] && !label[at - width]) { label[at - width] = id; stack[top++] = at - width; }
      if (y < height - 1 && mask[at + width] && !label[at + width]) { label[at + width] = id; stack[top++] = at + width; }
    }
    if (strong >= area * 0.5) parts.push({ id, area, seeds, x0, x1, y0, y1 });   // a dull container or a pink sky is not a key colour
  }
  parts.sort((a, b) => b.area - a.area);
  const main = parts[0];
  if (!main || main.area < size * MIN_AREA) return { status: "absent", mask: new Uint8Array(size), total: 0 };
  const strays = parts.slice(1).filter(p => p.area >= Math.max(size * 0.0002, main.area * 0.03));
  const keep = new Set([main.id, ...strays.map(p => p.id)]);
  for (let i = 0; i < size; i++) if (!keep.has(label[i])) mask[i] = 0;
  const points = [];
  for (let y = main.y0; y <= main.y1; y++) {
    let left = -1, right = -1;
    for (let x = main.x0; x <= main.x1; x++) if (label[y * width + x] === main.id) { if (left < 0) left = x; right = x; }
    if (left >= 0) points.push([left, y], [right + 1, y], [left, y + 1], [right + 1, y + 1]);
  }
  const hull = convexHull(points), quad = largestQuad(hull);
  const base = { mask, box: [main.x0, main.y0, main.x1 + 1, main.y1 + 1] };
  if (!quad) return { status: "bad", reason: "the field is not four-cornered", ...base };
  const fill = main.area / polygonArea(quad), hullFill = main.area / polygonArea(hull);
  const w = (dist(quad[0], quad[1]) + dist(quad[3], quad[2])) / 2, h = (dist(quad[0], quad[3]) + dist(quad[1], quad[2])) / 2;
  const result = { ...base, quad, fill: Number(fill.toFixed(3)), width: w, height: h };
  if (strays.length) return { ...result, status: "bad", reason: "the key colour appears in more than one place" };
  if (!main.seeds) return { ...result, status: "bad", reason: "the field does not match its configured key colour closely enough for artwork" };
  if (hullFill < MIN_FILL || fill < MIN_FILL || fill > 1.15) return { ...result, status: "bad", reason: "the field is partly covered or not a clean rectangle" };
  if (w < MIN_WIDTH || h < MIN_WIDTH / 3) return { ...result, status: "bad", reason: "the field is too small" };
  if (w / h > 6 || w / h < 0.35 || Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2])) > 1.6 * Math.min(dist(quad[0], quad[1]), dist(quad[3], quad[2]))) return { ...result, status: "bad", reason: "the field is too distorted" };
  return { ...result, status: "ok" };
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
function polygonArea(p) { let s = 0; for (let i = 0; i < p.length; i++) { const [x, y] = p[i], [u, v] = p[(i + 1) % p.length]; s += x * v - u * y; } return Math.abs(s) / 2 || 1; }
function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]), half = (list) => { const out = []; for (const q of list) { while (out.length > 1 && cross(out.at(-2), out.at(-1), q) <= 0) out.pop(); out.push(q); } out.pop(); return out; };
  return half(p).concat(half(p.reverse()));
}
/** The four hull corners of the greatest area, starting at the top left, clockwise. */
function largestQuad(hull) {
  let p = hull.slice();
  while (p.length > 26) { // drop the vertex that changes the outline least
    let best = 0, loss = Infinity;
    for (let i = 0; i < p.length; i++) { const a = Math.abs(cross(p[(i + p.length - 1) % p.length], p[i], p[(i + 1) % p.length])); if (a < loss) { loss = a; best = i; } }
    p.splice(best, 1);
  }
  let quad = null, most = 0; const n = p.length;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
    const area = polygonArea([p[a], p[b], p[c], p[d]]); if (area > most) { most = area; quad = [p[a], p[b], p[c], p[d]]; }
  }
  if (!quad) return null;
  const cx = quad.reduce((s, q) => s + q[0], 0) / 4, cy = quad.reduce((s, q) => s + q[1], 0) / 4;
  quad.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // the upper edge is the edge whose middle is highest
  let first = 0, top = Infinity;
  for (let i = 0; i < 4; i++) { const mid = (quad[i][1] + quad[(i + 1) % 4][1]) / 2; if (mid < top) { top = mid; first = i; } }
  return [0, 1, 2, 3].map(i => quad[(first + i) % 4]);
}

/** Picture point → unit square of the field. */
export function inverseHomography(q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q, dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  const det = dx1 * dy2 - dx2 * dy1 || 1e-9, g = (dx3 * dy2 - dx2 * dy3) / det, h = (dx1 * dy3 - dx3 * dy1) / det;
  const m = [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h, 1];
  const inv = [m[4] * m[8] - m[5] * m[7], m[2] * m[7] - m[1] * m[8], m[1] * m[5] - m[2] * m[4], m[5] * m[6] - m[3] * m[8], m[0] * m[8] - m[2] * m[6], m[2] * m[3] - m[0] * m[5], m[3] * m[7] - m[4] * m[6], m[1] * m[6] - m[0] * m[7], m[0] * m[4] - m[1] * m[3]];
  return (x, y) => { const w = inv[6] * x + inv[7] * y + inv[8]; return [(inv[0] * x + inv[1] * y + inv[2]) / w, (inv[3] * x + inv[4] * y + inv[5]) / w]; };
}

function shrink(art, factor) {
  if (factor <= 1) return art;
  const channels = art.channels || 3, width = Math.max(1, Math.floor(art.width / factor)), height = Math.max(1, Math.floor(art.height / factor)), data = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const x0 = Math.floor(x * art.width / width), x1 = Math.max(x0 + 1, Math.floor((x + 1) * art.width / width)), y0 = Math.floor(y * art.height / height), y1 = Math.max(y0 + 1, Math.floor((y + 1) * art.height / height));
    let alpha = 0, premultiplied = [0, 0, 0]; const count = (x1 - x0) * (y1 - y0);
    for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) {
      const p = (j * art.width + i) * channels, a = channels === 4 ? art.data[p + 3] / 255 : 1; alpha += a;
      for (let c = 0; c < 3; c++) premultiplied[c] += art.data[p + c] * a;
    }
    const out = (y * width + x) * channels, meanAlpha = alpha / count;
    for (let c = 0; c < 3; c++) data[out + c] = alpha ? Math.round(premultiplied[c] / alpha) : 0;
    if (channels === 4) data[out + 3] = Math.round(meanAlpha * 255);
  }
  return { data, width, height, channels };
}

/** Puts the artwork (status ok) or the plain colour (anything else) over the key-coloured pixels. Changes picture.data. */
export function coverField(picture, found, patch, art = null) {
  const { data, width, height } = picture, { mask } = found, use = found.status === "ok" && art ? art : null;
  const box = [width, height, 0, 0];
  for (let i = 0; i < mask.length; i++) if (mask[i]) { const x = i % width, y = (i - x) / width; if (x < box[0]) box[0] = x; if (x > box[2]) box[2] = x; if (y < box[1]) box[1] = y; if (y > box[3]) box[3] = y; }
  if (box[2] < box[0]) return picture;
  const rim = 4, x0 = Math.max(0, box[0] - rim), x1 = Math.min(width - 1, box[2] + rim), y0 = Math.max(0, box[1] - rim), y1 = Math.min(height - 1, box[3] + rim);
  // the light of the place: brightness of the field against its own usual brightness, on a coarse grid
  const cell = 12, gw = Math.ceil(width / cell), sums = new Map(), all = [];
  for (let y = box[1]; y <= box[3]; y++) for (let x = box[0]; x <= box[2]; x++) { const i = y * width + x; if (!mask[i]) continue; const v = Math.max(data[i * 3], data[i * 3 + 1], data[i * 3 + 2]), k = Math.floor(y / cell) * gw + Math.floor(x / cell), s = sums.get(k) || [0, 0]; s[0] += v; s[1]++; sums.set(k, s); all.push(v); }
  all.sort((a, b) => a - b); const usual = all[Math.floor(all.length * 0.6)] || 255;
  const gridShade = (cx, cy) => { let s = 0, n = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const v = sums.get((cy + j) * gw + cx + i); if (v) { s += v[0]; n += v[1]; } } return n ? Math.max(0.62, Math.min(1.04, s / n / usual)) : 1; };
  const shadeAt = (x, y) => { const fx = x / cell - 0.5, fy = y / cell - 0.5, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy; return (gridShade(ix, iy) * (1 - tx) + gridShade(ix + 1, iy) * tx) * (1 - ty) + (gridShade(ix, iy + 1) * (1 - tx) + gridShade(ix + 1, iy + 1) * tx) * ty; };
  let sample = null;
  if (use) {
    const grown = growQuad(found.quad, 1.5), unit = inverseHomography(grown), small = shrink(use, use.width / Math.max(8, found.width * 2)), clamp = (v, m) => Math.max(0, Math.min(m, v));
    sample = (x, y, out) => {
      out[0] = out[1] = out[2] = 0;
      let alpha = 0;
      for (const oy of [1 / 6, 0.5, 5 / 6]) for (const ox of [1 / 6, 0.5, 5 / 6]) {
        const [u, v] = unit(x + ox, y + oy), px = clamp(u * small.width - 0.5, small.width - 1), py = clamp(v * small.height - 0.5, small.height - 1);
        const ax = Math.floor(px), ay = Math.floor(py), bx = Math.min(small.width - 1, ax + 1), by = Math.min(small.height - 1, ay + 1), tx = px - ax, ty = py - ay;
        const channel = (x, y, c) => small.data[(y * small.width + x) * (small.channels || 3) + c];
        for (let c = 0; c < 3; c++) out[c] += ((channel(ax, ay, c) * (1 - tx) + channel(bx, ay, c) * tx) * (1 - ty) + (channel(ax, by, c) * (1 - tx) + channel(bx, by, c) * tx) * ty) / 9;
        if (small.channels === 4) alpha += ((channel(ax, ay, 3) * (1 - tx) + channel(bx, ay, 3) * tx) * (1 - ty) + (channel(ax, by, 3) * (1 - tx) + channel(bx, by, 3) * tx) * ty) / (9 * 255);
        else alpha += 1 / 9;
      }
      for (let c = 0; c < 3; c++) out[c] = out[c] * alpha + patch.plain[c] * (1 - alpha);
    };
  }
  const color = [0, 0, 0], source = Uint8Array.from(data.subarray(y0 * width * 3, (y1 + 1) * width * 3)), [kr, kg, kb] = patch.color;
  const weight = (x, y) => { // inside 1, fading over the rim pixels that carry a cast of the key colour
    if (mask[y * width + x]) return 1;
    let near = 99;
    for (let j = -rim; j <= rim; j++) for (let i = -rim; i <= rim; i++) { const u = x + i, v = y + j; if (u >= 0 && v >= 0 && u < width && v < height && mask[v * width + u]) near = Math.min(near, Math.hypot(i, j)); }
    if (near > rim) return 0;
    const p = ((y - y0) * width + x) * 3, [h, s] = hsv(source[p], source[p + 1], source[p + 2]);
    const cast = hueDistance(h, patch.hue) <= 45 && s > 0.15 ? 1 : 0;
    return Math.max(near <= 1.5 ? 0.75 : 0, cast ? Math.max(0, 1 - (near - 1) / rim) : 0);
  };
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const a = weight(x, y); if (!a) continue;
    const p = (y * width + x) * 3, light = shadeAt(x, y);
    if (sample) sample(x, y, color); else { color[0] = patch.plain[0]; color[1] = patch.plain[1]; color[2] = patch.plain[2]; }
    for (let c = 0; c < 3; c++) data[p + c] = Math.max(0, Math.min(255, Math.round(source[p - y0 * width * 3 + c] * (1 - a) + color[c] * light * a)));
  }
  return picture;
}
function growQuad(q, by) { const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4; return q.map(([x, y]) => { const d = Math.hypot(x - cx, y - cy) || 1; return [x + (x - cx) / d * by, y + (y - cy) / d * by]; }); }

/** What a finished picture must be redone for. A sign that is not visible is a defect only in the views that show it. */
export function inspectPatches(picture, patches, view = "") {
  const issues = [], fields = {}, visible = patches.filter(patch => visibleIn(patch, view));
  for (const patch of visible) {
    const found = findField(picture, patch, visible);
    fields[patch.key] = { status: found.status, reason: found.reason, quad: found.quad?.map(([x, y]) => [Number((x / picture.width).toFixed(4)), Number((y / picture.height).toFixed(4))]) };
    if (found.status === "bad") issues.push(`${patch.key} field: ${found.reason}`);
    else if (found.status === "absent" && view && patch.views.includes(view)) issues.push(`${patch.key} field is missing: it must be a flat uniform rectangle of its key colour`);
    else if (found.status === "ok" && patch.maxBottom && Math.max(...found.quad.map(q => q[1])) / picture.height > patch.maxBottom) issues.push(`${patch.key} field is too low: its lower edge must be above ${Math.round(patch.maxBottom * 100)}% of the picture height, captions lie below`);
  }
  return { ok: issues.length === 0, issues, fields };
}

/** Real artwork into clean fields, the plain colour over everything else of the key colour. */
export function applyPatches(picture, patches, arts, view = "") {
  const result = {}, source = { ...picture, data: Uint8Array.from(picture.data) };
  const visible = patches.filter(patch => visibleIn(patch, view));
  const prepared = visible.map(patch => ({ patch, found: findField(source, patch, visible) }));
  for (const { patch, found } of prepared) {
    const low = found.status === "ok" && patch.maxBottom && Math.max(...found.quad.map(q => q[1])) / picture.height > patch.maxBottom + LOW_TOLERANCE;
    const art = low ? null : arts.get(patch.key) || null;   // a sign half under the captions reads as a defect
    result[patch.key] = found.status === "absent" ? "absent" : found.status === "ok" && art ? "art" : "plain";
    if (found.status !== "absent") coverField(picture, found, patch, art);
  }
  return result;
}

function ffmpeg(args, input = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-v", "error", "-nostdin", ...args].filter(x => input === null || x !== "-nostdin"), { stdio: ["pipe", "pipe", "pipe"] });
    const out = []; let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs); timer.unref?.();
    child.stdout.on("data", x => out.push(x)); child.stderr.on("data", x => { err = (err + x).slice(-500); });
    child.on("error", e => { clearTimeout(timer); reject(e); });
    child.on("close", code => { clearTimeout(timer); code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg: ${err.trim() || code}`)); });
    child.stdin.on("error", () => {}); child.stdin.end(input ?? undefined);
  });
}
/** PPM carries its own size: no separate probe. `source` is a path or the bytes of a picture. */
export async function readPicture(source) {
  const bytes = Buffer.isBuffer(source), ppm = await ffmpeg(["-i", bytes ? "pipe:0" : source, "-frames:v", "1", "-f", "image2pipe", "-c:v", "ppm", "-pix_fmt", "rgb24", "pipe:1"], bytes ? source : null);
  const head = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 40).toString("latin1"));
  if (!head) throw new Error("картинка не прочитана");
  const width = Number(head[1]), height = Number(head[2]);
  if (width * height > MAX_PIXELS) throw new Error("картинка слишком большая");
  return { data: new Uint8Array(ppm.subarray(head[0].length, head[0].length + width * height * 3)), width, height };
}
/** Keep PNG alpha for character artwork. The empty portion of a transparent logo reveals the sign's plain garment colour. */
export async function readArt(source) {
  const bytes = Buffer.isBuffer(source) ? source : await readFile(source);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error("рисунок должен быть PNG");
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > MAX_PIXELS) throw new Error("рисунок слишком большой");
  const data = await ffmpeg(["-i", "pipe:0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], bytes);
  if (data.length !== width * height * 4) throw new Error("прозрачность рисунка не прочитана");
  return { data: new Uint8Array(data), width, height, channels: 4 };
}
export async function writePicture(picture, path) {
  await ffmpeg(["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${picture.width}x${picture.height}`, "-i", "pipe:0", "-frames:v", "1", "-y", path], Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength));
  return path;
}

/** The file with the key colours → a new file beside it with real artwork. Throws when the picture cannot be read: a key-coloured frame is never shown. */
export async function patchFile(path, patches, view = "") {
  const visible = patches.filter(patch => visibleIn(patch, view));
  if (!visible.length) return { path, fields: {} };
  const picture = await readPicture(path), arts = new Map();
  for (const patch of visible) try { arts.set(patch.key, await readArt(patch.art)); } catch { /* the plain colour is used */ }
  const fields = applyPatches(picture, visible, arts, view), target = path.replace(/\.[a-z0-9]+$/i, "") + "-signs.png";
  if (Object.values(fields).every(x => x === "absent")) return { path, fields };
  return { path: await writePicture(picture, target), fields };
}
