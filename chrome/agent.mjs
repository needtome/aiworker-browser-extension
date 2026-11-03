// The extension's agent (ADR 098, stage 5; protocol: docs/ext-protocol.md): the device token, pairing with the core, the
// WebSocket to the assigned node, one job at a time run by the shared interpreter (runtime/shared/program) with the
// WebExtension page driver, the core's API proxied over «call» frames, the 30 s alive watchdog and the run's max_minutes,
// and one report at the end — the same report the node's AutomationManager sends (runtime/webhub/src/automation.mjs).
//
// What leaves the browser: the device token (to the core and the node), the results of the program's steps (what it
// extracted, what it saved, the log) — never cookies, passwords or the pages themselves. Everything the agent needs from
// the outside is injected (ext, fetch, WebSocket, timings), so the tests run it in node with fakes.

import { Interpreter } from "./program/interpreter.mjs";
import { preview, blockPreview, toBase64, hostAllowed, makeRedactor, clipJson } from "./program/values.mjs";
import { authorScenario } from "./program/author.mjs";
import { FatalError } from "./program/errors.mjs";
import { bound, placeName, walkPlaces } from "./program/places.mjs";
import { Outbox, StorageStore } from "./program/outbox.mjs";
import { WebExtDriver, Human, PW_ONLY } from "./driver-webext.mjs";
import { McpSessions } from "./mcp.mjs";
import { createRegistrationSteps } from "./registration-steps.mjs";
import { UnpackedSelfUpdater } from "./self-update.mjs";
import { CORE_URL, DEV } from "./config.mjs";

const BACKOFF = [2000, 4000, 8000, 16000, 32000, 60000];
const MAX_BACKOFF_MS = 60000, SOCKET_STALE_MS = 50000;
const ENTRY_TIMEOUT_MS = 3500, CORE_RECHECK_MS = 10 * 60 * 1000;
const XPATH = /^(xpath=|\/\/)/;
// steps a browser cannot run honestly (DRIVER.md «нет»): the server never sends them; refused here as well
const NO_STEPS = new Set(["tg_join", "tg_fetch", "tg_search", "tg_send", "tg_discover", "add_target", "audience_fetch"]);
function programUses(program, op) {
  const blocks = ["steps", "then", "else", "catch"];
  const walk = (steps) => Array.isArray(steps) && steps.some((step) => step && typeof step === "object"
    && (step.op === op || blocks.some((key) => walk(step[key]))));
  return walk(program?.steps) || Object.values(program?.procedures || {}).some(walk);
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
function badgeErrorText(value) {
  return `${value ?? ""}`.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/\b(?:Bearer\s+)[^\s,;]+/gi, "Bearer [скрыто]")
    .replace(/\b(wkd|aiwi)_[A-Za-z0-9_-]{4,}\b/gi, "[скрыто]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/gi, "[скрыто]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/gi, "[скрыто]")
    .replace(/\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, "[скрыто]")
    .replace(/\b(password|passwd|token|secret|api[_-]?key)(\s*[:=]\s*)[^\s,;]+/gi, "$1$2[скрыто]")
    .replace(/\b(?:https?|wss?):\/\/[^\s<>\"']+/gi, "[ссылка]")
    .slice(0, 120);
}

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
  let text = "", color = "#64748b", title = "AI Worker — подключено и простаивает";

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
  } else if (st.owner_handoff) {
    text = "!"; color = "#d97706";
    title = `Завершите регистрацию на ${st.owner_handoff.site || "сайте"}`;
  } else if (st.badge_error) {
    text = "ERR"; color = "#dc2626";
    title = `AI Worker — ошибка: ${badgeErrorText(st.badge_error) || "выполнение завершилось с ошибкой"}`;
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
    this.aliveMs = deps.aliveMs || 30000; this.backoff = deps.backoff || BACKOFF; this.callTimeoutMs = deps.callTimeoutMs || 150000;
    this.fastPacing = !!deps.fastPacing; this.minuteMs = deps.minuteMs || 60000; this.logFn = deps.log || (() => {});
    // browser timers throw «Illegal invocation» when called as a method of another object: always call them unbound
    this.setTimer = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)); this.clearTimer = deps.clearTimeout || ((id) => clearTimeout(id)); this.now = deps.now || (() => Date.now()); this.random = deps.random || (() => Math.random());
    this.entryTimeoutMs = deps.entryTimeoutMs ?? ENTRY_TIMEOUT_MS; this.coreRecheckMs = deps.coreRecheckMs ?? CORE_RECHECK_MS;
    this.token = null; this.device = null; this.browserName = ""; this.entry = null; this.entries = []; this.lastGoodEntry = null; this.entryQueue = []; this.permission = null; this.lastError = "";
    this.badgeError = ""; this.badgeErrorWrite = Promise.resolve(); this.badgeTabIds = new Set(); this.badgePaintQueue = Promise.resolve();
    this.ws = null; this.conn = "offline"; this.welcomed = false; this.attempt = 0; this.retryTimer = null; this.retryDueAt = null;
    this.entryTimer = null; this.coreRecheckTimer = null; this.primaryEntryUrl = null; this.primaryFailures = 0; this.socketOpenedAt = 0; this.lastActivityAt = 0; this.redirecting = false;
    this.connecting = false; this.connectingAt = null; this.connectGeneration = 0;
    this.transportEvents = []; this.transportWrite = Promise.resolve(); this.lastClose = null; this.transportLastError = "";
    this.health = { browser_seen_at: null, service_worker_alive_at: null, transport_connected_at: null };
    this.calls = new Map(); this.nextId = 1; this.sentAt = []; this.run = null; this.ownerOperations = 0; this.loaded = null; this.listeners = new Set();
    // Pairing operations can outlive the credentials they started with. Fence those continuations from newer state.
    this.pairingGeneration = 0; this.pairingStateRevision = 0; this.pairingInProgress = null;
    this.version = this.x?.runtime?.getManifest?.().version || "0.0.0"; this.browser = detectBrowser(this.x);
    this.confirmations = deps.mcp?.confirmations || null;
    this.vault = deps.mcp?.vault || null;
    this.ownerNotificationId = null;
    // ADR 110: the report and every «sent / not sent / unknown» wait in storage.local until the core confirms them — the
    // same outbox the node keeps on its disk; delivered over the node («call» frames), repeated after every reconnect
    this.outbox = deps.outbox || new Outbox({ store: new StorageStore(this.x?.storage?.local), log: (m) => this.log(`outbox: ${m}`),
      // the task goes with the body: the node relays a kept record also when it no longer holds the run for this browser
      post: (route, body) => this.call(route.split("/").pop(), { ...(route.endsWith("/report") ? fitReport(body) : body), task_id: Number(route.split("/")[2]) || 0 }, { timeoutMs: 60000 }) });
