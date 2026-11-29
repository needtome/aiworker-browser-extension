// Keep panel content scoped to the tab that explicitly opened it. Chromium has a
// separate global default; Firefox falls back to its manifest's neutral page.
export async function disableDefaultPanel(ext) {
  if (ext?.sidePanel?.setOptions) await ext.sidePanel.setOptions({ enabled: false });
}

export async function openPanelForTab(ext, tabId, path = "chat.html") {
  if (!Number.isInteger(tabId)) return false;
  if (ext?.sidePanel?.open) {
    await ext.sidePanel.setOptions?.({ tabId, path, enabled: true });
    await ext.sidePanel.open({ tabId });
    return true;
  }
  if (ext?.sidebarAction?.open) {
    await ext.sidebarAction.setPanel?.({ tabId, panel: path });
    await ext.sidebarAction.open();
    return true;
  }
  return false;
}
