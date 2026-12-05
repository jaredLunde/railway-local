import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Shared pieces of the proof ladder: the shape of test/reports/ladder.json,
// the parsers that turn a suite's own output into checks, and the runner that
// captures a PASS/FAIL-printing command into a log.

export const REPO = join(import.meta.dirname, "..", "..");
export const REPORTS = join(REPO, "test", "reports");
export const TRACKER = join(REPO, "docs", "ubersandbox-scope.md");

export type Status = "proven" | "partial" | "failed" | "not-run" | "not-built";

export interface Check {
  group: string;
  name: string;
  ok: boolean;
  detail: string;
}

/** What one suite produced, the last time it ran (or was ingested). */
export interface SuiteResult {
  id: string;
  title: string;
  /** Where the suite's code lives; a suite whose file is missing is not-built. */
  suiteFile: string;
  status: Exclude<Status, "partial">;
  /** "executed" by this ladder run, "ingested" from an earlier report, or "none". */
  mode: "executed" | "ingested" | "none";
  /** Who ran the suite that left this report: the ladder (it kept a log of the run), or someone running the suite directly. */
  via: "ladder" | "direct" | "";
  reason: string;
  command: string;
  cwd: string;
  /** Report or log this result was read from, relative to the repo. */
  report: string;
  ranAt: string;
  durationMs: number | null;
  attempts: number;
  checks: Check[];
  screenshots: string[];
}

export const rel = (path: string) => (path.startsWith(`${REPO}/`) ? path.slice(REPO.length + 1) : path);

