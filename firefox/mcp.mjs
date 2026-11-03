// ADR 137: a manual MCP browser session in the owner's own browser — the same actions, policies and scope as the server's
// (runtime/webhub/src/browser-mcp.mjs), with the page logic shared from runtime/shared/program/browser-pages.mjs. The node
// pushes {t:"mcp", op} (claimed by its gateway for this browser); the outcome goes back as a «call» mcp_complete.
//
// The session lives in a window of its own (never the owner's tabs): visible, its tabs only, closed on release. While it
// lives the toolbar badge says «AI» and each of its pages shows a small «AI Worker · Остановить» label; «Остановить» (there
// or in the extension's window) or closing that window ends it — the core learns it (mcp_event stopped). A navigation the site
// sends outside allowed_hosts is stopped (the tab goes to about:blank); nothing outside the scope is read; cookies and
// passwords are never read; a screenshot is only of the session's own tab. click/fill/select/keypress wait while the owner
// himself types or clicks in that tab (busy person_using_browser).
//
// 0.4.0 (AW-47/48): the own window opens in front (focused, once) — before it opened unfocused, i.e. BEHIND the owner's
// window, and release closed it, so he never saw it; snapshot/read give the form's current values (secret fields only as
// «filled»), fill says whether the value landed (value_set); release may keep the window for the owner (keep_open); and the
// owner may hand one of his own tabs over to the AI from the popup («Передать эту вкладку ИИ», 10 minutes): browser_open
// attach:"handed_over" then works in that tab only — never another tab, never a new one; the owner navigating to another
// site or closing it ends the session with the reason; release only detaches (the tab and what was typed in it stay).
//
// 0.4.1 (AW-52/53): every operation ends within a bounded time. A page that does not run the extension's script (the browser
// froze or put the tab to sleep, the page is stuck in a loop or shows a dialog) answers `page_unresponsive` with the tab's
// state after 15 s instead of holding the session for minutes; each operation has its own deadline (read 25 s, an action
// 45 s, a file upload 180 s, a navigation 90 s) after which it answers `timeout` (hop: extension); a release never waits behind a hung operation.
//
// 0.4.2 (AW-54/55): the owner chooses how long a handed-over tab is the AI's (popup: 10/30/60 min … 4 h, his default per
// browser); the invitation and the active session have separate clocks — the session's end (ends_at), its idle deadline
// (15 min without a command) and its cap come from the core with each operation; ~2 minutes before the end the label on the
// page and the popup warn, and only the owner extends it («Продлить», his own click). `select` never opens the native picker:
// the option is set by the element's own value setter and confirmed in the page, input/change go to the site after the
// script returned (a slow change handler cannot hold the operation); an action is never injected into a page that is frozen
// or does not answer the label probe (a known failure, nothing done — not «unknown»); every failure says where (lost_at:
// page / extension) with the tab's state.

import { SCROLL, DETAIL_IDS, SCROLL_JOB_DESCRIPTION, LINKEDIN_FILTER_PILLS, STRUCTURE, CARDS, POST_LINK, rawCardForId, EXPAND, READ_PAGE, SNAPSHOT_RAW, WAIT_COMBO_OPTIONS, THREAD_MESSAGES, MCP_SEARCH, RESOLVE_REF, FIELD_VALUE, COMBO_OPTION_CLICK, controlView, verdictOf, fieldView, DOC_LOOK, cardsOf, scopedUrl, safeLinkedInUrl, safeLinkedInUrlReport, blockedLinkedInUrlHint, searchUrlReport, linkedinFilterReport, mergeLinkedInFilterReport, pageVerdict, detailCompleteness, readPageWithSafeRetry, shortHash } from "./program/browser-pages.mjs";
import { validateVaultOrigin } from "./password-vault.mjs";
import { PasswordReceipts } from "./password-receipts.mjs";

const PCONFIRM_KEY = "password_confirm";
const MAX_TABS = 5, MCP_SESSION_CAP = 4, MCP_SESSION_CAP_KEY = "mcp_session_cap", MCP_SESSIONS_KEY = "mcp_sessions", NAV_MS = 25000, HUMAN_MS = 10000, KEY = "mcp_session", HKEY = "mcp_handovers", DKEY = "mcp_handover_settings", PTABS_KEY = "mcp_password_tabs", OWN_KEY = "mcp_own_windows";
export const MCP_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const MCP_ATTACHMENT_CHUNK_BYTES = 512 * 1024;
export const MCP_ATTACHMENT_MAX_PAGES = 30;
// AW-54: the warning before a session in a handed-over tab ends (the core says the same: McpTabHandover::WARN_SECONDS)
const WARN_MS = 120000;
/** The owner's lifetime of a session (0.4.2 core: ends_at / idle_until / cap_at with each operation), as epoch ms. */
const lifeOf = (op) => op?.ends_at ? { endsAt: Date.parse(op.ends_at) || null, idleUntil: Date.parse(op.idle_until) || null, capAt: Date.parse(op.cap_at) || null, duration: Number(op.duration_minutes) || null } : {};
// AW-52: how long a page script may take, and each operation as a whole (the core gives up a little later: BrowserMcp)
const SCRIPT_MS = 15000, MARK_MS = 3000, DEADLINES = { read: 25000, attachment: 180000, upload: 180000, write: 45000, nav: 90000, open: 30000 };
const NAV = new Set(["navigate", "search", "follow", "back", "reload", "new_tab", "close_tab"]);
const HOUSEKEEPING_ACTIONS = new Set(["own_windows", "close_own_window"]);
export const opKind = (action) => action === "open" || action === "release" ? "open" : action === "attachment_read" ? "attachment" : action === "upload" ? "upload" : WRITE.has(action) || action === "close_own_window" ? "write" : NAV.has(action) ? "nav" : "read";
const POLICIES = ["linkedin_read_only", "web_read_only", "web_interactive"];
const PASSWORD_ACTIONS = new Set(["password_generate_fill", "password_fill", "password_fill_auto"]);
const PASSWORD_RECEIPT_ACTION = "password_receipt";
const WRITE = new Set(["click", "fill", "select", "keypress", "upload", ...PASSWORD_ACTIONS]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || 0));
function error(message, code = "invalid") { const e = new Error(message); e.code = code; return e; }

/** Content signatures only. Names and server-supplied MIME types never select an extractor. */
export function detectAttachmentType(value) {
  const b = value instanceof Uint8Array ? value : new Uint8Array(value || []);
  const ascii = (a, n) => String.fromCharCode(...b.slice(a, a + n));
  if (b.length >= 5 && ascii(0, 5) === "%PDF-") return "pdf";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (b.length >= 6 && /^GIF8[79]a$/.test(ascii(0, 6))) return "gif";
  if (b.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "webp";
  if (b.length >= 5 && ascii(0, 5) === "{\\rtf") return "rtf";
  if (b.length >= 4 && ascii(0, 4) === "PK\x03\x04") {
    // Office entry names are in the ZIP local headers near the beginning; the central directory may be
    // beyond the first transport chunk, so inspect the bounded prefix before looking for the directory.
    const prefix = new TextDecoder("utf-8", { fatal: false }).decode(b.subarray(0, Math.min(b.length, 65536)));
    if (/(?:^|\/)vbaProject\.bin(?:\0|$)/i.test(prefix)) return "macro-enabled-office";
    if (prefix.includes("word/document.xml")) return "docx";
    if (prefix.includes("xl/workbook.xml")) return "xlsx";
    const end = Math.min(b.length - 22, 0xffff);
    let eocd = -1;
    for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - end); i--) if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) { eocd = i; break; }
    if (eocd >= 0) {
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength), count = view.getUint16(eocd + 10, true), start = view.getUint32(eocd + 16, true);
      const decoder = new TextDecoder("utf-8", { fatal: false }); let p = start; const names = [];
      for (let i = 0; i < count && p + 46 <= b.length && view.getUint32(p, true) === 0x02014b50; i++) {
        const n = view.getUint16(p + 28, true), extra = view.getUint16(p + 30, true), comment = view.getUint16(p + 32, true);
        names.push(decoder.decode(b.slice(p + 46, p + 46 + n))); p += 46 + n + extra + comment;
      }
      if (names.some((n) => /(?:^|\/)vbaProject\.bin$/i.test(n))) return "macro-enabled-office";
      if (names.includes("word/document.xml")) return "docx";
      if (names.includes("xl/workbook.xml")) return "xlsx";
    }
    return "zip";
  }
  if (b.length && !b.includes(0) && (new TextDecoder("utf-8", { fatal: false }).decode(b.slice(0, Math.min(b.length, 4096))).length > 0)) return "text";
  return "unknown";
}

const ATTACHMENT_LABEL = /(?:download|attachment|attached\s+file|file\s+download|скачать|загрузить|вложени|файл|завантажити|вкладен)/iu;
const ATTACHMENT_EXT = /\.(?:pdf|docx?|xlsx?|csv|tsv|txt|md|rtf|odt|png|jpe?g|gif|webp)(?:$|[?#])/i;
function pdfLikeUrl(url) {
  try {
    const u = new URL(url), file = u.searchParams.get("file") || u.searchParams.get("filename") || "";
    return /\.pdf$/i.test(decodeURIComponent(u.pathname)) || /\.pdf$/i.test(file) || /(?:^|[?&])(?:format|type)=pdf(?:&|$)/i.test(u.search);
  } catch { return false; }
}
function pdfViewerSource(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "chrome-extension:" || !/\/index\.html$/i.test(u.pathname)) return "";
    for (const key of ["file", "src", "url"]) {
      const source = u.searchParams.get(key) || "";
      if (/^https?:/i.test(source) && pdfLikeUrl(source)) return source;
    }
  } catch { }
  return "";
}
export function isAttachmentLink(href, name = "", download = "", type = "") {
  return !!download || /^application\/(?:pdf|vnd\.openxmlformats-officedocument|rtf|vnd\.oasis\.opendocument)/i.test(type)
    || ATTACHMENT_EXT.test(`${href || ""}`) || ATTACHMENT_LABEL.test(`${name || ""} ${href || ""}`);
}

const SESSION_QUERY_KEY = /^(?:magic[_-]?token|token|auth(?:orization)?|session|sid|key|signature|sig|code|access[_-]?token|jwt)$/i;
const JWT_VALUE = /^(?:eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/;
const LOGOUT_LABEL = /(?:\blog[\s_-]*out\b|\bsign[\s_-]*out\b|выйти|вихід|вийти з)/iu;

/** Remove session and one-time query values before any page result leaves the extension. */
export function redactMcpUrl(raw, { logout = false } = {}) {
  let u; try { u = new URL(raw); } catch { return `${raw || ""}`; }
  if (u.username || u.password) return "";
  if (logout || /(?:^|\/)(?:log[\s_-]*out|sign[\s_-]*out)(?:\/|$)/i.test(u.pathname)) return `${u.origin}${u.pathname}`;
  if (!u.search && !u.hash) return `${raw || ""}`;
  const redact = (source) => source.replace(/(^|&)([^=&]+)(?:=([^&]*))?/g, (part, amp, rawKey, rawValue = "") => {
    let key = rawKey, value = rawValue;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch { }
    try { value = decodeURIComponent(rawValue.replace(/\+/g, " ")); } catch { }
    return SESSION_QUERY_KEY.test(key) || JWT_VALUE.test(value) ? `${amp}${rawKey}=•••` : part;
  });
  const query = redact(u.search.slice(1));
  const hash = redact(u.hash.slice(1));
  return `${u.origin}${u.pathname}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`;
}

function redactMcpResult(value, context = {}) {
  if (Array.isArray(value)) return value.map((item) => redactMcpResult(item, context));
  if (value && typeof value === "object") {
    const logout = !!value.danger || LOGOUT_LABEL.test(`${value.name || value.label || value.title || ""}`);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && /^(?:url|href|src)$/i.test(key)) out[key] = redactMcpUrl(item, { logout });
      else out[key] = redactMcpResult(item, { ...context, logout });
    }
    return out;
  }
  if (typeof value !== "string") return value;
  const withUrls = value.replace(/https?:\/\/[^\s"'<>]+/giu, (url) => redactMcpUrl(url, { logout: context.logout }));
  return withUrls.replace(/([?&])([^=&#\s"'<>]+)=([^&#\s"'<>]*)/gu, (part, amp, rawKey, rawValue) => {
    let key = rawKey, token = rawValue;
    try { key = decodeURIComponent(rawKey.replace(/\+/g, " ")); } catch { }
    try { token = decodeURIComponent(rawValue.replace(/\+/g, " ")); } catch { }
    return SESSION_QUERY_KEY.test(key) || JWT_VALUE.test(token) ? `${amp}${rawKey}=•••` : part;
  });
}

/** Page-context scanner for icon-only links and attachment blocks; intentionally self-contained for executeScript. */
export function MCP_ATTACHMENT_SCAN({ allowedHosts = [] } = {}) {
  const clean = (s, cap = 200) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, cap);
  const logoutLabel = /(?:\blog[\s_-]*out\b|\bsign[\s_-]*out\b|выйти|вихід|вийти з)/iu;
  const all = [...document.querySelectorAll("*")], index = (e) => all.indexOf(e);
  const allowed = (raw) => {
    try {
      const u = new URL(raw, location.href), host = u.hostname.toLowerCase(), here = location.hostname.toLowerCase();
      return /^https?:$/.test(u.protocol) && !u.username && !u.password
        && (host === here || allowedHosts.some((h) => host === `${h}`.toLowerCase() || host.endsWith(`.${`${h}`.toLowerCase()}`))) ? u.href : "";
    } catch { return ""; }
  };
  const attachmentLabel = /(?:attachments?|вложени\w*|файлы|файлів|файли|вкладення)/iu;
  const knownPath = (raw) => {
    try { const u = new URL(raw, location.href); return /\.(?:pdf|docx?|xlsx?|csv|tsv|txt|md|rtf|odt|png|jpe?g|gif|webp|bmp|tiff?)(?:$|[?#])/i.test(u.pathname)
      || /\/(?:attachments?|uploads?|storage|files?|cdn)(?:\/|$)/i.test(u.pathname)
      || /^(?:cdn|files?|media|uploads?)\./i.test(u.hostname); } catch { return false; }
  };
  const filename = (raw) => {
    try { const last = decodeURIComponent(new URL(raw, location.href).pathname.split("/").filter(Boolean).pop() || ""); return last && !/^(?:download|file|image|attachment)$/i.test(last) ? last : ""; } catch { return ""; }
  };
  const kindOf = (raw, isImage) => {
    if (isImage) return "image";
    const path = (() => { try { return new URL(raw, location.href).pathname; } catch { return raw || ""; } })();
    if (/\.pdf$/i.test(path)) return "pdf";
    if (/\.(?:docx?|rtf|odt|pages)$/i.test(path)) return "doc";
    if (/\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i.test(path)) return "image";
    return "other";
  };
  const candidatesIn = (root) => {
    const anchors = [...(root.querySelectorAll?.("a") || [])];
    const imgs = [...(root.querySelectorAll?.("img") || [])].filter((img) => !img.closest("a"));
    return [...anchors, ...imgs];
  };
  const declaredFrom = (text) => {
    const s = clean(text, 300);
    const a = s.match(/(?:attachments?|вложени\w*|файлы|файлів|файли|вкладення)\D{0,12}(\d{1,3})/iu);
    const b = s.match(/(\d{1,3})\D{0,12}(?:attachments?|вложени\w*|файлы|файлів|файли|вкладення)/iu);
    const n = Number(a?.[1] || b?.[1]); return Number.isInteger(n) && n >= 0 ? n : null;
  };
  const labels = all.filter((e) => {
    const tag = e.tagName.toLowerCase(), text = clean(e.getAttribute("aria-label") || e.innerText || e.textContent, 180);
    const explicit = !!tag.match(/^h[1-6]$/) || e.getAttribute("role") === "heading" || e.hasAttribute("aria-label");
    return (explicit || (text.length < 100 && !e.querySelector("a,img")))
      && attachmentLabel.test(text) && text.length < 180;
  });
  const blocks = [], blockRoots = [];
  for (const label of labels) {
    let root = label, chosen = null, best = null;
    const declared = declaredFrom(label.getAttribute("aria-label") || label.innerText || label.textContent);
    for (let depth = 0; root && root !== document.body && depth <= 7; depth++, root = root.parentElement) {
      const candidates = candidatesIn(root);
      if (candidates.length) {
        const score = candidates.length + (declared !== null && candidates.length >= declared ? 1000 : 0) - depth;
        if (!best || score > best.score) best = { root, candidates, score, depth };
        if (declared !== null && candidates.length >= declared) { chosen = { root, candidates }; break; }
        if (depth >= 3 && root.matches?.("section,article,[role='region'],[role='group'],main")) break;
      }
    }
    chosen ||= best;
    if (!chosen || blockRoots.some((r) => r === chosen.root || r.contains(chosen.root) || chosen.root.contains(r))) continue;
    blockRoots.push(chosen.root);
    const text = clean(chosen.root.innerText || chosen.root.textContent, 3000);
    const items = [];
    for (const node of chosen.candidates) {
      const anchor = node.tagName.toLowerCase() === "a" ? node : null;
      const img = anchor?.querySelector("img") || (node.tagName.toLowerCase() === "img" ? node : null);
      const rawHref = anchor?.getAttribute("href") || "", rawSrc = img?.getAttribute("src") || "";
      const href = rawHref ? allowed(rawHref) : "", src = rawSrc ? allowed(rawSrc) : "";
      const dataSrc = img && ["data-src", "data-original", "data-lazy-src"].map((a) => img.getAttribute(a)).find(Boolean);
      const pending = (!!img && (!rawSrc || /^data:/i.test(rawSrc) || !src)) || (!!dataSrc && (!rawSrc || /^data:/i.test(rawSrc))) || /\bloading\s*(?:\.{1,3}|…)?|завантаж|загрузк/iu.test(clean(node.parentElement?.innerText || node.parentElement?.textContent, 200));
      const url = href || (src && !/^data:/i.test(src) ? src : "");
      const alt = img?.getAttribute("alt") || img?.getAttribute("title") || "";
      const iconTitle = anchor?.querySelector("svg title")?.textContent || "";
      const name = clean(anchor?.getAttribute("aria-label") || anchor?.getAttribute("title") || alt || iconTitle
        || filename(url || rawHref || rawSrc) || anchor?.innerText || anchor?.textContent, 200);
      if (url || pending) items.push({ element_index: index(anchor || node), tag: anchor ? "a" : "img", href: href || "", src: src || "", url,
        name: name || `Вложение ${items.length + 1} (картинка)`, kind: kindOf(url || rawHref || rawSrc, !!img), loading: !!pending,
        attachment_ref: true, is_image: !!img });
    }
    const count = items.filter((item) => item.url).length;
    blocks.push({ name: clean(label.getAttribute("aria-label") || label.innerText || label.textContent, 120) || "Attachments",
      element_index: index(chosen.root), declared_count: declared, candidate_count: items.length, found_count: count,
      loading: items.some((item) => item.loading) || /\bloading\s*(?:\.{1,3}|…)?|завантаж|загрузк/iu.test(text) || (declared !== null && count < declared),
      attachments: items });
  }
  const attachments = blocks.flatMap((block) => block.attachments);
  const visualLinks = [];
  let linkNumber = 0;
  for (const a of all.filter((e) => e.tagName?.toLowerCase() === "a" && e.hasAttribute("href"))) {
    const href = allowed(a.getAttribute("href")); if (!href) continue;
    const img = a.querySelector("img"), icon = a.querySelector("svg,[data-icon],[class*='file'],i[class*='attach'],i[class*='file']");
    const inside = blockRoots.some((root) => root.contains(a));
    if (!img && !icon && !inside && !knownPath(href)) continue;
    linkNumber++;
    const name = clean(a.getAttribute("aria-label") || a.getAttribute("title") || img?.getAttribute("alt") || img?.getAttribute("title")
      || a.querySelector("svg title")?.textContent || filename(href) || a.innerText || a.textContent, 200) || `Вложение ${linkNumber} (картинка)`;
    const logout = /(?:^|\/)(?:logout|log-out|signout|sign-out)(?:\/|$)/i.test(new URL(href).pathname) || logoutLabel.test(name);
    const attachmentRef = inside || knownPath(href);
    visualLinks.push({ name, href, element_index: index(a), tag: "a", role: "link", kind: "navigation_open",
      attachment_ref: attachmentRef, danger: logout });
    if (attachmentRef && !attachments.some((item) => item.element_index === index(a)))
      attachments.push({ element_index: index(a), tag: "a", href, src: "", url: href, name, kind: kindOf(href, !!img), loading: false, attachment_ref: true, is_image: !!img });
  }
  return { links: visualLinks, attachments, blocks: blocks.map(({ name, element_index, declared_count, candidate_count, found_count, loading }) =>
    ({ name, element_index, declared_count, candidate_count, found_count, loading })), loading: blocks.some((block) => block.loading) };
}

/** Scroll one recognized attachment section to trigger native lazy-image loading, without clicking anything. */
export function MCP_ATTACHMENTS_SCROLL({ element_index } = {}) {
  const node = [...document.querySelectorAll("*")][Number(element_index)];
  try { node?.scrollIntoView?.({ block: "center", behavior: "instant" }); } catch { }
  return { scrolled: !!node };
}

/** Sanitized page HTML keeps scoped links and images while removing scripts, form contents and unsafe attributes. */
export function MCP_READ_HTML({ allowedHosts = [] } = {}) {
  const clone = document.body?.cloneNode(true); if (!clone) return "";
  const secretKey = /^(?:magic[_-]?token|token|auth(?:orization)?|session|sid|key|signature|sig|code|access[_-]?token|jwt)$/i;
  const jwtValue = /^(?:eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/;
  const logoutLabel = /(?:\blog[\s_-]*out\b|\bsign[\s_-]*out\b|выйти|вихід|вийти з)/iu;
  clone.querySelectorAll("script,style,noscript,form,input,textarea,select,button,iframe,[contenteditable],[hidden]").forEach((e) => e.remove());
  const redact = (raw, logout = false) => {
    try {
      const u = new URL(raw, location.href), host = u.hostname.toLowerCase(), here = location.hostname.toLowerCase();
      if (!/^https?:$/.test(u.protocol) || u.username || u.password || !(host === here || allowedHosts.some((h) => host === `${h}`.toLowerCase() || host.endsWith(`.${`${h}`.toLowerCase()}`)))) return "";
      if (logout || /(?:^|\/)(?:logout|log-out|signout|sign-out)(?:\/|$)/i.test(u.pathname)) return `${u.origin}${u.pathname}`;
      const q = u.search.slice(1).replace(/(^|&)([^=&]+)(?:=([^&]*))?/g, (part, amp, key, value = "") => {
        let k = key, v = value; try { k = decodeURIComponent(key.replace(/\+/g, " ")); } catch { } try { v = decodeURIComponent(value.replace(/\+/g, " ")); } catch { }
        return secretKey.test(k) || jwtValue.test(v) ? `${amp}${key}=•••` : part;
      });
      return `${u.origin}${u.pathname}${q ? `?${q}` : ""}`;
    } catch { return ""; }
  };
  clone.querySelectorAll("*").forEach((e) => {
    const logout = e.tagName.toLowerCase() === "a" && logoutLabel.test(`${e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.textContent || ""}`);
    for (const a of [...e.attributes]) {
      if (["role", "aria-label"].includes(a.name)) continue;
      if (e.tagName.toLowerCase() === "a" && a.name === "href") { const url = redact(a.value, logout); if (url) e.setAttribute("href", url); else e.removeAttribute(a.name); continue; }
      if (e.tagName.toLowerCase() === "img" && a.name === "src") { const url = redact(a.value); if (url) e.setAttribute("src", url); else e.removeAttribute(a.name); continue; }
      e.removeAttribute(a.name);
    }
  });
  return clone.innerHTML.slice(0, 200000);
}

function filenameFromResponse(response, url) {
  const cd = response.headers?.get?.("content-disposition") || "";
  const utf = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = cd.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  let name = "";
  try { name = decodeURIComponent(utf || ""); } catch { }
  name ||= (plain?.[1] || plain?.[2] || "").trim();
  if (!name) { try { name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "attachment"); } catch { name = "attachment"; } }
  return name.replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 200) || "attachment";
}

/** Extension-context fetch with bounded, manually checked redirects. Cookies remain in the browser request. */
export async function fetchAttachmentBytes(fetchImpl, url, { scope, ensurePermission, maxBytes = MCP_ATTACHMENT_MAX_BYTES, maxRedirects = 5 } = {}) {
  let current = scope?.(url) || null;
  if (!current) throw error("attachment URL is outside this browser session", "out_of_scope");
  let response = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const origin = new URL(current).origin;
    if (ensurePermission) await ensurePermission(origin);
    response = await fetchImpl(current, { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
    if (response.type === "opaqueredirect" || response.status === 0) throw error("the browser did not expose a redirect safely; open the direct attachment link from a fresh snapshot", "redirect_unavailable");
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.get?.("location");
      if (!location) throw error("attachment redirect has no destination", "invalid_attachment");
      const next = scope?.(new URL(location, current).href) || null;
      if (!next) throw error("attachment redirect left the allowed browser hosts", "out_of_scope");
      current = next; continue;
    }
    break;
  }
  if (!response || [301, 302, 303, 307, 308].includes(response.status)) throw error("too many attachment redirects", "too_many_redirects");
  if (!response.ok) throw error(`attachment download failed (${response.status})`, "attachment_download_failed");
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw error(`attachment exceeds the ${Math.round(maxBytes / 1048576)} MB limit`, "attachment_too_large");
  const chunks = []; let size = 0;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel().catch(() => {}); throw error(`attachment exceeds the ${Math.round(maxBytes / 1048576)} MB limit`, "attachment_too_large"); }
      chunks.push(value);
    }
  } else {
    const b = new Uint8Array(await response.arrayBuffer()); size = b.byteLength;
    if (size > maxBytes) throw error(`attachment exceeds the ${Math.round(maxBytes / 1048576)} MB limit`, "attachment_too_large");
    chunks.push(b);
  }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, name: filenameFromResponse(response, current), url: current };
}

