export const SHOW_AI_WINDOW_ON_TOP_KEY = "show_ai_window_on_top";

export async function showAiWindowOnTop(ext) {
  try { return (await ext?.storage?.local?.get?.(SHOW_AI_WINDOW_ON_TOP_KEY))?.[SHOW_AI_WINDOW_ON_TOP_KEY] === true; }
  catch { return false; }
}
