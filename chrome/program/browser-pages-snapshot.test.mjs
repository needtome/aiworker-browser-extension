import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "../../webhub/node_modules/jsdom/lib/api.js";
import { SNAPSHOT_RAW, RESOLVE_REF, FIELD_VALUE, withElementFingerprint } from "./browser-pages.mjs";
import { elementFingerprint, fieldCaption } from "./element-fingerprint.mjs";

function snapshot(expand = false, html = null) {
  const dom = new JSDOM(html ?? readFileSync(new URL("../../../extension/test/fixtures/bootstrap-dropdown.html", import.meta.url), "utf8"), {
    url: "https://login.sendpulse.com/member-area-dist/settings/account",
    beforeParse(window) {
      window.HTMLElement.prototype.getClientRects = function () { return this.closest("[hidden]") ? [] : [{ width: 24, height: 24 }]; };
    },
  });
  const previous = Object.fromEntries(["document", "location", "getComputedStyle"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const previousFingerprint = Object.getOwnPropertyDescriptor(globalThis, "__aiwElementFingerprint"), previousCaption = Object.getOwnPropertyDescriptor(globalThis, "__aiwFieldCaption");
  globalThis.__aiwElementFingerprint = elementFingerprint;
  globalThis.__aiwFieldCaption = fieldCaption;
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, "location", { configurable: true, value: dom.window.location });
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: dom.window.getComputedStyle.bind(dom.window) });
  try { return SNAPSHOT_RAW(withElementFingerprint({ expand })); }
  finally {
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previous)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
    if (previousFingerprint) Object.defineProperty(globalThis, "__aiwElementFingerprint", previousFingerprint); else delete globalThis.__aiwElementFingerprint;
    if (previousCaption) Object.defineProperty(globalThis, "__aiwFieldCaption", previousCaption); else delete globalThis.__aiwFieldCaption;
  }
}

test("Bootstrap dropdown toggle is exposed and its hidden menu items appear only on expand", () => {
  const compact = snapshot();
  const toggle = compact.targets.find((target) => target.tag === "button" && target.kind === "action");
  assert.ok(toggle, `data-toggle dropdown button is clickable: ${JSON.stringify(compact)}`);
  const expanded = snapshot(true);
  const item = expanded.targets.find((target) => target.name === "Switch team");
  assert.ok(item);
  assert.equal(item.hidden, true);
  assert.equal(item.kind, "navigation_open");
  assert.ok(item.url.endsWith("/member-area-dist/#team"));
  assert.equal(expanded.targets.some((target) => /personal details/.test(target.name || "")), false, "plain strong text is not a clickable navigation target");
});

test("a legacy dropdown item hidden by its style is not exposed as visible", () => {
  const html = '<html><body><ul class="dropdown-menu"><li><a href="/shown">Shown item</a></li><li style="opacity:0"><a href="/faded">Faded item</a></li></ul></body></html>';
  const expanded = snapshot(true, html);
  const faded = expanded.targets.find((target) => target.name === "Faded item"), shown = expanded.targets.find((target) => target.name === "Shown item");
  assert.ok(faded && shown);
  assert.equal(faded.hidden, true);
  assert.notEqual(shown.hidden, true);
});

test("Vuetify unnamed field snapshot refs resolve after fill and read back their values", () => {
  const dom = new JSDOM(readFileSync(new URL("../../../extension/test/fixtures/vuetify-unnamed-fields.html", import.meta.url), "utf8"), {
    url: "https://labrika.ru/dashboard#/marketplace/my-services",
    beforeParse(window) { window.HTMLElement.prototype.getClientRects = function () { return this.hidden || this.closest("[hidden]") ? [] : [{ width: 24, height: 24 }]; }; },
  });
  const { window } = dom;
  const keys = ["document", "location", "getComputedStyle", "__aiwElementFingerprint", "__aiwFieldCaption"];
  const old = Object.fromEntries(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: window.document }, location: { configurable: true, value: window.location },
    getComputedStyle: { configurable: true, value: window.getComputedStyle.bind(window) },
    __aiwElementFingerprint: { configurable: true, value: elementFingerprint }, __aiwFieldCaption: { configurable: true, value: fieldCaption },
  });
  try {
    const snapshot = SNAPSHOT_RAW();
    const cases = [
      ["Название услуги", "text", "Новая услуга"],
      ["Ориентировочный срок выполнения, дней", "number", "12"],
      ["Ссылка на площадку или сайт", "url", "https://example.test/service"],
    ];
    for (const [name, type, value] of cases) {
      const ref = snapshot.controls.find((control) => control.name === name && control.type === type);
      assert.ok(ref, `${name} is present in controls`);
      const elementIndex = ref.element_index;
      const resolved = RESOLVE_REF({ selector: "*", index: elementIndex, tag: ref.tag, type: ref.type, role: ref.role, name: ref.name, fingerprint: ref.fingerprint });
      assert.deepEqual(resolved, { selector: "*", index: elementIndex }, `${name} resolves immediately after snapshot`);
      const legacy = RESOLVE_REF({ selector: "*", index: elementIndex, tag: ref.tag, type: ref.type, role: ref.role, name: ref.name,
        fingerprint: { ...ref.fingerprint, name: null } });
      assert.deepEqual(legacy, { selector: "*", index: elementIndex }, `${name} resolves with an older fingerprint that omitted the caption`);
      const input = window.document.querySelectorAll("*")[resolved.index];
      input.value = value;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      const again = RESOLVE_REF({ selector: "*", index: elementIndex, tag: ref.tag, type: ref.type, role: ref.role, name: ref.name, fingerprint: ref.fingerprint });
      assert.deepEqual(again, { selector: "*", index: elementIndex }, `${name} remains resolvable after fill`);
      assert.equal(FIELD_VALUE({ selector: "*", index: again.index, chunk: true }).value, value, `${name} field_value reads the filled value`);
    }
    const file = snapshot.controls.find((control) => control.type === "file");
    assert.equal(file.name, "Обложка услуги");
    assert.equal(elementFingerprint(window.document.querySelector("#cover-file")).name, file.name, "hidden file input fingerprint uses the snapshot caption");
    assert.equal(FIELD_VALUE({ selector: "*", index: file.element_index }).value, "", "file input readback stays empty before upload");
  } finally {
    dom.window.close();
    for (const [key, descriptor] of Object.entries(old)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key];
  }
});
