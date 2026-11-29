/** Profiles pin up to three posts at the top: an old pinned post there is not the age boundary (review 12.11.2026 — a
 * pinned post stopped the scan before the fresh post loaded and returned not_found). The boundary is the first post at or
 * before the oldest checked send that follows a newer post in the feed, or sits past the pinned slots. */
const PINNED_SLOTS = 3;
export function boundaryIndex(posts, oldestCheckedAt) {
  let sawNewer = false;
  for (let i = 0; i < posts.length; i++) {
    const at = timeValue(posts[i]?.created_at);
    if (at === null) continue;
    if (at > oldestCheckedAt) { sawNewer = true; continue; }
    if (sawNewer || i >= PINNED_SLOTS) return i;
  }
  return -1;
}

/** Only these browser operations are used by a publication audit. They read a profile/feed and never click or submit. */
export const VERIFY_READ_OPS =new Set(["goto", "read", "extract_list", "page_state", "scroll"]);

/** Narrow reader facade shared by the extension and node runtimes. Keep `url` available for redirect identity checks. */
export function createPublicationAuditReader(driver, invoke = (_op, method, args) => method(...args)) {
  const reader = {};
  for (const op of ["goto", "url", "read", "extractList", "pageState", "scroll"]) {
    if (typeof driver?.[op] !== "function") continue;
    const method = driver[op].bind(driver);
    reader[op] = (...args) => invoke(op, method, args);
  }
  return Object.freeze(reader);
}

export const PUBLICATION_READERS = Object.freeze({
  facebook: { cards: '[role="article"]', permalink: 'a[href*="/posts/"],a[href*="/permalink/"],a[href*="/groups/"]', caption: '[data-ad-preview="message"],[data-testid="post_message"]' },
  instagram: { cards: 'a[href*="/reel/"],a[href*="/p/"]', permalink: ':self', caption: 'h1' },
  threads: { cards: 'article,div[data-pressable-container="true"]', permalink: 'a[href*="/post/"]', caption: 'div[data-pressable-container="true"]' },
  x: { cards: 'article[data-testid="tweet"]', permalink: 'a[href*="/status/"]', caption: '[data-testid="tweetText"]' },
  pinterest: { cards: '[data-test-id="pin"]', permalink: 'a[href*="/pin/"]', caption: '[data-test-id="pin-title"],[data-test-id="pin-description"]' },
  youtube: { cards: 'ytd-rich-item-renderer,ytd-video-renderer,ytd-reel-item-renderer', permalink: 'a[href*="watch"],a[href*="/shorts/"]', caption: '#video-title,#description-inline-expander' },
  tiktok: { cards: 'div[data-e2e="user-post-item"]', permalink: 'a[href*="/video/"]', caption: '[data-e2e="user-post-item-desc"]' },
  telegram: { cards: '.tgme_widget_message_wrap', permalink: 'a.tgme_widget_message_date' },
  // LinkedIn is read only in a browser that is logged in to LinkedIn: the post's own page, its author and the start of its text
  linkedin: { cards: 'div.feed-shared-update-v2,[data-urn^="urn:li:activity:"],[data-urn^="urn:li:ugcPost:"],[data-urn^="urn:li:share:"]', permalink: 'a[href*="/feed/update/"]',
    caption: '.update-components-text,.feed-shared-update-v2__description,.feed-shared-inline-show-more-text,[data-testid="expandable-text-box"]',
    author: '.update-components-actor__title,.update-components-actor__name,.feed-shared-actor__name' },
});

