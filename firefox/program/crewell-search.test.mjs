import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { CREWELL_NEXT_PAGE_SELECTOR, buildCrewellSearchUrl, classifyCrewellPage, matchCrewellDictionary, nextCrewellPageHref } from "./crewell-search.mjs";

const positions = [{ item_id: 3, title: "Master" }, { item_id: 23, title: "2nd Engineer" }, { item_id: 25, title: "4th Engineer" }];
const vessels = [{ item_id: 13, title: "General Cargo" }, { item_id: 18, title: "Container" }];

test("Crewell dictionaries match case and whitespace insensitive exact titles first", () => {
  assert.equal(matchCrewellDictionary(positions, "  MASTER ").match.item_id, 3);
  assert.equal(matchCrewellDictionary(positions, "2ND   ENGINEER").match.item_id, 23);
});

test("Crewell dictionaries allow normalized contains after exact matching", () => {
  assert.equal(matchCrewellDictionary(vessels, "cargo").match.item_id, 13);
});

test("Crewell missing dictionary matches return closest titles without an id", () => {
  const result = matchCrewellDictionary(vessels, "barge tanker");
  assert.equal(result.match, null);
  assert.equal(result.closest.length, 2);
  assert.ok(result.closest.every((title) => ["General Cargo", "Container"].includes(title)));
});

test("Crewell result URL encodes required position and vessel filters", () => {
  const url = new URL(buildCrewellSearchUrl("https://crewell.net/en/seafarers/?sort=name", 23, 13));
  assert.equal(url.searchParams.get("action"), "search");
  assert.deepEqual(url.searchParams.getAll("pos[]"), ["23"]);
  assert.deepEqual(url.searchParams.getAll("vt[]"), ["13"]);
});

test("Crewell URL adds plan DWT bounds unless dwt_score_only is enabled", () => {
  const withDwt = new URL(buildCrewellSearchUrl("https://crewell.net/en/seafarers/", 3, 18, { dwt_min: 5000, dwt_max: 20000 }));
  assert.equal(withDwt.searchParams.get("dwt"), "5000");
  assert.equal(withDwt.searchParams.get("dwt2"), "20000");
  const scoreOnly = new URL(buildCrewellSearchUrl("https://crewell.net/en/seafarers/", 3, 18, { dwt_min: 5000, dwt_max: 20000, dwt_score_only: 1 }));
  assert.equal(scoreOnly.searchParams.has("dwt"), false);
  assert.equal(scoreOnly.searchParams.has("dwt2"), false);
});

test("Crewell pagination uses page links and only advances to a greater page", () => {
  assert.equal(CREWELL_NEXT_PAGE_SELECTOR, "a.page-link[href]");
  const href = nextCrewellPageHref([
    { href: "/en/seafarers/?page=1" },
    { href: "/en/seafarers/?page=3" },
    { href: "/en/seafarers/?action=search" },
  ], "https://crewell.net/en/seafarers/?action=search&page=2");
  assert.equal(href, "https://crewell.net/en/seafarers/?page=3");
  assert.equal(nextCrewellPageHref([{ href: "/en/seafarers/?page=2" }], "https://crewell.net/en/seafarers/?page=2"), "");
});

test("Crewell page kind is classified from result, login, and explicit empty fixtures", async () => {
  const fixture = async (name) => readFile(fileURLToPath(new URL(`./fixtures/${name}.html`, import.meta.url)), "utf8");
  assert.equal(classifyCrewellPage({ text: await fixture("crewell-results"), rows: 2 }), "results");
  assert.equal(classifyCrewellPage({ state: "login", text: await fixture("crewell-login") }), "login");
  assert.equal(classifyCrewellPage({ text: await fixture("crewell-empty") }), "empty_filter");
  assert.equal(classifyCrewellPage({ text: "Unexpected proxy response", rows: 0 }), "unknown");
});

