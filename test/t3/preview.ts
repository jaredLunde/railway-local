// Draws the app views outside any agent host, for design work and as
// regression pictures: every scene from test/mcp/fixtures.ts in a frame the
// width T3 Code gives an app (644 px), plus light, narrow and full screen.
//
//   node --experimental-strip-types test/t3/preview.ts [--only plan,check-pass] [--dir docs/shots]
//
// Writes docs/shots/app-<name>.png per frame and docs/shots/app-contact-sheet.png.
// A small page plays the host: it answers ui/initialize, sends the tool
// result, answers tools/call with the next scene and honours size-changed,
// as T3 Code does.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { appDocument } from "../../mcp/app/document.ts";
import { scenes } from "../mcp/fixtures.ts";
import { Browser, findChrome, waitFor } from "./cdp.ts";

const HERE = import.meta.dirname;
const args = process.argv.slice(2);
const dir = args.includes("--dir") ? args[args.indexOf("--dir") + 1]! : join(HERE, "..", "..", "docs", "shots");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1]!.split(",") : undefined;

const app = appDocument();
const byName = Object.fromEntries(scenes().map(scene => [scene.name, scene.canvas]));

/** JSON that is safe inside a <script> element. */
const embed = (value: unknown): string => JSON.stringify(value).replaceAll("<", "\\u003c");

interface Frame { name: string; scene: string; width: number; height: number; theme: "dark" | "light"; fixed?: boolean; fullscreen?: boolean; click?: string; alt?: string; extra?: boolean; next?: string; dead?: boolean; label: string }
const frame = (name: string, scene: string, label: string, extra: Partial<Frame> = {}): Frame => ({ name, scene, label, width: 644, height: 320, theme: "dark", ...extra });
const frames: Frame[] = [
  frame("plan", "plan", "Plan: first start"),
  frame("plan-changed", "plan-changed", "Plan: after a change, data kept"),
  frame("starting", "up-starting", "Bring-up: just started"),
  frame("building", "building", "Bring-up: building"),
  frame("pre-deploy", "pre-deploy", "Bring-up: pre-deploy"),
  frame("deploying", "status-starting", "Bring-up: deploying"),
  frame("ready", "status-ready", "Bring-up: ready"),
  frame("live", "up-starting", "Bring-up: reached ready by itself (two refreshes through the host)", { next: "status-ready" }),
  frame("stale", "status-starting", "Bring-up: the thread ended while it was starting", { dead: true }),
  frame("check-pass", "check-pass", "Verification: passed"),
  frame("check-fail", "check-fail", "Verification: one failure"),
  frame("build-failure", "failed", "Failure: build, with the log"),
  frame("crash", "crashed", "Failure: crash on start"),
  frame("port-taken", "port-taken", "Failure: the bring-up did not finish, services up"),
  frame("whole-project", "whole", "Architecture: whole project, 8 resources"),
  frame("slice", "slice", "Architecture: three-service slice"),
  frame("data", "fork", "Architecture: mounted directory, fork, volume"),
  frame("data-ready", "fork-ready", "Bring-up: ready on existing data and a prebuilt image"),
  frame("stopped", "stopped", "Bring-up frame once nothing runs"),
  frame("sandbox-plan", "sandbox-plan", "Sandbox: plan, db on a fork of the environment's volume"),
  frame("sandbox-creating", "sandbox-creating", "Sandbox: being created"),
  frame("sandbox-building", "sandbox-building", "Sandbox: building inside"),
  frame("sandbox-ready", "sandbox-ready", "Sandbox: ready on forked data"),
  frame("sandbox-template", "sandbox-template", "Sandbox: ready, started from a saved template"),
  frame("sandbox-check", "sandbox-check", "Sandbox: verification"),
  frame("narrow-sandbox-check", "sandbox-check", "Narrow 380 px: sandbox verification", { width: 380 }),
  frame("sandbox-show", "sandbox-show", "Sandbox: architecture"),
  frame("forks-forking", "forks-forking", "Forks: one ready, one starting, one being taken"),
  frame("forks-ready", "forks-ready", "Forks: both ready"),
  frame("sweep-fanout", "sweep-fanout", "Twelve forks at once: five up, four starting, three queued"),
  frame("sweep-results", "sweep-results", "Comparison: twelve candidates, one per fork"),
  frame("sweep-untimed", "sweep-untimed", "Comparison: the reported number is not a time, so nothing is called best"),
  frame("sweep-kept", "sweep-kept", "Comparison: the winner kept, the rest deleted"),
  frame("light-sweep", "sweep-results", "Light: comparison", { theme: "light" }),
  frame("narrow-sweep", "sweep-results", "Narrow 380 px: comparison", { width: 380 }),
  frame("light-sandbox-ready", "sandbox-ready", "Light: sandbox ready", { theme: "light" }),
  frame("light-forks", "forks-ready", "Light: forks", { theme: "light" }),
  frame("narrow-forks", "forks-ready", "Narrow 380 px: forks", { width: 380 }),
  frame("light-plan", "plan", "Light: plan", { theme: "light" }),
  frame("light-ready", "status-ready", "Light: ready", { theme: "light" }),
  frame("light-check", "check-fail", "Light: verification failure", { theme: "light" }),
  frame("light-whole", "whole", "Light: architecture", { theme: "light" }),
  frame("narrow-ready", "status-ready", "Narrow 380 px: ready", { width: 380 }),
  frame("narrow-check", "check-fail", "Narrow 380 px: verification", { width: 380 }),
  frame("narrow-whole", "whole", "Narrow 380 px: architecture", { width: 380 }),
  frame("fullscreen", "whole", "Full screen 1280 x 800: architecture", { width: 1280, height: 800, fullscreen: true }),
  frame("fullscreen-plan", "plan", "Full screen 1280 x 800: plan", { width: 1280, height: 800, fullscreen: true }),
  // Extra shots (--extras): a row opened, by a click on it inside the frame.
  frame("open-ready", "status-ready", "Opened: a service row on a ready bring-up", { extra: true, click: '[data-row="db"] .r-main' }),
  frame("open-check", "sandbox-check", "Opened: a passing check", { extra: true, click: '[data-row="group-Isolation"] .r-main' }),
  frame("open-sweep", "sweep-results", "Opened: what was ruled out in the comparison", { extra: true, click: '[data-row="ruled-out"] .r-main' }),
  frame("open-sweep-what", "sweep-results", "Opened: how the comparison was run", { extra: true, click: '[data-row="compared"] .r-main' }),
  frame("open-sweep-answer", "sweep-results", "Opened: the answer", { extra: true, click: '[data-answer] .r-main' }),
  frame("open-sweep-other", "sweep-results", "Opened: a runner-up, with the way to keep it instead", { extra: true, click: '[data-row="try-7"] .r-main' }),
  frame("open-sweep-untimed", "sweep-untimed", "Opened: a candidate where nothing is called best", { extra: true, click: '[data-row="try-7"] .r-main' }),
  frame("open-sweep-kept", "sweep-kept", "Opened: what was deleted after keeping", { extra: true, click: '[data-row="deleted"] .r-main' }),
  frame("open-check-fail", "check-fail", "Opened: the checks that passed beside a failure", { extra: true, click: '[data-row="passed"] .r-main' }),
  frame("alt-build-grey", "failed", "Not chosen: build failure with the up services' marks left grey", { extra: true, alt: "grey-ok" }),
  frame("alt-forks-dot", "forks-ready", "Not chosen: forks as a grey glyph plus a green dot", { extra: true, alt: "fork-dot" }),
  frame("open-plan", "plan", "Opened: the dangling references on the plan", { extra: true, click: '[data-row="dangling-api"] .r-main' }),
  frame("open-forks", "forks-ready", "Opened: a fork", { extra: true, click: '[data-row="try-index-2"] .r-main' }),
].filter(entry => args.includes("--extras") || !entry.extra).filter(entry => !only || only.includes(entry.name) || only.includes(entry.scene));

