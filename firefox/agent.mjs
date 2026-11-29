// The extension's agent (ADR 098, stage 5; protocol: docs/ext-protocol.md): the device token, pairing with the core, the
// WebSocket to the assigned node, one job at a time run by the shared interpreter (runtime/shared/program) with the
// WebExtension page driver, the core's API proxied over «call» frames, the 30 s alive watchdog and the run's max_minutes,
// and one report at the end — the same report the node's AutomationManager sends (runtime/webhub/src/automation.mjs).
//
// What leaves the browser: the device token (to the core and the node), the results of the program's steps (what it
// extracted, what it saved, the log) — never cookies, passwords or the pages themselves. Everything the agent needs from
// the outside is injected (ext, fetch, WebSocket, timings), so the tests run it in node with fakes.

import { Interpreter } from "./program/interpreter.mjs";
import { preview, blockPreview, toBase64, hostAllowed, makeRedactor, clipJson, getPath, template } from "./program/values.mjs";
import { authorScenario } from "./program/author.mjs";
import { FatalError } from "./program/errors.mjs";
import { bound, placeName, walkPlaces } from "./program/places.mjs";
import { verifyReadOnlyProgram } from "./program/verify-read-only.mjs";
import { Outbox, StorageStore } from "./program/outbox.mjs";
import { WebExtDriver, Human, PW_ONLY } from "./driver-webext.mjs";
import { McpSessions } from "./mcp.mjs";
import { createRegistrationSteps } from "./registration-steps.mjs";
import { UnpackedSelfUpdater } from "./self-update.mjs";
import { CORE_URL, DEV, DEV_DEBUG } from "./config.mjs";
import { createPublicationAuditReader, readPublicationProfile } from "./program/publication-audit.mjs";
import { showAiWindowOnTop } from "./window-preferences.mjs";
import { openPanelForTab } from "./panel.mjs";

