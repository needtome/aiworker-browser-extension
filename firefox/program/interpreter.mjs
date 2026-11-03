// The interpreter of a site-task program (ADR 094), shared by the runtimes that run it (ADR 098): the node runs it in the
// employee's Chrome through Playwright, the browser extension in the client's own browser. Everything the program means
// lives here — the steps, variables, loops, limits, the core's decisions and permissions, what was saved and sent, the test
// trace; everything that touches a page goes through the page driver (DRIVER.md), so both runtimes mean the same by a step.
//
// Safety lives here as well as on the core: navigation only to the task's hosts, a step marked submit=true runs only for an
// element the core allowed (decide → allow_submit, or an item the client approved), a dry run never submits; every run is
// bounded by its action budget (page actions), its step budget (everything, bookkeeping too) and the runtime's abort().
//
// Browser-agnostic on purpose: plain ES modules, no Node-only API (fs, path, process, Buffer, node:timers) — this file is
// bundled into a browser extension's service worker as is.

import { StopRun, BreakLoop, TestReached, AuthRequiredError, ApiAuthError, StepError, FatalError, Handover } from "./errors.mjs";
import { bound, placeName } from "./places.mjs";
import { preview, blockPreview, nestDotted, getPath, setPath, getJsonPath, template, escapeHtml, escapeJsonString, calc, parseDate, bestMatch, condition, hostAllowed, keyOf, canonicalJson, parseFeed, toBase64, stripHtml, cleansField, canonsField, numbersField, canonicalUrl, parseCount, makeRedactor, redactionSecrets, maskSensitiveData } from "./values.mjs";
import { Pacing } from "./pacing.mjs";
import { isPublicCollectionUrl, runCollectionAlgorithm } from "./collection-algorithms.mjs";
import { snapshotInPage } from "./page-functions.mjs";
import { classifyBidTarget } from "./bid-target-classifier.mjs";

/** Steps that work on the page in the shared browser window; slow steps that do not need it (the window is given away). */
/** Static addresses of «Открыть страницу» in the order a run meets them (not inside «Для каждого», not by plain request). */
export function plannedPages(steps, out = []) {
  for (const s of steps || []) {
    if (!s || typeof s !== "object" || s.op === "for_each") continue;
    if (s.op === "goto" && typeof s.url === "string" && !s.url.includes("{{") && !s.via && /^https?:\/\//.test(s.url) && !out.includes(s.url)) out.push(s.url);
    for (const b of ["steps", "then", "else", "catch"]) if (Array.isArray(s[b])) plannedPages(s[b], out);
  }
  return out;
}
export const WINDOW_OPS = new Set(["goto", "back", "reload", "check_auth", "page_state", "dismiss", "click", "click_text", "type", "set_value", "clear", "select", "check", "press", "hover", "mouse", "scroll",
  "persona_reply", "wait", "wait_until", "get", "extract", "extract_list", "feed", "fetch", "storage_get", "open_tab", "close_tab", "download", "upload", "screenshot", "collection_algorithm"]);
// «Запрос к API» and «YouTube» (the core asks YouTube) need no page either: the window goes to whoever waits while they answer
export const WINDOW_FREE_SLOW = new Set(["pause", "decide", "ai", "classify", "notify", "agent", "api", "tgstat", "telemetr", "apify", "youtube", "persona_audit", "demo_chat", "email", "video_from_text", "video_compose"]);

// not counted against the run's action budget: the program's own logic and the waiting steps (they do nothing on the site)
export const BOOKKEEPING = new Set(["for_each", "if", "call", "save", "set", "notify", "agent", "decide", "pause", "wait", "wait_until", "repeat", "try", "break", "stop"]);
// every executed step, bookkeeping included, counts here: nested repeats around «set» spent no action and ran for ever,
// starving the node's event loop (other tasks, the messengers) and the extension's service worker (review of 19.10.2026)
export const MAX_STEPS = 200000;
// how often a run gives the event loop a turn (timers: the watchdog, «Остановить», the window gate)
const YIELD_EVERY = 200;
// a long pause is cut into slices this long: a stopped run ends soon, and the node's window is not passed back and forth often
const PAUSE_SLICE_MS = 20000;

// ADR 136: the blocks a resumed run goes back into on its way to the step it was handed over at
const RESUMABLE = new Set(["for_each", "if", "try", "repeat", "call"]);

/** Stable, order-independent digest input for source item keys; the raw set is kept only in memory. */
function sourceKeyHash(value) {
  const mask = (1n << 64n) - 1n, prime = 1099511628211n;
  let hash = 14695981039346656037n;
  for (const ch of `${value}`) { hash ^= BigInt(ch.codePointAt(0)); hash = (hash * prime) & mask; }
  return hash;
}
const sourceKeySig = (value) => sourceKeyHash(value).toString(16).padStart(16, "0");
function traceText(value) {
  return `${value}`.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted]")
    .replace(/(?<!\d)(?!\d{4}-\d{2}-\d{2}(?!\d))(?:\+?\d[\s().-]*){8,15}(?!\d)/gu, "[redacted]");
}
function traceUrl(value) {
  try {
    const url = new URL(`${value}`);
    if (!["http:", "https:"].includes(url.protocol)) return traceText(value).slice(0, 1000);
    url.username = ""; url.password = ""; url.hash = "";
    const allowed = new Set(["id", "job_id", "project_id", "page", "p", "sort", "category", "type", "remoteinpercent"]);
    for (const [key, item] of [...url.searchParams.entries()]) if (!allowed.has(key.toLowerCase()) || !/^[\p{L}\p{N}_.-]{1,64}$/u.test(item)) url.searchParams.delete(key);
    return traceText(url.toString()).slice(0, 1000);
  } catch { return traceText(value).slice(0, 1000); }
}
const traceKey = (value) => /^https?:\/\//i.test(`${value}`) ? traceUrl(value) : traceText(value).slice(0, 240);
const FAILURE_SECRET_LABEL = /password|passcode|secret|token|api[_ -]?key|cookie|csrf|session|authorization|otp|one[\s_-]*time|verification|auth(?:entication)?[\s_-]*code|security[\s_-]*code|\bpin\b|card|credit|cvv|cvc|\bpan\b|парол|токен|однораз|код подтверж|карт(?:а|ки)/i;
function failureText(value, redact = (x) => x) {
  return traceText(`${redact(`${value ?? ""}`)}`)
    .replace(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "[redacted]")
    .replace(/\b(password|passcode|token|secret|api[_ -]?key|cookie|csrf|session|authorization|пароль|токен|ключ)\b\s*[:=]\s*[^ ,;]+/giu, "$1: [redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]").replace(/\s+/g, " ").trim();
}
function diagnosticTarget(step) {
  const rawTarget = step?.selector ?? step?.cond?.selector;
  const selector = rawTarget && typeof rawTarget === "object"
    ? [rawTarget.by || "", Array.isArray(rawTarget.role) ? rawTarget.role.join("/") : rawTarget.role ? `role:${rawTarget.role}` : "",
      Array.isArray(rawTarget.any) ? rawTarget.any.join(" / ") : "", rawTarget.pick ? `pick:${rawTarget.pick}` : ""].filter(Boolean).join(" | ")
    : `${rawTarget || (step?.op === "click_text" ? step.text : "") || ""}`;
  return { selector, ...(step?.op === "click_text" && step.text ? { text: `${step.text}` } : {}) };
}
function jsonBytes(value) { return new TextEncoder().encode(JSON.stringify(value)).length; }
function findSubmitStep(steps, prefix = [], procedures = {}, seen = new Set(), pathPrefix = "procedures.respond") {
  for (let i = 0; i < (steps || []).length; i += 1) {
    const step = steps[i], path = [...prefix, i + 1], stepPath = step?._template?.step_path || step?._p || `${pathPrefix}[${i + 1}]`;
    if (step?.submit) return { index: path, op: `${step.op || "submit"}`.slice(0, 40), path: stepPath, ...diagnosticTarget(step) };
    if (step?.op === "call" && typeof step.name === "string" && !seen.has(step.name)) {
      const nextSeen = new Set(seen); nextSeen.add(step.name);
      const found = findSubmitStep(procedures[step.name], path, procedures, nextSeen, `procedures.${step.name}`); if (found) return found;
    }
    for (const block of ["steps", "then", "else", "catch"]) if (Array.isArray(step?.[block])) {
      const found = findSubmitStep(step[block], path, procedures, seen, `${stepPath}.${block}`); if (found) return found;
    }
  }
  return null;
}
function firstEmailAddress(value) {
  const raw = `${value ?? ""}`.trim();
  const match = raw.match(/mailto:([^?#\s<>"']+)/i);
  if (!match) return raw;
  let address = match[1];
  try { address = decodeURIComponent(address); } catch { /* the core rejects a malformed address */ }
  return address.split(/[;,]/, 1)[0].trim().replace(/^<|>$/g, "");
}

// «Запрос к API» (ADR 094, 19.10.2026): the methods, the headers only the runtime sets, the size of an answer it reads
export const API_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
export const API_FORBIDDEN_HEADERS = /^(host|cookie|cookie2|set-cookie|content-length|connection|keep-alive|transfer-encoding|te|trailer|upgrade|expect|proxy-.*|sec-.*)$/i;
export const API_MAX_BYTES = 5 * 1024 * 1024;
const SECRET_REF = /\{\{\s*secret\.([A-Za-z0-9_]+)/g;
// the codes a «Попробовать» never catches and «Отправить одобренные» treats as the end of the run
const CONTROL = ["BREAK", "STOP_RUN", "TEST_REACHED", "AUTH_REQUIRED", "API_AUTH", "RUNTIME_PAUSED", "RUNTIME_STOPPING", "BROWSER_STEP_TIMEOUT", "HANDOVER", "APPROVAL_DRAFT", "BID_TARGET_SKIPPED"];
const BLOCK_TEST_ACTIONS = new Set(["click", "click_text", "type", "set_value", "clear", "select", "check", "press", "hover", "mouse", "dismiss", "upload", "download", "screenshot", "save", "decide", "notify", "agent", "api", "ai", "classify", "youtube", "tgstat", "telemetr", "apify", "persona_audit", "persona_reply", "fetch", "tg_send", "tg_join", "tg_leave", "tg_invite", "add_target", "storage_set", "storage_delete", "email", "email_send", "demo_chat", "send", "post", "submit"]);
const ENRICH_CARD_LIMIT = 20;
// page-reading steps used to name a list source by its literal address; helper-page reads alone are not a source (ADR 112)
const PLATFORM_SECRET = /_SERVICE$/;   // the platform's keys handed to the built-in steps only
/** ADR 144: the hosts a trial key may go to — the registry row's «hosts» (any service, no code of its own), «host» from an older core. */
const trialHostsOf = (e) => [...new Set([e?.host, ...(Array.isArray(e?.hosts) ? e.hosts : [])].filter((h) => typeof h === "string" && h).map((h) => h.toLowerCase()))];
const READS = new Set(["goto", "feed", "fetch", "api", "tgstat", "telemetr", "apify", "open_tab", "extract_list", "json_list", "extract", "get", "persona_reply"]);
const LIST_SOURCE_OPS = new Set(["collection_algorithm", "feed", "extract_list", "apify", "json_list", "audience_rows", "youtube"]);
function hasListSource(steps, procedures = {}, called = new Set()) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== "object") continue;
    if (LIST_SOURCE_OPS.has(step.op)) return true;
    if (step.op === "call" && typeof step.name === "string" && procedures[step.name] && !called.has(step.name)) {
      const next = new Set(called); next.add(step.name);
      if (hasListSource(procedures[step.name], procedures, next)) return true;
    }
    for (const key of ["steps", "then", "else", "catch"]) if (hasListSource(step[key], procedures, called)) return true;
  }
  return false;
}
function hasPageListRead(steps, procedures = {}, called = new Set()) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== "object") continue;
    if (step.op === "extract_list") return true;
    if (step.op === "call" && typeof step.name === "string" && procedures[step.name] && !called.has(step.name)) {
      const next = new Set(called); next.add(step.name);
      if (hasPageListRead(procedures[step.name], procedures, next)) return true;
    }
    for (const key of ["steps", "then", "else", "catch"]) if (hasPageListRead(step[key], procedures, called)) return true;
  }
  return false;
}
function gotoSegmentHasList(list, index, mark, procedures) {
  for (let i = index + 1; i < list.length; i += 1) {
    const step = list[i] || {};
    const nextMark = step._src ? `${step._srci ?? ""}:${step._src}` : null;
    if (step.op === "goto" || (mark && nextMark && nextMark !== mark) || (!mark && nextMark)) return false;
    // A nested source that opens its own page, or a feed/API list, belongs to that source rather than this page.
    if ((step.op === "try" && opensPage(step.steps || [])) || (LIST_SOURCE_OPS.has(step.op) && step.op !== "extract_list")) return false;
    if (hasPageListRead([step], procedures)) return true;
  }
  return false;
}
const EMPTY_SKIP_SOURCES = new Set(["feed", "extract_list", "fetch", "api", "json_list", "tgstat", "telemetr", "apify", "youtube", "collection_algorithm", "audience_rows"]);
const EMPTY_SKIP_MODEL_STEPS = new Set(["ai", "decide", "classify", "agent", "persona_reply", "persona_audit", "demo_chat", "demo_email", "call"]);
const EMPTY_SKIP_ACTION_STEPS = new Set(["click", "click_text", "type", "set_value", "clear", "select", "press", "check", "hover", "mouse", "email", "email_send", "tg_send", "tg_join", "tg_leave", "tg_invite", "post", "submit", "send", "save", "notify", "add_target", "storage_set", "storage_delete", "upload", "download"]);
function emptySkipPlanSafe(steps) {
  const ops = [];
  let actionBeforeModel = false, modelSeen = false;
  const visit = (list) => { for (const step of Array.isArray(list) ? list : []) {
    if (!step || typeof step !== "object") continue;
    ops.push(step.op || "");
    if (!modelSeen && (EMPTY_SKIP_ACTION_STEPS.has(step.op) || (step.op === "api" && (step.submit || !["GET", "HEAD"].includes(`${step.method || "GET"}`.toUpperCase()))))) actionBeforeModel = true;
    if (EMPTY_SKIP_MODEL_STEPS.has(step.op)) modelSeen = true;
    for (const key of ["steps", "then", "else", "catch"]) if (Array.isArray(step[key])) visit(step[key]);
  } };
  visit(steps);
  const sourceIndexes = ops.flatMap((op, i) => EMPTY_SKIP_SOURCES.has(op) ? [i] : []);
  const modelIndex = ops.findIndex((op) => EMPTY_SKIP_MODEL_STEPS.has(op));
  return sourceIndexes.length > 0 && modelIndex > Math.max(...sourceIndexes) && !actionBeforeModel;
}
const OPENS = new Set(["goto", "api", "tgstat", "telemetr", "apify", "feed", "json_list", "fetch", "open_tab"]);
const opensPage = (steps) => (steps || []).some((x) => x && (OPENS.has(x.op) || x._src || opensPage(x.steps) || opensPage(x.then) || opensPage(x.else)));
const readsSite = (steps) => (steps || []).some((x) => x && (READS.has(x.op) || x._src || readsSite(x.steps) || readsSite(x.then) || readsSite(x.else) || readsSite(x.catch)));
// a loop's steps (with the procedures they call) that judge their own elements: such a loop owns a verdict per element
const judgesOwn = (steps, procs, seen = new Set()) => (steps || []).some((x) => x && (x.op === "decide" || judgesOwn(x.steps, procs, seen) || judgesOwn(x.then, procs, seen)
  || judgesOwn(x.else, procs, seen) || judgesOwn(x.catch, procs, seen) || (x.op === "call" && !seen.has(x.name) && (seen.add(x.name), judgesOwn(procs?.[x.name], procs, seen)))));
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch (e) { return ""; } };
const COLLECTION_READ_ONLY = new Set(["collection_algorithm", "goto", "wait", "wait_until", "pause", "check_auth", "page_state", "extract", "extract_list", "get", "scroll",
  "for_each", "if", "repeat", "break", "try", "stop", "set", "calc", "regex", "date", "match", "filter", "dedupe", "push", "keep", "save", "close_tab"]);
function collectionStepsReadOnly(steps) {
  for (const s of steps || []) {
    if (!s || typeof s !== "object" || !COLLECTION_READ_ONLY.has(s.op)) return false;
    for (const b of ["steps", "then", "else", "catch"]) if (Array.isArray(s[b]) && !collectionStepsReadOnly(s[b])) return false;
  }
  return true;
}

// banners a «Закрыть всплывающие окна» step tries after the program's own selectors
const COMMON_DISMISS = ["#onetrust-accept-btn-handler", "button[aria-label*=ccept]", "[id*=cookie] button", "[class*=cookie] button", "[class*=consent] button", "[role=dialog] button[aria-label*=lose]", "[role=dialog] [aria-label*=акры]"];

/** The error phrase the submit brought: more matches than before the click, reported with the words around it, not the page's header (AW-192). */
export function newErrorFragment(re, before, now) {
  const all = (t) => [...`${t || ""}`.replace(/\s+/g, " ").matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))];
  const was = all(before).length, hits = all(now);
  if (hits.length <= was) return "";
  const text = `${now}`.replace(/\s+/g, " "), m = hits[hits.length - 1], after = text.slice(m.index + m[0].length).trim();
  // The banner is often near the top of a long page. Its preceding 120 chars were usually the site header, not its error.
  // Keep the matched phrase itself: some patterns end at «field is required» and the remaining text is only punctuation.
  const tail = after ? (/^[.,!?;:]/.test(after) ? after : ` ${after}`) : "";
  return `${m[0]}${tail}`.slice(0, 320).trim();
}

export class Interpreter {
  /**
   * @param ctx {driver, job, api, human, dry, log, …}
   * driver: the page driver (DRIVER.md); a runtime may set this.driver after the constructor (it may need this.human)
   * api: {decide(item, dry) → {score, action, reply, allow_submit}, ai, file, permit, alive}
   * journal: the run's outbox (outbox.mjs, ADR 110) — {intent, done, sent}: an intent is on disk before every submitting
   * step and done after it, every outcome of an element as soon as it is known; none in tests and dry runs
   */
  constructor(ctx) {
    this.driver = ctx.driver || null; this.job = ctx.job; this.api = ctx.api; this.human = ctx.human || new Pacing(); this.dry = !!ctx.dry; this.logFn = ctx.log || (() => {});
    this.program = ctx.program || ctx.job.program || {};
    this.collectionJournal = [];
    this.collectionPagesUsed = 0;
    this.collectionTokensUsed = 0;
    this.collectionStartedAt = Date.now();
    this.uploads = []; this.uploaded = false; this.files = [];
    const nowIso = new Date().toISOString();
    this.vars = { ...(ctx.job.state || {}), params: ctx.job.params || {}, targets: [...(ctx.job.targets || [])], events: [...(ctx.job.events || [])], today: nowIso.slice(0, 10), now: nowIso }; // events: posted to the task's webhook; state: «Запомнить до следующего запуска»; now: checked_at of a research task's save
    this.vars.account = { ...(ctx.job.account_variables || {}) };
    this.vars.task = { ...(ctx.job.task_variables || {}) };
    this.vars.company = { ...(ctx.job.profile_variables?.company || {}) };
    this.vars.owner = { ...(ctx.job.profile_variables?.owner || {}) };
    this.kept = {};
    this.seen = new Set(ctx.job.seen_keys || []);
    this.domains = ctx.job.domains || [];
    // «Ключи доступа» (name → value): not a variable — {{secret.NAME}} is filled only in the «Запрос к API» step, and every
    // log row, error, step result and model request of the run goes through redact(), so a value never leaves in the clear
    this.secrets = { ...(ctx.job.secrets || {}) }; this.redact = makeRedactor(redactionSecrets(ctx.job));   // ADR 143: the trial keys are blanked out too
    this.allowSubmit = false;
    this.submitted = false;
    this.currentStep = null; this.failureStep = null; this.failureError = null;
    this.actions = 0;
    this.maxActions = ctx.job.limits?.actions || 3000;
    this.steps = 0; this.maxSteps = ctx.job.limits?.steps || MAX_STEPS; this.stopWhy = null;
    const runtimeSeconds = Number(ctx.job.limits?.runtime_seconds) || 0;
    this.runtimeDeadline = runtimeSeconds > 0 ? Date.now() + Math.min(300, runtimeSeconds) * 1000 : null;
    // the dry run looks at a few elements; a real run takes as many as the step asks for (up to 500) — a weekly
    // collection must not stop at 30. Model calls are capped separately (decides per run, on the core too).
    this.itemCap = ctx.itemLimit || null; this.readOnly = !!ctx.readOnly; this.blockTest = !!ctx.blockTest || this.readOnly; this.cardReads = []; this.would = []; this.enrichedCards = 0; this.pendingEnrich = new WeakMap(); this.detailPage = null;
    this.maxDecides = ctx.job.limits?.decides || 30;
    this.explore = !!ctx.explore;
    this.saved = []; this.sent = []; this.notes = []; this.agents = []; this.found = 0; this.decided = 0; this.eventsDone = []; this.seenBefore = 0; this.overLimit = 0;
    this.proxyFailures = new Set(); this.proxyBlocks = new Map(); this.proxyCursor = 0;
    // ADR 110: every element the core allowed to submit, by the key the core judged it under: permitted → intent (the step
    // started) → done, or unknown (the step broke off: it may or may not have gone out); its outcome is reported once,
    // with its own sequence number (seq), and never sent again from here
    this.journal = ctx.journal || null; this.seq = 0; this.permitSeq = 0; this.submits = new Map(); this.permitKey = null;
    this.yieldFn = ctx.yieldFn || (async () => {});
    // the shared browser window (the node's WindowGate): a page step takes it and brings this task's tab (driver.tab) to
    // the front; a pause, a model call or a long wait hands it to another task meanwhile. The extension has no such gate.
    this.window = ctx.window || null;
    if (this.window) this.human.onIdle = (ms) => this.window.idle(ms);
    this.extensions = ctx.extensions || {}; // op → async (step, interpreter) for other runtimes (Telegram)
    this.trace = ctx.test ? [] : null; // a test run records every executed step (path, command, time, result)
    // where the run is, for the task list (RunProgress on the core): the top-level step, the loop's element; and how long
    // each top-level step took, which weighs the steps of the next runs' estimate
    this.progressFn = ctx.progress || null; this.where = { step: 0, total: 0, item: null, items: null }; this.stepMs = []; this.progressAt = 0;
    // ADR 112: the run's sources — only list-producing reads belong here. Scalar page reads and gates stay ordinary steps;
    // each source records what it read, judged and saved, how long it took and whether it failed.
    this.sources = []; this.src = null; this.srcBy = new Map(); this.keySrc = new Map(); this.keySources = new Map(); this.listSources = new Map(); this.pageHttpStatus = null;
    this.sourceKeys = new Map(); this.sourceOutcomeKeys = new Map(); this.readKeys = new Set(); this.newKeys = new Set(); this.decisionKeys = new Set(); this.skippedKeys = new Set(); this.seenMeta = ctx.job.seen_meta || {}; this.topStep = null;
    this.emptySkipPlanSafe = emptySkipPlanSafe(this.program?.steps); this.experimentEffects = {};
    // ADR 136: a mixed program (the core says so: job.mixed) runs here only the steps whose place is this executor's
    // (ctx.place / job.place); at a step of the other place the run is handed over (Handover) with its position — the
    // frames of this.stack — and its state; job.resume brings them back on the other executor
    this.place = placeName(ctx.place || ctx.job.place); this.mixed = !!ctx.job.mixed && !!this.place;
    this.defPlace = ctx.job.run_on === "client_browser" ? "client_browser" : "server";
    this.stack = []; this.inh = []; this.resumePath = null; this.seen0 = new Set(this.seen);
    if (ctx.job.resume?.path) this.restore(ctx.job.resume);
  }

