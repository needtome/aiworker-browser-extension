import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const template = JSON.parse(await readFile(new URL("../../../laravel/resources/automation-templates/instagram_comments_browser_read.json", import.meta.url), "utf8"));
const html = await readFile(new URL("./fixtures/instagram-comments-long.html", import.meta.url), "utf8");

test("Instagram browser reader uses CSS selectors and stays within 10 posts and 30 comments on a long page", () => {
  const postStep = template.steps.find((step) => step.op === "extract_list");
  const postLoop = template.steps.find((step) => step.op === "for_each");
  const postLinks = [...html.matchAll(/<a class="post" href="([^"]+)"/g)].slice(0, postStep.limit);
  assert.equal(postLinks.length, 10);
  assert.ok(postLinks.every(([, href]) => /instagram\.com\/(?:p|reel|reels)\//.test(href)));
  assert.equal(postLoop.limit, 10);
  const commentStep = postLoop.steps.find((step) => step.op === "extract_list");
  assert.ok(commentStep.item.startsWith("article "));
  assert.equal(commentStep.limit, 3);
  const comments = [...html.matchAll(/<li><a href="[^"]+\/c\/comment-[^"]+"/g)];
  assert.equal(comments.length, 60, "fixture has five comments on each of twelve posts");
  assert.equal(Math.min(5, commentStep.limit) * postLoop.limit, 30);
  assert.ok(commentStep.fields.permalink.selector.includes("a[href*='/c/']"));
  assert.ok(!template.steps.some((step) => /submit|reply_post|send/i.test(step.op)));
});
