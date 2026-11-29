import { elementFingerprint, fieldCaption } from "./element-fingerprint.mjs";
export const elementFingerprintInstaller = `globalThis.__aiwFieldCaption = (${fieldCaption.toString()}); globalThis.__aiwElementFingerprint = (${elementFingerprint.toString()});`;
export const withElementFingerprint = (args = {}) => args;

// The page logic of a manual MCP browser session (ADR 118, ADR 137), shared by the server's runner
// (runtime/webhub/src/browser-mcp.mjs, Playwright page.evaluate) and the extension's (extension/src/mcp.mjs,
// scripting.executeScript in the owner's own browser). The UPPERCASE functions run inside the page: each is self-contained
// (DOM globals only, no closure), so a browser can serialize it. The rest is plain JS without node: imports — the site scope,
// LinkedIn addresses, the result cards and the verdict on what a navigation gave.
export const QUERY = new Set(["keywords", "location", "geoId", "f_TPR", "f_E", "f_JT", "f_WT", "f_SB2", "start", "currentJobId", "position", "pageNum", "origin", "distance", "datePosted", "sortBy", "searchId", "sid"]);
/** Scroll a lazy list: the given ref's scrollable ancestor, else the largest scrollable box on the page (LinkedIn Jobs' left list), else the window. */
export const SCROLL = ({ pixels, to, target, ref, more }) => {
  const scrollable = (e) => { const st = getComputedStyle(e); return /(auto|scroll|overlay)/.test(st.overflowY) && e.scrollHeight > e.clientHeight + 40 && e.getClientRects().length > 0; };
  const up = (e) => { while (e && e !== document.body && e !== document.documentElement && !scrollable(e)) e = e.parentElement; return e && e !== document.body && e !== document.documentElement ? e : null; };
  // the list of results, not the detail pane (AW-25): the scrollable box around the result cards themselves
  const ITEMS = "li[data-occludable-job-id], [data-job-id], [data-urn*='urn:li:activity'], [data-urn*='urn:li:share'], [data-urn*='urn:li:ugcPost'], [data-id*='urn:li:activity'], [data-id*='urn:li:share'], [data-id*='urn:li:ugcPost'], [data-componentkey*='urn:li:'], [componentkey*='urn:li:'], [data-chameleon-result-urn], div.feed-shared-update-v2, li.reusable-search__result-container, li.vacancyCardItem, div.vacancyCardItem, section.jobs li, [data-testid='expandable-text-box']";
  const DETAIL = ".jobs-search__job-details--wrapper, .jobs-search__job-details, .jobs-details, .scaffold-layout__detail";
  let box = null, role = "window";
  if (ref) { box = up(document.querySelectorAll(ref.selector)[ref.index] || null); role = box ? "ref" : "window"; }
  else if (target === "detail") { box = up(document.querySelector(DETAIL)?.querySelector("*") || null) || document.querySelector(DETAIL); role = box ? "detail" : "window"; }
  else if (target !== "window") {
    const counts = new Map();
    for (const item of document.querySelectorAll(ITEMS)) { const c = up(item); if (c && !c.closest(DETAIL)) counts.set(c, (counts.get(c) || 0) + 1); }
    box = [...counts].sort((x, y) => y[1] - x[1])[0]?.[0] || null;
    if (box) role = "results";
    else if (target === "auto") {
      // no known cards: the largest scrollable box outside a detail pane, else the window
      box = [...document.querySelectorAll("main *, div, section, ul")].filter((e) => scrollable(e) && !e.closest(DETAIL)).sort((x, y) => y.clientHeight * y.clientWidth - x.clientHeight * x.clientWidth)[0] || null;
      role = box ? "largest" : "window";
    }
  }
  const el = box || document.scrollingElement || document.documentElement;
  const before = el.scrollTop;
  if (to === "end") el.scrollTop = el.scrollHeight; else if (to === "top") el.scrollTop = 0; else el.scrollTop = before + pixels;
  const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 5;
  // at the end of a list that loads in portions: the site's own «show more results» button (only these; no other click)
  let loadedMore = false;
  if (more && atEnd && to !== "top") {
    const btn = [...document.querySelectorAll("button.scaffold-finite-scroll__load-button, button.infinite-scroller__show-more-button, button")]
      .find((x) => x.offsetParent && /^(show more results|see more results|показать больше результатов|показати більше результатів|load more)$/i.test((x.innerText || "").trim()));
    if (btn) { btn.click(); loadedMore = true; }
  }
  const name = box ? `${box.tagName.toLowerCase()}${box.id ? "#" + box.id : ""}${box.classList[0] ? "." + box.classList[0] : ""}` : "window";
  return { container: name, role, scrolled: el.scrollTop - before, scroll_top: el.scrollTop, scroll_height: el.scrollHeight, at_end: atEnd && !loadedMore, ...(loadedMore ? { loaded_more: true } : {}),
    ...(el === (document.scrollingElement || document.documentElement) && el.scrollHeight <= el.clientHeight + 5 && !box ? { scrollable: false } : {}) };
};
/** LinkedIn Jobs: the selected card's id (address currentJobId, else the highlighted card) and the id the description pane shows.
 * After a new search the pane may still show the previous job next to the new list: the ids then differ (Dots, 22.10.2026). */