  /** The state of a run handed over at this point (ADR 136): what the next executor needs to go on exactly from here. */
  handoverState(e) {
    const { params, secret, ...vars } = this.vars;
    const src = this.sources.indexOf(this.src);
    return { where: e.where, op: e.op || "", path: e.path || [], state: {
      vars, kept: this.kept, seen: [...this.seen].filter((k) => !this.seen0.has(k)).slice(-5000), seq: this.seq, permit_seq: this.permitSeq, submits: [...this.submits], allowSubmit: this.allowSubmit, submitted: this.submitted,
      decision: this.decision ?? null, permitKey: this.permitKey, actions: this.actions, steps: this.steps, found: this.found, decided: this.decided, seenBefore: this.seenBefore, overLimit: this.overLimit,
      eventsDone: this.eventsDone, stepMs: this.stepMs, sources: this.sources, uploads: this.uploads, uploaded: this.uploaded, capStop: this.capStop || null, proxyFailures: [...this.proxyFailures], proxyBlocks: [...this.proxyBlocks.values()], proxyCursor: this.proxyCursor, srcIds: [...this.srcBy].map(([id, s]) => [id, this.sources.indexOf(s)]), src, where: this.where, page_http_status: this.pageHttpStatus,
      trace: this.trace, readKeys: [...this.readKeys].slice(-5000), newKeys: [...this.newKeys].slice(-5000), decisionKeys: [...this.decisionKeys].slice(-5000), skippedKeys: [...this.skippedKeys].slice(-5000),
      sourceKeys: this.sources.map((_, i) => [...(this.sourceKeys.get(this.sources[i]) || [])].slice(-1000)),
      sourceOutcomeKeys: this.sources.map((_, i) => Object.fromEntries(Object.entries(this.sourceOutcomeKeys.get(this.sources[i]) || {}).map(([k, v]) => [k, [...v].slice(-1000)]))),
      used: { tgstat: [...(this.tgstatServiceUsed || [])], telemetr: !!this.telemetrServiceUsed, apify: [...(this.apifyActorsUsed || [])] } } };
  }

  /** The other half of handoverState: the run goes on from its frames with its variables, counters and outcomes. */
  restore(r) {
    const st = r.state || {};
    this.vars = { ...(st.vars || {}), params: this.vars.params };
    this.kept = st.kept || {}; for (const k of st.seen || []) this.seen.add(`${k}`);
    this.seq = Number(st.seq) || 0; this.permitSeq = Number(st.permit_seq) || 0; this.submits = new Map(Array.isArray(st.submits) ? st.submits : []);
    this.allowSubmit = !!st.allowSubmit && !this.dry; this.submitted = !!st.submitted; this.decision = st.decision ?? null; this.permitKey = st.permitKey ?? null;
    for (const k of ["actions", "steps", "found", "decided", "seenBefore", "overLimit"]) this[k] = Number(st[k]) || 0;
    this.eventsDone = Array.isArray(st.eventsDone) ? st.eventsDone : []; this.stepMs = Array.isArray(st.stepMs) ? st.stepMs : [];
    this.proxyFailures = new Set(Array.isArray(st.proxyFailures) ? st.proxyFailures.map(Number).filter((id) => Number.isInteger(id) && id > 0) : []);
    this.proxyBlocks = new Map((Array.isArray(st.proxyBlocks) ? st.proxyBlocks : []).filter((b) => b && ["own", "platform"].includes(b.source) && ["http_403", "http_429", "captcha", "timeout", "proxy_error"].includes(b.reason)).map((b) => [`${b.source}:${b.reason}`, b]));
    this.proxyCursor = Number.isSafeInteger(Number(st.proxyCursor)) && Number(st.proxyCursor) >= 0 ? Number(st.proxyCursor) : 0;
    this.pageHttpStatus = Number.isInteger(Number(st.page_http_status)) && Number(st.page_http_status) >= 100 && Number(st.page_http_status) <= 599 ? Number(st.page_http_status) : null;
    this.readKeys = new Set(Array.isArray(st.readKeys) ? st.readKeys : []); this.newKeys = new Set(Array.isArray(st.newKeys) ? st.newKeys : []);
    this.decisionKeys = new Set(Array.isArray(st.decisionKeys) ? st.decisionKeys : []);
    if (!Array.isArray(st.decisionKeys)) for (let i = 0; i < Math.min(this.decided, 5000); i++) this.decisionKeys.add(`legacy:${i}`);
    this.skippedKeys = new Set(Array.isArray(st.skippedKeys) ? st.skippedKeys : []);
    this.uploads = Array.isArray(st.uploads) ? st.uploads : []; this.uploaded = !!st.uploaded; this.capStop = st.capStop || null;
    this.sources = Array.isArray(st.sources) ? st.sources : [];
    this.srcBy = new Map((st.srcIds || []).filter(([, i]) => this.sources[i]).map(([id, i]) => [id, this.sources[i]]));
    this.sources.forEach((src, i) => {
      this.sourceKeys.set(src, new Set(Array.isArray(st.sourceKeys?.[i]) ? st.sourceKeys[i] : []));
      const savedOutcomes = st.sourceOutcomeKeys?.[i] || {};
      this.sourceOutcomeKeys.set(src, Object.fromEntries(Object.entries(savedOutcomes).map(([k, v]) => [k, new Set(Array.isArray(v) ? v : [])])));
      if (!this.sourceOutcomeKeys.get(src).decided && Array.isArray(st.sourceDecidedKeys?.[i])) this.sourceOutcomeKeys.get(src).decided = new Set(st.sourceDecidedKeys[i]);
    });
    this.src = this.sources[st.src] || null; if (st.where) this.where = st.where;
    if (this.trace && Array.isArray(st.trace)) this.trace = st.trace;
    if (st.used?.tgstat?.length) this.tgstatServiceUsed = new Set(st.used.tgstat);
    if (st.used?.telemetr) this.telemetrServiceUsed = true;
    if (st.used?.apify?.length) this.apifyActorsUsed = new Set(st.used.apify);
    this.resumePath = Array.isArray(r.path) ? r.path.map((f) => ({ ...f })) : null;
  }

  /** The next frame of the position a resumed run goes back to, when it is of this kind (else the run is not where it was). */
  resumeTake(k) {
    if (!this.resumePath?.length) return null;
    if (this.resumePath[0]?.k !== k) throw new FatalError(`продолжение запуска не совпало со сценарием (${k} вместо ${this.resumePath[0]?.k}): сценарий изменился во время передачи`);
    return this.resumePath.shift();
  }

  /** The place of the step at hand: its own, its block's, the task's. */
  placeOf(s) { return placeName(s?.where) || this.inh[this.inh.length - 1] || this.defPlace; }

  /** The steps of a block, which inherit its place. */
  async runIn(s, steps) { this.inh.push(this.placeOf(s)); try { await this.run(steps); } finally { this.inh.pop(); } }

  /** A test run asks the core every few seconds whether it was cancelled from the editor (409 = cancelled): it stops then. */
  async testAlive() {
    if (!this.api.alive || Date.now() - (this.aliveAt || 0) < 4000) return;
    this.aliveAt = Date.now();
    const gone = await this.api.alive().then(() => false).catch((e) => / → (403|409) /.test(`${e?.message || e}`)); // released or finished on the core
    if (gone) throw new StopRun("cancel", "проверка отменена");
  }

  /**
   * The runtime's watchdog (max_minutes, the core closed the run, «Остановить»): the run ends at its next step or pause
   * slice, whatever the program does — closing the tabs alone never ended a loop of bookkeeping steps or a long pause.
   */
  abort(why) { this.stopWhy ||= `${why || "запуск остановлен"}`; }
  checkStop() {
    if (!this.stopWhy && this.runtimeDeadline && Date.now() >= this.runtimeDeadline) this.stopWhy = "runtime_limit_seconds_exceeded";
    if (this.stopWhy) { const e = new Error(this.stopWhy); e.code = "RUNTIME_STOPPING"; throw e; }
  }

  checkCollectionBudget(step) {
    const meta = this.program.collection_algorithm;
    if (!meta?.custom_template) return;
    if (Date.now() - this.collectionStartedAt >= Math.max(30, Number(meta.deadline_seconds) || 900) * 1000)
      throw new StopRun("ok", "достигнут срок браузерного алгоритма коллекции");
    if (step?.op === "goto" && this.collectionPagesUsed >= Math.max(1, Number(meta.page_limit) || 30))
      throw new StopRun("ok", "достигнут лимит страниц браузерного алгоритма коллекции");
  }

  recordCollectionPage(url, length) {
    if (!this.program.collection_algorithm?.custom_template) return;
    this.collectionPagesUsed++;
    this.collectionTokensUsed += Math.ceil(Math.max(0, Number(length) || 0) / 4);
    this.collectionJournal.push({ stage: "template_goto", url, state: "ok", rows: 0, token_estimate: this.collectionTokensUsed });
    if (this.collectionTokensUsed > Math.max(100, Number(this.program.collection_algorithm.token_limit) || 12000))
      throw new StopRun("ok", "достигнут лимит текста браузерного алгоритма коллекции");
  }

  /** A pause of the program, in slices with a stop check between them (a test run also asks the core whether it was cancelled). */
  async pauseCancellable(minS, maxS) {
    const ms = Math.max(minS, maxS) > minS ? (minS + Math.random() * (maxS - minS)) * 1000 : minS * 1000;
    const test = this.trace && this.api.alive, until = Date.now() + this.human.ms(ms);
    this.checkStop();
    while (Date.now() < until) { if (test) await this.testAlive(); await this.human.wait(Math.min(test ? 3000 : PAUSE_SLICE_MS, until - Date.now())); this.checkStop(); }
  }

  /** One row of the test report: which step (its number in the editor), how long, what it put into its variable. */
  traceStep(step, ms, err) {
    if (!this.trace || this.trace.length >= 400) return;
    const row = { p: step._p || "", op: step.op, ms };
    if (err) row.error = this.redact(`${err?.message || err}`).slice(0, 300);
    else if (step.into && step.into in this.vars) row.out = this.redact(this.blockTest ? blockPreview(this.vars[step.into]) : preview(this.vars[step.into], 1));
    if (this.trace.length === 399) row.note = "дальше шаги не записываются (400 строк)";
    this.trace.push(row);
  }

  log(m, extra = {}) { const row = this.redact({ t: new Date().toISOString().slice(11, 19), m, ...extra }); this.logFn(row); (this.rows ||= []).push(row); }

  /** The same error with the task's key values replaced by *** (its code and step kept: the report and «try» read them). */
  redactError(e) {
    const m = `${e?.message || e}`, clean = this.redact(m);
    if (clean === m) return e;
    const out = e instanceof Error ? e : new Error(m);
    try { out.message = clean; } catch (x) { const n = new Error(clean); n.code = e?.code; n.step = e?.step; return n; }
    return out;
  }

  async run(steps) {
    if ((steps === this.program.steps || this.program.collection_algorithm) && this.program.collection_algorithm
      && (!collectionStepsReadOnly(this.program.steps) || !collectionStepsReadOnly(Object.values(this.program.procedures || {}).flat()))) {
      throw new FatalError("алгоритм коллекции содержит взаимодействие с сайтом; шаги разрешены только для чтения");
    }
    // «Перейти к шагу» works between the program's top-level steps, a bounded number of times each
    const top = steps === this.program.steps, jumps = {};
    // ADR 136: a resumed run starts this list at the step it was handed over at (its jumps counted as before)
    const back = this.resumeTake("list"), from = back ? Math.max(0, Number(back.i) || 0) : 0;
    if (back?.jumps) Object.assign(jumps, back.jumps);
    if (back && from >= (steps || []).length) throw new FatalError("продолжение запуска не совпало со сценарием: шага, на котором он был передан, больше нет");
    // the pages the scenario will open, in order: a driver that can (the server browser) loads the next ones in background
    // tabs while this one is read (owner 22.10.2026: task #4 waited ~5 minutes for 8 sites one after another)
    if (top && !back && this.driver?.setPlan && !this.dry && !this.explore) this.driver.setPlan(plannedPages(this.program.steps));
    const list = steps || [];
    const frame = { k: "list", i: from, jumps }; this.stack.push(frame);
    try {
    for (let i = from; i < list.length; i++) {
      const step = list[i]; frame.i = i;
      const startedAt = Date.now(), at = i;
      const path = this.stack.filter((entry) => entry?.k === "list").map((entry) => Number(entry.i) + 1);
      this.currentStep = { index: path.length === 1 ? path[0] : path, op: `${step?.op || "step"}`.slice(0, 40) };
      if (top) { this.where = { step: i + 1, total: list.length, item: back && i === from ? this.where.item : null, items: back && i === from ? this.where.items : null }; this.progress(true); this.sourceAt(list, i); this.topStep = step; }
      try { await this.runOne(step, list, i, top, jumps, (to) => { i = to; }); }
      catch (e) {
        if (this.failureError !== e) { this.failureError = e; this.failureStep = this.currentStep || (e?.step?.op ? { op: `${e.step.op}`.slice(0, 40) } : null); }
        if (top) this.sourceFailed(e); throw e;
      }
      finally { if (top) { const ms = Date.now() - startedAt; this.stepMs[at] = (this.stepMs[at] || 0) + ms; if (this.src) this.src.ms += ms; } }
    }
    } finally { this.stack.pop(); }
    if (top) this.allSourcesFailed();
  }

