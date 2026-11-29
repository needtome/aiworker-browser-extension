import test from "node:test";
import assert from "node:assert/strict";
import { templateJsonBody } from "./values.mjs";

// R27433 (19.11.2026): «"links":{{crewell_page.links}}» went in as an escaped string «[{\"href\"…» and Gloap answered
// 400 rest_invalid_json on every Crewell card with links; an empty list «[]» had hidden it for days.
test("an API JSON body puts a list outside quotes as JSON and keeps strings, numbers and |json as before", () => {
  const vars = { page: { url: 'https://crewell.net/a?"q', links: [{ href: "https://crewell.net/b", text: 'say "hi" \ud83d' }], n: 5, html_b64: "PGI+" } };
  const body = templateJsonBody('{"url":"{{page.url}}","links":{{page.links}},"n":{{page.n}},"html_b64":"{{page.html_b64}}","j":{{page.links|json}},"s":"{{page.links}}","empty":{{page.none}}0}', vars);
  const parsed = JSON.parse(body);
  assert.equal(parsed.url, 'https://crewell.net/a?"q');
  assert.deepEqual(parsed.links, [{ href: "https://crewell.net/b", text: 'say "hi" �' }]);
  assert.deepEqual(parsed.j, parsed.links);
  assert.equal(parsed.n, 5);
  assert.equal(parsed.html_b64, "PGI+");
  assert.equal(typeof parsed.s, "string");
  assert.doesNotMatch(body, /\\ud83d/i, "no unpaired surrogate escape reaches PHP");
});

test("an escaped quote inside a string literal does not flip the in-string state", () => {
  const body = templateJsonBody('{"a":"x\\"{{v.s}}","b":{{v.list}}}', { v: { s: "y", list: [1, 2] } });
  assert.deepEqual(JSON.parse(body), { a: 'x"y', b: [1, 2] });
});
