import test from "node:test";
import assert from "node:assert/strict";

test("jsonText repairs unpaired surrogates in object keys as well as values", async () => {
  const { jsonText } = await import("./values.mjs");
  const brokenKey = `key\uD800`;
  const output = jsonText({ [brokenKey]: `value\uD800` });
  assert.equal(output, `{"key�":"value�"}`);
});

test("a feed item keeps its own picture from the enclosure", async () => {
  const { parseFeed } = await import("./values.mjs");
  const rows = parseFeed('<rss><channel><item><title>Tart</title><link>https://x.example/tart/</link><description>d</description><enclosure url="https://x.example/tart.jpg" type="image/jpeg" length="0"/></item></channel></rss>');
  assert.equal(rows[0].image, "https://x.example/tart.jpg");
});

test("canonicalUrl: a YouTube video is its id (search adds &pp= and &t=)", async () => {
  const { canonicalUrl } = await import("./values.mjs");
  assert.equal(canonicalUrl("https://www.youtube.com/watch?v=P_0B2iyXUIo&pp=ygUHQUkgbmV3c9IH%3D%3D"), "https://www.youtube.com/watch?v=P_0B2iyXUIo");
  assert.equal(canonicalUrl("https://www.youtube.com/watch?v=D14So6XrTQo&t=1120s&pp=x"), "https://www.youtube.com/watch?v=D14So6XrTQo");
  assert.equal(canonicalUrl("https://youtu.be/D14So6XrTQo?t=3"), "https://www.youtube.com/watch?v=D14So6XrTQo");
  assert.equal(canonicalUrl("https://m.youtube.com/shorts/abcDEF12345?feature=share"), "https://www.youtube.com/shorts/abcDEF12345");
  assert.equal(canonicalUrl("https://www.youtube.com/@theAIsearch"), "https://www.youtube.com/@theAIsearch");
});
