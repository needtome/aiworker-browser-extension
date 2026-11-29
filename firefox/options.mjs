import { tr, initLocale } from "./i18n.mjs";
import { detectPairingProvider } from "./pair-code.mjs";
await initLocale();
const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
let summary = null, profiles = [], importedFile = null, revealTimer = null, activityTimer = null, gloapOrigins = [], gloapPairReview = null;
const send = (cmd, extra = {}) => Promise.resolve(ext.runtime.sendMessage({ cmd, ...extra })).catch((e) => ({ ok: false, message: `${e?.message || e}` }));
const showError = (message = "") => { $("error").textContent = message; $("error").hidden = !message; };
const date = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("ru-RU"); };
document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = tr(el.dataset.i18n, el.textContent); });

function renderPairings(aiw = {}, gloap = {}) {
  gloapPairReview = gloap.pair_review || null;
  const account = aiw.device?.account_name || aiw.device?.name || aiw.browser_name || "";
  $("options-aiw-title").textContent = account ? tr("pairing_aiw_account", "AI Worker — $account$", [account]) : tr("pairing_aiw", "AI Worker");
  $("options-aiw-status").textContent = !aiw.paired ? tr("pairing_disconnected", "Не подключено") : aiw.running
    ? tr("pairing_working", "Выполняется задание") : aiw.conn === "connected" ? tr("pairing_connected", "Подключено")
      : `${tr("pairing_error", "Нет связи")}${aiw.error ? `: ${aiw.error}` : ""}`;
  $("options-aiw-disconnect").hidden = !aiw.paired;
  $("options-gloap-title").textContent = gloap.label ? tr("pairing_gloap_label", "Gloap — ИИ-инспектор $label$", [gloap.label]) : tr("pairing_gloap", "Gloap — ИИ-инспектор");
  $("options-gloap-status").textContent = !gloap.paired ? tr("pairing_disconnected", "Не подключено") : gloap.busy
    ? tr("gloap_busy", "Выполняется задание ИИ-инспектора") : gloap.last_error ? tr("pairing_error", "Нет связи") : tr("pairing_connected", "Подключено");
  const last = gloap.last_job;
  $("options-gloap-last-job").hidden = !last;
  $("options-gloap-last-job").textContent = last ? tr("gloap_last_job", "Последняя задача: $source$ · $kind$ · $status$ · $at$", [
    last.source || last.job_id || "—", last.kind || "—", last.status || "—", last.at ? new Date(last.at).toLocaleString() : "—",
  ]) : "";
  $("options-gloap-error").hidden = !gloap.last_error;
  $("options-gloap-error").textContent = gloap.last_error ? `${tr("gloap_error_label", "Ошибка Gloap")}: ${gloap.last_error}` : "";
  const origins = Array.isArray(gloap.permission_origins) ? gloap.permission_origins : [];
  gloapOrigins = [...origins];
  $("options-gloap-permission").hidden = !origins.length;
  $("options-gloap-permission").textContent = origins.length ? tr("gloap_permission_text", "Для задания Gloap нужен доступ к сайту: $hosts$", [origins.join(", ")]) : "";
  $("options-gloap-permission-btn").hidden = !origins.length;
  $("options-gloap-disconnect").hidden = !gloap.paired;
  $("options-gloap-form").hidden = !!gloap.paired || !!gloap.pair_review;
  $("options-gloap-actions").hidden = !gloap.paired && !origins.length;
  renderGloapPairReview(gloap.pair_review);
  renderGloapHostPolicy(gloap);
}
function renderGloapPairReview(review) {
  const box = $("options-gloap-review"), hosts = $("options-gloap-review-hosts");
  box.hidden = !review;
  hosts.replaceChildren();
  if (!review) return;
  const label = review.label || "";
  const listed = [...(review.allowed_hosts || []), ...(review.denied_hosts || [])];
  $("options-gloap-review-text").textContent = listed.length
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
  $("options-gloap-review-note").textContent = tr("gloap_pair_host_fallback", "Для сайтов вне списка расширение запросит разрешение при первом задании.");
}
function renderGloapHostPolicy(gloap) {
  const box = $("options-gloap-host-policy"), policy = gloap.host_policy || {};
  box.hidden = !gloap.paired;
  box.querySelector("h3").textContent = tr("gloap_host_policy_heading", "Доступ к сайтам для подключения $pairing$", [gloap.label || "Gloap"]);
  const pending = Array.isArray(policy.pending) ? policy.pending : [];
  const approved = Array.isArray(policy.approved) ? policy.approved : [];
  const denied = Array.isArray(policy.denied) ? policy.denied : [];
  const pendingList = $("options-gloap-host-pending"), approvedList = $("options-gloap-host-approved"), deniedList = $("options-gloap-host-denied");
  pendingList.replaceChildren(); approvedList.replaceChildren(); deniedList.replaceChildren();
  $("options-gloap-host-empty").hidden = pending.length > 0;
  $("options-gloap-host-approved-empty").hidden = approved.length > 0;
  $("options-gloap-host-denied-empty").hidden = denied.length > 0;
  const addRow = (list, host, detail, action, label, css = "secondary") => {
    const li = document.createElement("li"), text = document.createElement("span"), button = document.createElement("button");
    text.textContent = detail ? `${host} · ${detail}` : host;
    button.type = "button"; button.className = `button ${css}`; button.textContent = tr(label.key, label.fallback);
    button.addEventListener("click", async () => {
      button.disabled = true; $("pairings-error").hidden = true;
      const result = await send("gloap_host_decision", { host, action });
      if (!result?.ok) {
        $("pairings-error").textContent = result?.message || tr("gloap_host_action_error", "Не удалось сохранить решение."); $("pairings-error").hidden = false;
      }
      await refreshPairings();
    });
    li.append(text, button); list.append(li);
  };
  for (const request of pending) {
    const sources = Array.isArray(request.sources) ? request.sources.join(", ") : "";
    const li = document.createElement("li"), text = document.createElement("span"), actions = document.createElement("div");
    text.textContent = tr("gloap_host_request", "Gloap просит доступ к сайту $host$ — источник: $source$", [request.host, sources || "Gloap"]);
    actions.className = "row";
    for (const [action, key, fallback, css] of [["approve", "gloap_host_approve", "Разрешить", "primary"], ["deny", "gloap_host_deny", "Отклонить", "danger"]]) {
      const button = document.createElement("button"); button.type = "button"; button.className = `button ${css}`; button.textContent = tr(key, fallback);
      button.addEventListener("click", async () => {
        button.disabled = true; $("pairings-error").hidden = true;
        const result = await send("gloap_host_decision", { host: request.host, action });
        if (!result?.ok) { $("pairings-error").textContent = result?.message || tr("gloap_host_action_error", "Не удалось сохранить решение."); $("pairings-error").hidden = false; }
        await refreshPairings();
      });
      actions.append(button);
    }
    li.append(text, actions); pendingList.append(li);
  }
  for (const host of approved) addRow(approvedList, host, "", "remove", { key: "gloap_host_remove", fallback: "Убрать" }, "danger");
  for (const host of denied) addRow(deniedList, host, "", "approve", { key: "gloap_host_allow_denied", fallback: "Разрешить" }, "secondary");
}
async function refreshPairings() {
  const r = await send("pairings_status");
  if (r?.ok) renderPairings(r.ai_worker, r.gloap);
}
$("options-pair-form").addEventListener("submit", async (event) => {
  event.preventDefault(); showError("");
  const input = $("options-pair-code"), code = input.value.trim(), provider = detectPairingProvider(code);
  if (provider === "invalid") { $("pairings-error").textContent = tr("pair_code_invalid", "Неверный формат кода. Проверьте код подключения."); $("pairings-error").hidden = false; return; }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  const r = provider === "aiworker" ? await send("pair", { code, name: "" }) : await send("gloap_pair_connect", { code });
  button.disabled = false;
  if (!r?.ok) { $("pairings-error").textContent = r?.message || tr("pair_code_rejected", "Код не принят. Проверьте его и запросите новый."); $("pairings-error").hidden = false; return; }
  input.value = ""; await refreshPairings();
});
$("options-aiw-disconnect").addEventListener("click", async () => {
  $("pairings-error").hidden = true;
  const r = await send("forget");
  if (!r?.ok) { $("pairings-error").textContent = r?.message || tr("pair_forget_error", "Не удалось подтвердить отключение."); $("pairings-error").hidden = false; }
  await refreshPairings();
});
$("options-gloap-form").addEventListener("submit", async (event) => {
  event.preventDefault(); $("pairings-error").hidden = true;
  const code = $("options-gloap-code").value.trim();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true; button.textContent = tr("gloap_pair_confirming", "Подключение…");
  const r = await send("gloap_pair_connect", { code });
  button.disabled = false; button.textContent = tr("gloap_pair_button", "Подключить Gloap");
  if (!r?.ok) { $("pairings-error").textContent = r?.code === "pairing_code_expired" ? tr("gloap_code_expired", "Код истёк. Запросите новый код в кабинете Gloap.")
    : r?.message || tr("gloap_pair_error", "Не удалось подключить Gloap."); $("pairings-error").hidden = false; return; }
  $("options-gloap-code").value = ""; await refreshPairings();
});
$("options-gloap-confirm").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true; $("pairings-error").hidden = true;
  // owner 14.11.2026: one grant for all recruiting sites, like the AI Worker connection
  const origins = [...new Set([...(gloapPairReview?.allowed_hosts || []).map((host) => `https://${host}/*`), "https://*/*", "http://*/*"])];
  if (origins.length) {
    let granted = false;
    try { granted = await ext.permissions.request({ origins }); } catch { }
    if (!granted) {
      button.disabled = false;
      $("pairings-error").textContent = tr("gloap_pair_permissions_denied", "Разрешите доступ к перечисленным сайтам в диалоге браузера, чтобы подключить Gloap.");
      $("pairings-error").hidden = false;
      return;
    }
  }
  const result = await send("gloap_pair_confirm");
  button.disabled = false;
  if (!result?.ok) { $("pairings-error").textContent = result?.message || tr("gloap_pair_error", "Не удалось подключить Gloap."); $("pairings-error").hidden = false; }
  await refreshPairings();
});
$("options-gloap-cancel").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true; $("pairings-error").hidden = true;
  const result = await send("gloap_pair_cancel");
  button.disabled = false;
  if (!result?.ok) { $("pairings-error").textContent = result?.message || tr("gloap_pair_cancel_error", "Не удалось отменить подключение."); $("pairings-error").hidden = false; }
  await refreshPairings();
});
$("options-gloap-disconnect").addEventListener("click", async () => {
  $("pairings-error").hidden = true;
  const r = await send("gloap_unpair");
  if (!r?.ok) { $("pairings-error").textContent = r?.message || tr("gloap_unpair_error", "Не удалось отключить Gloap."); $("pairings-error").hidden = false; }
  await refreshPairings();
});
$("options-gloap-permission-btn").addEventListener("click", () => {
  const origins = [...new Set([...gloapOrigins, "https://*/*", "http://*/*"])];
  Promise.resolve(ext.permissions.request({ origins })).then(async (granted) => { if (granted) { await send("gloap_permissions"); await refreshPairings(); } }).catch(() => {});
});
function hideReveals() { clearTimeout(revealTimer); document.querySelectorAll(".revealed").forEach((x) => x.remove()); }
function profileOptions() {
  const select = $("active-profile"); select.replaceChildren();
  for (const p of profiles) select.append(Object.assign(document.createElement("option"), { value: p.id, textContent: `${p.name} · ${p.entries.length}` }));
  select.value = summary?.active_profile_id || profiles[0]?.id || "";
}
function renderEntries() {
  const list = $("entries"); list.replaceChildren(); let count = 0;
  for (const profile of profiles) for (const entry of profile.entries) {
    count++;
    const card = document.createElement("article"); card.className = "entry";
    const head = document.createElement("div"); head.className = "entry-head";
    const title = document.createElement("div"), label = document.createElement("strong"), account = document.createElement("span");
    label.textContent = entry.label; account.textContent = entry.account; title.append(label, account);
    const actions = document.createElement("div"), reveal = document.createElement("button"), remove = document.createElement("button");
    reveal.type = remove.type = "button"; reveal.className = "button secondary"; reveal.textContent = "Показать";
    remove.className = "button danger"; remove.textContent = "Удалить";
    reveal.addEventListener("click", async () => {
      showError(""); const passphrase = window.prompt("Повторно введите мастер-фразу, чтобы показать пароль:");
      if (passphrase === null) return;
      const r = await send("vault_reveal", { entry_id: entry.id, passphrase });
      if (!r?.ok) { showError(r?.message || "Не удалось открыть запись."); return; }
      hideReveals(); const out = document.createElement("code"); out.className = "revealed"; out.textContent = r.secret;
      card.append(out); revealTimer = setTimeout(hideReveals, 20000);
    });
    remove.addEventListener("click", async () => {
      if (!window.confirm(`Удалить запись «${entry.label}» для ${entry.origin}? Это нельзя отменить.`)) return;
      const r = await send("vault_entry_delete", { profile_id: profile.id, entry_id: entry.id });
      if (!r?.ok) showError(r?.message || "Не удалось удалить запись."); else await refresh();
    });
    actions.append(reveal, remove); head.append(title, actions);
    const origin = document.createElement("code"), dates = document.createElement("p"), profileName = document.createElement("p");
    origin.textContent = entry.origin; dates.className = profileName.className = "muted";
    dates.textContent = `Создано: ${date(entry.created_at)} · Обновлено: ${date(entry.updated_at)}`;
    profileName.textContent = `Профиль: ${profile.name}`;
    card.append(head, origin, dates);
    if (entry.duplicate) { const notice = document.createElement("p"); notice.className = "warning"; notice.textContent = tr("vault_duplicate_notice"); card.append(notice); }
    list.append(card);   // one vault: no profile line (owner, 23.10.2026)
  }
  $("empty-entries").hidden = count > 0;
}
function render() {
  const exists = !!summary?.exists, unlocked = !!summary?.unlocked;
  const noPhrase = summary?.protection === "none";
  $("status").textContent = !exists ? tr("vault_uninitialized_status") : unlocked ? tr(noPhrase ? "vault_unlocked_none_status" : "vault_unlocked_master_status") : tr("vault_locked_status");
  $("write-only-note").textContent = tr("vault_status_locked_write_only");
  $("write-only-note").hidden = !exists || unlocked || summary?.write_only_available !== true;
  $("auto-generate-copy").textContent = tr("vault_auto_generate");
  $("protection-title").textContent = tr("vault_protection_title");
  $("no-master-label").textContent = tr("vault_no_master_switch");
  $("no-master-warning").textContent = tr("vault_no_master_warning");
  $("protection-note").textContent = tr("vault_protection_note");
  $("master-phrase-note").textContent = tr("vault_master_phrase_note");
  $("master-phrase-label").textContent = tr("vault_master_phrase_label");
  $("master-phrase-confirm-label").textContent = tr("vault_master_phrase_confirm_label");
  $("protection-save").textContent = tr("vault_master_phrase_apply");
  $("protection-cancel").textContent = tr("vault_protection_cancel");
  $("create-box").hidden = exists; $("unlock-box").hidden = !exists || unlocked; $("vault-box").hidden = !unlocked; $("lock").hidden = !unlocked || noPhrase;
  $("no-master").checked = noPhrase;
  $("no-master").setAttribute("aria-checked", noPhrase ? "true" : "false");
  $("master-phrase-form").hidden = true;
  if (!unlocked) { profiles = []; hideReveals(); return; }
  $("policy-length").value = summary.password_policy?.length || 20;
  for (const k of ["lower", "upper", "digits", "symbols"]) $(`policy-${k}`).checked = summary.password_policy?.[k] !== false;
  $("auto-generate").checked = summary.auto_generate === true;
  $("password-mode").value = summary.password_mode === "preset" ? "preset" : "unique";
  $("shared-password-label").hidden = summary.password_mode !== "preset";
  $("shared-password-warning").hidden = summary.password_mode !== "preset";
}
async function refresh() {
  const r = await send("vault_status");
  if (!r?.ok) { showError(r?.message || "Не удалось прочитать состояние хранилища."); return; }
  summary = r.summary; render();
  if (summary?.unlocked) {
    const data = await send("vault_list");
    if (!data?.ok) { showError(data?.message || "Хранилище заблокировано."); return; }
    profiles = data.profiles || []; summary = data.summary; render(); profileOptions(); renderEntries();
  }
}
async function submit(cmd, extra, clearIds = []) {
  showError(""); const r = await send(cmd, extra); for (const id of clearIds) $(id).value = "";
  if (!r?.ok) { showError(r?.message || "Операция не выполнена."); return false; }
  if (r.summary) summary = r.summary; await refresh(); return true;
}

