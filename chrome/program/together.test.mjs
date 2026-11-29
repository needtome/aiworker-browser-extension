import test from "node:test";
import assert from "node:assert/strict";
import { runTogetherOp } from "./together.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function interpreter({ token = "tenant-together-private-key-2381", shared = null, file = async () => ({ url: "https://files.test/private/output.jpg" }) } = {}) {
  return { place: "server", defPlace: "server", vars: { item: { prompt: "A red boat", name: "Captain Ada" } },
    secrets: token ? { TOGETHER_API_KEY: token } : {}, job: { shared_keys: shared ? { TOGETHER_API_KEY: shared } : {} }, api: { file }, log: () => {} };
}

test("together_run sends a templated JSON chat request and prefers the account key", async () => {
  const requests = [], shared = { host: "api.together.xyz", hosts: ["api.together.xyz"], value: "platform-private-key-9552", budget: 0, used: 0, ref: 54 };
  const interp = interpreter({ shared });
  const fetchImpl = async (url, options) => {
    requests.push({ url: `${url}`, options });
    return json({ id: "chat-1", model: "Qwen/Qwen3.5-9B", choices: [{ finish_reason: "stop", message: { content: "{\"ok\":true}" } }],
      usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } });
  };

  const result = await runTogetherOp(interp, { prompt: "Summarize {{item.name}}: {{item.prompt}}", model: "Qwen/Qwen3.5-9B", max_tokens: 88, temperature: 0.3, json_mode: true, into: "answer" }, { fetchImpl });

  assert.equal(requests[0].url, "https://api.together.xyz/v1/chat/completions");
  assert.equal(requests[0].options.headers.Authorization, "Bearer tenant-together-private-key-2381");
  const body = JSON.parse(requests[0].options.body);
  assert.deepEqual(body.messages, [{ role: "user", content: "Summarize Captain Ada: A red boat" }]);
  assert.equal(body.max_tokens, 88);
  assert.equal(body.temperature, 0.3);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(result.output, "{\"ok\":true}");
  assert.deepEqual(result.usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 });
  assert.equal(interp.vars.answer, result);
  assert.equal(interp.togetherUsage[0].key_source, "tenant");
  assert.equal(shared.used, 0, "an account key leaves the shared platform allowance untouched");
  assert.equal(JSON.stringify(result).includes("tenant-together-private-key-2381"), false);
});

test("together_run reserves one authorized shared-key call and reports its usage", async () => {
  const shared = { host: "api.together.xyz", hosts: ["api.together.xyz"], value: "platform-private-key-6842", budget: 2, used: 0, ref: 77 };
  const interp = interpreter({ token: "", shared });
  let authorization = "";
  const result = await runTogetherOp(interp, { prompt: "{{item.prompt}}", model: "Qwen/Qwen3.5-9B" }, {
    fetchImpl: async (_url, options) => { authorization = options.headers.Authorization; return json({ id: "chat-platform-1", model: "Qwen/Qwen3.5-9B",
      choices: [{ finish_reason: "stop", message: { content: "done" } }], usage: { prompt_tokens: 2, completion_tokens: 1 } }); },
  });

  assert.equal(result.output, "done");
  assert.equal(authorization, "Bearer platform-private-key-6842");
  assert.equal(shared.used, 1);
  assert.equal(interp.togetherUsage[0].key_source, "platform");
  assert.equal(interp.togetherUsage[0].input_tokens, 2);
});

test("together_run stores base64 image output privately and reports the configured default model", async () => {
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
  const files = [];
  const interp = interpreter({ file: async (file) => { files.push(file); return { url: "https://files.test/private/generated.jpg" }; } });
  let request;
  const result = await runTogetherOp(interp, { mode: "image", prompt: "{{item.prompt}}", aspect: "9:16", into: "picture" }, {
    fetchImpl: async (url, options) => { request = { url: `${url}`, options }; return json({ id: "image-2", model: "black-forest-labs/FLUX.1-schnell", data: [{ b64_json: Buffer.from(jpeg).toString("base64") }] }); },
  });

  assert.equal(request.url, "https://api.together.xyz/v1/images/generations");
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, "black-forest-labs/FLUX.1-schnell");
  assert.equal(body.width, 576);
  assert.equal(body.height, 1024);
  assert.equal(body.response_format, "base64");
  assert.equal(body.output_format, "jpeg");
  assert.deepEqual(files[0].data, Buffer.from(jpeg).toString("base64"));
  assert.deepEqual(result.output.image, { url: "https://files.test/private/generated.jpg", name: "together-image-2.jpg", mime: "image/jpeg", size: 4 });
  assert.equal(JSON.stringify(result).includes(Buffer.from(jpeg).toString("base64")), false);
  assert.equal(JSON.stringify(result).includes("api.together.xyz"), false);
  assert.equal(interp.vars.picture, result);
  assert.equal(interp.togetherUsage[0].purpose, "image_generation");
});
