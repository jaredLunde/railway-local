import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// The ledger's machinery: docs/ledger.json holds the rows and their checks; this file runs the checks and renders
// docs/LEDGER.md. Nothing here knows a status that it did not compute from a check.
//
//   test/ledger/run.ts      the command (`npm run ledger`)
//   test/ledger.test.ts     keeps the generated file, ledger.json and the lock honest under `npm test`

export const ROOT = resolve(import.meta.dirname, "..", "..");
export const LEDGER_JSON = join(ROOT, "docs", "ledger.json");
export const LEDGER_MD = join(ROOT, "docs", "LEDGER.md");
export const LOCK = join(ROOT, "docs", "ledger.rows.lock");
export const LOG = join(ROOT, "docs", "ledger-log.jsonl");
export const DECISIONS_FILE = "docs/decisions.md";
export const FLOORS_FILE = "docs/speed/floors.json";
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const MONOREPO = process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");

// ---- the shape of docs/ledger.json ----------------------------------------------------------------------------------

export interface Section {
  id: string;
  title: string;
  /** Heading of the statement column ("What must be true", "Question"). */
  heading: string;
}
export interface Row {
  id: string;
  section: string;
  statement: string;
  /** The owner's wording of the evidence the row needs. The checks are that evidence, made runnable. */
  evidence?: string;
  checks: Check[];
  /** A row is never removed. One that turned out wrong names the row that replaces it. */
  supersededBy?: string | string[];
  /** A row that a later directive took back. It stays, with the date and the directive; its checks no longer run. */
  withdrawn?: { on: string; by: string; why: string };
}
export type Check = { kind: string; note?: string } & Record<string, any>;
export interface Ledger {
  title: string;
  intro: string;
  rules: string[];
  /** Every number the ledger's authors chose themselves, in plain words, for the header. */
  thresholds: string[];
  sections: Section[];
  rows: Row[];
}

export type Result = "pass" | "fail" | "skipped" | "uncheckable";
export interface CheckResult {
  result: Result;
  why: string;
}
export type Status = "verified" | "failing" | "not checkable" | "not re-run" | "superseded" | "withdrawn";
/** The rows that replace a superseded row. */
export const supersededBy = (row: Row): string[] => (row.supersededBy === undefined ? [] : Array.isArray(row.supersededBy) ? row.supersededBy : [row.supersededBy]);
export const isSuperseded = (row: Row): boolean => row.supersededBy !== undefined;
/** Why a row's checks no longer run, in words; undefined for a live row. */
export const retired = (row: Row): string | undefined => (isSuperseded(row) ? `superseded by ${supersededBy(row).join(", ")}` : row.withdrawn ? `withdrawn ${row.withdrawn.on} by ${row.withdrawn.by}: ${row.withdrawn.why}` : undefined);
export const OUTCOMES_FILE = "docs/ledger-outcomes.json";
export interface RowResult {
  status: Status;
  checks: CheckResult[];
}
export interface Run {
  at: string;
  commit: string;
  branch: string;
  dirty: number;
  rows: Record<string, RowResult>;
}

/** The keys each kind of check may carry. An unknown key is an error, so a misspelt criterion cannot silently weaken a check. */
export const KINDS: Record<string, { required: string[]; optional: string[]; fast: boolean; what: string }> = {
  "file-exists": { required: ["path"], optional: ["mustContain", "mustNotContain", "flags", "committed", "rows"], fast: true, what: "a file exists, is committed, and holds (or does not hold) stated text" },
  "grep-absent": { required: ["paths", "pattern"], optional: ["flags"], fast: true, what: "a pattern occurs nowhere in a set of files" },
  "grep-present": { required: ["paths", "pattern"], optional: ["flags", "every"], fast: true, what: "a pattern occurs in a set of files" },
  "test-passes": { required: [], optional: ["file", "name"], fast: false, what: "named tests exist, ran and passed (a skipped test is not a pass)" },
  "report-green": { required: ["path"], optional: ["newerThan", "maxAgeHours", "commit", "noChangesSince", "passField", "totalField", "timeField", "minTotal", "fields", "checksNamed", "counts"], fast: true, what: "a JSON report under test/reports/ whose pass count equals its total, recent enough, on a commit that is HEAD or an ancestor" },
  scoreboard: { required: [], optional: ["file", "shape", "job", "jobs", "measure", "pole", "tool", "minRuns", "latestMsMax", "residualMsMax", "maxExecsPerCall", "withoutPreDeploy", "unlessFloorProven", "newerThan", "minCounts"], fast: true, what: "a job, pole or tool on the speed scoreboard, measured in enough runs on a recorded commit, within a bound" },
  command: { required: ["run"], optional: ["expectExit", "expectStdoutEmpty"], fast: false, what: "a read-only shell command exits as expected" },
  "coordinator-decision": { required: ["id"], optional: [], fast: true, what: `a dated line for the row in ${DECISIONS_FILE}, committed, stating the decision and its reason` },
  "review-verdict": { required: ["path", "subject"], optional: [], fast: true, what: "an independent review, committed, whose last dated verdict line says 0 open blocker and 0 open major objections, with the reviewed file unchanged since that verdict's commit" },
  "not-checkable": { required: ["why"], optional: [], fast: true, what: "nothing in the repository can show this; the row is shown as not checkable, never as verified" },
  "same-outcome": { required: ["story", "a", "b"], optional: [], fast: true, what: `two reports of one story record the same outcome, on the fields ${"docs/ledger-outcomes.json"} lists for that story` },
  film: { required: ["path", "report"], optional: ["index"], fast: true, what: "a film file that is not empty, is newer than the run's report, and is named in the films index with the report and the run it was cut from" },
  "row-verified": { required: ["rows"], optional: [], fast: true, what: "other rows of this ledger are verified first" },
};

export function loadLedger(file = LEDGER_JSON): Ledger {
  return JSON.parse(readFileSync(file, "utf8"));
}

// ---- validation -----------------------------------------------------------------------------------------------------

/**
 * A command check may only look. Each part of a pipeline must start with one of these, and the line may not redirect,
 * substitute or chain with `;`.
 */
