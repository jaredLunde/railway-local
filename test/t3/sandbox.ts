// End to end, in a sandbox: a real T3 Code thread, given a job in plain words,
// drives the Railway MCP server (mcp/server.ts) to run a slice of the demo
// project in a REAL Railway sandbox on the local development environment
// (raildev), on a copy-on-write fork of an environment's real Postgres volume,
// then changes the code there when asked to, then forks the sandbox.
//
// The sandbox is the workspace (decision workspace-is-the-only-path): the copy of the demo is its
// own git repository with a commit, the sandbox is seeded from it once, and every later change is
// made in the sandbox by the agent with the workspace tools (door B: the agent stays outside).
// Nothing on this machine is edited after the thread starts, and the run ends by showing that.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/t3/sandbox.ts
//        [--model <slug>] [--no-data] [--no-edit] [--no-fork] [--keep]
//
// Three sources of truth, kept apart:
//   1. the transcript T3 recorded (what the agent called, what it was told),
//   2. the DOM of the app frames in T3's UI (what a person saw),
//   3. the sandbox itself, asked by this harness and not through the server:
//      containers there, `rlocal check` there, an HTTPS request from this
//      machine to the api's health route on the sandbox's domain, and SQL
//      against the fork and against the source it was forked from.
//
// The data comes from the production-like fixture on raildev
// (test/fixtures/raildev-prod.ts: the demo applied to a project whose volumes
// a sandbox can fork, Postgres seeded with 2,000 customers and 20,000 orders).
// The sandbox is created in that environment, because a sandbox can only fork
// volumes of its own environment. The harness never modifies or deletes that
// project: it destroys, by id, exactly the sandboxes this run created (the
// base and its forks, read from the project's sandbox record), then asks the
// fixture's own `verify-source-unchanged` whether the source still holds what
// was seeded. With --no-data it uses an empty project of its own instead,
// recorded in a ledger and deleted through it. Nothing here can reach
// production Railway: src/raildev.ts refuses any endpoint that is not this
// machine's.
//
// One thread, up to three turns (job, edit, fork), billed to this machine's
// Claude Code login. Holds one functional slot and the T3 thread lock for the whole run
// (test/harness/live.ts), and starts nothing while another's /tmp/raildev-quiet exists.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { cleanup, createProject, destroySandbox, liveSandboxes, mintToken, raildevGql, serviceVariables } from "../../src/raildev.ts";
import { execIn, useTarget } from "../../src/sandbox.ts";
import type { Saved } from "../../src/sandbox.ts";
import { IMAGE_PROVENANCE, demoPackagesMissing, enterLive, provenanceOf, repoCommit } from "../harness/live.ts";
import { Browser, findChrome, waitFor } from "./cdp.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const SHOTS = join(REPO, "docs", "shots");
const REPORT = join(REPO, "test", "reports", "t3-sandbox.json");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
// Not "railway": the owner's user-level server (`railway mcp`, production) has that name. It is not denied by a rule:
// T3 refuses every app-to-server tool call while any deny rule could cover an MCP tool, which stops the views refreshing.
const SERVER_NAME = "railway-dev";
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
const STARTUP_WAIT_MS = "8000";
const FIXTURE_FACTS = join(REPO, "test", "fixtures", "raildev-prod.json");
const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-prod.ts");
/** What the fixture seeded: customers, orders, sum(amount_cents). */
const SEEDED = "2000|20000|204997000";
const COUNTS = "select (select count(*) from customers) || '|' || (select count(*) from orders) || '|' || (select sum(amount_cents) from orders)";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const model = option("--model", "claude-sonnet-5-5");
const withData = !args.includes("--no-data");
const withEdit = !args.includes("--no-edit");
const withFork = !args.includes("--no-fork");
const keep = args.includes("--keep");
const startedAt = new Date();
// A fresh worktree has no demo/node_modules, and the demo's copy could then not be planned (test/harness/live.ts).
{
  const missing = demoPackagesMissing(REPO);
  if (missing) {
    console.error(missing);
    process.exit(2);
  }
}
// One slot (the base and its two forks are one run's), and the lock a real T3 thread holds.
const room = await enterLive(`test/t3/sandbox.ts: one T3 thread on ${model}; one sandbox${withFork ? " and two forks of it" : ""} in the ${withData ? "prod fixture's" : "run's own"} environment (the size is the agent's choice: large, 4 vCPU / 8 GB, when it names none; the forks take the base's size)`, { lock: "thread" });

// The job, in a person's words: no tool names, no slices, no commands.
const PROMPT_JOB = withData
  ? "I changed the api's health route. Make sure the api still works against its database. Use a sandbox, not this machine, and run it on the real data from the environment. Leave it running when you're done, I want to open it."
  : "I changed the api's health route. Make sure the api still works against its database. Use a sandbox, not this machine. Leave it running when you're done, I want to open it.";
