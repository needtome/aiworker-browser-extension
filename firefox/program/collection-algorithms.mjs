// Read-only collection journeys shared by the node and the browser extension.
// Every page read is an explicit journal entry; this module never clicks, types, submits or opens a site-owned window.
import { AuthRequiredError, FatalError } from "./errors.mjs";

const ROOTS = {
  google_maps_business: ["https://www.google.com/search?q=", "https://www.google.com/maps/search/"],
  facebook_pages_people: ["https://www.facebook.com/search/pages/?q="],
  facebook_ads_library: ["https://www.facebook.com/ads/library/?active_status=active&ad_type=ALL&country="],
  facebook_groups_local: ["https://www.facebook.com/search/groups/?q="],
  instagram_business: ["https://www.instagram.com/explore/search/keyword/?q="],
};

const host = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
export const isPublicCollectionUrl = (url) => {
  const h = host(url);
  return /^https?:$/.test((() => { try { return new URL(url).protocol; } catch { return ""; } })()) && h.includes(".") && !/(^|\.)(localhost|local|internal|test|invalid|example)$/.test(h)
    && !/^\d{1,3}(\.\d{1,3}){3}$/.test(h) && !h.includes(":") && !h.startsWith("127.") && !h.startsWith("10.") && !h.startsWith("192.168.") && !h.startsWith("169.254.");
};
const text = (v) => `${v ?? ""}`.replace(/\s+/g, " ").trim();
const query = (p) => [p.niche, p.city, p.country, ...(p.languages || [])].filter(Boolean).join(" ");
const urlFor = (slug, p) => {
  const q = encodeURIComponent(query(p));
  if (slug === "facebook_ads_library") return ROOTS[slug][0] + encodeURIComponent((p.country || "US").toUpperCase()) + "&q=" + encodeURIComponent(p.niche) + "&search_type=keyword_unordered";
  if (slug === "google_maps_business") return ROOTS[slug][1] + q;
  return ROOTS[slug][0] + q;
};
const stableUrl = (url) => { try { const u = new URL(url); u.hash = ""; u.hostname = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^(m|mbasic)\.facebook\.com$/, "facebook.com"); for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|ref)/i.test(k)) u.searchParams.delete(k); const query = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&"); return `${u.origin}${u.pathname}`.replace(/\/$/, "") + (query ? `?${query}` : ""); } catch { return ""; } };

function annotate(row, sourceUrl, fetchedAt) {
  const source = row.source_url || sourceUrl;
  const at = row.fetched_at || fetchedAt;
  const facts = Array.isArray(row.facts) ? row.facts.map((f) => ({ ...f, source_url: f.source_url || source, fetched_at: f.fetched_at || at })) : [];
  for (const [key, value] of Object.entries(row)) {
    if (["facts", "source_url", "fetched_at", "verification", "verification_reason", "algorithm", "website_source_url", "website_fetched_at"].includes(key) || value == null || value === "") continue;
    if (!facts.some((f) => f.key === key)) facts.push({ key, value, source_url: source, fetched_at: at });
  }
  return { ...row, source_url: source, fetched_at: at, facts, verification: row.verification || "pending", verification_reason: row.verification_reason || "наблюдение собрано; требуется проверка", };
}

function collectUnique(rows, limit) {
  const found = new Map();
  for (const row of rows) {
    const key = row.ad_id ? `ad:${text(row.ad_id)}` : stableUrl(row.landing_url || row.website || row.profile_url || row.url || row.source_url);
    if (key && !found.has(key)) found.set(key, row);
    if (found.size >= limit) break;
  }
  return [...found.values()];
}

