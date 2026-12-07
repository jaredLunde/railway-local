// The sandbox target of the MCP server: the same tools, with the slice running
// in a Railway sandbox instead of on this machine.
//
// The sandbox is the workspace: the code is put in it once, when it is created
// (`rlocal sandbox up`), and is edited there. Everything else here
// asks the sandbox what is true: the containers there, rlocal's own check,
// logs and variables as the rlocal inside reports them (secrets masked there,
// before they leave the machine).
//
// The plan the views draw is computed on this side (`planInSandbox`): the same
// names, references, volumes and public URLs as the rlocal inside computes,
// without touching this machine's Docker or the project's local state, and
// without ever holding the sandbox's generated secrets.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "../src/check.ts";
import { LOOKS } from "../src/docker.ts";
import type { Container } from "../src/docker.ts";
import { evaluate, findConfigFile } from "../src/evaluate.ts";
import type { Evaluated } from "../src/evaluate.ts";
import { projectSlug } from "../src/graph.ts";
import type { Loaded, Options } from "../src/load.ts";
import type { LocalPlan, Slice } from "../src/plan.ts";
import { heldToken, listCaptures, listTemplates, liveSandboxes, mintToken, panelUrl } from "../src/raildev.ts";
import { autoTemplateName, chooseStart, describeTemplate, execIn as execThroughCli, nearestWanted, pickBox, planInSandbox, readRecord, readTemplateRecords, remoteRlocal, useTarget } from "../src/sandbox.ts";
import type { Began, Box, ForkProgress, Saved, Target, TemplateRecord } from "../src/sandbox.ts";
import { MOUNTED_COMMAND, PS_COMMAND, dataTruth, parseMounted } from "./fanout.ts";
import type { DataTruth, GuardTruth, Mounted, Sweep } from "./fanout.ts";
import { StateDir } from "../src/state.ts";
import { FEED_PATH, FULL_FEED_FILE } from "../src/state-feed.ts";
import type { FeedDocument } from "../src/state-feed.ts";

import { buildCanvas, forkState, maskUrlPasswords, parseSandboxLog, parseUpLog, toSandboxUpArgs, toUpArgs } from "./model.ts";
import type { Canvas, ForkTree, ForkView, JobProgress, JobView, SandboxView, StageStep, TargetName } from "./model.ts";

const RLOCAL = join(import.meta.dirname, "..", "bin", "rlocal");

/** Which Railway the sandboxes are made on: production through the logged-in CLI, or the local development environment. */
export const sandboxBackend = (): Target => (process.env.RLOCAL_SANDBOX_TARGET === "raildev" ? "raildev" : "railway");

/**
 * Decision no-workspace-means-refused: this server's sandboxes are on the production platform unless it is started
 * with RLOCAL_SANDBOX_TARGET=raildev, and there the workspace path cannot run. Nothing is started or reached there,
 * on any path, and nothing falls back to sending a local tree: every way this server reaches the platform (its own
 * connection, a command run in a sandbox, a job, a command of rlocal's) refuses with these words. Pure.
 */
export function backendRefusal(backend: Target = sandboxBackend()): string | undefined {
  if (backend === "raildev") return undefined;
  return 'Nothing was done: this server would make or reach a sandbox on Railway\'s production platform (it was started without RLOCAL_SANDBOX_TARGET=raildev), and it does neither there. A sandbox holds the workspace, and that exists on Railway\'s development environment only, for now; production is never written. Start this server with RLOCAL_SANDBOX_TARGET=raildev for a sandbox, or work on this machine: target="local".';
}
const refuseBackend = (): void => {
  const refused = backendRefusal();
  if (refused) throw new Error(refused);
};

/**
 * The one place this server runs a command in a sandbox through the platform's CLI. The client's CLI is the production
 * one until `connect` has aimed it at raildev, so this connects first: on a server that is not on raildev that is the
 * refusal, and nothing is spawned.
 */
async function execIn(...args: Parameters<typeof execThroughCli>): ReturnType<typeof execThroughCli> {
  await connect();
  return execThroughCli(...args);
}

/** What a sandbox call works from: the project as evaluated, and where its records live. */
export interface Site {
  evaluated: Evaluated;
  root: string;
  stateDir: string;
  /** The directory name the project has inside the sandbox. */
  slug: string;
  /** The Compose project the rlocal inside runs it as. */
  remoteProject: string;
  instance?: string;
}

export function siteFor(options: Options): Site {
  const evaluated = evaluate(findConfigFile(options.cwd, options.file), { environment: options.environment });
  const stateDir = new StateDir(evaluated.root).dir;
  return { evaluated, root: evaluated.root, stateDir, slug: projectSlug(evaluated.project.name, options.instance), remoteProject: projectSlug(evaluated.project.name), ...(options.instance ? { instance: options.instance } : {}) };
}

/**
 * siteFor for the path of a workspace tool's request (mcp/server.ts channelFor), which runs on EVERY read, edit, search,
 * list and run and needs only where the checkout's records are and the project's name. Evaluating the Railway file is
 * a child process (about 54 ms on this machine, measured: it was the whole of the server's own share of a
 * railway_read, and twice over in a railway_run), so the last evaluation is kept and used again while the file it
 * found is the same file with the same size and modification time. A changed file is evaluated again. Every other
 * caller of siteFor evaluates as before: only this path is hot.
 */
const sitesKept = new Map<string, { file: string; mtimeMs: number; size: number; site: Site }>();
export function siteForChannel(options: Options): Site {
  const file = findConfigFile(options.cwd, options.file);
  const stat = statSync(file);
  const key = `${options.cwd}\0${options.file ?? ""}\0${options.environment ?? ""}\0${options.instance ?? ""}`;
  const kept = sitesKept.get(key);
  if (kept && kept.file === file && kept.mtimeMs === stat.mtimeMs && kept.size === stat.size) return kept.site;
  const site = siteFor(options);
  sitesKept.set(key, { file, mtimeMs: stat.mtimeMs, size: stat.size, site });
  return site;
}

const mcpDir = (site: Site): string => join(site.stateDir, "mcp");

// ---- where a project copy runs -------------------------------------------------

interface TargetFile {
  target: TargetName;
  /** The slice the sandbox was last started with. */
  slice?: Slice;
  volumes?: Record<string, string>;
  /** The saved template the sandbox was started from: one made in its place starts from it again. */
  template?: string;
  /** Workspace mode: the fork that became home when it was kept (design 6.6). A call that names no fork acts there. */
  home?: string;
}

const targetFile = (stateDir: string, instance?: string): string => join(stateDir, "mcp", `target-${instance || "default"}.json`);

/** Where this project copy was last started, read without evaluating the project. */
export function readTarget(stateDir: string, instance?: string): TargetFile | undefined {
  try {
    return JSON.parse(readFileSync(targetFile(stateDir, instance), "utf8")) as TargetFile;
  } catch {
    return undefined;
  }
}

/**
 * The instance name this checkout's sandbox was started under, when that is not `instance` and `instance` itself was
 * never started in a sandbox. A checkout has one sandbox, so a start under another name lands in the same sandbox and
 * on the same data: seen in a real thread that meant to try three fixes on three copies and ran all three in one.
 */
export function sandboxStartedAs(stateDir: string, instance?: string): string | undefined {
  if (readTarget(stateDir, instance)?.target === "sandbox") return undefined;
  let names: string[] = [];
  try {
    names = readdirSync(join(stateDir, "mcp")).filter(name => /^target-.+\.json$/.test(name));
  } catch {
    return undefined;
  }
  for (const name of names) {
    const other = name.slice("target-".length, -".json".length);
    if (other === (instance || "default")) continue;
    if (readTarget(stateDir, other === "default" ? undefined : other)?.target === "sandbox") return other;
  }
  return undefined;
}

export function writeTarget(stateDir: string, instance: string | undefined, value: TargetFile): void {
  mkdirSync(join(stateDir, "mcp"), { recursive: true });
  writeFileSync(targetFile(stateDir, instance), `${JSON.stringify(value, null, 2)}\n`);
}

// ---- the connection to the sandbox platform -----------------------------------

let connecting: Promise<void> | undefined;
let connected = false;

/** Mints the raildev token (about 15 s, once) and aims the CLI. Never blocks the event loop. */
export function connect(): Promise<void> {
  connecting ??= (async () => {
    refuseBackend();
    // Past the refusal the backend is raildev. The client's CLI is the production one until it is aimed, so it is aimed here, by name, and nowhere else.
    await mintToken();
    await useTarget("raildev");
    connected = true;
  })().catch(error => {
    connecting = undefined;
    throw error;
  });
  return connecting;
}

export const isConnected = (): boolean => connected;

/** Begins the connection when the server starts, so the first call that needs the platform finds it there. Never throws. */
export const warm = (): void => void (sandboxBackend() === "raildev" && connect().catch(() => {}));

// ---- jobs: `rlocal sandbox up`, one per sandbox ---------------------------------

interface JobFile {
  id: string;
  pid: number;
  startedAt: string;
  args: string[];
  log: string;
  exit: string;
  /** The bring-up belongs to a railway_fork job that is making other forks too: it is followed, never cancelled on its own. */
  shared?: boolean;
  /** A fork job: the labels it was asked to make, known from the moment it is started (before the job has written anything of its own). */
  labels?: string[];
}

const jobPath = (site: Site, fork?: string): string => join(mcpDir(site), `sandbox-up-${fork ?? "base"}.json`);

