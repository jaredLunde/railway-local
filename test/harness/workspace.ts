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
//   lifetime     with an idle timeout of one minute the sandbox outlives three of them while the daemon's session
//                runs, with no heartbeat and nothing else attached; once the daemon has left it is reaped
//
//   node --experimental-strip-types test/harness/workspace.ts [--keep] [--size small] [--skip lifetime]
//
// A functional run: it takes one of the two raildev slots (docs/DIRECTIVES.md, "Running on raildev") and releases it.
// Creates one small sandbox and destroys it. Never writes to the fixture project.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { connectionTo, disconnect, execOnce, sessionsOf } from "../../src/connection.ts";
import { exportOnce, targetRefs } from "../../src/export.ts";
import { UNCOMMITTED_AT_SEED, id8 } from "../../src/seed.ts";
import type { SandboxTarget } from "../../src/connection.ts";
import { deleteTemplate, listTemplates, readSandbox } from "../../src/raildev.ts";
import { farOf, remoteProjectDir } from "../../src/sandbox.ts";
import { REPO, cleanup, git, inside, newRun, option, recordOf, sleep, stage } from "../loops/lib.ts";
import type { Stage } from "../loops/lib.ts";

const run = newRun("workspace");
const RLOCAL = join(REPO, "bin", "rlocal");
const LOGS = join(REPO, "test", ".tmp", "workspace");
const SIZE = option("--size", "small");
const SKIP = new Set(option("--skip", "").split(",").filter(Boolean));
const IDLE_MINUTES = 1;

// ---- the slot -----------------------------------------------------------------------------------------------

