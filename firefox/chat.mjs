import { agentConnectionState, chatActionsForState, extensionChatState, loadInitialChatState, personaPickerState, retryChatTurn, safeChatMessages } from "./chat-state.mjs";
import { VoiceRecorder } from "./voice-recorder.mjs";
import { audioBlobBase64, endTabControl, extensionChatRequest, handoverChatRequest, offerCurrentTab, sendRuntimeMessage } from "./chat-client.mjs";
import { initLocale, tr, uiLanguage } from "./i18n.mjs";
import { renderPanelGuidance } from "./panel-links.mjs";
import { openPanelForTab } from "./panel.mjs";
import { captureElementInspector } from "./program/element-inspector.mjs";
import { CORE_URL } from "./config.mjs";
import { showHandoverFieldInPage } from "./handover-locators.mjs";
import { containsSensitiveHandoverText, handoverIdForTab, handoverUrlAllowed } from "./handover-target.mjs";
import { createHandoverDraftStore } from "./handover-drafts.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
const sendMessage = (message) => sendRuntimeMessage(ext.runtime, message, !!globalThis.browser);
await initLocale();
document.documentElement.lang = String(uiLanguage()).slice(0, 2).toLowerCase();
document.querySelectorAll("[data-i18n]").forEach((element) => { element.textContent = tr(element.dataset.i18n, element.textContent); });
document.querySelectorAll("[data-i18n-placeholder]").forEach((element) => { element.placeholder = tr(element.dataset.i18nPlaceholder, element.placeholder); });
document.querySelectorAll("[data-i18n-aria]").forEach((element) => { element.setAttribute("aria-label", tr(element.dataset.i18nAria, element.getAttribute("aria-label") || "")); });
document.title = tr("chat_panel_title", document.title);
const $ = (id) => document.getElementById(id);
const recorder = new VoiceRecorder();
const handoverDraftStore = createHandoverDraftStore();
let apiState = null, extensionState = null, recording = false, currentTabId = null, taskPrompt = null, retryOperation = null;
let handoverId = "", handoverTabId = null, handoverData = null, handoverMessages = [], messageFiles = [], selectedElements = [], mcpOwnerTurn = null, pickerRequest = "", pickerTabId = null, picking = false, lastNotifiedMessage = 0, handoverDraftId = "", handoverDraftFingerprint = "", handoverDraftLoadedFor = "";
const showConnectionError = (message, retry = refresh) => {
  renderPanelGuidance($("connection-error-text"), String(message || tr("chat_state_load_error", "Не удалось загрузить состояние чата.")), extensionState?.device?.id, tr("pair_panel_link", "Открыть браузеры в панели AI Worker"));
  $("connection-error").hidden = false; retryOperation = typeof retry === "function" ? retry : refresh;
};
const status = (message, error = false, retry = refresh) => {
  $("status").textContent = error ? "" : message;
  if (error) showConnectionError(errorText({ message }), retry);
  else { $("connection-error").hidden = true; retryOperation = null; }
};
const errorText = (error) => error?.message === "audio_too_large" ? tr("chat_audio_too_large", "Запись слишком большая. Запишите короткое сообщение.")
  : error?.message === "voice_unavailable" ? tr("chat_voice_unavailable", "Для голосового ввода разрешите доступ к микрофону.")
    : error?.message === "not_paired" ? tr("chat_reconnect_extension", "Расширение не подключено к аккаунту. Подключите его в настройках AI Worker и повторите запрос.")
      : (error?.message || tr("chat_state_load_error", "Не удалось связаться с AI Worker. Проверьте подключение и повторите запрос."));
