import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { Browser, findChrome } from "../../test/t3/cdp.ts";

// Opens docs/proof/index.html in headless Chrome the way a published Artifact
// shows it (the body wrapped in a document skeleton), at desktop and phone
// widths in light and dark, and saves screenshots under docs/proof/review/:
// one slice per screenful, so each can be looked at full size.
//
//   node --experimental-strip-types docs/proof/review.ts [--only desktop-dark]
//
// Also reports anything wider than the viewport (horizontal page scroll),
// images that failed to load and console errors. Exit 1 if it finds any.

const HERE = import.meta.dirname;
const OUT = join(HERE, "review");
const chrome = findChrome();
if (!chrome) {
  console.error("no chrome-headless-shell under ~/.t3/tools (set T3_PROOF_CHROME)");
  process.exit(1);
}
const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex >= 0 ? process.argv[onlyIndex + 1] : undefined;

const TYPES: Record<string, string> = { ".png": "image/png", ".html": "text/html; charset=utf-8", ".json": "application/json" };
const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent((request.url ?? "/").split("?")[0]!)).replace(/^(\.\.[/\\])+/, "");
  if (path === "/" || path === "/index.html") {
    response.writeHead(200, { "content-type": TYPES[".html"] });
    response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${readFileSync(join(HERE, "index.html"), "utf8")}</body></html>`);
    return;
  }
  const file = join(HERE, path);
  if (!file.startsWith(HERE) || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as { port: number }).port;

mkdirSync(OUT, { recursive: true });
const variants = [
  { name: "desktop-light", width: 1280, height: 900, scheme: "light" as const },
  { name: "desktop-dark", width: 1280, height: 900, scheme: "dark" as const },
  { name: "phone-light", width: 400, height: 860, scheme: "light" as const },
  { name: "phone-dark", width: 400, height: 860, scheme: "dark" as const },
].filter(variant => !only || variant.name === only);
for (const file of readdirSync(OUT)) if (variants.some(variant => file.startsWith(`${variant.name}-`))) rmSync(join(OUT, file));

let problems = 0;
const browser = await Browser.launch(chrome, { width: 1280, height: 900 });
const session = (browser as unknown as { page: string }).page;
try {
  for (const variant of variants) {
    await browser.send("Emulation.setDeviceMetricsOverride", { width: variant.width, height: variant.height, deviceScaleFactor: variant.width < 600 ? 2 : 1, mobile: variant.width < 600 }, session);
    await browser.colorScheme(variant.scheme);
    await browser.goto(`http://127.0.0.1:${port}/`);
    await new Promise(resolve => setTimeout(resolve, 600));
    const facts = await browser.evaluate<{ height: number; scrollWidth: number; broken: string[]; wide: string[] }>(`(async () => {
      for (const img of document.images) img.loading = "eager";
      await Promise.all([...document.images].filter(img => img.getAttribute("src")).map(img => img.complete ? null : new Promise(done => { img.onload = img.onerror = done; })));
      await document.fonts.ready;
      const width = document.documentElement.clientWidth;
      const wide = [...document.querySelectorAll("body *")].filter(el => {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.right <= width + 1) return false;
        for (let up = el.parentElement; up; up = up.parentElement) { const o = getComputedStyle(up).overflowX; if (o === "auto" || o === "scroll" || o === "hidden") { if (up !== document.body) return false; } }
        return true;
      }).slice(0, 8).map(el => el.tagName.toLowerCase() + "." + el.className + " right=" + Math.round(el.getBoundingClientRect().right));
      return { height: document.documentElement.scrollHeight, scrollWidth: document.documentElement.scrollWidth, broken: [...document.images].filter(img => img.getAttribute("src") && !img.naturalWidth).map(img => img.getAttribute("src")), wide };
    })()`);
    const slices = Math.ceil(facts.height / variant.height);
    for (let index = 0; index < slices; index++) {
      const y = index * variant.height;
      const { data } = await browser.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { x: 0, y, width: variant.width, height: Math.min(variant.height, facts.height - y), scale: 1 } }, session);
      writeFileSync(join(OUT, `${variant.name}-${String(index + 1).padStart(2, "0")}.png`), Buffer.from(data, "base64"));
    }
    // The lightbox: select the first screenshot, expect the dialog open with a loaded image, then dismiss it.
    const opened = await browser.evaluate<{ open: boolean; loaded: boolean }>(`(async () => {
      document.querySelector("[data-full]").click();
      const box = document.getElementById("lightbox");
      const img = box.querySelector("img");
      await new Promise(done => img.complete ? done(null) : (img.onload = img.onerror = done));
      return { open: box.open, loaded: img.naturalWidth > 0 };
    })()`);
    if (variant.name === variants[0]!.name) writeFileSync(join(OUT, `${variant.name}-lightbox.png`), await browser.screenshot());
    const closed = await browser.evaluate<boolean>(`(document.querySelector("#lightbox .stage").click(), !document.getElementById("lightbox").open)`);
    const lightbox = opened.open && opened.loaded && closed ? [] : [`lightbox: open=${opened.open} image loaded=${opened.loaded} closes=${closed}`];
    const issues = [...lightbox, facts.scrollWidth > variant.width ? `page scrolls sideways: ${facts.scrollWidth}px wide in a ${variant.width}px viewport` : "", ...facts.wide.map(item => `wider than the viewport: ${item}`), ...facts.broken.map(src => `image did not load: ${src}`), ...browser.console.splice(0).map(line => `console: ${line}`)].filter(Boolean);
    problems += issues.length;
    console.log(`${variant.name.padEnd(14)} ${variant.width}px  ${facts.height}px tall  ${slices} slices${issues.length ? "" : "  no layout problems found"}`);
    for (const issue of issues) console.log(`  ✗ ${issue}`);
  }
} finally {
  await browser.close();
  server.close();
}
console.log(`screenshots in docs/proof/review/`);
process.exit(problems ? 1 : 0);
