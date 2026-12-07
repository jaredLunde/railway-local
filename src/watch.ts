import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mark } from "./timing.ts";
import type { Classified } from "./diff.ts";
import { findConfigFile } from "./evaluate.ts";

// What is left of following (decision workspace-is-the-only-path): the follower itself is deleted. An edit reaches what
// runs through the daemon that `rlocal up` starts (src/workspace-server.ts), which watches the workspace; nothing
// here watches a tree or starts a process any more.
//
// Kept, because other code still needs them:
//   - the record a follower of OLDER code left in a project's state, read so that such a process can be stopped
//     (`stopFollowing`, `stopAllFollowing`) and said in `rlocal status` until it is;
//   - the apply lock (`applyLock`): one apply of a project at a time;
//   - the marks an apply prints for whoever asked for it (`appliedLine`, `failedLine`, `wentLive`, `failureOf`);
//   - which services a set of changed paths rebuilds (`contextsOf`, `rebuiltBy`).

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
