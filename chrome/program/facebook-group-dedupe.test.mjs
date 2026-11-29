import assert from "node:assert/strict";
import test from "node:test";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

test("Facebook group URL variants share one source key and one saved result", async () => {
  const first = "https://www.facebook.com/groups/Sea.Farers/?fbclid=first&ref=search#top";
  const variant = "http://m.facebook.com/groups/sea%2EFarers?sorting_setting=RECENT&__tn__=second";
  const other = "https://www.facebook.com/groups/sea-farers/?ref=search";
  const visited = [];
  const driver = {
    url: async () => visited.at(-1) || "https://www.facebook.com/groups/search/groups_home/?q=seafarers",
    goto: async (url) => { visited.push(url); return { status: 200, url }; },
    pageText: async () => "Public Facebook group",
    textLength: async () => 200,
    extractList: async () => [first, variant, other].map((url) => ({ url })),
  };
  const steps = [
    { op: "extract_list", item: ".group", fields: { url: { selector: "a", attr: "href" } } },
    { op: "for_each", list: "items", only_new: true, steps: [
      { op: "goto", url: "{{item.url}}" },
      { op: "set", var: "record.url", value: "{{item.url}}" },
      { op: "save", item: "record" },
    ] },
  ];
  const interpreter = new Interpreter({
    driver, program: { steps }, human: new Pacing({ fast: true }), api: {},
    job: { domains: ["facebook.com"], params: {}, seen_keys: [] }, log: () => {},
  });

  await interpreter.run(steps);

  assert.deepEqual(visited, [first, other], "the duplicate is not revisited; original URLs are used for navigation");
  assert.deepEqual(interpreter.saved.map(({ key, data }) => [key, data.url]), [
    ["https://www.facebook.com/groups/sea.farers", first],
    ["https://www.facebook.com/groups/sea-farers", other],
  ]);
  const source = interpreter.sourcesReport()[0];
  assert.equal(source.key_count, 2);
  assert.equal(source.duplicates, 1);
  assert.equal(source.seen_reasons.same_run, 1);
  assert.deepEqual(source.keys_sample, [
    "https://www.facebook.com/groups/sea.farers",
    "https://www.facebook.com/groups/sea-farers",
  ]);
});
