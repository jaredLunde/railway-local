import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, watch as fsWatch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REMOTE_TIMING_FILE, mark, timingFile } from "./timing.ts";
import { PER_APPLY_ENV, askServer } from "./apply-client.ts";
import type { Classified } from "./diff.ts";
import { evaluateAsync, findConfigFile } from "./evaluate.ts";
import { projectSlug } from "./graph.ts";
import { Coalescer, affectsStack, classifyPaths, createIgnore, describePaths, diffManifests, manifestDigest, manifestOf, mergeManifest } from "./sync.ts";
import type { Manifest, PathClass, Scope, StatCache } from "./sync.ts";

// Following: the running environment keeps up with the working tree by itself.
//
// `rlocal up` leaves one small detached process per project behind (as the
// state feed's refresher is, src/state-feed.ts). It watches the IaC file and
// the directories the services are built from, and when their content changes
// it runs `rlocal up` again, quietly: that pass builds only what the change
// touches (src/build.ts) and replaces only the containers whose configuration
// or image is now different. `rlocal status` says it is following and what it
// applied last; `rlocal down` stops it.
//
// For a sandbox (`rlocal sandbox up`) the same process runs on this machine,
// where the working tree is, and the stack runs in the sandbox: on a change
// it sends what changed (a tar of the changed files and a list of deletions)
// and runs the apply there, in one `railway sandbox exec`. The sandbox's own
// state feed, served over its HTTPS domain, shows the service rebuilding and
// coming back to whoever is watching.
//
// This file is the API (startFollowing, following, stopFollowing, applyLock)
// and, when run as a script, the follower itself.

export type SandboxTarget = "railway" | "raildev";

export interface FollowOptions {
  /** The project's root: the directory that holds `.railway/`. */
  root: string;
  /** The IaC file, when it is not the default one. */
  file?: string;
  /** The environment the file is evaluated as (default "local"). */
  environment?: string;
  instance?: string;
  maxReplicas?: number;
  /** Follow into a sandbox instead of this machine's Docker: which target, and which fork (label or id) if not the base. */
  sandbox?: { target: SandboxTarget; box?: string };
}

export interface FollowApply {
  at: string;
  ok: boolean;
  /** From the first change of the burst being noticed to the apply being over. */
  ms: number;
  /** What changed in the working tree, in words, and the paths (at most 20). */
  what: string;
  files: string[];
  /** What the apply did, from rlocal's own diff: variables only, a rebuild, a service added. */
  applied?: Classified;
  /** rlocal's one-line summary of the apply. */
  summary?: string;
  /** Why it failed; what was running before is still running. */
  error?: string;
  /** Sandbox only: what was sent, and how long until the sandbox had it. */
  sync?: { sent: number; removed: number; bytes: number; ms: number };
}

export interface FollowStatus {
  v: 1;
  pid: number;
  mode: "local" | "sandbox";
  options: FollowOptions;
  slug: string;
  startedAt: string;
  state: "starting" | "watching" | "applying" | "stopped";
  /** Applies run because of a change, and bursts that turned out to change nothing. */
  applies: number;
  unchanged: number;
  /** Directories watched for changes, relative to the root. */
  watching: string[];
  last?: FollowApply;
  /** When the version now serving was applied by this follower (absent until its first good apply). */
  lastGoodAt?: string;
  stoppedAt?: string;
  stoppedBecause?: string;
}

const STATE = (root: string): string => join(root, ".railway", "local");

/** The name of a follower's files in the state directory: one follower per project and place. */
export function followName(sandbox?: FollowOptions["sandbox"]): string {
  if (!sandbox) return "follow";
  const box = sandbox.box && sandbox.box !== "base" ? `.${sandbox.box.replace(/[^A-Za-z0-9_-]+/g, "-")}` : "";
  return `follow.sandbox-${sandbox.target}${box}`;
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when the process is a follower (and not something that reused the pid). */
function isFollower(pid: number): boolean {
  const ps = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return ps.status === 0 && ps.stdout.includes("watch.ts") && ps.stdout.includes("--follow");
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}

function readStatus(file: string): FollowStatus | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as FollowStatus;
    return parsed.v === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The follower of a project (or of its sandbox), with whether its process is running. */
export function following(stateDir: string, sandbox?: FollowOptions["sandbox"]): (FollowStatus & { alive: boolean }) | undefined {
  const status = readStatus(join(stateDir, `${followName(sandbox)}.json`));
  if (!status) return undefined;
  return { ...status, alive: status.state !== "stopped" && alive(status.pid) };
}

/** The follower of the project `cwd` is in, found without evaluating its IaC file (which may be the thing that is broken). */
export function followingHere(cwd: string, file?: string): (FollowStatus & { alive: boolean }) | undefined {
  const root = projectRoot(cwd, file);
  return root ? following(STATE(root)) : undefined;
}

/** Every follower of the project `cwd` is in, found without evaluating its IaC file. */
export function followersHere(cwd: string, file?: string): Array<FollowStatus & { alive: boolean }> {
  const root = projectRoot(cwd, file);
  return root ? allFollowing(STATE(root)) : [];
}

/** Every follower recorded for a project: this machine's and each sandbox's. */
export function allFollowing(stateDir: string): Array<FollowStatus & { alive: boolean }> {
  let names: string[] = [];
  try {
    names = readdirSync(stateDir).filter(name => /^follow(\.sandbox-[A-Za-z0-9._-]+)?\.json$/.test(name));
  } catch {}
  return names.flatMap(name => {
    const status = readStatus(join(stateDir, name));
    return status ? [{ ...status, alive: status.state !== "stopped" && alive(status.pid) }] : [];
  });
}

/** A follower's output is a log: no colour, whatever the terminal that started it wanted. */
function plainEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _force, ...rest } = env;
  return { ...rest, NO_COLOR: "1" };
}