$("create-form").addEventListener("submit", async (e) => {
  e.preventDefault(); const passphrase = $("create-pass").value;
  if (passphrase !== $("create-pass-again").value) { showError("Мастер-фразы не совпадают."); return; }
  await submit("vault_create", { passphrase }, ["create-pass", "create-pass-again"]);
});
$("unlock-form").addEventListener("submit", async (e) => { e.preventDefault(); await submit("vault_unlock", { passphrase: $("unlock-pass").value }, ["unlock-pass"]); });
$("lock").addEventListener("click", async () => { hideReveals(); await submit("vault_lock", {}); });
$("no-master").addEventListener("change", async () => {
  showError("");
  if ($("no-master").checked) {
    const r = await send("vault_set_protection", { protection: "none" });
    if (!r?.ok) { showError(r?.message || "Operation failed."); await refresh(); return; }
    summary = r.summary; await refresh();
  } else {
    $("master-phrase-form").hidden = false; $("protection-pass").focus();
  }
});
$("master-phrase-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("protection-pass").value !== $("protection-pass-again").value) { showError(tr("vault_passphrase_mismatch")); return; }
  await submit("vault_set_protection", { protection: "master_phrase", passphrase: $("protection-pass").value, confirmation: $("protection-pass-again").value }, ["protection-pass", "protection-pass-again"]);
});
$("protection-cancel").addEventListener("click", async () => { $("master-phrase-form").hidden = true; await refresh(); });
$("active-profile").addEventListener("change", async () => { const r = await send("vault_save_settings", { settings: { active_profile_id: $("active-profile").value } }); if (!r?.ok) showError(r?.message); else await refresh(); });
$("profile-add").addEventListener("click", async () => { const name = window.prompt("Название нового профиля:"); if (name === null) return; await submit("vault_profile_create", { name }); });
$("profile-rename").addEventListener("click", async () => { const p = profiles.find((x) => x.id === $("active-profile").value); if (!p) return; const name = window.prompt("Новое название профиля:", p.name); if (name === null) return; await submit("vault_profile_rename", { id: p.id, name }); });
$("profile-delete").addEventListener("click", async () => {
  const p = profiles.find((x) => x.id === $("active-profile").value); if (!p) return;
  if (!window.confirm(`Удалить профиль «${p.name}» и все ${p.entries.length} записей в нём? Это нельзя отменить.`)) return;
  await submit("vault_profile_delete", { id: p.id });
});
$("policy-form").addEventListener("submit", async (e) => {
  e.preventDefault(); const password_policy = { length: Number($("policy-length").value), lower: $("policy-lower").checked, upper: $("policy-upper").checked, digits: $("policy-digits").checked, symbols: $("policy-symbols").checked };
  await submit("vault_save_settings", { settings: { password_policy, auto_generate: $("auto-generate").checked } });
});
$("password-mode").addEventListener("change", () => {
  const preset = $("password-mode").value === "preset";
  $("shared-password-label").hidden = !preset; $("shared-password-warning").hidden = !preset;
  if (preset) $("shared-password").focus();
});
$("password-mode-form").addEventListener("submit", async (e) => {
  e.preventDefault(); const password_mode = $("password-mode").value, shared_password = $("shared-password").value;
  if (password_mode === "preset" && !shared_password && summary?.password_mode !== "preset") { showError("Введите пароль, который будет храниться в зашифрованном хранилище."); return; }
  await submit("vault_save_settings", { settings: { password_mode, ...(shared_password ? { shared_password } : {}) } }, ["shared-password"]);
});
$("change-pass-form").addEventListener("submit", async (e) => {
  e.preventDefault(); const old_passphrase = $("old-pass").value, new_passphrase = $("new-pass").value;
  await submit("vault_change_passphrase", { old_passphrase, new_passphrase }, ["old-pass", "new-pass"]);
});
$("export").addEventListener("click", async () => {
  showError(""); const r = await send("vault_export"); if (!r?.ok) { showError(r?.message || "Не удалось создать копию."); return; }
  const blob = new Blob([`${JSON.stringify(r.envelope, null, 2)}\n`], { type: "application/json" }), url = URL.createObjectURL(blob), a = document.createElement("a");
  a.href = url; a.download = "aiworker-password-vault.encrypted.json"; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$("pick-import").addEventListener("click", () => $("import-file").click());
$("import-file").addEventListener("change", () => {
  importedFile = $("import-file").files?.[0] || null; $("import-pass-label").hidden = !importedFile; $("import").hidden = !importedFile;
  if (importedFile && importedFile.size > 2_000_000) { importedFile = null; $("import-pass-label").hidden = true; $("import").hidden = true; showError("Файл копии слишком большой."); }
});
$("import").addEventListener("click", async () => {
  if (!importedFile || !window.confirm("Импорт заменит текущее хранилище этой зашифрованной копией. Продолжить?")) return;
  showError(""); let envelope;
  try { envelope = JSON.parse(await importedFile.text()); } catch { showError("Файл не является корректной зашифрованной копией JSON."); return; }
  const passphrase = $("import-pass").value;
  const ok = await submit("vault_import", { envelope, passphrase }, ["import-pass"]);
  if (ok) { importedFile = null; $("import-file").value = ""; $("import-pass-label").hidden = true; $("import").hidden = true; }
});

// Activity keeps the worker's session key alive only while the owner is using this extension page.
document.addEventListener("pointerdown", () => { clearTimeout(activityTimer); activityTimer = setTimeout(() => send("vault_activity"), 800); }, { passive: true });
document.addEventListener("keydown", () => { clearTimeout(activityTimer); activityTimer = setTimeout(() => send("vault_activity"), 800); }, { passive: true });
document.addEventListener("visibilitychange", () => { if (document.hidden) hideReveals(); });
setInterval(() => refresh(), 30000);
setInterval(() => refreshPairings(), 30000);
ext.runtime.onMessage.addListener((message) => {
  if (message?.event === "state" && message.state) renderPairings(message.state, message.state.gloap || {});
});
const capSelect = $("mcp-session-cap"), capStatus = $("mcp-session-cap-status");
send("status").then((r) => { if (r?.state?.mcp_session_cap) capSelect.value = `${r.state.mcp_session_cap}`; });
capSelect.addEventListener("change", async () => {
  capStatus.textContent = "Сохраняю…";
  const r = await send("mcp_session_cap", { cap: Number(capSelect.value) });
  capStatus.textContent = r?.ok ? (r.server_updated ? `Лимит сохранён и передан серверу: ${r.cap}.` : `Лимит сохранён: ${r.cap}. Сервер обновит его при следующем подключении.`) : r?.message || "Не удалось сохранить лимит.";
  if (!r?.ok && r?.state?.mcp_session_cap) capSelect.value = `${r.state.mcp_session_cap}`;
});
refresh();
refreshPairings();
ext.runtime.onMessage.addListener((message) => {
  if (message?.event === "state" && message.state) renderPairings(message.state, message.state.gloap || {});
});

// owner, 24.10.2026: no confirmation window by default — handing the tab over is the consent; this box turns the window back on
const extApi = globalThis.browser ?? globalThis.chrome;
Promise.resolve(extApi?.storage?.local?.get?.("password_confirm")).then((o) => { $("password-confirm").checked = o?.password_confirm === true; }).catch(() => {});
$("password-confirm").addEventListener("change", () => { Promise.resolve(extApi?.storage?.local?.set?.({ password_confirm: $("password-confirm").checked })).catch(() => {}); });
