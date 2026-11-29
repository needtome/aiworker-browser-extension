import test from "node:test";
import assert from "node:assert/strict";
import { utf8ToBase64 } from "./interpreter.mjs";

test("utf8ToBase64 works without Node's Buffer, as in the browser extension (Crewell page_html, 15.11.2026)", () => {
  const text = "<div class=\"cv-wrapper\">Капитан — 2nd Engineer ✓</div>".repeat(3000);
  const expected = Buffer.from(text, "utf8").toString("base64");
  const saved = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    assert.equal(utf8ToBase64(text), expected);
  } finally { globalThis.Buffer = saved; }
});
