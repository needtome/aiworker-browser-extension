// Functions that run inside the page (ADR 098): the same code for both page drivers. Ordinary reads use Playwright's
// page.evaluate and extension scripting.executeScript; interruption inspection/actions use Playwright's persistent CDP
// isolated world and the extension's isolated world, so page code cannot replace helpers or forge their document identity.
// They are bundled into the extension, never sent by the server (Chrome Web Store and AMO forbid remote code; the program is data).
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
    let targetExcerpt = "";
    if (typeof options?.selector === "string" && options.selector.trim()) {
      try {
        const target = document.querySelector(options.selector);
        if (target) {
          let region = target.closest('form,[role="form"],fieldset,[role="region"],[role="alert"],[aria-live],section');
          if (!region) {
            region = target;
            for (let depth = 0; region.parentElement && depth < 4; depth++) region = region.parentElement;
          }
          targetExcerpt = clean(region.innerText || region.textContent || "").slice(0, 500);
        }
      } catch { /* XPath and semantic selectors are not CSS; the visible page excerpt remains available. */ }
      if (!targetExcerpt) {
        const areas = [...document.querySelectorAll('form,[role="form"],[role="main"],main,section,article,[role="region"]')]
          .filter(visible).map((el) => ({ el, text: clean(el.innerText || el.textContent || "") }))
          .filter((area) => /bid|bidding|proposal|verification|restrict|ставк|предложен|підтвердж/iu.test(area.text));
        areas.sort((a, b) => a.text.length - b.text.length);
        if (areas[0]) targetExcerpt = areas[0].text.slice(0, 500);
      }
    }
    const statusMatch = visibleText.match(/(?:Status|Статус|Стан)\s*[·:]?\s*\d+\/\d+(?:\s*[·:]?\s*(?:Reservation|Резерв(?:ирование|ування)?))?(?:\s*[·:]?\s*(?:In progress|В работе|В роботі))?/i);
    const statusExcerpt = statusMatch?.[0].replace(/\s*[·:]\s*/g, " · ").replace(/\s+/g, " ").trim().slice(0, 280) || "";
    const u = new URL(location.href);
    return { url: u.origin + u.pathname, title: clean(document.title).slice(0, 100), form_fields: formFields,
      ...(statusExcerpt ? { status_excerpt: statusExcerpt } : {}), ...(targetExcerpt ? { target_excerpt: targetExcerpt } : {}), visible_excerpt: visibleText.slice(0, 280) };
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

