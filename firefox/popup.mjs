import { attachmentPermissionText } from "./attachment-i18n.mjs";
import { detectPairingProvider } from "./pair-code.mjs";
import { handoverThenOpenPanel } from "./chat-client.mjs";
import { browserPanelUrl, renderPanelGuidance } from "./panel-links.mjs";
import { ownerHandoffForTab } from "./owner-handoff-ui.mjs";
import { openPanelForTab } from "./panel.mjs";
import { permissionRequestFailureMessage } from "./permission-help.mjs";
import { SHOW_AI_WINDOW_ON_TOP_KEY } from "./window-preferences.mjs";

// The popup (ADR 098, stage 5): pairing, the connection and the run, «Остановить», the
// permission for the task's sites and «Отключить этот браузер». The state lives in the service worker (background.mjs);
// permissions.request is called right in the click handler — the browser grants it only from a user gesture here.

import { tr, initLocale, uiLanguage as currentLanguage } from "./i18n.mjs";
const ext = globalThis.browser ?? globalThis.chrome;
await initLocale();
const uiLanguage = currentLanguage();
const $ = (id) => document.getElementById(id);
let state = null;
let popupTabId = null;
let gloapHostActionError = "";
let gloapPairReviewError = "";
const ALL_SITES = ["https://*/*", "http://*/*"];

function localizeMarkup() {
  document.documentElement.lang = String(uiLanguage).slice(0, 2).toLowerCase();
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = tr(el.dataset.i18n, el.textContent); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = tr(el.dataset.i18nPlaceholder, el.placeholder); });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => { el.setAttribute("aria-label", tr(el.dataset.i18nAriaLabel, el.getAttribute("aria-label") || "")); });
}
localizeMarkup();

const showAiWindowOnTop = $("show-ai-window-on-top");
Promise.resolve(ext.storage.local.get(SHOW_AI_WINDOW_ON_TOP_KEY)).then((stored) => {
  showAiWindowOnTop.checked = stored?.[SHOW_AI_WINDOW_ON_TOP_KEY] === true;
}).catch(() => { showAiWindowOnTop.checked = false; });
showAiWindowOnTop.addEventListener("change", async () => {
  const requested = showAiWindowOnTop.checked;
  try { await ext.storage.local.set({ [SHOW_AI_WINDOW_ON_TOP_KEY]: requested }); }
  catch { showAiWindowOnTop.checked = !requested; }
});

const tabIds = { aiw: "tab-aiw", gloap: "tab-gloap" };

function send(cmd, extra = {}) { return Promise.resolve(ext.runtime.sendMessage({ cmd, ...extra })).catch((e) => ({ ok: false, message: `${e?.message || e}` })); }

function healthText(label, status, at) {
  const stateText = tr(`health_${status}`, status);
  const time = at && Number.isFinite(new Date(at).getTime()) ? ` · ${new Date(at).toLocaleString(uiLanguage)}` : "";
  return `${tr(label)}: ${stateText}${time}`;
}
function healthState(at, freshMs, freshName) {
  if (!at) return "unknown";
  const age = Date.now() - new Date(at).getTime();
  return age >= 0 && age <= freshMs ? freshName : "stale";
}

$("vault-button").addEventListener("click", () => { Promise.resolve(ext.runtime.openOptionsPage()).catch(() => {}); });
const inspectorButton = $("prof-inspector-button");
inspectorButton.hidden = typeof ext.sidePanel?.open !== "function" && typeof ext.sidebarAction?.open !== "function";
inspectorButton.addEventListener("click", async () => {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (!Number.isInteger(tab?.id)) throw new Error("active tab unavailable");
    await openPanelForTab(ext, tab.id);
    window.close();
  } catch { inspectorButton.textContent = tr("chat_open_error", "Не удалось открыть чат"); }
});
// the vault's state at a glance (owner, 23.10.2026): ✕ not set up, 🔒 locked, ✓ open
send("vault_status").then((r) => {
  const s = r?.summary || {}, [mark, text, cls] = !s.exists ? ["✕", tr("vault_not_initialized"), "off"] : s.unlocked ? ["✓", tr("vault_unlocked"), "on"]
    : ["🔒", tr(s.write_only_available ? "vault_locked_write_only" : "vault_locked"), "locked"];
  $("vault-mark").textContent = mark; $("vault-state").textContent = `· ${text}`; $("vault-button").dataset.vault = cls;
});

