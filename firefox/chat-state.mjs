export function extensionChatState({ paired, handovers = [], sessions = [], currentTabId = null, session = null }) {
  if (!paired) return { mode: "unpaired", labelKey: "chat_status_unpaired" };
  const active = sessions.find((item) => item?.attached && Number(item.tab_id) === Number(currentTabId));
  if (active) return { mode: "active", labelKey: "chat_status_active", session_id: active.session_id };
  const handover = currentTabId == null ? null : handovers.find((item) => {
    const tabId = item?.tab_id ?? item?.tab;
    return tabId != null && Number(tabId) === Number(currentTabId);
  });
  if (handover) return { mode: "handover_pending", labelKey: "chat_status_handover_pending", handover_id: handover.id || null };
  return { mode: "detached", labelKey: "chat_status_detached", session_id: session?.session_id || null };
}

/** The panel's transport line describes the Agent connection, independently of tab handover state. */
export function agentConnectionState({ paired, conn, error = "", transport_snapshot: transport = null } = {}) {
  if (!paired) return { connected: false, labelKey: "chat_connection_unpaired", reason: error || "" };
  if (conn === "connected") return { connected: true, labelKey: "chat_connection_connected", reason: "" };
  if (conn === "connecting") return { connected: false, labelKey: "chat_connection_connecting", reason: "" };
  return { connected: false, labelKey: "chat_connection_offline", reason: error || transport?.last_error || "нет ответа сервера" };
}

export function chatActionsForState(state) {
  return {
    showHandover: state.mode === "detached",
    showReturn: state.mode === "handover_pending" || state.mode === "active",
    showDuration: state.mode === "detached",
  };
}

export function personaPickerState(personas, loadError = "") {
  const choices = Array.isArray(personas) ? personas : [];
  return { visible: choices.length > 1, choices, loadError: String(loadError || "") };
}

export function safeChatMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter((item) => item && ["user", "assistant"].includes(item.role))
    .slice(-100).map(({ role, text, at }) => ({ role, text: String(text || ""), at: String(at || "") }));
}

export function retryChatTurn(turn, action, text, requestId) {
  return () => turn(action, text, requestId);
}

/** Load paired state first so the chat can render the correct disabled state even when chat API access is unavailable. */
export async function loadInitialChatState({ getAgent, getChat, setExtensionState, setApiState, render }) {
  const agent = await getAgent();
  setExtensionState(agent?.state || {});
  render();
  try {
    const chat = await getChat();
    if (!chat?.ok || !Array.isArray(chat.personas) || !chat.personas.some((persona) => Number(persona?.id) === 0 && persona?.kind === "master"))
      throw new Error("chat_state_invalid");
    setApiState(chat);
  }
  catch (error) {
    if (error?.message === "not_paired") setApiState({ ok: false, load_error: "not_paired", personas: [] });
    else setApiState({ ok: false, load_error: error?.message || "chat_state_unavailable", personas: [] });
  }
  render();
}
