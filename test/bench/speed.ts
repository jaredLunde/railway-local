// Speed benchmark for the UberSandbox: where the seconds go, phase by phase, with no model in the loop.
//
//   npm run bench                         everything (about an hour)
//   npm run bench -- --quick              one run of each, n = 1 only, no template (a smoke test, ~15 min)
//   npm run bench -- --runs 3 --forks 1,4,12 --big-runs 1 --only iterate,forks,tools
//
// It drives the MCP server's own tool handlers (mcp/server.ts `callTool`, as test/parallel/mcp.ts does) against the
// real-app fixture on raildev, on a copy of launchpad/ in a temp directory, and measures:
//
//   context   one cold start and one start from a saved template (VM create and boot lumped as "platform")
//   iterate   an edit saved on this machine -> followed into the sandbox -> live -> verified, for a source edit, a SQL
//             migration file, a dependency change and a Railway-file change
//   forks     railway_fork n -> n forks online -> railway_sweep (a command in each) -> verdicts back, for n = 1, 4, 12
//   tools     each MCP tool call's own latency on a warm sandbox, and how much of it is sandbox execs and API calls
//
// Every phase comes from timestamps the product writes when RLOCAL_TIMING_FILE is set (src/timing.ts: `mark`), on this
// machine and inside the sandbox, plus the events file `rlocal up` already writes there. Phases are marked "ours"
// (rlocal or Backboard can shorten it), "platform" (VM, stacker, orchestrator: fixed for this exercise) or "mixed".
//
// Serial by construction; holds the T3/raildev lock (/tmp/t3-harness.lock) for the whole run and releases only a lock
// it took. Destroys by id exactly the sandboxes and templates it created, and checks the fixture afterwards.
// Writes test/reports/bench-speed.json (rewritten after every scenario, so a run that dies leaves what it measured).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.env.T3_RECORD = "0";
// The workspace model, said explicitly in both switches (as test/bench/boards.ts does), before any module of the product is loaded.
Object.assign(process.env, { RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" });
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

const argv = process.argv.slice(2);
const option = (name: string, fallback: string): string => (argv.includes(name) ? (argv[argv.indexOf(name) + 1] ?? fallback) : fallback);
const QUICK = argv.includes("--quick");
const RUNS = Number(option("--runs", QUICK ? "1" : "3"));
const FORKS = option("--forks", QUICK ? "1" : "1,4,12").split(",").map(Number).filter(n => n > 0);
/** Runs of a fork round with more than four forks (each is minutes of the shared stacker). */
const BIG_RUNS = Number(option("--big-runs", "1"));
const ONLY = new Set(option("--only", QUICK ? "cold,tools,iterate,forks" : "cold,tools,iterate,forks,template").split(","));
/** `--report n12` writes test/reports/bench-speed-n12.json and leaves the main report alone (a partial run beside a full one). */
const REPORT_NAME = argv.includes("--report") ? `bench-speed-${option("--report", "extra").replace(/[^a-z0-9-]+/gi, "-")}.json` : "bench-speed.json";
const SLICE = ["web", "api"];
const LOCK = "/tmp/t3-harness.lock";

// ---- the lock: taken before anything else touches raildev ------------------------------------------------------

let lockHeld = false;
async function takeLock(): Promise<number> {
  const began = Date.now();
  for (;;) {
    try {
      mkdirSync(LOCK);
      lockHeld = true;
      return Date.now() - began;
    } catch {
      console.log(`      waiting for ${LOCK} (someone else's run holds it)`);
      await new Promise(resolve => setTimeout(resolve, 15_000));
    }
  }
}
function releaseLock(): void {
  if (!lockHeld) return;
  try {
    rmdirSync(LOCK);
  } catch {
    // Gone already.
  }
  lockHeld = false;
}
const lockWaitMs = await takeLock();

const { REPO, REPORTS, domainOf, fixture, httpsGetAsync, prepareCopy, recordOf, sleep, verifySourceRetried } = await import("../loops/lib.ts");
const { deleteTemplate, destroySandbox, listTemplates, liveSandboxes, mintToken } = await import("../../src/raildev.ts");
const { execIn, useTarget } = await import("../../src/sandbox.ts");
const { stopFollowing } = await import("../../src/watch.ts");
const { stackerFacts } = await import("../parallel/lib.ts");

const startedAt = new Date();
const RUN = `bench-${startedAt.toISOString().replace(/[-:.TZ]/g, "").slice(4, 14)}`;
const TMP = join(REPO, "test", ".tmp", "bench", RUN);
mkdirSync(TMP, { recursive: true });
const MARKS = join(TMP, "marks.jsonl");
writeFileSync(MARKS, "");
process.env.RLOCAL_TIMING_FILE = MARKS;

// ---- marks ---------------------------------------------------------------------------------------------------

interface Mark {
  ts: number;
  pid?: number;
  phase: string;
  [detail: string]: unknown;
}
type Owner = "ours" | "platform" | "mixed" | "harness";
interface Phase {
  phase: string;
  owner: Owner;
  ms: number;
}

function parseMarks(text: string): Mark[] {
  const marks: Mark[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as Mark;
      if (typeof parsed.ts === "number" && typeof parsed.phase === "string") marks.push(parsed);
    } catch {
      // A line cut short by a reader racing a writer.
    }
  }
  return marks;
}
const hostMarks = (since: number, until = Infinity): Mark[] => parseMarks(readFileSync(MARKS, "utf8")).filter(mark => mark.ts >= since && mark.ts <= until);

/** What a mark that ENDS a phase is called, and whose seconds they are. */
const NAMES: Array<[RegExp, string, Owner]> = [
  [/^job:start$/, "the tool's own checks, then a child rlocal process starts (node, strip-types, imports)", "ours"],
  [/^cli:start$/, "rlocal process starts (node, strip-types, imports)", "ours"],
  [/^cli:loaded$/, "evaluate the Railway file, plan", "ours"],
  [/^cli:target-ready$/, "aim the railway CLI at raildev (DNS check, `railway --version`)", "ours"],
  [/^changes:shipped-before$/, "changes document, before (git diff; one exec when a sandbox exists)", "ours"],
  [/^apply-lock:held$/, "take the apply lock", "ours"],
  [/^sandbox-up:start$/, "read the record", "ours"],
  [/^sandbox:alive-checked$/, "ask the platform whether the recorded sandbox still runs", "ours"],
  [/^volumes:resolved$/, "resolve the volumes to fork (GraphQL)", "ours"],
  [/^(create:request|create:answered|vm:running|vm:reachable|template:read|template:origin-written|docker:ready)$/, "PLATFORM: sandbox created, volumes forked and attached, VM booted, first exec answers (1 s poll in rlocal)", "platform"],
  [/^bringup:start$/, "write the record", "ours"],
  [/^sync:tool$/, "sync rlocal itself into the sandbox (tar over one or two blocking execs)", "ours"],
  [/^sync:project$/, "sync the project tree in (tar over one or two blocking execs)", "ours"],
  [/^environment:handed-over$/, "read the environment (GraphQL) and hand its snapshot over (one exec)", "ours"],
  [/^remote:exec-start$/, "assemble the remote command", "ours"],
  [/^exec:transport$/, "exec transport: `railway sandbox exec` connect, shell start, close (not split further)", "mixed"],
  [/^remote:shell$/, "exec session opens", "mixed"],
  [/^remote:deps-ready$/, "in sandbox: npm install for the Railway file's own imports (skipped when node_modules is newer)", "ours"],
  [/^up:process-start$/, "in sandbox: shell to node", "ours"],
  [/^up:start$/, "in sandbox: rlocal starts (node, strip-types, imports)", "ours"],
  [/^up:docker-plugins$/, "in sandbox: check Docker plugins (compose, buildx)", "ours"],
  [/^up:loaded$/, "in sandbox: evaluate, plan, read Docker state, image checks (load)", "ours"],
  [/^up:isolation-guard$/, "in sandbox: isolation guard", "ours"],
  [/^up:deployed-images-checked$/, "in sandbox: router and feed start early; images of the services that are not built are proven (pulled when absent)", "ours"],
  [/^up:builder-ready$/, "in sandbox: builder ready (railpack present or fetched)", "ours"],
  [/^ev:building:(.+)$/, "in sandbox: rebuild decision for $1 (fingerprint of what the build reads)", "ours"],
  [/^ev:built:(.+)$/, "in sandbox: build of $1 done (railpack + BuildKit; builds run side by side)", "ours"],
  [/^up:built$/, "in sandbox: builds settle", "ours"],
  [/^up:router-served$/, "in sandbox: render compose, wait for the router", "ours"],
  [/^up:wave-start:(.+)$/, "in sandbox: $1 wave: read containers (docker compose ps)", "ours"],
  [/^ev:pre-deploy-start:(.+)$/, "in sandbox: start the pre-deploy wave", "ours"],
  [/^ev:pre-deploy-end:(.+)$/, "in sandbox: pre-deploy command of $1 (compose run + the command; 300 ms poll)", "ours"],
  [/^ev:starting:(.+)$/, "in sandbox: compose pulls/creates/replaces the container of $1", "ours"],
  [/^ev:healthy:(.+)$/, "in sandbox: $1 starts and passes its healthcheck (Docker probe every 2 s; 500 ms in the start period)", "ours"],
  [/^ev:ready:(.+)$/, "in sandbox: $1 seen ready (300 ms poll; 1.5 s hold when it has no healthcheck)", "ours"],
  [/^up:wave-end:(.+)$/, "in sandbox: $1 wave settles (docker compose up exits; 300 ms poll)", "ours"],
  [/^up:state-saved$/, "in sandbox: cron containers, save state", "ours"],
  [/^up:images-pruned$/, "in sandbox: prune old images", "ours"],
  [/^up:applied$/, "in sandbox: summary", "ours"],
  [/^up:feed-published$/, "in sandbox: publish the state feed", "ours"],
  [/^up:exit$/, "in sandbox: rlocal exits", "ours"],
  [/^remote:exec-end$/, "exec closes", "mixed"],
  [/^preview:probed$/, "probe each public address for frame headers (blocking curl, 6 s cap each)", "ours"],
  [/^sandbox-up:end$/, "write the record", "ours"],
  [/^changes:shipped-after$/, "changes document, after (git diff + one exec)", "ours"],
  [/^follower:started$/, "start the follower", "ours"],
  [/^follower:stopped$/, "stop the follower", "ours"],
  [/^cli:exit$/, "rlocal exits", "ours"],
  [/^status:ready$/, "railway_status reports it (the agent's poll: 1.5 s loop inside a 15 s wait)", "ours"],
  [/^follow:change-seen$/, "file watcher sees the write (fs.watch)", "ours"],
  [/^follow:burst-settled$/, "debounce (250 ms quiet, 2 s cap)", "ours"],
  [/^follow:lock-held$/, "take the apply lock", "ours"],
  [/^follow:scanned$/, "scan the tree, diff against what was last sent", "ours"],
  [/^follow:exec-start$/, "classify, tar the changed files", "ours"],
  [/^follow:synced$/, "sync: exec connects, files extracted in the sandbox", "mixed"],
  [/^follow:exec-end$/, "exec closes", "mixed"],
  [/^follow:changes-shipped$/, "changes document shipped (a second exec, run beside the apply)", "ours"],
  [/^follow:status-written$/, "follower writes its status", "ours"],
  [/^fork:request$/, "fork requested (rlocal process up, labels taken, follower stopped)", "ours"],
  [/^fork:busy$/, "PLATFORM: one copy of a sandbox at a time: refused as busy, asked again after 1-3 s", "platform"],
  [/^fork:answered$/, "PLATFORM: sandboxCreate(sourceSandboxId) answered: disk and volumes copied", "platform"],
  [/^fork:running$/, "PLATFORM: fork boots to RUNNING with its domains (1 s poll in rlocal)", "platform"],
  [/^fork:reachable$/, "first exec answers in the fork (nproc)", "mixed"],
  [/^fork:up-end$/, "write the fork's result", "ours"],
  [/^save:record-written$/, "write the template's record onto the disk (one exec, sync)", "ours"],
  [/^save:request$/, "ask for the checkpoint", "ours"],
  [/^save:answered$/, "PLATFORM: sandboxCheckpointCreate (disk, then a fork per volume)", "platform"],
  [/^destroy:request$/, "ask", "ours"],
  [/^destroy:acknowledged$/, "sandboxDestroy acknowledged (one request per sandbox, one after the other)", "ours"],
  [/^live:seen$/, "new behaviour first seen on the public HTTPS address (150 ms poll)", "harness"],
  [/^verified$/, "verification (see the scenario)", "harness"],
];
function describe(phase: string): { label: string; owner: Owner } {
  for (const [pattern, label, owner] of NAMES) {
    const match = pattern.exec(phase);
    if (match) return { label: label.replace("$1", match[1] ?? ""), owner };
  }
  return { label: phase, owner: "ours" };
}
const NOISE = new Set(["exec", "gql", "vm:status"]);

/** Consecutive marks as phases, each named by the mark that ends it; neighbours with one name are added up. */
function segments(marks: Mark[], from: number): Phase[] {
  const phases: Phase[] = [];
  let at = from;
  for (const mark of marks) {
    if (NOISE.has(mark.phase)) continue;
    const { label, owner } = describe(mark.phase === "fork:request" && Number(mark.busy ?? 0) > 0 ? "fork:busy" : /^up:wave-(start|end)$/.test(mark.phase) ? `${mark.phase}:${String(mark.name ?? mark.wave)}` : mark.phase);
    const ms = Math.max(0, mark.ts - at);
    at = Math.max(at, mark.ts);
    const last = phases.at(-1);
    if (last && last.phase === label) last.ms += ms;
    else phases.push({ phase: label, owner, ms });
  }
  return phases;
}

// ---- inside the sandbox ------------------------------------------------------------------------------------------

interface Remote {
  marks: Mark[];
  events: Array<{ ts: string; stage: string; service?: string; key?: string; ms?: number; cached?: boolean; skipped?: boolean; unchanged?: boolean; run?: string }>;
}
let projectDir = "";
let facts: ReturnType<typeof fixture>;
const boxOf = (id: string) => ({ id, project: facts.projectId, environment: facts.environmentId, domains: {} });

/** The sandbox's own marks and the events of its last `up`. One exec, made outside every measured window. */
async function readRemote(id: string): Promise<Remote> {
  const ran = await execIn(projectDir, boxOf(id), `cat /work/.rlocal-timing.jsonl 2>/dev/null; echo @@EVENTS; cat /work/launchpad/.railway/local/events.ndjson 2>/dev/null`, { timeoutMs: 60_000 });
  const [marksText = "", eventsText = ""] = ran.output.split("@@EVENTS");
  const events: Remote["events"] = [];
  for (const line of eventsText.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Cut short.
    }
  }
  return { marks: parseMarks(marksText), events };
}

