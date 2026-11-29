import { GOOGLE_FONT_FAMILIES, getGoogleFontUrl } from './video-pdx-title.mjs';
// Declarative brand settings shared by the node render pipeline. No remote code or local paths are accepted.
export function mergeStyle(base, patch) {
  const out = { ...(base || {}) };
  for (const [key, value] of Object.entries(patch || {})) {
    if (["__proto__", "constructor", "prototype"].includes(key)) continue;
    out[key] = value && typeof value === "object" && !Array.isArray(value) ? mergeStyle(out[key], value) : value;
  }
  return out;
}
export function resolveVideoStyle(step, snapshots = {}) {
  const style = step.style_id ? snapshots[String(step.style_id)] : Object.values(snapshots).find(x => x.is_default);
  if (step.style_id && !style) throw new Error("выбранный видео-стиль недоступен этому аккаунту");
  let overrides = step.style_overrides || {};
  if (typeof step.style_overrides_json === "string" && step.style_overrides_json.trim()) overrides = JSON.parse(step.style_overrides_json);
  if (!style) return null;
  const legacy = { subtitle: {} };
  for (const [key,target] of Object.entries({font:'font',font_color:'text_color',highlight_color:'highlight_color'})) if (step[key]) legacy.subtitle[target] = step[key];
  if (Number(step.font_size) > 0) legacy.subtitle.pixel_size = Number(step.font_size);
  if (step.position && step.position !== 'auto') legacy.subtitle.position = step.position;
  if (step.background === false) legacy.subtitle.box_opacity = 0;
  if (step.subtitle_style && step.subtitle_style !== 'auto') {
    legacy.subtitle.mode = step.subtitle_style === 'none' ? 'none' : 'subtitle';
    if (['center','top'].includes(step.subtitle_style)) legacy.subtitle.position = step.subtitle_style;
    if (step.subtitle_style === 'reveal') legacy.text_animation = 'words';
  }
  return { ...style, settings: mergeStyle(mergeStyle(style.settings, legacy), overrides) };
}
export function pickMusic(style, random = Math.random) {
  if (!style || style.settings.music_mode === "none") return null;
  const tracks = (style.assets || []).filter(x => x.kind === "music");
  if (style.settings.music_mode === "selected") return tracks.find(x => Number(x.id) === Number(style.settings.music_asset_id)) || null;
  return tracks.length ? tracks[Math.min(tracks.length - 1, Math.max(0, Math.floor(random() * tracks.length)))] : null;
}
export function styleStepDefaults(style) {
  if (!style) return {};
  const s = style.settings;
  return { formats: s.default_format, voice: s.translate_to_en ? s.english_voice || 'Joanna' : s.voice, speed: s.speed, pause: s.scene_pause, transition: s.transition_mode,
    own_sound: true, language: s.language };
}

/** Professional short-video defaults. Existing style values and explicit step values are merged over these defaults. */
export function professionalVideoProfile(format = '9:16') {
  const vertical = ['9:16', '4:5'].includes(format);
  const horizontal = format === '16:9';
  return {
    profile: 'professional',
    safe_zone: vertical ? { left: 8, right: 8, top: 12, bottom: 22 } : { left: 6, right: 6, top: 7, bottom: 10 },
    subtitle: { mode: 'subtitle', position: 'bottom', auto_size: true, font: 'Noto Sans', pixel_size: 96,
      offset_left: vertical ? 8 : 6, offset_right: vertical ? 8 : 6,
      offset_top: vertical ? 12 : 7, offset_bottom: vertical ? 22 : 10, fallback_pixel_size: vertical ? 96 : horizontal ? 76 : 84,
      text_color: '#FFFFFF', highlight_color: '#F6D65E', box_color: '#000000', box_opacity: 0.82, outline: 0, max_words_per_line: 6 },
    text_animation: 'words',
    logo_corner: 'top_left', logo_offset_percent: 5, logo_size_percent: 12,
    transition_mode: 'cut', transition_duration: 0.25,
    music_ducking: true, music_ducking_threshold: 0.025, music_ducking_ratio: 10,
    loudness_target: -14, loudness_true_peak: -1,
    min_scene_seconds: 1.5, max_scene_seconds: 8,
    hook_duration: 1.6, title: { font_family: 'Noto Sans', size: 60, offset_top: 12 },
  };
}

/** Defaults -> account style -> explicit task overrides; recursive merge preserves zero and false. */
export function effectiveVideoStyle(style, format = '9:16', { enabled = true, overrides = {} } = {}) {
  const base = enabled ? professionalVideoProfile(format) : {};
  return mergeStyle(mergeStyle(base, style || {}), overrides || {});
}

