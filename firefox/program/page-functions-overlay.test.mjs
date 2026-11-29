import test from "node:test";
import assert from "node:assert/strict";
import { interruptionInPage as runInterruptionInPage, interruptionTargetInPage as runInterruptionTargetInPage } from "./page-functions.mjs";

const interruptionInPage = (arg = {}) => runInterruptionInPage({ ...arg, isolatedWorldToken: globalThis.__aiwInterruptionWorldToken });
const interruptionTargetInPage = (arg = {}) => runInterruptionTargetInPage({ ...arg, isolatedWorldToken: globalThis.__aiwInterruptionWorldToken });

const bounds = { left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 };

function setConnected(node, connected) { node.isConnected = connected; for (const child of node.children || []) setConnected(child, connected); }

class NodeBase {
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index < 0) throw new Error("node is not a child");
    if (Array.isArray(this.roots)) {
      const rootIndex = this.roots.indexOf(child), extraIndex = this.extra.indexOf(child);
      if (rootIndex >= 0) this.roots.splice(rootIndex, 1); else if (extraIndex >= 0) this.extra.splice(extraIndex, 1);
    }
    this.children.splice(index, 1); child.parentNode = null; child.parentElement = null; setConnected(child, false); return child;
  }
}

class Element extends NodeBase {
  constructor({ tag = "DIV", attrs = {}, text = "", children = [], onClick = null, connected = true } = {}) {
    super();
    this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.textContent = text; this.innerText = text;
    this.children = children; this.parentElement = null; this.parentNode = null; this.isConnected = connected; this.disabled = false; this.nodeType = 1;
    this.value = attrs.value || ""; this.events = [];
    this.rect = { ...bounds }; this.onClick = onClick; this.form = null; this.method = this.attrs.method || "get";
    for (const child of children) { child.parentElement = this; child.parentNode = this; }
  }
  get id() { return this.attrs.id || ""; }
  get className() { return this.attrs.class || ""; }
  get type() {
    if (this.tagName === "BUTTON") return ["submit", "reset", "button"].includes(`${this.attrs.type || ""}`.toLowerCase())
      ? `${this.attrs.type}`.toLowerCase() : "submit";
    return this.tagName === "INPUT" ? `${this.attrs.type || "text"}`.toLowerCase() : undefined;
  }
  get open() { return this.tagName === "DIALOG" && Object.hasOwn(this.attrs, "open"); }
  set open(value) { if (value) this.attrs.open = ""; else delete this.attrs.open; }
  get attributes() { return Object.entries(this.attrs).map(([name, value]) => ({ name, value: `${value}` })); }
  get href() { return this.attrs.href ? new URL(this.attrs.href, globalThis.document.baseURI).href : ""; }
  get action() { return new URL(this.attrs.action || globalThis.document.baseURI, globalThis.document.baseURI).href; }
  get outerHTML() { return `<${this.tagName.toLowerCase()} ${Object.entries(this.attrs).map(([k, v]) => `${k}=${v}`).join(" ")}>${this.textContent}${this.children.map((c) => c.outerHTML).join("")}</${this.tagName.toLowerCase()}>`; }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  hasAttribute(name) { return Object.hasOwn(this.attrs, name); }
  getBoundingClientRect() { return this.rect; }
  scrollIntoView() { this.scrolledIntoView = true; this.rect = { ...bounds }; }
  matches(selector) {
    if (selector === "*") return true;
    if (selector === "label") return this.tagName === "LABEL";
    if (selector === "button") return this.tagName === "BUTTON";
    if (selector === "form") return this.tagName === "FORM";
    if (selector === "a[href]") return this.tagName === "A" && this.hasAttribute("href");
    if (selector === "button,input[type=submit],input[type=image]" || selector === "input[type=submit],input[type=image]")
      return this.tagName === "BUTTON" || this.tagName === "INPUT" && ["submit", "image"].includes(this.getAttribute("type"));
    if (selector === "dialog[open]") return this.tagName === "DIALOG" && this.open;
    if (selector === "dialog") return this.tagName === "DIALOG";
    if (selector === "base[href]") return this.tagName === "BASE" && this.hasAttribute("href");
    if (selector === "base[target]") return this.tagName === "BASE" && this.hasAttribute("target");
    if (selector.includes("[role=\"dialog\"]") || selector.includes("[role='dialog']")) return this.attrs.role === "dialog";
    if (selector.includes("[role=\"alertdialog\"]") || selector.includes("[role='alertdialog']")) return this.attrs.role === "alertdialog";
    if (selector.includes("[aria-modal=\"true\"]")) return this.attrs["aria-modal"] === "true";
    if (selector.includes("[role=\"alert\"]")) return this.attrs.role === "alert";
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1));
    if (/^\[data-testid/.test(selector)) return !!this.attrs["data-testid"];
    if (/^\[aria-label/.test(selector)) return !!this.attrs["aria-label"];
    if (/^\[aria-live/.test(selector)) return !!this.attrs["aria-live"];
    return false;
  }
  querySelectorAll(selector) {
    const groups = selector.split(",").map((part) => part.trim());
    return this.children.flatMap((child) => [...(groups.some((group) => child.matches(group)) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) {
    const groups = selector.split(",").map((part) => part.trim());
    for (let node = this; node; node = node.parentElement) if (groups.some((part) => node.matches(part))) return node;
    return null;
  }
  contains(other) { return this === other || this.children.some((child) => child.contains(other)); }
  focus() {}
  dispatchEvent(event) { this.events.push(event.type); this.onEvent?.(event); return true; }
  click() { this.events.push("click"); this.onClick?.(this); }
}

class Document extends NodeBase {
  constructor(roots = [], extra = [], baseURI = "https://example.test/posts") {
    super();
    this.roots = roots; this.extra = extra; this.nodeType = 9; this.baseURI = baseURI;
    this.children = [...roots, ...extra];
    for (const root of this.children) { root.parentElement = null; root.parentNode = this; }
  }
  removeChild(child) {
    const rootsIndex = this.roots.indexOf(child), extraIndex = this.extra.indexOf(child);
    if (rootsIndex < 0 && extraIndex < 0) throw new Error("node is not a child");
    if (rootsIndex >= 0) this.roots.splice(rootsIndex, 1); else this.extra.splice(extraIndex, 1);
    this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; setConnected(child, false); return child;
  }
  querySelectorAll(selector) {
    const groups = selector.split(",").map((part) => part.trim());
    return [...this.roots, ...this.extra].flatMap((node) => [...(groups.some((group) => node.matches(group)) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getElementById(id) { return this.querySelectorAll(`#${id}`)[0] || null; }
  elementFromPoint() { return this.hitTest || this.getElementById("target") || this.querySelector("button") || this.querySelector("a[href]"); }
}

async function withPage(doc, callback, url = "https://example.test/posts", openSetterBehavior = null, styleOverride = null) {
  const old = { document: globalThis.document, location: globalThis.location, style: globalThis.getComputedStyle, dialog: globalThis.HTMLDialogElement, Node: globalThis.Node,
    button: globalThis.HTMLButtonElement, input: globalThis.HTMLInputElement, textarea: globalThis.HTMLTextAreaElement,
    mouse: globalThis.MouseEvent, pointer: globalThis.PointerEvent, worldToken: globalThis.__aiwInterruptionWorldToken,
    elementOpen: Object.getOwnPropertyDescriptor(Element.prototype, "open") };
  globalThis.document = doc;
  globalThis.__aiwInterruptionWorldToken = "test-isolated-world";
  Object.defineProperty(Element.prototype, "open", {
    get() { return this.tagName === "DIALOG" && Object.hasOwn(this.attrs, "open"); },
    set(value) {
      if (openSetterBehavior) openSetterBehavior.call(this, value);
      else if (value) this.attrs.open = "";
      else delete this.attrs.open;
    },
  });
  globalThis.location = { href: url };
  globalThis.getComputedStyle = (node) => styleOverride?.(node) || ({ visibility: "visible",
    display: node?.tagName === "DIALOG" && !node.open ? "none" : "block", position: "fixed", zIndex: "100", opacity: "1", pointerEvents: "auto" });
  globalThis.HTMLDialogElement = { prototype: Element.prototype };
  globalThis.HTMLButtonElement = { prototype: Element.prototype };
  const inputPrototype = {};
  Object.defineProperty(inputPrototype, "value", { set(value) { this.value = `${value}`; } });
  globalThis.HTMLInputElement = { prototype: inputPrototype };
  globalThis.HTMLTextAreaElement = { prototype: inputPrototype };
  class SyntheticMouseEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  globalThis.MouseEvent = SyntheticMouseEvent;
  globalThis.PointerEvent = SyntheticMouseEvent;
  globalThis.Node = NodeBase;
  try { return await callback(); }
  finally {
    Object.defineProperty(Element.prototype, "open", old.elementOpen);
    for (const [name, value] of Object.entries({ document: old.document, location: old.location, getComputedStyle: old.style,
      HTMLDialogElement: old.dialog, HTMLButtonElement: old.button, HTMLInputElement: old.input, HTMLTextAreaElement: old.textarea,
      MouseEvent: old.mouse, PointerEvent: old.pointer, Node: old.Node })) {
      if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
    }
    if (old.worldToken === undefined) delete globalThis.__aiwInterruptionWorldToken; else globalThis.__aiwInterruptionWorldToken = old.worldToken;
  }
}

const rule = (action = {}) => ({ id: "notice-close", match: { selector: ".notice", text: "Privacy notice" },
  action: { type: "close", selector: ".close", ...action }, max_times: 1 });
function notice(label = "Close", attrs = {}) {
  const root = new Element({ tag: "DIALOG", attrs: { open: "", class: "notice" }, text: "Privacy notice" });
  const button = new Element({ tag: "BUTTON", attrs: { class: "close", "aria-label": label, type: "button", ...attrs } });
  root.children.push(button); button.parentElement = root;
  return { root, button };
}

test("a declared close requires the exact preflight fingerprint", async () => {
  const pair = notice(); let closes = 0;
  const result = await withPage(new Document([pair.root]), () => interruptionInPage({ handler: rule(), act: true }), "https://example.test/posts",
    null);
  assert.equal(result.status, "stale");
  assert.equal(closes, 0);
  assert.equal(pair.root.open, true);
});

test("native dialog closure never clicks controls or fires the page close handler and proves disappearance", async () => {
  const pair = notice(); let clicks = 0, closes = 0;
  pair.root.attrs.onclose = "saveDecision()";
  pair.button.onClick = () => { clicks++; };
  const doc = new Document([pair.root]);
  await withPage(doc, async () => {
    const expected = await interruptionInPage({ handler: rule() });
    const result = await interruptionInPage({ handler: rule(), handlers: [rule()], expected, act: true });
    assert.equal(result.status, "closed");
    assert.equal(result.page_fingerprint, expected.page_fingerprint);
    assert.equal(result.url, expected.url);
  });
  assert.equal(clicks, 0);
  assert.equal(closes, 0);
  assert.equal(pair.root.isConnected, true, "closing the dialog leaves descendant custom elements connected");
  assert.equal(pair.root.open, false, "the native open state proves the overlay closed without dispatching the page close event");
});

test("generic OK, Got it, ambiguous X, and inconsistent close labels are rejected", async () => {
  for (const [aria, text] of [["OK", "OK"], ["Got it", "Got it"], ["X", "X"], ["Close", "OK"]]) {
    const pair = notice(aria); pair.button.textContent = text; pair.button.innerText = text;
    const result = await withPage(new Document([pair.root]), async () => {
      const expected = await interruptionInPage({ handler: rule() });
      return interruptionInPage({ handler: rule(), expected, act: true });
    });
    assert.equal(result.status, "unsafe", `${aria}/${text}`);
    assert.equal(pair.root.open, true);
  }
});

test("consent, JS-backed, and framework controls are rejected", async () => {
  for (const attrs of [{ "data-consent": "accept" }, { onclick: "acceptCookies()" }, { "ng-click": "acceptConsent()" },
    { "data-dismiss": "modal" }, { name: "accept", value: "consent" }, { command: "show-modal" },
    { commandfor: "consent-dialog" }, { popovertarget: "consent-popover" },
    { "x-on:click.prevent": "acceptCookies()" }, { "@click.stop": "acceptCookies()" }, { "v-on:click.once": "acceptCookies()" },
    { "wire:click": "acceptCookies" }, { "data-action": "cookie-consent#accept" }]) {
    const pair = notice("Close", attrs);
    const result = await withPage(new Document([pair.root]), async () => {
      const expected = await interruptionInPage({ handler: rule() });
      return interruptionInPage({ handler: rule(), expected, act: true });
    });
    assert.equal(result.status, "unsafe", JSON.stringify(attrs));
    assert.equal(pair.root.open, true);
  }
});

test("referenced consent labels, compound roles, and custom elements block dismissal", async () => {
  for (const attribute of ["aria-labelledby", "aria-describedby"]) {
    const pair = notice("Close", { [attribute]: "accept-copy" });
    const referenced = new Element({ tag: "SPAN", attrs: { id: "accept-copy", hidden: "" }, text: "Accept cookies" });
    const result = await withPage(new Document([pair.root], [referenced]), async () => {
      const expected = await interruptionInPage({ handler: rule() });
      return interruptionInPage({ handler: rule(), expected, act: true });
    });
    assert.equal(result.status, "unsafe", `${attribute} contributes to the accessible control label`);
    assert.equal(pair.root.open, true);
  }

  const imageLabel = notice("Close", { "aria-labelledby": "accept-image" });
  const image = new Element({ tag: "IMG", attrs: { id: "accept-image", alt: "Accept cookies" } });
  const imageLabelResult = await withPage(new Document([imageLabel.root], [image]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  });
  assert.equal(imageLabelResult.status, "unsafe", "an image alternative text in an accessible reference is not treated as a close label");
  assert.equal(imageLabel.root.open, true);

  const root = new Element({ tag: "DIALOG", attrs: { open: "", class: "notice" }, text: "Privacy notice" });
  const owner = new Element({ tag: "DIV", attrs: { role: "button checkbox" }, children: [
    new Element({ tag: "BUTTON", attrs: { class: "close", type: "button", "aria-label": "Close" } }),
  ] });
  root.children.push(owner); owner.parentElement = root; owner.parentNode = root;
  const compoundRole = await withPage(new Document([root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
  assert.equal(compoundRole.status, "unsafe", "every token in a compound ARIA role is considered");

  const stateful = notice("Close", { role: "checkbox", "aria-checked": "false" });
  const statefulResult = await withPage(new Document([stateful.root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
  assert.equal(statefulResult.status, "unsafe", "native button role overrides and ARIA state are not treated as close controls");

  const custom = notice();
  const customElement = new Element({ tag: "SCRIPTED-CLOSE", text: "" });
  custom.root.children.push(customElement); customElement.parentElement = custom.root; customElement.parentNode = custom.root;
  const customResult = await withPage(new Document([custom.root]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  });
  assert.equal(customResult.status, "unsafe", "removing a dialog with custom descendants can run disconnectedCallback");
  assert.equal(custom.root.isConnected, true);

  const customizedButton = notice("Close", { is: "scripted-close" });
  const customizedResult = await withPage(new Document([customizedButton.root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
  assert.equal(customizedResult.status, "unsafe", "customized built-in controls are never removed with the dialog");

  const customPrototype = notice();
  Object.setPrototypeOf(customPrototype.button, Object.create(Element.prototype));
  const customPrototypeResult = await withPage(new Document([customPrototype.root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
  assert.equal(customPrototypeResult.status, "unsafe", "customized built-in controls are rejected even if their is attribute is removed");
});

test("a close button nested in an ARIA consent or scripted activation owner is rejected", async () => {
  for (const attrs of [{ role: "button", "aria-label": "Accept terms" }, { onclick: "acceptTerms()" }]) {
    const root = new Element({ tag: "DIALOG", attrs: { open: "", class: "notice" }, text: "Privacy notice" });
    const owner = new Element({ tag: "DIV", attrs, children: [new Element({ tag: "BUTTON", attrs: { class: "close", type: "button", "aria-label": "Close" } })] });
    root.children.push(owner); owner.parentElement = root; owner.parentNode = root;
    const result = await withPage(new Document([root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
    assert.equal(result.status, "unsafe");
  }
});

test("a form-associated native dialog is rejected", async () => {
  const pair = notice();
  const form = new Element({ tag: "FORM", attrs: { action: "/publish", method: "post" }, children: [pair.button] });
  pair.root.children = [form]; form.parentElement = pair.root; pair.button.parentElement = form; pair.button.form = form;
  const result = await withPage(new Document([pair.root]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  });
  assert.equal(result.status, "unsafe");
  assert.equal(pair.root.open, true);
});

test("modal and customized native dialogs are rejected before touching the page", async () => {
  const modal = notice();
  const originalMatches = modal.root.matches.bind(modal.root);
  modal.root.matches = (selector) => selector === ":modal" || originalMatches(selector);
  const modalResult = await withPage(new Document([modal.root]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  });
  assert.equal(modalResult.status, "unsafe");
  assert.equal(modal.root.open, true, "native open-attribute removal would leave a modal dialog's document blocked");

  const customized = notice();
  Object.setPrototypeOf(customized.root, Object.create(Element.prototype));
  const customizedResult = await withPage(new Document([customized.root]), () => interruptionInPage({ handler: rule(), handlers: [rule()], act: false }));
  assert.equal(customizedResult.status, "unsafe", "a customized dialog's attribute callbacks are not invoked");
});

test("same-markup replacement document invalidates a checked overlay", async () => {
  const before = notice();
  const expected = await withPage(new Document([before.root]), () => interruptionInPage({ handler: rule() }));
  const replacement = notice(); let closes = 0;
  const result = await withPage(new Document([replacement.root]), () => interruptionInPage({ handler: rule(), expected, handlers: [rule()], act: true }),
    "https://example.test/posts", function () { closes++; this.open = false; });
  assert.equal(result.status, "stale");
  assert.equal(closes, 0);
  assert.equal(replacement.root.open, true);
});

test("dialog closure never invokes page removeChild overrides", async () => {
  const pair = notice(); let removes = 0;
  const doc = new Document([pair.root]);
  const originalRemoveChild = NodeBase.prototype.removeChild;
  const result = await withPage(doc, async () => {
    NodeBase.prototype.removeChild = new Proxy(originalRemoveChild, { apply(target, receiver, args) {
      removes++; return Reflect.apply(target, receiver, args);
    } });
    try {
      const expected = await interruptionInPage({ handler: rule() });
      return await interruptionInPage({ handler: rule(), expected, act: true });
    } finally { NodeBase.prototype.removeChild = originalRemoveChild; }
  });
  assert.equal(result.status, "closed");
  assert.equal(removes, 0);
  assert.equal(pair.root.isConnected, true);
  assert.equal(pair.root.open, false);
});

test("an open setter that only changes text does not prove dismissal", async () => {
  const pair = notice(); let setterCalls = 0;
  const doc = new Document([pair.root]);
  const result = await withPage(doc, async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  }, "https://example.test/posts", function () {
    setterCalls++; this.textContent = "Updated notice"; this.innerText = "Updated notice";
  });
  assert.equal(result.status, "close_failed");
  assert.equal(setterCalls, 1);
  assert.equal(pair.root.isConnected, true);
  assert.equal(pair.root.open, true);
});

test("an unrelated static aria-live region does not block verified close or target click", async () => {
  const pair = notice();
  const live = new Element({ attrs: { "aria-live": "polite" }, text: "Ready" });
  const doc = new Document([pair.root, live]);
  const closed = await withPage(doc, async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, handlers: [rule()], act: true });
  });
  assert.equal(closed.status, "closed");

  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" });
  let clicks = 0; target.onClick = () => { clicks++; };
  const targetDoc = new Document([live, target]);
  const clicked = await withPage(targetDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return interruptionTargetInPage({ selector: "#target", expected, click: true });
  });
  assert.equal(clicked.status, "clicked");
  assert.equal(clicks, 1);
});

test("a closed dialog that CSS keeps visible still blocks success", async () => {
  const pair = notice();
  const doc = new Document([pair.root]);
  const result = await withPage(doc, async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return await interruptionInPage({ handler: rule(), expected, act: true });
  }, "https://example.test/posts", null, () => ({ visibility: "visible", display: "block", position: "fixed", zIndex: "100", opacity: "1", pointerEvents: "auto" }));
  assert.equal(result.status, "close_failed");
  assert.equal(pair.root.isConnected, true);
  assert.equal(pair.root.open, false);
});

test("a replacement overlay after close fails even with different text", async () => {
  const old = notice(); const replacement = notice("Close"); replacement.root.textContent = "Updated notice";
  replacement.root.innerText = "Updated notice";
  const doc = new Document([old.root, replacement.root]);
  const result = await withPage(doc, async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  });
  assert.equal(result.status, "close_failed");
  assert.equal(old.root.isConnected, true);
  assert.equal(old.root.open, false);
  assert.equal(replacement.root.open, true);
});

test("a closed but visibly rendered replacement dialog fails dismissal proof", async () => {
  const old = notice();
  const replacement = new Element({ tag: "DIALOG", attrs: { class: "replacement" }, text: "Updated notice" });
  replacement.open = false;
  const result = await withPage(new Document([old.root, replacement]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, handlers: [rule()], act: true });
  }, "https://example.test/posts", null, (node) => ({ visibility: "visible", display: "block", position: "fixed", zIndex: "100", opacity: "1", pointerEvents: "auto" }));
  assert.equal(result.status, "close_failed");
  assert.equal(replacement.isConnected, true);
  assert.equal(old.root.isConnected, true);
});

test("a fixed visible child prevents close proof when CSS only hides the dialog root", async () => {
  const pair = notice();
  const cover = new Element({ attrs: { class: "cover" }, text: "Still blocking" });
  pair.root.children.push(cover); cover.parentElement = pair.root; cover.parentNode = pair.root;
  const result = await withPage(new Document([pair.root]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, act: true });
  }, "https://example.test/posts", null, (node) => ({ visibility: node === pair.root && !node.open ? "hidden" : "visible",
    display: "block", position: node === cover ? "fixed" : "static", zIndex: "100", opacity: "1", pointerEvents: "auto" }));
  assert.equal(result.status, "close_failed");
  assert.equal(pair.root.open, false);
  assert.equal(cover.isConnected, true);
});

test("overlapping rules fail closed before native close", async () => {
  const pair = notice(); let closes = 0;
  const first = rule(), second = { ...rule(), id: "second" };
  const result = await withPage(new Document([pair.root]), async () => {
    const expected = await interruptionInPage({ handler: first });
    return interruptionInPage({ handler: first, handlers: [first, second], expected, act: true });
  });
  assert.equal(result.status, "overlap");
  assert.equal(closes, 0);
});

test("target signature follows ancestor link, base URL, and owning form destinations", async () => {
  const child = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const anchor = new Element({ tag: "A", attrs: { href: "/send/one" }, children: [child] });
  const base = new Element({ tag: "BASE", attrs: { href: "/one/" } });
  const baseTarget = new Element({ tag: "BASE", attrs: { target: "writer" } });
  const doc = new Document([], [anchor, base, baseTarget]);
  await withPage(doc, () => {
    const first = interruptionTargetInPage({ selector: "#target" });
    anchor.attrs.href = "/send/two";
    const second = interruptionTargetInPage({ selector: "#target" });
    assert.notEqual(first.fingerprint, second.fingerprint);
    anchor.attrs.href = "/send/one"; doc.baseURI = "https://example.test/two/";
    const third = interruptionTargetInPage({ selector: "#target" });
    assert.notEqual(second.fingerprint, third.fingerprint);
    const beforeBaseTargetChange = interruptionTargetInPage({ selector: "#target" });
    baseTarget.attrs.target = "review";
    const afterBaseTargetChange = interruptionTargetInPage({ selector: "#target" });
    assert.notEqual(beforeBaseTargetChange.fingerprint, afterBaseTargetChange.fingerprint);
    assert.equal(interruptionTargetInPage({ selector: "#target", expected: beforeBaseTargetChange, click: true }).status, "stale",
      "an inherited browsing-context target change invalidates the original destination");
    const form = new Element({ tag: "FORM", attrs: { action: "/publish/one", method: "post" } });
    child.form = form;
    const fourth = interruptionTargetInPage({ selector: "#target" });
    form.attrs.action = "/publish/two";
    const fifth = interruptionTargetInPage({ selector: "#target" });
    assert.notEqual(fourth.fingerprint, fifth.fingerprint);
    assert.equal(fourth.submits_form, true);
  });
});

test("submitter formmethod and externally associated form destinations are guarded", async () => {
  const target = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const button = new Element({ tag: "BUTTON", attrs: { type: "submit", formmethod: "post", form: "external" }, children: [target] });
  const form = new Element({ tag: "FORM", attrs: { id: "external", action: "/search", method: "get" } });
  const outer = new Element({ tag: "FORM", attrs: { id: "outer", action: "/outer", method: "get" }, children: [button] });
  button.form = form;
  const doc = new Document([outer], [form]);
  await withPage(doc, () => {
    const first = interruptionTargetInPage({ selector: "#target" });
    assert.equal(first.submits_form, true, "formmethod=post overrides a GET form");
    form.attrs.action = "/publish";
    const second = interruptionTargetInPage({ selector: "#target" });
    assert.notEqual(first.fingerprint, second.fingerprint, "the actual external submit owner wins over the enclosing form");
    const denied = interruptionTargetInPage({ selector: "#target", expected: first, click: true, allowSubmit: false });
    assert.equal(denied.status, "stale");
  });
});

test("an invalid button type follows the browser submit default and cannot bypass the submit permit", async () => {
  const target = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const button = new Element({ tag: "BUTTON", attrs: { type: "primary", formmethod: "post", form: "external" }, children: [target] });
  const form = new Element({ tag: "FORM", attrs: { id: "external", action: "/old", method: "get" } });
  button.form = form;
  const doc = new Document([new Element({ tag: "FORM", attrs: { id: "outer", method: "get" }, children: [button] })], [form]);
  const result = await withPage(doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    const attempted = interruptionTargetInPage({ selector: "#target", expected, click: true, allowSubmit: false });
    return { expected, attempted };
  });
  assert.equal(button.type, "submit", "the invalid content attribute normalizes to the native submit type");
  assert.equal(result.expected.submits_form, true);
  assert.equal(result.attempted.status, "stale");
});

test("ancestor routing metadata changes invalidate the atomic target", async () => {
  const target = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const button = new Element({ tag: "BUTTON", attrs: { type: "button" }, children: [target] });
  const wrapper = new Element({ tag: "DIV", attrs: { "data-destination": "/old" }, children: [button] });
  const doc = new Document([wrapper]); let clicks = 0; button.onClick = () => { clicks++; };
  const result = await withPage(doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    wrapper.attrs["data-destination"] = "/new";
    return interruptionTargetInPage({ selector: "#target", expected, click: true });
  });
  assert.equal(result.status, "stale");
  assert.equal(clicks, 0);
});

test("disabled targets and opaque hit-test overlays cannot be reported clicked", async () => {
  const disabled = new Element({ tag: "BUTTON", attrs: { id: "target", type: "submit" }, text: "Continue" });
  disabled.disabled = true;
  const disabledDoc = new Document([], [disabled]);
  const disabledResult = await withPage(disabledDoc, () => interruptionTargetInPage({ selector: "#target" }));
  assert.equal(disabledResult.status, "unsafe");
  assert.equal(disabledResult.submits_form, undefined);

  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" }); let clicks = 0;
  target.onClick = () => { clicks++; };
  const overlay = new Element({ tag: "DIV", attrs: { class: "interstitial" }, text: "Unlisted overlay" });
  const doc = new Document([], [target, overlay]); doc.hitTest = overlay;
  const result = await withPage(doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return interruptionTargetInPage({ selector: "#target", expected, click: true });
  });
  assert.equal(result.status, "overlay_present");
  assert.equal(clicks, 0);
});

test("consent labels are returned from the exact visible target and its activation owner", async () => {
  const transparent = new Element({ tag: "BUTTON", attrs: { style: "opacity:0" }, text: "Continue" });
  const consent = new Element({ tag: "BUTTON", attrs: { "aria-label": "Accept terms" }, text: "Continue to Accept terms" });
  const doc = new Document([], [transparent, consent]);
  const result = await withPage(doc, () => {
    globalThis.getComputedStyle = (node) => ({ visibility: "visible", display: "block", position: "static", zIndex: "auto",
      opacity: node === transparent ? "0" : "1" });
    return interruptionTargetInPage({ selector: "button", text: "Continue" });
  });
  assert.equal(result.status, "unique");
  assert.ok(result.consent_labels.includes("Continue to Accept terms"));
  assert.ok(result.consent_labels.includes("Accept terms"));
  assert.ok(!result.consent_labels.includes("Continue"), "the transparent first match is not treated as the target label");
});

test("long consent labels are classified before display truncation", async () => {
  const longLabel = `${"Continue ".repeat(40)}I agree to the terms`;
  const button = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: longLabel });
  const result = await withPage(new Document([], [button]), () => interruptionTargetInPage({ selector: "#target" }));
  assert.equal(result.status, "unique");
  assert.equal(result.consent_required, true);
  assert.equal(result.consent_evidence_complete, true);
  assert.ok(result.consent_labels[0].includes("[обрезано]"));
});

test("password input values are not exported in consent labels", async () => {
  const password = new Element({ tag: "INPUT", attrs: { id: "target", type: "password", value: "never-export-this" } });
  const result = await withPage(new Document([], [password]), () => interruptionTargetInPage({ selector: "#target" }));
  assert.equal(result.status, "unique");
  assert.ok(!JSON.stringify(result.consent_labels).includes("never-export-this"));
});

test("ordinary data attributes on the page do not become scripted consent actions", async () => {
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" }); let clicks = 0;
  target.onClick = () => { clicks++; };
  const body = new Element({ tag: "BODY", attrs: { "data-theme": "dark" }, children: [target] });
  const result = await withPage(new Document([body]), () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return { expected, click: interruptionTargetInPage({ selector: "#target", expected, click: true }) };
  });
  assert.equal(result.expected.status, "unique");
  assert.equal(result.expected.consent_required, false);
  assert.equal(result.click.status, "clicked");
  assert.equal(clicks, 1);

  const overlay = notice(); const overlayBody = new Element({ tag: "BODY", attrs: { "data-theme": "dark" }, children: [overlay.root] });
  const dismissed = await withPage(new Document([overlayBody]), async () => {
    const expected = await interruptionInPage({ handler: rule() });
    return interruptionInPage({ handler: rule(), expected, handlers: [rule()], act: true });
  });
  assert.equal(dismissed.status, "closed", "an unrelated body data attribute does not block safe close");
});

test("an image alternative label also blocks a target consent click", async () => {
  const image = new Element({ tag: "IMG", attrs: { id: "accept-image", alt: "Accept cookies" } });
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button", "aria-labelledby": "accept-image" } });
  let clicks = 0; target.onClick = () => { clicks++; };
  const result = await withPage(new Document([], [target, image]), () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return { expected, click: interruptionTargetInPage({ selector: "#target", expected, click: true }) };
  });
  assert.equal(result.expected.consent_required, true);
  assert.equal(result.expected.consent_evidence_complete, true);
  assert.equal(result.click.status, "consent_required");
  assert.equal(clicks, 0);
});

test("a missing target accessible-label reference cannot proceed with incomplete consent evidence", async () => {
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button", "aria-labelledby": "missing-label" }, text: "Continue" });
  let clicks = 0; target.onClick = () => { clicks++; };
  const result = await withPage(new Document([], [target]), () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return { expected, click: interruptionTargetInPage({ selector: "#target", expected, click: true }) };
  });
  assert.equal(result.expected.status, "unique");
  assert.equal(result.expected.consent_evidence_complete, false);
  assert.equal(result.click.status, "unsafe");
  assert.equal(clicks, 0);
});

test("a referenced consent label change invalidates the target fingerprint", async () => {
  const label = new Element({ tag: "SPAN", attrs: { id: "action-label" }, text: "Continue" });
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button", "aria-labelledby": "action-label" }, text: "" });
  const doc = new Document([], [target, label]); let clicks = 0; target.onClick = () => { clicks++; };
  const result = await withPage(doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    label.innerText = label.textContent = "Accept terms";
    const current = interruptionTargetInPage({ selector: "#target" });
    const clicked = interruptionTargetInPage({ selector: "#target", expected, click: true });
    return { expected, current, clicked };
  });
  assert.ok(result.expected.consent_labels.includes("Continue"));
  assert.ok(result.current.consent_labels.includes("Accept terms"));
  assert.notEqual(result.expected.fingerprint, result.current.fingerprint);
  assert.equal(result.clicked.status, "stale");
  assert.equal(clicks, 0);
});

test("an atomic target click scrolls into view, then revalidates and hits the target", async () => {
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" }); let clicks = 0;
  target.rect = { left: 0, top: 280, right: 40, bottom: 300, width: 40, height: 20 };
  target.onClick = () => { clicks++; };
  const doc = new Document([], [target]);
  doc.elementFromPoint = (_x, y) => y >= 0 && y <= 200 ? target : null;
  const result = await withPage(doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return interruptionTargetInPage({ selector: "#target", expected, click: true });
  });
  assert.equal(result.status, "clicked");
  assert.equal(target.scrolledIntoView, true);
  assert.equal(clicks, 1);
});

test("atomic target click rejects replacement documents, changed destinations, and persistent overlays", async () => {
  const target = new Element({ tag: "A", attrs: { id: "target", href: "/continue" }, text: "Continue" });
  const doc = new Document([], [target]); let clicks = 0; target.onClick = () => { clicks++; };
  const { guard, handler } = await withPage(doc, async () => ({ guard: interruptionTargetInPage({ selector: "#target" }), handler: rule() }));
  const replacementTarget = new Element({ tag: "A", attrs: { id: "target", href: "/continue" }, text: "Continue" });
  replacementTarget.onClick = () => { clicks++; };
  const replacementResult = await withPage(new Document([], [replacementTarget]), () => interruptionTargetInPage({
    selector: "#target", expected: guard, handlers: [], click: true,
  }));
  assert.equal(replacementResult.status, "stale");
  assert.equal(clicks, 0);

  const changedDoc = new Document([], [target]);
  const changedResult = await withPage(changedDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    target.attrs.href = "/replacement";
    return interruptionTargetInPage({ selector: "#target", expected, handlers: [], click: true });
  });
  assert.equal(changedResult.status, "stale");
  assert.equal(clicks, 0);

  const overlay = notice(); const overlayDoc = new Document([overlay.root], [target]);
  const overlayResult = await withPage(overlayDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return interruptionTargetInPage({ selector: "#target", expected, handlers: [handler], click: true });
  });
  assert.equal(overlayResult.status, "overlay_present");
  assert.equal(clicks, 0);

  const finalTarget = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" });
  const finalDoc = new Document([], [finalTarget]);
  finalTarget.onClick = () => { clicks++; };
  const success = await withPage(finalDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return interruptionTargetInPage({ selector: "#target", expected, handlers: [], click: true });
  });
  assert.equal(success.status, "clicked");
  assert.equal(clicks, 1);
});

