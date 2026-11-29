/** Register the MV3 wake-up path synchronously so every fresh service-worker instance can repair its socket. */
export function installReconnectWatchdog(ext, agent, gloap = null) {
  const tick = () => { agent.tick().catch(() => {}); gloap?.tick?.().catch(() => {}); };
  const wake = (alarm) => { if (alarm?.name === "aiw-tick") tick(); };
  ext.alarms?.onAlarm?.addListener(wake);
  ext.runtime?.onStartup?.addListener(tick);
  Promise.resolve(ext.alarms?.create?.("aiw-tick", { periodInMinutes: 0.5 })).catch(() => {});
}