const sameOptions = (a: FollowOptions, b: FollowOptions): boolean => JSON.stringify([a.root, a.file ?? "", a.environment ?? "local", a.instance ?? "", a.maxReplicas ?? 2, a.sandbox ?? null]) === JSON.stringify([b.root, b.file ?? "", b.environment ?? "local", b.instance ?? "", b.maxReplicas ?? 2, b.sandbox ?? null]);

/** True for a tree that was synced into a sandbox: its source of truth is elsewhere, and whoever synced it applies it. */
export const isSyncedCopy = (root: string): boolean => existsSync(join(root, ".rlocal-sync"));

/**
 * Whether `rlocal up` should leave a follower behind. Not in CI (nobody is
 * editing), not for a synced copy inside a sandbox, not when asked not to.
 */
export function followByDefault(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.RLOCAL_NO_WATCH === "1" || env.RLOCAL_NO_WATCH === "true") return false;
  if (env.CI && env.CI !== "false" && env.CI !== "0") return false;
  return !isSyncedCopy(root);
}

/**
 * Makes sure exactly one follower runs for this project (or for its sandbox):
 * leaves a running one with the same options alone, replaces one with other
 * options, cleans up a dead one. Returns at once; the follower is detached
 * and holds none of the caller's file descriptors. `env` adds to the
 * follower's environment (a raildev token, which is never written anywhere).
 */
export function startFollowing(options: FollowOptions, env: Record<string, string | undefined> = {}): { started: boolean; status: FollowStatus } {
  const root = resolve(options.root);
  const wanted: FollowOptions = { ...options, root };
  const stateDir = STATE(root);
  const name = followName(options.sandbox);
  const file = join(stateDir, `${name}.json`);
  const existing = readStatus(file);
  if (existing && existing.state !== "stopped" && alive(existing.pid) && isFollower(existing.pid)) {
    if (sameOptions(existing.options, wanted)) return { started: false, status: existing };
    stopFollowing(stateDir, options.sandbox);
  }
  mkdirSync(stateDir, { recursive: true });
  const log = openSync(join(stateDir, `${name}.log`), "w", 0o600);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), "--follow", Buffer.from(JSON.stringify(wanted)).toString("base64")], {
    cwd: root,
    detached: true,
    stdio: ["ignore", log, log],
    env: plainEnv({ ...process.env, ...env }),
  });
  child.unref();
  closeSync(log);
  const status: FollowStatus = { v: 1, pid: child.pid ?? 0, mode: options.sandbox ? "sandbox" : "local", options: wanted, slug: "", startedAt: new Date().toISOString(), state: "starting", applies: 0, unchanged: 0, watching: [] };
  // The follower rewrites this once it is watching; until then this says who it is.
  writeAtomic(file, `${JSON.stringify(status, null, 2)}\n`);
  return { started: true, status };
}

/** Stops the follower, waits for it to be gone, and records why. True when one was running. */
export function stopFollowing(stateDir: string, sandbox?: FollowOptions["sandbox"], because = "stopped"): boolean {
  const file = join(stateDir, `${followName(sandbox)}.json`);
  const status = readStatus(file);
  if (!status) return false;
  const running = status.state !== "stopped" && alive(status.pid) && isFollower(status.pid);
  if (running) {
    try {
      process.kill(status.pid, "SIGTERM");
    } catch {}
    const deadline = Date.now() + 3000;
    while (alive(status.pid) && Date.now() < deadline) spawnSync("sleep", ["0.05"]);
    if (alive(status.pid)) {
      try {
        process.kill(status.pid, "SIGKILL");
      } catch {}
    }
  }
  if (status.state !== "stopped") {
    try {
      writeAtomic(file, `${JSON.stringify({ ...(readStatus(file) ?? status), state: "stopped", stoppedAt: new Date().toISOString(), stoppedBecause: because }, null, 2)}\n`);
    } catch {}
  }
  return running;
}

/** Stops every follower of a project. Returns how many were running. */
export function stopAllFollowing(stateDir: string, because = "stopped"): number {
  let stopped = 0;
  for (const status of allFollowing(stateDir)) if (stopFollowing(stateDir, status.options.sandbox, because)) stopped += 1;
  return stopped;
}

