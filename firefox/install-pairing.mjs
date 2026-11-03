export const INSTALL_NONCE_KEY = "aiw_install_pairing";
export const INSTALL_NONCE_TTL_MS = 30 * 60 * 1000;
export const CONNECT_URL = "https://kra.name/app/panel/browsers/connect";

function storage(ext) { return ext?.storage?.session || ext?.storage?.local; }

export function connectPageUrl({ nonce, browser, version, lang }) {
  const url = new URL(CONNECT_URL);
  url.search = new URLSearchParams({ ext: nonce, b: browser, v: version, lang }).toString();
  return url.href;
}

export async function createInstallNonce(ext, { now = Date.now, randomBytes } = {}) {
  const api = storage(ext);
  if (!api?.set) throw new Error("extension storage unavailable");
  const bytes = randomBytes ? randomBytes(32) : crypto.getRandomValues(new Uint8Array(32));
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error("secure random nonce unavailable");
  const nonce = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const pending = { nonce, expires_at: now() + INSTALL_NONCE_TTL_MS };
  await api.set({ [INSTALL_NONCE_KEY]: pending });
  return pending;
}

export async function pendingInstallNonce(ext, now = Date.now()) {
  const api = storage(ext);
  if (!api?.get) return null;
  const pending = (await api.get(INSTALL_NONCE_KEY))?.[INSTALL_NONCE_KEY];
  if (!pending || !/^[a-f0-9]{64}$/.test(pending.nonce || "") || !Number.isFinite(pending.expires_at)) return null;
  if (pending.expires_at <= now) { await api.remove?.(INSTALL_NONCE_KEY); return null; }
  return pending;
}

/** Consumes the current install nonce once; caller serializes concurrent external messages. */
export async function consumeInstallNonce(ext, nonce, now = Date.now()) {
  if (!/^[a-f0-9]{64}$/.test(nonce || "")) return false;
  const api = storage(ext);
  if (!api?.get) return false;
  const pending = (await api.get(INSTALL_NONCE_KEY))?.[INSTALL_NONCE_KEY];
  if (!pending || pending.nonce !== nonce || !Number.isFinite(pending.expires_at) || pending.expires_at <= now) {
    if (pending?.expires_at <= now) await api.remove?.(INSTALL_NONCE_KEY);
    return false;
  }
  await api.remove(INSTALL_NONCE_KEY);
  return true;
}

export function isConnectPageSender(senderUrl) {
  try {
    const url = new URL(senderUrl || "");
    return url.origin === "https://kra.name" && url.pathname === "/app/panel/browsers/connect";
  } catch { return false; }
}

export function uiLanguage(ext) {
  const raw = String(ext?.i18n?.getUILanguage?.() || "en").slice(0, 2).toLowerCase();
  return raw === "ru" ? "ru" : (raw === "uk" || raw === "ua" ? "uk" : "en");
}
