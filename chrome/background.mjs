// The service worker of the extension (ADR 098, stage 5): one Agent (agent.mjs) for the whole browser. The listeners are
// registered at the top level, synchronously — a MV3 worker is started again by an event and must see them at once.
// The node's ping every 25 s keeps the worker alive while connected (Chrome 116+); the alarm wakes it to reconnect after
// the browser stopped it. The popup talks to it with runtime.sendMessage ({cmd}) and listens to {event: "state"}.

import { Agent, sensitiveHumanText } from "./agent.mjs";
import { installTabRemovalLog } from "./tab-removals.mjs";
import { CORE_URL, DEV, DEV_DEBUG, DEV_PAIR } from "./config.mjs";
import { requestExtensionCore } from "./chat-client.mjs";
import { PasswordVault } from "./password-vault.mjs";
import { PasswordConfirmations } from "./password-confirmation.mjs";
import { installReconnectWatchdog } from "./lifecycle.mjs";
import { BrowserActionMutex } from "./browser-action-mutex.mjs";
import { GloapWorker } from "./gloap.mjs";
import { consumeInstallNonce, createInstallNonce, connectPageUrl, isConnectPageSender, pendingInstallNonce, uiLanguage } from "./install-pairing.mjs";
import { disableDefaultPanel, openPanelForTab } from "./panel.mjs";
import { showAiWindowOnTop } from "./window-preferences.mjs";
import { WhatsAppBrowserChannel } from "./whatsapp-web.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
disableDefaultPanel(ext).catch(() => {});
installTabRemovalLog(ext);
const vault = new PasswordVault({ ext });
const confirmations = new PasswordConfirmations({ ext });
const browserMutex = new BrowserActionMutex();
const agent = new Agent({ ext, core: CORE_URL, dev: DEV, debugTools: DEV_DEBUG, browserMutex, log: (m) => console.debug(m), mcp: { vault, confirmations, confirmPassword: (details) => confirmations.ask(details) } });
const gloap = new GloapWorker({ ext, version: agent.version, mutex: browserMutex,
  aiWorkerPaired: () => !!agent.token,
  pairAiWorker: async (code, label) => {
    if (agent.token) return { ok: true };
    const result = await agent.pair(code, label);
    if (result?.ok) await ext.storage.local.set({ gloap_auto_paired_aiworker: true });
    if (!result?.ok && !agent.token) {
      agent.lastError = result?.code === "pairing_code_expired" ? "Автоподключение AI Worker: код истёк или уже использован" : "Не удалось автоматически подключить AI Worker";
      await agent.paint();
    }
    return result;
  },
  log: (m) => console.debug(`[gloap] ${m}`) });
globalThis.__aiwAgent = agent;
confirmations.onChange = () => agent.paint();

const publishState = (state = agent.status()) => Promise.resolve(ext.runtime.sendMessage({ event: "state", state: { ...state, gloap: gloap.status() } })).catch(() => {});
agent.onChange((state) => { publishState(state); });
gloap.onChange(() => { publishState(); });

let installPairQueue = Promise.resolve();
function receiveInstallPair(msg, sender, sendResponse) {
  if (msg?.type !== "aiw_pair") return false;
  const pageOrigin = (() => { try { return new URL(sender?.url || "").origin; } catch { return ""; } })();
  if (pageOrigin !== "https://kra.name" || (sender?.origin && sender.origin !== "https://kra.name") || !isConnectPageSender(sender?.url)) return false;
  const run = installPairQueue.then(async () => {
    if (typeof msg.nonce !== "string" || typeof msg.token !== "string") return { ok: false };
    const pending = await pendingInstallNonce(ext);
    if (!pending || pending.nonce !== msg.nonce) return { ok: false, message: "Ссылка подключения устарела. Начните подключение ещё раз." };
    const result = await agent.pairWithInstall(msg.nonce, msg.token);
    if (!result?.ok) return { ok: false, message: result?.message || "Не удалось подключить браузер" };
    if (!await consumeInstallNonce(ext, msg.nonce)) return { ok: false, message: "Ссылка подключения уже использована." };
    return { ok: true, device: result.device };
  });
  installPairQueue = run.catch(() => {});
  run.then(sendResponse, () => sendResponse({ ok: false }));
  return true;
}
// Chrome/Edge installs with a known ID receive kra.name through onMessageExternal; Firefox and unknown-ID Chromium installs
// use this scoped connect-page content script, which forwards through onMessage.
ext.runtime.onMessageExternal?.addListener(receiveInstallPair);

