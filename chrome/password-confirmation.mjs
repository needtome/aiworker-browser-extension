// A local, extension-owned confirmation window; no page script or MCP caller can answer it.
export class PasswordConfirmations {
  constructor({ ext, crypto = globalThis.crypto, timeoutMs = 30000 } = {}) {
    this.ext = ext; this.crypto = crypto; this.timeoutMs = timeoutMs; this.pendingRequests = new Map(); this.onChange = () => {};
    this.onWindowRemoved = (id) => {
      const p = [...this.pendingRequests.values()].find((x) => x.windowId === id);
      // the owner closed the window himself: a cancel, said at once (a window that never opened stays pending for the popup's retry)
      if (p && !p.done) { p.windowId = null; this.finish(p, { confirmed: false, code: "owner_cancelled", closed: true, confirm_shown: !!p.shownAt, shown_at: p.shownAt }); }
    };
    this.ext.windows?.onRemoved?.addListener?.(this.onWindowRemoved);
  }
  nonce() { const b = new Uint8Array(24); this.crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, "0")).join(""); }
  isConfirmPage(sender) {
    const base = this.ext.runtime.getURL("confirm.html");
    return sender?.id === this.ext.runtime.id && typeof sender.url === "string" && sender.url.split("#", 1)[0] === base;
  }
  fromItsWindow(p, sender) { return !sender?.tab || (p.windowId != null && sender.tab.windowId === p.windowId); }
  changed() { try { this.onChange(); } catch {} }
  async ask(details) {
    if (!this.ext.windows?.create) return { confirmed: false, code: "confirm_window_failed", confirm_shown: false, shown_at: null };
    const nonce = this.nonce(), timeout = Math.min(this.timeoutMs, Number(details.timeout_ms) || this.timeoutMs);
    let resolve;
    const result = new Promise((r) => { resolve = r; });
    const item = { nonce, details: { ...details }, resolve, windowId: null, shownAt: null, timer: null, expiresAt: Date.now() + timeout, done: false };
    this.pendingRequests.set(nonce, item); this.changed();
    item.timer = setTimeout(() => this.finish(item, { confirmed: false, code: item.shownAt ? "confirmation_timeout" : "confirm_window_failed", confirm_shown: !!item.shownAt, shown_at: item.shownAt }), timeout);
    await Promise.resolve(details.onPending?.({ confirm_shown: false, expires_at: new Date(item.expiresAt).toISOString() })).catch(() => {});
    // Keep the request visible in the popup if the first window could not open. The owner can retry opening it
    // while the original MCP operation is still waiting; an operation never proceeds without that trusted click.
    await this.open(nonce);
    return result;
  }
  async open(nonce) {
    const p = this.pendingRequests.get(`${nonce || ""}`); if (!p || p.done || Date.now() >= p.expiresAt) return false;
    if (p.windowId != null) {
      try { await this.ext.windows.update(p.windowId, { focused: true }); return true; } catch { p.windowId = null; }
    }
    if (!this.ext.windows?.create) return false;
    try {
      const w = await this.ext.windows.create({ url: `${this.ext.runtime.getURL("confirm.html")}#${p.nonce}`, type: "popup", focused: true, width: 460, height: 580 });
      if (w?.id == null) return false;
      p.windowId = w.id; p.shownAt ||= new Date().toISOString(); this.changed();
      await Promise.resolve(p.details.onShown?.({ confirm_shown: true, shown_at: p.shownAt, expires_at: new Date(p.expiresAt).toISOString() })).catch(() => {});
      return true;
    } catch { return false; }
  }
  pending() {
    return [...this.pendingRequests.values()].filter((p) => !p.done && Date.now() < p.expiresAt).map((p) => ({ nonce: p.nonce,
      action: p.details.action, origin: p.details.top_origin || "", password_mode: p.details.password_mode || "", confirm_shown: !!p.shownAt,
      shown_at: p.shownAt, expires_at: new Date(p.expiresAt).toISOString() }));
  }
  get(nonce, sender) {
    if (!this.isConfirmPage(sender)) return null;
    const p = this.pendingRequests.get(`${nonce || ""}`); if (!p || p.done || !this.fromItsWindow(p, sender)) return null;
    const d = p.details;
    return { action: d.action, top_origin: d.top_origin || "", frame_origin: d.frame_origin || "", account: d.account || "", label: d.label || "",
      password_mode: d.password_mode || "", confirm_shown: !!p.shownAt, shown_at: p.shownAt,
      tabs: Array.isArray(d.tabs) ? d.tabs.slice(0, 10).map((t) => ({ origin: typeof t.origin === "string" ? t.origin.slice(0, 300) : "", human_modified: t.human_modified === true, unsaved_form_data: t.unsaved_form_data === true })) : [],
      expires_in_ms: Math.max(0, p.expiresAt - Date.now()) };
  }
  respond({ nonce, decision, account, label, trusted }, sender) {
    if (!this.isConfirmPage(sender) || trusted !== true) return false;
    const p = this.pendingRequests.get(`${nonce || ""}`); if (!p || p.done || !this.fromItsWindow(p, sender)) return false;
    if (decision === "cancel") { this.finish(p, { confirmed: false, code: "owner_cancelled", confirm_shown: !!p.shownAt, shown_at: p.shownAt }); return true; }
    if (decision !== "confirm") return false;
    const data = p.details.action === "password_generate_fill"
      ? { account: `${account || ""}`.trim().slice(0, 254), label: `${label || ""}`.trim().slice(0, 80) }
      : { account: p.details.account || "", label: p.details.label || "" };
    if (p.details.action === "password_generate_fill" && (!data.account || !data.label)) return false;
    this.finish(p, { confirmed: true, ...data, confirm_shown: !!p.shownAt, shown_at: p.shownAt }); return true;
  }
  finish(p, value) {
    if (p.done) return;
    p.done = true; clearTimeout(p.timer); this.pendingRequests.delete(p.nonce); p.resolve(value); this.changed();
    if (p.windowId != null) Promise.resolve(this.ext.windows.remove(p.windowId)).catch(() => {});
  }
}