export function formatStyle(style, format) {
  const s = style?.settings || {};
  return { ...s, ...(s.format_settings?.[format] || {}), final_frame: s.final_frame_modes?.[s.translate_to_en ? "en" : s.language || "default"]?.[format] || s.final_frame_modes?.default?.[format] || {} };
}
export function accentText(text, rules = "") {
  const map = new Map();
  for (const rule of String(rules).split(/\r?\n/)) {
    const chars = [...rule.trim()], upper = chars.map((c, i) => c !== c.toLocaleLowerCase() ? i : -1).filter(i => i >= 0);
    if (upper.length === 1) map.set(chars.join("").toLocaleLowerCase(), upper[0]);
  }
  return String(text).replace(/\p{L}+/gu, word => { const at = map.get(word.toLocaleLowerCase()); return at === undefined ? word : [...word].slice(0, at).join("") + "+" + [...word].slice(at).join(""); });
}
/** Task accent rules replace account-style rules for the same case-insensitive word. */
export function mergeAccentRules(base = "", override = "") {
  const lines = value => String(value ?? "").split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const key = rule => {
    const chars = [...rule], upper = chars.filter(char => char !== char.toLocaleLowerCase());
    return upper.length === 1 ? rule.toLocaleLowerCase() : null;
  };
  const taskRules = lines(override), overridden = new Set(taskRules.map(key).filter(Boolean));
  return [...lines(base).filter(rule => !overridden.has(key(rule))), ...taskRules].join("\n");
}
export function finalizeSpeechText(text, rules = "") {
  const breaks = [];
  let value = String(text).replace(/\r\n?/g,'\n').replace(/[ \t]+/g,' ').replace(/\s*\n\s*/g,'\n').trim();
  value = value.replace(/<break\s+time="([^"]+)"\s*\/>/gu, (tag) => ` [[PdxvsBreak${breaks.push(tag)-1}]] `);
  value = value.replace(/\s*:\s*/gu,': ').replace(/:\s+(?!\[\[PdxvsBreak\d+\]\])/gu,': <break time="100ms"/> ')
    .replace(/\s+([—–-])\s+(?!\[\[PdxvsBreak\d+\]\])/gu,' $1 <break time="200ms"/> ').replace(/\s+([,.!?;:])/gu,'$1');
  value = accentText(value, rules).replace(/\[\[PdxvsBreak(\d+)\]\]/g,(_,i)=>breaks[Number(i)]);
  return value.replace(/ {2,}/g,' ').trim();
}
/** Zvukogram reads the Russian AI abbreviation «ИИ» as one long vowel without an explicit stress cue. */
// Russian abbreviations the voice spells wrong are written out the way they are said, in the voice text only (owner,
// 16.11.2026: the new male voice read «США» as «эс-ша-а» instead of «сэ-шэ-а»)
// «LocalLLaMA» was read «локАл эл лама»: LLaMA is said «лама» (owner, 16.11.2026). Latin names match in any letter case.
const RUSSIAN_SPOKEN_ABBREVIATIONS = [["ИИ", "и-+и", "gu"], ["США", "сэ-шэ-+а", "gu"], ["LocalLLaMA", "л+окал л+ама", "giu"], ["LLaMA", "л+ама", "giu"]];
export function clarifyRussianAiAbbreviation(text) {
  let value = String(text ?? "");
  for (const [written, spoken, flags] of RUSSIAN_SPOKEN_ABBREVIATIONS) value = value.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${written}(?![\\p{L}\\p{N}_])`, flags), spoken);
  return value;
}
/** Spoken forms for common dotted names. Keys are case-insensitive; extend this table as owner videos surface new names. */
export const VIDEO_DOT_WORD_PRONUNCIATIONS = Object.freeze({
  "node.js": Object.freeze({ en: "Node JS", ru: "Нод Джей Эс", uk: "Нод Джей Ес" }),
  "next.js": Object.freeze({ en: "Next JS", ru: "Некст Джей Эс", uk: "Некст Джей Ес" }),
  "vue.js": Object.freeze({ en: "Vue JS", ru: "Вью Джей Эс", uk: "В'ю Джей Ес" }),
  "three.js": Object.freeze({ en: "Three JS", ru: "Три Джей Эс", uk: "Три Джей Єс" }),
  "socket.io": Object.freeze({ en: "Socket IO", ru: "Сокет ай-оу", uk: "Сокет ай-оу" }),
  "asp.net": Object.freeze({ en: "A S P Net", ru: "Эй Эс Пи Нет", uk: "Ей Ес Пі Нет" }),
  ".net": Object.freeze({ en: "dot net", ru: "дот нет", uk: "дот нет" }),
  "gpt-4.1": Object.freeze({ en: "GPT four point one", ru: "Джи Пи Ти четыре точка один", uk: "Джі Пі Ті чотири крапка один" }),
  "chat.openai.com": Object.freeze({ en: "chat dot openai dot com", ru: "чат точка опенэйай точка ком", uk: "чат крапка опенейай крапка ком" }),
  "llama.cpp": Object.freeze({ en: "llama C P P", ru: "Лама Си Пи Пи", uk: "Лама Сі Пі Пі" }),
  "u.s": Object.freeze({ en: "U S", ru: "США", uk: "США" }),
});

const DOT_ABBREVIATIONS = Object.freeze({
  "т.е.": "то есть", "т.к.": "так как", "т.д.": "так далее", "т.п.": "тому подобное", "т.н.": "так называемый",
  "млн.": "миллион", "млрд.": "миллиард", "др.": "другие", "г.": "год", "и т.д.": "и так далее",
  "e.g.": "for example", "i.e.": "that is", "etc.": "and so on", "vs.": "versus",
});

/** Convert inner dots for speech only; tags, sentence punctuation, and subtitle/source text stay untouched. */
export function normalizeDottedSpeechText(text, language = "en") {
  const lang = ["ru", "uk", "en"].includes(String(language).toLowerCase()) ? String(language).toLowerCase() : "en";
  const decimal = lang === "ru" ? "точка" : lang === "uk" ? "кома" : "point";
  const domainDot = lang === "ru" ? "точка" : lang === "uk" ? "крапка" : "dot";
  const abbreviations = String(text ?? "").split(/(<[^>]*>)/gu);
  const domainSuffixes = new Set(["com", "net", "org", "io", "ai", "dev", "app", "ru", "ua", "uk", "co", "edu", "gov"]);
  const domainTlds = { ru: { com: "ком", net: "нет", org: "орг", io: "ай-оу", ai: "эй-ай", dev: "дев", app: "апп", ru: "ру", ua: "ю-эй", uk: "ю-кей", co: "ко", edu: "эдью", gov: "гов" },
    uk: { com: "ком", net: "нет", org: "орг", io: "ай-оу", ai: "ей-ай", dev: "дев", app: "ап", ru: "ру", ua: "ю-ей", uk: "ю-кей", co: "ко", edu: "едю", gov: "гов" } };
  const normalizeSegment = source => {
    let value = source.replace(/(?<![\p{L}])U\.S\.(?=\s+[\p{Ll}\p{N}])/gu, "U.S").replace(/(?<![\p{L}\p{N}_])\.net(?![\p{L}\p{N}_])/giu, token => VIDEO_DOT_WORD_PRONUNCIATIONS[".net"][lang])
      .replace(/(?<![\p{L}\p{N}])(?:и\s+т\.д\.|т\.е\.|т\.к\.|т\.д\.|т\.п\.|т\.н\.|млн\.|млрд\.|др\.|г\.|e\.g\.|i\.e\.|etc\.|vs\.)(?=$|[\s,;:!?…])/giu,
      (match, offset, full) => {
        const key = match.toLocaleLowerCase();
        let spoken = DOT_ABBREVIATIONS[key] || match;
        const tail = full.slice(offset + match.length);
        if (key === "г.") {
          const before = full.slice(0, offset).trimEnd();
          const after = tail.trimStart();
          if (/\d$/u.test(before)) spoken = "год";
          else if (/^[А-ЯЁ][\p{L}-]*/u.test(after)) spoken = "город";
          else spoken = match;
        }
        return spoken + (/^[\s"'»)]*$/u.test(tail) ? "." : "");
      });
    return value.replace(/(?<![\p{L}\p{N}_])\.?[\p{L}\p{N}_+-]+(?:\.[\p{L}\p{N}_+-]+)+(?![\p{L}\p{N}_])/gu, token => {
      const plain = token.replace(/\+/gu, "").toLocaleLowerCase();
      const known = VIDEO_DOT_WORD_PRONUNCIATIONS[plain];
      if (known && !token.includes("+")) return known[lang] || known.en;
      if (/\d\.\d/u.test(token)) return token.replace(/(?<=\d)\.(?=\d)/gu, ` ${decimal} `);
      const labels = token.replace(/^\./u, "").split(".");
      // Source files such as tandem.cpp (frequent in AI news, 18.11.2026): «tandem Си Пи Пи», never a long pause on the dot.
      if (labels.length === 2 && labels[1].toLowerCase() === "cpp") return `${labels[0]} ${lang === "en" ? "C P P" : lang === "uk" ? "Сі Пі Пі" : "Си Пи Пи"}`;
      if (labels.length >= 2 && domainSuffixes.has(labels.at(-1).toLowerCase())) {
        if (lang === "en") return labels.join(` ${domainDot} `);
        labels[labels.length - 1] = domainTlds[lang][labels.at(-1).toLowerCase()] || labels.at(-1);
        return labels.join(` ${domainDot} `);
      }
      return token.replace(/\./gu, " ");
    });
  };
  return abbreviations.map((part, index) => index % 2 ? part : normalizeSegment(part)).join("");
}
export const n = (value, fallback, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : fallback));
export const hex = (v, fallback = "#ffffff") => /^#[\da-f]{6}$/i.test(String(v)) ? v : fallback;
export const esc = value => String(value ?? "").replace(/[&<>"']/g, x => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[x]);
export function cornerPosition(corner, offset, width, variables = ["W", "H", "w", "h"]) {
  const [W,H,w,h] = variables, px = Math.round(width * n(offset, 4, 0, 20) / 100);
  return [String(corner).endsWith("right") ? `${W}-${w}-${px}` : `${px}`, String(corner).startsWith("bottom") ? `${H}-${h}-${px}` : `${px}`];
}
/** FFmpeg alpha mask for a logo plate with only its inner-facing corners rounded. */
export function logoPlateFilter(corner = "top_left", flushToEdge = false) {
  if (!flushToEdge) return null;
  const side = String(corner).endsWith("right") ? "left" : "right";
  const radius = "(H*0.1)";
  const x = side === "right" ? `X-(W-${radius})` : `X-${radius}`;
  const xRange = side === "right" ? `between(X,W-${radius},W)` : `between(X,0,${radius})`;
  const top = `${xRange}*between(Y,0,${radius})*gt((${x})*(${x})+(Y-${radius})*(Y-${radius}),(${radius})*(${radius}))`;
  const bottom = `${xRange}*between(Y,H-${radius},H)*gt((${x})*(${x})+(Y-(H-${radius}))*(Y-(H-${radius})),(${radius})*(${radius}))`;
  // Radius is 10% of the scaled logo height. The alpha mask cuts only the two
  // inner-facing corners; the edge-facing corners stay square.
  const alpha = `if((${top})+(${bottom}),0,alpha(X,Y))`;
  return `format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alpha}'`;
}

