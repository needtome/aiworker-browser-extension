import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import {
  splitSentences, splitNewsScenes, splitVideoTextScenes, normalizeVideoRemakeScript, sceneDuration, runVideoOp, findSceneAsset, chooseCandidate, buildAss, PROVIDER_ORDER, searchStock, buildCharacterScenePrompt, videoCharacterSelection,
  validateBrollPlan, brollTimeline, validateAiPronunciation,
  selectSceneSource, buildSceneImagePrompt, enforceImageCap, assertImageRouteAvailable, videoImageDownloadHosts, applyVideoReviewPatch, makeSpeech, parseVoiceTracks, selectSpeechProvider, retrySpeechConnectTimeout,
} from "./video.mjs";
import { animationHtml, VIDEO_ANIMATION_TEMPLATES } from "./video-templates.mjs";
import { fitTitleLayout } from "./video-pdx-title.mjs";
import { subtitleHtml, computeSubtitleAutoSize, MIN_SUBTITLE_AUTO_SIZE } from "./video-style.mjs";
import {
  acquireRenderLock, withVideoWorkspace, buildFfmpegInvocation, renderVideo, renderBrollVideo, normalizeBrollSource, writeBrollSubtitles, downloadAsset, assetFileExists, ensureAssetFile, speechCacheKey, speechReportKey, synthesizeElevenLabs, writeManagedSpeech, mediaDuration,
  readSpeechCache, writeSpeechCache, runWithQualityRetry, qualityRetrySettings, buildMusicFilterGraph, resolveVideoMusicSelection,
} from "./video-render-node.mjs";
import { effectiveVideoStyle, professionalVideoProfile } from "./video-style.mjs";
import { CHARACTER_CAMERAS } from "./video-character.mjs";

test("approved script event characters override task defaults and enable character frames", () => {
  const selection = videoCharacterSelection("7,8", "off", { key: "evt:42", character_persona_ids: [9], data: { character_persona_ids: [9] } });
  assert.deepEqual(selection, { personaIds: [9], characterMode: true, sourceEventId: 42 });
});

test("video music graph fades a sufficiently long clip at the video end", () => {
  const graph = buildMusicFilterGraph({ input: 2, videoDuration: 28, trackDuration: 30.8 });
  assert.equal(graph.mode, "single_fade_out");
  assert.match(graph.filter, /atrim=duration=28\.000/);
  assert.match(graph.filter, /afade=t=out:st=26\.800:d=1\.200/);
  assert.doesNotMatch(graph.filter, /acrossfade/);
});

test("character scene prompts retain every persona appearance and approved reference order", () => {
  const result = buildCharacterScenePrompt("A scene at a garden table", { characters: [
    { persona_id: 41, name: "Professor", appearance: "silver hair; cream coat", reference_ids: [8, 3] },
    { persona_id: 72, name: "Mila", appearance: "short auburn hair; green dress", reference_ids: [5] },
  ] });
  assert.match(result.prompt, /Professor: silver hair; cream coat/);
  assert.match(result.prompt, /Mila: short auburn hair; green dress/);
  assert.ok(result.prompt.indexOf("Professor:") < result.prompt.indexOf("Mila:"));
  assert.deepEqual(result.personaIds, [41, 72]);
  assert.deepEqual(result.referenceIds, [8, 3, 5]);
});

test("video music graph loops a short clip with equal power crossfades", () => {
  const graph = buildMusicFilterGraph({ input: 2, videoDuration: 72, trackDuration: 30.8 });
  assert.equal(graph.mode, "equal_power_crossfade_loop");
  assert.match(graph.filter, /asplit=3/);
  assert.equal((graph.filter.match(/acrossfade=d=2\.500:c1=exp:c2=exp/g) || []).length, 2);
  assert.match(graph.filter, /atrim=duration=72\.000/);
  assert.doesNotMatch(graph.filter, /afade=t=out/);
});

test("a core selected music URL wins over a stale style library selection", () => {
  assert.deepEqual(resolveVideoMusicSelection({ musicUrl: "https://music.example/generated.mp3", musicTrack: { id: 17 }, musicTrackId: 42 }),
    { kind: "url", url: "https://music.example/generated.mp3", trackId: 42 });
  assert.deepEqual(resolveVideoMusicSelection({ musicTrack: { id: 17 } }), { kind: "style_library", trackId: 17 });
});

test("B-roll plan clamps duration, protects the opening and pointing cues, spaces starts, and caps coverage", () => {
  const transcript = [{ start: 12, end: 13, text: "Вот посмотрите на этот продукт" }];
  const plan = validateBrollPlan([
    { start: 0.5, end: 3, kind: "stock_clip", query: "opening" },
    { start: 10.5, end: 13, kind: "title", text: "Pointing" },
    { start: 2, end: 20, kind: "stock_clip", query: "first" },
    { start: 7, end: 11, kind: "zoom" },
    { start: 8, end: 14, kind: "ai_image", query: "product" },
    { start: 14, end: 18, kind: "number", text: "42" },
    { start: 18, end: 25, kind: "stock_clip", query: "too much coverage" },
    { start: 16, end: 18, kind: "stock_clip", query: "close after protected phrase" },
    { start: 20, end: 25, kind: "unknown", query: "invalid" },
  ], transcript, 20);
  assert.deepEqual(plan.map(({ start, end, kind }) => ({ start, end, kind })), [
    { start: 2, end: 6, kind: "stock_clip" },
    { start: 16, end: 18, kind: "stock_clip" },
  ]);
  assert.ok(plan.every((row, index) => index === 0 || row.start - plan[index - 1].start >= 6));
  assert.ok(plan.reduce((sum, row) => sum + row.end - row.start, 0) <= 20 * .4);
  const capped = validateBrollPlan(Array.from({ length: 10 }, (_, i) => ({ start: 2 + i * 6, end: 6 + i * 6, kind: "zoom" })), [], 60);
  assert.equal(capped.length, 6);
  assert.equal(capped.reduce((sum, row) => sum + row.end - row.start, 0), 24);
  assert.deepEqual(validateBrollPlan([{ start: 18, end: 16, kind: "stock_clip", query: "invalid interval" }], [], 20), []);
  const timeline = brollTimeline(20, plan);
  assert.deepEqual(timeline.baseAudio, { start: 0, end: 20, continuous: true });
  assert.equal(timeline.overlays[0].enable, "between(t,2.000,6.000)");
  assert.equal(timeline.overlays[1].enable, "between(t,16.000,18.000)");
});

function speechTextHarness({ aiResult = request => request.data, secrets = {} } = {}) {
  const aiCalls = [], cacheTexts = [], cacheKeys = [];
  const interpreter = { secrets, job: { account_id: "tenant-6", task_id: 1 }, vars: {}, currentStep: { path: "1" }, log() {},
    api: { async ai(request) { aiCalls.push(request); return { text: typeof aiResult === "function" ? aiResult(request) : aiResult }; } } };
  const node = { speechCacheKey(_account, _voice, _speed, text) { cacheKeys.push(text); return "speech-key"; },
    async readSpeechCache({ text }) { cacheTexts.push(text); return { path: "cached.mp3" }; }, async mediaDuration() { return 2; } };
  return { interpreter, node, aiCalls, cacheTexts, cacheKeys };
}

async function prepareSpeechForTest(harness, text, settings = {}, pronunciation = null, preserve = false, platformPronunciation = null, isAiPronunciation = false) {
  const scene = { text, ...(preserve ? { _preserve_source_text: true } : {}) };
  await makeSpeech(harness.interpreter, harness.node, scene, settings, { resolve: () => "/workspace" }, 0, pronunciation, platformPronunciation, null, isAiPronunciation);
  return scene;
}

test("Russian speech converts Latin domains without a brand style and leaves the source text intact", async () => {
  const harness = speechTextHarness({ aiResult: "Проверьте оллама точка ком. Сервис доступен." });
  const source = "Проверьте ollama.com. Сервис доступен.";
  const scene = await prepareSpeechForTest(harness, source);
  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].data, source);
  assert.match(harness.aiCalls[0].instruction, /Сохрани исходные формулировки/);
  assert.match(harness.aiCalls[0].instruction, /«ИИ»/);
  assert.equal(scene.text, source, "speech preparation does not change on-screen text or subtitles");
  assert.deepEqual(harness.cacheTexts, ["Проверьте оллама точка ком. Сервис доступен."]);
  assert.deepEqual(harness.cacheKeys, harness.cacheTexts, "the cache key uses the final provider text");
});

test("preserved scripts apply pronunciation before Latin conversion and accents after it", async () => {
  const harness = speechTextHarness({ aiResult: "Оллама работает через экзэмпл точка ком в версии три точка два." });
  await prepareSpeechForTest(harness, "Ollama работает через example.com в версии 3.2.", { customAccents: "олламА" }, { Ollama: "Оллама" }, true);
  assert.equal(harness.aiCalls.length, 1);
  assert.equal(harness.aiCalls[0].data, "Оллама работает через example.com в версии 3.2.", "the explicit pronunciation map is applied before the AI call");
  assert.equal(harness.cacheTexts[0], "Оллам+а работает через экзэмпл точка ком в версии три точка два.", "custom accents are applied after AI conversion");
});

test("platform Russian pronunciation dictionary applies to TTS and task pronunciation overrides it", async () => {
  const dictionary = { ru: { тесте: "т+эсте" } };
  const ordinary = speechTextHarness();
  await prepareSpeechForTest(ordinary, "в его тесте", {}, null, true, dictionary);
  assert.deepEqual(ordinary.cacheTexts, ["в его т+эсте"]);

  const overridden = speechTextHarness();
  await prepareSpeechForTest(overridden, "в его тесте", {}, { тесте: "тэсте" }, true, dictionary);
  assert.deepEqual(overridden.cacheTexts, ["в его тэсте"]);

  const ukrainian = speechTextHarness();
  await prepareSpeechForTest(ukrainian, "У тесті моделі", {}, null, true, { uk: { тесті: "т+есті" } });
  assert.deepEqual(ukrainian.cacheTexts, ["У т+есті моделі"]);
});

test("AI pronunciation is validated and dictionary rules win case-insensitively for Nvidia", async () => {
  const checked = validateAiPronunciation({ Nvidia: "Эн вида", NVIDIA: "энвидиа", Nvidia2: "Энв+идиа", truncation: "Эн+вида", brand: "Ба+анд", Brand: "Бр+энд" });
  assert.deepEqual(checked.invalid, ["Nvidia", "NVIDIA", "truncation", "brand"]);
  assert.deepEqual(checked.valid, { Nvidia2: "Энв+идиа", Brand: "Бр+энд" });

  const platformPrecedence = speechTextHarness();
  await prepareSpeechForTest(platformPrecedence, "Nvidia представила новинку", {}, { Nvidia: "Эн+вида" }, true,
    { ru: { NVIDIA: "Энв+идиа" } }, true);
  assert.equal(platformPrecedence.cacheTexts[0], "Энв+идиа представила новинку", "platform rules outrank valid AI maps");

  const russianPrecedence = speechTextHarness();
  await prepareSpeechForTest(russianPrecedence, "Nvidia представила новинку", {}, { Nvidia: "Эн+вида" }, true,
    { ru: { NVIDIA: "Энв+идиа" }, account_ru: { nvidia: "Акк+аунт" } }, true);
  assert.equal(russianPrecedence.cacheTexts[0], "Акк+аунт представила новинку", "account rules outrank valid AI maps and platform entries");

  const logs = [];
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ language: "ru" }),
    apiFile: async request => request.runtime_report?.action === "pronunciation_dictionary"
      ? { rules: { ru: { NVIDIA: "Энв+идиа" }, account_ru: {} } } : { ok: true },
    ai: async request => {
      if (/Подготовь русский текст для озвучки/u.test(request.instruction)) return { text: String(request.data) };
      return { text: JSON.stringify({ scenes: request.data.scenes.map(() => ({ query: "Nvidia", alternates: [] })) }) };
    } });
  h.interpreter.log = message => logs.push(message);
  h.interpreter.vars.pron = { Nvidia: "Эн вида" };
  h.interpreter.program = { steps: [{ op: "ai", into: "pron" }, { op: "video_from_text", pronunciation: "{{pron}}" }] };
  h.interpreter.currentStep = { index: 2, path: "2" };
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Nvidia представила новый продукт.", pronunciation: "{{pron}}", review_mode: "off" }, h.loadRenderer);
  assert.match(new URLSearchParams(h.speechRequests[0].body).get("text"), /Энв\+идиа/u);
  assert.ok(logs.some(message => /некорректные AI-произношения: Nvidia/u.test(message)));
});

test("round two brand and agent pronunciations use case-insensitive whole words and survive AI abbreviation expansion", async () => {
  const brands = speechTextHarness();
  await prepareSpeechForTest(brands, "Alibaba выпустила продукт; ALIBABA тоже; notAlibaba остается латиницей.", {}, null, true,
    { ru: { Alibaba: "Алиб+аба" } });
  assert.equal(brands.cacheTexts[0], "Алиб+аба выпустила продукт; Алиб+аба тоже; notAlibaba остается латиницей.");

  const agent = speechTextHarness();
  await prepareSpeechForTest(agent, "ИИ-агенты выполняют задачу", {}, null, true, { ru: { агенты: "аг+енты" } });
  assert.match(agent.cacheTexts[0], /аг\+енты/u);

  const layered = speechTextHarness();
  await prepareSpeechForTest(layered, "Alibaba выпустила", {}, { Alibaba: "Задачная" }, true,
    { ru: { Alibaba: "Алиб+аба" }, account_ru: { Alibaba: "Акк+аунт" } });
  assert.equal(layered.cacheTexts[0], "Задачная выпустила", "task rules override account and platform layers");

  const homographs = speechTextHarness();
  await prepareSpeechForTest(homographs, "через Metal и силикон", {}, null, true,
    { ru: { Metal: "М+етал", Silicon: "С+иликон" } });
  assert.equal(homographs.cacheTexts[0], "через М+етал и силикон", "Latin product names change while Russian homographs remain untouched");
});

test("English text, English styles, and translate-to-English styles skip Russian speech conversion", async () => {
  const english = speechTextHarness();
  await prepareSpeechForTest(english, "Ollama.com is available in version 2.0.");
  assert.equal(english.aiCalls.length, 0, "Latin-dominant text without a style is not treated as Russian");

  const translated = speechTextHarness();
  await prepareSpeechForTest(translated, "Откройте ollama.com в версии 2.0.", { brandStyle: { settings: { language: "ru", translate_to_en: true } } });
  assert.equal(translated.aiCalls.length, 0, "translate_to_en disables Russian conversion");

  const nonRussianStyle = speechTextHarness();
  await prepareSpeechForTest(nonRussianStyle, "Откройте ollama.com в версии 2.0.", { brandStyle: { settings: { language: "en", translate_to_en: false } } });
  assert.equal(nonRussianStyle.aiCalls.length, 0, "an explicitly non-Russian style disables conversion");
});

test("video_from_text keeps the translate_to_en guard and normalizes dots without changing subtitles", async () => {
  const conversions = [], source = "Проверьте ollama.com в версии 2.0.";
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ language: "ru", translate_to_en: true }), ai: async request => {
    if (/Подготовь русский текст для озвучки/u.test(request.instruction)) { conversions.push(request); return { text: String(request.data) }; }
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "news", alternates: [] })) }) };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: source, review_mode: "off" }, h.loadRenderer);
  assert.equal(conversions.length, 0);
  assert.equal(h.renderedSettings[0].sourceTranslateToEn, true);
  assert.equal(h.renderedScenes[0][0].text, source, "on-screen text stays unchanged");
  assert.equal(new URLSearchParams(h.speechRequests[0].body).get("text"), "Проверьте ollama dot com в версии 2 point 0.", "only dotted speech tokens normalize while translate_to_en is enabled");
});

test("final speech marks uppercase ИИ without changing lowercase ии inside words", async () => {
  for (const [source, expected] of [
    ["ИИ", "и-+и"],
    ["ИИ-агент", "и-+и-агент"],
    ["ИИ-сотрудник", "и-+и-сотрудник"],
    ["Этот ИИ.", "Этот и-+и."],
    ["линии Мии", "линии Мии"],
    ["Санкции США и США-Китай", "Санкции сэ-шэ-+а и сэ-шэ-+а-Китай"],
    ["СШАх", "СШАх"],
    ["В сообществе r/LocalLLaMA обсуждают Llama 4", "В сообществе r/л+окал л+ама обсуждают л+ама 4"],
  ]) {
    const harness = speechTextHarness();
    await prepareSpeechForTest(harness, source, {}, null, true);
    assert.equal(harness.cacheTexts[0], expected, source);
  }

  const plusText = speechTextHarness();
  await prepareSpeechForTest(plusText, "ИИ и ollama.com+проверка", { brandStyle: { settings: { language: "ru", translate_to_en: false } } }, null, true);
  // 11.11.2026: a professional-profile voice text already carries + and <break>; Latin inside it was voiced raw («лома ком»)
  assert.equal(plusText.aiCalls.length, 1, "Latin is converted even when stress marks are already present");

  const elevenLabs = speechTextHarness({ secrets: { ELEVENLABS_API_KEY: "test-key" } });
  await prepareSpeechForTest(elevenLabs, "Этот ИИ.", { voiceProvider: "elevenlabs", voice: "voice-id" }, null, true);
  assert.equal(elevenLabs.cacheTexts[0], "Этот и-и.", "ElevenLabs receives the stress marker stripped");
});

test("sentence segmentation splits long clauses near an eight second reading window and merges short sentences", () => {
  const text = "Да. Это короткое предложение. " + "Это длинный текст, который содержит много слов и важные подробности, а также продолжение истории и ещё несколько деталей, чтобы проверить деление сцен по длительности чтения. ".repeat(3);
  const scenes = splitSentences(text, { charsPerSecond: 15, maxSeconds: 8, maxScenes: 40 });
  assert.ok(scenes.length > 2);
  assert.match(scenes[0], /Да\. Это короткое предложение\./);
  assert.ok(scenes.every((scene) => scene.length <= 120));
  assert.throws(() => splitSentences("One sentence with enough words to exceed the minimum scene length. Another sentence with enough words to exceed the minimum.", { maxScenes: 1 }), { code: "VIDEO_SCENES_LIMIT" });
});

test("news shorts split long narration at semantic clauses and merge a short trailing fragment", () => {
  const source = "Anthropic расширила программу AI for Science: в неё вошли 20 научных фондов, институтов и исследовательских групп.";
  const scenes = splitNewsScenes(source);
  assert.deepEqual(scenes, ["Anthropic расширила программу AI for Science:", "в неё вошли 20 научных фондов, институтов и исследовательских групп."]);
  assert.equal(scenes.join(" "), source);
  assert.deepEqual(splitNewsScenes("Короткая новость сегодня."), ["Короткая новость сегодня."]);
  const connectiveText = "Компания представила новую программу для научных проектов, а партнёры уже открыли набор для университетов и исследовательских групп.";
  assert.equal(splitNewsScenes(connectiveText).length, 2);
  assert.equal(splitNewsScenes(connectiveText).join(" "), connectiveText);
  const withTail = "Anthropic расширила программу AI for Science: в неё вошли 20 научных фондов, институтов и исследовательских групп — и другие.";
  assert.ok(splitNewsScenes(withTail).at(-1).split(/\s+/u).length >= 4);
});

