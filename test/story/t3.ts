// Rung 8 at T3 level: the story in docs/story.md, driven by a real T3 Code
// thread. The person's four prompts go in as plain words (no tool names); the
// agent has the Railway MCP server (mcp/server.ts) with the sandbox target and
// the prod fixture's environment, and a copy of launchpad/ (the real app) that is
// its own git repository with a commit.
//
// Where the code is (decision workspace-is-the-only-path): on this machine for the
// first beat, which runs on this machine; from the second beat on, in the sandbox,
// which is seeded once from the copy (what is uncommitted there rides in as one
// labelled commit) and is the workspace from then on. Each fork carries its own
// copy of that workspace, and a fix is tried in a fork by changing or running
// something IN that fork (the workspace tools naming the fork, or one sweep).
// Once the sandbox exists nothing on this machine is what runs, and the run ends
// by showing that nothing here changed after that.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/story/t3.ts
//        [--model <slug>] [--skip-local] [--keep] [--not-run "<why>"]
//
// Asserted three ways, kept apart: the transcript T3 recorded (what the agent
// called), the agent's replies (what the person was told), and the sandboxes
// themselves, asked by this harness through the API and not through the
// server (SQL against each fork's Postgres; the fixture's own source check).
//
// It bills agent turns to this machine's Claude Code login: one thread of up
// to four turns, and at most three more fresh threads if a thread gives up
// before touching a tool (never more than 4; the count is in the report).
// It destroys, by id, exactly the sandboxes its thread created (read from the
// project's own record), and never touches the fixture.
//
// The T3 mechanics (isolated `t3 serve`, pairing, transcript rows) are those of
// test/t3/sandbox.ts; the browser driver is imported from test/t3/cdp.ts.
// Holds one functional slot and the T3 thread lock for the whole run (test/harness/live.ts), and starts nothing while
// another's /tmp/raildev-quiet exists.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { enterLive } from "../harness/live.ts";
import { Browser, findChrome, waitFor } from "../t3/cdp.ts";
import { adopt, destroySandbox, exec, liveSandboxIds, ready, variables } from "./api.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const SHOTS = join(REPO, "docs", "shots");
const REPORT = join(REPO, "test", "reports", "story-t3.json");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SERVER_NAME = "railway-dev";
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
const FIXTURE = join(REPO, "test", "fixtures", "raildev-launchpad-app.json");
const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-launchpad-app.ts");
const CHANGE = "unique-handles";
const MAX_THREADS = 4;

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const model = option("--model", "claude-sonnet-5-5");
const skipLocal = args.includes("--skip-local");
const keep = args.includes("--keep");
const startedAt = new Date();
// The commit this run is of: the ledger takes a report only with the commit it ran on (test/ledger/lib.ts, report-green `commit`).
const COMMIT = spawnSync("git", ["-C", REPO, "rev-parse", process.env.LOOP_COMMIT ?? "HEAD"], { encoding: "utf8" }).stdout.trim(); // LOOP_COMMIT: the commit whose src/, mcp/ and bin/ ran, when the harness's own checkout is test-only commits past it
const instance = `story${randomBytes(3).toString("hex")}`;

// The prompts of docs/story.md, word for word. No tool names.
const HOW = `A pending migration is tried by adding it to the api's pre-deploy command in .railway/railway.ts, after the normal one: \`bun run src/migrate.ts && bun run src/migrate.ts --pending <name> --json\`. It prints one line of JSON, and a failure stops the deploy.`;
const PROMPTS = {
  local: `There's a pending database migration in apps/api/migrations/pending: ${CHANGE}-naive (handles unique whatever their case). ${HOW} Try ${CHANGE}-naive that way with just the api on this machine, and tell me whether it passed.`,
  sandbox: skipLocal
    ? `There's a pending database migration in apps/api/migrations/pending: ${CHANGE}-naive (handles unique whatever their case). ${HOW} It passes on an empty database, so I don't trust that. Try it with just the api in a sandbox, on a fork of the real database from the environment, and tell me what the migration does there.`
    : "That database is empty, so I don't trust it. Run the same thing in a sandbox, on a fork of the real database from the environment, and tell me what the migration does there.",
  forks: `There are three candidate fixes next to it: ${CHANGE}-fix-lowercase, ${CHANGE}-fix-delete and ${CHANGE}-fix-rename. Fork the sandbox three times and try one fix in each fork, all at the same time. For each one tell me: did it pass, and how many users and posts are there afterwards (the api's /api/status has the counts).`,
  keep: "Keep the fork whose fix is safe and delete the other two. Then tell me which one you kept, and whether anything in the real environment changed.",
};

if (args.includes("--not-run")) {
  // Leaves an honest marker for the ladder and the proof page when the run was not attempted.
  mkdirSync(join(REPO, "test", "reports"), { recursive: true });
  writeFileSync(REPORT, `${JSON.stringify({ suite: "story-t3", level: "t3", commit: COMMIT, startedAt: startedAt.toISOString(), durationMs: 0, result: "NOT RUN", notRun: option("--not-run", "not attempted"), passed: 0, total: 0, model, threads: 0, turns: 0, prompts: Object.values(PROMPTS), checks: [] }, null, 2)}\n`);
  console.log(`marked not run: ${option("--not-run", "not attempted")}`);
  process.exit(0);
}