function render(st) {
  if (st) state = { ...(state || {}), ...st, gloap: st.gloap ?? state?.gloap };
  if (!state) return;
  const s = state;
  $("panel-aiw").hidden = false; $("panel-gloap").hidden = false;
  renderPairings(s);
  const badgeError = $("badge-error");
  badgeError.hidden = !s.badge_error;
  renderPanelGuidance(badgeError, s.badge_error ? `${tr("badge_error_label", "Последняя ошибка")}: ${s.badge_error}` : "", s.device?.id, tr("pair_panel_link", "Открыть браузеры в панели AI Worker"));
  const updateNotice = $("self-update-notice"), update = s.self_update;
  updateNotice.hidden = !update?.deferred;
  updateNotice.textContent = update?.deferred
    ? tr("self_update_notice", "Доступна версия $version$ — перезагрузится, когда закончатся задания".replace("$version$", update.available_version), [update.available_version])
    : "";
  $("pair").hidden = !!s.paired && s.gloap?.paired === true; $("paired").hidden = !s.paired;
  const el = $("status");
  if (!s.paired) { renderPanelGuidance(el, s.error ? tr("pair_status_unpaired_error", "Не подключено: $error$", [s.error]) : tr("pair_status_unpaired", "Браузер не подключён к AI Worker"), s.device?.id, tr("pair_panel_link", "Открыть браузеры в панели AI Worker")); el.dataset.kind = s.error ? "bad" : ""; }
  else if (s.running) { el.textContent = s.running.account_name
    ? tr("pair_status_running_account", "Выполняется задание «$name$» аккаунта «$account$»", [s.running.name, s.running.account_name])
    : tr("pair_status_running", "Выполняется задание «$name$»", [s.running.name]); el.dataset.kind = "run"; }
  else if (s.conn === "connected") { el.textContent = tr("pair_status_connected", "Подключено к серверу"); el.dataset.kind = "ok"; }
  else if (s.conn === "connecting") { el.textContent = tr("pair_status_connecting", "Подключение к серверу…"); el.dataset.kind = ""; }
  else { renderPanelGuidance(el, tr("pair_status_no_connection", "Нет связи с сервером: $error$", [s.error || ""]), s.device?.id, tr("pair_panel_link", "Открыть браузеры в панели AI Worker")); el.dataset.kind = "bad"; }
  $("device").textContent = s.device?.name ? tr("pair_device_name", "Этот браузер: $name$", [s.device.name]) : "";
  if (document.activeElement !== $("name")) $("name").value = s.browser_name || s.device?.name || "";
  const h = s.health || {};
  $("health-browser").textContent = healthText("health_browser", healthState(h.browser_seen_at, 300000, "seen"), h.browser_seen_at);
  $("health-worker").textContent = healthText("health_worker", healthState(h.service_worker_alive_at, 120000, "alive"), h.service_worker_alive_at);
  $("health-transport").textContent = healthText("health_transport", h.transport?.connected ? "connected" : (h.transport?.last_at ? "disconnected" : "unknown"), h.transport?.last_at);
  $("stop-btn").hidden = !s.running;
  const handoff = Array.isArray(s.owner_handoffs) && popupTabId != null
    ? ownerHandoffForTab(s.owner_handoffs, popupTabId)
    : s.owner_handoff;
  $("owner-handoff").hidden = !handoff;
  if (handoff) {
    $("owner-handoff-title").textContent = `Завершите регистрацию на ${handoff.site || "сайте"}`;
    $("owner-handoff-actions").textContent = (handoff.owner_actions || []).join(" · ") || "Проверьте форму и выполните необходимые действия.";
    $("owner-handoff-filled").textContent = (handoff.filled || []).length ? `Уже заполнено: ${handoff.filled.join(", ")}` : "Поля ещё не заполнены.";
  }
  if (!handoff) $("owner-handoff-error").hidden = true;
  renderMcpSessions(s.mcp_sessions || (s.mcp ? [s.mcp] : []));
  renderPasswordConfirmations(s.password_confirmations || []);
  renderHandover(s);
  $("reconnect-btn").hidden = !s.paired || s.conn === "connected" || s.conn === "connecting";
  // all sites at once (owner, 20.10.2026: the first task stood until he found the per-site button); hidden once granted
  if ((s.paired || s.gloap?.paired) && !s.permission) Promise.resolve(ext.permissions.contains({ origins: ALL_SITES })).then((all) => { $("allsites").hidden = !!all; }).catch(() => {});
  else $("allsites").hidden = true;
  const p = s.permission;
  $("perm").hidden = !p;
  if (!p) { $("perm-error").hidden = true; $("perm-error").textContent = ""; }
  const mcpPanelLinkRow = $("mcp-panel-link-row");
  mcpPanelLinkRow.hidden = !p?.mcp;
  if (p?.mcp) {
    const deviceId = s.device?.id;
    $("mcp-panel-link").href = browserPanelUrl(deviceId);
  }
  if (p) renderPanelGuidance($("perm-text"), p.attachment
    ? attachmentPermissionText(uiLanguage, p.domains)
    : `${p.mcp ? "Ваш ИИ хочет открыть страницы по MCP: " : p.task ? `Задание «${p.task}»: ` : ""}нужен доступ к сайтам ${p.domains.join(", ")}. Кнопка запрашивает доступ только к перечисленным сайтам.`, s.device?.id, tr("mcp_panel_link", "Открыть настройки этого браузера в панели"));
}

