// The sandbox target of the MCP server: the same tools, with the slice running
// in a Railway sandbox instead of on this machine.
//
// The agent stays outside. Its working tree is synced in on every railway_up
// (`rlocal sandbox up`, which sends only what changed); everything else here
// asks the sandbox what is true: the containers there, rlocal's own check,
// logs and variables as the rlocal inside reports them (secrets masked there,
// before they leave the machine).
//
// The plan the views draw is computed on this side (`planInSandbox`): the same
// names, references, volumes and public URLs as the rlocal inside computes,
// without touching this machine's Docker or the project's local state, and
// without ever holding the sandbox's generated secrets.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "../src/check.ts";
import type { Container } from "../src/docker.ts";
import { evaluate, findConfigFile } from "../src/evaluate.ts";
import type { Evaluated } from "../src/evaluate.ts";
import { projectSlug } from "../src/graph.ts";
import type { Loaded, Options } from "../src/load.ts";
import type { LocalPlan, Slice } from "../src/plan.ts";
import { heldToken, listTemplates, liveSandboxes, mintToken, panelUrl } from "../src/raildev.ts";
import { describeTemplate, execIn, pickBox, planInSandbox, readRecord, readTemplateRecords, remoteRlocal, treeDifference, useTarget } from "../src/sandbox.ts";
import type { Box, ForkProgress, Saved, Target, TemplateRecord } from "../src/sandbox.ts";
import { MOUNTED_COMMAND, dataTruth, parseMounted } from "./fanout.ts";
import type { DataTruth, GuardTruth, Mounted, Sweep } from "./fanout.ts";
import { StateDir } from "../src/state.ts";
import { editInFlight, following, followingLines, stopFollowing } from "../src/watch.ts";

/** Stops the follower of a sandbox (the base, or a fork): after this nothing is sent there until the next railway_up. */
export const stopFollower = (site: Site, fork?: string): boolean => (sandboxBackend() === "raildev" ? stopFollowing(site.stateDir, { target: "raildev", ...(fork ? { box: fork } : {}) }, "railway_down") : false);
import { buildCanvas, forkState, maskUrlPasswords, parseSandboxLog, parseUpLog, toSandboxUpArgs } from "./model.ts";
import type { Canvas, ForkTree, ForkView, JobView, SandboxView, StageStep, TargetName } from "./model.ts";

const RLOCAL = join(import.meta.dirname, "..", "bin", "rlocal");

/** Which Railway the sandboxes are made on: production through the logged-in CLI, or the local development environment. */
export const sandboxBackend = (): Target => (process.env.RLOCAL_SANDBOX_TARGET === "raildev" ? "raildev" : "railway");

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

const mcpDir = (site: Site): string => join(site.stateDir, "mcp");

// ---- where a project copy runs -------------------------------------------------

interface TargetFile {
  target: TargetName;
  /** The slice the sandbox was last started with. */
  slice?: Slice;
  volumes?: Record<string, string>;
  /** The saved template the sandbox was started from: one made in its place starts from it again. */
  template?: string;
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
    const backend = sandboxBackend();
    if (backend === "raildev") await mintToken();
    await useTarget(backend);
    connected = true;
  })().catch(error => {
    connecting = undefined;
    throw error;
  });
  return connecting;
}

export const isConnected = (): boolean => connected;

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
  const state: JobView["state"] = exitCode === undefined ? (alive(file.pid) ? "running" : "failed") : exitCode === 0 ? "succeeded" : "failed";
  if (state === "failed") {
    progress.step = "failed";
    progress.error ??= exitCode === undefined ? "the start was interrupted before it finished" : sandbox.inside ? `rlocal up exited ${exitCode} in the sandbox` : `the sandbox could not be prepared (exit ${exitCode})`;
    if (!sandbox.inside && !progress.failLines?.length) progress.failLines = log.trim().split("\n").slice(-8).map(line => maskUrlPasswords(line).slice(0, 240));
  }
  return { file, job: { id: file.id, state, startedAt: file.startedAt, elapsedMs: Math.max(0, Math.round(endedAt - Date.parse(file.startedAt))), progress, sandbox, ...(exitCode === undefined ? {} : { exitCode }) } };
}

/** The environment a child `rlocal sandbox …` runs with: the target, the instance, and the token already in memory so it need not mint its own. */
function childEnv(site: Site): NodeJS.ProcessEnv {
  const token = sandboxBackend() === "raildev" ? heldToken() : undefined;
  return { ...process.env, NO_COLOR: "1", FORCE_COLOR: "", RLOCAL_INSTANCE: site.instance ?? "", RLOCAL_SANDBOX_TARGET: sandboxBackend(), ...(token ? { RLOCAL_RAILDEV_TOKEN: token } : {}) };
}