/** Runs in the page's isolated content-script world for same-origin files, preserving the owner's site credentials. */
export async function MCP_ATTACHMENT_FETCH({ url, stage = "start", offset = 0, limit = 512 * 1024, maxBytes = 20 * 1024 * 1024 }) {
  const key = "__aiwMcpAttachment";
  if (stage === "clear") { delete globalThis[key]; return { cleared: true }; }
  if (stage === "start") {
    let current = new URL(url, location.href).href, response = null;
    for (let hop = 0; hop <= 5; hop++) {
      response = await fetch(current, { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
      if (response.type === "opaqueredirect" || response.status === 0) return { needs_background: true };
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const loc = response.headers.get("location"); if (!loc) throw new Error("redirect has no destination");
      const next = new URL(loc, current);
      if (next.origin !== location.origin) return { needs_background: true, redirect_to: next.href };
      current = next.href;
    }
    if (!response || [301, 302, 303, 307, 308].includes(response.status)) throw new Error("too many redirects");
    if (!response.ok) throw new Error(`download failed (${response.status})`);
    const declared = Number(response.headers.get("content-length") || 0); if (declared > maxBytes) throw new Error("attachment_too_large");
    const reader = response.body?.getReader?.(); const parts = []; let size = 0;
    if (reader) for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > maxBytes) { await reader.cancel().catch(() => {}); throw new Error("attachment_too_large"); } parts.push(value); }
    else { const b = new Uint8Array(await response.arrayBuffer()); size = b.length; if (size > maxBytes) throw new Error("attachment_too_large"); parts.push(b); }
    const bytes = new Uint8Array(size); let p = 0; for (const part of parts) { bytes.set(part, p); p += part.length; }
    const cd = response.headers?.get?.("content-disposition") || "";
    const utf = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
    const plain = cd.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
    let name = "";
    try { name = decodeURIComponent(utf || ""); } catch { }
    name ||= (plain?.[1] || plain?.[2] || "").trim();
    if (!name) { try { name = decodeURIComponent(new URL(current).pathname.split("/").pop() || "attachment"); } catch { name = "attachment"; } }
    name = name.replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 200) || "attachment";
    globalThis[key] = { bytes, name, url: response.url || current };
  }
  const s = globalThis[key];
  if (!s?.bytes) throw new Error("attachment download state expired");
  const start = Math.max(0, Number(offset) || 0), end = Math.min(s.bytes.length, start + Math.max(1, Number(limit) || 512 * 1024));
  let binary = ""; for (let i = start; i < end; i += 0x8000) binary += String.fromCharCode(...s.bytes.subarray(i, Math.min(end, i + 0x8000)));
  return { name: s.name, url: s.url, size: s.bytes.length, offset: start, next_offset: end < s.bytes.length ? end : null, chunk: btoa(binary) };
}

/** Runs in the page: the label of a live session with its «Остановить», and the time of the owner's last own input in this tab. */
export const MCP_MARK = ({ on, text, stop, extend = "", pause = "", warn = false, session_id = "" }) => {
  const ext = globalThis.browser ?? globalThis.chrome;
  if (!globalThis.__aiwMcpHuman) {
    globalThis.__aiwMcpHuman = { at: 0, modified: false };
    for (const t of ["pointerdown", "keydown", "wheel", "input", "change", "click"]) addEventListener(t, (e) => {
      if (!e.isTrusted) return;
      if (["pointerdown", "keydown"].includes(t)) globalThis.__aiwMcpHuman.at = Date.now();
      if (["input", "change", "click"].includes(t)) globalThis.__aiwMcpHuman.modified = true;
    }, true);
  }
  let host = document.getElementById("__aiw_mcp");
  if (!on) { host?.remove(); return { human_ms: globalThis.__aiwMcpHuman.at ? Date.now() - globalThis.__aiwMcpHuman.at : null, human_modified: globalThis.__aiwMcpHuman.modified === true }; }
  if (!host) {
    host = document.createElement("aiw-mcp"); host.id = "__aiw_mcp";
    host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:12px;bottom:12px";
    const root = host.attachShadow({ mode: "closed" });
    const btn = "font:inherit;border:0;border-radius:999px;padding:3px 10px;background:#fff;color:#4c1d95;cursor:pointer";
    root.innerHTML = `<div style="font:13px/1.3 system-ui,sans-serif;background:#4c1d95;color:#fff;border-radius:999px;padding:6px 8px 6px 12px;display:flex;gap:8px;align-items:center;box-shadow:0 2px 8px rgba(0,0,0,.3)"><span></span><button type="button" data-x="extend" hidden style="${btn}"></button><button type="button" data-x="pause" hidden style="${btn}"></button><button type="button" data-x="stop" style="${btn}"></button></div>`;
    // only the owner's own click (a page script's click is not trusted): stop, or extend by the time he chose (AW-54)
    for (const [x, cmd] of [["stop", "mcp_stop"], ["extend", "mcp_extend"], ["pause", "mcp_pause"]]) root.querySelector(`[data-x=${x}]`).addEventListener("click", (e) => { if (e.isTrusted) Promise.resolve(ext?.runtime?.sendMessage?.({ cmd, session_id })).catch(() => {}); });
    host.__aiwRoot = root;
    document.documentElement.appendChild(host);
  }
  const root = host.__aiwRoot;
  if (root) {
    root.querySelector("span").textContent = text; root.querySelector("[data-x=stop]").textContent = stop;
    const b = root.querySelector("[data-x=extend]"); b.textContent = extend; b.hidden = !extend;
    const pb = root.querySelector("[data-x=pause]"); pb.textContent = pause; pb.hidden = !pause;
    root.firstElementChild.style.background = warn ? "#b45309" : "#4c1d95";
  }
  return { human_ms: globalThis.__aiwMcpHuman.at ? Date.now() - globalThis.__aiwMcpHuman.at : null, human_modified: globalThis.__aiwMcpHuman.modified === true };
};

/** Runs only in a tracked extension-owned MCP tab and returns a boolean, never field values or page content. */
export const MCP_UNSAVED = () => {
  for (const e of document.querySelectorAll("input,textarea,select,[contenteditable='true']")) {
    if (e.tagName === "INPUT") {
      const type = (e.getAttribute("type") || "text").toLowerCase();
      if (type === "file" && e.files?.length) return true;
      if (["checkbox", "radio"].includes(type) ? e.checked !== e.defaultChecked : e.value !== e.defaultValue) return true;
    } else if (e.tagName === "TEXTAREA" && e.value !== e.defaultValue) return true;
    else if (e.tagName === "SELECT" && [...e.options].some((o) => o.selected !== o.defaultSelected)) return true;
    else if (e.isContentEditable && `${e.innerText || ""}`.trim()) return true;
  }
  return globalThis.__aiwMcpHuman?.modified === true;
};

/** Runs in the exact page world: assign only to an input[type=file] and read back its selected File metadata. */
export const MCP_FILE_UPLOAD = async ({ selector, index, name, mime, size, sha256, data_base64, expectedUrl, expectedOrigin }) => {
  const fail = (code) => ({ error: code, code, stage: code });
  if (location.href !== expectedUrl || location.origin !== expectedOrigin) return fail("navigation_changed");
  const e = document.querySelectorAll(selector || "*")[Number(index) || 0];
  if (!e || !e.isConnected || e.tagName !== "INPUT" || (e.getAttribute("type") || "").toLowerCase() !== "file") return fail("not_file_input");
  let data, transfer;
  try {
    const binary = atob(data_base64); data = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
    const file = new File([data], name, { type: mime });
    transfer = new DataTransfer(); transfer.items.add(file); e.files = transfer.files;
    e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true }));
  } catch (error) { return fail(error?.name === "AbortError" ? "cancelled" : "cancelled"); }
  const selected = e.files?.[0];
  if (!selected) return fail("cancelled");
  let actualHash = null;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await selected.arrayBuffer());
    actualHash = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
  } catch { /* the browser may not expose SubtleCrypto on this page */ }
  const readback = { name: selected.name, size: selected.size, mime: selected.type || "", sha256: actualHash };
  if (readback.name !== name || readback.size !== Number(size) || readback.mime !== mime || actualHash && actualHash !== sha256) return { ...fail("readback_mismatch"), readback };
  return { readback, hash_verified: actualHash !== null };
};

/** Runs in the page: resolve once by the snapshot fingerprint, then act on the current element. */
export const MCP_ELEMENT = (r) => {
  const clean = (s, n = 200) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, n);
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16).padStart(8, "0"); };
  // the same fingerprint as RESOLVE_REF in runtime/shared/program/browser-pages.mjs (AW-189): keep both in step
  const editorRoot = (frame) => {
    if (frame?.tagName !== "IFRAME") return null;
    try { const doc = frame.contentDocument, body = doc?.body; return body ? (doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') || (body.isContentEditable || doc.designMode === "on" ? body : null)) : null; }
    catch { return null; }
  };
  const richEditable = (e) => !!e && !e.matches?.("input,textarea") && (e.isContentEditable || (e.hasAttribute("contenteditable") && e.getAttribute("contenteditable") !== "false") || (e.getAttribute("role") || "").toLowerCase() === "textbox"
    || (e.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && e.isContentEditable) || !!editorRoot(e));
  const editorName = (e) => {
    const labels = (node) => {
      const out = [];
      if (node.labels) for (const label of node.labels) out.push(label.innerText || label.textContent || "");
      if (node.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === node.id) out.push(label.innerText || label.textContent || "");
      const wrapper = node.closest?.("label"); if (wrapper) out.push(wrapper.innerText || wrapper.textContent || "");
      const ids = clean(node.getAttribute("aria-labelledby"));
      if (ids) for (const id of ids.split(/\s+/)) { const label = document.getElementById(id); if (label) out.push(label.innerText || label.textContent || ""); }
      return out.map((x) => clean(x)).filter(Boolean);
    };
    let region = e, backing = null;
    for (let depth = 0; region && depth < 6 && !backing; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== e);
      if (!fields.length) continue;
      const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
      backing = fields.sort((a, b) => distance(e, a) - distance(e, b))[0];
    }
    return [e.getAttribute("aria-label"), e.getAttribute("placeholder"), ...labels(e), backing?.getAttribute("aria-label"), backing?.getAttribute("placeholder"),
      ...(backing ? labels(backing) : []), e.getAttribute("title"), e.getAttribute("name")].map((x) => clean(x)).find(Boolean) || "";
  };
  // a form field with no label, aria-label, placeholder or name is named by the caption just before it in its form group
  // («Message *» above Freelancermap's bare <textarea id="cover-letter">), then by its id: an unnamed field was dropped (AW-195)
  const fieldCaption = (x) => {
    if (!x?.matches?.('textarea,select,input:not([type="hidden"])')) return "";
    for (let n = x, depth = 0; n && n !== document.body && depth < 4; n = n.parentElement, depth++)
      for (let p = n.previousElementSibling, k = 0; p && k < 3; p = p.previousElementSibling, k++) {
        if (p.matches('input,textarea,select') || p.querySelector('input,textarea,select')) continue;
        const c = p.cloneNode(true); c.querySelectorAll('button,[role=button],a,svg,[aria-hidden="true"],.d-none,[hidden]').forEach((y) => y.remove());
        const t = `${c.textContent || ""}`.replace(/\s+/g, " ").replace(/[\s*:]+$/, "").trim();
        if (t.length >= 2 && t.length <= 60) return t;
      }
    return `${x.id || ""}`.replace(/[-_]+/g, " ").trim().slice(0, 60);
  };
  const rowSelector = '[role="row"],[role="listitem"],tr,li,article,[role="article"],[data-thread-id],[data-message-id],.zA';
  const fp = (x) => {
    const role = (x.getAttribute("role") || "").toLowerCase(), tag = x.tagName.toLowerCase();
    const gmailRow = /(^|\.)mail\.google\.com$/i.test(location.hostname) && x.classList.contains("zA");
    const rowLevel = /^(row|listitem|article|link|tab|treeitem|gridcell)$/.test(role) || x.matches('tr,li,article,[role="article"]') || gmailRow;
    const explicit = richEditable(x) ? editorName(x) : clean(x.getAttribute("aria-label") || x.getAttribute("title") || x.getAttribute("data-tooltip") || x.getAttribute("data-original-title") || x.getAttribute("placeholder") || x.labels?.[0]?.innerText);
    let name = explicit;
    if (!name && rowLevel) { const copy = x.cloneNode(true); copy.querySelectorAll("button,[role=button],[role=menuitem],svg,[aria-hidden=true]").forEach((n) => n.remove()); name = clean(copy.innerText || copy.textContent, 160); }
    name ||= clean(x.innerText || x.textContent, 160) || (x.getAttribute("name") || "").trim().slice(0, 160) || fieldCaption(x);
    const root = x.matches(rowSelector) ? x : x.closest(rowSelector) || x.parentElement || x, bits = []; let n = x, depth = 0;
    while (n && n !== document.body && depth++ < 8) {
      const stable = [n.id, n.getAttribute("role"), n.getAttribute("data-testid"), n.getAttribute("data-thread-id"), n.getAttribute("data-message-id"), n.getAttribute("data-legacy-thread-id"), n.getAttribute("data-legacy-message-id"), n.getAttribute("href")].filter(Boolean).join("|");
      bits.push(`${n.tagName.toLowerCase()}:${[...n.classList].slice(0, 2).join(".")}:${stable}`);
      if (n === root) break; n = n.parentElement;
    }
    const copy = root?.cloneNode?.(true);
    copy?.querySelectorAll?.('[contenteditable],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,iframe').forEach((n) => n.remove());
    const rowText = clean(copy?.innerText || copy?.textContent, 500), hrefs = [...(root?.querySelectorAll?.("a[href]") || [])].slice(0, 8).map((a) => a.href).join("|");
    return { role: role || (richEditable(x) ? "textbox" : tag === "a" ? "link" : tag), name, path_hash: hash(`${bits.reverse().join("/")}::${rowText}::${hrefs}::${name}`), tag, type: (x.getAttribute("type") || "").toLowerCase() };
  };
  const same = (x) => {
    if (!x || !x.isConnected || !x.getClientRects().length) return false;
    const got = fp(x), expected = r.fingerprint;
    const roleMatches = got.role === (expected?.role || r.role || got.role)
      || (r.comboboxOption && expected?.role === "option" && got.role === got.tag);
    return got.tag === r.tag && got.type === (r.type || "") && roleMatches
      && got.name === r.name && (!expected?.path_hash || got.path_hash === expected.path_hash);
  };
  const all = document.querySelectorAll("*"); let e = document.querySelectorAll(r.selector || "*")[r.index] || null, resolvedIndex = Number(r.index) || 0;
  if (!same(e) && r.fingerprint?.path_hash) {
    const matches = []; const limit = Math.min(all.length, 10000);
    for (let i = 0; i < limit; i++) if (same(all[i])) { matches.push(i); if (matches.length > 1) break; }
    if (matches.length !== 1) return { error: "stale element ref: the page changed and this target is gone or ambiguous; take a new snapshot", code: "stale_ref" };
    resolvedIndex = matches[0]; e = all[resolvedIndex];
  }
  if (!same(e)) return { error: "stale element ref: the page changed; take a new snapshot", code: "stale_ref" };
  if (r.action === "resolve") return { ok: true, selector: r.selector || "*", index: resolvedIndex };
  if (r.action !== "select") e.scrollIntoView({ block: "center", inline: "nearest" });
  const fire = (t) => e.dispatchEvent(new Event(t, { bubbles: true }));
  const pointerClick = (target, focus = false) => {
    const rect = target.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const Pointer = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
    const send = (type, bubbles = true) => target.dispatchEvent(new Pointer(type, { bubbles, cancelable: true, composed: true,
      clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons: /down$/.test(type), pointerId: 1, pointerType: "mouse", isPrimary: true }));
    send("pointerover"); send("pointerenter", false); send("mouseover"); send("mouseenter", false);
    send("pointerdown"); send("mousedown");
    if (focus) {
      target.focus?.();
      if (document.activeElement !== target) target.dispatchEvent(new FocusEvent("focus", { bubbles: false, composed: true }));
    }
    send("pointerup"); send("mouseup"); send("click");
  };
  const comboInputForToggle = () => {
    const locator = r.comboboxInput;
    if (locator) {
      const candidate = document.querySelectorAll(locator.selector || "*")[locator.index];
      if (candidate?.isConnected && (candidate.tagName === "INPUT" || candidate.getAttribute("role") === "combobox")) return candidate;
    }
    if (e.getAttribute("role") === "combobox") return e;
    const host = e.closest?.('select-component,[class*="select2"],[class*="choices"],[class*="react-select"],[class*="tom-select"],[class*="chosen"],[class*="select"],[class*="dropdown"],[class*="combobox"],[class*="autocomplete"]') || e.parentElement;
    return host?.querySelector?.('input:not([type="hidden"]):not([type="password"])') || null;
  };
  const comboHost = (toggle, input) => {
    const selector = 'select-component,[class*="select2"],[class*="choices"],[class*="react-select"],[class*="tom-select"],[class*="chosen"],[class*="select"],[class*="dropdown"],[class*="combobox"],[class*="autocomplete"]';
    const ancestors = (node) => { const out = []; for (let p = node; p && p !== document.body; p = p.parentElement) out.push(p); return out; };
    const ta = ancestors(toggle), ia = ancestors(input);
    return ta.find((p) => p.matches?.(selector) && p.contains?.(input))
      || ia.find((p) => p.matches?.(selector) && p.contains?.(toggle))
      || ta.slice(1).find((p) => ia.includes(p)) || toggle?.parentElement || input?.parentElement || null;
  };
  const comboSelection = (toggle, input) => {
    const host = comboHost(toggle, input) || toggle?.parentElement;
    const fields = [...(host?.querySelectorAll?.('select,input[type="hidden"]') || [])].filter((x) => x?.isConnected && x !== input && x !== toggle);
    const distance = (a, b) => {
      const path = new Map(); let node = a, d = 0;
      while (node) { path.set(node, d++); node = node.parentElement; }
      node = b; d = 0; while (node && !path.has(node)) { d++; node = node.parentElement; }
      return node ? d + path.get(node) : 999;
    };
    const backing = fields.map((field) => {
      const sameName = !!input?.name && field.name === input.name;
      const links = [input?.id, input?.name, input?.getAttribute?.("data-value-for"), input?.getAttribute?.("aria-controls"), r.comboboxControlsId].filter(Boolean);
      const linked = links.includes(field.id) || links.includes(field.getAttribute("data-for")) || links.includes(field.getAttribute("data-input"));
      if (field.tagName === "INPUT" && (field.type || field.getAttribute("type")) === "hidden" && !linked && !sameName) return null;
      return { field, score: (linked ? 100 : 0) + (sameName ? 50 : 0) + (field.tagName === "SELECT" ? 5 : 0) - distance(input || toggle, field) };
    }).filter(Boolean).sort((a, b) => b.score - a.score)[0]?.field || null;
    const backingValue = `${backing?.value ?? ""}`;
    const shown = clean(toggle?.innerText || toggle?.textContent || input?.innerText || input?.textContent, 200);
    const placeholder = /^(?:please select|select(?: an? option)?|choose(?: an? option)?|--+|выберите|оберіть)$/i;
    const usableShown = shown && !placeholder.test(shown) && !/^[⌄▼▾▿∨×+]+$/u.test(shown) ? shown : "";
    const native = backing?.tagName === "SELECT" ? [...backing.options || []].find((option) => option.selected && `${option.value}` === backingValue) : null;
    let selected_option = null;
    if (backingValue) {
      const id = backing?.tagName === "INPUT" && /(?:^|[_-])id$/i.test(backing.name || "") ? backingValue : "";
      selected_option = { label: clean(native?.label || native?.text || usableShown || backingValue), value: backingValue, ...(id ? { id } : {}) };
    } else if (usableShown) {
      const id = toggle?.getAttribute?.("data-id") || input?.getAttribute?.("data-id") || "";
      selected_option = { label: usableShown, value: toggle?.getAttribute?.("data-value") || input?.getAttribute?.("data-value") || id || usableShown, ...(id ? { id } : {}) };
    }
    const hiddenIdPresent = fields.some((field) => {
      const sameName = !!input?.name && field.name === input.name;
      const links = [input?.id, input?.name, input?.getAttribute?.("data-value-for"), input?.getAttribute?.("aria-controls"), r.comboboxControlsId].filter(Boolean);
      const linked = links.includes(field.id) || links.includes(field.getAttribute("data-for")) || links.includes(field.getAttribute("data-input"));
      return field.tagName === "INPUT" && (field.type || field.getAttribute("type")) === "hidden" && (linked || sameName)
      && /(?:^|[_-])(?:id|value|selected)(?:$|[_-])/i.test(`${field.name || ""} ${field.id || ""}`) && `${field.value ?? ""}` !== "";
    });
    return { selected_option, backing_value: backingValue, visible_value_text: shown, active_descendant: toggle?.getAttribute?.("aria-activedescendant") || input?.getAttribute?.("aria-activedescendant") || null,
      hidden_id_present: hiddenIdPresent };
  };
  // the popup a widget renders right after itself; a sibling that is another field's widget (the next select2 with its own
  // open list) is not this one's popup, or a closed toggle counted as already open and never said it opened
  const comboAdjacent = (host) => {
    const next = host?.nextElementSibling;
    return next && !next.matches?.('input:not([type="hidden"]),select,textarea,[role="combobox"]') && !next.querySelector?.('input:not([type="hidden"]),select,textarea,[role="combobox"]') ? next : null;
  };
  const comboPopupRoots = (toggle, input) => {
    const host = comboHost(toggle, input), popupSelector = '[role="listbox"],[role="menu"],[role="dialog"],[data-popup],ul,[class*="popup"],[class*="menu"],[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]';
    const optionSelector = '[role="option"],option,li,.dropdown-item,.select-option,.vs__dropdown-option,[data-option],[data-id],[data-value]';
    const regions = [host, comboAdjacent(host)].filter(Boolean), candidates = new Set();
    for (const region of regions) {
      if (region.matches?.(popupSelector)) candidates.add(region);
      for (const child of region.querySelectorAll?.(popupSelector) || []) candidates.add(child);
    }
    for (const root of document.querySelectorAll(popupSelector)) candidates.add(root);
    const visible = (x) => !!x?.getClientRects?.().length;
    const hasVisibleOptions = (root) => (root.matches?.(optionSelector) && visible(root)) || [...(root.querySelectorAll?.(optionSelector) || [])].some(visible);
    return new Set([...candidates].filter((root) => visible(root) && hasVisibleOptions(root)));
  };
  const comboExpanded = (toggle, input, controlsId = "", beforePopups = new Set()) => {
    if ([toggle, input].some((x) => `${x?.getAttribute?.("aria-expanded") || ""}`.toLowerCase() === "true")) return true;
    const ids = `${toggle?.getAttribute?.("aria-controls") || ""} ${toggle?.getAttribute?.("aria-owns") || ""} ${input?.getAttribute?.("aria-controls") || ""} ${input?.getAttribute?.("aria-owns") || ""} ${controlsId || ""}`.trim().split(/\s+/).filter(Boolean);
    const optionSelector = '[role="option"],option,li,.dropdown-item,.select-option,.vs__dropdown-option,[data-option],[data-id],[data-value]';
    const roots = ids.map((id) => document.getElementById(id)).filter(Boolean);
    const visibleOptions = (root) => !!root && ((root.matches?.(optionSelector) && root.getClientRects().length > 0) || [...root.querySelectorAll?.(optionSelector) || []].some((x) => x.getClientRects().length > 0));
    if (roots.some((root) => root.getClientRects().length > 0 && visibleOptions(root))) return true;
    const host = comboHost(toggle, input), adjacent = comboAdjacent(host);
    return [...comboPopupRoots(toggle, input)].some((root) => !beforePopups.has(root) || host?.contains?.(root) || adjacent === root || adjacent?.contains?.(root));
  };
  const waitForCombo = async (toggle, input, controlsId = "", beforePopups = new Set(), timeout = 400) => {
    const start = Date.now();
    while (!comboExpanded(toggle, input, controlsId, beforePopups) && Date.now() - start < timeout) await new Promise((resolve) => setTimeout(resolve, 40));
    return comboExpanded(toggle, input, controlsId, beforePopups);
  };
  const comboClearHost = (target) => {
    const selector = 'select-component,[class*="select2"],[class*="choices"],[class*="react-select"],[class*="tom-select"],[class*="chosen"],[class*="select"],[class*="dropdown"],[class*="combobox"],[class*="autocomplete"]';
    for (let p = target; p && p !== document.body; p = p.parentElement)
      if (p.matches?.(selector) && (p.getAttribute?.("role") === "combobox" || p.querySelector?.('[role="combobox"],input:not([type="hidden"]):not([type="password"])'))) return p;
    return null;
  };
  const isComboClear = (target, ref) => !!comboClearHost(target)
    && /(?:clear|reset|remove|очистить|сбросить|очистити|скинути)/i.test(`${ref?.name || ""} ${target?.className || ""} ${target?.getAttribute?.("aria-label") || ""} ${target?.getAttribute?.("title") || ""} ${target?.getAttribute?.("data-testid") || ""}`);
  const comboControlIn = (host) => host?.matches?.('[role="combobox"],input:not([type="hidden"]):not([type="password"])') ? host
    : host?.querySelector?.('[role="combobox"],input:not([type="hidden"]):not([type="password"])') || null;
  const sameSelection = (a, b) => a.backing_value === b.backing_value && a.visible_value_text === b.visible_value_text
    && JSON.stringify(a.selected_option) === JSON.stringify(b.selected_option);
  const pressEscape = (targets) => {
    const target = document.activeElement || targets.find(Boolean);
    if (!target) return;
    const opts = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
    target.dispatchEvent(new KeyboardEvent("keydown", opts)); target.dispatchEvent(new KeyboardEvent("keyup", opts));
  };
  const selectionChanged = (before, after, targets, allowEscape = true) => {
    if (sameSelection(before, after)) return null;
    if (allowEscape) pressEscape(targets);
    return { ok: false, code: "selection_changed", message: "The combobox selection/form value changed while opening. It was not restored; the owner must re-check the form value before continuing.", before, after };
  };
  if (r.action === "fill") {
    if ((e.getAttribute("type") || "").toLowerCase() === "password" || /(?:^|\s)(?:cc-[a-z-]+|one-time-code|current-password|new-password)(?:\s|$)/i.test(e.getAttribute("autocomplete") || "")) return { error: "field is not editable", code: "blocked_action" };
    e.focus();
    if (e.isContentEditable) { document.execCommand("selectAll", false); document.execCommand("insertText", false, r.value); }
    else if (e.tagName === "INPUT" && (r.role === "combobox" || e.getAttribute("role") === "combobox" || ["aria-autocomplete", "aria-controls", "aria-owns", "aria-expanded"].some((a) => e.hasAttribute(a))
      || !!e.closest?.("select-component") || /(?:select2|choices|react[-_]?select|tom[-_]?select|chosen|autocomplete|combobox)/i.test(`${e.parentElement?.className || ""}`))) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const keyEvent = (type, key, extra = {}) => e.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...extra }));
      if (e.value) {
        keyEvent("keydown", "Backspace");
        setter.call(e, "");
        e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
        keyEvent("keyup", "Backspace");
      }
      for (const character of `${r.value}`) {
        keyEvent("keydown", character);
        keyEvent("keypress", character, { charCode: character.charCodeAt(0), which: character.charCodeAt(0) });
        setter.call(e, `${e.value}${character}`);
        e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: character }));
        keyEvent("keyup", character);
      }
      fire("change");
    }
    else {
      // as typing does: the browser's own insertText (beforeinput/input that React, Vue and masks hear), else the native
      // setter (React's value tracker sees the change) with an InputEvent; then change
      let done = false;
      try { e.select?.(); done = (r.value === "" ? document.execCommand("delete", false) : document.execCommand("insertText", false, r.value)) && e.value === r.value; } catch { }
      if (!done) {
        Object.getOwnPropertyDescriptor(e.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set.call(e, r.value);
        e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: r.value }));
      }
      fire("change");
    }
  } else if (r.action === "select") {
    // AW-55: never opens the native picker (no focus, click, showPicker or debugger): the value is set as the browser's own
    // setter does (React's tracker sees it) and confirmed here; input/change go to the site's handlers only after this script
    // returned, so a slow change handler can never hold the operation (its effect shows in the readback)
    const norm = (x) => `${x ?? ""}`.trim().toLowerCase();
    const o = [...e.options].find((x) => x.value === r.value) || [...e.options].find((x) => norm(x.label) === norm(r.value) || norm(x.text) === norm(r.value));
    if (!o) return { error: "no such option", code: "invalid" };
    if (o.disabled) return { error: "that option is disabled", code: "invalid" };
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(e, o.value);
    if (e.value !== o.value) e.selectedIndex = o.index;
    const set = e.value === o.value;
    setTimeout(() => { fire("input"); fire("change"); }, 0);
    return { ok: true, value: o.value, label: (o.label || o.text || "").trim().slice(0, 200), value_set_now: set, events: "dispatched_after_return" };
  } else if (r.action === "keypress") {
    e.focus();
    const opts = { key: r.key, bubbles: true, cancelable: true };
    const go = e.dispatchEvent(new KeyboardEvent("keydown", opts)); e.dispatchEvent(new KeyboardEvent("keyup", opts));
    if (go && r.key === "Enter" && e.tagName === "INPUT" && e.form) { if (e.form.requestSubmit) e.form.requestSubmit(); else e.form.submit(); }
  } else if (r.action === "click" && r.kind === "combobox_toggle") {
    const input = comboInputForToggle(), controlsId = r.comboboxControlsId || "", beforePopups = comboPopupRoots(e, input);
    const before = comboSelection(e, input), wasExpanded = comboExpanded(e, input, controlsId, beforePopups);
    pointerClick(e, true);
    return (async () => {
      const allowKeys = r.policy !== "web_read_only" && r.policy !== "linkedin_read_only";
      let changed = selectionChanged(before, comboSelection(e, input), [e, input], allowKeys);
      if (changed) return changed;
      if (wasExpanded) return { ok: true, opened_by: null, expanded: comboExpanded(e, input, controlsId, beforePopups) };
      const pointerExpanded = await waitForCombo(e, input, controlsId, beforePopups, 400);
      changed = selectionChanged(before, comboSelection(e, input), [e, input], allowKeys);
      if (changed) return changed;
      if (pointerExpanded) return { ok: true, opened_by: "pointer", expanded: true };
      if (!allowKeys) return { ok: true, opened_by: null, expanded: false };
      const active = document.activeElement === e || document.activeElement === input ? document.activeElement : null;
      const targets = [...new Set([active, e, input].filter((x) => x?.isConnected))];
      const key = (target, value, altKey = false) => {
        target.focus?.();
        const opts = { key: value, code: value, altKey, bubbles: true, cancelable: true };
        target.dispatchEvent(new KeyboardEvent("keydown", opts)); target.dispatchEvent(new KeyboardEvent("keyup", opts));
      };
      for (const target of targets) {
        key(target, "ArrowDown");
          changed = selectionChanged(before, comboSelection(e, input), [target, e, input], allowKeys);
        if (changed) return changed;
        const arrowExpanded = await waitForCombo(e, input, controlsId, beforePopups, 100);
        changed = selectionChanged(before, comboSelection(e, input), [target, e, input], allowKeys);
        if (changed) return changed;
        if (arrowExpanded) return { ok: true, opened_by: "keyboard_arrow_down", expanded: true };
        key(target, "ArrowDown", true);
        changed = selectionChanged(before, comboSelection(e, input), [target, e, input], allowKeys);
        if (changed) return changed;
        const altArrowExpanded = await waitForCombo(e, input, controlsId, beforePopups, 100);
        changed = selectionChanged(before, comboSelection(e, input), [target, e, input], allowKeys);
        if (changed) return changed;
        if (altArrowExpanded) return { ok: true, opened_by: "keyboard_alt_arrow_down", expanded: true };
      }
      return { ok: true, opened_by: null, expanded: comboExpanded(e, input, controlsId, beforePopups) };
    })();
  } else if (r.action === "click" && isComboClear(e, r)) {
    const host = comboClearHost(e), input = comboControlIn(host);
    if (!input) return { error: "the combobox clear control has no matching widget", code: "stale_ref" };
    pointerClick(e, false);
    return (async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const selection = comboSelection(input, input), hiddenIdPresent = selection.hidden_id_present;
      const cleared = !selection.selected_option && !hiddenIdPresent;
      return { ok: cleared, ...(cleared ? {} : { code: "clear_failed", message: "The combobox clear control did not remove its selected value; the owner must re-check the form." }),
        combobox_clear: true, cleared, selected_option: selection.selected_option, hidden_id_present: hiddenIdPresent };
    })();
  } else if (r.action === "click" && (r.comboboxOption || r.role === "option")) {
    pointerClick(e, false);
    return { ok: true };
  } else e.click();
  return { ok: true };
};