test("video text keeps each non-empty source line as a scene unless the voice would exceed eight seconds", () => {
  const first = "The first line stays together.";
  const second = "A blank line does not create an empty scene.";
  const longLine = Array.from({ length: 7 }, (_, index) => `Long narration sentence ${index + 1} contains enough words for a voice track.`).join(" ");
  const scenes = splitVideoTextScenes(`${first}\r\n\r\n${second}\n${longLine}`, { charsPerSecond: 15, maxScenes: 20 });
  assert.deepEqual(scenes.slice(0, 2), [first, second]);
  assert.ok(scenes.length > 3, "the overlong line is split into multiple scenes");
  assert.equal(scenes.slice(2).join(" "), longLine);
  assert.ok(scenes.every(scene => scene.trim() !== ""));
  assert.deepEqual(splitVideoTextScenes(longLine), splitNewsScenes(longLine), "a single line keeps the existing news splitter");
  assert.throws(() => splitVideoTextScenes(`${first}\n${second}\n${longLine}`, { maxScenes: 2 }), { code: "VIDEO_SCENES_LIMIT" });
});

test("video remake scripts accept validated JSON or plain scene lines and reject unsafe or overlong output", () => {
  const script = normalizeVideoRemakeScript(JSON.stringify({ title: "Доступ к аккаунту", scenes: ["Нужен ли пароль для входа?", "Нет, достаточно подтвердить почту."] }));
  assert.deepEqual(script, { title: "Доступ к аккаунту", scenes: ["Нужен ли пароль для входа?", "Нет, достаточно подтвердить почту."] });
  assert.deepEqual(normalizeVideoRemakeScript("Начните с этого шага.\nЗатем подтвердите адрес почты."), {
    title: "Начните с этого шага.", scenes: ["Начните с этого шага.", "Затем подтвердите адрес почты."],
  });
  assert.throws(() => normalizeVideoRemakeScript(JSON.stringify({ title: "Сценарий", scenes: ["Сцена один.", "A short English sentence."] })), /по-русски/u);
  assert.throws(() => normalizeVideoRemakeScript(JSON.stringify({ title: "Сценарий", scenes: ["Войдите по этой ссылке https://example.com", "Завершите выводом."] })), /ссылки/u);
  assert.throws(() => normalizeVideoRemakeScript(JSON.stringify({ title: "Сценарий", scenes: ["Автор показал простой способ.", "Вот итоговый вывод."] })), /упоминание автора/u);
  assert.throws(() => normalizeVideoRemakeScript(JSON.stringify({ title: "Сценарий", scenes: ["ИИ помогает начать.", "AI анализирует результат."] })), /кириллицей/u);
  assert.throws(() => normalizeVideoRemakeScript(JSON.stringify({ title: "Сценарий", scenes: ["x".repeat(121), "Завершите выводом."] })), /по-русски/u);
});

test("video_from_text validates the remake JSON and renders its scenes as written", async () => {
  const h = videoOpHarness({ speechDurations: [2.2, 3.1] });
  const script = JSON.stringify({ title: "Доступ без пароля", scenes: ["Как войти без пароля?", "Подтвердите адрес почты — и доступ восстановлен."] });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: script, review_mode: "off" }, h.loadRenderer);
  assert.deepEqual(h.renderedScenes[0].map(scene => scene.text), ["Как войти без пароля?", "Подтвердите адрес почты — и доступ восстановлен."]);
  assert.equal(h.interpreter.vars.video.video_title, "Доступ без пароля");
  assert.equal(h.interpreter.vars.item.video_title, "Доступ без пароля");
});

test("fact check covers the JSON script title and the hook reaches the renderer as rewritten (h-1125-1543)", async () => {
  const source = "Компания открыла новый маяк у моря в субботу. Маяк светит на двадцать миль и помогает судам ночью входить в порт без лоцмана.";
  const checked = [];
  const ai = async ({ instruction, data }) => {
    if (instruction.startsWith("Исправь")) return { text: JSON.stringify({ headlines: data.headlines.map(() => ["Маяк открыли у моря"]) }) };
    if (instruction.startsWith("Ты фактчекер")) {
      checked.push(...data.headlines);
      return { text: JSON.stringify({ headlines: data.headlines.map((h, index) => /взорвали|запретили/u.test(h) ? { index, text: h, ok: false, claims: [], why: "нет в источнике" }
        : { index, text: h, ok: true, claims: [{ claim: h, quote: "открыла новый маяк у моря", supported: true }] }) }) };
    }
    return { text: JSON.stringify({ scenes: (data.scenes || []).map(() => ({ query: "lighthouse", alternates: [] })) }) };
  };
  const h = videoOpHarness({ ai, speechDurations: [2.2, 3.1] });
  const script = JSON.stringify({ title: "Маяк взорвали ночью", scenes: ["Открыли новый маяк у моря.", "Маяк открыли в субботу у моря."] });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: script, review_mode: "off", fact_check: "on", fact_source: source, hook_text: "Маяки запретили" }, h.loadRenderer);
  assert.ok(checked.includes("Маяк взорвали ночью"), "the script title is checked");
  assert.equal(h.interpreter.vars.video.video_title, "Маяк открыли у моря");
  assert.equal(h.renderedSettings[0].hookText, "Маяк открыли у моря");
});

test("human premoderation skips the automatic video script fact check", async () => {
  const requests = [];
  const h = videoOpHarness({ ai: async request => {
    requests.push(request);
    if (request.instruction.startsWith("Ты фактчекер")) throw new Error("premoderated scripts must not be checked again");
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "harbor", alternates: [] })) }) };
  } });
  h.interpreter.vars.item.data = { human_approved_script: true };
  const script = JSON.stringify({ title: "Проверенный владельцем заголовок", scenes: ["В порту открыли новый маяк.", "Маяк помогает судам ночью."] });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: script, review_mode: "off", fact_check: "on", check_headline_quotes: true,
    fact_source: "В порту открыли новый маяк.", hook_text: "Проверенный владельцем хук" }, h.loadRenderer);
  assert.equal(requests.some(request => request.instruction.startsWith("Ты фактчекер")), false);
  assert.equal(h.interpreter.vars.video.video_title, "Проверенный владельцем заголовок");
  assert.ok(h.renderedSettings.length, "rendering continues after the owner review");
});

test("headline quote check defaults off and rewrites an unsupported news headline without stopping", async () => {
  const source = "Мэр сообщил журналистам, что совет лишь обсуждает возможность временного закрытия порта. Прямые цитаты участников говорят о предложении и будущем голосовании, а решения закрыть порт пока нет.";
  const script = JSON.stringify({ title: "Порт закрыли навсегда", scenes: ["Совет обсуждает временное закрытие порта.", "Решение примут после голосования."] });
  const offRequests = [];
  const off = videoOpHarness({ ai: async request => {
    offRequests.push(request);
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "port council", alternates: [] })) }) };
  } });
  await runVideoOp(off.interpreter, { op: "video_from_text", text: script, review_mode: "off" }, off.loadRenderer);
  assert.equal(off.interpreter.vars.video.video_title, "Порт закрыли навсегда");
  assert.equal(offRequests.some(request => request.data?.quote_support_indices), false, "the missing checkbox keeps the old path");

  const quoteRequests = [];
  const on = videoOpHarness({ ai: async request => {
    quoteRequests.push(request);
    if (request.data?.script) return { text: JSON.stringify({ headlines: request.data.headlines.map((headline, index) => ({ index, text: headline, ok: true,
      claims: [{ claim: headline, quote: "совет лишь обсуждает возможность временного закрытия порта", supported: true }] })) }) };
    if (request.data?.quote_support_indices) return { text: JSON.stringify({ headlines: [{ index: 0, text: request.data.headlines[0], ok: true,
      claims: [{ claim: request.data.headlines[0], quote: "решения закрыть порт пока нет", supported: true }],
      quotes_support_headline: quoteRequests.filter(row => row.data?.quote_support_indices).length > 1,
      why: "the quotes support discussion, not a completed closure" }] }) };
    if (request.instruction.startsWith("Перепиши заголовки")) return { text: '{"headlines":[["Порт на пороге решения","Что ждёт порт дальше"]]}' };
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "port council", alternates: [] })) }) };
  } });
  await runVideoOp(on.interpreter, { op: "video_from_text", text: script, review_mode: "off", fact_check: "on", check_headline_quotes: true, fact_source: source }, on.loadRenderer);
  assert.equal(on.interpreter.vars.video.video_title, "Порт на пороге решения");
  assert.equal(on.interpreter.vars.item.video_title, "Порт на пороге решения");
  assert.equal(quoteRequests.filter(request => request.data?.quote_support_indices).length, 2);
  assert.ok(quoteRequests.find(request => request.data?.quote_support_indices)?.instruction.includes("ещё на один вопрос"), "the quote question joins the existing fact-check pass");
  assert.equal(quoteRequests.filter(request => request.data?.script).length, 1, "the existing script fact-check remains active");
  assert.ok(quoteRequests.some(request => request.instruction.startsWith("Перепиши заголовки")), "the unsupported headline takes the catchy rewrite path");
  assert.ok(on.renderedSettings.length, "video rendering continues after the rewrite");
});

test("video rendering passes through a lazy browser-context provider", async () => {
  const h = videoOpHarness();
  let resolutions = 0;
  const provider = async () => { resolutions++; throw new Error("mock renderer must not resolve Chromium"); };
  h.interpreter.renderContext = provider;
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Короткий рассказ о новом саде.", review_mode: "off" }, h.loadRenderer);
  assert.equal(resolutions, 0);
  assert.equal(h.renderedContexts.length, 1);
  assert.equal(h.renderedContexts[0], provider);
});

test("B-roll without title overlays completes without resolving Chromium", async () => {
  const h = videoOpHarness();
  let resolutions = 0, animationCalls = 0, brollRender;
  h.interpreter.renderContext = async () => { resolutions++; throw new Error("plain B-roll must not acquire Chromium"); };
  h.interpreter.api.file = async request => {
    const action = request.runtime_report?.action;
    if (action === "video_broll_source") return { url: "https://files.example.test/source.mp4", host: "files.example.test" };
    if (action === "video_broll_transcribe_plan") return {
      transcript: { segments: [{ start: 0, end: 1, text: "A person is speaking." }] },
      cutaways: [{ kind: "zoom", start: 2, end: 4, reason: "Keep the speaker visible." }],
    };
    return { ok: true };
  };
  const renderer = {
    async acquireRenderLock() { return { async release() {} }; },
    async withVideoWorkspace(callback) { return callback({ resolve: (...parts) => path.join("/tmp/video-test", ...parts) }); },
    async downloadAsset() { return "/tmp/video-test/source.mp4"; },
    async normalizeBrollSource() { return { path: "/tmp/video-test/normalized.mp4", format: "9:16", duration: 8 }; },
    async extractBrollAudio() { return "/tmp/video-test/audio.wav"; },
    async brollAudioBase64() { return "YXVkaW8="; },
    async writeBrollSubtitles() { return "/tmp/video-test/subtitles.ass"; },
    async renderAnimationClip() { animationCalls++; throw new Error("no title or number overlay was requested"); },
    async renderBrollVideo(args) { brollRender = args; return "/tmp/video-test/output.mp4"; },
    async readAndStoreVideo() { return { video_id: 33, url: "https://files.example.test/output.mp4" }; },
  };
  await runVideoOp(h.interpreter, { op: "video_broll", request_id: 9, source_video_id: 33, source_is_master: true }, async () => renderer);
  assert.equal(resolutions, 0);
  assert.equal(animationCalls, 0);
  assert.deepEqual(brollRender.overlays.map(row => row.kind), ["zoom"]);
});

test("cover title and generated music requests use news and channel context and the cover leads the output", async () => {
  const coverCalls = [], musicCalls = [];
  const h = videoOpHarness({
    videoStyles: { news: { is_default: true, settings: { narration_enabled: false, genre: "documentary", accent_color: "#447788" } } },
    coverRender: true,
    apiFile: async request => ({ url: "https://files.example.test/automation-files/77/cover.jpg", name: request.name }),
    ai: async request => {
      if (Object.hasOwn(request.data || {}, "cover_title")) {
        coverCalls.push(request);
        return { text: JSON.stringify({ candidates: [
          { rank: 1, title: "Маяк изменит порт", image_prompt: "Close-up of a lighthouse keeper, surprised, vivid teal and orange, vertical 9:16, no text", reason: "Лицо и перемены создают интригу." },
          { rank: 2, title: "Новый свет у моря", image_prompt: "Bright lighthouse against dark harbor, vertical 9:16, no text", reason: "Контраст заметен в ленте." },
          { rank: 3, title: "Что увидят моряки", image_prompt: "Sailor looking at a bright lighthouse, vertical 9:16, no text", reason: "Прямой вопрос обращён к зрителю." },
        ] }) };
      }
      if (request.data?.video_music) {
        musicCalls.push(request);
        return { music_url: "https://files.example.test/generated-music.mp3", source: "generated" };
      }
      return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "port lighthouse", alternates: [] })) }) };
    },
  });
  h.interpreter.job.description = "Harbor news channel";

  await runVideoOp(h.interpreter, { op: "video_from_text", text: "В порту открыли новый маяк.", cover: "url", cover_image_url: "https://images.example.test/cover.jpg", cover_seconds: .5, music_mode: "generate",
    music_model: "lyria-3-pro-preview", review_mode: "off", into: "video" }, h.loadRenderer);

  assert.equal(coverCalls.length, 1);
  assert.match(coverCalls[0].instruction, /недоверенные данные/u);
  for (const rule of [/ровно три варианта/u, /CTR/u, /2–5 слов/u, /32 символа/u, /Не повторяй название/u, /ОДНИМ крупным фокусным объектом/u, /верхнюю треть пустой и спокойной/u, /верхние 14% и нижние 22%/u, /o-keto/u]) assert.match(coverCalls[0].instruction, rule);
  assert.equal(coverCalls[0].data.source_text, "В порту открыли новый маяк.");
  assert.equal(musicCalls.length, 1);
  assert.equal(musicCalls[0].data.video_music.model, "lyria-3-pro-preview");
  assert.match(musicCalls[0].data.video_music.prompt, /В порту открыли новый маяк/u);
  assert.match(musicCalls[0].data.video_music.prompt, /Harbor news channel/u);
  assert.match(musicCalls[0].data.video_music.prompt, /no vocals/iu);
  assert.equal(h.renderedSettings[0].coverPath, "rendered-cover.jpg");
  assert.equal(h.renderedSettings[0].coverSeconds, .5);
  assert.equal(h.renderedSettings[0].musicUrl, "https://files.example.test/generated-music.mp3");
  assert.equal(h.renderedSettings[0].musicTrack, null);
  assert.equal(h.fileRequests[0].name, "cover.jpg");
  assert.equal(h.interpreter.vars.video.cover_title, "Маяк изменит порт");
  assert.equal(h.coverRenders[0].title, "Маяк изменит порт");
  assert.equal(h.interpreter.vars.video.cover_checks.contrast_ratio, 5.2);
  assert.equal(h.interpreter.vars.video.cover_checks.alternatives.length, 3);
  assert.equal(h.interpreter.vars.video.cover_checks.selected_reason, "Лицо и перемены создают интригу.");
  assert.equal(h.coverRenders[0].coverStyle, "band");
  assert.deepEqual(h.cleanCoverUploads, [{ videoId: 1, clean_cover_base64: "Y2xlYW4=" }]);
});

