// The workspace path, live on raildev (docs/design/workspace.md): one sandbox in the real app's production fixture
// environment, brought up with RLOCAL_WORKSPACE=1, reached from this machine the way the tools reach it.
//
//   connection   a /read and an /edit go to the daemon over ONE held stream through its relay; the daemon is the
//                command of a durable session; round trips are timed; the stream is dropped and a resent request id
//                gets the kept reply from the same daemon process
//   seed         the workspace in the sandbox is a clone of the checkout at its commit, with the checkout's
//                uncommitted work as one labelled commit, on a branch named for the sandbox; an untracked secret-named
//                file is not sent
//   export       the sandbox's commits and work in progress arrive in the checkout's repository as refs, with no
//                remote, the checkout's own tree untouched
//   forks        the base is sealed once; two forks (each a copy of the sealed base) each come up on a branch
//                of their own behind the guard, with the base's uncommitted work; an edit in one is in no other;
//                keep one: the other's work is verified in the checkout and it is destroyed with no capture; home moves
//   lifetime     with an idle timeout of one minute the sandbox outlives three of them while the daemon's session
//                runs, with no heartbeat and nothing else attached; once the daemon has left it is reaped
//
//   node --experimental-strip-types test/harness/workspace.ts [--keep] [--size small] [--skip lifetime]
//
// A functional run: it takes one of the two raildev slots (docs/DIRECTIVES.md, "Running on raildev") and releases it.
// Creates one small sandbox and destroys it. Never writes to the fixture project.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync, existsSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { connectionTo, disconnect, execOnce, sessionsOf } from "../../src/connection.ts";
import { exportOnce, targetRefs } from "../../src/export.ts";
import { UNCOMMITTED_AT_SEED, id8 } from "../../src/seed.ts";
import { hashOf } from "../../src/workspace.ts";
import { lingerMs } from "../../src/alive.ts";
import type { SandboxTarget } from "../../src/connection.ts";
import { deleteTemplate, destroySandbox, listCaptures, listTemplates, liveSandboxes, readSandbox, sandboxRoom } from "../../src/raildev.ts";
import { STEAL_SHELL, stealOver, attachByName, autoTemplateName, farOf, loadForSandbox, remoteProjectDir, runIn, withoutSlice } from "../../src/sandbox.ts";
import { REPO, cleanup, git, inside, newRun, option, recordOf, sleep, stage } from "../loops/lib.ts";
import type { Stage } from "../loops/lib.ts";
import { hostSwap, swapDelta } from "./host-swap.ts";
import type { SwapDelta } from "./host-swap.ts";
import type { FsMark } from "./sweep-facts.ts";
import { checkTold, factsOf, forkSplit, fsDamaged, gitSound, jobsSaid, leftBehind, sameProcesses, sameStores, sealShown, splitTable, startedSaid } from "./sweep-facts.ts";
import type { StoreFacts } from "./sweep-facts.ts";

const run = newRun(option("--suite", "workspace"));
const RLOCAL = join(REPO, "bin", "rlocal");
const LOGS = join(REPO, "test", ".tmp", "workspace");
const SIZE = option("--size", "small");
const SKIP = new Set(option("--skip", "").split(",").filter(Boolean));
/** Legs that run only when asked for: once, running (resume, the sandbox still running), sweep (four forks, a command in each, keep one). */
const WITH = new Set(option("--with", "").split(",").filter(Boolean));
const IDLE_MINUTES = 1;
/** The slice the base is brought up with (`--only`). HARNESS_ONLY=api,web: the fallback's test with a second built service. */
const ONLY = process.env.HARNESS_ONLY ?? "api";
/** The slice as arguments. HARNESS_ONLY=all: the whole fixture, no `--only` (the evidence run: every store there is). */
const SLICE = ONLY === "all" ? [] : ["--only", ONLY];

// ---- the slot -----------------------------------------------------------------------------------------------

let slot: string | undefined;
async function takeSlot(why: string): Promise<void> {
  const began = Date.now();
  for (;;) {
    // A functional run may go beside a real thread; it waits only for a timing run (the lock's owner file begins
    // "timing") or a lock nobody has put their name in yet.
    const exclusive = "/tmp/t3-harness.lock";
    let timing = false;
    if (existsSync(exclusive)) {
      try {
        timing = /^timing/i.test(readFileSync(join(exclusive, "owner"), "utf8"));
      } catch {
        timing = true;
      }
    }
    if (!timing) {
      for (const candidate of ["/tmp/raildev-slot-1", "/tmp/raildev-slot-2"]) {
        try {
          mkdirSync(candidate);
          slot = candidate;
          writeFileSync(join(candidate, "owner"), `sandbox-client agent (test/harness/workspace.ts): ${why}\npid ${process.pid}, since ${new Date().toISOString().slice(11, 19)}Z\n`);
          console.log(`      holding ${candidate} after ${Math.round((Date.now() - began) / 1000)}s`);
          return;
        } catch {
          // Held by someone else.
        }
      }
    }
    await sleep(5000);
  }
}
function releaseSlot(): void {
  if (!slot) return;
  rmSync(join(slot, "owner"), { force: true });
  try {
    rmdirSync(slot);
  } catch {}
  slot = undefined;
}
process.on("exit", releaseSlot);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(130));

// ---- helpers --------------------------------------------------------------------------------------------------

/**
 * The healthy `up:pace` by size (ms), and how far over it a START mark may be before the host is called slow
 * (decisions host-pace and host-pace-2). The mark at an up's START judges the host; the mark at its end is recorded
 * only (the up's own containers are starting on the same CPU then). A size with no healthy value here is not judged.
 */
const HEALTHY_PACE_BY_SIZE: Record<string, number> = { small: 22 };
const PACE_LIMIT = 1.5;
/** Pages a second, in or out, over a step, from which this machine is said to have been swapping heavily (decision host-pace-2). */
const HEAVY_SWAP_PER_SECOND = 500;
const heavySwap = (swap: SwapDelta | undefined): boolean => Boolean(swap?.read && Math.max(swap.swapinsPerSecond ?? 0, swap.swapoutsPerSecond ?? 0) >= HEAVY_SWAP_PER_SECOND);
const swapSaid = (swap: SwapDelta | undefined): string =>
  !swap?.read ? "this machine's swap counters were not read" : `this machine over the step: swap-ins ${swap.swapins} (${swap.swapinsPerSecond}/s), swap-outs ${swap.swapouts} (${swap.swapoutsPerSecond}/s), swap in use ${swap.swapUsedMb ?? "?"} MB, load ${swap.load[0]} -> ${swap.load[1]}${heavySwap(swap) ? "; SWAPPING HEAVILY" : ""}`;
interface Pace {
  at: string;
  ms: number;
}
/** The `up:pace` marks in a sandbox's own timing text (its `rlocal up` writes one at its start and one at its end). Pure. */
function pacesIn(text: string): Pace[] {
  return [...text.matchAll(/^\{.*"phase":"up:pace".*\}$/gm)].flatMap(found => {
    try {
      const mark = JSON.parse(found[0]) as { at?: string; ms?: number };
      return Number.isFinite(Number(mark.ms)) ? [{ at: String(mark.at ?? "?"), ms: Number(mark.ms) }] : [];
    } catch {
      return [];
    }
  });
}
const healthyPace = (): number | undefined => HEALTHY_PACE_BY_SIZE[SIZE];
const startsOf = (paces: Pace[]): number[] => paces.filter(pace => pace.at === "start").map(pace => pace.ms);
const paceSaid = (paces: Pace[]): string =>
  paces.length
    ? `pace at an up's start ${startsOf(paces).join(", ") || "not marked"} ms (judges the host; ${healthyPace() === undefined ? `no healthy value recorded for size ${SIZE}, so not judged` : `healthy about ${healthyPace()} for ${SIZE}, slow over ${Math.round(healthyPace()! * PACE_LIMIT)}`}); at its end ${paces.filter(pace => pace.at !== "start").map(pace => pace.ms).join(", ") || "not marked"} ms (recorded only)`
    : "no up:pace mark";
const slowPace = (paces: Pace[]): boolean => healthyPace() !== undefined && startsOf(paces).some(ms => ms > healthyPace()! * PACE_LIMIT);
/** The pace marks of a sandbox's last bring-up, read from its timing file (one small exec; never fails a run). */
async function paceOf(at: SandboxTarget): Promise<Pace[]> {
  const got = await execOnce(at, `grep '"phase":"up:pace"' /work/.rlocal-timing.jsonl 2>/dev/null | tail -n 2`, { timeoutSec: 20 }).catch(() => undefined);
  return pacesIn(got?.output ?? "");
}

function cli(cwd: string, args: string[], name: string, timeoutMs = 20 * 60_000, extra: Record<string, string> = {}): Promise<{ status: number; output: string; seconds: number; swap: SwapDelta }> {
  mkdirSync(LOGS, { recursive: true });
  const began = Date.now();
  const swapBefore = hostSwap();
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1", ...extra }).filter(([name]) => name !== "FORCE_COLOR")) });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      writeFileSync(join(LOGS, `${name}.log`), run.redact(output));
      const swap = swapDelta(swapBefore, hostSwap());
      const seconds = Math.round((Date.now() - began) / 100) / 10;
      // Beside every time this harness prints: what this machine (the host of every sandbox) was doing over the step.
      run.note(`host over ${name} (${seconds} s)`, swapSaid(swap));
      resolve({ status: code ?? 1, output, seconds, swap });
    });
  });
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const p90 = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * 0.9))] ?? 0;

/** Cuts every socket this process holds to the exec gateway, as a network loss would: no close frame, no goodbye. */
function dropGatewaySockets(): number {
  let dropped = 0;
  for (const handle of (process as unknown as { _getActiveHandles(): Array<{ remotePort?: number; destroy?: () => void }> })._getActiveHandles()) {
    if (handle.remotePort === 2226 && typeof handle.destroy === "function") {
      handle.destroy();
      dropped += 1;
    }
  }
  return dropped;
}

interface ReadReply {
  where: { sandbox?: { id: string }; branch?: string; generation: number; applied: number };
  files: Array<{ path: string; content?: string; hash?: string; error?: string }>;
}
interface EditReply {
  where: ReadReply["where"];
  ok: boolean;
  generation?: number;
  hashes?: Record<string, string | null>;
  rebuilds?: string[];
  refused?: { reason: string };
}

// ---- the run ----------------------------------------------------------------------------------------------------

async function connection(staged: Stage, target: SandboxTarget): Promise<void> {
  const held = connectionTo(target);
  const FILE = "apps/api/workspace-harness.txt";

  // The daemon runs on after the bring-up's own exec has ended, and it is not what keeps the sandbox: it is detached,
  // and the one session the platform counts is `rlocal alive`, which ends by itself when there has been no work for
  // one linger (design 4.6; src/alive.ts). Until 2026-12-07 this check read "the daemon is the command of a durable
  // session ... running", which was the model before lifetime was owned from inside: on the built model the sessions
  // the platform lists may all have exited by now, and that is as designed. What it is for: the daemon answers, and it
  // says of the counted session either that it runs or when and why it ended.
  const sessions = await sessionsOf(target);
  const lifeState = (await held.request<{ alive?: { session?: { running: boolean; ended?: { at: string; why: string } } } }>("/state", {})).reply.alive?.session;
  run.check(
    "connection: the daemon runs on after the bring-up's own exec has ended, detached, and says of the sandbox's one counted session that it runs, or when and why it ended (lifetime is owned from inside, by work in hand)",
    lifeState !== undefined && (lifeState.running === true || /no work in hand/.test(lifeState.ended?.why ?? "")),
    `the daemon's /state: session ${lifeState ? (lifeState.running ? "running" : `ended ${lifeState.ended?.at ?? "?"}: ${lifeState.ended?.why ?? "no reason recorded"}`) : "not said"}; sessions listed by the platform: ${sessions.map(session => `${session.name.slice(0, 12)}… ${session.running ? "running" : `exited ${session.exitCode}`}`).join(", ") || "none"}`,
  );

  // One stream: open, a /read, an /edit, a /read of the edit.
  const first = await held.request<ReadReply>("/read", { files: [{ path: ".railway/railway.ts" }] });
  run.check("connection: a /read goes from this machine to the daemon in the sandbox over the held stream, through the relay", first.status === 200 && Boolean(first.reply.files?.[0]?.content?.includes("railway")) && first.reply.where?.sandbox?.id === target.sandboxId, `status ${first.status} in ${first.ms} ms (includes opening the stream); where: sandbox ${String(first.reply.where?.sandbox?.id).slice(0, 8)}, branch ${first.reply.where?.branch ?? "?"}, generation ${first.reply.where?.generation}; ${first.reply.files?.[0]?.content?.length ?? 0} bytes of .railway/railway.ts, hash ${first.reply.files?.[0]?.hash}`);
  run.timings.streamOpenToFirstReplyMs = first.ms;

  const edited = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: FILE, content: "written over the held stream\n" }] });
  run.check("connection: an /edit goes over the same stream and the daemon answers with the generation it made", edited.status === 200 && edited.reply.ok === true && typeof edited.reply.generation === "number" && held.streams === 1, `status ${edited.status} in ${edited.ms} ms; ok ${edited.reply.ok}, generation ${edited.reply.generation}, rebuilds [${(edited.reply.rebuilds ?? []).join(", ")}]; streams opened so far: ${held.streams}`);
  const back = await held.request<ReadReply>("/read", { files: [{ path: FILE }] });
  run.check("connection: the next /read on the stream returns what the /edit wrote, at the edit's generation or later", back.reply.files?.[0]?.content === "written over the held stream\n" && back.reply.where.generation >= (edited.reply.generation ?? Infinity), `content ${JSON.stringify(back.reply.files?.[0]?.content)}, generation ${back.reply.where?.generation}, in ${back.ms} ms`);

  // Round trips, one at a time, then pipelined.
  const single: number[] = [];
  for (let index = 0; index < 30; index += 1) single.push((await held.request<ReadReply>("/read", { files: [{ path: FILE }] })).ms);
  run.timings.roundTripMedianMs = median(single);
  run.timings.roundTripP90Ms = p90(single);
  const began = performance.now();
  const many = await Promise.all(Array.from({ length: 50 }, () => held.request<ReadReply>("/read", { files: [{ path: FILE }] })));
  const pipelinedMs = performance.now() - began;
  run.timings.pipelinedPerRequestMs = Math.round((pipelinedMs / many.length) * 10) / 10;
  run.check("connection: one request on the held stream costs one round trip, and requests in flight together are pipelined", median(single) < 1500 && many.every(reply => reply.status === 200) && pipelinedMs < median(single) * many.length * 0.5 && held.streams === 1, `30 /read one at a time: median ${median(single)} ms, p90 ${p90(single)} ms, min ${Math.min(...single)} ms; 50 sent together: ${Math.round(pipelinedMs)} ms in all, ${run.timings.pipelinedPerRequestMs} ms each; still ${held.streams} stream`);

  // The daemon's process, before the drop.
  const pidOf = async (): Promise<string> => ((await inside(staged.copy.project, recordOf(staged.copy.project)!, staged.facts).sh(`sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' ${target.projectDir}/.railway/local/apply-server.json`)).output.trim().split("\n").at(-1) ?? "");
  const pidBefore = await pidOf();

  // A request the daemon runs once, with an id of our choosing; then the socket is cut and the same id is sent again.
  const id = `harness-${Date.now().toString(36)}`;
  const once = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: `${FILE}.once`, content: "once\n" }] }, { id });
  const streamsBefore = held.streams;
  const dropped = dropGatewaySockets();
  await sleep(1500);
  const dropAt = performance.now();
  const again = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: `${FILE}.once`, content: "once\n" }] }, { id });
  const reconnectMs = Math.round(performance.now() - dropAt);
  run.timings.reconnectToReplyMs = reconnectMs;
  // What shows the resent id was not run a second time: a write with no hash over a file that exists is refused as
  // stale whenever it really runs (a NEW id shows that), and the file still holds what the first run wrote (a write
  // that names that content's hash is accepted). Since a4b61f0 the second request carried the hash while the check
  // still expected a refusal, so it could not pass; both halves are asked now.
  const unhashed = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: `${FILE}.once`, content: "twice\n" }] });
  const fresh = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: `${FILE}.once`, content: "twice\n", hash: hashOf("once\n") }] });
  const pidAfter = await pidOf();
  run.check(
    "connection: after the socket is cut, a new stream reaches the same daemon and a resent request id gets the kept reply, not a second run",
    dropped >= 1 && held.streams === streamsBefore + 1 && once.reply.ok === true && again.status === 200 && again.reply.generation === once.reply.generation && again.reply.ok === true && unhashed.reply.ok === false && unhashed.reply.refused?.reason === "stale" && fresh.reply.ok === true && pidBefore !== "" && pidBefore === pidAfter,
    `${dropped} socket(s) to the gateway destroyed; streams ${streamsBefore} -> ${held.streams}; id ${id}: first answer generation ${once.reply.generation}, resent after the drop: generation ${again.reply.generation} in ${reconnectMs} ms (a write with no hash over a file that exists is refused as stale when it really runs: a NEW id got ok=${unhashed.reply.ok}, reason ${unhashed.reply.refused?.reason}; a write naming the hash of what the first run wrote got ok=${fresh.reply.ok}; was: reason ${fresh.reply.refused?.reason}); daemon pid ${pidBefore} before, ${pidAfter} after`,
  );

  // Requests in flight when the socket is cut are answered on the next stream.
  const flying = Array.from({ length: 5 }, () => held.request<ReadReply>("/read", { files: [{ path: FILE }] }));
  dropGatewaySockets();
  const landed = await Promise.allSettled(flying);
  run.check("connection: requests in flight when the socket is cut are sent again under their ids and answered", landed.every(result => result.status === "fulfilled" && result.value.status === 200), `${landed.filter(result => result.status === "fulfilled").length} of ${landed.length} answered; streams now ${held.streams}`);
}

/** The checkout is made dirty before the bring-up: a modification, an untracked file, and an untracked file whose name says it holds secrets. */
const DIRTY = { modified: "apps/api/package.json", untracked: "apps/api/NOTES.harness.md", secret: "apps/api/.env.harness" };
function makeDirty(project: string): void {
  writeFileSync(join(project, DIRTY.modified), `${readFileSync(join(project, DIRTY.modified), "utf8").trimEnd()}\n\n`);
  writeFileSync(join(project, DIRTY.untracked), "uncommitted when the sandbox was created\n");
  writeFileSync(join(project, DIRTY.secret), "HARNESS_SECRET=never-leaves-this-machine\n");
}

