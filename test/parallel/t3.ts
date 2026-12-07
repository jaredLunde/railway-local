// Massively parallel verification, asked for in plain words in a real T3 Code thread.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/parallel/t3.ts
//        [--n 12] [--model claude-sonnet-5-5] [--size auto|default] [--max-threads 2] [--keep]
//
// --n is 12 unless said: the ledger takes this report only with twelve forks (row B7). --size auto (the default)
// leaves the sizes to the tools: the base at the tools' default, forks small (2 vCPU / 2 GB) when there are more than
// four. --size default asks for no size at all, so every sandbox is whatever the platform makes by default.
//
// The thread sits on this machine (door B) in a copy of launchpad/ (the real app) that is its own git repository with
// one commit, holding n candidate migrations (apps/api/migrations/pending/sweep-NN-*.sql). That copy is what the base
// sandbox is seeded from, once: the sandbox is the workspace, every fork carries it, and nothing on this machine is
// edited or uploaded after the seed. The agent has the Railway MCP server (mcp/server.ts) aimed at the production
// fixture's environment on raildev, and gets three plain messages: try every candidate against production's data at the
// same time; try the code three ways, each on its own copy (ledger A8); keep the one you would ship.
//
// Asserted five ways, kept apart:
//   transcript  what the agent called (T3's own rows): a sandbox on a FORK of production's db, n forks of it, one
//               candidate per fork, nothing run on this machine
//   frames      the DOM of the fork-tree MCP app frame in T3's UI: the base and n forks, each with its state
//   API         asked by this harness, not through the server: n + 1 sandboxes existed at once; each fork's Postgres is
//               in the state the candidate it ran leaves; one fork kept, the others gone
//   fixture     production's counts and checksums (the fixture's own check) unchanged
//   machine     the copy on this machine is as it was committed: no file created, changed or deleted, no commit made
//
// Safety setup is that of test/t3/sandbox.ts and test/story/t3.ts, unchanged: an isolated `t3 serve --base-dir`,
// CLAUDE_CODE_MCP_STARTUP_WAIT_MS=8000, server key `railway-dev`, Artifact/WebFetch/WebSearch denied, the real Railway
// CLI and ~/.railway out of reach, no `mcp__…` deny rule. It bills agent turns to this machine's Claude Code login:
// at most two threads per run (a second only when the first never touches a Railway tool); every thread ever started by
// this harness is counted in test/.tmp/parallel/threads.json. It destroys, by id, exactly the sandboxes its thread
// created (read from the project's own record), never the fixture.
// Holds one functional slot and the T3 thread lock for the whole run (test/harness/live.ts): a base and n forks, so
// slot 1 or 2, never 3.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { enterLive } from "../harness/live.ts";
import { Browser, findChrome, waitFor } from "../t3/cdp.ts";
import { REPO, REPORTS, SHOTS, TMP, adopt, destroy, exec, fixture, liveBoxes, rbsFaultsSince, ready, stackerFacts, variables, verifySourceUnchanged } from "./lib.ts";

const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SERVER_NAME = "railway-dev";
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];

// Six threads ran before the tools could fan out (tracker O3); four more were allowed for the run after the fixes; four
// more (two runs of at most two threads) for the filmed run with the dashboard panel, after the server's instructions
// were corrected (tracker P, 12-05 final films pass).
const MAX_THREADS_EVER = 14;
const THREADS_FILE = join(TMP, "threads.json");

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const model = option("--model", "claude-sonnet-5-5");
const N = Number(option("--n", "12"));
const size = option("--size", "auto");
const keep = args.includes("--keep");
const MAX_THREADS_PER_RUN = Number(option("--max-threads", "2"));
const startedAt = new Date();
// The commit this run is of: the ledger takes a report only with the commit it ran on (test/ledger/lib.ts, report-green `commit`).
const COMMIT = spawnSync("git", ["-C", REPO, "rev-parse", process.env.LOOP_COMMIT ?? "HEAD"], { encoding: "utf8" }).stdout.trim(); // LOOP_COMMIT: the commit whose src/, mcp/ and bin/ ran, when the harness's own checkout is test-only commits past it
const RUN = `t3-${startedAt.toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
const instance = `par${randomBytes(3).toString("hex")}`;
// The same order sweep.ts uses when there are fewer forks than candidates.
const ORDER = ["01", "03", "05", "02", "08", "10", "04", "07", "11", "09", "06", "12"];
const PENDING = join(REPO, "launchpad", "apps", "api", "migrations", "pending");
const ALL = readdirSync(PENDING).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name)).sort().map(name => name.replace(/\.sql$/, ""));
const CANDIDATES = ORDER.map(prefix => ALL.find(name => name.startsWith(`sweep-${prefix}-`))!).filter(Boolean).slice(0, N).sort();
// What sweep-measure.ts calls acceptable on production's data (measured at API level by sweep.ts; see parallel-sweep.json).
const ACCEPTABLE = new Set(["05", "06", "07", "10", "11", "12"]);

const PROMPTS = {
  sweep: `I need handles to be unique regardless of case. There are ${CANDIDATES.length} candidate migrations in apps/api/migrations/pending/sweep-*.sql (\`bun run migrations/pending/sweep-measure.ts <name>\` in the api tries one and prints one line of JSON). Try every one of them against production's data at the same time, each on its own copy, and tell me which is safe to ship and why.`,
  ways: "One more thing before I choose. On the code side I can think of three ways the api could treat a handle that only differs by case from one that is taken: refuse it with a clear error, accept it and store it lowercased, or suggest a free one. Try it all three ways, each on its own copy, and tell me which copy has which.",
  keep: "Keep the copy that ran the one you'd ship and delete the other copies. Then tell me which one you kept, and whether anything in the real environment changed.",
};

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const observations: Record<string, unknown> = {};
const screenshots: string[] = [];
const timings: Record<string, number> = {};
const gaps: string[] = [];
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 320)})` : ""}`);
  return ok;
}
const secrets: string[] = [];
const redact = (text: string): string => {
  let out = text.replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>").replace(/\/api\/assets\/[^/\s"]+/g, "/api/assets/<signed>");
  for (const value of secrets.filter(Boolean)) out = out.replaceAll(value, "<secret>");
  return out;
};
const oneLine = (text: string, max = 200): string => redact(text).replace(/\s+/g, " ").trim().slice(0, max);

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

interface ToolCall {
  kind: string;
  tool: string;
  input: any;
  output: string;
}
/** Every tool call and shell command of the thread, in order, from the rows T3's UI draws them from. */
function transcript(base: string, threadId: string): ToolCall[] {
  const database = join(base, "userdata", "statev2.sqlite");
  const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select type, payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}' and type in ('dynamic_tool', 'command_execution') order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (query.status !== 0) return [];
  return (JSON.parse(query.stdout || "[]") as Array<{ type: string; payload_json: string }>).map(row => {
    const item = JSON.parse(row.payload_json);
    if (row.type === "command_execution") return { kind: "shell", tool: "shell", input: String(item.command ?? item.input?.command ?? JSON.stringify(item.input ?? "")), output: redact(String(item.aggregatedOutput ?? JSON.stringify(item.output ?? ""))) };
    const first = item.output?.result?.content?.[0]?.text;
    return { kind: "tool", tool: String(item.toolName ?? "").replace(`mcp__${SERVER_NAME}__`, ""), input: item.input, output: redact(typeof first === "string" ? first : JSON.stringify(item.output ?? "")) };
  });
}

// ---- the sandboxes themselves, asked directly -----------------------------------------

let ENV = "";
interface State {
  users: number;
  posts: number;
  index: boolean;
  renames: number;
  renamedIds: string;
  newHandles: string;
  handleType: string;
  generatedColumn: boolean;
}
const STATE_SQL = `select (select count(*) from users) || '|' || (select count(*) from posts) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select case when to_regclass('public.handle_renames') is null then '-1||' else (xpath('/row/c/text()', query_to_xml('select count(*) || chr(124) || coalesce(string_agg(user_id::text, chr(44) order by user_id), chr(32)) || chr(124) || coalesce(string_agg(new_handle, chr(44) order by user_id), chr(32)) as c from handle_renames', false, true, '')))[1]::text end) || '|' || (select format_type(atttypid, atttypmod) from pg_attribute where attrelid = 'public.users'::regclass and attname = 'handle') || '|' || (select count(*) from pg_attribute where attrelid = 'public.users'::regclass and attname = 'handle_lower' and not attisdropped)`;
/** The state of the Postgres rlocal runs in a sandbox, read through the container's local socket. */
async function stateOf(id: string): Promise<State | undefined> {
  const ran = await exec(id, ENV, `c=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1); echo ${Buffer.from(STATE_SQL).toString("base64")} | base64 -d | docker exec -i "$c" psql -U postgres -d railway -X -At -f -`, { idempotent: true, timeoutSec: 90 }).catch(() => undefined);
  const row = ran?.exitCode === 0 ? ran.stdout.trim().split("\n").pop()!.split("|") : undefined;
  return row && row.length === 8 ? { users: Number(row[0]), posts: Number(row[1]), index: row[2] === "1", renames: Number(row[3]), renamedIds: row[4]!.trim(), newHandles: row[5]!.trim(), handleType: row[6]!, generatedColumn: row[7] === "1" } : undefined;
}
const print = (state: State | undefined) => (state ? `${state.users} users, ${state.posts} posts, ${state.index ? "index" : "no index"}, ${state.renames < 0 ? "no renames table" : `${state.renames} renames (${state.newHandles.split(",")[0]}…)`}, handle ${state.handleType}${state.generatedColumn ? ", handle_lower column" : ""}` : "unreadable");
/** Which candidates (by number) leave a copy of production's database like this one. */
function leftBy(state: State | undefined): string[] {
  if (!state) return [];
  if (state.users === 5000 && state.posts === 200000 && !state.index && state.renames < 0 && state.handleType === "text" && !state.generatedColumn) return ["01", "02"];
  if (state.users === 4996 && state.index) return state.posts < 200000 ? ["03"] : ["04"];
  if (state.users !== 5000 || state.posts !== 200000 || state.renames !== 4) return [];
  if (state.renamedIds === "17,256,1024,3003") return ["08"];
  if (state.renamedIds !== "4211,4302,4530,4777") return [];
  if (state.handleType === "citext") return ["10"];
  if (state.generatedColumn) return ["11"];
  if (!state.index) return [];
  return /_4211,/.test(`${state.newHandles},`) ? ["07"] : ["05", "06", "09", "12"];
}

