import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Assembles docs/proof/index.html from test/reports/ladder.json, the facts
// docs/proof/facts.json points at, the scope tracker and the screenshots.
//
//   node --experimental-strip-types docs/proof/build.ts [--partial]
//
// Nothing on the page is typed in: every count, time and status is read from
// a report or a captured log, every claim and limit from the tracker. Strict
// by default: the build refuses when the ladder has a failed rung. --partial
// builds anyway and shows the failure as a failure.
//
// The output is a page body (no doctype/html/head/body), with images beside
// it under docs/proof/shots/, ready to publish as an Artifact with files.

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const PARTIAL = process.argv.includes("--partial");
const SHOTS_IN = join(REPO, "docs", "shots");
const SHOTS_OUT = join(HERE, "shots");

type Status = "proven" | "partial" | "failed" | "not-run" | "not-built";
interface Check {
  group: string;
  name: string;
  ok: boolean;
  detail: string;
}
interface Part {
  title: string;
  suite: string;
  suiteTitle: string;
  status: Status;
  failure?: "suite" | "assertion" | "";
  mode: "executed" | "ingested" | "none";
  via?: "ladder" | "direct" | "";
  /** Ran in the verification pass this ladder report closes (see ladder.pass). */
  live?: boolean;
  reason: string;
  passed: number;
  total: number;
  ranAt: string;
  durationMs: number | null;
  attempts: number;
  command: string;
  suiteFile: string;
  report: string;
  checks: Check[];
}
interface Rung {
  id: number;
  label: string;
  claim: string;
  status: Status;
  failure?: "suite" | "assertion" | "";
  passed: number;
  total: number;
  executed: boolean;
  how?: "live" | "ingested" | "mixed" | "";
  ranAt: string;
  durationMs: number | null;
  tracker: { status: string; evidence: string };
  parts: Part[];
  screenshots: string[];
}
/** A storyboard (or the isolation proof): a whole job, backed by suites; same shape as a rung, with the job in place of the claim. */
interface Board extends Omit<Rung, "id" | "label" | "claim" | "tracker" | "screenshots"> {
  id: string;
  job: string;
}

const ladderFile = join(REPO, "test", "reports", "ladder.json");
if (!existsSync(ladderFile)) {
  console.error("no test/reports/ladder.json: run `npm run ladder` (or `npm run ladder -- --from-reports`) first");
  process.exit(1);
}
const ladder = JSON.parse(readFileSync(ladderFile, "utf8")) as {
  generatedAt: string;
  command: string;
  tracker: { file: string; modifiedAt: string };
  pass?: { since: string; live: string[]; ingested: string[] };
  summary: { rungs: number; proven: number; partial: number; failed: number; failedUnclean?: number; notRun: number; notBuilt: number; boards?: number; boardsProven?: number; boardsFailed?: number; checksPassed: number; checksTotal: number };
  rungs: Rung[];
  boards?: Board[];
  supporting: Array<{ report: string; what: string; superseded?: boolean; status: Status; passed: number; total: number; ranAt: string; failures: Array<{ name: string; detail: string }>; observations?: Array<{ name: string; detail: string }>; note: string }>;
};
const boards = ladder.boards ?? [];
const failedRungs = [...ladder.rungs.map(rung => ({ ...rung, name: `rung ${rung.id}` })), ...boards.map(board => ({ ...board, name: `board ${board.id}` }))].filter(rung => rung.status === "failed");
if (failedRungs.length && !PARTIAL) {
  console.error(`refusing to build: ${failedRungs.map(rung => rung.name).join(", ")} failed in test/reports/ladder.json. Fix it and re-run the ladder, or build with --partial to show the failure.`);
  for (const rung of failedRungs) for (const part of rung.parts) for (const check of part.checks.filter(check => !check.ok)) console.error(`  ✗ ${rung.name}: ${check.name}  ${check.detail.slice(0, 160)}`);
  process.exit(1);
}

// ---- small helpers -----------------------------------------------------------

const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Tracker text is Markdown: keep `code` and **bold**, escape the rest. */
const md = (text: string) =>
  esc(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/\\\|/g, "|");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function when(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

function seconds(value: number): string {
  if (value < 10) return `${(Math.round(value * 10) / 10).toFixed(1)} s`;
  if (value < 90) return `${Math.round(value)} s`;
  const whole = Math.round(value);
  return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, "0")} s`;
}

/** A Go duration ("1.234s", "850ms", "1m23s") in seconds. */
function goSeconds(text: string): number {
  let total = 0;
  for (const match of text.matchAll(/([0-9.]+)(ms|s|m|h)/g)) total += Number(match[1]) * { ms: 0.001, s: 1, m: 60, h: 3600 }[match[2] as "ms" | "s" | "m" | "h"];
  return total;
}

const ICON: Record<Status, string> = {
  proven: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" opacity=".18"/><circle cx="8" cy="8" r="3.25" fill="currentColor"/></svg>',
  partial: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.75a6.25 6.25 0 0 0 0 12.5z" fill="currentColor"/></svg>',
  failed: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5"/><path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  "not-run": '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5"/><path d="M8 4.75V8l2.1 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  "not-built": '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.6 2.6"/></svg>',
};
const WORD: Record<Status, string> = { proven: "Proven", partial: "Partly proven", failed: "Failed", "not-run": "Not run", "not-built": "Not built" };
/** A failed rung whose every assertion passed is named for what happened: the run did not end clean. */
const wordOf = (item: { status: Status; failure?: string }) => (item.status === "failed" && item.failure === "suite" ? "Run not clean" : WORD[item.status]);
const state = (status: Status, word = WORD[status]) => `<span class="state ${status}">${ICON[status]}${esc(word)}</span>`;
const TICK = '<svg viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M2.5 7.4l2.8 2.8 6.2-6.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS = '<svg viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3.2 3.2l7.6 7.6M10.8 3.2l-7.6 7.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

// ---- images --------------------------------------------------------------------

mkdirSync(SHOTS_OUT, { recursive: true });
const hasSips = spawnSync("sips", ["--help"], { encoding: "utf8" }).status !== null && process.platform === "darwin";
const used = new Set<string>();

/** Copies a screenshot beside the page, scaled down to `width` px when it is wider. Returns its path from the page, or "" when the source is absent. */
function image(name: string, width: number, suffix = ""): string {
  const source = join(SHOTS_IN, name);
  if (!existsSync(source)) return "";
  const outName = suffix ? name.replace(/\.png$/, `.${suffix}.png`) : name;
  const out = join(SHOTS_OUT, outName);
  used.add(outName);
  if (!existsSync(out) || statSync(out).mtimeMs < statSync(source).mtimeMs) {
    const scaled = hasSips ? spawnSync("sips", ["--resampleWidth", String(width), source, "--out", out], { encoding: "utf8" }) : undefined;
    const widthNow = hasSips ? Number(/pixelWidth: (\d+)/.exec(spawnSync("sips", ["-g", "pixelWidth", source], { encoding: "utf8" }).stdout)?.[1] ?? 0) : 0;
    if (!scaled || scaled.status !== 0 || widthNow <= width) copyFileSync(source, out);
  }
  return `shots/${outName}`;
}

function size(path: string): { w: number; h: number } {
  const buffer = readFileSync(join(HERE, path));
  return { w: buffer.readUInt32BE(16), h: buffer.readUInt32BE(20) };
}

function shot(name: string, alt: string, caption: string, options: { crop?: boolean; thumb?: boolean } = {}): string {
  const full = image(name, 1760);
  if (!full) return "";
  const shown = options.thumb ? image(name, 400, "thumb") : full;
  const { w, h } = size(shown);
  return `<button type="button" class="shot${options.crop ? " crop" : ""}" data-full="${full}" data-caption="${esc(caption)}" aria-label="${esc(alt)}"><img src="${shown}" width="${w}" height="${h}" alt="${esc(alt)}" loading="lazy"></button>`;
}

// ---- tracker ---------------------------------------------------------------------

const trackerText = readFileSync(join(REPO, ladder.tracker.file), "utf8");

function cells(row: string): string[] {
  const out: string[] = [];
  let current = "";
  let inCode = false;
  const body = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!;
    if (char === "`") inCode = !inCode;
    if (char === "\\" && body[index + 1] === "|") {
      current += "|";
      index++;
    } else if (char === "|" && !inCode) {
      out.push(current.trim());
      current = "";
    } else current += char;
  }
  out.push(current.trim());
  return out;
}

