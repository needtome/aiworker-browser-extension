import test from "node:test";
import assert from "node:assert/strict";
import { checkHeadlines, headlineNumberFaults, headlineNumbers, readHeadlineVerdict, readQuoteSupportVerdict } from "./video-headline.mjs";

const source = "Tidal said it will start removing fully AI-generated music on December 9, and the process will result in more than 29 million songs being deleted from the platform by the end of the year. The company said that 27 million, or 6.3% of tracks on the platform, are fully AI-generated, but 96% of those have no streams. It will reject roughly 80,000-85,000 tracks per day.";

test("numbers are values: words, scales, shares and separators", () => {
  assert.deepEqual(headlineNumbers("двадцать семь миллионов, 27 млн и 27 million"), ["27000000"]);
  assert.deepEqual(headlineNumbers("два миллиона"), ["2000000"]);
  assert.deepEqual(headlineNumberFaults("2 млн", "В источнике сказано два миллиона."), []);
  assert.deepEqual(headlineNumbers("80,000–85 000 треков, 6,3% и сорок три процента"), ["80000", "85000", "6.3%", "43%"]);
  assert.deepEqual(headlineNumbers("от 80 до 85 тысяч и 20–25 процентов"), ["80000", "85000", "20%", "25%"]);
  assert.deepEqual(headlineNumbers("один из новых"), []);
  assert.deepEqual(headlineNumberFaults("Tidal уберёт 30 млн треков", source), ["30000000"]);
  assert.deepEqual(headlineNumberFaults("96 песен", source), ["96"], "a share is not a count");
  assert.deepEqual(headlineNumberFaults("Более 29 миллионов, 96 процентов", source), []);
});

const row = (claim, quote, ok = true) => JSON.stringify({ headlines: [{ index: 0, ok, claims: [{ claim, quote, supported: true }], why: "27 млн — сколько есть, удалят более 29" }] });

test("a verdict needs a real quote holding the claim and its number", () => {
  const h = ["Tidal удалит 27 миллионов"];
  assert.match(readHeadlineVerdict(row("удалит 27 млн", "more than 29 million songs being deleted"), h, source)[0], /число 27000000 не из этой цитаты/);
  assert.match(readHeadlineVerdict(row("удалит", "Tidal will delete everything tomorrow"), h, source)[0], /цитаты нет/);
  assert.match(readHeadlineVerdict(row("x", "27 million, or 6.3% of tracks", false), h, source)[0], /сколько есть/);
  assert.match(readHeadlineVerdict("не знаю", h, source)[0], /не дала ответа/);
  assert.match(readHeadlineVerdict(row("удаляет песни", "removing fully AI-generated music"), h, source)[0], /27000000 без подтверждающей/);
  assert.equal(readHeadlineVerdict(row("удалит более 29 млн", "more than 29 million songs being deleted"), ["Tidal удалит более 29 млн"], source)[0], "");
});

test("an answer in another order is matched by its text", () => {
  const raw = JSON.stringify({ headlines: [{ index: 1, text: "Убирают песни", ok: true, claims: [{ claim: "убирают", quote: "removing fully AI-generated music", supported: true }] }, { index: 2, text: "Лишнее", ok: false, why: "нет" }] });
  assert.deepEqual(readHeadlineVerdict(raw, ["Убирают песни."], source), [""]);
  assert.match(readHeadlineVerdict(raw, ["Другая строка"], source)[0], /не дала ответа/);
});

test("a wrong headline is rewritten, checked again and returned; the good one is not asked twice", async () => {
  const asked = [];
  const ai = async ({ instruction, data }) => {
    asked.push([instruction.slice(0, 6), data.headlines]);
    if (instruction.startsWith("Исправь")) return { text: '{"headlines":[["Tidal уберёт до конца года более 29 миллионов песен","Tidal уберёт 30 млн","Tidal уберёт более 29 млн"]]}' };
    return { text: JSON.stringify({ headlines: data.headlines.map((h, index) => h.includes("27") ? { index, ok: false, claims: [], why: "не то число" } : { index, ok: true, claims: [{ claim: h, quote: "more than 29 million songs being deleted", supported: true }] }) }) };
  };
  const out = await checkHeadlines({ ai, source, headlines: [{ key: "title", text: "Tidal удалит более 29 миллионов песен", maxChars: 90, maxWords: 14 }, { key: "cover", text: "Tidal удалит 27 миллионов", maxChars: 32, maxWords: 5 }] });
  assert.deepEqual(out, { title: "Tidal удалит более 29 миллионов песен", cover: "Tidal уберёт более 29 млн" });
  assert.deepEqual(asked.map(x => x[1].length), [2, 1, 1]);
});

