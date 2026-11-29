const decode = (value) => `${value ?? ""}`.replace(/&amp;/giu, "&").replace(/&quot;/giu, '"').replace(/&#39;|&apos;/giu, "'").replace(/&lt;/giu, "<").replace(/&gt;/giu, ">");

/** Parses localized follower labels without treating arbitrary numbers on a profile as followers. */
export function parseVideoIdeaFollowerCount(value) {
  const text = decode(value).replace(/\u00a0/gu, " ").replace(/[’']/gu, "").trim();
  const re = /([\d][\d\s.,]*)\s*(тис\.?|тыс\.?|тысяч(?:а|и)?|k|m|млн\.?|million|млрд\.?|b)?/giu;
  let match;
  while ((match = re.exec(text))) {
    const end = text.slice(re.lastIndex, re.lastIndex + 30);
    const start = text.slice(Math.max(0, match.index - 35), match.index);
    const suffix = (match[2] || "").toLocaleLowerCase();
    const labelAfter = /^(?:\s*(?:followers?|подписчик\p{L}*|читач\p{L}*|підписник\p{L}*))/iu.test(end);
    const labelBefore = /(?:followers?|подписчик\p{L}*|читач\p{L}*|підписник\p{L}*)\s*[:·-]?\s*$/iu.test(start);
    if (!labelAfter && !labelBefore) continue;
    let raw = match[1].replace(/\s/gu, "");
    if (raw.includes(",") && raw.includes(".")) raw = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? raw.replace(/\./gu, "").replace(",", ".") : raw.replace(/,/gu, "");
    else if (/[,.]/u.test(raw)) {
      const sep = raw.includes(",") ? "," : ".";
      const parts = raw.split(sep);
      raw = parts.at(-1).length === 3 && parts.length > 1 && !suffix ? parts.join("") : parts.slice(0, -1).join("") + "." + parts.at(-1);
    }
    const number = Number(raw);
    if (!Number.isFinite(number)) continue;
    const scale = /^(?:k|тис\.?|тыс\.?|тысяч(?:а|и)?)$/iu.test(suffix) ? 1e3
      : /^(?:m|млн\.?|million)$/iu.test(suffix) ? 1e6 : /^(?:b|млрд\.?)$/iu.test(suffix) ? 1e9 : 1;
    return Math.round(number * scale);
  }
  return null;
}

function scriptJson(html, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = `${html}`.match(new RegExp(`<script[^>]+id=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/script>`, "iu"));
  if (!match) return null;
  try { return JSON.parse(decode(match[1])); } catch { return null; }
}

function findTikTokStats(root) {
  const stack = [root], seen = new Set();
  while (stack.length && seen.size < 50000) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const stats = value.userStats || value.authorStats || value.stats;
    const count = stats?.followerCount ?? stats?.follower_count ?? value.followerCount ?? value.follower_count;
    if (count !== undefined && count !== null && /^\d+$/.test(`${count}`)) return Number(count);
    for (const child of Object.values(value)) if (child && typeof child === "object") stack.push(child);
  }
  return null;
}

export function parseTikTokIdeaFollowers(html) {
  const doc = scriptJson(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__") || scriptJson(html, "SIGI_STATE");
  return findTikTokStats(doc) ?? parseVideoIdeaFollowerCount(`${html}`.replace(/<script\b[\s\S]*?<\/script>/giu, " ").replace(/<[^>]*>/gu, " "));
}

export function parseTikTokIdeaAuthor(html) {
  const source = `${html}`;
  const roots = [scriptJson(source, "__UNIVERSAL_DATA_FOR_REHYDRATION__"), scriptJson(source, "SIGI_STATE")].filter(Boolean);
  const stack = [...roots]; const seen = new Set();
  while (stack.length && seen.size < 50000) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const handle = value.uniqueId ?? value.unique_id ?? value.username ?? value.userName;
    if (typeof handle === "string" && /^[A-Za-z0-9._-]{2,50}$/u.test(handle)) return handle;
    for (const child of Object.values(value)) if (child && typeof child === "object") stack.push(child);
  }
  return null;
}

export function parseInstagramIdeaAuthor(html) {
  const source = decode(html);
  const candidates = [
    ...source.matchAll(/(?:"username"\s*:\s*"|href=["']?\/)([A-Za-z0-9._]{2,30})(?:["'/?])/giu),
    ...source.matchAll(/instagram\.com\/([A-Za-z0-9._]{2,30})\/(?:\?|["'\s])/giu),
  ];
  const reserved = new Set(["reel", "reels", "p", "tv", "accounts", "explore", "direct", "about", "stories", "static"]);
  for (const match of candidates) if (!reserved.has(match[1].toLowerCase())) return match[1];
  return null;
}

export function parseInstagramIdeaFollowers(html) {
  const source = decode(html);
  const roots = [scriptJson(source, "__NEXT_DATA__"), scriptJson(source, "sharedData")].filter(Boolean);
  const stack = [...roots]; const seen = new Set();
  while (stack.length && seen.size < 50000) {
    const value = stack.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const count = value.follower_count ?? value.followersCount ?? value.edge_followed_by?.count ?? value.user?.edge_followed_by?.count;
    if (count !== undefined && count !== null && /^\d+$/.test(`${count}`)) return Number(count);
    for (const child of Object.values(value)) if (child && typeof child === "object") stack.push(child);
  }
  const stripped = source.replace(/<script\b[\s\S]*?<\/script>/giu, " ").replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ");
  return parseVideoIdeaFollowerCount(source) ?? parseVideoIdeaFollowerCount(stripped);
}

/** Reads the public author audience for one candidate using the same browser page on node and extension. */
export async function collectVideoIdeaFollowers(driver, url, platform, navigate = (target) => driver.goto(target, { timeout: 45000 })) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { followers: null }; }
  const expectedHost = platform === "instagram" ? "instagram.com" : platform === "tiktok" ? "tiktok.com" : "";
  if (!expectedHost || (host !== expectedHost && !host.endsWith(`.${expectedHost}`))) return { followers: null };
  const html = async () => {
    if (typeof driver.capturePageHtml === "function") {
      const captured = await driver.capturePageHtml({ keepScripts: true });
      return typeof captured === "string" ? captured : `${captured?.html || ""}`;
    }
    return typeof driver.pageHtml === "function" ? driver.pageHtml() : "";
  };
  await navigate(url);
  let state = await driver.pageState().catch(() => "unavailable");
  if (["login", "challenge"].includes(state)) return { auth_required: true };
  let page = await html();
  if (platform === "tiktok") {
    let followers = parseTikTokIdeaFollowers(page);
    if (followers === null) {
      const handle = `${url}`.match(/\/(@[A-Za-z0-9._-]+)\/video\//iu)?.[1] || (parseTikTokIdeaAuthor(page) || "").replace(/^/, "@");
      if (handle) {
        await navigate(`https://www.tiktok.com/${handle}`);
        state = await driver.pageState().catch(() => "unavailable");
        if (["login", "challenge"].includes(state)) return { auth_required: true };
        page = await html(); followers = parseTikTokIdeaFollowers(page);
      }
    }
    return { followers };
  }
  if (platform === "instagram") {
    const author = parseInstagramIdeaAuthor(page);
    if (!author) return { followers: null };
    await navigate(`https://www.instagram.com/${author}/`);
    state = await driver.pageState().catch(() => "unavailable");
    if (["login", "challenge"].includes(state)) return { auth_required: true };
    page = await html();
    return { followers: parseInstagramIdeaFollowers(page) };
  }
  return { followers: null };
}