/** Runs in the page: the link of a ref is still there with the same address and name. */
export const MCP_LINK = ({ href, name }) => [...document.querySelectorAll("a[href]")].some((a) => a.isConnected && a.getClientRects().length && a.href === href && (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 200) === name);

/** Runs in each frame: expose only visible password-field labels and constraints, never the field value. */
export const PASSWORD_FIELDS_RAW = () => {
  const all = [...document.querySelectorAll("*")], clean = (s, n = 160) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, n);
  const fields = [...document.querySelectorAll('input[type="password"]')].filter((e) => e.getClientRects().length > 0).slice(0, 30).map((e) => ({
    element_index: all.indexOf(e), tag: "input", type: "password", name: clean(e.getAttribute("aria-label") || e.getAttribute("title") || e.labels?.[0]?.innerText || e.getAttribute("placeholder") || e.getAttribute("name") || "Пароль"),
    filled: !!e.value, maxlength: e.maxLength >= 0 ? e.maxLength : null, minlength: e.minLength > 0 ? e.minLength : null, pattern: e.getAttribute("pattern") || "",
  }));
  return { origin: location.origin, fields };
};

/** Recheck a password ref in its original frame. It returns metadata only, never value or length. */
export const PASSWORD_FIELD_INFO = ({ index, name }) => {
  const all = document.querySelectorAll("*"), e = all[index];
  if (!e || !e.isConnected || !e.getClientRects().length || e.tagName !== "INPUT" || (e.getAttribute("type") || "").toLowerCase() !== "password") return { error: "password field is gone or changed", code: "stale_ref" };
  const currentName = `${e.getAttribute("aria-label") || e.getAttribute("title") || e.labels?.[0]?.innerText || e.getAttribute("placeholder") || e.getAttribute("name") || "Пароль"}`.replace(/\s+/g, " ").trim().slice(0, 160);
  if (currentName !== name) return { error: "password field changed; take a new snapshot", code: "stale_ref" };
  return { origin: location.origin, protocol: location.protocol, name: currentName, maxlength: e.maxLength >= 0 ? e.maxLength : null, minlength: e.minLength > 0 ? e.minLength : null, pattern: e.getAttribute("pattern") || "" };
};

/** Writes one secret into one password input and emits normal input/change events; deliberately returns no readback. */
export const PASSWORD_FIELD_FILL = ({ index, name, value, expectedOrigin }) => {
  if (typeof expectedOrigin !== "string" || location.origin !== expectedOrigin) return { error: "password field belongs to another origin", code: "origin_mismatch" };
  const all = document.querySelectorAll("*"), e = all[index];
  if (!e || !e.isConnected || !e.getClientRects().length || e.tagName !== "INPUT" || (e.getAttribute("type") || "").toLowerCase() !== "password") return { error: "password field is gone or changed", code: "stale_ref" };
  const currentName = `${e.getAttribute("aria-label") || e.getAttribute("title") || e.labels?.[0]?.innerText || e.getAttribute("placeholder") || e.getAttribute("name") || "Пароль"}`.replace(/\s+/g, " ").trim().slice(0, 160);
  if (currentName !== name || typeof value !== "string") return { error: "password field changed; take a new snapshot", code: "stale_ref" };
  e.focus(); let done = false;
  try { e.select(); done = document.execCommand("insertText", false, value) && e.value === value; } catch { }
  if (!done) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, value);
    e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
  }
  e.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
};

/** The origins a session's scope needs from the browser (the owner grants them once in the extension's window). */
export function mcpOrigins(policy, hosts) {
  if (policy === "linkedin_read_only") return ["https://www.linkedin.com/*"];
  return hosts.flatMap((h) => [`https://${h}/*`, `https://*.${h}/*`, `http://${h}/*`, `http://*.${h}/*`]);
}

class McpSession {
  /** deps: {ext, call(method, body, opts) — the agent's call over the node, log, changed() — repaint, dev (a local build: 127.0.0.1 with a port may be a scope)} */
  constructor(deps, manager = null) {
    this.manager = manager; this.x = deps.ext; this.callCore = deps.call; this.log = deps.log || (() => {}); this.changed = () => manager ? manager.changed() : (deps.changed || (() => {}))(); this.onOutcome = deps.onOutcome || (() => {}); this.dev = !!deps.dev;
    this.fetchImpl = deps.fetch || globalThis.fetch?.bind(globalThis);
    this.navMs = deps.navMs || NAV_MS; this.settleMs = deps.settleMs ?? 12000;
    this.vault = deps.vault || null; this.confirmPassword = deps.confirmPassword || null;
    this.passwordReceipts = new PasswordReceipts({ ext: this.x, onUpdate: (sessionId, receipt) => this.callCore("mcp_event", { session_id: sessionId,
      event: "receipt", operation_id: Number(receipt.operation_id), receipt }, { timeoutMs: 15000 }) });
    this.scriptMs = deps.scriptMs || SCRIPT_MS; this.deadlines = { ...DEADLINES, ...(deps.deadlines || {}) };
    this.s = null; this.loaded = null; this.queue = Promise.resolve(); this._handovers = []; this.running = null; this.token = 0; this.opening = false; this.navigationEpoch = new Map();
    this.passwordTabs = null;
    const x = this.x;
    this.onUpdated = (id, info) => {
      if (this.own(id) && (info.url || info.status === "loading")) this.navigationEpoch.set(id, (this.navigationEpoch.get(id) || 0) + 1);
      if (info.url) { this.handoverMoved(id, info.url); this.trackOwnTab(id, info.url).catch(() => {}); }
      if (this.own(id) && info.url) {
        const live = this.s;
        this.watch(id, info.url);
        if (this.s === live && live) {
          try { live.origin = new URL(this.scoped(info.url) || "").origin; } catch { live.origin = null; }
          this.save(); this.changed();
        }
      }
      if (info.status === "complete") {
        if (this.own(id)) this.mark(id).catch(() => {});
        else this.monitorOwnTab(id).catch(() => {});
      }
    };
    // a popup the site opens from the session's own window is closed; the owner's handed-over tab is his: nothing is closed there
    this.onCreated = (tab) => { if (tab.openerTabId != null && this.own(tab.openerTabId) && !this.s?.attached) Promise.resolve(x.tabs.remove(tab.id)).catch(() => {}); };
    this.onRemoved = (id) => {
      this.navigationEpoch.delete(id);
      this.clearPasswordTab(id).catch(() => {});
      this.removeTrackedTab(id).catch(() => {});
      if (this.handovers.some((h) => h.tab === id)) this.revoke(this.handovers.find((h) => h.tab === id).id, "tab_closed").catch(() => {});
      const s = this.s; if (!s || !this.own(id)) return;
      if (s.attached) { if ([...s.tabs.values()].includes(id) && !s.closing) this.stop("the owner closed the handed-over tab", "owner_closed_tab").catch(() => {}); return; }
      for (const [n, t] of s.tabs) if (t === id) s.tabs.delete(n); if (!s.tabs.size && !s.closing) this.stop("the owner closed the session's window").catch(() => {}); else this.save();
    };
    this.onWindowRemoved = (wid) => { this.removeTrackedWindow(wid).catch(() => {}); const s = this.s; if (s && s.windowId === wid && !s.closing) this.stop("the owner closed the session's window").catch(() => {}); };
    x.tabs.onUpdated.addListener(this.onUpdated); x.tabs.onCreated?.addListener(this.onCreated); x.tabs.onRemoved.addListener(this.onRemoved); x.windows?.onRemoved?.addListener?.(this.onWindowRemoved);
  }

  own(tabId) { return !!this.s && [...this.s.tabs.values()].includes(tabId); }
  /** A tab some live session of this browser works in — never unmarked by another instance (review 24.10.2026). */
  heldByLiveSession(tabId) { return this.own(tabId) || (!!this.manager && [...this.manager.sessions.values()].some((m) => m !== this && m.own(tabId))); }
  /** The browser listeners this instance added — removed with the session, so ended sessions leave none behind (review 24.10.2026). */
  dispose() {
    const x = this.x; clearTimeout(this.timer); clearTimeout(this.warnTimer);
    x.tabs.onUpdated.removeListener?.(this.onUpdated); x.tabs.onCreated?.removeListener?.(this.onCreated); x.tabs.onRemoved.removeListener?.(this.onRemoved); x.windows?.onRemoved?.removeListener?.(this.onWindowRemoved);
  }
  scoped(url) {
    const s = this.s;
    if (this.dev && s?.hosts.includes("127.0.0.1")) { try { const u = new URL(url); if (u.hostname === "127.0.0.1" && /^https?:$/.test(u.protocol)) return u.href; } catch { } }
    // the dev build only (smoke tests): an allowed test host on a local port, e.g. https://vault.example.com:57479 mapped to 127.0.0.1
    if (this.dev) { try { const u = new URL(url); if (u.port && u.protocol === "https:" && (s?.hosts || []).includes(u.hostname)) return u.href; } catch { } }
    return scopedUrl(url, s?.policy, s?.hosts || []);
  }
  status() {
    const s = this.s; if (!s) return null;
    // AW-54: the time left (the earlier of the owner's end and the idle deadline), the warning and whether «Продлить» can add time
    const life = s.endsAt ? { ends_at: new Date(s.endsAt).toISOString(), idle_until: s.idleUntil ? new Date(s.idleUntil).toISOString() : null, lease_until: new Date(s.leaseUntil).toISOString(),
      cap_at: s.capAt ? new Date(s.capAt).toISOString() : null, duration_minutes: s.duration || null, remaining_s: Math.max(0, Math.round((s.leaseUntil - Date.now()) / 1000)),
      ends_by: s.idleUntil && s.idleUntil < s.endsAt ? "idle" : "duration", warn: s.leaseUntil - Date.now() <= WARN_MS, extendable: !s.capAt || s.endsAt < s.capAt } : null;
    return { session_id: s.id, policy: s.policy, purpose: s.purpose || "browser", hosts: s.hosts, since: s.startedAt, tabs: s.tabs.size, tab_id: s.tabs.get(s.current) ?? null, attached: !!s.attached,
      origin: s.origin || null, lease_until: new Date(s.leaseUntil).toISOString(), remaining_s: Math.max(0, Math.round((s.leaseUntil - Date.now()) / 1000)),
      ...(s.attached ? { title: s.title || "" } : {}), ...(life ? { life } : {}), ...(s.paused ? { paused: true } : {}) };
  }
  /** The label on the session's page: who works there, and near the end the warning with «Продлить» (owner only). */
  markText() {
    const s = this.s, base = s?.attached ? "AI Worker: ИИ работает в этой вкладке" : "AI Worker: ИИ работает в этом окне";
    const origin = s?.origin || "сайт не открыт", policy = s?.policy === "web_interactive" ? "действия разрешены" : s?.policy === "housekeeping" ? "служебный сеанс" : "только чтение";
    const left = s ? Math.max(0, s.leaseUntil - Date.now()) : 0, mins = Math.max(1, Math.ceil(left / 60000)), warn = left <= WARN_MS;
    const text = s?.endsAt
      ? `${warn ? `AI Worker: сеанс ИИ закончится через ${mins} мин${s.idleUntil && s.idleUntil < s.endsAt ? " (ИИ ничего не делает)" : ""}` : `${base} · осталось ${mins} мин`} · ${origin} · ${policy}`
      : `${base} · осталось ${mins} мин · ${origin} · ${policy}`;
    return { text: s?.paused ? `AI Worker: ИИ на паузе · ${origin}` : text, stop: "Остановить", pause: s && s.purpose !== "housekeeping" ? (s.paused ? "Продолжить" : "Пауза") : "", session_id: s?.id, ...(s?.endsAt ? { extend: warn && (!s.capAt || s.endsAt < s.capAt) ? "Продлить" : "", warn } : {}) };
  }
  /** The tabs the owner handed over and the AI has not attached yet (the popup shows them with «Отозвать»). */
  pending() { const now = Date.now(); return this.handovers.filter((h) => h.expires > now).map((h) => ({ id: h.id, tab: h.tab, origin: h.origin, title: h.title, expires_at: new Date(h.expires).toISOString(), duration_minutes: h.duration || null })); }

