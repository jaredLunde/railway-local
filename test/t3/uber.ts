// End to end: a real T3 Code thread drives the Railway MCP server
// (mcp/server.ts) to bring up a slice of the demo project, and the MCP App
// views render inside T3's UI: one live bring-up, the verification evidence
// and the architecture canvas, not a canvas per status call.
//
//   node --experimental-strip-types test/t3/uber.ts [--model <slug>] [--provider <id>] [--keep] [--leave-up]
//
// What it proves, in order: the server speaks MCP and declares the app; an
// agent given a plain request (no tool names) starts a slice, waits for it,
// and checks the wiring; the thread holds ONE bring-up frame that reached
// ready by itself, a verification frame with its verdict, and the
// architecture when asked for; and, without trusting the UI, Docker and an HTTP request through the router show
// the slice is really running. Everything it starts is its own: a copy of
// demo/ in a temp directory, a T3 server on a free port with its own data
// directory, and a Compose project under a unique --instance. One agent turn
// is billed to this machine's Claude Code login.
//
// The slice runs on this machine's Docker and nothing here touches raildev, so no raildev slot is taken. It is a
// real T3 thread, so it holds /tmp/t3-harness.lock (owner's first line `thread`: one T3 window at a time, and never
// beside a timing run, which holds the same lock), and it starts nothing while another's /tmp/raildev-quiet exists
// (a timed run on this Mac would feel this machine's Docker building).
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Browser, findChrome, waitFor } from "./cdp.ts";
import { demoPackagesMissing, repoCommit } from "../harness/live.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const SHOTS = join(REPO, "docs", "shots");
const REPORT = join(REPO, "test", "reports", "t3-uber.json");
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const RLOCAL = join(REPO, "bin", "rlocal");
const SERVER = join(REPO, "mcp", "server.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
// Not "railway": the owner's user-level server (`railway mcp`, production) has that name. It is not denied by a rule:
// T3 refuses every app-to-server tool call while any deny rule could cover an MCP tool, which stops the views refreshing.
const SERVER_NAME = process.env.T3_SERVER_NAME ?? "railway-dev";
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
/** Claude Code starts a thread's first turn without waiting for project MCP servers; the skill pointer is in the server's instructions, so wait for it. */
const STARTUP_WAIT_MS = "8000";
const PROMPT = `Use the ${SERVER_NAME} tools to bring up just the api and whatever data it needs, on this machine. Wait until it's healthy, verify the wiring, and show me the architecture. Don't change any files, and leave it running when you're done: I want to look at it.`;

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const provider = option("--provider", "claudeAgent");
const model = option("--model", "claude-sonnet-5-5");
const keep = args.includes("--keep");
const leaveUp = args.includes("--leave-up");
const instance = `t3${randomBytes(3).toString("hex")}`;
const slug = `launchpad-${instance}`;
/**
 * The services a reply lists one to a line with their state ("- api: healthy", "| db | Online |"): what the bring-up
 * frame and the canvas already show. A sentence that names several services, or a line about a finding (a reference
 * that does not resolve, a replica count), is not one. Three or more such lines is a restatement.
 */
function restatedServices(reply: string): string[] {
  const row = /^\s*(?:[-*•|]|\d+[.)])?\s*[`*_]*(api|db|cache|uploads|web|worker|hello|heartbeat|router|postgres|redis|bucket)[`*_]*\s*(?:[:|–—-]|\bis\b|\()[^\n]*\b(online|running|healthy|ready|started|up|off|accepting connections|not running|stopped)\b/i;
  const seen = new Set<string>();
  for (const line of reply.split("\n")) {
    const found = row.exec(line);
    if (found) seen.add(found[1]!.toLowerCase());
  }
  return [...seen];
}

const startedAt = new Date();
// A fresh worktree has no demo/node_modules, and the demo's copy could then not be planned (test/harness/live.ts).
{
  const missing = demoPackagesMissing(REPO);
  if (missing) {
    console.error(missing);
    process.exit(2);
  }
}

// ---- the thread lock and the quiet file (docs/DIRECTIVES.md, "Running on raildev") ---------------------------------
const THREAD_LOCK = "/tmp/t3-harness.lock";
const QUIET_FILE = "/tmp/raildev-quiet";
const LOCK_MINE = `pid ${process.pid},`;
let lockHeld = false;
/** Releases the thread lock when, and only when, this process holds it. */
function releaseLock(): void {
  if (!lockHeld) return;
  lockHeld = false;
  try {
    if (readFileSync(join(THREAD_LOCK, "owner"), "utf8").includes(LOCK_MINE)) {
      rmSync(join(THREAD_LOCK, "owner"), { force: true });
      rmdirSync(THREAD_LOCK);
    }
  } catch {
    // Not there, or not this process's.
  }
}
process.on("exit", releaseLock);
for (let waited = 0; !lockHeld; waited += 5) {
  // Another's quiet file: a timed run is in flight. This harness never makes, overwrites or removes that file.
  if (!existsSync(QUIET_FILE)) {
    try {
      mkdirSync(THREAD_LOCK);
      writeFileSync(join(THREAD_LOCK, "owner"), `thread\ntest/t3/uber.ts: one real T3 thread on ${model}, its slice on this machine's Docker (nothing on raildev)\n${LOCK_MINE} since ${new Date().toISOString().slice(11, 19)}Z\n`);
      lockHeld = true;
      break;
    } catch {
      // Held by another thread or a timing run.
    }
  }
  if (waited % 60 === 0) console.log(`      waiting: ${existsSync(QUIET_FILE) ? `${QUIET_FILE} exists` : `${THREAD_LOCK} is held`} (${waited} s)`);
  await new Promise(resolve => setTimeout(resolve, 5000));
}

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const observations: Record<string, unknown> = {};
const screenshots: string[] = [];
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(66)}  ${detail}`);
  return ok;
}
function note(name: string, value: unknown): void {
  observations[name] = value;
  console.log(`INFO  ${name.padEnd(66)}  ${typeof value === "string" ? value : JSON.stringify(value)}`);
}

/** Pairing tokens and signed asset URLs must not reach the terminal or the report. */
const redact = (text: string): string => text.replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>").replace(/\/api\/assets\/[^/\s"]+/g, "/api/assets/<signed>");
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

/** What a host sees before any agent is involved. */
async function probeMcpServer(cwd: string): Promise<{ tools: any[]; mimeType?: string; htmlBytes: number; instructions: string }> {
  const child = spawn(process.execPath, [...NODE_ARGS, SERVER], { cwd, env: { ...process.env, RLOCAL_INSTANCE: instance }, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, any>();
  let buffer = "";
  child.stdout.on("data", chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line) {
        const message = JSON.parse(line);
        if (message.id !== undefined) replies.set(message.id, message);
      }
    }
  });
  let id = 0;
  const call = async (method: string, params: object = {}): Promise<any> => {
    const mine = ++id;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method, params })}\n`);
    const reply = await waitFor(`${method} reply`, 15_000, async () => replies.get(mine), 20);
    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };
  try {
    const initialized = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t3-uber", version: "0" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tools = (await call("tools/list")).tools;
    const uri = tools.find((tool: any) => tool._meta?.ui?.resourceUri)?._meta.ui.resourceUri;
    const content = uri ? (await call("resources/read", { uri })).contents[0] : undefined;
    return { tools, mimeType: content?.mimeType, htmlBytes: Buffer.byteLength(content?.text ?? ""), instructions: initialized.instructions ?? "" };
  } finally {
    child.kill();
  }
}