function readTail(file: string, bytes = 256 * 1024): string {
  try {
    const size = statSync(file).size;
    const fd = openSync(file, "r");
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    closeSync(fd);
    return buffer.toString("utf8");
  } catch {
    return "";
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The bring-up of a sandbox: the last railway_up into it, or, for a fork nothing was started in since it was made, the
 * bring-up railway_fork itself is doing there. Without the second, a fork still being brought up read as "nothing is
 * running", and a railway_up sent to "fix" that ran a second `rlocal up` beside the first.
 */
export function readJob(site: Site, fork?: string): { job: JobView; file: JobFile } | undefined {
  let file: JobFile | undefined;
  try {
    file = JSON.parse(readFileSync(jobPath(site, fork), "utf8")) as JobFile;
  } catch {
    file = undefined;
  }
  const made = fork && fork !== "base" ? readForkProgress(site, fork) : undefined;
  if (made && (!file || Date.parse(made.requestedAt) > Date.parse(file.startedAt))) {
    const log = join(forkLogDir(site), `fork-${fork}.log`);
    const text = readTail(log);
    const progress = parseUpLog(text);
    const final = made.step === "ready" || made.step === "failed";
    const state: JobView["state"] = made.step === "ready" ? "succeeded" : made.step === "failed" || !alive(made.pid) ? "failed" : "running";
    if (state === "failed") {
      progress.step = "failed";
      progress.error ??= made.error ?? (final ? "the fork's bring-up failed" : "the fork job ended before this fork was brought up");
    }
    const ended = made.endedAt ? Date.parse(made.endedAt) : Date.now();
    return { file: { id: `fork-${fork}`, pid: made.pid, startedAt: made.requestedAt, args: [], log, exit: log.replace(/\.log$/, ".exit"), shared: true }, job: { id: `fork-${fork}`, state, startedAt: made.requestedAt, elapsedMs: Math.max(0, ended - Date.parse(made.requestedAt)), progress, sandbox: { ...parseSandboxLog(text), ...(made.id ? { id: made.id } : {}), inside: made.step === "starting" || final }, ...(state === "succeeded" ? { exitCode: 0 } : state === "failed" ? { exitCode: 1 } : {}) } };
  }
  if (!file) return undefined;
  const log = readTail(file.log);
  const progress = parseUpLog(log);
  const sandbox = parseSandboxLog(log);
  let exitCode: number | undefined;
  let endedAt = Date.now();
  if (existsSync(file.exit)) {
    exitCode = Number(readFileSync(file.exit, "utf8").trim());
    endedAt = statSync(file.exit).mtimeMs;
  }
  // The `rlocal up` inside has said "Ready in …": the slice is up. What the process on this machine still does after
  // that (asking each address for its frame headers, the changes document, starting the follower) changes nothing
  // that runs, so nobody is made to wait for it.
  // "Ready in" is printed only after every service passed its own readiness wait; a log that also holds a failure is not that.
  const ready = exitCode === undefined && sandbox.inside && upVerified(progress);
  const state: JobView["state"] = exitCode === undefined ? (ready ? "succeeded" : alive(file.pid) ? "running" : "failed") : exitCode === 0 ? "succeeded" : "failed";
  if (state === "failed") {
    progress.step = "failed";
    progress.error ??= exitCode === undefined ? "the start was interrupted before it finished" : sandbox.inside ? `rlocal up exited ${exitCode} in the sandbox` : `the sandbox could not be prepared (exit ${exitCode})`;
    if (!sandbox.inside && !progress.failLines?.length) progress.failLines = log.trim().split("\n").slice(-8).map(line => maskUrlPasswords(line).slice(0, 240));
  }
  return { file, job: { id: file.id, state, startedAt: file.startedAt, elapsedMs: Math.max(0, Math.round(endedAt - Date.parse(file.startedAt))), progress, sandbox, ...(exitCode === undefined ? {} : { exitCode }) } };
}

/** True when the `rlocal up` inside has reported its end and nothing in its report failed: the only thing READY may rest on before the process exits. Pure. */
export function upVerified(progress: JobProgress): boolean {
  return progress.step === "ready" && Boolean(progress.readyIn) && progress.buildFailed.length === 0 && !progress.error && !progress.failedService;
}

/** The environment a child `rlocal sandbox …` runs with: the target, the instance, and the token already in memory so it need not mint its own. */
function childEnv(site: Site): NodeJS.ProcessEnv {
  const token = sandboxBackend() === "raildev" ? heldToken() : undefined;
  // The rlocal this server starts is on the workspace path, whatever this process's environment says of the client's switch.
  return { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", RLOCAL_INSTANCE: site.instance ?? "", RLOCAL_SANDBOX_TARGET: sandboxBackend(), ...(token ? { RLOCAL_RAILDEV_TOKEN: token } : {}) };
}

function spawnJob(site: Site, name: string, args: string[], file: string, env: Record<string, string> = {}): JobFile {
  refuseBackend();
  const id = randomBytes(4).toString("hex");
  mkdirSync(mcpDir(site), { recursive: true });
  const job: JobFile = { id, pid: 0, startedAt: new Date().toISOString(), args, log: join(mcpDir(site), `${name}-${id}.log`), exit: join(mcpDir(site), `${name}-${id}.exit`) };
  const child = spawn("/bin/sh", ["-c", '"$0" "$@" > "$RLOCAL_JOB_LOG" 2>&1; echo $? > "$RLOCAL_JOB_EXIT"', RLOCAL, ...args], {
    cwd: site.root,
    detached: true,
    stdio: "ignore",
    env: { ...childEnv(site), ...env, RLOCAL_JOB_LOG: job.log, RLOCAL_JOB_EXIT: job.exit },
  });
  child.unref();
  job.pid = child.pid ?? 0;
  writeFileSync(file, `${JSON.stringify(job, null, 2)}\n`);
  return job;
}

export function startUp(site: Site, options: Options, extra: { volumes?: Record<string, string>; fork?: string; template?: string; size?: string; resume?: string }): JobView {
  const args = toSandboxUpArgs(options, {
    backend: sandboxBackend(),
    idleMinutes: Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120,
    ...(extra.volumes ? { volumes: extra.volumes } : {}),
    ...(extra.fork ? { fork: extra.fork } : {}),
    ...(extra.template ? { template: extra.template } : {}),
    ...(extra.size ? { size: extra.size } : {}),
    ...(process.env.RLOCAL_RAILWAY_PROJECT && process.env.RLOCAL_RAILWAY_ENVIRONMENT ? { project: process.env.RLOCAL_RAILWAY_PROJECT, environment: process.env.RLOCAL_RAILWAY_ENVIRONMENT } : {}),
  });
  // Resume by name (design 5.3) is the sandbox client's: it is told which name, and its output says which of the three cases applied.
  const job = spawnJob(site, `sandbox-up-${extra.fork ?? "base"}`, args, jobPath(site, extra.fork), extra.resume ? { RLOCAL_RESUME: extra.resume } : {});
  psCache.clear();
  mountedCache.clear();
  return { id: job.id, state: "running", startedAt: job.startedAt, elapsedMs: 0, progress: { step: "plan", built: [], buildFailed: [], started: [] }, sandbox: { reused: false, volumes: [], credentials: {}, inside: false, step: "create" } };
}

export function cancelUp(site: Site, fork?: string): boolean {
  const found = readJob(site, fork);
  if (!found || found.file.shared || existsSync(found.file.exit) || !alive(found.file.pid)) return false;
  try {
    process.kill(-found.file.pid, "SIGTERM");
  } catch {
    return false;
  }
  writeFileSync(found.file.exit, "143\n");
  return true;
}

// ---- forks ------------------------------------------------------------------------

const forkJobPath = (site: Site): string => join(mcpDir(site), "sandbox-fork.json");
const forkLogDir = (site: Site): string => join(mcpDir(site), "forks");

/**
 * Decision fork-job-borrows-the-servers-stream: the stream this server already holds to a sandbox (its relay's), lent
 * on a unix socket, by sandbox id. The server notes the socket's path here when it lends and clears it when it stops;
 * the fork job is told of the BASE's one and borrows it for that sandbox only. With none noted the job opens its own
 * stream, as before, and so it does if the socket is gone or refuses (src/connection.ts): nothing here is a fallback.
 */
const lent = new Map<string, string>();
export const noteLent = (sandboxId: string, path: string | undefined): void => void (path ? lent.set(sandboxId, path) : lent.delete(sandboxId));
export const lentFor = (sandboxId: string | undefined): string | undefined => (sandboxId ? lent.get(sandboxId) : undefined);
/** What the fork job is told, in its environment: the lent socket and the one sandbox it is for. Empty when nothing is lent for that sandbox. Pure but for the registry. */
export function forkJobEnv(baseId: string | undefined): Record<string, string> {
  const path = lentFor(baseId);
  return path && baseId ? { RLOCAL_VIA: path, RLOCAL_VIA_SANDBOX: baseId } : {};
}

export function startFork(site: Site, ask: { count?: number; label?: string; labels?: string[]; size?: string }, asked: string[] = ask.labels ?? []): JobFile {
  const args = ["sandbox", "fork", "--target", sandboxBackend(), ...(ask.labels?.length ? ["--labels", ask.labels.join(",")] : ["--count", String(ask.count ?? 1), ...(ask.label ? ["--label", ask.label] : [])]), ...(ask.size ? ["--size", ask.size] : []), "--idle-minutes", String(Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120), "--log-dir", forkLogDir(site)];
  // Only the fork job borrows (the sweep's forks are made by it too); a bring-up opens its own stream.
  const job = spawnJob(site, "sandbox-fork", args, forkJobPath(site), forkJobEnv(record(site)?.id));
  // The names asked for go on the job's own record at once: until the job writes its first progress (it starts a
  // process and evaluates the project first, seconds on a busy machine) nothing else says forks are being made.
  if (asked.length) writeFileSync(forkJobPath(site), `${JSON.stringify({ ...job, labels: asked }, null, 2)}\n`);
  return { ...job, ...(asked.length ? { labels: asked } : {}) };
}

/**
 * The forks that were asked for and that nothing else shows yet: the names the fork job took in the record
 * (`forking`), and the names a fork job that is still running was started with, less every one that is recorded or has
 * progress of its own. Seen in a real thread: the fork tree was drawn with the base alone, and a frame handed a tree
 * with no fork rows asks no more. Pure.
 */
export function askedNotSeen(given: { forking?: string[]; job?: { running: boolean; labels?: string[] }; seen: string[] }): string[] {
  // A name left in the record by a job that died is not a fork being made: both count only while the job runs.
  const wanted = given.job?.running ? [...(given.forking ?? []), ...(given.job.labels ?? [])] : [];
  return [...new Set(wanted)].filter(label => !given.seen.includes(label));
}

/** How one fork is coming along, as the `rlocal sandbox fork` making it last wrote. */
export function readForkProgress(site: Site, label: string): ForkProgress | undefined {
  try {
    return JSON.parse(readFileSync(join(forkLogDir(site), `fork-${label}.json`), "utf8")) as ForkProgress;
  } catch {
    return undefined;
  }
}

/** Every fork a railway_fork has asked for, newest request last. */
export function forkProgress(site: Site): ForkProgress[] {
  let names: string[] = [];
  try {
    names = readdirSync(forkLogDir(site)).filter(name => /^fork-.+\.json$/.test(name));
  } catch {
    return [];
  }
  return names.map(name => readForkProgress(site, name.slice(5, -5))).filter((entry): entry is ForkProgress => entry !== undefined).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** Forks still being made or brought up by a job that is alive. */
export const forksInFlight = (site: Site): ForkProgress[] => forkProgress(site).filter(entry => entry.step !== "ready" && entry.step !== "failed" && alive(entry.pid));

// ---- the last sweep: what was tried in which fork, and how it came out -------------------

const sweepPath = (site: Site): string => join(mcpDir(site), "sweep.json");

export function readSweep(site: Site): Sweep | undefined {
  try {
    return JSON.parse(readFileSync(sweepPath(site), "utf8")) as Sweep;
  } catch {
    return undefined;
  }
}

export function writeSweep(site: Site, sweep: Sweep): void {
  mkdirSync(mcpDir(site), { recursive: true });
  writeFileSync(`${sweepPath(site)}.tmp`, `${JSON.stringify(sweep, null, 2)}\n`);
  renameSync(`${sweepPath(site)}.tmp`, sweepPath(site));
}

export function readForkJob(site: Site): { state: "running" | "succeeded" | "failed"; log: string; elapsedMs: number; file: JobFile } | undefined {
  let file: JobFile;
  try {
    file = JSON.parse(readFileSync(forkJobPath(site), "utf8")) as JobFile;
  } catch {
    return undefined;
  }
  const log = readTail(file.log);
  const done = existsSync(file.exit);
  const exitCode = done ? Number(readFileSync(file.exit, "utf8").trim()) : undefined;
  const state = exitCode === undefined ? (alive(file.pid) ? "running" : "failed") : exitCode === 0 ? "succeeded" : "failed";
  return { state, log, file, elapsedMs: Math.round((done ? statSync(file.exit).mtimeMs : Date.now()) - Date.parse(file.startedAt)) };
}

// ---- what is true inside ------------------------------------------------------------

export function record(site: Site): Saved | undefined {
  return readRecord(site.stateDir, sandboxBackend());
}

/** The sandbox this checkout has on the client's own record, whoever started it (this server, or `rlocal sandbox up` from a shell). Read without evaluating the project. */
export function sandboxOnRecord(stateDir: string): { id: string; name?: string } | undefined {
  const saved = readRecord(stateDir, sandboxBackend());
  return saved?.id ? { id: saved.id, ...(saved.name ? { name: saved.name } : {}) } : undefined;
}

/** True when the recorded sandbox of a checkout has a fork with this label (read without evaluating the project). */
export const hasFork = (stateDir: string, label: string): boolean => Boolean(readRecord(stateDir, sandboxBackend())?.forks?.some(fork => fork.label === label));

/** The sandbox a call is about: the base, or the fork it names. */
export function boxOf(site: Site, fork?: string): Box | undefined {
  const saved = record(site);
  if (!saved?.id) return undefined;
  return pickBox(saved, fork);
}

const psCache = new Map<string, { at: number; rows: Container[]; pending?: Promise<Container[]>; error?: string }>();

/** The sandbox did not answer. That is not "nothing is running": callers say so instead of reporting a stopped slice. */
export class Unreachable extends Error {
  /** The sandbox that did not answer, for the caller that goes on to ask whether its addresses answer either. */
  readonly box: Box;
  readonly detail: string;
  constructor(box: Box, detail: string) {
    super(`Sandbox ${box.id} could not be asked what is running: ${detail || "no answer"}. That is the platform or the connection not answering, not the slice stopping: nothing is known to have stopped, and nothing needs starting again. Call the same tool again in a few seconds.`);
    this.box = box;
    this.detail = detail;
  }
}

const lastLine = (output: string): string => maskUrlPasswords(output.trim().split("\n").filter(line => line.trim()).slice(-2).join(" | ")).slice(0, 300);

/** The containers of one project in a listing made with `PS_COMMAND` (a row per line; only ID, Names, State, Status and Labels are read). Pure. */
export function parsePs(stdout: string, project: string): Container[] {
  const rows: Container[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const row = JSON.parse(line) as { ID: string; Names: string; State: string; Status: string; Labels: string };
      const label = (name: string) => row.Labels.split(",").find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
      if (label("com.docker.compose.project") !== project) continue;
      const health = row.Status.match(/\((healthy|unhealthy|health: starting)\)/)?.[1]?.replace("health: ", "") ?? "";
      const exit = row.Status.match(/Exited \((\d+)\)/)?.[1];
      rows.push({ id: row.ID, service: label("com.docker.compose.service"), name: row.Names, state: row.State, health, exitCode: exit ? Number(exit) : 0, root: label("dev.railway.local.root") });
    } catch {
      // Not a row.
    }
  }
  return rows;
}

/**
 * The containers in a sandbox. One `docker ps` there costs a few seconds, so
 * the answer is kept briefly: a caller that can live with a moment-old answer
 * (the view refreshing itself) gets it at once while a new one is fetched.
 */
/** One exec that answers both questions a result needs: what runs there, and what it has mounted (with the network guard). */
export const LOOK_COMMAND = LOOKS.containers!;
/** The name a sandbox's daemon runs that same command by (`/state` and a check's `/run` with `look`): the daemon owns the text. */
export const LOOK_NAME = "containers";

/** Takes what any exec's output says about the containers and mounts of a sandbox (the look may have shared the exec with another command). */
export function noteLook(site: Site, box: Box, output: string): { rows?: Container[]; mounted?: Mounted } {
  const cached = psCache.get(box.id) ?? { at: 0, rows: [] };
  psCache.set(box.id, cached);
  let rows: Container[] | undefined;
  if (output.includes("__ps_done")) {
    rows = cached.rows = parsePs(output.slice(0, output.lastIndexOf("__ps_done")), site.remoteProject);
    cached.at = Date.now();
    cached.error = undefined;
  }
  const mounted = noteMounted(box, output, site);
  return { ...(rows ? { rows } : {}), ...(mounted ? { mounted } : {}) };
}

/** When a sandbox last answered a look, in ms since the epoch (0: never). */
export const lookedAt = (box: Box): number => psCache.get(box.id)?.at ?? 0;

/** How old a kept look may be before a caller that does not wait for one starts another: while something moves, and while nothing does. */
export const LOOK_AGAIN_MS = 3000;
export const LOOK_AGAIN_RESTING_MS = 30_000;

/**
 * The containers in a sandbox. One exec there costs a couple of seconds whatever it runs, so the same exec also reads
 * the mounts (mountedIn then answers from it), and the answer is kept briefly: a caller that can live with a
 * moment-old answer (the view refreshing itself) gets it at once while a new one is fetched.
 */
export async function containersIn(site: Site, box: Box, options: { fresh?: boolean; strict?: boolean } = {}, restMs = LOOK_AGAIN_MS): Promise<Container[]> {
  if (!connected) return psCache.get(box.id)?.rows ?? [];
  const cached = psCache.get(box.id) ?? { at: 0, rows: [] };
  psCache.set(box.id, cached);
  const fetch = (): Promise<Container[]> =>
    (cached.pending ??= execIn(site.root, box, LOOK_COMMAND, { timeoutMs: 20_000, again: SAFE_TWICE })
      .then(result => {
        // The marker says the command ran to its end in the sandbox; without it, nothing was learned.
        if (result.output.includes("__ps_done")) noteLook(site, box, result.output);
        else cached.error = lastLine(result.output) || `exit ${result.status}`;
        return cached.rows;
      })
      .finally(() => (cached.pending = undefined)));
  const age = Date.now() - cached.at;
  if (options.strict) {
    // An answer that decides something (run a command, report "stopped"): asked now and never guessed. While the
    // sandbox is being asked, the platform is asked whether it still exists when it has not answered lately: a
    // sandbox that is gone is known in half a second, not after the exec gives up.
    const gone = age > 30_000 ? liveIds(box.environment ?? record(site)?.environment, true).then(live => (live && !live.has(box.id) ? true : new Promise<boolean>(() => {}))) : new Promise<boolean>(() => {});
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const answer = await Promise.race([fetch().then(rows => ({ rows })), gone.then(() => ({ rows: undefined }))]);
      if (!answer.rows) throw new Unreachable(box, "the platform no longer lists this sandbox");
      if (!cached.error) return answer.rows;
      // It did not answer: gone, or a dropped connection. The platform says which; only a live sandbox is asked again.
      const live = await liveIds(box.environment ?? record(site)?.environment, true);
      if (live && !live.has(box.id)) break;
    }
    throw new Unreachable(box, cached.error ?? "");
  }
  if (options.fresh && age > 1500) return fetch();
  if (age > restMs) void fetch().catch(() => {});
  return cached.rows;
}

export const forgetContainers = (): void => {
  psCache.clear();
  mountedCache.clear();
};

// ---- what data the services are really on ----------------------------------------------

const mountedCache = new Map<string, { at: number; mounted: Mounted }>();

/** Records what a sandbox reported about its mounts (the answer may have come along with another command). */
export function noteMounted(box: Box, output: string, site: Site): Mounted | undefined {
  const mounted = parseMounted(output, site.remoteProject);
  if (mounted) mountedCache.set(box.id, { at: Date.now(), mounted });
  return mounted;
}

/** What the running containers of a sandbox mount, asked there (kept for a few seconds; a look at the containers reads it in the same exec). Undefined when it could not be asked. */
export async function mountedIn(site: Site, box: Box, maxAgeMs = 15_000): Promise<Mounted | undefined> {
  const cached = mountedCache.get(box.id);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.mounted;
  if (!connected) return undefined;
  const ran = await execIn(site.root, box, LOOK_COMMAND, { timeoutMs: 20_000, again: SAFE_TWICE }).catch(() => undefined);
  return ran ? noteLook(site, box, ran.output).mounted : undefined;
}

/** When the mounts and the guard of a sandbox were last read there (0: never). */
export const mountedAt = (box: Box): number => mountedCache.get(box.id)?.at ?? 0;

/**
 * As of when a sandbox's forked data is, as far as this checkout's record says: from a save (its name, and when it was
 * taken if this checkout saved it or the platform's listing was read), from the base (a fork), or from the environment
 * at the sandbox's creation. Every volume of one sandbox has the same origin.
 */
export function dataOrigin(site: Site, saved: Saved | undefined, fork?: string): { forkedAt?: string; save?: string; savedAt?: string; ofBase?: boolean } {
  if (fork) {
    const made = (saved?.forks ?? []).find(each => each.label === fork || each.id === fork || each.name === fork)?.createdAt;
    return { ofBase: true, ...(made ? { forkedAt: made } : {}) };
  }
  if (saved?.template && !saved.environmentData) {
    const at = readTemplateRecords(site.stateDir, sandboxBackend())[saved.template]?.savedAt ?? templateCache?.list.find(each => each.name === saved.template)?.savedAt;
    return { save: saved.template, ...(at ? { savedAt: at } : {}) };
  }
  return saved?.createdAt ? { forkedAt: saved.createdAt } : {};
}

/** The services of a sandbox that are on forked data, with as of when, from the record alone (no sandbox is asked): for railway_ship's proof line. */
export function forkedDataOf(site: Site, saved: Saved | undefined, fork?: string): Array<{ service: string; forkedAt?: string; save?: string; savedAt?: string; ofBase?: boolean }> {
  const origin = dataOrigin(site, saved, fork);
  return Object.keys(saved?.volumes ?? {}).map(service => ({ service, ...origin }));
}

/** What each stateful service of the slice in a sandbox is really on. */
export function truthOf(site: Site, plan: LocalPlan, saved: Saved | undefined, mounted: Mounted | undefined, fork?: string): DataTruth[] {
  const stateful = plan.services.filter(service => service.volumes.length).map(service => ({ name: service.name, key: service.key }));
  const of = (name: string) => (fork ? `base's ${name} data` : saved?.template && !saved.environmentData ? `the ${name} data saved in template ${saved.template}` : `the environment's ${name} volume`);
  // For the PRODUCTION line: which volume instance each fork was made from, and when. A fork of a sandbox holds a fork of the base's fork.
  const origin = Object.fromEntries(Object.entries(saved?.volumes ?? {}).map(([name, volume]) => [name, { ...(fork || (saved?.template && !saved.environmentData) ? {} : { source: volume.source }), ...dataOrigin(site, saved, fork) }]));
  return dataTruth(stateful, Object.fromEntries(Object.entries(saved?.volumes ?? {}).map(([name, volume]) => [name, { mountPath: volume.mountPath }])), of, mounted).map(entry => (entry.on === "fork" ? { ...entry, ...origin[entry.service] } : entry));
}


/** Runs rlocal inside the sandbox and returns what it printed. */
export async function rlocalIn(site: Site, box: Box, args: string[], timeoutMs = 120_000): Promise<{ status: number; output: string }> {
  await connect();
  return execIn(site.root, box, remoteRlocal(site.slug, args), { timeoutMs });
}

/** How many more times an exec that only reads, or leaves the same state when run twice, is run when the transport gave up (src/sandbox.ts execAgain). */
export const SAFE_TWICE = 2;

export async function shellIn(site: Site, box: Box, command: string, timeoutMs = 60_000, options: { again?: number } = {}): Promise<{ status: number; output: string }> {
  await connect();
  // `again`: ONLY for a script that is safe to run twice (a look, the logs, railway_open's prepare). When the transport
  // gave up, the client cannot tell whether the command ran; such a script is run again. Never a run or an edit.
  return execIn(site.root, box, command, { timeoutMs, ...(options.again ? { again: options.again } : {}) });
}

/**
 * rlocal's own wiring check, run inside the sandbox, and in the same exec what runs there and what it has mounted
 * afterwards. `results` is undefined when nothing of the slice was running (the check was not run).
 */
export async function checkIn(site: Site, box: Box, groups?: string[]): Promise<{ results?: CheckResult[]; rows: Container[]; mounted?: Mounted }> {
  await connect();
  const running = `docker ps -q --filter label=com.docker.compose.project=${site.remoteProject} --filter status=running`;
  const ran = await execIn(site.root, box, `if [ -n "$(${running})" ]; then { ${remoteRlocal(site.slug, ["check", "--json", ...(groups?.length ? ["--groups", groups.join(",")] : [])])}; }; echo "__check_exit:$?"; else echo __check_nothing; fi; ${LOOK_COMMAND}`, { timeoutMs: 180_000, again: SAFE_TWICE });
  const look = noteLook(site, box, ran.output);
  if (!look.rows) throw new Unreachable(box, lastLine(ran.output) || `exit ${ran.status}`);
  if (ran.output.includes("__check_nothing")) return { rows: look.rows, ...(look.mounted ? { mounted: look.mounted } : {}) };
  const own = ran.output.slice(0, ran.output.indexOf("__check_exit:"));
  const start = own.indexOf("[");
  if (start === -1) throw new Error(`rlocal check in the sandbox gave no result (exit ${/__check_exit:(\d+)/.exec(ran.output)?.[1] ?? ran.status}): ${maskUrlPasswords(own.trim()).slice(-400)}`);
  const results = JSON.parse(own.slice(start, own.lastIndexOf("]") + 1)) as CheckResult[];
  return { results: results.map(entry => ({ ...entry, detail: maskUrlPasswords(entry.detail), target: maskUrlPasswords(entry.target) })), rows: look.rows, ...(look.mounted ? { mounted: look.mounted } : {}) };
}

// ---- the last wiring check: what it proved, and what it read ------------------------------------------

/** What railway_check last proved in a sandbox, kept so the same proof is not paid for twice while nothing it reads has changed. */
export interface CheckRecord {
  at: string;
  sandbox: string;
  /** A digest of everything a wiring check reads from the Railway file: variables, references, routes, healthchecks, volumes, the slice. */
  wiring: string;
  /** What each stateful service was on, and the guard, as read in that exec. */
  data: string;
  results: CheckResult[];
}

const checkPath = (site: Site, fork?: string): string => join(mcpDir(site), `check-${fork ?? "base"}.json`);

export function readCheck(site: Site, fork?: string): CheckRecord | undefined {
  try {
    return JSON.parse(readFileSync(checkPath(site, fork), "utf8")) as CheckRecord;
  } catch {
    return undefined;
  }
}

export function writeCheck(site: Site, fork: string | undefined, value: CheckRecord | undefined): void {
  mkdirSync(mcpDir(site), { recursive: true });
  if (!value) return rmSync(checkPath(site, fork), { force: true });
  writeFileSync(checkPath(site, fork), `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

/** The digest of what a wiring check reads from the plan. Pure. */
export function wiringOf(plan: LocalPlan): string {
  const services = plan.services.map(service => ({ key: service.key, image: service.prebuilt ? service.image : "", replicas: service.replicas, healthcheck: service.healthcheck ?? null, publicUrl: service.publicUrl ?? "", env: Object.entries(service.env).map(([name, entry]) => [name, entry.origin, entry.detail ?? "", entry.masked ?? entry.value]).sort(), volumes: service.volumes.map(volume => [volume.volume, volume.hostPath ?? "", volume.mountPath]) }));
  return createHash("sha256").update(JSON.stringify({ services, off: plan.off, routes: plan.router.routes, buckets: plan.buckets.map(bucket => bucket.name) })).digest("hex").slice(0, 16);
}

/** A service's variables as the rlocal inside resolves them. It masks secrets before they leave the sandbox. */
export async function envIn(site: Site, box: Box, service: string): Promise<Array<{ name: string; value: string; origin: string; from?: string; masked: boolean }>> {
  const ran = await rlocalIn(site, box, ["env", service, "--json"], 60_000);
  const start = ran.output.indexOf("{");
  if (ran.status !== 0 || start === -1) throw new Error(`rlocal env ${service} in the sandbox failed: ${maskUrlPasswords(ran.output.trim()).slice(-300)}`);
  const parsed = JSON.parse(ran.output.slice(start, ran.output.lastIndexOf("}") + 1)) as Record<string, { value: string; origin: string; detail?: string; masked?: string }>;
  // `--json` without --show-values has already replaced each secret's value by its masked form.
  return Object.entries(parsed).map(([name, entry]) => ({ name, value: entry.value, origin: entry.origin, ...(entry.detail ? { from: entry.detail } : {}), masked: entry.origin === "generated" || entry.origin === "override" || /•|\*{3,}|…/.test(entry.value) }));
}

// ---- the sandbox's own account of itself: its state feed, read over its public address ---------------

/**
 * The state document the rlocal inside a sandbox publishes through its router (src/state-feed.ts: rewritten at once on
 * an event or an up, and every 10 s at rest; nothing here assumes a period, only that two writes differ in `updatedAt`). An HTTPS GET from this machine: no exec session. Undefined when it could not be read.
 */
export async function feedOf(box: Box | undefined, timeoutMs = 4000): Promise<FeedDocument | undefined> {
  const domain = (box?.domains.canvas ?? Object.values(box?.domains ?? {})[0] ?? "").split("@")[0];
  if (!domain) return undefined;
  try {
    const answer = await fetch(`https://${domain}${FEED_PATH}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!answer.ok) return undefined;
    const doc = (await answer.json()) as FeedDocument;
    return doc?.kind === "rlocal.state" ? doc : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The whole state document (log lines, build output), which the sandbox does not serve publicly: read from its file
 * in the sandbox, in one exec. No token is read or carried. Undefined when it could not be read.
 */
export async function fullFeedOf(site: Site, box: Box): Promise<FeedDocument | undefined> {
  const ran = await execIn(site.root, box, `cat /work/${site.slug}/.railway/local/${FULL_FEED_FILE} 2>/dev/null`, { timeoutMs: 20_000, again: SAFE_TWICE }).catch(() => undefined);
  return ran ? parseFeed(ran.output) : undefined;
}

/** A state document out of text that should hold one. Pure. */
export function parseFeed(text: string): FeedDocument | undefined {
  try {
    const doc = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as FeedDocument;
    return doc?.kind === "rlocal.state" ? doc : undefined;
  } catch {
    return undefined;
  }
}

/** A service the feed says will not come up by waiting: its build failed, or its container crashed. */
export interface FeedFailure {
  service: string;
  why: string;
  lines: string[];
}

/** What a feed document says has failed in the `up` that began at or after `since`. Pure. */
export function feedFailures(doc: FeedDocument | undefined, since: number): FeedFailure[] {
  if (!doc || !doc.upStartedAt || Date.parse(doc.upStartedAt) < since - 5000) return [];
  const failures: FeedFailure[] = [];
  for (const service of doc.services) {
    if (service.build?.state === "failed") failures.push({ service: service.name, why: `build failed${service.build.error ? `: ${service.build.error}` : ""}`, lines: (service.build.lastLines ?? []).slice(-14) });
    else if (service.state === "crashed") failures.push({ service: service.name, why: `crashed${service.detail ? ` (${service.detail})` : ""}`, lines: (service.lastLines ?? []).slice(-14) });
  }
  return failures;
}

/** The failures the public feed showed, each with the reason and last lines the full document has for it. Pure. */
export function withLines(seen: FeedFailure[], whole: FeedFailure[]): FeedFailure[] {
  return seen.map(failure => whole.find(entry => entry.service === failure.service) ?? failure);
}

// ---- waiting: for the thing awaited, and no longer ---------------------------------------------------

/** What a result would be premature without. */
export interface Pending {
  kind: "up" | "forks" | "sweep";
  what: string;
}

/** Sweeps running in this server, by state directory: status waits for one, and reads its rows as they land. */
const sweeping = new Map<string, Promise<unknown>>();
export function noteSweep<T>(site: Site, work: Promise<T>): Promise<T> {
  sweeping.set(site.stateDir, work);
  const clear = () => void (sweeping.get(site.stateDir) === work && sweeping.delete(site.stateDir));
  work.then(clear, clear);
  return work;
}

/**
 * A sweep from the moment it is asked for, by state directory: it takes its forks before any candidate runs (most of
 * its time), and `sweeping` above is only the candidates' part (status waits on that one, and the sweep's own wait for
 * its forks must not wait on itself). The fork tree says a sweep is under way from this, so a view already open draws
 * the forks as they are taken and the verdicts as they land.
 */
const sweepsAsked = new Map<string, { candidates: number; since: string }>();
export async function noteSweepAsked<T>(site: Site, candidates: number, work: () => Promise<T>): Promise<T> {
  const mine = { candidates, since: new Date().toISOString() };
  sweepsAsked.set(site.stateDir, mine);
  try {
    return await work();
  } finally {
    if (sweepsAsked.get(site.stateDir) === mine) sweepsAsked.delete(site.stateDir);
  }
}
export const sweepAsked = (site: Site): { candidates: number; since: string } | undefined => sweepsAsked.get(site.stateDir);

/** What is still in flight for a sandbox (or one fork of it). Reads only this machine's records. */
export function pendingOf(site: Site, fork?: string, options: { forks?: boolean } = {}): Pending[] {
  const pending: Pending[] = [];
  if (readJob(site, fork)?.job.state === "running") pending.push({ kind: "up", what: fork ? `the bring-up of fork ${fork}` : "the bring-up" });
  if (options.forks !== false && !fork) {
    const flying = forksInFlight(site);
    if (flying.length) pending.push({ kind: "forks", what: `${flying.length} fork${flying.length === 1 ? "" : "s"} coming up` });
    if (sweeping.has(site.stateDir)) pending.push({ kind: "sweep", what: "the sweep" });
  }
  return pending;
}

/** Where a wait is, in one line, for a progress notification. Changes only when something moved. */
export function progressLine(site: Site, fork: string | undefined, pending: Pending[]): string {
  const parts: string[] = [];
  for (const entry of pending) {
    if (entry.kind === "up") {
      const job = readJob(site, fork)?.job;
      const inside = job?.sandbox?.inside;
      parts.push(`${entry.what}: ${!job ? "starting" : !inside ? (job.sandbox?.step === "create" ? "reaching the sandbox" : "preparing the sandbox") : `${job.progress.step}${job.progress.built.length ? `, built ${job.progress.built.join(", ")}` : ""}${job.progress.started.length ? `, up ${job.progress.started.join(", ")}` : ""}`}`);
    } else if (entry.kind === "forks") {
      const all = forkProgress(site);
      parts.push(`forks: ${all.filter(fork => fork.step === "ready").length} ready, ${all.filter(fork => fork.step === "failed").length} failed, ${forksInFlight(site).length} coming up`);
    } else parts.push(entry.what);
  }
  return parts.join("; ");
}

/** Resolves when a record under the project's state changes (a job ends, a fork moves on, the follower writes), or after `ms`. */
export function nextChange(site: Site, ms: number): Promise<void> {
  return new Promise(resolve => {
    const watchers: FSWatcher[] = [];
    const done = () => {
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    for (const directory of [site.stateDir, mcpDir(site), forkLogDir(site)]) {
      try {
        watchers.push(watch(directory, done).on("error", () => {}));
      } catch {
        // Not there yet: the timer covers it.
      }
    }
  });
}

/** How long a start may print nothing before a wait on it returns with what is known: after its builds, and during one (a build can be silent for minutes and still end well). */
export const QUIET_AFTER_BUILD_S = 120;
export const QUIET_IN_BUILD_S = 600;
const QUIET_LINE = /nothing from rlocal up in the sandbox for (\d+) s/;

/**
 * When the start is known to have been silent since, from its log. The client writes a "nothing from rlocal up in the
 * sandbox for N s" line a minute while it hears nothing, so the file's age alone never grows. Its N is NOT taken as
 * the silence: the client counts from the last output it received, and it was seen live to write "for 301 s" straight
 * after the start's own "built" and "Start" lines (which then cost a waiting status an early return, 120 s into
 * nothing). What the file itself proves is used instead: the FIRST line of the trailing run of such lines was written
 * after the start's last own line, so the start has been silent at least since then: the last write, less the
 * difference between the run's last and first N. With no such line last, the last write. Never overstates. Pure.
 */
export function heardAt(logTail: string, writtenAtMs: number): number {
  const lines = logTail.split("\n").filter(line => line.trim());
  const run: number[] = [];
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const quiet = QUIET_LINE.exec(lines[index]!);
    if (!quiet) break;
    run.unshift(Number(quiet[1]));
  }
  return run.length ? writtenAtMs - Math.max(0, run.at(-1)! - run[0]!) * 1000 : writtenAtMs;
}

/** What the client last said the sandbox answered beside a silent start (its memory, swap and load), when it said so. Pure. */
export function besideOf(logTail: string): string | undefined {
  const last = logTail.split("\n").filter(line => QUIET_LINE.test(line)).at(-1) ?? "";
  const said = /the sandbox answers beside it: (.+)$/.exec(last.trim())?.[1]?.replace(/[;\s]+$/, "");
  return said ? maskUrlPasswords(said).slice(0, 300) : undefined;
}

/** The start's own last lines, without the client's "nothing from … for N s" lines. Pure. */
export const ownLines = (logTail: string, count = 8): string[] => logTail.split("\n").filter(line => line.trim() && !QUIET_LINE.test(line)).slice(-count).map(line => maskUrlPasswords(line.trimEnd()).slice(0, 240));

/**
 * Has the start been silent long enough that the caller should be told now? Silent since its last own line, or since
 * the caller was last told (so one call never sits in silence past the bound, and a call made again waits a whole
 * bound again: it does not return at once on the same silence). Pure.
 */
export function quietStep(given: { heardAt: number; now: number; building: boolean; toldAt?: number }): { quiet: boolean; seconds: number; bound: number } {
  const bound = given.building ? QUIET_IN_BUILD_S : QUIET_AFTER_BUILD_S;
  const since = Math.max(given.heardAt, given.toldAt ?? 0);
  return { quiet: given.now - since >= bound * 1000, seconds: Math.max(0, Math.round((given.now - given.heardAt) / 1000)), bound };
}

/** A start that has gone quiet, as a wait returns it. */
export interface Quiet {
  /** What the sandbox answered beside the silent start, in the client's words (memory, swap, load). */
  beside?: string;
  seconds: number;
  bound: number;
  step: string;
  lines: string[];
}

/**
 * One reading of the feed while a bring-up runs: is what it says has failed NEWS for the caller? A failure is
 * believed when the feed says it twice, in two of its own writes (`seen` carries the first). One that this start has
 * already been told of (`reported`: the same services) is not news: a wait that returned for it once must not return
 * for it again with nothing changed (story S5: three waits of 300, 600 and 120 s came back in 8 s each on one failure
 * `up` was still retrying). A different set of services is news again. Pure.
 */
export function failingStep(seen: { at: string; names: string } | undefined, now: { at: string; names: string } | undefined, reported?: string): { seen: { at: string; names: string } | undefined; report: boolean } {
  if (!now || !now.names) return { seen: undefined, report: false };
  if (now.names === reported) return { seen: undefined, report: false };
  if (seen && seen.names === now.names) return { seen, report: seen.at !== now.at };
  return { seen: now, report: false };
}

/** The running start of a sandbox, when it has printed nothing for longer than its bound; undefined otherwise. Reads only this machine's records. */
export function quietOf(site: Site, fork: string | undefined, toldAt?: number): Quiet | undefined {
  const found = readJob(site, fork);
  if (!found || found.job.state !== "running") return undefined;
  let written: number;
  try {
    written = statSync(found.file.log).mtimeMs;
  } catch {
    return undefined;
  }
  const tail = readTail(found.file.log, 32 * 1024);
  const step = found.job.progress.step;
  const said = quietStep({ heardAt: heardAt(tail, written), now: Date.now(), building: step === "build", ...(toldAt === undefined ? {} : { toldAt }) });
  const beside = besideOf(tail);
  return said.quiet ? { seconds: said.seconds, bound: said.bound, step, lines: ownLines(tail), ...(beside ? { beside } : {}) } : undefined;
}

/**
 * Waits until nothing is in flight for a sandbox, or `deadline`. Returns the moment that happens: the records are
 * watched, not polled on a timer. While a bring-up runs inside the sandbox its own feed is read (one GET a second):
 * a build that failed or a container that crashed is reported at once, with its lines, instead of when `up` gives up.
 * A crash is believed when the feed says it twice, in two of its own writes.
 */
export async function settle(site: Site, fork: string | undefined, deadline: number, options: { forks?: boolean; failFast?: boolean; onProgress?: (message: string) => void; reported?: { names?: string }; quiet?: { toldAt?: number } } = {}): Promise<{ pending: Pending[]; failed?: FeedFailure[]; seenAt?: [string, string]; forkFailed?: string[]; quiet?: Quiet; waitedMs: number }> {
  const began = Date.now();
  let seen: { at: string; names: string } | undefined;
  const failedForks = () => (options.forks !== false && !fork ? forkProgress(site).filter(entry => entry.step === "failed").map(entry => entry.label) : []);
  const failedBefore = new Set(failedForks());
  let said = "";
  for (;;) {
    const pending = pendingOf(site, fork, options);
    if (pending.length === 0 || Date.now() >= deadline) return { pending, waitedMs: Date.now() - began };
    // A fork that fails while the others are still coming up is news the agent gets now, not when the last one is up.
    const newlyFailed = failedForks().filter(label => !failedBefore.has(label));
    if (newlyFailed.length) return { pending, forkFailed: newlyFailed, waitedMs: Date.now() - began };
    if (options.onProgress) {
      const now = progressLine(site, fork, pending);
      if (now !== said) options.onProgress((said = now));
    }
    const up = pending.find(entry => entry.kind === "up");
    // The start itself has gone quiet: the caller is told now, with what is known, and can call again to keep waiting.
    const gone = up && options.quiet ? quietOf(site, fork, options.quiet.toldAt) : undefined;
    if (gone) {
      options.quiet!.toldAt = Date.now();
      return { pending, quiet: gone, waitedMs: Date.now() - began };
    }
    const found = up && options.failFast !== false ? readJob(site, fork) : undefined;
    const box = found?.job.sandbox?.inside ? boxOf(site, fork) : undefined;
    if (box && found) {
      const [doc] = await Promise.all([feedOf(box, 2500), nextChange(site, 1000)]);
      const failures = feedFailures(doc, Date.parse(found.job.startedAt));
      const names = failures.map(failure => failure.service).sort().join(",");
      // The feed shows nothing failing: what was told before has ended, so the same failure coming back is news again.
      if (doc && !failures.length && options.reported) options.reported.names = undefined;
      const step = failingStep(seen, doc && failures.length ? { at: doc.updatedAt, names } : undefined, options.reported?.names);
      if (step.report && readJob(site, fork)?.job.state === "running") {
        // The public document says that it failed, not why: the lines are in the full one, read in the sandbox (one exec, only now).
        const whole = feedFailures(await fullFeedOf(site, box), Date.parse(found.job.startedAt));
        if (options.reported) options.reported.names = names;
        return { pending, failed: withLines(failures, whole), seenAt: [step.seen!.at, doc!.updatedAt], waitedMs: Date.now() - began };
      }
      seen = step.seen;
      continue;
    }
    await nextChange(site, Math.min(2000, deadline - Date.now()));
  }
}

// ---- templates: sandboxes saved by name ------------------------------------------------

export interface TemplateView {
  name: string;
  savedAt: string;
  /** "slice api, with its own copy of the data of db", or what the platform knows when this checkout did not save it. */
  what: string;
  /** The record this checkout kept when it saved the template (the slice it was running). */
  record?: TemplateRecord;
  /** Whose it is as far as known: "this" only by this checkout's own record of having saved it; everything else is another checkout's or machine's. */
  whose?: "this" | "other";
  /** The sandbox it was saved from: this checkout's record, else the platform's field when it has one. */
  fromName?: string;
  from?: string;
  /** The branch and commit this checkout was on when it saved it (its own note, kept at save time). */
  branch?: string;
  commit?: string;
  /** This checkout saved that name once, and the save listed now is not that one. */
  replaced?: string;
}

/** What this checkout noted when it saved a name, beside the client's record (which has the sandbox): where the checkout itself was. */
export interface SaveNote {
  branch?: string;
  commit?: string;
  savedAt: string;
}

const notesPath = (stateDir: string): string => join(stateDir, "mcp-saves.json");

export function saveNotes(stateDir: string): Record<string, SaveNote> {
  try {
    return JSON.parse(readFileSync(notesPath(stateDir), "utf8")) as Record<string, SaveNote>;
  } catch {
    return {};
  }
}

export function noteSave(stateDir: string, name: string, note: SaveNote): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(`${notesPath(stateDir)}.tmp`, `${JSON.stringify({ ...saveNotes(stateDir), [name]: note }, null, 2)}\n`);
    renameSync(`${notesPath(stateDir)}.tmp`, notesPath(stateDir));
  } catch {
    // The note is a convenience: the client's own record still says which sandbox.
  }
}

/** A save the platform lists is this checkout's only if it is the one this checkout took: more than this after its own record, it was saved again by someone else. */
const SAME_SAVE_MS = 20 * 60_000;

/**
 * Whose a listed save is, as far as known. This checkout's own record (kept by the client at save time) is the only
 * thing that makes one "this"; the platform's source sandbox, when it gives one, must agree with it. Pure.
 */
export function ownedView(listed: { name: string; createdAt: string; volumeMountPaths: string[]; sourceSandboxId?: string | null; sourceSandboxName?: string | null }, mine: TemplateRecord | undefined, note: SaveNote | undefined): TemplateView {
  const elsewhere = listed.volumeMountPaths.length ? `with its own copy of the data at ${listed.volumeMountPaths.join(", ")}` : "no data volumes";
  const source = { ...(listed.sourceSandboxName ? { fromName: listed.sourceSandboxName } : {}), ...(listed.sourceSandboxId ? { from: listed.sourceSandboxId } : {}) };
  if (!mine || mine.automatic) return { name: listed.name, savedAt: listed.createdAt, what: mine?.automatic ? "an automatic template of built images, nobody's work" : `saved elsewhere, ${elsewhere}`, whose: "other", ...source, ...(mine ? { record: mine } : {}) };
  const otherSource = Boolean(listed.sourceSandboxId) && listed.sourceSandboxId !== mine.from;
  const later = Date.parse(listed.createdAt) - Date.parse(mine.savedAt) > SAME_SAVE_MS;
  if (otherSource || later) {
    return { name: listed.name, savedAt: listed.createdAt, what: `saved elsewhere, ${elsewhere}`, whose: "other", ...source, replaced: `this checkout saved that name at ${mine.savedAt.slice(0, 16).replace("T", " ")} UTC, and the save listed now is ${otherSource ? "from another sandbox" : "a later one"}: not this checkout's` };
  }
  return { name: listed.name, savedAt: listed.createdAt, what: describeTemplate(mine), record: mine, whose: "this", from: mine.from, ...(mine.fromName ? { fromName: mine.fromName } : {}), ...(note?.branch ? { branch: note.branch } : {}), ...(note?.commit ? { commit: note.commit } : {}) };
}

/**
 * The first line of a status when this checkout's sandbox is gone (or it has none) and it has a save of its own: the
 * way back to the person's work, before anything else is listed. "" when it has none. Pure.
 */
/** A capture the platform took of a sandbox's disk when it removed it ("teardown.<sandbox id>"): nobody named it. Pure. */
export const isTeardownCapture = (name: string): boolean => name.startsWith("teardown.");

export function ownSaveLead(list: TemplateView[]): string {
  const mine = ownFirst(list).filter(entry => entry.whose === "this");
  // A save the person named leads (seen in a real thread: the capture of the destroyed sandbox, a minute newer, led instead).
  const own = mine.find(entry => !isTeardownCapture(entry.name));
  const capture = mine.find(entry => isTeardownCapture(entry.name));
  const at = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const disk = (entry: TemplateView): string => entry.fromName ?? entry.from ?? entry.name.slice("teardown.".length);
  if (!own) return capture ? `YOUR WORK IS HELD by the platform as "${capture.name}": not a save anyone named, but the whole disk of this checkout's sandbox ${disk(capture)} as it was when the sandbox was removed, captured at ${at(capture.savedAt)} (code and uncommitted work). Carry on from it with railway_up target="sandbox" resume="${disk(capture)}".` : "";
  const lead = `YOUR WORK WAS SAVED as "${own.name}" at ${own.savedAt.slice(0, 16).replace("T", " ")} UTC from this checkout's sandbox ${own.fromName ?? own.from?.slice(0, 8) ?? "(name not recorded)"}${own.branch ? ` (this checkout was on ${own.branch}${own.commit ? ` at ${own.commit.slice(0, 8)}` : ""})` : ""}: come back to it with railway_up target="sandbox" template="${own.name}". It is this checkout's newest own save; other saves listed below are other checkouts' work, whatever their names or times.`;
  if (!capture) return lead;
  // Whether the two hold the same work is not known from the listing (a capture carries no commit), so which is later is said.
  const same = Boolean(own.from) && (capture.from === own.from || capture.name === `teardown.${own.from}`);
  const later = capture.savedAt.localeCompare(own.savedAt) > 0;
  return `${lead} The platform also holds "${capture.name}": not a save anyone named, but the whole disk of ${same ? "that sandbox" : `this checkout's sandbox ${disk(capture)}`} as it was when the sandbox was removed, captured at ${at(capture.savedAt)}, ${later ? `AFTER the save: it also holds whatever changed there after the save, if anything did (not known from here). railway_up target="sandbox" resume="${disk(capture)}" carries on from it` : "BEFORE the save: the save is the later of the two"}.`;
}

/** Does this checkout's own record hold a save that is not an automatic template? Local: nothing is asked. */
export const hasOwnSaves = (site: Site): boolean => Object.values(readTemplateRecords(site.stateDir, sandboxBackend())).some(entry => !entry.automatic);

/** The sandboxes this checkout made, as far as its own records say: the recorded one, its forks, and the ones its saves were taken from. */
export function madeHere(site: Site): Set<string> {
  const saved = record(site);
  return new Set([saved?.id, ...(saved?.forks ?? []).map(fork => fork.id), ...Object.values(readTemplateRecords(site.stateDir, sandboxBackend())).map(entry => entry.from)].filter((id): id is string => Boolean(id)));
}

/** Is a sandbox named on a call one of this checkout's: made here, or forked from (or the source of) one made here or the caller's own. Pure. */
export function isOurs(facts: { id: string; sourceSandboxId?: string | null }, ours: Set<string>, home: boolean): boolean {
  return home || ours.has(facts.id) || Boolean(facts.sourceSandboxId && ours.has(facts.sourceSandboxId));
}

/** What a status by name says FIRST of a sandbox this checkout did not make. Pure. */
export function notOursLead(name: string): string {
  return `${name} was made from another checkout or machine, not by this one: what follows is that sandbox's own state, given for information. Its work is someone else's; nothing below is yours to act on unless the person asks.`;
}

const within = <T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> => Promise.race([work, new Promise<T>(resolve => setTimeout(() => resolve(otherwise), ms).unref?.())]);

/** The record a save leaves on the disk it was taken of (the client writes it just before the copy, whoever the client was): the sandbox's own word on its last save. */
export interface InsideSave {
  name: string;
  from: string;
  fromName?: string;
  savedAt: string;
}
const INSIDE_SAVE_FILE = "/work/.rlocal-template.json";

/** Pure: the record as the sandbox's file holds it, or undefined. */
export function insideSaveOf(output: string): InsideSave | undefined {
  const start = output.indexOf("{");
  if (start === -1) return undefined;
  try {
    const parsed = JSON.parse(output.slice(start)) as Partial<InsideSave>;
    return typeof parsed.name === "string" && typeof parsed.from === "string" && typeof parsed.savedAt === "string" ? { name: parsed.name, from: parsed.from, savedAt: parsed.savedAt, ...(typeof parsed.fromName === "string" ? { fromName: parsed.fromName } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** Asks one live sandbox of this checkout for the record of its last save. A test hands in another. */
let insideSaveReader = async (site: Site, box: Box): Promise<InsideSave | undefined> => {
  const ran = await execIn(site.root, box, `cat ${INSIDE_SAVE_FILE} 2>/dev/null`, { timeoutMs: 6000, again: SAFE_TWICE }).catch(() => undefined);
  return ran && ran.status === 0 ? insideSaveOf(ran.output) : undefined;
};
export const setInsideSaveReader = (reader: typeof insideSaveReader | undefined): void => void (insideSaveReader = reader ?? insideSaveReader);

/**
 * A save is this checkout's when it was taken of this checkout's sandbox or a fork of it, WHOEVER called save (the
 * agent inside it, another client attached to it: one person using both doors). Known two ways: the platform's source
 * sandbox when it gives one; until it does, the record the save left on the sandbox's own disk, read while the sandbox
 * is alive (same name, taken of one of this checkout's sandboxes, at the listed save's time). Pure.
 */
export function ownedByLineage(view: TemplateView, listed: { name: string; createdAt: string; sourceSandboxId?: string | null; sourceSandboxName?: string | null }, ours: Set<string>, inside: InsideSave[]): TemplateView {
  if (view.whose === "this" || view.record?.automatic) return view;
  const what = view.what.replace(/^saved elsewhere, /, "");
  const { replaced: _replaced, ...rest } = view;
  if (listed.sourceSandboxId) {
    if (!ours.has(listed.sourceSandboxId)) return view;
    return { ...rest, whose: "this", from: listed.sourceSandboxId, ...(listed.sourceSandboxName ? { fromName: listed.sourceSandboxName } : {}), what: `taken of this checkout's sandbox by another caller (the agent inside it, or another client), as the platform's record of its source says; ${what}` };
  }
  const left = inside.find(each => each.name === listed.name && ours.has(each.from) && Math.abs(Date.parse(listed.createdAt) - Date.parse(each.savedAt)) <= SAME_SAVE_MS);
  if (!left) return view;
  return { ...rest, whose: "this", from: left.from, ...(left.fromName ? { fromName: left.fromName } : {}), what: `taken of this checkout's sandbox by another caller (the agent inside it, or another client), as the sandbox's own record of its last save says; ${what}` };
}

/** This checkout's own first, then the others; newest first within each. Pure. */
export function ownFirst(list: TemplateView[]): TemplateView[] {
  const newest = (a: TemplateView, b: TemplateView) => b.savedAt.localeCompare(a.savedAt);
  return [...list.filter(entry => entry.whose === "this").sort(newest), ...list.filter(entry => entry.whose !== "this").sort(newest)];
}

let templateCache: { at: number; key: string; list: TemplateView[]; facts: Array<{ name: string; createdAt: string; volumeMountPaths: string[] }> } | undefined;

/**
 * The environment a call is about when it names no sandbox of this checkout: the one the server is aimed at, else the
 * recorded sandbox's (the record outlives the sandbox), else the one a template here was saved in.
 */
/** The Railway project that environment belongs to, known the same three ways. An exec in a sandbox this checkout did not start needs it. */
export function projectOf(site: Site): string | undefined {
  return process.env.RLOCAL_RAILWAY_PROJECT || record(site)?.project || Object.values(readTemplateRecords(site.stateDir, sandboxBackend()))[0]?.project;
}

export function environmentOf(site: Site): string | undefined {
  return process.env.RLOCAL_RAILWAY_ENVIRONMENT || record(site)?.environment || Object.values(readTemplateRecords(site.stateDir, sandboxBackend()))[0]?.environment;
}

/**
 * The templates a sandbox can be started from. The platform's list (it is the
 * truth: a teammate's are there, a deleted one is not), which costs one request
 * once the server is connected: the connection is begun when the server starts
 * (`warm`), so the first call does not pay for it. `waitMs` only bounds a
 * platform that does not answer; then it is what this checkout saved itself.
 */
export async function templates(site: Site, waitMs = 25_000): Promise<TemplateView[]> {
  if (sandboxBackend() !== "raildev") return [];
  const environment = environmentOf(site);
  const known = readTemplateRecords(site.stateDir, "raildev");
  const notes = saveNotes(site.stateDir);
  // What this checkout saved itself, when the platform cannot be asked: its own by its own record.
  const local = (): TemplateView[] => ownFirst(Object.values(known).filter(entry => !environment || entry.environment === environment).map(entry => ownedView({ name: entry.name, createdAt: entry.savedAt, volumeMountPaths: [] }, entry, notes[entry.name])));
  if (!environment) return local();
  if (templateCache && templateCache.key === `${site.stateDir}|${environment}` && Date.now() - templateCache.at < 10_000) return templateCache.list;
  const asked = (async () => {
    await connect();
    // The list of saves, and beside it the platform's own word on which sandbox each came from (read when it has one; its absence costs nothing).
    const [listed, sources] = await Promise.all([listTemplates(environment), listCaptures(environment).catch(() => [])]);
    const facts = listed.map(entry => {
      const source = sources.find(row => row.key === entry.name);
      return { ...entry, sourceSandboxId: source?.sourceSandboxId, sourceSandboxName: source?.sourceSandboxName };
    });
    const first = facts.map(entry => ownedView(entry, known[entry.name]?.environment === environment ? known[entry.name] : undefined, notes[entry.name]));
    // A save taken of this checkout's sandbox by someone else (the agent inside it): the platform's source says so when it
    // is filled; until then the sandbox's own record of its last save does, asked only when a listed save is still
    // nobody's and a sandbox of this checkout may be alive to answer. Bounded: it adds to an answer, it is not the answer.
    const ours = madeHere(site);
    const unplaced = first.some((view, index) => view.whose !== "this" && !view.record?.automatic && !facts[index]!.sourceSandboxId);
    const saved = record(site);
    const alive = unplaced && saved?.id ? [saved as Box, ...(saved.forks ?? [])].slice(0, 4) : [];
    const inside = alive.length ? (await within(Promise.all(alive.map(box => insideSaveReader(site, box).catch(() => undefined))), 4000, [])).filter((each): each is InsideSave => Boolean(each)) : [];
    const list = ownFirst(first.map((view, index) => ownedByLineage(view, facts[index]!, ours, inside)));
    templateCache = { at: Date.now(), key: `${site.stateDir}|${environment}`, list, facts: listed.map(entry => ({ name: entry.name, createdAt: entry.createdAt, volumeMountPaths: entry.volumeMountPaths })) };
    return list;
  })().catch(() => undefined);
  const answer = await Promise.race([asked, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), waitMs))]);
  return answer ?? local();
}

export const forgetTemplates = (): void => void (templateCache = undefined);

/**
 * The automatic template a first start of this slice is saved as and started from: the name `sandbox up` computes
 * (src/sandbox.ts `autoTemplateName`), from the arguments this server sends it (the ones `startUp` sends, which the
 * client passes on untouched as the slice) and the volumes forked. Undefined where the start names none.
 */
export function automaticOf(site: Site, options: Options, volumes: Record<string, string>, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (sandboxBackend() !== "raildev" || env.RLOCAL_AUTO_TEMPLATE === "off") return undefined;
  const wanted = Object.entries(volumes).filter(([, how]) => how === "fork").map(([name]) => name);
  return autoTemplateName({ evaluated: site.evaluated, plan: { slug: site.slug } } as Parameters<typeof autoTemplateName>[0], toUpArgs({ ...options, instance: undefined } as Options).slice(1), wanted);
}

/**
 * How a first start of this checkout will begin, by the start's OWN rule (src/sandbox.ts `chooseStart`, the function
 * `sandbox up` calls) over the platform's list of templates as it is now: from an automatic template, or from
 * nothing. Undefined when the list could not be read in `waitMs`: then nothing is said of it (the start reads the
 * list itself, a moment later; a template saved or deleted in between is the one way the two can differ).
 */
export async function startChoice(site: Site, options: Options, volumes: Record<string, string>, waitMs = 1500): Promise<Began | undefined> {
  if (sandboxBackend() !== "raildev") return undefined;
  const environment = environmentOf(site);
  if (!environment) return undefined;
  const automatic = automaticOf(site, options, volumes);
  if (!automatic) return { path: "cold" };
  const key = `${site.stateDir}|${environment}`;
  if (!(templateCache && templateCache.key === key && Date.now() - templateCache.at < 10_000)) await templates(site, waitMs);
  if (!(templateCache && templateCache.key === key && Date.now() - templateCache.at < 10_000)) return undefined;
  return chooseStart({ automatic, listed: templateCache.facts, wantsVolumes: Object.values(volumes).some(how => how === "fork"), templateData: false, nearest: nearestWanted() });
}

/** One line per template, for a result the model reads. */
export function templateLines(list: TemplateView[]): string[] {
  const at = (entry: TemplateView) => `${entry.savedAt.slice(0, 16).replace("T", " ")} UTC`;
  return list.map(entry => {
    if (entry.whose === "this") return `  "${entry.name}": saved from THIS checkout's sandbox ${entry.fromName ?? entry.from?.slice(0, 8) ?? "(name not recorded)"} at ${at(entry)}${entry.branch || entry.commit ? `, when this checkout was ${[entry.branch ? `on ${entry.branch}` : "", entry.commit ? `at ${entry.commit.slice(0, 8)}` : ""].filter(Boolean).join(" ")}` : ""} (${entry.what})`;
    if (entry.whose === "other") return `  "${entry.name}": saved from another checkout or machine${entry.fromName || entry.from ? ` (sandbox ${entry.fromName ?? entry.from!.slice(0, 8)})` : ""} at ${at(entry)} (${entry.replaced ?? entry.what.replace(/^saved elsewhere, /, "")})`;
    return `  "${entry.name}" (saved ${at(entry)}: ${entry.what})`;
  });
}

/**
 * What there is to start from instead of from nothing, each save with whose it is: this checkout's own first, and the
 * way back to "my work" names this checkout's newest own save, never the environment's newest. Empty when there is none. Pure.
 */
export function describeSaves(list: TemplateView[]): string {
  if (list.length === 0) return "";
  // A disk the platform captured when a sandbox was removed is nobody's named save: it never stands among the saves,
  // and never ahead of one (seen in a real thread: the capture of a destroyed sandbox, a minute newer, was listed first
  // and offered as "its newest own save").
  const ordered = ownFirst(list);
  const captures = ordered.filter(entry => isTeardownCapture(entry.name));
  const mine = captures.filter(entry => entry.whose === "this");
  const own = ordered.filter(entry => entry.whose === "this" && !isTeardownCapture(entry.name));
  const automatic = ordered.filter(entry => entry.record?.automatic);
  const others = ordered.filter(entry => entry.whose !== "this" && !entry.record?.automatic && !isTeardownCapture(entry.name));
  if (!own.length && !others.length && !captures.length) return "";
  const of = (entry: TemplateView): string => entry.fromName ?? entry.from ?? entry.name.slice("teardown.".length);
  const held = [
    ...(mine.length ? [`Disks the platform captured when THIS checkout's sandboxes were removed (not saves anyone named: each is the whole disk as it was then, code and uncommitted work; newest first${mine.length > 3 ? `, the latest three of ${mine.length}` : ""}):`, ...mine.slice(0, 3).map(entry => `  "${entry.name}"  captured ${entry.savedAt.slice(0, 16).replace("T", " ")} UTC of sandbox ${of(entry)}: railway_up target="sandbox" resume="${of(entry)}" carries on from it`)] : []),
    ...(captures.length > mine.length ? [`${captures.length - mine.length} more such disk${captures.length - mine.length === 1 ? "" : "s"} of other checkouts' sandboxes ${captures.length - mine.length === 1 ? "is" : "are"} held in this environment: not this checkout's work.`] : []),
  ];
  if (!own.length && !others.length) return held.join("\n");
  const how = "already built, on its own fork of the data as it was saved, ready in about a minute instead of a full build";
  return [
    ...(own.length
      ? [`Saved by THIS checkout (railway_save; newest first):`, ...templateLines(own)]
      : ["THIS checkout has saved nothing itself: no save listed below is known to be this checkout's work."]),
    ...(others.length ? [`${own.length ? "Other saves" : "Saves"} in this environment, NOT this checkout's (another checkout's or machine's code and data):`, ...templateLines(others)] : []),
    ...held,
    ...(automatic.length ? [`Automatic templates of built images (nobody's work, not a way back to anything; a start uses them by itself): ${automatic.map(entry => `"${entry.name}"`).join(", ")}.`] : []),
    own.length
      ? `To come back to this checkout's work: railway_up target="sandbox" template="${own[0]!.name}" (its newest own save) starts a new sandbox from it: ${how}. Start without a template when the person wants the environment's data as it is today.${others.length ? " Start from one of the others only when the person names it: it holds someone else's work." : ""}`
      : `If the person asks to pick up their earlier work, none of these is it as far as this checkout knows: say so, and start from one only when the person names it (railway_up target="sandbox" template="<name>": ${how}). Otherwise start without a template.`,
  ].join("\n");
}

// ---- the views' data ------------------------------------------------------------------

const url = (domain: string): string => `https://${domain.split("@")[0]}`;

function sizeText(box: Box | undefined): string | undefined {
  return box?.size ? `${box.size.cpu} vCPU / ${(box.size.memoryMb / 1024).toFixed(1)} GB` : undefined;
}

/** The public addresses of a sandbox's slice: services first as the plan orders them, never the canvas page. */
function previewsOf(plan: LocalPlan, box: Box | undefined): Array<{ name: string; url: string }> {
  if (!box) return [];
  return plan.services.filter(service => box.domains[service.name]).map(service => ({ name: service.name, url: url(box.domains[service.name]!) }));
}

export function sandboxView(site: Site, plan: LocalPlan, saved: Saved | undefined, box: Box | undefined, job: JobView | undefined, label: string): SandboxView {
  const progress = job?.sandbox;
  const running = job?.state === "running";
  const failed = job?.state === "failed";
  const created = Boolean(box?.id) && (!running || Boolean(progress?.id));
  // Between its creation and the start inside it: rlocal itself is sent, and on a new sandbox the code is put in, once.
  const prepared = !running || Boolean(progress?.inside);
  const step = (id: StageStep["id"], labelText: string, done: boolean, active: boolean, note?: string): StageStep => ({ id, label: labelText, state: done ? "done" : failed && active ? "failed" : active ? "active" : "todo", ...(note ? { note } : {}) });
  const steps: StageStep[] = job
    ? [
        step("build", progress?.reused || (box?.id && !progress?.createdIn) ? "Reach sandbox" : "Create sandbox", created, !created, progress?.createdIn ? `ready in ${progress.createdIn}` : undefined),
        step("predeploy", "Prepare sandbox", created && prepared, created && !prepared, undefined),
        step("deploy", "Start slice", job.state === "succeeded", created && prepared, undefined),
      ]
    : [];
  const state: SandboxView["state"] = !box?.id ? (running ? "creating" : "gone") : running ? (!created ? "creating" : !prepared ? "preparing" : "starting") : "running";
  const volumes = label === "base" || !saved ? Object.entries(saved?.volumes ?? {}) : Object.entries(saved.volumes ?? {});
  return {
    workspace: true,
    backend: sandboxBackend(),
    id: box?.id ?? progress?.id ?? "",
    label,
    state,
    ...(box?.region ?? progress?.region ? { region: box?.region ?? progress?.region } : {}),
    ...(sizeText(box) ?? progress?.size ? { size: sizeText(box) ?? progress?.size } : {}),
    steps,
    previews: previewsOf(plan, box),
    ...(box?.id && (box.project ?? saved?.project) && (box.environment ?? saved?.environment) && sandboxBackend() === "raildev" ? { panelUrl: panelUrl((box.project ?? saved!.project)!, (box.environment ?? saved!.environment)!, box.id) } : {}),
    volumes: volumes.map(([name, fork]) => ({ name, mountPath: fork.mountPath, credentials: fork.credentials ?? [] })),
    ...(saved?.template ?? progress?.template ? { template: saved?.template ?? progress?.template } : {}),
    ...(saved?.environmentData ? { environmentData: true as const } : {}),
    idleMinutes: Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120,
    ...(progress?.sizeFallback ? { note: `A ${progress.sizeFallback} sandbox was not available; this one was asked for at ${progress.sizeGot ?? "the small size"}.` } : {}),
  };
}

let liveCache: { at: number; ids: Set<string> } | undefined;
let liveAsking: Promise<Set<string> | undefined> | undefined;
async function liveIds(environment: string | undefined, fresh = false, kept = false): Promise<Set<string> | undefined> {
  if (!connected || !environment || sandboxBackend() !== "raildev") return undefined;
  if (liveCache && Date.now() - liveCache.at < (fresh ? 1500 : 8000)) return liveCache.ids;
  // A view that does not wait: the list it has, and a new one asked for beside it (the next call has that).
  const had = kept ? liveCache?.ids : undefined;
  liveAsking ??= liveSandboxes(environment)
    .then(list => {
      liveCache = { at: Date.now(), ids: new Set(list.map(sandbox => sandbox.id)) };
      return liveCache.ids;
    })
    .catch(() => liveCache?.ids)
    .finally(() => (liveAsking = undefined));
  return had ?? liveAsking;
}

/**
 * True when the platform says the recorded sandbox no longer exists (it removed itself after its idle time, or was deleted
 * elsewhere). False when it is there, when there is none recorded, and when the platform could not be asked.
 */
export async function isGone(site: Site, waitMs = 20_000): Promise<boolean> {
  const saved = record(site);
  if (!saved?.id || sandboxBackend() !== "raildev") return false;
  await Promise.race([connect().catch(() => {}), new Promise(resolve => setTimeout(resolve, waitMs))]);
  const live = await liveIds(saved.environment);
  return live !== undefined && !live.has(saved.id);
}

/** The base sandbox and its forks, each with its state, its address and what sets it apart. */
export async function forkTree(site: Site, plan: LocalPlan, saved: Saved, kept = false): Promise<ForkTree> {
  const live = await liveIds(saved.environment, false, kept);
  const firstUrl = (box: Box): string | undefined => previewsOf(plan, box)[0]?.url;
  const panel = (id: string): string | undefined => (saved.project && saved.environment && sandboxBackend() === "raildev" ? panelUrl(saved.project, saved.environment, id) : undefined);
  const baseJob = readJob(site);
  const base: ForkView = {
    label: "base",
    id: saved.id,
    state: live && !live.has(saved.id) ? "gone" : baseJob?.job.state === "running" ? "starting" : baseJob?.job.state === "failed" ? "failed" : "ready",
    detail: Object.keys(saved.volumes ?? {}).length ? `data: ${Object.keys(saved.volumes!).map(name => `${name} forked from the environment`).join(", ")}` : "the sandbox the forks were taken from",
    ...(firstUrl(saved) ? { url: firstUrl(saved) } : {}),
    previews: previewsOf(plan, saved),
    ...(panel(saved.id) ? { panelUrl: panel(saved.id) } : {}),
    ...(saved.createdAt ? { createdAt: saved.createdAt } : {}),
    ...(sizeText(saved) ? { size: sizeText(saved) } : {}),
    differs: [],
  };
  const asked = new Map(forkProgress(site).map(entry => [entry.label, entry]));
  const sweep = readSweep(site);
  const ran = new Map((sweep?.rows ?? []).map(row => [row.sandbox, row]));
  const recorded = saved.forks ?? [];
  const forks: ForkView[] = recorded.map(fork => {
    // The last railway_up into this fork, or the bring-up the fork job itself is doing there.
    const found = readJob(site, fork.label);
    const created = Object.keys(fork.domains).length > 0;
    const gone = Boolean(live && created && !live.has(fork.id));
    const state = gone
      ? { state: "gone" as const, detail: "deleted" }
      : !found
        ? // Made by `rlocal sandbox fork` outside this server: nothing here followed its bring-up, so only its existence is known.
          { state: "ready" as const, detail: "running" }
        : found.job.state === "running" && !found.job.sandbox?.inside
          ? { state: "starting" as const, detail: created ? "preparing the fork" : "booting from the copy" }
          : (read => (found.job.state === "failed" && found.job.progress.error ? { ...read, state: "failed" as const, detail: found.job.progress.error } : read))(forkState({ created: true, log: readTail(found.file.log), ...(found.job.state === "running" ? {} : { exitCode: found.job.exitCode ?? (found.job.state === "failed" ? 1 : 0) }) }));
    // How its code stands against the base's is each one's own repository's to say: the server adds that line (codeAgainstBase).
    const differs = [
      ...Object.keys(saved.volumes ?? {}).map(name => `${name}: its own fork of base's data, diverging since the fork`),
    ];
    const result = ran.get(fork.id)?.result;
    return {
      label: fork.label,
      id: fork.id,
      state: state.state,
      detail: state.detail,
      ...(created && firstUrl(fork) ? { url: firstUrl(fork) } : {}),
      previews: created ? previewsOf(plan, fork) : [],
      ...(created && panel(fork.id) ? { panelUrl: panel(fork.id) } : {}),
      ...(fork.createdAt ? { createdAt: fork.createdAt } : {}),
      ...(sizeText(fork) ? { size: sizeText(fork) } : {}),
      differs,
      ...(result ? { result } : {}),
      ...(fork.kept ? { kept: true } : {}),
    };
  });
  // Asked for and not made yet: every request is with the platform, which takes one copy of a sandbox at a time.
  // One that was never made says why, for half an hour, so a failure is not simply an absence.
  for (const entry of asked.values()) {
    if (recorded.some(fork => fork.label === entry.label || fork.id === entry.id) || entry.id) continue;
    const waiting = entry.step === "queued" && alive(entry.pid);
    if (!waiting && Date.now() - Date.parse(entry.endedAt ?? entry.requestedAt) > 30 * 60_000) continue;
    forks.push({ label: entry.label, id: "", state: waiting ? "forking" : "failed", detail: waiting ? (entry.busy ? "queued: the platform copies one sandbox at a time" : "taking a copy of the disk and volumes") : (entry.error ?? "the fork job ended before this fork was made"), previews: [], differs: [] });
  }
  // Asked for, and the job has not said anything of it yet (it is starting, or it has only taken the name): a row, so
  // the tree never reads as "no forks" while forks are being made.
  const job = readForkJob(site);
  for (const label of askedNotSeen({ ...(saved.forking ? { forking: saved.forking } : {}), ...(job ? { job: { running: job.state === "running", ...(job.file.labels ? { labels: job.file.labels } : {}) } } : {}), seen: [...recorded.map(fork => fork.label), ...forks.map(fork => fork.label), ...[...asked.values()].map(entry => entry.label)] })) {
    forks.push({ label, id: "", state: "forking", detail: "asked for: the fork job is starting", previews: [], differs: [] });
  }
  // Forks a sweep ran in that were deleted since (railway_down keep): the comparison keeps its rows.
  for (const row of sweep?.rows ?? []) {
    if (recorded.some(fork => fork.id === row.sandbox)) continue;
    forks.push({ label: row.fork, id: row.sandbox, state: "gone", detail: "deleted", previews: [], differs: [], result: row.result });
  }
  // A sweep's rows read in the order the candidates were given; forks outside it follow, by name.
  const order = new Map((sweep?.rows ?? []).map((row, index) => [row.sandbox, index]));
  forks.sort((a, b) => (order.get(a.id) ?? 1e6) - (order.get(b.id) ?? 1e6) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  const running = sweepAsked(site);
  return { base, forks, ...(running ? { running: { what: "sweep" as const, candidates: running.candidates, since: running.since, landed: forks.filter(fork => fork.result?.at && fork.result.at >= running.since).length } } : {}), ...(sweep && forks.some(fork => fork.result) ? { sweep: { at: sweep.at, service: sweep.service, command: sweep.command, ...(sweep.question ? { question: sweep.question } : {}), ...(sweep.measure ? { measure: sweep.measure } : {}), wallMs: sweep.wallMs, sumMs: sweep.sumMs } } : {}) };
}

/** The slice in a recorded `rlocal up` command line (mounts left out: they are the forks, added from the record). */
export function sliceOfArgs(args: string[] | undefined): Slice | undefined {
  if (!args?.length) return undefined;
  const slice: Slice = {};
  const list = (value: string | undefined) => (value ?? "").split(",").map(item => item.trim()).filter(Boolean);
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--only") slice.only = [...(slice.only ?? []), ...list(args[(index += 1)])];
    else if (args[index] === "--without") slice.without = [...(slice.without ?? []), ...list(args[(index += 1)])];
    else if (args[index] === "--attach-private-network") slice.attach = [...(slice.attach ?? []), ...list(args[(index += 1)])];
    else if (args[index] === "--image") {
      const [name, ...rest] = (args[(index += 1)] ?? "").split("=");
      if (name && rest.length) (slice.images ??= {})[name] = rest.join("=");
    } else if (args[index] === "--mount") index += 1;
    else if (args[index] === "--all") return undefined;
  }
  return Object.keys(slice).length ? slice : undefined;
}

export interface SnapshotInput {
  tool: string;
  site: Site;
  slice?: Slice;
  fork?: string;
  checks?: CheckResult[];
  fresh?: boolean;
  /** The answer decides something (an agent reads it): a sandbox that cannot be asked is an error, never "stopped". */
  strict?: boolean;
  /** The fork tree refreshing itself: the mounts are not asked again for a picture that does not show them. */
  light?: boolean;
  withForks?: boolean;
  /**
   * A view that has waited long enough: the answer is made from what this server last read in the sandbox (containers,
   * mounts), and nothing is waited for there. A new look is started beside it, for the next call.
   */
  kept?: boolean;
  /** With `kept`: nothing is in flight (no start, no fork coming up, no sweep), so a new look is started only when the last is LOOK_AGAIN_RESTING_MS old. */
  resting?: boolean;
  /** For a plan: nothing is read from the sandbox. */
  planOnly?: boolean;
  firstRun?: boolean;
  volumes?: Record<string, string>;
}

/**
 * A recorded sandbox the platform said is gone, noted when a start is made over it: the record names it until the
 * start's job has made the new one and written that, and meanwhile a picture of "this checkout's sandbox" must not be
 * the old one's (its id, its addresses, its forks). By state directory; it stops applying when the record's id changes.
 */
const recordGone = new Map<string, string>();
export const noteRecordGone = (site: Site, id: string): void => void recordGone.set(site.stateDir, id);
/** The record, unless the sandbox it names was noted gone. */
export const recordThere = (site: Site): Saved | undefined => {
  const saved = record(site);
  return saved?.id && recordGone.get(site.stateDir) === saved.id ? undefined : saved;
};

/** One look at the sandbox target, as the canvas the views draw. */
export async function snapshot(input: SnapshotInput): Promise<Canvas> {
  const { site } = input;
  const saved = recordThere(site);
  const box = saved?.id ? pickBox(saved, input.fork) : undefined;
  // The slice asked for, else the one this server started it with, else what the sandbox's own record says was last run there.
  const slice = input.slice ?? readTarget(site.stateDir, site.instance)?.slice ?? sliceOfArgs(saved?.upArgs);
  // Each stateful service on a fork reads the fork's directory, as the rlocal inside is told to.
  const mounts = Object.fromEntries(Object.entries(saved?.volumes ?? {}).map(([name, fork]) => [name, fork.mountPath]));
  const planned = Object.fromEntries(Object.entries(input.volumes ?? {}).filter(([, how]) => how === "fork").map(([name]) => [name, `/data/${name}`]));
  const allMounts = { ...planned, ...mounts };
  const plan = planInSandbox(site.evaluated.project, site.root, { ...(box ? { domains: box.domains } : {}), slice: { ...(slice ?? {}), ...(Object.keys(allMounts).length ? { mounts: { ...(slice?.mounts ?? {}), ...allMounts } } : {}) } });
  const found = input.planOnly ? undefined : readJob(site, input.fork);
  const job = found?.job;
  let containers: Container[] | undefined;
  if (!input.planOnly) {
    try {
      containers = box ? await containersIn(site, box, input.kept ? {} : { fresh: input.fresh === true || job?.state !== "running", strict: input.strict === true && job?.state !== "running" }, input.kept && input.resting ? LOOK_AGAIN_RESTING_MS : LOOK_AGAIN_MS) : [];
    } catch (error) {
      // Gone is the platform's own answer and is reported as such; anything else is "could not be asked".
      const live = error instanceof Unreachable ? await liveIds(saved?.environment) : undefined;
      if (!live || !box || live.has(box.id)) throw error;
      containers = [];
    }
  }
  const forks: Record<string, string> = {};
  for (const service of plan.services) for (const volume of service.volumes) if (allMounts[service.name] && volume.hostPath === allMounts[service.name]) forks[volume.volume] = input.fork ? `base's ${service.name} data` : saved?.template && !saved.environmentData ? `the ${service.name} data saved in template ${saved.template}` : `the environment's ${service.name} volume`;
  // What is mounted is asked in the sandbox, not assumed from the record: a service started beside its fork is on an
  // empty volume, and neither the picture nor the DATA line may call that forked data.
  let data: DataTruth[] | undefined;
  let guard: GuardTruth | undefined;
  if (!input.light && box && containers?.some(row => row.state === "running") && job?.state !== "running") {
    const mounted = input.kept ? mountedCache.get(box.id)?.mounted : await mountedIn(site, box);
    guard = mounted?.guard;
    data = truthOf(site, plan, saved, mounted, input.fork);
    for (const entry of data.filter(candidate => candidate.on === "new" || candidate.on === "unmounted")) {
      for (const volume of plan.services.find(service => service.name === entry.service)?.volumes ?? []) delete forks[volume.volume];
    }
  }
  const view = sandboxView(site, plan, saved, box, job, input.fork ?? "base");
  const tree = input.withForks && saved?.id ? await forkTree(site, plan, saved, input.kept === true) : undefined;
  return withData(buildCanvas({
    tool: input.tool,
    plan,
    project: site.evaluated.project,
    cwd: site.root,
    ...(site.instance ? { instance: site.instance } : {}),
    ...(slice ? { slice } : {}),
    ...(containers ? { containers } : {}),
    ...(job ? { job } : {}),
    ...(input.checks ? { checks: input.checks } : {}),
    ...(input.firstRun !== undefined ? { firstRun: input.firstRun } : {}),
    forks,
    sandbox: view,
    ...(tree ? { forkTree: tree } : {}),
    ...(input.fork ? { fork: input.fork } : {}),
  }), data, guard);
}

/** The canvas with what the sandbox said about its data, for the DATA line. */
function withData(canvas: Canvas, data: DataTruth[] | undefined, guard?: GuardTruth): Canvas {
  return data ? Object.assign(canvas, { data, ...(guard ? { guard } : {}) }) : canvas;
}

/**
 * What is KNOWN of a client command this server stopped waiting for (door A, S7 run 1: a save had failed, did not
 * exit, and its timeout was worded as "is being saved"). Read from what it printed so far, never assumed:
 *   failed       it printed a failure line (rlocal's `error …`, or its "Nothing was …" sentence): that line is the outcome;
 *   in-progress  it printed the line that says the platform was asked (`asked`), and no failure after it;
 *   unknown      neither: nothing is claimed, and its last line is given.
 * Pure.
 */
export function readTimedOut(output: string, asked?: RegExp): { state: "failed" | "in-progress" | "unknown"; line: string } {
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const isFailure = (line: string): boolean => /^(error|✖|✗|×)\s/i.test(line) || /\bNothing was (saved|deleted|forked|started|changed)\b|\bwas not (saved|deleted)\b|\bcould not be (saved|deleted)\b/.test(line);
  const failure = lines.findLastIndex(isFailure);
  const request = asked ? lines.findLastIndex(line => asked.test(line)) : -1;
  if (failure >= 0 && failure > request) return { state: "failed", line: lines[failure]!.replace(/^(error|✖|✗|×)\s+/i, "").slice(0, 600) };
  if (request >= 0) return { state: "in-progress", line: lines[request]!.slice(0, 300) };
  return { state: "unknown", line: (lines.at(-1) ?? "").slice(0, 300) };
}

/** The line `rlocal sandbox save` prints when it asks the platform to take the disk. Until the client prints one, a timed-out save is never called in progress. */
export const SAVE_ASKED = /\b(asking|asked) the platform\b[^\n]*\b(save|capture|disk|template)\b/i;

/** The line the client prints when the platform has taken the disk (14a5811). That is not "saved": the copy is held under an unchecked name until the client's check passes (8c7712a). */
export const SAVE_ANSWERED = /\bthe platform has answered: the disk is saved\b/i;
/** True when the last thing the client said of the platform's part is that it answered (no newer asking after it). Pure. */
export function platformAnswered(output: string): boolean {
  const lines = output.split(/\r?\n/);
  return lines.findLastIndex(line => SAVE_ANSWERED.test(line)) > lines.findLastIndex(line => SAVE_ASKED.test(line));
}

/** Runs `rlocal sandbox …` on this machine and waits for it, up to a limit. */
export function runCli(site: Site, args: string[], timeoutMs: number): Promise<{ status: number; output: string; timedOut: boolean }> {
  const refused = backendRefusal();
  if (refused) return Promise.reject(new Error(refused));
  return new Promise(done => {
    const child = spawn(RLOCAL, args, { cwd: site.root, stdio: ["ignore", "pipe", "pipe"], env: childEnv(site), detached: true });
    let output = "";
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    const timer = setTimeout(() => {
      // Left to finish on its own: a destroy that has begun must not be cut short.
      child.unref();
      done({ status: 0, output, timedOut: true });
    }, timeoutMs);
    child.on("error", error => {
      clearTimeout(timer);
      done({ status: 127, output: error.message, timedOut: false });
    });
    child.on("close", code => {
      clearTimeout(timer);
      done({ status: code ?? 1, output, timedOut: false });
    });
  });
}

export function forgetJobs(site: Site): void {
  for (const name of ["sandbox-fork.json", "sweep.json"]) rmSync(join(mcpDir(site), name), { force: true });
  rmSync(forkLogDir(site), { recursive: true, force: true });
}