  // ── state that outlives the service worker (storage.local) ──
  get handovers() { return this.manager ? this.manager.handovers : this._handovers; }
  set handovers(v) { if (this.manager) this.manager.handovers = v; else this._handovers = v; }
  async load() { if (this.manager) return this.manager.load(); return this.loaded || Promise.resolve(); }
  async restore(k) {
    if (!k?.id) return;
    const alive = [];
    for (const [n, t] of k.tabs || []) if (await Promise.resolve(this.x.tabs.get(t)).catch(() => null)) alive.push([n, t]);
    if ((!alive.length && k.purpose !== "housekeeping") || Date.now() > k.leaseUntil + 60000) {
      this.lostId = k.id;
      for (const [, t] of alive) await (k.attached || k.wrote ? this.unmark(t) : Promise.resolve(this.x.tabs.remove(t)).catch(() => {}));
      if (!k.attached && k.wrote) await this.markOwnWindowReleased(k.id);
      return;
    }
    this.s = { ...k, tabs: new Map(alive), refs: new Map(k.refs || []), passwordTouched: !!k.passwordTouched, paused: !!k.paused };
    this.arm();
  }
  save() {
    const s = this.s; if (!s) return Promise.resolve();
    if (this.manager) return this.manager.persist();
    return this.x.storage.local.set({ [KEY]: { id: s.id, policy: s.policy, purpose: s.purpose || "browser", hosts: s.hosts, windowId: s.windowId, tabs: [...s.tabs], current: s.current, next: s.next, version: s.version,
      refs: [...s.refs], leaseUntil: s.leaseUntil, startedAt: s.startedAt, attached: !!s.attached, origin: s.origin || null, title: s.title || "", wrote: !!s.wrote,
      endsAt: s.endsAt || null, idleUntil: s.idleUntil || null, capAt: s.capAt || null, duration: s.duration || null, passwordTouched: !!s.passwordTouched, paused: !!s.paused, linkedinFilters: s.linkedinFilters || null } }).catch(() => {});
  }
  async passwordTabList() {
    if (this.manager) {
      if (!this.manager.passwordTabsPromise) this.manager.passwordTabsPromise = this.x.storage.session.get(PTABS_KEY).catch(() => ({})).then((o) => { this.manager.passwordTabsCache = Array.isArray(o?.[PTABS_KEY]) ? o[PTABS_KEY] : []; return this.manager.passwordTabsCache; });
      return this.manager.passwordTabsPromise;
    }
    if (!this.passwordTabs) { const o = await this.x.storage.session.get(PTABS_KEY).catch(() => ({})); this.passwordTabs = Array.isArray(o?.[PTABS_KEY]) ? o[PTABS_KEY] : []; }
    return this.passwordTabs;
  }
  async passwordTabUsed(tabId) { return (await this.passwordTabList()).some((x) => x.tabId === tabId); }
  async markPasswordTab(tabId, origin) {
    const list = await this.passwordTabList(); if (!list.some((x) => x.tabId === tabId)) list.push({ tabId, origin });
    await this.x.storage.session.set({ [PTABS_KEY]: list });
  }
  async clearPasswordTab(tabId) {
    const list = await this.passwordTabList(), next = list.filter((x) => x.tabId !== tabId);
    if (next.length !== list.length) { this.passwordTabs = next; await this.x.storage.session.set({ [PTABS_KEY]: next }); }
  }
  saveHandovers() { return Promise.resolve(this.x.storage.local.set({ [HKEY]: this.handovers })).catch(() => {}); }

