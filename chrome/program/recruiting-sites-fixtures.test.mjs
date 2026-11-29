import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Interpreter } from "./interpreter.mjs";
import { Pacing } from "./pacing.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/recruiting/${name}`, import.meta.url), "utf8");
const sites = [
  { source: "maritime_zone", host: "maritime-zone.com", listing: "maritime-zone-listing.html", url: "https://maritime-zone.com/en/seamen/view/101-alex-seaman", rowSelector: ".item", linkSelector: "a.seaman" },
  { source: "ukrcrewing", host: "ukrcrewing.com.ua", listing: "ukrcrewing-listing.html", url: "https://ukrcrewing.com.ua/seaman/202", rowSelector: "tr", linkSelector: "a[href]" },
  { source: "crewdata", host: "crewdata.com", listing: "crewdata-listing.html", url: "https://crewdata.com/seafarer.php?lang=rus&id=303", rowSelector: ".result", linkSelector: ".countryLink" },
];

test("saved seafarer listing/card fixtures deliver page_html to Gloap with source and owner", async () => {
  for (const site of sites) {
    const listingHtml = fixture(site.listing);
    assert.match(listingHtml, new RegExp(site.host === "ukrcrewing.com.ua" ? "seaman" : site.host === "crewdata.com" ? "countryLink" : "seamen/view"));
    const imports = [];
    let current = `https://${site.host}/listing`;
    const driver = {
      goto: async (url) => { current = url; return { status: 200 }; },
      url: async () => current,
      pageState: async () => "ok",
      extractList: async ({ item }) => {
        if (item.includes(".pdf")) return [{ url: `https://${site.host}/cv/candidate.pdf` }];
        assert.equal(item, site.rowSelector);
        const href = listingHtml.match(/href="([^"]*(?:seaman|seafarer)[^"]*)"/i)?.[1] || "";
        const absolute = new URL(href.replaceAll("&amp;", "&"), `https://${site.host}/`).toString();
        assert.equal(new URL(absolute).hostname, site.host);
        return [{ url: absolute, name: "Seafarer", rank: "Chief Engineer", type: "Tanker", citizenship: "Ukraine", last_contract_date: "2025-01-01" }];
      },
      count: async () => 0,
      newTab: async () => {}, closeTab: async () => { current = `https://${site.host}/listing`; },
      waitFor: async () => {}, scroll: async () => {},
      extract: async () => ({ position: "Chief Engineer", citizenship: "Ukraine", available_from: "2026-12-01", last_contract_date: "2025-01-01" }),
      capturePageHtml: async () => ({ html: fixture("profile.html"), links: [{ href: `/cv/candidate.pdf`, text: "CV" }], truncated: false }),
      request: async () => ({ ok: true, status: 200, headers: { "content-type": "application/pdf" }, body: new Uint8Array([37, 80, 68, 70]) }),
      api: async (request) => { const body = JSON.parse(request.body); if (body.html_b64) body.html = Buffer.from(body.html_b64, "base64").toString("utf8"); imports.push(body); return { status: 200, headers: {}, body: '{"queued":true,"id":1}' }; },
    };
    const interpreter = new Interpreter({ driver, program: { steps: [{ op: "crewell_search", source: site.source, site_host: site.host,
      search_url: `https://${site.host}/listing`, row_selector: site.rowSelector, card_link_selector: site.linkSelector,
      rank_variants: '["Chief Engineer"]', full_profile_selector: ".seafarer-profile", hidden_contact_selector: ".hidden", stars_selector: ".stars",
      position_selector: ".position", citizenship_selector: ".citizenship", available_from_selector: ".available", last_contract_date_selector: ".contract",
      attachment_selector: "a[href$='.pdf']", gloap_import_page_url: "https://gloap.net/import/page", gloap_import_file_url: "https://gloap.net/import/file",
      vacancy_id: "vacancy-1", task_ref: "job-1", owner_uid: "owner-7", resume_limit: 1, task_criteria: "{}", search_plan: "[]", continuation_point: "{}", into: "result" }] },
      job: { params: {}, state: {}, limits: { actions: 10 } }, api: {}, human: new Pacing({ fast: true }) });
    interpreter.domains = [site.host, "gloap.net"];
    interpreter.secrets = { GLOAP_IMPORT_TOKEN: "fixture-token" };
    await interpreter.run(interpreter.program.steps);
    const pageImport = imports.find((entry) => entry.html);
    assert.ok(pageImport, `${site.source} did not send page_html`);
    assert.equal(pageImport.source, site.source);
    assert.equal(pageImport.owner_uid, "owner-7");
    assert.equal(new URL(pageImport.url).hostname, site.host);
    assert.match(pageImport.html, /seafarer-profile/);
    const fileImport = imports.find((entry) => entry.filename === "candidate.pdf");
    assert.ok(fileImport, `${site.source} did not send the attachment`);
    assert.equal(fileImport.source, site.source);
    assert.equal(fileImport.owner_uid, "owner-7");
  }
});