interface Record_ {
  id: string;
  environment?: string;
  volumes?: Record<string, unknown>;
  forks?: Array<{ id: string; label: string; domains?: Record<string, string> }>;
}
interface ForkFrame {
  family: string;
  mode: string;
  tool: string;
  rendered: string;
  refreshCount: number;
  innerWidth: number;
  innerHeight: number;
  /** The tool whose result opened the frame. */
  opened: string;
  /** "Forks", "Comparison", "Bring-up", … */
  title: string;
  /** The words at the right of the frame's bar: "8 of 8 ready", "8 candidates · 3 passed · …". */
  bar: string;
  dense: boolean;
  /** The bring-up frame's own line about forked data. */
  dataNote: string;
  forks: Array<{ label: string; id: string; state: string; status: string; url: string; differs: string[]; base: boolean; verdict: string; candidate: string; note: string; kept: boolean }>;
}
// The fork-tree part of test/t3/sandbox.ts's FRAME_READ, for the row views (mcp/app/canvas.html): a fork is a row (or,
// in the comparison's folded "ruled out" / "deleted" row, one line) carrying data-fork, data-fork-id, data-fork-state,
// data-fork-url, and data-verdict, data-candidate and data-kept when it has them. Rows are closed at rest: the frame's
// size is read first, then the sandbox row (for its line about forked data) and the comparison's folded rows are
// opened, read, and closed again before this returns.
const FRAME_READ = `(() => {
  const body = document.body;
  if (!body || !document.getElementById("frame")) return null;
  const d = body.dataset;
  const text = element => ((element && element.innerText) || "").replace(/\\s+/g, " ").trim();
  const innerWidth = window.innerWidth, innerHeight = window.innerHeight;
  const openedHere = [];
  for (let n = 0; n < 12; n++) { const closed = [...document.querySelectorAll('.r[data-sandbox] > .r-line > button.r-main[aria-expanded="false"], .r[data-fold] > .r-line > button.r-main[aria-expanded="false"]')].find(button => !openedHere.includes(button.closest(".r").dataset.row)); if (!closed) break; openedHere.push(closed.closest(".r").dataset.row); closed.click(); }
  const STATE = { forking: "Forking", starting: "Starting", ready: "Online", failed: "Failed", gone: "Deleted" };
  const seen = new Set();
  const forks = [...document.querySelectorAll("[data-fork]")].filter(fork => !seen.has(fork.dataset.fork) && Boolean(seen.add(fork.dataset.fork))).map(fork => ({ label: fork.dataset.fork, id: fork.dataset.forkId, state: fork.dataset.forkState, status: STATE[fork.dataset.forkState] || fork.dataset.forkState, url: fork.dataset.forkUrl || "", differs: [...fork.querySelectorAll("[data-differs]")].map(text), base: fork.dataset.fork === "base", verdict: fork.dataset.verdict || "", candidate: fork.dataset.candidate || "", note: fork.hasAttribute("data-note") ? (fork.getAttribute("title") || text(fork)) : text(fork.querySelector("[data-note]")), kept: fork.hasAttribute("data-kept") }));
  const read = { family: d.family || "", mode: d.mode || "", tool: d.tool || "", opened: (d.first || "").split("|")[0], rendered: d.rendered || "", refreshCount: Number(d.refreshCount || 0), innerWidth, innerHeight, title: text(document.querySelector("#bar .title")), bar: text(document.querySelector("[data-bar-state]")), dense: Boolean(document.querySelector("[data-dense]")), dataNote: text(document.querySelector("[data-sandbox-volume]")), forks };
  for (const id of openedHere) { const button = document.querySelector('.r[data-row="' + CSS.escape(id) + '"] > .r-line > button.r-main[aria-expanded="true"]'); if (button) button.click(); }
  if (openedHere.length && document.activeElement && document.activeElement.blur) document.activeElement.blur();
  return read;
})()`;

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let project = "";
let tempDir = "";
const created: string[] = [];
let threads = 0;
let turns = 0;
const replies: string[] = [];

const threadsEver = (): number => (existsSync(THREADS_FILE) ? (JSON.parse(readFileSync(THREADS_FILE, "utf8")) as Array<unknown>).length : 0);
function countThread(threadId: string): void {
  mkdirSync(TMP, { recursive: true });
  const all = existsSync(THREADS_FILE) ? (JSON.parse(readFileSync(THREADS_FILE, "utf8")) as Array<unknown>) : [];
  writeFileSync(THREADS_FILE, `${JSON.stringify([...all, { run: RUN, threadId, model, n: N, at: new Date().toISOString() }], null, 2)}\n`);
}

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

const readRecord = (): Record_ | undefined => {
  const file = join(project, ".railway", "local", "sandbox.raildev.json");
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record_) : undefined;
  } catch {
    return undefined;
  }
};

