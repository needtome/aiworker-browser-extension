/** Browser-specific extension settings directions without hard-coded browser URLs. */
export function permissionRequestFailureMessage(browserName, outcome) {
  if (outcome !== "denied" && outcome !== "error") return "";
  const browser = `${browserName || ""}`.toLowerCase();
  const directions = browser.includes("firefox")
    ? "В Firefox откройте меню ☰ → «Дополнения и темы» → «Расширения»."
    : browser.includes("edge")
      ? "В Edge откройте меню … → «Расширения» → «Управление расширениями»."
      : browser.includes("chrome")
        ? "В Chrome откройте меню ⋮ → «Расширения» → «Управление расширениями»."
        : "Откройте меню браузера и раздел управления расширениями.";
  const reason = outcome === "denied" ? "Браузер не выдал запрошенное разрешение." : "Браузер не смог обработать запрос разрешения.";
  return `${reason} ${directions} Найдите AI Worker, разрешите доступ к указанным сайтам и повторите попытку.`;
}