/**
 * The last `rlocal up` in a sandbox as phases, on the sandbox's own clock: its marks, with the per-service events
 * (building, built, pre-deploy, starting, healthy, ready) placed between them. `total` is first mark to last.
 */
function remoteWaterfall(remote: Remote): { phases: Phase[]; totalMs: number; services: Record<string, Record<string, number | boolean>> } {
  const lastUp = remote.marks.map(mark => mark.phase).lastIndexOf("up:start");
  if (lastUp < 0) return { phases: [], totalMs: 0, services: {} };
  let first = lastUp;
  while (first > 0 && remote.marks[first - 1]!.phase.startsWith("remote:")) first -= 1;
  const own = remote.marks.slice(first);
  const up = remote.marks[lastUp]!;
  // Never before the shell's own last mark: the two clocks' readings can cross by a few ms.
  const processStart: Mark = { ts: Math.max(up.ts - Number(up.sinceProcessStartMs ?? 0), ...remote.marks.slice(first, lastUp).map(mark => mark.ts)), phase: "up:process-start" };
  const fromEvents: Mark[] = [];
  const services: Record<string, Record<string, number | boolean>> = {};
  const lastRun = remote.events.filter(event => event.stage === "up-start").at(-1)?.run;
  for (const event of remote.events) {
    if (event.run !== lastRun || !event.service) continue;
    const ts = Date.parse(event.ts);
    if (!["building", "built", "pre-deploy-start", "pre-deploy-end", "starting", "healthy", "ready"].includes(event.stage)) continue;
    const entry = (services[event.service] ??= {});
    if (event.stage === "built") Object.assign(entry, { buildMs: event.ms ?? 0, rebuilt: event.skipped !== true, ...(event.cached ? { cached: true } : {}) });
    if (event.stage === "pre-deploy-end") entry.preDeployMs = event.ms ?? 0;
    if (event.stage === "healthy") entry.startToHealthyMs = event.ms ?? 0;
    if (event.stage === "ready") Object.assign(entry, { readyAfterStartOfWavesMs: event.ms ?? 0, ...(event.unchanged ? { unchanged: true } : {}) });
    // A service left as it was passes through its stages in one poll: not a phase.
    if (event.unchanged || (event.stage === "built" && event.skipped)) continue;
    if (["starting", "healthy", "ready"].includes(event.stage) && remote.events.some(other => other.run === lastRun && other.service === event.service && (other.stage === "ready" || other.stage === "starting") && other.unchanged)) continue;
    if (event.stage === "building" && remote.events.some(other => other.run === lastRun && other.service === event.service && other.stage === "built" && other.skipped)) continue;
    fromEvents.push({ ts, phase: `ev:${event.stage}:${event.service}` });
  }
  // An event and the mark that follows it often carry the same millisecond: the event first.
  const all = [...fromEvents.map(mark => ({ mark, rank: 0 })), ...[...own.filter(mark => mark.ts < processStart.ts), processStart, ...own.filter(mark => mark.ts >= processStart.ts)].map((mark, index) => ({ mark, rank: 1 + index }))].sort((a, b) => a.mark.ts - b.mark.ts || a.rank - b.rank).map(entry => entry.mark);
  const begin = all[0]!.ts;
  return { phases: segments(all.slice(1), begin), totalMs: all.at(-1)!.ts - begin, services };
}

