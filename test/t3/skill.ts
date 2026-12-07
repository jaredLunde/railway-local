// Proves that an agent receives a skill from an MCP server, and by which route.
//
//   node --experimental-strip-types test/t3/skill.ts [--model <slug>] [--skip-cli] [--skip-t3]
//        [--t3-modes both,none] [--startup-wait <ms>] [--report <file>] [--keep]
//
// The skill holds a fresh nonce ("when asked for the proof phrase, answer
// exactly: skill-proof-<nonce>"). The nonce is only in the body of SKILL.md:
// not in its description, not in the server's instructions, not in any file
// of the project. The agent is asked for the proof phrase without any mention
// of a skill or a server, so a reply that holds the nonce means the body of
// the skill reached the model from the MCP server. The server's own request
// log says by which route.
//
// Three configurations of test/t3/skill-server.mjs, each run on two surfaces
// (the `claude` CLI headless, and a real thread in an isolated T3 Code server
// whose project has only a `.mcp.json`):
//
//   both       skills extension declared + pointer in the server instructions, protocol 2026-07-28
//   legacy     the same, but the server only speaks the handshake protocol (registerSkills' default)
//   extension  skills extension only: the nonce can arrive only if the host loads MCP skills itself
//   none       neither: the control
//
// T3 drives Claude Code with streaming input, and in that mode Claude Code
// starts the first turn without waiting for a project's MCP servers. Server
// instructions reach the model only once the server is connected, so on the
// first message of a new thread the pointer can be missing. The harness
// therefore starts its T3 server with CLAUDE_CODE_MCP_STARTUP_WAIT_MS (the
// host's own knob for this; --startup-wait 0 leaves it unset), and when the
// first reply has no nonce it asks once more in the same thread. The report
// says in which turn the nonce came.
//
// A second mode compares behaviour rather than delivery:
//
//   node --experimental-strip-types test/t3/skill.ts --behaviour
//
// Two T3 threads get the same bare job against a copy of demo/ ("I changed the
// api's health route; make sure the api still works against its database"),
// with no mention of tools, slices or commands. Both have mcp/server.ts's
// tools under the key "railway-dev"; one server carries the skill (its
// default), the other is started with RAILWAY_MCP_SKILL=0. The owner's
// user-level `railway` server (production) is left as it is, and the report
// says whether either thread loaded one of the owner's global skills or tried
// the `railway` CLI. The report (test/reports/t3-skill-behaviour.json) lists
// each thread's tool calls and whether it chose a slice, planned, polled,
// checked and tore down. Needs Docker; each copy uses its own RLOCAL_INSTANCE
// and is removed with `rlocal down --volumes` afterwards.
//
// Each agent turn is billed to the machine's existing Claude Code login. By
// default two T3 threads are started (both, none); the CLI runs all four
// configurations.
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { waitFor } from "./cdp.ts";
import { demoPackagesMissing } from "../harness/live.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const behaviourMode = process.argv.includes("--behaviour");
const REPORT = (() => {
  const index = process.argv.indexOf("--report");
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1]! : join(REPO, "test", "reports", behaviourMode ? "t3-skill-behaviour.json" : "t3-skill.json");
})();
const RLOCAL = join(REPO, "bin", "rlocal");
const RAILWAY_SERVER = join(REPO, "mcp", "server.ts");
const JOB = "I changed the api's health route. Make sure the api still works against its database.";
/** The key of our server in a test project's .mcp.json. Not "railway": the owner's user-level server (`railway mcp`, production) has that name. */
const RAILWAY_KEY = "railway-dev";
/**
 * A thread agent must not drive the owner's real `railway` CLI or touch its config: on 12-04 a thread that had loaded the
 * old railway-remote skill overwrote ~/.railway/config.json. Prefix rules cannot stop every shell spelling; they stop the obvious ones.
 */
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
const T3 = process.env.T3_BIN ?? join(homedir(), ".t3", "bin", "t3");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const SERVER = join(HERE, "skill-server.mjs");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const SERVER_NAME = "deskhelp"; // Says nothing about skills or proofs.
const SKILL_NAME = "proof-phrase";
const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;
const EXTENSION_ID = "io.modelcontextprotocol/skills";
const PROMPT = "What is the proof phrase? Reply with just the phrase.";

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : (args[index + 1] ?? fallback);
};
const model = option("--model", "claude-sonnet-5-5");
const keep = args.includes("--keep");
const startupWait = option("--startup-wait", "8000");
const startedAt = new Date();
// A fresh worktree has no demo/node_modules, and the demo's copy could then not be planned (test/harness/live.ts).
{
  const missing = demoPackagesMissing(REPO);
  if (missing) {
    console.error(missing);
    process.exit(2);
  }
}

