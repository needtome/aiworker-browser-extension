/**
 * Shared, read-only selector inspector used by the node browser and WebExtension.
 * Keep this function self-contained: Playwright and chrome.scripting serialize it into a page.
 */
export function captureElementInspector(options = {}) {
  const doc = options.document || globalThis.document;
  if (!doc) throw new Error("element inspector needs a document");
  const win = options.stateWindow || (options.document ? doc.defaultView : globalThis);
  const clean = (value) => `${value ?? ""}`.replace(/\s+/g, " ").trim();
  const norm = (value) => clean(value).toLocaleLowerCase();
  const accountChooserAction = /(?:remove profiles from this browser|use another profile|удалить профили из этого браузера|использовать другой профиль|видалити профілі з цього браузера|використати інший профіль)/iu;
  const cssValue = (value) => `${value}`.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\n\r\f]/g, " ");
  const count = (selector) => {
    try {
      if (typeof selector !== "string") return semanticMatches(selector).length;
      const xpath = selector.startsWith("xpath=") ? selector.slice(6) : selector;
      if (/^(\/\/|\.\/|\()/.test(xpath)) return doc.evaluate(xpath, doc, null, 7, null).snapshotLength;
      return doc.querySelectorAll(selector).length;
    }
    catch { return 0; }
  };
  const attrSelector = (el, name) => `${el.tagName.toLowerCase()}[${name}="${cssValue(el.getAttribute(name))}"]`;
  const roleOf = (el) => {
    const explicit = clean(el.getAttribute("role")).toLowerCase(); if (explicit) return explicit;
    const tag = el.tagName.toLowerCase(), type = clean(el.getAttribute("type")).toLowerCase();
    if (tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(type))) return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "textarea" || (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "image", "hidden", "file"].includes(type))) return "textbox";
    if (tag === "select") return el.multiple ? "listbox" : "combobox";
    if (tag === "input" && type === "checkbox") return "checkbox";
    if (tag === "input" && type === "radio") return "radio";
    if (el.isContentEditable || el.getAttribute("contenteditable") === "true" || el.getAttribute("role") === "textbox") return "textbox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "p") return "paragraph";
    return "";
  };
  const labelsFor = (el) => {
    const labels = [];
    if (el.labels) for (const label of el.labels) labels.push(label.innerText || label.textContent || "");
    if (el.id) for (const label of doc.querySelectorAll("label[for]")) if (label.htmlFor === el.id) labels.push(label.innerText || label.textContent || "");
    const wrapper = el.closest?.("label"); if (wrapper) labels.push(wrapper.innerText || wrapper.textContent || "");
    const labelledBy = clean(el.getAttribute("aria-labelledby"));
    if (labelledBy) for (const id of labelledBy.split(/\s+/)) { const label = doc.getElementById(id); if (label) labels.push(label.innerText || label.textContent || ""); }
    return [...new Set(labels.map(clean).filter(Boolean))];
  };
  const buttonName = (el) => clean(el.innerText || el.textContent || (el.matches("input[type=button],input[type=submit],input[type=reset]") ? el.value : "") || el.getAttribute("aria-label") || "");
  const accessibleNames = (el) => [...labelsFor(el), clean(el.getAttribute("aria-label")), clean(el.getAttribute("placeholder")), buttonName(el), clean(el.getAttribute("title")), clean(el.getAttribute("name"))].filter(Boolean);
  const candidates = () => [...doc.querySelectorAll('input,textarea,select,button,a[href],[role],[contenteditable],[tabindex]')];
  const textBlocks = () => [...doc.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th")];
  const xpathLiteral = (value) => {
    const text = `${value}`;
    if (!text.includes("'")) return `'${text}'`;
    if (!text.includes('"')) return `"${text}"`;
    return `concat(${text.split("'").map((part, index) => `${index ? `, "'", ` : ""}'${part}'`).join("")})`;
  };
  const semanticMatches = (binding) => {
    if (!binding || typeof binding !== "object") return [];
    const by = `${binding.by || ""}`, variants = Array.isArray(binding.any) ? binding.any.map(clean).filter(Boolean) : [];
    if (!variants.length) return [];
    if (by === "text") return textBlocks().filter((el) => variants.some((text) => norm(el.innerText || el.textContent) === norm(text)));
    const roleWant = (Array.isArray(binding.role) ? binding.role : binding.role ? [binding.role] : []).map(norm);
    const nodes = candidates().filter((el) => {
      const role = roleOf(el);
      if (by === "role" && !roleWant.includes(norm(role))) return false;
      if (by === "button" && !["button", "link"].includes(role)) return false;
      const names = by === "label" ? labelsFor(el)
        : by === "placeholder" ? [clean(el.getAttribute("placeholder"))]
        : by === "aria-label" ? [clean(el.getAttribute("aria-label"))]
        : by === "button" ? [buttonName(el)]
        : by === "name" || by === "role" ? accessibleNames(el) : [];
      if (accountChooserAction.test(names.join(" "))) return false;
      return names.some((name) => variants.some((text) => norm(name) === norm(text)));
    });
    if (by === "button" && nodes.some((el) => roleOf(el) === "button")) return nodes.filter((el) => roleOf(el) === "button");
    return nodes;
  };
  const stableSelector = (el, secretTarget = false) => {
    const id = el.getAttribute("id");
    if (id) { const q = `[id="${cssValue(id)}"]`; if (count(q) === 1) return q; }
    const name = el.getAttribute("name");
    if (name) { const q = attrSelector(el, "name"); if (count(q) === 1) return q; }
    if (secretTarget) return "";
    const attrs = [...el.attributes].filter((a) => a.name.startsWith("data-") && a.value && a.value.length <= 120)
      .sort((a, b) => {
        const priority = (n) => /(?:testid|test|qa|cy|automation|^data-id$)/i.test(n) ? 0 : 1;
        return priority(a.name) - priority(b.name) || a.name.localeCompare(b.name);
      });
    for (const attr of attrs) { const q = attrSelector(el, attr.name); if (count(q) === 1) return q; }
    for (const attr of ["aria-label", "placeholder", "title", "role"]) {
      if (!el.hasAttribute(attr) || !clean(el.getAttribute(attr))) continue;
      const q = attrSelector(el, attr); if (count(q) === 1) return q;
    }
    return "";
  };
  const pathSelector = (el, secretTarget = false) => {
    const chain = [];
    for (let node = el; node?.nodeType === 1; node = node.parentElement) {
      const tag = node.tagName.toLowerCase();
      if (tag === "html") break;
      const segment = (!secretTarget && stableSelector(node)) || (() => {
        const same = node.parentElement ? [...node.parentElement.children].filter((sibling) => sibling.tagName === node.tagName) : [node];
        return same.length === 1 ? tag : `${tag}:nth-of-type(${same.indexOf(node) + 1})`;
      })();
      chain.unshift(segment);
      const joined = chain.join(" > ");
      if (count(joined) === 1) return joined;
      if (segment !== tag && count(joined) > 0) return joined;
    }
    return chain.join(" > ") || "body";
  };
  const secretPattern = /password|passcode|one[\s_-]*time|otp|verification|security[\s_-]*code|credit|\bcard\b|card[\s_-]*(?:number|no\.?|cvv|cvc)|\b(?:cvv|cvc|pan|pin)\b|парол|однораз|код\s*(?:подтверж|безопас)|номер\s*карт|карт/i;
  const secretAutocomplete = new Set(['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-name', 'cc-type', 'one-time-code', 'current-password', 'new-password']);
  const isSecret = (el, labels, text) => {
    const type = clean(el.getAttribute("type")).toLowerCase();
    const autocomplete = clean(el.getAttribute("autocomplete")).toLowerCase().split(/\s+/);
    const markers = [type, el.getAttribute("name"), el.getAttribute("id"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), ...labels, text].filter(Boolean).join(" ");
    return type === "password" || type === "hidden" || autocomplete.some((token) => secretAutocomplete.has(token)) || secretPattern.test(markers);
  };
  const normalizeTarget = (raw) => {
    let el = raw?.nodeType === 3 ? raw.parentElement : raw;
    if (!el || el.nodeType !== 1) return doc.body || doc.documentElement;
    const control = el.closest?.("input,textarea,select,button,a[href],[role=button],[role=link],[role=checkbox],[role=switch],[contenteditable=true]");
    if (control) el = control;
    if (el.tagName === "LABEL") {
      const labelled = el.control || (el.htmlFor ? doc.getElementById(el.htmlFor) : null);
      if (labelled) el = labelled;
    }
    return el;
  };
  const describe = (target) => {
    const el = normalizeTarget(target), tag = el.tagName.toLowerCase(), type = clean(el.getAttribute("type"));
    const labels = labelsFor(el), text = clean(el.innerText || el.textContent).slice(0, 240);
    const role = roleOf(el);
    const secret = isSecret(el, labels, text);
    const name = secret ? "" : labels[0] || clean(el.getAttribute("aria-label")) || clean(el.getAttribute("placeholder")) || buttonName(el) || clean(el.getAttribute("title")) || text;
    const value = secret ? null : tag === "input" && ["checkbox", "radio"].includes(type.toLowerCase()) ? (el.checked ? "Отмечен" : "Не отмечен")
      : (tag === "input" || tag === "textarea" || tag === "select" ? clean(el.value) : el.isContentEditable ? clean(el.innerText || el.textContent) : "");
    const kind = tag === "select" ? "select" : /^(input|textarea)$/.test(tag) && !["checkbox", "radio", "button", "submit", "reset", "image", "hidden", "file"].includes(type.toLowerCase()) ? "fill"
      : role === "button" || role === "link" || role === "checkbox" || role === "switch" || ["button", "a"].includes(tag) ? "click" : "extract";

    let selector = "", basisMatches = 0;
    const direct = secret ? "" : stableSelector(el);
    if (direct) { selector = direct; basisMatches = count(direct); }
    const choices = [];
    if (!selector && !secret && labels.length && /^(input|textarea|select)$/.test(tag)) choices.push({ by: "label", any: [labels[0]] });
    if (!selector && !secret && name && role) {
      const binding = role === "button" ? { by: "button", any: [name] } : { by: "role", role, any: [name] };
      choices.push(binding);
    }
    if (!selector && !secret && tag === "input" && el.getAttribute("name")) choices.push({ by: "name", any: [el.getAttribute("name")] });
    if (!selector && !secret && tag === "a" && name) choices.push({ by: "role", role: "link", any: [name] });
    if (!selector) for (const binding of choices) {
      const matches = semanticMatches(binding);
      if (matches.length === 1 && matches[0] === el) { selector = binding; basisMatches = matches.length; break; }
      if (matches.includes(el)) basisMatches = Math.max(basisMatches, matches.length);
    }
    if (!selector && !secret && ["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre"].includes(tag) && text) {
      const textSelector = `//${tag}[normalize-space(.)=${xpathLiteral(text)}]`;
      basisMatches = count(textSelector);
      if (basisMatches === 1) selector = textSelector;
    }
    if (!selector) { selector = pathSelector(el, secret); basisMatches ||= count(selector); }
    const selectorCount = count(selector);
    const example = { op: kind === "fill" ? "type" : kind, selector };
    if (kind === "fill") example.text = "[укажите значение]";
    else if (kind === "select") example.value = "[укажите значение]";
    else if (kind === "extract") {
      example.fields = { text: { selector, attr: "text" } };
      example.into = "element_text";
    }
    return {
      selector,
      // Also return a DOM locator for extension panels that re-resolve the target after a re-render.
      css_selector: pathSelector(el, secret),
      selectorCount,
      unique: selectorCount === 1,
      basisMatches,
      tag,
      role,
      name: name.slice(0, 160),
      type,
      autocomplete: clean(el.getAttribute("autocomplete")),
      secret,
      ...(secret ? { currentValue: null } : { currentValue: value }),
      step: example,
    };
  };

  if (options.mode === "describe") {
    const target = options.target || (options.targetSelector ? doc.querySelector(options.targetSelector) : null);
    if (!target) throw new Error("element inspector target was not found");
    return describe(target);
  }
  const stateKey = "__AIW_PRO_ELEMENT_INSPECTOR__";
  const state = win[stateKey] || (win[stateKey] = Object.create(null));
  const requestId = `${options.requestId || "default"}`;
  if (options.mode === "read") {
    const entry = state[requestId];
    return entry?.done ? { done: true, description: entry.description } : entry?.cancelled ? { cancelled: true } : null;
  }
  const remove = (entry, removeHighlight = true) => {
    if (!entry) return;
    doc.removeEventListener("pointermove", entry.onMove, true);
    doc.removeEventListener("keydown", entry.onKey, true);
    win.removeEventListener("click", entry.onClick, true);
    if (removeHighlight) entry.overlay?.remove();
  };
  if (options.mode === "cancel") { remove(state[requestId]); delete state[requestId]; return { cancelled: true }; }
  if (options.mode !== "install") return { error: "unknown element inspector mode" };
  remove(state[requestId]);
  const overlay = doc.createElement("div");
  overlay.setAttribute("aria-hidden", "true");
  overlay.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #2563eb;border-radius:3px;background:rgba(37,99,235,.12);box-sizing:border-box;display:none";
  const caption = doc.createElement("span");
  caption.style.cssText = "position:absolute;left:-2px;bottom:100%;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:3px 6px;background:#1d4ed8;color:white;border-radius:3px 3px 0 0;font:12px/1.3 Arial,sans-serif";
  overlay.appendChild(caption);
  (doc.documentElement || doc.body).appendChild(overlay);
  const entry = { done: false, description: null, overlay, onMove: null, onClick: null };
  const mark = (el) => {
    if (!el || el === overlay || overlay.contains(el)) return;
    const rect = el.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = `${Math.max(0, rect.left)}px`; overlay.style.top = `${Math.max(0, rect.top)}px`;
    overlay.style.width = `${Math.max(4, rect.width)}px`; overlay.style.height = `${Math.max(4, rect.height)}px`;
    caption.textContent = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`;
    entry.highlighted = el;
  };
  entry.onMove = (event) => mark(normalizeTarget(event.target));
  entry.onKey = (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    entry.cancelled = true; remove(entry);
  };
  entry.onClick = (event) => {
    if (overlay.contains(event.target)) return;
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    const picked = normalizeTarget(event.target);
    mark(picked);
    entry.description = describe(picked); entry.done = true;
    remove(entry, false);
  };
  state[requestId] = entry;
  doc.addEventListener("pointermove", entry.onMove, true);
  doc.addEventListener("keydown", entry.onKey, true);
  // Stop the selected click before it reaches the site's document or target listeners.
  win.addEventListener("click", entry.onClick, true);
  return { installed: true, requestId };
}