const READ_ONLY = /^(! )?(git (--no-optional-locks )?(-C \S+ )?(status|log|diff|rev-parse|merge-base|ls-files|show|cat-file|rev-list)\b|pgrep\b|test\b|ls\b|grep\b|wc\b|head\b)/;
export function readOnlyProblem(whole: string): string | undefined {
  // What is inside single quotes is an argument, not shell.
  const command = whole.replace(/'[^']*'/g, "''");
  if (/[><;`"]|\$\(|(^|[^&])&($|[^&])/.test(command)) return "redirects, substitutes, backgrounds, chains with `;` or uses double quotes";
  for (const part of command.split(/\|\||&&|\|/).map(text => text.trim())) {
    if (!READ_ONLY.test(part)) return `\`${part}\` is not on the read-only list`;
    if (/^(! )?git\b/.test(part) && /\s(--output|-o|--ext-diff|--textconv)\b/.test(part)) return `\`${part}\` can write or run a program`;
  }
  return undefined;
}

export function validate(ledger: Ledger): string[] {
  const problems: string[] = [];
  const sections = new Set(ledger.sections.map(section => section.id));
  const ids = new Set<string>();
  const ROW_KEYS = ["id", "section", "statement", "evidence", "checks", "supersededBy", "withdrawn"];
  for (const row of ledger.rows) {
    const at = `row ${row.id}`;
    if (!/^[A-Z]\d+[a-z]?$/.test(row.id ?? "")) problems.push(`${at}: id must look like A12`);
    if (ids.has(row.id)) problems.push(`${at}: id used twice`);
    ids.add(row.id);
    for (const key of Object.keys(row)) if (!ROW_KEYS.includes(key)) problems.push(`${at}: unknown key "${key}" (a row has no hand-written status or note; status is computed)`);
    if (!sections.has(row.section)) problems.push(`${at}: unknown section ${row.section}`);
    if (!row.statement?.trim()) problems.push(`${at}: no statement`);
    if (!Array.isArray(row.checks) || row.checks.length === 0) problems.push(`${at}: a row needs at least one check`);
    (row.checks ?? []).forEach((check, index) => {
      const where = `${row.id}.${index + 1}`;
      const kind = KINDS[check.kind];
      if (!kind) return void problems.push(`${where}: unknown kind "${check.kind}"`);
      for (const key of kind.required) if (check[key] === undefined) problems.push(`${where}: ${check.kind} needs "${key}"`);
      for (const key of Object.keys(check)) if (!["kind", "note", ...kind.required, ...kind.optional].includes(key)) problems.push(`${where}: ${check.kind} has no "${key}"`);
      if (check.kind === "not-checkable" && row.checks.length !== 1) problems.push(`${where}: a row that cannot be checked has that one check and no other`);
      if (check.kind === "report-green" && check.counts === false && !check.fields) problems.push(`${where}: a report without counts needs fields`);
      if (check.kind === "command") {
        const problem = readOnlyProblem(String(check.run ?? ""));
        if (problem) problems.push(`${where}: command ${problem}`);
      }
      if (check.kind === "report-green" && !/^test\/reports\/[^/]+\.json$/.test(String(check.path)) ) problems.push(`${where}: a report lives under test/reports/`);
      if (check.kind === "scoreboard") {
        if (check.file && !/^test\/reports\/[^/]+\.json$/.test(check.file)) problems.push(`${where}: a scoreboard lives under test/reports/`);
        if (!check.job && !check.jobs && !check.tool) problems.push(`${where}: scoreboard needs job, jobs or tool`);
        if (check.shape !== "threads" && check.latestMsMax === undefined && check.residualMsMax === undefined && check.maxExecsPerCall === undefined && check.minRuns === 0) problems.push(`${where}: scoreboard checks nothing`);
      }
      if (check.kind === "test-passes" && /ledger\.test\.ts/.test(String(check.file ?? ""))) problems.push(`${where}: the ledger's own test cannot be a row's evidence`);
      if (check.kind === "row-verified") for (const id of check.rows ?? []) if (id === row.id) problems.push(`${where}: a row cannot depend on itself`);
      for (const pattern of patternsOf(check)) {
        try {
          new RegExp(pattern, check.flags ?? "m");
        } catch (error) {
          problems.push(`${where}: bad pattern /${pattern}/: ${(error as Error).message}`);
        }
      }
    });
  }
  for (const row of ledger.rows) {
    if (row.withdrawn && (isSuperseded(row) || !/^\d{4}-\d{2}-\d{2}$/.test(row.withdrawn.on ?? "") || !row.withdrawn.by?.trim() || !row.withdrawn.why?.trim())) problems.push(`row ${row.id}: withdrawn needs a date (on), what withdrew it (by) and why, and cannot also be superseded`);
    if (isSuperseded(row) && (supersededBy(row).length === 0 || supersededBy(row).some(id => !ids.has(id) || id === row.id || retired(ledger.rows.find(other => other.id === id)!) !== undefined))) problems.push(`row ${row.id}: supersededBy must name one or more other rows that are themselves live`);
    for (const check of row.checks ?? []) if (check.kind === "row-verified") for (const id of check.rows ?? []) if (!ids.has(id)) problems.push(`row ${row.id}: depends on unknown row ${id}`);
  }
  return problems;
}

function patternsOf(check: Check): string[] {
  const list = (value: any): string[] => (value === undefined ? [] : (Array.isArray(value) ? value : [value]).map((item: any) => (typeof item === "string" ? item : item.pattern)));
  return [...list(check.mustContain), ...list(check.mustNotContain), ...(typeof check.pattern === "string" ? [check.pattern] : []), ...list(check.checksNamed), ...(check.rows?.everyRowMatches ? [check.rows.section, check.rows.everyRowMatches] : []), ...(check.kind === "test-passes" && check.name ? [check.name] : []), ...(check.kind === "scoreboard" && check.tool ? [check.tool] : [])];
}

// ---- the lock: ids ever created ------------------------------------------------------------------------------------------

export const lockIds = (text: string): string[] => text.split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
/** Every id the lock has ever held in a commit, so that an id removed from both the lock and ledger.json is still missed. */
export function lockHistoryIds(): string[] {
  const log = git(["log", "-p", "--format=", "--", "docs/ledger.rows.lock"]);
  const found = new Set<string>();
  for (const line of log.stdout.split("\n")) {
    const match = /^[+-]([A-Z]\d+[a-z]?)\s*$/.exec(line);
    if (match) found.add(match[1]!);
  }
  return [...found];
}

// ---- small tools -----------------------------------------------------------------------------------------------------------

export function git(args: string[], cwd = ROOT): { status: number; stdout: string; stderr: string } {
  const done = spawnSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
}
export function head(): { commit: string; branch: string; dirty: number } {
  return {
    commit: git(["rev-parse", "--short=10", "HEAD"]).stdout.trim(),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim(),
    dirty: git(["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length,
  };
}
const expand = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(ROOT, path));
const oneLine = (text: string, max = 260): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const list = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** `a.b[id=x].c` into an object. */
export function at(object: any, path: string): any {
  let current = object;
  for (const part of path.match(/[^.[\]]+|\[[^\]]+\]/g) ?? []) {
    if (current === undefined || current === null) return undefined;
    if (part.startsWith("[")) {
      const [key, value] = part.slice(1, -1).split("=");
      current = Array.isArray(current) ? current.find(item => String(item?.[key!]) === value) : undefined;
    } else current = current[part];
  }
  return current;
}

/** Files a path set names: a file, a directory (everything under it), or a pattern with * and **. */
export function filesOf(paths: string[]): string[] {
  const found = new Set<string>();
  const walk = (dir: string, visit: (file: string) => void) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, visit);
      else if (entry.isFile()) visit(path);
    }
  };
  for (const pattern of paths) {
    if (!pattern.includes("*")) {
      const path = expand(pattern);
      if (!existsSync(path)) continue;
      if (statSync(path).isDirectory()) walk(path, file => found.add(file));
      else found.add(path);
      continue;
    }
    const parts = pattern.split("/");
    const fixed = parts.slice(0, parts.findIndex(part => part.includes("*"))).join("/");
    const matcher = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);
    walk(expand(fixed || "."), file => {
      if (matcher.test(file.slice(ROOT.length + 1))) found.add(file);
    });
  }
  return [...found].sort();
}
const rel = (file: string): string => (file.startsWith(`${ROOT}/`) ? file.slice(ROOT.length + 1) : file.replace(homedir(), "~"));

// ---- decisions ---------------------------------------------------------------------------------------------------------------

/**
 * Nothing waits on the owner. A question that was once his is closed by a line in docs/decisions.md,
 * `- 2026-12-05 E1: <the decision>. Reason: <why>.`, once that file is committed as it stands.
 */
export function decisionLine(id: string): { ok: boolean; why: string } {
  const file = join(ROOT, DECISIONS_FILE);
  if (!existsSync(file)) return { ok: false, why: `no ${DECISIONS_FILE}` };
  if (!git(["ls-files", "--", DECISIONS_FILE]).stdout.trim()) return { ok: false, why: `${DECISIONS_FILE} is not committed (untracked)` };
  if (git(["status", "--porcelain", "--", DECISIONS_FILE]).stdout.trim()) return { ok: false, why: `${DECISIONS_FILE} has uncommitted changes; evidence is what is committed` };
  const line = readFileSync(file, "utf8").split("\n").find(text => new RegExp(`^- \\d{4}-\\d{2}-\\d{2} ${id.replace(/[.]/g, "\\.")}: \\S`).test(text));
  if (!line) return { ok: false, why: `no dated line for ${id} in ${DECISIONS_FILE}` };
  if (!/\bReason: \S/.test(line)) return { ok: false, why: `the line for ${id} in ${DECISIONS_FILE} gives no "Reason: …"` };
  return { ok: true, why: oneLine(line.slice(2), 200) };
}

// ---- tests, run once per file -----------------------------------------------------------------------------------------------

interface TestFileResult {
  error?: string;
  tests: { name: string; ok: boolean; skipped: boolean }[];
}
const testRuns = new Map<string, TestFileResult>();

