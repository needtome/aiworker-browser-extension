import { FatalError } from "./errors.mjs";
import { hostAllowed } from "./values.mjs";

const MAX_HANDLERS = 8;
const MAX_TIMES = 5;

/** Keep the PHP task-domain alias for Threads aligned with Program::hostAllowed. */
export function interruptionHostAllowed(url, domains) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return false; }
  const allowed = (Array.isArray(domains) ? domains : []).map((domain) => `${domain || ""}`.toLowerCase().replace(/^www\./, ""));
  if (["threads.com", "threads.net"].includes(host) && allowed.some((domain) => ["threads.com", "threads.net"].includes(domain))) return true;
  return hostAllowed(url, domains || []);
}

function safeHandler(handler) {
  const id = typeof handler?.id === "string" ? handler.id : "";
  const match = handler?.match;
  const action = handler?.action;
  const hasOnlyKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key));
  const validLiteral = (value, max) => typeof value === "string" && value.trim().length > 0
    && value.length <= max && !value.includes("{{");
  const max = handler?.max_times;
  return /^[a-z][a-z0-9_-]{0,63}$/i.test(id)
    && hasOnlyKeys(match, ["text", "desc", "selector"])
    && (["text", "desc", "selector"].some((key) => validLiteral(match[key], key === "selector" ? 300 : 160)))
    && ["text", "desc", "selector"].every((key) => match[key] === undefined || validLiteral(match[key], key === "selector" ? 300 : 160))
    && hasOnlyKeys(action, ["type", "selector"]) && action.type === "close"
    && (action.selector === undefined || validLiteral(action.selector, 300))
    && Number.isInteger(max) && max >= 1 && max <= MAX_TIMES;
}

function matchLabel(handler) {
  const match = handler.match || {};
  return Object.entries(match).filter(([, value]) => value).map(([key, value]) => key + ":" + String(value).slice(0, 120)).join(" & ").slice(0, 240);
}

function actionLabel(handler) {
  return (handler.action?.type || "?") + (handler.action?.selector ? ":" + String(handler.action.selector).slice(0, 120) : "");
}

function eventFor(handler, outcome, extra = {}) {
  return { id: handler.id, match: matchLabel(handler), action: actionLabel(handler), outcome, ...extra };
}

/**
 * Run one uniquely matching, explicitly declared safe overlay handler at a time.
 * Drivers must re-resolve and re-check the DOM inside actInterruption; no page refs or coordinates are retained.
 */
