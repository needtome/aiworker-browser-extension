// Functions that run inside the page (ADR 098): the same code for both page drivers. The node hands them to Playwright's
// page.evaluate / locator.evaluate, the browser extension to scripting.executeScript({ func, args }) — they are bundled into
// the extension, never sent by the server (Chrome Web Store and AMO forbid remote code; the program is data).
//
// Each one is self-contained: no closures, no imports, no names from this module — both runtimes serialize the function's
// source and run it in the page. One argument, plain data (structured-cloneable) in and out. Functions named …El take the
// element first: the driver resolves the selector (Playwright locators read CSS, //xpath and xpath=…; the extension CSS and
// XPath) and calls them with the first match. Password, one-time-code and hidden-field values are never returned; the
// diagnostic snapshot can reveal only whether a visible secret field is filled.

/** The page as the author model sees it: visible controls with stable selectors, repeated cards, no typed values. */
export function snapshotInPage(options = {}) {
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.display !== "none"; };
  // Delivery diagnostics are deliberately smaller than author snapshots: no DOM, links or field values.
  if (options?.diagnostic === true) {
    const values = [...document.querySelectorAll('input,textarea,select,[contenteditable],[role="textbox"]')]
      .map((el) => `${el.value ?? el.textContent ?? ""}`.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    const clean = (value) => {
      let text = `${value || ""}`;
      for (const typed of values) text = text.split(typed).join('[redacted]');
      return text.replace(/https?:\/\/[^\s<>]+/g, (url) => { try { const u = new URL(url); return u.origin + u.pathname; } catch { return '[url]'; } })
        .replace(/(?:password|passcode|token|secret|api[_ -]?key|cookie|csrf|session|authorization|пароль|токен|ключ)\s*[:=]\s*[^ ,;]+/giu, '[redacted]')
        .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]').replace(/\s+/g, ' ').trim();
    };
    const texts = [], walker = document.createTreeWalker(document.body || document.documentElement, 4);
    while (walker.nextNode() && texts.join(' ').length < 4000) {
      const el = walker.currentNode.parentElement;
      if (!el || el.closest('script,style,noscript,template,input,textarea,select,iframe,[contenteditable],[role="textbox"],[hidden],[aria-hidden="true"]')) continue;
      let shown = true;
      for (let node = el; node; node = node.parentElement) if (!visible(node)) { shown = false; break; }
      if (shown) texts.push(walker.currentNode.textContent || '');
    }
    const formFields = [...document.querySelectorAll('input:not([type="hidden"]),textarea,select,[role="textbox"],[contenteditable="true"]')]
      .filter((el) => visible(el) && !el.parentElement?.closest('[contenteditable="true"],[role="textbox"]'))
      .slice(0, 12).map((el) => {
        const type = `${el.type || ""}`.toLowerCase();
        const labels = [el.getAttribute("aria-label"), ...Array.from(el.labels || [], (label) => label.innerText || label.textContent || ""),
          el.closest?.("label")?.innerText || el.closest?.("label")?.textContent || "", el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name")];
        const label = clean(labels.find((item) => `${item || ""}`.trim()) || "Поле формы").slice(0, 80) || "Поле формы";
        const masked = type === "password" || /password|passcode|secret|token|api[_ -]?key|cookie|csrf|session|authorization|otp|one[\s_-]*time|verification|auth(?:entication)?[\s_-]*code|security[\s_-]*code|\bpin\b|card|credit|cvv|cvc|\bpan\b|парол|токен|однораз|код подтверж|карт(?:а|ки)/i.test(`${type} ${el.getAttribute("autocomplete") || ""} ${el.name || ""} ${label}`);
        const filled = type === "checkbox" || type === "radio" ? !!el.checked
          : type === "file" ? !!el.files?.length : `${el.value ?? el.textContent ?? ""}`.trim() !== "";
        return { label, filled, ...(masked ? { masked: true } : {}) };
      });
    const visibleText = clean(texts.join(" ")).slice(0, 4000);
    const statusMatch = visibleText.match(/(?:Status|Статус|Стан)\s*[·:]?\s*\d+\/\d+(?:\s*[·:]?\s*(?:Reservation|Резерв(?:ирование|ування)?))?(?:\s*[·:]?\s*(?:In progress|В работе|В роботі))?/i);
    const statusExcerpt = statusMatch?.[0].replace(/\s*[·:]\s*/g, " · ").replace(/\s+/g, " ").trim().slice(0, 280) || "";
    const u = new URL(location.href);
    return { url: u.origin + u.pathname, title: clean(document.title).slice(0, 100), form_fields: formFields,
      ...(statusExcerpt ? { status_excerpt: statusExcerpt } : {}), visible_excerpt: visibleText.slice(0, 280) };
  }
  const editorRoot = (frame) => {
    if (frame?.tagName !== "IFRAME") return null;
    try {
      const doc = frame.contentDocument, body = doc?.body;
      if (!body) return null;
      const editor = doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce')
        || (body.isContentEditable || doc.designMode === "on" ? body : null);
      return editor;
    } catch { return null; }
  };
  const editable = (el) => !!el && (el.isContentEditable || (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") || el.getAttribute("role") === "textbox"
    || (el.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && el.isContentEditable) || !!editorRoot(el));
  const labelsFor = (el) => {
    const out = [];
    if (el.labels) for (const label of el.labels) out.push(label.innerText || label.textContent || "");
    if (el.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === el.id) out.push(label.innerText || label.textContent || "");
    const wrapping = el.closest?.("label"); if (wrapping) out.push(wrapping.innerText || wrapping.textContent || "");
    const labelledBy = `${el.getAttribute("aria-labelledby") || ""}`.trim();
    if (labelledBy) for (const id of labelledBy.split(/\s+/)) { const node = document.getElementById(id); if (node) out.push(node.innerText || node.textContent || ""); }
    return out;
  };
  const editorName = (el) => {
    const direct = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), ...labelsFor(el)]
      .map((x) => `${x || ""}`.replace(/\s+/g, " ").trim()).find(Boolean);
    if (direct) return direct;
    let region = el;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== el);
      if (fields.length) {
        const field = fields.sort((a, b) => {
          const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
          return distance(el, a) - distance(el, b);
        })[0];
        const label = [field.getAttribute("aria-label"), field.getAttribute("placeholder"), ...labelsFor(field)]
          .map((x) => `${x || ""}`.replace(/\s+/g, " ").trim()).find(Boolean);
        if (label) return label;
      }
    }
    return [el.getAttribute("title"), el.getAttribute("name")].map((x) => `${x || ""}`.replace(/\s+/g, " ").trim()).find(Boolean) || "";
  };
  const okClass = (c) => /^[A-Za-z_-][\w-]{1,40}$/.test(c) && !/\d{3,}/.test(c);
  const sel = (el) => {
    if (el.id && /^[A-Za-z][\w-]{1,40}$/.test(el.id) && !/\d{4,}/.test(el.id)) return `#${CSS.escape(el.id)}`;
    for (const a of ["data-testid", "data-test", "data-qa", "name", "aria-label", "placeholder"]) {
      const v = el.getAttribute(a);
      if (v && v.length < 60) { const s = `${el.tagName.toLowerCase()}[${a}="${CSS.escape(v)}"]`; if (document.querySelectorAll(s).length === 1) return s; }
    }
    const parts = []; let e = el;
    while (e && e.nodeType === 1 && parts.length < 5) {
      let p = e.tagName.toLowerCase();
      const cls = [...e.classList].filter(okClass).slice(0, 2);
      if (cls.length) p += "." + cls.map((c) => CSS.escape(c)).join(".");
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [];
      if (!cls.length && same.length > 1) p += `:nth-of-type(${same.indexOf(e) + 1})`;
      parts.unshift(p);
      const s = parts.join(" > ");
      if (document.querySelectorAll(s).length === 1) return s;
      e = e.parentElement;
    }
    return parts.join(" > ");
  };
  // an open dialog (a site's «Создать публикацию», a cookie or login window) comes first: sites add it at the end of the
  // page, past the 140 elements and 6000 characters a snapshot keeps (20.10.2026: Facebook's composer was never seen)
  const dialogs = [...document.querySelectorAll("[role=dialog],[aria-modal=true],dialog[open]")].filter(visible);
  const dialog = dialogs[dialogs.length - 1] || null;
  const CTRL = "a[href],button,input,textarea,select,iframe,[role=button],[contenteditable],[role=textbox],.ProseMirror,.ql-editor,.ck-editor__editable";
  const pick = [...new Set([...(dialog ? dialog.querySelectorAll(CTRL) : []), ...document.querySelectorAll(CTRL)])];
  const els = pick.filter((el) => visible(el) && (el.tagName !== "IFRAME" || editable(el)) && (el.tagName === "IFRAME" || !el.parentElement?.closest('[contenteditable="true"],[role="textbox"]'))).slice(0, 140).map((el) => ({
    // never what is typed in a field (passwords, codes, personal data): only captions of buttons
    tag: el.tagName.toLowerCase(), sel: sel(el), text: (editable(el) ? editorName(el) || el.getAttribute("placeholder") || "" : (el.innerText || (/^(submit|button|reset)$/i.test(el.type || "") ? el.value : "") || el.getAttribute("aria-label") || "")).trim().replace(/\s+/g, " ").slice(0, 80),
    ...(editable(el) ? { role: "textbox", name: editorName(el) || el.getAttribute("aria-label") || el.getAttribute("title") || "Editable text field", editable: true,
      ...(el.getAttribute("aria-multiline") === "true" ? { multiline: true } : {}) } : {}),
    href: el.href ? `${el.href}`.slice(0, 160) : undefined, type: el.type || undefined, name: (editable(el) ? editorName(el) || el.name : el.name) || undefined, placeholder: el.placeholder || undefined,
  }));
  const safeText = (value) => `${value || ""}`.replace(/\s+/g, " ").trim()
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted]")
    .replace(/(?<!\d)(?:\+?\d[\s().-]*){8,15}(?!\d)/gu, "[redacted]")
    .replace(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "[redacted]")
    .replace(/\b(password|passcode|token|secret|api[_ -]?key|cookie|csrf|session|authorization|пароль|токен|ключ)\b\s*[:=]\s*[^ ,;]+/giu, "$1: [redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]");
  const formFields = options?.includeValues === true ? [...document.querySelectorAll('input:not([type="hidden"]),textarea,select,[role="textbox"],[contenteditable="true"]')]
    .filter((el) => visible(el) && (el.tagName !== "IFRAME" || editable(el))
      && !el.parentElement?.closest('[contenteditable="true"],[role="textbox"]'))
    .slice(0, 16).map((el) => {
      const type = `${el.type || ""}`.toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return null;
      const label = safeText([el.getAttribute("aria-label"), ...labelsFor(el), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name")].find((x) => `${x || ""}`.trim()) || "Поле формы").slice(0, 80);
      const sensitive = type === "password" || /password|passcode|secret|token|api[_ -]?key|cookie|csrf|session|authorization|otp|one[\s_-]*time|verification|auth(?:entication)?[\s_-]*code|security[\s_-]*code|\bpin\b|card|credit|cvv|cvc|pan|парол|токен|однораз|код подтверж|карт(?:а|ки)/i.test(`${type} ${el.getAttribute("autocomplete") || ""} ${el.name || ""} ${label}`);
      let filled = false, value = "";
      if (type === "checkbox" || type === "radio") filled = !!el.checked;
      else if (type === "file") filled = !!el.files?.length;
      else if (sensitive) filled = !!el.value;
      else {
        value = `${el.value ?? (el.isContentEditable ? el.innerText || el.textContent : "") ?? ""}`.trim();
        filled = value !== "";
      }
      return { label: label || "Поле формы", filled, ...(sensitive ? { masked: true } : (filled ? { value: safeText(value).slice(0, 200) } : {})) };
    }).filter(Boolean) : [];
  // repeated blocks (cards of a list): the same tag+class signature at least three times, each with text and a link
  const sigs = new Map();
  for (const a of document.querySelectorAll("a[href]")) {
    let e = a.parentElement;
    for (let d = 0; e && d < 6; d += 1, e = e.parentElement) {
      const cls = [...e.classList].filter(okClass).slice(0, 2);
      if (!cls.length) continue;
      const s = `${e.tagName.toLowerCase()}.${cls.map((c) => CSS.escape(c)).join(".")}`;
      const n = document.querySelectorAll(s).length;
      if (n >= 3 && n <= 200 && (e.innerText || "").trim().length > 30) { sigs.set(s, n); break; }
    }
  }
  const lists = [...sigs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([s, n]) => ({
    item: s, count: n, samples: [...document.querySelectorAll(s)].slice(0, 2).map((c) => ({ html: c.outerHTML.replace(/\s+/g, " ").slice(0, 900), text: (c.innerText || "").trim().replace(/\s+/g, " ").slice(0, 300), links: [...c.querySelectorAll("a[href]")].slice(0, 3).map((l) => ({ sel: [...l.classList].filter(okClass).slice(0, 2).map((x) => "." + x).join("") || "a", text: (l.innerText || "").trim().slice(0, 60) })) })),
  }));
  // password fields are never described beyond their presence: the model gets no values
  const bodyText = document.body?.innerText ?? document.body?.textContent ?? "";
  const text = `${dialog ? `[открыто окно]\n${(dialog.innerText || "").trim()}\n[/окно]\n\n` : ""}${bodyText}`;
  const lines = `${bodyText}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let statusAt = lines.findIndex((line) => /^(status|статус|стан)$/i.test(line));
  if (statusAt < 0) statusAt = lines.findIndex((line) => /^(in progress|в работе|в роботі|reservation|резерв(?:ирование|ування)?)$/i.test(line));
  let statusExcerpt = statusAt < 0 ? "" : safeText(lines.slice(Math.max(0, statusAt - (statusAt > 0 && /^(in progress|в работе|в роботі|reservation|резерв(?:ирование|ування)?)$/i.test(lines[statusAt]) ? 2 : 0)), statusAt + 5).join(" · ")).slice(0, 320);
  if (!statusExcerpt) {
    const match = safeText(bodyText).match(/(?:Status|Статус|Стан)\s*\d+\/\d+\s*(?:Reservation|Резерв(?:ирование|ування)?)?\s*(?:In progress|В работе|В роботі)/i);
    if (match) statusExcerpt = match[0].replace(/^(Status|Статус|Стан)\s*/i, "$1 · ").replace(/(\d+\/\d+)\s*/i, "$1 · ").replace(/(Reservation|Резерв(?:ирование|ування)?)\s*/i, "$1 · ").slice(0, 320);
  }
  return { url: location.href, title: document.title, text: text.replace(/\n{3,}/g, "\n\n").slice(0, 6000), elements: els, lists,
    ...(options?.includeValues === true ? { form_fields: formFields, status_excerpt: statusExcerpt } : {}),
    ...(dialog ? { dialog: true } : {}), has_password_field: !!document.querySelector("input[type=password]") };
}

/** The length of the page's text: how long a human would look at it after it opened. */
export function textLengthInPage() { return (document.body?.innerText || "").length; }

/** The title and the text of the page: the condition «текст страницы». */
export function pageTextInPage() { return `${document.title}\n${document.body?.innerText || ""}`; }

export function userAgentInPage() { return navigator.userAgent; }

/** Resolve a reviewed semantic selector to one unique, visible element in the current document. */
export function semanticSelectorInPage(binding) {
  const clean = (value) => `${value || ""}`.replace(/\s+/g, " ").trim();
  const norm = (value) => clean(value).toLocaleLowerCase();
  const allowed = new Set(["label", "placeholder", "aria-label", "button", "role", "name"]);
  const by = `${binding?.by || ""}`;
  const variants = Array.isArray(binding?.any) ? binding.any.map(clean).filter(Boolean).slice(0, 12) : [];
  if (!allowed.has(by) || !variants.length) return { error: "неверное описание семантического селектора", code: "BAD_BINDING" };
  const roleWant = Array.isArray(binding.role) ? binding.role.map(norm).filter(Boolean) : (binding.role ? [norm(binding.role)] : []);
  if (by === "role" && !roleWant.length) return { error: "для семантического селектора role нужно указать роль", code: "BAD_BINDING" };
  const visible = (el) => {
    if (!el?.isConnected || el.disabled || el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect(); const style = getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.display !== "none";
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
  const richEditable = (el) => !!el && !el.matches?.("input,textarea") && (el.isContentEditable || (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false") || el.getAttribute("role") === "textbox"
    || (el.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && el.isContentEditable) || !!editorRoot(el));
  const nearestTextarea = (el) => {
    let region = el;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== el);
      if (!fields.length) continue;
      const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
      return fields.sort((a, b) => distance(el, a) - distance(el, b))[0];
    }
    return null;
  };
  const roleOf = (el) => {
    const explicit = clean(el.getAttribute("role")).toLowerCase(); if (explicit) return explicit;
    const tag = el.tagName.toLowerCase(), type = `${el.getAttribute("type") || ""}`.toLowerCase();
    if (tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(type))) return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "textarea" || (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "image", "hidden", "file"].includes(type))) return "textbox";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "input" && type === "checkbox") return "checkbox";
    if (tag === "input" && type === "radio") return "radio";
    if (richEditable(el)) return "textbox";
    return "";
  };
  const labelsFor = (el) => {
    const out = [];
    if (el.labels) for (const label of el.labels) out.push(label.innerText || label.textContent || "");
    if (el.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === el.id) out.push(label.innerText || label.textContent || "");
    const wrapping = el.closest("label"); if (wrapping) out.push(wrapping.innerText || wrapping.textContent || "");
    const labelledBy = clean(el.getAttribute("aria-labelledby"));
    if (labelledBy) for (const id of labelledBy.split(/\s+/)) { const node = document.getElementById(id); if (node) out.push(node.innerText || node.textContent || ""); }
    if (richEditable(el)) {
      const backing = nearestTextarea(el);
      if (backing && backing !== el) {
        if (backing.labels) for (const label of backing.labels) out.push(label.innerText || label.textContent || "");
        if (backing.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === backing.id) out.push(label.innerText || label.textContent || "");
        const wrapper = backing.closest("label"); if (wrapper) out.push(wrapper.innerText || wrapper.textContent || "");
        const ids = clean(backing.getAttribute("aria-labelledby"));
        if (ids) for (const id of ids.split(/\s+/)) { const node = document.getElementById(id); if (node) out.push(node.innerText || node.textContent || ""); }
      }
    }
    return [...new Set(out.map(clean).filter(Boolean))];
  };
  const buttonName = (el) => clean(el.innerText || el.textContent || (el.matches("input[type=button],input[type=submit],input[type=reset]") ? el.value : "") || el.getAttribute("aria-label") || "");
  const accessibleNames = (el) => {
    const backing = richEditable(el) ? nearestTextarea(el) : null;
    return [...labelsFor(el), clean(el.getAttribute("aria-label")), clean(backing?.getAttribute("aria-label")), clean(el.getAttribute("placeholder")), clean(backing?.getAttribute("placeholder")),
      buttonName(el), clean(el.getAttribute("title")), richEditable(el) ? clean(el.getAttribute("name") || backing?.getAttribute("name")) : ""].filter(Boolean);
  };
  const candidates = [...document.querySelectorAll('input,textarea,select,button,a[href],[role],[contenteditable],.ProseMirror,.ql-editor,.ck-editor__editable,iframe,[tabindex]')]
    .filter((el) => visible(el) && (el.tagName !== "IFRAME" || !!editorRoot(el))
      && !el.parentElement?.closest('[contenteditable="true"],[contenteditable=""],[role="textbox"]'));
  const matches = [];
  for (const el of candidates) {
    if (by === "role" && !roleWant.includes(roleOf(el))) continue;
    // a «button» on many sites is a link styled as one (Freelancehunt's «Сделать ставку», #AW-155): links count, real buttons win ties
    if (by === "button" && !["button", "link"].includes(roleOf(el))) continue;
    const backing = richEditable(el) ? nearestTextarea(el) : null;
    const names = by === "label" ? labelsFor(el)
      : by === "placeholder" ? [clean(el.getAttribute("placeholder")), clean(backing?.getAttribute("placeholder"))]
      : by === "aria-label" ? [clean(el.getAttribute("aria-label")), clean(backing?.getAttribute("aria-label"))]
      : by === "button" ? [buttonName(el)]
      : accessibleNames(el);
    let score = 0, matchedName = "";
    for (const name of names) {
      const got = norm(name); if (!got) continue;
      for (const want of variants) {
        const expected = norm(want); if (got === expected) { if (score < 2) { score = 2; matchedName = name; } }
        else if (got.includes(expected) || expected.includes(got)) { if (score < 1) { score = 1; matchedName = name; } }
      }
    }
    if (score) matches.push({ el, score, name: clean(matchedName).slice(0, 120) });
  }
  const best = matches.length ? Math.max(...matches.map((x) => x.score)) : 0;
  let winners = matches.filter((x) => x.score === best);
  if (by === "button" && winners.some((x) => roleOf(x.el) === "button")) winners = winners.filter((x) => roleOf(x.el) === "button");
  // #AW-157: a page may repeat one caption («Submit a proposal» opens the form and sends it). The template says which one it means:
  // «submit» — the control that submits a form; «first» — the first visible one in page order (duplicates of the same opener).
  if (winners.length > 1 && binding.pick === "submit") {
    const submits = winners.filter((x) => x.el.closest("form") && (x.el.type === "submit" || (x.el.tagName === "BUTTON" && !x.el.getAttribute("type"))));
    if (submits.length) winners = submits;
  }
  if (winners.length > 1 && binding.pick === "first") winners = [winners.slice().sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1)[0]];
  const describe = ({ el, name }) => `${el.tagName.toLowerCase()}${el.id && /^[A-Za-z_][\w-]{0,60}$/.test(el.id) ? `#${el.id}` : ""} «${name || roleOf(el) || el.tagName.toLowerCase()}»`;
  if (!winners.length) return { selector: null, candidates: [] };
  if (winners.length > 1) return { error: `семантический селектор ${by} «${variants.join(" / ")}»: неоднозначно — ${winners.slice(0, 8).map(describe).join(", ")}`, code: "AMBIGUOUS_BINDING", candidates: winners.slice(0, 8).map(describe) };
  const el = winners[0].el, parts = [];
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (node.id && /^[A-Za-z_][\w-]{0,60}$/.test(node.id) && document.querySelectorAll(`#${node.id}`).length === 1) { parts.unshift(`#${node.id}`); break; }
    const peers = node.parentElement ? [...node.parentElement.children].filter((x) => x.tagName === node.tagName) : [node];
    parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${peers.indexOf(node) + 1})`);
  }
  const selector = parts.join(" > ");
  if (document.querySelectorAll(selector).length !== 1) return { error: `не удалось однозначно построить путь к ${describe(winners[0])}`, code: "BAD_BINDING" };
  return { selector, candidates: [describe(winners[0])] };
}

/** Select an exact option from an accessible custom combobox (native selects stay with the driver's native API). */
export async function selectComboInPage({ selector, value, timeout = 5000 }) {
  const field = document.querySelector(selector);
  const clean = (text) => `${text || ""}`.replace(/\s+/g, " ").trim();
  const norm = (text) => clean(text).toLocaleLowerCase();
  const want = clean(value);
  if (!field || !want) return { error: `не найден вариант «${want.slice(0, 120)}» в поле «${selector}»` };
  if (field.tagName === "SELECT") return { error: "внутренняя ошибка: selectComboInPage получил native select" };
  const visible = (el) => {
    if (!el?.isConnected || el.disabled || el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect(); const style = getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  field.click();
  if (field.matches("input,textarea") && "value" in field) {
    const proto = field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (set) set.call(field, want); else field.value = want;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const until = Date.now() + Math.max(0, Number(timeout) || 0);
  do {
    const options = [...document.querySelectorAll('[role="option"]')].filter((option) => visible(option)
      && norm(option.getAttribute("aria-label") || option.innerText || option.textContent) === norm(want));
    if (options.length > 1) return { error: `вариант «${want.slice(0, 120)}» в поле «${selector}» найден несколько раз` };
    if (options.length === 1) {
      options[0].click();
      return { ok: true, label: clean(options[0].getAttribute("aria-label") || options[0].innerText || options[0].textContent) };
    }
    if (Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < until);
  return { error: `в поле «${selector}» нет варианта «${want.slice(0, 120)}»` };
}

/** «Прокрутить» to the top or the bottom of an element (or of the page). */
export function scrollEdgeInPage([q, d]) { const el = q ? document.querySelector(q) : document.scrollingElement; if (el) el.scrollTop = d === "top" ? 0 : el.scrollHeight; }

/** «Собрать список»: the fields of every card. */
export function extractListInPage({ item, fields, limit }) { const SECRET = (el) => el.matches?.("input[type=password], input[autocomplete*=password], input[autocomplete=one-time-code], input[type=hidden]"); // a card may be given by XPath too (20.10.2026: Facebook's request card is «the block around the Approve button that has a profile link»)
  const cards = /^(xpath=|\/\/|\(\/\/)/.test(item) ? (() => { const x = document.evaluate(item.replace(/^xpath=/, ""), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); return Array.from({ length: x.snapshotLength }, (_, i) => x.snapshotItem(i)).filter((n) => n.nodeType === 1); })() : [...document.querySelectorAll(item)];
  return cards.slice(0, limit).map((card) => {
  const out = {};
  for (const [name, f] of Object.entries(fields)) {
    const el = f.selector === ":self" ? card : card.querySelector(f.selector);
    if (!el) { out[name] = ""; continue; }
    const a = f.attr || "text";
    const raw = a === "text" ? (el.innerText || el.textContent || "").trim().replace(/\s+\n/g, "\n")
      : a === "html" ? (el.innerHTML || "") : a === "href" ? (el.href || el.getAttribute("href") || "") : a === "src" ? (el.src || "") : a === "value" ? (SECRET(el) ? "" : (el.value || "")) : (el.getAttribute(a) || "");
    const cap = Math.max(1, Number(f.max_chars) || 3000);
    out[name] = raw.slice(0, cap);
    if (f.truncated_as) out[f.truncated_as] = raw.length > cap;
  }
  return out;
}); }

/** The HTML of the first card: what the author needs to fix a selector that found nothing. */
export function outerHtmlInPage(item) { return (document.querySelector(item)?.outerHTML || "").replace(/\s+/g, " ").slice(0, 900); }

/** «Состояние страницы»: a challenge (captcha), an error page, a login form, or ok. */
export function pageStateInPage() {
  const t = `${document.title} ${(document.body?.innerText || "").slice(0, 4000)}`;
  const h = document.documentElement?.outerHTML?.slice(0, 200000) || "";
  if (/cf-turnstile|cf-challenge|g-recaptcha|hcaptcha|Just a moment|security check|проверка безопасности|я не робот|not a robot/i.test(h + t)) return "challenge";
  if (/\b(502|503|504) (Bad Gateway|Service|Gateway)|Too Many Requests|429|Access denied|403 Forbidden|ERR_|сайт недоступен|Service Unavailable/i.test(t) || !document.body) return "unavailable";
  if (document.querySelector("input[type=password]")) return "login";
  return "ok";
}

/** Visible, field-level validation messages for a failed submit. Never reads field values or secret inputs. */
export function fieldErrorsInPage(scope = null) {
  let root = document;
  if (typeof scope === "string" && scope.trim()) {
    try { root = document.querySelector(scope) || document; } catch { root = document; }
  } else if (scope && typeof scope.querySelectorAll === "function") root = scope;
  const normalize = (value) => `${value || ""}`.replace(/\s+/g, " ").trim();
  const safe = (value) => normalize(value)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted]")
    .replace(/(?<!\d)(?:\+?\d[\s().-]*){8,15}(?!\d)/gu, "[redacted]")
    .replace(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "[redacted]")
    .replace(/\b(password|passcode|token|secret|api[_ -]?key|cookie|csrf|session|authorization|пароль|токен|ключ)\b\s*[:=]\s*[^ ,;]+/giu, "$1: [redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]").slice(0, 200);
  const visible = (el) => {
    if (!el?.isConnected) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    const rect = el.getBoundingClientRect?.();
    return !rect || rect.width > 0 && rect.height > 0;
  };
  const text = (el) => safe(el?.innerText || el?.textContent || "");
  const excluded = (el) => el.matches?.("input[type=password],input[type=hidden],input[autocomplete*=password],input[autocomplete=one-time-code]");
  const messageSelector = ".invalid-feedback,.help-block,.form-error,[class*=error],[class*=error] small,[class*=error] span,[class*=error] div";
  const output = [], forms = new Set();
  const fields = [...(root.querySelectorAll?.('[aria-invalid="true"]') || [])].filter((field) => visible(field) && !excluded(field)).slice(0, 30);
  for (const field of fields) {
    const form = field.closest("form"); if (form) forms.add(form);
    const label = normalize(field.getAttribute("aria-label"))
      || normalize(field.labels && [...field.labels].map((item) => item.innerText || item.textContent).join(" "))
      || normalize(field.closest("label")?.innerText || field.closest("label")?.textContent)
      || normalize(field.getAttribute("placeholder")) || normalize(field.getAttribute("name")) || "Поле формы";
    const targets = [];
    for (const id of `${field.getAttribute("aria-describedby") || ""} ${field.getAttribute("aria-errormessage") || ""}`.split(/\s+/).filter(Boolean)) {
      const target = document.getElementById(id); if (target && visible(target)) targets.push(target);
    }
    let message = targets.map(text).filter(Boolean).join("; ");
    if (!message) {
      for (let parent = field.parentElement; parent && parent !== form?.parentElement && parent !== root; parent = parent.parentElement) {
        const candidate = [...(parent.matches?.(messageSelector) ? [parent] : []), ...(parent.querySelectorAll?.(messageSelector) || [])]
          .find((el) => el !== field && visible(el) && text(el));
        if (candidate) { message = text(candidate); break; }
        if (parent === form) break;
      }
    }
    if (!message && form) message = [...form.querySelectorAll('[role="alert"]')].filter(visible).map(text).find(Boolean) || "";
    if (message) output.push({ field: safe(label) || "Поле формы", message: safe(message) });
    if (output.length >= 5) break;
  }
  for (const form of forms) {
    if (output.length >= 5) break;
    const alert = [...form.querySelectorAll('[role="alert"]')].filter(visible).map(text).find(Boolean);
    if (alert && !output.some((item) => item.message === alert)) output.push({ field: "Форма", message: safe(alert) });
  }
  if (!fields.length) {
    const alerts = [...(root.querySelectorAll?.('form [role="alert"]') || [])].filter(visible).map(text).filter(Boolean);
    for (const message of alerts) { output.push({ field: "Форма", message: safe(message) }); if (output.length >= 5) break; }
  }
  return output.slice(0, 5);
}

/** Enter in the focused field posts its form (a GET search form does not count). */
export function enterSubmitsFormInPage() { const f = document.activeElement?.closest?.("form"); return !!f && (f.method || "get").toLowerCase() !== "get"; }

/** «Запрос» from the page itself, with the site's cookies: the answer's text (up to 500 000 characters). */
export async function fetchInPage(u) { const res = await fetch(u, { credentials: "include" }); const t = await res.text(); return { ok: res.ok, status: res.status, t: t.slice(0, 500000) }; }

export function storageGetInPage(k) { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }

/** «Извлечь»: one value per field from the whole page. */
export function extractInPage(fields) {
  const o = {};
  for (const [name, f] of Object.entries(fields)) {
    const el = document.querySelector(f.selector);
    const a = f.attr || "text";
    const secret = el?.matches?.("input[type=password], input[autocomplete*=password], input[autocomplete=one-time-code], input[type=hidden]");
    const raw = !el || secret ? "" : a === "text" ? (el.innerText || "").trim() : a === "html" ? (el.innerHTML || "") : a === "href" ? (el.href || "") : a === "value" ? (el.value || "") : (el.getAttribute(a) || "");
    const cap = Math.max(1, Number(f.max_chars) || (a === "html" ? 200000 : 6000));
    o[name] = raw.slice(0, cap);
    if (f.truncated_as) o[f.truncated_as] = raw.length > cap;
  }
  return o;
}

/** Read-only selectors for the five starter collection algorithms. Fallbacks tolerate ordinary markup changes; no control is activated. */
export function collectionPageInPage({ algorithm, stage, limit = 30 } = {}) {
  const clean = (s) => `${s || ""}`.replace(/\s+/g, " ").trim();
  const first = (el, selectors) => { for (const selector of selectors) { try { const found = el.querySelector(selector); if (found) return found; } catch {} } return null; };
  const all = (selectors) => { const out = []; for (const selector of selectors) { try { for (const el of document.querySelectorAll(selector)) if (!out.includes(el)) out.push(el); } catch {} } return out; };
  const field = (el, selectors, attr = "text") => { const x = first(el, selectors); if (!x) return ""; return clean(attr === "href" ? (x.href || x.getAttribute("href")) : attr === "aria" ? x.getAttribute("aria-label") : x.innerText || x.textContent); };
  const link = (el, selectors) => { const value = field(el, selectors, "href"); try { return new URL(value, location.href).href; } catch { return ""; } };
  const pageUrl = location.href;
  if (algorithm === "google_maps_business" && stage === "google_maps_search") {
    const seenCards = new Set();
    const cards = all([".Nv2PK", "[role='article']", "a.hfpxzc", "a[href*='/maps/place/']"]).map((el) => el.closest(".Nv2PK,[role='article']") || el)
      .filter((el) => !seenCards.has(el) && seenCards.add(el)).slice(0, limit);
    const items = cards.map((el) => {
      const a = el.matches?.("a[href]") ? el : first(el, ["a[href*='/maps/place/']", "a.hfpxzc", "a[href]"]);
      const rating = field(el, ["[aria-label*='stars']", "[aria-label*='звезд']", "[aria-label*='rating']"] , "aria");
      const reviewText = field(el, ["[aria-label*='reviews']", "[aria-label*='отзыв']", "[aria-label*='review']"], "aria");
      const phone = (clean(el.innerText).match(/(?:\+?\d[\d ()\-.]{6,}\d)/) || [""])[0];
      return { name: field(el, [".qBF1Pd", ".fontHeadlineSmall", "h3", "h2"]) || clean(a?.getAttribute("aria-label") || ""), profile_url: a?.href || "",
        rating: (rating.match(/[\d.,]+/) || [""])[0], reviews_count: (reviewText.match(/[\d,.]+/) || [""])[0], phone, address: field(el, [".W4Efsd", "[data-item-id*='address']", "[aria-label*='Address']"]), source_url: pageUrl };
    }).filter((x) => x && (x.name || x.profile_url));
    return { items };
  }
  if (algorithm === "google_maps_business" && stage === "business_profile") {
    const name = field(document, ["h1", "[role='main'] h1", "[data-attrid='title']"]);
    const phone = field(document, ["[data-item-id*='phone']", "button[data-tooltip*='phone']", "a[href^='tel:']"]);
    const address = field(document, ["[data-item-id*='address']", "button[data-item-id*='address']", "[aria-label*='Address']"]);
    const website = link(document, ["a[data-item-id='authority']", "a[aria-label*='Website']", "a[href^='http']:not([href*='google.com'])"]);
    const rating = field(document, ["[aria-label*='stars']", "[aria-label*='звезд']"], "aria");
    const reviews = field(document, ["[aria-label*='reviews']", "[aria-label*='отзыв']", "button[jsaction*='reviewChart']"]);
    return { items: name ? [{ name, profile_url: pageUrl, phone, address, website, rating: (rating.match(/[\d.,]+/) || [""])[0], reviews_count: (reviews.match(/[\d,.]+/) || [""])[0], source_url: pageUrl }] : [] };
  }
  if (algorithm === "google_maps_business" && stage === "google_search") {
    const cards = all(["#search .MjjYud", "#rso .g", "[data-sokoban-container]"]).slice(0, limit);
    return { items: cards.map((el) => ({ name: field(el, ["h3"]), profile_url: link(el, ["a[href]"]), source_url: pageUrl })).filter((x) => x.name && x.profile_url) };
  }
  if (algorithm === "google_maps_business" && stage === "official_website") {
    const visible = (el) => { const r = el.getBoundingClientRect?.(); const s = getComputedStyle(el); return !!r && r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none"; };
    const body = clean(document.body?.innerText).slice(0, 12000);
    const phone = (body.match(/(?:\+?\d[\d ()\-.]{6,}\d)/) || [""])[0];
    const forms = [...document.querySelectorAll("form")].filter(visible).length;
    const chat = [...document.querySelectorAll("[class*='chat' i],[id*='chat' i],[aria-label*='chat' i],[aria-label*='чат' i]")].some(visible);
    const mobileView = typeof matchMedia === "function" && matchMedia("(max-width: 768px)").matches;
    const cta = [...document.querySelectorAll("a[href^='tel:'],a[href*='contact' i],a[href*='kontakt' i],a[href*='контакт' i],[role='button'],button")]
      .filter(visible).some((el) => el.matches("a[href^='tel:'],a[href*='contact' i],a[href*='kontakt' i],a[href*='контакт' i]") || /call|contact|phone|звон|контакт|телефон/i.test(clean(el.innerText || el.getAttribute("aria-label"))));
    return { items: [{ website_observations: { reachable: !!document.body, phone_visible: !!phone, phone, contact_form_present: forms > 0, chat_present: chat, mobile_cta_present: cta,
      mobile_cta_visible: mobileView ? cta : null, mobile_view_checked: mobileView,
      observation: "отсутствие видимого поля или чата — только наблюдение, не доказательство дефекта; мобильный CTA не подтверждён без узкого окна просмотра" }, source_url: pageUrl }] };
  }
  if (["facebook_pages_people", "facebook_ads_library", "facebook_groups_local"].includes(algorithm)) {
    const cards = all(["[role='article']", "[data-pagelet*='SearchResults'] [role='article']", "[role='listitem']", "div[data-testid*='result']"]).slice(0, limit);
    const items = cards.map((el) => {
      const allLinks = [...el.querySelectorAll("a[href]")].map((a) => { try { return new URL(a.href, pageUrl).href; } catch { return ""; } }).filter(Boolean);
      const links = allLinks.filter((u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, "") === "facebook.com"; } catch { return false; } });
      const peoplePage = /\/search\/people/.test(pageUrl);
      const profile = peoplePage
        ? links.find((u) => /facebook\.com\/(?:people\/|profile\.php)/i.test(u)) || links.find((u) => /facebook\.com\/[^/?#]+\/?(?:\?.*)?$/i.test(u) && !/\/(?:groups|posts|photo|watch|events|ads|search)\//i.test(u))
        : links.find((u) => /facebook\.com\/(?:pages\/|[^/?#]+\/?(?:\?.*)?)$/i.test(u) && !/\/(?:groups|posts|photo|watch|events|ads|search|people|profile\.php)\//i.test(u));
      const group = links.find((u) => /facebook\.com\/groups\//i.test(u));
      const companyLink = links.find((u) => /facebook\.com\/(?:pages\/|[^/?#]+\/?(?:\?.*)?)$/i.test(u) && !/\/(?:people\/|profile\.php|groups\/|posts\/|photos?\/|events\/|watch\/)/i.test(u));
      const body = clean(el.innerText).slice(0, 3000);
      const name = field(el, ["h2", "h3", "strong", "a[role='link']"]);
      if (algorithm === "facebook_ads_library") {
        const adId = (body.match(/(?:Library ID|ID объявления|Ad ID)\s*[:#]?\s*(\d{5,})/i) || (links.join(" ").match(/[?&](?:id|ad_id)=(\d{5,})/) || []))[1] || "";
        let landing = allLinks.find((u) => { try { return !/(^|\.)facebook\.com$/i.test(new URL(u).hostname); } catch { return false; } }) || "";
        try { const out = new URL(landing); if (out.hostname === "l.facebook.com" && out.pathname === "/l.php") landing = out.searchParams.get("u") || landing; } catch {}
        const advertiser = links.find((u) => !/facebook\.com\/(?:ads|library|search|groups|posts|photos?|watch)\//i.test(u));
        return { name, profile_url: advertiser || "", ad_id: adId, start_date: (body.match(/(?:Started running on|начал показываться|активно с)\s*([^\n]+)/i) || [""])[1], countries: (body.match(/(?:Country|Страна)\s*[:\n]\s*([^\n]+)/i) || [""])[1], landing_url: landing,
          source_url: pageUrl, active_ad: true, budget: null, budget_reason: "активное объявление не подтверждает наличие или размер бюджета" };
      }
      if (algorithm === "facebook_groups_local") {
        if (!group) return null;
        return { name, profile_url: group, url: group, members: (body.match(/[\d,.]+\s*(?:members|участник\w*|учасник\w*)/i) || [""])[0], visibility: /private|закрытая|приватн/i.test(body) ? "private" : (/public|открытая|публичн/i.test(body) ? "public" : "unknown"), source_url: pageUrl };
      }
      if (algorithm === "facebook_pages_people") {
        if (peoplePage) {
          const role = body.match(/(?:Founder|Owner|Director|Manager|CEO|владелец|директор|руководитель|менеджер|засновник|керівник)[^\n]{0,120}/i)?.[0] || "";
          if (!profile || !companyLink || !role) return null;
          return { name, profile_url: profile, public_role: role, company_page_url: companyLink, source_url: pageUrl };
        }
        const category = field(el, ["[data-testid*='category']", "[aria-label*='Category']"]);
        const website = allLinks.find((u) => !/facebook\.com/i.test(u)) || "";
        const phone = (body.match(/(?:\+?\d[\d ()\-.]{6,}\d)/) || [""])[0];
        const email = (body.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [""])[0];
        return profile ? { name, profile_url: profile, category, website, phone, email, source_url: pageUrl } : null;
      }
      return null;
    }).filter(Boolean);
    return { items };
  }
  if (algorithm === "instagram_business") {
    if (stage === "public_profile") {
      const body = clean(document.body?.innerText).slice(0, 5000);
      const related = all(["a[href^='/'][href]", "a[href*='instagram.com/']"]).map((a) => {
        try { const u = new URL(a.href, pageUrl); return /^\/[A-Za-z0-9._]{1,30}\/?$/.test(u.pathname) ? { name: clean(a.innerText || a.getAttribute("aria-label") || a.title), url: u.href } : null; } catch { return null; }
      }).filter((x) => x && x.url !== pageUrl).slice(0, 20);
      const website = link(document, ["a[href^='http']:not([href*='instagram.com'])"]);
      const category = field(document, ["header [class*='category' i]", "[class*='category' i]"]);
      const contact = [...document.querySelectorAll("button,[role='button'],a")].some((el) => /\b(contact|email|контакт|почта|электронная почта)\b/i.test(clean(el.innerText || el.getAttribute("aria-label"))));
      const name = field(document, ["header h1", "header h2", "main h1", "main h2"]);
      return { items: [{ name, bio: body, category, business_account: !!category || contact, website, contact_button_present: contact, related_profiles: related, source_url: pageUrl }] };
    }
    const anchors = all(["a[href^='/'][href]", "a[href*='instagram.com/']"]).filter((a) => {
      let href = ""; try { href = new URL(a.href, pageUrl).pathname; } catch { return false; }
      return /^\/[A-Za-z0-9._]{1,30}\/?$/.test(href) && !/\/(explore|accounts|direct|p|reel|stories)\//.test(href);
    }).slice(0, limit);
    const items = anchors.map((a) => {
      const card = a.closest("[role='listitem'],article,li") || a.parentElement;
      const body = clean(card?.innerText).slice(0, 1500);
      const buttonText = clean(card?.innerText);
      const category = field(card || a, ["[class*='category' i]", "[data-testid*='category' i]", "[aria-label*='category' i]"]);
      const contact = /\b(contact|email|контакт|почта|электронная почта)\b/i.test(buttonText);
      const business = !!category || contact;
      if (!business) return null;
      return { name: clean(a.getAttribute("aria-label") || a.innerText || a.getAttribute("title")), profile_url: a.href,
        bio: body, category, business_account: business, website: link(card || a, ["a[href^='http']:not([href*='instagram.com'])"]),
        contact_button_present: contact,
        related_profiles: [...(card?.querySelectorAll("a[href]") || [])].map((x) => ({ name: clean(x.innerText || x.getAttribute("aria-label") || ""), url: x.href })).filter((x) => x.url && x.url !== a.href).slice(0, 10), source_url: pageUrl };
    }).filter((x) => x && (x.name || x.profile_url));
    return { items };
  }
  return { items: [] };
}

/**
 * A click that would submit a form: a submit button / input, or a default-type button inside a form that is not a plain
 * GET search. In a dry run and while exploring such a click never happens, whatever the program or the model called it.
 */
export function submitsFormEl(el) {
  const b = el.closest("button, input[type=submit], input[type=image]");
  if (!b) return false;
  const form = b.form || b.closest("form");
  const type = (b.getAttribute("type") || (b.tagName === "BUTTON" ? "submit" : "")).toLowerCase();
  if (type !== "submit" && type !== "image") return false;
  return !form || (form.method || "get").toLowerCase() !== "get";
}

/** «Задать значение»: native setters for form fields; editor events for contenteditable, rich editors and same-origin frames. */
export function setValueEl(el, v) {
  if (el.matches?.("input,textarea")) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (set) set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  const editorRoot = (node) => {
    if (node?.tagName === "IFRAME") {
      try {
        const doc = node.contentDocument, body = doc?.body;
        if (!body) throw new Error("редактор внутри iframe недоступен или ещё не загружен");
        const editor = doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce')
          || (body.isContentEditable || doc.designMode === "on" ? body : null);
        if (!editor) throw new Error("в iframe не найден редактируемый текстовый редактор");
        return editor;
      } catch (error) {
        if (/редактор внутри iframe|в iframe не найден/.test(`${error?.message || error}`)) throw error;
        throw new Error("редактор внутри iframe недоступен: требуется same-origin iframe");
      }
    }
    if (!node?.matches?.("input,textarea") && (node?.isContentEditable || (node?.hasAttribute?.("contenteditable") && node.getAttribute("contenteditable") !== "false") || node?.getAttribute?.("role") === "textbox" || (node?.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && node.isContentEditable))) return node;
    return null;
  };
  const editor = editorRoot(el);
  if (editor) {
    const doc = editor.ownerDocument, view = doc.defaultView || window, text = `${v ?? ""}`;
    const html = /^\s*</.test(text);
    const plain = html ? (() => { const box = doc.createElement("div"); box.innerHTML = text; return box.innerText ?? box.textContent ?? ""; })() : text;
    const clean = (value) => `${value || ""}`.replace(/[\r\u00a0\u202f]/g, " ").replace(/\s+/g, " ").trim();
    editor.focus?.();
    try { doc.execCommand?.("selectAll", false); doc.execCommand?.("delete", false); } catch { }
    try {
      const before = typeof view.InputEvent === "function"
        ? new view.InputEvent("beforeinput", { inputType: "insertText", data: plain, bubbles: true, cancelable: true })
        : new view.Event("beforeinput", { bubbles: true, cancelable: true });
      editor.dispatchEvent(before);
    } catch { editor.dispatchEvent(new view.Event("beforeinput", { bubbles: true, cancelable: true })); }
    let inserted = false;
    try {
      if (html && typeof doc.execCommand === "function") inserted = !!doc.execCommand("insertHTML", false, text);
      else if (typeof doc.execCommand === "function") inserted = !!doc.execCommand("insertText", false, plain);
    } catch { }
    if (!inserted && clean(editor.innerText ?? editor.textContent) !== clean(plain)) {
      if (html) editor.innerHTML = text;
      else editor.textContent = plain;
    }
    // Some editors update their hidden textarea from beforeinput, others from input. Notify both paths after insertion.
    try {
      const input = typeof view.InputEvent === "function"
        ? new view.InputEvent("input", { inputType: "insertText", data: plain, bubbles: true })
        : new view.Event("input", { bubbles: true });
      editor.dispatchEvent(input);
    } catch { editor.dispatchEvent(new view.Event("input", { bubbles: true })); }
    editor.dispatchEvent(new view.Event("change", { bubbles: true }));
    const actual = `${editor.innerText ?? editor.textContent ?? ""}`.replace(/\r/g, "").trim();
    if (clean(actual) !== clean(plain)) throw new Error(`текст редактора не совпал с заданным (введено ${clean(actual).length} из ${clean(plain).length} знаков)`);

    // Rich-text libraries often submit through a hidden textarea. Find the closest associated textarea and verify its text
    // after the visible editor's normal input events; the hidden control is deliberately not assigned directly here.
    const host = el.tagName === "IFRAME" ? el : editor;
    let backing = null, region = host;
    for (let depth = 0; region && depth < 6 && !backing; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== host);
      if (!fields.length) continue;
      const distance = (node, other) => { const seen = new Map(); let n = node, d = 0; while (n) { seen.set(n, d++); n = n.parentElement; } n = other; d = 0; while (n && !seen.has(n)) { d++; n = n.parentElement; } return n ? d + seen.get(n) : 999; };
      backing = fields.sort((a, b) => distance(host, a) - distance(host, b))[0];
    }
    const asText = (value) => {
      const raw = `${value || ""}`;
      if (!/^\s*</.test(raw)) return raw;
      const box = doc.createElement("div"); box.innerHTML = raw; return box.innerText ?? box.textContent ?? "";
    };
    if (backing && clean(asText(backing.value)) !== clean(plain))
      throw new Error("текст виден в редакторе, но связанное скрытое поле не обновилось");
    return { value: actual, rich_text: true, backing_value_matches: !backing || clean(asText(backing.value)) === clean(plain) };
  }
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (set && "value" in el) set.call(el, v); else el.textContent = v;
  el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Extension-local vault write: accepts only a password input and never returns or reads its value. */
export function setPasswordValueEl(el, value) {
  if (!el || el.tagName !== 'INPUT' || `${el.type || ''}`.toLowerCase() !== 'password' || typeof value !== 'string' || !value)
    throw new Error('для vault-записи нужен input[type=password]');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (set) set.call(el, value); else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/** «Взять значение» of one element, including the visible body of a same-origin editor iframe. */
export function readEl(el, a) {
  if (el.matches?.("input[type=password], input[autocomplete*=password], input[autocomplete=one-time-code], input[type=hidden]")) return "";
  const frameEditor = () => {
    if (el.tagName !== "IFRAME") return null;
    try {
      const doc = el.contentDocument, body = doc?.body;
      if (!body) return null;
      return doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce')
        || (body.isContentEditable || doc.designMode === "on" ? body : null);
    } catch { return null; }
  };
  const editor = frameEditor() || (!el.matches?.("input,textarea") && (el.isContentEditable || (el.hasAttribute?.("contenteditable") && el.getAttribute("contenteditable") !== "false") || el.getAttribute?.("role") === "textbox" || (el.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && el.isContentEditable) ? el : null));
  const editorText = editor ? `${editor.innerText ?? editor.textContent ?? ""}`.replace(/\r/g, "").replace(/[\t ]+/g, " ").trim().slice(0, 6000) : null;
  if (a === "text") return editorText ?? (el.innerText || el.textContent || "").trim().slice(0, 6000);
  if (a === "html") return (editor?.innerHTML || el.innerHTML || "").slice(0, 200000);
  if (a === "href") return el.href || el.getAttribute("href") || "";
  if (a === "value") return editorText ?? (el.value ?? el.getAttribute("value") ?? "");
  if (a === "selected_label") return el.tagName === "SELECT" ? (el.selectedOptions?.[0]?.label || el.selectedOptions?.[0]?.textContent || "").trim() : (el.getAttribute?.("role") === "combobox" || el.matches?.("input,textarea") ? (el.value || "").trim() : "");
  if (a === "selected_value") return el.tagName === "SELECT" ? (el.selectedOptions?.[0]?.value ?? "") : (el.getAttribute?.("role") === "combobox" || el.matches?.("input,textarea") ? (el.value || "") : "");
  return el.getAttribute(a) || "";
}

/**
 * The whole visible text of a rich editor (a same-origin editor iframe too), for checking what «Задать значение» typed.
 * readEl caps its text at 6000 characters for a model's eyes; a 25 000-character post read back that way never matched
 * («получено 5970 из 35511», task 10, 28.10.2026). Not an editor: the element's own value or text, uncut.
 */
export function editorTextEl(el) {
  let editor = null;
  if (el.tagName === "IFRAME") {
    try {
      const doc = el.contentDocument, body = doc?.body;
      if (body) editor = doc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') || (body.isContentEditable || doc.designMode === "on" ? body : null);
    } catch { editor = null; }
  }
  if (!editor && !el.matches?.("input,textarea") && (el.isContentEditable || (el.hasAttribute?.("contenteditable") && el.getAttribute("contenteditable") !== "false") || el.getAttribute?.("role") === "textbox")) editor = el;
  if (editor) return `${editor.innerText ?? editor.textContent ?? ""}`.replace(/\r/g, "");
  return `${el.value ?? el.innerText ?? el.textContent ?? ""}`;
}

export function isFileInputEl(el) { return el.tagName === "INPUT" && el.type === "file"; }
