import { externalAiCredential, resolveExternalAiTemplates, storeExternalAiFile } from "./external-ai.mjs";

const API = "https://api.together.xyz/v1";
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

function modelName(value, mode) {
  const model = `${value || ""}`.trim() || (mode === "image" ? "black-forest-labs/FLUX.1-schnell" : "Qwen/Qwen3.5-9B");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,179}$/.test(model)) throw new Error("Together AI model name is invalid");
  return model;
}

function getMessages(step, vars) {
  let messages = step.messages ?? [];
  if (typeof messages === "string" && messages.trim()) {
    try { messages = JSON.parse(messages); } catch { throw new Error("Together AI messages must be valid JSON"); }
  }
  messages = resolveExternalAiTemplates(messages, vars);
  if (!Array.isArray(messages) || messages.length > 100) throw new Error("Together AI messages must be a list of at most 100 items");
  const out = [];
  for (const entry of messages) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !["system", "user", "assistant"].includes(entry.role) || typeof entry.content !== "string")
      throw new Error("Together AI messages need a system, user, or assistant role and text content");
    out.push({ role: entry.role, content: entry.content.slice(0, 20000) });
  }
  const prompt = resolveExternalAiTemplates(`${step.prompt || ""}`, vars).trim().slice(0, 20000);
  if (!out.length && prompt) out.push({ role: "user", content: prompt });
  if (!out.length) throw new Error("Together AI chat needs messages or a prompt");
  return out;
}

function imageDimensions(aspect) {
  if (aspect === "16:9") return { width: 1024, height: 576 };
  if (aspect === "9:16") return { width: 576, height: 1024 };
  return { width: 1024, height: 1024 };
}

function decodeImage(data, outputFormat) {
  const encoded = data?.b64_json;
  if (typeof encoded !== "string" || encoded.length < 8 || encoded.length > 22 * 1024 * 1024 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
    throw new Error("Together AI did not return a valid base64 image");
  const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
  if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Together AI image exceeds the 15 MB limit");
  const png = outputFormat === "png" && bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const jpeg = outputFormat !== "png" && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw new Error("Together AI returned an image in an unexpected format");
  return { bytes, mime: png ? "image/png" : "image/jpeg", extension: png ? "png" : "jpg" };
}

/** Run one synchronous Together chat completion or image generation and keep credentials out of task variables/results. */
export async function runTogetherOp(interpreter, step, options = {}) {
  if ((interpreter.place || interpreter.defPlace) !== "server") throw new Error("together_run is available only on the server node");
  const mode = step.mode === "image" ? "image" : "chat";
  const model = modelName(step.model, mode);
  const credential = externalAiCredential(interpreter, "TOGETHER_API_KEY", "api.together.xyz", "Together AI");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const usageRows = (interpreter.togetherUsage ||= []);
  const started = (options.nowImpl || Date.now)();
  let attempted = false;
  try {
    let endpoint, body, timeoutMs;
    if (mode === "image") {
      const prompt = resolveExternalAiTemplates(`${step.prompt || ""}`, interpreter.vars).trim().slice(0, 20000);
      if (!prompt) throw new Error("Together AI image generation needs a prompt");
      endpoint = `${API}/images/generations`;
      body = { model, prompt, n: 1, ...imageDimensions(step.aspect), response_format: "base64", output_format: "jpeg" };
      timeoutMs = 180000;
    } else {
      endpoint = `${API}/chat/completions`;
      const maxTokens = Math.max(1, Math.min(8192, Number(step.max_tokens) || 1024));
      const temperature = Math.max(0, Math.min(1, Number.isFinite(Number(step.temperature)) ? Number(step.temperature) : 0.2));
      body = { model, messages: getMessages(step, interpreter.vars), max_tokens: maxTokens, temperature, stream: false };
      if (step.json_mode === true || `${step.json_mode}` === "true") body.response_format = { type: "json_object" };
      timeoutMs = 120000;
    }
    attempted = true;
    const response = await fetchImpl(endpoint, { method: "POST", headers: { Authorization: `Bearer ${credential.token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`Together AI returned HTTP ${response.status}`);
    let json;
    try { json = await response.json(); } catch { throw new Error("Together AI returned an invalid response"); }
    const durationMs = Math.max(0, (options.nowImpl || Date.now)() - started);
    if (mode === "image") {
      const image = decodeImage(json?.data?.[0], "jpeg");
      const id = typeof json.id === "string" ? json.id.slice(0, 100) : `image-${Date.now()}`;
      const file = await storeExternalAiFile(interpreter, { name: `together-${id}.${image.extension}`, mime: image.mime, bytes: image.bytes });
      const providerUsage = json.usage && typeof json.usage === "object" ? json.usage : {};
      const inputTokens = Math.max(0, Math.floor(Number(providerUsage.prompt_tokens ?? providerUsage.input_tokens) || 0));
      const outputTokens = Math.max(0, Math.floor(Number(providerUsage.completion_tokens ?? providerUsage.output_tokens) || 0));
      const result = { status: "succeeded", mode, model: `${json.model || model}`.slice(0, 180), output: { image: file }, urls: [file], request_id: id,
        usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: Math.max(0, Math.floor(Number(providerUsage.total_tokens) || inputTokens + outputTokens)) }, latency_ms: durationMs };
      usageRows.push({ request_id: id, model: result.model, input_tokens: inputTokens, output_tokens: outputTokens, purpose: "image_generation", status: result.status, latency_ms: durationMs, key_source: credential.key_source });
      interpreter.vars[step.into || "together"] = result;
      return result;
    }
    const choice = json?.choices?.[0];
    if (!choice || !choice.message || !Object.prototype.hasOwnProperty.call(choice.message, "content")) throw new Error("Together AI returned no chat choice");
    const providerUsage = json.usage && typeof json.usage === "object" ? json.usage : {};
    const inputTokens = Math.max(0, Math.floor(Number(providerUsage.prompt_tokens ?? providerUsage.input_tokens) || 0));
    const outputTokens = Math.max(0, Math.floor(Number(providerUsage.completion_tokens ?? providerUsage.output_tokens) || 0));
    const result = { status: "succeeded", mode, model: `${json.model || model}`.slice(0, 180), output: choice.message.content,
      finish_reason: typeof choice.finish_reason === "string" ? choice.finish_reason.slice(0, 80) : null,
      request_id: typeof json.id === "string" ? json.id.slice(0, 100) : null,
      usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: Math.max(0, Math.floor(Number(providerUsage.total_tokens) || inputTokens + outputTokens)) }, latency_ms: durationMs };
    usageRows.push({ request_id: result.request_id, model: result.model, input_tokens: inputTokens, output_tokens: outputTokens, purpose: "together_run", status: result.status, latency_ms: durationMs, key_source: credential.key_source });
    interpreter.vars[step.into || "together"] = result;
    return result;
  } catch (error) {
    if (attempted) usageRows.push({ model, input_tokens: 0, output_tokens: 0, purpose: mode === "image" ? "image_generation" : "together_run", status: "failed", latency_ms: Math.max(0, (options.nowImpl || Date.now)() - started), key_source: credential.key_source });
    throw error;
  }
}