export function logoOverlayPosition(corner = "top_left", offset = 4, width = 1080, flushToEdge = false) {
  const [x, y] = cornerPosition(corner, offset, width);
  return flushToEdge
    ? [String(corner).endsWith("right") ? "W-w" : "0", y]
    : [x, y];
}
export function transitionTimeline(scenes, settings) {
  let cursor = 0;
  return scenes.map((scene, i) => {
    const previous = scenes[i - 1], mode = previous?.transition_mode && previous.transition_mode !== "default" ? previous.transition_mode : settings.transition;
    const overlap = i && ["fade", "fade_black"].includes(mode) ? Math.max(0, Math.min(n(settings.transitionDuration, .5, 0, 2), Number(previous.duration) - .1, Number(scene.duration) - .1)) : 0;
    const start = Math.max(0, cursor - overlap); cursor = start + Number(scene.duration);
    return { ...scene, start, end: cursor, overlap, pairMode: mode };
  });
}

export function guessTextSize(text) {
  const length = [...String(text).trim()].length;
  if (!length) return 26;
  if (length <= 27) return 33;
  if (length >= 145) return 24;
  const [a, b] = length <= 54 ? [[27,33],[54,26]] : [[54,26],[145,24]];
  return Math.round(a[1] + (b[1]-a[1]) * (length-a[0]) / (b[0]-a[0]));
}
export const MIN_SUBTITLE_AUTO_SIZE = 56;
/** Auto-size never goes above this share of the short frame side: 0.13 (140 px at 1080) read as shouting and overflowed plates (owner 12.11.2026). */
export const SUBTITLE_AUTO_MAX_RATIO = 0.1;
export const AI_WORKER_TEXT_SUBTITLE_SCALE = 1.5;
export const AI_WORKER_TEXT_SUBTITLE_MIN_PX = Math.ceil(MIN_SUBTITLE_AUTO_SIZE * AI_WORKER_TEXT_SUBTITLE_SCALE);

export const SCALED_SUBTITLE_MAX_LINES = 8;

export function scaleSubtitleFontSizePx(size, scale = 1) {
  const factor = Math.max(1, Math.min(AI_WORKER_TEXT_SUBTITLE_SCALE, Number(scale) || 1));
  return Math.max(MIN_SUBTITLE_AUTO_SIZE, Math.round((Number(size) || MIN_SUBTITLE_AUTO_SIZE) * factor));
}

