// The service worker of the extension (ADR 098, stage 5): one Agent (agent.mjs) for the whole browser. The listeners are
// registered at the top level, synchronously — a MV3 worker is started again by an event and must see them at once.
// The node's ping every 25 s keeps the worker alive while connected (Chrome 116+); the alarm wakes it to reconnect after
// the browser stopped it. The popup talks to it with runtime.sendMessage ({cmd}) and listens to {event: "state"}.

import { Agent } from "./agent.mjs";
import { CORE_URL, DEV, DEV_PAIR } from "./config.mjs";
import { PasswordVault } from "./password-vault.mjs";
import { PasswordConfirmations } from "./password-confirmation.mjs";
import { installReconnectWatchdog } from "./lifecycle.mjs";
import { consumeInstallNonce, createInstallNonce, connectPageUrl, isConnectPageSender, pendingInstallNonce, uiLanguage } from "./install-pairing.mjs";

const ext = globalThis.browser ?? globalThis.chrome;
const vault = new PasswordVault({ ext });
const confirmations = new PasswordConfirmations({ ext });
const agent = new Agent({ ext, core: CORE_URL, dev: DEV, log: (m) => console.debug(m), mcp: { vault, confirmations, confirmPassword: (details) => confirmations.ask(details) } });
globalThis.__aiwAgent = agent;
confirmations.onChange = () => agent.paint();

agent.onChange((state) => { Promise.resolve(ext.runtime.sendMessage({ event: "state", state })).catch(() => {}); });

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
// Chrome/Edge receive kra.name through onMessageExternal; Firefox's scoped content script forwards through onMessage.
ext.runtime.onMessageExternal?.addListener(receiveInstallPair);

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "aiw_pair") return receiveInstallPair(msg, sender, sendResponse);
  if (sender?.id && sender.id !== ext.runtime.id) return false;
  if (!msg || typeof msg.cmd !== "string") return false;
  agent.ownerOperations++;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, message: `${e?.message || e}`, code: e?.code || "error" }))
    .finally(() => { agent.ownerOperations = Math.max(0, agent.ownerOperations - 1); agent.paint(); });
  return true;
});

const isExtensionPage = (sender) => sender?.id === ext.runtime.id && typeof sender.url === "string" && sender.url.startsWith(ext.runtime.getURL(""));
async function handle(msg, sender) {
  await agent.load();
  switch (msg.cmd) {
    case "status": {
      agent.noteBrowserSeen().catch(() => {});
      return { ok: true, state: await agent.popupOpened(), password_confirmations: confirmations.pending() };
    }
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
      const ok = agent.resolveOwnerHandoff(msg.action === "done" ? "done" : (msg.action === "skip" ? "skip" : ""));
      return { ok, state: agent.status(), ...(ok ? {} : { message: "Сейчас нет ожидающей регистрации." }) };
    }
    case "mcp_stop":
      if (msg.session_id) await agent.mcp.stopSession(`${msg.session_id}`, "the owner pressed «Остановить»");
      else await agent.mcp.stop("the owner pressed «Остановить»");
      return { ok: true, state: agent.status() };
    // AW-47/48: the owner hands his tab over to his AI / takes it back (popup only)
    case "mcp_handover": try {
      const p = await agent.mcp.offer(Number(msg.tabId), Number.isInteger(msg.minutes) ? msg.minutes : null);
      // AW-54: the entry node not updated yet dropped the chosen duration — the core took this browser's default
      return { ok: true, state: agent.status(), ...(p?.mismatch ? { note: `Узел подключения ещё не обновлён: срок — ${p.mismatch.got} мин (по умолчанию для этого браузера), а не ${p.mismatch.asked}.` } : {}) };
    } catch (e) { return { ok: false, message: handoverMessage(e), state: agent.status() }; }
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
    case "mcp_revoke": await agent.mcp.revoke(`${msg.id || ""}`, "revoked_by_owner"); return { ok: true, state: agent.status() };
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
      try { page = new URL(sender?.url || ""); core = new URL(CORE_URL); } catch { return { ok: false, message: "Откройте подключение из панели AI Worker." }; }
      if (sender?.id !== ext.runtime.id || page.origin !== core.origin || !["/panel/specialists", "/app/panel/specialists"].includes(page.pathname.replace(/\/$/, "")))
        return { ok: false, message: "Откройте подключение из панели AI Worker." };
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
installReconnectWatchdog(ext, agent);
ext.alarms?.onAlarm?.addListener((a) => { if (a.name === "aiw-vault-idle") vault.expire().catch(() => {}); });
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

agent.start().then(() => { if (DEV && DEV_PAIR && !agent.token) return agent.pair(DEV_PAIR, ""); }).catch((e) => console.warn("[aiw] start", e));
