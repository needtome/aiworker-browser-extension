export const CREWELL_POSITION_DICTIONARY = "/en/ajax/form-data/multiselect/?type=seaman_position";
export const CREWELL_VESSEL_DICTIONARY = "/en/ajax/form-data/multiselect/?type=seaman_vessel_type";
export const CREWELL_NEXT_PAGE_SELECTOR = "a.page-link[href]";

export function normalizeCrewellTitle(value) {
  // Crewell titles carry the candidate count: «2nd Engineer (11967)»
  return `${value ?? ""}`.trim().replace(/\s*\(\d[\d\s.,]*\)\s*$/u, "").replace(/\s+/gu, " ").toLocaleLowerCase();
}

/** One spelling for rank/vessel synonyms: Second Engineer = 2nd Engineer = 2/E, Captain = Master, C/O = Chief Officer. */
export function canonicalCrewellTitle(value) {
  let t = normalizeCrewellTitle(value);
  const abbreviations = { "c/e": "chief engineer", "ch/e": "chief engineer", "2/e": "2nd engineer", "3/e": "3rd engineer", "4/e": "4th engineer",
    "c/o": "chief officer", "ch/o": "chief officer", "2/o": "2nd officer", "3/o": "3rd officer", "eto": "eto", "electrical officer": "eto", "electro technical officer": "eto", "electro-technical officer": "eto", "electrotechnical officer": "eto", "ab": "ab (able seaman)", "os": "os (ordinary seaman)" };
  if (abbreviations[t]) t = abbreviations[t];
  t = t.replace(/\bfirst\b/gu, "1st").replace(/\bsecond\b/gu, "2nd").replace(/\bthird\b/gu, "3rd").replace(/\bfourth\b/gu, "4th")
    .replace(/\bengr?\.?(?=\s|$)/gu, "engineer").replace(/\bcaptain\b/gu, "master").replace(/\bmate\b/gu, "officer")
    // «/» and «-» separate words: Crewell pairs ratings «Motorman/Oiler», «Fitter/Welder», «AB/MM», Gloap writes «Motorman-Oiler»
    .replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\bmm\b/gu, "motorman").replace(/\s+/gu, " ").trim();
  return t;
}

/** Leaves of Crewell's nested dictionary (Deck → Master …, Bulk carriers → Bulk carrier …); groups only when they have no children. */
export function flattenCrewellDictionary(items) {
  const out = [];
  const walk = (list, group) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item !== "object") continue;
      const kids = Array.isArray(item.children) ? item.children : [];
      if (kids.length) walk(kids, item.title);
      else if ((typeof item.item_id === "string" || typeof item.item_id === "number") && typeof item.title === "string" && item.unselectable !== true)
        out.push({ ...item, group: group ?? null });
    }
  };
  walk(items, null);
  return out;
}

export function matchCrewellDictionary(items, requested, synonyms = []) {
  const list = flattenCrewellDictionary(items);
  const wanted = [requested, ...(Array.isArray(synonyms) ? synonyms : [])].map(canonicalCrewellTitle).filter(Boolean);
  if (!wanted.length) return { match: null, closest: list.slice(0, 5).map((item) => item.title) };
  for (const w of wanted) {
    const exact = list.find((item) => canonicalCrewellTitle(item.title) === w);
    if (exact) return { match: exact, closest: [] };
  }
  const count = (item) => Number(item.items_count ?? `${item.title}`.match(/\((\d[\d\s.,]*)\)\s*$/u)?.[1]?.replace(/\D/gu, "")) || 0;
  for (const w of wanted) {
    // whole words only: «2nd engineer» must not match «engine» or «2nd officer»;
    // several titles hold the word («Oiler» → Motorman/Oiler, «Welder» → AB/Welder, Fitter/Welder): the most populated one wins
    const contains = list.filter((item) => { const t = canonicalCrewellTitle(item.title); return ` ${t} `.includes(` ${w} `) || ` ${w} `.includes(` ${t} `); })
      .sort((a, b) => count(b) - count(a))[0];
    if (contains) return { match: contains, closest: [] };
  }
  const words = wanted[0].split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const closest = list.map((item, index) => ({ title: item.title, index, score: words.reduce((n, word) => n + (canonicalCrewellTitle(item.title).split(" ").includes(word) ? 1 : 0), 0) }))
    .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 5).map((item) => item.title);
  return { match: null, closest };
}

export function buildCrewellSearchUrl(startUrl, positionId, vesselTypeId, plan = {}) {
  const url = new URL(startUrl);
  url.search = "";
  url.searchParams.set("action", "search");
  url.searchParams.append("pos[]", `${positionId}`);
  url.searchParams.append("vt[]", `${vesselTypeId}`);
  if (plan?.dwt_min != null && plan?.dwt_min !== "" && plan?.dwt_max != null && plan?.dwt_max !== "" && `${plan?.dwt_score_only ?? "0"}` !== "1") {
    url.searchParams.set("dwt", `${plan.dwt_min}`);
    url.searchParams.set("dwt2", `${plan.dwt_max}`);
  }
  return url.toString();
}

export function nextCrewellPageHref(items, currentUrl) {
  let currentPage = 1;
  try { currentPage = Math.max(1, Number(new URL(currentUrl).searchParams.get("page")) || 1); } catch { /* default first page */ }
  for (const item of Array.isArray(items) ? items : []) {
    const href = `${item?.href ?? item?.url ?? ""}`;
    try {
      const next = new URL(href, currentUrl);
      const page = Number(next.searchParams.get("page"));
      if (next.origin === new URL(currentUrl).origin && next.pathname === new URL(currentUrl).pathname && page > currentPage) return next.toString();
    } catch { /* ignore malformed page links */ }
  }
  return "";
}

export function classifyCrewellPage({ state = "", text = "", rows = 0 } = {}) {
  const content = `${text}`;
  if (state === "login" || /please\s+(?:sign|log)\s*in|sign\s*in\s+to\s+continue|login\s+required|you\s+must\s+(?:sign|log)\s*in|войдите,?\s+чтобы|требуется\s+авторизац/iu.test(content)) return "login";
  if (state === "challenge" || /captcha|verify\s+you\s+are\s+human|robot\s+check|подтвердите,? что вы не робот/iu.test(content)) return "captcha";
  if (/no\s+(?:seafarers|candidates|results|records|crew)\s+(?:were\s+)?found|no\s+results|nothing\s+found|ничего\s+не\s+найдено|нет\s+(?:результатов|кандидатов|анкет)/iu.test(content)) return "empty_filter";
  if (Number(rows) > 0) return "results";
  return "unknown";
}