function subtitleGlyphWidthEm(char) {
  if (/\s/u.test(char)) return 0.29;
  if (/[ilI|.,:;'`!]/u.test(char)) return 0.3;
  if (/[mwMW@ЖШЩФЮЖшщфю]/u.test(char)) return 0.78;
  if (/[A-ZА-ЯЁ]/u.test(char)) return 0.66;
  return 0.56;
}

function subtitleWordWidthEm(word) {
  return [...String(word)].reduce((sum, char) => sum + subtitleGlyphWidthEm(char), 0);
}

export function subtitleLayoutAtSize(text, size, width, safety = 0.9, longWordOwnLine = false) {
  // ASS and pre-render chunking use estimated glyph widths. Leave room for
  // font metric differences so the estimated layout errs toward extra lines.
  const safeWidth = Math.max(1, Number(width) * Math.max(0.5, Math.min(1, Number(safety) || 0.9)));
  let lines = 0;
  for (const paragraph of String(text || '').split(/\r?\n/u)) {
    let lineWidth = 0;
    for (const word of paragraph.trim().split(/\s+/u).filter(Boolean)) {
      const wordWidth = subtitleWordWidthEm(word) * size;
      if (wordWidth > safeWidth && !longWordOwnLine) return { fits: false, lines: lines + 1, longestWordWidth: wordWidth };
      const nextWidth = lineWidth ? lineWidth + size * 0.29 + wordWidth : wordWidth;
      if (lineWidth && nextWidth > safeWidth) { lines++; lineWidth = wordWidth; }
      else lineWidth = nextWidth;
    }
    if (lineWidth) lines++;
  }
  return { fits: true, lines: Math.max(1, lines), longestWordWidth: Math.max(0, ...String(text || '').split(/\s+/u).filter(Boolean).map(word => subtitleWordWidthEm(word) * size)) };
}

const SUBTITLE_BREAK_WORDS = /^(?:и|а|но|или|что|чтобы|когда|потому|если|and|but|or|because|when|if|та|але|або|що|щоб|коли|якщо)$/iu;
const SUBTITLE_DANGLING_WORDS = /^(?:и|а|но|или|что|чтобы|когда|потому|если|не|ни|бы|б|же|ли|то|на|в|во|к|ко|с|со|за|по|из|изо|от|до|для|при|про|без|над|под|у|о|об|and|but|or|because|when|if|to|in|on|of|for|with|at|by|from|as|та|але|або|що|щоб|коли|якщо|не|ні|би|же|чи|на|у|в|до|з|із|за|по|від|для|про)$/iu;
const SUBTITLE_PREPOSITIONS = /^(?:на|в|во|к|ко|с|со|за|по|из|изо|от|до|для|при|про|без|над|под|у|о|об|to|in|on|of|for|with|at|by|from|as|на|у|в|до|з|із|за|по|від|для|про)$/iu;
const NUMBER_PHRASE_TAIL = /^(?:%|percent|процент(?:а|ов|ы)?|відсот(?:ок|ки|ків)?|[$€₴]|года|року|year|секунд(?:а|ы)?|минут(?:а|ы)?|час(?:а|ов)?|заяв(?:ка|ки|ок)|раз(?:а|ы)?|разів|дня|дней|дні|часа|hours?)$/iu;
function subtitleBoundaryAllowed(words, at) {
  if (at <= 0 || at >= words.length) return true;
  const previous = String(words[at - 1]).replace(/[,.!?;:…]+$/u, ''), next = String(words[at]).replace(/^[,;:]+|[,.!?;:…]+$/gu, '');
  if (SUBTITLE_DANGLING_WORDS.test(previous)) return false;
  if (SUBTITLE_PREPOSITIONS.test(previous)) return false;
  if (/^\d[\d,.\/-]*$/u.test(previous) && NUMBER_PHRASE_TAIL.test(next)) return false;
  // Keep particles attached to the word they qualify.
  if (/^(?:не|ни|бы|б|же|ли|то)$/iu.test(next)) return false;
  return true;
}
/** Whole-word caption chunks, biased toward punctuation and conjunctions. */
export function splitSubtitleChunks(text, { size = 76, width = 820, maxLines = 2, safety = 0.9, longWordOwnLine = false } = {}) {
  const words = String(text || '').replace(/\s+/gu, ' ').trim().match(/\S+/gu) || [];
  const chunks = []; let start = 0;
  while (start < words.length) {
    let end = start + 1;
    while (end < words.length) { const layout = subtitleLayoutAtSize(words.slice(start, end + 1).join(' '), size, width, safety, longWordOwnLine); if (!layout.fits || layout.lines > maxLines) break; end++; }
    if (end < words.length) {
      const candidates = [];
      for (let i = start; i < end; i++) {
        if (subtitleBoundaryAllowed(words, i + 1) && /[.!?…;:,]$/u.test(words[i])) candidates.push(i + 1);
        else if (subtitleBoundaryAllowed(words, i) && SUBTITLE_BREAK_WORDS.test(words[i])) candidates.push(i);
      }
      const useful = candidates.filter(at => at > start && at <= end);
      if (useful.length) end = useful.at(-1);
      else {
        const legal = [];
        for (let at = start + 1; at <= words.length; at++) if (subtitleBoundaryAllowed(words, at)) legal.push(at);
        end = legal.filter(at => at <= end).at(-1) || legal[0] || words.length;
      }
    }
    chunks.push(words.slice(start, end).join(' ')); start = end;
  }
  if (chunks.length > 1 && (chunks.at(-1).match(/\S+/gu) || []).length <= 1) {
    const previous = (chunks.at(-2).match(/\S+/gu) || []), last = (chunks.at(-1).match(/\S+/gu) || []), combined = [...previous, ...last];
    for (let move = 2; move < previous.length; move++) {
      const boundary = previous.length - move, left = combined.slice(0, boundary).join(' '), right = combined.slice(boundary).join(' ');
      if (subtitleBoundaryAllowed(combined, boundary) && subtitleLayoutAtSize(left, size, width, safety, longWordOwnLine).fits && subtitleLayoutAtSize(left, size, width, safety, longWordOwnLine).lines <= maxLines && subtitleLayoutAtSize(right, size, width, safety, longWordOwnLine).fits && subtitleLayoutAtSize(right, size, width, safety, longWordOwnLine).lines <= maxLines) {
        chunks.splice(-2, 2, left, right); break;
      }
    }
  }
  return chunks;
}

export function detectVideoNumbers(text) {
  const matches = String(text || '').match(/(?:[$€₴]|\bUSD\s*)?\d[\d,.\/-]*(?:\s?(?:%|percent|процент(?:а|ов|ы)?|відсот(?:ок|ки|ків)?|[€₴$]))?(?:\s?(?:года|року|year|секунд(?:а|ы)?|минут(?:а|ы)?|час(?:а|ов)?|заяв(?:ка|ки|ок)|раз(?:а|ы)?|разів|дня|дней|дні|hours?))?/giu) || [];
  return [...new Set(matches.map(x => x.trim()).filter(x => /\d/u.test(x)))];
}

// Concrete nouns used as visual anchors when a phrase has no number. Keep the
// returned text verbatim from the phrase so every callout can be audited.
const VISUAL_OBJECT_WORDS = new Set('сайт сайты чат чаты телефон смартфон экран ноутбук компьютер клавиатура мышь камера кнопка кнопки заявка заявки корзина письмо письма сообщение сообщения карточка карточки график графики таблица таблицы документ документы робот сервер серверы'.split(' '));
export function detectVideoObjects(text) {
  const words = String(text || '').match(/[\p{L}\p{N}]+/gu) || [];
  return [...new Set(words.filter(word => VISUAL_OBJECT_WORDS.has(word.toLocaleLowerCase())))];
}

/** Schedule keyword callouts no more often than the configured interval; number phrases share their chunk sequentially and may be closer together. */
export function scheduleVisualBeats(text, duration, interval = 2, options = {}) {
  const total = Math.max(0, Number(duration) || 0), every = n(interval, 2, 1.5, 4);
  if (!total || !String(text || '').trim()) return [];
  const chunks = splitSubtitleChunks(text, { size: n(options.size, 76, 56, 160), width: n(options.width, 820, 1, 1920), maxLines: 2 });
  const weights = chunks.map(chunk => Math.max(1, [...chunk].length)), weightTotal = weights.reduce((sum, value) => sum + value, 0);
  let cursor = 0;
  const beats = [];
  let lastCallout = -Infinity;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index], start = cursor, end = index === chunks.length - 1 ? total : cursor + total * weights[index] / weightTotal;
    cursor = end;
    const numbers = options.numberCallouts === false ? [] : detectVideoNumbers(chunk);
    const number = numbers[0] || '';
    const object = !number && options.keywordCallouts !== false
      ? (options.keyword && chunk.toLocaleLowerCase().includes(String(options.keyword).toLocaleLowerCase()) ? String(options.keyword) : detectVideoObjects(chunk)[0] || '') : '';
    const semantic = number || object;
    if (number) {
      const slot = (end - start) / numbers.length;
      const phraseDuration = Math.min(every, slot);
      numbers.forEach((phrase, phraseIndex) => {
        const phraseStart = start + slot * phraseIndex;
        beats.push({ start: phraseStart, end: Math.min(end, phraseStart + phraseDuration), type: 'number', text: phrase, chunk });
      });
      lastCallout = start;
    } else if (semantic && start - lastCallout >= every - .2) {
      beats.push({ start, end: Math.min(end, start + every), type: number ? 'number' : 'keyword', text: semantic, chunk });
      lastCallout = start;
    }
  }
  return beats.sort((a, b) => a.start - b.start);
}

