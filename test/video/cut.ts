// Cuts the storyboard films: one per board from its edit list (test/video/boards/<id>.json), and the reel.
//
//   node --experimental-strip-types test/video/cut.ts S3            docs/video/S3-<slug>.mp4
//   node --experimental-strip-types test/video/cut.ts all           every board that has an edit list
//   node --experimental-strip-types test/video/cut.ts reel          docs/video/reel.mp4 (the boards' shorter cuts, in order)
//   node --experimental-strip-types test/video/cut.ts ls            the raw films under docs/video/raw
//   node --experimental-strip-types test/video/cut.ts peek <label> <seconds>…   the frame file on screen at those stream seconds
//   node --experimental-strip-types test/video/cut.ts look <film.mp4> <seconds>…  JPEGs of the finished film, to look at
//   node --experimental-strip-types test/video/cut.ts clean <label>…            delete raw frames (and the auto-encoded mp4) of those runs
//   node --experimental-strip-types test/video/cut.ts clean --unused [--older-than-min 180]   …of runs no edit list uses
//
// An edit list names its raw streams (a harness's browsers, recorded by test/t3/cdp.ts), where the clock's zero
// is (the moment the ask was sent), and its segments. Times are seconds since that zero. A segment's `seconds`
// is how long it runs in the film; the compositor derives the speed and prints it on screen.
// Every number in a caption or card is written as {{report.json:field}} and read from test/reports at cut time
// ({{…|s}} milliseconds as seconds, {{…|n}} with thousands separators, {{…|ms}} seconds as "m min s s").

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = import.meta.dirname;
const ROOT = join(HERE, "..", "..");
const VIDEO = join(ROOT, "docs", "video");
const RAW = join(VIDEO, "raw");
const BOARDS = join(HERE, "boards");
const TMP = join(ROOT, "test", ".tmp", "video");
const REPORTS = join(ROOT, "test", "reports");
// The storyboard page's order.
const ORDER = ["S2", "S9", "S1", "S3", "S4", "S8", "S5", "S6", "S7"];

// ---------- the compositor binary ----------
function compositor(): string {
  mkdirSync(TMP, { recursive: true });
  const binary = join(TMP, "compose");
  const source = join(HERE, "compose.swift");
  if (!existsSync(binary) || statSync(binary).mtimeMs < statSync(source).mtimeMs) {
    console.error("compiling compose.swift");
    execFileSync("swiftc", ["-O", source, "-o", binary], { stdio: ["ignore", "inherit", "pipe"] });
  }
  return binary;
}