/** The files `npm test` runs, without the ledger's own test. */
export function npmTestFiles(): string[] {
  const script: string = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts?.test ?? "";
  return script.split(/\s+/).filter(word => /\.test\.ts$/.test(word) && !/ledger\.test\.ts$/.test(word));
}
const testFilesOf = (check: Check): string[] => (check.file ? list<string>(check.file) : npmTestFiles());

function parseTap(output: string): TestFileResult["tests"] {
  const tests: TestFileResult["tests"] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
    if (match) tests.push({ name: match[2]!.replace(/\\#/g, "#"), ok: match[1] === "ok", skipped: Boolean(match[3]) });
  }
  return tests;
}
/** Runs every test file the given checks name, each once, side by side. */
export async function runTestFiles(checks: Check[]): Promise<void> {
  const files = [...new Set(checks.filter(check => check.kind === "test-passes").flatMap(testFilesOf))].filter(file => !testRuns.has(file));
  await Promise.all(
    files.map(
      file =>
        new Promise<void>(done => {
          if (!existsSync(join(ROOT, file))) {
            testRuns.set(file, { error: "no such file", tests: [] });
            return done();
          }
          const child = spawn(process.execPath, [...NODE_ARGS, "--test", "--test-reporter=tap", file], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_TEST_CONTEXT: undefined } as any });
          let output = "";
          const timer = setTimeout(() => child.kill("SIGKILL"), 240_000);
          child.stdout.on("data", chunk => (output += chunk));
          child.stderr.on("data", () => {});
          child.on("close", code => {
            clearTimeout(timer);
            const tests = parseTap(output);
            testRuns.set(file, { tests, ...(tests.length === 0 ? { error: `ran no tests (exit ${code})` } : {}) });
            done();
          });
        }),
    ),
  );
}

// ---- the checks ------------------------------------------------------------------------------------------------------------

export interface Context {
  /** Fast mode runs the cheap kinds only; test-passes and command are reported as not re-run. */
  fast: boolean;
  now: Date;
  /** Status of another row, for row-verified. */
  statusOf: (id: string) => Status;
}

const pass = (why: string): CheckResult => ({ result: "pass", why: oneLine(why) });
const fail = (why: string): CheckResult => ({ result: "fail", why: oneLine(why) });

function commitProblem(recorded: unknown, repo: string, noChangesSince?: string[]): string | undefined {
  if (typeof recorded !== "string" || !/^[0-9a-f]{7,40}$/.test(recorded)) return "records no commit";
  const cwd = repo === "monorepo" ? MONOREPO : ROOT;
  const ancestor = git(["merge-base", "--is-ancestor", recorded, "HEAD"], cwd);
  if (ancestor.status !== 0) return `its commit ${recorded.slice(0, 10)} is not HEAD or an ancestor of HEAD${repo === "monorepo" ? " in the monorepo" : ""}`;
  if (noChangesSince?.length) {
    const diff = git(["diff", "--quiet", recorded, "--", ...noChangesSince], cwd);
    if (diff.status !== 0) return `${noChangesSince.join(", ")} changed since its commit ${recorded.slice(0, 10)}`;
    const untracked = git(["ls-files", "--others", "--exclude-standard", "--", ...noChangesSince], cwd).stdout.trim();
    if (untracked) return `untracked files under ${noChangesSince.join(", ")} since its commit ${recorded.slice(0, 10)}`;
  }
  return undefined;
}
const newerProblem = (time: unknown, newerThan: string | undefined, maxAgeHours: number | undefined, now: Date): string | undefined => {
  const ms = typeof time === "string" ? Date.parse(time) : Number.NaN;
  if (!Number.isFinite(ms)) return newerThan || maxAgeHours ? "states no time" : undefined;
  if (newerThan && ms <= Date.parse(newerThan)) return `ran ${time}, not after ${newerThan}`;
  if (maxAgeHours && now.getTime() - ms > maxAgeHours * 3_600_000) return `ran ${time}, more than ${maxAgeHours} h ago`;
  return undefined;
};
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : (sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2;
};