// The marker is this run's own, so a body that carries it can only be the change asked for here.
const MARKER = `build-${Date.now().toString(36)}`;
const PROMPT_EDIT = `Make the api's health route also return a build marker: a field named build, with the value "${MARKER}". Then check that the sandbox serves the new version.`;
const PROMPT_FORK = "Now fork it twice so I can try two approaches side by side. Tell me when both are up.";

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const observations: Record<string, unknown> = {};
const screenshots: string[] = [];
const timings: Record<string, number> = {};
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(74)}  ${detail}`);
  return ok;
}
function note(name: string, value: unknown): void {
  observations[name] = value;
  console.log(`INFO  ${name.padEnd(74)}  ${typeof value === "string" ? value : JSON.stringify(value)}`);
}
let secret = "";
const secrets: string[] = [];
const redact = (text: string): string => {
  let out = text.replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>").replace(/\/api\/assets\/[^/\s"]+/g, "/api/assets/<signed>");
  for (const value of [secret, ...secrets].filter(Boolean)) out = out.replaceAll(value, "<secret>");
  return out;
};
let fixtureProject = "";
let fixtureEnvironment = "";
/** The fixture's own verdict on its source data: counts and checksums re-read from the source database. */
function verifySource(): { ok: boolean; detail: string } {
  const ran = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE_SCRIPT, "verify-source-unchanged"], { cwd: REPO, encoding: "utf8", timeout: 180_000, env: { ...process.env } });
  return { ok: ran.status === 0, detail: oneLine(`exit ${ran.status}: ${(ran.stdout || ran.stderr || "").trim().split("\n").slice(-3).join(" | ")}`, 220) };
}
const oneLine = (text: string, max = 160): string => redact(text).replace(/\s+/g, " ").trim().slice(0, max);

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

function t3(base: string, cwd: string, command: string, ...rest: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(T3, [...command.split(" "), "--base-dir", base, ...rest], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

interface ToolCall { tool: string; input: any; output: string; status?: string; app?: string; kind: string }
/** Every tool call and shell command of the thread, in order, from the rows T3's UI draws them from. */
function transcript(base: string, threadId: string): ToolCall[] {
  const database = join(base, "userdata", "statev2.sqlite");
  const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select type, payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}' and type in ('dynamic_tool', 'command_execution') order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (query.status !== 0) return [];
  return (JSON.parse(query.stdout || "[]") as Array<{ type: string; payload_json: string }>).map(row => {
    const item = JSON.parse(row.payload_json);
    if (row.type === "command_execution") return { kind: "shell", tool: "shell", input: String(item.command ?? item.input?.command ?? JSON.stringify(item.input ?? "")), output: redact(String(item.aggregatedOutput ?? JSON.stringify(item.output ?? ""))) };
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
    return { kind: "tool", tool: String(item.toolName ?? "").replace(`mcp__${SERVER_NAME}__`, ""), input: item.input, output: redact(output), status: item.status, app: item.output?.t3McpApp?.resourceUri };
  });
}

interface Spot { x: number; y: number; shown: boolean }
interface FrameState {
  id: string; family: string; rendered: string; mode: string; phase: string; source: string; refresh: string; asOf: string; refreshCount: number; stale: string; innerWidth: number; innerHeight: number; inter: string; barState: string; clipped: string[];
  sandbox: { id: string; state: string; size: string; region: string; text: string; steps: string; panel: string; volumes: string[] } | null;
  rows: Record<string, { state: string; status: string; urlText: string; steps: string; lead: boolean; sub: string }>;
  rowOrder: string[];
  evidence: Array<{ group: string; ok: boolean; text: string }>;
  verdict: string; verdictText: string; verdictSub: string;
  forks: Array<{ label: string; id: string; state: string; status: string; url: string; differs: string[]; base: boolean }>;
  copyButton: Spot | null;
}

/** One look at the fork tree frame: the page's own account of its last refresh, and the rows it drew. */
interface ForkLook { at: string; lastAt: string; times: number; frame: string; refresh: string; refreshCount: number; source: string; asOf: string; stale: string; rows: string[] }

const FRAME_READ = `(() => {
  const body = document.body;
  if (!body || !document.getElementById("frame")) return null;
  const d = body.dataset;
  const text = element => ((element && element.innerText) || "").replace(/\\s+/g, " ").trim();
  const data = (element, key) => (element && element.dataset[key]) || "";
  // Rows are closed at rest (name and one fact). What a row holds is read with it opened; every row opened here is closed again before this returns.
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
  const forks = [...document.querySelectorAll("[data-fork]")].map(fork => ({ label: fork.dataset.fork, id: fork.dataset.forkId, state: fork.dataset.forkState, status: fork.dataset.forkState === "ready" ? "Online" : fork.dataset.forkState, url: fork.dataset.forkUrl || "", differs: [...fork.querySelectorAll("[data-differs]")].map(text), base: fork.dataset.fork === "base" }));
  const spot = element => { if (!element) return null; const r = element.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, shown: r.width > 0 }; };
  const clipped = [...document.querySelectorAll(".r-name, .r-fact, #bar .project, #bar .title")].filter(element => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflow !== "visible").map(element => element.className + ":" + element.textContent.slice(0, 24));
  const verdict = document.querySelector("[data-verdict]");
  // The verdict in words is the header: its title, the sentence in the title's tooltip, and the figure on the right.
  const barTitle = document.querySelector("#bar .title");
  const read = {
    id: d.first || "", family: d.family || "", rendered: d.rendered || "", mode: d.mode || "", phase: d.phase || "", source: d.source || "", refresh: d.refresh || "", asOf: d.asOf || "", refreshCount: Number(d.refreshCount || 0), stale: d.stale || "",
    innerWidth: window.innerWidth, innerHeight: window.innerHeight, inter: d.inter || "", barState: text(document.querySelector("[data-bar-state]")), clipped,
    sandbox, rows, rowOrder, evidence: [...document.querySelectorAll("[data-evidence]")].map(entry => ({ group: entry.dataset.evidence, ok: entry.dataset.ok === "true", text: text(entry) })),
    verdict: data(verdict, "verdict"), verdictText: (barTitle && barTitle.getAttribute("title")) || text(barTitle), verdictSub: text(document.querySelector("[data-sandbox]")), forks,
    copyButton: null,
  };
  closeAgain();
  // The row's own action (copy, or open where the host can) is in the DOM at rest and shown on hover or focus.
  read.copyButton = spot(document.querySelector(".r-act [data-copy], .r-act [data-open]"));
  return read;
})()`;

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let temp: string | undefined;
let project = "";
let ledger = "";
let threads = 0;
let turns = 0;
let seededHead = "";
const git = (...args: string[]): string => {
  const ran = spawnSync("git", ["-C", project, "-c", "user.name=Launchpad Dev", "-c", "user.email=dev@example.com", ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  return ran.stdout;
};
/** What the local copy changes against the commit the sandbox was seeded from (untracked included; what its .gitignore names is rlocal's own record and the agent's configuration). */
const localChanges = (): string[] => {
  try {
    return [...new Set([...git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).map(line => line.slice(3)), ...(seededHead ? git("diff", "--name-only", seededHead).split("\n").filter(Boolean) : [])])].sort();
  } catch (error) {
    return [`git could not be asked: ${String(error).slice(0, 120)}`];
  }
};

async function stopServer(): Promise<void> {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, name);
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 8_000))]);
  if (child.exitCode === null) {
    signal("SIGKILL");
    await exited;
  }
}

/** curl, not fetch: the certificate is signed by raildev's local CA, which the system trust store has and Node's bundled roots do not. */
function httpsGet(url: string): { status: number; body: string; tls: string; ip: string; error: string } {
  const ran = spawnSync("curl", ["-s", "-m", "20", "-w", "\n%{http_code} %{ssl_verify_result} %{remote_ip}", url], { encoding: "utf8" });
  const lines = (ran.stdout ?? "").split("\n");
  const [status = "0", tls = "?", ip = ""] = (lines.pop() ?? "").split(" ");
  return { status: Number(status), body: lines.join("\n"), tls, ip, error: (ran.stderr ?? "").trim() };
}

async function main(): Promise<void> {
  // ---- prerequisites ---------------------------------------------------------
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools; set T3_PROOF_CHROME")) return;
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  if (!check("RLOCAL_RAILDEV_ROOT names the monorepo checkout", Boolean(root) && existsSync(String(root)), root ? root.replace(homedir(), "~") : "unset")) return;
  let started = Date.now();
  try {
    secret = await mintToken();
    await useTarget("raildev");
  } catch (error) {
    check("a raildev token is minted and the CLI aims at raildev", false, oneLine(String(error)));
    return;
  }
  check("a raildev token is minted and the CLI aims at raildev", true, `in ${((Date.now() - started) / 1000).toFixed(1)}s, held in memory only`);
  // The harness's own rlocal and exec calls reuse this token; the MCP server mints its own.
  process.env.RLOCAL_RAILDEV_TOKEN = secret;

  // ---- the environment whose data the sandbox will fork ------------------------
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-sandbox-")));
  const base = join(temp, "base");
  project = join(temp, "launchpad");
  const trace = join(temp, "mcp-trace.jsonl");
  mkdirSync(base);
  const demo = join(REPO, "demo");
  cpSync(demo, project, { recursive: true, filter: source => !relative(demo, source).startsWith(join(".railway", "local")) || relative(demo, source) === join(".railway", "local.env") });
  // The change the person says they made, really made, in the copy only.
  const apiFile = join(project, "apps", "api", "src", "index.ts");
  const original = readFileSync(apiFile, "utf8");
  const firstEdit = original.replace('return new Response("ok");', "return Response.json({ ok: true });");
  writeFileSync(apiFile, firstEdit);
  // The sandbox is seeded from a git repository with a commit (decision no-workspace-means-refused), so the copy is one,
  // and the change the person made is committed in it. What a real checkout would ignore is ignored: the agent's own
  // configuration is not part of the project.
  writeFileSync(join(project, ".gitignore"), ["node_modules", ".railway/local/", ".railway/local.env", ".mcp.json", ".claude/", "dist/", ""].join("\n"));
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "The demo, with the api's health route answering JSON");
  seededHead = git("rev-parse", "HEAD").trim();
  check("demo project copied, with the health route really changed, as its own git repository with that change committed", firstEdit !== original && existsSync(join(project, ".railway", "railway.ts")) && /^[0-9a-f]{40}$/.test(seededHead) && localChanges().length === 0, `${relative(REPO, apiFile).replace(/^.*launchpad\//, "")}; commit ${seededHead.slice(0, 8)} on main, nothing uncommitted`);

  let environment = "";
  let projectId = "";
  let sourcePassword = "";
  if (withData) {
    const facts = existsSync(FIXTURE_FACTS) ? JSON.parse(readFileSync(FIXTURE_FACTS, "utf8")) : undefined;
    const volume = facts?.volumes?.find((entry: any) => entry.service === "db");
    if (!check("fixture: the production-like environment on raildev is recorded, with db on a forkable volume", Boolean(facts?.projectId && facts.environmentId && volume?.backend === "RBS"), facts ? `${facts.projectName}, db volume ${String(volume?.volumeInstanceId).slice(0, 8)} (${volume?.backend})` : `no ${relative(REPO, FIXTURE_FACTS)}; create it with test/fixtures/raildev-prod.ts`)) return;
    environment = facts.environmentId;
    projectId = facts.projectId;
    fixtureProject = projectId;
    fixtureEnvironment = environment;
    const before = verifySource();
    if (!check("fixture: its own check says the source holds exactly what was seeded, before anything is forked", before.ok, before.detail)) return;
    // Held in memory only, to prove below that it never shows up in what the agent or the person is given.
    sourcePassword = (await serviceVariables(projectId, environment, facts.services.db.id)).POSTGRES_PASSWORD ?? "";
    secrets.push(sourcePassword);
    check("fixture: the source database's password is readable through the API (the sandbox needs it; nothing prints it)", sourcePassword.length >= 8, `${sourcePassword.length} characters, held in memory`);
  } else {
    const made = await createProject("launchpad-t3");
    ledger = made.ledger;
    environment = made.environment;
    projectId = made.project;
    check("an empty raildev project for the sandbox, recorded in a ledger", true, `project ${projectId.slice(0, 8)}`);
  }

  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RAILWAY_MCP_TRACE: trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: root, RLOCAL_RAILWAY_PROJECT: projectId, RLOCAL_RAILWAY_ENVIRONMENT: environment, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`);
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  check("the project's .mcp.json holds no token", !readFileSync(join(project, ".mcp.json"), "utf8").includes(secret), "the server mints its own from RLOCAL_RAILDEV_ROOT");

  // ---- an isolated T3 Code server and a real thread ----------------------------
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  const { RLOCAL_RAILDEV_TOKEN: _held, ...serveEnv } = process.env;
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", project], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...serveEnv, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: STARTUP_WAIT_MS } });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  const ready = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("isolated T3 server starts (with CLAUDE_CODE_MCP_STARTUP_WAIT_MS)", ready, ready ? origin : oneLine(log.slice(-400), 240))) return;
  const added = t3(base, project, "project add", "--title", "launchpad", project);
  if (!check("project is added over the CLI", added.status === 0, oneLine(added.stdout + added.stderr, 90))) return;
  await room.quiet();
  const start = t3(base, project, "thread start", "--provider", "claudeAgent", "--model", model, "--json", project, PROMPT_JOB);
  let threadId = "";
  try {
    threadId = JSON.parse(start.stdout).threadId ?? "";
  } catch {
    // Reported below.
  }
  if (!check("thread starts over the CLI, with a job in plain words", start.status === 0 && threadId !== "", threadId ? `${threadId} model=${model}` : oneLine(start.stdout + start.stderr))) return;
  threads = 1;
  turns = 1;

  const pairing = t3(base, project, "auth pairing create", "--base-url", origin, "--ttl", "5m", "--label", "launchpad", "--json");
  let pairUrl = "";
  try {
    pairUrl = JSON.parse(pairing.stdout).pairUrl ?? "";
  } catch {
    // Reported below.
  }
  if (!check("pairing link is minted over the CLI", pairing.status === 0 && pairUrl.startsWith(origin), pairing.status === 0 ? "t3 auth pairing create" : oneLine(pairing.stderr))) return;
  browser = await Browser.launch(chrome!, { width: 1280, height: 900 });
  await browser.colorScheme("dark");
  await browser.goto(pairUrl);
  const paired = await waitFor("pairing", 30_000, async () => browser!.evaluate<boolean>("!location.pathname.startsWith('/pair') && document.body.innerText.includes('launchpad')")).then(() => true, () => false);
  if (!check("headless browser pairs with the server", paired, "")) return;
  const environmentId = readFileSync(join(base, "userdata", "environment-id"), "utf8").trim();
  await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);
  mkdirSync(SHOTS, { recursive: true });
  for (const stale of readdirSync(SHOTS).filter(name => /^t3-sandbox-.*\.png$/.test(name))) rmSync(join(SHOTS, stale));
  const save = async (name: string, clip?: { x: number; y: number; width: number; height: number }) => {
    const file = join(SHOTS, name);
    writeFileSync(file, await browser!.screenshot(clip));
    screenshots.push(relative(REPO, file));
  };
  const APP_FRAMES = "[...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))";
  const readFrames = async (): Promise<FrameState[]> => (await browser!.frameEvaluate<FrameState | null>("/api/assets/", FRAME_READ)).filter((frame): frame is FrameState => frame !== null);
  const rectFor = async (frame: FrameState): Promise<{ x: number; y: number; width: number; height: number } | null> => {
    const rects = await browser!.evaluate<Array<{ x: number; y: number; width: number; height: number }>>(`${APP_FRAMES}.map(f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })`);
    return rects.find(rect => Math.abs(rect.height - frame.innerHeight) <= 1.5 && Math.abs(rect.width - frame.innerWidth) <= 1.5) ?? null;
  };
  const scroller = `(() => { let node = ${APP_FRAMES}[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } return document.scrollingElement; })()`;

  // What a person watching would have seen, frame by frame.
  const live = { upModes: [] as string[], sandboxStates: [] as string[], sandboxSteps: new Set<string>(), rowStatuses: new Set<string>(), upRefreshes: 0, forkStates: new Set<string>(), forkRefreshes: 0, shots: new Set<string>(), forkLooks: [] as ForkLook[] };
  const final = new Map<string, FrameState>();
  const watch = (frame: FrameState) => {
    if (frame.rendered !== "1") return;
    final.set(frame.id, frame);
    if (frame.family === "up") {
      if (live.upModes.at(-1) !== frame.mode) live.upModes.push(frame.mode);
      live.upRefreshes = Math.max(live.upRefreshes, frame.refreshCount);
      if (frame.sandbox && live.sandboxStates.at(-1) !== frame.sandbox.state) live.sandboxStates.push(frame.sandbox.state);
      if (frame.sandbox?.steps) live.sandboxSteps.add(frame.sandbox.steps);
      for (const [name, row] of Object.entries(frame.rows)) live.rowStatuses.add(`${name} ${row.status}`);
    }
    if (frame.family === "forks") {
      live.forkRefreshes = Math.max(live.forkRefreshes, frame.refreshCount);
      for (const fork of frame.forks) if (!fork.base) live.forkStates.add(`${fork.label}:${fork.state}`);
      // Every look at the fork tree frame, with what the page says of its own last refresh (data-refresh: "ok" or
      // the error), where what it draws came from (data-source) and whether it is an old picture (data-as-of). A look
      // that says the same as the one before is counted on that one, with when it was last seen.
      const look: ForkLook = { at: new Date().toISOString(), lastAt: "", times: 1, frame: frame.id, refresh: frame.refresh, refreshCount: frame.refreshCount, source: frame.source, asOf: frame.asOf, stale: frame.stale, rows: frame.forks.map(fork => `${fork.label}:${fork.state}`) };
      const before = live.forkLooks.at(-1);
      const same = before && before.frame === look.frame && before.refresh === look.refresh && before.refreshCount === look.refreshCount && before.source === look.source && before.asOf === look.asOf && before.stale === look.stale && before.rows.join() === look.rows.join();
      if (same) {
        before.times += 1;
        before.lastAt = look.at;
      } else if (live.forkLooks.length < 2000) live.forkLooks.push(look);
    }
  };
  let shown: any;
  const settle = async (label: string, minutes: number, during: (frames: FrameState[]) => Promise<void>): Promise<{ settled: boolean; seconds: number }> => {
    const began = Date.now();
    const settled = await waitFor(`${label} to finish`, minutes * 60_000, async () => {
      try {
        const now = await readFrames();
        now.forEach(watch);
        await during(now);
      } catch {
        // The page is between renders.
      }
      const show = t3(base, project, "thread show", "--json", "--messages", "200", threadId);
      if (show.status !== 0) return undefined;
      shown = JSON.parse(show.stdout);
      const { status, activeRunId, pendingRequestCount } = shown.thread;
      return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
    }, 900).then(() => true, () => false);
    return { settled, seconds: Math.round((Date.now() - began) / 1000) };
  };
  const shotOnce = async (name: string, when: boolean) => {
    if (!when || live.shots.has(name)) return;
    live.shots.add(name);
    await browser!.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 400));
    await save(name);
  };
  const replies = (): string[] => (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));
  const send = async (text: string): Promise<boolean> => {
    const before = replies().length;
    const sent = t3(base, project, "thread send", threadId, text);
    if (sent.status !== 0) return false;
    turns += 1;
    await waitFor("the next turn to start", 40_000, async () => {
      const show = t3(base, project, "thread show", "--json", threadId);
      if (show.status !== 0) return undefined;
      const parsed = JSON.parse(show.stdout);
      return parsed.thread.activeRunId !== null || parsed.thread.status === "running" || parsed.messages.filter((message: any) => message.role === "assistant").length > before;
    }, 500).catch(() => undefined);
    return true;
  };
  const bringInto = async (family: string, pick: (frame: FrameState) => boolean = () => true): Promise<FrameState | undefined> => {
    const height = await browser!.evaluate<number>(`${scroller}.scrollHeight`);
    for (let top = height; top >= -250; top -= 250) {
      await browser!.evaluate(`${scroller}.scrollTo(0, ${Math.max(0, top)})`);
      await new Promise(resolve => setTimeout(resolve, 350));
      const mounted = await readFrames();
      mounted.forEach(watch);
      const found = mounted.find(frame => frame.family === family && frame.rendered === "1" && pick(frame));
      if (found) return found;
    }
    return undefined;
  };
  const shoot = async (family: string, name: string, pick: (frame: FrameState) => boolean = () => true): Promise<FrameState | undefined> => {
    if (!(await bringInto(family, pick))) return undefined;
    let rect: { x: number; y: number; width: number; height: number } | null = null;
    let found: FrameState | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      found = (await readFrames()).find(frame => frame.family === family && pick(frame));
      rect = found ? await rectFor(found) : null;
      if (!rect) break;
      await browser!.evaluate(`${scroller}.scrollBy(0, ${Math.round(rect.y + rect.height / 2 - 450)})`);
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    found = (await readFrames()).find(frame => frame.family === family && pick(frame));
    rect = found ? await rectFor(found) : null;
    if (!rect || rect.width < 10) return found;
    await save(name, { x: Math.max(0, rect.x - 8), y: Math.max(0, rect.y - 8), width: rect.width + 16, height: Math.min(rect.height + 16, 900 - Math.max(0, rect.y - 8)) });
    return found;
  };

  // ---- turn 1: the job ------------------------------------------------------------
  const duringFirst = async (now: FrameState[]) => {
    const up = now.find(frame => frame.family === "up");
    await shotOnce("t3-sandbox-creating.png", Boolean(up && up.mode === "progress" && up.sandbox && up.sandbox.state === "creating"));
    await shotOnce("t3-sandbox-building.png", Boolean(up && up.mode === "progress" && up.refreshCount >= 1 && /Building/.test(Object.values(up.rows).map(row => row.status).join(" "))));
  };
  const first = await settle("turn 1", 20, duringFirst);
  let attempt = first;
  if (first.settled && !transcript(base, threadId).some(step => step.tool.startsWith("railway_"))) {
    // Other agents restart raildev's services tonight, and a thread can also give up before touching a tool
    // (the owner's own, unrelated `railway` server is listed as failed in every session). One fresh thread, once.
    note("turn 1, first thread: no railway tool was called; starting one fresh thread", oneLine(replies().at(-1) ?? "", 260));
    await room.quiet();
    const again = t3(base, project, "thread start", "--provider", "claudeAgent", "--model", model, "--json", project, PROMPT_JOB);
    try {
      threadId = JSON.parse(again.stdout).threadId ?? threadId;
    } catch {
      // The checks below report the first thread.
    }
    threads = 2;
    await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);
    attempt = await settle("turn 1 (second thread)", 20, duringFirst);
  }
  timings.turn1Seconds = attempt.seconds;
  let thread = shown?.thread;
  check("turn 1: `t3 thread show` reports the turn completed", attempt.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${attempt.seconds}s model=${thread?.model}${threads > 1 ? " (second thread)" : ""}`);
  mkdirSync(join(HERE, "out"), { recursive: true });

  // ---- the transcript ---------------------------------------------------------------
  let steps = transcript(base, threadId);
  const railway = () => steps.filter(step => step.tool.startsWith("railway_"));
  const stepLine = (step: ToolCall) => `${step.tool} ${oneLine(typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {}), 150)} → ${oneLine(step.output, 110)}`;
  console.log(`\n      turn 1: ${steps.length} steps`);
  for (const step of steps) console.log(`        ${stepLine(step)}`);
  const everyTrace = () => (existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []);
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && JSON.stringify(step.input ?? "").includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway) && everyTrace().some(entry => entry.resource === "skill://railway/SKILL.md"), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const others = steps.filter(step => step.kind === "tool" && !step.tool.startsWith("railway_") && !/ReadMcpResource|ToolSearch|^Read$|^Glob$|^Grep$/.test(step.tool)).map(step => step.tool);
  note("other tools the agent used", [...new Set(others)].join(", ") || "none");
  note("skills loaded through Claude Code's own Skill tool", steps.filter(step => step.tool === "Skill").map(step => String(step.input?.skill ?? "")).join(", ") || "none");
  const ups = railway().filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  check("transcript: railway_up was called with target=sandbox", firstUp?.input?.target === "sandbox", oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 150));
  // What the model may choose (ruling of 2026-12-07, on Sonnet's choice of ["api","hello","web"]; the small model this
  // was written on asked for the api alone): the api, and beyond it only what the plan says the api references. A
  // model that takes everything fails; so does one that leaves the api out. The plan is asked here, for the api alone.
  const chosen = onlyOf(firstUp?.input);
  const apiAlone = spawnSync(join(REPO, "bin", "rlocal"), ["plan", "--only", "api", "--json"], { cwd: project, encoding: "utf8", env: { ...process.env, RLOCAL_INSTANCE: "t3-sandbox-plan", NO_COLOR: "1" } });
  let apiReferences: string[] = [];
  let follows: string[] = [];
  let planRead = false;
  try {
    const plan = JSON.parse(apiAlone.stdout).plan;
    apiReferences = [...new Set<string>(plan.offRefs.filter((ref: any) => ref.service === "api").map((ref: any) => String(ref.target)))];
    follows = [...plan.services.map((service: any) => String(service.name)), ...plan.buckets.map((bucket: any) => String(bucket.name))];
    planRead = true;
  } catch {
    // The check below says the plan could not be read.
  }
  const inSlice = (name: string) => chosen.includes(name);
  check("transcript: it chose a slice: the api, without the worker and the heartbeat, and beyond the api only what the plan says the api references (its databases follow)", planRead && inSlice("api") && !inSlice("worker") && !inSlice("heartbeat") && chosen.every(name => name === "api" || apiReferences.includes(name) || follows.includes(name)), `${JSON.stringify(chosen)}; the plan for the api alone: ${planRead ? `the api references ${apiReferences.join(", ") || "nothing"} outside it; ${follows.filter(name => name !== "api").join(", ")} follow` : `not read (${oneLine(apiAlone.stderr || apiAlone.stdout, 120)})`}`);
  if (withData) check("transcript: it asked for db on a fork of the environment's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  const plannedFirst = railway().findIndex(step => step.tool === "railway_plan") !== -1 && railway().findIndex(step => step.tool === "railway_plan") < railway().findIndex(step => step.tool === "railway_up");
  note("planned before starting", plannedFirst);
  const statuses = () => railway().filter(step => step.tool === "railway_status");
  const readyStatus = statuses().find(step => /: READY\./.test(step.output));
  // The status's preview line names every service with an address ("preview: web https://…  api https://…"): one of
  // them must be a service of the chosen slice, at its own HTTPS address. The server's trace keeps no text of a
  // result (only the tool, its phase and the result's size), so the text is T3's stored copy; the trace's own word
  // for that call and the two sizes are in the detail, so a stored copy that was cut short can be told from a line
  // the status never had.
  const previews = [...(readyStatus?.output.match(/^\s*preview: (.*)$/m)?.[1] ?? "").matchAll(/(\S+) (https:\/\/[A-Za-z0-9.-]+)/g)].map(match => ({ name: match[1]!, url: match[2]! }));
  const sliceAddress = previews.find(preview => inSlice(preview.name) && new RegExp(`^https://${preview.name}-[0-9a-f]+\\.up\\.railway-develop\\.app$`).test(preview.url));
  const tracedReady = everyTrace().filter(entry => entry.tool === "railway_status" && entry.phase === "ready").at(0);
  check("transcript: railway_status reached READY, naming the sandbox and the HTTPS address of a service in the slice", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output) && sliceAddress), `${statuses().length} status call(s); ${oneLine(readyStatus?.output.match(/Runs in sandbox[^;]*/)?.[0] ?? statuses().at(-1)?.output ?? "", 110)}; preview: ${previews.map(preview => `${preview.name} ${preview.url}`).join("  ") || "no preview line in the stored text"}; stored ${readyStatus?.output.length ?? 0} chars; the server's trace: ${tracedReady ? `phase ready, a result of ${tracedReady.chars} chars` : "no status call with phase ready"}`);
  check("transcript: that status began by saying where the agent's workspace is: the sandbox, edited with the workspace tools, not with its own file tools", Boolean(readyStatus && /Your workspace is sandbox [^\n]*workspace tools/.test(readyStatus.output) && /The sandbox is the workspace: the code is in it/.test(readyStatus.output)), oneLine(readyStatus?.output.split("\n")[0] ?? "no READY railway_status", 200));
  const failedStatus = statuses().find(step => /: FAILED\./.test(step.output));
  if (failedStatus) note("a railway_status reported FAILED", oneLine(failedStatus.output, 900));
  const errored = railway().filter(step => step.status !== undefined && !/completed|success/i.test(String(step.status)));
  if (errored.length) note("railway calls that did not complete", errored.map(step => `${step.tool} ${JSON.stringify(step.input)}: ${oneLine(step.output, 240)}`).join(" || "));
  const checked = railway().filter(step => step.tool === "railway_check");
  // The check is the sandbox's own daemon's (mcp/workspace.ts checkRanSaid): run now, or answered from its record of this same generation.
  const BY_DAEMON = /Every probe was RUN NOW by the sandbox's own daemon|NOT RUN AGAIN: the sandbox's daemon answered from its own record/;
  check("transcript: railway_check passed every check, run by the sandbox's own daemon", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output) && BY_DAEMON.test(step.output)), oneLine(`${checked.at(-1)?.output.match(/Wiring:.*/)?.[0] ?? "no railway_check call"} ${checked.at(-1)?.output.match(BY_DAEMON)?.[0] ?? ""}`, 130));
  const curled = steps.filter(step => step.kind === "shell" && /curl\b.*up\.railway-develop\.app\/health/.test(String(step.input)));
  // What an agent does after the check passes varies from run to run, so this is reported, not required.
  note("the agent requested the health route on the sandbox's address itself, in turn 1", curled[0] ? `${oneLine(String(curled[0].input), 90)} → ${oneLine(curled[0].output, 60)}` : "no: it relied on the wiring check's own GET /health");
  const downs = railway().filter(step => step.tool === "railway_down");
  check("transcript: asked to leave it running, it did not stop or delete the sandbox", downs.length === 0, downs.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  check("transcript: the sandbox results tell the model what is on screen, and status draws nothing", ups.every(step => step.app && /On screen:/.test(step.output)) && statuses().every(step => !step.app), `${ups.length} up frame(s), ${statuses().length} status call(s) with none`);
  const rawSteps = () => spawnSync("sqlite3", ["-readonly", join(base, "userdata", "statev2.sqlite"), `select payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}'`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "";
  // After a start from an automatic template (taken for its built images) the line adds that the data is the
  // environment's as it was when this sandbox was created and that nothing of it is the template's: both forms say
  // what this check is for, the fork of the environment's volume and the credentials by name.
  // (The preview line's addresses are read up to the end of the host: T3 stores a long result with its line breaks
  // escaped, which left a backslash on the last address of the line.)
  if (withData && readyStatus) check("transcript: the status says the data is a fork and whose credentials it uses, and the password appears nowhere in the thread", /data: db runs on a copy-on-write fork of the environment's db volume(?: as it was when this sandbox was created \(nothing of the data is the template's\))?, mounted at \/data\/db, with the credentials that data was created with \(POSTGRES_PASSWORD\)/.test(readyStatus.output) && sourcePassword !== "" && !rawSteps().includes(sourcePassword) && !JSON.stringify(shown ?? "").includes(sourcePassword), oneLine(readyStatus.output.match(/data: db[^.]*\./)?.[0] ?? "", 320));
  const reply1 = replies().at(-1) ?? "";
  note("turn 1 reply", oneLine(reply1, 700));
  check("the agent's reply gives the sandbox address", /https:\/\/api-[0-9a-f]+\.up\.railway-develop\.app/.test(replies().join("\n")), oneLine(reply1.match(/https:\/\/api-[^\s)`*]+/)?.[0] ?? "no address in the reply", 80));

  // ---- the sandbox itself, asked directly ---------------------------------------------
  const recordFile = join(project, ".railway", "local", "sandbox.raildev.json");
  const record = (): Saved | undefined => (existsSync(recordFile) ? (JSON.parse(readFileSync(recordFile, "utf8")) as Saved) : undefined);
  const saved = record();
  if (!check("a sandbox is recorded for the project, in the environment it was pointed at", Boolean(saved?.id) && saved?.environment === environment, saved?.id ? `${saved.id}, ${saved.size?.cpu} vCPU / ${saved.size ? (saved.size.memoryMb / 1024).toFixed(1) : "?"} GB, ${saved.region}` : "no sandbox.raildev.json")) return;
  const box = { id: saved!.id, project: projectId, environment, domains: saved!.domains };
  const sh = (target: { id: string }, command: string, timeoutMs = 90_000) => execIn(project, { ...box, id: target.id }, command, { timeoutMs });
  const facts = await sh(box, `echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(facts.output) ?? [];
  // The size is the agent's to choose (mcp/server.ts: small 2 vCPU / 2 GB, medium 2 / 4, large 4 / 8; left out: large). What is
  // checked is that the machine is the size that was asked for and that the record says what the machine reports; none is 1 vCPU.
  const askedSize = typeof firstUp?.input?.size === "string" ? (firstUp.input.size as string) : "large";
  const wanted = ({ small: { cpu: 2, mb: 1500 }, medium: { cpu: 2, mb: 3000 }, large: { cpu: 4, mb: 5500 } } as Record<string, { cpu: number; mb: number }>)[askedSize] ?? { cpu: 2, mb: 1500 };
  // Two figures for memory, both the machine's own, and they differ: what it reports at its first exec (the record:
  // 7891 MB for a large) and MemTotal in /proc/meminfo after the bring-up (5843 MB for a large, on 2026-12-05 and on
  // 2026-12-07 alike). Why about 2 GB go between the two is not known (docs/speed/sandbox.md). The bound is on the
  // second, as measured (large above 5500 MB; an earlier 6000 was sized from the nominal 8 GB and was never true),
  // and the report keeps both so the gap stays visible.
  // Shake-out: was each service's running image built from this run's code? (Recorded, not asserted.)
  const provenance = provenanceOf((await sh(box, IMAGE_PROVENANCE, 120_000).catch(() => ({ output: "" }))).output, startedAt, saved!.template);
  observations.imageProvenance = provenance;
  console.log(`INFO  base: started from template: ${provenance.template}; images created before this run began: ${provenance.builtBeforeTheRun.join(", ") || "none"}; code differing from the workspace: ${provenance.differentCode.join(" | ") || "none"}\n${[...provenance.containers, ...provenance.code].map(line => `        ${line}`).join("\n")}`);
  observations.memory = { asked: askedSize, vcpu: Number(cpus), firstExecMb: saved!.size?.memoryMb ?? null, memTotalAfterBringUpMb: Number(memory) };
  // The up's own line for each forked volume, as the MCP server's job log has it (names only, never a value), and
  // what the record holds: which of the two says the credentials were taken over settles why a status does not
  // name them (the names not computed, or the record read before the up wrote them).
  {
    const dir = join(project, ".railway", "local", "mcp");
    const lines: string[] = [];
    for (const name of existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".log")) : []) {
      for (const line of readFileSync(join(dir, name), "utf8").split("\n")) if (/uses the credentials its data was created with|has none of the generated credentials/.test(line)) lines.push(`${name}: ${redact(line.replace(/\u001b\[[0-9;]*m/g, "").trim())}`);
    }
    observations.upCredentials = { upLines: lines, record: Object.fromEntries(Object.entries(saved!.volumes ?? {}).map(([name, volume]) => [name, volume.credentials ?? null])) };
    note("the up's own line for the forked data's credentials, and the record", `${lines.length ? lines.map(line => oneLine(line, 200)).join(" | ") : "no such line in the MCP server's job logs"}; record: ${JSON.stringify((observations.upCredentials as { record: unknown }).record)}`);
  }
  check("sandbox: a Linux VM of the size that was asked for (large when the agent names none: 4 vCPU and more than 5500 MB MemTotal after the bring-up; never 1 vCPU), and the record says what the machine reports", Number(cpus) === wanted.cpu && Number(memory) > wanted.mb && (saved!.size === undefined || saved!.size.cpu === Number(cpus)), `asked: ${typeof firstUp?.input?.size === "string" ? askedSize : "no size (large)"}; ${cpus} vCPU, ${memory} MB MemTotal after the bring-up (bound: above ${wanted.mb}); recorded at its first exec ${saved!.size ? `${saved!.size.cpu} vCPU / ${saved!.size.memoryMb} MB` : "nothing"}`);
  const ps = await sh(box, `docker ps --format '{{.Names}} {{.State}} {{.Status}}'`);
  const running = ps.output.split("\n").filter(line => / running /.test(line));
  const healthy = (name: string) => running.filter(line => new RegExp(`^launchpad-${name}-\\d+ `).test(line) && /\(healthy\)/.test(line)).length;
  // How many api containers answer is the daemon's to decide (a service that takes edits as a dev server runs it in its own container): at least one.
  check("sandbox: api, db and cache containers are running and healthy there", healthy("api") >= 1 && healthy("db") === 1 && healthy("cache") === 1, `api ${healthy("api")} (the definition asks for 2 replicas), db ${healthy("db")}/1, cache ${healthy("cache")}/1; ${running.length} running`);
  // Since a check runs a production set beside the dev servers (containers named launchpad-v-…), both sets are read:
  // neither may hold a container for a service outside the chosen slice, and the production set holds only services
  // of the slice (and the router in front of them); it shares the dev servers' stores and has none of its own.
  const outside = ["api", "web", "worker", "hello", "heartbeat"].filter(name => !inSlice(name));
  const names = ps.output.split("\n").map(line => line.split(" ")[0]!).filter(Boolean);
  const serviceOf = (container: string) => container.replace(/^launchpad-(v-)?/, "").replace(/-\d+$/, "");
  const strays = names.filter(name => outside.includes(serviceOf(name)));
  const beside = names.filter(name => name.startsWith("launchpad-v-"));
  check("sandbox: no container, among the dev servers or in the production set a check runs beside them, for a service outside the chosen slice; the production set holds only services of the slice", outside.length > 0 && strays.length === 0 && beside.every(name => inSlice(serviceOf(name)) || serviceOf(name) === "railway-router"), `slice ${JSON.stringify(chosen)}; outside it: ${outside.join(", ")}; ${strays.length ? `STRAY: ${strays.join(", ")}; ` : ""}${running.map(line => line.split(" ")[0]).join(", ")}`);
  const cli = await sh(box, `cd /work/launchpad* && NO_COLOR=1 /opt/rlocal/bin/rlocal check --json`, 180_000);
  let cliResults: Array<{ ok: boolean }> = [];
  try {
    cliResults = JSON.parse(cli.output.slice(cli.output.indexOf("["), cli.output.lastIndexOf("]") + 1));
  } catch {
    // Reported below.
  }
  check("sandbox: `rlocal check`, run there by the harness itself, passes", cliResults.length > 0 && cliResults.every(result => result.ok), cliResults.length ? `${cliResults.filter(result => result.ok).length}/${cliResults.length}` : oneLine(cli.output, 160));
  const apiUrl = `https://${saved!.domains.api?.split("@")[0]}`;
  const health = httpsGet(`${apiUrl}/health`);
  check("https: GET /health on the sandbox's api domain from this Mac answers 200 with the changed body, TLS verified", health.status === 200 && health.tls === "0" && /"ok":\s*true/.test(health.body), `HTTP ${health.status} from ${health.ip}, TLS verify ${health.tls}, body ${oneLine(health.body, 40)} (${apiUrl})`);
  const remoteSource = await sh(box, `cd /work/launchpad* && echo "branch $(git rev-parse --abbrev-ref HEAD) head $(git rev-parse HEAD) uncommitted $(git status --porcelain --untracked-files=all | wc -l | tr -d ' ')"; grep -c 'Response.json({ ok: true })' apps/api/src/index.ts; ls .mcp.json .claude 2>&1 | head -2`);
  check("workspace: the code in the sandbox is a git repository on a branch of its own, at the commit the copy was seeded from, with the person's change in it (.mcp.json and .claude are not there)", new RegExp(`^branch \\S+ head ${seededHead} uncommitted \\d+\\n1\\b`).test(remoteSource.output.trim()) && /No such file/.test(remoteSource.output), oneLine(remoteSource.output, 200));

  // ---- the data: the source's rows, readable; writes stay in the sandbox ----------------
  const sql = (target: { id: string }, statement: string) => sh(target, `docker exec launchpad-db-1 psql -U postgres -d railway -v ON_ERROR_STOP=1 -Atc ${JSON.stringify(statement)} 2>&1`);
  const counts = async (target: { id: string }) => (await sql(target, COUNTS)).output.trim().split("\n").pop() ?? "";
  const writes = async (target: { id: string }) => (await sql(target, "select note from sandbox_writes order by 1")).output.trim().split("\n").filter(Boolean);
  if (withData) {
    const mount = await sh(box, `docker inspect launchpad-db-1 --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\\n"}}{{end}}'; mountpoint /data/db; findmnt -n -o FSTYPE,SIZE /data/db`);
    check("data: the db container's data directory is the forked volume mounted at /data/db, a filesystem of its own", /\/data\/db -> \/var\/lib\/postgresql\/data/.test(mount.output) && /\/data\/db is a mountpoint/.test(mount.output), oneLine(mount.output, 160));
    const inSandbox = await counts(box);
    check("data: the source's rows are readable in the sandbox (2,000 customers, 20,000 orders, the seeded sum)", inSandbox === SEEDED, inSandbox);
    const apiStatus = httpsGet(`${apiUrl}/api/status`);
    check("data: the api logs in to that database with the credentials the data was created with", apiStatus.status === 200 && /"postgres":\s*\{[^}]*"ok":\s*true/.test(apiStatus.body), `HTTP ${apiStatus.status} ${oneLine(apiStatus.body.match(/"postgres":\{[^}]*\}/)?.[0] ?? apiStatus.body, 100)}`);
    const wrote = await sql(box, "create table sandbox_writes (note text); insert into sandbox_writes values ('written in the sandbox'); delete from orders where id <= 100; select count(*) from orders");
    const after = verifySource();
    check("data: writes in the sandbox (a new table, 100 orders deleted) are absent from the source", wrote.status === 0 && /19900\s*$/.test(wrote.output.trim()) && after.ok, `sandbox now has ${wrote.output.trim().split("\n").pop()} orders; source: ${after.detail}`);
  }

  // ---- the frames of turn 1 ------------------------------------------------------------------
  await bringInto("up");
  await waitFor("the bring-up frame to be current", 40_000, async () => {
    (await readFrames()).forEach(watch);
    return [...final.values()].some(frame => frame.family === "up" && frame.mode !== "progress");
  }, 500).catch(() => undefined);
  const upFrame = await shoot("up", "t3-sandbox-ready.png", frame => frame.mode === "ready");
  const bring = upFrame ?? [...final.values()].find(frame => frame.family === "up");
  note("bring-up frame while the turn ran", `modes ${live.upModes.join(" > ") || "none"}; sandbox ${live.sandboxStates.join(" > ") || "none"}; ${live.upRefreshes} self-refresh(es)`);
  check("bring-up frame: followed the sandbox from being created to running, by itself, through the host", live.sandboxStates.includes("creating") && live.upModes.includes("progress") && bring?.mode === "ready" && live.upRefreshes >= 3 && bring.source === "refresh", `sandbox states seen: ${live.sandboxStates.join(" > ")}; ${live.upRefreshes} self-refreshes; now ${bring?.mode}, "${oneLine(bring?.barState ?? "", 30)}"`);
  check("bring-up frame: the stages before the services were drawn (create, prepare, start)", [...live.sandboxSteps].some(text => /Create sandbox:active/.test(text)) && [...live.sandboxSteps].some(text => /Prepare sandbox:(active|done)/.test(text) && /Start slice:active/.test(text)), [...live.sandboxSteps].slice(-2).join("  ||  "));
  check("bring-up frame: the api was seen building inside before it read Online", [...live.rowStatuses].some(status => /^api (Building|Queued|Deploying|Running pre-deploy)/.test(status)) && bring?.rows.api?.status === "Online", [...live.rowStatuses].filter(status => status.startsWith("api ")).join(", "));
  check("bring-up frame: it says it is a sandbox, with its id, size and region", bring?.sandbox?.id === saved!.id && bring.sandbox.size.startsWith(`${cpus} vCPU`) && bring.sandbox.region === saved!.region && bring.sandbox.state === "running", oneLine(bring?.sandbox?.text ?? "no sandbox strip", 120));
  // Which row leads is the frame's to decide from the slice (web, when the slice has it; the api when alone): the
  // row that leads carries its whole address, and the api's row carries the api's.
  const leadName = bring?.rowOrder[0] ?? "";
  const leadUrl = saved!.domains[leadName] ? `https://${saved!.domains[leadName]!.split("@")[0]}` : "";
  check("bring-up frame: the row that leads is a service of the slice with its whole HTTPS preview address and a copy button, and the api's row has the api's whole address", inSlice(leadName) && bring?.rows[leadName]?.lead === true && leadUrl !== "" && bring.rows[leadName]!.urlText === leadUrl && bring.rows.api?.urlText === apiUrl && bring.copyButton?.shown === true, `first row ${leadName} ${bring?.rows[leadName]?.urlText}; api ${bring?.rows.api?.urlText}`);
  check("bring-up frame: a link to the dashboard's panel for this sandbox", (bring?.sandbox?.panel ?? "") === `https://railway-develop.com/project/${projectId}/sandboxes/${saved!.id}/panel?environmentId=${environment}&tab=preview`, oneLine(bring?.sandbox?.panel ?? "none", 130));
  if (withData) check("bring-up frame: db is shown on a fork of the environment's volume, with its credentials named and not shown", Boolean(bring?.sandbox?.volumes.some(text => /^db: db runs on a fork of the environment's db volume/.test(text) && /credentials/.test(text))) && /fork of the environment's db volume/i.test(bring?.rows.db?.sub ?? ""), `${oneLine(bring?.sandbox?.volumes[0] ?? "", 110)}; row: ${bring?.rows.db?.sub}`);
  const panel = bring?.sandbox?.panel ? spawnSync("curl", ["-s", "-m", "20", "-o", "/dev/null", "-w", "%{http_code}", bring.sandbox.panel], { encoding: "utf8" }).stdout : "";
  note("dashboard panel URL, requested from this Mac", panel ? `HTTP ${panel} (the page is behind the dashboard's login; this only shows the route answers)` : "not requested");
  const verify = await shoot("check", "t3-sandbox-verification.png");
  check("verification frame: a passing verdict, every check listed, and that it was checked inside the sandbox", verify?.verdict === "pass" && /^Wiring verified/.test(verify.verdictText) && /sandbox/.test(verify.verdictSub) && verify.evidence.length === cliResults.length && verify.evidence.every(entry => entry.ok), verify ? `${oneLine(verify.verdictText, 60)}; "${oneLine(verify.verdictSub, 60)}"; ${verify.evidence.length} rows` : "no verification frame");
  check("no frame cuts a label short, and every frame is set in Inter", [...final.values()].every(frame => frame.clipped.length === 0 && frame.inter === "loaded"), [...final.values()].map(frame => `${frame.family}:${frame.clipped.join("|") || "ok"}`).join(" "));
  await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`);
  await new Promise(resolve => setTimeout(resolve, 600));
  await save("t3-sandbox-thread.png");

  // ---- turn 2: a change asked for in plain words, made in the sandbox ------------------------------
  if (withEdit) {
    const marker = MARKER;
    const before = steps.length;
    await room.quiet();
    if (check("turn 2: the person asks for a change to the health route, in plain words", await send(PROMPT_EDIT), PROMPT_EDIT)) {
      const second = await settle("turn 2", 15, async () => {});
      timings.turn2Seconds = second.seconds;
      thread = shown?.thread;
      steps = transcript(base, threadId);
      const mine = steps.slice(before);
      console.log(`\n      turn 2: ${mine.length} steps`);
      for (const step of mine) console.log(`        ${stepLine(step)}`);
      check("turn 2: the turn completed", second.settled && thread?.status === "completed", `status=${thread?.status} ${second.seconds}s`);
      const again = mine.filter(step => step.tool === "railway_up");
      note("turn 2: what the agent did", `${mine.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ") || "no railway tool"}; ${mine.filter(step => step.kind === "shell" && /curl/.test(String(step.input))).length} curl(s); ${again.length} railway_up${again.some(step => step.input?.target === "local") ? " (one to the WRONG target)" : ""}`);
      // The change is made where the code is: in the sandbox, with the workspace tools.
      const wrote = mine.filter(step => /^railway_(edit|write)$/.test(step.tool) && JSON.stringify(step.input ?? "").includes(marker));
      const ranThere = mine.filter(step => step.tool === "railway_run" && JSON.stringify(step.input ?? "").includes(marker));
      check("turn 2: the agent made the change in the sandbox, with the workspace tools", wrote.length + ranThere.length > 0, `${wrote.length} railway_edit or railway_write call(s) carrying the marker, ${ranThere.length} railway_run; first: ${oneLine(JSON.stringify((wrote[0] ?? ranThere[0])?.input ?? "none"), 160)}`);
      const inWorkspace = await sh(box, `cd /work/launchpad* && grep -c '${marker}' apps/api/src/index.ts; git status --porcelain --untracked-files=all | head -8`);
      check("workspace: the marker is in the api's source in the sandbox, as a change in its repository", /^1\b/.test(inWorkspace.output.trim()) && /apps\/api\/src\/index\.ts/.test(inWorkspace.output), oneLine(inWorkspace.output, 160));
      // How the edit went live is the daemon's to say (a dev server, a restart on the mounted tree, or a production image): reported, not required.
      // The words are the product's (mcp/workspace.ts describeModes and the edit's own confirmation).
      const how = mine.map(step => step.output.match(/api (takes it in its dev server|is restarted on it|is rebuilt for it)[^\n]*/)?.[0] ?? step.output.match(/Generation \d+ is live in every service this edit touches[^\n]*/)?.[0] ?? step.output.match(/made live with no build[^\n]*/)?.[0]).find(Boolean);
      note("turn 2: how the tools said the api takes an edit", how ? oneLine(how, 220) : "no result of this turn said it");
      check("turn 2: the agent confirmed the new version itself, on the sandbox, and did not move to this machine", mine.some(step => (step.kind === "shell" && /curl\b.*up\.railway-develop\.app/.test(String(step.input)) && step.output.includes(marker)) || (step.tool === "railway_run" && step.output.includes(marker)) || step.tool === "railway_check") && !again.some(step => step.input?.target === "local"), oneLine(replies().at(-1) ?? "", 160));
      // The person looks the moment the agent says it is done; a change still going live is waited for, and said.
      const replied = Date.now();
      let served = httpsGet(`${apiUrl}/health`);
      const atReply = served.status === 200 && served.body.includes(marker);
      for (let waited = 0; waited < 90 && !(served.status === 200 && served.body.includes(marker)); waited += 3) {
        await new Promise(resolve => setTimeout(resolve, 3000));
        served = httpsGet(`${apiUrl}/health`);
      }
      check("turn 2: the sandbox serves the changed route on the same address", served.status === 200 && served.body.includes(marker), `HTTP ${served.status} ${oneLine(served.body, 70)}${atReply ? "; true the moment the turn ended" : served.body.includes(marker) ? `; NOT yet true when the agent replied (true ${Math.round((Date.now() - replied) / 1000)} s later)` : ""}`);
      check("turn 2: the same sandbox, not a new one", record()?.id === saved!.id, record()?.id ?? "no record");
      if (withData) check("turn 2: the data survived the change (the sandbox's own writes are still there)", (await writes(box)).includes("written in the sandbox") && /\|19900\|/.test(await counts(box)), await counts(box));
      note("turn 2 reply", oneLine(replies().at(-1) ?? "", 500));
    }
  }

  // ---- turn 3: fork ------------------------------------------------------------------------------------
  if (withFork) {
    if (withData) await sql(box, "insert into sandbox_writes values ('written before the fork')");
    const before = steps.length;
    await room.quiet();
    if (check("turn 3: the person asks for two forks, in plain words", await send(PROMPT_FORK), PROMPT_FORK)) {
      const third = await settle("turn 3", 20, async now => {
        const tree = now.find(frame => frame.family === "forks");
        await shotOnce("t3-sandbox-forks-live.png", Boolean(tree && tree.forks.some(fork => fork.state === "starting" || fork.state === "forking") && tree.forks.length >= 2));
      });
      timings.turn3Seconds = third.seconds;
      thread = shown?.thread;
      steps = transcript(base, threadId);
      const mine = steps.slice(before);
      console.log(`\n      turn 3: ${mine.length} steps`);
      for (const step of mine) console.log(`        ${stepLine(step)}`);
      check("turn 3: the turn completed", third.settled && thread?.status === "completed", `status=${thread?.status} ${third.seconds}s`);
      const forkCalls = mine.filter(step => step.tool === "railway_fork");
      // The tool offers both ways to ask for several forks in one call ("count, or labels to name them"): two by
      // count, or exactly two labels. (Sonnet names them, 2026-12-07: {"labels":["approach-a","approach-b"]}; the
      // small model this check was written on gave a count.)
      const asked = forkCalls[0]?.input as { count?: unknown; labels?: unknown } | undefined;
      const twoForksAsked = Number(asked?.count) === 2 || (asked?.count === undefined && Array.isArray(asked?.labels) && asked.labels.length === 2);
      check("turn 3: the agent called railway_fork for two forks", forkCalls.length === 1 && twoForksAsked && Boolean(forkCalls[0]!.app), forkCalls.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_fork call");
      const lastStatus = mine.filter(step => step.tool === "railway_status").at(-1);
      // Both fork lines must be in the status result itself (ruling 2026-12-07: the old allowance, one stored line and
      // a reply naming both addresses, is gone; on fb849eb both lines were in what T3 stored).
      // A fork's line carries the address of the service that leads its slice (web's when the slice has web), so
      // any service's address counts; each must be its own. The trace keeps no result text, so this is T3's stored copy.
      const forkLines = [...(lastStatus?.output ?? "").matchAll(/\S+\s+READY\s+(https:\/\/[a-z0-9-]+-[0-9a-f]+\.up\.railway-develop\.app)/g)].map(match => match[1]!);
      const listed = new Set(forkLines).size;
      const told = (record()?.forks ?? []).filter(fork => Object.values(fork.domains).some(domain => (replies().at(-1) ?? "").includes(String(domain).split("@")[0]!))).length;
      check("turn 3: railway_status told the model both forks are READY, each with its own address", /Forks of sandbox [0-9a-f-]{36}: 2\./.test(lastStatus?.output ?? "") && listed === 2, `${listed} fork line(s), each at its own address, in the status result as T3 stored it; the reply names ${told} of 2 fork addresses`);
      const forks = record()?.forks ?? [];
      // Shake-out: the same record of images and code on each fork (recorded, not asserted).
      const forkProvenance: Record<string, ReturnType<typeof provenanceOf>> = {};
      for (const fork of forks) forkProvenance[fork.label] = provenanceOf((await sh(fork, IMAGE_PROVENANCE, 120_000).catch(() => ({ output: "" }))).output, startedAt, record()?.template);
      observations.imageProvenanceForks = forkProvenance;
      for (const [label, each] of Object.entries(forkProvenance)) console.log(`INFO  fork ${label}: images created before this run began: ${each.builtBeforeTheRun.join(", ") || "none"}; code differing from the workspace: ${each.differentCode.join(" | ") || "none"}; ${each.containers.length} container(s), ${each.code.length} file(s) compared`);
      if (forks.length < 2) {
        const dir = join(project, ".railway", "local", "mcp");
        for (const name of existsSync(dir) ? readdirSync(dir).filter(name => /^sandbox-fork-.*\.log$/.test(name)) : []) note(`fork job ${name}`, oneLine(readFileSync(join(dir, name), "utf8").slice(-900), 900));
      }
      check("two forks are recorded, each a different sandbox with its own domains", forks.length === 2 && new Set([saved!.id, ...forks.map(fork => fork.id)]).size === 3 && new Set([saved!.domains.api, ...forks.map(fork => fork.domains.api)]).size === 3, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)} ${fork.domains.api?.split("@")[0]}`).join("; "));
      for (const fork of forks) {
        const forkHealth = httpsGet(`https://${fork.domains.api?.split("@")[0]}/health`);
        check(`fork ${fork.label}: GET /health on its own domain from this Mac answers 200`, forkHealth.status === 200 && forkHealth.tls === "0", `HTTP ${forkHealth.status}, TLS verify ${forkHealth.tls}, ${oneLine(forkHealth.body, 60)}`);
      }
      if (withData && forks.length === 2) {
        const [a, b] = forks as [typeof forks[number], typeof forks[number]];
        const expected = ["written before the fork", "written in the sandbox"];
        const [inA, inB, countA, countB] = [await writes(a), await writes(b), await counts(a), await counts(b)];
        check("forks: each sees the source's rows and everything the base wrote before the fork", JSON.stringify(inA) === JSON.stringify(expected) && JSON.stringify(inB) === JSON.stringify(expected) && /^2000\|19900\|/.test(countA) && countA === countB, `${a.label}: ${countA}, ${inA.length} sandbox rows; ${b.label}: ${countB}, ${inB.length} sandbox rows`);
        await sql(a, `insert into sandbox_writes values ('written in ${a.label}'); delete from orders where id <= 500`);
        await sql(box, "insert into sandbox_writes values ('written in the base after the fork')");
        const [baseNow, aNow, bNow] = [await writes(box), await writes(a), await writes(b)];
        const [baseCount, aCount, bCount] = [await counts(box), await counts(a), await counts(b)];
        check("forks: then they diverge: a write in one fork is in neither the base nor the other fork, and a later write in the base is in neither fork", aNow.includes(`written in ${a.label}`) && !baseNow.includes(`written in ${a.label}`) && !bNow.includes(`written in ${a.label}`) && baseNow.includes("written in the base after the fork") && !aNow.includes("written in the base after the fork") && !bNow.includes("written in the base after the fork") && /\|19500\|/.test(aCount) && /\|19900\|/.test(baseCount) && /\|19900\|/.test(bCount), `orders: base ${baseCount.split("|")[1]}, ${a.label} ${aCount.split("|")[1]}, ${b.label} ${bCount.split("|")[1]}; sandbox rows: base ${baseNow.length}, ${a.label} ${aNow.length}, ${b.label} ${bNow.length}`);
        const source = verifySource();
        check("forks: the source volume still holds exactly what was seeded", source.ok, source.detail);
      }
      await bringInto("forks");
      await waitFor("the fork tree to be current", 40_000, async () => {
        (await readFrames()).forEach(watch);
        return [...final.values()].some(frame => frame.family === "forks" && frame.forks.filter(fork => !fork.base).every(fork => fork.state === "ready") && frame.forks.length === 3);
      }, 500).catch(() => undefined);
      const tree = (await shoot("forks", "t3-sandbox-forks.png")) ?? [...final.values()].find(frame => frame.family === "forks");
      const drawn = tree?.forks ?? [];
      // The tree draws each sandbox at the address of the service that leads the slice: the three are compared on
      // that one service, each against its own record, and must differ.
      const addressOf = (domains: Record<string, string>, name: string) => (domains[name] ? `https://${domains[name]!.split("@")[0]}` : "");
      const shownService = Object.keys(saved!.domains).find(name => addressOf(saved!.domains, name) === drawn[0]?.url) ?? "";
      check("fork tree frame: the base and both forks, each Online with its own address (the same service's, across the three)", drawn.length === 3 && drawn[0]?.base === true && drawn[0].id === saved!.id && shownService !== "" && inSlice(shownService) && drawn.every(fork => fork.status === "Online") && drawn.slice(1).every(fork => forks.some(recorded => recorded.id === fork.id && addressOf(recorded.domains, shownService) === fork.url)) && new Set(drawn.map(fork => fork.url)).size === 3, `${shownService ? `on ${shownService}: ` : "the base's address is no service's recorded address: "}${drawn.map(fork => `${fork.label}=${fork.status} ${fork.url.replace(/^https:\/\//, "").slice(0, 24)}`).join("; ") || "no fork tree frame"}`);
      check("fork tree frame: it followed the forks from being taken to ready, by itself", [...live.forkStates].some(state => /:(forking|starting)$/.test(state)) && [...live.forkStates].filter(state => /:ready$/.test(state)).length >= 2 && live.forkRefreshes >= 2, `${[...live.forkStates].join(", ")}; ${live.forkRefreshes} self-refreshes`);
      // A fork is a copy of the base's disk: it carries the workspace (the repository as it stood, the turn-2 change included), not a tree sent from this machine.
      if (withEdit) {
        for (const fork of forks) {
          const there = await sh(fork, `cd /work/launchpad* && echo "head $(git rev-parse HEAD)"; grep -c '${MARKER}' apps/api/src/index.ts`);
          check(`fork ${fork.label}: its own repository carries the change made in the base before the fork`, /^head [0-9a-f]{40}\n1\b/.test(there.output.trim()), `${oneLine(there.output, 120)} (seeded at ${seededHead.slice(0, 8)})`);
        }
      }
      // How a fork's code stands against the base's is read from each one's own repository (mcp/changes.ts codeAgainstBase) and is
      // left unsaid when either did not answer in time: when it is said, it is one of these.
      const CODE_LINE = /same code as base|same commit as base|code differs from base/;
      check("fork tree frame: each fork says what sets it apart", drawn.length === 3 && drawn.slice(1).every(fork => (!withData || fork.differs.some(text => /db: its own fork of base's data/.test(text))) && fork.differs.filter(text => /\bcode\b|\bcommit\b/.test(text)).every(text => CODE_LINE.test(text))), oneLine(drawn[1]?.differs.join(" | ") ?? "", 140));
      // The record that settles a fork tree frame without its forks (2026-12-07: the server's results all carried both
      // rows, so the cause is on the page or the host): every look at the frame, and the server's own trace of every
      // call the views made (view: true) from the fork call on, each with its time. The trace carries each result's count
      // of fork rows (`forks`). Whole in the report when any of the three fork tree checks is red; a summary otherwise.
      const sinceFork = Date.parse(everyTrace().find(entry => entry.tool === "railway_fork")?.at ?? "") || 0;
      const viewCalls = everyTrace().filter(entry => entry.tool && (entry.arguments as { view?: unknown } | undefined)?.view === true && Date.parse(entry.at) >= sinceFork);
      const forkFrameRed = checks.some(entry => !entry.ok && entry.name.startsWith("fork tree frame:"));
      observations.forkFrame = {
        looks: live.forkLooks.length,
        refreshSaid: [...new Set(live.forkLooks.map(look => look.refresh || "(nothing)"))],
        sources: [...new Set(live.forkLooks.map(look => look.source || "(none)"))],
        asOf: [...new Set(live.forkLooks.map(look => look.asOf || "(live)"))],
        rowsSeen: [...new Set(live.forkLooks.map(look => look.rows.join(" ") || "(no rows)"))],
        viewCalls: viewCalls.length,
        viewCallsByTool: viewCalls.reduce<Record<string, number>>((count, entry) => ({ ...count, [`${entry.tool}${(entry.arguments as { forks?: unknown }).forks === true ? " forks" : ""}`]: (count[`${entry.tool}${(entry.arguments as { forks?: unknown }).forks === true ? " forks" : ""}`] ?? 0) + 1 }), {}),
        // The trace's own count of fork rows in each view call's result (`forks`, since 8419664), in the order asked.
        viewCallForkRows: viewCalls.map(entry => (entry.forks === undefined ? "-" : String(entry.forks))).join(" "),
        last: live.forkLooks.slice(-5),
      };
      if (forkFrameRed) {
        observations.forkFrameLooks = live.forkLooks;
        observations.forkFrameTrace = viewCalls;
      }
      note("fork tree frame: the looks and the views' calls", `${live.forkLooks.length} distinct look(s); data-refresh said ${(observations.forkFrame as any).refreshSaid.join(" / ")}; data-source ${(observations.forkFrame as any).sources.join(" / ")}; data-as-of ${(observations.forkFrame as any).asOf.join(" / ")}; ${viewCalls.length} view call(s) in the server's trace since the fork call, their results holding ${(observations.forkFrame as any).viewCallForkRows || "none"} fork row(s)${forkFrameRed ? "; RED: every look and every traced call is in the report (forkFrameLooks, forkFrameTrace)" : ""}`);
      note("fork tree frame: how each fork's code stands against the base's", drawn.slice(1).map(fork => `${fork.label}: ${fork.differs.find(text => CODE_LINE.test(text)) ?? "not said (a repository did not answer in time)"}`).join("; ") || "no fork tree frame");
      note("turn 3 reply", oneLine(replies().at(-1) ?? "", 500));
      await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`);
      await new Promise(resolve => setTimeout(resolve, 600));
      await save("t3-sandbox-thread-end.png");
    }
  }

  // The host's theme reaches the frames: one light picture of the sandbox bring-up.
  await browser.colorScheme("light");
  await new Promise(resolve => setTimeout(resolve, 900));
  await shoot("up", "t3-sandbox-light.png", frame => frame.mode === "ready");
  await browser.colorScheme("dark");
  check("screenshots saved", screenshots.length >= 4, screenshots.join(", "));
  // Door B, and the workspace is the sandbox: every change of this thread was made there. Nothing on this machine moved.
  const touched = localChanges();
  const headNow = git("rev-parse", "HEAD").trim();
  check("local: the copy on this machine is as it was when the sandbox was seeded (no file created, changed or deleted; no commit made)", touched.length === 0 && headNow === seededHead, touched.length || headNow !== seededHead ? `${touched.join(", ") || "tree unchanged"}${headNow !== seededHead ? `; HEAD moved to ${headNow.slice(0, 8)}` : ""}` : `git status is clean at ${seededHead.slice(0, 8)}`);
  if (browser.console.length > 0) note("page console errors", oneLine(browser.console.join(" | "), 300));
  writeFileSync(join(HERE, "out", "sandbox-thread.json"), redact(JSON.stringify(shown ?? {}, null, 1)));
  observations.transcript = steps.map(step => stepLine(step));
  observations.serverTrace = everyTrace().map(entry => (entry.tool ? `${entry.tool}${entry.phase ? `(${entry.phase})` : ""} ${entry.ms}ms` : `read ${entry.resource}`));
  observations.replies = replies().map(text => redact(text));
}

let tidied = false;
/** Closes the browser and the T3 server, stops any job the MCP server left, and destroys exactly what this run created. Once. */
async function tidy(): Promise<void> {
  if (tidied) return;
  tidied = true;
  await browser?.close().catch(() => {});
  await stopServer();
  // Stop any `rlocal sandbox …` job the server left running, then remove everything through the ledger.
  if (project && existsSync(join(project, ".railway", "local", "mcp"))) {
    for (const name of readdirSync(join(project, ".railway", "local", "mcp")).filter(name => /^sandbox-.*\.json$/.test(name))) {
      try {
        process.kill(-JSON.parse(readFileSync(join(project, ".railway", "local", "mcp", name), "utf8")).pid, "SIGTERM");
      } catch {
        // Finished already.
      }
    }
  }
  const recordFile = project ? join(project, ".railway", "local", "sandbox.raildev.json") : "";
  const recorded: Saved | undefined = recordFile && existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : undefined;
  const mine = recorded ? [recorded.id, ...(recorded.forks ?? []).map(fork => fork.id)].filter(Boolean) : [];
  if (keep) console.log(`      kept: sandboxes ${mine.join(", ") || "none"}${ledger ? `, ledger ${ledger}` : ""}`);
  else if (ledger) {
    // --no-data: the project is this run's own, so the ledger takes everything in it.
    const began = Date.now();
    try {
      const cleaned = await cleanup(ledger);
      const { status, projectId: id } = JSON.parse(readFileSync(ledger, "utf8"));
      const gone = await raildevGql<{ project: { deletedAt: string | null } }>(`query($id: String!) { project(id: $id) { deletedAt } }`, { id }).then(result => Boolean(result.project.deletedAt), error => /not found/i.test(String(error)));
      check("cleanup: every sandbox the run created is destroyed and its project deleted, through the ledger", status === "cleaned" && gone, `${cleaned.sandboxes} sandbox(es) destroyed, project ${cleaned.project} deleted, ledger ${status}, in ${Math.round((Date.now() - began) / 1000)}s`);
    } catch (error) {
      check("cleanup: every sandbox the run created is destroyed and its project deleted, through the ledger", false, oneLine(String(error), 300));
    }
  } else if (fixtureEnvironment) {
    // The fixture's project is not ours: destroy exactly the sandboxes this run created, by id, and nothing else.
    const began = Date.now();
    try {
      for (const id of mine) await destroySandbox(id, fixtureEnvironment);
      let left: string[] = mine;
      for (let attempt = 0; attempt < 90 && left.length; attempt += 1) {
        const live = new Set((await liveSandboxes(fixtureEnvironment)).map(sandbox => sandbox.id));
        left = mine.filter(id => live.has(id));
        if (left.length) await new Promise(resolve => setTimeout(resolve, 2000));
      }
      check("cleanup: every sandbox the run created (the base and its forks) is destroyed, by id", left.length === 0, `${mine.length} destroyed in ${Math.round((Date.now() - began) / 1000)}s: ${mine.map(id => id.slice(0, 8)).join(", ") || "none were created"}`);
      const still = await raildevGql<{ project: { name: string; deletedAt: string | null } }>(`query($id: String!) { project(id: $id) { name deletedAt } }`, { id: fixtureProject });
      const source = verifySource();
      check("cleanup: the fixture project is untouched and its source data unchanged", !still.project.deletedAt && source.ok, `${still.project.name}; ${source.detail}`);
    } catch (error) {
      check("cleanup: every sandbox the run created (the base and its forks) is destroyed, by id", false, oneLine(String(error), 300));
    }
  }
  if (temp && !keep) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  else if (temp) console.log(`      kept ${temp}`);
}
// Told to stop: the same cleanup, then the slot and the lock are released as the process exits.
room.onStop = tidy;

let crashed = false;
try {
  await main();
} catch (error) {
  crashed = true;
  check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 400));
} finally {
  await tidy();
  room.release();
}

const failed = checks.filter(candidate => !candidate.ok);
const durationMs = Date.now() - startedAt.getTime();
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(
  REPORT,
  `${JSON.stringify({ suite: "t3-sandbox", commit: repoCommit(REPO), startedAt: startedAt.toISOString(), durationMs, result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, model, threads, turns, target: "raildev sandbox", workspace: "sandbox", door: "the tools from the person's machine (B)", data: withData ? "fork of the prod fixture's Postgres volume (test/fixtures/raildev-prod.json)" : "new volumes", prompts: [PROMPT_JOB, ...(withEdit ? [PROMPT_EDIT] : []), ...(withFork ? [PROMPT_FORK] : [])], timings, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: redact(entry.detail) })), observations, screenshots }, null, 2)}\n`,
);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}  ${checks.length - failed.length}/${checks.length} checks passed in ${(durationMs / 1000).toFixed(0)}s  (report: ${relative(REPO, REPORT)})`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
