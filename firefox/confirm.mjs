import { sendConfirmationFromTrustedClick } from "./password-vault.mjs";
import { visibleFrameOrigin } from "./confirmation-origin.mjs";
import { initLocale, tr, uiLanguage } from "./i18n.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
const nonce = location.hash.slice(1);
let action = "", request = null, ended = false, deadline = 0, timerId = null;
const show = (message) => { $("status").textContent = message; $("status").hidden = !message; };
const close = () => { ended = true; if (timerId !== null) clearInterval(timerId); window.close(); };
const safeSend = (message) => Promise.resolve(ext.runtime.sendMessage(message)).catch(() => ({ ok: false }));
const text = (value, max = 300) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

await initLocale();
const language = `${uiLanguage() || "ru"}`.toLowerCase().split(/[-_]/)[0];
document.documentElement.lang = ["ru", "uk", "en"].includes(language) ? language : "en";
document.querySelectorAll("[data-i18n]").forEach((element) => {
  element.textContent = tr(element.dataset.i18n, element.textContent || "");
});
document.title = tr("confirm_page_title", "AI Worker confirmation");

function detail(id, value) {
  const element = $(id), content = text(value);
  element.textContent = content;
  element.closest(".detail").hidden = !content;
}

function operationText(item) {
  const target = text(item.target, 200) || text(item.label, 240);
  const value = text(item.value, 240);
  const key = text(item.key, 40);
  const file = text(item.file_name, 160);
  const fallbackTarget = target || tr("confirm_control", "selected control");
  if (item.operation === "click") return tr("confirm_do_click", `Click “${fallbackTarget}”`, [fallbackTarget]);
  if (item.operation === "fill") return value
    ? tr("confirm_do_fill_value", `Change “${fallbackTarget}” to “${value}”`, [fallbackTarget, value])
    : tr("confirm_do_fill", `Fill “${fallbackTarget}”`, [fallbackTarget]);
  if (item.operation === "select") return value
    ? tr("confirm_do_select_value", `Select “${value}” in “${fallbackTarget}”`, [value, fallbackTarget])
    : tr("confirm_do_select", `Choose a value in “${fallbackTarget}”`, [fallbackTarget]);
  if (item.operation === "keypress") return tr("confirm_do_keypress", `Press “${key || "Enter"}” on “${fallbackTarget}”`, [key || "Enter", fallbackTarget]);
  if (item.operation === "upload") return tr("confirm_do_upload", `Add “${file || tr("confirm_file", "selected file")}" to “${fallbackTarget}”`, [file || tr("confirm_file", "selected file"), fallbackTarget]);
  return text(item.label, 300) || tr("confirm_action_aiworker", "AI Worker action");
}

function changeText(item, flags) {
  if (flags.isClose) return tr("confirm_change_close", "Only the listed tabs opened by AI Worker will close.");
  if (flags.isTransfer) return tr("confirm_change_secret_transfer", "The secret will be stored encrypted in AI Worker.");
  if (flags.isGenerate) return tr("confirm_change_password_generate", "The password field will be filled and the new entry saved in the local vault.");
  if (flags.isPassword) return tr("confirm_change_password_fill", "The selected password will be sent to this site's password field.");
  if (item.submits_post) return tr("confirm_change_post", "The page will send this form to the site.");
  if (item.operation === "click") return tr("confirm_change_click", "The site will carry out the selected control's action.");
  if (item.operation === "fill" || item.operation === "select") return tr("confirm_change_field", "The selected field will change.");
  if (item.operation === "upload") return tr("confirm_change_upload", "The selected file will be added to the page form.");
  if (item.operation === "keypress") return tr("confirm_change_keypress", "The selected key will be sent to the page.");
  return tr("confirm_change_default", "AI Worker will perform the action shown above on this site.");
}

function requesterText(item, isSupport) {
  if (isSupport || item.requester === "support_admin") return tr("confirm_requester_support", "AI Worker support administrator");
  return tr("confirm_requester_aiworker", "AI Worker assistant in the current session");
}

function expiryText(left) {
  if (left < 60000) return tr("confirm_expiry_under_minute", "Less than a minute to decide.");
  const minutes = Math.round(left / 60000);
  let plural = "other";
  try { plural = new Intl.PluralRules(document.documentElement.lang).select(minutes); } catch { }
  const key = plural === "one" ? "confirm_expiry_minute" : plural === "few" ? "confirm_expiry_minutes_few" : "confirm_expiry_minutes_many";
  const fallback = plural === "one" ? "About one minute remains." : `${minutes} minutes remain.`;
  return tr(key, fallback, [String(minutes)]);
}

