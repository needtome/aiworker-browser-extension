import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicationAuditReader, extractPublicationCards, normalizePublicationUrl, PUBLICATION_READERS, readPublicationProfile, VERIFY_READ_OPS } from "./publication-audit.mjs";

const fixture = await readFile(new URL("./fixtures/publication-audit-x-profile.html", import.meta.url), "utf8");
const xSearchFixture = await readFile(new URL("./fixtures/publication-audit-x-search.html", import.meta.url), "utf8");
const xAbsentProfileFixture = await readFile(new URL("./fixtures/publication-audit-x-profile-absent.html", import.meta.url), "utf8");
const platformFixture = await readFile(new URL("./fixtures/publication-audit-platforms.html", import.meta.url), "utf8");
const pinterestPinFixture = await readFile(new URL("./fixtures/publication-audit-pinterest-pin.html", import.meta.url), "utf8");
const pinterestBoardFixture = await readFile(new URL("./fixtures/publication-audit-pinterest-board.html", import.meta.url), "utf8");
const threadsFixture = await readFile(new URL("./fixtures/publication-audit-threads-profile.html", import.meta.url), "utf8");
const facebookGroupFixture = await readFile(new URL("./fixtures/publication-audit-facebook-group-chronological.html", import.meta.url), "utf8");

function attr(source, name) {
  return source.match(new RegExp(`\\b${name}=["']([^"']*)["']`, "u"))?.[1] || "";
}

function cardFromFixture(html) {
  const region = html.match(/<section data-platform="[^"]+">([\s\S]*?)<\/section>/u)?.[1] || html;
  const match = region.match(/<(article|div|ytd-rich-item-renderer|a)\b([^>]*)>([\s\S]*?)<\/\1>/u);
  const tag = match?.[1] || "";
  const attrs = match?.[2] || "";
  const body = match?.[3] || "";
  const anchor = body.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/u);
  const linkAttrs = tag === "a" ? attrs : anchor?.[1] || "";
  const text = body.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();
  return {
    innerText: text,
    textContent: text,
    matches: (selector) => selector === "a[href]" && tag === "a" && !!attr(attrs, "href"),
    getAttribute: (name) => attr(attrs, name),
    querySelector: (selector) => selector.includes("[href*=") && linkAttrs ? { getAttribute: (name) => name === "href" ? attr(linkAttrs, name) : "" } : null,
  };
}

test("X profile fixture extracts a permalink and matches published text using read-only operations", async () => {
  const card = cardFromFixture(fixture);
  const document = { querySelectorAll: (selector) => selector === 'article[data-testid="tweet"]' ? [card] : [] };
  const posts = extractPublicationCards(document, "x", "https://x.com/dailyworks/");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://x.com/dailyworks/status/1950000000000000123");

  const calls = [];
  const driver = {
    async goto(url) { calls.push(url); },
    async pageState() { calls.push("pageState"); return "ready"; },
    async read() { calls.push("read"); return "DailyWorks published a post"; },
    async extractList() { calls.push("extractList"); return posts; },
    async scroll() { calls.push("scroll"); },
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [
    { id: 71, url: "https://x.com/dailyworks/status/1950000000000000123", title: "A post from the source" },
    { id: 72, title: "An absent unique publication caption that is not in this fixture" },
  ] });
  assert.ok(calls.includes("https://x.com/dailyworks/status/1950000000000000123"), "a captured post permalink is checked directly");
  assert.ok(calls.includes("https://x.com/dailyworks/"), "the profile remains the fallback for other items");
  assert.deepEqual(result.items.map(({ status }) => status), ["found", "unverifiable"]);
  assert.equal(result.items[0].post_url, posts[0].url);
  assert.ok(calls.every((op) => VERIFY_READ_OPS.has(op.startsWith("http") ? "goto" : op === "extractList" ? "extract_list" : op === "pageState" ? "page_state" : op)));
  assert.equal(typeof driver.click, "undefined");
});

test("Instagram post presence does not count as complete video readback without platform duration", async () => {
  const calls = [];
  const postUrl = "https://www.instagram.com/reel/abc123/";
  const driver = {
    async goto(url) { calls.push(url); },
    async pageState() { return "ready"; },
    async read() { return "A concrete video caption on the target Instagram profile."; },
    async extractList({ item }) {
      calls.push(item);
      return [{ url: postUrl, text: "A concrete video caption on the target Instagram profile.",
        caption: "A concrete video caption on the target Instagram profile.", label: "", created_at: "2026-11-24T00:00:00Z" }];
    },
    async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "instagram", profile_url: "https://www.instagram.com/keto_omad/", items: [
    { id: 1644, is_video: true, video_source: { source_video_id: 42, source_duration_seconds: 31.25, account: "keto_omad" },
      title: "A concrete video caption on the target Instagram profile." },
  ] });
  assert.equal(result.items[0].status, "found", "the profile read proves that the post exists");
  assert.equal(result.items[0].post_url, postUrl);
  assert.deepEqual(result.items[0].video_verification, { state: "unknown", reason: "platform_duration_unavailable" });
  assert.equal("duration_seconds" in result.items[0], false, "the reader does not invent duration evidence from local rendering");
  assert.ok(calls.includes("https://www.instagram.com/keto_omad/"));
});

test("login or challenge state never turns a publication into not_found", async () => {
  const calls = [];
  const driver = {
    async goto() { calls.push("goto"); },
    async pageState() { calls.push("pageState"); return "login"; },
    async read() { calls.push("read"); return "Sign in to continue"; },
    async extractList() { throw new Error("must not inspect a login page"); },
    async scroll() { throw new Error("must not scroll a login page"); },
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [{ id: 1, title: "Posted text that would otherwise match" }] });
  assert.equal(result.platform_status, "unverifiable");
  assert.equal(result.platform_reason, "login_required");
  assert.deepEqual(result.items, [], "a missing server login is recorded once for the platform, not as item failures");
  assert.deepEqual(calls, ["goto", "pageState", "read"]);
});

test("post identity query parameters stay distinct while tracking parameters are ignored", () => {
  assert.notEqual(normalizePublicationUrl("https://www.youtube.com/watch?v=video-one"), normalizePublicationUrl("https://www.youtube.com/watch?v=video-two"));
  assert.notEqual(normalizePublicationUrl("https://www.facebook.com/story.php?story_fbid=post-one&id=group"), normalizePublicationUrl("https://www.facebook.com/story.php?story_fbid=post-two&id=group"));
  assert.equal(normalizePublicationUrl("https://x.com/dailyworks/status/123?s=20"), normalizePublicationUrl("https://x.com/dailyworks/status/123?ref_src=twsrc%5Etfw"));
});