async function seeded(staged: Stage, target: SandboxTarget, up: string, name: string | undefined): Promise<void> {
  const project = staged.copy.project;
  const head = git(project, "rev-parse", "HEAD").trim();
  const seen = await execOnce(target, [
    `echo "head=$(git rev-parse HEAD)"`,
    `echo "parent=$(git rev-parse HEAD^ 2>/dev/null)"`,
    `echo "subject=$(git log -1 --format=%s)"`,
    `echo "branch=$(git symbolic-ref --short HEAD)"`,
    `echo "host=$(git rev-parse refs/remotes/host/main 2>/dev/null)"`,
    `echo "commits=$(git rev-list --count HEAD)"`,
    `echo "status=$(git status --porcelain | grep -v workspace-harness | wc -l | tr -d ' ')"`,
    `echo "untracked=$(cat ${DIRTY.untracked} 2>/dev/null)"`,
    `echo "secret=$([ -e ${DIRTY.secret} ] && echo present || echo absent)"`,
    `echo "localenv=$([ -s .railway/local.env ] && echo present || echo absent)"`,
    `echo "remotes=$(git remote | wc -l | tr -d ' ')"`,
  ].join("; "), { cwd: target.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const line = up.split("\n").find(text => /is a clone of this repository/.test(text)) ?? "";
  run.note("seed: what the bring-up said", line.trim());
  run.check("seed: the repository is cloned into the sandbox at a known commit: the checkout's HEAD with its history, on a branch named for the sandbox, with no remote", fact.parent === head && fact.host === head && Boolean(name) && fact.branch === name && fact.remotes === "0", `checkout HEAD ${head.slice(0, 8)}; in the sandbox: host/main ${String(fact.host).slice(0, 8)}, HEAD^ ${String(fact.parent).slice(0, 8)}, ${fact.commits} commits, branch ${fact.branch} (sandbox name ${name}), ${fact.remotes} remotes`);
  run.check("seed: the uncommitted work of a dirty tree is carried in once, as one labelled commit on top; an untracked secret-named file is not sent and is named", fact.subject === UNCOMMITTED_AT_SEED && fact.untracked === "uncommitted when the sandbox was created" && fact.secret === "absent" && fact.status === "0" && new RegExp(`${DIRTY.secret.replace(/\./g, "\\.")} was not sent`).test(up), `HEAD is "${fact.subject}"; the untracked file arrived: ${fact.untracked === "uncommitted when the sandbox was created"}; ${DIRTY.secret} in the sandbox: ${fact.secret}; named in the output: ${new RegExp(`${DIRTY.secret.replace(/\./g, "\\.")} was not sent`).test(up)}; tree clean there: ${fact.status === "0"}; rlocal's own .railway/local.env handed over: ${fact.localenv}`);
  run.check("seed: the checkout keeps what the sandbox started from as a ref of its own, and nothing else changed in it", git(project, "rev-parse", `refs/rlocal/${id8(target.sandboxId)}/seed`).trim() === fact.head && git(project, "rev-parse", "HEAD").trim() === head, `refs/rlocal/${id8(target.sandboxId)}/seed = ${String(fact.head).slice(0, 8)} (the sandbox's HEAD); checkout HEAD still ${head.slice(0, 8)}`);
}

async function exported(staged: Stage, target: SandboxTarget, name: string): Promise<void> {
  const project = staged.copy.project;
  const id = id8(target.sandboxId);
  const before = { head: git(project, "rev-parse", "HEAD").trim(), status: git(project, "status", "--porcelain"), config: readFileSync(join(project, ".git", "config"), "utf8") };
  const far = farOf({ id: target.sandboxId, environment: target.environmentId }, "launchpad");
  // The edits the connection leg made through the daemon are work in progress in the sandbox.
  const first = await exportOnce(far, project);
  run.timings.exportFirstMs = first.ms;
  const wip = targetRefs(project, target.sandboxId)[`refs/rlocal/${id}/wip/${name}`];
  const shown = wip ? git(project, "show", `${wip}:apps/api/workspace-harness.txt`) : "";
  run.check("export: the work in progress in the sandbox arrives in the checkout's repository as a snapshot ref, checked by its SHA-256", first.complete && shown === "written over the held stream\n", `complete ${first.complete}${first.why ? ` (${first.why})` : ""} at generation ${first.generation}: ${Object.keys(first.updated).join(", ") || "nothing"}; ${first.bytes} bytes in ${first.ms} ms; the snapshot holds the file the /edit wrote: ${shown === "written over the held stream\n"}`);
  // A commit made in the sandbox itself (as a door-A agent's own git would).
  const made = await execOnce(target, `git add -A && git -c user.name=agent -c user.email=agent@sandbox commit -q -m "harness: a commit made in the sandbox" && git rev-parse HEAD`, { cwd: target.projectDir });
  const commit = made.output.trim().split("\n").at(-1) ?? "";
  const second = await exportOnce(far, project);
  run.timings.exportSecondMs = second.ms;
  const refs = targetRefs(project, target.sandboxId);
  const after = { head: git(project, "rev-parse", "HEAD").trim(), status: git(project, "status", "--porcelain"), config: readFileSync(join(project, ".git", "config"), "utf8") };
  run.check("export: work leaves the sandbox as a branch the user can fetch from their own repository, review and merge: its commits are refs there, with no remote configured", second.complete && refs[`refs/remotes/rlocal-${id}/${name}`] === commit && git(project, "branch", "-r").includes(`rlocal-${id}/${name}`) && git(project, "remote").trim() === "" && git(project, "diff", "--stat", `HEAD...refs/remotes/rlocal-${id}/${name}`).includes("workspace-harness.txt"), `complete ${second.complete}${second.why ? ` (${second.why})` : ""}: refs/remotes/rlocal-${id}/${name} = ${String(refs[`refs/remotes/rlocal-${id}/${name}`]).slice(0, 8)}, the sandbox's commit ${commit.slice(0, 8)}; shown by git branch -r; ${second.bytes} bytes in ${second.ms} ms; \`git diff HEAD...<ref>\` shows the change`);
  run.check("export: the checkout's own HEAD, status and git configuration are byte-identical before and after (W13)", JSON.stringify(after) === JSON.stringify(before), `HEAD ${after.head.slice(0, 8)}, ${after.status.split("\n").filter(Boolean).length} uncommitted path(s) as before, .git/config unchanged: ${after.config === before.config}`);
  const third = await exportOnce(far, project);
  run.timings.exportNothingNewMs = third.ms;
  run.check("export: with nothing new, an export moves nothing and no bundle travels", third.complete && third.bytes === 0 && Object.keys(third.updated).length === 0, `complete ${third.complete}, ${third.bytes} bytes, ${Object.keys(third.updated).length} refs, ${third.ms} ms`);
}

/** W13: from a directory that holds nothing of the sandbox, by its name: attach, edit, export. */
async function byName(target: SandboxTarget, name: string): Promise<void> {
  const elsewhere = mkdtempSync(join(tmpdir(), "rlocal-elsewhere-"));
  git(elsewhere, "init", "-q", "--bare");
  const config = readFileSync(join(elsewhere, "config"), "utf8");
  const attached = await attachByName(target.environmentId, name);
  const edit = await connectionTo(attached.target).request<EditReply>("/edit", { operations: [{ op: "write", path: "apps/api/by-name.harness.txt", content: "edited from a directory that knows only the name\n" }] });
  const out = await exportOnce({ ...farOf({ id: attached.target.sandboxId, environment: attached.target.environmentId }, "launchpad") }, elsewhere);
  const wip = targetRefs(elsewhere, attached.target.sandboxId)[`refs/rlocal/${id8(attached.target.sandboxId)}/wip/${name}`];
  run.check("identity: from an empty directory, by the sandbox's name alone: attached, edited, and its work exported into a repository there, whose configuration is untouched (W13)", attached.target.sandboxId === target.sandboxId && attached.target.projectDir === target.projectDir && edit.reply.ok === true && out.complete && Boolean(wip) && git(elsewhere, "show", `${wip}:apps/api/by-name.harness.txt`).includes("knows only the name") && readFileSync(join(elsewhere, "config"), "utf8") === config, `name ${name} -> sandbox ${attached.target.sandboxId.slice(0, 8)}, workspace ${attached.target.projectDir} (from the sandbox's own record), branch ${attached.branch}; edit ok ${edit.reply.ok}; export complete ${out.complete}${out.why ? ` (${out.why})` : ""}: ${out.bytes} bytes (a whole bundle: this repository held nothing) in ${out.ms} ms; config byte-identical: ${readFileSync(join(elsewhere, "config"), "utf8") === config}`);
  rmSync(elsewhere, { recursive: true, force: true });
}

async function forks(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  const project = staged.copy.project;
  const base = connectionTo(target);
  // Work in the base that is in no commit: both forks must have it.
  const marker = `at the seal ${Date.now().toString(36)}`;
  await base.request("/edit", { operations: [{ op: "write", path: "at-seal.harness.txt", content: `${marker}\n` }] });
  const baseHead = (await execOnce(target, "git rev-parse HEAD", { cwd: target.projectDir })).output.trim();
  const timing = join(LOGS, "fork-timing.jsonl");
  rmSync(timing, { force: true });
  process.env.RLOCAL_TIMING_FILE = timing;
  const forked = await cli(project, ["sandbox", "fork", ...where, "--labels", "one,two", "--size", SIZE, "--idle-minutes", "20"], "2-fork", 25 * 60_000);
  delete process.env.RLOCAL_TIMING_FILE;
  const marks = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { phase: string; ms?: number; sealedMs?: number; ok?: boolean; label?: string; guard?: string; running?: number }) : [];
  const saved = recordOf(project)!;
  const [one, two] = ["one", "two"].map(label => saved.forks?.find(fork => fork.label === label));
  run.timings.forkS = forked.seconds;
  const sealed = marks.find(entry => entry.phase === "copy:sealed");
  const unsealed = marks.find(entry => entry.phase === "copy:unsealed");
  if (sealed?.ms !== undefined) run.timings.sealMs = sealed.ms;
  if (unsealed?.sealedMs !== undefined) run.timings.baseSealedForMs = unsealed.sealedMs;
  run.check("forks: two forks asked for together both end ready", forked.status === 0 && Boolean(one?.id && two?.id), `exit ${forked.status} in ${forked.seconds} s; ${run.oneLine(forked.output.split("\n").filter(line => /fork|ready|sealed/i.test(line)).slice(-6).join(" | "), 400)}`);
  if (!one?.id || !two?.id) return;
  const facts = await Promise.all([one, two].map(fork => readSandbox(fork.id, target.environmentId)));
  run.check("forks: the base is sealed once however many are asked for, and every fork is a copy of the base (fork-copies-together); the base is open again", sealed?.ok === true && unsealed?.ok === true && facts[0]?.sourceSandboxId === target.sandboxId && facts[1]?.sourceSandboxId === target.sandboxId && ((await base.request<{ lock?: string }>("/state", {})).reply.lock === "open"), `seal ${sealed?.ms} ms; the base was sealed for ${unsealed?.sealedMs} ms in all; lineage: one <- ${String(facts[0]?.sourceSandboxId).slice(0, 8)} (base ${target.sandboxId.slice(0, 8)}), two <- ${String(facts[1]?.sourceSandboxId).slice(0, 8)}`);
  const boots = marks.filter(entry => entry.phase === "boot:state");
  run.check("forks: a fork boots with no workload container running (rlocal's router, which a seal leaves up, is the only thing that may), and nothing was stopped by the first exec", boots.length === 2 && boots.every(entry => entry.running === 0 && entry.stopped === 0), `first exec in each fork saw: ${boots.map(entry => `guard=${entry.guard} workload running=${entry.running} stopped=${entry.stopped} router=${entry.router}`).join("; ")}`);
  const inForks = await Promise.all([one, two].map(async fork => {
    const there: SandboxTarget = { ...target, sandboxId: fork.id };
    const state = await connectionTo(there).request<{ lock?: string; manifest?: { sandboxId?: string } }>("/state", {});
    const read = await connectionTo(there).request<ReadReply>("/read", { files: [{ path: "at-seal.harness.txt" }] });
    const seen = await execOnce(there, `echo "head=$(git rev-parse HEAD)"; echo "branch=$(git symbolic-ref --short HEAD)"; echo "guard=$(nft list tables 2>/dev/null | grep -c rlocal_guard)"; echo "containers=$(docker ps -q | wc -l | tr -d ' ')"`, { cwd: target.projectDir });
    const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
    return { fork, there, lock: state.reply.lock, manifest: state.reply.manifest?.sandboxId, branch: read.reply.where?.branch, content: read.reply.files?.[0]?.content, fact };
  }));
  run.check("forks: each fork is on its own branch, named for it, at the base's commit, with the base's uncommitted work as it was at the seal (W7, the code half)", inForks.every(each => each.lock === "open" && each.manifest === each.fork.id && each.branch === each.fork.name && each.fact.branch === each.fork.name && each.fact.head === baseHead && each.content === `${marker}\n`), inForks.map(each => `${each.fork.label}: lock ${each.lock}, branch ${each.branch} (name ${each.fork.name}), HEAD ${String(each.fact.head).slice(0, 8)} (base ${baseHead.slice(0, 8)}), the file written before the seal: ${each.content === `${marker}\n`}, guard tables ${each.fact.guard}, ${each.fact.containers} containers running`).join("; "));
  // An edit in one fork is in that fork only.
  await connectionTo(inForks[0]!.there).request("/edit", { operations: [{ op: "write", path: "apps/api/only-in-one.harness.txt", content: "one\n" }] });
  const elsewhere = await Promise.all([target, inForks[1]!.there].map(async there => (await connectionTo(there).request<ReadReply>("/read", { files: [{ path: "apps/api/only-in-one.harness.txt" }] })).reply.files?.[0]?.error));
  run.check("forks: an edit in one fork is in no other sandbox", elsewhere.every(error => error === "missing"), `base: ${elsewhere[0]}, two: ${elsewhere[1]}`);
  // Each fork's work goes to the checkout on its own branch.
  const exports = await Promise.all(inForks.map(each => exportOnce(farOf({ id: each.fork.id, environment: target.environmentId }, "launchpad"), project)));
  run.check("forks: each fork's work is exported to the checkout on that fork's own branch", exports.every(each => each.complete) && inForks.every(each => Object.keys(targetRefs(project, each.fork.id)).some(ref => ref === `refs/rlocal/${id8(each.fork.id)}/wip/${each.fork.name}` || ref === `refs/remotes/rlocal-${id8(each.fork.id)}/${each.fork.name}`)), inForks.map((each, index) => `${each.fork.label}: complete ${exports[index]!.complete}${exports[index]!.why ? ` (${exports[index]!.why})` : ""}, ${Object.keys(targetRefs(project, each.fork.id)).join(", ")}`).join("; "));
  // Keep one: the other is destroyed, its work verified in the checkout first, so with discard: no capture is taken.
  const kept = await cli(project, ["sandbox", "destroy", ...where, "--keep", "one"], "3-keep", 10 * 60_000);
  const after = recordOf(project)!;
  let gone = "";
  for (let attempt = 0; attempt < 24; attempt += 1) {
    gone = (await readSandbox(two.id, target.environmentId).catch(() => undefined))?.status ?? "gone";
    if (/DESTROYED|gone/.test(gone)) break;
    await sleep(5000);
  }
  const captures = (await listTemplates(target.environmentId).catch(() => [])).map(entry => entry.name);
  run.check("keep one: the others are destroyed only after their unpushed work is verified in the checkout, with discard (no capture is taken); home is now the kept fork", kept.status === 0 && /DESTROYED|gone/.test(gone) && !captures.includes(`teardown.${two.id}`) && (after as { home?: string }).home === one.id && /home is now/.test(kept.output) && Boolean(targetRefs(project, two.id)[`refs/remotes/rlocal-${id8(two.id)}/${two.name}`]), `exit ${kept.status} in ${kept.seconds} s; two is ${gone}; teardown.${two.id.slice(0, 8)}… captured: ${captures.includes(`teardown.${two.id}`)}; record's home: ${String((after as { home?: string }).home).slice(0, 8)} (one ${one.id.slice(0, 8)}); two's branch still in the checkout: ${Boolean(targetRefs(project, two.id)[`refs/remotes/rlocal-${id8(two.id)}/${two.name}`])}; ${run.oneLine(kept.output.split("\n").filter(line => /home is now|kept fork|not verified/.test(line)).join(" | "), 300)}`);
  for (const each of inForks) disconnect(each.there);
}

async function lifetime(staged: Stage, target: SandboxTarget): Promise<boolean> {
  // Work that is in no export: written straight to the disk, after the last one.
  await execOnce(target, `echo "on the disk only" > apps/api/unexported.harness.txt`, { cwd: target.projectDir });
  // Lifetime is owned from inside, by work in hand (design 4.6; src/alive.ts). The sandbox's counted session asks the
  // daemon whether there is work and ends at the first asking where there has been none for one linger
  // (`lingerMs`: half the idle timeout, ten minutes at most); the platform may then take the sandbox after its idle
  // timeout. So the promise is: NOT before linger + one idle timeout after the daemon's LAST WORK. The rest is the
  // platform's pace, and no upper bound is promised (the bound below is only where this harness stops looking).
  // The linger counts from the daemon's last work, not from the last platform exec (a plain exec does not go through
  // the daemon), so the last thing done here before the wait is a request to the daemon: a /state over the held
  // stream. Then the stream is closed and nothing of this process stays attached.
  // Until 2026-12-07 this beat asserted the older model: the daemon's durable session alone holds the sandbox for
  // three idle timeouts, and it is reaped only once `rlocal down` has ended the daemon.
  const lastWork = await connectionTo(target).request<{ lock?: string }>("/state", {});
  const began = Date.now();
  disconnect(target);
  const LINGER_S = lingerMs(IDLE_MINUTES) / 1000;
  const NOT_BEFORE_S = LINGER_S + IDLE_MINUTES * 60;
  const HOLD_S = NOT_BEFORE_S + IDLE_MINUTES * 60 * 4;
  let status = "RUNNING";
  let lastRunningS = 0;
  while (Date.now() - began < HOLD_S * 1000) {
    await sleep(5000);
    // A plain read of the row: not an exec, not a heartbeat, not a request to the daemon; it extends nothing.
    status = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "gone";
    if (status !== "RUNNING") break;
    lastRunningS = Math.round((Date.now() - began) / 1000);
  }
  const heldFor = Math.round((Date.now() - began) / 1000);
  run.timings.heldWithoutClientS = heldFor;
  run.timings.lastSeenRunningS = lastRunningS;
  run.check(
    `lifetime: with an idle timeout of ${IDLE_MINUTES} minute, nothing attached and no work in hand, the sandbox is not taken before one linger plus one idle timeout after the daemon's last work (${NOT_BEFORE_S} s), and is then taken by the platform's idle timer with nobody asking (owned from inside, by work in hand)`,
    /DESTROY|gone/.test(status) && lastRunningS >= NOT_BEFORE_S,
    `the daemon's last work: a /state request over the held stream (answered ${lastWork.status}); still RUNNING ${lastRunningS} s after it and ${status} when read at ${heldFor} s, with nothing attached (not before ${NOT_BEFORE_S} s = a linger of ${LINGER_S} s + the idle timeout of ${IDLE_MINUTES * 60} s; no upper bound is promised, this harness looks for ${HOLD_S} s)`,
  );
  if (!/DESTROY|gone/.test(status)) return false;
  // Nobody declared that teardown safe: the platform captured the disk first.
  const capture = `teardown.${target.sandboxId}`;
  let captured = false;
  for (let attempt = 0; attempt < 12 && !captured; attempt += 1) {
    captured = (await listTemplates(target.environmentId).catch(() => [])).some(entry => entry.name === capture);
    if (!captured) await sleep(5000);
  }
  run.check("destroy with unpushed work on the disk and no client attached (the idle reap): the platform captures the disk first, so nothing is stranded", captured, `checkpoint ${capture} ${captured ? "exists" : "was not found"} in the environment (the file written after the last export is on it; booting it is resume's second case)`);
  return captured;
}

/** Resume's second case: the sandbox is gone, its capture exists. A new sandbox of the same name from that disk. */
async function resumed(staged: Stage, old: SandboxTarget, name: string, where: string[]): Promise<void> {
  const project = staged.copy.project;
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", "--no-auto-template", "--volume", "db=fork", "--only", "api", "--no-watch"], "4-resume", 20 * 60_000, { RLOCAL_RESUME: name });
  run.timings.resumeS = up.seconds;
  const saved = recordOf(project);
  const said = up.output.split("\n").find(line => /resuming/.test(line)) ?? "";
  run.note("resume: what it said", said.trim());
  if (!run.check("resume: by name, the sandbox being gone: a new sandbox is started from its capture, and the output says so and that the data is a fresh fork", up.status === 0 && Boolean(saved?.id) && saved!.id !== old.sandboxId && /from its capture/.test(said) && /fresh fork of the environment/.test(said), `exit ${up.status} in ${up.seconds} s; new sandbox ${String(saved?.id).slice(0, 8)} (was ${old.sandboxId.slice(0, 8)}), name ${saved?.name}`)) return;
  const there: SandboxTarget = { ...old, sandboxId: saved!.id };
  const seen = await execOnce(there, `echo "branch=$(git symbolic-ref --short HEAD)"; echo "disk=$(cat apps/api/unexported.harness.txt 2>/dev/null)"; echo "committed=$(git log --format=%s | grep -c 'a commit made in the sandbox')"; echo "status=$(git status --porcelain | wc -l | tr -d ' ')"`, { cwd: old.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const state = await connectionTo(there).request<{ lock?: string; manifest?: { sandboxId?: string }; where?: { branch?: string } }>("/state", {});
  run.check("resume returns to the code as it was left: the same branch, the commit made in the sandbox, and the uncommitted file that was only ever on its disk; the workspace is open under the new sandbox's id", fact.branch === name && fact.disk === "on the disk only" && fact.committed === "1" && state.reply.lock === "open" && state.reply.manifest?.sandboxId === saved!.id && saved!.name === name, `branch ${fact.branch} (was ${name}); the file written after the last export, never exported: "${fact.disk}"; the sandbox's own commit in the log: ${fact.committed}; ${fact.status} uncommitted path(s); lock ${state.reply.lock}, manifest ${String(state.reply.manifest?.sandboxId).slice(0, 8)}`);
  disconnect(there);
  if (!run.keep) await deleteTemplate(old.environmentId, `teardown.${old.sandboxId}`).catch(() => {});
}

/** Waits until at most `most` sandboxes that are not this run's are live in the environment (Stacker has about 16 GB for all of them). */
async function room(staged: Stage, most: number, why: string): Promise<void> {
  const began = Date.now();
  for (let said = false; ; ) {
    const saved = recordOf(staged.copy.project);
    const mine = new Set([saved?.id, ...(saved?.forks ?? []).map(fork => fork.id)]);
    const others = (await liveSandboxes(staged.facts.environmentId).catch(() => undefined))?.filter(box => !mine.has(box.id));
    // HARNESS_ROOM: the coordinator's word that this run goes beside more; what it went beside is in the note either way.
    if (others && others.length <= Math.max(most, Number(process.env.HARNESS_ROOM) || 0)) return void run.note(`room ${why}`, `this machine's load ${loadavg().map(value => value.toFixed(2)).join(" ")}; ${others.length} other live sandbox(es) (${others.map(box => box.name ?? box.id.slice(0, 8)).join(", ") || "none"}); waited ${Math.round((Date.now() - began) / 1000)} s`);
    if (!said) console.log(`      waiting ${why}: ${others?.length ?? "?"} other live sandboxes, room for ${most}`);
    said = true;
    await sleep(10_000);
  }
}

/** `once` (design 4.5), end to end: a command that must run exactly once, across a cut stream and across a killed command line. */
async function once(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  const project = staged.copy.project;
  const count = async (file: string) => Number((await execOnce(target, `wc -l < ${file} 2>/dev/null || echo 0`)).output.trim()) || 0;
  // (a) In this process: the stream is cut while the command runs; the connection sends the request again under its id.
  const first = `once-a-${Date.now().toString(36)}`;
  const fileA = `/tmp/${first}.count`;
  const began = Date.now();
  const asked = runIn(target, { once: first, command: `echo started >> ${fileA}; sleep 12; echo finished-a`, timeoutSec: 120 });
  for (let waited = 0; waited < 30_000 && (await count(fileA)) === 0; waited += 500) await sleep(500);
  const streamsBefore = connectionTo(target).streams;
  const dropped = dropGatewaySockets();
  const reply = await asked.catch(error => ({ error: String(error), output: "" }) as Awaited<typeof asked>);
  const again = await runIn(target, { once: first, command: `echo started >> ${fileA}; sleep 12; echo finished-a`, timeoutSec: 30 });
  run.check(
    "once: a command marked once, its stream cut while it ran: the request is sent again on a new stream, the caller gets the command's own result, and it ran exactly once; asked again, it is reported and not started",
    dropped > 0 && reply.exitCode === 0 && /finished-a/.test(reply.output) && (await count(fileA)) === 1 && again.recorded === true && again.exitCode === 0 && connectionTo(target).streams > streamsBefore,
    `${dropped} socket(s) cut; reply exit ${reply.exitCode}${reply.error ? ` (${reply.error})` : ""}, output ${JSON.stringify(reply.output.trim().slice(-40))}; started ${await count(fileA)} time(s); streams ${streamsBefore} -> ${connectionTo(target).streams}; second ask: recorded ${again.recorded}, exit ${again.exitCode}; ${Date.now() - began} ms in all for a 12 s command`,
  );
  // (b) Through the command line: `rlocal sandbox run --once`, killed (by PID) while the command runs; then asked again.
  const second = `once-b-${Date.now().toString(36)}`;
  const fileB = `/tmp/${second}.count`;
  const args = ["sandbox", "run", ...where, "--once", second, "--timeout", "120", "--", `echo started >> ${fileB}; sleep 20; echo finished-b`];
  const env = Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1" }).filter(([, value]) => value !== undefined)) as Record<string, string>;
  const child = spawn(RLOCAL, args, { cwd: project, stdio: "ignore", env });
  const exited = new Promise<number | null>(resolve => child.on("close", (code, signal) => resolve(signal ? null : code)));
  const startedAt = Date.now();
  for (let waited = 0; waited < 60_000 && (await count(fileB)) === 0; waited += 500) await sleep(500);
  const reachedMs = Date.now() - startedAt;
  if (child.pid) process.kill(child.pid, "SIGKILL");
  const killed = (await exited) === null;
  const retry = await cli(project, args, "5-once-again", 5 * 60_000);
  const result = await cli(project, ["sandbox", "run", ...where, "--once", second, "--timeout", "120"], "5-once-result", 5 * 60_000);
  run.timings.onceAgainS = retry.seconds;
  run.check(
    "once, through the CLI: `rlocal sandbox run --once <name>` killed while its command ran; the same command line again starts nothing and says so; asked by name, it gives the command's output and exit code; the command ran exactly once",
    killed && /was already started/.test(retry.output) && result.status === 0 && /finished-b/.test(result.output) && (await count(fileB)) === 1,
    `first command line reached the sandbox in ${reachedMs} ms and was killed: ${killed}; again: exit ${retry.status} in ${retry.seconds} s (${run.oneLine(retry.output).slice(0, 160)}); by name: exit ${result.status} in ${result.seconds} s, output ${JSON.stringify(result.output.trim().split("\n")[0])}; started ${await count(fileB)} time(s)`,
  );
}

/** Resume's first case (design 5.3): the sandbox is still running; another checkout of the repository asks for it by name. */
async function running(staged: Stage, target: SandboxTarget, name: string, where: string[]): Promise<void> {
  const source = staged.copy.project;
  const other = join(mkdtempSync(join(tmpdir(), "rlocal-other-")), "launchpad");
  cpSync(source, other, { recursive: true, verbatimSymlinks: true, filter: from => !relative(source, from).startsWith(join(".railway", "local")) || relative(source, from) === join(".railway", "local.env") });
  const before = (await execOnce(target, `echo "$(git rev-parse HEAD) $(git symbolic-ref --short HEAD) $(git status --porcelain | wc -l | tr -d ' ')"`, { cwd: target.projectDir })).output.trim();
  const liveBefore = (await liveSandboxes(target.environmentId)).map(box => box.id).sort();
  const up = await cli(other, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", String(IDLE_MINUTES), "--no-auto-template", "--volume", "db=fork", "--only", "api", "--no-watch"], "6-resume-running", 20 * 60_000, { RLOCAL_RESUME: name });
  run.timings.resumeRunningS = up.seconds;
  const saved = recordOf(other);
  const after = (await execOnce(target, `echo "$(git rev-parse HEAD) $(git symbolic-ref --short HEAD) $(git status --porcelain | wc -l | tr -d ' ')"`, { cwd: target.projectDir })).output.trim();
  const liveAfter = (await liveSandboxes(target.environmentId)).map(box => box.id).sort();
  const mineAfter = liveAfter.filter(id => !staged.liveBefore.has(id));
  const said = up.output.split("\n").find(line => /resum|still running|is running/i.test(line)) ?? "";
  run.note("resume (running): what it said", said.trim());
  run.check(
    "resume: by name, the sandbox still running, from another checkout with no record of it: that checkout now points at the same sandbox, no sandbox was created, and the workspace's commit, branch and uncommitted work are untouched",
    up.status === 0 && saved?.id === target.sandboxId && before === after && mineAfter.length === liveBefore.filter(id => !staged.liveBefore.has(id)).length,
    `exit ${up.status} in ${up.seconds} s; the other checkout's record: ${saved?.id?.slice(0, 8)} (the sandbox: ${target.sandboxId.slice(0, 8)}); this run's live sandboxes before/after: ${liveBefore.filter(id => !staged.liveBefore.has(id)).length}/${mineAfter.length}; workspace before "${before}" after "${after}"; ${run.oneLine(said).slice(0, 200)}`,
  );
  rmSync(join(other, ".."), { recursive: true, force: true });
}

type Routed = { label: string; own: string; outside: string };
/**
 * Which name a fork serves its api under: asked from this machine over HTTPS at the fork's own public name, which
 * is not its base's and not another fork's (the platform routes a name to one sandbox).
 */
async function addresses(target: SandboxTarget, baseDomain: string | undefined, forks: { id: string; label: string; api?: string }[]): Promise<{ baseHost: string; routed: Routed[] }> {
  const baseHost = (baseDomain ?? "").split("@")[0]!;
  const routed = await Promise.all(forks.map(async fork => {
    const own = (fork.api ?? "").split("@")[0]!;
    const outside = spawnSync("curl", ["-s", "-o", "/dev/null", "-m", "20", "-w", "%{http_code}", `https://${own}/health`], { encoding: "utf8" }).stdout.trim();
    return { label: fork.label, own, outside };
  }));
  return { baseHost, routed };
}
const served = (baseHost: string, routed: Routed[]) => Boolean(baseHost) && routed.every(each => each.own && each.own !== baseHost && each.outside === "200") && new Set(routed.map(each => each.own)).size === routed.length;
const saidOf = (baseHost: string, routed: Routed[]) => `base ${baseHost}; ${routed.map(each => `${each.label}: https://${each.own}/health from here -> ${each.outside}`).join("; ")}`;

/** One fork, to ask which public address it serves under (the sweep's check, without four sandboxes). */
async function address(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  const project = staged.copy.project;
  const timing = join(LOGS, "address-timing.jsonl");
  rmSync(timing, { force: true });
  const forked = await cli(project, ["sandbox", "fork", ...where, "--labels", "x", "--size", SIZE, "--idle-minutes", "20"], "6-address-fork", 30 * 60_000, { RLOCAL_TIMING_FILE: timing });
  const saved = recordOf(project)!;
  const fork = saved.forks?.find(each => each.label === "x");
  if (forked.status !== 0 || !fork?.id) return run.check("address: one fork of the base ends ready", false, `exit ${forked.status} in ${forked.seconds} s; ${run.oneLine(forked.output).slice(-300)}`);
  const { baseHost, routed } = await addresses(target, saved.domains?.api, [{ id: fork.id, label: "x", api: fork.domains?.api }]);
  const ready = marksOf(timing).filter(entry => entry.phase === "stream:reply" && entry.route === "/ready" && entry.status === 200);
  run.check("address: a fork serves its api under its own public address, and not under its base's", served(baseHost, routed), `fork in ${forked.seconds} s; ${saidOf(baseHost, routed)}; /ready answered in ${ready.map(entry => `${entry.ms} ms`).join(", ")}`);
}

/** Work in hand in a sandbox for `seconds` (a command marked once), so its counted session and the sandbox outlive a leg that does not touch it. */
const keepAlive = (target: SandboxTarget, seconds: number): Promise<unknown> => runIn(target, { once: `harness-keep-${Date.now().toString(36)}`, command: `sleep ${seconds}`, timeoutSec: 2 }).catch(() => undefined);

/**
 * A fork pass's time split into ours, the platform's and the workload's, on the path of the fork that ended last
 * (test/harness/sweep-facts.ts `forkSplit`): printed after every pass, kept in the report (`timings.split.<pass>`)
 * and as a table beside the logs (`split-<pass>.md`). The headline is the "ours" figure; the other two are beside it.
 */
function splitSaid(name: string, timing: string): void {
  const split = forkSplit(marksOf(timing), label => (existsSync(join(LOGS, `evidence-${name}-${label}.txt`)) ? readFileSync(join(LOGS, `evidence-${name}-${label}.txt`), "utf8") : undefined));
  if (!split) return void run.note(`${name}: ours / platform / workload`, "no split: the pass left no fork whose bring-up ended");
  writeFileSync(join(LOGS, `split-${name}.md`), `${splitTable(split.steps)}\n\n${split.text}\n`);
  for (const owner of ["ours", "platform", "workload", "total"] as const) run.timings[`split.${name}.${owner}S`] = split[owner];
  run.note(`${name}: ours / platform / workload`, `${split.text}. By step: ${split.steps.map(step => `${step.owner} ${(step.end - step.start).toFixed(1)} (${step.step.split(":")[0]!.slice(0, 60)})`).join("; ")}`);
}

/** From a fork command's marks: when each step happened (seconds after the command began), and what the base was while its copies were taken. */
function forkTable(timing: string): { text: string; sealedThroughout: boolean } {
  const marks = marksOf(timing);
  const zero = Number(marks.find(entry => entry.phase === "cli:start")?.ts ?? marks[0]?.ts ?? 0);
  const at = (entry: Record<string, unknown> | undefined) => (entry ? ((Number(entry.ts) - zero) / 1000).toFixed(1) : "?");
  const all = (phase: string) => marks.filter(entry => entry.phase === phase);
  const span = (phase: string) => {
    const list = all(phase).map(entry => (Number(entry.ts) - zero) / 1000);
    return list.length ? `${Math.min(...list).toFixed(1)} to ${Math.max(...list).toFixed(1)}` : "?";
  };
  const base = all("copy:base");
  const sealedThroughout = base.length === 2 && base.every(entry => entry.lock === "sealed") && Number(base[0]!.daemon) > 0 && base[0]!.daemon === base[1]!.daemon;
  const unsealed = all("copy:unsealed")[0];
  const text = [
    // Which seal the daemon says it took (its answer to /seal), beside the kind this pass asked for by name, if any.
    `/seal replied ${at(all("copy:sealed")[0])}: ${sealOf(marks)}`,
    `forks asked ${span("fork:request")}, answered ${span("fork:answered")}, RUNNING ${span("fork:running")}`,
    `exec reached ${span("fork:reachable")}, session asked ${span("session:early")}, Docker answered ${span("boot:state")}, /ready 200 at ${span("copy:ready")} (${all("copy:ready").map(entry => `${entry.ms} ms`).join(", ")})`,
    `rlocal up ended ${span("fork:up-end")}`,
    `base while copied: ${base.map(entry => `${entry.when}: lock ${entry.lock}, daemon ${entry.daemon}, load ${entry.load}`).join("; ") || "not read"}; unseal ok ${unsealed?.ok} (pending ${unsealed?.pending}) with the base sealed ${unsealed ? Math.round(Number(unsealed.sealedMs) / 100) / 10 : "?"} s (includes the second reading)`,
    // What vouching for the copies cost (save-vouched for forks): the exec before the copies and the one after, on the base; the check inside each fork's first exec.
    `vouched: before the copies ${all("fork:whole").map(entry => `${entry.execMs} ms (still after ${entry.waitedS} s; syncs and manifest ${entry.ms} ms; ok ${entry.ok})`).join(", ") || "no mark"}; after them, on the base, ${all("fork:after").map(entry => `${entry.execMs} ms (unmoved ${entry.ok}${entry.why ? `: ${entry.why}` : ""})`).join(", ") || "no mark"}; in the chain, on the first fork, ${all("fork:first-after").map(entry => `${entry.execMs} ms (unmoved ${entry.ok}${entry.why ? `: ${entry.why}` : ""})`).join(", ") || "not asked"}; each fork's own check ${all("disk:checked").map(entry => `${entry.ms} ms`).join(", ") || "no mark"}; forks destroyed as not vouched: ${all("fork:not-vouched").length}`,
    `daemon:unreachable ${all("daemon:unreachable").length}, whole tool tree resent ${all("sync:resent").length}, files of rlocal sent to a fork ${all("remote:staged").map(entry => entry.toolSent).join(",")}`,
    `this machine's load ${loadavg().map(value => value.toFixed(1)).join(" ")}`,
  ].join(" | ");
  return { text, sealedThroughout };
}

/**
 * The same base forked four ways again, this time as the chain (RLOCAL_FORKS_CHAIN=1: one copy of the sealed base,
 * the rest copies of that fork), to set beside the default (every copy asked of the sealed base at once) on one base.
 */
async function chain(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "chain", order: "chain", labels: ["e", "f", "g", "h"], before: ["b"], env: { RLOCAL_FORKS_CHAIN: "1" }, how: "one copy of the sealed base, the rest from that fork (the chain, behind its switch)" });
}

/** A third pass on the same base, the default order again, so a shift in load between the first two shows as a spread. */
async function again(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "again", order: "together", labels: ["i", "j", "k", "l"], before: ["a", "b", "c", "d", "e", "f", "g", "h"], env: {}, how: "every copy asked of the sealed base at once (the default, a second time)" });
}

