import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { render } from "../src/compose.ts";
import { evaluate } from "../src/evaluate.ts";
import { planLocal } from "../src/plan.ts";
import { AS_IS_HEADER, caddyFramedProxy, dashboardOrigins, frameOrigin, parseFrameOrigins, rewriteFrameAncestors } from "../src/preview-headers.ts";
import { framedAnswer, frameFacts, looksFrameBusting } from "../src/state-feed.ts";

// Preview in a frame: the one change rlocal's router makes to an app's response headers, in a sandbox only.

const DASH = ["https://railway-develop.com"];

test("frame-ancestors is replaced with the dashboard's origin, and nothing else in the policy changes by a byte", () => {
  const table: Array<[name: string, policy: string, expected: string]> = [
    ["Launchpad's own header", "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; frame-ancestors https://railway-develop.com; base-uri 'none'; form-action 'self'"],
    ["the only directive", "frame-ancestors 'none'", "frame-ancestors https://railway-develop.com"],
    ["first, with others after", "frame-ancestors 'self' https://a.example; default-src *", "frame-ancestors https://railway-develop.com; default-src *"],
    ["last, with a trailing semicolon", "default-src 'self'; frame-ancestors 'self';", "default-src 'self'; frame-ancestors https://railway-develop.com;"],
    ["no sources at all (which means 'none')", "default-src 'self'; frame-ancestors; object-src 'none'", "default-src 'self'; frame-ancestors https://railway-develop.com; object-src 'none'"],
    ["odd spacing is kept around it", "default-src 'self' ;   frame-ancestors   'none'   ;object-src 'none'", "default-src 'self' ;   frame-ancestors https://railway-develop.com   ;object-src 'none'"],
    ["any case of the name", "default-src 'self'; Frame-Ancestors 'none'", "default-src 'self'; frame-ancestors https://railway-develop.com"],
    ["two policies folded into one header", "default-src 'self'; frame-ancestors 'none', script-src 'self'; frame-ancestors 'self'", "default-src 'self'; frame-ancestors https://railway-develop.com, script-src 'self'; frame-ancestors https://railway-develop.com"],
    ["the directive twice in a row", "frame-ancestors 'none'; frame-ancestors 'self'", "frame-ancestors https://railway-develop.com; frame-ancestors https://railway-develop.com"],
    ["no frame-ancestors: nothing to do", "default-src 'self'; script-src 'self' https://cdn.example", "default-src 'self'; script-src 'self' https://cdn.example"],
    ["the words inside another directive's source are not the directive", "script-src https://cdn.example/frame-ancestors/x.js 'self'; report-uri /csp?d=frame-ancestors", "script-src https://cdn.example/frame-ancestors/x.js 'self'; report-uri /csp?d=frame-ancestors"],
    ["frame-src and child-src are other directives", "frame-src 'none'; child-src 'none'", "frame-src 'none'; child-src 'none'"],
    ["already open", "frame-ancestors *", "frame-ancestors https://railway-develop.com"],
    ["an empty policy", "", ""],
  ];
  for (const [name, policy, expected] of table) {
    const got = rewriteFrameAncestors(policy, DASH);
    assert.equal(got, expected, name);
    // What a browser then decides: only the dashboard, or whatever the app allowed when it said nothing.
    const facts = frameFacts({ csp: [got] });
    if (/frame-ancestors/i.test(expected.replace(/https:\/\/cdn\.example\S*|report-uri \S*/g, ""))) assert.deepEqual(facts.frameAncestors, DASH, name);
    else assert.equal(facts.frameable, true, name);
  }
  assert.equal(rewriteFrameAncestors("frame-ancestors 'none'", ["https://railway.com", "https://railway.app"]), "frame-ancestors https://railway.com https://railway.app");
});

test("the dashboard's origin is an origin and nothing more", () => {
  assert.deepEqual(dashboardOrigins("raildev", {}), ["https://railway-develop.com"]);
  assert.deepEqual(dashboardOrigins("raildev", { RLOCAL_RAILDEV_DASHBOARD: "https://dash.example:8443/some/path" }), ["https://dash.example:8443"]);
  assert.deepEqual(dashboardOrigins("railway", {}), ["https://railway.com", "https://railway.app"]);
  assert.equal(frameOrigin("https://railway.com/project/x"), "https://railway.com");
  assert.equal(frameOrigin('https://a.example"; respond 200'), undefined);
  assert.equal(frameOrigin("javascript:alert(1)"), undefined);
  assert.deepEqual(parseFrameOrigins("https://railway.com, https://railway.app"), ["https://railway.com", "https://railway.app"]);
  assert.deepEqual(parseFrameOrigins("none"), []);
  assert.throws(() => parseFrameOrigins("railway.com"), /--frame-origin takes origins/);
});

