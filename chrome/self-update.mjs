const STORE_KEY = "unpacked_self_update";
const CHECK_MS = 60_000;
const BUSY_NOTICE_MS = 6 * 60 * 60_000;
const RETRY_MS = 60 * 60_000;
const DAILY_LIMIT = 3;

function parseVersion(value) {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = value.match(/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)){0,3}(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  if (!match) return null;
  const core = value.split(/[+-]/, 1)[0].split(".").map(Number);
  if (core.length > 4 || core.some((part) => !Number.isSafeInteger(part))) return null;
  const prerelease = match[3]?.split(".") || null;
  if (prerelease?.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return { core, prerelease };
}

/** Compare semantic versions (also accepting browser manifests' optional fourth numeric component). */
export function compareVersions(left, right) {
  const a = parseVersion(left), b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 4; i++) {
    const n = (a.core[i] || 0) - (b.core[i] || 0);
    if (n) return Math.sign(n);
  }
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    if (a.prerelease[i] == null) return -1;
    if (b.prerelease[i] == null) return 1;
    if (a.prerelease[i] === b.prerelease[i]) continue;
    const an = /^\d+$/.test(a.prerelease[i]), bn = /^\d+$/.test(b.prerelease[i]);
    if (an && bn) return Math.sign(Number(a.prerelease[i]) - Number(b.prerelease[i]));
    if (an !== bn) return an ? -1 : 1;
    return a.prerelease[i] < b.prerelease[i] ? -1 : 1;
  }
  return 0;
}

function utcDay(at) { return new Date(at).toISOString().slice(0, 10); }
function validStoredState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) value = {};
  const candidate = value.candidate && parseVersion(value.candidate.version) ? {
    version: value.candidate.version,
    detected_at: Number.isFinite(value.candidate.detected_at) ? value.candidate.detected_at : 0,
    busy_since: Number.isFinite(value.candidate.busy_since) ? value.candidate.busy_since : null,
    deferred: value.candidate.deferred === true,
    deferred_logged: value.candidate.deferred_logged === true,
    limit_logged: value.candidate.limit_logged === true,
  } : null;
  const retry = value.retry && parseVersion(value.retry.version) ? {
    version: value.retry.version,
    day: typeof value.retry.day === "string" ? value.retry.day : "",
    attempts: Math.max(0, Math.min(DAILY_LIMIT, Number(value.retry.attempts) || 0)),
    not_before: Number.isFinite(value.retry.not_before) ? value.retry.not_before : 0,
  } : null;
  const retryHistory = Array.isArray(value.retry_history) ? value.retry_history.filter((item) => item && parseVersion(item.version) && Number.isFinite(item.not_before))
    .map((item) => ({ version: item.version, not_before: item.not_before })).slice(-20) : [];
  const daily = value.daily && /^\d{4}-\d{2}-\d{2}$/.test(value.daily.day) ? {
    day: value.daily.day, attempts: Math.max(0, Math.min(DAILY_LIMIT, Number(value.daily.attempts) || 0)),
  } : null;
  const reload = value.reload && parseVersion(value.reload.from) && parseVersion(value.reload.to) && Number.isFinite(value.reload.at) ? {
    from: value.reload.from, to: value.reload.to, at: value.reload.at,
    update_id: typeof value.reload.update_id === "string" ? value.reload.update_id.slice(0, 100) : "",
  } : null;
  const completion = value.completion && parseVersion(value.completion.from) && parseVersion(value.completion.to) && Number.isFinite(value.completion.at) ? {
    from: value.completion.from, to: value.completion.to, at: value.completion.at,
    update_id: typeof value.completion.update_id === "string" ? value.completion.update_id.slice(0, 100) : "",
    logged: value.completion.logged === true,
    reported: value.completion.reported === true,
  } : null;
  return { candidate, retry, retry_history: retryHistory, daily, reload, completion };
}

function rememberRetry(state, version, notBefore) {
  const history = (state.retry_history || []).filter((item) => item.version !== version);
  history.push({ version, not_before: notBefore });
  state.retry_history = history.slice(-20);
}

