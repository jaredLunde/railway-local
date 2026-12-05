// The drawing vocabulary shared by every hand-authored figure. No library: strings of SVG.
// One shape per thing, everywhere: zone (a machine or a party), box (a process), repository (box with
// a commit glyph), volume (cylinder). Accent = the point of the figure. Dashed = designed, not built.

export const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
let cur = "";
type Pt = [number, number];
type Lines = string | string[];
const arr = (l: Lines) => (Array.isArray(l) ? l : [l]);

export function F(id: string, w: number, h: number, aria: string, min: number, body: () => unknown): string {
  cur = id;
  const inner = [body()].flat(9).join("");
  const mk = (n: string, c: string) => `<marker id="${id}-${n}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0 0.8L10 5L0 9.2z" class="hd ${c}"/></marker>`;
  return `<div class="figscroll" tabindex="0"><svg class="dg" id="${id}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(aria)}" style="min-width:${min}px"><defs>${mk("k", "")}${mk("acc", "acc")}${mk("warn", "warn")}${mk("stop", "stop")}${mk("mute", "mute")}</defs>${inner}</svg></div>`;
}

export const T = (x: number, y: number, s: string, cls = "", anchor = "start") => `<text x="${x}" y="${y}" class="${cls}" text-anchor="${anchor}">${esc(s)}</text>`;
export const TL = (x: number, y: number, lines: Lines, cls = "s", anchor = "start", lh = 14) => arr(lines).map((l, i) => T(x, y + i * lh, l, cls, anchor)).join("");

export function wrap(s: string, n: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of s.split(" ")) {
    if (line && (line + " " + word).length > n) { out.push(line); line = word; } else line = line ? line + " " + word : word;
  }
  if (line) out.push(line);
  return out;
}

export const zone = (x: number, y: number, w: number, h: number, kind: string, title: string) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" class="zone z-${kind}"/>` + T(x + 12, y + 19, title, "zt");

function centred(x: number, y: number, w: number, h: number, lines: Lines, dx = 0): string {
  const ls = arr(lines);
  const lh = 14;
  const top = y + h / 2 - ((ls.length - 1) * lh) / 2 + 4;
  return ls.map((l, i) => T(x + w / 2 + dx, top + i * lh, l, i === 0 ? "t" : "s", "middle")).join("");
}
export const box = (x: number, y: number, w: number, h: number, lines: Lines, cls = "") =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" class="bx ${cls}"/>` + centred(x, y, w, h, lines);
export function repo(x: number, y: number, w: number, h: number, lines: Lines, cls = ""): string {
  const gx = x + 15, gy = y + h / 2;
  const stroke = cls.includes("acc") ? "ln acc" : "ln";
  const dot = (cx: number, cy: number) => `<circle cx="${cx}" cy="${cy}" r="3.2" class="bx ${cls.replace("new", "")}" style="stroke-dasharray:none"/>`;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" class="bx ${cls}"/>` +
    `<path d="M${gx} ${gy - 9}V${gy + 9}M${gx} ${gy + 3}Q${gx + 9} ${gy + 3} ${gx + 9} ${gy - 5}" class="${stroke}" style="stroke-width:1.3"/>` + dot(gx, gy - 10) + dot(gx, gy + 10) + dot(gx + 9, gy - 7) +
    centred(x, y, w, h, lines, 10);
}
export function cyl(x: number, y: number, w: number, h: number, lines: Lines, cls = ""): string {
  const r = 7;
  return `<path d="M${x} ${y + r}v${h - 2 * r}a${w / 2} ${r} 0 0 0 ${w} 0v${-(h - 2 * r)}a${w / 2} ${r} 0 0 0 ${-w} 0a${w / 2} ${r} 0 0 0 ${w} 0" class="bx ${cls}"/>` + centred(x, y + r, w, h - r, lines);
}

interface AO { c?: string; dash?: boolean; lx?: number; ly?: number; la?: string; both?: boolean; none?: boolean; seg?: number }
/** A polyline with an arrowhead and an optional label. The label sits on segment `seg` (default: the longest). */
export function A(pts: Pt[], label: Lines = "", o: AO = {}): string {
  const c = o.c ?? "";
  const d = pts.map((p, i) => (i ? "L" : "M") + p[0] + " " + p[1]).join("");
  const m = `url(#${cur}-${c || "k"})`;
  let out = `<path d="${d}" class="ln ${c}${o.dash ? " dash" : ""}"${o.none ? "" : ` marker-end="${m}"`}${o.both ? ` marker-start="${m}"` : ""}/>`;
  const ls = arr(label).filter(Boolean);
  if (ls.length) {
    let best = o.seg ?? 0, len = -1;
    if (o.seg === undefined) for (let i = 0; i < pts.length - 1; i++) { const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); if (l > len) { len = l; best = i; } }
    const [a, b] = [pts[best], pts[best + 1]];
    const vertical = Math.abs(a[0] - b[0]) < Math.abs(a[1] - b[1]);
    const x = o.lx ?? (vertical ? a[0] + 7 : (a[0] + b[0]) / 2);
    const y = o.ly ?? (vertical ? (a[1] + b[1]) / 2 + 4 - (ls.length - 1) * 6.5 : a[1] - 7 - (ls.length - 1) * 13);
    out += ls.map((l, i) => T(x, y + i * 13, l, `lb ${c}`, o.la ?? (vertical ? "start" : "middle"))).join("");
  }
  return out;
}
export const Q = (x: number, y: number, s = "?") => `<rect x="${x - 4 - s.length * 3.2}" y="${y - 8}" width="${8 + s.length * 6.4}" height="16" rx="8" class="pill"/>` + T(x, y + 3.8, s, "pill-t", "middle");
export const N = (x: number, y: number, n: number | string, cls = "") => `<circle cx="${x}" cy="${y}" r="9" class="num ${cls}"/>` + T(x, y + 3.8, String(n), "num-t", "middle");
export const X = (x: number, y: number) => `<path d="M${x - 6} ${y - 6}L${x + 6} ${y + 6}M${x + 6} ${y - 6}L${x - 6} ${y + 6}" class="ln stop" style="stroke-width:2.4"/>`;
export const rect = (x: number, y: number, w: number, h: number, cls: string, rx = 0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" class="${cls}"/>`;
export const line = (x1: number, y1: number, x2: number, y2: number, cls = "grid") => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="${cls}"/>`;