function httpGet(port: number, host: string, path: string): Promise<{ status: number; body: string; error: string }> {
  return new Promise(resolve => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { host: port === 80 ? host : `${host}:${port}` }, timeout: 8000 }, response => {
      let body = "";
      response.on("data", chunk => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, error: "" }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", error => resolve({ status: 0, body: "", error: error.message }));
    req.end();
  });
}

interface DockerRow { name: string; service: string; state: string; status: string }
function dockerRows(): DockerRow[] {
  const result = spawnSync("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${slug}`, "--format", "{{json .}}"], { encoding: "utf8" });
  return (result.stdout ?? "").split("\n").filter(Boolean).map(line => {
    const row = JSON.parse(line) as { Names: string; State: string; Status: string; Labels: string };
    return { name: row.Names, state: row.State, status: row.Status, service: row.Labels.split(",").find(label => label.startsWith("com.docker.compose.service="))?.split("=")[1] ?? "" };
  });
}

/**
 * The thread's own record of its tool calls. `t3 thread show` prints only the
 * messages, so this reads the turn items T3 stores for the thread (the rows
 * its UI draws tool calls from) out of the isolated server's database.
 */
function transcriptToolCalls(base: string, threadId: string): { calls: ToolCall[]; error: string } {
  const database = join(base, "userdata", "statev2.sqlite");
  const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}' and type = 'dynamic_tool' order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (query.status !== 0) return { calls: [], error: oneLine(query.stderr || "sqlite3 failed") };
  const calls: ToolCall[] = [];
  for (const row of JSON.parse(query.stdout || "[]") as Array<{ payload_json: string }>) {
    const item = JSON.parse(row.payload_json);
    const tool = String(item.toolName ?? "").replace(`mcp__${SERVER_NAME}__`, "");
    // What the model was given back: the result's text, which Claude Code fills from structuredContent.
    let output = "";
    const first = item.output?.result?.content?.[0]?.text;
    if (typeof first === "string") {
      try {
        let parsed = JSON.parse(first);
        // A result with no app arrives wrapped once more: {"content": "<the structured result as JSON>"}.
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
    calls.push({ tool, input: item.input, output, status: item.status, app: item.output?.t3McpApp?.resourceUri });
  }
  return { calls, error: "" };
}

interface ToolCall { tool: string; input: any; output: string; status?: string; app?: string }
interface Spot { x: number; y: number; shown: boolean }
interface FrameState {
  id: string; family: string; rendered: string; mode: string; tool: string; phase: string; theme: string; host: string; hostCaps: string; source: string; refresh: string; refreshCount: number; stale: string;
  displayMode: string; expand: string; wantedHeight: number; innerWidth: number; innerHeight: number; scrollHeight: number; csp: string; dataImage: string; inter: string; copied: string; scale: number;
  header: string; barState: string; title: string; clipped: string[];
  rows: Record<string, { state: string; status: string; url: string; urlText: string; steps: string; visible: boolean }>;
  cards: Record<string, { state: string; off: boolean; status: string; how: string; visible: boolean }>;
  edges: Array<{ id: string; status: string; length: number; crossed: string[] }>;
  evidence: Array<{ group: string; ok: boolean; text: string }>;
  verdict: string; verdictText: string; offFoot: string; failure: string;
  refreshButton: Spot | null; expandButton: Spot | null; copyButton: Spot | null;
}

let server: ChildProcess | undefined;
let browser: Browser | undefined;
let temp: string | undefined;
let project = "";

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

const FRAME_READ = `(() => {
  const body = document.body;
  if (!body || !document.getElementById("frame")) return null;
  const d = body.dataset;
  const text = element => (element && element.innerText) || "";
  const data = (element, key) => (element && element.dataset[key]) || "";
  // Rows are closed at rest (name and one fact). What a row holds is read with it opened; every row opened here is closed again before this returns.
  const openedHere = [];
  for (let n = 0; n < 80; n++) { const closed = [...document.querySelectorAll('.r > .r-line > button.r-main[aria-expanded="false"]')].find(button => !openedHere.includes(button.closest(".r").dataset.row)); if (!closed) break; openedHere.push(closed.closest(".r").dataset.row); closed.click(); }
  const closeAgain = () => { for (const id of openedHere) { const button = document.querySelector('.r[data-row="' + CSS.escape(id) + '"] > .r-line > button.r-main[aria-expanded="true"]'); if (button) button.click(); } if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); };
  const rows = {};
  for (const row of document.querySelectorAll(".r[data-node]")) {
    const rect = row.getBoundingClientRect();
    rows[row.dataset.node] = { state: row.dataset.state, status: row.dataset.status || "", url: data(row.querySelector("[data-url]"), "url"), urlText: text(row.querySelector("[data-url] .text")), steps: [...row.querySelectorAll("[data-step]")].map(step => step.dataset.step + ":" + step.dataset.stepState).join(" "), visible: rect.width > 0 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1 };
  }
  const canvas = document.querySelector("[data-canvas]");
  const bounds = canvas ? canvas.getBoundingClientRect() : null;
  const cards = {};
  const boxes = {};
  for (const card of document.querySelectorAll(".node[data-node]")) {
    const rect = card.getBoundingClientRect();
    cards[card.dataset.node] = { state: card.dataset.state, off: card.dataset.off === "true", status: data(card.querySelector("[data-status]"), "status"), how: data(card.querySelector("[data-how]"), "how"), visible: rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 };
    boxes[card.dataset.node] = { x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight };
  }
  // Walk every edge as drawn and name any card it passes behind, other than the two it joins.
  const edges = [...document.querySelectorAll("path.edge")].map(edge => {
    const length = edge.getTotalLength();
    const crossed = new Set();
    for (let at = 0; at <= length; at += 3) {
      const point = edge.getPointAtLength(at);
      for (const [name, box] of Object.entries(boxes)) if (name !== edge.dataset.from && name !== edge.dataset.to && point.x > box.x + 1 && point.x < box.x + box.w - 1 && point.y > box.y + 1 && point.y < box.y + box.h - 1) crossed.add(name);
    }
    return { id: edge.dataset.edge, status: edge.dataset.status, length: Math.round(length), crossed: [...crossed] };
  });
  const spot = element => { if (!element) return null; const r = element.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, shown: r.width > 0 }; };
  const clipped = [...document.querySelectorAll(".name, .modifier .what, .modifier .how, .r-name, .r-fact, #bar .project, #bar .title, .status")].filter(element => element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflow !== "visible").map(element => element.className + ":" + element.textContent.slice(0, 24));
  const verdict = document.querySelector("[data-verdict]");
  // The verdict in words is the header: its title, the sentence in the title's tooltip, and the figure on the right.
  const barTitle = document.querySelector("#bar .title");
  const read = {
    id: d.first || "", family: d.family || "", rendered: d.rendered || "", mode: d.mode || "", tool: d.tool || "", phase: d.phase || "", theme: document.documentElement.dataset.theme || "", host: d.host || "", hostCaps: d.hostCaps || "",
    source: d.source || "", refresh: d.refresh || "", refreshCount: Number(d.refreshCount || 0), stale: d.stale || "", displayMode: d.displayMode || "", expand: d.expand || "", wantedHeight: Number(d.wantedHeight || 0),
    innerWidth: window.innerWidth, innerHeight: window.innerHeight, scrollHeight: document.documentElement.scrollHeight, csp: d.csp || "", dataImage: d.dataImage || "", inter: d.inter || "", copied: d.copied || "", scale: Number(d.scale || 1),
    header: text(document.getElementById("bar")), barState: text(document.querySelector("[data-bar-state]")), title: text(document.querySelector("#bar .title")), clipped,
    rows, cards, edges, evidence: [...document.querySelectorAll("[data-evidence]")].map(entry => ({ group: entry.dataset.evidence, ok: entry.dataset.ok === "true", text: entry.innerText.replace(/\\s+/g, " ").trim() })),
    verdict: data(verdict, "verdict"), verdictText: ((barTitle && barTitle.getAttribute("title")) || text(barTitle)).replace(/\\s+/g, " ").trim(), offFoot: "", failure: data(document.querySelector("[data-failure]"), "failure"),
    refreshButton: spot(document.querySelector("#bar [data-act=refresh]:not([hidden])")), expandButton: spot(document.querySelector("#bar [data-act=expand]:not([hidden])")), copyButton: null,
  };
  closeAgain();
  // The row's own copy action is in the DOM at rest and shown on hover or focus; the pointer arriving to click it is the hover.
  read.copyButton = spot(document.querySelector(".r-act [data-copy]"));
  // Sizes and what is in view are read at rest, after the rows are closed again.
  for (const row of document.querySelectorAll(".r[data-node]")) { const rect = row.getBoundingClientRect(); if (read.rows[row.dataset.node]) read.rows[row.dataset.node].visible = rect.width > 0 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1; }
  read.scrollHeight = document.documentElement.scrollHeight;
  read.wantedHeight = Number(document.body.dataset.wantedHeight || 0);
  return read;
})()`;

async function main(): Promise<void> {
  // ---- prerequisites -------------------------------------------------------
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  const chrome = findChrome();
  if (!check("headless Chrome is available", chrome !== undefined, chrome ? chrome.replace(homedir(), "~") : "none under ~/.t3/tools; set T3_PROOF_CHROME")) return;
  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  if (!check("Docker is running", docker.status === 0, docker.status === 0 ? `server ${docker.stdout.trim()}` : oneLine(docker.stderr))) return;

  // ---- a copy of the demo project, wired to the MCP server ------------------
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-uber-")));
  const base = join(temp, "base");
  project = join(temp, "launchpad");
  const trace = join(temp, "mcp-trace.jsonl");
  mkdirSync(base);
  cpSync(join(REPO, "demo"), project, { recursive: true, filter: source => !relative(join(REPO, "demo"), source).startsWith(join(".railway", "local")) || relative(join(REPO, "demo"), source) === join(".railway", "local.env") });
  // The file's preserve() value comes from .railway/local.env, which git ignores: a fresh checkout has none, so the copy is given its own.
  if (!existsSync(join(project, ".railway", "local.env"))) writeFileSync(join(project, ".railway", "local.env"), "PAYMENTS_API_KEY=harness-payments-key\n");
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { RLOCAL_INSTANCE: instance, RAILWAY_MCP_TRACE: trace } } } }, null, 2)}\n`);
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  check("demo project copied and .mcp.json points at mcp/server.ts", existsSync(join(project, ".railway", "railway.ts")) && !existsSync(join(project, ".railway", "local", "state.json")), `instance ${instance}, compose project ${slug}`);

  // ---- the MCP server on its own ------------------------------------------
  const probed = await probeMcpServer(project);
  const names = probed.tools.map(tool => tool.name).sort();
  // By name, not by count: the surface grows (fork, run), and what matters here is that these are all there.
  const expected = ["railway_check", "railway_down", "railway_env", "railway_fork", "railway_logs", "railway_plan", "railway_run", "railway_show", "railway_status", "railway_up"];
  check("server lists the railway_ tools (plan, up, status, check, show, fork, run, logs, env, down)", expected.every(name => names.includes(name)) && names.every(name => name.startsWith("railway_")), names.join(", "));
  check("server instructions lead with the pointer to its skill, and no longer repeat the method", /^READ FIRST\./.test(probed.instructions) && probed.instructions.includes("skill://railway/SKILL.md") && !/Typical flow/.test(probed.instructions), `${probed.instructions.length} characters`);
  const withApp = probed.tools.filter(tool => String(tool._meta?.ui?.resourceUri ?? "").startsWith("ui://")).map(tool => tool.name).sort();
  // railway_sweep opens the Comparison view (mcp/app/DESIGN.md); it joined the tools with a view when the n-way tools were built.
  check("plan, up, check, show, fork and sweep declare the app; status, run, logs, env and down do not", withApp.join(",") === "railway_check,railway_fork,railway_plan,railway_show,railway_sweep,railway_up", withApp.join(", "));
  check("app document is served as text/html;profile=mcp-app, under 5 MB", probed.mimeType === "text/html;profile=mcp-app" && probed.htmlBytes > 5_000 && probed.htmlBytes < 5 * 1024 * 1024, `${probed.mimeType}, ${Math.round(probed.htmlBytes / 1024)} KB`);

  // ---- an isolated T3 Code server -----------------------------------------
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = "";
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", project], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: STARTUP_WAIT_MS } });
  server.stdout!.on("data", chunk => (log += chunk));
  server.stderr!.on("data", chunk => (log += chunk));
  const ready = await waitFor("server ready", 60_000, async () => log.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("isolated T3 server starts", ready, ready ? origin : oneLine(log.slice(-400), 240))) return;
  const added = t3(base, project, "project add", "--title", "launchpad", project);
  if (!check("project is added over the CLI", added.status === 0, oneLine(added.stdout + added.stderr, 90))) return;

  // ---- a real thread, asked in plain words ----------------------------------
  // A timed run that began since the lock was taken: nothing is started beside it.
  for (let waited = 0; existsSync(QUIET_FILE); waited += 5) {
    if (waited % 60 === 0) console.log(`      waiting: ${QUIET_FILE} exists (${waited} s)`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  const start = t3(base, project, "thread start", "--provider", provider, "--model", model, "--json", project, PROMPT);
  let threadId = "";
  try {
    threadId = JSON.parse(start.stdout).threadId ?? "";
  } catch {
    // Reported below.
  }
  if (!check("thread starts over the CLI", start.status === 0 && threadId !== "", threadId ? `${threadId} model=${model}` : oneLine(start.stdout + start.stderr))) return;

  // ---- the web UI, opened while the agent is still working --------------------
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
  if (!check("headless browser pairs with the server", paired, paired ? "" : oneLine(await browser.evaluate<string>("document.body.innerText"), 120))) return;
  const environmentId = readFileSync(join(base, "userdata", "environment-id"), "utf8").trim();
  await browser.goto(`${origin}/${environmentId}/${encodeURIComponent(threadId)}`);
  mkdirSync(SHOTS, { recursive: true });
  for (const stale of readdirSync(SHOTS).filter(name => /^t3-(?!sandbox-).*\.png$/.test(name))) rmSync(join(SHOTS, stale));
  const save = async (name: string, clip?: { x: number; y: number; width: number; height: number }) => {
    const file = join(SHOTS, name);
    writeFileSync(file, await browser!.screenshot(clip));
    screenshots.push(relative(REPO, file));
  };
  const APP_FRAMES = "[...document.querySelectorAll('iframe')].filter(f => f.src.includes('/api/assets/'))";
  const readFrames = async (): Promise<FrameState[]> => (await browser!.frameEvaluate<FrameState | null>("/api/assets/", FRAME_READ)).filter((frame): frame is FrameState => frame !== null);
  // Frames are read in the browser's own order, which is not the page's: find a frame's iframe by the size the frame itself reports.
  const rectFor = async (frame: FrameState): Promise<{ x: number; y: number; width: number; height: number } | null> => {
    const rects = await browser!.evaluate<Array<{ x: number; y: number; width: number; height: number }>>(`${APP_FRAMES}.map(f => { const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })`);
    return rects.find(rect => Math.abs(rect.height - frame.innerHeight) <= 1.5 && Math.abs(rect.width - frame.innerWidth) <= 1.5) ?? null;
  };

  const turnStarted = Date.now();
  let shown: any;
  // What a person watching would have seen while the turn ran.
  const live = { seen: new Set<string>(), frames: new Map<string, string>(), upModes: [] as string[], upSteps: new Set<string>(), upRefreshes: 0, shotProgress: false };
  const watch = (frame: FrameState) => {
    if (frame.rendered !== "1") return;
    live.seen.add(`${frame.family}:${frame.mode}`);
    live.frames.set(frame.id, frame.family);
    if (frame.family !== "up") return;
    if (live.upModes.at(-1) !== frame.mode) live.upModes.push(frame.mode);
    live.upRefreshes = Math.max(live.upRefreshes, frame.refreshCount);
    for (const [name, row] of Object.entries(frame.rows)) live.upSteps.add(`${name} ${row.status}`);
  };
  const settled = await waitFor("thread to finish", 12 * 60_000, async () => {
    try {
      const now = await readFrames();
      now.forEach(watch);
      const progress = now.find(frame => frame.family === "up" && frame.mode === "progress" && frame.refreshCount >= 1);
      if (progress && !live.shotProgress) {
        live.shotProgress = true;
        await save("t3-bringup-live.png");
      }
    } catch {
      // The page is between renders.
    }
    const show = t3(base, project, "thread show", "--json", "--messages", "200", threadId);
    if (show.status !== 0) return undefined;
    shown = JSON.parse(show.stdout);
    const { status, activeRunId, pendingRequestCount } = shown.thread;
    return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
  }, 700).then(() => true, () => false);
  const thread = shown?.thread;
  const turnSeconds = (Date.now() - turnStarted) / 1000;
  const reply: string = shown?.messages?.findLast?.((message: any) => message.role === "assistant")?.text ?? "";
  check("`t3 thread show` reports the turn completed", settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${turnSeconds.toFixed(1)}s model=${thread?.model}`);
  check("agent replied", reply.trim() !== "", oneLine(reply, 110));
  mkdirSync(join(HERE, "out"), { recursive: true });
  writeFileSync(join(HERE, "out", "uber-thread.json"), redact(JSON.stringify(shown ?? {}, null, 1)));

  // ---- the transcript --------------------------------------------------------
  // Tool calls as the thread recorded them; the server's own trace is kept
  // beside it in the report but is not what these checks read.
  const transcript = transcriptToolCalls(base, threadId);
  const calls = transcript.calls;
  if (transcript.error) note("transcript read error", transcript.error);
  const others = calls.filter(call => !call.tool.startsWith("railway_")).map(call => call.tool);
  note("other tools the agent used", others.join(", ") || "none");
  const everyTrace = existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const traced = everyTrace.filter(entry => entry.tool);
  // The skill, wired into the server: the agent is pointed at it by the server's instructions and reads it as an MCP resource.
  const skillRead = everyTrace.findIndex(entry => entry.resource === "skill://railway/SKILL.md");
  const firstTool = everyTrace.findIndex(entry => entry.tool);
  check("skill: the agent read skill://railway/SKILL.md from the server before its first railway tool call", skillRead !== -1 && (firstTool === -1 || skillRead < firstTool), skillRead === -1 ? "no resources/read of the skill in the server trace" : `read at trace entry ${skillRead}, first tool call at ${firstTool}`);
  note("skill files read", everyTrace.filter(entry => String(entry.resource ?? "").startsWith("skill://")).map(entry => entry.resource).join(", ") || "none");
  note("railway tool calls in the transcript", calls.filter(call => call.tool.startsWith("railway_")).map(call => call.tool).join(" > ") || "none found");
  note("tool calls in the server trace", traced.map(entry => `${entry.tool}${entry.phase ? `(${entry.phase})` : ""}`).join(" > ") || "none");
  const ups = calls.filter(call => call.tool === "railway_up");
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  check("transcript: railway_up was called with a slice selecting api", ups.some(call => onlyOf(call.input).includes("api") && !onlyOf(call.input).includes("web")), ups.map(call => oneLine(JSON.stringify(call.input), 70)).join(" | ") || "no railway_up call");
  const statuses = calls.filter(call => call.tool === "railway_status");
  check("transcript: railway_status reached READY with api healthy", statuses.some(call => /: READY\./.test(call.output) && /api\s+healthy/.test(call.output)), `${statuses.length} status call(s); last: ${oneLine(statuses.at(-1)?.output ?? "", 70)}`);
  const failedStatus = statuses.find(call => /: FAILED\./.test(call.output));
  if (failedStatus) note("a railway_status reported FAILED", oneLine(failedStatus.output, 900));
  const errored = calls.filter(call => call.tool.startsWith("railway_") && call.status !== undefined && !/completed|success/i.test(String(call.status)));
  if (errored.length) note("railway calls that did not complete", errored.map(call => `${call.tool} ${JSON.stringify(call.input)}: ${oneLine(call.output, 200)}`).join(" || "));
  const checked = calls.filter(call => call.tool === "railway_check");
  check("transcript: railway_check passed every check", checked.some(call => /Wiring: all \d+ checks passed/.test(call.output)), oneLine(checked.at(-1)?.output.match(/Wiring:.*/)?.[0] ?? "no railway_check call", 70));
  const framedCalls = calls.filter(call => call.app === "ui://railway-dev/canvas.html");
  check("transcript: T3 attached the app to up and check, and to no status, logs or env result", ups.every(call => call.app) && checked.every(call => call.app) && calls.filter(call => ["railway_status", "railway_logs", "railway_env", "railway_down"].includes(call.tool)).every(call => !call.app), `${framedCalls.length} of ${calls.filter(call => call.tool.startsWith("railway_")).length} railway results carry a frame: ${framedCalls.map(call => call.tool.replace("railway_", "")).join(", ")}; ${statuses.length} status call(s) carry none`);
  check("transcript: one railway_up, so one bring-up frame, however often status was polled", ups.length === 1 && statuses.length >= 1, `${ups.length} up, ${statuses.length} status`);
  check("transcript: results tell the model what is already on screen", ups.every(call => /On screen: the user is watching a live view/.test(call.output)) && checked.some(call => /On screen: the user sees every check as evidence/.test(call.output)) && statuses.every(call => !/^On screen:/m.test(call.output)), oneLine(ups[0]?.output.match(/On screen:.*/)?.[0] ?? "", 90));
  const shows = calls.filter(call => call.tool === "railway_show");
  check("transcript: asked to see the architecture, the agent called railway_show once", shows.length === 1 && shows[0]!.app !== undefined, `${shows.length} railway_show call(s)`);

  // ---- Docker and HTTP, independent of the UI --------------------------------
  const rows = dockerRows();
  const up = (service: string) => rows.filter(row => row.service === service && row.state === "running");
  const healthy = (service: string) => up(service).filter(row => row.status.includes("(healthy)")).length;
  // How many api containers answer is the daemon's to decide (a service that takes edits as a dev server runs it in its own container): at least one.
  check("docker: api, db and cache containers are running and healthy", healthy("api") >= 1 && healthy("db") === 1 && healthy("cache") === 1, `api ${healthy("api")} (the definition asks for 2 replicas), db ${healthy("db")}/1, cache ${healthy("cache")}/1 healthy in compose project ${slug}`);
  const offServices = ["web", "worker", "hello", "heartbeat"].filter(service => rows.some(row => row.service === service));
  check("docker: web, worker, hello and heartbeat have no container", offServices.length === 0, offServices.length ? `found ${offServices.join(", ")}` : `${rows.length} containers: ${[...new Set(rows.map(row => row.service))].join(", ")}`);
  let routerPort = 0;
  try {
    routerPort = JSON.parse(readFileSync(join(project, ".railway", "local", "state.json"), "utf8")).ports.router;
  } catch {
    // Reported below.
  }
  const health = routerPort ? await httpGet(routerPort, `api.${slug}.localhost`, "/health") : { status: 0, body: "", error: "no router port in state.json" };
  check("http: GET /health on the api through the router answers 200", health.status === 200, health.status ? `HTTP ${health.status} from api.${slug}.localhost:${routerPort} ${oneLine(health.body, 50)}` : health.error);
  const cli = spawnSync(RLOCAL, ["check", "--json", "--instance", instance], { cwd: project, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  let cliResults: Array<{ ok: boolean }> = [];
  try {
    cliResults = JSON.parse(cli.stdout);
  } catch {
    // Reported below.
  }
  check("rlocal check, run by the harness itself, passes", cliResults.length > 0 && cliResults.every(result => result.ok), cliResults.length ? `${cliResults.filter(result => result.ok).length}/${cliResults.length}` : oneLine(cli.stderr || cli.stdout));

  // ---- the frames in the thread ------------------------------------------------
  const expectedFrames = framedCalls.length;
  let frameCount = 0;
  await waitFor("app iframes", 40_000, async () => {
    frameCount = await browser!.evaluate<number>(`${APP_FRAMES}.length`);
    return frameCount >= 1;
  }).catch(() => undefined);
  // The thread is a virtual list: walk it top to bottom so every frame mounts at least once, and keep what each one showed.
  const final = new Map<string, FrameState>();
  const collect = async () => {
    for (const frame of await readFrames()) {
      watch(frame);
      if (frame.rendered === "1") final.set(frame.id, frame);
    }
  };
  const scroller = `(() => { let node = ${APP_FRAMES}[0]; while (node && node !== document.body) { const style = getComputedStyle(node); if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node; node = node.parentElement; } return document.scrollingElement; })()`;
  const scrollHeight = await browser.evaluate<number>(`${scroller}.scrollHeight`);
  for (let top = 0; top <= scrollHeight; top += 350) {
    await browser.evaluate(`${scroller}.scrollTo(0, ${top})`);
    await new Promise(resolve => setTimeout(resolve, 450));
    await collect();
  }
  // A frame that was unmounted starts again from the result it was opened with; give the bring-up time to catch up through the host.
  const bringInto = async (family: string): Promise<FrameState | undefined> => {
    for (let top = 0; top <= scrollHeight; top += 250) {
      await browser!.evaluate(`${scroller}.scrollTo(0, ${top})`);
      await new Promise(resolve => setTimeout(resolve, 350));
      const found = (await readFrames()).find(frame => frame.family === family && frame.rendered === "1");
      if (found) return found;
    }
    return undefined;
  };
  await bringInto("up");
  await waitFor("the bring-up frame to be current", 30_000, async () => {
    await collect();
    return [...final.values()].some(frame => frame.family === "up" && frame.mode !== "progress");
  }, 500).catch(() => undefined);
  const frames = [...final.values()];
  const byFamily = (family: string) => frames.filter(frame => frame.family === family);
  note("frames in the thread", frames.map(frame => `${frame.family}:${frame.mode}@${frame.innerWidth}x${frame.innerHeight}`).join("  ") || "none");
  check("thread shows one sandboxed frame per framed tool result, and they all rendered", frameCount > 0 && frames.length === expectedFrames && frames.every(frame => frame.rendered === "1"), `${frames.length} frame(s) rendered for ${expectedFrames} framed result(s): ${frames.map(frame => frame.family).join(", ")}`);
  check("no two frames show the same view", new Set(frames.map(frame => frame.mode)).size === frames.length, frames.map(frame => frame.mode).join(", "));

  const bring = byFamily("up")[0];
  check("bring-up: the thread holds exactly ONE bring-up frame", byFamily("up").length === 1, `${byFamily("up").length} bring-up frame(s) for ${statuses.length + ups.length} up/status calls`);
  check("bring-up: it was seen in progress and reached ready by itself, through the host", live.upModes.includes("progress") && bring?.mode === "ready" && bring.source === "refresh" && live.upRefreshes >= 1, `modes seen: ${live.upModes.join(" > ") || "none"}; ${live.upRefreshes} self-refresh(es); now ${bring?.mode} from ${bring?.source}; "${oneLine(bring?.barState ?? "", 30)}"`);
  check("bring-up: stages were seen moving (Queued, Building or Deploying before Online)", [...live.upSteps].some(step => /api (Queued|Building|Running pre-deploy|Deploying)/.test(step)) && [...live.upSteps].some(step => step === "api Online"), [...live.upSteps].filter(step => step.startsWith("api ")).join(", "));
  const row = (name: string) => bring?.rows[name];
  check("bring-up: api, db and cache rows read Online", ["api", "db", "cache"].every(name => row(name)?.status === "Online" && row(name)?.state === "healthy" && row(name)?.visible), bring ? ["api", "db", "cache", "uploads"].map(name => `${name}=${row(name)?.status ?? "missing"}`).join(" ") : "no bring-up frame");
  check("bring-up: the api's public URL is whole, visible and copyable", new RegExp(`^http://api\\.${slug}\\.localhost(:\\d+)?$`).test((row("api")?.urlText ?? "").replace(/\s+/g, "")) && statuses.some(call => call.output.includes((row("api")?.urlText ?? "none").replace(/\s+/g, ""))) && bring?.copyButton?.shown === true, oneLine(row("api")?.urlText ?? "", 60));
  check("bring-up: only the slice is listed; what it leaves off is on the plan, not here", !row("web") && !row("heartbeat") && Object.keys(bring?.cards ?? {}).length === 0, Object.keys(bring?.rows ?? {}).join(" "));

  const verify = byFamily("check").at(-1);
  const transcriptChecks = Number(checked.at(-1)?.output.match(/Wiring: all (\d+) checks passed/)?.[1] ?? -1);
  check("verification: its own frame, with a one-line verdict", verify?.mode === "verify" && verify.verdict === "pass" && /^Wiring verified: \d+ references?, \d+ routes?, \d+ healthchecks?/.test(verify.verdictText), oneLine(verify?.verdictText ?? "no verification frame", 90));
  check("verification: every check the tool ran is listed as evidence, all passed", verify !== undefined && verify.evidence.length === transcriptChecks && verify.evidence.every(entry => entry.ok) && ["Reference", "Route", "Health"].every(group => verify.evidence.some(entry => entry.group === group)), verify ? `${verify.evidence.length} rows for ${transcriptChecks} checks; e.g. "${oneLine(verify.evidence.find(entry => entry.group === "Reference")?.text ?? "", 70)}"` : "");

  const arch = byFamily("show").at(-1);
  const card = (name: string) => arch?.cards[name];
  check("architecture: api, db and cache cards read Online; web, worker, hello and heartbeat are off", ["api", "db", "cache"].every(name => card(name)?.status === "Online" && !card(name)?.off) && ["web", "worker", "hello", "heartbeat"].every(name => card(name)?.off === true && card(name)?.status === "Off in this slice"), arch ? Object.entries(arch.cards).map(([name, entry]) => `${name}=${entry.status}`).join(" ") : "no architecture frame");
  const liveEdges = arch?.edges.filter(edge => edge.status === "live" && edge.length > 10) ?? [];
  check("architecture: references are drawn, and no edge passes behind a card", liveEdges.some(edge => edge.id === "api->db") && (arch?.edges ?? []).every(edge => edge.crossed.length === 0), arch ? `${liveEdges.length} live, ${arch.edges.length - liveEdges.length} to services that are off; crossings: ${arch.edges.filter(edge => edge.crossed.length).map(edge => `${edge.id} behind ${edge.crossed.join("+")}`).join(", ") || "none"}` : "");
  check("architecture: all 8 cards fit the frame with no label cut short", arch !== undefined && Object.keys(arch.cards).length === 8 && Object.values(arch.cards).every(entry => entry.visible) && arch.clipped.length === 0, arch ? `${arch.innerWidth}x${arch.innerHeight} frame at scale ${arch.scale}; clipped: ${arch.clipped.join(" | ") || "none"}; db volume reads "${card("db")?.how}"` : "");
  check("no frame cuts a label short", frames.every(frame => frame.clipped.length === 0), frames.filter(frame => frame.clipped.length).map(frame => `${frame.family}: ${frame.clipped.join(" | ")}`).join("; ") || `${frames.length} frames`);
  const pageText = await browser.evaluate<string>("document.body.innerText");
  const marker = verify?.verdictText.split(" Every ")[0] ?? "";
  check("the verdict is not in the page outside the frames", marker.startsWith("Wiring verified") && !pageText.includes(marker), `"${oneLine(marker, 60)}": so the reads above came from inside the sandboxed frames`);

  // ---- what the agent said, given what was on screen ----------------------------
  // What this check is for: the agent does not say again what the frames already show. Until 2026-12-07 it was
  // "at most 900 characters and 12 lines", a proxy sized on the small model: Haiku's reply was 373 characters in 1
  // line (2026-12-05), and before the tools said what is on screen it was 1542 characters restating every service.
  // Sonnet (owner's ruling: no agent-driven run on Haiku) replied in 1301 characters and 7 lines on 2026-12-07, and
  // most of that was what the frames do NOT show: two references that do not resolve in this slice, and 2 replicas
  // here where the file declares 3. Those findings are allowed and wanted. So the check says its purpose: a bound on
  // size (12 lines, 1500 characters) AND no per-service restatement, which is a reply that lists the services one
  // to a line, each with its state.
  const replyUrls = (reply.match(/https?:\/\/[^\s)]+|localhost:\d+/g) ?? []).length;
  const replyLines = reply.split("\n").filter(line => line.trim() !== "").length;
  const restated = restatedServices(reply);
  note("agent's final reply", `${reply.length} chars, ${replyLines} lines, ${replyUrls} URL(s) or ports repeated; services listed one to a line with their state: ${restated.length ? restated.join(", ") : "none"}`);
  check("the agent's reply is short and does not restate what the frames show: at most 12 lines and 1500 characters, and no list of each service with its state", reply.length <= 1500 && replyLines <= 12 && restated.length < 3, `${reply.length} chars, ${replyLines} lines, ${restated.length} service(s) listed with a state${restated.length ? ` (${restated.join(", ")})` : ""}`);

  // ---- what the host lets the app do (reported, not required) -----------------
  note("host", `${bring?.host} theme=${bring?.theme} capabilities=${bring?.hostCaps}`);
  note("content policy T3 injects into the app document", bring?.csp || "no CSP meta found in the document");
  note("data: image inside the frame", bring?.dataImage || "not measured");
  note("Inter, inlined as a data: font", bring?.inter || "not measured");
  check("the frame's text is set in Inter, Railway's face, loaded from inside the document", frames.length > 0 && frames.every(frame => frame.inter === "loaded"), frames.map(frame => `${frame.family}=${frame.inter || "?"}`).join(" "));
  note("size-changed", `frames asked for ${frames.map(frame => `${frame.family} ${frame.wantedHeight}px`).join(", ")}; host gave ${frames.map(frame => `${frame.innerHeight}px`).join(", ")}`);
  note("live while the turn ran", `views seen: ${[...live.seen].join(", ") || "none"}; bring-up refreshed itself ${live.upRefreshes} time(s) through the host`);

  // Screenshots: the thread as a user sees it, then each frame on its own.
  const frameRectOf = `(family => { for (const f of ${APP_FRAMES}) { const r = f.getBoundingClientRect(); if (r.width > 10) return { x: r.x, y: r.y, width: r.width, height: r.height, family }; } return null; })`;
  const shoot = async (family: string, name: string): Promise<{ x: number; y: number } | undefined> => {
    if (!(await bringInto(family))) return undefined;
    // Centre it, let the list settle, then read its place again.
    let rect: { x: number; y: number; width: number; height: number } | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = (await readFrames()).find(frame => frame.family === family);
      rect = found ? await rectFor(found) : null;
      if (!rect) break;
      await browser!.evaluate(`${scroller}.scrollBy(0, ${Math.round(rect.y + rect.height / 2 - 450)})`);
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    const settled = (await readFrames()).find(frame => frame.family === family);
    rect = settled ? await rectFor(settled) : null;
    if (!rect || rect.width < 10) return undefined;
    if (name) await save(name, { x: Math.max(0, rect.x - 8), y: Math.max(0, rect.y - 8), width: rect.width + 16, height: Math.min(rect.height + 16, 900 - Math.max(0, rect.y - 8)) });
    return { x: rect.x, y: rect.y };
  };
  void frameRectOf;
  await bringInto("up");
  await waitFor("bring-up current", 20_000, async () => (await readFrames()).some(frame => frame.family === "up" && frame.mode === "ready"), 400).catch(() => undefined);
  await shoot("up", "t3-bringup-ready.png");
  await save("t3-thread.png");
  await shoot("check", "t3-verification.png");
  if (byFamily("plan").length) await shoot("plan", "t3-plan.png");
  const archAt = await shoot("show", "t3-architecture.png");
  await browser.evaluate(`${scroller}.scrollTo(0, ${scroller}.scrollHeight)`);
  await new Promise(resolve => setTimeout(resolve, 700));
  await save("t3-thread-end.png");
  check("screenshots saved", screenshots.length >= 4, screenshots.join(", "));

  // A click lands on a frame only if its place is read right before: frames above it mount and resize as the list scrolls.
  const locate = async (family: string, ready: (frame: FrameState) => boolean): Promise<{ x: number; y: number; frame: FrameState } | undefined> => {
    if (!(await shoot(family, ""))) return undefined;
    let stable: { x: number; y: number; frame: FrameState } | undefined;
    let last = "";
    await waitFor(`${family} frame to settle`, 20_000, async () => {
      const mounted = await readFrames();
      const index = mounted.findIndex(frame => frame.family === family);
      if (index === -1 || !ready(mounted[index]!)) return undefined;
      const rect = await rectFor(mounted[index]!);
      if (!rect) return undefined;
      const key = `${Math.round(rect.x)},${Math.round(rect.y)}`;
      const same = key === last;
      last = key;
      stable = { x: rect.x, y: rect.y, frame: mounted[index]! };
      return same;
    }, 500).catch(() => undefined);
    return stable;
  };

  // Copy: press the copy button beside the api's URL.
  const copyAt = await locate("up", frame => frame.mode === "ready" && frame.copyButton?.shown === true);
  if (copyAt?.frame.copyButton) {
    await browser.click(copyAt.x + copyAt.frame.copyButton.x, copyAt.y + copyAt.frame.copyButton.y);
    await new Promise(resolve => setTimeout(resolve, 700));
    const copied = (await readFrames()).find(frame => frame.family === "up")?.copied;
    note("copy button", copied === "refused" ? "the host refused the clipboard; the address was selected instead" : copied ? `copied ${copied}` : "the click changed nothing");
  } else note("copy button", "not reached");

  // App -> host tools/call: press "Check again" in the verification frame and see whether it redraws from a new result.
  const verifyAt = await locate("check", frame => frame.mode === "verify" && frame.refreshButton?.shown === true);
  if (verifyAt?.frame.refreshButton) {
    const before = verifyAt.frame;
    await new Promise(resolve => setTimeout(resolve, 1100)); // So a new check time differs by at least a second.
    await browser.click(verifyAt.x + before.refreshButton!.x, verifyAt.y + before.refreshButton!.y);
    const changed = await waitFor("refresh", 40_000, async () => {
      const now = (await readFrames()).find(frame => frame.family === "check");
      return now && (now.refresh !== before.refresh || now.refreshCount !== before.refreshCount) ? now : undefined;
    }, 300).catch(() => undefined);
    note("app->host tools/call (Check again)", changed ? `${changed.refresh}; "${oneLine(before.barState, 30)}" -> "${oneLine(changed.barState, 30)}", verdict ${changed.verdict}` : "no answer within 40s");
    observations.refreshWorks = changed?.refresh === "ok";
  } else note("app->host tools/call (Check again)", "button not reached: host did not advertise serverTools, or the frame did not mount");

  // The host's theme reaches the app: switch the browser to light and look again.
  await browser.colorScheme("light");
  const lit = await waitFor("light theme", 8_000, async () => ((await readFrames()).some(frame => frame.theme === "light") ? true : undefined), 300).catch(() => false);
  note("host theme change reaches the frames", lit ? "frames switched to light" : "frames stayed dark");
  if (lit) {
    await new Promise(resolve => setTimeout(resolve, 500));
    await save("t3-light.png");
    await shoot("up", "t3-light-bringup.png");
    await shoot("show", "t3-light-architecture.png");
  }
  await browser.colorScheme("dark");
  await new Promise(resolve => setTimeout(resolve, 600));

  // Full screen, if the host offers it: the architecture is the view that earns it.
  const wide = archAt ? await locate("show", frame => frame.mode === "canvas" && frame.expandButton?.shown === true) : undefined;
  const expand = wide?.frame.expandButton;
  if (wide && expand?.shown) {
    await browser.click(wide.x + expand.x, wide.y + expand.y);
    const big = await waitFor("fullscreen", 8_000, async () => (await readFrames()).find(frame => frame.displayMode === "fullscreen" && frame.innerHeight > 600), 300).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 900));
    const now = (await readFrames()).find(frame => frame.displayMode === "fullscreen");
    note("ui/request-display-mode fullscreen", big ? `mode=fullscreen, frame ${now?.innerWidth}x${now?.innerHeight}, scale ${now?.scale}, every card visible: ${now ? Object.values(now.cards).every(entry => entry.visible) : false}, edges behind cards: ${now?.edges.filter(edge => edge.crossed.length).length}` : `no change within 8s ${(await readFrames()).map(frame => frame.expand).filter(Boolean).join(" ")}`);
    if (big) await save("t3-fullscreen.png");
  } else note("ui/request-display-mode fullscreen", "button not shown: no architecture frame, or the host did not list fullscreen");
  if (browser.console.length > 0) note("page console errors", oneLine(browser.console.join(" | "), 300));
  observations.transcriptCalls = calls.map(call => ({ tool: call.tool, input: call.input, framed: Boolean(call.app), outputChars: call.output.length, output: oneLine(call.output, 200) }));
  observations.reply = reply;
  observations.serverTrace = traced;
  observations.turnSeconds = Math.round(turnSeconds);
}

