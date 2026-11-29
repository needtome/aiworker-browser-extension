/** Normalize only material text. Remove link/hashtag suffixes (including X's t.co URLs) before comparison. */
export function publicationTextPrefix(value) {
  return `${value ?? ""}`
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/(^|\s)#[\p{L}\p{N}_]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase();
}

function exactText(value) { return `${value ?? ""}`.replace(/\s+/gu, " ").trim().toLocaleLowerCase(); }

export function matchingPublication(posts, expected, { textField = "text", urlField = "url", attemptedAt = "", createdAtField = "created_at",
  mode = "prefix", pinnedField = "", linkField = "", requireTextMatch = false } = {}) {
  const wanted = publicationTextPrefix(expected);
  const wantedUrls = [...`${expected ?? ""}`.matchAll(/https?:\/\/[^\s<>]+/giu)].map(([url]) => url.replace(/[),.;!?]+$/u, "").toLowerCase());
  if (!wanted && !(mode === "exact_or_url" && wantedUrls.length)) return null;
  const attemptTime = Date.parse(attemptedAt);
  if (!Number.isFinite(attemptTime)) return null;
  for (const post of Array.isArray(posts) ? posts : []) {
    if (pinnedField && (/^(?:true|1|yes)$/iu.test(`${post?.[pinnedField] ?? ""}`.trim())
      || /pinned|закреплен|закріплен/iu.test(`${post?.[pinnedField] ?? ""}`))) continue;
    const text = publicationTextPrefix(post?.[textField]);
    const rawText = `${post?.[textField] ?? ""}`;
    const url = `${post?.[urlField] ?? ""}`.trim();
    const actualUrls = [...`${rawText} ${post?.[linkField] ?? ""}`.matchAll(/https?:\/\/[^\s<>]+/giu)].map(([candidate]) => candidate.replace(/[),.;!?]+$/u, "").toLowerCase());
    const createdAt = Date.parse(post?.[createdAtField]);
    let permalink;
    try { permalink = new URL(url); } catch { continue; }
    const textMatches = mode === "exact_or_url" ? exactText(rawText) === exactText(expected) : (!!wanted && text.startsWith(wanted));
    const urlMatches = mode === "exact_or_url" && wantedUrls.some((candidate) => actualUrls.includes(candidate));
    if ((text || urlMatches) && permalink.protocol === "https:" && permalink.host && permalink.pathname.length > 1
      && Number.isFinite(createdAt) && createdAt > attemptTime && (requireTextMatch ? textMatches : (textMatches || urlMatches))) return { url, text: post[textField] };
  }
  return null;
}

const X_EPOCH_MS = 1288834974657n;
const TOAST_SUCCESS = /(?:your\s+)?post\s+was\s+sent|post\s+sent|пост\s+отправлен|публикац\S*\s+отправлен|допис\S*\s+надіслан/iu;

/** The time encoded in the id of an X status (snowflake), in ms since 1970, or null. */
export function xStatusTimeMs(id) {
  if (!/^\d{10,25}$/.test(`${id}`)) return null;
  try { return Number((BigInt(id) >> 22n) + X_EPOCH_MS); } catch { return null; }
}

/**
 * The address of the post X just made, read from its success toast; "" when the toast proves nothing: another notice stands beside it
 * (an error or a notification), the link is not an X status with a numeric id, or the post is older than this submit (an old post's link
 * in a toast). `toleranceMs` covers the clock difference between this machine and X.
 */
export function toastPostUrl({ links = [], notices = [], submitAtMs = 0, nowMs = Date.now(), toleranceMs = 120000 } = {}) {
  if ((Array.isArray(notices) ? notices : []).some((notice) => `${notice}`.trim() && !TOAST_SUCCESS.test(`${notice}`))) return "";
  for (const raw of Array.isArray(links) ? links : []) {
    let url;
    try { url = new URL(`${raw}`); } catch { continue; }
    if (!/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)) continue;
    const match = /^\/[^/]+\/status\/(\d{10,25})\/?$/.exec(url.pathname);
    if (!match) continue;
    const at = xStatusTimeMs(match[1]);
    if (at === null || !submitAtMs || at < submitAtMs - toleranceMs || at > nowMs + toleranceMs) continue;
    return `https://x.com${url.pathname.replace(/\/$/, "")}`;
  }
  return "";
}
