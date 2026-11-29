const clamp = (value, min, max) => Math.max(min, Math.min(max, Number(value) || 0));

// A reported ratio is cut, not rounded: 4.496 must never read as the passing 4.5.
const floor2 = value => Math.floor(Number(value) * 100) / 100;

export function relativeLuminance(rgb) {
  const [r, g, b] = Array.isArray(rgb) ? rgb : [255, 255, 255];
  const linear = value => { const channel = clamp(value, 0, 255) / 255; return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4; };
  return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
}

export function contrastRatioForLuminance(a, b) {
  const [light, dark] = [clamp(a, 0, 1), clamp(b, 0, 1)].sort((x, y) => y - x);
  return (light + .05) / (dark + .05);
}

function hexRgb(value) {
  const match = /^#?([\da-f]{6})$/i.exec(String(value || ""));
  return match ? match[1].match(/../g).map(x => parseInt(x, 16)) : null;
}

function hasSufficientContrast(value, luminances) {
  return worstContrast(value, luminances) >= 4.5;
}

function worstContrast(color, luminances) {
  const rgb = hexRgb(color);
  if (!rgb) return 0;
  const text = relativeLuminance(rgb);
  return Math.min(...luminances.map(value => contrastRatioForLuminance(text, value)));
}

export function pickCoverTextTreatment(samples, accent = "") {
  const rgbSamples = (Array.isArray(samples) ? samples : []).filter(Array.isArray);
  if (!rgbSamples.length) rgbSamples.push([128, 128, 128]);
  const luminances = rgbSamples.map(relativeLuminance);
  const candidates = ["#FFFFFF", "#111111"];
  if (hexRgb(accent) && hasSufficientContrast(accent, luminances)) candidates.push(accent.toUpperCase());
  const ranked = candidates.map(color => ({ color, ratio: worstContrast(color, luminances) })).sort((a, b) => b.ratio - a.ratio);
  const direct = ranked.find(candidate => candidate.ratio >= 4.5);
  const directHighlight = direct ? pickCoverHighlight(accent, luminances, false) : "";
  if (direct && worstContrast(directHighlight, luminances) >= 4.5) return { text_color: direct.color, contrast_ratio: floor2(direct.ratio), treatment: "none", plate_color: null, highlight_color: directHighlight, highlight_contrast_ratio: floor2(worstContrast(directHighlight, luminances)), measured_samples: luminances.length };

  // Match the rendered rgba(0,0,0,.82) plate in sRGB, then remeasure its composited samples.
  const plateLuminances = rgbSamples.map(rgb => relativeLuminance(rgb.map(value => value * .18)));
  const plateRatio = worstContrast("#FFFFFF", plateLuminances);
  if (plateRatio >= 4.5) return { text_color: "#FFFFFF", contrast_ratio: floor2(plateRatio), treatment: "dark_semitransparent_plate", plate_color: "rgba(0,0,0,.82)", highlight_color: pickCoverHighlight(accent, plateLuminances, true), highlight_contrast_ratio: floor2(worstContrast(pickCoverHighlight(accent, plateLuminances, true), plateLuminances)), measured_samples: plateLuminances.length };
  const fallbackLuminance = relativeLuminance([17, 17, 17]);
  const fallbackHighlight = pickCoverHighlight(accent, [fallbackLuminance], true);
  return { text_color: "#FFFFFF", contrast_ratio: floor2(contrastRatioForLuminance(1, fallbackLuminance)), treatment: "dark_plate_failsafe", plate_color: "#111111", highlight_color: fallbackHighlight, highlight_contrast_ratio: floor2(worstContrast(fallbackHighlight, [fallbackLuminance])), measured_samples: luminances.length };
}

export function sampleCoverBand(samples) {
  const valid = (Array.isArray(samples) ? samples : []).filter(rgb => Array.isArray(rgb) && rgb.length >= 3)
    .map(rgb => rgb.slice(0, 3).map(value => Math.round(clamp(value, 0, 255))));
  if (!valid.length) valid.push([32, 38, 48]);
  const rgb = [0, 1, 2].map(channel => Math.round(valid.reduce((sum, sample) => sum + sample[channel], 0) / valid.length));
  const spread = Math.max(...valid.map(sample => Math.max(...sample.map((value, channel) => Math.abs(value - rgb[channel])))));
  return { rgb, color: `#${rgb.map(value => value.toString(16).padStart(2, "0")).join("").toUpperCase()}`, uniform: spread <= 18, sample_count: valid.length };
}

