import { attachmentPermissionText } from "./attachment-i18n.mjs";

// The popup (ADR 098, stage 5): pairing with the code from the panel, the connection and the run, «Остановить», the
// permission for the task's sites and «Отключить этот браузер». The state lives in the service worker (background.mjs);
// permissions.request is called right in the click handler — the browser grants it only from a user gesture here.

import { tr, initLocale, uiLanguage as currentLanguage } from "./i18n.mjs";
const ext = globalThis.browser ?? globalThis.chrome;
await initLocale();
const uiLanguage = currentLanguage();
const $ = (id) => document.getElementById(id);
let state = null;
const ALL_SITES = ["https://*/*", "http://*/*"];

function localizeMarkup() {
  document.documentElement.lang = String(uiLanguage).slice(0, 2).toLowerCase();
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = tr(el.dataset.i18n, el.textContent); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = tr(el.dataset.i18nPlaceholder, el.placeholder); });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => { el.setAttribute("aria-label", tr(el.dataset.i18nAriaLabel, el.getAttribute("aria-label") || "")); });
}
localizeMarkup();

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
// the vault's state at a glance (owner, 23.10.2026): ✕ not set up, 🔒 locked, ✓ open
send("vault_status").then((r) => {
  const s = r?.summary || {}, [mark, text, cls] = !s.exists ? ["✕", tr("vault_not_initialized"), "off"] : s.unlocked ? ["✓", tr("vault_unlocked"), "on"]
    : ["🔒", tr(s.write_only_available ? "vault_locked_write_only" : "vault_locked"), "locked"];
  $("vault-mark").textContent = mark; $("vault-state").textContent = `· ${text}`; $("vault-button").dataset.vault = cls;
});

function render(st) {
  state = st || state; if (!state) return;
  const s = state;
  const badgeError = $("badge-error");
  badgeError.hidden = !s.badge_error;
  badgeError.textContent = s.badge_error ? `${tr("badge_error_label", "Последняя ошибка")}: ${s.badge_error}` : "";
  const updateNotice = $("self-update-notice"), update = s.self_update;
  updateNotice.hidden = !update?.deferred;
  updateNotice.textContent = update?.deferred
    ? tr("self_update_notice", "Доступна версия $version$ — перезагрузится, когда закончатся задания".replace("$version$", update.available_version), [update.available_version])
    : "";
  $("pair").hidden = s.paired; $("paired").hidden = !s.paired;
  const el = $("status");
  if (!s.paired) { el.textContent = s.error ? tr("pair_status_unpaired_error", "Не подключено: $error$", { error: s.error }) : tr("pair_status_unpaired", "Браузер не подключён к AI Worker"); el.dataset.kind = s.error ? "bad" : ""; }
  else if (s.running) { el.textContent = s.running.account_name
    ? tr("pair_status_running_account", "Выполняется задание «$name$» аккаунта «$account$»", { name: s.running.name, account: s.running.account_name })
    : tr("pair_status_running", "Выполняется задание «$name$»", { name: s.running.name }); el.dataset.kind = "run"; }
  else if (s.conn === "connected") { el.textContent = tr("pair_status_connected", "Подключено к серверу"); el.dataset.kind = "ok"; }
  else if (s.conn === "connecting") { el.textContent = tr("pair_status_connecting", "Подключение к серверу…"); el.dataset.kind = ""; }
  else { el.textContent = tr("pair_status_no_connection", "Нет связи с сервером: $error$", { error: s.error || "" }); el.dataset.kind = "bad"; }
  $("device").textContent = s.device?.name ? tr("pair_device_name", "Этот браузер: $name$", { name: s.device.name }) : "";
  if (document.activeElement !== $("name")) $("name").value = s.browser_name || s.device?.name || "";
  const h = s.health || {};
  $("health-browser").textContent = healthText("health_browser", healthState(h.browser_seen_at, 300000, "seen"), h.browser_seen_at);
  $("health-worker").textContent = healthText("health_worker", healthState(h.service_worker_alive_at, 120000, "alive"), h.service_worker_alive_at);
  $("health-transport").textContent = healthText("health_transport", h.transport?.connected ? "connected" : (h.transport?.last_at ? "disconnected" : "unknown"), h.transport?.last_at);
  $("stop-btn").hidden = !s.running;
  const handoff = s.owner_handoff;
  $("owner-handoff").hidden = !handoff;
  if (handoff) $("owner-handoff-title").textContent = `Завершите регистрацию на ${handoff.site || "сайте"}`;
  if (!handoff) $("owner-handoff-error").hidden = true;
  renderMcpSessions(s.mcp_sessions || (s.mcp ? [s.mcp] : []));
  renderPasswordConfirmations(s.password_confirmations || []);
  renderHandover(s);
  $("reconnect-btn").hidden = !s.paired || s.conn === "connected" || s.conn === "connecting";
  // all sites at once (owner, 20.10.2026: the first task stood until he found the per-site button); hidden once granted
  if (s.paired && !s.permission) Promise.resolve(ext.permissions.contains({ origins: ALL_SITES })).then((all) => { $("allsites").hidden = !!all; }).catch(() => {});
  else $("allsites").hidden = true;
  const p = s.permission;
  $("perm").hidden = !p;
  if (p) $("perm-text").textContent = p.attachment
    ? attachmentPermissionText(uiLanguage, p.domains)
    : `${p.mcp ? "Ваш ИИ хочет открыть страницы по MCP: " : p.task ? `Задание «${p.task}»: ` : ""}нужен доступ к сайтам ${p.domains.join(", ")}.${p.mcp ? " Кнопка запрашивает только эти сайты." : " Разрешите один раз — сразу для всех сайтов и заданий."}`;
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
        if (!r?.ok) { err.textContent = r?.message || "Не удалось продлить"; err.hidden = false; } render(r?.state); });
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
  // no await before this call: it must stay inside the click (a user gesture)
  Promise.resolve(ext.permissions.request({ origins: [`${origin}/*`] })).then(async (granted) => {
    if (!granted) { err.textContent = "Без доступа к этому сайту ИИ не сможет работать в вкладке."; err.hidden = false; return; }
    $("handover-btn").disabled = true;
    const r = await send("mcp_handover", { tabId: here.id, ...(minutes ? { minutes } : {}) });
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
  if (!code) { err.textContent = "Введите код из панели"; err.hidden = false; $("code").focus(); return; }
  $("pair-btn").disabled = true; $("pair-btn").textContent = tr("pair_button_connecting", "Подключение…");
  const r = await send("pair", { code, name: $("name").value });
  // pairing saved the panel's language: show the popup in it right away
  if (r?.ok && currentLanguage() !== ((await ext.storage.local.get("ui_lang").catch(() => ({})))?.ui_lang || currentLanguage())) { location.reload(); return; }
  $("pair-btn").disabled = false; $("pair-btn").textContent = tr("pair_manual_button", "Подключить по коду");
  if (!r?.ok) { err.textContent = r?.message || "Не удалось подключиться"; err.hidden = false; $("code").focus(); return; }
  $("code").value = "";
  render(r.state);
});