/**
 * Door B beside the terminal (`--with doorb`, after `again`): the same four forks of the same base, asked of the MCP
 * server attached to it. Its split is set beside the cold pass's: the cold number is the terminal's.
 */
async function doorb(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "doorb", order: "together", labels: ["u", "v", "w", "x"], before: ["i", "j", "k", "l", "q", "r", "s", "t"], env: {}, how: "asked through door B (railway_fork, the job borrowing the server's stream)", door: "tool" });
}

/** Door B once more (`--with doorb2`, after `again2`): the second sample of the pair. */
async function doorb2(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "doorb2", order: "together", labels: ["m", "n", "o", "p"], before: ["i", "j", "k", "l", "q", "r", "s", "t", "u", "v", "w", "x"], env: {}, how: "asked through door B (railway_fork, the job borrowing the server's stream; a second time)", door: "tool" });
}

/** The same once more (`--with again2`): a second sample of the default order on a base copied before. */
async function again2(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "again2", order: "together", labels: ["q", "r", "s", "t"], before: ["i", "j", "k", "l", "u", "v", "w", "x"], env: {}, how: "every copy asked of the sealed base at once (the default, a third time)" });
}

/**
 * With the automatic template on: the base's background save has its own log in the checkout, which goes with the
 * temp directory. It is kept with the run's evidence, once the save has ended (or after two minutes without the log
 * growing), and how it ended is said: a failed save's own words were lost in run 30-D's second try.
 */
async function saveLogKept(staged: Stage): Promise<void> {
  const log = join(staged.copy.project, ".railway", "local", "auto-template.log");
  const ended = /automatic template \S+ saved from sandbox|no automatic template was (saved|kept)|^Error|error:/im;
  let [size, still] = [-1, 0];
  while (still < 120) {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    if (ended.test(text)) break;
    still = text.length === size ? still + 3 : 0;
    size = text.length;
    await sleep(3000);
  }
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  writeFileSync(join(LOGS, "auto-template.log"), run.redact(text));
  const saved = /automatic template (\S+) saved from sandbox/.exec(text)?.[1];
  run.note("auto: how the base's background save ended, by its own log (kept as auto-template.log)", saved ? `saved as ${saved}` : `NOT saved; its last lines: ${run.oneLine(text.split("\n").filter(Boolean).slice(-4).join(" | ")).slice(-700) || "the log is empty or absent"}`);
}

/** The script run inside a sandbox for a pass's store, git and process facts (test/harness/store-facts.mjs). */
const STORE_FACTS = readFileSync(new URL("./store-facts.mjs", import.meta.url), "utf8");

/** Runs the facts script in one sandbox: sent whole in the one exec, its JSON line read, its output kept in the logs. Never fails a run by itself. */
async function storeFacts(at: SandboxTarget, file: string, mode: "mark" | "read", tag: string, extra: "" | "check" | "light" = ""): Promise<StoreFacts | undefined> {
  const ran = await execOnce(at, `cat > /tmp/.store-facts.mjs <<'RLOCAL_STORE_FACTS_END'\n${STORE_FACTS}\nRLOCAL_STORE_FACTS_END\nnode /tmp/.store-facts.mjs ${mode} ${tag} ${extra}`, { cwd: at.projectDir, timeoutSec: extra === "check" ? 900 : 600 }).catch(error => ({ status: 1, output: String(error) }));
  writeFileSync(join(LOGS, `facts-${file}.txt`), `${run.redact(ran.output)}\n`);
  return factsOf(ran.output);
}

/**
 * Before a pass's fork command: a marker is written into every store of the base (a row, a key, an object), and the
 * base's workload processes and its daemon's environment are read. Nothing heavy: the timed command follows at once.
 */
async function beforeSeal(name: string, target: SandboxTarget): Promise<{ tag: string; before: StoreFacts | undefined }> {
  const tag = `${name}-${Date.now().toString(36)}`;
  const marked = await storeFacts(target, `${name}-mark`, "mark", tag);
  const before = await storeFacts(target, `${name}-base-before`, "read", tag, "light");
  run.note(`${name}: a marker written into each of the base's stores just before the fork command`, `tag ${tag}: ${JSON.stringify(marked ?? "not written").slice(0, 300)}`);
  return { tag, before };
}

/**
 * What review round 19 says a sweep under the default seal must show, per pass, read after the pass's times are
 * taken (so none of this is inside a time): which seal, by the daemon's own word and with RLOCAL_SEAL nowhere; the
 * base's after-check and no fork refused; every fork's stores against the base's, its Postgres's own account of its
 * start, `rlocal check`; git in the base and in each fork; the base's workload processes before and after. (Sandboxes
 * nobody received are counted by `strayCheck`, on every pass.)
 */
async function sealFacts(staged: Stage, target: SandboxTarget, pass: { name: string; asked?: "stop" | "freeze"; clientSeal: string | undefined; timing: string; tag: string; before: StoreFacts | undefined; made: Array<{ id: string; label: string } | undefined> }): Promise<void> {
  const { name, tag } = pass;
  const marks = marksOf(pass.timing);
  const all = (phase: string) => marks.filter(entry => entry.phase === phase);
  const sealMark = all("seal:steps")[0] as { seal?: unknown; asked?: unknown; fellBack?: unknown } | undefined;
  const took: "freeze" | "stop" = sealMark?.seal === "freeze" ? "freeze" : "stop";
  // (i) Which seal, and that nothing forced it.
  const shown = sealShown({ ...(pass.asked ? { asked: pass.asked } : {}), clientEnv: pass.clientSeal, daemonEnv: pass.before?.daemon?.sealInEnv, mark: sealMark });
  run.check(pass.asked ? `${name}: the base was sealed by the ${pass.asked}, asked for by name, by the daemon's own answer` : `${name}: the default seal is the freeze: RLOCAL_SEAL is set nowhere (this process, the daemon's own environment) and the daemon's answer says frozen, not fell back`, shown.ok, shown.text);
  // (ii) The base's after-check, with the workload as the seal left it; no fork refused.
  const after = all("fork:after");
  const forks = pass.made.filter((fork): fork is { id: string; label: string } => Boolean(fork?.id));
  run.check(
    `${name}: the base's after-check passed under the ${took} and no fork was refused`,
    after.length === 1 && after[0]!.ok === true && all("fork:not-vouched").length === 0 && all("disk:checked").length === forks.length && forks.length === pass.made.length,
    `after-check: ${after.map(entry => `ok ${entry.ok} in ${entry.execMs} ms${entry.why ? ` (${entry.why})` : ""}`).join(", ") || "no mark"}; forks destroyed as not vouched: ${all("fork:not-vouched").length}; forks whose own disk check passed: ${all("disk:checked").length} of ${pass.made.length}`,
  );
  // The base after the unseal, and every fork, read together (a check first, then a dump, in each: nothing is timed from here on).
  const [base, ...inForks] = await Promise.all([storeFacts(target, `${name}-base-after`, "read", tag), ...forks.map(fork => storeFacts({ ...target, sandboxId: fork.id }, `${name}-${fork.label}`, "read", tag, "check"))]);
  for (const fork of forks) disconnect({ ...target, sandboxId: fork.id });
  // (iii) Every fork's data is the base's at the seal, by the marker and the sums; its Postgres says how it started; check n of n.
  const data = forks.map((fork, index) => {
    const facts = inForks[index];
    const stores = sameStores(base, facts);
    const started = facts?.db?.absent ? { ok: true, text: "no database" } : startedSaid(facts?.db?.started, took);
    // The check is asked first in each fork, before the dump and the fsck; a fail is asked again after 30 s and stays a fail.
    const upEnded = all("fork:up-end").find(entry => entry.label === fork.label)?.ts;
    const checked = checkTold(facts, typeof upEnded === "number" ? upEnded : undefined);
    return { ok: stores.ok && started.ok && checked.ok, text: `${fork.label}: ${stores.text}; Postgres ${started.text}; ${checked.text}` };
  });
  run.check(
    `${name}: in every fork the marker written just before the seal is in each store, the dump and the sums equal the base's, Postgres ${took === "freeze" ? "recovered and" : ""} accepts connections, and rlocal check passes n of n`,
    data.length === pass.made.length && data.every(each => each.ok),
    `base: dump ${base?.db?.absent ? "no database" : base?.db?.dump}, marker rows ${base?.db?.proofRows ?? "-"}, cache ${base?.cache?.absent ? "absent" : `${base?.cache?.sum} (${base?.cache?.keys} keys)`}, bucket ${base?.bucket?.absent ? "absent" : `${base?.bucket?.sum} (${base?.bucket?.files} marker files)`} | ${data.map(each => each.text).join(" | ")}`,
  );
  run.note(`${name}: what each fork's Postgres log said of its start (the redo is recorded, not judged)`, forks.map((fork, index) => `${fork.label}: ${run.oneLine(inForks[index]?.db?.started ?? "not read", 400)}`).join(" | "));
  // (v) git, whole, in the base and in each fork.
  const gits = [{ label: "base", facts: base }, ...forks.map((fork, index) => ({ label: fork.label, facts: inForks[index] }))].map(each => ({ label: each.label, ...gitSound(each.facts?.git) }));
  run.check(`${name}: git fsck --full passes and git status reads, in the base after the unseal and in each fork`, gits.length === pass.made.length + 1 && gits.every(each => each.ok), gits.map(each => `${each.label}: ${each.text}`).join(" | "));
  // (vi) The base's workload after the unseal: the same processes after a freeze; under a stop they are new, which is said.
  const processes = sameProcesses(pass.before?.containers, base?.containers);
  const unsealed = all("copy:unsealed")[0] as { sealedMs?: number; ok?: boolean } | undefined;
  const sealedSaid = `the base was sealed ${unsealed?.sealedMs !== undefined ? (unsealed.sealedMs / 1000).toFixed(1) : "?"} s for ${pass.made.length} forks`;
  if (took === "freeze") run.check(`${name}: after the unseal the base's workload is the same processes as before the seal (start times and pids unchanged; jobs run by a schedule are counted apart)`, processes.same, `${processes.count} container(s) before, jobs apart; ${processes.changed.length ? `changed: ${processes.changed.join("; ")}` : "none changed"}; ${sealedSaid}`);
  else run.note(`${name}: the base's workload after a stop (new processes are what a stop is)`, `${processes.count} container(s) before; ${processes.changed.length} changed; ${sealedSaid}`);
  // Jobs a schedule started in the base meanwhile: recorded with their times against the seal, not judged here.
  const sealedMark = all("copy:sealed")[0] as { ts?: number; ms?: number } | undefined;
  const unsealedAt = (unsealed as { ts?: number } | undefined)?.ts;
  const jobs = jobsSaid(processes.jobs, sealedMark?.ts !== undefined && sealedMark.ms !== undefined ? sealedMark.ts - sealedMark.ms : undefined, unsealedAt);
  run.note(`${name}: jobs started in the base between the read before the seal and the read after the unseal (${jobs.inside} between the seal's ask and the unseal's answer)`, `${jobs.text}; the job's time is the sandbox's clock, the seal's (asked ${sealedMark?.ts !== undefined && sealedMark.ms !== undefined ? new Date(sealedMark.ts - sealedMark.ms).toISOString() : "?"}, unseal answered ${unsealedAt !== undefined ? new Date(unsealedAt).toISOString() : "?"}) are this machine's`);
}