test("Crewell's nested dictionary with counts matches ranks inside groups and by synonyms (15.11.2026, task 376)", () => {
  const positions = [
    { title: "Deck (128508)", item_id: 1, children: [{ title: "Master (13997)", item_id: 3 }, { title: "Chief Officer (17276)", item_id: 4 }, { title: "2nd Officer (19006)", item_id: 6 }] },
    { title: "Engine (86464)", item_id: 2, children: [{ title: "Chief Engineer (10164)", item_id: 21 }, { title: "2nd Engineer (11967)", item_id: 23 }, { title: "3rd Engineer (12643)", item_id: 24 }] },
    { title: "Other (4416)", item_id: 99, children: [] },
  ];
  assert.equal(matchCrewellDictionary(positions, "2nd Engineer").match.item_id, 23);
  assert.equal(matchCrewellDictionary(positions, "Second Engineer").match.item_id, 23);
  assert.equal(matchCrewellDictionary(positions, "2/E").match.item_id, 23);
  assert.equal(matchCrewellDictionary(positions, "C/O").match.item_id, 4);
  assert.equal(matchCrewellDictionary(positions, "Captain").match.item_id, 3);
  assert.equal(matchCrewellDictionary(positions, "Engine Cadet").match, null, "a group title is never chosen as a rank");
  assert.equal(matchCrewellDictionary(positions, "Electro Fitter", ["3rd Engineer"]).match.item_id, 24, "rank synonyms are the fallback");
  const vessels = [{ title: "Tankers (50000)", item_id: 5, children: [{ title: "Crude Oil Tanker (8123)", item_id: 51 }, { title: "Oil Products Tanker (9000)", item_id: 52 }] }];
  assert.equal(matchCrewellDictionary(vessels, "Crude Oil Tanker").match.item_id, 51);
});

test("Crewell engine ratings written as pairs are found: Oiler → Motorman/Oiler (20.11.2026, Gloap «Oiler на судно Reefer»)", () => {
  const positions = [
    { title: "Deck (128627)", item_id: 1, children: [{ title: "Master (14020)", item_id: 3 }, { title: "Bosun (Boatswain) (2778)", item_id: 13 }, { title: "AB (Able Seaman) (15670)", item_id: 14 }, { title: "AB/Welder (449)", item_id: 43 }, { title: "OS (Ordinary Seaman) (14752)", item_id: 15 }, { title: "Cook (2252)", item_id: 19 }, { title: "AB/Cook (556)", item_id: 41 }] },
    { title: "Engine (86564)", item_id: 2, children: [{ title: "Chief Engineer (10178)", item_id: 21 }, { title: "Electrician (2310)", item_id: 36 }, { title: "Motorman/Oiler (11522)", item_id: 33 }, { title: "Wiper (3779)", item_id: 120 }, { title: "Motorman/Electrician (459)", item_id: 122 }, { title: "AB/MM (273)", item_id: 42 }, { title: "Fitter/Welder (2275)", item_id: 34 }, { title: "Pumpman (674)", item_id: 37 }] },
  ];
  const id = (rank, synonyms) => matchCrewellDictionary(positions, rank, synonyms).match?.item_id ?? null;
  assert.equal(id("Oiler"), 33);
  assert.equal(id("Motorman"), 33, "the most populated title wins over Motorman/Electrician and AB/MM");
  assert.equal(id("Motorman-Oiler"), 33);
  assert.equal(id("Motorman-Electrician"), 122, "not plain Electrician");
  assert.equal(id("Welder"), 34, "Fitter/Welder outnumbers AB/Welder");
  assert.equal(id("Fitter"), 34);
  assert.equal(id("AB-Motorman"), 42, "MM is Motorman");
  assert.equal(id("AB-Cook"), 41, "not plain Cook");
  assert.equal(id("Able Seaman"), 14);
  assert.equal(id("Boatswain"), 13);
  assert.equal(id("Wiper"), 120);
  assert.equal(id("Electrician"), 36, "an exact title still beats a pair holding the word");
  assert.equal(id("Oiler-Fitter", ["Fitter/Welder"]), 34, "Gloap's Crewell title in rank_synonyms is used");
});
