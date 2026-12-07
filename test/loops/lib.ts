// Shared mechanics of the dev-loop harnesses (test/loops/iterate.ts, build.ts):
// a real T3 Code thread, in an isolated `t3 serve`, on a COPY of launchpad/ that
// is its own git repository, with the Railway MCP server (mcp/server.ts) aimed
// at the real app's production fixture on raildev.
//
// The T3 mechanics are those of test/t3/sandbox.ts and test/story/t3.ts (isolated
// --base-dir, CLAUDE_CODE_MCP_STARTUP_WAIT_MS, server key `railway-dev`, the deny
// rules that keep a thread off the owner's Railway CLI and off the web). Nothing
// here edits those files; the browser driver is imported from test/t3/cdp.ts and
// the dashboard sign-in from test/sidecar/lib.mjs.
//
// Three sources of truth, kept apart by every check's prefix:
//   transcript  what T3 recorded the agent calling and being told
//   frame       the DOM of the MCP app frames in T3's UI (what a person saw)
//   sandbox     the sandbox itself, asked by the harness (exec, HTTPS from this Mac, its own state feed)
//   sidecar     the dashboard's panel for that sandbox, as a signed-in dev user
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { destroySandbox, liveSandboxes, mintToken, serviceVariables } from "../../src/raildev.ts";
import { execIn, useTarget } from "../../src/sandbox.ts";
import type { Saved } from "../../src/sandbox.ts";
import { Browser, findChrome, waitFor } from "../t3/cdp.ts";

export const HERE = import.meta.dirname;
export const REPO = join(HERE, "..", "..");
export const SHOTS = join(REPO, "docs", "shots");
export const REPORTS = join(REPO, "test", "reports");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
// Not "railway": the owner's user-level server (`railway mcp`, production) has that name.
export const SERVER_NAME = "railway-dev";
// No instance name: a sandbox board starts as a person's checkout does, so a second start finds the checkout's automatic
// template (coordinator ruling, 2026-12-07). The copy's IaC file names its project "launchpad", which is also the name of
// a Compose project the owner runs on this machine: these loops ask for a sandbox and never start anything locally; the
// one board that runs on local Docker (test/harness/no-iac-t3.ts) has its own instance and refuses any other slug.
// An earlier thread overwrote the owner's Railway CLI login. No rule here names an MCP tool: T3 refuses every
// app-to-server call while any deny rule could cover one, which stops the views refreshing.
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
const FIXTURE = join(REPO, "test", "fixtures", "raildev-launchpad-app.json");
const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-launchpad-app.ts");

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export { waitFor };

// ---- the run: checks, notes, numbers, the report --------------------------------------

export interface Run {
  suite: string;
  model: string;
  keep: boolean;
  startedAt: Date;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  observations: Record<string, unknown>;
  timings: Record<string, number>;
  numbers: Record<string, unknown>;
  screenshots: string[];
  secrets: string[];
  check(name: string, ok: boolean, detail?: string): boolean;
  note(name: string, value: unknown): void;
  redact(text: string): string;
  oneLine(text: string, max?: number): string;
  finish(extra: Record<string, unknown>, crashed?: string): never;
}

export function option(name: string, fallback: string): string {
  const args = process.argv.slice(2);
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
}