test("two failed rewrites stop the run; no source or a dead check never passes", async () => {
  let calls = 0;
  const stubborn = async () => { calls++; return { text: '{"headlines":["Tidal удалит 30 млн"]}' }; };
  await assert.rejects(checkHeadlines({ ai: stubborn, source, headlines: [{ key: "t", text: "Tidal удалит 30 млн", maxChars: 90, maxWords: 14 }] }), (e) => e.code === "VIDEO_HEADLINE_FACTS" && /30000000/.test(e.message));
  assert.equal(calls, 2, "a number fault needs no model check");
  await assert.rejects(checkHeadlines({ ai: stubborn, source: "", headlines: [{ key: "t", text: "a b", maxChars: 9, maxWords: 3 }] }), /нет текста источника/);
  await assert.rejects(checkHeadlines({ ai: async () => ({ text: "" }), source, headlines: [{ key: "t", text: "Tidal удаляет песни", maxChars: 90, maxWords: 14 }] }), /не дала ответа/);
  assert.deepEqual(await checkHeadlines({ ai: stubborn, source, headlines: [{ key: "t", text: "" }] }), {});
});

test("quote support is opt-in, semantic across languages, and rewrites without stopping", async () => {
  const title = "Officials announce a port shutdown";
  const calls = [], log = [];
  const ai = async request => {
    calls.push(request);
    if (request.instruction.startsWith("Перепиши заголовки")) {
      assert.match(request.instruction, /цепляющей/u);
      return { text: '{"headlines":[["The port faces a new test","What happens next at the port"]]}' };
    }
    assert.equal(request.data.quote_support_indices[0], 0);
    return { text: JSON.stringify({ headlines: [{ index: 0, quotes_support_headline: calls.filter(x => x.data?.quote_support_indices).length > 1, why: "the article quotes only a proposal" }] }) };
  };
  const rewritten = await checkHeadlines({ ai, source, checkFacts: false, quoteSupportKeys: ["title"], log: message => log.push(message),
    headlines: [{ key: "title", text: title, maxChars: 90, maxWords: 14 }] });
  assert.equal(rewritten.title, "The port faces a new test");
  assert.equal(calls.length, 3, "one semantic check, one rewrite, then a check of the rewrite");
  assert.match(calls[0].instruction, /а не сравнение слов/u);
  assert.match(calls[0].instruction, /на другом языке/u);
  assert.ok(log.some(message => /заголовки сверены с источником/u.test(message)));
  assert.deepEqual(readQuoteSupportVerdict('{"headlines":[{"index":0,"quotes_support_headline":true}]}', [title], [0]), [""]);
});

test("quote-only uncertainty remains nonfatal after the rewrite attempts", async () => {
  const log = [];
  const result = await checkHeadlines({ source, checkFacts: false, quoteSupportKeys: ["title"], rewrites: 1, log: message => log.push(message),
    headlines: [{ key: "title", text: "An unsupported headline", maxChars: 90, maxWords: 14 }],
    ai: async request => request.instruction.startsWith("Перепиши заголовки")
      ? { text: '{"headlines":[["An unsupported headline"]]}' }
      : { text: '{"headlines":[{"index":0,"quotes_support_headline":false,"why":"unsupported"}]}' } });
  assert.equal(result.title, "An unsupported headline");
  assert.ok(log.some(message => /ролик продолжает собираться/u.test(message)));
});

test("the legacy fact check question does not add quote support by default", async () => {
  let request;
  await checkHeadlines({ source, headlines: [{ key: "title", text: "Tidal удалит более 29 млн песен", maxChars: 90, maxWords: 14 }],
    ai: async value => { request = value; return { text: row("удалит более 29 млн песен", "more than 29 million songs being deleted") }; } });
  assert.equal(Object.hasOwn(request.data, "quote_support_indices"), false);
  assert.doesNotMatch(request.instruction, /quotes_support_headline/u);
});

test("a script sentence is checked with its neighbours, rewritten as a sentence and stops with its own words", async () => {
  const seen = [];
  const ai = async ({ instruction, data }) => {
    seen.push(data.script?.length || 0);
    if (instruction.startsWith("Исправь предложения")) return { text: '{"headlines":[["К концу года уберут более 29 миллионов песен!"]]}' };
    return { text: JSON.stringify({ headlines: data.headlines.map((h, index) => ({ index, ok: !h.includes("27"), why: "не то число", claims: [{ claim: "x", quote: h.includes("29") ? "more than 29 million songs being deleted" : "removing fully AI-generated music", supported: true }] })) }) };
  };
  const out = await checkHeadlines({ ai, source, script: true, headlines: [{ key: "0", text: "Tidal начнёт удалять песни ИИ.", maxChars: 140, maxWords: 18 }, { key: "1", text: "К концу года удалят 27 миллионов песен.", maxChars: 140, maxWords: 18 }] });
  assert.deepEqual(out, { 0: "Tidal начнёт удалять песни ИИ.", 1: "К концу года уберут более 29 миллионов песен." });
  assert.ok(seen.every(n => n === 2));
  await assert.rejects(checkHeadlines({ ai: async () => ({ text: "{}" }), source, script: true, headlines: [{ key: "0", text: "Ровно 31 песня.", maxChars: 140, maxWords: 18 }] }), /текст ролика не подтверждён/);
});
