export const BROWSERS_PANEL_URL = "https://kra.name/app/panel/browsers";
const PANEL_GUIDANCE = /(?:в панели|в панелі|у панелі|в разделе|у розділі|(?:задания|завдання|настройки|налаштування|tasks|settings)\s*[→>]|in the panel|в настройках AI Worker|у налаштуваннях AI Worker|в налаштуваннях AI Worker|in AI Worker settings)/i;

export function browserPanelUrl(deviceId) {
  return `${BROWSERS_PANEL_URL}${deviceId == null || deviceId === "" ? "" : `#device-${encodeURIComponent(deviceId)}`}`;
}

export function isPanelGuidanceMessage(message) {
  return PANEL_GUIDANCE.test(String(message || ""));
}

/** Render actionable panel guidance with a direct, device-specific link. */
export function renderPanelGuidance(element, message, deviceId, linkLabel) {
  const text = String(message || "");
  element.replaceChildren(document.createTextNode(text));
  if (!isPanelGuidanceMessage(text)) return false;
  const link = document.createElement("a");
  link.href = browserPanelUrl(deviceId);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = linkLabel;
  element.append(document.createTextNode(" "), link);
  return true;
}
