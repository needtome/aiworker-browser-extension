import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

async function runDetail(status) {
  const item = { key: "linkedin-42", title: "Senior WordPress Developer", url: "https://www.linkedin.com/jobs/view/42/" };
  let currentUrl = "https://www.linkedin.com/jobs/search/";
  const decisions = [];
  const driver = {
    url: async () => currentUrl,
    pageText: async () => "LinkedIn job detail page",
    textLength: async () => 24,
    title: async () => "Senior WordPress Developer | LinkedIn",
    goto: async (url) => { currentUrl = url; return { final_url: url }; },
    inPage: async (fn) => {
      assert.equal(fn, "linkedinJobDescriptionInPage");
      return { selected_id: "42", detail_id: status === "stale" ? "41" : "42", stale: status === "stale", status,
        text: status === "full" ? "Build and maintain WordPress products. Requirements include Core Web Vitals." : "" };
    },
    read: async () => { throw new Error("the generic page read must not be used for LinkedIn descriptions"); },
  };
  const interpreter = new Interpreter({
    driver,
    job: { state: { items: [item] }, params: {}, domains: ["linkedin.com"], limits: { actions: 30 } },
    program: { steps: [] },
    api: { decide: async (payload) => { decisions.push(payload); return { action: "draft", score: 90 }; } },
    human: { between: async () => {}, read: async () => {}, wait: async () => {} },
    dry: true,
    log: () => {},
  });
  await interpreter.run([{ op: "for_each", list: "items", as: "item", steps: [
    { op: "goto", url: "{{item.url}}" },
    { op: "get", selector: "#job-details, .jobs-description__content, .show-more-less-html__markup, .description__text", into: "job_text" },
    { op: "decide", input: ["item", "job_text"], into: "d" },
  ] }]);
  return { decisions, interpreter };
}

test("LinkedIn Jobs decisions receive the verified full description text", async () => {
  const { decisions } = await runDetail("full");
  assert.equal(decisions.length, 1);
  assert.match(decisions[0].data.job_text, /Core Web Vitals/);
  assert.match(decisions[0].data.job_text, /Build and maintain/);
});

test("LinkedIn Jobs never calls the model when the description pane is stale or incomplete", async () => {
  for (const status of ["stale", "not_loaded", "truncated"]) {
    const { decisions, interpreter } = await runDetail(status);
    assert.equal(decisions.length, 0, status);
    assert.match(interpreter.vars.d.reason, /описание вакансии LinkedIn не прочитано|не совпало/);
    assert.equal(interpreter.vars.d.action, "skip");
  }
});
