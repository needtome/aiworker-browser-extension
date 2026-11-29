// Independent Gloap browser client (ADR 582). This module uses only the pairing created by a Gloap one-time code.
// Device tokens are kept in extension storage and are never included in status objects or log messages.

import { GLOAP_API_BASE } from "./config.mjs";

export const GLOAP_POLL_MIN_MS = 8000;
export const GLOAP_POLL_MAX_MS = 15000;
export const GLOAP_HEARTBEAT_MS = 60000;
export const GLOAP_HTML_MAX_BYTES = 3 * 1024 * 1024;
export const GLOAP_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

// Gloap must never browse these high-risk destinations, even after an explicit owner approval.
// Sensitive service labels below also cover branded hosts that are not practical to enumerate here.
export const GLOAP_HARD_DENY_LIST = Object.freeze([
  "paypal.com", "stripe.com", "wise.com", "revolut.com", "venmo.com", "cash.app", "bankofamerica.com", "chase.com",
  "wellsfargo.com", "citibank.com", "capitalone.com", "hsbc.com", "barclays.co.uk", "santander.com",
  "gmail.com", "mail.google.com", "outlook.com", "live.com", "yahoo.com", "icloud.com", "proton.me", "protonmail.com", "mail.ru", "yandex.ru",
  "accounts.google.com", "login.microsoftonline.com", "appleid.apple.com", "okta.com", "auth0.com", "onelogin.com",
  "1password.com", "lastpass.com", "bitwarden.com", "dashlane.com", "keepersecurity.com",
  "kra.name", "gloap.net", "nip.io", "sslip.io", "localtest.me",
]);
export const GLOAP_HARD_DENY_LABELS = Object.freeze([
  "bank", "banking", "onlinebanking", "pay", "payment", "payments", "checkout", "wallet", "card", "billing",
  "mail", "email", "webmail", "inbox", "gmail", "outlook", "owa", "roundcube", "login", "signin", "auth", "oauth", "sso",
  "account", "accounts", "myaccount", "id", "identity", "idp", "saml", "adfs", "gov", "gouv", "mygov", "government",
]);

const cleanText = (value, max = 300) => `${value ?? ""}`.replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const safeDate = (value) => Number.isFinite(Number(value)) ? new Date(Number(value)).toISOString() : null;

function browserName(ext) {
  if (ext?.runtime?.getBrowserInfo) return "firefox";
  const ua = globalThis.navigator?.userAgent || "";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Edg\//.test(ua)) return "edge";
  return "chrome";
}

