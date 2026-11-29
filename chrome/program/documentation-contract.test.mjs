import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("driver documentation matches both navigation defaults", async () => {
  const [contract, nodeDriver, extensionDriver] = await Promise.all([
    read("./DRIVER.md"), read("../../webhub/src/driver-playwright.mjs"), read("../../../extension/src/driver-webext.mjs"),
  ]);
  assert.match(nodeDriver, /NAVIGATION_TIMEOUT_MS\s*=\s*30000/);
  assert.match(extensionDriver, /async goto\(url, \{ timeout = 45000 \}/);
  assert.match(contract, /по умолчанию 30000 мс на узле и 45000 мс в расширении/);
});

test("store submission permission notes justify sidePanel, activeTab, and notifications", async () => {
  const [readme, manifest] = await Promise.all([
    read("../../../extension/README.md"), read("../../../extension/manifest.chrome.json"),
  ]);
  const permissions = JSON.parse(manifest).permissions;
  for (const permission of ["sidePanel", "activeTab", "notifications"]) {
    assert.ok(permissions.includes(permission), `${permission} is present in the Chrome manifest`);
    assert.match(readme, new RegExp(`\\x60${permission}\\x60 — [^\\n]+`), `${permission} has a store justification`);
  }
});
