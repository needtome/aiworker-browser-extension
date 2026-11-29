// Ported from owner-supplied PDX Video Studio title renderer. Browser/process discovery intentionally belongs to AI Worker.
// ── seeded deterministic RNG ──────────────────────────────────────────────────
function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}
function makeLcg(seed) {
  let s = seed >>> 0;
  return function () {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ── Google Fonts catalogue ────────────────────────────────────────────────────
export const GOOGLE_FONT_FAMILIES = [
  'Noto Sans', 'Manrope', 'Rubik',
  'Great Vibes', 'Dancing Script', 'Pacifico', 'Sacramento', 'Lobster',
  'Satisfy', 'Allura', 'Pinyon Script', 'Italianno', 'Alex Brush',
  'Cookie', 'Marck Script', 'Caveat', 'Courgette', 'Kaushan Script',
  'Cinzel Decorative', 'Comfortaa', 'Playfair Display', 'Cormorant Garamond',
  'Libre Baskerville',
];

// Script-like fonts that render better at weight 400
const FONT_WEIGHT_MAP = {
  'Great Vibes': 400, 'Sacramento': 400, 'Allura': 400, 'Pinyon Script': 400,
  'Italianno': 400, 'Alex Brush': 400, 'Cookie': 400, 'Marck Script': 400,
  'Satisfy': 400, 'Dancing Script': 700, 'Cormorant Garamond': 600,
};

export function getGoogleFontUrl(family) {
  const apiName = encodeURIComponent(family).replace(/%20/g, '+');
  return `https://fonts.googleapis.com/css2?family=${apiName}:wght@400;700&display=swap`;
}

function getFontWeight(family) {
  return FONT_WEIGHT_MAP[family] || 700;
}

// ── particle/animation systems ────────────────────────────────────────────────
function buildParticlesHtml(animation, width, height, rng, offsetTop) {
  const W = width;
  const H = height;
  // Clamp offsetTop to 0-90 with default 35
  const ot = Math.max(0, Math.min(90, typeof offsetTop === 'number' ? offsetTop : 35));
  let keyframes = '';
  let particles = '';

  if (animation === 'hearts') {
    keyframes = `
@keyframes pdx-heart-float {
  0%   { transform: translateY(0) scale(var(--s)) rotate(var(--r)); opacity: 0; }
  10%  { opacity: 1; }
  80%  { opacity: 0.85; }
  100% { transform: translateY(calc(var(--d) * -1px)) scale(var(--s)) rotate(calc(var(--r) + 25deg)); opacity: 0; }
}`;
    for (let i = 0; i < 28; i++) {
      const x    = rng() * 100;
      const sy   = Math.min(92, ot + 5 + rng() * 40);  // start below title, float upward
      const sz   = (0.9 + rng() * 1.9).toFixed(2);
      const dur  = (1.8 + rng() * 2.1).toFixed(2);
      const del  = (rng() * 3.5).toFixed(2);
      const dist = (180 + rng() * 420).toFixed(0);
      const rot  = (-22 + rng() * 44).toFixed(1);
      const hue  = (338 + rng() * 32).toFixed(0);
      particles += `<div data-anim="pdx-heart-float" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${sy.toFixed(1)}%;font-size:${sz}em;line-height:1;color:hsl(${hue},88%,58%);pointer-events:none;--s:${sz};--r:${rot}deg;--d:${dist};animation:pdx-heart-float ${dur}s ease-in-out -${del}s infinite;">❤</div>`;
    }

  } else if (animation === 'sparkles') {
    keyframes = `
@keyframes pdx-sparkle {
  0%   { transform: scale(0) rotate(0deg); opacity: 0; }
  28%  { transform: scale(var(--s)) rotate(45deg); opacity: 1; }
  62%  { transform: scale(calc(var(--s) * 1.18)) rotate(90deg); opacity: 0.7; }
  100% { transform: scale(0) rotate(180deg); opacity: 0; }
}`;
    const chars = ['✦', '✧', '✨', '⭐', '★', '✸', '✹', '✺'];
    for (let i = 0; i < 26; i++) {
      const x   = rng() * 100;
      const y   = Math.max(2, Math.min(92, ot - 12 + rng() * 40));  // cluster around title
      const sz  = (0.8 + rng() * 1.7).toFixed(2);
      const dur = (1.1 + rng() * 1.9).toFixed(2);
      const del = (rng() * 3.2).toFixed(2);
      const ch  = chars[Math.floor(rng() * chars.length)];
      const hue = (38 + rng() * 42).toFixed(0);
      particles += `<div data-anim="pdx-sparkle" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${y.toFixed(1)}%;font-size:${sz}em;line-height:1;color:hsl(${hue},100%,66%);pointer-events:none;--s:${sz};animation:pdx-sparkle ${dur}s ease-in-out -${del}s infinite;">${ch}</div>`;
    }

  } else if (animation === 'glitter') {
    keyframes = `
@keyframes pdx-glitter {
  0%   { opacity: 0; transform: scale(0.3) rotate(0deg); }
  22%  { opacity: 1; transform: scale(1) rotate(45deg); }
  78%  { opacity: 0.55; transform: scale(0.85) rotate(90deg); }
  100% { opacity: 0; transform: scale(0.3) rotate(180deg); }
}`;
    for (let i = 0; i < 55; i++) {
      const x   = rng() * 100;
      const y   = Math.max(2, Math.min(92, ot - 12 + rng() * 40));  // cluster around title
      const sz  = (4 + rng() * 9).toFixed(0);
      const dur = (0.55 + rng() * 1.1).toFixed(2);
      const del = (rng() * 2.2).toFixed(2);
      const hue = (32 + rng() * 55).toFixed(0);
      const sat = (82 + rng() * 18).toFixed(0);
      const lit = (58 + rng() * 28).toFixed(0);
      particles += `<div data-anim="pdx-glitter" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${y.toFixed(1)}%;width:${sz}px;height:${sz}px;border-radius:50%;background:hsl(${hue},${sat}%,${lit}%);pointer-events:none;animation:pdx-glitter ${dur}s ease-in-out -${del}s infinite;"></div>`;
    }

  } else if (animation === 'petals') {
    keyframes = `
@keyframes pdx-petal {
  0%   { transform: translateY(0) translateX(0) rotate(0deg); opacity: 0; }
  6%   { opacity: 1; }
  92%  { opacity: 0.75; }
  100% { transform: translateY(calc(var(--d) * 1px)) translateX(calc(var(--sw) * 1px)) rotate(calc(var(--r) * 1deg)); opacity: 0; }
}`;
    const chars = ['🌸', '❀', '✿', '🌺', '🌹'];
    for (let i = 0; i < 26; i++) {
      const x   = rng() * 100;
      const sy  = Math.max(-8, ot - 22 + rng() * 20).toFixed(1);  // start above/at title, fall through it
      const sz  = (0.85 + rng() * 1.4).toFixed(2);
      const dur = (2.4 + rng() * 2.8).toFixed(2);
      const del = (rng() * 4.5).toFixed(2);
      const d   = (380 + rng() * 640).toFixed(0);
      const sw  = (-90 + rng() * 180).toFixed(0);
      const r   = (80 + rng() * 560).toFixed(0);
      const ch  = chars[Math.floor(rng() * chars.length)];
      particles += `<div data-anim="pdx-petal" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${sy}%;font-size:${sz}em;line-height:1;pointer-events:none;--d:${d};--sw:${sw};--r:${r};animation:pdx-petal ${dur}s ease-in -${del}s infinite;">${ch}</div>`;
    }

  } else if (animation === 'stars') {
    keyframes = `
@keyframes pdx-star-twinkle {
  0%   { opacity: 0; transform: scale(0.4) rotate(0deg); }
  28%  { opacity: 1; transform: scale(1) rotate(72deg); }
  58%  { opacity: 0.35; transform: scale(0.75) rotate(144deg); }
  78%  { opacity: 0.95; transform: scale(1.12) rotate(216deg); }
  100% { opacity: 0; transform: scale(0.4) rotate(360deg); }
}`;
    const chars = ['★', '☆', '✦', '✧', '⭐', '✨', '✸'];
    for (let i = 0; i < 26; i++) {
      const x   = rng() * 100;
      const y   = Math.max(2, Math.min(92, ot - 12 + rng() * 40));  // cluster around title
      const sz  = (0.7 + rng() * 1.9).toFixed(2);
      const dur = (1.3 + rng() * 2.1).toFixed(2);
      const del = (rng() * 3.5).toFixed(2);
      const ch  = chars[Math.floor(rng() * chars.length)];
      const hue = (42 + rng() * 22).toFixed(0);
      const sat = (88 + rng() * 12).toFixed(0);
      particles += `<div data-anim="pdx-star-twinkle" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${y.toFixed(1)}%;font-size:${sz}em;line-height:1;color:hsl(${hue},${sat}%,66%);pointer-events:none;animation:pdx-star-twinkle ${dur}s ease-in-out -${del}s infinite;">${ch}</div>`;
    }

  } else if (animation === 'bubbles') {
    keyframes = `
@keyframes pdx-bubble {
  0%   { transform: translateY(0) scale(var(--s)); opacity: 0; }
  12%  { opacity: 0.68; }
  88%  { opacity: 0.38; }
  100% { transform: translateY(calc(var(--d) * -1px)) scale(calc(var(--s) * 0.78)); opacity: 0; }
}`;
    for (let i = 0; i < 22; i++) {
      const x   = rng() * 100;
      const sy  = Math.min(92, ot + 8 + rng() * 38).toFixed(1);  // start below title, float up
      const sz  = (10 + rng() * 28).toFixed(0);
      const dur = (2.2 + rng() * 3.2).toFixed(2);
      const del = (rng() * 4.5).toFixed(2);
      const d   = (280 + rng() * 520).toFixed(0);
      const s   = (parseInt(sz) / 16).toFixed(2);
      const hue = (192 + rng() * 58).toFixed(0);
      const a   = (0.28 + rng() * 0.32).toFixed(2);
      const ab  = (parseFloat(a) * 0.38).toFixed(2);
      particles += `<div data-anim="pdx-bubble" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${sy}%;width:${sz}px;height:${sz}px;border-radius:50%;border:2px solid hsla(${hue},78%,72%,${a});background:hsla(${hue},68%,82%,${ab});pointer-events:none;--s:${s};--d:${d};animation:pdx-bubble ${dur}s ease-in -${del}s infinite;"></div>`;
    }

  } else if (animation === 'snow') {
    keyframes = `
@keyframes pdx-snow {
  0%   { transform: translateY(0) translateX(0) rotate(0deg); opacity: 0; }
  6%   { opacity: 0.92; }
  94%  { opacity: 0.72; }
  100% { transform: translateY(calc(var(--d) * 1px)) translateX(calc(var(--sw) * 1px)) rotate(calc(var(--r) * 1deg)); opacity: 0; }
}`;
    const chars = ['❄', '❅', '❆', '✦', '✧'];
    for (let i = 0; i < 42; i++) {
      const x   = rng() * 100;
      const sy  = Math.max(-8, ot - 20 + rng() * 16).toFixed(1);  // start above/at title, fall through it
      const sz  = (0.75 + rng() * 1.25).toFixed(2);
      const dur = (3.2 + rng() * 3.4).toFixed(2);
      const del = (rng() * 5.5).toFixed(2);
      const d   = (520 + rng() * 720).toFixed(0);
      const sw  = (-65 + rng() * 130).toFixed(0);
      const r   = (180 + rng() * 380).toFixed(0);
      const ch  = chars[Math.floor(rng() * chars.length)];
      const lit = (72 + rng() * 22).toFixed(0);
      particles += `<div data-anim="pdx-snow" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${sy}%;font-size:${sz}em;line-height:1;color:hsl(212,48%,${lit}%);pointer-events:none;--d:${d};--sw:${sw};--r:${r};animation:pdx-snow ${dur}s linear -${del}s infinite;">${ch}</div>`;
    }

  } else if (animation === 'glow') {
    // Glow uses radial orbs + text gets a glow filter via the text-wrap
    keyframes = `
@keyframes pdx-glow-pulse {
  0%,100% { opacity: 0.18; transform: scale(0.88); }
  50%     { opacity: 0.72; transform: scale(1.06); }
}
@keyframes pdx-glow-orb {
  0%   { opacity: 0; transform: scale(0) translateY(0); }
  28%  { opacity: 0.62; transform: scale(1) translateY(-22px); }
  68%  { opacity: 0.38; transform: scale(1.12) translateY(-44px); }
  100% { opacity: 0; transform: scale(0) translateY(-88px); }
}
@keyframes pdx-text-glow {
  0%,100% { filter: drop-shadow(0 0 8px rgba(255,210,60,0.55)) drop-shadow(0 0 18px rgba(255,160,30,0.35)); }
  50%     { filter: drop-shadow(0 0 18px rgba(255,230,80,0.95)) drop-shadow(0 0 38px rgba(255,180,50,0.75)) drop-shadow(0 0 55px rgba(255,130,20,0.5)); }
}`;
    // central glow backdrop — anchored near title
    particles += `<div data-anim="pdx-glow-pulse" data-dur="2.2" style="position:absolute;left:50%;top:${ot}%;transform:translate(-50%,-50%);width:${Math.round(W * 0.72)}px;height:${Math.round(H * 0.36)}px;border-radius:50%;background:radial-gradient(ellipse,rgba(255,215,80,0.22) 0%,rgba(255,140,40,0.09) 50%,transparent 70%);pointer-events:none;animation:pdx-glow-pulse 2.2s ease-in-out -0.6s infinite;"></div>`;
    for (let i = 0; i < 14; i++) {
      const x   = (18 + rng() * 64).toFixed(1);
      const y   = Math.max(2, Math.min(92, ot - 12 + rng() * 40)).toFixed(1);  // around title
      const sz  = (22 + rng() * 64).toFixed(0);
      const dur = (1.4 + rng() * 2.1).toFixed(2);
      const del = (rng() * 3.2).toFixed(2);
      const hue = (28 + rng() * 64).toFixed(0);
      particles += `<div data-anim="pdx-glow-orb" data-dur="${dur}" style="position:absolute;left:${x}%;top:${y}%;width:${sz}px;height:${sz}px;border-radius:50%;background:radial-gradient(circle,hsla(${hue},100%,72%,0.48) 0%,transparent 72%);pointer-events:none;animation:pdx-glow-orb ${dur}s ease-in-out -${del}s infinite;"></div>`;
    }

  } else if (animation === 'bounce') {
    keyframes = `
@keyframes pdx-bounce-p {
  0%   { transform: translateY(0) scale(var(--s)); opacity: 0; }
  14%  { opacity: 1; }
  38%  { transform: translateY(calc(var(--h) * -1px)) scale(calc(var(--s) * 1.12)); }
  58%  { transform: translateY(calc(var(--h) * -0.38px)) scale(var(--s)); }
  78%  { transform: translateY(calc(var(--h) * -0.68px)) scale(calc(var(--s) * 0.94)); }
  88%  { opacity: 0.82; }
  100% { transform: translateY(0) scale(var(--s)); opacity: 0; }
}`;
    const chars = ['●', '○', '◦', '•'];
    for (let i = 0; i < 26; i++) {
      const x   = rng() * 100;
      const y   = Math.max(2, Math.min(92, ot - 10 + rng() * 38)).toFixed(1);  // around title
      const sz  = (0.65 + rng() * 1.22).toFixed(2);
      const dur = (0.95 + rng() * 1.55).toFixed(2);
      const del = (rng() * 2.8).toFixed(2);
      const h   = (38 + rng() * 128).toFixed(0);
      const ch  = chars[Math.floor(rng() * chars.length)];
      const hue = (rng() * 360).toFixed(0);
      const sat = (72 + rng() * 28).toFixed(0);
      particles += `<div data-anim="pdx-bounce-p" data-dur="${dur}" style="position:absolute;left:${x.toFixed(1)}%;top:${y}%;font-size:${sz}em;line-height:1;color:hsl(${hue},${sat}%,62%);pointer-events:none;--s:${sz};--h:${h};animation:pdx-bounce-p ${dur}s ease-in-out -${del}s infinite;">${ch}</div>`;
    }
  }

  return { keyframes, particles };
}

// ── text line wrapping (rough estimate for custom fonts) ─────────────────────
function estimateCharWidth(fontFamily, fontSize) {
  const scriptFonts = new Set(['Great Vibes', 'Sacramento', 'Allura', 'Pinyon Script',
    'Italianno', 'Alex Brush', 'Cookie', 'Marck Script', 'Satisfy']);
  return fontSize * (scriptFonts.has(fontFamily) ? 0.44 : 0.56);
}

function buildTextLines(text, fontSize, maxWidth, fontFamily) {
  const lines = [];
  for (const rawPara of text.split('\n')) {
    const para = rawPara.trim();
    if (!para) continue;
    const words = para.split(/\s+/).filter(Boolean);
    let current = '';
    let currentW = 0;
    const charW = estimateCharWidth(fontFamily, fontSize);
    for (const word of words) {
      const probe = current ? `${current} ${word}` : word;
      const probeW = [...probe].length * charW;
      if (!current || probeW <= maxWidth) {
        current = probe;
        currentW = probeW;
      } else {
        if (current) lines.push(current);
        current = word;
        currentW = [...word].length * charW;
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

/** Fit complete title words into a bounded line count by wrapping and shrinking, never slicing text. */
export function fitTitleLayout(text, fontSize, maxWidth, fontFamily = '', maxLines = 4) {
  const targetLines = Math.max(1, Number(maxLines) || 4);
  let size = Math.max(0.1, Number(fontSize) || 1);
  let lines = [];
  for (let attempt = 0; attempt < 48; attempt++) {
    lines = buildTextLines(String(text ?? ''), size, maxWidth, fontFamily);
    const maxLineWidth = Math.max(0, ...lines.map(line => [...line].length * estimateCharWidth(fontFamily, size)));
    const widthRatio = maxLineWidth / Math.max(1, maxWidth);
    const heightRatio = lines.length / targetLines;
    if (widthRatio <= 1 && heightRatio <= 1) break;
    const ratio = Math.max(widthRatio, heightRatio);
    size = Math.max(0.1, size * Math.min(0.9, 0.96 / ratio));
  }
  return { lines, fontSize: size };
}

// ── HTML page builder ────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildOverlayHtml(opts) {
  opts = { ...opts, fontFamily: GOOGLE_FONT_FAMILIES.includes(opts.fontFamily) ? opts.fontFamily : "" };
  const {
    text, width, height, fontSize, fontFamily, curve, offsetTop,
    textColor, strokeColor, strokeWidth, animation, textEffect,
  } = opts;

  const rng = makeLcg(hashStr((text || '') + (animation || '') + (textEffect || '') + (fontFamily || '')));
  const { keyframes, particles } = animation
    ? buildParticlesHtml(animation, width, height, rng, offsetTop)
    : { keyframes: '', particles: '' };

  const isGoogle = GOOGLE_FONT_FAMILIES.includes(fontFamily);
  const fontImport = isGoogle
    ? `@import url('${getGoogleFontUrl(fontFamily)}');`
    : '';
  const fontWeight = getFontWeight(fontFamily || '');
  const ff = fontFamily ? `'${fontFamily}', cursive, sans-serif` : 'Arial, sans-serif';
  const maxW = Math.round(width * 0.82);

  const cleanText = String(text || '')
    .replace(/\+/g, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\s*<break time="200ms"\/>\s*/gi, ' ')
    .split('\n').map(l => l.replace(/\s+([,.!?;:])/g, '$1').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();

  const titleLayout = fitTitleLayout(cleanText, fontSize, maxW, fontFamily || '', 4);
  const lines = titleLayout.lines;
  const fittedFontSize = titleLayout.fontSize;
  const lineCount = lines.length;
  const centerIndex = lineCount > 1 ? (lineCount - 1) / 2 : 0;
  const curveRatio = Math.max(0, Math.min(100, curve || 0)) / 100;

  // Detect active text effects up front (used both in line loop and wrapper section)
  const effectiveGlow        = textEffect === 'glow'       || animation === 'glow';
  const effectiveBounce      = textEffect === 'bounce'     || animation === 'bounce';
  const effectiveWave        = textEffect === 'wave';
  const effectiveRainbow     = textEffect === 'rainbow';
  const effectiveShake       = textEffect === 'shake';
  const effectiveTypewriter  = textEffect === 'typewriter';
  const effectiveHearts      = textEffect === 'hearts';

  // typewriter: one-shot handled via seekAllToTime special case (pdx-typewriter-once)

  let textHtml = '';
  let cursorY = Math.round(height * ((offsetTop || 0) / 100));
  let globalCharIdx = 0; // for wave stagger across all lines
  const waveAmp = Math.round(fittedFontSize * 0.32);

  for (let i = 0; i < lines.length; i++) {
    const dist = centerIndex > 0 ? Math.abs(i - centerIndex) / centerIndex : 0;
    let lineScale = 1 - curveRatio * 0.58 * dist;
    lineScale = Math.max(0.58, lineScale);
    const lfs = Math.max(1, Math.round(fittedFontSize * lineScale));
    const lsw = Math.max(0, Math.round((strokeWidth || 0) * Math.max(0.5, lineScale)));

    // Build stroke shadow (multiple offsets for thick text outline)
    let shadow = '';
    if (lsw > 0) {
      const sc = strokeColor || '#000000';
      const sArr = [];
      const sw = Math.min(lsw, 6); // cap to avoid insane loop
      for (let ox = -sw; ox <= sw; ox++) {
        for (let oy = -sw; oy <= sw; oy++) {
          if (ox !== 0 || oy !== 0) sArr.push(`${ox}px ${oy}px 0 ${sc}`);
        }
      }
      shadow = sArr.join(',');
    }

    const lineH = Math.round(lfs * 1.08);
    const style = [
      'position:absolute',
      'left:0', 'right:0',
      `top:${cursorY}px`,
      'text-align:center',
      `font-family:${ff}`,
      `font-size:${lfs}px`,
      `font-weight:${fontWeight}`,
      // For rainbow: use a bright saturated starting color; hue-rotate will cycle through spectrum
      effectiveRainbow ? 'color:hsl(0,95%,62%)' : `color:${textColor || '#ffffff'}`,
      `line-height:${lineH}px`,
      shadow ? `text-shadow:${shadow}` : '',
      'white-space:nowrap',
      'pointer-events:none',
    ].filter(Boolean).join(';');

    // Build line inner content based on active text effect
    let lineContent;
    if (effectiveWave || effectiveTypewriter) {
      lineContent = '';
      const chars = [...lines[i]];
      for (let ci = 0; ci < chars.length; ci++) {
        const ch = chars[ci];
        if (ch === ' ') {
          lineContent += ' ';
          globalCharIdx++;
        } else if (effectiveWave) {
          const charDelay = (globalCharIdx * 0.07).toFixed(3);
          lineContent += `<span data-anim="pdx-wave-char" data-dur="0.7" data-delay="${charDelay}" style="display:inline-block;">${escapeHtml(ch)}</span>`;
          globalCharIdx++;
        } else {
          // typewriter
          // one-shot: char i appears when video time >= i*0.12s
          // seekAllToTime handles pdx-typewriter-once specially (opacity threshold, not animation)
          const charDelay = (globalCharIdx * 0.12).toFixed(3);
          lineContent += `<span data-anim="pdx-typewriter-once" data-delay="${charDelay}" style="opacity:0;">${escapeHtml(ch)}</span>`;
          globalCharIdx++;
        }
      }
    } else if (effectiveRainbow) {
      // hue-rotate applied on wrapper — just use plain text here
      lineContent = escapeHtml(lines[i]);
      globalCharIdx += lines[i].length;
    } else {
      lineContent = escapeHtml(lines[i]);
      globalCharIdx += lines[i].length;
    }

    textHtml += `<div style="${style}">${lineContent}</div>`;
    cursorY += lineH;
  }

  // Extra keyframes needed for text effects.
  // bounceWrapKeyframes: always added when bounce is active (regardless of particle animation).
  // glowWrapKeyframes: added when glow is active AND particle animation is not 'glow'
  //   (if animation==='glow', buildParticlesHtml already defined pdx-text-glow — no duplicate needed).
  const bounceWrapKeyframes = effectiveBounce ? `
@keyframes pdx-bounce-wrap {
  0%,100%{transform:translateY(0) scale(1)}40%{transform:translateY(-100px) scale(1.06)}60%{transform:translateY(-48px) scale(1.03)}80%{transform:translateY(-72px) scale(1.04)}
}` : '';
  const glowWrapKeyframes = (effectiveGlow && animation !== 'glow') ? `
@keyframes pdx-text-glow {
  0%,100% { filter: drop-shadow(0 0 8px rgba(255,210,60,0.55)) drop-shadow(0 0 18px rgba(255,160,30,0.35)); }
  50%     { filter: drop-shadow(0 0 18px rgba(255,230,80,0.95)) drop-shadow(0 0 38px rgba(255,180,50,0.75)) drop-shadow(0 0 55px rgba(255,130,20,0.5)); }
}` : '';
  const waveCharKeyframes = effectiveWave ? `
@keyframes pdx-wave-char {
  0%,100%{transform:translateY(0)}50%{transform:translateY(-${waveAmp}px)}
}` : '';
  const rainbowWrapKeyframes = effectiveRainbow ? `
@keyframes pdx-rainbow-wrap {
  0%{filter:hue-rotate(0deg)}100%{filter:hue-rotate(360deg)}
}` : '';
  const shakeWrapKeyframes = effectiveShake ? `
@keyframes pdx-shake-wrap {
  0%,100%{transform:translateX(0)}10%{transform:translateX(-14px)}30%{transform:translateX(14px)}50%{transform:translateX(-9px)}70%{transform:translateX(9px)}90%{transform:translateX(-4px)}
}` : '';
  // typewriter uses seekAllToTime special handling (pdx-typewriter-once) — no CSS keyframe needed
  const heartsTeKeyframes = effectiveHearts ? `
@keyframes pdx-hearts-te {
  0%{transform:translateY(0) scale(0.6);opacity:0}8%{opacity:1}85%{opacity:0.9}100%{transform:translateY(-${Math.round(height * 0.28)}px) scale(1.15);opacity:0}
}` : '';

  // Generate hearts particles around the text area
  let textEffectParticlesHtml = '';
  if (effectiveHearts) {
    const textCenterY = Math.round(height * ((offsetTop || 0) / 100)) + Math.round(lines.length * fontSize * 1.08 / 2);
    const rng2 = makeLcg(hashStr('hearts_te_' + (text || '')));
    const htChars = ['❤', '💕', '♥', '❤️'];
    for (let hi = 0; hi < 12; hi++) {
      const xPct = (10 + rng2() * 80).toFixed(1);
      const yPx  = Math.round(textCenterY + (rng2() - 0.5) * fontSize * 2.5);
      const sz   = Math.round(fontSize * (0.28 + rng2() * 0.28));
      const dur  = (1.6 + rng2() * 1.8).toFixed(2);
      const del  = (rng2() * 2.8).toFixed(2);
      const hch  = htChars[hi % htChars.length];
      textEffectParticlesHtml += `<div data-anim="pdx-hearts-te" data-dur="${dur}" data-delay="${del}" style="position:absolute;left:${xPct}%;top:${yPx}px;font-size:${sz}px;line-height:1;pointer-events:none;">${hch}</div>`;
    }
  }

  let textWrapAnim;
  if (effectiveGlow) {
    textWrapAnim = 'data-anim="pdx-text-glow" data-dur="2.2" style="position:absolute;inset:0;animation:pdx-text-glow 2.2s ease-in-out -0.4s infinite;"';
  } else if (effectiveBounce) {
    textWrapAnim = 'data-anim="pdx-bounce-wrap" data-dur="1.6" style="position:absolute;inset:0;animation:pdx-bounce-wrap 1.6s ease-in-out -0.2s infinite;"';
  } else if (effectiveShake) {
    textWrapAnim = 'data-anim="pdx-shake-wrap" data-dur="0.5" style="position:absolute;inset:0;animation:pdx-shake-wrap 0.5s linear -0.1s infinite;"';
  } else if (effectiveRainbow) {
    textWrapAnim = 'data-anim="pdx-rainbow-wrap" data-dur="3" style="position:absolute;inset:0;animation:pdx-rainbow-wrap 3s linear -0.5s infinite;"';
  } else {
    textWrapAnim = 'style="position:absolute;inset:0;"';
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${fontImport}
*{margin:0;padding:0;box-sizing:border-box;}
html,body{width:${width}px;height:${height}px;overflow:hidden;background:transparent;}
${keyframes}
${bounceWrapKeyframes}
${glowWrapKeyframes}
${waveCharKeyframes}
${rainbowWrapKeyframes}
${shakeWrapKeyframes}
${heartsTeKeyframes}
</style>
</head>
<body>
<div style="position:absolute;inset:0;overflow:hidden;">
${particles}${textEffectParticlesHtml}<div ${textWrapAnim}>
${textHtml}
</div>
</div>
</body>
</html>`;

  return html;
}

// ── animation scrubbing ───────────────────────────────────────────────────────
export async function seekAllToTime(page, t) {
  await page.evaluate((seekT) => {
    const els = document.querySelectorAll('[data-anim]');
    for (const el of els) {
      const name  = el.getAttribute('data-anim');
      const delay = parseFloat(el.getAttribute('data-delay') || '0');

      // One-shot typewriter: visible if video time >= char delay, no CSS animation
      if (name === 'pdx-typewriter-once') {
        el.style.animationName = 'none';
        el.style.opacity = seekT >= delay ? '1' : '0';
        continue;
      }

      const dur = parseFloat(el.getAttribute('data-dur') || '3');
      // Reset trick: set animation to none, force reflow, then set paused at correct offset
      el.style.animationName = 'none';
      void el.offsetWidth; // eslint-disable-line no-unused-expressions
      // For staggered animations (wave chars), each element has a phase offset = delay.
      // At video time seekT, element i should appear at phase (seekT - delay) in its cycle.
      const off = ((seekT - delay) % dur + dur) % dur;
      el.style.animation = `${name} ${dur}s linear -${off}s paused`;
    }
    // Numeric callouts retain the complete source phrase on every captured frame.
    for (const el of document.querySelectorAll('.pdx-visual-beat[data-number]')) {
      el.textContent = String(el.dataset.number || '');
    }
  }, t);
}

