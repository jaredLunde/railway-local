// Launchpad web: renders every page on the server from the API, which it
// reaches over the private network at API_URL. The browser only ever talks to
// this service; the session token lives in an HttpOnly cookie.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import * as view from "./views.js";

const API = (process.env.API_URL ?? "").replace(/\/$/, "");
const API_PUBLIC = (process.env.API_PUBLIC_URL ?? "").replace(/\/$/, "");
const UNFURL = (process.env.UNFURL_URL ?? "").replace(/\/$/, "");
const PORT = Number(process.env.PORT ?? 8080);
const REPLICA = hostname();
const MAX_UPLOAD = 5 * 1024 * 1024;
const STATIC = {
  "/static/app.css": { type: "text/css; charset=utf-8", body: readFileSync(new URL("./static/app.css", import.meta.url)) },
  "/static/app.js": { type: "text/javascript; charset=utf-8", body: readFileSync(new URL("./static/app.js", import.meta.url)) },
};

class ApiDown extends Error {}
class Stop extends Error {
  constructor(status, heading, text, action) {
    super(text);
    Object.assign(this, { status, heading, text, action });
  }
}

/** One call to the API. Answers { status, data, replica }; throws ApiDown when nothing answers. */
async function api(path, { method = "GET", token, json, raw, type } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (json !== undefined) headers["content-type"] = "application/json";
  if (raw !== undefined) headers["content-type"] = type;
  let response;
  try {
    response = await fetch(`${API}${path}`, { method, headers, body: json !== undefined ? JSON.stringify(json) : raw, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new ApiDown(error?.cause?.code ?? error?.message ?? "no answer");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {}
  return { status: response.status, ok: response.ok, data, replica: response.headers.get("x-served-by") };
}

/** The API's answer, or the page that explains why there is none. */
async function need(call) {
  const result = await call;
  if (result.ok) return result.data;
  const message = result.data?.error?.message ?? `The API answered ${result.status}.`;
  if (result.status === 404) throw new Stop(404, "Nothing here", message, { href: "/", label: "Go to the timeline" });
  throw new Stop(result.status, "That did not work", message, { href: "/", label: "Go to the timeline" });
}

// ---------------------------------------------------------------- request helpers

function cookies(request) {
  const out = {};
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) {
      try {
        out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
      } catch {}
    }
  }
  return out;
}

const secure = request => request.headers["x-forwarded-proto"] === "https";
const cookie = (request, name, value, maxAge) => `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure(request) ? "; Secure" : ""}`;

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(new Stop(413, "That is too large", "Images can be up to 4 MB.", { href: "/", label: "Go back" }));
        request.resume();
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

const form = async request => Object.fromEntries(new URLSearchParams((await readBody(request, 64 * 1024)).toString("utf8")));

/** A form post must come from one of our own pages. */
function sameOrigin(request) {
  const site = request.headers["sec-fetch-site"];
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.origin;
  if (!origin) return true; // not a browser
  try {
    return new URL(origin).host === (request.headers["x-forwarded-host"] ?? request.headers.host);
  } catch {
    return false;
  }
}

/** Where to send someone after an action: the page they were on, never another site. */
function back(request, fallback = "/", anchor = "") {
  try {
    const from = new URL(request.headers.referer ?? "");
    if (from.host === (request.headers["x-forwarded-host"] ?? request.headers.host)) return `${from.pathname}${from.search}${anchor}`;
  } catch {}
  return `${fallback}${anchor}`;
}

// ---------------------------------------------------------------- server

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://web");
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "/";
  const began = performance.now();
  const jar = cookies(request);
  const token = jar.lp_session || undefined;
  const theme = jar.lp_theme === "dark" || jar.lp_theme === "light" ? jar.lp_theme : "";
  const setCookies = [];
  const wantsJson = (request.headers.accept ?? "").includes("application/json");

  const send = (status, headers, body) => {
    if (setCookies.length) headers["set-cookie"] = setCookies;
    response.writeHead(status, headers).end(body);
    if (path !== "/health" && !path.startsWith("/static/")) console.log(`${request.method} ${path} ${status} ${Math.round(performance.now() - began)}ms`);
  };
  const redirect = (to, flash) => {
    if (flash) setCookies.push(cookie(request, "lp_flash", JSON.stringify(flash), 30));
    send(303, { location: to, "cache-control": "no-store" }, "");
  };
  const json = (status, body) => send(status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(body));

  // What every page shows: who is reading, what is trending, what this environment is.
  const chrome = async (options = {}) => {
    const [me, status, trending, suggestions] = await Promise.all([
      token ? api("/api/me", { token }) : null,
      api("/api/status").catch(() => null),
      options.rail === false ? null : api("/api/trending").catch(() => null),
      options.rail === false ? null : api("/api/suggestions", { token }).catch(() => null),
    ]);
    const user = me?.data?.user ?? null;
    if (token && me && !user) setCookies.push(cookie(request, "lp_session", "", 0));
    return { me: user, status, trending: trending?.data, suggestions: suggestions?.data?.users ?? [] };
  };
  const page = (shell, { title, main, status = 200, rail = true, narrow = false, timeline, query = "" }) => {
    let flash = null;
    if (jar.lp_flash) {
      try {
        flash = JSON.parse(jar.lp_flash);
      } catch {}
      setCookies.push(cookie(request, "lp_flash", "", 0));
    }
    const env = {
      web: { service: process.env.RAILWAY_SERVICE_NAME ?? "web", environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? "unknown", replica: REPLICA },
      apiUrl: API.replace(/^https?:\/\//, ""),
      apiPublicUrl: API_PUBLIC.replace(/^https?:\/\//, ""),
      api: shell.status?.ok ? { ...shell.status.data, replica: shell.status.replica ?? shell.status.data.replica } : null,
      timeline,
    };
    const html = view.layout({ title, me: shell.me, theme, flash, main, rail: rail ? { trending: shell.trending, suggestions: shell.suggestions, me: shell.me } : null, env, path, query, narrow });
    send(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "content-security-policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" }, html);
  };
  /** Paged posts: a whole page, or only the next posts when the script asks for more. */
  const posts = (data, more) => (url.searchParams.get("fragment") === "1" ? { fragment: true, more: data.next_cursor ? more(data.next_cursor) : null } : { fragment: false, more: data.next_cursor ? more(data.next_cursor) : null });
  const cursor = url.searchParams.get("cursor");
  const withCursor = base => `${base}${cursor ? `${base.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}` : ""}`;
  const sendFragment = (list, me, more, options) => send(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(more ? { "x-more": more } : {}) }, list.map(post => view.postItem(post, me, options)).join("\n"));

  try {
    // ------------------------------------------------------------ plumbing
    if (path === "/health") return send(200, { "content-type": "text/plain" }, "ok");
    if (STATIC[path] && request.method === "GET") return send(200, { "content-type": STATIC[path].type, "cache-control": "public, max-age=60" }, STATIC[path].body);
    if (path.startsWith("/media/") && request.method === "GET") {
      let upstream;
      try {
        upstream = await fetch(`${API}${path}${url.search}`, { signal: AbortSignal.timeout(15_000) });
      } catch {
        return send(502, { "content-type": "text/plain" }, "The image could not be fetched.");
      }
      if (!upstream.ok) return send(upstream.status, { "content-type": "text/plain" }, "No such image.");
      return send(200, { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream", "cache-control": upstream.headers.get("cache-control") ?? "public, max-age=60", "x-content-type-options": "nosniff", "x-media-variant": upstream.headers.get("x-media-variant") ?? "" }, Buffer.from(await upstream.arrayBuffer()));
    }
    if (path === "/unfurl" && request.method === "GET") {
      const target = url.searchParams.get("url") ?? "";
      if (!UNFURL) return json(200, { ok: false, error: "Link previews are not configured here." });
      try {
        const upstream = await fetch(`${UNFURL}/?url=${encodeURIComponent(target)}`, { signal: AbortSignal.timeout(7000) });
        return send(200, { "content-type": "application/json", "cache-control": "public, max-age=300" }, await upstream.text());
      } catch {
        return json(200, { ok: false, error: "The preview service is not answering." });
      }
    }

    // ------------------------------------------------------------ actions
    if (request.method === "POST") {
      if (!sameOrigin(request)) return send(403, { "content-type": "text/plain" }, "This form was sent from another site.");
      const fail = (result, fallback) => {
        const message = result.data?.error?.message ?? "That did not work. Try again.";
        if (wantsJson) return json(result.status, { error: message });
        return redirect(result.status === 401 ? "/signin" : back(request, fallback), { kind: "error", text: message });
      };
      if (path === "/theme") {
        const input = await form(request);
        setCookies.push(cookie(request, "lp_theme", input.to === "dark" ? "dark" : "light", 60 * 60 * 24 * 365));
        return redirect(back(request));
      }
      if (path === "/session" || path === "/join") {
        const input = await form(request);
        const result = await api(path === "/join" ? "/api/signup" : "/api/session", { method: "POST", json: input });
        if (!result.ok) return redirect(`${path === "/join" ? "/join" : "/signin"}${input.handle ? `?handle=${encodeURIComponent(String(input.handle).slice(0, 30))}` : ""}`, { kind: "error", text: result.data?.error?.message ?? "That did not work. Try again." });
        setCookies.push(cookie(request, "lp_session", result.data.token, 60 * 60 * 24 * 14));
        return redirect("/", { kind: "ok", text: path === "/join" ? `Welcome, @${result.data.user.handle}. Your account is ready.` : `Signed in as @${result.data.user.handle}.` });
      }
      if (path === "/signout") {
        setCookies.push(cookie(request, "lp_session", "", 0));
        return redirect("/", { kind: "ok", text: "Signed out." });
      }
      if (!token) {
        if (wantsJson) return json(401, { error: "Sign in to do that." });
        return redirect("/signin", { kind: "error", text: "Sign in to do that. Guests can read everything." });
      }
      const reply = path.match(/^\/p\/(\d+)\/reply$/);
      if (path === "/post" || reply) {
        const raw = await readBody(request, MAX_UPLOAD);
        const result = await api(reply ? `/api/posts/${reply[1]}/replies` : "/api/posts", { method: "POST", token, raw, type: request.headers["content-type"] ?? "application/x-www-form-urlencoded" });
        if (!result.ok) return fail(result, "/");
        if (wantsJson) return json(201, result.data);
        return redirect(reply ? `/p/${reply[1]}#p${result.data.post.id}` : `/#p${result.data.post.id}`, { kind: "ok", text: reply ? "Replied." : "Posted." });
      }
      const like = path.match(/^\/p\/(\d+)\/(like|unlike)$/);
      if (like) {
        const result = await api(`/api/posts/${like[1]}/like`, { method: like[2] === "like" ? "POST" : "DELETE", token });
        if (!result.ok) return fail(result, "/");
        if (wantsJson) return json(200, result.data);
        return redirect(back(request, `/p/${like[1]}`, `#p${like[1]}`));
      }
      const follow = path.match(/^\/u\/([^/]+)\/(follow|unfollow)$/);
      if (follow) {
        const result = await api(`/api/users/${follow[1]}/follow`, { method: follow[2] === "follow" ? "POST" : "DELETE", token });
        if (!result.ok) return fail(result, `/u/${follow[1]}`);
        if (wantsJson) return json(200, result.data);
        return redirect(back(request, `/u/${follow[1]}`));
      }
      if (path === "/settings") {
        const raw = await readBody(request, MAX_UPLOAD);
        const result = await api("/api/me", { method: "PUT", token, raw, type: request.headers["content-type"] ?? "application/x-www-form-urlencoded" });
        if (!result.ok) return fail(result, "/settings");
        return redirect(`/u/${encodeURIComponent(result.data.user.handle)}`, { kind: "ok", text: "Saved changes." });
      }
      return send(404, { "content-type": "text/plain" }, "Nothing accepts a form at that address.");
    }
    if (request.method !== "GET" && request.method !== "HEAD") return send(405, { "content-type": "text/plain", allow: "GET, POST" }, "Method not allowed.");

    // ------------------------------------------------------------ pages
    if (path === "/" || path === "/everyone") {
      const following = path === "/" && Boolean(token);
      const [shell, feed] = await Promise.all([chrome(), need(api(withCursor(following ? "/api/timeline" : "/api/latest"), { token }))]);
      const view_ = shell.me && following ? "following" : "everyone";
      const paging = posts(feed, next => `${path}?cursor=${next}`);
      if (paging.fragment) return sendFragment(feed.posts, shell.me, paging.more);
      return page(shell, { title: "Launchpad", main: view.homePage({ me: shell.me, view: view_, posts: feed.posts, more: paging.more }), timeline: following ? (feed.source === "cache" ? `timeline cache (${feed.cached} posts cached)` : "database, and is cached now") : undefined });
    }
    if (path === "/signin" || path === "/join") {
      if (token) {
        const me = await api("/api/me", { token });
        if (me.data?.user) return redirect("/");
      }
      const shell = await chrome({ rail: path === "/signin" });
      return page({ ...shell, me: null }, { title: path === "/join" ? "Join" : "Sign in", rail: false, main: view.signInPage({ handle: url.searchParams.get("handle"), samples: shell.suggestions, mode: path === "/join" ? "join" : "signin" }) });
    }
    if (path === "/settings") {
      const shell = await chrome({ rail: false });
      if (!shell.me) return redirect("/signin");
      return page(shell, { title: "Edit profile", rail: false, main: view.settingsPage({ me: shell.me }) });
    }
    if (path === "/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.startsWith("#") && /^#[\p{L}_][\p{L}\p{N}_]{0,39}$/u.test(query)) return redirect(`/tag/${encodeURIComponent(query.slice(1).toLowerCase())}`);
      const [shell, found] = await Promise.all([chrome(), query ? need(api(`/api/search?q=${encodeURIComponent(query)}`, { token })) : { users: [] }]);
      return page(shell, { title: query ? `Search: ${query}` : "Search", query, main: view.searchPage({ me: shell.me, query, users: found.users }) });
    }
    const tag = path.match(/^\/tag\/([^/]+)$/);
    if (tag) {
      const [shell, found] = await Promise.all([chrome(), need(api(withCursor(`/api/tags/${tag[1]}`), { token }))]);
      const paging = posts(found, next => `${path}?cursor=${next}`);
      if (paging.fragment) return sendFragment(found.posts, shell.me, paging.more);
      return page(shell, { title: `#${found.tag}`, main: view.tagPage({ me: shell.me, tag: found.tag, posts: found.posts, more: paging.more }) });
    }
    const thread = path.match(/^\/p\/(\d+)$/);
    if (thread) {
      const [shell, found] = await Promise.all([chrome(), need(api(`/api/posts/${thread[1]}`, { token }))]);
      return page(shell, { title: `${found.post.author.display_name}: ${found.post.body.slice(0, 60)}`, main: view.threadPage({ me: shell.me, ...found }) });
    }
    const people = path.match(/^\/u\/([^/]+)\/(followers|following)$/);
    if (people) {
      const [shell, profile, found] = await Promise.all([chrome(), need(api(`/api/users/${people[1]}`, { token })), need(api(withCursor(`/api/users/${people[1]}/${people[2]}?limit=40`), { token }))]);
      return page(shell, { title: `${people[2] === "followers" ? "Followers of" : "Followed by"} @${profile.user.handle}`, main: view.peoplePage({ me: shell.me, user: profile.user, which: people[2], users: found.users, more: found.next_cursor ? `${path}?cursor=${found.next_cursor}` : null }) });
    }
    const profile = path.match(/^\/u\/([^/]+)$/);
    if (profile) {
      const withReplies = url.searchParams.get("tab") === "replies";
      const [shell, found, feed] = await Promise.all([chrome(), need(api(`/api/users/${profile[1]}`, { token })), need(api(withCursor(`/api/users/${profile[1]}/posts${withReplies ? "?replies=1" : ""}`), { token }))]);
      const paging = posts(feed, next => `${path}?${withReplies ? "tab=replies&" : ""}cursor=${next}`);
      if (paging.fragment) return sendFragment(feed.posts, shell.me, paging.more);
      return page(shell, { title: `${found.user.display_name} (@${found.user.handle})`, main: view.profilePage({ me: shell.me, user: found.user, posts: feed.posts, more: paging.more, withReplies }) });
    }
    throw new Stop(404, "Nothing here", "That address does not lead to a page.", { href: "/", label: "Go to the timeline" });
  } catch (error) {
    if (response.headersSent) return response.end();
    const stop = error instanceof Stop ? error : error instanceof ApiDown ? new Stop(502, "The API is not answering", `This page is built from the API at ${API.replace(/^https?:\/\//, "")}, which did not answer (${error.message}). Try again in a moment.`, { href: path, label: "Try again" }) : new Stop(500, "Something broke", "The page could not be built. Try again in a moment.", { href: "/", label: "Go to the timeline" });
    if (!(error instanceof Stop) && !(error instanceof ApiDown)) console.error(`${request.method} ${path} failed:`, error);
    if (wantsJson) return json(stop.status, { error: stop.text });
    const shell = { me: null, status: await api("/api/status").catch(() => null), trending: null, suggestions: [] };
    try {
      page(shell, { title: stop.heading, status: stop.status, rail: false, main: view.messagePage(stop) });
    } catch {
      send(stop.status, { "content-type": "text/plain" }, stop.text);
    }
  }
});

server.listen(PORT, "::", () => console.log(`web ${REPLICA} listening on ${PORT}; API at ${API}, previews at ${UNFURL || "none"}`));
process.on("SIGTERM", () => process.exit(0));