test("the router rewrites only a sandbox's published addresses, only when told whose dashboard it is, and answers a request for the app's own headers as they are", () => {
  const demo = join(import.meta.dirname, "..", "demo", ".railway", "railway.ts");
  const evaluated = evaluate(demo, { environment: "local" });
  const plan = (publicDomains?: Record<string, string>) =>
    planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2, ...(publicDomains ? { publicDomains } : {}) });
  // Local Docker: never, flag or not.
  const local = plan();
  local.router.frameOrigins = DASH;
  assert.ok(!render(local, "/state").caddyfile.includes("header_down"), "a local route is served as the app sends it");
  // A sandbox (addresses published), not told a dashboard: the app's headers.
  const published = { web: "web-abc.up.railway-develop.app@8102", api: "api-abc.up.railway-develop.app@8103", canvas: "canvas-abc.up.railway-develop.app@8101" };
  assert.ok(!render(plan(published), "/state").caddyfile.includes("header_down"));
  // Told: each published service address, and only those.
  const sandbox = plan(published);
  sandbox.router.frameOrigins = DASH;
  const caddyfile = render(sandbox, "/state").caddyfile;
  const sites = caddyfile.split(/\n(?=http:\/\/|:)/);
  const web = sites.find(site => site.startsWith("http://web-abc.up.railway-develop.app:8102"))!;
  assert.match(web, /header_down Content-Security-Policy "\(\?i\)\(\^\|\[;,\]\)\(\\s\*\)frame-ancestors\(\\s\+\[\^;,\\s\]\+\)\*" "\$\{1\}\$\{2\}frame-ancestors https:\/\/railway-develop\.com"/);
  assert.match(web, /header_down -X-Frame-Options/);
  assert.match(web, new RegExp(`@asis header ${AS_IS_HEADER} app`));
  assert.equal(web.match(/header_down/g)!.length, 2, "two header operations and no more");
  assert.equal(web.match(/reverse_proxy \{/g)!.length, 2, "one proxy that rewrites, one that does not");
  const canvas = sites.find(site => site.includes("canvas-abc.up.railway-develop.app"))!;
  assert.ok(!canvas.includes("header_down"), "the canvas site is rlocal's own");
  assert.deepEqual(caddyFramedProxy(["\t\tto x:1"], DASH).filter(line => line.includes("to x:1")), ["\t\t\tto x:1", "\t\t\tto x:1"]);
});

test("the feed reports an app whose framing was allowed for the dashboard as frameable, rewritten, with its own policy beside what is served", () => {
  const at = "2026-12-05T07:00:00.000Z";
  const own = { state: "answered" as const, at, status: 200, ms: 30, ...frameFacts({ csp: ["default-src 'self'; frame-ancestors 'none'"], xFrameOptions: "DENY" }) };
  const served = { state: "answered" as const, at, status: 200, ms: 41, ...frameFacts({ csp: [rewriteFrameAncestors("default-src 'self'; frame-ancestors 'none'", DASH)] }) };
  assert.deepEqual(framedAnswer(served, own, DASH), { state: "answered", at, status: 200, ms: 41, frameable: true, frameRewritten: true, frameAncestors: DASH, frameAncestorsOriginal: ["'none'"] });
  // X-Frame-Options alone: dropped, nothing served in its place.
  const xfoOwn = { state: "answered" as const, at, status: 200, ms: 30, ...frameFacts({ xFrameOptions: "SAMEORIGIN" }) };
  const xfoServed = { state: "answered" as const, at, status: 200, ms: 41, ...frameFacts({}) };
  assert.deepEqual(framedAnswer(xfoServed, xfoOwn, DASH), { state: "answered", at, status: 200, ms: 41, frameable: true, frameRewritten: true, xFrameOptionsOriginal: "SAMEORIGIN" });
  // An app that forbids nothing: nothing was rewritten, nothing is claimed.
  const open = { state: "answered" as const, at, status: 200, ms: 12, frameable: true };
  assert.deepEqual(framedAnswer(open, open, DASH), open);
  // What is served still forbids it (the rewrite did not take): reported as served, so a reader does not frame it.
  assert.deepEqual(framedAnswer(own, own, DASH), own);
  // Not answering: nothing to say.
  const down = { state: "unreachable" as const, at, error: "connection refused" };
  assert.deepEqual(framedAnswer(down, own, DASH), down);
});

