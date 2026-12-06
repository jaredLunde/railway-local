// `rlocal alive`: the one session of a sandbox that the platform's idle reaper counts (design 4.6).
//
// A sandbox lives while a durable exec session's process runs, and for its idle timeout after. The daemon is NOT that
// process: it runs detached (its own session, no stdio; measured: such a process outlives the exec that started it and
// is not counted, docs/speed/loop.md "Lifetime"). This process is: it asks the daemon whether there is work in hand
// and exits when there has been none for one linger. The platform then reaps the sandbox at its own pace, runs the
// teardown prepare and captures the disk; the daemon and the services run until that moment.
//
// It decides nothing itself: the rule is the daemon's (`WorkspaceCore.workInHand`, src/workspace-server.ts). The only
// judgement here is what to do when the daemon does not answer.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** In the daemon's state directory: the pid of the sandbox's counted session (`rlocal alive`). */
export const ALIVE_FILE = "alive.pid";

/**
 * Whether `pid` is a process that runs: it exists AND is not a zombie (state Z: exited, waiting for a parent that
 * has not reaped it). `kill(pid, 0)` alone says yes to a zombie, and a zombie session read as running would mean
 * nobody asks for a new one. The state is one read of /proc where there is one, and one `ps` elsewhere.
 */
export function pidRuns(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  try {
    // "pid (comm) S ...": the state is the first field after the last ")" (a command may hold spaces and brackets).
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {}
  const state = (spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();
  // No answer from ps: it exists (kill said so) and nothing says it is a zombie.
  return !state.startsWith("Z");
}

/**
 * What the session's pid file says: the pid, and the sandbox the session runs in (the file's second line; a file
 * written by code before this has only the pid). A pid does not identify a process on a copy of a disk: the sandbox
 * does.
 */
export function readAlive(stateDir: string): { pid: number; sandbox?: string } | undefined {
  try {
    const [pid, sandbox] = readFileSync(join(stateDir, ALIVE_FILE), "utf8").split("\n");
    const number = Number(pid);
    return Number.isInteger(number) && number > 0 ? { pid: number, ...(sandbox !== undefined && sandbox.trim() ? { sandbox: sandbox.trim() } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** The file's content for a session of `sandbox`. */
export const aliveFileText = (pid: number, sandbox: string): string => `${pid}\n${sandbox}\n`;

/** True when the file names a sandbox and it is not `here`: the file came with a copy of the disk, and its pid is another machine's. */
export const aliveCarried = (found: { sandbox?: string } | undefined, here: string): boolean => Boolean(found?.sandbox && here && found.sandbox !== here);

/**
 * Whether the counted session's process is there and runs. Read from the state directory: the relay asks it per
 * reply. A file that names another sandbox says nothing about this one, whatever process has its pid here.
 */
export function aliveRunning(stateDir: string, here: string = process.env.RAILWAY_SANDBOX_ID ?? ""): boolean {
  const found = readAlive(stateDir);
  return Boolean(found) && !aliveCarried(found, here) && pidRuns(found!.pid);
}

/**
 * The title a process of `rlocal up --serve` shows in `ps`. The counted session and the daemon it starts are given
 * the same arguments, so by their command lines alone five lines of `up --serve --durable` could be five daemons or
 * one daemon and four sessions. The title says which, and keeps the arguments (what finds them by `up --serve` still does).
 */
export const serveTitle = (role: "session" | "daemon", args: string[]): string => `rlocal-${role} ${args.join(" ")}`;

/** Which of the two a `ps` command line is, by its title; undefined for a process of older code (no title). */
export const serveRole = (commandLine: string): "session" | "daemon" | undefined => /^\s*rlocal-(session|daemon)\b/.exec(commandLine)?.[1] as "session" | "daemon" | undefined;

/** What the daemon answers on `/alive`. */
export interface AliveAnswer {
  work: string[];
  idleMs: number;
  lingerMs: number;
}

/** Design 4.6: the linger is the smaller of ten minutes and half the sandbox's own idle timeout. */
export const LINGER_MAX_MS = 10 * 60_000;
export const lingerMs = (idleTimeoutMinutes?: number): number => (idleTimeoutMinutes && idleTimeoutMinutes > 0 ? Math.min(LINGER_MAX_MS, (idleTimeoutMinutes * 60_000) / 2) : LINGER_MAX_MS);

/** The idle timeout the sandbox was created with, in minutes: the seed's record beside the workspace (src/sandbox.ts writes it). */
export function seedIdleMinutes(root: string): number | undefined {
  try {
    const value = (JSON.parse(readFileSync(join(dirname(root), ".rlocal", "seed.json"), "utf8")) as { idleTimeoutMinutes?: unknown }).idleTimeoutMinutes;
    return typeof value === "number" && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** What the session remembers between two askings. */
export interface AliveState {
  /** When the daemon last answered, or the session's start. */
  lastAnswerAt: number;
  /** When a daemon was last started by this session. */
  lastStartAt: number;
}

/**
 * One asking's outcome. Pure.
 *  - The daemon answers with work in hand, or with none for less than a linger: stay.
 *  - It answers with none for a linger or more: exit; that is the whole purpose.
 *  - It does not answer: it is starting, being replaced by newer code, or it crashed. Start it again if none has been
 *    started in the last 30 s; and if it has not answered for a whole linger, exit: a sandbox whose daemon cannot be
 *    had is not held alive for ever by the thing that was waiting for it.
 */
export function aliveDecision(state: AliveState, answer: AliveAnswer | undefined, now: number, fallbackLingerMs: number): { exit?: string; startDaemon?: boolean; state: AliveState } {
  if (answer) {
    const next = { ...state, lastAnswerAt: now };
    if (answer.work.length > 0 || answer.idleMs < answer.lingerMs) return { state: next };
    return { exit: `no work in hand for ${Math.round(answer.idleMs / 1000)} s (the linger is ${Math.round(answer.lingerMs / 1000)} s)`, state: next };
  }
  if (now - state.lastAnswerAt >= fallbackLingerMs) return { exit: `the daemon has not answered for ${Math.round((now - state.lastAnswerAt) / 1000)} s`, state };
  if (now - state.lastStartAt >= 30_000) return { startDaemon: true, state: { ...state, lastStartAt: now } };
  return { state };
}

/**
 * Runs the session until the rule says it ends; resolves with why. `ask` is one `/alive` request (undefined when the
 * daemon does not answer); `startDaemon` starts it detached, and is called once at the start: a daemon of the same
 * code that is already there makes the new one leave by itself.
 */
export async function aliveSession(options: { ask: () => Promise<AliveAnswer | undefined>; startDaemon: () => void; fallbackLingerMs: number; everyMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; stopped?: () => boolean }): Promise<string> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  // Often enough that the exit is within a sixth of a linger of when it was due; never busier than once a second.
  const everyMs = options.everyMs ?? Math.max(1000, Math.min(15_000, Math.round(options.fallbackLingerMs / 6)));
  options.startDaemon();
  let state: AliveState = { lastAnswerAt: now(), lastStartAt: now() };
  for (;;) {
    await sleep(everyMs);
    if (options.stopped?.()) return "another session took its place";
    const decided = aliveDecision(state, await options.ask().catch(() => undefined), now(), options.fallbackLingerMs);
    state = decided.state;
    if (decided.exit) return decided.exit;
    if (decided.startDaemon) options.startDaemon();
  }
}
