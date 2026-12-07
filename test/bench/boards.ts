// The nine storyboards as scripted replays, with no model in the loop: the scoreboard's measurements.
//
//   npm run bench:boards                              all nine, one run each
//   npm run bench:boards -- --only S1,S9 --runs 3     chosen boards, three runs each (median, min and max on the page)
//   npm run bench:boards -- --report trial            writes test/reports/bench-boards-trial.json and leaves the history alone
//   npm run bench:boards -- --model-reference         rewrites test/reports/bench-boards-model.json from last night's transcripts
//
// For each storyboard this replays the tool calls and edits a competent agent makes for that job (the sequence of
// last night's green transcripts in docs/video/runs, minus calls that repeat one another), calling the MCP server's own
// handlers (mcp/server.ts `callTool`, as test/bench/speed.ts does) on a copy of launchpad/ against the real-app fixture
// on raildev. Every step is timed and tagged with a pole (first bring-up, waiting for ready, edit→live, verification,
// fork, sweep, save, template start, teardown, ship/apply, panel/preview load, local Docker) and with the job measures
// it belongs to. A job measure is the board's own definition of speed (S1: save → verified; S9: ask → n verdicts →
// winner kept; ...): the sum of its steps. Each step also carries a floor: the part of it that is the platform (VM
// create and boot, the copy of a fork, a checkpoint, a platform deploy) or the real build or command itself, read
// from the timestamps the product writes (RLOCAL_TIMING_FILE marks, the sandbox's events file, a command's own
// duration). What a step took beyond its floor is the residual: the seconds still ours.
//
// One child process per board and run: a fresh MCP server module, the lock (/tmp/t3-harness.lock) held for that board
// only, the commit of railway-local and of the monorepo recorded when it starts. The child destroys by id exactly the
// sandboxes and templates it made and checks the fixture afterwards. History is appended to
// test/reports/bench-boards.json (one entry per invocation; rewritten after every board, so a run that dies keeps
// what it measured). docs/speed/build.ts draws the page from that file.
//
// Not replayed, and said so in the output: S4's mutating half (config apply and the platform's deploys change the
// ship copy, a fixture this benchmark may not modify): its plan and its verification are measured live, the apply and
// deploy seconds are those of last night's test/reports/ship.json and are marked `recorded`.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { preDeployRan } from "./pre-deploy.ts";

process.env.T3_RECORD = "0";
process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
// BENCH_REPORTS: where the history is written when the bench runs from a pinned worktree and the board belongs to the main tree.
const REPORTS = process.env.BENCH_REPORTS ?? join(REPO, "test", "reports");
const MONOREPO = process.env.RLOCAL_RAILDEV_ROOT!;
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const LOCK = "/tmp/t3-harness.lock";

const argv = process.argv.slice(2);
const option = (name: string, fallback: string): string => (argv.includes(name) ? (argv[argv.indexOf(name) + 1] ?? fallback) : fallback);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[(sorted.length - 1) / 2]! : Math.round((sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);
};

// ---- what a board is ----------------------------------------------------------------------------------------------

type Pole = "first bring-up" | "waiting for ready" | "edit→live" | "verification" | "fork" | "sweep" | "save" | "template start" | "teardown" | "ship/apply" | "panel/preview load" | "local Docker" | "setup";

interface MeasureSpec {
  key: string;
  label: string;
  /** What the floor of this measure is made of, in words. */
  floor: string;
}
interface BoardSpec {
  id: string;
  title: string;
  job: string;
  /** The first measure is the board's headline. */
  measures: MeasureSpec[];
  replayedFrom: string;
}

/** How many ways S9 tries: four is what a person does (the owner's ruling, 12-07); BENCH_FORKS=12 is every candidate. The winner is always among them. */
const S9_FORKS = Math.min(12, Math.max(2, Number(process.env.BENCH_FORKS) || 4));
const S9_WINNER = "07-rename-newer-id";
const BOARDS: BoardSpec[] = [
  {
    id: "S1",
    title: "Iterate",
    job: "Change the app and see it live on production's data",
    replayedFrom: "docs/video/runs/loop-iterate.json (run 11, Sonnet 5.5, 50/50)",
    measures: [
      { key: "s1.story", label: "the whole story: ask → running on production's data → ten edits, each verified → pinned → wiring checked", floor: "VM create and boot, every build and pre-deploy command" },
      { key: "s1.ten", label: "the loop: ten edits in a row, each verified (api ×5, web ×3, migration ×2); per turn = this ÷ 10", floor: "ten rebuilds and ten pre-deploy commands" },
      { key: "s1.edit.api", label: "save → verified, one api source edit", floor: "the api's rebuild (railpack + BuildKit) and its pre-deploy command, from the sandbox's events" },
      { key: "s1.edit.web", label: "save → verified, one web source edit", floor: "the web's rebuild, from the sandbox's events" },
      { key: "s1.edit.migration", label: "save → verified, a new SQL migration", floor: "the api's rebuild and the pre-deploy command that applies it" },
      { key: "s1.ready", label: "ask → running on forks of production and checked (context for the job)", floor: "VM create and boot, the two builds side by side, the pre-deploy command" },
    ],
  },
  {
    id: "S2",
    title: "Verify a migration three ways",
    job: "Try a migration on real data, three ways, and keep the one that works",
    replayedFrom: "docs/video/runs/story-t3.json (12:57 UTC, Haiku 4.5, 33/33)",
    measures: [
      { key: "s2.story", label: "the whole story: local try → sandbox → three forks → verdicts → one kept → one more edit on the survivor", floor: "VM create and boot, builds, the platform's copies and boots, the candidates' own runs" },
      { key: "s2.next", label: "after keeping one: an edit, live in the surviving fork (railway_up fork=<label>)", floor: "the api's rebuild and pre-deploy command in the fork" },
      { key: "s2.job", label: "ask (sandbox) → three verdicts → one fork kept", floor: "VM create and boot, the api's build, three copies of the sandbox and their boots, the slowest candidate's own run" },
      { key: "s2.forks", label: "of which: three forks asked for → all three online", floor: "the platform's copies (one at a time) and the forks' boots" },
      { key: "s2.local", label: "the first turn: the same migration on this machine's empty database", floor: "none measured (no platform in it): local Docker's own start is not separated" },
    ],
  },
  {
    id: "S3",
    title: "Build a feature",
    job: "Does the branch build and boot the way Railway runs it; fix it; then build on it",
    replayedFrom: "docs/video/runs/loop-build.json (10:26 UTC, Haiku 4.5, 35/35); slice widened to web + api and a three-part edit added, to measure edit → green across api, web and a migration",
    measures: [
      { key: "s3.story", label: "the whole story: ask → build failure → fix → crash → logs → fix → green → a feature across api, web and a migration → green", floor: "VM create and boot, every build and pre-deploy command" },
      { key: "s3.firstFailure", label: "ask → first failure shown (the broken build)", floor: "VM create and boot and the build up to its error" },
      { key: "s3.fixToGreen", label: "first fix saved → green (two failures fixed: build, then boot)", floor: "the rebuilds and the pre-deploy command" },
      { key: "s3.editGreen", label: "edit → green across api + web + a migration", floor: "the two rebuilds side by side and the pre-deploy command" },
    ],
  },
  {
    id: "S4",
    title: "Ship via merge",
    job: "Merge, and production changes: config applied, services deployed, migration run, verified",
    replayedFrom: "test/reports/ship.json (01:42 UTC, no model, 51/51)",
    measures: [
      { key: "s4.job", label: "merge → production changed and verified (plan and verification live; apply and deploys recorded)", floor: "the platform's two deployments, api then web (recorded)" },
      { key: "s4.live", label: "of which measured live now: plan + verification (nothing changed)", floor: "none: both are ours (reads of the environment and of its data)" },
    ],
  },
  {
    id: "S5",
    title: "Debug",
    job: "Reproduce a production bug on production's rows, read the logs, fix it, confirm",
    replayedFrom: "docs/video/runs/loop-debug.json (run 6, Sonnet 5.5, 45/45)",
    measures: [
      { key: "s5.story", label: "the whole story: ask → reproduced → rows and logs → a fix that does not work → the fix → confirmed → wiring checked", floor: "VM create and boot, every build and pre-deploy command" },
      { key: "s5.attempt1", label: "first fix attempt saved → seen still broken", floor: "the api's rebuild and its pre-deploy command" },
      { key: "s5.reproduce", label: "ask → the bug reproduced on a copy of production", floor: "VM create and boot, the two builds, the pre-deploy command" },
      { key: "s5.logs", label: "reproduced → the rows and the log line in hand", floor: "the query's and the log read's own time (not separated: taken as 0)" },
      { key: "s5.fix", label: "fix saved → confirmed on the same page", floor: "the api's rebuild and its pre-deploy command" },
    ],
  },
  {
    id: "S6",
    title: "Review in the dashboard panel",
    job: "Open the link: the panel shows live state and the running app, framed",
    replayedFrom: "test/harness/review.ts (09:56 UTC, no model, 11/11)",
    measures: [
      { key: "s6.open", label: "link opened → panel showing live state and a framed preview (first load)", floor: "the dashboard's own page until the panel's shell is drawn, then the app's own page load" },
      { key: "s6.reload", label: "the same link again (warm caches)", floor: "the dashboard's own page until the panel's shell is drawn, then the app's own page load" },
    ],
  },
  {
    id: "S7",
    title: "Resume from a template",
    job: "Pick up where I left off: running again on yesterday's build and data",
    replayedFrom: "docs/video/runs/loop-template.json (12:38 UTC, Haiku 4.5 then Sonnet 5.5, 36/36)",
    measures: [
      { key: "s7.story", label: "the whole story, day two: \"pick up where I left off\" → running, checked → one more edit live and verified", floor: "VM create from the template and boot, the pre-deploy command, the edit's rebuild" },
      { key: "s7.next", label: "then carry on: an edit, save → verified", floor: "the api's rebuild and its pre-deploy command" },
      { key: "s7.resume", label: '"pick up where I left off" → running on yesterday\'s build, checked', floor: "VM create from the template and boot, the pre-deploy command" },
      { key: "s7.save", label: "save it (railway_save)", floor: "the platform's checkpoint (disk, then a fork per volume)" },
      { key: "s7.day1", label: "day one: ask → running, migration applied (context)", floor: "VM create and boot, the two builds, the pre-deploy command, the migration's own run" },
    ],
  },
  {
    id: "S8",
    title: "No IaC, local Docker",
    job: "No Railway file: the app running on this machine from the linked environment, then an edit live",
    replayedFrom: "docs/video/runs/no-iac-t3.json (10:46 UTC, Haiku 4.5, 31/31); an edit added to measure edit → live",
    measures: [
      { key: "s8.story", label: "the whole story: no file → running locally, checked → two edits, each live", floor: "Docker's own container start; the rebuilds are not separated" },
      { key: "s8.up", label: "no file → app running locally and checked", floor: "Docker's own start of the slowest container to healthy (docker inspect)" },
      { key: "s8.edit", label: "edits → live on this machine (two in a row; per turn = this ÷ 2)", floor: "the rebuild, where the events file gives one (else 0)" },
    ],
  },
  {
    id: "S9",
    title: `Try it n ways (n = ${S9_FORKS})`,
    job: `${S9_FORKS} candidate migrations, each on its own fork of production; keep the one that works`,
    replayedFrom: "docs/video/runs/parallel-t3.json (run 9, Haiku 4.5, 45/45)",
    measures: [
      { key: "s9.story", label: `the whole story: ask → ${S9_FORKS} forks → ${S9_FORKS} verdicts → winner kept → one more edit on the survivor`, floor: "VM create and boot, the build, the forks' copies and boots, the slowest candidate's own run, the edit's rebuild" },
      { key: "s9.next", label: "after keeping the winner: an edit, live in the surviving fork (railway_up fork=<label>)", floor: "the api's rebuild and pre-deploy command in the fork" },
      { key: "s9.job", label: `ask → ${S9_FORKS} verdicts → winner kept`, floor: "VM create and boot, the api's build, the copies of the sandbox (one at a time) and their boots, the slowest candidate's own run" },
      { key: "s9.forks", label: `of which: ${S9_FORKS} forks asked for → all ${S9_FORKS} online`, floor: "the platform's copies and the forks' boots" },
      { key: "s9.sweep", label: `of which: railway_sweep, ${S9_FORKS} candidates → ${S9_FORKS} verdicts`, floor: "the slowest candidate's own run" },
    ],
  },
];

// ---- commits: what code a number was measured on ------------------------------------------------------------------