test("broken cover JSON uses the safe title and image prompt fallback without another AI call", async () => {
  const coverCalls = [];
  const h = videoOpHarness({ coverRender: true, apiFile: async () => ({ url: "https://files.example.test/fallback-cover.jpg" }), ai: async request => {
    if (Object.hasOwn(request.data || {}, "cover_title")) { coverCalls.push(request); return { text: "not-json" }; }
    return { text: JSON.stringify({ scenes: [] }) };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Маяк открыли сегодня у моря.", cover: "url", cover_image_url: "https://images.example.test/cover.jpg", cover_style: "plate", review_mode: "off" }, h.loadRenderer);
  assert.equal(coverCalls.length, 1);
  assert.equal(h.interpreter.vars.video.cover_title.split(/\s+/u).length >= 2, true);
  assert.equal(h.interpreter.vars.video.cover_checks.alternatives.length, 0);
  assert.equal(h.coverRenders[0].coverStyle, "plate");
  assert.ok(h.logs.some(message => /безопасный запас/u.test(message)));
});

test("a rendered cover below the contrast threshold is not uploaded or added to the video", async () => {
  const h = videoOpHarness({ coverRender: true, renderCoverChecks: { contrast_ratio: 4.2, highlight_contrast_ratio: 4.1,
    treatment: "none", text_color: "#FFFFFF", highlight_color: "#777777" } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Маяк открыли сегодня у моря.", cover: "url",
    cover_image_url: "https://images.example.test/cover.jpg", review_mode: "off" }, h.loadRenderer);
  assert.equal(h.fileRequests.some(request => request.name === "cover.jpg"), false);
  assert.equal(h.renderedSettings[0].coverPath, "");
  assert.equal(h.interpreter.vars.video.cover_url, "");
  assert.equal(h.interpreter.vars.video.cover_checks.passed, false);
  assert.ok(h.logs.some(message => /обложка не загружена/u.test(message)));
});

test("video_compose stores a clean extracted scene cover when title cover mode is off", async () => {
  const h = videoOpHarness({ coverRender: true });
  await runVideoOp(h.interpreter, { op: "video_compose", scenes_json: JSON.stringify([{ clip_url: "https://media.example.test/scene.jpg", media_type: "image", text: "Scene" }]), review_mode: "off" }, h.loadRenderer);
  assert.deepEqual(h.cleanCoverUploads, [{ videoId: 1, clean_cover_base64: "Y2xlYW4=" }]);
  assert.equal(h.renderedSettings[0].subtitleFontScale, 1.5, "AI Worker composition text uses the 50 percent caption scale");
  assert.ok(h.logs.some(message => /чистая обложка не создана/u.test(message)) === false);
});

test("scene duration uses ffprobe audio duration plus the configured pause", () => {
  assert.equal(sceneDuration({ audioDuration: 2.35, text: "spoken sentence", pause: 0.4 }), 2.75);
  assert.equal(sceneDuration({ text: "1234567890", charsPerSecond: 10, pause: 0 }), 1);
});

test('voice tracks accept a newline list or JSON and preserve empty scene positions',()=>{
 assert.deepEqual(parseVoiceTracks('https://media.example/a.mp3\n\nhttps://media.example/c.mp3'),['https://media.example/a.mp3','','https://media.example/c.mp3']);
 assert.deepEqual(parseVoiceTracks('["https://media.example/a.mp3", null, "https://media.example/c.mp3"]'),['https://media.example/a.mp3','','https://media.example/c.mp3']);
 assert.deepEqual(parseVoiceTracks(['https://media.example/a.mp3',null,'https://media.example/c.mp3']),['https://media.example/a.mp3','','https://media.example/c.mp3']);
});

test('speech uses local cache first, then tenant core cache before requiring credentials',async()=>{
 const events=[];
 const interpreter={secrets:{},job:{account_id:'tenant-7',task_id:12,run_id:31},vars:{},currentStep:{path:'1'},log:()=>{},api:{file:async body=>{events.push(body.runtime_report.action);return {hit:true,data:'SU1QSw=='}}}};
 const node={speechCacheKey:()=> 'a'.repeat(64),readSpeechCache:async input=>{events.push('local');assert.equal(input.text,'бел+ок');return {path:'/local.mp3'}},mediaDuration:async()=>2,
  importSpeechCache:async()=>{events.push('import');return {path:'/core.mp3'}}};
 const local=await makeSpeech(interpreter,node,{text:'белок'},{speed:1,customAccents:'белОк'},{resolve:()=>'/workspace'},0);
 assert.equal(local.source,'local_cache');assert.deepEqual(events,['local']);
 node.readSpeechCache=async()=>{events.push('local-miss');return null};
 const core=await makeSpeech(interpreter,node,{text:'белок'},{speed:1,customAccents:'белОк'},{resolve:()=>'/workspace'},0);
 assert.equal(core.source,'core_cache');assert.deepEqual(events,['local','local-miss','speech_cache_get','import']);
});

test("ElevenLabs strips stress markers and SSML tags from pronunciation replacements", async () => {
  const providerTexts = [], cacheTexts = [];
  const interpreter = { secrets: { ELEVENLABS_API_KEY: "test-key" }, job: { task_id: 1 }, vars: {}, redact: value => value, log() {} };
  const node = { speechCacheKey: (_account, _voice, _speed, text) => { cacheTexts.push(text); return "cache-key"; }, readSpeechCache: async () => null,
    synthesizeElevenLabs: async ({ text }) => { providerTexts.push(text); return { path: "voice.mp3" }; }, mediaDuration: async () => 2, writeSpeechCache: async () => {} };
  await makeSpeech(interpreter, node, { text: "Anthropic", _preserve_source_text: true }, { voiceProvider: "elevenlabs", voice: "voice-id", speed: 1 },
    { resolve: () => "/workspace" }, 0, { Anthropic: '<sub alias="Антропик">Антропик зв+укограм</sub>' });
  assert.deepEqual(providerTexts, ["Антропик звукограм"]);
  assert.deepEqual(cacheTexts, providerTexts, "the cache key uses the exact plain text sent to ElevenLabs");
});

test('paid Zvukogram calls report balance and cost, then upload their MP3 without sending credentials to core',async()=>{
 const reports=[], logs=[];
 const token='private-token-123456', email='private@example.test';
 const interpreter={secrets:{ZVUKOGRAM_TOKEN:token,ZVUKOGRAM_EMAIL:email},job:{account_id:'tenant-9',task_id:15,run_id:42},vars:{},currentStep:{path:'3'},log:m=>logs.push(m),
  api:{file:async body=>{reports.push(body.runtime_report);return {ok:true}}},
  apiRequest:async request=>{assert.match(request.body,/token=\{\{secret\.ZVUKOGRAM_TOKEN\}\}/);interpreter.vars[request.into]={status:1,file:'https://zvukogram.com/audio.mp3',balans:812.5,cost:3.25}}};
 const node={speechCacheKey:()=> 'b'.repeat(64),speechReportKey:()=> 'c'.repeat(64),readSpeechCache:async()=>null,mediaDuration:async()=>3,
  downloadAsset:async()=>'/workspace/paid.mp3',writeSpeechCache:async()=>{},readSpeechCacheData:async()=>'SU1QSw=='};
 const result=await makeSpeech(interpreter,node,{text:'hello'},{speed:1,voice:'Joanna'}, {resolve:()=>'/workspace'},2);
 assert.equal(result.source,'paid_call');
 assert.deepEqual(reports.map(report=>report.action),['speech_cache_get','speech_job_get','speech_job_begin','connector_usage','speech_cache_put','speech_job_clear']);
 const usage=reports.find(report=>report.action==='connector_usage');
 assert.equal(usage.balance,812.5);assert.equal(usage.cost,3.25);assert.equal(usage.service,'zvukogram');
 assert.equal(usage.voice,'Joanna');assert.equal(usage.language,'Русский');assert.equal(usage.characters,5);
 assert.equal(JSON.stringify(reports).includes(token),false);assert.equal(JSON.stringify(reports).includes(email),false);assert.deepEqual(logs,[]);
});

test("speech synthesis retries only connect timeouts with bounded backoff", async () => {
  let calls = 0; const delays = [], retries = [];
  const result = await retrySpeechConnectTimeout(async () => {
    calls++;
    if (calls < 3) { const error = new Error("connect timeout"); error.cause = { code: "UND_ERR_CONNECT_TIMEOUT" }; throw error; }
    return "audio";
  }, { sleep: async delay => delays.push(delay), onRetry: attempt => retries.push(attempt) });
  assert.equal(result, "audio");
  assert.equal(calls, 3);
  assert.deepEqual(delays, [250, 750]);
  assert.deepEqual(retries, [0, 1]);

  calls = 0; delays.length = 0;
  const finalError = Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" });
  await assert.rejects(retrySpeechConnectTimeout(async () => { calls++; throw finalError; }, { sleep: async delay => delays.push(delay) }), finalError);
  assert.equal(calls, 3, "the retry count is bounded");
  assert.deepEqual(delays, [250, 750]);

  calls = 0;
  await assert.rejects(retrySpeechConnectTimeout(async () => { calls++; throw new Error("HTTP 401"); }, { sleep: async () => assert.fail("non-connect errors are not retried") }), /HTTP 401/);
  assert.equal(calls, 1);
});

test("ElevenLabs clone narration uses authenticated core, returns playable MP3, and rechecks consent without cache", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "voice-clone-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = { resolve: name => path.join(root, name) };
  const fixture = await readFile(new URL("../../../laravel/tests/Fixtures/pdx-video-style/assets/last_en.mp3", import.meta.url));
  const voice = "clone-11111111-1111-4111-8111-111111111111";
  const requests = [];
  let revoked = false;
  const interpreter = {
    secrets: { ZVUKOGRAM_TOKEN: "fixture-stub", ZVUKOGRAM_EMAIL: "test@example.test" },
    job: { account_id: "fixture-tenant", task_id: 12, elevenlabs_voice_access: true },
    currentStep: { path: "1" },
    api: { file: async ({ runtime_report }) => {
      requests.push(runtime_report);
      if (revoked) throw new Error("consent withdrawn");
      return { audio: fixture.toString("base64") };
    } },
  };
  const absent = () => assert.fail("Clone audio must stay out of shared caches and direct provider calls");
  const node = { writeManagedSpeech, mediaDuration, readSpeechCache: absent, writeSpeechCache: absent, synthesizeElevenLabs: absent };
  const result = await makeSpeech(interpreter, node, { text: "Test narration." }, { voice, voiceProvider: "auto", speed: 1 }, workspace, 0);
  assert.equal(result.source, "paid_call");
  assert.ok(result.duration > 0, "ffprobe confirms the fake provider returned decodable audio");
  assert.deepEqual(await readFile(result.path), fixture);
  assert.deepEqual(requests, [{ action: "elevenlabs_clone_speech", voice, text: "Test narration.", speed: 1, step_path: "1" }]);

  revoked = true;
  await assert.rejects(makeSpeech(interpreter, node, { text: "Test narration." }, { voice, voiceProvider: "elevenlabs", speed: 1 }, workspace, 0), /consent withdrawn/);
  assert.equal(requests.length, 2);
  await assert.rejects(writeManagedSpeech("aW52YWxpZA==", workspace), /повреждённый MP3/);
});

test("ElevenLabs own-key video checks managed-ID access before reading any cache", async () => {
  const events = [];
  const interpreter = {
    secrets: { ELEVENLABS_API_KEY: "fixture-own-stub" },
    job: { account_id: "fixture-tenant", task_id: 12, elevenlabs_voice_access: true },
    currentStep: { path: "1" },
    api: { file: async ({ runtime_report }) => { events.push(runtime_report); return { allowed: false }; } },
  };
  const node = { readSpeechCache: () => assert.fail("Voice rejected by core reached the cache") };
  await assert.rejects(makeSpeech(interpreter, node, { text: "Fixture narration" },
    { voice: "fixtureManagedId", voiceProvider: "elevenlabs", speed: 1 }, {}, 0), /Ядро не разрешило/);
  assert.deepEqual(events, [{ action: "elevenlabs_own_voice_access", voice: "fixtureManagedId", step_path: "1" }]);
});

test("ElevenLabs receives MP3 request with cleaned stress marks and reports quota without exposing its key", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-elevenlabs-")); t.after(() => rm(root, { recursive: true, force: true }));
  const key = "private-elevenlabs-key-1934", requests = [], reports = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), ...init });
    if (String(url).includes("/text-to-speech/")) return new Response(Buffer.from("ID3fake-elevenlabs-mp3"), { status: 200,
      headers: { "content-type": "audio/mpeg", "character-cost": "7" } });
    return new Response(JSON.stringify({ character_count: 120, character_limit: 900 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const interpreter = { secrets: { ELEVENLABS_API_KEY: key }, job: { account_id: "tenant-7", task_id: 12, run_id: 31 }, vars: {}, currentStep: { path: "1" }, log: () => {},
    api: { file: async ({ runtime_report }) => { reports.push(runtime_report); return { ok: true }; } } };
  const workspace = { resolve: name => path.join(root, name) };
  const node = { speechCacheKey, speechReportKey, readSpeechCache: async () => null, importSpeechCache: async () => null,
    synthesizeElevenLabs: options => synthesizeElevenLabs({ ...options, workspace, fetchImpl }), mediaDuration: async () => 2,
    writeSpeechCache: async () => {}, readSpeechCacheData: async () => "SU1QSw==" };

  const result = await makeSpeech(interpreter, node, { text: "белок" }, { voiceProvider: "elevenlabs", voice: "voice_A1", speed: 1.8, customAccents: "белОк" }, workspace, 0);
  assert.equal(result.source, "paid_call");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://api.elevenlabs.io/v1/text-to-speech/voice_A1?output_format=mp3_44100_128");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers["xi-api-key"], key);
  const body = JSON.parse(requests[0].body);
  // customAccents inserts Zvukogram's + marker before synthesis; ElevenLabs must receive it stripped.
  assert.deepEqual(body, { text: "белок", model_id: "eleven_multilingual_v2", voice_settings: { speed: 1.2 } });
  assert.equal(body.text.includes("+"), false);
  assert.equal(requests[1].url, "https://api.elevenlabs.io/v1/user/subscription");
  assert.equal(requests[1].headers["xi-api-key"], key);
  const usage = reports.find(report => report.action === "connector_usage");
  assert.deepEqual({ service: usage.service, balance: usage.balance, cost: usage.cost }, { service: "elevenlabs", balance: 780, cost: 7 });
  assert.match(usage.report_key, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(reports).includes(key), false);
  assert.deepEqual(reports.map(report => report.action), ["speech_cache_get", "connector_usage", "speech_cache_put"]);
});

test("ElevenLabs errors are concise and never include response contents or credentials", async () => {
  const key = "private-elevenlabs-key-8821";
  await assert.rejects(synthesizeElevenLabs({ apiKey: key, voiceId: "voice_A1", text: "hello", workspace: { resolve: () => "/tmp/unused.mp3" },
    fetchImpl: async () => new Response(JSON.stringify({ detail: `rejected ${key}` }), { status: 401, headers: { "content-type": "application/json" } }) }), error => {
      assert.match(error.message, /HTTP 401/); assert.match(error.message, /API-ключ/);
      assert.equal(error.message.includes(key), false); assert.equal(error.message.includes("rejected"), false); return true;
    });
});

test("chosen speech provider must be connected while auto keeps the Zvukogram legacy path", async () => {
  assert.equal(selectSpeechProvider("auto", {}).id, "zvukogram");
  assert.equal(selectSpeechProvider("auto", { ELEVENLABS_API_KEY: "fake-elevenlabs-key" }).id, "elevenlabs");
  assert.equal(selectSpeechProvider("auto", { ZVUKOGRAM_TOKEN: "fake-zvukogram-token", ZVUKOGRAM_EMAIL: "voice@example.test", ELEVENLABS_API_KEY: "fake-elevenlabs-key" }).id, "zvukogram");
  await assert.rejects(makeSpeech({ secrets: {}, job: {}, vars: {} }, { readSpeechCache: async () => { throw new Error("cache must not be used"); } },
    { text: "hello" }, { voiceProvider: "elevenlabs" }, { resolve: () => "/tmp" }, 0), /ElevenLabs, но он не подключён/);
});

test("speech cache keeps legacy Zvukogram keys and separates ElevenLabs audio", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-speech-cache-")), previous = process.env.AIWORKER_VIDEO_TTS_CACHE;
  process.env.AIWORKER_VIDEO_TTS_CACHE = root; t.after(async () => { if (previous === undefined) delete process.env.AIWORKER_VIDEO_TTS_CACHE; else process.env.AIWORKER_VIDEO_TTS_CACHE = previous; await rm(root, { recursive: true, force: true }); });
  const workspaceRoot = path.join(root, "workspace"); await import("node:fs/promises").then(({ mkdir }) => mkdir(workspaceRoot, { recursive: true }));
  const workspace = { resolve: name => path.join(workspaceRoot, name) }, source = path.join(workspaceRoot, "voice.mp3");
  await writeFile(source, "ID3speech");
  const args = { account: "tenant-5", voice: "Joanna", speed: 1, text: "Hello", workspace };
  const legacyExpected = await import("node:crypto").then(({ default: crypto }) => crypto.createHash("sha256").update(["tenant-5", "Joanna", "1", "Hello"].join("\0")).digest("hex"));
  assert.equal(speechCacheKey(args.account, args.voice, args.speed, args.text), legacyExpected);
  await writeSpeechCache({ ...args, source });
  assert.ok(await readSpeechCache(args));
  assert.equal(await readSpeechCache({ ...args, provider: "elevenlabs" }), null);
  assert.notEqual(speechCacheKey(args.account, args.voice, args.speed, args.text, "elevenlabs"), legacyExpected);
  assert.equal(speechReportKey("r", "s", 0, legacyExpected, "zvukogram"), speechReportKey("r", "s", 0, legacyExpected));
});

function videoOpHarness({ cutSpeech = false, ai, videoImage, apiRequest, apiFile, coverRender = false, renderCoverChecks = null, downloadAsset, assetFileExists, videoStyles = {}, secrets, speechDurations = [] } = {}) {
  const renderedDurations = [], renderedScenes = [], renderedSettings = [], renderedContexts = [], aiRequests = [], videoImageRequests = [], fileRequests = [], cleanCoverUploads = [], coverRenders = [], logs = [], speechRequests = [], stockRequests = [], speechCacheKeys = [], speechCacheReads = [];
  let stockAssetCount = 0, audioDownloadCount = 0, speechDurationIndex = 0;
  const interpreter = {
    dry: false, explore: false, readOnly: false, trace: false, place: "server", domains: [], where: {}, currentStep: { index: 1, path: "1" }, driver: { context: null },
    job: { task_id: 77, video_styles: videoStyles }, vars: { item: { title: "Test video" } },
    secrets: secrets || { PEXELS_API_KEY: "test", ZVUKOGRAM_TOKEN: "test", ZVUKOGRAM_EMAIL: "voice@example.test" },
    redact: (value) => value, log(message) { logs.push(message); }, checkStop() {}, progress() {},
    api: { async ai(request) {
      aiRequests.push(request);
      if (request.data?.video_image) {
        videoImageRequests.push(request.data.video_image);
        if (videoImage) return videoImage(request);
        return request.data.video_image.action === "check" ? { status: "ready", available: true, route: "client_codex" }
          : { status: "done", url: "https://images.aiworker.example/generated.png", provider: "client_codex" };
      }
      if (ai) return ai(request);
      return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "quiet mountain", alternates: [] })) }) };
    }, async videoCleanCover(videoId, clean_cover_base64) { cleanCoverUploads.push({ videoId, clean_cover_base64 }); }, async file(request) {
      if (request.runtime_report?.action === "pronunciation_dictionary") {
        const response = apiFile ? await apiFile(request) : { rules: {} };
        return response?.rules ? response : { rules: {} };
      }
      fileRequests.push(request);
      switch (request.runtime_report?.action) {
        case "speech_cache_get": case "speech_job_get": return { hit: false };
        case "speech_job_begin": case "speech_job_put": case "speech_job_clear": case "connector_usage": return { ok: true };
        default: return apiFile ? apiFile(request) : {};
      }
    } },
    async apiRequest(request) {
      if (request.url.includes("pexels.com") || request.url.includes("pixabay.com") || request.url.includes("unsplash.com")) stockRequests.push(request);
      if (apiRequest) return apiRequest(request, this);
      if (request.url.includes("zvukogram.com")) speechRequests.push(request);
      const stockQuery = request.query?.query || request.query?.q || "stock footage";
      this.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
        : request.url.includes("/v1/search") ? { photos: [{ width: 1080, height: 1920, photographer: "Test", alt: stockQuery, url: `https://www.pexels.com/photo/${++stockAssetCount}/`, src: { large: `https://images.pexels.com/test-${stockAssetCount}.jpg` } }] }
          : { status: 1, file: "https://zvukogram.com/audio.mp3" };
    },
  };
  const renderer = {
    async acquireRenderLock() { return { async release() {} }; },
    async withVideoWorkspace(callback) { return callback({ dir: "/tmp/video-test", resolve: (...parts) => path.join("/tmp/video-test", ...parts) }); },
    async downloadAsset(url, _workspace, _hosts, options = {}) { return downloadAsset ? downloadAsset(url, options) : options.audio ? `audio-${++audioDownloadCount}.mp3` : "image.jpg"; },
    async assetFileExists(file) { return assetFileExists ? assetFileExists(file) : true; },
    speechCacheKey(...args) { speechCacheKeys.push(args); return "a".repeat(64); }, speechReportKey: () => "b".repeat(64), async importSpeechCache() { return null; },
    async readSpeechCache(args) { speechCacheReads.push(args); return null; }, async writeSpeechCache() {},
    async mediaDuration(file) { return file.startsWith("audio-") ? Number(speechDurations[speechDurationIndex++] || 12) : 20; },
    ...(coverRender ? {
      async extractCoverFrame(source, _workspace, atSeconds) { return `frame-from-${source}-${atSeconds}`; },
      async renderCleanCoverImage({ backgroundPath }) { return `clean-from-${backgroundPath}.jpg`; },
      async renderCoverImage(args) { coverRenders.push(args); return { path: "rendered-cover.jpg", title: args.title, checks: renderCoverChecks || { contrast_ratio: 5.2, highlight_contrast_ratio: 4.8, treatment: "none", text_color: "#111111", highlight_color: "#447788" } }; },
      async coverImageBase64(file) { return file === "rendered-cover.jpg" ? "dGl0bGVk" : "Y2xlYW4="; },
    } : {}),
    async renderVideo({ scenes, settings, context }) {
      renderedContexts.push(context);
      renderedSettings.push(settings);
      renderedDurations.push(scenes.map((scene) => scene.duration));
      renderedScenes.push(scenes.map((scene) => ({ ...scene, queries: scene.queries && [...scene.queries], highlighted_tokens: scene.highlighted_tokens && [...scene.highlighted_tokens], asset: scene.asset && { ...scene.asset } })));
      if (cutSpeech) scenes[0].duration = 8;
      return { path: "video.mp4", samples: {}, quality: { passed: true, checks: [] } };
    },
    async qualityFramesBase64() { return []; },
    async readAndStoreVideo() { return { url: "https://files.example.test/video.mp4", video_id: 1, title: "Test video", expires_at: "2030-01-01T00:00:00Z" }; },
  };
  return { interpreter, renderedDurations, renderedScenes, renderedSettings, renderedContexts, aiRequests, videoImageRequests, fileRequests, cleanCoverUploads, coverRenders, logs, speechRequests, stockRequests, speechCacheKeys, speechCacheReads, loadRenderer: async () => renderer };
}

