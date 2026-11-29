// Who closed a task tab (15.11.2026, Crewell on a client's Firefox: «вкладку задания закрыли в браузере» with no clue).
// Every tabs.remove made by this extension is recorded with the calling code line; tabs.onRemoved adds whether the
// window was closing. The driver's «tab closed» error names the cause from here.
const log = new Map(); // tabId -> {by, at}
const seen = new Map(); // tabId -> {url, created}
let installed = false;

export function installTabRemovalLog(ext) {
  if (installed || !ext?.tabs?.remove) return;
  installed = true;
  const original = ext.tabs.remove.bind(ext.tabs);
  ext.tabs.remove = (ids, ...rest) => {
    const frame = (new Error().stack || "").split("\n").slice(2, 4).map((l) => l.trim().replace(/^at\s+/, "").replace(/\(?(?:moz-|chrome-)?extension:\/\/[^/]+\//, "").replace(/\)$/, "")).join(" < ");
    for (const id of [].concat(ids)) log.set(id, { by: `extension: ${frame || "unknown"}`, at: Date.now() });
    return original(ids, ...rest);
  };
  ext.tabs.onCreated?.addListener?.((tab) => { if (tab?.id != null) seen.set(tab.id, { url: tab.url || tab.pendingUrl || "", created: Date.now() }); });
  ext.tabs.onUpdated?.addListener?.((id, change, tab) => { const s = seen.get(id) || { created: Date.now() }; s.url = change?.url || tab?.url || s.url || ""; seen.set(id, s); });
  ext.tabs.onRemoved?.addListener?.((id, info) => {
    const s = seen.get(id); const where = s ? `; адрес ${String(s.url || "").slice(0, 160)}; жила ${Math.round((Date.now() - s.created) / 1000)} с` : "";
    if (!log.has(id)) log.set(id, { by: (info?.isWindowClosing ? "окно браузера закрыли" : "не расширение (пользователь, другое расширение или браузер)") + where, at: Date.now() });
    else log.get(id).by += where;
    seen.delete(id); setTimeout(() => log.delete(id), 120000).unref?.();
  });
}

export function tabRemovalReason(id) {
  const r = log.get(id);
  return r ? r.by : "";
}
