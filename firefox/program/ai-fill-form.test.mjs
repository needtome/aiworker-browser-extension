import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";

function build({ answers, onAction = () => {} }) {
  let stage = 0, emailFilled = false, nameFilled = false;
  const clicks = [], fills = [], requests = [];
  const linksFor = (ref, text) => ({ links: [{ ref, text, kind: "button" }], _refs: { controls: {}, links: { [ref]: { selector: `#${ref}` } } } });
  const controlsFor = () => ({ controls: [
    { ref: "f1", label: "Email", type: "email", kind: "field", required: true, filled: emailFilled },
    ...(stage >= 2 ? [{ ref: "f2", label: "Name", type: "text", kind: "field", required: false, filled: nameFilled }] : []),
  ], _refs: { controls: { f1: "#email", ...(stage >= 2 ? { f2: "#name" } : {}) }, links: {} } });
  const driver = {
    url: async () => "https://boards.example/register",
    aiFillFormSnapshot: async () => {
      if (stage === 0) return { url: "https://boards.example/", title: "Boards", text_excerpt: "", captcha: false, consent_fields: [], controls: [],
        links: [{ ref: "l1", text: "Sign up", kind: "button" }], _refs: { controls: {}, links: { l1: { selector: "#signup" } } } };
      if (stage === 1) return { url: "https://boards.example/register", title: "Join", text_excerpt: "Email address", captcha: false, consent_fields: [],
        ...controlsFor(), links: [{ ref: "l1", text: "Continue", kind: "button" }], _refs: { ...controlsFor()._refs, links: { l1: { selector: "#continue" } } } };
      return { url: "https://boards.example/register", title: "Join", text_excerpt: "Complete your profile", captcha: false, consent_fields: [],
        ...controlsFor(), links: [], _refs: controlsFor()._refs };
    },
    click: async (selector) => { clicks.push(selector); if (selector === "#signup") stage = 1; if (selector === "#continue") stage = 2; onAction(selector); },
    fill: async (selector, value) => { fills.push([selector, value]); if (selector === "#email") emailFilled = true; if (selector === "#name") nameFilled = true; },
    setValue: async (selector, value) => { fills.push([selector, value]); },
    select: async () => {},
    waitForLoad: async () => {},
  };
  const api = { aiFillForm: async (payload) => { requests.push(payload); return answers.shift(); } };
  const interpreter = new Interpreter({ job: { domains: ["boards.example"], params: {}, targets: [], state: {} }, driver, api,
    human: { between: async () => {}, wait: async () => {} }, log: () => {} });
  return { interpreter, clicks, fills, requests };
}

test("ai_fill_form opens the sign-up modal and handles an email-first multi-step form", async () => {
  const f = build({ answers: [
    { action: "open_form", ref: "l1" },
    { action: "fill", ref: "f1", value_key: "email" },
    { action: "advance_form", ref: "l1" },
    { action: "fill", ref: "f2", value_key: "name" },
    { action: "done", missing_required: [] },
  ] });
  const result = await f.interpreter.aiFillForm({ allow_navigation: true, max_navigation_clicks: 3, values: { email: "owner@example.test", name: "Owner" }, into: "form" });

  assert.equal(result.status, "filled");
  assert.deepEqual(f.clicks, ["#signup", "#continue"]);
  assert.deepEqual(f.fills, [["#email", "owner@example.test"], ["#name", "Owner"]]);
  assert(f.requests.every((payload) => !JSON.stringify(payload).includes("owner@example.test")), "field values stay in the browser");
});

test("ai_fill_form cannot report filled when the model says done but no field was changed", async () => {
  const f = build({ answers: [{ action: "done", missing_required: [] }] });
  // Put the fake directly on a page with an empty required field.
  f.interpreter.driver.aiFillFormSnapshot = async () => ({ url: "https://boards.example/register", title: "Join", text_excerpt: "", captcha: false, consent_fields: [],
    controls: [{ ref: "f1", label: "Email", type: "email", kind: "field", required: false, filled: false }],
    links: [], _refs: { controls: { f1: "#email" }, links: {} } });
  const result = await f.interpreter.aiFillForm({ values: { email: "owner@example.test" }, into: "form" });
  assert.equal(result.status, "need_input");
  assert.equal(result.reason, "Форма найдена, но ни одно известное поле ещё не заполнено.");
});

test("ai_fill_form leaves required terms, CAPTCHA, and the final button for the owner", async () => {
  const f = build({ answers: [
    { action: "fill", ref: "f1", value_key: "email" },
    { action: "done", missing_required: [] },
  ] });
  let accepted = false, email = false;
  f.interpreter.driver.aiFillFormSnapshot = async () => ({ url: "https://boards.example/register", title: "Join", text_excerpt: "", captcha: true, consent_fields: [{ label: "I accept the Terms of Service" }],
    controls: [
      { ref: "f1", label: "Email", type: "email", kind: "field", required: true, filled: email },
      { ref: "f2", label: "I accept the Terms of Service", type: "checkbox", kind: "terms", required: true, checked: accepted, filled: accepted },
    ], links: [], _refs: { controls: { f1: "#email", f2: "#terms" }, links: {} } });
  f.interpreter.driver.click = async (selector) => { if (selector === "#terms") accepted = true; };
  f.interpreter.driver.fill = async (selector) => { if (selector === "#email") email = true; };

  const result = await f.interpreter.aiFillForm({ values: { email: "owner@example.test" }, into: "form" });
  assert.equal(result.status, "filled");
  assert.equal(accepted, false);
  assert.deepEqual(result.owner_actions, ["Поставьте отметку в обязательных полях согласия и условий.", "Решите CAPTCHA вручную, если она показана.", "Нажмите финальную кнопку отправки формы."]);
});