/** Checks the unpacked directory's manifest and reloads only after the owner-facing work has gone idle. */
export class UnpackedSelfUpdater {
  constructor({ ext, fetch = globalThis.fetch?.bind(globalThis), now = () => Date.now(), isBusy = () => false,
    reportUpdated = async () => false, log = () => {}, changed = () => {} } = {}) {
    this.ext = ext; this.fetch = fetch; this.now = now; this.isBusy = isBusy;
    this.reportUpdated = reportUpdated; this.log = log; this.changed = changed;
    this.enabled = false; this.checkedAt = null; this.loaded = false; this.state = {};
  }

  version() {
    try { return this.ext?.runtime?.getManifest?.().version || "0.0.0"; } catch { return "0.0.0"; }
  }

  async load() {
    if (this.loaded) return;
    const saved = await this.ext?.storage?.local?.get?.(STORE_KEY).catch?.(() => ({})) || {};
    this.state = validStoredState(saved[STORE_KEY]);
    this.loaded = true;
  }

  async save() {
    await this.ext?.storage?.local?.set?.({ [STORE_KEY]: this.state });
    this.changed(this.status());
  }

  status() {
    if (!this.enabled) return null;
    const candidate = this.state.candidate;
    return candidate ? { available_version: candidate.version, deferred: candidate.deferred, deferred_since: candidate.busy_since } : null;
  }

  /** Why the version on disk is not running yet, for the device's diagnostics on the core; null when there is nothing newer. */
  diagnostics() {
    const candidate = this.enabled ? this.state.candidate : null;
    if (!candidate) return null;
    const now = this.now(), retry = (this.state.retry_history || []).find((item) => item.version === candidate.version);
    const attempts = this.state.daily?.day === utcDay(now) ? this.state.daily.attempts : 0;
    const wait = candidate.busy_since != null ? "busy" : attempts >= DAILY_LIMIT ? "daily_limit" : retry && now < retry.not_before ? "cooldown" : "ready";
    return { available_version: candidate.version, wait };
  }

  async start() {
    await this.load();
    const getSelf = this.ext?.management?.getSelf;
    if (typeof getSelf !== "function") return false;
    try {
      const info = await getSelf.call(this.ext.management);
      this.enabled = info?.installType === "development";
    } catch { this.enabled = false; }
    if (!this.enabled) return false;
    await this.reconcileReload();
    await this.finishCompletion();
    await this.check(true);
    return true;
  }

  async reconcileReload() {
    const attempt = this.state.reload;
    if (!attempt) return;
    const current = this.version();
    if (compareVersions(current, attempt.from) === 1) {
      this.state.completion = { ...attempt, logged: false, reported: false };
      this.state.candidate = null;
      this.state.retry = null;
      // The daily limit stops a loop of reloads that never load the new version; one that did is not an attempt to count
      // (24.11.2026: three good updates by 13:53 UTC kept Edge on 0.10.136 until midnight).
      if (this.state.daily) this.state.daily.attempts = Math.max(0, this.state.daily.attempts - 1);
    } else {
      const previous = this.state.retry_history.find((item) => item.version === attempt.to)
        || (this.state.retry?.version === attempt.to ? this.state.retry : null);
      const day = utcDay(attempt.at);
      const dayAttempts = this.state.daily?.day === day ? this.state.daily.attempts
        : (this.state.retry?.day === day ? this.state.retry.attempts : 1);
      if (!this.state.daily || this.state.daily.day !== day) this.state.daily = { day, attempts: Math.min(DAILY_LIMIT, dayAttempts) };
      const notBefore = Math.max(previous?.not_before || 0, attempt.at + RETRY_MS);
      rememberRetry(this.state, attempt.to, notBefore);
      this.state.retry = {
        version: attempt.to,
        day, attempts: this.state.daily.attempts, not_before: notBefore,
      };
      if (!this.state.candidate || this.state.candidate.version !== attempt.to) {
        this.state.candidate = { version: attempt.to, detected_at: attempt.at, busy_since: null, deferred: false, deferred_logged: false, limit_logged: false };
      }
      this.log(`unpacked update ${attempt.to} did not load; retry after cooldown`);
    }
    this.state.reload = null;
    await this.save();
  }

