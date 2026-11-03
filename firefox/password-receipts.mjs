import { validateVaultOrigin } from "./password-vault.mjs";

export const PASSWORD_RECEIPTS_KEY = "aiw_mcp_password_receipts_v1";
const MAX_RECEIPTS_PER_SESSION = 100;
const FLAG = (value) => value === true || value === false ? value : "unknown";
const validOperationId = (value) => /^\d{1,20}$/.test(`${value ?? ""}`);

/** Safe metadata only. Secret material and unrelated vault entries are never accepted here. */
export function safePasswordReceipt(value, operationId = value?.operation_id) {
  if (!value || !validOperationId(operationId)) return null;
  const stage = ["started", "waiting_confirmation", "executing", "saved", "filled", "refused", "cancelled", "unknown"].includes(value.stage) ? value.stage : "unknown";
  const receipt = { operation_id: `${operationId}`, origin: validateVaultOrigin(value.origin) || null,
    saved: FLAG(value.saved), filled: FLAG(value.filled), entry_id: typeof value.entry_id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value.entry_id) ? value.entry_id : null,
    stage, at: typeof value.at === "string" && value.at.length <= 40 && Number.isFinite(Date.parse(value.at)) ? value.at : new Date().toISOString() };
  if (typeof value.reason === "string" && /^[a-z0-9_]{2,40}$/i.test(value.reason)) receipt.reason = value.reason.toLowerCase();
  if (typeof value.confirm_shown === "boolean") receipt.confirm_shown = value.confirm_shown;
  if (stage === "waiting_confirmation" && typeof value.expires_at === "string" && value.expires_at.length <= 40 && Number.isFinite(Date.parse(value.expires_at))) receipt.expires_at = value.expires_at;
  return receipt;
}

/** Extension-local receipt journal, scoped by the opaque MCP session id and bounded to recent operations. */
export class PasswordReceipts {
  constructor({ ext, now = () => Date.now(), onUpdate = async () => {} } = {}) {
    this.ext = ext; this.now = now; this.onUpdate = onUpdate; this.queues = new Map(); this.updates = new Map();
  }
  key(sessionId) { return `${PASSWORD_RECEIPTS_KEY}:${sessionId}`; }
  async get(sessionId, operationId) {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 64 || !validOperationId(operationId)) return null;
    const stored = await this.ext.storage.local.get(this.key(sessionId)).catch(() => ({}));
    const found = (Array.isArray(stored?.[this.key(sessionId)]) ? stored[this.key(sessionId)] : []).find((item) => `${item?.operation_id || ""}` === `${operationId}`);
    return safePasswordReceipt(found, operationId);
  }
  async put(sessionId, operationId, changes = {}) {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 64 || !validOperationId(operationId)) throw new Error("invalid password receipt scope");
    const before = this.queues.get(sessionId) || Promise.resolve();
    let result;
    const work = before.catch(() => {}).then(async () => {
      const key = this.key(sessionId), stored = await this.ext.storage.local.get(key), current = (Array.isArray(stored?.[key]) ? stored[key] : []).find((item) => `${item?.operation_id || ""}` === `${operationId}`) || {};
      const receipt = safePasswordReceipt({ ...current, ...changes, operation_id: `${operationId}`, at: new Date(this.now()).toISOString() }, operationId);
      if (!receipt) throw new Error("invalid password receipt");
      const rest = (Array.isArray(stored?.[key]) ? stored[key] : []).filter((item) => `${item?.operation_id || ""}` !== `${operationId}`).slice(-(MAX_RECEIPTS_PER_SESSION - 1));
      await this.ext.storage.local.set({ [key]: [...rest, receipt] });
      result = receipt;
      const updateKey = `${sessionId}:${operationId}`, previous = this.updates.get(updateKey) || Promise.resolve();
      const update = previous.catch(() => {}).then(() => this.onUpdate(sessionId, receipt)).catch(() => {});
      this.updates.set(updateKey, update);
      update.finally(() => { if (this.updates.get(updateKey) === update) this.updates.delete(updateKey); });
    });
    this.queues.set(sessionId, work);
    try { await work; return result; } finally { if (this.queues.get(sessionId) === work) this.queues.delete(sessionId); }
  }
}
