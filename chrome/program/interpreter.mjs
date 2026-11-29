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

import { brandNames } from "./reddit-text.mjs";
import { OwnerQuestion } from "./owner-question-error.mjs";
import { StopRun, OwnerHold, BreakLoop, SkipItem, TestReached, AuthRequiredError, ApiAuthError, StepError, WatchdogFailed, FatalError, OffDomainError, Handover } from "./errors.mjs";
import { bound, placeName } from "./places.mjs";
import { preview, blockPreview, nestDotted, getPath, setPath, getJsonPath, template, templateJsonBody, wellFormed, jsonText, escapeHtml, escapeJsonString, calc, parseDate, bestMatch, condition, hostAllowed, keyOf, facebookGroupKey, canonicalJson, parseFeed, toBase64, stripHtml, cleansField, canonsField, numbersField, canonicalUrl, parseCount, makeRedactor, redactionSecrets, maskSensitiveData } from "./values.mjs";
import { Pacing } from "./pacing.mjs";
import { isPublicCollectionUrl, runCollectionAlgorithm } from "./collection-algorithms.mjs";
import { snapshotInPage, publicationDiagnosticsInPage } from "./page-functions.mjs";
import { classifyBidTarget } from "./bid-target-classifier.mjs";
import { classifyFreelancerBidConfirmation, freelancerProjectId } from "./freelancer-bid-confirmation.mjs";
import { gateCommentRows } from "./comment-gate.mjs";
import { dispatchInterruptions, interruptionHostAllowed } from "./interruption-dispatcher.mjs";
import { matchingPublication, toastPostUrl } from "./publication-confirmation.mjs";
import { calculateFreelancehuntBidPricing } from "./freelancehunt-bid-pricing.mjs";
import { freelancerBidReference, freelancerBidRefusal } from "./freelancer-bid-floor.mjs";
import { normalizeThreadsCommentRows, readThreadsActivity, postThreadsReply } from "./threads-comments.mjs";
import { fitPlatformText, fitTextToLimit } from "./platform-text-limits.mjs";
import { collectInstagramProfileReelsInPage } from "./instagram-reels.mjs";
import { collectVideoIdeaFollowers } from "./video-ideas-audience.mjs";
import { CREWELL_NEXT_PAGE_SELECTOR, CREWELL_POSITION_DICTIONARY, CREWELL_VESSEL_DICTIONARY, buildCrewellSearchUrl, classifyCrewellPage, flattenCrewellDictionary, matchCrewellDictionary, nextCrewellPageHref } from "./crewell-search.mjs";

/** UTF-8 → base64 in Node and in the browser extension (the extension has no Buffer: Crewell page_html failed «Buffer is not defined», 15.11.2026). */
export function utf8ToBase64(text) {
  const value = `${text ?? ""}`;
  if (typeof Buffer !== "undefined") return Buffer.from(value, "utf8").toString("base64");
  const bytes = new TextEncoder().encode(value); let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Codes/links remain available to the live browser run but never cross an executor handoff. */
function stripEmailValues(value, secrets = []) {
  if (typeof value === "string") return secrets.reduce((text, secret) => secret ? text.split(secret).join("[email-value]") : text, value);
  if (Array.isArray(value)) return value.map((entry) => stripEmailValues(entry, secrets));
  if (!value || typeof value !== "object") return value;
  if (value.status === "matched" && ["code", "link"].includes(value.kind) && typeof value.value === "string") {
    const { value: _secretValue, ...safe } = value;
    return Object.fromEntries(Object.entries(safe).map(([key, entry]) => [key, stripEmailValues(entry, secrets)]));
  }
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, stripEmailValues(entry, secrets)]));
}

const AUTH_MISSES_FOR_LOGIN = 3, AUTH_MISS_SPAN_MS = 30 * 60 * 1000;

/** Static addresses of «Открыть страницу» in the order a run meets them (not inside «Для каждого», not by plain request). */
export function plannedPages(steps, out = []) {
  for (const s of steps || []) {
    if (!s || typeof s !== "object" || s.op === "for_each") continue;
    if (s.op === "goto" && typeof s.url === "string" && !s.url.includes("{{") && !s.via && /^https?:\/\//.test(s.url) && !out.includes(s.url)) out.push(s.url);
    for (const b of ["steps", "then", "else", "catch"]) if (Array.isArray(s[b])) plannedPages(s[b], out);
  }
  return out;
}
/** Steps that work on the page in the shared browser window; slow steps that do not need it (the window is given away). */
export const WINDOW_OPS = new Set(["goto", "back", "reload", "check_auth", "auth_check", "site_lookup", "crewell_search", "page_state", "page_html", "dismiss", "dismiss_overlays", "click", "click_text", "type", "set_value", "clear", "select", "check", "press", "hover", "mouse", "scroll", "stripe_setup",
  "ai_fill_form", "persona_reply", "await_user", "wait", "wait_until", "get", "extract", "extract_list", "feed", "fetch", "currency_rates", "freelancehunt_bid_pricing", "storage_get", "open_tab", "close_tab", "download", "upload", "screenshot", "collection_algorithm", "threads_comments_read", "threads_reply_post"]);
// «Запрос к API» and «YouTube» (the core asks YouTube) need no page either: the window goes to whoever waits while they answer
export const WINDOW_FREE_SLOW = new Set(["pause", "decide", "ai", "classify", "ask_owner", "youtube_transcript", "transcribe", "notify", "agent", "watchdog", "api", "site_read", "site_write", "web_mentions", "web_search", "tgstat", "telemetr", "apify", "youtube", "youtube_upload", "youtube_comments_collect", "youtube_comment_reply", "instagram_publish", "threads_publish", "linkedin_post", "tiktok_publish", "phone_publish", "phone_recipe", "phone_read", "threads_phone_follow", "threads_phone_bio", "persona_audit", "demo_chat", "email", "video_from_text", "video_compose", "video_generate", "video_talking", "platform_policy_check", "image_from_reference", "carousel_render", "replicate_run", "together_run", "video_broll"]);

// not counted against the run's action budget: the program's own logic and the waiting steps (they do nothing on the site)
export const BOOKKEEPING = new Set(["for_each", "if", "call", "save", "set", "comment_gate", "notify", "agent", "watchdog", "decide", "pause", "wait", "wait_until", "repeat", "try", "break", "stop", "hold", "ask_owner", "await_user", "resolve_site_hold", "video_ideas_validate"]);
// every executed step, bookkeeping included, counts here: nested repeats around «set» spent no action and ran for ever,
// starving the node's event loop (other tasks, the messengers) and the extension's service worker (review of 19.10.2026)
export const MAX_STEPS = 200000;
// how often a run gives the event loop a turn (timers: the watchdog, «Остановить», the window gate)
const RATE_LIMIT_WAITS_MS = [6000, 15000];
const RATE_LIMIT_MAX_WAIT_MS = 30000;
const YIELD_EVERY = 200;
// a long pause is cut into slices this long: a stopped run ends soon, and the node's window is not passed back and forth often
const PAUSE_SLICE_MS = 20000;
const CHALLENGE_WAIT_MS = 40000;

/** Compare publication identity while ignoring comment-specific and tracking query parameters. */
function samePublicationUrl(expected, current) {
  try {
    const a = new URL(expected), b = new URL(current);
    if (a.protocol !== b.protocol || a.host.toLowerCase() !== b.host.toLowerCase()) return false;
    const path = (value) => {
      const pathname = value.pathname.replace(/\/$/u, "") || "/";
      if (/^(?:www\.)?instagram\.com$/iu.test(value.hostname))
        return pathname.replace(/^(\/(?:p|reel|reels|tv)\/[^/]+)\/c\/[^/]+$/iu, "$1");
      return pathname;
    };
    if (path(a) !== path(b)) return false;
    const ignored = /^(?:lc|comment_id|reply_id|thread_id|fbclid|gclid|igshid|utm_.+)$/i;
    const query = (url) => [...url.searchParams.entries()].filter(([key]) => !ignored.test(key)).sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
    return JSON.stringify(query(a)) === JSON.stringify(query(b));
  } catch { return false; }
}

function validThreadsActivityCursor(cursor) {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)
    || typeof cursor.comment_id !== "string" || !/^[A-Za-z0-9_-]{1,180}$/.test(cursor.comment_id)
    || typeof cursor.created_at !== "string" || !Number.isFinite(Date.parse(cursor.created_at))) return false;
  const commentUrl = typeof cursor.comment_url === "string" ? cursor.comment_url.trim() : "";
  if (!commentUrl) return true;
  try {
    const url = new URL(commentUrl);
    return url.protocol === "https:" && ["threads.com", "www.threads.com", "threads.net", "www.threads.net"].includes(url.hostname.toLowerCase())
      && /\/(?:post|comment)\/[A-Za-z0-9_-]+(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}

/** The publication a comment belongs to: its own address. A step URL counts only when it names the comment's post (it must not
 *  confirm itself), so an open page of another post never becomes the context. */
function commentSourceUrl(item, stepUrl = "") {
  const own = [item?.video_url, item?.post_url, item?.publication_url, item?.comment_url, item?.permalink].map((value) => `${value ?? ""}`.trim()).find(Boolean);
  if (own) return own;
  const id = [item?.source_post_id, item?.post_id, item?.video_id, item?.publication_id].map((value) => `${value ?? ""}`.trim()).find(Boolean);
  if (!id || !stepUrl) return "";
  try {
    const target = new URL(stepUrl);
    return [...target.pathname.split("/"), ...target.searchParams.values()].some((part) => decodeURIComponent(part) === id) ? stepUrl : "";
  } catch { return ""; }
}

function commentTargetContext(item, job) {
  const first = (...values) => values.map((value) => `${value ?? ""}`.trim()).find(Boolean) || "";
  const jobTenantId = first(job?.tenant_id, job?.tenant?.id);
  const itemTenantId = first(item?.tenant_id, item?.tenant?.id);
  return {
    tenantMismatch: Boolean(jobTenantId && itemTenantId && jobTenantId !== itemTenantId),
    target: {
      ...(first(item?.source_post_id, item?.post_id, item?.video_id, item?.publication_id)
        ? { source_post_id: first(item?.source_post_id, item?.post_id, item?.video_id, item?.publication_id).slice(0, 190) } : {}),
      ...(jobTenantId || itemTenantId ? { tenant_id: jobTenantId || itemTenantId } : {}),
      ...(first(item?.channel, item?.platform, item?.network)
        ? { channel: first(item?.channel, item?.platform, item?.network).slice(0, 80) } : {}),
    },
  };
}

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
function submitLogValue(value, depth = 0) {
  const short = (text) => `${text ?? ""}`.replace(/\s+/gu, " ").trim().slice(0, 120);
  if (value == null || ["string", "number", "boolean"].includes(typeof value)) return short(value);
  if (Array.isArray(value)) return short(value.slice(0, 3).map((item) => submitLogValue(item, depth + 1)).filter(Boolean).join(" / "));
  if (typeof value !== "object") return short(value);
  const amount = value.amount ?? value.price;
  if (amount != null) {
    const currency = value.currency ?? value.currency_code ?? value.currencyCode;
    return short(`${submitLogValue(amount, depth + 1)}${currency ? ` ${submitLogValue(currency, depth + 1)}` : ""}`);
  }
  for (const key of ["text", "excerpt", "label", "title", "name", "value", "any", "selector"]) {
    if (value[key] != null && value[key] !== "") return submitLogValue(value[key], depth + 1);
  }
  if (depth < 2) {
    try { return short(JSON.stringify(value)); } catch { /* a selector should not be cyclic, but the log must remain readable */ }
  }
  return "[object]";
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
function walkProgramSteps(steps, visit) {
  for (const step of steps || []) {
    if (!step || typeof step !== "object") continue;
    visit(step);
    for (const block of ["steps", "then", "else", "catch"]) if (Array.isArray(step[block])) walkProgramSteps(step[block], visit);
  }
}
function approvedMainStepLoop(program) {
  const candidates = [];
  walkProgramSteps(program?.steps, (step) => {
    if (step.op !== "for_each" || step.list !== "events" || !Array.isArray(step.steps)) return;
    let decisions = 0, submits = 0;
    walkProgramSteps(step.steps, (child) => {
      if (child.op === "decide") decisions += 1;
      if (child.submit === true) submits += 1;
    });
    if (decisions === 1 && submits > 0) candidates.push(step);
  });
  return candidates.length === 1 ? candidates[0] : null;
}
const VERIFY_READ_OPS = new Set(["goto", "back", "reload", "check_auth", "auth_check", "site_lookup", "crewell_search", "page_state", "page_html", "site_read", "wait", "wait_until", "pause", "get", "extract", "extract_list", "feed", "fetch", "json_list", "scroll", "set", "calc", "regex", "date", "match", "filter", "dedupe", "push", "if", "for_each", "repeat", "try", "call", "break", "stop", "threads_comments_read", "freelancehunt_bid_pricing", "router", "video_ideas_validate"]);
function verificationProcedure(procedures = {}) {
  const matches = Object.entries(procedures).filter(([name]) => name === "verify" || /_verify$/.test(name));
  if (matches.length !== 1) return null;
  const [name, steps] = matches[0];
  const safe = (list, stack = new Set()) => {
    for (const step of list || []) {
      if (!step || typeof step !== "object" || !VERIFY_READ_OPS.has(step.op) || step.submit) return false;
      if (step.op === "call") {
        const target = `${step.name || ""}`;
        if (!Array.isArray(procedures[target]) || stack.has(target)) return false;
        const next = new Set(stack); next.add(target);
        if (!safe(procedures[target], next)) return false;
      }
      for (const block of ["steps", "then", "else", "catch"]) if (Array.isArray(step[block]) && !safe(step[block], stack)) return false;
    }
    return true;
  };
  return safe(steps) ? name : null;
}
function isAdvanceWrite(step) {
  const target = `${step?.ability || step?.key || step?.var || step?.into || ""}`;
  return step?.op === "keep" || ((step?.op === "site_write" || step?.op === "storage_set" || step?.op === "storage_delete") && /advance|cursor|checkpoint/i.test(target));
}
/**
 * A failed site_write whose answer does not prove that the site never applied it: the core's explicit delivery
 * «uncertain» (connection lost, transport error, 5xx, a rate limit the core retries itself), or — from a core that does not
 * send the delivery field yet — its codes for those cases. No answer at all is ambiguous too.
 */
function siteWriteAmbiguous(answer) {
  if (!answer || typeof answer !== "object") return true;
  if (answer.delivery === "uncertain") return true;
  if (answer.delivery === "not_sent") return false;
  return ["site_unreachable", "site_rate_limited"].includes(`${answer.code || ""}`);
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
const REDDIT_URL = /(?:https?:\/\/|www\.)[^\s<>"']+|(?<![\p{L}\p{N}_@])(?:(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63}|(?:\d{1,3}\.){3}\d{1,3})(?:\/[^\s<>"']*)?/iu;
// the codes a «Попробовать» never catches and «Отправить одобренные» treats as the end of the run
const CONTROL = ["BREAK", "STOP_RUN", "OWNER_HOLD", "TEST_REACHED", "AUTH_REQUIRED", "API_AUTH", "WATCHDOG_FAILED", "FATAL", "RUNTIME_PAUSED", "RUNTIME_STOPPING", "BROWSER_STEP_TIMEOUT", "HANDOVER", "APPROVAL_DRAFT", "BID_TARGET_SKIPPED", "POLICY_PENDING"];
const CLICK_INTERCEPTED = /intercepts pointer events|not receiving pointer events|element is obscured|element is covered by (?:another|other) element|click intercepted|another element would receive|элемент(?:а)?(?: страницы)?\s+(?:перекрыт|накрыт)\s+(?:другим|иным) элементом|нажатие\s+не выполнено|клик\s+перехвачен/iu;
const BLOCK_TEST_ACTIONS = new Set(["click", "click_text", "type", "set_value", "clear", "select", "check", "press", "hover", "mouse", "dismiss", "dismiss_overlays", "upload", "download", "screenshot", "save", "decide", "notify", "agent", "api", "ai", "classify", "youtube", "youtube_upload", "youtube_comment_reply", "instagram_publish", "threads_publish", "linkedin_post", "tiktok_publish", "youtube_transcript", "transcribe", "phone_publish", "phone_recipe", "phone_read", "threads_phone_follow", "threads_phone_bio", "tgstat", "telemetr", "apify", "persona_audit", "persona_reply", "await_user", "ai_fill_form", "audience_row_status", "email_confirm_wait", "await_email", "vault_generate_password", "vault_fill_login", "fetch", "web_mentions", "web_search", "site_write", "tg_send", "tg_join", "tg_leave", "tg_invite", "add_target", "storage_set", "storage_delete", "email", "email_send", "demo_chat", "replicate_run", "together_run", "send", "post", "submit", "hold", "resolve_site_hold", "platform_policy_check", "threads_reply_post"]);
const ENRICH_CARD_LIMIT = 20;
const PLATFORM_SECRET = /_SERVICE$/;   // the platform's keys handed to the built-in steps only
/** ADR 144: the hosts a trial key may go to — the registry row's «hosts» (any service, no code of its own), «host» from an older core. */
const trialHostsOf = (e) => [...new Set([e?.host, ...(Array.isArray(e?.hosts) ? e.hosts : [])].filter((h) => typeof h === "string" && h).map((h) => h.toLowerCase()))];
// page-reading steps used to name a list source by its literal address; helper-page reads alone are not a source (ADR 112)
const READS = new Set(["goto", "feed", "fetch", "api", "tgstat", "telemetr", "apify", "web_search", "open_tab", "extract_list", "json_list", "extract", "get", "freelancehunt_bid_pricing", "persona_reply", "youtube_comments_collect", "phone_read", "threads_comments_read"]);
const LIST_SOURCE_OPS = new Set(["collection_algorithm", "feed", "extract_list", "apify", "json_list", "audience_rows", "site_read", "youtube", "youtube_comments_collect", "phone_read", "threads_comments_read"]);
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
const EMPTY_SKIP_SOURCES = new Set(["feed", "extract_list", "fetch", "api", "json_list", "tgstat", "telemetr", "apify", "youtube", "youtube_comments_collect", "collection_algorithm", "audience_rows", "site_read", "phone_read", "threads_comments_read"]);
const EMPTY_SKIP_MODEL_STEPS = new Set(["ai", "decide", "classify", "platform_policy_check", "agent", "persona_reply", "persona_audit", "demo_chat", "demo_email", "call"]);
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
const COLLECTION_READ_ONLY = new Set(["collection_algorithm", "goto", "wait", "wait_until", "pause", "check_auth", "page_state", "page_html", "extract", "extract_list", "get", "scroll", "web_search", "phone_read", "threads_comments_read",
  "for_each", "if", "repeat", "break", "try", "stop", "set", "calc", "regex", "date", "match", "filter", "dedupe", "push", "keep", "save", "close_tab"]);
function collectionStepsReadOnly(steps) {
  for (const s of steps || []) {
    if (!s || typeof s !== "object" || !COLLECTION_READ_ONLY.has(s.op)) return false;
    for (const b of ["steps", "then", "else", "catch"]) if (Array.isArray(s[b]) && !collectionStepsReadOnly(s[b])) return false;
  }
  return true;
}

// banners a «Закрыть всплывающие окна» step tries after the program's own selectors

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

const MINIMUM_BUDGET_PATTERN = /(?:minimum\s+(?:(?:project|bid)\s+)?(?:budget|bid|amount|price)|minimum\s+you\s+can\s+bid|минимальн[\p{L}]*\s+(?:бюджет|сумм|стоимост|ставк)|мінімальн[\p{L}]*\s+(?:бюджет|сумм|стоимост)|мінімальн[\p{L}]*\s+(?:бюджет|сум|вартіст))[\s\S]{0,80}?([\d][\d \u00a0\u202f.,]*?)\s*(UAH|USD|EUR|PLN|GBP|KZT|[A-Z]{3}|грн|₴|\$|€|£)/iu;
const BELOW_MINIMUM_REFUSAL_PATTERN = /(?:(?:budget|amount|bid|cost|price).{0,80}(?:too\s+low|below\s+(?:the\s+)?minimum|less\s+than\s+(?:the\s+)?minimum)|(?:too\s+low|below\s+(?:the\s+)?minimum).{0,80}(?:budget|amount|bid|cost|price)|(?:бюджет|сумм\w*|ставк\w*|цен\w*|вартіст\w*).{0,80}(?:занизьк\w*|надто\s+низьк\w*|нижч\w*\s+за\s+мінімум|ниже\s+минимум)|(?:занизьк\w*|надто\s+низьк\w*|ниже\s+минимум).{0,80}(?:бюджет|сумм\w*|ставк\w*|цен\w*|вартіст\w*))/iu;
const FREELANCER_PROPOSAL_LENGTH_PATTERN = /(?:your\s+)?(?:proposal|bid|cover(?:ing)?\s+letter)[\s\S]{0,120}?(?:not\s+be\s+greater\s+than|greater\s+than|exceed(?:s)?|maximum|max(?:imum)?\s+of)\s*\d{2,5}\s*characters?/iu;

function amountNumber(raw) {
  let value = `${raw ?? ""}`.replace(/[\s\u00a0\u202f]/gu, "").replace(/[^\d.,+-]/g, "");
  const comma = value.lastIndexOf(","), dot = value.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    const decimal = comma > dot ? "," : ".";
    value = value.replace(/[.,]/g, (mark) => mark === decimal ? "." : "");
  } else if (comma >= 0) value = /,\d{1,2}$/.test(value) ? value.replace(",", ".") : value.replace(/,/g, "");
  return Number(value);
}

function currencyCode(raw) {
  const text = `${raw || ""}`.trim().toUpperCase();
  return ({ "ГРН": "UAH", "₴": "UAH", "$": "USD", "€": "EUR", "£": "GBP" })[text] || text;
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
    this.renderContext = typeof ctx.renderContext === "function" ? ctx.renderContext : null;
    this.program = ctx.program || ctx.job.program || {};
    this.human.configure?.({ job: this.job, program: this.program, getUrl: async () => {
      const driver = this.driver;
      if (typeof driver?.url === "function") return driver.url();
      if (typeof driver?.url === "string") return driver.url;
      if (typeof driver?.page?.url === "function") return driver.page.url();
      if (typeof driver?.tab?.url === "string") return driver.tab.url;
      return "";
    } });
    this.challengeWaitMs = ctx.challengeWaitMs == null ? CHALLENGE_WAIT_MS : Math.max(0, Math.min(CHALLENGE_WAIT_MS, Number(ctx.challengeWaitMs) || 0));
    this.collectionJournal = [];
    this.collectionPagesUsed = 0;
    this.collectionTokensUsed = 0;
    this.collectionStartedAt = Date.now();
    this.uploads = []; this.uploaded = false; this.files = [];
    const nowIso = new Date().toISOString();
    let today = nowIso.slice(0, 10);
    try {
      const parts = new Intl.DateTimeFormat("en", { timeZone: ctx.job.params?.today_timezone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
      const part = (type) => parts.find((entry) => entry.type === type)?.value || "";
      if (part("year") && part("month") && part("day")) today = `${part("year")}-${part("month")}-${part("day")}`;
    } catch { /* Invalid task timezones are rejected by Program::validate. */ }
    this.vars = { ...(ctx.job.state || {}), params: ctx.job.params || {}, targets: [...(ctx.job.targets || [])], events: [...(ctx.job.events || [])], today, now: nowIso }; // events: posted to the task's webhook; state: «Запомнить до следующего запуска»; now: checked_at of a research task's save
    this.vars.account = { ...(ctx.job.account_variables || {}) };
    this.vars.task = { ...(ctx.job.task_variables || {}) };
    this.baseTaskVariables = { ...(ctx.job.task_variables || {}) };
    this.eventTaskVariables = { ...(ctx.job.event_task_variables || {}) };
    this.eventTaskVariableNames = Array.isArray(ctx.job.event_task_variable_names) ? ctx.job.event_task_variable_names : [];
    this.vars.company = { ...(ctx.job.profile_variables?.company || {}) };
    this.vars.owner = { ...(ctx.job.profile_variables?.owner || {}) };
    this.kept = {};
    this.seen = new Set(ctx.job.seen_keys || []);
    this.domains = ctx.job.domains || [];
    this.interruptionCounts = new Map();
    this.interruptionHandledForStep = false;
    this.interruptionPermitPassed = false;
    this.interruptionTargetGuard = null;
    this.interruptionDispatchEligibleForCatch = false;
    this.interruptionTargetDescriptor = null;
    this.interruptionTargetBaseline = null;
    this.suppressInterruptions = false;
    this.jobDomains = [...this.domains];   // the task's own sites, before a run adds any (a collection's business websites)
    // host → true when every address it resolves to is public (the node injects a DNS check; the extension has none)
    this.publicHost = typeof ctx.publicHost === "function" ? ctx.publicHost : null;
    // «Ключи доступа» (name → value): not a variable — {{secret.NAME}} is filled only in the «Запрос к API» step, and every
    // log row, error, step result and model request of the run goes through redact(), so a value never leaves in the clear
    this.secrets = { ...(ctx.job.secrets || {}) };
    const baseRedact = makeRedactor(redactionSecrets(ctx.job));
    this.emailSecrets = new Set();
    this.redact = (value) => {
      const safe = baseRedact(value);
      const scrub = (entry) => {
        if (typeof entry === "string") {
          let text = entry;
          for (const secret of this.emailSecrets) if (secret) text = text.split(secret).join("[email-value]");
          return text;
        }
        if (Array.isArray(entry)) return entry.map(scrub);
        if (entry && typeof entry === "object") return Object.fromEntries(Object.entries(entry).map(([key, item]) => [key, scrub(item)]));
        return entry;
      };
      return scrub(safe);
    };   // ADR 143 plus run-scoped verification values
    // The core sets this only for an owner-enabled webhook template run whose mapped mode is send/submit.
    // Such jobs receive the template already expanded, so there is no surrounding events for_each in which
    // to grant permission. Keep the same scoped grant when the expanded template enters its own loops.
    this.webhookTemplateSubmit = !this.dry && this.job?.type === "run" && this.job?.webhook_template_submit === true;
    this.allowSubmit = this.webhookTemplateSubmit;
    this.submitted = false;
    this.currentStep = null; this.failureStep = null; this.failureError = null;
    this.actions = 0;
    this.maxActions = ctx.job.limits?.actions || 3000;
    this.steps = 0; this.maxSteps = ctx.job.limits?.steps || MAX_STEPS; this.stopWhy = null;
    const runtimeSeconds = Number(ctx.job.limits?.runtime_seconds) || 0;
    this.runtimeDeadline = runtimeSeconds > 0 ? Date.now() + Math.min(300, runtimeSeconds) * 1000 : null;
    // the dry run looks at a few elements; a real run takes as many as the step asks for (up to 500) — a weekly
    // collection must not stop at 30. Model calls are capped separately (decides per run, on the core too).
    this.itemCap = ctx.itemLimit || null; this.readOnly = !!ctx.readOnly; this.blockTest = !!ctx.blockTest || this.readOnly; this.cardReads = []; this.would = []; this.enrichedCards = 0; this.pendingEnrich = new WeakMap(); this.detailPage = null; this.itemDetailRead = null; this.itemDetailReadVars = new Set();
    this.maxDecides = ctx.job.limits?.decides || 30;
    this.explore = !!ctx.explore;
    this.saved = []; this.sent = []; this.pendingVerifications = []; this.verificationBlocked = false; this.completedAdvanceWrites = []; this.skippedAdvanceWrites = []; this.currentItemKey = ""; this.publishedText = ""; this.publishedUrl = ""; this.publishConfirmed = false; this.notes = []; this.agents = []; this.found = 0; this.decided = 0; this.eventsDone = []; this.seenBefore = 0; this.overLimit = 0; this.skippedByLimit = 0; this.instagramReelReads = []; this.instagramSearchReadCount = 0; this.instagramSearchEmptyCount = 0;
    this.linkedinJobDescriptionReads = new WeakMap();
    this.watchdogPassed = false; this.watchdogEvidence = [];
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
    this.completedStepPaths = [];
    // ADR 112: the run's sources — only list-producing reads belong here. Scalar page reads and gates stay ordinary steps;
    // each source records what it read, judged and saved, how long it took and whether it failed.
    this.sources = []; this.src = null; this.srcBy = new Map(); this.keySrc = new Map(); this.keySources = new Map(); this.listSources = new Map(); this.pageHttpStatus = null; this.pageDirty = false; this.pageMoved = false;
    this.caughtTryErrors = []; this.completedTryBlocks = 0;
    this.freelancerSearchReloads = new Set();
    this.sourceKeys = new Map(); this.sourceOutcomeKeys = new Map(); this.readKeys = new Set(); this.newKeys = new Set(); this.decisionKeys = new Set(); this.skippedKeys = new Set(); this.seenMeta = ctx.job.seen_meta || {}; this.topStep = null;
    for (const [key, meta] of Object.entries(this.seenMeta)) if (meta?.pending_verification) this.seen.delete(key);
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
    const safeState = (value) => stripEmailValues(value, [...this.emailSecrets]);
    const { params, secret, ...vars } = safeState(this.vars);
    const src = this.sources.indexOf(this.src);
    return { where: e.where, op: e.op || "", path: e.path || [], state: safeState({
      vars, kept: this.kept, eventTaskVariables: this.eventTaskVariables, eventTaskVariableNames: this.eventTaskVariableNames, seen: [...this.seen].filter((k) => !this.seen0.has(k)).slice(-5000), seq: this.seq, permit_seq: this.permitSeq, submits: [...this.submits], allowSubmit: this.allowSubmit, submitted: this.submitted,
      interruptionCounts: [...this.interruptionCounts],
      decision: this.decision ?? null, permitKey: this.permitKey, actions: this.actions, steps: this.steps, found: this.found, decided: this.decided, seenBefore: this.seenBefore, overLimit: this.overLimit, skippedByLimit: this.skippedByLimit,
      pendingVerifications: this.pendingVerifications.slice(-100), verificationBlocked: this.verificationBlocked,
      completedAdvanceWrites: this.completedAdvanceWrites.slice(-200), skippedAdvanceWrites: this.skippedAdvanceWrites.slice(-200), currentItemKey: this.currentItemKey, publishedText: this.publishedText, publishedUrl: this.publishedUrl,
      eventsDone: this.eventsDone, stepMs: this.stepMs, completedStepPaths: this.completedStepPaths, sources: this.sources, caughtTryErrors: this.caughtTryErrors, completedTryBlocks: this.completedTryBlocks, uploads: this.uploads, uploaded: this.uploaded, capStop: this.capStop || null, watchdogPassed: this.watchdogPassed, watchdogEvidence: this.watchdogEvidence,
      proxyFailures: [...this.proxyFailures], proxyBlocks: [...this.proxyBlocks.values()], proxyCursor: this.proxyCursor, srcIds: [...this.srcBy].map(([id, s]) => [id, this.sources.indexOf(s)]), src, where: this.where, page_http_status: this.pageHttpStatus,
      freelancer_search_reloads: [...this.freelancerSearchReloads],
      trace: this.trace, readKeys: [...this.readKeys].slice(-5000), newKeys: [...this.newKeys].slice(-5000), decisionKeys: [...this.decisionKeys].slice(-5000), skippedKeys: [...this.skippedKeys].slice(-5000),
      sourceKeys: this.sources.map((_, i) => [...(this.sourceKeys.get(this.sources[i]) || [])].slice(-1000)),
      sourceOutcomeKeys: this.sources.map((_, i) => Object.fromEntries(Object.entries(this.sourceOutcomeKeys.get(this.sources[i]) || {}).map(([k, v]) => [k, [...v].slice(-1000)]))),
      used: { tgstat: [...(this.tgstatServiceUsed || [])], telemetr: !!this.telemetrServiceUsed, apify: [...(this.apifyActorsUsed || [])] } }) };
  }

  /** The other half of handoverState: the run goes on from its frames with its variables, counters and outcomes. */
  restore(r) {
    const st = r.state || {};
    this.vars = { ...(st.vars || {}), params: this.vars.params };
    if (st.eventTaskVariables && typeof st.eventTaskVariables === "object") this.eventTaskVariables = st.eventTaskVariables;
    if (Array.isArray(st.eventTaskVariableNames)) this.eventTaskVariableNames = st.eventTaskVariableNames;
    this.kept = st.kept || {}; for (const k of st.seen || []) this.seen.add(`${k}`);
    this.seq = Number(st.seq) || 0; this.permitSeq = Number(st.permit_seq) || 0; this.submits = new Map(Array.isArray(st.submits) ? st.submits : []);
    this.interruptionCounts = new Map(Array.isArray(st.interruptionCounts) ? st.interruptionCounts.filter((row) => Array.isArray(row) && typeof row[0] === "string" && Number.isInteger(row[1]) && row[1] >= 0) : []);
    this.allowSubmit = !!st.allowSubmit && !this.dry; this.submitted = !!st.submitted; this.decision = st.decision ?? null; this.permitKey = st.permitKey ?? null;
    this.pendingVerifications = Array.isArray(st.pendingVerifications) ? st.pendingVerifications.slice(-100) : this.pendingVerifications;
    this.completedAdvanceWrites = Array.isArray(st.completedAdvanceWrites) ? st.completedAdvanceWrites.slice(-200) : this.completedAdvanceWrites;
    this.skippedAdvanceWrites = Array.isArray(st.skippedAdvanceWrites) ? st.skippedAdvanceWrites.slice(-200) : this.skippedAdvanceWrites;
    this.currentItemKey = String(st.currentItemKey || ""); this.publishedText = typeof st.publishedText === "string" ? st.publishedText.slice(0, 2000) : "";
    this.publishedUrl = typeof st.publishedUrl === "string" ? st.publishedUrl.slice(0, 1000) : "";
    this.verificationBlocked = !!st.verificationBlocked || this.pendingVerifications.length > 0
      || (Array.isArray(st.submits) && st.submits.some(([, sub]) => ["intent", "unknown", "uncertain"].includes(sub?.state)));
    for (const k of ["actions", "steps", "found", "decided", "seenBefore", "overLimit", "skippedByLimit"]) this[k] = Number(st[k]) || 0;
    this.eventsDone = Array.isArray(st.eventsDone) ? st.eventsDone : []; this.stepMs = Array.isArray(st.stepMs) ? st.stepMs : [];
    this.completedStepPaths = Array.isArray(st.completedStepPaths) ? st.completedStepPaths.slice(-300) : [];
    this.watchdogPassed = !!st.watchdogPassed; this.watchdogEvidence = Array.isArray(st.watchdogEvidence) ? st.watchdogEvidence : [];
    this.proxyFailures = new Set(Array.isArray(st.proxyFailures) ? st.proxyFailures.map(Number).filter((id) => Number.isInteger(id) && id > 0) : []);
    this.proxyBlocks = new Map((Array.isArray(st.proxyBlocks) ? st.proxyBlocks : []).filter((b) => b && ["own", "platform"].includes(b.source) && ["http_403", "http_429", "captcha", "timeout", "proxy_error"].includes(b.reason)).map((b) => [`${b.source}:${b.reason}`, b]));
    this.proxyCursor = Number.isSafeInteger(Number(st.proxyCursor)) && Number(st.proxyCursor) >= 0 ? Number(st.proxyCursor) : 0;
    this.pageHttpStatus = Number.isInteger(Number(st.page_http_status)) && Number(st.page_http_status) >= 100 && Number(st.page_http_status) <= 599 ? Number(st.page_http_status) : null;
    this.freelancerSearchReloads = new Set(Array.isArray(st.freelancer_search_reloads) ? st.freelancer_search_reloads.filter((key) => typeof key === "string").slice(-20) : []);
    this.readKeys = new Set(Array.isArray(st.readKeys) ? st.readKeys : []); this.newKeys = new Set(Array.isArray(st.newKeys) ? st.newKeys : []);
    this.decisionKeys = new Set(Array.isArray(st.decisionKeys) ? st.decisionKeys : []);
    if (!Array.isArray(st.decisionKeys)) for (let i = 0; i < Math.min(this.decided, 5000); i++) this.decisionKeys.add(`legacy:${i}`);
    this.skippedKeys = new Set(Array.isArray(st.skippedKeys) ? st.skippedKeys : []);
    this.uploads = Array.isArray(st.uploads) ? st.uploads : []; this.uploaded = !!st.uploaded; this.capStop = st.capStop || null;
    this.sources = Array.isArray(st.sources) ? st.sources : [];
    this.caughtTryErrors = Array.isArray(st.caughtTryErrors) ? st.caughtTryErrors : [];
    this.completedTryBlocks = Number(st.completedTryBlocks) || 0;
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

  /** Reuse a stored key for an older spelling so existing item and verification records still match. */
  facebookGroupItemKey(groupKey) {
    if (!this.storedFacebookGroupKeys) {
      this.storedFacebookGroupKeys = new Map();
      for (const key of [...this.seen0, ...Object.keys(this.seenMeta)]) {
        const identity = facebookGroupKey(key);
        if (identity && !this.storedFacebookGroupKeys.has(identity)) this.storedFacebookGroupKeys.set(identity, key);
      }
    }
    return this.storedFacebookGroupKeys.get(groupKey) ?? groupKey;
  }

  /**
   * The runtime's watchdog (max_minutes, the core closed the run, «Остановить»): the run ends at its next step or pause
   * slice, whatever the program does — closing the tabs alone never ended a loop of bookkeeping steps or a long pause.
   */
  abort(why) { this.stopWhy ||= `${why || "запуск остановлен"}`; this.abortController?.abort(); }
  /** Aborted with the run (abort()): long requests that do not pass through checkStop — media downloads — end with it. */
  get abortSignal() {
    this.abortController ||= new AbortController();
    if (this.stopWhy && !this.abortController.signal.aborted) this.abortController.abort();
    return this.abortController.signal;
  }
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
    if (err) {
      row.error = this.redact(`${err?.message || err}`).slice(0, 300);
      if (err?.pageDiagnostics) row.page_diagnostics = err.pageDiagnostics;
      if (err?.navigationCode) row.navigation_error = `${err.navigationCode}`.slice(0, 40);
    } else if (step.op === "await_email" && step.into && step.into in this.vars) {
      const result = this.vars[step.into];
      row.out = { status: result?.status || "unknown", ...(result?.kind ? { kind: result.kind } : {}) };
    } else if (step.into && step.into in this.vars) row.out = this.redact(this.blockTest ? blockPreview(this.vars[step.into]) : preview(this.vars[step.into], 1));
    if (this.trace.length === 399) row.note = "дальше шаги не записываются (400 строк)";
    this.trace.push(row);
  }

  log(m, extra = {}) { const row = this.redact({ t: new Date().toISOString().slice(11, 19), m, ...extra }); this.logFn(row); (this.rows ||= []).push(row); }

  protectEmailValue(value) { if (typeof value === "string" && value.length >= 4 && this.emailSecrets.size < 100) this.emailSecrets.add(value); }

  /** The same error with the task's key values replaced by *** (its code and step kept: the report and «try» read them). */
  redactError(e) {
    const m = `${e?.message || e}`, clean = this.redact(m);
    if (clean === m) return e;
    const out = e instanceof Error ? e : new Error(m);
    try { out.message = clean; } catch (x) { const n = new Error(clean); n.code = e?.code; n.step = e?.step; return n; }
    return out;
  }

  async run(steps) {
    // checked for every list (a send run enters through procedures, not program.steps), walked once: the program does not change
    if (this.program.collection_algorithm && !(this.collectionReadOnly ??= collectionStepsReadOnly(this.program.steps)
      && collectionStepsReadOnly(Object.values(this.program.procedures || {}).flat()))) {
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
      if (this.verificationBlocked && isAdvanceWrite(step)) {
        const target = `${step.ability || step.key || step.var || step.into || step.op}`.slice(0, 120);
        const path = `${step?._template?.step_path || step?._p || this.runtimeStepPath()}`.slice(0, 180);
        if (!this.skippedAdvanceWrites.some((row) => row.path === path && row.target === target))
          this.skippedAdvanceWrites.push({ path, op: `${step.op}`.slice(0, 40), target, key: this.currentItemKey });
        this.log(`не записано состояние «${target}»: есть элемент с непроверенным исходом отправки`);
        continue;
      }
      const startedAt = Date.now(), at = i;
      const path = this.stack.filter((entry) => entry?.k === "list").map((entry) => Number(entry.i) + 1);
      this.currentStep = { index: path.length === 1 ? path[0] : path, op: `${step?.op || "step"}`.slice(0, 40) };
      if (top) { this.where = { step: i + 1, total: list.length, item: back && i === from ? this.where.item : null, items: back && i === from ? this.where.items : null }; this.progress(true); this.sourceAt(list, i); this.topStep = step; }
      try { await this.runOne(step, list, i, top, jumps, (to) => { i = to; }); }
      catch (e) {
        if (top && e?.code === "OWNER_HOLD") {
          await this.recordHeld(this.holdKey(e), e);
          throw new StopRun("ok", "Элемент ждёт проверки сайта владельцем.");
        }
        if (this.failureError !== e) { this.failureError = e; this.failureStep ||= this.currentStep || (e?.step?.op ? { op: `${e.step.op}`.slice(0, 40) } : null); }
        if (top) this.sourceFailed(e); throw e;
      }
      finally { if (top) { const ms = Date.now() - startedAt; this.stepMs[at] = (this.stepMs[at] || 0) + ms; if (this.src) this.src.ms += ms; } }
    }
    } finally { this.stack.pop(); }
    if (top) {
      this.allSourcesFailed();
      this.allTriedSourcesFailed();
    }
    if (this.stack.length === 0) {
      if (this.instagramSearchReadCount > 0 && this.instagramSearchReadCount === this.instagramSearchEmptyCount) {
        const warning = { kind: "instagram_reels_empty", text: "Поиск Reels вернул 0 по всем запросам — вероятно изменился интерфейс Instagram." };
        if ((this.warnings ||= []).length < 5) this.warnings.push(warning);
        this.log(`предупреждение: ${warning.text}`);
      }
    }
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
      // Once the marked template group is known to produce a list, start its source on its first step, including helper setup.
      if (!hasListSource(group, procedures)) { this.src = null; return; }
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
      ...(meta.navigation_error ? { navigation_error: `${meta.navigation_error}`.slice(0, 40) } : {}),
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

  /**
   * A list came back empty: a CAPTCHA drawn after the page loaded (TikTok's slider puzzle, 17.11.2026) is not «нет карточек» —
   * remembered as the page's hint so loginHint reports the CAPTCHA instead of an empty source.
   */
  async challengeSignal() {
    if (this.pageHint?.kind === "challenge" && this.pageHint.url) return;
    const state = typeof this.driver?.pageState === "function" ? await this.driver.pageState().catch(() => "unavailable") : "unavailable";
    if (state !== "challenge") return;
    const url = `${await this.driver.url?.().catch(() => "") || ""}`;
    this.pageHint = { kind: "challenge", reason: this.pageHint?.reason || "captcha", url, host: hostOf(url) };
  }

  loginMessage(h) {
    const page = `${h.url || ""}`.slice(0, 200), host = h.host || hostOf(page) || "сайт";
    if (h.kind === "challenge") return `${host} показывает CAPTCHA (проверку «я не робот») вместо страницы ${page}: карточки не видны, это не пустой результат. CAPTCHA ИИ не решает — `
      + (this.place === "client_browser" ? "откройте этот сайт в своём браузере (где установлено расширение AI Worker) и пройдите проверку сами"
        : "выполните этот шаг в браузере клиента (шаг → «Где выполнять» → «В браузере клиента»): там сайт видит обычного посетителя");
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
    // a CAPTCHA page read nothing: the source failed with the reason, it did not come back «пусто»
    if (h.kind === "challenge") throw new StepError(this.loginMessage(h), s);
    const w = { kind: h.kind, host: h.host, url: h.url.slice(0, 300), op: s.op, place: this.place || this.defPlace, text: this.loginMessage(h) };
    if ((this.warnings ||= []).length < 5) this.warnings.push(w);
    this.log(`предупреждение: ${w.text}`);
  }

  siteWriteWarning(text) {
    const warning = { kind: "site_write", host: "", place: this.place || this.defPlace || "server", text: `${text}`.slice(0, 400) };
    if ((this.warnings ||= []).length < 5) this.warnings.push(warning);
    this.log(`предупреждение: ${warning.text}`);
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
      const pendingVerification = !!db?.pending_verification;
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
      if (!pendingVerification && (this.seen0.has(k) || db)) {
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

  /** A collection loop whose every try block failed is a failed run, even when its catches notify and continue. */
  allTriedSourcesFailed() {
    if (this.dry || this.explore || this.trace || !this.caughtTryErrors.length || this.completedTryBlocks > 0 || this.saved.length > 0) return;
    const first = this.caughtTryErrors[0];
    const reason = `${first.message || "ошибка источника"}`.slice(0, 1000);
    const error = new StepError(`Все попытки источников завершились ошибкой: ${reason}`, first.step || { op: "try" });
    this.failureError = error;
    this.failureStep = first.step || { op: "try" };
    throw error;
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
      // A read-only template test may open page disclosures; click/click_text/Enter still pass through the dry-run form-submit guards.
      const templateTestNavigation = this.readOnly && !!this.job.params?.step_run_test_mode && ["click", "click_text", "press"].includes(step.op);
      if (this.blockTest && BLOCK_TEST_ACTIONS.has(step.op) && !templateTestSave && !templateTestNavigation) {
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

  /** The sole explicitly named read-only verify procedure may settle an uncertain item before its normal send path. */
  async verifyPendingItem(item, key) {
    const name = verificationProcedure(this.program?.procedures || {});
    const hold = (reason) => {
      this.verificationBlocked = true;
      if (this.pendingVerifications.length < 100) this.pendingVerifications.push({ key: `${key}`.slice(0, 190), reason: `${reason}`.slice(0, 160) });
      this.log(`исход отправки ${key} остаётся непроверенным; автоматической повторной отправки нет${reason ? `: ${reason}` : ""}`);
      return "pending";
    };
    if (!name) return hold("нет однозначной безопасной процедуры verify");
    this.vars.item = item;
    this.vars.verification = { status: "unknown" };
    this.allowSubmit = false; this.submitted = false; this.permitKey = null; this.permitActionId = null;
    const previouslySuppressed = this.suppressInterruptions;
    this.suppressInterruptions = true;
    try { await this.callProcedure(name); }
    catch (error) {
      if (error?.code === "HANDOVER" || error?.code === "FATAL") throw error;
      return hold(`процедура verify не завершилась: ${`${error?.message || error}`.split("\n")[0].slice(0, 100)}`);
    } finally { this.suppressInterruptions = previouslySuppressed; }
    let status = `${getPath(this.vars, "verification.status") || "unknown"}`.toLowerCase();
    // A read-only verify procedure may leave the browser on Freelancer's Proposals tab after an interrupted submit.
    // Apply the same visible-evidence detector used after a fresh bid so that pending items can be settled safely.
    const itemUrl = `${item?.url || item?.data?.url || ""}`;
    const itemHost = hostOf(itemUrl);
    const currentUrl = `${await this.driver?.url?.().catch(() => "") || ""}`;
    const currentHost = hostOf(currentUrl);
    const projectKey = (value) => { try { return new URL(value).pathname.match(/\/projects?\/([^/]+)/iu)?.[1] || ""; } catch { return ""; } };
    const sameFreelancerProject = /(^|\.)freelancer\.com$/iu.test(itemHost) && /(^|\.)freelancer\.com$/iu.test(currentHost)
      && !!projectKey(itemUrl) && projectKey(itemUrl) === projectKey(currentUrl);
    if (sameFreelancerProject) {
      const pageText = `${await this.driver?.pageText?.().catch(() => "") || ""}`;
      const pageHtml = await this.freelancerPageHtml();
      const proof = await this.freelancerBidStatus(pageText, pageHtml);
      status = proof?.success ? "sent" : proof?.closed ? "not_sent" : "unknown";
      setPath(this.vars, "verification.status", status);
    }
    if (status === "sent") {
      await this.record(key, true, "", { verification: true });
      this.credit(key, "sent");
      this.log(`проверка подтвердила публикацию ${key}`);
      return "sent";
    }
    if (status === "not_sent") {
      await this.record(key, false, "Проверка подтвердила, что публикация не найдена.", { verification: true });
      this.log(`проверка подтвердила отсутствие публикации ${key}; элемент можно обработать по сценарию`);
      return "not_sent";
    }
    return hold("проверка не подтвердила ни публикацию, ни её отсутствие");
  }

  /** State/cursor writes left after an uncertain send are exposed in the run report. */
  unreachedAdvances() {
    const rows = [], completed = new Set(this.completedStepPaths || []), unresolved = new Set([
      ...(this.sent || []).filter((entry) => entry?.outcome === "uncertain").map((entry) => `${entry.key || ""}`),
      ...(this.pendingVerifications || []).map((entry) => `${entry.key || ""}`),
    ]);
    const completedWrites = this.completedAdvanceWrites || [];
    const append = (row) => {
      const sig = `${row.path}|${row.target}`;
      if (rows.length < 20 && !rows.some((entry) => `${entry.path}|${entry.target}` === sig || entry.target === row.target)) rows.push({ path: row.path, op: row.op, target: row.target });
    };
    for (const row of this.skippedAdvanceWrites || []) append(row);
    const walk = (steps, prefix) => (steps || []).forEach((step, i) => {
      if (!step || typeof step !== "object") return;
      const path = `${step?._template?.step_path || step?._p || `${prefix}[${i + 1}]`}`;
      const target = `${step.ability || step.key || step.var || step.into || ""}`;
      const cursorWrite = isAdvanceWrite(step);
      if (cursorWrite) {
        const row = { path: path.slice(0, 180), op: `${step.op}`.slice(0, 40), target: target.slice(0, 120) };
        if (unresolved.size) {
          const missed = [...unresolved].some((key) => !completedWrites.some((write) => write.path === path && (!write.key || write.key === key)));
          if (missed) append(row);
        } else if (!completed.has(path)) append(row);
      }
      for (const block of ["steps", "then", "else", "catch"]) if (Array.isArray(step[block])) walk(step[block], `${path}.${block}`);
    });
    walk(this.program?.steps || [], "steps");
    for (const [name, steps] of Object.entries(this.program?.procedures || {})) walk(steps, `procedures.${name}`);
    return rows;
  }

  /** The core's last word before a submit: a pause of the employee or the task in the middle of a run stops it here. */
  async permitted(step) {
    if (!step.submit) return true;
    if (!this.api.permit) { this.interruptionPermitPassed = true; return true; }
    const key = `${getPath(this.vars, "item.key") || ""}`;
    const actionId = `a:${++this.permitSeq}`;
    const r = await this.api.permit(key, actionId, step.op).catch((e) => ({ ok: false, reason: `${e?.message || e}` }));
    if (!r?.ok) {
      if (r?.skipped === true) {
        this.skippedByLimit++;
        this.permitKey = typeof r.key === "string" && r.key !== "" ? r.key : key;
        const reason = `${r.reason || "условие задания не выполнено"}`.replace(/^Пропущено штатно:\s*/iu, "").slice(0, 300);
        const skipCode = `${r.skip_code || "rule_skip"}`.replace(/[^a-z0-9_]/gi, "_").slice(0, 80) || "rule_skip";
        this.submits.set(this.permitKey, { state: "skipped", error: `Пропущено штатно: ${reason}`,
          detail: { skip_code: skipCode, reason } });
      }
      this.allowSubmit = false;
      const reason = `${r?.reason || (r?.skipped === true ? "условие задания не выполнено" : "нет разрешения")}`.replace(/^Пропущено штатно:\s*/iu, "");
      this.log(r?.skipped === true ? `Пропущено штатно: ${reason}` : `отправка остановлена: ${reason}`);
      return false;
    }
    this.interruptionPermitPassed = true;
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
    let key = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
    const sub = this.submits.get(key) || {}; this.submits.set(key, sub);
    sub.seq ??= ++this.seq; sub.state = "intent";
    await this.journal?.intent?.({ seq: sub.seq, key, op: step.op });
    let out;
    try { out = await act(); }
    catch (e) {
      if (e?.deliveryOutcome === "not_sent") {
        sub.state = "not_sent";
        sub.error = `${e?.message || e}`.split("\n")[0].slice(0, 300);
        if (e?.deliveryDetail && typeof e.deliveryDetail === "object") sub.detail = e.deliveryDetail;
        // a known refusal stays «not sent» after a restart too; any other break leaves the intent «started» (→ unknown)
        await this.journal?.done?.({ seq: sub.seq, key, outcome: "not_sent" })?.catch?.(() => {});
      } else {
        sub.state = "unknown";
        this.verificationBlocked = true;
        sub.error = e?.deliveryOutcome === "uncertain" ? `${e?.message || e}`.split("\n")[0].slice(0, 300)
          : `обрыв во время отправки: ${`${e?.message || e}`.split("\n")[0].slice(0, 200)}`;
        if (e?.deliveryDetail && typeof e.deliveryDetail === "object") sub.detail = e.deliveryDetail;
      }
      throw e;
    }
    // The core owns the stable site_write permit identity. Replace the provisional runtime key before
    // recording completion so the outbox settles the exact reservation Laravel created.
    const corePermitKey = step.op === "site_write" ? `${out?.response?.permit_key ?? out?.permit_key ?? ""}` : "";
    if (corePermitKey && corePermitKey !== key) {
      this.submits.delete(key);
      this.submits.set(corePermitKey, sub);
      if (this.permitKey === key) this.permitKey = corePermitKey;
      key = corePermitKey;
    }
    // An answer that says the action did not go through (not_sent) or does not say (uncertain): the journal keeps that
    // outcome, so a restart before record() reports it as such and never as «sent» (revmux 04-program-steps, 12.11.2026).
    if (["not_sent", "uncertain", "skipped"].includes(out?.__deliveryOutcome)) {
      sub.state = out.__deliveryOutcome;
      if (sub.state === "uncertain") this.verificationBlocked = true;
      sub.error = `${out.__deliveryError || ""}`.split("\n")[0].slice(0, 300);
      if (sub.state === "skipped") sub.detail = { skip_code: `${out.__deliveryDetail?.skip_code || "rule_skip"}`.slice(0, 80),
        reason: `${out.__deliveryDetail?.reason || out.__deliveryError || "условие задания не выполнено"}`.slice(0, 300) };
      else if (out.__deliveryDetail && typeof out.__deliveryDetail === "object") sub.detail = out.__deliveryDetail;
      await this.journal?.done?.({ seq: sub.seq, key, outcome: sub.state });
      return out.response;
    }
    sub.state = "done"; this.submitted = true; this.lastSubmitAt = Date.now();
    await this.journal?.done?.({ seq: sub.seq, key, ...(this.publishedText ? { published_text: this.publishedText } : {}), ...(this.publishedUrl ? { published_url: this.publishedUrl } : {}) });
    return out;
  }

  /** The outcome of one element, once: sent / not sent, or unknown when its submitting step broke off. */
  async record(key, ok, error = "", metadata = null) {
    key = `${key ?? ""}`;
    const sub = this.submits.get(key); this.submits.delete(key);
    const outcome = sub && (sub.state === "unknown" || sub.state === "intent" || sub.state === "uncertain") ? "uncertain"
      : sub?.state === "skipped" ? "skipped" : sub?.state === "not_sent" ? "not_sent" : ok ? "sent" : "not_sent";
    if (outcome === "uncertain") this.verificationBlocked = true;
    const rawReason = outcome === "sent" ? "" : outcome === "uncertain" ? sub.error || error || "исход отправки неизвестен; проверьте вручную"
      : sub?.state === "skipped" ? sub.error || error || "условие задания не выполнено"
        : sub?.state === "not_sent" ? sub.error || error || this.missingSubmitReason() : error || this.missingSubmitReason();
    let detail = metadata && typeof metadata === "object" ? metadata : (sub?.detail && typeof sub.detail === "object" ? sub.detail : null);
    if (! ["sent", "skipped"].includes(outcome) && !detail && this.publicationFailureDetail) detail = this.publicationFailureDetail;
    if (! ["sent", "skipped"].includes(outcome) && !detail) {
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
    // an unconfirmed send carries the text too: the profile audit compares with what really went out (16.11.2026)
    if (["sent", "pending_verification", "unknown"].includes(outcome) && this.publishedText) detail = { ...(detail || {}), published_text: this.publishedText };
    if (["sent", "pending_verification", "unknown"].includes(outcome) && this.publishedUrl) detail = { ...(detail || {}), published_url: this.publishedUrl };
    if (outcome === "sent" && this.publishConfirmed) detail = { ...(detail || {}), publish_confirmed: true };
    const bidPricing = this.vars.item?.bid_pricing;
    if (bidPricing && typeof bidPricing === "object") detail = { ...(detail || {}), bid_pricing: bidPricing };
    const bidOutcome = `${getPath(this.vars, "item._fh_bid_outcome") || detail?.bid_outcome || ""}`;
    const bidReason = `${getPath(this.vars, "item._fh_bid_reason") || detail?.bid_reason || detail?.reason || ""}`.slice(0, 300);
    if (bidOutcome) detail = { ...(detail || {}), bid_outcome: bidOutcome, bid_reason: bidReason };
    const entry = { key, ok: outcome === "sent", error: outcome === "skipped" ? rawReason : sub?.detail?.reason || reason, seq: sub?.seq ?? ++this.seq, outcome };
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

  /** The page is on another site than the item, and the program itself opened that site (not a redirect of the item's page). */
  programOpensAnotherSite(itemUrl, finalUrl) {
    const site = (value) => { try { return new URL(`${value || ""}`).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
    const item = site(itemUrl), current = site(finalUrl);
    if (!item || !current || item === current) return false;
    const requested = site(this.lastRequestedUrl);
    return !!requested && requested !== item && (current === requested || current.endsWith(`.${requested}`) || requested.endsWith(`.${current}`));
  }

  targetPathChanged(targetUrl, finalUrl) {
    const path = (value) => {
      try { return new URL(`${value || ""}`).pathname.replace(/\/+$/u, "") || "/"; }
      catch { return ""; }
    };
    const target = path(targetUrl), current = path(finalUrl);
    if (!target || !current || target === current) return false;
    // «The project page opened another page» is about one site. A task that posts an item of site A on site B (a recipe to
    // Pinterest, T170) opens B on purpose: its missing element is a failure to report, not a closed project.
    return !this.programOpensAnotherSite(targetUrl, finalUrl);
  }

  async closedBidFailure(error) {
    const sending = this.decision?.action === "send" || (this.allowSubmit && getPath(this.vars, "d.action") === "send");
    const errorText = `${error?.message || error || ""}`;
    const pageState = error?.page || error?.page_state || error?.pageState || null;
    const pageHttpError = /^(?:page_)?http_error$/i.test(`${pageState || ""}`) || error?.page_http_error === true
      || /PAGE_HTTP_ERROR/i.test(`${error?.code || ""} ${errorText}`) || (this.pageHttpStatus >= 400 && this.pageHttpStatus <= 499);
    if (this.dry || this.submitted || !sending) return null;
    const key = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
    const submit = this.submits.get(key);
    const url = await this.driver?.url?.().catch(() => "") || `${getPath(this.vars, "item.url") || ""}`;
    const text = await this.driver?.pageText?.().catch(() => "") || "";
    const result = classifyBidTarget({ url, status: this.pageHttpStatus, pageState, pageHttpError,
      errorCode: error?.code, text: `${text}`.slice(0, 16000) });
    const restricted = result?.kind === "verification_required";
    const formMissing = this.bidFormMissing(error);
    const redirectedAway = this.targetPathChanged(getPath(this.vars, "item.url"), url);
    if (!pageHttpError && !formMissing && !restricted) return null;
    // Once the submit has started, the result is never relabelled a safe skip on page text alone: a restriction phrase
    // in the project description proves nothing about this click (revmux 04-program-steps, 12.11.2026). Only a refusal
    // the click itself reported — a known «not sent», or the restriction in the error this click raised — may become
    // «skipped»; anything else stays unknown (DRIVER.md «Результат ставки»).
    if (submit && submit.state !== "permitted") {
      const byClick = classifyBidTarget({ url, text: errorText.slice(0, 4000) });
      if (byClick?.kind === "verification_required") return byClick.reason;
      const refusedByClick = submit.state === "not_sent" || error?.deliveryOutcome === "not_sent";
      if (!(restricted && refusedByClick)) return null;
    }
    if (formMissing && redirectedAway)
      return "Пропущено: проект недоступен — вместо страницы проекта открылась другая страница, форма ставки отсутствует.";
    return result?.reason || null;
  }

  async recordSkippedBid(key, reason) {
    key = `${key ?? ""}`;
    this.submits.delete(key);
    const bidOutcome = `${getPath(this.vars, "item._fh_bid_outcome") || ""}`;
    const bidReason = `${getPath(this.vars, "item._fh_bid_reason") || reason || ""}`.slice(0, 300);
    const detail = bidOutcome ? { bid_outcome: bidOutcome, bid_reason: bidReason } : null;
    const entry = { key, ok: false, error: `${reason}`.slice(0, 300), seq: ++this.seq, outcome: "skipped", ...(detail ? { detail } : {}) };
    this.sent.push(entry);
    if (this.journal?.sent) await this.journal.sent(entry).catch((e) => this.log(`журнал отправок: ${e?.message || e}`));
    this.log(reason, { key });
  }

  /** A held item is reported in the final run report; it is not a failed delivery and has no submit-journal entry. */
  async recordHeld(key, hold) {
    key = `${key ?? ""}` || this.holdKey(hold);
    const detail = { reason_code: `${hold.reason_code || "cloudflare_challenge"}`.slice(0, 80),
      ...(hold.site ? { site: `${hold.site}`.slice(0, 200) } : {}), ...(hold.url ? { page_url: `${hold.url}`.slice(0, 1000) } : {}),
      ...(hold.reason ? { reason: `${hold.reason}`.slice(0, 300) } : {}) };
    const entry = { key, ok: false, error: detail.reason || `${hold.message || "Ожидается проверка сайта владельцем"}`.slice(0, 300), seq: ++this.seq, outcome: "held", detail };
    this.sent.push(entry);
    this.log(`элемент ждёт проверки владельца: ${detail.site || detail.url || "сайт"}`, { key, reason_code: detail.reason_code });
    return entry;
  }

  holdKey(hold = {}) {
    const url = `${hold.url || getPath(this.vars, "item.url") || ""}`;
    const site = `${hold.site || ""}`;
    const title = `${getPath(this.vars, "item.title") || getPath(this.vars, "tpl.title") || ""}`.toLowerCase();
    const identity = `${hostOf(url) || hostOf(site) || "site"}:${title || url.replace(/^https?:\/\//i, "")}`
      .normalize("NFKD").replace(/[^a-z0-9._/-]+/gi, "-").replace(/-+/g, "-").slice(0, 170);
    return `hold:${identity}`.slice(0, 190);
  }

  async deliveryFailureDetail(reason) {
    const safe = (value, limit) => {
      let text = `${value ?? ""}`;
      for (const typed of [...(this.diagnosticValues || [])].sort((a, b) => b.length - a.length)) text = text.split(typed).join('[redacted]');
      return failureText(text, this.redact).slice(0, limit);
    };
    const read = async (method, fallback) => { try { return typeof this.driver?.[method] === "function" ? await this.driver[method]() : fallback; } catch { return fallback; } };
    let raw = null;
    const failedStep = this.failureStep || this.currentStep || {};
    const targetSelector = typeof failedStep.selector === "string" ? failedStep.selector : "";
    try {
      if (typeof this.driver?.diagnosticSnapshot === "function") raw = await this.driver.diagnosticSnapshot(targetSelector ? { selector: targetSelector } : {});
      else if (typeof this.driver?.inPage === "function") raw = await this.driver.inPage("snapshotInPage", { diagnostic: true, ...(targetSelector ? { selector: targetSelector } : {}) });
      else if (typeof this.driver?.page?.evaluate === "function") raw = await this.driver.page.evaluate(snapshotInPage, { diagnostic: true, ...(targetSelector ? { selector: targetSelector } : {}) });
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
      ...(raw?.target_excerpt ? { target: safe(raw.target_excerpt, 500) } : {}),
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
  async isFreelancerProjectPage() {
    try {
      const url = new URL(`${await this.driver?.url?.() || ""}`);
      return /(^|\.)freelancer\.com$/iu.test(url.hostname) && /\/projects?\//iu.test(url.pathname);
    } catch { return false; }
  }

  async isFreelancehuntProjectPage() {
    try {
      const url = new URL(`${await this.driver?.url?.() || ""}`);
      return /(^|\.)freelancehunt\.com$/iu.test(url.hostname) && /\/project\//iu.test(url.pathname);
    } catch { return false; }
  }

  async freelancerPageHtml() {
    if (typeof this.driver?.pageHtml === "function") return await this.driver.pageHtml().catch(() => "");
    if (typeof this.driver?.capturePageHtml === "function") {
      const captured = await this.driver.capturePageHtml({ maxBytes: 500 * 1024 }).catch(() => null);
      return typeof captured === "string" ? captured : `${captured?.html || ""}`;
    }
    return "";
  }

  async freelancerBidIdentity() {
    return {
      username: `${this.job?.params?.freelancer_username || ""}`.trim(),
      userId: `${this.job?.params?.freelancer_user_id || ""}`.trim(),
    };
  }

  async freelancerPublicBidData(projectId, pageUrl) {
    if (!projectId || typeof this.driver?.request !== "function") return { bids: null, project: null, apiUsers: null, apiReadComplete: false };
    const key = `${pageUrl}|${projectId}`;
    if (this.freelancerApiRead?.key === key && Date.now() - this.freelancerApiRead.at < 30000)
      return this.freelancerApiRead.promise;
    const allow = (candidate) => {
      try { const target = new URL(candidate); return target.protocol === "https:" && ["freelancer.com", "www.freelancer.com"].includes(target.hostname.toLowerCase()); }
      catch { return false; }
    };
    const json = async (url) => {
      try {
        const response = await this.driver.request(url, { timeout: 5000, as: "text", allow });
        if (!response?.ok || typeof response.body !== "string") return null;
        return JSON.parse(response.body);
      } catch { return null; }
    };
    const root = "https://www.freelancer.com/api/projects/0.1/projects/";
    const username = `${this.job?.params?.freelancer_username || ""}`.trim();
    const limit = 100;
    const promise = Promise.all([
      (async () => {
        const rows = []; const users = []; const seenPages = new Set(); let complete = false;
        for (let page = 0; page < 50; page++) {
          const response = await json(`${root}${encodeURIComponent(projectId)}/bids/?limit=${limit}&offset=${page * limit}`);
          const pageRows = response?.result?.bids;
          if (!Array.isArray(pageRows)) break;
          const signature = pageRows.map((row) => `${row?.id ?? row?.bid_id ?? JSON.stringify(row)}`).join("|");
          if (seenPages.has(signature)) break;
          seenPages.add(signature);
          rows.push(...pageRows);
          if (response?.result?.users && typeof response.result.users === "object") users.push(response.result.users);
          if (pageRows.length < limit) { complete = true; break; }
        }
        return { bids: rows.length ? { result: { bids: rows } } : null, bidUsers: users, apiReadComplete: complete };
      })(),
      json(`${root}${encodeURIComponent(projectId)}/?compact=true`),
      username ? json(`https://www.freelancer.com/api/users/0.1/users/?usernames[]=${encodeURIComponent(username)}`) : Promise.resolve(null),
    ]).then(([bidRead, project, userResponse]) => ({
      bids: bidRead.bids,
      project,
      apiUsers: [...bidRead.bidUsers, userResponse?.result?.users].filter((users) => users && typeof users === "object"),
      apiReadComplete: bidRead.apiReadComplete,
    }));
    this.freelancerApiRead = { key, at: Date.now(), promise };
    return promise;
  }

  async freelancerBidStatus(pageText, pageHtml = "") {
    if (!await this.isFreelancerProjectPage()) return null;
    const html = pageHtml || await this.freelancerPageHtml();
    const url = `${await this.driver.url().catch(() => "") || ""}`;
    const projectId = freelancerProjectId({ html, url });
    const identity = await this.freelancerBidIdentity();
    const { bids, project, apiUsers, apiReadComplete } = await this.freelancerPublicBidData(projectId, url);
    const confirmation = classifyFreelancerBidConfirmation({ html, text: pageText, ...identity, url, apiBids: bids, apiUsers, apiReadComplete, projectStatus: project });
    if (confirmation) return confirmation;

    for (const modal of ['[role="dialog"]', '[aria-modal="true"]', 'dialog', '.modal.show']) {
      const count = await this.driver.count(modal).catch(() => 0);
      if (!count || !await this.driver.isVisible(modal).catch(() => false)) continue;
      let fields = [];
      try { if (typeof this.driver.fieldErrors === "function") fields = await this.driver.fieldErrors(modal); } catch {}
      if (fields.length) {
        const detail = fields.slice(0, 5).map((field) => [field.field || "Форма", field.message || ""].filter(Boolean).join(": ")).join("; ");
        if (detail) return { error: detail };
      }
      const errorSelector = `${modal} [role="alert"], ${modal} [aria-live="assertive"], ${modal} .invalid-feedback, ${modal} [class*="error"]`;
      const errorCount = await this.driver.count(errorSelector).catch(() => 0);
      if (errorCount && await this.driver.isVisible(errorSelector).catch(() => false)) {
        const detail = `${await this.driver.read(errorSelector, { attr: "text", timeout: 1000 }).catch(() => "") || ""}`.replace(/\s+/g, " ").trim();
        if (detail) return { error: detail.slice(0, 400) };
      }
    }
    return { success: false };
  }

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
    const needsErrorText = confirm?.error_text || confirm?.minimum_retry;
    const pageText = confirm?.success_text_changed || (needsErrorText && !confirm?.scope) || await this.isFreelancerProjectPage()
      ? `${await this.driver.pageText().catch(() => "") || ""}` : "";
    if (confirm?.scope && needsErrorText) {
      const scope = template(confirm.scope, this.vars);
      const errorText = `${await this.driver.read(scope, { attr: "text", timeout: 1000 }).catch(() => "") || ""}`;
      return { pageText, errorText };
    }
    return pageText;
  }

  /** Keep the task's project budget unless the bid form explicitly shows a higher minimum. */
  /** A Freelancer.com bid below what others ask on the project is not sent, whatever the scenario put into the form (owner 17.11.2026). */
  async guardFreelancerBidPrice(step) {
    if (!step?.submit || !await this.isFreelancerProjectPage()) return;
    const selector = "#bidAmountInput";
    if (!(await this.driver.count(selector).catch(() => 0))) return;
    const price = amountNumber(await this.driver.read(selector, { attr: "value", timeout: 3000 }).catch(() => ""));
    const text = await this.driver.read("main", { attr: "text", timeout: 5000 }).catch(() => "") || await this.driver.pageText().catch(() => "");
    const reference = freelancerBidReference({ text, card: getPath(this.vars, "item.card") || "" });
    const refusal = freelancerBidRefusal(price, reference);
    if (refusal) {
      const failed = new StepError(refusal, step);
      failed.deliveryOutcome = "not_sent";
      failed.deliveryDetail = { reason: refusal.slice(0, 300) };
      throw failed;
    }
    if (this.vars.item && typeof this.vars.item === "object") this.vars.item.bid_pricing = { price, currency: reference.currency || "",
      median: reference.source === "project_average" ? reference.value : null, sample_size: 0, days: null, source: reference.source, minimum: null };
    this.log(`цена ставки Freelancer: ${price}, ориентир ${reference.value} (${reference.source === "project_average" ? "средняя ставка проекта" : "середина бюджета"})`);
  }

  async prepareMinimumBid(confirm) {
    const retry = confirm?.minimum_retry;
    if (!retry || !await this.isFreelancerProjectPage()) return;
    const selector = template(retry.selector, this.vars);
    if (!selector) return;
    let budget = amountNumber(getPath(this.vars, retry.price_var));
    const current = amountNumber(await this.driver.read(selector, { attr: "value", timeout: 1000 }).catch(() => ""));
    if (!Number.isFinite(budget)) budget = current;
    if (!Number.isFinite(budget)) return;
    let rawMinimum = retry.minimum_selector
      ? await this.driver.read(template(retry.minimum_selector, this.vars), { attr: "text", timeout: 1000 }).catch(() => "")
      : await this.driver.read(selector, { attr: "min", timeout: 1000 }).catch(() => "");
    rawMinimum = `${rawMinimum || ""}`;
    const displayed = rawMinimum.match(MINIMUM_BUDGET_PATTERN);
    let minimum = displayed ? amountNumber(displayed[1]) : amountNumber(rawMinimum);
    const currency = displayed ? currencyCode(displayed[2]) : currencyCode(retry.currency);
    const expectedCurrency = currencyCode(retry.currency);
    const useMinimum = Number.isFinite(minimum) && minimum > budget && expectedCurrency && currency === expectedCurrency;
    minimum = useMinimum ? minimum : budget;
    if (current === minimum) return;
    await this.setValueForVerifiedTarget(selector, `${minimum}`);
    const readBack = amountNumber(await this.driver.read(selector, { attr: "value", timeout: 5000 }).catch(() => ""));
    if (!Number.isFinite(readBack) || readBack !== minimum) {
      const failed = new StepError("Не удалось установить и проверить минимальную ставку формы Freelancer.", this.currentStep);
      failed.deliveryOutcome = "not_sent";
      throw failed;
    }
    setPath(this.vars, retry.price_var, String(minimum));
    setPath(this.vars, retry.expected_price_var, String(minimum));
    if (useMinimum) this.log(`бюджет проекта ниже минимума формы; ставка установлена на ${minimum} ${expectedCurrency}`);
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
    const beforePageText = before && typeof before === "object" ? `${before.pageText || ""}` : `${before || ""}`;
    const beforeErrorText = before && typeof before === "object" ? `${before.errorText || ""}` : (confirm.scope ? "" : `${before || ""}`);
    const fail = (why, outcome = "not_sent", kind = "default", bidOutcome = "") => {
      const prefix = kind === "error" ? errorMessage : (kind === "timeout" ? timeoutMessage : message);
      const e = new StepError(`${prefix}: ${why}`, step);
      e.code = "ENVIRONMENT";
      e.deliveryOutcome = outcome;
      const specificBidOutcome = bidOutcome || (kind === "timeout" ? confirm.timeout_bid_outcome : kind === "error" ? confirm.error_bid_outcome : "");
      if (specificBidOutcome) e.deliveryDetail = { reason: `${why}`.slice(0, 300), bid_outcome: `${specificBidOutcome}` };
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
    let errorSince = 0, errorSaid = "", projectReloaded = false;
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
      // A site may render a successful confirmation next to the project's original description. Decide success
      // from the whole page first so a matching phrase in that description cannot turn a sent bid into a failure.
      // a confirm without «gone» (success text only, e.g. Pinterest «Опубликовать») never counts an empty selector: that threw
      // «Unexpected token "" while parsing css selector ""» after every pin of task 170 was published (02.11.2026)
      const matches = gone ? await this.driver.count(gone) : 0;
      const isGone = !gone || matches === 0 || !await this.driver.isVisible(gone);
      const appearCount = appear ? await this.driver.count(appear) : 0;
      const needsBodyErrorText = errorText || confirm.minimum_retry;
      const pageText = successText || (needsBodyErrorText && !confirm.scope) || await this.isFreelancerProjectPage()
        ? `${await this.driver.pageText().catch(() => "") || ""}` : "";
      const freelancerProject = await this.isFreelancerProjectPage();
      const successPresent = successText?.test(pageText) || false;
      const successChanged = successPresent && (!confirm.success_text_changed || !successText.test(beforePageText));
      if (!freelancerProject && successChanged && (!confirm.require_gone_for_success || isGone)) return;
      if (!freelancerProject && successPresent && !confirm.require_gone_for_success && !confirm.success_text_changed) return;
      const freelancerStatus = await this.freelancerBidStatus(pageText);
      if (freelancerStatus?.success) return;
      if (freelancerStatus?.closed) {
        const reason = freelancerStatus.reason || "проект закрыт или заморожен; ставка не отправлена";
        const skipped = new StepError(`Не отправлено: ${reason}`, step);
        skipped.code = "BID_TARGET_SKIPPED";
        skipped.skipReason = reason;
        skipped.deliveryOutcome = "not_sent";
        skipped.deliveryDetail = { code: "project_closed", reason };
        throw skipped;
      }
      if (freelancerStatus?.error) fail(await errorDetails(freelancerStatus.error), "not_sent", "error");
      for (const rule of Array.isArray(confirm.bid_outcomes) ? confirm.bid_outcomes : []) {
        try {
          const match = pageText.match(new RegExp(template(rule.pattern || "", this.vars), "i"));
          if (match) fail(`${rule.reason || "Freelancehunt отказал в отправке ставки."}: ${match[0].slice(0, 180)}`, "not_sent", "error", `${rule.outcome || ""}`);
        } catch (error) { if (error?.deliveryOutcome) throw error; }
      }
      const lengthRefusal = freelancerProject ? newErrorFragment(FREELANCER_PROPOSAL_LENGTH_PATTERN, beforePageText, pageText) : "";
      if (lengthRefusal) fail(await errorDetails(lengthRefusal), "not_sent", "error");
      const didAppear = (!freelancerProject && !appear && !successText) || Boolean(appear && (confirm.appear_changed
        ? appearCount > Number(this.confirmAppearBefore || 0)
        : appearCount > 0 && await this.driver.isVisible(appear))) || (!freelancerProject && successChanged);
      if (isGone && didAppear) return;
      const bodyText = needsBodyErrorText
        ? (confirm.scope
          ? `${await this.driver.read(template(confirm.scope, this.vars), { attr: "text", timeout: 1000 }).catch(() => "") || ""}`
          : pageText || `${await this.driver.pageText().catch(() => "") || ""}`)
        : "";
      if (confirm.minimum_retry && bodyText) {
        const beforeMinimum = beforeErrorText.match(MINIMUM_BUDGET_PATTERN)?.[0] || "";
        const currentMinimum = bodyText.match(MINIMUM_BUDGET_PATTERN)?.[0] || "";
        if (currentMinimum && currentMinimum !== beforeMinimum) fail(await errorDetails(currentMinimum), "not_sent", "error");
      }
      const said = errorText ? newErrorFragment(errorText, beforeErrorText, bodyText) : "";
      if (said) fail(await errorDetails(said), "not_sent", "error");
      if (freelancerProject && confirm.reload_project && !projectReloaded && typeof this.driver.reload === "function") {
        projectReloaded = true;
        await this.driver.reload({ timeout: Math.min(15000, seconds * 1000) }).catch(() => {});
        if (typeof this.driver.waitForLoad === "function") await this.driver.waitForLoad({ timeout: 5000 }).catch(() => {});
        continue;
      }
      // the generic interpreter names no site (a Facebook post was reported as «Freelancehunt не подтвердил…»); an alert still
      // visible at the timeout is the site's own words, so the report quotes it instead of the bare timeout
      if (Date.now() >= until) {
        const uncertain = freelancerProject || confirm.timeout_outcome === "uncertain";
        fail(errorSaid ? await errorDetails(errorSaid) : `${isGone ? "форма закрылась, но подтверждение не появилось" : "окно не закрылось"} за ${seconds} с${uncertain ? "; проверьте вручную" : ""}`,
          uncertain ? "uncertain" : "not_sent", errorSaid ? "error" : "timeout");
      }
      await this.testAlive(); this.checkStop();
      await this.human.wait(Math.min(500, until - Date.now()));
    }
  }

  /** Retry once only when the site explicitly refused the bid because it is below its displayed minimum. */
  async retryMinimumAfterRefusal(step, submitSelector, error) {
    const retry = step?.confirm?.minimum_retry;
    if (!retry || error?.deliveryOutcome !== "not_sent") return false;
    const refusal = `${error?.message || error}`;
    const match = refusal.match(MINIMUM_BUDGET_PATTERN);
    const freelancehunt = Boolean(retry.budget_var) && await this.isFreelancehuntProjectPage();
    if (!match && !(freelancehunt && BELOW_MINIMUM_REFUSAL_PATTERN.test(refusal))) return false;
    const normalizeCurrency = (value) => {
      const text = `${value || ""}`.trim().toUpperCase();
      return ({ "ГРН": "UAH", "₴": "UAH", "$": "USD", "€": "EUR", "£": "GBP" })[text] || text;
    };
    const parseAmount = (raw) => {
      let value = `${raw || ""}`.replace(/[\s\u00a0\u202f]/gu, "");
      const comma = value.lastIndexOf(","), dot = value.lastIndexOf(".");
      if (comma >= 0 && dot >= 0) {
        const decimal = comma > dot ? "," : ".";
        value = value.replace(/[.,]/g, (mark) => mark === decimal ? "." : "");
      } else if (comma >= 0) {
        value = /,\d{1,2}$/.test(value) ? value.replace(",", ".") : value.replace(/,/g, "");
      }
      return Number(value);
    };
    const minimum = match ? parseAmount(match[1]) : Number.NaN;
    const currency = match ? normalizeCurrency(match[2]) : normalizeCurrency(retry.currency);
    const expectedCurrency = normalizeCurrency(template(retry.currency, this.vars));
    const currentPrice = amountNumber(getPath(this.vars, retry.price_var));
    let targetPrice = Number.isFinite(minimum) && minimum > 0 && expectedCurrency && currency === expectedCurrency ? minimum : Number.NaN;
    let source = "site_minimum";
    if (!Number.isFinite(targetPrice) && freelancehunt) { targetPrice = amountNumber(getPath(this.vars, retry.budget_var)); source = "site_budget"; }
    if (!Number.isFinite(targetPrice) || !expectedCurrency || !Number.isFinite(currentPrice) || targetPrice <= currentPrice) return false;

    const d = this.driver;
    const priceSelector = await this.selector({ selector: retry.selector }, true);
    if (!priceSelector) return false;
    let retryClickStarted = false;
    try {
      await this.human.between();
      this.pageDirty = true;
      await this.setValueForVerifiedTarget(priceSelector, `${targetPrice}`);
      const readBack = parseAmount(await d.read(priceSelector, { attr: "value", timeout: 5000 }));
      if (!Number.isFinite(readBack) || readBack !== targetPrice) {
        const failed = new StepError("Не удалось проверить цену после изменения на минимальную сумму сайта.", step);
        failed.deliveryOutcome = "not_sent";
        throw failed;
      }
      setPath(this.vars, retry.price_var, String(targetPrice));
      setPath(this.vars, retry.expected_price_var, String(targetPrice));
      if (freelancehunt && this.vars.item?.bid_pricing) {
        const pricing = { ...this.vars.item.bid_pricing, price: targetPrice, source, old_price: currentPrice, new_price: targetPrice,
          ...(Number.isFinite(minimum) ? { minimum } : {}), retry_reason: "site_rejected_price_as_below_minimum" };
        this.vars.item.bid_pricing = pricing;
        this.vars.item.data = { ...(this.vars.item.data && typeof this.vars.item.data === "object" ? this.vars.item.data : {}), bid_pricing: pricing };
        setPath(this.vars, retry.pricing_var || "fh_bid_pricing", pricing);
      }
      this.log(freelancehunt ? `Freelancehunt отклонил цену ${currentPrice} ${expectedCurrency} как ниже минимума; одна повторная ставка ${targetPrice} ${expectedCurrency} (${source})`
        : `сайт отклонил ставку ниже минимума ${targetPrice} ${currency}; пробую один раз с минимумом`);
      await this.human.between();
      const before = await this.textBeforeSubmit(step.confirm);
      retryClickStarted = true;
      await this.clickWithoutRetry(submitSelector);
      await this.confirmSubmit(step.confirm, step, before);
      return true;
    } catch (retryError) {
      // Before the second click, the site's first refusal proves nothing was sent; once the click starts, preserve its outcome.
      if (!retryClickStarted && !retryError?.deliveryOutcome) retryError.deliveryOutcome = "not_sent";
      throw retryError;
    }
  }

  /** Retry one explicit Freelancer proposal-length refusal after asking the model to rewrite the existing draft. */
  async retryFreelancerLengthAfterRefusal(step, submitSelector, error) {
    if (error?.deliveryOutcome !== "not_sent" || !await this.isFreelancerProjectPage() || typeof this.driver?.aiFillFormSnapshot !== "function" || typeof this.api?.ai !== "function") return false;
    const refusal = `${error?.message || error}`;
    const match = refusal.match(/(?:proposal|bid).{0,140}?(?:not\s+be\s+greater\s+than|greater\s+than|exceed(?:s)?|maximum|max(?:imum)?\s+of)\s*(\d{2,5})\s*characters?/iu);
    if (!match) return false;
    const maxChars = Math.min(1500, Number(match[1]));
    if (!Number.isInteger(maxChars) || maxChars < 1) return false;

    await this.captureInterruptionTargetForStep(step, submitSelector, true);

    const snapshot = await this.driver.aiFillFormSnapshot().catch(() => null);
    const refs = snapshot?._refs?.controls || {};
    const controls = (Array.isArray(snapshot?.controls) ? snapshot.controls : []).filter((control) =>
      ["textarea", "textbox"].includes(`${control?.type || ""}`.toLowerCase())
      && /proposal|bid|cover\s*letter/iu.test(`${control?.label || ""}`));
    if (controls.length !== 1) return false;
    const control = controls[0], selector = refs[control.ref];
    if (!selector || typeof selector !== "string") return false;
    const current = `${await this.driver.read(selector, { attr: "value", timeout: 3000 }).catch(() => "") || ""}`;
    const normalized = (value) => `${value || ""}`.replace(/\s+/gu, " ").trim();
    if (!current.trim() || current.length <= maxChars) return false;
    const statePaths = ["d.reply", "decision.reply", "reply"];
    const matchingPaths = statePaths.filter((path) => normalized(getPath(this.vars, path)) === normalized(current));
    if (!matchingPaths.length) return false;

    this.log(`Freelancer отклонил текст по лимиту ${maxChars} символов; пробую один раз переписать отклик`);
    const rewritten = await this.api.ai(this.redact({
      instruction: `Перепиши текст предложения для проекта Freelancer так, чтобы он был не длиннее ${maxChars} символов с пробелами. Сохрани язык, смысл и конкретное предложение по проекту; убери повторы и лишнее. Верни только готовый текст.`,
      data: { text: this.redact(current), max_chars: maxChars }, step_path: this.currentStep?.aiPath,
    })).catch(() => null);
    const proposed = `${rewritten?.text || ""}`.trim();
    const shorter = proposed && !rewritten?.error && proposed.length <= maxChars ? proposed : fitChars(proposed && !rewritten?.error ? proposed : current, maxChars);
    if (!shorter || shorter.length > maxChars || shorter.length >= current.length) return false;

    this.pageDirty = true;
    let readBack = "";
    try {
      await this.setValueForVerifiedTarget(selector, shorter);
      readBack = `${await this.driver.read(selector, { attr: "value", timeout: 5000 }).catch(() => "") || ""}`;
    } catch (writeError) {
      if (!writeError?.deliveryOutcome) writeError.deliveryOutcome = "not_sent";
      throw writeError;
    }
    if (readBack !== shorter) {
      const failed = new StepError("Не удалось проверить сокращённый текст предложения Freelancer.", step);
      failed.deliveryOutcome = "not_sent";
      throw failed;
    }
    for (const path of matchingPaths) setPath(this.vars, path, shorter);
    if (this.decision && typeof this.decision === "object" && normalized(this.decision.reply) === normalized(current)) this.decision.reply = shorter;

    let retryClickStarted = false;
    try {
      await this.human.between();
      const before = await this.textBeforeSubmit(step.confirm);
      retryClickStarted = true;
      await this.clickWithoutRetry(submitSelector);
      await this.confirmSubmit(step.confirm, step, before);
      return true;
    } catch (retryError) {
      if (!retryClickStarted && !retryError?.deliveryOutcome) retryError.deliveryOutcome = "not_sent";
      throw retryError;
    }
  }

  submitBlocked(step) {
    if (!step.submit) return false;
    if (this.dry || (!this.allowSubmit && step.op !== "site_write")) {
      const reason = this.dry ? "пробный прогон" : this.job?.type === "run" && this.job?.kind === "web" && this.job?.webhook_template_submit !== true
        ? "владелец не разрешил отправку webhook-шаблона (режим fill_only)" : "нет разрешения";
      this.log(`отправка остановлена: ${reason} (${step.op}${step.selector ? " " + this.selectorName(step.selector) : ""})`);
      return true;
    }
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
    if (c.text) { const t = await this.driver.pageText().catch(() => ""), pattern = template(c.text, this.vars); try { return new RegExp(pattern, "iu").test(t); } catch (e) { return t.toLowerCase().includes(pattern.toLowerCase()); } }
    if (c.url) return (await this.driver.url()).toLowerCase().includes(template(c.url, this.vars).toLowerCase());
    return condition("contains" in c ? { ...c, contains: template(c.contains, this.vars) } : c, this.vars);
  }

  /** Waits for the step's element to be visible: its selector, or null for a missing optional element. */
  async visible(step, timeout = 12000) {
    const accept = async (selector) => {
      if (selector !== null) await this.verifyTargetAfterInterruption(selector);
      return selector;
    };
    try { return await accept(await this.visibleOnce(step, timeout)); }
    catch (firstError) {
      const freelancerSearchKey = await this.freelancerSearchRetryKey(step);
      const isFreelancerSearchWait = !!freelancerSearchKey;
      const miss = /не найден|timeout|timed out|waiting for selector|locator/i.test(`${firstError?.message || firstError}`);
      const unsafeRetry = this.pageDirty || (step.op === "wait" && this.pageMoved && this.stack.some((frame) => frame?.k === "try") && !isFreelancerSearchWait);
      if (step.optional || !miss
        || ["BAD_BINDING", "AMBIGUOUS_BINDING", "ENVIRONMENT", "RUNTIME_STOPPING"].includes(firstError?.code)
        || unsafeRetry || typeof this.driver?.reload !== "function") throw firstError;
      if (isFreelancerSearchWait && this.freelancerSearchReloads.has(freelancerSearchKey))
        throw await this.freelancerSearchFailure(step, firstError);
      if (isFreelancerSearchWait) this.freelancerSearchReloads.add(freelancerSearchKey);
      try { await this.driver.reload({ timeout: Math.min(30000, Math.max(10000, Number(timeout) || 12000)) }); }
      catch (reloadError) {
        if (isFreelancerSearchWait) throw await this.freelancerSearchFailure(step, reloadError);
        throw reloadError;
      }
      this.pageDirty = false; this.pageMoved = false;
      try { return await accept(await this.visibleOnce(step, timeout)); }
      catch (secondError) {
        if (isFreelancerSearchWait) throw await this.freelancerSearchFailure(step, secondError);
        const pageState = await this.driver.pageState?.().catch(() => "unavailable") || "unavailable";
        const textLength = await this.driver.textLength?.().catch(() => null);
        const pageDiagnostics = { page_state: pageState, dom_empty: pageState === "empty" || textLength === 0,
          challenge_page: pageState === "challenge", login_page: pageState === "login", page_http_status: this.pageHttpStatus };
        if (pageState === "login") this.pageHint = { kind: "login", url: await this.driver.url().catch(() => "") };
        const error = new StepError(`${secondError?.message || firstError?.message || "элемент не найден"}`, step);
        error.pageDiagnostics = pageDiagnostics;
        throw error;
      }
    }
  }

  async freelancerSearchRetryKey(step) {
    if (step?.op !== "wait" || !/app-search-results-projects/iu.test(typeof step.selector === "string" ? step.selector : JSON.stringify(step.selector || ""))) return "";
    try {
      const url = new URL(`${await this.driver?.url?.() || ""}`);
      if (!/(^|\.)freelancer\.com$/iu.test(url.hostname) || !/^\/search\/projects\/?$/iu.test(url.pathname)) return "";
      return `${url.origin}${url.pathname}`;
    } catch { return ""; }
  }

  async freelancerSearchFailure(step, cause) {
    const pageState = await this.driver.pageState?.().catch(() => "unavailable") || "unavailable";
    const textLength = await this.driver.textLength?.().catch(() => null);
    const empty = pageState === "empty" || textLength === 0;
    const challenge = pageState === "challenge";
    const pageDiagnostics = { page_state: pageState, dom_empty: empty, challenge_page: challenge,
      login_page: pageState === "login", page_http_status: this.pageHttpStatus, reload_attempts: 1 };
    if (pageState === "login") this.pageHint = { kind: "login", url: await this.driver.url().catch(() => "") };
    const description = challenge ? "Freelancer project search remained a challenge page after one reload"
      : empty ? "Freelancer project search remained an empty shell after one reload" : `${cause?.message || "Freelancer project results were not found after one reload"}`;
    const error = new StepError(`${description}: ${cause?.message || "results element not found"}`, step);
    error.pageDiagnostics = pageDiagnostics;
    return error;
  }

  async visibleOnce(step, timeout = 12000) {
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

  async clickWithoutRetry(selector, options) {
    try {
      const guard = this.interruptionTargetGuard;
      if (guard) {
        if (typeof this.driver?.clickVerifiedTarget !== "function") throw new FatalError("исполнитель не умеет атомарно проверить исходную цель перед click");
        let result;
        try { result = await this.driver.clickVerifiedTarget(guard.target, guard, this.program?.interruptions || []); }
        catch (cause) {
          if (cause?.deliveryOutcome === "not_sent" || CLICK_INTERCEPTED.test(String(cause?.message || cause))) {
            if (this.interruptionHandledForStep || cause?.code === "PAGE_RECOVERED") {
              const error = new FatalError("проверенный click остановлен после закрытия overlay или смены документа; следующий шаг не запускается");
              if (cause?.deliveryOutcome) error.deliveryOutcome = cause.deliveryOutcome;
              else if (cause?.code === "PAGE_RECOVERED") error.deliveryOutcome = "not_sent";
              error.cause = cause;
              throw error;
            }
            throw cause;
          }
          const error = new FatalError("атомарная проверка и click завершились ошибкой; действие автоматически не повторяется");
          if (cause?.deliveryOutcome) error.deliveryOutcome = cause.deliveryOutcome;
          error.cause = cause;
          throw error;
        }
        // card 64 (T60 Freelancehunt): «stale» / «overlay_present» mean the executor checked and did NOT click. Take a fresh
        // baseline of the same target once (same consent labels, form submission and stable identity), close declared
        // overlays again and retry; a second refusal or a different element still stops the action.
        if ((result?.status === "stale" || result?.status === "overlay_present") && !this.verifiedClickRetried && this.interruptionTargetDescriptor) {
          this.verifiedClickRetried = true;
          const before = this.interruptionTargetBaseline;
          this.log(`цель изменилась перед click (${result.status}); новый снимок цели и одна повторная попытка`);
          await this.human?.wait?.(1200);
          this.interruptionTargetBaseline = null; this.interruptionTargetGuard = null;
          await this.captureInterruptionTargetForStep({ op: "click" }, selector, true);
          const fresh = this.interruptionTargetBaseline;
          if (!before || !fresh || JSON.stringify(fresh.consent_labels) !== JSON.stringify(before.consent_labels) || !!fresh.submits_form !== !!before.submits_form
            || (before.stable_fingerprint && fresh.stable_fingerprint && before.stable_fingerprint !== fresh.stable_fingerprint)) {
            const error = new FatalError("после нового снимка на месте цели другой элемент; действие не выполнено");
            error.deliveryOutcome = "not_sent";
            throw error;
          }
          if (Array.isArray(this.program?.interruptions) && this.program.interruptions.length) await this.dispatchInterruptionsForStep({ op: "click" }, { selector });
          return await this.clickWithoutRetry(selector, options);
        }
        if (result?.status !== "clicked" && result?.status !== "navigation_started") {
          const error = new FatalError(`проверенная цель изменилась перед click; действие не выполнено${/^[a-z_]{1,40}$/.test(`${result?.status || ""}`) ? ` (${result.status}${/^[a-z_]{1,40}$/.test(`${result.reason || ""}`) ? `: ${result.reason}` : ""})` : ""}`);
          if (result?.status) error.deliveryOutcome = "not_sent";
          throw error;
        }
        if (result.status === "navigation_started") this.pageMoved = true;
        return result;
      }
      return await this.driver.click(selector, options);
    }
    catch (error) {
      if (CLICK_INTERCEPTED.test(String(error?.message || error))
        && error && typeof error === "object") error.deliveryOutcome = "not_sent";
      throw error;
    }
  }

  async setValueForVerifiedTarget(selector, value) {
    const guard = this.interruptionTargetGuard;
    if (!guard) {
      const failed = new FatalError("изменение submit-формы остановлено: нет отпечатка исходной цели");
      failed.deliveryOutcome = "not_sent";
      throw failed;
    }
    if (typeof this.driver?.setValueVerifiedTarget !== "function") {
      const failed = new FatalError("изменение submit-формы остановлено: исполнитель не умеет атомарно проверить исходную цель");
      failed.deliveryOutcome = "not_sent";
      throw failed;
    }
    let result;
    try {
      result = await this.driver.setValueVerifiedTarget(guard.target, guard, { selector, value: `${value}` }, this.program?.interruptions || []);
    } catch (cause) {
      const failed = new FatalError("повтор отправки остановлен: исходную цель и destination не удалось атомарно проверить");
      failed.deliveryOutcome = "not_sent";
      failed.cause = cause;
      throw failed;
    }
    if (result?.status !== "updated" || result.page_fingerprint !== guard.page_fingerprint || result.url !== guard.url) {
      const failed = new FatalError("повтор отправки остановлен: исходная цель, документ или destination изменились");
      failed.deliveryOutcome = "not_sent";
      throw failed;
    }
    // The page redrew the same verified form after the new value: the click checks that state, not the one before the change.
    if (result.fingerprint) this.interruptionTargetGuard = { ...guard, fingerprint: result.fingerprint, stable_fingerprint: result.stable_fingerprint, fields_fingerprint: result.fields_fingerprint };
    return result;
  }

  async interruptionTargetForStep(step, resolvedSelector = undefined) {
    if (!step || !["click", "click_text", "type", "set_value", "clear", "select", "check", "hover"].includes(step.op) || !step.selector) return null;
    const selector = resolvedSelector === undefined ? await this.selector(step, true) : resolvedSelector;
    if (!selector) return null;
    const target = { selector };
    target.allowSubmit = !!(step.submit && this.interruptionPermitPassed);
    if (step.op === "click_text") {
      const wanted = template(step.text, this.vars);
      const rx = /^\/.+\/$/.test(wanted) ? new RegExp(wanted.slice(1, -1), "iu") : null;
      if (rx) { target.pattern = rx.source; target.flags = rx.flags; }
      else target.text = wanted;
    }
    return target;
  }

  async dispatchInterruptions(afterError = "", targetProvider = null, targetRequired = false, targetBaseline = null) {
    if (this.readOnly || this.dry || this.blockTest || this.explore || this.suppressInterruptions || this.program?.collection_algorithm) return { handled: false };
    const result = await dispatchInterruptions({ handlers: this.program?.interruptions, counts: this.interruptionCounts, driver: this.driver,
      domains: this.domains, afterError, targetProvider, targetRequired, targetBaseline,
      log: (event) => this.log("interrupt handler " + event.id + ": " + event.outcome, { interruption: event }) });
    if (result?.target_guard) this.interruptionTargetGuard = result.target_guard;
    return result;
  }

  async verifyTargetAfterInterruption(selector) {
    if (!this.interruptionHandledForStep) return;
    const guard = this.interruptionTargetGuard;
    if (guard) {
      let current;
      try { current = await this.driver.interruptionTarget(guard.target); }
      catch { throw new FatalError("после закрытия overlay цель не удалось повторно проверить"); }
      const currentUrl = await this.driver.url().catch(() => "");
      if (current?.status !== "unique" || current.fingerprint !== guard.fingerprint
        || current.page_fingerprint !== guard.page_fingerprint || current.url !== guard.url || currentUrl !== guard.url)
        throw new FatalError("после закрытия overlay изменилась исходная цель, документ, URL или destination");
    }
    const count = await this.driver.count(selector).catch(() => 0);
    const visible = count === 1 && await this.driver.isVisible(selector).catch(() => false);
    const enabled = typeof this.driver.isEnabled !== "function" || await this.driver.isEnabled(selector).catch(() => false);
    let allowedPage = false;
    try { allowedPage = interruptionHostAllowed(await this.driver.url(), this.domains); } catch {}
    if (!visible || !enabled || !allowedPage)
      throw new FatalError("после закрытия overlay целевой элемент изменился, неоднозначен или находится вне разрешённого сайта");
  }

  async captureInterruptionTargetForStep(step, selector = undefined, forceTargetGuard = false) {
    const needsTarget = ["click", "click_text"].includes(step?.op);
    const target = this.interruptionTargetDescriptor || await this.interruptionTargetForStep(step, selector);
    if (needsTarget && !target) throw new FatalError("click target отсутствует после проверки разрешений");
    this.interruptionTargetDescriptor = target;
    const retryNeedsTargetGuard = !!step?.confirm?.minimum_retry || forceTargetGuard;
    if (target && ((Array.isArray(this.program?.interruptions) && this.program.interruptions.length) || retryNeedsTargetGuard)
      && !this.interruptionTargetBaseline) {
      if (typeof this.driver?.interruptionTarget !== "function") {
        throw new FatalError("исполнитель не умеет фиксировать исходную цель перед проверкой overlay");
      }
      let baseline;
      try { baseline = await this.driver.interruptionTarget(target); }
      catch (cause) { throw new FatalError("не удалось зафиксировать исходный target до проверки overlay"); }
      if (baseline?.status !== "unique" || typeof baseline.fingerprint !== "string" || !baseline.fingerprint
        || !baseline.page_fingerprint || !baseline.url || !Array.isArray(baseline.consent_labels)
        || !baseline.consent_labels.length || baseline.consent_labels.some((label) => typeof label !== "string" || !label.trim())
        || typeof baseline.consent_required !== "boolean" || baseline.consent_evidence_complete !== true
        || (baseline.submits_form && !target.allowSubmit))
        throw new FatalError("исходная цель до проверки overlay отсутствует, неоднозначна, отправляет форму или недоступна");
      this.interruptionTargetBaseline = baseline;
      this.interruptionTargetGuard = { target, fingerprint: baseline.fingerprint, page_fingerprint: baseline.page_fingerprint,
        ...(baseline.stable_fingerprint ? { stable_fingerprint: baseline.stable_fingerprint } : {}),
        ...(baseline.fields_fingerprint ? { fields_fingerprint: baseline.fields_fingerprint } : {}), url: baseline.url, submits_form: !!baseline.submits_form };
    }
    return target;
  }

  async verifyInterruptionTargetBaseline() {
    const target = this.interruptionTargetDescriptor, baseline = this.interruptionTargetBaseline;
    if (!target || !baseline) return true;
    let current;
    try { current = await this.driver.interruptionTarget(target); }
    catch { throw new FatalError("перед проверкой overlay исходная цель не перепроверена"); }
    const url = await this.driver.url().catch(() => "");
    if (current?.status !== "unique" || current.fingerprint !== baseline.fingerprint
      || current.page_fingerprint !== baseline.page_fingerprint || current.url !== baseline.url || url !== baseline.url
      || !!current.submits_form !== !!baseline.submits_form)
      throw new FatalError("после проверки согласия изменилась исходная цель, документ или destination");
    return true;
  }

  async dispatchInterruptionsForStep(step, { catchEligible = false, selector = undefined } = {}) {
    const needsTarget = ["click", "click_text"].includes(step?.op);
    if (catchEligible) this.interruptionDispatchEligibleForCatch = true;
    const target = await this.captureInterruptionTargetForStep(step, selector);
    await this.verifyInterruptionTargetBaseline();
    let result;
    try { result = await this.dispatchInterruptions("", () => target, needsTarget, this.interruptionTargetBaseline); }
    catch (error) {
      if (error?.code === "FATAL" && !error.deliveryOutcome) error.deliveryOutcome = "not_sent";
      throw error;
    }
    this.interruptionHandledForStep = !!result?.handled;
    if (result?.target_guard) this.interruptionTargetGuard = result.target_guard;
    return result;
  }

  // a step that writes into a dotted name («data.items») writes into that nested place, where getPath reads it — one rule
  // for every step's «into», so a for_each after filter/dedupe sees the cleaned list, not the original one
  async step(s) {
    const target = diagnosticTarget(s);
    this.currentStep = { ...(this.currentStep?.index != null ? { index: this.currentStep.index } : {}), op: `${s?.op || ""}`, path: `${s?._template?.step_path || s?._p || this.runtimeStepPath()}`, aiPath: `${s?._ai_path || s?._template?.step_path || s?._p || this.runtimeStepPath()}`,
      ...(s?._template ? { template: { ...s._template } } : {}), ...target };
    const completedStepPath = this.currentStep.path;
    this.interruptionHandledForStep = false;
    this.interruptionPermitPassed = false;
    this.interruptionTargetGuard = null;
    this.interruptionDispatchEligibleForCatch = false;
    this.interruptionTargetDescriptor = null;
    this.interruptionTargetBaseline = null;
    this.verifiedClickRetried = false;
    if (["type", "set_value", "select"].includes(s.op)) {
      const typed = template(s.value ?? s.text ?? "", this.vars);
      if (typed) (this.diagnosticValues ||= new Set()).add(`${typed}`);
    }
    const w = this.window;
    if (w && WINDOW_OPS.has(s.op)) await w.enter(this.driver.tab);
    else if (w && WINDOW_FREE_SLOW.has(s.op)) await w.leave();
    if (w?.unsafe) { this.abort("браузерная операция отменена"); this.checkStop(); }
    if (["goto", "open_tab", "back", "reload"].includes(s.op)) { this.pageHint = null; this.pageHttpStatus = null; }
    try {
      // Click dismissal runs inside click handlers after permission and consent checks. Waits and explicit close steps have no send gate.
      const autoDismissOps = new Set(["wait", "wait_until"]);
      const explicitDismiss = s?.op === "dismiss" || s?.op === "dismiss_overlays";
      if (explicitDismiss && s?.submit) throw new FatalError("dismiss handlers cannot be marked as submit actions");
      if (autoDismissOps.has(s?.op) && s?.submit) throw new FatalError("wait steps that may dispatch interruptions cannot be marked as submit actions");
      // A keyboard press has no selector-bound target; closing an overlay first could redirect Enter to a different form.
      if (explicitDismiss || autoDismissOps.has(s?.op)) {
        this.interruptionDispatchEligibleForCatch = autoDismissOps.has(s?.op);
        this.interruptionHandledForStep = (await this.dispatchInterruptions("", null, false)).handled;
      }
      await this.stepOp(s);
      if (isAdvanceWrite(s) && this.completedAdvanceWrites.length < 200)
        this.completedAdvanceWrites.push({ path: `${completedStepPath || ""}`, key: `${this.currentItemKey || ""}` });
      const path = `${completedStepPath || ""}`.replace(/(?:^|\/)(?:item|repeat):\d+(?=\/|$)/g, "").replace(/^\/+|\/+$/g, "");
      if (path && !this.completedStepPaths.includes(path) && this.completedStepPaths.length < 300) this.completedStepPaths.push(path);
    }
    catch (e) {
      if (e?.code === "FATAL") throw e;
      if (this.interruptionDispatchEligibleForCatch && (!s?.submit || this.interruptionPermitPassed)
        && (/timeout|timed out|не найден|не дождался/iu.test(String(e?.message || e)) || CLICK_INTERCEPTED.test(String(e?.message || e)))) {
        let recovered;
        try {
          const needsTarget = ["click", "click_text", "type", "set_value", "clear", "select", "check", "hover"].includes(s?.op);
          recovered = await this.dispatchInterruptions(/timeout|не найден|не дождался/iu.test(String(e?.message || e)) ? "timeout" : "intercepted",
            needsTarget ? () => this.interruptionTargetDescriptor || this.interruptionTargetForStep(s) : null, needsTarget,
            this.interruptionTargetBaseline);
        } catch (interruptError) {
          if (e?.deliveryOutcome && !interruptError?.deliveryOutcome) interruptError.deliveryOutcome = e.deliveryOutcome;
          throw interruptError;
        }
        if (recovered.handled) {
          const fatal = new FatalError("overlay закрыт после ошибки; исходный шаг не повторён автоматически");
          if (e?.deliveryOutcome) fatal.deliveryOutcome = e.deliveryOutcome;
          fatal.originalError = String(e?.message || e).slice(0, 300);
          throw fatal;
        }
      }
      const failedStatus = Number(e?.sourceMeta?.status);
      if (Number.isInteger(failedStatus) && failedStatus >= 100 && failedStatus <= 599) this.pageHttpStatus = failedStatus;
      // a step that found nothing on a page that sent the run to a sign-in form: the login is missing, not the selector
      if (e?.code === "STEP_FAILED" && this.pageHint?.kind === "login" && !this.dry && !this.explore) {
        const authError = new AuthRequiredError(this.loginMessage(this.pageHint));
        if (e.pageDiagnostics) authError.pageDiagnostics = e.pageDiagnostics;
        throw authError;
      }
      throw e;
    } finally { nestDotted(this.vars); }
    if (w && WINDOW_OPS.has(s.op)) await w.handOver(this.driver.tab);
  }

  /** A page a collection algorithm opens: the task's sites, or (google_maps_business with dynamic websites) a business's own. */
  async collectionNavigate(url) {
    const meta = this.program.collection_algorithm || {};
    const host = hostOf(url);
    // checked against the job's own sites, not this.domains: a website added for this run is checked again on every visit
    if (!hostAllowed(url, this.jobDomains)) {
      if (meta.slug !== "google_maps_business" || !meta.dynamic_websites || !isPublicCollectionUrl(url)) throw new FatalError(`алгоритм коллекции отклонил адрес вне разрешённых сайтов: ${url}`);
      // a scraped business website is a third party's address: its name alone proves nothing (10-0-0-5.nip.io, a domain
      // pointed at 10.x) — on the server it must resolve to public addresses only, and the tab stays guarded against
      // private hosts while it loads (redirects, sub-requests); revmux 04-program-steps, 12.11.2026
      if (this.publicHost) {
        const isPublic = await Promise.resolve(this.publicHost(host)).catch(() => false);
        if (!isPublic) throw new FatalError(`алгоритм коллекции отклонил адрес, ведущий в закрытую сеть: ${url}`);
        await this.driver.guardPublicOnly?.(true, this.publicHost);
      } else if ((this.place || this.defPlace) === "server") {
        throw new FatalError("алгоритм коллекции не может проверить адрес сайта компании: на узле нет проверки DNS");
      }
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
  }

  async aiFillForm(s) {
    const into = s.into || "form";
    const result = (value) => {
      const credentialRef = this.vars.ai_fill_form_vault?.credential_ref;
      if (typeof credentialRef === "string" && /^vault:[a-f0-9]{64}@https:\/\/[A-Za-z0-9.-]+(?::443)?$/i.test(credentialRef)) value.credential_ref = credentialRef;
      setPath(this.vars, into, value); this.log(`ai_fill_form: ${value.status}${value.reason ? ` — ${value.reason}` : ""}`); return value;
    };
    const safeUrl = (raw) => { try { const u = new URL(raw); const path = u.pathname.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted]")
      .replace(/(?<!\d)(?:\+?\d[\s().-]*){8,15}(?!\d)/gu, "[redacted]").replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]"); return `${u.origin}${path}`.slice(0, 500); } catch { return ""; } };
    if (!this.driver?.aiFillFormSnapshot || !this.api?.aiFillForm) {
      let url = ""; try { url = safeUrl(await this.driver?.url?.()); } catch {}
      return result({ status: "blocked", filled: [], owner_actions: [], missing: [], reason: "Исполнитель не поддерживает заполнение формы.", url });
    }
    const goal = template(s.goal || "Найти страницу регистрации и заполнить известные поля", this.vars).slice(0, 500);
    const values = {};
    for (const [rawKey, rawValue] of Object.entries(s.values && typeof s.values === "object" && !Array.isArray(s.values) ? s.values : {})) {
      const key = `${rawKey}`;
      if (!/^[a-z][a-z0-9_]{0,31}$/i.test(key) || /pass(?:word|wd)/i.test(key) || typeof rawValue !== "string") continue;
      const value = template(rawValue, this.vars).trim();
      if (value !== "") values[key] = value;
    }
    const vaultAvailable = s.password === "vault" && typeof this.extensions?.vault_generate_password === "function";
    const valueKeys = Object.keys(values);
    if (vaultAvailable) valueKeys.push("password");
    const maxSteps = Math.max(1, Math.min(12, Number(s.max_steps) || 8));
    const allowNavigation = s.allow_navigation === true;
    const maxNavigationClicks = allowNavigation ? Math.max(0, Math.min(8, Number.isFinite(Number(s.max_navigation_clicks)) && s.max_navigation_clicks !== undefined ? Number(s.max_navigation_clicks) : 3)) : 0;
    const fillDone = new Set();
    const touchedSelectors = new Set();
    let verifiedFilled = false;
    const ownerActions = new Set();
    let navigationClicks = 0, lastSnapshot = null;
    const missingFrom = (rows) => (Array.isArray(rows) ? rows : []).slice(0, 20).map((row) => ({
      label: `${row?.label || "Обязательное поле"}`.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120),
      type: `${row?.type || "text"}`.slice(0, 40),
      options: (Array.isArray(row?.options) ? row.options : []).slice(0, 20).map((v) => `${v}`.slice(0, 120)),
    }));
    const pendingRequired = (snap) => missingFrom((snap?.controls || []).filter((c) => c.required && !c.filled && !["consent", "terms"].includes(c.kind)).map((c) => ({ label: c.label, type: c.type, options: (c.options || []).map((o) => o.label || o.value) })));
    const ownerActionsFor = (snap, status) => {
      if (snap?.consent_fields?.length) ownerActions.add("Поставьте отметку в обязательных полях согласия и условий.");
      if (snap?.captcha) ownerActions.add("Решите CAPTCHA вручную, если она показана.");
      if (status === "filled") ownerActions.add("Нажмите финальную кнопку отправки формы.");
      if (status === "need_input") ownerActions.add("Добавьте недостающие значения в переменные аккаунта и повторите строку.");
      if (!vaultAvailable && s.password === "vault" && (snap?.controls || []).some((c) => c.kind === "password")) ownerActions.add("Продолжите в браузере владельца: только расширение может заполнить пароль из vault.");
      return [...ownerActions];
    };
    for (let turn = 0; turn < maxSteps; turn++) {
      this.checkStop();
      const snap = await this.driver.aiFillFormSnapshot();
      lastSnapshot = snap;
      let currentUrl = ""; try { currentUrl = await this.driver.url(); } catch { currentUrl = snap?.url || ""; }
      const controls = Array.isArray(snap?.controls) ? snap.controls.slice(0, 100) : [];
      if (controls.some((control) => touchedSelectors.has(snap?._refs?.controls?.[control.ref]) && control.filled
        && ["field", "password", "select", "checkbox"].includes(control.kind))) verifiedFilled = true;
      const links = Array.isArray(snap?.links) ? snap.links.slice(0, 60) : [];
      const modelSnapshot = {
        url: safeUrl(currentUrl || snap?.url || ""), title: `${snap?.title || ""}`.slice(0, 160), text_excerpt: `${snap?.text_excerpt || ""}`.slice(0, 1200),
        captcha: !!snap?.captcha,
        consent_fields: (Array.isArray(snap?.consent_fields) ? snap.consent_fields : []).slice(0, 20),
        controls: controls.map(({ ref, label, type, kind, required, filled, checked, options, maxlength, minlength }) => ({ ref, label, type, kind, required: !!required, filled: !!filled,
          ...(checked !== undefined ? { checked: !!checked } : {}), ...(options?.length ? { options: options.slice(0, 30) } : {}), ...(maxlength ? { maxlength } : {}), ...(minlength ? { minlength } : {}) })),
        links: links.map(({ ref, text, kind }) => ({ ref, text, kind: kind === "button" ? "button" : "link" })),
      };
      if (snap?.consent_fields?.length) ownerActions.add("Поставьте отметку в обязательных полях согласия и условий.");
      if (snap?.captcha) ownerActions.add("Решите CAPTCHA вручную, если она показана.");
      const payload = { goal, snapshot: modelSnapshot, value_keys: valueKeys, password_vault_available: vaultAvailable,
        allow_navigation: allowNavigation, navigation_clicks_remaining: Math.max(0, maxNavigationClicks - navigationClicks), stop_before_submit: true,
        unknown_fields: "ask", step_path: this.currentStep?.aiPath || "step" };
      let answer;
      try {
        if (this.window) await this.window.leave();
        try { answer = await this.api.aiFillForm(this.redact(payload)); }
        finally { if (this.window) await this.window.enter(this.driver.tab); }
      } catch (error) {
        if (error?.code === "ENVIRONMENT" || error?.code === "RUNTIME_STOPPING") throw error;
        throw new StepError(`ai_fill_form: ${this.redact(`${error?.message || error}`).slice(0, 250)}`, s);
      }
      this.checkStop();
      if (answer?.error) { const error = new Error(`${answer.error}`); error.code = answer.limit ? "ENVIRONMENT" : "STEP_FAILED"; throw error; }
      const action = answer?.action;
      const blocked = (reason) => {
        const status = reason === "not_registration_site" ? "not_found" : "blocked";
        if (reason === "captcha") ownerActions.add("Решите CAPTCHA вручную.");
        else if (reason === "login_wall") ownerActions.add("Войдите на сайт вручную и повторите строку.");
        else if (reason === "paid") ownerActions.add("Проверьте платное размещение; оплата не выполняется.");
        const reasons = { captcha: "Сайт показывает CAPTCHA. Решите её вручную и повторите строку.", login_wall: "Сайт просит выполнить вход вручную, затем повторите строку.",
          paid: "Для продолжения сайт требует платное действие; оплата не выполняется.", not_registration_site: "На странице не найдена регистрация или редактирование профиля." };
        return result({ status, filled: [...fillDone], owner_actions: ownerActionsFor(snap, status), missing: [], reason: reasons[reason] || reasons.not_registration_site, url: safeUrl(currentUrl || snap?.url || "") });
      };
      if (action === "blocked") return blocked(answer.reason);
      if (action === "done") {
        let missing = missingFrom(answer.missing_required);
        const localMissing = pendingRequired(snap);
        for (const field of localMissing) if (!missing.some((m) => m.label === field.label && m.type === field.type)) missing.push(field);
        missing = missing.slice(0, 20);
        if (missing.length) {
          const reason = `Нужны значения для обязательных полей: ${missing.map((m) => `${m.label} (${m.type})`).join(", ")}`.slice(0, 500);
          return result({ status: "need_input", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "need_input"), missing, reason, url: safeUrl(currentUrl || snap?.url || "") });
        }
        if (!controls.length) return result({ status: "not_found", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "not_found"), missing: [], reason: "На странице не найдена форма регистрации или профиля.", url: safeUrl(currentUrl || snap?.url || "") });
        const actuallyFilled = verifiedFilled;
        if (!actuallyFilled) return result({ status: "need_input", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "need_input"), missing: [],
          reason: "Форма найдена, но ни одно известное поле ещё не заполнено.", url: safeUrl(currentUrl || snap?.url || "") });
        return result({ status: "filled", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "filled"), missing: [], url: safeUrl(currentUrl || snap?.url || "") });
      }
      const ref = `${answer?.ref || ""}`;
      if (action === "open_form" || action === "advance_form") {
        if (!allowNavigation || navigationClicks >= maxNavigationClicks) return blocked("not_registration_site");
        const link = links.find((item) => item.ref === ref), meta = snap?._refs?.links?.[ref], selector = meta?.selector;
        const text = `${link?.text || ""}`.trim();
        const pattern = action === "open_form"
          ? /\b(?:sign\s*up|register|registration|create\s+(?:an?\s+)?account|join\s+now|зарегистр|создать аккаунт|реєстрац|створити акаунт)\b/iu
          : /\b(?:continue|next|proceed|далее|продолжить|далі|продовжити)\b/iu;
        if (!link || link.kind !== "button" || !selector || !pattern.test(text) || /submit|register now|зарегистрироваться|відправ|отправить/iu.test(text))
          throw new StepError("ai_fill_form: кнопка формы устарела или не разрешена", s);
        const current = new URL(currentUrl || snap.url);
        await this.human.between(); if (await this.isFormControl(selector)) this.pageDirty = true; await this.driver.click(selector); navigationClicks++;
        await Promise.resolve(this.driver.waitForLoad?.({ timeout: 12000 })).catch(() => {});
        const landed = new URL(await this.driver.url());
        if (landed.origin !== current.origin) return blocked("not_registration_site");
        continue;
      }
      if (action === "navigate_link") {
        if (!allowNavigation || navigationClicks >= maxNavigationClicks) return blocked("not_registration_site");
        const link = links.find((item) => item.ref === ref), selector = snap?._refs?.links?.[ref]?.selector, href = snap?._refs?.links?.[ref]?.href;
        if (!link || link.kind !== "link" || !selector || !href) throw new StepError("ai_fill_form: устаревшая или неизвестная ссылка", s);
        const current = new URL(currentUrl || snap.url), target = new URL(href, current);
        if (!/^https?:$/.test(target.protocol) || target.origin !== current.origin || target.username || target.password) return blocked("not_registration_site");
        await this.human.between(); if (await this.isFormControl(selector)) this.pageDirty = true; await this.driver.click(selector); navigationClicks++;
        await Promise.resolve(this.driver.waitForLoad?.({ timeout: 12000 })).catch(() => {});
        const landed = new URL(await this.driver.url());
        if (landed.origin !== current.origin) return blocked("not_registration_site");
        continue;
      }
      const control = controls.find((item) => item.ref === ref), selector = snap?._refs?.controls?.[ref];
      if (!control || !selector) throw new StepError("ai_fill_form: устаревшая или неизвестная ссылка на поле", s);
      if (action === "fill") {
        const key = `${answer.value_key || ""}`;
        if (!new Set(["field", "password"]).has(control.kind)) throw new StepError("ai_fill_form: это поле нельзя заполнять действием fill", s);
        if (control.kind === "password") {
          if (key !== "password" || !vaultAvailable) {
            const missing = [{ label: control.label, type: "password", options: [] }];
            return result({ status: "need_input", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "need_input"), missing,
              reason: "Пароль доступен только через vault расширения в браузере владельца.", url: safeUrl(currentUrl || snap.url || "") });
          }
          const account = values.email || values.login || "";
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(account)) {
            const missing = [{ label: "Email для записи vault", type: "email", options: [] }];
            return result({ status: "need_input", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "need_input"), missing,
              reason: "Для генерации уникального пароля нужен email для логина.", url: safeUrl(currentUrl || snap.url || "") });
          }
          const currentPassword = /\b(current|old|existing)\b|текущ|стар(?:ый|ого|ий)|попередн/iu.test(control.label);
          if (currentPassword) {
            const missing = [{ label: control.label, type: "password", options: [] }];
            return result({ status: "need_input", filled: [...fillDone], owner_actions: [...ownerActionsFor(snap, "need_input"), "Введите текущий пароль сами, затем повторите строку."], missing,
              reason: "Текущий пароль нельзя получить или заполнить из генератора vault.", url: safeUrl(currentUrl || snap.url || "") });
          }
          const passwordControls = controls.filter((c) => c.kind === "password" && !/\b(current|old|existing)\b|текущ|стар(?:ый|ого|ий)|попередн/iu.test(c.label));
          const confirmation = /confirm|repeat|re-?enter|re-?type|again|подтвер|повтор|ще раз/iu;
          const primary = passwordControls.find((c) => !confirmation.test(c.label)) || passwordControls[0];
          const primarySelector = primary ? snap?._refs?.controls?.[primary.ref] : "";
          if (!primarySelector) throw new StepError("ai_fill_form: поле нового пароля устарело", s);
          const explicitConfirm = passwordControls.filter((c) => c.ref !== primary.ref && confirmation.test(c.label));
          const confirmControls = explicitConfirm.length ? explicitConfirm : passwordControls.filter((c) => c.ref !== primary.ref);
          const confirmSelectors = confirmControls.map((c) => snap?._refs?.controls?.[c.ref]).filter(Boolean);
          this.pageDirty = true;
          await this.extensions.vault_generate_password({ selector: primarySelector, confirm_selectors: confirmSelectors, account,
            label: `Регистрация на ${new URL(currentUrl || snap.url).hostname}`, into: "ai_fill_form_vault" }, this);
          fillDone.add("password"); if (primarySelector) touchedSelectors.add(primarySelector);
          continue;
        }
        if (!key || key === "password" || !Object.prototype.hasOwnProperty.call(values, key)) throw new StepError("ai_fill_form: ключ значения отсутствует", s);
        await this.human.between(); this.pageDirty = true;
        if (this.driver.fill) await this.driver.fill(selector, values[key]); else await this.driver.setValue(selector, values[key]);
        fillDone.add(control.label || key); touchedSelectors.add(selector);
        continue;
      }
      if (action === "select") {
        if (control.kind !== "select" || control.type === "select-multiple" || control.kind === "consent") throw new StepError("ai_fill_form: select разрешён только для списка вариантов", s);
        const key = `${answer.option || ""}`;
        if (!key || !Object.prototype.hasOwnProperty.call(values, key)) throw new StepError("ai_fill_form: ключ значения для списка отсутствует", s);
        const desired = values[key].trim().toLocaleLowerCase();
        const option = (control.options || []).find((row) => `${row.value || ""}`.trim().toLocaleLowerCase() === desired || `${row.label || ""}`.trim().toLocaleLowerCase() === desired);
        if (!option) {
          const missing = [{ label: control.label, type: control.type, options: (control.options || []).map((row) => row.label || row.value) }];
          return result({ status: "need_input", filled: [...fillDone], owner_actions: ownerActionsFor(snap, "need_input"), missing,
            reason: `Значение для поля «${control.label}» не совпало с доступными вариантами.`.slice(0, 500), url: safeUrl(currentUrl || snap.url || "") });
        }
        await this.human.between(); this.pageDirty = true; await this.driver.select(selector, option.value || option.label); fillDone.add(control.label || key); touchedSelectors.add(selector); continue;
      }
      if (action === "check") {
        if (control.kind !== "checkbox" || control.kind === "consent" || control.checked) throw new StepError("ai_fill_form: check разрешён только для обычного выключенного checkbox", s);
        await this.human.between(); this.pageDirty = true; await this.driver.click(selector); fillDone.add(control.label); touchedSelectors.add(selector); continue;
      }
      throw new StepError("ai_fill_form: неизвестное действие модели", s);
    }
    const missing = pendingRequired(lastSnapshot);
    const status = "need_input";
    return result({ status, filled: [...fillDone], owner_actions: ownerActionsFor(lastSnapshot, status), missing,
      reason: missing.length ? `Нужны значения для обязательных полей: ${missing.map((m) => `${m.label} (${m.type})`).join(", ")}`.slice(0, 500) : `Не удалось уверенно завершить форму за ${maxSteps} шагов.`,
      url: safeUrl(lastSnapshot?.url || "") });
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

  itemUrlFromItem(item, base = undefined) {
    for (const candidate of [item?.url, item?.data?.url]) {
      const url = this.itemPageUrl(candidate, base);
      if (url) return url;
    }
    // A key is a URL fallback only when it is itself absolute; arbitrary item keys
    // must not become paths relative to the current page.
    const keyUrl = this.itemPageUrl(item?.key);
    if (keyUrl) return keyUrl;
    return "";
  }

  clearItemDetailReads() {
    for (const name of this.itemDetailReadVars) delete this.vars[name];
    this.itemDetailReadVars.clear();
    this.itemDetailRead = null;
    this.detailPage = null;
  }

  /**
   * T176 saves a composed «news» object, while the core's article guard requires the body read from that very page. Attach
   * the body only when the saved element points at the page the loop has just read.
   */
  withArticleBody(it) {
    const detail = this.itemDetailRead;
    if (!this.isT176ArticleSource() || !detail?.articleBody || detail.item !== this.currentItem() || it.article_text) return it;
    const own = this.itemPageUrl(`${it.url || ""}`);
    if (!own || ![detail.expectedUrl, detail.sourceUrl].some((url) => url && this.itemPageUrl(url) === own)) return it;
    return { ...it, article_text: detail.articleBody };
  }

  rateLimitDelayMs(attempt, headers) {
    const raw = headers && typeof headers === "object" ? (headers["retry-after"] ?? headers["Retry-After"]) : null;
    const seconds = Number(raw);
    const base = RATE_LIMIT_WAITS_MS[Math.min(attempt, RATE_LIMIT_WAITS_MS.length - 1)];
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(base, seconds * 1000)) : base;
  }

  rateLimitSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  isT176ArticleSource() { return Number(this.job?.task_id) === 176; }

  isTransientArticleReadError(error, status = null) {
    const code = Number(status);
    if ([408, 425, 429].includes(code) || code >= 500) return true;
    return /(?:timeout|timed\s*out|econnreset|econnrefused|eai_again|enetunreach|err_timed_out|net::err_|socket hang up|temporarily unavailable)/i
      .test(`${error?.code || ""} ${error?.message || error || ""}`);
  }

  comparableItemUrl(raw) {
    try {
      const u = new URL(`${raw || ""}`);
      if (!["http:", "https:"].includes(u.protocol)) return "";
      u.username = ""; u.password = ""; u.hash = "";
      u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
      u.pathname = decodeURIComponent(u.pathname).replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
      for (const key of [...u.searchParams.keys()]) if (/^(?:utm_.+|fbclid|gclid|ref|source)$/i.test(key)) u.searchParams.delete(key);
      u.searchParams.sort();
      return `${u.hostname}${u.pathname}${u.search}`;
    } catch { return ""; }
  }

  /** A stable trailing item identifier, when the URL has one (for example Freelancehunt's /project/<slug>/<id>.html). */
  itemStableIdentity(raw) {
    try {
      const url = new URL(`${raw || ""}`);
      if (!["http:", "https:"].includes(url.protocol)) return null;
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      const parts = decodeURIComponent(url.pathname).split("/").filter(Boolean)
        .filter((part, index) => !(index === 0 && /^(?:en|uk|ru)$/i.test(part)));
      // «…/details», «…/proposals» and similar tabs of one item page are not part of its identity (Freelancer.com, 15.11.2026)
      while (parts.length > 1 && /^(?:details|proposals|overview|description|bids|reviews|comments)$/i.test(parts.at(-1))) parts.pop();
      const tail = (parts.at(-1) || "").replace(/\.html?$/i, "");
      // Numeric IDs, UUIDs and opaque mixed/long identifiers are stable. A plain word at the end
      // is treated as a slug; without an ID, callers use the title check instead.
      const id = (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tail) ? tail.toLowerCase() : "")
        || tail.match(/(?:^|[-_])([0-9]+)$/)?.[1]
        || (/^[0-9]+$/.test(tail) ? tail : "")
        || (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{8,}$/.test(tail) ? tail : "")
        // a long opaque token, not a readable slug of words («Commerce-Product-Description-Copywriter» is a slug)
        || (/^[A-Za-z0-9_-]{20,}$/.test(tail) && !/^[A-Za-z]+(?:[-_][A-Za-z]+){2,}$/.test(tail) ? tail : "");
      return id ? { host, id: id.toLowerCase() } : null;
    } catch { return null; }
  }

  itemUrlMatches(expected, actual) {
    const a = this.comparableItemUrl(expected), b = this.comparableItemUrl(actual);
    if (!a || !b) return false;
    if (a === b) return true;
    let expectedUrl, actualUrl;
    try { expectedUrl = new URL(expected); actualUrl = new URL(actual); } catch { return false; }
    const expectedHost = expectedUrl.hostname.toLowerCase().replace(/^www\./, "");
    const actualHost = actualUrl.hostname.toLowerCase().replace(/^www\./, "");
    if (expectedHost !== actualHost) return false;
    if (this.isSignInPage(actual)) return true; // itemPageOpened marks an authentication redirect incomplete
    const wanted = expectedUrl.pathname.split("/").filter(Boolean);
    const landed = actualUrl.pathname.split("/").filter(Boolean);
    return wanted.length > 0 && wanted.some((_, start) => wanted.every((part, offset) => landed[start + offset] === part));
  }

  /** A page title that only names the site («Freelancer» on freelancer.com, «Upwork | …» would not qualify). */
  isSiteNameTitle(title, url) {
    let host = "";
    try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return false; }
    const labels = new Set(host.split(".").filter(Boolean));
    const words = `${title || ""}`.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).filter(Boolean);
    return words.length > 0 && words.length <= 2 && words.every((word) => labels.has(word));
  }

  itemTitlesMatch(expected, actual) {
    const normalize = (value) => `${value || ""}`.normalize("NFKC").toLocaleLowerCase()
      .replace(/<[^>]*>/g, " ").replace(/&(?:amp|quot|apos|lt|gt);/g, " ")
      // Budgets commonly appear as a trailing «– 900 UAH» and may be omitted by the detail title.
      .replace(/\s*[–—-]\s*\d[\d\s.,]*\s*(?:uah|грн\.?|usd|eur|rub|₴|\$|€|руб\.?)(?:\s|$).*$/iu, " ")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const a = normalize(expected), b = normalize(actual);
    if (!a || !b) return true;
    if (a === b || a.includes(b) || b.includes(a)) return true;
    const ignored = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "by", "with", "from", "news", "blog", "official"]);
    const left = new Set(a.split(/\s+/).filter((word) => word.length > 1 && !ignored.has(word)));
    const right = new Set(b.split(/\s+/).filter((word) => word.length > 1 && !ignored.has(word)));
    if (!left.size || !right.size) return false;
    let overlap = 0;
    for (const word of left) if (right.has(word)) overlap += 1;
    if (overlap >= Math.min(2, left.size) && overlap / Math.min(left.size, right.size) >= 0.5) return true;

    // For translated titles, shared numbers plus a named entity (brand, product, file format, etc.)
    // are useful evidence even when the translated words themselves do not overlap.
    const numbers = (text) => [...text.matchAll(/\d+(?:[.,]\d+)?/g)].map((match) => match[0].replace(",", ".")).sort();
    const leftNumbers = numbers(a), rightNumbers = numbers(b);
    if (!leftNumbers.length || leftNumbers.join("|") !== rightNumbers.join("|")) return false;
    const entities = (text) => new Set(`${text}`.match(/\b(?:[a-z]+\.[a-z]+|[a-z]*[a-z][A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Za-z0-9]*|[A-Za-z]+\d+[A-Za-z0-9]*)\b/gu) || []);
    const leftEntities = entities(expected), rightEntities = entities(actual);
    for (const entity of leftEntities) if ([...rightEntities].some((candidate) => candidate.toLocaleLowerCase() === entity.toLocaleLowerCase())) return true;
    return false;
  }

  async verifyItemDetailPage() {
    const detail = this.itemDetailRead;
    if (!detail) return true;
    if (detail.item !== this.currentItem()) throw new StepError("страница подробностей относится не к текущему элементу", { op: "extract" });
    const actualUrl = this.itemPageUrl(await this.driver.url().catch(() => ""));
    const actualTitle = typeof this.driver.title === "function" ? `${await this.driver.title().catch(() => "")}`.trim() : "";
    const expectedUrl = this.itemPageUrl(detail.expectedUrl) || this.itemUrlFromItem(detail.item);
    const urlMatches = !!actualUrl && this.itemUrlMatches(expectedUrl, actualUrl);
    const expectedIdentity = this.itemStableIdentity(expectedUrl), actualIdentity = this.itemStableIdentity(actualUrl);
    const identityMatches = !!expectedIdentity && !!actualIdentity
      && expectedIdentity.host === actualIdentity.host && expectedIdentity.id === actualIdentity.id;
    const titleKnown = !!detail.expectedTitle && !!actualTitle;
    const titleMatches = titleKnown && this.itemTitlesMatch(detail.expectedTitle, actualTitle);
    // A site-name title on the exact item URL is not a mismatch: single-page sites title every project «Freelancer»
    // (11.11.2026, task 174 placed no bids after ADR 507). A specific foreign title on the same URL still fails.
    // The item's own path (also a logged-in variant such as …/details) counts, a sign-in page does not.
    const itemPath = urlMatches && !this.isSignInPage(actualUrl);
    const genericTitle = itemPath && titleKnown && this.isSiteNameTitle(actualTitle, actualUrl);
    // A stable ID is authoritative: locale prefixes and translated slugs/titles may change while
    // the project stays the same. If neither URL has one, retain URL/title safeguards.
    // A stable ID is authoritative when the item's expected URL has one. An actual page ID
    // alone cannot establish a mismatch if the item URL was omitted by an upstream flow.
    // An expected ID with no ID on the landed page proves nothing either way: fall back to URL/title checks.
    const identityAccepted = expectedIdentity && actualIdentity ? identityMatches : (urlMatches || titleMatches || genericTitle);
    if (!identityAccepted || (!expectedIdentity && titleKnown && !titleMatches && !genericTitle)) {
      detail.valid = false;
      this.detailPage = null;
      throw new StepError(`страница подробностей не совпала с элементом: ожидались «${detail.expectedTitle || expectedUrl}», открыты «${actualTitle || actualUrl}»${actualTitle && actualUrl ? ` (${actualUrl})` : ""}`, { op: "extract" });
    }
    detail.valid = true;
    detail.actualUrl = actualUrl;
    detail.actualTitle = actualTitle;
    return true;
  }

  async assertItemDetailRead() {
    if (this.itemDetailRead && this.itemDetailRead.item === this.currentItem()) {
      if (!this.itemDetailRead.valid) {
        if (this.dry || this.explore) return false;
        throw new StepError("текст не прочитан: страница подробностей не подтверждена для этого элемента", { op: "extract" });
      }
      await this.verifyItemDetailPage();
    }
    return true;
  }

  currentItem() {
    if (!Number(this.where?.item)) return null;
    const item = this.vars?.item;
    return item && typeof item === "object" && !Array.isArray(item) && this.itemUrlFromItem(item, this.program.start_url) ? item : null;
  }

  isSignInPage(rawUrl, text = "") {
    try {
      const url = new URL(`${rawUrl || ""}`);
      const host = url.hostname.toLowerCase();
      const path = decodeURIComponent(url.pathname).toLowerCase();
      if (/^(?:auth|login|signin|sso|accounts?)\./i.test(host)
        || /(?:^|\/)(?:wp-login\.php|log-?in(?:\.php)?|sign-?in|signin|sign-?up|signup|register|auth|oauth|checkpoint|session\/new|users\/sign_in)(?:\/|$)/i.test(path)) return true;
    } catch { /* text can still identify a sign-in screen without a usable URL */ }
    const body = `${text || ""}`.replace(/\s+/g, " ").trim();
    if (body.length > 600) return false;
    const prompt = /(?:please\s+(?:sign|log)[\s-]*in|(?:sign|log)[\s-]*in\s+to\s+continue|login\s+to\s+continue|authentication\s+required|войдите(?:[,\s]+(?:в\s+(?:аккаунт|систему)|для\s+продолжения|чтобы\s+продолжить))?|вход\s+в\s+аккаунт|требуется\s+вход)/iu;
    if (prompt.test(body)) return true;
    const signInLabel = /(?:^|[^\p{L}\p{N}_])(?:sign[\s-]*in|log[\s-]*in|войти|войдите|вход)(?=$|[^\p{L}\p{N}_])/iu;
    if (!signInLabel.test(body)) return false;
    const remainingText = body
      .replace(/(?:^|[^\p{L}\p{N}_])(?:sign[\s-]*in|log[\s-]*in|войти|войдите|вход)(?=$|[^\p{L}\p{N}_])/giu, " ")
      .replace(/\b(?:email|password|username|account|continue|forgot|your|to|the|and|or)\b/giu, " ")
      .replace(/(?:электронная\s+почта|пароль|аккаунт|продолжить|забыли)/giu, " ")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    return remainingText.length <= 24;
  }

  markItemIncomplete(item) {
    if (!item || typeof item !== "object") return;
    item._source_complete = false;
    item._incomplete_reason = "страница требует входа";
    for (const key of ["_final_url", "_canonical_url"]) if (this.isSignInPage(item[key])) delete item[key];
  }

  markItemDetailUnavailable(item, reason = "cloudflare_challenge") {
    if (!item || typeof item !== "object") return;
    item._detail_unavailable = true;
    item._detail_unavailable_reason = reason;
    item._source_complete = false;
    delete item._final_url;
    delete item._canonical_url;
    this.detailPage = null;
  }

  async waitForChallengeClear() {
    let state = typeof this.driver?.pageState === "function" ? await this.driver.pageState().catch(() => "unavailable") : "unavailable";
    if (state !== "challenge") return state;
    const until = Date.now() + this.challengeWaitMs;
    this.log("страница показывает проверку Cloudflare; жду её завершения", { page_state: "challenge" });
    while (state === "challenge" && Date.now() < until) {
      await this.testAlive();
      this.checkStop();
      await this.human.wait(Math.max(0, Math.min(1000, until - Date.now())));
      state = typeof this.driver?.pageState === "function" ? await this.driver.pageState().catch(() => "unavailable") : "unavailable";
    }
    return state;
  }

  async itemPageOpened(item, finalUrl, pageText = "") {
    const final = this.itemPageUrl(finalUrl);
    if (!item || !final) { this.detailPage = null; return; }
    const body = pageText || (this.isSignInPage(final) ? "" : await this.driver.pageText().catch(() => ""));
    let hasVisiblePasswordField = false;
    try {
      const selector = "input[type='password']";
      const count = await this.driver.count(selector);
      hasVisiblePasswordField = count > 0 && (typeof this.driver.isVisible !== "function" || await this.driver.isVisible(selector));
    } catch { /* an unavailable password-field probe must not reject a public page */ }
    if (this.isSignInPage(final, body) || hasVisiblePasswordField) {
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
    if (this.isT176ArticleSource() && this.itemDetailRead?.item === item && !this.itemDetailRead.articleBodyRead) return;
    const current = this.itemPageUrl(await this.driver.url().catch(() => ""));
    if (!current || current !== page.final) return;
    const extracted = this.itemReadText(value).replace(/\s+/g, " ").trim();
    const pageText = typeof this.driver.pageText === "function" ? await this.driver.pageText().catch(() => "") : "";
    const isT176ArticleBody = this.isT176ArticleSource() && this.itemDetailRead?.item === item && this.itemDetailRead.articleBodyRead;
    const body = isT176ArticleBody ? extracted : `${pageText || ""}`.replace(/\s+/g, " ").trim() || extracted;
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
        const pageTitle = `${await this.driver.read("h1", { attr: "text", timeout: 2500 }).catch(() => "") || ""}`.replace(/\s+/g, " ").trim();
        if (pageTitle) {
          if (item.title && item.title !== pageTitle) item._listing_title = item.title;
          item.title = pageTitle.slice(0, 300);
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

  /** Keep only the last non-sensitive value entered for the current item; it is attached only to a confirmed send. */
  rememberPublishedText(value) {
    if (this.dry || this.explore || typeof value !== "string" || !value.trim()) return;
    const text = this.redact(value).slice(0, 2000);
    if (text.trim()) this.publishedText = text;
  }

  rememberPublishedUrl(value) {
    const url = `${value ?? ""}`.trim();
    if (/^https:\/\//iu.test(url) && url.length <= 1000) this.publishedUrl = url;
  }

  async rememberPublishedTextField(selector, value) {
    if (this.dry || this.explore || (!this.currentItemKey && !this.permitKey && !getPath(this.vars, "item.key"))) return;
    let sensitive = true;
    try {
      if (typeof this.driver?.isSensitiveField !== "function") return;
      sensitive = await this.driver.isSensitiveField(selector);
    } catch { return; }
    if (sensitive !== false) return;
    let actual = "";
    try { actual = await this.driver.read(selector, { attr: "value", timeout: 1000 }); } catch { /* use the value successfully written by the step */ }
    this.rememberPublishedText(typeof actual === "string" && actual.trim() ? actual : value);
  }

  async stepOp(s) {
    const ext = this.extensions[s.op];
    if (ext) { await ext(s, this); return; }
    const d = this.driver;
    const humanConsentAction = async (selector, label = "", readOptions = {}, verifiedTarget = null) => {
      if (this.dry || this.explore) return false;
      const usesVerifiedLabels = Array.isArray(verifiedTarget?.consent_labels);
      const readLabel = !usesVerifiedLabels && typeof d.read === "function" ? await d.read(selector, { ...readOptions, attr: "text", timeout: 1000 }).catch(() => "") : "";
      const accessible = !usesVerifiedLabels && typeof d.read === "function" ? await d.read(selector, { ...readOptions, attr: "label", timeout: 1000 }).catch(() => "") : "";
      const labels = (usesVerifiedLabels ? verifiedTarget.consent_labels : [label, accessible, readLabel])
        .map((value) => `${value || ""}`.replace(/\s+/g, " ").trim()).filter(Boolean);
      const shown = labels.join(" · ");
      const requiresConsent = usesVerifiedLabels ? verifiedTarget.consent_required === true
        : labels.some((value) => /\b(?:pay|payment|purchase|checkout|consent|agree|accept(?:\s+the)?\s+terms?|terms?|conditions?|privacy|policy|authorize|confirm payment)\b|оплат|платеж|соглас|услови(?:я|ями)|подтвердить покупк/iu.test(value));
      if (!requiresConsent) return false;
      if (typeof this.api?.awaitUser !== "function") throw new FatalError("действие согласия заблокировано: подтверждение владельца недоступно");
      const answer = await this.api.awaitUser({ message: `Проверьте действие на странице и подтвердите его сами${shown ? `: «${shown.slice(0, 160)}»` : ""}. ИИ не нажимает платёжные кнопки и кнопки согласия.`,
        highlight: selector, expect: "done", timeout: 15, reason: "human_consent_or_payment", step: this.currentStep, url: await d.url().catch(() => "") });
      if (answer?.status === "aborted") { this.checkStop(); throw new StopRun("stopped", "Ожидание подтверждения было остановлено"); }
      return true;
    };
    const sensitiveInputPause = async (selector) => {
      if (typeof this.api.awaitUser !== "function" || this.dry || this.explore) return false;
      const sensitive = (typeof d.isSensitiveField === "function" && await d.isSensitiveField(selector).catch(() => false))
        || /password|pass|otp|one.?time|verification.?code|security.?code|sms.?code|card|cvv|cvc|парол|код.?подтверж|карт/iu.test(selector);
      if (!sensitive) return false;
      const answer = await this.api.awaitUser({ message: "Введите пароль, код или платёжные данные сами на странице. Эти значения нельзя передавать через задание или чат.", highlight: selector,
        expect: "done", timeout: 15, reason: "human_sensitive_input", step: this.currentStep, url: await d.url().catch(() => "") });
      if (answer?.status === "aborted") { this.checkStop(); throw new StopRun("stopped", "Ожидание ввода было остановлено"); }
      return true;
    };
    // the page the driver is on now (a closed or detached tab answers with the fallback); used by item checks and the Crewell search
    const getPageUrl = async (fallback) => (typeof d.url !== "function" || ("tabId" in d && d.tabId == null)) ? fallback : d.url().catch(() => fallback);
    switch (s.op) {
      case "publication_match": {
        const rawPosts = getPath(this.vars, s.posts || "newest_posts");
        const pageUrl = await this.driver?.url?.().catch(() => "") || "";
        const posts = (Array.isArray(rawPosts) ? rawPosts : []).map((post) => {
          if (!`${post?.[s.url_field || "url"] || ""}`.trim()) return post;
          try { return { ...post, [s.url_field || "url"]: new URL(`${post[s.url_field || "url"]}`, pageUrl).href }; }
          catch { return post; }
        });
        const match = matchingPublication(posts, getPath(this.vars, s.expected || "tpl.post_text"), { textField: s.text_field || "text", urlField: s.url_field || "url",
          attemptedAt: getPath(this.vars, s.attempted_at || "publication_attempt_at"), createdAtField: s.created_at_field || "created_at",
          mode: s.mode || "prefix", pinnedField: s.pinned_field || "", linkField: s.link_field || "", requireTextMatch: s.require_text_match === true });
        if (s.diagnostics) {
          const evidence = getPath(this.vars, s.diagnostics) || { platform: "", notices: [], composer: {}, profile_reads: 0, posts_read: 0 };
          const newest = `${posts[0]?.[s.text_field || "text"] || ""}`.replace(/\s+/g, " ").trim();
          const expected = `${getPath(this.vars, s.expected || "tpl.post_text") || ""}`.replace(/\s+/g, " ").trim();
          evidence.profile_reads = (Number(evidence.profile_reads) || 0) + 1;
          evidence.posts_read = (Number(evidence.posts_read) || 0) + posts.length;
          evidence.newest_post_preview = newest.slice(0, 60);
          evidence.expected_post_preview = expected.slice(0, 60);
          evidence.latest_read_post_count = posts.length;
          setPath(this.vars, s.diagnostics, evidence);
          this.log(`проверка публикации: прочитано ${posts.length} постов; последний «${evidence.newest_post_preview}»; ожидался «${evidence.expected_post_preview}»`, {
            profile_reads: evidence.profile_reads, posts_read_total: evidence.posts_read,
            newest_post_preview: evidence.newest_post_preview, expected_post_preview: evidence.expected_post_preview });
        }
        if (!match) {
          const evidence = s.diagnostics ? getPath(this.vars, s.diagnostics) : null;
          const notice = Array.isArray(evidence?.notices) ? evidence.notices.join("; ").trim().slice(0, 300) : "";
          const error = new StepError(notice || "пост не появился в профиле", s);
          error.deliveryOutcome = "uncertain";
          error.deliveryDetail = { reason: notice || "пост не подтверждён в профиле; он может отображаться с задержкой",
            ...(evidence && typeof evidence === "object" ? { publication_evidence: evidence } : {}) };
          throw error;
        }
        setPath(this.vars, "published_url", match.url);
        setPath(this.vars, "publish_confirmed", true);
        this.rememberPublishedUrl(match.url);
        this.publishConfirmed = true;
        return;
      }
      case "publication_fail": {
        const evidence = s.evidence ? getPath(this.vars, s.evidence) : null;
        const notices = Array.isArray(evidence?.notices) ? evidence.notices.join(" ") : "";
        const duplicate = /already said that|already posted|duplicate|identical text|уже опубликован|одинаков(?:ый|ое) текст/iu.test(notices);
        const reason = notices || template(s.reason || "не удалось подтвердить публикацию", this.vars);
        const error = new StepError(reason, s);
        error.deliveryOutcome = duplicate || !this.submitted ? "not_sent" : "uncertain";
        error.deliveryDetail = { reason, ...(evidence && typeof evidence === "object" ? { publication_evidence: evidence } : {}) };
        this.publicationFailureDetail = error.deliveryDetail;
        this.log(`публикация не подтверждена: ${reason}`, { publication_evidence: evidence || {} });
        throw error;
      }
      case "publication_diagnostics": {
        const evidence = { platform: `${s.platform || ""}`, notices: [], composer: { visible: false, dialog_open: false, has_text: false, text_preview: "" }, profile_reads: 0, posts_read: 0 };
        // this step decides for its own submit: whatever an earlier item of the loop left is not this post's confirmation
        if (s.confirm_from_toast === true) { setPath(this.vars, "publish_confirmed", false); setPath(this.vars, "published_url", ""); this.publishConfirmed = false; }
        // the toast is brief and may come a moment after the click: wait for it a bounded time (6 s by default); a closed one is no proof either way
        const toastWaitMs = s.confirm_from_toast === true ? Math.max(0, Math.min(10000, Number(s.toast_wait_ms ?? 6000))) : 0;
        const waitUntil = Date.now() + toastWaitMs;
        for (;;) {
          try {
            const page = this.driver?.page;
            if (page?.evaluate) Object.assign(evidence, await page.evaluate(publicationDiagnosticsInPage, { platform: s.platform, composerSelector: s.composer_selector }));
            delete evidence.read_error;
          } catch (error) { evidence.read_error = `${error?.message || error}`.slice(0, 160); }
          if (Date.now() >= waitUntil || (Array.isArray(evidence.toast_links) && evidence.toast_links.length) || (Array.isArray(evidence.notices) && evidence.notices.length)) break;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        // the success toast carries the new post's address: with no other notice, an X status link made after this submit confirms it
        if (s.confirm_from_toast === true) {
          const url = toastPostUrl({ links: evidence.toast_links, notices: evidence.notices, submitAtMs: Number(this.lastSubmitAt) || 0 });
          if (url) {
            setPath(this.vars, "published_url", url);
            setPath(this.vars, "publish_confirmed", true);
            this.rememberPublishedUrl(url);
            this.publishConfirmed = true;
            this.log(`публикация подтверждена уведомлением платформы: ${url}`);
          } else if (Array.isArray(evidence.toast_links) && evidence.toast_links.length) this.log("ссылка в уведомлении не подтверждает эту публикацию; читаю профиль");
        }
        try {
          const buf = await this.driver?.screenshot?.(null, { timeout: 15000 });
          if (buf && this.api.file) {
            const file = await this.api.file({ name: `${s.platform || "social"}-publish-failure.png`, mime: "image/png", data: toBase64(buf) });
            evidence.screenshot_reference = file?.url || "";
            if (file?.url) this.files.push({ name: `${s.platform || "social"}-publish-failure.png`, url: file.url, into: s.into || "publish_evidence" });
          }
        } catch (error) { evidence.screenshot_error = `${error?.message || error}`.slice(0, 160); }
        setPath(this.vars, s.into || "publish_evidence", evidence);
        return;
      }
      case "ai_fill_form": return this.aiFillForm(s);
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
          navigate: (url) => this.collectionNavigate(url),
        }); } catch (error) {
          this.collectionJournal.push(...(error?.collectionJournal || []));
          this.collectionPagesUsed += Number(error?.collectionPagesUsed) || 0;
          throw error;
        } finally { await this.driver?.guardPublicOnly?.(false)?.catch?.(() => {}); }
        this.vars[s.into || "items"] = result.items;
        this.collectionJournal.push(...result.step_journal);
        this.collectionPagesUsed += result.pages_used;
        this.read(result.items, s.into || "items");
        this.log(`алгоритм ${s.algorithm}: ${result.items.length} строк, страниц ${result.pages_used}`);
        return;
      }
      case "threads_comments_read": {
        if (s.where === "phone") {
          if (!this.api.phoneRead || !this.api.phoneReadStatus) throw new FatalError("Threads phone read is not supported by this executor: update it");
          const profileUrl = template(s.profile_url || "", this.vars).trim();
          const maxItems = Number(s.max_items ?? 30), maxMinutes = Number(s.max_minutes ?? 8);
          if (!profileUrl || !Number.isInteger(Number(s.device_id)) || Number(s.device_id) < 1
            || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > 30
            || !Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 20)
            throw new StepError("Threads phone read needs a profile, a paired Android phone, and valid item/time limits.", s);
          const accountHandle = profileUrl.match(/\/@([A-Za-z0-9._-]{1,30})/)?.[1] || "";
          const storedCursor = this.vars.params?.threads_comments?.activity_cursor || null;
          const cursor = validThreadsActivityCursor(storedCursor) ? storedCursor : null;
          if (storedCursor && !cursor) {
            const warning = { kind: "threads_activity_cursor", text: "Saved Threads Activity cursor was malformed and has been ignored." };
            if ((this.warnings ||= []).length < 5) this.warnings.push(warning);
            this.log(`предупреждение: ${warning.text}`);
          }
          const stepPath = this.currentStep?.aiPath || s._ai_path || this.currentStep?.path || "threads_comments_read";
          let result;
          try { result = await this.api.phoneRead(this.redact({ device_id: Number(s.device_id), destination: "threads_activity",
            profile_url: profileUrl, ...(cursor ? { cursor } : {}), max_items: maxItems, max_minutes: maxMinutes, step_path: stepPath })); }
          catch (e) {
            const body = e?.body || {};
            throw new StepError(`Threads Activity: ${body.error || e?.message || "could not queue the phone read"}`, s);
          }
          let executionDeadline = result?.phase === "claimed" && result?.claimed_at
            ? Date.parse(result.claimed_at) + (maxMinutes + 5) * 60 * 1000 : null;
          while (result?.status === "pending" && (executionDeadline == null || Date.now() < executionDeadline)) {
            await new Promise((resolve) => setTimeout(resolve, 5000));
            result = await this.api.phoneReadStatus(result.job_id);
            if (result?.phase === "queued") executionDeadline = null;
            else if (result?.phase === "claimed" && result?.claimed_at) {
              const claimedDeadline = Date.parse(result.claimed_at) + (maxMinutes + 5) * 60 * 1000;
              if (Number.isFinite(claimedDeadline)) executionDeadline = claimedDeadline;
            }
          }
          const partialTimeout = result?.status === "failed" && result?.code === "threads_activity_timeout"
            && Array.isArray(result?.rows) && result.rows.length > 0;
          if (result?.status !== "completed" && !partialTimeout) {
            const reason = result?.status === "failed" ? [result?.code, result?.error].filter(Boolean).join(": ") : "the phone did not finish before the time limit";
            throw new StepError(`Threads Activity: ${reason || "read failed"}`, s);
          }
          const rows = normalizeThreadsCommentRows(result.rows, { accountHandle, days: s.days, now: Date.now() });
          const nextCursor = result.cursor || cursor;
          setPath(this.vars, s.into || "comments", rows);
          this.vars.threads_activity_cursor = { key: "threads:activity_cursor", _threads_activity_cursor: nextCursor };
          this.read(rows, s.into || "comments");
          this.log(partialTimeout
            ? `Threads Activity (phone): ${result.code}; continuing with ${rows.length} partial comments`
            : `Threads Activity (phone): read ${rows.length} comments`);
          return;
        }
        if (this.place !== "server" && this.defPlace !== "server") throw new FatalError("threads_comments_read доступен только в серверном браузере");
        const profileUrl = template(s.profile_url || "", this.vars).trim();
        if (!profileUrl) throw new StepError("Threads: укажите профиль.", s);
        const result = await readThreadsActivity({ driver: d, human: this.human, visit: (url) => this.visit(url), checkStop: () => this.checkStop(),
          profileUrl, cursor: this.vars.params?.threads_comments?.activity_cursor || null, allowedHosts: this.domains });
        const rows = result.comments;
        this.vars[s.into || "comments"] = rows;
        this.vars.threads_activity_cursor = { key: "threads:activity_cursor", _threads_activity_cursor: result.cursor };
        this.read(rows, s.into || "comments");
        this.log(`Threads: прочитано ${rows.length} комментариев`);
        return;
      }
      case "threads_reply_post": {
        const ownerApprovedSend = this.job?.type === "send";
        const ownerEnabledPersonaSend = this.job?.type === "run" && this.allowSubmit && this.decision?.action === "send"
          && this.vars.params?.threads_comments?.send_without_review === true;
        const phoneReply = s.where === "phone";
        if ((phoneReply ? !ownerApprovedSend : (!ownerApprovedSend && !ownerEnabledPersonaSend)) || this.dry || this.explore)
          throw new FatalError("threads_reply_post разрешён только для отправки одобренного ответа или включённой владельцем автоотправки личности");
        const send = { ...s, submit: true };
        if (this.submitBlocked(send)) return;
        const commentUrl = template(s.comment_url || "", this.vars).trim();
        const replyText = template(s.reply_text || "", this.vars).trim();
        this.rememberPublishedText(replyText);
        if (phoneReply) {
          if (!(await this.permitted(send))) return;
          if (!this.api.phonePublish || !this.api.phonePublishStatus) throw new FatalError("Threads phone reply is not supported by this executor: update it");
          const authorHandle = template(s.author_handle || "", this.vars).trim();
          const commentText = template(s.comment_text || "", this.vars).trim();
          const deviceId = Number(template(s.device_id || "", this.vars));
          if (!Number.isSafeInteger(deviceId) || deviceId < 1 || !commentUrl || !authorHandle || !commentText || !replyText)
            throw new StepError("Threads phone reply needs a paired Android phone, exact comment context, and a non-empty approved reply.", s);
          const payload = { device_id: deviceId, platform: "threads", destination: "threads_reply", caption: replyText,
            comment_url: commentUrl, author_handle: authorHandle, comment_text: commentText,
            key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`, action_id: this.permitActionId,
            step_path: this.currentStep?.aiPath || s._ai_path || this.currentStep?.path || "threads_reply_post" };
          const result = await this.submitting(send, async () => {
            let current;
            try { current = await this.api.phonePublish(this.redact(payload)); }
            catch (e) {
              const body = e?.body || {}; const error = new Error(body.error || `${e?.message || e}`);
              error.deliveryOutcome = e?.status === 422 || e?.status === 403 ? "not_sent" : "uncertain";
              error.deliveryDetail = { code: `${body.code || "threads_phone_reply"}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) };
              throw error;
            }
            const deadline = Date.now() + 10 * 60 * 1000;
            while (current?.status === "pending" && Date.now() < deadline) {
              if (await this.driver?.isPaused?.()) { const error = new Error("Threads phone reply was paused; check delivery before retrying."); error.deliveryOutcome = "uncertain"; throw error; }
              await new Promise((resolve) => setTimeout(resolve, 5000));
              current = await this.api.phonePublishStatus(current.job_id);
            }
            if (current?.status === "sent") return { job_id: current.job_id, status: "sent", result: current.result || null };
            const error = new Error(current?.error || "The phone did not confirm the Threads reply.");
            error.deliveryOutcome = current?.status === "not_sent" ? "not_sent" : "uncertain";
            error.deliveryDetail = { code: `${current?.code || (error.deliveryOutcome === "not_sent" ? "phone_not_sent" : "phone_uncertain")}`.slice(0, 80), reason: error.message };
            throw error;
          });
          this.vars[s.into || "threads_reply"] = result;
          this.log("Threads: owner-approved phone reply confirmed");
          return;
        }
        const expectedHandle = template(this.vars.params?.threads_comments?.owner_handle || "", this.vars).trim();
        const result = await postThreadsReply({ driver: d, human: this.human, visit: (url) => this.visit(url),
          submit: async (act) => {
            if (this.submitBlocked(send) || !(await this.permitted(send))) return { status: "skipped", confirmed: false };
            return this.submitting(send, async () => {
              const reply = await act();
              if (reply?.confirmed) this.rememberPublishedUrl(reply.reply_url || reply.comment_url);
              return reply;
            });
          }, checkStop: () => this.checkStop(), commentUrl, replyText, expectedHandle, allowedHosts: this.domains });
        this.vars[s.into || "threads_reply"] = result;
        if (result?.confirmed) {
          this.publishConfirmed = true;
          this.vars.publish_confirmed = true;
          this.vars.published_url = this.publishedUrl;
        }
        if (!result?.confirmed) return;
        this.log("Threads: ответ подтверждён на странице комментария");
        return;
      }
      case "threads_phone_follow":
      case "threads_phone_bio": {
        if (!this.api.phonePublish || !this.api.phonePublishStatus) throw new FatalError(`${s.op} не поддерживается этим исполнителем: обновите его`);
        if (s.where !== "phone" || s.submit !== true) throw new FatalError(`${s.op} разрешён только как подтверждённое действие where=phone`);
        const isFollow = s.op === "threads_phone_follow";
        const deviceId = Number(template(s.device_id || "", this.vars));
        const splitList = (value) => (Array.isArray(value) ? value : template(value || "", this.vars).split(/[,;\n\r]+/u))
          .map((item) => template(`${item ?? ""}`, this.vars).trim()).filter(Boolean);
        let payload;
        let deadlineMs;
        if (isFollow) {
          const queries = [...new Set(splitList(s.queries))];
          const excludeHandles = [...new Set(splitList(s.exclude_handles))];
          const expectedHandle = template(s.expected_handle || "", this.vars).trim();
          const count = Number(s.count ?? 10), minPause = Number(s.min_pause_seconds ?? 20), maxPause = Number(s.max_pause_seconds ?? 60);
          if (!Number.isSafeInteger(deviceId) || deviceId < 1 || !queries.length || queries.length > 20
            || queries.some((query) => [...query].length > 120) || excludeHandles.length > 100
            || excludeHandles.some((handle) => [...handle].length > 32)
            || (expectedHandle && !/^@?[A-Za-z0-9._]{1,30}$/u.test(expectedHandle))
            || !Number.isInteger(count) || count < 1 || count > 10
            || !Number.isInteger(minPause) || minPause < 1 || minPause > 300
            || !Number.isInteger(maxPause) || maxPause < minPause || maxPause > 300)
            throw new StepError("Threads follow: проверьте телефон, запросы, исключения, count и диапазон паузы.", s);
          payload = { device_id: deviceId, platform: "threads", destination: "threads_follow", queries, count,
            min_pause_seconds: minPause, max_pause_seconds: maxPause, exclude_handles: excludeHandles };
          if (expectedHandle) payload.expected_handle = expectedHandle;
          deadlineMs = 45 * 60 * 1000;
        } else {
          const bio = template(s.bio || "", this.vars).trim();
          const expectedHandle = template(s.expected_handle || "", this.vars).trim();
          if (!Number.isSafeInteger(deviceId) || deviceId < 1 || !bio || [...bio].length > 150
            || (expectedHandle && !/^@?[A-Za-z0-9._]{1,30}$/u.test(expectedHandle)))
            throw new StepError("Threads bio: укажите телефон и биографию длиной от 1 до 150 символов.", s);
          payload = { device_id: deviceId, platform: "threads", destination: "threads_profile_bio", bio };
          if (expectedHandle) payload.expected_handle = expectedHandle;
          deadlineMs = 5 * 60 * 1000;
        }
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || s.op, null); return; }
        payload.key = this.permitKey || `${getPath(this.vars, "item.key") || ""}`;
        payload.action_id = this.permitActionId;
        payload.step_path = this.currentStep?.aiPath || s._ai_path || this.currentStep?.path || s.op;
        const result = await this.submitting(send, async () => {
          let current;
          try { current = await this.api.phonePublish(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}; const error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = [403, 422, 429].includes(e?.status) ? "not_sent" : "uncertain";
            error.deliveryDetail = { code: `${body.code || "threads_phone_action"}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) };
            throw error;
          }
          const until = Date.now() + deadlineMs;
          while (current?.status === "pending" && Date.now() < until) {
            if (await this.driver?.isPaused?.()) {
              const error = new Error("Действие Threads на телефоне приостановлено; проверьте профиль до повтора.");
              error.deliveryOutcome = "uncertain";
              throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 5000));
            current = await this.api.phonePublishStatus(current.job_id);
          }
          if (current?.status === "sent") return { job_id: current.job_id, status: "sent", result: current.result || null };
          const error = new Error(current?.error || "Телефон не подтвердил действие Threads.");
          error.deliveryOutcome = current?.status === "not_sent" ? "not_sent" : "uncertain";
          error.deliveryDetail = { code: `${current?.code || (error.deliveryOutcome === "not_sent" ? "phone_not_sent" : "phone_uncertain")}`.slice(0, 80), reason: error.message };
          throw error;
        });
        setPath(this.vars, s.into || (isFollow ? "threads_follow" : "threads_bio"), result);
        this.log(isFollow ? "Threads: follow report confirmed by the phone" : "Threads: profile bio verified by the phone");
        return;
      }
      case "goto": {
        const url = await this.resolve(template(s.url, this.vars));
        if (!hostAllowed(url, this.domains)) throw new OffDomainError(`переход вне сайтов задачи: ${url}`);
        const loopItem = this.currentItem();
        const itemUrl = loopItem ? this.itemUrlFromItem(loopItem, await d.url().catch(() => this.program.start_url)) : "";
        // after a submit the program opens pages to confirm the publication, never the element's own page (T172, 24.11.2026)
        const ownItemPage = !!itemUrl && !this.submitted && this.itemPageUrl(url) === itemUrl;
        if (ownItemPage) {
          this.clearItemDetailReads();
          this.itemDetailRead = { item: loopItem, expectedUrl: itemUrl, expectedTitle: `${loopItem.title || ""}`.trim(), valid: false, retryCount: 0, readError: "" };
        } else { this.itemDetailRead = null; this.detailPage = null; }
        await this.human.between();
        const requestedAt = new Date().toISOString();
        this.visit(url, { requested_at: requestedAt });
        this.lastRequestedUrl = url;
        if (s.via === "http" || s.via === "proxy") {
          const plainMeta = await this.plain(url, s.via === "proxy");
          this.pageHttpStatus = Number.isInteger(Number(plainMeta?.status)) && Number(plainMeta.status) >= 100 && Number(plainMeta.status) <= 599 ? Number(plainMeta.status) : null;
          this.sourceRequest(url, { requested_at: plainMeta?.requested_at || requestedAt, loaded_at: plainMeta?.loaded_at, final_url: plainMeta?.url, status: plainMeta?.status, headers: plainMeta?.headers, cache: plainMeta?.cache });
          if (ownItemPage) {
            await this.verifyItemDetailPage();
            if (!(await this.itemPageOpened(loopItem, await d.url().catch(() => url)))) {
              this.itemDetailRead.valid = false;
            }
          }
          this.recordCollectionPage(url, await d.textLength().catch(() => 2000));
          return;
        }
        let response, articleAttempt = 0, rateLimitAttempt = 0;
        for (;;) {
          try { response = await d.goto(url, { timeout: 45000 }); }
          catch (error) {
            if (error?.sourceMeta) this.sourceRequest(url, { ...error.sourceMeta, navigation_error: error.navigationCode });
            const canRetry = ownItemPage && this.isT176ArticleSource() && articleAttempt === 0 && this.isTransientArticleReadError(error);
            if (canRetry) {
              articleAttempt += 1;
              this.itemDetailRead.retryCount = (this.itemDetailRead.retryCount || 0) + 1;
              this.log("временная ошибка чтения статьи; одна повторная попытка", { key: loopItem.key || "" });
              continue;
            }
            if (ownItemPage && this.isT176ArticleSource()) this.itemDetailRead.readError = "article_source_read_failed";
            throw error;
          }
          const status = Number(response?.status);
          if (ownItemPage && this.isT176ArticleSource() && articleAttempt === 0 && this.isTransientArticleReadError(null, status)) {
            articleAttempt += 1;
            this.itemDetailRead.retryCount = (this.itemDetailRead.retryCount || 0) + 1;
            this.log("временная ошибка чтения статьи; одна повторная попытка", { status, key: loopItem.key || "" });
            continue;
          }
          if (ownItemPage && this.isT176ArticleSource() && status >= 400) this.itemDetailRead.readError = "article_source_read_failed";
          // a 429 from a list source is a rate limit, not an empty list: wait (Retry-After, capped) and ask again twice (card 1789)
          if (status === 429 && rateLimitAttempt < RATE_LIMIT_WAITS_MS.length) {
            const waitMs = this.rateLimitDelayMs(rateLimitAttempt, response?.headers);
            rateLimitAttempt += 1;
            this.log("сайт ответил 429; пауза и повторный запрос", { attempt: rateLimitAttempt, wait_ms: waitMs });
            await this.rateLimitSleep(waitMs);
            continue;
          }
          break;
        }
        this.pageDirty = false; this.pageMoved = false;
        const responseMeta = response && typeof response === "object" ? response : {};
        this.pageHttpStatus = Number.isInteger(Number(responseMeta.status)) && Number(responseMeta.status) >= 100 && Number(responseMeta.status) <= 599 ? Number(responseMeta.status) : null;
        this.sourceRequest(url, { requested_at: responseMeta.requested_at || requestedAt, loaded_at: responseMeta.loaded_at || new Date().toISOString(), final_url: responseMeta.final_url || responseMeta.url,
          status: responseMeta.status, headers: responseMeta.headers, cache: responseMeta.cache });
        if (this.blockTest && this.currentBlockCard) { this.currentBlockCard.opened = true; this.currentBlockCard.url = await d.url().catch(() => url); }
        const pageState = await this.waitForChallengeClear();
        if (pageState === "challenge") {
          this.pageHint = { kind: "challenge", reason: "cloudflare_challenge" };
          if (ownItemPage) {
            this.markItemDetailUnavailable(loopItem);
            this.log("полное описание проекта недоступно: проверка Cloudflare не завершилась", { page_state: "challenge" });
            throw new StepError("страница подробностей заблокирована проверкой сайта", s);
          }
        }
        if (ownItemPage) {
          await this.verifyItemDetailPage();
          if (!(await this.itemPageOpened(loopItem, await getPageUrl("") || responseMeta.final_url || responseMeta.url || url))) {
            this.itemDetailRead.valid = false;
          }
          if (this.isT176ArticleSource() && this.itemDetailRead.valid) {
            const finalUrl = await d.url().catch(() => responseMeta.final_url || responseMeta.url || url);
            let canonicalUrl = "";
            try {
              const rawCanonical = await d.read('link[rel="canonical"]', { attr: "href", timeout: 1200 });
              const candidate = new URL(`${rawCanonical || ""}`, finalUrl);
              if (["http:", "https:"].includes(candidate.protocol) && !candidate.username && !candidate.password
                && hostAllowed(candidate.href, this.domains)) canonicalUrl = candidate.href;
            } catch { /* an absent or invalid canonical tag falls back to the verified final article URL */ }
            this.itemDetailRead.sourceUrl = canonicalUrl || finalUrl || url;
          }
        }
        const len = await d.textLength().catch(() => 2000);
        this.recordCollectionPage(url, len);
        if (pageState !== "challenge") this.pageHint = await this.loginSignal(url, len);
        await this.human.read(len);
        return;
      }
      case "feed": {
        // an RSS / Atom feed through the browser's own request context (its cookies), parsed here: no page to render
        const url = await this.resolve(template(s.url, this.vars));
        if (!hostAllowed(url, this.domains)) throw new OffDomainError(`лента вне сайтов задачи: ${url}`);
        await this.human.between();
        const requestedAt = new Date().toISOString();
        this.visit(url, { requested_at: requestedAt });
        const reddit = /^https?:\/\/(?:www\.)?reddit\.com\/r\//i.test(url);
        let rows = null;
        if (reddit && this.api.redditFeed) {
          const result = await this.api.redditFeed({ url, limit: Math.min(s.limit || 50, 100) });
          if (result?.available) {
            if (!result.ok) throw new StepError(result.error || `Reddit Data API ответил HTTP ${result.status || 0}`, s);
            rows = Array.isArray(result.items) ? result.items : [];
            this.sourceRequest(url, { requested_at: requestedAt, loaded_at: new Date().toISOString(), final_url: url, status: 200, headers: {}, cache: "unknown", source: "reddit_oauth" });
          }
        }
        if (rows === null) {
          const res = await d.request(url, { timeout: 45000, as: "text", inspectNotFound: reddit, allow: (u) => hostAllowed(u, this.domains) });
          this.sourceRequest(url, { requested_at: res.requested_at || requestedAt, loaded_at: res.loaded_at || new Date().toISOString(), final_url: res.url, status: res.status, headers: res.headers, cache: res.cache });
          if (!res.ok) {
            const notFoundAtom = reddit && res.status === 404 && /<title>\s*Not Found\s*<\/title>/i.test(String(res.body || ""));
            if (reddit && (notFoundAtom || [403, 429].includes(res.status)))
              throw new StepError(`Reddit ограничил чтение источника (HTTP ${res.status}). Источник не удалён и не отмечен исправным. Подключите Reddit API в «Настройки → Интеграции → Подключённые API» (reddit.com/prefs/apps) или запустите задание в «Моём браузере» с активной сессией Reddit; без подключения повторите позже.`, s);
            throw new StepError(`лента ${url} ответила ${res.status}`, s);
          }
          rows = parseFeed(res.body).slice(0, Math.min(s.limit || 50, 200));
        }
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
      case "back": try { await d.back({ timeout: 30000 }); this.pageDirty = false; this.pageMoved = false; } catch {} await this.human.between(); return;
      case "click": {
        if (this.submitBlocked(s) || !(await this.permitted(s))) return;
        if (s.submit) this.vars.publication_attempt_at = new Date().toISOString();
        const sel = await this.visible(s); if (sel == null) return;
        await this.captureInterruptionTargetForStep(s, sel);
        const verifiedTarget = this.interruptionTargetBaseline;
        const label = verifiedTarget ? "" : (typeof d.read === "function" ? await d.read(sel, { attr: "text", timeout: 1000 }).catch(() => "") : "");
        if (await humanConsentAction(sel, label, {}, verifiedTarget)) return;
        const formControl = await this.isFormControl(sel);
        if (this.dry && await this.submitsForm(sel, { click: true })) return this.refuse(`«${s.selector}» отправляет форму`);
        await this.dispatchInterruptionsForStep(s, { catchEligible: true, selector: sel });
        await this.human.between();
        await this.submitting(s, async () => {
          await this.prepareMinimumBid(s.confirm); await this.guardFreelancerBidPrice(s);
          const before = await this.textBeforeSubmit(s.confirm);
          if (formControl) this.pageDirty = true;
          this.pageMoved = true;
          await this.clickWithoutRetry(sel);
          if (!s.confirm) return;
          try { await this.confirmSubmit(s.confirm, s, before); }
          catch (error) {
            if (await this.retryMinimumAfterRefusal(s, sel, error)) return;
            if (!await this.retryFreelancerLengthAfterRefusal(s, sel, error)) throw error;
          }
        });
        if (s.submit) { this.submitted = true; this.lastSubmitAt = Date.now(); this.log(`отправлено: ${submitLogValue(s.selector)}`); }
        if (!s.confirm) await d.waitForLoad({ timeout: 15000 }).catch(() => {});
        await this.checkHost();
        return;
      }
      case "type": {
        const sel = await this.visible(s); if (sel == null) return;
        if (await sensitiveInputPause(sel)) return;
        await this.human.between();
        this.pageDirty = true;
        const value = template(s.text, this.vars);
        await d.type(sel, value);
        await this.rememberPublishedTextField(sel, value);
        return;
      }
      case "select": { const sel = await this.visible(s); if (sel == null) return; if (await sensitiveInputPause(sel)) return; await this.human.between(); this.pageDirty = true; await d.select(sel, template(s.value, this.vars)); return; }
      case "press": {
        if (this.submitBlocked(s) || !(await this.permitted(s))) return;
        if (s.submit) this.vars.publication_attempt_at = new Date().toISOString();
        if (this.dry && s.key === "Enter" && await d.enterSubmitsForm().catch(() => false)) return this.refuse("Enter в форме отправляет её");
        await this.human.between(); this.pageDirty = true;
        // Enter on a Freelancer bid form sends it like the button does: the same price floor first
        await this.submitting(s, async () => { if (s.submit) { await this.prepareMinimumBid(s.confirm); await this.guardFreelancerBidPrice(s); } await d.press(s.key); });
        if (s.submit) { this.submitted = true; this.lastSubmitAt = Date.now(); this.log(`отправлено клавишей ${submitLogValue(s.key)}`); }
        return;
      }
      // a probe after scrolling or clicking reads the page as it was moved to: a reload on its miss would throw that state away
      case "scroll": this.pageMoved = true; await d.scroll({ selector: s.selector ? await this.selector(s) : null, direction: s.direction || "down", times: s.times || 1 }); return;
      case "wait": await this.visible(s, (s.timeout || 15) * 1000); return; // visible() checks a test's cancel between its tries
      case "pause": await this.pauseCancellable(Number(template(s.min ?? 2, this.vars)), Number(template(s.max ?? 6, this.vars))); return;
      case "check_auth": {
        const a = s.selector ? s : this.program.auth_check;
        if (!a?.selector) return;
        const clearTransientMiss = () => { this.kept._auth_check_miss_at = null; this.vars._auth_check_miss_at = null; this.kept._auth_check_misses = null; this.vars._auth_check_misses = null; };
        const authMarkerFound = () => { clearTransientMiss(); a._reloaded = false; };
        const missingAfterReload = () => {
          const sendAt = Date.parse(`${this.vars._authenticated_send_at || ""}`);
          const priorMissAt = Date.parse(`${this.vars._auth_check_miss_at || ""}`);
          const recentSend = Number.isFinite(sendAt) && sendAt <= Date.now() && Date.now() - sendAt <= 24 * 60 * 60 * 1000;
          if (!recentSend) throw new AuthRequiredError(template(a.message || "not_logged_in: вход в аккаунт не найден", this.vars));
          // two misses ten minutes apart stopped Gloap → X for a login it never lost (12.11.2026 11:10/11:21, a deploy restarted the
          // browsers; 10.11 the same on a slow x.com): «signed out» now needs the login missing on 3 runs across at least 30 minutes
          // since the first miss. _auth_check_miss_at is the FIRST miss of the series.
          const priorOpen = Number.isFinite(priorMissAt) && priorMissAt >= sendAt && priorMissAt <= Date.now() && Date.now() - priorMissAt <= 24 * 60 * 60 * 1000;
          const misses = (priorOpen ? Math.max(1, Number(this.vars._auth_check_misses) || 1) : 0) + 1;
          if (priorOpen && misses >= AUTH_MISSES_FOR_LOGIN && Date.now() - priorMissAt >= AUTH_MISS_SPAN_MS)
            throw new AuthRequiredError(template(a.message || "not_logged_in: вход в аккаунт не найден", this.vars));
          this.kept._auth_check_miss_at = priorOpen ? new Date(priorMissAt).toISOString() : new Date().toISOString();
          this.kept._auth_check_misses = misses;
          const transient = new StepError("check_auth: страница не подтвердила вход после перезагрузки; повторим проверку в следующем запуске", s);
          transient.code = "AUTH_CHECK_TRANSIENT"; transient.retry = true;
          throw transient;
        };
        // the page draws its header after «domcontentloaded» (Facebook: the profile button a few seconds later) — one instant look
        // reported «not signed in» to a signed-in owner (24.10.2026): the expected state is awaited up to auth_check.timeout
        const want = a.present !== false, until = Date.now() + Math.min(Math.max(Number(a.timeout) || 15, 1), 60) * 1000;
        const selector = await this.selector({ selector: a.selector }, true);
        for (;;) {
          const n = selector ? await d.count(selector).catch(() => 0) : 0;
          if (want === (n > 0)) { authMarkerFound(); return; }
          if (Date.now() >= until) {
            // a closed or hung page proves nothing about the login: that is a page error, not «signed out» (07.11.2026: a tab closed
            // by hand mid-run stopped Freelancer.com for the night); one reload is tried before the task is stopped for a login
            if (typeof d.isClosed === "function" && await d.isClosed().catch(() => false)) throw new StepError("страница задания закрылась во время проверки входа", s);
            if (!a._reloaded && typeof d.reload === "function") {
              a._reloaded = true;
              // a run with nothing to publish reaches the closing check on the still-empty tab: about:blank has no login marker and a
              // reload keeps it blank, two such runs stopped X for a login while the account was signed in (10.11.2026) — the task's
              // own site is opened instead of the reload when the tab is blank or on another site
              const here = this.domains.length && typeof d.url === "function" ? await Promise.resolve().then(() => d.url()).catch(() => "") : null;
              const offSite = here !== null && (!here || here === "about:blank" || !hostAllowed(here, this.domains));
              const home = this.program.start_url && hostAllowed(this.program.start_url, this.domains) ? this.program.start_url : `https://${this.domains[0]}/`;
              const ok = offSite
                ? await d.goto(home, { timeout: 45000 }).then(() => { this.pageDirty = false; this.pageMoved = false; return true; }).catch(() => false)
                : await d.reload().then(() => true).catch(() => false);
              const again = Date.now() + Math.min(Math.max(Number(a.timeout) || 15, 1), 60) * 1000;
              for (; ok;) {
                const m = selector ? await d.count(selector).catch(() => 0) : 0;
                if (want === (m > 0)) { authMarkerFound(); return; }
                if (Date.now() >= again) break;
                await this.human.wait(Math.min(500, again - Date.now()));
              }
            }
            missingAfterReload();
          }
          await this.human.wait(Math.min(500, until - Date.now()));
        }
      }
      case "extract_list": {
        const cap = Math.min(s.limit || 20, 100, this.itemCap || 100);
        const account = s.instagram_account ? template(s.instagram_account, this.vars) : "";
        let rows = account
          ? await d.page.evaluate(collectInstagramProfileReelsInPage, { account, limit: cap })
          : await d.extractList({ item: template(s.item, this.vars), fields: s.fields, limit: cap });
        if (this.blockTest) rows = rows.slice(0, cap);
        if (s.video_idea_audience) {
          for (const row of rows.slice(0, 100)) {
            const url = `${row?.url || ""}`.trim();
            if (!url) continue;
            const result = await collectVideoIdeaFollowers(d, url, s.video_idea_audience, async (target) => {
              if (!hostAllowed(target, this.domains)) throw new FatalError(`video-idea follower reader rejected a page outside task domains: ${target}`);
              this.visit(target);
              await this.human.between();
              return d.goto(target, { timeout: 45000 });
            });
            if (result.auth_required) throw new StopRun("login", `${s.video_idea_audience === "instagram" ? "Instagram" : "TikTok"}: для чтения аудитории нужен вход в аккаунт.`);
            if (Number.isSafeInteger(result.followers) && result.followers >= 0) row.followers = result.followers;
          }
        }
        this.cleanFields(rows, s.fields);
        const keyField = s.key || "url";
        for (const row of rows) {
          const groupKey = facebookGroupKey(row[keyField] || row.url);
          row.key = groupKey ? this.facebookGroupItemKey(groupKey) : keyOf(row, keyField);
          row._source_complete = false;
        }
        if (account && s.video_idea_account) this.instagramReelReads.push({ account, urls: rows.map((row) => row.url).filter(Boolean) });
        const found = rows.length;
        rows = this.excluded(rows, s);
        // A try block is the program's explicit boundary for an optional source. Its empty result is an observation for
        // the report, not a reason to fail the whole task; an explicitly optional extractor has the same contract.
        const emptyIsObservation = !!s.optional || this.stack.some((frame) => frame?.k === "try");
        if (s.enrich_full_card && this.blockTest) {
          const listingUrl = await getPageUrl("");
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
          (this.extractIssues ||= []).push(`extract_list «${s.item}»: ${rows.length ? `в ${emptyRows} из ${rows.length} карточек пусты поля ${names.join(", ")} или ключ ${s.key || "url"}` : "карточек не найдено"}${emptyIsObservation ? " — пустой результат оставлен как наблюдение" : ""}${sample ? `; HTML первой карточки: ${sample}` : ""}`);
        }
        // «Ошибка, если карточек меньше» (19.10.2026): the page is known to have cards, so fewer found means the site changed —
        // the run fails, the core hands the task to the AI to repair and tells the client only when it cannot (before exclusions)
        const minItems = Number(s.min_items) || 0;
        if (minItems > 0 && found < minItems && !emptyIsObservation && !this.dry && !this.explore) {
          const sample = await d.outerHtml(template(s.item, this.vars)).catch(() => "");
          throw new StepError(`собрано ${found} карточек «${s.item}», ожидалось не меньше ${minItems}: похоже, вёрстка сайта изменилась (${await getPageUrl("")})${sample ? `; HTML первой карточки: ${sample}` : ""}`, s);
        }
        // with the setting on, cards whose fields came back empty are a broken field selector just as much as missing cards
        if (minItems > 0 && rows.length && emptyRows > rows.length / 2 && !emptyIsObservation && !this.dry && !this.explore) {
          const sample = await d.outerHtml(template(s.item, this.vars)).catch(() => "");
          throw new StepError(`в ${emptyRows} из ${rows.length} карточек «${s.item}» пусты поля ${names.join(", ")} или ключ ${s.key || "url"}: похоже, вёрстка карточки изменилась${sample ? `; HTML первой карточки: ${sample}` : ""}`, s);
        }
        if (minItems > 0 && found < minItems) (this.extractIssues ||= []).push(`extract_list «${s.item}»: собрано ${found}, а шаг ждёт не меньше ${minItems}${emptyIsObservation ? " — пустой результат оставлен как наблюдение" : ""}`);
        this.vars[s.into || "items"] = rows;
        this.read(rows, s.into || "items");
        this.log(`собрано ${rows.length} элементов`);
        if (!found) { await this.challengeSignal(); this.loginHint(s); }
        return;
      }
      case "reload": await this.human.between(); await d.reload({ timeout: 45000 }); this.pageDirty = false; this.pageMoved = false; return;
      case "page_state": {
        let st = await d.pageState().catch(() => "unavailable");
        const pageUrl = await d.url().catch(() => "");
        if (st === "login") {
          const metaSite = /(?:^|\.)instagram\.com\//i.test(pageUrl) ? "Instagram"
            : /(?:^|\.)threads\.(?:net|com)\//i.test(pageUrl) ? "Threads"
              : /(?:^|\.)facebook\.com\//i.test(pageUrl) ? "Facebook" : null;
          if (metaSite) throw new StopRun("login", `${metaSite} вышел из аккаунта — войдите на рабочем столе сотрудника.`);
        }
        // Login walls and human challenges pause the client-browser run in place. The user completes them on the page;
        // credentials and one-time codes stay on the page and are never sent through the panel chat.
        if (["login", "challenge"].includes(st) && typeof this.api.awaitUser === "function" && !this.dry && !this.explore && !this.blockTest) {
          const deadline = Date.now() + 15 * 60 * 1000;
          while (["login", "challenge"].includes(st) && Date.now() < deadline) {
            const answer = await this.api.awaitUser({ message: st === "login" ? "Войдите на сайт в открытой вкладке задания. Пароль и коды вводите только на странице." : "Пройдите проверку на странице (например, CAPTCHA или 2FA). Пароли и коды вводите только на странице.",
              expect: "done", timeout: Math.max(1, Math.ceil((deadline - Date.now()) / 60000)), reason: st, step: this.currentStep, url: pageUrl });
            if (answer?.status === "aborted") this.checkStop();
            if (answer?.status === "timeout" || answer?.action === "not_ok") throw new AuthRequiredError("Вход или проверка не завершены за 15 минут.");
            st = await d.pageState().catch(() => "unavailable");
          }
        }
        this.vars[s.into || "state"] = st; this.log(`состояние страницы: ${st}`);
        return;
      }
      case "stripe_setup": {
        if (this.dry || this.explore || this.blockTest || this.job.params?.setup_master !== "stripe" || this.place !== "client_browser")
          throw new FatalError("stripe_setup разрешён только для запущенного мастера Stripe в браузере клиента");
        if (typeof d.stripeSetup !== "function" || typeof this.api?.stripeSecretTransfer !== "function")
          throw new FatalError("расширение не поддерживает прямое сохранение ключа Stripe");
        const result = await d.stripeSetup({ transfer: this.api.stripeSecretTransfer, awaitUser: (request) => this.api.awaitUser(request),
          reportDeviation: this.api.stripeSetupDeviation });
        if (!result?.saved) throw new StepError("Ключ Stripe не сохранён в хранилище компании.", s);
        const permissions = result.permissions || {};
        if (permissions.ok !== true) {
          const missing = Array.isArray(permissions.missing) ? permissions.missing.join(", ") : "не подтверждены";
          throw new StepError(`Ключ сохранён, но Stripe не подтвердил права: ${missing}.`, s);
        }
        this.log("Ключ Stripe сохранён, права webhook и чтения каталога подтверждены.", { permissions: permissions.checks || {} });
        return;
      }
      case "await_user": {
        const stepPath = `${s?._template?.step_path || s?._p || this.runtimeStepPath()}`;
        const resumedAnswer = this.job.resume?.question_answer;
        if (resumedAnswer?.step_path === stepPath) {
          setPath(this.vars, resumedAnswer.into || s.into || "owner_answer", resumedAnswer.value ?? "");
          this.log("получен ответ клиента; задание продолжено");
          return;
        }
        if (this.placeOf(s) !== "client_browser") {
          if (this.dry || this.explore || this.blockTest) { this.log("проверка: вопрос клиенту записан как действие, без ожидания ответа"); return; }
          const message = template(s.message, this.vars).slice(0, 1000);
          const options = Array.isArray(s.options) ? s.options.map((value) => template(String(value), this.vars).slice(0, 120)) : [];
          const state = this.handoverState({ where: this.place || this.defPlace, op: "await_user", path: this.stack.map((frame) => ({ ...frame, ...(frame.loop ? { empty: frame.loop.empty, loop: undefined } : {}), ...(frame.jumps ? { jumps: { ...frame.jumps } } : {}) })) });
          throw new OwnerQuestion({ question: message, options, answerType: s.expect || "done", into: s.into || "owner_answer", stepPath, path: state.path, state: state.state });
        }
        if (typeof this.api.awaitUser !== "function") throw new FatalError("await_user поддерживается только в браузере клиента");
        const message = template(s.message, this.vars).slice(0, 1000);
        const highlight = s.highlight ? template(s.highlight, this.vars).slice(0, 500) : "";
        const options = Array.isArray(s.options) ? s.options.map((value) => template(String(value), this.vars).slice(0, 120)) : [];
        const deadline = Date.now() + Math.max(1, Number(s.timeout) || 15) * 60 * 1000;
        let answer;
        for (let attempt = 0; attempt < 3; attempt++) {
          const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 60000));
          answer = await this.api.awaitUser({ message, highlight, expect: s.expect || "done", options, timeout: remaining,
            step: this.currentStep, url: await d.url().catch(() => "") });
          if (answer?.owner_turn) this.vars.owner_turn = answer.owner_turn;
          const decision = answer?.decision;
          if (decision?.decision === "continue") { answer = { action: "done", value: true }; break; }
          if (decision?.decision === "retry_step" && attempt < 2 && Date.now() < deadline) continue;
          if (decision?.decision === "skip_item") throw new SkipItem();
          if (decision?.decision === "stop") throw new StopRun("error", template(decision.reason || "Остановлено по решению личности", this.vars));
          if (decision?.decision === "set_variable") { setPath(this.vars, String(decision.name), decision.value); answer = { action: "done", value: true }; break; }
          if (answer?.status === "aborted") this.checkStop();
          if (answer?.status === "timeout" || answer?.action === "not_ok") {
            const fail = s.on_fail || { mode: "stop", reason: "Человек не смог выполнить шаг" };
            if (fail.mode === "skip_item") throw new SkipItem();
            if (fail.mode === "retry" && attempt < 2 && Date.now() < deadline) continue;
            throw new StopRun("error", template(fail.reason || "Ожидание действия человека завершилось без результата", this.vars));
          }
          break;
        }
        const value = answer?.value ?? (answer?.action === "done" ? true : "");
        if (s.into) setPath(this.vars, s.into, value);
        this.log("получен ответ человека; задание продолжено");
        return;
      }
      case "ask_owner": {
        const stepPath = `${s?._template?.step_path || s?._p || this.runtimeStepPath()}`;
        const resumedAnswer = this.job.resume?.question_answer;
        if (resumedAnswer?.step_path === stepPath) {
          setPath(this.vars, resumedAnswer.into || s.into || "owner_answer", resumedAnswer.value ?? "");
          this.log("получен ответ клиента; задание продолжено");
          return;
        }
        if (this.dry || this.explore || this.blockTest) { this.log("проверка: вопрос клиенту записан как действие, без ожидания ответа"); return; }
        const question = template(s.question, this.vars).slice(0, 2000);
        const options = Array.isArray(s.options) ? s.options.map((value) => template(String(value), this.vars).slice(0, 160)) : [];
        const state = this.handoverState({ where: this.place || this.defPlace, op: "ask_owner", path: this.stack.map((frame) => ({ ...frame, ...(frame.loop ? { empty: frame.loop.empty, loop: undefined } : {}), ...(frame.jumps ? { jumps: { ...frame.jumps } } : {}) })) });
        throw new OwnerQuestion({ question, options, answerType: options.length ? "choice" : "text", into: s.into || "owner_answer", stepPath, path: state.path, state: state.state });
      }
      case "auth_check": {
        const into = s.into || "auth_state";
        const state = await d.pageState().catch(() => "unavailable");
        if (["unavailable", "empty"].includes(state)) {
          this.vars[into] = "site_unavailable";
          if (s.required) { const e = new StepError("auth_check: сайт недоступен или состояние не удалось определить", s); e.retry = true; throw e; }
          return;
        }
        const login = await this.selector({ selector: s.login_selector || "" }, true);
        const loginCount = login ? await d.count(login).catch(() => 0) : 0;
        const loginVisible = loginCount > 0 && (typeof d.isVisible !== "function" || await d.isVisible(login).catch(() => false));
        if (loginVisible) { this.vars[into] = "login_required"; return; }
        const marker = await this.selector({ selector: s.auth_selector || "" }, true);
        const markerCount = marker ? await d.count(marker).catch(() => 0) : 0;
        const markerVisible = markerCount > 0 && (typeof d.isVisible !== "function" || await d.isVisible(marker).catch(() => false));
        this.vars[into] = markerVisible ? "ok" : "uncertain";
        if (s.required && this.vars[into] !== "ok") {
          const e = new StepError(`auth_check: ${this.vars[into]}`, s); e.retry = this.vars[into] === "uncertain" || this.vars[into] === "site_unavailable"; e.code = this.vars[into] === "login_required" ? "AUTH_REQUIRED" : "AUTH_CHECK_UNCERTAIN"; throw e;
        }
        return;
      }
      case "site_lookup": {
        const field = await this.selector({ selector: s.selector || "" }, true);
        if (!field || !(await d.count(field).catch(() => 0))) throw new StepError(`site_lookup: selector not found (${s.selector || "field selector is empty"})`, s);
        const raw = typeof s.variants === "string" ? template(s.variants, this.vars) : s.variants;
        let variants = Array.isArray(raw) ? raw : [];
        if (!variants.length && typeof raw === "string") { try { variants = JSON.parse(raw); } catch { variants = [raw]; } }
        variants = [...new Set(variants.map((v) => template(String(v), this.vars).trim()).filter(Boolean))].slice(0, 30);
        if (!variants.length) throw new StepError("site_lookup: no search variants were provided", s);
        let matched = null;
        for (const value of variants) {
          await this.human.between();
          await d.setValue(field, value);
          await this.pauseCancellable(0.4, 1.2);
          const optionsSel = await this.selector({ selector: s.options_selector || "" }, true);
          if (!optionsSel) continue;
          const exactPattern = `^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
          const index = await d.findByText(optionsSel, { pattern: exactPattern, flags: "iu" }).catch(() => -1);
          if (index < 0) continue;
          const id = await d.read(optionsSel, { attr: s.value_attr || "data-id", timeout: 1200, nth: index }).catch(() => "");
          if (!`${id || ""}`.trim()) throw new StepError(`site_lookup: matched option has no ${s.value_attr || "data-id"} identifier`, s);
          if (s.select_option) { await this.human.between(); await d.click(optionsSel, { nth: index }); }
          matched = { value, id: `${id}`.trim() };
          break;
        }
        if (!matched) throw new StepError(`site_lookup: selector not found or no autocomplete match (${s.options_selector || "options selector is empty"})`, s);
        this.vars[s.into || "lookup"] = matched;
        return;
      }
      case "crewell_search": {
        const parse = (value, fallback) => { try { const parsed = typeof value === "string" ? JSON.parse(template(value, this.vars) || "null") : value; return parsed ?? fallback; } catch { return fallback; } };
        const source = `${template(s.source, this.vars) || "crewell"}`;
        const siteHost = `${template(s.site_host, this.vars) || "crewell.net"}`.toLowerCase();
        const siteHosts = `${template(s.site_hosts, this.vars) || siteHost}`.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
        const siteUrl = (value) => { try { return siteHosts.includes(new URL(value, `https://${siteHost}/`).hostname.toLowerCase()); } catch { return false; } };
        const explicitContinuation = parse(s.continuation_point, {});
        const savedContinuation = this.vars.crewell_continuation;
        const continuation = savedContinuation && Object.keys(savedContinuation).length ? savedContinuation : (explicitContinuation || {});
        const criteria = parse(s.task_criteria, {});
        if (typeof s.task_criteria === "string" && s.task_criteria.trim() && (!criteria || typeof criteria !== "object")) {
          (this.warnings ||= []).push("Crewell task_criteria is unmapped; results need manual review");
        }
        const known = parse(s.known_profiles, []), excluded = new Set((parse(s.excluded_urls, []) || []).map((u) => `${u}`.replace(/\/$/, "")));
        const plan = parse(s.search_plan, []), topup = Array.isArray(plan) && plan.some((x) => x?.pass === "topup" || x?.type === "topup");
        const baseLimit = Math.max(1, Math.min(80, Number(s.resume_limit) || 80));
        const target = Math.min(80, baseLimit + (topup ? 15 : 0));
        let viewed = Math.max(0, Number(continuation.viewed_count) || 0), pageUrl = continuation.next_url || template(s.search_url, this.vars), status = "ok", reason = "";
        const startingViewed = viewed;
        const diagnostics = { final_url: `${pageUrl || ""}`, page_kind: "unknown", row_selector: `${template(s.row_selector || "", this.vars)}`.trim(), rows_matched_page_1: 0, cards_matched: 0,
          chosen_rank: null, chosen_type: null, pages_read: 0, profiles_viewed: 0, profiles_skipped: 0, skipped_reasons: {} };
        const pendingSkipped = Array.isArray(this.vars.crewell_pending_skipped) ? this.vars.crewell_pending_skipped.slice(-500) : [];
        const counters = { viewed: 0, imported: 0, skipped: 0, files: 0 };
        let profileSkipped = 0;
        const waitRetry = async (retryAfter, attempt) => {
          const raw = `${retryAfter ?? ""}`.trim(), parsed = raw ? Number(raw) : NaN;
          const dateDelay = Number.isNaN(parsed) ? Date.parse(raw || "") - Date.now() : parsed * 1000;
          const delay = Number.isFinite(dateDelay) && dateDelay >= 0 ? dateDelay : [1000, 3000, 8000][attempt] || 8000;
          await new Promise((resolve) => setTimeout(resolve, Math.min(60000, Math.max(250, delay))));
        };
        const retryAfterOf = (headers) => Object.entries(headers || {}).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
        const postGloap = async (endpoint, body, attempts = 4) => {
          const url = endpoint === "page" ? template(s.gloap_import_page_url, this.vars) : endpoint === "file" ? template(s.gloap_import_file_url, this.vars) : template(s.gloap_run_webhook_url, this.vars);
          for (let attempt = 0; attempt < attempts; attempt++) {
            await this.apiRequest({ op: "api", method: "POST", url, headers: { "Content-Type": "application/json", Authorization: "Bearer {{secret.GLOAP_IMPORT_TOKEN}}" }, body: jsonText(body), body_raw: true, timeout: 60, return_statuses: [413, 429], capture_response: true, into: "gloap_post_result" }, [...this.domains, "gloap.net"]);
            const result = this.vars.gloap_post_result || {};
            if (result.status === 429 && attempt + 1 < attempts) { await waitRetry(retryAfterOf(result.headers), attempt); continue; }
            // Gloap's NoHackMe firewall answers 200 with its own non-JSON page and drops the request: a 2xx counts only with JSON ok:true
            if (result.status >= 200 && result.status < 300) {
              let parsed = null; try { parsed = JSON.parse(result.body || ""); } catch {}
              if (!parsed || typeof parsed !== "object" || parsed.ok === false) return { ...result, status: 502, firewall_or_bad_reply: true };
            }
            return result;
          }
          return { status: 429 };
        };
        const skip = (url, skipReason, profile = true) => { pendingSkipped.push({ url: `${url || pageUrl}`, skip_reason: `${skipReason}` }); counters.skipped++; if (profile) { profileSkipped++; diagnostics.profiles_skipped++; diagnostics.skipped_reasons[skipReason] = (diagnostics.skipped_reasons[skipReason] || 0) + 1; } };
        const importPage = async (url, html = "", links = [], summary = {}, listingUrl = pageUrl) => {
          const skipped = pendingSkipped.splice(0, 100);
          // page HTML goes base64 (Gloap decodes html_b64, 0ce0e6bdc7): «<script», «javascript:» in plain text trip the firewall
          const payload = { vacancy_id: template(s.vacancy_id, this.vars), owner_uid: template(s.owner_uid, this.vars) || `${this.job?.params?.owner_uid || ""}`, source, url, html_b64: utf8ToBase64(`${html || ""}`), links: Array.isArray(links) ? links : [], fetched_at: new Date().toISOString(), task_ref: template(s.task_ref, this.vars), summary: { position: summary.position || "", citizenship: summary.citizenship || "", available_from: summary.available_from || "", last_contract_date: summary.last_contract_date || "" }, skipped };
          let result = await postGloap("page", payload);
          if (result.status === 413 && html) { skip(url, "too_large"); result = await postGloap("page", { ...payload, url: listingUrl, html_b64: "", links: [], skipped: [...skipped, ...pendingSkipped.splice(0, 100)] }); }
          if (result.status >= 200 && result.status < 300) counters.imported++;
          else if (result.status === 413) { pendingSkipped.unshift(...skipped); skip(url, "too_large"); }
          else if (result.status === 429) { pendingSkipped.unshift(...skipped); const e = new Error("Gloap page import throttled; retry later"); e.code = "ENVIRONMENT"; throw e; }
          else if (result.status < 200 || result.status >= 300) throw new Error(`Gloap page import rejected with HTTP ${result.status}`);
          return result;
        };
        const sendStatus = async (finalStatus, detail = "") => {
          for (let batch = 0; pendingSkipped.length && batch < 50; batch++) {
            try { await importPage(pageUrl, "", [], {}); }
            catch (e) { finalStatus = "retry"; detail ||= e?.message || "Gloap skip import failed"; break; }
          }
          this.kept.crewell_status = finalStatus;
          this.kept.crewell_counters = counters;
          diagnostics.final_url = await getPageUrl(diagnostics.final_url || pageUrl);
          diagnostics.profiles_viewed = Math.max(0, viewed - startingViewed);
          diagnostics.profiles_skipped = profileSkipped;
          this.log(`Crewell: ${status}; page=${diagnostics.page_kind}; url=${diagnostics.final_url}; rows=${diagnostics.rows_matched_page_1}; cards=${diagnostics.cards_matched}; pages=${diagnostics.pages_read}; viewed=${diagnostics.profiles_viewed}; skipped=${diagnostics.profiles_skipped}`);
          this.kept.crewell_diagnostics = diagnostics;
          this.vars.crewell_diagnostics = diagnostics;
          if (this.vars[s.into || "crewell_result"]) {
            this.vars[s.into || "crewell_result"].status = finalStatus;
            if (detail) this.vars[s.into || "crewell_result"].reason = detail;
          }
          if (!s.gloap_run_webhook_url) return;
          const runBody = { task_id: Number(this.job?.task_id || 0), task_ref: template(s.task_ref, this.vars), run_id: Number(this.job?.run_id || 0), status: finalStatus, counters, detail: diagnostics, continuation_point: this.vars.crewell_continuation || { ...continuation, next_url: pageUrl, viewed_count: viewed, resume_limit: target }, finished_at: new Date().toISOString(), ...(detail ? { error: `${detail}`.slice(0, 500) } : {}) };
          for (let attempt = 0; attempt < 4; attempt++) {
            try { const result = await postGloap("webhook", runBody, 1); if (result.status >= 200 && result.status < 300) break; }
            catch (e) { this.log(`Gloap run webhook attempt ${attempt + 1} failed: ${e?.message || e}`); }
            if (attempt < 3) await waitRetry(retryAfterOf(this.vars.gloap_post_result?.headers), attempt);
          }
        };
        const firstSelector = (selector) => selector ? `${selector}`.trim() : "";
        const urlKey = (u) => `${u || ""}`.replace(/\/$/, "");
        const norm = (v) => `${v ?? ""}`.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase();
        const dateValue = (v) => { const m = `${v || ""}`.match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b|\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/); if (!m) return ""; return m[1] ? `${m[1]}-${m[2].padStart(2,"0")}-${m[3].padStart(2,"0")}` : `${m[6]}-${m[5].padStart(2,"0")}-${m[4].padStart(2,"0")}`; };
        const criteriaList = (...values) => values.flatMap((v) => Array.isArray(v) ? v : v ? [`${v}`.split(/[,;|]/)] : []).flat().map(norm).filter(Boolean);
        const matchesAny = (actual, expected) => !expected.length || expected.some((x) => norm(actual).includes(x) || x.includes(norm(actual)));
        const crewellStartUrl = template(s.search_url, this.vars);
        const checkpointData = (url, listingUrl = pageUrl) => { const { pending_url: _pending, ...cursor } = continuation; return { ...cursor, page_url: listingUrl, last_url: url, next_url: pageUrl, viewed_count: viewed + 1, resume_limit: target }; };
        const checkpoint = (url, listingUrl = pageUrl) => {
          viewed++; continuation.last_url = url; continuation.viewed_count = viewed;
          const { pending_url: _pending, ...cursor } = continuation;
          this.vars.crewell_continuation = { ...cursor, page_url: listingUrl, last_url: url, next_url: pageUrl, viewed_count: viewed, resume_limit: target };
          this.kept.crewell_continuation = this.vars.crewell_continuation;
          this.log(`Crewell continuation saved after card ${viewed}/${target}`);
        };
        const selectors = {
          url: { selector: firstSelector(s.card_link_selector), attr: "href" }, name: { selector: firstSelector(s.name_selector || "[data-name]"), attr: "text" }, text: { selector: ":self", attr: "text" },
          rank: { selector: firstSelector(s.rank_row_selector), attr: "text" }, type: { selector: firstSelector(s.type_selector), attr: "text" },
          citizenship: { selector: firstSelector(s.citizenship_selector), attr: "text" },
          last_contract_date: { selector: firstSelector(s.row_contract_date_selector), attr: "text" },
        };
        try {
          for (const key of ["row_selector", "card_link_selector"]) {
            if (!`${template(s[key] ?? "", this.vars)}`.trim()) throw new Error(`Crewell: пустой селектор ${key} в шаге — задание получило неполный шаг`);
          }
          // a continuation resumes only a dictionary-filtered search; a run that failed on the dictionary left next_url = the bare
          // /en/seafarers/ page, and the retry walked the whole unfiltered base (202 rows criteria_mismatch, Gloap «Oiler», 20.11.2026)
          if (source === "crewell" && s.dictionary_search === true && !/[?&]pos(?:%5B%5D|\[\])=/i.test(`${continuation.next_url || ""}`)) {
            const navigation = await d.goto(crewellStartUrl, { timeout: 45000 });
            if (navigation?.status >= 400) throw new StepError(`Crewell search start returned HTTP ${navigation.status}`, s);
            const rootSearchPath = await d.read('[x-data="seamanSearch()"]', { attr: "data-search-url", timeout: 5000 }).catch(() => "");
            const searchRoot = rootSearchPath ? new URL(rootSearchPath, crewellStartUrl).toString() : crewellStartUrl;
            const firstCriterion = (...values) => {
              for (const value of values) {
                const first = Array.isArray(value) ? value[0] : typeof value === "string" ? value.split(/[,;|]/)[0] : "";
                if (`${first ?? ""}`.trim()) return `${first}`.trim();
              }
              return "";
            };
            const positionName = firstCriterion(criteria.rank);
            const vesselName = firstCriterion(criteria.type, criteria.vessel_type, criteria.vessel_types);
            if (!positionName) diagnostics.chosen_rank = { status: "not_found", name: null, nearest: [] };
            if (!vesselName) diagnostics.chosen_type = { status: "not_found", name: null, nearest: [] };
            if (!positionName || !vesselName) this.log(`Crewell dictionary criteria: rank=${positionName || "not_found"}; type=${vesselName || "not_found"}`);
            if (!positionName || !vesselName) throw new StepError("Crewell search criteria must include rank[0] and type[0] (or vessel_type[0])", s);
            if (typeof d.pageFetchJson !== "function") throw new FatalError("page_fetch_json is not supported by this browser driver; update the runtime/extension");
            const [positions, vesselTypes] = await Promise.all([
              d.pageFetchJson(new URL(CREWELL_POSITION_DICTIONARY, crewellStartUrl).toString()),
              d.pageFetchJson(new URL(CREWELL_VESSEL_DICTIONARY, crewellStartUrl).toString()),
            ]);
            diagnostics.dictionary_sizes = { positions: flattenCrewellDictionary(positions?.items ?? positions).length, vessel_types: flattenCrewellDictionary(vesselTypes?.items ?? vesselTypes).length };
            const positionMatch = matchCrewellDictionary(positions?.items ?? positions, positionName, Array.isArray(criteria.rank_synonyms) ? criteria.rank_synonyms : []);
            diagnostics.chosen_rank = positionMatch.match ? { name: positionMatch.match.title, dictionary_id: positionMatch.match.item_id } : { status: "not_found", name: positionName, nearest: positionMatch.closest };
            const vesselMatch = matchCrewellDictionary(vesselTypes?.items ?? vesselTypes, vesselName);
            diagnostics.chosen_type = vesselMatch.match ? { name: vesselMatch.match.title, dictionary_id: vesselMatch.match.item_id } : { status: "not_found", name: vesselName, nearest: vesselMatch.closest };
            const describe = (match, requested) => match.match ? `${match.match.title} (#${match.match.item_id})` : `not_found «${requested}», nearest: ${match.closest.join(", ") || "none returned"}`;
            this.log(`Crewell dictionaries: rank=${describe(positionMatch, positionName)}; type=${describe(vesselMatch, vesselName)}`);
            if (!positionMatch.match) throw new StepError(`Crewell position «${positionName}» was not found. Closest titles: ${positionMatch.closest.join(", ") || "none returned"}`, s);
            if (!vesselMatch.match) throw new StepError(`Crewell vessel type «${vesselName}» was not found. Closest titles: ${vesselMatch.closest.join(", ") || "none returned"}`, s);
            const dwtPlan = Array.isArray(plan) ? plan.find((item) => item?.dwt_min != null || item?.dwt_max != null) || {} : (plan || {});
            pageUrl = buildCrewellSearchUrl(searchRoot, positionMatch.match.item_id, vesselMatch.match.item_id, dwtPlan);
          }
          const navigation = await d.goto(pageUrl, { timeout: 45000 });
          let state = await d.pageState().catch(() => "unavailable");
          diagnostics.final_url = await getPageUrl(pageUrl);
          const firstPageText = `${await d.pageText?.().catch(() => "") || ""}`.slice(0, 12000);
          diagnostics.page_kind = classifyCrewellPage({ state, text: firstPageText });
          if (navigation?.status === 403) { status = "blocked"; reason = "http_403"; }
          else if (navigation?.status === 429) { status = "retry"; reason = "http_429"; }
          else if (diagnostics.page_kind === "login") { status = "auth_required"; reason = "auth_required"; }
          else if (["challenge"].includes(state)) { status = "captcha"; reason = "captcha_detected"; }
          else if (state === "unavailable") { status = "retry"; reason = "site_unavailable"; }
          else {
          for (let pageIndex = 0; pageIndex < 20 && status === "ok"; pageIndex++) {
            if (pageIndex > 0) {
              const pageNavigation = await d.goto(pageUrl, { timeout: 45000 });
              state = await d.pageState().catch(() => "unavailable");
              diagnostics.final_url = await getPageUrl(pageUrl);
              const pageText = `${await d.pageText?.().catch(() => "") || ""}`.slice(0, 12000);
              diagnostics.page_kind = classifyCrewellPage({ state, text: pageText });
              if (pageNavigation?.status >= 400) { status = pageNavigation.status === 429 ? "retry" : "blocked"; reason = `http_${pageNavigation.status}`; break; }
              if (diagnostics.page_kind === "login") { status = "auth_required"; reason = "auth_required"; break; }
              if (diagnostics.page_kind === "captcha") { status = "captcha"; reason = "captcha_detected"; break; }
              if (state === "unavailable") { status = "retry"; reason = "site_unavailable"; break; }
            }
            const rankField = firstSelector(s.rank_selector);
            if (rankField && await d.count(rankField).catch(() => 0)) {
              const variants = parse(s.rank_variants, []);
              let matchedRank = false;
              for (const value of (Array.isArray(variants) ? variants : [variants])) {
                await d.setValue(rankField, `${value}`);
                const options = firstSelector(s.rank_options_selector);
                if (!options || !(await d.count(options).catch(() => 0))) continue;
                const exact = `^${`${value}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
                const index = await d.findByText(options, { pattern: exact, flags: "iu" }).catch(() => -1);
                if (index < 0) continue;
                await d.click(options, { nth: index }); matchedRank = true; break;
              }
              if (!matchedRank) (this.warnings ||= []).push("Crewell rank selector/autocomplete has no exact synonym match; manual review required");
            }
            if (diagnostics.page_kind !== "empty_filter") await this.pauseCancellable(18, 45);
            let rows = await d.extractList({ item: firstSelector(s.row_selector), fields: selectors, limit: Math.min(100, Math.max(1, target - viewed + 15)) });
            const listingUrl = await getPageUrl(pageUrl);
            diagnostics.pages_read++;
            if (diagnostics.pages_read === 1) {
              diagnostics.rows_matched_page_1 = rows.length;
              diagnostics.cards_matched = typeof d.count === "function" ? await d.count(firstSelector(s.card_link_selector)).catch(() => rows.filter((row) => row.url || row.href).length) : rows.filter((row) => row.url || row.href).length;
            }
            const currentPageText = pageIndex === 0 ? firstPageText : `${await d.pageText?.().catch(() => "") || ""}`.slice(0, 12000);
            diagnostics.page_kind = classifyCrewellPage({ state, text: currentPageText, rows: rows.length });
            const cardCount = pageIndex === 0 ? diagnostics.cards_matched : rows.filter((row) => row.url || row.href).length;
            this.log(`Crewell page ${diagnostics.pages_read}: page=${diagnostics.page_kind}, rows=${rows.length}, cards=${cardCount}, url=${listingUrl}`);
            if (rows.length === 0 && diagnostics.page_kind !== "empty_filter") {
              status = "error";
              reason = `Crewell: на странице результатов не найдено строк (селектор ${diagnostics.row_selector}), страница: ${listingUrl}`;
              throw new StepError(reason, s);
            }
            const nextSelector = firstSelector(s.next_url_selector || (source === "crewell" ? CREWELL_NEXT_PAGE_SELECTOR : ""));
            let nextHref = "";
            if (nextSelector && source === "crewell") {
              const pageLinks = await d.extractList({ item: nextSelector, fields: { href: { selector: ":self", attr: "href" } }, limit: 100 }).catch(() => []);
              nextHref = nextCrewellPageHref(pageLinks, listingUrl);
            } else if (nextSelector) nextHref = await d.read(nextSelector, { attr: "href" }).catch(() => "");
            let passedContinuation = continuation.page_url !== listingUrl || !continuation.last_url;
            if (nextHref && siteUrl(nextHref)) { pageUrl = new URL(nextHref, listingUrl).toString(); continuation.listing_url = listingUrl; }
            const wantedRank = criteriaList(criteria.rank, criteria.ranks, criteria.rank_synonyms), wantedType = criteriaList(criteria.type, criteria.vessel_type, criteria.vessel_types, criteria.vessel_type_synonyms), wantedCitizenship = criteriaList(criteria.citizenship, criteria.citizenship_list, criteria.citizenship_synonyms);
            for (const row of rows) {
              if (!passedContinuation) {
                if (urlKey(row.url || row.href) === urlKey(continuation.last_url)) passedContinuation = true;
                continue;
              }
              if (viewed >= target) break;
              const url = row.url || row.href || ""; let skipReason = "";
              if (!url || !siteUrl(url) || (source === "crewell" && s.dictionary_search === true && (() => { try { const parsed = new URL(url, listingUrl); return parsed.searchParams.has("action") || /\/ajax\//i.test(parsed.pathname) || !/^\/en\/seafarers\/\d+\/?$/.test(parsed.pathname); } catch { return true; } })())) skipReason = "invalid_profile_url";
              else if (excluded.has(urlKey(url))) skipReason = "excluded_url";
              else if (!matchesAny(row.rank || row.text, wantedRank) || !matchesAny(row.type || row.text, wantedType) || (`${row.citizenship || ""}`.trim() !== "" && !matchesAny(row.citizenship, wantedCitizenship))) skipReason = "criteria_mismatch";   // a row without a readable citizenship is decided on the profile card (Crewell rows have none: task 389 skipped all 400, 16.11.2026)
              const contractDate = dateValue(row.last_contract_date);
              if (!skipReason && s.last_contract_cutoff_date && contractDate && contractDate < `${s.last_contract_cutoff_date}`) skipReason = "last_contract_cutoff";
              const knownProfile = (Array.isArray(known) ? known : []).find((x) => (x?.url && urlKey(x.url) === urlKey(url)) || (x?.name && norm(x.name) === norm(row.name)));
              const knownDate = dateValue(knownProfile?.last_contract_date);
              if (!skipReason && knownProfile && (!contractDate || !knownDate || contractDate <= knownDate)) skipReason = "known_on_gloap";
              if (skipReason) { skip(url, skipReason); continue; }
              const prior = await getPageUrl("");
              await d.newTab();
              let cardOkay = false;
              try {
                let profileRetryUsed = false;
                const retryProfilePage = async (cause) => {
                  if (profileRetryUsed) return false;
                  profileRetryUsed = true;
                  this.log(`Crewell: повторно открываю анкету ${url} (${cause})`);
                  await this.pauseCancellable(20, 45);
                  try { await d.goto(url, { timeout: 45000 }); }
                  catch (e) {
                    const message = `${e?.message || e || ""}`;
                    if (!/(timeout|timed out|net::ERR|ECONNRESET|connection reset|temporarily unavailable)/i.test(message)) throw e;
                    return false;
                  }
                  return true;
                };
                try { await d.goto(url, { timeout: 45000 }); }
                catch (e) {
                  const message = `${e?.message || e || ""}`;
                  if (!/(timeout|timed out|net::ERR|ECONNRESET|connection reset|temporarily unavailable)/i.test(message)) throw e;
                  if (!await retryProfilePage("transient_navigation_error")) {
                    skip(url, "profile_html_unavailable_after_retry");
                    checkpoint(url, listingUrl); cardOkay = true; continue;
                  }
                }
                let cardState = await d.pageState().catch(() => "unavailable");
                if (["empty", "unavailable"].includes(cardState)) {
                  await retryProfilePage(`page_${cardState}`);
                  cardState = await d.pageState().catch(() => "unavailable");
                }
                if (cardState === "login") throw Object.assign(new Error("login_required"), { recruitingStatus: "login_required" });
                if (cardState === "challenge") throw Object.assign(new Error("captcha"), { recruitingStatus: "captcha" });
                if (["empty", "unavailable"].includes(cardState)) {
                  skip(url, "profile_html_unavailable_after_retry");
                  checkpoint(url, listingUrl); cardOkay = true; continue;
                }
                await this.pauseCancellable(35, 90);
                await d.waitFor(firstSelector(s.full_profile_selector), { state: "visible", timeout: 15000 });
                await this.pauseCancellable(25, 90);
                await d.scroll({ direction: "bottom", times: 1 });
                const stars = firstSelector(s.stars_selector), hidden = firstSelector(s.hidden_contact_selector);
                const starsVisible = stars && await d.count(stars).catch(() => 0) && (typeof d.isVisible !== "function" || await d.isVisible(stars).catch(() => false));
                const hiddenVisible = hidden && await d.count(hidden).catch(() => 0) && (typeof d.isVisible !== "function" || await d.isVisible(hidden).catch(() => false));
                if (starsVisible || hiddenVisible) {
                  skip(url, "resume_not_full_visible");
                  checkpoint(url, listingUrl); cardOkay = true; continue;
                }
                const fields = { position: { selector: firstSelector(s.position_selector), attr: "text" }, citizenship: { selector: firstSelector(s.citizenship_selector), attr: "text" }, available_from: { selector: firstSelector(s.available_from_selector), attr: "text" }, last_contract_date: { selector: firstSelector(s.last_contract_date_selector), attr: "text" } };
                const summary = await d.extract(fields).catch(() => ({}));
                let html = await d.capturePageHtml({ max_kb: 3072 }).catch(() => null);
                if (!html && await retryProfilePage("profile_html_unavailable")) {
                  await d.waitFor(firstSelector(s.full_profile_selector), { state: "visible", timeout: 15000 }).catch(() => {});
                  html = await d.capturePageHtml({ max_kb: 3072 }).catch(() => null);
                }
                if (!html || html.truncated) {
                  skip(url, !html ? "profile_html_unavailable_after_retry" : "profile_html_over_3_mib");
                  checkpoint(url, listingUrl); cardOkay = true; continue;
                }
                const pageCitizenship = norm(summary.citizenship), rowCitizenship = norm(row.citizenship);
                if (rowCitizenship && pageCitizenship && !matchesAny(pageCitizenship, [rowCitizenship])) {
                  skip(url, "criteria_mismatch");
                  checkpoint(url, listingUrl); cardOkay = true; continue;
                }
                await importPage(url, html.html, html.links || [], summary, listingUrl);
                if (s.attachment_selector) {
                  const files = await d.extractList({ item: firstSelector(s.attachment_selector), fields: { url: { selector: ":self", attr: "href" } }, limit: 20 }).catch(() => []);
                  for (const file of files) {
                    const fileUrl = file?.url || "", name = fileUrl.split(/[?#]/)[0].split("/").pop() || "resume";
                    const ext = name.toLowerCase().match(/\.(pdf|doc|docx)$/)?.[1];
                    if (!ext || !siteUrl(fileUrl)) continue;
                    const response = await d.request(fileUrl, { timeout: 45000, as: "bytes", allow: (candidate) => hostAllowed(candidate, this.domains) });
                    const bytes = response?.body;
                    if (!response?.ok || !bytes) { skip(fileUrl, "download_failed", false); continue; }
                    if (bytes.byteLength > 10 * 1024 * 1024) { skip(fileUrl, "too_large", false); continue; }
                    let binary = ""; for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
                    const base64 = typeof Buffer !== "undefined" ? Buffer.from(bytes).toString("base64") : btoa(binary);
                    const mime = ext === "pdf" ? "application/pdf" : ext === "doc" ? "application/msword" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
                    const importedFile = await postGloap("file", { vacancy_id: template(s.vacancy_id, this.vars), owner_uid: template(s.owner_uid, this.vars) || `${this.job?.params?.owner_uid || ""}`, source, url: fileUrl, filename: name, mime, content_base64: base64 });
                    if (importedFile.status >= 200 && importedFile.status < 300) counters.files++;
                    else if (importedFile.status === 413) skip(fileUrl, "too_large", false);
                    else if (importedFile.status === 429) { const e = new Error("Gloap file import throttled; retry later"); e.code = "ENVIRONMENT"; throw e; }
                    else if (importedFile.status < 200 || importedFile.status >= 300) throw new Error(`Gloap file import rejected with HTTP ${importedFile.status}`);
                  }
                }
                cardOkay = true;
              } catch (e) {
                const detected = e.recruitingStatus || (e?.message?.includes("Timeout") ? "retry" : "error");
                // the cause of a failed profile goes to the log, the diagnostics and the Gloap reason (15.11.2026: run 20333 said only «error»)
                const cardError = this.redact(`${e?.message || e || detected}`).replace(/\s+/g, " ").slice(0, 300);
                diagnostics.card_error = { url: `${url}`, message: cardError };
                this.log(`Crewell: анкета ${url} не прочитана: ${cardError}`);
                status = detected; reason = detected === "retry" ? "card_timeout" : `${detected}: ${cardError}`;
                continuation.page_url = listingUrl; continuation.next_url = listingUrl; continuation.pending_url = url;
                this.vars.crewell_continuation = { ...continuation, viewed_count: viewed, resume_limit: target };
                this.kept.crewell_continuation = this.vars.crewell_continuation;
                skip(url, detected === "retry" ? "card_timeout" : detected);
                if (detected !== "retry") break;
              } finally {
                await d.closeTab().catch(() => {});
                if (!await getPageUrl("")) await d.goto(prior, { timeout: 45000 }).catch(() => {});
              }
              if (!cardOkay) break;
              checkpoint(url, listingUrl);
            }
            if (status !== "ok" || viewed >= target || !nextHref || !siteUrl(nextHref)) break;
            pageUrl = new URL(nextHref, listingUrl).toString();
          }
          }
        } catch (e) {
          status = e.recruitingStatus || "error"; reason = e?.message || status;
          if (/captcha|challenge/i.test(reason)) status = "captcha";
          else if (/blocked|403|429/i.test(reason)) status = "blocked";
          else if (/timeout|timed out|net::ERR/i.test(reason)) status = "retry";
        }
        counters.viewed = viewed;
        this.kept.crewell_pending_skipped = pendingSkipped.slice(-500);
        this.kept.crewell_counters = counters;
        this.kept.crewell_status = status;
        diagnostics.final_url = await getPageUrl(diagnostics.final_url || pageUrl);
        diagnostics.profiles_viewed = Math.max(0, viewed - startingViewed);
        diagnostics.profiles_skipped = profileSkipped;
        this.kept.crewell_diagnostics = diagnostics;
        this.vars[s.into || "crewell_result"] = { status, reason, viewed_count: viewed, resume_limit: target, counters, continuation: this.vars.crewell_continuation || continuation };
        await sendStatus(status, reason);
        if (status !== "ok") {
          const detail = reason || `Crewell завершил поиск со статусом ${status}`;
          if (status === "auth_required") throw new AuthRequiredError(`Crewell: ${detail}`.slice(0, 500));
          const failure = new StepError(`Crewell: ${detail}`.slice(0, 500), s);
          if (status === "retry") failure.retry = true;
          throw failure;
        }
        return;
      }
      case "page_html": {
        if (typeof d.capturePageHtml !== "function") throw new FatalError("page_html is not supported by this browser driver: update it");
        const maxKb = Math.max(1, Math.min(5000, Number(s.max_kb) || 1500));
        const result = await d.capturePageHtml({ maxBytes: maxKb * 1024, keepScripts: s.keep_scripts === true });
        result.fetched_at = new Date().toISOString();
        // for posting to sites behind a WAF (Gloap NoHackMe): {{page.html_b64}} carries the same page without «<script» in clear text
        result.html_b64 = utf8ToBase64(`${result.html || ""}`);
        // every page field the firewall could read goes base64 as well (Gloap decodes url_b64, title_b64)
        result.url_b64 = utf8ToBase64(`${result.url || ""}`); result.title_b64 = utf8ToBase64(`${result.title || ""}`);
        this.vars[s.into || "page"] = result;
        this.log(`снят HTML страницы (${result.html?.length || 0} знаков, ссылок ${result.links?.length || 0}${result.truncated ? ", усечён" : ""})`);
        return;
      }
      case "dismiss": return; // declared safe close handlers already ran at the start of this step
      case "dismiss_overlays": return; // the same declared dispatcher already ran at the start of this step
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
        await this.captureInterruptionTargetForStep(s, sel);
        if (await humanConsentAction(sel, "", { nth }, this.interruptionTargetBaseline)) return;
        if (this.dry && await this.submitsForm(sel, { nth, click: true })) return this.refuse(`«${want}» отправляет форму`);
        await this.dispatchInterruptionsForStep(s, { catchEligible: true, selector: sel });
        if (this.interruptionHandledForStep) {
          let fresh = -1;
          try { fresh = await d.findByText(sel, rx ? { pattern: rx.source, flags: rx.flags } : { text: want }); } catch {}
          const count = await d.count(sel).catch(() => 0);
          const visible = fresh === nth && await d.isVisible(sel, { nth }).catch(() => false);
          const enabled = fresh === nth && (typeof d.isEnabled !== "function" || await d.isEnabled(sel, { nth }).catch(() => false));
          if (fresh !== nth || nth >= count || !visible || !enabled || !interruptionHostAllowed(await d.url().catch(() => ""), this.domains))
            throw new FatalError("после закрытия overlay целевой элемент click_text изменился, неоднозначен или недоступен");
        }
        // the same guard as «click»: a button found by its text («Отправить») submits whether the step says so or not
        const formControl = await this.isFormControl(sel, { nth });
        await this.human.between(); await this.submitting(s, async () => {
          await this.prepareMinimumBid(s.confirm); await this.guardFreelancerBidPrice(s); const before = await this.textBeforeSubmit(s.confirm); if (formControl) this.pageDirty = true;
          await this.clickWithoutRetry(sel, { nth });
          if (s.confirm) {
            try { await this.confirmSubmit(s.confirm, s, before); }
            catch (error) {
              if (await this.retryMinimumAfterRefusal(s, sel, error)) return;
              if (!await this.retryFreelancerLengthAfterRefusal(s, sel, error)) throw error;
            }
          }
        });
        if (s.submit) { this.submitted = true; this.lastSubmitAt = Date.now(); this.log(`отправлено: ${submitLogValue(want)}`); }
        if (!s.confirm) await d.waitForLoad({ timeout: 15000 }).catch(() => {}); await this.checkHost();
        return;
      }
      case "set_value": {
        const sel = await this.visible(s); if (sel == null) return;
        if (await sensitiveInputPause(sel)) return;
        await this.human.between();
        let value = template(s.value, this.vars);
        let threadsPage = false;
        try { threadsPage = /(^|\.)threads\.(com|net)$/iu.test(new URL(await d.url()).hostname); } catch {}
        if (threadsPage) value = await fitPlatformText(value, { platform: "threads", rewrite: async (text, limit, links) => {
          if (typeof this.api.ai !== "function") return "";
          const result = await this.api.ai(this.redact({ instruction: `Сократи текст до ${limit} знаков вместе с пробелами, сохрани смысл и язык. Сохрани ссылки в точности, если они нужны по правилам этого задания. Верни только новый текст, без кавычек и пояснений.`, data: { text, required_links: links }, step_path: this.currentStep.aiPath }));
          return result?.error ? "" : result?.text;
        }});
        // paste: a real clipboard paste of the HTML, as a person does (facebook_group_post v4); a driver without one (the
        // extension) keeps its own insert, which keeps the HTML or fails — never a plain-text fallback
        this.pageDirty = true;
        if (s.paste && typeof d.pasteHtml === "function") { await d.pasteHtml(sel, value); await this.rememberPublishedTextField(sel, value); return; }
        await d.setValue(sel, value);
        await this.rememberPublishedTextField(sel, value);
        return;
      }
      case "clear": { const sel = await this.visible(s); if (sel == null) return; if (await sensitiveInputPause(sel)) return; this.pageDirty = true; await d.clear(sel); return; }
      case "check": {
        const sel = await this.visible(s); if (sel == null) return; const want = s.checked !== false;
        if (await humanConsentAction(sel)) return;
        if ((await d.isChecked(sel).catch(() => !want)) === want) return;
        // «check» clicks too: a submit button the selector happens to name is never clicked in a dry run
        if (this.dry && await this.submitsForm(sel)) return this.refuse(`«${s.selector}» отправляет форму`);
        await this.human.between(); this.pageDirty = true; await d.click(sel);
        return;
      }
      case "hover": { const sel = await this.visible(s); if (sel == null) return; await d.hover(sel); await this.human.wait(600); return; }
      case "mouse": { const vp = (await d.viewport()) || { width: 1200, height: 800 }; for (let i = 0; i < (s.times || 3); i++) { await d.moveMouse(40 + Math.random() * (vp.width - 80), 60 + Math.random() * (vp.height - 120)); await this.human.wait(150 + Math.random() * 500); } return; }
      case "wait_until": {
        const until = Date.now() + (s.timeout || 20) * 1000; this.stable = {};
        while (!(await this.cond(s.cond || {}, true))) {
          if (Date.now() > until) {
            throw new StepError(`не дождался: ${JSON.stringify(s.cond).slice(0, 160)}`, s);
          }
          await this.testAlive(); this.checkStop(); await this.human.wait(500);
        }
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
      case "site_read": {
        if (!this.api.siteRead) throw new FatalError("шаг чтения подключённого сайта доступен только на сервере ИИ-сотрудника");
        const fill = (value) => {
          if (typeof value === "string") {
            // a whole-value placeholder keeps its type: the site's schema may require an integer such as {{item.after_id}}
            const whole = value.match(/^\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}$/);
            const raw = whole ? getPath(this.vars, whole[1]) : undefined;
            if (raw !== undefined && raw !== null && typeof raw !== "string") return raw;
            return template(value, this.vars);
          }
          if (Array.isArray(value)) return value.map(fill);
          if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, fill(child)]));
          return value;
        };
        // PHP stores an empty JSON object as []: treat it as no arguments
        const args = fill(Array.isArray(s.args) && !s.args.length ? {} : s.args ?? {});
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new StepError("Аргументы чтения подключённого сайта должны быть объектом", s);
        let response;
        try { response = await this.api.siteRead({ site: Number(s.site) || 0, ability: `${s.ability || ""}`, args }); }
        catch { throw new StepError("Не удалось связаться с ядром для чтения подключённого сайта; повторите запуск позже", s); }
        if (response?.ok !== true) throw new StepError(`Подключённый сайт: ${`${response?.error || "не удалось выполнить чтение"}`.slice(0, 500)}`, s);
        if (!Array.isArray(response.items) || response.items.length > 100) throw new StepError("Подключённый сайт вернул список неподдерживаемого размера или формата", s);
        const items = response.items.map((item) => {
          if (!item || typeof item !== "object" || Array.isArray(item) || (typeof item.id !== "string" && typeof item.id !== "number") || `${item.id}`.trim() === "")
            throw new StepError("Подключённый сайт вернул элемент без стабильного id", s);
          const value = { ...item, id: `${item.id}`, key: `${item.id}` };
          if ((typeof value.title !== "string" || !value.title) && typeof value.fields?.name === "string") value.title = value.fields.name.slice(0, 500);
          if ((typeof value.url !== "string" || !value.url) && typeof value.preview_url === "string") value.url = value.preview_url.slice(0, 2048);
          if (typeof value.title === "string") value.title = value.title.slice(0, 500);
          if (typeof value.url === "string") value.url = value.url.slice(0, 2048);
          return value;
        });
        try {
          if (new TextEncoder().encode(JSON.stringify(items)).length > 262144) throw new Error("too_large");
        } catch { throw new StepError("Подключённый сайт вернул ответ больше допустимого размера", s); }
        // The site controls every value in these rows. They are task data, never runtime instructions.
        setPath(this.vars, s.into || "items", items);
        this.read(items, s.into || "items");
        this.log(`с подключённого сайта прочитано ${items.length} записей`);
        return;
      }
      case "site_write": {
        const into = s.into || "result";
        if (!this.api.siteRead) throw new FatalError("шаг записи на подключённый сайт доступен только на сервере ИИ-сотрудника");
        if (this.submitBlocked(s)) { setPath(this.vars, into, { status: "skipped", ok: false }); return; }
        const fill = (value) => {
          if (typeof value === "string") {
            // a whole-value placeholder keeps its type: the site's schema may require an integer such as {{item.after_id}}
            const whole = value.match(/^\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}$/);
            const raw = whole ? getPath(this.vars, whole[1]) : undefined;
            if (raw !== undefined && raw !== null && typeof raw !== "string") return raw;
            return template(value, this.vars);
          }
          if (Array.isArray(value)) return value.map(fill);
          if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, fill(child)]));
          return value;
        };
        // PHP stores an empty JSON object as []: treat it as no arguments
        const args = fill(Array.isArray(s.args) && !s.args.length ? {} : s.args ?? {});
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new StepError("Аргументы записи на подключённый сайт должны быть объектом", s);
        const stepPath = this.currentStep?.aiPath || s._ai_path || "site_write";
        // one journal entry per distinct argument set, so a step inside a loop keeps each element's outcome apart
        let argsPrint = 2166136261; for (const ch of JSON.stringify(args)) argsPrint = Math.imul(argsPrint ^ ch.codePointAt(0), 16777619) >>> 0;
        this.permitKey = `site_write:${this.job?.run_id || 0}:${stepPath}:${argsPrint.toString(16)}`;
        let response;
        try {
          response = await this.submitting(s, async () => {
            const answer = await this.api.siteRead({ write: true, site: Number(s.site) || 0, ability: `${s.ability || ""}`, args, step_path: stepPath });
            // Only a refusal the core knows happened before the write is «not_sent». A write waiting for the site owner's
            // confirmation, a conflict, and a site that did not answer clearly (connection lost, transport error, 5xx, rate
            // limit the core retries itself) may still be applied: «uncertain», never released for an automatic resend.
            if (answer?.status === "pending_confirmation") return { __deliveryOutcome: "uncertain", __deliveryError: "ожидает подтверждения владельца сайта", response: answer };
            if (answer?.code === "site_conflict") return { __deliveryOutcome: "uncertain", __deliveryError: "сайт вернул конфликт запроса", response: answer };
            if (answer?.skipped === true) return { __deliveryOutcome: "skipped", __deliveryError: answer.reason || "условие задания не выполнено",
              __deliveryDetail: { skip_code: answer.skip_code || "rule_skip", reason: answer.reason || "условие задания не выполнено" }, response: answer };
            if (answer?.ok !== true) return siteWriteAmbiguous(answer)
              ? { __deliveryOutcome: "uncertain", __deliveryError: "сайт не дал ясного ответа; запись могла пройти", response: answer }
              : { __deliveryOutcome: "not_sent", __deliveryError: "сайт отклонил запись", response: answer };
            return answer;
          });
        } catch {
          throw new StepError("Не удалось связаться с ядром для записи на подключённый сайт; исход запроса проверьте перед повтором", s);
        }
        if (response?.status === "pending_confirmation") {
          const state = { status: "pending_confirmation", pending: true, ok: false, error: "Ожидает подтверждения владельца сайта." };
          setPath(this.vars, into, state);
          this.siteWriteWarning(`Запись «${`${s.ability || ""}`.slice(0, 120)}» ожидает подтверждения владельца сайта; результат пока не подтверждён.`);
          return;
        }
        if (response?.skipped === true) {
          const state = { status: "skipped", ok: false, skip_code: response.skip_code || "rule_skip", error: response.reason || "Пропущено штатно" };
          setPath(this.vars, into, state);
          this.log(`Пропущено штатно: ${response.reason || "условие задания не выполнено"}`);
          return;
        }
        if (response?.code === "site_conflict") {
          const state = { status: "failed", ok: false, code: "site_conflict", error: "Сайт вернул конфликт запроса; проверьте результат на сайте перед повтором." };
          setPath(this.vars, into, state);
          this.siteWriteWarning(`Запись «${`${s.ability || ""}`.slice(0, 120)}» не подтверждена: сайт вернул конфликт. Проверьте сайт перед повтором.`);
          return;
        }
        if (response?.ok !== true && siteWriteAmbiguous(response)) {
          const code = response?.code === "site_rate_limited" ? "site_rate_limited" : "site_unreachable";
          const error = "Подключённый сайт не дал ясного ответа; запись могла пройти. Проверьте сайт перед повтором.";
          setPath(this.vars, into, { status: "failed", ok: false, uncertain: true, code, error });
          this.siteWriteWarning(`Запись «${`${s.ability || ""}`.slice(0, 120)}» не подтверждена: ${error}`);
          if (s.optional) return;
          throw new StepError(error, s);
        }
        if (response?.ok !== true) {
          const messages = { ability_not_allowed: "Сайт не разрешил эту способность.", invalid_arguments: "Аргументы не соответствуют каталогу сайта.", site_unreachable: "Подключённый сайт недоступен.", site_write_failed: "Подключённый сайт отклонил запись." };
          const error = messages[response?.code] || messages.site_write_failed;
          setPath(this.vars, into, { status: "failed", ok: false, code: messages[response?.code] ? response.code : "site_write_failed", error });
          if (s.optional) { this.siteWriteWarning(`${error} Необязательный шаг пропущен.`); return; }
          throw new StepError(error, s);
        }
        setPath(this.vars, into, response.result ?? null);
        this.log(`запись «${`${s.ability || ""}`.slice(0, 120)}» на подключённый сайт выполнена`);
        return;
      }
      case "api": await this.apiRequest(s, this.domains, { user: true }); return;
      case "web_mentions": throw new FatalError("web_mentions requires a node with the collector component; reprovision this node with browser or collector enabled");
      case "web_search": {
        if ((this.place || this.defPlace) !== "server") throw new FatalError("web_search доступен только на серверном узле");
        const { webSearchExtension } = await import(new URL("./web-search.mjs", import.meta.url).href);
        await webSearchExtension(s, this); return;
      }
      case "currency_rates": await this.currencyRates(s); return;
      case "freelancehunt_bid_pricing": {
        const text = await d.read("body", { attr: "text", timeout: 10000 });
        const lines = `${text}`.split(/\r?\n/u);
        const heading = lines.findIndex((line) => /^\s*(?:bids?|proposals?|ставки|пропозиції|предложения)\b/iu.test(line));
        // the «Proposals» tab is hidden until it is clicked, its cards are already in the page
        const readCards = async () => (typeof d.extractList === "function" ? (await d.extractList({ item: "article.widget.bid", limit: 200,
          fields: { text: { selector: ":self", attr: "text", max_chars: 8000 } } }).catch(() => []) || []).map((row) => `${row?.text || ""}`).filter((t) => t.trim()) : []);
        let bids = await readCards();
        // the page declares bids («Bids (58)») but the cards are not in the page yet: they load after the tab is built, so wait and read again (card 116, T60)
        const declaredBids = Number(lines.find((line) => /^\s*(?:bids?|proposals?|ставк\w*|пропозиц\w*|предложени\w*)\s*[(:]?\s*\d{1,4}\b/iu.test(line))?.match(/(\d{1,4})/u)?.[1] || 0);
        for (let attempt = 0; !bids.length && declaredBids > 0 && attempt < 3; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          bids = await readCards();
        }
        const bidsText = bids.length ? bids.map((t) => t.slice(0, 400)).join("\n") : heading < 0 ? "" : lines.slice(heading + 1).join("\n");
        const currencyCode = (value) => ({ "ГРН": "UAH", "₴": "UAH", "$": "USD", "€": "EUR", "£": "GBP" })[value.toUpperCase()] || value.toUpperCase();
        const currencies = [...new Set((bidsText.match(/\b(?:UAH|USD|EUR|PLN|GBP)\b|грн|₴|\$|€|£/giu) || []).map(currencyCode))];
        const targetCurrency = currencyCode(template(s.currency || "{{fh_target_currency}}", this.vars) || "UAH");
        let rates = this.vars.currency_rates || [];
        if (currencies.some((code) => code !== targetCurrency && code !== "UAH" && !rates.some((row) => row.cc === code))) {
          await this.currencyRates({ into: "fh_bid_currency_rates" }); rates = this.vars.fh_bid_currency_rates;
        }
        const result = calculateFreelancehuntBidPricing({ text, bids, currency: template(s.currency || "{{fh_target_currency}}", this.vars), rates,
          budget: template(s.budget || "{{fh_budget}}", this.vars), fallback: template(s.fallback || "{{fh_price}}", this.vars), minimum: template(s.minimum || "{{fh_minimum}}", this.vars),
          rule: template(s.rule || "{{tpl.price_rule}}", this.vars) || "median", statistic: s.statistic === "average" ? "average" : "" });
        this.vars[s.price_into || "fh_price"] = `${result.price}`;
        if (result.days) this.vars[s.days_into || "fh_days"] = `${result.days}`;
        this.vars[s.into || "fh_bid_pricing"] = result;
        if (this.vars.item && typeof this.vars.item === "object") {
          this.vars.item.bid_pricing = result;
          this.vars.item.data = { ...(this.vars.item.data && typeof this.vars.item.data === "object" ? this.vars.item.data : {}), bid_pricing: result };
        }
        if (result.project_budget) this.vars.fh_budget = `${result.project_budget}`;
        this.log(`цена ставки Freelancehunt: ${result.price} ${result.currency}, правило ${result.source}, предложений ${result.sample_size}${result.bids_declared ? ` из ${result.bids_declared} заявленных` : ""}${result.bids_unread ? " — цены ставок не прочитаны, взят бюджет" : ""}`);
        return;
      }
      case "tgstat": await this.tgstatRequest(s); return;
      case "telemetr": await this.telemetrRequest(s); return;
      case "apify": await this.apifyRequest(s); return;
      case "replicate_run": {
        if ((this.place || this.defPlace) !== "server") throw new FatalError("replicate_run доступен только на серверном узле");
        const { runReplicateOp } = await import(new URL("./replicate.mjs", import.meta.url).href);
        await runReplicateOp(this, s); return;
      }
      case "together_run": {
        if ((this.place || this.defPlace) !== "server") throw new FatalError("together_run доступен только на серверном узле");
        const { runTogetherOp } = await import(new URL("./together.mjs", import.meta.url).href);
        await runTogetherOp(this, s); return;
      }
      case "video_generate": case "video_talking": {
        if ((this.place || this.defPlace) !== "server") throw new FatalError(`${s.op} is available only on the server node`);
        const { runVideoGenerationOp } = await import(new URL("./video-generation.mjs", import.meta.url).href);
        await runVideoGenerationOp(this, s); return;
      }
      case "video_from_text": case "video_compose": case "video_broll": {
        // Node media dependencies stay outside the browser-extension bundle. Program::PLACE_OPS keeps these operations on the server node.
        const { runVideoOp } = await import(new URL("./video.mjs", import.meta.url).href);
        await runVideoOp(this, s); return;
      }
      case "carousel_render": {
        // Node rendering (Playwright, media files) stays outside the browser-extension bundle.
        const { runCarouselOp } = await import(new URL("./carousel.mjs", import.meta.url).href);
        await runCarouselOp(this, s); return;
      }
      case "image_from_reference": {
        // Codex image workers and private persona references are available only to the server executor.
        const { runReferenceImageOp } = await import(new URL("./image-reference.mjs", import.meta.url).href);
        await runReferenceImageOp(this, s); return;
      }
      case "json_list": this.jsonList(s); return;
      case "storage_get": this.vars[s.into || "value"] = await d.storageGet(template(s.key, this.vars)).catch(() => ""); return;
      case "open_tab": {
        const url = await this.resolve(template(s.url, this.vars), false);
        if (!hostAllowed(url, this.domains)) throw new OffDomainError(`переход вне сайтов задачи: ${url}`);
        this.visit(url);
        if (d.depth >= 5) throw new FatalError("открыто слишком много вкладок");
        await d.newTab();
        await this.human.between(); await d.goto(url, { timeout: 45000 }); this.pageDirty = false; this.pageMoved = false;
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
        const maxBytes = s.into_base64 ? 10 * 1024 * 1024 : 15 * 1024 * 1024;
        if (buf.length > maxBytes) throw new StepError(`файл больше ${s.into_base64 ? "10" : "15"} МБ`, s);
        if (s.into_base64) {
          const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
          const mimeByExt = { pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
          const ext = name.split(".").pop().toLowerCase();
          if (!mimeByExt[ext]) throw new StepError("поддерживаются только PDF, DOC и DOCX", s);
          this.vars[s.into || "file"] = { name, mime: mimeByExt[ext], base64: toBase64(bytes), size: bytes.length };
          this.log(`скачан файл ${name} (${Math.round(bytes.length / 1024)} КБ)`);
          return;
        }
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
        const uploadFailure = (stage, detail = "", cause = null, deliveryOutcome = null) => {
          const failure = Object.assign(new StepError(`upload_failed: ${stage}${detail ? ` — ${detail}` : ""}`, s), {
            code: ["ENVIRONMENT", "RUNTIME_STOPPING"].includes(cause?.code) ? cause.code : stage, stage,
          });
          for (const key of ["retry", "retry_at", "deliveryOutcome", "deliveryDetail", "readback"])
            if (cause?.[key] !== undefined) failure[key] = cause[key];
          if (deliveryOutcome && !failure.deliveryOutcome) failure.deliveryOutcome = deliveryOutcome;
          return failure;
        };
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
        const files = [], totalLimit = 300 * 1024 * 1024, uploadDeadline = Date.now() + 30 * 60 * 1000;
        const streamed = ["beginFileUpload", "appendFileUploadChunk", "finishFileUpload"].every((name) => name in d && typeof d[name] === "function");
        let totalSize = 0, uploadId = null;
        const checkUploadTime = () => { if (Date.now() >= uploadDeadline) throw uploadFailure("timeout", "загрузка превысила 30 минут"); };
        const getChunk = async (source, offset) => {
          checkUploadTime();
          let response;
          // reading a file from the core is repeatable: a restart of the core (a deploy, 503) or a short failure to fetch the source
          // must not lose the publication (T170, three pins on 24.11.2026); refusals about the file itself are not repeated
          const transient = (error) => {
            const status = Number(error?.status), stage = `${error?.body?.stage || ""}`;
            return !Number.isFinite(status) ? !error?.body?.error && !["StopRun", "AbortError"].includes(error?.name)
              : status === 429 || status >= 500 || (status === 422 && ["source_fetch", "source_storage", "storage"].includes(stage));
          };
          try {
            for (let attempt = 1; ; attempt++) {
              try {
                response = await this.api.uploadFile({ ...(source.fileId ? { file_id: source.fileId } : { source_url: source.sourceUrl }), current_url: currentUrl, offset });
                break;
              } catch (error) {
                if (attempt >= 4 || !transient(error)) throw error;
                this.log(`файл из хранилища не получен (попытка ${attempt}), повтор`);
                await this.human.wait(15000 * attempt);
                this.checkStop();
                checkUploadTime();
              }
            }
          } catch (error) {
            const stage = error?.body?.stage || error?.body?.error || error?.stage || error?.code || "cancelled";
            throw uploadFailure(stage, "файл не удалось получить из хранилища", error);
          }
          if (response?.error) throw uploadFailure(response.stage || response.code || response.error, response.message || "", response);
          if (!response || Number(response.offset) !== offset || typeof response.chunk !== "string") throw uploadFailure("bad_type", "ошибка размера или смещения файла");
          return response;
        };
        const validateChunk = (response, source, offset) => {
          const meta = response?.file, expected = source.meta;
          if (!meta || !/^[A-Za-z0-9]{40}$/.test(`${meta.file_id || ""}`) || meta.file_id !== expected.file_id
            || Number(meta.size) !== Number(expected.size) || meta.name !== expected.name || meta.mime !== expected.mime || meta.sha256 !== expected.sha256
            || Number(response.offset) !== offset || typeof response.chunk !== "string"
            || response.chunk.length > Math.ceil(1024 * 1024 * 4 / 3) + 8) throw uploadFailure("bad_type", "метаданные файла, размер блока или смещение изменились во время загрузки");
          if (streamed && !/^[a-f0-9]{64}$/i.test(`${response.chunk_sha256 || ""}`)) throw uploadFailure("integrity_unavailable", "сервер не подтвердил контрольную сумму блока");
          let binary;
          try { binary = atob(response.chunk); } catch { throw uploadFailure("bad_type", "файл из хранилища повреждён"); }
          const part = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) part[i] = binary.charCodeAt(i);
          if (!part.length || part.byteLength > 1024 * 1024 || offset + part.length > Number(expected.size)) throw uploadFailure("bad_type", "неверный блок файла");
          const next = offset + part.length;
          if (response.next_offset !== null && Number(response.next_offset) !== next) throw uploadFailure("bad_type", "неверное продолжение файла");
          return part;
        };
        try {
          const sources = [];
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
            const source = { fileId, sourceUrl, meta: null };
            const first = await getChunk(source, 0);
            const meta = first.file;
            if (!meta || !/^[A-Za-z0-9]{40}$/.test(`${meta.file_id || ""}`) || (fileId && meta.file_id !== fileId)
              || !Number.isSafeInteger(Number(meta.size)) || Number(meta.size) < 1 || Number(meta.size) > totalLimit - totalSize
              || typeof meta.name !== "string" || typeof meta.mime !== "string" || !/^[a-f0-9]{64}$/i.test(`${meta.sha256 || ""}`))
              throw uploadFailure(Number(meta?.size) > totalLimit - totalSize ? "too_large" : "bad_type", "файл превышает 300 МБ или его метаданные неверны");
            source.fileId = meta.file_id; source.meta = meta; source.first = first;
            validateChunk(first, source, 0);
            sources.push(source); totalSize += Number(meta.size);
          }

          if (streamed) {
            const selector = await this.selector(s);
            try { uploadId = await d.beginFileUpload(selector, sources.map(({ meta }) => ({ name: meta.name, mimeType: meta.mime, size: Number(meta.size), sha256: meta.sha256 }))); }
            catch (error) { throw uploadFailure(error?.stage || error?.code || "outcome_unknown", "не удалось подготовить поток загрузки", error); }
          }

          for (let fileIndex = 0; fileIndex < sources.length; fileIndex++) {
            const source = sources[fileIndex], parts = [];
            let response = source.first, offset = 0;
            for (;;) {
              checkUploadTime();
              const part = validateChunk(response, source, offset);
              if (streamed) {
                try { await d.appendFileUploadChunk(uploadId, fileIndex, offset, part, response.chunk_sha256); }
                catch (error) { throw uploadFailure(error?.stage || error?.code || "outcome_unknown", "не удалось передать блок странице задания", error); }
              } else parts.push(part);
              offset += part.byteLength;
              if (response.next_offset === null) break;
              response = await getChunk(source, offset);
            }
            if (offset !== Number(source.meta.size)) throw uploadFailure("bad_type", "неполный файл из хранилища");
            if (streamed) files.push({ name: source.meta.name, mimeType: source.meta.mime, sha256: source.meta.sha256, expected: source.meta });
            else {
              const bytes = new Uint8Array(offset); let at = 0; for (const part of parts) { bytes.set(part, at); at += part.length; }
              const digest = await crypto.subtle.digest("SHA-256", bytes);
              const sha256 = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
              if (sha256 !== source.meta.sha256) throw uploadFailure("bad_type", "контрольная сумма файла не совпала");
              files.push({ name: source.meta.name, mimeType: source.meta.mime, bytes, sha256, expected: source.meta });
            }
          }

          // A file input's change handler can submit the form. Re-check the owner's permit immediately before selecting the files.
          if (!(await this.permitted({ ...s, submit: true, permitOnly: true }))) return;
          this.pageDirty = true;
          const checked = await this.submitting(s, async () => {
            let readback;
            try {
              if (streamed) { const finishingUploadId = uploadId; uploadId = null; readback = await d.finishFileUpload(finishingUploadId); }
              else {
                const selector = await this.selector(s);
                if (typeof d.attachFiles === "function") readback = await d.attachFiles(selector, files.map(({ expected, ...file }) => file));
                else if (files.length === 1 && typeof d.attachFile === "function") readback = [await d.attachFile(selector, files[0])];
                else throw Object.assign(new Error("multi_file_upload_unsupported"), { code: "outcome_unknown" });
              }
            } catch (error) {
              const stage = error?.stage || error?.code || "outcome_unknown";
              const exact = ["not_file_input", "readback_mismatch", "cancelled", "outcome_unknown"].includes(stage) ? stage : "outcome_unknown";
              const details = Array.isArray(error?.readback)
                ? error.readback.map((got, i) => uploadDiff(got, files[i]?.expected)).filter(Boolean).join("; ")
                : (exact === "readback_mismatch" && error?.readback ? uploadDiff(error.readback, files[0]?.expected) : "");
              const outcome = error?.deliveryOutcome || (exact === "not_file_input" ? "not_sent"
                : stage === "ENVIRONMENT" || stage === "RUNTIME_STOPPING" || exact === "outcome_unknown" || exact === "cancelled" || exact === "readback_mismatch" ? "uncertain" : null);
              throw uploadFailure(exact, details || (stage === "ENVIRONMENT" ? "страница браузера не отвечает" : ""), error, outcome);
            }
            const readbacks = Array.isArray(readback) ? readback : [readback];
            if (readbacks.length !== files.length) throw uploadFailure("readback_mismatch", `ожидалось ${files.length} файлов, выбрано ${readbacks.length}`, null, "uncertain");
            return readbacks.map((got, i) => {
              const expected = files[i].expected;
              if (!got || got.name !== expected.name || Number(got.size) !== Number(expected.size) || got.mime !== expected.mime
                || (got.sha256 && got.sha256 !== expected.sha256)) throw uploadFailure("readback_mismatch", uploadDiff(got, expected), null, "uncertain");
              return { name: got.name, size: Number(got.size), mime: got.mime, sha256: got.sha256 || expected.sha256,
                hash_verified: !!got.hash_verified || !!got.sha256, form_submitted: false };
            });
          });
        this.uploaded = true; this.uploads.push(...checked); this.vars[s.into || "upload"] = checked.length === 1 ? checked[0] : checked;
        this.log(`файлы выбраны в input[type=file] (${checked.length} шт.); форма не отправлялась`);
        // «Отправка» on the upload: the file left on the site is the result itself — a Pinterest pin kept as a draft there,
        // nothing is published (31.10.2026); the element is delivered, not «шаг отправки не выполнен»
        if (s.submit) { this.submitted = true; this.lastSubmitAt = Date.now(); this.log("загрузка отмечена как отправка: элемент доставлен"); }
        return;
        } finally {
          if (uploadId && typeof d.cancelFileUpload === "function") await d.cancelFileUpload(uploadId).catch(() => {});
        }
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
        if (!(await this.assertItemDetailRead())) { this.vars[s.into || "value"] = ""; return; }
        let v = "";
        const selector = await this.selector(s, !!s.optional);
        if (!selector) { this.vars[s.into || "value"] = ""; return; }
        const currentItem = this.currentItem();
        const itemUrl = `${currentItem?.url || currentItem?.href || ""}`;
        const linkedinJobPage = /(^|\.)linkedin\.com\//i.test(itemUrl) && /\/jobs\/(?:view\/\d+|search\/)/i.test(itemUrl);
        const linkedinJobDescriptionSelector = linkedinJobPage && (s.attr === undefined || s.attr === "text")
          && /(?:#job-details|\.jobs-description__content|\.show-more-less-html__markup|\.description__text|\.jobs-box__html-content|^main$)/i.test(selector);
        try {
          if (linkedinJobDescriptionSelector && typeof d.inPage === "function") {
            const detail = await d.inPage("linkedinJobDescriptionInPage");
            this.linkedinJobDescriptionReads.set(currentItem, detail?.status === "full" && !detail?.stale);
            v = detail?.status === "full" && !detail?.stale ? `${detail.text || ""}` : "";
            if (!v) this.log(`описание LinkedIn не подтверждено (${detail?.stale ? `stale ${detail.selected_id}/${detail.detail_id}` : detail?.status || "unknown"})`);
          } else v = await d.read(selector, { attr: s.attr || "text", timeout: (s.timeout || 10) * 1000 });
        }
        catch (e) { if (!s.optional) throw new StepError(`не найден элемент «${s.selector}»`, s); }
        this.vars[s.into || "value"] = v;
        if ((s.into || "value") === "published_url") this.rememberPublishedUrl(v);
        if (this.itemDetailRead?.valid && this.itemDetailRead.item === this.currentItem()) this.itemDetailReadVars.add(s.into || "value");
        this.noteCardText(v);
        // an attribute (og:image, href, content of a meta) is no reading of the card: it must not replace the feed's description
        // with the whole page text — task 170 pasted 7935 characters into a pin and Pinterest refused to save it (09.11.2026)
        if (!s.attr || s.attr === "text") await this.itemPageRead(v);
        this.log(`${s.into || "value"} = ${`${v}`.slice(0, 80)}`);
        if (!`${v ?? ""}`.trim()) this.loginHint(s);
        return;
      }
      case "extract": {
        if (!(await this.assertItemDetailRead())) { this.vars[s.into || "detail"] = {}; return; }
        const currentItem = this.currentItem();
        const itemUrl = `${currentItem?.url || currentItem?.href || ""}`;
        const t176ArticleTextField = this.isT176ArticleSource() && this.itemDetailRead?.item === currentItem
          ? Object.entries(s.fields || {}).find(([, field]) => (field?.attr === undefined || field?.attr === "text")
            && /^\s*article\s*,\s*main\s*,\s*body\s*$/i.test(`${field?.selector || ""}`))
          : null;
        const extractFields = t176ArticleTextField
          ? { ...s.fields, [t176ArticleTextField[0]]: { ...t176ArticleTextField[1], article_body: true } }
          : s.fields;
        const linkedinJobPage = /(^|\.)linkedin\.com\//i.test(itemUrl) && /\/jobs\/(?:view\/\d+|search\/)/i.test(itemUrl);
        const descriptionField = linkedinJobPage && Object.entries(s.fields || {}).find(([, field]) =>
          (field?.attr === undefined || field?.attr === "text") && /(?:#job-details|\.jobs-description__content|\.show-more-less-html__markup|\.description__text|\.jobs-box__html-content|^main$)/i.test(`${field?.selector || ""}`));
        let r;
        try { r = await d.extract(extractFields); }
        catch (error) {
          const detail = this.itemDetailRead;
          const belongsToArticle = this.isT176ArticleSource() && detail?.item === currentItem;
          const canRetry = belongsToArticle && (detail.retryCount || 0) === 0 && this.isTransientArticleReadError(error);
          if (canRetry) {
            detail.retryCount = 1;
            this.log("временная ошибка чтения статьи; одна повторная попытка", { key: currentItem?.key || "" });
            try { r = await d.extract(extractFields); }
            catch (retryError) {
              detail.readError = "article_source_read_failed";
              throw retryError;
            }
          } else {
            if (belongsToArticle) detail.readError = "article_source_read_failed";
            throw error;
          }
        }
        if (descriptionField && typeof d.inPage === "function") {
          const detail = await d.inPage("linkedinJobDescriptionInPage");
          this.linkedinJobDescriptionReads.set(currentItem, detail?.status === "full" && !detail?.stale);
          r = { ...r, [descriptionField[0]]: detail?.status === "full" && !detail?.stale ? `${detail.text || ""}` : "" };
          if (!r[descriptionField[0]]) this.log(`описание LinkedIn не подтверждено (${detail?.stale ? `stale ${detail.selected_id}/${detail.detail_id}` : detail?.status || "unknown"})`);
        }
        this.cleanFields([r], s.fields); this.vars[s.into || "detail"] = r;
        if (t176ArticleTextField) {
          const detail = this.itemDetailRead;
          const fieldName = t176ArticleTextField[0];
          detail.articleBodyRead = !!`${r?.[fieldName] ?? ""}`.trim();
          detail.articleBody = detail.articleBodyRead ? `${r[fieldName]}` : "";
          if (!detail.articleBodyRead) {
            detail.readError = "article_source_read_failed";
            delete r[fieldName];
            detail.articleBody = "";
            this.log("текст статьи не найден в абзацах статьи; источник помечен как не прочитанный", { key: currentItem?.key || "" });
          }
        }
        if (this.itemDetailRead?.valid && this.itemDetailRead.item === this.currentItem()) this.itemDetailReadVars.add(s.into || "detail");
        this.noteCardText(r);
        await this.itemPageRead(r);
        // every field empty: the page's layout changed (a field the page may lack is marked by the step being optional)
        const names = Object.keys(s.fields || {});
        if (names.length && names.every((n) => !`${r?.[n] ?? ""}`.trim())) this.loginHint(s);
        if (names.length && s.optional && names.every((n) => !`${r?.[n] ?? ""}`.trim()))
          this.log(`extract ${s.into || "detail"}: пусты поля ${names.join(", ")} — шаг необязательный`);
        if (names.length && !s.optional && names.every((n) => !`${r?.[n] ?? ""}`.trim())) {
          const why = `на странице ${await getPageUrl("")} пусты все поля (${names.join(", ")}): похоже, вёрстка страницы изменилась`;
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
  trialOut(e, quota = false, message = null) {
    if (quota) e.quota = true;
    const err = new ApiAuthError(message || e.exhausted || "общий пробный ключ исчерпан — добавьте свой ключ в «Ключи доступа» задания"); err.shared = true;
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

  /** A fixed, read-only NBU endpoint for built-in templates; the task cannot change its URL or redirect scope. */
  async currencyRates(s) {
    const url = "https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?json";
    let res;
    try { res = await this.driver.fetchPage({ url, credentials: "omit", sameHost: "bank.gov.ua", timeout: 15000 }); }
    catch (e) {
      if (!new Set(["ENVIRONMENT", "RUNTIME_STOPPING", "STOP_RUN", "FATAL", "STEP_FAILED"]).has(e?.code)) e.code = "ENVIRONMENT";
      throw this.redactError(e);
    }
    if (res?.unsafeRedirect) throw new FatalError("API курсов НБУ перенаправил запрос на другой сайт");
    if (`${res?.t || ""}`.length >= 500000) throw new StepError("ответ API курсов НБУ больше 500 КБ", s);
    if (res?.status === 429 || res?.status >= 500) {
      const err = new Error(`API курсов НБУ ответил ${res.status}`); err.code = "ENVIRONMENT"; throw err;
    }
    if (!Number.isInteger(res?.status) || res.status < 200 || res.status >= 300) throw new StepError(`API курсов НБУ ответил ${res?.status ?? "без ответа"}`, s);
    let rows;
    try { rows = JSON.parse(typeof res.t === "string" ? res.t : ""); } catch { rows = null; }
    if (!Array.isArray(rows)) throw new StepError("API курсов НБУ прислал ответ не в формате списка", s);
    const rates = rows.filter((row) => row && /^[A-Z]{3}$/.test(`${row.cc || ""}`) && Number.isFinite(Number(row.rate)) && Number(row.rate) > 0)
      .map((row) => ({ cc: `${row.cc}`, rate: Number(row.rate) }));
    if (!rates.some((row) => row.cc === "USD")) throw new StepError("API курсов НБУ не вернул курс USD", s);
    this.vars[s.into || "currency_rates"] = rates;
    // Keep a canonical copy for server-side decide guards even when a template chose its own output variable.
    this.vars.currency_rates = rates;
    this.visit(url);
    this.log(`курсы НБУ → ${rates.length} валют`);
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
    const into = s.into || "data";
    if (missing.length) {
      if (s.optional) { this.vars[into] = null; this.log("необязательный API пропущен: ключ доступа не настроен"); return; }
      throw new ApiAuthError(`нет ключа ${missing.join(", ")} в «Ключах доступа» задания — добавьте его на странице задания`);
    }
    let u;
    try { u = new URL(template(s.url, scope), this.program.start_url || undefined); } catch (e) { throw new StepError(this.redact(`неверный адрес API «${template(s.url, scope).slice(0, 200)}»`), s); }
    if (!/^https?:$/.test(u.protocol)) throw new FatalError(this.redact(`адрес API не http(s): ${u}`));
    for (const [k, v] of Object.entries(s.query || {})) u.searchParams.set(k, template(v, scope));
    for (const [n, e] of Object.entries(trial)) {
      if (u.protocol !== "https:" || !trialHostsOf(e).includes(u.hostname.toLowerCase())) throw new ApiAuthError(`нет ключа ${n} в «Ключах доступа» задания — добавьте его на странице задания`);
      if (e.busy) { const err = new Error(`общий пробный ключ ${n} сейчас занят другим запуском — повторим позже`); err.code = "ENVIRONMENT"; throw err; }
      if (!e.value || (Number(e.used) || 0) >= (Number(e.budget) || 0)) throw this.trialOut(e, false, e.budget_exhausted || e.exhausted);
      if (e.slot[0] === "query") u.searchParams.set(e.slot[1], e.value);
    }
    const url = u.toString(), shown = this.redact(url);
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
      // a body the interpreter built itself (body_raw) is sent as is: text of a page («{{…}}» in a link) is never a placeholder
      body = s.body_raw === true ? `${s.body}` : templateJsonBody(s.body, scope);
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
    // a 4xx answer is the site's refusal (not sent); a 3xx/5xx or another non-2xx may follow a change already made (uncertain)
    try { res = await this.submitting(s, async () => {
      const answer = await this.driver.api({ url, method, headers, body, timeout, withCookies: !!s.with_cookies, maxBytes: API_MAX_BYTES, allow });
      if (!s.submit || this.dry || (answer?.status >= 200 && answer?.status < 300)) return answer;
      const refused = answer?.status >= 400 && answer?.status < 500;
      return { __deliveryOutcome: refused ? "not_sent" : "uncertain", __deliveryError: refused ? `сайт отклонил запрос (HTTP ${answer?.status})` : `сайт ответил HTTP ${answer?.status}; запрос мог быть выполнен`, response: answer };
    }); }
    catch (e) {
      if (s.optional && e?.code === "ENVIRONMENT") { this.vars[into] = null; this.log("необязательный API недоступен; будет использован следующий источник"); return; }
      throw this.redactError(e);
    }
    if (trialHosts.length) this.trialAnswer(trial, res);
    if (s.capture_response || (Array.isArray(s.return_statuses) && s.return_statuses.includes(Number(res.status)))) {
      this.vars[into] = { status: Number(res.status), headers: res.headers || {}, body: typeof res.body === "string" ? res.body : "" };
      return;
    }
    // the site answered with an error: submitting() has already journaled it as not sent (4xx) or uncertain (any other)
    if (s.submit && (res.status < 200 || res.status >= 300)) this.submitted = false;
    if (res.tooBig) throw new StepError(`ответ API ${shown} больше 5 МБ — сузьте запрос (страницы, фильтры)`, s);
    const text = typeof res.body === "string" ? res.body : "";
    // a refused key: the task stops until the client changes «Ключи доступа» (the core tells him once, no AI repair)
    // only a step that sends a key (or the browser's session): a public API's 403 to the node's address is an ordinary error
    if ((res.status === 401 || res.status === 403) && (named.length || s.with_cookies)) {
      if (s.optional) { this.vars[into] = null; this.log(`необязательный API отклонил доступ (${res.status}); будет использован следующий источник`); return; }
      throw new ApiAuthError(this.redact(`доступ к API отклонён (${res.status}): проверьте ключ в «Ключах доступа» задания — ${method} ${shown}`));
    }
    if (res.status < 200 || res.status >= 300) {
      // the first 300 characters of the answer: what the AI repairing the step needs to see (keys blanked out)
      const why = this.redact(`API ${method} ${shown} ответил ${res.status}: ${text.replace(/\s+/g, " ").trim().slice(0, 300)}`);
      if (s.optional) { this.vars[into] = null; this.log(`${why} — шаг необязательный`); return; }
      // too many requests or the API itself is down: the core retries later, a repair would only rewrite a working step
      if (res.status === 429 || res.status >= 500) { const err = new Error(why); err.code = "ENVIRONMENT"; throw err; }
      throw new StepError(why, s);
    }
    if (s.submit) { this.submitted = true; this.lastSubmitAt = Date.now(); this.log(`отправлено: ${method} ${shown}`); }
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

  async watchdogValue(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return await this.cond(raw);
    const source = `${raw ?? ""}`.trim();
    const exact = source.match(/^\{\{\s*([a-zA-Z_][\w.]*)\s*(?:\|\s*(url|count|json|lower|upper|trim)\s*)?\}\}$/);
    if (exact && !exact[2]) return getPath(this.vars, exact[1]);
    if (/^[a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w]*)*$/.test(source)) {
      const value = getPath(this.vars, source);
      if (value !== undefined) return value;
    }
    const rendered = template(source, this.vars).trim();
    if (/^(?:true|false)$/i.test(rendered)) return rendered.toLowerCase() === "true";
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(rendered)) return Number(rendered);
    return rendered;
  }

  watchdogTruthy(value) {
    if (value == null || value === false || value === 0) return false;
    if (typeof value === "string") return !["", "0", "false", "null", "undefined"].includes(value.trim().toLowerCase());
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  }

  async watchdog(s) {
    const value = await this.watchdogValue(s.check);
    const rows = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : this.watchdogTruthy(value) ? [value] : [];
    const numericCount = typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
    const minimum = Math.max(1, Number(s.min_count) || 1);
    let qualifying = rows;
    let maxAgeHours = null;
    const dateField = `${s.date || ""}`.trim();
    if (Number(s.max_age_hours) > 0) {
      maxAgeHours = Math.max(0.1, Number(s.max_age_hours));
      const datePath = dateField.replace(/^item\./, "");
      const now = Date.now(), maxAgeMs = maxAgeHours * 3600000;
      qualifying = rows.filter((row) => {
        const rawDate = row && typeof row === "object" ? getPath(row, datePath) : null;
        const dateText = `${rawDate ?? ""}`.trim();
        const numericDate = typeof rawDate === "number" || /^\d{10,13}$/.test(dateText);
        const numericTimestamp = typeof rawDate === "number" ? rawDate : Number(dateText);
        const timestamp = numericDate ? (numericTimestamp < 100000000000 ? numericTimestamp * 1000 : numericTimestamp) : Date.parse(dateText);
        return Number.isFinite(timestamp) && now - timestamp <= maxAgeMs && now - timestamp >= -300000;
      });
    }
    const sample = rows.slice(0, 3).map((row) => {
      const rawDate = row && typeof row === "object" && dateField ? getPath(row, dateField.replace(/^item\./, "")) : null;
      const url = row && typeof row === "object" ? row.url || row.href || "" : "";
      const title = row && typeof row === "object" ? row.title || row.text || row.name || "" : "";
      return { ...(rawDate != null && rawDate !== "" ? { date: this.redact(`${rawDate}`).slice(0, 80) } : { date: "unreadable" }),
        ...(title ? { title: this.redact(`${title}`).slice(0, 180) } : {}), ...(url ? { url: traceUrl(this.redact(`${url}`)) } : {}) };
    });
    const pageUrl = traceUrl(await Promise.resolve().then(() => this.driver?.url?.()).catch(() => "") || "");
    const observedCount = numericCount ?? rows.length;
    const qualifyingCount = maxAgeHours ? qualifying.length : observedCount;
    const evidence = this.redact({ page_url: pageUrl, observed_count: observedCount, qualifying_count: qualifyingCount, min_count: minimum,
      ...(maxAgeHours ? { max_age_hours: maxAgeHours, date_field: dateField } : {}), sample });
    const passed = qualifyingCount >= minimum && this.watchdogTruthy(value);
    if (this.watchdogEvidence.length < 20) this.watchdogEvidence.push(evidence);
    if (passed) {
      this.watchdogPassed = true;
      this.log("проверка сторожа пройдена", { kind: "watchdog", outcome: "passed", evidence });
      return;
    }
    const problem = this.redact(template(s.problem || "Проверка сторожа не пройдена", this.vars)).slice(0, 700);
    const countText = maxAgeHours ? `свежих результатов ${qualifying.length}, найдено всего ${observedCount}` : `результатов ${observedCount}`;
    const message = `${problem} (${countText}, требуется не меньше ${minimum}${maxAgeHours ? ` за ${maxAgeHours} ч.` : "."})`;
    this.log(message, { kind: "watchdog", outcome: "failed", evidence });
    throw new WatchdogFailed(message, evidence);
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
        let item = getPath(this.vars, "item") || getPath(this.vars, "comment") || getPath(this.vars, "reply") || {};
        const isCommentItem = Boolean(item && typeof item === "object"
          && (item.comment_id || item.parent_id || item.permalink || item.comment_url || item.comment_text));
        const itemTargetContext = commentTargetContext(item, this.job);
        if (isCommentItem && itemTargetContext.tenantMismatch) throw new StepError("persona_reply остановлен: tenant комментария не совпадает с tenant задания", s);
        let text = `${resolve(s.text) || ""}`;
        const detailUnavailable = item?._detail_unavailable === true;
        const apiProject = item?._detail_source === "freelancehunt_api_v2";
        if (detailUnavailable && !apiProject) text = "";
        // a comment without text: the open page counts only when it is the comment's own publication
        else if (!text.trim() && !apiProject && (!isCommentItem || samePublicationUrl(commentSourceUrl(item, url), typeof this.driver.url === "function" ? await this.driver.url().catch(() => "") : "")))
          text = `${await this.driver.pageText().catch(() => "") || ""}`;
        if (item && typeof item === "object" && (item.comment_id || item.parent_id || item.permalink || item.comment_url)
          && (!item.video_title && !item.post_title && !item.publication_title || !item.video_description && !item.post_description && !item.publication_description)
          && typeof this.driver.read === "function") {
          const expectedUrl = commentSourceUrl(item, url);
          const currentUrl = typeof this.driver.url === "function" ? await this.driver.url().catch(() => "") : "";
          const samePage = samePublicationUrl(expectedUrl, currentUrl);
          let pageContext = this.commentContextCache?.get(expectedUrl) || null;
          const allowedHost = (host) => this.domains.some((domain) => host === `${domain}`.toLowerCase() || host.endsWith(`.${`${domain}`.toLowerCase()}`));
          let canVisit = false;
          try { const target = new URL(expectedUrl); canVisit = target.protocol === "https:" && allowedHost(target.hostname.toLowerCase()); } catch {}
          if (!pageContext && (samePage || canVisit)) {
            let reachedExpected = samePage;
            try {
              if (!samePage && currentUrl && typeof this.driver.goto === "function") {
                await this.driver.goto(expectedUrl).catch(() => null);
                const navigatedUrl = typeof this.driver.url === "function" ? await this.driver.url().catch(() => "") : "";
                reachedExpected = samePublicationUrl(expectedUrl, navigatedUrl);
              }
              if (reachedExpected) {
                const meta = async (selector) => `${await this.driver.read(selector, { attr: "content", timeout: 1200 }).catch(() => "") || ""}`.trim();
                const title = await meta('meta[property="og:title"]') || await meta('meta[name="twitter:title"]');
                const description = await meta('meta[property="og:description"]') || await meta('meta[name="description"]');
                const videoPost = /(?:youtu\.be|youtube\.com|tiktok\.com|instagram\.com\/(?:reel|reels)\/)/i.test(expectedUrl);
                pageContext = { title, description, videoPost };
                (this.commentContextCache ||= new Map()).set(expectedUrl, pageContext);
              }
            } finally {
              if (!samePage && currentUrl && typeof this.driver.goto === "function") await this.driver.goto(currentUrl).catch(() => null);
            }
          }
          if (pageContext) {
            const { title, description, videoPost } = pageContext;
            if (title || description) item = { ...item, ...(!item.post_title && !item.video_title ? (videoPost ? { video_title: title } : { post_title: title }) : {}),
              ...(!item.post_description && !item.video_description ? { post_description: description } : {}) };
          }
        }
        if (item && typeof item === "object") {
          const post = getPath(this.vars, "post") || getPath(this.vars, "video") || getPath(this.vars, "publication") || {};
          const first = (...values) => values.map((v) => `${v ?? ""}`.trim()).find(Boolean) || "";
          const title = first(item.video_title, item.post_title, item.publication_title, item.parent_title, item.post_text?.split("\n")[0], post.video_title, post.title, post.name, post.post_text?.split("\n")[0]);
          const description = first(item.video_description, item.post_description, item.publication_description, item.post_text, post.video_description, post.description, post.caption, post.post_text);
          const commentText = first(item.text, item.comment_text, item.comment, resolve(s.text));
          const parentComment = first(item.parent_comment_text, item.parent_text, item.thread_parent_text, item.parent_comment?.text, item.thread?.parent?.text);
          const transcript = first(item.video_transcript_summary, item.transcript_summary, item.video_summary, item.script_summary);
          const isVideo = Boolean(item.video_id || item.video_title || item.video_description || post.video_id || post.video_title);
          const context = [
            title ? `${isVideo ? "Комментарий к ролику" : "Комментарий к публикации"} «${title.slice(0, 300)}»${commentText ? `: ${commentText}` : ""}` : (commentText ? `Комментарий: ${commentText}` : ""),
            description ? `Описание публикации: ${description.slice(0, 1500)}` : "",
            transcript && isVideo ? `Краткое содержание сценария/транскрипта видео: ${transcript.slice(0, 2000)}` : "",
            parentComment ? `Комментарий, на который отвечают: ${parentComment.slice(0, 2000)}` : "",
          ].filter(Boolean).join("\n");
          if (context) text = `${context}${text.trim() && !text.includes(commentText) ? `\n\n${text}` : ""}`;
          const isComment = Boolean(item.comment_id || item.parent_id || item.permalink || item.comment_url || item.comment_text);
          const projectContext = isComment ? "" : [
            item.title ? `Название проекта: ${item.title}` : "",
            item.description ? `Описание проекта: ${item.description}` : "",
            item.budget_text ? `Бюджет проекта: ${item.budget_text}` : "",
            item.skills_text ? `Навыки проекта: ${item.skills_text}` : "",
          ].filter(Boolean).join("\n");
          if (projectContext) text = `${projectContext}${text.trim() ? `\n\n${text}` : ""}`;
          if (detailUnavailable && !apiProject) text = `${text.trim()}\n\nПолная страница проекта недоступна после проверки Cloudflare. Оцени проект по тексту карточки ленты; не отказывайся только из-за недоступности полной страницы.`.trim();
        }
        text = text.slice(0, 8000);
        if (!text.trim()) throw new StepError("persona_reply: на открытой странице нет текста для оценки", s);
        const key = `${getPath(this.vars, "item.key") || ""}`;
        const stepPath = [this.currentStep?.aiPath || this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", key].filter(Boolean).join("|");
        let instruction = `${resolve(s.instruction) || ""}`;
        if (/^(?:www\.)?jobs\.wordpress\.net$/iu.test(hostOf(url))) {
          instruction = `${instruction.slice(0, 3500)}\nДля вакансии используй только заголовок и требования, явно указанные на полной странице. Не выводи навыки из роли, компании или категории и не упоминай в отклике навык, которого нет в тексте вакансии.`;
        } else instruction = instruction.slice(0, 4000);
        const itemKey = `${item?.key || ""}`.slice(0, 190);
        const outerContext = Object.fromEntries(["post", "video", "publication"].map((key) => [key, getPath(this.vars, key)]).filter(([, value]) => value && typeof value === "object"));
        const postContext = outerContext.video || outerContext.post || outerContext.publication || {};
        const itemWithContext = item && typeof item === "object" ? { ...item,
          ...(!item.post_title && !item.video_title && (item.post_text || postContext.title || postContext.post_text) ? { post_title: `${item.post_text || postContext.title || postContext.post_text}`.split("\n")[0].slice(0, 180) } : {}),
          ...(!item.post_description && (item.post_text || postContext.description || postContext.caption || postContext.post_text) ? { post_description: item.post_text || postContext.description || postContext.caption || postContext.post_text } : {}),
          ...(isCommentItem ? { comment_target: itemTargetContext.target } : {}) } : null;
        const personaPayload = this.redact({ persona_id: `${resolve(s.persona_id) || ""}`.slice(0, 80), url: this.redact(url), text: this.redact(text), instruction,
          item_key: itemKey, item: itemWithContext ? { ...itemWithContext, ...outerContext } : outerContext, step_path: stepPath, ...(s.guards ? { guards: s.guards } : {}) });
        let result = await this.api.personaReply(personaPayload);
        this.checkStop();
        if (result?.status === "skipped" && result?.outcome === "author_dry_run") {
          const value = { status: "skipped", dry: true, outcome: "author_dry_run", reason: `${result?.reason || "persona_reply пропущен в пробном запуске"}`.slice(0, 1000) };
          this.vars[s.into || "persona_reply"] = value;
          this.log(value.reason, { kind: "step", outcome: "skipped", dry: true });
          return;
        }
        if (result?.error) throw new StepError(`Личность не подготовила решение: ${`${result.error}`.slice(0, 300)}`, s);
        let reason = `${result?.reason || ""}`.slice(0, 1000);
        let decision = result?.decision === "respond" ? "respond" : result?.decision === "skip" ? "skip" : "";
        if (!decision) throw new StepError("persona_reply вернул неизвестное решение", s);
        const validSkipEvidence = (candidate) => ["mobile_apps", "blockchain", "ads_without_technology", "protection_bypass", "not_it",
          "mandatory_python", "mandatory_django", "mandatory_react", "mandatory_dotnet", "mandatory_java", "mandatory_1c", "mandatory_office",
          "mandatory_oral_language_other_than_ru_uk"].includes(`${candidate?.skip_reason_code || ""}`)
          && `${candidate?.skip_quote || ""}`.trim() !== "" && text.includes(`${candidate.skip_quote}`.trim());
        let freelancer = false;
        try {
          const currentUrl = url || (typeof this.driver?.url === "function" ? await this.driver.url() : "");
          freelancer = /(^|\.)freelancer\.com$/iu.test(new URL(currentUrl).hostname);
        } catch {}
        const saysSkip = (candidate) => candidate?.decision === "skip" || /^\s*(?:пропуск|skip)(?:\s*[:—-]|\s*$)/iu.test(`${candidate?.reason || ""}`);
        const validSkip = decision === "skip" && validSkipEvidence(result);
        // jev_offer: the three answers of the classifier are the owner's whole decision, there is no closed list to quote
        if (freelancer && !s.jev_offer && saysSkip(result) && !validSkip) {
          // A rejected skip gets one focused re-ask. Clear any earlier item's submit permit before asking;
          // the second answer is always a review draft, even if it contains a reply.
          this.allowSubmit = false;
          this.decision = { action: "draft", allow_submit: false, reply: "", score: 0 };
          this.log("отклонённый пропуск Freelancer: повторно прошу подготовить черновик");
          const second = await this.api.personaReply({ ...personaPayload, review_only: true,
            instruction: `${instruction}\n\nПропуск не подтверждён точной цитатой и кодом из списка. Повторно оцени только факты проекта и подготовь черновик отклика для проверки владельцем. Не отправляй ставку.`.slice(0, 4000) });
          this.checkStop();
          if (second?.error) throw new StepError(`Личность не подготовила черновик: ${`${second.error}`.slice(0, 300)}`, s);
          result = { ...second, decision: "respond", allow_submit: false, approval_required: true,
            reply: `${second?.reply || result?.reply || "Не удалось подготовить отклик автоматически. Проверьте проект и составьте текст вручную."}` };
          reason = `${result?.reason || ""}`.slice(0, 1000);
          decision = "respond";
        }
        const skipReasonCode = `${result?.skip_reason_code || ""}`;
        const skipQuote = `${result?.skip_quote || ""}`;
        const finalValidSkip = decision === "skip" && validSkipEvidence(result);
        if (decision === "skip" && !s.jev_offer && result?.skip_policy !== "off" && !finalValidSkip) {
          decision = "respond";
          this.log("пропуск без основания из списка — отклик");
        }
        const rawReply = decision === "respond" ? `${result?.reply || ""}` : "";
        const hasRequiredBlocks = Array.isArray(result?.blocks_used) && result.blocks_used.length > 0;
        const value = { decision, reason, reply: hasRequiredBlocks ? rawReply : rawReply.slice(0, 4000), lang: `${result?.lang || ""}`.slice(0, 20),
          ...(skipReasonCode ? { skip_reason_code: skipReasonCode } : {}), ...(skipQuote ? { skip_quote: skipQuote } : {}) };
        if (decision === "respond" && typeof result?.contact_email === "string" && result.contact_email.trim()) value.contact_email = result.contact_email.trim().slice(0, 254);
        if (decision === "respond" && typeof result?.subject === "string" && result.subject.trim()) value.subject = result.subject.trim().slice(0, 250);
        if (decision === "respond" && !value.reply.trim()) throw new StepError("Личность решила откликнуться, но не составила текст", s);
        this.vars[s.into || "persona_reply"] = value;
        if (result?.status === "failed") throw new StepError(`Личность не подготовила отклик: ${reason || "ошибка шага"}`, s);
        if (result?.status === "needs_owner") {
          this.log(`черновик ждёт одобрения владельца: ${value.reason || "личность подготовила отклик"}`);
          const pending = new Error("persona reply saved for owner approval"); pending.code = "APPROVAL_DRAFT"; throw pending;
        }
        if (decision === "skip") {
          this.decision = { action: "skip", allow_submit: false, reply: "", score: 0, reason: value.reason };
          this.allowSubmit = false;
          this.vars.d = { ...(this.vars.d && typeof this.vars.d === "object" ? this.vars.d : {}), ...value, decision: "skip", action: "skip", allow_submit: false, reply: "", score: 0 };
          this.log(`личность пропустила проект: ${value.reason || "не подходит"}`);
          return;
        }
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
        this.log(`личность подготовила отклик на языке ${value.lang || "проекта"}`);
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
        if (s.purpose === "stripe_payment") {
          const rowId = Number(getPath(this.vars, "item.id")) || 0;
          const stepPath = [this.currentStep?.path || s._p || "", this.where?.item ? `item:${this.where.item}` : "", rowId ? `row:${rowId}` : ""].filter(Boolean).join("|");
          const result = await this.api.demoEmail({ purpose: "stripe_payment", recipient: s.recipient, event_id: template(s.event_id || "", this.vars), step_path: stepPath });
          this.checkStop();
          if (result?.error) throw new StepError(`Письмо Stripe: ${result.error}`, s);
          const value = result?.result ?? result;
          this.vars[s.into || "email"] = value;
          this.log(value?.status === "sent" ? `Письмо Stripe отправлено (${value?.sent || 1})` : `Письмо Stripe: ${value?.status || "пропущено"}`);
          return;
        }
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
          const request = { to, subject, text, ...(replyTo ? { reply_to: replyTo } : {}), ...(sender ? { sender } : {}), ...(contactId ? { contact_id: contactId } : {}),
            item_key: itemKey, action_id: this.permitActionId, step_path: stepPath, pace: true };
          let answer = await this.api.email(request);
          // one letter of a sender per 2–4 minutes: the same action asks again, nothing was sent or reserved yet
          for (let turn = 0; answer?.status === "waiting" && turn < 60; turn++) {
            if (turn === 0) this.log("Пауза 2–4 минуты между письмами одного отправителя");
            const seconds = Math.max(1, Math.min(240, Number(answer.retry_after) || 120));
            await this.pauseCancellable(seconds, seconds);
            answer = await this.api.email(request);
          }
          if (answer?.status === "waiting") answer = { error: "очередь отправителя занята слишком долго; письмо не отправлено", outcome: "not_sent" };
          if (answer?.skipped === true) return { __deliveryOutcome: "skipped", __deliveryError: answer.reason || "условие задания не выполнено",
            __deliveryDetail: { skip_code: answer.skip_code || "rule_skip", reason: answer.reason || "условие задания не выполнено" }, response: answer };
          if (answer?.error) {
            const error = new StepError(`Письмо: ${answer.error}`, send);
            error.deliveryOutcome = answer.outcome === "uncertain" ? "uncertain" : "not_sent";
            throw error;
          }
          return answer?.result ?? answer;
        });
        this.vars[into] = result || { ok: true };
        if (result?.skipped === true) {
          this.log(`Пропущено штатно: ${`${result.reason || "условие задания не выполнено"}`.replace(/^Пропущено штатно:\s*/iu, "")}`);
          return;
        }
        this.log("Письмо отправлено");
        return;
      }
      case "microsoft_meeting": {
        const action = template(s.action || "", this.vars).trim();
        const send = { ...s, submit: action !== "availability" };
        const into = send.into || "meeting";
        if (!this.api.microsoftMeeting) throw new FatalError("шаг microsoft_meeting не поддерживается этим исполнителем: обновите его");
        if (send.submit && this.submitBlocked(send)) { this.vars[into] = null; return; }
        if (send.submit && !(await this.permitted(send))) { this.vars[into] = null; return; }
        const itemKey = this.permitKey ?? `${getPath(this.vars, "item.key") || ""}`;
        const stepPath = [this.currentStep?.path || send._p || "", this.where?.item ? `item:${this.where.item}` : "", itemKey].filter(Boolean).join("|");
        const request = { action,
          ...(send.meeting_id != null ? { meeting_id: template(send.meeting_id, this.vars).trim() } : {}),
          ...(send.subject != null ? { subject: template(send.subject, this.vars) } : {}),
          ...(send.client_name != null ? { client_name: template(send.client_name, this.vars) } : {}),
          ...(send.client_email != null ? { client_email: template(send.client_email, this.vars) } : {}),
          ...(send.starts_at != null ? { starts_at: template(send.starts_at, this.vars) } : {}),
          ...(send.ends_at != null ? { ends_at: template(send.ends_at, this.vars) } : {}),
          ...(send.timezone != null ? { timezone: template(send.timezone, this.vars) } : {}),
          ...(send.pipedrive_deal_id != null ? { pipedrive_deal_id: template(send.pipedrive_deal_id, this.vars).trim() } : {}),
          ...(send.pipedrive_lead_id != null ? { pipedrive_lead_id: template(send.pipedrive_lead_id, this.vars).trim() } : {}),
          item_key: itemKey, action_id: this.permitActionId, step_path: stepPath };
        const result = send.submit ? await this.submitting(send, async () => {
          const answer = await this.api.microsoftMeeting(request);
          if (answer?.error) {
            const error = new StepError(`Microsoft 365: ${answer.error}`, send);
            error.deliveryOutcome = answer.outcome === "uncertain" ? "uncertain" : "not_sent";
            throw error;
          }
          return answer?.result ?? answer;
        }) : await this.api.microsoftMeeting(request);
        this.vars[into] = result || null;
        this.log(action === "availability" ? `Microsoft 365: ${result?.available ? "время свободно" : "время занято"}` : `Microsoft 365: ${result?.status || "готово"}`);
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
          // A held item is resumed only through the task's send path (or its standalone template resume), never by a normal
          // collection run that happens before the ten-minute site-probe interval.
          const held = list.filter((it) => it?.key && this.seenMeta[`${it.key}`]?.hold_reason_code === "cloudflare_challenge");
          if (held.length) {
            const heldKeys = new Set(held.map((it) => `${it.key}`));
            list = list.filter((it) => !heldKeys.has(`${it?.key ?? ""}`));
            this.seenBefore += held.length;
          }
          // the report says why found elements were not judged: seen in earlier runs, or beyond the step's limit
          let total = list.length;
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
          // comment_gate keeps rows in the intake so only_new can remember them; consume its quiet-skip marker
          // before limiting or judging the batch so gated rows cannot reach any nested action.
          const gated = list.filter((it) => it?.collect_status === "skip" || it?.collect_skip_reason || it?.skip_reason);
          if (gated.length) {
            for (const it of gated) {
              const key = `${it?.key ?? ""}`;
              if (key) this.seen.add(key);
              this.skippedKeys.add(key || `missing:${this.skippedKeys.size}`);
              this.credit(key, "skipped");
              if (events && key) this.eventsDone.push(key);
            }
            const gatedSet = new Set(gated);
            list = list.filter((it) => !gatedSet.has(it));
          }
          // Search readers take a fair rotating batch, then randomize that batch on every run.
          // The cursor lives in kept task state, so a long list is covered before a source repeats.
          const fairCap = Math.floor(Number(template(s.fair_cap, this.vars)) || 0);
          if (fairCap > 0 && list.length > fairCap) {
            const cursorKey = String(s.fair_cursor || `for_each:${s.list}`);
            this.kept.__fair_cursors ||= {};
            const priorCursors = this.vars.__fair_cursors && typeof this.vars.__fair_cursors === "object" ? this.vars.__fair_cursors : {};
            const listSize = list.length;
            const start = ((Number(priorCursors[cursorKey] ?? this.kept.__fair_cursors[cursorKey]) || 0) % listSize + listSize) % listSize;
            list = Array.from({ length: fairCap }, (_, i) => list[(start + i) % listSize]);
            this.kept.__fair_cursors[cursorKey] = (start + fairCap) % listSize;
            this.vars.__fair_cursors = { ...priorCursors, [cursorKey]: this.kept.__fair_cursors[cursorKey] };
          }
          if (s.shuffle) {
            for (let i = list.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [list[i], list[j]] = [list[j], list[i]];
            }
          }
          this.seenBefore += total - list.length;
          const cap = Math.min(Number(template(s.limit, this.vars)) || 20, 500, this.itemCap || 500);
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
          if (!again) this.clearItemDetailReads();
          // the element the run was handed over in keeps its variables and its verdict (allowed to send, already sent)
          if (!again) {
            if (it?.key) this.seen.add(`${it.key}`);
            this.vars[s.as || "item"] = it;
            if (this.approvedMainStep) {
              const approved = this.approvedSendByKey?.get(`${it?.key || ""}`) || {};
              const persona = approved.persona || {};
              this.vars.d = { action: "send", reply: approved.reply, allow_submit: true, score: 100,
                ...(typeof persona.contact_email === "string" && persona.contact_email.trim() ? { contact_email: persona.contact_email.trim().slice(0, 254) } : {}),
                ...(typeof persona.subject === "string" && persona.subject.trim() ? { subject: persona.subject.trim().slice(0, 250) } : {}) };
            }
            if (events) {
              const script = it?.key ? this.eventTaskVariables[it.key] : null, scoped = {};
              if (typeof script === "string") for (const name of this.eventTaskVariableNames) if (typeof name === "string") scoped[name] = script;
              this.vars.task = { ...this.baseTaskVariables, ...scoped };
            }
            if (!inner) {
              // ADR 246: the core grants this only for an owner-enabled webhook template run whose checked mode sends (send/submit).
              // Scope it to this mapped webhook event; submitting steps still request their normal action_id permit.
              this.allowSubmit = this.webhookTemplateSubmit;
              this.submitted = false; this.publishedText = ""; this.publishedUrl = ""; this.publishConfirmed = false; this.vars.publish_confirmed = false; this.decision = null; this.permitKey = null; this.permitActionId = null; this.failureStep = null; this.failureError = null; this.currentStep = null;
            }
          }
          again = false;
          const pendingVerification = !inner && !this.dry && !this.explore && it?.key
            && !!this.seenMeta[`${it.key}`]?.pending_verification;
          if (pendingVerification) {
            const verification = await this.verifyPendingItem(it, `${it.key}`);
            if (verification !== "not_sent") {
              if (events) this.eventsDone.push(`${it.key}`);
              await this.yieldFn();
              continue;
            }
          }
          const previousCard = this.currentBlockCard;
          const previousItemKey = this.currentItemKey;
          this.currentItemKey = `${it?.key ?? ""}`;
          const trackedCard = this.blockTest && !it?.enriched_full_card ? { url: `${it?.url || ""}`, opened: false, text: "", error: "" } : null;
          if (trackedCard) this.currentBlockCard = trackedCard;
          try {
            const pendingSelector = it && typeof it === "object" ? this.pendingEnrich.get(it) : null;
            if ((s.enrich_full_card || pendingSelector !== undefined) && !it?.enriched_full_card) await this.enrichItem(it, s.card_selector || pendingSelector || "", await this.driver.url().catch(() => ""));
            await this.run(s.steps);
          } catch (e) {
            if (e?.code === "FATAL") {
              if (!inner && e?.deliveryOutcome === "not_sent") await this.record(this.permitKey ?? `${it?.key ?? ""}`, false, `${e?.message || e}`.slice(0, 300));
              throw e;
            }
            if (e?.code === "SKIP_ITEM") { if (events && it?.key) this.eventsDone.push(`${it.key}`); await this.yieldFn(); continue; }
            if (e?.code === "OWNER_HOLD") {
              const heldKey = this.permitKey ?? `${it?.key ?? ""}`;
              await this.recordHeld(heldKey, e);
              if (events && it?.key) this.eventsDone.push(`${it.key}`);
              await this.yieldFn();
              continue;
            }
            const bidSkipReason = (e?.code === "BID_TARGET_SKIPPED" || (e?.code === "STOP_RUN" && e.mode === "skipped")) ? `${e.skipReason || e.message}` : await this.closedBidFailure(e);
            if (bidSkipReason) {
              if (inner) { const skip = e?.code === "BID_TARGET_SKIPPED" ? e : new Error(bidSkipReason); skip.code = "BID_TARGET_SKIPPED"; skip.skipReason = bidSkipReason; throw skip; }
              const failedKey = this.permitKey ?? `${it?.key ?? ""}`;
              this.skippedKeys.add(failedKey || `missing:${this.skippedKeys.size}`); this.credit(failedKey, "skipped");
              await this.recordSkippedBid(failedKey, bidSkipReason);
              await this.yieldFn();
              continue;
            }
            if (e?.code === "POLICY_PENDING" && `${e.itemKey || ""}` === `${it?.key || ""}`) {
              if (events && it?.key) this.eventsDone.push(`${it.key}`);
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
            this.currentItemKey = previousItemKey;
            if (trackedCard) { this.cardReads.push(trackedCard); this.currentBlockCard = previousCard; }
          }
          if (inner) { if (events && it?.key) this.eventsDone.push(`${it.key}`); await this.yieldFn(); continue; }
          if (this.decision?.action === "send" && !this.dry) {
            if (this.submitted) this.credit(this.permitKey ?? `${it?.key ?? ""}`, "sent");
            await this.record(this.permitKey ?? `${it?.key ?? ""}`, this.submitted, this.submitted ? "" : this.missingSubmitReason());
          }
          if (events && it?.key) this.eventsDone.push(`${it.key}`);
          await this.yieldFn();
          if (nth < list.length && s.between_min != null) {
            const chance = Math.max(0, Math.min(1, Number(template(s.long_pause_chance, this.vars)) || 0));
            const long = chance > 0 && Math.random() < chance;
            const min = Number(template(long ? s.long_pause_min : s.between_min, this.vars));
            const max = Number(template(long ? s.long_pause_max : s.between_max, this.vars));
            if (Number.isFinite(min) && Number.isFinite(max)) await this.pauseCancellable(min, max);
          }
          // the save cap was reached inside this element: it is settled now, the run ends
          if (this.capStop) throw new StopRun("ok", this.capStop);
        }
        } finally { if (events) this.vars.task = { ...this.baseTaskVariables }; this.loopStack.pop(); this.stack.pop(); this.inh.pop(); }
        if (loop.empty && (loop.empty >= 2 && loop.empty > nth / 2 || loop.empty === nth)) {   // every page empty counts too: a webhook or a chained task brings one element per run
          const why = `«Прочитать поля» вернул пустые поля на ${loop.empty} из ${nth} страниц: похоже, вёрстка страниц изменилась`;
          if (!this.dry && !this.explore) throw new StepError(why, s);
          (this.extractIssues ||= []).push(`extract: ${why}`);
        }
        return;
      }
      case "comment_gate": {
        const list = getPath(this.vars, s.list);
        setPath(this.vars, s.list, gateCommentRows(list, Number(template(s.max_age_days ?? 30, this.vars)) || 30, Date.now(), template(s.owner_author ?? "", this.vars)));
        return;
      }
      case "decide": {
        if (this.approvedMainStep) {
          const decision = { ...(this.vars[s.into || "d"] || this.vars.d || {}), action: "send", allow_submit: true, score: 100 };
          this.decision = decision; this.allowSubmit = !this.dry; this.vars[s.into || "d"] = decision; this.vars.d = { ...(this.vars.d || {}), ...decision };
          this.log("решение владельца: отправить", { key: `${getPath(this.vars, "item.key") || ""}` });
          return;
        }
        const currentCard = this.currentItem();
        const currentCardUrl = `${currentCard?.url || currentCard?.href || ""}`;
        if (currentCard && /^https?:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/jobs\/(?:view\/\d+|search\/)/i.test(currentCardUrl)
          && this.linkedinJobDescriptionReads.get(currentCard) !== true) {
          const key = `${getPath(this.vars, "item.key") || currentCardUrl}`;
          const d = { action: "skip", score: 0, reason: "Полное описание вакансии LinkedIn не прочитано или не совпало с выбранной вакансией; оценка по одному заголовку запрещена." };
          this.decided += 1; this.decisionKeys.add(sourceKeySig(key)); this.credit(key, "decided"); this.skippedKeys.add(key); this.credit(key, "skipped");
          this.decision = d; this.allowSubmit = false; this.vars[s.into || "d"] = d; this.vars.d = { ...(this.vars.d || {}), ...d };
          this.log("оценка пропущена: полное описание LinkedIn не подтверждено", { key });
          return;
        }
        if (this.decided >= this.maxDecides) { this.vars[s.into || "d"] = { action: "skip", score: 0, reason: "лимит оценок за запуск" }; this.decision = null; this.allowSubmit = false; return; }
        const merged = {};
        for (const name of s.input || ["item"]) { const v = getPath(this.vars, name); if (v && typeof v === "object") Object.assign(merged, v); else if (v != null) merged[name] = v; }
        if (this.isT176ArticleSource() && this.itemDetailRead?.item === this.currentItem()) {
          if (this.itemDetailRead.readError) merged.article_read_error = this.itemDetailRead.readError;
          if (this.itemDetailRead.sourceUrl) merged.canonical_url = merged.source_url = this.itemDetailRead.sourceUrl;
        }
        const comment = getPath(this.vars, "comment") || (merged.comment_id || merged.parent_id || merged.permalink || merged.comment_url ? merged : null);
        if (comment) {
          const commentTarget = commentTargetContext({ ...merged, ...comment }, this.job);
          if (commentTarget.tenantMismatch) throw new StepError("decide остановлен: tenant комментария не совпадает с tenant задания", s);
          merged.comment_target = commentTarget.target;
          const post = getPath(this.vars, "post") || getPath(this.vars, "video") || getPath(this.vars, "publication") || {};
          if ((!comment.video_title && !comment.post_title && !comment.publication_title || !comment.video_description && !comment.post_description && !comment.publication_description)
            && typeof this.driver.read === "function") {
            const expectedUrl = commentSourceUrl({ ...merged, ...comment }, currentCardUrl);
            const currentUrl = typeof this.driver.url === "function" ? await this.driver.url().catch(() => "") : "";
            const samePage = samePublicationUrl(expectedUrl, currentUrl);
            let canVisit = false;
            try { const target = new URL(expectedUrl); canVisit = target.protocol === "https:" && this.domains.some((domain) => target.hostname.toLowerCase() === `${domain}`.toLowerCase() || target.hostname.toLowerCase().endsWith(`.${`${domain}`.toLowerCase()}`)); } catch {}
            if (samePage || canVisit) {
              let reachedExpected = samePage;
              try {
                if (!samePage && currentUrl && typeof this.driver.goto === "function") {
                  await this.driver.goto(expectedUrl).catch(() => null);
                  const navigatedUrl = typeof this.driver.url === "function" ? await this.driver.url().catch(() => "") : "";
                  reachedExpected = samePublicationUrl(expectedUrl, navigatedUrl);
                }
                if (reachedExpected) {
                  const meta = async (selector) => `${await this.driver.read(selector, { attr: "content", timeout: 1200 }).catch(() => "") || ""}`.trim();
                  const title = await meta('meta[property="og:title"]') || await meta('meta[name="twitter:title"]');
                  const description = await meta('meta[property="og:description"]') || await meta('meta[name="description"]');
                  if (title) merged.post_title = title;
                  if (description) merged.post_description = description;
                }
              } finally {
                if (!samePage && currentUrl && typeof this.driver.goto === "function") await this.driver.goto(currentUrl).catch(() => null);
              }
            }
          }
          const title = `${comment.video_title || comment.post_title || comment.publication_title || merged.video_title || merged.post_title || comment.post_text?.split("\n")[0] || post.title || post.name || post.post_text?.split("\n")[0] || ""}`.trim();
          const description = `${comment.video_description || comment.post_description || comment.publication_description || comment.post_text || merged.video_description || merged.post_description || merged.post_text || post.description || post.caption || post.post_text || ""}`.trim();
          const body = `${comment.text || comment.comment_text || merged.text || merged.comment_text || ""}`.trim();
          const parent = `${comment.parent_comment_text || comment.parent_text || comment.thread_parent_text || comment.parent_comment?.text || merged.parent_comment_text || ""}`.trim();
          const video = Boolean(comment.video_id || comment.video_title || comment.video_description || merged.video_id || merged.video_title);
          const transcript = `${comment.video_transcript_summary || comment.transcript_summary || comment.video_summary || comment.script_summary || merged.video_transcript_summary || ""}`.trim();
          merged.comment_context = [title ? `Комментарий к ${video ? "ролику" : "публикации"} «${title.slice(0, 300)}»${body ? `: ${body}` : ""}` : (body ? `Комментарий: ${body}` : ""),
            description ? `Описание публикации: ${description.slice(0, 1500)}` : "", transcript && video ? `Краткое содержание сценария/транскрипта видео: ${transcript.slice(0, 2000)}` : "",
            parent ? `Комментарий, на который отвечают: ${parent.slice(0, 2000)}` : ""].filter(Boolean).join("\n");
        }
        if (s.guards && (s.guards.min_hourly_budget_usd || s.guards.min_fixed_budget_usd)
          && !Array.isArray(merged.currency_rates) && Array.isArray(this.vars.currency_rates))
          merged.currency_rates = this.vars.currency_rates;
        // judged on a page's text (input «detail») inside a loop over cards: the card's own title and link go along, so a row the
        // core keeps from this verdict is named and linked like the saved ones, not by the page's menu text (24.10.2026)
        const card = getPath(this.vars, "item");
        if (!(s.input || ["item"]).includes("item") && card && typeof card === "object" && (card.title || card.url))
          merged.listing = { ...(card.title ? { title: `${card.title}`.slice(0, 500) } : {}), ...(card.url ? { url: `${card.url}`.slice(0, 2000) } : {}) };
        const key = `${getPath(this.vars, "item.key") || merged.key || ""}`;
        const how = s.instruction ? template(s.instruction, this.vars).slice(0, 4000) : "";
        // the model never sees a key: an API that echoes one has it blanked out here
        // judge:false — the step only registers the element for sending (a ready post): no model call, like the task's «Не оценивать ИИ»
        const d = await this.api.decide(this.redact({ key, data: merged, ...(how ? { instruction: how } : {}), ...(Number(s.input_max_chars) > 0 ? { input_max_chars: Math.min(300000, Number(s.input_max_chars)) } : {}), ...(s.judge === false ? { judge: false } : {}) }), this.dry, this.currentStep.aiPath);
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
      case "router": {
        const routes = Array.isArray(s.steps) ? s.steps.filter((route) => route?.op === "if") : [];
        const back = this.resumeTake("router");
        // Evaluate every filter against the same incoming variables before running branches. Like Make's router, every
        // matching route runs; this interpreter executes those routes in order rather than concurrently.
        const matches = back?.matches || [];
        if (!back) for (let i = 0; i < routes.length; i += 1) if (await this.cond(routes[i].cond || {})) matches.push(i);
        if (!back) this.vars[s.into || "matched_routes"] = matches.map((i) => routes[i]?.route_name || `route_${i + 1}`);
        const frame = { k: "router", matches, i: Math.max(0, Number(back?.i) || 0) };
        this.stack.push(frame);
        try {
          for (let i = frame.i; i < matches.length; i += 1) {
            frame.i = i;
            const route = routes[matches[i]];
            if (route) await this.runIn(route, route.then || []);
            frame.i = i + 1;
          }
        } finally { this.stack.pop(); }
        return;
      }
      case "call": await this.callProcedure(s.name, s); return;
      case "dialog_inbound": {
        if (this.capStop) return;
        const value = getPath(this.vars, s.messages || "messages");
        if (!Array.isArray(value) && (!value || typeof value !== "object")) throw new Error("dialog_inbound messages must be a message or a list");
        const stateName = `${s.cursor_state || "freelancehunt_dialog_cursors"}`;
        const cursors = this.vars[stateName] && typeof this.vars[stateName] === "object" && !Array.isArray(this.vars[stateName])
          ? this.vars[stateName] : (this.vars[stateName] = {});
        const conversation = template(s.conversation || "", this.vars).trim();
        const firstRunHours = Math.max(1, Math.min(72, Number(s.first_run_hours) || 72));
        const nowMs = Date.parse(this.vars.now || "") || Date.now();
        const cutoffMs = nowMs - firstRunHours * 60 * 60 * 1000;
        const messages = (Array.isArray(value) ? value : [value]).slice(0, 500)
          .map((message, index) => {
            if (!message || typeof message !== "object" || Array.isArray(message)) return null;
            const rawAt = message.at || message.sent_at || message.created_at || message.time || "";
            const numericAt = /^\d+(?:\.\d+)?$/u.test(`${rawAt}`) ? Number(rawAt) : null;
            const atMs = numericAt === null ? Date.parse(`${rawAt}`) : (numericAt < 1e12 ? numericAt * 1000 : numericAt);
            return Number.isFinite(atMs) ? { message, index, atMs } : null;
          }).filter(Boolean).sort((a, b) => a.atMs - b.atMs || a.index - b.index);
        const cursorKey = conversation || `${messages[0]?.message?.conversation_id || messages[0]?.message?.thread_id || messages[0]?.message?.conversation_url || ""}`.trim();
        const previous = cursorKey && cursors[cursorKey] && typeof cursors[cursorKey] === "object" ? cursors[cursorKey] : null;
        const previousAt = previous ? Date.parse(previous.at || "") : NaN;
        const cursorPosition = previous ? messages.findIndex((row) => `${row.message.message_id || row.message.id || ""}`.trim() === `${previous.message_id || ""}`) : -1;
        const seen = new Set();
        for (let position = 0; position < messages.length; position += 1) {
          const row = messages[position], message = row.message;
          const source = `${message.source || s.source || message.platform || ""}`.trim().toLowerCase();
          const messageId = `${message.message_id || message.id || ""}`.trim();
          if (!source || !messageId) continue;
          const excludedAuthor = template(s.exclude_author || "", this.vars).trim().toLowerCase();
          if (excludedAuthor && `${message.author || message.author_id || ""}`.trim().toLowerCase() === excludedAuthor) continue;
          if (previous) {
            const newer = cursorPosition >= 0 ? position > cursorPosition : (Number.isFinite(previousAt) && row.atMs > previousAt);
            if (!newer) continue;
          } else if (row.atMs < cutoffMs) continue;
          const key = `dialog:${source}:${messageId}`.slice(0, 190);
          if (seen.has(key)) continue;
          seen.add(key);
          const conversationUrl = template(s.conversation_url || message.conversation_url || message.url || conversation, this.vars).trim();
          const conversationId = `${message.conversation_id || message.thread_id || conversationUrl.match(/\/mailbox\/read\/thread\/([^/?#]+)/iu)?.[1] || conversationUrl}`.trim();
          const data = { ...message, source,
            ...(s.platform ? { platform: template(s.platform, this.vars) } : {}),
            ...(conversationId ? { conversation_id: conversationId } : {}),
            ...(conversationUrl ? { conversation_url: conversationUrl } : {}),
            ...(s.name ? { name: template(s.name, this.vars) } : {}),
            ...(s.project_name ? { project_name: template(s.project_name, this.vars) } : {}),
            ...(message.author == null && message.author_id != null ? { author: `${message.author_id}` } : {}) };
          this.saved.push({ key, data: { _dialog_inbound: data } });
          this.credit(key, "saved");
          if (cursorKey) cursors[cursorKey] = { message_id: messageId, at: new Date(row.atMs).toISOString() };
        }
        return;
      }
      case "dialog_unread_check": {
        const selector = template(s.selector || "", this.vars);
        if (!selector || !this.driver) throw new Error("dialog_unread_check needs a browser selector");
        const unread = (await this.driver.count(selector).catch(() => 0)) > 0;
        this.vars[s.into || "unread_messages"] = unread;
        if (unread) {
          const key = `fh-unread:${this.job.task_id || this.job.id || "task"}:${new Date().toISOString().slice(0, 16)}`;
          this.saved.push({ key, data: { _fh_unread_check: true } });
          this.credit(key, "saved");
        }
        return;
      }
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
          it = this.redact(this.withArticleBody(it));
          const groupKey = facebookGroupKey(it.key || it.url);
          const key = groupKey ? this.facebookGroupItemKey(groupKey) : `${it.key || keyOf(it, "url")}`;
          if (groupKey) {
            this.savedFacebookGroups ||= new Set();
            const alreadySaved = this.seen0.has(key) && (this.seenMeta[key]?.status ?? "saved") === "saved";
            if (alreadySaved || this.savedFacebookGroups.has(groupKey)) continue;
            this.savedFacebookGroups.add(groupKey);
          }
          this.saved.push({ key, data: it }); this.credit(key, "saved");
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
      case "watchdog": return this.watchdog(s);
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
      case "pause": await this.pauseCancellable(Number(template(s.min ?? 2, this.vars)), Number(template(s.max ?? 6, this.vars))); return;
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
      case "hold": {
        const reasonCode = `${s.reason_code || ""}`.trim();
        if (reasonCode !== "cloudflare_challenge") throw new FatalError("неизвестная причина удержания элемента");
        const pageUrl = await this.driver?.url?.().catch(() => "") || "";
        throw new OwnerHold({ reason_code: reasonCode, site: template(s.site_url, this.vars), url: template(s.url, this.vars) || pageUrl,
          reason: template(s.reason, this.vars) || "Сайт просит пройти проверку Cloudflare." });
      }
      case "resolve_site_hold": {
        const siteHost = hostOf(template(s.site_url, this.vars));
        if (!siteHost) throw new FatalError("неверный сайт для закрытия ожидания проверки");
        const itemKey = this.permitKey || `${getPath(this.vars, "item.key") || this.holdKey({ site: template(s.site_url, this.vars), url: template(s.site_url, this.vars) })}`;
        for (const [key, meta] of Object.entries(this.seenMeta)) {
          if (key !== itemKey) continue;
          if (meta?.hold_reason_code !== "cloudflare_challenge" || hostOf(meta?.hold_site) !== siteHost) continue;
          await this.record(key, true);
        }
        return;
      }
      case "try": {
        const sourceTry = hasListSource(s.steps || [], this.program.procedures || {});
        const back = this.resumeTake("try"), frame = { k: "try", b: "steps" };
        this.stack.push(frame);
        try {
          // handed over inside «Если ошибка»: the error was caught on the other executor, its branch goes on here
          if (back?.b === "catch") { frame.b = "catch"; await this.runIn(s, s.catch || []); return; }
          try { await this.runIn(s, s.steps); if (sourceTry) this.completedTryBlocks++; }
          catch (e) {
            if (e?.code === "FATAL" && !e.catchable) throw e;
            // the day's quota is the same for every next source: the run stops at the first refusal (what it found is kept)
            if (e?.dayOver && this.vars.params?.video_idea_origin) throw e;
            // A video operation produces the run's main artifact. ADR 112 may skip a failed data source, but an uncaught
            // video failure must fail the run so the owner never sees an «ok» run without its video.
            const failedOp = this.failureStep?.op || e?.step?.op;
            if (["video_from_text", "video_compose", "video_broll"].includes(failedOp) && !(Array.isArray(s.catch) && s.catch.length)) throw e;
            const skipReason = await this.closedBidFailure(e);
            if (skipReason) { const skip = new Error(skipReason); skip.code = "BID_TARGET_SKIPPED"; skip.skipReason = skipReason; throw skip; }
            if ((CONTROL.includes(e?.code) && !e.catchable) || /Paused|Stopping|Yield/.test(`${e?.name || ""}`)) throw e;
            this.vars.error = this.redact(`${e?.message || e}`).slice(0, 500);
            if (sourceTry && this.caughtTryErrors.length < 100) this.caughtTryErrors.push({
              message: this.vars.error,
              step: this.failureStep || (e?.step?.op ? { op: `${e.step.op}`.slice(0, 40) } : null),
            });
            const sourceId = this.vars.source && typeof this.vars.source === "object" ? `${this.vars.source.id || ""}` : "";
            this.log(`ошибка поймана${sourceId ? ` [source:${sourceId}]` : ""}: ${this.vars.error}`);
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
      case "video_ideas_validate": {
        const attempts = Array.isArray(this.vars.video_idea_source_attempts) ? this.vars.video_idea_source_attempts : [];
        const failures = Array.isArray(this.vars.video_idea_source_failures) ? this.vars.video_idea_source_failures : [];
        if (attempts.length > 0 && failures.length >= attempts.length) {
          const first = this.caughtTryErrors[0];
          const reason = first?.message;
          if (first?.step) this.failureStep = first.step;
          throw new StepError("Instagram: все источники поиска завершились ошибкой."
            + (reason ? " Первая ошибка: " + reason : " Проверьте доступ к аккаунтам Instagram."), first?.step || s);
        }
        const expected = Number(s.minimum_sources) || 2;
        const reads = this.instagramReelReads;
        const requiredReads = reads.map((read) => new Set((read.urls || []).filter(Boolean)));
        const identicalResults = requiredReads.length >= expected && requiredReads.length > 0
          && requiredReads.every((urls) => urls.size === requiredReads[0].size && [...urls].every((url) => requiredReads[0].has(url)));
        if (s.validate_reels && reads.length >= expected && (new Set(reads.flatMap((read) => read.urls)).size <= 1 || identicalResults)) {
          throw new StepError(`Instagram Reels reader returned no valid videos or the same video from every source (${reads.length} profiles checked).`, s);
        }
        return;
      }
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
      case "data_store": {
        const action = ["get", "set", "delete", "list", "clear"].includes(s.action) ? s.action : "get";
        const key = template(s.key || "", this.vars).trim();
        if (["get", "set", "delete"].includes(action) && (!key || key.length > 190 || ["__proto__", "prototype", "constructor"].includes(key)))
          throw new Error("недопустимый ключ хранилища задания");
        const previous = this.vars.__task_data_store;
        const store = {};
        if (previous && typeof previous === "object" && !Array.isArray(previous)) for (const [name, value] of Object.entries(previous))
          if (name.length <= 190 && !["__proto__", "prototype", "constructor"].includes(name)) Object.defineProperty(store, name, { value, enumerable: true, configurable: true, writable: true });
        const into = s.into || "store_result";
        if (action === "get") this.vars[into] = Object.hasOwn(store, key) ? store[key] : null;
        else if (action === "set") {
          const exact = `${s.value ?? ""}`.match(/^\{\{\s*([a-zA-Z_][\w.]*)\s*\}\}$/);
          let value;
          if (exact) {
            value = getPath(this.vars, exact[1]);
            if (value === undefined) throw new Error(`нет переменной ${exact[1]} для хранилища задания`);
          } else {
            const rendered = template(s.value ?? "", this.vars);
            try { value = JSON.parse(rendered); } catch { value = rendered; }
          }
          try { value = JSON.parse(JSON.stringify(value)); }
          catch { throw new Error("значение хранилища должно быть JSON-совместимым"); }
          if (jsonBytes(value) > 12000) throw new Error("значение хранилища больше 12 КБ");
          if (!Object.hasOwn(store, key) && Object.keys(store).length >= 100) throw new Error("хранилище задания содержит максимум 100 ключей");
          const candidate = { ...store };
          Object.defineProperty(candidate, key, { value, enumerable: true, configurable: true, writable: true });
          if (jsonBytes(candidate) > 14000) throw new Error("хранилище задания больше 14 КБ");
          this.vars.__task_data_store = candidate;
          this.kept.__task_data_store = candidate;
          this.vars[into] = value;
        } else if (action === "delete") {
          const existed = Object.hasOwn(store, key);
          if (existed) delete store[key];
          this.vars.__task_data_store = store;
          this.kept.__task_data_store = store;
          this.vars[into] = existed;
        } else if (action === "clear") {
          this.vars.__task_data_store = {};
          this.kept.__task_data_store = this.vars.__task_data_store;
          this.vars[into] = true;
        } else this.vars[into] = Object.keys(store).sort().map((name) => ({ key: name, value: store[name] }));
        return;
      }
      case "ai": {
        // «Запрос к ИИ»: the instruction plus the collected data (the named variables, or everything collected so far)
        const data = {};
        const names = (s.input && s.input.length) ? s.input : Object.keys(this.vars).filter((k) => !["params", "targets", "events", "__task_data_store"].includes(k));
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
        // max_chars: a platform limit (YouTube title 100, our titles 70) the model sometimes ignores (task 254, 12.11.2026:
        // a 107-character title stopped the upload) — one rewrite is allowed, then the text fails without being truncated.
        let maxChars = Number(s.max_chars) > 0 ? Math.floor(Number(s.max_chars)) : 0;
        // Task templates can be dynamically supplied and may omit this field; Freelancer proposals always have a 1500-character cap.
        if (!maxChars || maxChars > 1500) {
          let currentUrl = "";
          try { currentUrl = `${await d.url() || ""}`; } catch {}
          const candidateUrl = currentUrl && currentUrl !== "about:blank" ? currentUrl : `${getPath(this.vars, "item.url") || ""}`;
          try {
            const address = new URL(candidateUrl);
            if (/(^|\.)freelancer\.com$/iu.test(address.hostname) && /\/projects?\//iu.test(address.pathname)) maxChars = 1500;
          } catch {}
        }
        if (maxChars && [...`${r?.text || ""}`.trim()].length > maxChars) {
          const long = `${r.text}`.trim();
          try {
            r = { ...r, text: await fitTextToLimit(long, { label: "ИИ", limit: maxChars, rewrite: async (text, limit, links) => {
              const shorter = await this.api.ai(this.redact({ instruction: `Сократи текст до ${limit} знаков, сохранив смысл и язык. Сохрани ссылки в точности, если они нужны по правилам задания. Верни только новый текст, без кавычек и пояснений.`, data: { text, required_links: links }, step_path: this.currentStep.aiPath }));
              return shorter?.error ? "" : shorter?.text;
            }}) };
          } catch (error) { throw new StepError(`${error?.message || error}`, s); }
          this.log(`ИИ → ${s.into || "ai"}: ответ длиннее ${maxChars} знаков (${long.length}), сокращён одной попыткой`);
        }
        this.vars[s.into || "ai"] = r?.text || "";
        if (typeof r?.helper_text === "string" && r.helper_text) setPath(this.vars, "helper.text", r.helper_text);
        this.log(r?.error ? `запрос к ИИ: ${r.error}` : `ИИ → ${s.into || "ai"}: ${`${r?.text || ""}`.slice(0, 80)}`);
        return;
      }
      case "platform_policy_check": {
        const platform = template(s.platform, this.vars).trim().toLowerCase();
        const item = this.vars.item && typeof this.vars.item === "object" ? this.vars.item : {};
        const itemKey = `${item.key || this.permitKey || ""}`.slice(0, 190);
        const payload = {platform, title: template(s.title, this.vars).slice(0, 500), description: template(s.description, this.vars).slice(0, 12000),
          item_key: itemKey, item, step_path: this.currentStep.aiPath || this.currentStep.path};
        let result;
        try {
          if (!this.api.ai) throw new Error("platform_policy_check_not_supported");
          result = await this.api.ai(this.redact({instruction: "", data: {platform_policy_check: payload}, step_path: payload.step_path}));
          if (result?.error) throw new Error("platform_policy_check_failed");
        } catch {
          const error = new Error("Проверка политики платформы временно недоступна; событие будет повторено.");
          error.code = "ENVIRONMENT";
          throw error;
        }
        const valid = result && ["low", "medium", "high"].includes(result.risk) && Array.isArray(result.reasons) && result.reasons.every((x) => typeof x === "string")
          && Array.isArray(result.rule_refs) && result.rule_refs.every((x) => typeof x === "string") && typeof result.suggested_change === "string";
        if (!valid) result = {risk: "high", reasons: ["Ответ проверки политики платформы повреждён; публикация остановлена."], rule_refs: [], suggested_change: "", item_key: itemKey, requires_approval: true};
        this.vars[s.into || "policy"] = result;
        if (result.risk === "high") {
          const error = new Error("Публикация остановлена и ждёт явного решения владельца.");
          error.code = "POLICY_PENDING"; error.itemKey = itemKey;
          throw error;
        }
        this.log(`Проверка правил ${platform}: риск ${result.risk}`);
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
      case "transcribe": {
        const started = Date.now(), into = s.into || "transcript", source = template(s.source || "", this.vars).trim();
        const headers = {};
        for (const [name, value] of Object.entries(s.headers || {})) {
          const tokens = [];
          const masked = `${value}`.replace(/\{\{\s*secret\.[A-Z0-9_]+\s*\}\}/g, (ref) => { const token = `__AIW_SECRET_REF_${tokens.length}__`; tokens.push([token, ref]); return token; });
          let rendered = template(masked, this.vars);
          for (const [token, ref] of tokens) rendered = rendered.replaceAll(token, ref);
          headers[name] = rendered.replace(/[\r\n]+/g, " ");
        }
        const payload = { source, headers, language: template(s.language || "auto", this.vars) || "auto", max_minutes: Math.min(60, Math.max(1, Number(s.max_minutes) || 60)), timestamps: !!s.segments_into, step_path: this.currentStep.path };
        try {
          if (!this.api.transcribe) throw new Error("transcribe_not_supported");
          const result = await this.api.transcribe(payload);
          if (result?.error) throw new Error(result.message || result.error);
          if (typeof result?.text !== "string" || !result.text.trim()) throw new Error("empty_transcript");
          setPath(this.vars, into, result.text);
          if (s.segments_into) setPath(this.vars, s.segments_into, Array.isArray(result.segments) ? result.segments : []);
          this.log(`Аудио расшифровано → ${into}`, { duration_seconds: result.duration_seconds ?? null, chunks: result.chunks ?? 1, processing_seconds: (Date.now() - started) / 1000 });
        } catch (error) {
          const message = this.redact(`${error?.code || error?.message || "transcription_failed"}`).slice(0, 300) || "transcription_failed";
          setPath(this.vars, into, { error: message });
          this.log(`Расшифровка аудио: ${message}`);
          if (s.required) throw new StepError(`Расшифровать аудио: ${message}`, s);
        }
        return;
      }
      case "youtube_transcript": {
        const into = s.into || "transcript";
        const started = Date.now();
        const url = template(s.url, this.vars).trim();
        const languages = template(s.languages || "auto", this.vars).trim() || "auto";
        const key_source = s.key_source || "auto";
        const payload = this.redact({ url, languages, key_source, step_path: this.currentStep.path });
        const attempts = [];
        let hosted = null, captions = null, recognized = null;
        const record = (entry) => {
          if (!entry || typeof entry !== "object") return;
          const safe = { ...entry };
          delete safe.text; delete safe.url; delete safe.proxy; delete safe.proxy_url;
          attempts.push(safe);
          const source = this.redact(`${safe.provider || safe.source || "YouTube"}`).slice(0, 60);
          const status = this.redact(`${safe.status || "attempted"}`).slice(0, 60);
          this.log(`YouTube transcript ${source}: ${status}`, Number.isFinite(Number(safe.remaining)) ? { remaining: Number(safe.remaining) } : {});
        };
        // the core's knowledge base: this server's own captions reader or recognizer only, the lines with their times as rows of text
        if (s.via === "node_captions" || s.via === "node_audio") {
          let local = null;
          try {
            local = this.api.youtubeTranscriptLocal ? await this.api.youtubeTranscriptLocal({ url, languages, mode: s.via === "node_audio" ? "whisper" : "captions",
              max_duration_seconds: Number(s.max_seconds) || 3600, local_timeout_seconds: 2000 }) : { error: "transcript_runtime_not_supported" };
          } catch (error) { local = { error: this.redact(`${error?.code || error?.message || "provider_unavailable"}`).slice(0, 100) || "provider_unavailable" }; }
          for (const attempt of Array.isArray(local?.attempts) ? local.attempts : []) record(attempt);
          const lines = (Array.isArray(local?.segments) ? local.segments : []).filter((line) => Array.isArray(line) && `${line[1] || ""}`.trim())
            .map(([start, text]) => `${Number(start) || 0}\t${`${text}`.replace(/\s+/g, " ").trim()}`);
          if (!lines.length && typeof local?.text === "string" && local.text.trim()) lines.push(`0\t${local.text.replace(/\s+/g, " ").trim()}`);
          const parts = [];
          for (const line of lines) {
            if (!parts.length || parts[parts.length - 1].length + line.length > 60000) parts.push("");
            parts[parts.length - 1] += (parts[parts.length - 1] ? "\n" : "") + line;
          }
          const meta = { language: local?.language || null, source: local?.source || null, automatic: !!local?.automatic, duration_seconds: local?.duration_seconds ?? null };
          setPath(this.vars, into, parts.length ? parts.map((text, i) => ({ key: `part${i + 1}`, text, ...meta }))
            : [{ key: "failed", text: "", error: this.redact(`${local?.error || "no_captions"}`).slice(0, 120), ...meta }]);
          this.log(`YouTube transcript on this server: ${parts.length ? `${lines.length} lines` : local?.error || "no_captions"}`);
          return;
        }
        try {
          if (!this.api.youtubeTranscript) throw new Error("youtube_transcript_not_supported");
          hosted = await this.api.youtubeTranscript(payload);
          for (const attempt of Array.isArray(hosted?.attempts) ? hosted.attempts : []) record(attempt);
        } catch (error) {
          hosted = { error: this.redact(`${error?.code || error?.message || "core_unavailable"}`).slice(0, 100) || "core_unavailable" };
          record({ source: "hosted_apis", status: hosted.error });
        }
        const invalid = ["invalid_youtube_url", "invalid_input", "invalid_key_source", "step_not_declared"].includes(`${hosted?.error || ""}`);
        if (typeof hosted?.text === "string" && hosted.text.trim()) {
          const result = { text: hosted.text, language: hosted.language || null, source: hosted.source || "supadata", duration_seconds: hosted.duration_seconds ?? null,
            segments_count: Number.isFinite(Number(hosted.segments_count)) ? Number(hosted.segments_count) : 1, processing_seconds: Number(hosted.processing_seconds) || (Date.now() - started) / 1000,
            attempts, platform_remaining: hosted.platform_remaining || {} };
          setPath(this.vars, into, result);
          this.log(`YouTube transcript ready from ${result.source} → ${into}`, { processing_seconds: result.processing_seconds });
          return;
        }

        const localInput = { url, languages, max_duration_seconds: hosted?.max_duration_seconds || 1200,
          local_timeout_seconds: hosted?.local_timeout_seconds || 1800 };
        if (!invalid) {
          try {
            captions = this.api.youtubeTranscriptLocal ? await this.api.youtubeTranscriptLocal({ ...localInput, mode: "captions" }) : { error: "transcript_runtime_not_supported" };
          } catch (error) { captions = { error: this.redact(`${error?.code || error?.message || "blocked"}`).slice(0, 100) || "blocked" }; }
          for (const attempt of Array.isArray(captions?.attempts) ? captions.attempts : []) record(attempt);
        }
        if (typeof captions?.text === "string" && captions.text.trim()) {
          const result = { text: captions.text, language: captions.language || null, source: captions.source || "youtube-transcript-api", duration_seconds: captions.duration_seconds ?? null,
            segments_count: Number.isFinite(Number(captions.segments_count)) ? Number(captions.segments_count) : 1, processing_seconds: (Date.now() - started) / 1000,
            attempts, platform_remaining: hosted?.platform_remaining || {} };
          setPath(this.vars, into, result);
          this.log(`YouTube transcript ready from ${result.source} → ${into}`, { processing_seconds: result.processing_seconds });
          return;
        }

        if (!invalid && captions?.error !== "invalid_youtube_url") {
          try {
            recognized = this.api.youtubeTranscriptLocal ? await this.api.youtubeTranscriptLocal({ ...localInput, mode: "whisper" }) : { error: "transcript_runtime_not_supported" };
          } catch (error) { recognized = { error: this.redact(`${error?.code || error?.message || "provider_unavailable"}`).slice(0, 100) || "provider_unavailable" }; }
          for (const attempt of Array.isArray(recognized?.attempts) ? recognized.attempts : []) record(attempt);
        }
        if (typeof recognized?.text === "string" && recognized.text.trim()) {
          const result = { text: recognized.text, language: recognized.language || null, source: recognized.source || "whisper", duration_seconds: recognized.duration_seconds ?? null,
            segments_count: Number.isFinite(Number(recognized.segments_count)) ? Number(recognized.segments_count) : 1, processing_seconds: Number(recognized.processing_seconds) || (Date.now() - started) / 1000,
            attempts, platform_remaining: hosted?.platform_remaining || {} };
          setPath(this.vars, into, result);
          this.log(`YouTube transcript ready from ${result.source} → ${into}`, { processing_seconds: result.processing_seconds });
          return;
        }
        const output = recognized || captions || hosted || {};
        const error = this.redact(`${output.error || captions?.error || hosted?.error || "no_captions"}`).slice(0, 120) || "no_captions";
        const result = { text: "", language: null, source: null, duration_seconds: output.duration_seconds ?? captions?.duration_seconds ?? null,
          segments_count: 0, error, processing_seconds: (Date.now() - started) / 1000, attempts, platform_remaining: hosted?.platform_remaining || {} };
        setPath(this.vars, into, result);
        this.log(`YouTube transcript failed: ${error}`, { processing_seconds: result.processing_seconds });
        if (s.required) throw new StepError(`Текст видео YouTube не получен: ${error}`, s);
        return;
      }
      case "youtube": {
        // ADR 114: the core asks YouTube (Data API v3 with the task's or the platform's key, or the channel's RSS) — no key here
        if (!this.api.youtube) throw new FatalError("шаг YouTube не поддерживается этим исполнителем: обновите его");
        const req = { action: s.action, limit: s.limit, rss: !!s.rss };
        for (const f of ["query", "channel", "video", "order", "published_after", "region", "lang"]) if (s[f] != null && s[f] !== "") req[f] = template(s[f], this.vars);
        const r = await this.api.youtube(this.redact(req));
        if (r?.error) {
          // a spent day's quota is not a broken scenario: the run stops as an environment failure (retried later, never «repaired»)
          if (r.code === "quota" || r.code === "unavailable") { const err = new Error(`YouTube: ${r.error}`); err.code = "ENVIRONMENT"; err.dayOver = r.code === "quota"; throw err; }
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
      case "youtube_comments_collect": {
        if (!this.api.youtubeComments) throw new FatalError("шаг чтения комментариев YouTube не поддерживается этим исполнителем: обновите его");
        let r;
        try { r = await this.api.youtubeComments({ action: "read", channel: s.channel || undefined, limit: Number(s.limit || 100), max_age_days: Number(s.max_age_days || 30) }); }
        catch (e) { const body = e?.body || {}; throw new StepError(`YouTube: ${body.error || e?.message || "ошибка чтения комментариев"}`, s); }
        const rows = (Array.isArray(r?.items) ? r.items : []).filter((row) => row && row.comment_id && row.key)
          .map((row) => ({ ...row, title: row.title || row.text || "Комментарий YouTube", url: row.url || "", data: { ...row } }));
        setPath(this.vars, s.into || "comments", rows); this.read(rows, s.into || "comments");
        this.log(`YouTube: прочитано ${rows.length} новых комментариев и ответов`); return;
      }
      case "youtube_comment_reply": {
        if (!this.api.youtubeComments) throw new FatalError("шаг ответа YouTube не поддерживается этим исполнителем: обновите его");
        if (this.job?.type !== "run" || !this.allowSubmit || this.decision?.action !== "send" || this.vars.params?.youtube_comments?.send_without_review !== true)
          throw new FatalError("youtube_comment_reply разрешён только при включённой владельцем автоотправке");
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) return;
        const parentId = template(s.parent_id || "{{item.parent_id}}", this.vars).trim();
        const text = template(s.text || "{{d.reply}}", this.vars).trim();
        const payload = { action: "reply", ...(s.channel ? { channel: s.channel } : {}), parent_id: parentId, text,
          key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`, action_id: this.permitActionId };
        this.rememberPublishedText(text);
        const result = await this.submitting(send, async () => {
          let current;
          try { current = await this.api.youtubeComments(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}, error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = ["not_connected", "reconnect_required", "invalid_reply"].includes(body.code) || [403, 409, 422].includes(e?.status) ? "not_sent" : "uncertain";
            error.deliveryDetail = { code: `${body.code || "youtube_comment_reply"}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) }; throw error;
          }
          if (current?.status === "sent" && current.reply_id) return current;
          const error = new Error(current?.error || "YouTube не подтвердил публикацию ответа.");
          error.deliveryOutcome = current?.status === "uncertain" ? "uncertain" : "not_sent";
          error.deliveryDetail = { code: "youtube_reply_unverified", reason: error.message.slice(0, 300) }; throw error;
        });
        setPath(this.vars, s.into || "youtube_reply", result); this.log("YouTube: ответ найден при контрольном чтении"); return;
      }
      case "phone_publish":
      case "phone_recipe": {
        if (!this.api.phonePublish || !this.api.phonePublishStatus) throw new FatalError(`шаг ${s.op} не поддерживается этим исполнителем: обновите его`);
        const mediaValue = template(s.media_id || "", this.vars).trim();
        const mediaId = mediaValue ? Number(mediaValue) : null;
        if (mediaValue && (!Number.isSafeInteger(mediaId) || mediaId < 1)) throw new StepError("Телефон: не найден ID готового медиафайла", s);
        const redditPost = s.platform === "reddit" && s.destination === "reddit_post";
        const reddit = redditPost ? { community: template(s.community || "", this.vars).trim(), title: brandNames(template(s.title || "", this.vars)).trim(), body: brandNames(template(s.body || "", this.vars)).trim() } : null;
        if (redditPost && (!/^r\/?[A-Za-z0-9_]{2,21}$/i.test(reddit.community) || !reddit.title || reddit.title.length > 300 || !reddit.body || reddit.body.length > 4000))
          throw new StepError("Reddit: укажите сообщество, заголовок до 300 символов и текст до 4 000 символов.", s);
        if (redditPost && (REDDIT_URL.test(reddit.title) || REDDIT_URL.test(reddit.body)))
          throw new StepError("Reddit: заголовок и текст не должны содержать URL.", s);
        // Threads profile actions and replies carry no media (ADR 633 recipes: follow, bio, reply).
        const threadsAction = s.op === "phone_recipe" && s.platform === "threads" && ["threads_follow", "threads_profile_bio", "threads_reply"].includes(s.destination);
        // card #815: a Viber message to one number from the phone's Viber account (text only)
        const viberMessage = s.platform === "viber" && s.destination === "viber_message";
        const viberRecipient = viberMessage ? `+${template(s.recipient || "", this.vars).replace(/\D/g, "")}` : "";
        if (viberMessage && (!/^\+[1-9]\d{6,14}$/.test(viberRecipient) || !template(s.caption || "", this.vars).trim()))
          throw new StepError("Viber: укажите номер получателя в международном формате (+380…) и текст сообщения.", s);
        const carouselPost = s.op === "phone_recipe" && s.platform === "instagram" && s.destination === "instagram_post";
        const carouselId = carouselPost ? Number(template(s.carousel_id || "", this.vars).trim()) : 0;
        if (carouselPost && (!Number.isSafeInteger(carouselId) || carouselId < 1)) throw new StepError("Instagram: не найдена карусель для публикации", s);
        if (carouselPost && !template(s.caption || "", this.vars).trim()) throw new StepError("Instagram: у карусели нет подписи", s);
        if (!mediaId && !carouselPost && !threadsAction && !viberMessage && !(s.platform === "threads" && s.destination === "threads_post" && template(s.caption || "", this.vars).trim()) && !redditPost)
          throw new StepError("Телефон: без медиа можно публиковать только текстовые посты Threads или Reddit и сообщения Viber", s);
        const recipeList = (value) => (Array.isArray(value) ? value : template(value || "", this.vars).split(/[,;\n\r]+/u))
          .map((item) => template(`${item ?? ""}`, this.vars).trim()).filter(Boolean);
        const threadsFields = {};
        if (threadsAction) {
          const expectedHandle = template(s.expected_handle || "", this.vars).trim();
          if (expectedHandle) threadsFields.expected_handle = expectedHandle;
          if (s.destination === "threads_follow") { threadsFields.queries = [...new Set(recipeList(s.queries))]; threadsFields.count = Number(s.count || 5); }
          if (s.destination === "threads_profile_bio") threadsFields.bio = template(s.bio || "", this.vars).trim();
          if (s.destination === "threads_reply") {
            // same contract as threads_reply_post: caption = the reply, comment_text = the comment being answered
            threadsFields.comment_url = template(s.comment_url || "", this.vars).trim();
            threadsFields.caption = template(s.reply_text || s.caption || "", this.vars);
            const commentText = template(s.comment_text || "", this.vars).trim();
            const authorHandle = template(s.author_handle || "", this.vars).trim();
            if (commentText) threadsFields.comment_text = commentText;
            if (authorHandle) threadsFields.author_handle = authorHandle;
          }
        }
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "phone_publish", null); return; }
        const coverUrl = s.thumbnail === "cover" ? template(s.cover_url || "{{video.cover_url}}", this.vars).trim()
          : template(s.cover_url || "", this.vars).trim();
        const coverTitle = template("{{video.cover_title}}", this.vars).trim() || template("{{item.cover_title}}", this.vars).trim()
          || template("{{item.data.cover_title}}", this.vars).trim();
        let publishCaption = template(s.caption || "", this.vars);
        if (s.platform === "threads" && s.destination === "threads_post") {
          publishCaption = await fitPlatformText(publishCaption, { platform: "threads", rewrite: async (text, limit, links) => {
            if (typeof this.api.ai !== "function") return "";
            const result = await this.api.ai(this.redact({ instruction: `Сократи текст до ${limit} знаков вместе с пробелами, сохрани смысл и язык. Сохрани ссылки в точности, если они нужны по правилам этого задания. Верни только новый текст, без кавычек и пояснений.`, data: { text, required_links: links }, step_path: this.currentStep.aiPath }));
            return result?.error ? "" : result?.text;
          }});
        }
        if (coverUrl && ["instagram", "tiktok"].includes(String(s.platform || ""))) {
          const title = template("{{video.video_title}}", this.vars).trim() || template("{{item.title}}", this.vars).trim();
          if (title && !publishCaption.trimStart().startsWith(title)) publishCaption = `${title}${publishCaption.trim() ? `\n${publishCaption.trim()}` : ""}`;
        }
        const resolveRecipe = (value) => typeof value === "string" ? template(value, this.vars)
          : Array.isArray(value) ? value.map(resolveRecipe)
            : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolveRecipe(child)])) : value;
        const payload = { device_id: Number(s.device_id), media_id: mediaId, platform: s.platform, destination: s.destination,
          ...(s.op === "phone_recipe" ? { recipe: resolveRecipe(s.recipe) } : {}),
          ...(carouselPost ? { carousel_id: carouselId } : {}),
          ...(coverUrl ? { cover_url: coverUrl } : {}),
          ...(coverTitle ? { cover_title: coverTitle } : {}),
          ...(redditPost ? reddit : { caption: publishCaption }), ...threadsFields, ...(viberMessage ? { recipient: viberRecipient } : {}), key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`,
          action_id: this.permitActionId, step_path: this.currentStep?.aiPath || s._ai_path || this.currentStep?.path || s.op };
        this.rememberPublishedText(redditPost ? `${reddit.title}\n\n${reddit.body}` : payload.caption);
        const result = await this.submitting(send, async () => {
          let r;
          try { r = await this.api.phonePublish(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}; const error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = e?.status === 422 || e?.status === 403 ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            throw error;
          }
          const deadline = Date.now() + 90 * 60 * 1000;
          while (r?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) { const error = new Error("Публикация на телефоне поставлена на паузу; проверьте статус перед повтором."); error.deliveryOutcome = "uncertain"; throw error; }
            await new Promise((resolve) => setTimeout(resolve, 5000));
            r = await this.api.phonePublishStatus(r.job_id);
          }
          if (r?.status === "sent") return { job_id: r.job_id, status: "sent", result: r.result || null };
          const error = new Error(r?.error || "Телефон не подтвердил результат публикации.");
          if (r?.status === "not_sent") { error.deliveryOutcome = "not_sent"; error.deliveryDetail = { code: r.code || "phone_not_sent", reason: error.message }; }
          else { error.deliveryOutcome = "uncertain"; error.deliveryDetail = { code: r?.code || "phone_uncertain", reason: error.message }; }
          throw error;
        });
        setPath(this.vars, s.into || "phone_publish", result);
        this.log(`Телефон: публикация подтверждена (${s.platform}/${s.destination})`);
        return;
      }
      case "phone_read": {
        if (!this.api.phoneRead || !this.api.phoneReadStatus) throw new FatalError("шаг phone_read не поддерживается этим исполнителем: обновите его");
        const destination = `${s.destination || "instagram_reels_search"}`;
        const query = template(s.query || "", this.vars).trim();
        const maxItems = Number(s.max_items ?? 15), maxMinutes = Number(s.max_minutes ?? 8);
        const minViews = s.min_views == null || `${s.min_views}`.trim() === "" ? null : Number(s.min_views);
        if ((destination === "instagram_reels_search" && (!query || query.length > 200)) || !Number.isInteger(maxItems) || maxItems < 1 || maxItems > 30
          || !Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > 20
          || (minViews !== null && (!Number.isSafeInteger(minViews) || minViews < 0)))
          throw new StepError("Phone read: проверьте query, max_items, min_views и max_minutes.", s);
        const stepPath = this.currentStep?.aiPath || s._ai_path || this.currentStep?.path || "phone_read";
        const resolveRecipe = value => typeof value === "string" ? template(value, this.vars)
          : Array.isArray(value) ? value.map(resolveRecipe)
            : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolveRecipe(child)])) : value;
        const payload = this.redact({ device_id: Number(s.device_id), destination, query,
          ...(s.profile_url ? { profile_url: template(s.profile_url, this.vars).trim() } : {}),
          ...(s.post_url ? { post_url: template(s.post_url, this.vars).trim() } : {}),
          ...(s.recipe ? { recipe: resolveRecipe(s.recipe) } : {}),
          max_items: maxItems, ...(minViews === null ? {} : { min_views: minViews }), max_minutes: maxMinutes,
          pause_min_seconds: Number(template(s.pause_min_seconds ?? 2, this.vars)), pause_max_seconds: Number(template(s.pause_max_seconds ?? 8, this.vars)), step_path: stepPath });
        let result;
        try { result = await this.api.phoneRead(payload); }
        catch (e) {
          const body = e?.body || {};
          throw new StepError(`Phone read: ${body.error || e?.message || "не удалось поставить задание на телефон"}`, s);
        }
        let executionDeadline = result?.phase === "claimed" && result?.claimed_at
          ? Date.parse(result.claimed_at) + (maxMinutes + 5) * 60 * 1000 : null;
        while (result?.status === "pending" && (executionDeadline == null || Date.now() < executionDeadline)) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          result = await this.api.phoneReadStatus(result.job_id);
          if (result?.phase === "queued") executionDeadline = null;
          else if (result?.phase === "claimed" && result?.claimed_at) {
            const claimedDeadline = Date.parse(result.claimed_at) + (maxMinutes + 5) * 60 * 1000;
            if (Number.isFinite(claimedDeadline)) executionDeadline = claimedDeadline;
          }
        }
        if (result?.status !== "completed") {
          const reason = result?.status === "failed" ? [result?.code, result?.error].filter(Boolean).join(": ") : "телефон не завершил поиск за отведённое время";
          const authFailure = /^(?:not_logged_in|login_required|auth_required|instagram_logged_out)$/i.test(`${result?.code || ""}`)
            || /вы вышли из аккаунта|you(?:'|’)ve been logged out|requires? a signed[- ]in account|login required/i.test(`${result?.error || ""}`);
          if (destination === "instagram_reels_search" && authFailure) {
            const account = query.replace(/^@+/, "").trim() || "аккаунта Instagram";
            throw new AuthRequiredError(`Instagram на телефоне: вы вышли из аккаунта ${account} — нужен вход владельца`);
          }
          throw new StepError(`Phone read: ${reason || "ошибка чтения"}`, s);
        }
        const rows = (Array.isArray(result.rows) ? result.rows : []).slice(0, 30).map((raw, index) => {
          const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
          const url = `${data.url || data.comment_url || ""}`.trim(), author = `${data.author || data.author_handle || ""}`.trim(), caption = `${data.caption || data.text || ""}`.trim().slice(0, 500);
          // a Reel read by its canonical link is the same Reel whatever part of the caption was on the screen
          const reel = destination === "instagram_reels_search" && data.posted_at && /^https:\/\/www\.instagram\.com\/reel\/[\w-]+\/$/.test(url);
          const key = reel ? url : `${url}|${author}|${caption}`.slice(0, 1000) || `${query}|${index}`;
          return { ...data, key, url, title: caption || author || url, data: { ...data, url, author, caption } };
        });
        if (destination === "instagram_reels_search") {
          this.instagramSearchReadCount++;
          if (rows.length === 0) this.instagramSearchEmptyCount++;
        }
        setPath(this.vars, s.into || "items", rows);
        this.read(rows, s.into || "items");
        this.log(`${destination}: получено ${rows.length} результатов`);
        return;
      }
      case "youtube_upload": {
        if (!this.api.youtubeUpload || !this.api.youtubeUploadStatus) throw new FatalError("шаг youtube_upload не поддерживается этим исполнителем: обновите его");
        const videoId = Number(template(s.video, this.vars));
        if (!Number.isSafeInteger(videoId) || videoId < 1) throw new StepError("YouTube: не найден ID готового видео из шага создания ролика", s);
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "youtube", null); return; }
        const resolve = (value) => {
          if (value == null || typeof value !== "string") return value;
          const exact = typeof value === "string" ? value.match(/^\{\{\s*([a-z_][a-z0-9_.]*)\s*\}\}$/i) : null;
          return exact ? getPath(this.vars, exact[1]) : template(value, this.vars);
        };
        const videoTitle = template(s.title || "{{video.video_title}}", this.vars).trim() || template("{{item.title}}", this.vars).trim();
        const payload = { video_id: videoId, title: videoTitle, description: template(s.description || "", this.vars),
          tags: (Array.isArray(resolve(s.tags)) ? resolve(s.tags) : `${resolve(s.tags || "") || ""}`.split(/[,;\n]+/u)).map((x) => `${x}`.trim()).filter(Boolean).slice(0, 500),
          privacy: `${resolve(s.privacy || "private") || "private"}`.trim() || "private",
          made_for_kids: [true, 1, "1", "true", "yes", "on"].includes(typeof resolve(s.made_for_kids) === "string" ? resolve(s.made_for_kids).trim().toLowerCase() : resolve(s.made_for_kids)),
          ...(s.channel ? { channel: Number(resolve(s.channel)) || `${resolve(s.channel) || ""}`.trim() } : {}), key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`,
          action_id: this.permitActionId, step_path: this.currentStep?.path || "youtube_upload" };
        this.rememberPublishedText([payload.title, payload.description].filter(Boolean).join("\n"));
        for (const field of ["category_id", "publish_at", "playlist_id", "caption_content", "caption_language", "caption_name", "caption_format"]) if (s[field]) payload[field] = resolve(s[field]);
        for (const field of ["add_to_playlist", "contains_synthetic_media"]) if (s[field] !== undefined) payload[field] = [true, 1, "1", "true", "yes", "on"].includes(typeof resolve(s[field]) === "string" ? resolve(s[field]).trim().toLowerCase() : resolve(s[field]));
        payload.thumbnail = `${resolve(s.thumbnail || "none") || "none"}`.trim() || "none";
        if (payload.thumbnail === "cover") payload.cover_url = `${resolve(s.cover_url || "{{video.cover_url}}") || ""}`.trim();
        const result = await this.submitting(send, async () => {
          let r;
          try { r = await this.api.youtubeUpload(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {};
            const error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = ["not_connected", "upload_limit"].includes(body.code) || e?.status === 422 ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            error.code = body.code === "not_connected" ? "ENVIRONMENT" : "STEP_FAILED";
            throw error;
          }
          const deadline = Date.now() + 90 * 60 * 1000;
          while (r?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) {
              const error = new Error("Загрузка YouTube поставлена на паузу; проверьте её статус перед повтором.");
              error.deliveryOutcome = "uncertain"; error.code = "RUNTIME_PAUSED"; throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 1500));
            r = await this.api.youtubeUploadStatus(r.upload_id);
          }
          if (r?.status === "sent" && r.video_id && r.url) return { video_id: r.video_id, url: r.url, ...(r.channel_name ? { channel_name: r.channel_name } : {}), ...(r.thumbnail ? { thumbnail: r.thumbnail } : {}) };
          const error = new Error(r?.error || "YouTube не подтвердил результат загрузки.");
          if (r?.status === "deferred") {
            error.deliveryOutcome = "not_sent"; error.deliveryDetail = { code: "youtube_quota", reason: error.message, retry_at: r.retry_at };
            error.code = "ENVIRONMENT"; error.retry = true; error.retry_at = r.retry_at;
          } else if (r?.status === "not_sent") {
            error.deliveryOutcome = "not_sent"; error.deliveryDetail = { code: r.code || "youtube_upload_failed", reason: error.message }; error.code = "STEP_FAILED";
          } else { error.deliveryOutcome = "uncertain"; error.deliveryDetail = { code: "youtube_upload_uncertain", reason: error.message }; error.code = "ENVIRONMENT"; }
          throw error;
        });
        setPath(this.vars, s.into || "youtube", result);
        this.log(`YouTube${result.channel_name ? ` (${result.channel_name})` : ""}: видео опубликовано ${result.url}`);
        return;
      }
      case "instagram_publish": {
        if (!this.api.instagramPublish || !this.api.instagramPublishStatus) throw new FatalError("шаг instagram_publish не поддерживается этим исполнителем: обновите его");
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "instagram", null); return; }
        const parseJson = (value, fallback) => {
          if (Array.isArray(value)) return value;
          if (typeof value !== "string" || !value.trim()) return fallback;
          try { const parsed = JSON.parse(template(value, this.vars)); return Array.isArray(parsed) ? parsed : fallback; } catch { return fallback; }
        };
        const account = template(s.account || "", this.vars).trim();
        if (!/^\d{1,20}$/.test(account)) throw new StepError("Instagram: укажите ID подключённого аккаунта", s);
        const mediaType = `${s.media_type || "video"}`;
        const mediaUrl = template(s.media_url || "", this.vars).trim();
        const videoId = Number(template(s.video || "", this.vars));
        const payload = { account_id: Number(account), media_type: mediaType, format: `${s.format || "reels"}`,
          media_url: mediaUrl, caption: template(s.caption || "", this.vars).slice(0, 2200),
          collaborators: (Array.isArray(s.collaborators) ? s.collaborators : `${template(s.collaborators || "", this.vars)}`.split(/[,;\n]+/u)).map((x) => `${x}`.trim().replace(/^@/, "")).filter(Boolean).slice(0, 3),
          user_tags: parseJson(s.user_tags, []), media_items: parseJson(s.media_items, []),
          key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`, action_id: this.permitActionId, step_path: this.currentStep?.path || "instagram_publish" };
        if (!mediaUrl && mediaType === "video" && Number.isSafeInteger(videoId) && videoId > 0) payload.video_id = videoId;
        for (const field of ["location_id", "alt_text", "thumb_offset", "share_to_feed", "size_bytes", "duration_seconds"])
          if (s[field] !== undefined && `${s[field]}` !== "") payload[field] = template(`${s[field]}`, this.vars);
        this.rememberPublishedText(payload.caption);
        const result = await this.submitting(send, async () => {
          let row;
          try { row = await this.api.instagramPublish(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}, error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = body.status === "not_sent" || [409, 422].includes(e?.status) ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            error.code = body.code === "instagram_not_connected" ? "ENVIRONMENT" : "STEP_FAILED"; throw error;
          }
          const deadline = Date.now() + 10 * 60 * 1000;
          while (row?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) { const error = new Error("Публикация Instagram поставлена на паузу; проверьте её статус перед повтором."); error.deliveryOutcome = "uncertain"; error.code = "RUNTIME_PAUSED"; throw error; }
            await new Promise((resolve) => setTimeout(resolve, 1500)); row = await this.api.instagramPublishStatus(row.post_id);
          }
          if (row?.status === "sent" && row.media_id) return { media_id: row.media_id, permalink: row.permalink || "" };
          const error = new Error(row?.error || "Instagram не подтвердил результат публикации.");
          error.deliveryOutcome = row?.status === "not_sent" ? "not_sent" : "uncertain";
          error.deliveryDetail = { code: row?.code || "instagram_publish_uncertain", reason: error.message };
          error.code = row?.status === "not_sent" ? "STEP_FAILED" : "ENVIRONMENT"; throw error;
        });
        setPath(this.vars, s.into || "instagram", result);
        this.log(`Instagram: публикация создана ${result.permalink}`);
        return;
      }
      case "threads_publish": {
        if (!this.api.threadsPublish || !this.api.threadsPublishStatus) throw new FatalError("шаг threads_publish не поддерживается этим исполнителем: обновите его");
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "threads", null); return; }
        const parseJson = (value, fallback) => {
          if (Array.isArray(value)) return value;
          if (typeof value !== "string" || !value.trim()) return fallback;
          try { const parsed = JSON.parse(template(value, this.vars)); return Array.isArray(parsed) ? parsed : fallback; } catch { return fallback; }
        };
        const account = template(s.account || "", this.vars).trim();
        if (!/^\d{1,20}$/.test(account)) throw new StepError("Threads: выберите ID подключённого аккаунта", s);
        const mediaType = `${s.media_type || "text"}`;
        const mediaUrl = template(s.media_url || "", this.vars).trim();
        const videoId = Number(template(s.video || "", this.vars));
        const payload = { account_id: Number(account), media_type: mediaType, media_url: mediaUrl, text: template(s.caption || "", this.vars).slice(0, 500),
          media_items: parseJson(s.media_items, []), topic_tag: template(s.topic_tag || "", this.vars), link_attachment: template(s.link_attachment || "", this.vars),
          alt_text: template(s.alt_text || "", this.vars).slice(0, 1000), reply_control: `${s.reply_control || ""}`, location_id: template(s.location_id || "", this.vars),
          is_made_with_ai: !!s.is_made_with_ai, is_spoiler_media: !!s.is_spoiler_media,
          key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`, action_id: this.permitActionId, step_path: this.currentStep?.path || "threads_publish" };
        if (!mediaUrl && mediaType === "video" && Number.isSafeInteger(videoId) && videoId > 0) payload.video_id = videoId;
        this.rememberPublishedText(payload.text);
        const result = await this.submitting(send, async () => {
          let row;
          try { row = await this.api.threadsPublish(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}, error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = body.status === "not_sent" || [409, 422].includes(e?.status) ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            error.code = "STEP_FAILED"; throw error;
          }
          const deadline = Date.now() + 10 * 60 * 1000;
          while (row?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) { const error = new Error("Публикация Threads поставлена на паузу; проверьте её статус перед повтором."); error.deliveryOutcome = "uncertain"; error.code = "RUNTIME_PAUSED"; throw error; }
            await new Promise((resolve) => setTimeout(resolve, 1500)); row = await this.api.threadsPublishStatus(row.post_id);
          }
          if (row?.status === "sent" && row.media_id) return { media_id: row.media_id, permalink: row.permalink || "" };
          const error = new Error(row?.error || "Threads не подтвердил результат публикации.");
          error.deliveryOutcome = row?.status === "not_sent" ? "not_sent" : "uncertain";
          error.deliveryDetail = { code: row?.code || "threads_publish_uncertain", reason: error.message };
          error.code = row?.status === "not_sent" ? "STEP_FAILED" : "ENVIRONMENT"; throw error;
        });
        setPath(this.vars, s.into || "threads", result);
        this.log(`Threads: публикация создана ${result.permalink}`);
        return;
      }
      case "linkedin_post": {
        if (!this.api.linkedinPost || !this.api.linkedinPostStatus) throw new FatalError("шаг linkedin_post не поддерживается этим исполнителем: обновите его");
        const contentType = `${s.content_type || "text"}`;
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "linkedin", null); return; }
        let images = Array.isArray(s.images) ? s.images.map((url) => template(url, this.vars).trim()).filter(Boolean)
          : `${template(s.images || "", this.vars)}`.split(/[\r\n,]+/u).map((url) => url.trim()).filter(Boolean);
        let pollOptions = Array.isArray(s.poll_options) ? s.poll_options.map((option) => `${template(option, this.vars)}`.trim()).filter(Boolean)
          : `${template(s.poll_options || "", this.vars)}`.split(/\r?\n/u).map((option) => option.trim()).filter(Boolean);
        if (pollOptions.length === 1 && /^\s*\[/u.test(pollOptions[0])) {
          try { const decoded = JSON.parse(pollOptions[0]); if (Array.isArray(decoded)) pollOptions = decoded.map((option) => `${option}`.trim()).filter(Boolean); } catch {}
        }
        const payload = { content_type: contentType, text: template(s.text || "", this.vars).slice(0, 3000), title: template(s.title || "", this.vars).slice(0, 200),
          destination: template(s.destination || "", this.vars).slice(0, 240), content_language: template(s.content_language || "", this.vars).slice(0, 16),
          ...(s.document_fallback_text ? { document_fallback_text: template(s.document_fallback_text, this.vars).trim().slice(0, 3000) } : {}),
          ...(s.first_comment ? { first_comment: template(s.first_comment, this.vars).trim() } : {}),
          document_url: template(s.document_url || "", this.vars).slice(0, 2000), document_title: template(s.document_title || "", this.vars).slice(0, 200),
          poll_question: template(s.poll_question || "", this.vars).slice(0, 140), poll_options: pollOptions.slice(0, 4), poll_duration: template(s.poll_duration || "THREE_DAYS", this.vars),
          alt_text: template(s.alt_text || "", this.vars).slice(0, 4086), ...(s.account ? { account_id: template(`${s.account}`, this.vars).trim() } : {}), visibility: template(s.visibility || "PUBLIC", this.vars),
          images: images.slice(0, 20), key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`,
          action_id: this.permitActionId, step_path: this.currentStep?.path || "linkedin_post" };
        this.rememberPublishedText(payload.text || payload.title);
        if (contentType === "video") {
          const videoAssetId = Number(template(s.video_asset || "", this.vars));
          if (Number.isSafeInteger(videoAssetId) && videoAssetId > 0) payload.video_asset_id = videoAssetId;
          else {
            const videoId = Number(template(s.video, this.vars));
            if (!Number.isSafeInteger(videoId) || videoId < 1) throw new StepError("LinkedIn: не найден ID готового видео", s);
            payload.video_id = videoId;
          }
        }
        if (contentType === "image" || contentType === "multi_image") payload.images = images;
        const result = await this.submitting(send, async () => {
          let r;
          try { r = await this.api.linkedinPost(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {};
            const error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = body.status === "not_sent" || e?.status === 409 || e?.status === 422 ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            error.code = body.code === "linkedin_not_connected" ? "ENVIRONMENT" : "STEP_FAILED";
            throw error;
          }
          const deadline = Date.now() + 90 * 60 * 1000;
          while (r?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) {
              const error = new Error("Публикация LinkedIn поставлена на паузу; проверьте её статус перед повтором.");
              error.deliveryOutcome = "uncertain"; error.code = "RUNTIME_PAUSED"; throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 2000));
            r = await this.api.linkedinPostStatus(r.post_id);
          }
          if (r?.status === "sent" && r.post_urn && r.url) return { post_urn: r.post_urn, url: r.url, ...(r.first_comment ? { first_comment: r.first_comment } : {}) };
          const error = new Error(r?.error || "LinkedIn не подтвердил результат публикации.");
          if (r?.status === "not_sent") {
            error.deliveryOutcome = "not_sent"; error.deliveryDetail = { code: r.code || "linkedin_post_failed", reason: error.message };
            error.code = "STEP_FAILED";
          } else {
            error.deliveryOutcome = "uncertain"; error.deliveryDetail = { code: r?.code || "linkedin_post_uncertain", reason: error.message };
            error.code = "ENVIRONMENT";
          }
          throw error;
        });
        setPath(this.vars, s.into || "linkedin", result);
        this.log(`LinkedIn: публикация создана ${result.url}`);
        return;
      }
      case "tiktok_publish": {
        if (!this.api.tiktokPublish || !this.api.tiktokPublishStatus) throw new FatalError("шаг tiktok_publish не поддерживается этим исполнителем: обновите его");
        const send = { ...s, submit: true };
        if (this.submitBlocked(send) || !(await this.permitted(send))) { setPath(this.vars, s.into || "tiktok", null); return; }
        const account = template(s.account || "", this.vars).trim();
        if (!/^\d{1,20}$/u.test(account)) throw new StepError("TikTok: выберите подключённый аккаунт со scope video.publish", s);
        const privacyLevel = template(s.privacy_level || "", this.vars).trim();
        if (!privacyLevel) throw new StepError("TikTok: выберите приватность по актуальному creator_info; значения по умолчанию нет", s);
        const mediaUrl = template(s.media_url || "", this.vars).trim();
        const videoValue = template(s.video || "", this.vars).trim();
        const publicVideoUrl = /^https:\/\//iu.test(videoValue) ? videoValue : "";
        const videoId = Number(videoValue);
        const payload = { account_id: Number(account), media_url: mediaUrl, caption: template(s.caption || "", this.vars).slice(0, 2200),
          privacy_level: privacyLevel, disable_comment: !!s.disable_comment, disable_duet: !!s.disable_duet,
          disable_stitch: !!s.disable_stitch, is_aigc: !!s.is_aigc,
          brand_content_toggle: !!s.brand_content_toggle, brand_organic_toggle: !!s.brand_organic_toggle,
          video_cover_timestamp_ms: template(`${s.video_cover_timestamp_ms || ""}`, this.vars),
          key: this.permitKey || `${getPath(this.vars, "item.key") || ""}`, action_id: this.permitActionId, step_path: this.currentStep?.path || "tiktok_publish" };
        const hasVideoId = Number.isSafeInteger(videoId) && videoId > 0;
        const sourceUrl = mediaUrl || publicVideoUrl;
        if (sourceUrl && !/^https:\/\//iu.test(sourceUrl)) throw new StepError("TikTok: URL видео должна начинаться с HTTPS", s);
        payload.media_url = sourceUrl;
        if (!sourceUrl && hasVideoId) payload.video_id = videoId;
        if ((sourceUrl && hasVideoId) || (!sourceUrl && !hasVideoId))
          throw new StepError("TikTok: укажите либо готовое видео, либо публичный HTTPS URL видео", s);
        this.rememberPublishedText(payload.caption);
        const result = await this.submitting(send, async () => {
          let row;
          try { row = await this.api.tiktokPublish(this.redact(payload)); }
          catch (e) {
            const body = e?.body || {}, error = new Error(body.error || `${e?.message || e}`);
            error.deliveryOutcome = body.status === "not_sent" || [409, 422].includes(e?.status) ? "not_sent" : "uncertain";
            error.deliveryDetail = body.code ? { code: `${body.code}`.slice(0, 80), reason: `${body.error || error.message}`.slice(0, 300) } : undefined;
            error.code = body.code === "tiktok_app_or_scope_unavailable" || body.code === "tiktok_token_unavailable" ? "ENVIRONMENT" : "STEP_FAILED";
            throw error;
          }
          const deadline = Date.now() + 2 * 60 * 60 * 1000;
          while (row?.status === "pending" && Date.now() < deadline) {
            if (await this.driver?.isPaused?.()) {
              const error = new Error("Публикация TikTok приостановлена; проверьте её статус перед повтором.");
              error.deliveryOutcome = "uncertain"; error.code = "RUNTIME_PAUSED"; throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 10000));
            row = await this.api.tiktokPublishStatus(row.post_id);
          }
          if (row?.status === "sent" && row.publish_id) return { publish_id: row.publish_id, public_post_ids: row.public_post_ids || [], creator_info: row.creator_info || [], platform_status: row.platform_status };
          const error = new Error(row?.error || "TikTok не подтвердил окончательный результат публикации.");
          error.deliveryOutcome = row?.status === "not_sent" ? "not_sent" : "uncertain";
          error.deliveryDetail = { code: row?.code || "tiktok_publish_uncertain", reason: error.message };
          error.code = row?.status === "not_sent" ? "STEP_FAILED" : "ENVIRONMENT"; throw error;
        });
        setPath(this.vars, s.into || "tiktok", result);
        this.log("TikTok: публикация подтверждена TikTok.");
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
  async isFormControl(selector, opts = {}) {
    if (typeof this.driver?.isFormControl !== "function") return true; // an older driver cannot safely prove this click is harmless
    try { return !!(await this.driver.isFormControl(selector, opts)); } catch { return true; }
  }

  /**
   * «Отправить одобренные»: the program's respond procedure for each item the client approved, the same loop for the node and
   * the extension. A step error fails only its item; a control signal (stop, a lost login, a fatal error, the runtime
   * stopping) ends the run, the current item's outcome recorded first — a reply already submitted is never sent again.
   */
  async sendApproved(approved) {
    if (!this.program.procedures?.respond) {
      const loop = approvedMainStepLoop(this.program);
      if (!loop) throw new FatalError("в сценарии нет безопасного пути отправки: нужна procedures.respond или однозначная ветка events → decide → отправка");
      const resumed = !!this.resumePath?.length, list = approved || [];
      const items = list.map((it) => ({ data: it.data || {}, ...(it.data || {}), key: it.key, url: it.url || it.data?.url, title: it.title || it.data?.title }));
      this.approvedSendByKey = new Map(list.map((it) => [`${it?.key || ""}`, { reply: it?.reply, persona: it?.data?._persona_reply || {} }]));
      if (!resumed) {
        this.vars._approved_send_items = items;
      }
      const synthetic = { ...loop, list: "_approved_send_items", only_new: false, steps: loop.steps };
      this.approvedMainStep = true;
      try { await this.run([synthetic]); } finally { this.approvedMainStep = false; }
      return;
    }
    // ADR 136: a send run handed over goes on with the same approved elements (the core's list changes as they go out)
    const back = this.resumeTake("approved"), list = back ? (Array.isArray(back.list) ? back.list : []) : (approved || []);
    const frame = { k: "approved", n: 0, list };
    const previousItemKey = this.currentItemKey;
    let again = !!back;
    if (back && (Number(back.n) || 0) >= list.length) throw new FatalError("продолжение отправки не совпало: одобренного элемента, на котором она была передана, нет");
    this.stack.push(frame);
    try {
    for (let n = back ? Math.max(0, Number(back.n) || 0) : 0; n < list.length; n++) {
      const it = list[n]; frame.n = n;
      this.currentItemKey = `${it?.key ?? ""}`;
      if (!again) {
        // the program reads an element as item.data.x in the loop: an approved one answers to the same name (T559: «carousel not found»)
        this.vars.item = { data: it.data || {}, ...(it.data || {}), key: it.key, url: it.url || it.data?.url, title: it.title || it.data?.title };
        const persona = it.data?._persona_reply || {};
        this.vars.d = { action: "send", reply: it.reply, allow_submit: true, score: 100,
          ...(typeof persona.contact_email === "string" && persona.contact_email.trim() ? { contact_email: persona.contact_email.trim().slice(0, 254) } : {}),
          ...(typeof persona.subject === "string" && persona.subject.trim() ? { subject: persona.subject.trim().slice(0, 250) } : {}) };
        this.allowSubmit = true; this.submitted = false; this.publishedText = ""; this.publishedUrl = ""; this.publishConfirmed = false; this.vars.publish_confirmed = false; this.vars.publication_attempt_at = ""; this.permitKey = null;
        this.publicationFailureDetail = null;
        this.failureStep = null; this.failureError = null; this.currentStep = null;
      }
      // the owner's approval is this element's verdict, as decide's is: a helper loop inside procedures.respond (tags, files)
      // is then a part of the element and must not clear its permission or its «sent» (revmux 04-program-steps, 12.11.2026)
      if (!again || !this.decision) this.decision = { ...this.vars.d };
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
        if (e?.code === "FATAL") {
          if (e?.deliveryOutcome === "not_sent") await this.record(key(), false, `${e?.message || e}`.slice(0, 300));
          else if (this.submitted) await this.record(key(), true, "");
          throw e;
        }
        if (e?.code === "BROWSER_STEP_TIMEOUT") {
          if (this.submitted || this.submits.get(key())?.state === "unknown")
            await this.record(key(), this.submitted, `${e?.message || e}`.slice(0, 300));
          throw e;
        }
        if (e?.code === "OWNER_HOLD") { await this.recordHeld(key(), e); await this.yieldFn(); continue; }
        const bidSkipReason = (e?.code === "BID_TARGET_SKIPPED" || (e?.code === "STOP_RUN" && e.mode === "skipped")) ? `${e.skipReason || e.message}` : await this.closedBidFailure(e);
        if (bidSkipReason) {
          const itemKey = key(); this.skippedKeys.add(itemKey || `missing:${this.skippedKeys.size}`); this.credit(itemKey, "skipped");
          await this.recordSkippedBid(itemKey, bidSkipReason);
          continue;
        }
        if (e?.code === "POLICY_PENDING" && `${e.itemKey || ""}` === `${it.key || ""}`) {
          await this.yieldFn();
          continue;
        }
        if (e?.deliveryOutcome === "not_sent") {
          await this.record(key(), false, `${e?.message || e}`.slice(0, 300));
          continue;
        }
        if (e?.deliveryOutcome === "uncertain") {
          const itemKey = key();
          const submission = this.submits.get(itemKey) || {};
          submission.state = "uncertain";
          submission.error = `${e?.message || e}`.slice(0, 300);
          if (e?.deliveryDetail && typeof e.deliveryDetail === "object") submission.detail = e.deliveryDetail;
          this.submits.set(itemKey, submission);
          await this.record(itemKey, false, submission.error);
          continue;
        }
        const control = ["STOP_RUN", "TEST_REACHED", "AUTH_REQUIRED", "API_AUTH", "WATCHDOG_FAILED", "FATAL", "ENVIRONMENT", "RUNTIME_PAUSED", "RUNTIME_STOPPING", "BROWSER_STEP_TIMEOUT", "HANDOVER"].includes(e?.code) || /Paused|Stopping|Yield/.test(`${e?.name || ""}`);
        if (!control) { await this.record(key(), this.submitted, this.submitted ? "" : `${e?.message || e}`.slice(0, 300)); continue; }
        // a program's own stop without a submit closes the item as unsent: left approved, it would be sent again at once;
        // a submit that broke off is «unknown» (ADR 110) — never left approved either
        if (e?.code !== "HANDOVER" && (this.submitted || e?.code === "STOP_RUN" || this.submits.get(key())?.state === "unknown")) await this.record(key(), this.submitted, this.submitted ? "" : `${e?.message || e}`.slice(0, 300));
        throw e;
      }
    }
    this.decision = null;
    } finally { this.currentItemKey = previousItemKey; this.stack.pop(); }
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

/** Cut text to a character limit at a word boundary with «…» (the last resort after a model ignored max_chars). */
export function fitChars(text, max) {
  const value = `${text ?? ""}`.trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:—–-]+$/u, "")}…`;
}