function renderPairings(s) {
  const account = s.device?.account_name || s.device?.name || s.browser_name || "";
  $("aiw-pairing-title").textContent = account ? tr("pairing_aiw_account", "AI Worker — $account$", [account]) : tr("pairing_aiw", "AI Worker");
  $("aiw-disconnect-area").hidden = !s.paired;
  const aiwStatus = !s.paired ? tr("pairing_disconnected", "Не подключено") : s.running
    ? tr("pairing_working", "Выполняется задание") : s.conn === "connected" ? tr("pairing_connected", "Подключено")
      : `${tr("pairing_error", "Нет связи")}${s.error ? `: ${s.error}` : ""}`;
  $("aiw-pairing-status").textContent = aiwStatus;

  const g = s.gloap || {};
  $("gloap-pairing-title").textContent = g.label ? tr("pairing_gloap_label", "Gloap — ИИ-инспектор $label$", [g.label]) : tr("pairing_gloap", "Gloap — ИИ-инспектор");
  $("gloap-pair-form").hidden = !!g.paired || !!g.pair_review;
  $("gloap-pair-form").hidden = true;
  renderGloapPairReview(g.pair_review);
  $("gloap-disconnect-area").hidden = !g.paired;
  $("gloap-pairing-status").textContent = !g.paired ? tr("pairing_disconnected", "Не подключено") : g.busy
    ? tr("gloap_busy", "Выполняется задание ИИ-инспектора") : g.last_error
      ? tr("pairing_error", "Нет связи") : tr("pairing_connected", "Подключено");
  const last = g.last_job;
  $("gloap-last-job").hidden = !last;
  $("gloap-last-job").textContent = last ? tr("gloap_last_job", "Последняя задача: $source$ · $kind$ · $status$ · $at$", [
    last.source || last.job_id || "—", last.kind || "—", last.status || "—", last.at ? new Date(last.at).toLocaleString(uiLanguage) : "—",
  ]) : "";
  $("gloap-last-error").hidden = !g.last_error;
  $("gloap-last-error").textContent = g.last_error ? `${tr("gloap_error_label", "Ошибка Gloap")}: ${g.last_error}` : "";
  const origins = Array.isArray(g.permission_origins) ? g.permission_origins : [];
  $("gloap-permission").hidden = true;
  $("gloap-permission-text").textContent = origins.length ? tr("gloap_permission_text", "Для задания Gloap нужен доступ к сайту: $hosts$", [origins.map((x) => x.replace(/^https?:\/\//, "").replace(/\/\*$/, "")).join(", ")]) : "";
  const approved = Array.isArray(g.host_policy?.pairing_approved) ? g.host_policy.pairing_approved : [];
  $("gloap-approved-sites").hidden = !g.paired || !approved.length;
  $("gloap-approved-sites-heading").textContent = tr("gloap_pair_approved_heading", "Подключённые сайты Gloap");
  $("gloap-approved-sites-list").textContent = approved.join(", ");
  const pending = Array.isArray(g.host_policy?.pending) ? g.host_policy.pending : [];
  const notice = $("gloap-host-notice"), list = $("gloap-host-requests");
  notice.hidden = !g.paired || !pending.length;
  $("gloap-host-count").textContent = `${pending.length}`;
  $("gloap-host-error").textContent = gloapHostActionError;
  $("gloap-host-error").hidden = !gloapHostActionError;
  list.replaceChildren();
  for (const request of pending) {
    const item = document.createElement("li"), text = document.createElement("p"), row = document.createElement("div");
    const source = Array.isArray(request.sources) && request.sources.length ? request.sources.join(", ") : "Gloap";
    text.textContent = tr("gloap_host_request", "Gloap просит доступ к сайту $host$ — источник: $source$", [request.host, source]);
    row.className = "row";
    for (const [action, key, fallback, cls] of [["approve", "gloap_host_approve", "Разрешить", "primary"], ["deny", "gloap_host_deny", "Отклонить", "danger"]]) {
      const button = document.createElement("button"); button.type = "button"; button.className = `btn ${cls}`;
      button.textContent = tr(key, fallback);
      button.addEventListener("click", async () => {
        button.disabled = true; gloapHostActionError = "";
        const result = await send("gloap_host_decision", { host: request.host, action });
        if (!result?.ok) gloapHostActionError = result?.message || tr("gloap_host_action_error", "Не удалось сохранить решение.");
        render(result?.state);
      });
      row.append(button);
    }
    item.append(text, row); list.append(item);
  }
}

function renderGloapPairReview(review) {
  const box = $("gloap-pair-review"), hosts = $("gloap-pair-review-hosts");
  box.hidden = !review;
  hosts.replaceChildren();
  if (!review) return;
  const label = review.label || "";
  const listed = [...(review.allowed_hosts || []), ...(review.denied_hosts || [])];
  $("gloap-pair-review-text").textContent = listed.length
    ? tr(label ? "gloap_pair_hosts_intro" : "gloap_pair_hosts_intro_no_label", label ? "Gloap — ИИ-инспектор $label$ будет работать на сайтах:" : "Gloap — ИИ-инспектор будет работать на сайтах:", label ? [label] : undefined)
    : tr(label ? "gloap_pair_hosts_intro_empty" : "gloap_pair_hosts_intro_empty_no_label", label ? "Gloap — ИИ-инспектор $label$ пока не получил список сайтов." : "Gloap — ИИ-инспектор пока не получил список сайтов.", label ? [label] : undefined);
  listed.forEach((host, index) => {
    if (index) hosts.append(document.createTextNode(", "));
    const item = document.createElement("span");
    if ((review.denied_hosts || []).includes(host)) {
      const struck = document.createElement("s"), reason = document.createElement("span");
      item.className = "denied"; struck.textContent = host;
      reason.textContent = ` (${tr("gloap_pair_host_denied", "запрещено для Gloap")})`;
      item.append(struck, reason);
    } else item.textContent = host;
    hosts.append(item);
  });
  hosts.hidden = listed.length === 0;
  $("gloap-pair-review-note").textContent = tr("gloap_pair_host_fallback", "Для сайтов вне списка расширение запросит разрешение при первом задании.");
  $("gloap-pair-review-error").textContent = gloapPairReviewError;
  $("gloap-pair-review-error").hidden = !gloapPairReviewError;
}

// AW-54: how long a handed-over tab is the AI's — chosen by the owner here (his default per browser preselected), the time
// left of the live session, the warning ~2 minutes before the end and «Продлить» (the AI can never extend it itself)
const FALLBACK = { default_minutes: 30, choices: [10, 30, 60, 120, 240, 1440], min_minutes: 5, max_minutes: 1440, idle_minutes: 0, invite_max_minutes: 30, cap_minutes: 1440 };
let limits = FALLBACK;
const human = (m) => m < 60 || m % 60 ? `${m} мин` : `${m / 60} ч`;
const hhmm = (iso) => new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
function fillMinutes(sel, chosen, custom = true) {
  const list = [...new Set([...limits.choices, chosen])].filter(Boolean).sort((a, b) => a - b);
  sel.replaceChildren(...list.map((m) => Object.assign(document.createElement("option"), { value: `${m}`, textContent: human(m), selected: m === chosen })));
  if (custom) sel.append(Object.assign(document.createElement("option"), { value: "custom", textContent: "Своё время…" }));
}
function chosenMinutes() {
  const v = $("handover-min").value;
  const n = v === "custom" ? Number($("handover-custom").value) : Number(v);
  return Number.isInteger(n) && n >= limits.min_minutes && n <= limits.max_minutes ? n : null;
}
function durationHint() {
  const m = chosenMinutes();
  $("handover-hint").textContent = m ? `Если ИИ не начнёт работу за ${Math.max(10, Math.min(limits.invite_max_minutes, m))} мин, передача отменится.${limits.idle_minutes > 0 ? ` Если ИИ ничего не делает ${limits.idle_minutes} мин, сеанс закончится раньше.` : ""}`
    : `Своё время — от ${limits.min_minutes} до ${limits.max_minutes} минут.`;
}
let durationShown = false;
function showDurations(d) {
  if (d) limits = { ...FALLBACK, ...d };
  fillMinutes($("handover-min"), limits.default_minutes); $("handover-custom").hidden = true; durationShown = true; durationHint();
}
$("handover-min").addEventListener("change", () => { const c = $("handover-min").value === "custom"; $("handover-custom").hidden = !c; if (c) $("handover-custom").focus(); durationHint(); });
$("handover-custom").addEventListener("input", durationHint);
function policyLabel(policy) { return policy === "web_interactive" ? "действия разрешены" : policy === "housekeeping" ? "служебный сеанс" : "только чтение"; }
function renderActionError(element, message, deviceId) {
  const text = String(message || "");
  renderPanelGuidance(element, text, deviceId, tr("mcp_panel_link", "Открыть настройки этого браузера в панели"));
}
function sessionLifeText(session) {
  const l = session.life, end = l?.ends_at || session.lease_until;
  if (!end) return "Срок действия не указан";
  const left = Math.max(0, Math.ceil((Date.parse(l?.lease_until || end) - Date.now()) / 60000));
  return l?.ends_by === "idle" ? `Осталось ${left} мин бездействия — до ${hhmm(l.lease_until)}. Общий срок — до ${hhmm(l.ends_at)}.` : `Осталось ${left} мин — до ${hhmm(end)}.`;
}
function renderMcpSessions(sessions) {
  const box = $("mcp"), list = $("mcp-list"); box.hidden = !sessions.length; list.replaceChildren();
  for (const [index, session] of sessions.entries()) {
    const card = document.createElement("article"), title = document.createElement("p"), life = document.createElement("p"), row = document.createElement("div");
    card.className = "mcp-session";
    const origin = session.origin || (session.hosts || []).join(", ") || "сайт пока не открыт";
    title.textContent = session.purpose === "housekeeping" ? tr("mcp_housekeeping_status") : session.attached
      ? `Переданная вкладка: ${origin}${session.title ? ` («${session.title}»)` : ""} · ${policyLabel(session.policy)}`
      : `Отдельное окно: ${origin} · ${policyLabel(session.policy)}`;
    life.className = "life"; life.dataset.warn = session.life?.warn ? "1" : "";
    life.textContent = `${session.paused ? "На паузе · " : ""}${session.life?.warn ? "Скоро закончится: " : ""}${sessionLifeText(session)}`;
    if (index === 0) life.id = "mcp-life";
    row.className = "row";
    if (session.life?.extendable) {
      const select = document.createElement("select"), extend = document.createElement("button");
      if (index === 0) { select.id = "mcp-extend-min"; extend.id = "mcp-extend-btn"; }
      select.setAttribute("aria-label", "Продлить сеанс на");
      const mins = [...new Set([...limits.choices, session.life.duration_minutes || limits.default_minutes])].filter(Boolean).sort((a, b) => a - b);
      for (const n of mins) select.append(Object.assign(document.createElement("option"), { value: `${n}`, textContent: human(n), selected: n === (session.life.duration_minutes || limits.default_minutes) }));
      extend.type = "button"; extend.className = "btn primary"; extend.textContent = "Продлить";
      extend.addEventListener("click", async () => { const err = $("mcp-error"); err.hidden = true; extend.disabled = true;
        const r = await send("mcp_extend", { session_id: session.session_id, minutes: Number(select.value) }); extend.disabled = false;
        if (!r?.ok) { renderActionError(err, r?.message || "Не удалось продлить", state?.device?.id); err.hidden = false; } render(r?.state); });
      row.append(select, extend);
    }
    const pause = document.createElement("button"); pause.type = "button"; pause.className = "btn"; pause.textContent = session.paused ? "Продолжить" : "Пауза";
    pause.addEventListener("click", async () => { pause.disabled = true; const r = await send("mcp_pause", { session_id: session.session_id, on: !session.paused }); render(r?.state); });
    row.append(pause);
    const stop = document.createElement("button"); stop.type = "button"; stop.className = "btn danger"; stop.textContent = "Остановить сеанс";
    stop.addEventListener("click", async () => { stop.disabled = true; const r = await send("mcp_stop", { session_id: session.session_id }); render(r?.state); });
    row.append(stop); card.append(title, life, row); list.append(card);
  }
}
function renderPasswordConfirmations(items) {
  const box = $("password-confirmations"), list = $("password-confirmation-list"); box.hidden = !items.length; list.replaceChildren();
  for (const item of items) {
    const li = document.createElement("li"), span = document.createElement("span"), button = document.createElement("button");
    span.textContent = `${item.origin || "Сайт"} · ${item.password_mode === "preset" ? "заданный пароль" : "уникальный пароль"}${item.confirm_shown ? ` · показано ${hhmm(item.shown_at)}` : " · окно подтверждения не открыто"}`;
    button.type = "button"; button.className = "btn primary"; button.textContent = item.confirm_shown ? "Открыть подтверждение" : "Показать подтверждение";
    button.addEventListener("click", async () => { button.disabled = true; const r = await send("password_confirm_open", { nonce: item.nonce }); button.disabled = false;
      if (!r?.ok) { const err = $("mcp-error"); err.textContent = "Не удалось открыть подтверждение пароля"; err.hidden = false; } });
    li.append(span, button); list.append(li);
  }
}
setInterval(() => { if (state) { renderMcpSessions(state.mcp_sessions || (state.mcp ? [state.mcp] : [])); renderPasswordConfirmations(state.password_confirmations || []); } }, 10000);

// AW-47/48: the owner hands his current tab over to his AI (only by this click; the AI never lists his tabs)
let here = null;   // the tab under the popup, read once at open (the click must call permissions.request without awaiting)
Promise.resolve(ext.tabs?.query?.({ active: true, currentWindow: true })).then((t) => { here = t?.[0] || null; render(); }).catch(() => {});
const originOf = (u) => { try { const x = new URL(u || ""); return /^https?:$/.test(x.protocol) ? x.origin : null; } catch { return null; } };
function renderHandover(s) {
  const box = $("handover"), origin = originOf(here?.url);
  box.hidden = !s.paired || s.conn !== "connected" || (!origin && !(s.handovers || []).length);
  if (box.hidden) return;
  const mine = (s.handovers || []).find((h) => h.tab === here?.id);
  const busyHere = (s.mcp_sessions || (s.mcp ? [s.mcp] : [])).some((session) => session.attached && session.tab_id === here?.id);
  $("handover-btn").hidden = !origin || !!mine || !!busyHere;
  $("handover-duration").hidden = $("handover-btn").hidden;
  // the tab under the popup is already the AI's: no «передайте её» next to its own session
  $("handover-text").hidden = !!(mine || busyHere) || !origin;
  if (!durationShown) showDurations(null);
  const list = $("handover-list"); list.replaceChildren();
  for (const h of s.handovers || []) {
    const li = document.createElement("li"), span = document.createElement("span"), b = document.createElement("button");
    span.textContent = `Передана ИИ: ${h.origin}${h.title ? ` — ${h.title}` : ""} · ждёт ИИ до ${hhmm(h.expires_at)}${h.duration_minutes ? `, затем ${human(h.duration_minutes)}` : ""}`;
    b.type = "button"; b.className = "btn"; b.textContent = "Отозвать";
    b.addEventListener("click", async () => { b.disabled = true; const r = await send("mcp_revoke", { id: h.id }); render(r.state); });
    li.append(span, b); list.append(li);
  }
}
$("handover-btn").addEventListener("click", () => {
  const err = $("handover-error"); err.hidden = true;
  const origin = originOf(here?.url); if (!origin || !here) return;
  const minutes = chosenMinutes();
  if ($("handover-min").value === "custom" && !minutes) { err.textContent = `Своё время — от ${limits.min_minutes} до ${limits.max_minutes} минут.`; err.hidden = false; return; }
  const remember = $("handover-default").checked;
  Promise.resolve(ext.permissions.request({ origins: [`${origin}/*`] })).then(async (granted) => {
    if (!granted) { err.textContent = "Без доступа к этому сайту ИИ не сможет работать в вкладке."; err.hidden = false; return; }
    $("handover-btn").disabled = true;
    // Start the durable service-worker request before opening the panel. Opening a side panel
    // closes the popup in Edge, so waiting here could cancel the only handover request.
    const r = await handoverThenOpenPanel(() => send("mcp_handover", { tabId: here.id, ...(minutes ? { minutes } : {}) }), () => {
      Promise.resolve(openPanelForTab(ext, here.id)).catch(() => {});
    });
    $("handover-btn").disabled = false;
    if (!r?.ok) { err.textContent = r?.message || "Не удалось передать вкладку"; err.hidden = false; }
    else if (r.note) { err.textContent = r.note; err.hidden = false; }
    if (r?.ok && remember && minutes) { const d = await send("mcp_settings", { minutes }); if (d?.settings) limits = { ...FALLBACK, ...d.settings }; }
    render(r?.state);
  }).catch((e) => { err.textContent = `${e?.message || e}`; err.hidden = false; });
});

$("pair-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const code = $("code").value.trim(), err = $("pair-error");
  err.hidden = true;
  const provider = detectPairingProvider(code);
  if (provider === "invalid") { err.textContent = tr("pair_code_invalid", "Неверный формат кода. Проверьте код подключения."); err.hidden = false; $("code").focus(); return; }
  $("pair-btn").disabled = true; $("pair-btn").textContent = tr("pair_button_connecting", "Подключение…");
  const r = provider === "aiworker" ? await send("pair", { code, name: $("name").value }) : await send("gloap_pair_connect", { code });
  // pairing saved the panel's language: show the popup in it right away
  if (r?.ok && provider === "aiworker" && currentLanguage() !== ((await ext.storage.local.get("ui_lang").catch(() => ({})))?.ui_lang || currentLanguage())) { location.reload(); return; }
  $("pair-btn").disabled = false; $("pair-btn").textContent = tr("pair_manual_button", "Подключить по коду");
  if (!r?.ok) { err.textContent = r?.message || tr("pair_code_rejected", "Код не принят. Проверьте его и запросите новый."); err.hidden = false; $("code").focus(); return; }
  $("code").value = "";
  render(r.state);
});

$("gloap-pair-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const code = $("gloap-code").value.trim(), error = $("gloap-pair-error"), button = $("gloap-pair-btn");
  error.hidden = true;
  if (!code) { error.textContent = tr("gloap_code_required", "Введите одноразовый код Gloap."); error.hidden = false; $("gloap-code").focus(); return; }
  gloapPairReviewError = "";
  button.disabled = true; button.textContent = tr("gloap_pair_confirming", "Подключение…");
  const result = await send("gloap_pair_connect", { code });
  button.disabled = false; button.textContent = tr("gloap_pair_button", "Подключить Gloap");
  if (!result?.ok) { error.textContent = result?.code === "pairing_code_expired" ? tr("gloap_code_expired", "Код истёк. Запросите новый код в кабинете Gloap.")
    : result?.message || tr("gloap_pair_error", "Не удалось подключить Gloap."); error.hidden = false; return; }
  $("gloap-code").value = ""; render(result.state);
});

$("gloap-pair-confirm").addEventListener("click", async (event) => {
  const button = event.currentTarget, error = $("gloap-pair-review-error");
  gloapPairReviewError = ""; error.hidden = true; button.disabled = true; button.textContent = tr("gloap_pair_confirming", "Подключение…");
  // owner 14.11.2026: one grant for every recruiting site Gloap may use, like the AI Worker connection (not one site at a time)
  const origins = [...new Set([...(state?.gloap?.pair_review?.allowed_hosts || []).map((host) => `https://${host}/*`), ...ALL_SITES])];
  if (origins.length) {
    let granted = false;
    try { granted = await ext.permissions.request({ origins }); } catch { }
    if (!granted) {
      button.disabled = false; button.textContent = tr("gloap_pair_confirm", "Подключить");
      gloapPairReviewError = tr("gloap_pair_permissions_denied", "Разрешите доступ к перечисленным сайтам в диалоге браузера, чтобы подключить Gloap.");
      error.textContent = gloapPairReviewError; error.hidden = false;
      return;
    }
  }
  const result = await send("gloap_pair_confirm");
  button.disabled = false; button.textContent = tr("gloap_pair_confirm", "Подключить");
  if (!result?.ok) gloapPairReviewError = result?.message || tr("gloap_pair_error", "Не удалось подключить Gloap.");
  render(result?.state);
});

$("gloap-pair-cancel").addEventListener("click", async (event) => {
  const button = event.currentTarget, error = $("gloap-pair-review-error");
  gloapPairReviewError = ""; error.hidden = true; button.disabled = true;
  const result = await send("gloap_pair_cancel");
  button.disabled = false;
  if (!result?.ok) gloapPairReviewError = result?.message || tr("gloap_pair_cancel_error", "Не удалось отменить подключение.");
  render(result?.state);
});

$("gloap-disconnect").addEventListener("click", async (event) => {
  const button = event.currentTarget, error = $("gloap-disconnect-error");
  button.disabled = true; error.hidden = true;
  const result = await send("gloap_unpair");
  button.disabled = false;
  if (!result?.ok) { error.textContent = result?.message || tr("gloap_unpair_error", "Не удалось отключить Gloap."); error.hidden = false; }
  render(result?.state);
});

$("gloap-permission-btn").addEventListener("click", () => {
  const origins = [...new Set([...(state?.gloap?.permission_origins || []), ...ALL_SITES])];
  Promise.resolve(ext.permissions.request({ origins })).then(async (granted) => {
    if (granted) render((await send("gloap_permissions")).state);
  }).catch(() => {});
});

$("connect-install-btn").addEventListener("click", async () => {
  const button = $("connect-install-btn"), error = $("connect-install-error");
  error.hidden = true; button.disabled = true;
  const r = await send("connect_install");
  button.disabled = false;
  if (!r?.ok) { error.textContent = r?.message || "Не удалось открыть страницу подключения"; error.hidden = false; }
});

$("perm-btn").addEventListener("click", () => {
  const error = $("perm-error"); error.hidden = true; error.textContent = "";
  const requested = state?.permission?.origins || [];
  const origins = [...new Set(requested)];
  const showFailure = (outcome) => {
    error.textContent = permissionRequestFailureMessage(state?.browser_name, outcome);
    error.hidden = false;
  };
  // no await before this call: it must stay inside the click (a user gesture)
  let request;
  try { request = ext.permissions.request({ origins }); }
  catch { showFailure("error"); return; }
  Promise.resolve(request).then(async (granted) => {
    if (granted) render((await send("permissions")).state);
    else showFailure("denied");
  }).catch(() => showFailure("error"));
});

$("allsites-btn").addEventListener("click", () => {
  // no await before this call: it must stay inside the click (a user gesture); background hears permissions.onAdded
  Promise.resolve(ext.permissions.request({ origins: ALL_SITES })).then(async (granted) => {
    if (granted) { $("allsites").hidden = true; const result = await send("permissions"); await send("gloap_permissions"); await send("gloap_clear_denials"); render(result.state); }
  }).catch(() => {});
});

$("stop-btn").addEventListener("click", async () => { $("stop-btn").disabled = true; const r = await send("stop"); $("stop-btn").disabled = false; render(r.state); });
async function ownerHandoffAction(action, button) {
  const error = $("owner-handoff-error"); error.hidden = true; button.disabled = true;
  const [activeTab] = await ext.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const handoff = ownerHandoffForTab(state?.owner_handoffs, activeTab?.id);
  const r = handoff ? await send("owner_handoff", { action, run_id: handoff.run_id, tab_id: activeTab.id }) : { ok: false, message: "Откройте вкладку задания, для которого ожидается подтверждение." };
  button.disabled = false;
  if (!r?.ok) { error.textContent = r?.message || "Не удалось подтвердить регистрацию"; error.hidden = false; }
  render(r?.state);
}
$("owner-handoff-done").addEventListener("click", (event) => ownerHandoffAction("done", event.currentTarget));
$("owner-handoff-skip").addEventListener("click", (event) => ownerHandoffAction("skip", event.currentTarget));
$("reconnect-btn").addEventListener("click", async () => { render((await send("reconnect")).state); });
$("forget-btn").addEventListener("click", () => { $("forget-confirm").hidden = false; $("forget-btn").hidden = true; $("forget-yes").focus(); });
$("forget-no").addEventListener("click", () => { $("forget-confirm").hidden = true; $("forget-btn").hidden = false; $("forget-btn").focus(); });
$("forget-yes").addEventListener("click", async () => {
  $("forget-yes").disabled = true; $("forget-error").hidden = true;
  const r = await send("forget");
  $("forget-yes").disabled = false;
  if (!r?.ok) { $("forget-error").textContent = r?.message || tr("pair_forget_error", "Не удалось подтвердить отключение. Подключение сохранено."); $("forget-error").hidden = false; }
  else { $("forget-confirm").hidden = true; $("forget-btn").hidden = false; $("code").focus(); }
  render(r.state);
});

ext.runtime.onMessage.addListener((msg) => { if (msg?.event === "state") render(msg.state); });
Promise.resolve(ext.tabs.query({ active: true, currentWindow: true })).then(async ([tab]) => {
  popupTabId = Number.isInteger(tab?.id) ? tab.id : null;
  const r = await send("status", popupTabId == null ? {} : { tab_id: popupTabId });
  render(r?.state); if (r?.state && !r.state.paired) $("code").focus();
}).catch(() => send("status").then((r) => render(r?.state)));
// this browser's default duration (panel «Браузеры» or «Запомнить»): the cached one first, then the core's
send("mcp_settings").then((r) => { if (r?.settings?.default_minutes) showDurations(r.settings); }).catch(() => {});

// Version next to the title (owner 14.11.2026).
{ const el = document.getElementById("popupVersion"); const api = globalThis.browser ?? globalThis.chrome; if (el && api?.runtime?.getManifest) el.textContent = "v" + api.runtime.getManifest().version; }