  async ownRecords() {
    if (this.manager) {
      if (!this.manager.ownRecordsPromise) this.manager.ownRecordsPromise = this.x.storage.local.get(OWN_KEY).catch(() => ({})).then((s) => { this.manager.ownRecordsCache = Array.isArray(s?.[OWN_KEY]) ? s[OWN_KEY] : []; return this.manager.ownRecordsCache; });
      return this.manager.ownRecordsPromise;
    }
    const state = await this.x.storage.local.get(OWN_KEY).catch(() => ({}));
    return Array.isArray(state?.[OWN_KEY]) ? state[OWN_KEY].filter((x) => Number.isInteger(x?.window_id) && x?.session_id && Array.isArray(x.tabs)) : [];
  }
  async saveOwnRecords(records) { if (this.manager) this.manager.ownRecordsCache = records; await this.x.storage.local.set({ [OWN_KEY]: records }); }
  async registerOwnWindow(sessionId, windowId, tabIds) {
    const records = await this.ownRecords(); records.push({ window_id: windowId, session_id: sessionId, provenance: "extension_opened_mcp_window", opened_at: new Date().toISOString(), released: false, handed_over: false,
      tabs: tabIds.map((tab_id) => ({ tab_id, origin: null, human_modified: false, unsaved_form_data: false, inspection_available: false })) });
    await this.saveOwnRecords(records);
  }
  async addTrackedTab(windowId, tabId) {
    const records = await this.ownRecords(), record = records.find((x) => x.window_id === windowId);
    if (!record || record.tabs.some((x) => x.tab_id === tabId)) return;
    record.tabs.push({ tab_id: tabId, origin: null, human_modified: false, unsaved_form_data: false, inspection_available: false }); await this.saveOwnRecords(records);
  }
  async trackOwnTab(tabId, url = "") {
    const records = await this.ownRecords(); let changed = false;
    for (const record of records) for (const item of record.tabs) if (item.tab_id === tabId) {
      let origin = null; try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) origin = u.origin; } catch { }
      if (item.origin !== origin) { item.origin = origin; changed = true; }
    }
    if (changed) await this.saveOwnRecords(records);
  }
  async noteOwnTab(tabId, { humanModified, unsaved, inspectable } = {}) {
    const records = await this.ownRecords(); let changed = false;
    for (const record of records) for (const item of record.tabs) if (item.tab_id === tabId) {
      const next = { human_modified: item.human_modified || humanModified === true,
        unsaved_form_data: unsaved === true || inspectable === false,
        inspection_available: inspectable === true };
      if (item.human_modified !== next.human_modified || item.unsaved_form_data !== next.unsaved_form_data || item.inspection_available !== next.inspection_available) { Object.assign(item, next); changed = true; }
    }
    if (changed) await this.saveOwnRecords(records);
  }
  async monitorOwnTab(tabId) {
    if (this.heldByLiveSession(tabId)) return;
    const records = await this.ownRecords(); if (!records.some((r) => r.tabs.some((t) => t.tab_id === tabId))) return;
    const t = await Promise.resolve(this.x.tabs.get(tabId)).catch(() => null); if (!t) return;
    await this.trackOwnTab(tabId, t.url || "");
    const allowed = /^https?:$/.test((() => { try { return new URL(t.url || "").protocol; } catch { return ""; } })());
    if (!allowed) { await this.noteOwnTab(tabId, { inspectable: false }); return; }
    try {
      const activity = await this.run(tabId, MCP_MARK, { on: false }, MARK_MS), unsaved = await this.run(tabId, MCP_UNSAVED, undefined, MARK_MS);
      await this.noteOwnTab(tabId, { humanModified: activity?.human_modified, unsaved: unsaved === true, inspectable: true });
    } catch { await this.noteOwnTab(tabId, { inspectable: false }); }
  }
  async removeTrackedTab(tabId) {
    const records = await this.ownRecords(); let changed = false;
    const next = records.map((r) => { const tabs = r.tabs.filter((x) => x.tab_id !== tabId); if (tabs.length !== r.tabs.length) changed = true; return { ...r, tabs }; }).filter((r) => r.tabs.length);
    if (changed) await this.saveOwnRecords(next);
  }
  async removeTrackedWindow(windowId) {
    const records = await this.ownRecords(), next = records.filter((r) => r.window_id !== windowId);
    if (next.length !== records.length) await this.saveOwnRecords(next);
  }
  async markOwnWindowReleased(sessionId) {
    const records = await this.ownRecords(); let changed = false;
    for (const record of records) if (record.session_id === sessionId) { record.released = true; changed = true; }
    if (changed) await this.saveOwnRecords(records);
  }
  async markTrackedHandover(tabId) {
    const records = await this.ownRecords(); let changed = false;
    for (const record of records) for (const tab of record.tabs) if (tab.tab_id === tabId) { tab.handed_over = true; record.handed_over = true; changed = true; }
    if (changed) await this.saveOwnRecords(records);
  }
  async ownWindows() {
    const records = await this.ownRecords(), out = [];
    for (const record of records) {
      for (const item of [...record.tabs]) {
        const tab = await Promise.resolve(this.x.tabs.get(item.tab_id)).catch(() => null);
        if (!tab || tab.windowId !== record.window_id) { await this.removeTrackedTab(item.tab_id); continue; }
        await this.monitorOwnTab(item.tab_id);
        const current = (await this.ownRecords()).find((r) => r.window_id === record.window_id)?.tabs.find((x) => x.tab_id === item.tab_id) || item;
        out.push({ window_id: record.window_id, tab_id: item.tab_id, session_id: record.session_id, provenance: record.provenance,
          origin: current.origin, opened_at: record.opened_at, released: record.released === true, handed_over: record.handed_over === true || current.handed_over === true,
          human_modified: current.human_modified === true, unsaved_form_data: current.unsaved_form_data === true });
      }
    }
    return { windows: out };
  }
  async closeOwnWindow(args) {
    if (Object.keys(args).some((k) => !["window_id", "session_id"].includes(k)) || (Number.isInteger(args.window_id) === !!args.session_id)) throw error("close_own_window needs exactly one window_id or session_id", "invalid_argument");
    const records = await this.ownRecords(), selected = records.filter((r) => args.window_id != null ? r.window_id === args.window_id : r.session_id === args.session_id);
    if (!selected.length) return { closed: false, error_code: "window_not_found" };
    if (selected.some((r) => !r.released)) return { closed: false, error_code: "session_active" };
    if (selected.some((r) => r.handed_over || r.tabs.some((t) => t.handed_over))) return { closed: false, error_code: "handed_over" };
    for (const r of selected) for (const t of r.tabs) await this.monitorOwnTab(t.tab_id);
    const fresh = await this.ownRecords(), latest = fresh.filter((r) => selected.some((x) => x.window_id === r.window_id));
    if (!latest.length || latest.some((r) => !r.released || r.handed_over || r.tabs.some((t) => t.handed_over))) return { closed: false, error_code: "window_changed" };
    const blockers = latest.flatMap((r) => r.tabs.filter((t) => t.human_modified || t.unsaved_form_data || !t.inspection_available).map((t) => ({ window_id: r.window_id, tab_id: t.tab_id, origin: t.origin,
      human_modified: t.human_modified === true, unsaved_form_data: t.unsaved_form_data === true })));
    if (blockers.length) {
      if (!this.confirmPassword) return { closed: false, error_code: "confirmation_unavailable", requires_local_confirmation: true, tabs: blockers.map(({ window_id, tab_id, origin, human_modified, unsaved_form_data }) => ({ window_id, tab_id, origin, human_modified, unsaved_form_data })) };
      const approved = await this.confirmPassword({ action: "close_own_window", window_id: latest[0].window_id, session_id: latest[0].session_id,
        tabs: blockers.map(({ origin, human_modified, unsaved_form_data }) => ({ origin, human_modified, unsaved_form_data })), timeout_ms: 30000 });
      if (!approved?.confirmed) return { closed: false, status: "cancelled", requires_local_confirmation: true };
      const recheck = await this.ownRecords();
      if (latest.some((r) => { const n = recheck.find((x) => x.window_id === r.window_id); return !n || !n.released || n.handed_over || n.tabs.some((t) => t.handed_over); })) return { closed: false, error_code: "window_changed" };
    }
    let closed = 0;
    for (const r of latest) for (const t of r.tabs) {
      const tab = await Promise.resolve(this.x.tabs.get(t.tab_id)).catch(() => null);
      if (tab?.windowId === r.window_id) { await Promise.resolve(this.x.tabs.remove(t.tab_id)).catch(() => {}); closed++; }
    }
    for (const r of latest) {
      const remaining = await Promise.resolve(this.x.tabs.query?.({ windowId: r.window_id })).catch(() => null);
      if (Array.isArray(remaining) && !remaining.length) await Promise.resolve(this.x.windows?.remove?.(r.window_id)).catch(() => {});
      await this.removeTrackedWindow(r.window_id);
    }
    return { closed: closed > 0, closed_tabs: closed, session_id: latest[0]?.session_id || null };
  }

  // ── hand-over of the owner's own tab (AW-47/48): only by his click in the popup, never asked for by the AI ──
  /** «Передать эту вкладку ИИ»: the core records a pending hand-over of this device for 10 minutes (origin and title only). */
  async offer(tabId, minutes = null) {
    await this.load();
    const t = await Promise.resolve(this.x.tabs.get(tabId)).catch(() => null);
    let u = null; try { u = new URL(t?.url || ""); } catch { }
    if (!t || !u || !/^https?:$/.test(u.protocol)) throw error("эту вкладку передать нельзя: откройте в ней страницу сайта (http/https)", "invalid");
    if (this.s?.attached && this.s.tabs.get(1) === tabId || this.manager?.statuses().some((s) => s.attached && s.tab_id === tabId)) throw error("эта вкладка уже передана ИИ", "invalid");
    const r = await this.callCore("mcp_handover", { action: "offer", origin: u.origin, title: (t.title || "").slice(0, 200), ...(Number.isInteger(minutes) ? { minutes } : {}) }, { timeoutMs: 30000 });
    if (!r?.handover_id) throw error("сервер не принял передачу вкладки", "invalid");
    this.handovers = this.handovers.filter((h) => h.tab !== tabId && h.expires > Date.now());
    this.handovers.push({ id: r.handover_id, tab: tabId, origin: u.origin, title: (t.title || "").slice(0, 200), expires: Date.parse(r.expires_at) || Date.now() + 600000, duration: r.duration_minutes || null });
    await this.saveHandovers(); await this.markTrackedHandover(tabId); this.changed();
    // AW-54: an entry node not updated yet drops the chosen duration — the core used this browser's default: said, not hidden
    const p = this.pending(); if (Number.isInteger(minutes) && r.duration_minutes && r.duration_minutes !== minutes) p.mismatch = { asked: minutes, got: r.duration_minutes };
    return p;
  }
  /** AW-54: this browser's default duration and the bounds (and, with minutes, the owner sets the default). Cached for the popup. */
  async settings(minutes = null) {
    const r = await this.callCore("mcp_handover", { action: "settings", ...(Number.isInteger(minutes) ? { minutes } : {}) }, { timeoutMs: 15000 });
    if (r?.default_minutes) { this.defaults = r; await Promise.resolve(this.x.storage.local.set({ [DKEY]: r })).catch(() => {}); this.changed(); }
    return r;
  }
  async cachedSettings() { if (!this.defaults) { const { [DKEY]: d } = await Promise.resolve(this.x.storage.local.get(DKEY)).catch(() => ({})); this.defaults = d || null; } return this.defaults; }
  /**
   * «Продлить» (the popup or the label on the page — the owner's own click only): the core moves the end by minutes (default:
   * the session's own duration), never beyond its cap. The AI has no way to call this.
   */
  async extend(minutes = null) {
    await this.load();
    const s = this.s; if (!s) throw error("сеанса ИИ сейчас нет", "invalid");
    if (!s.endsAt) throw error("этот сеанс нельзя продлить: он начат без срока", "invalid");
    const r = await this.callCore("mcp_handover", { action: "extend", session_id: s.id, ...(Number.isInteger(minutes) ? { minutes } : {}) }, { timeoutMs: 15000 });
    if (!r?.ends_at) throw Object.assign(error(r?.message || "сервер не продлил сеанс", r?.error || "invalid"), { body: r });
    if (this.s !== s) return this.status();
    Object.assign(s, { endsAt: Date.parse(r.ends_at), idleUntil: Date.parse(r.idle_until) || s.idleUntil, capAt: Date.parse(r.cap_at) || s.capAt, leaseUntil: Date.parse(r.lease_until) || s.leaseUntil });
    await this.save(); this.arm(); const id = s.tabs.get(s.current); if (id != null) await this.mark(id); this.changed();
    return this.status();
  }
  /** «Пауза» / «Продолжить» (owner, 24.10.2026): only the owner's own click; while paused every command but release is refused, nothing runs. */
  async pause(on) {
    await this.load();
    const s = this.s; if (!s) throw error("сеанса ИИ сейчас нет", "invalid");
    s.paused = on === null ? !s.paused : !!on;
    await this.save(); const id = s.tabs.get(s.current); if (id != null) await this.mark(id); this.changed();
    return this.status();
  }
  /** «Отозвать», the tab closed or went to another site: the hand-over ends here and at the core. */
  async revoke(id, why = "revoked") {
    await this.load();
    const had = this.handovers.some((h) => h.id === id);
    this.handovers = this.handovers.filter((h) => h.id !== id);
    await this.saveHandovers(); this.changed();
    if (had) await this.callCore("mcp_handover", { action: "revoke", handover_id: id, reason: why }, { timeoutMs: 30000 }).catch((e) => this.log(`handover revoke not delivered: ${e?.message || e}`));
    return this.pending();
  }
  handoverMoved(tabId, url) {
    const h = this.handovers.find((x) => x.tab === tabId); if (!h || !/^https?:/i.test(url)) return;
    let origin = ""; try { origin = new URL(url).origin; } catch { }
    if (origin !== h.origin) this.revoke(h.id, "navigated_away").catch(() => {});
  }
  /** The lease runs out without a new command: the window closes by itself (and on the alarm's tick after a service worker restart). */
  arm() {
    clearTimeout(this.timer); clearTimeout(this.warnTimer); const s = this.s; if (!s) return;
    this.timer = setTimeout(() => this.expire().catch(() => {}), Math.max(1000, s.leaseUntil - Date.now() + 5000)); this.timer?.unref?.();
    // AW-54: ~2 minutes before the end the label on the page and the popup say so (with «Продлить» while the cap allows)
    if (s.endsAt && s.leaseUntil - Date.now() > WARN_MS) { this.warnTimer = setTimeout(() => this.warnNow().catch(() => {}), s.leaseUntil - Date.now() - WARN_MS); this.warnTimer?.unref?.(); }
  }
  async warnNow() { const s = this.s; if (!s) return; const id = s.tabs.get(s.current); if (id != null) await this.mark(id); this.changed(); }
  async expire() { await this.load(); if (this.s && Date.now() > this.s.leaseUntil + 5000) await this.close(null, { keep: !!this.s.wrote }); }

  /**
   * One operation at a time, in the order the node sent them; the outcome goes back once (repeated while the answer is lost).
   * A release does not wait behind a hung operation (AW-52: a snapshot that never returned held the release for 2 minutes) —
   * only behind an open still making the session.
   */
  handle(op) {
    if (op.action === "release" && this.running && this.running.action !== "open") return this.execute(op).catch((e) => this.log(`mcp: ${e?.message || e}`));
    this.queue = this.queue.then(() => this.execute(op)).catch((e) => this.log(`mcp: ${e?.message || e}`)); return this.queue;
  }
  async execute(op) {
    await this.load();
    let result = {}, failure = null, unknown = false;
    const started = Date.now(), kind = opKind(op.action), limit = this.deadlines[kind];
    this.token++; if (op.action !== "release") this.running = op;
    if (op.action === "upload") { op.aborted = false; op.uploadAbort = new AbortController(); }
    let timer;
    try {
      const work = op.action === "open" ? this.open(op) : op.action === "release" ? this.close(op.session_id, { keep: op.args?.keep_open === true }) : this.command(op);
      const late = new Promise((_, rej) => { timer = setTimeout(() => {
        const beforeInsert = kind === "upload" && !op.insertStarted;
        const message = kind === "upload" ? `file upload timed out after ${limit / 1000} s in the browser (hop: extension); transfer cancelled${beforeInsert ? " before insertion" : "; whether the action happened is not known — check with snapshot"}`
          : `the operation did not finish within ${limit / 1000} s in the browser (hop: extension)${kind === "read" ? "; nothing was changed" : kind === "write" ? "; whether the action happened is not known — check with snapshot" : ""}`;
        rej(Object.assign(error(message, "timeout"), { layer: "extension", ...(beforeInsert ? { nothing_done: true } : {}) }));
      }, limit); });
      work.catch(() => {});
      result = redactMcpResult(await Promise.race([work, late]));
      if (result && typeof result === "object") result.timing = { lease_wait_ms: 0, run_ms: Date.now() - started };
    } catch (e) {
      failure = `${e?.code || "error"}: ${e?.message || e}`;
      const uploadKnownFailure = op.action === "upload" && ["too_large", "bad_type", "foreign_tenant", "expired", "not_file_input", "host_not_allowed", "navigation_changed", "readback_mismatch", "cancelled"].includes(e?.code);
      unknown = !e?.nothing_done && !uploadKnownFailure && (e?.code === "outcome_unknown" || ((WRITE.has(op.action) || op.action === "open") && e?.code === "timeout")
        || (PASSWORD_ACTIONS.has(op.action) ? ["page_unresponsive", "outcome_unknown"].includes(e?.code)
          : WRITE.has(op.action) && !["busy", "blocked_action", "stale_ref", "invalid", "session_lost", "session_expired", "out_of_scope"].includes(e?.code)));
      // AW-55: where it failed (page: the tab did not run the script; extension: its own deadline or refusal) and the tab's state
      result = { error_code: e?.code || "error", stage: e?.code || "error", ...(e?.readback ? { readback: e.readback } : {}), lost_at: e?.layer || (e?.code === "timeout" ? "extension" : e?.code === "page_unresponsive" ? "page" : "extension"),
        ...(e?.tab ? { tab: e.tab } : {}), ...(e?.nothing_done ? { nothing_done: true } : {}), ...(unknown ? { retry: "never_automatically: check with snapshot first, then ask the owner" } : {}) };
      if (e?.code === "attachments_not_loaded" && e?.details && typeof e.details === "object") result = { ...result, ...e.details };
      if (PASSWORD_ACTIONS.has(op.action)) result = { status: unknown ? "unknown" : "refused", error_code: e?.code || "error",
        ...(e?.confirm_shown !== undefined ? { confirm_shown: e.confirm_shown === true, ...(e.shown_at ? { shown_at: e.shown_at } : {}) } : {}),
        ...(unknown ? { retry: "never_automatically" } : {}) };
      if (PASSWORD_ACTIONS.has(op.action)) {
        const receipt = await this.passwordReceipts.get(`${op.session_id || ""}`, op.id).catch(() => null);
        if (receipt) result.receipt = receipt;
      }
      if (e?.code === "timeout") {
        this.token++;   // a late answer of the abandoned operation changes nothing (refs stay)
        if (op.action === "upload") { op.aborted = true; op.uploadAbort?.abort(); }
      }
    } finally { clearTimeout(timer); if (this.running === op) this.running = null; }
    try { this.onOutcome(failure); } catch { }
    if (failure) failure = redactMcpResult(failure);
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await this.callCore("mcp_complete", { id: op.id, result, ...(failure ? { error: failure } : {}), unknown }, { timeoutMs: 30000 }); return; }
      catch (e) {
        // an answer over the frame limit: the outcome is reported without it
        if (/ → 413 /.test(`${e?.message}`)) { result = {}; failure = "result_too_large: the result does not fit into one frame"; continue; }
        if (attempt === 2) this.log(`mcp operation ${op.id} outcome not acknowledged: ${e?.message || e}`); else await sleep(1000 * (attempt + 1));
      }
    }
  }

  // ── the session ──
  async open(op) {
    if (this.s && this.s.id === op.session_id) return this.opened();
    if (this.s) throw error("browser_session", "busy");
    if (this.manager && this.manager.activeCount(this) >= this.manager.cap) {
      const held = this.manager.statuses();
      throw error(`busy: sessions_cap (${this.manager.cap}); active sessions: ${held.map((x) => x.session_id).join(", ")}`, "sessions_cap");
    }
    if (op.args?.purpose === "housekeeping") {
      this.s = { id: op.session_id, policy: "housekeeping", purpose: "housekeeping", hosts: [], windowId: null, tabs: new Map(), current: 0, next: 1, version: 0, refs: new Map(),
        linkedinFilters: null, leaseUntil: Date.parse(op.lease_until) || Date.now() + 60000, startedAt: new Date().toISOString() };
      await this.save(); this.arm(); this.changed(); return this.opened();
    }
    const hosts = Array.isArray(op.allowed_hosts) ? op.allowed_hosts.map((h) => `${h}`.toLowerCase()) : [];
    if (!POLICIES.includes(op.policy) || (op.policy !== "linkedin_read_only" && !hosts.length)) throw error("invalid browser policy", "invalid_policy");
    if (op.args?.attach) return this.attach(op, hosts);
    const origins = mcpOrigins(op.policy, hosts);
    if (!(await Promise.resolve(this.x.permissions.contains({ origins })).catch(() => false))) {
      this.onPermission?.({ domains: op.policy === "linkedin_read_only" ? ["linkedin.com"] : hosts, origins });
      throw error(`the owner has not given the extension access to ${op.policy === "linkedin_read_only" ? "linkedin.com" : hosts.join(", ")}: he presses «Разрешить доступ к сайтам» in the extension's window, then open the session again`, "permission_required");
    }
    let windowId = null, tabId = null;
    if (this.x.windows?.create) {
      // in front, once (AW-48): focused:false put the window BEHIND the owner's one, so he never saw the session
      const w = await this.x.windows.create({ url: "about:blank", focused: true, type: "normal", state: "normal", width: 1280, height: 900 });
      windowId = w.id; tabId = w.tabs?.[0]?.id ?? (await this.x.tabs.query({ windowId }))[0]?.id;
      Promise.resolve(this.x.windows.update?.(windowId, { drawAttention: true })).catch(() => {});
    } else { const t = await this.x.tabs.create({ url: "about:blank", active: false }); tabId = t.id; windowId = t.windowId; }
    await Promise.resolve(this.x.tabs.update(tabId, { autoDiscardable: false })).catch(() => {});
    this.s = { id: op.session_id, policy: op.policy, hosts, windowId, tabs: new Map([[1, tabId]]), current: 1, next: 2, version: 0, refs: new Map(), linkedinFilters: null, origin: null,
      leaseUntil: Date.parse(op.lease_until) || Date.now() + 300000, startedAt: new Date().toISOString() };
    await this.registerOwnWindow(op.session_id, windowId, [tabId]);
    await this.save(); this.arm(); this.changed();
    return this.opened();
  }
  opened() {
    const s = this.s;
    if (s.purpose === "housekeeping") return { session_id: s.id, browser: "client", purpose: "housekeeping", window: "none", note: "this short session can only list or close eligible extension-opened MCP windows" };
    if (s.attached) return { session_id: s.id, browser: "client", window: "handed_over_tab", tabs: [{ tab_id: 1, url: s.url || null, title: s.title || "" }], policy: s.policy, allowed_hosts: s.hosts,
      note: "the owner's own tab: only this tab, no new tabs; his navigating away or closing it ends the session; release leaves the tab and its form as they are" };
    return { session_id: s.id, browser: "client", window: "own", focused: true, tabs: [...s.tabs.keys()].map((n) => ({ tab_id: n, url: "about:blank" })), policy: s.policy, allowed_hosts: s.hosts };
  }
  /** browser_open attach:"handed_over": the tab the owner handed over (its id never leaves the browser), still on that site. */
  async attach(op, hosts) {
    const id = `${op.args.attach?.handover_id || ""}`;
    const h = this.handovers.find((x) => x.id === id && x.expires > Date.now());
    if (!h) throw error("handover_not_found: this browser has no such hand-over (expired, revoked or handed over in another browser): ask the owner to press «Передать эту вкладку ИИ» again", "handover_not_found");
    const t = await Promise.resolve(this.x.tabs.get(h.tab)).catch(() => null);
    if (!t) { await this.revoke(id, "tab_closed"); throw error("handover_tab_gone: the owner closed the tab he handed over", "handover_not_found"); }
    this.s = { id: op.session_id, policy: op.policy, hosts, windowId: t.windowId, tabs: new Map([[1, t.id]]), current: 1, next: 2, version: 0, refs: new Map(), linkedinFilters: null,
      leaseUntil: Date.parse(op.lease_until) || Date.now() + 300000, startedAt: new Date().toISOString(), attached: true, origin: h.origin, title: t.title || "", url: null, ...lifeOf(op) };
    const url = this.scoped(t.url || "");
    if (!url) { this.s = null; throw error(`out_of_scope: the handed-over tab is on ${h.origin}, outside allowed_hosts`, "out_of_scope"); }
    // the popup asked for exactly this site when the owner handed the tab over
    const origins = [`${h.origin}/*`];
    if (!(await Promise.resolve(this.x.permissions.contains({ origins })).catch(() => false))) {
      this.s = null;
      this.onPermission?.({ domains: [new URL(h.origin).hostname], origins });
      throw error(`the owner has not given the extension access to ${h.origin}: he presses «Разрешить доступ к сайтам» in the extension's window, then open the session again`, "permission_required");
    }
    this.s.url = url;
    this.handovers = this.handovers.filter((x) => x.id !== id); await this.saveHandovers();
    await this.save(); this.arm(); await this.mark(t.id); this.changed();
    return this.opened();
  }

  /**
   * release, the lease ran out, the owner switched it off. The own window closes — unless keep (release keep_open): then it
   * only detaches (the label goes, the window and what was typed stay for the owner). The owner's handed-over tab is always
   * only detached, never closed or reloaded.
   */
  async close(id = null, { keep = false } = {}) {
    const s = this.s;
    if (!s || (id && s.id !== id)) return { released: true };
    s.closing = true; this.s = null; clearTimeout(this.timer);
    for (const tabId of s.tabs.values()) this.navigationEpoch.delete(tabId);
    if (this.manager) await this.manager.dropSession(s.id);
    else await this.x.storage.local.remove(KEY).catch(() => {});
    if (s.attached || keep) {
      for (const t of s.tabs.values()) await this.unmark(t);
      if (!s.attached) await this.markOwnWindowReleased(s.id);
      if (!s.attached && s.windowId != null) Promise.resolve(this.x.windows?.update?.(s.windowId, { drawAttention: true })).catch(() => {});
      this.changed();
      return { released: true, session_id: s.id, kept_open: true, ...(s.attached ? { tab: "handed_over_tab_left_as_is" } : { window: "left_open_for_the_owner", tabs: s.tabs.size }) };
    }
    for (const t of s.tabs.values()) await Promise.resolve(this.x.tabs.remove(t)).catch(() => {});
    if (!s.attached && s.windowId != null) {
      const remaining = await Promise.resolve(this.x.tabs.query?.({ windowId: s.windowId })).catch(() => null);
      if (Array.isArray(remaining) && !remaining.length) await Promise.resolve(this.x.windows?.remove?.(s.windowId)).catch(() => {});
      await this.removeTrackedWindow(s.windowId);
    }
    this.changed();
    return { released: true, session_id: s.id, kept_open: false };
  }
  /** The label script as a probe before an action: a page that does not run it in 3 s gets no action (nothing done). */
  async probe(tabId) {
    try { return await this.run(tabId, MCP_MARK, { on: true, ...this.markText() }, MARK_MS); }
    catch (e) { if (e?.code === "page_unresponsive") { e.message = e.message.replace("nothing was read or changed", "nothing was done (the action was not sent to the page)"); e.nothing_done = true; e.acted = false; } throw e; }
  }
  async assertWriteAllowed(tab) {
    if (tab.frozen) { const e = error(`page_frozen: ${await this.unresponsive(tab.id, 0, false)}`.replace(/did not answer within 0 s; nothing was read or changed/, "is frozen by the browser; nothing was done (the action was not sent to the page)"), "page_unresponsive"); e.layer = "page"; e.tab = this.lastTab; e.nothing_done = true; throw e; }
    const human = await this.probe(tab.id);
    if (human?.human_ms != null && human.human_ms < HUMAN_MS) throw error("person_using_browser: the owner is working in this tab right now; try again in a few seconds", "busy");
  }
  async unmark(tabId) {
    try { const r = await this.run(tabId, MCP_MARK, { on: false }, MARK_MS); await this.noteOwnTab(tabId, { humanModified: r?.human_modified }); return r; }
    catch { await this.noteOwnTab(tabId, { inspectable: false }); return null; }
  }
  /** «Остановить» (the page's label, the extension's window) or the owner closed the window: closed here, the core told. */
  async stop(why = "stopped in the browser", reason = "") {
    const s = this.s; if (!s) return;
    await this.close(null, { keep: !!s.wrote });
    this.log(`mcp session ${s.id}: ${why}`);
    await this.callCore("mcp_event", { session_id: s.id, event: "stopped", ...(reason ? { reason } : {}) }, { timeoutMs: 30000 }).catch((e) => this.log(`mcp stopped not delivered: ${e?.message || e}`));
  }
  /**
   * After a welcome, when this browser holds a session or found one gone at start (the browser or the service worker
   * restarted): the core learns which one it still holds — the device's others are lost, never replayed.
   */
  sync() {
    return this.load().then(async () => {
      if (!this.s && !this.lostId) return;
      await this.callCore("mcp_event", { session_id: this.s?.id || "", event: "sync" }, { timeoutMs: 30000 });
      this.lostId = null;
    }).catch(() => {});
  }

  // ── pages ──
  async page() {
    const s = this.s; if (!s) throw error("session_lost", "session_lost");
    const id = s.tabs.get(s.current);
    const t = id != null ? await Promise.resolve(this.x.tabs.get(id)).catch(() => null) : null;
    if (!t) throw error("tab_closed", "stale_tab");
    return t;
  }
  /**
   * A page function in the tab, never waited for longer than ms (AW-52): a frozen or sleeping tab, a page stuck in its own
   * script or showing a dialog never runs it — that is `page_unresponsive` with the tab's state, not an endless wait.
   */
  async run(tabId, func, arg, ms = this.scriptMs) {
    let r, timer;
    const call = Promise.resolve().then(() => this.x.scripting.executeScript({ target: { tabId }, func, args: arg === undefined ? [] : [arg] }));
    const LATE = {}, late = new Promise((res) => { timer = setTimeout(() => res(LATE), ms); });
    try {
      r = await Promise.race([call, late]);
      if (r === LATE) { call.catch(() => {}); const e = error(await this.unresponsive(tabId, ms, func === MCP_ELEMENT), "page_unresponsive"); e.layer = "page"; e.tab = this.lastTab; e.acted = func === MCP_ELEMENT; throw e; }
    }
    catch (e) { const m = `${e?.message || e}`; if (/Cannot access|Missing host permission|permission to access/i.test(m)) throw error("the extension has no access to this page", "out_of_scope"); throw e; }
    finally { clearTimeout(timer); }
    const first = Array.isArray(r) ? r[0] : null;
    if (first?.error) throw new Error(`${first.error?.message || first.error}`);
    return first ? first.result : null;
  }
  async runFrame(tabId, frameId, func, arg, ms = this.scriptMs) {
    let r, timer;
    const call = Promise.resolve().then(() => this.x.scripting.executeScript({ target: { tabId, frameIds: [Number(frameId)] }, func, args: arg === undefined ? [] : [arg] }));
    try {
      r = await Promise.race([call, new Promise((_, reject) => { timer = setTimeout(() => reject(error("password field did not answer in its frame", "page_unresponsive")), ms); })]);
    } finally { clearTimeout(timer); }
    const first = Array.isArray(r) ? r[0] : null;
    if (first?.error) throw error("password field could not be inspected in its frame", "out_of_scope");
    return first?.result || null;
  }
  async runAllFrames(tabId, func, arg, ms = this.scriptMs) {
    let r, timer;
    const call = Promise.resolve().then(() => this.x.scripting.executeScript({ target: { tabId, allFrames: true }, func, args: arg === undefined ? [] : [arg] }));
    try { r = await Promise.race([call, new Promise((resolve) => { timer = setTimeout(() => resolve([]), ms); })]); }
    catch { return []; }
    finally { clearTimeout(timer); }
    return Array.isArray(r) ? r.filter((x) => x?.result) : [];
  }
  /** What is known about a tab whose page did not run a script in time — said to the AI so it asks the owner the right thing. */
  /** The tab's state as the browser reports it (chrome.tabs: active, status, frozen (Chrome 132+), discarded; the window's state/focus). */
  async tabState(tabId) {
    const t = await Promise.resolve(this.x.tabs.get(tabId)).catch(() => null);
    if (!t) return null;
    const w = await Promise.resolve(this.x.windows?.get?.(t.windowId)).catch(() => null);
    return { active: !!t.active, status: t.status || null, ...("frozen" in t ? { frozen: !!t.frozen } : {}), discarded: !!t.discarded, ...(w ? { window_state: w.state || null, window_focused: !!w.focused } : {}) };
  }
  async unresponsive(tabId, ms, acts = false) {
    const st = await this.tabState(tabId);
    const where = this.s?.attached ? "the tab the owner handed over" : "the session's tab";
    if (!st) return `${where} is gone`;
    const state = [`active=${st.active}`, `status=${st.status || "?"}`, ...("frozen" in st ? [`frozen=${st.frozen}`] : []), ...(st.discarded ? ["discarded=true"] : []), ...("window_state" in st ? [`window=${st.window_state || "?"}${st.window_focused ? ",focused" : ",not focused"}`] : [])].join(", ");
    // AW-55: «frozen» is the browser's own chrome.tabs field. A visible tab is frozen when its window is not in front (the
    // owner works in another app over it) and the browser's efficiency mode / sleeping tabs freeze hidden pages
    const hint = st.discarded ? "the browser unloaded the tab to save memory"
      : st.frozen && st.active ? "the browser reports this tab frozen although it is the selected tab of its window — the window is probably behind another app, and the browser's efficiency mode / sleeping tabs froze the page (nothing the extension can lift)"
      : st.frozen ? "the browser froze this background tab (sleeping tabs / energy saver)"
      : "the page did not run the script: its own code is busy, it shows a dialog (alert/confirm), or the browser suspended the tab";
    this.lastTab = st;
    return `the page in ${where} did not answer within ${ms / 1000} s; ${acts ? "the action was not confirmed and may still happen when the page wakes up — check with snapshot before repeating it, never repeat it blindly" : "nothing was read or changed"} (tab: ${state}). ${hint} — ask the owner to click into that window/tab once (and close a dialog if there is one), then repeat; never reload it — what was typed would be lost`;
  }
  async mark(tabId) {
    if (!this.s) return null;
    const t = await Promise.resolve(this.x.tabs.get(tabId)).catch(() => null);
    if (!t || !/^https?:/.test(t.url || "") || !this.scoped(t.url)) return null;
    return this.run(tabId, MCP_MARK, { on: true, ...this.markText() }, MARK_MS).catch(() => null);
  }
  /** The site sent a session tab outside the scope: stopped there, never read; the next command says so. */
  watch(tabId, url) {
    if (!this.s || !/^https?:/i.test(url) || this.scoped(url)) return;
    let host = ""; try { host = new URL(url).hostname; } catch { }
    // the owner's own tab is never sent to about:blank: the session ends with the reason (he went to another site)
    if (this.s.attached) { this.stop(`the handed-over tab went to ${host}`, `navigated_outside_allowed_hosts: ${host}`.slice(0, 120)).catch(() => {}); return; }
    this.s.left = host;
    Promise.resolve(this.x.tabs.update(tabId, { url: "about:blank" })).catch(() => {});
  }
  current(t) {
    const url = t.url && t.url !== "about:blank" ? this.scoped(t.url) : null;
    if (!url) {
      const left = this.s?.left; if (this.s) this.s.left = null;
      throw error(left ? `the site sent the page to ${left}, outside allowed_hosts: the tab was stopped (a sign-in there is the owner's to do in his own tab; then navigate again)` : "page is outside the selected site scope", "out_of_scope");
    }
    return url;
  }
  /** Waits for the tab's «complete» after start(): a load that timed out while the page has text is a success with a warning. */
  async navigated(tabId, start) {
    const x = this.x; let done, fail, timer;
    const p = new Promise((res, rej) => { done = res; fail = rej; });
    const upd = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const rem = (id) => { if (id === tabId) fail(error("tab_closed", "stale_tab")); };
    x.tabs.onUpdated.addListener(upd); x.tabs.onRemoved.addListener(rem);
    timer = setTimeout(() => fail(Object.assign(new Error("timeout"), { name: "TimeoutError" })), this.navMs);
    let warning = {};
    try { await start(); await p; }
    catch (e) {
      if (e?.name !== "TimeoutError") throw e;
      const doc = await this.run(tabId, DOC_LOOK).catch(() => null);
      if (!doc || (doc.ready === "loading" && doc.text < 200)) throw error(`the page did not open within ${this.navMs / 1000} s`, "navigation_timeout");
      warning = { warning: `navigation_timeout: the page did not report load within ${this.navMs / 1000} s, but it is shown (readyState ${doc.ready}, ${doc.text} characters)` };
    } finally { clearTimeout(timer); x.tabs.onUpdated.removeListener(upd); x.tabs.onRemoved.removeListener(rem); }
    const s = this.s; s.version++; s.refs.clear(); this.save();
    const t = await this.page();
    const url = this.current(t);
    await this.mark(tabId);
    return { tab_id: s.current, url, title: t.title || "", ...warning, ...(warning.warning ? {} : await this.pageState(tabId)) };
  }
  /** As on the server (AW-34/35): an empty page, an HTTP error or an anti-bot check is said, a browser check is waited for. */
  async pageState(tabId, settleMs = this.settleMs) {
    const look = () => this.run(tabId, DOC_LOOK).catch(() => null);
    let doc = await look();
    if (doc?.check) settleMs = Math.max(settleMs, 25000);
    for (const until = Date.now() + settleMs; (!doc || (doc.text === 0 && !doc.title) || (doc.check && doc.text < 400)) && Date.now() < until;) { await sleep(500); doc = await look(); }
    return pageVerdict({ status: doc?.status ?? null, check: !!doc?.check, doc, where: "client" });
  }
  async detail(tabId, withText, scriptMs = this.scriptMs) {
    let d = null, fresh = false;
    const attempts = [], selectors = new Set();
    const maxAttempts = withText ? 4 : 1;
    const detailReadMs = Math.max(1, Math.min(scriptMs, 5000));
    for (let i = 0; i < maxAttempts; i++) {
      d = await readPageWithSafeRetry(() => this.run(tabId, DETAIL_IDS, { final: i === maxAttempts - 1 }, detailReadMs), { attempts: 3, delayMs: 500 });
      fresh = !!(d.selected_id && d.detail_id && d.selected_id === d.detail_id);
      for (const selector of d.description_selectors_tried || []) selectors.add(selector);
      const status = d.description_status || (d.text ? "full" : "not_loaded");
      const attempt = { attempt: i + 1, status, selector: d.description_selector || null, text_length: d.description_length ?? `${d.text || ""}`.length };
      if (!fresh) {
        attempts.push({ ...attempt, ids_match: false });
        if (!withText || !d.selected_id || i === maxAttempts - 1) break;
        await sleep(1500); continue;
      }
      if (!withText || d.post_id || status === "full" || status === "not_present" || status === "login_wall" || status === "blocked") {
        attempts.push({ ...attempt, ids_match: true }); break;
      }
      if (status === "truncated") {
        const expanded = await this.run(tabId, EXPAND, { target: "job" }, detailReadMs).catch(() => 0);
        attempts.push({ ...attempt, ids_match: true, expand_clicks: Number(expanded) || 0 });
        if (expanded > 0 && i < maxAttempts - 1) { await sleep(250); continue; }
        break;
      }
      const scroll = await this.run(tabId, SCROLL_JOB_DESCRIPTION, undefined, detailReadMs).catch(() => ({ found: false, scrolled: false }));
      attempts.push({ ...attempt, ids_match: true, scroll });
      if (i === maxAttempts - 1) break;
      await sleep(1500);
    }
    if (d?.post_id && fresh) return { selected_id: d.selected_id, detail_id: d.detail_id, stale: false, post_id: d.post_id, title: d.title || "", author: d.author || d.title || "",
      date: d.date || "", comments: d.comments || "", comments_text: d.comments_text || [], ...(withText ? { text: (d.text || "").slice(0, 20000) } : {}) };
    const text = `${d?.text || ""}`, returned = text.slice(0, 20000);
    let descriptionStatus = d?.description_status || (text ? "full" : "not_loaded");
    if (fresh && withText && text.length > returned.length && descriptionStatus === "full") descriptionStatus = "truncated";
    const completeness = detailCompleteness(descriptionStatus, text.length, returned.length);
    const result = { selected_id: d?.selected_id || null, detail_id: d?.detail_id || null, stale: !fresh };
    if (!fresh) return { ...result, applied_status: "unknown", applied_text: "", ...(withText ? { description_status: "not_loaded", description: "", text: "", description_length: 0,
      incomplete: ["description"], incomplete_reason: { description: "job_selection_mismatch" },
      description_selectors_tried: [...selectors], description_steps: attempts,
      description_explanation: "The selected job and the description pane show different ids; no description is claimed." } : {}),
    hint: d?.selected_id ? "the description pane has not switched to the selected job yet: wait and call detail again, or follow the job's url"
      : "no job is selected: follow a card url or click a card first" };
    const applied_status = ["applied", "not_applied"].includes(d?.applied_status) ? d.applied_status : "unknown";
    const application = { applied_status, applied_text: d?.applied_text || "" };
    if (!withText) return { ...result, title: d.title, ...application };
    const explanation = descriptionStatus === "full" ? d.description_note || "A non-empty description was found with no visible expansion button."
      : descriptionStatus === "truncated" ? text.length > returned.length ? "The description exceeds the 20,000 character response limit." : d.description_note || "A visible expansion button remains after the safe expansion attempt."
        : d.description_note || "The description could not be confirmed as loaded.";
    return { ...result, title: d.title, ...application, description_status: descriptionStatus, description: returned, text: returned,
      ...completeness,
      description_length: d.description_length ?? text.length, description_returned_length: returned.length,
      description_selector: d.description_selector || null, description_selectors_tried: [...selectors], description_steps: attempts,
      description_explanation: explanation,
      ...(descriptionStatus === "not_loaded" ? { hint: "LinkedIn did not load a non-empty description after three bounded retries. Repeat with read({detail:true}) to retry the job description, or call detail again." }
        : descriptionStatus === "truncated" ? { hint: "The description is still collapsed or exceeds the response limit; call detail again or read({detail:true}) to retry." }
          : descriptionStatus === "login_wall" ? { hint: "LinkedIn requires sign-in before the full description can be read." }
            : descriptionStatus === "blocked" ? { hint: "LinkedIn blocked the page with a challenge; the description was not read." }
              : descriptionStatus === "not_present" ? { hint: "LinkedIn showed no description block; this does not establish that the job is closed." } : {}) };
  }

  async command(op) {
    const s = this.s;
    if (!s || s.id !== op.session_id) throw error("session_lost", "session_lost");
    if (Date.now() > s.leaseUntil) { await this.close(); throw error("session_expired", "session_expired"); }
    if (s.paused) throw Object.assign(error("paused_by_owner: the owner paused this session (Пауза); nothing was done — wait until he presses «Продолжить» or ask him", "busy"), { nothing_done: true });
    s.leaseUntil = Date.parse(op.lease_until) || s.leaseUntil; Object.assign(s, lifeOf(op)); this.arm();
    if (op.action === PASSWORD_RECEIPT_ACTION) return this.action(op.action, op.args || {}, op);
    const activeTab = await this.page().catch(() => null);
    if (activeTab?.url) { try { s.origin = new URL(this.scoped(activeTab.url) || "").origin; } catch { s.origin = null; } }
    const r = await this.action(op.action, op.args || {}, op);
    await this.save();
    return r;
  }
  async newTab() {
    const s = this.s;
    const t = await this.x.tabs.create({ url: "about:blank", active: true, ...(s.windowId != null ? { windowId: s.windowId } : {}) });
    await Promise.resolve(this.x.tabs.update(t.id, { autoDiscardable: false })).catch(() => {});
    if (!s.attached) await this.addTrackedTab(s.windowId, t.id);
    const id = s.next++; s.tabs.set(id, t.id); s.current = id; s.version++; s.refs.clear();
    return id;
  }
  refOf(args, t) {
    const s = this.s, ref = s.refs.get(String(args.ref || ""));
    if (!ref || ref.tab !== s.current || ref.version !== s.version || ref.page !== t.url) throw error("stale element ref: the page or session changed; take a new snapshot", "stale_ref");
    return ref;
  }
  async passwordContext() {
    if (!this.s || !this.vault) throw error("локальное хранилище паролей недоступно в этой версии расширения", "vault_unavailable");
    const t = await this.page(), url = this.current(t);
    let origin = ""; try { origin = new URL(url).origin; } catch { }
    if (!validateVaultOrigin(origin)) throw error("парольные действия разрешены только на точном HTTPS-домене без IP и IDN-доменов", "invalid_origin");
    return { t, url, origin };
  }
  async passwordField(ref, t, origin) {
    // #AW-66: a ref of an ordinary target/control is not a password ref — say exactly which ref to use
    if (!ref?.passwordOnly) throw error("not_password_ref: this ref is not a password field — take a snapshot and use snapshot.password_fields[].ref (also given as password_ref on the password control in snapshot.controls)", "not_password_ref");
    if (!Number.isInteger(ref.frameId)) throw error("password ref must be a visible field in this exact HTTPS origin", "invalid_origin");
    if (ref.frameOrigin !== origin) throw error("password field belongs to another origin", "origin_mismatch");
    let info;
    try { info = await this.runFrame(t.id, ref.frameId, PASSWORD_FIELD_INFO, { index: ref.index, name: ref.name }); }
    catch (e) { if (e?.code === "out_of_scope") throw error("the extension has no permission for this password field", "permission_denied"); throw e; }
    if (info?.error) throw error(info.error, info.code || "stale_ref");
    if (info.origin !== origin) throw error("password field belongs to another origin", "origin_mismatch");
    if (info.protocol !== "https:") throw error("cross-origin or non-HTTPS password fields are refused", "invalid_origin");
    return { ref, info };
  }
  async passwordEntries(args) {
    const { origin } = await this.passwordContext();
    if (Object.keys(args).some((k) => k !== "origin")) throw error("password_entries accepts only the current exact origin", "invalid_argument");
    if (args.origin !== origin) throw error("password_entries origin does not match the current page", "origin_mismatch");
    const entries = await this.vault.entries(origin);
    return { origin, entries };
  }
  /** The owner's choice in the extension settings (owner, 24.10.2026: off by default — handing the tab over is his consent). */
  async passwordConfirmWanted() {
    const o = await Promise.resolve(this.x.storage?.local?.get?.(PCONFIRM_KEY)).catch(() => ({}));
    return o?.[PCONFIRM_KEY] === true;
  }
  async passwordAction(action, args, operationId) {
    const sessionId = this.s?.id, opId = `${operationId ?? ""}`;
    if (!sessionId || !/^\d{1,20}$/.test(opId)) throw error("password operation id is invalid", "invalid_argument");
    const prior = await this.passwordReceipts.get(sessionId, opId);
    if (prior) {
      const status = prior.stage === "waiting_confirmation" ? "pending_confirmation" : prior.stage === "refused" ? "refused" : prior.stage === "cancelled" ? "cancelled"
        : prior.stage === "saved" ? "saved" : prior.stage === "filled" ? (prior.saved === true ? "saved" : "filled") : "unknown";
      return { status, origin: prior.origin, receipt: prior, ...(prior.reason ? { error_code: prior.reason } : {}), ...(prior.confirm_shown !== undefined ? { confirm_shown: prior.confirm_shown } : {}),
        ...(prior.expires_at ? { expires_at: prior.expires_at } : {}) };
    }
    let receipt = await this.passwordReceipts.put(sessionId, opId, { origin: null, saved: false, filled: false, entry_id: null, stage: "started" });
    const note = async (changes) => { receipt = await this.passwordReceipts.put(sessionId, opId, changes); return receipt; };
    try { return await this.passwordActionImpl(action, args, operationId, note); }
    catch (e) {
      const uncertain = ["outcome_unknown", "page_unresponsive", "timeout"].includes(e?.code);
      const cancelled = e?.code === "owner_cancelled";
      await note({ stage: uncertain ? "unknown" : cancelled ? "cancelled" : "refused", reason: e?.code || "error",
        saved: uncertain ? (receipt.saved === true ? true : "unknown") : receipt.saved, filled: uncertain ? "unknown" : receipt.filled });
      throw e;
    }
  }

  async passwordActionImpl(action, args, operationId, note) {
    const ask = await this.passwordConfirmWanted();
    if (ask && !this.confirmPassword) {
      const e = error("локальное подтверждение в окне расширения недоступно", "confirm_window_failed"); e.confirm_shown = false; throw e;
    }
    const auto = action === "password_fill_auto";
    const allowed = action === "password_generate_fill" || auto ? new Set(["ref", "confirm_ref", "account"]) : new Set(["ref", "credential_ref", "account"]);
    if (Object.keys(args).some((k) => !allowed.has(k))) throw error("в запросе переданы неподдерживаемые поля", "invalid_argument");
    if (this.s.policy !== "web_interactive") throw error("для заполнения пароля нужна политика web_interactive", "permission_denied");
    const s = this.s, { t, url, origin } = await this.passwordContext();
    await note({ origin });
    const target = await this.passwordField(this.refOf(args, t), t, origin);
    const confirmTarget = (action === "password_generate_fill" || auto) && args.confirm_ref
      ? await this.passwordField(this.refOf({ ref: args.confirm_ref }, t), t, origin) : null;
    if (confirmTarget && args.confirm_ref === args.ref) throw error("основное поле и поле подтверждения должны быть разными", "invalid_argument");
    if (t.discarded || t.frozen) { const e = error("page_frozen: ничего не заполнено", "page_unresponsive"); e.layer = "page"; e.tab = await this.tabState(t.id); e.nothing_done = true; throw e; }
    const human = await this.probe(t.id);
    if (human?.human_ms != null && human.human_ms < HUMAN_MS) throw error("person_using_browser: владелец сейчас работает в этой вкладке", "busy");

    let selected = null, secret = "", display = {}, mode = auto ? "unique" : null;
    if (action === "password_fill") {
      if (typeof args.credential_ref === "string" && args.credential_ref.includes("@") && args.credential_ref.slice(args.credential_ref.indexOf("@") + 1) !== origin)
        throw error("saved credential belongs to a different origin", "origin_mismatch");
      selected = await this.vault.find({ origin, credential_ref: args.credential_ref, account: args.account });
      if (args.account && selected.entry.account !== args.account) throw error("account does not match credential_ref", "credential_mismatch");
      secret = selected.entry.secret;
      display = { account: selected.entry.account, label: selected.entry.label };
    } else if (auto) {
      const settings = await this.vault.passwordFillSettings(); mode = settings.mode;
      const cached = mode === "unique" ? this.vault.operationEntry?.(operationId) : null;
      secret = mode === "preset" ? settings.secret : cached?.secret || await this.vault.generateUnique(origin, { maxLength: target.info.maxlength, minLength: target.info.minlength, pattern: target.info.pattern });
      display = { account: cached?.account || `${args.account || ""}`.trim().slice(0, 254) || "Не указан", label: cached?.label || `Пароль для ${new URL(origin).hostname}` };
    } else {
      const cached = this.vault.operationEntry?.(operationId);
      secret = cached?.secret || await this.vault.generateUnique(origin, { maxLength: target.info.maxlength, minLength: target.info.minlength, pattern: target.info.pattern });
      display = { account: cached?.account || `${args.account || ""}`.trim().slice(0, 254) || "Не указан", label: cached?.label || `Пароль для ${new URL(origin).hostname}` };
    }
    // owner, 24.10.2026: a session the owner gave the AI (a handed-over tab or its own web_interactive window) creates, saves and
    // fills passwords by itself — the owner does not watch the tab. A local window only when he switched it on in the settings.
    const pending = (state) => note({ stage: "waiting_confirmation", origin, saved: false, filled: false, confirm_shown: state.confirm_shown === true, expires_at: state.expires_at });
    const shown = (state) => note({ stage: "waiting_confirmation", origin, saved: false, filled: false, confirm_shown: true, expires_at: state.expires_at });
    const answer = !ask ? { confirmed: true, account: display.account, label: display.label, confirm_shown: false } : await this.confirmPassword({ action, top_origin: origin, frame_origin: target.info.origin, account: display.account, label: display.label,
      password_mode: mode || "", timeout_ms: 30000, onPending: pending, onShown: shown });
    if (!answer?.confirmed) {
      const cancelled = answer?.code === "owner_cancelled" || answer?.cancelled === true;
      const receipt = await note({ stage: cancelled ? "cancelled" : "refused", reason: answer?.code || "owner_cancelled", origin, saved: false, filled: false,
        confirm_shown: answer?.confirm_shown === true, ...(answer?.expires_at ? { expires_at: answer.expires_at } : {}) });
      return { status: cancelled ? "cancelled" : "refused", error_code: answer?.code || "owner_cancelled", origin, receipt,
        confirm_shown: answer?.confirm_shown === true, ...(answer?.shown_at ? { shown_at: answer.shown_at } : {}) };
    }
    if (this.s !== s || s.id !== this.s?.id) throw error("сеанс изменился после подтверждения", "session_lost");

    // The page could navigate or replace the control while the human was deciding. Recheck the tab, origin and refs now.
    const fresh = await this.page();
    if (fresh.id !== t.id || fresh.url !== url || this.current(fresh) === "") throw error("страница изменилась после подтверждения", "stale_ref");
    const freshTarget = await this.passwordField(this.refOf(args, fresh), fresh, origin);
    if (confirmTarget) await this.passwordField(this.refOf({ ref: args.confirm_ref }, fresh), fresh, origin);

    let created = null;
    await note({ stage: "executing", origin, saved: false, filled: false, confirm_shown: answer.confirm_shown === true });
    if (action === "password_generate_fill" || auto && mode === "unique") {
      const account = auto ? display.account : `${answer.account || ""}`.trim(), label = auto ? display.label : `${answer.label || ""}`.trim();
      if (!account || !label) throw error("логин и название записи обязательны", "cancelled");
      created = await this.vault.appendEntry({ origin, account, label, secret, operationId: `${operationId || ""}` });
      selected = { entry: created.entry };
      await note({ stage: "saved", origin, saved: true, filled: false, entry_id: created.entry.id, confirm_shown: answer.confirm_shown === true });
    }
    // From this point onward the page may hold the secret. A session-scoped tab marker survives service-worker restarts;
    // no later read, snapshot or screenshot can accidentally carry a site's echo of that password to MCP.
    s.passwordTouched = true; await this.markPasswordTab(t.id, origin); await this.save();
    const fill = async ({ ref, info }) => {
      const out = await this.runFrame(t.id, ref.frameId, PASSWORD_FIELD_FILL, { index: ref.index, name: info.name, value: secret, expectedOrigin: origin });
      if (out?.error) throw error(out.error, out.code || "outcome_unknown");
      if (!out?.ok) throw error("парольное поле не подтвердило действие", "outcome_unknown");
    };
    await fill(freshTarget);
    await note({ stage: "filled", origin, saved: !!created, filled: true, entry_id: created?.entry?.id || null, confirm_shown: answer.confirm_shown === true });
    if (confirmTarget) {
      try { await fill(confirmTarget); }
      catch { throw error("основное поле могло заполниться, а поле подтверждения — нет; проверьте страницу вручную", "outcome_unknown"); }
    }
    s.wrote = true; s.version++; s.refs.clear(); await this.save();
    const credentialRef = selected?.entry ? (selected.entry.credential_ref || await this.vault.credentialRef(selected.entry)) : null;
    const finalReceipt = await note({ stage: "filled", origin, saved: !!created, filled: true, entry_id: created?.entry?.id || null, confirm_shown: answer.confirm_shown === true });
    return { status: created || action === "password_generate_fill" ? "saved" : "filled", origin, receipt: finalReceipt, ...(credentialRef ? { credential_ref: credentialRef } : {}),
      ...(auto ? { password_mode: mode, account: display.account, saved_in_vault: true } : {}), confirm_shown: answer.confirm_shown === true, ...(answer.shown_at ? { shown_at: answer.shown_at } : {}) };
  }
  async ensureAttachmentPermission(origin) {
    const origins = [`${origin}/*`];
    const ok = await Promise.resolve(this.x.permissions?.contains?.({ origins })).catch(() => false);
    if (ok) return;
    const host = new URL(origin).hostname;
    this.onPermission?.({ domains: [host], origins, attachment: true });
    throw error(`разрешите расширению доступ только к ${origin} кнопкой «Разрешить доступ к сайтам» в окне расширения, затем повторите attachment_read`, "permission_required");
  }
  async attachmentUpload(op, name, bytes, args) {
    if (bytes.length < 1 || bytes.length > MCP_ATTACHMENT_MAX_BYTES) throw error(`attachment size must be 1-${Math.round(MCP_ATTACHMENT_MAX_BYTES / 1048576)} MB`, "attachment_too_large");
    const detected = detectAttachmentType(bytes.subarray(0, Math.min(bytes.length, 65536)));
    if (detected === "macro-enabled-office") throw error("macro-enabled Office files are refused", "unsupported_file_type");
    if (detected === "unknown") throw error("file type is not recognizable from its contents", "unsupported_file_type");
    const total = bytes.length, chunkSize = MCP_ATTACHMENT_CHUNK_BYTES;
    let final = null;
    for (let offset = 0; offset < total; offset += chunkSize) {
      const part = bytes.subarray(offset, Math.min(total, offset + chunkSize)); let binary = "";
      for (let p = 0; p < part.length; p += 0x8000) binary += String.fromCharCode(...part.subarray(p, Math.min(part.length, p + 0x8000)));
      const last = offset + part.length === total;
      const response = await this.callCore("mcp_attachment", { id: Number(op.id), device_id: Number(op.device_id), offset, total, chunk: btoa(binary), name,
        ...(last ? { final: true, max_pages: clamp(args.max_pages ?? MCP_ATTACHMENT_MAX_PAGES, 1, 100), ocr: args.ocr === "off" ? "off" : "auto" } : {}) }, { timeoutMs: last ? 150000 : 30000 });
      if (response?.error) throw error(`${response.error}: ${response.hint || "the core refused the attachment"}`, response.code || "attachment_upload_failed");
      if (last) final = response?.result || null;
    }
    if (!final) throw error("the core did not return extracted attachment text", "attachment_upload_failed");
    return final;
  }
  async uploadFile(args, op, tab) {
    const s = this.s;
    if (s?.policy !== "web_interactive") throw error("host_not_allowed", "host_not_allowed");
    if (!Number.isInteger(Number(op.id)) || !/^[A-Za-z0-9]{40}$/.test(`${args.file_id || ""}`)
      || Object.keys(args).some((key) => !["ref", "file_id"].includes(key))) throw error("bad_type", "bad_type");
    const ref = this.refOf(args, tab);
    if (ref.tag !== "input" || ref.type !== "file") throw error("not_file_input", "not_file_input");
    let offset = 0, file = null; const parts = [], maxBytes = 100 * 1024 * 1024;
    const uploadEpoch = this.navigationEpoch.get(tab.id) || 0;
    const signal = op.uploadAbort?.signal;
    const assertActive = () => {
      if (!op.aborted && !signal?.aborted) return;
      throw Object.assign(error("file upload was cancelled before insertion", "cancelled"), { nothing_done: true });
    };
    const waitForActive = async (promise) => {
      assertActive();
      if (!signal) return promise;
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(error("file upload was cancelled before insertion", "cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      try { return await Promise.race([promise, aborted]); }
      finally { signal.removeEventListener("abort", onAbort); }
    };
    const validatePage = async () => {
      assertActive();
      const live = await Promise.resolve(this.x.tabs.get(tab.id)).catch(() => null);
      if (!live || this.s !== s || s.tabs.get(s.current) !== tab.id || ref.tab !== s.current || ref.version !== s.version)
        throw error("file upload stopped because its tab or snapshot changed; take a new snapshot and retry", "navigation_changed");
      if ((this.navigationEpoch.get(tab.id) || 0) !== uploadEpoch)
        throw error("file upload stopped because the document navigated during transfer; take a new snapshot and retry", "navigation_changed");
      let url;
      try { url = this.current(live); }
      catch { throw error("file upload stopped because the tab left this session's allowed hosts", "out_of_scope"); }
      if (live.status !== "complete" || live.url !== ref.page || url !== ref.page)
        throw error("file upload stopped because the page or URL changed during transfer; take a new snapshot and retry", "navigation_changed");
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
      if (file) {
        const allowed = (file.allowed_hosts || []).some((value) => { const root = `${value}`.toLowerCase().replace(/^www\./, ""); return host === root || host.endsWith(`.${root}`); });
        if (!allowed) throw error("host_not_allowed", "host_not_allowed");
      }
      return { tab: live, url, origin: new URL(url).origin };
    };
    await this.assertWriteAllowed(tab);
    const initialPage = await validatePage();
    try {
      for (;;) {
        assertActive();
        const response = await waitForActive(this.callCore("mcp_upload_file", { id: Number(op.id), offset }, { timeoutMs: 30000 }));
        assertActive();
        if (response?.error) throw error(response.error, response.stage || response.error);
        if (!file) file = response?.file;
        if (!file || file.file_id !== args.file_id || !Number.isSafeInteger(Number(file.size)) || Number(file.size) < 1 || Number(file.size) > maxBytes
          || typeof response.chunk !== "string" || Number(response.offset) !== offset) throw error("bad_type", "bad_type");
        const binary = atob(response.chunk), part = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
        if (!part.length || offset + part.length > Number(file.size)) throw error("bad_type", "bad_type");
        parts.push(part); offset += part.length;
        if (response.next_offset === null) break;
        if (Number(response.next_offset) !== offset) throw error("bad_type", "bad_type");
      }
    } catch (e) {
      if (["too_large", "bad_type", "foreign_tenant", "expired", "host_not_allowed", "cancelled", "outcome_unknown"].includes(e?.code)) throw e;
      throw error("cancelled", "cancelled");
    }
    assertActive();
    if (offset !== Number(file.size)) throw error("bad_type", "bad_type");
    const ready = await this.run(tab.id, RESOLVE_REF, ref);
    if (ready?.error) throw error("not_file_input", ready.code || "not_file_input");
    let page = await validatePage();
    await this.assertWriteAllowed(page.tab);
    page = await validatePage();
    let data = new Uint8Array(offset), at = 0;
    for (const part of parts) { data.set(part, at); at += part.length; }
    let binary = ""; for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, Math.min(i + 0x8000, data.length)));
    assertActive();
    op.insertStarted = true;
    let out;
    try { out = await this.run(tab.id, MCP_FILE_UPLOAD, { selector: ready.selector || ref.selector, index: ready.index ?? ref.index,
      name: file.name, mime: file.mime, size: file.size, sha256: file.sha256, data_base64: btoa(binary), expectedUrl: page.url, expectedOrigin: page.origin }); }
    catch (e) { throw error("outcome_unknown", "outcome_unknown"); }
    assertActive();
    if (this.s !== s || this.s.tabs.get(this.s.current) !== tab.id) throw error("file upload stopped because its session changed before insertion", "navigation_changed");
    if (page.url !== initialPage.url || page.origin !== initialPage.origin) throw error("file upload stopped because the page or origin changed during transfer", "navigation_changed");
    if (out?.error) { const e = error(out.error, out.stage || out.code || out.error); e.readback = out.readback; throw e; }
    s.version++; s.refs.clear(); s.wrote = true; await this.save();
    return { url: page.url, action: "upload", file_id: file.file_id, readback: out.readback, hash_verified: out.hash_verified === true, form_submitted: false };
  }
  async attachmentRead(args, op, tab) {
    const s = this.s;
    if (!s || !Number.isInteger(Number(op.id)) || !Number.isInteger(Number(op.device_id))) throw error("attachment_read needs an active client browser operation", "invalid");
    if (Object.keys(args).some((k) => !["ref", "url", "max_pages", "ocr"].includes(k))) throw error("attachment_read accepts only ref, url, max_pages and ocr", "invalid_argument");
    if (!!args.ref === !!args.url) throw error("provide exactly one snapshot ref or URL", "invalid_argument");
    if (args.ocr !== undefined && !["auto", "off"].includes(args.ocr)) throw error("ocr must be auto or off", "invalid_argument");
    let url = "";
    if (args.ref) {
      const ref = s.refs.get(`${args.ref}`);
      if (!ref || ref.tab !== s.current || ref.version !== s.version || ref.page !== tab.url) throw error("stale attachment ref: take a fresh snapshot", "stale_ref");
      if (!ref.attachmentRef || !ref.url) throw error("this ref is not a downloadable attachment; take a fresh snapshot", "invalid_argument");
      url = this.scoped(ref.rawUrl || ref.url) || "";
    } else url = this.scoped(`${args.url || ""}`) || "";
    if (!url) throw error("attachment URL is outside the selected browser hosts", "out_of_scope");
    const origin = new URL(url).origin;
    const tabOrigin = /^https?:$/.test(new URL(tab.url).protocol) ? new URL(tab.url).origin : "";
    let meta = null, bytes = null;
    // Same-origin download runs in the page's isolated content-script world so the browser applies the site's own session.
    // Chrome's PDF viewer and pages where injection is unavailable fall through to the extension context below.
    if (origin === tabOrigin) {
      try {
        meta = await this.run(tab.id, MCP_ATTACHMENT_FETCH, { stage: "start", url, maxBytes: MCP_ATTACHMENT_MAX_BYTES }, this.deadlines.attachment - 10000);
        if (meta?.needs_background) { url = this.scoped(meta.redirect_to || url) || ""; meta = null; }
      } catch (e) { if (!/out_of_scope|Cannot access|Missing host permission|permission to access/i.test(`${e?.code || ""} ${e?.message || e}`)) throw e; }
    }
    if (meta?.size) {
      const first = Uint8Array.from(atob(meta.chunk), (c) => c.charCodeAt(0));
      if (detectAttachmentType(first) === "macro-enabled-office") { await this.run(tab.id, MCP_ATTACHMENT_FETCH, { stage: "clear" }).catch(() => {}); throw error("macro-enabled Office files are refused", "unsupported_file_type"); }
      // Stream each bounded piece to the authenticated node relay; no response headers, cookies or URL accompany the bytes.
      const total = meta.size, chunkSize = MCP_ATTACHMENT_CHUNK_BYTES;
      try {
        let result = null;
        for (let offset = 0; offset < total; offset += chunkSize) {
          const part = offset === 0 ? meta : await this.run(tab.id, MCP_ATTACHMENT_FETCH, { stage: "chunk", offset, limit: chunkSize }, this.deadlines.attachment - 10000);
          const raw = Uint8Array.from(atob(part.chunk), (c) => c.charCodeAt(0));
          const last = offset + raw.length === total;
          const response = await this.callCore("mcp_attachment", { id: Number(op.id), device_id: Number(op.device_id), offset, total, chunk: part.chunk, name: meta.name,
            ...(last ? { final: true, max_pages: clamp(args.max_pages ?? MCP_ATTACHMENT_MAX_PAGES, 1, 100), ocr: args.ocr === "off" ? "off" : "auto" } : {}) }, { timeoutMs: last ? 150000 : 30000 });
          if (response?.error) throw error(`${response.error}: ${response.hint || "the core refused the attachment"}`, response.code || "attachment_upload_failed");
          if (last) result = response?.result || null;
        }
        if (!result) throw error("the core did not return extracted attachment text", "attachment_upload_failed");
        return result;
      } finally { await this.run(tab.id, MCP_ATTACHMENT_FETCH, { stage: "clear" }).catch(() => {}); }
    }
    if (!this.fetchImpl) throw error("the browser cannot fetch this attachment", "attachment_download_failed");
    const fetched = await fetchAttachmentBytes(this.fetchImpl, url, { scope: (u) => this.scoped(u), ensurePermission: (o) => this.ensureAttachmentPermission(o) });
    bytes = fetched.bytes;
    return this.attachmentUpload(op, fetched.name, bytes, args);
  }
  async fieldValue(args, tab) {
    if (this.s.policy !== "web_interactive") throw error("field_value needs web_interactive policy", "permission_denied");
    if (Object.keys(args).some((k) => !["ref", "offset", "limit"].includes(k))) throw error("field_value accepts only ref, offset and limit", "invalid_argument");
    if (!args.ref) throw error("field_value needs a fresh text-field ref from snapshot", "invalid_argument");
    const ref = this.refOf(args, tab);
    const resolved = await this.run(tab.id, RESOLVE_REF, ref);
    if (resolved?.error) throw error(resolved.error, resolved.code || "stale_ref");
    const offset = Math.floor(clamp(args.offset ?? 0, 0, Number.MAX_SAFE_INTEGER));
    const limit = Math.floor(clamp(args.limit ?? 4000, 1, 20000));
    await this.run(tab.id, WAIT_COMBO_OPTIONS, { timeout_ms: 1200 });
    const ready = await this.run(tab.id, RESOLVE_REF, ref);
    if (ready?.error) throw error(ready.error, ready.code || "stale_ref");
    const result = await this.run(tab.id, FIELD_VALUE, { selector: ready.selector || ref.selector, index: ready.index ?? ref.index, chunk: true, offset, limit });
    if (result?.error) throw error(result.error, result.code || "invalid");
    return { url: this.current(tab), action: "field_value", ...result };
  }
  async action(action, args, op = {}) {
    const operationId = op?.id ?? null;
    const s = this.s, x = this.x;
    if (HOUSEKEEPING_ACTIONS.has(action)) {
      if (s?.purpose !== "housekeeping") throw error("own window actions need a purpose=housekeeping session", "permission_denied");
      if (action === "own_windows") { if (Object.keys(args).length) throw error("own_windows accepts no arguments", "invalid_argument"); return this.ownWindows(); }
      return this.closeOwnWindow(args);
    }
    if (s?.purpose === "housekeeping") throw error("only own_windows and close_own_window are allowed in a housekeeping session", "permission_denied");
    if (action === PASSWORD_RECEIPT_ACTION) {
      if (Object.keys(args).some((key) => key !== "operation_id") || !/^\d{1,20}$/.test(`${args.operation_id ?? ""}`)) throw error("password_receipt needs one operation_id", "invalid_argument");
      const receipt = await this.passwordReceipts.get(s.id, args.operation_id);
      return receipt || { operation_id: `${args.operation_id}`, origin: null, saved: "unknown", filled: "unknown", entry_id: null, stage: "unknown", reason: "receipt_not_found", at: new Date().toISOString() };
    }
    if (action === "vault_status") {
      if (Object.keys(args).length) throw error("vault_status accepts no arguments", "invalid_argument");
      if (!this.vault) return { state: "not_initialized", auto_generate: false, write_only_available: false, protection: "master_phrase" };
      const status = await this.vault.status();
      return { state: ["not_initialized", "locked", "unlocked"].includes(status.state) ? status.state : "not_initialized",
        auto_generate: status.auto_generate === true, write_only_available: status.write_only_available === true,
        password_mode: status.password_mode === "preset" ? "preset" : "unique", has_saved_password: status.has_saved_password === true,
        protection: status.protection === "none" ? "none" : "master_phrase" };
    }
    if (action === "tabs") {
      const out = [];
      for (const [n, id] of s.tabs) { const t = await Promise.resolve(x.tabs.get(id)).catch(() => null); out.push({ tab_id: n, url: t ? (this.scoped(t.url || "") || (!t.url || t.url === "about:blank" ? "about:blank" : "restricted")) : "closed", active: n === s.current }); }
      return { tabs: out };
    }
    if (action === "password_entries") return this.passwordEntries(args);
    const activeTab = s.tabs.get(s.current);
    if (activeTab != null && await this.passwordTabUsed(activeTab)) throw error("после парольного заполнения эта вкладка закрыта для чтения MCP; завершите сеанс, чтобы сайт не мог вернуть пароль в ответах", "blocked_action");
    if (PASSWORD_ACTIONS.has(action)) return this.passwordAction(action, args, operationId);
    if (s.attached && ["new_tab", "close_tab"].includes(action)) throw error("the session works only in the tab the owner handed over: no new tabs, and the tab is never closed by a command (browser_release detaches)", "blocked_action");
    if (action === "new_tab") { if (s.tabs.size >= MAX_TABS) throw error("tab_limit"); return { tab_id: await this.newTab(), url: "about:blank" }; }
    if (action === "select_tab") {
      const n = Number(args.tab_id); if (!s.tabs.has(n)) throw error("tab_not_found", "stale_tab");
      s.current = n; s.version++; s.refs.clear();
      await Promise.resolve(x.tabs.update(s.tabs.get(n), { active: true })).catch(() => {});   // within the session's own window
      return { tab_id: n };
    }
    if (action === "close_tab") {
      const n = Number(args.tab_id || s.current); if (!s.tabs.has(n)) throw error("tab_not_found", "stale_tab");
      if (s.tabs.size === 1) await this.newTab();   // the window never closes by a command: that is release
      const id = s.tabs.get(n); s.tabs.delete(n); await Promise.resolve(x.tabs.remove(id)).catch(() => {});
      s.current = s.tabs.keys().next().value; s.version++; s.refs.clear();
      return { closed: n, selected: s.current };
    }
    const t = await this.page();
    if (t.discarded) throw error(`${await this.unresponsive(t.id, 0)}`.replace(/did not answer within 0 s/, "is unloaded"), "page_unresponsive");
    if (action === "attachment_read") return this.attachmentRead(args, op, t);
    if (action === "upload") return this.uploadFile(args, op, t);
    if (action === "field_value") return this.fieldValue(args, t);
    const viewerPdf = pdfViewerSource(t.url || "");
    if (action === "read" && viewerPdf) return { url: viewerPdf, title: t.title || "", kind: args.kind === "html" ? "html" : "text", content: "", offset: 0, next_offset: null,
      hint: `Chrome is showing its internal PDF viewer. Use browser_command attachment_read {url:"${viewerPdf}"} to download and extract its pages.` };
    if (action === "screenshot" && viewerPdf) throw error(`Chrome refused a screenshot of its internal PDF viewer. Use attachment_read {url:"${viewerPdf}"} to read the document; no broader permission is needed.`, "attachment_read_available");
    if (WRITE.has(action)) {
      const ref = this.refOf(args, t);
      if (action === "click") {
        // owner 24.10.2026: nothing is refused by a control's name — a read-only session clicks whatever it needs to get data;
        // the instructions keep it from clicks that change the account, and typing stays web_interactive only
      } else if (s.policy !== "web_interactive") throw error("interactive action blocked by session policy", "blocked_action");
      // AW-55: an action is never injected into a page that cannot run it now — on a frozen page it would run whenever the
      // page wakes up (an «unknown» that may happen later); this way it is a known failure and nothing was done
      await this.assertWriteAllowed(t);
      const r = { ...ref, action, policy: s.policy };
      if (action === "fill") {
        if (!(["input", "textarea"].includes(ref.tag) || ref.role === "textbox") || /^(?:password|hidden|file)$/.test(ref.type) || ref.secret) throw error("field is not editable", "blocked_action");
        if (typeof args.value !== "string" || args.value.length > 5000) throw error("invalid value", "invalid");
        r.value = args.value;
      } else if (action === "select") {
        if (ref.tag !== "select") throw error("select works only with a native <select>; for a combobox, use snapshot.controls[].combobox.options and click an option ref", "not_native_select");
        if (typeof args.value !== "string" || args.value.length > 200) throw error("invalid native select value", "invalid");
        r.value = args.value;
      } else if (action === "keypress") {
        if (typeof args.key !== "string" || !/^(?:Enter|Tab|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Backspace|Delete|[A-Za-z0-9])$/.test(args.key)) throw error("invalid key", "invalid");
        r.key = args.key;
      }
      let out;
      try {
        if (action === "click" && ref.datalistOption) {
          const input = ref.datalistOption.input;
          const resolved = await this.run(t.id, RESOLVE_REF, input);
          if (resolved?.error) throw error(resolved.error, resolved.code || "stale_ref");
          out = await this.run(t.id, COMBO_OPTION_CLICK, { selector: resolved.selector || input.selector, index: resolved.index ?? input.index,
            list_id: ref.datalistOption.list_id, value: ref.datalistOption.value });
        } else if (action === "click" && ref.comboboxOption) {
          const resolved = await this.run(t.id, RESOLVE_REF, ref);
          if (resolved?.error) throw error(resolved.error, resolved.code || "stale_ref");
          const expected = ref.comboboxOption.option || {};
          out = await this.run(t.id, COMBO_OPTION_CLICK, { selector: resolved.selector || ref.selector, index: resolved.index ?? ref.index,
            value: expected.value || "", id: expected.id || "", label: expected.label || ref.name || "", option: true });
        } else out = await this.run(t.id, MCP_ELEMENT, r);
      }
      catch (e) { if (/Frame with ID \d+ was removed|frame was removed|document was unloaded|Execution context was destroyed/i.test(`${e?.message}`)) out = { ok: true }; else throw Object.assign(e, { code: e.code || "outcome_unknown" }); }
      if (out?.error) throw error(out.error, out.code || "invalid");
      s.version++; s.refs.clear(); s.wrote = true;
      await sleep(300);
      // readback (AW-47): did the value land — the site's script may reformat or reject it
      let check = {};
      if (action === "fill" || action === "select" || ref.type === "checkbox" || ref.type === "radio" || ref.datalistOption) {
        const readRef = ref.datalistOption?.input || ref;
        await this.run(t.id, WAIT_COMBO_OPTIONS, { timeout_ms: 1200 }).catch(() => null);
        const ready = await this.run(t.id, RESOLVE_REF, readRef).catch(() => ({ error: "field is gone" }));
        const now = ready?.error ? { gone: true } : await this.run(t.id, FIELD_VALUE, { selector: ready.selector || readRef.selector, index: ready.index ?? readRef.index }).catch((e) => e?.code === "page_unresponsive" ? { unresponsive: e.message } : { gone: true });
        check = now.unresponsive
          ? (action === "select" && out?.value_set_now ? { value_set: true, value_now: out.value, note: "the option was set (confirmed in the page before the site's change handler ran); the page has been busy since — probably the site's own change handler: check with snapshot before the next action" } : { value_set: null, note: `readback: ${now.unresponsive}` })
          : verdictOf(now, action === "fill" ? r.value : action === "select" || ref.datalistOption ? out?.value : undefined);
        if ((action === "select" || ref.datalistOption) && out?.label) check.label = out.label;
      }
      if (action === "click" && ref.comboboxOption) {
        const input = ref.comboboxOption.input;
        const resolvedInput = await this.run(t.id, RESOLVE_REF, input).catch(() => ({ error: "combobox field is gone", code: "stale_ref" }));
        const now = resolvedInput?.error ? { gone: true } : await this.run(t.id, FIELD_VALUE, { selector: resolvedInput.selector || input.selector, index: resolvedInput.index ?? input.index }).catch(() => ({ gone: true }));
        const selected = now?.selected_option || null, expected = ref.comboboxOption.option || {};
        const hasValue = expected.value !== undefined && expected.value !== null && `${expected.value}` !== "";
        const matches = !!selected && (hasValue ? `${selected.value ?? ""}` === `${expected.value}`
          : expected.id ? `${selected.id ?? ""}` === `${expected.id}` : (!!expected.label && `${selected.label ?? ""}` === `${expected.label}`));
        const requested = { label: expected.label || ref.name || "", value: expected.value ?? "", ...(expected.id ? { id: expected.id } : {}) };
        check = { selection_set: matches, selected_option: selected, ...(!matches ? { requested, selected, note: now?.note || "The selected value does not match the requested option; the owner must re-check the form value." } : {}) };
        if (!matches) check = { ...check, ok: false, code: "wrong_selection", message: "The widget selected a different value than requested. The owner must re-check the form before continuing." };
      }
      if (action === "click" && ref.kind === "combobox_toggle" && out?.code === "selection_changed")
        check = { ok: false, code: out.code, message: out.message, before: out.before, after: out.after };
      if (action === "click" && out?.combobox_clear) check = { ...(out.ok === false ? { ok: false, code: out.code, message: out.message } : {}), cleared: out.cleared, selected_option: out.selected_option, hidden_id_present: out.hidden_id_present };
      const during = await this.mark(t.id);
      // the owner typed in this tab while the AI filled (input conflict): said, never silently overwritten again
      if (s.attached && during?.human_ms != null && during.human_ms < 1000) check.conflict = "person_typed_during_action: the owner typed in this tab at the same moment — check the field with snapshot and ask him before filling it again";
      const after = await this.page();
      if (after.status === "loading") await this.navigated(after.id, async () => {}).catch(() => {});
      const now = await this.page();
      return { tab_id: s.current, url: this.current(now), title: now.title || "", action, ...(ref.kind ? { kind: ref.kind } : {}),
        ...(action === "click" && ref.kind === "combobox_toggle" ? { opened_by: out?.opened_by ?? null, expanded: out?.expanded === true } : {}),
        ...(ref.danger ? { danger: true, danger_name: ref.name, danger_action: action } : {}), ...(action === "click" && ref.kind === "navigation_open" ? { may_mark_read: true } : {}), ...check };
    }
    if (action === "navigate" || action === "search" || action === "follow") {
      let url, filterRequest = null, rejectedUrl = action === "navigate" ? args.url : null;
      if (action === "search") {
        if (s.policy === "linkedin_read_only") { filterRequest = searchUrlReport(args.kind, args.query, args.location || "", args); url = filterRequest?.url || null; }
        else {
          const found = await this.run(t.id, MCP_SEARCH, { query: args.query });
          if (found?.error) throw error(found.error, found.code || "invalid");
          url = this.scoped(found?.url || "");
        }
      }
      else if (action === "follow") {
        const ref = this.refOf(args, t);
        rejectedUrl = ref.rawUrl;
        if (!ref.url) throw error(blockedLinkedInUrlHint(rejectedUrl) || "URL outside the selected site scope", "blocked_url");
        if (!(await this.run(t.id, MCP_LINK, { href: ref.rawUrl, name: ref.name }))) throw error("stale element ref", "stale_ref");
        url = ref.url;
      } else if (s.policy === "linkedin_read_only") { filterRequest = safeLinkedInUrlReport(args.url); url = filterRequest?.url || null; }
      else url = this.scoped(`${args.url || ""}`);
      if (!url) throw error(blockedLinkedInUrlHint(rejectedUrl) || "URL outside the selected site scope", "blocked_url");
      const nav = await this.navigated(t.id, () => x.tabs.update(t.id, { url }));
      const actualUrl = nav?.url || this.current(await this.page());
      if (filterRequest) s.linkedinFilters = filterRequest;
      else if (action === "follow" && !/^https:\/\/www\.linkedin\.com\/(?:jobs\/search\/?|search\/results\/content\/?)\?/.test(actualUrl)) s.linkedinFilters = null;
      const visiblePills = filterRequest ? await this.run(t.id, LINKEDIN_FILTER_PILLS).catch(() => []) : [];
      const filters = filterRequest ? mergeLinkedInFilterReport(filterRequest, linkedinFilterReport(actualUrl, actualUrl), visiblePills) : {};
      return { ...nav, ...filters };
    }
    // #AW-60: entries a page added without a user gesture (an SPA row opened by our click) are skipped by tabs.goBack
    // («Cannot find a next page in history») — the page's own history.back() still walks them
    if (action === "back") return this.navigated(t.id, () => Promise.resolve(x.tabs.goBack(t.id)).catch(() => this.run(t.id, () => { history.back(); return true; })));
    if (action === "reload") return this.navigated(t.id, () => x.tabs.reload(t.id));
    const url = this.current(t);
    if (action === "wait") { await sleep(clamp(args.ms, 0, 3000)); return { url, waited_ms: clamp(args.ms, 0, 3000) }; }
    if (action === "scroll") {
      const ref = args.ref ? this.refOf(args, t) : null;
      const target = ["window", "auto", "results", "detail"].includes(args.target) ? args.target : "auto";
      const r = await this.run(t.id, SCROLL, { pixels: clamp(args.pixels || 800, -3000, 3000), to: ["end", "top"].includes(args.to) ? args.to : "", target, ref: ref ? { selector: ref.selector, index: ref.index } : null, more: args.load_more !== false });
      if (args.settle_ms !== 0) await sleep(clamp(args.settle_ms ?? 800, 0, 3000));
      return { url, ...r };
    }
    if (action === "cards") {
      const pageUrl = new URL(url), onLinkedIn = /(^|\.)linkedin\.com$/.test(pageUrl.hostname), onJobsSearch = /^\/jobs\/search\/?$/.test(pageUrl.pathname);
      const readBudget = Math.max(1, Number(this.deadlines.read) || 25000);
      const expandMs = Math.max(1, Math.min(this.scriptMs, 3000, Math.floor(readBudget * 0.12)));
      const filterMs = Math.max(1, Math.min(this.scriptMs, 3000, Math.floor(readBudget * 0.12)));
      const cardsMs = Math.max(1, Math.min(this.scriptMs, 8000, Math.floor(readBudget * 0.32)));
      const detailMs = Math.max(1, Math.min(this.scriptMs, 6000, Math.floor(readBudget * 0.24)));
      if (args.expand !== false && onLinkedIn && !onJobsSearch && (await this.run(t.id, EXPAND, undefined, expandMs).catch(() => 0)) > 0) await sleep(Math.min(600, Math.floor(readBudget * 0.03)));
      const visiblePills = onLinkedIn ? await this.run(t.id, LINKEDIN_FILTER_PILLS, undefined, filterMs).catch(() => []) : [];
      const filterReport = mergeLinkedInFilterReport(s.linkedinFilters, linkedinFilterReport(url, url), visiblePills);
      const cards = cardsOf(await this.run(t.id, CARDS, { cursor: args.cursor || null, limit: args.limit, budget_ms: Math.max(1, Math.min(6000, cardsMs - 500)) }, cardsMs),
        { policy: s.policy, hosts: s.hosts }, shortHash, (u) => this.scoped(u), filterReport);
      let detail = null, detailWarning = "";
      if (cards.kind === "linkedin_jobs" && !args.cursor) {
        try { detail = await this.detail(t.id, false, detailMs); }
        catch (e) { if (["page_unresponsive", "timeout"].includes(e?.code)) {
          detail = { description_status: "not_loaded", description: "", incomplete: ["description"], incomplete_reason: { description: e?.code || "detail_read_failed" }, hint: e?.hint || e?.message || "LinkedIn job detail could not be read within the bounded retry window." };
          detailWarning = detail.hint;
        } else throw e; }
      }
      return { url, title: t.title || "", ...cards, ...(detail ? { detail } : {}), ...(detailWarning ? { detail_warning: detailWarning } : {}) };
    }
    if (action === "post_link") {
      if (s.policy !== "linkedin_read_only") throw error("post_link needs linkedin_read_only policy", "permission_denied");
      if (Object.keys(args).some((key) => key !== "ref") || typeof args.ref !== "string" || !args.ref || args.ref.length > 200)
        throw error("post_link accepts only a post ref from snapshot.post_cards or cards.items[].id", "invalid_argument");
      let cardId = args.ref;
      const snapshotRef = s.refs.get(args.ref);
      if (snapshotRef) {
        if (!snapshotRef.postCard || snapshotRef.tab !== s.current || snapshotRef.version !== s.version || snapshotRef.page !== t.url)
          throw error("post_link needs a fresh post card ref from snapshot.post_cards", "stale_ref");
        cardId = snapshotRef.postCardId;
      }
      const human = await this.probe(t.id);
      if (human?.human_ms != null && human.human_ms < HUMAN_MS) throw error("person_using_browser: the owner is working in this tab right now; try again in a few seconds", "busy");
      const raw = await this.run(t.id, CARDS);
      const source = rawCardForId(raw, cardId, { policy: s.policy, hosts: s.hosts }, shortHash, (u) => this.scoped(u));
      if (!source) throw error("post ref is not present in the current LinkedIn Posts listing; take a fresh cards or snapshot result", "stale_ref");
      const urn = `${source.id || cardId}`.match(/^urn:li:(?:activity|ugcPost|share):\d+$/)?.[0] || "";
      const direct = safeLinkedInUrl(source.href || (urn ? `https://www.linkedin.com/feed/update/${urn}/` : ""));
      if (direct && /^https:\/\/www\.linkedin\.com\/(?:feed\/update\/urn:li:(?:activity|ugcPost|share):\d+|posts\/[A-Za-z0-9_-]+)\/?$/.test(direct)) return { url: direct, tab_id: s.current };
      if (!Number.isInteger(source.element_index)) throw error("post ref is not present in the current LinkedIn Posts listing; take a fresh cards or snapshot result", "stale_ref");
      const copied = await this.run(t.id, POST_LINK, { element_index: source.element_index, expected_text: source.text || "" });
      if (copied?.error) throw error(copied.error, copied.code || "post_link_failed");
      const safe = safeLinkedInUrl(copied?.clipboard || "");
      if (!safe) throw error("Copy link to post did not return a safe LinkedIn post URL", "invalid_post_url");
      s.version++; s.refs.clear();
      return { url: safe, tab_id: s.current };
    }
    if (action === "detail") return { url, ...(await this.detail(t.id, true)) };
    if (action === "structure") {
      const [shape, scan] = await Promise.all([this.run(t.id, STRUCTURE), this.run(t.id, MCP_ATTACHMENT_SCAN, { allowedHosts: s.hosts }).catch(() => ({ blocks: [] }))]);
      return { url, ...shape, ...(scan.blocks?.length ? { attachment_groups: scan.blocks } : {}) };
    }
    if (action === "attachments") {
      let scan = await this.run(t.id, MCP_ATTACHMENT_SCAN, { allowedHosts: s.hosts });
      const declaredMissing = (value) => (value.blocks || []).some((block) => block.loading || (block.declared_count !== null && block.found_count < block.declared_count));
      if (scan.blocks?.length && declaredMissing(scan)) {
        const block = scan.blocks.find((item) => item.loading || (item.declared_count !== null && item.found_count < item.declared_count));
        await this.run(t.id, MCP_ATTACHMENTS_SCROLL, { element_index: block?.element_index }).catch(() => null);
        await sleep(350);
        scan = await this.run(t.id, MCP_ATTACHMENT_SCAN, { allowedHosts: s.hosts });
      }
      const declared = (scan.blocks || []).reduce((sum, block) => sum + (Number(block.declared_count) || 0), 0);
      const found = (scan.attachments || []).filter((item) => item.url && this.scoped(item.url)).length;
      if (scan.blocks?.length && declaredMissing(scan)) {
        const notLoaded = error(`attachments_not_loaded: вложения ещё не загрузились; заявлено ${declared || (scan.blocks || []).reduce((n, block) => n + block.candidate_count, 0)}, найдено ${found}. Прокрутите страницу к вложениям и повторите attachments.`, "attachments_not_loaded");
        notLoaded.details = { state: "loading", declared: declared || null, found };
        throw notLoaded;
      }
      s.version++; s.refs.clear();
      let serial = 0;
      const attachments = [];
      for (const item of scan.attachments || []) {
        const safe = item.url ? this.scoped(item.url) : null;
        if (!safe || !Number.isInteger(item.element_index)) continue;
        const name = item.name || `Вложение ${attachments.length + 1} (картинка)`;
        const ref = `r${s.version}_a${++serial}`;
        s.refs.set(ref, { element_index: item.element_index, tag: item.tag || (item.is_image ? "img" : "a"), role: item.tag === "a" ? "link" : "img",
          name, kind: "navigation_open", danger: false, attachmentRef: true, url: safe, rawUrl: item.url, selector: "*", index: item.element_index,
          page: t.url, tab: s.current, version: s.version });
        attachments.push({ ref, name, url: redactMcpUrl(safe), kind: item.kind || "other" });
      }
      return { url, title: t.title || "", state: "ready", declared: declared || null, found: attachments.length, attachments };
    }
    if (action === "read") {
      const kind = args.kind === "html" ? "html" : "text";
      if (kind === "text" && pdfLikeUrl(url)) return { url, title: t.title || "", kind, content: "", offset: 0, next_offset: null,
        hint: "Chrome is showing a PDF viewer, whose document text is not page text. Use browser_command attachment_read with this url to download and extract its pages." };
      const full = `${(await this.run(t.id, kind === "html" ? MCP_READ_HTML : READ_PAGE, kind === "html" ? { allowedHosts: s.hosts } : kind)) || ""}`;
      const hash = shortHash(full) + shortHash(`${full.length}:${full.slice(-500)}`).slice(0, 4);
      const offset = clamp(args.offset, 0, 200000), limit = clamp(args.limit || 16000, 1, 30000);
      if (args.version && args.version !== hash) throw error("page changed; restart reading at offset 0", "stale_cursor");
      const u = new URL(url);
      const linkedinPost = u.hostname === "www.linkedin.com" && /^\/feed\/update\/urn:li:(?:activity|share|ugcPost):\d+\/?$/.test(u.pathname);
      const check = u.hostname.endsWith("linkedin.com") && /^\/jobs\//.test(u.pathname) ? { detail: await this.detail(t.id, args.detail === true) }
        : linkedinPost ? { detail: await this.detail(t.id, true) } : {};
      const state = full.trim() ? {} : await this.pageState(t.id, 0);
      // the current values of the page's form fields (AW-47) on the first chunk; secret ones only as «filled»
      const fields = kind === "text" && !offset ? ((await this.run(t.id, SNAPSHOT_RAW, "fields").catch(() => null))?.fields || []).map(fieldView) : [];
      const thread = kind === "text" ? await this.run(t.id, THREAD_MESSAGES).catch(() => null) : null;
      return { url, title: t.title || "", kind, ...check, ...state, ...(fields.length ? { fields } : {}), ...(thread?.messages?.length ? thread : {}), content: full.slice(offset, offset + limit), offset, next_offset: offset + limit < full.length ? offset + limit : null, version: hash, truncated_at: 200000 };
    }
    if (action === "snapshot") {
      const token = this.token;
      await this.run(t.id, WAIT_COMBO_OPTIONS, { timeout_ms: 1200 });
      const raw = await this.run(t.id, SNAPSHOT_RAW);
      if (token !== this.token) throw error("superseded: the snapshot came after its deadline", "timeout");
      const scan = await this.run(t.id, MCP_ATTACHMENT_SCAN, { allowedHosts: s.hosts }).catch(() => ({ links: [], attachments: [], blocks: [], loading: false }));
      const rawLinks = [...(raw?.links || [])];
      for (const link of scan.links || []) {
        const at = rawLinks.findIndex((item) => Number(item.element_index ?? item.index) === Number(link.element_index));
        if (at >= 0) rawLinks[at] = { ...rawLinks[at], ...link, name: link.name || rawLinks[at].name,
          attachment_ref: !!(link.attachment_ref || rawLinks[at].attachment_ref), danger: !!(link.danger || rawLinks[at].danger) };
        else rawLinks.push(link);
      }
      s.refs.clear(); const links = [], controls = [], targets = [], passwordFields = [], byFingerprint = new Map(), byElement = new Map(); let serial = 0;
      const keyOf = (x) => x?.fingerprint ? `${x.fingerprint.role}|${x.fingerprint.name}|${x.fingerprint.path_hash}` : "";
      const addRef = (target, extra = {}) => {
        const elementKey = target.element_index != null && Number.isInteger(Number(target.element_index)) ? `${Number(target.element_index)}` : "";
        const existing = elementKey ? byElement.get(elementKey) : null;
        if (existing) {
          const kept = s.refs.get(existing);
          if (kept) s.refs.set(existing, { ...kept, ...target, ...extra,
            ...(target.attachment_ref || extra.attachmentRef ? { attachmentRef: true } : {}),
            selector: target.element_index != null ? "*" : (target.selector || kept.selector || "*"),
            index: Number(target.element_index ?? target.index ?? kept.index) || 0 });
          if (keyOf(target)) byFingerprint.set(keyOf(target), existing);
          return existing;
        }
        const ref = `r${s.version}_t${++serial}`;
        s.refs.set(ref, { ...target, ...extra, ...(target.attachment_ref ? { attachmentRef: true } : {}), selector: target.element_index != null ? "*" : (target.selector || "*"), index: Number(target.element_index ?? target.index) || 0, page: t.url, tab: s.current, version: s.version });
        if (elementKey) byElement.set(elementKey, ref);
        if (keyOf(target)) byFingerprint.set(keyOf(target), ref);
        return ref;
      };
      const post_cards = [];
      if (s.policy === "linkedin_read_only") {
        const rawCards = await this.run(t.id, CARDS);
        const cards = cardsOf(rawCards, { policy: s.policy, hosts: s.hosts }, shortHash, (u) => this.scoped(u));
        if (cards.kind === "linkedin_posts") for (const card of cards.items) {
          const source = rawCardForId(rawCards, card.id, { policy: s.policy, hosts: s.hosts }, shortHash, (u) => this.scoped(u));
          if (!source || !Number.isInteger(source.element_index)) continue;
          const ref = addRef({ element_index: source.element_index, tag: "div", type: "", role: "article", name: card.title || card.text?.slice(0, 160) || "LinkedIn post", kind: "action", danger: false },
            { postCard: true, postCardId: card.id });
          post_cards.push({ id: card.id, ref, title: card.title || "", text: (card.text || "").slice(0, 200) });
        }
      }
      const comboView = (control, controlRef) => {
        if (!control.combobox) return null;
        const inputRef = controlRef ? s.refs.get(controlRef) : null;
        const inputLocator = inputRef ? { selector: inputRef.selector, index: inputRef.index, fingerprint: inputRef.fingerprint, tag: inputRef.tag,
          type: inputRef.type, role: inputRef.role, name: inputRef.name } : null;
        const options = control.combobox.options.map((option) => {
          const { element_index, tag, type, role, name, kind, danger, fingerprint, datalist, list_id, ...publicOption } = option;
          let ref = null;
          if (s.policy === "web_interactive" && !option.disabled) {
            if (option.datalist) {
              const input = s.refs.get(controlRef);
              if (input) {
                ref = `r${s.version}_t${++serial}`;
                s.refs.set(ref, { tag: "option", type: "", role: "option", name: option.label, kind: "action", danger: false,
                  selector: "*", index: input.index, page: t.url, tab: s.current, version: s.version,
                  datalistOption: { input: { ...input }, list_id: option.list_id || control.combobox.controls_id, value: option.value } });
              }
            } else {
              ref = byFingerprint.get(keyOf(option)) || addRef({ ...option, tag: tag || "div", type: type || "", role: role || "option", name: name || option.label,
                kind: "action", danger: false, fingerprint: fingerprint || { role: role || "option", name: name || option.label, path_hash: "" } });
              if (ref && inputLocator) {
                const kept = s.refs.get(ref);
                if (kept) s.refs.set(ref, { ...kept, comboboxOption: { input: inputLocator, option: { label: option.label, value: option.value, ...(option.id ? { id: option.id } : {}) } } });
              }
            }
          }
          return { ...publicOption, ...(ref ? { ref } : {}) };
        });
        let toggle = null;
        if (control.combobox.toggle) {
          const rawToggle = control.combobox.toggle;
          const toggleRef = byFingerprint.get(keyOf(rawToggle)) || addRef({ ...rawToggle, kind: "combobox_toggle", danger: false });
          const kept = s.refs.get(toggleRef);
          if (kept) s.refs.set(toggleRef, { ...kept, kind: "combobox_toggle", ...(inputLocator ? { comboboxInput: inputLocator } : {}),
            comboboxControlsId: control.combobox.controls_id || "" });
          toggle = { name: rawToggle.name, ref: toggleRef, kind: "combobox_toggle" };
        }
        const selected = control.combobox.selected_option || options.find((option) => option.selected) || null;
        const selectedOption = selected ? { label: selected.label, value: selected.value, ...(selected.id ? { id: selected.id } : {}) } : null;
        return { ref: controlRef || null, expanded: !!control.combobox.expanded, controls_id: control.combobox.controls_id || null,
          active_descendant: control.combobox.active_descendant || null, ...(toggle ? { toggle } : {}), options, selected_option: selectedOption,
          ...(control.combobox.note ? { note: control.combobox.note } : {}) };
      };
      for (const target of raw?.targets || []) {
        if (!target.name) continue;
        const logout = LOGOUT_LABEL.test(`${target.name || ""}`) || /(?:^|\/)(?:logout|log-out|signout|sign-out)(?:\/|$)/i.test(`${target.url || ""}`);
        const safe = target.url ? this.scoped(target.url) : null;
        if (target.url && !safe) continue;
        const ref = addRef({ ...target, danger: !!target.danger || logout }, { ...(safe ? { url: safe, rawUrl: target.url } : {}) });
        targets.push({ role: target.role || target.tag, name: target.name, ref, kind: target.kind || "action", danger: !!target.danger || logout,
          ...(safe ? { url: redactMcpUrl(safe, { logout }) } : {}), ...(target.attachment_ref ? { attachment_ref: true } : {}) });
        if (targets.length >= 120) break;
      }
      for (const link of rawLinks) {
        const safe = this.scoped(link.href); if (!safe || !link.name) continue;
        const logout = !!link.danger || LOGOUT_LABEL.test(`${link.name || ""}`) || /(?:^|\/)(?:logout|log-out|signout|sign-out)(?:\/|$)/i.test(`${link.href || ""}`);
        const attachmentRef = !!link.attachment_ref;
        const ref = byFingerprint.get(keyOf(link)) || addRef({ ...link, selector: "*", element_index: link.element_index, tag: "a", type: "", role: "link", kind: "navigation_open", danger: false, fingerprint: link.fingerprint }, { url: safe, rawUrl: link.href, attachmentRef });
        // AW-70: the link may reuse the ref of the same element found as a target — the attachment mark and its URL go to that ref too
        const kept = s.refs.get(ref);
        if (kept) s.refs.set(ref, { ...kept, ...(attachmentRef ? { attachmentRef: true } : {}), danger: !!kept.danger || logout,
          url: kept.url || safe, rawUrl: kept.rawUrl || link.href });
        const target = targets.find((x) => x.ref === ref);
        links.push({ role: "link", name: link.name, ref, url: redactMcpUrl(safe, { logout }), kind: "navigation_open", danger: !!target?.danger || logout, ...(attachmentRef ? { attachment_ref: true } : {}) });
        if (links.length >= 100) break;
      }
      if (s.policy === "web_interactive") for (const control of raw?.controls || []) {
        if (!control.name) continue;
        const ref = control.secret ? null : byFingerprint.get(keyOf(control)) || addRef(control, { kind: control.kind || "action", danger: !!control.danger });
        if (ref && control.combobox) {
          const kept = s.refs.get(ref);
          if (kept) s.refs.set(ref, { ...kept, comboboxControl: true });
        }
        const target = ref ? targets.find((x) => x.ref === ref) : null;
        controls.push({ role: control.role || control.tag, name: control.name, ...(ref ? { ref } : {}), type: control.type, ...(target ? { kind: target.kind, danger: target.danger } : { kind: "action", danger: !!control.danger }),
          ...controlView(control), ...(control.combobox ? { combobox: comboView(control, ref) } : {}) });
        if (control.secret) s.refs.delete(ref);   // a secret field is listed (filled or not), never a ref
        if (controls.length >= 100) break;
      }
      else for (const control of raw?.controls || []) {
        if (!control.name || !control.combobox?.toggle) continue;
        const ref = byFingerprint.get(keyOf(control)) || addRef(control, { kind: control.kind || "action", danger: !!control.danger });
        const kept = s.refs.get(ref);
        if (kept) s.refs.set(ref, { ...kept, comboboxControl: true });
        const target = targets.find((x) => x.ref === ref);
        controls.push({ role: control.role || control.tag, name: control.name, ref, type: control.type,
          ...(target ? { kind: target.kind, danger: target.danger } : { kind: "action", danger: !!control.danger }),
          ...controlView(control), combobox: comboView(control, ref) });
        if (controls.length >= 100) break;
      }
      const fields = s.policy === "web_interactive" ? [] : (raw?.controls || []).filter((c) => c.name && (c.filled || c.checked || (c.value && c.tag !== "button"))).slice(0, 50).map((c) => ({ name: c.name, type: c.type || c.tag, ...controlView(c) }));
      // AW-58: password refs are a separate capability. Generic fill still gets no password ref; local confirmation is requested only when the owner enabled it.
      // Enumerate accessible frames, but expose no field value to the MCP result.
      if (s.policy === "web_interactive") for (const frame of await this.runAllFrames(t.id, PASSWORD_FIELDS_RAW)) {
        const frameId = Number(frame.frameId ?? 0), info = frame.result || {};
        for (const field of info.fields || []) {
          let topOrigin = ""; try { topOrigin = new URL(url).origin; } catch { }
          if (!validateVaultOrigin(info.origin) || info.origin !== topOrigin || !field.name || !Number.isInteger(field.element_index)) continue;
          const ref = addRef({ ...field, selector: "*", index: field.element_index, frameId, frameOrigin: info.origin, passwordOnly: true, secret: true });
          passwordFields.push({ name: field.name, type: "password", ref, frame_origin: info.origin, secret: true, filled: !!field.filled,
            ...(field.filled ? { value: "••• (заполнено)" } : {}) });
          if (passwordFields.length >= 30) break;
        }
        if (passwordFields.length >= 30) break;
      }
      // #AW-66: the password control in «controls» names its password ref, so the AI never takes an ordinary target ref for it
      for (const c of controls) if (c?.secret && (c.type === "password" || c.role === "input")) { const pf = passwordFields.find((p) => p.name === c.name) || (passwordFields.length === 1 ? passwordFields[0] : null); if (pf) c.password_ref = pf.ref; }
      const attachments = [];
      for (const item of scan.attachments || []) {
        const safe = item.url ? this.scoped(item.url) : null;
        if (!safe || !Number.isInteger(item.element_index)) continue;
        const name = item.name || `Вложение ${attachments.length + 1} (картинка)`;
        const ref = addRef({ element_index: item.element_index, tag: item.tag || (item.is_image ? "img" : "a"), type: "", role: item.tag === "a" ? "link" : "img",
          name, kind: "navigation_open", danger: false, attachment_ref: true, selector: "*" }, { url: safe, rawUrl: item.url, attachmentRef: true });
        const kept = s.refs.get(ref); if (kept) s.refs.set(ref, { ...kept, attachmentRef: true, url: safe, rawUrl: item.url });
        attachments.push({ ref, name, url: redactMcpUrl(safe), kind: item.kind || "other" });
      }
      const attachmentGroups = (scan.blocks || []).map(({ name, declared_count, candidate_count, found_count, loading }) =>
        ({ name, declared: declared_count, candidates: candidate_count, found: found_count, state: loading ? "loading" : "ready" }));
      const thread = await this.run(t.id, THREAD_MESSAGES).catch(() => null);
      const declared = (scan.blocks || []).reduce((sum, block) => sum + (Number(block.declared_count) || 0), 0);
      return { url, title: t.title || "", tab_id: s.current, headings: raw?.headings || [], links, controls, targets,
        ...(attachments.length || scan.blocks?.length ? { attachments, attachments_state: scan.loading ? "loading" : "ready", attachments_declared: declared || null, attachment_groups: attachmentGroups } : {}),
        ...(post_cards.length ? { post_cards } : {}), ...(passwordFields.length ? { password_fields: passwordFields } : {}), ...(thread?.messages?.length ? thread : {}), ...(fields.length ? { fields } : {}) };
    }
    if (action === "screenshot") {
      // only the session's own tab: made the visible one of the session's own window, never another tab of the owner
      if (!t.active && s.attached) throw error("the handed-over tab is not the visible one in the owner's window: a screenshot would show another of his tabs — ask him to switch to it", "busy");
      if (!t.active) { await x.tabs.update(t.id, { active: true }); await sleep(300); }
      const w = await Promise.resolve(x.windows?.get?.(t.windowId)).catch(() => null);
      if (w?.state === "minimized") throw error("the session's window is minimized: a screenshot is not possible until the owner restores it", "busy");
      let shot;
      try { shot = await x.tabs.captureVisibleTab(t.windowId, { format: "png" }); }
      catch (e) {
        const reason = `${e?.message || e}`;
        // AW-79: only a PDF is routed to attachment_read; on an ordinary page Chrome allows an extension screenshot only with
        // activeTab (the owner clicked the extension on this tab — the hand-over does it) or access to all sites, which we never ask
        if (pdfLikeUrl(url) || /chrome-extension:\/\/.*pdf/i.test(reason))
          throw error(`Chrome refused a screenshot of this PDF viewer because its internal viewer origin is not covered by the site's permission. Use attachment_read {url:"${url}"} to read the document; no broader site permission is needed.`, "attachment_read_available");
        if (/(?:<all_urls>|activeTab)/i.test(reason))
          throw error("Chrome lets the extension take a screenshot only of a tab the owner handed over through the extension (until it leaves that site); this page is not one. Use read or snapshot to see the page, or ask the owner to hand the tab over.", "screenshot_not_permitted");
        throw error(`screenshot capture failed: ${reason}`, "screenshot_failed");
      }
      const still = await this.page();
      if (!still.active || still.id !== t.id) throw error("the session tab was not the visible one while capturing", "busy");
      const b64 = `${shot}`.split(",")[1] || "";
      if (b64.length * 0.75 > 750000) throw error("screenshot_too_large");
      return { url, tab_id: s.current, image_base64: b64 };
    }
    throw error("unsupported_action", "unsupported_action");
  }
}

