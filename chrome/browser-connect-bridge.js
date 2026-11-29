(() => {
  const ORIGIN = "https://kra.name";
  if (location.origin !== ORIGIN || location.pathname !== "/app/panel/browsers/connect") return;
  const ext = globalThis.browser ?? globalThis.chrome;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== window || event.origin !== ORIGIN || data?.type !== "aiw_pair"
      || !/^[a-f0-9]{64}$/.test(data.nonce || "") || !/^[A-Za-z0-9]{64}$/.test(data.token || "")) return;
    Promise.resolve(ext?.runtime?.sendMessage?.({ type: "aiw_pair", nonce: data.nonce, token: data.token }))
      .then((response) => window.postMessage({ type: "aiw_pair_ack", nonce: data.nonce, ok: response?.ok === true }, ORIGIN))
      .catch(() => window.postMessage({ type: "aiw_pair_ack", nonce: data.nonce, ok: false }, ORIGIN));
  });
})();