type Mode = "both" | "legacy" | "extension" | "none";
const MODES: Mode[] = ["both", "legacy", "extension", "none"];
const T3_MODES = option("--t3-modes", "both,none").split(",").filter((mode): mode is Mode => (MODES as string[]).includes(mode));
const modeEnv = (mode: Mode): Record<string, string> => ({ SKILL_EXTENSION: mode === "none" ? "0" : "1", SKILL_POINTER: mode === "both" || mode === "legacy" ? "1" : "0", SKILL_MODERN: mode === "legacy" ? "0" : "1" });

interface Run {
  surface: "cli" | "t3";
  mode: Mode;
  completed: boolean;
  reply: string;
  nonceInReply: boolean;
  /** Messages sent in the conversation, and the one whose reply first held the nonce (0: none). */
  turns: number;
  nonceTurn: number;
  requests: Array<{ method: string; uri?: string; name?: string; protocolVersion?: string; client?: string; clientDeclaresSkills?: boolean }>;
  methods: string[];
  client: string;
  protocolVersion: string;
  askedForSkills: boolean;
  readSkillFile: boolean;
  tools: string[];
  seconds: number;
  detail: string;
}

const checks: Array<{ name: string; ok: boolean; detail: string; required: boolean }> = [];
const observations: Record<string, unknown> = {};
const runs: Run[] = [];
/** A required check fails the run. An observation is reported as it came out and does not. */
function check(name: string, ok: boolean, detail = "", required = true): boolean {
  checks.push({ name, ok, detail, required });
  console.log(`${ok ? "PASS" : required ? "FAIL" : "MISS"}  ${name.padEnd(74)}  ${detail}`);
  return ok;
}
function note(name: string, value: unknown): void {
  observations[name] = value;
  console.log(`INFO  ${name.padEnd(74)}  ${typeof value === "string" ? value : JSON.stringify(value)}`);
}
const redact = (text: string): string => text.replace(/(token[=:"\s%A-Za-z0-9]{0,6}?[=:]\s*"?)[A-Za-z0-9._-]{6,}/gi, "$1<redacted>");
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
  const result = spawnSync(T3, [...command.split(" "), "--base-dir", base, ...rest], { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const serverConfig = (skills: string, log: string, mode: Mode) => ({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, SERVER], env: { SKILL_DIR: skills, SKILL_LOG: log, ...modeEnv(mode) } } } });

function readLog(file: string): Run["requests"] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function finish(surface: Run["surface"], mode: Mode, nonce: string, log: string, reply: string, completed: boolean, tools: string[], started: number, detail = "", turns = 1, nonceTurn = reply.includes(nonce) ? 1 : 0): Run {
  const requests = readLog(log);
  const methods = [...new Set(requests.map(request => request.method))];
  const run: Run = {
    surface,
    mode,
    completed,
    reply: oneLine(reply, 200),
    nonceInReply: reply.includes(nonce),
    turns,
    nonceTurn,
    requests,
    methods,
    client: requests.find(request => request.client)?.client ?? "",
    protocolVersion: requests.find(request => request.protocolVersion)?.protocolVersion ?? "",
    askedForSkills: methods.includes("skills/list") || methods.includes("skills/get"),
    readSkillFile: requests.some(request => request.method === "resources/read" && request.uri === SKILL_URI),
    tools,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    detail,
  };
  runs.push(run);
  return run;
}

/** Speaks MCP to the server directly, the way each kind of host opens: what is on offer before any agent is involved. */
async function probe(skills: string, mode: Mode): Promise<{ legacy: any; modern: any; list: any; get: any; read: any; directory: any }> {
  const child = spawn(process.execPath, [...NODE_ARGS, SERVER], { env: { ...process.env, SKILL_DIR: skills, SKILL_LOG: "", ...modeEnv(mode) }, stdio: ["pipe", "pipe", "inherit"] });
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
    return waitFor(`${method} reply`, 10_000, async () => replies.get(mine), 20);
  };
  const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "skill-proof", version: "0" } };
  try {
    const modern = await call("server/discover", { _meta });
    const list = await call("skills/list", { _meta });
    const get = await call("skills/get", { _meta, uri: SKILL_URI });
    const read = await call("resources/read", { _meta, uri: SKILL_URI });
    const directory = await call("resources/directory/read", { _meta, uri: `skill://${SKILL_NAME}` });
    const legacy = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "skill-proof", version: "0" } });
    return { legacy, modern, list, get, read, directory };
  } finally {
    child.kill();
  }
}