test("a page whose own script leaves a frame is noticed; one that only mentions top is not", () => {
  assert.equal(looksFrameBusting("<html><script>if (top !== self) { top.location = self.location; }</script></html>"), true);
  assert.equal(looksFrameBusting("<script nonce=x>\nif (window.top !== window.self) window.top.location.href = window.location.href;\n</script>"), true);
  assert.equal(looksFrameBusting("<script>if (self != top) parent.location.replace(location.href)</script>"), true);
  assert.equal(looksFrameBusting("<script>window.scrollTo({ top: 0 }); const top = 3;</script>"), false);
  assert.equal(looksFrameBusting("<script>if (top !== self) console.log('framed')</script>"), false, "noticing a frame is not leaving it");
  assert.equal(looksFrameBusting("<p>if (top !== self) top.location = x</p>"), false, "text that is not a script");
  assert.equal(looksFrameBusting(""), false);
});

test("the router's file carries the id of its own render, served on the router's port: the same render has the same id, another frame allowance another", async () => {
  const { routerFileId, ROUTER_FILE_PATH } = await import("../src/compose.ts");
  const demo = join(import.meta.dirname, "..", "demo", ".railway", "railway.ts");
  const evaluated = evaluate(demo, { environment: "local" });
  const published = { web: "web-abc.up.railway-develop.app@8102", api: "api-abc.up.railway-develop.app@8103", canvas: "canvas-abc.up.railway-develop.app@8101" };
  const plan = () => planLocal(evaluated.project, { root: evaluated.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides: {}, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 2, publicDomains: published });
  const asApp = render(plan(), "/state").caddyfile;
  const framedPlan = plan();
  framedPlan.router.frameOrigins = DASH;
  const framed = render(framedPlan, "/state").caddyfile;
  const [idApp, idFramed] = [routerFileId(asApp), routerFileId(framed)];
  assert.match(idApp ?? "", /^[0-9a-f]{12}$/);
  assert.notEqual(idApp, "000000000000");
  assert.notEqual(idApp, idFramed, "a file with the dashboard's allowance is another file");
  assert.equal(routerFileId(render(plan(), "/state").caddyfile), idApp, "the same render, the same id");
  // On the router's own port, in the site no route claims, before the 404 for a host with no route.
  const own = asApp.split(/\n(?=http:\/\/|:)/).find(site => site.startsWith(":80 {"))!;
  assert.match(own, new RegExp(`respond ${ROUTER_FILE_PATH} "${idApp}" 200\\n\\trespond "No local route`));
  assert.equal(routerFileId("{\n\tadmin off\n}\n"), undefined, "a file rendered before there was an id has none");
});

test("the feed asks a front page only of a router that serves the file its routes were published with; a new file is asked under at once; a router that never takes it up is asked after 20 s all the same", async () => {
  const { probeTurn, routerServing, routerTookUp, ROUTER_FILE_WAIT_MS } = await import("../src/state-feed.ts");
  const { ROUTER_FILE_PATH } = await import("../src/compose.ts");
  const rest = { waitedMs: 0, sinceAskedMs: 1000, unknown: false };
  // The router still serves the file before: nothing is asked, and the turn comes again at once.
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "aaaaaaaaaaaa", probedUnder: "aaaaaaaaaaaa" }), { ask: false, again: true });
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", probedUnder: "aaaaaaaaaaaa" }), { ask: false, again: true }, "a router that does not say which file it serves is not asked either");
  // It serves the new one: asked now, though the last asking was a second ago (the answers on record are of the file before).
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "bbbbbbbbbbbb", probedUnder: "aaaaaaaaaaaa" }), { ask: true, again: false });
  // In step and asked under this file a second ago: not again until the interval, unless a page has yet to give a real answer.
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "bbbbbbbbbbbb", probedUnder: "bbbbbbbbbbbb" }), { ask: false, again: false });
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "bbbbbbbbbbbb", probedUnder: "bbbbbbbbbbbb", unknown: true }), { ask: true, again: false });
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "bbbbbbbbbbbb", probedUnder: "bbbbbbbbbbbb", sinceAskedMs: 10_000 }), { ask: true, again: false });
  // A router that never takes the file up is not waited for for ever.
  assert.deepEqual(probeTurn({ ...rest, wanted: "bbbbbbbbbbbb", serving: "aaaaaaaaaaaa", probedUnder: "aaaaaaaaaaaa", waitedMs: ROUTER_FILE_WAIT_MS }), { ask: true, again: false });
  // A feed written before there was an id: as before.
  assert.deepEqual(probeTurn({ ...rest, sinceAskedMs: 10_000 }), { ask: true, again: false });
  assert.deepEqual(probeTurn(rest), { ask: false, again: false });

  // What the router says, read as the router serves it; and an apply's wait for it.
  const { createServer } = await import("node:http");
  let file = "aaaaaaaaaaaa";
  const asked: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    asked.push(request.headers["user-agent"]);
    if (request.url === ROUTER_FILE_PATH) return void response.end(file);
    response.statusCode = 404;
    response.end("No local route");
  });
  const port = await new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  try {
    assert.equal(await routerServing(port), "aaaaaaaaaaaa");
    assert.equal(asked[0], "rlocal-feed", "asked as the feed is: never held");
    setTimeout(() => (file = "bbbbbbbbbbbb"), 200);
    const took = await routerTookUp(port, "bbbbbbbbbbbb", 5000);
    assert.equal(took.ok, true);
    assert.ok(took.ms >= 150 && took.ms < 3000, `waited for the reload and no longer (${took.ms} ms)`);
    assert.deepEqual(await routerTookUp(port, "bbbbbbbbbbbb", 5000).then(answer => [answer.ok, answer.ms < 500]), [true, true], "a file that did not change is served already");
    const never = await routerTookUp(port, "cccccccccccc", 400);
    assert.deepEqual([never.ok, never.serving], [false, "bbbbbbbbbbbb"], "after the bound it says what the router still serves");
    file = "<html>not an id</html>";
    assert.equal(await routerServing(port), undefined);
  } finally {
    server.close();
  }
  assert.equal(await routerServing(port, 300), undefined, "nothing listens: it does not say");
});