function fileExists(check: Check): CheckResult {
  const path = expand(check.path);
  if (!existsSync(path) || !statSync(path).isFile()) return fail(`no file ${check.path}`);
  const inRepo = path.startsWith(`${ROOT}/`);
  if (inRepo && check.committed !== false) {
    if (!git(["ls-files", "--", check.path]).stdout.trim()) return fail(`${check.path} exists but is not committed (untracked)`);
    if (git(["status", "--porcelain", "--", check.path]).stdout.trim()) return fail(`${check.path} has uncommitted changes; evidence is what is committed`);
  }
  const text = readFileSync(path, "utf8");
  const flags = check.flags ?? "m";
  for (const item of list<any>(check.mustContain)) {
    const pattern = typeof item === "string" ? item : item.pattern;
    const min = typeof item === "string" ? 1 : (item.min ?? 1);
    const count = (text.match(new RegExp(pattern, flags.includes("g") ? flags : `${flags}g`)) ?? []).length;
    if (count < min) return fail(`${check.path} ${min > 1 ? `has ${count} of /${pattern}/, needs ${min}` : `does not contain /${pattern}/`}`);
  }
  for (const pattern of list<string>(check.mustNotContain)) {
    const lines = text.split("\n");
    const index = lines.findIndex(line => new RegExp(pattern, flags).test(line));
    if (index >= 0) return fail(`${check.path}:${index + 1} contains /${pattern}/: ${lines[index]!.trim().slice(0, 100)}`);
    if (new RegExp(pattern, flags).test(text)) return fail(`${check.path} contains /${pattern}/`);
  }
  if (check.rows) {
    const lines = text.split("\n");
    const start = lines.findIndex(line => new RegExp(check.rows.section, flags).test(line));
    if (start < 0) return fail(`${check.path} has no section /${check.rows.section}/`);
    const level = (/^#+/.exec(lines[start]!)?.[0] ?? "#").length;
    let end = lines.findIndex((line, index) => index > start && /^#+ /.test(line) && /^#+/.exec(line)![0].length <= level);
    if (end < 0) end = lines.length;
    let rows = 0;
    for (let index = start + 1; index < end; index++) {
      const line = lines[index]!;
      if (!line.startsWith("|") || /^\|[\s:|-]+\|?\s*$/.test(line) || /^\|[\s:|-]+\|?\s*$/.test(lines[index + 1] ?? "")) continue;
      rows++;
      if (!new RegExp(check.rows.everyRowMatches, flags).test(line)) return fail(`${check.path}:${index + 1} a table row of that section does not match /${check.rows.everyRowMatches}/: ${line.slice(0, 90)}`);
    }
    if (rows === 0) return fail(`${check.path}: the section /${check.rows.section}/ has no table rows`);
  }
  return pass(`${check.path} exists${inRepo && check.committed !== false ? ", committed" : ""}${check.mustContain || check.mustNotContain || check.rows ? ", text as required" : ""}`);
}

function grep(check: Check): CheckResult {
  const files = filesOf(list<string>(check.paths));
  if (files.length === 0) return fail(`no files match ${list<string>(check.paths).join(", ")}`);
  const flags = check.flags ?? "m";
  const hits: string[] = [];
  const without: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    const index = lines.findIndex(line => new RegExp(check.pattern, flags).test(line));
    if (index >= 0) hits.push(`${rel(file)}:${index + 1}`);
    else without.push(rel(file));
  }
  if (check.kind === "grep-absent") return hits.length ? fail(`/${check.pattern}/ found at ${hits.slice(0, 4).join(", ")}${hits.length > 4 ? ` and ${hits.length - 4} more file(s)` : ""}`) : pass(`/${check.pattern}/ in none of ${files.length} file(s)`);
  if (check.every) return without.length ? fail(`/${check.pattern}/ missing from ${without.slice(0, 4).join(", ")}`) : pass(`/${check.pattern}/ in all ${files.length} file(s)`);
  return hits.length ? pass(`/${check.pattern}/ at ${hits[0]}`) : fail(`/${check.pattern}/ in none of ${files.length} file(s) under ${list<string>(check.paths).join(", ")}`);
}

function testPasses(check: Check, context: Context): CheckResult {
  const files = testFilesOf(check);
  if (context.fast) {
    const missing = files.filter(file => !existsSync(join(ROOT, file)));
    return missing.length ? fail(`no test file ${missing.join(", ")}`) : { result: "skipped", why: "not re-run in fast mode" };
  }
  const name = check.name ? new RegExp(check.name, "i") : undefined;
  const matched: TestFileResult["tests"] = [];
  for (const file of files) {
    const run = testRuns.get(file);
    if (!run) return fail(`${file} was not run`);
    if (run.error && check.file) return fail(`${file}: ${run.error}`);
    matched.push(...run.tests.filter(test => !name || name.test(test.name)));
  }
  const where = check.file ? list<string>(check.file).join(", ") : "the files of npm test";
  if (matched.length === 0) return fail(name ? `no test named /${check.name}/ in ${where}` : `no tests in ${where}`);
  const red = matched.filter(test => !test.ok);
  if (red.length) return fail(`${red.length} of ${matched.length} failed in ${where}: ${red[0]!.name}`);
  const skipped = matched.filter(test => test.skipped);
  if (skipped.length) return fail(`skipped, which is not a pass: ${skipped[0]!.name}`);
  return pass(`${matched.length} test(s) passed in ${where}${name ? `: ${matched[0]!.name}` : ""}`);
}

function reportGreen(check: Check, context: Context): CheckResult {
  const path = expand(check.path);
  if (!existsSync(path)) return fail(`no report ${check.path}`);
  let report: any;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fail(`${check.path} is not JSON`);
  }
  const counted = check.counts !== false;
  const passed = Number(at(report, check.passField ?? "passed"));
  const total = check.totalField ? Number(at(report, check.totalField)) : typeof report.total === "number" ? report.total : typeof report.failed === "number" ? passed + report.failed : Number.NaN;
  if (counted) {
    if (!Number.isFinite(passed) || !Number.isFinite(total)) return fail(`${check.path} states no pass count and total`);
    if (passed !== total) return fail(`${check.path}: ${passed} of ${total} passed`);
    if (total < (check.minTotal ?? 1)) return fail(`${check.path}: ${total} check(s), needs at least ${check.minTotal ?? 1}`);
    if (report.result !== undefined && report.result !== "PASS") return fail(`${check.path}: result ${report.result}`);
  }
  const time = check.timeField ? at(report, check.timeField) : (report.startedAt ?? report.generatedAt ?? report.finishedAt ?? report.writtenAt ?? report.updatedAt ?? report.publishedAt);
  const stale = newerProblem(time, check.newerThan, check.maxAgeHours, context.now);
  if (stale) return fail(`${check.path} ${stale}`);
  if (check.commit) {
    const recorded = check.commit.field ? at(report, check.commit.field) : (report.commit ?? at(report, check.commit.repo === "monorepo" ? "commits.monorepo.head" : "commits.railwayLocal.head"));
    const problem = commitProblem(recorded, check.commit.repo ?? "railway-local", check.noChangesSince);
    if (problem) return fail(`${check.path} ${problem}`);
  }
  for (const field of list<any>(check.fields)) {
    const value = at(report, field.path);
    const shown = value === undefined ? "absent" : JSON.stringify(value)?.slice(0, 60);
    if (field.equals !== undefined && value !== field.equals) return fail(`${check.path}: ${field.path} is ${shown}, needs ${JSON.stringify(field.equals)}`);
    if (field.matches !== undefined && !(typeof value === "string" && new RegExp(field.matches).test(value))) return fail(`${check.path}: ${field.path} is ${shown}, needs /${field.matches}/`);
    if (field.min !== undefined && !(typeof value === "number" && value >= field.min)) return fail(`${check.path}: ${field.path} is ${shown}, needs ≥ ${field.min}`);
    if (field.max !== undefined && !(typeof value === "number" && value <= field.max)) return fail(`${check.path}: ${field.path} is ${shown}, needs ≤ ${field.max}`);
  }
  const names: string[] = (Array.isArray(report.checks) ? report.checks : []).filter((item: any) => item?.ok === true || item?.result === "PASS").map((item: any) => `${item.suite ?? ""} ${item.name ?? ""}`);
  for (const pattern of list<string>(check.checksNamed)) if (!names.some(name => new RegExp(pattern, "i").test(name))) return fail(`${check.path}: no passing check named /${pattern}/`);
  return pass(`${check.path}: ${counted ? `${passed} of ${total} passed` : "fields as required"}${time ? `, ran ${time}` : ""}${check.commit ? ", on a commit that is HEAD or an ancestor" : ""}`);
}