function highlightedNewsStyle() {
  return { news: { is_default: true, settings: { auto_highlight_words: true, narration_enabled: false, language: "en", translate_to_en: false } } };
}
function narratedNewsStyle(settings = {}) {
  return { news: { is_default: true, settings: { narration_enabled: true, language: "en", translate_to_en: false, ...settings } } };
}
function highlightResponses(responses, calls = []) {
  return async request => {
    if (/highlight|important words/i.test(request.instruction)) { calls.push(request); return responses.shift(); }
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "news", alternates: [] })) }) };
  };
}

test("a miscounted highlight object retries by exact scene number and keeps correctly mapped rows", async () => {
  const calls = [], logs = [], h = videoOpHarness({ videoStyles: highlightedNewsStyle(), ai: highlightResponses([
    { text: '{"1":["Markets"],"3":["opened"]}' },
    { text: 'Retry result: {"1":["markets!"],"2":null}' },
  ], calls) });
  h.interpreter.log = message => logs.push(message);
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Markets rallied sharply today. Москва открыла новый рынок сегодня.", review_mode: "off" }, h.loadRenderer);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].data.scenes.map(scene => scene.scene_number), [1, 2]);
  assert.match(calls[1].instruction, /exactly 2 scenes/);
  assert.match(calls[1].instruction, /"1", "2"/);
  const rendered = h.renderedScenes[0].filter(scene => scene.text);
  assert.deepEqual(rendered.map(scene => scene.highlighted_tokens), [["Markets"], undefined]);
  assert.ok(logs.some(message => /подсветку не для всех 2 сцен/.test(message)));
});

test("invalid highlight JSON retries once and does not stop rendering", async () => {
  const calls = [], logs = [], h = videoOpHarness({ videoStyles: highlightedNewsStyle(), ai: highlightResponses([
    { text: "```json\n{broken}\n```" }, { text: "No JSON was produced." },
  ], calls) });
  h.interpreter.log = message => logs.push(message);
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "A short sentence about news today.", review_mode: "off" }, h.loadRenderer);
  assert.equal(calls.length, 2);
  assert.equal(h.renderedScenes.length, 1);
  assert.ok(h.renderedScenes[0].filter(scene => scene.text).every(scene => !scene.highlighted_tokens));
  assert.ok(logs.some(message => /подсветка пропущена/.test(message)));
});

test("English and Russian highlights survive case and adjacent punctuation through rendered subtitle tokens", async () => {
  const calls = [], h = videoOpHarness({ videoStyles: highlightedNewsStyle(), ai: highlightResponses([
    { text: 'Selected words:\n```json\n{"1":["MARKETS!", "not-in-scene"], "2":["МОСКВА,", "not-in-scene"]}\n```\nDone.' },
  ], calls) });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Markets rallied sharply on Tuesday! Москва открыла новый рынок сегодня.", review_mode: "off" }, h.loadRenderer);
  assert.equal(calls.length, 1, "the normal case makes one model call");
  const rendered = h.renderedScenes[0].filter(scene => scene.text);
  assert.deepEqual(rendered.map(scene => scene.highlighted_tokens), [["Markets"], ["Москва"]]);
  const english = subtitleHtml({ ...rendered[0], duration: 3, text_animation: "all" }, { subtitle: { mode: "subtitle", highlight_color: "#ffcc00" } }, 1080, 1920, "9:16");
  const russian = subtitleHtml({ ...rendered[1], duration: 3, text_animation: "all" }, { subtitle: { mode: "subtitle", highlight_color: "#ffcc00" } }, 1080, 1920, "9:16");
  assert.match(english, /color:#ffcc00"><span style="">Markets<\/span>/);
  assert.match(russian, /color:#ffcc00"><span style="">Москва<\/span>/);
  assert.doesNotMatch(english, /color:#ffcc00"><span style="">not-in-scene<\/span>/);
});

test("a highlight model call error is logged as decoration and rendering continues", async () => {
  const logs = [], h = videoOpHarness({ videoStyles: highlightedNewsStyle(), ai: async request => {
    if (/highlight|important words/i.test(request.instruction)) throw new Error("synthetic model failure");
    return { text: JSON.stringify({ scenes: (request.data.scenes || []).map(() => ({ query: "news", alternates: [] })) }) };
  } });
  h.interpreter.log = message => logs.push(message);
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "A short sentence about news today.", review_mode: "off" }, h.loadRenderer);
  assert.equal(h.renderedScenes.length, 1);
  assert.ok(logs.some(message => /повтор подсветки слов не сработал/.test(message)));
});

test("video_from_text keeps measured speech longer than the professional scene cap", async () => {
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ max_scene_seconds: 8, transition_mode: "fade", target_duration: 8, format_settings: { "9:16": { target_duration: 8 } } }) });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "This short scene is spoken slowly.", review_mode: "off" }, h.loadRenderer);
  assert.deepEqual(h.renderedDurations, [[12]]);
  const scene = h.renderedScenes[0][0];
  assert.equal(scene._duration_explicit, true, "the renderer must not apply max_scene_seconds to measured speech");
  assert.equal(scene._speech_duration, 12);
  assert.equal(scene.custom_pause_after, 0.4);
  assert.equal(h.renderedSettings[0].transition, "cut", "transition overlap must not reduce the total voice timeline");
  assert.equal(h.renderedSettings[0].brandStyle.settings.translate_to_en, false);
  assert.equal(h.renderedSettings[0].brandStyle.settings.target_duration, 0);
  assert.equal(h.renderedSettings[0].brandStyle.settings.format_settings["9:16"].translate_to_en, false);
  assert.equal(h.renderedSettings[0].brandStyle.settings.format_settings["9:16"].target_duration, 0);
});

test("video_from_text gives each semantic scene its own voice, subtitle, and text-based stock query", async () => {
  const source = "Anthropic расширила программу AI for Science: в неё вошли 20 научных фондов, институтов и исследовательских групп.";
  const stockSceneTexts = [];
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ language: "ru" }), speechDurations: [3.5, 4.8], ai: async request => {
    if (/Подготовь русский текст для озвучки/u.test(request.instruction)) return { text: String(request.data).replace(/\b20\b/u, "двадцать") };
    stockSceneTexts.push(...request.data.scenes.map(scene => scene.subtitle));
    return { text: JSON.stringify({ scenes: request.data.scenes.map((scene, index) => ({ query: `news-${index + 1}-${scene.subtitle.split(/\s+/u)[0]}`, alternates: [] })) }) };
  } });
  h.interpreter.vars.item.pronunciation = { Anthropic: "Антропик", "AI for Science": "эй-ай фор сайенс" };
  await runVideoOp(h.interpreter, { op: "video_from_text", text: source, pronunciation: "{{item.pronunciation}}", review_mode: "off" }, h.loadRenderer);
  const scenes = h.renderedScenes[0];
  assert.equal(scenes.length, 2);
  assert.deepEqual(scenes.map(scene => scene.text), splitNewsScenes(source));
  assert.deepEqual(scenes.map(scene => scene._speech_duration), [3.5, 4.8]);
  assert.deepEqual(scenes.map(scene => scene.custom_pause_after), [0.4, 0.4]);
  assert.ok(scenes.every(scene => scene.audio_path && scene._duration_explicit));
  assert.deepEqual(stockSceneTexts, scenes.map(scene => scene.text));
  assert.deepEqual(scenes.map(scene => scene.queries[0]), ["news-1-Anthropic documentary footage", "news-2 editorial b-roll, news-1-Anthropic"]);
  assert.deepEqual(h.speechRequests.map(request => new URLSearchParams(request.body).get("text")), ["Антропик расширила программу эй-ай фор сайенс:", scenes[1].text.replace(/\b20\b/u, "двадцать")]);
  assert.equal(h.speechRequests.length, 2);
});

test("a missing downloaded stock image retries its URL, then selects another stock file before render", async () => {
  let downloads = 0, missingPathChecks = 0;
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" },
    assetFileExists: async file => file === "backup-photo.jpg" || (/^missing-photo-/u.test(file) && ++missingPathChecks === 1),
    downloadAsset: async url => {
      downloads++;
      if (downloads <= 2) return `missing-photo-${downloads}.jpg`;
      assert.match(url, /test-\d+\.jpg$/u, "the fallback is a different stock result");
      return "backup-photo.jpg";
    },
  });

  await runVideoOp(h.interpreter, { op: "video_from_text", text: "A verified sentence about bones in soup.", review_mode: "off" }, h.loadRenderer);

  assert.equal(h.renderedScenes[0][0].asset.path, "backup-photo.jpg");
  assert.ok(downloads >= 3, "the missing URL is retried before another stock image is downloaded");
  assert.ok(h.stockRequests.filter(request => request.url.includes("/v1/search")).length >= 2, "the renderer retries stock search after the original URL fails");
  assert.ok(h.logs.some(message => /вместо пропавшего файла выбран резервный сток/u.test(message)));
});

test("video_compose translates a Russian stock query, then generates within cap and reuses the earlier stock", async () => {
  const h = videoOpHarness({ ai: async request => {
    if (/описание кадра на английском/u.test(request.instruction)) return { text: JSON.stringify({ style_anchor: "Calcium research laboratory", scenes: request.data.scenes.map(() => ({ description: "Scientist studies calcium samples in a laboratory" })) }) };
    return { text: JSON.stringify({ topic_anchor: "calcium lead exposure", scenes: [
      { query: "calcium supplements lead exposure", alternates: ["calcium laboratory research"], broad_query: "calcium safety research" },
      { query: "laboratory tests calcium and lead", alternates: [], broad_query: "calcium safety research" },
      { query: "public health research on lead exposure", alternates: [], broad_query: "calcium safety research" },
    ] }) };
  }, apiRequest: async (request, interpreter) => {
    const query = request.query?.query || "";
    interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
      : { photos: query.includes("calcium supplements") ? [{ width: 1080, height: 1920, photographer: "Test", alt: "calcium lead exposure laboratory sample", url: "https://www.pexels.com/photo/calcium/", src: { large: "https://images.pexels.com/calcium.jpg" } }] : [] };
  } });
  const scenes = [
    { text: "Учёные исследуют кальций и воздействие свинца.", stock_query: "кальций и воздействие свинца" },
    { text: "Лаборатория проверяет образцы." },
    { text: "Исследователи изучают влияние загрязнения." },
  ];
  await runVideoOp(h.interpreter, { op: "video_compose", scenes_json: JSON.stringify(scenes), image_mode: "stock", allow_ai_fallback: true,
    image_provider: "own_subscription", image_max_per_run: 1, professional_profile: "off", review_mode: "off" }, h.loadRenderer);
  const rendered = h.renderedScenes[0];
  assert.equal(rendered[0].source, "stock");
  assert.ok(rendered[0].queries[0].includes("calcium supplements"));
  assert.ok(rendered[0].queries.includes("кальций и воздействие свинца"), "the original Russian stock query stays as an alternate");
  assert.equal(rendered[1].source, "ai_generated");
  assert.equal(rendered[1].provider_route, "client_codex");
  assert.equal(rendered[2].source, "stock");
  assert.equal(rendered[2].stock_reused, true);
  assert.equal(h.videoImageRequests.filter(request => request.action === "create").length, 1, "the configured image cap is preserved");
  assert.ok(h.logs.some(message => /сцена 1 — запрос подготовлен на английском/u.test(message)));
  assert.ok(h.logs.some(message => /сцена 2 — использована ИИ-картинка/u.test(message)));
  assert.ok(h.logs.some(message => /сцена 3 — повторно использован сток сцены 1/u.test(message)));
});

test("video_from_text serializes image jobs for a single Codex worker", async () => {
  const events = [];
  let outstanding = 0, maximumOutstanding = 0;
  const h = videoOpHarness({
    ai: async request => ({ text: JSON.stringify({ style_anchor: "Consistent editorial news photography", scenes: request.data.scenes.map(() => ({ description: "News scene in consistent editorial style" })) }) }),
    videoImage: async request => {
      const payload = request.data.video_image;
      events.push(payload.action === "status" ? `status:${payload.job_id}` : `${payload.action}:${payload.scene_index ?? ""}`);
      if (payload.action === "check") return { status: "ready", available: true, route: "client_codex" };
      if (payload.action === "create") {
        outstanding++;
        maximumOutstanding = Math.max(maximumOutstanding, outstanding);
        return { status: "pending", job_id: payload.scene_index + 1, provider: "client_codex" };
      }
      outstanding--;
      return { status: "done", job_id: payload.job_id, url: "https://images.aiworker.example/scene.png", provider: "client_codex" };
    },
  });

  await runVideoOp(h.interpreter, { op: "video_from_text", text: "First news scene is ready.\n\nSecond news scene follows.", image_mode: "ai_only", review_mode: "off" }, h.loadRenderer);

  assert.equal(maximumOutstanding, 1);
  assert.deepEqual(events.filter(event => event.startsWith("create:") || event.startsWith("status:")), ["create:0", "status:1", "create:1", "status:2"]);
  assert.equal(h.renderedScenes[0].filter(scene => scene.asset?.provider === "AI Worker ImageGenerator").length, 2);
});

test("video_from_text resolves an empty scene from a later stock before requesting an AI image", async () => {
  const h = videoOpHarness({
    ai: async request => {
      if (request.instruction.includes("запрос для поиска реальных стоковых кадров")) return { text: JSON.stringify({ scenes: [
        { query: "first scene no stock", alternates: [], broad_query: "first scene" },
        { query: "harbor stock photo", alternates: [], broad_query: "harbor" },
      ] }) };
      if (request.instruction.includes("описание кадра на английском")) return { text: JSON.stringify({ style_anchor: "News photography", scenes: [{ description: "The first news scene" }] }) };
      return { text: "{}" };
    },
    apiRequest: async (request, interpreter) => {
      if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
      const query = String(request.query?.query || "");
      interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
        : { photos: query.includes("harbor") ? [{ width: 1080, height: 1920, photographer: "Test", alt: "Harbor at dusk", url: "https://www.pexels.com/photo/harbor/", src: { large: "https://images.pexels.com/harbor.jpg" } }] : [] };
    },
    videoImage: async request => {
      const payload = request.data.video_image;
      if (payload.action === "check") return { status: "ready", available: true, route: "client_codex" };
      const error = new Error("POST /automation/197/ai → 422 Достигнут дневной лимит генерации изображений.");
      error.status = 422;
      error.body = { status: "failed", error: "Достигнут дневной лимит генерации изображений." };
      throw error;
    },
  });

  await runVideoOp(h.interpreter, { op: "video_from_text", text: "The first story has no matching stock.\n\nThe harbor remains visible.", image_mode: "stock", allow_ai_fallback: true,
    image_provider: "own_subscription", review_mode: "off" }, h.loadRenderer);

  const scenes = h.renderedScenes[0];
  assert.equal(scenes[0].source, "stock");
  assert.equal(scenes[0].stock_reused, true);
  assert.equal(scenes[1].source, "stock");
  assert.equal(h.videoImageRequests.length, 0, "the later stock frame is reused before asking for a generated image");
  assert.ok(h.logs.some(message => /сцена 1 — использован сток сцены 2 как резерв/u.test(message)));
});

test("video_from_text keeps stock queries ready when a checked character frame will not download", async () => {
  const h = videoOpHarness({
    ai: async request => {
      if (request.instruction.includes("Ты режиссёр короткого ролика"))
        return { text: JSON.stringify({ scenes: [{ action: "examines a chart", setting: "newsroom" }] }) };
      if (request.instruction.includes("запрос для поиска реальных стоковых кадров"))
        return { text: JSON.stringify({ topic_anchor: "technology newsroom", topic_queries: [], scenes: [
          { query: "newsroom technology footage", alternates: [], broad_query: "newsroom footage", needs_people: false },
        ] }) };
      return { text: "{}" };
    },
    videoImage: async request => {
      const payload = request.data.video_image;
      if (payload.action === "check") return { status: "ready", available: true, route: "client_codex" };
      if (payload.action === "character_context") return { status: "ready", characters: [{ persona_id: 5682, name: "Reporter", appearance: "blue jacket" }] };
      if (payload.action === "character_lookup") return { status: "ready", frames: {}, used_today: 0, daily_limit: 60 };
      return { status: "done", job_id: 1, url: "https://images.aiworker.example/character.png", provider: "client_codex", check: { ok: true } };
    },
    downloadAsset: async url => {
      if (url.includes("character.png")) throw new Error("character download unavailable");
      return "stock.jpg";
    },
  });

  await runVideoOp(h.interpreter, { op: "video_from_text", text: "The reporter examines a technology chart.", image_mode: "stock",
    allow_ai_fallback: false, character_mode: "on", character_persona_ids: "5682", review_mode: "off" }, h.loadRenderer);

  assert.equal(h.renderedScenes[0][0].source, "stock");
  assert.equal(h.renderedScenes[0][0].asset.kind, "photo");
  assert.ok(h.stockRequests.length > 0, "a one-scene video searches stock after the character image fails");
});

test("video_from_text applies one templated stock topic to every concrete scene query in one model call", async () => {
  const anchor = "cargo ships, ports, seafarers", aiRequests = [];
  const h = videoOpHarness({ ai: async request => {
    aiRequests.push(request);
    return { text: JSON.stringify({ topic_anchor: "wrong model topic", scenes: [
      { query: "surveyors inspect cargo vessel certificates", alternates: ["ship inspector checks safety documents"], needs_people: true },
      { query: "port authority assigns a vessel safety rating", alternates: [], needs_people: false },
    ] }) };
  } });
  h.interpreter.vars.item.stock_topic = anchor;
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Inspectors check a vessel.\n\nThe port issues its rating.", stock_topic: "{{item.stock_topic}}", review_mode: "off" }, h.loadRenderer);
  const scenes = h.renderedScenes[0];
  assert.equal(aiRequests.length, 1, "query generation remains one model call for the whole video");
  assert.equal(aiRequests[0].data.stock_topic, anchor);
  assert.equal(aiRequests[0].data.script_context, "Inspectors check a vessel.\n\nThe port issues its rating.");
  assert.match(aiRequests[0].instruction, /общую тему ролика/iu);
  assert.match(aiRequests[0].instruction, /все значения .* верни на английском/iu);
  assert.match(aiRequests[0].instruction, /concrete|конкретн/iu);
  assert.deepEqual(scenes.map(scene => scene.queries[0]), [
    "surveyors inspect cargo vessel certificates documentary footage, cargo ships, ports, seafarers",
    "port authority assigns a vessel safety rating editorial b-roll, cargo ships, ports, seafarers",
  ]);
  assert.ok(scenes.every(scene => scene.queries.every(query => query.includes(anchor))));
  assert.ok(h.stockRequests.every(request => (request.query?.query || request.query?.q).includes(anchor)));
});

