import { AuthRequiredError } from "./errors.mjs";

const THREAD_HOSTS = new Set(["threads.com", "www.threads.com", "threads.net", "www.threads.net"]);

function allowedThreadsHosts(allowedHosts) {
  const hosts = new Set((Array.isArray(allowedHosts) ? allowedHosts : []).map((host) => `${host}`.toLowerCase().replace(/^www\./, "")));
  // Threads redirects between its current and legacy domains; keep that alias scoped to Threads operations.
  if (hosts.has("threads.com") || hosts.has("threads.net")) {
    hosts.add("threads.com");
    hosts.add("threads.net");
  }
  return hosts;
}

function clean(value, max = 4000) {
  return `${value ?? ""}`.replace(/\s+/gu, " ").trim().slice(0, max);
}

function handle(value) {
  return clean(value, 100).replace(/^@+/, "").toLowerCase();
}

function idFromUrl(value) {
  try {
    const url = new URL(value, "https://www.threads.com");
    const match = url.pathname.match(/\/(?:post|comment)\/([A-Za-z0-9_-]+)/i);
    return match?.[1] || "";
  } catch { return ""; }
}

function readThreadsProfileHandle() {
  const link = [...document.querySelectorAll("a[href]")].find((anchor) => /^(?:profile|профиль|профіль)$/iu.test(
    (anchor.getAttribute("aria-label") || anchor.innerText || anchor.textContent || "").trim()));
  if (!link) return "";
  const url = new URL(link.href, location.href);
  return url.pathname.match(/^\/@([A-Za-z0-9._-]+)\/?$/u)?.[1]?.toLowerCase() || "";
}

function findThreadsReplyPermalink(wanted) {
  const articles = [...document.querySelectorAll("article")];
  const article = articles.reverse().find((candidate) => {
    const copy = candidate.cloneNode(true);
    copy.querySelectorAll("textarea,input,[contenteditable=true]").forEach((node) => node.remove());
    return (copy.innerText || copy.textContent || "").includes(wanted);
  });
  if (!article) return "";
  return [...article.querySelectorAll('a[href*="/post/"]')].map((anchor) => anchor.href)
    .find((href) => /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@[^/]+\/post\//iu.test(href)) || "";
}

function stableId(row) {
  const direct = clean(row.comment_id || row.id || row.data_id, 180);
  if (direct) return direct;
  return idFromUrl(row.comment_url || row.permalink || row.url);
}

/** Normalize the bounded DOM result. A row without a stable comment id is never queued. */
export function normalizeThreadsCommentRows(rows, { accountHandle = "", days = null, now = Date.now() } = {}) {
  const own = handle(accountHandle), cutoff = Number(days) > 0 ? now - Math.max(1, Math.min(90, Number(days))) * 86400000 : -Infinity;
  const seen = new Set(), out = [];
  for (const source of Array.isArray(rows) ? rows : []) {
    if (!source || typeof source !== "object") continue;
    const id = stableId(source), author = handle(source.author_handle || source.author || source.username);
    const text = clean(source.text || source.body);
    const postUrl = clean(source.post_url, 2000), commentUrl = clean(source.comment_url || source.permalink || source.url, 2000);
    const at = Date.parse(source.created_at || source.time || "");
    if (!id || !author || !text || !Number.isFinite(at) || at < cutoff || at > now + 86400000) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      key: `threads:${id}`, title: `@${author} · ${text.slice(0, 180)}`, url: commentUrl || postUrl, comment_id: id, comment_url: commentUrl, author_handle: `@${author}`,
      text, created_at: new Date(at).toISOString(), post_url: postUrl,
      post_text: clean(source.post_text || source.post_text_snippet, 500),
      parent_comment_id: clean(source.parent_comment_id || source.reply_to_id, 180) || null,
      thread_id: clean(source.thread_id, 180) || clean(source.parent_comment_id || source.reply_to_id, 180) || id,
      _own_reply: own !== "" && author === own,
    });
  }
  const byId = new Map(out.map((row) => [row.comment_id, row]));
  for (const row of out) {
    let current = row, root = row.comment_id;
    const chain = new Set([root]);
    while (current.parent_comment_id && byId.has(current.parent_comment_id) && !chain.has(current.parent_comment_id)) {
      current = byId.get(current.parent_comment_id); root = current.comment_id; chain.add(root);
    }
    row.thread_id = root;
  }
  return out.filter((row) => !row._own_reply).map(({ _own_reply, ...row }) => row);
}