let tidied = false;
/** Closes the browser and the T3 server and tears the slice down. Once. */
async function tidy(): Promise<void> {
  if (tidied) return;
  tidied = true;
  await browser?.close().catch(() => {});
  await stopServer();
  // Tear the slice down whatever happened above: a start still in flight first.
  if (project && existsSync(project) && !leaveUp) {
    try {
      for (const name of readdirSync(join(project, ".railway", "local", "mcp")).filter(name => /^up-.*\.json$/.test(name))) {
        const pid = JSON.parse(readFileSync(join(project, ".railway", "local", "mcp", name), "utf8")).pid;
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          // Finished already.
        }
      }
    } catch {
      // No job was ever started.
    }
    const down = spawnSync(RLOCAL, ["down", "--volumes", "--instance", instance], { cwd: project, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const left = dockerRows();
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${slug}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    check("teardown: rlocal down --volumes leaves no container or volume", down.status === 0 && left.length === 0 && volumes.length === 0, down.status === 0 ? `${left.length} containers, ${volumes.length} volumes left in ${slug}` : oneLine(down.stderr || down.stdout));
  } else if (leaveUp) console.log(`      left running: ${slug} in ${project}`);
  if (temp && !keep && !leaveUp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  else if (temp) console.log(`      kept ${temp}`);
}
// Told to stop: the same teardown, then the lock is released as the process exits.
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) process.on(signal, () => void tidy().catch(() => {}).finally(() => process.exit(code)));

let crashed = false;
try {
  await main();
} catch (error) {
  crashed = true;
  check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 300));
} finally {
  await tidy();
  releaseLock();
}

const failed = checks.filter(candidate => !candidate.ok);
const durationMs = Date.now() - startedAt.getTime();
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(REPORT, `${JSON.stringify({ suite: "t3-uber", commit: repoCommit(REPO), startedAt: startedAt.toISOString(), durationMs, result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, provider, model, threads: 1, prompt: PROMPT, instance, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: redact(entry.detail) })), observations, screenshots }, null, 2)}\n`);
console.log(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}  ${checks.length - failed.length}/${checks.length} checks passed in ${(durationMs / 1000).toFixed(0)}s  (report: ${relative(REPO, REPORT)})`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