/** Inspect or close one explicitly declared, unique native dialog; the isolated-world token is required. Page controls are never clicked. */
export async function interruptionInPage({ handler, handlers = [], expected = null, act = false, isolatedWorldToken = "" } = {}) {
  if (!isolatedWorldToken || globalThis.__aiwInterruptionWorldToken !== isolatedWorldToken)
    return { status: "unsafe", reason: "isolated_world_required", url: `${globalThis.location?.href || ""}` };
  const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
  const pageToken = () => {
    const key = "__aiworker_interruption_page_token__";
    if (!document[key]) {
      const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      try { Object.defineProperty(document, key, { value, configurable: false }); }
      catch { return ""; }
    }
    return document[key];
  };
  const nodeToken = (el) => {
    const key = "__aiworker_interruption_node_token__";
    if (!el[key]) {
      const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      try { Object.defineProperty(el, key, { value, configurable: false }); }
      catch { return ""; }
    }
    return el[key];
  };
  const page = () => ({ page_fingerprint: pageToken(), url: `${globalThis.location?.href || ""}` });
  const dialogOpenSetter = Object.getOwnPropertyDescriptor(globalThis.HTMLDialogElement?.prototype || {}, "open")?.set;
  const hash = (value) => {
    const input = JSON.stringify(value); let result = 2166136261;
    for (let index = 0; index < input.length; index++) result = Math.imul(result ^ input.charCodeAt(index), 16777619) >>> 0;
    return result.toString(16).padStart(8, "0");
  };
  const visible = (el) => {
    if (!el || !el.isConnected || el.getAttribute("aria-hidden") === "true" || (el.tagName === "DIALOG" && !el.open)) return false;
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    const opacity = style.opacity === "" ? 1 : Number(style.opacity);
    return rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden" && opacity > 0;
  };
  const roleTokens = (el) => `${el?.getAttribute?.("role") || ""}`.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const query = (root, selector) => {
    try {
      if (/^(?:xpath=|\/\/|\.\/)/i.test(selector)) {
        const expression = selector.replace(/^xpath=/i, "");
        const result = document.evaluate(expression, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i)).filter((el) => el?.nodeType === 1 && (root === document || root === el || root.contains(el)));
      }
      const out = [];
      if (root.nodeType === 1 && root.matches(selector)) out.push(root);
      out.push(...root.querySelectorAll(selector));
      return [...new Set(out)];
    } catch { return null; }
  };
  const candidateRoots = (currentHandlers, includeDeclared = false) => {
    const candidates = [...document.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal" i],[class*="overlay" i],[data-testid*="dialog" i],[data-testid*="modal" i],[data-testid*="overlay" i]')];
    candidates.push(...[...document.querySelectorAll("[role]")].filter((el) => roleTokens(el).some((role) => ["dialog", "alertdialog"].includes(role))));
    for (const currentHandler of Array.isArray(currentHandlers) ? currentHandlers : [currentHandlers]) {
      if (currentHandler?.match?.selector) {
        const selected = query(document, currentHandler.match.selector) || [];
        for (const el of selected) {
          const style = getComputedStyle(el);
          if (includeDeclared || (["fixed", "sticky", "absolute"].includes(style.position) && style.zIndex !== "auto" && Number(style.zIndex) > 0)) candidates.push(el);
        }
      }
    }
    return [...new Set(candidates)];
  };
  const roots = (currentHandler) => candidateRoots([currentHandler]).filter((root) => visible(root) || mightBlock(root));
  const mightBlock = (el) => {
    if (!el?.isConnected) return false;
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    if (!(rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden")) return false;
    if (el.tagName === "DIALOG" || roleTokens(el).some((role) => ["dialog", "alertdialog"].includes(role)) || el.getAttribute("aria-modal") === "true") return true;
    if (style.pointerEvents === "none") return false;
    const namedOverlay = /modal|overlay/i.test(`${el.className || ""} ${el.getAttribute("data-testid") || ""}`);
    const stacked = ["fixed", "absolute", "sticky"].includes(style.position) && style.zIndex !== "auto" && Number(style.zIndex) > 0;
    const viewportWidth = Number(globalThis.innerWidth) || document.documentElement?.clientWidth || 0;
    const viewportHeight = Number(globalThis.innerHeight) || document.documentElement?.clientHeight || 0;
    return namedOverlay && stacked && viewportWidth > 0 && viewportHeight > 0
      && rect.width >= viewportWidth * 0.35 && rect.height >= viewportHeight * 0.2;
  };
  const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "").join(" ");
  const rootMatches = (root, currentHandler) => {
    const match = currentHandler?.match;
    if (!match || typeof match !== "object") return false;
    if (match.selector) {
      const found = query(root, match.selector);
      if (!found || !found.length) return false;
    }
    if (match.text && !normalize(root.innerText || root.textContent).includes(normalize(match.text))) return false;
    if (match.desc) {
      const desc = [root.getAttribute("aria-label"), root.getAttribute("aria-description"), root.getAttribute("title"), describedBy(root),
        ...[...root.querySelectorAll("[aria-label],[aria-description],[title]")].map((el) => [el.getAttribute("aria-label"), el.getAttribute("aria-description"), el.getAttribute("title")].join(" "))]
        .filter(Boolean).join(" ");
      if (!normalize(desc).includes(normalize(match.desc))) return false;
    }
    return true;
  };
  const interactiveRoles = new Set(["button", "link", "checkbox", "radio", "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "slider", "spinbutton", "textbox", "combobox", "listbox", "treeitem"]);
  const actionOwnerAttribute = /^(?:on(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)|ng-(?:click|submit|change)|(?:v-on|x-on|wire|phx|s-on):(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)(?:\.[\w-]+)*|@(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)(?:\.[\w-]+)*|\((?:click|submit|change)\)|(?:data-)?hx-[a-z][\w-]*|command|commandfor|popovertarget|popovertargetaction|data-(?:action|consent|dismiss|toggle|href|url|destination|route|to|target|navigate|redirect|redirect-url|confirm|command|submit|trigger|close|open|handler|event|behavior)(?:-[\w-]+)*)$/iu;
  const activationOwnersFor = (el) => {
    const owners = new Set();
    const label = el.tagName === "LABEL" ? el : el.closest?.("label");
    const associatedControl = label?.control || null;
    const roots = new Set([el, label, associatedControl, el.closest?.("button,input[type=submit],input[type=image]"), el.closest?.("a[href]")].filter(Boolean));
    for (const root of roots) for (let node = root, depth = 0; node?.nodeType === 1 && depth < 64; node = node.parentElement, depth++) {
      const roles = roleTokens(node);
      const scripted = [...(node.attributes || [])].some((attribute) => actionOwnerAttribute.test(attribute.name));
      if (node === root || node.tagName === "LABEL" || node.tagName === "A" && node.hasAttribute("href")
        || roles.some((role) => interactiveRoles.has(role)) || scripted || node.hasAttribute?.("tabindex")) owners.add(node);
    }
    return [...owners];
  };
  const safeLabels = (el) => {
    const labels = [], visited = new Set();
    const collect = (node, depth = 0) => {
      if (!node || depth > 8 || visited.has(node)) { labels.push("[incomplete accessible reference]"); return; }
      visited.add(node);
      const nodeType = `${node.type || node.getAttribute("type") || ""}`.toLowerCase();
      labels.push(node.getAttribute("aria-label"), node.getAttribute("aria-description"), node.getAttribute("title"),
        ["IMG", "AREA"].includes(node.tagName) || node.tagName === "INPUT" && nodeType === "image" ? node.getAttribute("alt") : "",
        node.innerText, node.textContent);
      const accessibleDescendants = node.querySelectorAll?.("[aria-label],[aria-description],[title],img[alt],area[alt],input[type='image'][alt],[aria-labelledby],[aria-describedby]") || [];
      if (accessibleDescendants.length > 128) labels.push("[incomplete accessible reference]");
      for (const descendant of Array.from(accessibleDescendants).slice(0, 128)) collect(descendant, depth + 1);
      for (const attribute of ["aria-labelledby", "aria-describedby"]) {
        for (const id of `${node.getAttribute(attribute) || ""}`.split(/\s+/u).filter(Boolean)) {
          const referenced = document.getElementById(id);
          if (!referenced) { labels.push("[unresolved accessible reference]"); continue; }
          collect(referenced, depth + 1);
        }
      }
    };
    for (const node of activationOwnersFor(el)) collect(node);
    return [...new Set(labels.map(normalize).filter(Boolean))];
  };
  const closeLabel = /^(?:close|dismiss|close dialog|dismiss dialog|close banner|dismiss banner|закрыть|закрыть диалог|закрыть окно|закрити|закрити діалог|закрити вікно|cerrar|cerrar diálogo|fermer|fermer la fenêtre|×|✕|✖)$/iu;
  const consentOrControl = /\b(?:ok|okay|consent|cookie|accept|agree|confirm|authorize|allow|subscribe|continue|save|submit|send|post|publish|reply|delete|remove|got it|understood|принять|соглас|подтверд|разреш|продолж|сохранить|отправить|публиков|ответить|удалить|зрозуміло|продовж|прийняти|підтверд|дозволити)\b/iu;
  const safeButtonAttributes = new Set(["id", "class", "type", "role", "aria-label", "aria-description", "aria-labelledby", "aria-describedby", "title", "style", "data-testid", "data-test", "data-qa"]);
  const safeDescendantAttributes = new Set(["id", "class", "role", "aria-label", "aria-description", "aria-labelledby", "aria-describedby", "aria-hidden", "title", "style", "alt", "focusable", "viewbox", "xmlns", "fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "fill-rule", "clip-rule", "d", "points", "cx", "cy", "r", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "transform", "opacity", "preserveaspectratio", "fill-opacity", "stroke-opacity", "vector-effect", "data-testid", "data-test", "data-qa"]);
  const safeControlDescendants = (button) => {
    const descendants = [...button.querySelectorAll("*")];
    if (descendants.length > 128) return false;
    for (const node of descendants) {
      const tag = `${node.tagName || ""}`.toUpperCase();
      if (!tag || tag.includes("-") || node.hasAttribute?.("is")
        || ["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY", "IFRAME", "OBJECT", "EMBED", "SCRIPT", "STYLE"].includes(tag)) return false;
      if (roleTokens(node).some((role) => interactiveRoles.has(role)) || node.hasAttribute?.("tabindex")
        || node.hasAttribute?.("contenteditable")) return false;
      // <svg><use href="#icon"> only draws a shape of this page; any other href on a descendant is a destination.
      const spriteHref = (attribute) => tag === "USE" && ["href", "xlink:href"].includes(`${attribute.name}`.toLowerCase()) && /^#[\w.:-]+$/u.test(`${attribute.value || ""}`);
      if (node.hasAttribute?.("href") && ![...(node.attributes || [])].some((attribute) => `${attribute.name}`.toLowerCase() === "href" && spriteHref(attribute))) return false;
      if ([...(node.attributes || [])].some((attribute) => !spriteHref(attribute) && (!safeDescendantAttributes.has(`${attribute.name}`.toLowerCase())
        || actionOwnerAttribute.test(attribute.name)))) return false;
    }
    return true;
  };
  const safeControl = (el) => {
    if (!el || !visible(el) || el.disabled || el.getAttribute("aria-disabled") === "true") return false;
    if (el.tagName !== "BUTTON" || ["submit", "reset"].includes(`${el.getAttribute("type") || ""}`.toLowerCase())) return false;
    if (!globalThis.HTMLButtonElement?.prototype || Object.getPrototypeOf(el) !== globalThis.HTMLButtonElement.prototype) return false;
    if (!safeControlDescendants(el)) return false;
    const roles = roleTokens(el);
    if (roles.length && (roles.length !== 1 || roles[0] !== "button")) return false;
    if (["aria-checked", "aria-pressed", "aria-selected", "aria-expanded", "aria-haspopup"].some((name) => el.hasAttribute(name))) return false;
    if ([...(el.attributes || [])].some((attribute) => !safeButtonAttributes.has(`${attribute.name}`.toLowerCase()))) return false;
    if (el.closest('form,[role="form"]') || el.form || el.hasAttribute("href") || el.hasAttribute("formaction") || el.hasAttribute("onclick")
      || el.matches('[data-danger="true"],[data-destructive="true"],[aria-haspopup],[data-consent],[data-action*="accept" i],[data-action*="confirm" i]')) return false;
    if ([...(el.attributes || [])].some((attribute) => actionOwnerAttribute.test(attribute.name))) return false;
    for (const owner of activationOwnersFor(el)) {
      const roles = `${owner.getAttribute?.("role") || ""}`.trim().toLowerCase().split(/\s+/u);
      const native = ["BUTTON", "A", "INPUT", "LABEL"].includes(owner.tagName);
      if (owner !== el && roles.some((role) => interactiveRoles.has(role)) && !native) return false;
      if (owner !== el && owner.tagName === "A" && owner.hasAttribute("href")) return false;
      if ([...(owner.attributes || [])].some((attribute) => actionOwnerAttribute.test(attribute.name))) return false;
    }
    const labels = safeLabels(el);
    const metadata = ["id", "class", "name", "value", "data-testid", "data-action", "data-consent", "data-dismiss", "formaction", "formmethod", "formtarget"]
      .map((name) => el.getAttribute(name) || "").join(" ");
    return labels.length > 0 && labels.every((label) => closeLabel.test(label)) && !consentOrControl.test(metadata);
  };
  const inspect = (currentHandler) => {
    if (!currentHandler || typeof currentHandler !== "object" || currentHandler.action?.type !== "close")
      return { status: "unsafe", reason: "invalid_handler", ...page() };
    if (currentHandler.match?.selector && query(document, currentHandler.match.selector) === null)
      return { status: "unsafe", reason: "invalid_match_selector", ...page() };
    if (currentHandler.action?.selector && query(document, currentHandler.action.selector) === null)
      return { status: "unsafe", reason: "invalid_action_selector", ...page() };
    const matches = roots(currentHandler).filter((root) => rootMatches(root, currentHandler));
    if (!matches.length) return { status: "no_match", ...page() };
    if (matches.length !== 1) return { status: "ambiguous", match_count: matches.length, ...page() };
    const root = matches[0], action = currentHandler.action;
    if (root.tagName !== "DIALOG" || !root.open || roleTokens(root).includes("alertdialog") || root.querySelector("form"))
      return { status: "unsafe", reason: "native_dialog_required", ...page() };
    if (root.hasAttribute("is") || Object.getPrototypeOf(root) !== globalThis.HTMLDialogElement?.prototype)
      return { status: "unsafe", reason: "custom_dialog", ...page() };
    let modal;
    try { modal = root.matches(":modal"); } catch { return { status: "unsafe", reason: "dialog_modal_state_unavailable", ...page() }; }
    if (modal) return { status: "unsafe", reason: "modal_dialog_close_uses_page_events", ...page() };
    if ([root, ...root.querySelectorAll("*")].some((node) => `${node.tagName || ""}`.includes("-") || node.hasAttribute?.("is")))
      return { status: "unsafe", reason: "custom_element_in_dialog", ...page() };
    if (!dialogOpenSetter) return { status: "unsafe", reason: "native_dialog_close_unavailable", ...page() };
    let controls;
    if (action.selector) {
      const found = query(root, action.selector);
      if (!found) return { status: "unsafe", reason: "invalid_action_selector", ...page() };
      controls = [...new Set(found.map((el) => el.tagName === "BUTTON" ? el : el.closest?.("button")).filter((el) => el && root.contains(el)))];
    } else controls = [...root.querySelectorAll("button")].filter((el) => safeLabels(el).every((label) => closeLabel.test(label)));
    if (!controls.length) return { status: "unsafe", reason: "action_target_missing", ...page() };
    if (controls.length !== 1) return { status: "ambiguous", match_count: controls.length, ...page() };
    const control = controls[0];
    if (!safeControl(control)) return { status: "unsafe", reason: "action_not_allowed", ...page() };
    const rootToken = nodeToken(root), controlToken = nodeToken(control);
    if (!rootToken || !controlToken || !page().page_fingerprint) return { status: "unsafe", reason: "identity_unavailable", ...page() };
    const signature = hash([rootToken, controlToken, safeLabels(control), `${root.outerHTML || root.innerText || root.textContent || ""}`.slice(0, 10000),
      `${control.outerHTML || control.innerText || control.textContent || ""}`.slice(0, 2000)]);
    return { status: "match", fingerprint: signature, root, control, ...page() };
  };
  const current = inspect(handler);
  if (!act) {
    const { root: _root, control: _control, ...safe } = current;
    return safe;
  }
  const declared = Array.isArray(handlers) && handlers.length ? handlers : [handler];
  const states = declared.map(inspect);
  const unsafe = states.find((state) => !["no_match", "match"].includes(state.status));
  if (unsafe) return { status: unsafe.status, reason: unsafe.reason, match_count: unsafe.match_count, ...page() };
  const active = states.filter((state) => state.status === "match");
  if (active.length !== 1 || declared[states.indexOf(active[0])]?.id !== handler.id)
    return { status: "overlap", match_count: active.length, ...page() };
  if (current.status !== "match" || current.fingerprint !== expected?.fingerprint
    || current.page_fingerprint !== expected?.page_fingerprint || current.url !== expected?.url)
    return { status: "stale", ...page() };
  const fresh = inspect(handler);
  if (fresh.status !== "match" || fresh.fingerprint !== expected.fingerprint
    || fresh.page_fingerprint !== expected.page_fingerprint || fresh.url !== expected.url)
    return { status: "stale", ...page() };
  const root = fresh.root;
  if (!root.isConnected || !dialogOpenSetter) return { status: "close_failed", ...page() };
  // Closing via the native open setter leaves every descendant connected, including page-defined custom elements.
  try { dialogOpenSetter.call(root, false); } catch { return { status: "close_failed", ...page() }; }
  const deadline = Date.now() + 1200;
  do {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const currentPage = page();
    if (!currentPage.page_fingerprint || currentPage.page_fingerprint !== expected.page_fingerprint || currentPage.url !== expected.url)
      return { status: "stale", ...currentPage };
    const after = inspect(handler);
    const structural = candidateRoots([], true).filter(mightBlock);
    const declaredRoots = declared.flatMap((currentHandler) => currentHandler?.match?.selector
      ? (query(document, currentHandler.match.selector) || []) : []);
    const lingering = [...new Set([root, ...structural, ...declaredRoots])].filter((el) => el?.isConnected && (
      mightBlock(el) || declaredRoots.includes(el) && el.getBoundingClientRect().width > 2 && el.getBoundingClientRect().height > 2
        && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden"));
    const rootStyle = root.isConnected ? getComputedStyle(root) : null;
    // A hidden root can still contain a fixed, visibility:visible child; only display:none proves its subtree is not rendered.
    const rootHidden = rootStyle?.display === "none";
    if (root.isConnected && root.open === false && rootHidden && after.status === "no_match" && lingering.length === 0)
      return { status: "closed", ...currentPage };
  } while (Date.now() < deadline);
  return { status: "close_failed", ...page() };
}

/** A short private signature and optional one-shot click or guarded field update for a declared program target. */
export function interruptionTargetInPage({ selector, text = "", pattern = null, flags = "iu", expected = null, handlers = [], click = false, setValue = null, allowSubmit = false, isolatedWorldToken = "" } = {}) {
  if (!isolatedWorldToken || globalThis.__aiwInterruptionWorldToken !== isolatedWorldToken)
    return { status: "unsafe", reason: "isolated_world_required", url: `${globalThis.location?.href || ""}` };
  const pageToken = () => {
    const key = "__aiworker_interruption_page_token__";
    if (!document[key]) {
      const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      try { Object.defineProperty(document, key, { value, configurable: false }); }
      catch { return ""; }
    }
    return document[key];
  };
  const nodeToken = (el) => {
    const key = "__aiworker_interruption_node_token__";
    if (!el[key]) {
      const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
      try { Object.defineProperty(el, key, { value, configurable: false }); }
      catch { return ""; }
    }
    return el[key];
  };
  const page = () => ({ page_fingerprint: pageToken(), url: `${globalThis.location?.href || ""}` });
  const hash = (value) => {
    const input = JSON.stringify(value); let result = 2166136261;
    for (let index = 0; index < input.length; index++) result = Math.imul(result ^ input.charCodeAt(index), 16777619) >>> 0;
    return result.toString(16).padStart(8, "0");
  };
  if (typeof selector !== "string" || !selector.trim()) return { status: "unsafe", ...page() };
  const visible = (el) => {
    if (!el || !el.isConnected || el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    const opacity = style.opacity === "" ? 1 : Number(style.opacity);
    return rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden" && opacity > 0;
  };
  const roleTokens = (el) => `${el?.getAttribute?.("role") || ""}`.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  let matches;
  try {
    if (/^(?:xpath=|\/\/|\.\/)/i.test(selector)) {
      const expression = selector.replace(/^xpath=/i, "");
      const result = document.evaluate(expression, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      matches = Array.from({ length: result.snapshotLength }, (_, index) => result.snapshotItem(index)).filter((el) => el?.nodeType === 1);
    } else matches = [...document.querySelectorAll(selector)];
  } catch { return { status: "unsafe", ...page() }; }
  if (pattern !== null) {
    let rx;
    try { rx = new RegExp(pattern, flags || "iu"); } catch { return { status: "unsafe", ...page() }; }
    matches = matches.filter((el) => { rx.lastIndex = 0; return rx.test(el.innerText || el.textContent || "") && visible(el); });
  } else if (text) matches = matches.filter((el) => `${el.innerText || el.textContent || ""}`.toLocaleLowerCase().includes(`${text}`.toLocaleLowerCase()) && visible(el));
  else matches = matches.filter(visible);
  if (!matches.length) return { status: "missing", ...page() };
  if (matches.length !== 1) return { status: "ambiguous", count: matches.length, ...page() };
  const el = matches[0];
  const query = (root, targetSelector) => {
    try {
      if (/^(?:xpath=|\/\/|\.\/)/i.test(targetSelector)) {
        const expression = targetSelector.replace(/^xpath=/i, "");
        const result = document.evaluate(expression, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        return Array.from({ length: result.snapshotLength }, (_, index) => result.snapshotItem(index))
          .filter((node) => node?.nodeType === 1 && (root === document || root === node || root.contains(node)));
      }
      const found = [];
      if (root.nodeType === 1 && root.matches(targetSelector)) found.push(root);
      found.push(...root.querySelectorAll(targetSelector));
      return [...new Set(found)];
    } catch { return null; }
  };
  const currentPage = page();
  if (!currentPage.page_fingerprint) return { status: "unsafe", ...currentPage };
  const label = el.tagName === "LABEL" ? el : el.closest?.("label");
  const labelControl = label?.control || null;
  const nativeButton = el.closest?.("button,input[type=submit],input[type=image]");
  const button = nativeButton || (labelControl && ["BUTTON", "INPUT"].includes(labelControl.tagName) ? labelControl : null);
  const form = button?.form || labelControl?.form || el.form || el.closest?.("form,[role='form']") || button?.closest?.("form,[role='form']");
  const link = el.closest?.("a[href]");
  const base = document.querySelector("base[href]");
  const baseTarget = document.querySelector("base[target]");
  const targetToken = nodeToken(el), linkToken = link ? nodeToken(link) : null;
  const formToken = form ? nodeToken(form) : null, baseToken = base ? nodeToken(base) : null;
  const baseTargetToken = baseTarget ? nodeToken(baseTarget) : null;
  const labelToken = label ? nodeToken(label) : null, labelControlToken = labelControl ? nodeToken(labelControl) : null;
  if (!targetToken || (link && !linkToken) || (form && !formToken) || (base && !baseToken)) return { status: "unsafe", ...currentPage };
  if ((baseTarget && !baseTargetToken) || (label && !labelToken) || (labelControl && !labelControlToken)) return { status: "unsafe", ...currentPage };
  const attributes = (node, names) => names.map((name) => [name, node.getAttribute(name)]);
  const buttonToken = button ? nodeToken(button) : null;
  if (button && !buttonToken) return { status: "unsafe", ...currentPage };
  const interactiveRoles = new Set(["button", "link", "checkbox", "radio", "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "slider", "spinbutton", "textbox", "combobox", "listbox", "treeitem"]);
  const actionOwnerAttribute = /^(?:on(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)|ng-(?:click|submit|change)|(?:v-on|x-on|wire|phx|s-on):(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)(?:\.[\w-]+)*|@(?:click|dblclick|mousedown|mouseup|pointerdown|pointerup|keydown|keyup|submit|change|input|touchstart|touchend)(?:\.[\w-]+)*|\((?:click|submit|change)\)|(?:data-)?hx-[a-z][\w-]*|command|commandfor|popovertarget|popovertargetaction|data-(?:action|consent|dismiss|toggle|href|url|destination|route|to|target|navigate|redirect|redirect-url|confirm|command|submit|trigger|close|open|handler|event|behavior)(?:-[\w-]+)*)$/iu;
  const activationOwners = new Set([el, button, link, label, labelControl].filter(Boolean));
  let activationOwnerCount = 0;
  for (const root of [...activationOwners]) for (let node = root; node?.nodeType === 1; node = node.parentElement) {
    if (++activationOwnerCount > 128) return { status: "unsafe", ...currentPage };
    const roles = roleTokens(node);
    if (roles.some((role) => interactiveRoles.has(role)) || node.tagName === "A" && node.hasAttribute("href") || node.hasAttribute?.("tabindex")
      || [...(node.attributes || [])].some((attribute) => actionOwnerAttribute.test(attribute.name))) activationOwners.add(node);
  }
  if (activationOwners.size > 16) return { status: "unsafe", ...currentPage };
  const ownerTokens = [];
  for (const owner of activationOwners) {
    const token = nodeToken(owner);
    if (!token) return { status: "unsafe", ...currentPage };
    ownerTokens.push([token, owner.tagName, `${owner.getAttribute?.("role") || ""}`, owner.outerHTML || "",
      attributes(owner, ["aria-label", "aria-labelledby", "aria-description", "title", "tabindex", "href", "target", "form", "formaction", "formmethod", "formtarget", "onclick", "command", "commandfor", "popovertarget", "popovertargetaction", "data-action", "data-consent", "data-dismiss"])]);
  }
  const disabled = (node) => {
    if (!node) return false;
    if (node.disabled || node.getAttribute?.("aria-disabled") === "true") return true;
    try { return !!node.matches?.(":disabled"); } catch { return false; }
  };
  if (disabled(el) || disabled(button) || disabled(labelControl) || disabled(link)) return { status: "unsafe", reason: "target_disabled", ...currentPage };
  const buttonType = `${button?.type || button?.getAttribute("type") || (button?.tagName === "BUTTON" ? "submit" : "")}`.toLowerCase();
  const formForButton = button?.form || button?.closest?.("form");
  const nonGetForm = (candidate) => !!candidate && `${candidate.method || candidate.getAttribute?.("method") || "get"}`.toLowerCase() !== "get";
  const rawSubmitMethod = button?.getAttribute("formmethod");
  const submitMethod = `${rawSubmitMethod ? (button?.formMethod || rawSubmitMethod) : (formForButton?.getAttribute?.("method") || formForButton?.method || "get")}`.toLowerCase();
  const submitsForm = (!!button && ["submit", "image"].includes(buttonType) && (!formForButton || submitMethod !== "get"))
    || nonGetForm(form) || (() => {
      for (let node = el, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
        if ([...(node.attributes || [])].some((attribute) => /(?:\.submit\s*\(|requestSubmit|__doPostBack)/iu.test(`${attribute.name}=${attribute.value}`))) return true;
      }
      return false;
    })();
  const routeAttributes = new Set(["id", "class", "href", "action", "formaction", "formmethod", "formtarget", "form", "target", "rel", "download", "command", "commandfor", "popovertarget", "popovertargetaction",
    "onclick", "data-href", "data-url", "data-destination", "data-action", "data-route", "data-to", "data-target", "data-navigate", "data-redirect", "data-redirect-url"]);
  const routeSignature = [];
  let ancestorCount = 0;
  for (let node = el; node?.nodeType === 1; node = node.parentElement) {
    if (++ancestorCount > 64) return { status: "unsafe", ...currentPage };
    const metadata = [...(node.attributes || [])].filter((attribute) => routeAttributes.has(attribute.name.toLowerCase())
      || attribute.name.toLowerCase().startsWith("data-") || attribute.name.toLowerCase().startsWith("on"))
      .map((attribute) => [attribute.name.toLowerCase(), attribute.value]).sort(([a], [b]) => a.localeCompare(b));
    const token = nodeToken(node);
    if (!token) return { status: "unsafe", ...currentPage };
    routeSignature.push([token, node.tagName, metadata, node.href || null, node.action || null]);
  }
  let consentEvidenceComplete = true;
  const accessibleEvidence = (node, depth = 0, visited = new Set()) => {
    if (!node || depth > 8 || visited.has(node)) { consentEvidenceComplete = false; return []; }
    visited.add(node);
    const type = `${node.type || node.getAttribute?.("type") || ""}`.toLowerCase();
    const labels = [node.getAttribute?.("aria-label"), node.getAttribute?.("aria-description"), node.getAttribute?.("title"),
      ["IMG", "AREA"].includes(node.tagName) || node.tagName === "INPUT" && type === "image" ? node.getAttribute?.("alt") : "",
      node.innerText || node.textContent || ""];
    const descendants = node.querySelectorAll?.("[aria-label],[aria-description],[title],img[alt],area[alt],input[type='image'][alt],[aria-labelledby],[aria-describedby]") || [];
    if (descendants.length > 128) consentEvidenceComplete = false;
    const references = [node, ...Array.from(descendants).slice(0, 128)];
    for (const descendant of Array.from(descendants).slice(0, 128)) {
      const descendantType = `${descendant.type || descendant.getAttribute?.("type") || ""}`.toLowerCase();
      labels.push(descendant.getAttribute("aria-label"), descendant.getAttribute("aria-description"), descendant.getAttribute("title"),
        ["IMG", "AREA"].includes(descendant.tagName) || descendant.tagName === "INPUT" && descendantType === "image" ? descendant.getAttribute("alt") : "");
    }
    for (const referenceNode of references) for (const attribute of ["aria-labelledby", "aria-describedby"]) {
      for (const id of `${referenceNode.getAttribute?.(attribute) || ""}`.split(/\s+/u).filter(Boolean)) {
        const referenced = document.getElementById(id);
        if (!referenced) { consentEvidenceComplete = false; continue; }
        labels.push(...accessibleEvidence(referenced, depth + 1, visited));
      }
    }
    return labels;
  };
  const consentLabelsFor = (node) => {
    if (!node) return [];
    const inputType = `${node.type || node.getAttribute?.("type") || ""}`.toLowerCase();
    const visibleButtonValue = node.tagName === "INPUT" && ["button", "submit", "reset"].includes(inputType)
      ? (node.value || node.getAttribute?.("value")) : "";
    const labels = [...accessibleEvidence(node), visibleButtonValue];
    for (const label of Array.from(node.labels || [])) labels.push(...accessibleEvidence(label));
    const wrappingLabel = node.closest?.("label");
    if (wrappingLabel) labels.push(...accessibleEvidence(wrappingLabel));
    return labels.map((label) => {
      const text = `${label || ""}`.replace(/\s+/gu, " ").trim();
      if (text.length > 10000) consentEvidenceComplete = false;
      return text.length > 10000 ? text.slice(0, 10000) : text;
    }).filter(Boolean);
  };
  const fullConsentLabels = [...new Set([...activationOwners].flatMap(consentLabelsFor))];
  if (fullConsentLabels.length > 32) consentEvidenceComplete = false;
  const scriptedOrCustomOwner = [...activationOwners].some((owner) => {
    const roles = `${owner.getAttribute?.("role") || ""}`.trim().toLowerCase().split(/\s+/u);
    const native = ["BUTTON", "A", "INPUT", "LABEL"].includes(owner.tagName);
    const scriptLink = owner.tagName === "A" && /^\s*javascript:/iu.test(`${owner.getAttribute?.("href") || ""}`);
    return roles.some((role) => interactiveRoles.has(role)) && !native || scriptLink
      || [...(owner.attributes || [])].some((attribute) => actionOwnerAttribute.test(attribute.name));
  });
  // A native submit button the core has permitted is the owner-approved action itself: a framework attribute on it or around it
  // (wire:, x-on:, data-*) does not turn it into a consent the owner has to press. Its words still do.
  const permittedNativeSubmit = allowSubmit && submitsForm && !!nativeButton && !!formForButton && ["submit", "image"].includes(buttonType)
    && (nativeButton === el || nativeButton.contains?.(el));
  const consentRequired = (scriptedOrCustomOwner && !permittedNativeSubmit) || fullConsentLabels.some((label) => /\b(?:pay|payment|purchase|checkout|consent|cookie|accept|agree|terms?|conditions?|privacy|policy|authorize|allow|confirm payment)\b|оплат|платеж|соглас|услови(?:я|ями)|подтвердить покупк/iu.test(label));
  const consentLabels = fullConsentLabels.slice(0, 10).map((label) => label.length > 240 ? label.slice(0, 240) + " … [обрезано]" : label);
  if (fullConsentLabels.length > 10) consentEvidenceComplete = false;
  const consentEvidence = fullConsentLabels.map((label) => [label.length, hash(label)]);
  const signature = [targetToken, el.tagName, el.id, el.getAttribute("role"), el.getAttribute("data-testid"),
    attributes(el, ["name", "value", "type", "aria-label", "title", "href", "target", "rel", "download", "formaction", "formmethod", "formtarget", "data-href", "data-url", "data-destination", "data-action"]),
    `${el.className || ""}`.slice(0, 200), `${el.innerText || el.textContent || ""}`.replace(/\s+/g, " ").trim().slice(0, 240),
    el.outerHTML || "", el.disabled ? "disabled" : "enabled", document.baseURI || "", base ? [baseToken, base.href, base.getAttribute("href")] : null,
    baseTarget ? [baseTargetToken, baseTarget.target || "", baseTarget.getAttribute("target")] : null,
    link ? [linkToken, link.href, link.outerHTML || "", attributes(link, ["href", "target", "rel", "download"])] : null,
    button ? [buttonToken, button.outerHTML || "", button.formAction || "", attributes(button, ["type", "formaction", "formmethod", "formtarget", "form"])] : null,
    label ? [labelToken, label.outerHTML || "", attributes(label, ["for", "form", "aria-label", "aria-labelledby"])] : null,
    labelControl ? [labelControlToken, labelControl.outerHTML || "", attributes(labelControl, ["id", "type", "name", "form", "formaction", "formmethod", "formtarget"])] : null,
    ownerTokens,
    form ? [formToken, form.outerHTML || "", form.action || "",
      attributes(form, ["id", "name", "action", "method", "target", "enctype", "novalidate"])] : null, routeSignature, submitsForm,
    consentEvidence, consentRequired, consentEvidenceComplete];
  // The same nodes and the same destination, without what a page redraws when a field changes (classes, labels, error text).
  const hiddenInputs = form ? [...(form.querySelectorAll?.("input[type=hidden],input[type='hidden']") || [])].map((node) => [node.name || "", node.value || ""]) : [];
  const stableSignature = [targetToken, el.tagName, el.id, el.getAttribute("role"), `${(button || el).innerText || (button || el).textContent || ""}`.replace(/\s+/g, " ").trim().slice(0, 240),
    attributes(el, ["name", "value", "type", "href", "target", "rel", "download", "formaction", "formmethod", "formtarget", "data-href", "data-url", "data-destination", "data-action"]),
    document.baseURI || "", base ? [baseToken, base.href] : null, baseTarget ? [baseTargetToken, baseTarget.target || ""] : null,
    link ? [linkToken, link.href, attributes(link, ["href", "target", "rel", "download"])] : null,
    button ? [buttonToken, button.formAction || "", attributes(button, ["type", "name", "value", "formaction", "formmethod", "formtarget", "form"])] : null,
    label ? [labelToken, attributes(label, ["for", "form"])] : null,
    labelControl ? [labelControlToken, attributes(labelControl, ["id", "type", "name", "form", "formaction", "formmethod", "formtarget"])] : null,
    ownerTokens.map(([token, tag, role, , ownerAttributes]) => [token, tag, role, ownerAttributes]),
    form ? [formToken, form.action || "", attributes(form, ["id", "name", "action", "method", "target", "enctype", "novalidate"]), hiddenInputs] : null,
    routeSignature.map(([token, tag, metadata, href, action]) => [token, tag, metadata.filter(([name]) => name !== "class"), href, action]),
    submitsForm, consentRequired];
  // what the person (or the program) has put into the form right now: a redraw may not change it between the permit and the click
  const fieldValues = form ? [...(form.elements || form.querySelectorAll?.("input,textarea,select") || [])]
    .map((node, index) => [index, `${node.tagName || ""}`, node.name || "", node.id || "", `${node.type || ""}`, `${node.type}` === "password" ? `${node.value ?? ""}`.length : `${node.value ?? ""}`, !!node.checked,
      !!node.disabled,   // a disabled control sends nothing: the payload is not the same when only that changed
      node.multiple && node.selectedOptions ? [...node.selectedOptions].map((option) => `${option.value ?? ""}`) : null]) : [];
  const result = { status: "unique", fingerprint: hash(signature), stable_fingerprint: hash(stableSignature), fields_fingerprint: hash(fieldValues), submits_form: submitsForm, consent_labels: consentLabels,
    consent_required: consentRequired, consent_evidence_complete: consentEvidenceComplete, ...currentPage };
  const mutateField = setValue && typeof setValue === "object" ? setValue : null;
  if (!click && !mutateField) return result;
  if (result.consent_evidence_complete !== true) return { status: "unsafe", reason: "incomplete_consent_evidence", ...page() };
  // A field update and a permitted native submit may follow the page's own redraw of this form (a counter, a class, an error text):
  // the same nodes, button, destination, hidden fields and the same values in every field are enough. Any other click needs the exact target.
  const sameTarget = (state) => state?.fingerprint === expected?.fingerprint
    || !!expected?.stable_fingerprint && state?.stable_fingerprint === expected.stable_fingerprint
      && (!!mutateField || permittedNativeSubmit && !!expected?.fields_fingerprint && state?.fields_fingerprint === expected.fields_fingerprint);
  if (!expected || !sameTarget(result) || result.page_fingerprint !== expected.page_fingerprint
    || result.url !== expected.url || (submitsForm && !allowSubmit)) return { status: "stale", ...page() };
  const normalized = (value) => `${value || ""}`.replace(/\s+/g, " ").trim().toLocaleLowerCase();
  const boxVisible = (node) => {
    if (!node?.isConnected) return false;
    const rect = node.getBoundingClientRect(), style = getComputedStyle(node);
    const boxed = rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden";
    const semanticModal = node.tagName === "DIALOG" || roleTokens(node).some((role) => ["dialog", "alertdialog"].includes(role)) || node.getAttribute("aria-modal") === "true";
    return boxed && (semanticModal || style.pointerEvents !== "none");
  };
  const matchesRule = (root, rule) => {
    const match = rule?.match;
    if (!match || typeof match !== "object") return false;
    if (match.selector) {
      try {
        const selector = match.selector;
        const found = /^(?:xpath=|\/\/|\.\/)/i.test(selector)
          ? (() => {
            const result = document.evaluate(selector.replace(/^xpath=/i, ""), root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            return Array.from({ length: result.snapshotLength }, (_, index) => result.snapshotItem(index)).filter((node) => node?.nodeType === 1);
          })()
          : [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
        if (!found.length) return false;
      } catch { return false; }
    }
    if (match.text && !normalized(root.innerText || root.textContent).includes(normalized(match.text))) return false;
    if (match.desc) {
      const ids = (root.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
      const described = ids.map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "").join(" ");
      const labels = [...root.querySelectorAll("[aria-label],[aria-description],[title]")].flatMap((node) =>
        [node.getAttribute("aria-label"), node.getAttribute("aria-description"), node.getAttribute("title")]);
      const desc = [root.getAttribute("aria-label"), root.getAttribute("aria-description"), root.getAttribute("title"), described, ...labels].filter(Boolean).join(" ");
      if (!normalized(desc).includes(normalized(match.desc))) return false;
    }
    return true;
  };
  const matchingDeclaredOverlay = (rule) => {
    const selector = rule?.match?.selector;
    let selected = [];
    if (selector) {
      try {
        if (/^(?:xpath=|\/\/|\.\/)/i.test(selector)) {
          const result = document.evaluate(selector.replace(/^xpath=/i, ""), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          selected = Array.from({ length: result.snapshotLength }, (_, index) => result.snapshotItem(index)).filter((node) => node?.nodeType === 1);
        } else selected = [...document.querySelectorAll(selector)];
      } catch { return true; }
    }
    const roots = [...document.querySelectorAll('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal" i],[class*="overlay" i],[data-testid*="dialog" i],[data-testid*="modal" i],[data-testid*="overlay" i]')];
    roots.push(...[...document.querySelectorAll("[role]")].filter((el) => roleTokens(el).some((role) => ["dialog", "alertdialog"].includes(role))));
    for (const node of selected) {
      const style = getComputedStyle(node);
      if (["fixed", "sticky", "absolute"].includes(style.position) && style.zIndex !== "auto" && Number(style.zIndex) > 0) roots.push(node);
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (parent.tagName === "DIALOG" || roleTokens(parent).some((role) => ["dialog", "alertdialog"].includes(role)) || parent.getAttribute("aria-modal") === "true") roots.push(parent);
      }
    }
    return [...new Set(roots)].some((root) => boxVisible(root) && matchesRule(root, rule));
  };
  if ((Array.isArray(handlers) ? handlers : []).some(matchingDeclaredOverlay)) return { status: "overlay_present", ...page() };
  if (result.consent_required) return { status: "consent_required", ...page() };
  if (mutateField) {
    if (click || typeof mutateField.selector !== "string" || !mutateField.selector.trim()
      || typeof mutateField.value !== "string" || mutateField.value.length > 10000 || !form || !allowSubmit || !submitsForm)
      return { status: "unsafe", ...page() };
    const fields = query(document, mutateField.selector);
    if (!fields || fields.length !== 1) return { status: fields ? "ambiguous" : "unsafe", ...page() };
    const field = fields[0], fieldType = `${field.type || field.getAttribute?.("type") || "text"}`.toLowerCase();
    const fieldForm = field.form || field.closest?.("form,[role='form']");
    if (!field.isConnected || !visible(field) || disabled(field) || field.readOnly || !["INPUT", "TEXTAREA"].includes(field.tagName)
      || ["hidden", "password", "file", "checkbox", "radio", "button", "submit", "reset", "image"].includes(fieldType)
      || fieldForm !== form) return { status: "unsafe", ...page() };
    const view = field.ownerDocument?.defaultView || globalThis;
    const prototype = field.tagName === "TEXTAREA" ? view.HTMLTextAreaElement?.prototype : view.HTMLInputElement?.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype || {}, "value")?.set;
    if (!setter) return { status: "unsafe", ...page() };
    const EventCtor = view.Event || globalThis.Event;
    if (typeof EventCtor !== "function" || typeof view.addEventListener !== "function") return { status: "unsafe", ...page() };
    // The page must see the new value (React/Angular keep their own copy), but its handlers must not send the form before the
    // guarded click: submit events are held from here until that click (or the timeout), and a script's form.submit() does
    // nothing while the events run (method=dialog sends no request).
    globalThis.__aiwSubmitHold?.release();
    const hold = { blocked: 0, timer: null };
    const method = form.getAttribute("method");
    const nativeForm = form.tagName === "FORM" && typeof form.setAttribute === "function";
    const onSubmit = (event) => { hold.blocked++; event.preventDefault(); event.stopImmediatePropagation(); };
    // form.submit() sends no submit event, so a timer the page's handler started could still send the form: for the whole hold the
    // form's own submit() is a no-op (released with the hold: at the guarded click, on a failed step, or at the timeout).
    const ownSubmit = nativeForm ? Object.getOwnPropertyDescriptor(form, "submit") : null;
    const holdsSubmit = nativeForm && typeof form.submit === "function" && (!ownSubmit || ownSubmit.configurable);
    hold.release = () => {
      view.removeEventListener("submit", onSubmit, true);
      clearTimeout(hold.timer);
      if (holdsSubmit) { try { if (ownSubmit) Object.defineProperty(form, "submit", ownSubmit); else delete form.submit; } catch {} }
      if (globalThis.__aiwSubmitHold === hold) globalThis.__aiwSubmitHold = null;
    };
    if (holdsSubmit) { try { Object.defineProperty(form, "submit", { configurable: true, writable: true, value: () => {} }); } catch {} }
    view.addEventListener("submit", onSubmit, true);
    globalThis.__aiwSubmitHold = hold;
    hold.timer = setTimeout(hold.release, 30000);
    hold.timer?.unref?.();
    // a step that does not end in the intended click lets the page submit again at once
    const fail = (status, extra = {}) => { hold.release(); return { status, ...extra, ...page() }; };
    try {
      setter.call(field, mutateField.value);
      if (nativeForm) form.setAttribute("method", "dialog");
      field.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
      field.dispatchEvent(new EventCtor("change", { bubbles: true }));
    }
    catch { return fail("mutation_failed"); }
    finally {
      if (nativeForm && form.getAttribute("method") === "dialog") {
        if (method === null) form.removeAttribute("method"); else form.setAttribute("method", method);
      }
    }
    if (`${field.value ?? ""}` !== mutateField.value) return fail("mutation_failed");
    const afterMutation = interruptionTargetInPage({ selector, text, pattern, flags, allowSubmit, isolatedWorldToken });
    if (afterMutation?.status !== "unique" || !sameTarget(afterMutation)
      || afterMutation.page_fingerprint !== expected.page_fingerprint || afterMutation.url !== expected.url)
      return fail("stale");
    if (afterMutation.consent_evidence_complete !== true) return fail("unsafe", { reason: "incomplete_consent_evidence" });
    if (afterMutation.consent_required) return fail("consent_required");
    return { status: "updated", value: `${field.value ?? ""}`, fingerprint: afterMutation.fingerprint,
      stable_fingerprint: afterMutation.stable_fingerprint, fields_fingerprint: afterMutation.fields_fingerprint, submit_blocked: hold.blocked, ...page() };
  }
  // A background tab does not draw frames: a drawer's opening transition stays at its first, off-screen position. Complete the page's own transitions first.
  for (let node = el; node; node = node.parentElement || node.getRootNode?.()?.host) {
    for (const animation of (typeof node.getAnimations === "function" ? node.getAnimations() : [])) {
      try { if (animation.transitionProperty && animation.playState === "running") animation.finish(); } catch { /* the hit test below decides */ }
    }
  }
  try { el.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" }); }
  catch { return { status: "stale", ...page() }; }
  if (!el.isConnected) return { status: "stale", ...page() };
  const afterScroll = interruptionTargetInPage({ selector, text, pattern, flags, allowSubmit, isolatedWorldToken });
  if (afterScroll?.status !== "unique" || !sameTarget(afterScroll)
    || afterScroll.page_fingerprint !== expected.page_fingerprint || afterScroll.url !== expected.url)
    return { status: "stale", ...page() };
  if (afterScroll.consent_required) return { status: "consent_required", ...page() };
  if ((Array.isArray(handlers) ? handlers : []).some(matchingDeclaredOverlay)) return { status: "overlay_present", ...page() };
  const rect = el.getBoundingClientRect?.();
  if (!rect || typeof document.elementFromPoint !== "function") return { status: "unsafe", reason: "hit_test_unavailable", ...page() };
  const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
  const activationOwner = button || labelControl || link || el;
  if (result.consent_required) return { status: "consent_required", ...page() };
  const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2, view = document.defaultView || globalThis;
  const outside = Number.isFinite(view.innerWidth) && Number.isFinite(view.innerHeight) && (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight);
  if (!hit || !(hit === el || el.contains?.(hit) || hit === activationOwner || activationOwner.contains?.(hit)))
    return { status: "overlay_present", reason: hit ? `covered_by_${`${hit.tagName || ""}`.toLowerCase().replace(/[^a-z]/g, "_").slice(0, 20)}` : outside ? "outside_viewport" : "no_hit", ...page() };
  if (disabled(el) || disabled(button) || disabled(labelControl) || disabled(link)) return { status: "stale", ...page() };
  try {
    const view = el.ownerDocument?.defaultView || globalThis;
    const at = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
    const dispatchMouse = (type) => {
      const pointer = type.startsWith("pointer"), EventCtor = pointer && typeof view.PointerEvent === "function" ? view.PointerEvent : view.MouseEvent;
      if (typeof EventCtor !== "function") return;
      const bubbles = !/^(mouseenter|mouseleave|pointerenter|pointerleave)$/u.test(type);
      const init = { bubbles, cancelable: true, composed: true, view, button: 0, ...at,
        ...(pointer ? { pointerId: 1, pointerType: "mouse", isPrimary: true } : {}) };
      el.dispatchEvent(new EventCtor(type, init));
    };
    globalThis.__aiwSubmitHold?.release(); // the one intended submit
    for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown"]) dispatchMouse(type);
    el.focus?.({ preventScroll: true });
    for (const type of ["pointerup", "mouseup"]) dispatchMouse(type);
    el.click();
  } catch { return { status: "stale", ...page() }; }
  return { status: "clicked", ...page() };
}

export function aiFillFormSnapshotInPage() {
  const visible = (el) => {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.display !== "none" && el.getAttribute("aria-hidden") !== "true";
  };
  const clean = (value) => `${value || ""}`.replace(/\s+/g, " ").trim();
  const safeText = (value) => clean(value)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[redacted]")
    .replace(/(?<!\d)(?:\+?\d[\s().-]*){8,15}(?!\d)/gu, "[redacted]")
    .replace(/(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, "[redacted]")
    .replace(/\b(password|passcode|token|secret|api[_ -]?key|cookie|csrf|session|authorization|пароль|токен|ключ)\b\s*[:=]\s*[^ ,;]+/giu, "$1: [redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]");
  const labelsFor = (el) => {
    const out = [];
    if (el.labels) for (const label of el.labels) out.push(label.innerText || label.textContent || "");
    if (el.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === el.id) out.push(label.innerText || label.textContent || "");
    const wrapping = el.closest?.("label"); if (wrapping) out.push(wrapping.innerText || wrapping.textContent || "");
    const labelledBy = clean(el.getAttribute("aria-labelledby"));
    if (labelledBy) for (const id of labelledBy.split(/\s+/)) { const node = document.getElementById(id); if (node) out.push(node.innerText || node.textContent || ""); }
    return [...new Set(out.map(clean).filter(Boolean))];
  };
  const selectorFor = (el) => {
    if (el.id && /^[A-Za-z][\w-]{0,50}$/.test(el.id)) {
      const s = `#${CSS.escape(el.id)}`; if (document.querySelectorAll(s).length === 1) return s;
    }
    for (const attr of ["data-testid", "data-test", "data-qa", "name", "aria-label", "placeholder"]) {
      const value = el.getAttribute(attr);
      if (!value || value.length > 100) continue;
      const s = `${el.tagName.toLowerCase()}[${attr}="${CSS.escape(value)}"]`;
      try { if (document.querySelectorAll(s).length === 1) return s; } catch {}
    }
    const parts = []; let node = el;
    while (node && node.nodeType === 1) {
      let part = node.tagName.toLowerCase();
      const same = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [];
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      parts.unshift(part); const selector = parts.join(" > ");
      try { if (document.querySelectorAll(selector).length === 1) return selector; } catch {}
      node = node.parentElement;
    }
    return "";
  };
  const consentPattern = /consent|terms|conditions|privacy|agree|agreement|policy|gdpr|соглас|услови|правил|политик|згод|умов|правил|політик/iu;
  const termsPattern = /terms?|conditions?|privacy|agreement|policy|gdpr|правил|умов|політик/iu;
  const marketingPattern = /marketing|newsletter|promot|advertis|offers?|updates?|реклам|розсилк|новин|акці|пропозиц/iu;
  const captchaPattern = /captcha|recaptcha|hcaptcha|turnstile|докажите,? что вы не робот|я не робот|підтвердьте,? що ви не робот/iu;
  const url = (() => { try { const u = new URL(location.href); return `${u.origin}${u.pathname}`.slice(0, 500); } catch { return ""; } })();
  const controls = [];
  const candidates = [...document.querySelectorAll('input:not([type="hidden"]),textarea,select,[role="textbox"],[role="checkbox"],[role="switch"],[contenteditable="true"]')]
    .filter((el) => visible(el) && !el.disabled && !el.parentElement?.closest('[contenteditable="true"],[role="textbox"]'))
    .slice(0, 100);
  const radioGroups = new Set();
  for (const el of candidates) {
    const tag = el.tagName.toLowerCase(), type = tag === "input" ? `${el.type || "text"}`.toLowerCase() : tag === "select" ? "select" : tag === "textarea" ? "textarea" : (el.getAttribute("role") || "textbox").toLowerCase();
    if (["button", "submit", "reset", "image", "file"].includes(type)) continue;
    const radio = type === "radio";
    let radioOptions = [], radioGroup = [el];
    if (radio) {
      const groupName = clean(el.getAttribute("name"));
      const groupKey = `${el.form ? selectorFor(el.form) : "document"}:${groupName || selectorFor(el)}`;
      if (radioGroups.has(groupKey)) continue;
      radioGroups.add(groupKey);
      if (groupName) radioGroup = [...document.querySelectorAll(`input[type="radio"][name="${CSS.escape(groupName)}"]`)].filter((item) => item.form === el.form && visible(item) && !item.disabled).slice(0, 30);
      radioOptions = radioGroup.map((item) => ({ value: safeText(item.value).slice(0, 100), label: safeText(labelsFor(item)[0] || item.value).slice(0, 120) }));
    }
    const legend = radio ? el.closest("fieldset")?.querySelector("legend")?.textContent : "";
    const labelText = radio
      ? [el.getAttribute("aria-label"), legend, el.getAttribute("aria-labelledby") && document.getElementById(clean(el.getAttribute("aria-labelledby")))?.textContent, el.getAttribute("name")].find((x) => clean(x))
      : [el.getAttribute("aria-label"), ...labelsFor(el), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name")].find((x) => clean(x));
    const label = safeText(labelText || (radio ? "Обязательный выбор" : "Поле формы")).slice(0, 120);
    const checkbox = type === "checkbox" || type === "switch";
    const requiredTerms = checkbox && (!!el.required || el.getAttribute("aria-required") === "true") && termsPattern.test(label) && !marketingPattern.test(label);
    const consent = checkbox && consentPattern.test(label) && !requiredTerms;
    const selector = selectorFor(el); if (!selector) continue;
    const ref = `f${controls.length + 1}`;
    const options = radio ? radioOptions : tag === "select" ? [...el.options].filter((option) => !option.disabled).slice(0, 30).map((option) => ({ value: safeText(option.value).slice(0, 100), label: safeText(option.label || option.textContent).slice(0, 120) })) : [];
    const checked = radio ? radioGroup.some((item) => !!item.checked) : checkbox ? !!el.checked : undefined;
    const filled = radio || checkbox ? !!checked : type === "password" ? !!el.value : !!clean(el.value ?? el.innerText ?? el.textContent ?? "");
    controls.push({ ref, selector, label: label || "Поле формы", type, kind: requiredTerms ? "terms" : consent ? "consent" : radio ? "radio" : checkbox ? "checkbox" : type === "password" ? "password" : tag === "select" ? "select" : "field",
      required: radio ? radioGroup.some((item) => !!item.required || item.getAttribute("aria-required") === "true") : !!el.required || el.getAttribute("aria-required") === "true", filled, checked,
      options, maxlength: Number(el.maxLength) > 0 ? Math.min(Number(el.maxLength), 512) : undefined,
      minlength: Number(el.minLength) > 0 ? Math.min(Number(el.minLength), 128) : undefined });
  }
  const links = [];
  for (const el of [...document.querySelectorAll('a[href],button,[role="button"]')].filter(visible).slice(0, 120)) {
    const isAnchor = el.tagName.toLowerCase() === "a";
    if (!isAnchor && (el.disabled || el.getAttribute("aria-disabled") === "true" || el.type === "submit" || el.type === "reset")) continue;
    let href = "";
    if (isAnchor) { try { const u = new URL(el.href, location.href); if (["http:", "https:"].includes(u.protocol) && !u.username && !u.password) href = u.href; } catch {} }
    const label = safeText(el.innerText || el.textContent || el.getAttribute("aria-label") || el.title || "").slice(0, 120);
    const selector = selectorFor(el); if (!label || !selector || (isAnchor && !href)) continue;
    links.push({ ref: `l${links.length + 1}`, selector, ...(href ? { href } : {}), text: label, kind: isAnchor ? "link" : "button" });
    if (links.length >= 60) break;
  }
  const captcha = [...document.querySelectorAll('iframe,[class],[id],[aria-label],[title]')].some((el) => {
    const marker = [el.getAttribute("src"), el.getAttribute("class"), el.id, el.getAttribute("aria-label"), el.getAttribute("title")].filter(Boolean).join(" ");
    return captchaPattern.test(marker);
  }) || captchaPattern.test((document.body?.innerText || "").slice(0, 5000));
  const consentFields = controls.filter((control) => ["consent", "terms"].includes(control.kind) && control.required).map(({ ref, label, required, checked }) => ({ ref, label, required, checked }));
  const excerptRoot = document.body?.cloneNode(true);
  if (excerptRoot) for (const el of excerptRoot.querySelectorAll('input,textarea,select,button,[role="textbox"],[role="checkbox"],[role="switch"],[contenteditable="true"]')) el.remove();
  const excerpt = safeText(excerptRoot?.innerText || excerptRoot?.textContent || "").slice(0, 1200);
  return { url, title: safeText(document.title).slice(0, 160), text_excerpt: excerpt,
    controls: controls.map(({ selector: _selector, ...control }) => control),
    links: links.map(({ selector: _selector, href: _href, ...link }) => link),
    captcha, consent_fields: consentFields,
    _refs: { controls: Object.fromEntries(controls.map(({ ref, selector }) => [ref, selector])), links: Object.fromEntries(links.map(({ ref, selector, href, kind }) => [ref, { selector, ...(href ? { href } : {}), kind }])) } };
}

/** The length of the page's text: how long a human would look at it after it opened. */
export function textLengthInPage() { return (document.body?.innerText || "").length; }

/** The title and the text of the page: the condition «текст страницы». */
export function pageTextInPage() { return `${document.title}\n${document.body?.innerText || ""}`; }

/** Capture the current document for a page_html step, excluding credential-bearing controls by construction. */
export function capturePageHtmlInPage({ maxBytes = 1500 * 1024, keepScripts = false } = {}) {
  const root = document.documentElement?.cloneNode?.(true);
  root?.querySelectorAll?.('input[type="password"], input[type="hidden"], input[type="file"]').forEach((input) => {
    input.removeAttribute("value");
    input.value = "";
    input.remove();
  });
  if (!keepScripts) root?.querySelectorAll?.("script").forEach((script) => script.remove());
  const raw = root?.outerHTML || "";
  let html = raw, bytes = new TextEncoder().encode(html), truncated = bytes.byteLength > maxBytes;
  if (truncated) {
    let end = Math.min(raw.length, maxBytes);
    html = raw.slice(0, end); bytes = new TextEncoder().encode(html);
    while (bytes.byteLength > maxBytes && end > 0) { end = Math.max(0, Math.floor(end * maxBytes / bytes.byteLength)); html = raw.slice(0, end); bytes = new TextEncoder().encode(html); }
  }
  // only http(s) links: «javascript:…» in a POST body trips Gloap's firewall; text without unpaired surrogates (valid JSON for PHP)
  const whole = (t) => `${t || ""}`.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  const links = Array.from(document.querySelectorAll("a[href]")).map((anchor) => {
    try { const href = new URL(anchor.href || anchor.getAttribute("href"), location.href).href;
      return /^https?:/i.test(href) ? { href: whole(href), text: whole(`${anchor.innerText || anchor.textContent || ""}`.replace(/\s+/g, " ").trim()).slice(0, 500) } : null; }
    catch { return null; }
  }).filter(Boolean);
  return { url: new URL(location.href).href, title: whole(`${document.title || ""}`.slice(0, 500)), html, links, truncated };
}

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
  const accountChooserAction = /(?:remove profiles from this browser|use another profile|удалить профили из этого браузера|использовать другой профиль|видалити профілі з цього браузера|використати інший профіль)/iu;
  // These short Instagram account labels also occur inside browser profile-management actions.
  // Require an exact accessible name so "Use another profile" cannot satisfy "Profile".
  const exactAccountProfileRole = by === "role" && variants.some((variant) => /^(?:profile|your profile|профиль|профіль)$/iu.test(norm(variant)));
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
    if (accountChooserAction.test(names.join(" "))) continue;
    let score = 0, matchedName = "";
    for (const name of names) {
      const got = norm(name); if (!got) continue;
      for (const want of variants) {
        const expected = norm(want); if (got === expected) { if (score < 2) { score = 2; matchedName = name; } }
        else if (!exactAccountProfileRole && (got.includes(expected) || expected.includes(got))) { if (score < 1) { score = 1; matchedName = name; } }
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

/** Visible social-publisher notices and composer state immediately after submit (Gloap publish evidence). */
export function publicationDiagnosticsInPage({ platform, composerSelector }) {
  const visible = (el) => !!el && !el.hidden && el.getAttribute?.("aria-hidden") !== "true"
    && !!(el.offsetWidth || el.offsetHeight || el.getClientRects?.().length);
  const text = (el, cap = 500) => `${el?.innerText || el?.textContent || ""}`.replace(/\s+/g, " ").trim().slice(0, cap);
  const noticeSet = new Set([...document.querySelectorAll('[role="alert"], [aria-live="assertive"], [data-testid="toast"], [data-testid*="toast" i], [data-testid*="error" i]')]
    .filter(visible).map((el) => text(el)).filter(Boolean));
  if (platform !== "x") for (const el of [...document.querySelectorAll('button, [role="button"]')].filter(visible)) {
    const value = text(el, 120);
    if (/try again|retry|попробовать снова|повторить/iu.test(value)) noticeSet.add(value);
  }
  const notices = [...noticeSet].slice(0, 8);
  const composer = composerSelector ? document.querySelector(composerSelector) : null;
  const composerVisible = visible(composer);
  const composerText = composerVisible ? text(composer, 1200) : "";
  const dialog = composer?.closest?.('[role="dialog"]');
  // X answers a sent post with a toast «Your post was sent. View» whose link is the new post's address (cards 1091, 1746, 1749)
  const toastLinks = [...document.querySelectorAll('[data-testid="toast"] a[href*="/status/"]')].filter(visible)
    .map((a) => `${a.href || a.getAttribute?.("href") || ""}`).filter(Boolean).slice(0, 2);
  return {
    platform: `${platform || ""}`,
    notices,
    composer: { visible: composerVisible, dialog_open: visible(dialog), has_text: !!composerText, text_preview: composerText.slice(0, 180) },
    ...(toastLinks.length ? { toast_links: toastLinks } : {}),
  };
}

/** The HTML of the first card: what the author needs to fix a selector that found nothing. */
export function outerHtmlInPage(item) { return (document.querySelector(item)?.outerHTML || "").replace(/\s+/g, " ").slice(0, 900); }

/** «Состояние страницы»: a challenge (captcha), an error page, a login form, or ok. */
export function pageStateInPage() {
  const body = document.body;
  const bodyText = body?.innerText || "";
  const t = `${document.title} ${bodyText.slice(0, 4000)}`;
  const empty = !!body && !(body.children?.length || 0) && !bodyText.trim();
  // a form's reCAPTCHA in the markup is not a check: freelancermap project pages carry one and no person ever sees it (04.11.2026)
  const visibleText = bodyText.trim();
  const littleContent = visibleText.length < 1500;
  const challengeCopy = /Just a moment|Performing security verification|security verification|security check|checking your browser|verify you are human|проверка безопасности|я не робот|not a robot/i;
  const challengeTitle = challengeCopy.test(document.title || "");
  const challengeTextDominant = challengeCopy.test(visibleText.slice(0, 300));
  const cloudflareChallenge = [...document.querySelectorAll("#cf-challenge-running, #cf-please-wait, #challenge-form, .cf-challenge, [data-cf-challenge], iframe[src*='/cdn-cgi/challenge-platform/']")]
    .some((el) => !el.hidden && el.getAttribute?.("aria-hidden") !== "true" && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects?.().length > 0));
  if (littleContent && (challengeTitle || challengeTextDominant || /cf-challenge/i.test(document.documentElement?.className || "") || cloudflareChallenge)) return "challenge";
  // A puzzle CAPTCHA drawn as a dialog over the page (TikTok «Drag the slider to fit the puzzle», 17.11.2026): the page behind it
  // keeps its skeleton cards, so neither the title nor the amount of text tells it apart — the visible dialog does.
  const puzzleCopy = /drag the slider|fit the puzzle|select 2 objects|rotate the (image|object)|перетащите ползунок|соберите пазл|перетягніть повзунок/i;
  const puzzleCaptcha = [...document.querySelectorAll("[id^='captcha-verify'], [id^='captcha_'], [class*='captcha-verify'], [class*='captcha_verify'], [role=dialog]")]
    .some((el) => !el.hidden && el.getAttribute?.("aria-hidden") !== "true" && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects?.().length > 0)
      && (/captcha/i.test(`${el.id || ""} ${el.getAttribute?.("class") || ""}`) || puzzleCopy.test(`${el.innerText || el.textContent || ""}`.slice(0, 400))));
  if (puzzleCaptcha) return "challenge";
  const loggedOutCopy = /вы вышли из аккаунта|you(?:'|’)ve been logged out/i;
  const savedProfileChooser = /remove profiles from this browser/i.test(visibleText) && /use another profile/i.test(visibleText)
    || /удалить профили из этого браузера/i.test(visibleText) && /использовать другой профиль/i.test(visibleText)
    || /видалити профілі з цього браузера/i.test(visibleText) && /використати інший профіль/i.test(visibleText);
  if (savedProfileChooser) return "login";
  const visibleLoginDialog = [...document.querySelectorAll("[role=dialog]")]
    .some((el) => !el.hidden && el.getAttribute?.("aria-hidden") !== "true"
      && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects?.().length > 0)
      && loggedOutCopy.test(`${el.innerText || el.textContent || ""}`.slice(0, 500)));
  if (visibleLoginDialog || loggedOutCopy.test(visibleText.slice(0, 500))) return "login";
  if (littleContent && /log in to instagram|login to instagram|войдите в instagram|войти в instagram|увійдіть в instagram|увійти в instagram/i.test(visibleText)) return "login";
  if (document.querySelector("input[type=password]")) return "login";
  // An error page is short: a Crewell profile of 6 240 characters (17.11.2026) was «unavailable» because a bare «429» or «ERR_»
  // occurred somewhere in its text — only a page with little content is judged by these words, and the status codes are whole words
  if ((littleContent && /\b(502|503|504) (Bad Gateway|Service|Gateway)|Too Many Requests|\b429\b|Access denied|403 Forbidden|\bERR_[A-Z_]+|сайт недоступен|Service Unavailable/i.test(t)) || !body) return "unavailable";
  if (empty) return "empty";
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

/** «Запрос» from the page itself: task fetches keep site cookies; fixed public data sources may omit them for wildcard CORS. */
export async function fetchInPage(request) {
  const options = typeof request === "string" ? { url: request } : (request && typeof request === "object" ? request : {});
  const url = `${options.url || ""}`;
  const credentials = options.credentials === "omit" ? "omit" : "include";
  const timeout = Math.max(1000, Math.min(60000, Number(options.timeout) || 15000));
  const controller = options.timeout ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
  try {
    const res = await fetch(url, { credentials, ...(controller ? { signal: controller.signal } : {}) });
    const finalUrl = res.url || url;
    if (options.sameHost) {
      let host = "";
      let protocol = "";
      try { const parsed = new URL(finalUrl); host = parsed.hostname.toLowerCase(); protocol = parsed.protocol; } catch {}
      if (protocol !== "https:" || host !== `${options.sameHost}`.toLowerCase()) return { ok: false, status: 0, t: "", url: finalUrl, unsafeRedirect: true };
    }
    const t = await res.text();
    return { ok: res.ok, status: res.status, t: t.slice(0, 500000), url: finalUrl };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** A bounded JSON GET from the current page, restricted to its HTTPS origin and retaining its cookies. */
export async function pageFetchJsonInPage(url) {
  const target = new URL(`${url}`, location.href);
  if (target.origin !== location.origin || target.protocol !== "https:") throw new Error("page_fetch_json only allows same-origin HTTPS GET requests");
  const res = await fetch(target.toString(), { method: "GET", credentials: "include", redirect: "manual", cache: "no-store" });
  if (res.url && new URL(res.url).origin !== location.origin) throw new Error("page_fetch_json refused a cross-origin redirect");
  if (!res.ok) throw new Error(`page_fetch_json returned HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 1024 * 1024) throw new Error("page_fetch_json response exceeds 1 MiB");
  return JSON.parse(text);
}

export function storageGetInPage(k) { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } }

/** «Извлечь»: one value per field from the whole page. */
export function extractInPage(fields) {
  // Serialized alone into the page (page.evaluate): every helper has to live inside this function.
  const articleParagraphText = (root) => {
    const rendered = (element) => {
      for (let node = element; node; node = node.parentElement) {
        if (node.hidden || node.getAttribute?.("aria-hidden") === "true") return false;
        let style;
        try { style = globalThis.getComputedStyle?.(node); } catch {}
        if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse"
          || Number(style.opacity) === 0 || style.contentVisibility === "hidden")) return false;
      }
      return true;
    };
    if (!root || root.closest?.("[hidden], [aria-hidden='true']") || !rendered(root)) return "";
    // «Related stories» and recommendation blocks are prose of other articles: with no text of its own the page counts as unread (card 176).
    const otherStory = (p) => {
      for (let node = p.parentElement; node && node !== root; node = node.parentElement) {
        const names = [...`${node.getAttribute?.("class") || ""} ${node.getAttribute?.("id") || ""}`.split(/\s+/), node.getAttribute?.("data-component") || ""];
        if (names.some((name) => /^(?:related|recommend(?:ed|ations?)?|more-(?:stories|news|articles|from)|read-(?:next|more)|you-may-also|up-next|newsletter)(?:$|[-_])/i.test(name))) return true;
      }
      return false;
    };
    const paragraphs = [...root.querySelectorAll("p")]
      .filter((p) => !p.closest("nav, header, footer, aside, [role='navigation'], [role='menu'], [hidden], [aria-hidden='true']") && rendered(p) && !otherStory(p))
      .map((p) => `${p.innerText || p.textContent || ""}`.replace(/\s+/g, " ").trim())
      .filter((text) => text.length >= 30);
    const text = paragraphs.join("\n\n");
    return text.length >= 80 ? text : "";
  };
  const o = {};
  for (const [name, f] of Object.entries(fields)) {
    const a = f.attr || "text";
    let el = document.querySelector(f.selector);
    let articleText = "";
    if (f.article_body && a === "text") {
      // This field is an authored selector priority list, not a CSS selector group whose first
      // match depends on DOM order. A T176 page often puts its navigation <main> before <article>.
      const selectors = `${f.selector || ""}`.split(",").map((selector) => selector.trim()).filter(Boolean);
      for (const selector of selectors) {
        const candidates = [...document.querySelectorAll(selector)];
        const preferred = candidates.map((candidate) => ({ candidate, text: articleParagraphText(candidate) }))
          .sort((left, right) => right.text.length - left.text.length)[0];
        if (preferred?.text) {
          articleText = preferred.text;
          el = preferred.candidate;
          break;
        }
      }
    }
    const secret = el?.matches?.("input[type=password], input[autocomplete*=password], input[autocomplete=one-time-code], input[type=hidden]");
    const raw = !el || secret ? "" : f.article_body && a === "text" ? articleText : a === "text" ? (el.innerText || "").trim() : a === "html" ? (el.innerHTML || "") : a === "href" ? (el.href || "") : a === "value" ? (el.value || "") : (el.getAttribute(a) || "");
    const cap = Math.max(1, Number(f.max_chars) || (a === "html" ? 200000 : 6000));
    o[name] = raw.slice(0, cap);
    if (f.truncated_as) o[f.truncated_as] = raw.length > cap;
  }
  return o;
}

/** Read only the selected LinkedIn Jobs description pane. The two IDs are compared before returning text so a
 * retained pane from the preceding card can never be mistaken for the requested vacancy. Visible description
 * expanders are clicked only inside that pane; callers must treat every non-full status as unavailable. */
export async function linkedinJobDescriptionInPage() {
  const pathId = (value) => `${value || ""}`.match(/(?:jobs\/view\/|currentJobId=)(\d+)/)?.[1] || "";
  const url = new URL(location.href);
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname) || !/^\/jobs\//.test(url.pathname))
    return { selected_id: "", detail_id: "", stale: false, status: "not_present", text: "" };
  const viewId = pathId(url.pathname), selectedId = url.searchParams.get("currentJobId") || viewId
    || pathId(document.querySelector(".job-card-container--clicked a[href*='/jobs/view/'], [aria-current='page'] a[href*='/jobs/view/']")?.href);
  const pane = document.querySelector(".jobs-search__job-details--wrapper, .jobs-search__job-details, .jobs-details, .scaffold-layout__detail, .job-view-layout, main");
  const paneId = (pane?.matches?.("[data-job-id]") ? pane.getAttribute("data-job-id") : "")
    || pane?.querySelector("[data-occludable-job-id], [data-job-id]")?.getAttribute("data-occludable-job-id")
    || pane?.querySelector("[data-job-id]")?.getAttribute("data-job-id")
    || pathId(pane?.querySelector("a[href*='/jobs/view/']")?.href);
  const detailId = paneId || viewId;
  const stale = !!(selectedId && detailId && selectedId !== detailId);
  const result = (status, text = "") => ({ selected_id: selectedId, detail_id: detailId, stale, status, text });
  if (!pane || stale || !selectedId || !detailId) return result(stale ? "stale" : "not_loaded");
  const selectors = [".jobs-description__content", ".jobs-box__html-content", ".show-more-less-html__markup", "#job-details",
    "article.jobs-description", ".jobs-description", ".top-card-layout__description", ".top-card__description", ".description__text", "[class*='description__text']"];
  const heading = /^(?:about the job|about this job|job description|об этой вакансии|о вакансии|описание вакансии|про вакансію|опис вакансії)$/i;
  const expandLabel = /^(?:(?:…|\.\.\.)\s*)?(?:show more|see more|more|развернуть|розгорнути|показать больше|показать ещё|показать еще|показати більше|показати ще|ще|більше)(?:\s*…)?$/i;
  const findDescription = () => {
    for (const selector of selectors) {
      const node = [...pane.querySelectorAll(selector)].find((candidate) => candidate.isConnected && !candidate.closest("[hidden], [aria-hidden='true']")
        && `${candidate.innerText || candidate.textContent || ""}`.trim());
      if (node) return node;
    }
    const head = [...pane.querySelectorAll("h1,h2,h3,h4,strong,span,div")].find((node) => node.childElementCount <= 1
      && heading.test(`${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim()) && !node.closest("[hidden], [aria-hidden='true']"));
    let section = head?.parentElement || null, own = `${head?.innerText || ""}`.trim().length;
    while (section && section !== pane && `${section.innerText || ""}`.trim().length < own + 40) section = section.parentElement;
    return section && section !== pane ? section : null;
  };
  const expander = (node) => {
    const scope = node?.closest("#job-details, article, .jobs-description, .jobs-box__html-content, .top-card-layout__description, .top-card__description") || node?.parentElement || node;
    return [...(scope?.querySelectorAll("button,[role='button']") || [])].find((button) => button.isConnected && button.getClientRects().length
      && [button.getAttribute("aria-label"), button.getAttribute("title"), button.innerText || button.textContent]
        .some((label) => expandLabel.test(`${label || ""}`.replace(/\s+/g, " ").trim().toLowerCase()))) || null;
  };
  let node = findDescription();
  for (let i = 0; node && i < 3; i++) {
    const more = expander(node); if (!more) break;
    more.click(); await new Promise((resolve) => setTimeout(resolve, 200)); node = findDescription();
  }
  node = findDescription();
  if (!node) return result("not_loaded");
  const clone = node.cloneNode(true);
  clone.querySelectorAll("button,[role='button'],[hidden],[aria-hidden='true']").forEach((control) => control.remove());
  const text = `${clone.innerText || clone.textContent || ""}`.replace(/\r/g, "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  if (!text) return result("not_loaded");
  return result(expander(node) || text.length > 20000 ? "truncated" : "full", text.slice(0, 20000));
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

/** Whether a click targets an editable or interactive form control, including a nested icon or label child. */
export function isFormControlEl(el) {
  const controls = "input,textarea,select,button,[contenteditable='true'],[contenteditable=''],[role=button],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=option],[role=textbox]";
  return !!el && (el.matches?.(controls) || !!el.closest?.(controls) || !!el.closest?.("label")?.control);
}

/** A field that must never be copied into a run report (credentials, codes, card data, or hidden inputs). */
export function isSensitiveFieldEl(el) {
  if (!el) return true;
  if (el.tagName === "IFRAME") {
    try {
      const doc = el.contentDocument;
      if (!doc) return true;
      const editor = doc.querySelector('input,textarea,select,[contenteditable="true"],[role="textbox"]') || doc.body;
      return isSensitiveFieldEl(editor);
    } catch { return true; }
  }
  const metadata = [];
  for (let node = el, depth = 0; node && depth < 4 && node.nodeType === 1; node = node.parentElement, depth++) {
    metadata.push(node.type || "", node.getAttribute?.("autocomplete") || "", node.name || "", node.id || "", node.className || "",
      node.getAttribute?.("role") || "", node.getAttribute?.("data-testid") || "", node.getAttribute?.("data-test") || "",
      node.getAttribute?.("aria-label") || "", node.getAttribute?.("placeholder") || "", node.getAttribute?.("title") || "");
    if (node.tagName === "INPUT" && ["hidden", "password", "file"].includes(`${node.type || ""}`.toLowerCase())) return true;
  }
  const field = el.matches?.("input,textarea,select") ? el : el.closest?.("input,textarea,select,[contenteditable=true],[role=textbox]");
  if (field) {
    metadata.push(...[...(field.labels || [])].map((label) => label.innerText || label.textContent || ""));
    for (const id of `${field.getAttribute?.("aria-labelledby") || ""}`.split(/\s+/u).filter(Boolean)) {
      const label = field.ownerDocument?.getElementById(id);
      if (label) metadata.push(label.innerText || label.textContent || "");
    }
    metadata.push(field.closest?.("label")?.innerText || field.closest?.("label")?.textContent || "");
  }
  return /password|passcode|secret|recovery|backup[\s_-]*code|\bcode\b|token|api[_ -]?key|cookie|csrf|session|authorization|otp|one[\s_-]*time|verification|auth(?:entication)?[\s_-]*code|security[\s_-]*code|\bpin\b|card|credit|\bcc[\s_-]*(?:number|exp|csc|cvc)\b|cvv|cvc|pan|парол|секрет|токен|однораз|\bкод\b|карт(?:а|ки)/iu.test(metadata.join(" "));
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
    const plain = html ? (() => { const parsed = new view.DOMParser().parseFromString(text, "text/html").body; return parsed.innerText ?? parsed.textContent ?? ""; })() : text;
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
      if (html) {
        const parsed = new view.DOMParser().parseFromString(text, "text/html");
        editor.replaceChildren(...[...parsed.body.childNodes].map((node) => doc.importNode(node, true)));
      }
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
      const parsed = new (doc.defaultView || window).DOMParser().parseFromString(raw, "text/html").body; return parsed.innerText ?? parsed.textContent ?? "";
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
  if (a === "label") {
    const labels = [...(el.labels || [])].map((label) => label.innerText || label.textContent || "");
    const labelledBy = `${el.getAttribute?.("aria-labelledby") || ""}`.split(/\s+/).filter(Boolean)
      .map((id) => el.ownerDocument?.getElementById(id)).filter(Boolean).map((node) => node.innerText || node.textContent || "");
    const nearbyCurrency = [];
    const siblings = [...(el.parentElement?.children || [])], index = siblings.indexOf(el);
    const boundary = /^(?:INPUT|TEXTAREA|SELECT|BUTTON|LABEL|FORM)$/i;
    const currencyOnly = /^(?:[A-Z]{3}|грн|ГРН|₴|\$|€|£)$/u;
    for (const direction of [1, -1]) {
      for (let offset = 1; offset <= 2; offset += 1) {
        const node = siblings[index + offset * direction];
        if (!node || boundary.test(node.tagName)) break;
        const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
        if (node.hidden || node.getAttribute?.("aria-hidden") === "true" || style?.display === "none" || style?.visibility === "hidden" || style?.opacity === "0") continue;
        const text = `${node.innerText || node.textContent || ""}`.replace(/\s+/g, " ").trim();
        const className = typeof node.className === "string" ? node.className : "";
        const currency = text.match(/\b[A-Z]{3}\b|грн|ГРН|₴|\$|€|£/u)?.[0] || "";
        if (currency && (currencyOnly.test(text) || /currency|money/i.test(className))) {
          nearbyCurrency.push(currency);
          break;
        }
      }
    }
    return [...labels, ...labelledBy, ...nearbyCurrency, el.getAttribute?.("aria-label") || "", el.getAttribute?.("placeholder") || "", el.getAttribute?.("title") || ""]
      .map((value) => `${value}`.replace(/\s+/g, " ").trim()).filter(Boolean).join(" ").slice(0, 500);
  }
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
