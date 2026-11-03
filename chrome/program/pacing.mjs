// Human pacing of a site-task run (ADR 094): log-normal pauses with rare long distractions, reading time proportional to the
// page text. Only time lives here — the mouse and the keyboard are the page driver's (the node moves a real cursor along
// curves, a browser extension cannot), so both runtimes wait the same way between the same steps (ADR 098).

// a plain timer, not node:timers: the core is bundled into a browser extension's service worker as well
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gauss = () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
export const logNormal = (medianMs, sigma = 0.5) => medianMs * Math.exp(sigma * gauss());
export const rand = (a, b) => a + Math.random() * (b - a);
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class Pacing {
  constructor({ fast = false } = {}) { this.fast = fast; }
  ms(v) { return this.fast ? Math.min(v, 5) : v; }
  /** onIdle (set by the window gate): a longer wait lets another task use the window meanwhile. */
  async wait(ms) { const t = this.ms(Math.round(ms)); if (this.onIdle && t >= 1500) await this.onIdle(t); else await sleep(t); }
  /** Between steps: ~1.3 s median, a long tail, and sometimes a pause as if distracted. */
  async between() { await this.wait(clamp(logNormal(1300, 0.55), 350, 9000) + (Math.random() < 0.06 ? rand(6000, 25000) : 0)); }
  /** After a page opened: time to look at it, longer for longer pages. */
  async read(textLength = 0) { await this.wait(clamp(1500 + textLength / 2.5, 1200, 12000) * rand(0.6, 1.3)); }
  async pause(minS = 1, maxS = 4) { await this.wait(rand(minS * 1000, Math.max(minS, maxS) * 1000)); }
}
