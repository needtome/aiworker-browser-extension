import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classifyFreelancerBidConfirmation, freelancerProjectId } from "./freelancer-bid-confirmation.mjs";

function fixture(name) {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8");
}

test("Freelancer's bid card confirms only when it identifies the current account", () => {
  const result = classifyFreelancerBidConfirmation({ html: fixture("freelancer-bid-confirmed.html"), userId: "9971" });
  assert.equal(result?.success, true);
  assert.equal(result?.evidence, "own account on project bid card");
});

test("a proposal under the logged-in username in the Proposals tab confirms a bid", () => {
  const result = classifyFreelancerBidConfirmation({
    html: fixture("freelancer-bid-proposals-tab.html").replace("<button>Retract bid</button>", ""), username: "roman_dev_76",
  });
  assert.deepEqual(result, { success: true, evidence: "own account on project bid card" });
});

test("another freelancer's proposal without an own-bid marker is not confirmation", () => {
  const html = fixture("freelancer-bid-proposals-tab.html").replace("roman_dev_76", "someone_else").replace("Retract bid", "View proposal");
  assert.equal(classifyFreelancerBidConfirmation({ html, username: "roman_dev_76" }), null);
});

test("Freelancer's success toast and form copy are not submission proof", () => {
  assert.equal(classifyFreelancerBidConfirmation({
    url: "https://www.freelancer.com/projects/123/example/proposals",
    text: "You've successfully placed a bid. View your performance with the new Bid Insights.",
  }), null);
  assert.equal(classifyFreelancerBidConfirmation({ html: "<form><p>You will be able to edit your bid until tomorrow.</p><p>The amount shown on your bid may change.</p></form>" }), null);
});

test("a successful bid phrase without Freelancer's Proposals URL is not enough", () => {
  const text = "You've successfully placed a bid.";
  assert.equal(classifyFreelancerBidConfirmation({ url: "https://www.freelancer.com/projects/123/example/", text }), null);
  assert.equal(classifyFreelancerBidConfirmation({ url: "https://example.com/projects/123/proposals", text }), null);
});

test("the public project bids API confirms only an exact account ID or username", () => {
  const bids = { result: { bids: [{ id: 1, bidder_id: 9971 }, { id: 2, bidder: { id: 88, username: "other_user" } }] } };
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: bids, userId: "9971" })?.success, true);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: bids, username: "roman_dev_76" }), null);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: bids, username: "other_user" })?.success, true);
});

test("a sanitized live bids response resolves the account username through the API users map", () => {
  const live = JSON.parse(fixture("freelancer-live-bids-41874.json"));
  assert.equal(freelancerProjectId({ html: fixture("freelancer-live-project-41874.html") }), "40831317");
  const result = classifyFreelancerBidConfirmation({
    apiBids: live.result,
    apiUsers: live.result.users,
    apiReadComplete: true,
    username: "fixture_account",
  });
  assert.deepEqual(result, { success: true, evidence: "matching account in project bids API" });
});

test("a closed project stays uncertain when the account or complete bid list is missing", () => {
  const projectStatus = { result: { project: { status: "frozen" } } };
  assert.equal(classifyFreelancerBidConfirmation({ projectStatus, apiReadComplete: true }), null);
  assert.equal(classifyFreelancerBidConfirmation({ projectStatus, username: "needtome" }), null);
  assert.equal(classifyFreelancerBidConfirmation({ projectStatus, username: "needtome", apiReadComplete: true }), null);
  assert.equal(classifyFreelancerBidConfirmation({ projectStatus, username: "needtome", apiReadComplete: false }), null);
});

test("a closed project is not_sent only after a complete bids read and a known account is absent", () => {
  assert.equal(classifyFreelancerBidConfirmation({ projectStatus: { result: { project: { status: "frozen" } } } }), null);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: [{ bidder_id: 9971 }], userId: "9971", projectStatus: "closed" })?.success, true);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: [{ bidder_id: 9971 }], username: "fixture_account", apiUsers: { users: [{ id: 9971, username: "fixture_account" }] }, apiReadComplete: true, projectStatus: "closed" })?.success, true);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: [], username: "fixture_account", apiUsers: { users: [{ id: 9971, username: "fixture_account" }] }, apiReadComplete: true, projectStatus: "closed" })?.closed, true);
  assert.equal(classifyFreelancerBidConfirmation({ apiBids: [], userId: "9971", apiUsers: { users: [{ id: 9972, username: "fixture_account" }] }, username: "fixture_account", apiReadComplete: true, projectStatus: "closed" }), null);
});

test("the numeric project ID comes only from a project route or project metadata", () => {
  assert.equal(freelancerProjectId({ url: "https://www.freelancer.com/projects/mern/41999/title/" }), "41999");
  assert.equal(freelancerProjectId({ html: '<main data-project-id="41999">' }), "41999");
  assert.equal(freelancerProjectId({ html: '<main data-user-id="41999">' }), "");
});

test("a form validation sentence beginning with 'Your bid' is not submission confirmation", () => {
  assert.equal(classifyFreelancerBidConfirmation({ html: "<main><p>Your bid must not exceed 1500 characters.</p></main>" }), null);
});