/**
 * Sandboxes nobody received, counted after EVERY pass, ended well or not (a pass that failed is where one is most
 * likely): any live sandbox copied from this run's base or one of its forks that the checkout's record does not name.
 */
async function strayCheck(staged: Stage, target: SandboxTarget, name: string): Promise<void> {
  const received = (recordOf(staged.copy.project)?.forks ?? []).map(fork => fork.id);
  const live = await sandboxRoom(target.environmentId).then(room => room.live, () => undefined);
  const strays = live ? leftBehind(live, target.sandboxId, received) : undefined;
  run.check(`${name}: the platform holds no sandbox copied from this run's base or forks that nobody received`, strays !== undefined && strays.length === 0, strays === undefined ? "the environment's sandboxes could not be listed" : strays.length ? `LEFT BEHIND: ${strays.map(stray => `${stray.id} (${stray.status ?? "?"}, copied from ${stray.from.slice(0, 8)})`).join(", ")}` : `${live!.length} live in the environment, ${live!.filter(sandbox => received.includes(sandbox.id)).length} of them this run's forks, none unrecorded`);
}

/** Which seal a pass's base was under, by the daemon's own answer as the client marked it (`seal:steps`). */
function sealOf(marks: Array<Record<string, unknown>>): string {
  const step = marks.find(entry => entry.phase === "seal:steps");
  if (!step || typeof step.seal !== "string") return "seal not said";
  return `seal ${step.seal}${step.asked ? ` (asked for by name: ${String(step.asked)})` : " (the daemon's default)"}${step.fellBack ? `, fell back: ${String(step.fellBack)}` : ""}`;
}

/**
 * What a person meets (decision auto-template-on): with `--with auto` the base is brought up with the automatic
 * template ON, so a save of it is taken in the background soon after it is ready. `--with auto,settled` waits here
 * until that save has been taken, checked and named (its own log says so) before any fork is asked for, and reports
 * the save's times by its marks; `--with auto` alone asks for the forks at once, while the save may be in flight.
 * The wait is bounded on no progress (the save's log not growing for five minutes), never on total time.
 */
async function settled(staged: Stage, target: SandboxTarget): Promise<void> {
  const log = join(staged.copy.project, ".railway", "local", "auto-template.log");
  const began = Date.now();
  let [text, grewAt, kept, gaveUp] = ["", Date.now(), false, false];
  while (!kept && !gaveUp && Date.now() - grewAt < 5 * 60_000) {
    const now = existsSync(log) ? readFileSync(log, "utf8") : "";
    if (now.length !== text.length) grewAt = Date.now();
    text = now;
    kept = /automatic template \S+ saved from sandbox/.test(text);
    gaveUp = /no automatic template was (saved|kept)/.test(text);
    if (!kept && !gaveUp) await sleep(3000);
  }
  const marks = marksOf(join(LOGS, "base-timing.jsonl"));
  const at = (phase: string) => marks.filter(entry => entry.phase === phase).at(-1);
  const [asked, answered, after, named] = [at("save:request"), at("save:answered"), at("save:after"), at("save:named")];
  const span = (from: Record<string, unknown> | undefined, to: Record<string, unknown> | undefined) => (from && to ? `${((Number(to.ts) - Number(from.ts)) / 1000).toFixed(1)} s` : "no marks");
  run.check(
    "auto: the base's background save was taken, checked and named before any fork was asked for",
    kept,
    `waited ${Math.round((Date.now() - began) / 1000)} s after the bring-up returned; the platform answered the save ${span(asked, answered)} after it was asked (${marks.filter(entry => entry.phase === "save:request").length} request(s)); the after-check ${after ? `ok ${after.ok}` : "no mark"}; named in ${named?.ms ?? "?"} ms; the save's log: ${run.oneLine(text.split("\n").filter(Boolean).slice(-4).join(" | "), 500)}`,
  );
  // The base at rest again before the timed fork: the save's hold released, nothing building.
  await sleep(15_000);
}

/** A fourth pass on the same base, the default order under the STOP seal (RLOCAL_SEAL=stop sent with /seal), to set beside the freeze like for like. */
async function stopped(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  await pass(staged, target, where, { name: "stop", order: "together", seal: "stop", labels: ["m", "n", "o", "p"], before: ["i", "j", "k", "l"], env: { RLOCAL_SEAL: "stop" }, how: "every copy asked of the sealed base at once, the base sealed by the stop" });
}

/**
 * Whether the forks of a pass were copied in the order it asked for, by the checkout's record (a fork copied from
 * another fork carries `via`): together, none does; in the chain, every fork but the first names the first.
 */
function lineage(order: "together" | "chain", made: Array<{ id: string; label: string; via?: string } | undefined>): { ok: boolean; text: string } {
  const first = made[0]?.id;
  const ok = made.every((fork, index) => fork !== undefined && (order === "together" || index === 0 ? fork.via === undefined : fork.via === first));
  return { ok, text: made.map(fork => (fork ? `${fork.label} <- ${fork.via ? `fork ${made.find(other => other?.id === fork.via)?.label ?? fork.via.slice(0, 8)}` : "base"}` : "not made")).join(", ") };
}

const QUIET_FILE = "/tmp/raildev-quiet";
/**
 * The quiet rule, with three agents live at once (coordinator, 2026-12-06 21:56Z): whoever makes the file writes its
 * own agent id and a UTC time into it; it is made only when it is not there (another's is waited for, never
 * overwritten), removed only when its content is still this run's, and a pass during which it stopped being this
 * run's is HOST SHARED and not quoted.
 */
const QUIET_OWNER = `${process.env.HARNESS_AGENT ?? "sandbox-client aded9891fcff06d66"} pid ${process.pid}`;
const quietSaid = (): string | undefined => {
  try {
    return readFileSync(QUIET_FILE, "utf8");
  } catch {
    return undefined;
  }
};
async function quietHeld<T>(name: string, timed: () => Promise<T>): Promise<T> {
  const mine = `${QUIET_OWNER} ${name} ${new Date().toISOString()}\n`;
  const waitBegan = Date.now();
  let waitedFor = "";
  for (;;) {
    try {
      // Exclusive: made only if it is not there.
      writeFileSync(QUIET_FILE, mine, { flag: "wx" });
      break;
    } catch {
      waitedFor ||= run.oneLine(quietSaid() ?? "a file that went away", 120);
      if (Date.now() - waitBegan > 20 * 60_000) throw new Error(`${QUIET_FILE} was another's for 20 minutes (${waitedFor}); this pass was not started`);
      await sleep(1000);
    }
  }
  let lostAt: number | undefined;
  let lostTo = "";
  const began = Date.now();
  const waitedS = Math.round((began - waitBegan) / 1000);
  const watch = setInterval(() => {
    const now = quietSaid();
    if (now !== mine && lostAt === undefined) {
      lostAt = Date.now();
      lostTo = now === undefined ? "removed" : `replaced by: ${run.oneLine(now, 120)}`;
    }
  }, 500);
  try {
    return await timed();
  } finally {
    clearInterval(watch);
    const atEnd = quietSaid();
    if (atEnd !== mine && lostAt === undefined) {
      lostAt = Date.now();
      lostTo = atEnd === undefined ? "removed" : `replaced by: ${run.oneLine(atEnd, 120)}`;
    }
    // Removed only if it is still this run's.
    if (atEnd === mine) rmSync(QUIET_FILE, { force: true });
    run.timings[`${name}QuietMine`] = lostAt === undefined ? 1 : 0;
    run.note(`${name}: the quiet file over the timed command`, `${lostAt === undefined ? "this run's throughout" : `HOST SHARED, not to be quoted: the file stopped being this run's ${((lostAt - began) / 1000).toFixed(1)} s into the command (${lostTo})`}; made after waiting ${waitedS} s${waitedFor ? ` for another's (${waitedFor})` : ""}; content: ${mine.trim()}`);
  }
}

/**
 * The same four forks asked through door B (`--with doorb`): this process is the MCP server (mcp/server.ts, loaded
 * here as its own harnesses load it), attached to the base and holding its stream; `railway_fork` starts the fork
 * job, which borrows that stream (decision borrowed-stream) instead of opening one. Timed from the tool call to the
 * job's end, and returned in the shape of a command so the pass's checks and its split are the cold pass's own.
 * The marks of this process are taken out of the job's timing file: the split is the job's.
 */
