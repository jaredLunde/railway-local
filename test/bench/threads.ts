// One real T3 Code thread per storyboard, with the model in the loop: the scoreboard's "real thread" column.
//
//   npm run bench:threads -- --only S1,S5        runs the boards' own storyboard harnesses, one after the other
//   npm run bench:threads -- --only S9 --note "after the fork changes"
//
// This runs the existing harnesses as they are (test/loops/iterate.ts, build.ts, debug.ts, template.ts,
// test/story/t3.ts, test/parallel/t3.ts, test/harness/no-iac-t3.ts) with the models of the tracker's section P, under
// the lock (/tmp/t3-harness.lock; one at a time), with T3_RECORD=0. Each bills agent turns to this machine's Claude
// Code login. While a harness runs, the MCP server's own trace (RAILWAY_MCP_TRACE, in the harness's temp directory) is
// copied as it grows: it has every tool call with its duration. From the trace and the harness's report this records,
// per thread: wall time, tool time by tool, model-and-everything-else time (wall minus tool time), the number of tool
// calls, status polls, calls repeated with the same arguments, wrong first moves, and the pass count.
//
// The harnesses write the boards' reports (test/reports/<suite>.json) and screenshots (docs/shots), which the proof
// page and the storyboards read. This wrapper keeps its own copy of the new report as
// test/reports/bench-threads-<board>-<run>.json and then puts the report and the screenshots that were there back,
// so last night's green runs stay the boards' evidence. History: test/reports/bench-boards-threads.json.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const REPORTS = join(REPO, "test", "reports");
const SHOTS = join(REPO, "docs", "shots");
const MONOREPO = process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const LOCK = "/tmp/t3-harness.lock";
const argv = process.argv.slice(2);
const option = (name: string, fallback: string): string => (argv.includes(name) ? (argv[argv.indexOf(name) + 1] ?? fallback) : fallback);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Harness {
  script: string;
  args: string[];
  report: string;
  /** Prefix of the temp directory the harness makes (its MCP trace is inside). */
  temp: string;
  story: string;
}
const HARNESSES: Record<string, Harness> = {
  S1: { script: "test/loops/iterate.ts", args: ["--model", "claude-sonnet-5-5"], report: "loop-iterate.json", temp: "loop-iterate-", story: "three turns: build the feature (pinned posts), pin a post, is the wiring sound and did production change" },
  S2: { script: "test/story/t3.ts", args: [], report: "story-t3.json", temp: "story-t3-", story: "four turns: local, sandbox, three forks, keep one" },
  S3: { script: "test/loops/build.ts", args: [], report: "loop-build.json", temp: "loop-build-", story: "one turn: does the branch build and boot; fix it" },
  S5: { script: "test/loops/debug.ts", args: ["--model", "claude-sonnet-5-5"], report: "loop-debug.json", temp: "loop-debug-", story: "one turn: reproduce the report, fix it, confirm" },
  S7: { script: "test/loops/template.ts", args: ["--model2", "claude-sonnet-5-5"], report: "loop-template.json", temp: "loop-template-", story: "two threads: save the state; another day, pick it up" },
  S8: { script: "test/harness/no-iac-t3.ts", args: [], report: "no-iac-t3.json", temp: "t3-no-iac-", story: "one turn: bring the api up from the linked environment, no IaC file" },
  S9: { script: "test/parallel/t3.ts", args: ["--n", "12"], report: "parallel-t3.json", temp: "parallel-t3-", story: "one thread: twelve candidates, one per fork, keep the winner (lifetime thread cap of the harness applies)" },
};