// The recorder companion delegates AI and tenant-file requests through this paired device; provider keys never leave core.
const recorderExtensionIds = new Set(["abkhmjhfphhpkfljnibbpbgnkifejafn", "aiworker-recorder@kra.name"]);
async function recorderCoreRequest(msg, sender) {
  if (!recorderExtensionIds.has(sender?.id) || msg?.namespace !== "aiworker-recorder-core") return { ok: false, code: "not_paired" };
  await agent.load(); if (!agent.token) return { ok: false, code: "not_paired" };
  const p = msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload) ? msg.payload : {};
  const operation = String(msg.action || "");
  const routes = { transcribe: "recorder/transcribe", translate: "recorder/translate", synthesize: "recorder/synthesize", files: "recorder/files", files_read: `recorder/files/${encodeURIComponent(String(p.fileId || ""))}`, upload: "recorder/upload", videomaker_start: "recorder/videomaker/start", videomaker_chunk: "recorder/videomaker/chunk", videomaker_finish: "recorder/videomaker/finish" };
  if (!routes[operation]) return { ok: false, code: "unsupported_action" };
  const headers = { Authorization: `Bearer ${agent.token}` }, url = new URL(`${CORE_URL}/api/ext/${routes[operation]}`);
  let method = "POST", body;
  if (operation === "transcribe") {
    if (typeof p.audio !== "string" || p.audio.length > 5_600_000) return { ok: false, code: "audio_too_large" };
    const raw = atob(p.audio), bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    body = new FormData(); body.append("audio", new Blob([bytes], { type: String(p.mime || "audio/webm") }), "recorder.webm");
    if (typeof p.language === "string") body.append("language", p.language.slice(0, 12));
  } else if (operation === "translate" || operation === "synthesize") {
    if (typeof p.text !== "string" || p.text.length > (operation === "translate" ? 30_000 : 1800)) return { ok: false, code: "invalid_argument" };
    headers["Content-Type"] = "application/json"; body = JSON.stringify(p);
  } else if (operation === "files") { method = "GET"; }
  else if (operation === "files_read") {
    if (!/^[A-Za-z0-9]{40}$/.test(String(p.fileId || "")) || !Number.isSafeInteger(p.offset) || p.offset < 0) return { ok: false, code: "invalid_argument" };
    method = "GET"; url.searchParams.set("offset", String(p.offset));
  }
  else if (operation === "videomaker_start") {
    if (typeof p.name !== "string" || p.name.length > 240 || typeof p.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.sha256)
      || typeof p.upload_key !== "string" || !/^[a-f0-9]{64}$/.test(p.upload_key) || !Number.isSafeInteger(p.size_bytes) || p.size_bytes < 12 || p.size_bytes > 100 * 1024 * 1024) return { ok: false, code: "invalid_upload_metadata" };
    headers["Content-Type"] = "application/json"; body = JSON.stringify(p);
  } else if (operation === "videomaker_chunk") {
    if (!Number.isSafeInteger(p.upload_id) || p.upload_id < 1 || !Number.isSafeInteger(p.index) || p.index < 0 || typeof p.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.sha256) || typeof p.chunk_base64 !== "string" || p.chunk_base64.length > 1_400_000) return { ok: false, code: "invalid_video_chunk" };
    headers["Content-Type"] = "application/json"; body = JSON.stringify(p);
  } else if (operation === "videomaker_finish") {
    if (!Number.isSafeInteger(p.upload_id) || p.upload_id < 1) return { ok: false, code: "invalid_upload_id" };
    headers["Content-Type"] = "application/json"; body = JSON.stringify(p);
  }
  else {
    if (typeof p.file_base64 !== "string" || p.file_base64.length > 11_000_000 || typeof p.name !== "string") return { ok: false, code: "file_too_large" };
    const raw = atob(p.file_base64), bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    body = new FormData(); body.append("file", new Blob([bytes], { type: String(p.mime || "video/mp4") }), p.name.slice(0, 200));
    body.append("name", p.name.slice(0, 200));
  }
  try {
    const response = await fetch(url, { method, headers, ...(body ? { body } : {}) });
    if (operation === "synthesize" && response.ok) {
      const result = await response.json();
      if (typeof result.audio_base64 !== "string" || result.audio_base64.length > 8_000_000) return { ok: false, code: "audio_response_too_large" };
      return { ok: true, result };
    }
    const result = await response.json().catch(() => ({}));
    return response.ok ? { ok: true, result } : { ok: false, status: response.status, code: result.error || result.code || "core_request_failed", message: result.message || result.error || "AI Worker request failed" };
  } catch (error) { return { ok: false, code: "core_unavailable", message: String(error?.message || error).slice(0, 240) }; }
}
ext.runtime.onMessageExternal?.addListener((msg, sender, sendResponse) => {
  if (msg?.namespace !== "aiworker-recorder-core") return false;
  recorderCoreRequest(msg, sender).then(sendResponse, (error) => sendResponse({ ok: false, code: "core_request_failed", message: String(error?.message || error).slice(0, 240) }));
  return true;
});
const whatsappChannel = new WhatsAppBrowserChannel({ ext, agent, core: CORE_URL });

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "aiw_pair") return receiveInstallPair(msg, sender, sendResponse);
  if (sender?.id && sender.id !== ext.runtime.id) return false;
  if (!msg || typeof msg.cmd !== "string") return false;
  agent.ownerOperations++;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, message: `${e?.message || e}`, code: e?.code || "error" }))
    .finally(() => { agent.ownerOperations = Math.max(0, agent.ownerOperations - 1); agent.paint(); });
  return true;
});