function randomInstallId() {
  try {
    const bytes = new Uint8Array(16); globalThis.crypto.getRandomValues(bytes);
    return [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("");
  } catch { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`; }
}

function emptyHostPolicy(pairingId = "") { return { pairing_id: pairingId, approved: [], pairing_approved: [], denied: [], pending: [] }; }

function sanitizeHostPolicy(raw, pairingId) {
  if (!raw || raw.pairing_id !== pairingId) return emptyHostPolicy(pairingId);
  const hosts = (values) => [...new Set((Array.isArray(values) ? values : []).map(normalizedHost).filter((host) => host && !hardDeniedHost(host)))].slice(0, 200);
  const approved = hosts(raw.approved), pairingApproved = hosts(raw.pairing_approved).filter((host) => approved.includes(host)), denied = hosts(raw.denied);
  const pending = [], seen = new Set();
  for (const item of Array.isArray(raw.pending) ? raw.pending : []) {
    const host = normalizedHost(item?.host);
    if (!host || hardDeniedHost(host) || seen.has(host) || pending.length >= 200) continue;
    seen.add(host);
    const sources = [...new Set((Array.isArray(item.sources) ? item.sources : [item.source]).map((source) => cleanText(source, 80)).filter(Boolean))].slice(0, 10);
    pending.push({ host, sources });
  }
  return { pairing_id: pairingId, approved, pairing_approved: pairingApproved, denied, pending };
}

function pairHostPreview(values) {
  const allowed = [], denied = [], seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const host = normalizedHost(value);
    if (!host || seen.has(host) || allowed.length + denied.length >= 200) continue;
    seen.add(host);
    (hardDeniedHost(host) ? denied : allowed).push(host);
  }
  return { allowed, denied };
}

export function normalizedHost(value) {
  const raw = `${value || ""}`.trim().toLowerCase().replace(/\.$/, "");
  if (!raw || !raw.includes(".") || raw.includes("*") || raw.includes("/") || raw.includes("@") || raw.includes(":")) return "";
  try {
    const u = new URL(`https://${raw}`);
    if (u.hostname !== raw || u.username || u.password || u.port || u.pathname !== "/") return "";
    if (raw === "localhost" || raw.endsWith(".localhost") || raw.endsWith(".local") || raw.endsWith(".internal")
        || ["lan", "home", "corp", "intranet", "localdomain", "arpa", "router", "box"].some((suffix) => raw === suffix || raw.endsWith(`.${suffix}`))) return "";
    if (/^\d+(?:\.\d+){3}$/.test(raw) || raw.includes(":")) return "";
    return raw;
  } catch { return ""; }
}

function domainMatches(host, root) { return host === root || host.endsWith(`.${root}`); }

export function hardDeniedHost(value) {
  const host = normalizedHost(value);
  if (!host) return true;
  if (GLOAP_HARD_DENY_LIST.some((root) => domainMatches(host, root))) return true;
  return host.split(".").some((label) => GLOAP_HARD_DENY_LABELS.includes(label));
}

export function hardDeniedUrl(value) {
  try {
    const url = new URL(`${value || ""}`);
    return url.protocol !== "https:" || hardDeniedHost(url.hostname);
  } catch { return true; }
}

/** The intersection of two host scopes is the narrower root whenever their domain trees overlap. */
export function intersectHostScopes(jobHosts, approvedHosts) {
  const jobs = (Array.isArray(jobHosts) ? jobHosts : []).map(normalizedHost).filter(Boolean);
  const approved = (Array.isArray(approvedHosts) ? approvedHosts : []).map(normalizedHost).filter((host) => host && !hardDeniedHost(host));
  const scopes = new Set();
  for (const jobHost of jobs) for (const approvedHost of approved) {
    if (domainMatches(jobHost, approvedHost)) scopes.add(jobHost);
    else if (domainMatches(approvedHost, jobHost)) scopes.add(approvedHost);
  }
  return [...scopes];
}

export function hostAllowed(url, allowedHosts) {
  let u;
  try { u = new URL(`${url || ""}`); } catch { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const host = normalizedHost(u.hostname);
  if (!host || hardDeniedHost(host)) return false;
  const list = Array.isArray(allowedHosts) ? allowedHosts : [];
  return list.some((value) => {
    const root = normalizedHost(value);
    return !!root && !hardDeniedHost(root) && domainMatches(host, root);
  });
}

function allowedByPolicy(url, allowedHosts, deniedHosts = []) {
  if (!hostAllowed(url, allowedHosts)) return false;
  let host;
  try { host = normalizedHost(new URL(`${url || ""}`).hostname); } catch { return false; }
  return !(Array.isArray(deniedHosts) ? deniedHosts : []).some((value) => {
    const root = normalizedHost(value);
    return !!root && domainMatches(host, root);
  });
}

/** Page-world function: returns only bounded HTML and navigation metadata for one allowed job stage. */
export function captureGloapPage({ maxBytes = GLOAP_HTML_MAX_BYTES, kind = "card", allowedHosts = [], manualAllowedHosts = null, exactAllowedHosts = [], deniedHosts = [], hardDenyHosts = [], hardDenyLabels = [] } = {}) {
  const manualRoots = Array.isArray(manualAllowedHosts) ? manualAllowedHosts : allowedHosts;
  const root = document.documentElement?.cloneNode?.(true);
  root?.querySelectorAll?.('input[type="password"], input[type="hidden"], input[type="file"]').forEach((input) => {
    if (input.type === "password") { input.removeAttribute("value"); input.value = ""; }
    else input.remove();
  });
  const htmlRaw = root?.outerHTML || "";
  let end = htmlRaw.length, html = htmlRaw, bytes = new TextEncoder().encode(html);
  const html_truncated = bytes.byteLength > maxBytes;
  if (html_truncated) {
    end = Math.min(htmlRaw.length, maxBytes);
    html = htmlRaw.slice(0, end); bytes = new TextEncoder().encode(html);
    while (bytes.byteLength > maxBytes && end > 0) { end = Math.max(0, Math.floor(end * maxBytes / bytes.byteLength)); html = htmlRaw.slice(0, end); bytes = new TextEncoder().encode(html); }
  }
  const text = `${document.title || ""}\n${(document.body?.innerText || document.body?.textContent || "").slice(0, 200000)}`.toLowerCase();
  const captcha = !!document.querySelector('iframe[src*="captcha" i], iframe[src*="recaptcha" i], [id*="captcha" i], [class*="captcha" i], #challenge-form')
    || /captcha|verify you are human|unusual traffic|проверка что вы человек|підтвердіть що ви людина/i.test(text);
  const login = !!document.querySelector('input[type="password"]')
    || /sign in to continue|log in to continue|please sign in|войдите чтобы продолжить|увійдіть щоб продовжити/i.test(text);
  const navigation = performance.getEntriesByType?.("navigation")?.[0];
  const responseStatus = Number(navigation?.responseStatus);
  const allowed = (value) => {
    let u;
    try { u = new URL(`${value || ""}`, location.href); } catch { return false; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    const labels = host.split(".");
    const matches = (root) => { const normalized = `${root || ""}`.toLowerCase().replace(/\.$/, ""); return normalized && (host === normalized || host.endsWith(`.${normalized}`)); };
    if (!host || host.includes(":") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
        || host.endsWith(".internal") || /^\d+(?:\.\d+){3}$/.test(host)) return false;
    if ([...deniedHosts, ...hardDenyHosts].some(matches) || labels.some((label) => hardDenyLabels.includes(label))) return false;
    return allowedHosts.some(matches) && (manualRoots.some(matches) || exactAllowedHosts.some((root) => host === `${root || ""}`.toLowerCase().replace(/\.$/, "")));
  };
  const anchors = Array.from(document.querySelectorAll("a[href]")).map((anchor) => {
    let url;
    try { url = new URL(anchor.href || anchor.getAttribute("href"), location.href).href; } catch { return null; }
    if (!allowed(url)) return null;
    const title = `${anchor.getAttribute("title") || anchor.getAttribute("aria-label") || anchor.innerText || anchor.textContent || ""}`.replace(/\s+/g, " ").trim().slice(0, 300);
    return { url, title, rel: `${anchor.rel || ""}`.toLowerCase(), text: `${anchor.innerText || anchor.textContent || ""}`.replace(/\s+/g, " ").trim(),
      download: anchor.hasAttribute?.("download") || false };
  }).filter(Boolean);
  const currentUrl = new URL(location.href).href;
  const next = anchors.find((item) => /(^|\s)next(\s|$)/i.test(item.rel) || /^(next|следующ|далі|наступн|›|»|→)$/i.test(item.text)
    || /(^|\s)next(\s|$)/i.test(item.text));
  const resultLinks = kind === "search" ? [...new Map(anchors.filter((item) => item.url !== currentUrl && item.url !== next?.url)
    .map(({ url, title }) => [url, { url, ...(title ? { title } : {}) }])).values()] : undefined;
  const attachment = kind === "card" ? anchors.find((item) => /\.(?:pdf|docx?)(?:$|[?#])/i.test(item.url)
    || item.download && /(resume|curriculum|cv|резюме)/i.test(item.title)) : null;
  return {
    ...(kind === "card" ? { html, ...(html_truncated ? { html_truncated: true } : {}), ...(attachment ? { attachment_url: attachment.url } : {}) } : {}),
    ...(kind === "search" ? { result_links: resultLinks || [], ...(next ? { next_url: next.url } : {}) } : {}),
    title: `${document.title || ""}`.slice(0, 500), final_url: currentUrl,
    ...(Number.isInteger(responseStatus) && responseStatus > 0 ? { http_status: responseStatus } : {}), captcha, login,
  };
}

/** Page-world same-context attachment fetch. Both the initial and redirected URL must remain in the effective scope. */
const B64_FIELDS = ["html", "title", "final_url", "url", "error_text"];
function utf8Base64(value) {
  const bytes = new TextEncoder().encode(`${value}`);
  let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
/** Text fields a WAF may inspect are sent as <field>_b64 instead of plain text. */
export function gloapB64Fields(report) {
  const out = { ...report };
  for (const key of B64_FIELDS) if (typeof out[key] === "string" && out[key] !== "") { out[`${key}_b64`] = utf8Base64(out[key]); delete out[key]; }
  return out;
}

export async function downloadGloapAttachment({ url, allowedHosts = [], manualAllowedHosts = null, exactAllowedHosts = [], deniedHosts = [], hardDenyHosts = [], hardDenyLabels = [], maxBytes = GLOAP_ATTACHMENT_MAX_BYTES } = {}) {
  const manualRoots = Array.isArray(manualAllowedHosts) ? manualAllowedHosts : allowedHosts;
  const denied = (value) => {
    let u;
    try { u = new URL(`${value || ""}`); } catch { return true; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return true;
    const host = u.hostname.toLowerCase().replace(/\.$/, ""), labels = host.split(".");
    const matches = (root) => { const normalized = `${root || ""}`.toLowerCase().replace(/\.$/, ""); return normalized && (host === normalized || host.endsWith(`.${normalized}`)); };
    return !host || host.includes(":") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || host.endsWith(".internal") || /^\d+(?:\.\d+){3}$/.test(host) || [...deniedHosts, ...hardDenyHosts].some(matches)
      || labels.some((label) => hardDenyLabels.includes(label));
  };
  const allowed = (value) => {
    let u;
    try { u = new URL(`${value || ""}`); } catch { return false; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, ""), labels = host.split(".");
    const matches = (root) => { const normalized = `${root || ""}`.toLowerCase().replace(/\.$/, ""); return normalized && (host === normalized || host.endsWith(`.${normalized}`)); };
    if (!host || host.includes(":") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
        || host.endsWith(".internal") || /^\d+(?:\.\d+){3}$/.test(host)) return false;
    if ([...deniedHosts, ...hardDenyHosts].some(matches) || labels.some((label) => hardDenyLabels.includes(label))) return false;
    return allowedHosts.some(matches) && (manualRoots.some(matches) || exactAllowedHosts.some((root) => host === `${root || ""}`.toLowerCase().replace(/\.$/, "")));
  };
  if (!allowed(url)) return { error: denied(url) ? "host_denied" : "left_allowed_hosts" };
  const redirectStatuses = [301, 302, 303, 307, 308];
  const maxRedirectHops = 5;
  let currentUrl = url, redirectHops = 0, response;
  for (;;) {
    response = await fetch(currentUrl, { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
    if (response.type === "opaqueredirect") return { error: "redirect_uninspectable" };
    if (!redirectStatuses.includes(response.status)) break;
    if (redirectHops >= maxRedirectHops) return { error: "redirect_limit_exceeded" };
    const location = response.headers.get("location");
    if (!location) return { error: "redirect_missing_location" };
    let nextUrl;
    try { nextUrl = new URL(location, currentUrl).href; } catch { return { error: "redirect_invalid_location" }; }
    if (!allowed(nextUrl)) return { error: denied(nextUrl) ? "redirect_host_denied" : "redirect_left_allowed_hosts" };
    currentUrl = nextUrl;
    redirectHops++;
  }
  const finalUrl = response.url || currentUrl;
  if (!allowed(finalUrl)) return { error: denied(finalUrl) ? "host_denied" : "left_allowed_hosts" };
  if (!response.ok) return { error: `http_${response.status}`, http_status: response.status };
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) return { error: "attachment_too_large" };
  const contentType = `${response.headers.get("content-type") || "application/octet-stream"}`.split(";")[0].trim().slice(0, 120) || "application/octet-stream";
  if (/^text\/html(?:$|;)/i.test(contentType)) return { error: "unsupported_attachment_type" };
  const reader = response.body?.getReader?.();
  let chunks = [], size = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel().catch(() => {}); return { error: "attachment_too_large" }; }
      chunks.push(value);
    }
  } else {
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength > maxBytes) return { error: "attachment_too_large" };
    chunks = [data]; size = data.byteLength;
  }
  const data = new Uint8Array(size); let offset = 0;
  for (const part of chunks) { data.set(part, offset); offset += part.byteLength; }
  let name = "attachment";
  const disposition = response.headers.get("content-disposition") || "";
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  try { name = decodeURIComponent(encoded || plain?.[1] || plain?.[2] || new URL(finalUrl).pathname.split("/").pop() || name); } catch { }
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 180) || "attachment";
  const extensions = { "application/pdf": "pdf", "application/x-pdf": "pdf", "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx" };
  const normalizedMime = contentType.toLowerCase();
  const contentExtension = extensions[normalizedMime];
  const nameExtension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const supportedNameExtension = ["pdf", "doc", "docx"].includes(nameExtension) ? nameExtension : "";
  const genericType = ["application/octet-stream", "binary/octet-stream", "application/x-download"].includes(normalizedMime)
    || normalizedMime === "application/zip" && nameExtension === "docx";
  if (!contentExtension && !genericType) return { error: "unsupported_attachment_type" };
  const extension = contentExtension || supportedNameExtension;
  if (!extension) return { error: "unsupported_attachment_type" };
  const canonicalMime = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }[extension];
  if (nameExtension !== extension) name = `${name.replace(/\.[^.]*$/, "")}.${extension}`.slice(0, 180);
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, Math.min(data.length, i + 0x8000)));
  return { name, mime: canonicalMime, size, base64: btoa(binary), final_url: finalUrl };
}

