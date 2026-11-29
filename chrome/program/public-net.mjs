// Node-only (never import it from code the browser extension bundles): the one public-address guard for every request
// the node makes for a task or a client — «Открыть страницу» by a plain request, «Запрос к API», a GET through the
// browser's request context, a Lighthouse audit, a media download. A task's URL is the tenant's input; without this
// guard it reaches the node's own services (Appium 4723, the human browser's CDP 9225, cloud metadata 169.254.169.254)
// directly or through a redirect (review 03-webhub-runtime, 12.11.2026).
//
// The rules: only http(s); every address a host resolves to must be global (one private answer refuses the host);
// every redirect hop is checked again; where the node opens the socket itself the connection goes to the address that was
// checked (publicLookup), so DNS rebinding between the check and the connect cannot reach a private target.
import dnsPromises from "node:dns/promises";
import { isIP } from "node:net";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

function ipv6Number(address) {
  let value = address.toLowerCase().split("%", 1)[0];
  if (value.includes(".")) {
    const i = value.lastIndexOf(":"), bytes = value.slice(i + 1).split(".").map(Number);
    if (bytes.length !== 4 || bytes.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    value = `${value.slice(0, i)}:${((bytes[0] << 8) | bytes[1]).toString(16)}:${((bytes[2] << 8) | bytes[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [], right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (halves.length === 1 && left.length !== 8 || fill < 0 || halves.length === 2 && fill < 1) return null;
  const words = [...left, ...Array(fill).fill("0"), ...right];
  if (words.length !== 8 || words.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return words.reduce((out, part) => (out << 16n) | BigInt(`0x${part}`), 0n);
}

function inIpv6Range(value, prefix, bits) { return value >> BigInt(128 - bits) === prefix; }

/** Reject non-global destinations, including private, loopback, link-local (metadata), CGNAT, and ULA addresses. */
export function isPublicAddress(address) {
  // Chromium's serverAddr() writes IPv6 as [2a04:…] (08.11.2026, www.redditstatic.com); judge the bare address
  address = `${address ?? ""}`.trim().replace(/^\[(.*)\]$/, "$1");
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31
      || a === 192 && (b === 168 || b === 0 && c <= 2 || b === 88 && c === 99)
      || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)
      || a === 203 && b === 0 && c === 113 || a >= 240);
  }
  if (family !== 6) return false;
  // Chromium may report an IPv4 server as ::ffff:a.b.c.d; judge the IPv4 address itself (08.11.2026, old.reddit.com)
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]);
  const value = ipv6Number(address);
  if (value === null || value >> 125n !== 1n) return false;
  return !inIpv6Range(value, 0x200100n, 23) && !inIpv6Range(value, 0x20010db8n, 32)
    && !inIpv6Range(value, 0x2002n, 16) && !inIpv6Range(value, 0x3fff0n, 20);
}

/** A URL host as DNS sees it: no IPv6 brackets, no trailing dot, lower case. */
export function bareHost(hostname) {
  return `${hostname || ""}`.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/** The host's answers when every one is public, else null. A failed lookup throws (it is the network, not the target). */
// read at call time (not a named import binding): the tests replace dns.lookup on the module object
const lookupPromise = (host, options) => dnsPromises.lookup(host, options);

export async function publicAddresses(hostname, { lookup = lookupPromise } = {}) {
  const host = bareHost(hostname);
  if (!host) return null;
  const family = isIP(host);
  if (family) return isPublicAddress(host) ? [{ address: host, family }] : null;
  const answers = await lookup(host, { all: true, verbatim: true });
  const list = Array.isArray(answers) ? answers : [answers];
  return list.length > 0 && list.every((entry) => isPublicAddress(entry?.address)) ? list : null;
}

/** true when every address of the host is public; a lookup failure is false. */
export async function publicHost(hostname, options = {}) {
  try { return !!(await publicAddresses(hostname, options)); } catch { return false; }
}

export class PrivateAddressError extends Error {
  constructor(url, why = "ведёт в закрытую или локальную сеть") {
    super(`адрес ${`${url}`.slice(0, 300)} ${why}`);
    this.name = "PrivateAddressError";
    this.code = "PRIVATE_ADDRESS";
  }
}

/**
 * The URL when it is http(s) and its host resolves only to public addresses; PrivateAddressError otherwise. A failed DNS
 * lookup rethrows as is, unless allowUnresolved (a request through a remote proxy resolves there, not here).
 */
export async function assertPublicUrl(raw, { lookup, allowUnresolved = false } = {}) {
  let url;
  try { url = raw instanceof URL ? raw : new URL(`${raw}`); } catch { throw new PrivateAddressError(raw, "не является адресом http(s)"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new PrivateAddressError(raw, "не является адресом http(s)");
  let answers;
  try { answers = await publicAddresses(url.hostname, lookup ? { lookup } : {}); }
  catch (e) { if (allowUnresolved && !isIP(bareHost(url.hostname))) return url; throw e; }
  if (!answers) throw new PrivateAddressError(url.href);
  return url;
}

/**
 * A net.connect / http.request `lookup` that answers only with public addresses: the socket goes to the address checked
 * here, never to a second resolution a rebinding DNS could change.
 */
export function publicLookup(hostname, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  const opts = typeof options === "number" ? { family: options } : (options || {});
  publicAddresses(hostname).then((answers) => {
    if (!answers) throw Object.assign(new PrivateAddressError(hostname), { hostname });
    const wanted = opts.family === 4 || opts.family === 6 ? answers.filter((a) => (a.family || isIP(a.address)) === opts.family) : answers;
    const list = (wanted.length ? wanted : answers).map((a) => ({ address: a.address, family: a.family || isIP(a.address) }));
    if (opts.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  }).catch((e) => callback(e));
}

/**
 * fetch-like GET/POST of the node itself with the guard: each hop's host is checked and the socket is pinned to the
 * checked address. redirect: "manual" (default) returns a 3xx as is — the caller checks its own rules and calls again;
 * maxRedirects > 0 follows redirects here, each hop guarded the same way. The answer is a WHATWG Response.
 */
export async function publicFetch(rawUrl, { method = "GET", headers = {}, body, signal, maxRedirects = 0, timeout = 0 } = {}) {
  let current = rawUrl, m = method, data = body;
  for (let hop = 0; ; hop += 1) {
    const url = await assertPublicUrl(current);
    const res = await pinnedRequest(url, { method: m, headers, body: data, signal, timeout });
    if (maxRedirects > 0 && res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= maxRedirects) { await res.body?.cancel?.().catch(() => {}); throw new Error(`больше ${maxRedirects} переадресаций`); }
      current = new URL(res.headers.get("location"), url).toString();
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && m === "POST")) { m = "GET"; data = undefined; }
      continue;
    }
    return res;
  }
}

function pinnedRequest(url, { method, headers, body, signal, timeout }) {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method, headers: { ...(headers || {}) }, lookup: publicLookup, signal, ...(timeout ? { timeout } : {}) }, (res) => {
      const out = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) out.append(key, `${v}`);
      }
      const status = Number(res.statusCode || 0);
      const nullBody = [101, 204, 205, 304].includes(status) || method === "HEAD";
      if (nullBody) res.resume();
      const response = new Response(nullBody ? null : Readable.toWeb(res), { status: status >= 200 && status <= 599 ? status : 502, headers: out });
      Object.defineProperty(response, "url", { value: url.toString() });
      resolve(response);
    });
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (body !== undefined && body !== null) req.end(typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array ? body : `${body}`);
    else req.end();
  });
}

/**
 * A local forward proxy (127.0.0.1, random port) for a browser or a request context the node cannot pin itself:
 * Lighthouse's Chrome, Playwright's APIRequestContext. CONNECT tunnels and plain-HTTP requests go only to public
 * addresses, resolved and pinned here, after every redirect the client follows. Chrome needs
 * --proxy-bypass-list=<-loopback> so loopback targets go through the proxy too (it bypasses them by default).
 */
export async function startPublicProxy({ lookup, log = () => {} } = {}) {
  const resolve = async (host) => publicAddresses(host, lookup ? { lookup } : {}).catch(() => null);
  const refuse = (socket, status = "403 Forbidden") => { try { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { socket.destroy(); } };
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    let target;
    try { target = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    if (target.protocol !== "http:") { res.writeHead(400).end(); return; }
    const answers = await resolve(target.hostname);
    if (!answers) { log(`public proxy: refused ${target.hostname}`); res.writeHead(403, { "Content-Type": "text/plain" }).end("private address"); return; }
    const headers = { ...req.headers };
    for (const key of ["proxy-connection", "proxy-authorization", "connection", "keep-alive"]) delete headers[key];
    const upstream = http.request({ host: answers[0].address, family: answers[0].family || isIP(answers[0].address), port: Number(target.port || 80),
      path: `${target.pathname}${target.search}`, method: req.method, headers, setHost: false }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => {});
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(`${req.url || ""}`);
    const port = m ? Number(m[2]) : 0;
    if (!m || port < 1 || port > 65535) return refuse(socket, "400 Bad Request");
    const answers = await resolve(m[1]);
    if (!answers) { log(`public proxy: refused ${m[1]}:${port}`); return refuse(socket); }
    const upstream = net.connect({ host: answers[0].address, port }, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket); socket.pipe(upstream);
    });
    sockets.add(upstream); upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => refuse(socket, "502 Bad Gateway"));
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  const { port } = server.address();
  return {
    port,
    server: `http://127.0.0.1:${port}`,
    close: () => new Promise((ok) => { for (const s of sockets) s.destroy(); server.close(() => ok()); }),
  };
}