export function newRun(suite: string): Run {
  // Which code runs, read when the run starts (a report committed while a later run is in flight moves HEAD): this checkout's
  // commit, in full as the ledger reads it (test/ledger/lib.ts report-green `commit`), and whether src/, mcp/ and bin/ here are exactly that commit's.
  const rev = (...args: string[]) => spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).stdout.trim();
  const ranOn = { commit: rev("rev-parse", "HEAD"), head: rev("rev-parse", "HEAD"), productIsThatCommit: rev("status", "--porcelain", "--", "src", "mcp", "bin") === "", productLastChangedIn: rev("log", "-1", "--format=%h", "--", "src", "mcp", "bin") };
  const run: Run = {
    suite,
    model: option("--model", "claude-sonnet-5-5"),
    keep: process.argv.includes("--keep"),
    startedAt: new Date(),
    checks: [],
    observations: {},
    timings: {},
    numbers: {},
    screenshots: [],
    secrets: [],
    check(name, ok, detail = "") {
      run.checks.push({ name, ok, detail: run.redact(detail) });
      console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(86)}  ${run.oneLine(detail, 260)}`);
      return ok;
    },
    note(name, value) {
      run.observations[name] = typeof value === "string" ? run.redact(value) : value;
      console.log(`INFO  ${name.padEnd(86)}  ${run.oneLine(typeof value === "string" ? value : JSON.stringify(value), 300)}`);
    },
    redact(text) {
      let out = String(text).replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>").replace(/\/api\/assets\/[^/\s"]+/g, "/api/assets/<signed>");
      for (const value of run.secrets.filter(Boolean)) out = out.replaceAll(value, "<secret>");
      return out;
    },
    oneLine(text, max = 200) {
      return run.redact(String(text)).replace(/\s+/g, " ").trim().slice(0, max);
    },
    finish(extra, crashed) {
      const failed = run.checks.filter(entry => !entry.ok);
      const durationMs = Date.now() - run.startedAt.getTime();
      const result = failed.length === 0 && !crashed ? "PASS" : "FAIL";
      const { commit, ...code } = ranOn;
      mkdirSync(REPORTS, { recursive: true });
      const report = join(REPORTS, `${suite}.json`);
      writeFileSync(
        report,
        `${JSON.stringify({ suite, startedAt: run.startedAt.toISOString(), durationMs, result, passed: run.checks.length - failed.length, total: run.checks.length, commit, code, ...(crashed ? { crashed: run.oneLine(crashed, 600) } : {}), model: run.model, target: "raildev sandbox, in the real app's production fixture environment (test/fixtures/raildev-launchpad-app.json)", ...extra, timings: run.timings, numbers: run.numbers, checks: run.checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })), observations: run.observations, screenshots: run.screenshots }, null, 2)}\n`,
      );
      console.log(`\n${result}  ${run.checks.length - failed.length}/${run.checks.length} checks passed in ${(durationMs / 1000).toFixed(0)}s  (report: ${relative(REPO, report)})`);
      process.exit(result === "PASS" ? 0 : 1);
    },
  };
  return run;
}

// ---- small tools --------------------------------------------------------------------------

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** curl, not fetch: the certificate is signed by raildev's local CA, which the system trust store has and Node's bundled roots do not. */
export function httpsGet(url: string, seconds = 20): { status: number; body: string; tls: string; ip: string; ms: number } {
  const began = Date.now();
  const ran = spawnSync("curl", ["-s", "-m", String(seconds), "-w", "\n%{http_code} %{ssl_verify_result} %{remote_ip}", url], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const lines = (ran.stdout ?? "").split("\n");
  const [status = "0", tls = "?", ip = ""] = (lines.pop() ?? "").split(" ");
  return { status: Number(status), body: lines.join("\n"), tls, ip, ms: Date.now() - began };
}
/** The same, without blocking the event loop (the harness polls several things at once). */
export function httpsGetAsync(url: string, seconds = 15): Promise<{ status: number; body: string; tls: string }> {
  return new Promise(resolve => {
    const child = spawn("curl", ["-s", "-m", String(seconds), "-w", "\n%{http_code} %{ssl_verify_result}", url], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", chunk => (out += chunk));
    child.on("error", () => resolve({ status: 0, body: "", tls: "?" }));
    child.on("close", () => {
      const lines = out.split("\n");
      const [status = "0", tls = "?"] = (lines.pop() ?? "").split(" ");
      resolve({ status: Number(status), body: lines.join("\n"), tls });
    });
  });
}

export const git = (cwd: string, ...args: string[]): string => {
  const ran = spawnSync("git", ["-C", cwd, "-c", "user.name=Launchpad Dev", "-c", "user.email=dev@example.com", ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  return ran.stdout;
};
/** Paths the working tree changes against HEAD (untracked included), as `git status` lists them; with `since`, against that commit instead (so a commit the agent makes does not hide its edits). */
export function dirty(project: string, since?: string): string[] {
  try {
    const status = git(project, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).map(line => line.slice(3).replace(/^"|"$/g, ""));
    const committed = since ? git(project, "diff", "--name-only", since).split("\n").filter(Boolean) : [];
    return [...new Set([...status, ...committed])].sort();
  } catch {
    return [];
  }
}
export const head = (project: string): string => git(project, "rev-parse", "HEAD").trim();
/** When the newest of those files was last written, in ms since the epoch. */
export function lastWrite(project: string, files: string[]): number {
  let latest = 0;
  for (const file of files) {
    try {
      latest = Math.max(latest, statSync(join(project, file)).mtimeMs);
    } catch {
      // Deleted.
    }
  }
  return latest;
}

// ---- the fixture: read, never changed ----------------------------------------------------------

export interface Fixture {
  projectId: string;
  environmentId: string;
  projectName: string;
  services: Record<string, { id: string; publicDomain: string | null }>;
  volumes: Array<{ service: string; volumeName: string; volumeInstanceId: string; backend: string }>;
  postgres: { serviceId: string; seed: Record<string, { count: number; md5Rows: string }>; checksumSql: Record<string, string> };
}
export const fixture = (): Fixture => JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;

/** The fixture's own verdict on production's data: counts and checksums re-read from the source database. Read-only. */
export function verifySource(): { ok: boolean; detail: string; json: any } {
  const ran = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE_SCRIPT, "verify-source-unchanged"], { cwd: REPO, encoding: "utf8", timeout: 300_000, env: { ...process.env } });
  let json: any;
  try {
    json = JSON.parse(ran.stdout);
  } catch {
    json = undefined;
  }
  const live = json?.live;
  return { ok: ran.status === 0 && json?.unchanged === true, json, detail: `exit ${ran.status}; ${live ? `users ${live.users?.count} (md5 ${String(live.users?.md5Rows).slice(0, 8)}…), posts ${live.posts?.count}, follows ${live.follows?.count}, likes ${live.likes?.count}` : (ran.stderr || ran.stdout || "").trim().split("\n").slice(-2).join(" | ")}` };
}
/** Retried: other agents restart raildev's services tonight, and this read is idempotent. */
export async function verifySourceRetried(): Promise<{ ok: boolean; detail: string; json: any }> {
  let last = verifySource();
  for (let attempt = 1; attempt < 3 && !last.ok && !last.json; attempt += 1) {
    await sleep(20_000);
    last = verifySource();
  }
  return last;
}

// ---- the working tree: a copy of launchpad/ that is its own git repository -----------------------

export interface Copy {
  temp: string;
  base: string;
  project: string;
  trace: string;
}
export function prepareCopy(prefix: string): Copy {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
  const base = join(temp, "base");
  const project = join(temp, "launchpad");
  mkdirSync(base);
  const source = join(REPO, "launchpad");
  cpSync(source, project, { recursive: true, filter: from => !relative(source, from).startsWith(join(".railway", "local")) || relative(source, from) === join(".railway", "local.env") });
  // The IaC file imports the `railway` SDK, which the app finds in the repo's node_modules when it sits inside the repo.
  if (!existsSync(join(project, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(project, "node_modules"));
  // local.env is copied as it is: DEMO_PASSWORD=launchpad, which is also the project's name. The state feed used to blank the
  // project's name because of that (tracker N3, bug 1, fixed in src/state-feed.ts), and this copy once changed the password to
  // get round it. It no longer does: the panel checks below are the proof that the feed names the project.
  // What a real checkout of this app would ignore; the agent's own configuration is not part of the app either.
  writeFileSync(join(project, ".gitignore"), ["node_modules", ".railway/local/", ".railway/local.env", ".mcp.json", ".claude/", "dist/", ""].join("\n"));
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "Launchpad as production runs it");
  return { temp, base, project, trace: join(temp, "mcp-trace.jsonl") };
}

/** The agent's configuration, written after the first commit and ignored by git: the MCP server and what the thread may not touch. */
export function configureAgent(copy: Copy, facts: Fixture): void {
  mkdirSync(join(copy.project, ".claude"), { recursive: true });
  writeFileSync(
    join(copy.project, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RAILWAY_MCP_TRACE: copy.trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`,
  );
  writeFileSync(join(copy.project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)", "Edit", "Write"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
}