test("fixture cards for every browser platform expose their public permalink and are found read-only", async () => {
  const profiles = {
    facebook: "https://www.facebook.com/dailyworks/", instagram: "https://www.instagram.com/dailyworks/",
    threads: "https://www.threads.com/@dailyworks/", x: "https://x.com/dailyworks/",
    pinterest: "https://www.pinterest.com/dailyworks/_created/", youtube: "https://www.youtube.com/@dailyworks/videos",
    tiktok: "https://www.tiktok.com/@dailyworks/",
  };
  for (const [platform, profile_url] of Object.entries(profiles)) {
    const html = platformFixture.match(new RegExp(`<section data-platform="${platform}">([\\s\\S]*?)</section>`, "u"))?.[0] || "";
    const card = cardFromFixture(html);
    const document = { querySelectorAll: (selector) => selector === PUBLICATION_READERS[platform].cards ? [card] : [] };
    const posts = extractPublicationCards(document, platform, profile_url);
    assert.equal(posts.length, 1, `${platform} fixture card should be extracted`);
    const expectedHost = { facebook: "facebook.com", instagram: "instagram.com", threads: "threads.com", x: "x.com", pinterest: "pinterest.com", youtube: "youtube.com", tiktok: "tiktok.com" }[platform];
    assert.equal(new URL(posts[0].url).hostname.replace(/^www\./u, ""), expectedHost);
    const calls = [];
    const driver = {
      async goto() { calls.push("goto"); }, async pageState() { calls.push("pageState"); return "ok"; },
      async read() { calls.push("read"); return "Public profile"; }, async extractList({ item }) { calls.push("extractList"); assert.equal(item, PUBLICATION_READERS[platform].cards); return posts; },
      async scroll() { calls.push("scroll"); },
    };
    const result = await readPublicationProfile(driver, { platform, profile_url, items: [{ id: 99, url: posts[0].url, title: "Published item" }] });
    assert.equal(result.items[0].status, "found", `${platform} fixture post should match`);
    assert.ok(calls.every((op) => VERIFY_READ_OPS.has(op === "extractList" ? "extract_list" : op === "pageState" ? "page_state" : op)));
    assert.equal(typeof driver.click, "undefined");
  }
});

test("Threads SPA profile fixture waits through an early unavailable state and reads data-pressable-container posts", async () => {
  const profile = "https://www.threads.com/@gloap.net_official";
  const card = cardFromFixture(threadsFixture);
  const document = { querySelectorAll: (selector) => selector === PUBLICATION_READERS.threads.cards ? [card] : [] };
  const posts = extractPublicationCards(document, "threads", profile);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "https://www.threads.com/@gloap.net_official/post/DGloap001");
  const calls = [];
  let extractions = 0;
  const driver = {
    async goto(url) { calls.push(["goto", url]); },
    async pageState() { calls.push(["pageState"]); return "unavailable"; },
    async read() { calls.push(["read"]); return "Threads profile is rendering"; },
    async extractList() { calls.push(["extractList"]); extractions++; return extractions < 3 ? [] : posts; },
    async scroll() { calls.push(["scroll"]); },
  };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: profile, items: [
    { id: 172, text: "Открыта вакансия: старший помощник для работы с международными клиентами." },
  ] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, posts[0].url);
  assert.ok(extractions >= 3, "reader should wait for the SPA cards instead of trusting the early unavailable state");
});

test("recipe.next and video.published snapshots match their payload text and material link in a post", async () => {
  const profile = "https://www.threads.com/@dailyworks/";
  const posts = [
    { url: "https://www.threads.com/@dailyworks/post/recipe1", text: "Быстрый рецепт для лёгкого ужина\nПодробности: https://o-keto.com/recipes/grechnevaya-kasha/" },
    { url: "https://www.threads.com/@dailyworks/post/video1", text: "Как приготовить полезный ужин\nПошаговое видео: https://video.example/watch/abc" },
  ];
  const driver = {
    async goto() {}, async pageState() { return "ok"; },
    async read() { return "Public Threads profile"; }, async extractList() { return posts; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: profile, items: [
    { id: 1, title: "recipe.next", text: "Быстрый рецепт для лёгкого ужина", material_url: "https://o-keto.com/recipes/grechnevaya-kasha/" },
    { id: 2, title: "video.published", text: "Как приготовить полезный ужин\nПошаговый рецепт и список продуктов.", material_url: "https://video.example/watch/abc" },
  ] });
  assert.deepEqual(result.items.map(({ status }) => status), ["found", "found"]);
  assert.equal(result.items[0].post_url, posts[0].url);
  assert.equal(result.items[1].post_url, posts[1].url);
});

test("Threads vacancy matching assigns link-bearing template posts by vacancy id and never reuses a post", async () => {
  const profile_url = "https://www.threads.com/@gloap.net_official";
  const line = "Electrician to the ship Container";
  const posts = [431197, 431196].map((id) => ({
    url: `https://www.threads.com/@gloap.net_official/post/${id}`,
    text: `⚓ ${line}\n⚓ 2026-11-18\n⏳ 6 months\n💰 5 000 USD\nhttps://gloap.net/en/vacancy/item/${id}/`,
    created_at: new Date(Date.now() - 2 * 60_000).toISOString(),
  }));
  posts.push({ url: "https://www.threads.com/@gloap.net_official/post/older-boundary", text: "An older unrelated post",
    created_at: new Date(Date.now() - 25 * 60_000).toISOString() });
  const items = [431196, 431197, 431198].map((id) => ({
    id, sent_at: new Date(Date.now() - 20 * 60_000).toISOString(),
    text: `⚓ ${line}\n⚓ 2026-11-18\n⏳ 6 months\n💰 5 000 USD\nhttps://gloap.net/en/vacancy/item/${id}/`,
  }));
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url, items, minimum_age_minutes: 10 });
  assert.deepEqual(result.items.map(({ item_id, status }) => [item_id, status]), [[431196, "found"], [431197, "found"], [431198, "not_found"]]);
  assert.deepEqual(result.items.slice(0, 2).map(({ post_url }) => post_url), [posts[1].url, posts[0].url]);
});

