// Small, versioned animation catalogue rendered as transparent browser frames on the worker node.
// Template data is deliberately declarative: only the renderer's own markup and CSS are executable.
export const VIDEO_ANIMATION_TEMPLATES = Object.freeze({
  kinetic_title: { title: "Кинетический заголовок", html: (p) => `<main class="kinetic"><i></i><h1>${fitTitle(p.text, 16, 9)}</h1><small>${esc(p.subtitle || "")}</small></main>` },
  lower_third: { title: "Нижняя плашка", html: (p) => `<main class="lower"><b></b><div><strong>${fitTitle(p.text, 30, 4)}</strong><small>${esc(p.subtitle || "")}</small></div></main>` },
  bullet_reveal: { title: "Список с появлением пунктов", html: (p) => `<main class="bullets"><h2>${fitTitle(p.title || "", 22, 6)}</h2><ul>${(Array.isArray(p.items) ? p.items : []).slice(0, 5).map((x, i) => `<li style="--i:${i}">${esc(x)}</li>`).join("")}</ul></main>` },
  number_counter: { title: "Счётчик числа", html: (p) => `<main class="counter">${fitTitle(p.title || "", 48, 2.5)}<strong>${esc(p.number || p.text)}</strong><span>${esc(p.suffix || "")}</span></main>` },
  quote_card: { title: "Карточка цитаты", html: (p) => `<main class="quote"><b>“</b><blockquote>${fitTitle(p.text, 24, 5.2)}</blockquote><small>${esc(p.author || "")}</small></main>` },
  logo_sting: { title: "Заставка с логотипом", html: (p) => `<main class="sting"><div class="mark">${esc(p.logo_text || "●")}</div><strong>${fitTitle(p.text, 20, 7)}</strong><small>${esc(p.subtitle || "")}</small></main>` },
});

/** Overlay titles never inherit scene caption text or its subtitle-style object. */
export function titleOverlayParams(scene, fallbackText = '') {
  const explicit = scene.overlay_params && typeof scene.overlay_params === 'object' && !Array.isArray(scene.overlay_params) ? scene.overlay_params : {};
  return { ...explicit, text: explicit.text || scene.title_text || fallbackText, subtitle: typeof explicit.subtitle === 'string' ? explicit.subtitle : '', overlay: true };
}

export function animationHtml(name, params = {}, { width = 1080, height = 1920 } = {}) {
  const entry = VIDEO_ANIMATION_TEMPLATES[name];
  if (!entry) throw new Error(`unknown animation template: ${name}`);
  const primary = color(params.color, "#f5f6fa"), accent = color(params.accent, "#77e0bd"), background = color(params.background, "#10131c");
  const body = entry.html(params);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:"><style>
*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent;color:${primary};font-family:Inter,Arial,sans-serif}main{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:9%;background:${params.overlay ? "transparent" : `${background}e8`};overflow:hidden}small{font-size:2.5vw;opacity:.82;letter-spacing:.06em}.kinetic{align-items:center;text-align:center}.kinetic i{width:12vw;height:1.4vw;background:${accent};margin-bottom:3vh;animation:bar .7s both}.kinetic h1{font-size:9vw;line-height:1.02;margin:0;animation:rise .65s both;max-width:100%;overflow:visible;word-break:normal;overflow-wrap:normal;hyphens:none}.kinetic small{margin-top:2vh}.title-fit{display:inline-block;max-width:100%;white-space:normal;word-break:normal;overflow-wrap:normal;hyphens:none}.lower{inset:auto 6% 12%;height:23%;flex-direction:row;align-items:center;padding:4%;background:linear-gradient(100deg,${background}f2,${background}c9);border-left:1.3vw solid ${accent};animation:rise .55s both}.lower strong{font-size:4vw;max-width:100%;overflow:visible;word-break:normal;overflow-wrap:normal;hyphens:none}.lower small{display:block;margin-top:1vh}.bullets h2{font-size:6vw;margin:0 0 4vh;max-width:100%;overflow:visible;word-break:normal;overflow-wrap:normal;hyphens:none}.bullets ul{list-style:none;padding:0;margin:0}.bullets li{font-size:4.4vw;padding:1.4vh 0 1.4vh 3.2em;position:relative;animation:rise .4s both;animation-delay:calc(var(--i)*.18s)}.bullets li:before{content:'✓';color:${accent};position:absolute;left:0}.counter{align-items:center;text-align:center}.counter strong{font-size:19vw;line-height:1;margin:2vh 0;color:${accent};font-variant-numeric:tabular-nums}.counter span{font-size:6vw}.quote{align-items:center;text-align:center;border:1px solid ${accent};border-radius:4vw;inset:10%;padding:10%}.quote b{font-size:18vw;line-height:.7;color:${accent}}.quote blockquote{font-size:5.2vw;line-height:1.18;font-weight:650;margin:3vh 0;max-width:100%;overflow:visible;word-break:normal;overflow-wrap:normal;hyphens:none}.sting{align-items:center;text-align:center;background:radial-gradient(circle,${accent}44,transparent 45%)}.mark{font-size:18vw;color:${accent};animation:pop .7s both}.sting strong{font-size:7vw;margin-top:1vh;max-width:100%;overflow:visible;word-break:normal;overflow-wrap:normal;hyphens:none}.sting small{margin-top:1vh}@keyframes rise{from{opacity:0;transform:translateY(5vh)}to{opacity:1;transform:none}}@keyframes pop{from{opacity:0;transform:scale(.5) rotate(-10deg)}to{opacity:1;transform:none}}@keyframes bar{from{transform:scaleX(0)}to{transform:scaleX(1)}}
</style></head><body>${body}</body></html>`;
}

function esc(value) { return String(value ?? "").replace(/[&<>"']/g, (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[x]); }
function color(value, fallback) { return /^#[0-9a-f]{6}$/i.test(String(value || "")) ? value : fallback; }
function fitTitle(value, maxChars, maxFontVw) {
  const words = String(value ?? "").replace(/\s+/gu, " ").trim().split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (line && `${line} ${word}`.length > maxChars) { lines.push(line); line = word; }
    else line += `${line ? " " : ""}${word}`;
  }
  if (line) lines.push(line);
  const longest = Math.max(1, ...words.map(word => [...word].length));
  const font = Math.max(0.5, maxFontVw * Math.min(1, maxChars / longest));
  return `<span class="title-fit" style="font-size:${font.toFixed(2)}vw">${lines.map(esc).join("<br>")}</span>`;
}
