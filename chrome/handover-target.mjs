/** The side panel may follow a different active tab; MCP work stays bound to the handed-over tab. */
export function handoverIdForTab(state, tabId) {
  if (tabId == null || !Number.isInteger(Number(tabId)) || Number(tabId) < 0) return "";
  const id = Number(tabId);
  const handover = (state?.handovers || []).find((item) => Number(item?.tab_id ?? item?.tab) === id);
  if (handover?.id) return String(handover.id);
  const session = (state?.mcp_sessions || []).find((item) => Number(item?.tab_id) === id && item?.attached);
  if (session?.handover_id) return String(session.handover_id);
  return String(state?.handover_chats?.[String(id)] || "");
}

export function handoverUrlAllowed(value, allowedHosts) {
  let url;
  try { url = new URL(String(value || "")); } catch { return false; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return (Array.isArray(allowedHosts) ? allowedHosts : []).some((entry) => {
    const allowed = String(entry || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    return !!allowed && (host === allowed || host.endsWith(`.${allowed}`));
  });
}

export function containsSensitiveHandoverText(value) {
  const text = String(value || "");
  return /(?:password|passcode|парол|секрет|api[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token)\s*[:=]\s*\S+/iu.test(text)
    || /\b(?:\d[ -]*?){13,19}\b/u.test(text)
    || /(?:\b(?:one[- ]time|verification|security|otp|cvv|cvc|card(?:\s+number)?)\s*(?:code)?\s*(?:is\s*|[:=#-]\s*)?\d{3,19}\b|\b(?:код|смс|парол|карт\w*)\s*(?:из\s*)?(?:подтверждения\s*)?(?:[:=#-]\s*)?\d{3,19}\b)/iu.test(text);
}