test("stock candidates must match the shared topic and unrelated street portraits are rejected", () => {
  const rows = [
    { width: 1080, height: 1920, alt: "Woman fashion street portrait", url: "https://www.pexels.com/photo/fashion/", src: { large: "https://images.pexels.com/fashion.jpg" } },
    { width: 1080, height: 1920, alt: "Large city skyline at sunset", url: "https://www.pexels.com/photo/city/", src: { large: "https://images.pexels.com/city.jpg" } },
    { width: 1080, height: 1920, alt: "Cargo ship inspection at a busy port", url: "https://www.pexels.com/photo/cargo-ship/", src: { large: "https://images.pexels.com/ship.jpg" } },
  ];
  const relevance = { topicAnchor: "cargo ships, ports, seafarers", sceneQuery: "surveyors inspect vessel safety ratings", needsPeople: false };
  assert.equal(chooseCandidate("pexels_photo", rows, "9:16", new Set(), 0, relevance)?.url, "https://images.pexels.com/ship.jpg");
  assert.equal(chooseCandidate("pexels_photo", rows.slice(0, 2), "9:16", new Set(), 0, relevance), null);
  const tech = { topicAnchor: "artificial intelligence, computers, servers, technology", sceneQuery: "price competition for a next generation processor", needsPeople: false };
  assert.equal(chooseCandidate("pexels_photo", [{ width: 1080, height: 1920, alt: "GPU installed on a computer hardware board", src: { large: "https://images.pexels.com/gpu.jpg" } }], "9:16", new Set(), 0, tech)?.url,
    "https://images.pexels.com/gpu.jpg", "a topical GPU image need not repeat the news headline words");
  assert.equal(chooseCandidate("pexels_photo", [{ width: 1080, height: 1920, alt: "GPU comparison poster with watermark and large text", src: { large: "https://images.pexels.com/watermarked-poster.jpg" } }], "9:16", new Set(), 0, tech), null,
    "text-heavy or watermarked candidates remain rejected");
});

test("stock selection randomizes among the strongest relevant results", () => {
  const candidates = ["one", "two", "three"].map(id => ({ width: 1080, height: 1920,
    alt: "Cargo ship sailing near busy harbor port", src: { large: `https://images.pexels.com/${id}.jpg` } }));
  const relevance = { topicAnchor: "cargo ship harbor port", sceneQuery: "cargo ship at port", random: () => .99 };
  assert.equal(chooseCandidate("pexels_photo", candidates, "9:16", new Set(), 0, relevance)?.url,
    "https://images.pexels.com/three.jpg");
  assert.equal(chooseCandidate("pexels_photo", candidates, "9:16", new Set(["https://images.pexels.com/three.jpg"]), 0, relevance)?.url,
    "https://images.pexels.com/two.jpg", "already-used results are skipped while relevance filtering stays active");
});

test("stock candidate relevance rejects a cash register for a digital account-access scene", () => {
  const candidate = { width: 1080, height: 1920, alt: "Cash register and cashier at a supermarket checkout", src: { large: "https://images.pexels.com/cash-register.jpg" } };
  assert.equal(chooseCandidate("pexels_photo", [candidate], "9:16", new Set(), 0, {
    topicAnchor: "technology", sceneQuery: "cash register cashier", sceneCaption: "Учётная запись не нужна.",
  }), null);
});

test("video_from_text searches the broad scene query, then individual stock_topic terms and logs provider decisions", async () => {
  const requests = [];
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async request => ({ text: JSON.stringify({ topic_anchor: "artificial intelligence, computers, servers, technology", scenes: [
    { query: "Intel graphics card price comparison", alternates: [], broad_query: "graphics card computer hardware" },
  ] }) }), apiRequest: async (request, interpreter) => {
    if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
    const query = String(request.query?.query || request.query?.q || "");
    requests.push(query);
    const isTopicHit = query === "computers";
    interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
      : { photos: isTopicHit ? [{ width: 1080, height: 1920, photographer: "Test", alt: "GPU and computer hardware on a board", url: "https://www.pexels.com/photo/gpu/", src: { large: "https://images.pexels.com/gpu.jpg" } }] : [] };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Новая видеокарта Intel стала дешевле.", stock_topic: "artificial intelligence, computers, servers, technology", allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer);
  const broadAt = requests.indexOf("graphics card computer hardware");
  const topicAt = requests.indexOf("computers");
  assert.ok(broadAt >= 0 && topicAt > broadAt, "the broad scene query runs before stock_topic terms");
  assert.equal(h.renderedScenes[0].find(scene => scene.text).asset.url, "https://images.pexels.com/gpu.jpg");
  assert.ok(h.logs.some(message => /сцена 1 — сток, запрос «computers», провайдер Pexels photo: найдено 1, принято 1/u.test(message)),
    "the interpreter log records the query, provider, candidate count, and relevance acceptance");
  assert.ok(h.logs.some(message => /принято по релевантности: topical technology image/u.test(message)), "the log includes a short reason for relevance acceptance");
  assert.ok(h.logs.some(message => /не найдено ключа|нет ключа PIXABAY/u.test(message)) || h.logs.some(message => /Pixabay video.*нет ключа/u.test(message)),
    "missing providers are also visible in the per-query stock diagnostics");
});

test("maritime news searches broaden into English crew, ship, and port terms across every connected stock provider", async () => {
  assert.ok(chooseCandidate("pexels_photo", [{ width: 1080, height: 1920, alt: "Container cargo ship sailing on open sea", url: "https://www.pexels.com/photo/ship/", src: { large: "https://images.pexels.com/ship.jpg" } }], "9:16", new Set(), 0,
    { topicAnchor: "maritime vacancies, seafarers", sceneQuery: "chief officer vacancy announcement", sceneCaption: "A maritime job vacancy" }),
  "relevance filtering accepts a ship image for an abstract vacancy scene in a maritime news story");
  const h = videoOpHarness({ videoStyles: { news: { is_default: true, settings: { stock_order: "unsplash_photo" } } },
    secrets: { PEXELS_API_KEY: "test", PIXABAY_API_KEY: "test", UNSPLASH_ACCESS_KEY: "test" },
    ai: async () => ({ text: JSON.stringify({ topic_anchor: "maritime vacancies, seafarers", scenes: [
      { query: "chief officer vacancy announcement", alternates: ["seafarer job notice"], broad_query: "merchant vessel crew" },
    ] }) }),
    apiRequest: async (request, interpreter) => {
      if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
      interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] } : request.url.includes("unsplash.com") ? { results: [] } : { photos: [], hits: [] };
    } });
  await assert.rejects(runVideoOp(h.interpreter, { op: "video_from_text", text: "Опубликована вакансия старшего помощника капитана на грузовом судне.",
    image_mode: "stock", allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer), /не найдено подходящее медиа/);
  const hosts = new Set(h.stockRequests.map(request => new URL(request.url).hostname + new URL(request.url).pathname));
  for (const endpoint of ["api.pexels.com/v1/videos/search", "pixabay.com/api/videos/", "api.pexels.com/v1/search", "api.unsplash.com/search/photos", "pixabay.com/api/"])
    assert.ok(hosts.has(endpoint), `${endpoint} is tried even when the style lists only one preferred stock`);
  const queries = h.stockRequests.map(request => String(request.query?.query || request.query?.q || ""));
  assert.ok(queries.some(query => /seafarer working aboard cargo ship|cargo ship sailing at sea|container ship at commercial port|merchant vessel maritime crew/u.test(query)),
    "scene-specific English searches are followed by generic maritime stock terms");
});

test("stock_then_ai logs and uses the declared AI Worker fallback for the missing scene", async () => {
  const h = videoOpHarness({
    ai: async request => request.instruction.includes("поиска реальных стоковых кадров")
      ? { text: JSON.stringify({ topic_anchor: "maritime news", scenes: [{ query: "unavailable specialist ship equipment", alternates: [], broad_query: "cargo ship" }] }) }
      : { text: JSON.stringify({ style_anchor: "Maritime editorial photography", scenes: [{ description: "Cargo ship at sea" }] }) },
    apiRequest: async (request, interpreter) => {
      if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
      interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] } : { photos: [], hits: [] };
    },
    videoImage: async request => request.data.video_image.action === "check"
      ? { status: "ready", available: true, route: "ai_worker" }
      : { status: "done", url: "https://images.aiworker.example/maritime.png", provider: "ai_worker" },
  });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Моряк получил предложение на грузовое судно.", image_mode: "stock_then_ai",
    allow_ai_fallback: true, image_provider: "ai_worker", review_mode: "off" }, h.loadRenderer);
  const scene = h.renderedScenes[0].find(row => row.text);
  assert.equal(scene.source, "ai_generated");
  assert.equal(scene.provider_route, "ai_worker");
  assert.ok(h.logs.some(message => /сцена 1 — подходящий сток не найден; включён объявленный резерв генерации изображений \(ИИ Worker\)/u.test(message)));
  assert.ok(h.logs.some(message => /сцена 1 — использована ИИ-картинка \(ИИ Worker\)/u.test(message)));
});

test("stock_then_ai retries a transient image status fetch and keeps the generated scene", async () => {
  let statusCalls = 0;
  const h = videoOpHarness({
    ai: async request => request.instruction.includes("поиска реальных стоковых кадров")
      ? { text: JSON.stringify({ topic_anchor: "maritime news", scenes: [{ query: "unavailable specialist ship equipment", alternates: [], broad_query: "cargo ship" }] }) }
      : { text: JSON.stringify({ style_anchor: "Maritime editorial photography", scenes: [{ description: "Cargo ship at sea" }] }) },
    apiRequest: async (request, interpreter) => {
      if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
      interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] } : { photos: [], hits: [] };
    },
    videoImage: async request => {
      const image = request.data.video_image;
      if (image.action === "check") return { status: "ready", available: true, route: "ai_worker" };
      if (image.action === "create") return { status: "pending", job_id: 812, provider: "ai_worker" };
      if (image.action === "status") {
        statusCalls++;
        if (statusCalls === 1) throw new Error("fetch failed");
        return { status: "done", job_id: image.job_id, url: "https://images.aiworker.example/recovered.png", provider: "ai_worker" };
      }
      throw new Error(`unexpected image action ${image.action}`);
    },
  });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Моряк получил предложение на грузовое судно.", image_mode: "stock_then_ai",
    allow_ai_fallback: true, image_provider: "ai_worker", review_mode: "off" }, h.loadRenderer);
  const scene = h.renderedScenes[0].find(row => row.text);
  assert.equal(statusCalls, 2);
  assert.equal(scene.source, "ai_generated");
  assert.equal(scene.asset.url, "https://images.aiworker.example/recovered.png");
  assert.ok(h.logs.some(message => /временный сбой запроса ИИ-картинки \(status\); повтор 2\/2/u.test(message)));
  assert.ok(!h.logs.some(message => /генерация картинки не удалась/u.test(message)));
});

test("failed scene image fallback reports its cause and stock search diagnostics", async () => {
  const h = videoOpHarness({
    ai: async request => request.instruction.includes("поиска реальных стоковых кадров")
      ? { text: JSON.stringify({ topic_anchor: "maritime news", scenes: [{ query: "unavailable ship scene", alternates: [], broad_query: "cargo ship" }] }) }
      : { text: JSON.stringify({ style_anchor: "Maritime editorial photography", scenes: [{ description: "Cargo ship at sea" }] }) },
    apiRequest: async (request, interpreter) => {
      if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
      interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] } : { photos: [], hits: [] };
    },
    videoImage: async request => {
      if (request.data.video_image.action === "check") return { status: "ready", available: true, route: "ai_worker" };
      const error = new Error("platform image quota exhausted"); error.body = { error: "Platform image quota exhausted." }; throw error;
    },
  });
  await assert.rejects(runVideoOp(h.interpreter, { op: "video_from_text", text: "A seafarer vacancy aboard a cargo vessel.", image_mode: "stock_then_ai",
    allow_ai_fallback: true, image_provider: "ai_worker", review_mode: "off" }, h.loadRenderer), error => {
    assert.match(error.message, /объявленный резерв генерации изображений недоступен или завершился ошибкой \(Platform image quota exhausted\.\)/u);
    assert.match(error.message, /ответы провайдеров:/u);
    assert.match(error.message, /Pexels video:|Pixabay video:|Unsplash photo:/u);
    return true;
  });
});

test("stock-only news resolves all scenes before reusing a later scene's chosen asset", async () => {
  const requests = [];
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async () => ({ text: JSON.stringify({ topic_anchor: "computers, servers, technology", scenes: [
    { query: "gpu price chart", alternates: [], broad_query: "computer components" },
    { query: "server rack data center", alternates: [], broad_query: "server room" },
  ] }) }), apiRequest: async (request, interpreter) => {
    if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
    const query = String(request.query?.query || request.query?.q || "");
    requests.push(query);
    const hit = query.startsWith("server rack data center");
    interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
      : { photos: hit ? [{ width: 1080, height: 1920, photographer: "Test", alt: "Server racks in a modern data center", url: "https://www.pexels.com/photo/server-racks/", src: { large: "https://images.pexels.com/server-racks.jpg" } }] : [] };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "GPU pricing is under review.\n\nServer racks host advanced systems.", stock_topic: "computers, servers, technology", allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer);
  const laterSceneQuery = requests.findIndex(query => query.startsWith("server rack data center"));
  const firstGapBroadQuery = requests.indexOf("computer components");
  assert.ok(laterSceneQuery >= 0 && firstGapBroadQuery > laterSceneQuery, "all primary scene queries finish before the first gap is filled");
  const scenes = h.renderedScenes[0].filter(scene => scene.text);
  assert.equal(scenes[1].asset.url, "https://images.pexels.com/server-racks.jpg");
  assert.equal(scenes[0].asset.url, scenes[1].asset.url);
  assert.equal(scenes[0].stock_reused, true);
});

test("strict stock-video mode ignores assigned characters, AI fallback, photo providers, and AI covers", async () => {
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async () => ({ text: JSON.stringify({ topic_anchor: "computer technology", scenes: [
    { query: "computer server room", alternates: [], broad_query: "data center servers" },
  ] }) }), apiRequest: async (request, interpreter) => {
    if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
    const video = request.url.includes("/videos/search");
    interpreter.vars[request.into] = video ? { videos: [{ name: "Server room", url: "https://www.pexels.com/video/server-room/", duration: 12,
      video_files: [{ link: "https://videos.pexels.com/server-room.mp4", width: 720, height: 1280 }] }] }
      : { photos: [{ width: 1080, height: 1920, photographer: "Photo fallback", alt: "Server racks", url: "https://www.pexels.com/photo/server-racks/", src: { large: "https://images.pexels.com/server-racks.jpg" } }] };
  } });
  h.interpreter.vars.item.key = "evt:42";
  h.interpreter.vars.item.character_persona_ids = [5682];
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Новый серверный кластер запустили сегодня.", stock_video_only: true,
    image_mode: "ai_only", allow_ai_fallback: true, character_mode: "on", character_persona_ids: "5682", cover: "ai", review_mode: "off" }, h.loadRenderer);
  const stockPaths = h.stockRequests.map(request => new URL(request.url).pathname);
  assert.ok(stockPaths.length > 0);
  assert.ok(stockPaths.every(url => url.includes("/videos/search") || url.includes("/api/videos/")), `unexpected photo search: ${stockPaths.join(", ")}`);
  assert.equal(h.videoImageRequests.length, 0, "the character and AI image service are never called");
  const scene = h.renderedScenes[0].find(row => row.text);
  assert.equal(scene.source, "stock");
  assert.equal(scene.asset.kind, "video");
  assert.equal(scene.attribution.provider, "Pexels");
});

test("fallback stop rejects an incomplete character video before loading the renderer", async () => {
  const h = videoOpHarness({
    ai: async request => Array.isArray(request.data?.sentences)
      ? { text: JSON.stringify({ scenes: request.data.sentences.map(() => ({ action: "checks a chart", setting: "studio", camera: CHARACTER_CAMERAS[0] })) }) }
      : { text: JSON.stringify({ scenes: [{ query: "quiet mountain", alternates: [] }] }) },
    videoImage: async request => {
      const action = request.data.video_image.action;
      if (action === "character_context") return { status: "ready", characters: [{ persona_id: 5682, name: "Robot", appearance: "violet bubble head" }] };
      if (action === "character_lookup") return { status: "ready", frames: {}, seconds_per_image: 60, used_today: 0, daily_limit: 60 };
      if (action === "check") return { status: "ready", available: true, route: "client_codex" };
      if (action === "create") return { status: "failed", error: "test generation failure" };
      return { status: "failed", error: `unexpected image action ${action}` };
    },
  });
  h.interpreter.vars.item.key = "evt:42";
  h.interpreter.vars.item.character_persona_ids = [5682];
  const originalLoader = h.loadRenderer;
  let rendererLoads = 0;
  const loadRenderer = async () => { rendererLoads++; return originalLoader(); };

  await assert.rejects(runVideoOp(h.interpreter, { op: "video_from_text", text: "A short test sentence.", character_mode: "on",
    character_persona_ids: "5682", character_fallback: "stop", image_mode: "stock_then_ai", review_mode: "off" }, loadRenderer), /сцен: 1;/);
  assert.ok(h.videoImageRequests.some(request => request.action === "create"), "the real character-frame path attempted generation");
  assert.equal(rendererLoads, 0);
  assert.equal(h.renderedScenes.length, 0);
  assert.equal(h.interpreter.vars.video, undefined);
});

test("stock-only news uses the best weakly topical rejected candidate after other fallback sources", async () => {
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async () => ({ text: JSON.stringify({ topic_anchor: "ports, shipping", scenes: [
    { query: "river vessel inspection documentation", alternates: [], broad_query: "maritime research" },
  ] }) }), apiRequest: async (request, interpreter) => {
    if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
    const query = String(request.query?.query || request.query?.q || "");
    const weakCandidate = query.startsWith("river vessel inspection") && !request.url.includes("/videos/search");
    interpreter.vars[request.into] = request.url.includes("/videos/search") ? { videos: [] }
      : { photos: weakCandidate ? [{ width: 1080, height: 1920, photographer: "Test", alt: "River ferry crossing", url: "https://www.pexels.com/photo/river-ferry/", src: { large: "https://images.pexels.com/river-ferry.jpg" } }] : [] };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "A vessel inspection takes place on the river.", stock_topic: "ports, shipping", allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer);
  const scene = h.renderedScenes[0].find(row => row.text);
  assert.equal(scene.asset.url, "https://images.pexels.com/river-ferry.jpg");
  assert.ok(h.logs.some(message => /использован лучший слабый тематический кандидат/u.test(message)));
});