// ---------- numbers from reports ----------
const cache = new Map<string, any>();
function dig(value: any, path: string): any {
  if (value == null || path === "") return value;
  if (typeof value === "object" && path in value) return value[path];
  const parts = path.split(".");
  for (let take = 1; take < parts.length; take++) {
    const key = parts.slice(0, take).join(".");
    if (typeof value === "object" && key in value) return dig(value[key], parts.slice(take).join("."));
  }
  return undefined;
}
const used: string[] = [];
function fill(text: string): string {
  return text.replace(/\{\{([\w.\-/]+):([^|}]*)(?:\|(\w+))?\}\}/g, (_whole, file: string, field: string, how?: string) => {
    if (!cache.has(file)) cache.set(file, JSON.parse(readFileSync(join(REPORTS, file), "utf8")));
    const value = dig(cache.get(file), field);
    if (value === undefined || value === null) throw new Error(`no ${field} in test/reports/${file}`);
    let shown = String(value);
    if (how === "s") shown = value < 9950 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value / 1000)} s`;
    if (how === "s1") shown = `${Number(value).toFixed(1)} s`;
    if (how === "n") shown = Number(value).toLocaleString("en-US");
    if (how === "ms") shown = value >= 60 ? `${Math.floor(value / 60)} min ${Math.round(value % 60)} s` : `${value} s`;
    if (how === "len") shown = String(value.length);
    used.push(`${shown}  <- test/reports/${file} ${field}`);
    return shown;
  });
}
const deep = (value: any): any => (typeof value === "string" ? fill(value) : Array.isArray(value) ? value.map(deep) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, deep(each)])) : value);

// ---------- raw streams ----------
interface Raw { label: string; dir: string; startedAt: number; frames: number; seconds: number; video?: string }
function raw(label: string): Raw {
  const dir = join(RAW, label);
  if (!existsSync(join(dir, "frames.tsv"))) throw new Error(`no frames.tsv in docs/video/raw/${label}`);
  const rows = readFileSync(join(dir, "frames.tsv"), "utf8").trim().split("\n");
  const last = Number(rows.at(-1)!.split("\t")[1]);
  let startedAt = 0;
  try {
    startedAt = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).startedAt;
  } catch {
    // A run that was killed before its first manifest: fall back to the first frame's file time.
  }
  // The frames of a run filmed before `--keep` were deleted after its encode; its .mp4 has them, on the same timeline.
  const first = join(dir, rows[0]!.split("\t")[0]!);
  const video = existsSync(first) ? undefined : join(VIDEO, `${label}.mp4`);
  if (!startedAt && !video) startedAt = statSync(first).mtimeMs;
  // …and it has no meta.json: its label carries the second the film began.
  const stamp = /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(label);
  if (!startedAt && stamp) startedAt = Date.parse(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}Z`);
  return { label, dir, startedAt, frames: rows.length, seconds: last / 1000, video };
}
function frameAt(stream: Raw, seconds: number): string {
  const rows = readFileSync(join(stream.dir, "frames.tsv"), "utf8").trim().split("\n").map(row => row.split("\t"));
  let found = rows[0]![0]!;
  for (const [file, ms] of rows) if (Number(ms) <= seconds * 1000) found = file!; else break;
  return join(stream.dir, found);
}

// ---------- named crops (fractions of the source frame) ----------
const CROPS: Record<string, number[]> = {
  full: [0, 0, 1, 1],
  // A T3 Code window at 1280x900: the conversation column, without the project list, the right-hand popover and the composer.
  column: [0.234, 0.052, 0.517, 0.785],
  // …the same column's upper and lower parts, large enough to read (the thread keeps its newest lines at the bottom).
  "column-top": [0.234, 0.052, 0.517, 0.5],
  "column-mid": [0.234, 0.19, 0.517, 0.5],
  "column-bottom": [0.234, 0.337, 0.517, 0.5],
  // …and with the composer.
  "column+composer": [0.234, 0.052, 0.517, 0.935],
};
const crop = (value: unknown): number[] | undefined => (value === undefined ? undefined : typeof value === "string" ? CROPS[value] ?? (() => { throw new Error(`no crop named ${value}`); })() : (value as number[]));

// A push-in keeps the pane's shape: cropTo may be [x, y, w] and takes its height from the starting crop.
const pushTo = (from: number[] | undefined, to: number[] | undefined): number[] | undefined => (to && to.length === 3 ? [to[0]!, to[1]!, to[2]!, (to[2]! * (from ?? [0, 0, 1, 1])[3]!) / (from ?? [0, 0, 1, 1])[2]!] : to);

