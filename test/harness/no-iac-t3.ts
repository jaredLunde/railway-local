// "No IaC? Still works", at T3 level: one real T3 Code thread in a checkout
// that has NO Railway IaC file and is linked to an environment.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/harness/no-iac-t3.ts [--model <slug>] [--keep]
//
// A copy of launchpad/ (the real app) with its whole `.railway` directory
// removed is linked (rlocal link) to the app's production fixture on raildev.
// The person's prompt is plain words, no tool names. Asserted three ways, kept
// apart: the transcript T3 recorded (what the agent called and was told), this
// machine's Docker and HTTP (what really runs), and the fixture (unchanged;
// it is only ever read).
//
// The T3 mechanics (isolated `t3 serve`, pairing, transcript rows, the deny
// rules, server key `railway-dev`, CLAUDE_CODE_MCP_STARTUP_WAIT_MS) are those
// of test/t3/sandbox.ts; the browser driver is imported from test/t3/cdp.ts.
// It bills agent turns to this machine's Claude Code login: one thread, and
// one more fresh thread only if the first ends without touching a railway
// tool. The count is in the report. Target: this machine's Docker.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readSnapshot } from "../../src/environment.ts";
import { mintToken, raildevGql } from "../../src/raildev.ts";
import { Browser, findChrome, waitFor } from "../t3/cdp.ts";
import { httpRequest } from "./lib.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const RLOCAL = join(REPO, "bin", "rlocal");
const SHOT = join(REPO, "docs", "shots", "no-iac-thread.png");
const REPORT = join(REPO, "test", "reports", "no-iac-t3.json");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SERVER_NAME = "railway-dev";
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
const STARTUP_WAIT_MS = "8000";
const FIXTURE = JSON.parse(readFileSync(join(REPO, "test", "fixtures", "raildev-launchpad-app.json"), "utf8")) as { projectId: string; environmentId: string; projectName: string };
const INSTANCE = `noiac-t3-${Date.now().toString(36).slice(-4)}`;

const args = process.argv.slice(2);
const model = args.includes("--model") ? (args[args.indexOf("--model") + 1] ?? "claude-sonnet-5-5") : "claude-sonnet-5-5";
const keep = args.includes("--keep");
const startedAt = new Date();
// The commit this run is of: the ledger takes a report only with the commit it ran on (test/ledger/lib.ts, report-green `commit`).
// LOOP_COMMIT names it when this checkout is test-only commits past the commit whose src/, mcp/ and bin/ ran.
const COMMIT = spawnSync("git", ["-C", REPO, "rev-parse", process.env.LOOP_COMMIT ?? "HEAD"], { encoding: "utf8" }).stdout.trim();

// The job, in a person's words: no tool names, no flags, no mention of a link or a file.
const PROMPT = "Bring up the api against its real config and tell me if it is healthy. Leave it running.";

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const observations: Record<string, unknown> = {};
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
    if (!output.includes("\n") && output.includes("\\n")) output = output.replaceAll("\\n", "\n").replaceAll('\\"', '"');
    return { kind: "tool", tool: String(item.toolName ?? "").replace(`mcp__${SERVER_NAME}__`, ""), input: item.input, output: redact(output), status: item.status, app: item.output?.t3McpApp?.resourceUri };
  });
}

interface FrameState { family: string; rendered: string; mode: string; innerWidth: number; innerHeight: number; barState: string; rows: Record<string, string>; text: string }
const FRAME_READ = `(() => {
  const body = document.body;
  if (!body || !document.getElementById("frame")) return null;
  const d = body.dataset;
  const text = element => ((element && element.innerText) || "").replace(/\\s+/g, " ").trim();
  const rows = {};
  for (const row of document.querySelectorAll(".row[data-node]")) rows[row.dataset.node] = (row.querySelector("[data-status]") || { dataset: {} }).dataset.status || row.dataset.state || "";
  return { family: d.family || "", rendered: d.rendered || "", mode: d.mode || "", innerWidth: window.innerWidth, innerHeight: window.innerHeight, barState: text(document.querySelector("[data-bar-state]")), rows, text: text(body).slice(0, 600) };
})()`;

