const DAY_MS = 86_400_000;

function timestamp(value, nowMs) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const relative = text.match(/^(\d+)\s*(seconds?|secs?|sec|minutes?|mins?|min|hours?|hrs?|hr|days?|day|weeks?|week|months?|month|years?|year|d|h|w|mo|y|секунд[ауы]?|минут[ауы]?|мин|час(?:а|ов)?|ч|дн(?:я|ей)?|день|д|недел[яиюь]|н|месяц[аев]?|год(?:а|лет)?|г)(?:$|\s|[,])/iu);
  if (relative) {
    const n = Number(relative[1]);
    const unit = relative[2].toLowerCase();
    const factor = /sec|секунд/u.test(unit) ? 1000 : /min|минут/u.test(unit) ? 60_000 : /hour|hr|час/u.test(unit) ? 3_600_000
      : /week|недел|^w$|^н$/u.test(unit) ? 7 * DAY_MS : /month|месяц|^mo$/u.test(unit) ? 30 * DAY_MS
        : /year|год|^y$|^г$/u.test(unit) ? 365 * DAY_MS : /^d$|^д$/u.test(unit) ? DAY_MS : DAY_MS;
    return nowMs - n * factor;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Keep all rows for only_new bookkeeping; label ineligible rows so templates never judge or notify them. */
export function gateCommentRows(rows, maxAgeDays = 30, nowMs = Date.now(), ownerAuthor = "") {
  const days = Math.max(1, Math.min(3650, Number(maxAgeDays) || 30));
  const cutoff = nowMs - days * DAY_MS;
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const at = timestamp(row?.created_at || row?.published_at || row?.date || row?.time, nowMs);
    const replyAuthors = `${row?.owner_reply_authors || ""}`.toLocaleLowerCase();
    const owner = `${ownerAuthor || ""}`.replace(/^@/u, "").toLocaleLowerCase();
    const answered = row?.owner_replied === true || (owner !== "" && replyAuthors.includes(owner));
    const reason = row?.skip_reason || (answered ? "owner_replied" : at === null ? "unknown_age" : at < cutoff ? "too_old" : "");
    return { ...row, collect_status: reason ? "skip" : "eligible", collect_skip_reason: reason };
  });
}
