import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const templates = ["fh_bid", "fm_apply", "youtube_studio_upload"];
const templatePath = (slug) => new URL(`../../../laravel/resources/automation-templates/${slug}.json`, import.meta.url);
const walk = (steps, fn) => {
  for (const step of steps || []) {
    fn(step);
    for (const block of ["steps", "then", "else", "catch"]) walk(step?.[block], fn);
  }
};

test("the bid, apply and YouTube templates use the owner hold for browser checks", () => {
  for (const slug of templates) {
    const definition = JSON.parse(readFileSync(templatePath(slug), "utf8"));
    const holds = [];
    walk(definition.steps, (step) => { if (step?.op === "hold") holds.push(step); });
    assert.ok(holds.some((step) => step.reason_code === "cloudflare_challenge"), `${slug} has a Cloudflare hold`);
    assert.ok(holds.every((step) => /^https:\/\//.test(step.site_url)), `${slug} names its site URL`);
  }
  const youtube = JSON.parse(readFileSync(templatePath("youtube_studio_upload"), "utf8"));
  assert.ok(youtube.steps.some((step) => step.op === "resolve_site_hold"), "a confirmed YouTube publish resolves its previous hold");
});

function interpreter() {
  const clicks = [];
  const driver = { url: async () => "https://freelancehunt.com/project/42", waitFor: async () => {}, isVisible: async () => true,
    count: async () => 1, click: async (selector) => clicks.push(selector) };
  const program = { procedures: { respond: [
    { op: "if", cond: { var: "item.challenge", eq: "yes" }, then: [{ op: "hold", reason_code: "cloudflare_challenge",
      site_url: "https://freelancehunt.com/", url: "{{item.url}}", reason: "Freelancehunt просит пройти проверку Cloudflare." }],
      else: [{ op: "click", selector: "#send", submit: true }] },
  ] } };
  const it = new Interpreter({ driver, program, job: { domains: ["freelancehunt.com"], params: {}, limits: { actions: 20 } },
    api: { permit: async (key) => ({ ok: true, key }) }, human: new Pacing({ fast: true }) });
  it.allowSubmit = true;
  it.decision = { action: "send", allow_submit: true };
  return { it, clicks };
}

test("a Cloudflare hold records the item and lets the next approved response send", async () => {
  const { it, clicks } = interpreter();
  await it.sendApproved([
    { key: "project-held", url: "https://freelancehunt.com/project/42", reply: "Bid", data: { challenge: "yes" } },
    { key: "project-clear", url: "https://freelancehunt.com/project/42", reply: "Bid", data: { challenge: "no" } },
  ]);

  assert.deepEqual(it.sent.map(({ key, outcome }) => [key, outcome]), [["project-held", "held"], ["project-clear", "sent"]]);
  assert.equal(it.sent[0].detail.reason_code, "cloudflare_challenge");
  assert.equal(it.sent[0].detail.site, "https://freelancehunt.com/");
  assert.equal(it.sent[0].detail.page_url, "https://freelancehunt.com/project/42");
  assert.deepEqual(clicks, ["#send"]);
});

test("the next resume probe sends the same held item after its challenge clears", async () => {
  const { it, clicks } = interpreter();
  await it.sendApproved([{ key: "project-42", url: "https://freelancehunt.com/project/42", reply: "Bid", data: { challenge: "yes" } }]);
  assert.equal(it.sent[0].outcome, "held");
  assert.deepEqual(clicks, []);

  const resumed = interpreter();
  await resumed.it.sendApproved([{ key: "project-42", url: "https://freelancehunt.com/project/42", reply: "Bid", data: { challenge: "no" } }]);
  assert.equal(resumed.it.sent[0].outcome, "sent");
  assert.deepEqual(resumed.clicks, ["#send"]);
});

test("a confirmed YouTube upload resolves its task-level hold", async () => {
  const it = new Interpreter({ driver: { url: async () => "https://studio.youtube.com/" },
    program: { steps: [{ op: "resolve_site_hold", site_url: "https://studio.youtube.com/" }] },
    job: { domains: ["youtube.com"], params: {}, state: { tpl: { title: "Demo" } }, seen_meta: { "hold:studio.youtube.com-demo": {
      hold_reason_code: "cloudflare_challenge", hold_site: "https://studio.youtube.com/",
    } }, limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  await it.run(it.program.steps);
  assert.deepEqual(it.sent.map(({ key, outcome }) => [key, outcome]), [["hold:studio.youtube.com-demo", "sent"]]);
});

test("read-only checks cannot create or resolve owner holds", async () => {
  const it = new Interpreter({ driver: { url: async () => "https://studio.youtube.com/" }, blockTest: true,
    program: { steps: [
      { op: "hold", reason_code: "cloudflare_challenge", site_url: "https://studio.youtube.com/" },
      { op: "resolve_site_hold", site_url: "https://studio.youtube.com/" },
    ] },
    job: { domains: ["youtube.com"], params: {}, seen_meta: { "held-upload": { hold_reason_code: "cloudflare_challenge", hold_site: "https://studio.youtube.com/" } }, limits: { actions: 20 } },
    api: {}, human: new Pacing({ fast: true }) });
  await it.run(it.program.steps);
  assert.deepEqual(it.sent, []);
  assert.equal(it.would.length, 2);
});

test("a normal collection pass does not probe an item held less than ten minutes ago", async () => {
  const it = new Interpreter({ driver: { url: async () => "https://freelancehunt.com/" },
    program: { steps: [{ op: "for_each", list: "items", steps: [{ op: "hold", reason_code: "cloudflare_challenge",
      site_url: "https://freelancehunt.com/", url: "{{item.url}}" }] }] },
    job: { domains: ["freelancehunt.com"], params: {}, seen_meta: { "project-held": {
      status: "needs_owner", hold_reason_code: "cloudflare_challenge", hold_site: "https://freelancehunt.com/",
    } }, limits: { actions: 20 } }, api: {}, human: new Pacing({ fast: true }) });
  it.vars.items = [{ key: "project-held", url: "https://freelancehunt.com/project/42" }];
  await it.run(it.program.steps);
  assert.deepEqual(it.sent, []);
});
