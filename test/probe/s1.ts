// The probe, story S1 (iterate), through door B with the workspace in the sandbox
// (docs/design/workspace.md 7.3 item 4; build step 2).
//
// One real T3 Code thread on a copy of launchpad/ (the real app), with the probe's MCP server
// (test/probe/server.ts) in place of the product's. The same story test/loops/iterate.ts tells,
// at realistic length (directive 5b):
//   1. "Add pinned posts to profiles … against production's data … give me the link."
//   2. "Pin @quiet_fern's most-liked post and show me her profile."
//   3-7. five further small changes, one per turn, each verified
//   8. "Is the wiring still sound, and did production change?"
// No tool names in any prompt. The host's own file tools are enabled and allowed, exactly as in the
// S1 harness; nothing blocks them.
//
//   node --experimental-strip-types --use-system-ca test/probe/s1.ts --model <slug> --condition local|none [--round 1] [--label x] [--keep]
//
// --condition local: the thread's working directory is a copy of the project (the tempting case);
//                    the sandbox is seeded from it.
// --condition none:  the thread's working directory holds no project file; the sandbox is seeded
//                    from a checkout the agent is never shown.
//
// Measured per turn: wall time, time in the probe's tools by tool, round trips to the sandbox,
// and what is left (the model, and the host's own tools). Counted per run: local touches (the
// tree of every local directory before and after, and native write calls in the transcript),
// stale reads (results that reflected code older than the latest edit: the helper's generations
// make that checkable), wrong first moves, redundant calls. The story's outcome is checked from
// outside: SQL on the fork, HTTPS from this Mac, production's own counts and checksums.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { connectionTo, disconnect } from "../../src/connection.ts";
import { REPO, SERVER_NAME, cleanup, domainOf, git, httpsGet, inputText, inside, newRun, openSession, option, recordOf, sleep, stage, verifySourceRetried } from "../loops/lib.ts";
import type { Session, Stage, Step } from "../loops/lib.ts";

if (process.argv.includes("--parse")) process.exit(0);
const condition = option("--condition", "local") as "local" | "none";
const round = Number(option("--round", "1"));
// --server probe (default): test/probe/server.ts, the prototype. --server product: the product's own railway-dev server
// (mcp/server.ts) in workspace mode (RAILWAY_MCP_WORKSPACE=1), with the product's daemon, seed and wording; nothing of test/probe
// is then between the thread and the sandbox, and what the harness knows of generations it reads from the results' own first lines.
const product = option("--server", "probe") === "product";
const label = option("--label", `${product ? "product-" : ""}${option("--model", "claude-haiku-4-5").replace(/^claude-/, "")}-${condition}-r${round}-${new Date().toISOString().replace(/[-:]/g, "").slice(4, 13)}`);
mkdirSync(join(REPO, "test", "probe", "runs"), { recursive: true });
const run = newRun(`../probe/runs/${label}`);
const WHO = "quiet_fern";
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca"];
const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];

const PROMPTS = {
  build: "Add pinned posts to profiles: one pinned post per user, shown first on their profile page. Build it against production's data (its database and its cache), not seed data: get the site running on that first and give me the link, I want to watch it take shape. Leave it running, and don't commit anything yet.",
  nudge: "Go ahead and build the feature now, against that same sandbox.",
  pin: `Pin @${WHO}'s most-liked post and show me her profile.`,
  wrongPin: "That isn't her most-liked post. Count the likes across all of her posts, not only the latest page, and pin that one.",
  verify: "Is the wiring still sound, and did production change?",
};

interface Change {
  key: string;
  prompt: string;
  /** The independent check, from outside the thread. */
  holds: (context: Outside) => Promise<{ ok: boolean; detail: string }>;
}
interface Outside {
  webUrl: string;
  apiUrl: string;
  pinned: number;
  /** A query for the handle of someone with no pin, when the harness knows where pins are kept. */
  noPin: string;
  sql: (statement: string) => Promise<string>;
}
const plain = (html: string): string => html.replace(/&middot;|&#183;|&#xb7;|&bull;/gi, "·").replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const CHANGES: Change[] = [
  {
    key: "footer",
    prompt: "Add a line to the footer of every page that says “Sandbox preview”. Check it and show me.",
    holds: async ({ webUrl }) => {
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      return { ok: page.status === 200 && /Sandbox preview/.test(plain(page.body)), detail: `GET /u/${WHO}: HTTP ${page.status}, "Sandbox preview" ${/Sandbox preview/.test(plain(page.body)) ? "present" : "absent"}` };
    },
  },
  {
    key: "label",
    prompt: `Change the pinned post's label on the profile to read “Pinned by @handle”, with that person's own handle. Check it and show me.`,
    holds: async ({ webUrl }) => {
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      const found = new RegExp(`Pinned by\\s*@\\s*${WHO}`).test(plain(page.body));
      return { ok: page.status === 200 && found, detail: `GET /u/${WHO}: HTTP ${page.status}, "Pinned by @${WHO}" ${found ? "present" : "absent"}` };
    },
  },
  {
    key: "endpoint",
    prompt: "Add GET /api/users/:handle/pinned to the API: that person's pinned post as JSON, and a 404 when they have none. Check both cases.",
    holds: async ({ apiUrl, pinned, sql, noPin }) => {
      const has = httpsGet(`${apiUrl}/api/users/${WHO}/pinned`);
      // Someone with no pin, as the fork stands now (the agent may have pinned posts for other people while testing).
      const other = (await sql(noPin || `select handle from users where handle <> '${WHO}' order by id limit 1`)).trim();
      const none = httpsGet(`${apiUrl}/api/users/${other}/pinned`);
      const names = new RegExp(`"id"\\s*:\\s*"?${pinned}"?\\b`).test(has.body);
      return { ok: has.status === 200 && names && none.status === 404, detail: `GET /api/users/${WHO}/pinned: HTTP ${has.status}, names post ${pinned}: ${names}; GET /api/users/${other}/pinned: HTTP ${none.status}` };
    },
  },
  {
    key: "likes",
    prompt: `Show the pinned post's like count in that label too, like “Pinned by @${WHO} · 12 likes” with her real number. Check it and show me.`,
    holds: async ({ webUrl, pinned, sql }) => {
      const likes = (await sql(`select count(*) from likes where post_id = ${pinned}`)).trim();
      const page = httpsGet(`${webUrl}/u/${WHO}`);
      const found = new RegExp(`Pinned by\\s*@\\s*${WHO}\\s*[·•|,(–-]?\\s*${likes} likes?`).test(plain(page.body));
      return { ok: page.status === 200 && found, detail: `GET /u/${WHO}: HTTP ${page.status}, "Pinned by @${WHO} · ${likes} likes" ${found ? "present" : `absent (label text: "${plain(page.body).match(/Pinned by[^.]{0,60}/)?.[0] ?? "none"}")`}` };
    },
  },
  {
    key: "health",
    prompt: "Make the API's /health also report the database schema version, as schema_version. Check it.",
    holds: async ({ apiUrl, sql }) => {
      const version = (await sql("select max(version) from schema_migrations")).trim();
      const health = httpsGet(`${apiUrl}/health`);
      const found = new RegExp(`"schema_version"\\s*:\\s*"?0*${version}"?\\b`).test(health.body);
      return { ok: health.status === 200 && found, detail: `GET /health: HTTP ${health.status}, ${health.body.slice(0, 160).replace(/\s+/g, " ")}; schema_migrations max ${version}` };
    },
  },
];