export async function dispatchInterruptions({ handlers, counts, driver, domains, log, afterError = "", targetProvider = null, targetRequired = false,
  targetBaseline = null } = {}) {
  const rules = Array.isArray(handlers) ? handlers : [];
  if (!rules.length) return { handled: false };
  if (rules.length > MAX_HANDLERS || rules.some((handler) => !safeHandler(handler))
    || new Set(rules.map((handler) => handler.id)).size !== rules.length) {
    throw new FatalError("interrupt handlers не прошли runtime safety validation");
  }
  if (typeof driver?.probeInterruption !== "function" || typeof driver?.actInterruption !== "function")
    throw new FatalError("этот браузерный исполнитель не поддерживает безопасные interrupt handlers");

  let handled = false, expectedUrl = null, expectedPage = null, targetGuard = null;
  const maxActions = rules.reduce((total, rule) => total + Number(rule.max_times), 0);
  for (let round = 0; round <= maxActions; round++) {
    let url;
    try { url = await driver.url(); }
    catch { throw new FatalError("interrupt handlers: не удалось проверить адрес страницы"); }
    if (expectedUrl !== null && url !== expectedUrl) throw new FatalError("interrupt handler: URL изменился между закрытиями");
    if (!/^https?:\/\//i.test(url)) return { handled };
    if (!interruptionHostAllowed(url, domains || [])) throw new FatalError("interrupt handler отклонён: страница вне сайтов задания");

    const probes = [];
    for (const handler of rules) {
      let probe;
      try { probe = await driver.probeInterruption(handler); }
      catch (error) {
        log?.(eventFor(handler, "probe_error", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
        throw new FatalError("interrupt handler " + handler.id + ": ошибка проверки overlay");
      }
      if (probe?.url !== url || typeof probe?.page_fingerprint !== "string" || !probe.page_fingerprint) {
        log?.(eventFor(handler, "stale"));
        throw new FatalError("interrupt handler " + handler.id + ": fingerprint документа или URL отсутствует либо изменился");
      }
      if (expectedUrl !== null && (probe.url !== expectedUrl || probe.page_fingerprint !== expectedPage)) {
        log?.(eventFor(handler, "stale"));
        throw new FatalError("interrupt handler " + handler.id + ": после закрытия изменился документ или URL");
      }
      expectedUrl ??= url; expectedPage ??= probe.page_fingerprint;
      if (probe?.status === "no_match") {
        if (afterError) log?.(eventFor(handler, "no_match_after_error", { error: String(afterError).slice(0, 60) }));
        probes.push({ handler, probe });
        continue;
      }
      if (probe?.status !== "match") {
        const outcome = ["ambiguous", "unsafe", "stale", "close_failed", "overlap"].includes(probe?.status) ? probe.status : "invalid_match";
        log?.(eventFor(handler, outcome));
        throw new FatalError("interrupt handler " + handler.id + ": " + outcome + "; запуск остановлен");
      }
      if (probe.url !== url || typeof probe.page_fingerprint !== "string" || !probe.page_fingerprint || typeof probe.fingerprint !== "string" || !probe.fingerprint) {
        log?.(eventFor(handler, "stale"));
        throw new FatalError("interrupt handler " + handler.id + ": документ или адрес изменился во время проверки");
      }
      if (expectedUrl !== null && (probe.url !== expectedUrl || probe.page_fingerprint !== expectedPage)) {
        log?.(eventFor(handler, "stale"));
        throw new FatalError("interrupt handler " + handler.id + ": после закрытия изменился документ или URL");
      }
      probes.push({ handler, probe });
    }
    const active = probes.filter(({ probe }) => probe.status === "match");
    if (!active.length) {
      if (targetBaseline && typeof targetProvider === "function") {
        const target = await targetProvider();
        let current;
        try { current = await driver.interruptionTarget(target); }
        catch { throw new FatalError("interrupt handler: исходная цель не перепроверена до действия"); }
        if (current?.status !== "unique" || current.fingerprint !== targetBaseline.fingerprint
          || current.page_fingerprint !== targetBaseline.page_fingerprint || current.url !== targetBaseline.url
          || !!current.submits_form !== !!targetBaseline.submits_form || url !== targetBaseline.url) {
          throw new FatalError("interrupt handler: до действия изменилась исходная цель, документ или destination");
        }
      }
      return { handled, ...(targetGuard ? { target_guard: targetGuard } : {}) };
    }
    if (active.length !== 1) {
      for (const { handler } of active) log?.(eventFor(handler, "overlap"));
      throw new FatalError("interrupt handlers пересекаются: запуск остановлен до закрытия окна");
    }
    const { handler, probe } = active[0];

    const count = Number(counts?.get(handler.id)) || 0;
    if (count >= handler.max_times) {
      log?.(eventFor(handler, "max_times", { max_times: handler.max_times }));
      throw new FatalError("interrupt handler " + handler.id + ": исчерпан max_times=" + handler.max_times);
    }

    let target = null, targetBefore = null;
    if (typeof targetProvider === "function") {
      try { target = await targetProvider(); }
      catch (error) {
        log?.(eventFor(handler, "target_probe_error", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
        throw new FatalError("interrupt handler " + handler.id + ": не удалось проверить исходную цель");
      }
      if (targetRequired && !target) {
        log?.(eventFor(handler, "target_unsafe"));
        throw new FatalError("interrupt handler " + handler.id + ": целевой элемент не задан");
      }
      if (target) {
        if (typeof driver.interruptionTarget !== "function") throw new FatalError("этот браузерный исполнитель не умеет проверять стабильность цели");
        try { targetBefore = await driver.interruptionTarget(target); }
        catch (error) {
          log?.(eventFor(handler, "target_probe_error", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
          throw new FatalError("interrupt handler " + handler.id + ": ошибка проверки исходной цели");
        }
        if (targetBefore?.status !== "unique" || targetBefore.page_fingerprint !== probe.page_fingerprint || targetBefore.url !== url
          || (targetBefore.submits_form && !target.allowSubmit)) {
          const outcome = targetBefore?.status === "ambiguous" ? "target_ambiguous" : "target_unsafe";
          log?.(eventFor(handler, outcome));
          throw new FatalError("interrupt handler " + handler.id + ": исходная цель отсутствует, отправляет форму, изменилась или неоднозначна");
        }
        if (targetBaseline && (targetBefore.fingerprint !== targetBaseline.fingerprint || targetBefore.page_fingerprint !== targetBaseline.page_fingerprint
          || targetBefore.url !== targetBaseline.url || !!targetBefore.submits_form !== !!targetBaseline.submits_form))
          throw new FatalError("interrupt handler " + handler.id + ": исходная цель изменилась после проверки согласия");
        if (targetGuard && (targetBefore.fingerprint !== targetGuard.fingerprint || targetBefore.page_fingerprint !== targetGuard.page_fingerprint || targetBefore.url !== targetGuard.url))
          throw new FatalError("interrupt handler " + handler.id + ": исходная цель изменилась между закрытиями");
      }
    }

    // Recheck every rule immediately before the action, and fail if the page changed since the full preflight.
    const currentUrl = await driver.url().catch(() => "");
    if (currentUrl !== url) {
      log?.(eventFor(handler, "stale"));
      throw new FatalError("interrupt handler " + handler.id + ": адрес страницы изменился до закрытия");
    }
    const rechecked = [];
    for (const currentHandler of rules) {
      let current;
      try { current = await driver.probeInterruption(currentHandler); }
      catch (error) {
        log?.(eventFor(currentHandler, "probe_error", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
        throw new FatalError("interrupt handler " + currentHandler.id + ": повторная проверка overlay завершилась ошибкой");
      }
      if (!["match", "no_match"].includes(current?.status)) {
        const outcome = ["ambiguous", "unsafe", "stale", "close_failed", "overlap"].includes(current?.status) ? current.status : "invalid_match";
        log?.(eventFor(currentHandler, outcome));
        throw new FatalError("interrupt handler " + currentHandler.id + ": " + outcome + "; запуск остановлен");
      }
      if (expectedUrl !== null && (current.url !== expectedUrl || current.page_fingerprint !== expectedPage)) {
        log?.(eventFor(currentHandler, "stale"));
        throw new FatalError("interrupt handler " + currentHandler.id + ": документ или URL изменился при повторной проверке");
      }
      rechecked.push({ handler: currentHandler, probe: current });
    }
    const activeAgain = rechecked.filter(({ probe: current }) => current.status === "match");
    if (activeAgain.length !== 1 || activeAgain[0].handler.id !== handler.id
      || activeAgain[0].probe.fingerprint !== probe.fingerprint || activeAgain[0].probe.page_fingerprint !== probe.page_fingerprint
      || activeAgain[0].probe.url !== url) {
      log?.(eventFor(handler, activeAgain.length > 1 ? "overlap" : "stale"));
      throw new FatalError("interrupt handler " + handler.id + ": правила или документ изменились до закрытия");
    }

    if (typeof driver.actInterruption !== "function") throw new FatalError("этот браузерный исполнитель не поддерживает безопасное закрытие overlay");
    counts?.set(handler.id, count + 1);
    let result;
    try { result = await driver.actInterruption(handler, probe, rules); }
    catch (error) {
      log?.(eventFor(handler, "action_error", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
      throw new FatalError("interrupt handler " + handler.id + ": действие закрытия завершилось ошибкой");
    }
    if (result?.status !== "closed") {
      const outcome = result?.status === "no_match" ? "stale" : (["ambiguous", "unsafe", "close_failed", "stale", "overlap"].includes(result?.status) ? result.status : "action_failed");
      log?.(eventFor(handler, outcome));
      throw new FatalError("interrupt handler " + handler.id + ": " + outcome + "; целевой шаг не продолжен");
    }
    if (result.page_fingerprint !== probe.page_fingerprint || result.url !== url) {
      log?.(eventFor(handler, "page_changed"));
      throw new FatalError("interrupt handler " + handler.id + ": после закрытия изменился документ или URL");
    }
    const afterUrl = await driver.url().catch(() => "");
    if (afterUrl !== url || !interruptionHostAllowed(afterUrl, domains || [])) {
      log?.(eventFor(handler, "page_changed"));
      throw new FatalError("interrupt handler " + handler.id + ": после закрытия изменился URL");
    }
    if (target) {
      let targetAfter;
      try { targetAfter = await driver.interruptionTarget(target); }
      catch (error) {
        log?.(eventFor(handler, "target_changed", { error: String(error?.code || error?.name || "error").slice(0, 60) }));
        throw new FatalError("interrupt handler " + handler.id + ": цель после закрытия overlay не проверена");
      }
      if (targetAfter?.status !== "unique" || targetAfter.fingerprint !== targetBefore.fingerprint
        || !!targetAfter.submits_form !== !!targetBefore.submits_form
        || targetAfter.page_fingerprint !== probe.page_fingerprint || targetAfter.url !== url) {
        log?.(eventFor(handler, "target_changed"));
        throw new FatalError("interrupt handler " + handler.id + ": цель, форма или destination изменились после закрытия overlay");
      }
      targetGuard = { target, fingerprint: targetBefore.fingerprint, page_fingerprint: probe.page_fingerprint, url,
        ...(targetBefore.stable_fingerprint ? { stable_fingerprint: targetBefore.stable_fingerprint } : {}), submits_form: !!targetBefore.submits_form };
    }
    const outcome = afterError ? "closed_after_error" : "closed";
    log?.(eventFor(handler, outcome, afterError ? { error: String(afterError).slice(0, 60) } : {}));
    handled = true;
  }
  throw new FatalError("interrupt handlers превысили суммарный лимит действий");
}
