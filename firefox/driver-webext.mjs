import { tabRemovalReason } from "./tab-removals.mjs";
import { showAiWindowOnTop } from "./window-preferences.mjs";
const closedTabMessage = (id) => { const why = tabRemovalReason(id); return `вкладку задания закрыли в браузере (${why || `вкладка ${id} не найдена, закрытия не было`})`; };
// The page driver of the browser extension (ADR 098, stage 5): the same contract as the node's Playwright driver
// (runtime/shared/program/DRIVER.md), done with the WebExtension API in the client's own browser. Tabs and navigation are
// chrome.tabs / browser.tabs; everything inside a page is scripting.executeScript with the package's own functions —
// program/page-lib.js (page-functions.mjs of the shared core + page-helpers.js) is injected once per document, then each
// call is executeScript({ func: callInPage, args }) — never code from the server, never eval or a string of code.
//
// The task normally works in its own inactive tabs. Registration tasks may adopt one owner-handed tab; that tab remains
// open after the run while task-created tabs and popups close with it.
// Input is synthetic (DRIVER.md «частично»): element.click() after scrollIntoView, typing by character through the native
// setter + input events with the shared Pacing between characters, Enter submits the field's form. A screenshot exists only
// while the task tab is the visible tab of a focused window (tabs.captureVisibleTab).

import { captureVisibleTaskTab } from "./visible-tab-capture.mjs";
import { Pacing, rand, clamp, logNormal, sleep } from "./program/pacing.mjs";
import { toBase64 } from "./program/values.mjs";
import { StepError, FatalError, requireAbsoluteHttpUrl } from "./program/errors.mjs";