/** Host phases with the remote `up` put where the exec was: what the exec took beyond the remote's own time is transport. */
function splice(host: Phase[], execLabel: string, remote: { phases: Phase[]; totalMs: number }): Phase[] {
  const out: Phase[] = [];
  for (const phase of host) {
    if (phase.phase !== execLabel || remote.phases.length === 0) {
      out.push(phase);
      continue;
    }
    const transport = describe("exec:transport");
    out.push({ phase: transport.label, owner: transport.owner, ms: Math.max(0, phase.ms - remote.totalMs) }, ...remote.phases);
  }
  return out;
}

// ---- the report ----------------------------------------------------------------------------------------------------

interface RunResult {
  totalMs: number;
  phases: Phase[];
  [extra: string]: unknown;
}
const scenarios: Record<string, { what: string; runs: RunResult[] }> = {};
const tools: Record<string, Array<Record<string, unknown>>> = {};
const notes: Record<string, unknown> = {};
const created = new Set<string>();
const templates = new Set<string>();
let liveBefore: string[] = [];
let templatesBefore: string[] = [];
let cleanupResult: Record<string, unknown> = {};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : Math.round((sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);
};
function summarise(runs: RunResult[]): { totalMs: number; minMs: number; maxMs: number; ours: number; platform: number; mixed: number; harness: number; phases: Array<Phase & { minMs: number; maxMs: number; runs: number }> } {
  const longest = [...runs].sort((a, b) => b.phases.length - a.phases.length)[0];
  const order = longest ? longest.phases.map(phase => phase.phase) : [];
  for (const run of runs) for (const phase of run.phases) if (!order.includes(phase.phase)) order.push(phase.phase);
  const phases = order.map(name => {
    // A name that comes twice in one run is one phase there; a run without it does not count.
    const values = runs.map(run => run.phases.filter(phase => phase.phase === name)).filter(found => found.length).map(found => found.reduce((sum, phase) => sum + phase.ms, 0));
    const owner = runs.flatMap(run => run.phases).find(phase => phase.phase === name)!.owner;
    return { phase: name, owner, ms: median(values), minMs: Math.min(...values), maxMs: Math.max(...values), runs: values.length };
  });
  const by = (owner: Owner) => phases.filter(phase => phase.owner === owner).reduce((sum, phase) => sum + phase.ms, 0);
  const totals = runs.map(run => run.totalMs);
  return { totalMs: median(totals), minMs: Math.min(...totals), maxMs: Math.max(...totals), ours: by("ours"), platform: by("platform"), mixed: by("mixed"), harness: by("harness"), phases };
}
function add(name: string, what: string, run: RunResult): void {
  (scenarios[name] ??= { what, runs: [] }).runs.push(run);
  const top = [...run.phases].sort((a, b) => b.ms - a.ms).slice(0, 3).map(phase => `${phase.phase.slice(0, 60)} ${phase.ms}`).join(" | ");
  console.log(`DONE  ${name.padEnd(34)} ${String(run.totalMs).padStart(7)} ms   ${top}`);
  writeReport("running");
}
function writeReport(result: string, crashed?: string): void {
  mkdirSync(REPORTS, { recursive: true });
  const body = {
    suite: "bench-speed",
    run: RUN,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    result,
    ...(crashed ? { crashed: crashed.slice(0, 800) } : {}),
    target: "raildev sandbox in the real app's production fixture environment (test/fixtures/raildev-launchpad-app.json); MCP tool handlers called directly, no model",
    config: { runs: RUNS, forks: FORKS, bigRuns: BIG_RUNS, only: [...ONLY], slice: SLICE, lockWaitMs },
    owners: { ours: "rlocal (this repository, mcp/ included) or Backboard can shorten it", platform: "VM, stacker, orchestrator: fixed for this exercise", mixed: "the railway CLI's exec session through Backboard to the VM: partly ours", harness: "this benchmark's own polling" },
    scenarios: Object.fromEntries(Object.entries(scenarios).map(([name, entry]) => [name, { what: entry.what, median: summarise(entry.runs), runs: entry.runs }])),
    tools: Object.fromEntries(Object.entries(tools).map(([name, calls]) => [name, { medianMs: median(calls.map(call => Number(call.ms))), minMs: Math.min(...calls.map(call => Number(call.ms))), maxMs: Math.max(...calls.map(call => Number(call.ms))), medianExecMs: median(calls.map(call => Number(call.execMs))), medianExecs: median(calls.map(call => Number(call.execs))), medianGqlMs: median(calls.map(call => Number(call.gqlMs))), medianChildProcessMs: median(calls.map(call => Number(call.cliMs))), calls }])),
    notes,
    sandboxes: [...created],
    templates: [...templates],
    cleanup: cleanupResult,
  };
  writeFileSync(join(REPORTS, REPORT_NAME), `${JSON.stringify(body, null, 2)}\n`);
}
function printTables(): void {
  for (const [name, entry] of Object.entries(scenarios)) {
    const sum = summarise(entry.runs);
    console.log(`\n== ${name}: ${entry.what}`);
    console.log(`   total: median ${sum.totalMs} ms (min ${sum.minMs}, max ${sum.maxMs}, n=${entry.runs.length}); ours ${sum.ours}, platform ${sum.platform}, mixed ${sum.mixed}, harness ${sum.harness}`);
    console.log(`   ${"median".padStart(7)} ${"min".padStart(7)} ${"max".padStart(7)}  owner     phase`);
    for (const phase of sum.phases) console.log(`   ${String(phase.ms).padStart(7)} ${String(phase.minMs).padStart(7)} ${String(phase.maxMs).padStart(7)}  ${phase.owner.padEnd(8)}  ${phase.phase}`);
  }
  console.log(`\n== MCP tool calls on a warm sandbox (ms; execs = sandbox exec sessions made by the call)`);
  console.log(`   ${"median".padStart(7)} ${"min".padStart(7)} ${"max".padStart(7)} ${"execs".padStart(5)} ${"exec ms".padStart(8)} ${"gql ms".padStart(7)} ${"child".padStart(7)}  tool`);
  for (const [name, calls] of Object.entries(tools)) {
    const ms = calls.map(call => Number(call.ms));
    console.log(`   ${String(median(ms)).padStart(7)} ${String(Math.min(...ms)).padStart(7)} ${String(Math.max(...ms)).padStart(7)} ${String(median(calls.map(call => Number(call.execs)))).padStart(5)} ${String(median(calls.map(call => Number(call.execMs)))).padStart(8)} ${String(median(calls.map(call => Number(call.gqlMs)))).padStart(7)} ${String(median(calls.map(call => Number(call.cliMs)))).padStart(7)}  ${name}`);
  }
}