function spawnJob(site: Site, name: string, args: string[], file: string): JobFile {
  const id = randomBytes(4).toString("hex");
  mkdirSync(mcpDir(site), { recursive: true });
  const job: JobFile = { id, pid: 0, startedAt: new Date().toISOString(), args, log: join(mcpDir(site), `${name}-${id}.log`), exit: join(mcpDir(site), `${name}-${id}.exit`) };
  const child = spawn("/bin/sh", ["-c", '"$0" "$@" > "$RLOCAL_JOB_LOG" 2>&1; echo $? > "$RLOCAL_JOB_EXIT"', RLOCAL, ...args], {
    cwd: site.root,
    detached: true,
    stdio: "ignore",
    env: { ...childEnv(site), RLOCAL_JOB_LOG: job.log, RLOCAL_JOB_EXIT: job.exit },
  });
  child.unref();
  job.pid = child.pid ?? 0;
  writeFileSync(file, `${JSON.stringify(job, null, 2)}\n`);
  return job;
}

export function startUp(site: Site, options: Options, extra: { volumes?: Record<string, string>; fork?: string; template?: string; size?: string }): JobView {
  const args = toSandboxUpArgs(options, {
    backend: sandboxBackend(),
    idleMinutes: Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120,
    ...(extra.volumes ? { volumes: extra.volumes } : {}),
    ...(extra.fork ? { fork: extra.fork } : {}),
    ...(extra.template ? { template: extra.template } : {}),
    ...(extra.size ? { size: extra.size } : {}),
    ...(process.env.RLOCAL_RAILWAY_PROJECT && process.env.RLOCAL_RAILWAY_ENVIRONMENT ? { project: process.env.RLOCAL_RAILWAY_PROJECT, environment: process.env.RLOCAL_RAILWAY_ENVIRONMENT } : {}),
  });
  const job = spawnJob(site, `sandbox-up-${extra.fork ?? "base"}`, args, jobPath(site, extra.fork));
  psCache.clear();
  mountedCache.clear();
  return { id: job.id, state: "running", startedAt: job.startedAt, elapsedMs: 0, progress: { step: "plan", built: [], buildFailed: [], started: [] }, sandbox: { reused: false, volumes: [], credentials: {}, inside: false, step: "create" } };
}

