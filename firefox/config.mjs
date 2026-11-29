// Where the extension talks to (ADR 098): the core for pairing and the entry lookup. A store package always has
// https://kra.name and accepts only wss:// entry points on *.kra.name; build.mjs --dev-core=… writes a separate local build
// (never published) whose core and node may be plain http/ws on this computer — the browser smoke test uses it.
export const CORE_URL = "https://kra.name";
// The service worker is the only caller of this extension-only REST API. Local builds may replace this full API base.
export const GLOAP_API_BASE = "https://gloap.net/wp-json/pdx-ai-recruiter/v1";
export const DEV = false;
export const DEV_DEBUG = false;
// a local build only: pair with this code at start (the Firefox smoke test cannot open the popup through WebDriver BiDi)
export const DEV_PAIR = "";