function commitOf(dir: string, paths: string[]): { head: string; branch: string; subject: string; dirtyFiles: number; dirtyHash: string } {
  const git = (...args: string[]) => (spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim();
  const dirty = git("status", "--porcelain", "--", ...paths).split("\n").filter(Boolean);
  const hash = dirty.length ? (spawnSync("sh", ["-c", `git -C ${JSON.stringify(dir)} diff HEAD -- ${paths.map(path => JSON.stringify(path)).join(" ")} | shasum | cut -c1-10`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim() : "";
  return { head: git("rev-parse", "--short=10", "HEAD"), branch: git("branch", "--show-current"), subject: git("log", "-1", "--format=%s").slice(0, 90), dirtyFiles: dirty.length, dirtyHash: hash };
}
const commitsNow = () => ({ railwayLocal: commitOf(REPO, ["mcp", "src", "bin"]), monorepo: commitOf(MONOREPO, ["packages/backboard"]) });

// =====================================================================================================================
// The parent: one child per board and run, history appended.
// =====================================================================================================================

if (argv.includes("--model-reference")) {
  modelReference();
  process.exit(0);
}

if (!argv.includes("--child")) {
  const only = option("--only", BOARDS.map(board => board.id).join(","))
    .split(",")
    .map(name => name.trim().toUpperCase())
    .filter(name => BOARDS.some(board => board.id === name));
  const runs = Math.max(1, Number(option("--runs", "1")) || 1);
  const reportFile = join(REPORTS, argv.includes("--report") ? `bench-boards-${option("--report", "extra").replace(/[^a-z0-9-]+/gi, "-")}.json` : "bench-boards.json");
  const note = option("--note", "");
  // How the agent reaches the workspace. "old": the local-edit model (a checkout on this machine, followed into the
  // sandbox). Doors A (the host's agent runs in the sandbox) and B (agent outside, through workspace tools) do not
  // exist yet: the seam is here so their rounds land in the same history, in their own columns.
  // Door B is the default (decision workspace-is-the-only-path): the child sets RAILWAY_MCP_WORKSPACE=1 and
  // RLOCAL_WORKSPACE=1 and makes every edit with railway_read / railway_edit / railway_write. --door old replays the
  // local-edit model as before, for a baseline. A board not yet adapted to door B says so and fails without measuring.
  const door = option("--door", "B");
  if (door !== "old" && door !== "B") {
    console.log(`--door ${door}: not built. Door A needs the replay's edits and checks to be made inside the sandbox by an agent running there. --door B (the workspace tools, the default) and --door old (the local-edit model) can be measured.`);
    process.exit(2);
  }
  mkdirSync(REPORTS, { recursive: true });
  const startedAt = new Date();
  const roundId = `r${startedAt.toISOString().replace(/[-:.TZ]/g, "").slice(2, 12)}`;
  const round: any = { id: roundId, door, startedAt: startedAt.toISOString(), finishedAt: null, config: { only, runs }, ...(note ? { note } : {}), commitsAtStart: commitsNow(), boards: {} };
  const save = () => {
    const file = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : { suite: "bench-boards", what: "Scripted replays of the nine storyboards, no model in the loop (test/bench/boards.ts). One history entry per invocation.", history: [] };
    file.updatedAt = new Date().toISOString();
    file.specs = Object.fromEntries(BOARDS.map(board => [board.id, board]));
    file.healthyPaceMs = { ...(file.healthyPaceMs ?? {}), ...healthy };
    const at = file.history.findIndex((entry: any) => entry.id === roundId);
    if (at >= 0) file.history[at] = round;
    else file.history.push(round);
    writeFileSync(reportFile, `${JSON.stringify(file, null, 1)}\n`);
  };
  // The host (decision host-pace-2, and the quiet rule): a run during which the quiet file stopped being this run's is
  // HOST SHARED; one in which a sandbox's pace at its up's start was over 1.5 times the healthy value of its size, or
  // this machine swapped heavily, is HOST SLOW. Neither is put on the board: it is kept under `notQuoted`, with why.
  // The healthy value of a size is the least start mark seen on it (a 1-vCPU's is about 22 ms), kept in the report.
  const PACE_LIMIT = 1.5;
  const healthy: Record<string, number> = { "1": 22 };
  for (const file of new Set([reportFile, join(REPORTS, "bench-boards.json")])) {
    try {
      for (const [cpus, ms] of Object.entries(JSON.parse(readFileSync(file, "utf8")).healthyPaceMs ?? {})) if (Number(ms) > 0) healthy[cpus] = Math.min(healthy[cpus] ?? Infinity, Number(ms));
    } catch {
      // No report yet.
    }
  }
  const startsOf = (result: any): Array<{ cpus: string; ms: number; id: string }> => (result.host?.paces ?? []).filter((pace: any) => pace.at === "start" && pace.first).map((pace: any) => ({ cpus: String(pace.cpus), ms: Number(pace.ms), id: String(pace.id) }));
  const learn = (result: any): void => {
    // Only a run that was this run's throughout teaches a size's healthy value.
    if (result.host?.shared) return;
    for (const pace of startsOf(result)) if (pace.ms > 0) healthy[pace.cpus] = Math.min(healthy[pace.cpus] ?? Infinity, pace.ms);
  };
  const hostMark = (result: any): string | undefined => {
    if (result.host?.shared) return `HOST SHARED: ${result.host.shared}`;
    const slow = startsOf(result).filter(pace => healthy[pace.cpus] !== undefined && pace.ms > healthy[pace.cpus]! * PACE_LIMIT);
    const why = [...(slow.length ? [`the pace at an up's start reached ${Math.max(...slow.map(pace => pace.ms))} ms on a ${slow[0]!.cpus}-vCPU sandbox against a healthy ${healthy[slow[0]!.cpus]}`] : []), ...(result.host?.swapping ? [String(result.host.swapping)] : [])];
    return why.length ? `HOST SLOW: ${why.join(" and ")}` : undefined;
  };
  const stopOnFail = argv.includes("--stop-on-fail");
  let stopping = false;
  let current: ReturnType<typeof spawn> | undefined;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      stopping = true;
      current?.kill("SIGTERM");
    });
  const tmp = mkdtempSync(join(tmpdir(), "bench-boards-"));
  // Four other agents edit this working tree while a round runs, and a half-saved file breaks every tool. So each
  // board runs from a snapshot of the commit at HEAD when it starts (git archive, without docs/, in test/.tmp/bench),
  // with this benchmark's own files copied in: the number belongs to a commit, not to whatever was on disk.
  // --working-tree measures the tree as it is (uncommitted changes and all; the diff's hash is recorded).
  const snapshot = (): { runner: string; env: NodeJS.ProcessEnv } => {
    if (argv.includes("--working-tree")) return { runner: join(HERE, "boards.ts"), env: { ...process.env, BENCH_DOOR: door } };
    // --commit <sha>: measure that commit instead of HEAD (a baseline taken after the fact, or a bisect).
    const wanted = option("--commit", "HEAD");
    const git = (...args: string[]) => (spawnSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).stdout ?? "").trim();
    const head = wanted === "HEAD" ? commitOf(REPO, ["mcp", "src", "bin"]) : { head: git("rev-parse", "--short=10", wanted), branch: "", subject: git("log", "-1", "--format=%s", wanted).slice(0, 90), dirtyFiles: 0, dirtyHash: "" };
    if (!head.head) throw new Error(`no such commit: ${wanted}`);
    const root = join(REPO, "test", ".tmp", "bench");
    const dir = join(root, `snap-${head.head}`);
    mkdirSync(root, { recursive: true });
    for (const name of readdirSync(root)) if (name.startsWith("snap-") && name !== `snap-${head.head}`) rmSync(join(root, name), { recursive: true, force: true });
    if (!existsSync(join(dir, "package.json"))) {
      mkdirSync(dir, { recursive: true });
      const made = spawnSync("sh", ["-c", `git -C ${JSON.stringify(REPO)} archive ${head.head} -- . ':(exclude)docs' | tar -x -C ${JSON.stringify(dir)} && cp -Rc ${JSON.stringify(join(REPO, "node_modules"))} ${JSON.stringify(join(dir, "node_modules"))} && mkdir -p ${JSON.stringify(join(dir, "test", ".tmp"))} && ln -s ${JSON.stringify(join(REPO, "test", ".tmp", "ship"))} ${JSON.stringify(join(dir, "test", ".tmp", "ship"))}`], { encoding: "utf8" });
      if (made.status !== 0) throw new Error(`could not snapshot HEAD: ${made.stderr}`);
    }
    mkdirSync(join(dir, "test", "bench"), { recursive: true });
    for (const name of readdirSync(HERE).filter(entry => entry.endsWith(".ts"))) cpSync(join(HERE, name), join(dir, "test", "bench", name));
    return { runner: join(dir, "test", "bench", "boards.ts"), env: { ...process.env, BENCH_DOOR: door, BENCH_COMMITS: JSON.stringify({ railwayLocal: { ...head, dirtyFiles: 0, dirtyHash: "", snapshot: true }, monorepo: commitOf(MONOREPO, ["packages/backboard"]) }) } };
  };
  for (let run = 1; run <= runs && !stopping; run += 1) {
    for (const id of only) {
     // A run marked for the host is repeated once (the coordinator's rule), then the round goes on with what it has.
     // BENCH_HOST_ATTEMPTS raises that: the run is repeated inside the same round until one is not marked, that many times at most.
     for (let attempt = 1; attempt <= Math.max(2, Number(process.env.BENCH_HOST_ATTEMPTS) || 2); attempt += 1) {
      if (stopping) break;
      const out = join(tmp, `${id}-${run}-${attempt}.json`);
      console.log(`\n######## ${id} run ${run}/${runs}${attempt > 1 ? ` (again, attempt ${attempt}: the one before was marked for the host)` : ""}  (${BOARDS.find(board => board.id === id)!.title})`);
      const code: number = await new Promise(resolve => {
        const from = snapshot();
        current = spawn(process.execPath, [...NODE_ARGS, from.runner, "--child", id, "--out", out, ...(argv.includes("--keep-tree") ? ["--keep-tree"] : [])], { stdio: "inherit", env: from.env });
        current.on("close", status => resolve(status ?? 1));
      });
      let result: any;
      try {
        result = JSON.parse(readFileSync(out, "utf8"));
      } catch {
        result = { board: id, ok: false, crashed: `the child exited ${code} without a result`, steps: [], measures: {}, poles: {}, totalMs: 0, commits: commitsNow(), startedAt: new Date().toISOString() };
      }
      learn(result);
      const marked = hostMark(result);
      if (marked) {
        result.notQuoted = marked;
        ((round.notQuoted ??= {})[id] ??= []).push(result);
        console.log(`NOT ON THE BOARD  ${id} run ${run}: ${marked}`);
      } else (round.boards[id] ??= { runs: [] }).runs.push(result);
      save();
      if (!result.ok && stopOnFail) {
        console.log(`\n${id} run ${run} failed and --stop-on-fail was given: the round stops here`);
        stopping = true;
      }
      if (!marked) break;
     }
    }
  }
  // A size's healthy pace may have been learnt after a run was judged: judge the round's runs once more.
  for (const id of only) {
    const board = round.boards[id];
    if (!board) continue;
    for (const result of [...board.runs]) {
      const marked = hostMark(result);
      if (!marked) continue;
      result.notQuoted = marked;
      board.runs.splice(board.runs.indexOf(result), 1);
      ((round.notQuoted ??= {})[id] ??= []).push(result);
      console.log(`NOT ON THE BOARD  ${id} (${result.run}), judged at the round's end: ${marked}`);
    }
  }
  round.finishedAt = new Date().toISOString();
  save();
  rmSync(tmp, { recursive: true, force: true });
  console.log(`\n======== bench-boards ${roundId}: ${Math.round((Date.now() - startedAt.getTime()) / 1000)} s`);
  for (const id of only) {
    const list: any[] = round.boards[id]?.runs ?? [];
    const spec = BOARDS.find(board => board.id === id)!;
    const totals = list.filter(entry => entry.ok).map(entry => entry.totalMs);
    console.log(`${id} ${spec.title.padEnd(30)} ${list.filter(entry => entry.ok).length}/${list.length} ok   board total ${totals.length ? (median(totals) / 1000).toFixed(1) : "-"} s`);
    for (const measure of spec.measures) {
      const values = list.map(entry => entry.measures?.[measure.key]).filter(Boolean);
      if (!values.length) continue;
      const ms = values.map((value: any) => value.ms);
      console.log(`     ${(median(ms) / 1000).toFixed(1).padStart(7)} s  (floor ${(median(values.map((value: any) => value.floorMs)) / 1000).toFixed(1)} s${ms.length > 1 ? `; min ${(Math.min(...ms) / 1000).toFixed(1)}, max ${(Math.max(...ms) / 1000).toFixed(1)}` : ""})  ${measure.label}`);
    }
    for (const entry of list) for (const line of entry.notes ?? []) console.log(`     note: ${line}`);
    for (const entry of list) if (entry.crashed) console.log(`     CRASHED: ${String(entry.crashed).slice(0, 300)}`);
    for (const entry of list) console.log(`     host (${entry.run}): ${entry.host?.said ?? "not recorded"}`);
    for (const entry of round.notQuoted?.[id] ?? []) console.log(`     NOT ON THE BOARD (${entry.run}, ${entry.ok ? "ok" : "failed"}, board total ${(entry.totalMs / 1000).toFixed(1)} s): ${entry.notQuoted}; ${entry.host?.said ?? ""}`);
  }
  console.log(`report: ${reportFile.replace(REPO, ".")}`);
  process.exit([...Object.values(round.boards), ...Object.values(round.notQuoted ?? {}).map(runs => ({ runs }))].every((board: any) => board.runs.every((entry: any) => entry.ok)) ? 0 : 1);
}

// =====================================================================================================================
// The child: one board, once.
// =====================================================================================================================

const BOARD = BOARDS.find(board => board.id === argv[argv.indexOf("--child") + 1])!;
const OUT = option("--out", join(tmpdir(), `bench-board-${BOARD.id}.json`));
// The door, said explicitly in both switches before any module of the product is loaded (after the flip of decision
// workspace-is-the-only-path an unset switch means the workspace model, so the old path is asked for with "0").
// B: the workspace model, every edit made through the workspace tools; S8 (the local job with no Railway file) runs
// on the workspace daemon too and keeps its edits in the local directory, which is that job's workspace; S4 starts no
// sandbox and no daemon, so the switches change nothing in it. old: the local-edit model, for a baseline.
const DOOR: "B" | "old" = process.env.BENCH_DOOR === "old" ? "old" : "B";
const WORKSPACE = DOOR === "B";
Object.assign(process.env, WORKSPACE ? { RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1" } : { RAILWAY_MCP_WORKSPACE: "0", RLOCAL_WORKSPACE: "0" });

let lockHeld = false;
const lockBegan = Date.now();
for (;;) {
  try {
    mkdirSync(LOCK);
    lockHeld = true;
    break;
  } catch {
    if (Date.now() - lockBegan < 3000 || Math.floor((Date.now() - lockBegan) / 60_000) !== Math.floor((Date.now() - lockBegan - 3000) / 60_000)) console.log(`      waiting for ${LOCK} (someone else's run holds it)`);
    await sleep(3000);
  }
}
// docs/DIRECTIVES.md, "Running on raildev": say what holds it. Other agents' runs go on in the other slots (coordinator,
// 2026-12-06), so this run takes one slot of its own (2 or 3 before 1, which the multi-fork stories have first call
// on) and holds the quiet file over the board; it no longer waits for the slots to be empty.
writeFileSync(join(LOCK, "owner"), `test/bench/boards.ts ${BOARD.id} (scoreboard timing run, pid ${process.pid}), since ${new Date().toISOString()}\n`);
let slot: string | undefined;
for (const waited = Date.now(); !slot; ) {
  for (const candidate of (process.env.BENCH_SLOTS ?? "2,3,1").split(",").map(n => `/tmp/raildev-slot-${n.trim()}`)) {
    try {
      mkdirSync(candidate);
      writeFileSync(join(candidate, "owner"), `sandbox-client agent (test/bench/boards.ts ${BOARD.id}, scoreboard timing run)\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
      slot = candidate;
      break;
    } catch {
      // Held by someone else.
    }
  }
  if (slot) break;
  if (Date.now() - waited > 60 * 60_000) {
    console.log("      no slot came free in an hour: this board was not run");
    try {
      rmSync(join(LOCK, "owner"), { force: true });
      rmdirSync(LOCK);
    } catch {}
    process.exit(3);
  }
  await sleep(3000);
}
console.log(`      holding ${slot}`);
const lockWaitMs = Date.now() - lockBegan;
function releaseLock(): void {
  if (slot) {
    try {
      rmSync(join(slot, "owner"), { force: true });
      rmdirSync(slot);
    } catch {
      // Gone already.
    }
    slot = undefined;
  }
  if (!lockHeld) return;
  try {
    rmSync(join(LOCK, "owner"), { force: true });
    rmdirSync(LOCK);
  } catch {
    // Gone already.
  }
  lockHeld = false;
}

const commits = process.env.BENCH_COMMITS ? JSON.parse(process.env.BENCH_COMMITS) : commitsNow();
const startedAt = new Date();
const RUN = `bb${startedAt.toISOString().replace(/[-:.TZ]/g, "").slice(4, 14)}`;
const MARKS = join(mkdtempSync(join(tmpdir(), "bench-boards-marks-")), "marks.jsonl");
writeFileSync(MARKS, "");
process.env.RLOCAL_TIMING_FILE = MARKS;

const { domainOf, fixture, httpsGetAsync, prepareCopy, recordOf, verifySourceRetried } = await import("../loops/lib.ts");
const { deleteTemplate, destroySandbox, listTemplates, liveSandboxes, mintToken, sandboxRoom } = await import("../../src/raildev.ts");
const { execIn, useTarget } = await import("../../src/sandbox.ts");
const { stopFollowing } = await import("../../src/watch.ts");
const { hostSwap, swapDelta } = await import("../harness/host-swap.ts");
const { hashOf: workspaceHash } = await import("../../src/workspace.ts");

// ---- the host over this board: the quiet file, each sandbox's pace, this machine's swap ---------------------------------

const QUIET_FILE = "/tmp/raildev-quiet";
const QUIET_MINE = `${process.env.HARNESS_AGENT ?? "sandbox-client aded9891fcff06d66"} pid ${process.pid} test/bench/boards.ts ${BOARD.id} ${new Date().toISOString()}\n`;
const HEAVY_SWAP_PER_SECOND = 500;
const quietSaid = (): string | undefined => {
  try {
    return readFileSync(QUIET_FILE, "utf8");
  } catch {
    return undefined;
  }
};
const host: { slot?: string; quietWaitMs?: number; quietMine?: boolean; shared?: string; swapping?: string; paces: Array<{ id: string; cpus: number; at: string; ms: number; first: boolean }>; swap?: unknown; said?: string } = { slot, paces: [] };
let quietWatch: ReturnType<typeof setInterval> | undefined;
let quietBegan = 0;
let swapBefore: ReturnType<typeof hostSwap> | undefined;
/** Made only when it is not there (another's is waited for, never overwritten). */
async function takeQuiet(): Promise<void> {
  const waitBegan = Date.now();
  for (;;) {
    try {
      writeFileSync(QUIET_FILE, QUIET_MINE, { flag: "wx" });
      break;
    } catch {
      if (Date.now() - waitBegan > 20 * 60_000) throw new Error(`${QUIET_FILE} was another's for 20 minutes (${(quietSaid() ?? "a file that went away").replace(/\s+/g, " ").slice(0, 120)}); this board was not started`);
      await sleep(1000);
    }
  }
  quietBegan = Date.now();
  host.quietWaitMs = quietBegan - waitBegan;
  host.quietMine = true;
  swapBefore = hostSwap();
  quietWatch = setInterval(() => {
    const now = quietSaid();
    if (now !== QUIET_MINE && !host.shared) {
      host.quietMine = false;
      host.shared = `the quiet file stopped being this run's ${((Date.now() - quietBegan) / 1000).toFixed(1)} s into the board (${now === undefined ? "removed" : `replaced by: ${now.replace(/\s+/g, " ").slice(0, 120)}`})`;
    }
  }, 500);
}
/** Removed only if it is still this run's. */
function releaseQuiet(): void {
  if (!quietBegan) return;
  if (quietWatch) clearInterval(quietWatch);
  quietWatch = undefined;
  const now = quietSaid();
  if (now !== QUIET_MINE && !host.shared) {
    host.quietMine = false;
    host.shared = `the quiet file was not this run's at the board's end (${now === undefined ? "removed" : `replaced by: ${now.replace(/\s+/g, " ").slice(0, 120)}`})`;
  }
  if (now === QUIET_MINE) rmSync(QUIET_FILE, { force: true });
  if (swapBefore) {
    const swap = swapDelta(swapBefore, hostSwap());
    host.swap = swap;
    const rate = Math.max(swap.swapinsPerSecond ?? 0, swap.swapoutsPerSecond ?? 0);
    if (swap.read && rate >= HEAVY_SWAP_PER_SECOND) host.swapping = `this machine swapped ${rate} pages a second over the board`;
  }
  const firsts = host.paces.filter(pace => pace.at === "start" && pace.first);
  host.said = `${slot ?? "no slot"}; quiet file ${host.shared ? `NOT this run's throughout (${host.shared})` : "this run's throughout"}; pace at each sandbox's first up's start ${firsts.map(pace => `${pace.ms} ms (${pace.cpus} vCPU)`).join(", ") || "not read"}${host.swapping ? `; ${host.swapping}` : ""}`;
  quietBegan = 0;
}
process.on("exit", () => {
  if (quietSaid() === QUIET_MINE) rmSync(QUIET_FILE, { force: true });
  releaseLock();
});

// ---- marks ----------------------------------------------------------------------------------------------------------

interface Mark {
  ts: number;
  pid?: number;
  phase: string;
  [detail: string]: unknown;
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

// ---- steps, measures, floors ----------------------------------------------------------------------------------------

interface Step {
  n: number;
  name: string;
  tool?: string;
  pole: Pole;
  ms: number;
  /** The part that is the platform, or the real build or command itself. */
  floorMs: number;
  floor?: string;
  /** Sandbox exec sessions and API requests this step made from this machine (from the marks). */
  execs: number;
  execMs: number;
  gqls: number;
  gqlMs: number;
  ok: boolean;
  /** Not measured in this run: read from an earlier report. */
  recorded?: boolean;
  /**
   * A railway_write call only: did a pre-deploy command run for the generation this call made? From the daemon's
   * record of that generation in the call's own reply (or in the status that ended its wait), never from the step's
   * name. Absent when no record of that generation said (the ledger's write bound then fails on the call).
   */
  preDeploy?: boolean;
  measures: string[];
  says?: string;
  detail?: Record<string, unknown>;
}
const steps: Step[] = [];
const notes: string[] = [];
const openMeasures = new Set<string>();
const facts: Record<string, unknown> = {};
const begin = (...keys: string[]) => keys.forEach(key => openMeasures.add(key));
const end = (...keys: string[]) => keys.forEach(key => openMeasures.delete(key));
function note(text: string): void {
  notes.push(text);
  console.log(`NOTE  ${text}`);
}

function record(name: string, pole: Pole, ms: number, extra: Partial<Step> & { window?: [number, number] } = {}): Step {
  const { window, ...rest } = extra;
  const marks = window ? hostMarks(window[0], window[1] + 20) : [];
  const execs = marks.filter(mark => mark.phase === "exec");
  const gqls = marks.filter(mark => mark.phase === "gql");
  const step: Step = {
    n: steps.length + 1,
    name,
    pole,
    ms: Math.max(0, Math.round(ms)),
    floorMs: 0,
    execs: execs.length,
    execMs: execs.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0),
    gqls: gqls.length,
    gqlMs: gqls.reduce((sum, mark) => sum + Number(mark.ms ?? 0), 0),
    ok: true,
    measures: [...openMeasures],
    ...rest,
  };
  step.floorMs = Math.max(0, Math.min(step.ms, Math.round(step.floorMs)));
  steps.push(step);
  console.log(`${step.ok ? "STEP " : "FAIL "} ${String(step.n).padStart(2)} ${(step.ms / 1000).toFixed(1).padStart(7)} s  floor ${(step.floorMs / 1000).toFixed(1).padStart(6)}  ${step.pole.padEnd(18)} ${step.name}${step.says ? `  → ${step.says.slice(0, 110)}` : ""}`);
  return step;
}
/** A floor found after the step was recorded (the sandbox's own events are read off the clock). */
function setFloor(step: Step, ms: number, what: string): void {
  step.floorMs = Math.max(0, Math.min(step.ms, Math.round(ms)));
  step.floor = what;
}

// ---- the MCP server, called directly --------------------------------------------------------------------------------

type Result = { content: Array<{ text: string }>; structuredContent?: any; isError?: boolean };
let call: (name: string, input?: Record<string, unknown>) => Promise<Result>;
const words = (result: Result): string => result.content[0]?.text ?? "";
// In the workspace model a result may open with the home line ("Your workspace is sandbox …"); the state line follows it.
const HOME_LINE = /^Your workspace is /;
const headline = (result: Result): string => {
  const lines = words(result).split("\n");
  return (lines.find(line => line.trim() && !HOME_LINE.test(line)) ?? lines[0]!).slice(0, 160);
};

let projectDir = "";
let fx: ReturnType<typeof fixture>;
const created = new Set<string>();
const templates = new Set<string>();
const localInstances = new Set<string>();
const boxOf = (id: string) => ({ id, project: fx.projectId, environment: fx.environmentId, domains: {} });
function track(): void {
  const now = projectDir ? recordOf(projectDir) : undefined;
  for (const id of [now?.id, ...(now?.forks ?? []).map(fork => fork.id)]) if (id) created.add(id);
}

/** The `up:pace` marks of every sandbox of this board not read yet (one small exec each, between steps: off the clock). Never fails a run. */
const paceRead = new Set<string>();
async function notePaces(): Promise<void> {
  const now = projectDir ? recordOf(projectDir) : undefined;
  const ids = [now?.id, ...(now?.forks ?? []).map(fork => fork.id)].filter((id): id is string => Boolean(id) && !paceRead.has(id!));
  await Promise.all(
    ids.map(async id => {
      const ran = await execIn(projectDir, boxOf(id), `nproc; grep '"phase":"up:pace"' /work/.rlocal-timing.jsonl 2>/dev/null | tail -n 40`, { timeoutMs: 30_000 }).catch(() => undefined);
      if (!ran) return;
      const cpus = Number(/^\s*(\d+)\s*$/m.exec(ran.output)?.[1] ?? 0);
      let first = true;
      for (const line of ran.output.split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const mark = JSON.parse(line) as { at?: string; ms?: number; ts?: number };
          if (!Number.isFinite(Number(mark.ms))) continue;
          // A sandbox started from a template carries the template's timing file: a mark from before this board
          // began is the saved sandbox's, not this host's now (found on the dev-loop round: every run read the same
          // 21.5 ms as its first start).
          if (Number(mark.ts) < startedAt.getTime()) continue;
          host.paces.push({ id, cpus, at: String(mark.at ?? "?"), ms: Number(mark.ms), first: mark.at === "start" && first });
          if (mark.at === "start") first = false;
          paceRead.add(id);
        } catch {
          // Cut short.
        }
      }
    }),
  );
}

/** One tool call as a step. */
async function tool(name: string, input: Record<string, unknown>, pole: Pole, as?: string, expectError = false): Promise<{ result: Result; step: Step; began: number; ended: number }> {
  const began = Date.now();
  let result: Result;
  try {
    result = await call(name, input);
  } catch (error) {
    result = { content: [{ text: `threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
  }
  const ended = Date.now();
  await sleep(30);
  track();
  const step = record(as ?? name, pole, ended - began, { tool: name, window: [began, ended], ok: expectError || result.isError !== true, says: headline(result) });
  return { result, step, began, ended };
}

/** The state the status names: the first "<project>: STATE" (on the first line, or after the workspace model's home line). */
// The headline is "<project>: STATE" or, on local Docker since instances are named, "<project> (instance <id>): STATE".
const stateOf = (result: Result): string | undefined => /(?:^|\n|\. )[\w.-]+(?: \([^()\n]*\))?: (READY|STARTING|FAILED|STOPPED)\b/.exec(words(result))?.[1];
const SETTLED = (result: Result): boolean => stateOf(result) === "READY" || stateOf(result) === "FAILED";
const isReady = (result: Result): boolean => stateOf(result) === "READY";

const STATUS_UNREAD_MS = 3 * 60_000;
// BENCH_STATUS_UNCHANGED_MIN: for a proof whose builds may sit in one state for longer (the whole app on the smallest size).
const STATUS_UNCHANGED_MS = (Number(process.env.BENCH_STATUS_UNCHANGED_MIN) || 5) * 60_000;
/** How an agent waits: railway_status with wait_seconds, again and again. */
async function statusUntil(what: string, minutes: number, input: Record<string, unknown>, done: (result: Result) => boolean): Promise<{ result: Result; at: number; calls: number; began: number }> {
  const began = Date.now();
  // A wait holds the host's quiet file, so it never waits long on nothing (07:07Z on 12-07: half an hour for a READY this bench
  // could not read). Two guards: a status with no state this bench can read for 3 minutes, and a status that says the same
  // thing (numbers aside) for 5 minutes, both end the wait at once with what the status said.
  let readAt = began;
  let changedAt = began;
  let said = "";
  for (let calls = 1; ; calls += 1) {
    let result: Result;
    try {
      result = await call("railway_status", { ...input, wait_seconds: 15 });
    } catch (error) {
      result = { content: [{ text: `threw: ${error instanceof Error ? error.message : String(error)}` }], isError: true };
    }
    track();
    if (done(result)) return { result, at: Date.now(), calls, began };
    const now = Date.now();
    if (stateOf(result)) readAt = now;
    const saying = words(result).replace(/\d+(\.\d+)?/g, "#");
    if (saying !== said) [said, changedAt] = [saying, now];
    if (now - readAt > STATUS_UNREAD_MS) throw new Error(`${what}: no state could be read from the status for ${Math.round((now - readAt) / 60_000)} min (the bench's own fault if a state is there); last status: ${words(result).slice(0, 400)}`);
    if (now - changedAt > STATUS_UNCHANGED_MS) throw new Error(`${what}: the status said the same thing for ${Math.round((now - changedAt) / 60_000)} min; last status: ${words(result).slice(0, 400)}`);
    if (Date.now() - began > minutes * 60_000) throw new Error(`${what} did not happen in ${minutes} min; last status: ${words(result).slice(0, 400)}`);
    if (result.isError) await sleep(5000);
    else if (Date.now() - began < calls * 700) await sleep(700);
  }
}

// ---- inside the sandbox: what the build and the pre-deploy command themselves took ---------------------------------------

interface RemoteEvent {
  ts: string;
  stage: string;
  service?: string;
  ms?: number;
  cached?: boolean;
  skipped?: boolean;
  unchanged?: boolean;
  run?: string;
}
async function remoteEvents(id: string): Promise<RemoteEvent[]> {
  const ran = await execIn(projectDir, boxOf(id), `cat /work/${basename(projectDir)}/.railway/local/events.ndjson 2>/dev/null`, { timeoutMs: 60_000 }).catch(() => ({ output: "" }));
  const events: RemoteEvent[] = [];
  for (const line of ran.output.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Cut short.
    }
  }
  return events;
}
/** Of the last `count` applies in the sandbox: builds run side by side (the longest counts), pre-deploy commands one after the other. */
function workOf(events: RemoteEvent[], count = 1): { buildMs: number; preDeployMs: number; runs: number; what: string } {
  const runIds = [...new Set(events.filter(event => event.stage === "up-start" && event.run).map(event => event.run!))].slice(-count);
  let buildMs = 0;
  let preDeployMs = 0;
  const parts: string[] = [];
  for (const id of runIds) {
    const mine = events.filter(event => event.run === id);
    const builds = mine.filter(event => event.stage === "built" && event.skipped !== true && event.service);
    const pre = mine.filter(event => event.stage === "pre-deploy-end");
    buildMs += Math.max(0, ...builds.map(event => event.ms ?? 0));
    preDeployMs += pre.reduce((sum, event) => sum + (event.ms ?? 0), 0);
    if (count === 1) parts.push(...builds.map(event => `build of ${event.service} ${((event.ms ?? 0) / 1000).toFixed(1)} s`), ...pre.map(event => `pre-deploy of ${event.service ?? "?"} ${((event.ms ?? 0) / 1000).toFixed(1)} s`));
  }
  return { buildMs, preDeployMs, runs: runIds.length, what: count === 1 ? parts.join(", ") || "nothing was built" : `${runIds.length} applies: builds ${(buildMs / 1000).toFixed(1)} s, pre-deploy commands ${(preDeployMs / 1000).toFixed(1)} s` };
}

async function publicGet(url: string, seconds = 20): Promise<{ status: number; body: string; ms: number }> {
  const began = Date.now();
  const got = await httpsGetAsync(url, seconds).catch(() => ({ status: 0, body: "" }));
  return { status: got.status, body: got.body, ms: Date.now() - began };
}

/** One GET kept whole: the status, the response's head (status line and headers) and its body. Never asked twice. */
function wholeGet(url: string, seconds = 20): Promise<{ status: number; head: string; body: string; ms: number }> {
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn("curl", ["-s", "-i", "-m", String(seconds), "-w", "\n%{http_code}", url], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", chunk => (out += chunk));
    child.on("close", () => {
      const cut = out.lastIndexOf("\n");
      const text = cut >= 0 ? out.slice(0, cut) : "";
      const split = text.search(/\r?\n\r?\n/);
      resolve({ status: Number(out.slice(cut + 1)) || 0, head: split >= 0 ? text.slice(0, split) : text, body: split >= 0 ? text.slice(split).trim() : "", ms: Date.now() - began });
    });
    child.on("error", () => resolve({ status: 0, head: "", body: "", ms: Date.now() - began }));
  });
}

// ---- bring-up: railway_up, then railway_status until it settles -------------------------------------------------------

interface BringUp {
  ready: boolean;
  result: Result;
  up: Step;
  wait?: Step;
}
async function bringUp(input: Record<string, unknown>, options: { pole?: Pole; as?: string; statusInput?: Record<string, unknown>; minutes?: number; sandbox?: boolean } = {}): Promise<BringUp> {
  const pole = options.pole ?? "first bring-up";
  const sandbox = options.sandbox ?? true;
  const t0 = Date.now();
  const started = await call("railway_up", input);
  if (started.isError) {
    const failed = record(`${options.as ?? "railway_up"}: refused`, pole, Date.now() - t0, { tool: "railway_up", ok: false, says: headline(started), window: [t0, Date.now()] });
    throw new Error(`railway_up refused: ${words(started).slice(0, 400)} (step ${failed.n})`);
  }
  const settled = await statusUntil(`${options.as ?? "railway_up"}: READY or FAILED`, options.minutes ?? 30, options.statusInput ?? {}, SETTLED);
  // What the person is told of the data, word for word (the status's own lines), kept with the run.
  const dataSaid = words(settled.result).split("\n").filter(line => /^\s*data: |^DATA: /.test(line)).map(line => line.trim().slice(0, 600));
  if (dataSaid.length) ((facts.dataLines ??= []) as string[]).push(...dataSaid);
  // How the start says it began, word for word: the first lines of the start job's own log on this machine.
  if (sandbox) ((facts.upFirstLines ??= []) as Array<{ as: string; lines: string[] }>).push({ as: options.as ?? "railway_up", lines: upFirstLines(t0) });
  track();
  await sleep(250);
  const marks = hostMarks(t0);
  const cli = marks.filter(mark => mark.phase === "cli:start" && mark.command === "sandbox up").at(-1);
  const mine = marks.filter(mark => cli && mark.pid === cli.pid);
  const exit = mine.find(mark => mark.phase === "cli:exit");
  const jobEnd = sandbox && exit && exit.ts <= settled.at ? exit.ts : settled.at;
  // The platform's part, on this machine's clock: sandbox asked for → first exec answers in it.
  const asked = mine.find(mark => mark.phase === "create:request");
  const reachable = mine.filter(mark => mark.phase === "vm:reachable" || mark.phase === "docker:ready").at(-1);
  const platformMs = asked && reachable ? Math.max(0, reachable.ts - asked.ts) : 0;
  const up = record(`${options.as ?? "railway_up"} → the start job is done${sandbox ? "" : " (local Docker)"}`, pole, jobEnd - t0, { tool: "railway_up", window: [t0, jobEnd], ok: isReady(settled.result) || undefined === undefined, says: headline(settled.result), detail: { platformMs, statusCalls: settled.calls } });
  let wait: Step | undefined;
  if (settled.at - jobEnd > 0) wait = record(`railway_status ×${settled.calls}: the answer after the job was done`, "waiting for ready", settled.at - jobEnd, { tool: "railway_status", window: [jobEnd, settled.at], says: `${settled.calls} call(s) with wait_seconds=15 over the whole start` });
  if (sandbox) {
    const id = recordOf(projectDir)?.id;
    const work = id ? workOf(await remoteEvents(id)) : { buildMs: 0, preDeployMs: 0, what: "no sandbox recorded", runs: 0 };
    setFloor(up, platformMs + work.buildMs + work.preDeployMs, `${platformMs ? `platform (sandbox asked for → first exec answers) ${(platformMs / 1000).toFixed(1)} s; ` : ""}${work.what}`);
    up.detail = { ...up.detail, buildMs: work.buildMs, preDeployMs: work.preDeployMs };
    await notePaces();
  }
  return { ready: isReady(settled.result), result: settled.result, up, wait };
}

// ---- the follower: an edit saved here, followed into the sandbox -----------------------------------------------------------

const followStatus = (): any => {
  try {
    return JSON.parse(readFileSync(join(projectDir, ".railway", "local", "follow.sandbox-raildev.json"), "utf8"));
  } catch {
    return undefined;
  }
};
async function followerIdle(minutes = 5): Promise<boolean> {
  const until = Date.now() + minutes * 60_000;
  let quietSince = 0;
  while (Date.now() < until) {
    const status = followStatus();
    if (status?.state === "watching") {
      quietSince ||= Date.now();
      if (Date.now() - quietSince > 1500) return true;
    } else quietSince = 0;
    await sleep(200);
  }
  return false;
}
const nonce = () => `b${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
function setHealthNonce(value: string): void {
  const file = join(projectDir, "apps", "api", "src", "index.ts");
  const source = readFileSync(file, "utf8");
  const next = /bench: "[^"]*"/.test(source) ? source.replace(/bench: "[^"]*"/, `bench: "${value}"`) : source.replace("return json({ ok, ...checks, replica }", `return json({ ok, ...checks, replica, bench: "${value}" }`);
  if (next === source) throw new Error("launchpad's api no longer has the health() this benchmark edits");
  writeFileSync(file, next);
}
function setWebMarker(value: string): void {
  const file = join(projectDir, "apps", "web", "views.js");
  const source = readFileSync(file, "utf8");
  const next = source.replace(/(<!-- bench:[a-z0-9]* -->)?<footer class="foot">/, `<!-- bench:${value} --><footer class="foot">`);
  if (next === source) throw new Error("launchpad's web no longer has the footer this benchmark edits");
  writeFileSync(file, next);
}
function addMigration(): { table: string; file: string } {
  const table = `bench_${nonce()}`;
  const dir = join(projectDir, "apps", "api", "migrations");
  const version = 900 + readdirSync(dir).filter(name => /^9\d\d_/.test(name)).length + 1;
  const file = join("apps", "api", "migrations", `${version}_${table}.sql`);
  writeFileSync(join(projectDir, file), `create table ${table} (id integer primary key, note text);\ninsert into ${table} values (1, 'bench');\n`);
  return { table, file };
}

/** One change to one file of the project: a replacement worked out from the file as it stands, or a whole new file. */
interface Change {
  path: string;
  make?: (source: string) => { old: string; new: string };
  content?: string;
}
const healthChange = (value: string): Change => ({
  path: "apps/api/src/index.ts",
  make: source => {
    const had = /bench: "[^"]*"/.exec(source)?.[0];
    if (had) return { old: had, new: `bench: "${value}"` };
    const anchor = "return json({ ok, ...checks, replica }";
    if (!source.includes(anchor)) throw new Error("launchpad's api no longer has the health() this benchmark edits");
    return { old: anchor, new: `return json({ ok, ...checks, replica, bench: "${value}" }` };
  },
});
const webChange = (value: string): Change => ({
  path: "apps/web/views.js",
  make: source => {
    const had = /(<!-- bench:[a-z0-9]* -->)?<footer class="foot">/.exec(source)?.[0];
    if (!had) throw new Error("launchpad's web no longer has the footer this benchmark edits");
    return { old: had, new: `<!-- bench:${value} --><footer class="foot">` };
  },
});
let migrationsMade = 0;
function migrationChange(): { table: string; change: Change } {
  const table = `bench_${nonce()}`;
  migrationsMade += 1;
  return { table, change: { path: `apps/api/migrations/${900 + migrationsMade}_${table}.sql`, content: `create table ${table} (id integer primary key, note text);\ninsert into ${table} values (1, 'bench');\n` } };
}
/** Each file of the sandbox this replay has read or changed: its text and its hash, as an agent holds them between calls. Keyed by fork and path. */
const inSandbox = new Map<string, { content: string; hash?: string }>();
/** One change through the workspace tools: railway_read once per file (for its hash), then railway_edit or railway_write. Each call is a step. */
async function changeInSandbox(change: Change, name: string, fork?: string): Promise<{ generation?: number; ended: number; ok: boolean; result: Result; wrote?: Step }> {
  const at = fork ? { fork } : {};
  const key = `${fork ?? ""}|${change.path}`;
  if (change.content !== undefined) {
    // Overwriting a file this replay holds needs its hash (the tool's rule); a new file has none.
    const over = inSandbox.get(key)?.hash;
    const wrote = await tool("railway_write", { path: change.path, content: change.content, ...(over ? { hash: over } : {}), ...at }, "edit→live", `${name}: railway_write`);
    const said = wrote.result.structuredContent ?? {};
    // Whether this write's generation ran a pre-deploy, as the reply's own record of that generation says it.
    const ran = preDeployRan(said.lastLive, said.generation);
    if (ran !== undefined) wrote.step.preDeploy = ran;
    // The result's structured part carries no hashes (they are in its words): the hash is the daemon's own function of the text.
    inSandbox.set(key, { content: change.content, hash: workspaceHash(change.content) });
    return { generation: said.generation, ended: wrote.ended, ok: said.ok === true, result: wrote.result, wrote: wrote.step };
  }
  let held = inSandbox.get(key);
  if (!held) {
    const read = await tool("railway_read", { path: change.path, ...at }, "edit→live", `${name}: railway_read (the file's hash, once per file)`);
    const hash: string | undefined = read.result.structuredContent?.files?.[0]?.hash;
    // The text: the base's as this replay last left it (a fork is a copy of the base), or the checkout's as it was sent up.
    const content = inSandbox.get(`|${change.path}`)?.content ?? readFileSync(join(projectDir, change.path), "utf8");
    if (!hash || workspaceHash(content) !== hash) throw new Error(`${change.path} in the sandbox${fork ? ` (fork ${fork})` : ""} is not the text this replay holds (its hash ${hash ?? "was not given"}, ours ${workspaceHash(content)}): ${headline(read.result)}`);
    held = { content, hash };
    inSandbox.set(key, held);
  }
  const made = change.make!(held.content);
  const edited = await tool("railway_edit", { path: change.path, old: made.old, new: made.new, hash: held.hash, ...at }, "edit→live", `${name}: railway_edit`);
  const said = edited.result.structuredContent ?? {};
  if (said.ok === true) {
    const content = held.content.replace(made.old, () => made.new);
    inSandbox.set(key, { content, hash: workspaceHash(content) });
  }
  return { generation: said.generation, ended: edited.ended, ok: said.ok === true, result: edited.result };
}
const BUILDING = /Generation \d+ is building/;
/**
 * Which each service was running when a result was written: "dev server", "restarts on edit" or "production image"
 * (decision edits-reach-a-dev-server; the daemon says it in /state and in an edit's result, both as `modes`). The
 * structured `modes` is taken when the tool's result passes it through, otherwise the fixed words are looked for in
 * the text, by service where a service is named on the same line. Undefined when a result
 * says neither (every result before the dev loop exists: each edit then built a production image).
 */
function modesIn(result: Result | undefined): Record<string, string> | undefined {
  if (!result) return undefined;
  const structured = result.structuredContent?.modes ?? result.structuredContent?.where?.modes;
  // An edit's result says a string per service; the daemon's /state says an object whose `mode` is that string (the daemon owner's fields).
  if (structured && typeof structured === "object") return Object.fromEntries(Object.entries(structured as Record<string, unknown>).map(([service, said]) => [service, typeof said === "string" ? said : String((said as { mode?: unknown } | null)?.mode ?? "unknown")]));
  const found: Record<string, string> = {};
  for (const line of words(result).split("\n")) {
    const mode = /\b(dev server|restarts on edit|production image)\b/.exec(line)?.[1];
    if (!mode) continue;
    const service = /^\s*(?:[·•*-]\s*)?([a-z][\w-]*)\b/.exec(line)?.[1] ?? "all";
    found[service] = mode;
  }
  return Object.keys(found).length ? found : undefined;
}
/** The modes of the edits of this board, in order: facts.editModes, beside facts.turns. */
const editModes: Array<{ edit: string; atEdit?: Record<string, string>; atReady?: Record<string, string>; confirmed?: unknown; confirmedNote?: string; saidAtVerify?: string; detection?: unknown; editSaid?: string; statusCalls?: number }> = [];
/**
 * railway_check as the agent calls it. Before a check the daemon puts every service on the production image of the
 * current generation; when the check's result says what that took (PROVISIONAL field: structuredContent.promotion.ms),
 * the promotion is its own step and the check's step is the rest.
 */
/**
 * How many workspace daemons the sandbox runs (one per workspace is the rule, held by daemon.lock): `pgrep -af` for
 * rlocal-daemon in the sandbox, the pattern bracketed so the asking shell is not counted. More or fewer than one line is a finding.
 */
async function noteDaemons(when: string): Promise<void> {
  const base = recordOf(projectDir);
  if (!base?.id) return;
  const ran = await execIn(projectDir, boxOf(base.id), `pgrep -af '[r]local-daemon' | cut -c1-160; true`, { timeoutMs: 30_000 }).catch(error => ({ output: `not read: ${String(error).slice(0, 120)}` }));
  const lines = ran.output.split("\n").map(line => line.trim()).filter(line => /^\d+ /.test(line));
  const seen = ((facts.daemons ??= []) as Array<{ when: string; n: number; lines: string[] }>);
  seen.push({ when, n: lines.length, lines: lines.length ? lines : [ran.output.trim().slice(0, 160) || "no line"] });
  if (lines.length !== 1) note(`FINDING: ${lines.length} rlocal-daemon process line(s) in the sandbox ${when} (exactly one expected)`);
}

/** The first lines of the newest start-job log written since `since` under this checkout's state (colour codes removed); what is kept says how the sandbox began. */
function upFirstLines(since: number): string[] {
  const logs: Array<{ file: string; at: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const file = join(dir, name);
      if (name.endsWith(".log") && /up/.test(name)) { try { logs.push({ file, at: statSync(file).mtimeMs }); } catch { /* gone */ } }
      else if (depth < 4 && !name.includes(".")) walk(file, depth + 1);
    }
  };
  walk(join(projectDir, ".railway"), 0);
  const newest = logs.filter(log => log.at >= since - 1000).sort((x, y) => y.at - x.at)[0];
  if (!newest) return ["no start-job log found"];
  let text = "";
  try { text = readFileSync(newest.file, "utf8").slice(0, 32 * 1024); } catch { return ["start-job log not readable"]; }
  const lines = text.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map(line => line.trim()).filter(Boolean);
  const said = lines.filter(line => /started from|starting from nothing|automatic template|forked from|resum/i.test(line)).slice(0, 8);
  return (said.length ? said : lines.slice(0, 6)).map(line => line.slice(0, 700));
}

/** The production set's containers right after a check: each one's start time and the first healthy probe still in Docker's kept log (at most five probes are kept). Not a timed step. */
async function noteSet(as: string, promotion: unknown): Promise<void> {
  const base = recordOf(projectDir);
  if (!base?.id) return;
  const asked = new Date().toISOString();
  const ran = await execIn(projectDir, boxOf(base.id), `for c in $(docker ps -a --format '{{.Names}}' | grep -- '-v-'); do docker inspect --format '{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{.State.StartedAt}}|{{if .State.Health}}{{.State.Health.Status}}|{{range .State.Health.Log}}{{.End}}={{.ExitCode}},{{end}}{{else}}no healthcheck|{{end}}' $c; done; true`, { timeoutMs: 30_000 }).catch(error => ({ output: `not read: ${String(error).slice(0, 160)}` }));
  const containers = ran.output.split("\n").map(line => line.trim()).filter(line => line.includes("|")).map(line => {
    const [name, image, status, startedAt, health, log] = line.split("|");
    const probes = (log ?? "").split(",").filter(Boolean).map(each => each.split("="));
    return { name: (name ?? "").replace(/^\//, ""), image, status, startedAt, health, firstHealthyKept: probes.find(probe => probe[1] === "0")?.[0], probesKept: probes.length };
  });
  ((facts.checks ??= []) as unknown[]).push({ as, asked, promotion: promotion ?? "none in this check's result", containers: containers.length ? containers : ran.output.trim().slice(0, 300) || "no set container" });
}

async function check(as?: string): Promise<void> {
  const ran = await tool("railway_check", {}, "verification", as);
  await noteSet(as ?? "railway_check", ran.result.structuredContent?.promotion);
  const promotion = Number(ran.result.structuredContent?.promotion?.ms);
  if (Number.isFinite(promotion) && promotion > 0) {
    const ms = Math.min(ran.step.ms, Math.round(promotion));
    ran.step.ms -= ms;
    ran.step.name = `${ran.step.name} (after the promotion)`;
    record(`${as ?? "railway_check"}: promotion to the production image before the check`, "verification", ms, { tool: "railway_check", window: [ran.began, ran.began + ms], detail: { promotion: ran.result.structuredContent?.promotion } });
  }
}

interface Edit {
  name: string;
  /** Door old: the edit saved in the checkout on this machine. */
  write(): void;
  /** Door B: the same edit, as changes made in the sandbox through the workspace tools. */
  changes?: Change[];
  fork?: string;
  /** Words that appear at this public address once the edit is live. */
  live?: { url: string; has: string | ((got: { status: number; body: string }) => boolean) };
  /** The agent's own check after it is told READY. */
  verify?: () => Promise<{ ok: boolean; says: string }>;
  verifyName?: string;
  /** Wait with railway_status the way the agent does (false: only watch the public address). */
  agentStatus?: boolean;
  floor?: boolean;
  statusInput?: Record<string, unknown>;
}
/** One edit through the follower: save → live on the public address → railway_status says READY → verified. */
/**
 * One edit through door B: railway_edit / railway_write → live on the public address → railway_status says READY with
 * no generation building → verified. No checkout on this machine is written and no follower is involved.
 */
async function editInSandbox(edit: Edit): Promise<{ ok: boolean; liveMs: number }> {
  if (!edit.changes?.length) throw new Error(`${edit.name}: this edit is not adapted to door B yet (it has no changes to make through the workspace tools)`);
  const base = recordOf(projectDir)!;
  const t0 = Date.now();
  let liveAt: number | undefined;
  let polling = Boolean(edit.live);
  const poller = (async () => {
    while (polling) {
      const got = await httpsGetAsync(edit.live!.url, 5).catch(() => ({ status: 0, body: "" }));
      if (typeof edit.live!.has === "string" ? got.status === 200 && got.body.includes(edit.live!.has) : edit.live!.has(got)) {
        liveAt = Date.now();
        return;
      }
      await sleep(150);
    }
  })();
  let sent = true;
  let generation: number | undefined;
  let ended = t0;
  const modes: (typeof editModes)[number] = { edit: edit.name };
  const editStates: string[] = [];
  /** This edit's railway_write steps and the generation each made: one whose reply did not say whether a pre-deploy ran is asked again of the status that ends the wait. */
  const writes: Array<{ step: Step; generation?: number }> = [];
  editModes.push(modes);
  facts.editModes = editModes;
  try {
    for (const change of edit.changes) {
      const did = await changeInSandbox(change, edit.name, edit.fork);
      if (did.wrote) writes.push({ step: did.wrote, generation: did.generation });
      modes.atEdit = modesIn(did.result) ?? modes.atEdit;
      // What the edit's own result says of its generation (structuredContent.edit: "live" when every service it
      // touches is confirmed live; "building", "syncing", "unconfirmed" or "failed" otherwise; absent from an older
      // server), with the daemon's record for it. The agent reads this, and asks for a status only when it is not "live".
      const said = did.result.structuredContent ?? {};
      editStates.push(typeof said.edit === "string" ? said.edit : "none");
      if (said.edit === "live" && said.lastLive) modes.confirmed = said.lastLive;
      sent &&= did.ok;
      generation = did.generation ?? generation;
      ended = did.ended;
    }
  } catch (error) {
    polling = false;
    await poller;
    throw error;
  }
  const deadline = Date.now() + 12 * 60_000;
  let statusAt: number | undefined;
  let statusCalls = 0;
  // A confirmed save needs no status call: the edit's result said its generation is live in every service it touches.
  const confirmedByEdit = sent && editStates.length > 0 && editStates.every(state => state === "live");
  modes.editSaid = editStates.join(", ");
  if (confirmedByEdit) statusAt = ended;
  if (sent && edit.agentStatus !== false && !confirmedByEdit) {
    // The agent's wait when the edit did not confirm itself (a build was started, or it is still being made live):
    // railway_status until it says READY and names no generation still building.
    for (;;) {
      const result = await call("railway_status", { ...(edit.statusInput ?? {}), ...(edit.fork ? { fork: edit.fork } : {}), wait_seconds: 15 }).catch(() => ({ content: [{ text: "" }], isError: true }) as Result);
      statusCalls += 1;
      if (isReady(result) && !BUILDING.test(words(result))) {
        statusAt = Date.now();
        modes.atReady = modesIn(result);
        // How the daemon says this generation went live (lastLive: sync or build, and per service how the edit was
        // confirmed: reload seen, restarted, served on request, not confirmed), and how each service's dev command
        // was found (modes[svc].key / found / chosen): the daemon's own words, kept whole.
        const said = result.structuredContent ?? {};
        // The status reads the daemon's last live record, which may still be the generation before this edit's (seen
        // on a new migration file: READY, nothing building, and the record one edit old): then it is not this edit's.
        const last = said.lastLive as { generation?: number } | undefined;
        // A write whose own reply did not say (it returned before its generation was live): the same record, of exactly its generation.
        for (const write of writes) {
          const ran = write.step.preDeploy === undefined ? preDeployRan(last, write.generation) : undefined;
          if (ran !== undefined) write.step.preDeploy = ran;
        }
        if (last && (generation === undefined || (last.generation ?? -1) >= generation)) modes.confirmed = last;
        else if (last) modes.confirmedNote = `the status that ended the wait still carried generation ${last.generation}'s record, not generation ${generation}'s; what the verification's answer said of it is under saidAtVerify`;
        if (said.modes && typeof said.modes === "object") modes.detection = Object.fromEntries(Object.entries(said.modes as Record<string, any>).map(([service, mode]) => [service, { mode: mode?.mode, chosen: mode?.chosen, key: mode?.key, found: mode?.found, command: mode?.command }]));
        break;
      }
      if (Date.now() > deadline) break;
      await sleep(400);
    }
  }
  modes.statusCalls = statusCalls;
  const liveDeadline = Date.now() + (sent ? 90_000 : 0);
  while (edit.live && liveAt === undefined && Date.now() < liveDeadline) await sleep(100);
  polling = false;
  await poller;
  const seenAt = edit.live ? liveAt : statusAt;
  const ok = sent && seenAt !== undefined && (edit.agentStatus === false || statusAt !== undefined);
  let floored: Step;
  if (edit.live) {
    floored = record(`${edit.name}: edit made → live on the public address (150 ms poll)`, "edit→live", Math.max(0, (seenAt ?? Date.now()) - ended), { window: [ended, seenAt ?? Date.now()], ok, says: generation === undefined ? undefined : `generation ${generation}`, detail: { generation, fromFirstCallMs: (seenAt ?? Date.now()) - t0, modes } });
    if (statusCalls > 0 && statusAt !== undefined && seenAt !== undefined && statusAt > seenAt) record(`${edit.name}: railway_status ×${statusCalls} says READY, nothing building`, "waiting for ready", statusAt - seenAt, { tool: "railway_status", window: [seenAt, statusAt] });
  } else {
    floored = record(confirmedByEdit ? `${edit.name}: the edit's own result says it is live (no railway_status call)` : `${edit.name}: railway_status ×${statusCalls} says READY, nothing building (the query after it is what shows the generation applied)`, "edit→live", Math.max(0, (statusAt ?? Date.now()) - ended), { ...(confirmedByEdit ? {} : { tool: "railway_status" }), window: [ended, statusAt ?? Date.now()], ok, says: generation === undefined ? undefined : `generation ${generation}`, detail: { generation, modes } });
  }
  if (edit.verify) {
    const began = Date.now();
    const verdict = await edit.verify();
    record(`${edit.name}: ${edit.verifyName ?? "verified"}`, "verification", Date.now() - began, { window: [began, Date.now()], ok: verdict.ok, says: verdict.says });
    if (modes.confirmedNote && verdict.says) modes.saidAtVerify = verdict.says;
  }
  if (edit.floor !== false) {
    const work = workOf(await remoteEvents(base.id));
    setFloor(floored, work.buildMs + work.preDeployMs, work.what);
  }
  return { ok, liveMs: (seenAt ?? Date.now()) - t0 };
}

async function followEdit(edit: Edit): Promise<{ ok: boolean; liveMs: number }> {
  if (DOOR === "B") return editInSandbox(edit);
  if (!(await followerIdle())) note(`${edit.name}: the follower was not watching before the edit (state ${followStatus()?.state ?? "no status file"})`);
  const before = followStatus();
  const base = recordOf(projectDir)!;
  const t0 = Date.now();
  edit.write();
  let liveAt: number | undefined;
  let polling = Boolean(edit.live);
  const poller = (async () => {
    while (polling) {
      const got = await httpsGetAsync(edit.live!.url, 5).catch(() => ({ status: 0, body: "" }));
      if (typeof edit.live!.has === "string" ? got.status === 200 && got.body.includes(edit.live!.has) : edit.live!.has(got)) {
        liveAt = Date.now();
        return;
      }
      await sleep(150);
    }
  })();
  const applied = (): boolean => {
    const status = followStatus();
    return status?.state === "watching" && status.applies > (before?.applies ?? 0) && Date.parse(status.last?.at ?? "") >= t0;
  };
  const deadline = Date.now() + 12 * 60_000;
  let statusAt: number | undefined;
  let statusCalls = 0;
  if (edit.agentStatus !== false) {
    // The agent's wait: railway_status until it says READY for the code that was saved.
    for (;;) {
      const result = await call("railway_status", { ...(edit.statusInput ?? {}), wait_seconds: 15 }).catch(() => ({ content: [{ text: "" }], isError: true }) as Result);
      statusCalls += 1;
      if (applied() && isReady(result)) {
        statusAt = Date.now();
        break;
      }
      if (Date.now() > deadline) break;
      await sleep(400);
    }
  } else {
    while (!applied() && !(edit.live && liveAt !== undefined) && Date.now() < deadline) await sleep(100);
  }
  const appliedAt = applied() ? Date.parse(followStatus().last.at) : undefined;
  const liveDeadline = Date.now() + 90_000;
  while (edit.live && liveAt === undefined && Date.now() < liveDeadline) await sleep(100);
  polling = false;
  await poller;
  const seenAt = edit.live ? liveAt : appliedAt;
  const last = followStatus()?.last;
  const ok = seenAt !== undefined && (edit.agentStatus === false || statusAt !== undefined) && last?.ok !== false;
  const liveStep = record(`${edit.name}: save → ${edit.live ? "live on the public address (150 ms poll)" : "applied in the sandbox (the follower's own record)"}`, "edit→live", (seenAt ?? Date.now()) - t0, { window: [t0, seenAt ?? Date.now()], ok, says: last?.summary ? String(last.summary).slice(0, 140) : undefined, detail: { followerMs: last?.ms, appliedAfterMs: appliedAt ? appliedAt - t0 : null } });
  if (statusAt !== undefined && seenAt !== undefined && statusAt > seenAt) record(`${edit.name}: railway_status ×${statusCalls} says READY for the saved code`, "waiting for ready", statusAt - seenAt, { tool: "railway_status", window: [seenAt, statusAt] });
  if (edit.verify) {
    const began = Date.now();
    const verdict = await edit.verify();
    record(`${edit.name}: ${edit.verifyName ?? "verified"}`, "verification", Date.now() - began, { window: [began, Date.now()], ok: verdict.ok, says: verdict.says });
  }
  if (edit.floor !== false) {
    const work = workOf(await remoteEvents(base.id));
    setFloor(liveStep, work.buildMs + work.preDeployMs, work.what);
  }
  return { ok, liveMs: (seenAt ?? Date.now()) - t0 };
}

// ---- teardown --------------------------------------------------------------------------------------------------------

async function goneAll(ids: string[], minutes = 14): Promise<{ ms: number; left: string[] }> {
  const began = Date.now();
  let left = ids;
  let resendAt = Date.now() + 180_000;
  while (left.length && Date.now() - began < minutes * 60_000) {
    const live = await liveSandboxes(fx.environmentId).then(list => new Set(list.map(sandbox => sandbox.id)), () => undefined);
    if (live) left = left.filter(id => live.has(id));
    if (!left.length) break;
    if (Date.now() > resendAt) {
      for (const id of left) await destroySandbox(id, fx.environmentId).catch(() => {});
      resendAt = Date.now() + 180_000;
    }
    await sleep(1000);
  }
  return { ms: Date.now() - began, left };
}
/** railway_down destroy=true, then until the platform lists none of them. Never part of a job measure. */
async function tearDown(): Promise<void> {
  const saved = recordOf(projectDir);
  if (!saved?.id) return;
  const ids = [saved.id, ...(saved.forks ?? []).map(fork => fork.id)];
  await notePaces();
  const held = [...openMeasures];
  end(...held);
  await tool("railway_down", { destroy: true, target: "sandbox" }, "teardown", `railway_down destroy=true (${ids.length} sandbox(es))`);
  const gone = await goneAll(ids);
  const step = record("PLATFORM: the sandboxes leave the live list (1 s poll here)", "teardown", gone.ms, { ok: gone.left.length === 0 });
  setFloor(step, gone.ms, "the platform's own removal");
}

/** One exec session that runs nothing: the floor under every exec a tool makes. Off the clock. */
async function execFloor(): Promise<void> {
  const id = recordOf(projectDir)?.id;
  if (!id) return;
  const samples: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    const began = Date.now();
    await execIn(projectDir, boxOf(id), "true", { timeoutMs: 60_000 }).catch(() => undefined);
    samples.push(Date.now() - began);
  }
  facts.execFloorMs = median(samples);
  facts.execFloorSamplesMs = samples;
}

// =====================================================================================================================
// The boards
// =====================================================================================================================

const SANDBOX = { target: "sandbox" };
const apiUrl = (path: string, saved = recordOf(projectDir)) => `https://${domainOf(saved, "api")}${path}`;
const webUrl = (path: string, saved = recordOf(projectDir)) => `https://${domainOf(saved, "web")}${path}`;
async function curl(name: string, url: string, good: (got: { status: number; body: string }) => boolean, pole: Pole = "verification"): Promise<{ status: number; body: string }> {
  const got = await publicGet(url);
  record(name, pole, got.ms, { tool: "curl", ok: good(got), says: `HTTP ${got.status}, ${got.body.length} bytes` });
  return got;
}
async function mustBeReady(up: BringUp, what: string): Promise<void> {
  if (!up.ready) {
    up.up.ok = false;
    throw new Error(`${what} did not reach READY: ${words(up.result).slice(0, 500)}`);
  }
}

/**
 * Where a door-B call's time goes, per call (BENCH_CALLS). Each round: ten api source edits (railway_edit, which holds
 * the wait for its own generation), each followed by the verifying request on the public address (curl's own phase
 * times, a new connection each, as an agent's curl is), a query in db (railway_run), and a read of a small file (a
 * request that asks no work of the daemon: the floor of one request). For each tool call: its whole time in the MCP
 * server (callTool to its result), each request it sent up the held stream with that request's round trip
 * (connection.ts `stream:reply`), and what the daemon says of its own work where it says it (an edit's lastLive.ms;
 * a run's own duration when its reply carries one). MCP's own share is the whole minus the requests' round trips;
 * the stream's share of a request is its round trip minus the daemon's work.
 */
async function callBreakdown(rounds: number): Promise<void> {
  const base = recordOf(projectDir)!;
  const apiHealth = `https://${domainOf(base as never, "api")}/health`;
  const timed = async (name: string, input: Record<string, unknown>) => {
    const began = Date.now();
    const result = await call(name, input).catch(error => ({ content: [{ text: String(error) }], isError: true }) as Result);
    const ended = Date.now();
    await sleep(30);
    const requests = hostMarks(began, ended + 25).filter(mark => mark.phase === "stream:reply").map(mark => ({ route: String((mark as any).route ?? "?"), ms: Number((mark as any).ms ?? 0) }));
    return { result, ms: ended - began, requests, requestsMs: requests.reduce((sum, request) => sum + request.ms, 0), ok: !result.isError };
  };
  const curlPhases = (url: string): Promise<Record<string, number>> =>
    new Promise(resolve => {
      const child = spawn("curl", ["-s", "-o", "/dev/null", "--max-time", "20", "-w", "%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{http_code}", url], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", chunk => (out += chunk));
      child.on("close", () => {
        const [dns = 0, tcp = 0, tls = 0, first = 0, total = 0, code = 0] = out.trim().split(/\s+/).map(Number);
        resolve({ dnsMs: Math.round(dns * 1000), tcpMs: Math.round((tcp - dns) * 1000), tlsMs: Math.round((tls - tcp) * 1000), serverMs: Math.round((first - tls) * 1000), bodyMs: Math.round((total - first) * 1000), totalMs: Math.round(total * 1000), status: code });
      });
      child.on("error", () => resolve({ totalMs: -1 }));
    });
  const read = await timed("railway_read", { path: "apps/api/src/index.ts" });
  let content = readFileSync(join(projectDir, "apps/api/src/index.ts"), "utf8");
  let hash: string | undefined = read.result.structuredContent?.files?.[0]?.hash;
  if (!hash || workspaceHash(content) !== hash) throw new Error("the api's source in the sandbox is not the text this measurement holds");
  const all: Array<Record<string, unknown>> = [];
  for (let round = 1; round <= rounds; round += 1) {
    for (let turn = 1; turn <= 10; turn += 1) {
      const value = nonce();
      const made = healthChange(value).make!(content);
      const edit = await timed("railway_edit", { path: "apps/api/src/index.ts", old: made.old, new: made.new, hash });
      const said = edit.result.structuredContent ?? {};
      if (said.ok === true) {
        content = content.replace(made.old, () => made.new);
        hash = workspaceHash(content);
      }
      const synced = Object.values((said.lastLive?.synced ?? {}) as Record<string, { ms?: number; printedAfterMs?: number; how?: string }>)[0];
      const curl = await curlPhases(apiHealth);
      const got = await publicGet(apiHealth);
      const query = await timed("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users"` });
      const floor = await timed("railway_read", { path: "apps/web/package.json" });
      all.push({
        round,
        turn,
        edit: { ms: edit.ms, ok: said.ok === true, state: said.edit, requests: edit.requests, mcpMs: edit.ms - edit.requestsMs, daemonMs: said.lastLive?.ms, how: synced?.how, printedAfterMs: synced?.printedAfterMs, streamMs: typeof said.lastLive?.ms === "number" ? edit.requestsMs - said.lastLive.ms : undefined },
        curl: { ...curl, seen: got.body.includes(value), nodeGetMs: got.ms },
        query: { ms: query.ms, ok: query.ok, requests: query.requests, mcpMs: query.ms - query.requestsMs },
        read: { ms: floor.ms, ok: floor.ok, requests: floor.requests, mcpMs: floor.ms - floor.requestsMs },
      });
      record(`calls ${round}.${turn}: railway_edit ${edit.ms} ms, curl ${curl.totalMs} ms, railway_run ${query.ms} ms, railway_read ${floor.ms} ms`, "edit→live", edit.ms + (curl.totalMs ?? 0) + query.ms + floor.ms, { ok: said.ok === true && said.edit === "live" && got.body.includes(value) && query.ok && floor.ok });
    }
  }
  // What the ~315 ms of each exchange is (cheap reads, no product code). (a) One curl, the same URL twice: the second
  // transfer rides the first's connection, so the handshake and the request are told apart. (b) The same GET from
  // inside the sandbox to its own router on localhost: what the app and the router take with no path at all.
  const twice = (url: string): Promise<Array<Record<string, number>>> =>
    new Promise(resolve => {
      const child = spawn("curl", ["-s", "-o", "/dev/null", "-o", "/dev/null", "--max-time", "30", "-w", "%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{num_connects}\\n", url, url], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", chunk => (out += chunk));
      child.on("close", () =>
        resolve(
          out.trim().split("\n").map(line => {
            const [dns = 0, tcp = 0, tls = 0, first = 0, total = 0, connects = 0] = line.trim().split(/\s+/).map(Number);
            return { newConnections: connects, dnsMs: Math.round(dns * 1000), tcpMs: Math.round(tcp * 1000), tlsDoneMs: Math.round(tls * 1000), firstByteMs: Math.round(first * 1000), totalMs: Math.round(total * 1000) };
          }),
        ),
      );
      child.on("error", () => resolve([]));
    });
  const reused: Array<Array<Record<string, number>>> = [];
  for (let turn = 0; turn < 10; turn += 1) reused.push(await twice(apiHealth));
  const host = new URL(apiHealth).host;
  const inside = await execIn(projectDir, boxOf(base.id), `for i in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null --max-time 10 -w '%{time_connect} %{time_starttransfer} %{time_total} %{http_code}\\n' -H 'Host: ${host}' http://127.0.0.1:80/health; done`, { timeoutMs: 60_000 }).catch(error => ({ output: `not read: ${String(error).slice(0, 160)}` }));
  const insideRows = inside.output.split("\n").map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 4 && row.every(Number.isFinite)).map(([tcp, first, total, status]) => ({ tcpMs: Math.round(tcp! * 10000) / 10, firstByteMs: Math.round(first! * 10000) / 10, totalMs: Math.round(total! * 10000) / 10, status: status! }));
  const mid = (values: number[]): number | null => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null);
  facts.path = {
    what: "one curl, the same URL twice (first transfer on a new connection, second on the same one), ten times; and the same GET from inside the sandbox to its own router on 127.0.0.1:80, ten times; medians in ms",
    newConnection: { tlsDoneMs: mid(reused.map(pair => pair[0]?.tlsDoneMs ?? NaN).filter(Number.isFinite)), firstByteMs: mid(reused.map(pair => pair[0]?.firstByteMs ?? NaN).filter(Number.isFinite)), totalMs: mid(reused.map(pair => pair[0]?.totalMs ?? NaN).filter(Number.isFinite)) },
    sameConnection: { newConnections: mid(reused.map(pair => pair[1]?.newConnections ?? NaN).filter(Number.isFinite)), firstByteMs: mid(reused.map(pair => pair[1]?.firstByteMs ?? NaN).filter(Number.isFinite)), totalMs: mid(reused.map(pair => pair[1]?.totalMs ?? NaN).filter(Number.isFinite)) },
    insideTheSandbox: { n: insideRows.length, firstByteMs: mid(insideRows.map(row => row.firstByteMs)), totalMs: mid(insideRows.map(row => row.totalMs)), status: insideRows[0]?.status, ...(insideRows.length ? {} : { notRead: inside.output.slice(-200) }) },
    each: { reused, inside: insideRows },
  };
  const median = (values: number[]): number | null => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null);
  const of = (pick: (row: any) => unknown): number[] => all.map(pick).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const perRound = (pick: (row: any) => unknown) => Array.from({ length: rounds }, (_, index) => median(all.filter(row => row.round === index + 1).map(pick).filter((value): value is number => typeof value === "number")));
  facts.calls = {
    what: "medians over every call (and per round) in ms; each round is ten calls of each kind on one sandbox",
    rounds,
    n: all.length,
    edit: { ms: median(of(row => row.edit.ms)), perRound: perRound(row => row.edit.ms), requestsMs: median(of(row => row.edit.requests.reduce((sum: number, request: any) => sum + request.ms, 0))), requestsPerCall: median(of(row => row.edit.requests.length)), routes: [...new Set(all.flatMap(row => (row.edit as any).requests.map((request: any) => request.route)))], daemonMs: median(of(row => row.edit.daemonMs)), printedAfterMs: median(of(row => row.edit.printedAfterMs)), streamMs: median(of(row => row.edit.streamMs)), mcpMs: median(of(row => row.edit.mcpMs)) },
    curl: { totalMs: median(of(row => row.curl.totalMs)), perRound: perRound(row => row.curl.totalMs), dnsMs: median(of(row => row.curl.dnsMs)), tcpMs: median(of(row => row.curl.tcpMs)), tlsMs: median(of(row => row.curl.tlsMs)), serverMs: median(of(row => row.curl.serverMs)), bodyMs: median(of(row => row.curl.bodyMs)), nodeGetMs: median(of(row => row.curl.nodeGetMs)) },
    query: { ms: median(of(row => row.query.ms)), perRound: perRound(row => row.query.ms), requestsMs: median(of(row => row.query.requests.reduce((sum: number, request: any) => sum + request.ms, 0))), requestsPerCall: median(of(row => row.query.requests.length)), routes: [...new Set(all.flatMap(row => (row.query as any).requests.map((request: any) => request.route)))], mcpMs: median(of(row => row.query.mcpMs)) },
    read: { ms: median(of(row => row.read.ms)), perRound: perRound(row => row.read.ms), requestsMs: median(of(row => row.read.requests.reduce((sum: number, request: any) => sum + request.ms, 0))), requestsPerCall: median(of(row => row.read.requests.length)), routes: [...new Set(all.flatMap(row => (row.read as any).requests.map((request: any) => request.route)))], mcpMs: median(of(row => row.read.mcpMs)) },
    each: all,
  };
}

/**
 * BENCH_WHOLE=1 (a proof, not the board): the whole app (no slice, every service), db forked, on BENCH_SIZE, with a
 * check after an edit, a second check, and an edit after the checks. The sandbox's MemAvailable is sampled each second
 * from inside, from the moment it can be reached. Nothing is fixed here: whatever a tool says is kept word for word in
 * facts.whole, a stage that fails is recorded and the story goes on to the next, and the sandbox is torn down at the end.
 */
async function wholeApp(): Promise<void> {
  const size = process.env.BENCH_SIZE?.trim() || "small";
  const whole: Record<string, unknown> = { size, slice: "the whole app (no only), db forked" };
  facts.whole = whole;
  const said = (result: Result, n = 1500) => words(result).slice(0, n);
  const stage = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      whole[`${name}Failed`] = String(error instanceof Error ? error.message : error).slice(0, 2000);
      note(`FINDING: ${name} failed: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`);
    }
  };
  // The sampler: started by the first exec that reaches the machine, beside the bring-up.
  const MEM = "/tmp/bench-mem.log";
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const id = recordOf(projectDir)?.id;
      if (id) {
        const started = await execIn(projectDir, boxOf(id), `nohup sh -c 'while :; do echo "$(date +%s) $(awk "/MemAvailable/{print \\$2}" /proc/meminfo)"; sleep 1; done' > ${MEM} 2>/dev/null & echo started`, { timeoutMs: 120_000 }).catch(error => ({ output: `not started: ${String(error).slice(0, 160)}` }));
        if (/started/.test(started.output)) {
          whole.samplerStartedAt = new Date().toISOString();
          return;
        }
      }
      await sleep(1000);
    }
  })();
  const inside = async (command: string, timeoutMs = 60_000): Promise<string> => {
    const id = recordOf(projectDir)?.id;
    if (!id) return "no sandbox recorded";
    return (await execIn(projectDir, boxOf(id), command, { timeoutMs }).catch(error => ({ output: `not read: ${String(error).slice(0, 200)}` }))).output;
  };
  /** The lowest MemAvailable (MB) sampled between two moments of this machine's clock, how many samples, and the longest gap between samples (a stall). */
  const memory = async (from: number, to: number) => {
    const rows = (await inside(`cat ${MEM} 2>/dev/null | tail -n 4000`)).split("\n").map(line => line.trim().split(" ").map(Number)).filter(row => row.length === 2 && row.every(Number.isFinite));
    const within = rows.filter(([at]) => at! * 1000 >= from - 1000 && at! * 1000 <= to + 1000);
    const gaps = within.slice(1).map((row, index) => row[0]! - within[index]![0]!);
    return { samples: within.length, lowMB: within.length ? Math.round(Math.min(...within.map(row => row[1]!)) / 1024) : null, firstMB: within.length ? Math.round(within[0]![1]! / 1024) : null, lastMB: within.length ? Math.round(within.at(-1)![1]! / 1024) : null, longestGapS: gaps.length ? Math.max(...gaps) : null };
  };
  const health = async () => ({
    oomKilled: (await inside(`docker ps -aq | xargs -r docker inspect -f '{{.Name}} oom={{.State.OOMKilled}} status={{.State.Status}} restarts={{.RestartCount}}' 2>&1 | head -40`)).trim().split("\n"),
    dmesg: (await inside(`(dmesg 2>&1 || sudo -n dmesg 2>&1) | grep -iE 'out of memory|oom|killed process' | tail -n 12; true`)).trim().slice(0, 1500) || "no such line (or not readable)",
    total: (await inside(`awk '/MemTotal|SwapTotal|SwapFree/{print $1, int($2/1024) " MB"}' /proc/meminfo; nproc`)).trim().replace(/\n/g, "; "),
  });
  const lastEdit = () => {
    const mode = ((facts.editModes ?? []) as Array<Record<string, any>>).at(-1);
    const synced = mode?.confirmed?.synced ?? {};
    return { atEdit: mode?.atEdit, editSaid: mode?.editSaid, kind: mode?.confirmed?.kind, daemonMs: mode?.confirmed?.ms, how: Object.fromEntries(Object.entries(synced).map(([service, each]: [string, any]) => [service, `${each.how} (${each.ms} ms)`])), atReady: mode?.atReady, statusCalls: mode?.statusCalls };
  };
  const apiEdit = async (name: string) => {
    const value = nonce();
    const t0 = Date.now();
    const did = await followEdit({ name, write: () => setHealthNonce(value), changes: [healthChange(value)], live: { url: apiUrl("/health"), has: value }, verifyName: "curl the api: the new answer", verify: async () => ((await publicGet(apiUrl("/health"))).body.includes(value) ? { ok: true, says: "the new /health body" } : { ok: false, says: "the old body" }) });
    whole[name] = { ok: did.ok, liveMs: did.liveMs, wallMs: Date.now() - t0, ...lastEdit() };
  };
  const webEdit = async (name: string) => {
    const marker = nonce();
    const t0 = Date.now();
    const did = await followEdit({ name, write: () => setWebMarker(marker), changes: [webChange(marker)], live: { url: webUrl("/"), has: `bench:${marker}` }, verifyName: "curl the web: the new page", verify: async () => ((await publicGet(webUrl("/"))).body.includes(`bench:${marker}`) ? { ok: true, says: "the new home page" } : { ok: false, says: "the old page" }) });
    whole[name] = { ok: did.ok, liveMs: did.liveMs, wallMs: Date.now() - t0, ...lastEdit() };
  };
  const checkOnce = async (name: string) => {
    const ran = await tool("railway_check", {}, "verification", name);
    const content = ran.result.structuredContent ?? {};
    whole[name] = { wallMs: ran.ended - ran.began, isError: Boolean(ran.result.isError), promotion: content.promotion, check: content.check, memory: await memory(ran.began, ran.ended), ...(await health()), said: said(ran.result, 2500) };
  };

  const began = Date.now();
  let ready = false;
  await stage("bring-up", async () => {
    await tool("railway_plan", { ...SANDBOX, volumes: { db: "fork" } }, "first bring-up");
    const up = await bringUp({ ...SANDBOX, volumes: { db: "fork" }, size });
    ready = up.ready;
    whole.bringUp = { ready: up.ready, toReadyMs: Date.now() - began, jobMs: up.up.ms, detail: up.up.detail, said: said(up.result, 2500) };
    if (!up.ready) up.up.ok = false;
  });
  sampling = false;
  await sampler;
  whole.atReady = { memory: await memory(began, Date.now()), ...(await health()) };
  if (ready) {
    await noteDaemons("after the bring-up");
    await stage("edit api", () => apiEdit("edit 1: api source"));
    await stage("edit web", () => webEdit("edit 2: web source"));
    await stage("check 1", () => checkOnce("check 1: railway_check after an edit"));
    await stage("check 2", () => checkOnce("check 2: railway_check again"));
    await stage("edit after the checks", () => apiEdit("edit 3: api source, after the checks"));
    await stage("status", async () => {
      const status = await tool("railway_status", { ...SANDBOX }, "verification", "railway_status at the end");
      whole.statusAtEnd = { said: said(status.result, 3000), modes: status.result.structuredContent?.modes };
    });
    whole.overall = { memory: await memory(began, Date.now()), ...(await health()) };
    await noteDaemons("before the teardown");
  }
  await tearDown();
}

async function S1(): Promise<void> {
  if (process.env.BENCH_WHOLE) return wholeApp();
  const slice = { only: ["web", "api"], volumes: { db: "fork", cache: "fork" } };
  begin("s1.ready", "s1.story");
  await tool("railway_plan", { ...SANDBOX, ...slice }, "first bring-up");
  // BENCH_SIZE (a trial only: a board on another size is not the board): the sandbox's size, when the story is run to
  // measure something of the daemon's on a size the board does not use.
  const size = process.env.BENCH_SIZE?.trim();
  if (size) facts.size = `${size} (BENCH_SIZE: not the board's size)`;
  const up = await bringUp({ ...SANDBOX, ...slice, ...(size ? { size } : {}) });
  await mustBeReady(up, "S1's sandbox");
  await noteDaemons("after the bring-up");
  await check();
  await curl("curl the web's /health and home page", webUrl("/"), got => got.status === 200);
  end("s1.ready");
  await execFloor();

  // The loop at realistic length: ten edits in a row, each waited for with railway_status and verified the way the
  // thread did. The mix is the one the feature of last night's run needed (api source, web source, a migration):
  // api ×5, web ×3, migration ×2.
  // BENCH_CALLS=<rounds> (a measurement, not the board): instead of the story's ten edits, <rounds> rounds of ten
  // calls each of what a later turn is made of, on this one sandbox, each call broken into its parts.
  if (DOOR === "B" && process.env.BENCH_CALLS) {
    await callBreakdown(Math.max(1, Number(process.env.BENCH_CALLS) || 3));
    await tearDown();
    return;
  }
  // Before the first edit the agent finds where to make it, in the sandbox where the code is: one search for the
  // api's health answer and one listing of its migrations (ledger rows A15.10 and A15.11 read these two steps by
  // their tool). In the story, in no edit's measure.
  if (DOOR === "B") {
    const searched = await tool("railway_search", { pattern: "return json\\(\\{ ok", globs: ["apps/api/**/*.ts"] }, "verification", "railway_search: where the api answers /health");
    searched.step.ok = !searched.result.isError && Number(searched.result.structuredContent?.matches ?? 0) >= 1 && (searched.result.structuredContent?.files ?? []).includes("apps/api/src/index.ts");
    const listed = await tool("railway_list", { glob: "apps/api/migrations/*.sql" }, "verification", "railway_list: the api's migrations");
    listed.step.ok = !listed.result.isError && Number(listed.result.structuredContent?.entries ?? 0) >= 1;
  }
  const kinds = ["api", "web", "migration", "api", "api", "web", "api", "migration", "api", "web"] as const;
  // Edit 1 is the first edit after a check (the check above put every service on its production image): it is its own
  // measure already (s1.edit.api), and is named here so the board can set it beside the later api edits.
  facts.firstEditAfterCheck = { turn: 1, measure: "s1.edit.api", why: "railway_check ran just before it; the service goes back from its production image to its dev server" };
  facts.tenEdits = { mix: "api source ×5, web source ×3, new SQL migration ×2", order: kinds.join(", ") };
  const turns: Array<{ kind: string; ms: number; floorMs: number }> = [];
  const firstOf = new Set<string>();
  begin("s1.ten");
  for (const [index, kind] of kinds.entries()) {
    const from = steps.length;
    const first = !firstOf.has(kind);
    firstOf.add(kind);
    if (first) begin(`s1.edit.${kind}`);
    const turn = `edit ${index + 1}/10`;
    if (kind === "api") {
      const value = nonce();
      await followEdit({ name: `${turn}, api source`, write: () => setHealthNonce(value), changes: [healthChange(value)], live: { url: apiUrl("/health"), has: value }, verifyName: "curl the api: the new answer", verify: async () => ((await publicGet(apiUrl("/health"))).body.includes(value) ? { ok: true, says: "the new /health body" } : { ok: false, says: "the old /health body" }) });
    } else if (kind === "web") {
      const marker = nonce();
      await followEdit({ name: `${turn}, web source`, write: () => setWebMarker(marker), changes: [webChange(marker)], live: { url: webUrl("/"), has: `bench:${marker}` }, verifyName: "curl the web: the new page", verify: async () => ((await publicGet(webUrl("/"))).body.includes(`bench:${marker}`) ? { ok: true, says: "the new home page" } : { ok: false, says: "the old home page" }) });
    } else {
      let migration = { table: "", file: "" };
      const made = DOOR === "B" ? migrationChange() : undefined;
      if (made) migration = { table: made.table, file: made.change.path };
      await followEdit({
        name: `${turn}, new SQL migration`,
        write: () => (migration = addMigration()),
        ...(made ? { changes: [made.change] } : {}),
        verifyName: "railway_run in db: the table is there",
        verify: async () => {
          const ran = await call("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from ${migration.table}"` });
          return { ok: /(^|\n)\s*1\s*(\n|$)/.test(words(ran)), says: words(ran).replace(/\s+/g, " ").slice(-120) };
        },
      });
    }
    if (first) end(`s1.edit.${kind}`);
    const mine = steps.slice(from);
    turns.push({ kind, ms: mine.reduce((sum, step) => sum + step.ms, 0), floorMs: mine.reduce((sum, step) => sum + step.floorMs, 0) });
  }
  end("s1.ten");
  // One whole-file write that runs no migration (the ledger's write bound counts only writes that ran no pre-deploy,
  // and every write of the ten is a new migration): the api's source as this replay holds it, with a new health
  // value, overwritten with its hash. Outside the ten; in the story. Whether a pre-deploy ran is read from the
  // reply's record like any other write's (step.preDeploy), not taken from this step being a source file.
  if (DOOR === "B") {
    const path = "apps/api/src/index.ts";
    const held = inSandbox.get(`|${path}`)?.content;
    if (held === undefined) note("FINDING: the plain write was not made: this replay holds no text of the api's source after the ten edits");
    else {
      const value = nonce();
      const made = healthChange(value).make!(held);
      const from = steps.length;
      await followEdit({ name: "a write that runs no migration, api source (whole file)", write: () => setHealthNonce(value), changes: [{ path, content: held.replace(made.old, () => made.new) }], live: { url: apiUrl("/health"), has: value }, verifyName: "curl the api: the new answer", verify: async () => ((await publicGet(apiUrl("/health"))).body.includes(value) ? { ok: true, says: "the new /health body" } : { ok: false, says: "the old /health body" }) });
      const wrote = steps.slice(from).find(step => step.tool === "railway_write");
      facts.plainWrite = { path, bytes: held.length, step: wrote?.n, ms: wrote?.ms, preDeploy: wrote?.preDeploy ?? "not said by the reply or the status" };
      if (wrote?.preDeploy !== false) note(`FINDING: the write that should run no migration ${wrote?.preDeploy === true ? "ran a pre-deploy, by the daemon's record" : "has no record saying whether a pre-deploy ran"} (step ${wrote?.n})`);
    }
  }
  // What the daemon's refresh of the changes document costs here, with the ten edits in the workspace: the same
  // function on the same repository, run in the sandbox by its own rlocal five times (the daemon keeps no timing
  // file, so its own refreshes leave no mark). It runs on the daemon's event loop a moment after a generation is live.
  if (DOOR === "B") {
    const base = recordOf(projectDir);
    const script = `const fs = require("node:fs"); import("/opt/rlocal/src/state-feed.ts").then(feed => { const root = process.cwd(); const inputs = JSON.parse(fs.readFileSync(root + "/.railway/local/changes-inputs.json", "utf8")); let base; try { base = JSON.parse(fs.readFileSync("/work/.rlocal/seed.json", "utf8")).head; } catch {} const each = []; let doc; for (let turn = 0; turn < 5; turn += 1) { const began = performance.now(); doc = feed.changesOf({ ...inputs, ...(base ? { base } : {}) }); each.push(Math.round(performance.now() - began)); } console.log("CHANGES " + JSON.stringify({ each, files: doc.totalFiles, available: doc.available, ref: doc.base && doc.base.ref })); });`;
    const ran = base?.id ? await execIn(projectDir, boxOf(base.id), `cd /work/${basename(projectDir)} && node --experimental-strip-types --disable-warning=ExperimentalWarning -e '${script}' 2>&1 | tail -n 5`, { timeoutMs: 60_000 }).catch(error => ({ output: String(error) })) : undefined;
    const said = /^CHANGES (\{.*\})$/m.exec(ran?.output ?? "")?.[1];
    try {
      const read = JSON.parse(said ?? "") as { each: number[]; files: number; available: boolean; ref?: string };
      facts.changesRefreshMs = { ...read, max: Math.max(...read.each), median: [...read.each].sort((a, b) => a - b)[Math.floor(read.each.length / 2)], what: "changesOf on the workspace after the ten edits, five times, in the sandbox (the refresh's work without its two small writes)" };
    } catch {
      facts.changesRefreshMs = { notRead: (ran?.output ?? "no sandbox").slice(-300) };
    }
  }
  facts.turns = turns;

  // Turn 2 (pin a post through the database) and turn 3 (is the wiring still sound).
  await tool("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users"` }, "verification", "railway_run in db: one query (turn 2)");
  await curl("curl the api: the profile carries it (turn 2)", apiUrl("/api/status"), got => got.status === 200);
  await check("railway_check (turn 3)");
  end("s1.story");
  await noteDaemons("before the teardown");
  await tearDown();
}

async function S2(): Promise<void> {
  const instance = `b${RUN.slice(-6)}`;
  localInstances.add(instance);
  const local = { target: "local", instance };
  // Turn 1: this machine, an empty database.
  begin("s2.local", "s2.story");
  await tool("railway_status", { ...local, wait_seconds: 0 }, "local Docker", "railway_status (local, nothing running)", true);
  await tool("railway_plan", { ...local, only: ["api"] }, "local Docker", "railway_plan (local)");
  const first = await bringUp({ ...local, only: ["api"] }, { pole: "local Docker", sandbox: false, statusInput: local, as: "railway_up (local)" });
  if (!first.ready) first.up.ok = false;
  const naiveLocal = await tool("railway_run", { ...local, service: "api", command: "bun run src/migrate.ts && bun run src/migrate.ts --pending unique-handles-naive --json" }, "local Docker", "railway_run: the naive migration on an empty database");
  naiveLocal.step.ok = /"ok":\s*true/.test(words(naiveLocal.result));
  await tool("railway_down", { ...local }, "local Docker", "railway_down (local)");
  end("s2.local");

  // Turn 2: a sandbox on a fork of production's database.
  begin("s2.job");
  const slice = { only: ["api"], volumes: { db: "fork" } };
  await tool("railway_plan", { ...SANDBOX, ...slice }, "first bring-up");
  const up = await bringUp({ ...SANDBOX, ...slice }, { statusInput: SANDBOX });
  await mustBeReady(up, "S2's sandbox");
  const naive = await tool("railway_run", { ...SANDBOX, service: "api", command: "bun run src/migrate.ts --pending unique-handles-naive --json" }, "verification", "railway_run: the naive migration on production's rows (must fail)", true);
  naive.step.ok = /"ok":\s*false/.test(words(naive.result));
  await execFloor();

  // Turn 3: three forks, one fix in each, at the same time.
  const labels = ["lowercase", "delete", "rename"];
  begin("s2.forks");
  await forksOnline({ labels, size: "small" });
  end("s2.forks");
  const began = Date.now();
  const ran = await Promise.all(labels.map(label => call("railway_run", { ...SANDBOX, fork: label, service: "api", command: `bun run src/migrate.ts --pending unique-handles-fix-${label} --json` }).catch(error => ({ content: [{ text: String(error) }], isError: true }) as Result)));
  const ended = Date.now();
  const verdicts = ran.map((result, index) => `${labels[index]}: ${/"ok":\s*true/.test(words(result)) ? "passed" : /"ok":\s*false/.test(words(result)) ? "failed" : "no verdict"}`);
  const own = Math.max(0, ...ran.map(result => Number(/"duration_ms":\s*(\d+)/.exec(words(result))?.[1] ?? 0)));
  const three = record("railway_run fork=<label> ×3, at once: one fix in each fork", "sweep", ended - began, { tool: "railway_run", window: [began, ended], ok: verdicts.every(verdict => !verdict.includes("no verdict")), says: verdicts.join("; ") });
  setFloor(three, own, `the slowest candidate's own run (its duration_ms)`);
  const saved = recordOf(projectDir)!;
  const countsBegan = Date.now();
  const forkOf = (label: string) => saved.forks?.find(fork => fork.label === label);
  const counts = await Promise.all(labels.map(label => wholeGet(`https://${domainOf(forkOf(label) as never, "api")}/api/status`)));
  record("curl ×3, at once: users and posts on each fork (/api/status)", "verification", Date.now() - countsBegan, { tool: "curl", ok: counts.every(got => got.status === 200), says: counts.map(got => `HTTP ${got.status}`).join(", ") });
  // An answer that is not 200 is a result, never asked again in silence: what came back is kept whole, and the fork is asked at once
  // what it says of itself (its status through the daemon, its containers, the same request to its own router), so the sandbox's
  // router can be told from the platform's edge.
  const refused = labels.map((label, index) => ({ label, got: counts[index]! })).filter(each => each.got.status !== 200);
  if (refused.length) {
    facts.forkNot200 = await Promise.all(refused.map(async ({ label, got }) => {
      const fork = forkOf(label);
      const host = fork ? domainOf(fork as never, "api") : "";
      const asked = Date.now();
      const [status, inside] = await Promise.all([
        call("railway_status", { ...SANDBOX, fork: label }).catch(error => ({ content: [{ text: String(error) }], isError: true }) as Result),
        fork?.id ? execIn(projectDir, boxOf(fork.id), `docker ps -a --format '{{.Names}} | {{.Status}}' | head -20; echo ---; curl -s -i --max-time 10 -H 'Host: ${host}' http://127.0.0.1:80/api/status | head -c 1200`, { timeoutMs: 40_000 }).catch(error => ({ output: `not read: ${String(error).slice(0, 200)}` })) : Promise.resolve({ output: "no fork recorded" }),
      ]);
      return { label, fork: fork?.id, status: got.status, ms: got.ms, head: got.head.slice(0, 1500), body: got.body.slice(0, 1500), askedAfterMs: asked - countsBegan, forkStatus: words(status).slice(0, 1500), forkState: status.structuredContent?.state, forkModes: status.structuredContent?.modes, inside: inside.output.slice(0, 2500) };
    }));
    note(`FINDING: ${refused.map(each => `${each.label} answered HTTP ${each.got.status} in ${each.got.ms} ms`).join("; ")} on /api/status right after the fixes; what came back and what the fork said of itself are in facts.forkNot200`);
  }

  // Turn 4: keep the one that renamed, delete the other two.
  const others = (saved.forks ?? []).filter(fork => fork.label !== "rename").map(fork => fork.id);
  const kept = await tool("railway_down", { ...SANDBOX, keep: "rename" }, "teardown", "railway_down keep=rename (deletes the other two forks)");
  facts.kept = headline(kept.result);
  end("s2.job");
  await editSurvivor("rename", "s2.next");
  end("s2.story");
  const waited = Date.now();
  const gone = await goneAll(others);
  setFloor(record("PLATFORM: the two deleted forks are gone from the live list (checked after the story)", "teardown", Date.now() - waited, { ok: gone.left.length === 0 }), Date.now() - waited, "the platform's own removal");
  await tearDown();
}

/** After a comparison: the user keeps working. One api source edit, brought up in the surviving fork, read on its own address. */
async function editSurvivor(label: string, key: string): Promise<void> {
  const fork = recordOf(projectDir)?.forks?.find(entry => entry.label === label);
  begin(key);
  const value = nonce();
  if (DOOR === "B") {
    // Door B: the edit is made in the surviving fork's own workspace (railway_read once, then railway_edit, both
    // with fork=<label>); nothing is brought up again. The same steps and records as an S1 edit (the mode the
    // service was in, how the daemon says it went live), so a fork's first edit can be set beside the base's.
    // No floor: the sandbox's events file read for one is the base's, and it does not describe the dev loop.
    const url = `https://${domainOf(fork as never, "api")}/health`;
    const did = await editInSandbox({ name: `api source edit in the surviving fork (fork=${label})`, write: () => {}, changes: [healthChange(value)], fork: label, statusInput: SANDBOX, live: { url, has: value }, floor: false, verifyName: "curl the surviving fork's api: the new answer", verify: async () => ((await publicGet(url)).body.includes(value) ? { ok: true, says: "the new /health body" } : { ok: false, says: "the OLD body" }) });
    facts.survivorEdit = { fork: label, ok: did.ok, liveMs: did.liveMs, why: "the first edit in a fork after the comparison; forks start in dev mode once that is merged (until then the fork is on its production image, as after a check)" };
    end(key);
    return;
  }
  setHealthNonce(value);
  const up = await bringUp({ ...SANDBOX, fork: label }, { pole: "edit→live", statusInput: { ...SANDBOX, fork: label }, as: `api source edit saved, railway_up fork=${label}`, minutes: 15 });
  if (!up.ready) up.up.ok = false;
  if (fork) {
    const work = workOf(await remoteEvents(fork.id));
    setFloor(up.up, work.buildMs + work.preDeployMs, work.what);
  }
  const url = `https://${domainOf(fork as never, "api")}/health`;
  const began = Date.now();
  let seen = false;
  while (!seen && Date.now() - began < 60_000) {
    seen = (await publicGet(url)).body.includes(value);
    if (!seen) await sleep(300);
  }
  record(`curl the surviving fork's api: the new answer`, "verification", Date.now() - began, { tool: "curl", ok: seen, says: seen ? "the new /health body" : "the OLD body after 60 s" });
  end(key);
}

/** railway_fork, then railway_status until every fork asked for is ready or failed. */
async function forksOnline(input: { labels: string[]; size?: string }): Promise<number> {
  const t0 = Date.now();
  const asked = await tool("railway_fork", { labels: input.labels, ...(input.size ? { size: input.size } : {}) }, "fork", `railway_fork (${input.labels.length} labels)`);
  if (asked.result.isError) throw new Error(`railway_fork refused: ${words(asked.result).slice(0, 400)}`);
  const settled = await statusUntil(`${input.labels.length} forks: all up`, 40, SANDBOX, result => {
    const listed: Array<{ label: string; state: string }> = (result.structuredContent?.forks ?? []).filter((fork: any) => input.labels.includes(fork.label));
    return !/^FORKS: /m.test(words(result)) && listed.length >= input.labels.length && listed.every(fork => fork.state === "ready" || fork.state === "failed");
  });
  track();
  const listed: Array<{ label: string; state: string }> = (settled.result.structuredContent?.forks ?? []).filter((fork: any) => input.labels.includes(fork.label));
  const up = listed.filter(fork => fork.state === "ready").length;
  await sleep(250);
  const marks = hostMarks(t0);
  const requests = marks.filter(mark => mark.phase === "fork:request");
  const running = marks.filter(mark => mark.phase === "fork:running");
  const jobExit = marks.filter(mark => mark.phase === "cli:exit" && /fork/.test(String(mark.command ?? ""))).at(-1);
  // The platform's part: first copy asked for → last fork RUNNING (copies are made one at a time).
  const platformMs = requests.length && running.length >= input.labels.length ? Math.max(0, Math.max(...running.map(mark => mark.ts)) - Math.min(...requests.map(mark => mark.ts))) : 0;
  const jobEnd = jobExit && jobExit.ts <= settled.at && jobExit.ts >= asked.ended ? jobExit.ts : settled.at;
  const online = record(`${input.labels.length} forks online: copied, booted, the slice up in each`, "fork", jobEnd - asked.ended, { window: [asked.ended, jobEnd], ok: up === input.labels.length, says: `${up}/${input.labels.length} ready`, detail: { platformMs, busyRefusals: Math.max(0, requests.length - input.labels.length) } });
  setFloor(online, platformMs, `platform: first copy asked for → last fork RUNNING ${(platformMs / 1000).toFixed(1)} s (one copy at a time)`);
  if (settled.at > jobEnd) record(`railway_status ×${settled.calls}: the answer after the fork job was done`, "waiting for ready", settled.at - jobEnd, { tool: "railway_status", window: [jobEnd, settled.at] });
  if (up !== input.labels.length) throw new Error(`only ${up} of ${input.labels.length} forks came up: ${words(settled.result).slice(0, 400)}`);
  await notePaces();
  return up;
}

/** The branch of test/loops/build.ts: one commit that moves the api to a bundled entrypoint, broken in two places. */
function breakIt(project: string): void {
  const git = (...args: string[]) => spawnSync("git", ["-C", project, ...args], { encoding: "utf8" });
  git("checkout", "-q", "-b", "api-entrypoint");
  writeFileSync(
    join(project, "apps", "api", "src", "handles.ts"),
    `import { createHmac } from "node:crypto";\n\n/** The salt every replica shares. Without it digests would differ per process, so the api refuses to start. */\nexport function requireSalt(): string {\n  const salt = process.env.HANDLE_SALT;\n  if (!salt) {\n    console.error("HANDLE_SALT is not set; refusing to start (handle digests need a salt every replica shares)");\n    process.exit(1);\n  }\n  return salt;\n}\n\nexport const handleDigest = (handle: string, salt: string): string => createHmac("sha256", salt).update(handle.toLowerCase()).digest("hex").slice(0, 16);\n`,
  );
  writeFileSync(join(project, "apps", "api", "src", "server.ts"), `import { handleDigest, requireSalt } from "./handle.ts";\n\nconst salt = requireSalt();\nconsole.log(\`handle digests are salted (self-test \${handleDigest("launchpad", salt)})\`);\nawait import("./index.ts");\n`);
  const packageFile = join(project, "apps", "api", "package.json");
  const manifest = JSON.parse(readFileSync(packageFile, "utf8"));
  manifest.scripts = { build: "bun build src/server.ts --target=bun --outdir=dist", start: "bun dist/server.js", migrate: "bun run src/migrate.ts" };
  writeFileSync(packageFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const iacFile = join(project, ".railway", "railway.ts");
  const iac = readFileSync(iacFile, "utf8");
  if (!iac.includes('start: "bun run src/index.ts"')) throw new Error("launchpad's IaC file no longer starts the api with `bun run src/index.ts`; the staged change needs updating");
  writeFileSync(iacFile, iac.replace('start: "bun run src/index.ts"', 'start: "bun dist/server.js"'));
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "api: new entrypoint src/server.ts, bundled at build; handle digests are salted");
}

async function S3(): Promise<void> {
  breakIt(projectDir);
  const slice = { only: ["web", "api"], volumes: { db: "fork" } };
  begin("s3.firstFailure", "s3.story");
  await tool("railway_plan", { ...SANDBOX, ...slice }, "first bring-up");
  const first = await bringUp({ ...SANDBOX, ...slice }, { statusInput: SANDBOX, as: "railway_up (the broken branch)" });
  first.up.ok = !first.ready;
  first.up.says = `expected FAILED: ${first.up.says}`;
  end("s3.firstFailure");
  if (first.ready) note("S3: the broken branch came up READY: the staged build failure no longer fails");

  // Fix 1: the import. Then the boot fails for want of a variable; the agent reads the log; fix 2.
  begin("s3.fixToGreen");
  const server = join(projectDir, "apps", "api", "src", "server.ts");
  writeFileSync(server, readFileSync(server, "utf8").replace('"./handle.ts"', '"./handles.ts"'));
  const second = await bringUp({ ...SANDBOX, ...slice }, { pole: "edit→live", statusInput: SANDBOX, as: "fix 1 saved, railway_up (builds; the boot fails)", minutes: 15 });
  second.up.ok = !second.ready;
  await tool("railway_logs", { ...SANDBOX, service: "api", lines: 100 }, "verification", "railway_logs api: why it does not boot");
  const iacFile = join(projectDir, ".railway", "railway.ts");
  const iac = readFileSync(iacFile, "utf8");
  const withSalt = iac.replace("      ...data,\n      ...storage,\n", `      ...data,\n      ...storage,\n      HANDLE_SALT: "bench-salt-not-a-secret",\n`);
  if (withSalt === iac) throw new Error("launchpad's Railway file no longer has the api env block this benchmark edits");
  writeFileSync(iacFile, withSalt);
  const third = await bringUp({ ...SANDBOX, ...slice }, { pole: "edit→live", statusInput: SANDBOX, as: "fix 2 saved, railway_up (boots)", minutes: 15 });
  await mustBeReady(third, "S3 after both fixes");
  await tool("railway_check", { ...SANDBOX }, "verification");
  await curl("curl the api's /health", apiUrl("/health"), got => got.status === 200);
  end("s3.fixToGreen");
  await execFloor();

  // Then the feature: one edit across api, web and a migration, to green.
  begin("s3.editGreen");
  const value = nonce();
  const marker = nonce();
  setHealthNonce(value);
  setWebMarker(marker);
  const migration = addMigration();
  const fourth = await bringUp({ ...SANDBOX, ...slice }, { pole: "edit→live", statusInput: SANDBOX, as: "api + web + migration saved, railway_up", minutes: 15 });
  if (!fourth.ready) fourth.up.ok = false;
  const began = Date.now();
  const [api, web, table] = await Promise.all([publicGet(apiUrl("/health")), publicGet(webUrl("/")), call("railway_run", { ...SANDBOX, service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from ${migration.table}"` })]);
  const good = api.body.includes(value) && web.body.includes(`bench:${marker}`) && /(^|\n)1\s*$/.test(words(table));
  record("verified, at once: curl api, curl web, railway_run in db (the new table)", "verification", Date.now() - began, { window: [began, Date.now()], ok: good, says: `api ${api.body.includes(value) ? "new" : "OLD"}, web ${web.body.includes(`bench:${marker}`) ? "new" : "OLD"}, table ${/(^|\n)1\s*$/.test(words(table)) ? "there" : "MISSING"}` });
  end("s3.editGreen", "s3.story");
  await tearDown();
}

const WHO = "Little_Willow";
const BUGGED = `async function findUser(handle: string): Promise<any | null> {
  const found = await q(\`select * from users where lower(handle) = lower($1)\`, [handle]);
  // A handle belongs to one account. Fail loudly rather than show somebody the wrong one.
  if (found.length > 1) throw new Error(\`handle lookup matched \${found.length} accounts\`);
  return found[0] ?? null;
}`;
async function S5(): Promise<void> {
  // The staged bug of test/loops/debug.ts: one commit on top of the app.
  const file = join(projectDir, "apps", "api", "src", "index.ts");
  const original = readFileSync(file, "utf8");
  const bugged = original.replace(/async function findUser\(handle: string\): Promise<any \| null> \{[\s\S]*?\n\}/, BUGGED);
  if (bugged === original) throw new Error("launchpad's api no longer has the findUser this benchmark rewrites");
  writeFileSync(file, bugged);
  rmSync(join(projectDir, "apps", "api", "migrations", "pending"), { recursive: true, force: true });
  spawnSync("git", ["-C", projectDir, "add", "-A"]);
  spawnSync("git", ["-C", projectDir, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "api: handles match in any case (profile links, mentions, sign-in)"]);

  const slice = { only: ["web", "api"], volumes: { db: "fork" } };
  begin("s5.reproduce", "s5.story");
  await tool("railway_status", { wait_seconds: 0 }, "first bring-up", "railway_status (what is running: nothing)", true);
  await tool("railway_plan", { ...SANDBOX, ...slice }, "first bring-up");
  const up = await bringUp({ ...SANDBOX, ...slice });
  await mustBeReady(up, "S5's sandbox");
  await curl(`curl the web: /u/${WHO} (must be the error page)`, webUrl(`/u/${WHO}`), got => got.status === 500);
  end("s5.reproduce");
  await execFloor();
  begin("s5.logs");
  await tool("railway_run", { service: "db", command: `psql -U postgres -d railway -c "select lower(handle), count(*), array_agg(handle) from users group by 1 having count(*) > 1"` }, "verification", "railway_run in db: the accounts whose handles differ only by case");
  await tool("railway_logs", { service: "api", lines: 15 }, "verification", "railway_logs api: the error line");
  end("s5.logs");
  // A first attempt that does not fix it (the lookup still refuses two matches; only the message changes), seen still broken.
  begin("s5.attempt1");
  const tried = nonce();
  await followEdit({
    name: "fix attempt 1 (api source; does not fix it)",
    write: () => {
      writeFileSync(file, bugged.replace("handle lookup matched", "handle lookup found"));
      setHealthNonce(tried);
    },
    live: { url: apiUrl("/health"), has: tried },
    verifyName: "curl the web: her profile (still the error page)",
    verify: async () => {
      const page = await publicGet(webUrl(`/u/${WHO}`));
      return { ok: page.status === 500, says: `page HTTP ${page.status} (500 expected: the attempt is wrong)` };
    },
  });
  end("s5.attempt1");
  begin("s5.fix");
  await followEdit({
    name: "the fix (api source)",
    write: () => writeFileSync(file, original),
    live: { url: webUrl(`/u/${WHO}`), has: got => got.status === 200 },
    verifyName: "curl the web and the api: her profile and her posts",
    verify: async () => {
      const [page, posts] = await Promise.all([publicGet(webUrl(`/u/${WHO}`)), publicGet(apiUrl(`/api/users/${WHO}/posts?limit=5`))]);
      return { ok: page.status === 200 && posts.status === 200, says: `page HTTP ${page.status}, posts HTTP ${posts.status}` };
    },
  });
  end("s5.fix");
  await tool("railway_check", {}, "verification");
  end("s5.story");
  await tearDown();
}

async function S7(): Promise<void> {
  const name = `${RUN}-tpl`;
  const slice = { only: ["web", "api"] };
  // Day one: bring it up, apply the migration, save.
  begin("s7.day1");
  await tool("railway_plan", { ...SANDBOX, ...slice, volumes: { db: "fork" } }, "first bring-up");
  const up = await bringUp({ ...SANDBOX, ...slice, volumes: { db: "fork" }, size: "medium" });
  await mustBeReady(up, "S7's first sandbox");
  await tool("railway_check", {}, "verification");
  const applied = await tool("railway_run", { service: "api", command: "bun run src/migrate.ts --pending unique-handles-fix-rename --json" }, "verification", "railway_run: apply the pending migration");
  applied.step.ok = /"ok":\s*true/.test(words(applied.result));
  setFloor(applied.step, Number(/"duration_ms":\s*(\d+)/.exec(words(applied.result))?.[1] ?? 0), "the migration's own run (its duration_ms)");
  await tool("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users u join users o on lower(u.handle) = lower(o.handle) and u.id <> o.id"` }, "verification", "railway_run in db: no two handles differ only by case");
  end("s7.day1");
  await execFloor();
  templates.add(name);
  begin("s7.save");
  const t0 = Date.now();
  const saved = await tool("railway_save", { name }, "save");
  await sleep(200);
  const marks = hostMarks(t0);
  const asked = marks.find(mark => mark.phase === "save:request");
  const answered = marks.find(mark => mark.phase === "save:answered");
  if (asked && answered) setFloor(saved.step, answered.ts - asked.ts, "platform: sandboxCheckpointCreate (disk, then a fork per volume)");
  end("s7.save");
  if (saved.result.isError) throw new Error(`railway_save failed: ${words(saved.result).slice(0, 300)}`);
  // The night: the sandbox is gone.
  await tearDown();

  // Day two, another thread: status, plan, start from the template, check, look at the rows.
  begin("s7.resume", "s7.story");
  await tool("railway_status", { wait_seconds: 0 }, "template start", "railway_status (the sandbox is gone; the templates are listed)", true);
  await tool("railway_plan", { ...SANDBOX, ...slice }, "template start");
  const again = await bringUp({ ...SANDBOX, ...slice, template: name }, { pole: "template start", as: "railway_up template=<name>" });
  await mustBeReady(again, "S7's sandbox from the template");
  facts.rebuiltFromTemplate = Number((again.up.detail as any)?.buildMs ?? 0) > 0;
  await tool("railway_check", {}, "verification");
  const rows = await tool("railway_run", { service: "db", command: `psql -U postgres -d railway -X -Atc "select count(*) from users u join users o on lower(u.handle) = lower(o.handle) and u.id <> o.id"` }, "verification", "railway_run in db: yesterday's migration is there");
  rows.step.ok = /(^|\n)0\s*$/.test(words(rows.result));
  end("s7.resume");
  begin("s7.next");
  const carried = nonce();
  await followEdit({ name: "carrying on: api source edit", write: () => setHealthNonce(carried), live: { url: apiUrl("/health"), has: carried }, verifyName: "curl the api: the new answer", verify: async () => ((await publicGet(apiUrl("/health"))).body.includes(carried) ? { ok: true, says: "the new /health body" } : { ok: false, says: "the old /health body" }) });
  end("s7.next", "s7.story");
  await tearDown();
  const deleted = await tool("railway_down", { template: name }, "teardown", "railway_down template=<name>");
  if (!deleted.result.isError) templates.delete(name);
}

async function S9(): Promise<void> {
  const pending = join(projectDir, "apps", "api", "migrations", "pending");
  const every = readdirSync(pending).filter(file => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(file)).sort().map(file => file.replace(/\.sql$/, ""));
  // Four ways is what a person tries (the owner's ruling, 12-07): the winner and the first others, in the candidates' own order. BENCH_FORKS=12 is all of them.
  const candidates = every.filter(candidate => candidate === `sweep-${S9_WINNER}`).concat(every.filter(candidate => candidate !== `sweep-${S9_WINNER}`).slice(0, S9_FORKS - 1)).sort();
  if (candidates.length !== S9_FORKS || !candidates.includes(`sweep-${S9_WINNER}`)) throw new Error(`S9 wants ${S9_FORKS} candidates with ${S9_WINNER} among them; found ${candidates.join(", ")}`);
  facts.candidates = candidates;
  const labels = candidates.map(candidate => candidate.replace(/^sweep-/, ""));
  const { stackerFacts } = await import("../parallel/lib.ts");
  const capacity = await stackerFacts();
  facts.stackerBefore = { ok: capacity.ok, memAvailableMB: capacity.memAvailableMB, vms: capacity.vms, load1: capacity.load1 };
  if (capacity.ok && capacity.memAvailableMB - (labels.length + 1) * 1024 < 8192) throw new Error(`the stacker has ${capacity.memAvailableMB} MB available: not enough for ${labels.length} forks with room left for others`);
  const slice = { only: ["api"], volumes: { db: "fork" } };
  begin("s9.job", "s9.story");
  await tool("railway_plan", { ...SANDBOX, only: ["api"] }, "first bring-up");
  const up = await bringUp({ ...SANDBOX, ...slice, size: "large" }, { statusInput: SANDBOX });
  await mustBeReady(up, "S9's sandbox");
  await execFloor();
  begin("s9.forks");
  // BENCH_FORK_SIZE (a trial, not the board): the forks' size by name; the board leaves it to the base's size, which is what a person gets.
  const forkSize = process.env.BENCH_FORK_SIZE?.trim();
  if (forkSize) facts.forkSize = `${forkSize} (BENCH_FORK_SIZE: not the board's size)`;
  await forksOnline({ labels, ...(forkSize ? { size: forkSize } : {}) });
  end("s9.forks");
  begin("s9.sweep");
  const swept = await tool("railway_sweep", { service: "api", candidates, command: "bun run migrations/pending/sweep-measure.ts {candidate}", measure: `psql -U postgres -d railway -X -Atc "select 'users ' || count(*) from users union all select 'posts ' || count(*) from posts"`, measure_service: "db" }, "sweep", `railway_sweep (${candidates.length} candidates)`);
  const rows: Array<{ fork: string; candidate: string; verdict: string; ms?: number }> = swept.result.structuredContent?.sweep?.rows ?? [];
  setFloor(swept.step, Math.max(0, ...rows.map(row => row.ms ?? 0)), "the slowest candidate's own run (the tool's per-candidate ms)");
  swept.step.ok = rows.length === candidates.length && !swept.result.isError;
  facts.verdicts = rows.map(row => `${row.candidate.slice(6, 8)}:${row.verdict}`).join(" ");
  end("s9.sweep");
  const winner = S9_WINNER;
  const saved = recordOf(projectDir)!;
  const others = (saved.forks ?? []).filter(fork => fork.label !== winner).map(fork => fork.id);
  await tool("railway_down", { ...SANDBOX, keep: winner }, "teardown", `railway_down keep=${winner} (deletes the other ${others.length} forks)`);
  end("s9.job");
  facts.codeAlternatives = "not yet possible: candidates are commands only (the design for alternatives that differ in code, docs/design/code-model.md, was withdrawn on 12-05; docs/design/workspace.md is to replace it)";
  await editSurvivor(winner, "s9.next");
  end("s9.story");
  const waited = Date.now();
  const gone = await goneAll(others);
  setFloor(record(`PLATFORM: the ${others.length} deleted forks are gone from the live list (checked after the story)`, "teardown", Date.now() - waited, { ok: gone.left.length === 0 }), Date.now() - waited, "the platform's own removal");
  await tearDown();
}

async function S6(): Promise<void> {
  // The author's sandbox, with one edit applied: what a reviewer is sent a link to. Not part of the reviewer's job.
  const slice = { only: ["web", "api"], volumes: { db: "fork" } };
  const up = await bringUp({ ...SANDBOX, ...slice }, { as: "railway_up (the author's sandbox; setup for this board)" });
  await mustBeReady(up, "S6's sandbox");
  const marker = nonce();
  await followEdit({ name: "the author's edit (web source; setup)", write: () => setWebMarker(marker), live: { url: webUrl("/"), has: `bench:${marker}` }, agentStatus: false, floor: false });
  for (const step of steps) step.pole = step.pole === "first bring-up" || step.pole === "edit→live" || step.pole === "waiting for ready" ? "setup" : step.pole;
  const saved = recordOf(projectDir)!;
  const canvas = domainOf(saved, "canvas");
  const web = domainOf(saved, "web");

  // What the panel needs from rlocal's feed: the document it polls, asked for from this machine.
  const feedMs: number[] = [];
  let feedBytes = 0;
  let feedKeys: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const got = await publicGet(`https://${canvas}/_rlocal/state.json`, 10);
    feedMs.push(got.ms);
    feedBytes = got.body.length;
    try {
      feedKeys = Object.keys(JSON.parse(got.body));
    } catch {
      // Not JSON.
    }
  }
  facts.feed = { url: "https://<canvas domain>/_rlocal/state.json", medianMs: median(feedMs), samplesMs: feedMs, bytes: feedBytes, topLevelKeys: feedKeys };
  const direct = await publicGet(`https://${web}/`);
  facts.appDirect = { what: "GET / on the web's own address, from this machine", ms: direct.ms, bytes: direct.body.length, status: direct.status };

  const { openDashboard } = await import("../loops/lib.ts");
  const dashboard = await openDashboard(fx);
  try {
    const page = dashboard.page;
    const requests: Array<{ url: string; status: number; ms: number; bytes: number }> = [];
    page.on("response", (response: any) => {
      const url: string = response.url();
      if (!url.includes(canvas) && !/sandbox/i.test(url)) return;
      const timing = response.request().timing?.() ?? {};
      requests.push({ url: url.replace(/^https:\/\/[^/]+/, url.includes(canvas) ? "<canvas>" : "<dashboard>").split("?")[0]!.slice(0, 90), status: response.status(), ms: Math.round(timing.responseEnd ?? -1), bytes: Number(response.headers()["content-length"] ?? 0) });
    });
    const load = async (key: string, how: "goto" | "reload"): Promise<void> => {
      begin(key);
      requests.length = 0;
      const t0 = Date.now();
      if (how === "goto") await page.goto(dashboard.panelUrl(saved.id, "preview"), { waitUntil: "domcontentloaded" });
      else await page.reload({ waitUntil: "domcontentloaded" });
      const shell = await page.waitForSelector("[data-sandbox-panel]", { timeout: 90_000 }).then(() => Date.now(), () => undefined);
      // With the feed, the strip lists the slice's public services by name: the first paint of live state.
      const live = await page.waitForSelector("[data-preview-entry='web']", { timeout: 60_000 }).then(() => Date.now(), () => undefined);
      const frameOf = () => page.frames().find((candidate: any) => candidate.url().includes(web));
      let framedAt: number | undefined;
      for (const until = Date.now() + 45_000; Date.now() < until && framedAt === undefined; ) {
        const frame = frameOf();
        const posts = frame ? await frame.evaluate(() => document.querySelectorAll("[data-post-id], article").length).catch(() => 0) : 0;
        if (posts > 0) framedAt = Date.now();
        else await sleep(100);
      }
      const shellStep = record(`${how === "goto" ? "link opened" : "reloaded"} → the panel's shell is drawn (the dashboard's own page)`, "panel/preview load", (shell ?? Date.now()) - t0, { ok: shell !== undefined });
      setFloor(shellStep, shellStep.ms, "the dashboard itself (packages/frontend): not rlocal, the MCP server or Backboard's sandbox paths");
      record("→ live state painted (the preview strip names the slice's services, from the feed)", "panel/preview load", Math.max(0, (live ?? Date.now()) - (shell ?? t0)), { ok: live !== undefined, detail: { feedMedianMs: median(feedMs) } });
      const framed = record("→ the running app is in the frame, with production's posts", "panel/preview load", Math.max(0, (framedAt ?? Date.now()) - (live ?? shell ?? t0)), { ok: framedAt !== undefined, says: framedAt === undefined ? "no frame showed the app within 45 s" : undefined });
      setFloor(framed, Math.min(framed.ms, direct.ms), "the app's own page, asked for directly from this machine");
      facts[`${key}.requests`] = { toTheSandbox: requests.filter(request => request.url.startsWith("<canvas>")).length, feedPolls: requests.filter(request => request.url.includes("/_rlocal/state.json")).length, list: requests.slice(0, 25) };
      end(key);
    };
    await load("s6.open", "goto");
    await load("s6.reload", "reload");
    // Architecture: cards with their states.
    const t1 = Date.now();
    await dashboard.tab("Architecture").catch(() => {});
    const cards = await page.waitForSelector("[data-sandbox-card]", { timeout: 60_000 }).then(() => Date.now(), () => undefined);
    const overall = await page.waitForFunction(() => document.querySelector("[data-feed-overall]")?.getAttribute("data-feed-overall"), null, { timeout: 30_000 }).then(() => Date.now(), () => undefined);
    record("Architecture tab clicked → cards drawn with their live states", "panel/preview load", (overall ?? cards ?? Date.now()) - t1, { ok: cards !== undefined, says: JSON.stringify(await dashboard.snap()).slice(0, 140) });
  } finally {
    await dashboard.close();
  }
  await tearDown();
}

async function S4(): Promise<void> {
  // The ship copy is a fixture: nothing here changes it. The plan (a dry run of the merge) and the verification are
  // live; the apply and the platform's deploys are last night's (test/reports/ship.json).
  const ship = await import("../fixtures/raildev-ship.ts");
  const app = await import("../fixtures/raildev-launchpad-app.ts");
  const { readData } = await import("../harness/merge-trigger.ts");
  ship.useShipFixture();
  const target = app.readFacts();
  if (!target?.postgres) throw new Error("no seeded ship environment recorded (test/fixtures/raildev-ship.json)");
  if (!existsSync(join(ship.CLONE, ".git"))) throw new Error(`the ship repository of last night's run is not at ${ship.CLONE.replace(REPO, ".")}: nothing to plan from without rebuilding it (test/harness/ship.ts does)`);
  const recorded = JSON.parse(readFileSync(join(REPORTS, "ship.json"), "utf8"));
  const feature = recorded.story?.repository?.feature?.head as string;
  const base = recordedBase(ship.CLONE, feature);
  const dataBefore = await readData(target);
  facts.shipEnvironment = `schema version ${dataBefore.migration.version}${dataBefore.migration.version === 3 ? " (already shipped last night: the plan is made against that state)" : ""}`;
  begin("s4.job", "s4.live");
  const t0 = Date.now();
  const dry = spawnSync(process.execPath, [...NODE_ARGS, join(HERE, "..", "harness", "merge-trigger.ts"), "--repo", ship.CLONE, "--before", base, "--after", feature, "--dry-run", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: process.env });
  let report: any;
  try {
    report = JSON.parse(dry.stdout);
  } catch {
    report = undefined;
  }
  record("the merge's plan, live (merge-trigger --dry-run: export both commits, read the environment, diff, `railway config plan`)", "ship/apply", Date.now() - t0, { ok: dry.status === 0 && (report?.outcome === "planned" || report?.outcome === "nothing-to-ship"), says: report ? `${report.outcome}${report.outcome === "nothing-to-ship" ? " (the ship copy already holds last night's merge, so this plan finds no difference; last night's plan against the unshipped state took " + (recorded.timings?.planSeconds ?? "?") + " s)" : ""}; its own planSeconds ${report.timings?.planSeconds}` : (dry.stderr ?? "").trim().split("\n").at(-1) });
  end("s4.live");
  const timings = recorded.timings ?? {};
  const applyMs = Math.round(Number(timings.applySeconds ?? 0) * 1000);
  record("RECORDED 01:42 UTC, not re-run: `railway config apply` (the environment follows the file)", "ship/apply", applyMs, { recorded: true });
  for (const [service, seconds] of Object.entries(timings.deploySeconds ?? {})) {
    const step = record(`RECORDED 01:42 UTC, not re-run: the platform deploys ${service}${service === "api" ? " (its pre-deploy runs the migration)" : ""}`, "ship/apply", Math.round(Number(seconds) * 1000), { recorded: true });
    setFloor(step, step.ms, "the platform's own deployment (build, pre-deploy, healthcheck)");
  }
  begin("s4.live");
  const t1 = Date.now();
  const data = await readData(target);
  const api = `https://${target.services!.api!.publicDomain}`;
  const web = `https://${target.services!.web!.publicDomain}`;
  const [health, webHealth, status] = await Promise.all([publicGet(`${api}/health`), publicGet(`${web}/health`), publicGet(`${api}/api/status`)]);
  record("verification, live: counts and checksums of four tables, schema version, both /health, /api/status", "verification", Date.now() - t1, { ok: health.status === 200 && webHealth.status === 200 && status.status === 200 && data.users.count === 5000, says: `users ${data.users.count}, schema version ${data.migration.version}, api ${health.status}, web ${webHealth.status}` });
  end("s4.job", "s4.live");
  const dataAfter = await readData(target);
  facts.shipUnchanged = JSON.stringify(dataAfter) === JSON.stringify(dataBefore);
  if (!facts.shipUnchanged) note("S4: the ship copy's data read differently after the dry run than before it");
  note("S4: only the plan and the verification were replayed; `railway config apply` and the two deployments would change the ship copy (a fixture), so their seconds are last night's (test/reports/ship.json) and are marked recorded");
}
function recordedBase(clone: string, feature: string): string {
  const git = (...args: string[]) => (spawnSync("git", ["-C", clone, ...args], { encoding: "utf8" }).stdout ?? "").trim();
  // main as it was before the feature was merged: the merge commit's first parent.
  const merge = git("log", "--merges", "--format=%H %P", "main").split("\n").find(line => line.split(" ").slice(2).includes(feature));
  return merge ? merge.split(" ")[1]! : git("merge-base", "main", feature);
}

async function S8(): Promise<void> {
  // The checkout: the real app with no .railway directory, linked to the fixture environment (what the person did once).
  const instance = `b8${RUN.slice(-5)}`;
  localInstances.add(instance);
  const linked = spawnSync(join(REPO, "bin", "rlocal"), ["link", `${fx.projectId}/${fx.environmentId}`, "--target", "raildev"], { cwd: projectDir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: instance, RLOCAL_NO_WATCH: "1" } });
  if (linked.status !== 0) throw new Error(`rlocal link failed: ${`${linked.stdout}${linked.stderr}`.trim().split("\n").at(-1)}`);
  const local = { instance };
  begin("s8.up", "s8.story");
  await tool("railway_status", { ...local, wait_seconds: 0 }, "local Docker", "railway_status (nothing running)", true);
  const planned = await tool("railway_plan", { ...local, only: ["api"], target: "local" }, "local Docker");
  facts.plannedFromTheLink = /Planned from the linked environment/.test(words(planned.result));
  const up = await bringUp({ ...local, only: ["api"], target: "local" }, { pole: "local Docker", sandbox: false, statusInput: local, as: "railway_up (local, from the linked environment)" });
  if (!up.ready) {
    up.up.ok = false;
    throw new Error(`S8's local slice did not reach READY: ${words(up.result).slice(0, 400)}`);
  }
  await tool("railway_check", { ...local }, "verification");
  end("s8.up");
  // Docker's own part: the slowest container from started to healthy.
  const slug = /^([^\s(:]+)/.exec(words(up.result))?.[1] ?? "";
  const project = `${slug}-${instance}`.toLowerCase();
  const names = (spawnSync("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean);
  let slowest = 0;
  for (const id of names) {
    try {
      const state = JSON.parse(spawnSync("docker", ["inspect", "--format", "{{json .State}}", id], { encoding: "utf8" }).stdout ?? "{}");
      const healthy = (state.Health?.Log ?? []).find((entry: any) => entry.ExitCode === 0)?.End;
      if (state.StartedAt && healthy) slowest = Math.max(slowest, Date.parse(String(healthy).replace(/(\.\d{3})\d*/, "$1")) - Date.parse(String(state.StartedAt).replace(/(\.\d{3})\d*/, "$1")));
    } catch {
      // No health log for this container.
    }
  }
  facts.dockerContainers = names.length;
  if (Number.isFinite(slowest) && slowest > 0 && slowest < up.up.ms) setFloor(up.up, slowest, "Docker: the slowest container from started to its first healthy probe (docker inspect)");

  // An edit: saved, railway_up again, live on this machine.
  const url = /https?:\/\/(api\.[^\s:/]+):(\d+)/.exec(words(up.result));
  begin("s8.edit");
  const { httpRequest } = await import("../harness/lib.ts");
  let allSeen = true;
  for (const turn of [1, 2]) {
    const value = nonce();
    setHealthNonce(value);
    const again = await bringUp({ ...local, only: ["api"], target: "local" }, { pole: "edit→live", sandbox: false, statusInput: local, as: `edit ${turn}/2: api source saved, railway_up (local)` });
    if (!again.ready) again.up.ok = false;
    const began = Date.now();
    let seen = false;
    while (url && !seen && Date.now() - began < 45_000) {
      const got = await httpRequest(Number(url[2]), url[1]!, "/health").catch(() => undefined);
      seen = Boolean(got && JSON.stringify(got).includes(value));
      if (!seen) await sleep(300);
    }
    record(`edit ${turn}/2: curl the api on this machine: the new /health body`, "verification", Date.now() - began, { tool: "curl", ok: seen, says: seen ? "the new body" : url ? "the OLD body after 45 s: the edit is not live" : "no local URL in the status text" });
    allSeen &&= seen;
    if (!seen) break;
  }
  end("s8.edit", "s8.story");
  if (!allSeen) {
    // Not a measurement of the loop: the seconds of an edit that never arrived are kept as steps, out of the job measures.
    for (const step of steps) if (step.measures.includes("s8.edit")) Object.assign(step, { measures: [], ok: true, pole: "setup", name: `NOT LIVE (kept out of the measures): ${step.name}` });
    facts.editNotLive = true;
    facts.beatCannotHappen = { beat: "then edit → live", since: new Date().toISOString().slice(0, 10), why: "with no IaC file an edit to the api's source does not go live on local Docker after railway_up: the old /health body was still served 45 s later" };
  }
  if (!allSeen) note("S8: an edit to the api's source did not go live on local Docker after railway_up (with no IaC file the api runs as the linked environment deployed it, not from the working tree, or the local URL was not found): edit → live could not be measured");
  await tool("railway_down", { ...local, volumes: true }, "teardown", "railway_down volumes=true (local)");
}

// =====================================================================================================================
// One board: prepare, run, clean up, write the result.
// =====================================================================================================================

let liveBefore: string[] = [];
let cleanup: Record<string, unknown> = {};
let cleaned = false;
let tempRoot = "";
async function cleanUp(): Promise<void> {
  if (cleaned) return;
  cleaned = true;
  try {
    track();
    const mcp = projectDir ? join(projectDir, ".railway", "local", "mcp") : "";
    if (mcp && existsSync(mcp)) {
      for (const name of readdirSync(mcp).filter(name => /\.json$/.test(name))) {
        try {
          const pid = JSON.parse(readFileSync(join(mcp, name), "utf8")).pid;
          if (pid) process.kill(-pid, "SIGTERM");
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
    // Local Docker: this board's compose projects, by the instance names it made.
    const localLeft: string[] = [];
    for (const instance of localInstances) {
      const projects = (spawnSync("docker", ["ps", "-a", "--format", '{{.Label "com.docker.compose.project"}}'], { encoding: "utf8" }).stdout ?? "").split("\n").filter(name => name.endsWith(`-${instance}`));
      for (const project of new Set(projects)) {
        const ids = (spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean);
        if (ids.length) spawnSync("docker", ["rm", "-f", ...ids], { stdio: "ignore" });
        const volumes = (spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean);
        if (volumes.length) spawnSync("docker", ["volume", "rm", ...volumes], { stdio: "ignore" });
        const networks = (spawnSync("docker", ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).stdout ?? "").trim().split("\n").filter(Boolean);
        if (networks.length) spawnSync("docker", ["network", "rm", ...networks], { stdio: "ignore" });
        if ((spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`], { encoding: "utf8" }).stdout ?? "").trim()) localLeft.push(project);
      }
    }
    let stillLive: string[] = [];
    let deleted: string[] = [];
    let source = { ok: true, detail: "not read (this board touched no sandbox)" };
    if (fx && BOARD.id !== "S4") {
      const live = await liveSandboxes(fx.environmentId).catch(() => []);
      const room = await sandboxRoom(fx.environmentId).catch(() => ({ live: [] as Array<{ id: string; sourceSandboxId: string | null }> }));
      for (const sandbox of room.live) if (sandbox.sourceSandboxId && created.has(sandbox.sourceSandboxId) && !liveBefore.includes(sandbox.id)) created.add(sandbox.id);
      const mine = [...created].filter(id => !liveBefore.includes(id));
      for (const id of mine.filter(id => live.some(sandbox => sandbox.id === id))) await destroySandbox(id, fx.environmentId).catch(() => {});
      stillLive = (await goneAll(mine)).left;
      for (const name of templates) if (await deleteTemplate(fx.environmentId, name).catch(() => false)) deleted.push(name);
      const templatesLeft = (await listTemplates(fx.environmentId).catch(() => [])).map(entry => entry.name).filter(name => name.startsWith(RUN));
      if (templatesLeft.length) stillLive.push(...templatesLeft.map(name => `template ${name}`));
      source = await verifySourceRetried();
    }
    cleanup = { sandboxesCreated: created.size, stillLive, templatesDeleted: deleted, localDockerLeft: localLeft, fixtureUnchanged: source.ok, fixture: source.detail };
    console.log(`      cleanup: ${created.size} sandbox(es) made${stillLive.length ? `, STILL LIVE: ${stillLive.join(", ")}` : ", none left"}; fixture unchanged: ${source.ok} (${source.detail})`);
    if (tempRoot && !argv.includes("--keep-tree")) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    cleanup = { ...cleanup, error: String(error instanceof Error ? error.message : error).slice(0, 400) };
    console.log(`      cleanup failed: ${cleanup.error}`);
  }
}

function writeResult(crashed?: string): boolean {
  const measures: Record<string, { label: string; ms: number; floorMs: number; residualMs: number; steps: number; recordedMs: number; ok: boolean }> = {};
  for (const spec of BOARD.measures) {
    const mine = steps.filter(step => step.measures.includes(spec.key));
    if (!mine.length) continue;
    const ms = mine.reduce((sum, step) => sum + step.ms, 0);
    const floorMs = mine.reduce((sum, step) => sum + step.floorMs, 0);
    measures[spec.key] = { label: spec.label, ms, floorMs, residualMs: ms - floorMs, steps: mine.length, recordedMs: mine.filter(step => step.recorded).reduce((sum, step) => sum + step.ms, 0), ok: mine.every(step => step.ok) };
  }
  const poles: Record<string, { ms: number; floorMs: number; steps: number }> = {};
  for (const step of steps) {
    const pole = (poles[step.pole] ??= { ms: 0, floorMs: 0, steps: 0 });
    pole.ms += step.ms;
    pole.floorMs += step.floorMs;
    pole.steps += 1;
  }
  const failed = steps.filter(step => !step.ok);
  const ok = !crashed && failed.length === 0 && cleanup.fixtureUnchanged !== false && ((cleanup.stillLive as string[] | undefined)?.length ?? 0) === 0;
  const body = {
    board: BOARD.id,
    run: RUN,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    wallMs: Date.now() - startedAt.getTime(),
    lockWaitMs,
    ok,
    ...(crashed ? { crashed: crashed.slice(0, 900) } : {}),
    commits,
    totalMs: steps.reduce((sum, step) => sum + step.ms, 0),
    measures,
    poles,
    door: DOOR,
    switches: { RAILWAY_MCP_WORKSPACE: process.env.RAILWAY_MCP_WORKSPACE ?? null, RLOCAL_WORKSPACE: process.env.RLOCAL_WORKSPACE ?? null },
    host,
    facts,
    notes,
    failedSteps: failed.map(step => `${step.n} ${step.name}${step.says ? `: ${step.says}` : ""}`.slice(0, 260)),
    steps,
    cleanup,
  };
  writeFileSync(OUT, `${JSON.stringify(body, null, 1)}\n`);
  return ok;
}

let crashed: string | undefined;
let begun = false;
const interrupted = async (signal: string) => {
  console.log(`\n${signal}: stopping`);
  crashed = `interrupted by ${signal}`;
  releaseQuiet();
  if (begun) await cleanUp();
  writeResult(crashed);
  releaseLock();
  process.exit(130);
};
process.once("SIGINT", () => void interrupted("SIGINT"));
process.once("SIGTERM", () => void interrupted("SIGTERM"));

try {
  const mintBegan = Date.now();
  const token = await mintToken();
  facts.tokenMintMs = Date.now() - mintBegan;
  facts.tokenMint = "`raildev token`, once per MCP server process on raildev; in no job measure";
  process.env.RLOCAL_RAILDEV_TOKEN = token;
  await useTarget("raildev");
  fx = fixture();
  begun = true;
  liveBefore = BOARD.id === "S4" ? [] : (await liveSandboxes(fx.environmentId)).map(sandbox => sandbox.id);
  if (BOARD.id !== "S4") {
    const before = await verifySourceRetried();
    if (!before.ok) throw new Error(`the fixture is not as recorded before anything was done: ${before.detail}`);
  }
  delete process.env.RLOCAL_INSTANCE;
  delete process.env.RLOCAL_NO_WATCH;
  if (BOARD.id === "S8") {
    // No IaC file: a copy of the app without its .railway directory. The link is all the server has to go by.
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "bench-boards-s8-")));
    projectDir = join(tempRoot, "launchpad");
    const app = join(REPO, "launchpad");
    cpSync(app, projectDir, { recursive: true, filter: path => !/(^|\/)(node_modules|\.railway)(\/|$)/.test(path.slice(app.length)) });
    Object.assign(process.env, { RAILWAY_MCP_CWD: projectDir, RAILWAY_MCP_SKILL: "0" });
    delete process.env.RLOCAL_SANDBOX_TARGET;
    delete process.env.RLOCAL_RAILWAY_PROJECT;
    delete process.env.RLOCAL_RAILWAY_ENVIRONMENT;
  } else if (BOARD.id !== "S4") {
    const copy = prepareCopy(`bench-boards-${BOARD.id.toLowerCase()}`);
    tempRoot = copy.temp;
    projectDir = copy.project;
    Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: fx.projectId, RLOCAL_RAILWAY_ENVIRONMENT: fx.environmentId, RAILWAY_MCP_CWD: projectDir, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "120", RAILWAY_MCP_SKILL: "0" });
  }
  if (BOARD.id !== "S4") {
    const server = await import("../../mcp/server.ts");
    call = (name, input = {}) => server.callTool(name, input) as Promise<Result>;
  }
  await takeQuiet();
  await { S1, S2, S3, S4, S5, S6, S7, S8, S9 }[BOARD.id as "S1"]!();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.log(`CRASH  ${crashed.replace(/\s+/g, " ").slice(0, 700)}`);
} finally {
  openMeasures.clear();
  releaseQuiet();
  if (begun) await cleanUp();
  const ok = writeResult(crashed);
  console.log(`      host: ${host.said ?? "the board did not start"}`);
  console.log(`\n${ok ? "PASS" : "FAIL"}  ${BOARD.id} ${BOARD.title}: ${(steps.reduce((sum, step) => sum + step.ms, 0) / 1000).toFixed(1)} s in ${steps.length} steps; commits railway-local ${commits.railwayLocal.head}${commits.railwayLocal.dirtyFiles ? `+${commits.railwayLocal.dirtyFiles} uncommitted` : ""}, monorepo ${commits.monorepo.head}${commits.monorepo.dirtyFiles ? `+${commits.monorepo.dirtyFiles} uncommitted` : ""}`);
  releaseLock();
  spawnSync("true");
  process.exit(ok ? 0 : 1);
}

// =====================================================================================================================
// Last night's model-in-the-loop numbers, from the reports of the filmed runs.
// =====================================================================================================================

function modelReference(): void {
  const runs = join(REPO, "docs", "video", "runs");
  const read = (file: string): any => JSON.parse(readFileSync(file, "utf8"));
  const flat = (transcript: unknown): string[] => (Array.isArray(transcript) ? transcript : Object.values((transcript ?? {}) as Record<string, unknown>).flat()).map(entry => (typeof entry === "string" ? entry : JSON.stringify(entry)));
  const count = (lines: string[]) => {
    const tools: Record<string, number> = {};
    for (const line of lines) {
      const name = /^(railway_\w+|shell|file_change|Read|ToolSearch|ReadMcpResourceTool|checkpoint|mcp__\S+)/.exec(line.trim())?.[1];
      if (name) tools[name] = (tools[name] ?? 0) + 1;
    }
    return tools;
  };
  const board = (id: string, file: string, threadSeconds: (report: any) => Record<string, number>, transcripts: (report: any) => unknown[]) => {
    const report = read(join(runs, file));
    const seconds = threadSeconds(report);
    const lines = transcripts(report).flatMap(flat);
    const tools = count(lines);
    return { board: id, report: `docs/video/runs/${file}`, startedAt: report.startedAt, model: report.models ?? report.model ?? "none", checks: `${report.passed}/${report.total}`, harnessWallSeconds: Math.round((report.durationMs ?? 0) / 1000), threadSeconds: seconds, threadWallSeconds: Math.round(Object.values(seconds).reduce((sum, value) => sum + value, 0)), toolCalls: { railway: Object.entries(tools).filter(([name]) => name.startsWith("railway_")).reduce((sum, [, n]) => sum + n, 0), railwayStatus: tools.railway_status ?? 0, shell: tools.shell ?? 0, fileChanges: tools.file_change ?? 0, byTool: tools }, numbers: report.numbers ?? report.timings ?? {} };
  };
  const ship = read(join(REPORTS, "ship.json"));
  const review = read(join(runs, "review.json"));
  const body = {
    suite: "bench-boards-model",
    what: "Last night's runs with a model in the loop (real T3 Code threads), for reference beside the scripted replays of test/bench/boards.ts. Thread wall is the sum of the turns' seconds as the harness recorded them. The reports keep no per-call durations, so the split between model and tools is derived on the scoreboard: tools = the scripted replay of the same calls, model and everything else = thread wall minus that.",
    writtenAt: new Date().toISOString(),
    boards: {
      S1: board("S1", "loop-iterate.json", report => report.timings, report => [report.observations.transcript]),
      S2: board("S2", "story-t3.json", report => report.timings, report => [report.observations.transcript]),
      S3: board("S3", "loop-build.json", report => report.timings, report => [report.observations.transcript]),
      S4: { board: "S4", report: "test/reports/ship.json", startedAt: ship.startedAt, model: "none", checks: `${ship.passed}/${ship.passed + ship.failed}`, threadWallSeconds: null, mergeToLiveSeconds: ship.timings?.mergeToLiveSeconds, numbers: ship.timings },
      S5: board("S5", "loop-debug.json", report => report.timings, report => [report.observations.transcript]),
      S6: { board: "S6", report: "docs/video/runs/review.json", startedAt: review.startedAt, model: "none", checks: `${review.passed}/${review.total}`, threadWallSeconds: null, harnessWallSeconds: Math.round((review.durationMs ?? 0) / 1000) },
      S7: board("S7", "loop-template.json", report => ({ thread1Seconds: report.timings.thread1Seconds, thread2Seconds: report.timings.thread2Seconds }), report => [report.observations.transcript1, report.observations.transcript2]),
      S8: board("S8", "no-iac-t3.json", report => ({ threadSeconds: Number(report.timings?.threadSeconds ?? report.numbers?.threadSeconds ?? Math.round((report.durationMs ?? 0) / 1000)) }), report => [report.observations.transcript]),
      S9: board("S9", "parallel-t3.json", report => ({ sweepSeconds: report.timings.sweepSeconds, keepSeconds: report.timings.keepSeconds }), report => [report.observations.transcript]),
    },
  };
  writeFileSync(join(REPORTS, "bench-boards-model.json"), `${JSON.stringify(body, null, 1)}\n`);
  console.log(`wrote test/reports/bench-boards-model.json`);
  for (const [id, entry] of Object.entries(body.boards) as Array<[string, any]>) console.log(`${id}  thread wall ${entry.threadWallSeconds ?? "-"} s  model ${typeof entry.model === "string" ? entry.model : JSON.stringify(entry.model)}  railway calls ${entry.toolCalls?.railway ?? "-"} (status ${entry.toolCalls?.railwayStatus ?? "-"})`);
}