// ---- the transcript ---------------------------------------------------------------------------------

export interface Step {
  kind: string;
  tool: string;
  input: any;
  output: string;
  status?: string;
  app?: string;
}
export const inputText = (step: Step): string => (typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {}));

// ---- the app frames in T3's UI ------------------------------------------------------------------------

export interface FrameState {
  id: string; family: string; rendered: string; mode: string; phase: string; source: string; refreshCount: number; stale: string; innerWidth: number; innerHeight: number; inter: string; barState: string; clipped: string[];
  /** The sandbox's row, read opened: `text` is all of it, `volumes` one "name: sentence" per forked volume. */
  sandbox: { id: string; state: string; size: string; region: string; text: string; steps: string; panel: string; volumes: string[] } | null;
  /** One per service row, read opened: `urlText` is the address inside it, `sub` everything the opened row says. */
  rows: Record<string, { state: string; status: string; urlText: string; steps: string; lead: boolean; sub: string }>;
  rowOrder: string[];
  /**
   * What failed, where the view says it: the failing service's own row (opened by itself, the reason and the end of the log
   * inside it), or a row of its own when the failure belongs to no failing row. `what` is the row's name and its one fact,
   * `where` the first thing the view says to try. The service's row carries no stage, so it is read from the row's state as
   * mcp/model.ts derives it (failed: build; unhealthy: healthcheck; anything else: deploy).
   */
  failure: { service: string; stage: string; what: string; why: string; where: string; log: string } | null;
  evidence: Array<{ group: string; ok: boolean; text: string }>;
  /** `verdict` is pass or fail; `verdictText` the header's title sentence; `verdictSub` the sandbox row; `tally` the header's figure ("9 of 9 checks passed"). */
  verdict: string; verdictText: string; verdictSub: string; tally: string;
  /**
   * Evidence rows squeezed into a column: drawn taller than four lines (110 px) AND with fewer than 24 characters to each
   * 20 px line. Height alone is not it: a long sentence wraps past four lines at the frame's full width (seen 2026-12-07,
   * the isolation row that lists ten private addresses, 113 px), and that is a row laid out as a row.
   */
  tallEvidence: string[];
}
// The reader of test/t3/sandbox.ts (commit c07275e), for the views as mcp/app/canvas.html draws them now: `.r[data-row]`
// rows, closed at rest (a name and one fact), with the address in `[data-url] .text` and everything else inside `.r-more`,
// which exists only while the row is open. What a row holds is read with it opened; every row opened here is closed again
// before this returns, so a picture taken afterwards shows the view as a person would find it.
const FRAME_READ = `(() => {
  const body = document.body;
  if (!body || !document.getElementById("frame")) return null;
  const d = body.dataset;
  const text = element => ((element && element.innerText) || "").replace(/\\s+/g, " ").trim();
  const data = (element, key) => (element && element.dataset[key]) || "";
  const openedHere = [];
  for (let n = 0; n < 80; n++) { const closed = [...document.querySelectorAll('.r > .r-line > button.r-main[aria-expanded="false"]')].find(button => !openedHere.includes(button.closest(".r").dataset.row)); if (!closed) break; openedHere.push(closed.closest(".r").dataset.row); closed.click(); }
  const closeAgain = () => { for (const id of openedHere) { const button = document.querySelector('.r[data-row="' + CSS.escape(id) + '"] > .r-line > button.r-main[aria-expanded="true"]'); if (button) button.click(); } if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); };
  const rows = {};
  const rowOrder = [];
  for (const row of document.querySelectorAll(".r[data-node]")) {
    rowOrder.push(row.dataset.node);
    rows[row.dataset.node] = { state: row.dataset.state, status: row.dataset.status || "", urlText: text(row.querySelector("[data-url] .text")).replace(/\\s+/g, ""), steps: [...row.querySelectorAll("[data-step]")].map(step => step.dataset.step + ":" + step.dataset.stepState).join(" "), lead: row.hasAttribute("data-lead"), sub: text(row.querySelector(".r-more")) };
  }
  const box = document.querySelector("[data-sandbox]");
  const sandbox = box ? { id: box.dataset.sandbox, state: box.dataset.sandboxState, size: box.dataset.sandboxSize, region: box.dataset.sandboxRegion, text: text(box), steps: [...box.querySelectorAll("[data-step]")].map(step => text(step).replace(/(…| failed)$/, "") + ":" + step.dataset.stepState).join(" | "), panel: data(box.querySelector("[data-panel]"), "panel"), volumes: [...box.querySelectorAll("[data-sandbox-volume]")].map(element => element.dataset.sandboxVolume + ": " + text(element)) } : null;
  const failureOf = (row, service, stage) => ({ service, stage, what: [text(row.querySelector(".r-name")), text(row.querySelector(".r-fact"))].filter(Boolean).join(": "), why: text(row.querySelector(".r-more .why")), where: text(row.querySelector("[data-try]")), log: ((row.querySelector("[data-log]") || {}).innerText || "").trim() });
  const ownRow = document.querySelector(".r[data-failure]");
  const failingRow = [...document.querySelectorAll(".r[data-node]")].find(row => row.querySelector(".r-more .why"));
  const failure = d.mode !== "failure" ? null
    : failingRow ? failureOf(failingRow, failingRow.dataset.node, failingRow.dataset.state === "failed" ? "build" : failingRow.dataset.state === "unhealthy" ? "healthcheck" : "deploy")
    : ownRow ? failureOf(ownRow, ownRow.dataset.failure || "", ownRow.dataset.failureStage || "") : null;
  const clipped = [...document.querySelectorAll(".r-name, .r-fact, #bar .project, #bar .title")].filter(element => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflow !== "visible").map(element => element.className + ":" + element.textContent.slice(0, 24));
  const verdict = document.querySelector("[data-verdict]");
  // The verdict in words is the header: its title, the sentence in the title's tooltip, and the figure on the right.
  const barTitle = document.querySelector("#bar .title");
  const evidence = [...document.querySelectorAll("[data-evidence]")];
  const read = {
    id: d.first || "", family: d.family || "", rendered: d.rendered || "", mode: d.mode || "", phase: d.phase || "", source: d.source || "", refreshCount: Number(d.refreshCount || 0), stale: d.stale || "",
    innerWidth: window.innerWidth, innerHeight: window.innerHeight, inter: d.inter || "", barState: text(document.querySelector("[data-bar-state]")), clipped,
    sandbox, rows, rowOrder, failure, evidence: evidence.map(entry => ({ group: entry.dataset.evidence, ok: entry.dataset.ok === "true", text: text(entry) })),
    verdict: data(verdict, "verdict"), verdictText: (barTitle && barTitle.getAttribute("title")) || text(barTitle), verdictSub: verdict ? text(box) : "", tally: verdict ? text(document.querySelector("[data-bar-state]")) : "",
    tallEvidence: evidence.map(entry => ({ height: entry.getBoundingClientRect().height, said: text(entry) })).filter(entry => entry.height > 110 && entry.said.length / (entry.height / 20) < 24).map(entry => Math.round(entry.height) + "px for " + entry.said.length + " characters: " + entry.said.slice(0, 90)),
  };
  closeAgain();
  return read;
})()`;