export class GloapWorker {
  constructor(deps = {}) {
  this.x = deps.ext;
  this.fetch = deps.fetch || globalThis.fetch?.bind(globalThis);
  this.base = GLOAP_API_BASE;
  this.version = deps.version || this.x?.runtime?.getManifest?.().version || "0.0.0";
  this.browser = deps.browser || browserName(this.x);
  this.mutex = deps.mutex || null;
  this.aiWorkerPaired = deps.aiWorkerPaired || (() => false);
  this.depsPairAiWorker = deps.pairAiWorker || null;
  this.depsLog = deps.log || (() => {});
  this.now = deps.now || (() => Date.now()); this.random = deps.random || (() => Math.random());
  this.setTimer = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)); this.clearTimer = deps.clearTimeout || ((id) => clearTimeout(id));
  this.pollMinMs = Math.max(1, Number(deps.pollMinMs) || GLOAP_POLL_MIN_MS); this.pollMaxMs = Math.max(this.pollMinMs, Number(deps.pollMaxMs) || GLOAP_POLL_MAX_MS);
  this.heartbeatMs = Math.max(1, Number(deps.heartbeatMs) || GLOAP_HEARTBEAT_MS); this.backoffAttempt = 0;
  this.pairing = null; this.pendingPairing = null; this.installId = ""; this.lastJob = null; this.lastError = ""; this.permissionOrigins = []; this.hostPolicy = emptyHostPolicy();
  this.busy = false; this.pollInFlight = null; this.activeController = null; this.driver = null; this.tabId = null;
  this.nextPollAt = 0; this.lastHeartbeatAt = 0; this.timer = null; this.loaded = null; this.generation = 0; this.listeners = new Set();
  }

  log(message) { this.depsLog?.(cleanText(message, 200)); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed() { const state = this.status(); for (const fn of this.listeners) { try { fn(state); } catch { } } }
  status() {
    // Gloap put the extension version of the pairing day into the label («Firefox · 0.10.59»); the real version is in the header.
    return { paired: !!this.pairing?.device_token, label: cleanText(this.pairing?.label || "", 120).replace(/\s*[·•|-]\s*v?\d+\.\d+(?:\.\d+)?\s*$/u, ""), owner_uid: this.pairing?.owner_uid ?? null,
      account_id: this.pairing?.account_id ?? null, connected: !!this.pairing?.device_token, busy: !!this.busy || !!this.pollInFlight,
      last_job: this.lastJob ? { ...this.lastJob } : null, last_error: this.lastError, permission_origins: [...this.permissionOrigins],
      host_policy: this.pairing?.device_token ? { approved: [...(this.hostPolicy.approved || [])], pairing_approved: [...(this.hostPolicy.pairing_approved || [])], denied: [...(this.hostPolicy.denied || [])],
        pending: this.hostPolicy.pending.map((item) => ({ host: item.host, sources: [...item.sources] })) } : emptyHostPolicy(),
      pair_review: this.pendingPairing ? { label: this.pendingPairing.label, has_allowed_hosts: this.pendingPairing.has_allowed_hosts,
        allowed_hosts: [...this.pendingPairing.allowed_hosts], denied_hosts: [...this.pendingPairing.denied_hosts] } : null,
      browser: this.browser, ext_version: this.version, server: this.base };
  }

  async load() {
    this.loaded ||= (async () => {
      const saved = await this.x.storage.local.get(["gloap_pairing", "gloap_install_id", "gloap_last_job", "gloap_last_error", "gloap_permission_origins", "gloap_last_heartbeat_at", "gloap_host_policy"]);
      this.pairing = saved.gloap_pairing && typeof saved.gloap_pairing.device_token === "string" ? saved.gloap_pairing : null;
      const staged = await this.x.storage.session.get("gloap_pending_pairing");
      const pending = staged.gloap_pending_pairing;
      const stagedAllowed = pairHostPreview(pending?.allowed_hosts);
      const stagedDenied = pairHostPreview(pending?.denied_hosts);
      this.pendingPairing = !this.pairing && pending && typeof pending.device_token === "string" && pending.device_token
        ? { device_token: pending.device_token, owner_uid: pending.owner_uid, account_id: pending.account_id,
          label: cleanText(pending.label || "", 120), has_allowed_hosts: pending.has_allowed_hosts === true,
          allowed_hosts: stagedAllowed.allowed, denied_hosts: stagedDenied.denied }
        : null;
      if (this.pairing && (typeof this.pairing.local_pairing_id !== "string" || !this.pairing.local_pairing_id))
        this.pairing = { ...this.pairing, local_pairing_id: randomInstallId() };
      this.hostPolicy = this.pairing ? sanitizeHostPolicy(saved.gloap_host_policy, this.pairing.local_pairing_id) : emptyHostPolicy();
      this.installId = typeof saved.gloap_install_id === "string" && saved.gloap_install_id ? saved.gloap_install_id : randomInstallId();
      this.lastJob = saved.gloap_last_job && typeof saved.gloap_last_job === "object" ? saved.gloap_last_job : null;
      this.lastError = cleanText(saved.gloap_last_error || "", 300);
      this.permissionOrigins = Array.isArray(saved.gloap_permission_origins) ? saved.gloap_permission_origins.filter((x) => typeof x === "string").slice(0, 20) : [];
      this.lastHeartbeatAt = Number(saved.gloap_last_heartbeat_at) || 0;
      await this.x.storage.local.set({ gloap_install_id: this.installId,
        ...(this.pairing ? { gloap_pairing: this.pairing, gloap_host_policy: this.hostPolicy } : {}) });
      if (this.pairing && pending) await this.x.storage.session.remove("gloap_pending_pairing");
      if (!this.pairing && saved.gloap_host_policy) await this.x.storage.local.remove("gloap_host_policy");
      const stale = await this.x.storage.local.get("gloap_task_tab");
      if (Number.isInteger(stale.gloap_task_tab)) await Promise.resolve(this.x.tabs.remove(stale.gloap_task_tab)).catch(() => {});
      if (stale.gloap_task_tab != null) await this.x.storage.local.remove("gloap_task_tab");
    })();
    return this.loaded;
  }

  async start() {
    await this.load();
    if (this.pairing?.device_token) {
      this.nextPollAt = this.now();
      this.tick().catch(() => {});
      this.scheduleWake(Math.min(30000, this.heartbeatMs));
    }
  }

  async stop() {
    this.generation++;
    if (this.timer) this.clearTimer(this.timer); this.timer = null;
    this.activeController?.abort("stopped");
    await this.driver?.closeAll?.().catch(() => {});
    if (Number.isInteger(this.tabId)) await Promise.resolve(this.x.tabs.remove(this.tabId)).catch(() => {});
    this.tabId = null; this.driver = null;
  }

  async tick() {
    await this.load();
    if (!this.pairing?.device_token) return false;
    if (this.now() - this.lastHeartbeatAt >= this.heartbeatMs) this.heartbeat().catch(() => {});
    if (!this.pollInFlight && this.now() >= this.nextPollAt) this.pollInFlight = this.poll().finally(() => { this.pollInFlight = null; this.changed(); });
    const untilPoll = this.pollInFlight ? 30000 : Math.max(1, this.nextPollAt - this.now());
    this.scheduleWake(Math.min(30000, untilPoll));
    return true;
  }

  scheduleWake(ms) {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => { this.timer = null; this.tick().catch(() => {}); }, Math.max(1, ms));
  }

  async api(path, body, timeoutMs = 30000) {
    if (!this.fetch) throw Object.assign(new Error("fetch unavailable"), { code: "network" });
    const controller = new AbortController(); const timer = this.setTimer(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetch(`${this.base}${path}`, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body), credentials: "omit", cache: "no-store", signal: controller.signal });
      let data = {};
      try { data = await response.json(); } catch { }
      return { status: Number(response.status) || 0, ok: !!response.ok, data };
    } catch (error) { throw Object.assign(new Error(error?.name === "AbortError" ? "request timeout" : "network request failed"), { code: "network" }); }
    finally { this.clearTimer(timer); }
  }

  async pair(code, { silent = false } = {}) {
    await this.load();
    if (this.pairing?.device_token || this.pendingPairing) return { ok: false, message: "Сначала завершите или отмените текущую привязку Gloap." };
    const value = `${code || ""}`.trim();
    if (!value) return { ok: false, message: "Введите одноразовый код Gloap." };
    const result = await this.api("/external-search/pair", { code: value, browser: this.browser, ext_version: this.version, install_id: this.installId });
    if (result.status !== 200 || result.data?.ok !== true || !result.data?.device_token || result.data?.owner_uid == null || result.data?.account_id == null) {
      const responseCode = `${result.data?.code || result.data?.error || ""}`.toLowerCase();
      const responseMessage = `${result.data?.message || ""}`;
      if (result.status === 410 || /expired|used/.test(responseCode) || /expired|ист[её]к|уже использ/i.test(responseMessage)) {
        return { ok: false, code: "pairing_code_expired", message: "Код истёк или уже использован. Запросите новый код в кабинете Gloap." };
      }
      if (result.status === 400) return { ok: false, code: "pairing_code_bad_format", message: responseMessage || "Неверный формат кода Gloap." };
      return { ok: false, message: result.data?.message || `Не удалось подключить Gloap (HTTP ${result.status || "сеть"}).` };
    }
    await this.autoPairAiWorker(result.data);
    const preview = pairHostPreview(result.data.allowed_hosts);
    this.pendingPairing = { device_token: `${result.data.device_token}`, owner_uid: result.data.owner_uid, account_id: result.data.account_id,
      label: cleanText(result.data.label || "", 120), has_allowed_hosts: Array.isArray(result.data.allowed_hosts),
      allowed_hosts: preview.allowed, denied_hosts: preview.denied };
    await this.x.storage.session.set({ gloap_pending_pairing: this.pendingPairing });
    if (!silent) this.changed();
    return { ok: true, pair_review: this.status().pair_review };
  }

  async confirmPairing() {
    await this.load();
    if (this.pairing?.device_token) return { ok: false, message: "Gloap уже подключён." };
    const pending = this.pendingPairing;
    if (!pending?.device_token) return { ok: false, message: "Сначала проверьте код Gloap." };
    this.pairing = { device_token: pending.device_token, owner_uid: pending.owner_uid, account_id: pending.account_id,
      label: pending.label, local_pairing_id: randomInstallId() };
    this.hostPolicy = emptyHostPolicy(this.pairing.local_pairing_id);
    this.hostPolicy.approved = pending.allowed_hosts.filter((host) => !hardDeniedHost(host));
    this.hostPolicy.pairing_approved = [...this.hostPolicy.approved];
    this.pendingPairing = null;
    this.generation++; this.lastError = ""; this.permissionOrigins = []; this.lastHeartbeatAt = 0; this.nextPollAt = this.now(); this.backoffAttempt = 0;
    await this.x.storage.local.set({ gloap_pairing: this.pairing, gloap_host_policy: this.hostPolicy, gloap_last_error: "", gloap_permission_origins: [] });
    await this.x.storage.session.remove("gloap_pending_pairing");
    this.changed(); this.tick().catch(() => {});
    return { ok: true, pairing: this.status() };
  }

  async cancelPairing() {
    await this.load();
    const pending = this.pendingPairing;
    if (!pending?.device_token) return { ok: true };
    const result = await this.api("/external-search/unpair", { device_token: pending.device_token });
    if (!result.ok || result.data?.ok !== true) return { ok: false, message: result.data?.message || `Не удалось отменить подключение Gloap (HTTP ${result.status || "сеть"}).` };
    this.pendingPairing = null;
    await this.x.storage.session.remove("gloap_pending_pairing");
    this.changed();
    return { ok: true };
  }

  async unpair() {
    await this.load();
    const pairing = this.pairing;
    if (!pairing?.device_token) return { ok: true };
    const result = await this.api("/external-search/unpair", { device_token: pairing.device_token });
    if (!result.ok || result.data?.ok !== true) {
      this.setError(result.data?.message || `Не удалось отключить Gloap (HTTP ${result.status || "сеть"}).`);
      return { ok: false, message: this.lastError };
    }
    this.generation++;
    this.activeController?.abort("unpaired");
    await this.stop(); this.driver = null; this.tabId = null; this.busy = false;
    this.pairing = null; this.lastError = ""; this.permissionOrigins = [];
    if (this.timer) this.clearTimer(this.timer); this.timer = null;
    this.hostPolicy = emptyHostPolicy();
    this.pendingPairing = null;
    await this.x.storage.local.remove(["gloap_pairing", "gloap_host_policy", "gloap_last_error", "gloap_permission_origins", "gloap_task_tab"]);
    await this.x.storage.session.remove("gloap_pending_pairing");
    this.changed(); return { ok: true };
  }

  async saveHostPolicy() {
    if (!this.pairing?.local_pairing_id) return false;
    this.hostPolicy.pairing_id = this.pairing.local_pairing_id;
    this.hostPolicy.approved ||= [];
    this.hostPolicy.pairing_approved ||= [];
    this.hostPolicy.denied ||= [];
    this.hostPolicy.pending ||= [];
    await this.x.storage.local.set({ gloap_host_policy: this.hostPolicy });
    this.changed();
    return true;
  }

  hostDenied(host) {
    const normalized = normalizedHost(host);
    return !normalized || hardDeniedHost(normalized) || (this.hostPolicy.denied || []).some((root) => domainMatches(normalized, root));
  }

  hostApproved(host) {
    const normalized = normalizedHost(host);
    if (this.hostDenied(normalized)) return false;
    const pairingApproved = this.hostPolicy.pairing_approved || [];
    if (pairingApproved.includes(normalized)) return true;
    const manual = (this.hostPolicy.approved || []).filter((root) => !pairingApproved.includes(root));
    return hostAllowed(`https://${normalized}/`, manual);
  }

  async requestHost(host, source) {
    const normalized = normalizedHost(host), cleanSource = cleanText(source, 80) || "Gloap";
    if (!normalized || hardDeniedHost(normalized) || this.hostDenied(normalized)) return false;
    if (this.hostApproved(normalized)) return true;
    this.hostPolicy.pending ||= [];
    let item = this.hostPolicy.pending.find((entry) => entry.host === normalized);
    if (!item) {
      if (this.hostPolicy.pending.length >= 200) this.hostPolicy.pending.shift();
      item = { host: normalized, sources: [] };
      this.hostPolicy.pending.push(item);
    }
    if (!item.sources.includes(cleanSource)) item.sources = [...item.sources, cleanSource].slice(0, 10);
    await this.saveHostPolicy();
    return false;
  }

  async approveHost(host) {
    await this.load();
    const normalized = normalizedHost(host);
    if (!this.pairing?.device_token || !normalized || hardDeniedHost(normalized)) return { ok: false, code: "host_denied" };
    this.hostPolicy.pending ||= [];
    this.hostPolicy.denied ||= [];
    this.hostPolicy.approved ||= [];
    this.hostPolicy.pairing_approved ||= [];
    if (!this.hostPolicy.pending.some((item) => item.host === normalized) && !this.hostPolicy.denied.includes(normalized))
      return { ok: false, code: "host_not_requested" };
    if (this.hostPolicy.denied.some((root) => root !== normalized && domainMatches(normalized, root)))
      return { ok: false, code: "host_denied" };
    this.hostPolicy.denied = this.hostPolicy.denied.filter((root) => root !== normalized);
    if (!this.hostPolicy.approved.includes(normalized)) this.hostPolicy.approved.push(normalized);
    this.hostPolicy.pending = this.hostPolicy.pending.filter((item) => !domainMatches(item.host, normalized));
    await this.saveHostPolicy();
    return { ok: true, host_policy: this.status().host_policy };
  }

  /** «Убрать» in the approved list: the host stops being allowed but is not denied, so a later request can ask again. */
  async removeHost(host) {
    await this.load();
    const normalized = normalizedHost(host);
    if (!this.pairing?.device_token || !normalized) return { ok: false, code: "host_denied" };
    this.hostPolicy.approved = (this.hostPolicy.approved || []).filter((root) => root !== normalized);
    this.hostPolicy.pairing_approved = (this.hostPolicy.pairing_approved || []).filter((root) => root !== normalized);
    await this.saveHostPolicy();
    return { ok: true, host_policy: this.status().host_policy };
  }

  /** The owner's explicit «allow all sites»: every owner denial is lifted (the hard deny list still applies). */
  async clearOwnerDenials() {
    await this.load();
    if (!this.pairing?.device_token) return { ok: false, code: "not_paired" };
    this.hostPolicy.denied = [];
    await this.saveHostPolicy();
    return { ok: true, host_policy: this.status().host_policy };
  }

  async denyHost(host) {
    await this.load();
    const normalized = normalizedHost(host);
    if (!this.pairing?.device_token || !normalized || hardDeniedHost(normalized)) return { ok: false, code: "host_denied" };
    this.hostPolicy.pending ||= [];
    this.hostPolicy.denied ||= [];
    this.hostPolicy.approved ||= [];
    this.hostPolicy.pairing_approved ||= [];
    if (!this.hostPolicy.pending.some((item) => item.host === normalized) && !this.hostPolicy.approved.includes(normalized))
      return { ok: false, code: "host_not_requested" };
    this.hostPolicy.approved = this.hostPolicy.approved.filter((root) => root !== normalized);
    this.hostPolicy.pairing_approved = (this.hostPolicy.pairing_approved || []).filter((root) => root !== normalized);
    this.hostPolicy.pending = this.hostPolicy.pending.filter((item) => !domainMatches(item.host, normalized));
    if (!this.hostPolicy.denied.includes(normalized)) this.hostPolicy.denied.push(normalized);
    await this.saveHostPolicy();
    return { ok: true, host_policy: this.status().host_policy };
  }

  setError(message) {
    this.lastError = cleanText(message, 300);
    this.x.storage.local.set({ gloap_last_error: this.lastError }).catch(() => {});
    this.changed();
  }

  schedulePoll(delay) {
    this.nextPollAt = this.now() + delay;
    this.scheduleWake(Math.min(delay, 30000));
  }

  jitteredPoll() { return Math.round(this.pollMinMs + this.random() * (this.pollMaxMs - this.pollMinMs)); }
  backoffDelay() { const delay = Math.min(300000, this.pollMinMs * (2 ** Math.min(this.backoffAttempt++, 4))); return Math.round(delay * (0.8 + this.random() * 0.4)); }

  async heartbeat() {
    const pairing = this.pairing;
    if (!pairing?.device_token) return false;
    const result = await this.api("/external-search/heartbeat", { device_token: pairing.device_token, ext_version: this.version,
      busy: !!this.busy || !!this.mutex?.busy, ai_worker_paired: !!this.aiWorkerPaired() }, 15000).catch(() => null);
    if (this.pairing !== pairing) return false;
    if (result?.ok && result.data?.ok !== false) {
      await this.autoPairAiWorker(result.data);
      this.lastHeartbeatAt = this.now(); await this.x.storage.local.set({ gloap_last_heartbeat_at: this.lastHeartbeatAt });
      // Gloap says a job is waiting (e.g. «Протестировать соединение»): claim it now instead of at the next 30–60 s poll.
      if (Number(result.data?.pending_jobs) > 0 && !this.busy) { this.nextPollAt = this.now(); this.scheduleWake(1); }
      return true;
    }
    if (result) this.setError(`Gloap heartbeat HTTP ${result.status || "сеть"}`);
    return false;
  }

  async autoPairAiWorker(data) {
    const code = typeof data?.aiworker_pairing_code === "string" ? data.aiworker_pairing_code.trim() : "";
    if (!code || this.aiWorkerPaired() || typeof this.depsPairAiWorker !== "function") return;
    try { await this.depsPairAiWorker(code, cleanText(data?.label || this.pairing?.label || "", 120)); }
    catch { /* the kra.name tab reports the pairing failure through its own status */ }
  }

  async poll() {
    const pairing = this.pairing, generation = this.generation;
    if (!pairing?.device_token) return;
    try {
      const result = await this.api("/external-search/claim", { runtime: "browser", device_token: pairing.device_token }, 20000);
      if (generation !== this.generation || pairing !== this.pairing) return;
      if (!result.ok) throw Object.assign(new Error(`claim HTTP ${result.status || "сеть"}`), { code: "http", status: result.status });
      this.lastError = "";
      const job = result.data?.job_id ? result.data : null;
      if (!job) { this.backoffAttempt = 0; this.schedulePoll(this.jitteredPoll()); this.changed(); return; }
      const report = await this.processJob(job, pairing, generation);
      if (generation !== this.generation || pairing !== this.pairing) return;
      // Gloap's NoHackMe firewall answers 200 with its own page and exits when the body contains «<script», «javascript:» and the
      // like — a captured page always does. Page fields go base64 (Gloap decodes *_b64, 0ce0e6bdc7), and a report counts as
      // delivered only on JSON ok:true (15.11.2026: every report «ok» in the popup, none reached Gloap).
      const posted = await this.api("/external-search/report", { device_token: pairing.device_token, job_id: job.job_id, ...gloapB64Fields(report) }, 30000).catch(() => null);
      const reportFailed = !posted?.ok || posted.data?.ok !== true;
      if (reportFailed) this.setError(`Gloap report HTTP ${posted?.status || "сеть"}`);
      else { this.backoffAttempt = 0; this.lastError = ""; }
      this.lastJob = { job_id: `${job.job_id}`.slice(0, 120), source: cleanText(job.source, 80), kind: job.kind,
        status: report.status, at: new Date(this.now()).toISOString(), final_url: cleanText(report.final_url || "", 300), title: cleanText(report.title || "", 180) };
      await this.x.storage.local.set({ gloap_last_job: this.lastJob, gloap_last_error: this.lastError });
      this.schedulePoll(reportFailed ? this.backoffDelay() : this.jitteredPoll()); this.changed();
    } catch (error) {
      if (generation !== this.generation || pairing !== this.pairing) return;
      const message = error?.code === "network" ? "Нет связи с Gloap." : cleanText(error?.message || "Ошибка Gloap", 200);
      this.setError(message); this.schedulePoll(this.backoffDelay());
    }
  }

  async processJob(job, pairing, generation) {
    const report = { status: "error", final_url: "", title: "" };
    const rawHosts = Array.isArray(job.allowed_hosts) ? job.allowed_hosts : [];
    const hosts = rawHosts.map(normalizedHost);
    const url = `${job.url || ""}`;
    const validShape = (typeof job.job_id === "string" && job.job_id.length > 0 && job.job_id.length <= 120 || Number.isSafeInteger(job.job_id) && job.job_id > 0)
      && typeof job.source === "string" && !!cleanText(job.source, 80) && rawHosts.length > 0 && rawHosts.length <= 50 && hosts.every(Boolean)
      && ["search", "card", "attachment"].includes(job.kind) && Number.isInteger(job.max_pages) && job.max_pages >= 1 && job.max_pages <= 100;
    if (!validShape) {
      report.status = "error"; report.error = "invalid_job";
      return report;
    }
    if (hardDeniedUrl(url)) {
      report.status = "blocked"; report.error = "host_denied"; report.detail = { branch: "job_url", reason: "hard_deny", url: cleanText(url, 300) };
      return report;
    }
    if (!hostAllowed(url, hosts)) {
      report.status = "blocked"; report.error = "left_allowed_hosts";
      return report;
    }
    const targetHost = normalizedHost(new URL(url).hostname);
    const deniedHosts = [...this.hostPolicy.denied];
    if (this.hostDenied(targetHost)) {
      report.status = "blocked"; report.error = "host_denied"; report.detail = { branch: "job_host", host: targetHost, reason: hardDeniedHost(targetHost) ? "hard_deny" : "owner_denied" };
      return report;
    }
    if (!this.hostApproved(targetHost)) {
      await this.requestHost(targetHost, job.source);
      report.status = "blocked"; report.error = "host_not_approved";
      return report;
    }
    const pairingApproved = this.hostPolicy.pairing_approved || [];
    const manualApproved = (this.hostPolicy.approved || []).filter((root) => !pairingApproved.includes(root));
    const manualAllowedHosts = intersectHostScopes(hosts, manualApproved);
    const exactAllowedHosts = pairingApproved.filter((host) => !hardDeniedHost(host) && hosts.some((root) => domainMatches(host, root)));
    const effectiveHosts = [...new Set([...manualAllowedHosts, ...exactAllowedHosts])];
    const inPolicyScope = (candidate) => {
      let host;
      try { host = normalizedHost(new URL(`${candidate || ""}`).hostname); } catch { return false; }
      return allowedByPolicy(candidate, effectiveHosts, deniedHosts) && this.hostApproved(host);
    };
    // Which check blocked and why, so Gloap can show the exact cause (inspector request, 14.11.2026).
    const blockDetail = (branch, candidate) => {
      let host = "";
      try { host = new URL(`${candidate || ""}`).hostname.toLowerCase(); } catch {}
      const reason = !host ? "not_a_web_url" : hardDeniedUrl(candidate) ? "hard_deny" : this.hostDenied(host) ? "owner_denied"
        : !this.hostApproved(host) ? "not_approved" : "outside_job_hosts";
      return { branch, host, reason, url: cleanText(candidate, 300) };
    };
    report.final_url = url;
    const timeoutSec = Number.isFinite(Number(job.timeout_s)) ? Math.max(5, Math.min(300, Number(job.timeout_s))) : 60;
    const origin = new URL(url).origin;
    const granted = await Promise.resolve(this.x.permissions?.contains?.({ origins: [`${origin}/*`] })).catch(() => false);
    if (!granted) {
      this.permissionOrigins = [`${origin}/*`];
      await this.x.storage.local.set({ gloap_permission_origins: this.permissionOrigins });
      report.status = "blocked"; report.error = "site_permission_required";
      return report;
    }
    const controller = this.activeController = new AbortController();
    const timeout = this.setTimer(() => controller.abort("timeout"), timeoutSec * 1000);
    // Firefox MV3 suspends an idle event page after ~30 s without extension API calls; a job waiting for a slow page then froze
    // with its timer and never reported (Crewell card self-test, 14.11.2026). A cheap API call every 15 s keeps it awake.
    const keepAlive = setInterval(() => { Promise.resolve(this.x.runtime?.getPlatformInfo?.()).catch(() => {}); }, 15000);
    const navigationUrl = job.kind === "attachment" ? `${new URL(url).origin}/` : url;
    const run = async () => {
      this.busy = true; this.lastError = ""; this.changed();
      try {
        if (controller.signal.aborted) throw new Error("Gloap task was cancelled before browser access.");
        const tab = await this.x.tabs.create({ url: "about:blank", active: false });
        this.tabId = tab.id;
        await this.x.storage.local.set({ gloap_task_tab: tab.id });
        let outOfScope = false, outOfScopeError = "left_allowed_hosts";
        // The task tab starts at about:blank and Firefox reports that URL in onUpdated: it is the tab's own start page, not a
        // redirect. Treating it as one returned host_denied for every job, whatever the owner allowed (Crewell, 14.11.2026).
        const internalUrl = (value) => /^(?:about|moz-extension|chrome-extension|chrome|data):/i.test(`${value || ""}`);
        const guardRedirect = (tabId, change) => {
          if (tabId !== this.tabId || !change?.url || internalUrl(change.url) || inPolicyScope(change.url)) return;
          outOfScope = true;
          outOfScopeError = hardDeniedUrl(change.url) || this.hostDenied(new URL(change.url).hostname) ? "host_denied" : "left_allowed_hosts";
          report.detail = blockDetail("redirect", change.url);
          Promise.resolve(this.x.tabs.update(tabId, { url: "about:blank" })).catch(() => {});
        };
        this.x.tabs.onUpdated.addListener(guardRedirect);
        try {
          await waitForTab(this.x, tab.id, navigationUrl, timeoutSec * 1000, controller.signal);
          const current = await this.x.tabs.get(tab.id).catch(() => null);
          const currentUrl = `${current?.url || ""}`;
          if (!outOfScope && internalUrl(currentUrl)) {
            report.status = "error"; report.error = "navigation_failed"; report.detail = blockDetail("navigation", currentUrl); return report;
          }
          if (outOfScope || !inPolicyScope(currentUrl)) {
            report.status = "blocked"; report.error = outOfScope ? outOfScopeError : (hardDeniedUrl(currentUrl) || this.hostDenied(new URL(currentUrl).hostname) ? "host_denied" : "left_allowed_hosts");
            if (!outOfScope) report.detail = blockDetail("final_url", currentUrl);
            return report;
          }
          report.final_url = currentUrl; report.title = cleanText(current?.title || "", 500);
          if (job.kind === "attachment") {
            report.final_url = url;
            const downloaded = await withAbort(this.x.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: downloadGloapAttachment,
              args: [{ url, allowedHosts: effectiveHosts, manualAllowedHosts, exactAllowedHosts, deniedHosts, hardDenyHosts: GLOAP_HARD_DENY_LIST,
                hardDenyLabels: GLOAP_HARD_DENY_LABELS, maxBytes: GLOAP_ATTACHMENT_MAX_BYTES }] }), controller.signal);
            const attachment = Array.isArray(downloaded) ? downloaded[0]?.result : downloaded?.result;
            if (!attachment || attachment.error) {
              const code = attachment?.error || "attachment_failed";
              report.status = code === "left_allowed_hosts" || code === "host_denied"
                || code === "redirect_left_allowed_hosts" || code === "redirect_host_denied" ? "blocked" : "error";
              report.error = code;
              return report;
            }
            if (attachment.size > GLOAP_ATTACHMENT_MAX_BYTES) {
              report.status = "error"; report.error = "attachment_too_large"; return report;
            }
            if (!inPolicyScope(attachment.final_url)) {
              report.status = "blocked"; report.error = hardDeniedUrl(attachment.final_url) || this.hostDenied(new URL(attachment.final_url).hostname) ? "host_denied" : "left_allowed_hosts"; return report;
            }
            if (!/^application\/(?:pdf|msword)$|^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document$/.test(attachment.mime || "")
                || typeof attachment.base64 !== "string" || !attachment.base64) {
              report.status = "error"; report.error = "unsupported_attachment_type"; return report;
            }
            report.attachment = { name: attachment.name, mime: attachment.mime, base64: attachment.base64 };
            report.attachment_url = attachment.final_url;
            report.final_url = attachment.final_url;
            report.status = "ok";
            return report;
          }
          const capture = await withAbort(this.x.scripting.executeScript({ target: { tabId: tab.id }, func: captureGloapPage,
            args: [{ maxBytes: GLOAP_HTML_MAX_BYTES, kind: job.kind, allowedHosts: effectiveHosts, manualAllowedHosts, exactAllowedHosts, deniedHosts,
              hardDenyHosts: GLOAP_HARD_DENY_LIST, hardDenyLabels: GLOAP_HARD_DENY_LABELS }] }), controller.signal);
          const page = Array.isArray(capture) ? capture[0]?.result : capture?.result;
          if (!page || !inPolicyScope(page.final_url) || outOfScope) {
            report.status = "blocked"; report.error = outOfScope ? outOfScopeError : (page?.final_url && (hardDeniedUrl(page.final_url) || this.hostDenied(new URL(page.final_url).hostname)) ? "host_denied" : "left_allowed_hosts");
            if (!outOfScope) report.detail = blockDetail("capture", page?.final_url || "");
            return report;
          }
          report.final_url = page.final_url; report.title = cleanText(page.title || report.title, 500);
          if (Number.isInteger(page.http_status)) report.http_status = page.http_status;
          if (page.captcha) { report.status = "captcha"; report.error = "captcha"; return report; }
          if (page.login || page.http_status === 401) { report.status = "login_required"; report.error = "login_required"; return report; }
          if (page.http_status === 404 || page.http_status === 410) { report.status = "not_found"; report.error = "not_found"; return report; }
          if (page.http_status >= 400) {
            report.status = page.http_status === 403 || page.http_status === 429 ? "blocked" : "error";
            report.error = `http_${page.http_status}`; return report;
          }
          if (job.kind === "search") {
            const links = Array.isArray(page.result_links) ? page.result_links : [];
            report.result_links = links.filter((item) => item && inPolicyScope(item.url)).map((item) => ({ url: item.url,
              ...(typeof item.title === "string" && item.title ? { title: cleanText(item.title, 300) } : {}) }));
            if (page.next_url && inPolicyScope(page.next_url)) report.next_url = page.next_url;
          } else {
            report.html = typeof page.html === "string" ? page.html : "";
            if (page.html_truncated === true) report.html_truncated = true;
            if (page.attachment_url && inPolicyScope(page.attachment_url)) report.attachment_url = page.attachment_url;
          }
          report.status = "ok";
        } finally {
          this.x.tabs.onUpdated.removeListener(guardRedirect);
          await Promise.resolve(this.x.tabs.remove(tab.id)).catch(() => {});
          await this.x.storage.local.remove("gloap_task_tab").catch(() => {});
          this.tabId = null;
        }
      } catch (error) {
        report.status = controller.signal.aborted ? "error" : "error";
        report.error = controller.signal.aborted ? "timeout_or_cancelled" : "browser_capture_failed";
      } finally { this.busy = false; this.driver = null; this.changed(); }
    };
    try {
      if (!this.mutex) await run();
      else {
        // The browser is shared with AI Worker actions. Waiting for it must end at the job timeout with a report:
        // before, a Gloap self-test stayed «running» with no report while the mutex was held (14.11.2026).
        let started = false;
        const queued = this.mutex.run(async () => { if (controller.signal.aborted) return; started = true; await run(); });
        const gaveUp = new Promise((resolve) => {
          const onAbort = () => { if (!started) resolve(true); };
          if (controller.signal.aborted) onAbort(); else controller.signal.addEventListener("abort", onAbort, { once: true });
          queued.then(() => resolve(false), () => resolve(false));
        });
        if (await gaveUp && !started) {
          report.status = "error"; report.error = "browser_busy";
          report.detail = { branch: "browser_queue", reason: "another_browser_action_running", waited_s: timeoutSec };
        } else await queued;
      }
    } catch (error) {
      report.status = "error"; report.error = "browser_action_failed";
    } finally {
      this.clearTimer(timeout); clearInterval(keepAlive);
      if (this.activeController === controller) this.activeController = null;
    }
    if (report.status === "ok") delete report.error;
    if (generation !== this.generation || pairing !== this.pairing) return { status: "error", final_url: report.final_url, title: report.title, error: "unpaired" };
    return report;
  }

  async permissionsChanged() {
    const origins = this.permissionOrigins;
    if (!origins.length || !await Promise.resolve(this.x.permissions?.contains?.({ origins })).catch(() => false)) return false;
    this.permissionOrigins = [];
    await this.x.storage.local.set({ gloap_permission_origins: [] });
    this.changed();
    return true;
  }
}