export const PAGE_LIB = "program/page-lib.js";
const XPATH = /^(xpath=|\/\/)/;
// Playwright-only selector engines (DRIVER.md «Проверка совместимости»): the extension does not imitate them
// (the same pattern as Program::PW_ENGINES on the core: an engine starts the selector or follows a space, a comma or «(», so
// a CSS attribute selector such as [role=listitem] or [data-text=x] is plain CSS)
export const PW_ONLY = /(^|[\s,(])(text|css|id|role|data-testid|internal:[a-z-]+)=|:has-text\(|:text(-is|-matches)?\(|:visible\b|>>|:nth-match\(|:right-of\(|:left-of\(|:above\(|:below\(|:near\(/;
// page ops that act: sent once, never replayed in the next document (call)
const ACTS = new Set(["click", "press", "select", "clear", "uploadFile", "uploadFiles", "uploadBegin", "uploadChunk", "uploadFinish", "uploadCancel"]);
export const MAX_TASK_TABS = 2;
// A browser API call (tabs.get, tabs.create …) normally answers in milliseconds. Under memory pressure or behind a modal
// browser dialog Edge left such a promise pending for good, and the run with it (device 4, runs 35764/35767, 24.11.2026).
export const BROWSER_CALL_MS = 30000;
// a page timer that fired this much later than due: the computer slept, the page never had its time
const SLEPT_MS = 15000;

/** Runs in the page (serialized by the browser, so self-contained): the injected library, or «not there yet». */
export function callInPage(op, arg) { const lib = globalThis.__aiwPage; return lib ? lib.run(op, arg) : { missing: true }; }

export function checkSelector(sel) {
  if (typeof sel === "string" && !XPATH.test(sel) && PW_ONLY.test(sel)) throw new FatalError(`селектор «${sel.slice(0, 120)}» понимает только браузер сервера (Playwright: text=, :has-text(), :visible, >>, :nth-match()); в браузере клиента — CSS или XPath (// или xpath=)`);
  return sel;
}
/** A failure of the browser, not of the script (DRIVER.md «Ошибки»): the core retries and never sends it to repair. */
export function envError(m) { const e = new Error(m); e.code = "ENVIRONMENT"; return e; }
/** «Остановить» / the core closed the run: «try» of a program never catches it (the code is in its pass-through list). */
export function stopError(m) { const e = new Error(m || "запуск остановлен"); e.code = "RUNTIME_STOPPING"; return e; }

/** The shared pacing with an abort: a long pause or wait ends at once when the run is stopped. */
export class Human extends Pacing {
  constructor({ fast = false, signal = null } = {}) { super({ fast }); this.signal = signal; }
  check() { if (this.signal?.aborted) throw stopError(this.signal.reason?.message || `${this.signal.reason || ""}` || undefined); }
  async wait(ms) {
    this.check();
    let t = this.ms(Math.round(ms));
    while (t > 0) { const step = Math.min(t, 250); await sleep(step); t -= step; this.check(); }
  }
}

function lower(headers) { const out = {}; headers.forEach((v, k) => { out[k.toLowerCase()] = v; }); return out; }
function dataUrlBytes(url) { const b64 = `${url}`.split(",")[1] || ""; const bin = atob(b64); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; }

export class WebExtDriver {
  /**
   * ext: the WebExtension API (browser ?? chrome); human: the run's Pacing (Human above, so a stop ends its waits);
   * fetch: the service worker's fetch (requests with the browser's cookies for the task's sites); signal: the run's abort.
   */
  constructor({ ext, human, fetch: f = globalThis.fetch?.bind(globalThis), signal = null, windowId = null, noPost = false, uploadFile = null, onPermission = null, setupMaster = null, pageTimeoutMs = 30000, pageRetryDelayMs = 250, browserCallMs = BROWSER_CALL_MS } = {}) {
    this.x = ext; this.human = human || new Human({ signal }); this.fetch = f; this.signal = signal; this.windowId = windowId;
    this.setupMaster = setupMaster;
    // writing the scenario and a test run: no form of the client's site is posted (the node aborts such navigations in
    // page.route; here every document of the task tab gets a submit guard, see guardPost in page-helpers.js)
    this.noPost = !!noPost; this.uploadFile = uploadFile; this.onPermission = onPermission;
    this.pageTimeoutMs = Math.max(1, Number(pageTimeoutMs) || 30000); this.pageRetryDelayMs = Math.max(0, Number(pageRetryDelayMs) || 0); this.browserCallMs = Math.max(1, Number(browserCallMs) || BROWSER_CALL_MS); this.pageAnsweredAt = 0; this.closed = false; this.pageCalls = 0; this.uploadSequence = 0; this.uploadTransfers = new Map();
    this.tabId = null; this.recoveredTabId = null; this.stalledRecoveryCount = 0; this.tabs = []; this.own = new Set(); this.preserve = new Set(); this.status = new Map(); this.openedAt = new Map(); this.tabsOpenedByExtension = 0;
    this.onUpdated = (id, info) => { if (this.own.has(id) && info.status) this.status.set(id, { s: info.status, at: Date.now() }); };
    // a popup or a target=_blank link the site opened from a task tab is the task's: closed with the others at the end
    this.onCreated = (tab) => {
      if (tab.openerTabId == null || !this.own.has(tab.openerTabId)) return;
      if (this.own.size >= MAX_TASK_TABS) { Promise.resolve(this.x.tabs.remove(tab.id)).catch(() => {}); return; }
      this.own.add(tab.id); this.openedAt.set(tab.id, Date.now()); Promise.resolve(this.onTab?.(tab.id, this.tabTelemetry(), this.openedAt.get(tab.id))).catch(() => {});
    };
    this.onRemoved = (id) => {
      this.openedAt.delete(id); this.own.delete(id); this.tabs = this.tabs.filter((tabId) => tabId !== id);
      if (id === this.tabId) this.gone = true;
      Promise.resolve(this.onTabRemoved?.(id, this.tabTelemetry())).catch(() => {});
    };
    this.x.tabs.onUpdated.addListener(this.onUpdated); this.x.tabs.onCreated?.addListener(this.onCreated); this.x.tabs.onRemoved.addListener(this.onRemoved);
  }

  get tab() { return this.tabId; }
  get depth() { return this.tabs.length; }
  tabTelemetry(now = Date.now()) { return { tabs_opened_by_extension: this.tabsOpenedByExtension, tabs_open_count: this.own.size,
    tabs_oldest_age_ms: this.openedAt.size ? Math.max(0, now - Math.min(...this.openedAt.values())) : 0 }; }
  checkAbort() { if (this.signal?.aborted) throw stopError(this.signal.reason?.message || `${this.signal.reason || ""}` || undefined); }

  /** A browser API promise that never answers ends as an environment error instead of holding the run for ever. */
  async browserCall(promise, what, ms = this.browserCallMs) {
    let timer;
    try {
      return await Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
        timer = setTimeout(() => reject(envError(`браузер не ответил за ${Math.round(ms / 1000)} с (${what})`)), ms);
      })]);
    } finally { clearTimeout(timer); }
  }

  /** The run's first tab: setup masters are visible; normal automation tabs stay inactive. */
  async open(adoptedTabId = null) {
    if (adoptedTabId == null) { this.tabId = await this.createTab(); return this.tabId; }
    this.checkAbort();
    let tab;
    try { tab = await this.x.tabs.get(adoptedTabId); } catch { throw envError("переданная владельцем вкладка закрыта"); }
    if (!/^https?:\/\//i.test(tab.url || "") || !Number.isInteger(tab.id)) throw envError("переданная владельцем вкладка больше не открыта на сайте");
    this.tabId = tab.id; this.windowId = tab.windowId; this.own.add(tab.id); this.preserve.add(tab.id);
    await Promise.resolve(this.x.tabs.update(tab.id, { active: true })).catch(() => {});
    if (await showAiWindowOnTop(this.x) && tab.windowId != null) await Promise.resolve(this.x.windows?.update?.(tab.windowId, { focused: true })).catch(() => {});
    return this.tabId;
  }
  async createTab(url = null) {
    this.checkAbort();
    if (this.own.size >= MAX_TASK_TABS) throw envError(`задание уже использует максимум ${MAX_TASK_TABS} фоновых вкладок`);
    const opts = { active: this.setupMaster === "stripe" };
    if (url != null) opts.url = requireAbsoluteHttpUrl(url);
    if (this.windowId != null) opts.windowId = this.windowId;
    const creating = Promise.resolve(this.x.tabs.create(opts));
    let tab, late = false;
    // a tab the browser creates after the run gave up (or ended) is nobody's: closed, never left behind
    creating.then((t) => { if (late || this.closed) Promise.resolve(this.x.tabs.remove(t.id)).catch(() => {}); }, () => {});
    try { tab = await this.browserCall(creating, "открытие вкладки"); } catch (e) { late = true; throw e; }
    if (this.closed) throw stopError(this.signal?.reason?.message || `${this.signal?.reason || ""}` || undefined);
    this.own.add(tab.id); this.openedAt.set(tab.id, Date.now()); this.tabsOpenedByExtension++; this.windowId ??= tab.windowId;
    await Promise.resolve(this.onTab?.(tab.id, this.tabTelemetry(), this.openedAt.get(tab.id))).catch(() => {});
    // Chrome may discard a background tab under memory pressure: not the task's (Firefox has no such option)
    await Promise.resolve(this.x.tabs.update(tab.id, { autoDiscardable: false })).catch(() => {});
    return tab.id;
  }
  /** Every tab of the run: its own, «open tab» ones and popups the site opened from them. */
  async closeAll() {
    this.closed = true;
    const ids = [...this.own].filter((id) => !this.preserve.has(id)); this.own.clear(); this.preserve.clear(); this.tabs = [];
    await Promise.all(ids.map((id) => this.browserCall(this.x.tabs.remove(id), "закрытие вкладки", Math.min(5000, this.browserCallMs)).catch(() => {})));
    this.openedAt.clear();
    this.x.tabs.onUpdated.removeListener(this.onUpdated); this.x.tabs.onCreated?.removeListener(this.onCreated); this.x.tabs.onRemoved.removeListener(this.onRemoved);
  }

  async tabInfo() {
    this.checkAbort();
    if (this.tabId == null) await this.open();
    try { return await this.browserCall(this.x.tabs.get(this.tabId), "чтение вкладки"); }
    catch (e) { if (e?.code === "ENVIRONMENT") throw e; throw envError(closedTabMessage(this.tabId)); }
  }
  async highlight(selector) {
    if (!selector) return false;
    checkSelector(selector);
    const result = await this.script({ target: { tabId: this.tabId }, func: (sel) => {
      document.getElementById("__aiw_await_user_highlight")?.remove();
      let element = null;
      try { element = sel.startsWith("xpath=") || sel.startsWith("//")
        ? document.evaluate(sel.replace(/^xpath=/, ""), document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
        : document.querySelector(sel); } catch { return false; }
      if (!element) return false;
      element.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
      const rect = element.getBoundingClientRect(), mark = document.createElement("div");
      mark.id = "__aiw_await_user_highlight";
      Object.assign(mark.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", left: `${Math.max(0, rect.left - 4)}px`, top: `${Math.max(0, rect.top - 4)}px`, width: `${rect.width + 8}px`, height: `${rect.height + 8}px`, border: "3px solid #f97316", borderRadius: "5px", boxShadow: "0 0 0 3px rgba(249,115,22,.25)" });
      document.documentElement.append(mark); return true;
    }, args: [selector] }).catch(() => null);
    return Boolean(Array.isArray(result) ? result[0]?.result : result);
  }
  async clearHighlight() {
    if (!Number.isInteger(this.tabId)) return;
    await this.script({ target: { tabId: this.tabId }, func: () => document.getElementById("__aiw_await_user_highlight")?.remove() }).catch(() => {});
  }

  // ── navigation ──
  async url() { const t = await this.tabInfo(); return t.url || t.pendingUrl || "about:blank"; }
  async title() { return (await this.tabInfo()).title || ""; }

  /** Waits for the tab's «complete» after `start` (tabs.onUpdated): the extension's domcontentloaded. */
  async navigate(start, timeout, { quiet = false, url = null } = {}) {
    if (url != null) url = requireAbsoluteHttpUrl(url);
    await this.tabInfo();
    const id = this.tabId, x = this.x;
    let done, fail, timer;
    const p = new Promise((res, rej) => { done = res; fail = rej; });
    const upd = (tid, info) => { if (tid === id && info.status === "complete") done(); };
    const rem = (tid) => { if (tid === id) setTimeout(() => fail(envError(closedTabMessage(id))), 0); };
    const ab = () => fail(stopError(this.signal?.reason?.message));
    x.tabs.onUpdated.addListener(upd); x.tabs.onRemoved.addListener(rem); this.signal?.addEventListener?.("abort", ab);
    timer = setTimeout(() => fail(new Error(`страница не открылась за ${Math.round(timeout / 1000)} с`)), timeout);
    // the timeout, the stop and the closed tab end a start() the browser never answered too
    try { this.navigated = true; await Promise.race([Promise.resolve(start()).then(() => p), p]); }
    catch (e) { if (!quiet) throw e; }
    finally { clearTimeout(timer); x.tabs.onUpdated.removeListener(upd); x.tabs.onRemoved.removeListener(rem); this.signal?.removeEventListener?.("abort", ab); }
    if (!quiet) await this.call("ping", {}).catch((e) => { if (e.code === "ENVIRONMENT" || e.code === "RUNTIME_STOPPING") throw e; });
  }
  async goto(url, { timeout = 45000 } = {}) {
    url = requireAbsoluteHttpUrl(url);
    if (this.tabId == null) { await this.openAt(url, timeout); return; }
    await this.navigate(() => this.x.tabs.update(this.tabId, { url }), timeout, { url });
  }
  /**
   * The run's first page opens in a tab created directly at its address. Firefox gives an extension-created about:blank tab the
   * extension's principal (its url reads as the extension's background page) and closed it about 20 s later, aborting Crewell
   * searches on device 13 with «вкладку задания закрыли» (15.11.2026); Chrome/Edge never did.
   */
  async openAt(url, timeout = 45000) {
    url = requireAbsoluteHttpUrl(url);
    const x = this.x; let id = null, done, fail, timer;
    const p = new Promise((res, rej) => { done = res; fail = rej; });
    const upd = (tid, info) => { if (id !== null && tid === id && info.status === "complete") done(); };
    const rem = (tid) => { if (id !== null && tid === id) setTimeout(() => fail(envError(closedTabMessage(id))), 0); };
    const ab = () => fail(stopError(this.signal?.reason?.message));
    p.catch(() => {});
    x.tabs.onUpdated.addListener(upd); x.tabs.onRemoved.addListener(rem); this.signal?.addEventListener?.("abort", ab);
    timer = setTimeout(() => fail(new Error(`страница не открылась за ${Math.round(timeout / 1000)} с`)), timeout);
    try {
      this.navigated = true;
      id = await Promise.race([this.createTab(url), p]); this.tabId = id;
      await Promise.resolve(this.onTab?.(id, this.tabTelemetry(), this.openedAt.get(id))).catch(() => {});
      const now = await Promise.race([Promise.resolve(x.tabs.get(id)).catch(() => null), p]);
      if (now?.status === "complete" && now.url && now.url !== "about:blank") done();
      await p;
    } finally { clearTimeout(timer); x.tabs.onUpdated.removeListener(upd); x.tabs.onRemoved.removeListener(rem); this.signal?.removeEventListener?.("abort", ab); }
    await this.call("ping", {}).catch((e) => { if (e.code === "ENVIRONMENT" || e.code === "RUNTIME_STOPPING") throw e; });
  }
  /** No options: do not wait long and never fail (the way back from a foreign host, as on the node). */
  async back(opts) { await this.navigate(() => this.x.tabs.goBack(this.tabId), opts?.timeout || 10000, { quiet: !opts }); }
  async reload({ timeout = 45000 } = {}) { await this.navigate(() => this.x.tabs.reload(this.tabId), timeout); }
  /** After a click: if a navigation began, wait for it; otherwise return at once. */
  async waitForLoad({ timeout = 15000 } = {}) {
    await this.human.wait(300);
    const t = await this.tabInfo();
    if (t.status !== "loading") return;
    await this.navigate(async () => {}, timeout);
  }
  async newTab() { const id = await this.createTab(); this.tabs.push(this.tabId); this.tabId = id; }
  async closeTab() {
    if (!this.tabs.length) return false;
    const cur = this.tabId; this.tabId = this.tabs.pop(); this.own.delete(cur);
    await Promise.resolve(this.x.tabs.remove(cur)).catch(() => {});
    return true;
  }
  async openPlain() { throw new StepError("страницу простым запросом и через прокси открывает только сервер — в браузере клиента откройте её обычным переходом", { op: "goto" }); }

  /**
   * One call into the page: the library is injected on the first call in a document. An op that acts (a click, a key, a
   * value) never runs twice: the document is made ready first (ping, retried while the tab is between documents), then the
   * op is sent once — a frame removed after it ran (a navigation that committed at once: prerender, bfcache) is taken as
   * done, never repeated in the new document (that repeated a submit without a new permit).
   */
  async call(op, arg) {
    this.checkAbort();
    if (this.tabId == null) await this.open();
    if (arg && typeof arg.sel === "string") checkSelector(arg.sel);
    const once = ACTS.has(op) || (op === "el" && arg?.fn === "setValueEl")
      || (op === "inPage" && arg?.fn === "interruptionInPage" && arg?.arg?.act === true)
      || (op === "inPage" && arg?.fn === "interruptionTargetInPage" && (arg?.arg?.click === true || !!arg?.arg?.setValue));
    if (once && op !== "uploadChunk") {
      const recoveryCount = this.stalledRecoveryCount;
      try { await this.call("ping", {}); }
      catch (e) {
        if (e && typeof e === "object") { e.nothing_done = true; e.deliveryOutcome = "not_sent"; }
        throw e;
      }
      if (this.stalledRecoveryCount !== recoveryCount) {
        const failure = envError("страница перезагрузилась при проверке; действие не отправлено");
        failure.code = "PAGE_RECOVERED";
        failure.nothing_done = true;
        failure.deliveryOutcome = "not_sent";
        throw failure;
      }
    }
    let r = await this.exec(op, arg, { replay: !once });
    if (r && r.missing) {
      // a document without the library: the op did not run there, so it runs once in it
      await this.inject();
      r = await this.exec(op, arg, { replay: !once });
    }
    if (r && r.unloaded) {
      if (op === "inPage" && arg?.fn === "interruptionTargetInPage" && arg?.arg?.click === true) {
        this.navigated = true;
        return { status: "navigation_started" };
      }
      return null;
    }
    if (r == null) throw new Error("страница не ответила (идёт переход?)");
    if (r.missing) throw new Error("не удалось подключиться к странице");
    if (r.error) { const e = new Error(r.error); e.code = r.code || ""; throw e; }
    return r.v;
  }
  async inject() {
    try { await this.script({ target: { tabId: this.tabId }, files: [PAGE_LIB] }); } catch (e) { throw await this.mapError(e); }
    if (this.noPost) await this.exec("guardPost", {});
  }
  async exec(op, arg, { replay = true } = {}) {
    let res;
    try { res = await this.script({ target: { tabId: this.tabId }, func: callInPage, args: [op, arg ?? null] }, { replay }); } catch (e) { throw await this.mapError(e); }
    const first = Array.isArray(res) ? res[0] : null;
    if (first?.error) throw new Error(`${first.error?.message || first.error}`);
    return first ? first.result : null;
  }
  /**
   * executeScript, retried for up to 3 s while the tab is between documents: Firefox answers «Missing host permission»
   * for a tab still on about:blank or mid-navigation although the site is allowed, Chrome «Frame with ID 0 was removed»
   * (both caught by the browser smoke test, 18.10.2026)
   */
  async script(details, { replay = true, retry = 0, afterRecovery = false } = {}) {
    const until = Date.now() + 3000;
    for (;;) {
      this.pageCalls++;
      try {
        let timer;
        try {
          const done = await Promise.race([Promise.resolve(this.x.scripting.executeScript(details)), new Promise((_, reject) => {
            let due = Date.now() + this.pageTimeoutMs, naps = 0;
            const late = () => {
              // the computer slept: the same call gets its time again (nothing is sent twice)
              if (Date.now() - due > SLEPT_MS && naps++ < 5) { due = Date.now() + this.pageTimeoutMs; timer = setTimeout(late, this.pageTimeoutMs); return; }
              const error = new Error("page_script_timeout"); error.code = "PAGE_SCRIPT_TIMEOUT"; reject(error);
            };
            timer = setTimeout(late, this.pageTimeoutMs);
          })]);
          this.pageAnsweredAt = Date.now();
          return done;
        } finally { clearTimeout(timer); }
      }
      catch (e) {
        const m = `${e?.message || e}`;
        if (e?.code === "PAGE_SCRIPT_TIMEOUT") {
          // A sleeping/frozen background renderer may delay an otherwise harmless read. Retry it once before reloading;
          // actions are never replayed because their outcome may already have happened in the old document.
          if (replay && retry === 0 && !this.signal?.aborted) {
            if (this.pageRetryDelayMs) await new Promise((resolve) => setTimeout(resolve, this.pageRetryDelayMs));
            return this.script(details, { replay, retry: 1, afterRecovery });
          }
          const recovered = afterRecovery ? false : await this.recoverStalledTaskTab();
          if (recovered && replay) return this.script(details, { replay, retry: 2, afterRecovery: true });
          const failure = envError(recovered || afterRecovery
            ? "нужна видимая вкладка: страница не ответила после перезагрузки и безопасного повтора"
            : "нужна видимая вкладка: страница не отвечает в фоне после безопасного повтора");
          failure.code = recovered || afterRecovery ? "PAGE_RECOVERED" : failure.code;
          failure.retry = recovered || afterRecovery;
          throw failure;
        }
        const unloaded = /Frame with ID \d+ was removed|frame was removed|No frame with id|Execution context was destroyed|document was unloaded/i.test(m);
        // an op that acts may have run before the document went: done, with the outcome unknown (see call)
        if (unloaded && !replay) return [{ result: { unloaded: true } }];
        if (Date.now() >= until || this.signal?.aborted) throw e;
        // Chrome: the document was replaced while the script went in (a redirect, a navigation not finished) — try again
        if (unloaded) { await new Promise((r) => setTimeout(r, 250)); continue; }
        if (!/Missing host permission|Cannot access contents|permission to access/i.test(m)) throw e;
        const t = await Promise.resolve(this.x.tabs.get(this.tabId)).catch(() => null);
        if (!t) throw e;
        const allowed = /^https?:/.test(t.url || "") ? await Promise.resolve(this.x.permissions.contains({ origins: [`${new URL(t.url).origin}/*`] })).catch(() => false) : false;
        if (!(t.status === "loading" || !/^https?:/.test(t.url || "") || allowed)) throw e;
        await new Promise((r) => setTimeout(r, 250));
      } finally { this.pageCalls = Math.max(0, this.pageCalls - 1); }
    }
  }
  /** A stuck site renderer is recoverable only in a task-owned tab; keep the uncertain page intact and recover in a new tab. */
  async recoverStalledTaskTab() {
    const originalId = this.tabId;
    if (!Number.isInteger(originalId) || !this.own.has(originalId) || (this.preserve.has(originalId) && this.recoveredTabId !== originalId)) return false;
    let replacementId = null, timer, finish, onUpdated;
    const loaded = new Promise((resolve) => { finish = resolve; });
    try {
      const original = await this.browserCall(this.x.tabs.get(originalId), "чтение вкладки");
      const url = original?.url || original?.pendingUrl || "";
      if (!/^https?:\/\//i.test(url) || this.own.size >= MAX_TASK_TABS) return false;
      // tabs.create is inactive and createTab disables auto-discard. The possibly submitted original document is left
      // alone until normal run cleanup; this path never repeats the action that timed out.
      replacementId = await this.createTab(url);
      const replacement = await this.browserCall(this.x.tabs.get(replacementId), "чтение вкладки");
      if (replacement.status !== "complete") {
        onUpdated = (tabId, info) => { if (tabId === replacementId && info.status === "complete") finish(true); };
        this.x.tabs.onUpdated.addListener(onUpdated);
        timer = setTimeout(() => finish(false), 45000);
        Promise.resolve(this.x.tabs.get(replacementId)).then((t) => { if (t?.status === "complete") finish(true); }, () => {});
      } else finish(true);
      const recovered = await loaded;
      if (recovered) {
        this.tabId = replacementId;
        this.recoveredTabId = replacementId;
        this.preserve.add(replacementId);
        this.stalledRecoveryCount++;
      } else if (Number.isInteger(replacementId)) await Promise.resolve(this.x.tabs.remove(replacementId)).catch(() => {});
      return recovered;
    } catch {
      if (Number.isInteger(replacementId)) await Promise.resolve(this.x.tabs.remove(replacementId)).catch(() => {});
      return false;
    }
    finally { clearTimeout(timer); if (onUpdated) this.x.tabs.onUpdated.removeListener(onUpdated); }
  }
  /** The task's tab still exists: what is checked while a person or the model works and the page itself is left alone. */
  async tabAlive() {
    if (!Number.isInteger(this.tabId)) return false;
    try { await this.browserCall(this.x.tabs.get(this.tabId), "чтение вкладки"); return true; } catch { return false; }
  }
  async pageHeartbeat() {
    // Before the run opened any page (Crewell first posts its status to a slow Gloap webhook) a missing tab holds no state:
    // forget it and let the next page call open a fresh one, instead of aborting the run as «вкладку закрыли» (15.11.2026).
    if (!this.navigated) {
      if (this.tabId == null) return false;
      try { await this.browserCall(this.x.tabs.get(this.tabId), "чтение вкладки"); } catch (e) { if (e?.code === "ENVIRONMENT") throw e; this.own.delete(this.tabId); this.tabId = null; return false; }
    }
    const tab = await this.tabInfo();
    if (!/^https?:\/\//i.test(tab.url || "")) return false;
    await this.call("ping", {}); return true;
  }
  async mapError(e) {
    const m = `${e?.message || e}`;
    if (this.signal?.aborted) return stopError(this.signal.reason?.message);
    if (/No tab with id|Invalid tab ID|tab was closed/i.test(m)) return envError(closedTabMessage(this.tabId));
    if (/Cannot access contents|Missing host permission|permission to access|cannot be scripted/i.test(m)) {
      const tab = await this.tabInfo();
      if (!/^https?:\/\//i.test(tab.url || "")) return envError("вкладка пустая или служебная — откройте сайт задания");
      await this.requireSitePermission(tab.url);
      return envError("браузер не разрешил чтение этой страницы; доступ к сайту уже предоставлен");
    }
    if (/error page|chrome-error|about:neterror|net::ERR_/i.test(m)) return envError(`страница не открылась (ошибка сети браузера): ${m.slice(0, 200)}`);
    return e instanceof Error ? e : new Error(m);
  }

  // ── waiting and reading ──
  async waitFor(selector, { state = "visible", timeout = 12000 } = {}) {
    checkSelector(selector);
    const until = Date.now() + timeout;
    for (;;) {
      try { const r = await this.call("state", { sel: selector }); if (state === "attached" ? r.n > 0 : r.visible) return; }
      catch (e) { if (["BAD_SELECTOR", "ENVIRONMENT", "RUNTIME_STOPPING"].includes(e.code) || e instanceof FatalError) throw e; }
      if (Date.now() >= until) throw new Error(`ожидание «${selector}» (${state}) дольше ${timeout} мс`);
      await this.human.wait(Math.min(250, Math.max(0, until - Date.now())) || 1);
    }
  }
  async count(selector) { return this.call("count", { sel: selector }); }
  async isVisible(selector, { nth = null } = {}) { return this.call("isVisible", { sel: selector, nth }); }
  async isEnabled(selector, { nth = null } = {}) { return this.call("isEnabled", { sel: selector, nth }); }
  async isChecked(selector) { return this.call("isChecked", { sel: selector }); }
  async inPage(fn, arg) { return this.call("inPage", { fn, arg: arg ?? null }); }
  async textLength() { return this.inPage("textLengthInPage"); }
  async pageText() { return this.inPage("pageTextInPage"); }
  async capturePageHtml(options) { return this.inPage("capturePageHtmlInPage", options); }
  async pageState() { return this.inPage("pageStateInPage"); }
  /** Configure Stripe in the visible client tab and send the one-time key straight to the vault callback. */
  async stripeSetup({ transfer, awaitUser, reportDeviation } = {}) {
    if (this.setupMaster !== "stripe" || typeof transfer !== "function") throw new Error("Stripe setup is available only in the Stripe setup master");
    await this.inPage("stripeSetupStepInPage").catch(() => {}); // mark the client-visible tab before login or provider checks pause
    const deadline = Date.now() + 15 * 60 * 1000;
    let stalled = 0;
    while (Date.now() < deadline) {
      this.checkAbort();
      const page = await this.pageState().catch(() => "unavailable");
      if (["login", "challenge"].includes(page)) {
        if (typeof awaitUser !== "function") throw new Error("Ожидается вход или проверка на странице Stripe.");
        const answer = await awaitUser({ message: page === "login" ? "Войдите в Stripe в открытой вкладке. Пароль и коды вводите только на странице." : "Завершите проверку Stripe в открытой вкладке. Пароль и коды вводите только на странице.",
          expect: "done", timeout: 15, reason: page, url: await this.url().catch(() => "") });
        if (answer?.status === "aborted") this.checkAbort();
        if (answer?.status === "timeout" || answer?.action === "not_ok") throw new Error("Вход или проверка Stripe не завершены.");
        continue;
      }
      const state = await this.inPage("stripeSetupStepInPage").catch(() => ({ status: "unrecognized" }));
      if (state?.status === "key" && typeof state.key === "string" && /^rk_(?:live|test)_[A-Za-z0-9_]{16,400}$/.test(state.key)) {
        let secret = state.key;
        const saved = await transfer(secret);
        secret = "";
        if (!saved?.saved) throw new Error(saved?.error || saved?.message || "Stripe не сохранил ключ в хранилище компании.");
        return { saved: true, permissions: saved.permissions || null };
      }
      if (state?.status === "human") {
        if (typeof awaitUser !== "function") throw new Error("Stripe ждёт подтверждение действия на странице.");
        const answer = await awaitUser({ message: "Подтвердите запрошенное действие Stripe в этой вкладке, затем продолжите в расширении.", expect: "done", timeout: 15, reason: "payment_confirmation", url: await this.url().catch(() => "") });
        if (answer?.status === "aborted") this.checkAbort();
        if (answer?.status === "timeout" || answer?.action === "not_ok") throw new Error("Подтверждение Stripe не завершено.");
        continue;
      }
      if (state?.status === "waiting" || state?.status === "unrecognized") stalled++; else stalled = 0;
      if (stalled >= 20) {
        await Promise.resolve(reportDeviation?.()).catch(() => {});
        throw new Error("Интерфейс Stripe изменился; отклонение записано в журнал настройки.");
      }
      await this.human.wait(900);
    }
    throw new Error("Мастер Stripe остановился по тайм-ауту. Запустите его ещё раз из панели.");
  }
  async fieldErrors(scope = null) { return this.inPage("fieldErrorsInPage", scope); }
  async semanticSelector(binding) {
    const result = await this.inPage("semanticSelectorInPage", binding);
    if (result?.error) throw Object.assign(new Error(result.error), { code: result.code || "BAD_BINDING" });
    return result?.selector || null;
  }
  async collectionPage(arg) { return this.inPage("collectionPageInPage", arg); }
  async read(selector, { attr = "text", timeout = 10000, nth = null } = {}) { await this.waitFor(selector, { state: "attached", timeout }); return this.call("read", { sel: selector, attr, nth }); }
  async extract(fields) { return this.inPage("extractInPage", fields); }
  async extractList(arg) { checkSelector(arg?.item); return this.inPage("extractListInPage", arg); }
  async outerHtml(selector) { return this.inPage("outerHtmlInPage", selector); }
  async storageGet(key) { return this.inPage("storageGetInPage", key); }
  /**
   * {click}: a click step — here, without the node's network net, any element inside a form that posts counts too (an
   * <a onclick="form.submit()">, a div role=button, a WebForms postback link); a «check» asks only submitsFormEl.
   */
  async submitsForm(selector, { nth = null, click = false } = {}) { return this.call("el", { sel: selector, nth, fn: click ? "postsEl" : "submitsFormEl" }); }
  async isFormControl(selector, { nth = null } = {}) { return this.call("el", { sel: selector, nth, fn: "isFormControlEl" }); }
  async isSensitiveField(selector, { nth = null } = {}) { return this.call("el", { sel: selector, nth, fn: "isSensitiveFieldEl" }).catch(() => true); }
  /** Enter posts the field's form — or, here, clicks a focused button or link (press in page-helpers.js). */
  async enterSubmitsForm() { return this.call("enterPosts", {}); }
  async findByText(selector, { text = "", pattern = null, flags = "iu" } = {}) { return this.call("findByText", { sel: selector, text, pattern, flags }); }
  async diagnosticSnapshot(options = {}) { return this.inPage("snapshotInPage", { diagnostic: true, ...options }); }
  async probeInterruption(handler) { return this.inPage("interruptionInPage", { handler, act: false }); }
  async actInterruption(handler, expected, handlers) { return this.inPage("interruptionInPage", { handler, expected, handlers, act: true }); }
  async interruptionTarget(target) { return this.inPage("interruptionTargetInPage", target); }
  async clickVerifiedTarget(target, expected, handlers) {
    await this.human.wait(rand(180, 520));
    return this.inPage("interruptionTargetInPage", { ...target, expected, handlers, click: true, allowSubmit: !!target?.allowSubmit });
  }
  async setValueVerifiedTarget(target, expected, mutation, handlers) {
    return this.inPage("interruptionTargetInPage", { ...target, expected, handlers, setValue: mutation, allowSubmit: !!target?.allowSubmit });
  }
  async requireSitePermission(url) {
    const origin = new URL(url).origin;
    const origins = [`${origin}/*`];
    // A denied injection can also mean a protected browser page or a document transition.
    // Only the browser permission API establishes that access to this actual origin is missing.
    if (await this.x.permissions.contains({ origins })) return;
    const permission = { domains: [new URL(url).hostname], origins };
    await this.onPermission?.(permission);
    const error = envError("у расширения нет доступа к этому сайту — разрешите его в окне расширения");
    error.permission = permission;
    throw error;
  }
  async snapshot() {
    const tab = await this.tabInfo();
    const url = tab.url || tab.pendingUrl || "about:blank";
    if (!/^https?:\/\//i.test(url)) return { url, title: tab.title || "", text: "Вкладка пустая или служебная. Откройте сайт задания.", elements: [], empty: true };
    await this.requireSitePermission(url);
    return this.inPage("snapshotInPage");
  }
  async aiFillFormSnapshot() {
    const tab = await this.tabInfo();
    const url = tab.url || tab.pendingUrl || "about:blank";
    if (!/^https?:\/\//i.test(url)) return { url, title: tab.title || "", text_excerpt: "", controls: [], links: [], captcha: false, consent_fields: [], _refs: { controls: {}, links: {} } };
    await this.requireSitePermission(url);
    return this.inPage("aiFillFormSnapshotInPage");
  }

  // ── input ──
  /** A synthetic click: the time a hand needs to reach the element, then scrollIntoView + element.click(). */
  async click(selector, { nth = null } = {}) {
    await this.human.wait(rand(180, 520));
    await this.call("click", { sel: selector, nth });
  }
  /** Clear the field, click it, type by character (an occasional typo corrected with Backspace), the node's rhythm. */
  async type(selector, text) {
    await this.human.wait(rand(180, 520));
    await this.call("typeStart", { sel: selector });
    await this.human.wait(rand(200, 600));
    const s = `${text ?? ""}`, long = s.length > 400;
    const neighbours = "qwertyuiopasdfghjklzxcvbnmйцукенгшщзхфывапролджэячсмитьбю";
    for (const ch of s) {
      if (!long && /[a-zа-я]/i.test(ch) && Math.random() < 0.015) {
        await this.call("typeChar", { sel: selector, ch: neighbours[Math.floor(Math.random() * neighbours.length)] });
        await this.human.wait(rand(150, 420));
        await this.call("typeBack", { sel: selector });
        await this.human.wait(rand(80, 200));
      }
      await this.call("typeChar", { sel: selector, ch });
      await this.human.wait(clamp(logNormal(long ? 45 : 105, 0.4), 15, 600) + (/[\s.,!?]/.test(ch) && Math.random() < 0.12 ? rand(200, 700) : 0));
    }
    await this.call("typeEnd", { sel: selector });
  }
  async select(selector, value) { await this.call("select", { sel: selector, value }); }
  async press(key) { await this.call("press", { key }); }
  async setValue(selector, value) { await this.call("el", { sel: selector, fn: "setValueEl", arg: value }); }
  async fill(selector, value) { return this.setValue(selector, value); }
  /** Passwords are set only by the extension vault operation; the page helper accepts password inputs and returns no value. */
  async setPasswordValue(selector, value) {
    if (typeof value !== "string" || !value) throw new Error("пустой пароль из vault");
    const result = await this.call("el", { sel: selector, fn: "setPasswordValueEl", arg: value });
    if (result !== true) throw new Error("не удалось заполнить поле пароля из vault");
    return true;
  }
  async clear(selector) { await this.human.wait(rand(150, 400)); await this.call("clear", { sel: selector }); }
  async hover(selector) { await this.human.wait(rand(150, 400)); await this.call("hover", { sel: selector }); }
  async viewport() { return this.call("viewport", {}).catch(() => null); }
  /** No real cursor here: a few synthetic mousemove events along the way, with the pauses of a hand. */
  async moveMouse(x, y) {
    const from = this.mouse || { x: rand(200, 700), y: rand(150, 450) }; const n = Math.round(rand(4, 8));
    for (let i = 1; i <= n; i++) { await this.call("moveMouse", { x: from.x + ((x - from.x) * i) / n, y: from.y + ((y - from.y) * i) / n }).catch(() => {}); await this.human.wait(rand(20, 60)); }
    this.mouse = { x, y };
  }
  async scroll({ selector = null, direction = "down", times = 1 } = {}) {
    if (selector) checkSelector(selector);
    if (direction === "top" || direction === "bottom") { await this.call("scrollEdge", { sel: selector, dir: direction }).catch((e) => { if (e.code === "ENVIRONMENT" || e.code === "RUNTIME_STOPPING") throw e; }); await this.human.wait(500); return; }
    for (let i = 0; i < times; i++) {
      const dy = selector == null && direction === "down" ? rand(300, 900) : (direction === "up" ? -1 : 1) * (300 + Math.random() * 300);
      await this.call("scrollBy", { sel: selector, dy });
      await this.human.wait(selector == null && direction === "down" ? rand(500, 1600) : 250 + Math.random() * 500);
    }
  }
  // ── requests and files ──
  async fetchPage(url) { return this.inPage("fetchInPage", url); }
  async pageFetchJson(url) { return this.inPage("pageFetchJsonInPage", url); }
  /** A GET from the service worker with the browser's cookies (the host permission of the task's site lets it). */
  async request(url, { timeout = 45000, as = "text", allow = null, inspectNotFound = false } = {}) {
    this.checkAbort();
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    const stop = () => ctrl.abort(); this.signal?.addEventListener?.("abort", stop);
    try {
      let res;
      try { res = await this.fetch(url, { credentials: "include", signal: ctrl.signal, redirect: "follow" }); }
      catch (e) { this.checkAbort(); throw envError(`запрос ${url} не прошёл: ${`${e?.message || e}`.slice(0, 200)}`); }
      // a redirect to another site (the core itself included — the extension may always read kra.name): never read
      if (allow && res.url && !allow(res.url)) { ctrl.abort(); throw new FatalError(`запрос ${url} увёл на чужой адрес ${res.url}`); }
      const out = { ok: res.ok, status: res.status, headers: lower(res.headers), body: null };
      if (!out.ok) {
        if (inspectNotFound && out.status === 404) {
          const reader = res.body?.getReader?.(); let text = "";
          try { while (reader && text.length < 4096) { const { done, value } = await reader.read(); if (done) break; text += new TextDecoder().decode(value, { stream: true }); } }
          finally { await reader?.cancel?.().catch(() => {}); }
          out.body = text.slice(0, 4096);
        }
        return out;
      }
      out.body = as === "bytes" ? new Uint8Array(await res.arrayBuffer()) : await res.text();
      return out;
    } finally { clearTimeout(t); this.signal?.removeEventListener?.("abort", stop); }
  }
  /**
   * «Запрос к API»: a fetch of the extension's background, without the client's cookies unless withCookies — never from
   * inside a page. Redirects are taken by hand (redirect: "manual"): the browser hides the address of a redirect from an
   * extension (an opaque answer), so such an API is refused with a clear error; where the address is visible it is
   * followed only to the task's sites (allow), at most 5 times. The body is read up to maxBytes, then {tooBig}.
   */
  async api({ url, method = "GET", headers = {}, body, timeout = 30000, withCookies = false, maxBytes = 5 * 1024 * 1024, allow = null }) {
    this.checkAbort();
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeout);
    const stop = () => ctrl.abort(); this.signal?.addEventListener?.("abort", stop);
    try {
      let cur = url, m = method, data = body;
      for (let hop = 0; ; hop += 1) {
        let res;
        try { res = await this.fetch(cur, { method: m, headers, body: data, credentials: withCookies ? "include" : "omit", redirect: "manual", cache: "no-store", signal: ctrl.signal }); }
        catch (e) { this.checkAbort(); throw envError(`запрос к API ${cur} не прошёл: ${`${e?.message || e}`.slice(0, 200)}`); }
        if (res.type === "opaqueredirect") throw new FatalError(`API ${cur} ответил переадресацией: в браузере клиента её адрес не виден, запрос не продолжается — укажите в шаге конечный адрес API`);
        const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (loc) {
          const next = new URL(loc, cur).toString();
          if (!allow || !allow(next)) throw new FatalError(`запрос ${url} увёл на чужой адрес ${next}`);
          if (hop >= 5) throw new StepError(`API ${url}: больше 5 переадресаций`, { op: "api" });
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && m === "POST")) { m = "GET"; data = undefined; }
          cur = next; continue;
        }
        const h = lower(res.headers);
        if (Number(h["content-length"]) > maxBytes) { ctrl.abort(); return { status: res.status, headers: h, body: null, url: cur, tooBig: true }; }
        // read by chunks: an answer without Content-Length stops at the limit, not after downloading all of it
        const reader = res.body?.getReader?.();
        if (!reader) { const txt = await res.text(); return txt.length > maxBytes ? { status: res.status, headers: h, body: null, url: cur, tooBig: true } : { status: res.status, headers: h, body: txt, url: cur }; }
        const chunks = []; let size = 0;
        for (;;) {
          let r;
          try { r = await reader.read(); } catch (e) { this.checkAbort(); throw envError(`ответ API ${cur} не дочитан: ${`${e?.message || e}`.slice(0, 200)}`); }   // a timeout while reading: the environment, not a broken step
          const { done, value } = r;
          if (done) break;
          size += value.length;
          if (size > maxBytes) { await reader.cancel().catch(() => {}); return { status: res.status, headers: h, body: null, url: cur, tooBig: true }; }
          chunks.push(value);
        }
        const all = new Uint8Array(size); let at = 0;
        for (const c of chunks) { all.set(c, at); at += c.length; }
        return { status: res.status, headers: h, body: new TextDecoder().decode(all), url: cur };
      }
    } finally { clearTimeout(t); this.signal?.removeEventListener?.("abort", stop); }
  }
  /**
   * Only a link with href (DRIVER.md): its address is fetched; chrome.downloads would put the file on the disk unread. The
   * href is the page's, so it is checked with the core's allow (the task's sites) before a request with the client's
   * cookies — a link to the core's panel or to a site granted for another task is never read (review of 19.10.2026).
   */
  async downloadByClick(selector, { timeout = 60000, allow = null } = {}) {
    const link = await this.call("linkHref", { sel: selector });
    if (!link?.href) throw new StepError(`«${selector}» не ссылка: в браузере клиента файл скачивается только по ссылке с адресом`, { op: "download" });
    if (!allow || !allow(link.href)) throw new FatalError(`файл вне сайтов задачи: ${`${link.href}`.slice(0, 200)}`);
    const res = await this.request(link.href, { timeout, as: "bytes", allow });
    if (!res.ok) throw new StepError(`файл не скачался (${res.status})`, { op: "download" });
    const disp = res.headers["content-disposition"] || "";
    const name = link.name || disp.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1] || decodeURIComponent(new URL(link.href).pathname.split("/").pop() || "file");
    return { bytes: res.body, name };
  }
  async attachFiles(selector, files) {
    this.checkAbort();
    const payload = files.map(({ name, mimeType, bytes, sha256 }) => {
      const fileBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      return { name, mime: mimeType, size: fileBytes.byteLength, sha256, data_base64: toBase64(fileBytes) };
    });
    const result = await this.call("uploadFiles", { sel: selector, files: payload });
    if (result?.error) { const e = new Error(result.error); e.code = result.code || "outcome_unknown"; e.stage = result.stage || e.code; e.readback = result.readback || null; throw e; }
    const readbacks = Array.isArray(result?.readback) ? result.readback : result?.readback ? [result.readback] : [];
    return readbacks.map((readback) => ({ ...readback, hash_verified: !!readback.sha256 }));
  }
  /** Backwards-compatible one-file contract used by browser operations outside the shared interpreter. */
  async attachFile(selector, file) {
    const [result] = await this.attachFiles(selector, [file]);
    return result;
  }
  /** Stage a bounded file stream in the page. One 1 MiB chunk at a time crosses the extension/page IPC boundary. */
  async beginFileUpload(selector, files) {
    const uploadId = `aiw-${Date.now().toString(36)}-${(++this.uploadSequence).toString(36)}`;
    const metadata = files.map(({ name, mimeType, size, sha256 }) => ({ name, mime: mimeType, size: Number(size), sha256 }));
    const result = await this.call("uploadBegin", { sel: selector, upload_id: uploadId, files: metadata });
    if (result?.error) { const e = new Error(result.error); e.code = result.code || "outcome_unknown"; e.stage = result.stage || e.code; throw e; }
    this.uploadTransfers.set(uploadId, metadata);
    return uploadId;
  }
  async appendFileUploadChunk(uploadId, fileIndex, offset, bytes, chunkSha256) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!data.length || data.byteLength > 1024 * 1024) throw Object.assign(new Error("upload_chunk_size"), { code: "bad_type", stage: "bad_type" });
    const result = await this.call("uploadChunk", { upload_id: uploadId, file_index: fileIndex, offset, chunk_base64: toBase64(data), chunk_sha256: chunkSha256 });
    if (result?.error) { const e = new Error(result.error); e.code = result.code || "outcome_unknown"; e.stage = result.stage || e.code; throw e; }
    return result;
  }
  async finishFileUpload(uploadId) {
    const result = await this.call("uploadFinish", { upload_id: uploadId });
    if (result?.error) { const e = new Error(result.error); e.code = result.code || "outcome_unknown"; e.stage = result.stage || e.code; e.readback = result.readback || null; throw e; }
    const metadata = this.uploadTransfers.get(uploadId) || [];
    this.uploadTransfers.delete(uploadId);
    return (Array.isArray(result?.readback) ? result.readback : []).map((got, i) => ({ ...got, sha256: metadata[i]?.sha256 || null, hash_verified: !!metadata[i]?.sha256 }));
  }
  async cancelFileUpload(uploadId) {
    this.uploadTransfers.delete(uploadId);
    try { return await this.call("uploadCancel", { upload_id: uploadId }); } catch { return null; }
  }
  /** screenshot() itself never raises the owner's window; a separate opt-in recovery can focus a handed-over tab. */
  async screenshot(selector = null) {
    const tab = await this.tabInfo();
    const win = await Promise.resolve(this.x.windows?.get?.(tab.windowId)).catch(() => null);
    if (!tab.active || (win && win.focused === false)) throw new Error("нужна видимая вкладка: снимок задания доступен, когда вкладка уже открыта на экране");
    const rect = selector ? await this.call("rect", { sel: selector }) : null;
    if (rect) await this.human.wait(200);
    const png = dataUrlBytes(await captureVisibleTaskTab(this.x.tabs, tab.windowId, tab.id));
    if (!rect || typeof OffscreenCanvas !== "function" || typeof createImageBitmap !== "function") return png;
    const img = await createImageBitmap(new Blob([png], { type: "image/png" }));
    const k = img.width / (rect.vw || img.width) || rect.dpr;
    const sx = Math.max(0, Math.round(rect.x * k)), sy = Math.max(0, Math.round(rect.y * k));
    const w = Math.max(1, Math.min(img.width - sx, Math.round(rect.width * k))), h = Math.max(1, Math.min(img.height - sy, Math.round(rect.height * k)));
    const canvas = new OffscreenCanvas(w, h); canvas.getContext("2d").drawImage(img, sx, sy, w, h, 0, 0, w, h);
    return new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  }
  /** A persona screenshot hides every form control so a code, password or card value typed on the page cannot reach chat. */
  async screenshotForPersona() {
    const marker = "data-aiw-persona-redaction";
    const set = async (enabled) => {
      const func = (key, active) => {
        const existing = document.querySelector(`style[${key}]`);
        if (!active) { existing?.remove(); return true; }
        if (!existing) {
          const style = document.createElement("style"); style.setAttribute(key, "1");
          style.textContent = `input,textarea,select,[contenteditable=true],[role=textbox]{visibility:hidden!important}`;
          (document.head || document.documentElement).append(style);
        }
        return true;
      };
      const results = await this.script({ target: { tabId: this.tabId, allFrames: true }, func, args: [marker, enabled] });
      if (enabled) {
        const redacted = new Set((results || []).filter((row) => row?.result === true).map((row) => row.frameId));
        const frames = await this.x.webNavigation?.getAllFrames?.({ tabId: this.tabId });
        if (!Array.isArray(frames) || !frames.length || !frames.every((frame) => redacted.has(frame.frameId))) throw new Error("persona screenshot frame redaction could not be verified");
      }
    };
    try { await set(true); return await this.screenshot(null); }
    finally { await set(false).catch(() => {}); }
  }
}
