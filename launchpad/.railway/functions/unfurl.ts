// Source of the `unfurl` function: GET /?url=<address> answers with the page's
// title and description for a link preview. Public, so it is careful: http(s)
// only, public addresses only (checked again on every redirect), a time limit
// and a size cap. Where there is no way out to the internet it says so
// instead of failing.
import { RedisClient } from "bun";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const TIMEOUT_MS = 4000;
const MAX_BYTES = 256 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_SECONDS = 60 * 60;

const redis = process.env.REDIS_URL ? new RedisClient(process.env.REDIS_URL) : null;
const cache = async (command: string, ...args: Array<string | number>) => {
  try {
    return redis ? await redis.send(command, args.map(String)) : null;
  } catch {
    return null; // previews work without the cache
  }
};

class Refused extends Error {}

function privateV4(address: string): boolean {
  const [a, b] = address.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return privateV4(address);
  if (kind !== 6) return true;
  const lower = address.toLowerCase();
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateV4(mapped[1]!);
  return lower === "::" || lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || /^fe[89ab]/.test(lower) || lower.startsWith("ff") || lower.startsWith("::ffff:") || lower.startsWith("64:ff9b:");
}

/** Throws unless the URL is http(s) on a default port and every address its host resolves to is public. */
async function vet(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Refused("That is not a URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Refused("Only http and https links are previewed.");
  if (url.username || url.password) throw new Refused("Links with credentials are not previewed.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new Refused("Only the standard web ports are previewed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/(^|\.)(localhost|internal|local|lan|home|corp)$/i.test(host)) throw new Refused("Private names are not previewed.");
  let addresses: string[];
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true })).map(entry => entry.address);
    } catch {
      throw new Error("The host name did not resolve.");
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new Refused("Private and loopback addresses are not previewed.");
  return url;
}

const decode = (text: string) =>
  text
    .replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity: string) => {
      const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
      if (entity[0] !== "#") return named[entity.toLowerCase()] ?? whole;
      const code = entity[1]!.toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();

export function extract(html: string): { title: string; description: string; site: string } {
  const head = html.slice(0, MAX_BYTES);
  const meta = (names: string[]): string => {
    for (const tag of head.matchAll(/<meta\b[^>]*>/gi)) {
      const attribute = (name: string) => tag[0].match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
      const key = attribute("property") ?? attribute("name");
      const content = attribute("content");
      if (key && content && names.includes((key[1] ?? key[2] ?? key[3] ?? "").toLowerCase())) return decode(content[1] ?? content[2] ?? content[3] ?? "");
    }
    return "";
  };
  const title = meta(["og:title", "twitter:title"]) || decode(head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  return { title: title.slice(0, 200), description: meta(["og:description", "description", "twitter:description"]).slice(0, 300), site: meta(["og:site_name"]).slice(0, 80) };
}

async function fetchPage(start: URL): Promise<{ url: URL; html: string }> {
  let url = start;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(url, { redirect: "manual", signal, headers: { accept: "text/html,application/xhtml+xml", "user-agent": "launchpad-unfurl/1.0 (link preview)" } });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get("location");
      await response.body?.cancel();
      if (!next) throw new Error("A redirect led nowhere.");
      url = await vet(new URL(next, url).toString()); // a redirect to a private address is refused here
      continue;
    }
    if (!response.ok) throw new Error(`The page answered HTTP ${response.status}.`);
    if (!/html/i.test(response.headers.get("content-type") ?? "")) throw new Error("The link is not a web page.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body!.getReader();
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    await reader.cancel().catch(() => {});
    return { url, html: new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_BYTES)) };
  }
  throw new Error("Too many redirects.");
}

const headers = { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" };

export default {
  async fetch(request: Request): Promise<Response> {
    const here = new URL(request.url);
    if (here.pathname === "/health") return Response.json({ ok: true, service: process.env.RAILWAY_SERVICE_NAME ?? "unfurl" });
    const raw = here.searchParams.get("url");
    if (!raw) return Response.json({ ok: true, service: process.env.RAILWAY_SERVICE_NAME ?? "unfurl", usage: "GET /?url=<an http or https address> answers with { ok, url, host, title, description }." }, { headers });
    if (raw.length > 2000) return Response.json({ ok: false, error: "That URL is too long." }, { status: 400, headers });
    let url: URL;
    try {
      url = await vet(raw);
    } catch (error) {
      const refused = error instanceof Refused;
      // An unresolvable name is an ordinary dead link, not a bad request.
      return Response.json({ ok: false, refused, url: raw, host: safeHost(raw), error: (error as Error).message }, { status: refused ? 400 : 200, headers });
    }
    const key = `unfurl:${url.toString()}`;
    const hit = await cache("GET", key);
    if (hit) return new Response(String(hit), { headers: { ...headers, "content-type": "application/json", "x-cache": "hit" } });
    const began = performance.now();
    try {
      const page = await fetchPage(url);
      const body = JSON.stringify({ ok: true, url: page.url.toString(), host: page.url.hostname, ...extract(page.html), fetched_ms: Math.round(performance.now() - began) });
      await cache("SET", key, body, "EX", CACHE_SECONDS);
      return new Response(body, { headers: { ...headers, "content-type": "application/json", "x-cache": "miss" } });
    } catch (error) {
      if (error instanceof Refused) return Response.json({ ok: false, refused: true, url: raw, host: url.hostname, error: error.message }, { status: 400, headers });
      // No way out, a slow site, a dead link: the caller shows a plain link.
      const reason = (error as Error).name === "TimeoutError" ? `No answer within ${TIMEOUT_MS / 1000} seconds.` : (error as Error).message || "The page could not be fetched.";
      const body = JSON.stringify({ ok: false, refused: false, url: url.toString(), host: url.hostname, title: "", description: "", error: reason });
      await cache("SET", key, body, "EX", 60);
      return new Response(body, { headers: { ...headers, "content-type": "application/json", "x-cache": "miss" } });
    }
  },
};

function safeHost(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}