test("a vacancy ID is never replaced by gloap.net/en/va, while distinctive ship and salary details disambiguate equal ranks", async () => {
  const sentAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const line = "Chief Electrician to the ship Container";
  const posts = [
    { url: "https://www.threads.com/@gloap.net_official/post/truncated", text: `⚓ ${line}\n⚓ 2026-11-18\n💰 5 000 USD\ngloap.net/en/va…`, created_at: new Date(Date.now() - 2 * 60_000).toISOString() },
    { url: "https://www.threads.com/@gloap.net_official/post/older", text: "Unrelated older post", created_at: new Date(Date.now() - 25 * 60_000).toISOString() },
  ];
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const items = [
    { id: 431196, sent_at: sentAt, text: `⚓ ${line}\n⚓ 2026-11-18\n💰 5 000 USD\nhttps://gloap.net/en/vacancy/item/431196/` },
    { id: 431197, sent_at: sentAt, text: `⚓ Electrician to the ship Container\n⚓ 2026-11-18\n💰 5 000 USD\nhttps://gloap.net/en/vacancy/item/431197/` },
  ];
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@gloap.net_official", items,
    oldest_checked_send_at: sentAt, minimum_age_minutes: 10 });
  assert.equal(result.items[0].status, "found", "ship type and salary are distinguishing evidence when the ID is hidden");
  assert.equal(result.items[1].status, "not_found");

  const ambiguous = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@gloap.net_official",
    items: items.map((item) => ({ ...item, text: item.text.replace(/^⚓ .*/u, `⚓ ${line}`) })),
    oldest_checked_send_at: sentAt, minimum_age_minutes: 10 });
  assert.deepEqual(ambiguous.items.map(({ status }) => status).sort(), ["found", "not_found"], "a post can be assigned to one item only");
});

test("Chief Officer vacancy text cannot credit one post to four items; two same-rank vacancies use ship type", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const posts = [
    { url: "https://www.threads.com/@gloap.net_official/post/chief-container", text: "Chief Officer to container ship\nSalary 8 000 USD\nhttps://gloap.net/en/vacancy/item/9001/" },
    { url: "https://www.threads.com/@gloap.net_official/post/chief-tanker", text: "Chief Officer to oil tanker\nSalary 9 000 USD\nhttps://gloap.net/en/vacancy/item/9002/" },
    { url: "https://www.threads.com/@gloap.net_official/post/old", text: "Older publication outside the audit window", created_at: new Date(Date.now() - 25 * 60_000).toISOString() },
    { url: "https://www.threads.com/@gloap.net_official/post/older-2", text: "Another older publication outside the audit window", created_at: new Date(Date.now() - 26 * 60_000).toISOString() },
  ];
  const texts = [
    "Seafarer vacancy Chief Officer to container ship\nSalary 8 000 USD\nhttps://gloap.net/en/vacancy/item/9001/",
    "Seafarer vacancy Chief Officer to oil tanker\nSalary 9 000 USD\nhttps://gloap.net/en/vacancy/item/9002/",
    "Seafarer vacancy Chief Officer to bulk carrier\nSalary 7 000 USD\nhttps://gloap.net/en/vacancy/item/9003/",
    "Seafarer vacancy Chief Officer to passenger ship\nSalary 6 000 USD\nhttps://gloap.net/en/vacancy/item/9004/",
  ];
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@gloap.net_official",
    oldest_checked_send_at: sent_at, minimum_age_minutes: 10,
    items: texts.map((text, i) => ({ id: 9001 + i, sent_at, text })) });
  assert.deepEqual(result.items.map(({ status }) => status), ["found", "found", "not_found", "not_found"]);
  assert.deepEqual(result.items.slice(0, 2).map(({ post_url }) => post_url), posts.slice(0, 2).map(({ url }) => url));
});

test("templated vacancies differing by rank or salary do not cross-match and each post belongs to one item", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const posts = [
    { url: "https://x.com/GloapNet/status/2123022415932322020", text: "Seafarer vacancy 3rd Officer on a General Cargo\nSalary 3 300 USD\nJoin date: 2026-11-25\ngloap.net/en/va…", created_at: new Date(Date.now() - 2 * 60_000).toISOString() },
    { url: "https://x.com/GloapNet/status/2123022415932322021", text: "Seafarer vacancy Master on a General Cargo\nSalary 8 000 USD\nJoin date: 2026-11-25\ngloap.net/en/va…", created_at: new Date(Date.now() - 3 * 60_000).toISOString() },
    { url: "https://x.com/GloapNet/status/2123022415932322022", text: "Older unrelated post outside the audit window", created_at: new Date(Date.now() - 25 * 60_000).toISOString() },
    { url: "https://x.com/GloapNet/status/2123022415932322023", text: "Another older unrelated post outside the audit window", created_at: new Date(Date.now() - 26 * 60_000).toISOString() },
  ];
  const items = [
    { id: 1, sent_at, text: "Seafarer vacancy Master on a General Cargo\nSalary 8 000 USD\nJoin date: 2026-11-25\nhttps://gloap.net/en/vacancy/item/7001/" },
    { id: 2, sent_at, text: "Seafarer vacancy 3rd Officer on a General Cargo\nSalary 3 300 USD\nJoin date: 2026-11-25\nhttps://gloap.net/en/vacancy/item/7002/" },
    { id: 3, sent_at, text: "Seafarer vacancy Chief Officer on a General Cargo\nSalary 7 000 USD\nJoin date: 2026-11-25\nhttps://gloap.net/en/vacancy/item/7003/" },
  ];
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/GloapNet", items,
    oldest_checked_send_at: sent_at, minimum_age_minutes: 10 });
  assert.deepEqual(result.items.map(({ status }) => status), ["found", "found", "not_found"]);
  assert.deepEqual(result.items.slice(0, 2).map(({ post_url }) => post_url), [posts[1].url, posts[0].url]);
});