/** Device-wide coordinator. Each MCP session owns a separate McpSession instance and operation queue. */
export class McpSessions {
  constructor(deps) {
    this.deps = deps; this.x = deps.ext; this._callCore = deps.call; this.log = deps.log || (() => {}); this.changed = deps.changed || (() => {});
    this.sessions = new Map(); this.handovers = []; this.cap = MCP_SESSION_CAP; this.loaded = null; this.persisting = Promise.resolve(); this.lostIds = [];
    this._onPermission = null; this.utility = new McpSession(deps, this);
    this.deps.deadlines = this.utility.deadlines;
  }
  get callCore() { return this._callCore; }
  set callCore(fn) { this._callCore = fn; this.deps.call = fn; this.utility.callCore = fn; for (const m of this.sessions.values()) m.callCore = fn; }
  get s() { return this.primary()?.s || null; }
  get defaults() { return this.utility.defaults; }
  set defaults(v) { this.utility.defaults = v; }
  get onPermission() { return this._onPermission; }
  set onPermission(fn) { this._onPermission = fn; this.utility.onPermission = fn; for (const m of this.sessions.values()) m.onPermission = fn; }
  get scriptMs() { return this.utility.scriptMs; }
  set scriptMs(value) { this.deps.scriptMs = value; this.utility.scriptMs = value; for (const m of this.sessions.values()) m.scriptMs = value; }
  get deadlines() { return this.utility.deadlines; }
  set deadlines(value) { this.deps.deadlines = { ...DEADLINES, ...(value || {}) }; this.utility.deadlines = this.deps.deadlines; for (const m of this.sessions.values()) m.deadlines = { ...this.deps.deadlines }; }
  get xSessions() { return [...this.sessions.values()]; }
  primary() { return [...this.sessions.values()].find((m) => m.s) || null; }
  statuses() { return [...this.sessions.values()].map((m) => m.status()).filter(Boolean); }
  status() { return this.statuses()[0] || null; }
  /** Browser tab ids controlled by live page sessions (housekeeping has no page to badge). */
  badgeTabs() {
    const tabs = new Map();
    for (const m of this.sessions.values()) {
      const s = m.s; if (!s || s.purpose === "housekeeping") continue;
      for (const tabId of s.tabs.values()) if (Number.isInteger(tabId) && tabId >= 0) {
        const previous = tabs.get(tabId);
        tabs.set(tabId, { session_id: s.id, paused: !!s.paused || !!previous?.paused });
      }
    }
    return tabs;
  }
  pending() { return this.utility.pending(); }
  activeCount(except = null) { return [...this.sessions.values()].filter((m) => m !== except && (m.s || m.opening)).length; }
  async sessionCap() { await this.load(); return this.cap; }
  async setSessionCap(value) {
    await this.load(); const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 8) throw error("Лимит MCP-сеансов должен быть от 1 до 8.", "invalid_session_cap");
    this.cap = n; await this.persist(); this.changed();
    const remote = await this.utility.callCore("mcp_handover", { action: "sessions_cap", sessions_cap: n }, { timeoutMs: 15000 }).catch(() => null);
    return { cap: n, server_updated: remote?.ok === true && remote.sessions_cap === n, ...(remote?.error ? { message: remote.message || remote.error } : {}) };
  }
  create(id) {
    const m = new McpSession(this.deps, this); m.sessionId = id; m.onPermission = this._onPermission; this.sessions.set(id, m); return m;
  }
  async load() {
    this.loaded ||= (async () => {
      const saved = await this.x.storage.local.get([MCP_SESSIONS_KEY, KEY, HKEY, DKEY, MCP_SESSION_CAP_KEY]).catch(() => ({}));
      this.handovers = (Array.isArray(saved[HKEY]) ? saved[HKEY] : []).filter((x) => x?.id && x.expires > Date.now());
      this.utility.defaults = saved[DKEY] || null;
      this.cap = Number.isInteger(saved[MCP_SESSION_CAP_KEY]) ? clamp(saved[MCP_SESSION_CAP_KEY], 1, 8) : MCP_SESSION_CAP;
      const records = Array.isArray(saved[MCP_SESSIONS_KEY]) ? saved[MCP_SESSIONS_KEY] : (saved[KEY]?.id ? [saved[KEY]] : []);
      for (const record of records) {
        if (!record?.id || this.sessions.has(record.id)) continue;
        const m = this.create(record.id); await m.restore(record);
        if (m.s) m.opening = false; else { this.sessions.delete(record.id); m.dispose(); this.lostIds.push(record.id); }
      }
      await this.x.storage.local.remove(KEY).catch(() => {});
      await this.persist();
    })();
    return this.loaded;
  }
  serialize(m) {
    const s = m.s; if (!s) return null;
    return { id: s.id, policy: s.policy, purpose: s.purpose || "browser", hosts: s.hosts, windowId: s.windowId, tabs: [...s.tabs], current: s.current, next: s.next, version: s.version,
      refs: [...s.refs], leaseUntil: s.leaseUntil, startedAt: s.startedAt, attached: !!s.attached, origin: s.origin || null, title: s.title || "", wrote: !!s.wrote,
      endsAt: s.endsAt || null, idleUntil: s.idleUntil || null, capAt: s.capAt || null, duration: s.duration || null, passwordTouched: !!s.passwordTouched, paused: !!s.paused, linkedinFilters: s.linkedinFilters || null };
  }
  persist() {
    this.persisting = this.persisting.catch(() => {}).then(async () => {
      const sessions = [...this.sessions.values()].map((m) => this.serialize(m)).filter(Boolean);
      const state = { [MCP_SESSIONS_KEY]: sessions, [HKEY]: this.handovers, [MCP_SESSION_CAP_KEY]: this.cap };
      if (this.utility.defaults) state[DKEY] = this.utility.defaults;
      await this.x.storage.local.set(state);
      await this.x.storage.local.remove(KEY).catch(() => {});
    }).catch(() => {});
    return this.persisting;
  }
  async dropSession(id) {
    const current = this.sessions.get(id);
    if (current && !current.s && !current.opening) { this.sessions.delete(id); current.dispose(); }
    await this.persist(); this.changed();
  }
  handle(op) {
    const run = async () => {
      await this.load();
      const id = `${op?.session_id || ""}`;
      let m = this.sessions.get(id);
      if (!m) m = this.create(id || `op-${op?.id || Date.now()}`);
      if (op.action === "open" && !m.s) m.opening = true;
      return m.handle(op).finally(() => {
        if (op.action === "open") m.opening = false;
        if (!m.s && !m.opening) this.dropSession(m.sessionId).catch(() => {});
      });
    };
    return run().catch((e) => this.log(`mcp dispatch: ${e?.message || e}`));
  }
  async sync() {
    await this.load();
    const ids = this.statuses().map((s) => s.session_id);
    if (!ids.length && !this.lostIds.length) return;
    await this.callCore("mcp_event", { session_id: "", session_ids: ids, event: "sync" }, { timeoutMs: 30000 }).catch((e) => this.log(`mcp sync not delivered: ${e?.message || e}`));
    this.lostIds = [];
  }
  async expire() { await this.load(); await Promise.all([...this.sessions.values()].map((m) => m.expire().catch(() => {}))); }
  async warnNow() { await this.load(); await Promise.all([...this.sessions.values()].map((m) => m.warnNow().catch(() => {}))); }
  markText(sessionId = "") { return (this.sessions.get(sessionId) || this.primary() || this.utility).markText(); }
  async pauseSession(sessionId, on = null) {
    await this.load();
    const m = sessionId ? this.sessions.get(`${sessionId}`) : (this.sessions.size === 1 ? this.primary() : null);
    if (!m) throw error(this.sessions.size > 1 ? "Укажите сеанс, который нужно поставить на паузу." : "сеанса ИИ сейчас нет", "invalid");
    return m.pause(on);
  }
  async stopSession(sessionId, why = "stopped in the browser", reason = "") {
    await this.load(); const m = this.sessions.get(`${sessionId || ""}`); if (m) await m.stop(why, reason);
  }
  async stop(why = "stopped in the browser", reason = "") {
    await this.load(); await Promise.all([...this.sessions.values()].map((m) => m.stop(why, reason)));
  }
  async close(sessionId = null, options = {}) {
    await this.load();
    if (sessionId) return this.sessions.get(`${sessionId}`)?.close(sessionId, options) || { released: true };
    const results = await Promise.all([...this.sessions.values()].map((m) => m.close(null, options)));
    return { released: true, sessions: results.length };
  }
  async extend(minutes = null, sessionId = null) {
    await this.load();
    const m = sessionId ? this.sessions.get(`${sessionId}`) : (this.sessions.size === 1 ? this.primary() : null);
    if (!m) throw error(this.sessions.size > 1 ? "Укажите сеанс, который нужно продлить." : "сеанса ИИ сейчас нет", "invalid");
    return m.extend(minutes);
  }
  offer(...args) { return this.utility.offer(...args); }
  settings(...args) { return this.utility.settings(...args); }
  cachedSettings() { return this.utility.cachedSettings(); }
  revoke(...args) { return this.utility.revoke(...args); }
  own(tabId) { return this.utility.own(tabId) || [...this.sessions.values()].some((m) => m.own(tabId)); }
}
