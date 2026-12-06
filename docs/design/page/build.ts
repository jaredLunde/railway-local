// Assembles docs/design/page/index.html from src/: the stylesheet, the body parts in order, and the
// hand-authored SVG figures (src/figs*.ts) substituted for {{fig:name}}.
//
//   node --experimental-strip-types docs/design/page/build.ts
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { figs as a, waitKey } from "./src/figs1.ts";
import { figs as b } from "./src/figs2.ts";

const HERE = import.meta.dirname;
const SRC = join(HERE, "src");
const figs: Record<string, string> = { ...a, ...b, waitKey };
const parts = readdirSync(SRC).filter(f => /^body-\d+.*\.html$/.test(f)).sort();
let body = parts.map(f => readFileSync(join(SRC, f), "utf8")).join("\n");
const used = new Set<string>();
body = body.replace(/\{\{fig:([\w-]+)\}\}/g, (_, name) => { if (!(name in figs)) throw new Error(`no figure ${name}`); used.add(name); return figs[name]; });
for (const name of Object.keys(figs)) if (!used.has(name)) console.warn(`figure not used: ${name}`);
// Number figures in order of appearance; resolve {{ref:id}} to "Figure n".
let n = 0;
const numbers: Record<string, number> = {};
body = body.replace(/<figure id="([\w-]+)">/g, (m, id) => { numbers[id] = ++n; return m; });
body = body.replace(/\{\{n:([\w-]+)\}\}/g, (_, id) => { if (!numbers[id]) throw new Error(`no figure id ${id}`); return String(numbers[id]); });
body = body.replace(/\{\{ref:([\w-]+)\}\}/g, (_, id) => { if (!numbers[id]) throw new Error(`no figure id ${id}`); return `<a href="#${id}">Figure ${numbers[id]}</a>`; });
// A section whose <h2> has no number (the status section) is listed without one and does not move the count.
const toc = [...body.matchAll(/<section id="([\w-]+)">\s*<h2>(?:<span class="n">(\d+)<\/span>)?([^<]+)<\/h2>/g)].map(m => `<li${m[2] ? "" : ' class="un"'}><a href="#${m[1]}">${m[3].trim()}</a></li>`).join("");
body = body.replaceAll("{{toc}}", toc);
const html = `<title>UberSandbox Design</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap">
<style>
${readFileSync(join(SRC, "style.css"), "utf8")}</style>
${body}
`;
writeFileSync(join(HERE, "index.html"), html);
console.log(`index.html ${(html.length / 1024).toFixed(0)} KB, ${n} figures, ${(html.match(/class="mermaid"/g) ?? []).length} mermaid`);
