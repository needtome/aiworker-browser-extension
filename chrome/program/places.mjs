// ADR 136: where a step runs. A step (or a block, whose steps inherit it) may carry where: "server" | "client_browser";
// without it a step runs where the task says (params.run_on). Only the steps that work on a page or call a site from the
// runtime are bound to a place; the program's own logic (if on variables, for_each, decide, classify, save, ai…) runs wherever the
// run is at that moment, so a loop does not go back and forth between the executors for nothing. The same rules live in
// laravel/app/Automation/Program.php (PLACE_OPS, places, startPlace) — ProgramPlacesTest compares the two lists.
//
// Browser-agnostic: imported by the interpreter on the node and in the extension.

export const PLACES = ["server", "client_browser"];

/** Steps bound to a place: the page in the executor's browser, or a request made from the executor itself. */
export const PLACE_OPS = new Set(["goto", "back", "reload", "check_auth", "auth_check", "site_lookup", "crewell_search", "page_state", "page_html", "dismiss", "dismiss_overlays", "click", "click_text", "type", "set_value", "clear", "select", "check", "press", "hover", "mouse", "scroll", "ai_fill_form", "persona_audit", "persona_reply", "await_user", "audience_rows", "audience_row_status", "vault_generate_password", "vault_fill_login", "await_owner", "await_email", "email_confirm_wait", "demo_chat", "email_send", "email", "microsoft_meeting", "site_read", "site_write", "web_mentions", "web_search", "threads_comments_read", "threads_reply_post", "dialog_inbound", "dialog_unread_check", "wait", "wait_until", "get", "extract", "extract_list", "feed", "fetch", "storage_get", "open_tab", "close_tab", "download", "upload", "screenshot", "api", "stripe_setup", "currency_rates", "freelancehunt_bid_pricing", "tgstat", "telemetr", "apify", "video_from_text", "video_compose", "video_broll", "image_from_reference", "carousel_render", "youtube_upload", "youtube_comments_collect", "youtube_comment_reply", "instagram_publish", "threads_publish", "linkedin_post", "tiktok_publish", "youtube_transcript", "transcribe", "replicate_run", "together_run", "video_generate", "video_talking"]);

/** A condition that reads the page (an element, its text, the address) binds its step («Если», «Повторять», «Отобрать») too. */
export const pageCond = (c) => !!(c && typeof c === "object" && (c.selector || c.text || c.url));

export function bound(s) {
  // Threads' phone forms use the normal program but run in ADR 555's phone lane, with no browser binding.
  if (s?.where === "phone" && ["threads_comments_read", "threads_reply_post"].includes(s.op)) return false;
  return !!s && (PLACE_OPS.has(s.op) || (["if", "repeat", "filter", "wait_until"].includes(s.op) && pageCond(s.cond)));
}

export const placeName = (v) => (PLACES.includes(v) ? v : null);

/**
 * Every bound step of a program with its place, in the order a run meets them (procedures through their «call», the
 * respond procedure of a send run first). fn(step, place) → true stops the walk.
 */
export function walkPlaces(program, def = "server", fn = () => false, { send = false } = {}) {
  const procs = program?.procedures || {};
  const walk = (steps, inh, calls) => {
    for (const s of Array.isArray(steps) ? steps : []) {
      if (!s || typeof s !== "object") continue;
      const at = placeName(s.where) || inh;
      if (bound(s) && fn(s, at)) return true;
      if (s.op === "call" && Array.isArray(procs[s.name]) && !calls.includes(s.name) && walk(procs[s.name], at, [...calls, s.name])) return true;
      for (const b of ["steps", "then", "else", "catch"]) if (Array.isArray(s[b]) && walk(s[b], at, calls)) return true;
    }
    return false;
  };
  const d = placeName(def) || "server";
  if (send) return walk(procs.respond, d, ["respond"]);
  if (walk(program?.steps, d, [])) return true;
  // a procedure no step calls (respond of «Отправить одобренные») runs from the task's place
  for (const [name, p] of Object.entries(procs)) if (walk(p, d, [name])) return true;
  return false;
}

/** The places the program's bound steps need: one — the whole run is there; two — a mixed run, handed over between them. */
export function programPlaces(program, def = "server") {
  const out = new Set();
  walkPlaces(program, def, (s, at) => { out.add(at); return false; });
  return [...out];
}

/** Where a run starts: the place of its first bound step (the start page opens there too); the task's place without one. */
export function startPlace(program, def = "server", { send = false } = {}) {
  let first = null;
  walkPlaces(program, def, (s, at) => { first = at; return true; }, { send });
  return first || placeName(def) || "server";
}
