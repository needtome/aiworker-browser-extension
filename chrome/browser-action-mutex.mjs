// One FIFO lock for page work in this browser. AI Worker task runs share it (several task tabs at once, ADR 750);
// Gloap browser work takes it exclusively and waits for every open task run, and later runs queue behind a waiting Gloap job.
export class BrowserActionMutex {
  constructor() { this.queue = []; this.active = 0; this.exclusive = false; this.waiting = 0; }
  get busy() { return this.active > 0 || this.waiting > 0; }
  run(fn) { return this.acquire(true, fn); }
  runShared(fn) { return this.acquire(false, fn); }
  async acquire(exclusive, fn) {
    this.waiting++;
    await new Promise((resolve) => { this.queue.push({ exclusive, resolve }); this.pump(); });
    this.waiting--;
    try { return await fn(); }
    finally { this.active--; if (exclusive) this.exclusive = false; this.pump(); }
  }
  pump() {
    while (this.queue.length && !this.exclusive) {
      const head = this.queue[0];
      if (head.exclusive && this.active > 0) return;
      this.queue.shift(); this.active++;
      if (head.exclusive) this.exclusive = true;
      head.resolve();
    }
  }
}