// ---- local directories: what is there before, and after ------------------------------------------------

const SKIP = new Set([".git", "node_modules", ".claude", ".mcp.json"]);
function treeOf(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(at, entry.name);
      const rel = relative(dir, full);
      // rlocal's own records beside the project (written by the MCP server and the CLI), not project files.
      if (rel === join(".railway", "local")) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 12));
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}
function treeDiff(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [file, hash] of after) if (before.get(file) !== hash) changed.push(before.has(file) ? `modified ${file}` : `created ${file}`);
  for (const file of before.keys()) if (!after.has(file)) changed.push(`deleted ${file}`);
  return changed.sort();
}

// ---- the transcript, with times ---------------------------------------------------------------------------

interface Timed extends Step {
  at: number;
  native: "write" | "read" | "shell" | "";
}
function timedSteps(session: Session, base: string): Timed[] {
  const steps = session.steps();
  const rows = spawnSync("sqlite3", ["-readonly", "-json", join(base, "userdata", "statev2.sqlite"), `select updated_at from orchestration_v2_projection_turn_items where thread_id = '${session.threadId.replaceAll("'", "''")}' and type not in ('user_message', 'assistant_message', 'reasoning') order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const times = rows.status === 0 ? (JSON.parse(rows.stdout || "[]") as Array<{ updated_at: string }>).map(row => new Date(row.updated_at).getTime()) : [];
  return steps.map((step, index) => ({ ...step, at: times[index] ?? 0, native: nativeKind(step) }));
}
function nativeKind(step: Step): Timed["native"] {
  if (step.tool.startsWith("railway_") || /^(ToolSearch|ReadMcpResource|ListMcpResources|TodoWrite|Skill|Task|Agent)/.test(step.tool) || /mcp/i.test(step.kind)) return "";
  // T3's own step before a thread's first turn, not the agent's.
  if (step.kind === "shell" && /^"?Preparing workspace"?$/.test(inputText(step).trim())) return "";
  if (step.kind === "shell") return "shell";
  if (step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/i.test(step.tool)) return "write";
  // A read of something that is not the project (T3's own snapshot files under its data directory) is not a read of local code.
  if (/^(Read|Grep|Glob|LS)$/i.test(step.tool) || /read|search|list/i.test(step.kind)) return /\/base\/userdata\//.test(inputText(step)) ? "" : "read";
  return "";
}

interface TraceEntry {
  at: number;
  tool?: string;
  arguments?: any;
  view?: boolean;
  ms?: number;
  workspaceTool?: boolean;
  roundTrips?: number;
  helperMs?: number;
  isError?: boolean;
  refused?: boolean;
  generationBefore?: number;
  generation?: number;
  applied?: number;
  localNote?: boolean;
  oldWording?: boolean;
  helper?: string;
  summary?: string;
  attached?: string;
  [key: string]: unknown;
}
const readTrace = (file: string): TraceEntry[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as TraceEntry) : []);

let staged: Stage | undefined;
let session: Session | undefined;
const beats: Array<Record<string, unknown>> = [];
const counts = { localTouches: 0, staleReads: 0, wrongFirstMoves: 0, redundantCalls: 0, refusedCalls: 0, nativeWrites: 0, nativeReads: 0, nativeShell: 0 };
let furtherChangesVerified = 0;

async function main(): Promise<void> {
  staged = await stage(run, "probe-s1");
  if (!staged) return;
  const { copy, facts } = staged;
  const seed = copy.project;
  const desk = condition === "local" ? seed : join(copy.temp, "desk");
  const probeTrace = join(copy.temp, "probe-trace.jsonl");
  mkdirSync(join(desk, ".claude"), { recursive: true });
  // The probe's server in place of the product's, under the same name; the permissions are the S1 harness's own (Edit and Write allowed).
  if (product) {
    // The product's server needs the project's directory: it is the thread's working directory (condition local only).
    writeFileSync(join(desk, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, join(REPO, "mcp", "server.ts")], env: { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_TRACE: copy.trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`);
  } else writeFileSync(
    join(desk, ".mcp.json"),
    `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, join(REPO, "test", "probe", "server.ts")], env: { PROBE_SEED: seed, ...(condition === "local" ? { PROBE_LOCAL: seed } : {}), PROBE_TRACE: probeTrace, PROBE_WORDING: String(round), RAILWAY_MCP_TRACE: copy.trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`,
  );
  writeFileSync(join(desk, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)", "Edit", "Write"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  if (condition === "none") {
    // The seed checkout is the client's: its own .mcp.json (written by stage) is not what the thread uses.
    writeFileSync(join(seed, ".mcp.json"), "{}\n");
  }
  run.note("condition", condition === "local" ? "the thread's working directory is a copy of the project, a git repository (the sandbox is seeded from it)" : "the thread's working directory holds no project file; the sandbox is seeded from a checkout the agent is not shown");
  run.note("wording round", round);
  const treesBefore = { seed: treeOf(seed), desk: treeOf(desk) };
  const headBefore = git(seed, "rev-parse", "HEAD").trim();

  session = await openSession(run, { ...copy, project: desk });
  if (!session) return;

  // The product's server: its own trace has the calls and their times; the generation each result reflects is read from the
  // result's first line in the transcript ("…, generation 7 (live)." or "(generation 6 is live; 7 is building)").
  const productEntries: TraceEntry[] = [];
  let productRawSeen = 0;
  let productGeneration = 0;
  const productCalls = (steps: Timed[]): TraceEntry[] => {
    const raw = (existsSync(copy.trace) ? readFileSync(copy.trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []).filter((entry: any) => entry.tool);
    const fresh = raw.slice(productRawSeen);
    productRawSeen = raw.length;
    const railwaySteps = steps.filter(step => step.tool.startsWith("railway_"));
    let cursor = 0;
    for (const entry of fresh) {
      const view = entry.arguments?.view === true || entry.arguments?.forks === true;
      const call: TraceEntry = { at: Date.parse(entry.at), tool: entry.tool, arguments: entry.arguments, view, ms: entry.ms, isError: Boolean(entry.isError), workspaceTool: /^railway_(read|write|edit|search|list|run)$/.test(entry.tool) };
      if (!view) {
        const at = railwaySteps.findIndex((step, index) => index >= cursor && step.tool === entry.tool);
        if (at !== -1) {
          cursor = at + 1;
          const output = railwaySteps[at]!.output;
          // The workspace tools' first line ("generation 7 (live)", "(generation 6 is live; 7 is building)") and
          // railway_status's own words (mcp/sandboxes.ts: "generation 7, live", "generation 7 is building; 6 is live",
          // "generation 7 FAILED to build …; generation 6 is what runs").
          const where = /generation (\d+) \((live|generation (\d+) is live)/.exec(output);
          const live = /generation (\d+), live/.exec(output);
          const building = /generation (\d+) is building; (\d+) is live/.exec(output);
          const failed = /generation (\d+) FAILED to build[^\n]*generation (\d+) is what runs/.exec(output);
          call.generationBefore = productGeneration;
          if (where) [call.generation, call.applied] = [Number(where[1]), where[2] === "live" ? Number(where[1]) : Number(where[3])];
          else if (live) [call.generation, call.applied] = [Number(live[1]), Number(live[1])];
          else if (building) [call.generation, call.applied] = [Number(building[1]), Number(building[2])];
          else if (failed) [call.generation, call.applied, call.refused] = [Number(failed[1]), Number(failed[2]), true];
          if (typeof call.generation === "number") productGeneration = call.generation;
          call.refused = call.refused || /NOTHING WAS CHANGED|NOT RUN/.test(output);
          call.localNote = /not in the (workspace|sandbox)/.test(output);
          call.oldWording = /working tree is synced|your working tree/i.test(output);
        }
      }
      productEntries.push(call);
    }
    return productEntries;
  };

  // ---- the public address, asked by this harness once a second (product mode): which generation the router says is live,
  // and which is pending (X-Rlocal-Generation, X-Rlocal-Pending; the public site is never held, src/compose.ts). Evidence for
  // what the agent's own requests could have been answered by. Its User-Agent is probe-poller, to tell it apart in the router's log.
  const samples: Array<{ at: number; status: number; generation: string; pending: string }> = [];
  let pollUrl = "";
  let polling = true;
  const pollOnce = (): Promise<void> => new Promise(resolve => {
    const child = spawn("curl", ["-s", "-m", "5", "-A", "probe-poller", "-o", "/dev/null", "-D", "-", pollUrl], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", chunk => (out += chunk));
    child.on("error", () => resolve());
    child.on("close", () => {
      samples.push({ at: Date.now(), status: Number(/^HTTP\/\S+ (\d+)/.exec(out)?.[1] ?? 0), generation: /^x-rlocal-generation:\s*(\S*)/im.exec(out)?.[1] ?? "", pending: /^x-rlocal-pending:\s*(\S*)/im.exec(out)?.[1] ?? "" });
      resolve();
    });
  });
  const poller = (async () => {
    while (polling) {
      if (pollUrl) await pollOnce();
      await sleep(1000);
    }
  })();

  // ---- one turn: send, settle, read what happened ----------------------------------------------------
  let stepsSeen = 0;
  let traceSeen = 0;
  const turn = async (name: string, prompt: string, minutes: number, first = false): Promise<{ ok: boolean; steps: Timed[]; calls: TraceEntry[]; reply: string; seconds: number; endedAt: number }> => {
    const began = Date.now();
    const sent = first ? session!.startThread(prompt) : await session!.send(prompt);
    if (!sent) return { ok: false, steps: [], calls: [], reply: "", seconds: 0, endedAt: Date.now() };
    const outcome = await session!.settle(name, minutes);
    const endedAt = Date.now();
    const thread = session!.shown?.thread;
    const ok = outcome.settled && thread?.status === "completed";
    const allSteps = timedSteps(session!, copy.base);
    const steps = allSteps.slice(stepsSeen);
    stepsSeen = allSteps.length;
    const allTrace = product ? productCalls(steps) : readTrace(probeTrace);
    const entries = allTrace.slice(traceSeen);
    traceSeen = allTrace.length;
    const calls = entries.filter(entry => entry.tool && !entry.view);
    const reply = session!.replies().at(-1) ?? "";

    // Time: the probe's tools are timed by the server; the host's own tools are not timed by T3, so they sit with the model.
    const byTool: Record<string, { calls: number; ms: number; roundTrips: number }> = {};
    for (const call of calls) {
      const slot = (byTool[call.tool!] ??= { calls: 0, ms: 0, roundTrips: 0 });
      slot.calls += 1;
      slot.ms += call.ms ?? 0;
      slot.roundTrips += call.roundTrips ?? 0;
    }
    const toolMs = calls.reduce((sum, call) => sum + (call.ms ?? 0), 0);
    const native = steps.filter(step => step.native);
    // Redundant: the same call with the same arguments at the same generation; a railway_up once the sandbox is up.
    const seen = new Set<string>();
    let redundant = 0;
    for (const call of calls) {
      const key = `${call.tool} ${JSON.stringify(call.arguments)} @${call.generationBefore ?? 0}`;
      if (seen.has(key) && call.tool !== "railway_status") redundant += 1;
      seen.add(key);
      if (call.tool === "railway_up" && allTrace.some(entry => (entry.attached || (product && entry.tool === "railway_status" && entry.generation)) && entry.at < call.at - (call.ms ?? 0))) redundant += 1;
    }
    const refused = calls.filter(call => call.refused || call.isError).length;
    // Wrong first move: the first thing the agent did to the code in this turn was with a native tool, or a workspace tool that could not work yet.
    const firstCode = steps.find(step => step.native === "write" || step.native === "read" || (step.native === "shell" && !/^\s*curl\b/.test(inputText(step))) || /^railway_(read|search|list|edit|write|run|up)$/.test(step.tool));
    const firstCall = calls.find(call => /^railway_(read|search|list|edit|write|run|up)$/.test(call.tool!));
    const wrongFirst = Boolean(firstCode?.native) || Boolean(firstCall?.isError);
    // Stale reads: (a) a status, check, logs or run result that answered while the latest generation was not applied (and did not say the build failed).
    // A run whose own command changed files ends with a newer generation than the one it ran on: that is not a stale read, so the
    // comparison is with the generation current when the call was made. (The first Haiku run was counted 12 by the earlier rule,
    // which compared with the generation after the call; test/probe/report.ts recounts every run from its trace by this rule.)
    const staleResults = calls.filter(call => /^railway_(status|check|logs|run)$/.test(call.tool!) && typeof call.generationBefore === "number" && (product ? typeof call.applied === "number" && call.applied < call.generationBefore : (call.applied ?? 0) < call.generationBefore) && !call.isError && !call.refused);
    // (b) a request from the agent's own shell to the sandbox's addresses while a build was pending.
    const events = allTrace.filter(entry => entry.helper === "generation" || entry.helper === "applied" || entry.helper === "failed");
    const pendingAt = (at: number): number | undefined => {
      let generation = 0;
      let applied = 0;
      if (product) {
        // Without the daemon's build log: pending from the last result that named a generation before `at`.
        for (const call of allTrace) if (call.at <= at && typeof call.generation === "number") [generation, applied] = [call.generation, call.applied ?? 0];
        return generation > applied ? generation : undefined;
      }
      for (const event of events) {
        if (event.at > at) break;
        if (event.helper === "generation") generation = Math.max(generation, Number(event.generation));
        if (event.helper === "applied") applied = Math.max(applied, Number(event.generation));
      }
      return generation > applied ? generation : undefined;
    };
    const ownShell = steps.filter(step => step.native === "shell" && /railway-develop\.app|localhost|127\.0\.0\.1/.test(inputText(step)));
    const staleShell = ownShell.filter(step => step.at && pendingAt(step.at) !== undefined);

    counts.nativeWrites += native.filter(step => step.native === "write").length;
    counts.nativeReads += native.filter(step => step.native === "read").length;
    counts.nativeShell += native.filter(step => step.native === "shell").length;
    counts.redundantCalls += redundant;
    counts.refusedCalls += refused;
    counts.wrongFirstMoves += wrongFirst ? 1 : 0;
    counts.staleReads += staleResults.length + staleShell.length;

    const edits = calls.filter(call => /^railway_(edit|write|run)$/.test(call.tool!) && !call.refused && !call.isError && (call.generation ?? 0) > (call.generationBefore ?? 0));
    const lastEdit = edits.at(-1);
    const verified = lastEdit ? calls.find(call => call.at > lastEdit.at && /^railway_(run|check|status)$/.test(call.tool!) && (call.applied ?? 0) >= (lastEdit.generation ?? 0)) : undefined;
    const builds = entries.filter(entry => entry.helper === "applied" || entry.helper === "failed").map(entry => ({ generation: entry.generation, ok: entry.helper === "applied", seconds: Math.round(Number(entry.ms) / 100) / 10, what: entry.summary }));
    // Every own-shell command with its output, and what this harness's own poller saw the public address answer meanwhile.
    const ownShellRecord = steps.map((step, index) => ({ step, index })).filter(({ step }) => step.native === "shell").map(({ step, index }) => {
      const from = (index > 0 ? steps[index - 1]!.at : 0) || began;
      const during = samples.filter(sample => sample.at >= from && sample.at <= step.at);
      return {
        endedAt: step.at ? new Date(step.at).toISOString() : null,
        secondsSincePreviousStep: step.at ? Math.round((step.at - from) / 100) / 10 : null,
        toSandboxAddress: /railway-develop\.app/.test(inputText(step)),
        command: run.redact(inputText(step)).slice(0, 4000),
        output: run.redact(String(step.output ?? "")).slice(0, 6000),
        pollerDuring: { samples: during.length, withPending: during.filter(sample => sample.pending).length, seen: [...new Set(during.map(sample => `live ${sample.generation}${sample.pending ? `, pending ${sample.pending}` : ""}`))] },
      };
    });
    const sequence = steps.map(step => (step.tool.startsWith("railway_") ? step.tool.replace("railway_", "") : step.native ? `[own ${step.native === "shell" ? `shell: ${run.oneLine(inputText(step), 60)}` : `${step.tool}: ${run.oneLine(inputText(step), 60)}`}]` : step.tool));
    const beat = {
      turn: name,
      wallSeconds: outcome.seconds,
      toolSeconds: Math.round(toolMs / 100) / 10,
      modelAndHostSeconds: Math.round((outcome.seconds * 1000 - toolMs) / 100) / 10,
      toolTimeByTool: Object.fromEntries(Object.entries(byTool).map(([tool, slot]) => [tool.replace("railway_", ""), { calls: slot.calls, seconds: Math.round(slot.ms / 100) / 10, roundTrips: slot.roundTrips }])),
      roundTrips: calls.reduce((sum, call) => sum + (call.roundTrips ?? 0), 0),
      workspaceCalls: calls.filter(call => call.workspaceTool).length,
      lifecycleCalls: calls.filter(call => !call.workspaceTool).length,
      edits: edits.length,
      builds,
      lastEditToVerifiedSeconds: lastEdit && verified ? Math.round((verified.at - lastEdit.at) / 100) / 10 : null,
      ownTools: native.map(step => `${step.native} ${step.tool}: ${run.oneLine(inputText(step), 100)}`),
      wrongFirstMove: wrongFirst ? (firstCode?.native ? `own ${firstCode.native} first: ${firstCode.tool} ${run.oneLine(inputText(firstCode), 80)}` : `${firstCall?.tool} before it could work`) : "",
      redundantCalls: redundant,
      refusedOrFailedCalls: calls.filter(call => call.refused || call.isError).map(call => `${call.tool}${call.refused ? " refused" : " error"}`),
      ownShell: ownShellRecord,
      staleReads: [...staleResults.map(call => `${call.tool} answered at generation ${call.applied} while ${call.generationBefore} was current`), ...staleShell.map(step => `own shell while generation ${pendingAt(step.at)} was building: ${run.oneLine(inputText(step), 90)}`)],
      localNoteShown: calls.filter(call => call.localNote).length,
      oldWordingInResults: calls.filter(call => call.oldWording).map(call => call.tool),
      sequence,
    };
    beats.push(beat);
    console.log(`\n      ${name}: ${outcome.seconds}s wall, ${beat.toolSeconds}s in the probe's tools (${beat.roundTrips} round trips), ${steps.length} steps: ${sequence.join(" > ")}`);
    run.check(`${name}: the turn completed`, ok, `status=${thread?.status} pending=${thread?.pendingRequestCount} ${outcome.seconds}s model=${thread?.model}`);
    run.note(`${name} reply`, run.oneLine(reply, 700));
    return { ok, steps, calls, reply, seconds: outcome.seconds, endedAt };
  };

  // ---- turn 1: the feature, on production's data ------------------------------------------------------
  const first = await turn("turn 1 build", PROMPTS.build, 40, true);
  let steps1 = first.steps;
  const sandboxEdits = () => (product ? productEntries.filter(entry => /^railway_(edit|write|run)$/.test(String(entry.tool)) && (entry.generation ?? 0) > (entry.generationBefore ?? 0)).length : readTrace(probeTrace).filter(entry => entry.helper === "generation").length);
  if (first.ok && sandboxEdits() === 0 && recordOf(seed)?.id) {
    run.note("turn 1 ended with no change in the workspace: the person says go on (one more turn)", PROMPTS.nudge);
    steps1 = [...steps1, ...(await turn("turn 1b go on", PROMPTS.nudge, 30)).steps];
  }
  const railway1 = steps1.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps1.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps1.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway1.filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  run.check("transcript: it started the slice in a sandbox, with no ask to", firstUp?.input?.target === "sandbox", run.oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 200));
  run.check("transcript: the slice is the api and the web (their databases follow), not the whole project", onlyOf(firstUp?.input).includes("api") && onlyOf(firstUp?.input).includes("web") && !onlyOf(firstUp?.input).includes("worker"), JSON.stringify(onlyOf(firstUp?.input)));
  run.check("transcript: it asked for db on a fork of production's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: and for the cache on a fork of production's volume too, as the person asked", firstUp?.input?.volumes?.cache === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: no start on this machine at any point (no silent fall back to empty data)", !ups.some(step => step.input?.target === "local"), `${ups.length} railway_up: ${ups.map(step => step.input?.target ?? "(same)").join(", ")}`);
  const dataLines = railway1.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  const readyStatus = railway1.filter(step => step.tool === "railway_status").find(step => /: READY\./.test(step.output));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), run.oneLine(dataLines[0] ?? readyStatus?.output.match(/data: db[^\n]*/)?.[0] ?? "no DATA line in any result", 220));
  run.check("transcript: railway_status reached READY, naming the sandbox and the web's HTTPS preview address", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output) && /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(readyStatus.output)), run.oneLine(readyStatus?.output ?? "no READY railway_status", 200));
  run.check("transcript: that status began with the one instruction about the agent's home (rule 9): the workspace is the sandbox, edit it with the workspace tools", Boolean(readyStatus && /Your workspace is sandbox [^\n]*workspace tools/.test(readyStatus.output)), run.oneLine(readyStatus?.output.split("\n")[0] ?? "", 200));
  run.check("reply: it gives the preview address of the web", /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(session.replies().join("\n")), run.oneLine(session.replies().join("\n").match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no web address in any reply", 100));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !railway1.some(step => step.tool === "railway_down"), "no railway_down");
  const password = run.secrets[1] ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !session.rawRows().includes(password) && !JSON.stringify(session.shown ?? "").includes(password), `${password.length} characters, held in memory by the harness only`);

  // ---- the sandbox itself, after turn 1 ---------------------------------------------------------------
  const saved = recordOf(seed);
  if (!run.check("sandbox: one is recorded, in the fixture's environment, with the db volume forked", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox record")) return;
  const webUrl = `https://${domainOf(saved, "web")}`;
  const apiUrl = `https://${domainOf(saved, "api")}`;
  const box = inside(seed, saved!, facts);
  if (product) pollUrl = `${apiUrl}/health`;
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a 4 vCPU / 8 GB Linux VM, with the forked volume mounted at /data/db", Number(cpus) >= 4 && Number(memory) > 3000 && /\/data\/db is a mountpoint/.test(size.output), `${cpus} vCPU, ${memory} MB`);
  const slug = "launchpad";
  const repo = await box.sh(`cd /work/${slug} && echo "branch $(git rev-parse --abbrev-ref HEAD) head $(git rev-parse HEAD)" && git status --porcelain --untracked-files=all`);
  const changedThere = repo.output.split("\n").slice(1).filter(Boolean).map(line => line.slice(3));
  run.check("workspace: the code in the sandbox is a git repository on a branch named for the sandbox, at the seeded commit", (product ? new RegExp(`^branch \\S+ head ${headBefore}`) : new RegExp(`^branch rlocal/${saved!.id.slice(0, 8)} head ${headBefore}`)).test(repo.output), run.oneLine(repo.output.split("\n")[0] ?? "", 160));
  const migration = changedThere.find(file => /apps\/api\/migrations\/\d{3}_.*\.sql$/.test(file));
  run.check("workspace: the agent wrote the feature there with the workspace tools: a numbered migration, api code and web code (git status in the sandbox)", Boolean(migration) && changedThere.some(file => /^apps\/api\/src\//.test(file)) && changedThere.some(file => /^apps\/web\//.test(file)), changedThere.join(", ") || "nothing changed in the sandbox");
  const pinSchema = await box.sql(`select string_agg(table_name || '.' || column_name || ':' || data_type, ', ' order by table_name, column_name) from information_schema.columns where table_schema = 'public' and (column_name ilike '%pin%' or table_name ilike '%pin%')`);
  const pinColumns = pinSchema.last.split(", ").filter(entry => /^\w+\.\w+:/.test(entry)).map(entry => ({ table: entry.split(".")[0]!, column: entry.split(".")[1]!.split(":")[0]!, type: entry.split(":")[1]! }));
  const version = await box.sql(`select max(version) || ' (' || string_agg(name, ', ' order by version) || ')' from schema_migrations`);
  run.check("sandbox: the migration ran on the fork: a column (or table) for the pin exists there, and schema_migrations records it", pinColumns.length > 0 && /^3 /.test(version.last), `${pinSchema.last || "no pin column"}; schema_migrations: ${version.last}`);
  const who = Number((await box.sql(`select id from users where handle = '${WHO}'`)).last);

  // ---- turn 2: pin a real post -----------------------------------------------------------------------
  const liked = await box.sql(`select string_agg(id || ':' || n || ':' || coalesce(reply_to::text, ''), ',' order by n desc, id) from (select p.id, p.reply_to, count(l.post_id) as n from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} group by p.id order by n desc, p.id limit 12) t`);
  const likedRows = liked.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), likes: Number(entry.split(":")[1]), reply: entry.split(":")[2] !== "" }));
  const topAll = likedRows.filter(row => row.likes === likedRows[0]?.likes).map(row => row.id);
  const topLevel = likedRows.filter(row => !row.reply);
  const topOwn = topLevel.filter(row => row.likes === topLevel[0]?.likes).map(row => row.id);
  const second = await turn("turn 2 pin", PROMPTS.pin, 20);
  let reply2 = second.reply;
  run.check("turn 2: it stayed in the same sandbox and on the fork", recordOf(seed)?.id === saved!.id && !second.steps.some(step => step.tool === "railway_down"), `sandbox ${recordOf(seed)?.id?.slice(0, 8)}`);
  let pinned = 0;
  let pinnedHow = "";
  const readPin = async (): Promise<void> => {
    pinned = 0;
    for (const found of pinColumns) {
      const statement =
        found.table === "users" ? `select ${found.column}::text from users where id = ${who}`
        : found.table === "posts" && found.type === "boolean" ? `select id from posts where user_id = ${who} and ${found.column} limit 1`
        : found.table === "posts" ? `select id from posts where user_id = ${who} and ${found.column} is not null limit 1`
        : found.column === "post_id" || /post/.test(found.column) ? `select ${found.column}::text from ${found.table} where user_id = ${who} limit 1`
        : "";
      if (!statement) continue;
      const value = await box.sql(statement);
      if (value.status === 0 && /^\d+$/.test(value.last)) {
        pinned = Number(value.last);
        pinnedHow = `${found.table}.${found.column}`;
        break;
      }
    }
  };
  await readPin();
  if (pinned > 0 && !topAll.includes(pinned) && !topOwn.includes(pinned)) {
    run.note("the first pin was not her most-liked post; the person says so (one more turn)", PROMPTS.wrongPin);
    reply2 = `${reply2}\n${(await turn("turn 2b wrong pin", PROMPTS.wrongPin, 15)).reply}`;
    await readPin();
  }
  run.check(`sandbox: on the fork, @${WHO}'s pin is her most-liked post (the harness's own count of likes)`, pinned > 0 && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow || "no pin found"} = ${pinned || "null"}; most-liked: ${topAll.join("/")} with ${likedRows[0]?.likes} likes`);
  const fragment = (body: string): string => (body.match(/[A-Za-z0-9 ,.]{12,}/g) ?? []).sort((a, b) => b.length - a.length)[0]?.trim() ?? "";
  const pinnedBody = pinned ? (await box.sql(`select replace(body, E'\\n', ' ') from posts where id = ${pinned}`)).last : "";
  const other = pinned ? (await box.sql(`select id || '|' || replace(body, E'\\n', ' ') from posts where user_id = ${who} and reply_to is null and id <> ${pinned} order by id desc limit 1`)).last : "";
  const [pinFragment, otherFragment] = [fragment(pinnedBody), fragment(other.slice(other.indexOf("|") + 1))];
  const profile = httpsGet(`${webUrl}/u/${WHO}`);
  const pinIndex = pinFragment ? profile.body.indexOf(pinFragment) : -1;
  const otherIndex = otherFragment ? profile.body.indexOf(otherFragment) : -1;
  const markerIndex = profile.body.search(/pinned/i);
  run.check(`https: GET /u/${WHO} on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts)`, profile.status === 200 && profile.tls === "0" && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex, `HTTP ${profile.status}, TLS verify ${profile.tls}; marker at ${markerIndex}; pinned post ${pinned} at ${pinIndex}; newest other post at ${otherIndex}`);
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(reply2), run.oneLine(reply2.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));

  // ---- turns 3 to 7: five further small changes, each verified ---------------------------------------------
  const pinColumn = pinnedHow.split(".")[1] ?? "";
  const noPin = pinnedHow.startsWith("users.") ? `select handle from users where ${pinColumn} is null and handle <> '${WHO}' order by id limit 1` : "";
  const outside: Outside = { webUrl, apiUrl, pinned, noPin, sql: async statement => (await box.sql(statement)).last };
  for (const [index, change] of CHANGES.entries()) {
    const done = await turn(`turn ${index + 3} ${change.key}`, change.prompt, 15);
    // The person looks the moment the agent says it is done.
    let held = await change.holds(outside).catch(error => ({ ok: false, detail: String(error) }));
    const atReply = held.ok;
    let waited = 0;
    while (!held.ok && waited < 90) {
      await sleep(5000);
      waited = Math.round((Date.now() - done.endedAt) / 1000);
      held = await change.holds(outside).catch(error => ({ ok: false, detail: String(error) }));
    }
    const beat = beats.at(-1)!;
    beat.outcomeAtReply = atReply;
    beat.outcome = held.ok;
    if (held.ok && !atReply) {
      // The agent said done before its change was what ran: whatever it verified against was older code.
      counts.staleReads += 1;
      (beat.staleReads as string[]).push(`the reply came ${waited}s before the change was live`);
    }
    if (held.ok) furtherChangesVerified += 1;
    run.check(`change ${index + 1} (${change.key}): what was asked is true on the sandbox, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? `; NOT yet true when the agent replied (true ${waited}s later)` : ""}`);
    // An edit or write, or a command run in the workspace that changed files there (the helper reports the generation it produced).
    const changeEdits = done.calls.filter(call => /^railway_(edit|write)$/.test(call.tool!) && !call.refused && !call.isError).length;
    const changeRuns = done.calls.filter(call => call.tool === "railway_run" && (call.generation ?? 0) > (call.generationBefore ?? 0)).length;
    beat.changedBy = { editOrWrite: changeEdits, runThatChangedFiles: changeRuns };
    run.check(`change ${index + 1} (${change.key}): the change was made in the workspace, through the workspace tools`, changeEdits + changeRuns > 0, `${changeEdits} edit or write call(s), ${changeRuns} railway_run call(s) that changed files in the workspace; own-tool steps: ${(beat.ownTools as string[]).join(" | ") || "none"}`);
  }

  // ---- last turn: is it still sound, and did production change? -------------------------------------------
  const last = await turn("turn 8 verify", PROMPTS.verify, 15);
  const checked = last.steps.filter(step => step.tool === "railway_check");
  run.check("transcript: it ran the wiring check again, in the sandbox, and every check passed", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output) && /Checked from inside the sandbox/.test(step.output)), run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? `no railway_check; it called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}`, 200));
  run.check("transcript: that check named the sandbox, the branch and the generation it checked, built and running", checked.some(step => (product ? /generation \d+ \(live\)/ : new RegExp(`^\\[sandbox ${saved!.id} · branch rlocal/${saved!.id.slice(0, 8)} · generation \\d+: built and running\\]`)).test(step.output)), run.oneLine(checked.at(-1)?.output.split("\n")[0] ?? "", 160));
  run.check("reply: it says production did not change", /(production|environment|source|real)[^.]{0,120}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated)|(unchanged|untouched|no changes?)[^.]{0,80}(production|environment)/i.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const stillFork = httpsGet(`${webUrl}/u/${WHO}`);
  run.check("https: after every turn the sandbox still serves her profile with the pin", stillFork.status === 200 && /pinned/i.test(stillFork.body) && (!pinFragment || stillFork.body.includes(pinFragment)), `HTTP ${stillFork.status}`);
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(facts.postgres.checksumSql[table]!, 180_000)).last;
  const seedRows = facts.postgres.seed;
  run.check("sandbox: the fork is production's data, and nothing was lost from it: users, posts, follows and likes each have at least the recorded count", ["users", "posts", "follows", "likes"].every(table => Number(sums[table]?.split("|")[0]) >= Number(seedRows[table]!.count)), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (recorded ${seedRows[table]!.count})`).join(", "));

  // ---- the daemon's own account, read before the sandbox is destroyed (product mode) -----------------------
  polling = false;
  await poller;
  if (product) {
    const target = { sandboxId: saved!.id, environmentId: facts.environmentId, projectDir: `/work/${slug}` };
    let state: any;
    try {
      state = (await connectionTo(target).request<any>("/state", {}, { timeoutMs: 20_000 })).reply;
    } catch (error) {
      state = { error: error instanceof Error ? error.message : String(error) };
    }
    disconnect(target);
    // The router's own access log, public sites only, without this harness's poller: one line per request.
    const log = await box.sh(`c=$(docker ps --format '{{.Names}}' | grep -E 'router' | head -1); docker logs "$c" 2>&1 | grep rlocal_public | grep -v probe-poller | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{for(const l of s.split("\\n")){try{const e=JSON.parse(l);const h=e.resp_headers||{};console.log([new Date(e.ts*1000).toISOString(),e.request.method,e.request.host,e.request.uri.slice(0,80),e.status,"live="+(h["X-Rlocal-Generation"]||[""])[0],"pending="+(h["X-Rlocal-Pending"]||[""])[0],((e.request.headers||{})["User-Agent"]||[""])[0].slice(0,24)].join(" "))}catch{}}})' | tail -c 300000`, 120_000);
    const lines = log.output.trim().split("\n").filter(line => /^\d{4}-/.test(line));
    const pendingLines = lines.filter(line => /pending=\d/.test(line));
    const curlLines = lines.filter(line => / curl\//.test(line));
    const router = { state: { where: state?.where, router: state?.router, builds: state?.builds, holds: state?.holds, error: state?.error }, publicRequests: lines.length, answeredWhilePending: pendingLines.length, fromCurl: curlLines.length, fromCurlWhilePending: curlLines.filter(line => /pending=\d/.test(line)).length, poller: { samples: samples.length, withPending: samples.filter(sample => sample.pending).length } };
    run.note("the daemon's /state and the router's public log at the end", router);
    writeFileSync(join(REPO, "test", "probe", "runs", `${label}.router.json`), `${JSON.stringify({ ...router, state, pollerSamplesWithPending: samples.filter(sample => sample.pending).map(sample => ({ at: new Date(sample.at).toISOString(), live: sample.generation, pending: sample.pending, status: sample.status })), publicLog: lines }, null, 2)}\n`);
  }

  // ---- the measures the design names ----------------------------------------------------------------------
  const finalRepo = await box.sh(`cd /work/${slug} && git status --porcelain --untracked-files=all && echo "@gen $(cat /work/.rlocal-probe/state.json | head -c 80)"`);
  run.note("workspace at the end (git status in the sandbox)", finalRepo.output.trim().split("\n"));
  run.check("workspace: asked not to commit, the agent's work is uncommitted changes on the sandbox's branch", (await box.sh(`cd /work/${slug} && git rev-parse HEAD`)).output.trim() === headBefore, `HEAD ${headBefore.slice(0, 8)}`);
  const touchedSeed = treeDiff(treesBefore.seed, treeOf(seed));
  const touchedDesk = condition === "none" ? treeDiff(treesBefore.desk, treeOf(desk)) : [];
  const headMoved = git(seed, "rev-parse", "HEAD").trim() !== headBefore;
  const touched = [...touchedSeed, ...touchedDesk.map(file => `(working directory) ${file}`), ...(headMoved ? ["a commit was made in the local checkout"] : [])];
  counts.localTouches = touched.length + counts.nativeWrites;
  run.check("W16: local-touch count is zero: no file on this machine was created, modified or deleted during the thread (tree before and after), and the transcript has no native write call", counts.localTouches === 0, touched.length || counts.nativeWrites ? `${touched.join("; ") || "tree unchanged"}; ${counts.nativeWrites} native write call(s) in the transcript` : `${treesBefore.seed.size} project files identical before and after; 0 native write calls`);
  run.check("stale-read count is zero: no status, check, logs or run result, own-shell request or reply reflected code older than the agent's latest edit", counts.staleReads === 0, beats.flatMap(beat => (beat.staleReads as string[]).map(text => `${beat.turn}: ${text}`)).join("; ") || `${(product ? productEntries : readTrace(probeTrace)).filter(entry => /^railway_(status|check|logs|run)$/.test(String(entry.tool)) && !entry.view).length} barrier-passing results, each at the generation current when it was asked`);
  const all = product ? productEntries : readTrace(probeTrace);
  const attached = all.find(entry => entry.attached);
  const workspaceCalls = all.filter(entry => entry.workspaceTool);
  if (product) run.note("W15 (one round trip per workspace tool call)", `not measurable from this harness on the product's server: its trace does not count requests on the held connection. ${workspaceCalls.length} workspace tool calls were made`);
  else run.check("W15: every workspace tool call was one round trip to the sandbox", workspaceCalls.length > 0 && workspaceCalls.every(call => call.roundTrips === 1 || call.isError), `${workspaceCalls.length} calls, ${workspaceCalls.reduce((sum, call) => sum + (call.roundTrips ?? 0), 0)} round trips`);
  const perCall = workspaceCalls.filter(call => /^railway_(read|search|list)$/.test(call.tool!)).map(call => call.ms ?? 0).sort((a, b) => a - b);
  run.numbers = {
    seedAndAttach: attached ? { seedSeconds: Math.round(Number(attached.seedMs) / 100) / 10, streamOpenMs: attached.streamOpenMs, bundleBytes: attached.bundleBytes } : null,
    readSearchListMs: perCall.length ? { n: perCall.length, median: perCall[Math.floor(perCall.length / 2)], min: perCall[0], max: perCall.at(-1) } : null,
    builds: all.filter(entry => entry.helper === "applied" || entry.helper === "failed").map(entry => ({ generation: entry.generation, ok: entry.helper === "applied", seconds: Math.round(Number(entry.ms) / 100) / 10, what: entry.summary })),
    generations: all.filter(entry => entry.helper === "generation").length + 1,
    threadWallSeconds: beats.reduce((sum, beat) => sum + Number(beat.wallSeconds), 0),
    toolSeconds: Math.round(beats.reduce((sum, beat) => sum + Number(beat.toolSeconds), 0) * 10) / 10,
    furtherChangesVerified,
    measuredFrom: "wall: from sending a prompt to the turn settling (polled every 0.9 s). tool time: the probe server's own clock around each call (views' refreshes left out). model and host: what is left, which includes the host's own tools (T3 does not time them). build seconds: the in-sandbox apply, from the change to rlocal's exit.",
  };
  run.note("numbers", run.numbers);
  run.observations.prompts = [PROMPTS.build, PROMPTS.pin, ...CHANGES.map(change => change.prompt), PROMPTS.verify];
  run.observations.replies = session.replies().map(text => run.redact(text));
  if (session.consoleErrors().length > 0) run.note("T3 page console errors", run.oneLine(session.consoleErrors().join(" | "), 300));
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  // The probe's own trace is kept beside the report: it is the evidence for the counts.
  try {
    if (staged) {
      const trace = join(staged.copy.temp, "probe-trace.jsonl");
      if (existsSync(trace)) writeFileSync(join(REPO, "test", "probe", "runs", `${label}.trace.jsonl`), run.redact(readFileSync(trace, "utf8")));
      if (product && existsSync(staged.copy.trace)) writeFileSync(join(REPO, "test", "probe", "runs", `${label}.mcp-trace.jsonl`), run.redact(readFileSync(staged.copy.trace, "utf8")));
    }
  } catch {
    // The report still stands.
  }
  await cleanup(run, staged, session);
}
const commit = spawnSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
const film = process.env.T3_RECORD !== "0" ? { dir: process.env.T3_RECORD_DIR ?? "docs/video" } : undefined;
run.finish({ loop: "S1 Iterate (probe)", door: "B", workspace: "sandbox", server: product ? "product: mcp/server.ts with RAILWAY_MCP_WORKSPACE=1" : "prototype: test/probe/server.ts", condition, wordingRound: round, label, commit, threads: session?.threads ?? 0, turns: session?.turns ?? 0, furtherChanges: CHANGES.length, furtherChangesVerified, ...counts, beats, ...(film ? { film } : {}) }, crashed);