const loaded = await safeSend({ cmd: "password_confirm_get", nonce });
if (loaded?.ok && loaded.request) {
  request = loaded.request; action = request.action;
  const isGenerate = action === "password_generate_fill", isAuto = action === "password_fill_auto", isFill = action === "password_fill";
  const isPassword = isGenerate || isAuto || isFill;
  const isClose = action === "close_own_window", isTransfer = action === "secret_transfer";
  const isSupport = action === "platform_support_action", isKraName = action === "kra_name_action";
  const flags = { isGenerate, isAuto, isClose, isTransfer, isPassword };

  $("title").textContent = tr("confirm_review_title", "Review this request");
  if (isPassword) {
    $("warning").textContent = tr("confirm_password_warning", "The password will be sent only after you confirm. AI Worker will not submit the form.");
    $("warning").hidden = false;
  } else if (isTransfer) {
    $("warning").textContent = tr("confirm_secret_transfer_warning");
    $("warning").hidden = false;
  } else if (isClose) {
    $("warning").textContent = tr("confirm_close_warning");
    $("warning").hidden = false;
  } else if (isKraName || isSupport) {
    $("warning").textContent = tr("confirm_owner_gate_warning", "Only your trusted choice can approve this action. This approval applies once.");
    $("warning").hidden = false;
  }

  detail("requester", requesterText(request, isSupport));
  detail("site", isClose ? "" : request.top_origin);
  detail("frame-origin", visibleFrameOrigin(request.frame_origin, request.top_origin));
  let actionText = "";
  if (isGenerate) actionText = tr("confirm_generate_action");
  else if (isAuto) actionText = tr("confirm_fill_action");
  else if (isFill) actionText = tr("confirm_fill_action");
  else if (isTransfer) actionText = text(request.label) || tr("confirm_secret_transfer_action");
  else if (isClose) actionText = tr("confirm_close_action");
  else actionText = operationText(request);
  detail("action", actionText);
  detail("change", changeText(request, flags));

  $("password-mode-row").hidden = !isAuto;
  $("password-mode").textContent = request.password_mode === "preset" ? tr("confirm_mode_preset") : tr("confirm_mode_unique");
  const showCredential = isFill;
  detail("account", showCredential ? request.account : "");
  detail("entry", showCredential ? request.label : "");
  $("owner-fields").hidden = !isGenerate;
  $("account-input").value = isGenerate ? text(request.account, 254) : "";
  if (isGenerate) $("account-input").focus();

  const tabs = Array.isArray(request.tabs) ? request.tabs : [];
  const origins = [...new Set(tabs.map((tab) => text(tab.origin, 300)).filter(Boolean))];
  $("close-tabs-row").hidden = !isClose || !origins.length;
  $("close-tabs").textContent = origins.join(", ");
  const reasons = [];
  if (tabs.some((tab) => tab.human_modified)) reasons.push(tr("confirm_close_human"));
  if (tabs.some((tab) => tab.unsaved_form_data)) reasons.push(tr("confirm_close_unsaved"));
  $("close-reasons").textContent = reasons.join(" ");
  $("close-reasons").hidden = !reasons.length;

  $("cancel").textContent = tr("confirm_cancel");
  $("confirm").textContent = isSupport || isKraName ? tr("confirm_allow_action", "Allow this action")
    : tr(isTransfer ? "confirm_secret_transfer_submit" : isClose ? "confirm_close_submit" : "confirm_password_submit");
  $("confirm").disabled = false;
  deadline = Date.now() + Math.max(0, Number(request.expires_in_ms) || 0);
  const tick = () => {
    const left = Math.max(0, deadline - Date.now());
    $("expires").textContent = left ? expiryText(left) : tr("confirm_expired");
    if (!left && !ended) { show(tr("confirm_expired")); $("confirm").disabled = true; }
  };
  tick(); timerId = setInterval(tick, 1000);
} else {
  $("title").textContent = tr("confirm_cancelled_title");
  show(tr("confirm_timeout"));
}

$("cancel").addEventListener("click", async (event) => {
  const response = await sendConfirmationFromTrustedClick(event, safeSend, { cmd: "password_confirm_response", nonce, decision: "cancel", trusted: true });
  if (response?.ok) close();
});
$("confirm").addEventListener("click", async (event) => {
  if (Date.now() >= deadline) { show(tr("confirm_expired")); $("confirm").disabled = true; return; }
  if (action === "password_generate_fill" && (!$("account-input").value.trim() || !$("label-input").value.trim())) { show(tr("confirm_form_required")); return; }
  const message = { cmd: "password_confirm_response", nonce, decision: "confirm", trusted: true,
    ...(action === "password_generate_fill" ? { account: $("account-input").value, label: $("label-input").value } : {}) };
  if (!event.isTrusted) return;
  $("confirm").disabled = true; $("cancel").disabled = true;
  const response = await sendConfirmationFromTrustedClick(event, safeSend, message);
  if (response?.ok) close(); else show(tr("confirm_failed"));
});
// The visible extension-owned confirmation window is separate from page DOM and MCP arguments.