test("a guarded click dispatches pointer and mouse events before exactly one click", async () => {
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "button" }, text: "Continue" });
  let clicks = 0;
  const result = await withPage(new Document([], [target]), () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    target.onClick = () => { clicks++; };
    return interruptionTargetInPage({ selector: "#target", expected, click: true });
  });

  assert.equal(result.status, "clicked");
  assert.deepEqual(target.events, ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  assert.equal(clicks, 1);
});

test("guarded field updates reach the page's own state while its submit is held, and leave the field alone when verification fails", async (t) => {
  const createForm = () => {
    const form = new Element({ tag: "FORM", attrs: { id: "form", action: "/submit", method: "post" } });
    const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "submit" }, text: "Submit" });
    const field = new Element({ tag: "INPUT", attrs: { id: "field", type: "text", value: "old" } });
    target.form = form; field.form = form;
    return { form, target, field, doc: new Document([], [form, target, field]) };
  };
  const first = createForm(); let controlledValue = "old";
  let submitPrevented = 0; const listeners = [];
  const oldAdd = globalThis.addEventListener, oldRemove = globalThis.removeEventListener;
  globalThis.addEventListener = (type, callback, capture) => { if (type === "submit" && capture === true) listeners.push(callback); };
  globalThis.removeEventListener = (type, callback) => { const at = listeners.indexOf(callback); if (type === "submit" && at >= 0) listeners.splice(at, 1); };
  t.after(() => { globalThis.addEventListener = oldAdd; globalThis.removeEventListener = oldRemove; });
  first.field.onEvent = (event) => {
    if (event.type === "input" || event.type === "change") controlledValue = first.field.value;
    if (event.type === "change") for (const callback of [...listeners]) callback({ preventDefault: () => submitPrevented++, stopImmediatePropagation() {} });
  };
  const updated = await withPage(first.doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target", allowSubmit: true });
    const result = interruptionTargetInPage({ selector: "#target", expected, allowSubmit: true,
      setValue: { selector: "#field", value: "new" } });
    assert.equal(listeners.length, 1, "a delayed submit is held too");
    const clicked = interruptionTargetInPage({ selector: "#target", expected: { ...expected, fingerprint: result.fingerprint }, allowSubmit: true, click: true });
    assert.equal(clicked.status, "clicked");
    return result;
  });
  assert.equal(updated.status, "updated");
  assert.equal(updated.value, "new");
  assert.equal(controlledValue, "new", "a controlled form (React, Angular) must send the new value, not its old copy");
  assert.deepEqual(first.field.events, ["input", "change"]);
  assert.equal(submitPrevented, 1, "a change handler cannot submit before the guarded click");
  assert.equal(listeners.length, 0, "the hold is released by the guarded click");

  const second = createForm();
  const rejected = await withPage(second.doc, () => {
    const expected = interruptionTargetInPage({ selector: "#target", allowSubmit: true });
    second.form.attrs.action = "/changed-after-preflight";
    return interruptionTargetInPage({ selector: "#target", expected, allowSubmit: true,
      setValue: { selector: "#field", value: "must-not-apply" } });
  });
  assert.equal(rejected.status, "stale");
  assert.equal(second.field.value, "old");
  assert.deepEqual(second.field.events, [], "verification failure occurs before mutation and event dispatch");
});