/** Fit each longest word with horizontal padding first; reduce for height only when the padded plate exceeds its safe area. */
export function computeSubtitleAutoSize(text, { width = 1080, height = 1920, marginH, boxWidth, boxHeight, maxSize, minSize = MIN_SUBTITLE_AUTO_SIZE, padding = null, paddingX, paddingY } = {}) {
  const side = Math.min(Number(width) || 1080, Number(height) || 1920), frameWidth = Number(width) || 1080, frameHeight = Number(height) || 1920;
  const min = Math.max(MIN_SUBTITLE_AUTO_SIZE, Math.round(Number(minSize) || MIN_SUBTITLE_AUTO_SIZE));
  const max = Math.max(min, Math.min(160, Math.round(Number(maxSize) || side * SUBTITLE_AUTO_MAX_RATIO)));
  const horizontalMargin = Number.isFinite(Number(marginH)) && Number(marginH) > 0 ? Number(marginH) : frameWidth * 0.08;
  const defaultPad = Math.max(0, Number.isFinite(Number(padding)) ? Number(padding) : side * 0.04);
  const padX = Math.max(0, Number.isFinite(Number(paddingX)) ? Number(paddingX) : defaultPad);
  const padY = Math.max(0, Number.isFinite(Number(paddingY)) ? Number(paddingY) : defaultPad);
  const availableWidth = Math.max(1, Math.min(frameWidth - horizontalMargin * 2, Number(boxWidth) > 0 ? Number(boxWidth) : frameWidth - horizontalMargin * 2) - padX * 2);
  const availableHeight = Math.max(min * 1.09, (Number(boxHeight) > 0 ? Number(boxHeight) : frameHeight * 0.92) - padY * 2);
  let chosenSize = min, chosen = subtitleLayoutAtSize(text, min, availableWidth);
  for (let size = max; size >= min; size -= 2) {
    const layout = subtitleLayoutAtSize(text, size, availableWidth);
    if (layout.fits) { chosen = layout; chosenSize = size; break; }
  }
  let overflow = false;
  if (chosen.lines * chosenSize * 1.09 > availableHeight) {
    let found = false;
    for (let size = chosenSize - 2; size >= min; size -= 2) {
      const layout = subtitleLayoutAtSize(text, size, availableWidth);
      if (layout.fits && layout.lines * size * 1.09 <= availableHeight) { chosen = layout; chosenSize = size; found = true; break; }
    }
    // nothing fits the height: take the smallest size, the render page shrinks further if it must
    if (!found) { chosenSize = min; chosen = subtitleLayoutAtSize(text, min, availableWidth); overflow = chosen.lines * min * 1.09 > availableHeight; }
  }
  chosen.size = chosenSize;
  return { ...chosen, overflow, availableWidth, availableHeight, paddingX: padX, paddingY: padY, minSize: min };
}

export function sceneTextAnimation(scene, settings, index) {
  return index === 0 && !scene.use_embedded_audio && !(scene.keep_original_audio && !scene.audio_path)
    ? 'all' : scene.text_animation || settings.text_animation || 'all';
}

export function wrapSubtitleWords(text, maxWords = 12) {
  const limit = Math.max(2, Math.min(12, Number(maxWords) || 6));
  return String(text || '').split(/\r?\n/u).map(line => {
    const words = line.trim().split(/\s+/u).filter(Boolean), rows = [];
    for (let i = 0; i < words.length; i += limit) rows.push(words.slice(i, i + limit).join(' '));
    return rows.join('\n');
  }).join('\n');
}

export function longestSubtitleText(scenes = []) {
  return scenes.map(scene => String(scene?.text || '')).filter(Boolean)
    .sort((a, b) => [...b].length - [...a].length)[0] || '';
}

/** Runs in the render page: measure the phrase with the real font, keep the plate top fixed and fit its height to the text. */
export async function fitSubtitleText() {
  const el = document.querySelector('.pdx-subtitle-text[data-fit-fixed-size],.pdx-subtitle-text[data-fit-max]');
  if (!el) return null;
  const box = el.parentElement, { fitMax, fitMin, fitHeight, fitPad, fitFont } = el.dataset, max = Number(fitMax), min = Number(fitMin), pad = Number(fitPad), room = (Number(el.dataset.fitBaseHeight || fitHeight) - pad * 2) * 0.94;
  const text = el.dataset.fitText || el.innerText || el.textContent || '';
  const probe = document.createElement('div');
  probe.style.cssText = el.style.cssText;
  probe.style.position = 'fixed'; probe.style.visibility = 'hidden'; probe.style.left = '-100000px'; probe.style.top = '0';
  probe.style.width = `${el.clientWidth}px`; probe.style.height = 'auto'; probe.style.whiteSpace = 'pre-wrap'; probe.style.overflow = 'visible';
  const wordElements = [];
  // page.evaluate sends only this function to the page, so module helpers are not available here
  const wrapWords = (value, maxWords) => {
    const limit = Math.max(2, Math.min(12, Number(maxWords) || 6));
    return String(value || '').split(/\r?\n/u).map(line => {
      const words = line.trim().split(/\s+/u).filter(Boolean), rows = [];
      for (let i = 0; i < words.length; i += limit) rows.push(words.slice(i, i + limit).join(' '));
      return rows.join('\n');
    }).join('\n');
  };
  wrapWords(text, el.dataset.fitWords).split('\n').forEach((line, lineIndex) => {
    if (lineIndex) probe.appendChild(document.createElement('br'));
    line.trim().split(/\s+/u).filter(Boolean).forEach((word, wordIndex) => {
      if (wordIndex) probe.appendChild(document.createTextNode(' '));
      const span = document.createElement('span'); span.style.whiteSpace = 'nowrap'; span.textContent = word;
      probe.appendChild(span); wordElements.push(span);
    });
  });
  document.body.appendChild(probe);
  const fitsWidth = size => { probe.style.fontSize = `${size}px`; return wordElements.every(word => word.offsetWidth <= probe.clientWidth); };
  const fixedSize = Number(el.dataset.fitFixedSize) || 0, scale = Number(el.dataset.fitScale) || 1;
  if (fixedSize > 0) {
    // repeated calls measure from the style's own font, not from the face picked by the previous call
    el.dataset.fitFamily ||= el.style.fontFamily || ' ';
    el.style.fontFamily = el.dataset.fitFamily.trim(); probe.style.fontFamily = el.style.fontFamily;
  }
  const fitsTwoLines = size => {
    if (!fitsWidth(size)) return false;
    const lineHeight = (Number.parseFloat(probe.style.lineHeight) || 1.09) * size;
    const renderedHeight = probe.getBoundingClientRect?.().height || probe.scrollHeight;
    const renderedLines = Math.ceil(renderedHeight / lineHeight - 0.01);
    // offsetTop on an inline span can report only its first line box. Client
    // rects expose the actual rendered fragment for each word after wrapping.
    const lineTops = new Set(wordElements.flatMap(word => {
      const rects = word.getClientRects?.();
      if (rects?.length) return Array.from(rects, rect => Math.round(rect.top));
      const top = word.getBoundingClientRect?.().top ?? word.offsetTop;
      return [Math.round(Number(top) || 0)];
    }));
    return Math.max(lineTops.size, renderedLines) <= 2 && renderedHeight <= room;
  };
  const fitsSafeHeight = size => fitsTwoLines(size);
  const largest = (fitHeight, floor = min) => {
    for (let size = max; size > floor; size -= 2) if (fitHeight ? fitsSafeHeight(size) : fitsWidth(size)) return size;
    probe.style.fontSize = `${floor}px`;
    return floor;
  };
  // The plate top is fixed (owner 07.11): text starts at the same height in every video; the font shrinks when the phrase would pass the plate bottom.
  const size0 = largest(false);
  let size = fitsSafeHeight(size0) ? size0 : largest(true);
  // The per-style minimum is a readability target. If actual browser font
  // metrics still produce more than two lines, shrink further before capture.
  if (!fitsSafeHeight(size) && min > 56) size = largest(true, 56);
  // a long word caps the size: a condensed face keeps the letters large when it gains enough
  if (size < max * .75) {
    const family = el.style.fontFamily;
    await document.fonts.load(`700 ${size}px "${fitFont}"`, 'Яя').catch(() => []);
    el.style.fontFamily = `'${fitFont}',${family}`; probe.style.fontFamily = el.style.fontFamily;
    const narrowWidth = largest(false), narrow = fitsSafeHeight(narrowWidth) ? narrowWidth : largest(true);
    if (fitsSafeHeight(narrow) && narrow >= size * 1.08) size = narrow;
    else { el.style.fontFamily = family; probe.style.fontFamily = family; }
  }
  if (fixedSize > 0) {
    // «+50%» is measured against the size this phrase had before scaling. Words stay whole: a smaller size
    // when they do not fit; the text never grows past the safe height of the plate.
    const maxHeight = Number(fitHeight), target = Math.max(fixedSize, Math.round((scale > 1 ? size : fixedSize) * scale));
    // one face for the whole video: the condensed one, picked phrase by phrase, put a second font into single captions
    el.style.fontFamily = el.dataset.fitFamily.trim(); probe.style.fontFamily = el.style.fontFamily;
    const widestSize = () => { let at = target; while (at > 56 && !fitsWidth(at)) at -= 2; return Math.max(56, at); };
    let chunks = [];
    try { chunks = JSON.parse(el.dataset.fitChunks || '[]'); } catch { /* the measured text is enough */ }
    if (!chunks.length) chunks = [text];
    let chosen = widestSize();
    probe.style.whiteSpace = 'pre-wrap'; probe.style.overflowWrap = 'anywhere'; probe.style.wordBreak = 'normal';
    const measure = at => {
      probe.style.fontSize = `${at}px`;
      return Math.max(...chunks.map(chunk => { probe.textContent = chunk; return Number(probe.scrollHeight) || 0; }));
    };
    let textHeight = measure(chosen);
    while (textHeight + pad * 2 > maxHeight + 1 && chosen > 56) { chosen = Math.max(56, chosen - 2); textHeight = measure(chosen); }
    box.style.height = `${Math.min(maxHeight, Math.ceil(textHeight + pad * 2))}px`;
    el.style.fontSize = `${chosen}px`;
    document.body.removeChild(probe);
    return { size: chosen, overflow: textHeight + pad * 2 > maxHeight + 1, textHeight, maxHeight };
  }
  fitsWidth(size);
  probe.style.fontSize = `${size}px`;
  // The top edge stays where the style puts it; the plate only grows down, up to its configured bottom.
  box.style.height = `${Math.min(Number(fitHeight), Math.ceil(probe.scrollHeight + pad * 2))}px`;
  el.style.fontSize = `${size}px`;
  document.body.removeChild(probe);
  return size;
}

