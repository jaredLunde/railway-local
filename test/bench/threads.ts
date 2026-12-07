// One real T3 Code thread per storyboard, with the model in the loop: the scoreboard's "real thread" column.
//
//   npm run bench:threads -- --only S1,S5        runs the boards' own storyboard harnesses, one after the other
//   npm run bench:threads -- --only S9 --note "after the fork changes"
//
// This runs the existing harnesses as they are (test/loops/iterate.ts, build.ts, debug.ts, template.ts,
// test/story/t3.ts, test/parallel/t3.ts, test/harness/no-iac-t3.ts) with the models of the tracker's section P, one
// at a time, with T3_RECORD=0. Each bills agent turns to this machine's Claude Code login.
//
// Every one of them is a door B thread: it sits on this machine and reaches the code only through the workspace tools,
// because the sandbox is the workspace (decision workspace-is-the-only-path). There is no other model to run them in.
//
// What is held on raildev (docs/DIRECTIVES.md, "Running on raildev"): a harness that takes its own room
// (test/harness/live.ts: one functional slot and /tmp/t3-harness.lock as `thread`) holds it itself, and this wrapper
// then holds nothing, so that no run holds two slots and the harness is not left waiting for a lock its own parent
// has. For a harness that does not, this wrapper takes that room for it. Either way nothing is started while the
// coordinator's hold or another's quiet file exists. A thread's times are measured beside other functional runs:
// they are "under load", not a quoted timing (a quoted one needs the lock as `timing`, which test/bench/boards.ts takes).
//
// While a harness runs, the MCP server's own trace (RAILWAY_MCP_TRACE, in the harness's temp directory) is
// copied as it grows: it has every tool call with its duration. From the trace and the harness's report this records,
// per thread: wall time, tool time by tool, model-and-everything-else time (wall minus tool time), the number of tool
// calls, status polls, calls repeated with the same arguments, wrong first moves, and the pass count.
//
// The harnesses write the boards' reports (test/reports/<suite>.json) and screenshots (docs/shots), which the proof
// page, the storyboards and the ledger read. This wrapper keeps its own copy of the new report as
// test/reports/bench-threads-<board>-<run>.json. A green run's report and screenshots stay as the board's evidence;
// a run that was not green is rolled back to the report and screenshots that were there, so a board never loses
// its last green run to a red one. History: test/reports/bench-boards-threads.json.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { enterLive } from "../harness/live.ts";
import type { Room } from "../harness/live.ts";
import { threadWall } from "./thread-wall.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const REPORTS = join(REPO, "test", "reports");
const SHOTS = join(REPO, "docs", "shots");
const MONOREPO = process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const HOLD = "/tmp/raildev-hold";
const QUIET_FILE = "/tmp/raildev-quiet";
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
  S9: { script: "test/parallel/t3.ts", args: ["--n", "4"], report: "parallel-t3.json", temp: "parallel-t3-", story: "one thread: four candidates, one per fork, keep the winner; four is the board (the owner's ruling of 2026-12-07; twelve was the earlier figure) (lifetime thread cap of the harness applies)" },
};