test("consent evidence follows ARIA activation owners and a label's associated submit destination", async () => {
  const inner = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const ariaOwner = new Element({ tag: "DIV", attrs: { role: "button", "aria-label": "Accept terms" }, children: [inner] });
  const ariaDoc = new Document([], [ariaOwner]); let ariaClicks = 0; inner.onClick = () => { ariaClicks++; };
  const aria = await withPage(ariaDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    const firstClick = interruptionTargetInPage({ selector: "#target", expected, click: true });
    ariaOwner.attrs["aria-label"] = "Continue";
    const changedOwner = interruptionTargetInPage({ selector: "#target", expected, click: true });
    return { expected, firstClick, changedOwner };
  });
  assert.equal(aria.expected.consent_required, true);
  assert.ok(aria.expected.consent_labels.includes("Accept terms"));
  assert.equal(aria.firstClick.status, "consent_required", "custom ARIA controls are left for the owner to confirm and operate");
  assert.equal(aria.changedOwner.status, "stale", "changing the activation owner's label invalidates the target fingerprint");
  assert.equal(ariaClicks, 0);

  const checkbox = new Element({ tag: "INPUT", attrs: { id: "agree", type: "checkbox" } });
  const externalOwner = new Element({ tag: "DIV", attrs: { role: "button", "aria-label": "Accept terms" }, children: [checkbox] });
  const externalLabel = new Element({ tag: "LABEL", attrs: { id: "target", for: "agree" }, text: "Continue" });
  externalLabel.control = checkbox;
  const externalDoc = new Document([externalOwner, externalLabel]); let externalClicks = 0;
  externalLabel.onClick = () => { externalClicks++; };
  const external = await withPage(externalDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return { expected, click: interruptionTargetInPage({ selector: "#target", expected, click: true }) };
  });
  assert.equal(external.expected.consent_required, true, "an associated external control carries its parent ARIA activation owner");
  assert.ok(external.expected.consent_labels.includes("Accept terms"));
  assert.equal(external.click.status, "consent_required");
  assert.equal(externalClicks, 0, "the label does not activate the associated consent control");

  const scriptedTarget = new Element({ tag: "SPAN", attrs: { id: "target" }, text: "Continue" });
  const scriptedLink = new Element({ tag: "A", attrs: { href: "javascript:acceptTerms()" }, children: [scriptedTarget] });
  const scriptedDoc = new Document([], [scriptedLink]); let scriptedClicks = 0; scriptedTarget.onClick = () => { scriptedClicks++; };
  const scripted = await withPage(scriptedDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    return { expected, click: interruptionTargetInPage({ selector: "#target", expected, click: true }) };
  });
  assert.equal(scripted.expected.consent_required, true, "a JavaScript URL is an activation owner requiring human handling");
  assert.equal(scripted.click.status, "consent_required");
  assert.equal(scriptedClicks, 0);

  const form = new Element({ tag: "FORM", attrs: { id: "publish-form", action: "/old", method: "post" } });
  const control = new Element({ tag: "BUTTON", attrs: { id: "publish", type: "submit" }, text: "Publish" });
  control.form = form;
  const label = new Element({ tag: "LABEL", attrs: { id: "target", for: "publish" }, text: "Continue" });
  label.control = control;
  const labelDoc = new Document([label], [form, control]); let labelClicks = 0;
  label.onClick = () => { labelClicks++; };
  const binding = await withPage(labelDoc, () => {
    const expected = interruptionTargetInPage({ selector: "#target" });
    const denied = interruptionTargetInPage({ selector: "#target", expected, click: true, allowSubmit: false });
    form.attrs.action = "/new";
    const changedDestination = interruptionTargetInPage({ selector: "#target", expected, click: true, allowSubmit: true });
    return { expected, denied, changedDestination };
  });
  assert.equal(binding.expected.submits_form, true, "the associated non-GET form is part of the label activation target");
  assert.equal(binding.denied.status, "stale", "a label cannot bypass the submit permit");
  assert.equal(binding.changedDestination.status, "stale", "an external associated form destination is fingerprinted");
  assert.equal(labelClicks, 0, "no label click reaches its associated control after the destination changes");
});

