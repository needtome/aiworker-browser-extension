import { template } from "./values.mjs";

async function requestReferenceImage(api, stepPath, payload) {
  const result = await api?.ai?.({ instruction: "", data: { image_from_reference: payload }, step_path: stepPath });
  if (!result || result.status === "failed" || result.error) throw new Error(result?.error || "сервер генерации изображения по референсам не ответил");
  return result;
}

async function waitReferenceImage(api, interpreter, stepPath, job) {
  if (job.status === "done" && job.url) return job;
  if (!job.job_id || !["pending", "claimed"].includes(job.status)) throw new Error(job.error || "задание изображения по референсам не создано");
  const deadline = Date.now() + 320000;
  while (Date.now() < deadline) {
    interpreter.checkStop();
    await new Promise((resolve) => setTimeout(resolve, 1800));
    const status = await requestReferenceImage(api, stepPath, { action: "status", job_id: job.job_id });
    if (status.status === "done" && status.url) return status;
    if (status.status === "failed" || status.status === "cancelled") throw new Error(status.error || "генерация изображения по референсам не выполнена");
  }
  throw new Error("генерация изображения по референсам превысила ожидание 320 секунд");
}

/** Generate one scene image from private, tenant-scoped persona references through the Codex CLI worker. */
export async function runReferenceImageOp(interpreter, step) {
  const into = step.into || "image";
  if (interpreter.dry || interpreter.explore || interpreter.readOnly || interpreter.trace) {
    interpreter.vars[into] = { status: "skipped", reason: "пробный прогон не запускает генерацию изображения" };
    interpreter.log("генерация по референсам пропущена в пробном прогоне");
    return;
  }
  if (interpreter.place !== "server") throw new Error("шаг image_from_reference работает только на серверном узле");
  const stepPath = step?._template?.step_path || step?._p || interpreter.currentStep?.aiPath || interpreter.currentStep?.path;
  if (!stepPath) throw new Error("не удалось определить путь шага image_from_reference");
  const resolve = (value) => String(interpreter.redact(typeof value === "string" ? template(value, interpreter.vars) : value ?? "")).trim();
  const prompt = resolve(step.prompt);
  if (!prompt) throw new Error("опишите место, одежду и действие для новой сцены");
  const aspect = ["1:1", "9:16", "16:9"].includes(step.aspect) ? step.aspect : "1:1";
  const check = await requestReferenceImage(interpreter.api, stepPath, { action: "check", aspect });
  if (check.status !== "ready" || check.available === false) throw new Error(check.error || "Codex CLI image worker недоступен");
  interpreter.progress?.(true);
  const created = await requestReferenceImage(interpreter.api, stepPath, { action: "create", prompt, aspect });
  const image = await waitReferenceImage(interpreter.api, interpreter, stepPath, created);
  let host = "";
  try {
    const parsed = new URL(image.url);
    const allowed = Array.isArray(image.download_hosts) ? image.download_hosts : [];
    if (parsed.protocol !== "https:" || !allowed.includes(parsed.hostname)) throw new Error();
    host = parsed.hostname;
  } catch { throw new Error("сервер вернул небезопасную ссылку на изображение"); }
  if (interpreter.job && host) interpreter.job.files_host = host;
  interpreter.vars[into] = { status: image.status, job_id: image.job_id, url: image.url, provider: image.provider, cached: !!image.cached };
  interpreter.log("изображение по референсам создано (задание #" + image.job_id + ")");
}
