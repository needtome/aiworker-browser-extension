import test from "node:test";
import assert from "node:assert/strict";
import { VERIFY_READ_OPS, verifyReadOnlyProgram } from "./verify-read-only.mjs";

test("auth verification accepts only goto and check_auth with no implicit navigation", () => {
  const program = { start_url: null, auth_check: { selector: ".avatar", present: true }, steps: [
    { op: "goto", url: "https://example.com/" }, { op: "check_auth" },
  ] };
  assert.deepEqual([...VERIFY_READ_OPS].sort(), ["check_auth", "goto"]);
  assert.equal(verifyReadOnlyProgram(program), true);
  assert.equal(verifyReadOnlyProgram({ ...program, steps: [...program.steps, { op: "click", selector: "button" }] }), false);
  assert.equal(verifyReadOnlyProgram({ ...program, start_url: "https://example.com/" }), false);
  assert.equal(verifyReadOnlyProgram({ ...program, auth_check: { ...program.auth_check, extra_step: { op: "click" } } }), false);
  assert.equal(verifyReadOnlyProgram({ ...program, steps: [{ op: "goto", url: "javascript:alert(1)" }, program.steps[1]] }), false);
});
