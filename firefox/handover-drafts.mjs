const DATABASE = "aiworker-handover-chat";
const STORE = "drafts";

export function createHandoverDraftStore(idb = globalThis.indexedDB) {
  let database;
  const open = () => {
    if (!idb) return Promise.reject(new Error("handover_draft_storage_unavailable"));
    if (!database) database = new Promise((resolve, reject) => {
      const request = idb.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "handover_id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("handover_draft_storage_unavailable"));
      request.onblocked = () => reject(new Error("handover_draft_storage_blocked"));
    });
    return database;
  };
  const request = async (mode, action, value) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode), store = tx.objectStore(STORE), req = action === "get" ? store.get(value) : action === "delete" ? store.delete(value) : store.put(value);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("handover_draft_storage_failed"));
      tx.onabort = () => reject(tx.error || new Error("handover_draft_storage_failed"));
    });
  };
  return { get: (handoverId) => request("readonly", "get", handoverId), put: (record) => request("readwrite", "put", record), delete: (handoverId) => request("readwrite", "delete", handoverId) };
}