async function forkByTool(staged: Stage, target: SandboxTarget, name: string, labels: string[], timing: string): Promise<{ status: number; output: string; seconds: number; swap: SwapDelta }> {
  const project = staged.copy.project;
  Object.assign(process.env, { RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILWAY_PROJECT: staged.facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: staged.facts.environmentId, RAILWAY_MCP_CWD: project, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "20", RAILWAY_MCP_SKILL: "0", RAILWAY_MCP_WORKSPACE: "1", RLOCAL_WORKSPACE: "1", RLOCAL_INSTANCE: "", NO_COLOR: "1" });
  // No target is named for the server: this checkout's sandbox was started by the CLI, and a call with no target
  // follows the checkout's own sandbox record (the tools owner's b27fdb8; run 33-B's first try was refused before it).
  delete process.env.RAILWAY_MCP_TARGET;
  // The server's own waits between the tool call and the job's start are in its trace (`fork.beforeStart`).
  const traceFile = join(LOGS, `${name}-mcp-trace.jsonl`);
  rmSync(traceFile, { force: true });
  process.env.RAILWAY_MCP_TRACE = traceFile;
  const server = await import("../../mcp/server.ts");
  const remote = await import("../../mcp/remote.ts");
  const said = (result: unknown): string => (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
  // A status attaches the server to the base as the client of its relay, and with that it lends the stream.
  // Asked until it has: an attach is skipped while the server's own connection to the platform is not up yet, and
  // only the next status tries again (the tools owner's word, mcp/server.ts attachRelay).
  let status = "";
  let calls = 0;
  const attachBegan = Date.now();
  // At least one status, also when the relay is attached already: it is what gives the server its recent count of the
  // environment's sandboxes, by which railway_fork starts its job beside the room check (the tools owner's 14dd999).
  for (let attempt = 0; attempt < 6 && (attempt === 0 || !server.relayOf(target.sandboxId)); attempt += 1) {
    if (attempt) await sleep(3000);
    calls += 1;
    status = said(await server.callTool("railway_status", { cwd: project, target: "sandbox", wait_seconds: 0 }).catch(error => ({ content: [{ text: String(error) }] })));
  }
  const relay = server.relayOf(target.sandboxId);
  const attached = relay ? await Promise.race([relay.attached, sleep(60_000).then(() => false)]) : false;
  // How many statuses it took: more than one means a fork asked right after a first status would have used its own stream.
  const attachS = Math.round((Date.now() - attachBegan) / 100) / 10;
  appendFileSync(timing, `${JSON.stringify({ ts: Date.now(), pid: 0, phase: "doorb:attached", calls, s: attachS, attached })}\n`);
  run.timings[`${name}AttachCalls`] = calls;
  run.timings[`${name}AttachS`] = attachS;
  run.note(`${name}: railway_status calls until the server was attached to the base`, `${calls} call(s), ${attachS} s to relayOf(base) attached ${attached}${calls > 1 ? "; the FIRST status did not attach: a fork asked right after it would have opened its own stream" : ""}`);
  let before: number | undefined;
  for (let waited = 0; waited < 10_000 && (before = await server.lentCarried(target.sandboxId)) === undefined; waited += 250) await sleep(250);
  // The held stream answers now, before the clock starts: what is timed is a fork asked of a server already attached.
  const held = await connectionTo(target).request<{ lock?: string }>("/state", {}, { timeoutMs: 20_000 }).then(answer => `${answer.status} in ${answer.ms} ms, lock ${answer.reply.lock}`, error => `failed: ${String(error).slice(0, 120)}`);
  run.check(`${name}: this process is the MCP server attached to the base, its stream held and lent before the fork is asked`, attached === true && before !== undefined && /^200 /.test(held), `relay ${relay ? `attached ${attached}` : "never started"}; lending ${before === undefined ? "not listening" : `listening, ${before} carried so far`}; /state on the held stream: ${held}; status said: ${run.oneLine(status, 160)}`);
  const swapBefore = hostSwap();
  let began = Date.now();
  let asked = "";
  let state: "running" | "succeeded" | "failed" | "never started" = "never started";
  let log = "";
  await quietHeld(name, async () => {
   began = Date.now();
   try {
    // The job is spawned with this process's environment: the timing file is named for it only while it is started.
    process.env.RLOCAL_TIMING_FILE = timing;
    asked = said(await server.callTool("railway_fork", { cwd: project, labels, size: SIZE }).catch(error => ({ content: [{ text: `railway_fork threw: ${String(error)}` }] })));
    delete process.env.RLOCAL_TIMING_FILE;
    const site = remote.siteFor({ cwd: project } as never);
    for (const deadline = began + 30 * 60_000; Date.now() < deadline; await sleep(250)) {
      const job = remote.readForkJob(site);
      if (!job) break;
      state = job.state;
      log = job.log;
      if (job.state !== "running") break;
    }
   } finally {
    delete process.env.RLOCAL_TIMING_FILE;
   }
  });
  const seconds = Math.round((Date.now() - began) / 100) / 10;
  const swap = swapDelta(swapBefore, hostSwap());
  writeFileSync(join(LOGS, `8-${name}-fork.log`), run.redact(`railway_fork said:\n${asked}\n\nthe job's log:\n${log}`));
  // The job's marks only: this process (the server) marks its own streams while the job is started.
  const lines = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(Boolean) : [];
  writeFileSync(timing, lines.filter(line => !line.includes(`"pid":${process.pid},`)).map(line => `${line}\n`).join(""));
  const marks = marksOf(timing);
  const jobBegan = Number(marks.find(entry => entry.phase === "cli:start")?.ts);
  const after = await server.lentCarried(target.sandboxId);
  const borrowed = marks.filter(entry => entry.phase === "stream:borrowed" && entry.box === target.sandboxId).length;
  const notLent = marks.filter(entry => entry.phase === "stream:not-lent");
  const sealRelay = marks.find(entry => entry.phase === "stream:relay" && entry.route === "/seal");
  run.timings[`${name}ToolToJobS`] = Number.isFinite(jobBegan) ? Math.round((jobBegan - began) / 100) / 10 : -1;
  const beforeStart = (existsSync(traceFile) ? readFileSync(traceFile, "utf8").split("\n") : []).flatMap(line => {
    try {
      const entry = JSON.parse(line) as { fork?: { beforeStart?: Record<string, unknown> } };
      return entry.fork?.beforeStart ? [entry.fork.beforeStart] : [];
    } catch {
      return [];
    }
  }).at(-1);
  run.note(`${name}: the server's waits between the tool call and the job's start (its trace, fork.beforeStart)`, beforeStart ? JSON.stringify(beforeStart) : "no fork.beforeStart in the trace");
  delete process.env.RAILWAY_MCP_TRACE;
  run.check(
    `${name}: the fork job borrowed the server's stream to the base: its requests were carried by the lender, it opened no relay of its own there`,
    borrowed === 1 && notLent.length === 0 && !sealRelay && before !== undefined && after !== undefined && after - before >= 3,
    `stream:borrowed ${borrowed}; stream:not-lent ${notLent.length}${notLent[0] ? ` (${String(notLent[0].why).slice(0, 120)})` : ""}; a relay's start marks on the job's /seal: ${sealRelay ? "PRESENT" : "none"}; requests the lender carried over the pass: ${before} -> ${after}; from the tool call to the job's process starting: ${run.timings[`${name}ToolToJobS`]} s (the server's own work before it spawns the job; not in the split, which starts at the job)`,
  );
  return { status: state === "succeeded" ? 0 : 1, output: `${asked}\n${log}`, seconds, swap };
}

async function pass(staged: Stage, target: SandboxTarget, where: string[], options: { name: string; order: "together" | "chain"; seal?: "stop" | "freeze"; labels: string[]; before: string[]; env: Record<string, string>; how: string; door?: "tool" }): Promise<void> {
  const project = staged.copy.project;
  const { name, labels } = options;
  // The forks of the pass before are destroyed first: never more than the base and four forks of this run alive.
  for (const label of options.before) {
    const kept = recordOf(project)?.forks?.find(fork => fork.label === label);
    if (!kept) continue;
    const gone = await cli(project, ["sandbox", "destroy", ...where, "--box", label], `8-${name}-destroy-${label}`, 10 * 60_000);
    let status = "?";
    for (let attempt = 0; attempt < 30; attempt += 1) {
      status = (await readSandbox(kept.id, target.environmentId).catch(() => undefined))?.status ?? "gone";
      if (/DESTROYED|gone/.test(status)) break;
      await sleep(4000);
    }
    run.note(`${name}: fork ${label} of the pass before destroyed`, `exit ${gone.status} in ${gone.seconds} s; ${status}`);
  }
  await keepAlive(target, 900);
  // The base: open again, its services up, nothing building, for a quiet half minute.
  let state: { lock?: string; down?: boolean; builds?: { building?: number } } = {};
  for (let waited = 0; waited < 5 * 60_000; waited += 5000) {
    state = (await connectionTo(target).request<typeof state>("/state", {}).catch(() => ({ reply: {} as typeof state }))).reply;
    if (state.lock === "open" && !state.down && !state.builds?.building) break;
    await sleep(5000);
  }
  await sleep(30_000);
  await room(staged, 2, `before the four forks (${name})`);
  const timing = join(LOGS, `${name}-timing.jsonl`);
  rmSync(timing, { force: true });
  const sealing = await beforeSeal(name, target);
  const watching = stealWatch(target, name);
  // The quiet rule: while this file is there the other agents on this machine hold off their browsers and test runs.
  // Made just before the timed command and removed right after it, whatever it did.
  const forked = options.door === "tool" ? await forkByTool(staged, target, name, labels, timing) : await quietHeld(name, () => cli(project, ["sandbox", "fork", ...where, "--box", "base", "--labels", labels.join(","), "--size", SIZE, "--idle-minutes", "20"], `8-${name}-fork`, 30 * 60_000, { RLOCAL_TIMING_FILE: timing, ...options.env }));
  run.timings[`${name}ForkS`] = forked.seconds;
  const stolen = (await watching.stop()).overall;
  const saved = recordOf(project)!;
  await baseServes(name, saved.domains?.api);
  const made = labels.map(label => saved.forks?.find(fork => fork.label === label));
  // What this pass made is this run's to destroy whatever the checkout's record says later: a resume that fails
  // rewrites the record without its forks (run 33-B2 left four alive). The ids are the marks' own.
  for (const entry of marksOf(timing)) if (typeof entry.box === "string" && typeof entry.label === "string" && !extraSandboxes.includes(entry.box)) extraSandboxes.push(entry.box);
  for (const fork of made) if (fork?.id && !extraSandboxes.includes(fork.id)) extraSandboxes.push(fork.id);
  const table = forkTable(timing);
  await evidence(target, name, made);
  await harm(target, name, made);
  passDone(name, forked.seconds, stolen, forked.status === 0, pacesOfPass(name, labels), forked.swap);
  splitSaid(name, timing);
  run.check(`${name}: four forks of the same base, ${options.how}, all end ready, the base sealed by one daemon while they were taken`, forked.status === 0 && made.every(fork => fork?.id) && table.sealedThroughout, `exit ${forked.status} in ${forked.seconds} s; base before: lock ${state.lock}, down ${state.down}; ${table.text}`);
  await strayCheck(staged, target, name);
  if (!made.every(fork => fork?.id)) return;
  const copiedAs = lineage(options.order, made);
  run.check(`${name}: the forks were copied in the order asked for (${options.order})`, copiedAs.ok, copiedAs.text);
  run.note(`${name}: which seal the base was under`, sealOf(marksOf(timing)));
  // A pass that asked for a seal by name is of that seal only if the daemon says it took it; a default pass is the freeze only with RLOCAL_SEAL nowhere.
  await sealFacts(staged, target, { name, ...(options.seal ? { asked: options.seal } : {}), clientSeal: options.env.RLOCAL_SEAL ?? process.env.RLOCAL_SEAL, timing, tag: sealing.tag, before: sealing.before, made });
  const { baseHost, routed } = await addresses(target, saved.domains?.api, made.map(fork => ({ id: fork!.id, label: fork!.label, api: fork!.domains?.api })));
  run.check(`${name}: each fork serves its api under its own public address`, served(baseHost, routed), saidOf(baseHost, routed));
}

/**
 * The CPU the base really gets through a pass: its counters read every 10 s (one small exec each), so the report
 * says what share of the pass the host took from it (steal) beside every time. `stop()` returns the summary.
 */
function stealWatch(target: SandboxTarget, name: string): { stop: () => Promise<{ overall: number | undefined; worst: number | undefined; samples: number }> } {
  const seen: Array<{ at: number; all: number; steal: number; wait: number }> = [];
  let going = true;
  const read = async (): Promise<void> => {
    const got = await execOnce(target, `awk '/^cpu /{print $2+$3+$4+$5+$6+$7+$8+$9, $9}' /proc/stat; sed -n 's/^some avg10=\\([0-9.]*\\).*/\\1/p' /proc/pressure/cpu`, { timeoutSec: 20 }).catch(() => undefined);
    const found = /^(\d+) (\d+)\n([0-9.]+)?/.exec(got?.output ?? "");
    if (found) seen.push({ at: Date.now(), all: Number(found[1]), steal: Number(found[2]), wait: Number(found[3] ?? -1) });
  };
  const loop = (async () => {
    while (going) {
      await read();
      for (let waited = 0; going && waited < 10_000; waited += 500) await sleep(500);
    }
    await read();
  })();
  return {
    stop: async () => {
      going = false;
      await loop;
      const between = seen.slice(1).map((sample, index) => stealOver(seen[index], sample)).filter((value): value is number => value !== undefined);
      const overall = stealOver(seen[0], seen.at(-1));
      const summary = { overall, worst: between.length ? Math.max(...between) : undefined, samples: seen.length };
      run.numbers[`${name}Steal`] = { ...summary, every10s: between, cpuWaitPct: seen.map(sample => sample.wait) };
      run.note(`${name}: the CPU the host took from the base through the pass (steal)`, `${overall ?? "unread"}% over the pass, worst 10 s ${summary.worst ?? "unread"}%, ${seen.length} samples; tasks waiting for a CPU (avg10) ${seen.map(sample => sample.wait).join(", ")}%`);
      return summary;
    },
  };
}

/** Steal over the measured step must be within this many points for two times to be set side by side. */
const LIKE_FOR_LIKE_POINTS = 5;

/**
 * The comparison rule: two passes are like for like only if the steal over each is within a few points; otherwise
 * the report says "not comparable" and prints no ratio. Pure.
 */
function compared(a: Pass, b: Pass): string {
  const slow = [a, b].filter(pass => pass.slow);
  if (slow.length) return `not comparable: ${slow.map(pass => `${pass.name} is marked HOST SLOW (${pass.slow})`).join("; ")}; ${a.name} ${a.seconds} s, ${b.name} ${b.seconds} s, no ratio`;
  const [paceA, paceB] = [Math.max(0, ...startsOf(a.paces ?? [])), Math.max(0, ...startsOf(b.paces ?? []))];
  if (paceA > 0 && paceB > 0 && Math.max(paceA, paceB) / Math.min(paceA, paceB) > PACE_LIMIT) return `not comparable: the forks' pace at their ups' start was ${paceA} ms in ${a.name} and ${paceB} ms in ${b.name} (more than ${PACE_LIMIT} times apart); ${a.name} ${a.seconds} s, ${b.name} ${b.seconds} s, no ratio`;
  if (a.steal === undefined || b.steal === undefined) return `not comparable: steal was not read over ${a.steal === undefined ? a.name : b.name} (${a.name} ${a.seconds} s, ${b.name} ${b.seconds} s)`;
  if (Math.abs(a.steal - b.steal) > LIKE_FOR_LIKE_POINTS) return `not comparable: the host took ${a.steal}% of the base's CPU over ${a.name} and ${b.steal}% over ${b.name} (more than ${LIKE_FOR_LIKE_POINTS} points apart); ${a.name} ${a.seconds} s, ${b.name} ${b.seconds} s, no ratio`;
  return `like for like (steal ${a.steal}% and ${b.steal}%): ${a.name} ${a.seconds} s, ${b.name} ${b.seconds} s, ${b.name} is ${(b.seconds / a.seconds).toFixed(2)} times ${a.name}`;
}

/** Each pass of this run, for the comparison at the end of the next. */
interface Pass {
  name: string;
  seconds: number;
  steal: number | undefined;
  ok: boolean;
  /** Every fork's `up:pace` marks over the pass. */
  paces?: Pace[];
  /** Why the pass is marked "host slow" (decision host-pace), when it is. */
  slow?: string;
}
const passes: Pass[] = [];
/** Whether a pass is "host slow": a pace over 1.5 times healthy in any fork, or this machine swapping heavily over the step. Pure. */
function hostSlow(paces: Pace[], swap: SwapDelta | undefined): string | undefined {
  const why = [...(slowPace(paces) ? [`the pace at an up's start reached ${Math.max(...startsOf(paces))} ms against a healthy ${healthyPace()} for ${SIZE}`] : []), ...(heavySwap(swap) ? [`this machine swapped ${Math.max(swap!.swapinsPerSecond ?? 0, swap!.swapoutsPerSecond ?? 0)} pages a second over it`] : [])];
  return why.length ? why.join(" and ") : undefined;
}
function passDone(name: string, seconds: number, steal: number | undefined, ok: boolean, paces: Pace[] = [], swap?: SwapDelta): void {
  const slow = hostSlow(paces, swap);
  run.note(`${name}: pace and this machine's swap over the pass`, `${paceSaid(paces)}; ${swapSaid(swap)}${slow ? `; HOST SLOW: ${slow}` : ""}`);
  const now: Pass = { name, seconds, steal, ok, paces, ...(slow ? { slow } : {}) };
  for (const earlier of passes) run.note(`comparison: ${earlier.name} and ${name}`, !earlier.ok || !ok ? `not comparable: ${!earlier.ok ? earlier.name : name} did not end with every fork ready` : compared(earlier, now));
  passes.push(now);
}
/** Every fork's pace marks, from the evidence files a pass has just written. */
// A fork's disk is a copy of its base's, so its timing text can begin with the base's own marks: the fork's are the last two.
const pacesOfPass = (name: string, labels: string[]): Pace[] => labels.flatMap(label => (existsSync(join(LOGS, `evidence-${name}-${label}.txt`)) ? pacesIn(readFileSync(join(LOGS, `evidence-${name}-${label}.txt`), "utf8")).slice(-2) : []));

/**
 * After a fork pass the base must be serving again: its api answers 200 at its public address within a bound of the
 * unseal. (Found live in run 27: a base whose first generation was the client's and never rebuilt by the daemon did
 * not start its services after the unseal, and answered 503 until a file was edited.)
 */
async function baseServes(name: string, host: string | undefined, bound = 120_000): Promise<void> {
  const began = Date.now();
  let last = "no address recorded";
  for (; host && Date.now() - began < bound; await sleep(3000)) {
    last = await fetch(`https://${host.split("@")[0]}/health`, { signal: AbortSignal.timeout(8000) }).then(answer => String(answer.status), error => `no answer (${error instanceof Error ? error.message : String(error)})`);
    if (last === "200") break;
  }
  run.check(`${name}: after the unseal the base serves again: its api answers 200 at its own address within ${bound / 1000} s`, last === "200", `${host?.split("@")[0] ?? "?"}/health -> ${last}, ${Math.round((Date.now() - began) / 1000)} s after the fork command returned`);
}

/**
 * What a fork holds, kept in the run's logs before anything destroys it: the daemon's record, the pid it names and
 * what that pid is, rlocal's processes, the lock, every container's state, each api container's health log and last
 * 200 lines, the machine's load and pressure, and the fork's own timing file. One exec per fork; never fails a run.
 */
const EVIDENCE_SHELL = [
  `cd .railway/local 2>/dev/null`,
  `echo "== when $(date -u +%T) load $(cut -d' ' -f1-3 /proc/loadavg) cpu-pressure $(grep some /proc/pressure/cpu | cut -d' ' -f2-4) memory $(awk '/MemAvailable/ {printf "%d", $2/1024}' /proc/meminfo) MB available"`,
  `echo "== cpu: percent taken by the host (steal) over one second, then percent of ten seconds tasks waited: $({ ${STEAL_SHELL}; } | tr '\\n' ' ')"`,
  `echo "== record"; cat apply-server.json 2>/dev/null; echo; echo "alive.pid $(cat alive.pid 2>/dev/null)"; cat daemon.starting.json 2>/dev/null`,
  `p=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' apply-server.json 2>/dev/null | head -1)`,
  `echo "record-pid=$p is=$(ps -o lstart=,args= -p "$p" 2>/dev/null | cut -c1-160 | tr -s ' ')"`,
  `echo "== rlocal processes"; ps -eo pid,ppid,lstart,stat,pcpu,args | grep -E 'cli.ts|apply-client' | grep -v grep | cut -c1-230`,
  `echo "== lock"; cat workspace/lock.json 2>/dev/null; echo`,
  `echo "== docker ps -a"; timeout 10 docker ps -a --format '{{.Names}} | {{.Status}} | created {{.CreatedAt}}'`,
  `for c in $(timeout 10 docker ps -a --format '{{.Names}}' | grep -E -- '-(api|web)-' | head -3); do echo "== inspect $c"; docker inspect -f 'started {{.State.StartedAt}} status {{.State.Status}} health {{if .State.Health}}{{.State.Health.Status}}{{end}} restarts {{.RestartCount}} exit {{.State.ExitCode}}' $c; docker inspect -f '{{if .State.Health}}{{range .State.Health.Log}}{{.Start}} exit {{.ExitCode}} {{.Output}}{{end}}{{end}}' $c | cut -c1-1500; echo "== logs $c (last 200)"; docker logs --timestamps --tail 200 $c 2>&1 | cut -c1-300; done`,
  `echo "== timing"; cut -c1-400 /work/.rlocal-timing.jsonl 2>/dev/null`,
  // Whatever the daemon and the session keep as logs beside their records (the daemon itself runs with no stdio): names, then the end of each.
  // The daemon's kept replies that carry steps (a seal, an unseal, a ready): the last twelve, each cut to 3000 characters.
  `echo "== replies"; ls -t workspace/replies 2>/dev/null | wc -l; for f in $(grep -l '"steps"' workspace/replies/*.json 2>/dev/null | xargs -r ls -t 2>/dev/null | head -12); do echo "== reply $f"; cut -c1-3000 "$f"; echo; done`,
  `echo "== logs"; ls -la . 2>/dev/null | cut -c1-200; for f in *.log; do [ -f "$f" ] && { echo "== log $f"; tail -c 20000 "$f"; }; done`,
].join("\n");

async function evidence(target: SandboxTarget, name: string, forks: Array<{ id: string; label: string } | undefined>): Promise<void> {
  // The base too, after every pass: its records, its lock, its containers, its own marks and logs (evidence-<pass>-base.txt).
  const said = await Promise.all([...forks, { id: target.sandboxId, label: "base" }].filter(fork => fork?.id).map(async fork => {
    const there: SandboxTarget = { ...target, sandboxId: fork!.id };
    const [seen, state] = await Promise.all([
      execOnce(there, EVIDENCE_SHELL, { cwd: there.projectDir, timeoutSec: 60 }).catch(error => ({ status: 1, output: String(error) })),
      connectionTo(there).request("/state", {}, { timeoutMs: 8000 }).then(answer => JSON.stringify(answer.reply)).catch(error => `no answer: ${error instanceof Error ? error.message : String(error)}`),
    ]);
    if (fork!.id !== target.sandboxId) disconnect(there);
    writeFileSync(join(LOGS, `evidence-${name}-${fork!.label}.txt`), `${run.redact(seen.output)}\n== /state\n${run.redact(state)}\n`);
    return `${fork!.label}: ${/^record-pid=.*$/m.exec(seen.output)?.[0] ?? `no answer (exit ${seen.status})`}; ${/^== when .*$/m.exec(seen.output)?.[0].slice(3) ?? ""}`;
  }));
  run.note(`${name}: each fork's daemon record and the pid it names (the rest is in evidence-${name}-<label>.txt)`, said.join(" | "));
}

/**
 * The harm mark (the daemon owner's script, test/harness/fsmark.sh; coordinator's ruling after run 33-B2): the
 * sandbox's root is one ext4 without a journal, and the platform thaws it before it fixes a copy's content, so a copy
 * can hold damage that nothing replays. Run in every copy once it is ready: the filesystem's own error counters, the
 * kernel's EXT4 words, a walk of every inode on the root, and whether Docker answers. A copy is DAMAGED when the
 * error count is not 0, the walk or the kernel said anything, or Docker did not answer. Counted per pass, with
 * whether the source had the daemon's `seal-quiet` switch on.
 */
const FS_MARK_SHELL = readFileSync(join(REPO, "test", "harness", "fsmark.sh"), "utf8");
async function harm(target: SandboxTarget, name: string, copies: Array<{ id: string; label: string } | undefined>, source: SandboxTarget | undefined = target): Promise<void> {
  const quiet = source ? (await execOnce(source, `if [ -e /work/.rlocal/seal-quiet ]; then echo on-file; elif tr '\\0' '\\n' < /proc/$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' .railway/local/apply-server.json 2>/dev/null | head -1)/environ 2>/dev/null | grep -q '^RLOCAL_SEAL_QUIET=1$'; then echo on-env; else echo off; fi`, { cwd: source.projectDir, timeoutSec: 20 }).catch(() => ({ output: "unread" }))).output.trim() : "source gone";
  const each = await Promise.all(copies.filter((copy): copy is { id: string; label: string } => Boolean(copy?.id)).map(async copy => {
    const seen = await execOnce({ ...target, sandboxId: copy.id }, FS_MARK_SHELL, { cwd: "/", timeoutSec: 180 }).catch(error => ({ status: 1, output: String(error) }));
    let mark: FsMark | undefined;
    try {
      mark = JSON.parse(seen.output.split("\n").filter(line => line.startsWith("{")).at(-1) ?? "") as FsMark;
    } catch {
      mark = undefined;
    }
    const why = fsDamaged(mark);
    return { label: copy.label, id: copy.id, ...(why ? { damaged: why } : {}), mark: mark ?? run.oneLine(seen.output, 300) };
  }));
  const damaged = each.filter(copy => copy.damaged);
  run.numbers[`${name}Harm`] = { copies: each.length, damaged: damaged.length, sealQuiet: quiet, each };
  run.check(`${name}: no copy is damaged (the filesystem's error count, the kernel's words, a walk of the root, Docker answering)`, each.length > 0 && damaged.length === 0, `${each.length} copies, ${damaged.length} damaged${damaged.length ? `: ${damaged.map(copy => `${copy.label} (${copy.id.slice(0, 8)}): ${copy.damaged}`).join("; ")}` : ""}; seal-quiet in the source: ${quiet}; ${each.map(copy => `${copy.label}: ${typeof copy.mark === "string" ? copy.mark : `errors ${copy.mark.errors_count}, warnings ${copy.mark.warning_count}, walked ${copy.mark.walked}, boot lines ${copy.mark.bootLines}, ${copy.mark.docker}`}`).join(" | ")}`);
}

/** The stories' fork shape (S2, S9): four forks of one base, a different command in each, results gathered, one kept. */
async function sweep(staged: Stage, target: SandboxTarget, where: string[]): Promise<void> {
  const project = staged.copy.project;
  const labels = ["a", "b", "c", "d"];
  const timing = join(LOGS, "sweep-timing.jsonl");
  rmSync(timing, { force: true });
  await keepAlive(target, 1500);
  // Four more small sandboxes beside the base: at most two that are not this run's may be live.
  await room(staged, 2, "before the four forks");
  const sealing = await beforeSeal("sweep", target);
  process.env.RLOCAL_TIMING_FILE = timing;
  const watching = stealWatch(target, "sweep");
  const forked = await cli(project, ["sandbox", "fork", ...where, "--labels", labels.join(","), "--size", SIZE, "--idle-minutes", "20"], "7-sweep-fork", 30 * 60_000);
  delete process.env.RLOCAL_TIMING_FILE;
  run.timings.sweepForkS = forked.seconds;
  const stolen = (await watching.stop()).overall;
  const saved = recordOf(project)!;
  await baseServes("sweep", saved.domains?.api);
  const made = labels.map(label => saved.forks?.find(fork => fork.label === label));
  run.check("sweep: four forks of one base, asked for together, all end ready", forked.status === 0 && made.every(fork => fork?.id), `exit ${forked.status} in ${forked.seconds} s; ${run.oneLine(forked.output.split("\n").filter(line => /ready|seal/i.test(line)).join(" | ")).slice(0, 500)}`);
  const table = forkTable(timing);
  await evidence(target, "sweep", made);
  passDone("sweep", forked.seconds, stolen, forked.status === 0, pacesOfPass("sweep", labels), forked.swap);
  splitSaid("sweep", timing);
  run.check("sweep: the base was sealed, by one daemon, while its copies were taken", table.sealedThroughout, table.text);
  await strayCheck(staged, target, "sweep");
  if (!made.every(fork => fork?.id)) return;
  run.note("sweep: which seal the base was under", sealOf(marksOf(timing)));
  await sealFacts(staged, target, { name: "sweep", clientSeal: process.env.RLOCAL_SEAL, timing, tag: sealing.tag, before: sealing.before, made });
  const copiedAs = lineage("together", made);
  run.check("sweep: every fork is a copy of the sealed base, the default order (fork-copies-together)", copiedAs.ok, copiedAs.text);
  // Each fork answers under its OWN public address and not under its base's (the copied disk remembers the base's;
  // the fork's one start is the bring-up's `rlocal up`, which carries the fork's).
  const { baseHost, routed } = await addresses(target, saved.domains?.api, made.map(fork => ({ id: fork!.id, label: fork!.label, api: fork!.domains?.api })));
  const readyMarks = marksOf(timing).filter(entry => entry.phase === "stream:reply" && entry.route === "/ready" && entry.status === 200);
  run.check(
    "sweep: each fork serves its api under its own public address, and not under its base's",
    served(baseHost, routed),
    `${saidOf(baseHost, routed)}; /ready answered in ${readyMarks.map(entry => `${entry.ms} ms`).join(", ")}; whole tool tree resent to a fork: ${marksOf(timing).filter(entry => entry.phase === "sync:resent").length} time(s)`,
  );
  // A different candidate in each: an edit committed there, then a command of its own length; one of them fails.
  const command = (label: string, index: number) =>
    `echo "candidate ${label}" > candidate.harness.txt && git add candidate.harness.txt && git -c user.name=agent -c user.email=agent@sandbox commit -q -m "candidate ${label}" && sleep ${2 + index * 2} && echo "result ${label} $(git rev-parse --short HEAD) containers=$(docker ps -q | wc -l | tr -d ' ')"${label === "d" ? " && exit 3" : ""}`;
  const began = Date.now();
  const results = await Promise.all(labels.map(async (label, index) => {
    const at = Date.now();
    const done = await cli(project, ["sandbox", "run", ...where, "--box", label, "--once", `sweep-${label}`, "--timeout", "300", "--", command(label, index)], `7-sweep-run-${label}`, 10 * 60_000);
    return { label, status: done.status, seconds: Math.round((Date.now() - at) / 100) / 10, line: done.output.split("\n").find(text => /^result /.test(text)) ?? "" };
  }));
  const wall = Math.round((Date.now() - began) / 100) / 10;
  run.timings.sweepRunsS = wall;
  run.check(
    "sweep: a different command in each fork, all at once through `rlocal sandbox run --box`, each result gathered with its own exit code",
    results.every(result => new RegExp(`^result ${result.label} [0-9a-f]{7,} containers=\\d+`).test(result.line)) && results.filter(result => result.status === 0).length === 3 && results.find(result => result.label === "d")?.status === 3,
    `${wall} s for the four side by side; ${results.map(result => `${result.label}: exit ${result.status} in ${result.seconds} s (${result.line})`).join("; ")}`,
  );
  const kept = await cli(project, ["sandbox", "destroy", ...where, "--keep", "b"], "7-sweep-keep", 15 * 60_000);
  run.timings.sweepKeepS = kept.seconds;
  const after = recordOf(project)!;
  const others = made.filter(fork => fork!.label !== "b").map(fork => fork!);
  let gone: string[] = [];
  for (let attempt = 0; attempt < 24; attempt += 1) {
    gone = await Promise.all(others.map(async fork => (await readSandbox(fork.id, target.environmentId).catch(() => undefined))?.status ?? "gone"));
    if (gone.every(status => /DESTROYED|gone/.test(status))) break;
    await sleep(5000);
  }
  const captures = new Set((await listTemplates(target.environmentId).catch(() => [])).map(entry => entry.name));
  const inCheckout = others.map(fork => {
    const ref = Object.keys(targetRefs(project, fork.id)).find(name => name.startsWith(`refs/remotes/rlocal-${id8(fork.id)}/`) && name.endsWith(`-${fork.label}`));
    return ref ? git(project, "log", "-1", "--format=%s", ref).trim() : "no ref";
  });
  run.check(
    "sweep: keep one: the other three are destroyed with discard only after each one's candidate commit is verified in the checkout on its own branch; home is the kept fork",
    kept.status === 0 && gone.every(status => /DESTROYED|gone/.test(status)) && others.every(fork => !captures.has(`teardown.${fork.id}`)) && inCheckout.every((subject, index) => subject === `candidate ${others[index]!.label}`) && after.home === made[1]!.id,
    `exit ${kept.status} in ${kept.seconds} s; the others: ${gone.join(", ")}; captures taken: ${others.filter(fork => captures.has(`teardown.${fork.id}`)).length}; their branches' tips in the checkout: ${inCheckout.join(" | ")}; home ${after.home?.slice(0, 8)} (b ${made[1]!.id.slice(0, 8)})`,
  );
}

/** Sandboxes this run made that are not in the staged checkout's record, and templates it saved by name: removed at the end. */
const extraSandboxes: string[] = [];
const savedTemplates: string[] = [];
const marksOf = (file: string): Array<Record<string, unknown> & { phase: string }> => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown> & { phase: string }) : []);
/** A second checkout of the same repository with no record of any sandbox. */
function otherCheckout(source: string): string {
  const other = join(mkdtempSync(join(tmpdir(), "rlocal-other-")), "launchpad");
  cpSync(source, other, { recursive: true, verbatimSymlinks: true, filter: from => !relative(source, from).startsWith(join(".railway", "local")) || relative(source, from) === join(".railway", "local.env") });
  return other;
}

