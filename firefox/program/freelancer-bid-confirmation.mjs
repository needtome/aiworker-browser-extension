const decodeEntities = (value) => `${value || ""}`
  .replace(/&nbsp;|&#160;|&#xA0;/giu, " ")
  .replace(/&amp;/giu, "&")
  .replace(/&quot;/giu, '"')
  .replace(/&#39;|&apos;/giu, "'")
  .replace(/&lt;/giu, "<")
  .replace(/&gt;/giu, ">");

function visibleText(html) {
  return decodeEntities(`${html || ""}`
    .replace(/<(script|style|template|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<([a-z][a-z0-9-]*)\b(?=[^>]*(?:\shidden\b|aria-hidden\s*=\s*["']true["']|style\s*=\s*["'][^"']*display\s*:\s*none))[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<(br|hr)\b[^>]*>/giu, "\n")
    .replace(/<\/(?:article|aside|div|li|main|p|section|h[1-6]|tr|td|button)>/giu, "\n")
    .replace(/<[^>]*>/gu, " "))
    .replace(/[\t\f\v ]+/gu, " ").replace(/\s*\n\s*/gu, "\n").trim();
}

/** Pull the numeric project key from a route or the page's public project metadata. */
export function freelancerProjectId({ html = "", url = "" } = {}) {
  try {
    const path = new URL(`${url}`).pathname;
    const route = path.match(/\/projects?\/(?:[^/]+\/)?(\d{1,20})(?:\/|$)/iu);
    if (route) return route[1];
  } catch {}
  const markup = `${html || ""}`;
  const patterns = [
    /\bdata-project-id\s*=\s*["']?(\d{1,20})/iu,
    /["']project[_-]?id["']\s*:\s*["']?(\d{1,20})/iu,
    /\bprojectId\s*[:=]\s*["']?(\d{1,20})/iu,
  ];
  for (const pattern of patterns) {
    const found = markup.match(pattern);
    if (found) return found[1];
  }
  return "";
}

function apiBidRows(value, out = [], depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return out;
  if (Array.isArray(value)) {
    for (const row of value) apiBidRows(row, out, depth + 1);
    return out;
  }
  const keys = Object.keys(value);
  if (keys.some((key) => /^(?:bidder_id|user_id|freelancer_id|bidder|freelancer)$/iu.test(key))) out.push(value);
  for (const key of ["bids", "result", "data", "projects", "items"]) if (value[key] && typeof value[key] === "object") apiBidRows(value[key], out, depth + 1);
  return out;
}

function apiUserRows(value, out = [], depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return out;
  if (Array.isArray(value)) {
    for (const row of value) apiUserRows(row, out, depth + 1);
    return out;
  }
  if (value.id !== undefined && typeof value.username === "string") out.push(value);
  for (const child of Object.values(value)) if (child && typeof child === "object") apiUserRows(child, out, depth + 1);
  return out;
}

function apiUserIdForUsername(users, username) {
  const wanted = `${username || ""}`.trim().toLocaleLowerCase();
  if (!wanted) return "";
  const matches = [...new Set(apiUserRows(users).filter((row) => row.username.trim().toLocaleLowerCase() === wanted)
    .map((row) => `${row.id}`.trim()).filter(Boolean))];
  return matches.length === 1 ? matches[0] : "";
}

function ownBidInApi(bids, username, userId) {
  const ownName = `${username || ""}`.trim().toLocaleLowerCase();
  const ownId = `${userId || ""}`.trim();
  if (!ownName && !ownId) return false;
  return apiBidRows(bids).some((row) => {
    const users = [row, row.bidder, row.user, row.freelancer].filter((item) => item && typeof item === "object");
    return users.some((user) => {
      const ids = [user.bidder_id, user.user_id, user.freelancer_id, user.id].filter((id) => id !== undefined && id !== null).map(String);
      const names = [user.username, user.user_name, user.nickname].filter((name) => typeof name === "string").map((name) => name.trim().toLocaleLowerCase());
      return (!!ownId && ids.includes(ownId)) || (!!ownName && names.includes(ownName));
    });
  });
}

function ownBidCard(html, username, userId) {
  const ownName = `${username || ""}`.trim().toLocaleLowerCase();
  const ownId = `${userId || ""}`.trim();
  if (!ownName && !ownId) return false;
  const cards = /<(article|section|div)\b[^>]*(?:class|data-testid|data-test|id)\s*=\s*["'][^"']*(?:bid|proposal)[^"']*["'][^>]*>([\s\S]{0,5000}?)<\/\1>/giu;
  for (const match of `${html || ""}`.matchAll(cards)) {
    const card = match[0];
    if (ownName) {
      const cardText = visibleText(card).toLocaleLowerCase();
      const at = cardText.indexOf(ownName);
      const before = at > 0 ? cardText[at - 1] : "";
      const after = at >= 0 ? cardText[at + ownName.length] || "" : "";
      if (at >= 0 && !/[\p{L}\p{N}_-]/u.test(before) && !/[\p{L}\p{N}_-]/u.test(after)) return true;
    }
    if (ownId && new RegExp(`\\bdata-(?:user|bidder|freelancer)-id\\s*=\\s*["']${ownId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}["']`, "iu").test(card)) return true;
  }
  return false;
}

function closedProject(projectStatus, visible) {
  const statuses = [];
  const collect = (value, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 6) return;
    if (Array.isArray(value)) { for (const item of value) collect(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      if (/^(?:status|project_status|bidding_status)$/iu.test(key) && typeof item === "string") statuses.push(item);
      else if (item && typeof item === "object") collect(item, depth + 1);
    }
  };
  if (typeof projectStatus === "string") statuses.push(projectStatus); else collect(projectStatus);
  const raw = statuses.join(" ").replace(/[_-]+/gu, " ");
  if (/\b(?:closed|frozen|ended|complete|completed|awarded|cancelled|canceled|inactive|in progress)\b/iu.test(raw)) return "проект закрыт или заморожен по статусу Freelancer";
  if (/\b(?:bidding|bids|proposals?)\s+(?:is\s+)?closed\b|project\s+(?:is\s+)?(?:closed|frozen)|проект\s+(?:закрыт|заморожен)|при[её]м ставок заверш[её]н/iu.test(visible))
    return "на странице Freelancer указано, что проект закрыт или заморожен";
  return "";
}

/** Only an API row or a card tied to this account proves that the bid exists. */
export function classifyFreelancerBidConfirmation({ html = "", text = "", username = "", userId = "", url = "", apiBids = null, apiUsers = null, apiReadComplete = false, projectStatus = null } = {}) {
  const visible = `${visibleText(html)}\n${text || ""}`.replace(/\s+/gu, " ").trim();
  const resolvedUserId = apiUserIdForUsername(apiUsers, username);
  const configuredUserId = `${userId || ""}`.trim();
  if (configuredUserId && resolvedUserId && configuredUserId !== resolvedUserId) return null;
  const effectiveUserId = configuredUserId || resolvedUserId;
  const identityKnown = !!effectiveUserId;
  if (ownBidInApi(apiBids, username, effectiveUserId)) return { success: true, evidence: "matching account in project bids API" };
  if (ownBidCard(html, username, userId)) return { success: true, evidence: "own account on project bid card" };
  const closedReason = closedProject(projectStatus, visible);
  if (closedReason && apiReadComplete && identityKnown) return { closed: true, reason: closedReason };
  return null;
}