// ---------- an edit list, resolved ----------
function resolve(id: string, reel: boolean, prefix = "") {
  const file = join(BOARDS, `${id}.json`);
  const list = deep(JSON.parse(readFileSync(file, "utf8")));
  const board = { id: list.id, loop: list.loop, job: list.job };
  const streams: Record<string, { dir: string; startedAt: number; video?: string }> = {};
  const raws: Record<string, Raw> = {};
  for (const [name, label] of Object.entries<string>(list.streams ?? {})) {
    raws[name] = raw(label);
    streams[prefix + name] = { dir: raws[name]!.dir, startedAt: raws[name]!.startedAt, video: raws[name]!.video };
  }
  // The clock's zero, in wall-clock ms: a moment of one stream, or an absolute time.
  const zeroOf = (zero: any): number => (zero?.stream ? raws[zero.stream]!.startedAt + zero.at * 1000 : zero?.ms ?? Date.parse(zero?.iso ?? "") ?? 0);
  let zeroMs = list.zero ? zeroOf(list.zero) : 0;
  let clockLabel: string | undefined = list.clockLabel;
  const beats = list.segments.filter((segment: any) => segment.who && !segment.same && (!reel || segment.reel !== false)).length;
  let beat = 0;
  const segments: any[] = [];
  for (const segment of list.segments) {
    if (segment.zero) { zeroMs = zeroOf(segment.zero); clockLabel = segment.clockLabel ?? clockLabel; continue; }
    if (reel && segment.reel === false) continue;
    let seconds: number = segment.seconds;
    if (reel) seconds = typeof segment.reel === "number" ? segment.reel : segment.kind === "card" ? Math.min(seconds, 4) : Math.max(2.5, seconds * 0.5);
    if (segment.kind === "card") { segments.push({ kind: "card", seconds, board, eyebrow: segment.eyebrow, headline: segment.headline, lines: segment.lines, big: segment.big }); continue; }
    if (segment.who && !segment.same) beat += 1;
    const out: any = { kind: segment.kind === "term" ? "still" : segment.kind, seconds, board, tag: segment.tag, clockText: segment.clockText, clockLabel: segment.clockLabel ?? clockLabel };
    if (segment.who) { out.caption = { who: segment.who, say: segment.say, note: segment.note }; out.beat = `${String(beat).padStart(2, "0")} / ${String(beats).padStart(2, "0")}`; }
    if (segment.kind === "film") {
      out.fromMs = zeroMs + segment.from * 1000;
      out.toMs = zeroMs + segment.to * 1000;
      out.zeroMs = zeroMs;
    }
    if (segment.term) out.term = segment.term;
    out.panes = (segment.panes ?? []).map((pane: any) => ({ ...pane, stream: pane.stream ? prefix + pane.stream : undefined, image: pane.image ? join(ROOT, pane.image) : undefined, crop: crop(pane.crop), cropTo: pushTo(crop(pane.crop), crop(pane.cropTo)) }));
    for (const pane of out.panes) if (pane.image && !existsSync(pane.image)) throw new Error(`${id}: no ${pane.image}`);
    segments.push(out);
  }
  return { list, streams, segments };
}

