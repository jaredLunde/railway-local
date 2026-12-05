// Opens docs/design/page/index.html the way a published Artifact shows it (the fragment wrapped in a
// document skeleton) in headless Chrome, and saves screenshots under docs/design/page/review/:
// page slices at 1280 px and 400 px, light and dark, and one image per figure (light and dark).
// The Artifact viewer renders Mermaid itself; here a Mermaid build found beside the monorepo, if any,
// stands in for it, and every block is parsed so a syntax error fails the run.
//
//   node --experimental-strip-types docs/design/page/review.ts [--figures-only]
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Browser, findChrome } from "../../../test/t3/cdp.ts";

const HERE = import.meta.dirname;
const OUT = join(HERE, "review");
const chrome = findChrome();
if (!chrome) { console.error("no chrome-headless-shell under ~/.t3/tools"); process.exit(1); }
const MERMAID = join(homedir(), "Code/monorepo/node_modules/.pnpm/mermaid@10.8.0/node_modules/mermaid/dist/mermaid.min.js");
const hasMermaid = existsSync(MERMAID);
const figuresOnly = process.argv.includes("--figures-only");
const server = createServer((request, response) => {
  if (request.url === "/mermaid.js" && hasMermaid) { response.writeHead(200, { "content-type": "text/javascript" }); return void response.end(readFileSync(MERMAID)); }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>${readFileSync(join(HERE, "index.html"), "utf8")}${hasMermaid ? `<script>window.__src=[...document.querySelectorAll("pre.mermaid")].map(p=>p.textContent)</script><script src="/mermaid.js"></script><script>mermaid.initialize({startOnLoad:false})</script>` : ""}</body></html>`);
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
mkdirSync(OUT, { recursive: true });
for (const file of readdirSync(OUT)) rmSync(join(OUT, file));

const variants = [
  { name: "desktop-light", width: 1280, height: 1100, scheme: "light" as const },
  { name: "desktop-dark", width: 1280, height: 1100, scheme: "dark" as const },
  { name: "phone-light", width: 400, height: 1400, scheme: "light" as const },
  { name: "phone-dark", width: 400, height: 1400, scheme: "dark" as const },
];
let problems = 0;
const browser = await Browser.launch(chrome, { width: 1280, height: 1100 });
const session = (browser as unknown as { page: string }).page;
try {
  for (const variant of variants) {
    const phone = variant.width < 600;
    await browser.send("Emulation.setDeviceMetricsOverride", { width: variant.width, height: variant.height, deviceScaleFactor: phone ? 2 : 1, mobile: phone }, session);
    await browser.colorScheme(variant.scheme);
    await browser.goto(`http://127.0.0.1:${port}/`);
    await new Promise(resolve => setTimeout(resolve, 900));
    const facts = await browser.evaluate<{ height: number; scrollWidth: number; wide: string[]; fonts: string; mermaid: string[]; figures: { id: string; x: number; y: number; w: number; h: number }[] }>(`(async () => {
      await document.fonts.ready;
      const errors = [];
      if (window.mermaid) {
        mermaid.initialize({ startOnLoad: false, theme: ${JSON.stringify(variant.scheme === "dark" ? "dark" : "neutral")}, securityLevel: "strict" });
        let i = 0;
        const pres = [...document.querySelectorAll("pre.mermaid")]; for (const pre of pres) { i++; try { await mermaid.parse(window.__src[i - 1]); } catch (error) { errors.push("mermaid block " + i + " (" + (pre.closest("figure")?.id ?? "?") + "): " + String(error.message ?? error).split("\\n").slice(0, 4).join(" | ").slice(0, 400)); } }
        try { await mermaid.run({ querySelector: "pre.mermaid" }); } catch (error) { errors.push("mermaid run: " + String(error.message ?? error).slice(0, 200)); }
      }
      const width = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll("body *")].filter(el => {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.right <= width + 1) return false;
        for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) { const o = getComputedStyle(up).overflowX; if (o !== "visible") return false; }
        return true;
      }).slice(0, 8).map(el => el.tagName.toLowerCase() + "." + el.className + " right=" + Math.round(el.getBoundingClientRect().right));
      const figures = [...document.querySelectorAll("figure[id]")].map(el => { const b = el.getBoundingClientRect(); return { id: el.id, x: Math.max(0, b.left + scrollX - 8), y: b.top + scrollY - 8, w: Math.min(width, b.width + 16), h: b.height + 16 }; });
      return { height: document.documentElement.scrollHeight, scrollWidth: document.documentElement.scrollWidth, wide, mermaid: errors, figures,
        fonts: ["IBM Plex Sans", "IBM Plex Mono"].map(name => name + ":" + document.fonts.check("500 12px '" + name + "'")).join(" ") };
    })()`);
    const shot = async (file: string, clip: { x: number; y: number; width: number; height: number }) => {
      const { data } = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...clip, scale: 1 } }, session);
      writeFileSync(join(OUT, file), Buffer.from(data, "base64"));
    };
    const slices = Math.ceil(facts.height / variant.height);
    if (!figuresOnly) for (let index = 0; index < slices; index++) {
      const y = index * variant.height;
      await shot(`${variant.name}-${String(index + 1).padStart(2, "0")}.png`, { x: 0, y, width: variant.width, height: Math.min(variant.height, facts.height - y) });
    }
    if (!phone) for (const [index, f] of facts.figures.entries()) await shot(`fig-${String(index + 1).padStart(2, "0")}-${f.id}-${variant.scheme}.png`, { x: f.x, y: f.y, width: f.w, height: f.h });
    const issues = [facts.scrollWidth > variant.width ? `page scrolls sideways: ${facts.scrollWidth}px in ${variant.width}px` : "", ...facts.wide.map(item => `wider than the viewport: ${item}`), ...facts.mermaid, ...browser.console.splice(0).map(line => `console: ${line}`)].filter(Boolean);
    problems += issues.length;
    console.log(`${variant.name.padEnd(14)} ${variant.width}px  ${facts.height}px tall  ${slices} slices  ${facts.figures.length} figures  fonts ${facts.fonts}  mermaid ${hasMermaid ? "rendered locally" : "not rendered (no local build)"}${issues.length ? "" : "  no problems found"}`);
    for (const issue of issues) console.log(`  x ${issue}`);
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(problems ? 1 : 0);