function scoreboard(check: Check, context: Context): CheckResult {
  const fileName = check.file ?? "test/reports/bench-boards.json";
  const path = expand(fileName);
  if (!existsSync(path)) return fail(`no scoreboard ${fileName}`);
  let board: any;
  try {
    board = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fail(`${fileName} is not JSON`);
  }
  const history: any[] = Array.isArray(board.history) ? board.history : [];
  const latestOf = (job: string): any => [...history].reverse().find(round => round.boards?.[job])?.boards?.[job];
  const jobs: string[] = check.jobs ?? (check.job ? [check.job] : Object.keys(board.specs ?? {}).sort());
  if (jobs.length === 0) return fail(`${fileName} holds no jobs`);
  const problems: string[] = [];
  const good: string[] = [];
  // A residual above the bound passes only against a platform floor that an independent verifier measured and recorded.
  const excused = (job: string, label: string, ms: number, problem: string): void => {
    const rule = check.unlessFloorProven;
    if (!rule) return void problems.push(`${job}: ${problem}`);
    const proven = provenFloor(job, label);
    if (typeof proven === "string") return void problems.push(`${job}: ${problem}, and ${proven}`);
    const allowed = Math.max((proven.floorMs * rule.tolerancePct) / 100, rule.toleranceMs);
    if (ms - proven.floorMs > allowed) return void problems.push(`${job}: ${label} latest ${Math.round(ms)} ms is ${Math.round(ms - proven.floorMs)} ms over the proven floor ${proven.floorMs} ms; allowed ${Math.round(allowed)} ms (${rule.tolerancePct}% or ${rule.toleranceMs} ms, whichever is larger)`);
    good.push(`${job} ${label} ${Math.round(ms)} ms, within ${Math.round(allowed)} ms of the floor ${proven.floorMs} ms proven by ${proven.verifiedBy} on ${proven.verifiedOn}`);
  };

  if (check.shape === "threads") {
    for (const job of jobs) {
      const latest = latestOf(job);
      if (!latest) problems.push(`${job}: no real-thread round`);
      else if (typeof latest.threadWallSeconds !== "number") problems.push(`${job}: no threadWallSeconds`);
      else if (newerProblem(latest.startedAt, check.newerThan, undefined, context.now)) problems.push(`${job}: ${newerProblem(latest.startedAt, check.newerThan, undefined, context.now)}`);
      else if (!latest.counts || typeof latest.counts !== "object" || Object.keys(latest.counts).length === 0) problems.push(`${job}: states no counts (edits, turns, attempts) for the story's length`);
      else {
        const short = Object.entries(check.minCounts ?? {}).find(([key, min]) => !(Number(latest.counts[key]) >= Number(min)));
        if (short) problems.push(`${job}: counts.${short[0]} is ${latest.counts[short[0]] ?? "absent"}, needs ≥ ${short[1]}`);
        else good.push(`${job} ${latest.threadWallSeconds} s`);
      }
    }
    return problems.length ? fail(`${fileName}: ${problems.join("; ")}`) : pass(`${fileName}: ${good.join(", ")}`);
  }

  const minRuns = check.minRuns ?? 3;
  let toolSteps = 0;
  for (const job of jobs) {
    const runs: any[] = latestOf(job)?.runs ?? [];
    if (runs.length === 0) {
      if (check.tool && !check.job && !check.jobs) continue;
      problems.push(`${job}: not on the scoreboard`);
      continue;
    }
    if (runs.length < minRuns) {
      problems.push(`${job}: ${runs.length} run(s) in its latest round, needs ${minRuns}`);
      continue;
    }
    const broken = runs.find(run => run.ok !== true);
    if (broken) {
      problems.push(`${job}: run ${broken.run ?? "?"} of its latest round failed${broken.crashed ? ` (${broken.crashed})` : ""}`);
      continue;
    }
    const commit = runs.map(run => commitProblem(run.commits?.railwayLocal?.head, "railway-local")).find(Boolean);
    if (commit) {
      problems.push(`${job}: a run ${commit}`);
      continue;
    }
    const stale = runs.map(run => newerProblem(run.startedAt, check.newerThan, undefined, context.now)).find(Boolean);
    if (stale) {
      problems.push(`${job}: a run ${stale}`);
      continue;
    }
    let ms: number;
    let residual: number;
    let label: string;
    if (check.tool) {
      let steps = runs.flatMap(run => (run.steps ?? []).filter((step: any) => typeof step.tool === "string" && new RegExp(check.tool).test(step.tool)));
      if (steps.length === 0) {
        if (check.job || check.jobs) problems.push(`${job}: no step by a tool /${check.tool}/`);
        continue;
      }
      // The bound is on a call that ran no pre-deploy (a write that runs a migration is not an interactive write). Only the
      // board can say which calls those are: a call whose record does not say is not passed over, it fails the check.
      if (check.withoutPreDeploy) {
        const unsaid = steps.filter((step: any) => typeof step.preDeploy !== "boolean");
        if (unsaid.length) {
          problems.push(`${job}: ${unsaid.length} of ${steps.length} call(s) by a tool /${check.tool}/ do not record whether a pre-deploy ran (step.preDeploy), so a call that ran one cannot be told from one that did not`);
          continue;
        }
        const all = steps.length;
        steps = steps.filter((step: any) => step.preDeploy === false);
        if (steps.length === 0) {
          problems.push(`${job}: all ${all} call(s) by a tool /${check.tool}/ ran a pre-deploy; none without one is measured`);
          continue;
        }
      }
      toolSteps += steps.length;
      ms = median(steps.map((step: any) => step.ms));
      residual = median(steps.map((step: any) => step.ms - (step.floorMs ?? 0)));
      label = `tool /${check.tool}/ (${steps.length} calls)`;
      const execs = Math.max(...steps.map((step: any) => step.execs ?? 0));
      if (check.maxExecsPerCall !== undefined && execs > check.maxExecsPerCall) {
        const worst = steps.find((step: any) => (step.execs ?? 0) === execs);
        problems.push(`${job}: ${worst.tool} took ${execs} execs in one call, bound ${check.maxExecsPerCall}`);
        continue;
      }
    } else if (check.pole) {
      const values = runs.map(run => run.poles?.[check.pole]);
      if (values.some(value => !value)) {
        problems.push(`${job}: no pole "${check.pole}"`);
        continue;
      }
      ms = median(values.map(value => value.ms));
      residual = median(values.map(value => value.ms - (value.floorMs ?? 0)));
      label = `pole ${check.pole}`;
    } else {
      const key = check.measure ?? board.specs?.[job]?.measures?.[0]?.key;
      const values = runs.map(run => run.measures?.[key]);
      if (!key || values.some(value => !value || typeof value.ms !== "number" || typeof value.floorMs !== "number")) {
        problems.push(`${job}: no measure ${key ?? "(none named)"} with a time and a floor in every run`);
        continue;
      }
      if (values.some(value => value.ok !== true)) {
        problems.push(`${job}: measure ${key} has a failed step`);
        continue;
      }
      ms = median(values.map(value => value.ms));
      residual = median(values.map(value => value.residualMs ?? value.ms - value.floorMs));
      label = key;
    }
    if (check.latestMsMax !== undefined && ms > check.latestMsMax) excused(job, label, ms, `${label} latest ${Math.round(ms)} ms, bound ${check.latestMsMax} ms`);
    else if (check.residualMsMax !== undefined && residual > check.residualMsMax) excused(job, label, ms, `${label} residual ${Math.round(residual)} ms still ours, bound ${check.residualMsMax} ms`);
    else good.push(`${job} ${label} ${Math.round(ms)} ms, residual ${Math.round(residual)} ms, ${runs.length} runs`);
  }
  if (check.tool && toolSteps === 0 && problems.length === 0) return fail(`${fileName}: no step by a tool /${check.tool}/ in any job's latest round`);
  return problems.length ? fail(`${fileName}: ${problems.join("; ")}`) : pass(`${fileName}: ${good.join("; ")}`);
}

/**
 * A floor is proven by an entry in docs/speed/floors.json: { "floors": [{ "job": "S1", "measure": "s1.edit.api" (or
 * "pole"), "floorMs": 9000, "evidence": { "report": "test/reports/….json", "commit": "abc1234" }, "verifiedBy": "…",
 * "verifiedOn": "2026-12-06" }] }. The file must be committed, the report must exist, the commit must be HEAD or an ancestor.
 */
function provenFloor(job: string, label: string): string | { floorMs: number; verifiedBy: string; verifiedOn: string } {
  const path = join(ROOT, FLOORS_FILE);
  if (!existsSync(path)) return `no ${FLOORS_FILE} proves a floor for it`;
  if (!git(["ls-files", "--", FLOORS_FILE]).stdout.trim() || git(["status", "--porcelain", "--", FLOORS_FILE]).stdout.trim()) return `${FLOORS_FILE} is not committed as it stands`;
  let floors: any[];
  try {
    floors = JSON.parse(readFileSync(path, "utf8")).floors ?? [];
  } catch {
    return `${FLOORS_FILE} is not JSON`;
  }
  const entry = floors.find(item => item?.job === job && (item.measure === label || `pole ${item.pole}` === label));
  if (!entry) return `${FLOORS_FILE} has no entry for ${job} ${label}`;
  const where = `the ${FLOORS_FILE} entry for ${job} ${label}`;
  if (typeof entry.floorMs !== "number" || !(entry.floorMs > 0)) return `${where} states no measured floorMs`;
  if (typeof entry.verifiedBy !== "string" || !entry.verifiedBy.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.verifiedOn ?? "")) return `${where} names no independent verifier and date`;
  if (typeof entry.evidence?.report !== "string" || !existsSync(join(ROOT, entry.evidence.report))) return `${where} cites no evidence report that exists`;
  const commit = commitProblem(entry.evidence?.commit, "railway-local");
  if (commit) return `${where}: its evidence ${commit}`;
  return { floorMs: entry.floorMs, verifiedBy: entry.verifiedBy.trim(), verifiedOn: entry.verifiedOn };
}

/** The last line of a review that carries a date and the word "verdict" is its standing verdict. */
function reviewVerdict(check: Check): CheckResult {
  const path = join(ROOT, check.path);
  if (!existsSync(path)) return fail(`no review ${check.path}`);
  if (!git(["ls-files", "--", check.path]).stdout.trim()) return fail(`${check.path} exists but is not committed (untracked)`);
  if (git(["status", "--porcelain", "--", check.path]).stdout.trim()) return fail(`${check.path} has uncommitted changes; evidence is what is committed`);
  if (!existsSync(join(ROOT, check.subject)) || !git(["ls-files", "--", check.subject]).stdout.trim()) return fail(`${check.subject}, the file under review, is not committed`);
  const lines = readFileSync(path, "utf8").split("\n");
  let index = -1;
  lines.forEach((line, at) => {
    if (/\b\d{4}-\d{2}-\d{2}\b/.test(line) && /\bverdict\b/i.test(line)) index = at;
  });
  if (index < 0) return fail(`${check.path} has no dated verdict line (a line with a date YYYY-MM-DD and the word "verdict")`);
  const line = lines[index]!;
  if (!/\b0 open blockers?\b/i.test(line) || !/\b0 open majors?\b/i.test(line)) return fail(`${check.path}:${index + 1} the last dated verdict does not say "0 open blocker" and "0 open major": ${line.trim().slice(0, 140)}`);
  const sha = git(["blame", "--porcelain", "-L", `${index + 1},${index + 1}`, "--", check.path]).stdout.split(/\s/)[0] ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha) || /^0+$/.test(sha)) return fail(`${check.path}:${index + 1} the verdict line is not committed`);
  if (git(["diff", "--quiet", sha, "--", check.subject]).status !== 0) return fail(`${check.subject} changed since the verdict's commit ${sha.slice(0, 10)}; the review has to be redone`);
  return pass(`${check.path}:${index + 1} verdict in commit ${sha.slice(0, 10)}, ${check.subject} unchanged since: ${line.trim().slice(0, 120)}`);
}

