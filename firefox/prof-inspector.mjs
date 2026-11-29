import { captureElementInspector } from "./program/element-inspector.mjs";
import { initLocale, tr, uiLanguage } from "./i18n.mjs";
import { openPanelForTab } from "./panel.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
await initLocale();
document.documentElement.lang = String(uiLanguage()).slice(0, 2).toLowerCase();
document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = tr(el.dataset.i18n, el.textContent); });
document.title = tr("prof_title", document.title);

const $ = (id) => document.getElementById(id);
let activeTabId = null, requestId = "", lastRequestId = "", lastTabId = null, picking = false;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function status(message, error = false) { $("status").textContent = message; $("status").className = error ? "error" : ""; }
function selectorText(selector) { return typeof selector === "string" ? selector : JSON.stringify(selector, null, 2); }
function copy(text) {
  return Promise.resolve().then(() => navigator.clipboard.writeText(text)).then(() => status(tr("prof_copied", "Скопировано")))
    .catch(() => status(tr("prof_copy_failed", "Не удалось скопировать"), true));
}
function execute(mode, id, tabId = activeTabId) {
  return ext.scripting.executeScript({ target: { tabId }, func: captureElementInspector, args: [{ mode, requestId: id }] });
}
function showResult(description) {
  $("result").hidden = false;
  $("selector").textContent = selectorText(description.selector);
  $("matches").textContent = `${tr("prof_matches", "Совпадений по селектору: $count$", [description.selectorCount])} · ${tr(description.unique ? "prof_unique" : "prof_not_unique", description.unique ? "Селектор уникален" : "Селектор не уникален")}`;
  $("ambiguity").hidden = !(description.basisMatches > 1);
  $("ambiguity").textContent = description.basisMatches > 1
    ? tr("prof_ambiguous_basis", "По исходной подписи найдено элементов: $count$; указан точный CSS-путь", [description.basisMatches]) : "";
  $("tag").textContent = description.tag || "—";
  $("role").textContent = description.role ? tr(`prof_role_value_${description.role}`, description.role) : "—";
  $("name").textContent = description.secret ? tr("prof_secret_name", "Секретное поле") : (description.name || "—");
  $("type").textContent = description.type || "—";
  $("value").textContent = description.secret ? tr("prof_secret", "Секретное поле существует; значение скрыто") : (description.currentValue || "—");
  $("step").textContent = JSON.stringify(description.step, null, 2);
}
async function activeTab() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  if (!Number.isInteger(tab?.id) || !/^https?:\/\//i.test(tab.url || "")) throw new Error("unsupported_page");
  return tab;
}
async function cancelPick() {
  picking = false;
  if (activeTabId != null && requestId) await execute("cancel", requestId).catch(() => {});
  $("choose").textContent = tr("prof_pick_button", "Выбрать элемент");
  status("");
}
async function startPick() {
  if (picking) { await cancelPick(); return; }
  try {
    const tab = await activeTab(); activeTabId = tab.id;
    if (lastRequestId && lastTabId != null) await execute("cancel", lastRequestId, lastTabId).catch(() => {});
    requestId = `prof-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await execute("install", requestId);
    picking = true;
    $("choose").textContent = tr("prof_pick_cancel", "Отменить выбор");
    status(tr("prof_pick_hint", "Наведите курсор и нажмите на элемент страницы. Этот щелчок не будет передан сайту."));
    const deadline = Date.now() + 300000;
    while (picking && Date.now() < deadline) {
      await nap(400);
      const [result] = await execute("read", requestId);
      if (!result?.result?.done) continue;
      picking = false; lastRequestId = requestId; lastTabId = activeTabId;
      $("choose").textContent = tr("prof_pick_button", "Выбрать элемент");
      showResult(result.result.description);
      status("");
      return;
    }
    if (picking) { await cancelPick(); status(tr("prof_pick_error", "Не удалось выбрать элемент на этой странице"), true); }
  } catch (error) {
    picking = false;
    $("choose").textContent = tr("prof_pick_button", "Выбрать элемент");
    const key = error?.message === "unsupported_page" ? "prof_unsupported_page" : "prof_pick_error";
    const fallback = error?.message === "unsupported_page" ? "Выбор доступен только на обычной странице сайта" : "Не удалось выбрать элемент на этой странице";
    status(tr(key, fallback), true);
  }
}

$("choose").addEventListener("click", startPick);
$("chat-tab")?.addEventListener("click", async () => {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  await openPanelForTab(ext, tab?.id, "chat.html");
});
$("copy-selector").addEventListener("click", () => copy($("selector").textContent));
$("copy-step").addEventListener("click", () => copy($("step").textContent));
