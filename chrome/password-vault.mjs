// AW-58: passwords live only in this extension's AES-GCM encrypted local vault. By default, the raw key is
// kept in storage.session; the owner may explicitly choose to keep it in extension local storage.

const VAULT_KEY = "aiw_password_vault_v1";
const SESSION_KEY = "aiw_password_vault_unlock_v1";
const PERSISTENT_KEY = "aiw_password_vault_persistent_unlock_v1";
const PENDING_KEY = "aiw_password_vault_pending_v1";
export const VAULT_FORMAT = "aiworker-password-vault/1";
export const PBKDF2_ITERATIONS = 600000;
export const VAULT_IDLE_MS = 15 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const DEFAULT_POLICY = Object.freeze({ length: 20, lower: true, upper: true, digits: true, symbols: true });
const CHARSETS = Object.freeze({
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digits: "0123456789",
  symbols: "!@#$%&*()-_=+[]{}:,.?",
});

function fail(message, code = "vault_error") { const e = new Error(message); e.code = code; return e; }
function b64(bytes) { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }
function unb64(value) { const s = atob(value); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
function randomBytes(crypto, n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return a; }
function randomId(crypto) {
  const bytes = randomBytes(crypto, 16); bytes[6] = (bytes[6] & 0x0f) | 0x40; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function normalizePolicy(input = {}) {
  const p = { length: Number(input.length), lower: input.lower !== false, upper: input.upper !== false, digits: input.digits !== false, symbols: input.symbols !== false };
  if (!Number.isInteger(p.length) || p.length < 8 || p.length > 64 || !Object.keys(CHARSETS).some((k) => p[k])) throw fail("Проверьте длину и наборы символов генератора.", "invalid_policy");
  return p;
}
function normalizeData(value) {
  if (!value || value.version !== 1 || !Array.isArray(value.profiles) || !value.profiles.length) throw fail("Файл хранилища повреждён.", "invalid_vault");
  const profiles = value.profiles.map((p) => {
    if (!p?.id || typeof p.name !== "string" || !Array.isArray(p.entries)) throw fail("Файл хранилища повреждён.", "invalid_vault");
    const entries = p.entries.map((e) => {
      if (!e?.id || typeof e.origin !== "string" || typeof e.account !== "string" || typeof e.label !== "string" || typeof e.secret !== "string") throw fail("Файл хранилища повреждён.", "invalid_vault");
      return { id: `${e.id}`, origin: e.origin, account: e.account, label: e.label, created_at: `${e.created_at || ""}`, updated_at: `${e.updated_at || e.created_at || ""}`, secret: e.secret,
        ...(e.duplicate === true ? { duplicate: true, duplicate_reason: `${e.duplicate_reason || "possible_duplicate"}` } : {}),
        ...(typeof e.operation_id === "string" ? { operation_id: e.operation_id } : {}) };
    });
    return { id: `${p.id}`, name: p.name.slice(0, 80), entries };
  });
  // one vault, no profiles (owner, 23.10.2026): profiles merge into the first; cross-profile matches keep the newest, while duplicates within one profile remain flagged
  const tagged = profiles.flatMap((p, profileIndex) => p.entries.map((e) => ({ e, profileIndex }))), groups = new Map();
  for (const row of tagged) {
    const key = row.e.origin + "\n" + row.e.account.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const retained = new Set();
  for (const rows of groups.values()) {
    if (new Set(rows.map((r) => r.profileIndex)).size > 1) {
      const newest = rows.reduce((a, b) => (Date.parse(b.e.updated_at || b.e.created_at) || 0) >= (Date.parse(a.e.updated_at || a.e.created_at) || 0) ? b : a);
      if (newest.e.duplicate_reason === "same_origin_account") { delete newest.e.duplicate; delete newest.e.duplicate_reason; }
      retained.add(newest.e);
    } else for (const row of rows) retained.add(row.e);
  }
  const allEntries = tagged.filter((r) => retained.has(r.e)).map((r) => r.e), bySecret = new Map();
  for (const e of allEntries) {
    const secretPrior = bySecret.get(e.secret);
    if (secretPrior) { secretPrior.duplicate = e.duplicate = true; secretPrior.duplicate_reason = e.duplicate_reason = "same_password"; }
    else bySecret.set(e.secret, e);
  }
  const merged = [{ id: profiles[0].id, name: profiles[0].name, entries: allEntries }];
  return { version: 1, active_profile_id: merged[0].id, password_policy: normalizePolicy(value.password_policy || DEFAULT_POLICY), auto_generate: value.auto_generate === true,
    password_mode: value.password_mode === "preset" ? "preset" : "unique", shared_password: typeof value.shared_password === "string" ? value.shared_password.slice(0, 1024) : "",
    profiles: merged, write_key: value.write_key && typeof value.write_key.id === "string" && typeof value.write_key.iv === "string" && typeof value.write_key.wrapped_private === "string"
      ? { id: value.write_key.id, iv: value.write_key.iv, wrapped_private: value.write_key.wrapped_private } : null,
    processed_operations: Array.isArray(value.processed_operations) ? value.processed_operations.filter((x) => typeof x === "string").slice(-500) : [] };
}

/** Reject insecure origins, IPs and IDN/punycode lookalikes. This is deliberately exact, with no wildcard support. */
export function validateVaultOrigin(value) {
  try {
    if (typeof value !== "string" || value.length > 300) return null;
    const u = new URL(value);
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
    if (u.protocol !== "https:" || u.username || u.password || u.origin !== value || ipv4 || host.includes(":") || host === "localhost"
      || host.endsWith(".localhost") || /\.(?:local|internal|invalid|onion|test)$/.test(host) || host.split(".").some((part) => part.startsWith("xn--"))
      || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return null;
    return u.origin;
  } catch { return null; }
}

function unbiasedIndex(crypto, size) {
  const bound = Math.floor(256 / size) * size;
  let b; do { b = randomBytes(crypto, 1)[0]; } while (b >= bound);
  return b % size;
}
function candidate(crypto, policy, length) {
  const groups = Object.keys(CHARSETS).filter((k) => policy[k]).map((k) => CHARSETS[k]);
  if (length < groups.length) throw fail("Ограничение сайта слишком короткое для выбранных классов символов.", "constraints_conflict");
  const all = groups.join("");
  const chars = groups.map((set) => set[unbiasedIndex(crypto, set.length)]);
  while (chars.length < length) chars.push(all[unbiasedIndex(crypto, all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = unbiasedIndex(crypto, i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}

// Site-authored patterns are untrusted. Accept a deliberately small, linear-time subset instead of evaluating
// arbitrary nested groups/lookarounds that could hang the extension service worker (catastrophic backtracking).
function safePattern(pattern) {
  if (!pattern || pattern.length > 120 || /[()|]/.test(pattern)) return false;
  let quantifiers = 0, inClass = false, classClosed = true;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { if (i + 1 >= pattern.length || /[1-9k]/.test(pattern[i + 1])) return false; i++; continue; }
    if (c === "[") { if (inClass) return false; inClass = true; classClosed = false; continue; }
    if (c === "]" && inClass) { inClass = false; classClosed = true; continue; }
    if (inClass) continue;
    if (c === "*" || c === "+" || c === "?") { if (++quantifiers > 1 || i === 0) return false; continue; }
    if (c === "{") {
      const m = pattern.slice(i).match(/^\{(\d{1,2})(?:,(\d{0,2}))?\}/);
      if (!m || ++quantifiers > 1 || i === 0) return false;
      const lo = Number(m[1]), hi = m[2] === undefined || m[2] === "" ? lo : Number(m[2]);
      if (lo > 64 || hi > 64 || hi < lo) return false;
      i += m[0].length - 1;
    }
  }
  return !inClass && classClosed;
}

/** Cryptographically random password; visible maxlength/minlength/pattern constraints are enforced locally. */
export function generatePassword(crypto, policyInput = DEFAULT_POLICY, constraints = {}) {
  const policy = normalizePolicy(policyInput);
  const max = Number.isInteger(constraints.maxLength) && constraints.maxLength >= 0 ? Math.min(constraints.maxLength, 64) : 64;
  const min = Number.isInteger(constraints.minLength) && constraints.minLength > 0 ? constraints.minLength : 0;
  if (max < min) throw fail("Ограничения поля пароля несовместимы.", "constraints_conflict");
  const pattern = `${constraints.pattern || ""}`;
  let matches = () => true;
  if (pattern) {
    if (!safePattern(pattern)) throw fail("Шаблон поля слишком сложный для безопасной проверки; пароль не создан.", "unsupported_pattern");
    try { const re = new RegExp(`^(?:${pattern})$`, "u"); matches = (v) => re.test(v); }
    catch { throw fail("Шаблон поля не удалось безопасно проверить; пароль не создан.", "unsupported_pattern"); }
  }
  const start = Math.max(min, Math.min(policy.length, max));
  for (let length = start; length <= max; length++) {
    if (length < Object.keys(CHARSETS).filter((k) => policy[k]).length) continue;
    for (let attempt = 0; attempt < 2500; attempt++) {
      const value = candidate(crypto, policy, length);
      if (matches(value)) return value;
    }
  }
  throw fail("Не удалось подобрать пароль под ограничения сайта и выбранные классы символов. Настройте генератор или проверьте поле.", "constraints_conflict");
}

export class PasswordVault {
  constructor({ ext, crypto = globalThis.crypto, now = () => Date.now() } = {}) {
    this.ext = ext; this.crypto = crypto; this.now = now; this.raw = null; this.key = null; this.data = null; this.writePrivateKey = null; this.writePublic = null; this.writeKeyId = null; this.lastActivity = 0; this.persistentUnlock = false;
    this.appendQueue = Promise.resolve(); this.pendingResults = new Map();
    if (!ext?.storage?.local || !ext?.storage?.session || !crypto?.subtle) throw new Error("Web Crypto and session storage are required");
    Promise.resolve(ext.storage.session.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })).catch(() => {});
  }

  async readEnvelope() { const o = await this.ext.storage.local.get(VAULT_KEY); return o?.[VAULT_KEY] || null; }
  aad(envelope) {
    const base = `${envelope.format}|${envelope.version}|${envelope.kdf}|${envelope.iterations}|${envelope.salt}`;
    const mode = envelope.password_mode === "preset" ? "preset" : "unique";
    return encoder.encode(envelope.write_key_id ? `${base}|${envelope.write_key_id}|${envelope.write_public_key || ""}|${JSON.stringify(envelope.write_policy || {})}|${envelope.auto_generate === true ? "1" : "0"}${envelope.password_mode ? `|${mode}` : ""}` : base);
  }
  async derive(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
    if (typeof passphrase !== "string" || passphrase.length < 6 || passphrase.length > 1024) throw fail("Введите мастер-фразу длиной не менее 6 символов.", "weak_passphrase");
    const base = await this.crypto.subtle.importKey("raw", encoder.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
    return new Uint8Array(await this.crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256));
  }
  async aesKey(raw, usage) { return this.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, usage); }
  envelope(iv, salt, ciphertext, iterations = PBKDF2_ITERATIONS, metadata = {}) {
    return { format: VAULT_FORMAT, version: 1, kdf: "PBKDF2-SHA-256", iterations, salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)), ...metadata };
  }
  validateEnvelope(e) {
    if (!e || e.format !== VAULT_FORMAT || e.version !== 1 || e.kdf !== "PBKDF2-SHA-256" || !Number.isInteger(e.iterations)
      || e.iterations < PBKDF2_ITERATIONS || e.iterations > 2000000 || typeof e.salt !== "string" || typeof e.iv !== "string" || typeof e.ciphertext !== "string"
      || (e.write_key_id !== undefined && (typeof e.write_key_id !== "string" || typeof e.write_public_key !== "string" || e.write_public_key.length > 1000)))
      throw fail("Формат зашифрованной копии не поддерживается.", "invalid_export");
  }
  writeMetadata(data) {
    return data?.write_key && this.writePublic ? { write_key_id: data.write_key.id, write_public_key: this.writePublic,
      write_policy: { ...data.password_policy }, auto_generate: data.auto_generate === true, password_mode: data.password_mode === "preset" ? "preset" : "unique" } : {};
  }
  async encryptData(data, rawKey, salt = randomBytes(this.crypto, 16), iterations = PBKDF2_ITERATIONS, metadata = {}) {
    const head = { format: VAULT_FORMAT, version: 1, kdf: "PBKDF2-SHA-256", iterations, salt: b64(salt), ...metadata };
    const key = await this.aesKey(rawKey, ["encrypt"]), iv = randomBytes(this.crypto, 12);
    const encrypted = await this.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.aad(head) }, key, encoder.encode(JSON.stringify(data)));
    return this.envelope(iv, salt, encrypted, iterations, metadata);
  }
  /**
   * AW-80: the AES-GCM binding of an envelope (its AAD) also carries the write-only metadata (0.7.0+). Should that metadata
   * have drifted from what the data was sealed with, a right phrase read as a wrong one. With the right key only the true
   * binding opens the data (GCM authenticates it), so trying the earlier bindings is safe; a success is resealed correctly.
   */
  aadVariants(envelope) {
    const base = `${envelope.format}|${envelope.version}|${envelope.kdf}|${envelope.iterations}|${envelope.salt}`;
    const out = [this.aad(envelope), encoder.encode(base)];
    if (envelope.write_key_id) {
      const sorted = (o) => JSON.stringify(Object.fromEntries(Object.entries(o || {}).sort(([a], [b]) => a.localeCompare(b))));
      for (const policy of [JSON.stringify(envelope.write_policy || {}), sorted(envelope.write_policy), "{}", JSON.stringify(DEFAULT_POLICY)])
        for (const auto of ["0", "1"]) {
          out.push(encoder.encode(`${base}|${envelope.write_key_id}|${envelope.write_public_key || ""}|${policy}|${auto}`));
          if (envelope.password_mode) out.push(encoder.encode(`${base}|${envelope.write_key_id}|${envelope.write_public_key || ""}|${policy}|${auto}|${envelope.password_mode === "preset" ? "preset" : "unique"}`));
        }
    }
    return out;
  }
  async decryptEnvelope(envelope, rawKey) {
    this.validateEnvelope(envelope);
    try {
      const key = await this.aesKey(rawKey, ["decrypt"]);
      let plain = null, variant = -1;
      for (const [i, aad] of this.aadVariants(envelope).entries()) {
        try { plain = await this.crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(envelope.iv), additionalData: aad }, key, unb64(envelope.ciphertext)); variant = i; break; } catch {}
      }
      if (!plain) throw new Error("no binding opened the vault");
      this.resealNeeded = variant > 0;
      const data = normalizeData(JSON.parse(decoder.decode(plain)));
      if (envelope.write_key_id && data.write_key?.id !== envelope.write_key_id) throw fail("Ключ записи хранилища не совпадает.", "invalid_vault");
      return data;
    } catch (e) {
      if (e?.code === "invalid_vault") throw e;
      throw fail("Неверная мастер-фраза или повреждённая копия.", "wrong_passphrase");
    }
  }
  async cache(raw, data) {
    this.raw = new Uint8Array(raw); this.key = await this.aesKey(this.raw, ["encrypt", "decrypt"]); this.data = data; this.lastActivity = this.now();
    this.writePrivateKey = data?.write_key ? await this.unwrapPrivate(data.write_key, this.raw) : null;
    const stored = await this.ext.storage.local.get(PERSISTENT_KEY);
    this.persistentUnlock = typeof stored?.[PERSISTENT_KEY]?.key === "string";
    if (this.persistentUnlock) {
      await this.ext.storage.local.set({ [PERSISTENT_KEY]: { key: b64(this.raw), version: 1 } });
      await this.ext.storage.session.remove(SESSION_KEY);
    } else await this.ext.storage.session.set({ [SESSION_KEY]: { key: b64(this.raw), last_activity: this.lastActivity } });
  }
  async clearSession() {
    this.raw = this.key = this.data = this.writePrivateKey = null; this.writePublic = this.writeKeyId = null; this.lastActivity = 0; this.persistentUnlock = false;
    await this.ext.storage.session.remove(SESSION_KEY);
  }
  async lock() {
    const stored = await this.ext.storage.local.get(PERSISTENT_KEY);
    if (typeof stored?.[PERSISTENT_KEY]?.key === "string") { await this.expire(); return { locked: false }; }
    await this.clearSession(); return { locked: true };
  }
  async restorePersistent(keyText) {
    try {
      if (typeof keyText !== "string" || keyText.length > 100 || !/^[A-Za-z0-9+/]+={0,2}$/.test(keyText)) throw new Error("invalid local key");
      const raw = unb64(keyText), env = await this.readEnvelope(), data = await this.decryptEnvelope(env, raw);
      this.raw = raw; this.key = await this.aesKey(raw, ["encrypt", "decrypt"]); this.data = data; this.persistentUnlock = true;
      this.writePublic = env?.write_public_key || null; this.writeKeyId = env?.write_key_id || null;
      this.writePrivateKey = data.write_key ? await this.unwrapPrivate(data.write_key, raw) : null;
      this.lastActivity = this.now();
      await this.ext.storage.session.remove(SESSION_KEY);
      if (this.writePrivateKey) await this.mergePending();
      return true;
    } catch {
      await this.ext.storage.local.remove(PERSISTENT_KEY);
      this.persistentUnlock = false;
      this.raw = this.key = this.data = this.writePrivateKey = null; this.writePublic = this.writeKeyId = null;
      return false;
    }
  }
  async expire() {
    const persistent = await this.ext.storage.local.get(PERSISTENT_KEY), persistentKey = persistent?.[PERSISTENT_KEY]?.key;
    if (typeof persistentKey === "string") {
      this.persistentUnlock = true;
      if (!this.data && await this.restorePersistent(persistentKey)) return false;
      if (this.data) return false;
    }
    const s = await this.ext.storage.session.get(SESSION_KEY), saved = s?.[SESSION_KEY];
    if (!saved) { this.raw = this.key = this.data = this.writePrivateKey = null; this.writePublic = this.writeKeyId = null; this.lastActivity = 0; return false; }
    if (this.now() - Number(saved.last_activity || 0) >= VAULT_IDLE_MS) { await this.clearSession(); return true; }
    return false;
  }
  async touch() {
    await this.expire();
    if (!this.raw) {
      const s = await this.ext.storage.session.get(SESSION_KEY), saved = s?.[SESSION_KEY];
      if (!saved?.key) throw fail("Хранилище заблокировано. Откройте его и введите мастер-фразу.", "vault_locked");
      this.raw = unb64(saved.key); this.key = await this.aesKey(this.raw, ["encrypt", "decrypt"]);
      const env = await this.readEnvelope(); this.data = await this.decryptEnvelope(env, this.raw);
      this.writePublic = env?.write_public_key || null; this.writeKeyId = env?.write_key_id || null;
      this.writePrivateKey = this.data.write_key ? await this.unwrapPrivate(this.data.write_key, this.raw) : null;
    }
    this.lastActivity = this.now();
    if (!this.persistentUnlock) await this.ext.storage.session.set({ [SESSION_KEY]: { key: b64(this.raw), last_activity: this.lastActivity } });
    return this.data;
  }
  async encryptCurrent(data = this.data, raw = this.raw) {
    // The AES key is already derived from the envelope's salt. Keep that KDF salt stable while entries change;
    // encryptData still generates a fresh GCM IV for every write. Passphrase changes/imports install a new key+salt.
    const previous = await this.readEnvelope();
    const salt = previous?.salt ? unb64(previous.salt) : randomBytes(this.crypto, 16);
    const iterations = previous?.iterations || PBKDF2_ITERATIONS;
    const env = await this.encryptData(data, raw, salt, iterations, this.writeMetadata(data)); await this.ext.storage.local.set({ [VAULT_KEY]: env }); this.data = data; return env;
  }
  async wrapPrivate(id, pkcs8, raw) {
    const iv = randomBytes(this.crypto, 12), key = await this.aesKey(raw, ["encrypt"]);
    const wrapped = await this.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(`aiworker-vault-private-key/1|${id}`) }, key, pkcs8);
    return { id, iv: b64(iv), wrapped_private: b64(new Uint8Array(wrapped)) };
  }
  async unwrapPrivateBytes(record, raw) {
    if (!record || typeof record.id !== "string") throw fail("Ключ записи хранилища повреждён.", "invalid_vault");
    try {
      const key = await this.aesKey(raw, ["decrypt"]), pkcs8 = new Uint8Array(await this.crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(record.iv), additionalData: encoder.encode(`aiworker-vault-private-key/1|${record.id}`) }, key, unb64(record.wrapped_private)));
      return pkcs8;
    } catch { throw fail("Не удалось открыть ключ записи хранилища.", "invalid_vault"); }
  }
  async unwrapPrivate(record, raw) {
    const pkcs8 = await this.unwrapPrivateBytes(record, raw);
      try { return await this.crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits", "deriveKey"]); }
    finally { pkcs8.fill(0); }
  }
  async createWriteKeypair(data, raw) {
    const pair = await this.crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits", "deriveKey"]);
    const publicRaw = new Uint8Array(await this.crypto.subtle.exportKey("raw", pair.publicKey));
    const pkcs8 = new Uint8Array(await this.crypto.subtle.exportKey("pkcs8", pair.privateKey));
    const id = randomId(this.crypto), record = await this.wrapPrivate(id, pkcs8, raw); pkcs8.fill(0);
    data.write_key = record; this.writePublic = b64(publicRaw); this.writeKeyId = id;
    this.writePrivateKey = await this.unwrapPrivate(record, raw);
  }
  async ensureWriteKeypair(data, raw, envelope = null) {
    const env = envelope || await this.readEnvelope();
    if (data.write_key && env?.write_key_id && env?.write_public_key && data.write_key.id === env.write_key_id) {
      this.writePublic = env.write_public_key; this.writeKeyId = env.write_key_id;
      this.writePrivateKey = await this.unwrapPrivate(data.write_key, raw); return false;
    }
    await this.createWriteKeypair(data, raw); return true;
  }
  async create(passphrase) {
    if (await this.readEnvelope()) throw fail("Хранилище уже создано.", "vault_exists");
    await this.ext.storage.local.remove(PERSISTENT_KEY);
    const salt = randomBytes(this.crypto, 16), raw = await this.derive(passphrase, salt);
    const profile = { id: randomId(this.crypto), name: "Личный", entries: [] };
    const data = normalizeData({ version: 1, active_profile_id: profile.id, password_policy: DEFAULT_POLICY, auto_generate: false, password_mode: "unique", profiles: [profile] });
    await this.createWriteKeypair(data, raw);
    const env = await this.encryptData(data, raw, salt, PBKDF2_ITERATIONS, this.writeMetadata(data)); await this.ext.storage.local.set({ [VAULT_KEY]: env }); await this.cache(raw, data);
    return this.summary();
  }
  async unlock(passphrase) {
    const env = await this.readEnvelope(); if (!env) throw fail("Хранилище ещё не создано.", "vault_missing");
    this.validateEnvelope(env); let raw = await this.derive(passphrase, unb64(env.salt), env.iterations), data;
    // a space copied before or after the phrase (AW-80): the phrase as typed first, then without the edge spaces
    try { data = await this.decryptEnvelope(env, raw); }
    catch (e) {
      if (e?.code !== "wrong_passphrase" || typeof passphrase !== "string" || passphrase.trim() === passphrase || passphrase.trim().length < 6) throw e;
      raw = await this.derive(passphrase.trim(), unb64(env.salt), env.iterations); data = await this.decryptEnvelope(env, raw);
    }
    this.writePublic = env.write_public_key || null; this.writeKeyId = env.write_key_id || null;
    const migrated = await this.ensureWriteKeypair(data, raw, env) || this.resealNeeded;
    if (migrated) { const next = await this.encryptData(data, raw, unb64(env.salt), env.iterations, this.writeMetadata(data)); await this.ext.storage.local.set({ [VAULT_KEY]: next }); }
    await this.cache(raw, data); await this.mergePending(); return this.summary();
  }
  async summary() {
    const data = this.data;
    const envelope = await this.readEnvelope();
    return { exists: !!envelope, unlocked: !!data, protection: this.persistentUnlock ? "none" : "master_phrase", profiles: data?.profiles.map((p) => ({ id: p.id, name: p.name, count: p.entries.length })) || [], active_profile_id: data?.active_profile_id || null, auto_generate: data?.auto_generate === true, password_policy: data ? { ...data.password_policy } : null,
      password_mode: data?.password_mode || (envelope?.password_mode === "preset" ? "preset" : "unique"), has_saved_password: !!(data?.shared_password || envelope?.password_mode === "preset") };
  }
  async status() {
    const expired = await this.expire();
    if (!expired && !this.data) {
      const s = await this.ext.storage.session.get(SESSION_KEY), saved = s?.[SESSION_KEY];
      if (saved?.key) {
        try {
          this.raw = unb64(saved.key); this.key = await this.aesKey(this.raw, ["encrypt", "decrypt"]);
          const env = await this.readEnvelope(); this.data = await this.decryptEnvelope(env, this.raw); this.writePublic = env?.write_public_key || null; this.writeKeyId = env?.write_key_id || null;
          this.writePrivateKey = this.data.write_key ? await this.unwrapPrivate(this.data.write_key, this.raw) : null; this.lastActivity = Number(saved.last_activity) || 0;
          if (this.writePrivateKey) await this.mergePending();
        }
        catch { await this.clearSession(); }
      }
    }
    const summary = await this.summary(), env = await this.readEnvelope();
    return { ...summary, state: !env ? "not_initialized" : summary.unlocked ? "unlocked" : "locked",
      auto_generate: summary.unlocked ? summary.auto_generate : env?.auto_generate === true,
      password_mode: summary.unlocked ? summary.password_mode : env?.password_mode === "preset" ? "preset" : "unique",
      write_only_available: !!(env?.write_key_id && env?.write_public_key), protection: summary.protection };
  }

  /** Owner-selected at-rest unlock behavior; the encrypted envelope format stays unchanged. */
  async setProtection(protection, passphrase = "", confirmation = "") {
    if (protection === "none") {
      await this.touch();
      await this.ext.storage.local.set({ [PERSISTENT_KEY]: { key: b64(this.raw), version: 1 } });
      await this.ext.storage.session.remove(SESSION_KEY); this.persistentUnlock = true;
      return this.summary();
    }
    if (protection !== "master_phrase") throw fail("Выберите способ защиты хранилища.", "invalid_protection");
    const data = await this.touch();
    if (typeof passphrase !== "string" || passphrase.length < 6 || passphrase.length > 1024) throw fail("Введите мастер-фразу длиной не менее 6 символов.", "weak_passphrase");
    if (passphrase !== confirmation) throw fail("Мастер-фразы не совпадают.", "passphrase_mismatch");
    const oldRaw = new Uint8Array(this.raw), salt = randomBytes(this.crypto, 16), raw = await this.derive(passphrase, salt);
    if (data.write_key && this.writePublic) {
      const pkcs8 = await this.unwrapPrivateBytes(data.write_key, oldRaw);
      try { data.write_key = await this.wrapPrivate(data.write_key.id, pkcs8, raw); } finally { pkcs8.fill(0); }
    }
    const next = await this.encryptData(data, raw, salt, PBKDF2_ITERATIONS, this.writeMetadata(data));
    // Never persist the new key: if cleanup is interrupted, the old key cannot open the new envelope.
    await this.ext.storage.local.set({ [VAULT_KEY]: next });
    try { await this.ext.storage.local.remove(PERSISTENT_KEY); } finally { await this.clearSession(); }
    return this.summary();
  }
  async credentialRef(entry) {
    const bytes = await this.crypto.subtle.digest("SHA-256", encoder.encode(`${entry.id}|${entry.origin}`));
    return `vault:${[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")}@${entry.origin}`;
  }
  meta(entry, profile) { return { credential_ref: entry.credential_ref, origin: entry.origin, account: entry.account, label: entry.label, created_at: entry.created_at, updated_at: entry.updated_at, profile, ...(entry.duplicate ? { duplicate: true, duplicate_reason: entry.duplicate_reason || "possible_duplicate" } : {}) }; }
  async entries(origin) {
    const exact = validateVaultOrigin(origin); if (!exact) throw fail("Разрешены только точные HTTPS-адреса без IP и IDN-доменов.", "invalid_origin");
    const d = await this.touch(), out = [];
    for (const p of d.profiles) for (const e of p.entries) if (e.origin === exact) out.push({ ...e, credential_ref: await this.credentialRef(e), profile: p.name });
    return out.map((e) => this.meta(e, e.profile)).sort((a, b) => a.account.localeCompare(b.account) || a.label.localeCompare(b.label));
  }
  async find({ origin, credential_ref, account }) {
    const exact = validateVaultOrigin(origin); if (!exact) throw fail("Разрешены только точные HTTPS-адреса без IP и IDN-доменов.", "invalid_origin");
    if ((typeof credential_ref !== "string" || !credential_ref) && (typeof account !== "string" || !account)) throw fail("Укажите credential_ref или account.", "invalid_argument");
    const d = await this.touch(), found = [];
    for (const p of d.profiles) for (const entry of p.entries) if (entry.origin === exact) {
      const ref = await this.credentialRef(entry);
      if ((credential_ref && ref === credential_ref) || (!credential_ref && entry.account === account)) found.push({ entry, profile: p, credential_ref: ref });
    }
    if (!found.length) throw fail("Запись для этого HTTPS-сайта не найдена.", "credential_not_found");
    if (found.length > 1) throw fail("Для этого логина найдено несколько записей. Укажите credential_ref из password_entries.", "credential_ambiguous");
    return found[0];
  }
  async createEntry({ origin, account, label, secret }) {
    return this.appendEntry({ origin, account, label, secret, operationId: `local-${randomId(this.crypto)}` });
  }
  async appendEntry({ origin, account, label, secret, operationId }) {
    const exact = validateVaultOrigin(origin); if (!exact) throw fail("Разрешены только точные HTTPS-адреса без IP и IDN-доменов.", "invalid_origin");
    if (typeof account !== "string" || !account.trim() || account.length > 254 || typeof label !== "string" || !label.trim() || label.length > 80 || typeof secret !== "string" || !secret)
      throw fail("Введите логин и название записи в окне расширения.", "invalid_entry");
    const opId = `${operationId || `local-${randomId(this.crypto)}`}`.slice(0, 120), env = await this.readEnvelope();
    if (!env) throw fail("Хранилище ещё не создано.", "vault_missing");
    this.validateEnvelope(env);
    if (!env.write_key_id || !env.write_public_key) throw fail("Один раз разблокируйте хранилище, чтобы включить запись без мастер-фразы.", "vault_locked");
    const d = this.data, existing = d?.profiles.flatMap((p) => p.entries).find((e) => e.operation_id === opId);
    if (existing) return { entry: { ...existing, credential_ref: await this.credentialRef(existing) }, profile: d.profiles.find((p) => p.entries.includes(existing))?.name || "Личный" };
    const cached = this.pendingResults.get(opId);
    if (cached) {
      if (cached.entry.secret !== secret) throw fail("Операция уже сохранила другой пароль; повторять заполнение нельзя.", "idempotency_conflict");
      return { entry: { ...cached.entry, credential_ref: await this.credentialRef(cached.entry) }, profile: cached.profile, queued: !this.data };
    }
    const now = new Date(this.now()).toISOString(), entry = { id: randomId(this.crypto), origin: exact, account: account.trim(), label: label.trim(), created_at: now, updated_at: now, secret, operation_id: opId };
    let append;
    const run = this.appendQueue.then(async () => {
      const stored = await this.ext.storage.local.get(PENDING_KEY), pending = Array.isArray(stored?.[PENDING_KEY]) ? stored[PENDING_KEY] : [];
      const prior = pending.find((x) => x?.operation_id === opId);
      if (prior) throw fail("Операция уже добавила зашифрованную запись; сначала разблокируйте хранилище.", "idempotency_conflict");
      append = await this.encryptAppend(entry, env);
      await this.ext.storage.local.set({ [PENDING_KEY]: [...pending, append] });
    });
    // the queue only orders writes: one refused append fails its own operation, never the ones after it
    this.appendQueue = run.catch(() => {});
    await run;
    if (this.data) await this.mergePending();
    const saved = this.data?.profiles.flatMap((p) => p.entries).find((e) => e.operation_id === opId) || entry;
    const profile = this.data?.profiles.find((p) => p.entries.some((e) => e.id === saved.id))?.name || "Личный";
    this.pendingResults.set(opId, { entry: saved, profile });
    return { entry: { ...saved, credential_ref: await this.credentialRef(saved) }, profile, queued: !this.data };
  }
  async encryptAppend(entry, env) {
    const publicKey = await this.crypto.subtle.importKey("raw", unb64(env.write_public_key), { name: "ECDH", namedCurve: "P-256" }, false, []);
    const pair = await this.crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey"]);
    const ephemeralPublic = new Uint8Array(await this.crypto.subtle.exportKey("raw", pair.publicKey));
    const key = await this.crypto.subtle.deriveKey({ name: "ECDH", public: publicKey }, pair.privateKey, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = randomBytes(this.crypto, 12), aad = encoder.encode(`aiworker-vault-append/1|${env.write_key_id}|${entry.operation_id}`);
    const ciphertext = await this.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, encoder.encode(JSON.stringify(entry)));
    return { operation_id: entry.operation_id, key_id: env.write_key_id, ephemeral_public: b64(ephemeralPublic), iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)), created_at: entry.created_at };
  }
  async decryptAppend(item) {
    if (!this.writePrivateKey || item?.key_id !== this.writeKeyId) throw fail("Отложенная запись относится к другому ключу хранилища.", "invalid_pending_append");
    try {
      const ephemeral = await this.crypto.subtle.importKey("raw", unb64(item.ephemeral_public), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const key = await this.crypto.subtle.deriveKey({ name: "ECDH", public: ephemeral }, this.writePrivateKey, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
      const aad = encoder.encode(`aiworker-vault-append/1|${item.key_id}|${item.operation_id}`);
      const plain = await this.crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(item.iv), additionalData: aad }, key, unb64(item.ciphertext));
      const entry = JSON.parse(decoder.decode(plain));
      if (entry?.operation_id !== item.operation_id || !validateVaultOrigin(entry.origin) || typeof entry.secret !== "string") throw fail("Отложенная запись хранилища повреждена.", "invalid_pending_append");
      return entry;
    } catch (e) { if (e?.code === "invalid_pending_append") throw e; throw fail("Не удалось открыть отложенную запись хранилища.", "invalid_pending_append"); }
  }
  async mergePending() {
    if (!this.data || !this.writePrivateKey) return { merged: 0, duplicates: 0 };
    const run = this.appendQueue.then(() => this.mergePendingNow());
    this.appendQueue = run.catch(() => {});
    return run;
  }
  async mergePendingNow() {
    if (!this.data || !this.writePrivateKey) return { merged: 0, duplicates: 0 };
    const stored = await this.ext.storage.local.get(PENDING_KEY), pending = Array.isArray(stored?.[PENDING_KEY]) ? stored[PENDING_KEY] : [];
    if (!pending.length) return { merged: 0, duplicates: 0 };
    let merged = 0, duplicates = 0, changed = false;
    for (const item of pending) {
      const opId = `${item?.operation_id || ""}`;
      if (!opId || this.data.processed_operations.includes(opId)) continue;
      const entry = await this.decryptAppend(item);
      if (this.data.processed_operations.includes(opId)) continue;
      const existing = this.data.profiles.flatMap((p) => p.entries);
      const sameAccount = existing.find((e) => e.origin === entry.origin && e.account.toLowerCase() === entry.account.toLowerCase());
      const sameSecret = existing.find((e) => e.secret === entry.secret);
      if (sameAccount || sameSecret) {
        const reason = sameSecret ? "same_password" : "same_origin_account";
        entry.duplicate = true; entry.duplicate_reason = reason;
        for (const old of existing.filter((e) => sameSecret ? e.secret === entry.secret : e.origin === entry.origin && e.account.toLowerCase() === entry.account.toLowerCase())) {
          old.duplicate = true; old.duplicate_reason = reason;
        }
        duplicates++;
      }
      const profile = this.data.profiles.find((p) => p.id === this.data.active_profile_id) || this.data.profiles[0];
      profile.entries.push(entry); this.data.processed_operations.push(opId); merged++; changed = true;
    }
    if (changed) { this.data.processed_operations = this.data.processed_operations.slice(-500); await this.encryptCurrent(); }
    await this.ext.storage.local.remove(PENDING_KEY);
    return { merged, duplicates };
  }
  operationEntry(operationId) {
    const opId = `${operationId || ""}`, cached = this.pendingResults.get(opId)?.entry;
    return cached || this.data?.profiles.flatMap((p) => p.entries).find((e) => e.operation_id === opId) || null;
  }
  async generateUnique(origin, constraints = {}) {
    const env = await this.readEnvelope(); if (!env) throw fail("Хранилище ещё не создано.", "vault_missing");
    if (!env.write_public_key || !env.write_key_id) throw fail("Один раз разблокируйте хранилище, чтобы включить запись без мастер-фразы.", "vault_locked");
    const d = this.data, policy = d?.password_policy || normalizePolicy(env.write_policy || DEFAULT_POLICY), used = new Set(d?.profiles.flatMap((p) => p.entries.map((e) => e.secret)) || []);
    for (let i = 0; i < (d ? 20 : 1); i++) { const secret = generatePassword(this.crypto, policy, constraints); if (!used.has(secret)) return secret; }
    throw fail("Не удалось создать уникальный пароль. Настройте генератор и повторите.", "duplicate_secret");
  }
  async reveal(entryId, passphrase) {
    const env = await this.readEnvelope(); if (!env) throw fail("Хранилище ещё не создано.", "vault_missing");
    this.validateEnvelope(env); const raw = await this.derive(passphrase, unb64(env.salt), env.iterations), d = await this.decryptEnvelope(env, raw);
    for (const p of d.profiles) { const e = p.entries.find((x) => x.id === entryId); if (e) return { secret: e.secret }; }
    throw fail("Запись не найдена.", "entry_not_found");
  }
  async changePassphrase(oldPassphrase, newPassphrase) {
    const env = await this.readEnvelope(); if (!env) throw fail("Хранилище ещё не создано.", "vault_missing");
    this.validateEnvelope(env); const oldRaw = await this.derive(oldPassphrase, unb64(env.salt), env.iterations), data = await this.decryptEnvelope(env, oldRaw);
    this.writePublic = env.write_public_key || null; this.writeKeyId = env.write_key_id || null;
    const salt = randomBytes(this.crypto, 16), raw = await this.derive(newPassphrase, salt);
    if (data.write_key && this.writePublic) {
      const pkcs8 = await this.unwrapPrivateBytes(data.write_key, oldRaw);
      try { data.write_key = await this.wrapPrivate(data.write_key.id, pkcs8, raw); } finally { pkcs8.fill(0); }
    }
    const next = await this.encryptData(data, raw, salt, PBKDF2_ITERATIONS, this.writeMetadata(data));
    await this.ext.storage.local.set({ [VAULT_KEY]: next }); await this.cache(raw, data); return this.summary();
  }
  async exportEncrypted() { const env = await this.readEnvelope(); if (!env) throw fail("Хранилище ещё не создано.", "vault_missing"); return structuredClone(env); }
  async importEncrypted(envelope, passphrase) {
    this.validateEnvelope(envelope); const raw = await this.derive(passphrase, unb64(envelope.salt), envelope.iterations), data = await this.decryptEnvelope(envelope, raw);
    this.writePublic = envelope.write_public_key || null; this.writeKeyId = envelope.write_key_id || null;
    const migrated = await this.ensureWriteKeypair(data, raw, envelope);
    const next = migrated ? await this.encryptData(data, raw, unb64(envelope.salt), envelope.iterations, this.writeMetadata(data)) : structuredClone(envelope);
    await this.ext.storage.local.set({ [VAULT_KEY]: next }); await this.ext.storage.local.remove(PENDING_KEY); await this.cache(raw, data); return this.summary();
  }
  async saveSettings({ password_policy, active_profile_id, auto_generate, password_mode, shared_password } = {}) {
    const d = await this.touch();
    if (typeof auto_generate === "boolean") d.auto_generate = auto_generate;   // exposed as a non-secret preference; local confirmation depends on the owner's extension setting
    if (password_policy) d.password_policy = normalizePolicy(password_policy);
    if (password_mode !== undefined && !["unique", "preset"].includes(password_mode)) throw fail("Выберите способ создания пароля.", "invalid_password_mode");
    if (typeof shared_password === "string") {
      if (shared_password.length < 8 || shared_password.length > 1024) throw fail("Заданный пароль должен содержать от 8 до 1024 символов.", "invalid_shared_password");
      d.shared_password = shared_password;
    }
    if (password_mode) d.password_mode = password_mode;
    if (d.password_mode === "unique") d.shared_password = "";
    if (d.password_mode === "preset" && !d.shared_password) throw fail("Введите заранее заданный пароль и сохраните его в хранилище.", "password_required");
    if (active_profile_id && !d.profiles.some((p) => p.id === active_profile_id)) throw fail("Профиль не найден.", "profile_not_found");
    if (active_profile_id) d.active_profile_id = active_profile_id;
    await this.encryptCurrent(); return this.summary();
  }
  async passwordFillSettings() {
    const envelope = await this.readEnvelope(); if (!envelope) throw fail("Хранилище ещё не создано.", "vault_missing");
    const mode = this.data?.password_mode || (envelope.password_mode === "preset" ? "preset" : "unique");
    if (mode !== "preset") return { mode: "unique" };
    const d = await this.touch();
    if (!d.shared_password) throw fail("Хранилище не содержит заранее заданный пароль.", "vault_locked");
    return { mode: "preset", secret: d.shared_password };
  }
  async createProfile(name) {
    const d = await this.touch(), clean = `${name || ""}`.trim(); if (!clean || clean.length > 80) throw fail("Название профиля — до 80 символов.", "invalid_profile");
    if (d.profiles.some((p) => p.name.toLowerCase() === clean.toLowerCase())) throw fail("Профиль с таким названием уже есть.", "duplicate_profile");
    const p = { id: randomId(this.crypto), name: clean, entries: [] }; d.profiles.push(p); d.active_profile_id = p.id; await this.encryptCurrent(); return this.summary();
  }
  async renameProfile(id, name) {
    const d = await this.touch(), p = d.profiles.find((x) => x.id === id), clean = `${name || ""}`.trim();
    if (!p || !clean || clean.length > 80 || d.profiles.some((x) => x.id !== id && x.name.toLowerCase() === clean.toLowerCase())) throw fail("Проверьте название профиля.", "invalid_profile");
    p.name = clean; await this.encryptCurrent(); return this.summary();
  }
  async deleteProfile(id) {
    const d = await this.touch(); if (d.profiles.length < 2) throw fail("Нельзя удалить последний профиль.", "last_profile");
    const at = d.profiles.findIndex((p) => p.id === id); if (at < 0) throw fail("Профиль не найден.", "profile_not_found");
    d.profiles.splice(at, 1); if (d.active_profile_id === id) d.active_profile_id = d.profiles[0].id; await this.encryptCurrent(); return this.summary();
  }
  async listAll() {
    const d = await this.touch();
    return d.profiles.map((p) => ({ id: p.id, name: p.name, active: p.id === d.active_profile_id, entries: p.entries.map((e) => ({ id: e.id, origin: e.origin, account: e.account, label: e.label, created_at: e.created_at, updated_at: e.updated_at,
      ...(e.duplicate ? { duplicate: true, duplicate_reason: e.duplicate_reason || "possible_duplicate" } : {}) })) }));
  }
  async deleteEntry(profileId, entryId) {
    const d = await this.touch(), p = d.profiles.find((x) => x.id === profileId); if (!p) throw fail("Профиль не найден.", "profile_not_found");
    const n = p.entries.length; p.entries = p.entries.filter((e) => e.id !== entryId); if (n === p.entries.length) throw fail("Запись не найдена.", "entry_not_found");
    await this.encryptCurrent(); return this.summary();
  }
}

/** Extension-page helper; the service worker also validates the exact sender URL and the pending nonce. */
export function sendConfirmationFromTrustedClick(event, send, message) {
  if (!event?.isTrusted) return false;
  return send(message);
}