/**
 * Where the enlarged captions live in a vertical frame: the chest zone, under the face and above the player's caption; in 9:16 the
 * right edge also stays clear of the Shorts/Reels/TikTok buttons. One top for the whole video, as low as its longest phrase allows.
 * Explicit «top»/«center» positions, horizontal and square frames keep the place their style gives.
 */
export function subtitleZone(texts, s, width, height, fontScale = 1, band = null) {
  const sub = s?.subtitle || {};
  if (!(Number(fontScale) > 1) || height <= width || (sub.position || 'bottom') !== 'bottom') return null;
  const tall = height / width > 1.5, small = sub.mode === 'subtitle';
  const part = (key, usual) => tall && band?.[key] > 0 ? band[key] : usual;   // a sign on the character's chest moves the captions below it
  const highest = Math.round(height * part('highest', tall ? .44 : .5)), lowest = Math.round(height * part('lowest', tall ? .56 : .66)), bottom = Math.floor(height * part('bottom', tall ? .78 : .95));
  const left = n(small ? sub.offset_left : s.text_box_offset_left, 7.4, 0, 20), right = Math.max(tall ? 13.5 : 0, n(small ? sub.offset_right : s.text_box_offset_right, 7.4, 0, 20));
  const padX = Math.round(width * .041), padY = Math.round(width * .033), boxWidth = Math.max(width * .4, width * (1 - (left + right) / 100));
  const size = scaleSubtitleFontSizePx(sub.auto_size === false ? n(sub.pixel_size, 76, 56, 160) : MIN_SUBTITLE_AUTO_SIZE, fontScale);
  const room = Math.max(1, Math.floor((bottom - highest - padY * 2) / (size * 1.09)));
  const lines = Math.max(1, ...texts.map(text => Math.min(room, subtitleLayoutAtSize(text, size, boxWidth - padX * 2, .9, true).lines)));
  const top = Math.max(highest, Math.min(lowest, Math.floor(bottom - padY * 2 - lines * size * 1.09 - 1)));
  return { top, bottom, left, right, padX, padY };
}

/** Runs in the render page after the fit: the phrase is laid out once, the plate grows smoothly over the words already shown. */
export function growSubtitlePlate() {
  const el = document.querySelector('.pdx-subtitle-text[data-fit-fixed-size]');
  if (!el || document.querySelector('.pdx-subtitle-plate')) return 0;
  const box = el.parentElement, words = [...el.querySelectorAll('[data-word-at]')], total = Number(el.dataset.duration) || 0;
  if (!words.length || !(total > 0)) return 0;
  const frame = box.getBoundingClientRect(), area = el.getBoundingClientRect(), lineHeight = parseFloat(getComputedStyle(el).fontSize) * 1.09;
  const padX = area.left - frame.left, padY = area.top - frame.top, keys = [];
  let chunk = null, left = 0, right = 0, height = 0;
  const key = (at, size) => keys.push({ offset: Math.max(0, Math.min(1, at / total)), left: `${size[0]}px`, width: `${size[1] - size[0]}px`, height: `${size[2]}px` });
  let previousAt = 0;
  for (const word of words) {
    const at = Number(word.dataset.wordAt) || 0, rect = word.getBoundingClientRect(), before = [left, right, height], fresh = word.dataset.chunk !== chunk;
    const wordLeft = Math.max(0, rect.left - frame.left - padX), wordRight = Math.min(frame.width, rect.right - frame.left + padX);
    const line = Math.max(0, Math.round((rect.top + rect.height / 2 - area.top) / lineHeight - .5)), wordHeight = Math.min(frame.height, (line + 1) * lineHeight + padY * 2);
    if (fresh) { chunk = word.dataset.chunk; left = wordLeft; right = wordRight; height = wordHeight; }
    else { left = Math.min(left, wordLeft); right = Math.max(right, wordRight); height = Math.max(height, wordHeight); }
    if (keys.length && (left !== before[0] || right !== before[1] || height !== before[2])) key(fresh ? at : Math.max(previousAt, at - .18), before);
    key(at, [left, right, height]);
    previousAt = at;
  }
  key(total, [left, right, height]);
  const plate = document.createElement('div');
  plate.className = 'pdx-subtitle-plate';
  plate.style.cssText = `position:absolute;top:0;z-index:0;background:${box.style.background || box.style.backgroundColor};border-radius:${box.style.borderRadius}`;
  box.style.background = 'transparent'; el.style.zIndex = '1';
  box.prepend(plate);
  plate.animate(keys, { duration: total * 1000, fill: 'both', easing: 'linear' });
  return keys.length;
}

