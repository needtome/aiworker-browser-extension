import test from "node:test";
import assert from "node:assert/strict";
import { scopedUrl } from "./browser-pages.mjs";

test("my.telegram.org API setup is scoped while messenger hosts stay reserved", () => {
  const apiApps = "https://my.telegram.org/apps";
  assert.equal(scopedUrl(apiApps, "web_interactive", ["my.telegram.org"]), apiApps);

  for (const host of ["web.telegram.org", "t.me", "whatsapp.com", "whatsapp.net", "viber.com", "max.ru", "oneme.ru", "imo.im"]) {
    assert.equal(scopedUrl(`https://${host}/`, "web_interactive", [host]), null, `${host} stays reserved`);
  }
});