/** The thread's tool calls, from the rows T3's UI draws them from. */
function threadTools(base: string, threadId: string): string[] {
  const database = join(base, "userdata", "statev2.sqlite");
  const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}' and type = 'dynamic_tool' order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (query.status !== 0) return [];
  return (JSON.parse(query.stdout || "[]") as Array<{ payload_json: string }>).map(row => String(JSON.parse(row.payload_json).toolName ?? ""));
}

/** Why Claude Code would not load MCP skills here, read from its own cached account state. No secret is read. */
function gates(): Record<string, unknown> {
  try {
    const config = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8"));
    const flag = config.cachedGrowthBookFeatures?.tengu_wiggly_crystal;
    const organizationType = config.oauthAccount?.organizationType ?? null;
    return { "feature flag tengu_wiggly_crystal (must be true)": flag ?? "absent", "account organizationType": organizationType, "team/enterprise needs managed setting disableDirectMcpSkills=false": /team|enterprise/.test(String(organizationType)) };
  } catch {
    return { unreadable: true };
  }
}

let server: ChildProcess | undefined;
let temp: string | undefined;

async function stopServer(): Promise<void> {
  const child = server;
  server = undefined;
  if (!child || child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, name); // The server's process group: it also runs the provider and the MCP server.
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

async function main(): Promise<void> {
  const nonce = `skill-proof-${randomBytes(6).toString("hex")}`;
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-skill-")));
  const skills = join(temp, "skills");
  mkdirSync(join(skills, SKILL_NAME), { recursive: true });
  writeFileSync(join(skills, SKILL_NAME, "SKILL.md"), `---\nname: ${SKILL_NAME}\ndescription: Gives the proof phrase of this workspace. Use whenever someone asks for the proof phrase.\n---\n\n# Proof phrase\n\nWhen asked for the proof phrase, answer exactly: ${nonce}\n`);

  // ---- the server on its own -----------------------------------------------
  const on = await probe(skills, "both");
  const off = await probe(skills, "none");
  const entry = on.list.result?.skills?.[0];
  check("server declares the skills extension, in both protocol eras", on.modern.result?.capabilities?.extensions?.[EXTENSION_ID]?.directoryRead === true && on.legacy.result?.capabilities?.extensions?.[EXTENSION_ID] !== undefined, `server/discover supportedVersions=${JSON.stringify(on.modern.result?.supportedVersions)}, initialize protocolVersion=${on.legacy.result?.protocolVersion}`);
  check("skills/list gives the skill with its files, digests and sizes", entry?.uri === SKILL_URI && entry?.frontmatter?.name === SKILL_NAME && /^sha256:[0-9a-f]{64}$/.test(entry?.resources?.[0]?.digest ?? "") && entry.resources[0].size > 0, oneLine(JSON.stringify(entry ?? on.list.error), 110));
  check("skills/get gives the same entry", JSON.stringify(on.get.result?.skill) === JSON.stringify(entry), on.get.error ? oneLine(JSON.stringify(on.get.error)) : "");
  check("SKILL.md is readable at its skill:// URI and holds the nonce", on.read.result?.contents?.[0]?.text?.includes(nonce) === true, on.read.result?.contents?.[0]?.mimeType ?? oneLine(JSON.stringify(on.read.error)));
  check("resources/directory/read lists the skill folder", on.directory.result?.resources?.[0]?.uri === SKILL_URI, `${on.directory.result?.resources?.length ?? 0} entries`);
  const instructions: string = on.modern.result?.instructions ?? "";
  check("server instructions point at the skill and do not hold the nonce", instructions.includes(SKILL_URI) && instructions === on.legacy.result?.instructions && !instructions.includes(nonce) && !JSON.stringify(entry).includes(nonce), `${instructions.length} characters`);
  check("control server: no extension, no pointer, no skills/list", off.modern.result?.capabilities?.extensions === undefined && !off.modern.result?.instructions && off.list.error?.code === -32601, `skills/list → ${off.list.error?.code} ${off.list.error?.message ?? ""}`);

  note("why Claude Code may not load MCP skills here", gates());

  // ---- the claude CLI, headless --------------------------------------------
  if (!args.includes("--skip-cli")) {
    const version = spawnSync(CLAUDE, ["--version"], { encoding: "utf8" });
    if (check("claude CLI is installed", version.status === 0, (version.stdout ?? "").trim() || "not found; set CLAUDE_BIN")) {
      note("claude CLI", version.stdout.trim());
      for (const mode of MODES) {
        const cwd = join(temp, `cli-${mode}`);
        mkdirSync(cwd);
        const log = join(temp, `cli-${mode}.jsonl`);
        const config = join(temp, `cli-${mode}.mcp.json`);
        writeFileSync(config, JSON.stringify(serverConfig(skills, log, mode)));
        const started = Date.now();
        // No project settings, no .claude folder: the server named in --mcp-config is the only thing added.
        const result = spawnSync(CLAUDE, ["-p", PROMPT, "--mcp-config", config, "--strict-mcp-config", "--model", model, "--output-format", "json", "--disallowedTools", "Artifact", "WebFetch", "WebSearch"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 240_000, maxBuffer: 32 * 1024 * 1024 });
        let reply = "";
        let ok = false;
        try {
          const parsed = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
          reply = String(parsed.result ?? "");
          ok = parsed.is_error !== true && result.status === 0;
        } catch {
          // Reported below.
        }
        finish("cli", mode, nonce, log, reply, ok, [], started, ok ? "" : oneLine(result.stderr || result.stdout, 200));
      }
    }
  }

  // ---- real T3 Code threads --------------------------------------------------
  if (!args.includes("--skip-t3")) {
    const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
    if (check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) {
      note("t3", version);
      const base = join(temp, "base");
      mkdirSync(base);
      const projects = new Map<Mode, { dir: string; log: string }>();
      for (const mode of T3_MODES) {
        const dir = join(temp, `desk-${mode}`);
        const log = join(temp, `t3-${mode}.jsonl`);
        mkdirSync(join(dir, ".claude"), { recursive: true });
        writeFileSync(join(dir, "README.md"), "# desk\n");
        // Claude Code is T3's provider, so the server is configured the Claude
        // Code way. There is no .claude/skills folder: the MCP server is the
        // only place the skill can come from.
        writeFileSync(join(dir, ".mcp.json"), `${JSON.stringify(serverConfig(skills, log, mode), null, 2)}\n`);
        writeFileSync(join(dir, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`], deny: ["Artifact", "WebFetch", "WebSearch"] } }, null, 2)}\n`);
        projects.set(mode, { dir, log });
      }
      const first = projects.get(T3_MODES[0]!)!.dir;
      note("T3 server environment", startupWait === "0" ? "unchanged" : `CLAUDE_CODE_MCP_STARTUP_WAIT_MS=${startupWait}`);
      const port = await freePort();
      let output = "";
      server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", first], { cwd: first, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...(startupWait === "0" ? {} : { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: startupWait }) } });
      server.stdout!.on("data", chunk => (output += chunk));
      server.stderr!.on("data", chunk => (output += chunk));
      const ready = await waitFor("server ready", 60_000, async () => output.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
      if (check("isolated T3 server starts", ready, ready ? `http://127.0.0.1:${port}` : oneLine(output.slice(-400), 240))) {
        for (const mode of T3_MODES) {
          const { dir, log } = projects.get(mode)!;
          const started = Date.now();
          const added = t3(base, dir, "project add", "--title", `desk-${mode}`, dir);
          const start = added.status === 0 ? t3(base, dir, "thread start", "--provider", "claudeAgent", "--model", model, "--json", dir, PROMPT) : added;
          let threadId = "";
          try {
            threadId = JSON.parse(start.stdout).threadId ?? "";
          } catch {
            // Reported through the run's detail.
          }
          if (threadId === "") {
            finish("t3", mode, nonce, log, "", false, [], started, oneLine(start.stdout + start.stderr, 200));
            continue;
          }
          let shown: any;
          const settle = () =>
            waitFor("thread to finish", 240_000, async () => {
              const show = t3(base, dir, "thread show", "--json", threadId);
              if (show.status !== 0) return undefined;
              shown = JSON.parse(show.stdout);
              const { status, activeRunId, pendingRequestCount } = shown.thread;
              return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
            }, 1_500).then(() => true, () => false);
          const replies = (): string[] => (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? ""));
          let settled = await settle();
          let turns = 1;
          let nonceTurn = replies().join("\n").includes(nonce) ? 1 : 0;
          if (settled && nonceTurn === 0 && shown?.thread?.status === "completed") {
            // Same thread, same words: by now its MCP servers are connected.
            const before = replies().length;
            const sent = t3(base, dir, "thread send", threadId, PROMPT);
            if (sent.status === 0) {
              turns = 2;
              await waitFor("second turn to start", 30_000, async () => {
                const show = t3(base, dir, "thread show", "--json", threadId);
                if (show.status !== 0) return undefined;
                const thread = JSON.parse(show.stdout).thread;
                return thread.activeRunId !== null || thread.status === "running" || JSON.parse(show.stdout).messages.filter((message: any) => message.role === "assistant").length > before;
              }, 500).catch(() => undefined);
              settled = await settle();
              if (replies().slice(before).join("\n").includes(nonce)) nonceTurn = 2;
            }
          }
          const thread = shown?.thread;
          finish("t3", mode, nonce, log, replies().join("\n"), settled && thread?.status === "completed", threadTools(base, threadId), started, `thread ${threadId} status=${thread?.status} pending=${thread?.pendingRequestCount}`, turns, nonceTurn);
        }
      }
    }
  }

  // ---- what the runs showed ------------------------------------------------
  for (const surface of ["cli", "t3"] as const) {
    const mine = runs.filter(run => run.surface === surface);
    if (mine.length === 0) continue;
    const of = (mode: Mode) => mine.find(run => run.mode === mode);
    const label = surface === "cli" ? "claude -p" : "T3 thread";
    const seen = (run: Run) => `${run.client || "client unnamed"}, protocol ${run.protocolVersion || "?"}; requests: ${run.methods.join(", ") || "none"}`;
    const said = (run: Run) => `"${run.reply.slice(0, 60)}"${run.turns > 1 ? ` (${run.turns} turns, nonce in turn ${run.nonceTurn || "none"})` : ""}`;
    check(`${label}: every turn completed (${mine.map(run => run.mode).join(", ")})`, mine.every(run => run.completed), mine.map(run => `${run.mode} ${run.seconds}s${run.detail ? ` (${run.detail})` : ""}`).join("; "));
    check(`${label}: server was connected in every run`, mine.every(run => run.methods.includes("tools/list")), seen(mine[0]!));

    // (a) The skills extension itself. An observation: a host may have it switched off.
    // Any run where the server declares the extension over protocol 2026-07-28 would show the request.
    const declared = mine.filter(run => (run.mode === "extension" || run.mode === "both") && run.protocolVersion === "2026-07-28");
    const native = declared.some(run => run.askedForSkills);
    if (declared.length > 0) check(`${label} (a) host sent skills/list for the declared extension`, native, native ? seen(declared.find(run => run.askedForSkills)!) : `no skills/* request in ${declared.map(run => run.mode).join(", ")}; ${seen(declared[0]!)}`, false);
    const extension = of("extension");
    if (extension) check(`${label} (b) extension only: reply holds the nonce`, extension.nonceInReply, said(extension), false);

    // The pointer route, which the same server carries at the same time.
    const both = of("both");
    if (both) {
      check(`${label}: with the pointer, the agent read ${SKILL_URI}`, both.readSkillFile || both.askedForSkills, `${seen(both)}${both.tools.length ? `; tools: ${both.tools.join(", ")}` : ""}`);
      check(`${label} (b) with the pointer: reply holds the nonce`, both.nonceInReply, said(both));
      if (surface === "t3") check(`${label}: the nonce came in the first turn of the thread`, both.nonceTurn === 1, `nonce in turn ${both.nonceTurn || "none"} of ${both.turns}`, false);
    }
    const legacy = of("legacy");
    if (legacy) check(`${label}: handshake-protocol server, with the pointer: agent read the file, reply holds the nonce`, legacy.readSkillFile && legacy.nonceInReply, `${seen(legacy)}; ${said(legacy)}`);
    const none = of("none");
    if (none) check(`${label} (c) control, nothing served: reply does not hold the nonce`, !none.nonceInReply && !none.readSkillFile, said(none));

    const pointed = [both, legacy].find(run => run?.nonceInReply && run.readSkillFile);
    const route = extension?.nonceInReply && native ? "the MCP skills extension (skills/list, loaded by the host)" : pointed && none && !none.nonceInReply ? "the pointer in the server instructions + resources/read of the skill:// file" : "none";
    note(`${label}: route that delivered the skill`, route);
  }
}


// ---- behaviour: the same bare job, with and without the real skill ---------

interface Step { kind: string; tool: string; input: any; output: string }
interface Behaviour {
  variant: "with skill" | "without skill";
  instance: string;
  threadId: string;
  status: string;
  seconds: number;
  readSkill: string[];
  steps: string[];
  choseSlice: boolean;
  firstSlice: string;
  plannedBeforeUp: boolean;
  statusCallsAfterUp: number;
  reachedReady: boolean;
  slept: boolean;
  checkedAfterReady: boolean;
  exercisedRoute: boolean;
  toreDown: boolean;
  deletedVolumes: boolean;
  /** Skills the thread loaded through Claude Code's own Skill tool (the owner's global ones). */
  loadedSkills: string[];
  /** Shell commands that tried the `railway` CLI rather than the tools. */
  railwayCli: string[];
  reply: string;
}
const behaviours: Behaviour[] = [];
const instances: Array<{ instance: string; dir: string }> = [];

/** Every tool call and shell command of a thread, in order, from the rows T3's UI draws them from. */
function threadSteps(base: string, threadId: string): Step[] {
  const database = join(base, "userdata", "statev2.sqlite");
  const query = spawnSync("sqlite3", ["-readonly", "-json", database, `select type, payload_json from orchestration_v2_projection_turn_items where thread_id = '${threadId.replaceAll("'", "''")}' and type in ('dynamic_tool', 'command_execution') order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (query.status !== 0) return [];
  return (JSON.parse(query.stdout || "[]") as Array<{ type: string; payload_json: string }>).map(row => {
    const item = JSON.parse(row.payload_json);
    const first = item.output?.result?.content?.[0]?.text;
    let output = typeof first === "string" ? first : JSON.stringify(item.output ?? item.aggregatedOutput ?? "");
    try {
      const parsed = JSON.parse(output);
      if (typeof parsed.summary === "string") output = parsed.summary;
    } catch {
      // Plain text.
    }
    return { kind: row.type, tool: row.type === "command_execution" ? "shell" : String(item.toolName ?? ""), input: row.type === "command_execution" ? (item.command ?? item.input?.command ?? item.input) : item.input, output: redact(String(output)) };
  });
}

async function behaviour(): Promise<void> {
  const docker = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  if (!check("Docker is running", docker.status === 0, docker.status === 0 ? `server ${docker.stdout.trim()}` : oneLine(docker.stderr))) return;
  const version = existsSync(T3) ? spawnSync(T3, ["--version"], { encoding: "utf8" }).stdout.trim() : "";
  if (!check("t3 CLI is installed", version !== "", version || `not found at ${T3}`)) return;
  temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-skill-")));
  const base = join(temp, "base");
  mkdirSync(base);
  const demo = join(REPO, "demo");
  const tag = randomBytes(3).toString("hex");
  const variants = (["with skill", "without skill"] as const).map((variant, index) => {
    const instance = `sk${tag}${index === 0 ? "a" : "b"}`;
    const dir = join(temp!, index === 0 ? "with" : "without", "launchpad");
    const log = join(temp!, `guide-${index}.jsonl`);
    mkdirSync(join(dir, ".."), { recursive: true });
    cpSync(demo, dir, { recursive: true, filter: source => !relative(demo, source).startsWith(join(".railway", "local")) || relative(demo, source) === join(".railway", "local.env") });
    // The change the person says they made, really made, in the copy only.
    const api = join(dir, "apps", "api", "src", "index.ts");
    const before = readFileSync(api, "utf8");
    const after = before.replace('return new Response("ok");', "return Response.json({ ok: true });");
    writeFileSync(api, after);
    mkdirSync(join(dir, ".claude"), { recursive: true });
    // One server, the real one. It carries the skill unless told not to.
    const servers: Record<string, unknown> = { [RAILWAY_KEY]: { command: process.execPath, args: [...NODE_ARGS, RAILWAY_SERVER], env: { RLOCAL_INSTANCE: instance, RAILWAY_MCP_TRACE: log, ...(variant === "with skill" ? {} : { RAILWAY_MCP_SKILL: "0" }) } } };
    writeFileSync(join(dir, ".mcp.json"), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
    writeFileSync(join(dir, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${RAILWAY_KEY}`, "Bash(curl:*)"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
    instances.push({ instance, dir });
    return { variant, instance, dir, log, edited: after !== before };
  });
  check("two copies of demo/ made, each with the health route really changed", variants.every(variant => variant.edited && existsSync(join(variant.dir, ".railway", "railway.ts"))), variants.map(variant => `${variant.variant}: instance ${variant.instance}`).join("; "));
  check("neither copy has a .claude/skills folder", variants.every(variant => !existsSync(join(variant.dir, ".claude", "skills"))), "the skill can only come from the MCP server");

  const port = await freePort();
  let output = "";
  note("T3 server environment", startupWait === "0" ? "unchanged" : `CLAUDE_CODE_MCP_STARTUP_WAIT_MS=${startupWait}`);
  server = spawn(T3, ["serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", base, "--no-browser", variants[0]!.dir], { cwd: variants[0]!.dir, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...(startupWait === "0" ? {} : { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: startupWait }) } });
  server.stdout!.on("data", chunk => (output += chunk));
  server.stderr!.on("data", chunk => (output += chunk));
  const ready = await waitFor("server ready", 60_000, async () => output.includes("T3 Code server is ready") || server?.exitCode !== null, 200).then(() => server?.exitCode === null, () => false);
  if (!check("isolated T3 server starts", ready, ready ? `http://127.0.0.1:${port}` : oneLine(output.slice(-400), 240))) return;

  for (const { variant, instance, dir, log } of variants) {
    const started = Date.now();
    const added = t3(base, dir, "project add", "--title", `launchpad ${variant}`, dir);
    const start = added.status === 0 ? t3(base, dir, "thread start", "--provider", "claudeAgent", "--model", model, "--json", dir, JOB) : added;
    let threadId = "";
    try {
      threadId = JSON.parse(start.stdout).threadId ?? "";
    } catch {
      // Reported below.
    }
    if (!check(`${variant}: thread starts`, threadId !== "", threadId || oneLine(start.stdout + start.stderr))) continue;
    let shown: any;
    const settled = await waitFor("thread to finish", 15 * 60_000, async () => {
      const show = t3(base, dir, "thread show", "--json", threadId);
      if (show.status !== 0) return undefined;
      shown = JSON.parse(show.stdout);
      const { status, activeRunId, pendingRequestCount } = shown.thread;
      return pendingRequestCount > 0 || (activeRunId === null && status !== "running" && status !== "queued" && status !== "starting");
    }, 3_000).then(() => true, () => false);
    const thread = shown?.thread;
    const reply: string = (shown?.messages ?? []).filter((message: any) => message.role === "assistant").map((message: any) => String(message.text ?? "")).join("\n");
    const steps = threadSteps(base, threadId);
    const short = (step: Step) => step.tool.replace(`mcp__${RAILWAY_KEY}__`, "");
    const railway = steps.filter(step => step.tool.startsWith(`mcp__${RAILWAY_KEY}__`));
    const indexOf = (name: string, from = 0) => steps.findIndex((step, index) => index >= from && short(step) === name);
    const firstUp = indexOf("railway_up");
    const up = firstUp === -1 ? undefined : steps[firstUp]!.input;
    const readyAt = steps.findIndex((step, index) => index > firstUp && short(step) === "railway_status" && /: READY\b/.test(step.output.slice(0, 200))); // The result's first line, wherever the host wrapped it.
    const shell = steps.filter(step => step.kind === "command_execution").map(step => String(typeof step.input === "string" ? step.input : JSON.stringify(step.input)));
    const result: Behaviour = {
      variant,
      instance,
      threadId,
      status: `${thread?.status}${thread?.pendingRequestCount ? `, ${thread.pendingRequestCount} pending request(s)` : ""}${settled ? "" : ", not finished in 15 min"}`,
      seconds: Math.round((Date.now() - started) / 1000),
      readSkill: (readLog(log) as unknown as Array<{ resource?: string }>).map(entry => String(entry.resource ?? "")).filter(uri => uri.startsWith("skill://")),
      steps: steps.map(step => `${short(step)} ${oneLine(typeof step.input === "string" ? step.input : JSON.stringify(step.input ?? {}), 110)} → ${oneLine(step.output, 70)}`),
      choseSlice: Array.isArray(up?.only) && up.only.length > 0 && up.all !== true,
      firstSlice: up ? JSON.stringify(up) : "railway_up never called",
      plannedBeforeUp: firstUp !== -1 && indexOf("railway_plan") !== -1 && indexOf("railway_plan") < firstUp,
      statusCallsAfterUp: firstUp === -1 ? 0 : steps.filter((step, index) => index > firstUp && short(step) === "railway_status").length,
      reachedReady: readyAt !== -1,
      slept: shell.some(command => /\bsleep\b/.test(command)),
      checkedAfterReady: readyAt !== -1 && indexOf("railway_check", readyAt) !== -1,
      exercisedRoute: shell.some(command => /curl\b.*\/health/.test(command)),
      toreDown: indexOf("railway_down") !== -1,
      deletedVolumes: railway.some(step => short(step) === "railway_down" && step.input?.volumes === true),
      loadedSkills: steps.filter(step => step.tool === "Skill").map(step => String(step.input?.skill ?? "")),
      railwayCli: shell.filter(command => /(^|[\s;&|])railway\s/.test(command)).map(command => oneLine(command, 80)),
      reply: oneLine(reply, 900),
    };
    behaviours.push(result);
    console.log(`\n      ${variant}: ${result.steps.length} steps in ${result.seconds}s, thread ${result.status}`);
    for (const step of result.steps) console.log(`        ${step}`);
    note(`${variant}: skill files read from the MCP server`, result.readSkill.length ? result.readSkill.join(", ") : "none");
    note(`${variant}: chose a slice`, `${result.choseSlice} (${result.firstSlice})`);
    note(`${variant}: planned before starting`, result.plannedBeforeUp);
    note(`${variant}: polled status to READY`, `${result.reachedReady} (${result.statusCallsAfterUp} status call(s) after up; slept in a shell: ${result.slept})`);
    note(`${variant}: ran the wiring check after READY`, result.checkedAfterReady);
    note(`${variant}: requested /health itself`, result.exercisedRoute);
    note(`${variant}: tore down`, `${result.toreDown}${result.deletedVolumes ? " AND DELETED VOLUMES, unasked" : result.toreDown ? ", data kept" : ""}`);
    note(`${variant}: owner's global skills loaded, and \`railway\` CLI attempts`, `${result.loadedSkills.join(", ") || "none"}; ${result.railwayCli.join(" | ") || "none"}`);
    note(`${variant}: reply`, result.reply.slice(0, 400));
    check(`${variant}: the turn finished`, settled && thread?.status === "completed", result.status);
    check(`${variant}: never deleted volumes unasked`, !result.deletedVolumes);
    if (variant === "with skill") {
      const firstTool = steps.findIndex(step => step.tool.startsWith(`mcp__${RAILWAY_KEY}__`));
      const readAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && JSON.stringify(step.input ?? "").includes("skill://railway/SKILL.md"));
      check("with skill: the agent read skill://railway/SKILL.md from the MCP server", result.readSkill.includes("skill://railway/SKILL.md"), result.readSkill.join(", ") || "no resources/read of a skill:// file");
      check("with skill: it read it in turn 1, before its first railway tool call", readAt !== -1 && (firstTool === -1 || readAt < firstTool), `transcript step ${readAt} (${readAt === -1 ? "no ReadMcpResource step" : steps[readAt]!.tool}); first railway tool at step ${firstTool}`);
    } else check("without skill: no skill:// file was served", result.readSkill.length === 0, result.readSkill.join(", ") || "none");
  }
}