function normalizeText(value) {
  return String(value || "").normalize("NFKC").replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/[^\s<>“”"']+/giu, " ")
    .replace(/(^|\s)#[\p{L}\p{N}_]+/gu, " ")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D]/gu, " ")
    .replace(/\b(?:link preview|read more|see more|show more|view post|перевести|показать перевод|ещё|еще)\b/giu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/gu, " ").trim().toLocaleLowerCase();
}

function normalizeUrl(value) {
  try {
    const url = new URL(String(value || ""));
    url.hash = "";
    const identifiers = ["v", "story_fbid", "fbid", "post_id", "id"];
    const query = new URLSearchParams();
    for (const key of identifiers) for (const part of new URLSearchParams(url.search).getAll(key)) query.append(key, part);
    url.search = query.toString();
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
    return url.toString();
  } catch { return ""; }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const LOGIN_COPY = /log in to (view|see)|войдите, чтобы (посмотреть|увидеть)|sign in to continue|войти в аккаунт/iu;
const PROFILE_POST_CAP = 300;
const X_SEARCH_FALLBACK_CAP = 10;
const X_SEARCH_SCROLL_CAP = 2;
const FACEBOOK_GROUP_SCROLL_CAP = 8;
const MATCH_STOP_WORDS = new Set(("a an and are as at be been being by can could for from had has have he her here him his how in into is it its may more most new news no nor not of on or our out post said she so than that the their them then there these they this those through to was were what when where which who will with would you about after before company today update latest according accordingto also announced says say their now very your all any but did does each its many other some such than too very were where while who whom why open source by under over up down same one two first second third article report read full comment reply share like repost view continue these thier ours mine you your they them we our those what where when this that with from into have been being not but can could would should was were are is the a an of on in at by for and or if as it to be ha had has has who will has about again each few some more most other only own same so than too very us via yet per new new " +
  "а але без был была были было быть в во вы для до его ее если за и из к как ко который ли мы на над не ни но о об от по под при про с со так также такое там те тем то что чтобы эта эти это я у уже он она они их им мы вы они как это для что чтобы при после перед над под между или также однако только когда где кто почему как бы ведь же нет да от по со из до весь все всех новые новость новости сегодня компания рассказал сообщает согласно также свой этот такой можно более менее первый второй третий публикация статья отчет читать комментарий поделиться ответ отправить" ).split(/\s+/u));

function firstSubstantiveLine(value) {
  return String(value || "").split(/\r?\n/u).map(normalizeText).find((line) => line.length >= 16) || "";
}

function itemPostText(item) {
  for (const value of [item?.text, item?.caption, item?.final_text, item?.post_text]) {
    if (typeof value === "string" && normalizeText(value).length >= 16) return value;
  }
  const title = String(item?.title || "").trim();
  return /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/iu.test(title) ? "" : title;
}

function tokenTextMatches(expectedText, actualText) {
  const expected = normalizeText(expectedText);
  const actual = normalizeText(actualText);
  if (expected.length < 16 || !actual) return false;
  if (actual.includes(expected)) return true;
  if (expected.length >= 60 && actual.includes(expected.slice(0, 60))) return true;
  const wanted = expected.split(" ").filter(Boolean);
  const found = actual.split(" ").filter(Boolean);
  const unique = [...new Set(wanted)];
  if (unique.length < 4) return false;
  const overlap = unique.filter((word) => found.includes(word)).length;
  const coverage = overlap / unique.length;
  if (coverage >= 0.82 && overlap >= 4) return true;
  const storyTerms = [...new Set(wanted.filter((word) => word.length >= 4 && !MATCH_STOP_WORDS.has(word)))];
  const postTerms = [...new Set(found.filter((word) => word.length >= 4 && !MATCH_STOP_WORDS.has(word)))];
  const storyOverlap = postTerms.filter((word) => storyTerms.includes(word)).length;
  return postTerms.length >= 5 && storyOverlap >= 5 && storyOverlap / postTerms.length >= 0.75;
}

function vacancyDiscriminatorMatches(expectedText, actualText) {
  const expected = String(expectedText || "");
  const actual = String(actualText || "");
  const normalizedActual = normalizeText(actual);
  const amount = String.raw`\d[\d,.]*(?:\s+\d{3})*`;
  const expectedSalary = expected.match(new RegExp(String.raw`(?:\$|€|£|\b(?:usd|eur|gbp)\b)\s*${amount}|${amount}\s*(?:usd|eur|gbp|\$|€|£)`, "iu"))?.[0];
  if (expectedSalary && !normalizedActual.includes(normalizeText(expectedSalary))) return false;
  const expectedCompany = expected.match(/(?:company|компан(?:ия|ія))\s*[:\-]?\s*([^\n,;]+)/iu)?.[1]?.trim();
  if (expectedCompany && (normalizeText(expectedCompany).length <= 2 || !normalizedActual.includes(normalizeText(expectedCompany)))) return false;
  const shipTypes = ["container", "bulk carrier", "bulk", "tanker", "chemical tanker", "oil tanker", "gas carrier", "lng", "lpg", "ro-ro", "passenger", "cruise", "general cargo", "offshore", "supply vessel", "контейнеровоз", "танкер", "балкер"];
  const expectedLine = firstSubstantiveLine(expected);
  const expectedShip = shipTypes.find((type) => expectedLine.toLocaleLowerCase().includes(type));
  const expectedRank = expectedLine.match(/\b(?:chief officer|second officer|third officer|fourth officer|chief engineer|second engineer|third engineer|fourth engineer|electro technical officer|electro officer|able seafarer|able bodied seaman|ordinary seaman|ordinary seafarer|master|captain|bosun|cook|motorman|oiler|welder|electrician|chief|second|third|fourth|1st officer|2nd officer|3rd officer|4th officer|1st engineer|2nd engineer|3rd engineer|4th engineer)\b/iu)?.[0];
  const expectedDate = expected.match(/(?:join(?:ing)?\s*(?:date)?\s*[:\-]?\s*|(?:⚓|📅)\s*)(\d{1,2}[.\-/]\d{1,2}(?:[.\-/]\d{2,4})?|\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Z][a-z]+\s+\d{4}|[A-Z][a-z]+\s+\d{1,2},?\s+\d{4})/iu)?.[0];
  if (!expectedSalary || !expectedShip || !expectedRank) return false;
  if (!normalizedActual.includes(normalizeText(expectedShip)) || !normalizedActual.includes(normalizeText(expectedRank))) return false;
  if (expectedDate && !normalizedActual.includes(normalizeText(expectedDate))) return false;
  return true;
}

function xSearchTerms(item) {
  const text = normalizeText(itemPostText(item));
  if (text.length < 40) return [];
  return [...new Set(text.split(" ").filter((word) => word.length >= 4 && !MATCH_STOP_WORDS.has(word)))].slice(0, 5);
}

function xSearchPrefixMatches(item, post) {
  // X formats punctuation and model/version numbers differently between cards and source text.
  const expected = normalizeText(itemPostText(item)).replace(/\s+/gu, "");
  const actual = normalizeText(post?.caption || post?.text || "").replace(/\s+/gu, "");
  if (expected.length < 40 || actual.length < 40) return false;
  const prefix = expected.slice(0, 80).trim();
  return actual.startsWith(prefix) || (actual.length < prefix.length && prefix.startsWith(actual) && actual.length >= 60);
}

function xSearchUrls(profileUrl, item) {
  let handle = "";
  try {
    const url = new URL(profileUrl);
    if (!["x.com", "twitter.com"].includes(url.hostname.toLowerCase().replace(/^www\\./u, ""))) return [];
    const pathHandle = decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] || "").replace(/^@/u, "");
    if (/^[A-Za-z0-9_]{1,15}$/u.test(pathHandle)) handle = pathHandle;
  } catch {}
  const terms = xSearchTerms(item);
  if (!handle || terms.length < 3) return [];
  const queries = [];
  const material = requiredMaterialLink(item, itemPostText(item));
  if (/\/item\/\d+(?:\/|$)/iu.test(material)) queries.push(`from:${handle} "${material}"`);
  queries.push(`from:${handle} ${terms.join(" ")}`);
  return queries.map((query) => `https://x.com/search?q=${encodeURIComponent(query)}&f=live`);
}