  async finishCompletion() {
    const done = this.state.completion;
    if (!done) return;
    if (!done.logged) {
      done.logged = true;
      await this.save();
      this.log(`extension updated from ${done.from} to ${done.to}`);
    }
    if (!done.reported) {
      const ok = await Promise.resolve(this.reportUpdated({ from: done.from, to: done.to, at: new Date(done.at).toISOString(), update_id: done.update_id })).catch(() => false);
      if (ok) { done.reported = true; await this.save(); }
    }
  }

  async readDiskVersion() {
    if (typeof this.fetch !== "function" || typeof this.ext?.runtime?.getURL !== "function") return null;
    try {
      const response = await this.fetch(this.ext.runtime.getURL("manifest.json"), { cache: "no-store" });
      if (!response || response.ok === false) return null;
      const raw = typeof response.text === "function" ? await response.text() : JSON.stringify(await response.json());
      const manifest = JSON.parse(raw);
      return parseVersion(manifest?.version) ? manifest.version : null;
    } catch { return null; }
  }

  async check(force = false) {
    if (!this.enabled) return;
    const now = this.now();
    if (!force && this.checkedAt != null && now - this.checkedAt < CHECK_MS) return;
    this.checkedAt = now;
    const diskVersion = await this.readDiskVersion();
    if (!diskVersion) return;
    const current = this.version(), comparison = compareVersions(diskVersion, current);
    if (comparison == null || comparison <= 0) {
      if (this.state.candidate) { this.state.candidate = null; await this.save(); }
      return;
    }
    if (!this.state.candidate || this.state.candidate.version !== diskVersion) {
      this.state.candidate = { version: diskVersion, detected_at: now, busy_since: null, deferred: false, deferred_logged: false, limit_logged: false };
      await this.save();
    }
    const candidate = this.state.candidate;
    let busy = true;
    try { busy = !!(await this.isBusy()); } catch { /* uncertainty is treated as busy */ }
    if (busy) {
      if (candidate.busy_since == null) candidate.busy_since = now;
      if (now - candidate.busy_since >= BUSY_NOTICE_MS) {
        candidate.deferred = true;
        if (!candidate.deferred_logged) {
          candidate.deferred_logged = true;
          await this.save();
          this.log(`unpacked update ${candidate.version} is waiting for active work to finish`);
        } else await this.save();
      } else await this.save();
      return;
    }
    candidate.busy_since = null;
    const day = utcDay(now);
    const attempts = this.state.daily?.day === day ? this.state.daily.attempts : 0;
    if (attempts >= DAILY_LIMIT) {
      if (!candidate.limit_logged) { candidate.limit_logged = true; await this.save(); this.log(`unpacked update ${diskVersion} reached the daily reload limit`); }
      return;
    }
    const previousRetry = this.state.retry_history.find((item) => item.version === diskVersion)
      || (this.state.retry?.version === diskVersion ? this.state.retry : null);
    if (previousRetry && now < previousRetry.not_before) { await this.save(); return; }
    const nextAttempts = attempts + 1;
    const updateId = `u${Math.floor(now)}-${current}-${diskVersion}`.slice(0, 100);
    const notBefore = now + RETRY_MS;
    this.state.daily = { day, attempts: nextAttempts };
    this.state.retry = { version: diskVersion, day, attempts: nextAttempts, not_before: notBefore };
    rememberRetry(this.state, diskVersion, notBefore);
    this.state.reload = { from: current, to: diskVersion, at: now, update_id: updateId };
    await this.save();
    this.log(`reloading unpacked extension from ${current} to ${diskVersion}`);
    try { await Promise.resolve(this.ext?.runtime?.reload?.()); }
    catch (e) {
      this.state.reload = null;
      this.log(`unpacked update reload failed: ${e?.message || e}`);
      await this.save();
    }
  }

  async tick() {
    if (!this.enabled) return;
    await this.finishCompletion();
    await this.check(false);
  }
}
