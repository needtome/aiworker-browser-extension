// kra.name issues eight characters from BrowserDevices::pairingCode's unambiguous alphabet.
// Gloap uses its own one-time codes; anything outside that exact kra.name shape is sent only to Gloap.
export function detectPairingProvider(value) {
  const code = `${value ?? ""}`.trim().toUpperCase();
  if (/^[A-HJ-NP-Z2-9]{8}$/.test(code)) return "aiworker";
  if (/^[A-Z0-9-]{6,64}$/.test(code)) return "gloap";
  return "invalid";
}