test("vacancy rank and salary each independently prevent a cross-match", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const posts = [
    { url: "https://x.com/GloapNet/status/2123022415932322030", text: "Seafarer vacancy Master on a General Cargo\nSalary 8 000 USD\nJoin date: 2026-11-25\ngloap.net/en/va…", created_at: new Date(Date.now() - 2 * 60_000).toISOString() },
    { url: "https://x.com/GloapNet/status/2123022415932322031", text: "Seafarer vacancy Master on a General Cargo\nSalary 3 300 USD\nJoin date: 2026-11-25\ngloap.net/en/va…", created_at: new Date(Date.now() - 3 * 60_000).toISOString() },
    { url: "https://x.com/GloapNet/status/2123022415932322032", text: "Seafarer vacancy 3rd Officer on a General Cargo\nSalary 8 000 USD\nJoin date: 2026-11-25\ngloap.net/en/va…", created_at: new Date(Date.now() - 4 * 60_000).toISOString() },
  ];
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; }, async extractList() { return posts; }, async scroll() {} };
  const base = (id, rank, salary) => ({ id, sent_at, text: `Seafarer vacancy ${rank} on a General Cargo\nSalary ${salary} USD\nJoin date: 2026-11-25\nhttps://gloap.net/en/vacancy/item/${id}/` });
  const salaryResult = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/GloapNet", items: [base(7010, "Master", "3 300"), base(7011, "Master", "12 000")], oldest_checked_send_at: sent_at, minimum_age_minutes: 10 });
  assert.equal(salaryResult.items[0].post_url, posts[1].url, "salary alone distinguishes posts with the same rank");
  assert.notEqual(salaryResult.items[1].status, "found", "salary alone blocks the nonmatching post");
  const rankResult = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/GloapNet", items: [base(7020, "3rd Officer", "8 000"), base(7021, "Chief Officer", "8 000")], oldest_checked_send_at: sent_at, minimum_age_minutes: 10 });
  assert.equal(rankResult.items[0].post_url, posts[2].url, "rank alone distinguishes posts with the same salary");
  assert.notEqual(rankResult.items[1].status, "found", "rank alone blocks the nonmatching post");
});

test("a matching visible card is found when it exposes no permalink", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const post = { text: "A specific vacancy announcement for the maritime hiring team", created_at: new Date(Date.now() - 2 * 60_000).toISOString() };
  const boundary = { url: "https://www.threads.com/@owner/post/older123", text: "An older unrelated post", created_at: new Date(Date.now() - 25 * 60_000).toISOString() };
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; }, async extractList() { return [post, boundary]; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@owner", items: [{ id: 31, sent_at, text: post.text }], oldest_checked_send_at: sent_at, minimum_age_minutes: 10 });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, null);
});

test("taken task permalinks cannot be credited to another item", async () => {
  const url = "https://x.com/owner/status/9000";
  const post = { url, text: "A specific vacancy announcement for the maritime hiring team" };
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; }, async extractList() { return [post]; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/owner", taken_urls: [url],
    items: [{ id: 2, text: post.text }] });
  assert.notEqual(result.items[0].status, "found");
});

test("chronological Facebook group feed scrolls through the sent-time boundary and matches the post text start", async () => {
  const posts = [...facebookGroupFixture.matchAll(/<article\b([^>]*)><\/article>/gu)].map(([, attrs]) => ({
    url: attr(attrs, "data-url"), created_at: attr(attrs, "data-created-at"), text: attr(attrs, "data-text"), caption: attr(attrs, "data-text"),
  }));
  let loaded = 1;
  let scrolls = 0;
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public Facebook group"; },
    async extractList() { return posts.slice(0, loaded); }, async scroll({ times }) { assert.equal(times, 1); scrolls++; loaded = Math.min(posts.length, loaded + 1); } };
  const sentAt = Date.now() - 5 * 60_000;
  posts[0].created_at = new Date(sentAt + 5 * 60_000).toISOString();
  posts[1].created_at = new Date(sentAt + 30_000).toISOString();
  posts[2].created_at = new Date(sentAt - 7 * 60_000).toISOString();
  const result = await readPublicationProfile(driver, { platform: "facebook",
    profile_url: "https://www.facebook.com/groups/gloap/?sorting_setting=CHRONOLOGICAL",
    items: [{ id: 1041, sent_at: new Date(sentAt).toISOString(), text: "Gloap weekly maritime news: new vacancies and market updates\nRead more at gloap.net" }], minimum_age_minutes: 1,
  });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, posts[1].url);
  assert.equal(scrolls, 2, "the feed is read past the older-than-sent boundary even after a text match");
});

test("chronological Facebook group audit stops after eight scrolls when older posts never load", async () => {
  let scrolls = 0;
  const sentAt = Date.now() - 5 * 60_000;
  const post = { url: "https://www.facebook.com/groups/gloap/posts/newer", created_at: new Date(sentAt + 5 * 60_000).toISOString(), text: "A newer unrelated group announcement" };
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public Facebook group"; },
    async extractList() { return [post]; }, async scroll({ times }) { assert.equal(times, 1); scrolls++; } };
  const result = await readPublicationProfile(driver, { platform: "facebook",
    profile_url: "https://www.facebook.com/groups/gloap/?sorting_setting=CHRONOLOGICAL",
    items: [{ id: 1042, sent_at: new Date(sentAt).toISOString(), text: "Gloap weekly maritime news: new vacancies and market updates" }], minimum_age_minutes: 1,
  });
  assert.equal(result.items[0].status, "unverifiable");
  assert.equal(scrolls, 8);
});

test("vacancy detail is opened before matching when the profile card hides the full link", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const permalink = "https://www.threads.com/@gloap.net_official/post/hidden-link";
  const posts = [
    { url: permalink, text: "Chief Officer to container ship\nSalary 8 000 USD\ngloap.net/en/va…", created_at: new Date(Date.now() - 2 * 60_000).toISOString() },
    { url: "https://www.threads.com/@gloap.net_official/post/older-1", text: "Older post", created_at: new Date(Date.now() - 25 * 60_000).toISOString() },
    { url: "https://www.threads.com/@gloap.net_official/post/older-2", text: "Older post two", created_at: new Date(Date.now() - 26 * 60_000).toISOString() },
  ];
  const opened = [];
  const driver = { async goto(url) { opened.push(url); }, async pageState() { return "ready"; },
    async read() { return opened.at(-1) === permalink ? "https://gloap.net/en/vacancy/item/9001/" : "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@gloap.net_official",
    oldest_checked_send_at: sent_at, minimum_age_minutes: 10,
    items: [{ id: 9001, sent_at, text: "Chief Officer to container ship\nSalary 8 000 USD\nhttps://gloap.net/en/vacancy/item/9001/" }] });
  assert.ok(opened.includes(permalink), "the post detail is read when the card does not expose the vacancy ID");
  assert.equal(result.items[0].status, "found");
});

