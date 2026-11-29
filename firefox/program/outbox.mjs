// The run's outbox (ADR 110): what a run did is on the executor's own storage before the core hears of it, and stays there
// until the core confirms it. The node keeps it in files (as the messengers' TransportJournal does,
// runtime/webhub/src/transport-contract.mjs), the extension in storage.local — the same records, the same delivery.
//
// Three records per run:
//   intent — written right before a submitting step (a click on «Отправить», Enter, a POST marked submit), rewritten as done
//            right after it with what the step learned; never sent by itself. One left «started» by a process that fell means
//            the click may or may not have happened: on the next start it becomes a sent event «unknown» — the core never
//            sends that element again by itself and asks the owner. One left «done» becomes its recorded outcome: «sent» by
//            default, «not_sent» for a refusal the site answered, «unknown» for an answer that does not say.
//   sent   — «sent / not sent / unknown» of an element, POST /automation/{task}/sent as soon as it is known;
//   report — the run's report, POST /automation/{task}/report.
// The delivery is repeated with a growing pause until the core answers (the core takes a repeat once: run + seq, a receipt
// per report); a final refusal (the run is not this executor's, a bad request) drops the record. The action itself is
// never repeated from here.

const BACKOFF = [5000, 15000, 60000, 300000, 900000];
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
/** Answers that will not change on a repeat: the record is dropped (a network failure, 401, 408, 429 and 5xx are retried). */
const FINAL = new Set([400, 403, 404, 405, 409, 410, 413, 422]);

export class Outbox {
  /**
   * store: {list() → [{id, rec}], put(id, rec), del(id)} — durable: put resolves once the record is on disk
   * post(route, body) → the core's answer; rejects with an error whose .status is the HTTP status (0 or none: no answer)
   */
  constructor({ store, post, log = () => {}, backoff = BACKOFF, maxAgeMs = MAX_AGE_MS, now = () => Date.now() }) {
    Object.assign(this, { store, post, logFn: log, backoff, maxAgeMs, now });
    this.flushing = null; this.again = false;
  }

  log(m) { try { this.logFn(m); } catch {} }

  /** The journal of one run: what the interpreter calls (ctx.journal) and what the runtime sends its report through. */
  forRun(job) {
    const base = { task_id: Number(job.task_id), run_id: Number(job.run_id), attempt: job.attempt || null, segment: Number(job.segment) || 1 };
    // ADR 136: a run handed over between executors reports once per part; a part that comes back here has its own record
    const seg = Number(job.segment) || 0;
    const ids = { intent: (seq) => `r${base.run_id}-i${seq}`, sent: (seq) => `r${base.run_id}-s${seq}`, report: () => (seg > 1 ? `r${base.run_id}-g${seg}-report` : `r${base.run_id}-report`) };
    return {
      intent: async ({ seq, key, op }) => { await this.store.put(ids.intent(seq), { type: "intent", ...base, seq, key: `${key ?? ""}`, op: op || "", state: "started", at: this.now() }); },
      // outcome: what the step learned — a refused or ambiguous answer must not come back as «sent» after a restart
      done: async ({ seq, key, outcome, published_text }) => { await this.store.put(ids.intent(seq), { type: "intent", ...base, seq, key: `${key ?? ""}`, state: "done",
        ...(outcome && outcome !== "sent" ? { outcome: outcome === "not_sent" ? "not_sent" : "unknown" } : {}),
        ...(!outcome && typeof published_text === "string" && published_text.trim() ? { published_text: published_text.slice(0, 2000) } : {}), at: this.now() }); },
      sent: async (entry) => {
        await this.store.put(ids.sent(entry.seq), { type: "sent", ...base, seq: entry.seq, body: sentBody(base, entry), tries: 0, next_at: 0, at: this.now() });
        await this.store.del(ids.intent(entry.seq)).catch(() => {});
        this.flush().catch(() => {});
      },
      /** The report on the storage first, then one delivery now; false — it stays for the next flush. */
      report: async (body) => {
        await this.store.put(ids.report(), { type: "report", ...base, body: { ...body, ...(base.attempt ? { attempt: base.attempt } : {}) }, tries: 0, next_at: 0, at: this.now() });
        await this.flush();
        return !(await this.store.list()).some((x) => x.id === ids.report());
      },
    };
  }