test("a permitted native submit button inside a scripted form is not an owner consent, its words still are", async () => {
  const run = (text, allowSubmit) => {
    const button = new Element({ tag: "BUTTON", attrs: { id: "target", type: "submit", "wire:click": "send" }, text });
    const form = new Element({ tag: "FORM", attrs: { id: "bid-form", action: "/bid", method: "post", "x-on:submit": "send" }, children: [button] });
    button.form = form;
    return withPage(new Document([form]), () => interruptionTargetInPage({ selector: "#target", allowSubmit }));
  };
  assert.equal((await run("Submit a proposal", true)).consent_required, false);
  assert.equal((await run("Submit a proposal", false)).consent_required, true, "without the core's permit a scripted owner is left to the owner");
  assert.equal((await run("Pay and submit", true)).consent_required, true);
  for (const words of ["Оплатить и отправить", "Принимаю условиями сервиса", "Согласен, отправить", "Accept terms and submit", "Confirm payment", "Checkout"])
    assert.equal((await run(words, true)).consent_required, true, words);
});

test("a permitted native submit survives a redraw of its form, a changed destination still stops it", async () => {
  const run = (allowSubmit, change) => {
    const button = new Element({ tag: "BUTTON", attrs: { id: "target", type: "submit" }, text: "Submit a proposal" });
    const form = new Element({ tag: "FORM", attrs: { id: "bid-form", action: "/bid", method: "post" }, children: [button] });
    button.form = form;
    return withPage(new Document([form]), () => {
      const expected = interruptionTargetInPage({ selector: "#target", allowSubmit });
      change(form);
      return interruptionTargetInPage({ selector: "#target", allowSubmit, expected, click: true }).status;
    });
  };
  const redraw = (form) => { form.attrs.class = "touched"; };
  assert.equal(await run(true, redraw), "clicked");
  assert.equal(await run(false, redraw), "stale");
  assert.equal(await run(true, (form) => { form.attrs.action = "/pay"; }), "stale");
});