function sectionOf(heading: RegExp): string {
  const lines = trackerText.split("\n");
  const start = lines.findIndex(line => /^#{1,6}\s/.test(line) && heading.test(line));
  if (start < 0) return "";
  const level = /^#+/.exec(lines[start]!)![0].length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    const match = /^(#+)\s/.exec(lines[index]!);
    if (match && match[1]!.length <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

interface Row {
  id: string;
  what: string;
  status: string;
}
interface Workstream {
  letter: string;
  title: string;
  rows: Row[];
  limits: string[];
}
const workstreams: Workstream[] = [];
{
  let current: Workstream | undefined;
  let inLimits = false;
  for (const line of sectionOf(/^## Workstreams/).split("\n")) {
    const heading = /^### ([A-Z])\. (.+)$/.exec(line);
    if (heading) {
      current = { letter: heading[1]!, title: heading[2]!, rows: [], limits: [] };
      workstreams.push(current);
      inLimits = false;
      continue;
    }
    if (!current) continue;
    if (/^Known facts and limits/i.test(line)) inLimits = true;
    else if (inLimits && line.startsWith("- ")) current.limits.push(line.slice(2));
    else if (inLimits && line.trim() && !line.startsWith("- ")) inLimits = false;
    if (line.startsWith("|")) {
      const [id = "", what = "", status = ""] = cells(line);
      if (/^[A-Z]\d+$/.test(id)) current.rows.push({ id, what, status });
    }
  }
}
workstreams.sort((a, b) => a.letter.localeCompare(b.letter));
const row = (id: string) => workstreams.flatMap(stream => stream.rows).find(candidate => candidate.id === id);
const numbered = (text: string) => text.split("\n").map(line => /^\d+\.\s+(.*)$/.exec(line)?.[1]).filter((line): line is string => Boolean(line));
const bullets = (text: string) => text.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2));
const openQuestions = numbered(sectionOf(/^## Open questions/));
const notOurs = bullets(sectionOf(/^## Things found along the way/));

/** The first sentence or two of a tracker status, never cut inside `code` or a parenthesis. */
function brief(text: string, limit = 230): string {
  let depth = 0;
  let inCode = false;
  let end = text.length;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === "`") inCode = !inCode;
    if (inCode) continue;
    if (char === "(") depth++;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /[.;]/.test(char) && /\s/.test(text[index + 1] ?? "") && index > 24 && !/\d/.test(text[index + 2] ?? "x")) {
      end = index + 1;
      break;
    }
  }
  let out = text.slice(0, end).trim().replace(/;$/, "");
  if (out.length > limit) {
    out = out.slice(0, limit);
    out = out.slice(0, out.lastIndexOf(" "));
    if ((out.match(/`/g) ?? []).length % 2) out = out.slice(0, out.lastIndexOf("`"));
    out = `${out.trim().replace(/[,(:]$/, "")}…`;
  }
  if ((out.match(/\*\*/g) ?? []).length % 2) out += "**";
  return out;
}

/** How a tracker status reads, in the page's vocabulary; only the clear cases are coloured. */
function reading(status: string): Status | "neutral" {
  const text = status.replace(/\*\*/g, "").trim().toLowerCase();
  if (/^(not started|not done|open$|open\b)/.test(text)) return "not-built";
  if (/^(done|proven)(?! for)/.test(text)) return "proven";
  if (/^(asked|decided|known)/.test(text)) return "neutral";
  return "partial";
}

// ---- facts ------------------------------------------------------------------------

interface FactSpec {
  id: string;
  rung: number | null;
  label: string;
  unit: "ms" | "s" | "duration" | "count" | "text";
  suffix?: string;
  /** false: resolved for captions only, not shown as a figure. */
  show?: boolean;
  source: { file: string; path?: string; span?: [string, string]; match?: string; take?: "last" };
}
interface Fact extends FactSpec {
  value: string;
  where: string;
}

function dig(json: any, path: string): unknown {
  let value = json;
  for (const segment of path.split("/")) {
    if (value === undefined || value === null) return undefined;
    const select = /^([^[]*)\[([^=^]+)(\^?=)(.*)\]$/.exec(segment);
    if (select) {
      const list = select[1] ? value[select[1]] : value;
      if (!Array.isArray(list)) return undefined;
      value = list.find(item => (select[3] === "=" ? String(item?.[select[2]!]) === select[4] : String(item?.[select[2]!]).startsWith(select[4]!)));
    } else value = value[segment];
  }
  return value;
}

const unsourced: string[] = [];
function resolve(spec: FactSpec): Fact | undefined {
  const file = join(REPO, spec.source.file);
  const miss = (why: string) => {
    unsourced.push(`${spec.id}: ${why}`);
    return undefined;
  };
  if (!existsSync(file)) return miss(`${spec.source.file} does not exist`);
  const text = readFileSync(file, "utf8");
  let raw: string[];
  if (spec.source.path || spec.source.span) {
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      return miss(`${spec.source.file} is not JSON`);
    }
    if (spec.source.span) {
      const [from, to] = spec.source.span.map(path => Date.parse(String(dig(json, path)))) as [number, number];
      if (!Number.isFinite(from) || !Number.isFinite(to)) return miss("span timestamps missing");
      raw = [String(to - from)];
    } else {
      const value = dig(json, spec.source.path!);
      if (value === undefined || value === null) return miss(`nothing at ${spec.source.path}`);
      raw = [String(value)];
    }
    if (spec.source.match) {
      const found = new RegExp(spec.source.match).exec(raw[0]!);
      if (!found) return miss(`${spec.source.path} does not match /${spec.source.match}/`);
      raw = [found[1]!];
    }
  } else if (spec.source.match) {
    raw = [...text.matchAll(new RegExp(spec.source.match, "g"))].map(found => found[1]!);
    if (!raw.length) return miss(`no line in ${spec.source.file} matches /${spec.source.match}/`);
    if (spec.source.take === "last") raw = [raw.at(-1)!];
  } else return miss("no path or match");

  let value: string;
  if (spec.unit === "text") value = raw[0]!;
  else if (spec.unit === "count") value = [...new Set(raw)].map(item => (/^\d+$/.test(item) ? Number(item).toLocaleString("en-US") : item)).join(", ");
  else {
    const numbers = raw.map(item => (spec.unit === "duration" ? goSeconds(item) : spec.unit === "ms" ? Number(item) / 1000 : Number(item))).filter(Number.isFinite);
    if (!numbers.length) return miss("no number in the match");
    const low = Math.min(...numbers);
    const high = Math.max(...numbers);
    value = seconds(low) === seconds(high) ? seconds(low) : low < 90 && high < 90 ? `${seconds(low).replace(" s", "")}–${seconds(high)}` : `${seconds(low)} – ${seconds(high)}`;
    if (numbers.length > 1) spec = { ...spec, label: `${spec.label} (${numbers.length} measurements)` };
  }
  const behind = spec.rung === null ? undefined : ladder.rungs.find(candidate => candidate.id === spec.rung);
  const notGreen = behind?.parts.some(part => part.status === "failed" && spec.source.file.includes(part.report.replace(/\.(json|log)$/, "")) && part.report !== "");
  const where = `${notGreen ? "from a run that was not green · " : ""}${spec.source.file}${spec.source.path ? ` · ${spec.source.path}` : spec.source.span ? ` · ${spec.source.span.join(" → ")}` : ` · /${spec.source.match}/`}`;
  return { ...spec, value, where };
}
const factSpecs = (JSON.parse(readFileSync(join(HERE, "facts.json"), "utf8")) as { facts: FactSpec[] }).facts;
const facts = factSpecs.map(resolve).filter((fact): fact is Fact => Boolean(fact));
const shownFacts = facts.filter(item => item.show !== false);
const fact = (id: string) => facts.find(candidate => candidate.id === id)?.value ?? "";


// ---- the story ---------------------------------------------------------------------

// The page opens with the story the project tells (docs/story.md), told in the numbers of its last run
// (test/reports/story.json). Every number here is a fact from docs/proof/facts.json, resolved from a file.
const storyFile = join(REPO, "test", "reports", "story.json");
const storyReport = existsSync(storyFile) ? (JSON.parse(readFileSync(storyFile, "utf8")) as { result: string; passed: number; total: number; startedAt: string; crashed?: string; llm?: string }) : undefined;
const storyT3File = join(REPO, "test", "reports", "story-t3.json");
const storyT3 = existsSync(storyT3File) ? (JSON.parse(readFileSync(storyT3File, "utf8")) as { result: string; passed: number; total: number; startedAt: string; model?: string; threads?: number; notRun?: string }) : undefined;
const storySources = new Map<string, Fact>();
/** A story number: the fact's value, with where it was read from as its title, or a dash when it has no source. */
function n(id: string, transform: (value: string) => string = value => value): string {
  const found = facts.find(candidate => candidate.id === id);
  if (!found) return '<span class="num missing" title="no source: left off">—</span>';
  storySources.set(id, found);
  return `<span class="num" title="${esc(found.where)}">${esc(transform(found.value))}</span>`;
}
const raw = (id: string) => facts.find(candidate => candidate.id === id)?.value ?? "";
const short = (hash: string) => (hash.length > 10 ? `${hash.slice(0, 8)}…` : hash);
const dollars = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function storyHtml(): string {
  if (!storyReport) return `<p class="banner">The story has not been run: no <code>test/reports/story.json</code>. Run <code>node --experimental-strip-types test/story/run.ts</code>.</p>`;
  const green = storyReport.result === "PASS";
  const lostWords = (key: string) => (["posts", "follows", "likes"] as const).map(name => `${n(`story-${key}-lost-${name}`)} ${name}`).join(", ");
  const variants = [
    { key: "lower", name: "fix-lowercase", idea: "Lower-case every handle, then add the index.", outcome: "bad", pill: "fails", what: `The older account already holds the lower-case handle: <code>${esc(clip(raw("story-lower-error"), 110))}</code>` },
    { key: "delete", name: "fix-delete", idea: "Delete the newer account of each pair and everything that points at it, then add the index.", outcome: "warn", pill: "green, and wrong", what: `The migration succeeds. <b>${n("story-delete-lost-users")} people's accounts</b> are gone, with ${lostWords("delete")}: their own, and other people's replies to them. No test on a developer's database would ever say so.` },
    { key: "rename", name: "fix-rename", idea: "The two accounts are two people. The older keeps the handle; the newer gets a free one with a suffix, the rename is recorded, and the index is built concurrently.", outcome: "ok", pill: "kept", what: `Every user, post, follow and like is still there, unchanged: ${n("story-renames-text")}.` },
  ];
  const cell = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const forkRows = variants
    .map(
      (variant, index) => `        <li class="fork ${variant.outcome}">
          <div class="fork-head"><span class="fork-n">fork ${index + 1}</span><code>${variant.name}</code><span class="pill ${variant.outcome}">${variant.pill}</span></div>
          <p class="fork-idea">${variant.idea}</p>
          <p class="fork-what">${variant.what}</p>
          <dl>${cell("users", `${n("story-users")} → ${n(`story-${variant.key}-users`)}`)}${cell("posts", `${n("story-posts")} → ${n(`story-${variant.key}-posts`)}`)}${cell("likes", `${n("story-likes")} → ${n(`story-${variant.key}-likes`)}`)}${cell("every row intact", raw(`story-${variant.key}-same`) === "true" ? "yes" : "no")}${cell("took", `${n(`story-${variant.key}-ms`)} ms`)}${cell("longest blocked write", `${n(`story-${variant.key}-lock`)} ms`)}</dl>
        </li>`,
    )
    .join("\n");
  const sameSource = raw("story-source-users-md5-recorded") !== "" && raw("story-source-users-md5-recorded") === raw("story-source-users-md5-live") && raw("story-source-posts-md5-recorded") === raw("story-source-posts-md5-live");
  const level = `Measured by <code>test/story/run.ts</code> at API level, no LLM: ${n("story-checks-passed")} of ${n("story-checks-total")} checks, ${when(storyReport.startedAt)}.`;
  const t3Level = storyT3
    ? storyT3.notRun
      ? `The same story driven from a T3 Code thread: <b>not run</b> (${esc(storyT3.notRun)}).`
      : `The same story driven from a real T3 Code thread (${esc(storyT3.model ?? "")}, ${storyT3.threads ?? "?"} thread${storyT3.threads === 1 ? "" : "s"}): ${storyT3.passed} of ${storyT3.total} checks, ${storyT3.result === "PASS" ? "green" : "<b>not green</b>"}, ${when(storyT3.startedAt)}.`
    : "The same story driven from a T3 Code thread has not left a report yet.";
  const appShot = (name: string, alt: string, caption: string) => {
    const html = shot(name, alt, caption.replace(/<[^>]+>/g, ""), { crop: true });
    return html ? `<figure class="appshot">${html}<figcaption>${caption}</figcaption></figure>` : "";
  };
  const ran = `Taken by <code>test/story/run.ts</code> from this Mac, over the sandbox's public HTTPS address, in the run reported here.`;
  const productionShot = appShot("story-app-production-profile.png", "Launchpad's web UI, served from the sandbox, showing a profile from production's data", `<b>Production's real posts, in a sandbox.</b> Launchpad's own web and api running on the forked volumes: the profile of ${n("story-profile-newer")}, whose handle differs from ${n("story-profile-older")} only by case. ${ran}`);
  const keptShot = appShot("story-app-kept-profile.png", "The same account on the kept fork, under its new handle", `<b>The kept fork.</b> The same person, now ${n("story-kept-profile")}, with every post still theirs. ${ran}`);
  const beats = `
    <ol class="beats">
      <li class="beat">
        <div class="beat-rail"><span class="beat-n">1</span></div>
        <div class="beat-body">
          <h2>On the developer's machine, it passes.</h2>
          <p>Launchpad is a microblog. <code>@Sam</code> and <code>@sam</code> should not both exist, so the change adds a unique index on <code>lower(handle)</code>. <code>rlocal up</code> starts the api and an empty Postgres in local Docker, the app's small seed goes in (${n("story-local-users")} users, ${n("story-local-posts")} posts), and the change applies cleanly: ${n("story-local-held-twice")} handles held twice. Nothing in that database can say the change is unsafe.</p>
        </div>
        <div class="beat-fig"><b class="big ok">${esc(raw("story-local-verdict") === "acceptable" ? "passes" : raw("story-local-verdict") || "—")}</b><span>on a developer's database: ${n("story-local-up")} of <code>rlocal up</code>, pre-deploy included</span></div>
      </li>
      <li class="beat">
        <div class="beat-rail"><span class="beat-n">2</span></div>
        <div class="beat-body">
          <h2>On production's data, it fails. Found in ${n("story-to-failure")}.</h2>
          <p>One call creates a sandbox with copy-on-write forks of production's <code>db</code> and <code>cache</code> volumes mounted in it: ${n("story-create-request")} for the request, both forks included, RUNNING at ${n("story-running")}. Postgres starts on that data and answers ${n("story-first-query")} later with all ${n("story-users")} users, ${n("story-posts")} posts, ${n("story-follows")} follows and ${n("story-likes")} likes, the recorded checksums. The api and the web start beside it, and ${n("story-to-app")} after the request the real app is open on production's data, on the sandbox's own address. Among those users, ${n("story-held-twice")} pairs whose handles differ only by case:</p>
          <p class="rows-quirk mono">${n("story-pairs")}</p>
          <pre class="pg-error"><span>ERROR</span>  ${esc(raw("story-naive-error"))}</pre>
          ${productionShot}
        </div>
        <div class="beat-fig"><b class="big bad">fails</b><span>on production's rows: ${n("story-to-failure")} from <code>sandboxCreate</code> to this error, image pulls and the look at the app included</span></div>
      </li>
      <li class="beat wide">
        <div class="beat-rail"><span class="beat-n">3</span></div>
        <div class="beat-body">
          <h2>Try it three ways against real data, at once.</h2>
          <p>A wrong fix uses up the data it runs on, so each candidate needs its own untouched copy of production. The sandbox is forked three times: each fork gets the base's disk and its own fork of both volumes, ${n("story-fork-request-min")} to ${n("story-fork-request-max")} per request, all three RUNNING ${n("story-three-forks")} after the first was asked for. Then the three fixes run side by side: ${n("story-parallel-wall")} of wall time.</p>
          <div class="forkfig" role="group" aria-label="Production's volumes are forked into one sandbox; that sandbox is forked three times; each fork runs one candidate fix">
            <div class="lineage">
              <div class="node src"><b>production</b><span>db and cache volumes, ${n("story-posts")} posts</span><span class="never">never written</span></div>
              <i class="arrow" aria-hidden="true"></i>
              <div class="node base"><b>base sandbox</b><span>forks of both volumes</span><span>the change fails here</span></div>
            </div>
            <ul class="forks">
${forkRows}
            </ul>
          </div>
        </div>
      </li>
      <li class="beat">
        <div class="beat-rail"><span class="beat-n">4</span></div>
        <div class="beat-body">
          <h2>Keep the one that works. Production never moved.</h2>
          <p>The base and the two losing forks are destroyed with their volume forks (${n("story-destroy")}); the kept sandbox still answers, with ${n("story-renames")} accounts renamed and nothing else changed. Read from the sandbox over the private network and again by the fixture's own check, production holds the rows it held before: ${n("story-source-posts-live")} posts, users checksum <code>${n("story-source-users-md5-live", short)}</code>, the one recorded before the run.</p>
          ${keptShot}
        </div>
        <div class="beat-fig"><b class="big ${sameSource ? "ok" : "bad"}">${sameSource ? "unchanged" : "CHANGED"}</b><span>production's counts and checksums, before and after</span></div>
      </li>
    </ol>`;
  const why = `<blockquote class="because">Without the real data, nobody sees the failure, or the ${n("story-delete-lost-posts")} posts the green fix deletes. Without forks, there is one copy to try on, and the first wrong fix spoils it.</blockquote>`;
  const sources = [...storySources.values()].map(item => `<li><b class="${item.unit === "text" ? "mono" : "num"}">${esc(clip(item.value, 90))}${item.suffix ? ` ${esc(item.suffix)}` : ""}</b><span>${md(item.label)}</span><cite>${esc(item.where)}</cite></li>`).join("");
  return `${green ? "" : `<p class="banner bad">The last story run was <b>not green</b>${storyReport.crashed ? `: ${esc(clip(storyReport.crashed, 160))}` : ""}. The numbers below are from that run, shown as they are.</p>`}${beats}
    ${why}
    <p class="story-note">${level} ${t3Level} The script, with the prompts a person types, is <code>docs/story.md</code>.</p>
    <details class="sources"><summary>Where each number above comes from</summary><ul>${sources}</ul></details>`;
}
const storyBlock = storyHtml();
const sourceSame = raw("story-source-users-md5-recorded") !== "" && raw("story-source-users-md5-recorded") === raw("story-source-users-md5-live") && raw("story-source-posts-md5-recorded") === raw("story-source-posts-md5-live");
const storyStats = storyReport
  ? `    <dl class="stats" aria-label="The story in four measurements">
      <div><dt>for a sandbox with production's volumes forked into it</dt><dd>${n("story-create-request")}</dd></div>
      <div><dt>from that request to the real failure</dt><dd>${n("story-to-failure")}</dd></div>
      <div><dt>for three fixes on three forks, at once</dt><dd>${n("story-parallel-wall")}</dd></div>
      <div><dt>production's rows and checksums, read before and after</dt><dd class="${sourceSame ? "ok" : ""}" title="${esc(facts.find(item => item.id === "story-source-users-md5-live")?.where ?? "")}">${sourceSame ? "unchanged" : "changed"}</dd></div>
    </dl>`
  : "";

// ---- opener ------------------------------------------------------------------------

const rung = (id: number) => ladder.rungs.find(candidate => candidate.id === id);
const partOk = (id: number, index: number) => rung(id)?.parts[index]?.status === "proven";
const summary = ladder.summary;

const unclean = summary.failedUnclean ?? 0;
const tally = [
  `<div><b class="num">${summary.proven}<small> of ${summary.rungs}</small></b><span>rungs proven</span></div>`,
  summary.partial ? `<div><b class="num">${summary.partial}</b><span>partly proven</span></div>` : "",
  summary.failed - unclean ? `<div><b class="num" style="color:var(--bad)">${summary.failed - unclean}</b><span>failed</span></div>` : "",
  unclean ? `<div><b class="num" style="color:var(--bad)">${unclean}</b><span>run not clean</span></div>` : "",
  boards.length ? `<div><b class="num"${boards.some(board => board.status === "failed") ? ' style="color:var(--bad)"' : ""}>${boards.filter(board => board.status === "proven").length}<small> of ${boards.length}</small></b><span>storyboards proven</span></div>` : "",
  `<div><b class="num">${summary.checksPassed}<small> of ${summary.checksTotal}</small></b><span>checks pass behind them</span></div>`,
].join("");

const byLadder = (part: Part) => part.mode === "executed" || (part.mode === "ingested" && part.via === "ladder");
/** Live: the suite ran in the pass this ladder report closes. Everything else with a result is ingested from an older report. */
const isLive = (part: Part) => part.live === true || part.mode === "executed";
const allParts = [...ladder.rungs, ...boards].flatMap(item => item.parts).filter(part => part.mode !== "none");
const suitesLive = [...new Set(allParts.filter(isLive).map(part => part.suite))];
const suitesIngested = [...new Set(allParts.filter(part => !isLive(part)).map(part => part.suite))];
const passSince = ladder.pass?.since ?? "";
const runNote = [
  `Ladder report written ${when(ladder.generatedAt)} by <code>${esc(ladder.command.replace("node --experimental-strip-types ", ""))}</code>.`,
  passSince ? `This verification pass began ${when(passSince)}.` : "",
  suitesLive.length ? `${plural(suitesLive.length, "suite")} ran live in it; ${plural(suitesIngested.length, "suite")} ${suitesIngested.length === 1 ? "is" : "are"} ingested from the report an earlier run left.` : `No suite was run live${passSince ? " in it" : ""}: every result is ingested from the report an earlier run left.`,
  `<a href="#table">The table</a> says which, with each report's own time.`,
]
  .filter(Boolean)
  .join(" ");

const boardsFailed = boards.filter(board => board.status === "failed").length;
const banner = summary.failed || boardsFailed
  ? `<p class="banner bad">Built with <code>--partial</code>: the last run was not green. ${[
      summary.failed - unclean ? `${plural(summary.failed - unclean, "rung")} had a failing check` : "",
      unclean ? `${plural(unclean, "rung")} passed every assertion but ${unclean === 1 ? "its" : "their"} suite did not exit clean` : "",
      boardsFailed ? `${plural(boardsFailed, "storyboard")} had a failing check` : "",
    ]
      .filter(Boolean)
      .join("; ")}. Neither counts as proven.</p>`
  : summary.proven < summary.rungs
    ? `<p class="banner">${summary.rungs - summary.proven} of ${summary.rungs} rungs are not proven. They are marked as such below; nothing here is rounded up.</p>`
    : "";

const THUMBS: Record<number, string[]> = { 6: ["t3-bringup-ready.png", "t3-thread.png"], 7: ["sidecar-live-architecture.png", "sidecar-architecture.png"] };
const tagOf = (label: string) => /\(([^)]+)\)/.exec(label)?.[1] ?? "";

const ladderRows = ladder.rungs
  .map(item => {
    const unproven = item.parts.filter(part => part.status !== "proven");
    const firstFailed = item.parts.flatMap(part => part.checks).find(check => !check.ok);
    const why =
      item.status === "partial"
        ? `not yet: ${lower(unproven[0]!.title)}`
        : item.status === "proven"
          ? ""
          : item.failure === "suite"
            ? "every assertion passed; the suite then exited non-zero"
            : item.status === "failed" && firstFailed
              ? `failed: ${firstFailed.name}`
              : (unproven[0]?.reason ?? "");
    const thumbName = [...(THUMBS[item.id] ?? []), ...item.screenshots.map(path => path.split("/").pop()!)].find(name => existsSync(join(SHOTS_IN, name)));
    const thumb = thumbName ? image(thumbName, 400, "thumb") : "";
    const tag = tagOf(item.label);
    return `      <li><a class="rung ${item.status}" href="#rung-${item.id}">
        <span class="n">${item.id}</span>
        <span class="claim">${md(item.claim)}${tag ? ` <span class="tag">${esc(tag)}</span>` : ""}</span>
        <span class="meta">${state(item.status, wordOf(item))}${item.total ? `<span class="num">${item.passed} of ${plural(item.total, "check")}</span>` : ""}${why ? `<span class="why">${esc(clip(why, 96))}</span>` : ""}</span>
        ${thumb ? `<span class="thumb"><img src="${thumb}" alt="" loading="lazy"></span>` : ""}
      </a></li>`;
  })
  .join("\n");

function lower(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text[0]!.toLowerCase() + text.slice(1) : text;
}
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

// ---- see it --------------------------------------------------------------------------

const t3 = existsSync(join(REPO, "test/reports/t3-uber.json")) ? JSON.parse(readFileSync(join(REPO, "test/reports/t3-uber.json"), "utf8")) : undefined;
// test/t3/uber.ts always runs its slice in local Docker; the raildev thread is test/t3/sandbox.ts, with its own pictures below.
const t3Where = "in local Docker on this Mac, not in a sandbox";
const t3Green = t3 ? t3.passed === t3.total : false;
const t3Sandbox = existsSync(join(REPO, "test/reports/t3-sandbox.json")) ? (JSON.parse(readFileSync(join(REPO, "test/reports/t3-sandbox.json"), "utf8")) as { model?: string; startedAt: string; passed: number; total: number }) : undefined;
const t3Run = t3 ? `Captured by <code>test/t3/uber.ts</code>, ${when(t3.startedAt)}; ${t3.passed} of ${t3.total} checks passed in that run${t3Green ? "" : ", so <b>this is a picture of a failing run</b>, shown as it is"}.` : "";
const sameThread = t3Green ? "Same thread." : "Same failing run.";
const trackerSays = (...ids: string[]) =>
  ids
    .map(id => row(id))
    .filter((found): found is Row => Boolean(found))
    .map(found => `${found.id}: ${md(brief(found.status, 150))}`)
    .join(" · ");
const sidecarLive = existsSync(join(SHOTS_IN, "sidecar-live-architecture.png"));
const sidecarPart = rung(7)?.parts[0];
const sidecarNote =
  sidecarPart && sidecarPart.total
    ? `Asserted through the DOM by <code>${esc(sidecarPart.suiteFile)}</code>: ${sidecarPart.passed} of ${plural(sidecarPart.total, "check")} in <code>${esc(sidecarPart.report)}</code>, ${when(sidecarPart.ranAt)}.`
    : `No harness report backs ${sidecarLive ? "these pictures" : "this picture"}: rung 7 stays marked “${WORD[rung(7)?.status ?? "not-built"].toLowerCase()}” until one does.`;
const sidecarOnly = sidecarPart && sidecarPart.total ? "Same run." : "Screenshot only.";

const figure = (cls: string, name: string, alt: string, caption: string, crop = false) => {
  const html = shot(name, alt, caption.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&"), { crop });
  return html ? `      <figure${cls ? ` class="${cls}"` : ""}>${html}<figcaption>${caption}</figcaption></figure>` : "";
};

const stripNames: Array<[string, string]> = [
  ["app-plan.png", "Plan: the slice against the whole project"],
  ["app-building.png", "Bring-up, building"],
  ["app-pre-deploy.png", "Running pre-deploy"],
  ["app-build-failure.png", "Build failure, with the log"],
  ["app-crash.png", "A service crashed"],
  ["app-port-taken.png", "A port was taken"],
  ["app-check-fail.png", "Verification with a failing check"],
  ["app-stale.png", "Snapshot after the thread ended"],
  ["app-sandbox-ready.png", "Ready, in a sandbox"],
  ["app-forks-ready.png", "Forks of a sandbox"],
  ["app-light-plan.png", "Plan, light theme"],
  ["app-narrow-ready.png", "Ready, narrow frame"],
];
const strip = stripNames
  .map(([name, label]) => {
    const html = shot(name, label, `${label}. Rendered from a fixture by test/t3/preview.ts, not from a live run.`, { thumb: true });
    return html ? `<div>${html}<span>${esc(label)}</span></div>` : "";
  })
  .filter(Boolean);

const shots = [
  t3
    ? figure(
        "",
        "t3-thread.png",
        "A T3 Code thread holding the bring-up and verification views",
        `<b>A real T3 Code thread.</b> ${esc(t3.model)} was given one plain request and called <code>${esc(fact("t3-calls") || "the railway tools")}</code>. The bring-up and verification views are MCP app frames inside T3's own UI. The slice ran ${t3Where}, on the run's own data, no fixture. ${t3Run}`,
        true,
      )
    : "",
  figure("half", "t3-bringup-ready.png", "The bring-up view, ready", `<b>Bring-up.</b> One frame per <code>railway_up</code>; it followed the job to Ready through the host by itself. ${sameThread}`),
  figure("half", "t3-verification.png", "The verification view", `<b>Verification.</b> A one-line verdict, then every check the tool ran, as evidence. ${sameThread}`),
  figure("half", "t3-architecture.png", "The architecture view", `<b>Architecture.</b> Drawn only when asked for: the slice solid, the rest of the project dashed. ${sameThread} The services ran ${t3Where}.`),
  figure("half", "t3-light-architecture.png", "The architecture view after the host switched to its light theme", `<b>The host's theme reaches the frames.</b> The same thread after T3 was switched to light.`),
  t3Sandbox
    ? figure(
        "half",
        "t3-sandbox-thread.png",
        "A T3 Code thread whose slice runs in a raildev sandbox on a fork of the environment's volume",
        `<b>The same job, in a raildev sandbox on forked data.</b> ${esc(t3Sandbox.model ?? "")}, one request in plain words; the verification view says it was checked inside the sandbox. Captured by <code>test/t3/sandbox.ts</code>, ${when(t3Sandbox.startedAt)}; ${t3Sandbox.passed} of ${t3Sandbox.total} checks passed in that run${t3Sandbox.passed === t3Sandbox.total ? "" : ", so <b>this is a picture of a failing run</b>"}.`,
      )
    : "",
  t3Sandbox ? figure("half", "t3-sandbox-forks.png", "The fork tree view in the same thread", `<b>Forked twice, asked for in plain words.</b> The fork tree view: the base and both forks, each with its own address. Same run.`) : "",
  figure(
    "",
    sidecarLive ? "sidecar-live-architecture.png" : "sidecar-architecture.png",
    "The dashboard sidecar's architecture tab",
    `<b>Dashboard sidecar, architecture.</b> A standalone route in <code>packages/frontend</code> on raildev, drawn by the production canvas${sidecarLive ? " from the state feed of a stack <code>rlocal</code> is running in a raildev sandbox" : " (the earlier spike, from a fixture)"}. ${sidecarNote} Tracker, rung 7: ${md(rung(7)?.tracker.status ?? "")}`,
  ),
  figure("half", sidecarLive ? "sidecar-live-preview.png" : "sidecar-preview.png", "The sidecar's preview tab", `<b>Preview.</b> The slice's public service, on the sandbox's own domain, framed in the panel. ${sidecarOnly}`),
  figure("half", sidecarLive ? "sidecar-live-terminal.png" : "sidecar-terminal.png", "The sidecar's terminal tab", `<b>Terminal.</b> A shell in the sandbox, in the panel. ${sidecarOnly}`),
  strip.length
    ? `      <figure><div class="strip">${strip.join("")}</div><figcaption><b>Every state the views can take.</b> These ${strip.length} are rendered from fixtures by <code>test/t3/preview.ts</code>, not from a live run: they show the failure and edge states a passing run never reaches, and views whose tools are not proven live yet.</figcaption></figure>`
    : "",
]
  .filter(Boolean)
  .join("\n");

// ---- diagram ---------------------------------------------------------------------------

function diagram(): string {
  const on = { mcp: partOk(6, 0), cli: partOk(3, 0), viaMcp: partOk(6, 1), forks: rung(2)?.status === "proven", onData: partOk(3, 1), fork: rung(5)?.status === "proven", sidecar: rung(7)?.status === "proven", sync: reading(row("B5")?.status ?? "") === "proven" };
  const bad = { forks: rung(2)?.status === "failed", fork: rung(5)?.status === "failed", cli: rung(3)?.parts[0]?.status === "failed", mcp: rung(6)?.parts[0]?.status === "failed" };
  const cls = (ok: boolean, failed = false) => `e${failed ? " bad" : ok ? "" : " no"}`;
  const arrow = (ok: boolean, failed = false) => `marker-end="url(#${failed ? "ab" : ok ? "ay" : "an"})"`;
  const edge = (d: string, ok: boolean, failed = false) => `<path d="${d}" class="${cls(ok, failed)}" ${arrow(ok, failed)}/>`;
  const label = (x: number, y: number, text: string, ok: boolean, anchor = "start") => `<text x="${x}" y="${y}" class="d-l${ok ? "" : " no"}" text-anchor="${anchor}">${esc(text)}</text>`;
  const box = (x: number, y: number, w: number, h: number, title: string, lines: string[], kind = "d-box") =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" class="${kind}"/><text x="${x + 14}" y="${y + 24}" class="d-t">${esc(title)}</text>${lines.map((line, index) => `<text x="${x + 14}" y="${y + 43 + index * 16}" class="d-s">${esc(line)}</text>`).join("")}`;
  const chip = (x: number, y: number, w: number, text: string, mono = false) => `<rect x="${x}" y="${y}" width="${w}" height="30" rx="6" class="d-chip"/><text x="${x + w / 2}" y="${y + 19.5}" text-anchor="middle" class="${mono ? "d-m" : "d-s"}" ${mono ? "" : 'style="fill:var(--text)"'}>${esc(text)}</text>`;
  const not = (text: string, ok: boolean, failed = false) => (ok ? text : failed ? `${text}: ran, not green` : `${text}: not yet`);
  return `      <svg viewBox="0 0 960 500" role="img" aria-label="How UberSandbox works: an agent outside drives the MCP server and rlocal, which run a slice of services in a raildev sandbox VM that mounts copy-on-write forks of the environment's volumes; the sandbox can be forked, and a dashboard sidecar reads its state.">
        <defs>
          <marker id="ay" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L8.5 5 1 8.5" fill="none" stroke="var(--ok-fill)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>
          <marker id="an" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L8.5 5 1 8.5" fill="none" stroke="var(--muted)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>
          <marker id="ab" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1.5L8.5 5 1 8.5" fill="none" stroke="var(--bad-fill)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></marker>
        </defs>

        ${box(20, 28, 188, 92, "Agent, outside", ["T3 Code, Claude Code", "edits its own working tree"])}
        ${box(272, 28, 176, 92, "MCP server", ["mcp/server.ts, stdio", "tools and app views"])}
        ${box(512, 28, 168, 92, "rlocal", ["plans the slice,", "runs it with Compose"])}
        ${box(752, 28, 188, 92, "Local Docker", ["this Mac", "where the T3 run's slice ran"])}
        ${edge("M208 74H266", on.mcp, bad.mcp)}
        ${edge("M448 74H506", on.mcp, bad.mcp)}
        ${edge("M680 74H746", on.mcp, bad.mcp)}

        <rect x="440" y="206" width="352" height="266" rx="14" class="d-vm"/>
        <text x="456" y="231" class="d-t">raildev sandbox VM</text>
        <text x="456" y="248" class="d-s">one microVM; Docker runs inside it</text>
        ${chip(456, 268, 76, "api")}${chip(542, 268, 76, "db")}${chip(628, 268, 76, "cache")}
        <text x="716" y="287" class="d-s">the slice</text>
        ${chip(456, 404, 154, "/data/one  fork", true)}${chip(622, 404, 154, "/data/two  fork", true)}
        <text x="456" y="455" class="d-s">RBS volume forks, mounted read-write</text>
        ${edge("M494 300V396", on.onData)}
        ${label(506, 344, not("services run on the forked data", on.onData), on.onData)}
        ${on.onData ? "" : label(506, 360, "(rlocal uses its own volumes today)", false)}

        ${edge("M596 120V200", on.cli, bad.cli)}
        ${label(606, 156, "rlocal sandbox up --target raildev", on.cli)}
        ${label(606, 172, on.viaMcp ? "from the MCP server" : "from the CLI; through the MCP server: not yet", on.viaMcp)}

        ${edge("M114 120V160H486V200", on.sync)}
        ${label(124, 152, not("the working tree syncs in", on.sync), on.sync)}

        ${box(20, 380, 232, 92, "The environment's volumes", ["RBS-backed, in use by its services", "never written by the sandbox"])}
        ${edge("M252 420H450", on.forks, bad.forks)}
        ${label(262, 410, "copy-on-write fork", on.forks)}
        ${label(262, 438, not("at sandboxCreate", on.forks, bad.forks), on.forks)}

        ${box(20, 212, 232, 108, "Dashboard sidecar", ["preview, architecture, terminal", "for this sandbox, beside the", "agent's own window"])}
        ${edge("M440 266H258", on.sidecar)}
        ${label(266, 256, not("live state feed", on.sidecar), on.sidecar)}
        ${on.sidecar ? "" : label(266, 284, "screenshots only, no harness", false)}

        <rect x="856" y="282" width="92" height="140" rx="10" class="d-ghost"/><rect x="848" y="292" width="92" height="140" rx="10" class="d-ghost"/>
        <rect x="840" y="302" width="92" height="140" rx="10" class="d-box"/>
        <text x="852" y="326" class="d-t">Fork</text>
        <text x="852" y="345" class="d-s">rootfs and</text><text x="852" y="361" class="d-s">each volume;</text><text x="852" y="377" class="d-s">then they</text><text x="852" y="393" class="d-s">diverge</text>
        ${edge("M792 372H834", on.fork, bad.fork)}
        ${label(948, 256, "sandboxCreate(sourceSandboxId)", on.fork, "end")}
        ${on.fork ? "" : label(948, 272, bad.fork ? "ran, not green" : "not yet", false, "end")}
      </svg>`;
}

// ---- evidence ------------------------------------------------------------------------------

const factHtml = shownFacts
  .map(
    item =>
      `      <div class="fact"><b class="${item.unit === "text" ? "text" : "num"}">${esc(item.value)}${item.suffix ? ` <small style="font:500 14px/1 var(--sans);color:var(--muted);letter-spacing:0">${esc(item.suffix)}</small>` : ""}</b><p>${md(item.label)}${item.rung !== null ? ` <a href="#rung-${item.rung}" style="white-space:nowrap">rung ${item.rung}</a>` : ""}</p><cite>${esc(item.where)}</cite></div>`,
  )
  .join("\n");

function checksHtml(checks: Check[]): string {
  if (!checks.length) return "";
  const failed = checks.filter(check => !check.ok);
  const groups = new Map<string, Check[]>();
  for (const check of checks.filter(check => check.ok)) groups.set(check.group || "Checks", [...(groups.get(check.group || "Checks") ?? []), check]);
  const render = (entries: Array<[string, Check[]]>) => entries
    .map(
      ([title, items]) =>
        `<div class="group"><h4>${esc(title)}</h4><ul>${items.map(item => `<li class="${item.ok ? "" : "no"}">${item.ok ? TICK : CROSS}<div>${esc(item.name)}${item.detail ? `<span>${esc(clip(item.detail, 420))}</span>` : ""}</div></li>`).join("")}</ul></div>`,
    )
    .join("");
  // Failures are never folded away; the checks that passed are.
  const passed = checks.length - failed.length;
  return `${failed.length ? `<div class="failed-checks">${render([["Failed", failed]])}</div>` : ""}${passed ? `<details class="checks"><summary>${failed.length ? `The ${plural(passed, "check")} that passed` : `All ${plural(passed, "check")}`}</summary>${render([...groups])}</details>` : ""}`;
}

/** How a part was verified, in the page's words: live in this pass, or ingested from a report, with that report's own time. */
function provenance(part: Part): string[] {
  if (part.mode === "none") return [];
  const ran = when(part.ranAt);
  return isLive(part)
    ? [`<span class="how live">run live in this pass${byLadder(part) ? `, by the ladder${part.attempts > 1 ? ` (attempt ${part.attempts})` : ""}` : ", by a direct run of the suite"}</span>`, ran ? `<span class="num">ran ${ran}</span>` : ""]
    : [`<span class="how old">ingested from a report, not re-run in this pass</span>`, ran ? `<span class="num">that run: ${ran}</span>` : ""];
}

function article(item: { status: Status; failure?: string; parts: Part[] }, options: { anchor: string; badge: string; heading: string; quote?: string; pictures?: string }): string {
  const parts = item.parts
    .map(part => {
      const info = [
        part.total ? `<span class="num">${part.passed} of ${plural(part.total, "check")}</span>` : "",
        ...provenance(part),
        part.durationMs !== null ? `<span class="num">suite took ${seconds(part.durationMs / 1000)}</span>` : "",
        part.report ? `<span class="mono">${esc(part.report)}</span>` : "",
      ]
        .filter(Boolean)
        .join("");
      return `<div class="part">
          <div class="part-head"><p>${md(part.title)}</p>${state(part.status, wordOf(part))}${part.reason && part.status !== "proven" ? `<span class="reason">${md(part.reason)}</span>` : ""}${info ? `<span class="info">${info}</span>` : ""}</div>
          ${part.command && part.status !== "not-built" ? `<pre class="cmd">${esc(part.command)}</pre>` : ""}
          ${checksHtml(part.checks)}
        </div>`;
    })
    .join("\n");
  return `    <article class="ev ${item.status}" id="${options.anchor}">
      <span class="n">${esc(options.badge)}</span>
      <div>
        <div class="ev-head"><h3>${options.heading}</h3>${state(item.status, wordOf(item))}</div>
        ${options.quote ?? ""}
        ${parts}
        ${options.pictures ? `<div class="evshots">${options.pictures}</div>` : ""}
      </div>
    </article>`;
}

const evidence = ladder.rungs
  .map(item =>
    article(item, {
      anchor: `rung-${item.id}`,
      badge: String(item.id),
      heading: md(item.claim),
      quote: item.tracker.status ? `<p class="quote">The tracker says: ${md(item.tracker.status)}</p>` : "",
      pictures: item.screenshots
        .map(path => path.split("/").pop()!)
        .map(name => shot(name, name.replace(/\.png$/, ""), `${name}, from docs/shots`, { thumb: true }))
        .filter(Boolean)
        .join(""),
    }),
  )
  .join("\n");

const boardsEvidence = boards.length
  ? `    <h3 class="sec" id="boards">Storyboards</h3>
    <p class="sub">Whole jobs a person asks for, each run end to end. They are not rungs; a storyboard whose suite failed fails the ladder all the same. Where a storyboard is run by a real T3 Code thread, its report names the model.</p>
${boards.map(item => article(item, { anchor: `board-${item.id}`, badge: item.id, heading: md(item.job) })).join("\n")}`
  : "";

// ---- the final table: one row per suite behind each rung and storyboard ------------------------------------

function tableHtml(): string {
  const stamp = (iso: string) => when(iso).replace(" UTC", "");
  const rowsOf = (item: Rung | Board, name: string, anchor: string, words: string) => {
    const how = item.how ?? "";
    const head = `      <div class="lt-g ${item.status}" role="row"><a class="n" href="#${anchor}" role="cell">${esc(name)}</a><span class="claim" role="cell">${words} ${state(item.status, wordOf(item))}</span><span class="num" role="cell">${item.total ? `${item.passed} / ${item.total}` : "—"}</span><span class="lt-how" role="cell">${how === "live" ? "all live" : how === "mixed" ? "part live, part ingested" : how === "ingested" ? "all ingested" : "not verified"}</span><span class="num t" role="cell">${item.ranAt ? `latest ${stamp(item.ranAt)}` : ""}</span></div>`;
    const rows = item.parts.map(part => {
      const verified = part.mode !== "none" && part.total > 0;
      const how = !verified ? `<span class="how none">not verified</span>` : isLive(part) ? `<span class="how live">live, this pass</span>` : `<span class="how old">ingested</span>`;
      return `      <div class="lt-r" role="row"><span role="cell"></span><span class="suite" role="cell">${md(clip(part.title, 150))}<code>${esc(part.report || part.suiteFile)}</code></span><span class="num${part.passed < part.total ? " bad" : ""}" role="cell">${part.total ? `${part.passed} / ${part.total}` : "—"}</span><span role="cell">${how}</span><span class="num t" role="cell">${verified && part.ranAt ? stamp(part.ranAt) : "—"}</span></div>`;
    });
    return [head, ...rows].join("\n");
  };
  return `    <div class="lt" role="table" aria-label="The final ladder, suite by suite">
      <div class="lt-h" role="row"><span role="columnheader"></span><span role="columnheader">Claim, and the suites behind it</span><span role="columnheader">Checks</span><span role="columnheader">This pass</span><span role="columnheader">Ran, UTC</span></div>
${ladder.rungs.map(item => rowsOf(item, String(item.id), `rung-${item.id}`, md(item.claim))).join("\n")}
${boards.length ? `      <div class="lt-sep" role="row"><span role="cell">Storyboards</span></div>\n${boards.map(item => rowsOf(item, item.id, `board-${item.id}`, md(item.job))).join("\n")}` : ""}
    </div>
    <p class="lt-note"><b>Live, this pass</b>: the suite itself was run ${passSince ? `after ${when(passSince)}` : "by this ladder run"}, against the code as it is now. <b>Ingested</b>: the counts are read from the report an earlier run of the suite left; the time is that run's, and nothing about it was re-checked in this pass.</p>`;
}

const supportRow = (item: (typeof ladder.supporting)[number]) =>
  `<li><span class="id">${ICON[item.status].replace("<svg", `<svg style="width:16px;height:16px;color:var(--${item.status === "proven" ? "ok" : item.status === "failed" ? "bad" : "muted"})"`)}</span><span class="what">${md(item.what)}<br><span class="mono" style="font-weight:400;color:var(--muted)">${esc(item.report)}</span></span><span class="st">${item.status === "not-run" ? "a record, not a set of checks" : `<span class="num">${item.passed} of ${item.total} passed</span>`}, ${when(item.ranAt)}${item.failures.map(failure => `<br><span style="color:var(--bad)">Failed: ${esc(failure.name)}</span> <span class="mono" style="color:var(--muted)">${esc(clip(failure.detail, 160))}</span>`).join("")}${(item.observations ?? []).map(seen => `<br><span style="color:var(--muted)">Observed, not required: ${esc(seen.name)}</span>`).join("")}${item.note ? `<br><span style="color:var(--muted)">${esc(clip(item.note, 260))}</span>` : ""}</span></li>`;
const supportingNow = ladder.supporting.filter(item => !item.superseded);
const supportingOld = ladder.supporting.filter(item => item.superseded);
const supporting = ladder.supporting.length
  ? `    <h3 class="sec">Beside the ladder</h3>
    <p class="sub">Reports that stand behind no rung and no storyboard: the earlier proof of <code>rlocal</code> itself, the agent-skill work, and one-off runs. All are ingested as they were left; none was re-run in this pass. A failure here does not fail a rung, and is not hidden.</p>
    <ul class="rows">${supportingNow.map(supportRow).join("")}</ul>${
      supportingOld.length
        ? `\n    <details class="ws" style="margin-top:28px"><summary><h3>Earlier runs of the same suites, kept</h3><small>${plural(supportingOld.length, "report")}, ${supportingOld.filter(item => item.status === "failed").length} not green; each was superseded by the run the ladder reads</small></summary><ul class="rows">${supportingOld.map(supportRow).join("")}</ul></details>`
        : ""
    }`
  : "";

// ---- what changed where ------------------------------------------------------------------------

function tallyOf(rows: Row[]): string {
  const done = rows.filter(item => reading(item.status) === "proven").length;
  const none = rows.filter(item => reading(item.status) === "not-built").length;
  return [`${plural(rows.length, "item")}`, done ? `${done} done or proven` : "", none ? `${none} not started` : ""].filter(Boolean).join(", ");
}
const changes = workstreams
  .filter(stream => stream.rows.length)
  .map(
    stream => `    <${stream.letter === "A" ? 'div class="ws"' : 'details class="ws"'}>
      ${stream.letter === "A" ? `<h3>${md(stream.title)}</h3>` : `<summary><h3>${md(stream.title)}</h3><small>${tallyOf(stream.rows)}</small></summary>`}
      <ul class="rows">${stream.rows
        .map(item => {
          const read = reading(item.status);
          return `<li><span class="id">${esc(item.id)}</span><span class="what">${md(brief(item.what, 150))}</span><span class="st">${read === "neutral" ? "" : `<span class="state ${read}" title="${WORD[read === "not-built" ? "not-built" : read]}">${ICON[read]}</span>`}${md(brief(item.status))}</span></li>`;
        })
        .join("")}</ul>
    </${stream.letter === "A" ? "div" : "details"}>`,
  )
  .join("\n");

// ---- limits ------------------------------------------------------------------------------------

const unprovenRungs = [...ladder.rungs.map(item => ({ ...item, id: String(item.id) })), ...boards.map(item => ({ ...item, claim: item.job }))].filter(item => item.status !== "proven");
const notStarted = workstreams.flatMap(stream => stream.rows).filter(item => reading(item.status) === "not-built");
const knownLimits = workstreams.flatMap(stream => stream.limits);
const failedReports = ladder.supporting.filter(item => item.status === "failed" && !item.superseded);
// One line per suite that was not re-run in this pass: what the page shows for it is an older run's report.
const ingestedSuites = [...new Map(allParts.filter(part => !isLive(part)).map(part => [part.suite, part])).values()].sort((a, b) => a.ranAt.localeCompare(b.ranAt));
const list = (items: string[]) => `<ul class="plain">${items.join("")}</ul>`;
const limits = [
  unprovenRungs.length
    ? `      <div class="wide"><h3>Rungs and storyboards not proven by a run</h3>${list(
        unprovenRungs.map(
          item =>
            `<li><i>${item.id}</i><div>${md(item.claim)} ${state(item.status, wordOf(item))}<small>${item.parts
              .filter(part => part.status !== "proven")
              .map(part => `${esc(wordOf(part))}: ${md(lower(part.title))}${part.reason ? ` (${md(part.reason)})` : ""}`)
              .join("<br>")}</small></div></li>`,
        ),
      )}</div>`
    : "",
  ingestedSuites.length
    ? `      <div class="wide"><h3>Not re-run in this pass</h3><p class="sub" style="margin:0 0 6px">${plural(ingestedSuites.length, "suite")} ${ingestedSuites.length === 1 ? "is" : "are"} shown from the report an earlier run left. Code changed after some of those runs; what they show was true when they ran.</p>${list(
        ingestedSuites.map(part => `<li><i>·</i><div>${md(clip(part.suiteTitle, 170))}<small><span class="num">${part.passed} of ${part.total}</span>, ran ${when(part.ranAt)} · <span class="mono">${esc(part.report)}</span></small></div></li>`),
      )}</div>`
    : "",
  failedReports.length
    ? `      <div class="wide"><h3>Reports with a failure</h3>${list(
        failedReports.map(
          item => `<li><i>${ICON.failed.replace("<svg", '<svg style="width:16px;height:16px;color:var(--bad);margin-top:5px"')}</i><div>${md(item.what)}<small>${item.failures.map(failure => `${esc(failure.name)}: <span class="mono">${esc(clip(failure.detail, 200))}</span>`).join("<br>")}${item.note ? `<br>${esc(item.note)}` : ""}<br><span class="mono">${esc(item.report)}</span></small></div></li>`,
        ),
      )}</div>`
    : "",
  knownLimits.length ? `      <div><h3>Known limits</h3>${list(knownLimits.map(item => `<li><i>·</i><div>${md(item)}</div></li>`))}</div>` : "",
  `      <div>${openQuestions.length ? `<h3>Open questions</h3>${list(openQuestions.map((item, index) => `<li><i>${index + 1}</i><div>${md(item)}</div></li>`))}` : ""}${
    notStarted.length ? `<h3 style="margin-top:40px">Not started</h3>${list(notStarted.map(item => `<li><i>${esc(item.id)}</i><div>${md(brief(item.what, 170))}</div></li>`))}` : ""
  }</div>`,
  notOurs.length ? `      <div class="wide"><h3>Found along the way, not ours</h3>${list(notOurs.map(item => `<li><i>·</i><div>${md(item)}</div></li>`))}</div>` : "",
]
  .filter(Boolean)
  .join("\n");

const footer = `Built by <code>docs/proof/build.ts</code>${PARTIAL ? " <code>--partial</code>" : ""} from <code>test/reports/ladder.json</code> (${when(ladder.generatedAt)}), <code>docs/proof/facts.json</code> and <code>${esc(ladder.tracker.file)}</code> (last edited ${when(statSync(join(REPO, ladder.tracker.file)).mtime.toISOString())}). Re-run <code>npm run ladder</code> then <code>npm run proof</code> to refresh it; nothing on this page is typed in by hand.`;

// ---- assemble -------------------------------------------------------------------------------------

// The page shows the first model (a local checkout synced into the sandbox), which was wrong: said first, above everything.
// UBERSANDBOX_DESIGN_URL makes the design's name a link once that page has an address.
const designUrl = process.env.UBERSANDBOX_DESIGN_URL?.trim();
const designName = designUrl ? `<a href="${designUrl.replace(/"/g, "&quot;")}">UberSandbox Design</a>` : "<b>UberSandbox Design</b>";
const superseded = `<aside class="superseded" role="note" aria-label="Superseded"><strong>Superseded.</strong> This page shows the first model, in which the agent edited a local checkout that was synced into the sandbox. That model was wrong: the sandbox is the workspace. These runs and films are being redone. See the ${designName}.</aside>`;

let page = readFileSync(join(HERE, "page.template.html"), "utf8");
const values: Record<string, string> = {
  SUPERSEDED: superseded,
  STORY: storyBlock,
  STORY_STATS: storyStats,
  TALLY: tally,
  BANNER: banner,
  RUN_NOTE: runNote,
  LADDER: ladderRows,
  SHOTS: shots,
  DIAGRAM: diagram(),
  LEGEND_BAD: ladder.rungs.some(item => item.status === "failed") ? '      <span><svg viewBox="0 0 34 8"><line x1="0" y1="4" x2="34" y2="4" class="e bad"/></svg>ran, but the run was not green</span>' : "",
  FACTS: factHtml,
  TABLE: tableHtml(),
  EVIDENCE: evidence,
  BOARDS: boardsEvidence,
  SUPPORTING: supporting,
  CHANGES: changes,
  LIMITS: limits,
  FOOTER: footer,
};
for (const [key, value] of Object.entries(values)) page = page.replace(`{{${key}}}`, () => value);
const leftover = page.match(/\{\{[A-Z_]+\}\}/g);
if (leftover) throw new Error(`unfilled placeholders: ${leftover.join(", ")}`);

// The page is published: nothing personal or secret goes out in its text. What can be named safely is rewritten; anything that
// still looks like a credential or an address stops the build.
page = page
  .replace(/\/Users\/[A-Za-z0-9._-]+/g, "~")
  .replace(/[A-Za-z0-9._%+-]+@(?!example\.com\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "[email]")
  .replace(/\b[a-z0-9-]+\.tail[0-9a-f]+\.ts\.net\b/g, "[tailnet host]")
  // The owner's first name does not go out in the page's text (ledger row E4). Screenshots cannot be re-masked.
  .replace(/\bJared\b/g, "the owner")
  .replace(/jared/gi, "[owner]");
if (/jared/i.test(page)) throw new Error("the owner's first name is still in the page text");
if (!page.includes('class="superseded"')) throw new Error("the superseded banner is not on the page");
const leaks = [
  ...(page.match(/\b(?:rw_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g) ?? []),
  ...(page.match(/Bearer\s+[A-Za-z0-9._~+\/=-]{16,}/g) ?? []),
  ...(page.match(/(?:TOKEN|PASSWORD|SECRET|API_KEY)[A-Z_]*\s*[=:]\s*["']?[A-Za-z0-9+\/_-]{20,}/g) ?? []),
  ...(page.match(/\b(?:postgres(?:ql)?|redis|mysql|mongodb):\/\/[^\s:@\/"<]+:[^\s@\/"<*]{6,}@/g) ?? []),
];
if (leaks.length) {
  console.error(`refusing to write the page: ${leaks.length} thing(s) in its text look like a credential:`);
  for (const leak of [...new Set(leaks)].slice(0, 12)) console.error(`  ${leak.slice(0, 24)}… (${leak.length} characters)`);
  process.exit(1);
}
writeFileSync(join(HERE, "index.html"), page);

const stale = readdirSync(SHOTS_OUT).filter(name => !used.has(name));
const bytes = [...used].reduce((sum, name) => sum + statSync(join(SHOTS_OUT, name)).size, 0);
console.log(
  `wrote docs/proof/index.html (${Math.round(page.length / 1024)} KB) and ${used.size} images under docs/proof/shots (${(bytes / 1024 / 1024).toFixed(1)} MB): ${summary.proven} of ${summary.rungs} rungs proven, ${summary.partial} partly, ${summary.failed} failed, ${summary.notRun} not run, ${summary.notBuilt} not built; ${facts.length} of ${factSpecs.length} facts sourced`,
);
for (const line of unsourced) console.log(`  fact left off the page, ${line}`);
for (const name of stale) rmSync(join(SHOTS_OUT, name));
if (stale.length) console.log(`  removed ${stale.length} images the page no longer uses`);