test("the bring-up's Preview line is never dropped silently: an app that did not answer as itself is said so; one that forbids nothing has no line", async () => {
  const { previewLine } = await import("../src/sandbox.ts");
  const plain = (lines: string[]) => lines.map(line => line.replace(/\u001b\[[0-9;]*m/g, "").trim());
  const own = ["HTTP/2 200", "content-type: text/html", "content-security-policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'"];
  assert.deepEqual(plain(previewLine("web", own, true)), ["Preview: web may be framed by the Railway dashboard on this sandbox's address; the app's own policy is frame-ancestors 'none'"]);
  assert.deepEqual(plain(previewLine("web", own, false)), ["Preview: web serves its own policy, frame-ancestors 'none'; the dashboard opens it in a tab of its own"]);
  assert.deepEqual(previewLine("api", ["HTTP/2 200", "content-type: application/json"], true), [], "an app that forbids nothing has no line");
  assert.deepEqual(previewLine("api", ["HTTP/2 404"], true), [], "its own 404 is its own answer");
  assert.match(plain(previewLine("web", [], true))[0]!, /^Preview: web's own frame policy could not be read just now \(its address did not answer in 4 s\); .* The Railway dashboard may frame this sandbox's address either way$/);
  assert.match(plain(previewLine("web", ["HTTP/2 502", "server: Caddy"], false))[0]!, /^Preview: web's own frame policy could not be read just now \(its address answered 502\); the sandbox's feed \(the Preview tab reads it\) says it once the app answers$/);
  const sandbox = (await import("node:fs")).readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8");
  assert.match(sandbox, /"--max-time", "4", "-A", PUBLIC_UNHELD\.feed, "-H", `\$\{AS_IS_HEADER\}: \$\{AS_IS_VALUE\}`/, "asked as the feed is, which the daemon's hold never holds");
  assert.match(sandbox, /return line\.some\(text => text\.includes\(PREVIEW_UNREAD\)\) && !named\.has\(name\) \? \[\] : line;/, "an address this up did not name (a service out of the slice, whose 502 is the router's) gets no line");
  assert.match(sandbox, /for \(const name of Object\.keys\(box\.domains\)\) ask\(name, true\);/, "an answer that was not the app's is asked for once more when the slice is ready");
});

test("the feed records the id of the render its routes belong to, not of the file on disk, which an apply writes a moment after it publishes", async () => {
  const feed = readFileSync(new URL("../src/state-feed.ts", import.meta.url), "utf8");
  assert.match(feed, /const routerFile = \(source\.rendered\?\.caddyfile \? routerFileId\(source\.rendered\.caddyfile\) : undefined\) \?\? routerFileOnDisk\(state\.dir\);/);
  assert.match(feed, /if \(readJson<Private>\(join\(stateDir, PRIVATE_FILE\)\)\?\.router\?\.file !== wantedFile\) \{\s*probedUnder = undefined;\s*dirty = true;\s*\} else writeAtomic\(join\(stateDir, PROBES_FILE\)/, "answers asked while the routes moved to another file are not written");
  assert.match(feed, /\.\.\.\(routerFile \? \{ router: \{ file: routerFile, port: plan\.router\.port \} \} : \{\}\)/);
  assert.match(feed, /if \(routerFile && previous\?\.router && previous\.router\.file !== routerFile\) \{\s*try \{\s*writeAtomic\(join\(state\.dir, PROBES_FILE\), "\{\}\\n", 0o600\);/, "answers asked under the file before are dropped when the routes move to another");
});