function render(spec: object, name: string): string {
  mkdirSync(TMP, { recursive: true });
  const path = join(TMP, `${name}.spec.json`);
  writeFileSync(path, JSON.stringify(spec, null, 1));
  const made = spawnSync(compositor(), ["render", path], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  if (made.status !== 0) throw new Error(`compose failed for ${name}`);
  return made.stdout.trim();
}

function cutBoard(id: string) {
  const { list, streams, segments } = resolve(id, false);
  const out = join(VIDEO, `${list.id}-${list.slug}.mp4`);
  console.log(render({ out, fps: 30, streams, segments }, list.id));
  writeFileSync(join(TMP, `${list.id}.numbers.txt`), [...new Set(used)].join("\n") + "\n");
}

const have = () => ORDER.filter(id => existsSync(join(BOARDS, `${id}.json`)));

const [command, ...rest] = process.argv.slice(2);
if (!command) {
  console.error("usage: cut.ts S<n> | all | reel | ls | peek <label> <seconds>… | look <film.mp4> <seconds>… | clean <label>… | clean --unused");
  process.exit(2);
} else if (/^S\d$/i.test(command)) {
  cutBoard(command.toUpperCase());
} else if (command === "all") {
  for (const id of have()) cutBoard(id);
} else if (command === "reel") {
  const streams: Record<string, { dir: string; startedAt: number; video?: string }> = {};
  const segments: any[] = [];
  const opener = JSON.parse(readFileSync(join(BOARDS, "reel.json"), "utf8"));
  const ids = have().filter(id => !rest.length || rest.includes(id));
  segments.push(...deep(opener.open));
  for (const id of ids) {
    const part = resolve(id, true, `${id}.`);
    Object.assign(streams, part.streams);
    segments.push(...part.segments);
  }
  segments.push(...deep(opener.close));
  console.log(render({ out: join(VIDEO, "reel.mp4"), fps: 30, bitrate: 2_200_000, streams, segments }, "reel"));
} else if (command === "ls") {
  for (const label of existsSync(RAW) ? readdirSync(RAW).filter(name => !name.startsWith(".")).sort() : []) {
    try {
      const stream = raw(label);
      const mb = readdirSync(stream.dir).reduce((sum, file) => sum + statSync(join(stream.dir, file)).size, 0) / 1e6;
      console.log(`${label}\t${new Date(stream.startedAt).toISOString().slice(11, 19)} UTC\t${stream.seconds.toFixed(0)} s\t${stream.frames} frames\t${mb.toFixed(0)} MB`);
    } catch {
      console.log(`${label}\t(no manifest yet: ${readdirSync(join(RAW, label)).length} files)`);
    }
  }
} else if (command === "peek") {
  const stream = raw(rest[0]!);
  const at = rest.slice(1).map(each => (Number(each) < 0 ? stream.seconds + Number(each) : Number(each)));
  if (stream.video) console.log(execFileSync(compositor(), ["frames", stream.video, join(TMP, "look"), ...at.map(String)], { encoding: "utf8" }).trim());
  else for (const each of at) console.log(frameAt(stream, each));
} else if (command === "sheet") {
  // sheet <label | film.mp4> <columns> <tile width> <seconds>…   one picture of many moments, each labelled with its second
  const [what, columns, tile, ...times] = rest;
  const film = what!.endsWith(".mp4") ? (what!.startsWith("/") ? what! : join(VIDEO, what!)) : undefined;
  const stream = film ? undefined : raw(what!);
  const video = film ?? stream!.video;
  const at = times.map(each => (Number(each) < 0 && stream ? stream.seconds + Number(each) : Number(each)));
  let files: string[];
  if (video) files = execFileSync(compositor(), ["frames", video, join(TMP, "look"), ...at.map(String)], { encoding: "utf8" }).trim().split("\n");
  else files = at.map(each => frameAt(stream!, each));
  const out = join(TMP, "look", `sheet-${(what!.split("/").pop() ?? "x").replace(/\.mp4$/, "")}-${at[0]}.jpg`);
  mkdirSync(join(TMP, "look"), { recursive: true });
  console.log(execFileSync(compositor(), ["sheet", out, columns!, tile!, ...files.flatMap((file, index) => [file, `${at[index]} s`])], { encoding: "utf8" }).trim());
} else if (command === "look") {
  const outDir = join(TMP, "look");
  console.log(execFileSync(compositor(), ["frames", rest[0]!.startsWith("/") ? rest[0]! : join(VIDEO, rest[0]!), outDir, ...rest.slice(1)], { encoding: "utf8" }).trim());
} else if (command === "info") {
  for (const file of readdirSync(VIDEO).filter(name => /^(S\d-.*|reel)\.mp4$/.test(name)).sort()) console.log(execFileSync(compositor(), ["info", join(VIDEO, file)], { encoding: "utf8" }).trim());
} else if (command === "clean") {
  let labels = rest.filter(arg => !arg.startsWith("--") && !/^\d+$/.test(arg));
  if (rest.includes("--unused")) {
    const minutes = Number(rest[rest.indexOf("--older-than-min") + 1] ?? 180) || 180;
    const inUse = new Set(have().flatMap(id => Object.values<string>(JSON.parse(readFileSync(join(BOARDS, `${id}.json`), "utf8")).streams ?? {})));
    labels = readdirSync(RAW).filter(label => !label.startsWith(".") && !inUse.has(label) && Date.now() - statSync(join(RAW, label)).mtimeMs > minutes * 60_000);
  }
  for (const label of labels) {
    if (label.includes("/") || label.includes("..")) continue;
    rmSync(join(RAW, label), { recursive: true, force: true });
    rmSync(join(VIDEO, `${label}.mp4`), { force: true });
    console.log(`removed ${label}`);
  }
} else {
  console.error(`unknown command ${command}`);
  process.exit(2);
}