ext.notifications?.onClicked?.addListener(async (notificationId) => {
  // Firefox has no notification buttons: a click on the support request opens the panel page where it is approved
  if (/^support-request:\d+$/.test(String(notificationId))) {
    await Promise.resolve(ext.tabs.create({ url: "https://kra.name/app/panel/browsers" })).catch(() => {});
    return;
  }
  const match = /^task-human-(\d+)$/.exec(String(notificationId));
  if (!match) return;
  const prompt = agent.humanPrompt(null, Number(match[1]));
  if (!prompt) return;
  const tab = Number.isInteger(prompt.tab_id) ? await Promise.resolve(ext.tabs.get(prompt.tab_id)).catch(() => null) : null;
  if (tab?.id != null) {
    if (await showAiWindowOnTop(ext)) {
      await Promise.resolve(ext.tabs.update(tab.id, { active: true })).catch(() => {});
      if (tab.windowId != null) await Promise.resolve(ext.windows?.update?.(tab.windowId, { focused: true })).catch(() => {});
    }
    await openPanelForTab(ext, tab.id).catch(() => {});
  }
});
ext.notifications?.onButtonClicked?.addListener(async (notificationId, buttonIndex) => {
  const match = /^support-request:(\d+)$/.exec(String(notificationId));
  if (!match) return;
  await agent.load();
  try {
    const result = await agent.mcp.respondSupportRequest(Number(match[1]), buttonIndex === 0);
    if (result?.error) await ext.notifications?.create?.(`support-request-result:${match[1]}`, { type: "basic", iconUrl: "icons/icon-128.png",
      title: "Запрос поддержки", message: result.message || "Запрос уже истёк или недоступен." });
  } catch (error) { console.debug(`support request response failed: ${error?.message || error}`); }
});
const isExtensionPage = (sender) => sender?.id === ext.runtime.id && typeof sender.url === "string" && sender.url.startsWith(ext.runtime.getURL(""));
const isGloapConsentPage = (sender) => {
  if (!isExtensionPage(sender)) return false;
  try { return ["/popup.html", "/options.html"].includes(new URL(sender.url).pathname); } catch { return false; }
};
async function handle(msg, sender) {
  await Promise.all([agent.load(), gloap.load()]);
  switch (msg.cmd) {
    case "task_human_state":
      if (!isExtensionPage(sender) || !sender.url.endsWith("/chat.html")) return { ok: false };
      return { ok: true, prompt: agent.humanPrompt(msg.tab_id ?? null, msg.run_id ?? null) };
    case "task_human_answer":
      if (!isExtensionPage(sender) || !sender.url.endsWith("/chat.html")) return { ok: false };
      return agent.answerHuman({ action: msg.action, value: msg.value }, msg.run_id);
    case "mcp_owner_turn_state": {
      if (!isExtensionPage(sender) || !["/owner-turn.html", "/chat.html"].some((path) => sender.url.endsWith(path))) return { ok: false };
      const turns = (await ext.storage.local.get("mcp_owner_turns")).mcp_owner_turns || {};
      const panelTab = Number.isInteger(sender.tab?.id) ? sender.tab.id : (await Promise.resolve(ext.tabs.query({ active: true, currentWindow: true }).catch(() => [])))[0]?.id;
      const request = Object.values(turns).filter((turn) => Number.isInteger(panelTab) ? turn.tab_id === panelTab : true).sort((a, b) => b.created_at - a.created_at)[0] || null;
      return { ok: true, request };
    }
    case "owner_turn_state": {
      if (!isExtensionPage(sender) || !sender.url.endsWith("/owner-turn.html")) return { ok: false };
      const [active] = await Promise.resolve(ext.tabs.query({ active: true, currentWindow: true }).catch(() => []));
      const tabId = active?.id;
      const turns = (await ext.storage.local.get("mcp_owner_turns")).mcp_owner_turns || {};
      const mcp = Object.values(turns).filter((turn) => Number(turn.tab_id) === Number(tabId)).sort((a, b) => b.created_at - a.created_at)[0];
      if (mcp) return { ok: true, request: { ...mcp, source: "mcp", text: `Ваш ход: ${mcp.text}` } };
      const handoff = agent.status(tabId).owner_handoff;
      if (handoff) return { ok: true, request: { ...handoff, source: "registration", text: `Завершите регистрацию на ${handoff.site}. ${handoff.owner_actions?.join("; ") || "Войдите или подтвердите действие на странице."}` } };
      const prompt = agent.humanPrompt(tabId);
      if (prompt && prompt.expect === "done") return { ok: true, request: { ...prompt, source: "task", text: prompt.message } };
      return { ok: true, request: null };
    }
    case "owner_turn_answer": {
      if (!isExtensionPage(sender) || !sender.url.endsWith("/owner-turn.html")) return { ok: false };
      const [active] = await Promise.resolve(ext.tabs.query({ active: true, currentWindow: true }).catch(() => []));
      const result = agent.answerOwnerTurn(msg.request || {}, msg.text, active?.id ?? null);
      if (result.ok) await agent.paint();
      return result;
    }
    case "mcp_owner_turn_answer": {
      const panel = isExtensionPage(sender) && ["/owner-turn.html", "/chat.html"].some((path) => sender.url.endsWith(path));
      const overlay = sender?.id === ext.runtime.id && Number.isInteger(sender.tab?.id);
      if (!panel && !overlay) return { ok: false };
      const panelTab = panel ? (await Promise.resolve(ext.tabs.query({ active: true, currentWindow: true }).catch(() => [])))[0]?.id : sender.tab?.id;
      if (!Number.isInteger(panelTab)) return { ok: false };
      const note = msg.owner_turn && typeof msg.owner_turn === "object" ? msg.owner_turn : null;
      if (note && sensitiveHumanText(`${note.text ?? ""}`))
        return { ok: false, message: "Пароли, данные карты и коды вводите только на странице; не отправляйте их в этом ответе." };
      const ok = agent.mcp.answerOwnerTurn(msg.operation_id, msg.nonce, msg.result, panelTab, note);
      if (ok) await agent.paint();
      return { ok };
    }
    case "task_human_chat":
      if (!isExtensionPage(sender) || !sender.url.endsWith("/chat.html")) return { ok: false };
      return await agent.humanChat(msg.text, msg.run_id);
    case "status": {
      agent.noteBrowserSeen().catch(() => {});
      return { ok: true, state: { ...await agent.popupOpened(), ...(msg.tab_id != null ? { owner_handoff: agent.status(msg.tab_id).owner_handoff } : {}), gloap: gloap.status() }, password_confirmations: confirmations.pending() };
    }
    case "pairings_status": return isExtensionPage(sender) ? { ok: true, ai_worker: agent.status(), gloap: gloap.status() } : { ok: false };
    case "pair": { const r = await agent.pair(msg.code, msg.name); if (r.ok) { const pending = await pendingInstallNonce(ext); if (pending) await consumeInstallNonce(ext, pending.nonce); } return { ...r, state: agent.status() }; }
    case "connect_install": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      if (agent.token) return { ok: false, message: "Этот браузер уже подключён." };
      const pending = await createInstallNonce(ext);
      const url = connectPageUrl({ nonce: pending.nonce, browser: agent.browser, version: agent.version, lang: uiLanguage(ext) });
      await ext.tabs.create({ url, active: true });
      return { ok: true };
    }
    case "stop": await agent.abort("остановлен в браузере"); return { ok: true, state: agent.status() };
    case "owner_handoff": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const ok = agent.resolveOwnerHandoff(msg.action === "done" ? "done" : (msg.action === "skip" ? "skip" : ""), msg.run_id, msg.tab_id);
      return { ok, state: agent.status(), ...(ok ? {} : { message: "Сейчас нет ожидающей регистрации." }) };
    }
    case "mcp_stop":
      // Stopping only ever takes control away from the AI: the on-page badge «Остановить» (a trusted click in the session tab) must keep working.
      if (!isExtensionPage(sender) && !(sender?.id === ext.runtime.id && sender?.tab?.id != null)) return { ok: false, message: "Действие доступно только в окне расширения." };
      if (msg.session_id) await agent.mcp.stopSession(`${msg.session_id}`, "the owner pressed «Остановить»");
      else await agent.mcp.stop("the owner pressed «Остановить»");
      return { ok: true, state: agent.status() };
    // AW-47/48: the owner hands his tab over to his AI / takes it back (popup only)
    case "mcp_handover": try {
      if (!isExtensionPage(sender)) return { ok: false, message: "Передача вкладки доступна только из окна расширения." };
      const p = await agent.mcp.offer(Number(msg.tabId), Number.isInteger(msg.minutes) ? msg.minutes : null);
      if (isExtensionPage(sender)) {
        const tab = await Promise.resolve(ext.tabs.get(Number(msg.tabId))).catch(() => null);
        if (tab?.id != null) await openPanelForTab(ext, tab.id).catch(() => {});
      }
      // AW-54: the entry node not updated yet dropped the chosen duration — the core took this browser's default
      return { ok: true, state: agent.status(), ...(p?.mismatch ? { note: `Узел подключения ещё не обновлён: срок — ${p.mismatch.got} мин (по умолчанию для этого браузера), а не ${p.mismatch.asked}.` } : {}) };
    } catch (e) { return { ok: false, message: handoverMessage(e), state: agent.status() }; }
    case "extension_chat": {
      if (!isExtensionPage(sender) || !sender.url.endsWith("/chat.html")) return { ok: false, message: "Действие доступно только в чате расширения." };
      if (!agent.token) return { ok: false, code: "not_paired", message: "Сначала подключите расширение к аккаунту AI Worker." };
      const path = ["chat", "chat/turn", "chat/wrong-report", "chat/wrong-report/followup", "voice/transcribe", "handover-chat"].includes(msg.path) ? msg.path : "chat";
      const headers = { Authorization: `Bearer ${agent.token}` };
      let body, method = ["chat", "handover-chat"].includes(path) ? "GET" : "POST";
      if (path === "voice/transcribe") {
        if (typeof msg.audio !== "string" || msg.audio.length > 5600000) return { ok: false, message: "Запись слишком большая. Запишите короткое сообщение." };
        const binary = atob(msg.audio), bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        body = new FormData();
        body.append("audio", new Blob([bytes], { type: String(msg.mime || "audio/webm") }), "voice.webm");
        if (["ru", "uk", "en"].includes(msg.data?.language)) body.append("language", msg.data.language);
      }
      else if (path === "handover-chat" && msg.method === "POST") {
        method = "POST"; body = new FormData();
        for (const key of ["handover_id", "text", "client_message_id"]) if (typeof msg.data?.[key] === "string") body.append(key, msg.data[key]);
        if (msg.data?.metadata && typeof msg.data.metadata === "object") body.append("metadata", JSON.stringify(msg.data.metadata));
        let totalBytes = 0;
        for (const file of Array.isArray(msg.data?.attachments) ? msg.data.attachments.slice(0, 5) : []) {
          if (typeof file?.data !== "string" || file.data.length > 5600000) return { ok: false, message: "Файл слишком большой. Выберите файл до 4 МБ." };
          const binary = atob(file.data), bytes = new Uint8Array(binary.length); totalBytes += bytes.length;
          if (totalBytes > 12582912) return { ok: false, message: "Общий размер вложений больше 12 МБ." };
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          body.append("attachments[]", new Blob([bytes], { type: String(file.mime || "application/octet-stream") }), String(file.name || "attachment").slice(0, 160));
        }
      }
      else if (["chat/turn", "chat/wrong-report", "chat/wrong-report/followup"].includes(path)) {
        headers["Content-Type"] = "application/json";
        if (path === "chat/turn" && /^[a-z0-9-]{8,80}$/i.test(String(msg.data?.request_id || ""))) headers["X-Request-Id"] = String(msg.data.request_id);
        body = JSON.stringify(msg.data || {});
      }
      const url = new URL(`${CORE_URL}/api/ext/${path}`);
      if (path === "chat" && /^[a-z0-9.-]{1,253}$/i.test(String(msg.data?.host || ""))) url.searchParams.set("host", String(msg.data.host).toLowerCase());
      if (path === "handover-chat" && method === "GET") for (const key of ["handover_id", "after_id", "mark_seen"]) if (msg.data?.[key] != null) url.searchParams.set(key, String(msg.data[key]));
      return await requestExtensionCore(fetch, url, { method, headers, ...(body ? { body } : {}) }, uiLanguage());
    }
    // AW-54: «Продлить» (the popup or the label on the page) and this browser's default duration
    // «Пауза» / «Продолжить» (owner, 24.10.2026): the badge on the page or the popup
    case "mcp_pause": try { await agent.mcp.pauseSession(msg.session_id || null, typeof msg.on === "boolean" ? msg.on : null); return { ok: true, state: agent.status() }; } catch (e) { return { ok: false, message: `${e?.message || e}`, state: agent.status() }; }
    case "mcp_extend": try { await agent.mcp.extend(Number.isInteger(msg.minutes) ? msg.minutes : null, msg.session_id || null); return { ok: true, state: agent.status() }; } catch (e) { return { ok: false, message: handoverMessage(e), state: agent.status() }; }
    case "mcp_session_cap": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только на странице расширения." };
      try { const result = await agent.mcp.setSessionCap(msg.cap); return { ok: true, ...result, state: agent.status() }; }
      catch (e) { return { ok: false, message: `${e?.message || e}`, state: agent.status() }; }
    }
    case "mcp_settings": try { const r = await agent.mcp.settings(Number.isInteger(msg.minutes) ? msg.minutes : null); return { ok: !!r?.default_minutes, settings: r, message: r?.message, state: agent.status() }; }
      catch (e) { return { ok: false, settings: await agent.mcp.cachedSettings(), message: handoverMessage(e), state: agent.status() }; }
    case "mcp_revoke": if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." }; await agent.mcp.revoke(`${msg.id || ""}`, "revoked_by_owner"); return { ok: true, state: agent.status() };
    case "password_confirm_get": {
      if (!confirmations.isConfirmPage(sender)) return { ok: false };
      const request = confirmations.get(msg.nonce, sender); return request ? { ok: true, request } : { ok: false, expired: true };
    }
    case "password_confirm_open": {
      if (!isExtensionPage(sender)) return { ok: false };
      return { ok: await confirmations.open(`${msg.nonce || ""}`) };
    }
    case "password_confirm_response": {
      if (!confirmations.isConfirmPage(sender)) return { ok: false };
      return { ok: confirmations.respond(msg, sender) };
    }
    case "vault_status":
    case "vault_activity":
    case "vault_create":
    case "vault_unlock":
    case "vault_lock":
    case "vault_list":
    case "vault_save_settings":
    case "vault_profile_create":
    case "vault_profile_rename":
    case "vault_profile_delete":
    case "vault_entry_delete":
    case "vault_reveal":
    case "vault_change_passphrase":
    case "vault_set_protection":
    case "vault_export":
    case "vault_import": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только на странице расширения." };
      return vaultCommand(msg);
    }
    case "vault_entry_store": {
      let page, core;
      try { page = new URL(sender?.url || ""); core = new URL(CORE_URL); } catch { return { ok: false, message: "Страница подключения браузера не подтверждена." }; }
      if (sender?.id !== ext.runtime.id || page.origin !== core.origin || !["/panel/specialists", "/app/panel/specialists"].includes(page.pathname.replace(/\/$/, "")))
        return { ok: false, message: "Страница подключения браузера не подтверждена." };
      const origin = typeof msg.origin === "string" ? msg.origin : "";
      const account = typeof msg.account === "string" ? msg.account : "";
      const label = typeof msg.label === "string" ? msg.label : "";
      const secret = typeof msg.secret === "string" ? msg.secret : "";
      try {
        const saved = await vault.createEntry({ origin, account, label, secret });
        return { ok: true, credential_ref: saved.entry.credential_ref };
      } catch (e) {
        return { ok: false, code: e?.code || "vault_error" };
      }
    }
    case "forget": { const ok = await agent.forget(""); return { ok, message: ok ? "" : agent.lastError, state: agent.status() }; }
    case "gloap_pair": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const result = await gloap.pair(msg.code);
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_pair_connect": {
      if (!isGloapConsentPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const staged = await gloap.pair(msg.code, { silent: true });
      if (!staged.ok) return { ...staged, state: { ...agent.status(), gloap: gloap.status() } };
      // Request browser permissions later, for one concrete task site, from its popup click.
      const result = await gloap.confirmPairing();
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_pair_confirm": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const result = await gloap.confirmPairing();
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_pair_cancel": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const result = await gloap.cancelPairing();
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_unpair": {
      if (!isExtensionPage(sender)) return { ok: false, message: "Действие доступно только в окне расширения." };
      const result = await gloap.unpair();
      if (result?.ok) {
        const marker = await ext.storage.local.get("gloap_auto_paired_aiworker").catch(() => ({}));
        if (marker?.gloap_auto_paired_aiworker) {
          const disconnected = await agent.forget("");
          await ext.storage.local.remove("gloap_auto_paired_aiworker");
          if (!disconnected) return { ok: false, message: agent.lastError || "Не удалось отключить kra.name.", state: { ...agent.status(), gloap: gloap.status() } };
        }
      }
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_permissions": {
      if (!isExtensionPage(sender)) return { ok: false };
      const changed = await gloap.permissionsChanged();
      return { ok: changed, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "gloap_clear_denials": if (!isGloapConsentPage(sender)) return { ok: false }; return await gloap.clearOwnerDenials();
    case "gloap_host_decision": {
      if (!isGloapConsentPage(sender)) return { ok: false, message: "Решение доступно только в окне расширения." };
      const result = msg.action === "approve" ? await gloap.approveHost(msg.host)
        : msg.action === "deny" ? await gloap.denyHost(msg.host)
        : msg.action === "remove" ? await gloap.removeHost(msg.host) : { ok: false, code: "invalid_action" };
      return { ...result, state: { ...agent.status(), gloap: gloap.status() } };
    }
    case "permissions": return { ok: true, state: await agent.permissionsChanged() };
    case "reconnect": agent.attempt = 0; await agent.connect({ refresh: true }); return { ok: true, state: agent.status() };
    default: return { ok: false, message: "неизвестная команда" };
  }
}