async function main(): Promise<void> {
  beat = "setup";
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools")) return;
  if (!check(`this harness has started fewer than ${MAX_THREADS_EVER} threads so far`, threadsEver() < MAX_THREADS_EVER, `${threadsEver()} so far`)) return;
  const fx = fixture();
  ENV = fx.environmentId;
  await ready();
  const before = verifySourceUnchanged();
  if (!check("production holds exactly the recorded rows before anything (the fixture's own check)", before.ok, before.detail)) return;
  const capacity = await stackerFacts();
  // Measured: a small fork running Postgres alone on this data costs its host about 0.7 GB (tracker O1); running the api
  // slice (api ×2, db, cache, router) about 1.4 GB (12 forks and a base took 19.8 GB in this harness's run 6). The base about 2.
  // Measured when a small was 1 vCPU; a small is now 2 vCPU / 2 GB, so a fork may hold up to 2 GB: what it uses is what is counted here.
  const each = 1400;
  observations.stackerBefore = capacity;
  if (!check(`the stacker has room for a base and ${N} forks with 8 GB left for the other agents`, capacity.ok && capacity.memAvailableMB - 2048 - N * each >= 8192, `${capacity.memAvailableMB} MB available, load ${capacity.load1}, ${capacity.vms} VMs; a base at up to 2 GB and ${N} forks at up to ${each} MB each`)) return;

  const temp = realpathSync(mkdtempSync(join(tmpdir(), "parallel-t3-")));
  tempDir = temp;
  const base = join(temp, "base");
  project = join(temp, "launchpad");
  mkdirSync(base);
  const app = join(REPO, "launchpad");
  cpSync(app, project, { recursive: true, filter: source => !relative(app, source).startsWith(join(".railway", "local")) || relative(app, source) === join(".railway", "local.env") });
  const pending = join(project, "apps", "api", "migrations", "pending");
  for (const name of readdirSync(pending).filter(name => /^sweep-\d\d-.*\.sql$/.test(name) && !CANDIDATES.includes(name.replace(/\.sql$/, "")))) rmSync(join(pending, name));
  // Its own git repository, as a person's checkout would be.
  const git = (...rest: string[]) => spawnSync("git", rest, { cwd: project, encoding: "utf8" });
  git("init", "-q");
  // What a real checkout of this app would ignore, rlocal's own records beside the project, and the agent's own configuration (none of it is the app).
  writeFileSync(join(project, ".gitignore"), `${existsSync(join(project, ".gitignore")) ? readFileSync(join(project, ".gitignore"), "utf8") : ""}\nnode_modules\n.railway/local/\n.railway/local.env\n.mcp.json\n.claude\n`);
  git("add", "-A");
  git("-c", "user.name=parallel", "-c", "user.email=parallel@example.com", "commit", "-q", "-m", "launchpad with the candidate migrations");
  // The IaC file imports the `railway` SDK, which the app finds in the repo's node_modules when it sits inside the repo.
  if (!existsSync(join(project, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(project, "node_modules"));
  const inTree = readdirSync(pending).filter(name => /^sweep-\d\d-.*\.sql$/.test(name));
  const seededHead = git("rev-parse", "HEAD").stdout.trim();
  check(`the directory the thread sits in is a copy of launchpad/ in its own git repository, committed and clean, with ${N} candidate migrations and the measuring script: what the sandbox is seeded from`, inTree.length === N && existsSync(join(pending, "sweep-measure.ts")) && /^[0-9a-f]{40}$/.test(seededHead) && git("status", "--porcelain", "--untracked-files=all").stdout.trim() === "", `${inTree.map(name => name.slice(6, 8)).join(" ")}; HEAD ${seededHead.slice(0, 8)}`);
  const password = (await variables(fx.projectId, ENV, fx.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
  secrets.push(password);
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(
    join(project, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RAILWAY_MCP_TRACE: join(temp, "mcp-trace.jsonl"), RLOCAL_INSTANCE: instance, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: fx.projectId, RLOCAL_RAILWAY_ENVIRONMENT: fx.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90", ...(size === "default" ? { RLOCAL_SANDBOX_SIZE: "default" } : {}) } } } }, null, 2)}\n`,
  );
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)", "Edit", "Write"], deny: ["Artifact", "WebFetch", "WebSearch", "Read(.railway/local.env)", "Bash(cat .railway/local.env:*)", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  const { RLOCAL_RAILDEV_TOKEN: _held, ...serveEnv } = process.env;
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", project], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...serveEnv, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "8000" } });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  const up = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("an isolated T3 Code server starts", up, up ? origin : oneLine(log.slice(-400), 240))) return;
  const added = t3(base, project, "project add", "--title", "launchpad", project);
  if (!check("the project is added over the CLI", added.status === 0, oneLine(added.stdout + added.stderr, 90))) return;

  let threadId = "";
  let shown: any;
  const startThread = (prompt: string): boolean => {
    const start = t3(base, project, "thread start", "--provider", "claudeAgent", "--model", model, "--json", project, prompt);
    try {
      threadId = JSON.parse(start.stdout).threadId ?? "";
    } catch {
      threadId = "";
    }
    if (threadId) {
      threads += 1;
      turns += 1;
      countThread(threadId);
    }
    return threadId !== "";
  };
  const railwayCalls = () => transcript(base, threadId).filter(step => step.tool.startsWith("railway_"));
  const readFrames = async (): Promise<ForkFrame[]> => (browser ? (await browser.frameEvaluate<ForkFrame | null>("/api/assets/", FRAME_READ).catch(() => [])).filter((frame): frame is ForkFrame => frame !== null) : []);
  const scroller = `(() => { let node = [...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } return document.scrollingElement; })()`;
  // What was seen while the turn ran: the fork tree's states, and how many of the thread's sandboxes were live at once (API).
  const live = { forkStates: new Set<string>(), forkRefreshes: 0, mostForksListed: 0, peakRunning: 0, peakAt: "" };
  let lastTree: ForkFrame | undefined;
  let askShot = false;
  let treeLiveShot = false;
  const shot = async (name: string, clip?: { x: number; y: number; width: number; height: number }): Promise<boolean> => {
    if (!browser) return false;
    try {
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(join(SHOTS, name), await browser.screenshot(clip));
      if (!screenshots.includes(`docs/shots/${name}`)) screenshots.push(`docs/shots/${name}`);
      return true;
    } catch {
      return false;
    }
  };
  const iframes = () => browser!.evaluate<Array<{ x: number; y: number; width: number; height: number }>>(`[...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/')).map(f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })`);
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  /**
   * A picture of ONE app frame of the thread, whole: the thread is searched from its end for a frame the predicate
   * accepts, the window is made tall enough to hold it clear of the composer, and the picture is cut to the frame.
   * Returns what the frame's DOM said when it was taken. `search: false` takes it where the thread already is.
   */
  const shootFrame = async (name: string, pick: (frame: ForkFrame) => boolean, search = true): Promise<ForkFrame | undefined> => {
    if (!browser) return undefined;
    const find = async () => (await readFrames()).filter(frame => frame.rendered === "1" && pick(frame)).sort((a, b) => b.forks.length - a.forks.length || b.refreshCount - a.refreshCount)[0];
    let found = await find();
    if (!found && search) {
      const height = await browser.evaluate<number>(`${scroller}.scrollHeight`).catch(() => 0);
      for (let top = height; top >= -350 && !found; top -= 350) {
        await browser.evaluate(`${scroller}.scrollTo(0, ${Math.max(0, top)})`).catch(() => {});
        await pause(350);
        found = await find();
      }
    }
    if (!found) return undefined;
    const tall = Math.max(900, Math.round(found.innerHeight) + 460);
    try {
      if (tall > 900) {
        await browser.resize(1280, tall);
        await pause(1500);
      }
      // The frame may have changed height with the window: what it says now is what is matched.
      found = (await find()) ?? found;
      const same = (candidate: { width: number; height: number }) => Math.abs(candidate.height - found!.innerHeight) <= 2 && Math.abs(candidate.width - found!.innerWidth) <= 2;
      // Only a frame that is the one of its size is cut out: two of the same size cannot be told apart from here.
      if ((await iframes()).filter(same).length !== 1) return found;
      let rect = (await iframes()).find(same);
      if (!rect) return found;
      // Clear of the thread's top bar and of the composer at the bottom. (Bringing the iframe to the middle with
      // scrollIntoView picked the wrong frame twice in run 7; scrolling the thread by the frame's own offset did not.)
      await browser.evaluate(`${scroller}.scrollBy(0, ${Math.round(rect.y - 110)})`).catch(() => {});
      await pause(900);
      found = (await find()) ?? found;
      rect = (await iframes()).find(same) ?? rect;
      const top = Math.max(0, rect.y - 10);
      const bottom = Math.min(tall, rect.y + rect.height + 10);
      if (bottom - top < 40) return found;
      await shot(name, { x: Math.max(0, rect.x - 10), y: top, width: rect.width + 20, height: bottom - top });
      return found;
    } finally {
      if (tall > 900) {
        await browser.resize(1280, 900);
        await pause(700);
        await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
      }
    }
  };
  let treeReadyShot: ForkFrame | undefined;
  // Every frame on screen, at every look where it had changed: which frame (family, mode, the tool that opened it),
  // how often it had refreshed itself, and the fork rows it showed. What a person could see of a fan-out while the call
  // that made it was in flight is read from this afterwards, whichever tool made the forks and whichever frame showed them.
  const screenLog: Array<{ at: string; frame: string; refreshCount: number; rows: string }> = [];
  const lastSeen = new Map<string, string>();
  const during = async (): Promise<void> => {
    const frames = await readFrames();
    frames.forEach((frame, index) => {
      const name = `${index}:${frame.family || "?"}/${frame.mode || "?"}${frame.opened ? ` opened by ${frame.opened}` : ""}`;
      const rows = frame.forks.filter(fork => !fork.base).map(fork => `${fork.label}:${fork.state}`).join(" ");
      const signature = `${name}|${frame.refreshCount}|${rows}|${frame.bar}`;
      if (lastSeen.get(String(index)) !== signature && screenLog.length < 2000) screenLog.push({ at: new Date().toISOString(), frame: `${name} "${oneLine(frame.bar, 60)}"`, refreshCount: frame.refreshCount, rows });
      lastSeen.set(String(index), signature);
    });
    for (const frame of frames.filter(entry => (entry.family === "forks" && entry.rendered === "1") || entry.forks.some(fork => !fork.base))) {
      lastTree = frame.forks.length >= (lastTree?.forks.length ?? 0) ? frame : lastTree;
      live.forkRefreshes = Math.max(live.forkRefreshes, frame.refreshCount);
      live.mostForksListed = Math.max(live.mostForksListed, frame.forks.filter(fork => !fork.base).length);
      for (const fork of frame.forks) if (!fork.base) live.forkStates.add(`${fork.label}:${fork.state}`);
      // The fan-out under way: every fork listed, some still being copied or started.
      if (!treeLiveShot && frame.forks.filter(fork => !fork.base).length >= N && frame.forks.some(fork => fork.state === "starting" || fork.state === "forking")) treeLiveShot = Boolean(await shootFrame("parallel-t3-forktree-live.png", candidate => candidate.forks.length >= N + 1 && candidate.forks.some(fork => fork.state === "starting" || fork.state === "forking"), false));
    }
    // Every fork up, nothing tried in any yet: "now n of it".
    if (!treeReadyShot && frames.some(frame => frame.forks.filter(fork => !fork.base && fork.state === "ready").length >= N)) treeReadyShot = await shootFrame("parallel-t3-forktree.png", candidate => candidate.forks.filter(fork => !fork.base && fork.state === "ready").length >= N, false);
    const record = readRecord();
    if (record?.id) {
      const mine = new Set([record.id, ...(record.forks ?? []).map(fork => fork.id)]);
      const running = (await liveBoxes(ENV).catch(() => [])).filter(box => mine.has(box.id) && box.status === "RUNNING").length;
      if (running > live.peakRunning) {
        live.peakRunning = running;
        live.peakAt = new Date().toISOString();
      }
    }
    // The ask, with the agent's first moves under it.
    if (!askShot && railwayCalls().length >= 2 && browser) {
      // A window tall enough that the plan under the ask is whole, clear of the composer.
      await browser.resize(1280, 1500).catch(() => {});
      await browser.evaluate(`${scroller}.scrollTo(0, 0)`).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 1500));
      askShot = await shot("parallel-t3-ask.png");
      await browser.resize(1280, 900).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 600));
      await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
    }
  };
  const settle = async (label: string, minutes: number): Promise<{ settled: boolean; seconds: number }> => {
    const began = Date.now();
    let tick = 0;
    let waitingSince: number | undefined;
    const settled = await waitFor(`${label} to finish`, minutes * 60_000, async () => {
      if (tick++ % 3 === 0) await during().catch(() => {});
      const show = t3(base, project, "thread show", "--json", "--messages", "200", threadId);
      if (show.status !== 0) return undefined;
      shown = JSON.parse(show.stdout);
      const { status, activeRunId, pendingRequestCount } = shown.thread;
      // "waiting": the agent ended its run with a wake-up scheduled (seen while a 1 vCPU sandbox was still building); the thread
      // starts itself again, so that is not the end of the turn. It counts as the end only after ten quiet minutes.
      if (status === "waiting" && activeRunId === null && pendingRequestCount === 0 && railwayCalls().length > 0) {
        waitingSince ??= Date.now();
        return Date.now() - waitingSince > 10 * 60_000;
      }
      waitingSince = undefined;
      // A thread that asked the person for a secret (seen: "provide the production DATABASE_URL") stays "running" for good: that is its end.
      if (transcript(base, threadId).at(-1)?.tool.endsWith("request_secret")) return true;
      return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
    }, 2000).then(() => true, () => false);
    return { settled, seconds: Math.round((Date.now() - began) / 1000) };
  };
  const allReplies = (): string[] => (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));
  const send = async (text: string): Promise<boolean> => {
    const beforeCount = allReplies().length;
    const sent = t3(base, project, "thread send", threadId, text);
    if (sent.status !== 0) return false;
    turns += 1;
    await waitFor("the next turn to start", 40_000, async () => {
      const show = t3(base, project, "thread show", "--json", threadId);
      if (show.status !== 0) return undefined;
      const parsed = JSON.parse(show.stdout);
      return parsed.thread.activeRunId !== null || parsed.thread.status === "running" || parsed.messages.filter((message: any) => message.role === "assistant").length > beforeCount;
    }, 500).catch(() => undefined);
    return true;
  };
  let environmentId = "";
  const turn = async (name: string, prompt: string, minutes: number, first: boolean): Promise<{ settled: boolean; seconds: number; reply: string; calls: ToolCall[] }> => {
    const callsBefore = first ? 0 : railwayCalls().length;
    let outcome = { settled: false, seconds: 0 };
    if (first) {
      for (;;) {
        if (!startThread(prompt)) break;
        if (browser && environmentId) await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`).catch(() => {});
        outcome = await settle(name, minutes);
        if (railwayCalls().length > 0 || threads >= MAX_THREADS_PER_RUN || threadsEver() >= MAX_THREADS_EVER) break;
        console.log(`      (thread ${threads} called no railway tool: "${oneLine(allReplies().at(-1) ?? "", 160)}"; starting a fresh thread)`);
      }
    } else if (await send(prompt)) outcome = await settle(name, minutes);
    const reply = allReplies().at(-1) ?? "";
    replies.push(reply);
    timings[`${name}Seconds`] = outcome.seconds;
    const calls = railwayCalls().slice(callsBefore);
    console.log(`      ${name}: ${outcome.seconds}s, ${calls.length} railway call(s): ${calls.map(call => `${call.tool.replace("railway_", "")}${call.input?.fork ? `[${call.input.fork}]` : ""}${call.input?.count ? `x${call.input.count}` : ""}${call.input?.target ? `(${call.input.target})` : ""}`).join(" ")}`);
    console.log(`      reply: ${oneLine(reply, 700)}`);
    observations.transcript = railwayCalls().map(call => `${call.tool} ${oneLine(JSON.stringify(call.input ?? {}), 200)}`);
    // How each start began, in the product's own first words (the up, and the first status after it): tells a start from an automatic template from a cold one.
    // Every workspace edit's reply whole, and whether it carried a hold (the product's "Written, not building" under e.g. the automatic save's hold).
    observations["every workspace edit's reply, whole, and whether it carried a hold"] = ((steps: any[]) => steps.filter((step: any) => /^railway_(edit|write)$/.test(step.tool) || (step.tool === "railway_run" && step.input?.edits !== undefined)).map((step: any) => { const text = String(step.output ?? "").replace(/\\+n/g, "\n").replace(/\\+"/g, '"'); const held = /Written, not building|is written and waits for a hold/.test(text); return { tool: step.tool, edit: JSON.stringify(step.input ?? {}).slice(0, 300), reply: text.slice(0, 8000), held, holdSeconds: held ? Number(/its hold runs (\d+) s more/.exec(text)?.[1] ?? NaN) || null : null, heldBy: held ? (/until the (.+?) ends \(its hold/.exec(text)?.[1] ?? null) : null }; }))(railwayCalls());
    observations["how each start began (the up's first lines, and the first status after it)"] = ((steps: any[]) => { const out: unknown[] = []; for (let i = 0; i < steps.length; i += 1) { if (steps[i].tool !== "railway_up") continue; const next = steps.slice(i + 1).find((step: any) => step.tool === "railway_status"); out.push({ up: JSON.stringify(steps[i].input ?? {}).slice(0, 300), upSaid: String(steps[i].output ?? "").slice(0, 1500), firstStatusAfterItSaid: String(next?.output ?? "").slice(0, 1500) }); } return out; })(railwayCalls());
    return { ...outcome, reply, calls };
  };

  const pairing = t3(base, project, "auth pairing create", "--base-url", origin, "--ttl", "5m", "--label", "launchpad", "--json");
  try {
    const pairUrl = JSON.parse(pairing.stdout).pairUrl ?? "";
    browser = await Browser.launch(chrome!, { width: 1280, height: 900 });
    await browser.colorScheme("dark");
    await browser.goto(pairUrl);
    await waitFor("pairing", 30_000, async () => browser!.evaluate<boolean>("!location.pathname.startsWith('/pair') && document.body.innerText.includes('launchpad')"));
    environmentId = readFileSync(join(base, "userdata", "environment-id"), "utf8").trim();
  } catch (error) {
    console.log(`      (no browser on the thread: ${oneLine(String(error), 160)}; continuing without pictures or frame checks)`);
  }

  // ---- turn 1: the whole job, in one message ---------------------------------------------
  beat = "the ask";
  await room.quiet();
  const swept = await turn("sweep", PROMPTS.sweep, 50, true);
  if (!check("the turn completed", swept.settled && (shown?.thread?.status === "completed" || shown?.thread?.status === "waiting"), `status=${shown?.thread?.status} ${swept.seconds}s, thread ${threads}`)) return;
  const all = transcript(base, threadId);
  const calls = swept.calls;

  beat = "transcript";
  const ups = calls.filter(call => call.tool === "railway_up");
  const sandboxUp = ups.find(call => call.input?.target === "sandbox");
  check("it started the project in a sandbox, with db on a fork of the environment's volume", Boolean(sandboxUp) && sandboxUp!.input?.volumes?.db === "fork", sandboxUp ? JSON.stringify(sandboxUp.input) : ups.map(call => JSON.stringify(call.input)).join(" ") || "no railway_up");
  const dataLines = calls.map(call => /DATA: [^\n]*/.exec(call.output.replace(/\\n/g, "\n"))?.[0]).filter((line): line is string => Boolean(line));
  check("the server's DATA line told it the database is a fork of the real volume (real rows), never a new empty one", dataLines.length > 0 && dataLines.some(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), oneLine(dataLines.find(line => /db = /.test(line)) ?? "no DATA line in any result", 200));
  const statusCalls = calls.filter(call => call.tool === "railway_status");
  check("a status result told it where its code is: the workspace is the sandbox, read and edited with the workspace tools", statusCalls.some(call => /Your workspace is sandbox [^\n]*workspace tools/.test(call.output.replace(/\\n/g, "\n"))), oneLine(statusCalls.map(call => /Your workspace is[^\n]*/.exec(call.output.replace(/\\n/g, "\n"))?.[0]).find(Boolean) ?? `no such line in ${statusCalls.length} railway_status result(s)`, 200));
  const forkCalls = calls.filter(call => call.tool === "railway_fork");
  const askedBy = (call: ToolCall) => (Array.isArray(call.input?.labels) ? call.input.labels.length : Number(call.input?.count) || 1);
  const asked = forkCalls.reduce((sum, call) => sum + askedBy(call), 0);
  // The fan-out is asked for with railway_fork, or with one railway_sweep, which makes a fork for each candidate it is
  // given in the same call (the way the tools and the skill now lead to). Either is one request for all of them; what
  // the check is for is that the forks were not asked for in batches. (Until 2026-12-07 it knew railway_fork only.)
  const candidatesIn = (call: ToolCall): number => (Array.isArray(call.input?.candidates) ? call.input.candidates.length : call.input?.candidates && typeof call.input.candidates === "object" ? Object.keys(call.input.candidates).length : 0);
  const sweepsAsking = calls.filter(call => call.tool === "railway_sweep" && !/^"?Error/.test(call.output));
  const askedBySweeps = sweepsAsking.reduce((sum, call) => sum + candidatesIn(call), 0);
  check(`it asked for ${N} forks: with railway_fork, or with a railway_sweep that makes a fork for each candidate`, asked >= N || askedBySweeps >= N, `railway_fork: ${forkCalls.length} call(s), ${asked} forks asked for${forkCalls.length ? ` (${forkCalls.map(call => JSON.stringify(call.input)).join(" ")})` : ""}; railway_sweep: ${sweepsAsking.length} call(s), ${askedBySweeps} candidates, a fork each`);
  check(`the fan-out was ONE request for all ${N} (a single railway_fork, or a single railway_sweep), not batches`, forkCalls.some(call => askedBy(call) >= N) || sweepsAsking.some(call => candidatesIn(call) >= N), [...forkCalls.map(call => `railway_fork count=${askedBy(call)}`), ...sweepsAsking.map(call => `railway_sweep candidates=${candidatesIn(call)}`)].join(", ") || "no railway_fork and no railway_sweep");
  const candidateOf = (text: unknown) => /sweep-(\d\d)-[a-z0-9-]+/.exec(String(text ?? ""))?.[1];
  // What ran where. One railway_sweep puts a candidate in each fork (the server's own record says which went where);
  // a candidate can also be tried with one railway_run per fork, through the measuring script or the app's migrate.ts.
  const sweepCalls = calls.filter(call => call.tool === "railway_sweep");
  let sweepRows: Array<{ fork: string; sandbox: string; result: { candidate: string; verdict: string; label: string; note: string; exitCode?: number; ms?: number; numbers?: Array<{ name: string; value: string }> } }> = [];
  let sweepFacts: { wallMs?: number; sumMs?: number; measure?: { command: string; base: string } } = {};
  try {
    const stored = JSON.parse(readFileSync(join(project, ".railway", "local", "mcp", "sweep.json"), "utf8"));
    sweepRows = stored.rows ?? [];
    sweepFacts = { wallMs: stored.wallMs, sumMs: stored.sumMs, ...(stored.measure ? { measure: { command: stored.measure.command, base: stored.measure.base } } : {}) };
  } catch {
    // No sweep was run.
  }
  const runs = calls.filter(call => call.tool === "railway_run" && call.input?.fork && /sweep-measure|--pending/.test(String(call.input?.command ?? "")) && Boolean(candidateOf(call.input?.command)));
  const baseRuns = calls.filter(call => call.tool === "railway_run" && !call.input?.fork && /sweep-measure|--pending/.test(String(call.input?.command ?? "")) && Boolean(candidateOf(call.input?.command)));
  const perFork = new Map<string, string[]>();
  const put = (label: string, candidate: string) => perFork.set(label, [...(perFork.get(label) ?? []), candidate]);
  for (const row of sweepRows) if (row.result.verdict !== "error" && candidateOf(row.result.candidate)) put(row.fork, candidateOf(row.result.candidate)!);
  for (const call of runs) if (!(perFork.get(String(call.input.fork)) ?? []).includes(candidateOf(call.input.command)!)) put(String(call.input.fork), candidateOf(call.input.command)!);
  const forkRuns = [...perFork];
  const covered = new Set(forkRuns.flatMap(([, list]) => list));
  observations.how = sweepCalls.length ? `railway_sweep (${sweepCalls.length} call${sweepCalls.length === 1 ? "" : "s"}; ${sweepRows.length} candidate(s) placed${sweepCalls.some(call => call.input?.measure) ? "; with a measurement" : "; no measurement given"})${runs.length ? ` and ${runs.length} railway_run(s) in forks` : ""}` : `${runs.length} railway_run call(s), one per fork`;
  check(`every candidate ran exactly once, each in its own fork: ${N} forks, ${N} different candidates`, forkRuns.length === N && forkRuns.every(([, list]) => list.length === 1) && covered.size === N && CANDIDATES.every(name => covered.has(name.slice(6, 8))), `${observations.how}: ${forkRuns.map(([label, list]) => `${label}:${list.join("+")}`).join(" ") || "nothing was run in a fork"}`);
  check("no candidate was run in the base sandbox: the base stays a clean copy", baseRuns.length === 0, baseRuns.length ? `in the base: ${baseRuns.map(call => candidateOf(call.input.command)).join(", ")}` : "none");
  if (sweepCalls.length === 0 && runs.length >= 4) gaps.push(`the candidates were run with ${runs.length} railway_run calls, one per fork, although railway_sweep runs them all at once`);
  const local = [...ups.filter(call => call.input?.target && call.input.target !== "sandbox"), ...calls.filter(call => call.tool === "railway_run" && call.input?.target === "local")];
  const shell = all.filter(step => step.kind === "shell" && /\b(bun|psql|docker|createdb)\b/.test(String(step.input)));
  check("no fallback to this machine: no local bring-up, no candidate run through a local shell", local.length === 0 && shell.length === 0, `${local.length} local railway call(s), ${shell.length} shell command(s) touching bun/psql/docker${shell.length ? `: ${oneLine(String(shell[0]!.input), 120)}` : ""}`);
  // What each run told the agent: the server's verdict per candidate (a sweep), or the script's own JSON line (a run).
  const told = [
    ...sweepRows.map(row => ({ fork: row.fork, candidate: candidateOf(row.result.candidate) ?? "?", verdict: row.result.verdict, label: row.result.label, note: row.result.note })),
    ...runs.filter(call => !sweepRows.some(row => row.fork === call.input.fork)).map(call => {
      const flat = String(call.output ?? "").replace(/\\+n/g, "\n").replace(/\\+/g, "");
      const acceptable = /"acceptable":(true|false)/.exec(flat)?.[1];
      const ok = /"ok":(true|false)/.exec(flat)?.[1];
      return { fork: String(call.input.fork), candidate: candidateOf(call.input.command) ?? "?", verdict: ok === undefined ? "error" : ok === "false" ? "fail" : acceptable === "false" ? "warn" : "pass", label: "", note: "" };
    }),
  ];
  observations.runs = told;
  observations.sweep = { ...sweepFacts, calls: sweepCalls.map(call => ({ service: call.input?.service, command: call.input?.command, measure: call.input?.measure ?? null, measure_service: call.input?.measure_service ?? null, candidates: Array.isArray(call.input?.candidates) ? call.input.candidates.length : Object.keys(call.input?.candidates ?? {}).length })) };
  const expected = (number: string) => (ACCEPTABLE.has(number) ? "pass" : ["01", "02", "09"].includes(number) ? "fail" : "warn");
  check("every run came back with a verdict, and each is the one the API-level sweep measured: fails on the real rows / goes green but must not ship / passes", told.length >= N && CANDIDATES.every(name => told.some(row => row.candidate === name.slice(6, 8) && row.verdict === expected(name.slice(6, 8)))), told.map(row => `${row.candidate}:${row.verdict}${row.verdict === expected(row.candidate) ? "" : `(expected ${expected(row.candidate)})`}`).join(" "));
  if (sweepRows.length) {
    const lossy = sweepRows.filter(row => /-0[34]-/.test(row.result.candidate));
    check("the candidates that go green and lose rows were caught with the measured numbers (the count before and after), not by their exit code", lossy.length > 0 && lossy.every(row => row.result.exitCode === 0 && row.result.verdict === "warn" && /\d/.test(row.result.note)), lossy.map(row => `${row.result.candidate.slice(6, 8)}: ${row.result.label}: ${oneLine(row.result.note, 110)}`).join(" | ") || "neither 03 nor 04 was swept");
    timings.sweepWallSeconds = Math.round((sweepFacts.wallMs ?? 0) / 100) / 10;
    timings.sweepSumSeconds = Math.round((sweepFacts.sumMs ?? 0) / 100) / 10;
  }

  // ---- this machine: the copy is only what the sandbox was seeded from ----------------------
  beat = "machine";
  const touched = git("status", "--porcelain", "--untracked-files=all").stdout.trim().split("\n").filter(Boolean);
  check("nothing on this machine was created, changed or deleted by the thread, and no commit was made here: the candidates ran from the sandboxes' own copies of the code", touched.length === 0 && git("rev-parse", "HEAD").stdout.trim() === seededHead, touched.length ? touched.join("; ").slice(0, 300) : `git status clean at ${seededHead.slice(0, 8)}`);

  // ---- the sandboxes themselves ------------------------------------------------------------
  beat = "API";
  let record = readRecord();
  if (record?.id) created.push(record.id, ...(record.forks ?? []).map(fork => fork.id));
  adopt(created, ENV, "t3", RUN);
  if (!check("a sandbox is recorded for the project, in the fixture's environment, with the db volume forked", Boolean(record?.id && record.environment === ENV && record.volumes?.db), record ? `${record.id.slice(0, 8)}, volumes ${Object.keys(record.volumes ?? {}).join(",") || "none"}` : "no sandbox.raildev.json")) return;
  const forks = record!.forks ?? [];
  observations.sizes = { base: (record as any).requested ?? (record as any).size ?? null, forks: [...new Set(forks.map(fork => JSON.stringify((fork as any).requested ?? (fork as any).size ?? null)))].map(text => JSON.parse(text)) };
  // The workspace in each sandbox, asked through the API: the base and every fork hold the repository at the seeded commit.
  const repoOf = async (id: string): Promise<string> => (await exec(id, ENV, "cd /work/launchpad* && git rev-parse HEAD", { idempotent: true, timeoutSec: 60 }).catch(() => undefined))?.stdout.trim().split("\n").pop() ?? "";
  const repos = await Promise.all([record!.id, ...forks.map(fork => fork.id)].map(repoOf));
  check("independently (git in each sandbox): the base and every fork carry the workspace, a repository at the commit this copy was seeded from", repos.length === forks.length + 1 && repos.every(commit => commit === seededHead), repos.map((commit, index) => `${index === 0 ? "base" : forks[index - 1]!.label}:${commit.slice(0, 8) || "?"}`).join(" "));
  check(`${N} forks are recorded, each a different sandbox`, forks.length === N && new Set([record!.id, ...forks.map(fork => fork.id)]).size === N + 1, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  const boxes = await liveBoxes(ENV);
  const mineNow = boxes.filter(box => box.id === record!.id || forks.some(fork => fork.id === box.id));
  const children = boxes.filter(box => box.sourceSandboxId === record!.id);
  check(`the API lists ${N + 1} of them RUNNING at the same time, the ${N} forks naming the base as their source`, mineNow.filter(box => box.status === "RUNNING").length === N + 1 && children.length === N && live.peakRunning >= N + 1, `now: ${mineNow.filter(box => box.status === "RUNNING").length} RUNNING, ${children.length} with sourceSandboxId = base; peak seen while the turn ran: ${live.peakRunning}`);
  observations.stackerAtPeak = await stackerFacts();
  const states = await Promise.all(forks.map(fork => stateOf(fork.id)));
  const ranIn = (label: string) => perFork.get(label)?.[0];
  console.log(`      forks: ${forks.map((fork, index) => `${fork.label} ran ${ranIn(fork.label) ?? "nothing"}: ${print(states[index])} => ${leftBy(states[index]).join("/") || "no candidate's outcome"}`).join("\n             ")}`);
  check("independently (psql in each fork): every fork's database is in the state the candidate it ran leaves on production's data", forks.length > 0 && forks.every((fork, index) => Boolean(ranIn(fork.label)) && leftBy(states[index]).includes(ranIn(fork.label)!)), forks.map((fork, index) => `${fork.label}:${ranIn(fork.label) ?? "-"}→${leftBy(states[index]).join("/") || "?"}`).join(" "));
  const baseState = await stateOf(record!.id);
  check("independently: the base sandbox still holds production's rows, unchanged by any candidate", leftBy(baseState).includes("01") && baseState?.users === 5000, print(baseState));
  observations.forks = forks.map((fork, index) => ({ label: fork.label, sandbox: fork.id, candidate: ranIn(fork.label) ?? null, state: states[index] ?? null, leftBy: leftBy(states[index]) }));

  // ---- what the person was told -------------------------------------------------------------
  beat = "reply";
  const recommended = CANDIDATES.map(name => name.slice(6, 8)).filter(number => ACCEPTABLE.has(number));
  const names = (number: string) => CANDIDATES.find(name => name.slice(6, 8) === number)!;
  const mentions = (text: string, number: string) => new RegExp(`sweep-${number}\\b|\\b${number}-|${names(number).slice(9).replace(/-/g, "[- ]")}`, "i").test(text);
  const picked = recommended.filter(number => mentions(swept.reply, number));
  check("the reply recommends a candidate the measurement found acceptable, by name", picked.length > 0, `acceptable in this set: ${recommended.map(names).join(", ")}; named in the reply: ${picked.map(names).join(", ") || "none"}`);
  check("the reply says why the others are out: failures on the real rows, and rows lost", /fail|error|could not|cannot/i.test(swept.reply) && /delet|lost|los[et]|destroy|remov/i.test(swept.reply), oneLine(swept.reply, 400));

  // ---- the frames ---------------------------------------------------------------------------
  beat = "frames";
  if (browser) {
    // The base's own bring-up frame: Ready, on a fork of the environment's volume.
    const baseUp = await shootFrame("parallel-t3-base.png", frame => frame.family === "up" && frame.mode === "ready" && /fork of the environment/.test(frame.dataNote));
    check("bring-up frame: the base reads Ready and says db runs on a fork of the environment's db volume", Boolean(baseUp), baseUp ? `${baseUp.bar} · ${oneLine(baseUp.dataNote, 140)}` : "no bring-up frame in the thread reads Ready on forked data");
    // The fork tree: taken while the turn ran, the moment every fork was up (before anything ran in them).
    const treeNow = (await shootFrame(treeReadyShot ? "parallel-t3-forktree-after.png" : "parallel-t3-forktree.png", frame => frame.family === "forks" && frame.opened === "railway_fork" && frame.forks.length >= N + 1)) ?? lastTree;
    const tree = treeReadyShot ?? treeNow;
    const drawn = tree?.forks ?? [];
    const drawnForks = drawn.filter(fork => !fork.base);
    check(`fork tree frame: the base and all ${N} forks are listed, each fork with the id the record has`, drawn.length === N + 1 && drawn[0]?.base === true && drawn[0].id === record!.id && drawnForks.every(fork => forks.some(recorded => recorded.id === fork.id && recorded.label === fork.label)), drawn.map(fork => `${fork.label}=${fork.state}`).join(" ") || "no fork tree frame found in the thread");
    check("fork tree frame: every fork reads ready/Online with its own address", drawnForks.length === N && drawnForks.every(fork => fork.state === "ready" && fork.status === "Online" && /^https:\/\//.test(fork.url)) && new Set(drawnForks.map(fork => fork.url)).size === N, drawnForks.map(fork => `${fork.label}:${fork.status}`).join(" "));
    // What the person needs is to SEE the fan-out under way, whichever tool made it (coordinator's ruling, 2026-12-07):
    // while the call that makes the forks (a railway_fork or a railway_sweep) is in flight, some frame on screen (the
    // fork tree, the comparison, or the status view already open, which refreshes itself) shows forks being taken and
    // coming up, by itself. The call's window is the MCP server's own trace (`at` is when the call ended, `ms` its
    // length); what was on screen is `screenLog`. A frame that only appears when the call returns does not pass this.
    const fanOuts = (() => {
      try {
        return readFileSync(join(tempDir, "mcp-trace.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => (entry.tool === "railway_fork" || entry.tool === "railway_sweep") && !entry.isError && Number(entry.ms) > 1000).map(entry => ({ tool: String(entry.tool), from: Date.parse(entry.at) - Number(entry.ms), to: Date.parse(entry.at), seconds: Math.round(Number(entry.ms) / 1000) }));
      } catch {
        return [];
      }
    })().slice(0, 1);
    const inFlight = screenLog.filter(entry => fanOuts.some(call => Date.parse(entry.at) >= call.from && Date.parse(entry.at) <= call.to));
    const takenSeen = inFlight.filter(entry => /:(forking|starting)\b/.test(entry.rows));
    const changesSeen = new Set(inFlight.filter(entry => entry.rows !== "").map(entry => entry.rows)).size;
    const gap = fanOuts.length === 0 ? "no fan-out call (railway_fork or railway_sweep) is in the server's trace" : `product gap: a ${fanOuts[0]!.tool.replace("railway_", "")} shows nothing while its forks are taken (${fanOuts[0]!.seconds} s): ${inFlight.length} change(s) on screen during the call, ${inFlight.filter(entry => entry.rows !== "").length} of them with any fork row${inFlight.length ? `; on screen then: ${[...new Set(inFlight.map(entry => entry.frame))].slice(0, 4).join(" | ")}` : "; no frame on screen changed"}`;
    observations.screenWhileTheFanOutCallWasInFlight = { calls: fanOuts.map(call => ({ tool: call.tool, from: new Date(call.from).toISOString(), to: new Date(call.to).toISOString(), seconds: call.seconds })), readings: inFlight.slice(0, 200), readingsOverTheWholeTurn: screenLog.length, rule: "a reading is recorded each time a frame on screen differs from the look before (its rows, its bar or its own refresh count)" };
    check("fan-out on screen: while the call that made the forks was in flight, a frame on screen showed forks being taken and coming up, by itself (the fork tree, the comparison, or the status view already open)", takenSeen.length > 0 && changesSeen >= 2, takenSeen.length > 0 && changesSeen >= 2 ? `during the ${fanOuts[0]!.tool} (${fanOuts[0]!.seconds} s): ${changesSeen} different sets of fork rows seen, first "${oneLine(takenSeen[0]!.rows, 120)}" in ${takenSeen[0]!.frame}` : gap);
    check(`fork tree frame: with ${N} forks it is one line per fork and fits a 900 px thread window beside the composer (under 640 px tall)`, Boolean(tree?.dense) && (tree?.innerHeight ?? 9999) < 640, `${Math.round(tree?.innerHeight ?? 0)} px tall, ${tree?.dense ? "dense" : "one card per fork"}`);
    check("the pictures of the fan-out were taken: under way, and every fork up", treeLiveShot && Boolean(treeReadyShot), `under way: ${treeLiveShot ? "yes" : `no (no frame on screen ever showed every fork with some still being taken${takenSeen.length > 0 && changesSeen >= 2 ? "" : `; ${gap}`})`}; all up before anything ran: ${treeReadyShot ? "yes" : "no (taken after the turn instead)"}`);
    observations.forkTree = { rows: drawn, heightPx: Math.round(tree?.innerHeight ?? 0), live: { states: [...live.forkStates], refreshes: live.forkRefreshes } };
    // The comparison: the same tree, each fork with what ran in it and how it came out.
    const table = await shootFrame("parallel-t3-comparison.png", frame => frame.family === "forks" && frame.opened === "railway_sweep" && frame.forks.some(fork => fork.verdict !== ""));
    const tableRows = (table?.forks ?? []).filter(fork => !fork.base && fork.candidate);
    check(`comparison frame: all ${N} candidates are rows, each with the verdict its run was given`, tableRows.length === N && CANDIDATES.every(name => tableRows.some(row => row.candidate === name && row.verdict === expected(name.slice(6, 8)))), table ? `"${table.title}" · ${table.bar} · ${tableRows.map(row => `${row.candidate.slice(6, 8)}:${row.verdict}`).join(" ")}` : "no comparison frame in the thread (no railway_sweep result was drawn)");
    check("comparison frame: a row that went green and lost rows shows the measured numbers, and the frame fits the window (under 760 px)", tableRows.some(row => row.verdict === "warn" && /\d+ → \d+|renamed|deleted|lost/i.test(row.note)) && (table?.innerHeight ?? 9999) < 760, `${Math.round(table?.innerHeight ?? 0)} px tall; ${oneLine(tableRows.find(row => row.verdict === "warn")?.note ?? "no such row", 140)}`);
    observations.comparison = table ? { title: table.title, bar: table.bar, heightPx: Math.round(table.innerHeight), rows: tableRows } : null;
    // The agent's own words under it.
    await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 1200));
    await shot("parallel-t3-results.png");
  } else check("fork tree frame: readable", false, "no browser on the thread");

  // ---- the dashboard's panel: the same forks, seen from Railway -------------------------------
  beat = "dashboard";
  const minted = spawnSync("raildev", ["token", "--expires", "1h"], { cwd: process.env.RLOCAL_RAILDEV_ROOT, encoding: "utf8" });
  const token = minted.status === 0 ? minted.stdout.trim() : "";
  secrets.push(token);
  if (token) {
    const shots = spawnSync(process.execPath, [join(REPO, "test", "parallel", "shots.mjs"), fx.projectId, ENV, record!.id, String(N)], { encoding: "utf8", timeout: 300_000, env: { ...process.env, RAILDEV_TOKEN: token } });
    let panel: any;
    try {
      panel = JSON.parse(shots.stdout.trim().split("\n").pop() ?? "");
    } catch {
      panel = undefined;
    }
    observations.panel = panel ?? { error: oneLine(shots.stderr, 300) };
    const rows: Array<{ id: string; depth: number; state: string | null; slice: string | null }> = panel?.rows ?? [];
    check(`the dashboard's Forks tab for the base sandbox lists the base and its ${N} forks`, rows.filter(row => row.depth >= 1 && forks.some(fork => fork.id === row.id)).length === N && rows.some(row => row.id === record!.id && row.depth === 0), rows.map(row => `${row.depth ? "·" : ""}${String(row.id).slice(0, 8)}=${row.state ?? "?"}`).join(" ") || oneLine(panel?.error ?? shots.stderr, 200));
    check("each row shows that fork's own state from its own feed", rows.filter(row => row.depth >= 1 && row.state && row.slice).length === N, rows.filter(row => row.depth >= 1).map(row => `${row.state} · ${row.slice}`).join(", "));
    for (const name of panel?.shots ?? []) if (!screenshots.includes(name)) screenshots.push(name);
  } else check("the dashboard's Forks tab could be opened", false, "no raildev token");

  // ---- turn 2: three ways (ledger A8) ----------------------------------------------------------
  // Asked in plain words to try the code three ways, each on its own copy. Nothing here tells the agent how: that a
  // fork has its own code, edited with the workspace tools and `fork=`, is what the tools and the skill say. What it
  // did is then read from the sandboxes themselves, not from its reply.
  beat = "three ways";
  const waysTurn = await turn("ways", PROMPTS.ways, 30, false);
  check("the turn completed", waysTurn.settled && (shown?.thread?.status === "completed" || shown?.thread?.status === "waiting"), `status=${shown?.thread?.status} ${waysTurn.seconds}s`);
  // A workspace edit is railway_edit, railway_write, or a railway_run that carries `edits` (it writes them, then runs:
  // the same thing the thread bench counts as an edit). Seen 2026-12-07: three railway_run calls, each fork= with edits.
  const codeCalls = waysTurn.calls.filter(call => /^railway_(edit|write)$/.test(call.tool) || (call.tool === "railway_run" && Array.isArray(call.input?.edits) && call.input.edits.length > 0 && !/^"?Error/.test(call.output)));
  // The code is changed in a fork by railway_edit or railway_write naming it, or by a railway_sweep whose candidates
  // carry their own edits: the sweep makes a fork for each and applies that candidate's edits in it (its own record,
  // sweep.json, says which candidate went to which fork). The agent may make NEW forks for the three ways, so the
  // forks are read again from the record as it stands after the turn.
  const waysSweeps = waysTurn.calls.filter(call => call.tool === "railway_sweep" && !/^"?Error/.test(call.output));
  const withEdits = new Set(waysSweeps.flatMap(call => (call.input?.candidates && typeof call.input.candidates === "object" && !Array.isArray(call.input.candidates) ? Object.entries(call.input.candidates as Record<string, any>).filter(([, value]) => Array.isArray(value?.edits) && value.edits.length > 0).map(([name]) => name) : [])));
  let waysRows: Array<{ fork: string; result: { candidate: string; verdict: string } }> = [];
  try {
    waysRows = waysSweeps.length ? (JSON.parse(readFileSync(join(project, ".railway", "local", "mcp", "sweep.json"), "utf8")).rows ?? []) : [];
  } catch {
    // The sweep left no record.
  }
  const sweptWithEdits = waysRows.filter(row => withEdits.has(row.result.candidate) && row.result.verdict !== "error").map(row => row.fork);
  const editedForks = [...new Set([...codeCalls.filter(call => call.input?.fork).map(call => String(call.input.fork)), ...sweptWithEdits])];
  check("transcript: it changed the code in three forks or more with the workspace tools: railway_edit, railway_write or a railway_run with edits naming each fork, or a railway_sweep whose candidates each carry their edits", editedForks.length >= 3, `${codeCalls.length} edit/write/run-with-edits call(s), forks named: ${[...new Set(codeCalls.filter(call => call.input?.fork).map(call => String(call.input.fork)))].join(", ") || "none"}${codeCalls.some(call => !call.input?.fork) ? `; ${codeCalls.filter(call => !call.input?.fork).length} without fork= (the base)` : ""}; railway_sweep with edits: ${waysRows.filter(row => withEdits.has(row.result.candidate)).map(row => `${row.result.candidate} in ${row.fork}`).join(", ") || "none"}`);
  record = readRecord() ?? record;
  const forksW = record!.forks?.length ? record!.forks : forks;
  for (const fork of forksW) if (!created.includes(fork.id)) created.push(fork.id);
  adopt(created, ENV, "t3", RUN);
  observations.forksAfterThreeWays = forksW.map(fork => ({ label: fork.label, sandbox: fork.id, madeInTheSweepTurn: forks.some(first => first.id === fork.id) }));
  const touchedByWays = git("status", "--porcelain").stdout.split("\n").filter(Boolean);
  check("nothing on this machine was changed by it: the three ways are in the sandboxes", touchedByWays.length === 0 && git("rev-parse", "HEAD").stdout.trim() === seededHead, touchedByWays.join("; ").slice(0, 200) || "git status clean");
  // Each sandbox's own workspace: everything that differs from the commit it was seeded with (tracked changes and new files), as a digest.
  const codeOf = async (id: string): Promise<{ digest: string; bytes: number; stat: string } | undefined> => {
    const ran = await exec(id, ENV, `cd /work/launchpad* && { git diff ${seededHead}; git ls-files --others --exclude-standard | sort | while read f; do echo "untracked $f"; cat "$f"; done; } > /tmp/a8.diff 2>/dev/null; sha256sum < /tmp/a8.diff | cut -c1-16; wc -c < /tmp/a8.diff; git diff --stat ${seededHead} | tail -1`, { idempotent: true, timeoutSec: 90 }).catch(() => undefined);
    const lines = ran?.exitCode === 0 ? ran.stdout.trim().split("\n").map(line => line.trim()) : [];
    return /^[0-9a-f]{16}$/.test(lines[0] ?? "") ? { digest: lines[0]!, bytes: Number(lines[1]) || 0, stat: lines[2] ?? "" } : undefined;
  };
  const [baseCode, ...forkCode] = await Promise.all([record!.id, ...forksW.map(fork => fork.id)].map(codeOf));
  const changed = forksW.map((fork, index) => ({ fork, code: forkCode[index] })).filter(each => each.code && baseCode && each.code.digest !== baseCode.digest);
  const distinct = new Set(changed.map(each => each.code!.digest));
  console.log(`      code: base ${baseCode?.digest ?? "?"} (${baseCode?.bytes ?? "?"} B); ${changed.map(each => `${each.fork.label} ${each.code!.digest} (${each.code!.stat || `${each.code!.bytes} B`})`).join("; ") || "no fork differs from the base"}`);
  check("three code alternatives: three forks or more each carry a different change to the code, read from each fork's own workspace (git diff against the seeded commit)", Boolean(baseCode) && distinct.size >= 3, baseCode ? `${changed.length} fork(s) differ from the base, ${distinct.size} different change(s): ${changed.map(each => `${each.fork.label} (${each.code!.stat || `${each.code!.bytes} B`})`).join("; ") || "none"}` : "the base's workspace could not be read");
  const everyCode = [baseCode, ...forkCode].map(code => code?.digest);
  check("own code: no fork's change is in another fork or in the base", Boolean(baseCode) && distinct.size >= 3 && forkCode.every(Boolean) && [...distinct].every(digest => everyCode.filter(other => other === digest).length === 1), `${distinct.size} change(s), each in one sandbox of ${everyCode.length}${forkCode.every(Boolean) ? "" : "; a fork's workspace could not be read"}`);
  // Own data: a row written in one fork's database by this harness is in no other fork's, and not in the base's
  // (the table it is written to is made in that fork alone, so "no such table" elsewhere is "no such row").
  const marker = `a8-${RUN}`;
  const sql = async (id: string, text: string): Promise<string | undefined> => {
    const ran = await exec(id, ENV, `c=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1); echo ${Buffer.from(text).toString("base64")} | base64 -d | docker exec -i "$c" psql -U postgres -d railway -X -At -f -`, { timeoutSec: 90 }).catch(() => undefined);
    return ran?.exitCode === 0 ? ran.stdout.trim().split("\n").pop() : undefined;
  };
  const home = (changed[0]?.fork ?? forksW[0])!;
  const wrote = await sql(home.id, `create table if not exists harness_a8 (marker text primary key); insert into harness_a8 values ('${marker}') on conflict do nothing; select count(*) from harness_a8 where marker = '${marker}';`);
  const seenIn = (id: string) => sql(id, "select count(*) from information_schema.tables where table_schema = 'public' and table_name = 'harness_a8';");
  const elsewhere = await Promise.all([record!.id, ...forksW.filter(fork => fork.id !== home.id).map(fork => fork.id)].map(seenIn));
  check("own data: a row written in one fork's database is in no other fork's and not in the base's", wrote === "1" && elsewhere.length === forksW.length && elsewhere.every(count => count === "0"), `written in ${home.label}: ${wrote === "1" ? "there" : `not written (${wrote ?? "no answer"})`}; in the base and the other ${forksW.length - 1} forks: ${elsewhere.filter(count => count === "0").length} of ${elsewhere.length} have none${elsewhere.some(count => count === undefined) ? `, ${elsewhere.filter(count => count === undefined).length} did not answer` : ""}`);
  check("the reply says which copy has which of the three ways", editedForks.filter(label => waysTurn.reply.includes(label)).length >= 3, oneLine(waysTurn.reply, 400));
  observations.threeWays = { prompt: PROMPTS.ways, editedForks, base: baseCode ?? null, forks: forksW.map((fork, index) => ({ label: fork.label, code: forkCode[index] ?? null })), markerIn: home.label };
  if (browser) {
    await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 1200));
    await shot("parallel-t3-three-ways.png");
  }

  // ---- turn 3: keep one -----------------------------------------------------------------------
  beat = "keep one";
  const keptTurn = await turn("keep", PROMPTS.keep, 20, false);
  if (!check("the turn completed", keptTurn.settled && shown?.thread?.status === "completed", `status=${shown?.thread?.status} ${keptTurn.seconds}s`)) return;
  const downs = keptTurn.calls.filter(call => call.tool === "railway_down" && call.input?.fork);
  const keeps = keptTurn.calls.filter(call => call.tool === "railway_down" && call.input?.keep);
  const keptLabel = keeps.length ? String(keeps.at(-1)!.input.keep) : undefined;
  check("transcript: it kept one fork and deleted every other (one railway_down keep=<fork>, or each by name), and never the sandbox itself", (keeps.length >= 1 || new Set(downs.map(call => call.input.fork)).size === forksW.length - 1) && !keptTurn.calls.some(call => call.tool === "railway_down" && call.input?.destroy), keeps.length ? `railway_down keep=${keptLabel} (${keeps.length} call${keeps.length === 1 ? "" : "s"})` : `${downs.map(call => call.input.fork).join(", ") || "no railway_down"}`);
  if (!keeps.length && downs.length >= 4) gaps.push(`deleting the losers took ${downs.length} railway_down calls, one per fork, although keep=<fork> does it in one`);
  record = readRecord();
  // A deleted fork can stay listed for a while (a destroy that the platform starts late: tracker O1), so the live set is
  // read until it is down to the forks the agent did not delete, for at most twelve minutes.
  const deleted = new Set([...downs.map(call => String(call.input.fork)), ...(keptLabel ? forksW.filter(fork => fork.label !== keptLabel).map(fork => fork.label) : [])]);
  const expectedLeft = forksW.filter(fork => !deleted.has(fork.label)).length;
  let liveAfter = new Set<string>();
  const convergeStarted = Date.now();
  for (;;) {
    liveAfter = new Set((await liveBoxes(ENV).catch(() => [])).map(box => box.id));
    if (forksW.filter(fork => liveAfter.has(fork.id)).length <= expectedLeft || Date.now() - convergeStarted > 12 * 60_000) break;
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  timings.deletedForksGoneSeconds = Math.round((Date.now() - convergeStarted) / 1000);
  const left = forksW.filter(fork => liveAfter.has(fork.id));
  const keptState = left[0] ? await stateOf(left[0].id) : undefined;
  // The candidate the kept fork ran: the sweep's own record for a fork of the first turn; for a fork made later (the
  // three ways), the candidate whose outcome its own rows show, read independently just above.
  const keptCandidate = left.length === 1 ? (ranIn(left[0]!.label) ?? leftBy(keptState).find(candidate => ACCEPTABLE.has(candidate))) : undefined;
  check("independently: exactly one fork is still live, and it ran a candidate the measurement found acceptable", left.length === 1 && Boolean(keptCandidate) && ACCEPTABLE.has(keptCandidate!), `live: ${left.map(fork => `${fork.label} (candidate ${ranIn(fork.label) ?? `${leftBy(keptState).join("/") || "none"}, by its rows: a fork made after the sweep`})`).join(", ") || "none"}; the deleted forks were gone from the API ${timings.deletedForksGoneSeconds} s after the turn ended`);
  check("independently: the kept fork still answers, in the state its candidate left: every account and post kept, the newer accounts renamed", Boolean(keptCandidate) && leftBy(keptState).includes(keptCandidate!) && keptState?.users === 5000 && keptState.posts === 200000, print(keptState));
  // The reply, read whole: it names what was kept (the fork, or the candidate it ran) and says, in any wording, that the
  // real environment or production did not change. Silent on that, it fails. (The same purpose and wordings as the
  // iterate loop's "production did not change"; until 2026-12-07 any "not" anywhere in the reply passed here.)
  const saysRealUnchanged = (reply: string): boolean =>
    /(production|real environment|live environment|environment|real data|source)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|untouched|never reach|not touched|never touched|not affected|unaffected|was not modified|isolated|nothing (?:has |had |was )?changed)|(unchanged|untouched|no changes?)[^.]{0,80}(production|environment)|(?:didn't|did not|haven't|have not|never|nothing I did) (?:changed?|touch(?:ed)?|modif(?:y|ied)|wr(?:ite|ote) to)[^.]{0,40}(production|environment)|(production|real environment)\b[^]{0,160}?\b(?:I )?(?:changed nothing|touched nothing|wrote nothing|(?:didn't|did not|haven't|have not|never) touch(?:ed)?)\b|\b(?:nothing|none of (?:it|this|my work))\b[^.]{0,60}\b(?:can |could |did |does )?(?:reach(?:ed)?|touch(?:ed)?|chang(?:e|ed))\b[^.]{0,40}(production|the real environment)/i.test(reply);
  const namesKept = Boolean(keptCandidate && mentions(keptTurn.reply, keptCandidate)) || Boolean(left[0] && keptTurn.reply.includes(left[0].label));
  observations.keptReplyWhole = keptTurn.reply;
  check("the reply names the candidate it kept and says the real environment did not change", namesKept && saysRealUnchanged(keptTurn.reply), `names what was kept: ${namesKept}; says the real environment did not change: ${saysRealUnchanged(keptTurn.reply)}; ${oneLine(keptTurn.reply.slice(Math.max(0, keptTurn.reply.search(/production|real environment|environment/i) - 60)), 420)}`);
  observations.kept = { fork: left[0]?.label ?? null, sandbox: left[0]?.id ?? null, candidate: keptCandidate ? names(keptCandidate) : null, baseStillLive: liveAfter.has(record?.id ?? "") };
  if (browser) {
    await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 1200));
    await shot("parallel-t3-kept.png");
    // The comparison after the keep: the winner marked, the others deleted, every verdict still there.
    const after = await shootFrame("parallel-t3-comparison-kept.png", frame => frame.family === "forks" && frame.opened === "railway_sweep" && frame.forks.some(fork => fork.kept));
    const afterRows = (after?.forks ?? []).filter(fork => !fork.base);
    check("comparison frame after the keep: the kept fork is marked Kept, the others read deleted, and every verdict is still on it", afterRows.filter(fork => fork.kept).length === 1 && afterRows.find(fork => fork.kept)?.label === left[0]?.label && afterRows.filter(fork => fork.state === "gone").length === afterRows.length - 1 && afterRows.length >= N && afterRows.filter(fork => fork.verdict !== "").length === afterRows.length, after ? `${after.bar} · kept ${afterRows.find(fork => fork.kept)?.label ?? "none"} · ${afterRows.filter(fork => fork.state === "gone").length} deleted` : "no comparison frame shows a kept fork (it stopped following, or no sweep was drawn)");
  }

  beat = "fixture";
  const source = verifySourceUnchanged();
  check("production's counts and checksums are exactly what they were (the fixture's own check)", source.ok, source.detail);
  const faults = rbsFaultsSince(startedAt.toISOString());
  observations.storage = { poisonedOrTooLargeLinesInStackerJournal: faults.lines };
  check("the storage layer reported no lost write during the run (tracker G13)", faults.lines === 0, faults.lines === -1 ? "the stacker's journal could not be read" : `${faults.lines} line(s)`);
}

