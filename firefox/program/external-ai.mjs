import { template, toBase64 } from "./values.mjs";

export function resolveExternalAiTemplates(value, vars, depth = 0) {
  if (depth > 30) throw new Error("External AI input nesting is too deep");
  if (typeof value === "string") return template(value, vars);
  if (Array.isArray(value)) return value.map((entry) => resolveExternalAiTemplates(entry, vars, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveExternalAiTemplates(entry, vars, depth + 1)]));
  return value;
}

/** Account key first; the injected shared key is host-checked and its call is included in shared_calls. */
export function externalAiCredential(interpreter, secretName, host, provider) {
  const own = `${interpreter.secrets?.[secretName] || ""}`;
  if (own) return { token: own, key_source: "tenant" };
  const shared = interpreter.job?.shared_keys?.[secretName];
  if (!shared) throw new Error(`Connect ${secretName} in the account API integrations`);
  if (shared.host !== host || !Array.isArray(shared.hosts) || !shared.hosts.includes(host)) throw new Error(`${provider} platform key is not authorized for this host`);
  if (shared.busy) throw new Error(shared.exhausted || `The shared ${provider} key is busy; retry later`);
  if (!shared.value) throw new Error(shared.exhausted || `The shared ${provider} key allowance is exhausted; connect an account key`);
  if ((Number(shared.used) || 0) >= (Number(shared.budget) || 0)) throw new Error(shared.exhausted || `The shared ${provider} key allowance is exhausted`);
  shared.used = (Number(shared.used) || 0) + 1;
  return { token: shared.value, key_source: "platform", shared };
}

/** Save provider media through the task's private file API; never expose a provider's expiring URL as a task result. */
export async function storeExternalAiFile(interpreter, { name, mime, bytes }) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (!data.byteLength) throw new Error("External AI provider returned an empty file");
  const stored = interpreter.api?.file ? await interpreter.api.file({ name, mime, data: toBase64(data) }) : null;
  if (!stored?.url) throw new Error(stored?.error || "Could not store external AI output in private task storage");
  return { url: stored.url, name, mime, size: data.byteLength };
}
