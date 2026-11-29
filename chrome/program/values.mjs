// Values of a site-task program (ADR 094): variables, templates, conditions, the small data commands. Plain functions of
// plain data — the node and the browser extension (ADR 098) compute them the same way.

/** A short, JSON-safe look at a variable for the test report: long texts cut, lists as their size and first elements. */
export function preview(v, depth = 0) {
  if (v == null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 400 ? v.slice(0, 400) + "…" : v;
  if (Array.isArray(v)) return depth > 1 ? `[список: ${v.length}]` : { _list: v.length, first: v.slice(0, 3).map((x) => preview(x, depth + 1)) };
  if (typeof v === "object") {
    if (depth > 2) return "{…}";
    const out = {}; let n = 0;
    for (const k of Object.keys(v)) { if (++n > 25) { out["…"] = `ещё ${Object.keys(v).length - 25}`; break; } out[k] = preview(v[k], depth + 1); }
    return out;
  }
  return `${v}`.slice(0, 200);
}

/** A bounded, JSON-safe view used by block-test reports in both runtimes. */
export function blockPreview(value, depth = 0) {
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}… [обрезано]` : value;
  if (value == null || typeof value !== "object") return value;
  if (depth >= 8) return "…";
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => blockPreview(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 80).map(([key, item]) => [key, blockPreview(item, depth + 1)]));
}

// the same text for the same object whatever the order of its fields, as Python's json.dumps(sort_keys=True,
// ensure_ascii=False, separators=(",", ":")) in the Telegram runtime: dedupe of whole elements agrees on both
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);
export function setPath(vars, path, value) {
  const parts = `${path || ""}`.split(".");
  if (!parts[0] || parts.some((k) => UNSAFE.has(k))) return;
  let cur = vars;
  for (const k of parts.slice(0, -1)) { if (cur[k] === null || typeof cur[k] !== "object") cur[k] = {}; cur = cur[k]; }
  cur[parts[parts.length - 1]] = value;
}
export function nestDotted(vars) {
  for (const k of Object.keys(vars)) if (k.includes(".")) { const v = vars[k]; delete vars[k]; setPath(vars, k, v); }
}
export function getPath(vars, path) {
  return `${path || ""}`.split(".").reduce((v, k) => (v == null ? undefined : v[k]), vars);
}
// {{x}}, and filters: {{x|url}} (for an address), {{list|count}}, {{x|json}}, {{x|lower}}, {{x|upper}}, {{x|trim}}
const PLACEHOLDER = /\{\{\s*([a-zA-Z_][\w.]*)\s*(?:\|\s*(url|count|json|lower|upper|trim)\s*)?\}\}/g;
/** JSON of a value with every string well-formed (see wellFormed). */
export const jsonText = (v) => {
  const normalize = (x, seen = new WeakMap()) => {
    if (typeof x === "string") return wellFormed(x);
    if (!x || typeof x !== "object") return x;
    if (typeof x.toJSON === "function") return normalize(x.toJSON(), seen);
    if (seen.has(x)) return seen.get(x);
    if (Array.isArray(x)) {
      const out = []; seen.set(x, out);
      for (const item of x) out.push(normalize(item, seen));
      return out;
    }
    const out = {}; seen.set(x, out);
    for (const [key, item] of Object.entries(x)) Object.defineProperty(out, wellFormed(key), {
      value: normalize(item, seen), enumerable: true, configurable: true, writable: true,
    });
    return out;
  };
  return JSON.stringify(normalize(v ?? null));
};   /* wellFormed: below, «the body of a request to the core» */
export function template(value, vars, esc = (t) => t) {
  return `${value ?? ""}`.replace(PLACEHOLDER, (_, p, f) => {
    const v = getPath(vars, p);
    if (v == null || v === "") {
      const account = p.match(/^account\.([A-Za-z0-9_]{1,64})$/);
      if (account && account[1] !== account[1].toUpperCase()) throw new Error(`имя переменной аккаунта должно быть в верхнем регистре: ${account[1]}`);
      if (account) throw new Error(`нет переменной аккаунта ${account[1]} — добавьте в Настройки → Переменные`);
      const task = p.match(/^task\.([A-Za-z][A-Za-z0-9_]{0,39})$/);
      if (task) throw new Error(`нет переменной задания ${task[1]} — добавьте её в блок «Переменные задания» на странице задания`);
      if (["company.name", "company.site", "company.email", "owner.name", "owner.email"].includes(p)) throw new Error(`нет данных профиля для переменной ${p} — заполните профиль компании`);
    }
    if (f === "count") return `${Array.isArray(v) ? v.length : (v && typeof v === "object" ? Object.keys(v).length : (v == null || v === "" ? 0 : 1))}`;
    const t = v == null ? "" : (typeof v === "object" ? jsonText(v) : `${v}`);
    return esc(f === "url" ? encodeURIComponent(t) : f === "json" ? jsonText(v) : f === "lower" ? t.toLowerCase() : f === "upper" ? t.toUpperCase() : f === "trim" ? t.trim() : t, f);
  });
}
/** A value put into a JSON body of «Запрос к API»: a string inside its quotes is escaped, {{x|json}} goes in as JSON. */
export const escapeJsonString = (t, f) => (f === "json" ? t : JSON.stringify(wellFormed(`${t}`)).slice(1, -1));
/**
 * The body of «Запрос к API» as JSON: a value inside "…" is escaped as a string, a list or an object put outside quotes
 * («"links":{{page.links}}») goes in as JSON — escaped as a string it made «[{\"href\"…» and Gloap refused the body with
 * 400 rest_invalid_json on every page with links (R27433, 19.11.2026); an empty list «[]» had hidden it.
 */
export function templateJsonBody(value, vars) {
  const src = `${value ?? ""}`; let out = "", last = 0, inString = false, scanned = 0;
  for (const m of src.matchAll(PLACEHOLDER)) {
    for (let i = scanned; i < m.index; i++) { const c = src[i]; if (inString && c === "\\") { i++; continue; } if (c === '"') inString = !inString; }
    scanned = m.index + m[0].length;
    const v = getPath(vars, m[1]);
    out += src.slice(last, m.index) + (!inString && !m[2] && v && typeof v === "object" ? jsonText(v) : template(m[0], vars, escapeJsonString));
    last = scanned;
  }
  return out + src.slice(last);
}
export const escapeHtml = (t) => `${t}`.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** «Вычислить»: numbers, variables, + - * / ( ) and ceil() only — never code. */
export function calc(expr, vars) {
  const e = template(expr, vars).replace(/,/g, ".");
  if (!/^[\d\s+\-*/().a-z_]+$/i.test(e)) throw new Error(`в выражении «${e.slice(0, 60)}» не только числа`);
  const tokens = e.match(/ceil|\d+(?:\.\d+)?|[-+*/()]/gi) || []; let i = 0;
  const num = () => {
    const t = tokens[i++];
    if (t === "ceil") { if (tokens[i++] !== "(") throw new Error("неверный вызов ceil()"); const v = sum(); if (tokens[i++] !== ")") throw new Error("неверный вызов ceil()"); return Math.ceil(v); }
    if (t === "(") { const v = sum(); if (tokens[i++] !== ")") throw new Error("неверная скобка"); return v; }
    if (t === "-") return -num();
    return Number(t);
  };
  const prod = () => { let v = num(); while (tokens[i] === "*" || tokens[i] === "/") { const op = tokens[i++], r = num(); v = op === "*" ? v * r : v / r; } return v; };
  const sum = () => { let v = prod(); while (tokens[i] === "+" || tokens[i] === "-") { const op = tokens[i++], r = prod(); v = op === "+" ? v + r : v - r; } return v; };
  const v = sum(); if (i !== tokens.length) throw new Error("неверное арифметическое выражение"); if (!Number.isFinite(v)) throw new Error("результат не число"); return Math.round(v * 1e6) / 1e6;
}
/** «Разобрать дату»: 31.12.2026, 2026-12-31, «Dec 31, 2026» → 2026-12-31 (+ days). */
export function parseDate(text, addDays = 0) {
  const t = `${text ?? ""}`.trim(); let d = null, m;
  if ((m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/))) d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  else if ((m = t.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/))) d = new Date(Date.UTC(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[2] - 1, +m[1]));
  else { const x = Date.parse(t); if (!Number.isNaN(x)) d = new Date(x); }
  if (!d || Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + (addDays | 0));
  return d.toISOString().slice(0, 10);
}
/** «Подобрать вариант из списка»: the most similar option (words in common, then letters in common). */
export function bestMatch(value, options) {
  const norm = (x) => `${x}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const v = norm(value), vw = v.split(" ").filter(Boolean); let best = "", score = 0;
  for (const o of options) {
    const n = norm(o); if (!n) continue;
    if (n === v) return `${o}`;
    const words = vw.filter((w) => n.split(" ").some((x) => x.startsWith(w) || w.startsWith(x))).length / Math.max(1, vw.length);
    const grams = (s) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
    const a = grams(v), b = grams(n); const common = [...a].filter((g) => b.has(g)).length / Math.max(1, Math.max(a.size, b.size));
    const sc = words * 0.6 + common * 0.4 + (n.includes(v) || v.includes(n) ? 0.2 : 0);
    if (sc > score) { score = sc; best = `${o}`; }
  }
  return score >= 0.35 ? best : "";
}
export function condition(cond, vars) {
  let v = getPath(vars, cond.var);
  // «оценка ≥ 90» written against the decide result itself ({score, action, reason}): its percentage is compared — the
  // object as a number was NaN, so the branch never ran (task 7's «Сохранить» with «Как показать», 19.10.2026)
  if (("gte" in cond || "lte" in cond) && v && typeof v === "object" && "score" in v) v = v.score;
  if ("eq" in cond) return `${v ?? ""}` === `${cond.eq}`;
  if ("ne" in cond) return `${v ?? ""}` !== `${cond.ne}`;
  if ("eq_var" in cond) return `${v ?? ""}` === `${getPath(vars, cond.eq_var) ?? ""}`;
  if ("ne_var" in cond) return `${v ?? ""}` !== `${getPath(vars, cond.ne_var) ?? ""}`;
  if ("gte" in cond) return Number(v) >= Number(cond.gte);
  if ("lte" in cond) return Number(v) <= Number(cond.lte);
  if ("lt" in cond) return Number(v) < Number(cond.lt);
  if ("contains" in cond) {
    const normalize = (value) => `${value ?? ""}`.replace(/\s+/gu, " ").trim().toLowerCase();
    return normalize(v).includes(normalize(cond.contains));
  }
  return !!v && !(Array.isArray(v) && !v.length);
}
export function hostAllowed(url, domains) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch { return false; }
}
/** A path inside a JSON value: «data.jobs», «salary.min», «tags[0]», «[0].id»; __proto__ and the like are never read. */
export function getJsonPath(v, path) {
  const p = `${path ?? ""}`.trim();
  if (!p) return v;
  const parts = p.replace(/\[(\d+)\]/g, ".$1").split(".").filter((x) => x !== "");
  let cur = v;
  for (const k of parts) {
    if (cur == null || typeof cur !== "object" || UNSAFE.has(k) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/**
 * «Ключи доступа» of a task never leave the runtime in the clear: every value (and its URL- and JSON-escaped forms) becomes
 * *** in any string of a log row, an error, a step result, a report or a snapshot for the model. The value is copied, not
 * changed; a value shorter than 4 characters is not looked for (it would blank out ordinary words).
 */
/* raw, as a URL part, as a form-encoded query value (URLSearchParams: space → +, ~!'() escaped) and JSON-escaped */
export function makeRedactor(secrets) {
  const raw = Object.entries(secrets || {}).flatMap(([name, value]) => {
    const text = `${value ?? ""}`;
    return text.length >= (name.startsWith("__sensitive_account_") || name.startsWith("__sensitive_task_") ? 1 : 4) ? [text] : [];
  });
  const vals = [...new Set(raw.flatMap((x) => [x, encodeURIComponent(x), new URLSearchParams({ k: x }).toString().slice(2), JSON.stringify(x).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  if (!vals.length) return (v) => v;
  const one = (t) => { let s = t; for (const x of vals) if (s.includes(x)) s = s.split(x).join("***"); return s; };
  const walk = (v, depth) => {
    if (typeof v === "string") return one(v);
    if (v == null || typeof v !== "object" || depth > 40 || v instanceof Uint8Array) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out = {};
    for (const k of Object.keys(v)) out[one(k)] = walk(v[k], depth + 1);
    return out;
  };
  return (v) => walk(v, 0);
}

/** Apply the existing SetupAssistant secret and PersonaStorages OTP detectors to extracted mail fields. */
export function maskSensitiveData(value) {
  const maskText = (raw) => {
    let text = `${raw ?? ""}`;
    text = text.replace(/(?:password\s+reset|reset\s+(?:your\s+)?password|reset-password|password-reset)[^\n]{0,120}?https?:\/\/[^\s<>"']+/giu, "[REDACTED_PASSWORD_RESET_LINK]");
    text = text.replace(/https?:\/\/[^\s<>"']+/giu, (url) => /(?:^|[/?#_.-])(?:reset|recover(?:y)?|password[-_/]?reset)(?:[/?#_.=-]|$)|[?&](?:token|code|otp|secret|key|reset)=/iu.test(url) ? "[REDACTED_PASSWORD_RESET_LINK]" : url);
    text = text.replace(/((?:pass|pwd|token|secret|api_?key|otp|one_time_code|verification_code|reset_token)[a-z_\-]*=)[^&\s]+/giu, "$1[REDACTED]");
    text = text.replace(/("(?:[a-z_\-]*(?:pass|pwd|token|secret|api_?key|otp|code)[a-z_\-]*)"\s*:\s*")[^"]*(")/giu, "$1[REDACTED]$2");
    text = text.replace(/(?<![\p{L}\p{N}_])(password|passwd|pwd|pass|passcode|pin(?:[ -]?code)?|cvv2?|cvc2?|otp|one[ -]time code|пароль|пароля|паролем|пин|пин[ -]?код|код из смс|одноразовый код)\s*[:=]\s*[^\s,;]+/giu, "$1: [REDACTED]");
    text = text.replace(/(?<![\p{L}\p{N}_])(?:your\s+)?(?:one[- ]time|verification|security|login|confirmation)\s+(?:code|passcode|pin)(?:\s+(?:is|:)\s*|\s+is\s+|\s*[:=]\s*)[A-Z0-9-]{4,12}\b/giu, "[REDACTED_OTP]");
    text = text.replace(/(?<![\p{L}\p{N}_])(?:otp|код из смс|одноразовый код)(?:\s+(?:is|code))?\s*[:=]?\s*[A-Z0-9-]{4,12}\b/giu, "[REDACTED_OTP]");
    text = text.replace(/(?<![\p{L}\p{N}_])(bearer|token|токен|api[ _-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|секрет|ключ(?:\s+(?:api|апи|доступа))?|password|пароль|x-api-key)(\s*[:=]\s*|\s+)["']?([^\s"'<> ,;&\]]{8,})/giu, (all, label, sep, secret) => {
      if (/^(?:https?:\/\/|www\.)/iu.test(secret) || secret.startsWith("[ключ#")) return all;
      if (!/[:=]/u.test(sep) && (/^[A-Z][A-Z0-9_]*$/u.test(secret) && !/(?:\d.*){3}/u.test(secret) || /^\p{L}+$/u.test(secret))) return all;
      return `${label}${sep}[REDACTED_SECRET]`;
    });
    text = text.replace(/(?<![\p{L}\p{N}_])([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS)[A-Z0-9_]*)(\s*[:=]\s*|\s+)["']?([^\s"'<> ,;&\]]{6,})/gu, "$1$2[REDACTED_SECRET]");
    text = text.replace(/\b(?:eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|(?:ghp|gho|github_pat|xox[abp]|AKIA)[A-Za-z0-9_]{12,}|(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{12,})\b/gu, "[REDACTED_SECRET]");
    text = text.replace(/(?<![\w:\/.#@])[A-Za-z0-9_+=~-]{24,}(?![\w\/.@-])/gu, (candidate) => {
      const value = candidate.trim();
      if (!/[A-Za-z]/u.test(value) || !/\d/u.test(value) || new Set(value).size < 10 || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) return candidate;
      if (!value.split(/[-_]/u).every((part) => part !== "" && !/^[A-Za-z]+$/u.test(part) && !/^\d+$/u.test(part))) return candidate;
      return "[REDACTED_SECRET]";
    });
    return text;
  };
  const walk = (item, depth = 0) => {
    if (typeof item === "string") return maskText(item);
    if (item == null || typeof item !== "object" || depth > 40 || item instanceof Uint8Array) return item;
    if (Array.isArray(item)) return item.map((entry) => walk(entry, depth + 1));
    const out = {};
    for (const [key, entry] of Object.entries(item)) {
      if (/^(?:password|passwd|pwd|passcode|pin|otp|token|secret|api_?key|reset_token)$/i.test(key)) out[key] = "[REDACTED]";
      else out[maskText(key)] = walk(entry, depth + 1);
    }
    return out;
  };
  return walk(value);
}

/**
 * ADR 143: the platform's trial keys of a job (job.shared_keys: name → {host, hosts, slot, budget, ref, value, exhausted, busy}; hosts — ADR 144).
 * Every value a run may blank out: the task's keys and the trial keys; the trial values are never task keys (the api step
 * fills them only into the template's slot, see Interpreter.apiRequest).
 */
export function redactionSecrets(job) {
  const out = { ...(job?.secrets || {}) };
  for (const [i, proxy] of (Array.isArray(job?.proxies) ? job.proxies : []).entries()) {
    if (typeof proxy === "string" && proxy) out[`__sensitive_account_proxy_${i}`] = proxy;
  }
  for (const name of job?.sensitive_account_variables || []) {
    const value = job?.account_variables?.[name];
    if (typeof value === "string" && value !== "") out[`__sensitive_account_${name}`] = value;
  }
  for (const [name, value] of Object.entries(job?.task_variables || {})) {
    if (typeof value === "string" && value !== "") out[`__sensitive_task_${name}`] = value;
  }
  for (const [n, e] of Object.entries(job?.shared_keys || {})) if (e && typeof e.value === "string") out[`__shared_${n}`] = e.value;
  return out;
}
/** What the report books for the trial keys (ADR 143): the calls each reservation made and whether the provider said the quota is gone. */
export function sharedUsage(job) {
  return Object.entries(job?.shared_keys || {}).filter(([, e]) => e && e.ref).map(([name, e]) => ({ ref: e.ref, name, calls: Number(e.used) || 0, exhausted: !!e.quota }));
}

// ── the body of a request to the core ───────────────────────────────────────
// a string cut in the middle of an emoji (a lone UTF-16 surrogate, from any .slice() of a page's text) is written by
// JSON.stringify as "\ud83d", which PHP's json_decode refuses: the WHOLE body was lost, run_id with it, and every retry got
// 404 «No query results for model [AutomationRun]» (task #4, run 1322, 21.10.2026). U+FFFD takes its place.
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export const wellFormed = (s) => (typeof s.toWellFormed === "function" ? s.toWellFormed() : s.replace(LONE, "�"));
/** The first n characters (code points, as the core's mb_substr counts) of a well-formed string: never half an emoji. */
export function cutChars(s, n) {
  if (s.length <= n) return s;
  let i = 0;
  for (let c = 0; i < s.length && c < n; c += 1) { const x = s.charCodeAt(i); i += x >= 0xd800 && x <= 0xdbff && i + 1 < s.length ? 2 : 1; }
  return i >= s.length ? s : s.slice(0, i);
}
/** No clip of the core keeps more of one string (Automations::clip ≤ 100000): a longer one is cut here, losing nothing. */
export const CORE_STRING_MAX = 100000;
/** The JSON a runtime sends to the core: every string and key well-formed, strings cut to `cap` characters (0: never, a file's data). */
export function coreJson(body, cap = CORE_STRING_MAX) {
  return JSON.stringify(body ?? {}, function (k, v) {
    // bytes are whole or worthless: a cut «…_base64» picture was refused by the core (422 invalid clean video cover)
    if (typeof v === "string" && (/_base64$/.test(k) || (k === "base64" && this?.mime_type))) return v;
    if (typeof v === "string") { const s = wellFormed(v), t = cap ? cutChars(s, cap) : s; return t === s ? s : `${t}…`; }
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).some((x) => wellFormed(x) !== x)) return Object.fromEntries(Object.entries(v).map(([x, y]) => [wellFormed(x), y]));
    return v;
  });
}
/**
 * What the core keeps of a snapshot or a step's result (Automations::clip): the whole when its JSON fits in max characters,
 * else every string over 400 characters cut to max(200, max/20). Made here, the same cut sends no more than the core keeps
 * and loses nothing of it (the core's clip of this gives the same); its last step, the JSON itself cut to max, stays there.
 */
export function clipJson(v, max) {
  let n = 0;
  for (const _ of JSON.stringify(v ?? null) ?? "") if (++n > max) break;
  if (n <= max) return v;
  const cut = Math.max(200, Math.floor(max / 20));
  const str = (s) => (cutChars(s, 400) === s ? s : `${cutChars(s, cut)}…`);
  const walk = (x) => typeof x === "string" ? str(wellFormed(x)) : Array.isArray(x) ? x.map(walk) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y)])) : x;
  return walk(v);
}
export const keyOf = (row, key) => `${row?.[key] || row?.url || row?.id || row?.title || JSON.stringify(row).slice(0, 180)}`.slice(0, 190);

const FACEBOOK_GROUP_ROUTES = new Set(["create", "discover", "feed", "groups_home", "joins", "search", "your_groups", "yours"]);

/** Identity of a direct Facebook group URL. Keep the caller's original URL for navigation. */
export function facebookGroupKey(raw) {
  if (typeof raw !== "string") return "";
  const match = /^https?:\/\/(?:(?:www|m|mbasic|web)\.)?facebook\.com\/groups\/((?:[a-z0-9._-]|%[0-9a-f]{2}){1,150})\/?(?:[?#].*)?$/i.exec(raw.trim());
  if (!match) return "";
  const group = match[1].replace(/%([0-9a-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).toLowerCase();
  // Encoded delimiters and non-group routes are outside this identity scheme. A slug and a numeric ID
  // can refer to the same group, but only Facebook can establish that mapping.
  if (!/^[a-z0-9._-]*[a-z0-9][a-z0-9._-]*$/.test(group) || FACEBOOK_GROUP_ROUTES.has(group)) return "";
  return `https://www.facebook.com/groups/${group}`;
}

// ── RSS / Atom ──────────────────────────────────────────────────────────────
const decodeXml = (v) => `${v ?? ""}`.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, "&")
  .replace(/[ \t]+/g, " ").replace(/\s*\n\s*\n\s*/g, "\n\n").trim();
// the link without tracking marks (utm_*, fbclid…): /job?id=1 and /job?id=2 stay two records
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|yclid|mc_cid|mc_eid|_hsenc|_hsmi|ref|ref_src|source)$/i;
export function feedKey(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.hash = "";
    return u.toString().replace(/\?$/, "");
  } catch { return `${url}`.split("#")[0]; }
}
export function parseFeed(xml) {
  const tag = (block, name) => { const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i")); return m ? decodeXml(m[1]) : ""; };
  const atomLink = (block) => { const m = block.match(/<link[^>]*href="([^"]+)"/i); return m ? m[1] : ""; };
  const blocks = [...`${xml}`.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]);
  return blocks.map((b) => {
    const url = tag(b, "link") || atomLink(b) || tag(b, "guid");
    // HTML escaped inside the text (&lt;p&gt; — jobs.dou.ua) comes out of decodeXml as tags: cleaned like a card's field
    const text = (v) => (/<\/?[a-z][^>]*>/i.test(v) ? stripHtml(v) : v);
    const row = { title: text(tag(b, "title")), url, description: text(tag(b, "description") || tag(b, "summary") || tag(b, "content")).slice(0, 6000), date: tag(b, "pubDate") || tag(b, "updated") || tag(b, "published"), category: tag(b, "category"), _source_complete: false };
    // the item's own picture from <enclosure url> / <media:content url> / <media:thumbnail url>: a page's og:image may be the site
    // logo while the feed carries the real photo (o-keto Pinterest, 09.11.2026)
    const pic = (b.match(/<enclosure\b[^>]*\burl="([^"]+)"[^>]*type="image\//i) || b.match(/<media:(?:content|thumbnail)\b[^>]*\burl="([^"]+)"/i) || [])[1];
    if (pic) row.image = decodeXml(pic);
    row.key = (feedKey(url) || tag(b, "guid") || row.title).slice(0, 190); // the same project whatever utm marks the feed adds
    return row;
  }).filter((r) => r.key);
}

/** Bytes (a Buffer on the node, a Uint8Array in a browser) as base64 for api.file: no Node-only API in the shared core. */
export function toBase64(bytes) {
  if (typeof bytes === "string") return bytes;
  if (globalThis.Buffer && bytes instanceof globalThis.Buffer) return bytes.toString("base64");
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []); let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** «Очистить HTML» of a collected field: tags out, entities decoded, spaces collapsed (line breaks kept). */
export function stripHtml(v) {
  const s = `${v ?? ""}`, out = stripOnce(s);
  // HTML escaped inside the value (&lt;p&gt; — the Remote OK API) comes out of the first pass as tags: one pass more
  // (only what is a tag now: «Salary &lt; 5000, &lt;b&gt;remote&lt;/b&gt;» keeps its «<»)
  return /&lt;\/?[a-z]/i.test(s) && /<\/?[a-z][^<>]*>/i.test(out) ? stripOnce(out, /<\/?[a-z][^<>]*>/gi) : out;
}

function stripOnce(s, tag = /<[^>]*>/g) {
  const named = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", laquo: "«", raquo: "»", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", euro: "€" };
  return s
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n").replace(tag, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(parseInt(e[1] === "x" || e[1] === "X" ? e.slice(2) : e.slice(1), e[1] === "x" || e[1] === "X" ? 16 : 10) || 32) : named[e.toLowerCase()] ?? m)
    .replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The field is cleaned: «Очистить HTML» is on unless switched off; a field that takes the HTML is left as is unless asked. */
export function cleansField(f) { return f?.clean === undefined ? (f?.attr || "text") !== "html" : !!f.clean; }
/** «Канонический адрес» (research tasks, ADR 107): the field's value is run through canonicalUrl before it is kept. */
export function canonsField(f) { return !!f?.canon; }
/** «Число»: the field's text is parsed as a count (participants, members) by parseCount. */
export function numbersField(f) { return !!f?.number; }

// ── research tasks (ADR 107): a canonical address and a human-written count ─────────────────────────────────────

// known search-result redirectors: the real address is inside one of these query parameters
const REDIRECT_HOSTS = [
  { host: /(^|\.)google\.[a-z.]+$/i, path: /^\/url$/, param: ["q", "url"] },
  { host: /(^|\.)duckduckgo\.com$/i, path: /^\/l\/?$/, param: ["uddg"] },
  { host: /(^|\.)bing\.com$/i, path: /^\/ck\/a$/, param: ["u"] },
];
const YT_HOSTS = /^((www|m|music)\.)?youtube\.com$/i;
const TG_HOSTS = /^(www\.)?(t\.me|telegram\.me|telegram\.dog)$/i;

/**
 * A URL as a stable key for dedupe (research tasks, ADR 107): a search engine's redirect wrapper unwrapped (recursively,
 * Google's /url?q=…, DuckDuckGo's /l/?uddg=…, Bing's /ck/a?u=…), a Telegram link reduced to https://t.me/<name> (the
 * preview prefix s/ dropped; an invite link joinchat/… or +… kept as is, just moved to t.me), tracking parameters and the
 * trailing slash dropped. Case is kept (dedupe itself compares case-insensitively unless asked not to); not a URL — the
 * trimmed text as it was.
 */
export function canonicalUrl(raw, depth = 0) {
  const s = `${raw ?? ""}`.trim();
  if (!s || depth > 5) return s;
  let u;
  try { u = new URL(s); } catch { return s; }
  if (!/^https?:$/.test(u.protocol)) return s;
  for (const r of REDIRECT_HOSTS) {
    if (r.host.test(u.hostname) && r.path.test(u.pathname)) {
      for (const p of r.param) { const v = u.searchParams.get(p); if (v) return canonicalUrl(decodeURIComponent(v), depth + 1); }
    }
  }
  // a YouTube video is its id: search adds &pp=… (different per query and day) and &t=… — the same video came twice (11.11.2026)
  if (YT_HOSTS.test(u.hostname) || /^(www\.)?youtu\.be$/i.test(u.hostname)) {
    const id = /youtu\.be$/i.test(u.hostname) ? u.pathname.slice(1).split("/")[0]
      : u.pathname === "/watch" ? (u.searchParams.get("v") || "")
      : (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/) || [])[1] || "";
    if (/^[\w-]{6,}$/.test(id)) return u.pathname.startsWith("/shorts/") ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`;
  }
  if (TG_HOSTS.test(u.hostname)) {
    const path = u.pathname.replace(/^\/s\//, "/").replace(/\/+$/, "");
    return `https://t.me${path}`;
  }
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.hash = "";
  return u.toString().replace(/\?$/, "").replace(/\/$/, "");
}

const COUNT_SUFFIX = { "к": 1e3, "k": 1e3, "тыс": 1e3, "тысяч": 1e3, "тысячи": 1e3, "т": 1e3, "м": 1e6, "m": 1e6, "млн": 1e6, "миллион": 1e6, "миллиона": 1e6, "миллионов": 1e6 };
/**
 * A human-written count (research tasks, ADR 107: «12 345 участников», «1.2K members», «3,4 тыс. подписчиков», «2 млн») as
 * a whole number — the member/view/follower count a research task reads off a card or a channel page. Thousands
 * separators (space, thin space, comma, dot — when not the decimal point of a K/M/тыс/млн suffix) are dropped; a decimal
 * point right before a suffix is kept. Returns null when the text has no digits.
 */
export function parseCount(text) {
  const t = `${text ?? ""}`.replace(/[  ]/g, " ");
  // the suffix must be a whole word (not the start of "members", "match"…): no more letters right after it
  const m = t.match(/(\d[\d\s.,]*)\s*(тысяч[а-я]*|миллион[а-я]*|млн\.?|тыс\.?|k|m|к|м|т)?(?![a-zа-яё])/iu);
  if (!m || !/\d/.test(m[1])) return null;
  const suffix = (m[2] || "").toLowerCase().replace(/\.$/, "");
  const factor = COUNT_SUFFIX[suffix] || 1;
  let digits = m[1].trim();
  if (factor > 1) {
    // a decimal point of the number itself («1.2K», «3,4 тыс»): the last separator, only when 1-2 digits follow it
    const dec = digits.match(/^(\d[\d\s]*)[.,](\d{1,2})$/);
    digits = dec ? `${dec[1].replace(/\s+/g, "")}.${dec[2]}` : digits.replace(/[\s.,]/g, "");
  } else {
    digits = digits.replace(/[\s.,]/g, "");
  }
  const n = Number(digits) * factor;
  return Number.isFinite(n) ? Math.round(n) : null;
}