let slot: string | undefined;
async function takeSlot(why: string): Promise<void> {
  const began = Date.now();
  for (;;) {
    if (!existsSync("/tmp/t3-harness.lock")) {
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

function cli(cwd: string, args: string[], name: string, timeoutMs = 20 * 60_000): Promise<{ status: number; output: string; seconds: number }> {
  mkdirSync(LOGS, { recursive: true });
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn(RLOCAL, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1" }).filter(([name]) => name !== "FORCE_COLOR")) });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      writeFileSync(join(LOGS, `${name}.log`), run.redact(output));
      resolve({ status: code ?? 1, output, seconds: Math.round((Date.now() - began) / 100) / 10 });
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

  // The daemon is a durable session of the sandbox, and it is running.
  const sessions = await sessionsOf(target);
  const running = sessions.filter(session => session.running);
  run.check("connection: the daemon is the command of a durable session of the sandbox, running after the bring-up's own exec has ended", running.length >= 1, `sessions listed by the platform: ${sessions.map(session => `${session.name.slice(0, 12)}… ${session.running ? "running" : `exited ${session.exitCode}`}`).join(", ") || "none"}`);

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
  const fresh = await held.request<EditReply>("/edit", { operations: [{ op: "write", path: `${FILE}.once`, content: "twice\n" }] });
  const pidAfter = await pidOf();
  run.check(
    "connection: after the socket is cut, a new stream reaches the same daemon and a resent request id gets the kept reply, not a second run",
    dropped >= 1 && held.streams === streamsBefore + 1 && once.reply.ok === true && again.status === 200 && again.reply.generation === once.reply.generation && again.reply.ok === true && fresh.reply.ok === false && fresh.reply.refused?.reason === "stale" && pidBefore !== "" && pidBefore === pidAfter,
    `${dropped} socket(s) to the gateway destroyed; streams ${streamsBefore} -> ${held.streams}; id ${id}: first answer generation ${once.reply.generation}, resent after the drop: generation ${again.reply.generation} in ${reconnectMs} ms (a write with no hash over a file that exists is refused as stale when it really runs: a NEW id got ok=${fresh.reply.ok}, reason ${fresh.reply.refused?.reason}); daemon pid ${pidBefore} before, ${pidAfter} after`,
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

async function lifetime(staged: Stage, target: SandboxTarget): Promise<void> {
  // Work that is in no export: written straight to the disk, after the last one.
  await execOnce(target, `echo "on the disk only" > apps/api/unexported.harness.txt`, { cwd: target.projectDir });
  // Nothing of this process stays attached: the stream is closed. From here only the daemon's durable session exists.
  disconnect(target);
  const began = Date.now();
  const HOLD_S = IDLE_MINUTES * 60 * 3 + 15;
  let status = "";
  while (Date.now() - began < HOLD_S * 1000) {
    await sleep(15_000);
    // A plain read of the row: not an exec, not a heartbeat, extends nothing.
    status = (await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined))?.status ?? "unread";
    if (status !== "RUNNING" && status !== "unread") break;
  }
  const heldFor = Math.round((Date.now() - began) / 1000);
  run.timings.heldWithoutClientS = heldFor;
  run.check(`lifetime: with an idle timeout of ${IDLE_MINUTES} minute, the sandbox outlives three idle timeouts with no client attached and no heartbeat, held by the daemon's durable session alone`, status === "RUNNING" && heldFor >= HOLD_S, `status ${status} after ${heldFor} s with nothing attached (the platform reaps an idle sandbox with this timeout at about 66 s: docs/speed/backboard.md)`);
  if (status !== "RUNNING") return;

  // The work is over: the daemon leaves (rlocal down ends it). One exec, which is itself the last thing to extend the lifetime.
  const down = await inside(staged.copy.project, recordOf(staged.copy.project)!, staged.facts).sh(`cd ${target.projectDir} && NO_COLOR=1 /opt/rlocal/bin/rlocal down 2>&1 | tail -3; sleep 2; pgrep -f '[u]p --serve' >/dev/null && echo daemon=running || echo daemon=gone`, 120_000);
  const downAt = Date.now();
  run.check("lifetime: when the work is over the daemon leaves, and its session ends", /daemon=gone/.test(down.output), run.oneLine(down.output, 200));
  let gone = "";
  while (Date.now() - downAt < (IDLE_MINUTES * 60 * 2.5 + 60) * 1000) {
    await sleep(10_000);
    const now = await readSandbox(target.sandboxId, target.environmentId).catch(() => undefined);
    gone = now?.status ?? "gone";
    if (!now || /DESTROY/.test(now.status)) break;
  }
  const reapedAfter = Math.round((Date.now() - downAt) / 1000);
  run.timings.reapedAfterDaemonLeftS = reapedAfter;
  run.check("lifetime: with no work in hand the sandbox is reaped by the platform's idle timer, within 2.5 idle timeouts of the daemon leaving", /DESTROY|gone/.test(gone) && reapedAfter <= IDLE_MINUTES * 60 * 2.5 + 30, `status ${gone} ${reapedAfter} s after the daemon left (bound: ${IDLE_MINUTES * 150} s)`);
  // Nobody declared that teardown safe: the platform captured the disk first.
  const capture = `teardown.${target.sandboxId}`;
  let captured = false;
  for (let attempt = 0; attempt < 12 && !captured; attempt += 1) {
    captured = (await listTemplates(target.environmentId).catch(() => [])).some(entry => entry.name === capture);
    if (!captured) await sleep(5000);
  }
  run.check("destroy with unpushed work on the disk and no client attached (the idle reap): the platform captures the disk first, so nothing is stranded", captured, `checkpoint ${capture} ${captured ? "exists" : "was not found"} in the environment (the file written after the last export is on it; booting it is resume's second case)`);
  if (captured && !run.keep) await deleteTemplate(target.environmentId, capture).catch(() => {});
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
    const up = await cli(copy.project, ["sandbox", "up", ...where, "--size", SIZE, "--idle-minutes", String(IDLE_MINUTES), "--no-auto-template", "--volume", "db=fork", "--only", "api", "--no-watch"], "1-up");
    const saved = recordOf(copy.project);
    run.timings.upS = up.seconds;
    run.check("bring-up: `rlocal sandbox up` on the workspace path (RLOCAL_WORKSPACE=1) ends ready, having waited for the daemon this side started", up.status === 0 && Boolean(saved?.id) && /Ready in/.test(up.output), `exit ${up.status} in ${up.seconds} s; ${run.oneLine(up.output.split("\n").filter(line => /Ready in|daemon|could not/i.test(line)).join(" | "), 240)}`);
    if (up.status === 0 && saved?.id) {
      const target: SandboxTarget = { sandboxId: saved.id, environmentId: facts.environmentId, projectDir: remoteProjectDir("launchpad") };
      await seeded(staged, target, up.output, saved.name);
      await connection(staged, target);
      await exported(staged, target, saved.name ?? "");
      if (!SKIP.has("lifetime")) await lifetime(staged, target);
      disconnect(target);
    }
  }
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(crashed);
}
await cleanup(run, staged, undefined).catch(error => void console.error(error));
releaseSlot();
run.finish({ workspace: "sandbox", size: SIZE, idleTimeoutMinutes: IDLE_MINUTES }, crashed);