function commitOf(dir: string, paths: string[]): { head: string; dirtyFiles: number; dirtyHash: string } {
  const git = (...args: string[]) => (spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim();
  const dirty = git("status", "--porcelain", "--", ...paths).split("\n").filter(Boolean);
  const hash = dirty.length ? (spawnSync("sh", ["-c", `git -C ${JSON.stringify(dir)} diff HEAD -- ${paths.join(" ")} | shasum | cut -c1-10`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim() : "";
  // LOOP_COMMIT names the commit whose code under these paths is what runs, when this checkout is test-only commits
  // past it: it is recorded only if these paths here are exactly that commit's (else HEAD, as before).
  const named = dir === REPO && process.env.LOOP_COMMIT && spawnSync("git", ["-C", dir, "diff", "--quiet", process.env.LOOP_COMMIT, "--", ...paths]).status === 0 ? process.env.LOOP_COMMIT : "HEAD";
  return { head: git("rev-parse", "--short=10", named), dirtyFiles: dirty.length, dirtyHash: hash };
}

// How the thread reaches the workspace. The storyboard harnesses are door B: the thread stays on this machine and
// reaches the workspace only through the tools (railway_read, railway_search, railway_list, railway_edit,
// railway_write, railway_run); what it does to this machine instead is counted as a local touch (every shell command,
// file read and file change the transcript shows). Door A (the thread's agent runs in the sandbox) has its own
// harnesses under test/door-a, with their own lock and their own login inside the sandbox: this wrapper does not run
// them. The local-edit model ("old": a checkout here followed into the sandbox) no longer exists and is refused.
const DOOR = option("--door", "B");
if (DOOR !== "B") {
  console.log(DOOR === "A" ? "--door A: not run from here. Door A's threads are test/door-a/*.ts (their own lock, a login inside the sandbox)." : `--door ${DOOR}: there is no such model. The sandbox is the workspace: these harnesses run through door B (the default), and nothing follows a local checkout into a sandbox any more.`);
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

// The room this wrapper holds for a harness that takes none of its own (released after each board, and on exit).
let room: Room | undefined;
const release = () => {
  room?.release();
  room = undefined;
};
/** Whether a harness takes its own room (a slot and the thread lock): read from its source, so this follows the harness. */
const takesOwnRoom = (script: string): boolean => /\benterLive\(/.test(readFileSync(join(REPO, script), "utf8"));
const quietIsAnothers = (): boolean => existsSync(QUIET_FILE);
let child: ReturnType<typeof spawn> | undefined;
let stopping = false;
// Told to stop: the harness in flight is told too, and is given the time to destroy what it made before this exits
// (it releases its own slot and lock; this wrapper's, if it holds one, go as it exits).
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    stopping = true;
    const running = child;
    if (!running) return;
    running.kill("SIGTERM");
    void Promise.race([new Promise(resolve => running.once("close", resolve)), sleep(15 * 60_000)]).then(() => process.exit(signal === "SIGINT" ? 130 : 143));
  });

function analyse(trace: any[], report: any) {
  // The agent's calls only. A railway_status with `view: true` is the frame drawn in the thread refreshing itself
  // (mcp/app/canvas.html asks every few seconds, wait_seconds 0): the model neither made it nor read it, so it is
  // counted beside the agent's calls and never as a poll of the agent's. (Seen 2026-12-07, S2: 75 of 79 status calls
  // were the frame's; the agent made four.)
  const isFrames = (entry: any) => entry.tool === "railway_status" && entry.arguments?.view === true;
  const frameCalls = trace.filter(entry => entry.tool && isFrames(entry));
  const calls = trace.filter(entry => entry.tool && !isFrames(entry));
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
  // The workspace tools: how the thread read and changed the code, which is in the sandbox. An edit is an edit or a write, or a run that carried edits.
  const workspace = calls.filter(entry => /^railway_(read|search|list|edit|write)$/.test(entry.tool) || (entry.tool === "railway_run" && entry.arguments?.edits !== undefined));
  const edits = calls.filter(entry => /^railway_(edit|write)$/.test(entry.tool) || (entry.tool === "railway_run" && entry.arguments?.edits !== undefined));
  // What the views cost: every refresh a frame made, split by whether forks were on screen then. "Forks on screen" is a
  // refresh of the forks view (forks: true), one whose result held fork rows (the trace's own count), or any refresh
  // after the first fork was made in this thread (a railway_fork or railway_sweep that did not fail): the status view
  // of a sandbox that has forks reads them too. Seconds are the MCP server's own, per call. (Asked for 2026-12-07:
  // S9 at four spent 163 calls and 491 s here, more than the agent's own tools apart from its two waits.)
  const firstForkAt = trace.findIndex(entry => (entry.tool === "railway_fork" || entry.tool === "railway_sweep") && !entry.isError);
  const withForks = (entry: any) => entry.arguments?.forks === true || Number(entry.forks) > 0 || (firstForkAt !== -1 && trace.indexOf(entry) > firstForkAt);
  const cost = (entries: any[]) => {
    const ms = entries.reduce((sum, entry) => sum + Number(entry.ms ?? 0), 0);
    const each = entries.map(entry => Number(entry.ms ?? 0)).sort((a, b) => a - b);
    return { calls: entries.length, seconds: Math.round(ms / 100) / 10, secondsPerCall: entries.length ? Math.round(ms / entries.length / 10) / 100 : null, slowestSeconds: entries.length ? Math.round(each.at(-1)! / 10) / 100 : null };
  };
  const viewRefresh = { ...cost(frameCalls), withForksOnScreen: cost(frameCalls.filter(withForks)), withoutForks: cost(frameCalls.filter(entry => !withForks(entry))) };
  return { viewRefresh, byTool, toolMs, workspaceCalls: workspace.length, workspaceEdits: edits.length, railwayCalls: calls.length, statusPolls: byTool.railway_status?.calls ?? 0, frameRefreshes: frameCalls.length, frameRefreshMs: frameCalls.reduce((sum, entry) => sum + Number(entry.ms ?? 0), 0), repeated, statusAfterReady, errors: calls.filter(entry => entry.isError).length, wrongFirstMoves, otherToolCalls: { shell: transcript.filter(line => line.startsWith("shell ")).length, fileChanges: transcript.filter(line => line.startsWith("file_change")).length, reads: transcript.filter(line => /^(Read|Grep|Glob) /.test(line)).length } };
}

for (const id of only) {
  if (stopping) break;
  const harness = HARNESSES[id]!;
  console.log(`\n######## ${id}: ${harness.script} ${harness.args.join(" ")}`);
  const ownRoom = takesOwnRoom(harness.script);
  if (ownRoom) {
    // The harness waits for its own slot and lock. This wrapper holds nothing, and starts it only when nothing says wait.
    for (let waited = 0; existsSync(HOLD) || quietIsAnothers(); waited += 5) {
      if (waited % 60 === 0) console.log(`      waiting: ${existsSync(HOLD) ? HOLD : QUIET_FILE} exists (${waited} s)`);
      await sleep(5000);
      if (stopping) break;
    }
    if (stopping) break;
  } else {
    room = await enterLive(`bench agent (test/bench/threads.ts ${id}): one real T3 thread through ${harness.script}, which takes no room of its own; its times are under load`, { lock: "thread" });
    // Told to stop while this wrapper holds the room: the harness in flight is waited for before the room is given up.
    room.onStop = async () => {
      const running = child;
      if (running) await Promise.race([new Promise(resolve => running.once("close", resolve)), sleep(15 * 60_000)]);
    };
    await room.quiet();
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
    child = spawn(process.execPath, [...NODE_ARGS, join(REPO, harness.script), ...harness.args], { cwd: REPO, env: { ...process.env, T3_RECORD: "0", RLOCAL_RAILDEV_ROOT: MONOREPO }, stdio: ["ignore", "pipe", "pipe"] });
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
  child = undefined;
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
  // A green run is the board's new evidence: its report and screenshots stay. Anything else (a failed check, a
  // crash, no report written) is rolled back, so the board keeps the last green run it had; this wrapper's own copy
  // of the failed report is kept above either way.
  const kept = Boolean(report && report.passed === report.total && report.total > 0 && code === 0);
  if (!kept && existsSync(join(backup, harness.report))) copyFileSync(join(backup, harness.report), reportPath);
  for (const name of kept ? [] : readdirSync(SHOTS)) {
    const before = shotsBefore.get(name);
    const path = join(SHOTS, name);
    if (!statSync(path).isFile()) continue;
    if (before === undefined) rmSync(path, { force: true });
    else if (statSync(path).mtimeMs !== before) cpSync(join(backup, "shots", name), path, { preserveTimestamps: true });
  }
  rmSync(join(backup, "shots"), { recursive: true, force: true });
  release();

  // The thread's own seconds (test/bench/thread-wall.ts): the report's timings, or for a harness that keeps none the
  // seconds its "the turn completed" check says; null, never 0, when the report says neither.
  const { seconds, wallSeconds: threadWallSeconds, from: threadWallFrom } = threadWall(report);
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
    // The story's length, as it was run (the ledger's row B2 reads these): threads and turns from the harness's report,
    // edits and tool calls from the MCP server's own trace (an edit is a railway_edit, a railway_write, or a run that carried edits).
    counts: { threads: Number(report?.threads ?? 0), ...(typeof report?.turns === "number" ? { turns: report.turns } : {}), edits: stats.workspaceEdits, toolCalls: stats.railwayCalls },
    threadSeconds: seconds,
    threadWallSeconds,
    threadWallFrom,
    toolSeconds: Math.round(stats.toolMs / 1000),
    modelAndOtherSeconds: threadWallSeconds === null ? null : Math.max(0, threadWallSeconds - Math.round(stats.toolMs / 1000)),
    door: DOOR,
    room: ownRoom ? "the harness's own (a functional slot and the thread lock, test/harness/live.ts)" : "taken by this wrapper for it (a functional slot and the thread lock)",
    timesAre: "under load: measured beside other functional runs, not a quoted timing",
    toolCalls: { railway: stats.railwayCalls, railwayStatus: stats.statusPolls, workspace: stats.workspaceCalls, workspaceEdits: stats.workspaceEdits, ...stats.otherToolCalls },
    toolSecondsByTool: Object.fromEntries(Object.entries(stats.byTool).map(([tool, value]) => [tool, { calls: value.calls, seconds: Math.round(value.ms / 100) / 10 }])),
    // The views' own cost, top-level: the calls the frames made to redraw themselves, their seconds, and seconds per call with and without forks on screen; and what part of the thread's wall that is.
    viewRefresh: { ...stats.viewRefresh, shareOfThreadWall: threadWallSeconds ? Math.round((stats.viewRefresh.seconds / threadWallSeconds) * 100) / 100 : null, what: "railway_status calls with view: true, made by the frames on screen, never by the agent; seconds are the MCP server's own per call; they run beside the agent's tools, so the share is of the thread's wall, not a part of it" },
    frameRefreshes: { calls: stats.frameRefreshes, seconds: Math.round(stats.frameRefreshMs / 100) / 10, what: "railway_status calls the frame in the thread made to redraw itself (view: true): not the agent's, not in toolCalls, toolSeconds or toolSecondsByTool" },
    repeatedCalls: stats.repeated,
    statusPollsAfterReady: stats.statusAfterReady,
    toolErrors: stats.errors,
    wrongFirstMoves: stats.wrongFirstMoves,
    // Door B's measure: how often the thread touched this machine instead of the workspace. The code is in the sandbox,
    // so every shell command, read and file change the transcript shows against this machine is one (a curl of the
    // sandbox's own address is a shell command too: the harness's own report says which they were).
    localTouches: stats.otherToolCalls.shell + stats.otherToolCalls.fileChanges + stats.otherToolCalls.reads,
    film: null,
    numbers: report?.numbers ?? {},
    failedChecks: (report?.checks ?? []).filter((check: any) => check.result === "FAIL" || check.ok === false).map((check: any) => String(check.name).slice(0, 160)),
    report: report ? `test/reports/${mine}` : null,
    boardReport: kept ? `test/reports/${harness.report} is this run` : `test/reports/${harness.report} put back as it was (this run was not green)`,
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