// ---- the MCP server, called directly -----------------------------------------------------------------------------------

type Result = { content: Array<{ text: string }>; structuredContent?: any; isError?: boolean };
let call: (name: string, input?: Record<string, unknown>) => Promise<Result>;
const words = (result: Result): string => result.content[0]?.text ?? "";
const headline = (result: Result): string => words(result).split("\n")[0]!.slice(0, 200);

function track(): void {
  const now = recordOf(projectDir);
  for (const id of [now?.id, ...(now?.forks ?? []).map(fork => fork.id)]) if (id) created.add(id);
}

/** One tool call, timed, with what it spent in sandbox execs, API requests and child rlocal processes (from the marks it left). */
async function timed(tool: string, input: Record<string, unknown>, as = tool): Promise<{ result: Result; ms: number; began: number; ended: number }> {
  const began = Date.now();
  const result = await call(tool, input);
  const ended = Date.now();
  await sleep(30);
  const marks = hostMarks(began, ended + 20);
  const execs = marks.filter(mark => mark.phase === "exec");
  const gqls = marks.filter(mark => mark.phase === "gql");
  const clis = marks.filter(mark => mark.phase === "cli:exit");
  const cliMs = clis.reduce((sum, exit) => sum + (exit.ts - (marks.find(mark => mark.pid === exit.pid && mark.phase === "cli:start")?.ts ?? exit.ts)), 0);
  (tools[as] ??= []).push({ ms: ended - began, execs: execs.length, execMs: execs.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0), blockingExecMs: execs.filter(mark => mark.how === "blocking").reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0), gqls: gqls.length, gqlMs: gqls.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0), cliMs, isError: result.isError === true, says: headline(result) });
  track();
  return { result, ms: ended - began, began, ended };
}

/** How an agent waits: railway_status with wait_seconds, again and again. Returns when `done`, with when that was. */
async function statusUntil(what: string, minutes: number, input: Record<string, unknown>, done: (result: Result) => boolean): Promise<{ result: Result; at: number; calls: number }> {
  const began = Date.now();
  for (let calls = 1; ; calls += 1) {
    const result = await call("railway_status", { ...input, wait_seconds: 15 });
    track();
    if (done(result)) return { result, at: Date.now(), calls };
    if (Date.now() - began > minutes * 60_000) throw new Error(`${what} did not happen in ${minutes} min; last status: ${words(result).slice(0, 500)}`);
    if (result.isError) await sleep(5000);
  }
}
const READY = (result: Result): boolean => /^[^\n]*: (READY|FAILED)\b/.test(words(result));
const isReady = (result: Result): boolean => /^[^\n]*: READY\b/.test(words(result));

async function publicOk(): Promise<{ ms: number; ok: boolean; detail: string }> {
  const began = Date.now();
  const saved = recordOf(projectDir);
  const [api, web] = await Promise.all([httpsGetAsync(`https://${domainOf(saved, "api")}/health`, 20), httpsGetAsync(`https://${domainOf(saved, "web")}/health`, 20)]);
  return { ms: Date.now() - began, ok: api.status === 200 && web.status === 200, detail: `api ${api.status}, web ${web.status}` };
}

// ---- context: a cold start, a start from a template ---------------------------------------------------------------------

async function bringUp(name: string, what: string, input: Record<string, unknown>): Promise<boolean> {
  const t0 = Date.now();
  const started = await call("railway_up", input);
  const returned = Date.now();
  if (started.isError) throw new Error(`railway_up refused: ${words(started).slice(0, 400)}`);
  const settled = await statusUntil(`${name}: READY`, 30, {}, READY);
  track();
  const seen = await publicOk();
  await sleep(300);
  const marks = hostMarks(t0);
  const cli = marks.find(mark => mark.phase === "cli:start" && mark.command === "sandbox up");
  const mine = marks.filter(mark => mark.pid === cli?.pid);
  const exit = mine.find(mark => mark.phase === "cli:exit");
  const id = recordOf(projectDir)?.id ?? "";
  const remote = remoteWaterfall(await readRemote(id));
  const host = segments(mine.map(mark => (mark.phase === "cli:start" ? { ...mark, phase: "job:start" } : mark)), t0);
  const phases = splice(host, describe("remote:exec-end").label, remote);
  const ready = describe("status:ready");
  phases.push({ phase: ready.label, owner: ready.owner, ms: Math.max(0, settled.at - (exit?.ts ?? settled.at)) });
  phases.push({ phase: "verification: GET /health on the api and web HTTPS addresses, from this machine", owner: "harness", ms: seen.ms });
  const vm = marks.filter(mark => mark.phase === "vm:status").map(mark => ({ status: mark.status, afterRequestMs: mark.ts - (mine.find(entry => entry.phase === "create:request")?.ts ?? mark.ts), polls: mark.polls }));
  add(name, what, { totalMs: settled.at - t0 + seen.ms, phases, toolCallMs: returned - t0, ready: isReady(settled.result), verified: seen.ok, verification: seen.detail, statusCalls: settled.calls, cliExitAfterMs: (exit?.ts ?? 0) - t0, services: remote.services, vmStatuses: vm, says: headline(settled.result) });
  return isReady(settled.result);
}

// ---- iterate: an edit saved here, followed into the sandbox ----------------------------------------------------------------

const followFile = () => join(projectDir, ".railway", "local", "follow.sandbox-raildev.json");
const followStatus = (): any => {
  try {
    return JSON.parse(readFileSync(followFile(), "utf8"));
  } catch {
    return undefined;
  }
};
async function followerIdle(minutes = 5): Promise<void> {
  const until = Date.now() + minutes * 60_000;
  let quietSince = 0;
  while (Date.now() < until) {
    const status = followStatus();
    if (status?.state === "watching") {
      quietSince ||= Date.now();
      if (Date.now() - quietSince > 1500) return;
    } else quietSince = 0;
    await sleep(200);
  }
  throw new Error(`the follower is not watching (state ${followStatus()?.state ?? "no status file"})`);
}