test("Threads error page reports unavailable rather than an unrecognised feed", async () => {
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Something went wrong, please try again later"; },
    async extractList() { return []; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@owner",
    items: [{ id: 1, text: "A sufficiently long publication caption" }] });
  assert.equal(result.platform_reason, "profile_unavailable");
});

test("Threads profile with four newer posts and a login wall is incomplete, not not_found", async () => {
  const sentAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const posts = [1, 2, 3, 4].map((n) => ({ url: `https://www.threads.com/@owner/post/${n}`,
    text: `Different newer post number ${n} with enough content`, created_at: new Date(Date.now() - n * 60_000).toISOString() }));
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Log in to see more"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@owner",
    items: [{ id: 7, sent_at: sentAt, text: "A specific post that is absent from the visible feed" }], minimum_age_minutes: 10 });
  assert.equal(result.items[0].status, "unverifiable");
  assert.equal(result.items[0].reason, "profile_incomplete");
});

test("per-platform minimum age allows a Threads audit after its configured short delay", async () => {
  const sent_at = new Date(Date.now() - 20 * 60_000).toISOString();
  const post = { url: "https://www.threads.com/@owner/post/recent", text: "A sufficiently specific recent publication caption" };
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return [post]; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "threads", profile_url: "https://www.threads.com/@owner",
    items: [{ id: 8, sent_at, text: post.text }], minimum_age_minutes: 10 });
  assert.equal(result.items[0].status, "found");
});

test("an X t.co link does not replace text matching from the webhook post caption", async () => {
  const post = { url: "https://x.com/dailyworks/status/12345", text: "Новая публикация о вакансии для международной команды https://t.co/shortened" };
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public X profile"; },
    async extractList() { return [post]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks", items: [
    { id: 24, material_url: "https://company.example/vacancy/42", text: "Новая публикация о вакансии для международной команды" },
  ] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, post.url);
});

test("a compressed X caption matches a longer AI answer by prefix or strong story-token overlap", async () => {
  const prefixExpected = "OpenAI introduces a new reasoning model for enterprise teams and expands access to its developer platform. "
    + "The long-form answer continues with benchmark results, customer reactions, and deployment details that did not fit in the post.";
  const overlapExpected = "The company announced a major product update after months of testing. OpenAI, Sora, Nvidia, Runway, H200, and Beijing are the six distinct details from this report. "
    + "The rest of the long AI answer discusses rollout timing, pricing, customer support, and regional availability.";
  const posts = [
    { url: "https://x.com/dailyworks/status/7001", text: `${prefixExpected.slice(0, 95)}…` },
    { url: "https://x.com/dailyworks/status/7002", text: "OpenAI Sora Nvidia Runway H200 Beijing" },
  ];
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public X profile"; },
    async extractList() { return posts; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [
    { id: 701, text: prefixExpected }, { id: 702, text: overlapExpected },
  ] });
  assert.deepEqual(result.items.map(({ status }) => status), ["found", "found"]);
  assert.deepEqual(result.items.map(({ post_url }) => post_url), posts.map(({ url }) => url));
});

test("a truncated X card matches a normalized 80-character prefix across quote and ellipsis differences", async () => {
  const expected = 'Opper adapted the small language model “Qwen3.5-4B” to play Pac-Man with fewer training examples, while preserving the original benchmark setup and reporting the final score.';
  const post = { url: "https://x.com/dailyworks/status/7080", caption: 'Opper adapted the small language model "Qwen35-4B" to play Pac-Man with fewer training examples, while preserving the original benchmark setup…' };
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public X profile"; },
    async extractList() { return [post]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [{ id: 708, text: expected }] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, post.url);
});

test("X searches from the account when a post is absent from the loaded profile timeline", async () => {
  const expected = "Opper adapted the small language model Qwen3.5-4B to play Pac-Man, using a compact policy and a fresh set of experiments to compare its performance.";
  const profilePost = { url: "https://x.com/ai_kra_name/status/7000", caption: "An unrelated recent update from the account." };
  const searchPost = { url: "https://x.com/ai_kra_name/status/21942", caption: `${expected.slice(0, 96)}…` };
  const calls = [];
  const driver = {
    async goto(url) { calls.push(url); }, async pageState() { return "ok"; }, async read() { return "Search results"; },
    async extractList() { return calls.at(-1).includes("/search?") ? [searchPost] : [profilePost]; },
    async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/ai_kra_name/", items: [{ id: 21942, text: expected }] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, searchPost.url);
  const searchUrl = new URL(calls.find((url) => url.includes("/search?")));
  assert.equal(searchUrl.searchParams.get("f"), "live");
  assert.match(searchUrl.searchParams.get("q"), /^from:ai_kra_name /u);
  assert.ok(searchUrl.searchParams.get("q").split(" ").length >= 4, "search includes the account and at least three distinctive terms");
});

test("X search fixture finds a post absent from the profile feed", async () => {
  const card = cardFromFixture(xSearchFixture);
  const searchPost = extractPublicationCards({ querySelectorAll: (selector) => selector === 'article[data-testid="tweet"]' ? [card] : [] }, "x", "https://x.com/search")[0];
  const expected = "Seafarer vacancy 3rd Officer on a General Cargo\nSalary 3 300 USD\nJoin date: 2026-11-25\nhttps://gloap.net/en/vacancy/item/7002/";
  const profilePost = extractPublicationCards({ querySelectorAll: (selector) => selector === 'article[data-testid="tweet"]' ? [cardFromFixture(xAbsentProfileFixture)] : [] }, "x", "https://x.com/GloapNet/")[0];
  const current = [];
  const visitedSearches = [];
  const driver = {
    async goto(url) { current[0] = url; if (url.includes("/search?")) visitedSearches.push(new URL(url).searchParams.get("q")); },
    async pageState() { return "ready"; }, async read() { return "Search results"; },
    async extractList() { return current[0]?.includes("/search?") ? (new URL(current[0]).searchParams.get("q").includes("/item/7002/") ? [searchPost] : []) : [profilePost]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/GloapNet/",
    minimum_age_minutes: 10, items: [{ id: 7002, sent_at: new Date(Date.now() - 20 * 60_000).toISOString(), text: expected }] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, searchPost.url);
  assert.ok(visitedSearches.some((query) => query.includes('"https://gloap.net/en/vacancy/item/7002/"')));
});

test("the exact text typed into the post field matches the X caption", async () => {
  const typedText = "AI Worker published the final approved caption with the new model details and launch date.";
  const post = { url: "https://x.com/dailyworks/status/7003", caption: typedText, text: typedText };
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public X profile"; },
    async extractList() { return [post]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [{ id: 703, text: typedText }] });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, post.url);
});

