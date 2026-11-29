/** Shared fallback name for form controls without an explicit accessible name. */
export const fieldCaption = (x) => {
  if (!x?.matches?.('textarea,select,input:not([type="hidden"])')) return "";
  const doc = x.ownerDocument;
  const tidy = (value) => `${value || ""}`.replace(/\s+/g, " ").trim().replace(/[\s*:]+$/, "");
  const useful = (value) => { const text = tidy(value); return text.length >= 2 && text.length <= 100 && !/^\d+\s*\/\s*\d+$/.test(text) ? text : ""; };
  const labels = [...(x.labels || [])].map((label) => label.innerText || label.textContent || "");
  if (x.id) for (const label of doc.querySelectorAll("label[for]")) if (label.htmlFor === x.id) labels.push(label.innerText || label.textContent || "");
  const ids = `${x.getAttribute("aria-labelledby") || ""}`.trim();
  if (ids) for (const id of ids.split(/\s+/)) { const label = doc.getElementById(id); if (label) labels.push(label.innerText || label.textContent || ""); }
  const label = labels.map(useful).find(Boolean); if (label) return label;
  const file = (x.getAttribute("type") || "").toLowerCase() === "file";
  if (!file) for (let n = x.parentElement, depth = 0; n && n !== doc?.body && depth < 8; n = n.parentElement, depth++) {
    if (!n.matches?.(".v-input,.v-text-field")) continue;
    const vLabel = [...n.querySelectorAll(".v-label")].find((item) => item.getClientRects().length);
    const text = vLabel && useful(vLabel.innerText || vLabel.textContent); if (text) return text;
  }
  for (let n = x, depth = 0; n && n !== doc?.body && depth < 8; n = n.parentElement, depth++) {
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

/** Page-world fingerprint shared by browser snapshots and MCP action resolution. */
export const elementFingerprint = (element, suppliedName = null, caption = null) => {
  const doc = element.ownerDocument;
  const clean = (value, limit = 200) => `${value || ""}`.replace(/\s+/g, " ").trim().slice(0, limit);
  const hash = (value) => {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) { h ^= value.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, "0");
  };
  const role = (element.getAttribute("role") || "").toLowerCase();
  const tag = element.tagName.toLowerCase();
  const editorRoot = (frame) => {
    if (frame?.tagName !== "IFRAME") return null;
    try { const frameDoc = frame.contentDocument, body = frameDoc?.body; return body ? (frameDoc.querySelector('[contenteditable="true"],[contenteditable=""],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') || (body.isContentEditable || frameDoc.designMode === "on" ? body : null)) : null; }
    catch { return null; }
  };
  const richEditable = (node) => !!node && !node.matches?.("input,textarea") && (node.isContentEditable
    || (node.hasAttribute("contenteditable") && node.getAttribute("contenteditable") !== "false")
    || (node.getAttribute("role") || "").toLowerCase() === "textbox"
    || (node.matches?.('.ProseMirror,.ql-editor,.ck-editor__editable,body#tinymce') && node.isContentEditable) || !!editorRoot(node));
  const editorName = (node) => {
    const labels = (field) => {
      const out = [];
      if (field.labels) for (const label of field.labels) out.push(label.innerText || label.textContent || "");
      if (field.id) for (const label of doc.querySelectorAll("label[for]")) if (label.htmlFor === field.id) out.push(label.innerText || label.textContent || "");
      const wrapper = field.closest?.("label"); if (wrapper) out.push(wrapper.innerText || wrapper.textContent || "");
      const ids = clean(field.getAttribute("aria-labelledby"));
      if (ids) for (const id of ids.split(/\s+/)) { const label = doc.getElementById(id); if (label) out.push(label.innerText || label.textContent || ""); }
      return out.map((value) => clean(value)).filter(Boolean);
    };
    let region = node, backing = null;
    for (let depth = 0; region && depth < 6 && !backing; depth++, region = region.parentElement) {
      const fields = [...(region.querySelectorAll?.("textarea") || [])].filter((field) => field !== node);
      if (!fields.length) continue;
      const distance = (a, b) => { const seen = new Map(); let current = a, count = 0; while (current) { seen.set(current, count++); current = current.parentElement; } current = b; count = 0; while (current && !seen.has(current)) { count++; current = current.parentElement; } return current ? count + seen.get(current) : 999; };
      backing = fields.sort((a, b) => distance(node, a) - distance(node, b))[0];
    }
    return [node.getAttribute("aria-label"), node.getAttribute("placeholder"), ...labels(node), backing?.getAttribute("aria-label"), backing?.getAttribute("placeholder"),
      ...(backing ? labels(backing) : []), node.getAttribute("title"), node.getAttribute("name")].map((value) => clean(value)).find(Boolean) || "";
  };
  const rowSelector = '[role="row"],[role="listitem"],tr,li,article,[role="article"],[data-thread-id],[data-message-id],.zA';
  const hostname = doc?.defaultView?.location?.hostname || globalThis.location?.hostname || "";
  const gmailRow = /(^|\.)mail\.google\.com$/i.test(hostname) && element.classList.contains("zA");
  const rowLevel = /^(row|listitem|article|link|tab|treeitem|gridcell)$/.test(role) || element.matches('tr,li,article,[role="article"]') || gmailRow;
  const labelledBy = (node) => `${node.getAttribute("aria-labelledby") || ""}`.split(/\s+/).filter(Boolean)
    .map((id) => doc?.getElementById(id)?.innerText || doc?.getElementById(id)?.textContent || "").filter(Boolean).join(" ");
  const dataLabel = [...(element.attributes || [])].find((attribute) => /^data-/i.test(attribute.name) && /(?:label|name|title|tooltip|avatar|icon)/i.test(attribute.name))?.value;
  const labelledFor = element.id ? [...doc.querySelectorAll("label[for]")].find((label) => label.htmlFor === element.id)?.innerText : "";
  const explicit = richEditable(element) ? editorName(element) : clean(element.getAttribute("aria-label") || labelledBy(element) || element.getAttribute("title") || element.getAttribute("data-tooltip")
    || element.getAttribute("data-original-title") || element.getAttribute("data-bs-original-title") || element.getAttribute("alt")
    || dataLabel || element.placeholder || element.labels?.[0]?.innerText || labelledFor || "");
  let name = explicit;
  if (!name) {
    const icon = element.querySelector?.("img[alt],svg[aria-label],i[title],svg title");
    name = clean(icon?.getAttribute?.("aria-label") || icon?.getAttribute?.("alt") || icon?.getAttribute?.("title") || icon?.textContent || "");
  }
  if (!name && rowLevel) {
    const copy = element.cloneNode(true);
    copy.querySelectorAll("button,[role=button],[role=menuitem],svg,[aria-hidden=true]").forEach((node) => node.remove());
    name = clean(copy.innerText || copy.textContent, 160);
  }
  name ||= clean(element.innerText || element.textContent, 160);
  if (!name && element.matches?.('input[type="button"],input[type="submit"],input[type="reset"],input[type="image"]'))
    name = clean(element.value || element.getAttribute("value"), 160);
  if (!name && element.matches?.('textarea,select,input:not([type="hidden"])')) name = (caption || globalThis.__aiwFieldCaption)?.(element) || "";
  name ||= (element.getAttribute("name") || "").trim().slice(0, 160);
  if (!name && (element.matches?.("img,svg,i") || element.closest?.('a[href],button,[role="button"],[data-toggle="dropdown"],[data-bs-toggle],.dropdown-toggle')
    || element.matches?.('.dropdown-toggle,[data-toggle="dropdown"],[data-bs-toggle]'))) name = "(icon avatar)";
  if (suppliedName !== null && suppliedName !== undefined) name = clean(suppliedName, 200);
  const root = element.matches(rowSelector) ? element : element.closest(rowSelector) || element.parentElement || element;
  const bits = [];
  let node = element, depth = 0;
  while (node && node !== doc?.body && depth++ < 8) {
    const stable = [node.id, node.getAttribute("role"), node.getAttribute("data-testid"), node.getAttribute("data-thread-id"),
      node.getAttribute("data-message-id"), node.getAttribute("data-legacy-thread-id"), node.getAttribute("data-legacy-message-id"), node.getAttribute("href")]
      .filter(Boolean).join("|");
    bits.push(`${node.tagName.toLowerCase()}:${[...node.classList].slice(0, 2).join(".")}:${stable}`);
    if (node === root) break;
    node = node.parentElement;
  }
  const copy = root?.cloneNode?.(true);
  copy?.querySelectorAll?.('[contenteditable],[role="textbox"],.ProseMirror,.ql-editor,.ck-editor__editable,iframe')
    .forEach((node) => node.remove());
  const rowText = clean(copy?.innerText || copy?.textContent, 500);
  const hrefs = [...(root?.querySelectorAll?.("a[href]") || [])].slice(0, 8).map((anchor) => anchor.href).join("|");
  return { role: role || (tag === "a" ? "link" : tag), name,
    path_hash: hash(`${bits.reverse().join("/")}::${rowText}::${hrefs}::${name}`), tag,
    type: (element.getAttribute("type") || "").toLowerCase() };
};

// Functions sent to page.evaluate/executeScript are serialized and cannot retain ESM imports.
export const elementFingerprintSource = elementFingerprint.toString();