const nonce = () => `b${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
function setHealthNonce(value: string): string {
  const file = join(projectDir, "apps", "api", "src", "index.ts");
  const source = readFileSync(file, "utf8");
  const next = /bench: "[^"]*"/.test(source) ? source.replace(/bench: "[^"]*"/, `bench: "${value}"`) : source.replace("return json({ ok, ...checks, replica }", `return json({ ok, ...checks, replica, bench: "${value}" }`);
  if (next === source) throw new Error("launchpad's api no longer has the health() this benchmark edits");
  writeFileSync(file, next);
  return "apps/api/src/index.ts";
}

interface Edit {
  name: string;
  what: string;
  /** Writes the change; returns the paths written and what proves it. */
  make(run: number): { files: string[]; liveNonce?: string; verify: () => Promise<{ ok: boolean; detail: string }> };
}
const runIn = async (service: string, command: string): Promise<Result> => call("railway_run", { service, command });
const EDITS: Edit[] = [
  {
    name: "iterate-source",
    what: "one line of the api's source (the /health body) -> live on the public address -> verified",
    make() {
      const value = nonce();
      return { files: [setHealthNonce(value)], liveNonce: value, verify: async () => ({ ok: true, detail: "the new /health body was read from the public HTTPS address" }) };
    },
  },
  {
    name: "iterate-migration",
    what: "a new numbered SQL migration file in apps/api/migrations -> applied by the pre-deploy command -> verified with psql (railway_run in db)",
    make(run) {
      const table = `bench_${nonce()}`;
      const version = 901 + run;
      const file = join("apps", "api", "migrations", `${String(version).padStart(3, "0")}_${table}.sql`);
      writeFileSync(join(projectDir, file), `create table ${table} (id integer primary key, note text);\ninsert into ${table} values (1, 'bench');\n`);
      return {
        files: [file],
        verify: async () => {
          const ran = await runIn("db", `psql -U postgres -d railway -X -Atc "select count(*) from ${table}"`);
          return { ok: /\n1\s*$/.test(words(ran)), detail: words(ran).replace(/\s+/g, " ").slice(0, 160) };
        },
      };
    },
  },
  {
    name: "iterate-dependency",
    what: "a dependency added to (or changed in) the api's package.json, with one line of source -> rebuilt with the install -> live -> verified (import it in the api container)",
    make(run) {
      const version = ["1.3.0", "1.2.0", "1.1.3"][run % 3]!;
      const file = join(projectDir, "apps", "api", "package.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      manifest.dependencies = { ...(manifest.dependencies ?? {}), "left-pad": version };
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      const value = nonce();
      return {
        files: ["apps/api/package.json", setHealthNonce(value)],
        liveNonce: value,
        verify: async () => {
          const ran = await runIn("api", `bun -e "console.log(require('left-pad/package.json').version)"`);
          return { ok: words(ran).includes(version), detail: words(ran).replace(/\s+/g, " ").slice(0, 200) };
        },
      };
    },
  },
  {
    name: "iterate-railway-file",
    what: "a variable added to (or changed on) the api in .railway/railway.ts -> new deployment, no build -> verified (printenv in the api container)",
    make() {
      const value = nonce();
      const file = join(projectDir, ".railway", "railway.ts");
      const source = readFileSync(file, "utf8");
      const next = /BENCH_FLAG: "[^"]*"/.test(source) ? source.replace(/BENCH_FLAG: "[^"]*"/, `BENCH_FLAG: "${value}"`) : source.replace("      ...data,\n      ...storage,\n", `      ...data,\n      ...storage,\n      BENCH_FLAG: "${value}",\n`);
      if (next === source) throw new Error("launchpad's Railway file no longer has the api env block this benchmark edits");
      writeFileSync(file, next);
      return {
        files: [".railway/railway.ts"],
        verify: async () => {
          const ran = await runIn("api", "printenv BENCH_FLAG");
          return { ok: words(ran).includes(value), detail: words(ran).replace(/\s+/g, " ").slice(0, 160) };
        },
      };
    },
  },
];

async function iterate(edit: Edit, run: number): Promise<void> {
  await followerIdle();
  const base = recordOf(projectDir)!;
  const before = followStatus();
  const url = `https://${domainOf(base, "api")}/health`;
  const t0 = Date.now();
  const made = edit.make(run);
  const written = Date.now();
  // The public address, asked as fast as it answers, from the moment of the write.
  let liveAt: number | undefined;
  let polling = Boolean(made.liveNonce);
  const poller = (async () => {
    while (polling) {
      const got = await httpsGetAsync(url, 5);
      if (got.status === 200 && got.body.includes(made.liveNonce!)) {
        liveAt = Date.now();
        return;
      }
      await sleep(150);
    }
  })();
  // The follower's own record of the apply.
  const deadline = Date.now() + 12 * 60_000;
  let status = followStatus();
  while (!(status?.state === "watching" && status.applies > (before?.applies ?? 0) && Date.parse(status.last?.at ?? "") >= t0)) {
    if (Date.now() > deadline) throw new Error(`${edit.name}: the follower did not apply the edit in 12 min (state ${status?.state}, applies ${status?.applies})`);
    await sleep(100);
    status = followStatus();
  }
  const statusAt = Date.parse(status.last.at);
  const liveDeadline = Date.now() + 60_000;
  while (made.liveNonce && liveAt === undefined && Date.now() < liveDeadline) await sleep(100);
  polling = false;
  await poller;
  const verifyBegan = Date.now();
  const verdict = await made.verify();
  const verifyMs = Date.now() - verifyBegan;
  await sleep(200);
  const marks = hostMarks(t0).filter(mark => mark.phase.startsWith("follow:"));
  const remote = status.last?.applied || /live in|nothing to replace/.test(status.last?.summary ?? "") || status.last?.ok ? remoteWaterfall(await readRemote(base.id)) : { phases: [], totalMs: 0, services: {} };
  // The remote run belongs to this edit only if it began after the write (sandbox clock is not this one's: compare durations instead).
  const synced = marks.find(mark => mark.phase === "follow:synced");
  const execEnd = marks.find(mark => mark.phase === "follow:exec-end");
  const usable = synced && execEnd && remote.totalMs > 0 && remote.totalMs <= execEnd.ts - synced.ts + 500;
  const host = segments([...marks.filter(mark => mark.ts <= statusAt + 50), { ts: Math.max(statusAt, marks.at(-1)?.ts ?? statusAt), phase: "follow:status-written" }], t0);
  let phases = usable ? splice(host, describe("follow:exec-end").label, remote) : host;
  const appliedMs = statusAt - t0;
  const liveMs = liveAt === undefined ? undefined : liveAt - t0;
  if (liveMs !== undefined && liveMs > appliedMs) phases = [...phases, { phase: describe("live:seen").label, owner: "harness", ms: liveMs - appliedMs }];
  phases.push({ phase: `verification: ${made.liveNonce && edit.name === "iterate-source" ? "none beyond the public read" : "one railway_run in the container"}`, owner: "harness", ms: edit.name === "iterate-source" ? 0 : verifyMs });
  const total = Math.max(appliedMs, liveMs ?? 0) + (edit.name === "iterate-source" ? 0 : verifyMs);
  add(edit.name, edit.what, {
    totalMs: total,
    phases,
    editWriteMs: written - t0,
    appliedMs,
    ...(liveMs === undefined ? {} : { liveOnPublicAddressMs: liveMs, liveBeforeFollowerDoneMs: appliedMs - liveMs }),
    verifyMs,
    ok: status.last?.ok === true && verdict.ok && (!made.liveNonce || liveAt !== undefined),
    verification: verdict.detail,
    files: made.files,
    follower: { ok: status.last?.ok, ms: status.last?.ms, what: status.last?.what, applied: status.last?.applied, summary: status.last?.summary, sync: status.last?.sync, ...(status.last?.error ? { error: String(status.last.error).slice(0, 300) } : {}) },
    services: remote.services,
    remoteTotalMs: remote.totalMs,
  });
}

// ---- forks: railway_fork n, railway_sweep, verdicts ---------------------------------------------------------------------

const PENDING = join(REPO, "launchpad", "apps", "api", "migrations", "pending");
const ORDER = ["05", "07", "10", "11", "12", "06", "01", "03", "02", "08", "04", "09"];
const ALL = readdirSync(PENDING).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name)).sort().map(name => name.replace(/\.sql$/, ""));
const MEASURE = `psql -U postgres -d railway -X -Atc "select 'users ' || count(*) from users union all select 'posts ' || count(*) from posts"`;