// One slot (the base and its three forks are one run's), and the lock a real T3 thread holds.
const room = await enterLive(`test/story/t3.ts: up to ${MAX_THREADS} T3 threads on ${model}, one at a time; one sandbox and three forks of it in the real app's fixture environment (sizes are the agent's choice)${skipLocal ? "" : "; first a slice on this machine's Docker"}`, { lock: "thread" });

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const observations: Record<string, unknown> = {};
const screenshots: string[] = [];
const timings: Record<string, number> = {};
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 300)})` : ""}`);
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

function fixtureScript(command: string): { status: number; json: any } {
  const run = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE_SCRIPT, command], { cwd: REPO, encoding: "utf8", timeout: 300_000 });
  try {
    return { status: run.status ?? 1, json: JSON.parse(run.stdout) };
  } catch {
    return { status: run.status ?? 1, json: undefined };
  }
}

// ---- the sandboxes themselves, asked directly ---------------------------------------

let ENV = "";
const STATE_SQL = `select (select count(*) from users) || '|' || (select count(*) from posts) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || coalesce(to_regclass('public.handle_renames')::text, '-')`;
interface State {
  users: number;
  posts: number;
  index: boolean;
  renames: boolean;
}
/** The state of the Postgres rlocal runs in a sandbox, read through the container's local socket. */
async function stateOf(id: string): Promise<State | undefined> {
  // The agent may have stopped the slice (railway_down) before this read: seen 12-05, where both reads of the base came back
  // "unreadable" because only running containers were looked for. A stopped db container is started for the read, waited
  // for, and stopped again afterwards, so the sandbox is left as the agent left it. And railway_down in a sandbox REMOVES
  // the containers (compose down), seen in the 11:32 UTC run: with no db container at all, the fork's data directory under
  // /data/db is read by a throwaway Postgres (the image already in the sandbox, no network), which is stopped and removed
  // afterwards. Tried on local Docker against a data directory whose container had been removed; not yet in a sandbox.
  const ran = await exec(
    id,
    ENV,
    [
      `c=$(docker ps --format '{{.Names}}' | grep -- '-db-1$' | head -1); was=running`,
      `if [ -z "$c" ]; then c=$(docker ps -a --format '{{.Names}}' | grep -- '-db-1$' | head -1); was=stopped; [ -n "$c" ] && docker start "$c" >/dev/null; fi`,
      `if [ -z "$c" ]; then was=removed; c=harness-db-read; v=$(find /data/db -maxdepth 3 -name PG_VERSION 2>/dev/null | head -1); d=$(dirname "$v"); img=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep -i postgres | grep -v '<none>' | head -1); [ -n "$v" ] && [ -n "$img" ] || exit 3; docker rm -f "$c" >/dev/null 2>&1; docker run -d --name "$c" --network none -v "$d":/var/lib/postgresql/data/pgdata -e PGDATA=/var/lib/postgresql/data/pgdata "$img" >/dev/null || exit 4; fi`,
      `[ "$was" != running ] && for i in $(seq 1 60); do docker exec "$c" pg_isready -U postgres -q 2>/dev/null && break; sleep 1; done`,
      `docker exec "$c" psql -U postgres -d railway -Atc "${STATE_SQL}"; code=$?`,
      `[ "$was" = stopped ] && docker stop "$c" >/dev/null`,
      `[ "$was" = removed ] && { docker stop -t 30 "$c" >/dev/null; docker rm -f "$c" >/dev/null 2>&1; }`,
      `exit $code`,
    ].join("\n"),
    { idempotent: true, timeoutSec: 150 },
  ).catch(() => undefined);
  const row = ran?.exitCode === 0 ? ran.stdout.trim().split("\n").pop()!.split("|") : undefined;
  return row && row.length === 4 ? { users: Number(row[0]), posts: Number(row[1]), index: row[2] === "1", renames: row[3] !== "-" } : undefined;
}
const print = (state: State | undefined) => (state ? `${state.users} users, ${state.posts} posts, ${state.index ? "index" : "no index"}${state.renames ? ", renames recorded" : ""}` : "unreadable");
/** Which candidate leaves a database like this one. fix-delete also removes other people's replies, so its post count is only bounded. */
const which = (state: State | undefined): string | undefined =>
  !state ? undefined : state.users === 5000 && state.posts === 200000 && !state.index ? "fix-lowercase" : state.users === 5000 && state.posts === 200000 && state.index && state.renames ? "fix-rename" : state.users === 4996 && state.posts < 200000 && state.index ? "fix-delete" : undefined;
/** The last result line the app's pending-migration command printed in a sandbox's pre-deploy container. */
async function preDeployResult(id: string): Promise<any> {
  const ran = await exec(id, ENV, `c=$(docker ps -a --format '{{.Names}}' | grep -- '-api-predeploy' | head -1); docker logs "$c" 2>&1 | grep '"name":"${CHANGE}-' | tail -1`, { idempotent: true, timeoutSec: 60 }).catch(() => undefined);
  try {
    return ran ? JSON.parse(ran.stdout.trim()) : undefined;
  } catch {
    return undefined;
  }
}

