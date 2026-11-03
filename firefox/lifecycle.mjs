/** Register the MV3 wake-up path synchronously so every fresh service-worker instance can repair its socket. */
export function installReconnectWatchdog(ext, agent) {
  const wake = (alarm) => { if (alarm?.name === "aiw-tick") agent.tick().catch(() => {}); };
  ext.alarms?.onAlarm?.addListener(wake);
  ext.runtime?.onStartup?.addListener(() => agent.tick().catch(() => {}));
  Promise.resolve(ext.alarms?.create?.("aiw-tick", { periodInMinutes: 0.5 })).catch(() => {});
}