// ---- one isolated T3 Code server, one browser on it ------------------------------------------------------

export interface Session {
  origin: string;
  threadId: string;
  threads: number;
  turns: number;
  shown: any;
  /** Starts a thread with the first prompt and points the browser at it. */
  startThread(prompt: string): boolean;
  send(prompt: string): Promise<boolean>;
  /** Waits for the running turn to end, calling `during` with the frames now mounted, about once a second. */
  settle(label: string, minutes: number, during?: (frames: FrameState[]) => Promise<void>): Promise<{ settled: boolean; seconds: number }>;
  steps(): Step[];
  replies(): string[];
  trace(): any[];
  rawRows(): string;
  readFrames(): Promise<FrameState[]>;
  /** Scrolls the thread until a frame of this family is mounted; undefined when there is none. */
  bringInto(family: string, pick?: (frame: FrameState) => boolean): Promise<FrameState | undefined>;
  /** A picture of the thread as it stands: the bottom of the conversation, or wherever `bringInto` left it. */
  shot(name: string, where?: "bottom" | "here"): Promise<void>;
  /** A picture of the thread with one frame centred. */
  shotOf(family: string, name: string, pick?: (frame: FrameState) => boolean): Promise<FrameState | undefined>;
  /** A real click on the first visible element of T3's own page whose text is exactly this. False when there is none. */
  clickText(text: string): Promise<boolean>;
  consoleErrors(): string[];
  close(): Promise<void>;
}