/** What each service's latest deployment is, read from the fixture now. Queries only. */
async function deployments(): Promise<Record<string, string>> {
  const answer = await raildevGql<{ environment: { serviceInstances: { edges: Array<{ node: { serviceName: string; latestDeployment?: { id: string; status: string } | null } }> } } }>(
    `query($id: String!) { environment(id: $id) { serviceInstances { edges { node { serviceName latestDeployment { id status } } } } } }`,
    { id: FIXTURE.environmentId },
  );
  return Object.fromEntries(answer.environment.serviceInstances.edges.map(({ node }) => [node.serviceName, `${node.latestDeployment?.id ?? "none"} ${node.latestDeployment?.status ?? ""}`.trim()]));
}

const docker = (...list: string[]): string => (spawnSync("docker", list, { encoding: "utf8" }).stdout ?? "").trim();

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let temp: string | undefined;
let project = "";
let slug = "";
let threads = 0;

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

/** rlocal in the copy, as the instance the MCP server uses. */
function rlocal(list: string[]): { status: number; out: string; stdout: string } {
  const ran = spawnSync(RLOCAL, list, { cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: INSTANCE, RLOCAL_NO_WATCH: "1", RLOCAL_RAILDEV_TOKEN: secret } });
  return { status: ran.status ?? 1, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}`, stdout: ran.stdout ?? "" };
}

async function main(): Promise<void> {
  // ---- prerequisites ---------------------------------------------------------
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools; set T3_PROOF_CHROME")) return;
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  if (!check("RLOCAL_RAILDEV_ROOT names the monorepo checkout", Boolean(root) && existsSync(String(root)), root ? root.replace(homedir(), "~") : "unset")) return;
  secret = await mintToken();
  check("a raildev token is minted for this harness's own reads", secret.length > 20, "held in memory only");
  const before = await deployments();
  check("fixture: every service has a successful latest deployment, before", Object.keys(before).length >= 7 && Object.values(before).every(text => text.endsWith("SUCCESS")), Object.entries(before).map(([name, text]) => `${name} ${text.slice(0, 8)}`).join(", "));

  // ---- the checkout: the real app, no IaC file, linked ---------------------------
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-no-iac-")));
  const base = join(temp, "base");
  project = join(temp, "launchpad");
  const trace = join(temp, "mcp-trace.jsonl");
  mkdirSync(base);
  const app = join(REPO, "launchpad");
  cpSync(app, project, { recursive: true, filter: path => !/(^|\/)(node_modules|\.railway)(\/|$)/.test(path.slice(app.length)) });
  if (!check("the checkout is the real app with no .railway directory (no IaC file anywhere above it either)", existsSync(join(project, "apps", "api", "package.json")) && !existsSync(join(project, ".railway")), "apps/, seed/")) return;
  const linked = rlocal(["link", `${FIXTURE.projectId}/${FIXTURE.environmentId}`, "--target", "raildev"]);
  const record = existsSync(join(project, ".railway", "local", "link.json")) ? readFileSync(join(project, ".railway", "local", "link.json"), "utf8") : "";
  if (!check("the checkout is linked to the fixture environment (rlocal link); the record holds no token", linked.status === 0 && record.includes(FIXTURE.environmentId) && !record.includes(secret), oneLine(linked.out, 110))) return;

  mkdirSync(join(project, ".claude"), { recursive: true });
  // No token, no project or environment id, no target: the link is all the server has to go by.
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RAILWAY_MCP_TRACE: trace, RLOCAL_RAILDEV_ROOT: root, RLOCAL_INSTANCE: INSTANCE } } } }, null, 2)}\n`);
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  const mcpJson = readFileSync(join(project, ".mcp.json"), "utf8");
  check("the project's .mcp.json holds no token and names no project, environment or target", !mcpJson.includes(secret) && !mcpJson.includes(FIXTURE.projectId) && !mcpJson.includes(FIXTURE.environmentId) && !/TARGET/.test(mcpJson), "RAILWAY_MCP_TRACE, RLOCAL_RAILDEV_ROOT, RLOCAL_INSTANCE");

  // ---- an isolated T3 Code server and a real thread ----------------------------
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  const { RLOCAL_RAILDEV_TOKEN: _held, RLOCAL_TARGET: _target, RLOCAL_SANDBOX_TARGET: _sandbox, RAILWAY_ENV: _mode, RLOCAL_INSTANCE: _instance, ...serveEnv } = process.env;
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", project], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...serveEnv, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: STARTUP_WAIT_MS } });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  const ready = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("isolated T3 server starts (with CLAUDE_CODE_MCP_STARTUP_WAIT_MS)", ready, ready ? origin : oneLine(log.slice(-400), 240))) return;
  const added = t3(base, project, "project add", "--title", "launchpad", project);
  if (!check("project is added over the CLI", added.status === 0, oneLine(added.stdout + added.stderr, 90))) return;
  const startThread = (): string => {
    const start = t3(base, project, "thread start", "--provider", "claudeAgent", "--model", model, "--json", project, PROMPT);
    threads += 1;
    try {
      return JSON.parse(start.stdout).threadId ?? "";
    } catch {
      note("thread start output", oneLine(start.stdout + start.stderr, 240));
      return "";
    }
  };
  let threadId = startThread();
  if (!check("thread starts over the CLI, with the job in plain words", threadId !== "", `${threadId} model=${model}: "${PROMPT}"`)) return;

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

  const APP_FRAMES = "[...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))";
  const readFrames = async (): Promise<FrameState[]> => (await browser!.frameEvaluate<FrameState | null>("/api/assets/", FRAME_READ)).filter((frame): frame is FrameState => frame !== null);
  const scroller = `(() => { let node = ${APP_FRAMES}[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } return document.scrollingElement; })()`;
  const seen = { families: new Set<string>(), upModes: [] as string[], apiStatuses: new Set<string>() };
  const watch = (frame: FrameState) => {
    if (frame.rendered !== "1") return;
    seen.families.add(frame.family);
    if (frame.family === "up") {
      if (seen.upModes.at(-1) !== frame.mode) seen.upModes.push(frame.mode);
      if (frame.rows.api) seen.apiStatuses.add(frame.rows.api);
    }
  };
  // Asked by this harness while the turn runs, so the proof does not depend on what the agent leaves behind.
  const during = { healthAt: "", status: 0, images: "" };
  const sample = async () => {
    if (during.healthAt) return;
    const liveSlug = `${FIXTURE.projectName}-${INSTANCE}`.toLowerCase();
    if (!docker("ps", "-q", "--filter", `label=com.docker.compose.project=${liveSlug}`, "--filter", "label=com.docker.compose.service=api", "--filter", "health=healthy")) return;
    let routerPort = 0;
    try {
      routerPort = JSON.parse(readFileSync(join(project, ".railway", "local", "state.json"), "utf8")).ports.router;
    } catch {
      return;
    }
    const answer = await httpRequest(routerPort, `api.${liveSlug}.localhost`, "/health").catch(() => undefined);
    if (answer?.status !== 200) return;
    during.status = answer.status;
    during.healthAt = new Date().toISOString();
    during.images = ["api", "db", "cache"].map(name => `${name} ${docker("inspect", "--format", "{{.State.Status}} {{.Config.Image}}", `${liveSlug}-${name}-1`).replace(/@sha256:(.{8}).*/, "@sha256:$1…")}`).join("; ");
  };
  let shown: any;
  const settle = async (minutes: number): Promise<{ settled: boolean; seconds: number }> => {
    const began = Date.now();
    const settled = await waitFor("the turn to finish", minutes * 60_000, async () => {
      try {
        (await readFrames()).forEach(watch);
      } catch {
        // The page is between renders.
      }
      await sample().catch(() => {});
      const show = t3(base, project, "thread show", "--json", "--messages", "200", threadId);
      if (show.status !== 0) return undefined;
      shown = JSON.parse(show.stdout);
      const { status, activeRunId, pendingRequestCount } = shown.thread;
      return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
    }, 900).then(() => true, () => false);
    return { settled, seconds: Math.round((Date.now() - began) / 1000) };
  };
  const replies = (): string[] => (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));

  let attempt = await settle(15);
  if (attempt.settled && !transcript(base, threadId).some(step => step.tool.startsWith("railway_"))) {
    // A thread can give up before touching a tool (the owner's own, unrelated `railway` server is listed as failed in every session). One fresh thread, once.
    note("first thread: no railway tool was called; starting one fresh thread", oneLine(replies().at(-1) ?? "", 260));
    threadId = startThread() || threadId;
    await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);
    attempt = await settle(15);
  }
  const thread = shown?.thread;
  check("the turn completed (`t3 thread show`)", attempt.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${attempt.seconds}s model=${thread?.model}${threads > 1 ? " (second thread)" : ""}`);

  // ---- the transcript: what the agent called and was told ---------------------------
  const steps = transcript(base, threadId);
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const stepLine = (step: ToolCall) => `${step.tool} ${oneLine(typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {}), 150)} → ${oneLine(step.output, 130)}`;
  console.log(`\n      ${steps.length} steps`);
  for (const step of steps) console.log(`      ${stepLine(step)}`);
  console.log("");
  const plans = railway.filter(step => step.tool === "railway_plan");
  const ups = railway.filter(step => step.tool === "railway_up");
  const statuses = railway.filter(step => step.tool === "railway_status");
  const checksRun = railway.filter(step => step.tool === "railway_check");
  const NOTICE = /Planned from the linked environment production of launchpad-app-prod-\w+: no IaC file here \(rlocal link for this directory, \.railway\/local\/link\.json\)\./;
  const noticed = [...plans, ...ups].find(step => NOTICE.test(step.output));
  check("transcript: no railway tool failed for want of an IaC file", railway.length > 0 && !railway.some(step => /No \.railway\/railway\.ts/.test(step.output)), `${railway.length} railway tool call(s): ${[...new Set(railway.map(step => step.tool))].join(", ")}`);
  check("transcript: the plan came from the linked environment, and the tool said so", Boolean(noticed), noticed ? `${noticed.tool}: ${oneLine(noticed.output.match(NOTICE)?.[0] ?? "", 150)}` : oneLine(plans[0]?.output ?? ups[0]?.output ?? "no plan or up result", 200));
  check("transcript: the agent looked at the plan before starting anything", plans.length >= 1 && ups.length >= 1 && railway.indexOf(plans[0]!) < railway.indexOf(ups[0]!), `${plans.length} plan(s), ${ups.length} up(s)`);
  const sliced = [...plans, ...ups].filter(step => JSON.stringify(step.input ?? {}).includes('"api"'));
  check("transcript: the slice asked for was the api (its databases come along)", sliced.length >= 1 && ups.some(step => JSON.stringify(step.input?.only ?? []).includes("api")), oneLine(JSON.stringify(ups[0]?.input ?? {}), 120));
  const readyStatus = [...statuses, ...ups].find(step => /\bREADY\b/.test(step.output));
  check("transcript: the slice came up (a status result says READY)", Boolean(readyStatus), readyStatus ? oneLine(readyStatus.output, 150) : oneLine(statuses.at(-1)?.output ?? "no status result", 200));
  check("transcript: the wiring check ran and passed", checksRun.some(step => /(\d+) of \1 checks passed|all \d+ checks passed|0 failed|Wiring verified|\b(\d+)\/\2\b/i.test(step.output) && !/exceeds maximum allowed tokens/.test(step.output)), oneLine(checksRun.at(-1)?.output ?? "railway_check was not called", 150));
  check("transcript: the agent did not reach for the Railway CLI, a link or an IaC file", !steps.some(step => step.kind === "shell" && /\b(railway|rlocal)\s+(link|login|init|up|status)\b/.test(String(step.input))) && !existsSync(join(project, ".railway", "railway.ts")), `${steps.filter(step => step.kind === "shell").length} shell command(s)`);

  // ---- this machine: is it really running --------------------------------------------
  const plan = rlocal(["plan", "--json"]);
  let parsed: { plan: { slug: string; router: { port: number }; services: Array<{ name: string; publicDomain?: string; image: string; deployed?: { deploymentId?: string } }> } } | undefined;
  try {
    parsed = JSON.parse(plan.stdout);
  } catch {
    // Reported below.
  }
  // The Compose project this run may look at and remove is its own and no other's: rlocal names it <project>-<instance>, and
  // this run's instance is unique. A slug without the instance (another project on this machine, such as one named
  // "launchpad") is never taken: nothing below filters on it or removes by it.
  const planned = String(parsed?.plan.slug ?? "");
  slug = planned.endsWith(`-${INSTANCE}`.toLowerCase()) ? planned : "";
  check("the plan's Compose project is this run's own (it ends with this run's instance name)", slug !== "", planned || "no slug in the plan");
  const rows = Object.fromEntries(
    docker("ps", "-a", "--filter", `label=com.docker.compose.project=${slug}`, "--format", '{{.Label "com.docker.compose.service"}}\t{{.ID}}\t{{.State}}\t{{.Status}}')
      .split("\n")
      .filter(Boolean)
      .map(line => {
        const [service, id, state, status] = line.split("\t") as [string, string, string, string];
        return [service, { state, status, image: docker("inspect", "--format", "{{.Config.Image}}", id) }];
      }),
  );
  check("Docker and HTTP, sampled by this harness while the turn ran: api, db and cache running on deployed images, /health 200", during.status === 200 && /api running .*@sha256:.*db running .*@sha256:.*cache running .*@sha256:/.test(during.images), during.healthAt ? `${during.healthAt}: GET /health ${during.status}; ${during.images}` : "never observed");
  const left = railway.some(step => step.tool === "railway_down");
  note("what the agent left", left ? "it stopped the slice before replying (its skill allows either, if the reply says which)" : "it left the slice running");
  if (left) {
    // The agent settled the slice by stopping it: the running proof is then the transcript's own READY and check, and the containers it left behind.
    const kept = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`).split("\n").filter(Boolean);
    check("Docker: the agent stopped the slice and its data volumes are kept, as its reply says", Object.keys(rows).length === 0 && kept.length >= 2, `${kept.length} volume(s) kept: ${kept.map(name => name.replace(`${slug}_`, "")).join(", ")}`);
  } else {
    check("Docker: api, db and cache are running for this instance, each on the image the environment deployed", ["api", "db", "cache"].every(name => rows[name]?.state === "running" && /@sha256:[0-9a-f]{64}$/.test(rows[name]!.image)), Object.entries(rows).map(([name, row]) => `${name} ${row.state} ${row.image.replace(/@sha256:(.{8}).*/, "@sha256:$1…")}`).join("; ") || `none for ${slug}`);
    const api = parsed?.plan.services.find(service => service.name === "api");
    const health = api?.publicDomain ? await httpRequest(parsed!.plan.router.port, api.publicDomain, "/health").catch(error => ({ status: 0, text: String(error) })) : { status: 0, text: "no route" };
    const status = api?.publicDomain ? await httpRequest(parsed!.plan.router.port, api.publicDomain, "/api/status").catch(() => ({ status: 0, text: "" })) : { status: 0, text: "" };
    check("HTTP: the api answers /health 200 through the local router, asked by this harness", health.status === 200, `GET http://${api?.publicDomain}:${parsed?.plan.router.port}/health → ${health.status}; /api/status ${status.status} ${oneLine(status.text, 90)}`);
    const cli = rlocal(["check"]);
    check("rlocal check, run by this harness on what the agent left: every check passes", cli.status === 0 && /(\d+) of \1 checks passed/.test(cli.out), cli.out.match(/\d+ of \d+ checks passed/)?.[0] ?? oneLine(cli.out.slice(-200)));
  }
  const pinned = (parsed?.plan.services ?? []).filter(service => ["api", "db", "cache"].includes(service.name) && service.deployed?.deploymentId && before[service.name]?.startsWith(service.deployed.deploymentId));
  check("the slice is pinned to the deployments the fixture runs", pinned.length === 3, pinned.map(service => `${service.name} ${service.deployed!.deploymentId!.slice(0, 8)}`).join(", "));

  // ---- what the person was told, and shown ----------------------------------------------
  const reply = replies().at(-1) ?? "";
  note("the agent's reply", oneLine(reply, 700));
  check("the reply says the api is healthy", /health/i.test(reply) && !/not healthy|unhealthy|failed to start/i.test(reply), oneLine(reply, 160));
  note("the reply names where the config came from", /linked|environment|production|deployed/i.test(reply) ? "yes (mentions the linked environment / deployed config)" : "no");
  const snapshot = existsSync(join(project, ".railway", "local", "environment.json")) ? readSnapshot(join(project, ".railway", "local", "environment.json")) : undefined;
  secrets.push(...new Set((snapshot?.services ?? []).flatMap(service => ["POSTGRES_PASSWORD", "PGPASSWORD", "REDIS_PASSWORD", "REDISPASSWORD", "SESSION_SECRET"].map(name => service.rendered[name] ?? "")).filter(value => value.length >= 8)));
  const raw = JSON.stringify(shown ?? {}) + spawnSync("sqlite3", ["-readonly", join(base, "userdata", "statev2.sqlite"), `select payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}'`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
  check("no secret of the environment, and no token, reached the thread", secrets.length >= 2 && ![secret, ...secrets].some(value => raw.includes(value)), `${secrets.length} secret values and the token searched for in the thread's rows and messages`);

  mkdirSync(join(REPO, "docs", "shots"), { recursive: true });
  let framed: FrameState | undefined;
  let inView: { x: number; y: number; width: number; height: number } | undefined;
  try {
    const height = await browser.evaluate<number>(`${scroller}.scrollHeight`);
    for (let top = height; top >= -250 && !framed; top -= 250) {
      await browser.evaluate(`${scroller}.scrollTo(0, ${Math.max(0, top)})`);
      await new Promise(resolve => setTimeout(resolve, 350));
      const mounted = await readFrames();
      mounted.forEach(watch);
      framed = mounted.find(frame => frame.family === "up" && frame.rendered === "1") ?? undefined;
    }
    if (!framed) {
      for (let top = 0; top <= height && !framed; top += 250) {
        await browser.evaluate(`${scroller}.scrollTo(0, ${top})`);
        await new Promise(resolve => setTimeout(resolve, 350));
        framed = (await readFrames()).find(frame => frame.family === "plan" && frame.rendered === "1") ?? undefined;
      }
    }
    if (framed) {
      // Bring the frame into the viewport and prove it is there before the picture is taken (the thread view likes to return to its end).
      const rectOf = `(() => { const frames = ${APP_FRAMES}; const sized = frames.filter(f => { const r = f.getBoundingClientRect(); return Math.abs(r.height - ${framed.innerHeight}) <= 3 && Math.abs(r.width - ${framed.innerWidth}) <= 3; }); const target = sized.length === 1 ? sized[0] : frames[${framed.family === "up" ? 1 : 0}] || frames[0]; if (!target) return null; const r = target.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`;
      for (let attempt = 0; attempt < 6 && !inView; attempt += 1) {
        const rect = await browser.evaluate<{ x: number; y: number; width: number; height: number } | null>(rectOf);
        if (!rect) break;
        if (rect.y >= 60 && rect.y <= 400) {
          inView = rect;
          break;
        }
        await browser.evaluate(`${scroller}.scrollBy(0, ${Math.round(rect.y - 110)})`);
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  } catch (error) {
    note("frame search", oneLine(String(error)));
  }
  writeFileSync(SHOT, await browser.screenshot());
  check("screenshot of the thread with its plan / bring-up frame in view", Boolean(framed && inView), framed ? `${relative(REPO, SHOT)}: ${framed.family} frame, mode ${framed.mode}, "${oneLine(framed.barState, 40)}", api ${framed.rows.api ?? "?"}; ${inView ? `frame at y=${Math.round(inView.y)} of 900` : "the frame could NOT be brought into view: the picture shows the end of the thread"}` : `${relative(REPO, SHOT)}: no railway frame was found on the page`);
  note("frames seen while the turn ran", `${[...seen.families].join(", ") || "none"}; bring-up modes ${seen.upModes.join(" > ") || "none"}; api ${[...seen.apiStatuses].join(" > ") || "?"}`);

  const after = await deployments();
  check("fixture: every service's latest deployment is the one it was before the thread", JSON.stringify(after) === JSON.stringify(before), Object.entries(after).map(([name, text]) => `${name} ${text.slice(0, 8)}`).join(", "));
  observations.transcript = steps.map(stepLine);
  // How each start began, in the product's own first words (the up, and the first status after it): tells a start from an automatic template from a cold one.
  // Every workspace edit's reply whole, and whether it carried a hold (the product's "Written, not building" under e.g. the automatic save's hold).
  observations["every workspace edit's reply, whole, and whether it carried a hold"] = ((steps: any[]) => steps.filter((step: any) => /^railway_(edit|write)$/.test(step.tool) || (step.tool === "railway_run" && step.input?.edits !== undefined)).map((step: any) => { const text = String(step.output ?? "").replace(/\\+n/g, "\n").replace(/\\+"/g, '"'); const held = /Written, not building|is written and waits for a hold/.test(text); return { tool: step.tool, edit: JSON.stringify(step.input ?? {}).slice(0, 300), reply: text.slice(0, 8000), held, holdSeconds: held ? Number(/its hold runs (\d+) s more/.exec(text)?.[1] ?? NaN) || null : null, heldBy: held ? (/until the (.+?) ends \(its hold/.exec(text)?.[1] ?? null) : null }; }))(steps);
  observations["how each start began (the up's first lines, and the first status after it)"] = ((steps: any[]) => { const out: unknown[] = []; for (let i = 0; i < steps.length; i += 1) { if (steps[i].tool !== "railway_up") continue; const next = steps.slice(i + 1).find((step: any) => step.tool === "railway_status"); out.push({ up: JSON.stringify(steps[i].input ?? {}).slice(0, 300), upSaid: String(steps[i].output ?? "").slice(0, 1500), firstStatusAfterItSaid: String(next?.output ?? "").slice(0, 1500) }); } return out; })(steps);
  observations.replies = replies().map(text => redact(text));
  observations.serverTrace = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => { try { const entry = JSON.parse(line); return entry.tool ? `${entry.tool} ${entry.ms}ms${entry.isError ? " ERROR" : ""}` : `read ${entry.resource}`; } catch { return ""; } }).filter(Boolean) : [];
}

let crashed = false;
try {
  await main();
} catch (error) {
  crashed = true;
  check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 400));
} finally {
  await browser?.close().catch(() => {});
  await stopServer();
  if (keep) console.log(`      kept: ${project} (instance ${INSTANCE})`);
  else if (project && existsSync(join(project, ".railway", "local", "link.json"))) {
    // Stop what the thread started (and its follower), by this instance only.
    const down = rlocal(["down", "--volumes"]);
    slug ||= `${FIXTURE.projectName}-${INSTANCE}`.toLowerCase();
    if (!slug.endsWith(`-${INSTANCE}`.toLowerCase())) throw new Error(`refusing to remove containers of Compose project "${slug}": it is not this run's instance ${INSTANCE}`);
    const ids = docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`);
    if (ids) spawnSync("docker", ["rm", "-f", ...ids.split("\n")], { stdio: "ignore" });
    const volumes = docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`);
    if (volumes) spawnSync("docker", ["volume", "rm", ...volumes.split("\n")], { stdio: "ignore" });
    const followers = spawnSync("pgrep", ["-f", project], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    for (const pid of followers) {
      try {
        process.kill(Number(pid), "SIGTERM");
      } catch {
        // Gone already.
      }
    }
    const leftover = [docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`), docker("volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`)].filter(Boolean);
    check("cleanup: the slice the thread started is stopped and its volumes deleted; nothing of the instance is left", leftover.length === 0, `${oneLine(down.out, 80)}; ${followers.length} process(es) of the checkout stopped`);
  }
  if (temp && !keep) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}

const failed = checks.filter(entry => !entry.ok);
const durationMs = Date.now() - startedAt.getTime();
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(REPORT, `${JSON.stringify({ suite: "no-iac-t3", commit: COMMIT, startedAt: startedAt.toISOString(), durationMs, result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, model, threads, target: "local Docker", prompt: PROMPT, checks, observations }, null, 2)}\n`);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}  ${checks.length - failed.length}/${checks.length} checks passed in ${(durationMs / 1000).toFixed(0)}s, ${threads} thread(s)  (report: ${relative(REPO, REPORT)})`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