async function goneAll(ids: string[], minutes = 14): Promise<{ ms: number; left: string[] }> {
  const began = Date.now();
  let left = ids;
  let resendAt = Date.now() + 180_000;
  while (left.length && Date.now() - began < minutes * 60_000) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(sandbox => sandbox.id)), () => undefined);
    if (live) left = left.filter(id => live.has(id));
    if (!left.length) break;
    if (Date.now() > resendAt) {
      // A destroy that landed while the platform was away is lost: ask again, as the other harnesses do.
      for (const id of left) await destroySandbox(id, facts.environmentId).catch(() => {});
      resendAt = Date.now() + 180_000;
    }
    await sleep(1000);
  }
  return { ms: Date.now() - began, left };
}

async function forkRound(n: number, run: number): Promise<void> {
  const base = recordOf(projectDir)!;
  const capacity = await stackerFacts();
  const baseGb = base.requested?.memoryGB ?? 8;
  // What railway_fork picks by itself: the base's size up to four forks, small beyond. Small when the host could not hold that.
  // Small forks by the rule test/parallel/mcp.ts uses (a 2 GB fork costs its host about 1 GB: tracker O1), with 8 GB left for others; larger ones by their whole size.
  const fits = (gb: number) => !capacity.ok || (gb <= 2 ? capacity.memAvailableMB - (n + 1) * 1024 >= 8192 : capacity.memAvailableMB >= n * gb * 1024 + 6144);
  const size = n <= 4 && !fits(baseGb) ? "small" : undefined;
  const sizeUsed = size ? "small (the host had no room for the base's size)" : n > 4 ? "small (the tool's default above four)" : `the base's (${baseGb} GB)`;
  if (!fits(size || n > 4 ? 2 : baseGb)) {
    notes[`forks-${n}-skipped-run-${run}`] = `the stacker had ${capacity.memAvailableMB} MB available: not enough for ${n} more sandboxes with room left for others`;
    console.log(`SKIP  forks n=${n}: stacker has ${capacity.memAvailableMB} MB available`);
    return;
  }
  const stem = `r${run}n${n}`;
  const t0 = Date.now();
  const asked = await timed("railway_fork", { count: n, label: stem, ...(size ? { size } : {}) }, `railway_fork (count=${n})`);
  if (asked.result.isError) throw new Error(`railway_fork refused: ${words(asked.result).slice(0, 400)}`);
  const mine = (label: string) => label === stem || label.startsWith(`${stem}-`);
  const settled = await statusUntil(`forks n=${n}: all up`, 30, {}, result => {
    const listed: Array<{ label: string; state: string }> = (result.structuredContent?.forks ?? []).filter((fork: any) => mine(fork.label));
    return !/^FORKS: /m.test(words(result)) && listed.length >= n && listed.every(fork => fork.state === "ready" || fork.state === "failed");
  });
  track();
  const forks = (recordOf(projectDir)?.forks ?? []).filter(fork => mine(fork.label));
  const listed: Array<{ label: string; state: string }> = (settled.result.structuredContent?.forks ?? []).filter((fork: any) => mine(fork.label));
  const up = listed.filter(fork => fork.state === "ready").length;
  // Each fork answers on its own HTTPS address.
  const verifyBegan = Date.now();
  const answers = await Promise.all(forks.map(fork => httpsGetAsync(`https://${domainOf(fork as never, "api")}/health`, 20)));
  const verifyMs = Date.now() - verifyBegan;
  await sleep(300);
  const marks = hostMarks(t0);
  const cli = marks.find(mark => mark.phase === "cli:start" && mark.command === "sandbox fork");
  const job = marks.filter(mark => mark.pid === cli?.pid);
  const jobExit = job.find(mark => mark.phase === "cli:exit");
  const remotes = await Promise.all(forks.map(fork => readRemote(fork.id).then(remoteWaterfall, () => ({ phases: [], totalMs: 0, services: {} }))));
  const jobHead = job.filter(mark => ["cli:start", "cli:loaded", "cli:target-ready", "follower:stopped"].includes(mark.phase)).map(mark => (mark.phase === "cli:start" ? { ...mark, phase: "job:start" } : mark));
  const perFork = forks.map((fork, index) => {
    const own = job.filter(mark => mark.label === fork.label || mark.box === fork.id);
    const host = segments([...jobHead, ...own].sort((a, b) => a.ts - b.ts), t0);
    const phases = splice(host, describe("remote:exec-end").label, remotes[index]!);
    const end = own.find(mark => mark.phase === "fork:up-end");
    return { label: fork.label, id: fork.id, upAfterMs: (end?.ts ?? 0) - t0, answeredAfterMs: (own.find(mark => mark.phase === "fork:answered")?.ts ?? 0) - t0, runningAfterMs: (own.find(mark => mark.phase === "fork:running")?.ts ?? 0) - t0, busyRefusals: own.filter(mark => mark.phase === "fork:request").length - 1, phases, services: remotes[index]!.services };
  });
  // The fork job is one process: a blocking exec in it holds every other fork up.
  const blocking = job.filter(mark => mark.phase === "exec" && mark.how === "blocking");
  const jobWall = (jobExit?.ts ?? Date.now()) - (cli?.ts ?? t0);
  const last = [...perFork].sort((a, b) => b.upAfterMs - a.upAfterMs)[0];
  const ready = describe("status:ready");
  const lastUp = last?.upAfterMs ?? 0;
  const forkPhases: Phase[] = [...(last?.phases ?? []), { phase: ready.label, owner: ready.owner, ms: Math.max(0, settled.at - t0 - lastUp) }, { phase: "verification: GET /health on every fork's own HTTPS address, at once", owner: "harness", ms: verifyMs }];
  add(`forks-${n}-online`, `railway_fork count=${n} -> all ${n} online (slice up in each) -> railway_status says so -> each answers on its own address. Phases are those of the LAST fork to come up; perFork has every fork.`, {
    totalMs: settled.at - t0 + verifyMs,
    phases: forkPhases,
    n,
    size: sizeUsed,
    up,
    verified: answers.filter(answer => answer.status === 200).length,
    statusCalls: settled.calls,
    toolCallMs: asked.ms,
    serial: {
      note: "answeredAfterMs in request order shows the platform's one-copy-at-a-time queue; blockingExec is time the single fork job could do nothing else (spawnSync in src/sandbox.ts upload/handOverEnvironment)",
      answeredAfterMs: perFork.map(fork => fork.answeredAfterMs).sort((a, b) => a - b),
      runningAfterMs: perFork.map(fork => fork.runningAfterMs).sort((a, b) => a - b),
      upAfterMs: perFork.map(fork => fork.upAfterMs).sort((a, b) => a - b),
      busyRefusals: perFork.reduce((sum, fork) => sum + Math.max(0, fork.busyRefusals), 0),
      blockingExecs: blocking.length,
      blockingExecMs: blocking.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0),
      forkJobWallMs: jobWall,
    },
    medianPerForkPhases: summarise(perFork.map(fork => ({ totalMs: fork.upAfterMs, phases: fork.phases }))).phases.map(phase => ({ phase: phase.phase, owner: phase.owner, ms: phase.ms, minMs: phase.minMs, maxMs: phase.maxMs })),
    perFork,
    stackerBefore: { memAvailableMB: capacity.memAvailableMB, vms: capacity.vms, load1: capacity.load1 },
  });

  // ---- the sweep: one candidate per fork, with a measurement ----
  if (up === n) {
    const candidates = ORDER.map(prefix => ALL.find(name => name.startsWith(`sweep-${prefix}-`))!).slice(0, n);
    const swept = await timed("railway_sweep", { service: "api", candidates, command: "bun run migrations/pending/sweep-measure.ts {candidate}", measure: MEASURE, measure_service: "db" }, `railway_sweep (n=${n})`);
    await sleep(200);
    const execs = hostMarks(swept.began, swept.ended + 50).filter(mark => mark.phase === "exec");
    const rows: Array<{ fork: string; candidate: string; verdict: string; ms?: number }> = swept.result.structuredContent?.sweep?.rows ?? [];
    const inBase = execs.filter(mark => mark.box === base.id);
    const inForks = execs.filter(mark => mark.box !== base.id);
    const perBox = forks.map(fork => execs.filter(mark => mark.box === fork.id).reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0));
    const baseMs = inBase.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0);
    const forksWall = Math.max(0, ...perBox);
    add(`forks-${n}-sweep`, `railway_sweep on ${n} ready fork(s): the measurement in the base, then in each fork at once the candidate's command and the measurement; verdicts back in one answer`, {
      totalMs: swept.ms,
      phases: [
        { phase: `base: reference measurement and what is running there (${inBase.length} exec session(s), one after the other, before any fork is touched)`, owner: "ours", ms: baseMs },
        { phase: `forks, at once: per fork the container lookup, the command, the measurement (slowest fork; ${n ? Math.round(inForks.length / n) : 0} exec sessions each)`, owner: "ours", ms: forksWall },
        { phase: "the rest: reading records, the final snapshot (docker ps in the base and every fork), composing the answer", owner: "ours", ms: Math.max(0, swept.ms - baseMs - forksWall) },
      ],
      n,
      verdicts: rows.map(row => `${row.candidate.slice(6, 8)}@${row.fork}:${row.verdict}`),
      commandMsPerFork: rows.map(row => row.ms ?? 0),
      execSessions: execs.length,
      execMsSummed: execs.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0),
      isError: swept.result.isError === true,
      says: headline(swept.result),
    });
  }

  // ---- back to the base alone: each fork deleted with the tool, then watched until the platform has let it go ----
  const downBegan = Date.now();
  for (const fork of forks) await timed("railway_down", { fork: fork.label }, "railway_down (fork=<label>)");
  const asksMs = Date.now() - downBegan;
  const gone = await goneAll(forks.map(fork => fork.id));
  add(`forks-${n}-teardown`, `railway_down fork=<label> for each of ${n} fork(s), one call after the other, then until the platform lists none of them`, {
    totalMs: asksMs + gone.ms,
    phases: [
      { phase: `${n} railway_down fork=<label> call(s), serial (each spawns rlocal sandbox destroy --box)`, owner: "ours", ms: asksMs },
      { phase: "PLATFORM: the sandboxes leave the live list (1 s poll here)", owner: "platform", ms: gone.ms },
    ],
    n,
    left: gone.left,
  });
}