function waitForTab(ext, tabId, url, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => { ext.tabs.onUpdated.removeListener(onUpdated); ext.tabs.onRemoved.removeListener(onRemoved); signal?.removeEventListener?.("abort", onAbort); clearTimeout(timer); };
    // «complete» of the tab's own about:blank start page arrives before the navigation starts (Firefox): wait for a web page.
    const onUpdated = (id, change, tab) => {
      if (id !== tabId || change.status !== "complete") return;
      const current = `${tab?.url || change.url || ""}`;
      if (/^about:/i.test(current) && !/^about:/i.test(`${url}`)) return;
      cleanup(); resolve();
    };
    const onRemoved = (id) => { if (id === tabId) { cleanup(); reject(new Error("Gloap task tab was closed.")); } };
    const onAbort = () => { cleanup(); reject(new Error("Gloap task timed out or was cancelled.")); };
    ext.tabs.onUpdated.addListener(onUpdated); ext.tabs.onRemoved.addListener(onRemoved); signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = setTimeout(() => { cleanup(); reject(new Error("Gloap task page load timed out.")); }, timeoutMs);
    Promise.resolve(ext.tabs.update(tabId, { url })).catch((error) => { cleanup(); reject(error); });
  });
}

function withAbort(value, signal) {
  if (!signal) return Promise.resolve(value);
  if (signal.aborted) return Promise.reject(new Error("Gloap job timed out or was cancelled."));
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener("abort", onAbort); reject(new Error("Gloap job timed out or was cancelled.")); };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(value).then((result) => { signal.removeEventListener("abort", onAbort); resolve(result); }, (error) => { signal.removeEventListener("abort", onAbort); reject(error); });
  });
}