function commitOf(dir: string, paths: string[]): { head: string; dirtyFiles: number; dirtyHash: string } {
  const git = (...args: string[]) => (spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim();
  const dirty = git("status", "--porcelain", "--", ...paths).split("\n").filter(Boolean);
  const hash = dirty.length ? (spawnSync("sh", ["-c", `git -C ${JSON.stringify(dir)} diff HEAD -- ${paths.join(" ")} | shasum | cut -c1-10`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim() : "";
  return { head: git("rev-parse", "--short=10", "HEAD"), dirtyFiles: dirty.length, dirtyHash: hash };
}

// How the thread reaches the workspace. "old" is the local-edit model the harnesses run today: the T3 thread and its
// checkout are on this machine, the MCP server follows the checkout into the sandbox. The two doors do not exist yet:
//   A  the T3 thread runs in a remote environment hosted in the sandbox (docs/design/t3-remote-spike.md). A harness
//      then needs: the sandbox created first and added to its isolated `t3 serve` as an SSH environment (launcher,
//      forward, pairing); a provider login inside the sandbox; the project added at its path in the sandbox, not a
//      temp copy here; its "working tree" checks (git diff, file reads) run through an exec in the sandbox.
//   B  the thread stays here and reaches the workspace only through tools. A harness then needs: a project directory
//      with no checkout of the app (or one it never edits), and a count of local touches: every shell command, file
//      read and file change the transcript shows against this machine instead of a workspace tool.
// DOOR is passed to the harness as T3_BENCH_DOOR so a harness can branch on it once it can.
const DOOR = option("--door", "old");
if (!["old", "A", "B"].includes(DOOR)) {
  console.log(`--door ${DOOR}: old, A or B`);
  process.exit(2);
}
if (DOOR !== "old") {
  console.log(`--door ${DOOR}: not built. The storyboard harnesses only know the local-edit model; see the comment above DOOR in test/bench/threads.ts for what each needs.`);
  process.exit(2);
}
const only = option("--only", "")
  .split(",")
  .map(name => name.trim().toUpperCase())
  .filter(name => HARNESSES[name]);
if (!only.length) {
  console.log(`usage: threads.ts --only ${Object.keys(HARNESSES).join(",")} [--note <text>]   (S4 and S6 have no thread: no model in those stories' harnesses)`);
  process.exit(2);
}
const startedAt = new Date();
const roundId = `t${startedAt.toISOString().replace(/[-:.TZ]/g, "").slice(2, 12)}`;
const historyFile = join(REPORTS, "bench-boards-threads.json");
const round: any = { id: roundId, door: DOOR, startedAt: startedAt.toISOString(), note: option("--note", ""), boards: {} };
const save = () => {
  const file = existsSync(historyFile) ? JSON.parse(readFileSync(historyFile, "utf8")) : { suite: "bench-boards-threads", what: "Real T3 Code threads, one per storyboard, run by test/bench/threads.ts through the boards' own harnesses.", history: [] };
  const at = file.history.findIndex((entry: any) => entry.id === roundId);
  if (at >= 0) file.history[at] = round;
  else file.history.push(round);
  writeFileSync(historyFile, `${JSON.stringify(file, null, 1)}\n`);
};

let lockHeld = false;
const release = () => {
  if (!lockHeld) return;
  try {
    rmSync(join(LOCK, "owner"), { force: true });
    rmdirSync(LOCK);
  } catch {
    // Gone already.
  }
  lockHeld = false;
};
let child: ReturnType<typeof spawn> | undefined;
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    stopping = true;
    child?.kill("SIGTERM");
  });

function analyse(trace: any[], report: any) {
  const calls = trace.filter(entry => entry.tool);
  const byTool: Record<string, { calls: number; ms: number }> = {};
  for (const entry of calls) {
    const tool = (byTool[entry.tool] ??= { calls: 0, ms: 0 });
    tool.calls += 1;
    tool.ms += Number(entry.ms ?? 0);
  }
  const key = (entry: any) => `${entry.tool} ${JSON.stringify(entry.arguments ?? {})}`;
  // The same call with the same arguments straight after itself, other than a status poll while something was starting.
  let repeated = 0;
  for (let index = 1; index < calls.length; index += 1) if (key(calls[index]) === key(calls[index - 1]) && !(calls[index].tool === "railway_status" && calls[index - 1].phase !== "ready")) repeated += 1;
  const statusAfterReady = calls.filter((entry, index) => entry.tool === "railway_status" && entry.phase === "ready" && calls[index - 1]?.tool === "railway_status" && calls[index - 1]?.phase === "ready").length;
  const transcript: string[] = (Array.isArray(report?.observations?.transcript) ? report.observations.transcript : Object.values(report?.observations ?? {}).filter(value => Array.isArray(value) && typeof value[0] === "string" && /^(shell|railway_|ToolSearch)/.test(value[0])).flat().concat(Object.values(report?.observations?.transcript ?? {}).flat() as string[])).map(String);
  const firstRailway = calls.findIndex(entry => !entry.isError);
  const wrongFirstMoves = [...calls.slice(0, Math.max(0, firstRailway)).map(entry => `${entry.tool}: ${String(entry.error ?? "error").slice(0, 100)}`), ...transcript.filter(line => /^shell "(mcp__|railway_|which railway|node --experimental-strip-types [^"]*mcp\/server\.ts)/.test(line)).map(line => line.slice(0, 110))];
  const toolMs = calls.reduce((sum, entry) => sum + Number(entry.ms ?? 0), 0);
  return { byTool, toolMs, railwayCalls: calls.length, statusPolls: byTool.railway_status?.calls ?? 0, repeated, statusAfterReady, errors: calls.filter(entry => entry.isError).length, wrongFirstMoves, otherToolCalls: { shell: transcript.filter(line => line.startsWith("shell ")).length, fileChanges: transcript.filter(line => line.startsWith("file_change")).length, reads: transcript.filter(line => /^(Read|Grep|Glob) /.test(line)).length } };
}

