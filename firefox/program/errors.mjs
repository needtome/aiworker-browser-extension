// The control signals and failures of a site-task program (ADR 094), shared by every runtime that runs it (ADR 098):
// the node (Playwright) and the browser extension. The codes are what the core and the reports read — never rename them.

/** «Остановить запуск» (ok / error / login / skipped) and «Выйти из повтора»: control signals, not failures of a step. */
export class StopRun extends Error { constructor(mode, m) { super(m || "запуск остановлен сценарием"); this.code = "STOP_RUN"; this.mode = mode || "ok"; } }
/** A per-item hold that waits for an owner action, without ending the task run. */
export class OwnerHold extends Error {
  constructor({ reason_code, site, url, reason }) {
    super(reason || "Ожидается проверка сайта владельцем");
    this.code = "OWNER_HOLD";
    this.reason_code = reason_code;
    this.site = site;
    this.url = url;
    this.reason = reason || "";
  }
}
export class BreakLoop extends Error { constructor() { super("break"); this.code = "BREAK"; } }
export class SkipItem extends Error { constructor() { super("skip item"); this.code = "SKIP_ITEM"; } }
/** A test run («Проверить до этого шага») reached the chosen step: the run ends here, successfully. */
export class TestReached extends Error { constructor() { super("test reached"); this.code = "TEST_REACHED"; } }
export class AuthRequiredError extends Error { constructor(m = "Вход на сайт не выполнен") { super(m); this.code = "AUTH_REQUIRED"; } }
/**
 * The API refused the task's key (401 / 403 of «Запрос к API»): a repair of the scenario cannot fix a key and a retry gets
 * the same answer, so the core stops the task until the client changes «Ключи доступа» and tells him once (report.api_auth).
 */
export class ApiAuthError extends Error { constructor(m = "доступ к API отклонён: проверьте ключ в «Ключах доступа»") { super(m); this.code = "API_AUTH"; } }
export class StepError extends Error { constructor(m, step) { super(m); this.code = "STEP_FAILED"; this.step = step; } }
/** Navigation must never resolve a missing or relative address against an extension page or an unrelated current URL. */
export function requireAbsoluteHttpUrl(value, step = { op: "goto" }) {
  const raw = `${value ?? ""}`.trim();
  let parsed;
  try { parsed = new URL(raw); } catch {}
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    const shown = raw.length > 160 ? `${raw.slice(0, 157)}…` : raw;
    throw new StepError(`адрес страницы пустой или неполный: «${shown}»`, step);
  }
  return raw;
}
/** A domain check failed after the page ran: this is a failed watchdog outcome, not a broken program step. */
export class WatchdogFailed extends Error {
  constructor(message, evidence = null) { super(`WATCHDOG_FAILED: ${message}`); this.code = "WATCHDOG_FAILED"; this.evidence = evidence; }
}
export class FatalError extends Error { constructor(m) { super(m); this.code = "FATAL"; } }
/**
 * Navigation outside the task's sites, refused before anything happened. Uncaught it stops the run like any fatal error, but
 * «Попробовать» may skip that one element: a feed routinely carries links to other sites (T176, Hacker News).
 */
export class OffDomainError extends FatalError { constructor(m) { super(m); this.catchable = true; } }
/**
 * ADR 136: the next step needs the other executor (where: server / client_browser). Not a failure: the runtime reports the
 * run's state (Interpreter.handoverState) and the core gives the rest of the run to the executor of that place.
 */
export class Handover extends Error { constructor(where, path, op) { super(`дальше — ${where === "client_browser" ? "в браузере клиента" : "на сервере"}`); this.code = "HANDOVER"; this.where = where; this.path = path; this.op = op; } }