const call = (path, data = {}, audio = null, mime = "audio/webm") => extensionChatRequest(sendMessage, path, data, audio, mime);
const chatCall = (method, data = {}) => handoverChatRequest(sendMessage, method, data);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const makeId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const screenshotMaskKey = `data-aiw-redacted-${makeId().replace(/[^a-z0-9-]/gi, "")}`;
function setTabBadge(count) {
  const action = ext.action || ext.browserAction, text = Number(count) > 0 ? `${Math.min(99, Number(count))}` : "";
  Promise.resolve(action?.setBadgeText?.({ text, tabId: currentTabId })).catch(() => {});
  if (text) Promise.resolve(action?.setBadgeBackgroundColor?.({ color: "#315bd6", tabId: currentTabId })).catch(() => {});
}
function renderMessageFiles() {
  const box = $("attachment-previews"); box.replaceChildren(); box.hidden = !messageFiles.length;
  for (const [index, file] of messageFiles.entries()) {
    const item = document.createElement("span"); item.className = "attachment-chip";
    if (file.previewUrl) { const preview = document.createElement("img"); preview.src = file.previewUrl; preview.alt = file.name; preview.className = "attachment-thumbnail"; item.append(preview); }
    const label = document.createElement("span"); label.textContent = `${file.name} · ${Math.ceil(file.size / 1024)} КБ`; item.append(label);
    const remove = document.createElement("button"); remove.type = "button"; remove.textContent = tr("handover_remove", "Убрать"); remove.addEventListener("click", () => { if (file.previewUrl) URL.revokeObjectURL(file.previewUrl); messageFiles.splice(index, 1); renderMessageFiles(); });
    item.append(remove); box.append(item);
  }
}
function renderSelectedElements() {
  const box = $("selected-elements"); box.replaceChildren(); box.hidden = !selectedElements.length;
  for (const [index, element] of selectedElements.entries()) {
    const item = document.createElement("div"); item.className = "selected-element";
    const label = document.createElement("strong"); label.textContent = `${element.role || tr("handover_element_label", "Элемент")}: ${element.label || ""}`; item.append(label);
    const note = document.createElement("input"); note.type = "text"; note.maxLength = 500; note.placeholder = tr("handover_comment_placeholder", "Комментарий к полю"); note.value = element.comment || "";
    note.addEventListener("input", () => { element.comment = note.value; }); item.append(note);
    const snap = document.createElement("button"); snap.type = "button"; snap.textContent = tr("handover_screenshot_area", "Снимок области"); snap.addEventListener("click", () => captureScreenshot(element)); item.append(snap);
    const remove = document.createElement("button"); remove.type = "button"; remove.textContent = tr("handover_remove", "Убрать"); remove.addEventListener("click", () => { selectedElements.splice(index, 1); renderSelectedElements(); }); item.append(remove);
    box.append(item);
  }
}
function renderHandoverMessages() {
  const pane = $("handover-chat"); pane.replaceChildren();
  for (const message of handoverMessages.slice(-200)) {
    const item = document.createElement("article"); item.className = `message ${message.sender === "owner" ? "user" : "assistant"}`;
    if (message.text) { const text = document.createElement("p"); text.className = "message-text"; text.textContent = message.text; item.append(text); }
    const progress = message.metadata?.progress;
    if (progress) { const badge = document.createElement("span"); badge.className = `progress ${progress}`; badge.textContent = tr(`handover_progress_${progress}`, progress); item.append(badge); }
    if (Array.isArray(message.metadata?.steps) && message.metadata.steps.length) { const list = document.createElement("ol"); for (const step of message.metadata.steps) { const li = document.createElement("li"); li.textContent = String(step); list.append(li); } item.append(list); }
    if (Array.isArray(message.metadata?.elements)) for (const element of message.metadata.elements) {
      const picked = document.createElement("div"); picked.className = "picked-element-message";
      const label = document.createElement("strong"); label.textContent = `${element.role || tr("handover_element_label", "Элемент")}: ${element.label || ""}`; picked.append(label);
      if (element.comment) { const comment = document.createElement("p"); comment.textContent = String(element.comment); picked.append(comment); }
      const ref = element.ref?.selector || element.ref; if (ref) { const code = document.createElement("code"); code.textContent = String(ref); picked.append(code); }
      const show = document.createElement("button"); show.type = "button"; show.textContent = tr("handover_show_field", "Показать поле"); show.addEventListener("click", () => highlightField(element.ref)); picked.append(show);
      item.append(picked);
    }
    if (Array.isArray(message.metadata?.values)) for (const value of message.metadata.values) {
      if (!value || value.sensitive || typeof value.value !== "string") continue;
      const row = document.createElement("div"); row.className = "copy-value";
      const label = document.createElement("span"); label.textContent = String(value.label || tr("handover_value", "Значение")); const content = document.createElement("code"); content.textContent = value.value;
      const copy = document.createElement("button"); copy.type = "button"; copy.textContent = tr("handover_copy", "Скопировать");
      copy.addEventListener("click", async () => { try { await navigator.clipboard.writeText(value.value); copy.textContent = tr("handover_copied", "Скопировано"); } catch { status(tr("handover_copy_failed", "Не удалось скопировать значение."), true); } });
      row.append(label, content, copy); item.append(row);
    }
    if (message.metadata?.ref) { const show = document.createElement("button"); show.type = "button"; show.textContent = tr("handover_show_field", "Показать поле"); show.addEventListener("click", () => highlightField(message.metadata.ref)); item.append(show); }
    for (const attachment of message.attachments || []) {
      const link = document.createElement("a"); link.href = attachment.url; link.target = "_blank"; link.rel = "noreferrer"; link.textContent = `${attachment.name} · ${Math.ceil((attachment.size || 0) / 1024)} КБ`;
      if (/^image\/(jpeg|png|gif|webp)$/i.test(attachment.mime || "")) {
        if (attachment.previewData) { const preview = document.createElement("img"); preview.src = attachment.previewData; preview.alt = attachment.name || ""; preview.className = "message-thumbnail"; link.replaceChildren(preview); }
        else if (!attachment.previewLoading && !attachment.previewFailed) {
          attachment.previewLoading = true;
          loadAttachmentPreview(attachment.url).then((data) => { attachment.previewData = data; }).catch(() => { attachment.previewFailed = true; }).finally(() => { attachment.previewLoading = false; renderHandoverMessages(); });
        }
      }
      item.append(link);
    }
    pane.append(item);
  }
  pane.scrollTop = pane.scrollHeight;
}
function renderMcpOwnerTurn() {
  $("mcp-owner-turn").hidden = !mcpOwnerTurn;
  $("mcp-owner-turn-text").textContent = mcpOwnerTurn ? `${mcpOwnerTurn.text || ""}${mcpOwnerTurn.page_only_secret ? `\n${tr("handover_page_only_secret", "Введите код в поле на странице. Не отправляйте его в чат.")}` : ""}` : "";
  $("mcp-owner-turn-show").hidden = !mcpOwnerTurn?.ref;
}
async function activeBrowserTab() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  if (!Number.isInteger(tab?.id) || !/^https?:\/\//i.test(tab.url || "")) throw new Error("unsupported_page");
  return tab;
}
async function handedOverBrowserTab() {
  if (!handoverId || !Number.isInteger(handoverTabId) || handoverIdForTab(extensionState, handoverTabId) !== handoverId)
    throw new Error("handover_tab_unavailable");
  const [active] = await ext.tabs.query({ active: true, currentWindow: true });
  if (Number(active?.id) !== handoverTabId) throw new Error("handover_tab_not_active");
  const tabs = await ext.tabs.query({});
  const tab = tabs.find((item) => Number(item?.id) === handoverTabId);
  const allowedHosts = Array.isArray(handoverData?.allowed_hosts) && handoverData.allowed_hosts.length
    ? handoverData.allowed_hosts : (handoverData?.host ? [handoverData.host] : []);
  if (!tab || !handoverUrlAllowed(tab.url, allowedHosts)) throw new Error("handover_host_out_of_scope");
  return tab;
}
async function cancelHandoverPicker(tabId, requestId) {
  if (Number(tabId) !== handoverTabId || !requestId || handoverIdForTab(extensionState, handoverTabId) !== handoverId) return;
  const tabs = await ext.tabs.query({}), tab = tabs.find((item) => Number(item?.id) === handoverTabId);
  const allowedHosts = Array.isArray(handoverData?.allowed_hosts) && handoverData.allowed_hosts.length
    ? handoverData.allowed_hosts : (handoverData?.host ? [handoverData.host] : []);
  if (tab && handoverUrlAllowed(tab.url, allowedHosts))
    await ext.scripting.executeScript({ target: { tabId: handoverTabId }, func: captureElementInspector, args: [{ mode: "cancel", requestId }] }).catch(() => {});
}
async function maskFormFields(tabId, hide) {
  await ext.scripting.executeScript({ target: { tabId }, func: (on, key) => {
    for (const el of document.querySelectorAll("input,textarea,select,[contenteditable=true],[role=textbox]")) {
      if (on) {
        if (el.hasAttribute(key)) continue;
        el.setAttribute(key, JSON.stringify({ value: el.style.getPropertyValue("visibility"), priority: el.style.getPropertyPriority("visibility") }));
        el.style.setProperty("visibility", "hidden", "important");
      } else if (el.hasAttribute(key)) {
        const saved = JSON.parse(el.getAttribute(key) || "{}"); el.removeAttribute(key);
        if (saved.value) el.style.setProperty("visibility", saved.value, saved.priority || ""); else el.style.removeProperty("visibility");
      }
    }
  }, args: [!!hide, screenshotMaskKey] });
}
async function visibleScreenshot(tab) {
  try {
    await maskFormFields(tab.id, true); await sleep(80);
    if (globalThis.browser) return await ext.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 82 });
    return await new Promise((resolve, reject) => ext.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 82 }, (data) => ext.runtime.lastError ? reject(new Error(ext.runtime.lastError.message)) : resolve(data)));
  } finally { await maskFormFields(tab.id, false).catch(() => {}); }
}
async function loadAttachmentPreview(url) {
  const target = new URL(String(url)), core = new URL(CORE_URL);
  if (target.origin !== core.origin || !/^\/api\/ext\/handover-chat\/attachments\/\d+\/\d+$/.test(target.pathname)) throw new Error("invalid_attachment_url");
  const response = await fetch(target.href, { credentials: "omit", redirect: "error", cache: "no-store" });
  if (!response.ok || new URL(response.url).origin !== core.origin) throw new Error("attachment_unavailable");
  const mime = String(response.headers.get("content-type") || "").split(";")[0].toLowerCase();
  if (!/^image\/(jpeg|png|gif|webp)$/.test(mime)) throw new Error("unsupported_attachment");
  const blob = await response.blob(); if (blob.size > 4 * 1024 * 1024) throw new Error("attachment_too_large");
  return `data:${mime};base64,${await audioBlobBase64(blob)}`;
}
function dataUrlBlob(url) { const [head, encoded] = String(url).split(",", 2), mime = /data:([^;]+)/.exec(head)?.[1] || "image/jpeg", binary = atob(encoded || ""), bytes = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i); return new Blob([bytes], { type: mime }); }
async function captureScreenshot(element = null) {
  try {
    const tab = await handedOverBrowserTab(), dataUrl = await visibleScreenshot(tab);
    if ((await handedOverBrowserTab()).id !== tab.id) throw new Error("handover_tab_changed");
    let blob = dataUrlBlob(dataUrl);
    if (element?.bounds) {
      const bitmap = await createImageBitmap(blob), viewport = await ext.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ width: innerWidth }) });
      const width = Number(viewport?.[0]?.result?.width || bitmap.width), ratio = bitmap.width / Math.max(1, width), bounds = element.bounds, pad = 32;
      const sx = Math.max(0, Math.floor(bounds.x * ratio) - pad), sy = Math.max(0, Math.floor(bounds.y * ratio) - pad);
      const sw = Math.min(bitmap.width - sx, Math.max(1, Math.ceil(bounds.width * ratio) + pad * 2)), sh = Math.min(bitmap.height - sy, Math.max(1, Math.ceil(bounds.height * ratio) + pad * 2));
      const canvas = document.createElement("canvas"); canvas.width = sw; canvas.height = sh; const context = canvas.getContext("2d"); context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      context.strokeStyle = "#e11d48"; context.lineWidth = 4; context.strokeRect(Math.max(2, bounds.x * ratio - sx), Math.max(2, bounds.y * ratio - sy), Math.max(2, bounds.width * ratio), Math.max(2, bounds.height * ratio));
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82)); bitmap.close?.();
    }
    if (!blob) throw new Error("screenshot_failed");
    await addMessageFile({ name: element ? "field-area.jpg" : "tab-screenshot.jpg", mime: "image/jpeg", size: blob.size, data: await audioBlobBase64(blob), preview: blob });
    if (element) element.attachment_index = messageFiles.length - 1;
    status(tr("handover_screenshot_ready", "Снимок добавлен. Поля формы скрыты."));
    return element ? element.attachment_index : messageFiles.length - 1;
  } catch (error) { status(error?.message === "unsupported_page" ? tr("prof_unsupported_page", "Снимок доступен только на обычной странице сайта") : tr("handover_screenshot_failed", "Не удалось безопасно сделать снимок вкладки."), true); }
}
async function addMessageFile(file) {
  if (messageFiles.length >= 5 || Number(file.size || 0) > 4 * 1024 * 1024 || messageFiles.reduce((sum, item) => sum + item.size, 0) + Number(file.size || 0) > 12 * 1024 * 1024)
    throw new Error(tr("handover_file_limit", "Выберите не больше пяти файлов по 4 МБ (всего до 12 МБ)."));
  const mime = String(file.mime || "application/octet-stream"), previewUrl = mime.startsWith("image/") && file.preview instanceof Blob ? URL.createObjectURL(file.preview) : "";
  messageFiles.push({ name: String(file.name || "attachment").slice(0, 160), mime, size: Number(file.size || 0), data: String(file.data || ""), previewUrl }); renderMessageFiles();
}
async function persistHandoverDraft(id, text = $("input").value.trim()) {
  if (!id || (!text && !messageFiles.length && !selectedElements.length)) return;
  const elements = selectedElements.map(({ label, role, ref, comment, bounds, attachment_index }) => ({ label, role, ref, comment, bounds, attachment_index }));
  const attachments = messageFiles.map(({ name, mime, size, data }) => ({ name, mime, size, data }));
  const fingerprint = handoverDraftFingerprint || JSON.stringify({ handoverId: id, text, elements, attachments: attachments.map(({ name, mime, size, data }) => [name, mime, size, data.length, data.slice(0, 32), data.slice(-32)]) });
  await handoverDraftStore.put({ handover_id: id, client_message_id: handoverDraftId, fingerprint, text, elements, attachments, saved_at: Date.now() });
}
async function highlightField(selector) {
  try {
    const locator = typeof selector === "object" && selector ? selector : { selector: String(selector || "") };
    const tab = await handedOverBrowserTab(), result = await ext.scripting.executeScript({ target: { tabId: tab.id }, func: showHandoverFieldInPage, args: [locator] });
    if (!result?.[0]?.result) status(tr("handover_field_missing", "Поле не найдено после обновления страницы. Выберите его заново."), true);
  } catch { status(tr("handover_field_show_failed", "Не удалось показать поле на странице."), true); }
}
function render() {
  const pane = $("messages"); pane.replaceChildren();
  const sourceMessages = Array.isArray(apiState?.messages) ? apiState.messages : [];
  const visibleMessages = sourceMessages.map((msg, index) => ({ ...msg, _index: Number.isInteger(msg._message_index) ? msg._message_index : index })).filter((msg) => ["user", "assistant"].includes(msg.role)).slice(-100);
  for (const msg of visibleMessages) {
    const item = document.createElement("article"); item.className = `message ${msg.role}`; item.textContent = String(msg.text || ""); pane.append(item);
    if (msg.role === "assistant" && !msg.persona_id) {
      if (msg.report_followup) for (const [label, action] of [[tr("chat_followup_yes", "Да"), "yes"], [tr("chat_followup_no", "Нет"), "no"]]) {
        const follow = document.createElement("button"); follow.className = "wrong-answer"; follow.type = "button"; follow.textContent = label;
        follow.addEventListener("click", async () => { follow.disabled = true; try { apiState = await call("chat/wrong-report/followup", { report_id: msg.report_followup, action }); if (!apiState?.ok) throw new Error("followup_failed"); render(); } catch { follow.disabled = false; } });
        pane.append(follow);
      }
      if (!msg.report_followup) {
        const report = document.createElement("button"); report.className = "wrong-answer"; report.type = "button"; report.textContent = tr("chat_wrong_answer", "Ответ неверный");
        report.addEventListener("click", async () => { report.disabled = true; try { const result = await call("chat/wrong-report", { message_index: msg._index }); report.textContent = result.ok ? tr("chat_wrong_sent", "Передано разработчикам") : tr("chat_wrong_limited", "Лимит отправки достигнут"); } catch { report.disabled = false; } });
        pane.append(report);
      }
    }
  }
  pane.scrollTop = pane.scrollHeight;
  const select = $("persona"), prior = select.value; select.replaceChildren();
  for (const persona of apiState?.personas || []) { const option = document.createElement("option"); option.value = `${persona.id}|${persona.site_key || ""}`; option.textContent = persona.name; select.append(option); }
  if ([...select.options].some((option) => option.value === prior)) select.value = prior;
  const picker = personaPickerState(apiState?.personas, apiState?.load_error);
  const tabHandover = !!handoverId;
  $("persona-control").hidden = tabHandover || !picker.visible;
  $("messages").hidden = tabHandover;
  $("handover-chat").hidden = !tabHandover;
  $("pending").hidden = tabHandover || !((apiState?.pending || []).length > 0);
  $("task-panel").hidden = tabHandover || !taskPrompt;
  $("composer").classList.toggle("handover-composer", tabHandover);
  $("handover-tools").hidden = !tabHandover;
  if (tabHandover) {
    $("input").placeholder = tr("chat_input_placeholder", "Напишите или надиктуйте сообщение…");
    renderHandoverMessages(); renderSelectedElements(); renderMessageFiles();
  } else { $("selected-elements").hidden = true; $("attachment-previews").hidden = true; }
  renderMcpOwnerTurn();
  if (picker.loadError) showConnectionError(errorText(new Error(picker.loadError)), refresh);
  const state = extensionChatState({ paired: !!extensionState?.paired, handovers: extensionState?.handovers || [], sessions: extensionState?.mcp_sessions || [], currentTabId, session: apiState });
  const connection = agentConnectionState(extensionState || {});
  $("connection-label").textContent = connection.connected
    ? `${tr(connection.labelKey, "Подключено к серверу")} · ${tr(state.labelKey, state.labelKey)}`
    : connection.reason ? `${tr(connection.labelKey, connection.labelKey)}: ${connection.reason}` : tr(connection.labelKey, connection.labelKey);
  const actions = chatActionsForState(state);
  $("handover").hidden = tabHandover || !actions.showHandover;
  $("handover").disabled = !extensionState?.paired;
  $("return-tab").hidden = !actions.showReturn;
  if (state.mode === "active") { $("return-tab").hidden = false; $("return-tab").textContent = tr("chat_detach_ai", "Отключить ИИ"); }
  else $("return-tab").textContent = tr("chat_return_tab", "Вернуть вкладку");
  $("duration").hidden = tabHandover || !actions.showDuration;
  const proposed = (apiState?.pending || []).length > 0;
  $("pending").hidden = tabHandover || !proposed; $("pending-text").textContent = proposed ? tr("chat_pending_confirmation", "ИИ подготовил изменения. Проверьте содержание переписки и подтвердите их здесь.") : "";
  const tabTask = apiState?.pending?.[0]?.extension_tab_task;
  if (tabTask) {
    const actionKey = tabTask.phase === "template" ? "chat_save_site_template" : tabTask.phase === "submit" ? "chat_confirm_submit" : "chat_execute_plan";
    const actionFallback = tabTask.phase === "template" ? "Сохранить как шаблон для этого сайта" : tabTask.phase === "submit" ? "Отправить форму?" : "Выполнить";
    $("apply").textContent = tr(actionKey, actionFallback);
    $("discard").textContent = tr("chat_cancel_plan", "Отмена");
  } else {
    $("apply").textContent = tr("chat_apply", "Подтвердить и применить");
    $("discard").textContent = tr("chat_discard", "Отклонить");
  }
  $("task-panel").hidden = tabHandover || !taskPrompt;
  if (taskPrompt) {
    $("task-instruction").textContent = taskPrompt.message || tr("task_continue_default", "Завершите действие на странице задания.");
    $("task-highlight").hidden = !taskPrompt.highlight;
    $("task-highlight").textContent = taskPrompt.highlight ? `${tr("task_element_prefix", "Элемент на странице:")} ${taskPrompt.highlight}` : "";
    $("task-answer").hidden = taskPrompt.expect !== "text";
    $("task-options").replaceChildren();
    for (const option of taskPrompt.options || []) { const button = document.createElement("button"); button.type = "button"; button.textContent = option; button.classList.toggle("selected", taskPrompt.selected === option); button.addEventListener("click", () => { taskPrompt.selected = option; render(); }); $("task-options").append(button); }
    $("task-done").hidden = false;
    const taskMessages = $("task-messages"); taskMessages.replaceChildren();
    for (const item of safeChatMessages(taskPrompt.history)) { const node = document.createElement("article"); node.className = `message ${item.role === "assistant" ? "assistant" : "user"}`; node.textContent = item.text; taskMessages.append(node); }
    taskMessages.scrollTop = taskMessages.scrollHeight;
    $("persona").disabled = true;
  } else { $("persona").disabled = false; $("task-messages").replaceChildren(); }
}
async function refreshTaskPrompt() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true }); currentTabId = tab?.id ?? null;
  const state = await sendMessage({ cmd: "task_human_state", tab_id: currentTabId });
  taskPrompt = state?.ok && Number.isInteger(currentTabId) && Number(state.prompt?.tab_id) === currentTabId ? state.prompt : null; render();
}
async function answerTask(value = true, action = "done") {
  if (action === "done" && taskPrompt?.expect === "text" && (typeof value !== "string" || !value.trim())) return status(tr("task_enter_answer", "Введите ответ в поле выше."), true);
  if (action === "done" && taskPrompt?.expect === "choice" && !value) return status(tr("task_choose_option", "Выберите один из вариантов."), true);
  const result = await sendMessage({ cmd: "task_human_answer", run_id: taskPrompt?.run_id, action, value });
  if (!result?.ok) return status(result?.message || tr("task_answer_failed", "Не удалось передать ответ."), true);
  if (action === "not_ok") status(tr("task_not_ok_sent", "Задание вернёт этот шаг к настройке ошибки.")); else status(tr("task_answer_sent", "Ответ передан заданию."));
  taskPrompt = null; render();
}
async function refreshHandoverChat(initial = false) {
  const session = (extensionState?.mcp_sessions || []).find((item) => Number(item?.tab_id) === Number(currentTabId) && item?.attached);
  const pending = (extensionState?.handovers || []).find((item) => Number(item?.tab_id ?? item?.tab) === Number(currentTabId));
  const nextId = String(pending?.id || session?.handover_id || extensionState?.handover_chats?.[String(currentTabId)] || "");
  if (nextId !== handoverId || (nextId && handoverTabId !== Number(currentTabId))) {
    await persistHandoverDraft(handoverId).catch(() => {});
    handoverMessages = []; lastNotifiedMessage = 0; selectedElements = []; handoverDraftId = ""; handoverDraftFingerprint = "";
    for (const file of messageFiles) if (file.previewUrl) URL.revokeObjectURL(file.previewUrl);
    messageFiles = []; handoverData = null; handoverDraftLoadedFor = ""; $("input").value = "";
  }
  handoverId = nextId;
  handoverTabId = handoverId ? Number(currentTabId) : null;
  if (!handoverId) { handoverData = null; mcpOwnerTurn = null; render(); setTabBadge(0); return; }
  if (handoverDraftLoadedFor !== handoverId) {
    handoverDraftLoadedFor = handoverId;
    const draft = await handoverDraftStore.get(handoverId).catch(() => null);
    if (draft && draft.handover_id === handoverId) {
      $("input").value = String(draft.text || "");
      selectedElements = Array.isArray(draft.elements) ? draft.elements : [];
      handoverDraftId = String(draft.client_message_id || ""); handoverDraftFingerprint = String(draft.fingerprint || "");
      messageFiles = (Array.isArray(draft.attachments) ? draft.attachments : []).map((file) => {
        const preview = /^image\//i.test(file.mime || "") && file.data ? dataUrlBlob(`data:${file.mime};base64,${file.data}`) : null;
        return { ...file, previewUrl: preview ? URL.createObjectURL(preview) : "" };
      });
      render();
    }
  }
  const latest = initial || !handoverMessages.length ? 0 : Number(handoverMessages.at(-1)?.id || 0);
  try {
    handoverData = await chatCall("GET", { handover_id: handoverId, after_id: latest, mark_seen: false });
    const received = Array.isArray(handoverData.messages) ? handoverData.messages : [];
    const existing = new Set(handoverMessages.map((message) => Number(message.id)));
    for (const message of received) if (!existing.has(Number(message.id))) handoverMessages.push(message);
    handoverMessages = handoverMessages.slice(-200);
    setTabBadge(handoverData.unread_count || 0);
    const storageKey = `handover_chat_notified_${handoverId}`;
    const stored = await ext.storage.local.get(storageKey).catch(() => ({})); lastNotifiedMessage = Math.max(lastNotifiedMessage, Number(stored?.[storageKey] || 0));
    const incoming = handoverData.unread_count > 0 ? received.filter((message) => message.sender === "assistant" && Number(message.id) > lastNotifiedMessage) : [];
    if (incoming.length) {
      const message = incoming.at(-1), notificationId = `handover-chat-${handoverId.slice(0, 8)}`;
      Promise.resolve(ext.notifications?.create?.(notificationId, { type: "basic", iconUrl: ext.runtime.getURL("icons/icon-128.png"),
        title: handoverData.title || handoverData.host || ext.i18n?.getMessage?.("handover_notification_title") || "AI Worker",
        message: String(message.text || ext.i18n?.getMessage?.("handover_notification_new") || "New message from AI").slice(0, 200), priority: 1 })).catch(() => {});
      lastNotifiedMessage = Number(message.id); await ext.storage.local.set({ [storageKey]: lastNotifiedMessage }).catch(() => {});
    }
    const turnState = await sendMessage({ cmd: "mcp_owner_turn_state" }).catch(() => null);
    mcpOwnerTurn = turnState?.ok && Number(turnState.request?.tab_id) === Number(currentTabId) ? { ...turnState.request, source: "mcp" } : null;
    render();
    if (handoverData.unread_count > 0) setTimeout(() => chatCall("GET", { handover_id: handoverId, after_id: Math.max(0, Number(handoverMessages.at(-1)?.id || 0) - 1), mark_seen: true }).then(() => setTabBadge(0)).catch(() => {}), 1400);
  } catch (error) {
    if (initial) showConnectionError(errorText(error), refresh);
  }
}
async function sendHandoverMessage(text = $("input").value.trim()) {
  if (mcpOwnerTurn?.page_only_secret && (String(text || "").trim() || messageFiles.length || selectedElements.length)) {
    status(tr("handover_page_only_secret", "Введите код в поле на странице. Не отправляйте его в чат."), true); return false;
  }
  if (!handoverId || (!text && !messageFiles.length && !selectedElements.length)) return false;
  await handedOverBrowserTab();
  if (containsSensitiveHandoverText(text) || selectedElements.some((element) => containsSensitiveHandoverText(element.comment))) {
    status(tr("handover_sensitive_text", "Сообщение содержит пароль, платёжные данные или код. Введите эти данные только на странице."), true); return false;
  }
  status(tr("handover_sending", "Отправляю в диалог переданной вкладки…"));
  const elements = selectedElements.map(({ label, role, ref, comment, bounds, attachment_index }) => ({ label, role, ref, comment, bounds, attachment_index }));
  const attachments = messageFiles.map(({ name, mime, size, data }) => ({ name, mime, size, data }));
  const fingerprint = JSON.stringify({ handoverId, text, elements, attachments: attachments.map(({ name, mime, size, data }) => [name, mime, size, data.length, data.slice(0, 32), data.slice(-32)]) });
  if (fingerprint !== handoverDraftFingerprint) { handoverDraftId = makeId(); handoverDraftFingerprint = fingerprint; }
  const data = { handover_id: handoverId, client_message_id: handoverDraftId, text, metadata: { elements }, attachments };
  await persistHandoverDraft(handoverId, text);
  const result = await chatCall("POST", data);
  if (result?.message && !handoverMessages.some((message) => Number(message.id) === Number(result.message.id))) handoverMessages.push(result.message);
  await handoverDraftStore.delete(handoverId).catch(() => {});
  for (const file of messageFiles) if (file.previewUrl) URL.revokeObjectURL(file.previewUrl);
  $("input").value = ""; messageFiles = []; selectedElements = []; handoverDraftId = ""; handoverDraftFingerprint = ""; render(); status("");
  return true;
}
async function answerMcpOwnerTurn(result = "done", text = "") {
  if (!mcpOwnerTurn) return;
  if (mcpOwnerTurn.page_only_secret && (String(text || "").trim() || messageFiles.length || selectedElements.length)) {
    status(tr("handover_page_only_secret", "Введите код в поле на странице. Не отправляйте его в чат."), true); return;
  }
  if (containsSensitiveHandoverText(text)) { status(tr("handover_sensitive_text", "Сообщение содержит пароль, платёжные данные или код. Введите эти данные только на странице."), true); return; }
  if (handoverId && (messageFiles.length || selectedElements.length)) await sendHandoverMessage("");
  const note = mcpOwnerTurn.page_only_secret ? "" : String(text || "").trim().slice(0, 1000);
  const response = await sendMessage({ cmd: "mcp_owner_turn_answer", operation_id: mcpOwnerTurn.operation_id, nonce: mcpOwnerTurn.nonce, result,
    owner_turn: { state: note ? "message" : "done", text: note, at: new Date().toISOString(), tab_id: Number(mcpOwnerTurn.tab_id) } });
  if (!response?.ok) { status(tr("handover_owner_turn_expired", "Этот запрос уже завершён или истёк."), true); return; }
  mcpOwnerTurn = null; $("input").value = ""; render(); status(tr("task_answer_sent", "Ответ передан исполнителю."));
  await refreshHandoverChat();
}
async function pickHandoverElement() {
  if (picking) { picking = false; await cancelHandoverPicker(pickerTabId, pickerRequest); pickerTabId = null; $("pick-element").textContent = tr("handover_pick_element", "Выбрать поле"); return; }
  try {
    const tab = await handedOverBrowserTab(); pickerTabId = tab.id; pickerRequest = `handover-${makeId()}`;
    await ext.scripting.executeScript({ target: { tabId: tab.id }, func: captureElementInspector, args: [{ mode: "install", requestId: pickerRequest }] });
    picking = true; $("pick-element").textContent = tr("handover_cancel_pick", "Отменить выбор"); status(tr("handover_picker_hint", "Наведите курсор и нажмите на поле. Щелчок останется только в инспекторе."));
    const deadline = Date.now() + 300000;
    while (picking && Date.now() < deadline) {
      await sleep(250);
      await handedOverBrowserTab();
      const [picked] = await ext.scripting.executeScript({ target: { tabId: tab.id }, func: captureElementInspector, args: [{ mode: "read", requestId: pickerRequest }] });
      if (picked?.result?.cancelled) { picking = false; pickerTabId = null; $("pick-element").textContent = tr("handover_pick_element", "Выбрать поле"); status(""); return; }
      if (!picked?.result?.done) continue;
      const description = picked.result.description || {}; picking = false; pickerTabId = null; $("pick-element").textContent = tr("handover_pick_element", "Выбрать поле");
      await handedOverBrowserTab(); await cancelHandoverPicker(tab.id, pickerRequest);
      if (description.secret || /password|card|credit|cvc|cvv|one-time|otp/i.test(`${description.type || ""} ${description.name || ""}`)) { status(tr("handover_secret_element", "Секретное поле не добавлено: его значение нельзя передавать в чат."), true); return; }
      if (selectedElements.length >= 8) { status(tr("handover_elements_limit", "Можно выбрать не больше восьми элементов."), true); return; }
      const selector = String(description.css_selector || (typeof description.selector === "string" ? description.selector : ""));
      await handedOverBrowserTab();
      const [box] = await ext.scripting.executeScript({ target: { tabId: tab.id }, func: (css) => {
        let el = null; try { el = /^(\/\/|\.\/|\()/.test(css) ? document.evaluate(css, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue : document.querySelector(css); } catch { }
        const rect = el?.getBoundingClientRect(); return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
      }, args: [selector] });
      const label = String(description.name || description.tag || "Элемент").slice(0, 200), role = String(description.role || "").slice(0, 60);
      const selected = { label, role, ref: { selector: selector.slice(0, 500), role, name: label, tag: String(description.tag || "").slice(0, 40), type: String(description.type || "").slice(0, 40) }, bounds: box?.result || null, comment: "" };
      selectedElements.push(selected); renderSelectedElements(); await captureScreenshot(selected); return;
    }
    if (picking) { picking = false; pickerTabId = null; await cancelHandoverPicker(tab.id, pickerRequest); status(tr("handover_picker_failed", "Не удалось выбрать элемент на этой странице."), true); }
  } catch (error) { picking = false; const targetId = pickerTabId; pickerTabId = null; await cancelHandoverPicker(targetId, pickerRequest).catch(() => {}); $("pick-element").textContent = tr("handover_pick_element", "Выбрать поле"); status(error?.message === "unsupported_page" ? tr("prof_unsupported_page", "Выбор доступен только на обычной странице сайта") : tr("handover_picker_failed", "Инспектор не смог выбрать это поле."), true); }
}
async function refresh() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true }); currentTabId = tab?.id ?? null;
  let host = ""; try { host = new URL(tab?.url || "").hostname; } catch { }
  await loadInitialChatState({
    getAgent: () => sendMessage({ cmd: "status" }),
    getChat: () => call("chat", { host }),
    setExtensionState: (state) => { extensionState = state; },
    setApiState: (state) => { apiState = state; },
    render,
  });
  await refreshHandoverChat(true);
  if (apiState?.load_error) showConnectionError(errorText(new Error(apiState.load_error)), refresh);
  else { $("connection-error").hidden = true; retryOperation = null; }
}
async function turn(action = "ask", text = $("input").value, requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`) {
  if (action === "ask" && containsSensitiveHandoverText(text)) {
    status(tr("handover_sensitive_text", "Сообщение содержит пароль, платёжные данные или код. Введите эти данные только на странице."), true); return;
  }
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  const [personaId, personaSiteKey = ""] = String($("persona").value || "0|").split("|");
  const handover = (extensionState?.handovers || []).find((item) => Number(item?.tab_id ?? item?.tab) === Number(tab?.id));
  status(action === "ask" ? tr("chat_sending", "Отправляю сообщение…") : tr("chat_processing", "Обрабатываю подтверждение…"));
  retryOperation = retryChatTurn(turn, action, text, requestId);
  try { apiState = await call("chat/turn", { action, text, request_id: requestId, persona_id: Number(personaId || 0), persona_site_key: personaSiteKey,
    language: ["ru", "uk", "en"].includes(uiLanguage()) ? uiLanguage() : "en", url: tab?.url || "", title: tab?.title || "", handover_id: handover?.id || "" }); }
  catch (error) { status(errorText(error), true, retryChatTurn(turn, action, text, requestId)); return; }
  $("input").value = ""; render(); status("");
}
$("task-answer-form").addEventListener("submit", (event) => event.preventDefault());
$("connection-error-retry").addEventListener("click", async () => {
  const button = $("connection-error-retry"), retry = retryOperation || refresh; button.disabled = true;
  try { await retry(); } catch (error) { showConnectionError(errorText(error), retry); } finally { button.disabled = false; }
});
$("task-done").addEventListener("click", () => answerTask(taskPrompt?.expect === "choice" ? taskPrompt.selected : taskPrompt?.expect === "text" ? $("task-answer").value : true));
$("task-not-ok").addEventListener("click", () => answerTask(null, "not_ok"));
$("mcp-owner-turn-done").addEventListener("click", () => answerMcpOwnerTurn("done", $("input").value));
$("mcp-owner-turn-failed").addEventListener("click", () => answerMcpOwnerTurn("skip", $("input").value || "Не получается"));
$("mcp-owner-turn-show").addEventListener("click", () => highlightField(mcpOwnerTurn?.ref?.selector || mcpOwnerTurn?.ref || ""));
$("attach-file").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", async () => {
  try { for (const file of [...($("file-input").files || [])]) await addMessageFile({ name: file.name, mime: file.type, size: file.size, data: await audioBlobBase64(file) }); }
  catch (error) { status(error.message, true); }
  $("file-input").value = "";
});
$("composer").addEventListener("paste", async (event) => {
  const files = [...(event.clipboardData?.files || [])]; if (!files.length || !handoverId) return;
  event.preventDefault(); try { for (const file of files) await addMessageFile({ name: file.name || "pasted-image", mime: file.type, size: file.size, data: await audioBlobBase64(file) }); } catch (error) { status(error.message, true); }
});
$("composer").addEventListener("dragover", (event) => { if (handoverId) event.preventDefault(); });
$("composer").addEventListener("drop", async (event) => {
  if (!handoverId) return; event.preventDefault();
  try { for (const file of [...(event.dataTransfer?.files || [])]) await addMessageFile({ name: file.name, mime: file.type, size: file.size, data: await audioBlobBase64(file) }); } catch (error) { status(error.message, true); }
});
$("take-screenshot").addEventListener("click", () => captureScreenshot());
$("pick-element").addEventListener("click", pickHandoverElement);
$("apply").addEventListener("click", async () => { try { await turn("apply", ""); } catch (e) { status(e.message, true); } });
$("discard").addEventListener("click", async () => { try { await turn("discard", ""); } catch (e) { status(e.message, true); } });
$("handover").addEventListener("click", async () => {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    const minutes = Number($("duration").value);
    if (![10, 30, 60, 120, 240, 1440].includes(minutes)) return;
    const result = await offerCurrentTab(sendMessage, tab?.id, minutes);
    extensionState = result.state; render(); status(tr("chat_transfer_done", "Вкладка передана. Вы можете продолжить задачу в чате."));
  } catch (e) { status(errorText(e), true); }
});
$("return-tab").addEventListener("click", async () => {
  const state = extensionChatState({ paired: !!extensionState?.paired, handovers: extensionState?.handovers || [], sessions: extensionState?.mcp_sessions || [], currentTabId, session: apiState });
  if (!state.handover_id && !state.session_id) return;
  try {
    const result = await endTabControl(sendMessage, { handoverId: state.handover_id, sessionId: state.session_id });
    extensionState = result.state; render(); status(tr(state.session_id ? "chat_detach_done" : "chat_return_done", state.session_id ? "ИИ отключён от вкладки." : "Передача вкладки отменена."));
  } catch (e) { status(errorText(e), true); }
});
$("mic").addEventListener("click", async () => {
  try {
    if (!recording) { await recorder.start(); recording = true; $("mic").textContent = "■"; status(tr("chat_recording", "Запись… Нажмите ещё раз, чтобы распознать речь.")); return; }
    const blob = await recorder.stop(); recording = false; $("mic").disabled = true;
    const result = await call("voice/transcribe", { language: ["ru", "uk", "en"].includes(uiLanguage()) ? uiLanguage() : "en" }, await audioBlobBase64(blob), blob.type || "audio/webm"); $("input").value = `${$("input").value}${$("input").value ? " " : ""}${result.text || ""}`;
    $("mic").textContent = "🎙"; $("mic").disabled = false; status(tr("chat_transcript_ready", "Текст распознан. Проверьте его и отправьте."));
  } catch (e) { recording = false; $("mic").textContent = "🎙"; $("mic").disabled = false; status(errorText(e), true); }
});
$("inspector-tab").addEventListener("click", async () => {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  await openPanelForTab(ext, tab?.id, "prof-inspector.html");
});
ext.runtime.onMessage.addListener((message) => {
  if (message?.event === "state") { extensionState = message.state; render(); refreshTaskPrompt().catch(() => {}); refreshHandoverChat().catch(() => {}); }
  if (message?.event === "mcp_owner_turn") { mcpOwnerTurn = { ...message, source: "mcp" }; render(); }
});
ext.tabs?.onActivated?.addListener(() => { refreshTaskPrompt().catch(() => {}); refresh().catch(() => {}); });
setInterval(() => { if (handoverId) refreshHandoverChat().catch(() => {}); }, 3500);
$("composer").addEventListener("submit", async (event) => {
  event.preventDefault(); const text = $("input").value.trim();
  if (mcpOwnerTurn) { try { await answerMcpOwnerTurn("done", text); } catch (error) { status(errorText(error), true); } return; }
  if (handoverId) { try { await sendHandoverMessage(text); } catch (error) { status(errorText(error), true); } return; }
  if (!text) return;
  if (!taskPrompt) { try { await turn("ask", text); } catch (e) { status(errorText(e), true); } return; }
  status("Передаю сообщение личности задания…");
  const result = await sendMessage({ cmd: "task_human_chat", run_id: taskPrompt?.run_id, text });
  if (!result?.ok) { status(result?.message || "Ошибка связи с личностью задания.", true); return; }
  taskPrompt = result.prompt || taskPrompt; taskPrompt.history = result.history || [...(taskPrompt.history || []), { role: "user", text }, { role: "assistant", text: result.reply || "" }];
  $("input").value = ""; render(); status("");
});
Promise.all([refresh(), refreshTaskPrompt()]).catch((e) => status(e.message, true));
