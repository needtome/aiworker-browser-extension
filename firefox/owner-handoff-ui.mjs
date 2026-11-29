export function ownerHandoffForTab(handoffs, tabId) {
  if (tabId == null || !Array.isArray(handoffs)) return null;
  return handoffs.find((handoff) => Number(handoff?.tab_id) === Number(tabId)) || null;
}
