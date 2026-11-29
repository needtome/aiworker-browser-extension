const ext = globalThis.browser ?? globalThis.chrome;
let current = null;
const $ = (id) => document.getElementById(id);
function render(request) {
  current = request && typeof request.text === "string" ? request : null;
  $("request").textContent = current ? `${current.text}${current.page_only_secret ? "\nВведите значение прямо на странице. Не отправляйте его в чат." : ""}` : "Сейчас действий, ожидающих владельца, нет.";
  $("buttons").hidden = !current;
  $("page-only-hint").hidden = !current?.page_only_secret;
  $("note-label").hidden = !!current?.page_only_secret;
  $("note").hidden = !!current?.page_only_secret;
  $("note").value = "";
}
async function refresh() {
  const result = await ext.runtime.sendMessage({ cmd: "owner_turn_state" }).catch(() => null);
  render(result?.ok ? result.request : null);
}
async function answer() {
  if (!current) return;
  const response = await ext.runtime.sendMessage({ cmd: "owner_turn_answer", request: current, text: current.page_only_secret ? "" : $("note").value.trim() }).catch(() => null);
  if (response?.ok) { render(null); $("status").textContent = "Ответ передан исполнителю."; }
  else $("status").textContent = response?.message || "Запрос уже завершён или истёк.";
}
$("done").addEventListener("click", answer);
ext.runtime.onMessage.addListener((message) => {
  if (message?.event !== "mcp_owner_turn" && message?.event !== "owner_turn_changed") return;
  refresh().catch(() => {});
});
ext.tabs?.onActivated?.addListener(() => refresh().catch(() => {}));
refresh();
