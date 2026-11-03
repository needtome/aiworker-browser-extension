// The control signals and failures of a site-task program (ADR 094), shared by every runtime that runs it (ADR 098):
// the node (Playwright) and the browser extension. The codes are what the core and the reports read — never rename them.

/** «Остановить запуск» (ok / error / login / skipped) and «Выйти из повтора»: control signals, not failures of a step. */
export class StopRun extends Error { constructor(mode, m) { super(m || "запуск остановлен сценарием"); this.code = "STOP_RUN"; this.mode = mode || "ok"; } }
export class BreakLoop extends Error { constructor() { super("break"); this.code = "BREAK"; } }
/** A test run («Проверить до этого шага») reached the chosen step: the run ends here, successfully. */
export class TestReached extends Error { constructor() { super("test reached"); this.code = "TEST_REACHED"; } }
export class AuthRequiredError extends Error { constructor(m = "Вход на сайт не выполнен") { super(m); this.code = "AUTH_REQUIRED"; } }
/**
 * The API refused the task's key (401 / 403 of «Запрос к API»): a repair of the scenario cannot fix a key and a retry gets
 * the same answer, so the core stops the task until the client changes «Ключи доступа» and tells him once (report.api_auth).
 */
export class ApiAuthError extends Error { constructor(m = "доступ к API отклонён: проверьте ключ в «Ключах доступа»") { super(m); this.code = "API_AUTH"; } }
export class StepError extends Error { constructor(m, step) { super(m); this.code = "STEP_FAILED"; this.step = step; } }
export class FatalError extends Error { constructor(m) { super(m); this.code = "FATAL"; } }
/**
 * ADR 136: the next step needs the other executor (where: server / client_browser). Not a failure: the runtime reports the
 * run's state (Interpreter.handoverState) and the core gives the rest of the run to the executor of that place.
 */
export class Handover extends Error { constructor(where, path, op) { super(`дальше — ${where === "client_browser" ? "в браузере клиента" : "на сервере"}`); this.code = "HANDOVER"; this.where = where; this.path = path; this.op = op; } }
