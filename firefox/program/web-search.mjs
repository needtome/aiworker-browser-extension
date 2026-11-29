import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setPath, template } from "./values.mjs";

const collectorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../collector");
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_PAGE_CHARS = 10000;

// Use core Codex candidates first, DDGS only when core search is unavailable, and the collector's SSRF-safe public_fetch.
const SEARCH_SCRIPT = String.raw`
import json, re, sys
from urllib.parse import urlsplit
from bs4 import BeautifulSoup
import business_scraper
from public_fetch import fetch_public
from text_encoding import decode_html

request = json.loads(sys.stdin.read() or "{}")
query = str(request.get("query") or "").strip()[:500]
limit = max(1, min(3, int(request.get("max_results") or 2)))
codex_available = request.get("codex_available") is True
codex_candidates = request.get("codex_candidates") if isinstance(request.get("codex_candidates"), list) else []
results = []
seen = set()
page_failures = 0
search_failed = False
if query:
    if codex_available:
        found = codex_candidates
    else:
        found, search_error = business_scraper.search_results(query, "wt-wt", max_results=limit, accept_unmatched=True,
            backend="duckduckgo", backend_timeout=8)
        error_text = str(search_error or "").lower()
        clean_empty = any(token in error_text for token in ("no_organic_results", "no_query_relevant_results", "no_results", "empty_results"))
        search_failed = bool(search_error) and not clean_empty and not found
    for candidate in found:
        url = str(candidate.get("href") or candidate.get("url") or "").strip()
        try:
            parsed = urlsplit(url)
            if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or len(url) > 2048:
                page_failures += 1
                continue
        except ValueError:
            page_failures += 1
            continue
        key = url.split("#", 1)[0]
        if key in seen:
            continue
        seen.add(key)
        try:
            response = fetch_public(url, timeout=8, max_bytes=2 * 1024 * 1024, max_redirects=3,
                headers={"User-Agent": "AIWorker-Research/1.0", "Accept": "text/html,application/xhtml+xml"})
        except Exception:
            page_failures += 1
            continue
        headers = {str(k).lower(): str(v) for k, v in (response.headers or {}).items()}
        if "html" not in headers.get("content-type", "").lower():
            page_failures += 1
            continue
        soup = BeautifulSoup(decode_html(response.body, headers), "html.parser")
        title_node = soup.select_one("h1") or (soup.title if soup.title else None)
        title = title_node.get_text(" ", strip=True)[:500] if title_node else ""
        for node in soup.select("script,style,noscript,svg,nav,footer,form,iframe,button,[aria-hidden=true]"):
            node.decompose()
        content = soup.select_one("article") or soup.select_one("main") or soup.body or soup
        text = re.sub(r"\s+", " ", content.get_text(" ", strip=True)).strip()
        if not text:
            page_failures += 1
            continue
        truncated = len(text) > ${MAX_PAGE_CHARS}
        results.append({"title": title, "url": response.url[:2048], "text": text[:${MAX_PAGE_CHARS}], "truncated": truncated})
        if len(results) >= limit:
            break
warning = not results and (search_failed or page_failures > 0)
print(json.dumps({"query": query, "results": results, "warning": warning}, ensure_ascii=False))
`;

function collectorError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export async function runCollectorWebSearch(request, { spawnProcess = spawn, directory = collectorDir, timeoutMs = 45000 } = {}) {
  const python = path.join(directory, ".venv", "bin", "python");
  try { await fs.access(python); }
  catch { throw collectorError("COLLECTOR_COMPONENT_MISSING", "web_search requires the collector component and its Python dependencies"); }

  return new Promise((resolve, reject) => {
    let child;
    let timer = null;
    let stdout = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    try { child = spawnProcess(python, ["-c", SEARCH_SCRIPT], { cwd: directory, stdio: ["pipe", "pipe", "ignore"], env: process.env }); }
    catch { finish(collectorError("COLLECTOR_START_FAILED", "web_search could not start the collector runtime")); return; }
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(collectorError("COLLECTOR_TIMEOUT", "web_search collector timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > MAX_RESPONSE_BYTES) {
        child.kill("SIGKILL");
        finish(collectorError("COLLECTOR_OUTPUT_TOO_LARGE", "web_search response exceeded its limit"));
      }
    });
    child.on("error", () => finish(collectorError("COLLECTOR_START_FAILED", "web_search could not start the collector runtime")));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) { finish(collectorError("COLLECTOR_FAILED", "web_search collector failed")); return; }
      try { finish(null, JSON.parse(stdout)); }
      catch { finish(collectorError("COLLECTOR_INVALID_RESPONSE", "web_search collector returned invalid JSON")); }
    });
    child.stdin.end(JSON.stringify({ query: `${request?.query || ""}`.trim().slice(0, 500),
      max_results: Math.max(1, Math.min(3, Number(request?.max_results) || 2)),
      codex_available: request?.codex_available === true,
      codex_candidates: Array.isArray(request?.codex_candidates) ? request.codex_candidates.slice(0, 10) : [] }));
  });
}

/** Server-only interpreter operation: result snippets are deliberately discarded; only safely fetched page text is returned. */
export async function webSearchExtension(step, interpreter, { runSearch = runCollectorWebSearch } = {}) {
  const query = template(step.query, interpreter.vars).trim().slice(0, 500);
  const into = step.into || "research";
  if (!query) { setPath(interpreter.vars, into, { query: "", results: [] }); return; }
  const maxResults = Math.max(1, Math.min(3, Number(step.max_results) || 2));
  let core = null;
  if (query.length <= 300 && typeof interpreter.api?.webSearch === "function") {
    try { core = await interpreter.api.webSearch({ query, max_results: maxResults }); }
    catch { core = null; }
  }
  const codexAvailable = core?.ok === true && Array.isArray(core.results);
  if (codexAvailable && core.results.length === 0) {
    setPath(interpreter.vars, into, { query, results: [] });
    return;
  }
  let response;
  try {
    response = await runSearch({ query, max_results: maxResults, codex_available: codexAvailable,
      codex_candidates: codexAvailable ? core.results.slice(0, 10) : [] });
  } catch {
    response = { results: [], warning: true };
  }
  const results = [];
  for (const row of Array.isArray(response?.results) ? response.results.slice(0, 3) : []) {
    if (!row || typeof row !== "object") continue;
    let url;
    try { url = new URL(`${row.url || ""}`); } catch { continue; }
    if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password) continue;
    const text = typeof row.text === "string" ? row.text.trim().slice(0, MAX_PAGE_CHARS) : "";
    if (!text) continue;
    results.push({ title: `${row.title || ""}`.trim().slice(0, 500), url: url.toString().slice(0, 2048), text, truncated: row.truncated === true });
  }
  if (!results.length && response?.warning === true) {
    const warning = { kind: "web_search", host: "", place: "server", text: "Поиск в интернете не вернул страницы: поиск или загрузка страниц временно недоступны." };
    interpreter.warnings ||= [];
    if (interpreter.warnings.length < 5) interpreter.warnings.push(warning);
    interpreter.log?.(`предупреждение: ${warning.text}`);
  }
  setPath(interpreter.vars, into, { query, results });
}