const clock = (iso: string): string => new Date(iso).toLocaleTimeString();
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** What an apply did, in a few words. */
export function describeApplied(applied: Classified | undefined): string {
  if (!applied || applied.kind === "none") return "nothing to replace";
  const parts: string[] = [];
  if (applied.added.length) parts.push(`${applied.added.join(", ")} added`);
  if (applied.removed.length) parts.push(`${applied.removed.join(", ")} removed`);
  if (applied.rebuilt.length) parts.push(`${applied.rebuilt.join(", ")} rebuilt`);
  if (applied.restarted.length) parts.push(`${applied.restarted.join(", ")} restarted, no rebuild`);
  return parts.join("; ");
}

/** One or two lines for `rlocal status`: that it is following, and what happened to the last change. */
export function followingLines(status: (FollowStatus & { alive: boolean }) | undefined): string[] {
  if (!status) return [];
  const where = status.mode === "sandbox" ? `the ${status.options.sandbox!.target} sandbox${status.options.sandbox!.box ? ` (${status.options.sandbox!.box})` : ""}` : "this machine";
  if (!status.alive) return [`Not following: ${status.stoppedBecause ?? "the follower is not running"}. rlocal ${status.mode === "sandbox" ? "sandbox " : ""}up starts it again.`];
  const head = `Following ${status.watching.join(", ") || "the project"} into ${where}${status.state === "applying" ? " (applying a change now)" : ""}`;
  const last = status.last;
  if (!last) return [`${head}; no change since ${clock(status.startedAt)}.`];
  if (last.ok) return [`${head}.`, `Last change applied ${clock(last.at)}: ${last.what} -> ${describeApplied(last.applied)} (${secs(last.ms)}).`];
  return [`${head}.`, `Last change FAILED ${clock(last.at)}: ${last.what}: ${(last.error ?? "").split("\n")[0]}`, `Still serving the last good version${status.lastGoodAt ? ` (applied ${clock(status.lastGoodAt)})` : " (from the last rlocal up)"}; fix the file and it is applied again.`];
}

/**
 * For a result that reads the running code (a command, the logs, a check): one
 * paragraph while a saved edit is still on its way in, or failed to apply, so an
 * answer from the old code is not taken for the new. Empty when what is running
 * is what was last saved. `tool` names how to start again by hand ("rlocal up",
 * or the MCP tool's name), which is what not to do while the follower is at work.
 */
export function editInFlight(status: (FollowStatus & { alive: boolean }) | undefined, tool = "rlocal up"): string {
  if (!status?.alive) return "";
  if (status.state === "applying") return `NOT YET THE CODE YOU SAVED: an edit is being applied right now (synced in, what changed is rebuilt and replaced). What follows comes from the version that was running before it. Do not call ${tool} for this: ask for status until it says "Last change applied", then ask again.`;
  if (status.last && !status.last.ok) return `NOT THE CODE YOU SAVED: the last edit FAILED to apply (${status.last.what}: ${(status.last.error ?? "").split("\n")[0]}). What follows comes from the last good version. Fix the file and save; it is applied by itself.`;
  return "";
}

// ---- one apply at a time ---------------------------------------------------------

/**
 * Two applies of one project must not run at once (a person's `rlocal up` and
 * the follower's, when both notice the same edit): the second waits for the
 * first, then finds little or nothing left to do. Returns the release. With
 * no project here there is nothing to lock.
 */
export async function applyLock(cwd: string, file?: string, name = "apply"): Promise<() => void> {
  const root = projectRoot(cwd, file);
  if (!root) return () => {};
  const lock = join(STATE(root), `${name}.lock`);
  const deadline = Date.now() + 30 * 60_000;
  for (;;) {
    try {
      mkdirSync(dirname(lock), { recursive: true });
      const fd = openSync(lock, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      break;
    } catch {
      let holder = 0;
      try {
        holder = Number(readFileSync(lock, "utf8")) || 0;
      } catch {}
      // Whoever held it is gone (or it is ours from an earlier pass): take it over.
      if (!alive(holder) || holder === process.pid || Date.now() > deadline) rmSync(lock, { force: true });
      else await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    }
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener("exit", release);
    try {
      if (Number(readFileSync(lock, "utf8")) === process.pid) rmSync(lock, { force: true });
    } catch {}
  };
  process.once("exit", release);
  return release;
}

/** What `rlocal up --reapply` exits with when there is nothing running to re-apply to: the follower stops. */
export const NOT_RUNNING_EXIT = 75;

export class NotRunning extends Error {
  constructor(project: string) {
    super(`${project} is not running here any more: not applying the change. rlocal up starts it (and following) again.`);
  }
}

const APPLIED_MARK = "@applied ";

/** The line a quiet apply prints for its follower: what the apply did, as data. */
export const appliedLine = (applied: Classified): string => `${APPLIED_MARK}${JSON.stringify(applied)}`;

const FAILED_MARK = "@failed";

/** The line a quiet apply prints the moment it has failed and said why: what follows it is housekeeping. */
export const failedLine = (): string => FAILED_MARK;

/** True once a quiet apply's output says it failed (its reasons are printed before the mark). */
export const wentWrong = (output: string): boolean => new RegExp(`(^|\\n)\\s*${FAILED_MARK}\\s*\\n`).test(output);

/** True once a quiet apply's output says the change is live: its `@applied` line and the summary line after it are both in. */
export function wentLive(output: string): boolean {
  const at = output.indexOf(APPLIED_MARK);
  return at >= 0 && /(live in |nothing to replace)[^\n]*\n/.test(output.slice(at));
}

function parseApplied(output: string): Classified | undefined {
  const line = output.split("\n").reverse().find(text => text.trimStart().startsWith(APPLIED_MARK));
  if (!line) return undefined;
  try {
    return JSON.parse(line.trimStart().slice(APPLIED_MARK.length)) as Classified;
  } catch {
    return undefined;
  }
}

/** The useful end of a failed apply's output: its error, without progress lines that succeeded. */
export function failureOf(output: string): string {
  const lines = output.split("\n").map(line => line.trimEnd()).filter(line => line.trim() && !line.trimStart().startsWith(APPLIED_MARK) && line.trim() !== FAILED_MARK && !/^@exit \d+$/.test(line.trim()) && !/^\s*✓/.test(line));
  const from = lines.findIndex(line => /^(error|Build failed)|✗|Could not evaluate/.test(line.trim()));
  return (from >= 0 ? lines.slice(from) : lines.slice(-8)).slice(0, 14).join("\n").replace(/^error\s+/, "");
}

// ---- the follower ----------------------------------------------------------------

const RLOCAL = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "rlocal");