// ADR 137: manual MCP sessions of the owner's AI, each in its own window or handed-over tab; operations come as {t:"mcp"} frames
    this.mcp = new McpSessions({ ext: this.x, call: (m, b, o) => this.call(m, b, o), log: (m) => this.log(m), changed: () => this.paint(), dev: this.dev, ...(deps.mcp || {}),
      onOutcome: (failure) => failure ? this.setBadgeError(failure) : this.clearBadgeError() });
    this.mcp.onPermission = (p) => { this.permission = { task_id: 0, task: "", mcp: true, ...p }; Promise.resolve(this.x.storage.local.set({ permission: this.permission })).catch(() => {}); this.paint(); };
    this.selfUpdater = deps.selfUpdater || new UnpackedSelfUpdater({ ext: this.x, fetch: this.fetch, now: this.now,
      isBusy: () => this.selfUpdateBusy(), reportUpdated: (details) => this.reportHealth("self_updated", details),
      log: (m) => this.log(m), changed: () => this.paint() });
    this.x.tabs?.onUpdated?.addListener?.((_id, change) => { if (change?.status === "complete") this.paint(); });
    this.x.tabs?.onRemoved?.addListener?.(() => this.paint());
    this.x.notifications?.onClicked?.addListener?.((id) => {
      if (id === this.ownerNotificationId) this.focusOwnerTaskTab().catch(() => {});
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
      const s = await this.x.storage.local.get(["token", "device", "browser_name", "entry", "entries", "last_good_entry", "permission", "task_tabs", "badge_tabs", "badge_error", "health", "transport_events", "transport_last_close", "transport_last_error"]);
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
        this.badgeError = badgeErrorText(s.badge_error || "");
        this.badgeTabIds = new Set((Array.isArray(s.badge_tabs) ? s.badge_tabs : []).filter((id) => Number.isInteger(id) && id >= 0));
      }
      // a service worker stopped in the middle of a run left its tabs behind: they belong to no run now
      for (const id of s.task_tabs || []) await Promise.resolve(this.x.tabs.remove(id)).catch(() => {});
      if ((s.task_tabs || []).length) await this.x.storage.local.remove("task_tabs");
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
    this.reportHealth("service_worker_alive").catch(() => {});
    const now = this.now(), ws = this.ws, open = !!ws && ws.readyState === (this.WS.OPEN ?? 1), age = now - (this.welcomed ? this.lastActivityAt : this.socketOpenedAt);
    const stale = !!ws && (!open || (!this.welcomed && age > this.entryTimeoutMs) || (this.welcomed && age > SOCKET_STALE_MS));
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

  status() {
    return { paired: !!this.token, device: this.device, browser_name: this.browserName, conn: this.conn, health: { ...this.health, transport: { connected: this.conn === "connected", entry: this.currentEntry?.name || this.currentEntry?.url || null, last_at: this.health.transport_connected_at } }, transport_snapshot: this.transportSnapshot(), running: this.run ? { name: this.run.job.name || `задание ${this.run.job.task_id}`, account_name: this.run.job.account_name || "", task_id: this.run.job.task_id, scheduled: !!this.run.job.scheduled } : null,
      permission: this.permission, error: this.lastError, badge_error: this.badgeError, owner_handoff: this.run?.ownerHandoff ? { ...this.run.ownerHandoff } : null, version: this.version, browser: this.browser, mcp: this.mcp.status(), mcp_sessions: this.mcp.statuses(), mcp_session_cap: this.mcp.cap,
      password_confirmations: this.confirmations?.pending?.() || [], handovers: this.mcp.pending(), self_update: this.selfUpdater?.status() || null };
  }

  selfUpdateBusy() {
    const sessions = this.mcp.statuses();
    const pendingHandovers = this.mcp.pending();
    const openingSessions = this.mcp.activeCount();
    const confirmations = this.confirmations?.pending?.() || [];
    return !!(this.run || this.calls.size || this.ownerOperations || sessions.length || pendingHandovers.length || openingSessions || confirmations.length
      || this.permission || this.pairingInProgress);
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
    const a = this.x.action, st = this.status(), global = badgeDescriptor(st);
    const overlays = new Map();
    const mcpTabs = this.mcp.badgeTabs?.() || new Map();
    for (const [tabId, session] of mcpTabs) if (Number.isInteger(tabId) && tabId >= 0) overlays.set(tabId, session?.paused
      ? { text: "II", color: "#d97706", title: "AI Worker — ИИ на паузе в этой вкладке" }
      : { text: "AI", color: "#6d28d9", title: "AI Worker — ИИ управляет этой вкладкой" });
    const taskTabId = this.run?.driver?.tabId;
    if (Number.isInteger(taskTabId) && taskTabId >= 0) {
      if (this.run?.ownerHandoff) overlays.set(taskTabId, { text: "!", color: "#d97706", title: `Завершите регистрацию на ${this.run.ownerHandoff.site}` });
      else if (!overlays.has(taskTabId)) overlays.set(taskTabId, {
        text: "▶", color: "#0f766e", title: `AI Worker — в этой вкладке выполняется ${this.run.job.account_name ? `задание аккаунта «${this.run.job.account_name}»: ` : "задание: "}${this.run.job.name || `задание ${this.run.job.task_id}`}` });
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

  setBadgeError(value) {
    this.badgeError = badgeErrorText(value) || "выполнение завершилось с ошибкой";
    this.badgeErrorWrite = this.badgeErrorWrite.catch(() => {}).then(() => this.x.storage.local.set({ badge_error: this.badgeError })).catch(() => {});
    return Promise.all([this.badgeErrorWrite, this.paint()]).then(() => this.badgeErrorWrite);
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

  async focusOwnerTaskTab() {
    const tabId = Number(this.run?.driver?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) return false;
    const tab = await this.x.tabs.get(tabId);
    await this.x.tabs.update(tabId, { active: true });
    if (Number.isInteger(tab?.windowId)) await this.x.windows?.update?.(tab.windowId, { focused: true });
    return true;
  }

  async beginOwnerHandoff({ site, timeout_minutes }) {
    const run = this.run;
    if (!run?.driver || run.ownerHandoff) throw new Error("передача владельцу уже выполняется или запуск завершён");
    const safeSite = `${site || "сайт"}`.replace(/[\u0000-\u001f\u007f<>]/g, "").slice(0, 160);
    run.ownerHandoff = { site: safeSite, tab_id: Number(run.driver.tabId), timeout_minutes: Math.max(1, Math.min(120, Number(timeout_minutes) || 20)), action: null };
    this.ownerNotificationId = `aiw-owner-handoff-${Number(run.job.run_id) || Number(run.job.task_id) || 0}`;
    await this.focusOwnerTaskTab().catch(() => {});
    const title = `Завершите регистрацию на ${safeSite}`;
    await Promise.resolve(this.x.notifications?.create?.(this.ownerNotificationId, {
      type: "basic", iconUrl: this.x.runtime.getURL("icons/icon-128.png"), title,
      message: "Заполните форму и подтвердите регистрацию сами. Нажмите «Готово» или «Пропустить» в расширении.", priority: 2,
      requireInteraction: true, silent: false,
    })).catch(() => {});
    await this.paint();
    return true;
  }

  ownerHandoffAction() { return this.run?.ownerHandoff?.action || null; }

  resolveOwnerHandoff(action) {
    if (!this.run?.ownerHandoff || !["done", "skip"].includes(action)) return false;
    this.run.ownerHandoff.action = action;
    this.paint();
    return true;
  }

  async endOwnerHandoff() {
    const id = this.ownerNotificationId;
    this.ownerNotificationId = null;
    if (this.run) this.run.ownerHandoff = null;
    if (id) await Promise.resolve(this.x.notifications?.clear?.(id)).catch(() => {});
    await this.paint();
  }

  // ── core (HTTPS) ──
  async coreJson(method, path, body, auth) {
    const headers = { Accept: "application/json" };
    if (body) headers["Content-Type"] = "application/json";
    if (auth) headers.Authorization = `Bearer ${auth}`;
    let res, data = {}; const controller = new AbortController(), timer = this.setTimer(() => controller.abort(), 10000);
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
    } else if (event === "self_updated") {
      if (!update || typeof update.from !== "string" || typeof update.to !== "string" || typeof update.update_id !== "string") return false;
      body.from_version = update.from; body.to_version = update.to; body.update_id = update.update_id;
    }
    const { status, data } = await this.coreJson("POST", "/api/ext/health", body, token);
    if (this.token !== token || Number(this.device?.id) !== deviceId) return false;
    if (["bad_token", "revoked", "unpaired"].includes(data?.code)) {
      this.confirmRevocation(data.message || "браузер отключён в панели").catch((e) => this.log(`verify: ${e?.message || e}`));
      return false;
    }
    if (status !== 200 || !data?.ok || !data?.at) return false;
    const key = `${event}_at`; this.health[key] = data.at;
    await this.x.storage.local.set({ health: this.health }); this.paint();
    return true;
  }

  noteBrowserSeen() {
    const last = Date.parse(this.health.browser_seen_at || "");
    if (Number.isFinite(last) && Math.max(0, this.now() - last) < 60000) return Promise.resolve(true);
    return this.reportHealth("browser_seen");
  }

  /** «Подключить»: the code from the panel → the device token and the node to connect to. */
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
    if (!c) return { ok: false, message: "Введите код из панели" };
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
    if (status !== 200 || !data?.ok || !data.token) return { ok: false, message: data?.message || (status === 422 ? "Код не подошёл — получите новый в панели" : "Не удалось подключиться, попробуйте ещё раз") };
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
    return this.clearPairing(why || data.message || "браузер отключён в панели", { generation, token, deviceId: id });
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
    if (this.run) {
      await this.abort(why || "браузер отключён");
      if (generation !== this.pairingGeneration) return false;
    }
    await this.mcp.close().catch(() => {});
    if (generation !== this.pairingGeneration) return false;
    this.token = null; this.entry = null; this.lastError = why;
    this.health = { browser_seen_at: null, service_worker_alive_at: null, transport_connected_at: null };
    this.clearTimer(this.retryTimer); this.retryTimer = null; this.retryDueAt = null; this.connectGeneration += 1; this.connecting = false; this.connectingAt = null;
    const ws = this.ws; this.ws = null; this.welcomed = false; this.conn = "offline";
    try { ws?.close(1000, "forget"); } catch (e) { }
    for (const c of this.calls.values()) c.fail(0, { code: "forgotten", message: "браузер отключён" });
    this.calls.clear();
    this.clearTimer(this.entryTimer); this.entryTimer = null; this.clearTimer(this.coreRecheckTimer); this.coreRecheckTimer = null;
    this.entries = []; this.lastGoodEntry = null; this.entryQueue = []; this.transportEvents = []; this.lastClose = null; this.transportLastError = "";
    this.pairingStateRevision += 1;
    await this.x.storage.local.remove(["token", "entry", "entries", "last_good_entry", "permission", "pending_reports", "health", "transport_events", "transport_last_close", "transport_last_error"]);
    if (generation !== this.pairingGeneration) {
      await this.restorePairingSnapshot(); this.paint(); return false;
    }
    // a browser disconnected from the panel cannot deliver anything any more: its outbox goes with its token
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
      this.confirmRevocation(data?.message || "браузер отключён в панели").catch((e) => this.log(`verify: ${e?.message || e}`));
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
        if (!this.sendRaw(ws, { t: "hello", token, version: this.version, browser: this.browser, mcp_sessions_cap: this.mcp.cap })) throw new Error("hello send failed");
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
        if (["bad_token", "revoked", "unpaired"].includes(m.code)) this.confirmRevocation(m.message || "браузер отключён в панели").catch((e) => this.log(`verify: ${e?.message || e}`));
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
        if (["revoked", "unpaired"].includes(m.code)) this.confirmRevocation(m.message || "браузер отключён в панели").catch((e) => this.log(`verify: ${e?.message || e}`));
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
      case "job":
        if (this.run) { this.log(`job ${m.job?.run_id} while ${this.run.job.run_id} runs: ignored`); return; }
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
    if (this.run?.job && !method.startsWith("mcp_") && !Number(body?.task_id)) body = { ...body, task_id: Number(this.run.job.task_id) };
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
    return this.outbox.flush().catch((e) => this.log(`outbox: ${e?.message || e}`));
  }

  // ── permissions for the task's sites ──
  async missingDomains(job) {
    const out = [];
    for (const d of clientDomainsFor(job)) {
      const origins = originsFor(d, job.program);
      const ok = await Promise.resolve(this.x.permissions.contains({ origins })).catch(() => false);
      if (!ok) out.push({ domain: d, origins });
    }
    return out;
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
  async abort(why) {
    const run = this.run; if (!run || run.abortWhy) return;
    run.abortWhy = why; this.log(`task ${run.job.task_id}: ${why}`);
    run.ctrl.abort(why);
    run.interp?.abort(why);   // a loop of bookkeeping steps never waits on the page or the pacing: it stops at its next step
    await run.driver?.closeAll().catch(() => {});
  }

  async execute(job) {
    const ctrl = new AbortController();
    const run = this.run = { job, ctrl, abortWhy: null, driver: null, interp: null };
    this.paint();
    const report = { run_id: job.run_id, status: "ok", log: [] };
    // «Ключи доступа» never leave the browser in the clear: the report and the console lines are blanked out
    const redact = makeRedactor(job.secrets);
    const test = job.type === "test";
    // the attempt the core gave this browser (ADR 110): every call carries it, the core refuses another one
    const at = job.attempt ? { attempt: job.attempt } : {};
    const outbox = this.outbox.forRun(job);
    const journal = test || job.type === "author" ? null : { intent: outbox.intent, done: outbox.done, sent: (e) => outbox.sent(redact(e)) };
    const extTaskPost = async (route, body) => {
      const token = this.token;
      if (!token) return { error: "Браузер расширения отключён." };
      const { status, data } = await this.coreJson("POST", `/api/ext/automation/${Number(job.task_id)}/${route}`, { run_id: Number(job.run_id), ...at, ...body }, token);
      if (status !== 200 || data?.error || data?.ok === false) return { error: String(data?.message || data?.error || `Ошибка сервера (${status || "сеть"}).`).slice(0, 500) };
      return data;
    };
    const api = {
      decide: (item, dry) => this.ask("decide", { run_id: job.run_id, ...at, item, dry }),
      ai: (body) => this.ask("ai", { run_id: job.run_id, ...at, ...body }),
      classify: (body) => this.call("classify", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 20000 }),
      personaReply: (body) => this.ask("persona-reply", { run_id: job.run_id, ...at, ...body }, 180000),
      email: (body) => this.call("email", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 120000 }),
      youtube: (body) => this.call("youtube", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 120000 }),
      file: (body) => this.call("file", { run_id: job.run_id, ...at, ...body }),
      uploadFile: (body) => this.call("upload-file", { run_id: job.run_id, ...at, ...body }, { timeoutMs: 30000 }),
      audienceRows: (body) => extTaskPost("audience-rows", body),
      audienceRowStatus: (body) => extTaskPost("audience-row-status", body),
      permit: (key, action_id) => this.call("permit", { run_id: job.run_id, ...at, key, action_id }, { timeoutMs: 30000 }),
      alive: test ? () => this.call("alive", { run_id: job.run_id, ...at }, { timeoutMs: 15000 }) : null,
    };
    const progress = test ? null : (p) => this.call("progress", { run_id: job.run_id, ...at, ...p }, { timeoutMs: 10000 });
    const startedAt = Date.now(); const maxMs = Math.max(10, Number(job.max_minutes) || 180) * this.minuteMs;
    const watch = setInterval(async () => {
      if (run.abortWhy) return;
      if (Date.now() - startedAt > maxMs) { await this.abort(`запуск шёл дольше ${Math.round(maxMs / this.minuteMs)} мин и остановлен`); return; }
      const gone = await this.call("alive", { run_id: job.run_id, ...at }, { timeoutMs: 15000 }).then(() => false).catch((e) => / → (403|409) /.test(`${e?.message || e}`));
      if (gone) await this.abort("запуск закрыт на сервере");
    }, this.aliveMs);
    let interp = null, closedByCore = false, emptyDataSteps = [];
    try {
      const missing = await this.missingDomains(job);
      if (missing.length) {
        this.permission = { task_id: job.task_id, task: job.name || "", domains: missing.map((m) => m.domain), origins: missing.flatMap((m) => m.origins) };
        await this.x.storage.local.set({ permission: this.permission });
        // permission: the core holds the task back until the client grants the sites (it is told once) — a plain retry made
        // the core, the node and the browser go round claim → fail → report as fast as the network allowed
        Object.assign(report, { status: "failed", error: `Разрешите расширению доступ к сайтам задания: ${this.permission.domains.join(", ")}`, environment: true, retry: true, permission: this.permission.domains });
        return;
      }
      const why = incompatible(job.program, job);
      if (why) throw new FatalError(why);
      const human = new Human({ fast: this.fastPacing, signal: ctrl.signal });
      const driver = run.driver = new WebExtDriver({ ext: this.x, human, fetch: this.fetch, signal: ctrl.signal, noPost: job.type === "author" || job.type === "test" || !!job.read_only, uploadFile: api.uploadFile,
        onPermission: async (permission) => {
          this.permission = { task_id: job.task_id, task: job.name || "", ...permission };
          await this.x.storage.local.set({ permission: this.permission });
          Object.assign(report, { status: "failed", environment: true, retry: true, permission: permission.domains,
            error: `Разрешите расширению доступ к сайтам задания: ${permission.domains.join(", ")}` });
          await this.paint();
        } });
      await driver.open();
      await this.x.storage.local.set({ task_tabs: [driver.tabId] });
      this.paint();
      if (job.type === "author") {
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
        begin: (details) => this.beginOwnerHandoff(details), action: () => this.ownerHandoffAction(), end: () => this.endOwnerHandoff(),
      } });
      interp = run.interp = new Interpreter({ driver, job, api, extensions, journal, human, progress, dry: test || !!job.read_only, readOnly: !!job.read_only, test, blockTest: (test && !!job.block_test) || !!job.read_only, itemLimit: test ? Math.max(1, Math.min(10, Number(job.test_limit) || 5)) : null, place: "client_browser", log: (r) => this.log(`  ${r.m}`) });
      let activeStep = null;
      const originalStep = interp.step.bind(interp);
      interp.step = async (sourceStep, ...args) => {
        const previousStep = activeStep;
        activeStep = sourceStep;
        try { return await originalStep(sourceStep, ...args); }
        finally { activeStep = previousStep; }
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
      const start = job.program?.start_url;
      // a run handed over from the server (ADR 136) goes on from its step: the start page was its first part's
      if (start && !job.resume) { await driver.goto(start, { timeout: 45000 }); await human.read(2000); }
      if (job.type === "send") await interp.sendApproved(job.approved);
      else await interp.run(job.program?.steps || []);
    } catch (e) {
      if (e?.code === "TEST_REACHED") report.test_reached = true;
      // ADR 136: the next step is the server's — the core takes the state and hands the rest of the run there
      else if (e?.code === "HANDOVER" && interp && !run.abortWhy) { report.status = "handover"; report.handover = interp.handoverState(e); }
      else if (e?.code === "STOP_RUN") { report.status = e.mode === "login" ? "auth_required" : e.mode === "error" ? "failed" : "ok"; report.error = e.mode === "ok" ? null : e.message; report.fatal = e.mode === "error"; }
      else if (run.abortWhy) { report.status = "failed"; report.error = run.abortWhy; report.environment = true; }
      else {
        report.status = e?.code === "AUTH_REQUIRED" ? "auth_required" : "failed";
        report.error = `${e?.message || e}`.slice(0, 1500);
        // a key the API refused (401 / 403): not repaired and not retried — the core stops the task until the key is changed
        report.fatal = e?.code === "FATAL" || e?.code === "API_AUTH"; report.api_auth = e?.code === "API_AUTH";
        report.retry = ["RUNTIME_PAUSED", "RUNTIME_STOPPING"].includes(e?.code);
        report.environment = e?.code === "ENVIRONMENT" || e?.code === "RUNTIME_STOPPING" || /net::ERR_|Failed to fetch|NetworkError/i.test(report.error);
      }
      const currentItem = interp?.vars?.item;
      if (!test && !run.abortWhy && ["failed", "auth_required"].includes(report.status) && programUses(job.program, "audience_row_status")
        && Number(currentItem?.contact_id || currentItem?.id) > 0) {
        await api.audienceRowStatus({ contact_id: Number(currentItem.contact_id || currentItem.id), generation: Number(currentItem.audience_generation) || 1,
          status: "failed", reason: redact(report.error || report.status).slice(0, 500), step_path: "extension:auto-failure" }).catch(() => {});
      }
      const templateStepFailed = e?.code !== "STOP_RUN" || e?.mode === "error";
      if (report.status === "failed" && !report.environment && !report.api_auth && templateStepFailed && interp?.currentStep?.template?.slug) {
        const pageSnapshot = interp.driver?.snapshot ? await interp.driver.snapshot().catch(() => null) : null;
        report.failure_context = clipJson(redact({ step: interp.currentStep, code: `${e?.code === "STOP_RUN" ? "STEP_FAILED" : (e?.code || "STEP_FAILED")}`,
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
      if (interp) Object.assign(report, { step_ms: interp.stepMs, state: interp.kept, events_done: interp.eventsDone, saved: interp.saved, sent: interp.sent, found: interp.found, decided: interp.decided, seen_before: interp.seenBefore, over_limit: interp.overLimit, actions: interp.actions, uploads: interp.uploads || [], files: interp.files || [], notes: interp.notes, agents: interp.agents, sources: interp.sourcesReport?.() || [], collection_steps: interp.collectionJournal || [], pages_used: interp.collectionPagesUsed || 0, log: interp.rows || [], ...(interp.warnings?.length ? { warnings: interp.warnings } : {}) });
      await run.driver?.closeAll().catch(() => {});
      await this.x.storage.local.remove("task_tabs").catch(() => {});
      this.run = null;
      if (["failed", "auth_required"].includes(report.status) && !report.permission) await this.setBadgeError(redact(report.error || report.status));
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
