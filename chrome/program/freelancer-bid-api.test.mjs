import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interpreter } from "./interpreter.mjs";
import { classifyFreelancerBidConfirmation } from "./freelancer-bid-confirmation.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/freelancer-live-bids-41874.json", import.meta.url), "utf8"));

test("Freelancer bids are paginated to the short final page and account ID is resolved by username", async () => {
  const calls = [];
  const subject = Object.create(Interpreter.prototype);
  subject.job = { params: { freelancer_username: "fixture_account" } };
  subject.driver = {
    request: async (url) => {
      const target = new URL(url); calls.push(`${target.pathname}${target.search}`);
      if (target.pathname.endsWith("/bids/")) {
        const offset = Number(target.searchParams.get("offset"));
        const rows = offset === 0
          ? Array.from({ length: 100 }, (_, index) => ({ id: index + 1, bidder_id: 999000 + index }))
          : [{ id: 499511521, bidder_id: 31415926, project_id: 40831317 }];
        return { ok: true, body: JSON.stringify({ result: { bids: rows, users: fixture.result.users } }) };
      }
      if (target.pathname === "/api/projects/0.1/projects/40831317/")
        return { ok: true, body: JSON.stringify({ result: { project: { status: "frozen" } } }) };
      if (target.pathname === "/api/users/0.1/users/")
        return { ok: true, body: JSON.stringify({ result: { users: fixture.result.users } }) };
      return { ok: false, body: "" };
    },
  };

  const result = await subject.freelancerPublicBidData("40831317", "https://www.freelancer.com/projects/live/");
  assert.equal(result.apiReadComplete, true);
  assert.equal(result.bids.result.bids.length, 101);
  assert.deepEqual(calls.filter((call) => call.includes("/bids/")), [
    "/api/projects/0.1/projects/40831317/bids/?limit=100&offset=0",
    "/api/projects/0.1/projects/40831317/bids/?limit=100&offset=100",
  ]);
  assert.ok(calls.some((call) => call.startsWith("/api/users/0.1/users/?usernames[]=fixture_account")));
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: result.bids, apiUsers: result.apiUsers, username: "fixture_account" })?.success, true);
});

test("only explicit task parameters identify the Freelancer account", async () => {
  const subject = Object.create(Interpreter.prototype);
  subject.job = { params: {}, account: { freelancer_username: "guessed_from_account" }, profile: { freelancer_user_id: "123" } };
  let extractionRequested = false;
  subject.driver = { extract: async () => { extractionRequested = true; return { username: "guessed_from_header", userId: "456" }; } };
  assert.deepEqual(await subject.freelancerBidIdentity(), { username: "", userId: "" });
  assert.equal(extractionRequested, false);
});

test("an API failure or repeated page leaves pagination incomplete", async () => {
  const subject = Object.create(Interpreter.prototype);
  subject.job = { params: {} };
  subject.driver = {
    request: async (url) => {
      if (new URL(url).pathname.endsWith("/bids/")) return { ok: true, body: JSON.stringify({ result: { bids: Array(100).fill({ id: 1, bidder_id: 2 }) } }) };
      return { ok: false, body: "" };
    },
  };
  const result = await subject.freelancerPublicBidData("40831317", "https://www.freelancer.com/projects/live/");
  assert.equal(result.apiReadComplete, false);
});