/** Runs on Threads' Activity page. It reads replies and mentions, never the profile's post list. */
export function extractThreadsActivityInPage({ accountHandle = "" } = {}) {
  const rows = [], seen = new Set();
  const own = String(accountHandle).replace(/^@+/, "").toLowerCase();
  const ownPostPrefix = "/@" + own + "/post/";
  const text = (el) => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  const cleanUrl = (raw) => {
    try {
      const url = new URL(raw, location.href);
      if (!/^https?:$/.test(url.protocol) || !/^(www\.)?threads\.(com|net)$/i.test(url.hostname)) return null;
      url.search = ""; url.hash = "";
      return url;
    } catch { return null; }
  };
  const candidates = [...document.querySelectorAll('article,[role="article"],[role="listitem"]')];
  for (const card of candidates) {
    const copy = text(card);
    if (!copy) continue;
    const activityType = /\b(mention(?:ed)?|згад(?:ав|ала|али|ка)|упомян(?:ул|ула|ули)|відзнач(?:ив|ила|или))\b/iu.test(copy) ? "mention"
      : /\b(reply|replied|replies|comment(?:ed)?|ответ(?:ил|ила|или|ы)?|коммент(?:арий|ировал|ировала|ировали)?|відпов(?:ів|іла|іли|іді)|коментар(?:і|ів)?)\b/iu.test(copy) ? "reply" : "";
    if (!activityType) continue;
    const links = [...card.querySelectorAll("a[href]")].map((a) => ({ a, url: cleanUrl(a.href) })).filter((x) => x.url);
    const threadLinks = links.filter(({ url }) => /\/(?:post|comment)\//i.test(url.pathname));
    if (!threadLinks.length) continue;
    const postLink = threadLinks.find(({ url }) => own && url.pathname.toLowerCase().startsWith(ownPostPrefix))
      || threadLinks.find(({ url }) => /\/post\//i.test(url.pathname)) || threadLinks[0];
    const commentLink = threadLinks.find(({ url }) => /\/comment\//i.test(url.pathname))
      || threadLinks.find(({ url }) => /\/post\//i.test(url.pathname) && url.pathname !== postLink.url.pathname) || postLink;
    const commentUrl = `${commentLink.url.origin}${commentLink.url.pathname}`;
    const postUrl = `${postLink.url.origin}${postLink.url.pathname}`;
    const time = card.querySelector("time[datetime]");
    const createdAt = time?.dateTime || time?.getAttribute("datetime") || "";
    const authorLink = links.find(({ url }) => /\/@[A-Za-z0-9._-]+(?:\/|$)/i.test(url.pathname));
    const authorMatch = authorLink?.url.pathname.match(/\/@([A-Za-z0-9._-]+)/);
    const idNode = card.querySelector("[data-comment-id],[data-id],[data-testid],[data-pressable-container]");
    const directValue = idNode?.getAttribute("data-comment-id") || idNode?.getAttribute("data-id")
      || idNode?.getAttribute("data-testid") || idNode?.getAttribute("data-pressable-container") || "";
    const directId = /^[A-Za-z0-9_-]{4,180}$/.test(directValue) ? directValue
      : directValue.match(/(?:comment|reply)[-_:]([A-Za-z0-9_-]{4,180})/i)?.[1] || "";
    const idMatch = commentLink.url.pathname.match(/\/(?:post|comment)\/([A-Za-z0-9_-]+)/i);
    const commentId = directId || (commentLink !== postLink ? idMatch?.[1] : "") || "";
    const textCandidates = [...card.querySelectorAll('blockquote,[dir="auto"],[data-testid*="text"]')]
      .map(text).filter((value) => value && value.length <= 4000 && value !== copy
        && !/\b(mentioned you|replied to|commented on|ответил вам|ответила вам|упомянул вас|згадав вас)\b/iu.test(value))
      .sort((a, b) => b.length - a.length);
    const body = textCandidates[0] || "";
    const identity = commentId || commentUrl;
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    rows.push({ comment_id: commentId, comment_url: commentUrl, author_handle: authorMatch ? `@${authorMatch[1]}` : "",
      text: body, created_at: createdAt, post_url: postUrl, activity_type: activityType,
      pinned: /\b(pinned|закріплен|закреплен)\b/iu.test(`${card.getAttribute("aria-label") || ""} ${card.getAttribute("data-pinned") || ""}`) });
  }
  return rows;
}

/** Runs on one post page. Keeps only comment cards with a permalink/data id and leaves the post itself out. */
export function extractThreadsCommentsInPage({ postUrl = "", postText = "", commentId = "", commentUrl = "" } = {}) {
  const rows = [], seen = new Set();
  const root = new URL(postUrl || location.href, location.href);
  const cleanText = (value) => `${value || ""}`.replace(/\s+/g, " ").trim();
  const idFrom = (el) => {
    for (const name of ["data-comment-id", "data-id", "data-testid", "data-pressable-container"]) {
      const value = el?.getAttribute?.(name) || "";
      if (/^[A-Za-z0-9_-]{4,180}$/.test(value) && !/comment|reply|post/i.test(value)) return value;
      const match = value.match(/(?:comment|reply)[-_:]([A-Za-z0-9_-]{4,180})/i);
      if (match) return match[1];
    }
    for (const anchor of el?.querySelectorAll?.('a[href*="/post/"],a[href*="/comment/"]') || []) {
      const url = new URL(anchor.href, location.href);
      if (url.pathname !== root.pathname) {
        const match = url.pathname.match(/\/(?:post|comment)\/([A-Za-z0-9_-]+)/i);
        if (match) return match[1];
      }
    }
    return "";
  };
  const cards = [...document.querySelectorAll("article,[data-testid*=comment],[data-comment-id]")];
  for (const card of cards) {
    const id = idFrom(card);
    if (!id || seen.has(id)) continue;
    const copy = card.cloneNode(true);
    copy.querySelectorAll("article,button,[role=button],time,svg,script,style").forEach((el) => el.remove());
    const body = cleanText(copy.innerText || copy.textContent);
    if (body.length < 1) continue;
    const authorLink = [...card.querySelectorAll('a[href*="/@"]')].find((a) => /\/@[A-Za-z0-9._-]+/.test(a.getAttribute("href") || ""));
    const authorMatch = (authorLink?.getAttribute("href") || "").match(/\/@([A-Za-z0-9._-]+)/);
    const time = card.querySelector("time[datetime]");
    const permalink = [...card.querySelectorAll('a[href*="/post/"],a[href*="/comment/"]')]
      .map((a) => new URL(a.href, location.href)).find((url) => url.pathname !== root.pathname);
    const dataId = card.getAttribute("data-comment-id") || card.getAttribute("data-id") || id;
    const candidateUrl = permalink ? permalink.origin + permalink.pathname : root.origin + root.pathname;
    if (commentId && id !== commentId && dataId !== commentId && candidateUrl !== commentUrl) continue;
    const parent = card.parentElement?.closest("article,[data-comment-id]");
    const parentId = parent ? idFrom(parent) : (card.getAttribute("data-reply-to") || card.getAttribute("data-parent-id") || "");
    seen.add(id);
    rows.push({ comment_id: dataId || id, comment_url: permalink ? `${permalink.origin}${permalink.pathname}` : `${root.origin}${root.pathname}`,
      author_handle: authorMatch ? `@${authorMatch[1]}` : "", text: body.slice(0, 4000), created_at: time?.dateTime || time?.getAttribute("datetime") || "",
      post_url: `${root.origin}${root.pathname}`, post_text: cleanText(postText).slice(0, 500), parent_comment_id: parentId || null });
  }
  return rows;
}

function safeThreadsUrl(raw, allowedHosts) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("Threads: invalid URL"); }
  const host = url.hostname.toLowerCase();
  if (!THREAD_HOSTS.has(host) || !/^https?:$/.test(url.protocol) || !allowedThreadsHosts(allowedHosts).has(host.replace(/^www\./, "")))
    throw new Error("Threads: URL is outside the task's Threads domains");
  return url;
}

function cursorOf(row) {
  const direct = clean(row.comment_id || row.id || row.data_id, 180);
  const url = clean(row.comment_url || row.permalink || row.url, 2000);
  const postUrl = clean(row.post_url, 2000);
  if (!direct && postUrl && url === postUrl) return null;
  const id = direct || idFromUrl(url);
  const at = Date.parse(row.created_at || row.time || "");
  return id && url && Number.isFinite(at) ? { comment_id: id, comment_url: url, created_at: new Date(at).toISOString() } : null;
}

function isCursorRow(row, cursor) {
  if (!cursor) return false;
  const marker = cursorOf(row);
  return !!marker && (marker.comment_id === clean(cursor.comment_id, 180)
    || marker.comment_url === clean(cursor.comment_url, 2000));
}

export async function readThreadsActivity({ driver, human, visit, checkStop = () => {}, profileUrl, cursor = null,
  maxItems = 499, maxPages = 20, allowedHosts = [], now = Date.now() }) {
  const profile = safeThreadsUrl(profileUrl, allowedHosts);
  const activity = safeThreadsUrl(new URL("/activity", profile.origin).href, allowedHosts);
  const itemLimit = Math.max(1, Math.min(499, Number(maxItems) || 499));
  const pageLimit = Math.max(1, Math.min(20, Number(maxPages) || 20));
  const knownCursor = cursor && typeof cursor === "object" ? cursor : null;
  const profileHandle = profile.pathname.match(/\/@([^/]+)/)?.[1] || "";
  visit(activity.href); await human.between(); await driver.goto(activity.href, { timeout: 45000 });
  const discovered = [], seen = new Set(); let stagnant = 0, foundCursor = false;
  for (let page = 0; page < pageLimit && discovered.length < itemLimit && stagnant < 2; page++) {
    checkStop();
    const rows = await driver.page.evaluate(extractThreadsActivityInPage, { accountHandle: profileHandle });
    const before = seen.size;
    for (const row of Array.isArray(rows) ? rows : []) {
      const marker = cursorOf(row);
      if (!marker) continue;
      if (isCursorRow(row, knownCursor)) { foundCursor = true; break; }
      const timestamp = Date.parse(marker.created_at), cursorTime = Date.parse(knownCursor?.created_at || "");
      if (Number.isFinite(cursorTime) && timestamp < cursorTime) continue;
      const key = `${marker.comment_id}\u0000${marker.comment_url}`;
      if (seen.has(key)) continue;
      const commentUrl = safeThreadsUrl(row.comment_url, allowedHosts), postUrl = safeThreadsUrl(row.post_url || row.comment_url, allowedHosts);
      const ownerPost = postUrl.pathname.match(/^\/@([^/]+)\/post\//i)?.[1] || "";
      if (!ownerPost || ownerPost.toLowerCase() !== profileHandle.toLowerCase()) continue;
      seen.add(key);
      discovered.push({ ...row, comment_id: marker.comment_id, comment_url: `${commentUrl.origin}${commentUrl.pathname}`,
        post_url: `${postUrl.origin}${postUrl.pathname}`, created_at: marker.created_at });
      if (discovered.length >= itemLimit) break;
    }
    if (foundCursor || discovered.length >= itemLimit) break;
    await driver.page.evaluate(() => window.scrollBy(0, Math.max(500, Math.floor(window.innerHeight * 0.8))));
    await human.wait(800);
    stagnant = seen.size === before ? stagnant + 1 : 0;
  }
  const raw = []; let unresolvedText = false;
  for (const activityRow of discovered) {
    checkStop();
    let row = activityRow;
    if (!clean(row.text)) {
      const threadUrl = safeThreadsUrl(row.post_url || row.comment_url, allowedHosts);
      visit(threadUrl.href); await human.between(); await driver.goto(threadUrl.href, { timeout: 45000 });
      await human.wait(350);
      const threadRows = await driver.page.evaluate(extractThreadsCommentsInPage, { postUrl: row.post_url, postText: row.post_text || "",
        commentId: row.comment_id, commentUrl: row.comment_url });
      const match = (Array.isArray(threadRows) ? threadRows : []).find((candidate) => stableId(candidate) === row.comment_id
        || clean(candidate.comment_url, 2000) === row.comment_url);
      if (!match?.text) { unresolvedText = true; break; }
      row = { ...match, ...row, author_handle: row.author_handle || match.author_handle, text: match.text,
        created_at: row.created_at || match.created_at, post_text: row.post_text || match.post_text,
        parent_comment_id: match.parent_comment_id || row.parent_comment_id };
    }
    raw.push(row);
  }
  const comments = normalizeThreadsCommentRows(raw, { accountHandle: profileHandle, now });
  let nextCursor = knownCursor ? cursorOf(knownCursor) : null;
  if (!unresolvedText) {
    let feedCursorSelected = false;
    for (const row of discovered) {
      const marker = cursorOf(row);
      if (!marker) continue;
      const markerTime = Date.parse(marker.created_at), nextTime = nextCursor ? Date.parse(nextCursor.created_at) : -Infinity;
      if (markerTime > nextTime || (!feedCursorSelected && markerTime === nextTime)) {
        nextCursor = marker;
        feedCursorSelected = true;
      }
    }
  }
  return { comments, cursor: nextCursor };
}

export async function postThreadsReply({ driver, human, visit, submit, checkStop = () => {}, commentUrl, replyText, expectedHandle = "", allowedHosts = [] }) {
  const url = safeThreadsUrl(commentUrl, allowedHosts), text = clean(replyText, 4000);
  if (!text) throw new Error("Threads: reply text is empty");
  visit(url.href); await human.between(); await driver.goto(url.href, { timeout: 45000 });
  const page = driver.page;
  const expected = handle(expectedHandle);
  if (expected) {
    const pageState = driver.pageState ? await driver.pageState().catch(() => "") : "";
    const active = await page.evaluate(readThreadsProfileHandle).catch(() => "");
    if (["login", "challenge"].includes(pageState) || !active || active !== expected)
      throw new AuthRequiredError(`Threads: войдите в @${expected} в серверном браузере задания.`);
  }
  const editorSelectors = ['textarea', '[contenteditable="true"][role="textbox"]', '[contenteditable="true"]'];
  const editor = async () => {
    for (const selector of editorSelectors) {
      const count = Math.min(await driver.count(selector).catch(() => 0), 20);
      for (let i = 0; i < count; i++) if (await page.locator(selector).nth(i).isVisible().catch(() => false)) return { selector, nth: i };
    }
    return null;
  };
  let target = await editor();
  if (!target) {
    const replyIndex = await driver.findByText('button,[role="button"]', { pattern: "reply|ответить|відповісти", flags: "iu" });
    if (replyIndex < 0) throw new Error("Threads: reply control was not found");
    await driver.click('button,[role="button"]', { nth: replyIndex });
    await human.wait(500);
    target = await editor();
  }
  if (!target) throw new Error("Threads: reply editor was not found");
  await driver.type(target.selector, text);
  checkStop();
  const candidates = 'button,[role="button"]';
  const count = Math.min(await driver.count(candidates).catch(() => 0), 300);
  let submitIndex = -1;
  for (let i = 0; i < count; i++) {
    const item = page.locator(candidates).nth(i);
    const label = `${await item.innerText().catch(() => "")} ${await item.getAttribute("aria-label").catch(() => "")}`.trim();
    const disabled = await item.isDisabled().catch(() => false);
    if (!disabled && /^(reply|post|ответить|опубликовать|відповісти|опублікувати)$/iu.test(label)) submitIndex = i;
  }
  if (submitIndex < 0) throw new Error("Threads: submit reply control was not found");
  const sending = { op: "threads_reply_post", submit: true };
  const visibleMatches = await page.evaluate((wanted) => [...document.querySelectorAll("article")].filter((article) => {
    const copy = article.cloneNode(true); copy.querySelectorAll("textarea,input,[contenteditable=true]").forEach((node) => node.remove());
    return (copy.innerText || copy.textContent || "").includes(wanted);
  }).length, text).catch(() => 0);
  return await submit(async () => {
    await driver.click(candidates, { nth: submitIndex });
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      checkStop();
      const matches = await page.evaluate((wanted) => [...document.querySelectorAll("article")].filter((article) => {
        const copy = article.cloneNode(true); copy.querySelectorAll("textarea,input,[contenteditable=true]").forEach((node) => node.remove());
        return (copy.innerText || copy.textContent || "").includes(wanted);
      }).length, text).catch(() => 0);
      if (matches > visibleMatches) {
        const replyUrl = await page.evaluate(findThreadsReplyPermalink, text).catch(() => "");
        let safeReplyUrl = "";
        if (replyUrl) safeReplyUrl = safeThreadsUrl(replyUrl, allowedHosts).href;
        return { status: "sent", confirmed: true, comment_url: `${url.origin}${url.pathname}`,
          reply_url: safeReplyUrl || `${url.origin}${url.pathname}` };
      }
      await human.wait(700);
    }
    const error = new Error("Threads did not confirm the reply; delivery is uncertain and must be verified before retrying.");
    error.deliveryOutcome = "uncertain";
    throw error;
  });
}