  /**
   * At the start of the runtime, when none of its runs goes on: an intent left by the process that fell becomes its
   * element's outcome — the one recorded when the step was done («sent» unless the site refused or did not say),
   * «unknown» when it was started and not known to have finished.
   */
  async recover() {
    for (const { id, rec } of await this.store.list()) {
      if (rec?.type !== "intent") continue;
      const outcome = rec.state !== "done" ? "unknown" : rec.outcome === "not_sent" ? "not_sent" : rec.outcome ? "unknown" : "sent";
      const error = outcome === "sent" ? "" : rec.state !== "done" ? "исполнитель остановился во время отправки"
        : outcome === "not_sent" ? "сайт отклонил отправку; исполнитель остановился до отчёта" : "исход отправки неизвестен; исполнитель остановился до отчёта";
      const entry = { seq: rec.seq, key: rec.key, outcome, ok: outcome === "sent", error,
        ...(outcome === "sent" && typeof rec.published_text === "string" && rec.published_text ? { detail: { published_text: rec.published_text.slice(0, 2000) } } : {}),
        ...(outcome === "unknown" ? { unknown: true } : {}) };
      const sentId = `r${rec.run_id}-s${rec.seq}`;
      await this.store.put(sentId, { type: "sent", task_id: rec.task_id, run_id: rec.run_id, attempt: rec.attempt, seq: rec.seq, body: sentBody(rec, entry), tries: 0, next_at: 0, at: rec.at || this.now() });
      await this.store.del(id);
      this.log(`run ${rec.run_id}: an interrupted send of «${rec.key}» is reported as ${outcome}`);
    }
    return this.flush();
  }

  /**
   * Deliver what is due: per run its sent events in order, then its report. A sent event still in its backoff pause does not
   * hold the report back and is not settled by it: the events sort before the report, so each keeps its own retries until
   * the core takes it (a repeat is taken once, by run + seq). Only a duplicate report of the same attempt/segment met after
   * a delivered or finally refused one in the same pass is dropped.
   */
  flush() {
    if (this.flushing) { this.again = true; return this.flushing; }
    this.flushing = (async () => {
      try { do { this.again = false; await this.deliverDue(); } while (this.again); }
      finally { this.flushing = null; }
    })();
    return this.flushing;
  }

  async deliverDue() {
    const all = (await this.store.list()).filter((x) => x.rec && (x.rec.type === "sent" || x.rec.type === "report"));
    all.sort((a, b) => (a.rec.run_id - b.rec.run_id) || ((a.rec.type === "report") - (b.rec.type === "report")) || ((a.rec.seq || 0) - (b.rec.seq || 0)));
    const settled = new Set();
    for (const { id, rec } of all) {
      const settlement = `${rec.run_id}:${rec.attempt || `segment-${rec.segment || 1}`}`;
      if (settled.has(settlement)) { await this.store.del(id).catch(() => {}); continue; }
      if (this.now() - (rec.at || 0) > this.maxAgeMs) { this.log(`run ${rec.run_id}: ${rec.type} not delivered for ${Math.round(this.maxAgeMs / 86400000)} days, dropped`); await this.store.del(id); continue; }
      if ((rec.next_at || 0) > this.now()) continue;
      const route = `/automation/${rec.task_id}/${rec.type === "report" ? "report" : "sent"}`;
      try {
        await this.post(route, rec.body);
        await this.store.del(id);
        // a later report of this attempt/segment in the same pass is a duplicate; sent events already came before it
        if (rec.type === "report") settled.add(settlement);
      } catch (e) {
        const status = Number(e?.status) || 0;
        if (FINAL.has(status)) { this.log(`run ${rec.run_id}: ${rec.type} refused by the core (${status}), dropped: ${`${e?.message || e}`.slice(0, 200)}`); await this.store.del(id); if (rec.type === "report") settled.add(settlement); continue; }
        const tries = (rec.tries || 0) + 1;
        await this.store.put(id, { ...rec, tries, next_at: this.now() + this.backoff[Math.min(tries, this.backoff.length) - 1] });
        if (tries === 1 || tries % 5 === 0) this.log(`run ${rec.run_id}: ${rec.type} not delivered (${status || "no answer"}), try ${tries}: ${`${e?.message || e}`.slice(0, 200)}`);
      }
    }
  }

  /** Records still waiting (for the tests and the runtime's own log). */
  async pending() { return (await this.store.list()).map((x) => x.rec); }
}

function sentBody(base, entry) {
  return { run_id: base.run_id, ...(base.attempt ? { attempt: base.attempt } : {}), seq: entry.seq, key: `${entry.key ?? ""}`, outcome: entry.outcome || (entry.unknown ? "unknown" : entry.ok ? "sent" : "not_sent"), error: `${entry.error || ""}`.slice(0, 1000), ...(entry.detail && typeof entry.detail === "object" ? { detail: entry.detail } : {}) };
}

/** A store in memory: the tests, and a runtime that has nowhere durable to write. */
export class MemoryStore {
  constructor() { this.m = new Map(); }
  async list() { return [...this.m].map(([id, rec]) => ({ id, rec: structuredClone(rec) })); }
  async put(id, rec) { this.m.set(id, structuredClone(rec)); }
  async del(id) { this.m.delete(id); }
}

/** The extension's store: one storage.local key per record («outbox:<id>»). */
export class StorageStore {
  constructor(storage, prefix = "outbox:") { this.s = storage; this.prefix = prefix; }
  async list() {
    const all = await this.s.get(null);
    return Object.entries(all || {}).filter(([k]) => k.startsWith(this.prefix)).map(([k, rec]) => ({ id: k.slice(this.prefix.length), rec }));
  }
  async put(id, rec) { await this.s.set({ [this.prefix + id]: rec }); }
  async del(id) { await this.s.remove(this.prefix + id); }
}
