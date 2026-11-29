/** Operations allowed in a synthetic authentication verification run. */
export const VERIFY_READ_OPS = new Set(["goto", "check_auth"]);

/** Keep auth checks to the exact two-step contract before either runtime opens the task page. */
export function verifyReadOnlyProgram(program) {
  const auth = program?.auth_check;
  if (!program || program.start_url !== null || typeof auth?.selector !== "string" || !auth.selector.trim()
    || Object.keys(program).some((key) => !["start_url", "auth_check", "steps"].includes(key))) return false;
  if (Object.keys(auth).some((key) => !["selector", "present", "timeout", "message"].includes(key))) return false;
  if ("present" in auth && typeof auth.present !== "boolean") return false;
  if ("timeout" in auth && (!Number.isInteger(auth.timeout) || auth.timeout < 1 || auth.timeout > 60)) return false;
  if ("message" in auth && typeof auth.message !== "string") return false;
  if (!Array.isArray(program.steps) || program.steps.length !== 2) return false;
  const [open, check] = program.steps;
  let safeUrl = false;
  try { const url = new URL(open?.url); safeUrl = ["http:", "https:"].includes(url.protocol) && !!url.hostname; } catch {}
  return open?.op === "goto" && safeUrl && Object.keys(open).every((key) => ["op", "url"].includes(key))
    && check?.op === "check_auth" && Object.keys(check).every((key) => key === "op")
    && program.steps.every((step) => VERIFY_READ_OPS.has(step.op));
}
