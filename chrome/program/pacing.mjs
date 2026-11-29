// Human pacing of a site-task run (ADR 094): log-normal pauses with rare long distractions, reading time proportional to the
// page text. Only time lives here — the mouse and the keyboard are the page driver's (the node moves a real cursor along
// curves, a browser extension cannot), so both runtimes wait the same way between the same steps (ADR 098).

// a plain timer, not node:timers: the core is bundled into a browser extension's service worker as well
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
export const logNormal = (medianMs, sigma = 0.5) => medianMs * Math.exp(sigma * gauss());
export const rand = (a, b) => a + Math.random() * (b - a);
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Sites where a fast hand costs the account (owner, 21.11.2026, #1413): social networks, messengers, seafarer resumes; freelance
// marketplaces and classifieds keep it too, they block the same way. Own panels, service accounts and ordinary forms do not wait.
const HUMAN_PACING_HOSTS = new Set([
  "facebook.com", "instagram.com", "threads.com", "threads.net", "tiktok.com", "x.com", "twitter.com", "linkedin.com", "pinterest.com",
  "youtube.com", "reddit.com", "quora.com", "discord.com", "vk.com", "ok.ru", "bsky.app", "t.me", "telegram.org", "whatsapp.com", "messenger.com", "viber.com", "max.ru", "imo.im",
  "freelancehunt.com", "freelancer.com", "freelancermap.com", "freelancermap.de", "upwork.com", "fiverr.com", "kwork.ru", "fl.ru", "weblancer.net", "indeed.com", "hh.ru", "work.ua", "djinni.co",
  "olx.ua", "olx.pl", "olx.ro", "olx.bg", "olx.kz", "avito.ru",
]);
// own sites and service panels: never, whatever words their names carry
const OWN_HOSTS = new Set(["kra.name", "gloap.net", "ukrcrewing.loc", "aimage.loc", "labrika.com", "labrika.ru"]);
const within = (host, set) => [...set].some((domain) => host === domain || host.endsWith(`.${domain}`));

export function usesHumanPacing(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    if (within(host, OWN_HOSTS)) return false;
    return within(host, HUMAN_PACING_HOSTS) || /crew|seafarer|seaman|sailor|maritime/.test(host);
  } catch { return false; }
}

export class Pacing {
  constructor({ fast = false } = {}) { this.fast = fast; this.job = null; this.program = null; this.getUrl = null; }
  configure({ job, program, getUrl } = {}) { this.job = job || this.job; this.program = program || this.program; this.getUrl = getUrl || this.getUrl; }
  async enabled() {
    const own = this.job?.params?.human_pacing;
    if (own === "on" || own === true) return true;
    if (own === "off" || own === false) return false;
    return usesHumanPacing(`https://${await this.host()}`);
  }
  /** The site being worked on: the open page, else the task's start site. */
  async host() {
    let current = "";
    try { current = await this.getUrl?.() || ""; } catch { /* URL unavailable; use the task's start site below. */ }
    if (!/^https?:/i.test(current)) current = this.program?.start_url || this.program?.url || this.job?.params?.start_url || this.job?.params?.url || this.job?.domains?.[0] || "";
    try { return new URL(current.includes("://") ? current : `https://${current}`).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
  }
  ms(v) { return this.fast ? Math.min(v, 5) : v; }
  /** onIdle (set by the window gate): a longer wait lets another task use the window meanwhile. */
  async wait(ms) { const t = this.ms(Math.round(ms)); if (this.onIdle && t >= 1500) await this.onIdle(t); else await sleep(t); }
  /** Between actions only on social, messenger, and seafarer-resume sites with blocking risk. */
  async between() { if (await this.enabled()) await this.wait(rand(1000, 3000)); }
  /** After a page opened: time to look at it, longer for longer pages. Without the human pace: nothing in an own signed-in panel,
   *  a short polite pause between page loads of a public site. */
  async read(textLength = 0) {
    if (await this.enabled()) { await this.wait(clamp(1500 + textLength / 2.5, 1200, 12000) * rand(0.6, 1.3)); return; }
    if (this.job?.needs_auth || this.job?.params?.human_pacing === "off" || within(await this.host(), OWN_HOSTS)) return;
    await this.wait(rand(300, 900));
  }
  async pause(minS = 1, maxS = 4) { await this.wait(rand(minS * 1000, Math.max(minS, maxS) * 1000)); }
}