/** Runs a platform algorithm on the task's own tab. `navigate` enforces the task's fixed source hosts and safe public extras. */
async function runCollectionAlgorithmWork({ driver, algorithm, params = {}, navigate, pause, checkStop = () => {}, test = false }) {
  if (!ROOTS[algorithm]) throw new FatalError(`unknown collection algorithm: ${algorithm}`);
  const maxRows = Math.min(test ? 3 : 5000, Math.max(1, Number(params.limit) || (test ? 3 : 100)));
  const maxPages = Math.min(test ? 3 : 100, Math.max(1, Number(params.page_limit) || 30));
  const deadline = Date.now() + Math.max(30, Number(params.deadline_seconds) || 900) * 1000;
  const tokenMax = Math.max(100, Number(params.token_limit) || 12000);
  let pages = 0, tokenCount = 0, tokenLimited = false;
  const journal = [], all = [];
  const read = async (stage, url) => {
    checkStop();
    if (tokenLimited) return null;
    if (Date.now() > deadline || pages >= maxPages) return null;
    if (url && await navigate(url) === false) return null;
    const state = await driver.pageState().catch(() => "ok");
    if (state === "login" || state === "challenge") {
      const blockedUrl = await driver.url().catch(() => url || "");
      journal.push({ stage, url: blockedUrl, state, rows: 0, ...(test ? { data: [] } : {}) });
      const error = new AuthRequiredError();
      error.collectionJournal = journal;
      error.collectionPagesUsed = pages;
      throw error;
    }
    if (state === "unavailable") { journal.push({ stage, url: await driver.url().catch(() => ""), state, rows: 0, ...(test ? { data: [] } : {}) }); return null; }
    const fetchedAt = new Date().toISOString();
    const pageUrl = await driver.url().catch(() => url || "");
    const output = await driver.collectionPage({ algorithm, stage, limit: Math.min(maxRows, maxPages * 50) });
    pages++;
    const rows = Array.isArray(output?.items) ? output.items : [];
    const bytes = JSON.stringify(output || {}).length;
    tokenCount += Math.ceil(bytes / 4);
    const clipped = tokenCount > tokenMax;
    const take = clipped ? Math.max(0, rows.length - Math.ceil((tokenCount - tokenMax) / 100)) : rows.length;
    const kept = rows.slice(0, take).map((r) => annotate(r, pageUrl, fetchedAt));
    journal.push({ stage, url: pageUrl, state: "ok", rows: kept.length, token_estimate: Math.min(tokenCount, tokenMax), ...(test ? { data: kept } : {}), ...(clipped ? { limit_reached: "token_limit" } : {}) });
    if (clipped) tokenLimited = true;
    return { rows: kept, clipped };
  };
  const start = test && params.test_url ? params.test_url : urlFor(algorithm, params);
  let base;
  if (algorithm === "google_maps_business") {
    const sources = params.allowed_sources?.length ? params.allowed_sources : ["google_search", "google_maps"];
    let searchRows = [];
    if (sources.includes("google_search")) searchRows = (await read("google_search", "https://www.google.com/search?q=" + encodeURIComponent(query(params))))?.rows || [];
    const mapsRows = sources.includes("google_maps") ? (await read("google_maps_search", start))?.rows || [] : [];
    base = [...searchRows, ...mapsRows];
  } else {
    const source = params.allowed_sources?.length ? params.allowed_sources : null;
    const allowed = !source || (algorithm === "facebook_pages_people" ? source.includes("facebook_pages") : algorithm === "facebook_ads_library" ? source.includes("facebook_ads_library") : algorithm === "facebook_groups_local" ? source.includes("facebook_groups") : source.includes("instagram_search"));
    base = allowed ? (await read("search", start))?.rows || [] : [];
  }

  if (algorithm === "google_maps_business") {
    const profiles = collectUnique(base, maxRows);
    for (const candidate of profiles) {
      if (all.length >= maxRows || pages >= maxPages || tokenLimited || Date.now() > deadline) break;
      let profile = candidate;
      const candidateHost = host(candidate.profile_url || "");
      if (candidate.profile_url && /(^|\.)google\.com$/.test(candidateHost)) profile = (await read("business_profile", candidate.profile_url))?.rows?.[0] || candidate;
      else if (candidate.profile_url && isPublicCollectionUrl(candidate.profile_url)) profile = { ...candidate, website: candidate.website || candidate.profile_url };
      const site = text(profile.website);
      if (site && isPublicCollectionUrl(site) && pages < maxPages) {
        try {
          const website = await read("official_website", site);
          const observationRow = website?.rows?.[0];
          const observationFact = observationRow?.facts?.find((fact) => fact.key === "website_observations");
          const observation = observationRow?.website_observations || { reachable: !!website, contact_form_present: false, chat_present: false, phone_visible: false, mobile_cta_visible: false, mobile_view_checked: false,
            observation: website ? "признак не найден на просмотренной странице; мобильный вид не эмулировался" : "страница недоступна" };
          profile = { ...profile, website_observations: observation, website_source_url: observationFact?.source_url || (website ? site : null),
            website_fetched_at: observationFact?.fetched_at || observationRow?.fetched_at || null,
            facts: [...(profile.facts || []), ...(observationFact ? [observationFact] : [])] };
        } catch (error) {
          if (error instanceof AuthRequiredError || error?.code === "AUTH_REQUIRED") throw error;
          profile.website_observations = { reachable: false, observation: "страница недоступна", mobile_view_checked: false };
        }
      }
      all.push(annotate(profile, profile.source_url || start, profile.fetched_at || new Date().toISOString()));
    }
  } else if (algorithm === "facebook_pages_people") {
    const sources = params.allowed_sources?.length ? params.allowed_sources : ["facebook_pages", "facebook_people"];
    const pagesFound = sources.includes("facebook_pages") ? collectUnique(base, Math.min(maxRows, 30)) : [];
    for (const company of pagesFound) {
      if (all.length >= maxRows || pages >= maxPages || tokenLimited || Date.now() > deadline) break;
      let related = [];
      if (sources.includes("facebook_people")) {
        const searchUrl = `https://www.facebook.com/search/people/?q=${encodeURIComponent(text(company.name || params.niche))}`;
        if (pause) await pause(5000 + Math.random() * 10000);
        const people = await read("public_professional_people", searchUrl);
        related = (people?.rows || []).filter((person) => text(person.public_role) && stableUrl(person.company_page_url) === stableUrl(company.profile_url));
      }
      const peopleFact = related.length ? [{ key: "people", value: related, source_url: related[0].source_url || start, fetched_at: related[0].fetched_at || new Date().toISOString() }] : [];
      all.push(annotate({ ...company, people: related, facts: [...(company.facts || []), ...peopleFact] }, company.source_url || start, company.fetched_at || new Date().toISOString()));
    }
  } else if (algorithm === "facebook_groups_local" || algorithm === "instagram_business") {
    for (const item of collectUnique(base, Math.min(maxRows, algorithm === "instagram_business" ? maxRows : 30))) {
      if (all.length >= maxRows || pages >= maxPages || tokenLimited || Date.now() > deadline) break;
      if (pause) await pause(5000 + Math.random() * 10000);
      const detail = item.profile_url ? await read("public_profile", item.profile_url) : null;
      const merged = { ...item, ...(detail?.rows?.[0] || {}) };
      if (algorithm === "instagram_business" && !(merged.business_account === true || merged.category || merged.contact_button_present === true)) continue;
      all.push(annotate(merged, item.source_url || start, item.fetched_at || new Date().toISOString()));
    }
  } else if (algorithm === "facebook_ads_library") {
    for (const ad of base) all.push(annotate({ ...ad, active_ad: true, budget: null, budget_reason: "активное объявление не подтверждает наличие или размер бюджета" }, ad.source_url || start, ad.fetched_at || new Date().toISOString()));
  }

  if (Date.now() > deadline) journal.push({ stage: "deadline", state: "stopped", reason: "deadline_seconds" });
  if (pages >= maxPages) journal.push({ stage: "page_limit", state: "stopped", reason: "page_limit" });
  if (tokenLimited) journal.push({ stage: "token_limit", state: "stopped", reason: "token_limit" });
  const items = collectUnique(all, maxRows).slice(0, maxRows);
  return { items, step_journal: journal, pages_used: pages, token_estimate: Math.min(tokenCount, tokenMax) };
}

export async function runCollectionAlgorithm(ctx) {
  try { return await runCollectionAlgorithmWork(ctx); }
  finally { await ctx.driver?.closeTab?.().catch(() => {}); }
}
