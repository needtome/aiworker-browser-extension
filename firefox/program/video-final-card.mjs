import { buildOverlayHtml } from './video-pdx-title.mjs';

const clamp = (value, fallback, min, max) => Math.max(min, Math.min(max, Number.isFinite(Number(value)) ? Number(value) : fallback));

/** Transparent, readable website overlay for the account's final video card. */
export function buildFinalCardWebsiteOverlay({ text, width, height, fontFamily = 'Noto Sans', size = 40, color = '#ffffff', bottomOffset = 9 } = {}) {
  const website = String(text ?? '').trim().slice(0, 300);
  const w = Math.max(1, Math.round(Number(width) || 1080)), h = Math.max(1, Math.round(Number(height) || 1920));
  if (!website) return '';
  const fontSize = Math.round(clamp(size, 40, 20, 100) * 2.15 * Math.min(w, h) / 1080);
  const offset = clamp(bottomOffset, 9, 0, 25);
  const top = Math.max(0, 100 - offset - fontSize / h * 120);
  const html = buildOverlayHtml({ text: website, width: w, height: h, fontSize, fontFamily, curve: 0, offsetTop: top,
    textColor: /^#[\da-f]{6}$/i.test(String(color)) ? color : '#ffffff', strokeColor: '#101820', strokeWidth: Math.max(2, Math.round(fontSize * .045)), animation: '', textEffect: '' });
  return html.replace('<style>', '<style>body{position:relative}body::before{content:"";position:absolute;left:0;right:0;bottom:0;height:26%;background:linear-gradient(transparent,rgba(4,12,20,.82));z-index:0}body>div{z-index:1}')
    .replace('<body>', '<body><div id="pdx-title" style="position:absolute;inset:0;opacity:1">')
    .replace('</body>', '</div></body>');
}