/**
 * A film is evidence of one run. Films stay out of git (`docs/video/*.mp4` is ignored), so what is committed is the
 * index (docs/video/films.json):
 * { "films": [{ "file": "docs/video/s1-door-a.mp4", "report": "test/reports/s1-door-a.json", "run": "<the run's id>", "sha256": "<64 hex>", "size": <bytes> }] }.
 * The row is verified by the record: the index names the film's report and that report's run, with the film's hash
 * and size. WHEN the film is in this checkout its bytes must be the recorded ones (a different film fails); when it
 * is not (a clean checkout never has it) the line says so with the recorded hash, and the check still counts.
 */
function film(check: Check): CheckResult {
  const reportPath = join(ROOT, check.report);
  if (!existsSync(reportPath)) return fail(`no report ${check.report} for the film to be of`);
  let report: any;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch {
    return fail(`${check.report} is not JSON`);
  }
  const indexFile = check.index ?? "docs/video/films.json";
  if (!existsSync(join(ROOT, indexFile))) return fail(`no films index ${indexFile}`);
  if (!git(["ls-files", "--", indexFile]).stdout.trim() || git(["status", "--porcelain", "--", indexFile]).stdout.trim()) return fail(`${indexFile} is not committed as it stands`);
  let films: any[];
  try {
    films = JSON.parse(readFileSync(join(ROOT, indexFile), "utf8")).films ?? [];
  } catch {
    return fail(`${indexFile} is not JSON`);
  }
  const entry = films.find(item => item?.file === check.path);
  if (!entry) return fail(`${indexFile} has no entry for ${check.path}`);
  if (entry.report !== check.report) return fail(`${indexFile} says ${check.path} was cut from ${entry.report ?? "nothing"}, not ${check.report}`);
  if (typeof entry.run !== "string" || !entry.run.trim()) return fail(`${indexFile} does not name the run ${check.path} was cut from`);
  if (typeof report.run !== "string" || report.run !== entry.run) return fail(`${indexFile} names run ${entry.run}; ${check.report} is run ${report.run ?? "(it states none)"}`);
  const path = join(ROOT, check.path);
  const present = existsSync(path) ? (statSync(path).isFile() ? { size: statSync(path).size, sha256: () => createHash("sha256").update(readFileSync(path)).digest("hex") } : { size: -1, sha256: () => "" }) : undefined;
  const said = filmRecorded(check.path, indexFile, entry, present);
  return said.ok ? pass(said.line) : fail(said.line);
}

/**
 * Whether a film is the one its index entry records. Pure: the rule, unit-tested. The entry must hold a sha256 and a
 * size. A film that is not in the checkout still counts, and the line says so with the recorded hash; one that is
 * present must have the recorded size and hash (the hash is asked for only when the size matches).
 */
export function filmRecorded(file: string, indexFile: string, entry: { run?: string; sha256?: unknown; size?: unknown }, present: { size: number; sha256: () => string } | undefined): { ok: boolean; line: string } {
  if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) return { ok: false, line: `${indexFile} records no sha256 for ${file}` };
  if (typeof entry.size !== "number" || !(entry.size > 0)) return { ok: false, line: `${indexFile} records no size for ${file}` };
  if (!present) return { ok: true, line: `${file}: film not in this checkout; recorded hash ${entry.sha256.slice(0, 8)}, ${Math.round(entry.size / 1024)} KB, cut from run ${entry.run}` };
  if (present.size !== entry.size) return { ok: false, line: `${file} is ${present.size < 0 ? "not a file" : `${present.size} bytes`}; ${indexFile} records ${entry.size} bytes: not the film that was recorded` };
  const hash = present.sha256();
  if (hash !== entry.sha256) return { ok: false, line: `${file} has hash ${hash.slice(0, 8)}; ${indexFile} records ${entry.sha256.slice(0, 8)}: not the film that was recorded` };
  return { ok: true, line: `${file}: ${Math.round(present.size / 1024)} KB, hash ${hash.slice(0, 8)} as recorded, cut from run ${entry.run}` };
}

const outcomeFields = (story: string): string[] => {
  try {
    const fields = JSON.parse(readFileSync(join(ROOT, OUTCOMES_FILE), "utf8")).stories?.[story]?.fields;
    return Array.isArray(fields) ? fields : [];
  } catch {
    return [];
  }
};
/** Key order does not make two outcomes differ. */
const canonical = (value: any): string => JSON.stringify(value, (_key, item) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item));

function sameOutcome(check: Check): CheckResult {
  const fields = outcomeFields(check.story);
  if (fields.length === 0) return fail(`${OUTCOMES_FILE} lists no outcome fields for ${check.story}`);
  if (!git(["ls-files", "--", OUTCOMES_FILE]).stdout.trim() || git(["status", "--porcelain", "--", OUTCOMES_FILE]).stdout.trim()) return fail(`${OUTCOMES_FILE} is not committed as it stands`);
  const outcomes: any[] = [];
  for (const path of [check.a, check.b]) {
    if (!existsSync(join(ROOT, path))) return fail(`no report ${path}`);
    let report: any;
    try {
      report = JSON.parse(readFileSync(join(ROOT, path), "utf8"));
    } catch {
      return fail(`${path} is not JSON`);
    }
    if (!report.outcome || typeof report.outcome !== "object") return fail(`${path} records no outcome`);
    const missing = fields.filter(field => report.outcome[field] === undefined || report.outcome[field] === null);
    if (missing.length) return fail(`${path}: its outcome lacks ${missing.join(", ")}`);
    outcomes.push(report.outcome);
  }
  const differs = fields.filter(field => canonical(outcomes[0][field]) !== canonical(outcomes[1][field]));
  if (differs.length) return fail(`${check.story}: the two doors differ on ${differs.map(field => `${field} (${canonical(outcomes[0][field]).slice(0, 40)} against ${canonical(outcomes[1][field]).slice(0, 40)})`).join(", ")}`);
  return pass(`${check.story}: both doors record the same ${fields.join(", ")}`);
}

