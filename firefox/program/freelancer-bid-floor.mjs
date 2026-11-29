/**
 * Freelancer.com bid floor (owner 17.11.2026): a bid costs what other bidders ask on the project; when their price is not
 * visible it is the middle of the budget range, never its lower bound. A bid below the floor is dumping (the Freelancehunt
 * account was banned for it on 14.11.2026), so it is not sent.
 */
export const FREELANCER_BID_FLOOR_SHARE = 0.9;
const NUMBER = "\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?";

function amount(value) {
  const number = Number(`${value ?? ""}`.replace(/,/gu, ""));
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** The price other bidders ask on the project page (or on its listing card), else the middle of its budget range. */
export function freelancerBidReference({ text = "", card = "" } = {}) {
  const page = `${text}`, listing = `${card}`;
  const header = page.match(new RegExp(`(?:average bid|средняя ставка|середня ставка)\\s*[^\\d\\s]{0,4}\\s?(${NUMBER})\\s*([A-Z]{3})?`, "iu"))
    || listing.match(new RegExp(`(?:^|[^\\d.,])(${NUMBER})\\s*([A-Z]{3})?(?:\\s*per hour)?\\s*(?:average bid|средняя ставка|середня ставка)`, "iu"));
  // the range printed right under «Project Details» on the page or after «Budget» on the card; both have the same form
  const range = page.match(new RegExp(`project details\\s*[^\\d\\s]{0,4}\\s?(${NUMBER})\\s*[–—-]\\s*[^\\d\\s]{0,4}\\s?(${NUMBER})\\s*([A-Z]{3})?`, "iu"))
    || listing.match(new RegExp(`budget\\s*[^\\d\\s]{0,4}\\s?(${NUMBER})\\s*[–—-]\\s*[^\\d\\s]{0,4}\\s?(${NUMBER})\\s*([A-Z]{3})?`, "iu"));
  const average = amount(header?.[1]), low = amount(range?.[1]), high = amount(range?.[2]);
  const currency = `${header?.[2] || range?.[3] || ""}`.toUpperCase() || null;
  if (average !== null) return { value: average, source: "project_average", currency };
  if (low !== null && high !== null) return { value: Math.round((low + high) * 50) / 100, source: "budget_middle", currency };
  return { value: null, source: "unknown", currency };
}

/** Why a bid of this price must not be sent, or null when it may go. */
export function freelancerBidRefusal(price, reference) {
  if (!(reference?.value > 0)) return "Ставка не отправлена: на странице Freelancer не видно ни средней ставки, ни диапазона бюджета — цену не с чем сверить.";
  if (!(Number(price) > 0)) return "Ставка не отправлена: сумма в форме Freelancer не прочитана.";
  const floor = Math.round(reference.value * FREELANCER_BID_FLOOR_SHARE * 100) / 100;
  if (Number(price) >= floor) return null;
  const base = reference.source === "project_average" ? "средней ставки проекта" : "середины бюджета проекта";
  return `Ставка не отправлена: ${price} ниже ${Math.round(FREELANCER_BID_FLOOR_SHARE * 100)}% ${base} (${reference.value}${reference.currency ? ` ${reference.currency}` : ""}) — демпинг запрещён владельцем.`;
}