  /**
   * ADR 112: the source a top-level step belongs to. The steps of one template («use») are one source only when they
   * produce a list; a goto belongs to a source only when its page segment reads list items. Scalar helper reads and gates
   * are ordinary steps. A jump back to a source's step goes on counting into it.
   */
  sourceAt(list, i) {
    const s = list[i] || {}, mark = s._src ? `${s._srci ?? ""}:${s._src}` : null;
    if (mark && this.src?.mark === mark) return;
    const procedures = this.program?.procedures || {};
    if (mark) {
      const group = list.slice(i).filter((x) => x?._src && `${x._srci ?? ""}:${x._src}` === mark);
      // Template provenance alone is not a source: a template must produce a list of items.
      const producesHere = s.op === "goto" ? gotoSegmentHasList(list, i, mark, procedures) : hasListSource([s], procedures);
      if (!hasListSource(group, procedures) || !producesHere) { this.src = null; return; }
    } else if (s.op === "goto") {
      // A page is a source only when this segment reads a list from it. Scalar helper reads, AI gates and waits
      // remain ordinary steps and cannot create empty-source warnings.
      if (!gotoSegmentHasList(list, i, null, procedures)) { this.src = null; return; }
    } else if (s.op === "try") {
      if (!hasListSource(s.steps || [], procedures)) { if (this.src && this.src.kind !== "goto") this.src = null; return; }
    } else if (!LIST_SOURCE_OPS.has(s.op)) {
      if (this.src && this.src.kind !== "goto") this.src = null;
      return;
    }
    // «Открыть страницу», then a «Попробовать» that only reads it (extract_list, no page of its own): the same source — it
    // belongs to the page source rather than becoming another source row.
    if (!mark && s.op === "try" && this.src?.kind === "goto" && !opensPage(s.steps)) return;
    if (!mark && s.op === "extract_list" && this.src?.kind === "goto") return;
    const id = mark || i;
    let src = this.srcBy.get(id);
    if (!src) {
      // a «Попробовать» around a template is named after the template; otherwise after the first site the source opens
      const inner = s.op === "try" ? (s.steps || []).find((x) => x?._src) : null;
      const literal = (steps) => { for (const x of steps || []) { if (!x) continue; if (READS.has(x.op) && typeof x.url === "string" && x.url && !x.url.includes("{{")) return x.url; const u = literal(x.steps) || literal(x.then) || literal(x.else); if (u) return u; } return ""; };
      // a template given its own address (one «RSS feed» template reading DOU) is named with that site too: the alert said
      // «Новые проекты Freelancehunt (RSS)» for a dead jobs.dou.ua feed (24.10.2026)
      // (an expanded template: its steps carry the same mark; the address is a literal «set» value or a step url among them)
      const urlIn = (x) => [x?.url, x?.value, x?.feed_url].find((v) => typeof v === "string" && /^https?:\/\//i.test(v) && !v.includes("{{")) || "";
      const own = (steps, m) => { for (const x of steps || []) { if (!x) continue; const same = !m || `${x._srci ?? ""}:${x._src}` === m; if (same && urlIn(x)) return urlIn(x); const u = own(x.steps, m); if (u) return u; } return ""; };
      const group = mark ? list.slice(i).filter((x) => x?._src && `${x._srci ?? ""}:${x._src}` === mark) : (s.steps || []);
      src = { step: i + 1, kind: mark ? "use" : s.op, mark, tpl: `${s._src || inner?._src || ""}`, host: hostOf(literal([s])), via: hostOf(own(group, mark || (inner ? `${inner._srci ?? ""}:${inner._src}` : null))), found: 0, new: 0, seen_before: 0, seen_reasons: { items: 0, same_run: 0 }, duplicates: 0, decided: 0, saved: 0, sent: 0, skipped: 0, unkeyed: 0, list_read: false, raw_keys: [], raw_key_count: 0, fp_sum: "0", fp_xor: "0", ms: 0, error: "" };
      this.sourceKeys.set(src, new Set()); this.sourceOutcomeKeys.set(src, {});
      this.srcBy.set(id, src); if (this.sources.length < 100) this.sources.push(src);
    }
    this.src = src;
  }

  /** A site the current source opened: names a source that had no address of its own («Открыть {{url}}»). */
  visit(url, meta = {}) {
    if (!this.src) return;
    if (!this.src.host) this.src.host = hostOf(url);
    this.sourceRequest(url, meta);
  }

  sourceRequest(url, meta = {}) {
    if (!this.src) return;
    const requestUrl = traceUrl(`${url || ""}`), at = meta.requested_at || new Date().toISOString();
    const headers = meta.headers && typeof meta.headers === "object" ? meta.headers : {};
    const etag = headers.etag || headers.ETag, modified = headers["last-modified"] || headers["Last-Modified"];
    const row = { request_url: requestUrl, requested_at: at, loaded_at: meta.loaded_at || null,
      ...(meta.final_url || meta.url ? { final_url: traceUrl(`${meta.final_url || meta.url}`) } : {}),
      ...(Number.isInteger(Number(meta.status)) && Number(meta.status) >= 100 && Number(meta.status) <= 599 ? { http_status: Number(meta.status) } : {}),
      ...(typeof meta.cache === "string" ? { cache: meta.cache.slice(0, 30) } : {}), ...(etag ? { etag: traceText(etag).slice(0, 250) } : {}), ...(modified ? { last_modified: traceText(modified).slice(0, 80) } : {}) };
    if (!this.src.request_url || this.src.request_url === requestUrl) {
      Object.assign(this.src, row); this.src.request_url = requestUrl;
      return;
    }
    const related = this.src.related_requests || [], last = related[related.length - 1];
    if (last?.request_url === requestUrl) Object.assign(last, row);
    else if (related.length < 5) related.push(row);
    this.src.related_requests = related;
  }

  /**
   * ADR 136: after «Открыть страницу» — did the page ask for a login this executor does not have? «login»: the address went
   * to a sign-in page the step did not ask for; «blank»: the page came back without any text (a page that shows nothing to a
   * visitor who is not logged in, as an admin page that only exits). null — an ordinary page.
   */
  async loginSignal(asked, len) {
    const cur = await this.driver.url().catch(() => "");
    const LOGIN = /(wp-login\.php|\/log-?in\b|\/sign-?in\b|\/signin\b|\/auth\/|\/accounts\/login|\/checkpoint\/|\/session\/new|\/users\/sign_in)/i;
    try { const a = new URL(asked), c = new URL(cur); if (LOGIN.test(c.pathname + c.search) && !LOGIN.test(a.pathname + a.search)) return { kind: "login", url: cur, host: hostOf(cur) || hostOf(asked) }; } catch (e) {}
    return Number(len) === 0 ? { kind: "blank", url: cur || asked, host: hostOf(cur || asked) } : null;
  }

  loginMessage(h) {
    const where = this.place === "client_browser" ? "войдите на этот сайт в своём браузере (где установлено расширение AI Worker)"
      : "войдите на рабочем столе ИИ-сотрудника или выполните этот шаг в браузере клиента (шаг → «Где выполнять» → «В браузере клиента»)";
    return h.kind === "login" ? `нужен вход на ${h.host}: страница перенаправила на вход (${h.url.slice(0, 200)}) — ${where}`
      : `страница ${h.url.slice(0, 200)} пустая — похоже, она показывает данные только после входа, которого здесь нет: ${where}`;
  }

  /**
   * A reading step came back empty on a page that asked for a login: a run that read nothing must not look like a success.
   * A sign-in page ends the run as «нужен вход»; a blank page is a warning of the run (report.warnings) — once per page.
   */
  loginHint(s) {
    const h = this.pageHint;
    if (!h || h.told) return;
    h.told = true;
    if (this.dry || this.explore) { (this.extractIssues ||= []).push(`${s.op}: ${this.loginMessage(h)}`); return; }
    if (h.kind === "login") throw new AuthRequiredError(this.loginMessage(h));
    const w = { kind: h.kind, host: h.host, url: h.url.slice(0, 300), op: s.op, place: this.place || this.defPlace, text: this.loginMessage(h) };
    if ((this.warnings ||= []).length < 5) this.warnings.push(w);
    this.log(`предупреждение: ${w.text}`);
  }

  /** Elements read from a site: the run's count and its source's, and which source each element came from. */
  read(rows, variable = "") {
    this.found += rows.length;
    const src = this.src; if (!src) return;
    src.found += rows.length;
    src.raw_count = (src.raw_count || 0) + rows.length;
    src.list_read = true;
    if (variable) this.listSources.set(variable, src);
    const seenHere = this.sourceKeys.get(src) || new Set(); this.sourceKeys.set(src, seenHere);
    for (const r of rows) {
      const k = r?.key == null ? "" : `${r.key}`; if (!k) { src.unkeyed = (src.unkeyed || 0) + 1; continue; }
      const sig = sourceKeySig(k), seenInSource = seenHere.has(sig), seenInRun = this.readKeys.has(k), db = this.seenMeta[k];
      if (src.raw_keys.length < 5 && !seenInSource) src.raw_keys.push(traceKey(k));
      if (!seenInSource) {
        seenHere.add(sig); src.raw_key_count += 1;
        const h = sourceKeyHash(k), mask = (1n << 64n) - 1n;
        src.fp_sum = ((BigInt(`0x${src.fp_sum || "0"}`) + h) & mask).toString(16);
        src.fp_xor = (BigInt(`0x${src.fp_xor || "0"}`) ^ h).toString(16);
        src.fingerprint = `${src.raw_key_count}:${src.fp_sum}:${src.fp_xor}`;
        const dateValue = r?.date || r?.published_at || r?.publishedAt || r?.created_at || r?.createdAt || r?.time;
        const dateMs = typeof dateValue === "number" ? (dateValue < 1e12 ? dateValue * 1000 : dateValue) : Date.parse(`${dateValue || ""}`);
        const previousMs = Date.parse(`${src.newest_item_at || ""}`);
        if (Number.isFinite(dateMs) && (!Number.isFinite(previousMs) || dateMs > previousMs)) src.newest_item_at = new Date(dateMs).toISOString();
        const outcomes = this.sourceOutcomeKeys.get(src) || {};
        if (!this.seen0.has(k) && !db && !seenInRun) { src.new += 1; this.newKeys.add(k); (outcomes.new ||= new Set()).add(sig); }
      }
      if (this.seen0.has(k) || db) {
        src.seen_before += 1; src.seen_reasons.items += 1;
        const outcomes = this.sourceOutcomeKeys.get(src) || {}; (outcomes.seen_before ||= new Set()).add(sig); this.sourceOutcomeKeys.set(src, outcomes);
        if ((src.seen_sample ||= []).length < 5) src.seen_sample.push({ key: traceKey(k), reason: "items", ...(Number(db?.run_id) ? { run_id: Number(db.run_id) } : {}) });
      } else if (seenInRun) {
        src.seen_before += 1; src.seen_reasons.same_run += 1;
        src.duplicates += 1;
        const outcomes = this.sourceOutcomeKeys.get(src) || {}; (outcomes.seen_before ||= new Set()).add(sig); this.sourceOutcomeKeys.set(src, outcomes);
        if ((src.seen_sample ||= []).length < 5) src.seen_sample.push({ key: traceKey(k), reason: "same_run" });
      }
      this.readKeys.add(k);
      if (this.keySrc.size < 20000 && !this.keySrc.has(k)) this.keySrc.set(k, src);
      if (this.keySources.size < 20000) { const sources = this.keySources.get(k) || new Set(); sources.add(src); this.keySources.set(k, sources); }
    }
  }

  /** A judged or saved element counts for the source it was read from (a merged list is judged after every source ran). */
  credit(key, what) {
    key = `${key ?? ""}`;
    let sources = key ? [...(this.keySources.get(key) || [])] : [];
    if (key && !sources.length) {
      const sig = sourceKeySig(key);
      sources = this.sources.filter((src) => this.sourceKeys.get(src)?.has(sig));
      if (sources.length && this.keySources.size < 20000) this.keySources.set(key, new Set(sources));
    }
    if (!sources.length && ((key && this.keySrc.get(key)) || this.src)) sources.push(this.keySrc.get(key) || this.src);
    if (what === "seen_before") {
      const sig = sourceKeySig(key); this.newKeys.delete(key);
      for (const src of sources) {
        const byType = this.sourceOutcomeKeys.get(src) || {}, seen = byType.seen_before || new Set();
        if (seen.has(sig)) continue;
        seen.add(sig); byType.seen_before = seen;
        if (byType.new?.delete(sig)) src.new = Math.max(0, (Number(src.new) || 0) - 1);
        src.seen_before = (Number(src.seen_before) || 0) + 1;
        src.seen_reasons ||= { items: 0, same_run: 0 }; src.seen_reasons.items = (Number(src.seen_reasons.items) || 0) + 1;
        if ((src.seen_sample ||= []).length < 5) src.seen_sample.push({ key, reason: "items" });
        this.sourceOutcomeKeys.set(src, byType);
      }
      return;
    }
    for (const src of sources) {
      if (["decided", "saved", "sent", "skipped"].includes(what)) {
        const byType = this.sourceOutcomeKeys.get(src) || {}, seen = byType[what] || new Set(), sig = sourceKeySig(key);
        if (seen.has(sig)) continue;
        seen.add(sig); byType[what] = seen; this.sourceOutcomeKeys.set(src, byType);
      }
      src[what] = (Number(src[what]) || 0) + 1;
    }
  }

  /** An error no «Попробовать» caught ends the run in the source it happened in (control signals are not its failure). */
  sourceFailed(e) {
    if (!this.src || this.src.error || CONTROL.includes(e?.code) || /Paused|Stopping|Yield/.test(`${e?.name || ""}`)) return;
    this.src.error = this.redact(`${e?.message || e}`).slice(0, 300);
  }

  shouldSkipEmptyRun() {
    const experiment = this.job.experiments?.task_no_new_data_skip;
    if (!experiment?.enabled || !experiment?.eligible || this.dry || this.explore || !this.emptySkipPlanSafe || this.newKeys.size) return false;
    return this.sources.length > 0 && this.sources.every((src) => src.list_read && !src.error && !src.unkeyed && (Number(src.new) || 0) === 0);
  }

  /** What the report carries: one row per source, named by its template or site («(2)» for a second one of the same name). */
  sourcesReport() {
    const seen = {};
    return this.sources.slice(0, 50).map((s) => {
      let name = s.tpl ? (s.via && !s.tpl.toLowerCase().includes(s.via.replace(/^www\./, "").split(".")[0]) ? `${s.tpl} · ${s.via}` : s.tpl) : s.host || `шаг ${s.step}`;
      seen[name] = (seen[name] || 0) + 1; if (seen[name] > 1) name = `${name} (${seen[name]})`;
      const status = s.error ? "error" : s.found || s.saved ? "ok" : "empty";
      const { fp_sum, fp_xor, raw_keys, ...row } = s;
      return { ...row, name, status, ...(s.error ? { error: s.error } : {}), found: s.found, raw_count: s.raw_count || s.found, new: s.new || 0,
        seen_before: s.seen_before || 0, seen_reasons: s.seen_reasons || { items: 0, same_run: 0 }, seen_sample: s.seen_sample || [], keys_sample: raw_keys || [], key_count: s.raw_key_count || 0,
        fingerprint: s.fingerprint || "", decided: s.decided, saved: s.saved, sent: s.sent || 0, skipped: s.skipped || 0, ms: s.ms, step: s.step };
    });
  }

  /** Every list source of the run failed: the run read nothing, it is not «успешно». */
  allSourcesFailed() {
    if (this.dry || this.explore || this.trace || !this.sources.length || !this.sources.every((s) => s.error)) return;
    const rows = this.sourcesReport();
    const why = rows.map((r) => `${r.name} — ${r.error}`).join("; ");
    throw new StepError(`ни один источник не прочитан (${rows.length} из ${rows.length}): ${why}`.slice(0, 1400), { op: "try" });
  }

  /** Tell the core where the run is: at once on a new top-level step, otherwise at most every 4 s. */
  progress(force = false) {
    if (!this.progressFn || (!force && Date.now() - this.progressAt < 4000)) return;
    this.progressAt = Date.now();
    Promise.resolve().then(() => this.progressFn({ ...this.where })).catch(() => {});
  }

  async runOne(step, list, i, top, jumps, jumpTo) {
    // ADR 136: a step of the other place ends this executor's part before it is counted or touched — it runs once, there.
    // A resumed run re-enters the blocks on its way back (resumePath): they are not judged again here.
    if (this.mixed && !this.resumePath?.length && bound(step) && this.placeOf(step) !== this.place)
      throw new Handover(this.placeOf(step), this.stack.map((f) => ({ ...f, ...(f.loop ? { empty: f.loop.empty, loop: undefined } : {}), ...(f.jumps ? { jumps: { ...f.jumps } } : {}) })), step.op);
    if (this.resumePath?.length && !RESUMABLE.has(step.op)) throw new FatalError("продолжение запуска не совпало со сценарием: на месте блока другой шаг");
    {
      // the run's action budget is spent: it ends well — what it found is kept, the rest is done by the next scheduled run
      // (elements already judged are skipped there); a failure here only made the core retry the same work every few minutes
      if (!BOOKKEEPING.has(step.op) && ++this.actions > this.maxActions) throw new StopRun("ok", `достигнут предел ${this.maxActions} действий за запуск — продолжит в следующий запуск`);
      if (++this.steps > this.maxSteps) throw new StopRun("ok", `выполнено ${this.maxSteps} шагов сценария за запуск (повтор зациклился?) — продолжит в следующий запуск`);
      if (this.steps % YIELD_EVERY === 0) await new Promise((r) => setTimeout(r, 0));
      this.checkStop();
      this.checkCollectionBudget(step);
      if (EMPTY_SKIP_MODEL_STEPS.has(step.op) && this.shouldSkipEmptyRun()) {
        this.experimentEffects.task_no_new_data_skip = { applied: true };
        this.log("Пустой запуск: новых элементов нет, шаги ИИ пропущены.");
        throw new StopRun("ok", "Пустой запуск: новых элементов нет.");
      }
      if (step.op === "jump") {
        // a test up to this very step: reaching it is the end, the jump is not taken
        if (this.trace && step._stop) { this.traceStep(step, 0); throw new TestReached(); }
        if (!top) return;
        jumps[i] = (jumps[i] || 0) + 1;
        if (jumps[i] > (step.max || 10)) { this.log(`переход к шагу ${step.to}: достигнут предел ${step.max || 10} раз, иду дальше`); return; }
        const to = (step.to | 0) - 1;
        if (to < 0 || to >= list.length) throw new FatalError(`переход к несуществующему шагу ${step.to}`);
        this.log(`переход к шагу ${step.to}`);
        jumpTo(to - 1);
        return;
      }
      const templateTestSave = this.readOnly && step.op === "save" && !!this.job.params?.step_run_test_mode;
      if (this.blockTest && BLOCK_TEST_ACTIONS.has(step.op) && !templateTestSave) {
        await this.testAlive();
        const record = { op: step.op, path: step._p || "", would_do: true };
        this.would.push(record); this.log(`в read-only проверке пропущено действие «${step.op}»`, { path: record.path });
        this.traceStep(step, 0);
        if (step._stop) throw new TestReached();
        return;
      }
      if (!this.trace) { await this.step(step); return; }
      await this.testAlive();
      const t0 = Date.now();
      try { await this.step(step); }
      catch (e) {
        // «break» or «stop» as the chosen step: the test reached it — it ends here instead of running what follows
        if (step._stop && (e?.code === "BREAK" || (e?.code === "STOP_RUN" && e.mode !== "cancel"))) { this.traceStep(step, Date.now() - t0); throw new TestReached(); }
        if (!["BREAK", "TEST_REACHED", "STOP_RUN"].includes(e?.code)) this.traceStep(step, Date.now() - t0, e);
        throw e;
      }
      this.traceStep(step, Date.now() - t0);
      if (step._stop) throw new TestReached();
    }
  }

  async callProcedure(name, s = null) {
    const steps = this.program.procedures?.[name];
    if (!steps) throw new FatalError(`в сценарии нет процедуры «${name}»`);
    this.resumeTake("call");
    this.stack.push({ k: "call", name });
    try { if (s) await this.runIn(s, steps); else await this.run(steps); } finally { this.stack.pop(); }
  }

  /** The core's last word before a submit: a pause of the employee or the task in the middle of a run stops it here. */
  async permitted(step) {
    if (!step.submit || !this.api.permit) return true;
    const key = `${getPath(this.vars, "item.key") || ""}`;
    const actionId = `a:${++this.permitSeq}`;
    const r = await this.api.permit(key, actionId).catch((e) => ({ ok: false, reason: `${e?.message || e}` }));
    if (!r?.ok) { this.allowSubmit = false; this.log(`отправка остановлена: ${r?.reason || "нет разрешения"}`); return false; }
    // an element without its own key is judged under the core's surrogate: its outcome goes under that key
    this.permitKey = typeof r.key === "string" && r.key !== "" ? r.key : key;
    this.permitActionId = typeof r.action_id === "string" && r.action_id !== "" ? r.action_id : actionId;
    if (!step.permitOnly && !this.submits.has(this.permitKey)) this.submits.set(this.permitKey, { state: "permitted" });
    return true;
  }

  /**
   * A submitting step (ADR 110): the intent is on the executor's disk before the action and «done» right after it. An
   * action that breaks off (the network, a closed tab, the process stopping) leaves the element «unknown»: reported so, never
   * tried again by this run or the next. A dry run and a step that does not submit just act.
   */
  async submitting(step, act) {
    if (!step.submit || this.dry) return act();
    const key = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
    const sub = this.submits.get(key) || {}; this.submits.set(key, sub);
    sub.seq ??= ++this.seq; sub.state = "intent";
    await this.journal?.intent?.({ seq: sub.seq, key, op: step.op });
    let out;
    try { out = await act(); }
    catch (e) {
      if (e?.deliveryOutcome === "not_sent") {
        sub.state = "not_sent";
        sub.error = `${e?.message || e}`.split("\n")[0].slice(0, 300);
      } else {
        sub.state = "unknown";
        sub.error = e?.deliveryOutcome === "uncertain" ? `${e?.message || e}`.split("\n")[0].slice(0, 300)
          : `обрыв во время отправки: ${`${e?.message || e}`.split("\n")[0].slice(0, 200)}`;
      }
      throw e;
    }
    sub.state = "done"; this.submitted = true;
    await this.journal?.done?.({ seq: sub.seq, key });
    return out;
  }

  /** The outcome of one element, once: sent / not sent, or unknown when its submitting step broke off. */
  async record(key, ok, error = "") {
    key = `${key ?? ""}`;
    const sub = this.submits.get(key); this.submits.delete(key);
    const outcome = sub && (sub.state === "unknown" || sub.state === "intent") ? "uncertain" : sub?.state === "not_sent" ? "not_sent" : ok ? "sent" : "not_sent";
    const rawReason = outcome === "sent" ? "" : outcome === "uncertain" ? sub.error || error || "исход отправки неизвестен; проверьте вручную"
      : sub?.state === "not_sent" ? sub.error || error || this.missingSubmitReason() : error || this.missingSubmitReason();
    let detail = null;
    if (outcome !== "sent") {
      try { detail = await this.deliveryFailureDetail(rawReason); }
      catch {
        // Diagnostics must never prevent the delivery outcome from reaching the outbox/core.
        // Keep a minimal, safe detail when the page snapshot or its formatter itself fails.
        let safeReason = "Не удалось получить диагностику сбоя отправки.";
        try { safeReason = failureText(rawReason, this.redact).slice(0, 300) || safeReason; } catch { /* retain generic safe reason */ }
        const step = this.failureStep || this.currentStep;
        const snapshot = {};
        try { const url = await this.driver?.url?.(); if (url) snapshot.url = traceUrl(failureText(url, this.redact)).split(/[?#]/)[0].slice(0, 300); } catch { /* snapshot remains partial */ }
        try { const title = await this.driver?.title?.(); if (title) snapshot.title = failureText(title, this.redact).slice(0, 100); } catch { /* snapshot remains partial */ }
        detail = { reason: safeReason, ...(step ? { step: { ...(step.index != null ? { index: step.index } : {}), op: `${step.op || ""}`.slice(0, 40), ...(step.path ? { path: `${step.path}`.slice(0, 180) } : {}) } } : {}), at: new Date().toISOString(), snapshot };
      }
    }
    const reason = detail?.reason || "";
    const entry = { key, ok: outcome === "sent", error: reason, seq: sub?.seq ?? ++this.seq, outcome };
    if (outcome === "uncertain") entry.uncertain = true;
    if (detail) entry.detail = detail;
    this.sent.push(entry);
    if (this.journal?.sent) await this.journal.sent(entry).catch((e) => this.log(`журнал отправок: ${e?.message || e}`));
    return entry;
  }

  /**
   * At the end of the run, whatever ended it: every allowed element still without an outcome gets one — a step done outside
   * a loop is «sent», one that broke off is «unknown», one allowed and never reached is «not sent». The core then has the
   * whole truth and never has to guess (it marks «unknown» only what a run that fell never reported).
   */
  async settle() {
    for (const [key, sub] of [...this.submits]) await this.record(key, sub.state === "done", sub.error || this.missingSubmitReason());
  }

  missingSubmitReason() {
    const submit = findSubmitStep(this.program?.procedures?.respond || [], [], this.program?.procedures || {});
    return submit ? `Шаг отправки не достигнут: процедура respond, шаг ${submit.index.join(".")} (${submit.op}).`
      : "Процедура respond завершилась без шага отправки.";
  }

  bidFormMissing(error) {
    return /(не дождал(?:ся|ись)|не найден(?:\s+элемент|\s+совпадени|\s+кнопк)|элемент[^\n]{0,80}не найден|no element|element[^\n]{0,80}not found|waiting for selector|timeout[^\n]{0,80}(?:selector|locator)|selector[^\n]{0,80}visible)/iu.test(`${error?.message || error || ""}`);
  }

  async closedBidFailure(error) {
    const sending = this.decision?.action === "send" || (this.allowSubmit && getPath(this.vars, "d.action") === "send");
    const errorText = `${error?.message || error || ""}`;
    const pageState = error?.page || error?.page_state || error?.pageState || null;
    const pageHttpError = /^(?:page_)?http_error$/i.test(`${pageState || ""}`) || error?.page_http_error === true
      || /PAGE_HTTP_ERROR/i.test(`${error?.code || ""} ${errorText}`) || (this.pageHttpStatus >= 400 && this.pageHttpStatus <= 499);
    if (this.dry || this.submitted || !sending || (!pageHttpError && !this.bidFormMissing(error))) return null;
    const key = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
    const submit = this.submits.get(key);
    if (submit && submit.state !== "permitted") return null; // once the action starts, its outcome is never reclassified as a safe skip
    const url = await this.driver?.url?.().catch(() => "") || `${getPath(this.vars, "item.url") || ""}`;
    const text = await this.driver?.pageText?.().catch(() => "") || "";
    const result = classifyBidTarget({ url, status: this.pageHttpStatus, pageState, pageHttpError,
      errorCode: error?.code, text: `${text}`.slice(0, 16000) });
    return result?.reason || null;
  }

  async recordSkippedBid(key, reason) {
    key = `${key ?? ""}`;
    this.submits.delete(key);
    const entry = { key, ok: false, error: `${reason}`.slice(0, 300), seq: ++this.seq, outcome: "skipped" };
    this.sent.push(entry);
    if (this.journal?.sent) await this.journal.sent(entry).catch((e) => this.log(`журнал отправок: ${e?.message || e}`));
    this.log(reason, { key });
  }

  async deliveryFailureDetail(reason) {
    const safe = (value, limit) => {
      let text = `${value ?? ""}`;
      for (const typed of [...(this.diagnosticValues || [])].sort((a, b) => b.length - a.length)) text = text.split(typed).join('[redacted]');
      return failureText(text, this.redact).slice(0, limit);
    };
    const read = async (method, fallback) => { try { return typeof this.driver?.[method] === "function" ? await this.driver[method]() : fallback; } catch { return fallback; } };
    let raw = null;
    try {
      if (typeof this.driver?.diagnosticSnapshot === "function") raw = await this.driver.diagnosticSnapshot();
      else if (typeof this.driver?.inPage === "function") raw = await this.driver.inPage("snapshotInPage", { diagnostic: true });
      else if (typeof this.driver?.page?.evaluate === "function") raw = await this.driver.page.evaluate(snapshotInPage, { diagnostic: true });
      else raw = null;
    } catch { raw = null; }
    const url = raw?.url || await read("url", "") || "";
    const title = raw?.title || await read("title", "") || "";
    const rawErrors = await read("fieldErrors", []);
    const fields = (Array.isArray(raw?.form_fields) ? raw.form_fields : []).slice(0, 12).map((field) => {
      const label = safe(field?.label || "Поле формы", 70) || "Поле формы";
      const masked = !!field?.masked || FAILURE_SECRET_LABEL.test(label);
      return { label, filled: !!field?.filled, ...(masked ? { masked: true } : {}) };
    });
    const errors = (Array.isArray(rawErrors) ? rawErrors : []).slice(0, 5).map((item) => {
      const field = safe(item?.field || "Форма", 60), message = safe(item?.message || "", 150);
      return message ? `${field}: ${message}`.slice(0, 200) : "";
    }).filter(Boolean);
    const snapshot = {
      ...(url ? { url: traceUrl(safe(url, 500)).split(/[?#]/)[0].slice(0, 300) } : {}),
      ...(title ? { title: safe(title, 100) } : {}),
      ...(fields.length ? { fields } : {}), ...(errors.length ? { errors } : {}),
      ...(raw?.status_excerpt ? { status: safe(raw.status_excerpt, 280) } : {}),
      ...(raw?.visible_excerpt ? { excerpt: safe(raw.visible_excerpt, 280) } : {}),
    };
    while (jsonBytes(snapshot) > 1800) {
      if (snapshot.fields?.length) snapshot.fields.pop();
      else if (snapshot.errors?.length) snapshot.errors.pop();
      else if (snapshot.status) snapshot.status = snapshot.status.slice(0, Math.floor(snapshot.status.length / 2));
      else if (snapshot.title) snapshot.title = snapshot.title.slice(0, Math.floor(snapshot.title.length / 2));
      else if (snapshot.url) snapshot.url = snapshot.url.slice(0, Math.floor(snapshot.url.length / 2));
      else break;
    }
    const missingSubmit = findSubmitStep(this.program?.procedures?.respond || [], [], this.program?.procedures || {});
    const notReached = !this.failureStep && !this.submitted && reason === this.missingSubmitReason();
    const step = this.failureStep || (notReached && missingSubmit ? { ...missingSubmit, not_reached: true } : this.currentStep);
    return { reason: safe(reason || this.missingSubmitReason(), 300), ...(step ? { step: { index: step.index, op: safe(step.op, 40), path: safe(step.path || (Array.isArray(step.index) ? step.index.join(".") : step.index), 180), selector: safe(step.selector || "", 200), ...(step.text ? { text: safe(step.text, 120) } : {}), ...(step.not_reached ? { not_reached: true } : {}) } } : {}), at: new Date().toISOString(), snapshot };
  }

  /** A submit stays pending until the site confirms it; visible form errors are not_sent, a timeout is uncertain. */
  /** The page text just before a submit click: an error phrase already there (a hint, an old notice) is not this submit's error (AW-192). */
  async textBeforeSubmit(confirm) {
    // the same for the error selector: Facebook's composer holds a [role=alert] link preview («Предпросмотр ссылки на креатив»)
    // before «Опубликовать» is clicked — it is not this submit's error (task 10 items marked «не отправлено» 25–26.10.2026)
    this.confirmErrorBefore = "";
    this.confirmAppearBefore = null;
    if (confirm?.error) {
      const sel = template(confirm.error, this.vars);
      if (await this.driver.count(sel).catch(() => 0) > 0 && await this.driver.isVisible(sel).catch(() => false))
        this.confirmErrorBefore = `${await this.driver.read(sel, { attr: "text", timeout: 1000 }).catch(() => "") || ""}`.replace(/\s+/g, " ").trim().slice(0, 300);
    }
    if (confirm?.appear && confirm?.appear_changed) this.confirmAppearBefore = await this.driver.count(template(confirm.appear, this.vars)).catch(() => 0);
    return confirm?.error_text ? `${await this.driver.pageText().catch(() => "") || ""}` : "";
  }

  async confirmSubmit(confirm, step, before = "") {
    const gone = template(confirm.gone, this.vars), appear = confirm.appear ? template(confirm.appear, this.vars) : "";
    const error = confirm.error ? template(confirm.error, this.vars) : "";
    const successText = confirm.success_text ? new RegExp(template(confirm.success_text, this.vars), "i") : null;
    const errorText = confirm.error_text ? new RegExp(template(confirm.error_text, this.vars), "i") : null;
    const seconds = Math.max(1, Math.min(60, Number(confirm.timeout) || 30));
    const until = Date.now() + seconds * 1000;
    const message = `${template(confirm.message || "отправка не подтвердилась", this.vars)}`.trim() || "отправка не подтвердилась";
    const errorMessage = `${template(confirm.error_message || message, this.vars)}`.trim() || message;
    const timeoutMessage = `${template(confirm.timeout_message || message, this.vars)}`.trim() || message;
    const fail = (why, outcome = "not_sent", kind = "default") => {
      const prefix = kind === "error" ? errorMessage : (kind === "timeout" ? timeoutMessage : message);
      const e = new StepError(`${prefix}: ${why}`, step);
      e.code = "ENVIRONMENT";
      e.deliveryOutcome = outcome;
      throw e;
    };
    const errorDetails = async (banner) => {
      let fields = [];
      try { fields = typeof this.driver.fieldErrors === "function" ? await this.driver.fieldErrors(confirm.scope ? template(confirm.scope, this.vars) : null) : []; } catch {}
      const rows = Array.isArray(fields) ? fields : [];
      const specific = rows.filter((row) => row?.field !== "Форма");
      const fieldText = (specific.length ? specific : rows).slice(0, 5).map(({ field, message }) => {
        const label = `${this.redact(`${field || "Поле формы"}`)}`.replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
        const detail = `${this.redact(`${message || ""}`)}`.replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
        return detail ? `поле «${label || "Поле формы"}»: ${detail}` : "";
      }).filter(Boolean).join("; ");
      const bannerText = `${this.redact(`${banner || ""}`)}`.replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 320);
      return [fieldText, bannerText ? `сайт показал ошибку: «${bannerText}»` : "сайт показал сообщение об ошибке"].filter(Boolean).join("; ");
    };
    let errorSince = 0, errorSaid = "";
    for (;;) {
      if (error) {
        const n = await this.driver.count(error);
        const visible = n > 0 && await this.driver.isVisible(error);
        // the site's own words go into the report: «показал ошибку» alone left the owner guessing (task 10, 24.10.2026)
        // a status while the site is still working is not an error: Facebook keeps «Публикация» in [role=alert] while a long
        // post is being published (28.10.2026, twice). Failing early closed the page and cancelled the post, so an error must
        // stay visible for 15 s while the form is still open; a real error stays until the timeout anyway
        if (visible) {
          const said = `${await this.driver.read(error, { attr: "text", timeout: 1000 }).catch(() => "") || ""}`.replace(/\s+/g, " ").trim().slice(0, 300);
          if (!said || said !== this.confirmErrorBefore) {
            if (said !== errorSaid) { errorSince = Date.now(); errorSaid = said; }
            const stillOpen = !gone || ((await this.driver.count(gone)) > 0 && await this.driver.isVisible(gone));
            if (Date.now() - errorSince >= 15000 && stillOpen) fail(await errorDetails(said), "not_sent", "error");
          } else errorSaid = "";
        } else errorSaid = "";
      }
      const bodyText = successText || errorText ? `${await this.driver.pageText().catch(() => "") || ""}` : "";
      const said = errorText ? newErrorFragment(errorText, before, bodyText) : "";
      if (said) fail(await errorDetails(said), "not_sent", "error");
      if (successText?.test(bodyText)) return;
      // a confirm without «gone» (success text only, e.g. Pinterest «Опубликовать») never counts an empty selector: that threw
      // «Unexpected token "" while parsing css selector ""» after every pin of task 170 was published (02.11.2026)
      const matches = gone ? await this.driver.count(gone) : 0;
      const isGone = !gone || matches === 0 || !await this.driver.isVisible(gone);
      const appearCount = appear ? await this.driver.count(appear) : 0;
      const didAppear = !appear && !successText || Boolean(appear && (confirm.appear_changed
        ? appearCount > Number(this.confirmAppearBefore || 0)
        : appearCount > 0 && await this.driver.isVisible(appear)));
      if (isGone && didAppear) return;
      // the generic interpreter names no site (a Facebook post was reported as «Freelancehunt не подтвердил…»); an alert still
      // visible at the timeout is the site's own words, so the report quotes it instead of the bare timeout
      if (Date.now() >= until) {
        const uncertain = confirm.timeout_outcome === "uncertain";
        fail(errorSaid ? await errorDetails(errorSaid) : `${isGone ? "форма закрылась, но подтверждение не появилось" : "окно не закрылось"} за ${seconds} с${uncertain ? "; проверьте вручную" : ""}`,
          uncertain ? "uncertain" : "not_sent", errorSaid ? "error" : "timeout");
      }
      await this.testAlive(); this.checkStop();
      await this.human.wait(Math.min(500, until - Date.now()));
    }
  }

  submitBlocked(step) {
    if (!step.submit) return false;
    if (this.dry || !this.allowSubmit) { this.log(`пропущена отправка (${step.op}${step.selector ? " " + this.selectorName(step.selector) : ""}): ${this.dry ? "пробный прогон" : "нет разрешения"}`); return true; }
    return false;
  }

  selectorName(selector) { return selector && typeof selector === "object" ? `${selector.by || "name"} «${(selector.any || []).join(" / ") }»` : `${selector || ""}`; }

  /** The step's selector with variables resolved; semantic bindings become one unique CSS path in the current document. */
  async selector(step, missingOk = false) {
    const raw = step.selector;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const binding = { ...raw, any: Array.isArray(raw.any) ? raw.any.map((v) => template(v, this.vars)) : raw.any };
      try {
        const resolved = await this.driver.semanticSelector(binding);
        if (!resolved && !missingOk) throw new StepError(`не найден элемент по ${this.selectorName(raw)}`, step);
        return resolved;
      } catch (error) {
        if (["AMBIGUOUS_BINDING", "BAD_BINDING"].includes(error?.code)) throw new StepError(error.message, step);
        throw error;
      }
    }
    return template(raw, this.vars);
  }

  /** A relative address of a step against the current page (or the program's start before the first page). */
  async resolve(raw, fallbackToStart = true) {
    const cur = await this.driver.url();
    return new URL(raw, !fallbackToStart ? cur : (cur && cur !== "about:blank" ? cur : (this.program.start_url || undefined))).toString();
  }

  /** A condition on a variable, or on the page: an element (exists / visible / absent / stable — its count stopped changing), page text, the address. */
  async cond(c, polling = false) {
    if (c.selector) {
      const sel = await this.selector({ selector: c.selector }, true);
      if (!sel) return c.state === "absent";
      const n = await this.driver.count(sel).catch(() => 0);
      if (c.state === "absent") return n === 0;
      if (c.state === "visible") return n > 0 && await this.driver.isVisible(sel).catch(() => false);
      if (c.state === "stable") { const key = c.selector, prev = (this.stable ||= {})[key]; this.stable[key] = n; return polling ? n > 0 && prev === n : n > 0; }
      return n > 0;
    }
    if (c.text) { const t = await this.driver.pageText().catch(() => ""); try { return new RegExp(c.text, "iu").test(t); } catch (e) { return t.toLowerCase().includes(`${c.text}`.toLowerCase()); } }
    if (c.url) return (await this.driver.url()).toLowerCase().includes(template(c.url, this.vars).toLowerCase());
    return condition(c, this.vars);
  }

  /** Waits for the step's element to be visible: its selector, or null for a missing optional element. */
  async visible(step, timeout = 12000) {
    if (step.selector && typeof step.selector === "object" && !Array.isArray(step.selector)) {
      const until = Date.now() + timeout;
      do {
        const sel = await this.selector(step, true);
        if (sel && await this.driver.count(sel).catch(() => 0) > 0 && await this.driver.isVisible(sel).catch(() => false)) return sel;
        if (this.trace && this.api.alive) await this.testAlive();
        if (Date.now() < until) await this.human.wait(Math.min(250, until - Date.now()));
      } while (Date.now() < until);
      if (step.optional) { this.log(`нет элемента ${this.selectorName(step.selector)}, шаг необязательный`); return null; }
      throw new StepError(`не найден элемент по ${this.selectorName(step.selector)}`, step);
    }
    const sel = await this.selector(step);
    // a test run waits in slices: a cancelled check stops within seconds, not after the step's whole timeout
    if (this.trace && this.api.alive && timeout > 5000) {
      const until = Date.now() + timeout;
      while (Date.now() < until) {
        await this.testAlive();
        try { await this.driver.waitFor(sel, { state: "visible", timeout: Math.min(4000, until - Date.now()) }); return sel; } catch (e) { if (Date.now() >= until) break; }
      }
      if (step.optional) { this.log(`нет элемента ${step.selector}, шаг необязательный`); return null; }
      throw new StepError(`не найден элемент «${step.selector}»`, step);
    }
    try { await this.driver.waitFor(sel, { state: "visible", timeout }); return sel; }
    catch (e) { if (step.optional) { this.log(`нет элемента ${step.selector}, шаг необязательный`); return null; } throw new StepError(`не найден элемент «${step.selector}»`, step); }
  }

  // a step that writes into a dotted name («data.items») writes into that nested place, where getPath reads it — one rule
  // for every step's «into», so a for_each after filter/dedupe sees the cleaned list, not the original one
  async step(s) {
    const target = diagnosticTarget(s);
    this.currentStep = { ...(this.currentStep?.index != null ? { index: this.currentStep.index } : {}), op: `${s?.op || ""}`, path: `${s?._template?.step_path || s?._p || this.runtimeStepPath()}`, aiPath: `${s?._ai_path || s?._template?.step_path || s?._p || this.runtimeStepPath()}`,
      ...(s?._template ? { template: { ...s._template } } : {}), ...target };
    if (["type", "set_value", "select"].includes(s.op)) {
      const typed = template(s.value ?? s.text ?? "", this.vars);
      if (typed) (this.diagnosticValues ||= new Set()).add(`${typed}`);
    }
    const w = this.window;
    if (w && WINDOW_OPS.has(s.op)) await w.enter(this.driver.tab);
    else if (w && WINDOW_FREE_SLOW.has(s.op)) await w.leave();
    if (w?.unsafe) { this.abort("браузерная операция отменена"); this.checkStop(); }
    if (["goto", "open_tab", "back", "reload"].includes(s.op)) { this.pageHint = null; this.pageHttpStatus = null; }
    try { await this.stepOp(s); }
    catch (e) {
      const failedStatus = Number(e?.sourceMeta?.status);
      if (Number.isInteger(failedStatus) && failedStatus >= 100 && failedStatus <= 599) this.pageHttpStatus = failedStatus;
      // a step that found nothing on a page that sent the run to a sign-in form: the login is missing, not the selector
      if (e?.code === "STEP_FAILED" && this.pageHint?.kind === "login" && !this.dry && !this.explore) throw new AuthRequiredError(this.loginMessage(this.pageHint));
      throw e;
    } finally { nestDotted(this.vars); }
    if (w && WINDOW_OPS.has(s.op)) await w.handOver(this.driver.tab);
  }

  runtimeStepPath() {
    return this.stack.map((frame) => {
      if (frame.k === "list") return `step:${Number(frame.i) + 1}`;
      if (frame.k === "each") return `item:${Number(frame.n) + 1}`;
      if (frame.k === "if") return `branch:${frame.b}`;
      if (frame.k === "call") return `procedure:${frame.name}`;
      if (frame.k === "rep") return `repeat:${frame.n}`;
      if (frame.k === "try") return `try:${frame.b}`;
      return "";
    }).filter(Boolean).join("/") || "step:1";
  }

  /**
   * «Открыть страницу» without the browser: the runtime downloads the HTML itself (as curl does), directly or through a
   * proxy of the platform pool, and the page shows exactly that HTML at the real address — the next steps read it as usual.
   */
  async plain(url, viaProxy) {
    const configured = viaProxy ? (this.job.proxies || []) : [null];
    if (viaProxy && !configured.length) throw new StepError("прокси не настроены — откройте страницу в браузере или простым запросом без прокси", { op: "goto" });
    const offset = viaProxy ? this.proxyCursor++ % configured.length : 0;
    const proxies = [...configured.slice(offset), ...configured.slice(0, offset)];
    const configuredIds = viaProxy ? (this.job.proxy_ids || []) : [];
    const proxyIds = [...configuredIds.slice(offset), ...configuredIds.slice(0, offset)];
    const collectProxyResult = (result) => {
      for (const id of Array.isArray(result?.proxyFailures) ? result.proxyFailures : []) if (Number.isInteger(Number(id)) && Number(id) > 0) this.proxyFailures.add(Number(id));
      for (const block of Array.isArray(result?.proxyBlocks) ? result.proxyBlocks : []) {
        if (block && ["own", "platform"].includes(block.source) && ["http_403", "http_429", "captcha", "timeout", "proxy_error"].includes(block.reason))
          this.proxyBlocks.set(`${block.source}:${block.reason}`, { source: block.source, reason: block.reason });
      }
    };
    let r;
    try { r = await this.driver.openPlain(url, { proxies, proxyIds, proxySource: this.job.proxy_source || 'platform' }); collectProxyResult(r); }
    catch (e) {
      collectProxyResult(e);
      if (e?.sourceMeta) this.sourceRequest(url, e.sourceMeta);
      throw e;
    }
    this.log(`открыта простым запросом${viaProxy ? " через прокси" : ""}: ${url} (${Math.round((r?.size || 0) / 1024)} КБ)`);
    return r;
  }

  /** URL identity for an item page: preserve its query, but ignore fragments and credentials. */
  itemPageUrl(raw, base = undefined) {
    try {
      const u = new URL(`${raw || ""}`, base);
      if (!["http:", "https:"].includes(u.protocol)) return "";
      u.username = ""; u.password = ""; u.hash = "";
      return u.toString();
    } catch { return ""; }
  }

  currentItem() {
    if (!Number(this.where?.item)) return null;
    const item = this.vars?.item;
    return item && typeof item === "object" && !Array.isArray(item) && typeof item.url === "string" && item.url.trim() ? item : null;
  }

  isSignInPage(rawUrl, text = "") {
    try {
      const url = new URL(`${rawUrl || ""}`);
      const host = url.hostname.toLowerCase();
      const path = decodeURIComponent(url.pathname).toLowerCase();
      if (/^(?:auth|login|signin|sso|accounts?)\./i.test(host)
        || /(?:^|\/)(?:wp-login\.php|log-?in(?:\.php)?|sign-?in|signin|sign-?up|signup|register|auth|oauth|checkpoint|session\/new|users\/sign_in)(?:\/|$)/i.test(path)) return true;
    } catch { /* text can still identify a sign-in screen without a usable URL */ }
    const body = `${text || ""}`.replace(/\s+/g, " ").slice(0, 4000);
    return /(?:^|\b)(?:sign[\s-]*in|log[\s-]*in|login\s+to\s+continue|please\s+(?:sign|log)[\s-]+in|authentication\s+required|войдите\s+в\s+(?:аккаунт|систему)|вход\s+в\s+аккаунт|требуется\s+вход)(?:\b|$)/i.test(body);
  }

  markItemIncomplete(item) {
    if (!item || typeof item !== "object") return;
    item._source_complete = false;
    item._incomplete_reason = "страница требует входа";
    for (const key of ["_final_url", "_canonical_url"]) if (this.isSignInPage(item[key])) delete item[key];
  }

  async itemPageOpened(item, finalUrl, pageText = "") {
    const final = this.itemPageUrl(finalUrl);
    if (!item || !final) { this.detailPage = null; return; }
    const body = pageText || (this.isSignInPage(final) ? "" : await this.driver.pageText().catch(() => ""));
    if (this.isSignInPage(final, body)) {
      this.markItemIncomplete(item);
      this.detailPage = null;
      return false;
    }
    item._final_url = final;
    delete item._incomplete_reason;
    delete item._canonical_url;
    for (const [selector, attr] of [["link[rel='canonical']", "href"], ["meta[property='og:url']", "content"]]) {
      try {
        if (!(await this.driver.count(selector).catch(() => 0))) continue;
        const raw = await this.driver.read(selector, { attr, timeout: 2500 });
        const canonical = this.itemPageUrl(raw, final);
        if (canonical) { item._canonical_url = canonical; break; }
      } catch { /* the other standard canonical source may still be present */ }
    }
    this.detailPage = { item, final };
    return true;
  }

  itemReadText(value) {
    if (typeof value === "string" || typeof value === "number") return `${value}`;
    if (!value || typeof value !== "object") return "";
    return (Array.isArray(value) ? value : Object.values(value)).map((part) => this.itemReadText(part)).filter(Boolean).join("\n");
  }

  /** A detail page completes its card only after a non-empty extract/get actually read it. */
  async itemPageRead(value) {
    const page = this.detailPage, item = this.currentItem();
    if (!page || !item || page.item !== item || !this.itemReadText(value).trim()) return;
    const current = this.itemPageUrl(await this.driver.url().catch(() => ""));
    if (!current || current !== page.final) return;
    const extracted = this.itemReadText(value).replace(/\s+/g, " ").trim();
    const pageText = typeof this.driver.pageText === "function" ? await this.driver.pageText().catch(() => "") : "";
    const body = `${pageText || ""}`.replace(/\s+/g, " ").trim() || extracted;
    const text = this.redact(body).slice(0, 8000);
    if (!text.trim()) return;
    const listing = `${item.description || ""}`.trim();
    if (listing && listing !== text && !text.includes(listing)) item._listing_description = this.redact(listing).slice(0, 2000);
    item.description = text;
    item._project_text = text;
    item._source_complete = true;
    delete item._incomplete_reason;
  }

  /** Read a card's own page in a temporary tab, sequentially, without leaving the listing page behind. */
  async enrichItem(item, selector = "", sourceUrl = "") {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const originalText = item.text;
    delete item.text;
    delete item.enrich_error;
    const tracked = this.blockTest ? (this.currentBlockCard || { url: `${item.url || ""}`, opened: false, text: "", error: "" }) : null;
    const fail = (why) => {
      delete item.text;
      item.enrich_error = this.redact(`${why}`).slice(0, 300);
      if (tracked) tracked.error = item.enrich_error;
      return item;
    };
    try {
      if (!item.url || !`${item.url}`.trim()) return fail("у карточки нет URL");
      if (this.enrichedCards >= ENRICH_CARD_LIMIT) return fail(`достигнут предел чтения карточек за запуск: ${ENRICH_CARD_LIMIT}`);
      this.enrichedCards += 1;
      const url = await this.resolve(`${item.url}`);
      if (!hostAllowed(url, this.domains)) return fail("URL карточки вне сайтов задания");
      const source = sourceUrl || await this.driver.url().catch(() => "");
      const fromHost = hostOf(source), targetHost = hostOf(url);
      if (fromHost && targetHost && fromHost !== targetHost) return fail("URL карточки ведёт на другой сайт");
      await this.testAlive();
      await this.human.between();
      const canUseTab = typeof this.driver.newTab === "function" && typeof this.driver.closeTab === "function";
      if (canUseTab) await this.driver.newTab();
      try {
        this.visit(url);
        await this.driver.goto(url, { timeout: 45000 });
        await this.checkHost();
        const landed = await this.driver.url().catch(() => url);
        if (!hostAllowed(landed, this.domains) || (targetHost && hostOf(landed) !== targetHost)) throw new Error("страница карточки перенаправила на другой сайт");
        if (tracked) { tracked.opened = true; tracked.url = landed; }
        const body = (await this.driver.read(selector || "body", { attr: "text", timeout: 12000 })).replace(/\s+/g, " ").trim();
        if (!body) throw new Error("в карточке не найден текст описания");
        const finalUrl = await this.driver.url().catch(() => landed);
        if (!(await this.itemPageOpened(item, finalUrl || landed, body))) {
          if (originalText !== undefined) item.text = originalText;
          item.enrich_error = "страница требует входа";
          if (tracked) tracked.error = item.enrich_error;
          return item;
        }
        item.text = this.redact(body).slice(0, 12000);
        item.description = item.text.slice(0, 8000);
        item._project_text = item.description;
        item._source_complete = true;
        item._final_url = this.itemPageUrl(finalUrl) || this.itemPageUrl(landed);
        item.enriched_full_card = true;
        if (tracked) tracked.text = item.text.slice(0, 2000);
        await this.human.read(Math.min(body.length, 12000));
        return item;
      } finally {
        if (canUseTab) await this.driver.closeTab().catch(() => {});
        else if (source && source !== "about:blank") await this.driver.goto(source, { timeout: 45000 }).catch(() => {});
      }
    } catch (e) {
      return fail(`${e?.message || e}`);
    }
    finally {
      if (tracked && !this.currentBlockCard && this.blockTest) this.cardReads.push(tracked);
    }
  }

  noteCardText(value) {
    if (!this.blockTest || !this.currentBlockCard || value == null) return;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    this.currentBlockCard.text = this.redact(`${text}`).slice(0, 2000);
  }

  async stepOp(s) {
    const ext = this.extensions[s.op];
    if (ext) { await ext(s, this); return; }
    const d = this.driver;
    switch (s.op) {
      case "collection_algorithm": {
        const meta = this.program.collection_algorithm;
        if (!meta || meta.slug !== s.algorithm || !collectionStepsReadOnly(this.program.steps)
          || !collectionStepsReadOnly(Object.values(this.program.procedures || {}).flat())) {
          throw new FatalError("алгоритм коллекции не прошёл read-only проверку до исполнения");
        }
        let params = {};
        try { params = JSON.parse(s.params_json || "{}"); } catch { throw new FatalError("параметры алгоритма коллекции повреждены"); }
        let result;
        try { result = await runCollectionAlgorithm({
          driver: this.driver,
          algorithm: s.algorithm,
          params,
          test: meta.test_mode === true || this.trace !== null,
          checkStop: () => this.checkStop(),
          pause: (ms) => this.human.wait(ms),
          navigate: async (url) => {
            const host = hostOf(url);
            if (!hostAllowed(url, this.domains)) {
              if (meta.slug !== "google_maps_business" || !meta.dynamic_websites || !isPublicCollectionUrl(url)) throw new FatalError(`алгоритм коллекции отклонил адрес вне разрешённых сайтов: ${url}`);
              if (!this.domains.includes(host)) this.domains.push(host);
            }
            if ((await this.driver.url().catch(() => "")) === url) return true;
            this.visit(url);
            await this.human.between();
            await this.driver.goto(url, { timeout: 45000 });
            const len = await this.driver.textLength().catch(() => 2000);
            this.pageHint = await this.loginSignal(url, len);
            await this.human.read(len);
            return true;
          },
        }); } catch (error) {
          this.collectionJournal.push(...(error?.collectionJournal || []));
          this.collectionPagesUsed += Number(error?.collectionPagesUsed) || 0;
          throw error;
        }
        this.vars[s.into || "items"] = result.items;
        this.collectionJournal.push(...result.step_journal);
        this.collectionPagesUsed += result.pages_used;
        this.read(result.items, s.into || "items");
        this.log(`алгоритм ${s.algorithm}: ${result.items.length} строк, страниц ${result.pages_used}`);
        return;
      }
      case "goto": {
        const url = await this.resolve(template(s.url, this.vars));
        if (!hostAllowed(url, this.domains)) throw new FatalError(`переход вне сайтов задачи: ${url}`);
        const loopItem = this.currentItem();
        const itemUrl = loopItem ? this.itemPageUrl(loopItem.url, await d.url().catch(() => this.program.start_url)) : "";
        const ownItemPage = !!itemUrl && this.itemPageUrl(url) === itemUrl;
        if (!ownItemPage) this.detailPage = null;
        await this.human.between();
        const requestedAt = new Date().toISOString();
        this.visit(url, { requested_at: requestedAt });
        if (s.via === "http" || s.via === "proxy") {
          const plainMeta = await this.plain(url, s.via === "proxy");
          this.pageHttpStatus = Number.isInteger(Number(plainMeta?.status)) && Number(plainMeta.status) >= 100 && Number(plainMeta.status) <= 599 ? Number(plainMeta.status) : null;
          this.sourceRequest(url, { requested_at: plainMeta?.requested_at || requestedAt, loaded_at: plainMeta?.loaded_at, final_url: plainMeta?.url, status: plainMeta?.status, headers: plainMeta?.headers, cache: plainMeta?.cache });
          this.recordCollectionPage(url, await d.textLength().catch(() => 2000));
          return;
        }
        const response = await d.goto(url, { timeout: 45000 });
        const responseMeta = response && typeof response === "object" ? response : {};
        this.pageHttpStatus = Number.isInteger(Number(responseMeta.status)) && Number(responseMeta.status) >= 100 && Number(responseMeta.status) <= 599 ? Number(responseMeta.status) : null;
        this.sourceRequest(url, { requested_at: responseMeta.requested_at || requestedAt, loaded_at: responseMeta.loaded_at || new Date().toISOString(), final_url: responseMeta.final_url || responseMeta.url,
          status: responseMeta.status, headers: responseMeta.headers, cache: responseMeta.cache });
        if (this.blockTest && this.currentBlockCard) { this.currentBlockCard.opened = true; this.currentBlockCard.url = await d.url().catch(() => url); }
        if (ownItemPage) await this.itemPageOpened(loopItem, await d.url().catch(() => "") || responseMeta.final_url || responseMeta.url || url);
        const len = await d.textLength().catch(() => 2000);
        this.recordCollectionPage(url, len);
        this.pageHint = await this.loginSignal(url, len);
        await this.human.read(len);
        return;
      }
      case "feed": {
        // an RSS / Atom feed through the browser's own request context (its cookies), parsed here: no page to render
        const url = await this.resolve(template(s.url, this.vars));
        if (!hostAllowed(url, this.domains)) throw new FatalError(`лента вне сайтов задачи: ${url}`);
        await this.human.between();
        const requestedAt = new Date().toISOString();
        this.visit(url, { requested_at: requestedAt });
        const res = await d.request(url, { timeout: 45000, as: "text", allow: (u) => hostAllowed(u, this.domains) });
        this.sourceRequest(url, { requested_at: res.requested_at || requestedAt, loaded_at: res.loaded_at || new Date().toISOString(), final_url: res.url, status: res.status, headers: res.headers, cache: res.cache });
        if (!res.ok) throw new StepError(`лента ${url} ответила ${res.status}`, s);
        const rows = parseFeed(res.body).slice(0, Math.min(s.limit || 50, 200));
        // «Ошибка, если записей меньше»: a feed that always has entries and came back short changed its address or format
        const minItems = Number(s.min_items) || 0;
        if (minItems > 0 && rows.length < minItems) {
          const why = `лента ${url}: ${rows.length} записей, ожидалось не меньше ${minItems} — адрес или формат ленты изменились`;
          if (!this.dry && !this.explore) throw new StepError(why, s);
          (this.extractIssues ||= []).push(why);
        }
        this.vars[s.into || "items"] = rows;
        this.read(rows, s.into || "items");
        this.log(`из ленты ${rows.length} записей`);
        return;
      }
      case "back": await d.back({ timeout: 30000 }).catch(() => {}); await this.human.between(); return;
      case "click": {
        if (this.submitBlocked(s) || !(await this.permitted(s))) return;
        const sel = await this.visible(s); if (sel == null) return;
        if (this.dry && await this.submitsForm(sel, { click: true })) return this.refuse(`«${s.selector}» отправляет форму`);
        await this.human.between();
        await this.submitting(s, async () => { const before = await this.textBeforeSubmit(s.confirm); await d.click(sel); if (s.confirm) await this.confirmSubmit(s.confirm, s, before); });
        if (s.submit) { this.submitted = true; this.log(`отправлено: ${s.selector}`); }
        if (!s.confirm) await d.waitForLoad({ timeout: 15000 }).catch(() => {});
        await this.checkHost();
        return;
      }
      case "type": {
        const sel = await this.visible(s); if (sel == null) return;
        await this.human.between();
        await d.type(sel, template(s.text, this.vars));
        return;
      }
      case "select": { const sel = await this.visible(s); if (sel == null) return; await this.human.between(); await d.select(sel, template(s.value, this.vars)); return; }
      case "press": {
        if (this.submitBlocked(s) || !(await this.permitted(s))) return;
        if (this.dry && s.key === "Enter" && await d.enterSubmitsForm().catch(() => false)) return this.refuse("Enter в форме отправляет её");
        await this.human.between(); await this.submitting(s, () => d.press(s.key));
        if (s.submit) { this.submitted = true; this.log(`отправлено клавишей ${s.key}`); }
        return;
      }
      case "scroll": await d.scroll({ selector: s.selector ? await this.selector(s) : null, direction: s.direction || "down", times: s.times || 1 }); return;
      case "wait": await this.visible(s, (s.timeout || 15) * 1000); return; // visible() checks a test's cancel between its tries
      case "pause": await this.pauseCancellable(s.min ?? 2, s.max ?? 6); return;
      case "check_auth": {
        const a = s.selector ? s : this.program.auth_check;
        if (!a?.selector) return;
        // the page draws its header after «domcontentloaded» (Facebook: the profile button a few seconds later) — one instant look
        // reported «not signed in» to a signed-in owner (24.10.2026): the expected state is awaited up to auth_check.timeout
        const want = a.present !== false, until = Date.now() + Math.min(Math.max(Number(a.timeout) || 15, 1), 60) * 1000;
        const selector = await this.selector({ selector: a.selector }, true);
        for (;;) {
          const n = selector ? await d.count(selector).catch(() => 0) : 0;
          if (want === (n > 0)) return;
          if (Date.now() >= until) throw new AuthRequiredError(template(a.message || "not_logged_in: вход в аккаунт не найден", this.vars));
          await this.human.wait(Math.min(500, until - Date.now()));
        }
      }
      case "extract_list": {
        const cap = Math.min(s.limit || 20, 100, this.itemCap || 100);
        let rows = await d.extractList({ item: template(s.item, this.vars), fields: s.fields, limit: cap });
        if (this.blockTest) rows = rows.slice(0, cap);
        this.cleanFields(rows, s.fields);
        rows.forEach((r) => { r.key = keyOf(r, s.key || "url"); r._source_complete = false; });
        const found = rows.length;
        rows = this.excluded(rows, s);
        if (s.enrich_full_card && this.blockTest) {
          const listingUrl = await d.url().catch(() => "");
          for (const row of rows) {
            const tracked = { url: `${row?.url || ""}`, opened: false, text: "", error: "" };
            if (this.blockTest) this.currentBlockCard = tracked;
            await this.enrichItem(row, s.card_selector || "", listingUrl);
            if (this.blockTest) { this.cardReads.push(tracked); this.currentBlockCard = null; }
          }
        } else if (s.enrich_full_card) rows.forEach((row) => { if (row && typeof row === "object") this.pendingEnrich.set(row, s.card_selector || ""); });
        // empty fields in most cards mean a wrong selector: remembered so a dry run can send the author back to fix it
        const names = Object.keys(s.fields || {});
        const emptyRows = rows.filter((r) => names.every((n) => !`${r[n] ?? ""}`.trim()) || !`${r.key ?? ""}`.trim()).length;   // r.key: keyOf's fallback when the key field is absent
        if (!rows.length || emptyRows > rows.length / 2) {
          const sample = await d.outerHtml(template(s.item, this.vars)).catch(() => "");
          (this.extractIssues ||= []).push(`extract_list «${s.item}»: ${rows.length ? `в ${emptyRows} из ${rows.length} карточек пусты поля ${names.join(", ")} или ключ ${s.key || "url"}` : "карточек не найдено"}${sample ? `; HTML первой карточки: ${sample}` : ""}`);
        }
        // «Ошибка, если карточек меньше» (19.10.2026): the page is known to have cards, so fewer found means the site changed —
        // the run fails, the core hands the task to the AI to repair and tells the client only when it cannot (before exclusions)
        const minItems = Number(s.min_items) || 0;
        if (minItems > 0 && found < minItems && !this.dry && !this.explore) {
          const sample = await d.outerHtml(template(s.item, this.vars)).catch(() => "");
          throw new StepError(`собрано ${found} карточек «${s.item}», ожидалось не меньше ${minItems}: похоже, вёрстка сайта изменилась (${await d.url().catch(() => "")})${sample ? `; HTML первой карточки: ${sample}` : ""}`, s);
        }
        // with the setting on, cards whose fields came back empty are a broken field selector just as much as missing cards
        if (minItems > 0 && rows.length && emptyRows > rows.length / 2 && !this.dry && !this.explore) {
          const sample = await d.outerHtml(template(s.item, this.vars)).catch(() => "");
          throw new StepError(`в ${emptyRows} из ${rows.length} карточек «${s.item}» пусты поля ${names.join(", ")} или ключ ${s.key || "url"}: похоже, вёрстка карточки изменилась${sample ? `; HTML первой карточки: ${sample}` : ""}`, s);
        }
        if (minItems > 0 && found < minItems && found > 0) (this.extractIssues ||= []).push(`extract_list «${s.item}»: собрано ${found}, а шаг ждёт не меньше ${minItems}`);
        this.vars[s.into || "items"] = rows;
        this.read(rows, s.into || "items");
        this.log(`собрано ${rows.length} элементов`);
        if (!found) this.loginHint(s);
        return;
      }
      case "reload": await this.human.between(); await d.reload({ timeout: 45000 }); return;
      case "page_state": {
        const st = await d.pageState().catch(() => "unavailable");
        this.vars[s.into || "state"] = st; this.log(`состояние страницы: ${st}`);
        return;
      }
      case "dismiss": await d.dismiss([...(s.selectors || []).map((x) => template(x, this.vars)), ...COMMON_DISMISS]); return;
      case "click_text": {
        if (this.submitBlocked(s) || !(await this.permitted(s))) return;
        // «/…/» is a pattern; built here so a broken one fails the step the same way in every runtime
        const want = template(s.text, this.vars); const rx = /^\/.+\/$/.test(want) ? new RegExp(want.slice(1, -1), "iu") : null;
        const sel = await this.selector(s);
        // an empty selector (a template or a healed selector that came out blank) or an empty wanted text is «not found», never a
        // crash: a Pinterest tag step threw «Unexpected token "" while parsing css selector ""» and every pin ended «unknown» (task 170, 02.11.2026)
        let nth = -1;
        if (sel && String(sel).trim() !== "" && (rx || String(want ?? "").trim() !== "")) {
          try { nth = await d.findByText(sel, rx ? { pattern: rx.source, flags: rx.flags } : { text: want }); }
          catch (e) { if (!s.optional) throw e; this.log(`поиск текста «${want}» не удался: ${String(e?.message || e).slice(0, 160)}`); nth = -1; }
        }
        if (nth < 0) { if (s.optional) { this.log(`нет элемента с текстом «${want}»`); return; } throw new StepError(`не найден элемент с текстом «${want}»`, s); }
        // the same guard as «click»: a button found by its text («Отправить») submits whether the step says so or not
        if (this.dry && await this.submitsForm(sel, { nth, click: true })) return this.refuse(`«${want}» отправляет форму`);
        await this.human.between(); await this.submitting(s, async () => { const before = await this.textBeforeSubmit(s.confirm); await d.click(sel, { nth }); if (s.confirm) await this.confirmSubmit(s.confirm, s, before); });
        if (s.submit) { this.submitted = true; this.log(`отправлено: ${want}`); }
        if (!s.confirm) await d.waitForLoad({ timeout: 15000 }).catch(() => {}); await this.checkHost();
        return;
      }
      case "set_value": {
        const sel = await this.visible(s); if (sel == null) return;
        await this.human.between();
        // paste: a real clipboard paste of the HTML, as a person does (facebook_group_post v4); a driver without one (the
        // extension) keeps its own insert, which keeps the HTML or fails — never a plain-text fallback
        if (s.paste && typeof d.pasteHtml === "function") { await d.pasteHtml(sel, template(s.value, this.vars)); return; }
        await d.setValue(sel, template(s.value, this.vars));
        return;
      }
      case "clear": { const sel = await this.visible(s); if (sel == null) return; await d.clear(sel); return; }
      case "check": {
        const sel = await this.visible(s); if (sel == null) return; const want = s.checked !== false;
        if ((await d.isChecked(sel).catch(() => !want)) === want) return;
        // «check» clicks too: a submit button the selector happens to name is never clicked in a dry run
        if (this.dry && await this.submitsForm(sel)) return this.refuse(`«${s.selector}» отправляет форму`);
        await this.human.between(); await d.click(sel);
        return;
      }
      case "hover": { const sel = await this.visible(s); if (sel == null) return; await d.hover(sel); await this.human.wait(600); return; }
      case "mouse": { const vp = (await d.viewport()) || { width: 1200, height: 800 }; for (let i = 0; i < (s.times || 3); i++) { await d.moveMouse(40 + Math.random() * (vp.width - 80), 60 + Math.random() * (vp.height - 120)); await this.human.wait(150 + Math.random() * 500); } return; }
      case "wait_until": {
        const until = Date.now() + (s.timeout || 20) * 1000; this.stable = {};
        while (!(await this.cond(s.cond || {}, true))) { if (Date.now() > until) throw new StepError(`не дождался: ${JSON.stringify(s.cond).slice(0, 160)}`, s); await this.testAlive(); this.checkStop(); await this.human.wait(500); }
        return;
      }
      case "fetch": {
        const url = await this.resolve(template(s.url, this.vars), false);
        if (!hostAllowed(url, this.domains)) throw new FatalError(`запрос вне сайтов задачи: ${url}`);
        this.visit(url);
        const r = await d.fetchPage(url);
        if (!r.ok) throw new StepError(`${url} ответил ${r.status}`, s);
        let v = r.t; try { v = JSON.parse(r.t); } catch (e) {}
        this.vars[s.into || "data"] = v;
        return;
      }
      case "api": await this.apiRequest(s, this.domains, { user: true }); return;
      case "tgstat": await this.tgstatRequest(s); return;
      case "telemetr": await this.telemetrRequest(s); return;
      case "apify": await this.apifyRequest(s); return;
      case "video_from_text": case "video_compose": {
        // Node media dependencies stay outside the browser-extension bundle. Program::PLACE_OPS keeps these operations on the server node.
        const dynamicImport = new Function("url", "return import(url)");
        const { runVideoOp } = await dynamicImport(new URL("./video.mjs", import.meta.url).href);
        await runVideoOp(this, s); return;
      }
      case "json_list": this.jsonList(s); return;
      case "storage_get": this.vars[s.into || "value"] = await d.storageGet(template(s.key, this.vars)).catch(() => ""); return;
      case "open_tab": {
        const url = await this.resolve(template(s.url, this.vars), false);
        if (!hostAllowed(url, this.domains)) throw new FatalError(`переход вне сайтов задачи: ${url}`);
        this.visit(url);
        if (d.depth >= 5) throw new FatalError("открыто слишком много вкладок");
        await d.newTab();
        await this.human.between(); await d.goto(url, { timeout: 45000 });
        await this.checkHost();   // an allowed address that redirects to another site: the next steps must not act there
        return;
      }
      case "close_tab": await d.closeTab(); return;
      case "download": {
        let buf, name = "file", mime = "application/octet-stream";
        if (s.url) {
          const url = await this.resolve(template(s.url, this.vars), false);
          if (!hostAllowed(url, this.domains)) throw new FatalError(`файл вне сайтов задачи: ${url}`);
          const res = await d.request(url, { timeout: 60000, as: "bytes", allow: (u) => hostAllowed(u, this.domains) }); if (!res.ok) throw new StepError(`файл не скачался (${res.status})`, s);
          buf = res.body; mime = res.headers["content-type"] || mime; name = decodeURIComponent(url.split("/").pop().split("?")[0] || "file");
        } else {
          const sel = await this.visible(s); if (sel == null) return;
          // the extension fetches the link's own address with the client's cookies: it must be a task's site, as in the «url» branch
          const dl = await d.downloadByClick(sel, { timeout: 60000, allow: (u) => hostAllowed(u, this.domains) });
          buf = dl.bytes; name = dl.name || name;
        }
        if (buf.length > 15 * 1024 * 1024) throw new StepError("файл больше 15 МБ", s);
        const r = this.api.file ? await this.api.file({ name, mime, data: toBase64(buf) }) : { url: "" };
        this.vars[s.into || "file"] = r?.url || ""; this.log(`скачан файл ${name} (${Math.round(buf.length / 1024)} КБ)`);
        return;
      }
      case "upload": {
        // Selecting a file is a site action that can trigger the site's change handler, so recheck the owner's permit
        // immediately before touching the input. It is still not a confirmed submit; the publish button has its own gate.
        if (this.dry || !this.allowSubmit) { this.log(`пропущен выбор файла (${s.selector || "input[type=file]"}): ${this.dry ? "пробный прогон" : "нет разрешения владельца"}`); return; }
        const currentUrl = await d.url(), currentHost = hostOf(currentUrl);
        if (!currentHost || !hostAllowed(currentUrl, this.domains)) throw new FatalError("текущая страница не входит в сайты задания");
        const uploadFailure = (stage, detail = "") => Object.assign(new StepError(`upload_failed: ${stage}${detail ? ` — ${detail}` : ""}`, s), { code: stage, stage });
        let refs;
        if (Object.prototype.hasOwnProperty.call(s, "files")) {
          const raw = `${template(s.files, this.vars)}`.trim();
          try { refs = raw ? JSON.parse(raw) : []; } catch { throw uploadFailure("bad_type", "media_files должен быть JSON-списком"); }
        } else refs = [{ file_id: template(s.file_id || "", this.vars), url: template(s.url || "", this.vars) }];
        const maxFiles = Math.max(1, Math.min(10, Number(s.max_files) || 10));
        if (!Array.isArray(refs) || refs.length > maxFiles) throw uploadFailure("bad_type", `ожидалось не более ${maxFiles} файлов`);
        if (!refs.length) {
          if (s.optional) { this.vars[s.into || "upload"] = []; this.log("upload: медиа не задано, необязательный шаг пропущен"); return; }
          throw uploadFailure("bad_type", "медиафайл не задан");
        }
        const files = [], totalLimit = 100 * 1024 * 1024; let totalSize = 0;
        for (const ref of refs) {
          if (!ref || typeof ref !== "object" || Array.isArray(ref) || Object.keys(ref).some((k) => !["file_id", "url"].includes(k))) throw uploadFailure("bad_type", "каждый медиафайл должен содержать file_id или url");
          const fileId = `${template(ref.file_id || "", this.vars)}`.trim();
          const urlValue = `${template(ref.url || "", this.vars)}`.trim();
          let sourceUrl = "";
          if (Boolean(fileId) === Boolean(urlValue)) throw uploadFailure("bad_type", "задайте для файла ровно один file_id или url");
          if (!fileId) {
            sourceUrl = await this.resolve(urlValue, false);
            const parsed = (() => { try { return new URL(sourceUrl); } catch { return null; } })();
            const sourceHost = hostOf(sourceUrl), ownHost = hostOf(this.job.files_host || "");
            if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || !sourceHost
              || !(hostAllowed(sourceUrl, this.domains) || (ownHost && sourceHost === ownHost))) throw uploadFailure("host_not_allowed", "файл должен быть на сайте задания или в хранилище задания");
          } else if (!/^[A-Za-z0-9]{40}$/.test(fileId)) throw uploadFailure("bad_type", "недопустимый file_id");
          let resolvedFileId = fileId;
          const chunks = []; let offset = 0, meta = null;
          for (;;) {
            let response;
            try {
              response = await this.api.uploadFile({ ...(resolvedFileId ? { file_id: resolvedFileId } : { source_url: sourceUrl }), current_url: currentUrl, offset });
            } catch (error) {
              const stage = error?.body?.stage || error?.body?.error || error?.stage || error?.code || "cancelled";
              throw uploadFailure(stage, "файл не удалось получить из хранилища");
            }
            if (response?.error) throw uploadFailure(response.stage || response.error);
            if (!meta) meta = response?.file;
            if (!meta || !/^[A-Za-z0-9]{40}$/.test(`${meta.file_id || ""}`) || (resolvedFileId && meta.file_id !== resolvedFileId)
              || !Number.isSafeInteger(Number(meta.size)) || Number(meta.size) < 1 || Number(meta.size) > totalLimit - totalSize
              || typeof response.chunk !== "string" || Number(response.offset) !== offset) throw uploadFailure("bad_type", "ошибка размера или смещения файла");
            resolvedFileId ||= meta.file_id;
            let binary;
            try { binary = atob(response.chunk); } catch { throw uploadFailure("bad_type", "файл из хранилища повреждён"); }
            const part = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
            if (!part.length || offset + part.length > Number(meta.size)) throw uploadFailure("bad_type", "неверный блок файла");
            chunks.push(part); offset += part.length;
            if (response.next_offset === null) break;
            if (Number(response.next_offset) !== offset) throw uploadFailure("bad_type", "неверное продолжение файла");
          }
          if (offset !== Number(meta.size)) throw uploadFailure("bad_type", "неполный файл из хранилища");
          const bytes = new Uint8Array(offset); let at = 0; for (const part of chunks) { bytes.set(part, at); at += part.length; }
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          const sha256 = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
          if (sha256 !== meta.sha256) throw uploadFailure("bad_type", "контрольная сумма файла не совпала");
          files.push({ name: meta.name, mimeType: meta.mime, bytes, sha256, expected: meta });
          totalSize += offset;
        }
        // A file input's change handler can submit the form. Re-check the core's permit immediately before selecting the files.
        if (!(await this.permitted({ ...s, submit: true, permitOnly: true }))) return;
        let readback;
        try {
          const selector = await this.selector(s);
          if (typeof d.attachFiles === "function") readback = await d.attachFiles(selector, files.map(({ expected, ...file }) => file));
          else if (files.length === 1 && typeof d.attachFile === "function") readback = [await d.attachFile(selector, files[0])];
          else throw Object.assign(new Error("multi_file_upload_unsupported"), { code: "outcome_unknown" });
        } catch (error) {
          const stage = error?.stage || error?.code || "outcome_unknown";
          const exact = ["not_file_input", "readback_mismatch", "cancelled", "outcome_unknown"].includes(stage) ? stage : "outcome_unknown";
          const details = Array.isArray(error?.readback)
            ? error.readback.map((got, i) => uploadDiff(got, files[i]?.expected)).filter(Boolean).join("; ")
            : (exact === "readback_mismatch" && error?.readback ? uploadDiff(error.readback, files[0]?.expected) : "");
          throw uploadFailure(exact, details);
        }
        const readbacks = Array.isArray(readback) ? readback : [readback];
        if (readbacks.length !== files.length) throw uploadFailure("readback_mismatch", `ожидалось ${files.length} файлов, выбрано ${readbacks.length}`);
        const checked = readbacks.map((got, i) => {
          const expected = files[i].expected;
          if (!got || got.name !== expected.name || Number(got.size) !== Number(expected.size) || got.mime !== expected.mime
            || (got.sha256 && got.sha256 !== expected.sha256)) throw uploadFailure("readback_mismatch", uploadDiff(got, expected));
          return { name: got.name, size: Number(got.size), mime: got.mime, sha256: got.sha256 || expected.sha256,
            hash_verified: !!got.sha256, form_submitted: false };
        });
        this.uploaded = true; this.uploads.push(...checked); this.vars[s.into || "upload"] = checked.length === 1 ? checked[0] : checked;
        this.log(`файлы выбраны в input[type=file] (${checked.length} шт.); форма не отправлялась`);
        // «Отправка» on the upload: the file left on the site is the result itself — a Pinterest pin kept as a draft there,
        // nothing is published (31.10.2026); the element is delivered, not «шаг отправки не выполнен»
        if (s.submit) { this.submitted = true; this.log("загрузка отмечена как отправка: элемент доставлен"); }
        return;
      }
      case "screenshot": {
        let buf;
        // #AW-183: a picture is evidence, not a gate — an optional one that cannot be taken (the task tab is not on screen) never fails the run
        try { buf = await d.screenshot(s.selector ? await this.selector(s) : null, { timeout: 15000 }); }
        catch (e) { if (!s.optional) throw e; this.vars[s.into || "shot"] = ""; this.log(`снимок экрана не сделан: ${e.message} — шаг необязательный`); return; }
        const r = this.api.file ? await this.api.file({ name: "screenshot.png", mime: "image/png", data: toBase64(buf) }) : { url: "" };
        this.vars[s.into || "shot"] = r?.url || "";
        if (r?.url) this.files.push({ name: "screenshot.png", url: r.url, into: s.into || "shot" });
        return;
      }
      case "get": {
        // one element by CSS or XPath (the driver reads //… and xpath=…); a password or a hidden field is never read
        let v = "";
        try { v = await d.read(await this.selector(s), { attr: s.attr || "text", timeout: (s.timeout || 10) * 1000 }); }
        catch (e) { if (!s.optional) throw new StepError(`не найден элемент «${s.selector}»`, s); }
        this.vars[s.into || "value"] = v;
        this.noteCardText(v);
        await this.itemPageRead(v);
        this.log(`${s.into || "value"} = ${`${v}`.slice(0, 80)}`);
        if (!`${v ?? ""}`.trim()) this.loginHint(s);
        return;
      }
      case "extract": {
        const r = await d.extract(s.fields); this.cleanFields([r], s.fields); this.vars[s.into || "detail"] = r;
        this.noteCardText(r);
        await this.itemPageRead(r);
        // every field empty: the page's layout changed (a field the page may lack is marked by the step being optional)
        const names = Object.keys(s.fields || {});
        if (names.length && names.every((n) => !`${r?.[n] ?? ""}`.trim())) this.loginHint(s);
        if (names.length && !s.optional && names.every((n) => !`${r?.[n] ?? ""}`.trim())) {
          const why = `на странице ${await d.url().catch(() => "")} пусты все поля (${names.join(", ")}): похоже, вёрстка страницы изменилась`;
          // inside «Для каждого» one odd page (a removed post, a different template) is no breakage: the loop counts them
          // and fails only when most of its pages came back empty (review aiw-cap2)
          const loop = this.loopStack?.[this.loopStack.length - 1];
          if (loop) { loop.empty += 1; this.log(why); return; }
          if (!this.dry && !this.explore) throw new StepError(why, s);
          (this.extractIssues ||= []).push(`extract: ${why}`);
        }
        return;
      }
      default: await this.common(s);
    }
  }

  /** «Исключения»: an element with any excluded text in any of its fields is left out (case-insensitive). */
  excluded(rows, s) {
    const exclude = (Array.isArray(s.exclude) ? s.exclude : `${s.exclude || ""}`.split(/\r?\n/)).map((x) => `${x}`.trim().toLowerCase()).filter(Boolean);
    if (!exclude.length) return rows;
    const before = rows.length;
    const text = (v) => (v && typeof v === "object" ? JSON.stringify(v) : `${v ?? ""}`).toLowerCase();
    const out = rows.filter((r) => !Object.keys(s.fields || {}).some((n) => { const v = text(r[n]); return exclude.some((x) => v.includes(x)); }));
    if (out.length < before) this.log(`исключено ${before - out.length} из ${before} по списку исключений`);
    return out;
  }

  /**
   * «Запрос к API»: straight from the runtime (the node's request context, the extension's background fetch), never from
   * inside a page; without the browser's cookies unless the step asks for them. Only the task's hosts, a redirect to another
   * host is never followed (the driver throws), the answer is read up to 5 MB, JSON is parsed. {{secret.NAME}} is filled
   * here and only here — in the address, the parameters, the headers and the body — from the task's «Ключи доступа».
   * A dry run, a test and the author's exploring send GET and HEAD only: any other method may change data on the site,
   * so it is skipped like a submit, unless the client marked the step «Безопасный запрос» (a POST search, say).
   */
  async tgstatRequest(s) {
    const action = s.action, kind = action === "posts_search" ? "SEARCH" : "STAT";
    const own = this.secrets[`TGSTAT_${kind}_OWN`], service = this.secrets[`TGSTAT_${kind}_SERVICE`];
    const source = s.source || "auto";
    const chosen = source === "own" ? (own && "OWN") : source === "service" ? (service && "SERVICE") : (own ? "OWN" : service && "SERVICE");
    if (!chosen) throw new ApiAuthError(`Для TGStat ${kind} нет доступного ${source === "service" ? "платформенного" : "клиентского"} ключа. Подключите ключ в «Настройки → TGStat API» или проверьте лимит платформы.`);
    if (chosen === "SERVICE") {
      this.tgstatServiceUsed ||= new Set();
      if (this.tgstatServiceUsed.has(kind)) throw new StepError(`Лимит TGStat ${kind}: ключ платформы разрешает один запрос за запуск; используйте свой ключ для нескольких запросов`, s);
      this.tgstatServiceUsed.add(kind);
    }
    const q = template(s.query || "", this.vars).trim(), channel = template(s.channel || "", this.vars).trim();
    const country = template(s.country || "", this.vars).trim().toLowerCase();
    if (action === "channels_search" && !/^[a-z]{2}$/.test(country)) throw new StepError("Поиск каналов TGStat API требует код страны; для всех стран запустите сбор через открытый каталог", s);
    if (action === "channel_stat" && !channel) throw new StepError("Укажите канал или чат для TGStat", s);
    if (action !== "channel_stat" && q.length < 3) throw new StepError("Укажите запрос TGStat от трёх символов", s);
    const peer = ["channel", "chat", "all"].includes(s.peer_type) ? s.peer_type : "all";
    const endpoint = action === "channels_search" ? "channels/search" : action === "channel_stat" ? "channels/stat" : "posts/search";
    const query = { token: `{{secret.TGSTAT_${kind}_${chosen}}}` };
    if (action === "channel_stat") query.channelId = channel;
    else { query.q = q; query.limit = String(Math.min(Number(s.limit) || 20, action === "posts_search" ? 50 : 100)); }
    if (action === "channels_search") { query.country = country; query.peer_type = peer; }
    if (action === "posts_search") { query.peerType = peer; query.extended = "1"; if (country) query.country = country; }
    await this.apiRequest({op: "api", method: "GET", url: `https://api.tgstat.ru/${endpoint}`, query, into: s.into || "tgstat", timeout: 30}, [...this.domains, "api.tgstat.ru"]);
    const answer = this.vars[s.into || "tgstat"];
    if (answer?.status === "error") throw new StepError(`TGStat API: ${this.redact(String(answer.error || "ошибка API"))}`, s);
  }

  async telemetrRequest(s) {
    const own = this.secrets.TELEMETR_API_OWN, service = this.secrets.TELEMETR_API_SERVICE;
    const source = s.source || "auto";
    const chosen = source === "own" ? (own && "OWN") : source === "service" ? (service && "SERVICE") : (own ? "OWN" : service && "SERVICE");
    if (!chosen) throw new ApiAuthError("Нет доступного ключа Telemetr API. Подключите свой ключ в «Настройки → Telemetr API» или проверьте лимит платформы.");
    if (chosen === "SERVICE") {
      if (this.telemetrServiceUsed) throw new StepError("Ключ платформы Telemetr разрешает один запрос за запуск; для нескольких запросов подключите свой ключ", s);
      this.telemetrServiceUsed = true;
    }
    const action = s.action || "channels_search";
    const q = template(s.query || "", this.vars).trim();
    const id = template(s.channel || "", this.vars).trim();
    const country = template(s.country || "", this.vars).trim();
    if (["channels_search", "catalog_search"].includes(action) && q.length < 3) throw new StepError("Поисковая фраза Telemetr должна содержать хотя бы три символа", s);
    if (["channel_info", "channel_stat"].includes(action) && !id) throw new StepError("Укажите internal_id из результатов Telemetr", s);
    const peer = s.peer_type === "group" ? "Group" : "Channel";
    const endpoint = action === "channels_search" ? "channels/search" : action === "catalog_search" ? "catalog/search" : `${peer === "Group" ? "group" : "channel"}/${action === "channel_info" ? "info" : "stats"}`;
    const query = ["channel_info", "channel_stat"].includes(action) ? {internal_id: id} : {term: q, limit: String(Math.min(Number(s.limit) || 20, action === "catalog_search" ? 100 : 30))};
    if (country && !["channel_info", "channel_stat"].includes(action)) query.country = country;
    if (action === "channels_search") query.peer_type = peer;
    try {
      await this.apiRequest({op: "api", method: "GET", url: `https://api.tlmtr.io/v1/${endpoint}`,
        query, headers: {"x-api-key": `{{secret.TELEMETR_API_${chosen}}}`}, into: s.into || "telemetr", timeout: 30}, [...this.domains, "api.tlmtr.io"]);
    } catch (e) {
      if (e?.code === "API_AUTH") throw new ApiAuthError("Telemetr API отклонил ключ или доступ к функции. Проверьте ключ и тариф в «Настройки → Telemetr API».");
      throw e;
    }
  }

  async apifyRequest(s) {
    const token = this.secrets.APIFY_API_OWN;
    if (this.dry || this.explore) {
      this.vars[s.into || "apify"] = []; (this.refusedVars ||= new Set()).add(s.into || "apify");
      return this.refuse("Apify: платный Actor пропущен в пробном прогоне. Обычный запуск спишет средства с вашего аккаунта Apify.");
    }
    if (!token) throw new ApiAuthError("Нет токена Apify. Добавьте его в «Настройки → Apify API» в панели клиента.");
    const actors = {facebook_groups: "datahamster~facebook-groups-search", instagram_profiles: "apify~instagram-search-scraper"};
    const actor = actors[s.actor];
    if (!actor) throw new StepError("Неизвестный Actor Apify", s);
    this.apifyActorsUsed ||= new Set();
    if (this.apifyActorsUsed.has(s.actor)) throw new StepError("Apify: этот Actor уже запускался в текущем задании. Новый платный запуск возможен в следующем выполнении задания.", s);
    this.apifyActorsUsed.add(s.actor);
    const query = template(s.query || "", this.vars).trim().slice(0, 200);
    if (query.length < 3) throw new StepError("Apify нужен поисковый запрос от трёх символов", s);
    const limit = Math.max(1, Math.min(Number(s.limit) || 20, 50));
    const input = s.actor === "facebook_groups"
      ? {queries: [query], resultsPerQuery: limit, fetchDetails: true, maxItems: limit, mode: "scrape"}
      : {search: query, searchType: "user", searchLimit: limit, enhanceUserSearchWithFacebookPage: false, liveSearch: false};
    const headers = {Authorization: "Bearer {{secret.APIFY_API_OWN}}"};
    const root = "https://api.apify.com/v2/", allowed = [...this.domains, "api.apify.com"];
    const tmp = "__apify_run";
    try {
      await this.apiRequest({op: "api", method: "POST", url: `${root}actors/${actor}/runs`,
        query: {maxItems: String(limit), maxTotalChargeUsd: "0.50", timeout: "180", waitForFinish: "45", restartOnError: "false"},
        headers, body: JSON.stringify(input), into: tmp, timeout: 60}, allowed);
      let run = this.vars[tmp]?.data || {};
      if (!/^[A-Za-z0-9]{8,40}$/.test(String(run.id || ""))) throw new StepError("Apify не вернул ID запуска", s);
      for (let attempt = 0; attempt < 3 && !["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(run.status); attempt++) {
        await this.apiRequest({op: "api", method: "GET", url: `${root}actor-runs/${run.id}`,
          query: {waitForFinish: "45"}, headers, into: tmp, timeout: 60}, allowed);
        run = this.vars[tmp]?.data || {};
      }
      if (run.status !== "SUCCEEDED") {
        if (!["FAILED", "ABORTED", "TIMED-OUT"].includes(run.status)) {
          try { await this.apiRequest({op: "api", method: "POST", url: `${root}actor-runs/${run.id}/abort`, headers, body: "{}", into: tmp, timeout: 15}, allowed); } catch (_) { /* the run's 180s timeout still applies */ }
        }
        throw new StepError(`Apify: запуск ${run.id} завершился со статусом ${run.status || "неизвестно"}. Проверьте его в Apify Console.`, s);
      }
      const dataset = String(run.defaultDatasetId || "");
      if (!/^[A-Za-z0-9]{8,40}$/.test(dataset)) throw new StepError("Apify не вернул набор результатов", s);
      await this.apiRequest({op: "api", method: "GET", url: `${root}datasets/${dataset}/items`,
        query: {format: "json", clean: "true", limit: String(limit)}, headers, into: tmp, timeout: 30}, allowed);
      const raw = Array.isArray(this.vars[tmp]) ? this.vars[tmp] : [];
      const seen = new Set(), rows = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const candidate = String(item.url || (s.actor === "instagram_profiles" && item.username ? `https://www.instagram.com/${item.username}` : ""));
        let u; try { u = new URL(candidate); } catch (_) { continue; }
        const host = u.hostname.toLowerCase().replace(/^www\./, "");
        if (s.actor === "facebook_groups" && !(host === "facebook.com" && /^\/groups\/(?:[A-Za-z0-9._-]+)\/?$/.test(u.pathname))) continue;
        if (s.actor === "instagram_profiles" && !(host === "instagram.com" && /^\/[A-Za-z0-9._]{1,30}\/?$/.test(u.pathname) && !["p", "reel", "reels", "explore", "stories", "accounts"].includes(u.pathname.split("/")[1]))) continue;
        const url = `https://www.${host}${u.pathname.replace(/\/$/, "")}`;
        if (seen.has(url)) continue;
        seen.add(url);
        rows.push({...item, key: url, url, source_url: `https://apify.com/${s.actor === "facebook_groups" ? "datahamster/facebook-groups-search" : "apify/instagram-search-scraper"}`});
        if (rows.length >= limit) break;
      }
      this.vars[s.into || "apify"] = rows;
      this.read(rows, s.into || "apify");
    } catch (e) {
      if (e?.code === "API_AUTH") throw new ApiAuthError("Apify отклонил токен. Проверьте его в «Настройки → Apify API» и доступ к Actor.");
      throw e;
    } finally { delete this.vars[tmp]; }
  }

  /** ADR 143: the trial keys this step may use — name → the job's entry (its counter is the run's, shared by every interpreter of the job). */
  trialKeys(s, named, secrets) {
    const out = {}, all = this.job?.shared_keys || {};
    for (const n of new Set(named)) {
      const e = all[n];
      if (n in secrets || !e || !Array.isArray(e.slot) || !trialHostsOf(e).length) continue;
      const [where, slot] = e.slot, exact = new RegExp(`^\\{\\{\\s*secret\\.${n}\\s*\\}\\}$`);
      const holder = where === "query" ? (s.query || {})[slot] : where === "header" ? Object.entries(s.headers || {}).find(([k]) => k.toLowerCase() === `${slot}`.toLowerCase())?.[1] : undefined;
      if (named.filter((x) => x === n).length === 1 && exact.test(`${holder ?? ""}`)) out[n] = e;
    }
    return out;
  }

  /** The shared trial calls are spent (or the provider refused the key): the step stops with the core's message — add your own key. */
  trialOut(e, quota = false) {
    if (quota) e.quota = true;
    const err = new ApiAuthError(e.exhausted || "общий пробный ключ исчерпан — добавьте свой ключ в «Ключи доступа» задания"); err.shared = true;
    return err;
  }

  /** The provider's answer to a trial call: 429 or «usage limit reached» (Serpstack answers 200 with success:false) closes the trial for the month; a refused key stops the step. */
  trialAnswer(trial, res) {
    const e = Object.values(trial)[0];
    let j = null; try { j = typeof res.body === "string" && /^\s*\{/.test(res.body) ? JSON.parse(res.body) : null; } catch (_) { j = null; }
    const err = j && j.success === false && j.error ? j.error : null, what = `${err?.type || ""} ${err?.info || ""} ${res.status >= 400 ? j?.message || "" : ""}`;
    if (res.status === 429 || Number(err?.code) === 104 || /usage_limit|limit_reached|quota|exceeded/i.test(what)) throw this.trialOut(e, true);
    if (res.status === 401 || res.status === 403 || [101, 102].includes(Number(err?.code))) throw this.trialOut(e);
  }

  async apiRequest(s, allowedDomains = this.domains, { user = false } = {}) {
    // the platform's own keys (…_SERVICE: TGStat, Telemetr, reserved for the built-in steps) are never filled into a step the
    // client wrote: an «api» step to the client's own site with {{secret.TGSTAT_SEARCH_SERVICE}} sent the key away (review 22.10.2026)
    const secrets = user ? Object.fromEntries(Object.entries(this.secrets).filter(([k]) => !PLATFORM_SECRET.test(k))) : this.secrets;
    const scope = { ...this.vars, secret: secrets };
    const method = `${s.method || "GET"}`.toUpperCase();
    if (!API_METHODS.has(method)) throw new FatalError(`метод ${method.slice(0, 20)} не поддерживается`);
    // a key the step names but the task does not have: the client adds it, a repair of the scenario would not help
    const named = [s.url, s.body, ...Object.values(s.query || {}), ...Object.values(s.headers || {})].flatMap((v) => [...`${v ?? ""}`.matchAll(SECRET_REF)].map((m) => m[1]));
    if (user && named.some((n) => PLATFORM_SECRET.test(n))) throw new FatalError("ключи платформы (…_SERVICE) нельзя подставлять в «Запрос к API» — их использует только встроенный шаг");
    // ADR 143: the platform's trial key (job.shared_keys) of a name the task has no key for — only in the template's own slot
    // (that query parameter or header is exactly {{secret.NAME}}, and the name appears nowhere else in the step), only over
    // https to the service's host, at most the job's budget of calls; it is never a variable and is blanked out like a task key
    const trial = user ? this.trialKeys(s, named, secrets) : {};
    const missing = [...new Set(named.filter((n) => !(n in secrets) && !(n in trial)))];
    if (missing.length) throw new ApiAuthError(`нет ключа ${missing.join(", ")} в «Ключах доступа» задания — добавьте его на странице задания`);
    let u;
    try { u = new URL(template(s.url, scope), this.program.start_url || undefined); } catch (e) { throw new StepError(this.redact(`неверный адрес API «${template(s.url, scope).slice(0, 200)}»`), s); }
    if (!/^https?:$/.test(u.protocol)) throw new FatalError(this.redact(`адрес API не http(s): ${u}`));
    for (const [k, v] of Object.entries(s.query || {})) u.searchParams.set(k, template(v, scope));
    for (const [n, e] of Object.entries(trial)) {
      if (u.protocol !== "https:" || !trialHostsOf(e).includes(u.hostname.toLowerCase())) throw new ApiAuthError(`нет ключа ${n} в «Ключах доступа» задания — добавьте его на странице задания`);
      if (e.busy) { const err = new Error(`общий пробный ключ ${n} сейчас занят другим запуском — повторим позже`); err.code = "ENVIRONMENT"; throw err; }
      if (!e.value || (Number(e.used) || 0) >= (Number(e.budget) || 0)) throw this.trialOut(e);
      if (e.slot[0] === "query") u.searchParams.set(e.slot[1], e.value);
    }
    const url = u.toString(), shown = this.redact(url), into = s.into || "data";
    if (!hostAllowed(url, allowedDomains)) throw new FatalError(`запрос к API вне сайтов задачи: ${shown}`);
    this.visit(url);
    if ((this.dry || this.explore) && !["GET", "HEAD"].includes(method) && !s.safe) {
      this.vars[into] = null; (this.refusedVars ||= new Set()).add(into);
      return this.refuse(`${method} ${shown} может изменить данные на сайте — в пробном прогоне выполняются только GET и HEAD (или шаг с отметкой «Безопасный запрос»)`);
    }
    const headers = {};
    for (const [k, v] of Object.entries(s.headers || {})) {
      if (API_FORBIDDEN_HEADERS.test(k)) throw new FatalError(`заголовок ${k} задаёт сам исполнитель`);
      headers[k] = template(v, scope).replace(/[\r\n]+/g, " ");
    }
    for (const e of Object.values(trial)) if (e.slot[0] === "header") { const k = Object.keys(headers).find((h) => h.toLowerCase() === `${e.slot[1]}`.toLowerCase()); headers[k] = e.value; }
    const has = (name) => Object.keys(headers).some((k) => k.toLowerCase() === name);
    let body;
    if (s.body && !["GET", "HEAD"].includes(method)) {
      body = template(s.body, scope, escapeJsonString);
      if (!has("content-type")) { let json = true; try { JSON.parse(body); } catch (e) { json = false; } headers["Content-Type"] = json ? "application/json" : "text/plain; charset=utf-8"; }
    }
    if (!has("accept")) headers.Accept = "application/json, text/plain;q=0.9, */*;q=0.5";
    const timeout = Math.min(Math.max(Number(s.timeout) || 30, 1), 60) * 1000;
    // a request marked as a submit (it sends an answer, posts, applies) goes like a click on «Отправить»: only for an element
    // the core allowed, after its last word (permit) — never past them (review of 378e58e2)
    if (s.submit && (this.submitBlocked(s) || !(await this.permitted(s)))) { this.vars[into] = null; return; }
    let res;
    const trialHosts = Object.values(trial).flatMap(trialHostsOf);
    // a call with a trial key counts as soon as it goes out (the provider may count it even without an answer); a redirect stays on the service's host
    for (const e of Object.values(trial)) e.used = (Number(e.used) || 0) + 1;
    const allow = trialHosts.length ? (x) => { try { const h = new URL(x); return h.protocol === "https:" && trialHosts.includes(h.hostname.toLowerCase()); } catch (_) { return false; } } : (x) => hostAllowed(x, allowedDomains);
    // an answer of the site (any status) is a known outcome; no answer to a submitting request is «unknown» (ADR 110)
    try { res = await this.submitting(s, () => this.driver.api({ url, method, headers, body, timeout, withCookies: !!s.with_cookies, maxBytes: API_MAX_BYTES, allow })); }
    catch (e) { throw this.redactError(e); }
    if (trialHosts.length) this.trialAnswer(trial, res);
    // the site answered with an error: known not to have gone through
    if (s.submit && (res.status < 200 || res.status >= 300)) { this.submitted = false; const sub = this.submits.get(this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`); if (sub) sub.state = "refused"; }
    if (res.tooBig) throw new StepError(`ответ API ${shown} больше 5 МБ — сузьте запрос (страницы, фильтры)`, s);
    const text = typeof res.body === "string" ? res.body : "";
    // a refused key: the task stops until the client changes «Ключи доступа» (the core tells him once, no AI repair)
    // only a step that sends a key (or the browser's session): a public API's 403 to the node's address is an ordinary error
    if ((res.status === 401 || res.status === 403) && (named.length || s.with_cookies)) throw new ApiAuthError(this.redact(`доступ к API отклонён (${res.status}): проверьте ключ в «Ключах доступа» задания — ${method} ${shown}`));
    if (res.status < 200 || res.status >= 300) {
      // the first 300 characters of the answer: what the AI repairing the step needs to see (keys blanked out)
      const why = this.redact(`API ${method} ${shown} ответил ${res.status}: ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`);
      if (s.optional) { this.vars[into] = null; this.log(`${why} — шаг необязательный`); return; }
      // too many requests or the API itself is down: the core retries later, a repair would only rewrite a working step
      if (res.status === 429 || res.status >= 500) { const err = new Error(why); err.code = "ENVIRONMENT"; throw err; }
      throw new StepError(why, s);
    }
    if (s.submit) { this.submitted = true; this.log(`отправлено: ${method} ${shown}`); }
    const type = `${res.headers?.["content-type"] || ""}`;
    let v = text;
    // HEAD and a 204/205 have no body even with a JSON type: an empty answer, not «прислал не JSON»
    if (method === "HEAD" || res.status === 204 || res.status === 205 || !text.trim()) v = null;
    else if (/json/i.test(type) || /^\s*[[{]/.test(text)) {
      try { v = JSON.parse(text); } catch (e) { if (/json/i.test(type)) throw new StepError(this.redact(`API ${shown} прислал не JSON: ${text.slice(0, 200)}`), s); }
    }
    this.vars[into] = this.redact(v);
    this.log(`API ${method} ${shown} → ${res.status}, ${Math.round(text.length / 1024)} КБ`);
  }

  /**
   * «Список из JSON»: the elements of a JSON list (an API answer, an event's payload) as rows with the named fields — a path
   * inside the element each («company», «salary.min», «tags[0]»). An element that is not an object or has no key is
   * skipped: remoteok's first element is its legal notice. found, «Исключения», «Ошибка, если элементов меньше» and the
   * dry run's problems for the author mean what they mean for «Собрать список карточек».
   */
  jsonList(s) {
    const from = s.from || "data", into = s.into || "items", fields = s.fields || {}, keyName = `${s.key || ""}`;
    if (this.refusedVars?.has(from.split(".")[0])) { this.vars[into] = []; this.log(`список из ${from} не собран: запрос к API пропущен в пробном прогоне`); return; }
    const src = getJsonPath(this.vars, from);
    const list = s.path ? getJsonPath(src, s.path) : src;
    const where = `${from}${s.path ? "." + s.path : ""}`;
    const cap = Math.min(Number(s.limit) || 100, 500);
    let rows = [], skipped = 0;
    for (const el of Array.isArray(list) ? list : []) {
      if (!el || typeof el !== "object" || Array.isArray(el)) { skipped += 1; continue; }
      const r = {};
      for (const [n, f] of Object.entries(fields)) { const v = getJsonPath(el, typeof f === "string" ? f : f?.path); r[n] = v === undefined || v === null ? "" : v; }
      const k = keyName in fields ? r[keyName] : getJsonPath(el, keyName);
      if (k === undefined || k === null || typeof k === "object" || `${k}`.trim() === "") { skipped += 1; continue; }
      r.key = `${k}`.slice(0, 190);
      rows.push(r);
      if (rows.length >= cap) break;
    }
    this.cleanFields(rows, fields);
    const found = rows.length;
    rows = this.excluded(rows, s);
    const names = Object.keys(fields);
    const blank = (v) => v === null || v === undefined || (typeof v === "object" ? !Object.keys(v).length : `${v}`.trim() === "");
    const emptyRows = rows.filter((r) => names.every((n) => blank(r[n]))).length;
    const sample = () => { const first = Array.isArray(list) ? list.find((x) => x && typeof x === "object" && !Array.isArray(x)) : list; return this.redact(JSON.stringify(first ?? null) || "").slice(0, 900); };
    const shape = !Array.isArray(list) ? (list && typeof list === "object" ? `в ${where} не список, а объект с полями ${Object.keys(list).slice(0, 20).join(", ")} — укажите путь к списку` : `в ${where} нет списка (${list === undefined ? "пусто" : typeof list})`) : null;
    // a real empty list (the last page of an API) is no problem; elements without the key are
    if (shape || (!found && skipped) || emptyRows > found / 2) (this.extractIssues ||= []).push(`json_list ${where}: ${shape || (!found ? `элементов с ключом «${keyName}» не найдено (пропущено ${skipped})` : `в ${emptyRows} из ${found} элементов пусты поля ${names.join(", ")}`)}; первый элемент: ${sample()}`);
    const minItems = Number(s.min_items) || 0;
    if (minItems > 0 && found < minItems && !this.dry && !this.explore) throw new StepError(`из ${where} собрано ${found} элементов, ожидалось не меньше ${minItems}: похоже, формат ответа изменился${shape ? ` (${shape})` : ""}; первый элемент: ${sample()}`, s);
    if (minItems > 0 && found && emptyRows > found / 2 && !this.dry && !this.explore) throw new StepError(`в ${emptyRows} из ${found} элементов ${where} пусты поля ${names.join(", ")}: похоже, формат ответа изменился; первый элемент: ${sample()}`, s);
    this.vars[into] = rows;
    this.read(rows, into);
    this.log(`из JSON ${rows.length} элементов${skipped ? `, пропущено ${skipped} без ключа «${keyName}» или не объекты` : ""}`);
  }

  /** «Очистить HTML» of the fields that have it (on by default; not for a field that takes the HTML unless asked). */
  cleanFields(rows, fields) {
    const names = Object.entries(fields || {}).filter(([, f]) => cleansField(f)).map(([n]) => n);
    if (names.length) for (const r of rows) if (r) for (const n of names) if (typeof r[n] === "string" && /[<&]/.test(r[n])) r[n] = stripHtml(r[n]);
    this.transformFields(rows, fields);
  }

  /**
   * «Канонический адрес» и «Число» (research tasks, ADR 107): a field marked canon becomes its canonicalUrl (a search
   * engine's redirect unwrapped, a Telegram link reduced to https://t.me/<name> — dedupe by this field catches the same
   * channel found through different links); a field marked number becomes the whole number its text spells out («12 345
   * участников», «1.2K members») — its metric, ready for «Отобрать из списка» or sorting by it.
   */
  transformFields(rows, fields) {
    const canon = Object.entries(fields || {}).filter(([, f]) => canonsField(f)).map(([n]) => n);
    const number = Object.entries(fields || {}).filter(([, f]) => numbersField(f)).map(([n]) => n);
    if (!canon.length && !number.length) return;
    for (const r of rows) {
      if (!r) continue;
      for (const n of canon) if (typeof r[n] === "string") r[n] = canonicalUrl(r[n]);
      for (const n of number) r[n] = parseCount(r[n]);
    }
  }

  async common(s) {
    switch (s.op) {
      case "persona_audit": {
        if (!this.api.personaAudit) throw new FatalError("шаг SEO-аудита не поддерживается этим исполнителем: обновите его");
        const resolve = (raw) => {
          const text = `${raw ?? ""}`;
          const exact = text.match(/^\s*\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}\s*$/);
          return exact ? (getPath(this.vars, exact[1]) ?? "") : template(text, this.vars);
        };
        const inputs = {};
        for (const key of ["page_url", "target_query", "competitor_urls", "region", "language", "sites"]) {
          const value = resolve(s[key]); if (value !== "") inputs[key] = value;
        }
        if (s.export_from) {
          const source = resolve(s.export_from);
          let rows = source;
          if (typeof rows === "string") { try { rows = JSON.parse(rows); } catch { rows = null; } }
          if (Array.isArray(rows)) inputs.export_rows = rows;
        }
        const itemKey = getPath(this.vars, "item.key") || "";
        const stepPath = [this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", itemKey].filter(Boolean).join("|");
        const result = await this.api.personaAudit({ role: s.role, audit_id: s.audit_id, persona_id: resolve(s.persona_id), inputs, step_path: stepPath });
        this.checkStop();
        if (result?.error) throw new StepError(`SEO-аудит: ${result.error}`, s);
        const value = result?.result ?? result;
        if (result?.status === "failed" || value?.status === "failed" || value?.error) throw new StepError(`SEO-аудит: ${value?.error || value?.summary || "не завершился"}`, s);
        this.vars[s.into || "seo_audit"] = value;
        this.log(`SEO-аудит завершён: ${`${value?.summary || result?.summary || "отчёт сохранён"}`.slice(0, 180)}`);
        return;
      }
      case "persona_reply": {
        if (!this.api.personaReply) throw new FatalError("шаг persona_reply не поддерживается этим исполнителем: обновите его");
        const resolve = (raw) => {
          const text = `${raw ?? ""}`;
          const exact = text.match(/^\s*\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}\s*$/);
          return exact ? (getPath(this.vars, exact[1]) ?? "") : template(text, this.vars);
        };
        const url = `${resolve(s.url) || ""}`.slice(0, 2000);
        const item = getPath(this.vars, "item");
        let text = `${resolve(s.text) || ""}`;
        if (!text.trim()) text = `${await this.driver.pageText().catch(() => "") || ""}`;
        if (item && typeof item === "object") {
          const projectContext = [
            item.title ? `Название проекта: ${item.title}` : "",
            item.description ? `Описание проекта: ${item.description}` : "",
          ].filter(Boolean).join("\n");
          if (projectContext) text = `${projectContext}${text.trim() ? `\n\n${text}` : ""}`;
        }
        text = text.slice(0, 8000);
        if (!text.trim()) throw new StepError("persona_reply: на открытой странице нет текста для оценки", s);
        const key = `${getPath(this.vars, "item.key") || ""}`;
        const stepPath = [this.currentStep?.aiPath || this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", key].filter(Boolean).join("|");
        const instruction = `${resolve(s.instruction) || ""}`.slice(0, 4000);
        const itemKey = `${item?.key || ""}`.slice(0, 190);
        const result = await this.api.personaReply(this.redact({ persona_id: `${resolve(s.persona_id) || ""}`.slice(0, 80), url: this.redact(url), text: this.redact(text), instruction,
          item_key: itemKey, item: item && typeof item === "object" ? item : {}, step_path: stepPath }));
        this.checkStop();
        if (result?.error) throw new StepError(`Личность не подготовила решение: ${`${result.error}`.slice(0, 300)}`, s);
        const decision = result?.decision === "respond" ? "respond" : result?.decision === "skip" ? "skip" : "";
        if (!decision) throw new StepError("persona_reply вернул неизвестное решение", s);
        const rawReply = decision === "respond" ? `${result?.reply || ""}` : "";
        const hasRequiredBlocks = Array.isArray(result?.blocks_used) && result.blocks_used.length > 0;
        const value = { decision, reason: `${result?.reason || ""}`.slice(0, 1000), reply: hasRequiredBlocks ? rawReply : rawReply.slice(0, 4000), lang: `${result?.lang || ""}`.slice(0, 20) };
        if (decision === "respond" && typeof result?.contact_email === "string" && result.contact_email.trim()) value.contact_email = result.contact_email.trim().slice(0, 254);
        if (decision === "respond" && typeof result?.subject === "string" && result.subject.trim()) value.subject = result.subject.trim().slice(0, 250);
        if (decision === "respond" && !value.reply.trim()) throw new StepError("Личность решила откликнуться, но не составила текст", s);
        this.vars[s.into || "persona_reply"] = value;
        if (result?.approval_required) {
          this.log(`черновик ждёт одобрения владельца: ${value.reason || "личность подготовила отклик"}`);
          const pending = new Error("persona reply saved for owner approval"); pending.code = "APPROVAL_DRAFT"; throw pending;
        }
        if (decision === "respond" && result?.allow_submit && !this.dry) {
          this.decision = { action: "send", allow_submit: true, reply: value.reply, score: 100 };
          // keep the persona's own fields: a scenario checks d.decision == respond before calling «respond» (31.10.2026: the
          // auto-sent 02-В reply overwrote d without it, the respond procedure never ran and the bid was recorded «не отправлено»)
          this.vars.d = { ...(s.into === "d" || !s.into ? value : {}), decision: "respond", action: "send", reply: value.reply, allow_submit: true, score: 100, reason: value.reason };
          this.allowSubmit = true;
        }
        this.log(decision === "skip" ? `личность пропустила проект: ${value.reason || "не подходит"}` : `личность подготовила отклик на языке ${value.lang || "проекта"}`);
        return;
      }
      case "audience_rows": {
        if (!this.api.audienceRows) throw new FatalError("шаг строк веб-аудитории не поддерживается этим исполнителем: обновите его");
        const stepPath = [this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : ""].filter(Boolean).join("|");
        const result = await this.api.audienceRows({ limit: Number(s.limit) || 200, ...(s.retry_waiting === true ? { retry_waiting: true } : {}), step_path: stepPath });
        this.checkStop();
        if (result?.error) throw new StepError(`Строки аудитории: ${result.error}`, s);
        const items = Array.isArray(result?.items) ? result.items : [];
        this.vars[s.into || "clinics"] = items;
        this.read(items, s.into || "clinics");
        this.log(`строки аудитории: ${items.length}`);
        return;
      }
      case "audience_row_status": {
        if (!this.api.audienceRowStatus) throw new FatalError("запись статуса строки аудитории не поддерживается этим исполнителем: обновите расширение");
        const item = this.vars.item && typeof this.vars.item === "object" ? this.vars.item : {};
        const contactId = Number(item.contact_id || item.id) || 0;
        const status = template(s.status || "", this.vars).trim();
        const reason = template(s.reason || "", this.vars).trim();
        const credentialRef = template(s.credential_ref || "", this.vars).trim();
        const stepPath = [this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", item.key || ""].filter(Boolean).join("|");
        if (!contactId) throw new StepError("Статус строки аудитории требует item.contact_id", s);
        const result = await this.api.audienceRowStatus({ contact_id: contactId, generation: Number(item.audience_generation) || 1, status,
          ...(reason ? { reason } : {}), ...(credentialRef ? { credential_ref: credentialRef } : {}), step_path: stepPath });
        this.checkStop();
        if (result?.error) throw new StepError(`Статус строки аудитории: ${result.error}`, s);
        this.vars[s.into || "row_status"] = result?.row || result;
        this.log(`статус строки аудитории: ${status}`);
        return;
      }
      case "demo_chat": {
        if (!this.api.demoChat) throw new FatalError("шаг демо-чата не поддерживается этим исполнителем: обновите его");
        const resolve = (raw) => {
          const text = `${raw ?? ""}`;
          const exact = text.match(/^\s*\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}\s*$/);
          return exact ? (getPath(this.vars, exact[1]) ?? "") : template(text, this.vars);
        };
        const siteUrl = resolve(s.site_url), clinicName = resolve(s.clinic_name), lang = resolve(s.lang || "en");
        const rowId = Number(getPath(this.vars, "item.id")) || 0;
        const stepPath = [this.currentStep?.path || s._p || "", rowId > 0 ? `row:${rowId}` : ""].filter(Boolean).join("|");
        const result = await this.api.demoChat({ site_url: siteUrl, clinic_name: clinicName, lang, audience_row_id: rowId || null, step_path: stepPath });
        this.checkStop();
        if (result?.error) throw new StepError(`Демо-чат: ${result.error}`, s);
        const value = result?.result ?? result;
        if (value?.status === "failed" || value?.error) throw new StepError(`Демо-чат: ${value?.error || "не удалось подготовить сайт клиники"}`, s);
        this.vars[s.into || "demo"] = value;
        this.log(`Демо-чат ${value?.status || "готов"}: ${value?.pages || 0} страниц`);
        return;
      }
      case "email_send": {
        if (!this.api.demoEmail) throw new FatalError("шаг email_send не поддерживается этим исполнителем: обновите его");
        const demo = getPath(this.vars, s.demo || "demo") || {};
        const rowId = Number(getPath(this.vars, "item.id")) || 0;
        const stepPath = [this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", rowId ? `row:${rowId}` : ""].filter(Boolean).join("|");
        const result = await this.api.demoEmail({ audience_row_id: rowId || null, demo_chat_id: Number(demo.demo_chat_id) || null, step_path: stepPath });
        this.checkStop();
        if (result?.error) throw new StepError(`Письмо по демо: ${result.error}`, s);
        const value = result?.result ?? result;
        this.log(value?.status === "queued" ? "Письмо поставлено в очередь после проверки демо" : `Письмо по демо: ${value?.reason || value?.status || "пропущено"}`);
        return;
      }
      case "email": {
        const send = { ...s, submit: true };
        const into = send.into || "email";
        if (!this.api.email) throw new FatalError("шаг email не поддерживается этим исполнителем: обновите его");
        if (this.submitBlocked(send)) { this.vars[into] = null; return; }
        if (!(await this.permitted(send))) { this.vars[into] = null; return; }
        const to = firstEmailAddress(template(send.to, this.vars));
        const subject = template(send.subject, this.vars);
        const text = template(send.text, this.vars);
        const replyTo = send.reply_to == null ? "" : template(send.reply_to, this.vars).trim();
        const sender = send.sender == null ? "" : template(send.sender, this.vars).trim();
        const contactRaw = send.contact_id == null ? `${getPath(this.vars, "item.contact_id") || ""}` : template(send.contact_id, this.vars).trim();
        const contactId = /^\d+$/.test(contactRaw) ? Number(contactRaw) : null;
        const itemKey = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
        const stepPath = [this.currentStep?.path || send._p || "", this.where?.item ? `item:${this.where.item}` : "", itemKey].filter(Boolean).join("|");
        const result = await this.submitting(send, async () => {
          const answer = await this.api.email({ to, subject, text, ...(replyTo ? { reply_to: replyTo } : {}), ...(sender ? { sender } : {}), ...(contactId ? { contact_id: contactId } : {}),
            item_key: itemKey, action_id: this.permitActionId, step_path: stepPath });
          if (answer?.error) {
            const error = new StepError(`Письмо: ${answer.error}`, send);
            error.deliveryOutcome = answer.outcome === "uncertain" ? "uncertain" : "not_sent";
            throw error;
          }
          return answer?.result ?? answer;
        });
        this.vars[into] = result || { ok: true };
        this.log("Письмо отправлено");
        return;
      }
      case "for_each": {
        // ADR 136: a run handed over inside the loop goes on with the same elements, at the element it stopped at
        const back = this.resumeTake("each");
        let list = back ? (Array.isArray(back.list) ? back.list : []) : getPath(this.vars, s.list);
        if (!Array.isArray(list)) { this.log(`список ${s.list} пуст`); return; }
        // webhook events: the core closes only those the program reached (or skipped as already seen); the rest go to the next run
        const events = s.list === "events";
        if (!back) {
          // the report says why found elements were not judged: seen in earlier runs, or beyond the step's limit
          const total = list.length;
          if (s.only_new && !this.blockTest) {
            const unique = [];
            for (const it of list) {
              const key = `${it?.key ?? ""}`;
              const seen = key !== "" && this.seen.has(key);
              if (seen) { if (events) this.eventsDone.push(`${it.key}`); continue; }
              if (key !== "") this.seen.add(key);
              unique.push(it);
            }
            list = unique;
          }
          this.seenBefore += total - list.length;
          const cap = Math.min(s.limit || 20, 500, this.itemCap || 500);
          if (list.length > cap) this.overLimit += list.length - cap;
          list = list.slice(0, cap);
        }
        // A loop inside an element that already has its verdict (task 170, 01.11.2026: the tags loop of procedures.respond after
        // the pin's upload) is a part of that element's steps: it neither clears the verdict, the permit and «sent» per tag nor
        // reports an outcome of its own — the enclosing element reports one, «sent», when it is done. It used to clear them, so
        // the element went out and was never reported: it stayed «sending» until the core's sweep marked it «unknown».
        const inner = this.decision != null && !judgesOwn(s.steps, this.program.procedures);
        const loop = { empty: back ? Number(back.empty) || 0 : 0 }; (this.loopStack ||= []).push(loop);
        const frame = { k: "each", n: 0, list, loop };
        let nth = back ? Math.max(0, Number(back.n) || 0) : 0, again = !!back;
        if (back && nth >= list.length) throw new FatalError("продолжение запуска не совпало со сценарием: элемента, на котором он был передан, нет");
        this.stack.push(frame); this.inh.push(this.placeOf(s));
        try {
        for (; nth < list.length;) {
          const it = list[nth]; frame.n = nth; nth += 1;
          this.where = { ...this.where, item: nth, items: list.length }; this.progress(nth === 1); /* the loop's size is told at once */
          // the element the run was handed over in keeps its variables and its verdict (allowed to send, already sent)
          if (!again) {
            if (it?.key) this.seen.add(`${it.key}`);
            this.vars[s.as || "item"] = it;
            if (!inner) { this.allowSubmit = false; this.submitted = false; this.decision = null; this.permitKey = null; this.permitActionId = null; this.failureStep = null; this.failureError = null; this.currentStep = null; }
          }
          again = false;
          const previousCard = this.currentBlockCard;
          const trackedCard = this.blockTest && !it?.enriched_full_card ? { url: `${it?.url || ""}`, opened: false, text: "", error: "" } : null;
          if (trackedCard) this.currentBlockCard = trackedCard;
          try {
            const pendingSelector = it && typeof it === "object" ? this.pendingEnrich.get(it) : null;
            if ((s.enrich_full_card || pendingSelector !== undefined) && !it?.enriched_full_card) await this.enrichItem(it, s.card_selector || pendingSelector || "", await this.driver.url().catch(() => ""));
            await this.run(s.steps);
          } catch (e) {
            const bidSkipReason = (e?.code === "BID_TARGET_SKIPPED" || (e?.code === "STOP_RUN" && e.mode === "skipped")) ? `${e.skipReason || e.message}` : await this.closedBidFailure(e);
            if (bidSkipReason) {
              if (inner) { const skip = e?.code === "BID_TARGET_SKIPPED" ? e : new Error(bidSkipReason); skip.code = "BID_TARGET_SKIPPED"; skip.skipReason = bidSkipReason; throw skip; }
              const failedKey = this.permitKey ?? `${it?.key ?? ""}`;
              this.skippedKeys.add(failedKey || `missing:${this.skippedKeys.size}`); this.credit(failedKey, "skipped");
              await this.recordSkippedBid(failedKey, bidSkipReason);
              await this.yieldFn();
              continue;
            }
            if (inner) { if (e?.code === "BREAK") break; throw e; }   // the enclosing element settles what its steps left
            // A persona reply in the default review mode is already stored as an AutomationItem. Close this event and
            // skip the remaining steps for this element; its approved text will enter procedures.respond later.
            if (e?.code === "APPROVAL_DRAFT") {
              if (events && it?.key) this.eventsDone.push(`${it.key}`);
              await this.yieldFn();
              continue;
            }
            // A Facebook confirmation timeout is a known not-sent outcome, not an uncertain submit and not a broken script.
            // Settle this item and continue the batch; the core marks it failed and puts it back into the next run's intake.
            if (e?.deliveryOutcome === "not_sent") {
              await this.record(this.permitKey ?? `${it?.key ?? ""}`, false, `${e?.message || e}`.slice(0, 300));
              await this.yieldFn();
              continue;
            }
            if (e?.code === "BREAK") break;
            // An element allowed to go out whose steps broke before its submit was even asked for (task 10, 28.10.2026: the
            // post text failed to go into the composer): nothing went out, so it is «не отправлено» — the core marks it failed
            // and reads it again — instead of staying «sending» for good and being skipped by only_new. A permitted or started
            // submit is not touched here: settle() reports it as not sent or unknown, never as safe to send again.
            const failedKey = this.permitKey ?? `${it?.key ?? ""}`;
            if (this.decision?.action === "send" && !this.dry && !this.submitted && failedKey && !this.submits.has(failedKey) && e?.code !== "HANDOVER" && !/Yield/.test(`${e?.name || ""}`))
              await this.record(failedKey, false, `${e?.message || e}`.split("\n")[0].slice(0, 300));
            throw e;
          } finally {
            if (trackedCard) { this.cardReads.push(trackedCard); this.currentBlockCard = previousCard; }
          }
          if (inner) { if (events && it?.key) this.eventsDone.push(`${it.key}`); await this.yieldFn(); continue; }
          if (this.decision?.action === "send" && !this.dry) {
            if (this.submitted) this.credit(this.permitKey ?? `${it?.key ?? ""}`, "sent");
            await this.record(this.permitKey ?? `${it?.key ?? ""}`, this.submitted, this.submitted ? "" : this.missingSubmitReason());
          }
          if (events && it?.key) this.eventsDone.push(`${it.key}`);
          await this.yieldFn();
          // the save cap was reached inside this element: it is settled now, the run ends
          if (this.capStop) throw new StopRun("ok", this.capStop);
        }
        } finally { this.loopStack.pop(); this.stack.pop(); this.inh.pop(); }
        if (loop.empty && (loop.empty >= 2 && loop.empty > nth / 2 || loop.empty === nth)) {   // every page empty counts too: a webhook or a chained task brings one element per run
          const why = `«Прочитать поля» вернул пустые поля на ${loop.empty} из ${nth} страниц: похоже, вёрстка страниц изменилась`;
          if (!this.dry && !this.explore) throw new StepError(why, s);
          (this.extractIssues ||= []).push(`extract: ${why}`);
        }
        return;
      }
      case "decide": {
        if (this.decided >= this.maxDecides) { this.vars[s.into || "d"] = { action: "skip", score: 0, reason: "лимит оценок за запуск" }; this.decision = null; this.allowSubmit = false; return; }
        const merged = {};
        for (const name of s.input || ["item"]) { const v = getPath(this.vars, name); if (v && typeof v === "object") Object.assign(merged, v); else if (v != null) merged[name] = v; }
        // judged on a page's text (input «detail») inside a loop over cards: the card's own title and link go along, so a row the
        // core keeps from this verdict is named and linked like the saved ones, not by the page's menu text (24.10.2026)
        const card = getPath(this.vars, "item");
        if (!(s.input || ["item"]).includes("item") && card && typeof card === "object" && (card.title || card.url))
          merged.listing = { ...(card.title ? { title: `${card.title}`.slice(0, 500) } : {}), ...(card.url ? { url: `${card.url}`.slice(0, 2000) } : {}) };
        const key = `${getPath(this.vars, "item.key") || merged.key || ""}`;
        const how = s.instruction ? template(s.instruction, this.vars).slice(0, 4000) : "";
        // the model never sees a key: an API that echoes one has it blanked out here
        // judge:false — the step only registers the element for sending (a ready post): no model call, like the task's «Не оценивать ИИ»
        const d = await this.api.decide(this.redact({ key, data: merged, ...(how ? { instruction: how } : {}), ...(s.judge === false ? { judge: false } : {}) }), this.dry, this.currentStep.aiPath);
        // The core may refuse a repeat or per-run limit without model evaluation; its decide log is authoritative.
        const evaluated = !this.job.params?.no_judge && !["уже обработано", "лимит оценок за прогон", "без оценки ИИ: подходит всё найденное"].includes(`${d?.reason || ""}`);
        if (evaluated) { this.decided += 1; this.decisionKeys.add(sourceKeySig(key || `missing:${this.decided}`)); this.credit(key, "decided"); }
        else if (d?.reason === "уже обработано") { this.seenBefore += 1; this.credit(key, "seen_before"); }
        if (evaluated && d?.action === "skip") { this.skippedKeys.add(key || `missing:${this.skippedKeys.size}`); this.credit(key, "skipped"); }
        this.decision = d;
        this.allowSubmit = !this.dry && !!d?.allow_submit;
        this.vars[s.into || "d"] = d || {};
        this.log(`оценка ${d?.score ?? "?"}%: ${d?.action ?? "skip"}`, { key });
        return;
      }
      case "if": {
        // a resumed run goes back into the branch it took: the condition is not judged again (the page may be another one now)
        const back = this.resumeTake("if"), b = back ? (back.b === "else" ? "else" : "then") : (await this.cond(s.cond || {})) ? "then" : "else";
        this.stack.push({ k: "if", b });
        try { await this.runIn(s, s[b]); } finally { this.stack.pop(); }
        return;
      }
      case "call": await this.callProcedure(s.name, s); return;
      case "save": {
        // a list: every element on its own; a text or a number: saved as text; «Как показать» (format): the row of «Найденное»
        // from the client's template — the item's fields as {{title}}, values HTML-escaped (the core cleans the tags too)
        if (this.capStop) return; // the cap is reached: the element being finished saves nothing more
        const v = getPath(this.vars, s.item || "item");
        const saveLimit = this.program.collection_algorithm ? Math.min(5000, Math.max(1, Number(this.program.collection_algorithm.limit) || 500)) : 500;
        for (const el of (Array.isArray(v) ? v.slice(0, saveLimit) : [v])) {
          if (el == null || el === "") continue;
          let it = typeof el === "object" ? el : { text: `${el}`, key: `${el}`.slice(0, 190) };
          if (this.program.collection_algorithm) {
            const sourceUrl = `${it.source_url || await this.driver.url().catch(() => "")}`;
            const fetchedAt = `${it.fetched_at || new Date().toISOString()}`;
            const facts = Array.isArray(it.facts) ? it.facts.map((fact) => ({ ...fact, source_url: fact.source_url || sourceUrl, fetched_at: fact.fetched_at || fetchedAt })) : [];
            for (const [key, value] of Object.entries(it)) if (!["facts", "source_url", "fetched_at", "verification", "verification_reason", "algorithm"].includes(key) && value != null && value !== "" && !facts.some((fact) => fact.key === key)) facts.push({ key, value, source_url: sourceUrl, fetched_at: fetchedAt });
            it = { ...it, source_url: sourceUrl, fetched_at: fetchedAt, facts, verification: it.verification || "pending", verification_reason: it.verification_reason || "наблюдение собрано; требуется проверка" };
          }
          if (s.format) it = { ...it, _html: template(s.format, { ...this.vars, ...it, item: it }, escapeHtml) };
          if (s.redact_sensitive) it = maskSensitiveData(it);
          it = this.redact(it);
          this.saved.push({ key: `${it.key || keyOf(it, "url")}`, data: it }); this.credit(this.saved[this.saved.length - 1].key, "saved");
          // «Макс. сохранять» of the step and the task's «Не больше N результатов за запуск»: enough found, the run ends well
          const cap = Math.min(Number(s.max) > 0 ? Number(s.max) : Infinity, Number(this.vars.params?.max_results) > 0 ? Number(this.vars.params.max_results) : Infinity);
          if (this.saved.length >= cap) {
            const why = `сохранено ${this.saved.length} — достигнут предел, сценарий завершён`;
            // inside a loop the element's remaining steps still run (its call respond, a publication after the save): the
            // run ends when this element is done, whatever order the author put save and the rest in (owner 31.10.2026)
            if (this.stack.some((f) => f.k === "each")) { this.capStop = why; return; }
            throw new StopRun("ok", why);
          }
        }
        return;
      }
      case "notify": this.notes.push(this.redact(template(s.text, this.vars)).slice(0, 500)); return;
      // «Передать ИИ-агенту» (ADR 102): the element goes to the owner's own agent with the run's report; the core finds the route
      case "agent": {
        const route = `${template(s.route, this.vars)}`.trim(), text = s.text ? this.redact(template(s.text, this.vars)).slice(0, 4000) : "";
        if (this.dry) { this.log(`передал бы ИИ-агенту «${route}»`); return; }
        if (this.agents.length >= 50) { this.log("ИИ-агенту: больше 50 событий за запуск не передаётся"); return; }
        const ev = { route, text };
        if (s.item) {
          const v = getPath(this.vars, s.item), json = v === undefined ? "" : JSON.stringify(this.redact(v)) || "";
          /* one element at most 60 KB, all of a run 1 MB: the report has to fit (the extension's frame is 2 MB) */
          if (v !== undefined) ev.item = json.length > 60000 ? { truncated: true, text: json.slice(0, 60000) } : this.redact(v);
        }
        this.agentBytes = (this.agentBytes || 0) + JSON.stringify(ev).length;
        if (this.agentBytes > 1000000) { this.log("ИИ-агенту: данные запуска больше 1 МБ, остальное не передаётся"); return; }
        this.agents.push(ev);
        return;
      }
      case "set": {
        let value = template(s.value, this.vars);
        // as_text: HTML becomes its text before the length limit — what a keyboard can type into an editor (facebook_group_post v3)
        if (s.as_text && /<\/?[a-z][^>]*>/i.test(value)) value = stripHtml(value);
        if (Number(s.max_chars) > 0 && value.length > Number(s.max_chars)) {
          const fallback = s.fallback ? template(s.fallback, this.vars) : "";
          if (fallback.trim()) value = fallback;
          if (value.length > Number(s.max_chars)) {
            const tail = template(s.tail || "…", this.vars).trim() || "…";
            const limit = Math.max(0, Number(s.max_chars) - tail.length - 2);
            const clipped = value.slice(0, limit);
            let end = 0;
            if (/<\s*[a-z][^>]*>/i.test(value)) {
              const re = /<\/(?:article|li|section|div)\s*>/gi; let match;
              while ((match = re.exec(clipped)) !== null) end = match.index + match[0].length;
              if (!end) end = clipped.lastIndexOf(">") + 1;
            } else {
              end = Math.max(clipped.lastIndexOf("\n\n"), clipped.lastIndexOf("\n"));
              if (end < limit * 0.5) end = clipped.lastIndexOf(" ");
            }
            const body = clipped.slice(0, end || limit).trimEnd();
            value = `${body}\n\n${tail}`.slice(0, Number(s.max_chars));
          }
        }
        setPath(this.vars, s.var, value); return;
      }
      case "pause": await this.pauseCancellable(s.min ?? 2, s.max ?? 6); return;
      case "repeat": {
        const back = this.resumeTake("rep"), frame = { k: "rep", n: 1 };
        if (!back) this.vars.loop = 0;
        this.stack.push(frame);
        try {
        for (let n = back ? Math.max(1, Number(back.n) || 1) : 1; n <= Math.min(s.times || 10, 500); n++) {
          frame.n = n; this.vars.loop = n;
          try { await this.runIn(s, s.steps); } catch (e) { if (e?.code === "BREAK") break; throw e; }
          if (s.cond && await this.cond(s.cond)) break;
          await this.yieldFn();
        }
        } finally { this.stack.pop(); }
        return;
      }
      case "break": throw new BreakLoop();
      case "try": {
        const back = this.resumeTake("try"), frame = { k: "try", b: "steps" };
        this.stack.push(frame);
        try {
          // handed over inside «Если ошибка»: the error was caught on the other executor, its branch goes on here
          if (back?.b === "catch") { frame.b = "catch"; await this.runIn(s, s.catch || []); return; }
          try { await this.runIn(s, s.steps); }
          catch (e) {
            const skipReason = await this.closedBidFailure(e);
            if (skipReason) { const skip = new Error(skipReason); skip.code = "BID_TARGET_SKIPPED"; skip.skipReason = skipReason; throw skip; }
            if (CONTROL.includes(e?.code) || /Paused|Stopping|Yield/.test(`${e?.name || ""}`)) throw e;
            this.vars.error = this.redact(`${e?.message || e}`).slice(0, 500); this.log(`ошибка поймана: ${this.vars.error}`);
            // the source's own «Попробовать» caught it: the run goes on, the source is reported as failed (ADR 112)
            if (s === this.topStep && this.src && !this.src.error) this.src.error = this.vars.error.slice(0, 300);
            this.failureStep = null; this.failureError = null;
            frame.b = "catch";
            await this.runIn(s, s.catch || []);
          }
        } finally { this.stack.pop(); }
        return;
      }
      case "stop": throw new StopRun(s.mode, template(s.reason, this.vars) || undefined);
      case "calc": this.vars[s.var] = calc(s.expr, this.vars); return;
      case "regex": {
        const text = template(s.from, this.vars); let re;
        try { re = new RegExp(s.pattern, "giu"); } catch (e) { throw new FatalError(`неверный шаблон ${s.pattern}`); }
        const all = [...text.matchAll(re)].slice(0, 200).map((m) => m[1] ?? m[0]);
        this.vars[s.into || "found"] = s.all ? all : (all[0] ?? "");
        return;
      }
      case "date": this.vars[s.into || "date"] = parseDate(template(s.from, this.vars), s.add_days || 0); return;
      case "match": {
        const ov = getPath(this.vars, s.options);
        const opts = Array.isArray(ov) ? ov.map((o) => (o && typeof o === "object" ? (o.label ?? o.title ?? o.name ?? o.text ?? JSON.stringify(o)) : o)) : template(s.options, this.vars).split(",").map((x) => x.trim()).filter(Boolean);
        this.vars[s.into || "picked"] = bestMatch(template(s.value, this.vars), opts);
        return;
      }
      case "filter": {
        const list = getPath(this.vars, s.list); const out = [];
        for (const it of Array.isArray(list) ? list : []) { this.vars[s.as || "item"] = it; if (await this.cond(s.cond || {})) out.push(it); }
        this.vars[s.into || s.list] = out;
        return;
      }
      case "dedupe": {
        // one step instead of a loop: the key of an element is the values of the named fields (or the whole element)
        // one list or several, merged in their order; the result goes to «into» (default: the one list, or «merged»)
        const names = Array.isArray(s.list) ? s.list : [s.list || "items"];
        const items = names.flatMap((n) => { const l = getPath(this.vars, n); return Array.isArray(l) ? l : []; });
        const norm = (v) => { const t = v === undefined || v === null ? "" : (typeof v === "object" ? canonicalJson(v) : String(v)); return s.exact ? t : t.replace(/\s+/g, " ").trim().toLowerCase(); };
        const keyOf = (it) => (s.by && s.by.length ? s.by.map((f) => norm(getPath(it && typeof it === "object" ? it : { value: it }, f))).join("\u0001") : norm(it));
        const seen = new Map();
        // an element with every key field empty is not a duplicate of another one: nothing to compare it by
        (s.keep === "last" ? [...items].reverse() : items).forEach((it, i) => { let k = keyOf(it); if (k.replace(/\u0001/g, "") === "") k = `\u0002${i}`; if (!seen.has(k)) seen.set(k, it); });
        const out = [...seen.values()];
        this.vars[s.into || (names.length === 1 ? names[0] : "merged")] = s.keep === "last" ? out.reverse() : out;
        return;
      }
      case "push": {
        const listName = s.list || "items";
        const cur = Array.isArray(getPath(this.vars, listName)) ? getPath(this.vars, listName) : [];
        const v = getPath(this.vars, s.value);
        setPath(this.vars, listName, cur.concat(Array.isArray(v) ? v : (v === undefined ? [] : [v])).slice(-5000));
        return;
      }
      case "keep": this.kept[s.var] = getPath(this.vars, s.var) ?? null; return;
      case "ai": {
        // «Запрос к ИИ»: the instruction plus the collected data (the named variables, or everything collected so far)
        const data = {};
        const names = (s.input && s.input.length) ? s.input : Object.keys(this.vars).filter((k) => !["params", "targets", "events"].includes(k));
        for (const n of names) { const v = getPath(this.vars, n); if (v !== undefined) data[n] = v; }
        if (!this.api.ai) { this.vars[s.into || "ai"] = ""; return; }
        const ask = () => this.api.ai(this.redact({ instruction: template(s.instruction, this.vars), data, step_path: this.currentStep.aiPath })).catch((e) => ({ text: "", error: `${e?.message || e}` }));
        let r = await ask();
        // the model failed: once more after a pause, then the run stops as a failure of the environment (retried later,
        // never «repaired») — an empty answer passed on would quietly save or send nothing useful
        // the core's cap of model calls per run is the run's own budget, not a failure: the step gives an empty answer as before
        if (r?.limit) { this.vars[s.into || "ai"] = ""; this.log(`запрос к ИИ: ${r.error}`); return; }
        if (r?.error) { this.log(`запрос к ИИ: ${r.error} — повтор через 20 с`); await this.human.wait(20000); r = await ask(); }
        if (r?.error) { const err = new Error(`запрос к ИИ не удался: ${r.error}`); err.code = "ENVIRONMENT"; throw err; }
        this.vars[s.into || "ai"] = r?.text || "";
        if (typeof r?.helper_text === "string" && r.helper_text) setPath(this.vars, "helper.text", r.helper_text);
        this.log(r?.error ? `запрос к ИИ: ${r.error}` : `ИИ → ${s.into || "ai"}: ${`${r?.text || ""}`.slice(0, 80)}`);
        return;
      }
      case "classify": {
        const into = s.into || "classify", type = s.type === "choice" ? "choice" : "yes_no";
        const payload = { text: template(s.text, this.vars).slice(0, 4000), question: template(s.question, this.vars).slice(0, 1000), type, key_source: s.key_source || "auto",
          step_path: this.currentStep.path };
        if (type === "choice") payload.choices = (Array.isArray(s.choices) ? s.choices : []).map((x) => template(x, this.vars).slice(0, 160)).filter(Boolean).slice(0, 10);
        let r;
        try {
          if (!this.api.classify) throw new Error("classify_not_supported");
          r = await this.api.classify(this.redact(payload));
          if (r?.error) throw new Error(`${r.error}`);
          if (type === "yes_no") {
            if (typeof r?.p !== "number" || !Number.isFinite(r.p) || r.p < 0 || r.p > 1) throw new Error("invalid_response");
            setPath(this.vars, into, { p: r.p, label: r.label || (r.p >= 0.5 ? "yes" : "no"), choice: null, probabilities: {} });
          } else {
            if (typeof r?.choice !== "string" || !payload.choices.includes(r.choice)) throw new Error("invalid_response");
            const probabilities = r.probabilities && typeof r.probabilities === "object" && !Array.isArray(r.probabilities) ? r.probabilities : {};
            setPath(this.vars, into, { p: typeof r.p === "number" && Number.isFinite(r.p) ? r.p : null, label: r.label || r.choice, choice: r.choice, probabilities });
          }
          this.log(`Jev классифицировал → ${into}`);
          return;
        } catch (e) {
          const error = this.redact(`${e?.message || e}`).slice(0, 300) || "jev_unavailable";
          setPath(this.vars, into, { error });
          this.log(`Jev: ${error}`);
          if (s.required) throw new StepError(`Быстрая классификация Jev: ${error}`, s);
          return;
        }
      }
      case "youtube": {
        // ADR 114: the core asks YouTube (Data API v3 with the task's or the platform's key, or the channel's RSS) — no key here
        if (!this.api.youtube) throw new FatalError("шаг YouTube не поддерживается этим исполнителем: обновите его");
        const req = { action: s.action, limit: s.limit, rss: !!s.rss };
        for (const f of ["query", "channel", "video", "order", "published_after", "region", "lang"]) if (s[f] != null && s[f] !== "") req[f] = template(s[f], this.vars);
        const r = await this.api.youtube(this.redact(req));
        if (r?.error) {
          // a spent day's quota is not a broken scenario: the run stops as an environment failure (retried later, never «repaired»)
          if (r.code === "quota" || r.code === "unavailable") { const err = new Error(`YouTube: ${r.error}`); err.code = "ENVIRONMENT"; throw err; }
          if (r.code === "key") throw new ApiAuthError(`YouTube: ${r.error}`);
          if (s.optional) { this.log(`YouTube: ${r.error}`); this.vars[s.into || "items"] = []; return; }
          throw new StepError(`YouTube: ${r.error}`, s);
        }
        const items = Array.isArray(r?.items) ? r.items : [];
        this.vars[s.into || "items"] = items;
        this.read(items, s.into || "items");
        this.log(`YouTube (${s.action}${r?.source === "rss" ? ", RSS" : ""}): ${items.length} элементов`);
        return;
      }
      default: throw new FatalError(`неизвестный шаг ${s.op}`);
    }
  }

  /**
   * A click on this element would post a form (see submitsFormEl): never in a dry run or while exploring. {nth} — the match
   * of click_text; {click} — a click step (the extension, which has no network net, then also refuses any element inside a
   * form that posts: DRIVER.md «submitsForm»).
   */
  async submitsForm(selector, opts = {}) { return this.driver.submitsForm(selector, opts).catch(() => false); }

  /**
   * «Отправить одобренные»: the program's respond procedure for each item the client approved, the same loop for the node and
   * the extension. A step error fails only its item; a control signal (stop, a lost login, a fatal error, the runtime
   * stopping) ends the run, the current item's outcome recorded first — a reply already submitted is never sent again.
   */
  async sendApproved(approved) {
    if (!this.program.procedures?.respond) throw new FatalError("в сценарии нет процедуры отправки ответа (respond)");
    // ADR 136: a send run handed over goes on with the same approved elements (the core's list changes as they go out)
    const back = this.resumeTake("approved"), list = back ? (Array.isArray(back.list) ? back.list : []) : (approved || []);
    const frame = { k: "approved", n: 0, list };
    let again = !!back;
    if (back && (Number(back.n) || 0) >= list.length) throw new FatalError("продолжение отправки не совпало: одобренного элемента, на котором она была передана, нет");
    this.stack.push(frame);
    try {
    for (let n = back ? Math.max(0, Number(back.n) || 0) : 0; n < list.length; n++) {
      const it = list[n]; frame.n = n;
      if (!again) {
        this.vars.item = { ...(it.data || {}), key: it.key, url: it.url || it.data?.url, title: it.title || it.data?.title };
        const persona = it.data?._persona_reply || {};
        this.vars.d = { action: "send", reply: it.reply, allow_submit: true, score: 100,
          ...(typeof persona.contact_email === "string" && persona.contact_email.trim() ? { contact_email: persona.contact_email.trim().slice(0, 254) } : {}),
          ...(typeof persona.subject === "string" && persona.subject.trim() ? { subject: persona.subject.trim().slice(0, 250) } : {}) };
        this.allowSubmit = true; this.submitted = false; this.permitKey = null;
        this.failureStep = null; this.failureError = null; this.currentStep = null;
      }
      again = false;
      const key = () => this.permitKey ?? it.key;
      const uploadsBefore = this.uploads.length;
      try {
        await this.callProcedure("respond");
        // A completed upload-only response selects and verifies the file but has not sent this item.
        // Leave its send outcome untouched so the step-run owner can report it as selected, not sent.
        if (!(this.uploads.length > uploadsBefore && !this.submitted && !this.submits.has(key())))
          await this.record(key(), this.submitted, this.submitted ? "" : this.missingSubmitReason());
      }
      catch (e) {
        const bidSkipReason = (e?.code === "BID_TARGET_SKIPPED" || (e?.code === "STOP_RUN" && e.mode === "skipped")) ? `${e.skipReason || e.message}` : await this.closedBidFailure(e);
        if (bidSkipReason) {
          const itemKey = key(); this.skippedKeys.add(itemKey || `missing:${this.skippedKeys.size}`); this.credit(itemKey, "skipped");
          await this.recordSkippedBid(itemKey, bidSkipReason);
          continue;
        }
        if (e?.deliveryOutcome === "not_sent") {
          await this.record(key(), false, `${e?.message || e}`.slice(0, 300));
          continue;
        }
        const control = ["STOP_RUN", "TEST_REACHED", "AUTH_REQUIRED", "API_AUTH", "FATAL", "ENVIRONMENT", "RUNTIME_PAUSED", "RUNTIME_STOPPING", "HANDOVER"].includes(e?.code) || /Paused|Stopping|Yield/.test(`${e?.name || ""}`);
        if (!control) { await this.record(key(), this.submitted, this.submitted ? "" : `${e?.message || e}`.slice(0, 300)); continue; }
        // a program's own stop without a submit closes the item as unsent: left approved, it would be sent again at once;
        // a submit that broke off is «unknown» (ADR 110) — never left approved either
        if (e?.code !== "HANDOVER" && (this.submitted || e?.code === "STOP_RUN" || this.submits.get(key())?.state === "unknown")) await this.record(key(), this.submitted, this.submitted ? "" : `${e?.message || e}`.slice(0, 300));
        throw e;
      }
    }
    } finally { this.stack.pop(); }
  }

  refuse(why) {
    this.log(`пропущено в пробном режиме: ${why}`);
    if (this.explore) throw new FatalError(`${why} — в исследовании и пробном прогоне отправка запрещена`);
  }

  extractProblem() { return this.extractIssues?.length ? this.redact(`Пробный прогон: ${this.extractIssues.join(" | ")}. Проверь селекторы действием extract_list (для JSON — пути полей json_list по ответу api) и верни исправленную программу.`) : null; }

  async checkHost() {
    const url = await this.driver.url();
    if (url && url !== "about:blank" && !hostAllowed(url, this.domains)) {
      await this.driver.back().catch(() => {});
      throw new FatalError(`сайт увёл на чужой адрес ${url}`);
    }
  }
}

/** Which of name, size, type and hash of a selected file differ from the vault record (no file content). */
function uploadDiff(readback, meta) {
  const out = [];
  if (readback?.name !== meta.name) out.push(`name ${JSON.stringify(`${readback?.name ?? ""}`.slice(0, 120))} ≠ ${JSON.stringify(`${meta.name}`.slice(0, 120))}`);
  if (Number(readback?.size) !== Number(meta.size)) out.push(`size ${readback?.size} ≠ ${meta.size}`);
  if (readback?.mime !== meta.mime) out.push(`mime ${JSON.stringify(readback?.mime ?? "")} ≠ ${JSON.stringify(meta.mime)}`);
  if (readback?.sha256 && readback.sha256 !== meta.sha256) out.push("sha256 differs");
  return out.join("; ") || "no field differs";
}