function command(check: Check, context: Context): CheckResult & { output?: string } {
  if (context.fast) return { result: "skipped", why: "not re-run in fast mode" };
  const problem = readOnlyProblem(check.run);
  if (problem) return fail(`refused: command ${problem}`);
  const done = spawnSync("sh", ["-c", check.run], { cwd: ROOT, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  const expected = check.expectExit ?? 0;
  const out = (done.stdout ?? "").trim();
  if (done.status !== expected) return fail(`\`${check.run}\` exited ${done.status ?? done.signal}, expected ${expected}${out ? `: ${out}` : ""}`);
  if (check.expectStdoutEmpty && out) return fail(`\`${check.run}\` printed ${out.split("\n").length} line(s), expected none: ${out}`);
  return pass(`\`${check.run}\` exited ${expected}${check.expectStdoutEmpty ? " and printed nothing" : ""}`);
}

export function runCheck(check: Check, context: Context): CheckResult {
  switch (check.kind) {
    case "file-exists":
      return fileExists(check);
    case "grep-absent":
    case "grep-present":
      return grep(check);
    case "test-passes":
      return testPasses(check, context);
    case "report-green":
      return reportGreen(check, context);
    case "scoreboard":
      return scoreboard(check, context);
    case "command":
      return command(check, context);
    case "coordinator-decision": {
      const line = decisionLine(check.id);
      return line.ok ? pass(line.why) : fail(line.why);
    }
    case "review-verdict":
      return reviewVerdict(check);
    case "film":
      return film(check);
    case "same-outcome":
      return sameOutcome(check);
    case "not-checkable":
      return { result: "uncheckable", why: oneLine(check.why) };
    case "row-verified": {
      const states = list<string>(check.rows).map(id => ({ id, status: context.statusOf(id) }));
      const red = states.find(state => state.status === "failing" || state.status === "not checkable" || state.status === "superseded" || state.status === "withdrawn");
      if (red) return fail(`row ${red.id} is ${red.status}`);
      if (states.some(state => state.status === "not re-run")) return { result: "skipped", why: "depends on rows not re-run in fast mode" };
      return pass(`${states.map(state => state.id).join(", ")} verified`);
    }
    default:
      return fail(`unknown kind ${check.kind}`);
  }
}

/** A row's status, from its checks' results and nothing else. */
export function statusFrom(results: CheckResult[]): Status {
  if (results.some(result => result.result === "fail")) return "failing";
  if (results.some(result => result.result === "uncheckable")) return "not checkable";
  if (results.some(result => result.result === "skipped")) return "not re-run";
  return results.length ? "verified" : "failing";
}

export async function evaluate(ledger: Ledger, options: { fast: boolean; only?: string[]; now?: Date }): Promise<Record<string, RowResult>> {
  const rows = new Map(ledger.rows.map(row => [row.id, row]));
  // A row asked for brings the rows it depends on.
  const wanted = new Set<string>();
  const want = (id: string) => {
    const row = rows.get(id);
    if (!row || wanted.has(id)) return;
    wanted.add(id);
    for (const check of row.checks) if (check.kind === "row-verified") for (const other of check.rows) want(other);
  };
  for (const id of options.only ?? rows.keys()) want(id);
  if (!options.fast) await runTestFiles([...wanted].filter(id => !retired(rows.get(id)!)).flatMap(id => rows.get(id)!.checks));

  const done: Record<string, RowResult> = {};
  const running = new Set<string>();
  const context: Context = {
    fast: options.fast,
    now: options.now ?? new Date(),
    statusOf: id => (running.has(id) ? "failing" : run(id).status),
  };
  function run(id: string): RowResult {
    if (done[id]) return done[id]!;
    const row = rows.get(id)!;
    if (retired(row)) return (done[id] = { status: isSuperseded(row) ? "superseded" : "withdrawn", checks: [] });
    running.add(id);
    const checks = row.checks.map(check => runCheck(check, context));
    running.delete(id);
    return (done[id] = { status: statusFrom(checks), checks });
  }
  for (const id of wanted) run(id);
  return done;
}

// ---- words for a check ---------------------------------------------------------------------------------------------------

export function describe(check: Check): string {
  const quoted = (value: any): string => list<any>(value).map(item => (typeof item === "string" ? `/${item}/` : `/${item.pattern}/ ×${item.min ?? 1}`)).join(", ");
  const parts: string[] = [];
  switch (check.kind) {
    case "file-exists":
      parts.push(`\`${check.path}\` exists${check.committed === false || check.path.startsWith("~/") ? "" : " and is committed"}`);
      if (check.mustContain) parts.push(`contains ${quoted(check.mustContain)}`);
      if (check.mustNotContain) parts.push(`does not contain ${quoted(check.mustNotContain)}`);
      if (check.rows) parts.push(`every table row under /${check.rows.section}/ matches /${check.rows.everyRowMatches}/`);
      break;
    case "grep-absent":
      parts.push(`/${check.pattern}/ occurs nowhere in ${list<string>(check.paths).map(path => `\`${path}\``).join(", ")}`);
      break;
    case "grep-present":
      parts.push(`/${check.pattern}/ occurs in ${check.every ? "every file of " : ""}${list<string>(check.paths).map(path => `\`${path}\``).join(", ")}`);
      break;
    case "test-passes":
      parts.push(`${check.name ? `a test named /${check.name}/ exists and passes` : "every test passes"} in ${check.file ? list<string>(check.file).map(file => `\`${file}\``).join(", ") : "the files of `npm test`"}`);
      break;
    case "report-green":
      parts.push(check.counts === false ? `\`${check.path}\` exists` : `\`${check.path}\`: ${check.passField ?? "passed"} = ${check.totalField ?? "total"}${check.minTotal ? `, at least ${check.minTotal} checks` : ""}`);
      if (check.newerThan) parts.push(`ran after ${check.newerThan}`);
      if (check.maxAgeHours) parts.push(`no older than ${check.maxAgeHours} h`);
      if (check.commit) parts.push(`its recorded ${check.commit.repo === "monorepo" ? "monorepo " : ""}commit is HEAD or an ancestor`);
      if (check.noChangesSince) parts.push(`nothing under ${list<string>(check.noChangesSince).join(", ")} changed since that commit`);
      for (const field of list<any>(check.fields)) parts.push(`${field.path} ${field.equals !== undefined ? `= ${JSON.stringify(field.equals)}` : field.matches !== undefined ? `matches /${field.matches}/` : [field.min !== undefined ? `≥ ${field.min}` : "", field.max !== undefined ? `≤ ${field.max}` : ""].filter(Boolean).join(" and ")}`);
      if (check.checksNamed) parts.push(`with passing checks named ${quoted(check.checksNamed)}`);
      break;
    case "scoreboard": {
      const who = check.jobs ? check.jobs.join(", ") : (check.job ?? "every job");
      if (check.shape === "threads") {
        parts.push(`\`${check.file}\`: ${who} each have a real-thread round with a wall time and the story's counts stated`);
        if (check.newerThan) parts.push(`run after ${check.newerThan}`);
        for (const [key, min] of Object.entries(check.minCounts ?? {})) parts.push(`counts.${key} ≥ ${min}`);
        break;
      }
      parts.push(`\`${check.file ?? "test/reports/bench-boards.json"}\`: ${who}, ${check.tool ? `steps by a tool /${check.tool}/` : check.pole ? `pole "${check.pole}"` : check.measure ? `measure ${check.measure}` : "the headline measure"}, latest round`);
      parts.push(`≥ ${check.minRuns ?? 3} runs, all green, each on a commit that is HEAD or an ancestor`);
      if (check.newerThan) parts.push(`run after ${check.newerThan}`);
      if (check.latestMsMax !== undefined) parts.push(`median ≤ ${check.latestMsMax} ms`);
      if (check.residualMsMax !== undefined) parts.push(`median residual ≤ ${check.residualMsMax} ms`);
      if (check.maxExecsPerCall !== undefined) parts.push(`≤ ${check.maxExecsPerCall} exec per call`);
      if (check.withoutPreDeploy) parts.push("counting only the calls whose record says no pre-deploy ran (step.preDeploy false); a call that does not say fails the check");
      if (check.unlessFloorProven) parts.push(`or within ${check.unlessFloorProven.tolerancePct}% or ${check.unlessFloorProven.toleranceMs} ms (whichever is larger) of a measured floor recorded in \`${FLOORS_FILE}\` with its evidence report, commit, and who measured it and when`);
      break;
    }
    case "command":
      parts.push(`\`${check.run}\` exits ${check.expectExit ?? 0}${check.expectStdoutEmpty ? " and prints nothing" : ""}`);
      break;
    case "review-verdict":
      parts.push(`\`${check.path}\` is committed; its last dated verdict line says 0 open blocker and 0 open major; \`${check.subject}\` has not changed since that line's commit`);
      break;
    case "same-outcome":
      parts.push(`${check.story}: \`${check.a}\` and \`${check.b}\` each record an \`outcome\`, equal on ${outcomeFields(check.story).map(field => `\`${field}\``).join(", ") || "(no fields listed)"} (\`${OUTCOMES_FILE}\`, committed)`);
      break;
    case "film":
      parts.push(`\`${check.index ?? "docs/video/films.json"}\` (committed) records \`${check.path}\` with its sha256 and size, and names \`${check.report}\` and its run as what the film was cut from; the film itself is not in git, and where it is present its bytes are the recorded ones`);
      break;
    case "not-checkable":
      parts.push(check.why);
      break;
    case "coordinator-decision":
      parts.push(`a dated line \`- YYYY-MM-DD ${check.id}: <decision>. Reason: <why>.\` in \`${DECISIONS_FILE}\`, committed`);
      break;
    case "row-verified":
      parts.push(`row(s) ${list<string>(check.rows).join(", ")} verified`);
      break;
  }
  return `${check.kind}: ${parts.join("; ")}${check.note ? ` (${check.note})` : ""}`;
}

