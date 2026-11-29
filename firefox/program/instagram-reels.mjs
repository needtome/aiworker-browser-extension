/** Collect only post/reel permalinks from the opened Instagram profile, excluding suggested-profile cards. */
export function collectInstagramProfileReelsInPage({ account = "", limit = 30 } = {}) {
  const handleFrom = (value) => {
    try {
      const url = new URL(value, location.href);
      if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return "";
      const match = url.pathname.match(/^\/([A-Za-z0-9._]{1,30})(?:\/(?:reels|tagged|)?)*\/?$/i);
      return match && !["p", "reel", "reels", "explore", "stories", "accounts"].includes(match[1].toLowerCase()) ? match[1].toLowerCase() : "";
    } catch { return ""; }
  };
  const requested = handleFrom(account);
  const current = handleFrom(location.href);
  if (!requested || (current && current !== requested)) return [];
  const count = (value) => {
    let text = `${value || ""}`.trim();
    // Compact counts use comma as a decimal separator (1,2K), while an
    // un-suffixed 1,234 is a thousands-grouped integer.
    if (/[KMB]\s*$/i.test(text) && /,\d/.test(text)) text = text.replace(/,/g, ".");
    else text = text.replace(/,/g, "");
    const match = text.match(/[\d.]+\s*[KMB]?/i);
    if (!match) return null;
    const n = Number(match[0].replace(/\s/g, "").replace(/[KMB]/i, ""));
    const suffix = match[0].trim().slice(-1).toUpperCase();
    return Number.isFinite(n) ? Math.round(n * ({ K: 1e3, M: 1e6, B: 1e9 }[suffix] || 1)) : null;
  };
  const rows = [], seen = new Set();
  for (const anchor of document.querySelectorAll('main a[href*="/reel/"], main a[href*="/p/"]')) {
    let url;
    try { url = new URL(anchor.href, location.href); } catch { continue; }
    if (!/(^|\.)instagram\.com$/i.test(url.hostname) || !/^\/(?:reel|p)\/[A-Za-z0-9_-]+\/?$/i.test(url.pathname)) continue;
    url.search = ""; url.hash = "";
    const permalink = `${url.origin}${url.pathname}`;
    if (seen.has(permalink)) continue;
    seen.add(permalink);
    let card = anchor;
    for (let depth = 0; depth < 6 && card.parentElement; depth++) {
      card = card.parentElement;
      if (card.matches("article,li,[role='group'],[role='listitem']")) break;
    }
    const nearbyHandles = [...card.querySelectorAll('a[href]')].map((link) => handleFrom(link.href)).filter(Boolean);
    if (nearbyHandles.some((handle) => handle !== requested)) continue;
    const text = `${card.innerText || card.textContent || ""}`.replace(/\s+/g, " ").trim();
    const labels = [...card.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label") || "").join(" ");
    const metrics = `${labels} ${text}`;
    const viewMatch = metrics.match(/([\d,.]+\s*[KMB]?)\s*(?:views?|visualizzazioni|visualizaciones|просмотр\w*|перегляд\w*)/i);
    const likeMatch = metrics.match(/([\d,.]+\s*[KMB]?)\s*(?:likes?|mi piace|me gusta|отмет\w*\s+нрав|вподоб\w*)/i);
    const time = card.querySelector("time[datetime]");
    const image = anchor.querySelector("img[alt]") || card.querySelector("img[alt]");
    rows.push({ key: permalink, url: permalink, author: requested, title: (image?.alt || "").trim(), caption: text.slice(0, 2000),
      ...(viewMatch ? { views: count(viewMatch[1]) } : {}), ...(likeMatch ? { likes: count(likeMatch[1]) } : {}),
      ...(time?.dateTime || time?.getAttribute("datetime") ? { date: time?.dateTime || time?.getAttribute("datetime") } : {}) });
    if (rows.length >= Math.max(1, Math.min(30, Number(limit) || 30))) break;
  }
  return rows;
}
