const CURRENCY = /(?:UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu;
const CODES = { "грн": "UAH", "₴": "UAH", "$": "USD", "€": "EUR", "£": "GBP" };

const HIDDEN = /(?:bids?|ставк|пропозиц).{0,100}(?:hidden|visible to premium|only premium|прихован|видно преміум|видны только премиум|доступны премиум)/iu;

function amount(value) {
  const normalized = `${value}`.replace(/[\u00a0\s]/gu, "").replace(/,(?=\d{1,2}$)/u, ".").replace(/,/gu, "");
  const number = Number(normalized);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The owner's price (17.11.2026): the average of the other visible bids; a few very high bids may not lift it above the budget or the median. */
function averageBid(values, budget) {
  const middle = median(values);
  if (middle === null) return null;
  // four offers and more: a price over five times or under a fifth of the median is not an offer for this work
  const usual = values.length >= 4 ? values.filter((value) => value <= middle * 5 && value >= middle / 5) : values;
  const average = usual.reduce((sum, value) => sum + value, 0) / usual.length;
  return budget !== null && average > budget ? Math.min(average, Math.max(budget, middle)) : average;
}

function roundedUp(value, currency) {
  const increment = currency === "UAH" ? 10 : currency === "USD" ? 5 : 1;
  return Math.ceil(value / increment) * increment;
}

/** Parse the visible bid list, convert to the form currency and choose a median (or, with statistic «average», the average) that never rounds below it. */
export function calculateFreelancehuntBidPricing({ text = "", currency = "UAH", rates = [], budget = "", fallback = "", minimum = "", rule = "median", statistic = "", bids = [] } = {}) {
  const pageText = `${text}`.replace(/<\/?(?:section|article|div|p|h[1-6]|li|br|main|button)[^>]*>/giu, "\n").replace(/<[^>]*>/gu, " ").replace(/&nbsp;/giu, " ").replace(/&amp;/giu, "&");
  const formCurrency = pageText.match(/(?:cost|price|budget|bid amount|amount|ціна|вартість|сум[аы])[^\n]{0,100}?(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu)?.[1] || "UAH";
  const targetRaw = `${currency}`.trim() || formCurrency;
  const target = CODES[targetRaw.toLowerCase()] || targetRaw.toUpperCase();
  const heading = pageText.split(/\r?\n/u).findIndex((line) => /^\s*(?:bids?|proposals?|ставки|пропозиції|предложения)\b/iu.test(line));
  const bidText = heading >= 0 ? pageText.split(/\r?\n/u).slice(heading + 1).join("\n") : "";
  const rateMap = new Map([["UAH", 1], ...((Array.isArray(rates) ? rates : []).map((row) => [`${row.cc || row.code || ""}`.toUpperCase(), Number(row.rate)]))]);
  const rows = [];
  const toTarget = (value, source) => {
    if (source === target) return value;
    if (!rateMap.has(source) || !rateMap.has(target)) throw new Error(`Missing currency rate for visible Freelancehunt bid: ${source} to ${target}`);
    return value * rateMap.get(source) / rateMap.get(target);
  };
  // The proposal cards of the live page: they sit in a hidden tab, so the page's visible text never contains them (24.11.2026).
  for (const card of Array.isArray(bids) ? bids : []) {
    const match = `${card || ""}`.match(/(?:budget|бюджет|вартість|ставка|стоимость)\s*:?\s*(\d{1,3}(?:[\s\u00a0\u202f,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu);
    const value = amount(match?.[1]);
    if (!value) continue;
    const day = `${card}`.slice(match.index).match(/(?:deadline|термін|терміни|срок|сроки)\s*:?\s*(\d{1,3})(?!\d)/iu);
    rows.push({ price: toTarget(value, CODES[match[2].toLowerCase()] || match[2].toUpperCase()), days: day ? Number(day[1]) : null });
  }
  const cardRows = rows.length;
  if (rule === "median" && Array.isArray(bids) && bids.length && !cardRows && !HIDDEN.test(`${pageText}\n${bids.join("\n")}`))
    throw new Error(`Freelancehunt: на странице ${bids.length} ставок, но их цены не прочитаны — ставка не отправлена, чтобы не ушла заниженная цена`);
  for (const line of cardRows ? [] : bidText.split(/\r?\n/u)) {
    const match = line.match(/(?:^|[^\d])((?:\d{1,3}(?:[\s\u00a0,]\d{3})+|\d+)(?:[.,]\d{1,2})?)\s*(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)(?:\b|$)/iu)
      || line.match(/(?:^|\s)(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)\s*((?:\d{1,3}(?:[\s\u00a0,]\d{3})+|\d+)(?:[.,]\d{1,2})?)(?:\b|$)/iu);
    if (!match) continue;
    const prefixCurrency = /^[\s]*(?:UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu.test(match[0]);
    const rawCurrency = prefixCurrency ? match[1] : match[2];
    const source = CODES[rawCurrency.toLowerCase()] || rawCurrency.toUpperCase();
    const value = amount(prefixCurrency ? match[2] : match[1]);
    if (!value) continue;
    const converted = toTarget(value, source);
    const day = line.match(/(?:^|\D)(\d{1,3})\s*(?:days?|дн(?:я|ей)?|доби|днів)(?:\b|$)/iu);
    rows.push({ price: converted, days: day ? Number(day[1]) : null });
  }
  const hidden = HIDDEN.test(`${pageText}\n${(Array.isArray(bids) ? bids : []).join("\n")}`);
  // The page says how many bids the project has («Bids (58)», «Ставки 58»). The price stays median-else-budget (owner rule), but a page that
  // declares bids while none could be read is reported in the result (bids_unread), so it is seen in the item and the log, not silent (card 116).
  const declared = Number(pageText.match(/(?:^|\n)\s*(?:bids?|proposals?|ставк\w*|пропозиц\w*|предложени\w*)\s*[(:]?\s*(\d{1,4})\b/iu)?.[1] || 0);
  const prices = rows.map((row) => row.price);
  const bidMedian = rule === "median" ? median(prices) : null;
  let floor = amount(minimum) ?? 0;
  const minMatch = pageText.match(/(?:minimum|minimal|мінімальн[а-яіїєґ]*|минимальн[а-яё]*)\s+(?:(?:project|bid)\s+)?(?:budget|bid|price|amount|ставк\w*|сум\w*|цен\w*|варт\w*)[^\d]{0,50}(\d[\d\s,\u00a0]{0,10})\s*(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu);
  if (minMatch) {
    const minCode = CODES[minMatch[2].toLowerCase()] || minMatch[2].toUpperCase();
    const minAmount = amount(minMatch[1]);
    if (minAmount && minCode !== target && (!rateMap.has(minCode) || !rateMap.has(target))) throw new Error(`Missing currency rate for project minimum: ${minCode} to ${target}`);
    if (minAmount) floor = Math.max(floor, minCode === target ? minAmount : minAmount * rateMap.get(minCode) / rateMap.get(target));
  }
  let projectBudget = amount(budget);
  if (projectBudget === null) {
    const project = pageText.match(/(?:budget|бюджет(?:\s+(?:проекта|проєкту))?)[^\d]{0,30}(\d{1,3}(?:[\s,\u00a0]\d{3})*|\d+)(?:[.,]\d{1,2})?\s*(UAH|USD|EUR|PLN|GBP|грн|₴|\$|€|£)/iu);
    if (project) {
      const code = CODES[project[2].toLowerCase()] || project[2].toUpperCase();
      if (code === target) projectBudget = amount(project[1]);
    }
  }
  let price;
  let source;
  const bidAverage = rule === "median" && statistic === "average" ? averageBid(prices, projectBudget) : null;
  if (bidMedian !== null) {
    price = roundedUp(Math.max(bidAverage ?? bidMedian, floor), target);
    source = bidAverage === null ? "median" : "average";
  } else {
    price = Math.max(projectBudget ?? amount(fallback) ?? 0, floor);
    source = hidden ? "hidden_fallback" : projectBudget ? "project_budget" : "fallback";
  }
  if (!(price > 0)) throw new Error("Freelancehunt bid price could not be computed");
  return { price, currency: target, median: bidMedian === null ? null : Math.round(bidMedian * 100) / 100,
    ...(bidAverage === null ? {} : { average: Math.round(bidAverage * 100) / 100 }),
    sample_size: rows.length, days: median(rows.map((row) => row.days).filter(Number.isFinite)), source, minimum: floor || null,
    project_budget: projectBudget, ...(declared > 0 && !rows.length && !hidden ? { bids_declared: declared, bids_unread: true } : {}) };
}
