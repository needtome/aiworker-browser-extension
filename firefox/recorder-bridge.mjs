import { RECORDER_CHROME_ID, RECORDER_FIREFOX_ID } from "./recorder-config.mjs";

const ACTIONS = Object.freeze({
  recording_start: "recording_start", recording_status: "status", recording_marker: "marker", recording_chapter: "chapter",
  recording_caption: "caption", recording_pause: "pause", recording_resume: "resume", recording_snapshot: "snapshot",
  recording_restart: "restart", recording_stop_save: "stop_save",
  recording_settings: "recording_settings", recording_microphone: "recording_microphone", recording_music: "recording_music",
  recording_sfx: "recording_sfx", recording_voice_captions: "recording_voice_captions", recording_translate: "recording_translate",
  recording_speak: "recording_speak", recording_subtitle_export: "recording_subtitle_export", recording_overlay: "recording_overlay",
  recording_element_picker: "recording_element_picker", recording_highlight: "recording_highlight", recording_zoom: "recording_zoom",
  recording_zoom_out: "recording_zoom_out", recording_cursor: "recording_cursor", recording_broll_insert: "recording_broll_insert",
  recording_files: "recording_files", recording_upload: "recording_upload", recording_time_limit: "recording_time_limit", recording_speed: "recording_speed",
  recording_keystroke: "recording_keystroke", recording_click_flash: "recording_click_flash",
});

export async function runRecorderBridge(ext, action, args = {}) {
  const recorderAction = ACTIONS[action];
  if (!recorderAction) throw Object.assign(new Error(`Unsupported recorder action: ${action}`), { code: "invalid_argument" });
  if (Array.isArray(args) && args.length === 0) args = {};
  if (!args || typeof args !== "object" || Array.isArray(args)) throw Object.assign(new Error("Recorder arguments must be an object"), { code: "invalid_argument" });
  const keys = Object.keys(args);
  const allowedKeys = action === "recording_marker" || action === "recording_chapter" ? ["label"] : action === "recording_caption" ? ["text", "durationMs", "language", "translatedText"] : {
    recording_start:["tabId","url"],
    recording_settings:["settings"], recording_microphone:["deviceId","gain"], recording_music:["gain","ducking","duckingFloor"], recording_sfx:["effect"],
    recording_voice_captions:["enabled","language","translateTo"], recording_translate:["index","language"], recording_speak:["text","voice"],
    recording_subtitle_export:["language"], recording_overlay:["keys","clickFlash","animatedCursor","badge","stats","logoDataUrl"],
    recording_element_picker:[], recording_highlight:["x","y","width","height","durationMs"], recording_zoom:["x","y","scale","durationMs"],
    recording_zoom_out:[], recording_cursor:["x","y"], recording_broll_insert:["fileId","startMs","durationMs","fit"], recording_files:[],
    recording_upload:[], recording_time_limit:["minutes"], recording_speed:["speed"], recording_keystroke:["key"], recording_click_flash:["x","y"],
  }[action] || [];
  if (keys.some((key) => !allowedKeys.includes(key))) throw Object.assign(new Error(`Unexpected ${action} argument`), { code: "invalid_argument" });
  if (action === "recording_start") {
    const validTabId = Number.isSafeInteger(args.tabId) && args.tabId >= 0;
    let validUrl = false;
    try { const url = new URL(args.url); validUrl = typeof args.url === "string" && args.url.length <= 4096 && ["http:", "https:"].includes(url.protocol); } catch {}
    if (keys.length !== 1 || (!validTabId && !validUrl)) throw Object.assign(new Error("recording_start requires tabId or an http(s) url"), { code: "invalid_argument" });
  }
  if (["recording_marker", "recording_chapter"].includes(action) && args.label !== undefined && (typeof args.label !== "string" || args.label.length > 120)) throw Object.assign(new Error("label must be at most 120 characters"), { code: "invalid_argument" });
  if (action === "recording_caption" && (typeof args.text !== "string" || args.text.length > 2000)) throw Object.assign(new Error("text must be at most 2000 characters"), { code: "invalid_argument" });
  if (action === "recording_caption" && args.durationMs !== undefined && (!Number.isFinite(args.durationMs) || args.durationMs < 500 || args.durationMs > 30000)) throw Object.assign(new Error("durationMs must be between 500 and 30000"), { code: "invalid_argument" });
  if (action === "recording_caption" && args.language !== undefined && (typeof args.language !== "string" || args.language.length > 32)) throw Object.assign(new Error("language must be at most 32 characters"), { code: "invalid_argument" });
  const firefox = Boolean(ext.runtime.getManifest?.().browser_specific_settings?.gecko);
  try {
    const response = await ext.runtime.sendMessage(firefox ? RECORDER_FIREFOX_ID : RECORDER_CHROME_ID,
      { namespace: "aiworker-recorder", action: recorderAction, payload: args });
    if (response?.error === "forbidden_sender") throw Object.assign(new Error("Recorder rejected this AI Worker extension ID"), { code: "recorder_bridge_forbidden" });
    if (!response?.ok) throw Object.assign(new Error(response?.message || response?.result?.message || response?.error || "Recorder request failed"), { code: response?.error || "recorder_unavailable" });
    return response;
  } catch (error) {
    if (error?.code) throw error;
    if (error?.message && !/receiving end|could not establish connection|no matching message handler|message port closed/i.test(error.message)) throw error;
    return { ok: false, installed: false, error: "recorder_not_installed", message: "Recorder not installed" };
  }
}

export const RECORDER_ACTIONS = Object.freeze(Object.keys(ACTIONS));