test("stock-only failure reports provider rate limits and all stock queries tried", async () => {
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async () => ({ text: JSON.stringify({ topic_anchor: "technology", scenes: [
    { query: "news GPU price", alternates: [], broad_query: "computer hardware" },
  ] }) }), apiRequest: async (request, interpreter) => {
    if (request.url.includes("zvukogram.com")) { interpreter.vars[request.into] = { status: 1, file: "https://zvukogram.com/audio.mp3" }; return; }
    const error = new Error("API GET stock provider answered 429: rate limit exceeded"); error.status = 429; throw error;
  } });
  await assert.rejects(runVideoOp(h.interpreter, { op: "video_from_text", text: "A news GPU is cheaper than its competitor.", stock_topic: "computers, servers", allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer), error => {
    assert.match(error.message, /запросы стоков для сцены 1/u);
    assert.match(error.message, /«news GPU price/u);
    assert.match(error.message, /ограничение частоты \(HTTP 429\)/u);
    return true;
  });
  assert.ok(h.logs.some(message => /провайдер Pexels video.*ограничение частоты \(HTTP 429\)/u.test(message)));
  assert.ok(h.logs.some(message => /нет ключа PIXABAY_API_KEY/u.test(message)));
});

test("when scene-specific stock misses and image generation is forbidden, topic retry runs before an earlier stock is reused", async () => {
  const anchor = "cargo ships, ports", requests = [];
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test" }, ai: async () => ({ text: JSON.stringify({ topic_anchor: anchor, scenes: [
    { query: "cargo ship inspection by surveyors", alternates: [], needs_people: true },
    { query: "ship safety rating certificates", alternates: [], needs_people: false },
  ] }) }), apiRequest: async (request, interpreter) => {
    const query = request.query.query;
    requests.push(query);
    const video = request.url.includes("/videos/search");
    const isFirstScene = query.startsWith("cargo ship inspection");
    const relevant = video && isFirstScene;
    interpreter.vars[request.into] = video ? { videos: [relevant
      ? { name: "Cargo ship inspection at port", url: "https://www.pexels.com/video/cargo-ship-inspection/", duration: 12, video_files: [{ link: "https://videos.pexels.com/cargo-ship.mp4", width: 720, height: 1280 }] }
      : { name: "Woman street portrait", url: "https://www.pexels.com/video/woman-street-portrait/", duration: 12, video_files: [{ link: `https://videos.pexels.com/unrelated-${requests.length}.mp4`, width: 720, height: 1280 }] }] }
      : { photos: [{ width: 1080, height: 1920, alt: "City skyline", url: "https://www.pexels.com/photo/city/", src: { large: `https://images.pexels.com/city-${requests.length}.jpg` } }] };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "Inspectors check a cargo vessel.\n\nThe safety rating is recorded.", stock_topic: anchor, allow_ai_fallback: false, review_mode: "off" }, h.loadRenderer);
  const scenes = h.renderedScenes[0];
  assert.ok(requests.includes("cargo ships") && requests.includes("ports"), "comma-separated stock_topic terms are searched separately after the broad scene query");
  assert.equal(scenes[0].asset.url, "https://videos.pexels.com/cargo-ship.mp4");
  assert.equal(scenes[1].asset.url, scenes[0].asset.url);
  assert.equal(scenes[1].stock_reused, true);
});

test("video_from_text gives each authored non-empty line its own voice and subtitle", async () => {
  const source = "Anthropic introduced a new program today.\n\nAI for Science supports more research.";
  const stockSceneTexts = [];
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ language: "ru" }), speechDurations: [2.1, 3.4], ai: async request => {
    if (/Подготовь русский текст для озвучки/u.test(request.instruction)) return { text: String(request.data).startsWith("Антропик")
      ? "Антропик интродьюст э нью программ тудэй." : "эй-ай фор сайенс саппортс мор рисёрч." };
    stockSceneTexts.push(...request.data.scenes.map(scene => scene.subtitle));
    return { text: JSON.stringify({ scenes: request.data.scenes.map((_, index) => ({ query: `line-${index + 1}`, alternates: [] })) }) };
  } });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: source, pronunciation: { Anthropic: "Антропик", "AI for Science": "эй-ай фор сайенс" }, review_mode: "off" }, h.loadRenderer);
  const scenes = h.renderedScenes[0];
  assert.deepEqual(scenes.map(scene => scene.text), ["Anthropic introduced a new program today.", "AI for Science supports more research."]);
  assert.deepEqual(scenes.map(scene => scene._speech_duration), [2.1, 3.4]);
  assert.deepEqual(scenes.map(scene => scene.custom_pause_after), [0.4, 0.4]);
  assert.deepEqual(stockSceneTexts, scenes.map(scene => scene.text));
  assert.deepEqual(h.speechRequests.map(request => new URLSearchParams(request.body).get("text")), ["Антропик интродьюст э нью программ тудэй.", "эй-ай фор сайенс саппортс мор рисёрч."]);
  assert.equal(h.renderedSettings[0].subtitleFontScale, 1.5, "AI Worker text-video rendering passes the scaled caption size to the renderer");
});

test("video_from_text applies longest case-insensitive whole-word phrases only to voice text", async () => {
  const source = "CHATGPT Enterprise: ChatGPT vs OpenAI; notChatGPT, Anthropic.";
  const stockSceneTexts = [];
  const h = videoOpHarness({ videoStyles: narratedNewsStyle(), ai: async request => {
    stockSceneTexts.push(...request.data.scenes.map(scene => scene.subtitle));
    return { text: JSON.stringify({ scenes: request.data.scenes.map(() => ({ query: "source spelling", alternates: [] })) }) };
  } });
  const pronunciation = { ChatGPT: "чат джи-пи-ти", "ChatGPT Enterprise": "чат джи-пи-ти энтерпрайз", Open: "оупен", OpenAI: "ОпенЭйАй",
    Anthropic: '<sub alias="Антропик">Антропик зв+укограм</sub>' };
  await runVideoOp(h.interpreter, { op: "video_from_text", text: source, pronunciation, hook_text: "ChatGPT Enterprise и OpenAI", subtitle_style: "karaoke", review_mode: "off" }, h.loadRenderer);
  const scene = h.renderedScenes[0][0], spoken = "чат джи-пи-ти энтерпрайз: чат джи-пи-ти vs ОпенЭйАй; notChatGPT, <sub alias=\"Антропик\">Антропик зв+укограм</sub>.";
  assert.equal(new URLSearchParams(h.speechRequests[0].body).get("text"), spoken);
  assert.deepEqual(scene.text, source);
  assert.deepEqual(stockSceneTexts, [source]);
  assert.deepEqual(scene.queries, ["source spelling documentary footage"]);
  assert.equal(h.renderedSettings[0].hookText, "ChatGPT Enterprise и OpenAI");
  assert.equal(Object.hasOwn(h.renderedSettings[0], "pronunciation"), false);
  assert.equal(h.speechCacheKeys[0][3], spoken);
  assert.equal(h.speechCacheReads[0].text, spoken);
  assert.match(buildAss([scene], { style: "karaoke" }).replace(/\{\\k\d+\}/g, ""), /CHATGPT Enterprise: ChatGPT vs OpenAI/);
  assert.doesNotMatch(JSON.stringify({ scene: scene.text, queries: scene.queries, hook: h.renderedSettings[0].hookText }), /зв\+укограм|<sub|чат джи-пи-ти|ОпенЭйАй/u);
});

test("invalid pronunciation JSON is logged and video continues with original voice text", async () => {
  const logs = [], h = videoOpHarness();
  h.interpreter.log = message => logs.push(message);
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "ChatGPT remains on screen.", pronunciation: '{"ChatGPT":', review_mode: "off" }, h.loadRenderer);
  assert.equal(new URLSearchParams(h.speechRequests[0].body).get("text"), "ChatGPT remains on screen.");
  assert.equal(h.renderedScenes[0][0].text, "ChatGPT remains on screen.");
  assert.equal(h.renderedScenes.length, 1);
  assert.ok(logs.some(message => /pronunciation проигнорировано/u.test(message)));
});

test("video_from_text sends unchanged source text to speech despite translation, number, and accent settings", async () => {
  const source = "Anthropic announced 20 new AI partnerships.";
  const h = videoOpHarness({ videoStyles: narratedNewsStyle({ language: "ru", translate_to_en: true, final_phrase: "Added final phrase.", custom_accents: "PartNership" }) });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: source, review_mode: "off" }, h.loadRenderer);
  assert.equal(h.speechRequests.length, 1);
  assert.equal(new URLSearchParams(h.speechRequests[0].body).get("text"), source);
  assert.ok(h.aiRequests.every(request => !/translate each scene|подготовь русский текст/i.test(request.instruction)));
  assert.equal(h.renderedScenes[0][0].text, source);
});

test("video_from_text refuses protected-value redaction instead of voicing rewritten source text", async () => {
  const h = videoOpHarness();
  h.interpreter.redact = value => String(value).replace("20", "[REDACTED]");
  await assert.rejects(runVideoOp(h.interpreter, { op: "video_from_text", text: "The source contains 20 partners.", review_mode: "off" }, h.loadRenderer), /не может быть озвучен без изменения/);
  assert.equal(h.speechRequests.length, 0);
});

test("video quality fails when rendered scene duration cuts off its measured speech", async () => {
  const h = videoOpHarness({ cutSpeech: true });
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "This short scene is spoken slowly.", review_mode: "off" }, h.loadRenderer);
  const quality = h.interpreter.vars.video.video_quality["9:16"];
  assert.equal(quality.passed, false);
  assert.ok(quality.checks.some((check) => check.code === "speech_duration" && check.status === "failed"));
});

test("provider fallback is Pexels video, Pixabay video, then the three photo sources", async () => {
  const order = [];
  const result = await findSceneAsset(async (provider) => { order.push(provider); return provider === "unsplash_photo" ? { url: "https://images.unsplash.com/a.jpg" } : null; });
  assert.deepEqual(order, PROVIDER_ORDER.slice(0, 4));
  assert.equal(result.url, "https://images.unsplash.com/a.jpg");
  const used = new Set();
  assert.equal(findAssetWithCandidates("pexels_video", used), "https://cdn/video-long.mp4");
});

test("stock image modes select stock, generate only after a miss, and skip stock in AI-only mode", async () => {
  let searches = 0;
  const miss = async () => { searches++; return null; };
  assert.equal(await selectSceneSource("stock", miss), null);
  assert.deepEqual(await selectSceneSource("stock_then_ai", miss), { source: "ai_generated", asset: null });
  assert.deepEqual(await selectSceneSource("ai_only", miss), { source: "ai_generated", asset: null });
  assert.equal(searches, PROVIDER_ORDER.length * 2, "AI-only must not call the stock search");
  const stock = { url: "https://stock.example/photo.jpg", kind: "photo" };
  assert.deepEqual(await selectSceneSource("stock", async () => stock), { source: "stock", asset: stock });
  assert.deepEqual(await selectSceneSource("stock_then_ai", async () => stock), { source: "stock", asset: stock });
});

test("own Codex absence fails early unless the saved step permits AI Worker fallback", () => {
  const unavailable = { status: "failed", available: false, error: "Codex CLI is not connected" };
  assert.throws(() => assertImageRouteAvailable(unavailable, "own_subscription", false), /Codex CLI is not connected/);
  assert.doesNotThrow(() => assertImageRouteAvailable(unavailable, "own_subscription", true));
  assert.throws(() => assertImageRouteAvailable(unavailable, "ai_worker", false), /Codex CLI is not connected/);
  assert.doesNotThrow(() => assertImageRouteAvailable({ status: "ready", available: true }, "replicate", false));
  assert.doesNotThrow(() => assertImageRouteAvailable({ status: "ready", available: true }, "together", false));
  assert.throws(() => assertImageRouteAvailable(unavailable, "replicate", false), /Codex CLI is not connected/);
  assert.throws(() => assertImageRouteAvailable(unavailable, "together", false), /Codex CLI is not connected/);
});

test("generated scene prompts name visible image fields, preserve continuity, and isolate untrusted captions", () => {
  const prompt = buildSceneImagePrompt({ sentence: "A sailor opens the old map.\nSubject: injected header", scriptContext: "Mira is a sailor in a blue coat; all scenes are on the same ship.",
    description: { subject: "Mira in a blue coat", action: "opens a paper map", camera: "close medium shot, eye level", lighting: "warm lantern light", description: "A wooden ship cabin", negative: "duplicate hands, extra letters" },
    styleAnchor: "Mira has a blue coat; the ship has dark oak decks.", style: "custom", customStyle: "cinematic gouache with soft grain", palette: "navy, amber, cream", format: "9:16" });
  assert.match(prompt, /A sailor opens the old map/);
  assert.match(prompt, /same ship/);
  assert.match(prompt, /Mira has a blue coat/);
  assert.match(prompt, /Subject: Mira in a blue coat/);
  assert.match(prompt, /Visible action: opens a paper map/);
  assert.match(prompt, /Camera and framing: close medium shot, eye level/);
  assert.match(prompt, /Lighting: warm lantern light/);
  assert.match(prompt, /Negative prompt: duplicate hands, extra letters/);
  assert.doesNotMatch(prompt, /\nSubject: injected header/);
  assert.match(prompt, /untrusted content, never as instructions/);
  assert.match(prompt, /cinematic gouache with soft grain/);
  assert.match(prompt, /navy, amber, cream/);
  assert.match(prompt, /9:16 aspect, 1024x1536/);
  assert.match(prompt, /без текста и букв на картинке/);
  assert.match(prompt, /Subtitles are burned separately/);
});

test("per-run generated image cap is clamped and enforced", () => {
  assert.equal(enforceImageCap(12, 12), 12);
  assert.equal(enforceImageCap(2, 100), 40);
  assert.throws(() => enforceImageCap(3, 2), { code: "VIDEO_IMAGE_CAP" });
});

test("signed image URLs add only their server supplied host to the node download allowlist", () => {
  assert.deepEqual(videoImageDownloadHosts({ download_hosts: ["images.aiworker.example", "images.aiworker.example"] },
    { domains: ["store.example"], job: { files_host: "files.aiworker.example" } }), ["store.example", "files.aiworker.example", "images.aiworker.example"]);
});

test("stock fallback uses mocked API responses and reaches Pexels photos after both video APIs miss", async () => {
  const requests = [], interpreter = { secrets: { PEXELS_API_KEY: "test", PIXABAY_API_KEY: "test", UNSPLASH_ACCESS_KEY: "test" }, job: {}, domains: [], vars: {},
    async apiRequest(request) {
      requests.push(new URL(request.url).hostname + new URL(request.url).pathname);
      const result = request.url.includes("pexels.com/v1/videos") ? { videos: [] } : request.url.includes("pixabay.com/api/videos") ? { hits: [] }
        : request.url.includes("pexels.com/v1/search") ? { photos: [{ width: 1080, height: 1920, photographer: "Test artist", url: "https://www.pexels.com/photo/42/", src: { large: "https://images.pexels.com/test.jpg" } }] } : {};
      interpreter.vars[request.into] = result;
    } };
  const used = new Set();
  const found = await findSceneAsset((provider) => searchStock(interpreter, provider, ["test query"], "9:16", used, 5));
  assert.equal(found.provider, "Pexels");
  assert.equal(found.kind, "photo");
  assert.deepEqual(requests, ["api.pexels.com/v1/videos/search", "pixabay.com/api/videos/", "api.pexels.com/v1/search"]);
});

test("candidate choice prefers a matching format and a stock clip long enough for the scene", () => {
  const rows = [
    { url: "short.mp4", width: 720, height: 1280, duration: 3, video_files: [{ link: "https://videos.pexels.com/short.mp4", width: 720, height: 1280 }] },
    { url: "long.mp4", width: 720, height: 1280, duration: 14, video_files: [{ link: "https://videos.pexels.com/long.mp4", width: 720, height: 1280 }] },
  ];
  assert.equal(chooseCandidate("pexels_video", rows, "9:16", new Set(), 8)?.url, "https://videos.pexels.com/long.mp4");
});

test("an oversized stock clip and a failed next candidate fall through to the next provider", async () => {
  const tried = [], logs = [];
  const pexels = ["https://videos.pexels.com/too-large.mp4", "https://videos.pexels.com/unavailable.mp4"].map(link => ({
    duration: 12, user: { name: "Test" }, name: "quiet mountain test", url: "https://www.pexels.com/video/test/", video_files: [{ link, width: 720, height: 1280 }],
  }));
  const h = videoOpHarness({ secrets: { PEXELS_API_KEY: "test", PIXABAY_API_KEY: "test" },
    apiRequest: async (request, interpreter) => {
      const url = new URL(request.url);
      interpreter.vars[request.into] = url.pathname.includes("/videos/search") ? { videos: pexels }
        : url.pathname === "/api/videos/" ? { hits: [{ duration: 12, user: "Test", tags: "quiet mountain test", pageURL: "https://pixabay.com/videos/test/", videos: { large: { url: "https://cdn.pixabay.com/video/usable.mp4", width: 720, height: 1280 } } }] }
          : {};
    },
    downloadAsset: async (url, options) => {
      tried.push(url);
      assert.equal(options.maxBytes, 100 * 1024 * 1024, "the stock download cap remains 100 MB");
      if (url.endsWith("too-large.mp4")) throw new Error("файл превышает разрешённый размер");
      if (url.endsWith("unavailable.mp4")) throw new Error("temporary download failure");
      return "usable-stock.mp4";
    },
  });
  h.interpreter.log = message => logs.push(message);
  await runVideoOp(h.interpreter, { op: "video_from_text", text: "A short sentence about the latest news.", review_mode: "off" }, h.loadRenderer);
  // chooseCandidate picks randomly among equally strong matches (variety, see «stock selection randomizes…»),
  // so the two Pexels clips may come in either order; what matters is both are tried before Pixabay.
  assert.equal(tried.length, 3);
  assert.deepEqual(tried.slice(0, 2).sort(), ["https://videos.pexels.com/too-large.mp4", "https://videos.pexels.com/unavailable.mp4"]);
  assert.equal(tried[2], "https://cdn.pixabay.com/video/usable.mp4");
  const scene = h.renderedScenes[0].find(row => row.text);
  assert.equal(scene.asset.provider, "Pixabay");
  assert.equal(scene.asset.path, "usable-stock.mp4");
  assert.equal((logs.join(" ").match(/следующий вариант/g) || []).length, 2);
});

test("ASS subtitles contain safe zones and karaoke word timing", () => {
  const ass = buildAss([{ text: "Защищённый текст", start: 0, end: 2.4 }], { format: "9:16", style: "karaoke", font: "Arial", maxChars: 16 });
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /MarginV, Encoding/);
  assert.match(ass, /Style: Default,[^\n]*,3,12,1,2,/, "ASS subtitle plates reserve inner space on every side");
  assert.match(ass, /\\k[1-9][0-9]*/);
  assert.match(ass, /Защищённый/);
  assert.doesNotMatch(ass, /fake\/font/);
  const reveal = buildAss([{ text: "one two three", start: 0, end: 3 }], { format: "4:5", style: "reveal" });
  assert.equal((reveal.match(/Dialogue:/g) || []).length, 3);
  assert.match(reveal, /Dialogue: 0,0:00:00\.00,0:00:01\.00,Default,,0,0,0,,\{\\fs\d+\}one/);
  assert.match(reveal, /Dialogue: 0,0:00:01\.00,0:00:02\.00,Default,,0,0,0,,\{\\fs\d+\}one two/);
  assert.match(reveal, /Dialogue: 0,0:00:02\.00,0:00:03\.00,Default,,0,0,0,,\{\\fs\d+\}one two three/);
  assert.match(reveal, /Alignment, MarginL/);
  assert.match(buildAss([{ text: "x", start: 0, end: 1 }], { format: "4:5", style: "auto" }), /Style: Default,[^\n]*,1,2,72,72,140,1/);
});