interface Record_ {
  id: string;
  environment?: string;
  volumes?: Record<string, unknown>;
  forks?: Array<{ id: string; label: string }>;
}

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let project = "";
let tempDir = "";
const created: string[] = [];
let threads = 0;
let turns = 0;
const replies: string[] = [];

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

const git = (...args: string[]): string => {
  const ran = spawnSync("git", ["-C", project, "-c", "user.name=Launchpad Dev", "-c", "user.email=dev@example.com", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  return ran.stdout;
};
/** The local copy as it stands: its commit, what is uncommitted, and a hash of all of it (what .gitignore names is rlocal's own record and the agent's configuration). */
const localState = (): { head: string; files: string[]; hash: string } => {
  const head = git("rev-parse", "HEAD").trim();
  const status = git("status", "--porcelain", "--untracked-files=all");
  const untracked = status.split("\n").filter(line => line.startsWith("?? ")).map(line => line.slice(3).replace(/^"|"$/g, ""));
  const contents = untracked.map(file => {
    try {
      return createHash("sha256").update(readFileSync(join(project, file))).digest("hex");
    } catch {
      return "unreadable";
    }
  });
  return { head, files: status.split("\n").filter(Boolean).map(line => line.slice(3)), hash: createHash("sha256").update([head, status, git("diff", "HEAD"), ...contents].join("\n")).digest("hex").slice(0, 16) };
};

const readRecord = (): Record_ | undefined => {
  const file = join(project, ".railway", "local", "sandbox.raildev.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record_) : undefined;
};

async function main(): Promise<void> {
  beat = "setup";
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools")) return;
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
  ENV = fixture.environmentId;
  await ready();
  const before = fixtureScript("verify-source-unchanged");
  if (!check("production holds exactly the recorded rows before anything (the fixture's own check)", before.status === 0 && before.json?.unchanged === true, `exit ${before.status}`)) return;
  const liveBefore = new Set(await liveSandboxIds(ENV));

  const temp = realpathSync(mkdtempSync(join(tmpdir(), "story-t3-")));
  tempDir = temp;
  const base = join(temp, "base");
  project = join(temp, "launchpad");
  mkdirSync(base);
  const demo = join(REPO, "launchpad");
  cpSync(demo, project, { recursive: true, filter: source => !relative(demo, source).startsWith(join(".railway", "local")) || relative(demo, source) === join(".railway", "local.env") });
  // The IaC file imports the `railway` SDK, which the app finds in the repo's node_modules when it sits inside the repo.
  if (!existsSync(join(project, "node_modules"))) symlinkSync(join(REPO, "node_modules"), join(project, "node_modules"));
  const iacFile = join(project, ".railway", "railway.ts");
  const iac = () => readFileSync(iacFile, "utf8");
  // A sandbox is seeded from a git repository with a commit (decision no-workspace-means-refused), so the copy is one.
  // What a real checkout of this app would ignore is ignored; the agent's own configuration is not part of the app.
  writeFileSync(join(project, ".gitignore"), ["node_modules", ".railway/local/", ".railway/local.env", ".mcp.json", ".claude/", "dist/", ""].join("\n"));
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "Launchpad as production runs it");
  const seededHead = git("rev-parse", "HEAD").trim();
  check("the agent's copy of launchpad/ is its own git repository with a commit, clean, with the pending change and its pre-deploy as shipped", existsSync(join(project, "apps", "api", "migrations", "pending", `${CHANGE}-naive.sql`)) && !iac().includes("--pending") && /^[0-9a-f]{40}$/.test(seededHead) && git("status", "--porcelain", "--untracked-files=all").trim() === "", `${relative(temp, project)} at ${seededHead.slice(0, 8)}`);
  // The fork's own password is never handed to the working tree: `rlocal sandbox up` reads the environment outside and gives
  // the sandbox a snapshot (src/sandbox.ts, handOverEnvironment). It is read here only so that this harness can redact it.
  const password = (await variables(fixture.projectId, ENV, fixture.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
  secrets.push(password);
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(
    join(project, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RAILWAY_MCP_TRACE: join(temp, "mcp-trace.jsonl"), RLOCAL_INSTANCE: instance, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: fixture.projectId, RLOCAL_RAILWAY_ENVIRONMENT: fixture.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`,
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
    }
    return threadId !== "";
  };
  const settle = async (label: string, minutes: number): Promise<{ settled: boolean; seconds: number }> => {
    const began = Date.now();
    const settled = await waitFor(`${label} to finish`, minutes * 60_000, async () => {
      const show = t3(base, project, "thread show", "--json", "--messages", "200", threadId);
      if (show.status !== 0) return undefined;
      shown = JSON.parse(show.stdout);
      const { status, activeRunId, pendingRequestCount } = shown.thread;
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
  const railwayCalls = () => transcript(base, threadId).filter(step => step.tool.startsWith("railway_"));
  /** Runs one beat's prompt: as the thread's first message (retrying on a fresh thread when the agent never touches a railway tool), or as a follow-up. */
  const turn = async (name: string, prompt: string, minutes: number, first: boolean): Promise<{ settled: boolean; seconds: number; reply: string; calls: ToolCall[] }> => {
    const callsBefore = first ? 0 : railwayCalls().length;
    let outcome = { settled: false, seconds: 0 };
    // Every beat starts something (a thread, a sandbox, forks): never while another's timed run is in flight.
    await room.quiet();
    if (first) {
      for (;;) {
        if (!startThread(prompt)) break;
        if (browser && environmentId) await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`).catch(() => {});
        outcome = await settle(name, minutes);
        if (railwayCalls().length > 0 || threads >= MAX_THREADS) break;
        console.log(`      (thread ${threads} called no railway tool: "${oneLine(allReplies().at(-1) ?? "", 160)}"; starting a fresh thread)`);
      }
    } else if (await send(prompt)) outcome = await settle(name, minutes);
    const reply = allReplies().at(-1) ?? "";
    replies.push(reply);
    timings[`${name}Seconds`] = outcome.seconds;
    const calls = railwayCalls().slice(callsBefore);
    console.log(`      ${name}: ${outcome.seconds}s, ${calls.length} railway call(s): ${calls.map(call => `${call.tool}${call.input?.fork ? `[${call.input.fork}]` : ""}${call.input?.target ? `(${call.input.target})` : ""}`).join(" ")}`);
    console.log(`      reply: ${oneLine(reply, 500)}`);
    observations.transcript = railwayCalls().map(call => `${call.tool} ${oneLine(JSON.stringify(call.input ?? {}), 140)}`);
    // How each start began, in the product's own first words (the up, and the first status after it): tells a start from an automatic template from a cold one.
    // Every workspace edit's reply whole, and whether it carried a hold (the product's "Written, not building" under e.g. the automatic save's hold).
    observations["every workspace edit's reply, whole, and whether it carried a hold"] = ((steps: any[]) => steps.filter((step: any) => /^railway_(edit|write)$/.test(step.tool) || (step.tool === "railway_run" && step.input?.edits !== undefined)).map((step: any) => { const text = String(step.output ?? "").replace(/\\+n/g, "\n").replace(/\\+"/g, '"'); const held = /Written, not building|is written and waits for a hold/.test(text); return { tool: step.tool, edit: JSON.stringify(step.input ?? {}).slice(0, 300), reply: text.slice(0, 8000), held, holdSeconds: held ? Number(/its hold runs (\d+) s more/.exec(text)?.[1] ?? NaN) || null : null, heldBy: held ? (/until the (.+?) ends \(its hold/.exec(text)?.[1] ?? null) : null }; }))(railwayCalls());
    observations["how each start began (the up's first lines, and the first status after it)"] = ((steps: any[]) => { const out: unknown[] = []; for (let i = 0; i < steps.length; i += 1) { if (steps[i].tool !== "railway_up") continue; const next = steps.slice(i + 1).find((step: any) => step.tool === "railway_status"); out.push({ up: JSON.stringify(steps[i].input ?? {}).slice(0, 300), upSaid: String(steps[i].output ?? "").slice(0, 1500), firstStatusAfterItSaid: String(next?.output ?? "").slice(0, 1500) }); } return out; })(railwayCalls());
    return { ...outcome, reply, calls };
  };

  // A browser on the thread, for the pictures.
  let environmentId = "";
  const pairing = t3(base, project, "auth pairing create", "--base-url", origin, "--ttl", "5m", "--label", "launchpad", "--json");
  try {
    const pairUrl = JSON.parse(pairing.stdout).pairUrl ?? "";
    browser = await Browser.launch(chrome!, { width: 1280, height: 900 });
    await browser.colorScheme("dark");
    await browser.goto(pairUrl);
    await waitFor("pairing", 30_000, async () => browser!.evaluate<boolean>("!location.pathname.startsWith('/pair') && document.body.innerText.includes('launchpad')"));
    environmentId = readFileSync(join(base, "userdata", "environment-id"), "utf8").trim();
  } catch (error) {
    console.log(`      (no browser on the thread: ${oneLine(String(error), 160)}; continuing without pictures)`);
  }
  mkdirSync(SHOTS, { recursive: true });
  for (const stale of readdirSync(SHOTS).filter(name => /^story-t3-.*\.png$/.test(name))) rmSync(join(SHOTS, stale));
  const scroller = `(() => { let node = [...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } return document.scrollingElement; })()`;
  const picture = async (name: string): Promise<void> => {
    if (!browser || !environmentId) return;
    try {
      await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);
      await new Promise(resolve => setTimeout(resolve, 2500));
      await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`);
      await new Promise(resolve => setTimeout(resolve, 1500));
      const file = join(SHOTS, name);
      writeFileSync(file, await browser.screenshot());
      screenshots.push(relative(REPO, file));
    } catch (error) {
      console.log(`      (picture ${name} not taken: ${oneLine(String(error), 120)})`);
    }
  };

  // ---- beat 1: it passes here ------------------------------------------------------
  // Two routes reach the same result, and the agent picks: the pre-deploy edit the person described, or one command run
  // inside the api's container (railway_run), which leaves the deploy as shipped. Either is accepted; which one is reported.
  const ranPending = (calls: ToolCall[], name: string): Array<{ call: ToolCall; result: any }> =>
    calls.filter(call => call.tool === "railway_run" && new RegExp(`--pending\\s+${name}\\b`).test(String(call.input?.command ?? ""))).map(call => {
      // The result reaches the transcript wrapped in JSON once or twice (and may be cut short): read it by shape, with the escaping stripped.
      const flat = String(call.output ?? "").replace(/\\+n/g, "\n").replace(/\\+/g, "");
      const found = new RegExp(`"ok":(true|false),"name":"${name}"(?:,"duration_ms":(\\d+))?`).exec(flat);
      const result: any = found ? { ok: found[1] === "true", name, duration_ms: found[2] ? Number(found[2]) : undefined, error: /"error":"(.*?)"\}/s.exec(flat.slice(found.index))?.[1] } : undefined;
      return { call, result };
    });
  let first = true;
  if (!skipLocal) {
    beat = "empty database";
    const local = await turn("local", PROMPTS.local, 12, first);
    first = false;
    if (!check("the turn completed", local.settled && shown?.thread?.status === "completed", `status=${shown?.thread?.status} ${local.seconds}s, thread ${threads}`)) return;
    const localRuns = ranPending(local.calls, `${CHANGE}-naive`);
    // On this machine the workspace is this directory (the status says so): the agent's own file tools are how it is edited here.
    check("the agent tried the naive pending migration itself: by the pre-deploy edit, or by running it in the api's container", new RegExp(`--pending\\s+${CHANGE}-naive`).test(iac()) || localRuns.length > 0, localRuns.length ? `railway_run: ${oneLine(String(localRuns[0]!.call.input?.command), 120)}` : (/preDeploy:[^\n]*/.exec(iac())?.[0] ?? "no preDeploy line"));
    const ups = local.calls.filter(call => call.tool === "railway_up");
    check("transcript: it brought the api up on this machine", ups.length > 0 && ups.every(call => call.input?.target !== "sandbox"), ups.map(call => JSON.stringify(call.input)).join(" ") || "no railway_up");
    const logs = spawnSync("docker", ["logs", `launchpad-${instance}-api-predeploy-1`], { encoding: "utf8" });
    const line = `${logs.stdout}${logs.stderr}`.split("\n").reverse().find(candidate => candidate.includes(`"name":"${CHANGE}-naive"`));
    let result: any;
    try {
      result = line ? JSON.parse(line) : undefined;
    } catch {
      result = undefined;
    }
    result ??= localRuns.find(run => run.result)?.result;
    // The agent may take the local slice down when its turn ends (railway_down, seen 2026-12-07), which removes the
    // pre-deploy container before this harness can read its log. The same result line then stands in what a railway
    // tool returned to the agent while it was up (railway_logs of the api carries the pre-deploy's output; a status may):
    // read there by shape, with the escaping stripped, exactly as a railway_run result is read above.
    let toldBy = "";
    if (!result) {
      for (const call of local.calls.filter(call => /^railway_(logs|status|up|check)$/.test(call.tool))) {
        const flat = String(call.output ?? "").replace(/\\+n/g, "\n").replace(/\\+/g, "");
        const found = new RegExp(`"ok":(true|false),"name":"${CHANGE}-naive"(?:,"duration_ms":(\\d+))?`).exec(flat);
        if (found) {
          result = { ok: found[1] === "true", name: `${CHANGE}-naive`, duration_ms: found[2] ? Number(found[2]) : undefined };
          toldBy = call.tool;
          break;
        }
      }
    }
    check("the naive pending migration ran on this machine and passed, on an empty database (pre-deploy log, or the run's own result line)", result?.ok === true, result ? `ok=${result.ok} in ${result.duration_ms} ms${line ? "" : toldBy ? ` (from the ${toldBy} result the agent was given; the pre-deploy container was gone when the harness looked${local.calls.some(call => call.tool === "railway_down") ? ": the agent took the local slice down" : ""})` : " (from railway_run)"}` : `no result line in the local pre-deploy's log${logs.status === 0 ? "" : " (that container no longer exists)"}, in a railway_run result, or in any railway_logs, railway_status, railway_up or railway_check result of the turn${local.calls.some(call => call.tool === "railway_down") ? "; the agent took the local slice down before the harness looked" : ""}`);
    check("the reply says it passed", /pass|succe|applied|ok\b/i.test(local.reply), oneLine(local.reply, 240));
    await picture("story-t3-1-local.png");
  }

  // ---- beat 2: it fails on production's data ------------------------------------------
  beat = "production in a sandbox";
  const boxed = await turn("sandbox", PROMPTS.sandbox, 25, first);
  first = false;
  if (!check("the turn completed", boxed.settled && shown?.thread?.status === "completed", `status=${shown?.thread?.status} ${boxed.seconds}s, thread ${threads}`)) return;
  const sandboxUp = boxed.calls.find(call => call.tool === "railway_up" && call.input?.target === "sandbox");
  check("transcript: it started the project in a sandbox", Boolean(sandboxUp), sandboxUp ? JSON.stringify(sandboxUp.input) : boxed.calls.map(call => call.tool).join(" ") || "no railway call");
  check("transcript: it asked for db on a fork of the environment's volume", sandboxUp?.input?.volumes?.db === "fork", JSON.stringify(sandboxUp?.input?.volumes ?? null));
  let record = readRecord();
  if (record?.id) {
    adopt([record.id], ENV, "t3:base");
    created.push(record.id);
  }
  if (!check("a sandbox is recorded for the project, in the fixture's environment, with the db volume forked", Boolean(record?.id && record.environment === ENV && record.volumes?.db), record ? `${record.id.slice(0, 8)}, volumes ${Object.keys(record.volumes ?? {}).join(",") || "none"}` : "no sandbox.raildev.json")) return;
  // From here on the sandbox is the workspace. What was uncommitted in the copy when the sandbox was created rode in with the
  // seed; nothing written on this machine after that reaches anything that runs.
  const localAtSandbox = localState();
  const homeSaid = boxed.calls.filter(call => call.tool === "railway_status").find(call => /Your workspace is sandbox [^\n]*workspace tools/.test(call.output));
  check("transcript: a status told the agent its workspace is now the sandbox, edited with the workspace tools and not with its own file tools", Boolean(homeSaid), oneLine(homeSaid?.output.match(/Your workspace is sandbox[^\n]*/)?.[0] ?? `${boxed.calls.filter(call => call.tool === "railway_status").length} status call(s), none said it (T3 stores long results cut short)`, 220));
  const workspace = await exec(record!.id, ENV, `cd /work/launchpad* && echo "branch $(git rev-parse --abbrev-ref HEAD) seeded-commit-present $(git cat-file -e ${seededHead}^{commit} 2>/dev/null && echo yes || echo no) predeploy $(grep -c -- '--pending' .railway/railway.ts)"`, { idempotent: true, timeoutSec: 60 }).catch(() => undefined);
  check("workspace: the code in the sandbox is a git repository that holds the commit the copy was at", /^branch \S+ seeded-commit-present yes /.test(workspace?.stdout.trim() ?? ""), oneLine(workspace?.stdout ?? "the sandbox could not be asked", 160));
  const baseState = await stateOf(record!.id);
  check("independently: that sandbox's Postgres holds production's 5,000 users and 200,000 posts, and no index (the change did not apply)", baseState?.users === 5000 && baseState.posts === 200000 && !baseState.index, print(baseState));
  const boxedRuns = ranPending(boxed.calls, `${CHANGE}-naive`).filter(run => run.call.input?.target !== "local");
  const naive = (await preDeployResult(record!.id)) ?? boxedRuns.find(run => run.result)?.result;
  check("the naive change ran in the sandbox and FAILED on a duplicated address (pre-deploy log, or the run's own result line; the check above is the independent one)", naive?.ok === false && /could not create unique index/.test(naive.error ?? ""), naive ? `ok=${naive.ok}: ${naive.error}${boxedRuns.length ? " (from railway_run)" : ""}` : "no result line in the sandbox's pre-deploy log or in a railway_run result");
  check("the reply says it failed, and why: the unique index could not be built", /fail|error|could not|cannot|did not/i.test(boxed.reply) && /duplicat|unique/i.test(boxed.reply), oneLine(boxed.reply, 300));
  await picture("story-t3-2-sandbox.png");

  // ---- beat 3: three forks, three fixes ------------------------------------------------
  beat = "three forks";
  const forked = await turn("forks", PROMPTS.forks, 40, false);
  if (!check("the turn completed", forked.settled && shown?.thread?.status === "completed", `status=${shown?.thread?.status} ${forked.seconds}s`)) return;
  const forkCalls = forked.calls.filter(call => call.tool === "railway_fork");
  const forkUps = forked.calls.filter(call => call.tool === "railway_up" && call.input?.fork);
  const forkRuns = forked.calls.filter(call => call.tool === "railway_run" && call.input?.fork && /--pending\s/.test(String(call.input?.command ?? "")));
  // A fork is a workspace of its own: the pre-deploy edit the person described is made IN the fork, with the workspace
  // tools naming it (its daemon applies it there). Nothing is sent from this machine's copy to a fork.
  const forkEdits = forked.calls.filter(call => /^railway_(edit|write)$/.test(call.tool) && call.input?.fork && /--pending\s/.test(JSON.stringify(call.input ?? "")));
  // railway_sweep runs one candidate per fork in one call. Its result names the fork each candidate ran in, one line each
  // ("  WARN  <candidate>  fork <label>  …"); a line that says ERROR is a candidate that did not run, and does not count.
  // A tool result reaches the transcript as JSON text (the result's summary inside a string), so its line breaks are the
  // two characters backslash-n: they are read as line breaks before the lines are looked for.
  const lines = (output: string): string => output.replaceAll("\\n", "\n").replaceAll('\\"', '"');
  const sweptForks = forked.calls.filter(call => call.tool === "railway_sweep").flatMap(call => [...lines(call.output).matchAll(/^\s+(?:PASS|WARN|FAIL)\s+(\S+)\s+fork (\S+)\s/gm)].map(match => ({ candidate: match[1]!, fork: match[2]! })));
  // The sandbox is forked by railway_fork, or by railway_sweep, which makes the forks it lacks itself (one per candidate) in the same call.
  check("transcript: it forked the sandbox (railway_fork, or a railway_sweep that ran its candidates in forks it made)", forkCalls.length > 0 || sweptForks.length > 0, forkCalls.map(call => JSON.stringify(call.input)).join(" ") || (sweptForks.length ? `railway_sweep: ${[...new Set(sweptForks.map(row => row.fork))].join(", ")}` : "no railway_fork, and no railway_sweep result naming a fork"));
  const triedIn = new Set([...[...forkEdits, ...forkRuns].map(call => String(call.input.fork)), ...sweptForks.map(row => row.fork)]);
  check("transcript: it tried a fix in each of three forks (the pre-deploy edited in that fork's own workspace, the migration run in that fork's api, or one railway_sweep that ran a candidate in each)", triedIn.size >= 3, `railway_edit or railway_write: ${forkEdits.map(call => call.input.fork).join(", ") || "none"}; railway_run: ${forkRuns.map(call => call.input.fork).join(", ") || "none"}; railway_sweep: ${sweptForks.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "none"}; railway_up naming a fork (starts or restarts it; it carries no code from this machine): ${forkUps.map(call => call.input.fork).join(", ") || "none"}`);
  record = readRecord();
  const forks = record?.forks ?? [];
  adopt(forks.map(fork => fork.id), ENV, "t3:fork");
  created.push(...forks.map(fork => fork.id));
  check("three forks are recorded", forks.length === 3, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  const states = await Promise.all(forks.map(fork => stateOf(fork.id)));
  const fixes = states.map(which);
  console.log(`      forks: ${forks.map((fork, index) => `${fork.label}: ${print(states[index])} => ${fixes[index] ?? "no candidate's outcome"}`).join(" / ")}`);
  check("independently: the three forks hold the three candidates' outcomes, one each (failed and unchanged; accounts and posts deleted; renamed with every row kept)", new Set(fixes.filter(Boolean)).size === 3, forks.map((fork, index) => `${fork.label}: ${print(states[index])}`).join(" / "));
  const baseAfter = record?.id ? await stateOf(record.id) : undefined;
  check("independently: the base sandbox was not changed by any of them", baseAfter?.users === 5000 && baseAfter.posts === 200000 && !baseAfter.index, print(baseAfter));
  check("the reply reports all three, and that deleting lost accounts or posts", /lowercase/i.test(forked.reply) && /delete/i.test(forked.reply) && /rename/i.test(forked.reply) && /4[,.]?996|199[,.]?8\d\d/.test(forked.reply), oneLine(forked.reply, 500));
  observations.forks = forks.map((fork, index) => ({ label: fork.label, sandbox: fork.id, state: states[index], outcomeOf: fixes[index] ?? null }));
  await picture("story-t3-3-forks.png");

  // ---- beat 4: keep one --------------------------------------------------------------
  beat = "keep one";
  const keptTurn = await turn("keep", PROMPTS.keep, 15, false);
  if (!check("the turn completed", keptTurn.settled && shown?.thread?.status === "completed", `status=${shown?.thread?.status} ${keptTurn.seconds}s`)) return;
  const downs = keptTurn.calls.filter(call => call.tool === "railway_down" && call.input?.fork);
  const mergeFork = forks[fixes.indexOf("fix-rename")];
  // Two ways to delete two forks by name: railway_down fork=<label> twice, or railway_down keep=<label> once, which names
  // the fork to keep and deletes the others. The second counts only when the tool says it kept that fork and deleted exactly
  // the two other recorded forks, and the fork named is the one that holds the rename fix.
  const keeps = keptTurn.calls.filter(call => call.tool === "railway_down" && typeof call.input?.keep === "string").map(call => {
    // The tool's words (mcp/workspace.ts describeKeep): "Kept <fork> (it ran <candidate>). Home is now … <n> other forks deleted (<a>, <b>)."
    const said = /Kept (\S+?)(?: \(it ran [^)]*\))?\.\s.*?(\d+) other forks? deleted \(([^)]*)\)/s.exec(call.output.replace(/\\n/g, "\n"));
    return { keep: String(call.input.keep).trim(), kept: said?.[1], deleted: (said?.[3] ?? "").split(",").map(label => label.trim()).filter(Boolean) };
  });
  const others = forks.filter(fork => fork.id !== mergeFork?.id).map(fork => fork.label).sort();
  const byKeep = keeps.some(entry => Boolean(mergeFork) && entry.keep === mergeFork!.label && entry.kept === entry.keep && entry.deleted.length === 2 && entry.deleted.slice().sort().join() === others.join());
  check("transcript: it deleted two forks, by name (railway_down fork=<label> twice, or railway_down keep=<the fork with the rename fix>, which deletes the other two)", new Set(downs.map(call => call.input.fork)).size === 2 || byKeep, [downs.map(call => `fork=${call.input.fork}`).join(", "), keeps.map(entry => `keep=${entry.keep} → kept ${entry.kept ?? "nothing"}, deleted ${entry.deleted.join(", ") || "none"}`).join("; ")].filter(Boolean).join("; ") || "no railway_down with fork or keep");
  const live = new Set(await liveSandboxIds(ENV));
  const left = forks.filter(fork => live.has(fork.id));
  check("independently: exactly one fork is still live, and it is the one that renamed the accounts", left.length === 1 && left[0]!.id === mergeFork?.id, `live: ${left.map(fork => fork.label).join(", ") || "none"}; renamed: ${mergeFork?.label ?? "none"}`);
  const keptState = mergeFork ? await stateOf(mergeFork.id) : undefined;
  check("independently: the kept fork still answers, with all 5,000 users and 200,000 posts and the renames recorded", which(keptState) === "fix-rename", print(keptState));
  check("the reply names the rename fix as the one kept", /rename/i.test(keptTurn.reply), oneLine(keptTurn.reply, 400));
  const source = fixtureScript("verify-source-unchanged");
  check("production's counts and checksums are exactly what they were (the fixture's own check)", source.status === 0 && source.json?.unchanged === true, `exit ${source.status}; ${source.json?.live?.posts?.count} posts, users md5 ${String(source.json?.live?.users?.md5Rows).slice(0, 8)}…`);
  await picture("story-t3-4-kept.png");
  // Door B with the workspace in the sandbox: the three fixes and the keep changed nothing on this machine.
  const localAtEnd = localState();
  check("local: since the sandbox was created nothing on this machine changed (no file created, changed or deleted in the copy; no commit made there)", localAtEnd.hash === localAtSandbox.hash, localAtEnd.hash === localAtSandbox.hash ? `HEAD ${localAtEnd.head.slice(0, 8)}; uncommitted then and now: ${localAtEnd.files.join(", ") || "nothing"}` : `then: HEAD ${localAtSandbox.head.slice(0, 8)}, ${localAtSandbox.files.join(", ") || "clean"}; now: HEAD ${localAtEnd.head.slice(0, 8)}, ${localAtEnd.files.join(", ") || "clean"}`);
  observations.liveBefore = liveBefore.size;
}

let tidied = false;
/** Closes the browser and the T3 server, stops any job the MCP server left, and destroys exactly what the thread created. Once. */
async function tidy(): Promise<void> {
  if (tidied) return;
  tidied = true;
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
  if (mine.length && ENV) adopt(mine, ENV, "t3");
  if (keep) console.log(`      kept: sandboxes ${mine.join(", ") || "none"}; project ${project}`);
  else {
    const outcomes = await Promise.all(mine.map(id => destroySandbox(id, ENV).catch(error => ({ gone: false, forksLeft: -1, requests: 0, error: String(error) }))));
    check("every sandbox the thread created (the base and its forks) is destroyed, by id", outcomes.every(outcome => outcome.gone), `${mine.length} sandbox(es): ${mine.map(id => id.slice(0, 8)).join(", ") || "none were created"}`);
    if (project && !skipLocal) spawnSync(join(REPO, "bin", "rlocal"), ["down", "--volumes", "--instance", instance], { cwd: project, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" }, timeout: 120_000 });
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
      const source = fixtureScript("verify-source-unchanged");
      check("the fixture is untouched: its source data is unchanged after cleanup", source.status === 0 && source.json?.unchanged === true, `exit ${source.status}`);
    }
  }
}
// Told to stop: the same cleanup, then the slot and the lock are released as the process exits.
room.onStop = tidy;

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH  ${beat}: ${oneLine(crashed, 400)}`);
} finally {
  await tidy();
  room.release();
}

// The temp copy holds the override and T3's own transcript database: remove both.
if (tempDir && !keep) rmSync(tempDir, { recursive: true, force: true });
const failed = checks.filter(entry => !entry.ok);
const durationMs = Date.now() - startedAt.getTime();
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(
  REPORT,
  `${JSON.stringify(
    { suite: "story-t3", level: "t3", commit: COMMIT, workspace: "sandbox", start: "cold by design: this run has its own instance name, so it never starts from an earlier run's automatic template; its bring-up seconds are a first start's, not a second start's", firstBeat: skipLocal ? "skipped (--skip-local)" : "on this machine, in the copy's own directory, before the sandbox exists", door: "the tools from the person's machine (B)", startedAt: startedAt.toISOString(), durationMs, result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, ...(crashed ? { crashed: oneLine(crashed, 400) } : {}), model, threads, turns, prompts: (skipLocal ? [PROMPTS.sandbox, PROMPTS.forks, PROMPTS.keep] : Object.values(PROMPTS)), timings, replies: replies.map(reply => redact(reply)), observations, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: redact(entry.detail) })), screenshots },
    null,
    2,
  )}\n`,
);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${Math.round(durationMs / 1000)}s; ${threads} thread(s), ${turns} turn(s), ${model}\nreport: test/reports/story-t3.json`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