/**
 * A fresh checkout started from an automatic template that was saved from ANOTHER sandbox, one that had snapshots
 * (the failure found live: the template's repository held a ref the copy had no object for, and the seed's fetch
 * was refused). The base's own bring-up saves the template; a second checkout then starts from it.
 */
async function template(staged: Stage, target: SandboxTarget, where: string[], baseName: string, upArgs: string[]): Promise<void> {
  const project = staged.copy.project;
  // Writers beside rlocal while the automatic template is being saved in the background: one large file written for
  // about 15 s, and 1500 small ones. The save must wait for them; the copy must hold every byte.
  const proof = "/opt/rlocal/node_modules/.whole-proof-auto";
  await execOnce(target, `mkdir -p ${proof} && (nohup sh -c 'dd if=/dev/urandom of=${proof}/big bs=64k count=120 oflag=dsync 2>/dev/null; for i in 1 2 3 4 5 6; do sleep 1; head -c 65536 /dev/urandom >> ${proof}/big; done' >/dev/null 2>&1 &) ; (nohup sh -c 'for i in $(seq 1 1500); do head -c 4096 /dev/urandom > ${proof}/f$i; sleep 0.01; done' >/dev/null 2>&1 &)`, { cwd: target.projectDir });
  const listing = `echo "tree=$(cd ${proof} 2>/dev/null && find . -type f -exec sha256sum {} + | sort -k2 | sha256sum | cut -d' ' -f1)"; echo "files=$(find ${proof} -type f | wc -l | tr -d ' ') empty $(find ${proof} -type f -size 0 | wc -l | tr -d ' ') big $(stat -c %s ${proof}/big 2>/dev/null)"`;
  const factsOf = (output: string) => Object.fromEntries([...output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  // Snapshots in the base while its automatic template is being saved (it is saved on the hold, not under a seal).
  for (let round = 0; round < 6; round += 1) {
    await connectionTo(target).request("/edit", { operations: [{ op: "write", path: "apps/api/template-leg.harness.txt", content: `round ${round}\n`, ...(round ? { hash: hashOf(`round ${round - 1}\n`) } : {}) }] });
    await connectionTo(target).request("/snapshot", {}, { timeoutMs: 60_000 });
  }
  // The hold, live: ten edits with nothing held (now), and ten while the automatic save holds the daemon's builds; an edit is answered at once either way.
  const tenEdits = async (tag: string): Promise<number[]> => {
    const took: number[] = [];
    for (let index = 0; index < 10; index += 1) {
      const at = performance.now();
      const answer = await connectionTo(target).request("/edit", { operations: [{ op: "write", path: `apps/api/hold-leg.${tag}.harness.txt`, content: `${tag} ${index} ${Date.now()}\n` }] }).catch(() => undefined);
      if (answer?.status === 200) took.push(Math.round(performance.now() - at));
    }
    return took;
  };
  const free = await tenEdits("free");
  let watchingHold = true;
  const underHold = (async (): Promise<{ took: number[]; seen?: { until?: string; by?: string; forMs?: number; queued?: boolean }; after?: { hold?: unknown; lock?: string } }> => {
    while (watchingHold) {
      const state = await connectionTo(target).request<{ hold?: { until?: string; by?: string; forMs?: number; queued?: boolean } }>("/state", {}, { timeoutMs: 8000 }).catch(() => undefined);
      if (state?.reply.hold) {
        const took = await tenEdits("held");
        const after = await connectionTo(target).request<{ hold?: unknown; lock?: string }>("/state", {}, { timeoutMs: 8000 }).catch(() => undefined);
        return { took, seen: state.reply.hold, ...(after ? { after: after.reply } : {}) };
      }
      await sleep(500);
    }
    return { took: [] };
  })();
  const name = autoTemplateName(loadForSandbox({ cwd: project }), SLICE, ["db"]);
  const began = Date.now();
  let from: string | undefined;
  for (let waited = 0; waited < 6 * 60_000 && !from; waited += 5000) {
    await connectionTo(target).request("/snapshot", {}, { timeoutMs: 60_000 }).catch(() => {});
    // The platform records no source for a saved template: it is this base's when it was made after this run began
    // (the bring-up's own log names the sandbox it was saved from; quoted in the check).
    const listed = (await listCaptures(target.environmentId).catch(() => [])).find(entry => entry.key === name);
    // Listed is not kept: a save whose disk moved while it was taken is deleted and taken again. The save's own log says when it is kept.
    const kept = existsSync(join(project, ".railway", "local", "auto-template.log")) && /automatic template \S+ saved from sandbox/.test(readFileSync(join(project, ".railway", "local", "auto-template.log"), "utf8"));
    from = kept && listed && Date.parse(listed.createdAt) >= run.startedAt.getTime() ? (listed.sourceSandboxId ?? target.sandboxId) : undefined;
    if (!from) await sleep(5000);
  }
  watchingHold = false;
  const held = await underHold;
  const baseMarks = marksOf(join(LOGS, "base-timing.jsonl"));
  const saveMarks = baseMarks.filter(entry => /^save:/.test(String(entry.phase)));
  const worst = (values: number[]) => (values.length ? Math.max(...values) : -1);
  run.note(
    "template: the automatic save under the daemon's hold",
    `holds asked: ${saveMarks.filter(entry => entry.phase === "save:hold").map(entry => `round ${entry.round} ${entry.how}${entry.waitingFor ? ` (${entry.waitingFor})` : ""}`).join(", ") || "no mark"}; renewed: ${saveMarks.filter(entry => entry.phase === "save:hold-renewed").map(entry => entry.held).join(", ") || "no mark"}; after-checks: ${saveMarks.filter(entry => entry.phase === "save:after").map(entry => (entry.ok ? "ok" : `moved (${entry.why})`)).join(", ") || "no mark"}; released: ${saveMarks.filter(entry => entry.phase === "save:released").map(entry => `status ${entry.status}${entry.heldMs !== undefined ? `, held ${entry.heldMs} ms` : ""}`).join("; ") || "no mark"}; named: ${saveMarks.filter(entry => entry.phase === "save:named").map(entry => `${entry.from} -> ${entry.as} in ${entry.ms} ms`).join("; ") || "no mark"}; ten edits with nothing held: median ${median(free)} ms, max ${worst(free)} ms (${free.length} answered); ten edits under the hold (${held.seen ? `seen: by ${held.seen.by}, ${held.seen.forMs} ms in, queued ${held.seen.queued}` : "no hold was seen by /state"}): median ${median(held.took)} ms, max ${worst(held.took)} ms (${held.took.length} answered); after them the hold was ${held.after ? (held.after.hold ? "still on" : "lifted") : "not read"}`,
  );
  if (!run.check("template: the base's bring-up saved an automatic template of its disk, in the background", from === target.sandboxId, `${name}: ${from ? `saved from ${from.slice(0, 8)}` : "not listed"} after ${Math.round((Date.now() - began) / 1000)} s (the base is ${target.sandboxId.slice(0, 8)}, ${baseName}); log: ${existsSync(join(project, ".railway", "local", "auto-template.log")) ? run.oneLine(readFileSync(join(project, ".railway", "local", "auto-template.log"), "utf8")).slice(-200) : "none"}`)) return;
  // The base is not touched while the other checkout comes up (minutes); it has a 1 minute idle timeout.
  await keepAlive(target, 900);
  const other = otherCheckout(project);
  const timing = join(LOGS, "template-timing.jsonl");
  rmSync(timing, { force: true });
  const upBegan = Date.now();
  const up = await cli(other, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", ...upArgs.filter(arg => arg !== "--no-auto-template")], "8-template-up", 20 * 60_000, { RLOCAL_TIMING_FILE: timing });
  const saved = recordOf(other);
  if (saved?.id) extraSandboxes.push(saved.id);
  run.timings.templateUpS = up.seconds;
  const marks = marksOf(timing);
  const over = marks.find(entry => entry.phase === "seed:over");
  const said = up.output.split("\n").find(line => /started from the automatic template/.test(line)) ?? "";
  run.note("template: what the bring-up said", said.trim());
  if (!run.check(
    "template: a fresh checkout's bring-up starts from an automatic template saved from a different sandbox that had snapshots, and ends ready",
    up.status === 0 && Boolean(saved?.id) && saved!.id !== target.sandboxId && said.includes(name) && said.includes(target.sandboxId.slice(0, 8)) && /Ready in/.test(up.output),
    `exit ${up.status} in ${up.seconds} s (the base's bring-up from nothing: ${run.timings.upS} s); ${up.output.split("\n").find(line => /Ready in/.test(line))?.trim() ?? "no Ready line"}; seed over a repository of ${over?.refs ?? "?"} refs; replaced by a new repository: ${marks.some(entry => entry.phase === "seed:anew")}; ${run.oneLine(up.output.split("\n").filter(line => /fatal|bad object|could not|failed/i.test(line)).join(" | ")).slice(0, 200)}`,
  ) || !saved?.id) return;
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  const templatePace = await paceOf(there);
  run.note("template: pace inside the new sandbox", `${paceSaid(templatePace)}${hostSlow(templatePace, up.swap) ? `; HOST SLOW: ${hostSlow(templatePace, up.swap)}` : ""}`);
  // save-vouched, live: the tree that was being written when the automatic save was asked for is whole in the copy.
  const [wroteBase, wroteCopy] = [factsOf((await execOnce(target, listing, { cwd: target.projectDir })).output), factsOf((await execOnce(there, listing, { cwd: there.projectDir })).output)];
  const autoLog = existsSync(join(project, ".railway", "local", "auto-template.log")) ? run.oneLine(readFileSync(join(project, ".railway", "local", "auto-template.log"), "utf8")) : "";
  run.check(
    "template: the tree a writer was filling while the automatic save was asked for (one large file, 1500 small ones) is whole in the copy: every file, every byte",
    Boolean(wroteCopy.tree) && wroteCopy.tree === wroteBase.tree && wroteCopy.files === wroteBase.files && /^1501 empty 0 big \d{7,}$/.test(wroteCopy.files ?? ""),
    `copy: ${wroteCopy.files}, sha256 of the full listing with every file's hash ${wroteCopy.tree}; base: ${wroteBase.files}, ${wroteBase.tree}; the save's log: ${autoLog.slice(-260)}`,
  );
  // copy-always-preparing, live: the copy came up preparing and this side's /ready opened it.
  const readyMark = marks.find(entry => entry.phase === "copy:ready");
  const lockBefore = marks.find(entry => entry.phase === "copy:lock-before");
  // The pre-deploy's own record: its container in the copy, when Docker started it and how it ended, against when this start was asked for.
  const ran = (await execOnce(there, `for c in $(docker ps -a --format '{{.Names}}' | grep -- '-predeploy'); do docker inspect -f '{{.Name}} started {{.State.StartedAt}} exit {{.State.ExitCode}} {{.State.Status}}' "$c"; done`, { cwd: there.projectDir })).output.trim().split("\n").filter(Boolean);
  const ranAfter = ran.length > 0 && ran.every(line => { const at = Date.parse(/started (\S+)/.exec(line)?.[1] ?? ""); return at >= upBegan && / exit 0 exited$/.test(line); });
  const state = await connectionTo(there).request<{ lock?: string }>("/state", {}).catch(() => undefined);
  const list = await connectionTo(there).request("/list", { path: "." }).catch(() => undefined);
  run.check(
    "template: the copy comes up preparing and is made ready by this side's /ready (restore, fresh data); its daemon is open and /list answers",
    Boolean(readyMark) && lockBefore?.lock === "preparing" && state?.reply.lock === "open" && list?.status === 200 && ranAfter,
    `copy:ready ${readyMark ? `${readyMark.kind} in ${readyMark.ms} ms` : "no mark"}; the lock this side read before it asked: ${lockBefore?.lock ?? "no mark"}; lock now ${state?.reply.lock}, /list ${list?.status}; the pre-deploy ran again on the fresh data, by Docker's record in the copy (this start was asked for at ${new Date(upBegan).toISOString()}): ${ran.join("; ") || "no pre-deploy container"}; start ${up.seconds} s (run 22, before this rule: 112.6 s at steal 22.1% / 21.5%)`,
  );
  const seen = await execOnce(there, [`echo "branch=$(git symbolic-ref --short HEAD)"`, `echo "parent=$(git rev-parse HEAD^)"`, `echo "refs=$(git for-each-ref --format='%(refname)' | tr '\n' ' ')"`, `echo "old=$(git for-each-ref --format='%(refname)' | grep -c -- '${baseName}$')"`, `git fsck --connectivity-only >/dev/null 2>&1; echo "fsck=$?"`, `echo "leg=$([ -e apps/api/template-leg.harness.txt ] && echo present || echo absent)"`].join("\n"), { cwd: there.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const head = git(other, "rev-parse", "HEAD").trim();
  run.check(
    "template: the new sandbox's repository is its own: this checkout's commit, its own branch, none of the earlier sandbox's refs or files, and git finds it whole",
    fact.branch === saved.name && fact.branch !== baseName && fact.parent === head && fact.old === "0" && fact.fsck === "0" && fact.leg === "absent" && Number(over?.refs ?? 0) > 0,
    `branch ${fact.branch} (the base was ${baseName}); HEAD^ ${fact.parent?.slice(0, 8)} (checkout ${head.slice(0, 8)}); refs: ${fact.refs}; refs of the base's name: ${fact.old}; fsck exit ${fact.fsck}; the base's uncommitted file: ${fact.leg}; the template's repository had ${over?.refs ?? "?"} refs`,
  );
  // The data: a start from a template gives what a start from nothing gives. Every Docker volume of the project in the
  // new sandbox was made there, after it booted; none is the one the template's disk carried.
  const volumesOf = (at: SandboxTarget) => execOnce(at, `echo "now=$(date +%s)"; for v in $(docker volume ls -q --filter label=com.docker.compose.project=$(basename "$PWD")); do echo "volume=$v $(date -d "$(docker volume inspect -f '{{.CreatedAt}}' "$v")" +%s)"; done`, { cwd: at.projectDir });
  const [inBase, inCopy] = await Promise.all([volumesOf(target), volumesOf(there)]);
  const listOf = (output: string) => [...output.matchAll(/^volume=(\S+) (\d+)$/gm)].map(match => ({ name: match[1]!, made: Number(match[2]) }));
  // Not from the copy's uptime: a booted copy reports its source's boot time. The sandbox's own clock now, less the
  // seconds since this side asked for the bring-up, is before the machine existed.
  const booted = Number(/^now=(\d+)$/m.exec(inCopy.output)?.[1] ?? 0) - Math.ceil((Date.now() - upBegan) / 1000);
  run.note("template: the CPU the host took from the new sandbox (steal), by step of its bring-up", marks.filter(entry => entry.phase === "remote:cpu").map(entry => `${entry.step} ${entry.stealPct}%`).join(", ") || "not read");
  const cleared = marks.find(entry => entry.phase === "template:data-cleared");
  const kept = marks.filter(entry => entry.phase === "template:data-kept");
  run.check(
    "template: no data store on the template's disk is served: every Docker volume of the project in the new sandbox was made after it was asked for",
    booted > 0 && listOf(inBase.output).length > 0 && Number(cleared?.volumes ?? 0) >= listOf(inBase.output).length && kept.length === 0 && listOf(inCopy.output).every(volume => volume.made >= booted),
    `the base holds ${listOf(inBase.output).map(volume => volume.name).join(", ") || "none"}; removed at the start from the template: ${cleared?.volumes ?? "no mark"}; could not be removed: ${kept.length}; in the new sandbox (asked for at ${booted}): ${listOf(inCopy.output).map(volume => `${volume.name} made ${volume.made - booted} s after that`).join(", ") || "none"}`,
  );
  disconnect(there);
  const gone = await cli(other, ["sandbox", "destroy", ...where], "8-template-destroy", 10 * 60_000);
  run.note("template: its sandbox destroyed", `exit ${gone.status} in ${gone.seconds} s`);
  rmSync(join(other, ".."), { recursive: true, force: true });
}

/**
 * Live test (a) of the same-slice fallback (decision template-per-slice, step 2): a checkout whose api has another
 * dependency manifest finds no template of exactly its inputs, starts from the latest one of its slice (the base's,
 * saved by this run), and the api is BUILT AGAIN there from this checkout's files: the image that runs holds the
 * changed manifest, and nothing of the template's data is served.
 */
async function nearest(staged: Stage, target: SandboxTarget, where: string[], upArgs: string[]): Promise<void> {
  const other = otherCheckout(staged.copy.project);
  const manifest = join(other, "apps", "api", "package.json");
  const marker = `nearest-${Date.now().toString(36)}`;
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/\}\s*$/, `, "x-harness": "${marker}" }\n`));
  const wanted = autoTemplateName(loadForSandbox({ cwd: other }), SLICE, ["db"]);
  const base = autoTemplateName(loadForSandbox({ cwd: staged.copy.project }), SLICE, ["db"]);
  const timing = join(LOGS, "nearest-timing.jsonl");
  rmSync(timing, { force: true });
  await keepAlive(target, 900);
  const up = await cli(other, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", ...upArgs.filter(arg => arg !== "--no-auto-template")], "9-nearest-up", 25 * 60_000, { RLOCAL_TIMING_FILE: timing, RLOCAL_NEAREST_TEMPLATE: "1" });
  const saved = recordOf(other);
  if (saved?.id) extraSandboxes.push(saved.id);
  run.timings.nearestUpS = up.seconds;
  const marks = marksOf(timing);
  const said = up.output.split("\n").find(line => /started from the automatic template/.test(line)) ?? "";
  const buildLines = (service: string) => up.output.split("\n").filter(line => new RegExp(`^\\s*\\S+\\s+${service}\\s+railpack`).test(line.replace(/\u001b\[[0-9;]*m/g, ""))).map(line => line.trim());
  const built = buildLines("api");
  /** A second built service of the slice, whose inputs are the template's: it must be kept, not built. */
  const kept = ONLY.split(",").includes("web") ? buildLines("web") : undefined;
  run.note("nearest: the CPU the host took from the new sandbox (steal), by step of its bring-up", marks.filter(entry => entry.phase === "remote:cpu").map(entry => `${entry.step} ${entry.stealPct}%`).join(", ") || "not read");
  if (!run.check(
    "nearest: with no template of exactly its build inputs, a checkout starts from the latest template of its slice and ends ready",
    up.status === 0 && Boolean(saved?.id) && wanted !== base && wanted.slice(0, -9) === base.slice(0, -9) && said.includes(base) && /latest disk of this slice/.test(said) && /Ready in/.test(up.output),
    `exit ${up.status} in ${up.seconds} s (from nothing: ${run.timings.upS} s; from the exact template: ${run.timings.templateUpS ?? "?"} s); wanted ${wanted}, started from ${base}; ${run.oneLine(said).slice(0, 160)}; ${up.output.split("\n").find(line => /Ready in/.test(line))?.trim() ?? "no Ready line"}`,
  ) || !saved?.id) return void rmSync(join(other, ".."), { recursive: true, force: true });
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  const seen = await execOnce(there, [`c=$(docker ps --format '{{.Names}}' | grep -E -- '-api-1$' | head -1)`, `echo "running=$(docker exec "$c" sh -c 'grep -c "${marker}" package.json' 2>/dev/null || echo 0)"`, `echo "image=$(docker inspect -f '{{.Image}}' "$c" | cut -c8-19) created=$(docker inspect -f '{{.Created}}' "$(docker inspect -f '{{.Image}}' "$c")")"`, `echo "now=$(date -u +%FT%TZ)"`, `echo "buildlog=$(ls -la --time-style=+%T .railway/local/build/ 2>/dev/null | grep -c api)"`].join("\n"), { cwd: there.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const cleared = marks.find(entry => entry.phase === "template:data-cleared");
  run.check(
    "nearest: the service whose build inputs differ was built again there from this checkout's files (the image that runs holds the changed manifest), and the template's data stores were emptied",
    fact.running === "1" && built.some(line => /built in/.test(line)) && (kept === undefined || (kept.length > 0 && kept.every(line => /not rebuilt/.test(line)))) && Number(cleared?.volumes ?? 0) > 0 && !marks.some(entry => entry.phase === "template:data-kept"),
    `${kept ? `the service whose inputs are the template's (web): ${kept.join(" | ") || "no build line"}; ` : ""}the changed manifest in the running api container: ${fact.running === "1" ? "present" : `absent (${fact.running})`}; the bring-up's build line: ${built.join(" | ") || "none"}; ${fact.image}; data stores emptied at the start: ${cleared?.volumes ?? "no mark"}`,
  );
  disconnect(there);
  const gone = await cli(other, ["sandbox", "destroy", ...where], "9-nearest-destroy", 10 * 60_000);
  run.note("nearest: its sandbox destroyed", `exit ${gone.status} in ${gone.seconds} s`);
  rmSync(join(other, ".."), { recursive: true, force: true });
}

/**
 * A start from a NAMED save keeps the workspace its disk carries (found by the resume story: the start seeded this
 * checkout's commit over the saved repository and the uncommitted work was gone). Uncommitted work in the base (a
 * tracked file changed, a new file), a named save, the base destroyed, `sandbox up --from-template <name>` from the
 * same checkout: `git status` and both files' hashes are what they were at the save.
 */
async function named(staged: Stage, base: SandboxTarget, where: string[], upArgs: string[]): Promise<void> {
  const project = staged.copy.project;
  // `sandbox save` saves the checkout's HOME. After a sweep's keep-one the home is the kept fork, not the base this
  // run brought up (run 30 B wrote its work into the base and compared the save with it: a harness fault).
  const home = recordOf(project)?.id;
  const target: SandboxTarget = home && home !== base.sandboxId ? { ...base, sandboxId: home } : base;
  if (target !== base) run.note("named: the checkout's home is not the run's base (a kept fork): the leg writes into, saves and compares the home", `home ${target.sandboxId.slice(0, 8)}, base ${base.sandboxId.slice(0, 8)}`);
  const facts = [
    `echo "head=$(git rev-parse HEAD)"`,
    `echo "branch=$(git symbolic-ref --short HEAD)"`,
    `echo "tracked=$(sha256sum "$(git ls-files '*.md' | head -1)" | cut -d' ' -f1)"`,
    `echo "fresh=$(sha256sum apps/api/named-save.harness.txt 2>/dev/null | cut -d' ' -f1)"`,
    `echo "status=$(git status --porcelain | sort | tr '\\n' ';')"`,
    `echo "rows=$(docker exec launchpad-db-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select (select count(*) from users) || chr(58) || (select count(*) from posts) || chr(58) || (select count(*) from follows) || chr(58) || (select count(*) from likes) || chr(58) || (select note from named_save_marker)"' 2>&1 | tail -1)"`,
    // The tree a writer was filling when the save was asked for: every file's hash, how many, how many empty.
    `echo "tree=$(cd /opt/rlocal/node_modules/.whole-proof 2>/dev/null && find . -type f -exec sha256sum {} + | sort -k2 | sha256sum | cut -d' ' -f1)"`,
    `echo "treefiles=$(find /opt/rlocal/node_modules/.whole-proof -type f 2>/dev/null | wc -l | tr -d ' ') empty $(find /opt/rlocal/node_modules/.whole-proof -type f -size 0 2>/dev/null | wc -l | tr -d ' ')"`,
    `echo "cpu=$({ ${STEAL_SHELL}; } | tr '\\n' ' ')"`,
    `echo "load=$(cut -d' ' -f1-3 /proc/loadavg)"`,
    // The save's record as it lies on the disk: mode, owner, size, hash; and anything left beside it by its writing.
    `echo "record=$(stat -c '%a %U:%G %s' /work/.rlocal-template.json 2>&1) $(sha256sum < /work/.rlocal-template.json 2>/dev/null | cut -d' ' -f1)"`,
    `echo "recordbeside=$(ls -a /work | grep -c '^\\.rlocal-template\\.json\\.')"`,
  ].join("\n");
  const read = async (at: SandboxTarget) => Object.fromEntries([...(await execOnce(at, facts, { cwd: at.projectDir })).output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  await execOnce(target, `f=$(git ls-files '*.md' | head -1); echo "named save ${Date.now().toString(36)}" >> "$f"; echo "new at the named save ${Date.now().toString(36)}" > apps/api/named-save.harness.txt`, { cwd: target.projectDir });
  await execOnce(target, `docker exec launchpad-db-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "create table named_save_marker as select chr(109) || ${Date.now()}::text as note"'`, { cwd: target.projectDir });
  const rowsBefore = (await read(target)).rows;
  // A writer is filling a tree beside rlocal (as an install does) when the save is asked for: 3000 files of 4 KB.
  await execOnce(target, `mkdir -p /opt/rlocal/node_modules/.whole-proof && (nohup sh -c 'for i in $(seq 1 3000); do head -c 4096 /dev/urandom > /opt/rlocal/node_modules/.whole-proof/f$i; sleep 0.004; done' >/dev/null 2>&1 &)`, { cwd: target.projectDir });
  const saveName = `harness-named-${Date.now().toString(36)}`;
  disconnect(target);
  const saveTiming = join(LOGS, "named-save-timing.jsonl");
  rmSync(saveTiming, { force: true });
  const done = await cli(project, ["sandbox", "save", saveName, ...where], "10-named-save", 20 * 60_000, { RLOCAL_TIMING_FILE: saveTiming });
  savedTemplates.push(saveName);
  // The tree after the save (the writer was still filling it when the save was asked for); the rows as they were before it (the seal stops the database).
  const before = { ...(await read(target)), rows: rowsBefore };
  const wholeMark = marksOf(saveTiming).find(entry => entry.phase === "save:whole");
  const afterMark = marksOf(saveTiming).find(entry => entry.phase === "save:after");
  // The record went through the Files API (no exec process): on the disk it is the bytes the client sent, under the
  // same name, readable as the exec's was (0644), with nothing left beside it.
  const recordMark = marksOf(saveTiming).find(entry => entry.phase === "save:record-written");
  run.check(
    "named: the save's record on the saved disk is what the client sent: the same path, size and hash, mode 644, nothing left beside it",
    Boolean(recordMark?.sha256) && new RegExp(`^644 \\S+ ${recordMark?.bytes} ${recordMark?.sha256}$`).test(before.record ?? "") && before.recordbeside === "0",
    `sent by ${recordMark?.by ?? "no mark"} to ${recordMark?.path}: ${recordMark?.bytes} bytes, sha256 ${String(recordMark?.sha256).slice(0, 16)}; on the disk: ${before.record}; files beside it: ${before.recordbeside}`,
  );
  run.note("named: the save waited for the writer and made the disk whole", `waited ${wholeMark?.waitedS} s for the trees to be still; the two syncs and the manifest ${wholeMark?.ms} ms; the trees unmoved when the platform acknowledged: ${afterMark?.ok}; the written tree in the base after the save: ${before.treefiles}, sha256 of its listing ${before.tree}`);
  if (!run.check("named: the base, holding uncommitted work (a tracked file changed and a new file), is saved under a name", done.status === 0 && Boolean(before.tracked) && Boolean(before.fresh) && /named-save\.harness/.test(before.status ?? ""), `exit ${done.status} in ${done.seconds} s as ${saveName}; HEAD ${before.head?.slice(0, 8)} on ${before.branch}; git status: ${before.status}`)) return;
  // Backboard's own row for the save: the sandbox it was taken of, by id and name (filled by Backboard at the checkpoint).
  const row = (await listCaptures(target.environmentId).catch(() => undefined))?.find(entry => entry.key === saveName);
  const sourceName = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.name;
  run.check("named: Backboard's row for the save names the sandbox it was taken of (sourceSandboxId, sourceSandboxName)", row?.sourceSandboxId === target.sandboxId, row ? `row ${row.key}: sourceSandboxId ${row.sourceSandboxId ?? "EMPTY"} (the saved sandbox is ${target.sandboxId}); sourceSandboxName ${row.sourceSandboxName ?? "EMPTY"} (the sandbox's name: ${sourceName ?? "not read"})` : "no row of that name in the environment's checkpoints, or they could not be listed");
  disconnect(target);
  const gone = await cli(project, ["sandbox", "destroy", ...where], "10-named-destroy", 10 * 60_000);
  let status = "";
  for (let attempt = 0; attempt < 30; attempt += 1) {
    status = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "gone";
    if (/DESTROYED|gone/.test(status)) break;
    await sleep(4000);
  }
  run.note("named: the saved sandbox destroyed", `exit ${gone.status} in ${gone.seconds} s; ${status}`);
  const timing = join(LOGS, "named-timing.jsonl");
  rmSync(timing, { force: true });
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", "--from-template", saveName, ...upArgs.filter(arg => arg !== "--volume" && arg !== "db=fork")], "10-named-up", 20 * 60_000, { RLOCAL_TIMING_FILE: timing });
  run.timings.namedUpS = up.seconds;
  const saved = recordOf(project);
  if (saved?.id && saved.id !== target.sandboxId) extraSandboxes.push(saved.id);
  if (saved?.id) {
    const pace = await paceOf({ ...target, sandboxId: saved.id });
    run.note("named: pace inside the new sandbox", `${paceSaid(pace)}${hostSlow(pace, up.swap) ? `; HOST SLOW: ${hostSlow(pace, up.swap)}` : ""}`);
  }
  const said = up.output.split("\n").filter(line => /started from template|workspace \/work/.test(line)).map(line => line.trim()).join(" | ");
  run.note("named: what the start said", run.oneLine(said).slice(0, 400));
  if (!run.check("named: a new sandbox starts from the named save and ends ready", up.status === 0 && Boolean(saved?.id) && saved!.id !== target.sandboxId && said.includes(saveName) && /Ready in/.test(up.output), `exit ${up.status} in ${up.seconds} s; new sandbox ${saved?.id?.slice(0, 8)} (was ${target.sandboxId.slice(0, 8)}); ${up.output.split("\n").find(line => /Ready in/.test(line))?.trim() ?? "no Ready line"}`) || !saved?.id) return;
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  // Tools usable: the daemon's lock is open and /list answers 200, counted from the moment the start returned.
  const readyAt = Date.now();
  let usable: { lock?: string; list?: number; ms?: number } = {};
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const state = await connectionTo(there).request<{ lock?: string }>("/state", {}).catch(() => undefined);
    const list = await connectionTo(there).request("/list", { path: "." }).catch(() => undefined);
    usable = { lock: state?.reply.lock, list: list?.status, ms: Date.now() - readyAt };
    if (state?.reply.lock === "open" && list?.status === 200) break;
    await sleep(2000);
  }
  const marks = marksOf(timing);
  const mine = marks.find(entry => entry.phase === "copy:ready");
  const before0 = marks.find(entry => entry.phase === "up:lock-before");
  const made = marks.find(entry => entry.phase === "up:made-ready");
  run.timings.namedUsableMs = usable.ms ?? -1;
  run.check(
    "named: the daemon on the new sandbox is open and its tools answer (/list 200) once the start has returned",
    usable.lock === "open" && usable.list === 200,
    `lock ${usable.lock}, /list ${usable.list}, ${usable.ms} ms after the start returned; /ready called by this side (copy:ready): ${mine ? `yes, ${mine.kind}, ${mine.ms} ms` : "no mark"}; the up inside found the lock ${before0?.lock ?? "no mark"} and chose ${before0?.action ?? "?"}; it made the copy ready itself: ${made ? String(made.ok) : "no"}; host steal by step: ${marks.filter(entry => entry.phase === "remote:cpu").map(entry => `${entry.step} ${entry.stealPct}%`).join(", ") || "not read"}; this machine's load ${loadavg().map(value => value.toFixed(1)).join(" ")}`,
  );
  const after = await read(there);
  run.note("named: load, and steal then CPU pressure, on the base at the save and on the new sandbox after", `base: load ${before.load}, ${before.cpu}; new: load ${after.load}, ${after.cpu}`);
  run.check(
    "named: the workspace is the one the save carried: the same commit and branch, the same `git status`, the same bytes in the changed file and in the new one, the same rows; nothing was seeded over it",
    after.head === before.head && after.branch === before.branch && after.status === before.status && after.tracked === before.tracked && after.fresh === before.fresh && after.tree === before.tree && after.treefiles === before.treefiles && /^3000 empty 0$/.test(after.treefiles ?? "") && after.rows === before.rows && /^\d+:\d+:\d+:\d+:m\d+$/.test(after.rows ?? "") && !/is a clone of this repository/.test(up.output) && !marks.some(entry => entry.phase === "template:no-workspace"),
    `HEAD ${after.head?.slice(0, 8)} (saved ${before.head?.slice(0, 8)}); branch ${after.branch} (saved ${before.branch}); git status: ${after.status} (saved: ${before.status}); changed file sha256 ${after.tracked?.slice(0, 16)} (saved ${before.tracked?.slice(0, 16)}); new file sha256 ${after.fresh?.slice(0, 16)} (saved ${before.fresh?.slice(0, 16)}); rows users:posts:follows:likes:marker ${after.rows} (saved ${before.rows}); the tree written while the save was asked for: files ${after.treefiles} (saved ${before.treefiles}), sha256 of the full listing with every file's hash ${after.tree} (saved ${before.tree}); said "a clone of this repository": ${/is a clone of this repository/.test(up.output)}`,
  );
  disconnect(there);
}

/**
 * Resume from the repository when a fork exported its own copy of the base's branch (found live by the tools owner:
 * three refs ended in the name and the resume answered "nothing"). The base holds uncommitted work and has one fork;
 * everything is destroyed (each exports first); `sandbox up` resuming the base's name starts a new sandbox from the
 * base's own export, with the uncommitted work back as uncommitted work.
 */
async function refs(staged: Stage, target: SandboxTarget, where: string[], name: string, upArgs: string[]): Promise<void> {
  const project = staged.copy.project;
  const content = `uncommitted before the destroy ${Date.now().toString(36)}`;
  await connectionTo(target).request("/edit", { operations: [{ op: "write", path: "apps/api/refs-resume.harness.txt", content: `${content}\n` }] });
  const forked = await cli(project, ["sandbox", "fork", ...where, "--labels", "r", "--size", SIZE, "--idle-minutes", "20"], "11-refs-fork", 30 * 60_000);
  const fork = recordOf(project)?.forks?.[0];
  if (fork?.id) extraSandboxes.push(fork.id);
  disconnect(target);
  const gone = await cli(project, ["sandbox", "destroy", ...where], "11-refs-destroy", 15 * 60_000);
  const listed = git(project, "for-each-ref", "--format=%(refname)", "refs/remotes/", "refs/rlocal/").split("\n").filter(Boolean);
  const holders = listed.filter(ref => /^refs\/remotes\/rlocal-[0-9a-f]{8}\//.test(ref) && ref.endsWith(`/${name}`));
  const captures = (await listTemplates(target.environmentId).catch(() => [])).filter(entry => entry.name === `teardown.${target.sandboxId}` || (fork?.id && entry.name === `teardown.${fork.id}`)).map(entry => entry.name);
  if (!run.check(
    "refs: a base with uncommitted work and one fork are destroyed, each exporting first; the repository then holds the base's branch under more than one sandbox",
    forked.status === 0 && gone.status === 0 && holders.length >= 2 && listed.includes(`refs/rlocal/${target.sandboxId.replace(/-/g, "").slice(0, 8)}/wip/${name}`),
    `fork exit ${forked.status} in ${forked.seconds} s; destroy exit ${gone.status} in ${gone.seconds} s; refs ending in /${name}: ${holders.join(", ")}; the base's snapshot ref present: ${listed.includes(`refs/rlocal/${target.sandboxId.replace(/-/g, "").slice(0, 8)}/wip/${name}`)}; captures the platform kept of the two: ${captures.join(", ") || "none"}; ${run.oneLine(gone.output.split("\n").filter(line => /verified|export|captur/i.test(line)).join(" | ")).slice(0, 300)}`,
  )) return;
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", ...upArgs], "11-refs-resume", 25 * 60_000, { RLOCAL_RESUME: name });
  const saved = recordOf(project);
  if (saved?.id) extraSandboxes.push(saved.id);
  const said = up.output.split("\n").find(line => /resuming|cannot be resumed|can be resumed/.test(line)) ?? up.output.split("\n").slice(-3).join(" ");
  run.note("refs: what the resume said", run.oneLine(said).slice(0, 400));
  if (!run.check("refs: resuming the base's name starts a new sandbox from the base's own export", up.status === 0 && Boolean(saved?.id) && saved!.id !== target.sandboxId && said.includes(`rlocal-${target.sandboxId.replace(/-/g, "").slice(0, 8)}/${name}`) && /Ready in/.test(up.output), `exit ${up.status} in ${up.seconds} s; new sandbox ${saved?.id?.slice(0, 8)} (the base was ${target.sandboxId.slice(0, 8)})`) || !saved?.id) return;
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  const seen = await execOnce(there, [`echo "file=$(cat apps/api/refs-resume.harness.txt 2>/dev/null)"`, `echo "status=$(git status --porcelain | grep -c refs-resume)"`, `echo "branch=$(git symbolic-ref --short HEAD)"`].join("\n"), { cwd: there.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  run.check(
    "refs: the work that was uncommitted in the base is back, uncommitted, on the base's branch",
    fact.file === content && fact.status === "1" && fact.branch === name,
    `file: ${fact.file === content ? "the same bytes" : `"${fact.file}"`} (sha256 ${hashOf(`${content}\n`).slice(0, 16)}); git status lists it: ${fact.status}; branch ${fact.branch} (the base was ${name})`,
  );
  disconnect(there);
}

/** A named save under the daemon's seal, the sandbox destroyed, and the save resumed by name in a new sandbox. */
async function save(staged: Stage, target: SandboxTarget, where: string[], name: string, upArgs: string[]): Promise<SandboxTarget | undefined> {
  const project = staged.copy.project;
  const content = `uncommitted at the save ${Date.now().toString(36)}`;
  await connectionTo(target).request("/edit", { operations: [{ op: "write", path: "apps/api/saved-uncommitted.harness.txt", content: `${content}\n` }] });
  const saveName = `harness-${Date.now().toString(36)}`;
  const timing = join(LOGS, "save-timing.jsonl");
  rmSync(timing, { force: true });
  disconnect(target);
  const done = await cli(project, ["sandbox", "save", saveName, ...where], "9-save", 20 * 60_000, { RLOCAL_TIMING_FILE: timing });
  savedTemplates.push(saveName);
  run.timings.saveS = done.seconds;
  const sealed = marksOf(timing).find(entry => entry.phase === "save:sealed") as { sealMs?: number; sealedMs?: number; unsealed?: boolean } | undefined;
  const request = marksOf(timing).filter(entry => entry.phase === "save:request" || entry.phase === "save:answered").map(entry => Number(entry.ts));
  const state = await connectionTo(target).request<{ lock?: string }>("/state", {});
  if (!run.check(
    "save: a named save on the workspace path is taken under the daemon's seal, and the workspace is open again after it",
    done.status === 0 && sealed?.unsealed === true && state.reply.lock === "open",
    `exit ${done.status} in ${done.seconds} s (a save on the hold, before: 13.6 s, docs/speed/sandbox.md section 3); the seal itself ${sealed?.sealMs} ms; sealed for ${sealed?.sealedMs} ms in all; the platform's checkpoint ${request.length >= 2 ? request.at(-1)! - request[0]! : "?"} ms; lock after: ${state.reply.lock}; ${run.oneLine(done.output).slice(-220)}`,
  )) return undefined;
  disconnect(target);
  const gone = await cli(project, ["sandbox", "destroy", ...where], "9-destroy", 10 * 60_000);
  let status = "";
  for (let attempt = 0; attempt < 30; attempt += 1) {
    status = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "gone";
    if (/DESTROYED|gone/.test(status)) break;
    await sleep(4000);
  }
  run.note("save: the saved sandbox destroyed", `exit ${gone.status} in ${gone.seconds} s; ${status}; ${run.oneLine(gone.output).slice(0, 200)}`);
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "2", ...upArgs], "9-resume-save", 20 * 60_000, { RLOCAL_RESUME: name });
  run.timings.resumeSaveS = up.seconds;
  const saved = recordOf(project);
  const said = up.output.split("\n").find(line => /resuming/.test(line)) ?? "";
  run.note("save: what the resume said", said.trim());
  if (!run.check("save: resumed by name in a new sandbox from the save", up.status === 0 && Boolean(saved?.id) && saved!.id !== target.sandboxId && said.includes(saveName), `exit ${up.status} in ${up.seconds} s; new sandbox ${saved?.id?.slice(0, 8)} (was ${target.sandboxId.slice(0, 8)}); ${run.oneLine(said).slice(0, 220)}`) || !saved?.id) return undefined;
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  const seen = await execOnce(there, [`git fsck --full >/dev/null 2>&1; echo "fsck=$?"`, `echo "file=$(cat apps/api/saved-uncommitted.harness.txt 2>/dev/null)"`, `echo "status=$(git status --porcelain | grep -c saved-uncommitted)"`, `echo "branch=$(git symbolic-ref --short HEAD)"`, `echo "record=$(node -e 'const r=require("/work/.rlocal/seed.json");console.log(r.sandbox+" "+r.idleTimeoutMinutes)')"`].join("\n"), { cwd: there.projectDir });
  const fact = Object.fromEntries([...seen.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const lock = (await connectionTo(there).request<{ lock?: string }>("/state", {})).reply.lock;
  run.check(
    "save: the resumed workspace is whole (git fsck --full), on the same branch, with the work that was uncommitted at the save still uncommitted; the sandbox's own record names the new sandbox and ITS idle timeout",
    fact.fsck === "0" && fact.file === content && fact.status === "1" && fact.branch === name && fact.record === `${saved.id} 2` && lock === "open",
    `fsck --full exit ${fact.fsck}; the file: ${JSON.stringify(fact.file)}; listed by git status: ${fact.status}; branch ${fact.branch}; seed.json: ${fact.record} (the new sandbox is ${saved.id.slice(0, 8)}, created with 2 idle minutes; the first had ${IDLE_MINUTES}); lock ${lock}`,
  );
  return there;
}

/**
 * A resume from the platform's own teardown capture (`--with teardown`, and `teardowncut` after it). The sandbox is
 * destroyed WITHOUT `discard`, so the platform runs the sandbox's teardown step and keeps a capture; then it is resumed
 * by name with no slice named. What must be seen: ONE sentence about the teardown step, from the step's own record
 * (good: the manifest vouches, nothing of failure; cut short: a crash image naming the step, no vouching line), and
 * the slice that was last applied there coming back, by the sandbox's own state.
 * `cut`: just before the destroy the installed step is given limits of one millisecond a step
 * (`RLOCAL_TEARDOWN_LIMITS_MS=1,1,1`), so its record says a step did not finish.
 */
async function teardownResume(staged: Stage, target: SandboxTarget, where: string[], upArgs: string[], cut: boolean): Promise<SandboxTarget | undefined> {
  const project = staged.copy.project;
  const leg = cut ? "teardowncut" : "teardown";
  const name = recordOf(project)?.name ?? "";
  const content = `left uncommitted before the ${leg} ${Date.now().toString(36)}`;
  await execOnce(target, `printf '%s' ${JSON.stringify(content)} > apps/api/teardown.harness.txt`, { cwd: target.projectDir });
  const before = await execOnce(target, [`echo "containers=$(docker ps --format '{{.Names}}' | sort | tr '\\n' ' ')"`, `echo "slice=$(node -e 'const s=require("./.railway/local/state.json");console.log(JSON.stringify(s.slice??null))')"`, `echo "step=$(grep -c '^exec ' /etc/sandbox/pre-teardown)"`].join("\n"), { cwd: target.projectDir });
  const was = Object.fromEntries([...before.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  if (cut) {
    const edited = await execOnce(target, `sed -i 's/^exec /RLOCAL_TEARDOWN_LIMITS_MS=1,1,1 exec /' /etc/sandbox/pre-teardown && grep -c '^RLOCAL_TEARDOWN_LIMITS_MS=1,1,1 exec ' /etc/sandbox/pre-teardown`, { cwd: target.projectDir });
    if (!run.check(`${leg}: the installed teardown step is given one millisecond a step, just before the destroy`, edited.status === 0 && edited.output.trim().endsWith("1"), run.oneLine(edited.output, 200))) return undefined;
  }
  // Docker as it stands just before the destroy: every container with its state, any that is only created or being
  // removed, and any file Docker is in the middle of writing (it writes `.tmp-*` beside a container's config and
  // renames it). A capture of a disk Docker was writing is told from anything else by this.
  const dockerLook = [`echo "all=$(docker ps -a --format '{{.Names}}:{{.State}}' | sort | tr '\\n' ' ')"`, `echo "midway=$(docker ps -a --filter status=created --filter status=removing --filter status=restarting --format '{{.Names}}:{{.State}}' | tr '\\n' ' ')"`, `echo "tmp=$(find /var/lib/docker/containers -maxdepth 2 -name '.tmp-*' 2>/dev/null | wc -l | tr -d ' ')"`, `echo "fs=$(dmesg 2>/dev/null | grep -ciE 'EXT4-fs error|XFS.*corrupt|structure needs cleaning')"`].join("\n");
  const docker = await execOnce(target, dockerLook, { cwd: target.projectDir }).catch(error => ({ output: `unread: ${String(error).slice(0, 120)}` }));
  run.note(`${leg}: Docker in the sandbox just before the destroy`, run.oneLine(docker.output, 1200));
  disconnect(target);
  const began = Date.now();
  await destroySandbox(target.sandboxId, target.environmentId, { discard: false });
  let status = "";
  for (let attempt = 0; attempt < 45; attempt += 1) {
    status = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "gone";
    if (/DESTROYED|gone/.test(status)) break;
    await sleep(4000);
  }
  const capture = (await listCaptures(target.environmentId).catch(() => [])).find(row => row.sourceSandboxId === target.sandboxId && row.key.startsWith("teardown."));
  if (capture) savedTemplates.push(capture.key);
  if (!run.check(`${leg}: destroyed without discard, the platform keeps a teardown capture of the sandbox`, /DESTROYED|gone/.test(status) && Boolean(capture), `${status} after ${Math.round((Date.now() - began) / 1000)} s; capture ${capture?.key ?? "NONE"}; the platform's word for its teardown step: ${capture?.teardownPrepare ?? "none"}; before: containers ${was.containers}; state's slice ${was.slice}`)) return undefined;
  const timing = join(LOGS, `${leg}-timing.jsonl`);
  rmSync(timing, { force: true });
  // No slice named: what comes back is the resume's to decide.
  // The cut leg names the sandbox by its id: after the first leg two captures carry the one name (the resumed sandbox
  // keeps it), and a resume by that name is refused with both listed (run 32-T).
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", ...withoutSlice(upArgs)], `12-${leg}-resume`, 20 * 60_000, { RLOCAL_RESUME: cut ? target.sandboxId : name, RLOCAL_TIMING_FILE: timing });
  const saved = recordOf(project);
  const lines = up.output.split("\n").map(line => run.oneLine(line, 600));
  const about = lines.filter(line => /teardown step|crash image|capture's manifest/.test(line));
  run.note(`${leg}: what the resume said of the capture`, [lines.find(line => /resuming/.test(line)) ?? "no resuming line", ...about, lines.find(line => /as it was last applied there/.test(line)) ?? "no line about what was last applied"].join(" | ").slice(0, 1500));
  if (!run.check(`${leg}: resumed by name in a new sandbox from the teardown capture, ending ready`, up.status === 0 && Boolean(saved?.id) && saved!.id !== target.sandboxId && /Ready in/.test(up.output), `exit ${up.status} in ${up.seconds} s; new sandbox ${saved?.id?.slice(0, 8)} (was ${target.sandboxId.slice(0, 8)})`) || !saved?.id) {
    // A resume that failed is kept as it is, with its capture: the disk is the evidence, and cleanup deletes neither.
    run.keep = true;
    const failed = saved?.id && saved.id !== target.sandboxId ? { ...target, sandboxId: saved.id } : undefined;
    const there = failed ? await execOnce(failed, `${dockerLook}\necho "record=$(tr -d ' \\n' < /work/.rlocal/teardown.json 2>/dev/null | head -c 900)"\necho "dmesg=$(dmesg 2>/dev/null | grep -iE 'EXT4-fs|XFS|corrupt|needs cleaning' | tail -n 5 | tr '\\n' '|')"`, { cwd: "/" }).catch(error => ({ output: `unread: ${String(error).slice(0, 160)}` })) : { output: "no new sandbox" };
    run.note(`${leg}: KEPT for reading (nothing of this is deleted by the run)`, `capture ${capture?.key}; the sandbox that failed ${failed?.sandboxId ?? "none"}; in it: ${run.oneLine(there.output, 1600)}`);
    return undefined;
  }
  if (!extraSandboxes.includes(saved.id)) extraSandboxes.push(saved.id);
  await harm(target, `${leg}-resume`, [{ id: saved.id, label: "resumed" }], undefined);
  const marks = marksOf(timing);
  const disk = marks.find(entry => entry.phase === "capture:disk");
  const vouching = about.filter(line => /capture's manifest is its own teardown step's/.test(line)).length;
  const failing = about.filter(line => /did not end well|cut short|did not finish|crash image/.test(line)).length;
  run.check(
    cut ? `${leg}: ONE sentence, from the step's own record: a crash image naming the step that did not end well, and no vouching line` : `${leg}: ONE sentence, from the step's own record and its manifest: the capture is vouched for, and nothing is said of a failure`,
    cut ? vouching === 0 && failing === 1 && disk?.whole === false && /its teardown step's own record says/.test(String(disk?.why)) : vouching === 1 && failing === 0 && disk?.whole === true,
    `vouching lines ${vouching}, lines of failure ${failing}; capture:disk whole=${disk?.whole}${disk?.why ? ` why=${String(disk.why).slice(0, 200)}` : ""}; the platform's word (a mark only): ${marks.find(entry => entry.phase === "resume:platform-prepare")?.said ?? "none"}; record ignored: ${marks.some(entry => entry.phase === "resume:record-ignored")}`,
  );
  const there: SandboxTarget = { ...target, sandboxId: saved.id };
  const after = await execOnce(there, [`echo "containers=$(docker ps --format '{{.Names}}' | sort | tr '\\n' ' ')"`, `echo "slice=$(node -e 'const s=require("./.railway/local/state.json");console.log(JSON.stringify(s.slice??null))')"`, `echo "file=$(cat apps/api/teardown.harness.txt 2>/dev/null)"`, `echo "record=$(tr -d ' \\n' < /work/.rlocal/teardown.json | cut -c1-600)"`].join("\n"), { cwd: there.projectDir });
  const now = Object.fromEntries([...after.output.matchAll(/^(\w+)=(.*)$/gm)].map(match => [match[1]!, match[2]!.trim()]));
  const applied = marks.find(entry => entry.phase === "resume:applied");
  const names = (text: string | undefined) => (text ?? "").split(" ").filter(Boolean).map(each => each.replace(/^[^-]*-/, "").replace(/-\d+$/, "")).sort().join(",");
  run.check(
    `${leg}: with no slice named it comes back as it was last applied there (the sandbox's own state), the same services running`,
    applied?.found === true && names(now.containers) === names(was.containers) && names(was.containers).length > 0,
    `resume:applied found=${applied?.found} slice=${applied?.slice}; services before: ${names(was.containers)}; after: ${names(now.containers)}; state's slice before ${was.slice}, after ${now.slice}`,
  );
  run.note(`${leg}: the work left uncommitted, and the step's record as the capture carried it`, `file: ${JSON.stringify(now.file)} (written: ${JSON.stringify(content)}); record: ${now.record}`);
  return there;
}

/**
 * Saved as one slice, applied as the whole, resumed as the whole (`--with teardownwhole`; decided: a resume brings
 * back what was last applied). The base was brought up as the slice the run names; the whole project is applied to
 * it (the same `sandbox up` with no slice named), and then it goes through the teardown leg: destroyed without
 * discard, resumed by name with no slice named. What must come back is the whole, by the sandbox's own state, not
 * the slice the checkout's record was first written with.
 */
async function teardownWhole(staged: Stage, target: SandboxTarget, where: string[], upArgs: string[]): Promise<void> {
  const project = staged.copy.project;
  const whole = withoutSlice(upArgs);
  const sliced = whole.length < upArgs.length;
  const containers = async (): Promise<string> => (await execOnce(target, `docker ps --format '{{.Names}}' | sort | tr '\n' ' '`, { cwd: target.projectDir }).catch(() => ({ output: "" }))).output.trim();
  const before = await containers();
  const up = await cli(project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", "20", ...whole], "12-whole-up", 25 * 60_000);
  const after = await containers();
  const state = (await execOnce(target, `node -e 'const s=require("./.railway/local/state.json");console.log(JSON.stringify(s.slice??null))'`, { cwd: target.projectDir }).catch(() => ({ output: "unread" }))).output.trim();
  const more = after.split(" ").filter(Boolean).length > before.split(" ").filter(Boolean).length;
  if (!run.check("teardownwhole: the base, brought up as one slice, has the whole project applied to it (the same command with no slice named)", sliced && up.status === 0 && /Ready in/.test(up.output) && more, `the run's slice: ${upArgs.filter(arg => !whole.includes(arg)).join(" ") || "NONE (run it with HARNESS_ONLY)"}; exit ${up.status} in ${up.seconds} s; containers before: ${before}; after: ${after}; the sandbox's state says slice ${state.slice(0, 200)}`)) return;
  const resumed = await teardownResume(staged, target, where, upArgs, false);
  if (!resumed) return;
  const applied = marksOf(join(LOGS, "teardown-timing.jsonl")).find(entry => entry.phase === "resume:applied");
  const back = (await execOnce(resumed, `docker ps --format '{{.Names}}' | sort | tr '\n' ' '`, { cwd: resumed.projectDir }).catch(() => ({ output: "" }))).output.trim();
  const names = (text: string) => text.split(" ").filter(Boolean).map(each => each.replace(/^[^-]*-/, "").replace(/-\d+$/, "")).sort().join(",");
  run.check("teardownwhole: resumed with no slice named, the WHOLE comes back (what was last applied there), not the slice it was first brought up as", applied?.found === true && !/--only/.test(String(applied?.slice ?? "")) && names(back) === names(after) && names(back) !== names(before), `resume:applied found=${applied?.found} slice=${JSON.stringify(applied?.slice ?? "")}; services first: ${names(before)}; with the whole applied: ${names(after)}; after the resume: ${names(back)}`);
}

/** Design 4.6, W17 (h): the counted session has ended; one ordinary call from outside starts it again, and the sandbox lives. */
async function returning(target: SandboxTarget, idleMinutes: number): Promise<void> {
  disconnect(target);
  const runningSessions = async () => (await sessionsOf(target).catch(() => [])).filter(session => session.running).length;
  const began = Date.now();
  let count = await runningSessions();
  for (let waited = 0; waited < 8 * 60_000 && count > 0; waited += 10_000) {
    await sleep(10_000);
    count = await runningSessions();
  }
  const endedAt = Date.now();
  const alive = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status;
  if (!run.check("returning: with nothing attached and no work, the sandbox's counted session ends by itself (one linger after the last work); the sandbox is still running, for now", count === 0 && alive === "RUNNING", `no session running ${Math.round((endedAt - began) / 1000)} s after this side let go (the linger is ${idleMinutes * 30} s); sandbox ${alive}`)) return;
  // The user comes back: one ordinary call. It is a command that runs for longer than two idle timeouts, so there is work in hand.
  const connection = connectionTo(target);
  const call = Date.now();
  const reply = await runIn(target, { once: `returning-${call.toString(36)}`, command: `sleep ${idleMinutes * 120 + 60}; echo back`, timeoutSec: 2 });
  const callMs = Date.now() - call;
  await sleep(8000);
  const again = await runningSessions();
  const starts = connection.sessionStarts;
  disconnect(target);
  run.check(
    "returning: one call from outside finds the session ended and starts it again, on the answer to that call (W17 h)",
    reply.running === true && starts === 1 && again >= 1,
    `the call (/run, a long command): answered in ${callMs} ms with running ${reply.running}; session starts asked by the connection: ${starts}; sessions running 8 s later: ${again}; the call was made ${Math.round((call - endedAt) / 1000)} s after the session was seen ended`,
  );
  const until = endedAt + 2 * idleMinutes * 60_000 + 15_000;
  await sleep(Math.max(0, until - Date.now()));
  const later = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "gone";
  run.check(
    "returning: two idle timeouts after its session had ended, the sandbox is still running (without the call the platform reaps it about one idle timeout after the session ends)",
    later === "RUNNING" && (await runningSessions()) >= 1,
    `status ${later} ${Math.round((Date.now() - endedAt) / 1000)} s after the session ended (idle timeout ${idleMinutes * 60} s); sessions running: ${await runningSessions()}`,
  );
}

let staged: Stage | undefined;
let crashed: string | undefined;
try {
  await takeSlot("functional run: workspace path (connection, lifetime)");
  staged = await stage(run, "rlocal-workspace");
  if (staged) {
    const { copy, facts } = staged;
    const where = ["--target", "raildev", "--railway-project", facts.projectId, "--railway-environment", facts.environmentId];
    makeDirty(copy.project);
    if (WITH.has("sweep")) await room(staged, 3, "before the bring-up");
    const upArgs = ["--no-auto-template", "--volume", "db=fork", ...SLICE, "--no-watch"];
    // Every time of this run is of this slice and size: a time from another slice is never set beside it.
    run.note("the slice and size every time of this run is of", `${ONLY === "all" ? "the whole fixture (no --only)" : `--only ${ONLY}`}, size ${SIZE}`);
    // The template leg needs the base's bring-up to save its automatic template.
    const up = await cli(copy.project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", String(IDLE_MINUTES), ...upArgs.filter(arg => !((WITH.has("template") || WITH.has("auto")) && arg === "--no-auto-template"))], "1-up", 20 * 60_000, WITH.has("template") || WITH.has("auto") ? { RLOCAL_TIMING_FILE: join(LOGS, "base-timing.jsonl") } : {});
    const saved = recordOf(copy.project);
    run.timings.upS = up.seconds;
    run.check("bring-up: `rlocal sandbox up` on the workspace path (RLOCAL_WORKSPACE=1) ends ready, having waited for the daemon this side started", up.status === 0 && Boolean(saved?.id) && /Ready in/.test(up.output), `exit ${up.status} in ${up.seconds} s; ${run.oneLine(up.output.split("\n").filter(line => /Ready in|daemon|could not/i.test(line)).join(" | "), 240)}`);
    if (up.status === 0 && saved?.id) {
      const target: SandboxTarget = { sandboxId: saved.id, environmentId: facts.environmentId, projectDir: remoteProjectDir("launchpad") };
      const basePace = await paceOf(target);
      run.note("bring-up: pace inside the sandbox", `${paceSaid(basePace)}${hostSlow(basePace, up.swap) ? `; HOST SLOW: ${hostSlow(basePace, up.swap)}` : ""}`);
      if (!SKIP.has("base")) {
        await seeded(staged, target, up.output, saved.name);
        await connection(staged, target);
        await exported(staged, target, saved.name ?? "");
        await byName(target, saved.name ?? "");
      }
      if (WITH.has("once")) await once(staged, target, where);
      if (WITH.has("running")) await running(staged, target, saved.name ?? "", where);
      if (WITH.has("settled")) await settled(staged, target);
      if (WITH.has("sweep")) await sweep(staged, target, where);
      if (WITH.has("chain")) await chain(staged, target, where);
      if (WITH.has("again")) await again(staged, target, where);
      // The pair, and its repeat: terminal, door B, terminal, door B, on the one base.
      if (WITH.has("doorb")) await doorb(staged, target, where);
      if (WITH.has("again2")) await again2(staged, target, where);
      if (WITH.has("doorb2")) await doorb2(staged, target, where);
      if (WITH.has("auto")) await saveLogKept(staged);
      if (WITH.has("stop")) await stopped(staged, target, where);
      if (WITH.has("template")) await template(staged, target, where, saved.name ?? "", upArgs);
      // Only when the template leg passed: the fallback's test rests on a start from a template being right.
      if (WITH.has("template") && WITH.has("nearest") && !run.checks.some(entry => entry.name.startsWith("template:") && !entry.ok)) await nearest(staged, target, where, upArgs);
      if (WITH.has("save")) {
        const resumed = await save(staged, target, where, saved.name ?? "", upArgs);
        if (resumed && WITH.has("returning")) await returning(resumed, 2);
        if (resumed) disconnect(resumed);
      }
      if (WITH.has("address")) await address(staged, target, where);
      if (!SKIP.has("forks")) await forks(staged, target, where);
      // Last of the legs that need the base: it destroys the base and leaves the checkout on a new sandbox.
      if (WITH.has("teardown")) {
        const resumed = await teardownResume(staged, target, where, upArgs, false);
        if (resumed && WITH.has("teardowncut")) await teardownResume(staged, resumed, where, upArgs, true);
      } else if (WITH.has("teardowncut")) await teardownResume(staged, target, where, upArgs, true);
      else if (WITH.has("teardownwhole")) await teardownWhole(staged, target, where, upArgs);
      if (WITH.has("named")) await named(staged, target, where, upArgs);
      else if (WITH.has("refs")) await refs(staged, target, where, saved.name ?? "", upArgs);
      if (!SKIP.has("lifetime") && (await lifetime(staged, target)) && !SKIP.has("resume")) await resumed(staged, target, saved.name ?? "", where);
      disconnect(target);
    }
  }
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(crashed);
}
const mine = [...(staged ? [recordOf(staged.copy.project)].flatMap(saved => (saved ? [saved.id, ...(saved.forks ?? []).map(fork => fork.id)] : [])) : []), ...extraSandboxes];
await cleanup(run, staged, undefined, extraSandboxes).catch(error => void console.error(error));
if (staged && !run.keep) for (const name of savedTemplates) await deleteTemplate(staged.facts.environmentId, name).catch(() => {});
// The harness's own destroys are sent without `discard`, so the platform captures each disk first: those captures are this run's to remove.
if (staged && !run.keep) {
  await sleep(15_000);
  for (const id of mine) await deleteTemplate(staged.facts.environmentId, `teardown.${id}`).catch(() => {});
}
releaseSlot();
// The commit this harness ran on, at the report's top level (the ledger reads `report.commit`).
const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" }).stdout.trim();
run.finish({ commit, workspace: "sandbox", size: SIZE, idleTimeoutMinutes: IDLE_MINUTES }, crashed);