async function vaultCommand(msg) {
  switch (msg.cmd) {
    case "vault_status": return { ok: true, summary: await vault.status() };
    case "vault_activity": await vault.touch(); return { ok: true };
    case "vault_create": return { ok: true, summary: await vault.create(msg.passphrase) };
    case "vault_unlock": return { ok: true, summary: await vault.unlock(msg.passphrase) };
    case "vault_lock": return { ok: true, summary: await vault.lock() };
    case "vault_list": return { ok: true, profiles: await vault.listAll(), summary: await vault.summary() };
    case "vault_save_settings": return { ok: true, summary: await vault.saveSettings(msg.settings || {}) };
    case "vault_profile_create": return { ok: true, summary: await vault.createProfile(msg.name) };
    case "vault_profile_rename": return { ok: true, summary: await vault.renameProfile(msg.id, msg.name) };
    case "vault_profile_delete": return { ok: true, summary: await vault.deleteProfile(msg.id) };
    case "vault_entry_delete": return { ok: true, summary: await vault.deleteEntry(msg.profile_id, msg.entry_id) };
    case "vault_reveal": return { ok: true, ...await vault.reveal(msg.entry_id, msg.passphrase) };
    case "vault_change_passphrase": return { ok: true, summary: await vault.changePassphrase(msg.old_passphrase, msg.new_passphrase) };
    case "vault_set_protection": return { ok: true, summary: await vault.setProtection(msg.protection, msg.passphrase, msg.confirmation) };
    case "vault_export": return { ok: true, envelope: await vault.exportEncrypted() };
    case "vault_import": return { ok: true, summary: await vault.importEncrypted(msg.envelope, msg.passphrase) };
    default: return { ok: false, message: "неизвестная команда" };
  }
}