test("an unrelated X post does not match a long expected AI answer", async () => {
  const post = { url: "https://x.com/dailyworks/status/7004", text: "Local council approves a new bridge after the public transport funding vote." };
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public X profile"; },
    async extractList() { return [post]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [{ id: 704,
    text: "OpenAI announced a Sora video model collaboration with Nvidia and Runway in Beijing after its H200 testing programme." }] });
  assert.equal(result.items[0].status, "unverifiable");
});

test("event titles are ignored while real text matches after emoji, hashtag, whitespace and preview normalization", async () => {
  const post = { url: "https://www.pinterest.com/dailyworks/pin/987654321/",
    text: "🔥 TOP-5 Studies on Meditation and Mindfulness from 03.06.2026 #Mindfulness\n\nRead more https://o-keto.com/studies/meditation/" };
  const driver = {
    async goto() {}, async pageState() { return "ok"; }, async read() { return "Public Pinterest profile"; },
    async extractList() { return [post]; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "pinterest", profile_url: "https://www.pinterest.com/dailyworks/_created/", items: [
    { id: 541, title: "material.published", text: "TOP-5 Studies on Meditation and Mindfulness from 03.06.2026 — selected sources", material_url: "https://o-keto.com/studies/meditation/" },
  ] });
  assert.equal(result.items[0].status, "unverifiable", "matching text and material URL cannot identify the requested pin without its pin ID");
  assert.equal(result.items[0].reason, "pin_id_missing");

  const falsePositive = await readPublicationProfile(driver, { platform: "pinterest", profile_url: "https://www.pinterest.com/dailyworks/_created/", items: [
    { id: 542, title: "material.published", text: "A different publication text with enough unique words to avoid a match" },
  ] });
  assert.equal(falsePositive.items[0].status, "unverifiable", "the event key itself is never used as the caption, and the feed has no dated boundary");
});

test("publication audit reader forwards the rendered URL method used for pin identity", async () => {
  const calls = [];
  const driver = { async url() { calls.push("url"); return "https://www.pinterest.com/pin/987654321012/"; }, async read() { return "pin"; } };
  const operations = [];
  const reader = createPublicationAuditReader(driver, (op, method, args) => { operations.push(op); return method(...args); });
  assert.equal(await reader.url(), "https://www.pinterest.com/pin/987654321012/");
  assert.equal(await reader.read(), "pin");
  assert.deepEqual(calls, ["url"]);
  assert.deepEqual(operations, ["url", "read"]);
});

test("Pinterest checks the returned pin URL directly and skips the board when the pin is confirmed", async () => {
  const pinUrl = "https://www.pinterest.com/pin/987654321012/";
  const card = cardFromFixture(pinterestPinFixture);
  const document = { querySelectorAll: (selector) => selector === PUBLICATION_READERS.pinterest.cards ? [card] : [] };
  const posts = extractPublicationCards(document, "pinterest", pinUrl);
  const calls = [];
  const driver = {
    async goto(url) { calls.push(url); }, async pageState() { return "ok"; },
    async read() { return "Pin detail"; }, async extractList() { return posts; }, async scroll() { assert.fail("confirmed pin must not scan the board"); },
  };
  const result = await readPublicationProfile(driver, { platform: "pinterest", profile_url: "https://www.pinterest.com/dailyworks/_created/", items: [
    { id: 875, url: pinUrl, title: "The published pin" },
  ] });
  assert.deepEqual(calls, [pinUrl]);
  assert.deepEqual(result.items, [{ item_id: 875, status: "found", post_url: pinUrl }]);
});

test("Pinterest caption matching requires the rendered pin to identify the requested pin", async () => {
  const profileUrl = "https://www.pinterest.com/dailyworks/_created/";
  const pinUrl = "https://www.pinterest.com/pin/987654321012/";
  const otherPinUrl = "https://www.pinterest.com/pin/111111111111/";
  const caption = "A concise caption with several distinct words about a quiet winter garden.";
  let currentUrl = "";
  const driver = {
    async goto(url) { currentUrl = url === pinUrl ? otherPinUrl : url; },
    async url() { return currentUrl; }, async pageState() { return "ok"; },
    async read() { return caption; },
    async extractList() { return currentUrl === profileUrl ? [{ url: otherPinUrl, text: caption, caption }] : []; }, async scroll() {},
  };
  const redirected = await readPublicationProfile(driver, { platform: "pinterest", profile_url: profileUrl, items: [
    { id: 877, url: pinUrl, text: caption },
  ] });
  assert.notEqual(redirected.items[0]?.status, "found", "matching body text or a different card URL is not identity proof");

  driver.goto = async (url) => { currentUrl = url; };
  driver.extractList = async () => [];
  const verified = await readPublicationProfile(driver, { platform: "pinterest", profile_url: profileUrl, items: [
    { id: 878, url: pinUrl, text: caption },
  ] });
  assert.deepEqual(verified.items[0], { item_id: 878, status: "found", post_url: pinUrl },
    "a matching caption is accepted when the rendered URL confirms the requested pin");
});

test("Pinterest falls back to a scrolling board when the returned pin page cannot confirm it", async () => {
  const profileUrl = "https://www.pinterest.com/dailyworks/_created/";
  const pinUrl = "https://www.pinterest.com/pin/987654321012/";
  const fixturePost = (html) => extractPublicationCards({ querySelectorAll: (selector) => selector === PUBLICATION_READERS.pinterest.cards ? [cardFromFixture(html)] : [] }, "pinterest", profileUrl)[0];
  const first = { ...fixturePost(pinterestBoardFixture), url: "https://www.pinterest.com/pin/111111111111/", created_at: new Date(Date.now() - 5 * 60 * 1000).toISOString() };
  const target = { ...fixturePost(pinterestPinFixture), url: pinUrl, created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() };
  let position = 0;
  const calls = [];
  const driver = {
    async goto(url) { calls.push(url); }, async pageState() { return "ok"; },
    async read() { return "Unrelated page text"; },
    async extractList({ item }) {
      if (item === "time[datetime]") return [];
      return calls.at(-1) === pinUrl ? [] : position ? [first, target] : [first];
    },
    async scroll() { position++; },
  };
  const oldest = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const result = await readPublicationProfile(driver, { platform: "pinterest", profile_url: profileUrl, oldest_checked_send_at: oldest, items: [
    { id: 876, url: pinUrl, title: "Pinterest publication fixture with a unique first line.", sent_at: oldest },
  ] });
  assert.deepEqual(calls.slice(0, 2), [pinUrl, profileUrl]);
  assert.ok(position > 0, "the board fallback scrolls past its first page");
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, pinUrl);
});