function drawerForm() {
  const target = new Element({ tag: "BUTTON", attrs: { id: "target", type: "submit" }, text: "Send" });
  const form = new Element({ tag: "FORM", attrs: { action: "/bid", method: "post" }, children: [target] });
  target.form = form; target.clicks = 0; target.onClick = () => { target.clicks++; };
  target.scrollIntoView = () => {};
  const drawer = new Element({ attrs: { class: "adaptive-drawer" }, children: [form] });
  const offscreen = () => { target.rect = { left: 1300, top: 200, right: 1340, bottom: 220, width: 40, height: 20 }; };
  const submit = (doc, size = { innerWidth: 1000, innerHeight: 800 }) => withPage(doc, () => {
    doc.defaultView = size;
    const expected = interruptionTargetInPage({ selector: "#target", allowSubmit: true });
    return interruptionTargetInPage({ selector: "#target", expected, click: true, allowSubmit: true });
  });
  return { target, form, drawer, offscreen, submit };
}

test("a drawer transition frozen by a background tab is completed before the hit test", async () => {
  const { target, drawer, offscreen, submit } = drawerForm(); offscreen();
  let infinite = 0;
  drawer.getAnimations = () => [
    { transitionProperty: "transform", playState: "running", finish: () => { target.rect = { ...bounds }; } },
    { playState: "running", finish: () => { infinite++; } },
  ];
  const doc = new Document([drawer]); doc.elementFromPoint = (x) => x < 1000 ? target : null;
  assert.equal((await submit(doc)).status, "clicked");
  assert.equal(target.clicks, 1);
  assert.equal(infinite, 0, "only CSS transitions are completed");
});

test("an off-screen submit stays blocked, also on a hidden page, and says so", async () => {
  for (const visibility of ["hidden", "visible"]) {
    const { target, drawer, offscreen, submit } = drawerForm(); offscreen();
    const doc = new Document([drawer]); doc.visibilityState = visibility; doc.elementFromPoint = () => null;
    const result = await submit(doc);
    assert.equal(result.status, "overlay_present"); assert.equal(result.reason, "outside_viewport"); assert.equal(target.clicks, 0);
  }
});

test("a covered submit stays blocked on a hidden page and names the cover", async () => {
  const { target, drawer, submit } = drawerForm();
  const cover = new Element({ tag: "DIV", attrs: { class: "x" } });
  const doc = new Document([drawer], [cover]); doc.visibilityState = "hidden"; doc.elementFromPoint = () => cover;
  const result = await submit(doc);
  assert.equal(result.status, "overlay_present"); assert.equal(result.reason, "covered_by_div"); assert.equal(target.clicks, 0);
});