$("connect-install-btn").addEventListener("click", async () => {
  const button = $("connect-install-btn"), error = $("connect-install-error");
  error.hidden = true; button.disabled = true;
  const r = await send("connect_install");
  button.disabled = false;
  if (!r?.ok) { error.textContent = r?.message || "Не удалось открыть страницу подключения"; error.hidden = false; }
});

$("perm-btn").addEventListener("click", () => {
  // MCP requests only the scoped origins named by this operation; task permissions retain the existing all-sites option.
  const requested = state?.permission?.origins || [];
  const origins = state?.permission?.mcp ? [...new Set(requested)] : [...new Set([...requested, ...ALL_SITES])];
  // no await before this call: it must stay inside the click (a user gesture)
  Promise.resolve(ext.permissions.request({ origins })).then(async (granted) => {
    if (granted) render((await send("permissions")).state);
  }).catch(() => {});
});

$("allsites-btn").addEventListener("click", () => {
  // no await before this call: it must stay inside the click (a user gesture); background hears permissions.onAdded
  Promise.resolve(ext.permissions.request({ origins: ALL_SITES })).then(async (granted) => {
    if (granted) { $("allsites").hidden = true; render((await send("permissions")).state); }
  }).catch(() => {});
});

$("stop-btn").addEventListener("click", async () => { $("stop-btn").disabled = true; const r = await send("stop"); $("stop-btn").disabled = false; render(r.state); });
async function ownerHandoffAction(action, button) {
  const error = $("owner-handoff-error"); error.hidden = true; button.disabled = true;
  const r = await send("owner_handoff", { action }); button.disabled = false;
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
send("status").then((r) => { render(r?.state); if (r?.state && !r.state.paired) $("code").focus(); });
// this browser's default duration (panel «Браузеры» or «Запомнить»): the cached one first, then the core's
send("mcp_settings").then((r) => { if (r?.settings?.default_minutes) showDurations(r.settings); }).catch(() => {});