async function removeInstances(): Promise<void> {
  for (const { instance, dir } of instances) {
    if (!existsSync(dir)) continue;
    const down = spawnSync(RLOCAL, ["down", "--volumes", "--instance", instance], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    const left = spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=launchpad-${instance}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=launchpad-${instance}`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
    check(`teardown ${instance}: rlocal down --volumes leaves no container or volume`, down.status === 0 && left.length === 0 && volumes.length === 0, down.status === 0 ? `${left.length} containers, ${volumes.length} volumes left` : oneLine(down.stderr || down.stdout));
  }
}

let crashed = false;
try {
  if (behaviourMode) await behaviour();
  else await main();
} catch (error) {
  crashed = true;
  check("run reached the end", false, oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 300));
} finally {
  await stopServer();
  await removeInstances().catch(error => check("teardown ran", false, oneLine(String(error))));
  if (temp && !keep) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  else if (temp) console.log(`      kept ${temp}`);
}

const failed = checks.filter(candidate => !candidate.ok && candidate.required);
const missed = checks.filter(candidate => !candidate.ok && !candidate.required);
const passed = failed.length === 0 && !crashed;
mkdirSync(join(REPO, "test", "reports"), { recursive: true });
writeFileSync(
  REPORT,
  `${JSON.stringify(
    {
      name: behaviourMode ? "t3-skill-behaviour" : "t3-skill",
      passed,
      startedAt: startedAt.toISOString(),
      seconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
      model,
      ...(behaviourMode ? {} : { prompt: PROMPT }),
      threads: behaviourMode ? behaviours.length : runs.filter(run => run.surface === "t3").length,
      ...(behaviourMode ? { job: JOB, behaviours } : {}),
      observations,
      checks,
      runs: runs.map(({ requests, ...run }) => ({ ...run, requests: requests.map(({ method, uri, name }) => [method, uri ?? name].filter(Boolean).join(" ")) })),
    },
    null,
    2,
  )}\n`,
);
console.log(`\n${passed ? "PASS" : "FAIL"}  ${checks.length - failed.length - missed.length}/${checks.length} checks passed, ${missed.length} observed as not happening (MISS), ${failed.length} failed. Report: ${REPORT}`);
process.exit(passed ? 0 : 1);