// ---- cleanup --------------------------------------------------------------------------------------------------------

let cleaned = false;
async function cleanup(): Promise<void> {
  if (cleaned) return;
  cleaned = true;
  console.log("\n      cleaning up");
  try {
    track();
    const mcp = projectDir ? join(projectDir, ".railway", "local", "mcp") : "";
    if (mcp && existsSync(mcp)) {
      for (const name of readdirSync(mcp).filter(name => /^sandbox-.*\.json$/.test(name))) {
        try {
          process.kill(-JSON.parse(readFileSync(join(mcp, name), "utf8")).pid, "SIGTERM");
        } catch {
          // Finished already.
        }
      }
    }
    if (projectDir) {
      try {
        stopFollowing(join(projectDir, ".railway", "local"), { target: "raildev" } as never);
      } catch {
        // No follower.
      }
    }
    // A fork whose request got no answer: live, made from one of ours, and not in the record.
    const live = await liveSandboxes(facts.environmentId).catch(() => []);
    const room = await (await import("../../src/raildev.ts")).sandboxRoom(facts.environmentId).catch(() => ({ live: [] as Array<{ id: string; sourceSandboxId: string | null }> }));
    for (const sandbox of room.live) if (sandbox.sourceSandboxId && created.has(sandbox.sourceSandboxId) && !liveBefore.includes(sandbox.id)) created.add(sandbox.id);
    const mine = [...created].filter(id => !liveBefore.includes(id));
    const began = Date.now();
    for (const id of mine.filter(id => live.some(sandbox => sandbox.id === id))) await destroySandbox(id, facts.environmentId).catch(() => {});
    const gone = await goneAll(mine);
    const deleted: string[] = [];
    for (const name of templates) if (await deleteTemplate(facts.environmentId, name).catch(() => false)) deleted.push(name);
    const liveAfter = (await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id).sort();
    const templatesAfter = (await listTemplates(facts.environmentId)).map(entry => entry.name).sort();
    const source = await verifySourceRetried();
    cleanupResult = {
      sandboxesCreated: mine.length,
      destroyedInMs: Date.now() - began,
      stillLive: gone.left,
      templatesDeleted: deleted,
      liveSandboxesBefore: liveBefore,
      liveSandboxesAfter: liveAfter,
      templatesBefore,
      templatesAfter,
      environmentAsBefore: JSON.stringify(liveAfter) === JSON.stringify([...liveBefore].sort()) && JSON.stringify(templatesAfter) === JSON.stringify([...templatesBefore].sort()),
      fixtureUnchanged: source.ok,
      fixture: source.detail,
    };
    console.log(`      ${mine.length} sandbox(es) destroyed${gone.left.length ? `, STILL LIVE: ${gone.left.join(", ")}` : ""}; templates deleted: ${deleted.join(", ") || "none"}; environment as before: ${cleanupResult.environmentAsBefore}; fixture unchanged: ${source.ok} (${source.detail})`);
    if (projectDir && !argv.includes("--keep-tree")) rmSync(join(projectDir, ".."), { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    cleanupResult = { ...cleanupResult, error: String(error instanceof Error ? error.message : error).slice(0, 400) };
    console.log(`      cleanup failed: ${cleanupResult.error}`);
  }
}

// ---- the run --------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const mintBegan = Date.now();
  const token = await mintToken();
  notes.tokenMintMs = Date.now() - mintBegan;
  notes.tokenMint = "`raildev token`, once per MCP server process (and once per rlocal process that is not handed RLOCAL_RAILDEV_TOKEN); not part of any scenario below";
  process.env.RLOCAL_RAILDEV_TOKEN = token;
  await useTarget("raildev");
  facts = fixture();
  begun = true;
  liveBefore = (await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id);
  templatesBefore = (await listTemplates(facts.environmentId)).map(entry => entry.name);
  const before = await verifySourceRetried();
  if (!before.ok) throw new Error(`the fixture is not as recorded before anything was done: ${before.detail}`);
  notes.fixtureBefore = before.detail;
  const copy = prepareCopy("bench-speed");
  projectDir = copy.project;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_CWD: projectDir, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "120", RAILWAY_MCP_SKILL: "0" });
  delete process.env.RLOCAL_INSTANCE;
  delete process.env.RLOCAL_NO_WATCH;
  const server = await import("../../mcp/server.ts");
  call = (name, input = {}) => server.callTool(name, input) as Promise<Result>;

  // ---- context: the cold start (also what everything else runs in) ----
  const planned = await timed("railway_plan", { target: "sandbox", only: SLICE, volumes: { db: "fork" } }, "railway_plan (no sandbox yet)");
  if (planned.result.isError) throw new Error(`railway_plan failed: ${words(planned.result).slice(0, 300)}`);
  const cold = await bringUp("context-cold-start", "ONE run, for context: railway_up target=sandbox only=[web, api] volumes={db: fork} from nothing, to READY and answering", { target: "sandbox", only: SLICE, volumes: { db: "fork" } });
  if (!cold) throw new Error("the cold start did not reach READY");

  // ---- tools on the warm sandbox ----
  if (ONLY.has("tools")) {
    await followerIdle();
    for (let run = 0; run < RUNS; run += 1) {
      // The floor under every call below: one exec session that runs nothing, and the CLI alone.
      const id = recordOf(projectDir)!.id;
      const e0 = Date.now();
      await execIn(projectDir, boxOf(id), "true", { timeoutMs: 60_000 });
      const e1 = Date.now();
      const { raildevCli } = await import("../../src/raildev.ts");
      const cli = await raildevCli();
      spawnSync(cli.bin, ["--version"], { env: cli.env, stdio: "ignore" });
      const e2 = Date.now();
      // The same command through Backboard's own mutation (test/story/api.ts `exec`), with no CLI process between.
      const { exec: gqlExec } = await import("../parallel/lib.ts");
      const g0 = Date.now();
      const viaApi = await gqlExec(id, facts.environmentId, "true", { idempotent: true }).catch(error => ({ exitCode: -1, stderr: String(error) }));
      const g1 = Date.now();
      (tools["(floor) the same `true` through the sandboxExec mutation, no CLI"] ??= []).push({ ms: g1 - g0, execs: 0, execMs: 0, gqlMs: g1 - g0, cliMs: 0, isError: viaApi.exitCode !== 0, ...(viaApi.exitCode !== 0 ? { says: String((viaApi as { stderr?: string }).stderr ?? "").slice(0, 160) } : {}) });
      (tools["(floor) one `railway sandbox exec -- true`"] ??= []).push({ ms: e1 - e0, execs: 1, execMs: e1 - e0, gqlMs: 0, cliMs: 0 });
      (tools["(floor) `railway --version`: the CLI process alone"] ??= []).push({ ms: e2 - e1, execs: 0, execMs: 0, gqlMs: 0, cliMs: 0 });
      await timed("railway_status", { wait_seconds: 0 }, "railway_status (wait_seconds=0)");
      await timed("railway_status", {}, "railway_status (default wait)");
      await timed("railway_plan", {});
      await timed("railway_check", {});
      await timed("railway_run", { service: "api", command: "true" }, "railway_run (api: true)");
      await timed("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users"` }, "railway_run (db: one psql query)");
      await timed("railway_logs", { service: "api" });
      await timed("railway_show", {});
      await timed("railway_env", { service: "api" });
    }
  }

  // ---- iterate ----
  if (ONLY.has("iterate")) {
    // The dependency change last: a build that cannot install would fail every edit after it.
    for (const edit of ["iterate-source", "iterate-migration", "iterate-railway-file", "iterate-dependency"].map(name => EDITS.find(entry => entry.name === name)!)) {
      for (let run = 0; run < RUNS; run += 1) {
        try {
          await iterate(edit, run);
          if (edit.name === "iterate-dependency" && scenarios[edit.name]?.runs.at(-1)?.ok !== true) {
            // A build that cannot install leaves the follower failing on every later edit: take the dependency out of the copy again, and stop.
            notes["iterate-dependency-stopped"] = `run ${run + 1} did not go live; the copy's package.json was put back and no further dependency run was made`;
            const file = join(projectDir, "apps", "api", "package.json");
            const manifest = JSON.parse(readFileSync(file, "utf8"));
            delete manifest.dependencies;
            const applies = followStatus()?.applies ?? 0;
            writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
            for (const until = Date.now() + 8 * 60_000; Date.now() < until && !((followStatus()?.applies ?? 0) > applies && followStatus()?.state === "watching"); ) await sleep(300);
            break;
          }
        } catch (error) {
          notes[`${edit.name}-run-${run + 1}-failed`] = String(error instanceof Error ? error.message : error).slice(0, 400);
          console.log(`FAIL  ${edit.name} run ${run + 1}: ${notes[`${edit.name}-run-${run + 1}-failed`]}`);
        }
      }
    }
    // What an agent calls after an edit: status while the follower's apply is long done.
    await timed("railway_status", { wait_seconds: 0 }, "railway_status (wait_seconds=0)");
  }

  // ---- forks ----
  if (ONLY.has("forks")) {
    for (const n of FORKS) {
      for (let run = 1; run <= (n > 4 ? Math.min(RUNS, BIG_RUNS) : RUNS); run += 1) {
        try {
          await forkRound(n, run);
        } catch (error) {
          notes[`forks-${n}-run-${run}-failed`] = String(error instanceof Error ? error.message : error).slice(0, 400);
          console.log(`FAIL  forks n=${n} run ${run}: ${notes[`forks-${n}-run-${run}-failed`]}`);
          track();
          const forks = (recordOf(projectDir)?.forks ?? []).map(fork => fork.id);
          for (const id of forks) await destroySandbox(id, facts.environmentId).catch(() => {});
          await goneAll(forks);
        }
      }
    }
  }

  // ---- context: save, destroy, start from the template ----
  if (ONLY.has("template")) {
    const name = `${RUN}-tpl`;
    templates.add(name);
    const base = recordOf(projectDir)!;
    const t0 = Date.now();
    const saved = await timed("railway_save", { name });
    await sleep(200);
    const saveMarks = hostMarks(t0);
    const saveCli = saveMarks.find(mark => mark.phase === "cli:start" && mark.command === "sandbox save");
    add("context-save-template", "ONE run, for context: railway_save name=<n> on the running sandbox (its disk and a fork of its db volume)", { totalMs: saved.ms, phases: [...segments(saveMarks.filter(mark => mark.pid === saveCli?.pid), t0), { phase: "the tool's own answer (templates listed again, snapshot)", owner: "ours", ms: Math.max(0, saved.ended - (saveMarks.filter(mark => mark.pid === saveCli?.pid).at(-1)?.ts ?? saved.ended)) }], isError: saved.result.isError === true, says: headline(saved.result) });
    const d0 = Date.now();
    const down = await timed("railway_down", { destroy: true }, "railway_down (destroy=true)");
    const gone = await goneAll([base.id, ...(base.forks ?? []).map(fork => fork.id)]);
    add("context-teardown", "ONE run, for context: railway_down destroy=true, then until the platform no longer lists the sandbox", { totalMs: Date.now() - d0, phases: [{ phase: "railway_down destroy=true (spawns rlocal sandbox destroy; returns when the platform acknowledged)", owner: "ours", ms: down.ms }, { phase: "PLATFORM: the sandbox leaves the live list (1 s poll here)", owner: "platform", ms: gone.ms }], left: gone.left });
    if (!saved.result.isError && gone.left.length === 0) {
      await bringUp("context-template-start", "ONE run, for context: railway_up target=sandbox template=<n> (nothing to build), to READY and answering", { target: "sandbox", template: name });
      const again = recordOf(projectDir);
      const e0 = Date.now();
      const end = await timed("railway_down", { destroy: true }, "railway_down (destroy=true)");
      const left = await goneAll(again?.id ? [again.id] : []);
      add("context-teardown", "", { totalMs: Date.now() - e0, phases: [{ phase: "railway_down destroy=true (spawns rlocal sandbox destroy; returns when the platform acknowledged)", owner: "ours", ms: end.ms }, { phase: "PLATFORM: the sandbox leaves the live list (1 s poll here)", owner: "platform", ms: left.ms }], left: left.left });
    }
    const deleted = await timed("railway_down", { template: name }, "railway_down (template=<name>)");
    if (!deleted.result.isError) templates.delete(name);
  }
}

