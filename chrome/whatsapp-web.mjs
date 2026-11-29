export const WHATSAPP_HOME = "https://web.whatsapp.com/";
const ALARM = "aiw-whatsapp-browser";
const TAB_KEY = "aiw_whatsapp_channel_tab";
const PENDING_KEY = "aiw_whatsapp_pending_inbound";
const CURSOR_KEY = "aiw_whatsapp_inbound_cursor";

/** Injected into the WhatsApp tab. Reads only unread chats and message bubbles. */
export function readWhatsAppPage() {
  const bodyText = String(document.body?.innerText || "");
  const loginRequired = !!document.querySelector('[data-testid="qrcode"], canvas[aria-label*="QR" i]')
    || /use whatsapp on your phone|используйте whatsapp на телефоне|link a device|связать устройство/i.test(bodyText);
  const ready = !!document.querySelector("#pane-side") && !!document.querySelector("#main");
  const rows = Array.from(document.querySelectorAll('#pane-side [data-testid="cell-frame-container"], #pane-side [role="row"], #pane-side [role="listitem"]'));
  const unreadChats = [];
  const seen = new Set();
  const phoneIn = (value) => String(value || "").match(/(?:\+?)(\d{7,15})(?:@(?:c\.us|s\.whatsapp\.net))?/)?.[1] || "";
  for (const row of rows) {
    const label = String(row.getAttribute("aria-label") || "");
    const unread = !!row.querySelector('[data-testid="icon-unread-count"], [data-testid*="unread"], [aria-label*="unread" i], [aria-label*="непрочитан" i]')
      || /unread|непрочитан|непрочитанн/i.test(label);
    if (!unread) continue;
    const rowId = ["data-id", "id", "data-testid"].map((key) => row.getAttribute(key)).find(Boolean) || "";
    const phoneSource = [rowId, label, ...Array.from(row.querySelectorAll("[data-id]"), (node) => node.getAttribute("data-id") || "")].join(" ");
    const phone = phoneIn(phoneSource);
    if (!rowId || !phone || seen.has(rowId)) continue;
    seen.add(rowId);
    const title = row.querySelector("[title]")?.getAttribute("title") || label.split(",")[0] || phone;
    unreadChats.push({ row_id: rowId, phone: `+${phone}`, name: String(title).slice(0, 120) });
  }
  const activeRow = rows.find((row) => row.getAttribute("aria-selected") === "true" || row.getAttribute("aria-current") === "true"
    || row.getAttribute("data-state") === "selected" || /(?:^|\s)(?:selected|active)(?:\s|$)/i.test(String(row.className || "")));
  const activeRowId = activeRow ? ["data-id", "id", "data-testid"].map((key) => activeRow.getAttribute(key)).find(Boolean) || "" : "";
  const activeRowPhone = activeRow ? phoneIn([activeRowId, activeRow.getAttribute("aria-label"), ...Array.from(activeRow.querySelectorAll("[data-id]"), (node) => node.getAttribute("data-id") || "")].join(" ")) : "";
  const urlPhone = phoneIn(new URL(String(location.href)).searchParams.get("phone") || "");
  const activePhone = urlPhone && activeRowPhone && urlPhone !== activeRowPhone ? "" : (urlPhone || activeRowPhone);
  const activeName = activeRow?.querySelector("[title]")?.getAttribute("title") || activeRow?.getAttribute("aria-label")?.split(",")[0] || "";

  const nodes = Array.from(document.querySelectorAll('#main [data-testid="msg-container"], #main [data-id], #main .message-in, #main .message-out'));
  const messages = [];
  const ids = new Set();
  for (const node of nodes) {
    const externalId = node.getAttribute("data-id") || node.querySelector("[data-id]")?.getAttribute("data-id") || "";
    if (!externalId || ids.has(externalId)) continue;
    const classes = String(node.className?.baseVal || node.className || "");
    const direction = /message-in/.test(classes) || node.querySelector('[data-icon="tail-in"]') ? "in"
      : (/message-out/.test(classes) || node.querySelector('[data-icon="tail-out"]') ? "out" : "");
    if (!direction) continue;
    const textNode = node.querySelector("[data-testid='selectable-text'], .selectable-text, .copyable-text");
    const text = String(textNode?.innerText || textNode?.textContent || node.innerText || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    ids.add(externalId);
    messages.push({ external_id: externalId, direction, text: text.slice(0, 20000), at: node.getAttribute("data-pre-plain-text") || null });
  }
  return { state: loginRequired ? "login_required" : ready ? "ready" : "unknown", active_phone: activePhone ? `+${activePhone}` : "",
    active_name: String(activeName).slice(0, 120), unread_chats: unreadChats.slice(0, 20), messages: messages.slice(-30) };
}

/** Clicks only the unread sidebar row whose stable key was returned by readWhatsAppPage. */
export function openWhatsAppUnread(rowId) {
  const rows = Array.from(document.querySelectorAll('#pane-side [data-testid="cell-frame-container"], #pane-side [role="row"], #pane-side [role="listitem"]'));
  const row = rows.find((item) => ["data-id", "id", "data-testid"].some((key) => item.getAttribute(key) === rowId));
  if (!row) return false;
  row.click();
  return true;
}

export function activeWhatsAppChatMatches(active, expectedPhone) {
  const digits = (value) => String(value || "").replace(/\D/g, "");
  const expected = digits(expectedPhone);
  return expected.length >= 7 && digits(active?.active_phone) === expected;
}

/** Fixed send sequence: verify the intended chat, fill the composer, click send, then read back the sent bubble. */
export async function sendWhatsAppReply(phone, text) {
  const digits = String(phone || "").replace(/\D/g, "");
  const content = String(text || "").trim();
  if (digits.length < 7 || !content) return { sent: false, reason: "invalid_target_or_text" };
  const urlPhone = new URL(String(location.href)).searchParams.get("phone") || "";
  const composer = document.querySelector("footer [contenteditable='true']")
    || document.querySelector("#main [contenteditable='true'][role='textbox']");
  if (!composer) return { sent: false, reason: "composer_missing" };
  const chatSignals = [composer.getAttribute("aria-label") || "", document.querySelector("#main header")?.innerText || ""];
  const onTarget = String(urlPhone).replace(/\D/g, "") === digits
    || chatSignals.some((value) => String(value).replace(/\D/g, "") === digits);
  if (!onTarget) return { sent: false, reason: "chat_mismatch" };
  const existingIds = new Set(Array.from(document.querySelectorAll('#main [data-testid="msg-container"], #main [data-id], #main .message-out'))
    .map((node) => node.getAttribute("data-id") || node.querySelector("[data-id]")?.getAttribute("data-id") || "").filter(Boolean));
  composer.focus();
  composer.textContent = content;
  composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: content }));
  const button = document.querySelector('[data-testid="send"], button[aria-label*="Send" i], button[aria-label*="Отправить" i], button[aria-label*="Надіслати" i]');
  if (button && !button.disabled) button.click();
  else composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 900));
  const bubbles = Array.from(document.querySelectorAll('#main [data-testid="msg-container"], #main [data-id], #main .message-out'));
  const sent = bubbles.reverse().find((node) => {
    const classes = String(node.className?.baseVal || node.className || "");
    const outbound = /message-out/.test(classes) || !!node.querySelector('[data-icon="tail-out"]');
    const textNode = node.querySelector("[data-testid='selectable-text'], .selectable-text, .copyable-text");
    return outbound && String(textNode?.innerText || textNode?.textContent || node.innerText || "").replace(/\s+/g, " ").trim() === content;
  });
  const externalId = sent?.getAttribute("data-id") || sent?.querySelector("[data-id]")?.getAttribute("data-id") || "";
  return sent && externalId && !existingIds.has(externalId) ? { sent: true, external_id: externalId } : { sent: false, reason: "send_not_verified" };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class WhatsAppBrowserChannel {
  constructor({ ext, agent, core = "https://kra.name" }) {
    this.ext = ext;
    this.agent = agent;
    this.core = String(core).replace(/\/+$/, "");
    this.running = false;
  }

  start() {
    Promise.resolve(this.ext.alarms?.create?.(ALARM, { periodInMinutes: 0.5 })).catch(() => {});
  }

  async script(tabId, func, args = []) {
    const rows = await this.ext.scripting.executeScript({ target: { tabId }, func, args });
    return rows?.[0]?.result ?? null;
  }

  async coreRequest(method, path, body = null) {
    const { status, data } = await this.agent.coreJson(method, `/api/ext/messenger/whatsapp${path}`, body, this.agent.token);
    return status === 200 && data ? data : null;
  }

  async tab() {
    const stored = await this.ext.storage.local.get(TAB_KEY).catch(() => ({}));
    const tabId = Number(stored?.[TAB_KEY]);
    const old = Number.isSafeInteger(tabId) && tabId > 0 ? await this.ext.tabs.get(tabId).catch(() => null) : null;
    if (old && /^https:\/\/web\.whatsapp\.com\//i.test(String(old.url || old.pendingUrl || ""))) return old;
    const tab = await this.ext.tabs.create({ url: WHATSAPP_HOME, active: false });
    await this.ext.storage.local.set({ [TAB_KEY]: tab.id }).catch(() => {});
    return tab;
  }

  async reportStatus(accountId, state, phone = null, error = null) {
    return this.coreRequest("POST", "/status", { account_id: accountId, state, ...(phone ? { phone } : {}), ...(error ? { error } : {}) });
  }

  async rememberInbound(accountId, item) {
    const stored = await this.ext.storage.local.get(PENDING_KEY).catch(() => ({}));
    const pending = Array.isArray(stored?.[PENDING_KEY]) ? stored[PENDING_KEY] : [];
    if (!pending.some((row) => row.account_id === accountId && row.external_id === item.external_id)) {
      pending.push({ ...item, account_id: accountId });
      await this.ext.storage.local.set({ [PENDING_KEY]: pending.slice(-100) });
    }
  }

  async flushInbound(accountId) {
    const stored = await this.ext.storage.local.get([PENDING_KEY, CURSOR_KEY]).catch(() => ({}));
    const pending = Array.isArray(stored?.[PENDING_KEY]) ? stored[PENDING_KEY] : [];
    const cursors = stored?.[CURSOR_KEY] && typeof stored[CURSOR_KEY] === "object" ? stored[CURSOR_KEY] : {};
    const keep = [];
    for (const row of pending) {
      if (Number(row.account_id) !== accountId) { keep.push(row); continue; }
      const data = await this.coreRequest("POST", "/inbound", row);
      if (data?.ok) cursors[`${accountId}:${String(row.phone).replace(/\D/g, "")}`] = row.external_id;
      else keep.push(row);
    }
    await this.ext.storage.local.set({ [PENDING_KEY]: keep, [CURSOR_KEY]: cursors }).catch(() => {});
  }

  async readIncoming(tab, account) {
    const snapshot = await this.script(tab.id, readWhatsAppPage);
    const processMessages = async (phone, name, messages, baselineIfMissing = false) => {
      const key = `${account.id}:${String(phone).replace(/\D/g, "")}`;
      const stored = await this.ext.storage.local.get(CURSOR_KEY).catch(() => ({}));
      const rows = Array.isArray(messages) ? messages : [];
      const cursors = stored?.[CURSOR_KEY] && typeof stored[CURSOR_KEY] === "object" ? stored[CURSOR_KEY] : {};
      const hasCursor = Object.prototype.hasOwnProperty.call(cursors, key);
      const cursor = cursors[key] || "";
      if (!hasCursor && baselineIfMissing) {
        const latest = [...rows].reverse().find((message) => message.direction === "in")?.external_id;
        await this.ext.storage.local.set({ [CURSOR_KEY]: { ...cursors, [key]: latest || "" } }).catch(() => {});
        return;
      }
      const cursorFound = cursor && rows.some((message) => message.external_id === cursor);
      let afterCursor = false;
      const fallbackLatest = cursorFound ? null : [...rows].reverse().find((message) => message.direction === "in")?.external_id;
      for (const message of rows) {
        if (cursorFound && message.external_id === cursor) { afterCursor = true; continue; }
        if ((cursorFound ? !afterCursor : message.external_id !== fallbackLatest) || message.direction !== "in") continue;
        await this.rememberInbound(account.id, { account_id: account.id, phone, name: name || phone, text: message.text,
          external_id: message.external_id, raw: { source: "whatsapp_web", timestamp: message.at } });
      }
    };
    if (snapshot?.active_phone) {
      const activeIsUnread = (snapshot.unread_chats || []).some((chat) => String(chat.phone).replace(/\D/g, "") === String(snapshot.active_phone).replace(/\D/g, ""));
      if (!activeIsUnread) await processMessages(snapshot.active_phone, snapshot.active_name, snapshot.messages || [], true);
    }
    for (const chat of snapshot?.unread_chats || []) {
      const opened = await this.script(tab.id, openWhatsAppUnread, [chat.row_id]);
      if (!opened) continue;
      await delay(700);
      const active = await this.script(tab.id, readWhatsAppPage);
      if (!activeWhatsAppChatMatches(active, chat.phone)) continue;
      await processMessages(chat.phone, chat.name, active?.messages || []);
    }
    await this.flushInbound(account.id);
  }

  async sendQueued(tab, account) {
    const claimed = await this.coreRequest("POST", "/outbox", { account_id: account.id, limit: 2 });
    for (const item of claimed?.items || []) {
      const preflight = await this.coreRequest("POST", `/conversations/${item.conversation_id}/preflight`, {
        account_id: account.id, message_id: item.message_id,
      });
      if (!preflight?.allowed || !preflight.delivery_token) continue;
      const url = new URL("send", WHATSAPP_HOME);
      url.searchParams.set("phone", String(item.phone).replace(/\D/g, ""));
      try {
        await this.ext.tabs.update(tab.id, { url: url.href });
        await delay(1400);
      } catch {
        await this.coreRequest("POST", `/conversations/${item.conversation_id}/not-sent`, {
          account_id: account.id, message_id: item.message_id, delivery_token: preflight.delivery_token,
          outcome: "not_sent", error: "browser_navigation_failed",
        });
        continue;
      }
      let result;
      try { result = await this.script(tab.id, sendWhatsAppReply, [item.phone, item.text]); }
      catch {
        await this.coreRequest("POST", `/conversations/${item.conversation_id}/not-sent`, {
          account_id: account.id, message_id: item.message_id, delivery_token: preflight.delivery_token,
          outcome: "uncertain", error: "browser_send_result_unknown",
        });
        continue;
      }
      if (!result?.sent) {
        await this.coreRequest("POST", `/conversations/${item.conversation_id}/not-sent`, {
          account_id: account.id, message_id: item.message_id, delivery_token: preflight.delivery_token,
          outcome: result?.reason === "send_not_verified" ? "uncertain" : "not_sent",
          error: String(result?.reason || "send_not_verified").slice(0, 160),
        });
        continue;
      }
      await this.coreRequest("POST", `/conversations/${item.conversation_id}/sent`, {
        account_id: account.id, message_id: item.message_id, delivery_token: preflight.delivery_token,
        external_id: result.external_id || undefined,
      });
    }
  }

  async tick() {
    if (this.running || !this.agent.token) return;
    this.running = true;
    try {
      const state = await this.coreRequest("GET", "/state");
      if (!state?.ok || !Array.isArray(state.accounts) || !state.accounts.length) return;
      const tab = await this.tab();
      await delay(900);
      let snapshot = null;
      try { snapshot = await this.script(tab.id, readWhatsAppPage); } catch { /* page is still loading; retry on the next alarm */ }
      for (const account of state.accounts) {
        const status = snapshot?.state || "unknown";
        await this.reportStatus(account.id, status, null, status === "unknown" ? "page_not_ready" : null);
        if (!account.worker_active || status !== "ready") continue;
        await this.readIncoming(tab, account);
        await this.sendQueued(tab, account);
      }
    } catch (error) {
      console.warn("[aiw] WhatsApp Web channel", String(error?.message || error).slice(0, 160));
    } finally {
      this.running = false;
    }
  }

  onAlarm(alarm) { if (alarm?.name === ALARM) this.tick().catch(() => {}); }
}