function handoverMessage(e) {
  if (e?.status === 400 && e?.body?.code === "bad_method") return "Узел подключения ещё не обновлён — передача вкладки заработает после его обновления.";
  if (e?.status === 0) return "Нет связи с сервером — попробуйте ещё раз.";
  return e?.body?.message || `${e?.message || e}`.replace(/^mcp_handover → \d+ /, "");
}

ext.permissions?.onAdded?.addListener(() => { agent.permissionsChanged().catch(() => {}); });
installReconnectWatchdog(ext, agent, gloap);
async function pollHandoverChatNotifications() {
  if (!agent.token) return;
  await agent.mcp.load().catch(() => {});
  const chats = { ...(agent.mcp.handoverChats || {}) };
  for (const item of agent.mcp.pending()) if (Number.isInteger(item.tab)) chats[String(item.tab)] = item.id;
  for (const [tabKey, handoverId] of Object.entries(chats).slice(0, 20)) {
    const tabId = Number(tabKey); if (!Number.isInteger(tabId) || !/^[a-f0-9-]{36}$/i.test(String(handoverId))) continue;
    const tab = await Promise.resolve(ext.tabs.get(tabId)).catch(() => null); if (!tab) continue;
    try {
      const key = "handover_chat_notified_" + handoverId, stored = await ext.storage.local.get(key).catch(() => ({})), last = Number(stored?.[key] || 0);
      const url = new URL(CORE_URL.replace(/\/+$/, "") + "/api/ext/handover-chat"); url.searchParams.set("handover_id", handoverId); url.searchParams.set("after_id", String(last));
      const response = await requestExtensionCore(fetch, url.href, { method: "GET", headers: { Authorization: "Bearer " + agent.token } }, uiLanguage(ext));
      if (!response.ok) continue;
      const data = response.result || {};
      const assistantMessages = (Array.isArray(data.messages) ? data.messages : []).filter((message) => message.sender === "assistant").sort((a, b) => Number(a.id) - Number(b.id));
      const fresh = assistantMessages.filter((message) => Number(message.id) > last);
      const action = ext.action || ext.browserAction;
      if (Number(data.unread_count) > 0) {
        await Promise.resolve(action?.setBadgeText?.({ text: String(Math.min(99, Number(data.unread_count))), tabId })).catch(() => {});
        await Promise.resolve(action?.setBadgeBackgroundColor?.({ color: "#315bd6", tabId })).catch(() => {});
      } else await Promise.resolve(action?.setBadgeText?.({ text: "", tabId })).catch(() => {});
      if (fresh.length && Number(data.unread_count) > 0) {
        const message = fresh.at(-1);
        await Promise.resolve(ext.notifications?.create?.("handover-chat-" + String(handoverId).slice(0, 8), { type: "basic", iconUrl: ext.runtime.getURL("icons/icon-128.png"),
          title: data.title || data.host || ext.i18n?.getMessage?.("handover_notification_title") || "AI Worker",
          message: String(message.text || ext.i18n?.getMessage?.("handover_notification_new") || "New message from AI").slice(0, 200), priority: 1 })).catch(() => {});
      }
      if (assistantMessages.length) await ext.storage.local.set({ [key]: Number(assistantMessages.at(-1).id) }).catch(() => {});
    } catch { /* a disconnected core is retried by the next alarm */ }
  }
}
ext.alarms?.onAlarm?.addListener((a) => {
  if (a.name === "aiw-vault-idle") vault.expire().catch(() => {});
  if (a.name === "aiw-handover-chat") pollHandoverChatNotifications().catch(() => {});
  whatsappChannel.onAlarm(a);
});
const noteBrowserSeen = () => agent.noteBrowserSeen().catch(() => {});
ext.tabs?.onActivated?.addListener(noteBrowserSeen);
ext.tabs?.onCreated?.addListener(noteBrowserSeen);
ext.tabs?.onUpdated?.addListener((_id, change) => { if (change?.status === "complete") noteBrowserSeen(); });
// A fresh install opens an explanatory connection page. The owner signs in and explicitly confirms the browser there.
ext.runtime.onInstalled?.addListener((d) => {
  agent.tick().catch(() => {});
  if (d?.reason === "install" && !DEV) agent.load().then(async () => {
    if (agent.token) return;
    const pending = await createInstallNonce(ext);
    const url = connectPageUrl({ nonce: pending.nonce, browser: agent.browser, version: agent.version, lang: uiLanguage(ext) });
    await ext.tabs?.create?.({ url, active: true });
  }).catch((e) => console.warn("[aiw] install connect page", `${e?.message || e}`));
});
Promise.resolve(ext.alarms?.create?.("aiw-vault-idle", { periodInMinutes: 1 })).catch(() => {});
Promise.resolve(ext.alarms?.create?.("aiw-handover-chat", { periodInMinutes: 1 })).catch(() => {});
whatsappChannel.start();

agent.start().then(async () => {
  if (DEV && DEV_PAIR && !agent.token) await agent.pair(DEV_PAIR, "");
  whatsappChannel.tick().catch(() => {});
  pollHandoverChatNotifications().catch(() => {});
  await gloap.start();
}).catch((e) => console.warn("[aiw] start", e));
