import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

// Freelancer.com, 15.11.2026: «/details» and long word slugs made every project «not the opened page», so no bids were placed.
test("a long word slug is not an item ID and a «/details» tab keeps the item identity", () => {
  const id = (url) => Interpreter.prototype.itemStableIdentity.call({}, url);
  assert.equal(id("https://www.freelancer.com/projects/seo/Commerce-Product-Description-Copywriter"), null);
  assert.equal(id("https://www.freelancer.com/projects/seo/Commerce-Product-Description-Copywriter/details?lang=ru"), null);
  assert.deepEqual(id("https://freelancehunt.com/project/avtomatizatsiya/1664696.html"), { host: "freelancehunt.com", id: "1664696" });
  assert.deepEqual(id("https://example.com/item/1664696/details"), { host: "example.com", id: "1664696" });
  assert.deepEqual(id("https://example.com/item/Ab12Cd34Ef56"), { host: "example.com", id: "ab12cd34ef56" });
});
