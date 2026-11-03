const ext = globalThis.browser ?? globalThis.chrome;
const LANGS = ["ru", "en", "uk"];
let table = null, current = null;

/** The language the extension speaks: the owner's panel language saved at pairing (ui_lang), else the browser's. */
export function uiLanguage() { return current || ext?.i18n?.getUILanguage?.() || globalThis.navigator?.language || "ru"; }

/** chrome.i18n follows only the browser's own language: a saved panel language loads that locale's messages.json instead. */
export async function initLocale() {
  try {
    const { ui_lang: lang } = await ext.storage.local.get("ui_lang");
    if (!LANGS.includes(lang)) return;
    const res = await fetch(ext.runtime.getURL(`_locales/${lang}/messages.json`));
    if (res.ok) { table = await res.json(); current = lang; }
  } catch { table = null; }
}

function fromTable(key, substitutions) {
  const entry = table?.[key];
  if (!entry?.message) return "";
  const named = substitutions && typeof substitutions === "object" && !Array.isArray(substitutions) ? substitutions : null;
  const subs = named || substitutions === undefined ? [] : Array.isArray(substitutions) ? substitutions.map(String) : [String(substitutions)];
  const at = (content) => String(content).replace(/\$(\d)/g, (_, n) => subs[Number(n) - 1] ?? "");
  return String(entry.message).replace(/\$([A-Za-z0-9_@]+)\$/g, (whole, name) => {
    if (named && name in named) return String(named[name] ?? "");
    const ph = entry.placeholders?.[name] ?? entry.placeholders?.[name.toLowerCase()];
    return ph ? at(ph.content) : whole;
  }).replace(/\$\$/g, "$");
}

export function tr(key, fallback = "", substitutions = undefined) {
  const own = fromTable(key, substitutions); if (own) return own;
  try { const value = ext?.i18n?.getMessage?.(key, substitutions); if (value) return value; } catch { }
  return fallback || key;
}
