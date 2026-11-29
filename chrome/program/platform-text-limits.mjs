export const PLATFORM_TEXT_LIMITS = Object.freeze({ threads: 500 });

const urls = (text) => [...`${text || ""}`.matchAll(/https?:\/\/[^\s<>"']+/giu)].map(([url]) => url.replace(/[),.!?]+$/u, ""));

/** Rewrite an over-limit text once. Never truncate or silently drop required links. */
export async function fitTextToLimit(text, { label = "Текст", limit, rewrite } = {}) {
  const raw = `${text ?? ""}`;
  const original = raw.trim();
  if (!limit || [...raw].length <= limit) return raw;
  if (typeof rewrite !== "function") throw new Error(`${label}: текст длиннее ${limit} знаков (${[...original].length}); ИИ не смог выполнить сокращение.`);
  const requiredUrls = urls(original);
  const fixed = `${await rewrite(original, limit, requiredUrls) ?? ""}`.trim();
  if (!fixed || [...fixed].length > limit) throw new Error(`${label}: после одной попытки ИИ текст всё ещё длиннее ${limit} знаков; публикация остановлена.`);
  const fixedUrls = urls(fixed);
  if (requiredUrls.some((url) => !fixedUrls.includes(url))) throw new Error(`${label}: ИИ удалил или изменил ссылку при сокращении; публикация остановлена.`);
  return fixed;
}

export function fitPlatformText(text, { platform, rewrite, limit = PLATFORM_TEXT_LIMITS[platform] } = {}) {
  return fitTextToLimit(text, { label: platform, limit, rewrite });
}