async function findXSearchFallback(driver, profileUrl, item, fields, takenUrls = new Set()) {
  const urls = xSearchUrls(profileUrl, item);
  if (!urls.length) return { status: "unverifiable", reason: "x_search_query_unavailable" };
  let posts = [];
  let batches = 0;
  for (const [queryIndex, url] of urls.entries()) {
    await driver.goto(url, { timeout: 45000 });
    const pageCap = queryIndex === 0 && urls.length > 1 ? 0 : X_SEARCH_SCROLL_CAP;
    for (let page = 0; page <= pageCap && batches < X_SEARCH_SCROLL_CAP + 1; page++) {
      const current = await driver.extractList({ item: PUBLICATION_READERS.x.cards, fields, limit: 25 });
      if (!Array.isArray(current)) return { status: "unverifiable", reason: "x_search_read_failed" };
      posts = current;
      batches++;
      const vacancy = vacancyId(requiredMaterialLink(item, itemPostText(item)));
      const matched = posts.find((post) => !takenUrls.has(normalizeUrl(post?.url))
        && (vacancy ? matchItem(item, [post]).status === "found" : xSearchPrefixMatches(item, post)));
      if (matched) return { status: "found", post_url: matched.url || null };
      if (page < pageCap && batches < X_SEARCH_SCROLL_CAP + 1) await driver.scroll({ direction: "down", times: 1 });
    }
    if (batches >= X_SEARCH_SCROLL_CAP + 1) break;
  }
  const state = await driver.pageState().catch(() => "unavailable");
  const body = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
  if (state === "challenge") return { status: "unverifiable", reason: "platform_challenge" };
  if (state === "login" || LOGIN_COPY.test(normalizeText(body))) return { status: "unverifiable", reason: "login_required" };
  if (state === "unavailable") return { status: "unverifiable", reason: "x_search_unavailable" };
  return null;
}

function timeValue(value) {
  const at = Date.parse(String(value || ""));
  return Number.isFinite(at) ? at : null;
}

function pendingResult(item) { return { item_id: item.id, status: "pending", reason: "minimum_age_not_reached" }; }

/** A browser profile can establish post presence, but its card/permalink is not duration evidence for a video. */
function annotateVideoPresence(item, result) {
  if (!(item?.is_video || item?.video_source) || result?.status !== "found") return result;
  return { ...result, video_verification: { state: "unknown", reason: "platform_duration_unavailable" } };
}

function platformUnverifiable(reason, pending = []) {
  return { platform_status: "unverifiable", platform_reason: reason, items: pending.map(pendingResult) };
}

const LINKEDIN_UNAVAILABLE = /this (?:post|content|page) (?:isn t|is not|is no longer|cannot be) (?:available|displayed)|this post (?:has been|was) (?:deleted|removed)|this page doesn t exist|публикация (?:недоступна|удалена)|эта страница не существует/iu;
const LINKEDIN_LOGIN = /join linkedin|sign in to (?:view|see|continue)|new to linkedin|войдите|присоединяйтесь к linkedin/iu;

export function linkedinPostUrn(value) {
  try {
    const url = new URL(String(value || ""));
    if (!/(^|\.)linkedin\.com$/iu.test(url.hostname)) return "";
    return url.pathname.match(/^\/feed\/update\/(urn:li:(?:activity|share|ugcPost):\d+)\/?$/u)?.[1] || "";
  } catch { return ""; }
}

/**
 * LinkedIn shows a post only to a logged-in member. The post's own address is opened in the browser that is logged in
 * (the client's, where the LinkedIn tasks run); the post counts as present when the page still shows that post, its
 * author is the connected author and the text starts like the sent one. Without a login nothing is concluded.
 */
