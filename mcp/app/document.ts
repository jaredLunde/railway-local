import { readFileSync } from "node:fs";
import { join } from "node:path";

// The app is one self-contained HTML document (the host allows no network,
// so nothing can be linked). Its layout code lives in layout.js so the unit
// tests can import it, and its font is a file; this puts both into the page.

const HERE = import.meta.dirname;

/** The document a host is given for `ui://railway-dev/canvas.html`. */
export function appDocument(): string {
  const page = readFileSync(join(HERE, "canvas.html"), "utf8");
  const layout = readFileSync(join(HERE, "layout.js"), "utf8").replace(/^export /gm, "");
  const marker = "/*@inline layout.js@*/";
  const fontMarker = "/*@inline Inter@*/";
  if (!page.includes(marker) || !page.includes(fontMarker)) throw new Error("canvas.html has no place for layout.js or the font");
  // Inter, the face Railway's dashboard uses (variable weight, latin, OFL-1.1: fonts/LICENSE-Inter.txt).
  // T3 Code's policy for an app document allows `font-src data:` and nothing else, so it travels inside the page.
  const inter = readFileSync(join(HERE, "fonts", "inter-latin-wght-normal.woff2")).toString("base64");
  const face = `@font-face { font-family: "Inter"; font-style: normal; font-weight: 100 900; font-display: block; src: url(data:font/woff2;base64,${inter}) format("woff2"); }`;
  return page.replace(marker, () => layout).replace(fontMarker, () => face);
}