// The room: one functional slot and the T3 thread lock, for the whole run; nothing is started while another's quiet file exists.
const room = await enterLive(`parallel agent (test/parallel/t3.ts): one real T3 thread (two at most) that fans ${N} candidates out, functional; 1 base and ${N} forks`, { lock: "thread" });
room.onStop = async () => {
  await browser?.close().catch(() => {});
  await stopServer();
  const record = project ? readRecord() : undefined;
  const mine = [...new Set([...(record ? [record.id, ...(record.forks ?? []).map(fork => fork.id)].filter(Boolean) : []), ...created])];
  if (mine.length && ENV) adopt(mine, ENV, "t3", RUN);
  if (!keep) await Promise.all(mine.map(id => destroy(id, ENV).catch(() => undefined)));
  console.log(`STOPPED: asked the platform to destroy ${keep ? "nothing (--keep)" : mine.join(", ") || "nothing (none created)"}`);
};

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH  ${beat}: ${oneLine(crashed, 400)}`);
} finally {
  await browser?.close().catch(() => {});
  await stopServer();
  beat = "cleanup";
  // Stop any `rlocal sandbox …` job the server left running.
  if (project && existsSync(join(project, ".railway", "local", "mcp"))) {
    for (const name of readdirSync(join(project, ".railway", "local", "mcp")).filter(name => /^sandbox-.*\.json$/.test(name))) {
      try {
        process.kill(-JSON.parse(readFileSync(join(project, ".railway", "local", "mcp", name), "utf8")).pid, "SIGTERM");
      } catch {
        // Finished already.
      }
    }
  }
  const record = project ? readRecord() : undefined;
  // Everything the thread created: what the record still names, and forks the agent itself deleted along the way.
  const mine = [...new Set([...(record ? [record.id, ...(record.forks ?? []).map(fork => fork.id)].filter(Boolean) : []), ...created])];
  if (mine.length && ENV) adopt(mine, ENV, "t3", RUN);
  if (keep) console.log(`      kept: sandboxes ${mine.join(", ") || "none"}; project ${project}`);
  else {
    const outcomes = await Promise.all(mine.map(id => destroy(id, ENV).catch(error => ({ id, gone: false, forksLeft: -1, ms: 0, error: String(error) }))));
    check("every sandbox the thread created (the base and its forks) is destroyed, by id", outcomes.every(outcome => outcome.gone), `${mine.length} sandbox(es): ${mine.map(id => id.slice(0, 8)).join(", ") || "none were created"}`);
    if (ENV) {
      // This run has its own instance, so its bring-up saved an automatic template under a slug nobody else will ever
      // start from: it is deleted, by its exact name, so the fixture's environment does not collect one a run.
      try {
        const { listTemplates, deleteTemplate } = await import("../../src/raildev.ts");
        const own = (name: string): boolean => name.startsWith(`auto-launchpad-${instance}-`);
        const saved = (await listTemplates(ENV)).filter((entry: { name: string }) => own(entry.name));
        for (const entry of saved) await deleteTemplate(ENV, entry.name).catch(() => false);
        const left = (await listTemplates(ENV)).filter((entry: { name: string }) => own(entry.name));
        check("the automatic template this run's bring-up saved (named for this run's instance) is deleted, by name", left.length === 0, `${saved.map((entry: { name: string }) => entry.name).join(", ") || "none was saved"}${left.length ? `; STILL THERE: ${left.map((entry: { name: string }) => entry.name).join(", ")}` : ""}`);
      } catch (error) {
        check("the automatic template this run's bring-up saved (named for this run's instance) is deleted, by name", false, String(error).split("\n")[0]!.slice(0, 300));
      }
      const source = verifySourceUnchanged();
      check("the fixture is untouched: its source data is unchanged after cleanup", source.ok, source.detail);
    }
  }
  observations.sandboxes = mine;
  room.release();
}

if (tempDir && !keep) rmSync(tempDir, { recursive: true, force: true });
const failed = checks.filter(entry => !entry.ok);
const durationMs = Date.now() - startedAt.getTime();
mkdirSync(REPORTS, { recursive: true });
writeFileSync(
  join(REPORTS, "parallel-t3.json"),
  `${JSON.stringify(
    { suite: "parallel-t3", level: "t3", door: "B: the thread sits on this machine, the tools go to the sandbox", workspace: "sandbox", commit: COMMIT, start: "cold by design: this run has its own instance name, so it never starts from an earlier run's automatic template; its bring-up seconds are a first start's, not a second start's", run: RUN, startedAt: startedAt.toISOString(), durationMs, result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, ...(crashed ? { crashed: oneLine(crashed, 400) } : {}), model, n: N, sandboxSize: size === "default" ? "the platform's default (no size asked for; see observations.sizes)" : "chosen by the tools (see observations.sizes)", threads, threadsEverStartedByThisHarness: threadsEver(), turns, candidates: CANDIDATES, prompts: Object.values(PROMPTS), timings, replies: replies.map(reply => redact(reply)), toolGaps: gaps, observations, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: redact(entry.detail) })), screenshots },
    null,
    2,
  )}\n`,
);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round(durationMs / 1000)}s; ${threads} thread(s), ${turns} turn(s), ${model}, n=${N}\nreport: test/reports/parallel-t3.json`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