/**
 * The root of the project `cwd` is in: the directory that holds `.railway/` with the Railway file, or, for a project
 * with no Railway file (linked to an environment, src/link.ts), the nearest directory that rlocal keeps state in.
 * Undefined when there is neither.
 */
export function projectRoot(cwd: string, file?: string): string | undefined {
  try {
    const directory = dirname(findConfigFile(cwd, file));
    return directory.endsWith(".railway") ? dirname(directory) : directory;
  } catch {
    if (file) return undefined;
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".railway", "local"))) return dir;
      if (dirname(dir) === dir) return undefined;
    }
  }
}

/** Which directories a plan's services are built from, relative to the root ("" when the source is not under it as planned). Pure. */
export function contextsOf(root: string, services: Array<{ name: string; build?: { context: string }; fallback?: { build: { context: string } } }>): Record<string, string> {
  const contexts: Record<string, string> = {};
  for (const service of services) {
    const context = service.build?.context ?? service.fallback?.build.context;
    if (!context) continue;
    const inside = relative(root, context);
    // Source that is not under the root as planned here (a repository that is this checkout): anything may be its source.
    contexts[service.name] = inside.startsWith("..") || inside.startsWith(".railway/local") ? "" : inside;
  }
  return contexts;
}

/**
 * Which services a change to `paths` rebuilds, for the router's hold and the per-service generation: the services
 * built from a directory that holds one of the paths; and EVERY service when a path is the project's definition or
 * beside it (`iac`: its directory, or `.` for a definition at the root). A definition can change any service (a
 * variable, a start command, where it is built from), and which is not known until it is evaluated, so none is let
 * through as untouched. Pure.
 */
export function rebuiltBy(paths: string[], scope: { iac: string; contexts: Record<string, string>; all: string[] }): string[] {
  const iac = scope.iac.replace(/\/+$/, "");
  const beside = (path: string, directory: string) => directory === "" || directory === "." || path === directory || path.startsWith(`${directory.replace(/\/+$/, "")}/`);
  if (paths.some(path => beside(path, iac))) return [...new Set([...scope.all, ...Object.keys(scope.contexts)])].sort();
  return Object.entries(scope.contexts).filter(([, directory]) => paths.some(path => beside(path, directory))).map(([name]) => name).sort();
}

/**
 * What the services are made from. With a Railway file: read from it without touching Docker. With none (the
 * project is linked to an environment): from the same plan `rlocal up` runs, which is what says where each
 * service's code is (`--tree`, remembered in the state directory).
 */
async function scopeOf(options: FollowOptions): Promise<{ scope: Scope; slug: string }> {
  let file: string | undefined;
  try {
    file = findConfigFile(options.root, options.file);
  } catch (error) {
    if (options.file || options.sandbox) throw error;
  }
  if (!file) {
    const { load } = await import("./load.ts");
    const loaded = await load({ cwd: options.root, environment: options.environment ?? "local", maxReplicas: options.maxReplicas ?? 2, ...(options.instance ? { instance: options.instance } : {}) });
    return { scope: { iac: ".railway", contexts: contextsOf(loaded.evaluated.root, loaded.plan.services) }, slug: loaded.plan.slug };
  }
  const evaluated = await evaluateAsync(file, { environment: options.environment ?? "local" });
  const { planInSandbox } = await import("./sandbox.ts");
  const plan = planInSandbox(evaluated.project, evaluated.root, { environment: options.environment ?? "local" });
  return { scope: { iac: relative(evaluated.root, dirname(file)) || ".", contexts: contextsOf(evaluated.root, plan.services) }, slug: projectSlug(evaluated.project.name, options.instance) };
}