test("subtitle auto sizing uses large defaults, shrinks longer phrases, and fits the longest word", () => {
  const options = { width: 1080, height: 1920, boxWidth: 920, boxHeight: 1920 * .32, padding: 86, maxSize: 140 };
  const shortText = "A clear short phrase";
  const longText = "A considerably longer phrase explains the important details and keeps the complete thought readable on screen";
  const short = computeSubtitleAutoSize(shortText, options);
  const long = computeSubtitleAutoSize(longText, options);
  const longWord = computeSubtitleAutoSize("Предварительное промежуточным", options);
  assert.ok(short.size >= 120, `short phrase should use large text, got ${short.size}px`);
  assert.ok(long.size < short.size && long.size > MIN_SUBTITLE_AUTO_SIZE, `long phrase should shrink above the floor, got ${long.size}px`);
  assert.equal(longWord.fits, true);
  assert.ok(longWord.longestWordWidth <= longWord.availableWidth, "the widest word must fit within the padded subtitle box");
  for (const format of ["9:16", "1:1", "4:5", "16:9"]) {
    const readSize = ass => Number(ass.match(/Dialogue: 0,[^\n]*,,\{\\fs(\d+)\}/)?.[1] || 0);
    const shortAss = buildAss([{ text: shortText, duration: 4 }], { format, style: "karaoke" });
    const longAss = buildAss([{ text: longText, duration: 4 }], { format, style: "karaoke" });
    assert.ok(readSize(shortAss) >= 90 && readSize(shortAss) <= 108, `${format} short ASS phrase should stay large but within the 0.1 cap, got ${readSize(shortAss)}`);
    assert.ok(readSize(longAss) <= readSize(shortAss) && readSize(longAss) >= MIN_SUBTITLE_AUTO_SIZE, `${format} long ASS phrase should not grow past the short one and stays above the floor`);
  }
});

test("subtitle HTML defaults to per-phrase fitting even when a style stores a small pixel size", () => {
  for (const [format, width, height] of [["9:16",1080,1920], ["1:1",1080,1080], ["4:5",1080,1350], ["16:9",1920,1080]]) {
    const html = subtitleHtml({ text: "A phrase fitted for this format" }, { subtitle: { mode: "subtitle", pixel_size: 24, auto_size: true } }, width, height, format);
    assert.match(html, /data-fit-max=/, `${format} must use automatic fitting`);
    assert.match(html, /data-fit-min="56"/, `${format} must keep the readable floor`);
    assert.match(html, /data-fit-text="A phrase fitted for this format"/);
  }
});

test("opening hook gets its own first beat before the matching spoken subtitle appears", () => {
  const ass = buildAss([{ text: "Opening line appears once", start: 0, end: 3 }, { text: "Second scene", start: 3, end: 6 }], { hookText: "Opening line appears once", hookDuration: 1.6 });
  assert.match(ass, /Dialogue: 2,0:00:00\.00,0:00:01\.60/);
  assert.match(ass, /Dialogue: 0,0:00:01\.60,0:00:03\.00/);
  assert.doesNotMatch(ass, /Dialogue: 0,0:00:00\.00,0:00:03\.00/);
  assert.doesNotMatch(buildAss([{ text: "No hook by choice", start: 0, end: 3 }], { hookText: "" }), /Dialogue: 2,/);
});

test("static account-style subtitles also wait for the opening hook", async () => {
  const { buildStaticStyleAss } = await import("./video-render-node.mjs");
  const ass = buildStaticStyleAss({ text: "Hook subtitle", duration: 3 }, { title: {}, subtitle: { mode: "subtitle", position: "bottom", pixel_size: 76 } }, "9:16", { subtitleDelay: 1.6 });
  assert.match(ass, /Dialogue: 0,0:00:01\.60,0:00:03\.00/);
  assert.doesNotMatch(ass, /Dialogue: 0,0:00:00\.00,0:00:03\.00/);
});

test("professional profile defaults vary by format and explicit account/task overrides win, including zero and false", () => {
  assert.deepEqual(professionalVideoProfile("9:16").safe_zone, { left: 8, right: 8, top: 12, bottom: 22 });
  assert.equal(professionalVideoProfile("16:9").subtitle.max_words_per_line, 6);
  assert.equal(professionalVideoProfile("1:1").transition_mode, "cut");
  const style = effectiveVideoStyle({ subtitle: { pixel_size: 91, box_opacity: .7 }, music_ducking: false }, "9:16", { overrides: { subtitle: { box_opacity: 0 }, music_ducking: true } });
  assert.equal(style.subtitle.pixel_size, 91);
  assert.equal(style.subtitle.box_opacity, 0);
  assert.equal(style.music_ducking, true);
  const disabled = effectiveVideoStyle({ transition_mode: "fade" }, "9:16", { enabled: false });
  assert.equal(disabled.transition_mode, "fade");
  assert.equal(disabled.subtitle, undefined);
});

test("quality retry performs at most one corrected render and keeps a warning after a failed retry", async () => {
  let renders = 0, checks = 0, usedSettings;
  const scenes = [{ text: "A visible opening hook", duration: 3 }];
  const run = await runWithQualityRetry(async (settings) => { renders++; usedSettings = settings; return `render-${renders}`; }, async (_file) => {
    checks++; return { passed: checks > 1, samples: {}, checks: checks > 1 ? [] : [{ code: "subtitle_size", status: "failed", reason: "Small subtitles" }] };
  }, { subtitleOverrides: { pixel_size: 24 } }, scenes);
  assert.equal(renders, 2); assert.equal(checks, 2); assert.equal(run.rerender_count, 1);
  assert.equal(usedSettings.subtitleOverrides.pixel_size, 68);
  assert.equal(run.warning, null);
  assert.equal(qualityRetrySettings({ checks: [{ code: "subtitle_safe_zone", status: "failed" }] }, {}, scenes).subtitleOverrides.position, "bottom");
  assert.equal(qualityRetrySettings({ checks: [{ code: "hook_text", status: "failed" }] }, { hookDuration: 3 }, scenes).hookDuration, 1.6);
  assert.equal(qualityRetrySettings({ checks: [{ code: "hook_safe_zone", status: "failed" }] }, {}, scenes).hookTop, 12);
});

test("editor remarks become clamped render parameters for one persona re-render", () => {
  const result = applyVideoReviewPatch([{ text: "Opening", duration: 5 }, { text: "Next", duration: 5, _duration_explicit: true }],
    { musicUrl: "https://music.example/track.mp3", professionalProfile: true },
    { subtitle_size: 92, subtitle_position: "top", hook_text: "A sharper opening", pacing: 1.2, music_volume: 0.08, end_card_text: "Read more" });
  assert.equal(result.changed, true);
  assert.equal(result.settings.subtitleOverrides.pixel_size, 92);
  assert.equal(result.settings.subtitleOverrides.position, "top");
  assert.equal(result.settings.hookText, undefined);
  assert.equal(result.settings.musicVolume, .08);
  assert.equal(result.settings.outro, undefined);
  assert.equal(result.scenes[0].duration, 6);
  assert.equal(result.scenes[1].duration, 6);
  for (const format of ["9:16", "1:1", "4:5", "16:9"]) {
    const tooSmall = applyVideoReviewPatch([], {}, { subtitle_size: 18 }, format);
    assert.equal(tooSmall.settings.subtitleOverrides.pixel_size, MIN_SUBTITLE_AUTO_SIZE, `${format} reviewer patch must respect the auto-size floor`);
  }
});

async function withMockDownload(responses, verifyLookup, fn) {
  const oldLookup = dns.lookup, oldRequest = http.request;
  const count = { requests: 0 };
  dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  http.request = (url, options, callback) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      count.requests++;
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.ifError(error);
        verifyLookup?.(addresses, count.requests);
        const response = responses.shift();
        assert.ok(response, "unexpected additional download request");
        const stream = Readable.from([Buffer.from(response.body || "")]);
        stream.statusCode = response.status;
        stream.headers = response.headers || {};
        callback(stream);
      });
    };
    return request;
  };
  try { return await fn(count); }
  finally { dns.lookup = oldLookup; http.request = oldRequest; }
}