test("X, Threads, Pinterest, TikTok and Instagram scroll until a card predates the oldest checked send", async () => {
  const profiles = {
    x: "https://x.com/dailyworks/", threads: "https://www.threads.com/@dailyworks/",
    pinterest: "https://www.pinterest.com/dailyworks/_created/", tiktok: "https://www.tiktok.com/@dailyworks/",
    instagram: "https://www.instagram.com/dailyworks/",
  };
  const oldestSend = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const older = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  for (const [platform, profile_url] of Object.entries(profiles)) {
    const host = new URL(profile_url).hostname;
    const postUrl = platform === "x" ? "https://x.com/dailyworks/status/123"
      : platform === "threads" ? "https://www.threads.com/@dailyworks/post/123"
        : platform === "pinterest" ? "https://www.pinterest.com/dailyworks/pin/123/"
          : platform === "tiktok" ? "https://www.tiktok.com/@dailyworks/video/123"
            : "https://www.instagram.com/p/123/";
    assert.ok(host);
    let position = 0;
    const cards = [{ url: postUrl, text: "A recent unrelated post", created_at: recent },
      { url: postUrl.replace(/123\/?$/u, "456"), text: "An older unrelated post", created_at: older }];
    const scrolls = [];
    const driver = {
      async goto() {}, async pageState() { return "ok"; }, async read() { return "Unrelated public caption text"; },
      async extractList({ item }) {
        if (item === "time[datetime]") return [];
        return cards.slice(0, position ? 2 : 1);
      },
      async scroll() { scrolls.push(platform); position++; },
    };
    const result = await readPublicationProfile(driver, { platform, profile_url, oldest_checked_send_at: oldestSend, items: [
      { id: 601, title: "material.published", url: platform === "pinterest" ? "https://www.pinterest.com/pin/789/" : undefined,
        text: "A checked post caption not present in the visible profile", sent_at: oldestSend },
    ] });
    assert.equal(result.items[0].status, "not_found", `${platform} must read through the oldest checked send before deciding`);
    assert.ok(scrolls.length > 0, `${platform} must scroll past recent cards`);
  }
});

test("recent sends stay pending and do not open a profile", async () => {
  let opened = false;
  const driver = {
    async goto() { opened = true; }, async pageState() { return "ok"; }, async read() { return ""; },
    async extractList() { return []; }, async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/dailyworks/", items: [
    { id: 602, title: "material.published", text: "A post sent only thirty minutes ago", sent_at: new Date(Date.now() - 30 * 60 * 1000).toISOString() },
  ] });
  assert.equal(opened, false);
  assert.equal(result.items[0].status, "pending");
});

test("Instagram reads a bounded profile window and keeps absent captions unverifiable until the age boundary is reached", async () => {
  const profile = "https://www.instagram.com/dailyworks/";
  const posts = Array.from({ length: 60 }, (_, index) => ({ url: "https://www.instagram.com/p/post" + (index + 1) + "/", text: "" }));
  const opened = [];
  const driver = {
    async goto(url) { if (url !== profile) opened.push(url); },
    async pageState() { return "ok"; },
    async read() { return "Caption body for an unrelated Instagram post"; },
    async extractList() { return posts; },
    async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "instagram", profile_url: profile, items: [
    { id: 163, title: "material.published", text: "A caption that is not among the recent posts", sent_at: new Date(Date.now() - 90 * 60 * 1000).toISOString() },
  ] });
  assert.equal(opened.length, 50, "detail pages are bounded while the profile reader preserves a larger scroll window");
  assert.equal(result.items[0].status, "unverifiable");
  assert.equal(result.items[0].reason, "instagram_read_limit");
});

test("an old pinned post at the top is not the age boundary; a real boundary follows a newer post", async () => {
  const { boundaryIndex } = await import("./publication-audit.mjs");
  const oldest = Date.parse("2026-11-10T10:00:00Z");
  const pinnedThenNew = [
    { created_at: "2026-09-01T10:00:00Z" },
    { created_at: "2026-11-12T08:00:00Z" },
    { created_at: "2026-11-09T08:00:00Z" },
  ];
  assert.equal(boundaryIndex(pinnedThenNew, oldest), 2, "the old post after a newer one is the boundary");
  assert.equal(boundaryIndex([{ created_at: "2026-09-01T10:00:00Z" }], oldest), -1, "a lone pinned old post is not a boundary");
  const allOld = ["2026-09-01", "2026-08-01", "2026-07-01", "2026-06-01"].map((d) => ({ created_at: `${d}T10:00:00Z` }));
  assert.equal(boundaryIndex(allOld, oldest), 3, "past the three pinned slots an old post is the boundary");
});

test("Instagram: a post matched by its permalink past the 50 detail pages stays found next to an absent one (revmux 12.11.2026)", async () => {
  const profile = "https://www.instagram.com/dailyworks/";
  const posts = Array.from({ length: 60 }, (_, index) => ({ url: "https://www.instagram.com/p/post" + (index + 1) + "/", text: "" }));
  const driver = {
    async goto() {}, async pageState() { return "ok"; },
    async read() { return "Caption body for an unrelated Instagram post"; },
    async extractList() { return posts; }, async scroll() {},
  };
  const sentAt = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const result = await readPublicationProfile(driver, { platform: "instagram", profile_url: profile, items: [
    { id: 1, url: "https://www.instagram.com/p/post55/", text: "Matched by its permalink", sent_at: sentAt },
    { id: 2, text: "A caption that is not among the recent posts", sent_at: sentAt },
  ] });
  assert.deepEqual(result.items.map(({ item_id, status }) => [item_id, status]), [[1, "found"], [2, "unverifiable"]]);
  assert.equal(result.items[0].post_url, "https://www.instagram.com/p/post55/");
});

