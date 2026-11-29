// The AI writes a task's scenario (ADR 094) where the task will run: on our node (Playwright) or in the client's browser
// with the extension (ADR 098). One loop for both: a snapshot of the page → the core's /author (the model) → one action
// tried on the page (a dry, exploring interpreter: nothing is sent) → the next snapshot; «done» brings the program, which
// is test-run dry on a few elements, and an extraction that found nothing sends the model back to fix it.

import { clipJson, makeRedactor, preview, redactionSecrets } from "./values.mjs";

/** Keep a source's navigation, dismissal and reads together so a failed site does not abort later sources. */
export function isolateAuthoredSources(program) {
  const out = [], block = [], steps = [...(Array.isArray(program?.steps) ? program.steps : [])];
  const opens = (step) => step && ["goto", "feed", "fetch", "api", "tgstat", "telemetr", "apify", "youtube"].includes(step.op);
  const hasSource = (step) => opens(step) || ["steps", "then", "else"].some((key) => (step?.[key] || []).some(opens));
  const flush = () => { if (block.length) out.push({ op: "try", steps: block.splice(0), catch: [] }); };
  const start = `${program?.start_url || ""}`;
  const first = steps[0];
  const firstTryOwnsStart = first?.op === "try" && (first.steps || []).some((step) => step?.op === "goto" && step.url === start);
  if (start && !(first?.op === "goto" && first.url === start) && !firstTryOwnsStart) steps.unshift({ op: "goto", url: start });
  for (const step of steps) {
    if (step?.op === "try" && hasSource(step)) { flush(); out.push(step); continue; }
    if (opens(step)) flush();
    else if (block.length && ["push", "decide", "classify", "platform_policy_check", "notify", "return", "stop"].includes(step?.op)) flush();
    if (block.length || opens(step)) block.push(step);
    else out.push(step);
  }
  flush();
  return { ...program, steps: out, ...(start ? { start_url: null } : {}) };
}

/**
 * ctx: {
 *   job,                                  the author job (task_id, run_id, targets, domains, limits.author_steps)
 *   url(), goto(url),                     the current address and opening a page of the task (45 s, domcontentloaded)
 *   snapshot(),                           what the model sees of the page (snapshotInPage)
 *   author(body),                         POST /automation/{task}/author → {status, action?, program?, message?}
 *   interpreter({job, program, dry, explore, itemLimit}) → an Interpreter on the same page
 *   hostAllowed(url, domains), read(ms), sleep(ms), log(m),
 *   enter(), leave()                      optional: the node's window (the model thinks for seconds: others work meanwhile)
 * }
 * Returns the interpreter of the dry run (its log and results go into the report), or null when the core closed the run
 * itself (need_auth / impossible: nothing is reported).
 */
export async function authorScenario(ctx) {
  const { job } = ctx;
  // the model never sees a key of «Ключи доступа»: the snapshot and the results it gets are blanked out
  const redact = makeRedactor(redactionSecrets(job));
  // the variables an exploring action made (an API answer) are there for the next one (a json_list over it)
  let carry = {};
  const enter = ctx.enter || (async () => {}), leave = ctx.leave || (async () => {});
  const target = job.targets?.[0] || job.audience_start_url;
  const here = await ctx.url();
  if (target && (here === "about:blank" || !ctx.hostAllowed(here, job.domains))) await ctx.goto(target);
  await ctx.read(3000);
  const steps = job.limits?.author_steps || 24;
  // seq moves on only with an answer: a request repeated after a lost response carries the same number and the core
  // gives back the answer it already made instead of asking the model again (the snapshot taken anew differs)
  let last = {}, failures = 0, seq = 0;
  for (let turn = 0; turn < steps + 2; turn += 1) {
    await enter();
    const snap = await ctx.snapshot().catch(async (e) => ({ url: await ctx.url().catch(() => ""), error: `${e?.message || e}` }));
    await leave();
    let res;
    // no more than the core keeps of them (Automations::authorTurn: 14000 and 3000), cut after the keys are blanked out
    const body = redact({ run_id: job.run_id, snapshot: snap, last, seq });
    try { res = await ctx.author({ ...body, snapshot: clipJson(body.snapshot, 14000), last: clipJson(body.last, 3000) }); }
    catch (e) { if (++failures > 3) throw e; await ctx.sleep(20000); continue; }
    seq += 1;
    await enter();
    ctx.log(`author: ${res.status}${res.message ? " — " + res.message : ""}`);
    if (res.status === "retry") { if (++failures > 3) throw new Error(res.message || "ИИ недоступен"); await ctx.sleep(30000); continue; }
    if (res.status === "need_auth" || res.status === "need_variables" || res.status === "impossible") return null;
    if (res.status === "done" && res.program) {
      res.program = isolateAuthoredSources(res.program);
      const interp = ctx.interpreter({ job: { ...job, program: res.program }, program: res.program, dry: true, itemLimit: 3 });
      if (res.program.start_url) await ctx.goto(res.program.start_url);
      await interp.run(res.program.steps);
      const problem = interp.extractProblem();
      if (problem && turn < steps) { last = { op: "dry_run", ok: false, error: problem }; ctx.log(`dry: ${problem}`); continue; }
      return interp;
    }
    const action = res.action;
    if (!action) { last = { error: res.message || "действие отклонено: только goto/click/click_text/hover/dismiss/type/press/scroll/wait/wait_until/get/extract_list/extract/back/feed/api/json_list/youtube по сайтам задачи, без отправки" }; continue; }
    const probe = ctx.interpreter({ job: { ...job, state: { ...(job.state || {}), ...carry } }, dry: true, explore: true });
    try {
      await probe.step(action);
      const list = probe.vars[action.into || "items"] || [];
      const out = action.op === "extract_list" || action.op === "feed" || action.op === "json_list" || action.op === "youtube" ? { rows: list.slice(0, 5), count: list.length }
        : action.op === "extract" ? { values: probe.vars[action.into || "detail"] }
        : action.op === "get" ? { value: preview(probe.vars[action.into || "value"]) }
        : action.op === "api" ? { into: action.into || "data", data: preview(probe.vars[action.into || "data"]) } : {};
      if (action.op === "json_list" && probe.extractIssues?.length) out.problem = probe.extractIssues.join(" | ").slice(0, 1500);
      last = { op: action.op, ok: true, url: await ctx.url(), ...out };
      for (const [k, v] of Object.entries(probe.vars)) if (!["params", "targets", "events", "today", "item", "loop"].includes(k)) carry[k] = v;
    } catch (e) {
      last = { op: action.op, ok: false, error: e?.code === "FATAL" ? e.message : `${e?.message || e}`.slice(0, 400) };
      if (e?.code === "API_AUTH") last.api_auth = true;
    }
  }
  throw new Error("ИИ не завершил составление сценария");
}