async function readLinkedInPosts(driver, items, pending) {
  const spec = PUBLICATION_READERS.linkedin;
  const fields = { caption: { selector: spec.caption, attr: "text", max_chars: 3000 }, author: { selector: spec.author, attr: "text", max_chars: 300 },
    text: { selector: ":self", attr: "text", max_chars: 4000 } };
  const results = [];
  for (const item of items) {
    const urn = linkedinPostUrn(item?.url);
    if (!urn) { results.push({ item_id: item.id, status: "unverifiable", reason: "post_url_missing" }); continue; }
    try {
      await driver.goto(item.url, { timeout: 45000 });
      const state = await driver.pageState();
      if (state === "challenge") return platformUnverifiable("platform_challenge", pending);
      const rendered = typeof driver.url === "function" ? String(await Promise.resolve(driver.url()).catch(() => "") || "") : "";
      if (state === "login" || /linkedin\.com\/(?:authwall|login|checkpoint|uas\/login|signup)/iu.test(rendered)) return platformUnverifiable("login_required", pending);
      let cards = [], body = "";
      for (let attempt = 0; attempt < 8; attempt++) {
        body = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
        const listed = await driver.extractList({ item: spec.cards, fields, limit: 5 }).catch(() => null);
        cards = Array.isArray(listed) ? listed : [];
        if (!cards.length) {
          const main = await driver.extractList({ item: "main", fields, limit: 1 }).catch(() => null);
          cards = Array.isArray(main) ? main : [];
        }
        if (cards.some((card) => normalizeText(card?.caption || card?.text).length >= 16) || LINKEDIN_UNAVAILABLE.test(normalizeText(body))) break;
        await wait(1000);
      }
      const hasPost = cards.some((card) => normalizeText(card?.caption || card?.text).length >= 16);
      // the logged-out page offers to join or sign in and shows no post card: that is no login, not an absent post
      if (!cards.some((card) => normalizeText(card?.author).length) && LINKEDIN_LOGIN.test(normalizeText(body).slice(0, 1500))) return platformUnverifiable("login_required", pending);
      if (!hasPost && !LINKEDIN_UNAVAILABLE.test(normalizeText(body)) && LINKEDIN_LOGIN.test(normalizeText(body))) return platformUnverifiable("login_required", pending);
      if (rendered && linkedinPostUrn(rendered) && linkedinPostUrn(rendered) !== urn) {
        results.push({ item_id: item.id, status: "unverifiable", reason: "post_redirected" });
        continue;
      }
      const expected = itemPostText(item);
      const author = normalizeText(item?.author || "");
      const textMatches = cards.filter((card) => tokenTextMatches(expected, card?.caption || card?.text));
      const matched = textMatches.find((card) => !author || normalizeText(`${card?.author || ""} ${card?.text || ""}`).includes(author));
      if (matched) results.push({ item_id: item.id, status: "found", post_url: item.url, via: "logged_in_browser" });
      else if (textMatches.length) results.push({ item_id: item.id, status: "unverifiable", reason: "author_mismatch" });
      else if (LINKEDIN_UNAVAILABLE.test(normalizeText(body))) results.push({ item_id: item.id, status: "not_found", reason: "post_unavailable" });
      else results.push({ item_id: item.id, status: "unverifiable", reason: "post_not_rendered" });
    } catch { results.push({ item_id: item.id, status: "unverifiable", reason: "browser_read_failed" }); }
  }
  return { items: [...results.map((result) => annotateVideoPresence(items.find((item) => item.id === result.item_id), result)), ...pending.map(pendingResult)] };
}