/** Fixed layout spans keep words stationary as they reveal, matching the plugin's full-text layout. */
export function subtitleHtml(scene, s, width, height, format, fitText = scene.text, { fontScale = 1, zone = subtitleZone([fitText], { ...s, subtitle: { ...(s.subtitle || {}), ...(scene.subtitle || {}) } }, width, height, fontScale) } = {}) {
  const sub = { ...(s.subtitle || {}), ...(scene.subtitle || {}) };
  if (!scene.text || sub.mode === "none") return "";
  const small = sub.mode === "subtitle", left = n(small ? sub.offset_left : s.text_box_offset_left, 7.4, 0, 20), right = zone?.right ?? n(small ? sub.offset_right : s.text_box_offset_right, 7.4, 0, 20);
  const top = n(small ? sub.offset_top : s.text_box_offset_top, 8.3, 0, 35), bottom = n(small ? sub.offset_bottom : s.text_box_offset_bottom, 16.7, 0, 35);
  const x = Math.round(width * left / 100), w = Math.max(width * .4, width * (1 - (left + right) / 100));
  const h = small ? height * (format === "16:9" ? .2 : .17) : Math.max(height * .35, height * (1 - (top + bottom) / 100));
  const y = zone ? zone.top : small ? sub.position === "top" ? height * top / 100 : sub.position === "center" ? (height-h)/2 : height * (1-bottom/100)-h : height * top / 100;
  const highlights = new Set((scene.highlighted_tokens || []).map(x => String(x).toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu,"")));
  const indexes = new Set(scene.highlighted_words || []), mode = scene.text_animation || s.text_animation || "all";
  const visual = s.visual_pacing || {}, pacingEnabled = (visual.preset || 'off') !== 'off';
  const padX = zone?.padX ?? Math.round(width * (small ? .05 : .051)), padY = zone?.padY ?? Math.round(Math.min(width,height) * .04);
  const fit = sub.auto_size !== false, fixedScale = Number(fontScale) > 1;
  const subtitleSize = sub.auto_size === false ? n(sub.pixel_size, 76, 56, 160) : Math.min(Math.round(Math.min(width,height)*SUBTITLE_AUTO_MAX_RATIO), n(sub.pixel_size, 96, 56, 160));
  const minimumReadableSize = Math.max(MIN_SUBTITLE_AUTO_SIZE, Math.ceil(subtitleSize * .8));
  // Estimate at the requested render size. The browser may shrink afterward,
  // but splitting at the lower readability target underestimates wrap width.
  const chunkingSize = subtitleSize, maxSize = fit ? Math.round(Math.min(width,height)*SUBTITLE_AUTO_MAX_RATIO) : subtitleSize;
  const fitHeight = Math.round(h), fitLimit = zone ? zone.bottom - y : fixedScale && height > width
    ? Math.round(Math.min(height * .96 - y, Math.max(scaleSubtitleFontSizePx(fit ? MIN_SUBTITLE_AUTO_SIZE : subtitleSize, fontScale) * 1.09 * 2 + padY * 2, height * .72 - y)))
    : Math.max(fitHeight, Math.round(height * .96 - y));
  const baseSize = fit ? computeSubtitleAutoSize(fitText, { width, height, boxWidth: w, boxHeight: fitHeight, maxSize, minSize: minimumReadableSize, paddingX: padX, paddingY: padY }).size : subtitleSize;
  // Auto size: the sentence starts from the readable floor ×1.5; the render page raises a short phrase to 1.5× the size it had.
  const fixedSize = fixedScale ? scaleSubtitleFontSizePx(fit ? MIN_SUBTITLE_AUTO_SIZE : baseSize, fontScale) : 0;
  const fixedMaxLines = fixedScale ? Math.max(2, Math.min(SCALED_SUBTITLE_MAX_LINES, Math.floor((fitLimit - padY * 2) / (fixedSize * 1.09)))) : 2;
  const sequenceChunks = pacingEnabled || fixedScale;
  const split = maxLines => splitSubtitleChunks(scene.text, { size: fixedScale ? fixedSize : chunkingSize, width: Math.max(1,w-padX*2), maxLines, safety: 0.9, longWordOwnLine: fixedScale });
  let chunks = sequenceChunks ? split(fixedMaxLines) : [String(scene.text)];
  if (fixedScale && chunks.length > 1) {
    // even parts instead of a full plate followed by one leftover word
    const lines = subtitleLayoutAtSize(scene.text, fixedSize, Math.max(1,w-padX*2), .9, true).lines;
    for (let limit = Math.max(2, Math.ceil(lines / chunks.length)); limit < fixedMaxLines; limit++) {
      const even = split(limit);
      if (even.length <= chunks.length) { chunks = even; break; }
    }
  }
  const wrapAsTimedChunk = pacingEnabled || (fixedScale && chunks.length > 1);
  const chunkFitText = chunks.reduce((longest, chunk) => [...chunk].length > [...longest].length ? chunk : longest, '');
  const weights = chunks.map(chunk => Math.max(1,[...chunk].length)), totalWeight = weights.reduce((a,b)=>a+b,0), total = n(scene.duration,4,.1,60);
  const subtitleDelay = Math.min(total, Math.max(0, Number(scene.subtitle_delay) || 0));
  const captionDuration = Math.max(0, total - subtitleDelay);
  let cursor = subtitleDelay, globalWord = 0;
  const chunkMarkup = chunks.map((chunk, chunkIndex) => {
    const delay = cursor, chunkDuration = captionDuration * weights[chunkIndex] / totalWeight; cursor += chunkDuration;
    const contentWords = chunk.match(/[\p{L}\p{N}]+/gu) || [];
    const autoHighlight = (pacingEnabled || sub.auto_highlight_words === true) ? contentWords.find(word => detectVideoNumbers(word).length)
      || detectVideoObjects(chunk)[0]
      || contentWords.filter(word => !/^(?:и|а|но|или|что|чтобы|когда|если|на|в|к|с|за|по|из|от|для|and|but|or|the|a|an|to|in|on|of|for|is|are)$/iu.test(word)).sort((a,b)=>[...b].length-[...a].length)[0] : '';
    const chunkHighlights = new Set([...highlights, autoHighlight].filter(Boolean).map(word=>String(word).toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu,'')));
    // the enlarged line holds fewer than six words: forced breaks would only leave orphans, the page wraps the phrase itself
    const lineWords = fixedScale && Number(sub.max_words_per_line ?? 12) >= 6 ? 0 : sub.max_words_per_line ?? 12;
    const words = ((lineWords ? wrapSubtitleWords(chunk, lineWords) : chunk).match(/\S+|\n/g) || []), revealStepCount = mode === "letters" ? Math.max(1, words.reduce((count, word) => count + (word === '\n' ? 0 : [...word].length), 0)) : Math.max(1, words.filter(word => word !== '\n').length); let revealIndex = 0;
    const spans = words.map(word => {
      if (word === '\n') return '<br>';
      const wi = globalWord++, color = chunkHighlights.has(word.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu,"")) || indexes.has(wi) ? hex(sub.highlight_color,"#ffc400") : hex(sub.text_color,"#ffffff");
      const units = mode === "letters" ? [...word] : [word];
      const wordAt = delay + (mode === 'all' || pacingEnabled ? 0 : revealIndex * Math.max(.04,chunkDuration*.8/revealStepCount));
      return `<span${fixedScale ? ` data-word-at="${wordAt.toFixed(3)}" data-chunk="${chunkIndex}"` : ''} style="${pacingEnabled && !fixedScale?'white-space:nowrap;overflow-wrap:normal':'white-space:normal;overflow-wrap:anywhere'};color:${color}">${units.map(unit => { const revealDelay = (mode === 'all' ? 0 : fixedScale ? delay : 0) + revealIndex++ * Math.max(.04,chunkDuration*.8/revealStepCount); return `<span style="${mode === "all" || pacingEnabled ? "" : `animation:reveal 1ms ${(fixedScale ? revealDelay - .002 : revealDelay).toFixed(3)}s step-end both;`}">${esc(unit)}</span>`; }).join("")}</span>`;
    }).join(" ");
    return wrapAsTimedChunk ? `<span class="pdx-caption-chunk" style="position:absolute;inset:0;width:100%;opacity:0;animation:captionChunk ${chunkDuration.toFixed(3)}s linear ${delay.toFixed(3)}s forwards">${spans}</span>` : spans;
  }).join('');
  const font = String(sub.font || "Arial").replace(/[^\p{L}\d -]/gu, "");
  const minSize = fixedScale ? fixedSize : minimumReadableSize, measuredText = pacingEnabled ? chunkFitText : fitText;
  const size = fixedScale ? fixedSize : fit ? computeSubtitleAutoSize(measuredText, { width, height, boxWidth: w, boxHeight: fitHeight, maxSize, minSize, paddingX: padX, paddingY: padY }).size
    : sub.pixel_size ? n(sub.pixel_size,96,MIN_SUBTITLE_AUTO_SIZE,160) : n(scene.text_size ?? sub.size, 24, 17, 35) * 4;
  const fitAttrs = fixedScale ? ` data-fit-max="${fit ? maxSize : size}" data-fit-min="${fit ? minimumReadableSize : size}" data-fit-fixed-size="${size}" data-fit-base-height="${Math.max(fitHeight, Math.round(height * .96 - y))}" data-duration="${total.toFixed(3)}" data-fit-scale="${fit ? Number(fontScale) : 1}" data-fit-chunks="${esc(JSON.stringify(chunks))}" data-fit-height="${fitLimit}" data-fit-pad="${padY}" data-fit-font="Roboto Condensed" data-fit-words="${n(sub.max_words_per_line,12,2,12)}" data-fit-text="${esc(measuredText)}"` : fit ? ` data-fit-max="${maxSize}" data-fit-min="${minSize}" data-fit-height="${fitLimit}" data-fit-pad="${padY}" data-fit-font="Roboto Condensed" data-fit-words="${n(sub.max_words_per_line,12,2,12)}" data-fit-text="${esc(measuredText)}"` : '';
  const fontImport = `${GOOGLE_FONT_FAMILIES.includes(font) ? `@import url('${getGoogleFontUrl(font)}');` : ''}${fit ? "@import url('https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@700&display=swap');" : ''}`;
  const beats = pacingEnabled ? scheduleVisualBeats(scene.text,captionDuration,visual.interval,{numberCallouts:visual.number_callouts!==false,keywordCallouts:visual.object_cutaways!==false,keyword:scene.highlighted_tokens?.[0],size:subtitleSize,width:Math.max(1,w-padX*2)}).map(beat=>({...beat,start:beat.start+subtitleDelay,end:beat.end+subtitleDelay})) : [];
  const picture = /^data:image\/(?:jpeg|png|webp);base64,/u.test(String(scene.visual_asset_data || '')) ? `<img class="pdx-zoom-punch" src="${scene.visual_asset_data}" alt="" style="display:block;width:100%;height:100%;object-fit:cover">` : '';
  const callouts = beats.map(beat => `<div class="pdx-visual-beat" data-kind="${beat.type}" data-start="${beat.start.toFixed(3)}" data-end="${beat.end.toFixed(3)}"${beat.type === 'number' ? ` data-number="${esc(beat.text)}"` : ''} style="animation:beatPop ${(beat.end-beat.start).toFixed(3)}s ease-out ${beat.start.toFixed(3)}s both">${beat.type === 'keyword' && picture ? picture : `<span>${esc(beat.text)}</span>`}</div>`).join('');
  const zoomCutawayCss = picture ? '<style>.pdx-subtitle{z-index:2}.pdx-visual-beat[data-kind="keyword"]{left:0;right:0;top:0;width:100%;height:100%;border:0;border-radius:0;background:transparent;box-shadow:none;z-index:1}.pdx-visual-beat .pdx-zoom-punch{transform:scale(1.8)}</style>' : '';
  const [boxR, boxG, boxB] = hex(sub.box_color, '#000000').slice(1).match(/../gu).map(part => parseInt(part, 16));
  const boxBackground = `rgba(${boxR},${boxG},${boxB},${n(sub.box_opacity,.65,0,1)})`;
  return `<style>${fontImport}@keyframes reveal{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:translateY(0)}}@keyframes captionChunk{0%,99.8%{opacity:1}100%{opacity:0}}@keyframes beatPop{0%{opacity:0;transform:scale(.96)}8%,92%{opacity:1;transform:scale(1)}100%{opacity:0;transform:scale(.98)}}${subtitleDelay ? "@keyframes subtitleEntry{from{opacity:0}to{opacity:1}}" : ""}</style><div class="pdx-subtitle" style="position:absolute;box-sizing:border-box;left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${width*(small?.03:.037)}px;background:${boxBackground};padding:${padY}px ${padX}px;display:flex;align-items:flex-start;overflow:hidden${subtitleDelay ? `;animation:subtitleEntry 1ms ${subtitleDelay}s step-end both` : ""}"><div class="pdx-subtitle-text"${fitAttrs} style="position:relative;width:100%;font-family:'${font}',Arial,sans-serif;font-size:${size}px;font-weight:800;line-height:1.09;text-align:${small?"center":["left","right","center"].includes(scene.text_align || sub.text_align)?scene.text_align || sub.text_align:"left"};-webkit-text-stroke:${Math.max(1,n(sub.outline,3,0,12))}px #000;text-shadow:2px 2px 2px #0008">${chunkMarkup}</div></div>${callouts ? `<div class="pdx-beat-layer" style="position:absolute;inset:0;pointer-events:none">${callouts}</div><style>.pdx-visual-beat{position:absolute;left:31%;right:31%;top:34%;height:25%;border:4px solid #fff;border-radius:28px;overflow:hidden;background:#071018;box-shadow:0 8px 32px #000c;display:flex;align-items:center;justify-content:center}.pdx-visual-beat .pdx-zoom-punch{transform:scale(1.8)}.pdx-visual-beat[data-kind="number"]{left:8%;right:8%;top:38%;height:auto;min-height:12%;border:0;background:transparent;overflow:visible;font-size:${Math.round(Math.min(width,height)*.14)}px;font-weight:900;color:${hex(sub.highlight_color,'#ffc400')};-webkit-text-stroke:2px #111;text-shadow:0 6px 18px #000;line-height:1.05}</style>` : ''}${zoomCutawayCss}`;
}
