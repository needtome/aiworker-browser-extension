import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function makeInterpreter(api, program = { steps: [] }) {
  return new Interpreter({job: {program, params: {}, targets: [], state: {}}, program, api, log: () => {}});
}

const low = {risk: "low", reasons: [], rule_refs: [], suggested_change: ""};
const high = {risk: "high", reasons: ["Owner review required"], rule_refs: [], suggested_change: ""};

test("policy check sends the rendered title and description through the existing AI API", async () => {
  let request;
  const it = makeInterpreter({ai: async (payload) => { request = payload; return low; }});
  it.vars.item = {key: "video:1", title: "Rendered title", description: "Rendered description"};
  await it.run([{op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "youtube", into: "policy"}]);
  assert.equal(request.data.platform_policy_check.title, "Rendered title");
  assert.equal(request.data.platform_policy_check.description, "Rendered description");
  assert.equal(request.data.platform_policy_check.item_key, "video:1");
  assert.equal(it.vars.policy.risk, "low");
});

test("high risk skips only that video and the item loop continues with the next video", async () => {
  const checks = [];
  const it = makeInterpreter({ai: async (payload) => {
    const request = payload.data.platform_policy_check;
    checks.push(request.item_key);
    return request.item_key === "video:1" ? high : low;
  }});
  it.vars.videos = [
    {key: "video:1", title: "First", description: "First description"},
    {key: "video:2", title: "Second", description: "Second description"},
  ];
  await it.run([{op: "for_each", list: "videos", as: "item", steps: [
    {op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "youtube"},
    {op: "set", var: "last_published", value: "{{item.key}}"},
  ]}]);
  assert.deepEqual(checks, ["video:1", "video:2"]);
  assert.equal(it.vars.last_published, "video:2");
});

test("malformed model answers fail closed and do not reach the publish step", async () => {
  const it = makeInterpreter({ai: async () => ({risk: "safe", reasons: "none", rule_refs: [], suggested_change: ""})});
  it.vars.videos = [{key: "video:bad", title: "Bad response", description: "Description"}];
  await it.run([{op: "for_each", list: "videos", as: "item", steps: [
    {op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "tiktok"},
    {op: "set", var: "published", value: "yes"},
  ]}]);
  assert.equal(it.vars.published, undefined);
  assert.equal(it.vars.policy.risk, "high");
});

test("approved send items continue after a high-risk item is held", async () => {
  const sentToPublish = [];
  const program = {steps: [], procedures: {respond: [
    {op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "instagram"},
    {op: "set", var: "published", value: "{{item.key}}"},
  ]}};
  const it = makeInterpreter({ai: async (payload) => payload.data.platform_policy_check.item_key === "video:1" ? high : low}, program);
  const originalSet = it.stepOp.bind(it);
  it.stepOp = async (step) => {
    if (step.op === "set" && step.var === "published") sentToPublish.push(it.vars.item.key);
    return originalSet(step);
  };
  await it.sendApproved([
    {key: "video:1", title: "One", data: {title: "One", description: "One description"}, reply: ""},
    {key: "video:2", title: "Two", data: {title: "Two", description: "Two description"}, reply: ""},
  ]);
  assert.deepEqual(sentToPublish, ["video:2"]);
});

test("a failed policy API call leaves its webhook event open for retry", async () => {
  const it = makeInterpreter({ai: async () => { throw new Error("policy service unavailable"); }});
  it.vars.events = [{key: "event:policy-retry", title: "Title", description: "Description"}];

  await assert.rejects(it.run([{op: "for_each", list: "events", as: "item", steps: [
    {op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "youtube"},
    {op: "set", var: "published", value: "yes"},
  ]}]), (error) => error.code === "ENVIRONMENT");

  assert.deepEqual(it.eventsDone, []);
  assert.equal(it.vars.published, undefined);
});

test("a policy API error response also remains retryable", async () => {
  const it = makeInterpreter({ai: async () => ({error: "policy service unavailable"})});
  it.vars.events = [{key: "event:policy-response-error", title: "Title", description: "Description"}];

  await assert.rejects(it.run([{op: "for_each", list: "events", as: "item", steps: [
    {op: "platform_policy_check", title: "{{item.title}}", description: "{{item.description}}", platform: "youtube"},
  ]}]), (error) => error.code === "ENVIRONMENT");

  assert.deepEqual(it.eventsDone, []);
});
