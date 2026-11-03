import { sendConfirmationFromTrustedClick } from "./password-vault.mjs";
import { tr } from "./i18n.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const nonce = location.hash.slice(1);
let action = "", request = null, ended = false;
const show = (message) => { $("status").textContent = message; $("status").hidden = !message; };
const close = () => { ended = true; window.close(); };
const safeSend = (message) => Promise.resolve(ext.runtime.sendMessage(message)).catch(() => ({ ok: false }));
const loaded = await safeSend({ cmd: "password_confirm_get", nonce });
if (loaded?.ok && loaded.request) {
  request = loaded.request; action = request.action;
  const isGenerate = action === "password_generate_fill", isAuto = action === "password_fill_auto", isClose = action === "close_own_window";
  const mode = request.password_mode === "preset" ? "мой заранее заданный пароль" : "уникальный случайный пароль для этого сайта";
  $("title").textContent = tr(isClose ? "confirm_close_title" : isGenerate ? "confirm_generate_title" : isAuto ? "confirm_auto_title" : "confirm_fill_title", isAuto ? "Подтвердите заполнение пароля" : "");
  $("warning").textContent = tr(isClose ? "confirm_close_warning" : isAuto && request.password_mode === "preset" ? "confirm_auto_preset_warning" : "confirm_password_warning",
    isAuto && request.password_mode === "preset" ? "Будет использован один заранее заданный пароль. Повторное использование одного пароля на разных сайтах рискованно." : "Пароль будет отправлен только на указанный сайт после вашего подтверждения.");
  $("warning").hidden = false;
  $("top-origin").textContent = request.top_origin || tr("confirm_not_available", "—");
  $("frame-origin").textContent = request.frame_origin || tr("confirm_not_available", "—");
  $("action").textContent = tr(isClose ? "confirm_close_action" : isGenerate ? "confirm_generate_action" : isAuto ? "confirm_auto_action" : "confirm_fill_action",
    isAuto ? "Заполнить пароль, выбранный в настройках расширения" : "");
  $("password-mode-label").hidden = !isAuto; $("password-mode").hidden = !isAuto;
  $("password-mode").textContent = mode;
  $("account").textContent = isGenerate ? tr("confirm_generate_account") : request.account || "";
  $("label-view").textContent = isGenerate ? tr("confirm_generate_label") : request.label || "";
  $("owner-fields").hidden = !isGenerate;
  $("account-view-label").hidden = isClose; $("account").hidden = isClose;
  $("entry-view-label").hidden = isClose; $("label-view").hidden = isClose;
  $("top-label").hidden = isClose; $("top-origin").hidden = isClose;
  $("frame-label").hidden = isClose; $("frame-origin").hidden = isClose;
  $("close-tabs-label").hidden = !isClose; $("close-tabs").hidden = !isClose;
  $("close-reasons").hidden = !isClose;
  if (isClose) {
    const tabs = Array.isArray(request.tabs) ? request.tabs : [];
    const origins = [...new Set(tabs.map((t) => t.origin || tr("confirm_not_available", "unknown")))];
    $("close-tabs").textContent = tr("confirm_close_origin_list", `Tabs: ${origins.join(", ")}`, origins.join(", "));
    const reasons = [];
    if (tabs.some((t) => t.human_modified)) reasons.push(tr("confirm_close_human"));
    if (tabs.some((t) => t.unsaved_form_data)) reasons.push(tr("confirm_close_unsaved"));
    $("close-reasons").textContent = reasons.join(" "); $("close-reasons").hidden = !reasons.length;
  }
  $("account-input-label").textContent = tr("confirm_account_input");
  $("entry-input-label").textContent = tr("confirm_label_input");
  $("cancel").textContent = tr("confirm_cancel");
  $("confirm").textContent = tr(isClose ? "confirm_close_submit" : "confirm_password_submit");
  $("confirm").disabled = false;
  if (isGenerate) { $("account-input").value = request.account || ""; $("account-input").focus(); }
  const deadline = Date.now() + Math.max(0, request.expires_in_ms || 0);
  const tick = () => {
    const left = Math.max(0, deadline - Date.now()), seconds = Math.ceil(left / 1000);
    $("expires").textContent = tr("confirm_expiry", `Request expires in ${seconds} sec.`, `${seconds}`);
    if (!left && !ended) { show(tr("confirm_expired")); $("confirm").disabled = true; }
  };
  tick(); setInterval(tick, 500);
} else {
  $("title").textContent = tr("confirm_cancelled_title"); show(tr("confirm_timeout"));
}

$("cancel").textContent = tr("confirm_cancel");
$("cancel").addEventListener("click", async (event) => {
  const response = await sendConfirmationFromTrustedClick(event, safeSend, { cmd: "password_confirm_response", nonce, decision: "cancel", trusted: true });
  if (response?.ok) close();
});
$("confirm").addEventListener("click", async (event) => {
  if (action === "password_generate_fill" && (!$("account-input").value.trim() || !$("label-input").value.trim())) { show(tr("confirm_form_required")); return; }
  const message = { cmd: "password_confirm_response", nonce, decision: "confirm", trusted: true,
    ...(action === "password_generate_fill" ? { account: $("account-input").value, label: $("label-input").value } : {}) };
  if (!event.isTrusted) return;
  $("confirm").disabled = true; $("cancel").disabled = true;
  const response = await sendConfirmationFromTrustedClick(event, safeSend, message);
  if (response?.ok) close(); else show(tr("confirm_failed"));
});
// The visible extension-owned confirmation window is separate from page DOM and MCP arguments.