export function pickCoverBandTreatment(samples, accent = "") {
  const band = sampleCoverBand(samples);
  const accentCandidates = [accent, "#FFD400", "#00E5FF", "#FF5A36", "#FF4D8D", "#A9FF3F", "#0038A8", "#D000C8"]
    .filter(value => hexRgb(value));
  const readable = (rgb) => {
    const luminances = [relativeLuminance(rgb)];
    const text = ["#111111", "#FFFFFF"].map(color => ({ color, ratio: worstContrast(color, luminances) }))
      .sort((a, b) => b.ratio - a.ratio).find(candidate => candidate.ratio >= 4.5);
    if (!text) return null;
    const highlight = accentCandidates.find(color => worstContrast(color, luminances) >= 4.5);
    return highlight ? { text, highlight, highlightRatio: worstContrast(highlight, luminances) } : null;
  };

  let rendered = band.rgb, selected = readable(rendered);
  if (!selected) {
    const adjustments = [];
    for (const target of [[0, 0, 0], [255, 255, 255]]) {
      for (let step = 1; step <= 255; step++) {
        const fraction = step / 255;
        const rgb = band.rgb.map((channel, index) => Math.round(channel + (target[index] - channel) * fraction));
        const treatment = readable(rgb);
        if (treatment) {
          adjustments.push({ rgb, treatment, distance: rgb.reduce((sum, channel, index) => sum + Math.abs(channel - band.rgb[index]), 0) });
          break;
        }
      }
    }
    adjustments.sort((a, b) => a.distance - b.distance);
    if (adjustments.length) ({ rgb: rendered, treatment: selected } = adjustments[0]);
  }

  const luminances = [relativeLuminance(rendered)];
  const color = `#${rendered.map(value => Math.round(value).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
  const text = selected?.text || { color: "#FFFFFF", ratio: worstContrast("#FFFFFF", luminances) };
  const highlight = selected?.highlight || "#FFD400";
  return { ...band, sampled_color: band.color, rgb: rendered, color, text_color: text.color,
    contrast_ratio: floor2(worstContrast(text.color, luminances)),
    treatment: color === band.color ? "none" : "contrast_adjusted_band", plate_color: null,
    highlight_color: highlight.toUpperCase(), highlight_contrast_ratio: floor2(worstContrast(highlight, luminances)), measured_samples: band.sample_count };
}

export function coverStyleLayers(coverStyle, treatment) {
  const band = coverStyle !== "plate";
  return { band, plate: !band && treatment !== "none" };
}

function pickCoverHighlight(accent, luminances, onPlate) {
  const candidates = [accent, "#FFD400", "#00E5FF", "#FF5A36", "#FF4D8D", "#A9FF3F"].filter(value => hexRgb(value));
  const valid = candidates.find(value => hasSufficientContrast(value, luminances));
  if (valid) return valid.toUpperCase();
  // The renderer can always use the verified dark plate for the highlight as a last resort.
  if (!onPlate) return pickCoverHighlight(accent, [relativeLuminance([17, 17, 17])], true);
  return "#FFD400";
}

export function fitCoverTitle(value, { maxWidth = 900, maxLines = 3 } = {}) {
  const words = String(value || "").trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return { lines: [], font_size: 0 };
  const textLength = Array.from(words.join(" ")).length;
  const charsPerLine = Math.max(12, Math.floor(maxWidth / 42));
  const lines = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (Array.from(next).length <= charsPerLine || !line) line = next;
    else { lines.push(line); line = word; }
  }
  if (line) lines.push(line);
  if (lines.length === 1) {
    if (words.length > 1) {
      let split = 1, best = Infinity;
      for (let i = 1; i < words.length; i++) { const delta = Math.abs(words.slice(0, i).join(" ").length - words.slice(i).join(" ").length); if (delta < best) { best = delta; split = i; } }
      lines.splice(0, 1, words.slice(0, split).join(" "), words.slice(split).join(" "));
    }
    // a single word is never cut in two («Lla / ma», 17.11.2026): the renderer shrinks the font until it fits
  }
  // Fit any long single word or overlong supplied value into the 2–3 line cover box without dropping factual words.
  while (lines.length > maxLines) {
    const last = lines.pop(), previous = lines.pop() || "";
    lines.push(`${previous} ${last}`.trim());
  }
  const longest = Math.max(...lines.map(x => Array.from(x).length));
  return { lines, font_size: Math.round(clamp(132 - Math.max(0, longest - 12) * 2.4 - Math.max(0, textLength - 24) * .3, 72, 132)) };
}

export function normalizeCoverTitle(value) {
  const title = String(value || "").replace(/[\r\n\t]+/gu, " ").replace(/\s+/gu, " ").trim();
  const words = title.split(/\s+/u).filter(Boolean).slice(0, 5);
  let result = words.join(" ");
  if (Array.from(result).length > 32) result = Array.from(result).slice(0, 32).join("").replace(/\s+\S*$/u, "").trim();
  return result;
}

export function parseCoverCandidates(value) {
  const candidates = Array.isArray(value?.candidates) ? value.candidates : [];
  const normalized = candidates.slice(0, 3).map((candidate, index) => ({
    title: normalizeCoverTitle(candidate?.title || candidate?.cover_title || ""),
    image_prompt: String(candidate?.image_prompt || "").trim().slice(0, 4000),
    rank: Number(candidate?.rank) || index + 1,
    reason: String(candidate?.reason || "").trim().replace(/\s+/gu, " ").slice(0, 240),
  })).filter(candidate => {
    const words = candidate.title.split(/\s+/u).filter(Boolean);
    return words.length >= 2 && Array.from(candidate.title).length <= 32 && candidate.image_prompt.length > 0;
  }).sort((a, b) => a.rank - b.rank).slice(0, 3);
  return normalized.length === 3 ? normalized : [];
}
