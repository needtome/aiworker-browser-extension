/** Capture only while the requested task tab remains active in its window. */
export async function captureVisibleTaskTab(tabs, windowId, taskTabId) {
  let switchedAway = false;
  const onActivated = (info) => {
    if (info?.windowId === windowId && info.tabId !== taskTabId) switchedAway = true;
  };
  const assertTaskTabActive = async () => {
    if (switchedAway) throw Object.assign(new Error("task tab is no longer active"), { code: "TASK_TAB_NOT_ACTIVE" });
    const active = await tabs.query({ active: true, windowId });
    if (switchedAway || !active.some((tab) => tab.id === taskTabId))
      throw Object.assign(new Error("task tab is no longer active"), { code: "TASK_TAB_NOT_ACTIVE" });
  };

  tabs.onActivated?.addListener(onActivated);
  try {
    await assertTaskTabActive();
    const image = await tabs.captureVisibleTab(windowId, { format: "png" });
    await assertTaskTabActive();
    return image;
  } finally {
    tabs.onActivated?.removeListener?.(onActivated);
  }
}