const BACKOFF = [2000, 4000, 8000, 16000, 32000, 60000];
const MAX_BACKOFF_MS = 60000, SOCKET_STALE_MS = 50000;
const ENTRY_TIMEOUT_MS = 3500, CORE_RECHECK_MS = 10 * 60 * 1000;
const TASK_TAB_ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const XPATH = /^(xpath=|\/\/)/;
// These steps wait on the core/model while the page is intentionally idle. Don't turn a hidden-tab pause into a page failure.
const PAGE_PROBE_PAUSE_OPS = new Set(["persona_reply", "decide", "ai", "ai_fill_form", "classify", "email", "email_send", "youtube", "youtube_upload", "file"]);
// steps a browser cannot run honestly (DRIVER.md «нет»): the server never sends them; refused here as well
const NO_STEPS = new Set(["tg_join", "tg_fetch", "tg_search", "tg_send", "tg_discover", "add_target", "audience_fetch"]);
function programUses(program, op) {
  const blocks = ["steps", "then", "else", "catch"];
  const walk = (steps) => Array.isArray(steps) && steps.some((step) => step && typeof step === "object"
    && (step.op === op || blocks.some((key) => walk(step[key]))));
  return walk(program?.steps) || Object.values(program?.procedures || {}).some(walk);
}
export function staleExtensionTaskTabIds(records, now = Date.now()) {
  return Array.isArray(records) ? records.filter((item) => item && typeof item === "object" && item.provenance === "extension"
    && Number.isInteger(item.id) && Number.isFinite(Date.parse(item.opened_at || "")) && now - Date.parse(item.opened_at) >= TASK_TAB_ORPHAN_AGE_MS).map((item) => item.id) : [];
}
export function recoveredTaskTabRecord(id, adoptedTabId, now = Date.now()) {
  return { id, provenance: id === adoptedTabId ? "adopted" : "extension", opened_at: new Date(now).toISOString() };
}
// the node closes the connection on a frame over 2 MB
const MAX_FRAME = 1900000;   // bytes of the UTF-8 frame: the node's limit is 2 MiB of bytes, not characters
const frameBytes = (o) => new TextEncoder().encode(JSON.stringify(o)).length;
const TRANSPORT_EVENT_TYPES = new Set(["open", "hello_sent", "welcome", "close", "error", "retry_scheduled", "watchdog", "entry_lookup", "entry_chosen"]);
function transportText(value, max = 200) {
  return `${value ?? ""}`.replace(/\b(?:wkd|aiwi)_[A-Za-z0-9_-]{8,}\b/gi, "[redacted]")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>"']+/gi, "[URL]").replace(/\?[^\s<>"']*/g, "?[redacted]").slice(0, max);
}
function storedTransportEvent(raw) {
  if (!raw || !TRANSPORT_EVENT_TYPES.has(raw.event)) return null;
  const out = { event: raw.event, at: transportText(raw.at, 40) };
  if (Number.isInteger(raw.code)) out.code = raw.code;
  if (raw.reason != null) out.reason = transportText(raw.reason, 180);
  if (raw.message != null) out.message = transportText(raw.message, 180);
  if (typeof raw.was_clean === "boolean") out.was_clean = raw.was_clean;
  for (const key of ["delay_ms", "age_ms", "status", "count"]) if (Number.isFinite(Number(raw[key]))) out[key] = Math.max(0, Math.min(86400000, Math.trunc(Number(raw[key]))));
  if (typeof raw.action === "string") out.action = transportText(raw.action, 60);
  if (["node", "core"].includes(raw.kind)) out.kind = raw.kind;
  if (raw.name != null) out.name = transportText(raw.name, 80);
  if (Array.isArray(raw.kinds)) out.kinds = raw.kinds.filter((k) => ["node", "core"].includes(k)).slice(0, 4);
  return out;
}
function badgeErrorText(value, max = 120) {
  return `${value ?? ""}`.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\b(access[_ -]?token)(\s*[:=]\s*)(Bearer\s+)?[^\s,;]+/gi, (_, label, separator, bearer) => `${label}${separator}${bearer ? "Bearer " : ""}[скрыто]`)
    .replace(/\b(password|passwd|(?<!access )token|secret|api[_-]?key)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[скрыто]")
    .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, "Bearer [скрыто]")
    .replace(/\b(wkd|aiwi)_[A-Za-z0-9_-]{4,}\b/gi, "[скрыто]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gi, "[скрыто]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gi, "[скрыто]")
    .replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, "[скрыто]")
    .replace(/\b(cookie|set-cookie)(\s*[:=]\s*)[^,]+/gi, "$1$2[скрыто]")
    .replace(/\b(authorization)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[скрыто]")
    .replace(/\b(password|passwd|пароль)\b(?:\s*[:=]|\s+)[^\s,;]+/giu, "[секрет скрыт]")
    .replace(/\b(?:one[- ]time\s+)?(?:verification\s+)?code\s*(?:[:=]|is)?\s*\d{3,8}\b/giu, "код скрыт")
    .replace(/\b(?:\d[ -]*?){13,19}\b/gu, "номер скрыт")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>\"']+/gi, "[ссылка]")
    .slice(0, max);
}
const EXPECTED_BROWSER_ERRORS = new Set(["stale_ref", "busy", "person_using_browser", "out_of_scope"]);
function browserErrorCode(value) {
  const match = `${value ?? ""}`.match(/^\s*([a-z][a-z0-9_]{1,63})\s*:/i);
  return match ? match[1].toLowerCase() : "operation_failed";
}
function browserErrorLabel(code) {
  return ({
    stale_ref: "Страница обновилась. Снимите новый снимок и выберите элемент заново.",
    busy: "Сейчас человек работает в этом окне. Повторите, когда вкладка освободится.",
    person_using_browser: "Сейчас человек работает в этом окне. Повторите, когда вкладка освободится.",
    out_of_scope: "Сайт не входит в разрешённый список этого сеанса.",
    navigation_timeout: "Страница не успела загрузиться. Проверьте соединение и повторите.",
    page_unresponsive: "Вкладка не ответила. Откройте её и повторите проверку.",
    timeout: "Операция превысила время ожидания. Проверьте результат перед повтором.",
    operation_failed: "Операция завершилась с ошибкой. Откройте AI Worker и проверьте результат.",
  })[code] || "Операция завершилась с ошибкой. Откройте AI Worker и проверьте результат.";
}
function safeErrorHost(value) {
  let host = "";
  try { host = new URL(`${value || ""}`).hostname; } catch { host = `${value || ""}`.replace(/:\d+$/, ""); }
  host = host.toLowerCase().replace(/\.$/, "");
  return host.length <= 253 && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ? host : "";
}
function extensionEventId() { return `ext-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`; }
export const sensitiveHumanText = (value) => /(?:password|passcode|парол|(?:код|code)\s*(?:из\s*)?(?:sms|смс|email|почты|подтверж)|(?:код|code)\s*(?:(?:is|:|#|-)\s*)?\d{3,8}|\b(?:my|the|your|verification|security)\s+(?:verification\s+|security\s+)?code\s+(?:is\s+|:|#|-)?\d{3,8}\b|one[- ]time|otp|cvv|cvc|номер\s*карт)/iu.test(value)
  || /^\s*\d{3,8}\s*$/u.test(value) || /\b(?:\d[ -]*?){13,19}\b/u.test(value);
const safeHumanReply = (value) => String(value || "").replace(/\b(?:password|passcode|пароль)\b[\s:=]+[^\s,;]+/giu, "секрет скрыт")
  .replace(/\b(?:код|code)\b[^0-9]{0,12}\d{3,8}\b/giu, "код скрыт")
  .replace(/\b(?:\d[ -]*?){13,19}\b/gu, "номер скрыт").slice(0, 2000);

export function emptyDataObservation(step, value, path = "") {
  if (!step || step.optional || !["extract", "extract_list"].includes(step.op)) return null;
  const fields = Object.keys(step.fields || {});
  const blank = (value) => value === null || value === undefined || (typeof value === "object" ? !Object.keys(value).length : !`${value}`.trim());
  let reason = "";
  if (step.op === "extract_list") {
    if (!Array.isArray(value)) reason = "список не получен";
    else if (!value.length) reason = "не найдено элементов";
    else {
      const key = step.key || "url";
      const emptyRows = value.filter((row) => fields.every((name) => blank(row?.[name])) || blank(row?.[key])).length;
      if (fields.length && emptyRows > value.length / 2) reason = `пусты поля ${fields.join(", ")} или ключ ${key}`;
    }
  } else if (fields.length && fields.every((name) => blank(value?.[name]))) reason = `пусты поля ${fields.join(", ")}`;
  if (!reason) return null;
  const rawPath = `${step._p || path || "?"}`;
  return { step: rawPath.replace(/^step:(\d+)$/, "$1"), op: step.op,
    into: step.into || (step.op === "extract_list" ? "items" : "detail"), reason };
}

/** The toolbar's global state. A pause on any session is visible, with counts in the title when sessions differ. */
export function badgeDescriptor(st) {
  const mcp = (Array.isArray(st.mcp_sessions) ? st.mcp_sessions : st.mcp ? [st.mcp] : []).filter((s) => s?.purpose !== "housekeeping");
  const paused = mcp.filter((s) => s?.paused).length;
  const active = mcp.length - paused;
  const running = st.running;
  const scheduled = !!running?.scheduled;
  let text = st.paired && st.conn === "connected" ? "✓" : "", color = st.paired && st.conn === "connected" ? "#15803d" : "#64748b", title = "AI Worker — подключено и простаивает";

  if (st.permission) {
    text = "!"; color = "#b91c1c";
    title = `AI Worker — нужен доступ к сайтам: ${(st.permission.domains || []).join(", ")}`;
  } else if (!st.paired) {
    text = "OFF"; color = "#64748b";
    title = "AI Worker — браузер не подключён: откройте расширение и подключите";
  } else if (st.conn !== "connected") {
    text = "OFF"; color = "#ea580c";
    const reason = st.error || st.transport_snapshot?.last_error || (st.conn === "connecting" ? "подключение устанавливается" : "нет ответа сервера");
    title = `AI Worker — нет связи с сервером: ${badgeErrorText(reason) || "нет ответа сервера"}`;
  } else if (st.awaiting_person) {
    text = "!"; color = "#d97706";
    title = "AI Worker — нужно ваше действие в задании";
  } else if (st.owner_handoff) {
    text = "!"; color = "#d97706";
    title = `Завершите регистрацию на ${st.owner_handoff.site || "сайте"}`;
  } else if (st.badge_error && !EXPECTED_BROWSER_ERRORS.has(browserErrorCode(st.badge_error))) {
    text = "ERR"; color = "#dc2626";
    title = `AI Worker — ошибка: ${browserErrorLabel(browserErrorCode(st.badge_error))}`;
  } else if (paused) {
    text = scheduled ? "II▶" : "II"; color = "#d97706";
    title = `AI Worker — на паузе сеансов ИИ: ${paused}; активных: ${active}${scheduled ? `; выполняется по расписанию${running.account_name ? ` аккаунта «${running.account_name}»` : ""}: ${running.name}` : ""}`;
  } else if (active && scheduled) {
    text = `${active > 1 ? `${Math.min(active, 9)}` : ""}AI▶`; color = "#6d28d9";
    title = `AI Worker — ${active} сеанс(а) ИИ; выполняется ${running.account_name ? `задание аккаунта «${running.account_name}» по расписанию: ` : `задание по расписанию: `}${running.name}`;
  } else if (active) {
    text = active > 1 ? `${active}` : "AI"; color = "#6d28d9";
    title = `${active} сеанс(а) MCP в браузере — подробнее и «Остановить» в окне расширения`;
  } else if (running) {
    text = "▶"; color = "#0f766e";
    title = scheduled
      ? `AI Worker — выполняется ${running.account_name ? `задание аккаунта «${running.account_name}» по расписанию: ` : `задание по расписанию: `}${running.name}`
      : `AI Worker — ${running.account_name ? `задание аккаунта «${running.account_name}»: ` : "выполняется задание: "}${running.name}`;
  }
  return { text, color, title };
}

function actionCall(action, method, details) {
  try { return Promise.resolve(action?.[method]?.(details)).catch(() => {}); }
  catch { return Promise.resolve(); }
}

export function detectBrowser(ext, nav = globalThis.navigator) {
  if (ext?.runtime?.getBrowserInfo || /Firefox\//.test(nav?.userAgent || "")) return "firefox";
  if (/Edg\//.test(nav?.userAgent || "")) return "edge";
  if (/Chrome\//.test(nav?.userAgent || "")) return "chrome";
  return "other";
}

/** The origins a job needs (per domain, so the popup can name what is missing): https always, http when the program starts on http. */
export function originsFor(domain, program) {
  const d = `${domain}`.toLowerCase().replace(/^\*\./, "").replace(/^www\./, "");
  const o = [`https://${d}/*`, `https://*.${d}/*`];
  if (/^http:/i.test(program?.start_url || "")) o.push(`http://${d}/*`, `http://*.${d}/*`);
  return o;
}

/** The extension needs permission only for domains reached by browser-bound steps of a mixed run. */
export function clientDomainsFor(job) {
  const domains = Array.isArray(job?.domains) ? job.domains : [];
  if (!job?.mixed) return domains;
  if (Array.isArray(job.client_domains)) return job.client_domains;
  const program = job.program || {}, found = new Set();
  let unresolved = false;
  const addUrl = (value) => {
    if (typeof value !== "string" || !value.trim()) return;
    const raw = value.trim(), hostPart = raw.match(/^https?:\/\/([^/?#]+)/i)?.[1];
    if (hostPart?.includes("{{") || (!hostPart && raw.includes("{{"))) { unresolved = true; return; }
    let url;
    try { url = new URL(raw, program.start_url || undefined); } catch { unresolved = true; return; }
    if (!["https:", "http:"].includes(url.protocol)) { unresolved = true; return; }
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const match = domains.find((d) => {
      const allowed = `${d}`.toLowerCase().replace(/^\*\./, "").replace(/^www\./, "");
      return host === allowed || host.endsWith("." + allowed);
    });
    if (match) found.add(match); else unresolved = true;
  };
  walkPlaces(program, job.run_on === "client_browser" ? "client_browser" : "server", (step, place) => {
    if (place === "client_browser") for (const key of ["url", "href", "target_url"]) addUrl(step[key]);
    return false;
  });
  if (!found.size && !unresolved && job.place === "client_browser" && !job.resume) addUrl(program.start_url);
  return unresolved || !found.size ? domains : domains.filter((d) => found.has(d));
}

/** Exact client-browser origins when step URLs are known; declared-site wildcards are a safe fallback for dynamic hosts. */
export function clientPermissionOriginsFor(job) {
  const domains = job?.mixed && Array.isArray(job.client_domains) ? job.client_domains
    : Array.isArray(job?.domains) ? job.domains : [];
  if (!domains.length) return [];

  const program = job.program || {};
  const vars = {
    ...(job.state || {}), params: job.params || {}, targets: [...(job.targets || [])], events: [...(job.events || [])],
    account: job.account_variables || {}, task: job.task_variables || {},
    company: job.profile_variables?.company || {}, owner: job.profile_variables?.owner || {},
  };
  const origins = new Set();
  let fallback = false, clientSteps = 0;
  const allowedHost = (host) => {
    const normalized = `${host}`.toLowerCase().replace(/^www\./, "");
    return domains.some((domain) => {
      const allowed = `${domain}`.toLowerCase().replace(/^\*\./, "").replace(/^www\./, "");
      return normalized === allowed || normalized.endsWith(`.${allowed}`);
    });
  };
  const addUrl = (value) => {
    if (typeof value !== "string" || !value.trim()) return;
    const raw = value.trim();
    const authority = raw.match(/^(?:https?:)?\/\/([^/?#]+)/i)?.[1] || "";
    if (/^\s*\{\{/u.test(raw)) { fallback = true; return; }
    if (authority.includes("{{")) {
      const unresolvedHostTemplate = [...authority.matchAll(/\{\{\s*([a-zA-Z_][\w.]*)\s*(?:\|\s*(?:url|count|json|lower|upper|trim)\s*)?\}\}/g)]
        .some((match) => { const value = getPath(vars, match[1]); return value == null || value === ""; });
      if (unresolvedHostTemplate) { fallback = true; return; }
    }
    let url;
    try { url = new URL(raw.includes("{{") ? template(raw, vars) : raw, program.start_url || undefined); }
    catch { fallback = true; return; }
    if (!["http:", "https:"].includes(url.protocol)) { fallback = true; return; }
    if (!allowedHost(url.hostname)) throw new Error(`client-browser URL host is outside the declared domains: ${url.hostname}`);
    origins.add(`${url.origin}/*`);
  };

  const defaultPlace = job.run_on === "client_browser" ? "client_browser" : "server";
  walkPlaces(program, defaultPlace, (step, place) => {
    if (place !== "client_browser") return false;
    clientSteps++;
    for (const key of ["url", "href", "target_url"]) addUrl(step[key]);
    return false;
  });
  if (!job.mixed || job.run_on === "client_browser" || job.place === "client_browser") addUrl(program.start_url || job.audience_start_url);
  if (!origins.size && Array.isArray(job.targets)) for (const target of job.targets) {
    if (typeof target === "string" && /^https?:\/\//i.test(target)) addUrl(target);
  }
  if (fallback || (!origins.size && (clientSteps || !job.mixed))) {
    for (const domain of domains) for (const origin of originsFor(domain, program)) origins.add(origin);
  }
  return [...origins].sort();
}

/**
 * A program the extension cannot run (DRIVER.md «Проверка совместимости»): the first reason, or null. With job.mixed
 * (ADR 136) only the steps this browser runs are checked: the ones whose place is the client's browser.
 */
export function incompatible(program, job = null) {
  let why = null;
  const mixed = !!job?.mixed, def = job?.run_on === "client_browser" ? "client_browser" : "server";
  const procs = program?.procedures || {}, called = new Set();
  const sel = (op, s) => { if (!why && typeof s === "string" && !XPATH.test(s) && PW_ONLY.test(s)) why = `шаг ${op}: селектор «${s.slice(0, 100)}» только для браузера сервера (Playwright) — в браузере клиента нужен CSS или XPath`; };
  const walk = (steps, inh = def, calls = []) => {
    for (const s of Array.isArray(steps) ? steps : []) {
      if (why || !s || typeof s !== "object") continue;
      const at = placeName(s.where) || inh;
      if (s.op === "call" && Array.isArray(procs[s.name]) && !calls.includes(s.name)) {
        called.add(s.name); walk(procs[s.name], at, [...calls, s.name]);
      }
      if (mixed && (at !== "client_browser" || !bound(s))) { for (const b of ["steps", "then", "else", "catch"]) walk(s[b], at, calls); continue; }
      if (NO_STEPS.has(s.op)) { why = `шаг ${s.op} не выполняется в браузере клиента`; return; }
      if (s.op === "goto" && (s.via === "http" || s.via === "proxy")) { why = `шаг goto через ${s.via === "http" ? "простой запрос" : "прокси"} выполняет только сервер`; return; }
      sel(s.op, s.selector); sel(s.op, s.item); sel(s.op, s.cond?.selector);
      for (const x of s.selectors || []) sel(s.op, x);
      for (const f of Object.values(s.fields || {})) sel(s.op, f?.selector);
      walk(s.steps, at, calls); walk(s.then, at, calls); walk(s.else, at, calls); walk(s.catch, at, calls);
    }
  };
  walk(program?.steps);
  if (job?.type === "send" && Array.isArray(procs.respond)) walk([{ op: "call", name: "respond" }]);
  for (const [name, p] of Object.entries(procs)) if (!called.has(name)) walk(p, def, [name]);
  if (!why && program?.auth_check?.selector && (!mixed || def === "client_browser")) sel("check_auth", program.auth_check.selector);
  return why;
}

export class Agent {
  /**
   * deps: {ext, fetch, WebSocket, core, dev, aliveMs, backoff, entryTimeoutMs, coreRecheckMs, setTimeout, clearTimeout, now, random, callTimeoutMs, fastPacing, minuteMs (tests), log}
   * ext is the WebExtension API (browser ?? chrome) of the service worker.
   */
  constructor(deps = {}) {
    this.x = deps.ext; this.fetch = deps.fetch || globalThis.fetch?.bind(globalThis); this.WS = deps.WebSocket || globalThis.WebSocket;
    this.core = (deps.core || CORE_URL).replace(/\/+$/, ""); this.dev = deps.dev ?? DEV;
    this.aliveMs = Math.min(60000, Math.max(1, Number(deps.aliveMs) || 30000)); this.pageHealthMs = Math.max(1, Number(deps.pageHealthMs) || 30000);
    this.backoff = deps.backoff || BACKOFF; this.callTimeoutMs = deps.callTimeoutMs || 150000;
    this.fastPacing = !!deps.fastPacing; this.minuteMs = deps.minuteMs || 60000; this.logFn = deps.log || (() => {});
    // browser timers throw «Illegal invocation» when called as a method of another object: always call them unbound
    this.setTimer = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)); this.clearTimer = deps.clearTimeout || ((id) => clearTimeout(id)); this.now = deps.now || (() => Date.now()); this.random = deps.random || (() => Math.random());
    this.entryTimeoutMs = deps.entryTimeoutMs ?? ENTRY_TIMEOUT_MS; this.coreRecheckMs = deps.coreRecheckMs ?? CORE_RECHECK_MS;
    this.token = null; this.device = null; this.browserName = ""; this.entry = null; this.entries = []; this.lastGoodEntry = null; this.entryQueue = []; this.permission = null; this.lastError = "";
    this.badgeError = ""; this.badgeErrorWrite = Promise.resolve(); this.badgeTabIds = new Set(); this.badgePaintQueue = Promise.resolve();
    this.reportedBadgeErrors = new Map(); this.extensionErrorFlush = null; this.transportOffSince = null; this.transportOffTimer = null; this.transportOffReported = false;
    this.pendingTransportOutage = null; this.transportOutageSending = false; this.transportOutageAttemptGeneration = null;
    this.transportOutageRetryTimer = null; this.transportOutageRetryAttempt = 0;
    this.ws = null; this.conn = "offline"; this.welcomed = false; this.attempt = 0; this.retryTimer = null; this.retryDueAt = null;
    this.entryTimer = null; this.coreRecheckTimer = null; this.primaryEntryUrl = null; this.primaryFailures = 0; this.socketOpenedAt = 0; this.lastActivityAt = 0; this.redirecting = false;
    this.connecting = false; this.connectingAt = null; this.connectGeneration = 0;
    this.transportEvents = []; this.transportWrite = Promise.resolve(); this.lastClose = null; this.transportLastError = "";
    this.health = { browser_seen_at: null, service_worker_alive_at: null, transport_connected_at: null };
    this.calls = new Map(); this.nextId = 1; this.sentAt = []; this.runs = new Map(); this.activeRunId = null; this.taskTabsWrite = Promise.resolve(); this.ownerOperations = 0; this.loaded = null; this.listeners = new Set();
    this.browserMutex = deps.browserMutex || null; this.pendingRuns = 0; this.takenRuns = new Set(); this.abortGraceMs = Math.max(1, Number(deps.abortGraceMs) || 60000);
    // Pairing operations can outlive the credentials they started with. Fence those continuations from newer state.
    this.pairingGeneration = 0; this.pairingStateRevision = 0; this.pairingInProgress = null;
    this.version = this.x?.runtime?.getManifest?.().version || "0.0.0"; this.browser = detectBrowser(this.x);
    this.confirmations = deps.mcp?.confirmations || null;
    this.vault = deps.mcp?.vault || null;
    // ADR 110: the report and every «sent / not sent / unknown» wait in storage.local until the core confirms them — the
    // same outbox the node keeps on its disk; delivered over the node («call» frames), repeated after every reconnect
    this.outbox = deps.outbox || new Outbox({ store: new StorageStore(this.x?.storage?.local), log: (m) => this.log(`outbox: ${m}`),
      // the task goes with the body: the node relays a kept record also when it no longer holds the run for this browser
      post: (route, body) => this.call(route.split("/").pop(), { ...(route.endsWith("/report") ? fitReport(body) : body), task_id: Number(route.split("/")[2]) || 0 }, { timeoutMs: 60000 }) });
// ADR 137: manual MCP sessions of the owner's AI, each in its own window or handed-over tab; operations come as {t:"mcp"} frames
    this.debugTools = deps.debugTools === undefined ? DEV_DEBUG : !!deps.debugTools;
    this.mcp = new McpSessions({ ext: this.x, call: (m, b, o) => this.call(m, b, o), log: (m) => this.log(m), changed: () => this.paint(), dev: this.dev, debugTools: this.debugTools, ...(deps.mcp || {}),
      onOutcome: (failure, op, details) => failure ? this.setBadgeError(failure, { source: "mcp", session_id: op?.session_id, event_id: details?.event_id || `mcp-op-${op?.id ?? "unknown"}`, action: details?.action || op?.action, url: details?.url || op?.args?.url }) : this.clearBadgeError() });
    this.mcp.onPermission = (p) => { this.permission = { task_id: 0, task: "", mcp: true, ...p }; Promise.resolve(this.x.storage.local.set({ permission: this.permission })).catch(() => {}); this.paint(); };
    this.selfUpdater = deps.selfUpdater || new UnpackedSelfUpdater({ ext: this.x, fetch: this.fetch, now: this.now,
      isBusy: () => this.selfUpdateBusy(), reportUpdated: (details) => this.reportHealth("self_updated", details),
      log: (m) => this.log(m), changed: () => this.paint() });
    this.x.tabs?.onUpdated?.addListener?.((_id, change) => { if (change?.status === "complete") this.paint(); });
    this.x.tabs?.onRemoved?.addListener?.(() => this.paint());
    this.x.notifications?.onClicked?.addListener?.((id) => {
      const run = [...this.runs.values()].find((candidate) => candidate.ownerNotificationId === id || candidate.humanNotificationId === id);
      if (run) this.focusOwnerTaskTab(run).catch(() => {});
    });
  }

  log(m) { this.logFn(`[aiw] ${m}`); }

  pairingSnapshot() {
    return {
      token: this.token, device: this.device, browser_name: this.browserName,
      entry: this.entry, entries: this.entries, last_good_entry: this.lastGoodEntry,
      health: this.health, transport_events: this.transportEvents,
      transport_last_close: this.lastClose, transport_last_error: this.transportLastError,
      ...(this.permission ? { permission: this.permission } : {}),
    };
  }
  async restorePairingSnapshot() {
    if (!this.token) return false;
    let writtenGeneration;
    do {
      writtenGeneration = this.pairingGeneration;
      await this.x.storage.local.set(this.pairingSnapshot());
    } while (writtenGeneration !== this.pairingGeneration && this.token);
    return !!this.token;
  }

  // ── storage, state, badge ──
  async load() {
    this.loaded ||= (async () => {
      const pairingRevision = this.pairingStateRevision;
      const s = await this.x.storage.local.get(["token", "device", "browser_name", "entry", "entries", "last_good_entry", "permission", "task_tabs", "badge_tabs", "badge_error", "health", "transport_events", "transport_last_close", "transport_last_error", "extension_error_reports", "transport_off_since", "transport_off_reported", "pending_transport_outage"]);
      if (pairingRevision === this.pairingStateRevision) {
        this.token = s.token || null; this.device = s.device || null; this.browserName = String(s.browser_name || ""); this.entry = this.validEntry(s.entry); this.entries = (s.entries || []).map((e) => this.validEntry(e)).filter(Boolean);
        this.lastGoodEntry = this.validEntry(s.last_good_entry) || this.entry; if (!this.entries.length && this.entry) this.entries = [this.entry]; this.permission = s.permission || null;
        this.health = { ...this.health, ...(s.health || {}) };
        this.transportEvents = (Array.isArray(s.transport_events) ? s.transport_events : []).map(storedTransportEvent).filter(Boolean).slice(-40);
        this.lastClose = s.transport_last_close && typeof s.transport_last_close === "object" ? {
          code: Number.isInteger(s.transport_last_close.code) ? s.transport_last_close.code : null,
          reason: transportText(s.transport_last_close.reason, 180), was_clean: typeof s.transport_last_close.was_clean === "boolean" ? s.transport_last_close.was_clean : null,
          at: transportText(s.transport_last_close.at, 40),
        } : null;
        this.transportLastError = transportText(s.transport_last_error || "", 200);
        this.reportedBadgeErrors = new Map((Array.isArray(s.extension_error_reports) ? s.extension_error_reports : []).filter((row) => Array.isArray(row) && typeof row[0] === "string" && Number.isFinite(Number(row[1]))).slice(-40).map(([key, at]) => [key, Number(at)]));
        this.transportOffSince = Number.isFinite(Number(s.transport_off_since)) && Number(s.transport_off_since) > 0 ? Number(s.transport_off_since) : null;
        this.transportOffReported = s.transport_off_reported === true;
        this.pendingTransportOutage = s.pending_transport_outage && typeof s.pending_transport_outage === "object" ? s.pending_transport_outage : null;
        this.badgeError = badgeErrorText(s.badge_error || "");
        this.badgeTabIds = new Set((Array.isArray(s.badge_tabs) ? s.badge_tabs : []).filter((id) => Number.isInteger(id) && id >= 0));
      }
      // A service-worker wake can happen while a browser task is still using its tab. Keep recent extension tabs and
      // adopted owner tabs; only remove an extension tab whose persisted run record is clearly stale (24 hours).
      const staleTabs = staleExtensionTaskTabIds(s.task_tabs, this.now());
      for (const id of staleTabs) await Promise.resolve(this.x.tabs.remove(id)).catch(() => {});
      if (staleTabs.length) await this.x.storage.local.set({ task_tabs: s.task_tabs.filter((row) => !staleTabs.includes(row?.id)) });
      // a service worker stopped in the middle of a click left its intent: the element is «unknown», never clicked again
      this.outbox.recover().catch((e) => this.log(`outbox recover: ${e?.message || e}`));
      await this.mcp.load().catch(() => {});
    })();
    return this.loaded;
  }
  async start() { await this.load(); await this.selfUpdater.start().catch((e) => this.log(`self update: ${e?.message || e}`)); await this.paint(); if (this.token) { this.reportHealth("service_worker_alive").catch(() => {}); this.connect().catch(() => {}); } }
  /** The alarm's tick also repairs a socket whose close event or timer was lost while MV3 suspended the worker. */
  async tick() {
    await this.load(); this.mcp.expire().catch(() => {});
    await this.selfUpdater.tick().catch((e) => this.log(`self update: ${e?.message || e}`));
    if (!this.token) return;
    if (this.conn === "connected") this.flushExtensionErrors().catch((e) => this.log(`extension errors: ${e?.message || e}`));
    this.reportHealth("service_worker_alive").catch(() => {});
    const now = this.now(), ws = this.ws, readyState = ws?.readyState;
    const open = !!ws && readyState === (this.WS.OPEN ?? 1);
    const connectingSocket = !!ws && readyState === (this.WS.CONNECTING ?? 0);
    const age = now - (this.welcomed ? this.lastActivityAt : this.socketOpenedAt);
    const stale = !!ws && ((!open && !connectingSocket) || (!this.welcomed && age > this.entryTimeoutMs) || (this.welcomed && age > SOCKET_STALE_MS));
    if (stale) {
      this.lastError = "соединение не отвечает";
      this.recordTransport("watchdog", { action: "stale_socket", age_ms: age });
      this.failSocket(ws, this.lastError, { countFailure: true, refresh: true }); return;
    }
    if (this.connecting && this.connectingAt != null && now - this.connectingAt > 30000) {
      const ageMs = now - this.connectingAt;
      this.recordTransport("watchdog", { action: "reset_stuck_connecting", age_ms: ageMs });
      this.connectGeneration += 1; this.connecting = false; this.connectingAt = null;
    }
    if (!this.welcomed && this.retryTimer && this.retryDueAt != null && now > this.retryDueAt + 15000) {
      this.recordTransport("watchdog", { action: "retry_timer_overdue", age_ms: now - this.retryDueAt });
      this.clearTimer(this.retryTimer); this.retryTimer = null; this.retryDueAt = null;
      if (this.connecting) { this.connectGeneration += 1; this.connecting = false; this.connectingAt = null; }
      this.connect({ refresh: true }).catch(() => {}); return;
    }
    if (!this.ws && !this.retryTimer && !this.connecting) this.connect().catch(() => {});
  }

  status(tabId = null) {
    const activeRuns = [...this.runs.values()];
    const ownerHandoffs = activeRuns.filter((run) => run.ownerHandoff).map((run) => ({ ...run.ownerHandoff, run_id: Number(run.job.run_id) }));
    const scopedHandoff = tabId == null ? null : ownerHandoffs.find((handoff) => Number(handoff.tab_id) === Number(tabId));
    const selectedRun = scopedHandoff ? this.runs.get(Number(scopedHandoff.run_id)) : this.run;
    return { paired: !!this.token, device: this.device, browser_name: this.browserName, conn: this.conn, health: { ...this.health, transport: { connected: this.conn === "connected", entry: this.currentEntry?.name || this.currentEntry?.url || null, last_at: this.health.transport_connected_at } }, transport_snapshot: this.transportSnapshot(), running: this.run ? { name: this.run.job.name || `задание ${this.run.job.task_id}`, account_name: this.run.job.account_name || "", task_id: this.run.job.task_id, run_id: this.run.job.run_id, scheduled: !!this.run.job.scheduled } : null, running_tasks: activeRuns.map((r) => ({ name: r.job.name || `задание ${r.job.task_id}`, task_id: r.job.task_id, run_id: r.job.run_id, waiting_for_person: !!r.awaitingPerson, owner_handoff: !!r.ownerHandoff })),
      permission: this.permission, error: this.lastError, badge_error: this.badgeError, owner_handoffs: ownerHandoffs, owner_handoff: tabId == null ? (this.run?.ownerHandoff ? { ...this.run.ownerHandoff, run_id: Number(this.run.job.run_id) } : null) : (selectedRun?.ownerHandoff && Number(selectedRun.ownerHandoff.tab_id) === Number(tabId) ? { ...selectedRun.ownerHandoff, run_id: Number(selectedRun.job.run_id) } : null), awaiting_person: this.run?.awaitingPerson ? { message: this.run.awaitingPerson.message, task_id: this.run.job.task_id, run_id: Number(this.run.job.run_id) } : null, version: this.version, browser: this.browser, mcp: this.mcp.status(), mcp_sessions: this.mcp.statuses(), handover_chats: this.mcp.handoverChats || {}, mcp_session_cap: this.mcp.cap,
      password_confirmations: this.confirmations?.pending?.() || [], handovers: this.mcp.pending(), self_update: this.selfUpdater?.status() || null };
  }

  get run() {
    const runs = this.runs || new Map();
    return [...runs.values()].find((run) => run.awaitingPerson || run.ownerHandoff)
      || runs.get(Number(this.activeRunId)) || runs.values().next().value || null;
  }
  set run(run) {
    this.runs ||= new Map();
    if (run) { const id = Number(run.job?.run_id) || -1; this.runs.set(id, run); this.activeRunId = id; }
    else { const current = this.run; if (current) this.runs.delete(Number(current.job?.run_id) || -1); this.activeRunId = [...this.runs.keys()].at(-1) || null; }
  }

  updateTaskTabs(change, health = null) {
    this.taskTabsWrite = this.taskTabsWrite.catch(() => {}).then(async () => {
      const saved = await this.x.storage.local.get("task_tabs").catch(() => ({}));
      const tabs = Array.isArray(saved.task_tabs) ? saved.task_tabs : [];
      const next = change(tabs);
      await this.x.storage.local.set({ task_tabs: next, ...(health ? { task_tab_health: health } : {}) });
    });
    return this.taskTabsWrite;
  }

  selfUpdateBusy() {
    const sessions = this.mcp.statuses();
    const pendingHandovers = this.mcp.pending();
    const openingSessions = this.mcp.activeCount();
    const confirmations = this.confirmations?.pending?.() || [];
    return !!(this.run || this.calls.size || this.ownerOperations || sessions.length || pendingHandovers.length || openingSessions || confirmations.length || this.browserMutex?.busy
      || this.permission || this.pairingInProgress);
  }
  selfUpdateBusyWith() {
    const c = { run: this.run, call: this.calls.size, owner: this.ownerOperations, mcp_session: this.mcp.statuses().length, handover: this.mcp.pending().length, mcp_opening: this.mcp.activeCount(),
      confirmation: (this.confirmations?.pending?.() || []).length, browser_work: this.browserMutex?.busy, permission: this.permission, pairing: this.pairingInProgress };
    return Object.keys(c).filter((key) => c[key]);
  }
  transportSnapshot() {
    const now = this.now();
    return {
      conn: this.conn, ws_ready_state: this.ws ? Number(this.ws.readyState) : null, welcomed: !!this.welcomed,
      connecting_age_ms: this.connecting && this.connectingAt != null ? Math.max(0, now - this.connectingAt) : null,
      retry_due_in_ms: this.retryTimer && this.retryDueAt != null ? Math.max(0, this.retryDueAt - now) : null,
      attempt: Math.max(0, Number(this.attempt) || 0), primary_failures: Math.max(0, Number(this.primaryFailures) || 0),
      entry_kind: ["node", "core"].includes(this.currentEntry?.kind) ? this.currentEntry.kind : null,
      entry_name: this.currentEntry?.name ? transportText(this.currentEntry.name, 80) : null,
      last_close: this.lastClose ? { ...this.lastClose } : null,
      last_error: transportText(this.transportLastError || this.lastError, 200),
      last_connected_at: this.health.transport_connected_at || null,
    };
  }
  recordTransport(event, fields = {}) {
    if (!TRANSPORT_EVENT_TYPES.has(event)) return Promise.resolve();
    const item = storedTransportEvent({ event, at: new Date(this.now()).toISOString(), ...fields });
    if (!item) return Promise.resolve();
    this.transportEvents = [...this.transportEvents, item].slice(-40);
    if (event === "close") {
      this.lastClose = { code: Number.isInteger(item.code) ? item.code : null, reason: item.reason || "", was_clean: typeof item.was_clean === "boolean" ? item.was_clean : null, at: item.at };
    }
    if (event === "error" && fields.message) this.transportLastError = transportText(fields.message, 200);
    const events = this.transportEvents.slice(-40), close = this.lastClose, error = this.transportLastError;
    this.transportWrite = this.transportWrite.then(() => this.x?.storage?.local?.set?.({ transport_events: events,
      ...(event === "close" ? { transport_last_close: close } : {}), ...(event === "error" ? { transport_last_error: error } : {}) })).catch(() => {});
    return this.transportWrite;
  }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  paint() {
    this.observeTransportState();
    const a = this.x.action, st = this.status(), global = badgeDescriptor(st);
    const overlays = new Map();
    const mcpTabs = this.mcp.badgeTabs?.() || new Map();
    for (const [tabId, session] of mcpTabs) if (Number.isInteger(tabId) && tabId >= 0) overlays.set(tabId, session?.owner_turn
      ? { text: "!", color: "#d97706", title: "AI Worker — Ваш ход в браузере" }
      : session?.paused
      ? { text: "II", color: "#d97706", title: "AI Worker — ИИ на паузе в этой вкладке" }
      : { text: "AI", color: "#6d28d9", title: "AI Worker — ИИ управляет этой вкладкой" });
    for (const run of this.runs.values()) {
      const taskTabId = run.driver?.tabId;
      if (!Number.isInteger(taskTabId) || taskTabId < 0) continue;
      if (run.awaitingPerson) overlays.set(taskTabId, { text: "!", color: "#d97706", title: "AI Worker — нужно ваше действие в задании" });
      else if (run.ownerHandoff) overlays.set(taskTabId, { text: "!", color: "#d97706", title: `Завершите регистрацию на ${run.ownerHandoff.site}` });
      else if (!overlays.has(taskTabId)) overlays.set(taskTabId, {
        text: "▶", color: "#0f766e", title: `AI Worker — в этой вкладке выполняется ${run.job.account_name ? `задание аккаунта «${run.job.account_name}»: ` : "задание: "}${run.job.name || `задание ${run.job.task_id}`}` });
    }
    const knownTabs = new Set([...this.badgeTabIds, ...overlays.keys()]);
    this.badgePaintQueue = this.badgePaintQueue.catch(() => {}).then(async () => {
      await Promise.all([actionCall(a, "setBadgeText", { text: global.text }), actionCall(a, "setBadgeBackgroundColor", { color: global.color }), actionCall(a, "setTitle", { title: global.title })]);
      for (const tabId of knownTabs) {
        const overlay = overlays.get(tabId);
        if (!overlay) {
          await Promise.all([actionCall(a, "setBadgeText", { text: null, tabId }), actionCall(a, "setBadgeBackgroundColor", { color: null, tabId }), actionCall(a, "setTitle", { title: null, tabId })]);
        } else {
          await Promise.all([actionCall(a, "setBadgeText", { text: overlay.text, tabId }), actionCall(a, "setBadgeBackgroundColor", { color: overlay.color, tabId }), actionCall(a, "setTitle", { title: overlay.title, tabId })]);
        }
      }
      this.badgeTabIds = new Set(overlays.keys());
      await Promise.resolve(this.x.storage.local.set({ badge_tabs: [...this.badgeTabIds] })).catch(() => {});
    });
    for (const fn of this.listeners) { try { fn(st); } catch (e) { } }
    return this.badgePaintQueue;
  }

  setBadgeError(value, context = {}) {
    const reason = browserErrorCode(value), expected = EXPECTED_BROWSER_ERRORS.has(reason);
    const source = ["mcp", "task", "transport"].includes(context.source) ? context.source : "other";
    const action = /^[a-z][a-z0-9_]{0,39}$/i.test(`${context.action || ""}`) ? `${context.action}`.toLowerCase() : "unknown";
    const host = safeErrorHost(context.url || context.host) || "unknown", sessionId = context.session_id ? String(context.session_id).slice(0, 64) : "";
    const fingerprint = [reason, source, action, host, Number(context.task_id) || 0, Number(context.run_id) || 0, sessionId].join("|");
    const now = this.now();
    for (const [key, at] of this.reportedBadgeErrors) if (now - at >= 10 * 60 * 1000) this.reportedBadgeErrors.delete(key);
    let report = Promise.resolve();
    if (!this.reportedBadgeErrors.has(fingerprint)) {
      this.reportedBadgeErrors.set(fingerprint, now);
      report = Promise.resolve(this.x.storage.local.set({ extension_error_reports: [...this.reportedBadgeErrors].slice(-40) }))
        .then(() => {
          const eventId = /^[a-z0-9._:-]{1,100}$/i.test(`${context.event_id || ""}`) ? `${context.event_id}` : extensionEventId();
          const payload = { event_id: eventId, at: new Date(now).toISOString(), reason, action, host, source, text: browserErrorLabel(reason),
            extension_version: this.version, browser: this.browser,
            ...(Number(context.task_id) > 0 ? { task_id: Number(context.task_id) } : {}),
            ...(Number(context.run_id) > 0 ? { run_id: Number(context.run_id) } : {}), ...(sessionId ? { session_id: sessionId } : {}) };
          return this.queueExtensionError(payload).then(() => this.flushExtensionErrors());
        }).catch((e) => this.log(`extension error queued for retry: ${e?.message || e}`));
    }
    if (!expected) this.badgeError = browserErrorLabel(reason);
    this.badgeErrorWrite = this.badgeErrorWrite.catch(() => {}).then(() => this.x.storage.local.set({ badge_error: this.badgeError })).catch(() => {});
    return Promise.all([report, this.badgeErrorWrite, this.paint()]).then(() => this.badgeErrorWrite);
  }
  async queueExtensionError(payload) {
    await this.outbox.store.put(`extension-error:${payload.event_id}`, { type: "extension_error", body: payload, tries: 0, next_at: 0, at: this.now() });
  }
  flushExtensionErrors() {
    if (this.extensionErrorFlush) return this.extensionErrorFlush;
    this.extensionErrorFlush = (async () => {
      if (!this.token || this.conn !== "connected") return false;
      const entries = (await this.outbox.store.list()).filter(({ id, rec }) => id.startsWith("extension-error:") && rec?.type === "extension_error")
        .sort((a, b) => Number(a.rec.at || 0) - Number(b.rec.at || 0));
      for (const { id, rec } of entries) {
        if (this.conn !== "connected" || Number(rec.next_at || 0) > this.now()) continue;
        try {
          const response = await this.call("extension-error", rec.body, { timeoutMs: 15000 });
          if (response?.ok !== true) throw new Error("the core did not acknowledge the error report");
          await this.outbox.store.del(id);
        } catch (e) {
          const tries = Math.min(12, Number(rec.tries || 0) + 1);
          await this.outbox.store.put(id, { ...rec, tries, next_at: this.now() + Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(tries - 1, 6))) });
          this.log(`extension error report pending (${rec.body?.reason || "unknown"}): ${e?.message || e}`);
          break;
        }
      }
      return true;
    })().finally(() => { this.extensionErrorFlush = null; });
    return this.extensionErrorFlush;
  }
  observeTransportState() {
    if (!this.token) return;
    if (this.conn === "connected") {
      const hadOutage = this.transportOffSince != null || this.transportOffReported;
      this.transportOffSince = null;
      if (!this.pendingTransportOutage) this.transportOffReported = false;
      this.clearTimer(this.transportOffTimer); this.transportOffTimer = null;
      if (hadOutage && !this.pendingTransportOutage) Promise.resolve(this.x.storage.local.remove(["transport_off_since", "transport_off_reported"])).catch(() => {});
      else if (this.pendingTransportOutage) Promise.resolve(this.x.storage.local.set({ transport_off_reported: true })).catch(() => {});
      if (this.token && this.conn === "connected") this.sendPendingTransportOutage();
      return;
    }
    if (this.pendingTransportOutage) return;
    if (this.transportOffSince == null) {
      this.transportOffSince = this.now(); this.transportOffReported = false;
      Promise.resolve(this.x.storage.local.set({ transport_off_since: this.transportOffSince, transport_off_reported: false })).catch(() => {});
    }
    if (this.transportOffTimer || this.transportOffReported) return;
    this.transportOffTimer = this.setTimer(() => {
      this.transportOffTimer = null;
      if (!this.token || this.conn === "connected" || this.transportOffReported) return;
      const reason = this.lastError || this.transportLastError || "нет ответа сервера";
      const text = badgeErrorText(reason, 500) || "нет ответа сервера";
      this.transportOffReported = true;
      this.pendingTransportOutage = { text, source: "transport", extension_version: this.version, browser: this.browser };
      Promise.resolve(this.x.storage.local.set({ transport_off_reported: true, pending_transport_outage: this.pendingTransportOutage }))
        .then(() => this.sendPendingTransportOutage()).catch(() => {});
    }, Math.max(0, 5 * 60 * 1000 - (this.now() - this.transportOffSince)));
    this.transportOffTimer?.unref?.();
  }
  sendPendingTransportOutage() {
    if (!this.pendingTransportOutage || this.transportOutageSending || !this.token || this.transportOutageAttemptGeneration === this.connectGeneration) return Promise.resolve(false);
    this.clearTimer(this.transportOutageRetryTimer); this.transportOutageRetryTimer = null;
    this.transportOutageSending = true;
    this.transportOutageAttemptGeneration = this.connectGeneration;
    return Promise.resolve(this.call("extension-error", this.pendingTransportOutage, { timeoutMs: 15000 })).then(async () => {
      this.pendingTransportOutage = null;
      this.transportOffReported = false;
      this.transportOutageAttemptGeneration = null;
      this.transportOutageRetryAttempt = 0;
      await this.x.storage.local.remove(["pending_transport_outage", "transport_off_since", "transport_off_reported"]).catch(() => {});
      return true;
    }).catch(() => {
      this.transportOutageAttemptGeneration = null;
      const delay = Math.min(5 * 60 * 1000, 5000 * (2 ** Math.min(this.transportOutageRetryAttempt++, 6)));
      this.transportOutageRetryTimer = this.setTimer(() => {
        this.transportOutageRetryTimer = null;
        if (this.conn === "connected") this.sendPendingTransportOutage();
      }, delay);
      this.transportOutageRetryTimer?.unref?.();
      return false;
    }).finally(() => { this.transportOutageSending = false; });
  }
  clearBadgeError() {
    if (!this.badgeError) return Promise.all([this.badgeErrorWrite, this.badgePaintQueue]).then(() => this.badgeErrorWrite);
    this.badgeError = "";
    this.badgeErrorWrite = this.badgeErrorWrite.catch(() => {}).then(() => this.x.storage.local.remove("badge_error")).catch(() => {});
    return Promise.all([this.badgeErrorWrite, this.paint()]).then(() => this.badgeErrorWrite);
  }
  async popupOpened() {
    const badgeError = this.badgeError;
    await this.clearBadgeError();
    return { ...this.status(), badge_error: badgeError };
  }

  async focusOwnerTaskTab(run = this.run) {
    const tabId = Number(run?.driver?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) return false;
    if (!(await showAiWindowOnTop(this.x))) return false;
    const tab = await this.x.tabs.get(tabId);
    await this.x.tabs.update(tabId, { active: true });
    if (Number.isInteger(tab?.windowId)) await this.x.windows?.update?.(tab.windowId, { focused: true });
    return true;
  }

  async beginOwnerHandoff({ site, timeout_minutes, owner_actions = [], filled = [], contact_id = null }, run = this.run) {
    if (!run?.driver || run.ownerHandoff) throw new Error("передача владельцу уже выполняется или запуск завершён");
    const safeSite = `${site || "сайт"}`.replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, 160);
    const actions = (Array.isArray(owner_actions) ? owner_actions : []).filter((value) => typeof value === "string").map((value) => value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 180)).slice(0, 8);
    const filledFields = (Array.isArray(filled) ? filled : []).filter((value) => typeof value === "string").map((value) => value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)).slice(0, 16);
    run.ownerHandoffCount = (Number(run.ownerHandoffCount) || 0) + 1;
    const handoffId = `${Number(run.job.run_id) || 0}:${Number(contact_id) || 0}:${run.ownerHandoffCount}`;
    run.ownerHandoff = { handoff_id: handoffId, site: safeSite, tab_id: Number(run.driver.tabId), timeout_minutes: Math.max(1, Math.min(120, Number(timeout_minutes) || 20)), owner_actions: actions, filled: filledFields, action: null };
    run.ownerNotificationId = `aiw-owner-handoff-${Number(run.job.run_id) || Number(run.job.task_id) || 0}-${Number(contact_id) || 0}-${run.ownerHandoffCount}`;
    await this.focusOwnerTaskTab(run).catch(() => {});
    const title = `Завершите регистрацию на ${safeSite}`;
    const needs = actions.length ? actions.join("; ") : "Проверьте страницу и завершите обязательные действия.";
    const alreadyFilled = filledFields.length ? ` Уже заполнено: ${filledFields.join(", ")}.` : " Поля ещё не заполнены.";
    await Promise.resolve(this.x.notifications?.create?.(run.ownerNotificationId, {
      type: "basic", iconUrl: this.x.runtime.getURL("icons/icon-128.png"), title,
      message: `${needs}${alreadyFilled} Нажмите «Готово» или «Пропустить» в расширении.`.slice(0, 240), priority: 2,
      requireInteraction: true, silent: false,
    })).catch(() => {});
    await openPanelForTab(this.x, run.ownerHandoff.tab_id, "owner-turn.html").catch(() => false);
    await this.paint();
    return handoffId;
  }

  ownerHandoffAction(run = this.run) { return run?.ownerHandoff?.action || null; }

  resolveOwnerHandoff(action, runId = null, tabId = null, ownerTurn = null) {
    const run = runId == null ? null : this.runs.get(Number(runId));
    if (!run?.ownerHandoff || tabId == null || Number(run.ownerHandoff.tab_id) !== Number(tabId) || !["done", "skip"].includes(action)) return false;
    run.ownerHandoff.action = action;
    if (ownerTurn) run.ownerHandoff.owner_turn = { ...ownerTurn, tab_id: run.ownerHandoff.tab_id };
    this.paint();
    return true;
  }

  answerOwnerTurn(request = {}, rawText = "", activeTabId = null) {
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 1000) : "";
    const tabId = Number(request.tab_id);
    if (!Number.isInteger(tabId) || !Number.isInteger(activeTabId) || tabId !== activeTabId)
      return { ok: false, message: "Откройте запрос в исходной вкладке и повторите действие." };
    if (sensitiveHumanText(text))
      return { ok: false, message: "Пароли, данные карты и коды вводите только на странице; не отправляйте их в этом ответе." };

    const ownerTurn = { state: text ? "message" : "done", text, at: new Date().toISOString(), tab_id: tabId };
    let ok = false;
    if (request.source === "mcp") ok = this.mcp.answerOwnerTurn(request.operation_id, request.nonce, "done", tabId, ownerTurn);
    else if (request.source === "registration") ok = this.resolveOwnerHandoff("done", request.run_id, tabId, ownerTurn);
    else if (request.source === "task") ok = this.answerHuman({ action: "done", value: true, owner_turn: ownerTurn }, request.run_id, tabId).ok;
    return { ok, ...(ok ? {} : { message: "Запрос уже завершён или истёк." }) };
  }

  async endOwnerHandoff(run = this.run) {
    const id = run?.ownerNotificationId;
    if (run) { run.ownerNotificationId = null; run.ownerHandoff = null; }
    if (id) await Promise.resolve(this.x.notifications?.clear?.(id)).catch(() => {});
    await this.paint();
  }

  // ── core (HTTPS) ──
  async coreJson(method, path, body, auth, timeoutMs = 10000) {
    const headers = { Accept: "application/json" };
    if (body) headers["Content-Type"] = "application/json";
    if (auth) headers.Authorization = `Bearer ${auth}`;
    let res, data = {}; const controller = new AbortController(), timer = this.setTimer(() => controller.abort(), timeoutMs);
    try {
      res = await this.fetch(`${this.core}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: "omit", signal: controller.signal });
      try { data = await res.json(); } catch (e) { data = {}; }
      return { status: res.status, data };
    } catch (e) { return { status: 0, data: { ok: false, code: "network", message: "нет связи с сервером AI Worker" } }; }
    finally { this.clearTimer(timer); }
  }

  async reportHealth(event, update = null) {
    const token = this.token, deviceId = Number(this.device?.id);
    if (!token || !Number.isSafeInteger(deviceId) || deviceId < 1 || !["browser_seen", "service_worker_alive", "self_updated"].includes(event)) return false;
    const body = { event };
    if (event === "service_worker_alive") {
      body.transport_snapshot = this.transportSnapshot();
      body.transport_events = this.transportEvents.slice(-40);
      body.task_tab_health = this.run?.driver?.tabTelemetry?.() || { tabs_opened_by_extension: 0, tabs_open_count: 0, tabs_oldest_age_ms: 0 };
      const selfUpdate = this.selfUpdater.diagnostics?.();
      if (selfUpdate) body.self_update = { ...selfUpdate, ...(selfUpdate.wait === "busy" ? { busy_with: this.selfUpdateBusyWith() } : {}) };
    } else if (event === "self_updated") {
      if (!update || typeof update.from !== "string" || typeof update.to !== "string" || typeof update.update_id !== "string") return false;
      body.from_version = update.from; body.to_version = update.to; body.update_id = update.update_id;
    }
    const { status, data } = await this.coreJson("POST", "/api/ext/health", body, token);
    if (this.token !== token || Number(this.device?.id) !== deviceId) return false;
    if (["bad_token", "revoked", "unpaired"].includes(data?.code)) {
      this.confirmRevocation(data.message || "браузер отключён владельцем").catch((e) => this.log(`verify: ${e?.message || e}`));
      return false;
    }
    if (status !== 200 || !data?.ok || !data?.at) return false;
    const key = `${event}_at`; this.health[key] = data.at;
    await this.x.storage.local.set({ health: this.health }); this.paint();
    return true;
  }

  noteBrowserSeen() {
    // While an automation is running, only its pageHeartbeat() may refresh browser_seen_at. The browser-wide tab
    // listeners also fire for the owner's unrelated tabs; letting those reset the page watchdog kept a hung run alive.
    if (this.run) return Promise.resolve(false);
    const last = Date.parse(this.health.browser_seen_at || "");
    if (Number.isFinite(last) && Math.max(0, this.now() - last) < 60000) return Promise.resolve(true);
    return this.reportHealth("browser_seen");
  }

  /** «Подключить»: turn the pairing code into a device token and node connection. */
  async pair(code, name) {
    const generation = ++this.pairingGeneration;
    this.pairingInProgress = generation;
    try { return await this.performPair(code, name, generation); }
    finally { if (this.pairingInProgress === generation) this.pairingInProgress = null; }
  }
  async performPair(code, name, generation) {
    await this.load();
    if (generation !== this.pairingGeneration) return { ok: false, message: "Подключение уже изменилось" };
    const c = String(code || "").trim();
    if (!c) return { ok: false, message: "Введите код подключения" };
    const typedName = String(name || "").trim().slice(0, 80);
    if (typedName) {
      this.browserName = typedName; this.pairingStateRevision += 1;
      await this.x.storage.local.set({ browser_name: typedName });
      if (generation !== this.pairingGeneration) { await this.restorePairingSnapshot(); return { ok: false, message: "Подключение уже изменилось" }; }
    }
    const nm = typedName || this.browserName || this.device?.name || "";
    const pairBody = { code: c, browser: this.browser, name: nm, version: this.version };
    const deviceId = Number(this.device?.id);
    if (Number.isSafeInteger(deviceId) && deviceId > 0) pairBody.device_id = deviceId;
    const { status, data } = await this.coreJson("POST", "/api/ext/pair", pairBody);
    if (generation !== this.pairingGeneration) return { ok: false, message: "Подключение уже изменилось" };
    if (status !== 200 || !data?.ok || !data.token) return { ok: false, message: data?.message || (status === 422 ? "Код не подошёл — запросите новый код подключения" : "Не удалось подключиться, попробуйте ещё раз") };
    return this.finishPairing(data, typedName, generation);
  }

  /** The install page's nonce-bound short grant → the same device token, state and connection as a typed code. */
  async pairWithInstall(nonce, handoffToken) {
    const generation = ++this.pairingGeneration;
    this.pairingInProgress = generation;
    try {
      await this.load();
      if (generation !== this.pairingGeneration) return { ok: false, message: "Подключение уже изменилось" };
      const { status, data } = await this.coreJson("POST", "/api/ext/pair/complete", { nonce, token: handoffToken });
      if (generation !== this.pairingGeneration) return { ok: false, message: "Подключение уже изменилось" };
      if (status !== 200 || !data?.ok || !data.token) return { ok: false, message: data?.message || "Ссылка подключения устарела. Начните подключение ещё раз." };
      return this.finishPairing(data, "", generation);
    } finally { if (this.pairingInProgress === generation) this.pairingInProgress = null; }
  }

  async finishPairing(data, typedName, generation) {
    if (["ru", "en", "uk"].includes(data.locale)) {
      await this.x.storage.local.set({ ui_lang: data.locale });   // the popup speaks the panel's language
      if (generation !== this.pairingGeneration) return { ok: false, message: "Подключение уже изменилось" };
    }
    this.token = data.token; this.device = data.device || null; this.entries = this.validEntries(data.entries, data.entry); this.entry = this.entries[0] || this.validEntry(data.entry); this.lastGoodEntry = this.entry;
    this.browserName = typedName || this.device?.name || this.browserName;
    this.primaryEntryUrl = this.entries.find((entry) => entry.kind === "node")?.url || null; this.primaryFailures = 0;
    this.pairingStateRevision += 1;
    await this.x.storage.local.set({ token: this.token, device: this.device, browser_name: this.browserName, entry: this.entry, entries: this.entries, last_good_entry: this.lastGoodEntry });
    if (generation !== this.pairingGeneration) { await this.restorePairingSnapshot(); return { ok: false, message: "Подключение уже изменилось" }; }
    this.health = { browser_seen_at: null, service_worker_alive_at: null, transport_connected_at: null };
    await this.x.storage.local.set({ health: this.health });
    if (generation !== this.pairingGeneration) { await this.restorePairingSnapshot(); return { ok: false, message: "Подключение уже изменилось" }; }
    // A verify started after this pair began must still be fenced from this newly committed pairing.
    this.pairingGeneration += 1;
    this.lastError = ""; this.transportLastError = ""; this.attempt = 0; this.connectGeneration += 1;
    this.connect().catch(() => {});
    this.paint();
    return { ok: true, device: this.device };
  }

  /** Only an authoritative core reply bound to the saved device id can clear local pairing credentials. */
  async confirmRevocation(why = "") {
    if (this.pairingInProgress === this.pairingGeneration) return false;
    const generation = this.pairingGeneration;
    const token = this.token;
    const id = Number(this.device?.id);
    if (!token || !Number.isSafeInteger(id) || id < 1) return false;
    const { status, data } = await this.coreJson("POST", "/api/ext/verify", { device_id: id }, token);
    if (status !== 410 || !["revoked", "unpaired"].includes(data?.code) || Number(data?.device_id) !== id
        || generation !== this.pairingGeneration || this.token !== token || Number(this.device?.id) !== id) return false;
    return this.clearPairing(why || data.message || "браузер отключён владельцем", { generation, token, deviceId: id });
  }

  /** The owner's explicit disconnect also goes through the core before local credentials can be cleared. */
  async forget(why = "") {
    await this.load();
    const token = this.token;
    const id = Number(this.device?.id);
    if (!token || !Number.isSafeInteger(id) || id < 1) return false;
    const generation = this.pairingGeneration;
    const { status, data } = await this.coreJson("POST", "/api/ext/unpair", { device_id: id }, token);
    if (generation !== this.pairingGeneration || this.token !== token || Number(this.device?.id) !== id) return false;
    const explicit = Number(data?.device_id) === id && ((status === 200 && data?.code === "revoked") || (status === 410 && ["revoked", "unpaired"].includes(data?.code)));
    if (!explicit || !(await this.confirmRevocation(why || data?.message || "браузер отключён"))) {
      this.lastError = data?.message || "сервер пока не подтвердил отключение; подключение сохранено";
      this.paint();
      return false;
    }
    return true;
  }

  /** Clear volatile pairing state after the core confirmed revocation for this id. Keep device and browser_name. */
  async clearPairing(why = "", expected = null) {
    if (expected && (expected.generation !== this.pairingGeneration || expected.token !== this.token || expected.deviceId !== Number(this.device?.id))) return false;
    const generation = ++this.pairingGeneration;
    if (this.runs.size) {
      await Promise.all([...this.runs.values()].map((run) => this.abort(why || "браузер отключён", run)));
      if (generation !== this.pairingGeneration) return false;
    }
      await this.mcp.close().catch(() => {});
    if (generation !== this.pairingGeneration) return false;
    this.token = null; this.entry = null; this.lastError = why;
    this.health = { browser_seen_at: null, service_worker_alive_at: null, transport_connected_at: null };
    this.clearTimer(this.retryTimer); this.retryTimer = null; this.retryDueAt = null; this.connectGeneration += 1; this.connecting = false; this.connectingAt = null;
    this.clearTimer(this.transportOutageRetryTimer); this.transportOutageRetryTimer = null;
    this.clearTimer(this.transportOffTimer); this.transportOffTimer = null; this.transportOffSince = null; this.transportOffReported = false; this.reportedBadgeErrors.clear();
    const ws = this.ws; this.ws = null; this.welcomed = false; this.conn = "offline";
    try { ws?.close(1000, "forget"); } catch (e) { }
    for (const c of this.calls.values()) c.fail(0, { code: "forgotten", message: "браузер отключён" });
    this.calls.clear();
    this.clearTimer(this.entryTimer); this.entryTimer = null; this.clearTimer(this.coreRecheckTimer); this.coreRecheckTimer = null;
    this.entries = []; this.lastGoodEntry = null; this.entryQueue = []; this.transportEvents = []; this.lastClose = null; this.transportLastError = "";
    this.pairingStateRevision += 1;
    await this.x.storage.local.remove(["token", "entry", "entries", "last_good_entry", "permission", "pending_reports", "health", "transport_events", "transport_last_close", "transport_last_error", "extension_error_reports", "transport_off_since", "transport_off_reported", "pending_transport_outage"]);
    this.pendingTransportOutage = null;
    if (generation !== this.pairingGeneration) {
      await this.restorePairingSnapshot(); this.paint(); return false;
    }
    // a browser that no longer has an account connection cannot deliver anything any more: its outbox goes with its token
    const reports = await this.outbox.store.list().catch(() => []);
    if (generation !== this.pairingGeneration) {
      await this.restorePairingSnapshot(); this.paint(); return false;
    }
    for (const { id } of reports) {
      if (generation !== this.pairingGeneration) {
        await this.restorePairingSnapshot(); this.paint(); return false;
      }
      await this.outbox.store.del(id).catch(() => {});
      if (generation !== this.pairingGeneration) {
        await this.restorePairingSnapshot(); this.paint(); return false;
      }
    }
    if (generation !== this.pairingGeneration) {
      await this.restorePairingSnapshot(); this.paint(); return false;
    }
    this.permission = null;
    this.paint();
    return true;
  }

  /** The core names entry points; a store build accepts only wss:// on the core's own domain (a node's entry too). */
  validEntry(entry) {
    if (!entry?.url) return null;
    try {
      const u = new URL(entry.url); const coreHost = new URL(this.core).hostname;
      const kind = entry.kind === "node" || entry.kind === "core" ? entry.kind : (entry.node ? "node" : "core");
      if (this.dev) return /^wss?:$/.test(u.protocol) ? { ...entry, kind } : null;
      if (u.protocol !== "wss:" || !(u.hostname === coreHost || u.hostname.endsWith(`.${coreHost}`))) return null;
      return { ...entry, kind };
    } catch (e) { return null; }
  }

  validEntries(entries, legacy = null) {
    const list = Array.isArray(entries) ? entries : (legacy ? [legacy] : []);
    const seen = new Set();
    return list.map((entry) => this.validEntry(entry)).filter((entry) => {
      if (!entry || seen.has(entry.url)) return false; seen.add(entry.url); return true;
    });
  }

  async lookupEntry() {
    const generation = this.pairingGeneration;
    const token = this.token, deviceId = Number(this.device?.id);
    if (!token || !Number.isSafeInteger(deviceId) || deviceId < 1) return null;
    const { status, data } = await this.coreJson("GET", "/api/ext/entry", null, token);
    if (generation !== this.pairingGeneration || this.token !== token || Number(this.device?.id) !== deviceId) return null;
    if (["bad_token", "revoked", "unpaired"].includes(data?.code)) {
      // A failed verification must not hold the reconnect path. Try the last known entry immediately; only
      // confirmRevocation may clear credentials, and it does so only after an authoritative 410 for this device.
      this.confirmRevocation(data?.message || "браузер отключён владельцем").catch((e) => this.log(`verify: ${e?.message || e}`));
      return this.token ? (this.entries.length ? this.entries : this.lastGoodEntry ? [this.lastGoodEntry] : []) : null;
    }
    if (status !== 200 || !data?.ok) {
      this.lastError = data?.message || "сервер не назначил точку входа";
      this.recordTransport("entry_lookup", { status, count: this.entries.length, kinds: this.entries.map((e) => e.kind) });
      return this.entries.length ? this.entries : this.lastGoodEntry ? [this.lastGoodEntry] : [];
    }
    const found = this.validEntries(data.entries, data.entry);
    this.recordTransport("entry_lookup", { status, count: found.length, kinds: found.map((e) => e.kind) });
    // A transient empty response must not erase the last usable endpoint from storage.
    if (!found.length) {
      this.lastError = data?.message || "сервер пока не назначил точку входа";
      return this.entries.length ? this.entries : this.lastGoodEntry ? [this.lastGoodEntry] : [];
    }
    this.entries = found;
    this.pairingStateRevision += 1;
    await this.x.storage.local.set({ entries: this.entries, ...(["ru", "en", "uk"].includes(data.locale) ? { ui_lang: data.locale } : {}) });
    if (generation !== this.pairingGeneration || this.token !== token || Number(this.device?.id) !== deviceId) {
      await this.restorePairingSnapshot(); return null;
    }
    return this.entries;
  }

  // ── node (WebSocket) ──
  /** Connect now; with refresh, ask the core for the entry first (after a close without welcome, as the protocol says). */
  async connect({ refresh = false } = {}) {
    this.clearTimer(this.retryTimer); this.retryTimer = null; this.retryDueAt = null;
    if (!this.token || this.ws || this.connecting) return;
    const generation = ++this.connectGeneration;
    this.conn = "connecting"; this.paint();
    try {
      if (refresh || !this.entry) {
        this.connecting = true; this.connectingAt = this.now();
        try { await this.lookupEntry(); }
        finally { if (generation === this.connectGeneration) { this.connecting = false; this.connectingAt = null; } }
        if (generation !== this.connectGeneration || !this.token || this.ws) return;
      }
      const nodes = this.entries.filter((entry) => entry.kind === "node"), cores = this.entries.filter((entry) => entry.kind === "core");
      let primary = nodes.find((entry) => entry.url === this.primaryEntryUrl);
      if (!primary) {
        primary = nodes.find((entry) => entry.url === this.entry?.url) || nodes[0] || null;
        if (primary) this.primaryEntryUrl = primary.url;
      }
      const alternatives = [...cores, ...nodes.filter((entry) => entry.url !== primary?.url)];
      this.entryQueue = primary && this.primaryFailures < 2 ? [primary, ...alternatives] : [...alternatives, ...(primary ? [primary] : [])];
      if (!this.entryQueue.length && this.lastGoodEntry) this.entryQueue = [this.lastGoodEntry];
      if (!this.entryQueue.length) { this.retry(true); return; }
      this.connectNextEntry();
    } catch (e) {
      if (generation !== this.connectGeneration || !this.token) return;
      this.lastError = "ошибка при поиске точки входа; расширение повторит попытку";
      this.recordTransport("error", { message: e?.message || e });
      this.retry(true);
    } finally {
      if (generation === this.connectGeneration) { this.connecting = false; this.connectingAt = null; }
    }
  }

  connectNextEntry() {
    if (!this.token || this.ws) return;
    const entry = this.entryQueue.shift();
    if (!entry) { this.retry(true); return; }
    let ws;
    try { ws = new this.WS(entry.url); }
    catch (e) { this.lastError = "точка входа недоступна"; this.recordTransport("error", { message: e?.message || this.lastError }); this.connectNextEntry(); return; }
    this.currentEntry = entry; this.ws = ws; this.welcomed = false;
    this.conn = "connecting"; this.recordTransport("entry_chosen", { kind: entry.kind, name: entry.name || "" }); this.paint();
    this.clearTimer(this.entryTimer);
    this.socketOpenedAt = this.now(); this.lastActivityAt = this.socketOpenedAt;
    this.entryTimer = this.setTimer(() => {
      if (this.ws !== ws || this.welcomed) return;
      this.lastError = "точка входа не ответила вовремя";
      this.recordTransport("error", { message: this.lastError });
      this.failSocket(ws, this.lastError, { countFailure: true, refresh: true });
    }, this.entryTimeoutMs);
    const token = this.token;
    ws.onopen = () => {
      this.socketOpenedAt = this.now(); this.lastActivityAt = this.socketOpenedAt;
      this.recordTransport("open", { kind: entry.kind, name: entry.name || "" });
      Promise.resolve().then(async () => {
        await this.mcp.load().catch(() => {});
        if (this.ws !== ws || !this.token) return;
        if (!this.sendRaw(ws, { t: "hello", token, version: this.version, browser: this.browser, capabilities: ["publication_audit", ...(this.debugTools ? ["debug_tools"] : [])], mcp_sessions_cap: this.mcp.cap })) throw new Error("hello send failed");
        this.recordTransport("hello_sent", { kind: entry.kind, name: entry.name || "" });
      }).catch((e) => { this.lastError = "не удалось отправить приветствие узлу"; this.recordTransport("error", { message: e?.message || this.lastError }); this.failSocket(ws, this.lastError, { refresh: true }); });
    };
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.lastActivityAt = this.now();
      let m; try { m = JSON.parse(typeof ev.data === "string" ? ev.data : `${ev.data}`); } catch (e) {
        this.lastError = "узел прислал некорректный ответ"; this.recordTransport("error", { message: "invalid WebSocket JSON" }); this.failSocket(ws, this.lastError, { refresh: true }); return;
      }
      Promise.resolve(this.onFrame(ws, m)).catch((e) => {
        this.lastError = "ошибка обработки ответа узла; расширение повторит подключение";
        this.recordTransport("error", { message: e?.message || this.lastError }); this.failSocket(ws, this.lastError, { refresh: true });
      });
    };
    ws.onerror = (event) => { if (this.ws === ws) { this.lastError = "ошибка сети; расширение повторит подключение"; this.recordTransport("error", { message: event?.message || this.lastError }); this.failSocket(ws, this.lastError, { refresh: true }); } };
    ws.onclose = (event) => this.onClose(ws, event);
  }

  failSocket(ws, reason, { countFailure = false, refresh = true } = {}) {
    if (this.ws !== ws) return;
    this.clearTimer(this.entryTimer); this.entryTimer = null;
    this.ws = null; this.welcomed = false; this.conn = "offline";
    // Every failed node socket must advance the fallback preference, including onerror paths where browsers may
    // already have transitioned to CLOSED and will not deliver a useful close event afterwards.
    if (this.currentEntry?.kind === "node" && (countFailure || !this.redirecting)) this.primaryFailures = Math.min(2, this.primaryFailures + 1);
    for (const c of this.calls.values()) c.sent = false;
    try { ws.close(); } catch {}
    this.paint();
    if (this.redirecting && this.entryQueue.length) { this.redirecting = false; this.connectNextEntry(); }
    else this.retry(refresh);
  }

  retry(refresh) {
    if (!this.token || this.retryTimer) return;
    const base = this.backoff[Math.min(this.attempt, this.backoff.length - 1)]; this.attempt += 1;
    const ms = Math.min(MAX_BACKOFF_MS, Math.round(base * (0.8 + this.random() * 0.2)));
    this.conn = "offline"; this.paint();
    this.retryDueAt = this.now() + ms;
    this.recordTransport("retry_scheduled", { delay_ms: ms });
    this.retryTimer = this.setTimer(() => { this.retryTimer = null; this.retryDueAt = null; this.connect({ refresh }).catch(() => {}); }, ms);
  }

  onClose(ws, event = {}) {
    this.recordTransport("close", { code: Number.isInteger(event?.code) ? event.code : null, reason: event?.reason || "", was_clean: typeof event?.wasClean === "boolean" ? event.wasClean : null });
    if (this.ws !== ws) return;
    this.clearTimer(this.entryTimer); this.entryTimer = null;
    this.ws = null; this.welcomed = false; this.conn = "offline";
    if (!this.token) return;
    if (this.redirecting && this.entryQueue.length) { this.redirecting = false; this.connectNextEntry(); return; }
    if (this.currentEntry?.kind === "node") this.primaryFailures = Math.min(2, this.primaryFailures + 1);
    // the calls of a run wait for the next connection; they are sent again after welcome
    for (const c of this.calls.values()) c.sent = false;
    this.retry(true);
  }

  scheduleCoreRecheck() {
    this.clearTimer(this.coreRecheckTimer); this.coreRecheckTimer = null;
    if (!this.token || !this.welcomed || this.currentEntry?.kind !== "core") return;
    this.coreRecheckTimer = this.setTimer(() => this.recheckCoreEntry().catch((e) => this.log(`entry recheck: ${e?.message || e}`)), this.coreRecheckMs);
  }

  async recheckCoreEntry() {
    this.clearTimer(this.coreRecheckTimer); this.coreRecheckTimer = null;
    if (!this.token || !this.welcomed || this.currentEntry?.kind !== "core") return;
    const entries = await this.lookupEntry();
    const nodeReady = entries.some((entry) => entry.kind === "node");
    const busy = !!this.run || this.calls.size > 0 || this.mcp.statuses().length > 0;
    if (!nodeReady || busy) { this.scheduleCoreRecheck(); return; }
    const ws = this.ws;
    const primary = entries.find((entry) => entry.kind === "node");
    this.primaryEntryUrl = primary?.url || this.primaryEntryUrl; this.primaryFailures = 0;
    this.ws = null; this.welcomed = false; this.conn = "connecting"; this.paint();
    try { ws?.close(); } catch (e) { }
    this.connect({ refresh: false });
  }

  sendRaw(ws, obj) { try { ws.send(JSON.stringify(obj)); return true; } catch (e) { return false; } }

  async onFrame(ws, m) {
    if (ws !== this.ws) return;
    switch (m.t) {
      case "welcome":
        this.welcomed = true; this.attempt = 0; this.conn = "connected"; this.lastError = "";
        if (this.currentEntry?.kind === "node") { this.primaryEntryUrl = this.currentEntry.url; this.primaryFailures = 0; }
        this.health.transport_connected_at = new Date(this.now()).toISOString();
        this.clearTimer(this.entryTimer); this.entryTimer = null;
        this.lastActivityAt = this.now();
        this.entry = this.currentEntry; this.lastGoodEntry = this.currentEntry;
        this.recordTransport("welcome", { kind: this.currentEntry?.kind, name: this.currentEntry?.name || "" });
        await this.x.storage.local.set({ entry: this.entry, last_good_entry: this.lastGoodEntry, health: this.health });
        if (m.device) { this.device = m.device; this.x.storage.local.set({ device: m.device }).catch(() => {}); }
        this.scheduleCoreRecheck();
        this.paint();
        this.flush();
        this.flushReports();
        this.mcp.sync();   // ADR 137: which MCP session this browser still holds
        return;
      case "ping": this.sendRaw(ws, { t: "pong" }); return;
      case "error": {
        this.lastError = m.message || m.code || "ошибка узла";
        this.recordTransport("error", { message: `${m.code || "node_error"}: ${this.lastError}` });
        if (["bad_token", "revoked", "unpaired"].includes(m.code)) this.confirmRevocation(m.message || "браузер отключён владельцем").catch((e) => this.log(`verify: ${e?.message || e}`));
        if (m.code === "wrong_node" || m.code === "wrong_entry") {
          const redirected = this.validEntries(m.entries, m.entry);
          if (redirected.length) {
            this.entries = redirected; this.primaryEntryUrl = this.entries.find((entry) => entry.kind === "node")?.url || null; this.primaryFailures = 0;
            this.entryQueue = [...this.entries]; this.x.storage.local.set({ entries: this.entries }).catch(() => {}); this.attempt = 0; this.redirecting = true;
          } else this.redirecting = false;
        }
        this.failSocket(ws, this.lastError, { refresh: true });
        return;
      }
      case "drop":
        if (["revoked", "unpaired"].includes(m.code)) this.confirmRevocation(m.message || "браузер отключён владельцем").catch((e) => this.log(`verify: ${e?.message || e}`));
        this.lastError = m.message || "соединение перемещено; расширение переподключится";
        this.recordTransport("error", { message: `${m.code || "drop"}: ${this.lastError}` });
        this.failSocket(ws, this.lastError, { refresh: true });
        return;
      case "result": {
        const c = this.calls.get(m.id); if (!c) return;
        this.calls.delete(m.id);
        if (m.ok) c.done(m.body ?? {}); else c.fail(m.status ?? 0, m.body || {});
        return;
      }
      case "mcp": if (m.op && typeof m.op === "object") this.mcp.handle(m.op); return;
      case "support_request": if (m.request && Number(m.request.id) > 0) {
        const request = m.request;
        // Firefox rejects notification «buttons» with a synchronous TypeError: that must never reach the socket handler
        // (20.11.2026: the throw closed the connection, the core re-sent the pending request on welcome — a reconnect loop).
        const firefox = typeof this.x.runtime?.getBrowserInfo === "function";
        const options = { type: "basic", iconUrl: "icons/icon-128.png", title: "Запрос поддержки AI Worker",
          message: firefox ? "Администратор платформы просит временно управлять этим браузером. Откройте AI Worker → Браузеры, чтобы разрешить или отклонить."
            : "Разрешить администратору платформы временно управлять этим браузером?" };
        if (!firefox) Object.assign(options, { buttons: [{ title: "Разрешить на 30 минут" }, { title: "Отклонить" }], priority: 2 });
        try { Promise.resolve(this.x.notifications?.create?.(`support-request:${request.id}`, options)).catch(() => {}); }
        catch (e) { this.log(`support notification failed: ${e?.message || e}`); }
      } return;
      case "job":
        const cap = Math.max(1, Math.min(6, Number(this.device?.automation_concurrency) || 1));
        // a run handed back to the browser is another segment with its own attempt (ADR 136), not a duplicate
        const taken = `${Number(m.job?.run_id)}:${Number(m.job?.segment) || 1}:${m.job?.attempt || ""}`;
        if (this.runs.has(Number(m.job?.run_id)) || this.takenRuns.has(taken)) { this.log(`job ${m.job?.run_id} was duplicated`); return; }
        if (this.runs.size >= cap) {
          // never dropped in silence: the core kept such a run open and called its page dead 5 minutes later (runs 35794/35812, 24.11.2026)
          this.log(`job ${m.job?.run_id} arrived at the browser concurrency limit`);
          if (m.job?.type !== "test") this.outbox.forRun(m.job).report({ run_id: m.job.run_id, status: "failed", error: "браузер занят другими заданиями", environment: true, retry: true,
            retry_at: new Date(this.now() + 5 * this.minuteMs).toISOString(), log: [] }).catch((e) => this.log(`report kept: ${e?.message || e}`));
          return;
        }
        this.takenRuns.add(taken); if (this.takenRuns.size > 100) this.takenRuns.delete(this.takenRuns.values().next().value);
        if (m.job) this.execute(m.job).catch((e) => this.log(`run error: ${e?.message || e}`));
        return;
      default: return;
    }
  }

  /** A call that needs the model: asked with async, repeated while the core answers {pending} (its gateway runs the model). */
  async ask(method, body, timeoutMs = 130000) {
    const until = Date.now() + timeoutMs + 30000;
    for (;;) {
      // each request keeps the whole limit: a core that answers waiting (sync mode) may take as long as before
      const res = await this.call(method, { ...body, async: 1 }, { timeoutMs });
      if (!res?.pending) return res;
      if (Date.now() > until) throw new Error(`${method} → 0 ИИ не ответил за ${Math.round(timeoutMs / 1000)} с`);
      await new Promise((r) => setTimeout(r, Math.max(500, Math.min(5000, Number(res.retry_ms) || 1500))));
    }
  }

  /**
   * A call to the core through the node: resolves with the body of a 2xx answer, rejects with «method → status message»
   * (the interpreter reads / → (403|409) / as «the run is closed»). Waits over a reconnect; a timeout is status 0.
   */
  call(method, body, { timeoutMs = this.callTimeoutMs } = {}) {
    const scopedRun = this.runs.get(Number(body?.run_id)) || this.run;
    if (scopedRun?.job && !method.startsWith("mcp_") && !Number(body?.task_id)) body = { ...body, task_id: Number(scopedRun.job.task_id) };
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const frame = { t: "call", id, method, body };
      if (frameBytes(frame) > MAX_FRAME) { reject(new Error(`${method} → 413 больше 2 МБ — через браузер такие данные не передаются`)); return; }
      const c = { id, frame, sent: false, timer: null, deadlineAt: this.now() + timeoutMs,
        done: (b) => { this.clearTimer(c.timer); resolve(b); },
        fail: (status, b) => { this.clearTimer(c.timer); const e = new Error(`${method} → ${status} ${b?.stage || b?.error || b?.message || b?.code || ""}`.trim()); e.status = status; e.body = b; reject(e); } };
      c.timer = this.setTimer(() => { if (this.calls.get(id) === c) { this.calls.delete(id); c.fail(0, { code: "timeout", message: "нет ответа сервера" }); } }, timeoutMs);
      this.calls.set(id, c);
      this.flush();
    });
  }
  /** Not more than 15 call frames a second (the node closes the connection over 20). */
  flush() {
    const ws = this.ws; if (!ws || !this.welcomed) return;
    const now = this.now(); this.sentAt = this.sentAt.filter((t) => now - t < 1000);
    for (const c of this.calls.values()) {
      if (now >= c.deadlineAt) { this.calls.delete(c.id); c.fail(0, { code: "timeout", message: "нет ответа сервера" }); continue; }
      if (c.sent) continue;
      if (this.sentAt.length >= 15) { this.clearTimer(this.flushTimer); this.flushTimer = this.setTimer(() => this.flush(), 1000 - (now - this.sentAt[0]) + 5); return; }
      if (this.sendRaw(ws, c.frame)) { c.sent = true; this.sentAt.push(this.now()); }
      else { this.lastError = "не удалось отправить запрос узлу"; this.recordTransport("error", { message: this.lastError }); this.failSocket(ws, this.lastError, { refresh: true }); return; }
    }
  }

  // ── reports and sent events that could not be delivered: kept in the outbox, sent again after every welcome ──
  async flushReports() {
    // reports kept by a version before the outbox (ADR 110) go into it once
    const s = await this.x.storage.local.get("pending_reports").catch(() => ({}));
    for (const r of s.pending_reports || []) if (r?.run_id && this.run?.job?.run_id !== r.run_id) await this.outbox.store.put(`r${Number(r.run_id)}-report`, { type: "report", task_id: Number(r.task_id || 0), run_id: Number(r.run_id), body: r, tries: 0, next_at: 0, at: Date.now() }).catch(() => {});
    if (s.pending_reports) await this.x.storage.local.remove("pending_reports").catch(() => {});
    await this.flushExtensionErrors().catch((e) => this.log(`extension errors: ${e?.message || e}`));
    return this.outbox.flush().catch((e) => this.log(`outbox: ${e?.message || e}`));
  }

  // ── permissions for the task's sites ──
  async missingDomains(job) {
    const origins = clientPermissionOriginsFor(job);
    if (!origins.length || await Promise.resolve(this.x.permissions.contains({ origins })).catch(() => false)) return [];
    const domains = job?.mixed && Array.isArray(job.client_domains) ? job.client_domains : (job?.domains || []);
    const hosts = [...new Set(origins.map((origin) => origin.replace(/^https?:\/\//, "").replace(/^\*\./, "").replace(/\/\*$/, "")))];
    return [{ domain: (hosts.length ? hosts : domains).join(", "), origins }];
  }
  /** Claim the newest unclaimed owner handover whose site belongs to this task's allowed host set. */
  async ownerHandoverForJob(job) {
    if (job?.program?.owner_handoff !== true || typeof this.mcp?.pending !== "function") return null;
    const handovers = this.mcp.pending();
    for (const handover of [...handovers].reverse()) {
      let origin;
      try { origin = new URL(handover.origin); } catch { continue; }
      if (!["http:", "https:"].includes(origin.protocol) || !hostAllowed(`${origin.protocol}//${origin.hostname}`, job.domains || [])
        || this.mcp.own?.(Number(handover.tab))) continue;
      const tab = await Promise.resolve(this.x.tabs.get(Number(handover.tab))).catch(() => null);
      if (!tab || !hostAllowed(tab.url || "", job.domains || [])) {
        if (this.mcp.revoke) await Promise.resolve(this.mcp.revoke(handover.id, tab ? "out_of_task_scope" : "tab_closed")).catch(() => {});
        continue;
      }
      return { id: handover.id, tab_id: Number(tab.id), origin: origin.origin };
    }
    return null;
  }
  /** The popup asked the browser (a user gesture) and got them: the badge goes back, the node asks the core to release the task. */
  async permissionsChanged() {
    // access to all sites given from the popup while nothing asked for it: the core releases every held task of this client
    if (!this.permission) { if (this.ws && this.welcomed) this.sendRaw(this.ws, { t: "granted", task_id: 0 }); return this.status(); }
    // the sites of an MCP session (ADR 137): nothing waits on the core — the owner's AI opens the session again
    if (this.permission.mcp) { if (await Promise.resolve(this.x.permissions.contains({ origins: this.permission.origins })).catch(() => false)) { this.permission = null; await this.x.storage.local.remove("permission"); await this.paint(); } return this.status(); }
    const ok = await Promise.resolve(this.x.permissions.contains({ origins: this.permission.origins })).catch(() => false);
    if (ok) {
      const task = this.permission.task_id;
      this.permission = null; await this.x.storage.local.remove("permission"); await this.paint();
      // the core held the task back until now: it may run at once (otherwise it waits out its pause)
      if (this.ws && this.welcomed && task) this.sendRaw(this.ws, { t: "granted", task_id: task });
    }
    return this.status();
  }

  // ── a run ──
  /** «Остановить» in the popup, the core closed the run, the run's time is out: its tabs are closed, a step that waits ends. */
  async abort(why, targetRun = this.run) {
    const run = targetRun; if (!run || run.abortWhy) return;
    run.abortWhy = why; this.log(`task ${run.job.task_id}: ${why}`);
    // A browser call that never answers must not keep the stopped run's slot (and with it every later job) until a restart.
    run.abandonTimer = setTimeout(() => {
      if (this.runs.get(Number(run.job.run_id)) !== run) return;
      this.log(`task ${run.job.task_id}: запуск не завершился после остановки — место освобождено`);
      this.runs.delete(Number(run.job.run_id));
      if (this.activeRunId === Number(run.job.run_id)) this.activeRunId = [...this.runs.keys()].at(-1) || null;
      clearInterval(run.watch); run.abandon?.(); this.paint();
    }, this.abortGraceMs);
    run.abandonTimer?.unref?.();
    run.ctrl.abort(why);
    run.interp?.abort(why);   // a loop of bookkeeping steps never waits on the page or the pacing: it stops at its next step
    await run.driver?.closeAll().catch(() => {});
  }

  async awaitUser(details = {}, run = this.run) {
    if (!run || run.abortWhy || run.awaitingPerson) throw new Error("запуск не может ждать действие человека");
    const tabId = Number(run.driver?.tabId);
    run.humanPauseId = (Number(run.humanPauseId) || 0) + 1;
    const prompt = { id: run.humanPauseId, task_id: Number(run.job.task_id), run_id: Number(run.job.run_id), tab_id: Number.isInteger(tabId) ? tabId : null,
      message: String(details.message || "Завершите действие на странице.").slice(0, 1000), highlight: String(details.highlight || "").slice(0, 500),
      expect: ["done", "text", "choice"].includes(details.expect) ? details.expect : "done", options: Array.isArray(details.options) ? details.options.slice(0, 10).map((v) => String(v).slice(0, 120)) : [],
      url: String(details.url || "").slice(0, 1000), step: details.step || null, history: [] };
    let resolve;
    const response = new Promise((r) => { resolve = r; });
    const timer = setTimeout(() => resolve({ status: "timeout" }), Math.max(1, Number(details.timeout) || 15) * 60000);
    const onAbort = () => resolve({ status: "aborted" });
    run.ctrl.signal.addEventListener("abort", onAbort, { once: true });
    run.awaitingPerson = prompt; run.resolveHuman = resolve; run.pageProbePaused = true;
    await Promise.resolve(run.driver?.highlight?.(prompt.highlight)).catch(() => false);
    const notificationId = `task-human-${run.job.run_id}`;
    run.humanNotificationId = notificationId;
    await this.x.storage.local.set({ [`task_human_${run.job.run_id}`]: prompt }).catch(() => {});
    if (prompt.tab_id != null) {
      await Promise.resolve(this.x.action?.setBadgeText?.({ text: "!", tabId: prompt.tab_id })).catch(() => {});
      await Promise.resolve(this.x.action?.setBadgeBackgroundColor?.({ color: "#d97706", tabId: prompt.tab_id })).catch(() => {});
    }
    await Promise.resolve(this.x.notifications?.create?.(notificationId, { type: "basic", iconUrl: this.x.runtime.getURL("icons/icon-128.png"), title: "Нужно ваше действие", message: prompt.message, priority: 2 })).catch(() => {});
    if (prompt.expect === "done" && prompt.tab_id != null) await openPanelForTab(this.x, prompt.tab_id, "owner-turn.html").catch(() => false);
    await this.paint();
    try { return await response; }
    finally {
      clearTimeout(timer);
      run.ctrl.signal.removeEventListener("abort", onAbort);
      await Promise.resolve(run.driver?.clearHighlight?.()).catch(() => {});
      if (this.runs.get(Number(run.job.run_id)) === run) { run.awaitingPerson = null; run.resolveHuman = null; run.pageProbePaused = false; }
      run.humanNotificationId = null;
      await this.x.storage.local.remove(`task_human_${run.job.run_id}`).catch(() => {});
      await Promise.resolve(this.x.notifications?.clear?.(notificationId)).catch(() => {});
      await this.paint();
    }
  }
  humanPrompt(tabId = null, runId = null) {
    const runs = [...this.runs.values()];
    return runs.find((run) => run.awaitingPerson && (runId == null || Number(run.job.run_id) === Number(runId))
      && (tabId == null || Number(run.awaitingPerson.tab_id) === Number(tabId)))?.awaitingPerson || null;
  }
  answerHuman(answer = {}, runId = null, expectedTabId = null) {
    const run = runId == null ? null : this.runs.get(Number(runId)), prompt = run?.awaitingPerson;
    if (!prompt || !run.resolveHuman) return { ok: false, message: "Сейчас задание не ждёт ответа." };
    if (expectedTabId != null && (!Number.isInteger(Number(expectedTabId)) || Number(prompt.tab_id) !== Number(expectedTabId)))
      return { ok: false, message: "Запрос относится к другой вкладке." };
    if (answer.action === "decision") { run.resolveHuman({ action: "decision", decision: answer.decision }); return { ok: true }; }
    if (answer.action === "not_ok") { run.resolveHuman({ action: "not_ok" }); return { ok: true }; }
    const value = answer.value;
    if (prompt.expect === "choice" && !prompt.options.includes(String(value))) return { ok: false, message: "Выберите один из предложенных вариантов." };
    if (prompt.expect === "text" && (typeof value !== "string" || !value.trim() || value.length > 1000)) return { ok: false, message: "Введите ответ до 1000 символов." };
    if (prompt.expect === "text" && sensitiveHumanText(value)) return { ok: false, message: "Пароли, данные карты и коды вводите только на странице; не отправляйте их в панель." };
    run.resolveHuman({ action: "done", value: prompt.expect === "done" ? true : String(value || "").slice(0, 1000),
      ...(answer.owner_turn ? { owner_turn: { ...answer.owner_turn, tab_id: prompt.tab_id } } : {}) });
    return { ok: true };
  }
  async humanChat(text, runId = null) {
    const run = runId == null ? null : this.runs.get(Number(runId)), prompt = run?.awaitingPerson, message = String(text || "").trim().slice(0, 1500);
    if (!run || !prompt || !message) return { ok: false, message: "Сейчас нет ожидающего задания." };
    if (sensitiveHumanText(message)) return { ok: false, message: "Пароли, данные карты и коды не отправляйте в чат. Введите их только на странице." };
    const image = await Promise.resolve(run.driver?.screenshotForPersona?.()).catch(() => null);
    const screenshot = image && image.byteLength <= 260000 ? `data:image/png;base64,${toBase64(image)}` : "";
    const stepPath = String(prompt.step?.path || prompt.step?.aiPath || "").slice(0, 500);
    const result = await this.ask("persona-reply", { mode: "human_panel", run_id: run.job.run_id, ...(run.job.attempt ? { attempt: run.job.attempt } : {}),
      persona_id: Number(run.job.params?.persona_id || run.job.params?.responsible_persona || run.job.responsible_persona || 0), url: prompt.url,
      item_key: `await_user:${run.job.run_id}:${stepPath}`, step_path: stepPath,
      text: `${message}\n\nКонтекст задания: ${String(run.job.goal || run.job.name || "").slice(0, 1000)}\nТекущий шаг: ${String(prompt.step?.op || "await_user")} — ${prompt.message}`,
      instruction: "Ответь человеку по контексту текущего задания. При необходимости верни в reply JSON с decision: continue, retry_step, skip_item, stop или set_variable и полями name/value. Пароли, номера карт и коды вводятся только на сайте. Не разрешай и не выполняй платёж или согласие.",
      history: (Array.isArray(prompt.history) ? prompt.history : []).slice(-12).map((entry) => ({ role: entry.role === "assistant" ? "assistant" : "user", text: String(entry.text || "").slice(0, 1000) })),
      item: { task_id: run.job.task_id, task: run.job.name, step: prompt.step, screenshot } }, 180000);
    if (this.runs.get(Number(run.job.run_id)) !== run || run.awaitingPerson?.id !== prompt.id) return { ok: false, stale: true, message: "Пауза уже завершена." };
    const reply = safeHumanReply(result?.reply || result?.reason || "Не удалось получить ответ личности.");
    prompt.history.push({ role: "user", text: message }, { role: "assistant", text: reply });
    let decision = result?.human_decision || null;
    if (!decision) { const found = reply.match(/\{\s*"decision"\s*:[\s\S]*?\}/u); if (found) { try { decision = JSON.parse(found[0]); } catch {} } }
    if (!decision || !["continue", "retry_step", "skip_item", "stop", "set_variable"].includes(decision.decision)) decision = null;
    if (decision?.decision === "set_variable" && (!/^[a-z][a-z0-9_.]{0,63}$/i.test(String(decision.name || "")) || /password|pass|secret|token|card|otp|code|парол|карт|код/i.test(String(decision.name)) || sensitiveHumanText(String(decision.value || "")))) decision = null;
    if (decision) this.answerHuman({ action: "decision", decision }, run.job.run_id);
    return { ok: true, reply, decision, prompt };
  }

  async execute(job) {
    this.pendingRuns++;
    // Firefox MV3 event pages are suspended after ~30 s without extension API calls; a step's human pause (Crewell card
    // 35–90 s) let the page sleep, and the restarted page's load() closed the task tab: «вкладку задания закрыли в браузере»
    // (Gloap tasks 334/341, 15.11.2026). A cheap API call every 15 s keeps the page alive for the whole run, as in gloap.mjs.
    const keepAlive = setInterval(() => { Promise.resolve(this.x.runtime?.getPlatformInfo?.()).catch(() => {}); }, 15000);
    const work = () => {
      let abandon;
      const abandoned = new Promise((resolve) => { abandon = () => resolve(null); });
      return Promise.race([this.executeUnlocked(job, abandon), abandoned]);
    };
    try { return await (this.browserMutex ? this.browserMutex.runShared(work) : work()); }
    finally { clearInterval(keepAlive); this.pendingRuns = Math.max(0, this.pendingRuns - 1); this.paint(); }
  }

  async executeUnlocked(job, abandon = null) {
    const ctrl = new AbortController();
    const run = { job, ctrl, abortWhy: null, driver: null, interp: null, adoptedTabId: null, abandon };
    this.runs.set(Number(job.run_id), run); this.activeRunId = Number(job.run_id);
    const leftoverTabs = (await this.x.storage.local.get("task_tabs").catch(() => ({}))).task_tabs;
    const staleTabs = staleExtensionTaskTabIds(leftoverTabs, this.now());
    for (const id of staleTabs) await Promise.resolve(this.x.tabs.remove(id)).catch(() => {});
    if (staleTabs.length) await this.x.storage.local.set({ task_tabs: leftoverTabs.filter((row) => !staleTabs.includes(row?.id)) }).catch(() => {});
    this.paint();
    const report = { run_id: job.run_id, status: "ok", log: [] };
    // «Ключи доступа» never leave the browser in the clear: the report and the console lines are blanked out
    const redact = makeRedactor(job.secrets);
    const test = job.type === "test";
    // the attempt the core gave this browser (ADR 110): every call carries it, the core refuses another one
    const at = job.attempt ? { attempt: job.attempt } : {};
    const outbox = this.outbox.forRun(job);
    const journal = test || ["author", "verify"].includes(job.type) ? null : { intent: outbox.intent, done: outbox.done, sent: (e) => outbox.sent(redact(e)) };
    const extTaskPost = async (route, body, timeoutMs = 10000) => {
      const token = this.token;
      if (!token) return { error: "Браузер расширения отключён." };
      const { status, data } = await this.coreJson("POST", `/api/ext/automation/${Number(job.task_id)}/${route}`, { run_id: Number(job.run_id), ...at, ...body }, token, timeoutMs);
      if (status !== 200 || data?.error || data?.ok === false) return { error: String(data?.message || data?.error || `Ошибка сервера (${status || "сеть"}).`).slice(0, 500) };
      return data;
    };
    const api = {
      decide: (item, dry) => this.ask("decide", { run_id: job.run_id, ...at, item, dry }),
      ai: (body) => this.ask("ai", { run_id: job.run_id, ...at, ...body }),
      aiFillForm: (body) => this.ask("ai-fill-form", { run_id: job.run_id, ...at, ...body }),
      classify: (body) => this.call("classify", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 20000 }),
      personaReply: (body) => this.ask("persona-reply", { run_id: job.run_id, ...at, ...body }, 180000),
      awaitUser: (body) => this.awaitUser(body, run),
      email: (body) => this.call("email", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 120000 }),
      youtube: (body) => this.call("youtube", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 120000 }),
      redditFeed: (body) => extTaskPost("reddit-feed", body),
      file: (body) => this.call("file", { run_id: job.run_id, ...at, ...body }),
      uploadFile: (body) => this.call("upload-file", { run_id: job.run_id, ...at, ...body }, { timeoutMs: body?.source_url ? 180000 : 60000 }),
      audienceRows: (body) => extTaskPost("audience-rows", body),
      audienceRowStatus: (body) => extTaskPost("audience-row-status", body),
      emailConfirm: (body) => extTaskPost("email-confirm", body),
      awaitEmail: (body) => extTaskPost("await-email", body),
      stripeSecretTransfer: (value) => extTaskPost("stripe-secret-transfer", { value }, 45000),
      stripeSetupDeviation: () => extTaskPost("stripe-deviation", {}),
      ownerHandoffNotice: (body) => extTaskPost("owner-handoff", body),
      phonePublish: (body) => this.call("phone-publish", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 30000 }),
      phonePublishStatus: (jobId) => this.call("phone-publish-status", { run_id: job.run_id, ...at, job_id: jobId }, { timeoutMs: 30000 }),
      permit: (key, action_id, op) => this.call("permit", { run_id: job.run_id, ...at, key, action_id, ...(op === "phone_publish" ? { op } : {}) }, { timeoutMs: 30000 }),
      alive: test ? () => this.call("alive", { run_id: job.run_id, ...at }, { timeoutMs: 15000 }) : null,
    };
    const progress = test ? null : (p) => this.call("progress", { run_id: job.run_id, ...at, ...p }, { timeoutMs: 10000 });
    const startedAt = this.now(); const maxMs = Math.max(10, Number(job.max_minutes) || 180) * this.minuteMs;
    let heartbeatInFlight = false, pageProbeInFlight = false, lastPageProbeAt = 0, lastWatchAt = this.now(), seenAnswerAt = 0, restBeatInFlight = false, lastRestBeatAt = 0;
    const alive = () => this.runs.get(Number(job.run_id)) === run && !run.abortWhy;
    const watch = setInterval(async () => {
      if (run.abortWhy) return;
      const sinceWatch = this.now() - lastWatchAt; lastWatchAt = this.now();
      // the computer slept: the page gets one period to wake before it is asked anything
      if (sinceWatch > this.aliveMs + 60000) lastPageProbeAt = this.now();
      // The page is left alone while a person or the model works, yet the run is alive: without this the core took every wait
      // longer than 5 minutes for a dead page and closed the run under the person (T60, runs 36094/36103, 24.11.2026).
      if (run.driver && run.pageProbePaused && !restBeatInFlight && this.now() - lastRestBeatAt >= this.pageHealthMs) {
        restBeatInFlight = true; lastRestBeatAt = this.now();
        Promise.resolve().then(async () => {
          if (!(await run.driver.tabAlive()) || !alive()) return;
          await this.reportHealth("browser_seen");
          if (run.awaitingPerson && progress && run.interp?.where && alive()) await progress({ ...run.interp.where });
        }).catch(() => {}).finally(() => { restBeatInFlight = false; });
      }
      // the steps' own page calls were answered since the last beat: the page is alive, no probe is needed to say so
      if (run.driver && !run.pageProbePaused && run.driver.pageAnsweredAt > seenAnswerAt && this.now() - lastPageProbeAt >= this.pageHealthMs) {
        seenAnswerAt = run.driver.pageAnsweredAt; lastPageProbeAt = this.now();
        this.reportHealth("browser_seen").catch(() => {});
      }
      if (this.now() - startedAt > maxMs) { await this.abort(`запуск шёл дольше ${Math.round(maxMs / this.minuteMs)} мин и остановлен`, run); return; }
      if (run.driver && !run.pageProbePaused && !pageProbeInFlight && !run.driver.pageCalls && this.now() - lastPageProbeAt >= this.pageHealthMs) {
        pageProbeInFlight = true; lastPageProbeAt = this.now();
        Promise.resolve().then(async () => {
          const responsive = await run.driver.pageHeartbeat();
          if (responsive && this.runs.get(Number(job.run_id)) === run && !run.abortWhy) await this.reportHealth("browser_seen");
        }).catch((error) => {
          if (this.runs.get(Number(job.run_id)) === run && !run.abortWhy) {
            if (!run.driver.navigated) {
              // no page was opened yet (Crewell is still posting its status to a slow Gloap webhook): nothing to lose, the
              // next page call opens a fresh tab — never abort the run here (Firefox device 13, task 348, 15.11.2026)
              this.log(`task ${job.task_id}: вкладка задания пропала до первой страницы — будет открыта заново (${error?.message || error})`);
              run.driver.own?.delete?.(run.driver.tabId); run.driver.tabId = null;
            } else if (error?.code === "PAGE_RECOVERED" && run.driver.recoveredTabId === run.driver.tabId) {
              this.log(`task ${job.task_id}: проверка страницы восстановила вкладку задания`);
            } else {
              run.retryOnPageFailure = true;
              this.abort(`браузер не отвечает — ${error?.message || "страница задания не восстановилась"}`, run).catch(() => {});
            }
          }
        }).finally(() => { pageProbeInFlight = false; });
      }
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      try {
        const gone = await this.call("heartbeat", { run_id: job.run_id, ...at }, { timeoutMs: 15000 }).then(() => false).catch((e) => / → (403|409) /.test(`${e?.message || e}`));
        if (gone) await this.abort("запуск закрыт на сервере", run);
      } finally { heartbeatInFlight = false; }
    }, this.aliveMs);
    run.watch = watch;
    let interp = null, closedByCore = false, emptyDataSteps = [];
    try {
      if (job.type === "verify" && !job.publication_audit) {
        const error = new Error("рантайм устарел: расширение не получило данные проверки публикаций");
        error.code = "RUNTIME_OUTDATED"; throw error;
      }
      if (job.type === "auth_recheck" && (!job.read_only || !verifyReadOnlyProgram(job.program))) {
        const error = new Error("недопустимый сценарий повторной проверки входа"); error.code = "VERIFY_READ_ONLY_INVALID"; throw error;
      }
      const missing = await this.missingDomains(job);
      if (missing.length) {
        this.permission = { task_id: job.task_id, task: job.name || "", domains: missing.map((m) => m.domain), origins: missing.flatMap((m) => m.origins) };
        await this.x.storage.local.set({ permission: this.permission });
        // permission: the core holds the task back until the client grants the sites (it is told once) — a plain retry made
        // the core, the node and the browser go round claim → fail → report as fast as the network allowed
        Object.assign(report, { status: "failed", error: `Разрешите расширению доступ к сайтам задания: ${this.permission.domains.join(", ")}`, environment: true, retry: true, permission: this.permission.domains });
        return;
      }
      const why = job.publication_audit ? null : incompatible(job.program, job);
      if (why) throw new FatalError(why);
      const human = new Human({ fast: this.fastPacing, signal: ctrl.signal });
      const handover = await this.ownerHandoverForJob(job);
      run.adoptedTabId = handover?.tab_id ?? null;
      const driver = run.driver = new WebExtDriver({ ext: this.x, human, fetch: this.fetch, signal: ctrl.signal, setupMaster: job.params?.setup_master || null, noPost: job.type === "author" || job.type === "test" || job.type === "verify" || !!job.read_only, uploadFile: api.uploadFile,
        onPermission: async (permission) => {
          this.permission = { task_id: job.task_id, task: job.name || "", ...permission };
          await this.x.storage.local.set({ permission: this.permission });
          Object.assign(report, { status: "failed", environment: true, retry: true, permission: permission.domains,
            error: `Разрешите расширению доступ к сайтам задания: ${permission.domains.join(", ")}` });
          await this.paint();
        } });
      // the run's own tab is created at its first page (driver.goto → openAt), never as an empty about:blank up front
      if (handover) await driver.open(handover.tab_id);
      driver.onTab = async (id, metrics, openedAt) => {
        run.taskTabsWrite = this.updateTaskTabs((tabs) => [...tabs.filter((row) => row?.id !== id), { id, run_id: Number(job.run_id), provenance: "extension", opened_at: new Date(openedAt || this.now()).toISOString() }], metrics);
        await run.taskTabsWrite.catch(() => {}); this.paint();
      };
      driver.onTabRemoved = async (id, metrics) => {
        run.taskTabsWrite = this.updateTaskTabs((tabs) => tabs.filter((row) => row?.id !== id), metrics);
        await run.taskTabsWrite.catch(() => {});
      };
      if (handover) {
        await this.mcp.revoke(handover.id, "automation_task_claimed");
        this.log(`task ${job.task_id}: использую переданную владельцем вкладку ${handover.origin}`);
      }
      if (handover) await this.updateTaskTabs((tabs) => [...tabs.filter((row) => row?.id !== driver.tabId), { id: driver.tabId, run_id: Number(job.run_id), provenance: "adopted" }]);
      this.paint();
        if (job.publication_audit) {
          // ADR 480: the owner's task browser performs only the verifier's GET/navigation and DOM reads.
          const readerDriver = createPublicationAuditReader(driver);
          report.publication_audit_result = { status: "ok", ...(await readPublicationProfile(readerDriver, job.publication_audit)) };
        } else if (job.type === "author") {
        // the AI writes the scenario here, on the client's own pages (his logins): the same loop as on our node
        interp = await authorScenario({
          job, url: () => driver.url(), goto: (u) => driver.goto(u, { timeout: 45000 }), snapshot: () => driver.snapshot(),
          author: (body) => report.permission ? Promise.resolve({ status: "impossible", message: report.error }) : this.ask("author", { ...body, ...at }, 150000),
          interpreter: ({ job: j, program, dry, explore, itemLimit }) => (run.interp = explore
            ? new Interpreter({ driver, job: j, api: { decide: async () => ({ action: "skip" }), youtube: api.youtube }, human, dry: true, explore: true, log: () => {} })
            : new Interpreter({ driver, job: j, program, api, human, dry, itemLimit, log: (r) => this.log(`  dry: ${r.m}`) })),
          hostAllowed, read: (ms) => human.read(ms), sleep: (ms) => human.wait(ms), log: (m) => this.log(`  ${m}`),
        });
        if (!interp) closedByCore = !report.permission;   // need_auth / impossible: the core closed the run itself
        return;
      }
      const extensions = createRegistrationSteps({ vault: this.vault, driver, job, ownerHandoff: {
        begin: async (details) => {
          const handoffId = await this.beginOwnerHandoff(details, run);
          if (!Number(job.params?.audience_id) || !Number(details.contact_id)) return;
          try {
            const notice = await api.ownerHandoffNotice({ handoff_id: handoffId, contact_id: details.contact_id, generation: details.generation, step_path: details.step_path, site: details.site,
              owner_actions: details.owner_actions, filled: details.filled });
            if (notice?.error) this.log("  Не удалось отправить уведомление владельцу.");
          } catch { this.log("  Не удалось отправить уведомление владельцу."); }
        }, action: () => this.ownerHandoffAction(run), ownerTurn: () => run.ownerHandoff?.owner_turn || null, end: () => this.endOwnerHandoff(run),
      } });
      interp = run.interp = new Interpreter({ driver, job, api, extensions, journal, human, progress, dry: test || !!job.read_only, readOnly: !!job.read_only, test, blockTest: (test && !!job.block_test) || !!job.read_only, itemLimit: test ? Math.max(1, Math.min(10, Number(job.test_limit) || 5)) : null, place: "client_browser", log: (r) => this.log(`  ${r.m}`) });
      let activeStep = null;
      const originalStep = interp.step.bind(interp);
      interp.step = async (sourceStep, ...args) => {
        const previousStep = activeStep;
        activeStep = sourceStep;
        const wasPaused = run.pageProbePaused;
        run.pageProbePaused = wasPaused || PAGE_PROBE_PAUSE_OPS.has(sourceStep?.op);
        try { return await originalStep(sourceStep, ...args); }
        finally { activeStep = previousStep; run.pageProbePaused = wasPaused; }
      };
      const observeEmptyData = (op, value, fields) => {
        if (!activeStep || activeStep.op !== op || interp.where?.item != null) return;
        const observation = emptyDataObservation({ ...activeStep, fields: activeStep.fields || fields || {} }, value, interp.currentStep?.path);
        if (!observation) return;
        const key = `${observation.step}|${observation.op}|${observation.reason}`;
        if (!emptyDataSteps.some((row) => `${row.step}|${row.op}|${row.reason}` === key)) emptyDataSteps.push(observation);
      };
      const extractList = driver.extractList.bind(driver);
      driver.extractList = async (arg) => {
        const rows = await extractList(arg);
        observeEmptyData("extract_list", rows, arg?.fields);
        return rows;
      };
      const extract = driver.extract.bind(driver);
      driver.extract = async (fields) => {
        const value = await extract(fields);
        observeEmptyData("extract", value, fields);
        return value;
      };
      const start = job.program?.start_url || (Array.isArray(job.targets)
        ? job.targets.find((target) => typeof target === "string" && /^https?:\/\//i.test(target)) : null);
      // A resumed segment gets a new extension tab. Preserve a page already handed to us, but load the task's
      // start page when that tab is still blank (the server segment had no page to hand over).
      const currentUrl = job.resume ? await driver.url().catch(() => "") : "";
      const resumedTabIsBlank = job.resume && (!/^https?:\/\//i.test(currentUrl) || currentUrl === "about:blank");
      if (!job.publication_audit && start && (!job.resume || resumedTabIsBlank)) { await driver.goto(start, { timeout: 45000 }); await human.read(2000); }
      if (!job.publication_audit) {
        if (job.type === "send") await interp.sendApproved(job.approved);
        else await interp.run(job.program?.steps || []);
      }
    } catch (e) {
      if (e?.code === "TEST_REACHED") report.test_reached = true;
      else if (e?.code === "PAGE_RECOVERED" && !test && interp?.saved?.length) {
        // Preserve items the core already saved. A later page command may be uncertain, so stop this partial run with a
        // warning instead of retrying the item or blaming/restarting the healthy extension.
        report.status = "ok"; report.error = null; report.warnings = [
          ...(report.warnings || []),
          "Задание завершено частично: вкладка сайта не ответила после повтора и была перезагружена. Уже сохранённые результаты оставлены; остальные элементы не обработаны.",
        ];
      }
      // ADR 136: the next step is the server's — the core takes the state and hands the rest of the run there
      else if (e?.code === "HANDOVER" && interp && !run.abortWhy) { report.status = "handover"; report.handover = interp.handoverState(e); }
      else if (e?.code === "OWNER_QUESTION" && interp && !run.abortWhy) {
        report.status = "awaiting_owner";
        report.owner_question = { question: e.question, options: e.options, answer_type: e.answer_type, into: e.into, step_path: e.step_path,
          continuation: { where: run.job.place === "client_browser" ? "client_browser" : "server", op: "ask_owner", path: e.path, state: e.state } };
      }
      else if (e?.code === "STOP_RUN") { report.status = e.mode === "login" ? "auth_required" : e.mode === "error" ? "failed" : "ok"; report.error = e.mode === "ok" ? null : e.message; report.fatal = e.mode === "error"; }
      else if (run.abortWhy) {
        report.status = "failed"; report.error = run.abortWhy; report.environment = true;
        if (run.retryOnPageFailure) { report.retry = true; report.retry_at = new Date(this.now() + 10 * this.minuteMs).toISOString(); }
      }
      else {
        report.status = e?.code === "AUTH_REQUIRED" ? "auth_required" : "failed";
        report.error = `${e?.message || e}`.slice(0, 1500);
        // a key the API refused (401 / 403): not repaired and not retried — the core stops the task until the key is changed
        report.fatal = e?.code === "FATAL" || e?.code === "API_AUTH"; report.api_auth = e?.code === "API_AUTH";
        if (report.status === "failed") report.error_code = `${e?.code || "STEP_FAILED"}`.slice(0, 80);
        report.retry = ["RUNTIME_PAUSED", "RUNTIME_STOPPING"].includes(e?.code);
        if (e?.retry) { report.retry = true; report.retry_at = new Date(this.now() + 10 * this.minuteMs).toISOString(); }
        report.environment = ["ENVIRONMENT", "RUNTIME_STOPPING", "AUTH_CHECK_TRANSIENT", "VERIFY_READ_ONLY_INVALID"].includes(e?.code) || /net::ERR_|Failed to fetch|NetworkError/i.test(report.error);
      }
      if (job.type === "auth_recheck" && report.status === "auth_required" && run.driver) {
        const image = await run.driver.screenshot(null).catch(() => null);
        if (image && image.byteLength <= 260000) report.auth_screenshot = { mime: "image/png", data: toBase64(image) };
      }
      const currentItem = interp?.vars?.item;
      if (!test && !run.abortWhy && ["failed", "auth_required"].includes(report.status) && programUses(job.program, "audience_row_status")
        && Number(currentItem?.contact_id || currentItem?.id) > 0) {
        await api.audienceRowStatus({ contact_id: Number(currentItem.contact_id || currentItem.id), generation: Number(currentItem.audience_generation) || 1,
          status: "failed", reason: redact(report.error || report.status).slice(0, 500), step_path: "extension:auto-failure" }).catch(() => {});
      }
      const templateStepFailed = e?.code !== "STOP_RUN" || e?.mode === "error";
      const failedStep = interp?.failureStep || interp?.currentStep;
      if (report.status === "failed" && !report.environment && !report.api_auth && templateStepFailed && failedStep?.template?.slug) {
        const pageSnapshot = interp.driver?.snapshot ? await interp.driver.snapshot().catch(() => null) : null;
        report.failure_context = clipJson(redact({ step: failedStep, code: `${e?.code === "STOP_RUN" ? "STEP_FAILED" : (e?.code || "STEP_FAILED")}`,
          snapshot: pageSnapshot }), 9000);
      }
      this.log(redact(`task ${job.task_id} ${report.status}: ${report.error || ""}`));
    } finally {
      clearInterval(watch);
      const handover = report.status === "handover";
      if (emptyDataSteps.length) report.empty_data_steps = emptyDataSteps;
      if (interp && test && !handover) report.test = await testReport(interp, api).catch((e) => ({ error: `${e?.message || e}` }));
      // every element the core allowed gets its outcome in the report (an interrupted submit: «unknown»); a run handed over
      // keeps them open: its next part records them (ADR 136)
      if (interp && !handover) await interp.settle().catch((e) => this.log(`settle: ${e?.message || e}`));
      if (interp) Object.assign(report, { step_ms: interp.stepMs, completed_step_paths: interp.completedStepPaths || [], state: interp.kept, crewell_diagnostics: interp.kept.crewell_diagnostics || null, events_done: interp.eventsDone, saved: interp.saved, sent: interp.sent, found: interp.found, decided: interp.decided, seen_before: interp.seenBefore, over_limit: interp.overLimit, actions: interp.actions, uploads: interp.uploads || [], files: interp.files || [], notes: interp.notes, agents: interp.agents, sources: interp.sourcesReport?.() || [], collection_steps: interp.collectionJournal || [], pages_used: interp.collectionPagesUsed || 0, log: interp.rows || [], ...(interp.warnings?.length ? { warnings: [...(report.warnings || []), ...interp.warnings] } : {}) });
      await run.driver?.closeAll().catch(() => {});
      await run.taskTabsWrite?.catch(() => {});
      await this.updateTaskTabs((tabs) => {
        const remaining = tabs.filter((row) => Number(row?.run_id) !== Number(job.run_id));
        if (Number.isInteger(run.driver?.recoveredTabId)) remaining.push({ ...recoveredTaskTabRecord(run.driver.recoveredTabId, run.adoptedTabId, this.now()), run_id: Number(job.run_id) });
        return remaining;
      }).catch(() => {});
      clearTimeout(run.abandonTimer);
      if (this.runs.get(Number(job.run_id)) === run) this.runs.delete(Number(job.run_id));
      if (this.activeRunId === Number(job.run_id)) this.activeRunId = [...this.runs.keys()].at(-1) || null;
      if (["failed", "auth_required"].includes(report.status) && !report.permission) await this.setBadgeError(redact(report.error || report.status), { source: "task", task_id: job.task_id, run_id: job.run_id });
      else if (report.status === "ok") await this.clearBadgeError();
      this.paint();
      // in storage.local first, delivered now or after the next reconnect — a lost connection never loses the report (ADR 110)
      if (!closedByCore) await outbox.report(fitReport(redact(report))).catch((e) => this.log(`report kept: ${e?.message || e}`));
    }
    return redact(report);
  }
}

/** What a test run found (as on the node); the screenshot only if the task tab happens to be on screen. */
async function testReport(interp, api) {
  const blockTest = !!interp.blockTest;
  const vars = {};
  for (const [k, v] of Object.entries(interp.vars)) if (!["params", "targets", "events", "today"].includes(k)) vars[k] = blockTest ? blockPreview(v) : preview(v);
  const d = interp.driver;
  const out = { trace: blockTest ? blockPreview(interp.trace || []) : (interp.trace || []), vars, saved: interp.saved.length, saved_items: interp.saved.slice(0, 20).map((x) => preview({ key: x.key, ...x.data })), reached: false,
    url: await d.url().catch(() => ""), title: await d.title().catch(() => "") };
  if (blockTest) { out.block_test = true; out.card_reads = blockPreview(interp.cardReads); out.would = blockPreview(interp.would); }
  else try { const buf = await d.screenshot(null); const r = await api.file({ name: "test.png", mime: "image/png", data: toBase64(buf) }); out.shot = r?.url || ""; } catch (e) { }
  return out;
}

/** A report must fit into one frame: the log is cut first, then the saved items (a note says so). */
export function fitReport(report) {
  let r = report;
  const size = (x) => frameBytes({ t: "call", id: 0, method: "report", body: x });
  if (size(r) <= MAX_FRAME) return r;
  r = { ...r, log: (r.log || []).slice(-100) };
  if (size(r) <= MAX_FRAME) return r;
  const saved = [...(r.saved || [])]; let cut = 0;
  while (saved.length && size({ ...r, saved }) > MAX_FRAME) { saved.pop(); cut += 1; }
  r = { ...r, saved, notes: [...(r.notes || []), `браузер не передал ${cut} сохранённых элементов: отчёт больше 2 МБ`] };
  // still too big without any saved item: only the bulky parts go (notes, the test's screenshots, timings); what the
  // core acts on stays — sent (never answer twice), events_done (never close an event not handled), state, decided…
  if (size(r) > MAX_FRAME) {
    const keep = ["run_id", "status", "error", "fatal", "api_auth", "environment", "retry", "failure_context", "found", "actions", "sent", "uploads", "events_done", "state", "decided", "seen_before", "over_limit", "sources", "test_reached", "handover", "warnings"];
    r = Object.fromEntries(keep.filter((k) => k in r).map((k) => [k, r[k]]));
    Object.assign(r, { saved: [], log: [], notes: ["отчёт браузера больше 2 МБ: переданы только итог и служебные поля"] });
  }
  // even that is too big (a huge state): the run is reported failed without the state, so nothing is taken as done by mistake
  if (size(r) > MAX_FRAME) {
    const { state, handover, ...rest } = r;
    r = { ...rest, status: "failed", error: handover ? "состояние запуска больше 2 МБ — браузер не может передать его серверу для продолжения (ADR 136): уменьшите списки в сценарии" : "память задания больше 2 МБ — браузер не может её передать", environment: true, retry: false };
  }
  return r;
}
