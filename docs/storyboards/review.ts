// Opens docs/storyboards/index.html the way a published Artifact shows it (the fragment wrapped in a
// document skeleton) in headless Chrome and saves screenshots under docs/storyboards/review/.
//
//   node --experimental-strip-types docs/storyboards/review.ts [--only desktop-dark]
//
// "unrolled" variants wrap every strip so all frames of a board are on screen at once.
// Reports horizontal page scroll, images that did not load and console errors; exit 1 on any.

import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { Browser, findChrome } from "../../test/t3/cdp.ts";

const HERE = import.meta.dirname;
const OUT = join(HERE, "review");
const chrome = findChrome();
if (!chrome) {
  console.error("no chrome-headless-shell under ~/.t3/tools");
  process.exit(1);
}
const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;
const TYPES: Record<string, string> = { ".png": "image/png", ".html": "text/html; charset=utf-8" };
const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent((request.url ?? "/").split("?")[0]!)).replace(/^(\.\.[/\\])+/, "");
  if (path === "/" || path === "/index.html") {
    response.writeHead(200, { "content-type": TYPES[".html"] });
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>body{margin:0;font:14px system-ui}img{max-width:100%}[hidden]{display:none!important}</style></head><body>${readFileSync(join(HERE, "index.html"), "utf8")}</body></html>`);
    return;
  }
  const file = join(HERE, path);
  if (!file.startsWith(HERE) || !existsSync(file)) return void response.writeHead(404).end();
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;
mkdirSync(OUT, { recursive: true });

const variants = [
  { name: "desktop-dark", width: 1440, height: 1000, scheme: "dark" as const, unroll: false },
  { name: "desktop-light", width: 1440, height: 1000, scheme: "light" as const, unroll: false },
  { name: "unrolled-dark", width: 1440, height: 1000, scheme: "dark" as const, unroll: true },
  { name: "unrolled-light", width: 1440, height: 1000, scheme: "light" as const, unroll: true },
  { name: "phone-light", width: 400, height: 1500, scheme: "light" as const, unroll: false },
  { name: "phone-dark", width: 400, height: 1500, scheme: "dark" as const, unroll: false },
].filter(variant => !only || variant.name === only);
for (const file of readdirSync(OUT)) if (variants.some(variant => file.startsWith(`${variant.name}-`))) rmSync(join(OUT, file));

let problems = 0;
const browser = await Browser.launch(chrome, { width: 1440, height: 1000 });
const session = (browser as unknown as { page: string }).page;
try {
  for (const variant of variants) {
    const phone = variant.width < 600;
    await browser.send("Emulation.setDeviceMetricsOverride", { width: variant.width, height: variant.height, deviceScaleFactor: phone ? 2 : 1, mobile: phone }, session);
    await browser.colorScheme(variant.scheme);
    await browser.goto(`http://127.0.0.1:${port}/`);
    await new Promise(resolve => setTimeout(resolve, 700));
    const facts = await browser.evaluate<{ height: number; scrollWidth: number; broken: string[]; wide: string[]; fonts: string }>(`(async () => {
      ${variant.unroll ? `const style = document.createElement("style"); style.textContent = ".strip{flex-wrap:wrap;overflow:visible;row-gap:34px}"; document.head.append(style);` : ""}
      for (const img of document.images) img.loading = "eager";
      await Promise.all([...document.images].filter(img => img.getAttribute("src")).map(img => img.complete ? null : new Promise(done => { img.onload = img.onerror = done; })));
      await document.fonts.ready;
      const width = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll("body *")].filter(el => {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.right <= width + 1) return false;
        for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) { const o = getComputedStyle(up).overflowX; if (o !== "visible") return false; }
        return true;
      }).slice(0, 8).map(el => el.tagName.toLowerCase() + "." + el.className + " right=" + Math.round(el.getBoundingClientRect().right));
      return { height: document.documentElement.scrollHeight, scrollWidth: document.documentElement.scrollWidth, broken: [...document.images].filter(img => img.getAttribute("src") && !img.naturalWidth).map(img => img.getAttribute("src")), wide,
        fonts: ["Inter", "Inter Tight", "JetBrains Mono"].map(name => name + ":" + document.fonts.check("500 12px '" + name + "'")).join(" ") };
    })()`);
    const slices = Math.ceil(facts.height / variant.height);
    for (let index = 0; index < slices; index++) {
      const y = index * variant.height;
      const { data } = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width: variant.width, height: Math.min(variant.height, facts.height - y), scale: 1 } }, session);
      writeFileSync(join(OUT, `${variant.name}-${String(index + 1).padStart(2, "0")}.png`), Buffer.from(data, "base64"));
    }
    const extra: string[] = [];
    if (variant.name === "desktop-dark") {
      // Next button, arrow key and the lightbox, once.
      const moved = await browser.evaluate<{ button: number; key: number }>(`(async () => {
        const board = document.getElementById("s2"); const strip = board.querySelector(".strip");
        board.querySelector('.nav button[data-dir="1"]').click(); await new Promise(done => setTimeout(done, 700));
        const button = strip.scrollLeft; strip.focus();
        strip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); await new Promise(done => setTimeout(done, 700));
        return { button, key: strip.scrollLeft };
      })()`);
      if (!(moved.button > 0 && moved.key > moved.button)) extra.push(`strip navigation: button ${moved.button}px, key ${moved.key}px`);
      const opened = await browser.evaluate<{ open: boolean; loaded: boolean }>(`(async () => {
        document.querySelector("#s2 .shot").click(); const box = document.getElementById("lightbox"); const img = box.querySelector("img");
        await new Promise(done => img.complete ? done(null) : (img.onload = img.onerror = done));
        return { open: box.open, loaded: img.naturalWidth > 0 };
      })()`);
      writeFileSync(join(OUT, `${variant.name}-lightbox.png`), await browser.screenshot());
      const closed = await browser.evaluate<boolean>(`(document.querySelector("#lightbox .stage").click(), !document.getElementById("lightbox").open)`);
      if (!(opened.open && opened.loaded && closed)) extra.push(`lightbox: open=${opened.open} loaded=${opened.loaded} closes=${closed}`);
    }
    const issues = [...extra, facts.scrollWidth > variant.width ? `page scrolls sideways: ${facts.scrollWidth}px in ${variant.width}px` : "", ...facts.wide.map(item => `wider than the viewport: ${item}`), ...facts.broken.map(src => `image did not load: ${src}`), ...browser.console.splice(0).map(line => `console: ${line}`)].filter(Boolean);
    problems += issues.length;
    console.log(`${variant.name.padEnd(15)} ${variant.width}px  ${facts.height}px tall  ${slices} slices  fonts ${facts.fonts}${issues.length ? "" : "  no layout problems found"}`);
    for (const issue of issues) console.log(`  x ${issue}`);
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(problems ? 1 : 0);