for (const id of only) {
  if (stopping) break;
  const harness = HARNESSES[id]!;
  console.log(`\n######## ${id}: ${harness.script} ${harness.args.join(" ")}`);
  for (;;) {
    try {
      mkdirSync(LOCK);
      lockHeld = true;
      writeFileSync(join(LOCK, "owner"), `test/bench/threads.ts ${id} (real T3 thread, pid ${process.pid}), since ${new Date().toISOString()}\n`);
      break;
    } catch {
      console.log(`      waiting for ${LOCK}`);
      await sleep(20_000);
    }
  }
  const commits = { railwayLocal: commitOf(REPO, ["mcp", "src", "bin"]), monorepo: commitOf(MONOREPO, ["packages/backboard"]) };
  // What the run will replace: kept, and put back afterwards.
  const backup = join(REPO, "test", ".tmp", "bench", `threads-${roundId}-${id}`);
  mkdirSync(backup, { recursive: true });
  const reportPath = join(REPORTS, harness.report);
  if (existsSync(reportPath)) copyFileSync(reportPath, join(backup, harness.report));
  cpSync(SHOTS, join(backup, "shots"), { recursive: true, preserveTimestamps: true });
  const shotsBefore = new Map(readdirSync(SHOTS).map(name => [name, statSync(join(SHOTS, name)).mtimeMs]));

  const began = Date.now();
  const tracesKept = join(backup, "traces");
  mkdirSync(tracesKept, { recursive: true });
  const copyTraces = () => {
    for (const root of new Set([tmpdir(), "/private/var/folders", "/tmp"])) {
      let names: string[] = [];
      try {
        names = root === "/private/var/folders" ? [] : readdirSync(root);
      } catch {
        continue;
      }
      for (const name of names.filter(entry => entry.startsWith(harness.temp))) {
        const trace = join(root, name, "mcp-trace.jsonl");
        try {
          if (existsSync(trace) && statSync(join(root, name)).mtimeMs >= began - 5000) copyFileSync(trace, join(tracesKept, `${name}.jsonl`));
        } catch {
          // Removed between the listing and the copy.
        }
      }
    }
  };
  const log = join(backup, "harness.log");
  const code: number = await new Promise(resolve => {
    child = spawn(process.execPath, [...NODE_ARGS, join(REPO, harness.script), ...harness.args], { cwd: REPO, env: { ...process.env, T3_RECORD: "0", T3_BENCH_DOOR: DOOR, RLOCAL_RAILDEV_ROOT: MONOREPO }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    const onData = (chunk: Buffer) => {
      text += chunk;
      writeFileSync(log, text);
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    const timer = setInterval(copyTraces, 2000);
    child.on("close", status => {
      clearInterval(timer);
      resolve(status ?? 1);
    });
  });
  const wallMs = Date.now() - began;
  let report: any;
  try {
    const fresh = JSON.parse(readFileSync(reportPath, "utf8"));
    report = Date.parse(fresh.startedAt ?? "") >= began - 5000 ? fresh : undefined;
  } catch {
    report = undefined;
  }
  const trace: any[] = readdirSync(tracesKept)
    .flatMap(name => readFileSync(join(tracesKept, name), "utf8").split("\n"))
    .filter(line => line.startsWith("{"))
    .map(line => {
      try {
        return JSON.parse(line);
      } catch {
        return {};
      }
    })
    .sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? ""));
  const mine = `bench-threads-${id}-${roundId}.json`;
  if (report) writeFileSync(join(REPORTS, mine), `${JSON.stringify(report, null, 1)}\n`);
  // Put back what was there: the board's report and its screenshots stay last night's.
  if (existsSync(join(backup, harness.report))) copyFileSync(join(backup, harness.report), reportPath);
  for (const name of readdirSync(SHOTS)) {
    const before = shotsBefore.get(name);
    const path = join(SHOTS, name);
    if (!statSync(path).isFile()) continue;
    if (before === undefined) rmSync(path, { force: true });
    else if (statSync(path).mtimeMs !== before) cpSync(join(backup, "shots", name), path, { preserveTimestamps: true });
  }
  rmSync(join(backup, "shots"), { recursive: true, force: true });
  release();

  const seconds: Record<string, number> = Object.fromEntries(Object.entries(report?.timings ?? {}).filter(([name, value]) => typeof value === "number" && /Seconds$/.test(name) && !/BringUp|Wall|Sum|Gone/.test(name)) as Array<[string, number]>);
  const threadWallSeconds = Math.round(Object.values(seconds).reduce((sum, value) => sum + value, 0));
  const stats = analyse(trace, report);
  round.boards[id] = {
    board: id,
    story: harness.story,
    harness: `${harness.script} ${harness.args.join(" ")}`.trim(),
    startedAt: new Date(began).toISOString(),
    commits,
    exit: code,
    result: report?.result ?? "NO REPORT",
    checks: report ? `${report.passed}/${report.total}` : "–",
    green: Boolean(report && report.passed === report.total && code === 0),
    model: report?.models ?? report?.model,
    threads: report?.threads,
    harnessWallSeconds: Math.round(wallMs / 1000),
    threadSeconds: seconds,
    threadWallSeconds,
    toolSeconds: Math.round(stats.toolMs / 1000),
    modelAndOtherSeconds: Math.max(0, threadWallSeconds - Math.round(stats.toolMs / 1000)),
    toolCalls: { railway: stats.railwayCalls, railwayStatus: stats.statusPolls, ...stats.otherToolCalls },
    toolSecondsByTool: Object.fromEntries(Object.entries(stats.byTool).map(([tool, value]) => [tool, { calls: value.calls, seconds: Math.round(value.ms / 100) / 10 }])),
    repeatedCalls: stats.repeated,
    statusPollsAfterReady: stats.statusAfterReady,
    toolErrors: stats.errors,
    wrongFirstMoves: stats.wrongFirstMoves,
    // Door B's measure: how often the thread touched this machine instead of the workspace. In the local-edit model
    // every edit and shell command is one, so the count is the transcript's shell commands, reads and file changes.
    localTouches: stats.otherToolCalls.shell + stats.otherToolCalls.fileChanges + stats.otherToolCalls.reads,
    film: null,
    numbers: report?.numbers ?? {},
    failedChecks: (report?.checks ?? []).filter((check: any) => check.result === "FAIL" || check.ok === false).map((check: any) => String(check.name).slice(0, 160)),
    report: report ? `test/reports/${mine}` : null,
    log: log.replace(REPO, "."),
  };
  save();
  const entry = round.boards[id];
  console.log(`${entry.green ? "GREEN" : "RED  "} ${id}  ${entry.checks} checks; thread wall ${entry.threadWallSeconds} s = tools ${entry.toolSeconds} s + model and the rest ${entry.modelAndOtherSeconds} s; ${entry.toolCalls.railway} railway calls (${entry.toolCalls.railwayStatus} status polls, ${entry.repeatedCalls} repeated, ${entry.toolErrors} errors); wrong first moves: ${entry.wrongFirstMoves.length}`);
  for (const name of entry.failedChecks.slice(0, 6)) console.log(`      FAILED CHECK: ${name}`);
}
round.finishedAt = new Date().toISOString();
save();
release();
console.log(`\nhistory: test/reports/bench-boards-threads.json (round ${roundId})`);
process.exit(Object.values(round.boards).every((entry: any) => entry.green) ? 0 : 1);