const page = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #0a0a0a; color: #818181; font: 12px -apple-system, system-ui; display: flex; flex-wrap: wrap; gap: 22px 20px; align-items: flex-start; }
  figure { margin: 0; } figcaption { margin: 0 0 6px 2px; }
  iframe { display: block; border: 0; background: transparent; }
  figure.light { background: #fcfcfc; outline: 10px solid #fcfcfc; color: #71717b; }
</style></head><body>
<script>
const APP = ${embed(app)};
const SCENES = ${embed(byName)};
const FRAMES = ${JSON.stringify(frames)};
const done = [];
FRAMES.forEach((frame, index) => {
  const figure = document.createElement("figure");
  figure.className = frame.theme;
  figure.dataset.name = frame.name;
  const caption = document.createElement("figcaption");
  caption.textContent = frame.label;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts allow-forms");
  iframe.width = frame.width; iframe.height = frame.height; iframe.dataset.index = index;
  iframe.srcdoc = APP;
  figure.append(caption, iframe);
  document.body.append(figure);
  let calls = 0;
  window.addEventListener("message", event => {
    if (event.source !== iframe.contentWindow) return;
    const message = event.data;
    const send = payload => iframe.contentWindow.postMessage({ jsonrpc: "2.0", ...payload }, "*");
    if (message.method === "ui/initialize") send({ id: message.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "preview:" + frame.name, version: "0" }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { theme: frame.theme, displayMode: frame.fullscreen ? "fullscreen" : "inline", availableDisplayModes: ["inline", "fullscreen"] } } });
    if (message.method === "ui/notifications/initialized") {
      send({ method: "ui/notifications/tool-input", params: { arguments: {} } });
      send({ method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "" }], structuredContent: SCENES[frame.scene] } });
      setTimeout(() => { done[index] = true; document.body.dataset.done = String(done.filter(Boolean).length); }, frame.next ? 5200 : frame.dead ? 7200 : 350);
    }
    if (message.method === "tools/call") {
      calls += 1;
      if (frame.dead) send({ id: message.id, error: { code: -32000, message: "The app's thread is not running" } });
      else send({ id: message.id, result: { content: [], structuredContent: SCENES[frame.next && calls > 1 ? frame.next : frame.next ? "status-starting" : frame.scene] } });
    }
    if (message.method === "ui/notifications/size-changed" && !frame.fixed && !frame.fullscreen) iframe.height = Math.round(message.params.height);
  });
});
</script></body></html>`;

const chrome = findChrome();
if (!chrome) throw new Error("No headless Chrome found under ~/.t3/tools; set T3_PROOF_CHROME.");
const temp = mkdtempSync(join(tmpdir(), "app-preview-"));
const file = join(temp, "preview.html");
writeFileSync(file, page);
const browser = await Browser.launch(chrome, { width: 1368, height: 1000 });
try {
  await browser.goto(pathToFileURL(file).href);
  await waitFor("every frame to render", 30_000, async () => (await browser.evaluate<string>("(document.body && document.body.dataset.done) || '0'")) === String(frames.length), 200);
  const clicks = Object.fromEntries(frames.filter(entry => entry.click).map(entry => [`preview:${entry.name}`, entry.click]));
  const alts = Object.fromEntries(frames.filter(entry => entry.alt).map(entry => [`preview:${entry.name}`, entry.alt]));
  if (Object.keys(clicks).length || Object.keys(alts).length) await browser.frameEvaluate("about:srcdoc", `(() => { const alt = ${JSON.stringify(alts)}[document.body.dataset.host]; if (alt) document.documentElement.dataset.alt = alt; const sel = ${JSON.stringify(clicks)}[document.body.dataset.host]; const el = sel && document.querySelector(sel); if (el) el.click(); return Boolean(el); })()`);
  await new Promise(resolve => setTimeout(resolve, 500));
  const height = await browser.evaluate<number>("document.documentElement.scrollHeight");
  await browser.resize(1368, Math.min(16000, height + 20));
  await new Promise(resolve => setTimeout(resolve, 500));
  mkdirSync(dir, { recursive: true });
  if (!only) for (const stale of readdirSync(dir).filter(name => /^app-.*\.png$/.test(name))) rmSync(join(dir, stale));
  const rects = await browser.evaluate<Array<{ name: string; x: number; y: number; width: number; height: number }>>("[...document.querySelectorAll('figure')].map(f => { const r = f.querySelector('iframe').getBoundingClientRect(); return { name: f.dataset.name, x: r.x, y: r.y, width: r.width, height: r.height }; })");
  for (const rect of rects) writeFileSync(join(dir, `app-${rect.name}.png`), await browser.screenshot({ x: Math.max(0, rect.x - 10), y: Math.max(0, rect.y - 10), width: rect.width + 20, height: rect.height + 20 }));
  if (!only) writeFileSync(join(dir, "app-contact-sheet.png"), await browser.screenshot());
  const states = await browser.frameEvaluate<{ mode: string; h: number; w: number; sh: number; over: string[] }>("about:srcdoc", `(() => { const over = [...document.querySelectorAll('.name, .modifier .what, .modifier .how, .addr .text, #bar .project, .status, .r-name, .r-fact')].filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible').map(e => e.className + ':' + e.textContent.slice(0, 24)); return { mode: document.body.dataset.mode, h: window.innerHeight, w: window.innerWidth, sh: document.documentElement.scrollHeight, over }; })()`);
  states.forEach((state, index) => console.log(`${(frames[index]?.name ?? "?").padEnd(16)} ${String(state.mode).padEnd(10)} ${state.w}x${state.h}${state.over.length ? `  CLIPPED: ${state.over.join(" | ")}` : ""}`));
  // Measured in each frame's own DOM: what a person is shown at rest.
  const measured = await browser.frameEvaluate<Record<string, unknown>>("about:srcdoc", `(() => {
    const root = document.getElementById('frame');
    const shown = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false; } const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const sizes = new Set(), colours = new Set(); let words = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent.trim(); const parent = node.parentElement;
      if (!text || !parent || parent.closest('script,style') || !shown(parent)) continue;
      const tokens = text.split(/\\s+/).filter(token => /[\\p{L}\\p{N}]/u.test(token));
      if (!tokens.length) continue;
      words += tokens.length; const style = getComputedStyle(parent); sizes.add(style.fontSize); colours.add(style.color);
    }
    // Every colour a person can see that is not a grey: text, icons, borders and fills, with a greyscale filter honoured.
    const loud = new Set(), roles = {};
    const hue = c => { const [r, g, b] = c; return r > g + 70 && r > b + 50 && b < 140 ? 'red' : g > r + 30 && g > b ? 'green' : b > 150 && r > 120 && g < 120 ? 'violet' : r > 180 && g > 140 && b < 110 ? 'yellow' : b > r + 30 && b > g ? 'blue' : 'other'; };
    let role = 'text';
    const note = (value, el) => { const m = /rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?/.exec(value || ''); if (!m || (m[4] !== undefined && Number(m[4]) < 0.05)) return; const c = [Number(m[1]), Number(m[2]), Number(m[3])]; if (Math.max(...c) - Math.min(...c) <= 24) return; for (let e = el; e && e !== document.documentElement; e = e.parentElement) if (/grayscale\\(1\\)/.test(getComputedStyle(e).filter)) return; loud.add(c.map(n => Math.round(n)).join(',')); const what = role === 'text' ? 'text "' + el.textContent.trim().slice(0, 28) + '"' : role + ' ' + (el.closest('[data-keep]') ? 'Keep button' : el.closest('.r-mark, .m') ? 'status mark' : el.closest('.online, .status') ? 'status mark' : String(el.className.baseVal ?? el.className).split(' ')[0] || el.tagName.toLowerCase()); const h = hue(c); (roles[h] ||= new Set()).add(what); };
    for (const el of root.querySelectorAll('*')) {
      if (!shown(el)) continue;
      const style = getComputedStyle(el);
      role = 'text'; if ([...el.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) note(style.color, el);
      role = 'fill'; note(style.backgroundColor, el);
      role = 'border';
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) if (parseFloat(style['border' + side + 'Width']) > 0 && style['border' + side + 'Style'] !== 'none') note(style['border' + side + 'Color'], el);
      role = 'icon'; if (el instanceof SVGGeometryElement) { if (style.fill !== 'none') note(style.fill, el); if (style.stroke !== 'none') note(style.stroke, el); }
    }
    const controls = [...root.querySelectorAll('button, a[href], summary, [role="button"], [tabindex]:not([tabindex="-1"])')].filter(el => !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
    // One right edge: where the header's figure and every row's value end.
    const edges = [...root.querySelectorAll('[data-bar-state], .r-fact, .keep, .tick')].filter(el => shown(el) && (el.matches('.tick') || el.textContent.trim())).map(el => { const range = document.createRange(); range.selectNodeContents(el); const box = el.getBoundingClientRect(); const inner = el.matches('.keep, .tick') ? (el.matches('.tick') ? el.parentElement.getBoundingClientRect() : box) : { right: Math.min(box.right, range.getBoundingClientRect().right) }; return { what: el.matches('[data-bar-state]') ? 'header' : el.matches('.keep') ? 'Keep' : el.matches('.tick') ? 'chevron' : 'row', right: Math.round(inner.right * 10) / 10 }; });
    const edgeX = [...new Set(edges.filter(edge => edge.what === 'header' || edge.what === 'chevron').map(edge => edge.right))], valueX = [...new Set(edges.filter(edge => edge.what === 'row' || edge.what === 'Keep').map(edge => edge.right))];
    const rightEdges = [...new Set(edges.map(edge => edge.right))];
    return { edgeX, valueX, aligned: edgeX.length <= 1 && valueX.length <= 1, rightEdges, rightEdgeCount: edges.length, coloursByRole: Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, [...v].sort()])), name: String(document.body.dataset.host).replace(/^preview:/, ''), words, fontSizes: sizes.size, textColours: colours.size, interactive: controls.length, interactiveShownAtRest: controls.filter(shown).length, height: Math.round(root.getBoundingClientRect().height), nonGreyColours: loud.size, nonGrey: [...loud], sizes: [...sizes].sort(), };
  })()`);
  writeFileSync(join(dir, "metrics.json"), `${JSON.stringify(Object.fromEntries(measured.map(entry => [entry.name, entry])), null, 2)}\n`);
  for (const error of browser.console) console.log(`console: ${error}`);
  console.log(`${frames.length} frames -> ${dir}/app-*.png`);
} finally {
  await browser.close();
  rmSync(temp, { recursive: true, force: true });
}
