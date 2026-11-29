/** Use Firefox's promise API and Chrome's callback API without passing an unsupported callback to Firefox. */
export function sendRuntimeMessage(runtime, message, promiseApi = false) {
  if (promiseApi) return Promise.resolve().then(() => runtime.sendMessage(message));
  return new Promise((resolve, reject) => {
    try {
      runtime.sendMessage(message, (result) => {
        const error = runtime.lastError;
        if (error) reject(new Error(error.message)); else resolve(result);
      });
    } catch (error) { reject(error); }
  });
}

export async function extensionChatRequest(sendMessage, path, data = {}, audio = null, mime = "audio/webm") {
  const result = await sendMessage({ cmd: "extension_chat", path, data, ...(audio ? { audio, mime } : {}) });
  if (!result?.ok) throw new Error(result?.message || "Ошибка чата");
  return result.result;
}

export async function handoverChatRequest(sendMessage, method, data = {}) {
  const result = await sendMessage({ cmd: "extension_chat", path: "handover-chat", method: method === "POST" ? "POST" : "GET", data });
  if (!result?.ok) throw new Error(result?.message || "Не удалось связаться с чатом переданной вкладки");
  return result.result;
}

/** Convert transport failures into safe diagnostics; browser fetch TypeErrors usually mean permissions/CORS/network. */
export async function requestExtensionCore(fetcher, url, options = {}, language = "ru") {
  let response;
  try { response = await fetcher(url, options); }
  catch (error) {
    let host = "сервер AI Worker";
    try { host = new URL(url).host || host; } catch { }
    const reason = String(error?.message || "сетевая ошибка").slice(0, 180);
    const messages = {
      ru: `Не удалось связаться с AI Worker (${host}): запрос не дошёл до сервера. Проверьте интернет и разрешение расширения для kra.name, затем нажмите «Повторить». Подробность браузера: ${reason}`,
      uk: `Не вдалося зв’язатися з AI Worker (${host}): запит не дійшов до сервера. Перевірте інтернет і дозвіл розширення для kra.name, потім натисніть «Повторити». Деталі браузера: ${reason}`,
      en: `Could not reach AI Worker (${host}); the request did not reach the server. Check your internet connection and the extension's permission for kra.name, then select “Retry”. Browser detail: ${reason}`,
    };
    return { ok: false, code: "network_error", message: messages[language] || messages.en };
  }
  const result = await response.json().catch(() => ({}));
  if (response.ok) return { ok: true, result };
  const status = Number(response.status || 0);
  const messages = {
    ru: { auth: "AI Worker отклонил подключение расширения. Подключите расширение к аккаунту заново в настройках AI Worker и повторите запрос.", missing: "AI Worker не нашёл адрес чата. Обновите расширение и подключитесь к аккаунту заново." },
    uk: { auth: "AI Worker відхилив підключення розширення. Підключіть розширення до облікового запису знову в налаштуваннях AI Worker і повторіть запит.", missing: "AI Worker не знайшов адресу чату. Оновіть розширення та підключіть його до облікового запису знову." },
    en: { auth: "AI Worker rejected the extension connection. Pair the extension with your account again in AI Worker settings, then retry.", missing: "AI Worker could not find the chat endpoint. Update the extension and pair it with your account again." },
  };
  const localized = messages[language] || messages.en;
  const message = status === 401 || status === 403 ? localized.auth : status === 404
    ? localized.missing : String(result.message || result.error || `AI Worker returned HTTP ${status || "?"}.`);
  return { ok: false, status, code: status === 401 || status === 403 ? "auth_error" : "http_error", message, result };
}

export async function offerCurrentTab(sendMessage, tabId, minutes) {
  if (!Number.isInteger(tabId) || tabId < 0 || ![10, 30, 60, 120, 240, 1440].includes(minutes)) throw new Error("handover_confirmation_required");
  const result = await sendMessage({ cmd: "mcp_handover", tabId, minutes });
  if (!result?.ok) throw new Error(result?.message || "Не удалось передать вкладку");
  return result;
}

/** Dispatch the popup handover to the background before opening the panel (Edge closes the popup). */
export function handoverThenOpenPanel(sendHandover, openPanel) {
  let request;
  try { request = Promise.resolve(sendHandover()); } catch (error) { request = Promise.reject(error); }
  try { openPanel?.(); } catch { /* panel opening must not cancel the durable handover request */ }
  return request;
}

export async function endTabControl(sendMessage, { handoverId = null, sessionId = null } = {}) {
  let result;
  if (sessionId) result = await sendMessage({ cmd: "mcp_stop", session_id: sessionId });
  else if (handoverId) result = await sendMessage({ cmd: "mcp_revoke", id: handoverId });
  else throw new Error("handover_not_found");
  if (!result?.ok) throw new Error(result?.message || (sessionId ? "Не удалось отключить ИИ" : "Не удалось вернуть вкладку"));
  return result;
}

export async function audioBlobBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}
