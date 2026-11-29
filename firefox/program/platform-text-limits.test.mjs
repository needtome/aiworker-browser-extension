import test from "node:test";
import assert from "node:assert/strict";
import { fitPlatformText } from "./platform-text-limits.mjs";

test("a Threads rewrite keeps meaning-bearing links and fits the 500 character limit", async () => {
  const source = `${"Длинная публикация. ".repeat(30)} https://example.test/task?id=4`;
  let calls = 0;
  const fitted = await fitPlatformText(source, { platform: "threads", rewrite: async (text, limit, links) => {
    calls++;
    assert.equal(text, source);
    assert.equal(limit, 500);
    assert.deepEqual(links, ["https://example.test/task?id=4"]);
    return `Сокращённый пост. https://example.test/task?id=4`;
  }});
  assert.equal(calls, 1);
  assert.equal(fitted, "Сокращённый пост. https://example.test/task?id=4");
});

test("an over-limit rewrite fails clearly instead of truncating", async () => {
  await assert.rejects(() => fitPlatformText("x".repeat(501), { platform: "threads", rewrite: async () => "y".repeat(501) }), /после одной попытки ИИ текст всё ещё длиннее 500/);
});

test("a rewrite that drops a source link fails rather than publishing a changed link set", async () => {
  await assert.rejects(() => fitPlatformText(`${"x".repeat(501)} https://example.test/a`, { platform: "threads", rewrite: async () => "Короткий пост" }), /удалил или изменил ссылку/);
});