let crashed: string | undefined;
let begun = false;
const interrupted = async (signal: string) => {
  console.log(`\n${signal}: stopping`);
  crashed = `interrupted by ${signal}`;
  if (begun) await cleanup();
  writeReport("INTERRUPTED", crashed);
  releaseLock();
  process.exit(130);
};
process.once("SIGINT", () => void interrupted("SIGINT"));
process.once("SIGTERM", () => void interrupted("SIGTERM"));

try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH  ${crashed.replace(/\s+/g, " ").slice(0, 700)}`);
} finally {
  if (begun) await cleanup();
  const ok = !crashed && cleanupResult.environmentAsBefore === true && cleanupResult.fixtureUnchanged === true && (cleanupResult.stillLive as string[] | undefined)?.length === 0;
  writeReport(ok ? "PASS" : "FAIL", crashed);
  printTables();
  console.log(`\n${ok ? "PASS" : "FAIL"}  bench-speed in ${Math.round((Date.now() - startedAt.getTime()) / 1000)} s; cleanup ${JSON.stringify(cleanupResult).slice(0, 600)}\nreport: test/reports/${REPORT_NAME}; marks: ${MARKS.replace(REPO, ".")}`);
  releaseLock();
  // Whatever the server left listening must not keep this process alive.
  spawnSync("true");
  process.exit(ok ? 0 : 1);
}