test("Instagram: an old pinned post in the first detail page does not end the detail pass or drop the other posts", async () => {
  const profile = "https://www.instagram.com/dailyworks/";
  const oldest = "2026-11-10T10:00:00Z";
  const grid = [
    { url: "https://www.instagram.com/p/pinned/", text: "", created_at: "2026-09-01T10:00:00Z" },
    { url: "https://www.instagram.com/p/fresh/", text: "", created_at: "" },
    { url: "https://www.instagram.com/p/older/", text: "", created_at: "2026-11-01T10:00:00Z" },
  ];
  const captions = { "https://www.instagram.com/p/pinned/": "Pinned welcome post of the profile",
    "https://www.instagram.com/p/fresh/": "The fresh recipe caption that went out today",
    "https://www.instagram.com/p/older/": "An older recipe caption of last week" };
  const dates = { "https://www.instagram.com/p/fresh/": "2026-11-12T08:00:00Z" };
  let current = profile;
  const opened = [];
  const driver = {
    async goto(url) { current = url; if (url !== profile) opened.push(url); },
    async pageState() { return "ok"; },
    async read() { return captions[current] || "Profile page body text"; },
    async extractList(spec) {
      if (spec.item === "time[datetime]") return dates[current] ? [{ created_at: dates[current] }] : [];
      return grid;
    },
    async scroll() {},
  };
  const result = await readPublicationProfile(driver, { platform: "instagram", profile_url: profile, oldest_checked_send_at: oldest, items: [
    { id: 7, text: "The fresh recipe caption that went out today", sent_at: "2026-11-12T07:00:00Z" },
    { id: 8, url: "https://www.instagram.com/p/older/", text: "An older recipe caption of last week", sent_at: oldest },
  ] });
  assert.ok(opened.includes("https://www.instagram.com/p/fresh/"), "the pinned slot is not the age boundary");
  assert.deepEqual(result.items.map(({ item_id, status }) => [item_id, status]), [[7, "found"], [8, "found"]]);
});

test("a non-vacancy post whose link shows only as a domain card still matches by its text (o-keto X, alert 1397, 17.11.2026)", async () => {
  const text = "TOP-5 Studies on Biohacking and Longevity from 12.06.2026 - 19.06.2026. REPROGRAMMING: Promoting resilience through geroprotectors";
  const posts = [
    { url: "https://x.com/oKetoCom/status/1", text: `${text}… o-keto.com Nutrition and Orthomolecular Medicine News`, created_at: new Date(Date.now() - 60 * 60_000).toISOString() },
    { url: "https://x.com/oKetoCom/status/0", text: "How to Make Spice Blends at Home", created_at: new Date(Date.now() - 18 * 3600_000).toISOString() },
  ];
  const items = [{ id: 28747, sent_at: new Date(Date.now() - 61 * 60_000).toISOString(), text, material_url: "https://o-keto.com/en/news/nutrition-and-orthomolecular-medicine-news/" }];
  const driver = { async goto() {}, async pageState() { return "ready"; }, async read() { return "Public profile"; },
    async extractList() { return posts; }, async scroll() {} };
  const result = await readPublicationProfile(driver, { platform: "x", profile_url: "https://x.com/oKetoCom", items, minimum_age_minutes: 60 });
  assert.equal(result.items[0].status, "found");
  assert.equal(result.items[0].post_url, posts[0].url);
});

function linkedinDriver({ url = "https://www.linkedin.com/feed/update/urn:li:ugcPost:7531390701960556544/", state = "ready", body = "Feed", cards = [] } = {}) {
  const calls = [];
  return { calls, driver: {
    async goto(target) { calls.push(["goto", target]); },
    url() { return url; },
    async pageState() { return state; },
    async read() { return body; },
    async extractList({ item }) { calls.push(["extractList", item]); return item === "main" ? [] : cards; },
    async scroll() { calls.push(["scroll"]); },
  } };
}
const linkedinItem = { id: 42271, url: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7531390701960556544/", author: "Roman Example",
  text: "Шесть новостей ИИ за сутки\n\n1. Walmart подключила Muse от Meta к распродаже Black Friday", sent_at: "2020-01-01T00:00:00Z" };

test("LinkedIn: the post's own page in a logged-in browser confirms it by author and text start", async () => {
  const { driver, calls } = linkedinDriver({ cards: [{ author: "Roman Example\nAuthor", caption: "Шесть новостей ИИ за сутки 1. Walmart подключила Muse от Meta к распродаже Black Friday …see more", text: "" }] });
  const result = await readPublicationProfile(driver, { platform: "linkedin", profile_url: "", items: [linkedinItem] });
  assert.deepEqual(result.items.map((row) => [row.item_id, row.status]), [[42271, "found"]]);
  assert.equal(result.items[0].via, "logged_in_browser");
  assert.deepEqual(calls[0], ["goto", linkedinItem.url]);
  assert.ok(!calls.some(([op]) => op === "scroll"), "only the post page is read");
});

test("LinkedIn: without a login nothing is concluded", async () => {
  const authwall = linkedinDriver({ url: "https://www.linkedin.com/authwall?trk=x", cards: [] });
  assert.equal((await readPublicationProfile(authwall.driver, { platform: "linkedin", items: [linkedinItem] })).platform_reason, "login_required");
  const join = linkedinDriver({ body: "Join LinkedIn Sign in to view more content", cards: [] });
  assert.equal((await readPublicationProfile(join.driver, { platform: "linkedin", items: [linkedinItem] })).platform_reason, "login_required");
});

test("LinkedIn: another author's post with the same text is not a confirmation", async () => {
  const { driver } = linkedinDriver({ cards: [{ author: "Someone Else", caption: "Шесть новостей ИИ за сутки 1. Walmart подключила Muse от Meta к распродаже Black Friday", text: "" }] });
  const result = await readPublicationProfile(driver, { platform: "linkedin", items: [linkedinItem] });
  assert.equal(result.items[0].status, "unverifiable");
  assert.equal(result.items[0].reason, "author_mismatch");
});

test("LinkedIn: a removed post is absent only when the logged-in page says so", async () => {
  const removed = linkedinDriver({ body: "This post cannot be displayed", cards: [{ author: "Roman Example", caption: "", text: "" }] });
  assert.equal((await readPublicationProfile(removed.driver, { platform: "linkedin", items: [linkedinItem] })).items[0].status, "not_found");
});