export async function openSession(run: Run, copy: Copy): Promise<Session | undefined> {
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!run.check("setup: t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return undefined;
  const chrome = findChrome();
  if (!run.check("setup: headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools; set T3_PROOF_CHROME")) return undefined;
  const t3 = (command: string, ...rest: string[]) => {
    const result = spawnSync(T3, [...command.split(" "), "--base-dir", copy.base, ...rest], { cwd: copy.project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  // The MCP server mints its own token from RLOCAL_RAILDEV_ROOT; the harness's is not handed to the thread.
  const { RLOCAL_RAILDEV_TOKEN: _held, RAILDEV_TOKEN: _dash, ...serveEnv } = process.env;
  const server: ChildProcess = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", copy.base, "--no-browser", copy.project], { cwd: copy.project, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...serveEnv, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "8000" } });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  let browser: Browser | undefined;
  const close = async () => {
    await browser?.close().catch(() => {});
    if (server.exitCode !== null || server.pid === undefined) return;
    const exited = new Promise<void>(resolve => server.once("exit", () => resolve()));
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-server.pid!, name);
      } catch {
        // Already gone.
      }
    };
    signal("SIGTERM");
    await Promise.race([exited, sleep(8_000)]);
    if (server.exitCode === null) {
      signal("SIGKILL");
      await exited;
    }
  };
  const ready = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server.exitCode !== null, 200).then(() => server.exitCode === null, () => false);
  if (!run.check("setup: an isolated T3 Code server starts (own --base-dir, CLAUDE_CODE_MCP_STARTUP_WAIT_MS=8000)", ready, ready ? origin : run.oneLine(log.slice(-400), 240))) {
    await close();
    return undefined;
  }
  const added = t3("project add", "--title", "launchpad", copy.project);
  if (!run.check("setup: the project (the copy) is added over the CLI", added.status === 0, run.oneLine(added.stdout + added.stderr, 90))) {
    await close();
    return undefined;
  }
  const pairing = t3("auth pairing create", "--base-url", origin, "--ttl", "5m", "--label", "launchpad", "--json");
  let pairUrl = "";
  try {
    pairUrl = JSON.parse(pairing.stdout).pairUrl ?? "";
  } catch {
    // Reported below.
  }
  let environmentId = "";
  try {
    browser = await Browser.launch(chrome!, { width: 1280, height: 900 });
    await browser.colorScheme("dark");
    await browser.goto(pairUrl);
    await waitFor("pairing", 30_000, async () => browser!.evaluate<boolean>("!location.pathname.startsWith('/pair') && document.body.innerText.includes('launchpad')"));
    environmentId = readFileSync(join(copy.base, "userdata", "environment-id"), "utf8").trim();
  } catch (error) {
    run.check("setup: a headless browser pairs with the T3 server", false, run.oneLine(String(error), 200));
    await close();
    return undefined;
  }
  run.check("setup: a headless browser pairs with the T3 server", true, "t3 auth pairing create");
  mkdirSync(SHOTS, { recursive: true });

  const APP_FRAMES = "[...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))";
  // The thread's own scroll container: found from an app frame when there is one, else the tallest scrollable element.
  const scroller = `(() => { let node = ${APP_FRAMES}[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } let best = document.scrollingElement; for (const element of document.querySelectorAll('*')) { const style = getComputedStyle(element); if (/(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 4 && element.clientHeight > 300 && element.scrollHeight > (best === document.scrollingElement ? 0 : best.scrollHeight)) best = element; } return best; })()`;
  const session: Session = {
    origin,
    threadId: "",
    threads: 0,
    turns: 0,
    shown: undefined,
    startThread(prompt) {
      const start = t3("thread start", "--provider", "claudeAgent", "--model", run.model, "--json", copy.project, prompt);
      let id = "";
      try {
        id = JSON.parse(start.stdout).threadId ?? "";
      } catch {
        id = "";
      }
      if (!id) {
        run.note("thread start failed", run.oneLine(start.stdout + start.stderr, 300));
        return false;
      }
      session.threadId = id;
      session.threads += 1;
      session.turns += 1;
      void browser!.goto(`${origin}/${environmentId}/${encodeURIComponent(id)}`).catch(() => {});
      return true;
    },
    async send(prompt) {
      const before = session.replies().length;
      const sent = t3("thread send", session.threadId, prompt);
      if (sent.status !== 0) {
        run.note("thread send failed", run.oneLine(sent.stdout + sent.stderr, 300));
        return false;
      }
      session.turns += 1;
      await waitFor("the next turn to start", 40_000, async () => {
        const show = t3("thread show", "--json", session.threadId);
        if (show.status !== 0) return undefined;
        const parsed = JSON.parse(show.stdout);
        return parsed.thread.activeRunId !== null || parsed.thread.status === "running" || parsed.messages.filter((message: any) => message.role === "assistant").length > before;
      }, 500).catch(() => undefined);
      return true;
    },
    async settle(label, minutes, during) {
      const began = Date.now();
      const settled = await waitFor(`${label} to finish`, minutes * 60_000, async () => {
        try {
          const now = await session.readFrames();
          if (during) await during(now);
        } catch (error) {
          // The page is between renders; a failing probe must not end the wait.
          if (process.env.LOOP_DEBUG) console.log(`      (during: ${String(error).slice(0, 200)})`);
        }
        const show = t3("thread show", "--json", "--messages", "200", session.threadId);
        if (show.status !== 0) return undefined;
        session.shown = JSON.parse(show.stdout);
        const { status, activeRunId, pendingRequestCount } = session.shown.thread;
        return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
      }, 900).then(() => true, () => false);
      return { settled, seconds: Math.round((Date.now() - began) / 1000) };
    },
    steps() {
      const database = join(copy.base, "userdata", "statev2.sqlite");
      const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select type, payload_json from orchestration_v2_projection_turn_items where thread_id = '${session.threadId.replaceAll("'", "''")}' and type not in ('user_message', 'assistant_message', 'reasoning') order by ordinal`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      if (query.status !== 0) return [];
      return (JSON.parse(query.stdout || "[]") as Array<{ type: string; payload_json: string }>).map(row => {
        const item = JSON.parse(row.payload_json);
        if (row.type === "command_execution") return { kind: "shell", tool: "shell", input: String(item.command ?? item.input?.command ?? JSON.stringify(item.input ?? "")), output: run.redact(String(item.aggregatedOutput ?? JSON.stringify(item.output ?? ""))) };
        if (row.type !== "dynamic_tool") return { kind: row.type, tool: String(item.toolName ?? item.title ?? row.type), input: item.input ?? item.changes ?? item.path ?? item, output: run.redact(JSON.stringify(item.output ?? item.status ?? "")).slice(0, 4000), status: item.status };
        let output = "";
        const first = item.output?.result?.content?.[0]?.text;
        if (typeof first === "string") {
          try {
            let parsed = JSON.parse(first);
            if (typeof parsed.content === "string") {
              try {
                parsed = JSON.parse(parsed.content);
              } catch {
                parsed = { summary: parsed.content };
              }
            }
            output = typeof parsed.summary === "string" ? parsed.summary : first;
          } catch {
            output = first;
          }
        } else output = JSON.stringify(item.output ?? "");
        // A long result can reach the transcript cut short, which leaves it as escaped JSON text: read its line breaks anyway.
        if (!output.includes("\n") && output.includes("\\n")) output = output.replaceAll("\\n", "\n").replaceAll('\\"', '"');
        return { kind: "tool", tool: String(item.toolName ?? "").replace(`mcp__${SERVER_NAME}__`, ""), input: item.input, output: run.redact(output), status: item.status, app: item.output?.t3McpApp?.resourceUri };
      });
    },
    replies() {
      return (session.shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));
    },
    trace() {
      return existsSync(copy.trace) ? readFileSync(copy.trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    },
    rawRows() {
      return spawnSync("sqlite3", ["-readonly", join(copy.base, "userdata", "statev2.sqlite"), `select payload_json from orchestration_v2_projection_turn_items where thread_id = '${session.threadId.replaceAll("'", "''")}'`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "";
    },
    async readFrames() {
      return (await browser!.frameEvaluate<FrameState | null>("/api/assets/", FRAME_READ)).filter((frame): frame is FrameState => frame !== null && frame.rendered === "1");
    },
    async bringInto(family, pick = () => true) {
      const height = await browser!.evaluate<number>(`${scroller}.scrollHeight`);
      for (let top = height; top >= -250; top -= 250) {
        await browser!.evaluate(`${scroller}.scrollTo(0, ${Math.max(0, top)})`);
        await sleep(350);
        const found = (await session.readFrames()).find(frame => frame.family === family && pick(frame));
        if (found) return found;
      }
      return undefined;
    },
    async shot(name, where = "bottom") {
      try {
        if (where === "bottom") {
          await browser!.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`);
          await sleep(700);
        }
        const file = join(SHOTS, name);
        writeFileSync(file, await browser!.screenshot());
        if (!run.screenshots.includes(relative(REPO, file))) run.screenshots.push(relative(REPO, file));
      } catch (error) {
        console.log(`      (picture ${name} not taken: ${run.oneLine(String(error), 120)})`);
      }
    },
    async shotOf(family, name, pick = () => true) {
      if (!(await session.bringInto(family, pick))) return undefined;
      const rectFor = async (frame: FrameState) => {
        const rects = await browser!.evaluate<Array<{ x: number; y: number; width: number; height: number }>>(`${APP_FRAMES}.map(f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })`);
        return rects.find(rect => Math.abs(rect.height - frame.innerHeight) <= 1.5 && Math.abs(rect.width - frame.innerWidth) <= 1.5) ?? null;
      };
      let found: FrameState | undefined;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        found = (await session.readFrames()).find(frame => frame.family === family && pick(frame));
        const rect = found ? await rectFor(found) : null;
        if (!rect) break;
        // The frame a little above the middle, so the agent's words under it are in the picture too.
        await browser!.evaluate(`${scroller}.scrollBy(0, ${Math.round(rect.y + Math.min(rect.height, 700) / 2 - 400)})`);
        await sleep(600);
      }
      found = (await session.readFrames()).find(frame => frame.family === family && pick(frame));
      await session.shot(name, "here");
      return found;
    },
    async clickText(text) {
      const spot = await browser!.evaluate<{ x: number; y: number } | null>(`(() => { const want = ${JSON.stringify(text)}; for (const element of document.querySelectorAll("button, a, [role=button], span, div")) { if ((element.textContent || "").trim() !== want) continue; const r = element.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && r.height < 80) return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; } return null; })()`).catch(() => null);
      if (!spot) return false;
      await browser!.click(spot.x, spot.y);
      return true;
    },
    consoleErrors() {
      return browser!.console;
    },
    close,
  };
  return session;
}

/**
 * How each start began, in the product's own first words: every railway_up of these steps with the first 1,500
 * characters of what it said and of the first railway_status after it (which says whether the start was from an automatic
 * template, a named one, or from nothing). Kept so a slow ask → Ready can be told apart: a cold start because another
 * harness's save evicted this slice's automatic template (three slices are kept on the shared project) is not a
 * product time.
 */
export function startsOf(steps: Step[]): Array<{ up: string; upSaid: string; firstStatusAfterItSaid: string }> {
  const out: Array<{ up: string; upSaid: string; firstStatusAfterItSaid: string }> = [];
  for (let index = 0; index < steps.length; index += 1) {
    if (steps[index]!.tool !== "railway_up") continue;
    const next = steps.slice(index + 1).find(step => step.tool === "railway_status");
    out.push({ up: inputText(steps[index]!).slice(0, 300), upSaid: steps[index]!.output.slice(0, 1500), firstStatusAfterItSaid: (next?.output ?? "").slice(0, 1500) });
  }
  return out;
}

/**
 * Every workspace edit of these steps (railway_edit, railway_write, a railway_run that carried edits) with its result
 * WHOLE, every line (a one-line excerpt once cut the sentence that said the edit was held), and whether the reply
 * carried a hold: the product writes "… is written and waits for a hold)" and "Written, not building: … (its hold runs
 * N s more …)" (mcp/workspace.ts) when an edit lands while something holds the public address, e.g. the automatic save.
 */
export function editRepliesOf(steps: Step[]): Array<{ tool: string; edit: string; reply: string; held: boolean; holdSeconds: number | null; heldBy: string | null }> {
  return steps.filter(step => /^railway_(edit|write)$/.test(step.tool) || (step.tool === "railway_run" && step.input?.edits !== undefined)).map(step => {
    const text = step.output.replace(/\\+n/g, "\n").replace(/\\+"/g, '"');
    const held = /Written, not building|is written and waits for a hold/.test(text);
    return { tool: step.tool, edit: inputText(step).slice(0, 300), reply: text.slice(0, 8000), held, holdSeconds: held ? Number(/its hold runs (\d+) s more/.exec(text)?.[1] ?? NaN) || null : null, heldBy: held ? (/until the (.+?) ends \(its hold/.exec(text)?.[1] ?? null) : null };
  });
}

/**
 * Of what code each check was: every railway_check of these steps with its "image" rows, the lines of its result that
 * say whether each code service's image is the one built from the workspace as it is (src/cli.ts, the rows with
 * what: "image"). This is the answer to "was the checked set built from the edited code", in the product's own words.
 */
export function checkImagesOf(steps: Step[]): Array<{ check: string; firstWords: string; imageRows: string[] }> {
  return steps.filter(step => step.tool === "railway_check").map(step => {
    const text = step.output.replace(/\\+n/g, "\n").replace(/\\+"/g, '"');
    return { check: inputText(step).slice(0, 300), firstWords: text.slice(0, 300), imageRows: text.split("\n").filter(line => /\bimage\b/i.test(line)).slice(0, 16).map(line => line.trim().slice(0, 400)) };
  });
}

/**
 * A railway_check whose result is an error or says a page failed, kept whole, with the same pages asked from this Mac at
 * that moment (curl, 20 s each, one after the other): what the report needs to tell a page that was down from one that
 * was only slow or unreachable to the asker. Undefined for any other step. (Seen 2026-12-07, S5: "A PAGE A PERSON WOULD
 * OPEN FAILS: …/ did not answer" on a check whose own trace said 17 of 17 passed; the transcript line was cut at 130
 * characters and the run's files were gone.)
 */
export async function checkFailureOf(run: Run, step: Step, atSeconds: number): Promise<{ atSeconds: number; input: string; text: string; askedFromThisMac: Array<{ url: string; status: number; tls: string; ms: number; bytes: number }> } | undefined> {
  if (step.tool !== "railway_check" || !/^"?Error\b|A PAGE A PERSON WOULD OPEN FAILS|did not answer|NO ANSWER/.test(step.output)) return undefined;
  const urls = [...new Set([...step.output.matchAll(/https:\/\/[A-Za-z0-9.-]+\.up\.railway-develop\.app[^\s;"'\\)]*/g)].map(match => match[0]))].slice(0, 8);
  const askedFromThisMac: Array<{ url: string; status: number; tls: string; ms: number; bytes: number }> = [];
  for (const url of urls) {
    const began = Date.now();
    const got = await httpsGetAsync(url, 20);
    askedFromThisMac.push({ url, status: got.status, tls: got.tls, ms: Date.now() - began, bytes: got.body.length });
  }
  return { atSeconds, input: run.oneLine(inputText(step), 600), text: run.redact(step.output).slice(0, 12_000), askedFromThisMac };
}

/** The thread's last reply names nothing a railway tool did: a thread that gave up before touching a tool (seen: the owner's unrelated `railway` server shows as failed). */
export const calledRailway = (session: Session): boolean => session.steps().some(step => step.tool.startsWith("railway_"));

// ---- the sandbox itself ---------------------------------------------------------------------------------

export function recordOf(project: string): Saved | undefined {
  const file = join(project, ".railway", "local", "sandbox.raildev.json");
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Saved) : undefined;
  } catch {
    return undefined;
  }
}
export const domainOf = (saved: Saved | undefined, name: string): string => (saved?.domains?.[name] ?? "").split("@")[0] ?? "";

export interface Inside {
  sh(command: string, timeoutMs?: number): Promise<{ status: number; output: string }>;
  /** One statement against the Postgres rlocal runs in the sandbox, through the container's local socket (no password). */
  sql(statement: string, timeoutMs?: number): Promise<{ status: number; output: string; last: string }>;
}
export function inside(project: string, saved: Saved, facts: Fixture): Inside {
  const box = { id: saved.id, project: facts.projectId, environment: facts.environmentId, domains: saved.domains };
  const sh = async (command: string, timeoutMs = 90_000) => {
    let last = { status: 1, output: "" };
    // Idempotent reads only are sent through here; one more try when the API was away.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      last = await execIn(project, box, command, { timeoutMs });
      if (last.status !== 124 && last.status !== 127 && !/ECONNREFUSED|UNAVAILABLE|socket hang up|fetch failed/i.test(last.output)) break;
      await sleep(8_000);
    }
    return last;
  };
  return {
    sh,
    async sql(statement, timeoutMs = 120_000) {
      const ran = await sh(`c=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1); docker exec "$c" psql -U postgres -d railway -v ON_ERROR_STOP=1 -Atc ${JSON.stringify(`set time zone 'UTC'; ${statement}`)} 2>&1`, timeoutMs);
      const lines = ran.output.trim().split("\n").filter(line => line !== "SET");
      return { ...ran, output: lines.join("\n"), last: lines.at(-1) ?? "" };
    },
  };
}

/** The sandbox's own state feed (names and states only, never a value), over HTTPS from this Mac. */
export async function feedOf(saved: Saved | undefined): Promise<any | undefined> {
  const canvas = domainOf(saved, "canvas");
  if (!canvas) return undefined;
  const got = await httpsGetAsync(`https://${canvas}/_rlocal/state.json`, 8);
  try {
    return got.status === 200 ? JSON.parse(got.body) : undefined;
  } catch {
    return undefined;
  }
}

// ---- the dashboard's panel for the sandbox, as a signed-in dev user ---------------------------------------

export interface Dashboard {
  page: any;
  context: any;
  panelUrl(sandbox: string, tab: string): string;
  /** Cards, header and overall state of the panel's Architecture tab, as drawn. */
  snap(page?: any): Promise<{ bringUp: string | null; cards: Record<string, { status: string; label: string; edited: string | null; volume: string | null; volumeWhere: string | null }>; header: string; overall: string | null } | null>;
  tab(name: string): Promise<void>;
  close(): Promise<void>;
}
export async function openDashboard(facts: Fixture, size = { width: 1100, height: 800 }): Promise<Dashboard> {
  // test/sidecar/lib.mjs signs in through backboard's /login/token with the token in RAILDEV_TOKEN (never printed).
  process.env.RAILDEV_TOKEN = await mintToken();
  // @ts-ignore: a plain .mjs module without types.
  const lib = await import("../sidecar/lib.mjs");
  const { browser, context, page } = await lib.open({ ...size, theme: "dark" });
  const dashboard: Dashboard = {
    page,
    context,
    panelUrl: (sandbox, tab) => lib.panelUrl({ project: facts.projectId, environment: facts.environmentId, sandbox, tab }),
    snap: (target = page) =>
      target
        .evaluate(() => ({
          bringUp: document.querySelector("[data-bring-up]")?.getAttribute("data-bring-up") ?? null,
          cards: Object.fromEntries(
            [...document.querySelectorAll("[data-sandbox-card]")].map(el => [
              el.getAttribute("data-sandbox-card"),
              {
                status: el.getAttribute("data-card-status") ?? "",
                label: el.querySelector("[data-card-status-label]")?.textContent?.trim() ?? "",
                edited: el.querySelector("[data-card-edited]")?.getAttribute("data-card-edited") ?? null,
                volume: el.querySelector("[data-card-volume]")?.getAttribute("data-card-volume-label") ?? null,
                volumeWhere: el.querySelector("[data-card-volume] [data-card-volume-where]")?.textContent ?? null,
              },
            ]),
          ),
          header: (document.querySelector("[data-sandbox-panel-header]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "",
          overall: document.querySelector("[data-feed-overall]")?.getAttribute("data-feed-overall") ?? null,
        }))
        .catch(() => null),
    tab: async name => {
      await page.locator("[data-outputs-head] button", { hasText: new RegExp(`^${name}`) }).first().click();
    },
    close: async () => {
      await browser.close().catch(() => {});
    },
  };
  return dashboard;
}
export const shotPath = (run: Run, name: string): string => {
  const file = join(SHOTS, name);
  if (!run.screenshots.includes(relative(REPO, file))) run.screenshots.push(relative(REPO, file));
  return file;
};

// ---- setup and cleanup shared by both loops ------------------------------------------------------------------

export interface Stage {
  facts: Fixture;
  copy: Copy;
  liveBefore: Set<string>;
}
export async function stage(run: Run, prefix: string, prepare?: (copy: Copy) => void): Promise<Stage | undefined> {
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  if (!run.check("setup: RLOCAL_RAILDEV_ROOT names the monorepo checkout (read-only use)", Boolean(root) && existsSync(String(root)), root ? root.replace(homedir(), "~") : "unset")) return undefined;
  const began = Date.now();
  try {
    const token = await mintToken();
    run.secrets.push(token);
    await useTarget("raildev");
    // The harness's own exec and API calls reuse this token; the MCP server mints its own.
    process.env.RLOCAL_RAILDEV_TOKEN = token;
  } catch (error) {
    run.check("setup: a raildev token is minted and the CLI aims at raildev", false, run.oneLine(String(error)));
    return undefined;
  }
  run.check("setup: a raildev token is minted and the CLI aims at raildev", true, `in ${((Date.now() - began) / 1000).toFixed(1)}s, held in memory only`);
  const facts = fixture();
  const volume = facts.volumes.find(entry => entry.service === "db");
  if (!run.check("setup: the real app's production fixture is recorded, with db on a forkable volume", Boolean(facts.projectId && facts.environmentId && volume?.backend === "RBS"), `${facts.projectName}, ${volume?.volumeName} ${String(volume?.volumeInstanceId).slice(0, 8)} (${volume?.backend})`)) return undefined;
  const before = await verifySourceRetried();
  if (!run.check("setup: production holds exactly the recorded rows before anything (the fixture's own check)", before.ok, before.detail)) return undefined;
  // Held in memory only, so that it can be redacted and proven absent from the thread.
  const password = (await serviceVariables(facts.projectId, facts.environmentId, facts.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
  run.secrets.push(password);
  const liveBefore = new Set((await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id));
  const copy = prepareCopy(prefix);
  prepare?.(copy);
  configureAgent(copy, facts);
  run.check("setup: the working tree is a copy of launchpad/ in a temp directory, its own git repository, clean", dirty(copy.project).length === 0 && !copy.project.startsWith(REPO), `${git(copy.project, "log", "--oneline").trim().split("\n").length} commit(s) on ${git(copy.project, "rev-parse", "--abbrev-ref", "HEAD").trim()}; .mcp.json holds no token: ${!readFileSync(join(copy.project, ".mcp.json"), "utf8").includes(run.secrets[0]!)}`);
  return { facts, copy, liveBefore };
}

/** Destroys, by id, exactly the sandboxes this run's thread created, and never the fixture. Re-sends the destroy while the sandbox stays live (a destroy that lands during an orchestrator restart is lost). */
export async function cleanup(run: Run, staged: Stage | undefined, session: Session | undefined, extraIds: string[] = []): Promise<void> {
  await session?.close();
  if (!staged) return;
  const { copy, facts } = staged;
  const mcpDir = join(copy.project, ".railway", "local", "mcp");
  if (existsSync(mcpDir)) {
    for (const name of readdirSync(mcpDir).filter(name => /^sandbox-.*\.json$/.test(name))) {
      try {
        process.kill(-JSON.parse(readFileSync(join(mcpDir, name), "utf8")).pid, "SIGTERM");
      } catch {
        // Finished already.
      }
    }
  }
  const saved = recordOf(copy.project);
  const mine = [...new Set([...(saved ? [saved.id, ...(saved.forks ?? []).map(fork => fork.id)] : []), ...extraIds])].filter(id => id && !staged.liveBefore.has(id));
  if (run.keep) {
    console.log(`      kept: sandbox(es) ${mine.join(", ") || "none"}; working tree ${copy.project}`);
    run.note("kept (--keep)", { sandboxes: mine, project: copy.project });
    return;
  }
  const began = Date.now();
  let left = mine;
  try {
    for (let round = 0; round < 14 && left.length; round += 1) {
      for (const id of left) await destroySandbox(id, facts.environmentId).catch(() => {});
      const until = Date.now() + 30_000;
      while (Date.now() < until && left.length) {
        const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(sandbox => sandbox.id)), () => undefined);
        if (live) left = left.filter(id => live.has(id));
        if (left.length) await sleep(2500);
      }
    }
    run.check("cleanup: every sandbox the thread created is destroyed, by id", left.length === 0, `${mine.length} destroyed in ${Math.round((Date.now() - began) / 1000)}s: ${mine.map(id => id.slice(0, 8)).join(", ") || "none were created"}${left.length ? `; STILL LIVE: ${left.join(", ")}` : ""}`);
  } catch (error) {
    run.check("cleanup: every sandbox the thread created is destroyed, by id", false, run.oneLine(String(error), 300));
  }
  const source = await verifySourceRetried();
  run.check("cleanup: the fixture is untouched: production's counts and checksums are what was recorded (verify-source-unchanged)", source.ok, source.detail);
  rmSync(copy.temp, { recursive: true, force: true, maxRetries: 3 });
}
