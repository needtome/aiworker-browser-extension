import { BID_TARGET_MARKERS } from "./bid-target-markers.mjs";

const norm = (value) => `${value || ""}`.replace(/\s+/g, " ").trim().toLocaleLowerCase();

function siteFor(url) {
  try {
    const host = new URL(`${url || ""}`).hostname.toLowerCase().replace(/^www\./, "");
    return Object.keys(BID_TARGET_MARKERS).find((site) => host === site || host.endsWith(`.${site}`)) || "";
  } catch { return ""; }
}

function statusValue(text, labels) {
  const lines = `${text || ""}`.replace(/\r/g, "").split("\n").map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const wanted = new Set(labels.map(norm));
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const colon = line.indexOf(":");
    const label = norm(colon >= 0 ? line.slice(0, colon) : line);
    if (wanted.has(label)) return ((colon >= 0 ? line.slice(colon + 1) : "").trim() || lines[i + 1] || "").trim();
  }
  return "";
}

function marker(text, values) {
  const haystack = norm(text);
  return values.find((value) => haystack.includes(norm(value))) || "";
}

/** Classify a known freelance marketplace target when navigation or a send step cannot reach its bid form. */
export function classifyBidTarget({ url, status, pageState, pageHttpError = false, errorCode = "", text = "" } = {}) {
  const site = siteFor(url), rules = BID_TARGET_MARKERS[site];
  if (!rules) return null;

  const httpStatus = Number(status);
  const statusIsError = Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 499;
  const pageIsHttpError = pageHttpError || /^(?:page_)?http_error$/i.test(`${pageState || ""}`) || /PAGE_HTTP_ERROR/i.test(`${errorCode || ""}`);
  if (statusIsError || pageIsHttpError) {
    const detail = statusIsError ? `HTTP ${httpStatus}` : "страница HTTP-ошибки";
    return { status: "skipped", kind: "removed", reason: `Пропущено: проект удалён до отправки (${detail})` };
  }

  const removed = marker(text, rules.removedMarkers);
  if (removed) return { status: "skipped", kind: "removed", reason: `Пропущено: проект удалён до отправки («${removed}»)` };

  const currentStatus = statusValue(text, rules.statusLabels);
  const currentStatusNorm = norm(currentStatus);
  const open = rules.openStatuses.some((value) => currentStatusNorm === norm(value));
  const closed = marker(text, rules.closedMarkers);
  if (open) return null;
  if (closed || (site === "freelancehunt.com" && currentStatus)) {
    const detail = currentStatus || closed;
    return { status: "skipped", kind: "closed", reason: `Пропущено: проект закрыт для ставок до отправки («${detail.slice(0, 100)}»)` };
  }
  return null;
}