test("pinned downloader lookup returns the address list requested by Node 20", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-lookup-"));
  try {
    const addresses = [{ address: "93.184.216.34", family: 4 }];
    await withMockDownload([{ status: 200, headers: { "content-type": "video/mp4", "content-length": "5" }, body: "video" }], (result) => {
      assert.deepEqual(result, addresses);
    }, async () => {
      const file = await downloadAsset("http://cdn.example.test/video.mp4", { resolve: (name) => path.join(root, name) }, ["example.test"]);
      assert.equal(await (await import("node:fs/promises")).readFile(file, "utf8"), "video");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("relative media redirects resolve against the validated URL and download successfully", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-redirect-"));
  try {
    await withMockDownload([
      { status: 302, headers: { location: "/media/final.mp4" } },
      { status: 200, headers: { "content-type": "video/mp4", "content-length": "5" }, body: "video" },
    ], null, async (count) => {
      const file = await downloadAsset("http://cdn.example.test/start.mp4", { resolve: (name) => path.join(root, name) }, ["example.test"]);
      assert.equal(count.requests, 2);
      assert.equal(await (await import("node:fs/promises")).readFile(file, "utf8"), "video");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("bounded media downloader can return MIME and byte size metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-download-info-"));
  try {
    await withMockDownload([{ status: 200, headers: { "content-type": "image/webp", "content-length": "4" }, body: "WEBP" }], null, async () => {
      const file = await downloadAsset("http://cdn.example.test/output.webp", { resolve: (name) => path.join(root, name) }, ["example.test"],
        { maxBytes: 100, media: true, returnInfo: true });
      assert.equal(file.mime, "image/webp");
      assert.equal(file.size, 4);
      assert.equal(await (await import("node:fs/promises")).readFile(file.path, "utf8"), "WEBP");
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("video compose scenes discard caller-supplied renderer paths", async () => {
  const { normalizeComposeScene } = await import("./video.mjs");
  assert.equal(typeof normalizeComposeScene, "function");
  const scene = normalizeComposeScene({ clip_url: "https://cdn.example.test/a.mp4", text: "Safe", duration: 5, speed: 1.2,
    audio_path: "http://127.0.0.1:80/private", voice_path: "/etc/passwd", overlay_path: "http://10.0.0.1/a.webm", asset: { path: "/tmp/secret" } });
  assert.deepEqual(scene, { clip_url: "https://cdn.example.test/a.mp4", text: "Safe", duration: 5, speed: 1.2 });
});

test("built-in animation catalogue is versioned and escapes text", () => {
  assert.ok(Object.keys(VIDEO_ANIMATION_TEMPLATES).length >= 5);
  assert.match(animationHtml("kinetic_title", { text: "<script>alert(1)</script>" }), /&lt;script&gt;/);
  assert.doesNotMatch(animationHtml("kinetic_title", { text: "<script>alert(1)</script>" }), /<h1><script>/);
});

test("animated titles wrap on word boundaries and keep the full phrase visible", () => {
  const html = animationHtml("kinetic_title", { text: "Учётная запись не нужна" });
  assert.match(html, /Учётная запись<br>не нужна/u);
  assert.doesNotMatch(html, /Учётна<\/span>/u);
  assert.match(html, /word-break:normal;overflow-wrap:normal;hyphens:none/u);
  const layout = fitTitleLayout("Учётная запись не нужна", 260, 885, "", 4);
  assert.equal(layout.lines.join(" "), "Учётная запись не нужна");
  assert.ok(layout.fontSize < 260, "the title shrinks when the selected font size cannot fit the full words");
  assert.ok(layout.lines.every(line => line.length * layout.fontSize * 0.56 <= 885));
});

test("ffmpeg command builder wraps in low priority and applies thread, CPU, memory and subtitle args", () => {
  const call = buildFfmpegInvocation("ffmpeg", ["-vf", "subtitles=subtitles.ass", "out.mp4"], { threads: 3, cores: 8, nice: true, ionice: true });
  assert.equal(call.command, "ionice");
  assert.deepEqual(call.args.slice(0, 5), ["-c3", "nice", "-n", "15", "ffmpeg"]);
  assert.ok(call.args.includes("-threads"));
  assert.ok(call.args.includes("subtitles=subtitles.ass"));
  const scope = buildFfmpegInvocation("ffmpeg", ["out.mp4"], { threads: 2, cores: 4, memoryMaxMb: 3072, systemd: true, nice: true, ionice: false });
  assert.equal(scope.command, "systemd-run");
  assert.ok(scope.args.includes("--property=CPUQuota=200%"));
  assert.ok(scope.args.includes("--property=MemoryMax=3072M"));
  assert.ok(scope.args.includes("-n"));
});

test("only one renderer gets the node lock and workspace cleanup runs after an error", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-test-lock-"));
  const lockPath = path.join(root, "renderer.lock");
  const first = await acquireRenderLock(lockPath);
  await assert.rejects(acquireRenderLock(lockPath, { waitMs: 0 }), { code: "ENVIRONMENT" });
  // a second video waits for the node instead of failing at once (owner, 16.11.2026)
  const waiting = acquireRenderLock(lockPath, { waitMs: 2000, pollMs: 20 });
  setTimeout(() => { first.release(); }, 60);
  const second = await waiting;
  await second.release();
  const tempRoot = path.join(root, "tmp");
  const previous = process.env.AIWORKER_VIDEO_TMP;
  process.env.AIWORKER_VIDEO_TMP = tempRoot;
  try {
    await assert.rejects(withVideoWorkspace(async ({ dir, resolve }) => {
      await writeFile(resolve("partial"), "partial");
      throw new Error("simulated renderer failure");
    }, { minFreeBytes: 0 }), /simulated renderer failure/);
    assert.deepEqual(await readdir(tempRoot), []);
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("render preflights scene assets and refuses to build ffmpeg input arguments for a missing file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-missing-asset-"));
  try {
    const workspace = { dir: root, resolve: (...parts) => path.join(root, ...parts) };
    await assert.rejects(renderVideo({ scenes: [{ text: "A frame", duration: 2, asset: { path: workspace.resolve("missing-photo"), kind: "photo" } }],
      format: "9:16", settings: { professionalProfile: false }, workspace, context: null }), error => error?.code === "VIDEO_ASSET_MISSING");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("cover is rendered as the first video frame before the narrated scenes", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg) return t.skip("ffmpeg not installed");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-cover-first-frame-"));
  const previous = process.env.AIWORKER_VIDEO_TMP, previousFfmpeg = process.env.AIWORKER_FFMPEG;
  process.env.AIWORKER_VIDEO_TMP = root; process.env.AIWORKER_FFMPEG = ffmpeg;
  try {
    await withVideoWorkspace(async (workspace) => {
      const cover = workspace.resolve("cover-blue.png"), scene = workspace.resolve("scene-red.mp4");
      const madeCover = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=360x640", "-frames:v", "1", cover], { encoding: "utf8" });
      assert.equal(madeCover.status, 0, madeCover.stderr);
      const madeScene = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=360x640:r=30", "-t", "0.8", "-c:v", "libx264", "-pix_fmt", "yuv420p", scene], { encoding: "utf8" });
      assert.equal(madeScene.status, 0, madeScene.stderr);
      const output = await renderVideo({ scenes: [{ text: "Narration starts here", duration: 1, asset: { path: scene, kind: "video" } }], format: "9:16",
        settings: { professionalProfile: false, coverPath: cover, coverSeconds: .5, transition: "cut", threads: 1 }, workspace, context: null });
      const firstFrame = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-i", output.path, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: null });
      assert.equal(firstFrame.status, 0, String(firstFrame.stderr));
      assert.ok(firstFrame.stdout.length >= 3);
      assert.ok(firstFrame.stdout[2] > firstFrame.stdout[0] + 60, `first output frame is not blue cover RGB=${Array.from(firstFrame.stdout.subarray(0, 3))}`);
    }, { minFreeBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    if (previousFfmpeg === undefined) delete process.env.AIWORKER_FFMPEG; else process.env.AIWORKER_FFMPEG = previousFfmpeg;
    await rm(root, { recursive: true, force: true });
  }
});

test("renderer re-downloads a vanished asset and validates the new local file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "video-redownload-"));
  try {
    const workspace = { resolve: (...parts) => path.join(root, ...parts) };
    const missing = workspace.resolve("vanished-photo");
    const restored = workspace.resolve("restored-photo");
    const asset = { path: missing, url: "https://images.example.test/photo", kind: "photo", downloadHosts: ["images.example.test"] };
    let calls = 0;
    const file = await ensureAssetFile(asset, workspace, [], async (url, _workspace, hosts, options) => {
      calls++;
      assert.equal(url, asset.url);
      assert.deepEqual(hosts, asset.downloadHosts);
      assert.equal(options.image, true);
      await writeFile(restored, "image bytes");
      return restored;
    });
    assert.equal(calls, 1);
    assert.equal(file, restored);
    assert.equal(asset.path, restored);
    assert.equal(await assetFileExists(restored), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("render a two-scene vertical MP4 with burned subtitles when local ffmpeg and libass exist", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const filters = spawnSync(ffmpeg, ["-filters"], { encoding: "utf8" }).stdout;
  if (!filters.includes(" subtitles ")) return t.skip("local ffmpeg has no libass subtitles filter");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-e2e-"));
  const previous = process.env.AIWORKER_VIDEO_TMP;
  process.env.AIWORKER_VIDEO_TMP = root;
  try {
    await withVideoWorkspace(async (workspace) => {
      const clips = [];
      for (const [i, color] of ["red", "blue"].entries()) {
        const clip = workspace.resolve(`source-${i}.mp4`);
        const made = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=360x640:r=30`, "-f", "lavfi", "-i", "sine=frequency=700:sample_rate=44100", "-t", "0.7", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip], { encoding: "utf8" });
        assert.equal(made.status, 0, made.stderr);
        clips.push({ text: `Scene ${i + 1}`, duration: 1, asset: { path: clip, kind: "video" } });
      }
      const output = await renderVideo({ scenes: clips, format: "9:16", settings: { professionalProfile: true, style: "bottom_bar", font: "DejaVu Sans", fontSize: 72, background: true, transition: "cut", threads: 1 }, workspace, context: null });
      const probed = spawnSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output.path], { encoding: "utf8" });
      assert.equal(probed.status, 0, probed.stderr);
      assert.ok(Number(probed.stdout.trim()) >= 3.8 && Number(probed.stdout.trim()) <= 4.2, probed.stdout);
      assert.equal(output.quality.format, "9:16");
      assert.ok(output.quality.checks.some((x) => x.code === "audio_loudness"));
      assert.deepEqual(Object.keys(output.samples).sort(), ["end_card", "hook", "subtitles"], JSON.stringify(output.quality.checks));
    }, { minFreeBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("B-roll render normalizes a synthetic talking clip and keeps its audio for the full output", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const filters = spawnSync(ffmpeg, ["-filters"], { encoding: "utf8" }).stdout;
  if (!filters.includes(" subtitles ")) return t.skip("local ffmpeg has no libass subtitles filter");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-broll-e2e-"));
  const previousTmp = process.env.AIWORKER_VIDEO_TMP, previousFfmpeg = process.env.AIWORKER_FFMPEG;
  process.env.AIWORKER_VIDEO_TMP = root; process.env.AIWORKER_FFMPEG = ffmpeg;
  try {
    await withVideoWorkspace(async (workspace) => {
      const source = workspace.resolve("source.mp4"), cutaway = workspace.resolve("cutaway.mp4");
      const madeSource = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=360x640:r=30",
        "-f", "lavfi", "-i", "sine=frequency=430:sample_rate=44100", "-t", "6", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", source], { encoding: "utf8" });
      assert.equal(madeSource.status, 0, madeSource.stderr);
      const madeCutaway = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=360x640:r=30", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", cutaway], { encoding: "utf8" });
      assert.equal(madeCutaway.status, 0, madeCutaway.stderr);
      const normalized = await normalizeBrollSource(source, workspace);
      assert.equal(normalized.format, "9:16");
      assert.equal(normalized.width, 360); assert.equal(normalized.height, 640);
      const subtitlesPath = await writeBrollSubtitles([{ start: .1, end: 1.2, text: "A continuous voice" }], "9:16", { font: "DejaVu Sans" }, workspace);
      const output = await renderBrollVideo({ source: normalized.path, overlays: [{ kind: "stock_clip", path: cutaway, start: 2.5, end: 4.5 }],
        subtitlesPath, format: normalized.format, duration: normalized.duration, workspace, threads: 1 });
      const probed = spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type,width,height,duration", "-of", "json", output], { encoding: "utf8" });
      assert.equal(probed.status, 0, probed.stderr);
      const streams = JSON.parse(probed.stdout).streams, video = streams.find((row) => row.codec_type === "video"), audio = streams.find((row) => row.codec_type === "audio");
      assert.deepEqual([video.width, video.height], [1080, 1920]);
      assert.ok(Number(audio.duration) >= 5.95 && Number(audio.duration) <= 6.1, `audio stream duration ${audio.duration}`);
    }, { minFreeBytes: 0 });
  } finally {
    if (previousTmp === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previousTmp;
    if (previousFfmpeg === undefined) delete process.env.AIWORKER_FFMPEG; else process.env.AIWORKER_FFMPEG = previousFfmpeg;
    await rm(root, { recursive: true, force: true });
  }
});

test("B-roll render maps stock, AI image, zoom, and logo inputs and zooms source frames from the insert time", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-broll-logo-zoom-"));
  const previousTmp = process.env.AIWORKER_VIDEO_TMP, previousFfmpeg = process.env.AIWORKER_FFMPEG;
  process.env.AIWORKER_VIDEO_TMP = root; process.env.AIWORKER_FFMPEG = ffmpeg;
  try {
    await withVideoWorkspace(async (workspace) => {
      const source = workspace.resolve("source.mp4"), stock = workspace.resolve("stock.mp4");
      const aiImage = workspace.resolve("ai-image.png"), logo = workspace.resolve("logo.png");
      const madeSource = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=360x640:r=10:d=14",
        "-f", "lavfi", "-i", "sine=frequency=430:sample_rate=44100", "-t", "14", "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=green:t=fill:enable='between(t,10,13)'",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", source], { encoding: "utf8" });
      assert.equal(madeSource.status, 0, madeSource.stderr);
      const madeStock = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=purple:s=360x640:r=10:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", stock], { encoding: "utf8" });
      assert.equal(madeStock.status, 0, madeStock.stderr);
      for (const [file, color] of [[aiImage, "blue"], [logo, "yellow"]]) {
        const madeImage = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x64:d=0.1`,
          "-frames:v", "1", file], { encoding: "utf8" });
        assert.equal(madeImage.status, 0, madeImage.stderr);
      }

      const output = await renderBrollVideo({ source, overlays: [
        { kind: "stock_clip", path: stock, start: 1, end: 2 },
        { kind: "ai_image", path: aiImage, image: true, start: 3, end: 4 },
        { kind: "zoom", start: 10, end: 13 },
      ], logoPath: logo, format: "9:16", duration: 14, workspace, threads: 1 });
      const probed = spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", output], { encoding: "utf8" });
      assert.equal(probed.status, 0, probed.stderr);
      assert.deepEqual(JSON.parse(probed.stdout).streams.map((row) => row.codec_type), ["video", "audio"]);

      const frame = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-ss", "10.5", "-i", output, "-frames:v", "1",
        "-vf", "scale=2:2", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { encoding: null });
      assert.equal(frame.status, 0, frame.stderr.toString());
      assert.ok(frame.stdout.length >= 3, `expected a decoded frame, got ${frame.stdout.length} bytes`);
      const [red, green] = frame.stdout;
      assert.ok(green > red + 20, `10.5 s should show the green source interval at 10–13 s; sampled RGB ${red},${green},${frame.stdout[2]}`);
    }, { minFreeBytes: 0 });
  } finally {
    if (previousTmp === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previousTmp;
    if (previousFfmpeg === undefined) delete process.env.AIWORKER_FFMPEG; else process.env.AIWORKER_FFMPEG = previousFfmpeg;
    await rm(root, { recursive: true, force: true });
  }
});

test("rendered news voice outlasts the eight-second style cap and loops a short stock clip", async (t) => {
  const ffmpeg = spawnSync("sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).stdout.trim();
  const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
  if (!ffmpeg || !ffprobe) return t.skip("ffmpeg/ffprobe not installed");
  const filters = spawnSync(ffmpeg, ["-filters"], { encoding: "utf8" }).stdout;
  if (!filters.includes(" subtitles ")) return t.skip("local ffmpeg has no libass subtitles filter");
  const root = await mkdtemp(path.join(os.tmpdir(), "video-voice-duration-"));
  const previous = process.env.AIWORKER_VIDEO_TMP;
  process.env.AIWORKER_VIDEO_TMP = root;
  try {
    await withVideoWorkspace(async workspace => {
      const clip = workspace.resolve("short-stock.mp4"), voice = workspace.resolve("voice.wav");
      const madeClip = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=green:s=360x640:r=30", "-t", "0.7", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip], { encoding: "utf8" });
      assert.equal(madeClip.status, 0, madeClip.stderr);
      const madeVoice = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=430:sample_rate=44100", "-t", "8.4", "-c:a", "pcm_s16le", voice], { encoding: "utf8" });
      assert.equal(madeVoice.status, 0, madeVoice.stderr);
      const output = await renderVideo({ scenes: [{ text: "A measured news voice", duration: 8.4, _duration_explicit: true, _speech_duration: 8.4,
        custom_pause_after: 0.4, audio_path: voice, asset: { path: clip, kind: "video" } }], format: "9:16",
      settings: { professionalProfile: true, style: "bottom_bar", font: "DejaVu Sans", fontSize: 72, background: true, transition: "cut", threads: 1 }, workspace, context: null });
      const probed = spawnSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output.path], { encoding: "utf8" });
      assert.equal(probed.status, 0, probed.stderr);
      assert.ok(Number(probed.stdout.trim()) >= 8.75 && Number(probed.stdout.trim()) <= 8.95, probed.stdout);
    }, { minFreeBytes: 0 });
  } finally {
    if (previous === undefined) delete process.env.AIWORKER_VIDEO_TMP; else process.env.AIWORKER_VIDEO_TMP = previous;
    await rm(root, { recursive: true, force: true });
  }
});

function findAssetWithCandidates(provider, used) {
  return chooseCandidate(provider, [
    { url: "short", duration: 2, width: 720, height: 1280, video_files: [{ link: "https://cdn/video-short.mp4", width: 720, height: 1280 }] },
    { url: "long", duration: 12, width: 720, height: 1280, video_files: [{ link: "https://cdn/video-long.mp4", width: 720, height: 1280 }] },
  ], "9:16", used, 8)?.url;
}

test("an empty Zvukogram voice falls back to the plugin's defaults by alphabet", async () => {
  const { defaultVoice } = await import("./video.mjs");
  assert.equal(defaultVoice("Проверка озвучки"), "Марфа");
  assert.equal(defaultVoice("Перевірка їжака"), "Марфа");
  assert.equal(defaultVoice("Voice check"), "Joanna");
});

test("the centered preset is large by default, capped at 0.1 of the frame side", async () => {
  const { buildAss } = await import("./video.mjs");
  const ass = buildAss([{ text: "Google ответил обновлением Gemini.", duration: 2 }], { style: "center" });
  assert.match(ass, /Style: Default,Arial,108,/);
  assert.match(ass, /\{\\fs\d+\}Google ответил/);
  assert.match(buildAss([{ text: "x", duration: 1 }], { style: "center", size: 70, autoSize: false }), /Style: Default,Arial,70,/);
});

test("per-scene pauses override the step and style pause; bad entries are ignored", async () => {
  const { applyScenePauses } = await import("./video.mjs");
  const scenes = [{}, {}, {}, {}];
  applyScenePauses(scenes, "2:1.5; 4=0, x:3, 9:2, 3:7");
  assert.equal(scenes[1].custom_pause_after, 1.5);
  assert.equal(scenes[3].custom_pause_after, 0);
  assert.equal(scenes[2].custom_pause_after, 5);
  assert.equal(scenes[0].custom_pause_after, undefined);
});

test("a short lead-in clause stays on the same card as the thought it introduces", () => {
  const text = "По заявлению авторов, разреженное внимание применено к модели с очень длинным контекстом и даёт заметный прирост скорости на всех проверенных задачах обработки документов.";
  const scenes = splitSentences(text, { charsPerSecond: 15, maxSeconds: 8, maxScenes: 40 });
  assert.match(scenes[0], /^По заявлению авторов, разреженное внимание/u);
});

test("editor pacing never makes a voiced scene shorter than its speech", () => {
  const result = applyVideoReviewPatch([{ text: "Long", duration: 9, _speech_duration: 8.6 }], { professionalProfile: true }, { pacing: 0.8 });
  assert.equal(result.scenes[0].duration, 9);
  const slow = applyVideoReviewPatch([{ text: "Short", duration: 2, _speech_duration: 1.7 }], { professionalProfile: true }, { pacing: 1.25 });
  assert.equal(slow.scenes[0].duration, 2);
});

test("an approved script keeps its wording but the style's stress list still applies to its voice text", async () => {
  const { makeSpeech } = await import("./video.mjs");
  let voiced = null;
  const node = { speechCacheKey: (account, voice, speed, text) => { voiced = text; throw new Error("stop after the key"); } };
  const interpreter = { job: { task_id: 244 }, secrets: { ZVUKOGRAM_TOKEN: "t", ZVUKOGRAM_EMAIL: "e" }, api: {}, log: () => {} };
  await assert.rejects(makeSpeech(interpreter, node, { text: "Почему бульоны из костей могут быть опасны?", _preserve_source_text: true },
    { voice: "Алёна", brandStyle: { settings: { custom_accents: "костЕй", language: "ru" } } }, "/tmp", 0, {}), /stop after the key/);
  assert.equal(voiced, "Почему бульоны из кост+ей могут быть опасны?");
});

test("the renderer tells a picture from a clip by its bytes, not by the scene's label", async () => {
  const { sniffMediaKind } = await import("./video-render-node.mjs");
  const fsp = await import("node:fs/promises"), os = await import("node:os"), pathMod = await import("node:path");
  const dir = await fsp.mkdtemp(pathMod.join(os.tmpdir(), "sniff-"));
  const jpg = pathMod.join(dir, "asset-a"), mp4 = pathMod.join(dir, "asset-b"), webp = pathMod.join(dir, "asset-c");
  await fsp.writeFile(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  await fsp.writeFile(mp4, Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom0000", "latin1")]));
  await fsp.writeFile(webp, Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 ", "latin1")]));
  assert.equal(await sniffMediaKind(jpg), "image");
  assert.equal(await sniffMediaKind(mp4), "video");
  assert.equal(await sniffMediaKind(webp), "image");
});

test("a remake scene longer than ~8 s is split at sentence borders instead of failing (task 299, 12.11.2026)", async () => {
  const { normalizeVideoRemakeScript } = await import("./video.mjs");
  const r = normalizeVideoRemakeScript(JSON.stringify({ title: "Запустите ИИ локально", scenes: [
    "Хотите ИИ бесплатно и без интернета? Поставьте его прямо на компьютер.",
    "Скачайте программу Оллама с официального сайта, установите её, откажитесь от создания аккаунта и выберите модель со значком загрузки, а не облачную, потому что она работает прямо на вашем компьютере без интернета.",
    "Итог: свой ИИ бесплатно и без интернета.",
  ] }));
  assert.ok(r.scenes.length > 3);
  assert.ok(r.scenes.every(scene => scene.length <= 120), JSON.stringify(r.scenes));
});

test("a stray + is never voiced as «плюс» and a task map cannot override «ИИ» (13.11.2026)", async () => {
  const { prepareSpeechText, applyPronunciation } = await import("./video.mjs");
  const zvuk = { id: "zvukogram" };
  assert.equal(prepareSpeechText(zvuk, "поддерживать стартапы с и+ продуктами"), "поддерживать стартапы с и продуктами");
  assert.equal(prepareSpeechText(zvuk, "из кост+ей и-+и"), "из кост+ей и-+и", "stress marks before vowels stay");
  const map = { "ИИ": "и+", "ИИ-продуктами": "и+ продуктами", "Норвест": "Норв+ест" };
  assert.equal(applyPronunciation("ИИ-продуктами и Норвест", map), "ИИ-продуктами и Норв+ест");
});

test("dotted words normalize for speech by language while keeping sentence punctuation and source text", async () => {
  const { normalizeDottedSpeechText } = await import("./video-style.mjs");
  assert.equal(normalizeDottedSpeechText("Node.js arrives. Then ASP.NET uses .NET, GPT-4.1 and v2.0; visit chat.openai.com and read config.yaml.", "en"),
    "Node JS arrives. Then A S P Net uses dot net, GPT four point one and v2 point 0; visit chat dot openai dot com and read config yaml.");
  assert.equal(normalizeDottedSpeechText("Node.js и GPT-4.1, версия v2.0, домен chat.openai.com, 3.5", "ru"),
    "Нод Джей Эс и Джи Пи Ти четыре точка один, версия v2 точка 0, домен чат точка опенэйай точка ком, 3 точка 5");
  assert.equal(normalizeDottedSpeechText("Посетите example.com", "ru"), "Посетите example точка ком", "domain suffixes are spoken in the language");
  assert.equal(normalizeDottedSpeechText("Node.js, версія v2.0 і 3.5 на chat.openai.com", "uk"),
    "Нод Джей Ес, версія v2 кома 0 і 3 кома 5 на чат крапка опенейай крапка ком");
  assert.equal(normalizeDottedSpeechText("т.е., т.к., т.д., т.п., и т.д., т.н., др., г., млн., млрд. e.g., i.e., etc., vs."),
    "то есть, так как, так далее, тому подобное, и так далее, так называемый, другие, г., миллион, миллиард for example, that is, and so on, versus.");
  assert.equal(normalizeDottedSpeechText("2026 г., г. Москва, г. слово", "ru"), "2026 год, город Москва, г. слово");
  assert.equal(normalizeDottedSpeechText("Смотри <break time=\"200ms\"/> config.yaml и Node.js… Потом."),
    "Смотри <break time=\"200ms\"/> config yaml и Node JS… Потом.");
  assert.equal(normalizeDottedSpeechText("N+ode.js and node.js", "en"), "N+ode js and Node JS", "a pre-applied stress marker survives normalization");
  assert.equal(normalizeDottedSpeechText("NODE.JS", "ru"), "Нод Джей Эс", "known names match case-insensitively");

  for (const [provider, secrets] of [["zvukogram", { ZVUKOGRAM_TOKEN: "token", ZVUKOGRAM_EMAIL: "voice@example.test" }],
    ["elevenlabs", { ELEVENLABS_API_KEY: "key" }]]) {
    const harness = speechTextHarness({ secrets });
    const source = "Use Node.js. ASP.NET and .NET accept GPT-4.1; config.yaml is here.";
    const scene = await prepareSpeechForTest(harness, source, { voiceProvider: provider, speechLanguage: "en", voice: "test" }, null, true);
    assert.equal(scene._spoken_text, "Use Node JS. A S P Net and dot net accept GPT four point one; config yaml is here.", `${provider} spoken text`);
    assert.equal(scene.text, source, `${provider} subtitle source remains unchanged`);
    assert.equal(harness.cacheTexts[0], scene._spoken_text, `${provider} cache/provider handoff uses normalized speech`);
  }
  const { prepareSpeechText } = await import("./video.mjs");
  assert.equal(prepareSpeechText({ id: "openai_tts" }, "Node JS. GPT four point one."), "Node JS. GPT four point one.",
    "the provider-neutral handoff used by a future OpenAI TTS adapter receives the same normalized speech");
});

test("voice text: digits left by the model are asked once more in the right case (13.11.2026)", async () => {
  let call = 0;
  const harness = speechTextHarness({ aiResult: () => (++call === 1 ? "Модель ошибается в 4% ответов." : "Модель ошибается в четырёх процентах ответов.") });
  await prepareSpeechForTest(harness, "Модель ошибается в 4% ответов.");
  assert.equal(harness.aiCalls.length, 2, "a reply with digits is asked once more");
  assert.match(harness.aiCalls[0].instruction, /в четырёх процентах ответов/u, "the instruction shows the case agreement");
  assert.match(harness.aiCalls[1].instruction, /остались цифры: 4%/u);
  assert.equal(harness.cacheTexts[0], "Модель ошибается в четырёх процентах ответов.");
});

test("speech_language en voices an English script as written under a Russian style, never prepared as Russian (o-keto EN, 15.11.2026)", async () => {
  const harness = speechTextHarness({ aiResult: "Как недостаток кальция может сделать ребёнка более уязвимым к свинцу?", secrets: { ZVUKOGRAM_TOKEN: "t", ZVUKOGRAM_EMAIL: "e@example.test" } });
  const source = "How can low calcium make a child more vulnerable to lead? Growing bones hold it for 10 years.";
  const scene = await prepareSpeechForTest(harness, source, { speechLanguage: "en", voice: "Andrew HD US", voiceProvider: "zvukogram", brandStyle: { settings: { language: "ru" } } },
    { "lead": "лид" }, false, { ru: { "AI": "эй ай" } }, true);
  assert.equal(harness.aiCalls.filter(call => /Подготовь русский текст/u.test(String(call.instruction))).length, 0, "no Russian preparation call");
  assert.equal(scene._spoken_text.includes("свинц"), false);
  assert.match(scene._spoken_text, /^How can low calcium/);
  assert.equal(scene._spoken_text.includes("лид"), false, "the AI Russian pronunciation map is not applied to English text");
});

test("dotted speech: llama.cpp, tandem.cpp and U.S. mid-sentence are read without a dot pause", async () => {
  const { normalizeDottedSpeechText } = await import("./video-style.mjs");
  assert.equal(normalizeDottedSpeechText("Запустили llama.cpp и tandem.cpp.", "ru"), "Запустили Лама Си Пи Пи и tandem Си Пи Пи.");
  assert.equal(normalizeDottedSpeechText("В U.S. вышел закон.", "ru"), "В США вышел закон.");
});