function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; onText: (text: string) => void; timeoutMs: number }): Promise<{ status: number; output: string }> {
  return new Promise(resolvePromise => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const take = (chunk: Buffer) => {
      output += chunk;
      options.onText(chunk.toString());
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", error => {
      clearTimeout(timer);
      resolvePromise({ status: 127, output: `${output}${error.message}` });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolvePromise({ status: code ?? 1, output });
    });
  });
}

const quote = (arg: string): string => (/^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

async function follow(options: FollowOptions): Promise<void> {
  const root = options.root;
  const stateDir = STATE(root);
  const name = followName(options.sandbox);
  const statusFile = join(stateDir, `${name}.json`);
  const logFile = join(stateDir, `${name}.log`);
  const log = (text: string) => {
    try {
      appendFileSync(logFile, text.endsWith("\n") ? text : `${text}\n`);
    } catch {}
  };

  let { scope, slug } = await scopeOf(options);
  const status: FollowStatus = { v: 1, pid: process.pid, mode: options.sandbox ? "sandbox" : "local", options, slug, startedAt: new Date().toISOString(), state: "watching", applies: 0, unchanged: 0, watching: [] };
  const watched = () => [...new Set([scope.iac, ...Object.values(scope.contexts).map(directory => directory || ".")])].sort();
  const save = () => {
    status.watching = watched();
    try {
      writeAtomic(statusFile, `${JSON.stringify(status, null, 2)}\n`);
    } catch {}
  };
  const mine = () => readStatus(statusFile)?.pid === process.pid;

  let watcher: FSWatcher | undefined;
  let coalescer: Coalescer | undefined;
  let ticker: NodeJS.Timeout | undefined;
  const stop = (because: string, code = 0): never => {
    coalescer?.close();
    watcher?.close();
    clearInterval(ticker);
    // Only the record's owner may close it: a newer follower has its own.
    if (mine() || !existsSync(statusFile)) {
      status.state = "stopped";
      status.stoppedAt = new Date().toISOString();
      status.stoppedBecause = because;
      if (existsSync(stateDir)) save();
    }
    log(`${new Date().toISOString()} stopped: ${because}`);
    process.exit(code);
  };
  process.on("SIGTERM", () => stop("stopped"));
  process.on("SIGINT", () => stop("stopped"));

  // ---- what "the working tree as last applied" means, per place ------------------
  const cache: StatCache = new Map();
  const { PROJECT_EXCLUDES } = options.sandbox ? await import("./sandbox.ts") : { PROJECT_EXCLUDES: [] as string[] };
  // rlocal reads .railway/local.env on this machine, so it counts here even though projects ignore it; it is never sent anywhere.
  const ignoreNow = () => (options.sandbox ? createIgnore(root, { secrets: true, patterns: PROJECT_EXCLUDES }) : createIgnore(root, { keep: [".railway/local.env"] }));
  const scan = (): Manifest => manifestOf(root, ignoreNow(), { cache });
  let baseline: Manifest = options.sandbox ? {} : scan();

  const rescope = async () => {
    try {
      ({ scope, slug } = await scopeOf(options));
    } catch {
      // A file that does not evaluate keeps the scope it had when it last did.
    }
  };

  const began = (paths: PathClass, files: string[]) => {
    status.state = "applying";
    save();
    log(`\n${new Date().toISOString()} ${describePaths(paths)} changed (${files.length} file${files.length === 1 ? "" : "s"})`);
  };
  // `amend`: the apply was already reported (the moment it went live) and this is how its housekeeping ended.
  const finished = (apply: FollowApply, amend = false) => {
    status.state = "watching";
    if (!amend) status.applies += 1;
    status.last = apply;
    if (apply.ok) status.lastGoodAt = apply.at;
    save();
    log(`${apply.at} ${apply.ok ? `applied in ${secs(apply.ms)}: ${describeApplied(apply.applied)}` : `FAILED in ${secs(apply.ms)}; the last good version is still serving`}`);
  };

  // ---- this machine: run `rlocal up` again, quietly --------------------------------
  const applyLocal = async (startedAt: number): Promise<void> => {
    const current = scan();
    const diff = diffManifests(baseline, current);
    const files = [...diff.send, ...diff.remove].sort();
    let paths = classifyPaths(files, scope);
    // Whatever happens next, this content has had its turn: the same bytes are not applied twice.
    baseline = current;
    // Which directories are a service's source may have changed since this follower started (another `rlocal up --tree`):
    // before a change is called nobody's, ask again.
    if (files.length && !affectsStack(paths)) {
      await rescope();
      paths = classifyPaths(files, scope);
    }
    if (files.length === 0 || !affectsStack(paths)) {
      status.unchanged += 1;
      save();
      return;
    }
    began(paths, files);
    const args = ["up", "--reapply", ...(options.file ? ["--file", options.file] : []), ...(options.environment ? ["--environment", options.environment] : []), ...(options.maxReplicas ? ["--max-replicas", String(options.maxReplicas)] : [])];
    // The apply says the moment the change is live (`@applied`, src/cli.ts); what it does after that is housekeeping.
    // The status says "applied" at that moment, not when the process is gone.
    let seen = "";
    let early: FollowApply | undefined;
    const report = (output: string, ok: boolean, code: number): FollowApply => {
      const applied = parseApplied(output);
      const summary = output.split("\n").find(line => /live in |nothing to replace/.test(line))?.replace(/^\s*✓\s*/, "").trim();
      return { at: new Date().toISOString(), ok, ms: Math.round(performance.now() - startedAt), what: describePaths(paths), files: files.slice(0, 20), ...(applied ? { applied } : {}), ...(summary ? { summary } : {}), ...(ok ? {} : { error: failureOf(output) || `rlocal up exited ${code}` }) };
    };
    const onText = (text: string) => {
      log(text);
      if (early) return;
      seen += text;
      if (wentLive(seen)) {
        early = report(seen, true, 0);
        mark("follow:applied", { sinceChangeMs: early.ms });
        finished(early);
      } else if (wentWrong(seen)) {
        early = report(seen, false, 1);
        mark("follow:failed", { sinceChangeMs: early.ms });
        finished(early);
      }
    };
    // The project's apply server, if it has one (src/apply-client.ts); else a fresh `rlocal up --reapply`, which starts one.
    let output = "";
    const served = process.env.RLOCAL_NO_SERVER
      ? undefined
      : await askServer(stateDir, {
          args: args.slice(2),
          instance: options.instance ?? "",
          env: Object.fromEntries(PER_APPLY_ENV.flatMap(name => (process.env[name] ? [[name, process.env[name]!]] : []))),
          onText: text => {
            output += text;
            onText(text);
          },
        });
    const result = served !== undefined ? { status: served, output } : await run(RLOCAL, args, { cwd: root, env: plainEnv({ ...process.env, RLOCAL_INSTANCE: options.instance ?? "", RLOCAL_NO_WATCH: "1" }), onText, timeoutMs: 45 * 60_000 });
    if (result.status === NOT_RUNNING_EXIT) stop("the project was stopped");
    if (paths.iac.length) await rescope();
    if (!early) finished(report(result.output, result.status === 0, result.status));
    else if (early.ok && result.status !== 0) finished({ ...report(result.output, false, result.status), at: early.at }, true);
  };

  // ---- a sandbox: send what changed and apply there, in one exec -------------------
  let failures = 0;
  const applySandbox = async (startedAt: number): Promise<void> => {
    const sandbox = await import("./sandbox.ts");
    const record = sandbox.readRecord(stateDir, options.sandbox!.target);
    if (!record?.id) stop("the sandbox is gone");
    // Once a sandbox has forks, each holds its own version of the tree: edits go where `rlocal sandbox up --box` sends them, not everywhere.
    if (record!.forks?.length) stop("the sandbox was forked: rlocal sandbox up [--box <fork>] sends the working tree where you want it");
    let box: import("./sandbox.ts").Box;
    try {
      box = sandbox.pickBox(record!, options.sandbox!.box);
    } catch {
      return stop("the fork is gone");
    }
    const remote = sandbox.remoteProjectDir(slug);
    const syncFile = join(stateDir, `sandbox${options.sandbox!.target === "raildev" ? ".raildev" : ""}.sync.json`);
    const readSync = (): Record<string, Record<string, { digest: string; files: Manifest }>> => {
      try {
        return JSON.parse(readFileSync(syncFile, "utf8")) as Record<string, Record<string, { digest: string; files: Manifest }>>;
      } catch {
        return {};
      }
    };
    const last = readSync()[box.id]?.[remote];
    if (!last) {
      // Nothing was ever synced there by `sandbox up`: there is nothing to send a difference against.
      log(`${new Date().toISOString()} no record of a sync to ${box.id}; rlocal sandbox up makes one`);
      return;
    }
    const ignored = ignoreNow();
    const current = manifestOf(root, ignored, { cache });
    const ours = (path: string) => !ignored(path);
    const diff = diffManifests(last.files, current, ours);
    const files = [...diff.send, ...diff.remove].sort();
    mark("follow:scanned", { files: files.length, sinceChangeMs: Math.round(performance.now() - startedAt) });
    if (files.length === 0) {
      status.unchanged += 1;
      save();
      return;
    }
    const paths = classifyPaths(files, scope);
    const apply = affectsStack(paths);
    began(paths, files);
    const merged = mergeManifest(last.files, current, ours);
    const digest = manifestDigest(merged);
    let archive: Buffer | undefined;
    if (diff.send.length) {
      const tar = spawnSync("tar", ["-czf", "-", ...(process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []), "-C", root, "--null", "-T", "-"], { input: Buffer.from(diff.send.join("\0")), maxBuffer: 512 * 1024 * 1024, env: { ...process.env, COPYFILE_DISABLE: "1" } });
      if (tar.status !== 0) {
        finished({ at: new Date().toISOString(), ok: false, ms: Math.round(performance.now() - startedAt), what: describePaths(paths), files: files.slice(0, 20), error: `tar failed: ${tar.stderr?.toString().trim()}` });
        return;
      }
      archive = tar.stdout;
    }
    // A small machine builds and starts slowly: the same allowance `sandbox up` gives.
    const scale = box.size && box.size.cpu >= 4 ? 2 : box.size && box.size.cpu >= 2 ? 3 : 6;
    const install = diff.send.includes("package.json") || diff.send.includes("package-lock.json") ? `(cd ${remote} && npm install --no-audit --no-fund --silent); ` : "";
    const script = [
      // Only if the sandbox still holds exactly what was sent last; otherwise nothing is touched.
      `[ "$(cat ${remote}/.rlocal-sync 2>/dev/null)" = "${last.digest}" ] || exit 42`,
      ...(archive ? [`tar -xzf - -C ${remote}`] : []),
      ...(diff.remove.length ? [`rm -f ${diff.remove.map(path => quote(`${remote}/${path}`)).join(" ")}`] : []),
      `printf %s ${digest} > ${remote}/.rlocal-sync`,
      `echo @synced`,
      ...(apply ? [`{ ${install}${sandbox.remoteRlocal(slug, ["up", "--reapply"], { RLOCAL_START_TIMEOUT_SCALE: String(scale), ...(timingFile() ? { RLOCAL_TIMING_FILE: REMOTE_TIMING_FILE } : {}) })}; echo "@exit $?"; }`] : []),
    ].join(" && ");
    let output = "";
    let syncedMs: number | undefined;
    const remember = () => {
      const next = readSync();
      (next[box.id] ??= {})[remote] = { digest, files: merged };
      writeFileSync(syncFile, JSON.stringify(next));
    };
    // What the working tree now changes against its git HEAD, for the panel's Changes tab: beside the apply, not before it.
    const shipped = apply
      ? (async () => {
          try {
            const feed = await import("./state-feed.ts");
            const loaded = sandbox.loadForSandbox({ cwd: root, ...(options.file ? { file: options.file } : {}), ...(options.instance ? { instance: options.instance } : {}), ...(options.environment ? { environment: options.environment } : {}) });
            await feed.shipChanges(loaded as never, options.sandbox!.box ? { box: options.sandbox!.box } : {});
          } catch {}
        })()
      : Promise.resolve();
    mark("follow:exec-start", { sent: diff.send.length, bytes: archive?.length ?? 0, apply, sinceChangeMs: Math.round(performance.now() - startedAt) });
    const syncOf = () => ({ sent: diff.send.length, removed: diff.remove.length, bytes: archive?.length ?? 0, ms: syncedMs ?? Math.round(performance.now() - startedAt) });
    const report = (ok: boolean, code: number): FollowApply => {
      const applied = parseApplied(output);
      const summary = output.split("\n").find(line => /live in |nothing to replace/.test(line))?.replace(/^\s*✓\s*/, "").trim();
      return { at: new Date().toISOString(), ok, ms: Math.round(performance.now() - startedAt), what: describePaths(paths), files: files.slice(0, 20), ...(applied ? { applied } : {}), ...(summary ? { summary } : apply ? {} : { summary: "synced; no service is made from these files" }), ...(ok ? {} : { error: failureOf(output.slice(output.indexOf("@synced") + 7)) || `rlocal up exited ${code} in the sandbox` }), sync: syncOf() };
    };
    let early: FollowApply | undefined;
    const code = await sandbox.execStreaming(root, box, script, archive, text => {
      output += text;
      log(text);
      if (syncedMs === undefined && output.includes("@synced")) {
        syncedMs = Math.round(performance.now() - startedAt);
        mark("follow:synced", { sinceChangeMs: syncedMs });
        // The sandbox has the files whatever the apply then does: record that now.
        remember();
      }
      // The apply says the moment the change is live; the status says "applied" then, not when the exec has closed.
      if (apply && !early && syncedMs !== undefined && wentLive(output)) {
        failures = 0;
        early = report(true, 0);
        mark("follow:applied", { sinceChangeMs: early.ms });
        finished(early);
      } else if (apply && !early && syncedMs !== undefined && wentWrong(output.slice(output.indexOf("@synced")))) {
        failures = 0;
        early = report(false, 1);
        mark("follow:failed", { sinceChangeMs: early.ms });
        finished(early);
      }
    });
    mark("follow:exec-end", { code, sinceChangeMs: Math.round(performance.now() - startedAt) });
    const exit = /@exit (\d+)/.exec(output);
    const applyStatus = apply ? (exit ? Number(exit[1]) : code || 1) : code;
    if (syncedMs === undefined) {
      failures += 1;
      const error = code === 42 ? "the sandbox no longer holds what was last synced to it; rlocal sandbox up syncs the whole tree again" : `could not reach the sandbox (railway sandbox exec exited ${code}): ${failureOf(output)}`;
      finished({ at: new Date().toISOString(), ok: false, ms: Math.round(performance.now() - startedAt), what: describePaths(paths), files: files.slice(0, 20), error });
      if (failures >= 4) stop("the sandbox did not answer four times in a row");
      return;
    }
    failures = 0;
    if (applyStatus === NOT_RUNNING_EXIT) stop("the project was stopped in the sandbox");
    if (paths.iac.length) await rescope();
    if (!early) finished(report(applyStatus === 0, applyStatus));
    else if (early.ok && applyStatus !== 0) finished({ ...report(false, applyStatus), at: early.at }, true);
    // The changes document is not what an edit waits on: it is settled before the next one is looked at, no sooner.
    await shipped;
    mark("follow:changes-shipped", { sinceChangeMs: Math.round(performance.now() - startedAt) });
  };

  if (options.sandbox) await (await import("./sandbox.ts")).useTarget(options.sandbox.target);

  // The first change of a burst starts the clock that the status reports.
  let firstAt: number | undefined;
  coalescer = new Coalescer(
    async () => {
      const startedAt = firstAt ?? performance.now();
      firstAt = undefined;
      mark("follow:burst-settled", { sinceChangeMs: Math.round(performance.now() - startedAt) });
      try {
        if (options.sandbox) {
          // `rlocal sandbox up` syncs into the same sandbox: one at a time, so neither finds the other's half-sent tree.
          const release = await applyLock(root, options.file, "sandbox-apply");
          mark("follow:lock-held", { sinceChangeMs: Math.round(performance.now() - startedAt) });
          try {
            await applySandbox(startedAt);
          } finally {
            release();
          }
        } else await applyLocal(startedAt);
      } catch (error) {
        status.state = "watching";
        save();
        log(`${new Date().toISOString()} ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      }
    },
    // 100 ms of quiet ends a burst: one save is a handful of events within a few milliseconds; a checkout of many files keeps
    // touching and so keeps the burst open (up to the cap).
    { quietMs: Number(process.env.RLOCAL_WATCH_QUIET_MS) || 100, maxWaitMs: 2000 },
  );
  watcher = fsWatch(root, { recursive: true }, (_event, changed) => {
    const path = changed ? String(changed).split("\\").join("/") : "";
    // Cheap rules first; .gitignore and content are looked at once per burst.
    if (path && path !== ".railway/local.env" && (path === ".railway/local" || path.startsWith(".railway/local/") || /(^|\/)(node_modules|\.git)(\/|$)/.test(path))) return;
    if (firstAt === undefined) mark("follow:change-seen");
    firstAt ??= performance.now();
    coalescer!.touch(path || ".");
  });
  watcher.on("error", error => stop(`watching ${root} failed: ${error.message}`, 1));
  save();
  log(`${status.startedAt} following ${watched().join(", ")} into ${options.sandbox ? `the ${options.sandbox.target} sandbox` : "this machine"} (${slug}), pid ${process.pid}`);
  // An edit made between the `up` that started this and now: a sandbox is compared with what it was sent, so it is caught here.
  if (options.sandbox) coalescer.touch(".");
  // What the working tree changes against its HEAD, for whoever reads the sandbox's changes document: sent from here, in
  // the background, so the `rlocal sandbox up` that started this does not wait for it.
  if (options.sandbox) {
    void (async () => {
      try {
        const sandbox = await import("./sandbox.ts");
        const feed = await import("./state-feed.ts");
        const loaded = sandbox.loadForSandbox({ cwd: root, ...(options.file ? { file: options.file } : {}), ...(options.instance ? { instance: options.instance } : {}), ...(options.environment ? { environment: options.environment } : {}) });
        await feed.shipChanges(loaded as never, options.sandbox!.box ? { box: options.sandbox!.box } : {});
        mark("follow:changes-shipped", { atStart: true });
      } catch {}
    })();
  }

  // The follower goes when what it follows is gone, or when another has taken its place.
  let gone = 0;
  let tick = 0;
  ticker = setInterval(() => {
    tick += 1;
    if (!existsSync(stateDir) || !existsSync(root)) stop("the project directory is gone");
    if (!mine()) stop("another follower took over");
    if (status.state === "applying" || tick % 4 !== 0) return;
    if (options.sandbox) {
      void import("./sandbox.ts").then(sandbox => {
        const record = sandbox.readRecord(stateDir, options.sandbox!.target);
        if (!record?.id) stop("the sandbox is gone");
      });
      return;
    }
    const rows = spawnSync("docker", ["ps", "-aq", "--filter", `label=com.docker.compose.project=${slug}`], { encoding: "utf8" });
    gone = rows.status === 0 && rows.stdout.trim() === "" ? gone + 1 : 0;
    if (gone >= 2) stop("the project is no longer running");
  }, 3000);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--follow" && process.argv[3]) {
  const options = JSON.parse(Buffer.from(process.argv[3], "base64").toString()) as FollowOptions;
  follow(options).catch(error => {
    const stateDir = STATE(options.root);
    const file = join(stateDir, `${followName(options.sandbox)}.json`);
    const message = error instanceof Error ? error.message : String(error);
    try {
      const status = readStatus(file);
      if (status && status.pid === process.pid) writeAtomic(file, `${JSON.stringify({ ...status, state: "stopped", stoppedAt: new Date().toISOString(), stoppedBecause: message.split("\n")[0] }, null, 2)}\n`);
    } catch {}
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
