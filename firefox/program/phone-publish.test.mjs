import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

function make(api, extra = {}) {
  const driver = { url: async () => "", title: async () => "", isPaused: async () => false };
  return new Interpreter({ driver, job: { state: { item: { key: "approved-1" } }, domains: [], params: {}, limits: {} },
    api: { permit: async () => ({ ok: true, key: "approved-1", action_id: "a:1" }), ...api }, human: new Pacing({ fast: true }), ...extra });
}

const step = { op: "phone_publish", where: "phone", submit: true, device_id: 9, platform: "tiktok", destination: "tiktok_video",
  media_id: "41", caption: "{{item.caption}}", into: "result", _ai_path: "1", _p: "steps[0]" };

test("a browser template permalink read is attached to the send outcome", async () => {
  const url = "https://www.threads.com/@owner/post/abc123";
  const it = make({});
  it.driver.read = async () => url;
  await it.run([{ op: "get", selector: 'a[href*="/post/"]', attr: "href", into: "published_url", optional: true }]);
  assert.equal(it.publishedUrl, url);
  const sent = await it.record("approved-1", true);
  assert.equal(sent.detail.published_url, url);
});

test("phone publication asks the existing permit before it queues and records sent", async () => {
  const calls = [];
  const it = make({
    permit: async (...args) => { calls.push(["permit", ...args]); return { ok: true, key: "approved-1", action_id: "a:1" }; },
    phonePublish: async (body) => { calls.push(["publish", body]); return { status: "sent", job_id: 12, result: { post_confirmed: true } }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.vars.item.caption = "Caption actually submitted from the phone publishing step.";
  it.allowSubmit = true;
  await it.run([step]);
  await it.settle();
  assert.equal(calls[0][0], "permit");
  assert.equal(calls[0][3], "phone_publish");
  assert.equal(calls[1][0], "publish");
  assert.equal(calls[1][1].device_id, 9);
  assert.equal(calls[1][1].media_id, 41);
  assert.equal(calls[1][1].destination, "tiktok_video");
  assert.equal(calls[1][1].step_path, "1");
  assert.equal(it.vars.result.status, "sent");
  assert.equal(it.sent[0].detail.published_text, "Caption actually submitted from the phone publishing step.");
});

test("Threads phone recipe rewrites an over-limit caption once before the server API receives it", async () => {
  const calls = [];
  const it = make({
    ai: async (payload) => { calls.push(["ai", payload]); return { text: "Сокращённый пост с сохранённой ссылкой https://example.test/source" }; },
    phonePublish: async (body) => { calls.push(["publish", body]); return { status: "sent", job_id: 19, result: {} }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  const caption = `${"Длинная часть публикации. ".repeat(26)}https://example.test/source`;
  it.allowSubmit = true;
  await it.run([{ ...step, op: "phone_recipe", platform: "threads", destination: "threads_post", media_id: "", caption }]);
  await it.settle();
  assert.equal(calls[0][0], "ai");
  assert.match(calls[0][1].instruction, /Сократи текст до 500 знаков/);
  assert.equal(calls[1][0], "publish");
  assert.equal(calls[1][1].caption, "Сокращённый пост с сохранённой ссылкой https://example.test/source");
  assert.ok([...calls[1][1].caption].length <= 500);
});

test("phone thumbnail cover passes the generated cover URL in the phone job payload", async () => {
  const calls = [];
  const it = make({
    permit: async () => ({ ok: true, key: "approved-1", action_id: "a:cover" }),
    phonePublish: async (body) => { calls.push(body); return { status: "sent", job_id: 13, result: {} }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.vars.video = { cover_url: "https://aimage.example.test/app/automation-files/1/123e4567-e89b-12d3-a456-426614174000.jpg?signature=valid" };
  it.allowSubmit = true;
  await it.run([{ ...step, thumbnail: "cover" }]);
  await it.settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cover_url, it.vars.video.cover_url);
});

test("phone publishing passes the generated cover title for the server gallery filename", async () => {
  const calls = [];
  const it = make({
    permit: async () => ({ ok: true, key: "approved-1", action_id: "a:title" }),
    phonePublish: async body => { calls.push(body); return { status: "sent", job_id: 131, result: {} }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.vars.video = { cover_title: "Свіжий рецепт" };
  it.allowSubmit = true;
  await it.run([{ ...step, platform: "instagram", destination: "instagram_reel" }]);
  await it.settle();
  assert.equal(calls[0].cover_title, "Свіжий рецепт");
});

test("cover-enabled Instagram and TikTok captions start with the generated video title", async () => {
  for (const platform of ["instagram", "tiktok"]) {
    const calls = [];
    const it = make({
      permit: async () => ({ ok: true, key: "approved-1", action_id: `a:${platform}` }),
      phonePublish: async body => { calls.push(body); return { status: "sent", job_id: 14, result: {} }; },
      phonePublishStatus: async () => { throw new Error("unexpected poll"); },
    });
    it.vars.video = { cover_url: "https://aimage.example.test/cover.jpg", video_title: "Фактический заголовок" };
    it.vars.item.caption = "Краткое описание ролика";
    it.allowSubmit = true;
    await it.run([{ ...step, platform, destination: platform === "instagram" ? "instagram_reel" : "tiktok_video", thumbnail: "cover" }]);
    await it.settle();
    assert.equal(calls[0].caption, "Фактический заголовок\nКраткое описание ролика");
  }
});

test("YouTube thumbnail cover passes its choice and generated cover URL to core", async () => {
  const calls = [];
  const it = make({
    permit: async () => ({ ok: true, key: "approved-1", action_id: "a:youtube-cover" }),
    youtubeUpload: async (body) => { calls.push(body); return { status: "sent", video_id: "yt-1", url: "https://www.youtube.com/watch?v=yt-1", thumbnail: { status: "set" } }; },
    youtubeUploadStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.vars.video = { videos: [{ video_id: 12 }], video_title: "Фактический заголовок", cover_url: "https://aimage.example.test/app/automation-files/1/123e4567-e89b-12d3-a456-426614174000.jpg?signature=valid" };
  it.allowSubmit = true;
  await it.run([{ op: "youtube_upload", where: "server", submit: true, video: "{{video.videos.0.video_id}}", title: "", thumbnail: "cover", into: "youtube" }]);
  await it.settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].thumbnail, "cover");
  assert.equal(calls[0].title, "Фактический заголовок");
  assert.equal(calls[0].cover_url, it.vars.video.cover_url);
  assert.equal(it.vars.youtube.thumbnail.status, "set");
});

test("YouTube upload resolves event metadata for privacy, tags, playlist, disclosure and captions", async () => {
  const calls = [];
  const it = make({
    permit: async () => ({ ok: true, key: "approved-1", action_id: "a:youtube-options" }),
    youtubeUpload: async body => { calls.push(body); return { status: "sent", video_id: "yt-options", url: "https://www.youtube.com/watch?v=yt-options" }; },
    youtubeUploadStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.vars.video = { videos: [{ video_id: 12 }], cover_url: "https://aimage.example.test/cover.jpg" };
  it.vars.item.data = { video_id: 12, cover_url: it.vars.video.cover_url, copy: { title: "Approved title", description: "Approved details" }, youtube_connection_id: 24, youtube_publish: {
    privacy: "unlisted", publish_at: "2026-12-01T10:00:00Z", tags: ["health", "daily care"], playlist_id: "PL-example",
    add_to_playlist: true, thumbnail: "cover", made_for_kids: true, contains_synthetic_media: true,
    caption_content: "1\n00:00:00,000 --> 00:00:01,000\nHello\n", caption_format: "srt", caption_language: "en-US", caption_name: "English",
  } };
  it.allowSubmit = true;
  await it.run([{ op: "youtube_upload", where: "server", submit: true, video: "{{item.data.video_id}}", title: "{{item.data.copy.title}}",
    description: "{{item.data.copy.description}}", channel: "{{item.data.youtube_connection_id}}", tags: "{{item.data.youtube_publish.tags}}",
    privacy: "{{item.data.youtube_publish.privacy}}", publish_at: "{{item.data.youtube_publish.publish_at}}", playlist_id: "{{item.data.youtube_publish.playlist_id}}",
    add_to_playlist: "{{item.data.youtube_publish.add_to_playlist}}", thumbnail: "{{item.data.youtube_publish.thumbnail}}", cover_url: "{{item.data.cover_url}}",
    made_for_kids: "{{item.data.youtube_publish.made_for_kids}}", contains_synthetic_media: "{{item.data.youtube_publish.contains_synthetic_media}}",
    caption_content: "{{item.data.youtube_publish.caption_content}}", caption_format: "{{item.data.youtube_publish.caption_format}}",
    caption_language: "{{item.data.youtube_publish.caption_language}}", caption_name: "{{item.data.youtube_publish.caption_name}}", into: "youtube" }]);
  await it.settle();
  assert.equal(calls.length, 1);
  assert.deepEqual({ channel: calls[0].channel, privacy: calls[0].privacy, tags: calls[0].tags, publish_at: calls[0].publish_at,
    playlist_id: calls[0].playlist_id, add_to_playlist: calls[0].add_to_playlist, thumbnail: calls[0].thumbnail, cover_url: calls[0].cover_url,
    made_for_kids: calls[0].made_for_kids, contains_synthetic_media: calls[0].contains_synthetic_media, caption_content: calls[0].caption_content,
    caption_format: calls[0].caption_format, caption_language: calls[0].caption_language, caption_name: calls[0].caption_name }, {
    channel: 24, privacy: "unlisted", tags: ["health", "daily care"], publish_at: "2026-12-01T10:00:00Z", playlist_id: "PL-example",
    add_to_playlist: true, thumbnail: "cover", cover_url: "https://aimage.example.test/cover.jpg", made_for_kids: true, contains_synthetic_media: true,
    caption_content: "1\n00:00:00,000 --> 00:00:01,000\nHello\n", caption_format: "srt", caption_language: "en-US", caption_name: "English",
  });
});

test("dry runs never ask permission or enqueue a phone publication", async () => {
  let called = false;
  const it = make({ permit: async () => { called = true; return { ok: true }; }, phonePublish: async () => { called = true; }, phonePublishStatus: async () => { called = true; } }, { dry: true });
  await it.run([step]);
  assert.equal(called, false);
  assert.equal(it.vars.result, null);
});

test("Reddit sends only community, title, and URL-free body through the phone template", async () => {
  const calls = [];
  const redditStep = { op: "phone_publish", where: "phone", submit: true, device_id: 1, platform: "reddit", destination: "reddit_post",
    community: "r/AI_in_Practice", title: "A careful AI update", body: "A short plain text explanation.", into: "result", _ai_path: "1", _p: "steps[0]" };
  const it = make({
    permit: async (...args) => { calls.push(["permit", ...args]); return { ok: true, key: "approved-1", action_id: "reddit:1" }; },
    phonePublish: async (body) => { calls.push(["publish", body]); return { status: "sent", job_id: 21, result: { post_confirmed: true } }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.allowSubmit = true;
  await it.run([redditStep]);
  await it.settle();
  assert.equal(calls[0][0], "permit");
  assert.deepEqual({ ...calls[1][1], action_id: undefined, key: undefined, step_path: undefined }, {
    device_id: 1, media_id: null, platform: "reddit", destination: "reddit_post", community: "r/AI_in_Practice",
    title: "A careful AI update", body: "A short plain text explanation.", action_id: undefined, key: undefined, step_path: undefined,
  });
  assert.equal(Object.hasOwn(calls[1][1], "caption"), false);
  assert.equal(it.vars.result.status, "sent");
  assert.equal(it.sent[0].detail.published_text, "A careful AI update\n\nA short plain text explanation.");
});

test("a source's bare domain in a Reddit post is written as its name, an address is still refused", async () => {
  const { brandNames } = await import("./reddit-text.mjs");
  assert.equal(brandNames("From news.ycombinator.com and github.com, via agentusecases.ai."), "From Y Combinator and GitHub, via Agentusecases.");
  assert.equal(brandNames("Built with Node.js for bbc.co.uk"), "Built with Node JS for Bbc");
  for (const address of ["https://github.com/a", "github.com/a", "www.example.com/x", "10.0.0.1", "me@example.com", "it works.Next one"]) assert.equal(brandNames(address), address);
  assert.equal(brandNames("Version 5.4 works. Next sentence."), "Version 5.4 works. Next sentence.");
});

test("Reddit URL guard stops before reserving permission or enqueueing", async () => {
  let calls = 0;
  const redditStep = { op: "phone_publish", where: "phone", submit: true, device_id: 1, platform: "reddit", destination: "reddit_post",
    community: "r/AI_in_Practice", title: "A careful AI update", body: "Read more at пример.рф/news.", into: "result" };
  const it = make({
    permit: async () => { calls++; return { ok: true, key: "approved-1", action_id: "reddit:1" }; },
    phonePublish: async () => { calls++; return { status: "sent" }; },
    phonePublishStatus: async () => { calls++; return { status: "sent" }; },
  });
  it.allowSubmit = true;
  await assert.rejects(it.run([redditStep]), /Reddit: заголовок и текст не должны содержать URL/);
  assert.equal(calls, 0);
});

test("phone_recipe Threads follow, bio and reply send their fields without media (15.11.2026)", async () => {
  const bodies = [];
  const it = make({
    phonePublish: async (body) => { bodies.push(body); return { status: "sent", job_id: 30 + bodies.length, result: { post_confirmed: true } }; },
    phonePublishStatus: async () => { throw new Error("unexpected poll"); },
  });
  it.allowSubmit = true;
  const base = { op: "phone_recipe", where: "phone", submit: true, device_id: 1, platform: "threads", recipe: { version: 1, steps: [] }, _ai_path: "1", _p: "steps[0]" };
  await it.run([
    { ...base, destination: "threads_follow", queries: ["AI tools", "ChatGPT"], count: 3, expected_handle: "@ai_kra_name", into: "f" },
    { ...base, destination: "threads_profile_bio", bio: "Practical AI", expected_handle: "@ai_kra_name", into: "b" },
    { ...base, destination: "threads_reply", comment_url: "https://www.threads.com/@x/post/1", comment_text: "Nice", author_handle: "@x", reply_text: "Thanks!", into: "r" },
  ]);
  await it.settle();
  assert.equal(bodies.length, 3);
  assert.deepEqual([bodies[0].queries, bodies[0].count, bodies[0].expected_handle], [["AI tools", "ChatGPT"], 3, "@ai_kra_name"]);
  assert.equal(bodies[1].bio, "Practical AI");
  assert.deepEqual([bodies[2].comment_url, bodies[2].comment_text, bodies[2].author_handle, bodies[2].caption], ["https://www.threads.com/@x/post/1", "Nice", "@x", "Thanks!"]);
});
