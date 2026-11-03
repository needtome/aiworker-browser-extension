import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter } from "./interpreter.mjs";
import { makeRedactor, redactionSecrets } from "./values.mjs";

const proxy = (user, password, host) => `http://${user}:${password}@${host}:8080`;

test("simple-request steps rotate the tenant proxy list and keep ids aligned", async () => {
  const calls = [];
  const job = {
    proxies: [proxy("first-user", "first-private-pass", "198.51.100.10"), proxy("second-user", "second-private-pass", "198.51.100.11")],
    proxy_ids: [41, 42], proxy_source: "own", domains: ["example.test"],
  };
  const interpreter = new Interpreter({ job, program: {}, driver: { openPlain: async (_url, options) => { calls.push(options); return { size: 10 }; } }, api: {} });

  await interpreter.plain("https://example.test/a", true);
  await interpreter.plain("https://example.test/b", true);

  assert.deepEqual(calls.map(({ proxies, proxyIds }) => [proxies[0], proxyIds[0]]), [
    [job.proxies[0], 41], [job.proxies[1], 42],
  ]);
});

test("proxy credentials from a job are included in runtime log redaction", () => {
  const secretProxy = proxy("customer-user", "never-print-this-password", "198.51.100.12");
  const redact = makeRedactor(redactionSecrets({ proxies: [secretProxy] }));
  const result = redact(`failed to open through ${secretProxy}`);
  assert.equal(result.includes("customer-user"), false);
  assert.equal(result.includes("never-print-this-password"), false);
});

test("simple-request proxy blocks and failed ids survive in the interpreter report state", async () => {
  const job = { proxies: [proxy("own-user", "own-private-pass", "198.51.100.13")], proxy_ids: [55], proxy_source: "own", domains: ["example.test"] };
  const interpreter = new Interpreter({ job, program: {}, driver: { openPlain: async () => { throw Object.assign(new Error("request failed"), {
    proxyFailures: [55], proxyBlocks: [{ source: "own", reason: "http_429" }],
  }); } }, api: {} });

  await assert.rejects(interpreter.plain("https://example.test/", true));
  assert.deepEqual([...interpreter.proxyFailures], [55]);
  assert.deepEqual([...interpreter.proxyBlocks.values()], [{ source: "own", reason: "http_429" }]);
});