// ---- docs/LEDGER.md --------------------------------------------------------------------------------------------------------

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
const MARK: Record<Result, string> = { pass: "PASS", fail: "FAIL", skipped: "NOT RE-RUN", uncheckable: "NOT CHECKABLE" };
const RUN_OPEN = "<!-- ledger-run (written by the runner; test/ledger.test.ts renders this file again from it and from docs/ledger.json)";

export function firstFailing(row: Row, result: RowResult): { index: number; check: Check; why: string } | undefined {
  const index = result.checks.findIndex(check => check.result === (result.status === "not checkable" ? "uncheckable" : "fail"));
  return index < 0 ? undefined : { index, check: row.checks[index]!, why: result.checks[index]!.why };
}

export function statusCell(row: Row, result: RowResult | undefined, run: Run): string {
  if (retired(row)) return retired(row)!;
  if (!result) return "**failing**: not run";
  const first = firstFailing(row, result);
  if (result.status === "verified") return `**verified** at \`${run.commit}\`, ${run.at}`;
  if (result.status === "not checkable") return `**not checkable**: ${first?.why ?? ""}`;
  return `**${result.status}**: ${row.id}.${(first?.index ?? 0) + 1} ${first?.check.kind ?? ""}: ${first?.why ?? ""}`;
}

export function totals(ledger: Ledger, run: Run): { section: Section; rows: number; verified: number; failing: number; uncheckable: number; superseded: number; withdrawn: number }[] {
  return ledger.sections.map(section => {
    const rows = ledger.rows.filter(row => row.section === section.id);
    const count = (status: Status) => rows.filter(row => (isSuperseded(row) ? "superseded" : row.withdrawn ? "withdrawn" : (run.rows[row.id]?.status ?? "failing")) === status).length;
    return { section, rows: rows.length, verified: count("verified"), failing: count("failing") + count("not re-run"), uncheckable: count("not checkable"), superseded: count("superseded"), withdrawn: count("withdrawn") };
  });
}

export function render(ledger: Ledger, run: Run): string {
  const out: string[] = [];
  const sum = totals(ledger, run);
  const all = (key: "rows" | "verified" | "failing" | "uncheckable" | "superseded" | "withdrawn") => sum.reduce((total, item) => total + item[key], 0);
  out.push("<!-- GENERATED by `npm run ledger` from docs/ledger.json and the results of its checks. DO NOT EDIT: `npm test` fails if this file is not what the generator writes. -->");
  out.push(`# ${ledger.title}`, "", ledger.intro, "");
  out.push("**This file is generated. Do not edit it.** The rows and their checks are in `docs/ledger.json`; the status of every row is");
  out.push("what its checks returned when they were last run. Nobody types a status.", "");
  out.push("- See the truth now: `npm run ledger` (runs every check, prints the table, rewrites this file, exits non-zero while any row is failing).");
  out.push("- One row, with each check and its output: `npm run ledger -- --row A8`.");
  out.push(`- This file: commit \`${run.commit}\` on \`${run.branch}\`${run.dirty ? ` with ${run.dirty} uncommitted file(s) in the tree` : ", clean tree"}, run at ${run.at}.`);
  out.push("- History: `docs/ledger-log.jsonl` gets a line (time, commit, row, result) whenever a row's result or its checks change, so it shows when each row first went green and every time it went red again.");
  out.push(`- Nothing waits on the owner. Questions that were once his (section E) are decided by the coordinator and recorded, dated and with the reason, in \`${DECISIONS_FILE}\`. A row there is verified when its decision is recorded and committed; that is a record of what was decided, not the owner's agreement.`);
  out.push("- A row a later directive takes back is marked withdrawn, with the date and the directive. It stays in this file, its checks stop running, and it is counted on its own: never as verified, never as failing.");
  out.push("- A row can be split or replaced without losing its id: the old row stays, marked superseded by the row or rows that replace it, and its checks stop running.");
  out.push("- A row cannot be removed: `docs/ledger.rows.lock` lists every id ever created, `npm test` fails if an id that was ever in it (in any commit) is missing from `docs/ledger.json`. A row that was wrong stays, marked superseded by the row that replaces it.");
  out.push("- A check cannot be weakened quietly: checks live only in `docs/ledger.json` (and the outcome fields two doors are compared on, in `docs/ledger-outcomes.json`, which are printed with the check below), so weakening one is a diff to those files (`git log -p docs/ledger.json docs/ledger-outcomes.json`), and the log records the change against the row.");
  out.push("- `npm test` (`test/ledger.test.ts`) fails if this file differs from what the generator writes, or if a row shown verified here has a check that fails now. Tests and commands are not re-run by `npm test`; `npm run ledger` runs them.", "");
  out.push("| Section | Rows | Verified | Failing | Not checkable | Superseded | Withdrawn |", "|---|---|---|---|---|---|---|");
  for (const item of sum) out.push(`| ${item.section.id}. ${cell(item.section.title)} | ${item.rows} | ${item.verified} | ${item.failing} | ${item.uncheckable} | ${item.superseded} | ${item.withdrawn} |`);
  out.push(`| **All** | ${all("rows")} | ${all("verified")} | ${all("failing")} | ${all("uncheckable")} | ${all("superseded")} | ${all("withdrawn")} |`, "");
  out.push("Numbers in the checks that we chose ourselves, because nobody stated them. Each is a line in `docs/ledger.json`; changing one is a diff there.", "");
  for (const threshold of ledger.thresholds ?? []) out.push(`- ${threshold}`);
  out.push("");
  out.push("## Rules", "");
  for (const rule of ledger.rules) out.push(`- ${rule}`);
  out.push("");
  out.push("Status: `verified` (every check passed; with the commit and time of the run), `failing` (with the first check that failed and why), `not checkable` (nothing in the repository can show it; never green, and not counted as failing), `superseded by …` and `withdrawn …` (kept, checks no longer run).", "");

  for (const section of ledger.sections) {
    const rows = ledger.rows.filter(row => row.section === section.id);
    const evidence = rows.some(row => row.evidence);
    out.push(`## ${section.id}. ${section.title}`, "");
    out.push(evidence ? `| # | ${section.heading} | Evidence required | Status |` : `| # | ${section.heading} | Status |`, evidence ? "|---|---|---|---|" : "|---|---|---|");
    for (const row of rows) out.push(`| ${row.id} | ${cell(row.statement)} |${evidence ? ` ${cell(row.evidence ?? "")} |` : ""} ${cell(statusCell(row, run.rows[row.id], run))} |`);
    out.push("", `### ${section.id}: the checks`, "");
    for (const row of rows) {
      out.push(`- **${row.id}**${retired(row) ? ` (${retired(row)}; its checks are no longer run)` : ""}`);
      row.checks.forEach((check, index) => {
        const result = run.rows[row.id]?.checks[index];
        out.push(`  - \`${row.id}.${index + 1}\` ${retired(row) ? "" : `**${result ? MARK[result.result] : "NOT RUN"}** `}${describe(check)}${result && result.result !== "pass" ? `<br>→ ${result.why}` : ""}`);
      });
    }
    out.push("");
  }
  out.push("## Verification log", "", "`docs/ledger-log.jsonl`, appended by the runner. One line per change of a row's result or of its checks.", "");
  out.push(RUN_OPEN, JSON.stringify(run).replace(/</g, "\\u003c").replace(/>/g, "\\u003e"), "-->", "");
  return out.join("\n");
}

/** The run a generated LEDGER.md carries. */
export function embeddedRun(markdown: string): Run | undefined {
  const start = markdown.indexOf(RUN_OPEN);
  if (start < 0) return undefined;
  const body = markdown.slice(start + RUN_OPEN.length).split("\n")[1];
  try {
    return JSON.parse(body ?? "");
  } catch {
    return undefined;
  }
}

/** What identifies a row's definition: if this changes, the row's checks or wording changed. */
export function definitionOf(row: Row): string {
  const text = JSON.stringify(row);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}