export function cancelUp(site: Site, fork?: string): boolean {
  const found = readJob(site, fork);
  if (found?.job.state !== "running" || found.file.shared) return false;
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

export function startFork(site: Site, ask: { count?: number; label?: string; labels?: string[]; size?: string }): JobFile {
  const args = ["sandbox", "fork", "--target", sandboxBackend(), ...(ask.labels?.length ? ["--labels", ask.labels.join(",")] : ["--count", String(ask.count ?? 1), ...(ask.label ? ["--label", ask.label] : [])]), ...(ask.size ? ["--size", ask.size] : []), "--idle-minutes", String(Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120), "--log-dir", forkLogDir(site)];
  return spawnJob(site, "sandbox-fork", args, forkJobPath(site));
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

/** The sandbox a call is about: the base, or the fork it names. */
export function boxOf(site: Site, fork?: string): Box | undefined {
  const saved = record(site);
  if (!saved?.id) return undefined;
  return pickBox(saved, fork);
}

const psCache = new Map<string, { at: number; rows: Container[]; pending?: Promise<Container[]>; error?: string }>();

/** The sandbox did not answer. That is not "nothing is running": callers say so instead of reporting a stopped slice. */
export class Unreachable extends Error {
  constructor(box: Box, detail: string) {
    super(`Sandbox ${box.id} could not be asked what is running: ${detail || "no answer"}. That is the platform or the connection not answering, not the slice stopping: nothing is known to have stopped, and nothing needs starting again. Call the same tool again in a few seconds.`);
  }
}

const lastLine = (output: string): string => maskUrlPasswords(output.trim().split("\n").filter(line => line.trim()).slice(-2).join(" | ")).slice(0, 300);

function parsePs(stdout: string, project: string): Container[] {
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
export async function containersIn(site: Site, box: Box, options: { fresh?: boolean; strict?: boolean } = {}): Promise<Container[]> {
  if (!connected) return psCache.get(box.id)?.rows ?? [];
  const cached = psCache.get(box.id) ?? { at: 0, rows: [] };
  psCache.set(box.id, cached);
  const fetch = (): Promise<Container[]> =>
    (cached.pending ??= execIn(site.root, box, "docker ps -a --format '{{json .}}' 2>/dev/null; echo __ps_done", { timeoutMs: 20_000 })
      .then(result => {
        // The marker says the command ran to its end in the sandbox; without it, nothing was learned.
        if (result.output.includes("__ps_done")) {
          cached.rows = parsePs(result.output, site.remoteProject);
          cached.at = Date.now();
          cached.error = undefined;
        } else cached.error = lastLine(result.output) || `exit ${result.status}`;
        return cached.rows;
      })
      .finally(() => (cached.pending = undefined)));
  const age = Date.now() - cached.at;
  if (options.strict) {
    // An answer that decides something (run a command, report "stopped"): asked now, once more after a pause, and never guessed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 2500 * attempt));
      const rows = await fetch();
      if (!cached.error) return rows;
    }
    throw new Unreachable(box, cached.error ?? "");
  }
  if (options.fresh && age > 1500) return fetch();
  if (age > 3000) void fetch().catch(() => {});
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

/** What the running containers of a sandbox mount, asked there (kept for a few seconds). Undefined when it could not be asked. */
export async function mountedIn(site: Site, box: Box, maxAgeMs = 15_000): Promise<Mounted | undefined> {
  const cached = mountedCache.get(box.id);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.mounted;
  if (!connected) return undefined;
  const ran = await execIn(site.root, box, MOUNTED_COMMAND, { timeoutMs: 20_000 }).catch(() => undefined);
  return ran ? noteMounted(box, ran.output, site) : undefined;
}

/** What each stateful service of the slice in a sandbox is really on. */
export function truthOf(site: Site, plan: LocalPlan, saved: Saved | undefined, mounted: Mounted | undefined, fork?: string): DataTruth[] {
  const stateful = plan.services.filter(service => service.volumes.length).map(service => ({ name: service.name, key: service.key }));
  const of = (name: string) => (fork ? `base's ${name} data` : saved?.template ? `the ${name} data saved in template ${saved.template}` : `the environment's ${name} volume`);
  // For the PRODUCTION line: which volume instance each fork was made from, and when. A fork of a sandbox holds a fork of the base's fork.
  const origin = Object.fromEntries(Object.entries(saved?.volumes ?? {}).map(([name, volume]) => [name, { ...(fork || saved?.template ? {} : { source: volume.source }), ...(!fork && saved?.createdAt ? { forkedAt: saved.createdAt } : {}) }]));
  return dataTruth(stateful, Object.fromEntries(Object.entries(saved?.volumes ?? {}).map(([name, volume]) => [name, { mountPath: volume.mountPath }])), of, mounted).map(entry => (entry.on === "fork" ? { ...entry, ...origin[entry.service] } : entry));
}

/** Set while an edit saved in the working tree is not yet what runs in the sandbox (see editInFlight in src/watch.ts). Empty otherwise. */
export const staleCodeNote = (site: Site, fork?: string): string => (sandboxBackend() === "raildev" ? editInFlight(following(site.stateDir, { target: "raildev", ...(fork && fork !== "base" ? { box: fork } : {}) }), "railway_up") : "");

/** Runs rlocal inside the sandbox and returns what it printed. */
export async function rlocalIn(site: Site, box: Box, args: string[], timeoutMs = 120_000): Promise<{ status: number; output: string }> {
  await connect();
  return execIn(site.root, box, remoteRlocal(site.slug, args), { timeoutMs });
}

export async function shellIn(site: Site, box: Box, command: string, timeoutMs = 60_000): Promise<{ status: number; output: string }> {
  await connect();
  return execIn(site.root, box, command, { timeoutMs });
}

/** rlocal's own wiring check, run inside the sandbox. */
export async function checkIn(site: Site, box: Box): Promise<CheckResult[]> {
  const ran = await rlocalIn(site, box, ["check", "--json"], 180_000);
  const start = ran.output.indexOf("[");
  if (start === -1) throw new Error(`rlocal check in the sandbox gave no result (exit ${ran.status}): ${maskUrlPasswords(ran.output.trim()).slice(-400)}`);
  const results = JSON.parse(ran.output.slice(start, ran.output.lastIndexOf("]") + 1)) as CheckResult[];
  return results.map(entry => ({ ...entry, detail: maskUrlPasswords(entry.detail), target: maskUrlPasswords(entry.target) }));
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

// ---- templates: sandboxes saved by name ------------------------------------------------

export interface TemplateView {
  name: string;
  savedAt: string;
  /** "slice api, with its own copy of the data of db", or what the platform knows when this checkout did not save it. */
  what: string;
  /** The record this checkout kept when it saved the template (the slice it was running). */
  record?: TemplateRecord;
}

let templateCache: { at: number; key: string; list: TemplateView[] } | undefined;

/** The environment templates live in: the one the server is aimed at, else the recorded sandbox's, else the one a template here was saved in. */
function templateEnvironment(site: Site): string | undefined {
  return process.env.RLOCAL_RAILWAY_ENVIRONMENT || record(site)?.environment || Object.values(readTemplateRecords(site.stateDir, sandboxBackend()))[0]?.environment;
}

/**
 * The templates a sandbox can be started from. The platform's list when it
 * answers within `waitMs` (it is the truth: a teammate's are there, a deleted
 * one is not); else what this checkout saved itself.
 */
export async function templates(site: Site, waitMs = 6000): Promise<TemplateView[]> {
  if (sandboxBackend() !== "raildev") return [];
  const environment = templateEnvironment(site);
  const known = readTemplateRecords(site.stateDir, "raildev");
  const local = (): TemplateView[] => Object.values(known).filter(entry => !environment || entry.environment === environment).map(entry => ({ name: entry.name, savedAt: entry.savedAt, what: describeTemplate(entry), record: entry }));
  if (!environment) return local();
  if (templateCache && templateCache.key === `${site.stateDir}|${environment}` && Date.now() - templateCache.at < 10_000) return templateCache.list;
  const asked = (async () => {
    await connect();
    const listed = await listTemplates(environment);
    const list = listed.map(entry => {
      const mine = known[entry.name]?.environment === environment ? known[entry.name] : undefined;
      return { name: entry.name, savedAt: entry.createdAt, what: mine ? describeTemplate(mine) : entry.volumeMountPaths.length ? `saved elsewhere, with its own copy of the data at ${entry.volumeMountPaths.join(", ")}` : "saved elsewhere, no data volumes", ...(mine ? { record: mine } : {}) };
    });
    templateCache = { at: Date.now(), key: `${site.stateDir}|${environment}`, list };
    return list;
  })().catch(() => undefined);
  const answer = await Promise.race([asked, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), waitMs))]);
  return answer ?? local();
}

export const forgetTemplates = (): void => void (templateCache = undefined);

/** One line per template, for a result the model reads. */
export function templateLines(list: TemplateView[]): string[] {
  return list.map(entry => `  "${entry.name}" (saved ${entry.savedAt.slice(0, 16).replace("T", " ")} UTC: ${entry.what})`);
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
  const synced = !running || Boolean(progress?.synced);
  const step = (id: StageStep["id"], labelText: string, done: boolean, active: boolean, note?: string): StageStep => ({ id, label: labelText, state: done ? "done" : failed && active ? "failed" : active ? "active" : "todo", ...(note ? { note } : {}) });
  const steps: StageStep[] = job
    ? [
        step("build", progress?.reused || (box?.id && !progress?.createdIn) ? "Reach sandbox" : "Create sandbox", created, !created, progress?.createdIn ? `ready in ${progress.createdIn}` : undefined),
        step("predeploy", "Sync working tree", created && synced, created && !synced, progress?.synced),
        step("deploy", "Start slice", job.state === "succeeded", created && synced, undefined),
      ]
    : [];
  const state: SandboxView["state"] = !box?.id ? (running ? "creating" : "gone") : running ? (!created ? "creating" : !synced ? "syncing" : "starting") : "running";
  const volumes = label === "base" || !saved ? Object.entries(saved?.volumes ?? {}) : Object.entries(saved.volumes ?? {});
  return {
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
    ...(progress?.synced ? { synced: progress.synced } : {}),
    ...(box?.id && !running && sandboxBackend() === "raildev" ? (lines => (lines.length ? { following: lines } : {}))(followingLines(following(site.stateDir, { target: "raildev", ...(label !== "base" ? { box: label } : {}) }))) : {}),
    idleMinutes: Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120,
    ...(progress?.sizeFallback ? { note: `A ${progress.sizeFallback} sandbox was not available; this one has the default size.` } : {}),
  };
}

let liveCache: { at: number; ids: Set<string> } | undefined;
async function liveIds(environment: string | undefined): Promise<Set<string> | undefined> {
  if (!connected || !environment || sandboxBackend() !== "raildev") return undefined;
  if (liveCache && Date.now() - liveCache.at < 8000) return liveCache.ids;
  try {
    liveCache = { at: Date.now(), ids: new Set((await liveSandboxes(environment)).map(sandbox => sandbox.id)) };
    return liveCache.ids;
  } catch {
    return liveCache?.ids;
  }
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
export async function forkTree(site: Site, plan: LocalPlan, saved: Saved): Promise<ForkTree> {
  const live = await liveIds(saved.environment);
  const lite = { state: { path: (...parts: string[]) => join(site.stateDir, ...parts), dir: site.stateDir }, plan: { slug: site.slug }, evaluated: site.evaluated } as unknown as Loaded;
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
          ? { state: "starting" as const, detail: created ? "syncing your working tree" : "booting from the copy" }
          : (read => (found.job.state === "failed" && found.job.progress.error ? { ...read, state: "failed" as const, detail: found.job.progress.error } : read))(forkState({ created: true, log: readTail(found.file.log), ...(found.job.state === "running" ? {} : { exitCode: found.job.exitCode ?? (found.job.state === "failed" ? 1 : 0) }) }));
    const changed = treeDifference(lite, saved.id, fork.id);
    const differs = [
      ...(changed === undefined ? [] : changed.length === 0 ? ["same code as base"] : [`${changed.length} file${changed.length === 1 ? "" : "s"} differ from base: ${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", …" : ""}`]),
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
  // Forks a sweep ran in that were deleted since (railway_down keep): the comparison keeps its rows.
  for (const row of sweep?.rows ?? []) {
    if (recorded.some(fork => fork.id === row.sandbox)) continue;
    forks.push({ label: row.fork, id: row.sandbox, state: "gone", detail: "deleted", previews: [], differs: [], result: row.result });
  }
  // A sweep's rows read in the order the candidates were given; forks outside it follow, by name.
  const order = new Map((sweep?.rows ?? []).map((row, index) => [row.sandbox, index]));
  forks.sort((a, b) => (order.get(a.id) ?? 1e6) - (order.get(b.id) ?? 1e6) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  return { base, forks, ...(sweep && forks.some(fork => fork.result) ? { sweep: { at: sweep.at, service: sweep.service, command: sweep.command, ...(sweep.measure ? { measure: sweep.measure } : {}), wallMs: sweep.wallMs, sumMs: sweep.sumMs } } : {}) };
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
  /** For a plan: nothing is read from the sandbox. */
  planOnly?: boolean;
  firstRun?: boolean;
  volumes?: Record<string, string>;
}

/** One look at the sandbox target, as the canvas the views draw. */
export async function snapshot(input: SnapshotInput): Promise<Canvas> {
  const { site } = input;
  const saved = record(site);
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
      containers = box ? await containersIn(site, box, { fresh: input.fresh === true || job?.state !== "running", strict: input.strict === true && job?.state !== "running" }) : [];
    } catch (error) {
      // Gone is the platform's own answer and is reported as such; anything else is "could not be asked".
      const live = error instanceof Unreachable ? await liveIds(saved?.environment) : undefined;
      if (!live || !box || live.has(box.id)) throw error;
      containers = [];
    }
  }
  const forks: Record<string, string> = {};
  for (const service of plan.services) for (const volume of service.volumes) if (allMounts[service.name] && volume.hostPath === allMounts[service.name]) forks[volume.volume] = input.fork ? `base's ${service.name} data` : saved?.template ? `the ${service.name} data saved in template ${saved.template}` : `the environment's ${service.name} volume`;
  // What is mounted is asked in the sandbox, not assumed from the record: a service started beside its fork is on an
  // empty volume, and neither the picture nor the DATA line may call that forked data.
  let data: DataTruth[] | undefined;
  let guard: GuardTruth | undefined;
  if (!input.light && box && containers?.some(row => row.state === "running") && job?.state !== "running") {
    const mounted = await mountedIn(site, box);
    guard = mounted?.guard;
    data = truthOf(site, plan, saved, mounted, input.fork);
    for (const entry of data.filter(candidate => candidate.on === "new" || candidate.on === "unmounted")) {
      for (const volume of plan.services.find(service => service.name === entry.service)?.volumes ?? []) delete forks[volume.volume];
    }
  }
  const view = sandboxView(site, plan, saved, box, job, input.fork ?? "base");
  const tree = input.withForks && saved?.id ? await forkTree(site, plan, saved) : undefined;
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

/** Runs `rlocal sandbox …` on this machine and waits for it, up to a limit. */
export function runCli(site: Site, args: string[], timeoutMs: number): Promise<{ status: number; output: string; timedOut: boolean }> {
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

