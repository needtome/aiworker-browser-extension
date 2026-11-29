import test from "node:test";
import assert from "node:assert/strict";
import { Pacing } from "./pacing.mjs";
import { Interpreter } from "./interpreter.mjs";

function interpreterAt(url, job = {}) {
  const waits = [];
  const human = new Pacing();
  human.wait = async (ms) => waits.push(ms);
  const it = new Interpreter({
    driver: { url: async () => url },
    job: { params: {}, domains: [], limits: { actions: 10 }, ...job },
    program: { steps: [] }, api: {}, human,
  });
  return { human, waits, it };
}

test("human pacing uses a random 1–3 second interval on social sites", async () => {
  const { human, waits } = interpreterAt("https://www.instagram.com/accounts/edit");
  const original = Math.random;
  Math.random = () => 0.5;
  try { await human.between(); } finally { Math.random = original; }
  assert.deepEqual(waits, [2000]);
});

test("human pacing uses the crewing resume-site default", async () => {
  for (const url of ["https://crewell.net/en/seafarers/", "https://ukrcrewing.com.ua/seaman/202"]) {
    const { human, waits } = interpreterAt(url);
    await human.between();
    assert.equal(waits.length, 1, url);
    assert.ok(waits[0] >= 1000 && waits[0] <= 3000, url);
  }
});

test("Labrika and ordinary SaaS forms have no artificial between or read delay", async () => {
  for (const [url, job] of [["https://labrika.com/dashboard", {}], ["https://panel.example.com/form", { needs_auth: true }]]) {
    const { human, waits } = interpreterAt(url, job);
    await human.between();
    await human.read(2000);
    assert.deepEqual(waits, [], url);
  }
});

test("task override enables pacing on a private site and disables it on a social site", async () => {
  const enabled = interpreterAt("https://panel.example.com/form", { params: { human_pacing: "on" } });
  await enabled.human.between();
  assert.equal(enabled.waits.length, 1);

  const disabled = interpreterAt("https://x.com/home", { params: { human_pacing: "off" } });
  await disabled.human.between();
  assert.deepEqual(disabled.waits, []);
});

test("page-ready waits remain available when human pacing is disabled", async () => {
  const { human, waits } = interpreterAt("https://labrika.com/dashboard");
  await human.wait(700);
  assert.deepEqual(waits, [700], "explicit/page-ready waits remain separate from between/read policy");
});

test("a public site without the human pace keeps only a short pause between page loads", async () => {
  const { human, waits } = interpreterAt("https://news.example.com/list");
  await human.between();
  await human.read(90000);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 300 && waits[0] <= 900);
});

test("marketplaces keep the human pace, own sites do not", async () => {
  for (const [url, expected] of [["https://freelancehunt.com/project/1", true], ["https://www.olx.ua/d/uk/", true], ["https://kra.name/app/panel", false], ["https://gloap.net/sailor/1", false], ["https://crewell.net/", true]])
    assert.equal(await interpreterAt(url).human.enabled(), expected, url);
});