export const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** Nothing that looks like a credential is ever printed or stored. */
export function scrub(text: string): string {
  return text
    .replace(/(RAILDEV_VALIDATION_USER_EMAIL=)\S+/g, "$1<dev user>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, "$1<redacted>")
    .replace(/((?:RAILWAY|RLOCAL_RAILDEV|RAILDEV)[A-Z_]*TOKEN[A-Z_]*\s*[=:]\s*)["']?[^\s"']+/g, "$1<redacted>")
    .replace(/\b(rw_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "<redacted>");
}

// ---- tracker -------------------------------------------------------------

export interface TrackerRung {
  id: number;
  label: string;
  claim: string;
  trackerStatus: string;
  trackerEvidence: string;
}

/** Splits one Markdown table row into cells; a pipe inside `code` or escaped stays. */
export function cells(row: string): string[] {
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
      continue;
    }
    if (char === "|" && !inCode) {
      out.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current.trim());
  return out;
}

/** The text of a section: from its heading line to the next heading of the same or a higher level. */
export function section(markdown: string, heading: RegExp): string {
  const lines = markdown.split("\n");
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

/** The rungs as the tracker states them: the claim is never retyped here. */
export function trackerRungs(): TrackerRung[] {
  const text = section(readFileSync(TRACKER, "utf8"), /proof ladder/i);
  const rungs: TrackerRung[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("|")) continue;
    const [label = "", claim = "", status = "", evidence = ""] = cells(line);
    const id = /^(\d+)/.exec(label);
    if (!id) continue;
    rungs.push({ id: Number(id[1]), label, claim, trackerStatus: status, trackerEvidence: evidence });
  }
  return rungs;
}

// ---- parsers ---------------------------------------------------------------

/** rlocal's own `Report` shape (test/harness/lib.ts): { startedAt, finishedAt, checks: [{suite,name,ok,detail}] }. */
export function fromHarnessReport(json: any): Pick<SuiteResult, "checks" | "ranAt" | "durationMs" | "screenshots"> {
  const checks: Check[] = (json.checks ?? []).map((check: any) => ({ group: String(check.suite ?? ""), name: String(check.name), ok: check.ok === true, detail: String(check.detail ?? "") }));
  const started = Date.parse(json.startedAt);
  const finished = Date.parse(json.finishedAt);
  return { checks, ranAt: json.finishedAt ?? json.startedAt ?? "", durationMs: Number.isFinite(started) && Number.isFinite(finished) ? finished - started : null, screenshots: [] };
}

/** The T3 harness shape (test/t3/uber.ts): { startedAt, durationMs, checks: [{name,result,detail}], screenshots }. */
export function fromT3Report(json: any): Pick<SuiteResult, "checks" | "ranAt" | "durationMs" | "screenshots"> {
  const checks: Check[] = (json.checks ?? []).map((check: any) => {
    const name = String(check.name);
    const colon = /^([a-z0-9 -]{2,24}): /.exec(name);
    return { group: colon ? colon[1]! : "setup", name, ok: check.result === "PASS" || check.ok === true, detail: String(check.detail ?? "") };
  });
  const durationMs = typeof json.durationMs === "number" ? json.durationMs : typeof json.seconds === "number" ? json.seconds * 1000 : null;
  return { checks, ranAt: json.startedAt ?? "", durationMs, screenshots: Array.isArray(json.screenshots) ? json.screenshots.map(String) : [] };
}

export interface ParsedLog {
  checks: Check[];
  /** The suite printed its own closing verdict ("ALL PASS", "OK: 12 checks passed", "N FAILED"). */
  verdict: "pass" | "fail" | "none";
  header: Record<string, string>;
  footer: Record<string, string>;
  /** The last line that reads like an uncaught error, for a suite that died without a verdict. */
  lastError: string;
}

const LADDER_LINE = /^# ladder (begin|end)\b(.*)$/;

/**
 * PASS/FAIL lines, as the monorepo validators and the Go e2e print them:
 *   "--- (1) sandbox with two forked volumes ---" / "==> boot factory VM 1"   a group
 *   "PASS  message" / "    PASS message" / "FAIL  message"                    a check
 * Only the last attempt in the file counts (a retry appends a new `# ladder begin`).
 */
export function parseLog(text: string): ParsedLog {
  const all = stripAnsi(text).split("\n");
  let from = 0;
  all.forEach((line, index) => {
    if (/^# ladder begin\b/.test(line)) from = index;
  });
  const lines = all.slice(from);
  const pairs = (rest: string) => Object.fromEntries([...rest.matchAll(/(\w+)=("[^"]*"|\S+)/g)].map(match => [match[1]!, match[2]!.replace(/^"|"$/g, "")]));
  const parsed: ParsedLog = { checks: [], verdict: "none", header: {}, footer: {}, lastError: "" };
  let group = "";
  for (const raw of lines) {
    const marker = LADDER_LINE.exec(raw);
    if (marker) {
      if (marker[1] === "begin") parsed.header = pairs(marker[2]!);
      else parsed.footer = pairs(marker[2]!);
      continue;
    }
    const line = raw.replace(/\s+$/, "");
    const heading = /^\s*(?:--- (.+?) ---|==> (.+))$/.exec(line);
    if (heading) {
      group = (heading[1] ?? heading[2])!.trim();
      continue;
    }
    const check = /^\s*(PASS|FAIL)\s+(\S.*)$/.exec(line);
    if (check) {
      const [name, detail] = splitDetail(check[2]!);
      parsed.checks.push({ group, name, ok: check[1] === "PASS", detail });
      continue;
    }
    const cleanup = /^\s*CLEANUP FAILED: (.*)$/.exec(line);
    if (cleanup) {
      parsed.checks.push({ group, name: "cleanup", ok: false, detail: cleanup[1]! });
      continue;
    }
    if (/^\s*(?:[A-Za-z]*Error\b.*|panic: .*|# ladder: (?:timed out|could not start).*)$/.test(line)) parsed.lastError = line.trim().replace(/^# ladder: /, "");
    if (/^\s*ALL PASS\s*$/.test(line) || /^OK: \d+ checks passed/.test(line)) parsed.verdict = "pass";
    if (/^\s*\d+ FAILED\s*$/.test(line)) parsed.verdict = "fail";
  }
  if (parsed.checks.some(check => !check.ok)) parsed.verdict = "fail";
  return parsed;
}

/** "boots to RUNNING (us-west1)" -> ["boots to RUNNING", "us-west1"]: the validators put the observed value in a trailing parenthesis. */
function splitDetail(message: string): [string, string] {
  const colon = /^(after \d+ passed checks): (.*)$/.exec(message);
  if (colon) return [`the scenario ran to the end (${colon[1]})`, colon[2]!];
  const match = /^(.*\S)\s+\(([^()]*(?:\([^()]*\)[^()]*)*)\)$/.exec(message);
  if (match && match[1]!.length > 12) return [match[1]!, match[2]!];
  return [message, ""];
}

// ---- running a command into a log -------------------------------------------

export interface Captured {
  exit: number;
  ms: number;
  text: string;
}

/** Runs a command, streams a dimmed copy to this terminal, and returns everything it printed (scrubbed). */
export function capture(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs: number; quiet?: boolean }): Promise<Captured> {
  return new Promise(resolve => {
    const started = performance.now();
    let text = "";
    let pending = "";
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      text += `\n# ladder: timed out after ${Math.round(options.timeoutMs / 1000)}s, killed\n`;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, options.timeoutMs);
    const onData = (chunk: Buffer) => {
      const piece = scrub(stripAnsi(String(chunk)));
      text += piece;
      if (options.quiet) return;
      pending += piece;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) console.log(`      │ ${line}`);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("error", error => {
      text += `\n# ladder: could not start ${command}: ${error.message}\n`;
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (pending && !options.quiet) console.log(`      │ ${pending}`);
      resolve({ exit: code ?? 1, ms: performance.now() - started, text });
    });
  });
}

export function readJson(file: string): any | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export const mtime = (file: string) => (existsSync(file) ? statSync(file).mtime.toISOString() : "");

export function writeJson(file: string, body: unknown): void {
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${ms < 10_000 ? (ms / 1000).toFixed(1) : seconds} s`;
  return `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
}
