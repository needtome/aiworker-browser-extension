/**
 * Motion of still pictures. A camera rectangle goes from one place to another in a straight line over the whole scene; ffmpeg samples it with
 * sub-pixel coordinates (perspective), so nothing steps. zoompan is not used: with one output frame per input frame its «zoom» starts anew on
 * every frame, so «zoom+0.0004» stood still and only the pans moved (25.11.2026, tasks 197 and 257).
 * Which move, its direction and its size are drawn from the seed of the video (owner, 25.11.2026: «рандомно, не всегда одинаково»): the same
 * seed renders the same video again. A head may go under the logo or the captions or a little out of the frame for a moment.
 */
export const MOTION_GROUPS = { zoom_in: ["zoom_in"], zoom_out: ["zoom_out"], horizontal: ["pan_left", "pan_right"], vertical: ["pan_up", "pan_down"], diagonal: ["diagonal_down_right", "diagonal_down_left", "diagonal_up_right", "diagonal_up_left"] };
export const MOTION_AMPLITUDE = [.08, .14];
/** Share of a head that may be outside the frame at the worst end of a move. */
export const HEAD_OUT = .22;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), round = (v) => Number(v.toFixed(5));
const tidy = (r) => ({ x: round(r.x), y: round(r.y), size: round(r.size) });

export function motionRandom(seed) {
  let h = 2166136261;
  for (const char of String(seed)) { h ^= char.codePointAt(0); h = Math.imul(h, 16777619); }
  return () => { h = (h + 0x6D2B79F5) | 0; let t = Math.imul(h ^ (h >>> 15), 1 | h); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Window positions on one axis that leave the head [from, to] at least 1 − HEAD_OUT inside; without a head every position. */
function reach(size, from, to) {
  if (from === null || from === undefined) return [0, 1 - size];
  const lost = (to - from) * HEAD_OUT, low = clamp(to - lost - size, 0, 1 - size), high = clamp(from + lost, 0, 1 - size);
  return low <= high ? [low, high] : [(low + high) / 2, (low + high) / 2];
}

/** One move. keep: the head { left, right, top, bottom } in fractions of the picture or null. Null when the picture has no room for this move. */
export function planMotion(effect, { keep = null, focus = { x: .5, y: .5 }, range = MOTION_AMPLITUDE, random = () => .5 } = {}) {
  const amplitude = range[0] + (range[1] - range[0]) * random(), size = 1 / (1 + amplitude), slack = 1 - size;
  const [xl, xh] = reach(size, keep?.left, keep?.right), [yl, yh] = reach(size, keep?.top, keep?.bottom);
  const least = range[0] / (1 + range[0]), h = xh - xl, v = yh - yl;
  const at = (low, high, t) => low + (high - low) * t;
  const near = { x: clamp(slack * focus.x + slack * .5 * (random() - .5), xl, xh), y: clamp(slack * focus.y + slack * .5 * (random() - .5), yl, yh), size }, full = { x: 0, y: 0, size: 1 };
  if (effect === "zoom_in") return { effect, from: full, to: tidy(near) };
  if (effect === "zoom_out") return { effect, from: tidy(near), to: full };
  // the still axis of a pan stands where the picture's subject is; a diagonal goes far along one axis and at least half as far along the other
  const line = (x0, y0, x1, y1) => ({ effect, from: tidy({ x: x0, y: y0, size }), to: tidy({ x: x1, y: y1, size }) });
  if (effect === "pan_right" || effect === "pan_left") { if (h < least * .999) return null; return effect === "pan_right" ? line(xl, near.y, xh, near.y) : line(xh, near.y, xl, near.y); }
  if (effect === "pan_down" || effect === "pan_up") { if (v < least * .999) return null; return effect === "pan_down" ? line(near.x, yl, near.x, yh) : line(near.x, yh, near.x, yl); }
  const m = /^diagonal_(down|up)_(right|left)$/.exec(effect);
  if (!m || Math.max(h, v) < least * .999 || Math.min(h, v) < least * .45) return null;
  const cut = .6 + .4 * random(), [xa, xb] = h >= v ? [xl, xh] : [at(xl, xh, (1 - cut) / 2), at(xl, xh, (1 + cut) / 2)], [ya, yb] = v > h ? [yl, yh] : [at(yl, yh, (1 - cut) / 2), at(yl, yh, (1 + cut) / 2)];
  return line(m[2] === "right" ? xa : xb, m[1] === "down" ? ya : yb, m[2] === "right" ? xb : xa, m[1] === "down" ? yb : ya);
}

const groupOf = (effect) => Object.keys(MOTION_GROUPS).find(group => MOTION_GROUPS[group].includes(effect));

/**
 * One move per still. Kinds come from a shuffled bag, so five neighbours show five kinds; two neighbours never have the same kind. A picture
 * without room for its kind gets another one it has room for.
 */
export function sequenceMotions(options, seed = "") {
  const random = motionRandom(seed), out = []; let bag = [];
  const shuffle = (list) => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
  for (const option of options) {
    const last = out.length ? groupOf(out[out.length - 1].effect) : "";
    if (!bag.length) bag = shuffle(Object.keys(MOTION_GROUPS));
    const tryGroup = (group) => { if (group === last) return null; for (const effect of shuffle([...MOTION_GROUPS[group]])) { const plan = planMotion(effect, { ...option, random }); if (plan) return plan; } return null; };
    let plan = null;
    for (const group of [...bag]) { plan = tryGroup(group); if (plan) { bag.splice(bag.indexOf(group), 1); break; } }
    if (!plan) { bag = shuffle(Object.keys(MOTION_GROUPS)); for (const group of [...bag]) { plan = tryGroup(group); if (plan) { bag.splice(bag.indexOf(group), 1); break; } } }
    out.push(plan || planMotion(last === "zoom_in" ? "zoom_out" : "zoom_in", { ...option, random }));
  }
  return out;
}

/** Edges of a box in the output frame at the two ends of a move. */
export function movedBox(box, motion) {
  return [motion.from, motion.to].map(r => ({ left: (box[0] - r.x) / r.size, top: (box[1] - r.y) / r.size, right: (box[2] - r.x) / r.size, bottom: (box[3] - r.y) / r.size }));
}

/** ffmpeg filter for a picture already in the output size. Frame numbers of `perspective` start at 1. */
export function motionFilter(motion, duration, fps = 30) {
  const last = Math.max(1, Math.round(duration * fps) - 1), p = `clip((on-1)/${last}\\,0\\,1)`;
  const line = (key) => `(${motion.from[key]}+(${round(motion.to[key] - motion.from[key])})*${p})`;
  const x0 = `W*${line("x")}`, y0 = `H*${line("y")}`, x1 = `${x0}+W*${line("size")}`, y1 = `${y0}+H*${line("size")}`;
  return `perspective=x0='${x0}':y0='${y0}':x1='${x1}':y1='${y0}':x2='${x0}':y2='${y1}':x3='${x1}':y3='${y1}':interpolation=cubic:sense=source:eval=frame`;
}
