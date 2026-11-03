// Where the extension talks to (ADR 098): the core for pairing and the entry lookup. A store package always has
// https://kra.name and accepts only wss:// entry points on *.kra.name; build.mjs --dev-core=… writes a separate local build
// (never published) whose core and node may be plain http/ws on this computer — the browser smoke test uses it.
export const CORE_URL = "https://kra.name";
export const DEV = false;
// a local build only: pair with this code at start (the Firefox smoke test cannot open the popup through WebDriver BiDi)
export const DEV_PAIR = "";