export const DETAIL_IDS = ({ final = false } = {}) => {
  const pageUrl = new URL(location.href);
  const postPath = pageUrl.pathname.match(/^\/feed\/update\/(urn:li:(?:activity|share|ugcPost):\d+)\/?$/);
  if (pageUrl.hostname === "www.linkedin.com" && postPath) {
    const type = postPath[1].match(/urn:li:(activity|share|ugcPost):/i)?.[1] || "activity";
    const postId = `urn:li:${({ activity: "activity", share: "share", ugcpost: "ugcPost" })[type.toLowerCase()] || "activity"}:${postPath[1].match(/(\d+)$/)?.[1] || ""}`;
    const hasId = (e) => [e, ...e.querySelectorAll("*")].some((x) => [...x.attributes].some((a) => a.value.includes(postPath[1])));
    const candidates = [...document.querySelectorAll("div.feed-shared-update-v2, [data-urn], [data-id], [data-componentkey], [componentkey], [data-chameleon-result-urn]")];
    const card = candidates.find((e) => hasId(e) && e.querySelector(".update-components-text, .feed-shared-update-v2__description, .feed-shared-inline-show-more-text, [data-testid='expandable-text-box']"))
      || candidates.find((e) => e.matches("div.feed-shared-update-v2")) || document.querySelector("main");
    const text = (card?.querySelector(".update-components-text, .feed-shared-update-v2__description, .feed-shared-inline-show-more-text, [data-testid='expandable-text-box']")?.innerText || "").trim()
      || (card?.innerText || "").trim().slice(0, 4000);
    const author = card?.querySelector(".update-components-actor__title, .update-components-actor__name, .entity-result__title-text, .feed-shared-actor__name")?.innerText?.trim() || "";
    const date = card?.querySelector(".update-components-actor__sub-description, .feed-shared-actor__sub-description, time")?.innerText?.trim() || "";
    const comments = card?.querySelector(".social-details-social-counts__comments, button[aria-label*='comment' i] span")?.innerText?.trim() || "";
    const comments_text = [...(card?.querySelectorAll("li.comments-comment-item, .comments-comment-item, [data-testid='comment']") || [])].map((e) => (e.innerText || "").trim()).filter(Boolean).slice(0, 30);
    return { selected_id: postId, detail_id: postId, post_id: postId, title: author, author, text: text.slice(0, 4000), date, comments, comments_text };
  }
  const idOf = (href) => (`${href || ""}`.match(/jobs\/view\/(\d+)/) || [])[1] || "";
  const selected = new URL(location.href).searchParams.get("currentJobId") || idOf(location.pathname)
    || document.querySelector("li[data-occludable-job-id] .jobs-search-results-list__list-item--active, .job-card-container--clicked, [aria-current='page'][data-job-id]")?.closest("[data-occludable-job-id],[data-job-id]")?.getAttribute("data-occludable-job-id")
    || document.querySelector(".job-card-container--clicked")?.getAttribute("data-job-id") || "";
  const viewId = idOf(location.pathname);
  // a direct /jobs/view/<id> page has no list: the page itself is the pane (AW-29: Nexcess 4449237226 read as stale)
  const pane = [".jobs-search__job-details--wrapper", ".jobs-search__job-details", ".jobs-details", ".scaffold-layout__detail", ".job-view-layout", "main"].map((q) => document.querySelector(q)).find(Boolean) || null;
  let shown = pane ? ((pane.matches("[data-job-id]") ? pane.getAttribute("data-job-id") : pane.querySelector("[data-job-id]")?.getAttribute("data-job-id"))
    || idOf(pane.querySelector(".job-details-jobs-unified-top-card__job-title a, .jobs-unified-top-card__job-title a")?.href)) : "";
  if (!shown && viewId) shown = viewId;
  // the 2026 job page has hashed classes and no h1: the job's name is the first part of the page title («Senior WordPress Developer | Nexcess | LinkedIn»)
  const title = (pane?.querySelector(".job-details-jobs-unified-top-card__job-title, .jobs-unified-top-card__job-title, h1")?.innerText || "").trim()
    || (viewId ? document.title.split(" | ")[0].trim() : "");
  const descriptionSelectors = [".jobs-description__content", ".jobs-box__html-content", ".show-more-less-html__markup", "#job-details",
    "article.jobs-description", ".jobs-description", ".top-card-layout__description", ".top-card__description", ".description__text", "[class*='description__text']",
    ...(viewId ? ["article"] : [])];
  const roots = [...new Set([pane, document].filter(Boolean))];
  const tried = [], candidates = [];
  for (const selector of descriptionSelectors) {
    tried.push(selector);
    for (const root of roots) for (const node of root.querySelectorAll(selector)) {
      if (node.isConnected && !node.closest("[hidden], [aria-hidden='true']")) candidates.push({ node, selector });
    }
  }
  // #AW-166: the 2026 job page has hashed classes and no known description block; the section under «About the job» is the description
  // An empty standard placeholder must not suppress AW-166's heading fallback. This occurs on direct /jobs/view/<id>/ pages
  // where the metadata shell is rendered before the article that contains «About the job».
  if (!candidates.some(({ node }) => `${node.innerText || node.textContent || ""}`.trim())) {
    const heading = /^(?:about the job|about this job|job description|об этой вакансии|о вакансии|описание вакансии|про вакансію|опис вакансії)$/i;
    const head = [...(pane || document).querySelectorAll("h1, h2, h3, h4, strong, span, div")].find((node) => node.isConnected && node.childElementCount <= 1
      && heading.test(`${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim()) && !node.closest("[hidden], [aria-hidden='true']"));
    let section = head?.parentElement || null, short = null;
    const own = `${head?.innerText || ""}`.trim().length, sizeOf = (node) => `${node.innerText || ""}`.trim().length;
    // a short description (under 80 characters past the heading) climbed to <body>/<main> and was lost: the first block that
    // holds more than the heading is the description then
    while (section && section !== document.body && sizeOf(section) < own + 80) { if (!short && section.tagName !== "MAIN" && sizeOf(section) > own) short = section; section = section.parentElement; }
    if (short && (!section || section === document.body || section.tagName === "MAIN")) section = short;
    if (section && section !== document.body && section.tagName !== "MAIN") { tried.push("heading:about-the-job"); candidates.push({ node: section, selector: "heading:about-the-job", heading: head }); }
    else tried.push("heading:about-the-job");
  }
  const textOf = (node) => {
    if (!node) return "";
    const clone = node.cloneNode(true);
    clone.querySelectorAll("button, [role='button'], [hidden], [aria-hidden='true']").forEach((control) => control.remove());
    return `${clone.innerText || clone.textContent || ""}`.replace(/\r/g, "").split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  };
  const chosen = candidates.find(({ node }) => textOf(node)) || candidates[0] || null;
  const box = chosen?.node || null;
  let text = textOf(box);
  if (chosen?.heading) { const h = `${chosen.heading.innerText || ""}`.replace(/\s+/g, " ").trim(); if (h && text.startsWith(h)) text = text.slice(h.length).trim(); }
  const container = box?.closest("#job-details, article, .jobs-description, .jobs-box__html-content, .top-card-layout__description, .top-card__description")
    || box?.parentElement || box;
  const expanderLabels = [...(container?.querySelectorAll("button, [role='button']") || [])].filter((button) => {
    if (!button.isConnected || !button.getClientRects().length) return false;
    const expandable = /^(?:(?:…|\.\.\.)\s*)?(?:show more|see more|more|развернуть|розгорнути|показать больше|показать ещё|показать еще|показати більше|показати ще|ще|більше)(?:\s*…)?$/i;
    return [button.getAttribute("aria-label"), button.getAttribute("title"), button.innerText || button.textContent]
      .some((label) => expandable.test(`${label || ""}`.replace(/\s+/g, " ").trim().toLowerCase()));
  });
  const bodyText = `${document.body?.innerText || document.body?.textContent || ""}`.slice(0, 5000);
  const statusRoot = [".jobs-search__job-details--wrapper", ".jobs-search__job-details", ".jobs-details", ".scaffold-layout__detail", ".job-view-layout"]
    .map((selector) => document.querySelector(selector)).find(Boolean) || (viewId ? document.querySelector("main") : null);
  const selectedCard = selected ? [...document.querySelectorAll("[data-occludable-job-id], [data-job-id]")].find((card) =>
    card.getAttribute("data-occludable-job-id") === selected || card.getAttribute("data-job-id") === selected) : null;
  const statusSource = [statusRoot?.innerText || "", selectedCard?.innerText || ""].filter(Boolean).join("\n");
  const statusLines = statusSource.replace(/\r/g, "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const appliedLine = statusLines.find((line) => /^(?:applied(?:\s+(?:\d+\s+(?:day|week|month|year)s?\s+ago|on (?:the )?company website|to this job))?|application submitted|you applied(?: to this job)?)(?:\s*[.!•·].*)?$/i.test(line)
    || /^(?:подано(?:\s+.+)?|заявк[ау]\s+подан[ао]?(?:\s+.+)?|заявка отправлена(?:\s+.+)?|відгук надіслано(?:\s+.+)?|заявк[ау]\s+подано(?:\s+.+)?|заявку надіслано(?:\s+.+)?)(?:\s*[.!•·].*)?$/iu.test(line));
  const statusLabels = statusRoot ? [...statusRoot.querySelectorAll("button, [role='button'], a[role='button']")]
    .filter((element) => element.isConnected && element.getClientRects().length && !element.closest("[hidden], [aria-hidden='true']"))
    .flatMap((element) => [element.getAttribute("aria-label"), element.getAttribute("title"), element.innerText || element.textContent]
      .filter(Boolean).map((label) => label.replace(/\s+/g, " ").trim())) : [];
  const labelApplied = statusLabels.find((label) => /^(?:applied(?:\s+(?:\d+\s+(?:day|week|month|year)s?\s+ago|on (?:the )?company website|to this job))?|application submitted|you applied(?: to this job)?|подано(?:\s+.+)?|заявк[ау]\s+подан[ао]?(?:\s+.+)?|заявка отправлена(?:\s+.+)?|відгук надіслано(?:\s+.+)?|заявк[ау]\s+подано(?:\s+.+)?|заявку надіслано(?:\s+.+)?)(?:\s*[.!•·].*)?$/iu.test(label));
  const applyAction = statusLabels.find((label) => /^(?:(?:easy\s+)?apply(?:\s+(?:now|to .+|on (?:the )?company website))?|откликнуться|подать заявку|відгукнутися|подати заявку)$/i.test(label));
  const applied_status = appliedLine || labelApplied ? "applied" : applyAction ? "not_applied" : "unknown";
  const applied_text = appliedLine || labelApplied || (applyAction && applied_status === "not_applied" ? applyAction : "");
  const blocked = !!document.querySelector("#captcha, [id*='captcha' i], [class*='captcha' i], [class*='challenge' i], [data-test-id*='challenge' i]")
    || (!box && /unusual traffic|verify that you are human|security check|access denied|too many requests/i.test(`${document.title} ${bodyText.slice(0, 1500)}`));
  const loginRequired = /(?:sign|log) in to (?:view|see|access) (?:the )?(?:full )?(?:job )?(?:description|details)|join linkedin to (?:view|see|read|access)|войдите, чтобы (?:посмотреть|увидеть|прочитать) (?:полное )?описание/i.test(bodyText.slice(0, 2500));
  const loginMarker = !!document.querySelector("#authwall, [data-test-id*='authwall' i], .authwall, .signin-modal");
  const loginWall = loginMarker || loginRequired || (!text && !!document.querySelector("form[action*='login']"));
  const hasJobContext = !!(title || viewId || selected || pane);
  const status = blocked ? "blocked" : loginWall && (loginMarker || loginRequired || !text) ? "login_wall" : text ? (expanderLabels.length ? "truncated" : "full")
    : box ? "not_loaded" : hasJobContext && !final ? "not_loaded" : "not_present";
  return { selected_id: selected, detail_id: shown, title, text, applied_status, applied_text, description_status: status, description_length: text.length,
    description_selector: chosen?.selector || null, description_selectors_tried: tried, description_expander_count: expanderLabels.length,
    description_note: status === "full" ? "A non-empty description block was found and no visible expansion button remains."
      : status === "truncated" ? "Description text is present, and a visible expansion button remains."
        : status === "not_loaded" ? "The job is visible but its description block is empty or has not appeared yet."
          : status === "not_present" ? "No known job description block was found."
            : status === "login_wall" ? "LinkedIn requires sign-in before showing the job description."
              : "LinkedIn is showing a challenge or access block." };
};
/** Re-find and scroll the current job description block; no DOM node is retained across page scripts. */
export const SCROLL_JOB_DESCRIPTION = () => {
  const selectors = [".jobs-description__content", ".jobs-box__html-content", ".show-more-less-html__markup", "#job-details", "article.jobs-description",
    ".jobs-description", ".top-card-layout__description", ".top-card__description", ".description__text", "[class*='description__text']",
    ...(/\/jobs\/view\/\d+\/?$/.test(location.pathname) ? ["article"] : [])];
  for (const selector of selectors) {
    const node = [...document.querySelectorAll(selector)].find((candidate) => candidate.isConnected && !candidate.closest("[hidden], [aria-hidden='true']"));
    if (!node) continue;
    if (!`${node.innerText || node.textContent || ""}`.trim()) {
      let scrollTarget = null;
      for (let ancestor = node.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
        if (/(auto|scroll|overlay)/.test(getComputedStyle(ancestor).overflowY) && ancestor.scrollHeight > ancestor.clientHeight + 5) { scrollTarget = ancestor; break; }
      }
      const root = document.scrollingElement || document.documentElement;
      if (!scrollTarget && root.scrollHeight > root.clientHeight + 5) scrollTarget = root;
      if (scrollTarget) {
        const before = scrollTarget.scrollTop;
        scrollTarget.scrollTop = Math.min(scrollTarget.scrollHeight, before + Math.max(300, Math.floor(scrollTarget.clientHeight * 0.75)));
        return { found: true, selector, scrolled: scrollTarget.scrollTop !== before, container: scrollTarget === root ? "document" : "detail", scroll_top: scrollTarget.scrollTop };
      }
    }
    node.scrollIntoView?.({ block: "center", inline: "nearest" });
    return { found: true, selector, scrolled: typeof node.scrollIntoView === "function" };
  }
  const pane = document.querySelector(".jobs-search__job-details--wrapper, .jobs-search__job-details, .jobs-details, .scaffold-layout__detail, .job-view-layout, main");
  if (pane) {
    const root = document.scrollingElement || document.documentElement;
    const scrollTarget = pane.scrollHeight > pane.clientHeight + 40 ? pane : root;
    const before = scrollTarget.scrollTop;
    if (scrollTarget.scrollHeight > scrollTarget.clientHeight + 5) scrollTarget.scrollTop = Math.min(scrollTarget.scrollHeight, before + Math.max(300, Math.floor(scrollTarget.clientHeight * 0.75)));
    else pane.scrollIntoView?.({ block: "center", inline: "nearest" });
    return { found: false, selector: null, scrolled: scrollTarget.scrollTop !== before || typeof pane.scrollIntoView === "function",
      container: scrollTarget === root ? "document" : "detail", scroll_top: scrollTarget.scrollTop };
  }
  return { found: false, selector: null, scrolled: false };
};
/** Visible active filter chips only; unselected filter menus are not evidence that a filter was applied. */
export const LINKEDIN_FILTER_PILLS = () => {
  const selectors = ["[class*='selected-filter']", "[aria-pressed='true']", "[aria-selected='true']", "[data-filter-active='true']"];
  const filterRegions = [...document.querySelectorAll(".search-reusables__filters-bar, .jobs-search__filter-bar, .jobs-search-box__filter, [data-view-name*='search-filter'], [role='toolbar'][aria-label*='filter' i]")];
  const visible = (node) => node.isConnected && !node.closest("[hidden], [aria-hidden='true']") && node.getClientRects().length > 0;
  const pills = [];
  for (const selector of selectors) for (const node of document.querySelectorAll(selector)) {
    if (!visible(node) || !(filterRegions.some((region) => region.contains(node)) || node.matches("[data-filter-active='true']"))) continue;
    const text = `${node.getAttribute("aria-label") || ""} ${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim();
    if (text && !pills.includes(text)) pills.push(text.slice(0, 160));
  }
  for (const region of filterRegions) for (const node of region.querySelectorAll(".artdeco-pill, [class*='selected-filter']")) {
    if (!visible(node)) continue;
    const text = `${node.getAttribute("aria-label") || ""} ${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim();
    if (text && !pills.includes(text)) pills.push(text.slice(0, 160));
  }
  return pills.slice(0, 30);
};
export const STRUCTURE = () => {
  const sig = (e) => e.tagName.toLowerCase() + [...e.classList].slice(0, 3).map((c) => "." + c).join("");
  const shape = (h) => { try { const u = new URL(h); return u.hostname + u.pathname.replace(/\d{3,}/g, "N").replace(/urn:li:[a-zA-Z]+:N/g, "urn:li:X:N").slice(0, 80); } catch { return ""; } };
  const editorRoot = (frame) => {
    if (frame?.tagName !== "IFRAME") return null;
    try { const doc = frame.contentDocument, body = doc?.body; return body ? (doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') || (body.isContentEditable || doc.designMode === "on" ? body : null)) : null; }
    catch { return null; }
  };
  const richEditable = (e) => !!e && !e.matches?.("input,textarea") && (e.isContentEditable || (e.hasAttribute("contenteditable") && e.getAttribute("contenteditable") !== "false") || (e.getAttribute("role") || "").toLowerCase() === "textbox"
    || (e.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && e.isContentEditable) || !!editorRoot(e));
  const fieldCaption = (x) => {
    if (!x?.matches?.('textarea,select,input:not([type="hidden"])')) return "";
    const tidy = (value) => `${value || ""}`.replace(/\s+/g, " ").trim().replace(/[\s*:]+$/, "");
    const useful = (value) => { const text = tidy(value); return text.length >= 2 && text.length <= 100 && !/^\d+\s*\/\s*\d+$/.test(text) ? text : ""; };
    const labels = [...(x.labels || [])].map((label) => label.innerText || label.textContent || "");
    if (x.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === x.id) labels.push(label.innerText || label.textContent || "");
    const ids = `${x.getAttribute("aria-labelledby") || ""}`.trim();
    if (ids) for (const id of ids.split(/\s+/)) { const label = document.getElementById(id); if (label) labels.push(label.innerText || label.textContent || ""); }
    const label = labels.map(useful).find(Boolean); if (label) return label;
    const file = (x.getAttribute("type") || "").toLowerCase() === "file";
    if (!file) for (let n = x.parentElement, depth = 0; n && n !== document.body && depth < 8; n = n.parentElement, depth++) {
      if (!n.matches?.(".v-input,.v-text-field")) continue;
      const vLabel = [...n.querySelectorAll(".v-label")].find((item) => item.getClientRects().length);
      const text = vLabel && useful(vLabel.innerText || vLabel.textContent); if (text) return text;
    }
    for (let n = x, depth = 0; n && n !== document.body && depth < 8; n = n.parentElement, depth++) {
      if (file) {
        const upload = [...n.querySelectorAll('label,button,[role="button"],.v-label,h1,h2,h3,h4,h5,h6,[class*="title"]')]
          .filter((item) => item.getClientRects().length).map((item) => useful(item.innerText || item.textContent))
          .find((text) => text && /(?:файл|обложк|добав|загруз|upload|cover)/i.test(text));
        if (upload) return upload;
      }
      for (let p = n.previousElementSibling, k = 0; p && k < 4; p = p.previousElementSibling, k++) {
        if (p.matches('input,textarea,select') || p.querySelector('input,textarea,select')) continue;
        const copy = p.cloneNode(true); copy.querySelectorAll('button,[role=button],a,svg,[aria-hidden="true"],.d-none,[hidden]').forEach((node) => node.remove());
        const text = useful(copy.innerText || copy.textContent); if (text) return text;
      }
    }
    return `${x.id || ""}`.replace(/[-_]+/g, " ").trim().slice(0, 60);
  };
  const editorLabel = (e, fieldNumber) => {
    const labelOf = (node) => {
      const labels = [];
      if (node.labels) for (const label of node.labels) labels.push(label.innerText || label.textContent || "");
      if (node.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === node.id) labels.push(label.innerText || label.textContent || "");
      const wrap = node.closest?.("label"); if (wrap) labels.push(wrap.innerText || wrap.textContent || "");
      const ids = `${node.getAttribute("aria-labelledby") || ""}`.trim();
      if (ids) for (const id of ids.split(/\s+/)) { const label = document.getElementById(id); if (label) labels.push(label.innerText || label.textContent || ""); }
      return labels.map((x) => `${x || ""}`.replace(/\s+/g, " ").trim()).filter(Boolean);
    };
    const names = [e.getAttribute("aria-label"), ...labelOf(e)];
    let region = e;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])];
      if (fields.length) {
        const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
        const field = fields.sort((a, b) => distance(e, a) - distance(e, b))[0]; names.push(field.getAttribute("aria-label"), field.getAttribute("placeholder"), ...labelOf(field)); break;
      }
    }
    names.push(e.getAttribute("placeholder"), e.getAttribute("title"), e.getAttribute("name"));
    const direct = names.map((x) => `${x || ""}`.replace(/\s+/g, " ").trim()).find(Boolean);
    if (direct) return direct;
    const caption = fieldCaption(e);
    return caption || `Поле без подписи #${fieldNumber} (${(e.getAttribute("type") || e.tagName.toLowerCase()).toLowerCase()})`;
  };
  const fieldSelector = 'input:not([type="hidden"]):not([type="password"]):not([type="file"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]),textarea,select,[contenteditable],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,iframe';
  const fields = [...document.querySelectorAll(fieldSelector)]
    .filter((e) => e.getClientRects().length && (e.tagName !== "IFRAME" || !!editorRoot(e))
      && (richEditable(e) || e.matches('input,textarea,select')))
    .filter((e) => !e.parentElement?.closest('[contenteditable="true"],[role="textbox"]'))
    .slice(0, 60).map((e, index) => {
      const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
      const role = e.getAttribute("role") || (richEditable(e) ? "textbox" : tag === "select" ? "combobox" : type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : "textbox");
      return { role, name: editorLabel(e, index + 1), tag, ...(type ? { type } : {}), editable: true,
        ...(e.getAttribute("aria-multiline") === "true" ? { multiline: true } : {}) };
    });
  const groups = [];
  for (const parent of document.querySelectorAll("main, main *, body > div *")) {
    const kids = [...parent.children]; if (kids.length < 3) continue;
    const by = new Map(); for (const k of kids) { const g = sig(k); by.set(g, (by.get(g) || 0) + 1); }
    for (const [g, n] of by) if (n >= 3) {
      const k = kids.find((x) => sig(x) === g);
      groups.push({ parent: sig(parent), child: g, count: n, depth: (() => { let d = 0, e = parent; while (e && d < 40) { e = e.parentElement; d++; } return d; })(),
        attrs: [...new Set([...k.querySelectorAll("*")].slice(0, 400).flatMap((x) => [...x.attributes].map((a) => a.name)).filter((a) => a.startsWith("data-") || a.startsWith("aria-") || a === "role" || a === "dir"))].slice(0, 30),
        links: [...new Set([...k.querySelectorAll("a[href]")].slice(0, 30).map((a) => shape(a.href)).filter(Boolean))].slice(0, 12),
        testids: [...new Set([...k.querySelectorAll("[data-testid]")].slice(0, 200).map((x) => x.getAttribute("data-testid")))].slice(0, 15),
        urn_attrs: [...new Set([k, ...k.querySelectorAll("*")].slice(0, 2000).flatMap((x) => [...x.attributes].filter((a) => /urn:li:[a-zA-Z]+:\d+|urn%3Ali%3A/i.test(a.value)).map((a) => a.name + "=" + (a.value.match(/urn(?::|%3A)li(?::|%3A)[a-zA-Z]+/) || [""])[0])))].slice(0, 10),
        text_chars: (k.innerText || "").length, in_nav: !!parent.closest("nav, header, footer, [role='navigation']") });
    }
  }
  groups.sort((a, b) => b.count * Math.min(b.text_chars, 2000) - a.count * Math.min(a.text_chars, 2000));
  return { title_chars: (document.title || "").length, fields, groups: groups.slice(0, 25) };
};
/** Result cards of a listing: LinkedIn job / post cards, else repeated list items with a link. Placeholders count as not loaded. */
export const CARDS = ({ cursor = null, limit = 200, budget_ms = 6000 } = {}) => {
  const txt = (e) => (e?.innerText || "").trim().replace(/\s+/g, " ");
  const out = [];
  const started = Date.now(), requestedBudget = Number(budget_ms), timeBudget = Number.isFinite(requestedBudget) && requestedBudget > 0 ? Math.min(10000, requestedBudget) : 6000;
  const batchLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 200)));
  let nodeIndexes = null;
  const indexOfNode = (target) => {
    if (!nodeIndexes) { nodeIndexes = new Map(); const nodes = document.querySelectorAll("*"); for (let i = 0; i < nodes.length; i++) nodeIndexes.set(nodes[i], i); }
    return nodeIndexes.get(target);
  };
  const cursorIsValid = (kind) => cursor && cursor.page === location.href && cursor.kind === kind && Number.isInteger(cursor.offset) && cursor.offset >= 0;
  const pageCursor = (kind) => cursorIsValid(kind) ? cursor.offset : 0;
  const URN = /urn:li:(?:activity|ugcPost|share):\d+/ig;
  const canonicalPostId = (value) => {
    const m = `${value || ""}`.match(/urn:li:(activity|share|ugcPost):(\d+)/i);
    return m ? `urn:li:${({ activity: "activity", share: "share", ugcpost: "ugcPost" })[m[1].toLowerCase()]}:${m[2]}` : "";
  };
  const urnsInValue = (value, budget) => {
    const source = String(value || "");
    const collect = (text) => [...text.matchAll(URN)].map((m) => canonicalPostId(m[0])).filter(Boolean);
    let found = collect(source);
    let decoded = source;
    try { decoded = decodeURIComponent(source); } catch { }
    found.push(...collect(decoded));
    if (found.length || source.length < 24 || source.length > 8192 || budget.left <= 0) return [...new Set(found)];
    const candidates = decoded.match(/[A-Za-z0-9+/_-]{24,}={0,2}/g) || [];
    for (const candidate of candidates.slice(0, 12)) {
      if (candidate.length > 8192 || budget.left-- <= 0) break;
      let encoded = candidate.replace(/-/g, "+").replace(/_/g, "/");
      if (encoded.length % 4 === 1) continue;
      encoded += "=".repeat((4 - encoded.length % 4) % 4);
      try { found.push(...collect(atob(encoded))); } catch { }
    }
    return [...new Set(found)];
  };
  const urnInElements = (elements) => {
    const budget = { left: 200 };
    let checked = 0, found = [];
    for (const el of elements.slice(0, 2000)) for (const attr of [...el.attributes]) {
      if (checked++ >= 3000) break;
      found.push(...urnsInValue(attr.value, budget));
    }
    found = [...new Set(found)];
    return found.find((urn) => urn.startsWith("urn:li:activity:")) || found[0] || "";
  };
  const pageCoverage = (kind, loaded, total, noResults = false, partial = "", candidateCards = null, nextCursor = null) => {
    const selectors = kind === "linkedin_jobs" ? "li[data-occludable-job-id], div[data-job-id], li.jobs-search-results__list-item, li.scaffold-layout__list-item"
      : kind === "linkedin_applied_jobs" ? "li[data-occludable-job-id], [data-job-id], li.scaffold-layout__list-item, a[href*='/jobs/view/']"
      : "[data-urn*='urn:li:'], [data-id*='urn:li:'], [data-chameleon-result-urn*='urn:li:'], [data-componentkey], [data-component-key], div.feed-shared-update-v2, a[href*='/feed/update/'], a[href*='/posts/'], [data-testid='expandable-text-box']";
    const scrollableCache = new WeakMap();
    const scrollable = (e) => { if (scrollableCache.has(e)) return scrollableCache.get(e); const style = getComputedStyle(e), value = /(auto|scroll|overlay)/.test(style.overflowY) && e.scrollHeight > e.clientHeight + 40; scrollableCache.set(e, value); return value; };
    const counts = new Map();
    if (!nextCursor) for (const card of candidateCards || document.querySelectorAll(selectors))
      for (let e = card.parentElement; e && e !== document.body; e = e.parentElement) if (scrollable(e)) counts.set(e, (counts.get(e) || 0) + 1);
    const box = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || null, root = document.scrollingElement || document.documentElement;
    const end_of_page = box ? box.scrollTop + box.clientHeight >= box.scrollHeight - 24
      : root?.scrollHeight > root?.clientHeight ? root.scrollTop + root.clientHeight >= root.scrollHeight - 24 : true;
    const controls = nextCursor ? [] : [...document.querySelectorAll(".artdeco-pagination__button--next, .jobs-search-pagination__button--next, button[aria-label], a[aria-label]")];
    const next = controls.find((e) => /(?:--next|next|следующ|далее|наступ|далі|next page)/i.test(`${e.className || ""} ${e.getAttribute("aria-label") || ""} ${e.innerText || ""}`));
    const nextDisabled = !!next && (next.disabled === true || next.getAttribute("aria-disabled") === "true" || /is-disabled|disabled/.test(`${next.className || ""}`));
    const has_next_page = next ? !nextDisabled : null;
    const more = nextCursor ? null : [...document.querySelectorAll("button, a[role='button']")].find((e) => e.getClientRects().length && /(?:show more results|see more results|показать больше|загрузить ещё|показати більше)/i.test(txt(e)));
    const completeByTotal = Number.isFinite(total) && total >= 0 && loaded >= total;
    const end_of_results = !partial && (noResults || (end_of_page && nextDisabled) || (end_of_page && completeByTotal && has_next_page !== true));
    let continuation = null;
    if (nextCursor) continuation = { type: "cursor", cursor: nextCursor };
    else if (has_next_page === true) continuation = { type: "pagination", ...(next?.href ? { url: next.href } : {}) };
    else if (more) continuation = { type: "load_more" };
    else if (!end_of_page) continuation = { type: "scroll" };
    else if (!end_of_results) continuation = { type: "unknown" };
    const incomplete_reason = [];
    if (partial === "cards_batch_partial") incomplete_reason.push("cards_batch_partial");
    else if (partial) incomplete_reason.push("unrecognised_cards_present");
    if (loaded < 1 && !noResults) incomplete_reason.push("no_results_confirmed");
    if (Number.isFinite(total) && loaded < total) incomplete_reason.push("total_exceeds_loaded_on_page");
    if (has_next_page === true) incomplete_reason.push("next_page_available");
    if (end_of_page === false) incomplete_reason.push("page_not_at_end");
    if (!end_of_results && !Number.isFinite(total) && has_next_page === null) incomplete_reason.push("total_and_pagination_unknown");
    if (!end_of_results && end_of_page && has_next_page === null && !Number.isFinite(total)) incomplete_reason.push("page_end_does_not_prove_end_of_results");
    return { loaded_on_page: loaded, ...(Number.isFinite(total) && total >= 0 ? { total } : {}), end_of_page, end_of_results, has_next_page, continuation, incomplete_reason };
  };
  const postSearch = () => {
    const text = (document.querySelector("main")?.innerText || document.body?.innerText || "").slice(0, 12000);
    const noResults = /no results|no posts found|не найдено публикац|не найдено запис|результатов не найдено|нічого не знайдено/i.test(text);
    const found = text.match(/(?:about\s+|около\s+|приблизно\s+)?(\d[\d,. ]{0,20})\s+(?:results?|результат(?:а|ов)?|результатів)/i);
    const digits = found?.[1]?.replace(/\D/g, "") || "";
    const result_count = noResults ? 0 : digits ? Number(digits) : null;
    const params = new URL(location.href).searchParams, applied_filters = {};
    for (const key of ["keywords", "datePosted", "sortBy", "start", "pageNum"]) if (params.get(key)) applied_filters[key] = params.get(key);
    return { no_results: noResults, result_count, result_count_text: found?.[0]?.slice(0, 80) || "", applied_filters };
  };
  const currentUrl = new URL(location.href);
  if (/^www\.linkedin\.com$/i.test(location.hostname) && /^\/my-items\/saved-jobs\/?$/.test(currentUrl.pathname)
    && currentUrl.searchParams.get("cardType") === "APPLIED") {
    const seenJobs = new Set();
    const appliedStatus = (source) => {
      const lines = `${source || ""}`.replace(/\r/g, "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
      return lines.find((line) => /^(?:applied(?:\s+(?:\d+\s+(?:day|week|month|year)s?\s+ago|on (?:the )?company website|to this job))?|application submitted|you applied(?: to this job)?)(?:\s*[.!•·].*)?$/i.test(line)
        || /^(?:подано(?:\s+.+)?|заявк[ау]\s+подан[ао]?(?:\s+.+)?|заявка отправлена(?:\s+.+)?|відгук надіслано(?:\s+.+)?|заявк[ау]\s+подано(?:\s+.+)?|заявку надіслано(?:\s+.+)?)(?:\s*[.!•·].*)?$/iu.test(line)) || "";
    };
    for (const link of document.querySelectorAll("a[href*='/jobs/view/']")) {
      if (link.closest("nav, header, footer, [role='navigation']")) continue;
      const href = link.href || "", id = (href.match(/\/jobs\/view\/(\d+)/) || [])[1] || "";
      if (!id || seenJobs.has(id)) continue;
      const card = link.closest("li[data-occludable-job-id], li[data-job-id], [data-job-id], li.scaffold-layout__list-item, li, article, .job-card-container") || link.parentElement || link;
      if (!card || card.closest("[hidden], [aria-hidden='true']")) continue;
      seenJobs.add(id);
      const cardText = `${card.innerText || card.textContent || ""}`.trim();
      const time = card.querySelector("time");
      const status = appliedStatus(cardText);
      const dateNode = [...card.querySelectorAll("time, [class*='date'], [class*='applied'], [data-test*='applied']")].find((node) => node.getClientRects().length);
      const date = time?.getAttribute("datetime") || txt(dateNode) || status;
      const titleNode = link.querySelector("strong, h1, h2, h3, [class*='job-title']") || card.querySelector("h1, h2, h3, [class*='job-title']") || link;
      out.push({ id, href, title: txt(titleNode).slice(0, 240), company: txt(card.querySelector(".artdeco-entity-lockup__subtitle, .job-card-container__primary-description, [class*='company']")).slice(0, 200),
        date: date.slice(0, 120), ...(status ? { status, status_text: status } : {}), text: cardText.slice(0, 1200), loaded: !!txt(titleNode) });
    }
    const bodyText = `${document.querySelector("main")?.innerText || document.body?.innerText || ""}`;
    const noResults = /no applied jobs|no applications|you haven.t applied|заявок не найдено|ви ще не подавали заявок|ще не подавали заявок/i.test(bodyText);
    return { kind: "linkedin_applied_jobs", items: out, search: { card_type: "APPLIED", start: currentUrl.searchParams.get("start") || null, no_results: noResults },
      coverage: pageCoverage("linkedin_applied_jobs", out.filter((item) => item.loaded).length, null, noResults) };
  }
  const jobs = document.querySelectorAll("li[data-occludable-job-id], div[data-job-id], li.jobs-search-results__list-item, li.scaffold-layout__list-item");
  if (jobs.length || (/^www\.linkedin\.com$/i.test(location.hostname) && /^\/jobs\/search\/?$/.test(location.pathname))) {
    // a search with nothing found shows «Jobs you may be interested in»: those are recommendations, never matches (AW-26)
    const NONE = /no matching jobs found|не найдено подходящих вакансий|не знайдено відповідних вакансій|nu am găsit/i;
    const RECS = /may be interested|могут вас заинтересовать|можуть вас зацікавити|similar jobs|похожие вакансии|схожі вакансії|top job picks|рекомендованные/i;
    const banner = document.querySelector(".jobs-search-no-results-banner, .jobs-search-no-results, [class*='no-results']");
    const noResults = !!banner || NONE.test((document.querySelector("main")?.innerText || "").slice(0, 4000));
    const subtitle = txt(document.querySelector(".jobs-search-results-list__subtitle, .jobs-search-results-list__text, [class*='results-list__subtitle']"));
    const countText = (subtitle.match(/[\d\s,.]+/) || [""])[0].replace(/\D/g, "");
    const sectionCache = new WeakMap();
    const sectionOf = (li) => {
      if (noResults) return "recommendations";
      const list = li.closest(".jobs-search-results-list, .scaffold-layout__list") || li.parentElement;
      if (list && sectionCache.has(list)) return sectionCache.get(list);
      let section = "matches";
      for (let e = li.parentElement; e && e !== document.body; e = e.parentElement) {
        const head = e.querySelector(":scope > h2, :scope > h3, :scope > header, :scope > div > h2");
        if (head && RECS.test(txt(head))) { section = "recommendations"; break; }
        if (e.matches(".jobs-search-results-list, .scaffold-layout__list")) break;
      }
      if (list) sectionCache.set(list, section);
      return section;
    };
    const offset = pageCursor("linkedin_jobs");
    const seenJobIds = new Set(cursorIsValid("linkedin_jobs") && Array.isArray(cursor.seen)
      ? cursor.seen.filter((id) => /^\d{1,20}$/.test(id)).slice(0, 200) : []);
    let jobOffset = Math.min(offset, jobs.length), budgetExpired = false;
    for (; jobOffset < jobs.length; jobOffset++) {
      if (Date.now() - started >= timeBudget) { budgetExpired = true; break; }
      if (out.length >= batchLimit) break;
      const li = jobs[jobOffset];
      // only a real job id (digits): a block with data-job-id="search" (a promo, «North IT Group · Молдавия», AW-31) is no card
      const id = [li.getAttribute("data-occludable-job-id"), li.getAttribute("data-job-id"), li.querySelector("[data-job-id]")?.getAttribute("data-job-id"),
        (li.querySelector("a[href*='/jobs/view/']")?.href.match(/jobs\/view\/(\d+)/) || [])[1]].find((v) => /^\d+$/.test(`${v || ""}`)) || "";
      if (!id || seenJobIds.has(id)) continue;
      seenJobIds.add(id);
      const a = li.querySelector("a[href*='/jobs/view/']");
      const time = li.querySelector("time");
      out.push({ id, href: a?.href || (id ? `https://www.linkedin.com/jobs/view/${id}/` : ""), title: txt(a?.querySelector("strong") || a), company: txt(li.querySelector(".artdeco-entity-lockup__subtitle, .job-card-container__primary-description")),
        location: txt(li.querySelector(".artdeco-entity-lockup__caption, .job-card-container__metadata-item")), date: time?.getAttribute("datetime") || txt(time), loaded: !!a, section: sectionOf(li) });
    }
    const q = new URL(location.href).searchParams, filters = {};
    for (const k of ["keywords", "location", "geoId", "f_TPR", "f_WT", "f_E", "f_JT", "sortBy", "datePosted", "start"]) if (q.get(k)) filters[k] = q.get(k);
    const resultCount = noResults ? 0 : (countText ? Number(countText) : null), loaded = out.filter((item) => item.section !== "recommendations").length;
    const hasMore = jobOffset < jobs.length, partial = hasMore || budgetExpired;
    const nextCursor = partial ? { page: location.href, kind: "linkedin_jobs", offset: jobOffset, seen: [...seenJobIds].slice(0, 200) } : null;
    return { kind: "linkedin_jobs", items: out, search: { no_results: noResults, result_count: resultCount, result_count_text: subtitle.slice(0, 80), applied_filters: filters },
      ...(partial ? { partial: true, partial_reason: budgetExpired ? "time_budget" : "limit", next_cursor: nextCursor } : {}),
      coverage: pageCoverage("linkedin_jobs", loaded, resultCount, noResults, partial ? "cards_batch_partial" : "", jobs, nextCursor) };
  }
  // LinkedIn posts (search «Posts», feed): one record per activity urn, with its permalink (AW-27)
  const urnOf = (e) => urnInElements([e, ...[...e.querySelectorAll("*")].slice(0, 1000)])
    || (([e, ...e.querySelectorAll("a[href*='/feed/update/']")].map((a) => `${a.href || a.getAttribute("href") || ""}`).map((href) => href.match(URN)?.[0]).find(Boolean)) || "");
  const onLinkedIn = /(^|\.)linkedin\.com$/i.test(location.hostname);
  const postMarkers = "[data-urn*='urn:li:'], [data-id*='urn:li:'], [data-chameleon-result-urn*='urn:li:'], [data-componentkey], [data-component-key], div.feed-shared-update-v2, a[href*='/feed/update/'], a[href*='/posts/']";
  const canonicalPostHref = (card, only = null) => {
    const links = only ? only.filter((x) => x.matches?.("a[href]")) : [...(card.matches?.("a[href]") ? [card] : []), ...card.querySelectorAll("a[href]")];
    for (const link of links) {
      let target;
      try { target = new URL(link.href || link.getAttribute("href"), location.href); } catch { continue; }
      if (!/(^|\.)linkedin\.com$/i.test(target.hostname)) continue;
      let path = target.pathname;
      try { path = decodeURIComponent(path); } catch { }
      if (/^\/feed\/update\/urn:li:(?:activity|ugcPost|share):\d+\/?$/.test(path)) return `https://www.linkedin.com${path.replace(/\/?$/, "/")}`;
      if (/^\/posts\/[A-Za-z0-9_-]+\/?$/.test(path)) return `https://www.linkedin.com${path.replace(/\/?$/, "/")}`;
    }
    return "";
  };
  const candidates = onLinkedIn ? [...document.querySelectorAll(postMarkers)] : [];
  // a bare post link counts only through its own card: a nested repost's «view» link is never a post of its own (AW-30)
  const posts = candidates.map((e) => e.matches("a[href*='/feed/update/'], a[href*='/posts/']")
    ? e.closest("[role='article'], article, div.feed-shared-update-v2") : e)
    .filter((e, i, all) => e && all.indexOf(e) === i && !e.parentElement?.closest(postMarkers)
      && (e.matches("div.feed-shared-update-v2, article, [role='article']") || !!urnOf(e) || !!canonicalPostHref(e)));
  const hashedPostMarkup = posts.some((e) => e.matches("[data-testid='expandable-text-box']") || e.querySelector("[data-testid='expandable-text-box']"));
  if (onLinkedIn && posts.length && !hashedPostMarkup) {
    for (const el of posts) {
      const urn = urnOf(el), permalink = canonicalPostHref(el);
      const author = el.querySelector(".update-components-actor__title, .update-components-actor__name, .entity-result__title-text, .feed-shared-actor__name");
      const body = el.querySelector(".update-components-text, .feed-shared-update-v2__description, .feed-shared-inline-show-more-text, .entity-result__content-summary");
      const more = !!el.querySelector("button.feed-shared-inline-show-more-text__see-more-less-toggle, button[aria-label*='see more' i], button[aria-label*='ещё' i]");
      const commentsText = [...el.querySelectorAll("li.comments-comment-item, .comments-comment-item, [data-testid='comment']")].map(txt).filter(Boolean).slice(0, 30);
      out.push({ id: urn || permalink, ...(urn ? { post_id: urn } : {}), href: urn ? `https://www.linkedin.com/feed/update/${urn}/` : permalink, ...(!urn && !permalink ? { element_index: indexOfNode(el) } : {}), title: txt(author).slice(0, 200),
        author_url: (el.querySelector(".update-components-actor__meta-link, a.app-aware-link[href*='/in/'], a[href*='/company/']")?.href || "").split("?")[0],
        text: txt(body).slice(0, 4000), text_truncated: more, date: txt(el.querySelector(".update-components-actor__sub-description, .feed-shared-actor__sub-description, time")).slice(0, 80),
        comments: txt(el.querySelector(".social-details-social-counts__comments, button[aria-label*='comment' i] span")).slice(0, 40), comments_text: commentsText, loaded: !!body,
        ...(!urn && !permalink ? { permalink: "LinkedIn did not expose a permalink in this post card." } : {}) });
    }
    const search = postSearch();
    return { kind: "linkedin_posts", items: out, search, coverage: pageCoverage("linkedin_posts", out.length, search.result_count, search.no_results, "", posts) };
  }
  const DATE = /^(\d{1,2}\s?(с|сек|мин|ч|д|дн|нед|мес|г|s|m|h|d|w|mo|yr)\.?|вчера|сегодня|только что|щойно|yesterday|today|just now|\d{1,2}\s[а-яa-z]{3,5}\.?(\s\d{4})?)(\s?•.*)?$/i;
  // the 2026 markup (hashed classes, no data-urn): every post has its own text box (data-testid="expandable-text-box"), and
  // a repost nested in a post never lends it its text, author, date or link (AW-30: Ananta's text came with Toptal's link)
  const boxes = onLinkedIn ? [...document.querySelectorAll("[data-testid='expandable-text-box']")] : [];
  if (boxes.length) {
    // each top-level post starts with a hidden heading «Публикация в ленте» / «Feed post»: the post is the largest block around
    // it that holds no other such heading (a nested repost has none); without the headings, the element with the most children
    // holding a text box is the list
    const HEAD = /^(публикация в ленте|feed post|публікація в стрічці|допис у стрічці)$/i;
    const heads = [...document.querySelectorAll("h1, h2, h3, h4, span, div")].filter((e) => !e.children.length && HEAD.test(txt(e)));
    let posts = [];
    if (heads.length) {
      for (const h of heads) {
        let c = h; while (c.parentElement && c.parentElement !== document.body && heads.filter((x) => c.parentElement.contains(x)).length === 1) c = c.parentElement;
        if (!posts.includes(c) && c.querySelector("[data-testid='expandable-text-box']")) posts.push(c);
      }
    } else {
      const holders = new Map();
      for (const box of boxes) for (let e = box.parentElement, child = box; e && e !== document.body; child = e, e = e.parentElement) {
        if (!holders.has(e)) holders.set(e, new Set()); holders.get(e).add(child);
      }
      let list = null, most = 0;
      for (const [e, kids] of holders) if (kids.size > most) { most = kids.size; list = e; }
      posts = most >= 2 ? [...list.children].filter((c) => c.querySelector("[data-testid='expandable-text-box']")) : [];
    }
    for (const el of posts) {
      const head = heads.find((h) => el.contains(h));
      const after = (x) => !head || !!(head.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING);
      const own = [...el.querySelectorAll("[data-testid='expandable-text-box']")].find(after);
      // a nested repost: the subtree around any other text box that does not hold the post's own one
      const nested = [...el.querySelectorAll("[data-testid='expandable-text-box']")].filter((b) => b !== own).map((b) => { let e = b; while (e.parentElement && e.parentElement !== el && !e.parentElement.contains(own)) e = e.parentElement; return e; });
      const mine = (x) => !nested.some((n) => n.contains(x));
      const all = [el, ...[...el.querySelectorAll("*")].slice(0, 2000)].filter((x) => mine(x) && (x === el || after(x) || x.contains(head) || x.contains(own)));
      const urn = urnInElements(all), permalink = canonicalPostHref(el, all);   // the nested repost's links stay out (AW-30)
      // a group post shows the group first, then the person: both are kept
      const author = all.find((x) => x.matches("a[href*='/in/'], a[href*='/company/']") && txt(x)) || all.find((x) => x.matches("a[href*='/in/'], a[href*='/company/']"));
      // a group post may name the person without a profile link: «Sravani Vemula • 3-й+» (AW-31) — the name alone, no URL made up
      const byline = all.filter((x) => !x.children.length).map((x) => txt(x)).find((t) => t.length < 90 && /\s•\s*(\d+-?[йе]?\+?|1st|2nd|3rd|\d+th)\b/i.test(t));
      const shownName = byline ? byline.split("•")[0].trim() : "";
      const group = all.find((x) => x.matches("a[href*='/groups/']") && txt(x));
      const date = all.filter((x) => x.matches("span, p, div, time")).map((x) => txt(x)).find((t) => t.length <= 30 && DATE.test(t)) || "";
      const job = all.find((x) => x.matches("a[href*='/jobs/view/']"));
      const text = txt(own);
      out.push({ id: urn || permalink, ...(urn ? { post_id: urn } : {}), href: urn ? `https://www.linkedin.com/feed/update/${urn}/` : permalink, ...(!urn && !permalink ? { element_index: indexOfNode(el) } : {}), title: (txt(author) || shownName).slice(0, 200), author_url: (author ? author.href : "").split("?")[0],
        ...(!txt(author) && shownName ? { author_name_only: true } : {}),
        ...(group ? { group: txt(group).slice(0, 200), group_url: (group.href || "").split("?")[0] } : {}),
        text: text.slice(0, 4000), date: date.replace(/\s?•.*$/, ""), job_url: ((job?.href || "").match(/^https:\/\/www\.linkedin\.com\/jobs\/view\/\d+\//) || [""])[0] || undefined,
        ...(nested.length ? { has_repost: true } : {}), loaded: !!text,
        ...(!urn && !permalink ? { permalink: "LinkedIn did not expose a permalink in this post card." } : {}) });
    }
    // a text box outside every recognised post: something was missed — say so instead of «complete»
    const outside = boxes.filter((b) => !posts.some((p) => p.contains(b))).length;
    if (out.length) {
      const search = postSearch(), partial = outside ? `${outside} text block(s) outside the recognised posts` : "";
      return { kind: "linkedin_posts", items: out, search, ...(partial ? { partial } : {}), coverage: pageCoverage("linkedin_posts", out.length, search.result_count, search.no_results, partial, posts) };
    }
  }
  // older markup without text boxes: one container per post permalink (/feed/update/urn:li:…)
  const links = onLinkedIn ? [...document.querySelectorAll("main a[href*='/feed/update/urn:li:'], main a[href*='/posts/']")] : [];
  if (links.length) {
    const seenUrn = new Set();
    for (const a of links) {
      const urn = canonicalPostId((a.href.match(URN) || [""])[0]) || a.href.split("?")[0];
      if (seenUrn.has(urn)) continue; seenUrn.add(urn);
      let c = a; while (c.parentElement && c.parentElement.tagName !== "MAIN" && [...c.parentElement.querySelectorAll("a[href*='/feed/update/urn:li:'], a[href*='/posts/']")].every((x) => (canonicalPostId((x.href.match(URN) || [""])[0]) || x.href.split("?")[0]) === urn)) c = c.parentElement;
      const blocks = [...c.querySelectorAll("span[dir='ltr'], div[dir='ltr'], p")].map((e) => txt(e)).sort((x, y) => y.length - x.length);
      out.push({ id: urn, ...(urn.startsWith("urn:li:") ? { post_id: urn } : {}), href: urn.startsWith("urn:li:") ? `https://www.linkedin.com/feed/update/${urn}/` : a.href.split("?")[0], title: txt(c.querySelector("a[href*='/in/'], a[href*='/company/']")).slice(0, 200), text: (blocks[0] || "").slice(0, 4000),
        date: txt(c.querySelector("time")).slice(0, 80), loaded: !!blocks[0] });
    }
    const search = postSearch();
    return { kind: "linkedin_posts", items: out, search, coverage: pageCoverage("linkedin_posts", out.length, search.result_count, search.no_results, "", links) };
  }
  if (/^www\.linkedin\.com$/i.test(location.hostname) && /^\/search\/results\/content\/?$/.test(location.pathname)) {   /* inline: a page function carries no outer helpers */
    const search = postSearch();
    return { kind: "linkedin_posts", items: out, search, coverage: pageCoverage("linkedin_posts", 0, search.result_count, search.no_results) };
  }
  if (/(^|\.)linkedin\.com$/.test(location.hostname)) return { kind: "unsupported_layout", items: [] };
  // a listing built of plain blocks (Facebook search: seven div cards, no li or article, #1441): siblings of one kind, each with a link
  // of its own and some text; filters, menus and one card split into parts do not pass
  const repeatedCards = () => {
    const menu = "nav, header, footer, aside, form, [role='navigation'], [role='menubar'], [role='menu'], [role='tablist'], [role='banner'], [role='complementary'], [aria-hidden='true']";
    const scopeRoot = document.querySelector("main, [role='main']") || document.body;
    let best = [], bestScore = 0;
    for (const parent of [scopeRoot, ...scopeRoot.querySelectorAll("*")]) {
      if (Date.now() - started > timeBudget) break;
      if (parent.children.length < 3 || parent.closest(menu)) continue;
      const kinds = new Map();
      for (const kid of parent.children) { const kind = `${kid.tagName}|${kid.getAttribute("role") || ""}`; if (!kinds.has(kind)) kinds.set(kind, []); kinds.get(kind).push(kid); }
      for (const kids of kinds.values()) {
        const addresses = new Set();
        const cards = kids.filter((kid) => {
          const link = [...kid.querySelectorAll("a[href]")].find((node) => /^https?:/.test(node.href) && txt(node)); if (!link) return false;
          const address = link.href.split(/[?#]/)[0] === location.href.split(/[?#]/)[0] ? link.href : link.href.split("#")[0];
          if (addresses.has(address) || txt(kid).length < 20 || txt(kid).length <= txt(link).length) return false;
          addresses.add(address); return true;
        });
        const score = cards.length < 3 ? 0 : cards.length * Math.min(300, cards.reduce((sum, kid) => sum + txt(kid).length, 0) / cards.length);
        if (score > bestScore) { best = cards; bestScore = score; }
      }
    }
    return best;
  };
  const groups = new Map();
  for (const li of document.querySelectorAll("li, article, [role='article']")) {
    // a site's menu is never a list of results (AW-29: «Сеть / Вакансии / Сообщения» came back as cards)
    if (li.closest("nav, header, footer, [role='navigation'], [role='menubar'], [role='menu']")) continue;
    const a = li.querySelector("a[href]"); if (!a || !li.parentElement) continue;
    const key = li.parentElement; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(li);
  }
  let list = [...groups.values()].filter((g) => g.length >= 3).sort((a, b) => b.length - a.length)[0] || [];
  if (!list.length) list = repeatedCards();
  for (const li of list) { const links = [...li.querySelectorAll("a[href]")]; const a = links.find((link) => txt(link)) || links[0]; const time = li.querySelector("time");
    out.push({ id: "", href: a.href, title: txt(a).slice(0, 200), text: txt(li).slice(0, 400), date: time?.getAttribute("datetime") || txt(time), loaded: !!txt(li) }); }
  const facebookGroup = /(^|\.)facebook\.com$/i.test(location.hostname) && /^\/groups\/[^/]+(?:\/(?:search|user\/[^/]+))?\/?$/i.test(location.pathname);
  if (!facebookGroup) return { kind: "list", items: out };
  const noResults = /no results|no posts found|поиск в этой группе не дал результатов|не найдено публикац|результатов не найдено|ничего не найдено/i.test(document.body?.innerText || "");
  const coverage = pageCoverage("facebook_group_posts", out.length, null, noResults, "", list);
  if (!noResults) {
    coverage.end_of_results = false;
    if (!coverage.incomplete_reason.includes("feed_end_not_proven")) coverage.incomplete_reason.push("feed_end_not_proven");
    if (!coverage.continuation) coverage.continuation = { type: "unknown" };
  }
  return { kind: "list", items: out, coverage };
};
/** «See more» of post texts (LinkedIn post text): only the expanders of the text, never a reaction, comment or follow button. */
export const EXPAND = ({ target = "posts" } = {}) => {
  if (target === "job") {
    const selectors = [".jobs-description__content", ".jobs-box__html-content", ".show-more-less-html__markup", "#job-details", "article.jobs-description",
      ".jobs-description", ".top-card-layout__description", ".top-card__description", ".description__text", "[class*='description__text']",
      ...(/\/jobs\/view\/\d+\/?$/.test(location.pathname) ? ["article"] : [])];
    const expandable = /^(?:(?:…|\.\.\.)\s*)?(?:show more|see more|more|развернуть|розгорнути|показать больше|показать ещё|показать еще|показати більше|показати ще|ще|більше)(?:\s*…)?$/i;
    let count = 0;
    // Re-query after each click: LinkedIn replaces the description subtree when it expands.
    for (let click = 0; click < 3; click++) {
      let button = null;
      for (const selector of selectors) {
        const node = [...document.querySelectorAll(selector)].find((candidate) => candidate.isConnected && !candidate.closest("[hidden], [aria-hidden='true']"));
        if (!node) continue;
        const scope = node.closest("#job-details, article, .jobs-description, .jobs-box__html-content, .top-card-layout__description, .top-card__description") || node.parentElement || node;
        button = [...scope.querySelectorAll("button, [role='button']")].find((candidate) => candidate.isConnected && candidate.getClientRects().length
          && [candidate.getAttribute("aria-label"), candidate.getAttribute("title"), candidate.innerText || candidate.textContent]
            .some((label) => expandable.test(`${label || ""}`.replace(/\s+/g, " ").trim().toLowerCase())));
        if (button) break;
      }
      if (!button) {
        // #AW-166: hashed classes — the section under «About the job / Об этой вакансии» holds the «… развернуть» control
        const heading = /^(?:about the job|about this job|job description|об этой вакансии|о вакансии|описание вакансии|про вакансію|опис вакансії)$/i;
        const head = [...document.querySelectorAll("h1, h2, h3, h4, strong, span, div")].find((node) => node.isConnected && node.childElementCount <= 1
          && heading.test(`${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim()) && !node.closest("[hidden], [aria-hidden='true']"));
        let section = head?.parentElement || null;
        while (section && section !== document.body && !section.querySelector("button, [role='button']")) section = section.parentElement;
        if (section && section !== document.body && section.tagName !== "MAIN") button = [...section.querySelectorAll("button, [role='button']")].find((candidate) => candidate.isConnected
          && candidate.getClientRects().length && [candidate.getAttribute("aria-label"), candidate.getAttribute("title"), candidate.innerText || candidate.textContent]
            .some((label) => expandable.test(`${label || ""}`.replace(/\s+/g, " ").trim().toLowerCase())));
      }
      if (!button) break;
      button.click(); count++;
    }
    return count;
  }
  let n = 0;
  for (const b of document.querySelectorAll("button.feed-shared-inline-show-more-text__see-more-less-toggle, button.see-more, button[aria-label*='see more' i], button[aria-label*='ещё' i], [data-testid='expandable-text-button']")) {
    if (b.getAttribute("data-testid") === "expandable-text-button") { if (b.offsetParent) { b.click(); n++; } continue; }
    const label = `${b.getAttribute("aria-label") || ""} ${b.innerText || ""}`.toLowerCase();
    if (/like|react|comment|repost|share|follow|connect|send|message|нрав|коммент|подпис|отправ|сообщ|поделит/.test(label)) continue;
    if (/see more|…more|ещё|еще|більше|more$/.test(label.trim()) && b.offsetParent) { b.click(); n++; }
  }
  return n;
};
/** hash: (text) → a short hex id (the server passes sha256; the default is a dependency-free FNV-1a, for the extension); scope: the session's URL check. */
export function cardsOf(raw, s, hash = shortHash, scope = (url) => scopedUrl(url, s.policy, s.hosts), requestedFilters = null) {
  const seen = new Set(), items = [];
  for (const c of raw.items || []) {
    const match = `${c.post_id || c.id || ""}`.match(/urn:li:(activity|share|ugcPost):(\d+)/i);
    const post_id = match ? `urn:li:${({ activity: "activity", share: "share", ugcpost: "ugcPost" })[match[1].toLowerCase()]}:${match[2]}` : "";
    const href = post_id ? `https://www.linkedin.com/feed/update/${post_id}/` : c.href;
    const url = href ? scope(href) : null;
    // a post without a link in the page is told apart by its author and text
    const key = post_id || c.id || url || (c.title || c.text ? `${c.title}|${(c.text || "").slice(0, 200)}` : Number.isInteger(c.element_index) ? `post-element:${c.element_index}` : ""); if (!key || seen.has(key)) continue; seen.add(key);
    const incomplete = Array.isArray(c.incomplete) ? [...c.incomplete] : [];
    const itemReasons = { ...(c.incomplete_reason && typeof c.incomplete_reason === "object" ? c.incomplete_reason : {}) };
    if (raw.kind === "linkedin_posts" && !url && !incomplete.includes("permalink")) {
      incomplete.push("permalink");
      itemReasons.permalink = "permalink_not_found_in_post_attributes_or_links";
    }
    items.push({ ...c, ...(post_id ? { post_id } : {}), href: undefined, element_index: undefined, url, id: post_id || c.id || hash(url || key), incomplete, incomplete_reason: itemReasons });
    if (items.length >= 200) break;
  }
  if (raw.kind === "unsupported_layout") return { kind: raw.kind, count: 0, items: [], incomplete: true,
    ...(requestedFilters ? { ...requestedFilters } : {}), hint: "this LinkedIn page's layout is not recognised: use read, and send the developers the structure action's output" };
  const notLoaded = items.filter((c) => !c.loaded).length;
  const sections = raw.kind === "linkedin_jobs" ? { matches: items.filter((c) => c.section !== "recommendations").length, recommendations: items.filter((c) => c.section === "recommendations").length } : {};
  const linkedin = raw.kind === "linkedin_jobs" || raw.kind === "linkedin_posts" || raw.kind === "linkedin_applied_jobs";
  const coverage = raw.coverage ? { ...raw.coverage, loaded_on_page: raw.kind === "linkedin_jobs" ? sections.matches : items.length,
    continuation: raw.coverage.continuation?.url ? { ...raw.coverage.continuation, url: scope(raw.coverage.continuation.url) || undefined } : raw.coverage.continuation,
    incomplete_reason: [...(raw.coverage.incomplete_reason || [])] } : null;
  const incomplete_reason = [...(coverage?.incomplete_reason || [])];
  const partial = !!raw.partial || !!raw.next_cursor;
  if (raw.partial && raw.partial !== true && !incomplete_reason.includes("unrecognised_cards_present")) incomplete_reason.push("unrecognised_cards_present");
  if (partial && raw.partial === true && !incomplete_reason.includes("cards_batch_partial")) incomplete_reason.push("cards_batch_partial");
  if (notLoaded && !incomplete_reason.includes("cards_not_loaded")) incomplete_reason.push("cards_not_loaded");
  if (items.some((item) => item.incomplete.includes("permalink")) && !incomplete_reason.includes("post_permalink_missing")) incomplete_reason.push("post_permalink_missing");
  const actualFilters = {};
  const actualFilterKeys = raw.kind === "linkedin_jobs" ? ["location", "geoId", "f_TPR", "f_WT", "sortBy", "datePosted", "f_E", "f_JT"]
    : raw.kind === "linkedin_posts" ? ["datePosted", "sortBy"] : [];
  for (const key of actualFilterKeys) if (raw.search?.applied_filters?.[key]) actualFilters[key] = filterValue(raw.search.applied_filters[key]);
  const filterReport = linkedin ? (requestedFilters || { requested_filters: actualFilters, applied_filters: actualFilters, rejected_filters: [] }) : null;
  return { kind: raw.kind, count: items.length, ...sections, ...(raw.search ? { search: raw.search } : {}), ...(coverage ? { coverage } : {}), ...(filterReport ? filterReport : {}), not_loaded: notLoaded,
    incomplete: notLoaded > 0 || partial || !!incomplete_reason.length, ...(partial ? { partial: true } : {}), ...(raw.partial_reason ? { partial_reason: raw.partial_reason } : {}),
    ...(raw.next_cursor ? { next_cursor: raw.next_cursor } : {}), ...(incomplete_reason.length ? { incomplete_reason } : {}), ...(typeof raw.partial === "string" ? { reason: raw.partial } : {}), items,
    hint: raw.search?.no_results ? "nothing matched the search: every card here is LinkedIn's recommendation, not a result"
      : raw.next_cursor ? "these cards are partial; call cards again with this next_cursor as cursor"
        : notLoaded ? "scroll the list (scroll to:end) and call cards again"
          : items.some((item) => item.incomplete.includes("permalink")) ? "some LinkedIn posts have no permalink in the current DOM; call post_link for a specific card to use its exact Copy link to post menu" : undefined };
}

/** Read-only page script runner: bounded retries let a sleeping browser tab wake without changing owner tab/window focus. */
export async function readPageWithSafeRetry(read, { attempts = 3, delayMs = 1000, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const limit = Math.max(1, Math.min(4, Math.floor(Number(attempts) || 3)));
  let lastError;
  for (let attempt = 1; attempt <= limit; attempt++) {
    try { return await read(); }
    catch (cause) {
      if (cause?.code !== "page_unresponsive") throw cause;
      lastError = cause;
      if (attempt < limit) { await wait(delayMs); continue; }
    }
  }
  const hint = "Retry the detail read later. If the same tab remains suspended, the owner can bring that window forward; this read did not change tab or window focus.";
  const failure = new Error(`LinkedIn detail text could not be read after ${limit} bounded attempts; the browser may be suspending or throttling the tab. ${hint}`);
  failure.code = "page_unresponsive"; failure.layer = lastError?.layer || "page"; failure.tab = lastError?.tab || null; failure.hint = hint; failure.attempts = limit; failure.cause = lastError;
  throw failure;
}

/** A missing or partial description is an explicit field-level incompleteness, never evidence that a job is closed. */
export function detailCompleteness(descriptionStatus, textLength = 0, returnedLength = textLength) {
  if (descriptionStatus === "full") return { incomplete: [], incomplete_reason: {} };
  const reason = descriptionStatus === "truncated" ? (textLength > returnedLength ? "description_response_limit" : "description_still_collapsed")
    : descriptionStatus === "not_loaded" ? "description_not_loaded"
      : descriptionStatus === "not_present" ? "description_block_not_found"
        : descriptionStatus === "login_wall" ? "sign_in_required" : "linkedin_challenge";
  return { incomplete: ["description"], incomplete_reason: { description: reason } };
}
/** Resolve a public card id back to the current raw LinkedIn post record. */
export function rawCardForId(raw, id, s, hash = shortHash, scope = (url) => scopedUrl(url, s.policy, s.hosts)) {
  if (raw?.kind !== "linkedin_posts" || typeof id !== "string" || !id) return null;
  for (const card of raw.items || []) {
    const url = card.href ? scope(card.href) : null;
    const key = card.id || url || (card.title || card.text ? String(card.title || "") + "|" + String(card.text || "").slice(0, 200) : Number.isInteger(card.element_index) ? `post-element:${card.element_index}` : "");
    if (key && (card.id || hash(url || key)) === id) return card;
  }
  return null;
}

/** LinkedIn's bounded permalink recovery flow: the post's own menu, one exact item, clipboard read, Escape. */
export const POST_LINK = async ({ element_index, expected_text = "" }) => {
  const visible = (e) => !!e && e.isConnected && e.getClientRects().length > 0;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  const post = document.querySelectorAll("*")[Number(element_index)];
  const bodySelector = "[data-testid='expandable-text-box'], .update-components-text, .feed-shared-update-v2__description, .feed-shared-inline-show-more-text, .entity-result__content-summary, span[dir='ltr'], div[dir='ltr'], p";
  const expected = clean(expected_text).slice(0, 200);
  const bodies = post ? (post.matches(bodySelector) ? [post] : [...post.querySelectorAll(bodySelector)]) : [];
  const snippets = bodies.map((body) => clean(body?.innerText || body?.textContent).slice(0, 200));
  const cardSelector = "[data-testid='expandable-text-box'], .feed-shared-update-v2, [data-urn], [data-id], [data-chameleon-result-urn]";
  const hasPostLink = !!(post?.matches("a[href*='/feed/update/urn:li:'], a[href*='/posts/']") || post?.querySelector("a[href*='/feed/update/urn:li:'], a[href*='/posts/']"));
  if (!post || !post.isConnected || !(post.matches(cardSelector) || post.querySelector(cardSelector) || hasPostLink)
    || (expected && !snippets.some((snippet) => snippet.includes(expected)))) return { error: "stale post ref; take a fresh snapshot or cards result", code: "stale_ref" };
  const labels = new Set([
    "more", "more actions", "more options", "open control menu", "open more actions", "show more options", "options",
    "ещё", "еще", "ещё действия", "еще действия", "дополнительные действия", "показать дополнительные действия", "дополнительные параметры",
    "більше", "більше дій", "додаткові дії", "показати додаткові дії", "додаткові параметри", "…", "⋯", "...",
  ]);
  const menuName = (name) => labels.has(name)
    || /^open\s+(?:the\s+)?(?:control\s+)?menu\b.*$/i.test(name)
    || /^open\s+more\s+actions\b.*$/i.test(name)
    || /^show\s+more\s+options\b.*$/i.test(name)
    || /^(?:открыть|показать)\s+(?:контекстное\s+)?меню(?:\s|$).*$/iu.test(name)
    || /^(?:відкрити|показати)\s+(?:контекстне\s+)?меню(?:\s|$).*$/iu.test(name)
    || /^(?:показать|відкрити)\s+(?:дополнительные действия|додаткові дії|дополнительные параметры|додаткові параметри)(?:\s|$).*$/iu.test(name);
  const menuButton = [...post.querySelectorAll("button,[role='button']")].find((e) => {
    if (!visible(e)) return false;
    const name = clean(e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("data-tooltip") || e.innerText || e.textContent);
    return menuName(name);
  });
  if (!menuButton) return { error: "the post's own actions menu was not found", code: "post_menu_not_found" };
  const before = new Set([...document.querySelectorAll("[role='menuitem']")].filter(visible));
  let result;
  try {
    menuButton.click();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const copyLabels = new Set(["copy link to post", "copy post link", "копировать ссылку на публикацию", "скопировать ссылку на публикацию",
      "копіювати посилання на допис", "копіювати посилання на публікацію", "скопіювати посилання на допис", "скопіювати посилання на публікацію"]);
    const item = [...document.querySelectorAll("[role='menuitem']")].find((e) => visible(e) && !before.has(e)
      && copyLabels.has(clean(e.innerText || e.textContent || e.getAttribute("aria-label"))));
    if (!item) result = { error: "the exact Copy link to post menu item was not found", code: "post_link_item_not_found" };
    else {
      const directLink = (item.matches("a[href*='/feed/update/'], a[href*='/posts/']") ? item : item.querySelector("a[href*='/feed/update/'], a[href*='/posts/']"))?.href;
      if (directLink) result = { clipboard: directLink };
      else {
        item.click();
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (typeof navigator === "undefined" || typeof navigator.clipboard?.readText !== "function")
          result = { error: "clipboard read is unavailable in this browser", code: "clipboard_read_unsupported" };
        else {
          try { result = { clipboard: await navigator.clipboard.readText() }; }
          catch { result = { error: "clipboard read is unavailable in this browser", code: "clipboard_read_unsupported" }; }
        }
      }
    }
  } finally {
    const target = document.activeElement || document;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true, cancelable: true }));
  }
  return result;
};
// The employee's messengers live in this same browser profile: a session must never open them — a second WhatsApp Web tab
// takes the channel over or shows every chat, and a typed message would skip the dialog engine. kra.name stays reserved for
// ordinary/server scopes; only the client extension may opt into it with an explicit owner-action gate (ADR 749).
// my.telegram.org is the API-app setup page; t.me and messenger hosts remain reserved.
export const MESSENGER_HOST = /(?:^|\.)(?:whatsapp\.(?:com|net)|t\.me|(?<!my\.)telegram\.org|max\.ru|oneme\.ru|imo\.im|viber\.com|kra\.name)$/;
const LINKEDIN_POST_WINDOWS = { "past-24h": "past-24h", "past-week": "past-week", "past-month": "past-month" };
const LINKEDIN_JOB_WINDOWS = { "past-24h": "r86400", "past-week": "r604800", "past-month": "r2592000" };
const LINKEDIN_JOB_TPR = new Set(Object.values(LINKEDIN_JOB_WINDOWS));
const linkedinPostsPath = (pathname) => /^\/search\/results\/content\/?$/.test(pathname);
const linkedinActivityPath = (pathname) => /^\/in\/[A-Za-z0-9_-]+\/recent-activity\/(?:all|shares|posts)\/?$/.test(pathname);
const linkedinPostPath = (pathname) => /^\/feed\/update\/urn:li:(?:activity|share|ugcPost):\d+\/?$/.test(pathname);
const linkedinJobsSearchPath = (pathname) => /^\/jobs\/search\/?$/.test(pathname);
const filterValue = (value) => `${value ?? ""}`.replace(/^"(.*)"$/, "$1");
const locationValue = (value) => `${value || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
function rejectedFilter(name, value, reason) { return { name, value: `${value ?? ""}`.slice(0, 200), reason }; }
function jobSortValue(value) { return ({ date_posted: "DD", newest: "DD", latest: "DD", DD: "DD", relevance: "R", R: "R" })[`${value ?? ""}`] || null; }
function jobTprValue(value) { return LINKEDIN_JOB_WINDOWS[`${value ?? ""}`] || (LINKEDIN_JOB_TPR.has(`${value ?? ""}`) ? `${value}` : null); }
function remoteValue(value) { return value === true || ["true", "remote", "2"].includes(`${value ?? ""}`.toLowerCase()) ? "2" : null; }
function expectedFilter(name, value, kind) {
  if (kind === "jobs") {
    if (name === "datePosted" || name === "f_TPR") return ["f_TPR", jobTprValue(value)];
    if (name === "sortBy") return ["sortBy", jobSortValue(value)];
    if (name === "remote") return ["f_WT", remoteValue(value)];
    if (name === "f_WT") return ["f_WT", ["1", "2", "3"].includes(`${value}`) ? `${value}` : null];
    if (name === "geoId") return ["geoId", /^\d{1,12}$/.test(`${value}`) ? `${value}` : null];
    if (name === "location") return ["location", `${value || ""}`.trim() || null];
    return null;
  }
  if (kind === "posts") {
    if (name === "datePosted") return ["datePosted", LINKEDIN_POST_WINDOWS[`${value ?? ""}`] || null];
    if (name === "sortBy") return ["sortBy", ["date_posted", "relevance"].includes(`${value}`) ? `${value}` : null];
  }
  return null;
}
function filterPillMatches(name, value, expected, pill) {
  const text = `${pill || ""}`.replace(/\s+/g, " ").trim().toLowerCase();
  if (!text) return false;
  if (name === "remote" || name === "f_WT") return expected?.[1] === "2" && /\bremote\b|віддален|удален/i.test(text);
  if (name === "location") { const needle = locationValue(value); return needle.length >= 3 && locationValue(text).includes(needle); }
  if (name === "datePosted" || name === "f_TPR") {
    if (expected?.[1] === "r86400") return /past 24 hours|past day|last 24 hours|за последние 24 часа|останні 24 години/i.test(text);
    if (expected?.[1] === "r604800") return /past week|last week|past 7 days|за последнюю неделю|за минулий тиждень/i.test(text);
    if (expected?.[1] === "r2592000") return /past month|last month|past 30 days|за последний месяц|за минулий місяць/i.test(text);
  }
  if (name === "sortBy") return expected?.[1] === "DD" && /newest|most recent|date posted|latest|по дате|за датою/i.test(text);
  return false;
}
export function safeLinkedInUrlReport(raw) {
  let u; try { u = new URL(raw); } catch { return null; }
  const isLinkedInHost = u.hostname === "www.linkedin.com" || /^[a-z]{2}\.linkedin\.com$/i.test(u.hostname);
  if (u.protocol !== "https:" || !isLinkedInHost || u.username || u.password || u.port) return null;
  if (/^\/my-items\//.test(u.pathname)) {
    if (!/^\/my-items\/saved-jobs\/?$/.test(u.pathname)) return null;
    const cardTypes = u.searchParams.getAll("cardType"), starts = u.searchParams.getAll("start");
    const extraParams = [...u.searchParams.keys()].some((key) => !["cardType", "start"].includes(key));
    if (cardTypes.length !== 1 || cardTypes[0] !== "APPLIED" || starts.length > 1 || extraParams
      || (starts.length === 1 && (!/^\d{1,10}$/.test(starts[0]) || !Number.isSafeInteger(Number(starts[0]))))) return null;
    u.pathname = "/my-items/saved-jobs/";
    u.search = "";
    u.searchParams.set("cardType", "APPLIED");
    if (starts.length) u.searchParams.set("start", `${Number(starts[0])}`);
    u.hash = "";
    return { url: u.href, search_kind: "applied_jobs", requested_filters: {}, applied_filters: {}, rejected_filters: [], filter_status: {}, filter_evidence: {} };
  }
  if (!(/^\/jobs(?:\/(?:search|search-results)\/?|\/view\/\d+\/?|\/?)$/.test(u.pathname) || linkedinPostsPath(u.pathname) || linkedinActivityPath(u.pathname)
    || /^\/posts\/[A-Za-z0-9_-]+\/?$/.test(u.pathname) || linkedinPostPath(u.pathname)
    // groups: the group search and a group's own page / «about» — read-only like the rest (owner, 31.10.2026)
    || /^\/search\/results\/groups\/?$/.test(u.pathname) || /^\/groups\/\d{1,20}(?:\/about)?\/?$/.test(u.pathname))) return null;
  const kind = /^\/jobs\/(?:search|search-results)\/?$/.test(u.pathname) ? "jobs" : linkedinPostsPath(u.pathname) ? "posts" : null;
  const requested_filters = {}, applied_filters = {}, rejected_filters = [], filter_status = {}, filter_evidence = {};
  const names = kind === "jobs" ? ["datePosted", "f_TPR", "sortBy", "f_WT"] : kind === "posts" ? ["datePosted", "sortBy"] : ["datePosted", "f_TPR", "sortBy", "f_WT"];
  for (const key of names) {
    const values = u.searchParams.getAll(key);
    if (!values.length) continue;
    const normalized = values.map(filterValue);
    requested_filters[key] = normalized.length === 1 ? normalized[0] : normalized;
    if (values.length !== 1) {
      u.searchParams.delete(key); filter_status[key] = "unsupported";
      for (const value of normalized) rejected_filters.push(rejectedFilter(key, value, "duplicate_values"));
      continue;
    }
    const value = normalized[0], expected = expectedFilter(key, value, kind);
    if (!expected || !expected[1]) {
      u.searchParams.delete(key); filter_status[key] = "unsupported";
      rejected_filters.push(rejectedFilter(key, value, kind ? "unsupported_value" : "unsupported_page")); continue;
    }
    const [canonical, normalizedValue] = expected;
    if (key === "datePosted" && kind === "jobs") { u.searchParams.delete(key); u.searchParams.set(canonical, normalizedValue); }
    else if (key === "sortBy" && kind === "jobs") u.searchParams.set(key, normalizedValue);
    else if (kind === "posts") u.searchParams.set(key, `"${normalizedValue}"`);
    else u.searchParams.set(key, normalizedValue);
    applied_filters[canonical] = normalizedValue; filter_status[key] = "applied"; filter_evidence[key] = ["url"];
  }
  if (kind === "jobs") for (const key of ["location", "geoId"]) {
    const values = u.searchParams.getAll(key);
    if (!values.length) continue;
    const value = values.at(-1); requested_filters[key] = value;
    const valid = key === "location" ? !!value.trim() && value.length <= 120 : /^\d{1,12}$/.test(value);
    if (values.length !== 1 || !valid) {
      u.searchParams.delete(key); filter_status[key] = "unsupported";
      rejected_filters.push(rejectedFilter(key, value, values.length !== 1 ? "duplicate_values" : "unsupported_value")); continue;
    }
    applied_filters[key] = key === "location" ? value.trim() : value; filter_status[key] = "applied"; filter_evidence[key] = ["url"];
  }
  for (const key of [...u.searchParams.keys()]) {
    if (/^f_[A-Za-z0-9]+$/.test(key) && !QUERY.has(key)) rejected_filters.push(rejectedFilter(key, u.searchParams.get(key), "unsupported_filter"));
  }
  for (const key of [...u.searchParams.keys()]) if (!QUERY.has(key)) u.searchParams.delete(key);
  u.hash = "";
  return { url: u.href, search_kind: kind, requested_filters, applied_filters, rejected_filters, filter_status, filter_evidence };
}
export function safeLinkedInUrl(raw) { return safeLinkedInUrlReport(raw)?.url || null; }
export function blockedLinkedInUrlHint(raw) {
  try {
    const u = new URL(raw);
    if (u.hostname === "www.linkedin.com" && /^\/my-items\//.test(u.pathname))
      return "Для откликов используйте https://www.linkedin.com/my-items/saved-jobs/?cardType=APPLIED (при необходимости добавьте &start=0). Страницы LinkedIn доступны в web_interactive, если linkedin.com указан в allowed_hosts; linkedin_read_only — устаревший псевдоним.";
  } catch { }
  return null;
}
export function linkedinFilterReport(requestedUrl, appliedUrl = requestedUrl) {
  const requested = safeLinkedInUrlReport(requestedUrl), applied = safeLinkedInUrlReport(appliedUrl);
  if (!requested && !applied) return { requested_filters: {}, applied_filters: {}, rejected_filters: [], filter_status: {}, filter_evidence: {} };
  return mergeLinkedInFilterReport(requested || {}, applied || {});
}
export function mergeLinkedInFilterReport(requested, applied, visiblePills = []) {
  const requested_filters = requested?.requested_filters || applied?.requested_filters || {};
  const applied_filters = applied?.applied_filters || {};
  const rejected_filters = [...(requested?.rejected_filters || [])];
  const kind = requested?.search_kind || applied?.search_kind || null;
  const filter_status = {}, filter_evidence = {};
  for (const [name, value] of Object.entries(requested_filters)) {
    if (Array.isArray(value)) { filter_status[name] = "unsupported"; continue; }
    const expected = expectedFilter(name, value, kind);
    const invalid = !expected || !expected[1] || rejected_filters.some((x) => x.name === name && (`${x.value}` === `${value}` || !x.value));
    if (invalid) { filter_status[name] = "unsupported"; continue; }
    const [canonical, wanted] = expected, actual = applied_filters[canonical];
    const matchesUrl = canonical === "location" ? locationValue(actual) === locationValue(wanted) : `${actual ?? ""}` === `${wanted}`;
    const matchesPill = visiblePills.some((pill) => filterPillMatches(name, value, expected, pill));
    if (matchesUrl || matchesPill) {
      filter_status[name] = "applied"; filter_evidence[name] = [...(matchesUrl ? ["final_url"] : []), ...(matchesPill ? ["visible_pill"] : [])];
    } else {
      filter_status[name] = "not_applied";
      if (!rejected_filters.some((x) => x.name === name && x.value === `${value}`)) rejected_filters.push(rejectedFilter(name, value, "stripped_or_not_applied"));
    }
  }
  return { ...(requested?.url || applied?.url ? { url: applied?.url || requested?.url } : {}), ...(kind ? { search_kind: kind } : {}), requested_filters, applied_filters, rejected_filters, filter_status, filter_evidence,
    ...(visiblePills.length ? { observed_filter_pills: visiblePills.slice(0, 30) } : {}) };
}
export function safePublicUrl(raw) {
  let u; try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (!["http:", "https:"].includes(u.protocol) || !host || u.username || u.password || u.port || isIpHost(host)
    || host === "localhost" || !host.includes(".") || /\.(?:localhost|local|internal|test|invalid|onion)$/.test(host)) return null;
  return u.href;
}
/** An IP literal (the URL parser has already normalised 0x7f.1 and the like to dotted IPv4; IPv6 comes bracketed). */
export function isIpHost(host) { return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || host.includes(":"); }
export function scopedUrl(raw, policy, hosts = [], { panelSnapshot = false, allowKraName = false, publicKraHome = false } = {}) {
  if (policy === "linkedin_read_only") { policy = "web_interactive"; hosts = ["linkedin.com"]; }
  if (!["web_read_only", "web_interactive"].includes(policy)) return null;
  const url = safePublicUrl(raw);
  if (!url) return null;
  const parsed = new URL(url), host = parsed.hostname.toLowerCase();
  const inScope = hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  const ownPanelHost = (panelSnapshot === true || allowKraName === true) && inScope && /(?:^|\.)kra\.name$/.test(host);
  // The server-browser exception is a single static landing document. Its runtime also disables JS and
  // separately filters every subresource; do not turn this into a generic kra.name or path-prefix grant.
  const publicHome = publicKraHome === true && policy === "web_read_only" && hosts.length === 1
    && `${hosts[0]}`.toLowerCase() === "kra.name" && host === "kra.name"
    && parsed.protocol === "https:" && parsed.pathname === "/" && parsed.search === "" && parsed.hash === "";
  if (publicKraHome === true) return publicHome ? url : null;
  if (MESSENGER_HOST.test(host) && !ownPanelHost) return null;
  return inScope ? url : null;
}
export function searchUrlReport(kind, query, location = "", filters = {}) {
  if (!["jobs", "posts"].includes(kind) || typeof query !== "string" || !query.trim() || query.length > 200 || typeof location !== "string" || location.length > 120) return null;
  const u = new URL(kind === "jobs" ? "https://www.linkedin.com/jobs/search/" : "https://www.linkedin.com/search/results/content/");
  u.searchParams.set("keywords", query.trim());
  const requested_filters = {}, rejected_filters = [];
  const add = (name, value, canonical, normalized) => {
    requested_filters[name] = value;
    if (!normalized) { rejected_filters.push(rejectedFilter(name, value, "unsupported_value")); return; }
    u.searchParams.set(canonical, normalized);
  };
  if (kind === "jobs") {
    if (location.trim()) add("location", location.trim(), "location", location.trim());
    if (Object.prototype.hasOwnProperty.call(filters || {}, "geoId")) add("geoId", filters.geoId, "geoId", /^\d{1,12}$/.test(`${filters.geoId ?? ""}`) ? `${filters.geoId}` : null);
    if (Object.prototype.hasOwnProperty.call(filters || {}, "datePosted")) add("datePosted", filters.datePosted, "f_TPR", jobTprValue(filters.datePosted));
    if (Object.prototype.hasOwnProperty.call(filters || {}, "f_TPR")) add("f_TPR", filters.f_TPR, "f_TPR", jobTprValue(filters.f_TPR));
    if (Object.prototype.hasOwnProperty.call(filters || {}, "sortBy")) add("sortBy", filters.sortBy, "sortBy", jobSortValue(filters.sortBy));
    if (Object.prototype.hasOwnProperty.call(filters || {}, "remote")) add("remote", filters.remote, "f_WT", remoteValue(filters.remote));
    if (Object.prototype.hasOwnProperty.call(filters || {}, "f_WT")) add("f_WT", filters.f_WT, "f_WT", ["1", "2", "3"].includes(`${filters.f_WT}`) ? `${filters.f_WT}` : null);
  } else for (const key of ["datePosted", "sortBy"]) if (Object.prototype.hasOwnProperty.call(filters || {}, key)) {
    const value = filters[key], normalized = key === "datePosted" ? LINKEDIN_POST_WINDOWS[`${value ?? ""}`]
      : (["date_posted", "relevance"].includes(`${value}`) ? `${value}` : null);
    requested_filters[key] = value;
    if (!normalized) rejected_filters.push(rejectedFilter(key, value, "unsupported_value"));
    else u.searchParams.set(key, normalized);
  }
  const parsed = safeLinkedInUrlReport(u.href);
  if (!parsed) return null;
  const report = { ...parsed, requested_filters, rejected_filters: [...parsed.rejected_filters, ...rejected_filters] };
  const result = mergeLinkedInFilterReport(report, parsed);
  for (const key of Object.keys(result.filter_evidence)) result.filter_evidence[key] = ["constructed_url"];
  return { ...result, url: parsed.url };
}
export function searchUrl(kind, query, location = "", filters = {}) { return searchUrlReport(kind, query, location, filters)?.url || null; }
/** The POST endpoints used to finish AWS WAF and Cloudflare checks; no page content or account action. */
export const CHALLENGE = (url, method = "POST", pageUrl = "") => {
  try {
    const u = new URL(url), page = pageUrl ? new URL(pageUrl) : null;
    if (`${method}`.toUpperCase() !== "POST") return false;
    if (page && u.origin === page.origin && u.pathname.startsWith("/cdn-cgi/challenge-platform/")) return true;
    if (u.hostname === "challenges.cloudflare.com" && /^\/turnstile\/v0\/[a-z0-9/_-]+$/i.test(u.pathname)) return true;
    return /^(?:[a-z0-9-]+\.)?edge\.token\.awswaf\.com$/i.test(u.hostname)
      && /^\/[a-z0-9_-]+\/voucher\/?$/i.test(u.pathname);
  } catch { return false; }
};

/** A short stable id without node:crypto (FNV-1a, 2×32 bits → 12 hex characters). */
export function shortHash(text) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (const ch of `${text}`) { const c = ch.codePointAt(0); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ (c + 0x9e37), 0x01000193) >>> 0; }
  return (a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0")).slice(0, 12);
}
/** read: the page's text, or its HTML without scripts, forms, controls and attributes (role / aria-label kept). */
export const READ_PAGE = (mode) => {
  if (mode === "text") return (document.body?.innerText || "").slice(0, 200000);
  const clone = document.body?.cloneNode(true); if (!clone) return "";
  clone.querySelectorAll("script,style,noscript,form,input,textarea,select,button,iframe,svg,[contenteditable],[hidden]").forEach((e) => e.remove());
  clone.querySelectorAll("*").forEach((e) => { for (const a of [...e.attributes]) if (!["role", "aria-label"].includes(a.name)) e.removeAttribute(a.name); });
  return clone.innerHTML.slice(0, 200000);
};
/** Build a generic GET search URL from a visible search field. Never submit a POST form or guess an endpoint. */
export const MCP_SEARCH = ({ query }) => {
  if (typeof query !== "string" || !query.trim() || query.length > 500) return { error: "search query must be 1-500 characters", code: "invalid" };
  const visible = (e) => e.getClientRects().length > 0;
  const field = [...document.querySelectorAll('input[type="search"],input[role="searchbox"],[role="searchbox"] input,input[name="q"],input[aria-label],input[placeholder]')]
    .find((e) => visible(e) && (/^(search|searchbox)$/i.test(e.type || e.getAttribute("role") || "") || /(?:search|поиск|пошук)/i.test(`${e.name || ""} ${e.getAttribute("aria-label") || ""} ${e.getAttribute("placeholder") || ""}`)));
  if (!field || !field.name) return { error: "no visible named search field", code: "search_field_not_found" };
  const form = field.form;
  if (!form || `${form.method || "get"}`.toLowerCase() !== "get") return { error: "search needs a GET form", code: "blocked_action" };
  const url = new URL(form.action || location.href, location.href);
  url.searchParams.set(field.name, query.trim());
  return { url: url.href };
};
/** Wait a short, bounded interval for an opened/typed-in combobox to render its options. */
export const WAIT_COMBO_OPTIONS = async ({ selector = "", index = 0, timeout_ms = 1200 } = {}) => {
  const clean = (s) => `${s || ""}`.replace(/\s+/g, " ").trim();
  const wrapperRE = /(?:select2|choices|react[-_]?select|tom[-_]?select|chosen|autocomplete|combobox)/i;
  const optionSelector = '[role="option"],option,li,.dropdown-item,.select-option,.vs__dropdown-option,[data-option]';
  const popupSelector = '[role="listbox"],ul[class*="dropdown"],[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]';
  const visible = (e) => !!e?.getClientRects?.().length;
  const find = (input) => {
    let p = input, region = input.parentElement, toggle = null;
    for (let depth = 0; p && depth < 5; depth++, p = p.parentElement) {
      if (p.matches?.("select-component") || wrapperRE.test(`${p.className || ""} ${p.getAttribute?.("data-testid") || ""}`)) region = p;
      const buttons = [...p.querySelectorAll?.('button,[role="button"],[role="combobox"],[aria-haspopup],[aria-expanded]') || []].filter((x) => x !== input && visible(x));
      toggle ||= buttons.find((x) => /listbox|true|false/i.test(`${x.getAttribute("aria-haspopup") || ""} ${x.getAttribute("aria-expanded") || ""} ${x.getAttribute("aria-controls") || ""} ${x.getAttribute("aria-owns") || ""}`)) || null;
      if (toggle || wrapperRE.test(`${p.className || ""}`)) break;
    }
    const ids = `${input.getAttribute("aria-controls") || ""} ${input.getAttribute("aria-owns") || ""} ${toggle?.getAttribute("aria-controls") || ""} ${toggle?.getAttribute("aria-owns") || ""} ${input.getAttribute("aria-activedescendant") || ""} ${toggle?.getAttribute("aria-activedescendant") || ""}`.trim().split(/\s+/).filter(Boolean);
    const roots = [], addRoot = (root) => { if (root && !roots.includes(root)) roots.push(root); };
    const globalCue = input.getAttribute("aria-expanded") === "true" || toggle?.getAttribute("aria-expanded") === "true"
      || document.activeElement === input || document.activeElement === toggle;
    for (const id of ids) {
      const target = document.getElementById(id);
      if (target) addRoot(target.matches?.('[role="option"]') ? target.closest('[role="listbox"],ul,[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]') || target.parentElement : target);
    }
    const hasOptions = (root) => !!root && (root.matches?.(optionSelector) || [...root.querySelectorAll?.(optionSelector) || []].some(Boolean));
    const hasVisibleOptions = (root) => !!root && ((root.matches?.(optionSelector) && visible(root)) || [...root.querySelectorAll?.(optionSelector) || []].some(visible));
    const addOptionsParent = (option) => addRoot(option.closest('[role="listbox"],ul,[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]') || option);
    const widget = region || input.parentElement;
    for (const popup of widget?.querySelectorAll?.(popupSelector) || [])
      if (popup !== input && popup !== toggle && popup.tagName !== "SELECT" && visible(popup) && hasOptions(popup)) addRoot(popup);
    const hasLinkedPopup = roots.some((root) => root.tagName === "DATALIST" || hasVisibleOptions(root));
    if (globalCue && !hasLinkedPopup) {
      const portals = [], addPortal = (root) => { if (root && !portals.includes(root)) portals.push(root); };
      for (const list of document.querySelectorAll('[role="listbox"]')) if (visible(list)) addPortal(list);
      for (const option of document.querySelectorAll('[role="option"]')) if (visible(option)) addPortal(option.closest('[role="listbox"],ul,[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]') || option);
      for (const popup of document.querySelectorAll('ul[class*="dropdown"],[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]'))
        if (popup !== input && popup !== toggle && popup.tagName !== "SELECT" && visible(popup) && hasOptions(popup)) addPortal(popup);
      if (portals.length === 1) addRoot(portals[0]);
    }
    const options = roots.some((root) => (root.matches?.(optionSelector) && visible(root)) || [...root.querySelectorAll?.(optionSelector) || []].some(visible));
    const expanded = input.getAttribute("aria-expanded") === "true" || toggle?.getAttribute("aria-expanded") === "true"
      || roots.some(hasVisibleOptions);
    const marked = input.getAttribute("role") === "combobox" || ["aria-autocomplete", "aria-controls", "aria-owns", "list", "aria-expanded"].some((a) => input.hasAttribute(a))
      || wrapperRE.test(`${region?.className || ""}`) || region?.tagName?.toLowerCase() === "select-component" || !!toggle;
    return { marked, expanded, typed: !!clean(input.value), options };
  };
  const candidates = selector ? [document.querySelectorAll(selector)[index]].filter(Boolean)
    : [...document.querySelectorAll('input:not([type="hidden"]):not([type="password"]),[role="textbox"]')];
  const pending = () => candidates.some((input) => { const state = find(input); return state.marked && (state.expanded || (state.typed && input === document.activeElement)) && !state.options; });
  const limit = Math.min(1500, Math.max(0, Number(timeout_ms) || 0)), started = Date.now();
  while (pending() && Date.now() - started < limit) await new Promise((resolve) => setTimeout(resolve, 50));
  return { waited_ms: Math.min(limit, Date.now() - started) };
};

/**
 * snapshot: visible headings, links, controls, and deduplicated actionable page targets. Hidden and file fields are never listed.
 * Controls carry their current state (readback, AW-47): value (≤ 500 chars) of a text field / textarea / editable box, value
 * and selected label of a select, checked of a checkbox / radio. A secret field — type password, or autocomplete cc-*,
 * one-time-code, current-password, new-password — never leaves the page with its value: only {secret: true, filled}.
 * Targets include semantic roles, click handlers, jsaction, focusable elements, pointer containers, and collapsed expanders.
 * only = "fields": just the form fields that hold something (read's «fields»).
 */
export const SNAPSHOT_RAW = (only) => {
  const fingerprintElement = globalThis.__aiwElementFingerprint;
  if (typeof fingerprintElement !== "function") return { error: "shared element fingerprint is not installed", code: "fingerprint_unavailable" };
  const expandMenus = only?.expand === true;
  const onlyFields = only === "fields" || only?.fields === true;
  const requestedOffset = Number.isFinite(Number(only?.offset)) ? Math.max(0, Math.floor(Number(only.offset))) : 0;
  const requestedLimit = Number.isFinite(Number(only?.limit)) ? Math.max(1, Math.min(500, Math.floor(Number(only.limit)))) : 100;
  const returnAll = only?.all === true;
  if (only && typeof only === "object") only = null;
  const visible = (e) => e.getClientRects().length > 0;
  const visuallyHidden = (e) => {
    for (let node = e; node; node = node.parentElement) {
      let style = null; try { style = getComputedStyle(node); } catch { }
      if (node.hidden || node.getAttribute("aria-hidden") === "true" || style?.display === "none" || style?.visibility === "hidden"
        || (style?.opacity !== "" && Number(style.opacity) === 0)) return true;
    }
    return false;
  };
  const clean = (s, n = 200) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, n);
  const explicitName = (e) => {
    const dataLabel = [...(e.attributes || [])].find((attribute) => /^data-/i.test(attribute.name) && /(?:label|name|title|tooltip|avatar|icon)/i.test(attribute.name))?.value;
    const labelledBy = clean(e.getAttribute("aria-labelledby"));
    const related = labelledBy ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "").join(" ") : "";
    const type = (e.getAttribute("type") || "").toLowerCase();
    const buttonValue = e.tagName === "INPUT" && ["button", "submit", "reset", "image"].includes(type) ? e.value || e.getAttribute("value") || e.alt : "";
    return clean(e.getAttribute("aria-label") || related || e.getAttribute("title") || e.getAttribute("alt") || dataLabel || e.getAttribute("data-tooltip")
      || e.getAttribute("data-original-title") || e.getAttribute("data-bs-original-title") || e.placeholder || e.labels?.[0]?.innerText || buttonValue || "");
  };
  const editorRoot = (frame) => {
    if (frame?.tagName !== "IFRAME") return null;
    try {
      const doc = frame.contentDocument, body = doc?.body;
      if (!body) return null;
      return doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce')
        || (body.isContentEditable || doc.designMode === "on" ? body : null);
    } catch { return null; }
  };
  const richEditable = (e) => !!e && !e.matches?.("input,textarea") && (e.isContentEditable || (e.hasAttribute("contenteditable") && e.getAttribute("contenteditable") !== "false") || (e.getAttribute("role") || "").toLowerCase() === "textbox"
    || (e.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && e.isContentEditable) || !!editorRoot(e));
  const labelsFor = (e) => {
    const out = [];
    if (e.labels) for (const label of e.labels) out.push(label.innerText || label.textContent || "");
    if (e.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === e.id) out.push(label.innerText || label.textContent || "");
    const wrapping = e.closest?.("label"); if (wrapping) out.push(wrapping.innerText || wrapping.textContent || "");
    const ids = clean(e.getAttribute("aria-labelledby"));
    if (ids) for (const id of ids.split(/\s+/)) { const node = document.getElementById(id); if (node) out.push(node.innerText || node.textContent || ""); }
    return out.map((x) => clean(x)).filter(Boolean);
  };
  const backingTextarea = (e) => {
    let region = e;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== e);
      if (!fields.length) continue;
      const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
      return fields.sort((a, b) => distance(e, a) - distance(e, b))[0];
    }
    return null;
  };
  const editorName = (e) => {
    const direct = [e.getAttribute("aria-label"), e.getAttribute("placeholder"), ...labelsFor(e)];
    const backing = backingTextarea(e);
    if (backing) direct.push(backing.getAttribute("aria-label"), backing.getAttribute("placeholder"), ...labelsFor(backing));
    direct.push(e.getAttribute("title"), e.getAttribute("name"));
    return direct.map((x) => clean(x)).find(Boolean) || "";
  };
  const nameOf = (e) => explicitName(e) || clean(e.innerText || e.textContent);
  const isButtonLike = (e) => e?.matches?.('button,input[type="button"],input[type="submit"],input[type="reset"],input[type="image"],[role="button"]') || false;
  const isFormButton = (e) => isButtonLike(e) && !!(e.form || e.closest?.("form"));
  const submitsForm = (e) => {
    if (!(e.form || e.closest?.("form"))) return false;
    const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
    return (tag === "input" && ["submit", "image"].includes(type)) || (tag === "button" && e.type === "submit");
  };
  const buttonFallbackName = (e) => {
    const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
    if (tag === "input" && ["button", "submit", "reset", "image"].includes(type))
      return clean(e.value || e.getAttribute("value") || e.getAttribute("name") || e.id || "Button", 160);
    return clean(e.getAttribute("aria-label") || e.getAttribute("title") || e.getAttribute("name") || e.id || "Button", 160);
  };
  const ctrlName = (e) => {
    const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
    const valueLabel = tag === "input" && ["button", "submit", "reset", "image"].includes(type) ? (e.value || e.getAttribute("value") || "") : "";
    const direct = (richEditable(e) ? editorName(e) : "") || explicitName(e) || clean(valueLabel) || nameOf(e) || fieldCaption(e) || (e.getAttribute("name") || "").trim().slice(0, 200);
    if (direct) return direct;
    const owner = e.closest?.('a[href],button,[role="button"],[data-toggle="dropdown"],[data-bs-toggle],.dropdown-toggle');
    const nearby = owner && owner !== e ? clean(owner.innerText || owner.textContent, 200) : "";
    if (nearby) return nearby;
    const alt = e.querySelector?.("img[alt],svg[aria-label],i[title]");
    return explicitName(alt || e) || "";
  };
  // a radio / checkbox / button holds no secret value: «User access token» as a radio label is a choice, not a token (20.11.2026)
  const secretOf = (e) => !["radio", "checkbox", "button", "submit", "reset"].includes((e.getAttribute("type") || "").toLowerCase()) && ((e.getAttribute("type") || "").toLowerCase() === "password"
    || /(?:^|\s)(?:cc-[a-z-]+|one-time-code|current-password|new-password)(?:\s|$)/i.test(e.getAttribute("autocomplete") || "")
    || /(?:app[\s_-]*secret|client[\s_-]*secret|api[\s_-]*key|access[\s_-]*token|secret[\s_-]*(?:key|token)?)/i.test(`${ctrlName(e)} ${e.getAttribute("name") || ""} ${e.id || ""}`));
  const dangerRE = /(?:^|[^\p{L}\p{N}])(?:send|delete|save|publish|archive|spam|move|label|reply|forward|discard|unsubscribe|trash|отправить|послать|удалить|сохранить|опубликовать|архив(?:ировать)?|спам|переместить|ярлык|метка|ответить|переслать|отбросить|отписаться|пометить|надіслати|відправити|видалити|зберегти|опублікувати|архів(?:увати)?|спам|перемістити|мітка|ярлик|відповісти|переслати|відхилити|відписатися|позначити)(?=$|[^\p{L}\p{N}])|(?:mark[\s-]+as[\s-]+(?:read|unread|spam)|пометить\s+как\s+(?:прочитанное|непрочитанное|спам)|позначити\s+як\s+(?:прочитане|непрочитане|спам))/iu;
  const roleOf = (e) => (e.getAttribute("role") || (richEditable(e) ? "textbox" : "")).toLowerCase();
  const fieldLimits = (e, value) => ({ maxlength: e.maxLength >= 0 ? e.maxLength : null, minlength: e.minLength > 0 ? e.minLength : null,
    required: !!e.required, aria_required: (e.getAttribute("aria-required") || "").toLowerCase() === "true", value_length: value.length });
  const optionView = (option, input, datalist = false, selectedValue = "") => {
    const label = clean(option.getAttribute("aria-label") || option.getAttribute("label") || option.innerText || option.textContent || option.value, 200);
    const dataId = option.getAttribute("data-id") || "", dataValue = option.getAttribute("data-value"), attrValue = option.getAttribute("value");
    const value = `${dataValue !== null ? dataValue : dataId || (attrValue !== null ? attrValue : option.value ?? label)}`;
    const id = dataId || option.id || "";
    const selected = selectedValue ? selectedValue === value || selectedValue === id : option.getAttribute("aria-selected") === "true" || option.getAttribute("data-selected") === "true"
      || option.selected === true || /(?:^|[-_\s])(selected|active)(?:$|[-_\s])/i.test(`${option.className || ""}`);
    const item = { label, value, ...(id ? { id } : {}), selected, disabled: !!option.disabled || option.getAttribute("aria-disabled") === "true" };
    if (datalist) return { ...item, datalist: true, list_id: input.getAttribute("list") || "" };
    const element_index = all.indexOf(option), role = roleOf(option) || "option", tag = option.tagName.toLowerCase(), type = (option.getAttribute("type") || "").toLowerCase();
    return { ...item, element_index, tag, type, role, name: label, kind: "action", danger: false,
      fingerprint: fingerprintElement(option, label) };
  };
  const comboWrapper = (input) => {
    const wrapperRE = /(?:select2|choices|react[-_]?select|tom[-_]?select|chosen|autocomplete|combobox)/i;
    let parent = input.parentElement;
    for (let depth = 0; parent && parent !== document.body && depth < 5; depth++, parent = parent.parentElement)
      if (wrapperRE.test(`${parent.className || ""} ${parent.getAttribute("data-testid") || ""}`) || parent.getAttribute("role") === "group") return parent;
    return input.parentElement;
  };
  const comboToggle = (input, wrapper, ids) => {
    const candidates = []; let parent = input.parentElement;
    for (let depth = 0; parent && parent !== document.body && depth < 5; depth++, parent = parent.parentElement) {
      for (const e of parent.querySelectorAll('button,[role="button"],[aria-haspopup],[aria-expanded]')) {
        if (e === input || !visible(e) || candidates.some((x) => x.e === e)) continue;
        const linked = `${e.getAttribute("aria-controls") || ""} ${e.getAttribute("aria-owns") || ""}`.trim().split(/\s+/).filter(Boolean);
        const popup = `${e.getAttribute("aria-haspopup") || ""}`.toLowerCase();
        const score = (linked.some((id) => ids.includes(id)) ? 8 : 0) + (/listbox|true|false/.test(`${popup} ${e.getAttribute("aria-expanded") || ""}`) ? 3 : 0)
          + (e.matches('button,[role="button"]') ? 1 : 0) + (wrapper?.contains(e) ? 1 : 0);
        if (score) candidates.push({ e, score, linked });
      }
      if (candidates.some((x) => x.score >= 8) || (wrapper && parent === wrapper)) break;
    }
    const chosen = candidates.sort((a, b) => b.score - a.score)[0]?.e;
    return chosen || null;
  };
  const comboBacking = (input, wrapper) => {
    const selectors = 'select,input[type="hidden"]';
    let region = wrapper || input.parentElement, candidates = [];
    for (let depth = 0; region && region !== document.body && depth < 5; depth++, region = region.parentElement) {
      candidates = [...region.querySelectorAll(selectors)].filter((e) => e !== input);
      if (candidates.length) break;
    }
    if (!candidates.length) return null;
    const distance = (a, b) => {
      const path = new Map(); let node = a, d = 0;
      while (node) { path.set(node, d++); node = node.parentElement; }
      node = b; d = 0; while (node && !path.has(node)) { d++; node = node.parentElement; }
      return node ? d + path.get(node) : 999;
    };
    return candidates.map((e) => {
      const sameName = !!input.name && e.name === input.name, links = [input.id, input.name, input.getAttribute("data-value-for"), input.getAttribute("aria-controls")].filter(Boolean);
      const linked = links.includes(e.id) || links.includes(e.getAttribute("data-for")) || links.includes(e.getAttribute("data-input"));
      if (e.tagName === "INPUT" && (e.type || e.getAttribute("type")) === "hidden" && !linked && !sameName) return null;
      const score = (linked ? 100 : 0) + (sameName ? 50 : 0) + (e.tagName === "SELECT" ? 5 : 0) - distance(input, e);
      return { e, score };
    }).filter(Boolean).sort((a, b) => b.score - a.score)[0]?.e || null;
  };
  const comboboxOf = (input) => {
    const ids = `${input.getAttribute("aria-controls") || ""} ${input.getAttribute("aria-owns") || ""}`.trim().split(/\s+/).filter(Boolean);
    const own = input.tagName !== "INPUT";   /* a div[role=combobox] (Vue / custom selects, Freelancehunt «Work example»): the element itself opens the list */
    const wrapper = comboWrapper(input), toggleElement = comboToggle(input, wrapper, ids) || (own ? input : null);
    for (const id of `${toggleElement?.getAttribute("aria-controls") || ""} ${toggleElement?.getAttribute("aria-owns") || ""} ${input.getAttribute("aria-activedescendant") || ""} ${toggleElement?.getAttribute("aria-activedescendant") || ""}`.trim().split(/\s+/).filter(Boolean)) if (!ids.includes(id)) ids.push(id);
    const controlsId = input.getAttribute("aria-controls") || input.getAttribute("aria-owns") || toggleElement?.getAttribute("aria-controls") || toggleElement?.getAttribute("aria-owns") || input.getAttribute("list") || "";
    const roots = [], addRoot = (root) => { if (root && !roots.includes(root)) roots.push(root); };
    const globalCue = (input.getAttribute("aria-expanded") || toggleElement?.getAttribute("aria-expanded") || "").toLowerCase() === "true"
      || document.activeElement === input || document.activeElement === toggleElement;
    const popupSelector = '[role="listbox"],ul,[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]';
    const optionSelector = '[role="option"],option,li,.dropdown-item,.select-option,.vs__dropdown-option,[data-option],[data-id],[data-value]';
    const hasOptions = (root) => !!root && (root.matches?.(optionSelector) || [...root.querySelectorAll?.(optionSelector) || []].length > 0);
    const hasVisibleOptions = (root) => !!root && ((root.matches?.(optionSelector) && visible(root)) || [...root.querySelectorAll?.(optionSelector) || []].some(visible));
    for (const id of ids) {
      const target = document.getElementById(id);
      if (!target) continue;
      addRoot(target.matches?.('[role="option"]') ? target.closest(popupSelector) || target.parentElement || target : target);
    }
    const listId = input.getAttribute("list") || "";
    const datalist = listId ? document.getElementById(listId) : null;
    if (datalist?.tagName === "DATALIST") addRoot(datalist);
    const addOptionsParent = (option) => addRoot(option.closest(popupSelector) || option);
    const widget = wrapper || input.parentElement;
    for (const popup of widget?.querySelectorAll?.(popupSelector) || [])
      if (popup !== input && popup !== toggleElement && popup.tagName !== "SELECT" && visible(popup) && hasOptions(popup)) addRoot(popup);
    const hasLinkedPopup = roots.some((root) => root.tagName === "DATALIST" || hasVisibleOptions(root));
    if (globalCue && !hasLinkedPopup) {
      const portals = [], addPortal = (root) => { if (root && !portals.includes(root)) portals.push(root); };
      for (const list of document.querySelectorAll('[role="listbox"]')) if (visible(list)) addPortal(list);
      for (const option of document.querySelectorAll('[role="option"]')) if (visible(option)) addPortal(option.closest(popupSelector) || option);
      for (const popup of document.querySelectorAll('ul[class*="dropdown"],[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]'))
        if (popup !== input && popup !== toggleElement && popup.tagName !== "SELECT" && visible(popup) && hasOptions(popup)) addPortal(popup);
      if (portals.length === 1) addRoot(portals[0]);
    }
    if (own && !roots.length) { const host = input.closest("select-component,[class*=select],[class*=dropdown]") || input.parentElement; if (host) addRoot(host); }
    const marked = roleOf(input) === "combobox" || ["aria-autocomplete", "aria-controls", "aria-owns", "list", "aria-expanded"].some((a) => input.hasAttribute(a))
      || !!toggleElement || /(?:select2|choices|react[-_]?select|tom[-_]?select|chosen|autocomplete|combobox)/i.test(`${wrapper?.className || ""} ${wrapper?.getAttribute("data-testid") || ""}`);
    if (!marked) return null;
    const backing = comboBacking(input, wrapper);
    const selectedValue = backing ? `${backing.value ?? ""}` : "";
    const options = [], seen = new Set();
    for (const root of roots) {
      const isDatalist = root.tagName === "DATALIST";
      const candidates = root.matches?.(optionSelector) ? [root] : [...root.querySelectorAll(optionSelector)];
      for (const option of candidates.slice(0, 100)) {
        if (!isDatalist && !visible(option)) continue;
        if (option.matches?.('[data-id],[data-value]') && !option.matches?.('li,[role="option"],option,.dropdown-item,.select-option,.vs__dropdown-option,[data-option]')
          && option.querySelector?.('li,[role="option"],option,.dropdown-item,.select-option,.vs__dropdown-option,[data-option]')) continue;
        const view = optionView(option, input, isDatalist, selectedValue);
        const key = `${view.id || ""}|${view.value}|${view.label}`;
        if (!seen.has(key)) { seen.add(key); options.push(view); }
        if (options.length >= 100) break;
      }
      if (options.length >= 100) break;
    }
    const toggleText = toggleElement && !own ? clean(toggleElement.innerText || toggleElement.textContent, 200) : "";
    const placeholderRE = /^(?:please select|select(?: an? option)?|choose(?: an? option)?|--+|выберите|оберіть)$/i;
    const usableToggleText = toggleText && !placeholderRE.test(toggleText) && !/^[⌄▼▾▿∨×+]+$/u.test(toggleText) ? toggleText : "";
    let selected = selectedValue ? options.find((o) => o.value === selectedValue || o.id === selectedValue) || null : options.find((o) => o.selected) || null;
    if (!selected && selectedValue) {
      const nativeOption = backing?.tagName === "SELECT" ? [...backing.options].find((o) => o.selected && o.value === selectedValue) : null;
      const match = options.find((o) => o.value === selectedValue || o.id === selectedValue);
      const id = match?.id || (backing?.tagName === "INPUT" && /(?:^|[_-])id$/i.test(backing.name || "") ? selectedValue : "");
      selected = { label: clean(nativeOption?.label || nativeOption?.text || match?.label || usableToggleText || selectedValue, 200), value: selectedValue,
        ...(id ? { id } : {}) };
    }
    if (!selected && !selectedValue && usableToggleText) {
      selected = { label: toggleText, value: toggleElement?.getAttribute("data-value") || toggleElement?.getAttribute("data-id") || toggleText,
        ...(toggleElement?.getAttribute("data-id") ? { id: toggleElement.getAttribute("data-id") } : {}) };
    }
    if (!selected && own && !placeholderRE.test(clean(input.innerText || input.textContent, 200))) {
      const shownValue = clean(input.innerText || input.textContent, 200);
      selected = { label: shownValue, value: input.getAttribute("data-value") || input.getAttribute("data-id") || shownValue,
        ...(input.getAttribute("data-id") ? { id: input.getAttribute("data-id") } : {}) };
    }
    const expanded = (input.getAttribute("aria-expanded") || toggleElement?.getAttribute("aria-expanded") || "").toLowerCase() === "true"
      || roots.some(hasVisibleOptions);
    const note = !selected && input.value ? "typed text is not a selection" : undefined;
    const shown = own ? clean(input.innerText || input.textContent, 200) : "";
    const toggle = toggleElement ? (() => {
      const name = explicitName(toggleElement) || clean(toggleElement.innerText || toggleElement.textContent, 120) || `Open ${ctrlName(input)} options`;
      const role = roleOf(toggleElement) || (toggleElement.tagName.toLowerCase() === "button" ? "button" : "combobox_toggle");
      return { element_index: all.indexOf(toggleElement), selector: "*", tag: toggleElement.tagName.toLowerCase(), type: (toggleElement.getAttribute("type") || "").toLowerCase(), role,
        name, kind: "combobox_toggle", fingerprint: fingerprintElement(toggleElement, name) };
    })() : null;
    const selectedOption = selected ? { label: selected.label, value: selected.value, ...(selected.id ? { id: selected.id } : {}) } : null;
    return { element_index: all.indexOf(input), expanded, controls_id: controlsId || null, active_descendant: input.getAttribute("aria-activedescendant") || toggleElement?.getAttribute("aria-activedescendant") || null,
      ...(toggle ? { toggle } : {}), options, selected_option: selectedOption, ...(note ? { note } : {}), ...(own ? { shown_text: shown } : {}) };
  };
  const rowSelector = '[role="row"],[role="listitem"],tr,li,article,[role="article"],[data-thread-id],[data-message-id],.zA';
  const fieldCaption = globalThis.__aiwFieldCaption;
  if (typeof fieldCaption !== "function") return { error: "shared field caption is not installed", code: "fingerprint_unavailable" };
  const descriptor = (e, element_index, pointer = false) => {
    const role = roleOf(e), tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
    const gmailRow = /(^|\.)mail\.google\.com$/i.test(location.hostname) && e.classList.contains("zA");
    const rowLevel = /^(row|listitem|article|link|tab|treeitem|gridcell)$/.test(role) || e.matches('tr,li,article,[role="article"]') || gmailRow;
    let name = richEditable(e) ? editorName(e) : explicitName(e);
    if (!name && rowLevel) {
      const copy = e.cloneNode(true); copy.querySelectorAll("button,[role=button],[role=menuitem],svg,[aria-hidden=true]").forEach((x) => x.remove());
      name = clean(copy.innerText || copy.textContent, 160);
    }
    const inputValue = tag === "input" && ["button", "submit", "reset", "image"].includes(type) ? clean(e.value || e.getAttribute("value"), 160) : "";
    name ||= inputValue || clean(e.innerText || e.textContent, 160) || fieldCaption(e) || (e.getAttribute("name") || "").trim().slice(0, 160);
    if (!name && tag === "a" && e.hasAttribute("href")) name = "Link";
    name ||= ctrlName(e);
    if (!name && isFormButton(e)) name = buttonFallbackName(e);
    name ||= `Элемент без подписи (${type || role || tag || "control"} #${element_index})`;
    const detail = [e.getAttribute("aria-label"), e.getAttribute("title"), e.getAttribute("data-tooltip"), e.getAttribute("data-original-title"), rowLevel ? "" : name].filter(Boolean).join(" ");
    const danger = dangerRE.test(detail) || submitsForm(e);
    let url = "";
    if (tag === "a" && e.hasAttribute("href")) {
      try { const parsed = new URL(e.getAttribute("href"), document.URL); if (parsed.protocol === "http:" || parsed.protocol === "https:") url = parsed.href; } catch { }
    }
    const expanded = e.getAttribute("aria-expanded");
    const clickContainer = !/^(button|input|textarea|select)$/.test(tag) && (e.hasAttribute("onclick") || e.hasAttribute("jsaction"));
    const open = !!url || /^(row|listitem|link|tab|treeitem|gridcell)$/.test(role)
      || tag === "tr" || tag === "li" || gmailRow || clickContainer;
    const fingerprintData = fingerprintElement(e, name);
    const fingerprint = { ...fingerprintData, role: role || (tag === "a" ? "link" : tag), name };
    const buttonLike = tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(type));
    return { element_index, selector: "*", tag, type, role: role || (tag === "a" ? "link" : (buttonLike ? "button" : tag)), name, url, kind: open && !danger ? "navigation_open" : "action", danger,
      ...(visuallyHidden(e) ? { hidden: true, hidden_by: "visual_style" } : {}),
      ...(e.closest?.("form") ? { in_form: true } : {}), ...(e.closest?.("form") && (type === "submit" || type === "image" || (tag === "button" && (!type || type === "submit"))) ? { form_submit: true } : {}),
      ...(richEditable(e) ? { editable_text: true } : {}), fingerprint };
  };
  const stateOf = (e) => {
    const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") || "").toLowerCase();
    if (secretOf(e)) return { secret: true, filled: !!e.value };
    if (tag === "input" && (type === "checkbox" || type === "radio")) return { checked: !!e.checked };
    if (tag === "select") { const o = e.selectedOptions?.[0]; return { value: (e.multiple ? [...e.selectedOptions].map((x) => x.value).join(", ") : e.value || "").slice(0, 500), selected: (o?.label || o?.text || "").trim().slice(0, 200) }; }
    if (tag === "input" && type === "file") return {};
    if (tag === "input" || tag === "textarea") {
      if (["button", "submit", "reset", "image"].includes(type)) return {};
      const value = `${e.value || ""}`;
      const state = { value: value.slice(0, 500), ...fieldLimits(e, value) };
      if (tag === "input" && !secretOf(e)) {
        const combo = comboboxOf(e);
        state.autocomplete = combo ? "combobox" : "none";
        const autocompleteAttr = e.getAttribute("autocomplete");
        if (autocompleteAttr) state.autocomplete_attr = autocompleteAttr;
        if (combo) state.combobox = combo;
      }
      return state;
    }
    if (roleOf(e) === "combobox") { const combo = comboboxOf(e); return { value: clean(e.innerText || e.textContent, 200), autocomplete: "combobox", ...(combo ? { combobox: combo } : {}) }; }
    if (richEditable(e)) return { value: clean(editorRoot(e)?.innerText || editorRoot(e)?.textContent || e.innerText || e.textContent, 500), editable_text: true,
      ...(e.hasAttribute("aria-multiline") ? { aria_multiline: e.getAttribute("aria-multiline") === "true" } : {}) };
    return {};
  };
  const controlSelector = 'button,input,textarea,select,iframe,[role=button],[role=link],[role=menuitem],[role=textbox],[role=combobox],[role=option],[contenteditable],.ProseMirror,.ql-editor,.ck-editor__editable,[data-toggle="dropdown"],[data-bs-toggle],[aria-haspopup],[aria-expanded],.dropdown-toggle,[onclick],[jsaction],[tabindex]';
  const all = [...document.querySelectorAll("*")];
  let controlsTruncated = false, controlsLimit = 200;
  const controls = () => {
    const candidates = [...document.querySelectorAll(controlSelector)]
      .map((e, index) => ({ e, index })).filter(({ e }) => (visible(e) || ((e.getAttribute("type") || "").toLowerCase() === "file" && !!fieldCaption(e))) && (e.tagName !== "IFRAME" || !!editorRoot(e))
        && !e.parentElement?.closest('[contenteditable="true"],[role="textbox"]') && (e.getAttribute("type") || "").toLowerCase() !== "hidden")
      .map(({ e, index }) => ({ e, index, target: descriptor(e, all.indexOf(e)), form_button: isFormButton(e) }));
    const priority = candidates.filter(({ form_button, target }) => form_button || target?.danger);
    const ordered = [...priority, ...candidates.filter(({ form_button, target }) => !form_button && !target?.danger)];
    controlsLimit = Math.max(200, priority.length);
    controlsTruncated = ordered.length > controlsLimit;
    return ordered.slice(0, controlsLimit).map(({ e, index, target, form_button }) => ({ index, selector: controlSelector, element_index: all.indexOf(e), tag: e.tagName.toLowerCase(), type: (e.getAttribute("type") || "").toLowerCase(),
      role: roleOf(e), name: ctrlName(e) || (form_button ? buttonFallbackName(e) : ""), fingerprint: fingerprintElement(e, ctrlName(e) || (form_button ? buttonFallbackName(e) : "")),
      form_button, kind: target?.kind || "action", danger: !!target?.danger, ...stateOf(e) }));
  };
  if (onlyFields) {
    const fields = controls().filter((c) => c.filled || c.checked || c.combobox?.selected_option || (c.value && c.tag !== "button")).slice(0, 50)
      .map((c) => ({ name: c.name, type: c.type || c.tag, ...(c.secret ? { secret: true, filled: true } : "checked" in c ? { checked: c.checked } : {
        value: c.value, ...(c.selected ? { selected: c.selected } : {}), ...Object.fromEntries(["maxlength", "minlength", "required", "aria_required", "value_length", "autocomplete", "autocomplete_attr"].filter((k) => k in c).map((k) => [k, c[k]])) }) }));
    return { fields, ...(controlsTruncated ? { truncated: { controls: { limit: controlsLimit, reason: "shared snapshot control cap" } } } : {}) };
  }
  const comboToggleByIndex = new Map();
  for (const input of document.querySelectorAll('input:not([type="hidden"]):not([type="password"]),[role="combobox"]:not(input)')) {
    const combo = comboboxOf(input);
    if (combo?.toggle) comboToggleByIndex.set(combo.toggle.element_index, combo.toggle);
  }
  const priorityCandidates = [], candidates = [], priorityNodes = new Set();
  let targetCandidateTruncated = false, targetScanTruncated = all.length > 10000;
  const makeCandidate = (e, element_index) => {
    if (!visible(e) || /^(?:hidden|file)$/.test((e.getAttribute("type") || "").toLowerCase()) || secretOf(e)) return null;
    const role = roleOf(e), tag = e.tagName.toLowerCase(), clickableRole = /^(row|option|listitem|link|button|tab|menuitem|treeitem|gridcell)$/.test(role);
    let pointer = false; try { pointer = getComputedStyle(e).cursor === "pointer"; } catch { }
    /* a span inside a link or button only inherits its hand cursor: the outer element is the target — the inner copies filled the 120 places
       before a form at the end of the page (Freelancehunt bid form, 24.10.2026) */
    if (pointer && !/^(a|button|input|textarea|select|label)$/.test(tag) && !role && e.tabIndex < 0 && !e.hasAttribute("onclick") && !e.hasAttribute("jsaction")) {
      let inherits = false; try { inherits = !!e.parentElement && getComputedStyle(e.parentElement).cursor === "pointer"; } catch { }
      if (inherits) return null;
    }
    const iconOnly = /^(img|svg|i)$/i.test(tag) || !!e.querySelector?.("img,svg,i,[class*='icon']");
    const dropdown = e.matches?.('[data-toggle="dropdown"],[data-bs-toggle],.dropdown-toggle,[aria-haspopup],[aria-expanded]');
    const actionable = (tag === "a" && (e.hasAttribute("href") || e.hasAttribute("onclick") || e.hasAttribute("jsaction"))) || /^(button|input|textarea|select)$/.test(tag) || clickableRole || richEditable(e)
      || e.tabIndex >= 0 || e.hasAttribute("onclick") || e.hasAttribute("jsaction") || pointer || !!dropdown
      || (iconOnly && (!!e.closest?.('a[href],button,[role="button"],[data-toggle="dropdown"],[data-bs-toggle],.dropdown-toggle') || pointer || e.hasAttribute("onclick") || e.hasAttribute("jsaction")));
    if (!actionable) return null;
    const d = descriptor(e, element_index, pointer);
    if (!d) return null;
    if (!d.url && !clickableRole && !e.matches?.('button,input,textarea,select,[role="button"],[role="menuitem"]')
      && !e.hasAttribute("onclick") && !e.hasAttribute("jsaction") && !pointer && !dropdown) d.kind = "action";
    if (comboToggleByIndex.has(element_index)) d.kind = "combobox_toggle";
    const form_button = isFormButton(e);
    return { e, ...d, form_button, row_level: /^(row|listitem|link|tab|treeitem|gridcell)$/.test(role) || tag === "tr" || tag === "li" || (/^mail\.google\.com$/i.test(location.hostname) && e.classList.contains("zA")) };
  };
  // Form buttons and dangerous buttons are collected independently of the generic DOM scan cap.
  // This keeps a long form's bottom submit control, and its sticky duplicate, addressable.
  for (const e of document.querySelectorAll('button,input[type="button"],input[type="submit"],input[type="reset"],input[type="image"],[role="button"]')) {
    const element_index = all.indexOf(e), candidate = makeCandidate(e, element_index);
    if (!candidate || (!candidate.form_button && !candidate.danger)) continue;
    priorityCandidates.push(candidate); priorityNodes.add(e);
  }
  for (let element_index = 0; element_index < all.length && element_index < 10000; element_index++) {
    const e = all[element_index];
    if (priorityNodes.has(e)) continue;
    const candidate = makeCandidate(e, element_index);
    if (!candidate) continue;
    if (candidate.form_button || candidate.danger) { priorityCandidates.push(candidate); priorityNodes.add(e); }
    else if (candidates.length < 400) candidates.push(candidate);
    else targetCandidateTruncated = true;
  }
  const targets = [];
  /* Form buttons and dangerous controls precede other form fields, then the rest in page order. */
  const formish = (c) => /^(input|textarea|select)$/.test(c.tag) || c.role === "combobox" || c.role === "option" || c.kind === "combobox_toggle" || richEditable(c.e) || !!c.e.closest("form,[role=dialog]");
  const orderedCandidates = [...priorityCandidates, ...candidates];
  orderedCandidates.sort((a, b) => ((b.form_button || b.danger) ? 1 : 0) - ((a.form_button || a.danger) ? 1 : 0) || (formish(b) ? 1 : 0) - (formish(a) ? 1 : 0));
  const priorityCount = priorityCandidates.length, targetLimit = Math.max(160, priorityCount);
  let targetLimitTruncated = false;
  const rowTargets = new Set();
  for (const candidate of orderedCandidates) {
    if (targets.length >= targetLimit && !candidate.form_button && !candidate.danger) { targetLimitTruncated = true; continue; }
    let outerRow = null;
    for (let parent = candidate.e.parentElement; parent; parent = parent.parentElement) if (rowTargets.has(parent)) { outerRow = parent; break; }
    const independentControl = candidate.e.matches?.('a[href],a[onclick],button,input,textarea,select,[role="button"],[role="link"],[role="menuitem"],[role="option"],[role="textbox"],[role="combobox"],[contenteditable],[tabindex],[onclick],[jsaction]');
    if (outerRow && !candidate.danger && !candidate.form_button && !independentControl) continue;
    if (candidate.row_level && outerRow) continue;
    targets.push(candidate);
    if (candidate.row_level) rowTargets.add(candidate.e);
  }
  if (expandMenus) {
    const menuSelector = '.dropdown-menu,[role="menu"],[class*="menu"]';
    const menus = [...document.querySelectorAll(menuSelector)];
    const toggles = [...document.querySelectorAll('button,[role="button"],[data-toggle="dropdown"],[data-bs-toggle],.dropdown-toggle,[aria-haspopup],[aria-expanded]')]
      .map((e) => ({ e, name: ctrlName(e) }));
    for (const toggle of toggles) {
      let menu = toggle.e.closest(".dropdown")?.querySelector(menuSelector)
        || (toggle.e.getAttribute("aria-controls") && document.getElementById(toggle.e.getAttribute("aria-controls")))
        || toggle.e.parentElement?.querySelector(menuSelector);
      if (!menu && toggle.e.getAttribute("aria-expanded") === "true") {
        // SendPulse sometimes portals an opened Bootstrap menu to <body>, outside the toggle's dropdown wrapper.
        // Associate that visible portal with the expanded toggle by nearest rendered bounds.
        const origin = toggle.e.getBoundingClientRect?.();
        const distance = (candidate) => {
          const rect = candidate.getBoundingClientRect?.();
          if (!origin || !rect) return Number.POSITIVE_INFINITY;
          const x = Math.max(0, origin.left - rect.right, rect.left - origin.right);
          const y = Math.max(0, origin.top - rect.bottom, rect.top - origin.bottom);
          return x * x + y * y;
        };
        menu = menus.filter((candidate) => candidate !== toggle.e && !toggle.e.contains(candidate))
          .sort((a, b) => distance(a) - distance(b))[0] || null;
      }
      if (!menu || !menu.matches?.(menuSelector)) continue;
      for (const item of menu.querySelectorAll('a[href],button,[role="menuitem"],.dropdown-item,[data-action]')) {
        if (targets.some((x) => x.e === item)) continue;
        const d = descriptor(item, all.indexOf(item));
        const name = d?.name || clean(item.innerText || item.textContent, 160);
        if (!name) continue;
        targets.push({ e: item, ...d, element_index: all.indexOf(item), name, kind: d?.url ? "navigation_open" : "action", hidden: !!d?.hidden || !visible(item), hidden_by: d?.hidden ? d.hidden_by : toggle.name, row_level: false });
      }
    }
    // Some legacy Bootstrap screens toggle a visible <ul class="dropdown-menu"> without
    // aria-expanded and outside any .dropdown wrapper. Include the live menu items directly.
    for (const menu of menus) for (const item of menu.querySelectorAll('a[href],button,[role="menuitem"],.dropdown-item,[data-action]')) {
      if (targets.some((x) => x.e === item)) continue;
      const d = descriptor(item, all.indexOf(item)), name = d?.name || clean(item.innerText || item.textContent, 160);
      if (name) targets.push({ e: item, ...d, element_index: all.indexOf(item), name, kind: d?.url ? "navigation_open" : "action", hidden: !!d?.hidden || !visible(item),
        hidden_by: d?.hidden ? d.hidden_by : (visible(item) ? "visible dropdown menu" : "closed dropdown menu"), row_level: false });
    }
  }
  const publicTargetsAll = targets.map(({ e, row_level, ...target }) => target);
  const targetOffset = returnAll ? 0 : requestedOffset;
  const targetPageSize = returnAll ? publicTargetsAll.length : requestedLimit;
  const publicTargets = publicTargetsAll.slice(targetOffset, targetOffset + targetPageSize);
  const targetIndexes = new Set(publicTargets.map((target) => target.element_index));
  const snapshotControls = controls();
  const truncated = {};
  if (controlsTruncated) truncated.controls = { limit: controlsLimit, reason: "shared snapshot control cap" };
  if (targetCandidateTruncated || targetScanTruncated || targetLimitTruncated)
    truncated.targets = { generic_candidates: 400, generic_targets: 160, target_limit: targetLimit, ...(targetCandidateTruncated ? { candidate_cap_reached: true } : {}),
      ...(targetScanTruncated ? { dom_scan_limit: 10000 } : {}), ...(targetLimitTruncated ? { target_cap_reached: true } : {}) };
  const visibleHeadings = [...document.querySelectorAll("h1,h2,h3")].filter(visible);
  const visibleLinks = [...document.querySelectorAll("a[href]")].map((e, index) => ({ e, index })).filter(({ e }) => visible(e));
  if (visibleHeadings.length > 40) truncated.headings = { limit: 40 };
  if (visibleLinks.length > 300) truncated.links = { limit: 300 };
  const nextOffset = targetOffset + publicTargets.length < publicTargetsAll.length ? targetOffset + publicTargets.length : null;
  if (nextOffset !== null) truncated.targets = { ...(truncated.targets || {}), page: { offset: targetOffset, limit: targetPageSize, targets_total: publicTargetsAll.length, next_offset: nextOffset } };
  return {
    headings: visibleHeadings.slice(0, 40).map((e) => ({ role: "heading", level: Number(e.tagName[1]), name: nameOf(e) })),
    links: visibleLinks.slice(0, 300)
      .map(({ e, index }) => {
        const name = nameOf(e), href = (() => { try { return new URL(e.getAttribute("href"), document.URL).href; } catch { return e.href; } })(), download = e.hasAttribute("download") ? (e.getAttribute("download") || "") : "";
        const type = e.getAttribute("type") || e.getAttribute("data-mime-type") || "";
        const likely = !!download || /^application\/(?:pdf|vnd\.openxmlformats-officedocument|rtf|vnd\.oasis\.opendocument)/i.test(type)
          || /\.(?:pdf|docx?|xlsx?|csv|tsv|txt|md|rtf|odt|png|jpe?g|gif|webp)(?:$|[?#])/i.test(href)
          || /(?:download|attachment|attached\s+file|file\s+download|скачать|загрузить|вложени|файл|завантажити|вкладен)/iu.test(`${name} ${href}`);
        return { name, href, index, element_index: all.indexOf(e), ...(likely ? { attachment_ref: true } : {}), ...(download ? { download_name: download.slice(0, 200) } : {}),
          fingerprint: fingerprintElement(e, name) };
      }),
    controls: snapshotControls, targets: publicTargets,
    url: location.href, origin: location.origin, offset: targetOffset, limit: targetPageSize, targets_total: publicTargetsAll.length,
    next_offset: nextOffset, ...(Object.keys(truncated).length ? { truncated } : {})
  };
};
/** Resolve a stale locator by its exact role/name/path fingerprint with one bounded scan. */
export const RESOLVE_REF = (r) => {
  const fingerprint = globalThis.__aiwElementFingerprint;
  if (typeof fingerprint !== "function") return { error: "shared element fingerprint is not installed", code: "fingerprint_unavailable" };
  const fp = (x) => fingerprint(x, null, globalThis.__aiwFieldCaption);
  const fileInput = (x) => r.type === "file" && x?.tagName === "INPUT" && (x.getAttribute("type") || "").toLowerCase() === "file";
  const available = (x) => !!x && x.isConnected && (x.getClientRects().length > 0 || fileInput(x));
  const sameSelector = (x) => {
    if (!r.selector || r.selector === "*") return true;
    try { return !!x.matches?.(r.selector); } catch { return false; }
  };
  const same = (x) => {
    if (!available(x) || !sameSelector(x)) return false;
    const got = fp(x), expected = r.fingerprint;
    const roleMatches = got.role === (expected?.role || r.role || got.role)
      || (r.comboboxOption && expected?.role === "option" && got.role === got.tag);
    return got.tag === r.tag && got.type === (r.type || "") && roleMatches
      && got.name === r.name && (!expected?.path_hash || got.path_hash === expected.path_hash);
  };
  const all = document.querySelectorAll("*"); let e = document.querySelectorAll(r.selector || "*")[r.index] || null;
  if (r.handoverLocator) {
    const roleOf = (node) => {
      const explicit = `${node.getAttribute("role") || ""}`.trim().toLowerCase(); if (explicit) return explicit;
      const tag = node.tagName.toLowerCase(), type = `${node.getAttribute("type") || ""}`.toLowerCase();
      if (tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(type))) return "button";
      if (tag === "a" && node.hasAttribute("href")) return "link";
      if (tag === "textarea" || (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "image", "hidden", "file"].includes(type))) return "textbox";
      if (tag === "select") return node.multiple ? "listbox" : "combobox";
      if (tag === "input" && ["checkbox", "radio"].includes(type)) return type;
      if (node.isContentEditable || node.getAttribute("contenteditable") === "true") return "textbox";
      if (/^h[1-6]$/.test(tag)) return "heading";
      if (tag === "p") return "paragraph";
      return "";
    };
    const selected = (node) => {
      if (!node || !node.isConnected || !node.getClientRects().length) return false;
      const got = fp(node), sensitive = /(?:password|passcode|secret|token|api[_ -]?key|credit.?card|card.?number|cvc|cvv|otp|one.?time|verification.?code|security.?code|hidden|парол|секрет|токен|карт|код.?подтвержд)/i;
      const markers = `${got.type} ${got.name} ${node.getAttribute("autocomplete") || ""} ${node.id || ""} ${node.getAttribute("name") || ""}`;
      return !sensitive.test(markers) && got.tag === r.tag && got.type === (r.type || "") && roleOf(node) === r.role && got.name === r.name;
    };
    let matches = [];
    try { matches = [...document.querySelectorAll(r.handoverSelector || "")].filter(selected); } catch { }
    if (matches.length !== 1) matches = [...all].filter(selected);
    if (matches.length !== 1) return { error: "stale element ref: the owner-picked element is gone or ambiguous; take a new snapshot", code: "stale_ref" };
    return { selector: "*", index: [...all].indexOf(matches[0]) };
  }
  if (r.require_unique) {
    const unique = (x) => {
      if (!available(x) || !sameSelector(x)) return false;
      const got = fp(x);
      return got.tag === r.tag && got.type === (r.type || "")
        && got.role === (r.fingerprint?.role || r.role || got.role)
        && got.name === (r.fingerprint?.name ?? r.name);
    };
    const matches = []; const limit = Math.min(all.length, 10000);
    for (let i = 0; i < limit; i++) if (unique(all[i])) { matches.push(i); if (matches.length > 1) break; }
    if (matches.length !== 1) return { error: "stale element ref: the page changed and this target is gone or ambiguous; take a new snapshot", code: "stale_ref" };
    return { selector: "*", index: matches[0] };
  }
  if (same(e)) return { selector: r.selector || "*", index: r.index };
  if (!same(e) && r.fingerprint?.path_hash) {
    const matches = []; const limit = Math.min(all.length, 10000);
    for (let i = 0; i < limit; i++) if (same(all[i])) { matches.push(i); if (matches.length > 1) break; }
    if (!matches.length && (r.fingerprint?.name ?? r.name)) {
      const loose = (x) => {
        if (!available(x)) return false;
        const got = fp(x);
        return got.tag === r.tag && got.type === (r.type || "") && got.role === (r.fingerprint?.role || r.role || got.role)
          && got.name === (r.fingerprint?.name ?? r.name);
      };
      for (let i = 0; i < limit; i++) if (loose(all[i])) { matches.push(i); if (matches.length > 1) break; }
    }
    if (matches.length !== 1) return { error: "stale element ref: the page changed and this target is gone or ambiguous; take a new snapshot", code: "stale_ref" };
    return { selector: "*", index: matches[0] };
  }
  if (!same(e)) return { error: "stale element ref: the page changed; take a new snapshot", code: "stale_ref" };
  return { selector: r.selector || "*", index: r.index };
};
/** Messages currently shown in an open conversation. Generic ARIA/visible structure first, a small Gmail DOM adapter second. */
export const THREAD_MESSAGES = () => {
  const clean = (s, n = 5000) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, n);
  const visible = (e) => !!e && e.getClientRects().length > 0;
  const senderSelector = '[data-message-sender],[data-sender],[itemprop="sender"],[email],[data-hovercard-id]';
  const bodySelector = '[data-message-body],[role="document"],[data-testid*="message-body"],.message-body';
  const dateSelector = 'time,[data-message-date],[itemprop="dateSent"]';
  const candidates = [...document.querySelectorAll(`article,[role="article"],[role="listitem"],[data-message-id],[data-testid*="message"]`)]
    .filter((e) => visible(e) && (e.hasAttribute("aria-expanded") || e.querySelector(senderSelector) || e.querySelector(dateSelector) || e.querySelector(bodySelector)));
  let roots = candidates.filter((e) => !candidates.some((other) => other !== e && e.contains(other)));
  // Gmail's current UI has no stable ARIA message container: `.adn` holds one message; `.gD/.g3/.a3s` are its sender/date/body.
  if (/^(?:[^.]+\.)*mail\.google\.com$/i.test(location.hostname) && !roots.every((e) =>
    (e.querySelector(senderSelector) || e.querySelector(".gD")) && (e.querySelector(dateSelector) || e.querySelector(".g3[title],.gH [title]"))
      && (e.querySelector(bodySelector) || e.querySelector(".a3s") || e.getAttribute("aria-expanded") !== null))) {
    roots = [...document.querySelectorAll(".adn")].filter(visible);
  }
  const threadPart = `${location.hash || ""}`.replace(/^#/, "").split("/").filter(Boolean).at(-1) || null;
  const messages = [];
  for (const [message_index, root] of roots.slice(0, 30).entries()) {
    const gmail = root.matches(".adn");
    const first = (selector) => root.matches(selector) ? root : root.querySelector(selector);
    const sender = first(gmail ? '[email],.gD,[data-hovercard-id]' : senderSelector);
    const date = first(gmail ? 'time[title],.g3[title],.gH [title],time' : `${dateSelector},[title][data-message-date]`);
    const body = first(gmail ? ".a3s" : `${bodySelector},.a3s`);
    const expandedAttr = root.getAttribute("aria-expanded") ?? root.querySelector('[aria-expanded]')?.getAttribute("aria-expanded");
    const expanded = expandedAttr === "false" ? false : body ? visible(body) : gmail ? false : true;
    const fullBody = expanded && body ? `${body.innerText || body.textContent || ""}`.trim() : "";
    const limit = 5000, links = body && expanded ? [...body.querySelectorAll("a[href]")].slice(0, 30).map((a) => ({ href: a.href, text: clean(a.innerText || a.textContent, 200) })) : [];
    const dateShown = clean(date?.innerText || date?.textContent, 120), dateTitle = clean(date?.getAttribute("title"), 200);
    messages.push({ identity: { ...(threadPart ? { thread_id: threadPart } : {}), message_index }, expanded,
      sender: clean(sender?.getAttribute("email") || sender?.getAttribute("data-message-sender") || sender?.getAttribute("data-sender") || sender?.innerText || sender?.textContent, 200),
      date: dateShown, ...(dateTitle ? { date_title: dateTitle } : {}), body: fullBody.slice(0, limit), ...(fullBody.length > limit ? { truncated: true } : {}), links });
  }
  return { thread_id: threadPart, messages };
};
/** What a snapshot shows of a raw control (secret: never a ref, never a value — «••• (заполнено)» or filled: false). */
export function controlView(c) {
  if (c.secret) return c.filled ? { secret: true, filled: true, value: "••• (заполнено)" } : { secret: true, filled: false };
  const v = {};
  if ("checked" in c) v.checked = !!c.checked;
  if (typeof c.value === "string") v.value = c.value;
  if (c.selected) v.selected = c.selected;
  if (c.editable_text) v.editable_text = true;
  for (const key of ["maxlength", "minlength", "required", "aria_required", "aria_multiline", "value_length", "autocomplete", "autocomplete_attr"]) if (key in c) v[key] = c[key];
  if (c.combobox) {
    const selected = c.combobox.selected_option;
    v.combobox = { expanded: !!c.combobox.expanded, controls_id: c.combobox.controls_id || null,
      active_descendant: c.combobox.active_descendant || null, selected_option: selected ? { label: selected.label, value: selected.value, ...(selected.id ? { id: selected.id } : {}) } : null,
      ...(c.combobox.note ? { note: c.combobox.note } : {}),
      options: (c.combobox.options || []).map(({ label, value, id, selected, disabled, datalist }) => ({ label, value, ...(id ? { id } : {}), selected: !!selected, disabled: !!disabled, ...(datalist ? { datalist: true } : {}) })) };
  }
  return v;
}
/** fill/select readback (AW-47): value_set true/false (null when the element is gone), value_now when it differs. */
export function verdictOf(now, expect) {
  if (!now || now.gone) return { value_set: null, note: "the field is no longer on the page (the site re-rendered it): check with snapshot" };
  if (now.secret) return { value_set: null };
  if ("checked" in now) return { checked: now.checked };
  const current = `${now.value ?? ""}`, requested = `${expect ?? ""}`;
  const clean = (value) => `${value || ""}`.replace(/[\r\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();
  const ok = now.rich_text ? clean(current) === clean(requested) : current === requested || current.trim() === requested.trim();
  if (ok && now.rich_text && now.backing_value_matches === false) return { value_set: false, value_now: current.slice(0, 500), value_length: current.length,
    hint: "текст виден в редакторе, но связанное скрытое поле не обновилось; форма может отправить пустое сообщение" };
  return ok ? { value_set: true, value_length: current.length } : { value_set: false, value_now: current.slice(0, 500), value_length: current.length,
    ...(current.length < requested.length && requested.startsWith(current) ? { truncated: true } : {}),
    hint: "the field holds another value than was filled (the site reformatted or rejected it): check the snapshot and tell the owner" };
}
export const fieldView = (f) => f.secret ? { name: f.name, type: f.type, secret: true, filled: true, value: "••• (заполнено)" } : f;

/** Runs in the page: the current value of a ref's element after an action (fill verification); a secret one is never read. */
export const FIELD_VALUE = ({ selector, index, chunk = false, offset = 0, limit = 4000 }) => {
  const e = document.querySelectorAll(selector)[index];
  if (!e || !e.isConnected) return { gone: true };
  const type = (e.getAttribute("type") || "").toLowerCase();
  const autocomplete = e.getAttribute("autocomplete") || "";
  const name = e.getAttribute("name") || "", id = e.id || "", aria_label = e.getAttribute("aria-label") || "";
  const label = [...(e.labels || [])].map((item) => item.innerText || item.textContent || "").join(" ");
  const secret = type === "password" || /(?:^|\s)(?:cc-[a-z-]+|one-time-code|current-password|new-password)(?:\s|$)/i.test(autocomplete)
    || /(?:app[\s_-]*secret|client[\s_-]*secret|api[\s_-]*key|access[\s_-]*token|secret[\s_-]*(?:key|token)?)/i.test(`${name} ${id} ${aria_label} ${label}`);
  const editorRoot = (node) => {
    if (node?.tagName === "IFRAME") {
      try { const doc = node.contentDocument, body = doc?.body; return body ? (doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') || (body.isContentEditable || doc.designMode === "on" ? body : null)) : null; }
      catch { return null; }
    }
    return !node?.matches?.("input,textarea") && (node?.isContentEditable || (node?.hasAttribute?.("contenteditable") && node.getAttribute("contenteditable") !== "false") || (node?.getAttribute("role") || "").toLowerCase() === "textbox" || (node?.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && node.isContentEditable)) ? node : null;
  };
  const richEditor = editorRoot(e);
  const normalizeText = (value) => `${value || ""}`.replace(/[\r\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();
  const backingTextarea = () => {
    const host = e.tagName === "IFRAME" ? e : richEditor;
    let region = host;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== host);
      if (!fields.length) continue;
      const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
      return fields.sort((a, b) => distance(host, a) - distance(host, b))[0];
    }
    return null;
  };
  const richValue = () => {
    if (!richEditor) return null;
    const value = `${richEditor.innerText ?? richEditor.textContent ?? ""}`.replace(/\r/g, "").replace(/[\t ]+/g, " ").trim();
    const backing = backingTextarea();
    let backingText = backing?.value ?? "";
    if (/^\s*</.test(backingText)) { const doc = e.ownerDocument || document; const parsed = new (doc.defaultView || window).DOMParser().parseFromString(backingText, "text/html").body; backingText = parsed.innerText ?? parsed.textContent ?? ""; }
    return { value, rich_text: true, ...(backing ? { backing_value_matches: normalizeText(backingText) === normalizeText(value), backing_value_length: `${backing.value || ""}`.length } : {}) };
  };
  const comboState = () => {
    const wrapperRE = /(?:select2|choices|react[-_]?select|tom[-_]?select|chosen|autocomplete|combobox)/i;
    const clean = (s, n = 200) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, n);
    const role = (x) => (x?.getAttribute("role") || "").toLowerCase();
    let wrapper = e.parentElement, matchedWrapper = null;
    for (let depth = 0; wrapper && wrapper !== document.body && depth < 5; depth++, wrapper = wrapper.parentElement)
      if (wrapper.matches?.("select-component") || wrapperRE.test(`${wrapper.className || ""} ${wrapper.getAttribute("data-testid") || ""}`) || wrapper.getAttribute("role") === "group") { matchedWrapper = wrapper; break; }
    wrapper = matchedWrapper || e.parentElement;
    let toggle = null, parent = e.parentElement;
    for (let depth = 0; parent && parent !== document.body && depth < 5 && !toggle; depth++, parent = parent.parentElement)
      toggle = [...parent.querySelectorAll('button,[role="button"],[role="combobox"],[aria-haspopup],[aria-expanded]')].find((x) => x !== e && x.getClientRects().length
        && /listbox|true|false/i.test(`${x.getAttribute("aria-haspopup") || ""} ${x.getAttribute("aria-expanded") || ""} ${x.getAttribute("aria-controls") || ""} ${x.getAttribute("aria-owns") || ""}`)) || null;
    const marked = role(e) === "combobox" || ["aria-autocomplete", "aria-controls", "aria-owns", "list", "aria-expanded"].some((a) => e.hasAttribute(a))
      || !!toggle || wrapper?.tagName?.toLowerCase() === "select-component" || wrapperRE.test(`${wrapper?.className || ""} ${wrapper?.getAttribute("data-testid") || ""}`);
    if (!marked) return null;
    const ids = `${e.getAttribute("aria-controls") || ""} ${e.getAttribute("aria-owns") || ""} ${toggle?.getAttribute("aria-controls") || ""} ${toggle?.getAttribute("aria-owns") || ""} ${e.getAttribute("aria-activedescendant") || ""} ${toggle?.getAttribute("aria-activedescendant") || ""}`.trim().split(/\s+/).filter(Boolean);
    const popupSelector = '[role="listbox"],ul,[class*="dropdown"],[class*="select"],[class*="vs__dropdown"]';
    const optionSelector = '[role="option"],option,li,.dropdown-item,.select-option,.vs__dropdown-option,[data-option],[data-id],[data-value]';
    const roots = [], addRoot = (root) => { if (root && !roots.includes(root)) roots.push(root); };
    const globalCue = (e.getAttribute("aria-expanded") || toggle?.getAttribute("aria-expanded") || "").toLowerCase() === "true"
      || document.activeElement === e || document.activeElement === toggle;
    for (const id of ids) {
      const target = document.getElementById(id);
      if (target) addRoot(target.matches?.('[role="option"]') ? target.closest(popupSelector) || target.parentElement || target : target);
    }
    const addOptionsParent = (option) => addRoot(option.closest(popupSelector) || option);
    if (globalCue) {
      for (const listbox of document.querySelectorAll('[role="listbox"]')) if (listbox.getClientRects().length) addRoot(listbox);
      for (const option of document.querySelectorAll('[role="option"]')) if (option.getClientRects().length) addOptionsParent(option);
    }
    const widget = wrapper || e.parentElement;
    for (const popup of widget?.querySelectorAll?.(popupSelector) || [])
      if (popup !== e && popup !== toggle && popup.tagName !== "SELECT" && popup.getClientRects().length) addRoot(popup);
    const choices = roots.flatMap((root) => root.matches?.(optionSelector) ? [root] : [...root.querySelectorAll(optionSelector)]);
    let region = wrapper || e.parentElement, backing = null, candidates = [];
    for (let depth = 0; region && region !== document.body && depth < 5; depth++, region = region.parentElement) {
      candidates = [...region.querySelectorAll('select,input[type="hidden"]')].filter((x) => x !== e);
      if (candidates.length) break;
    }
    if (candidates.length) {
      const distance = (a, b) => {
        const path = new Map(); let node = a, d = 0; while (node) { path.set(node, d++); node = node.parentElement; }
        node = b; d = 0; while (node && !path.has(node)) { d++; node = node.parentElement; }
        return node ? d + path.get(node) : 999;
      };
      backing = candidates.map((x) => {
        const sameName = !!e.name && x.name === e.name;
        const links = [e.id, e.name, e.getAttribute("data-value-for"), e.getAttribute("aria-controls")].filter(Boolean);
        const linked = links.includes(x.id) || links.includes(x.getAttribute("data-for")) || links.includes(x.getAttribute("data-input"));
        // the only hidden input inside the widget's own element (Vue <select-component> keeps snippet_id there, unlinked) is
        // its own too; a hidden input of a neighbouring field never is (review 27.10)
        const own = !!matchedWrapper?.contains(x) && matchedWrapper.querySelectorAll('input[type="hidden"]').length === 1;
        if (x.tagName === "INPUT" && (x.type || x.getAttribute("type")) === "hidden" && !linked && !sameName && !own) return null;
        return { x, score: (linked ? 100 : 0) + (sameName ? 50 : 0) + (own ? 40 : 0) + (x.tagName === "SELECT" ? 5 : 0) - distance(e, x) };
      }).filter(Boolean).sort((a, b) => b.score - a.score)[0]?.x || null;
    }
    const selectedValue = backing ? `${backing.value ?? ""}` : "";
    const toggleText = toggle ? clean(toggle.innerText || toggle.textContent, 200) : "";
    const usableToggleText = toggleText && !/^(?:please select|select(?: an? option)?|choose(?: an? option)?|--+|выберите|оберіть)$/i.test(toggleText)
      && !/^[⌄▼▾▿∨×+]+$/u.test(toggleText) ? toggleText : "";
    const selectedDom = selectedValue ? choices.find((x) => [x.getAttribute("data-value"), x.getAttribute("data-id"), x.value, x.getAttribute("value")]
      .filter((v) => v !== null && v !== "").includes(selectedValue)) : choices.find((x) => x.getAttribute("aria-selected") === "true" || x.getAttribute("data-selected") === "true"
        || x.selected === true || /(?:^|[-_\s])(selected|active)(?:$|[-_\s])/i.test(`${x.className || ""}`));
    let selected_option = null;
    if (selectedValue) {
      const native = backing?.tagName === "SELECT" ? [...backing.options].find((x) => x.selected && x.value === selectedValue) : null;
      const label = clean(native?.label || native?.text || selectedDom?.getAttribute("aria-label") || selectedDom?.innerText || selectedDom?.textContent || usableToggleText || selectedValue);
      const dataId = selectedDom?.getAttribute("data-id") || "", id = dataId || selectedDom?.id || (backing?.tagName === "INPUT" && /(?:^|[_-])id$/i.test(backing.name || "") ? selectedValue : "");
      selected_option = { label, value: selectedValue, ...(id ? { id } : {}) };
    } else if (selectedDom) {
      const label = clean(selectedDom.getAttribute("aria-label") || selectedDom.innerText || selectedDom.textContent || selectedDom.value);
      const dataId = selectedDom.getAttribute("data-id") || "", value = `${selectedDom.getAttribute("data-value") || dataId || selectedDom.value || selectedDom.getAttribute("value") || label}`;
      const id = dataId || selectedDom.id || "";
      selected_option = { label, value, ...(id ? { id } : {}) };
    }
    if (!selected_option && !selectedValue && toggle) {
      if (usableToggleText) {
        const id = toggle.getAttribute("data-id") || "", value = toggle.getAttribute("data-value") || id || toggleText;
        selected_option = { label: usableToggleText, value, ...(id ? { id } : {}) };
      }
    }
    if (!selected_option && !selectedValue && e.tagName !== "INPUT") {
      const shown = clean(e.innerText || e.textContent, 200);
      if (shown && !/^(?:please select|select(?: an? option)?|choose(?: an? option)?|--+|выберите|оберіть)$/i.test(shown)) {
        const id = e.getAttribute("data-id") || "", value = e.getAttribute("data-value") || id || shown;
        selected_option = { label: shown, value, ...(id ? { id } : {}) };
      }
    }
    return { selected_option, ...(!selected_option && `${e.value || ""}` ? { note: "typed text is not a selection" } : {}) };
  };
  // the fill/select check (chunk false) keeps its old answers — {secret}, {checked}, {value} of any control, a select too;
  // only the MCP action field_value (chunk true) is limited to text and refuses secret fields with a code
  if (!chunk) {
    if (secret) return { secret: true };
    if (e.tagName === "INPUT" && (type === "checkbox" || type === "radio")) return { checked: !!e.checked };
    const rich = richValue(); if (rich) return { ...rich, ...(comboState() || {}) };
    const value = e.isContentEditable && !("value" in e) ? (e.innerText || "").replace(/\n$/, "") : `${e.value ?? ""}`;
    return { value, ...(comboState() || {}) };
  }
  if (secret) return { error: "field_value is not available for password, card, one-time-code or token fields", code: "secret_field_refused" };
  const textInput = e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(?:button|submit|reset|image|checkbox|radio|hidden|file|password)$/i.test(type)) || !!richEditor;
  if (!textInput) return { error: "field_value requires a text input, textarea or textbox", code: "not_text_field" };
  const rich = richValue(), value = rich?.value ?? `${e.value ?? ""}`;
  const start = Number.isSafeInteger(Number(offset)) ? Math.max(0, Number(offset)) : 0;
  const size = Number.isSafeInteger(Number(limit)) ? Math.min(20000, Math.max(1, Number(limit))) : 4000;
  const end = start + size;
  return { ...(rich || {}), value: value.slice(start, end), offset: start, next_offset: end < value.length ? end : null, length: value.length,
    maxlength: e.maxLength >= 0 ? e.maxLength : null, type, name, id, label, aria_label, autocomplete_attr: autocomplete, ...(comboState() || {}) };
};

/** Select a visible custom option by pointer events; native datalist choices are applied through their owning input. */
export const COMBO_OPTION_CLICK = ({ selector, index, list_id, value, id = "", label = "", option = false, refuse_panel = false }) => {
  if (refuse_panel && /(?:^|\.)kra\.name\.?$/i.test(location.hostname)) return { error: "the page turned into the kra.name panel before the action; take a new snapshot", code: "approval_state_changed" };
  if (list_id && document.getElementById(list_id)?.tagName === "DATALIST") {
    const input = document.querySelectorAll(selector)[index];
    if (!input || !input.isConnected || !input.getClientRects().length || input.tagName !== "INPUT" || input.getAttribute("list") !== list_id)
      return { error: "stale datalist option ref; take a new snapshot", code: "stale_ref" };
    const list = document.getElementById(list_id), datalistOption = [...list.querySelectorAll("option")].find((x) => x.value === value);
    if (!datalistOption) return { error: "datalist option is no longer available; take a new snapshot", code: "stale_ref" };
    if (datalistOption.disabled || datalistOption.getAttribute("aria-disabled") === "true") return { error: "that option is disabled", code: "invalid" };
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, datalistOption.value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: datalistOption.value }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: datalistOption.value, label: (datalistOption.label || datalistOption.text || "").trim().slice(0, 200) };
  }
  const target = document.querySelectorAll(selector || "*")[index];
  if (!option || !target || !target.isConnected || !target.getClientRects().length)
    return { error: "stale combobox option ref; take a new snapshot", code: "stale_ref" };
  const clean = (s) => `${s || ""}`.replace(/\s+/g, " ").trim().slice(0, 200);
  const actualLabel = clean(target.getAttribute("aria-label") || target.innerText || target.textContent || target.value);
  const actualId = target.getAttribute("data-id") || target.id || "";
  const actualValue = `${target.getAttribute("data-value") ?? (target.getAttribute("data-id") || target.getAttribute("value") || target.value || actualLabel)}`;
  if ((id && id !== actualId && id !== actualValue) || (value && value !== actualValue && value !== actualId && clean(value) !== actualLabel))
    return { error: "combobox option changed; take a new snapshot", code: "stale_ref" };
  if (target.disabled || target.getAttribute("aria-disabled") === "true") return { error: "that option is disabled", code: "invalid" };
  const rect = target.getBoundingClientRect?.() || { left: 0, top: 0, width: 0, height: 0 };
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  const pointer = typeof PointerEvent === "function" ? PointerEvent : MouseEvent;
  const send = (type, bubbles = true) => target.dispatchEvent(new pointer(type, { bubbles, cancelable: true, composed: true,
    clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons: /down$/.test(type) ? 1 : 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  send("pointerover"); send("pointerenter", false); send("mouseover"); send("mouseenter", false);
  send("pointerdown"); send("mousedown"); send("pointerup"); send("mouseup"); send("click");
  return { ok: true, value: actualValue, label: actualLabel, ...(actualId ? { id: actualId } : {}) };
};
/**
 * What the document is now. In the owner's browser (no response object) also the navigation's HTTP status from the
 * Navigation Timing entry (Chrome 109+, else null) and a sign of an anti-bot browser check on the page itself.
 */
export const DOC_LOOK = () => {
  const nav = performance.getEntriesByType?.("navigation")?.[0];
  const check = !!document.querySelector("script[src*='awswaf'], script[src*='/cdn-cgi/challenge-platform/'], #challenge-form, #cf-challenge-running, #challenge-running")
    || /^(just a moment|один момент|attention required)/i.test(document.title || "");
  return { ready: document.readyState, text: (document.body?.innerText || "").trim().length, title: document.title || "", status: nav?.responseStatus || null, check };
};
/**
 * What a navigation gave (AW-34/35): {} for a page with text and a 2xx/3xx status; else page blocked / challenge / http_error / empty
 * with a hint. where: "server" (the hints point to the owner's browser) or "client" (already there).
 */
/** #AW-96: the site's own error page («Something went wrong», «Page couldn't load») is shown with 200 and some text — not a result. */
export const SITE_ERROR_PAGE = /something went wrong|page couldn.t load|this page isn.t available|sorry, this page isn.t available|content isn.t available right now|произошла ошибка|страница недоступна|не удалось загрузить страницу/i;
export function pageVerdict({ status = null, check = false, doc = null, where = "server" }) {
  if (doc?.head && doc.text < 800 && SITE_ERROR_PAGE.test(doc.head)) return { page: "site_error", http_status: status, text_length: doc.text,
    hint: "the site showed its own error page («" + doc.head.split("\n")[0].slice(0, 80) + "»), not the results: this is not «0 results» — wait and navigate again, or check that the account is signed in there" };
  const empty = !!doc && doc.text === 0 && !doc.title;
  if (!empty && status === 202) return {};
  if (!(status >= 400) && !empty) return {};
  const blocked = [401, 403, 407, 429, 451, 503].includes(status) || (empty && [202, 204].includes(status));
  const client = where === "client";
  if (check && empty) return { page: "challenge", http_status: status, ready_state: doc?.ready ?? null, text_length: 0,
    hint: client ? "the site's anti-bot browser check did not finish in time in the owner's browser: wait a few seconds and navigate again; if it asks for a captcha, the owner solves it himself in that tab — never you"
      : "the site's anti-bot browser check did not finish in time: this is not a final refusal — wait a few seconds and navigate again; if it repeats, the check does not accept the server's browser: read the page in the client's browser" };
  return { page: blocked ? "blocked" : status >= 400 ? "http_error" : "empty", http_status: status, ready_state: doc?.ready ?? null, text_length: doc?.text ?? null,
    hint: blocked ? (client ? "the site did not let the owner's browser in either (a refusal, a limit or a sign-in): do not treat the page as read; tell the owner, or report it with request_feature if it keeps happening"
      : "the site did not let this browser in (an anti-bot answer to the server's address is common): do not treat the page as read; try later, read it in the client's browser, or report it with request_feature if it keeps happening")
      : status >= 400 ? `the site answered HTTP ${status}: the page is not there` : "the page has no text: it may still be loading (wait, then read again) or the site gave an empty answer; check with screenshot" };
}
