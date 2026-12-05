import assert from "node:assert/strict";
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