function hasMaterialUrl(postText, itemUrl) {
  const expected = normalizeUrl(itemUrl);
  if (!expected) return false;
  const urls = String(postText || "").match(/https?:\/\/[^\s<>"']+/giu) || [];
  return urls.some((url) => normalizeUrl(url.replace(/[),.;!?]+$/u, "")) === expected);
}

function isPlatformPostUrl(value, platform) {
  try {
    const url = new URL(String(value || ""));
    const host = url.hostname.toLowerCase().replace(/^www\./u, "");
    const hostAllowed = {
      threads: ["threads.com", "threads.net"].some((domain) => host === domain || host.endsWith("." + domain)),
      instagram: host === "instagram.com" || host.endsWith(".instagram.com"),
      x: ["x.com", "twitter.com"].includes(host),
      pinterest: host === "pinterest.com" || host.endsWith(".pinterest.com"),
    }[platform] ?? false;
    if (!hostAllowed) return false;
    return platform === "instagram" ? /^\/(?:p|reel|tv)\//u.test(url.pathname)
      : platform === "threads" ? url.pathname.includes("/post/")
        : platform === "x" ? url.pathname.includes("/status/")
          : platform === "pinterest" ? /(?:^|\/)pin\/\d+(?:\/|$)/iu.test(url.pathname) : false;
  } catch { return false; }
}

function pinterestPinId(value) {
  try { return new URL(String(value || "")).pathname.match(/(?:^|\/)pin\/(\d+)(?:\/|$)/iu)?.[1] || ""; }
  catch { return ""; }
}

function pinterestDirectMatch(item, posts, body, renderedUrl = "") {
  const expectedId = pinterestPinId(item?.url);
  if (!expectedId) return null;
  const exact = posts.find((post) => pinterestPinId(post?.url) === expectedId);
  if (exact) return { status: "found", post_url: item.url };
  // Some pin-detail layouts omit the card link. Caption text is useful only after the page URL identifies the pin.
  if (pinterestPinId(renderedUrl) === expectedId && tokenTextMatches(itemPostText(item), body)) return { status: "found", post_url: item.url };
  return null;
}

/** Fixture reader; the selectors are the same ones used by the live browser driver. */
export function extractPublicationCards(document, platform, baseUrl) {
  const spec = PUBLICATION_READERS[platform];
  if (!spec) return [];
  const cards = [...document.querySelectorAll(spec.cards)];
  const seen = new Set();
  return cards.slice(0, PROFILE_POST_CAP).map((card) => {
    let link = null;
    if (spec.permalink === ":self" && card.matches?.("a[href]")) link = card;
    else link = card.querySelector(spec.permalink);
    const url = link?.getAttribute("href") ? new URL(link.getAttribute("href"), baseUrl).href : "";
    const text = String(card.innerText || card.textContent || "").replace(/\s+/gu, " ").trim().slice(0, 3000);
    const label = card.getAttribute?.("aria-label") || card.getAttribute?.("title") || "";
    const caption = spec.caption ? card.querySelector(spec.caption) : null;
    const time = card.querySelector("time[datetime]") || card.querySelector("time");
    const key = normalizeUrl(url) || `${normalizeText(label)}|${normalizeText(text).slice(0, 100)}`;
    if (seen.has(key)) return null;
    seen.add(key);
    return { url, text: text || label, caption: String(caption?.innerText || caption?.textContent || "").replace(/\s+/gu, " ").trim().slice(0, 3000),
      created_at: String(time?.getAttribute?.("datetime") || ""), label: String(label).slice(0, 500) };
  }).filter(Boolean);
}

function requiredMaterialLink(item, text) {
  const explicit = String(item?.material_url || "").trim();
  if (explicit) return explicit;
  return (String(text || "").match(/https?:\/\/[^\s<>“”"']+/iu) || [])[0] || "";
}

function vacancyId(value) { return String(value || "").match(/\/item\/(\d+)(?:\/|$)/iu)?.[1] || ""; }
function cardHasVacancyId(post, id) {
  if (!id) return false;
  const content = [post?.text, post?.caption, post?.label, post?.title, post?.vacancy_link, post?.vacancy_link_title, post?.expanded_url].join(" ");
  return new RegExp(`(?:^|\\D)${id}(?:\\D|$)`, "u").test(content);
}

function materialLinkMatches(postText, materialLink) {
  if (!materialLink) return true;
  const id = vacancyId(materialLink);
  if (id && new RegExp(`/item/${id}(?:/|\\b)|vacancy\\s*(?:number|no\\.?|#)\\s*${id}\\b`, "iu").test(String(postText || ""))) return true;
  if (id) return false;
  return hasMaterialUrl(postText, materialLink);
}

function matchItem(item, posts, reservedUrls = new Set()) {
  const knownUrl = normalizeUrl(item?.url);
  if (knownUrl) {
    const exact = reservedUrls.has(knownUrl) ? null : posts.find((post) => normalizeUrl(post.url) === knownUrl);
    if (exact) return { status: "found", post_url: exact.url, _score: 100 };
  }
  const text = itemPostText(item);
  const firstLine = firstSubstantiveLine(text);
  const materialLink = requiredMaterialLink(item, text);
  // the link is required only for templated vacancy posts (they differ by the vacancy id alone, #914); any other post matches by
  // its link OR its text as before — X shows the link as a domain-only card, and requiring it made a real o-keto post
  // «not found» (alert 1397, 17.11.2026)
  const vacancyLink = /\/item\/\d+(?:\/|$)/iu.test(materialLink);
  const needles = [...new Set([firstLine, normalizeText(text)])].filter((value) => value.length >= 16).sort((a, b) => b.length - a.length);
  if (needles.length || materialLink) {
    const matches = posts.filter((post) => {
      if (reservedUrls.has(normalizeUrl(post?.url))) return false;
      const rawContent = [post.caption, post.text, post.label, post.title, post.vacancy_link, post.vacancy_link_title, post.expanded_url].filter(Boolean).join(" ");
      if (vacancyLink) return materialLinkMatches(rawContent, materialLink) || vacancyDiscriminatorMatches(text, rawContent);
      return (materialLink && hasMaterialUrl(rawContent, materialLink)) || needles.some((needle) => tokenTextMatches(needle, rawContent));
    });
    const matched = matches[0];
    if (matched) {
      const content = [matched.caption, matched.text, matched.label, matched.vacancy_link, matched.vacancy_link_title, matched.expanded_url].join(" ");
      return { status: "found", post_url: matched.url || null,
        _score: vacancyLink ? (materialLinkMatches(content, materialLink) ? 90 : 80) : (materialLink && hasMaterialUrl(content, materialLink) ? 70 : 50) };
    }
  }
  return { status: "not_found", reason: "post_not_found" };
}

/** Assign each visible permalink to at most one item; already recorded item URLs retain ownership. */
function matchItems(items, posts, takenUrls = []) {
  const results = new Map();
  const used = new Set(takenUrls.map(normalizeUrl).filter(Boolean));
  const candidates = [];
  for (const item of items) {
    const url = normalizeUrl(item?.url);
    if (!url || used.has(url)) continue;
    const exact = posts.find((post) => normalizeUrl(post?.url) === url);
    if (exact) candidates.push({ item, post: exact, result: { status: "found", post_url: exact.url, _score: 100 } });
  }
  for (const item of items) {
    if (candidates.some((candidate) => candidate.item.id === item.id && candidate.result._score === 100)) continue;
    for (const post of posts) {
      const result = matchItem(item, [post], used);
      if (result.status === "found") candidates.push({ item, post, result });
    }
  }
  candidates.sort((a, b) => b.result._score - a.result._score);
  const usedCards = new Set();
  for (const { item, post, result } of candidates) {
    const url = normalizeUrl(result.post_url);
    const cardIdentity = url || `post:${posts.indexOf(post)}`;
    if (results.has(item.id) || usedCards.has(cardIdentity) || (url && used.has(url))) continue;
    const { _score, ...publicResult } = result;
    results.set(item.id, publicResult);
    usedCards.add(cardIdentity);
    if (url) used.add(url);
  }
  for (const item of items) if (!results.has(item.id)) results.set(item.id, { status: "not_found", reason: "post_not_found" });
  return results;
}

function matchPinterestItems(items, posts, takenUrls = []) {
  const used = new Set(takenUrls.map(normalizeUrl).filter(Boolean));
  const results = new Map();
  for (const item of items) {
    const expectedId = pinterestPinId(item?.url);
    if (!expectedId) {
      results.set(item.id, { status: "unverifiable", reason: "pin_id_missing" });
      continue;
    }
    const exact = posts.find((post) => {
      const pinId = pinterestPinId(post?.url);
      if (!pinId || used.has(normalizeUrl(post?.url))) return false;
      return pinId === expectedId;
    });
    if (exact) {
      results.set(item.id, { status: "found", post_url: exact.url || item.url || null });
      const url = normalizeUrl(exact.url);
      if (url) used.add(url);
    } else results.set(item.id, { status: "not_found", reason: "post_not_found" });
  }
  return results;
}

function isChronologicalFacebookGroup(profileUrl) {
  try {
    const url = new URL(profileUrl);
    return /(^|\.)facebook\.com$/iu.test(url.hostname) && /\/groups\//iu.test(url.pathname)
      && url.searchParams.get("sorting_setting") === "CHRONOLOGICAL";
  } catch { return false; }
}

function matchFacebookGroupItems(items, posts, takenUrls = []) {
  const used = new Set(takenUrls.map(normalizeUrl).filter(Boolean));
  const results = new Map();
  for (const item of items) {
    const expected = normalizeText(firstSubstantiveLine(itemPostText(item)));
    const found = expected.length >= 16 && posts.find((post) => {
      if (used.has(normalizeUrl(post?.url))) return false;
      const actual = normalizeText(post?.caption || post?.text || post?.label || "");
      return actual.startsWith(expected);
    });
    if (found) {
      results.set(item.id, { status: "found", post_url: found.url || null });
      const url = normalizeUrl(found.url);
      if (url) used.add(url);
    } else results.set(item.id, { status: "not_found", reason: "post_not_found" });
  }
  return results;
}

/**
 * Reads one profile through the task's ordinary worker/browser driver. No page action other than navigation and reads is
 * available here. The caller owns error handling and the verified report envelope.
 */
export async function readPublicationProfile(driver, { platform, profile_url, items, oldest_checked_send_at, minimum_age_minutes = 60, taken_urls = [] }) {
  const spec = PUBLICATION_READERS[platform];
  const sourceItems = items || [];
  const minimumAgeMs = Math.max(1, Number(minimum_age_minutes) || 60) * 60 * 1000;
  const pending = sourceItems.filter((item) => timeValue(item?.sent_at) !== null && Date.now() - timeValue(item.sent_at) < minimumAgeMs);
  if (!spec) return platformUnverifiable("reader_unavailable", pending);
  const required = { goto: "goto", read: "read", extractList: "extract_list", pageState: "page_state", scroll: "scroll" };
  if (Object.entries(required).some(([method, operation]) => !VERIFY_READ_OPS.has(operation) || typeof driver?.[method] !== "function")) {
    return platformUnverifiable("read_only_driver_unavailable", pending);
  }
  try {
    const checkedItems = sourceItems.filter((item) => !pending.includes(item));
    if (!checkedItems.length) return { items: pending.map(pendingResult) };
    if (platform === "linkedin") return await readLinkedInPosts(driver, checkedItems, pending);
    const fields = {
      text: { selector: ":self", attr: "text", max_chars: 2000 },
      caption: { selector: spec.caption || ":self", attr: "text", max_chars: 2000 },
      label: { selector: ":self", attr: "aria-label", max_chars: 500 },
      title: { selector: ":self", attr: "title", max_chars: 500 },
      url: { selector: spec.permalink, attr: "href" },
      vacancy_link: { selector: 'a[href*="/item/"],a[title*="/item/"]', attr: "href", max_chars: 1000 },
      vacancy_link_title: { selector: 'a[href*="/item/"],a[title*="/item/"]', attr: "title", max_chars: 1000 },
      created_at: { selector: "time[datetime]", attr: "datetime", max_chars: 80 },
    };
    const knownMatches = new Map();
    // A stored platform permalink is the strongest evidence. Open it directly and confirm that the platform renders
    // the matching post card; if it is inaccessible, continue with the profile and platform-search readers below.
    for (const item of checkedItems) {
      if (!isPlatformPostUrl(item?.url, platform) || taken_urls.map(normalizeUrl).includes(normalizeUrl(item.url))) continue;
      try {
        await driver.goto(item.url, { timeout: 45000 });
        const state = await driver.pageState();
        if (state === "challenge" || state === "login") continue;
        const directPosts = await driver.extractList({ item: spec.cards, fields, limit: 10 });
        if (Array.isArray(directPosts)) {
          if (platform === "pinterest") {
            const body = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
            const renderedUrl = typeof driver.url === "function" ? await Promise.resolve(driver.url()).catch(() => "") : "";
            const match = pinterestDirectMatch(item, directPosts, body, renderedUrl);
            if (match) knownMatches.set(item.id, match);
          } else {
            const exact = directPosts.find((post) => normalizeUrl(post?.url) === normalizeUrl(item.url));
            if (exact) knownMatches.set(item.id, { status: "found", post_url: exact.url || item.url });
          }
        }
      } catch { /* The profile/search read remains the fallback. */ }
    }
    if (platform === "pinterest" && checkedItems.length && checkedItems.every((item) => knownMatches.has(item.id))) {
      return { items: [...checkedItems.map((item) => ({ item_id: item.id, ...knownMatches.get(item.id) })), ...pending.map(pendingResult)] };
    }
    const oldestCheckedAt = timeValue(oldest_checked_send_at)
      ?? checkedItems.map((item) => timeValue(item.sent_at)).filter((at) => at !== null).sort((a, b) => a - b)[0] ?? null;
    const chronologicalFacebookGroup = platform === "facebook" && isChronologicalFacebookGroup(profile_url);
    await driver.goto(profile_url, { timeout: 45000 });
    const initialState = await driver.pageState();
    const initialBody = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
    if (initialState === "challenge" || initialState === "login") {
      const reason = initialState === "challenge" ? "platform_challenge" : "login_required";
      return platformUnverifiable(reason, pending);
    }
    if (/something went wrong|please try again later|что-то пошло не так/iu.test(normalizeText(initialBody))) return platformUnverifiable("profile_unavailable", pending);
    if (LOGIN_COPY.test(normalizeText(initialBody))) return { items: [
      ...sourceItems.filter((item) => !pending.includes(item)).map((item) => ({ item_id: item.id, status: "unverifiable", reason: "profile_incomplete" })),
      ...pending.map(pendingResult),
    ] };
    let posts = [];
    // Threads and Instagram render profile cards after navigation has completed; an empty SPA shell is not proof that a profile is unavailable.
    for (let attempt = 0; attempt < 24; attempt++) {
      const current = await driver.extractList({ item: spec.cards, fields, limit: PROFILE_POST_CAP });
      if (!Array.isArray(current)) break;
      posts = current;
      if (posts.length) break;
      if (attempt < 23) await wait(500);
    }
    if (!posts.length) {
      const state = await driver.pageState();
      const body = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => initialBody);
      const pageText = normalizeText(body);
      const reason = state === "challenge" ? "platform_challenge"
        : state === "login" || LOGIN_COPY.test(pageText) ? "login_required"
          : state === "unavailable" ? "profile_unavailable"
            : /something went wrong|please try again later|что-то пошло не так/iu.test(pageText) ? "profile_unavailable" : "feed_unrecognized";
      return platformUnverifiable(reason, pending);
    }

    let previousCount = -1;
    let stableRounds = 0;
    let complete = false;
    let profileExhausted = false;
    let reachedOldestCheckedSend = false;
    let loginWall = false;
    for (let page = 0; page < (chronologicalFacebookGroup ? FACEBOOK_GROUP_SCROLL_CAP + 1 : 32); page++) {
      const current = page === 0 ? posts : await driver.extractList({ item: spec.cards, fields, limit: PROFILE_POST_CAP });
      if (!Array.isArray(current)) break;
      const byKey = new Map();
      for (const post of [...posts, ...current]) {
        const key = normalizeUrl(post?.url) || normalizeText(post?.caption || post?.text || post?.label).slice(0, 120);
        if (key && !byKey.has(key)) byKey.set(key, post);
      }
      posts = [...byKey.values()];
      const match = chronologicalFacebookGroup ? matchFacebookGroupItems : matchItems;
      const allFound = [...match(checkedItems, posts, taken_urls).values()].every((result) => result.status === "found");
      reachedOldestCheckedSend = oldestCheckedAt !== null && (chronologicalFacebookGroup
        ? posts.some((post) => { const at = timeValue(post?.created_at); return at !== null && at < oldestCheckedAt; })
        : boundaryIndex(posts, oldestCheckedAt) >= 0);
      if (allFound && (!chronologicalFacebookGroup || reachedOldestCheckedSend)) { complete = true; break; }
      if (reachedOldestCheckedSend) { complete = true; break; }
      if (posts.length >= PROFILE_POST_CAP) break; // Keep the scan bounded; an older match beyond this cap remains unverifiable.
      if (posts.length === previousCount) stableRounds++;
      else stableRounds = 0;
      if (stableRounds >= 2 && !chronologicalFacebookGroup) { profileExhausted = true; complete = oldestCheckedAt === null; break; }
      previousCount = posts.length;
      if (chronologicalFacebookGroup && page >= FACEBOOK_GROUP_SCROLL_CAP) break;
      await driver.scroll({ direction: "down", times: chronologicalFacebookGroup ? 1 : 2 });
    }
    const scanBody = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
    loginWall = LOGIN_COPY.test(normalizeText(scanBody));
    let instagramComplete = complete;
    if (platform === "instagram") {
      const ordered = [...new Map(posts.filter((post) => isPlatformPostUrl(post.url, "instagram")).map((post) => [normalizeUrl(post.url), post])).values()];
      const boundaryAt = oldestCheckedAt === null ? -1 : boundaryIndex(ordered, oldestCheckedAt);
      const requiredCount = boundaryAt >= 0 ? boundaryAt + 1 : ordered.length;
      const needsCaptions = checkedItems.some((item) => matchItem(item, posts).status !== "found");
      const candidates = needsCaptions ? ordered.slice(0, Math.min(requiredCount, 50)) : [];
      if (requiredCount > candidates.length) instagramComplete = false;
      const readable = [];
      let readableDates = 0;
      let reachedDetailBoundary = false;
      // the same pinned-slot rule as boundaryIndex: an old post in the first slots, before any newer one, is pinned
      let sawNewerDetail = false;
      for (const [slot, post] of candidates.entries()) {
        let text = "";
        try {
          await driver.goto(post.url, { timeout: 45000 });
          for (let attempt = 0; attempt < 6; attempt++) {
            text = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
            if (normalizeText(text).length >= 16) break;
            if (attempt < 5) await wait(350);
          }
          const state = await driver.pageState().catch(() => "unavailable");
          if (state === "login" || LOGIN_COPY.test(normalizeText(text))) return platformUnverifiable("login_required", pending);
          if (state === "challenge") return platformUnverifiable("platform_challenge", pending);
          if (state === "unavailable") { text = ""; instagramComplete = false; }
        } catch { text = ""; instagramComplete = false; }
        // The permalink itself is evidence that the profile lists this post; its caption is optional enrichment.
        const dateRows = await driver.extractList({ item: "time[datetime]", fields: { created_at: { selector: ":self", attr: "datetime", max_chars: 80 } }, limit: 1 }).catch(() => []);
        const createdAt = post.created_at || dateRows?.[0]?.created_at || "";
        if (timeValue(createdAt) !== null) readableDates++;
        readable.push({ ...post, created_at: createdAt, caption: normalizeText(text).length >= 16 ? text : post.caption, text: normalizeText(text).length >= 16 ? text : post.text });
        const at = timeValue(createdAt);
        if (oldestCheckedAt !== null && at !== null) {
          if (at > oldestCheckedAt) sawNewerDetail = true;
          else if (sawNewerDetail || slot >= PINNED_SLOTS) { reachedDetailBoundary = true; break; }
        }
      }
      if (oldestCheckedAt !== null && boundaryAt < 0 && ordered.length >= 50 && !reachedDetailBoundary) instagramComplete = false;
      if (reachedDetailBoundary) instagramComplete = true;
      if (needsCaptions && oldestCheckedAt !== null && profileExhausted && ordered.length <= 50
        && readable.length === ordered.length && readableDates === readable.length) instagramComplete = true;
      // the detail pages enrich the posts they read; every other post of the profile (past the 50-page cap, after the age
      // boundary, or matched by its permalink without a detail read) stays — a URL match must not be lost (revmux 12.11.2026)
      if (readable.length) {
        const readByUrl = new Map(readable.map((post) => [normalizeUrl(post.url), post]));
        posts = [...readable, ...posts.filter((post) => !readByUrl.has(normalizeUrl(post.url)))];
      }
    }
    const results = [];
    const opened = new Set();
    for (const item of checkedItems) {
      const materialLink = requiredMaterialLink(item, itemPostText(item));
      const id = vacancyId(materialLink);
      if (!id || posts.some((post) => cardHasVacancyId(post, id))) continue;
      const candidates = posts.filter((post) => isPlatformPostUrl(post.url, platform)
        && vacancyDiscriminatorMatches(itemPostText(item), [post.caption, post.text, post.label].join(" ")));
      for (const post of candidates.slice(0, 5)) {
        if (opened.has(normalizeUrl(post.url))) continue;
        opened.add(normalizeUrl(post.url));
        try {
          await driver.goto(post.url, { timeout: 45000 });
          const body = await driver.read("body", { attr: "text", timeout: 10000 }).catch(() => "");
          post.expanded_url = String(body || "").slice(0, 12000);
          if (cardHasVacancyId(post, id)) break;
        } catch { /* opening a candidate failed; it remains unverified */ }
      }
    }
    const assigned = chronologicalFacebookGroup ? matchFacebookGroupItems(checkedItems, posts, taken_urls)
      : platform === "pinterest" ? matchPinterestItems(checkedItems, posts, taken_urls)
        : matchItems(checkedItems, posts, taken_urls);
    for (const [itemId, match] of knownMatches) assigned.set(itemId, match);
    let xSearches = 0;
    const fallbackTakenUrls = new Set([
      ...taken_urls.map(normalizeUrl),
      ...[...assigned.values()].filter((result) => result.status === "found").map((result) => normalizeUrl(result.post_url)),
    ].filter(Boolean));
    for (const item of checkedItems) {
      let match = assigned.get(item.id) || { status: "not_found", reason: "post_not_found" };
      if (match.status === "not_found" && platform === "x") {
        if (xSearches >= X_SEARCH_FALLBACK_CAP) match = { status: "unverifiable", reason: "x_search_limit" };
        else {
          xSearches++;
          match = await findXSearchFallback(driver, profile_url, item, fields, new Set(fallbackTakenUrls)) || match;
        }
      }
      if (match.status === "found" && match.post_url) fallbackTakenUrls.add(normalizeUrl(match.post_url));
      if (match.status === "not_found" && platform === "instagram" && !instagramComplete) match = { status: "unverifiable", reason: "instagram_read_limit" };
      if (match.status === "not_found" && (!reachedOldestCheckedSend || loginWall)) match = { status: "unverifiable", reason: "profile_incomplete" };
      results.push({ item_id: item.id, ...annotateVideoPresence(item, match) });
    }
    return { items: [...results, ...pending.map(pendingResult)] };
  } catch (error) {
    return platformUnverifiable("browser_read_failed", pending);
  }
}

export { normalizeText as normalizePublicationText, normalizeUrl as normalizePublicationUrl };
