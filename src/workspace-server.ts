import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { lingerMs, pidRuns } from "./alive.ts";
import { LOOKS } from "./docker.ts";
import { withPart } from "./apply-client.ts";
import { mark } from "./timing.ts";
import { refreshChangesSoon } from "./state-feed.ts";
import type { TakeChecked, TakeWritten } from "./teardown.ts";
import { MARK_FILE, lastSettle, recordTurnsAtSave, settleCopy, settledHosts, toolServers, turnsEndedOnSource, turnsInFlight, turnsWithoutServer } from "./hosts.ts";
import type { Host, Settled } from "./hosts.ts";
import { READ_LIMIT, Workspace, applyEdit, insidePath, readFiles, snapshotAsync, workspaceFiles } from "./workspace.ts";
import type { EditOperation, EditResult, SnapshotResult } from "./workspace.ts";

// The workspace core's request side (docs/design/workspace.md, sections 4.2 and 7.2): what the daemon answers on
// `POST /read`, `/edit`, `/search`, `/list` and `/run`, the generation each answer names, builds started by a new
// generation and coalesced on the latest, `applied`, and the flush barrier's second half ("what runs is at least
// what was written before you asked"). The process and its socket are the apply server's (src/cli.ts `serve`); this
// file knows nothing of Docker or Compose: it is handed a `build` and a way to run a command, which is also how its
// tests slow a build down or make one fail.

export interface Where {
  sandbox?: { id: string; name?: string };
  fork?: string;
  branch: string;
  generation: number;
  applied: number;
  /** Set while the newest generation that was built failed to build. */
  failed?: { generation: number; service?: string };
  /**
   * `false` while the sandbox's counted session (`rlocal alive`) is not running: nothing inside can then keep the
   * sandbox, and only a caller outside can start the session. Absent while it runs, and outside a sandbox. Every
   * reply that says where it is from says this, so a caller that reaches the daemon by any route learns it (the
   * relay's reply line says the same beside the reply).
   */
  session?: false;
}

/** What an edit's reply says, in place of a mode, of a service it concerns whose image is not made from this workspace. */
export const NOT_REACHED = "this edit does not reach it: it runs an image that is not built from this workspace, and nothing here rebuilds it";

/** What starting the production set beside the dev servers took: in all, and per service the production image it runs there and whether that image was built for it now. */
export interface Promotion {
  ok: boolean;
  ms: number;
  services: Record<string, { image: string; built: boolean }>;
  /** On failure: which service, and the end of what was printed. */
  service?: string;
  lines?: string[];
  /** A newer edit arrived while the image was built or the set started: nothing was checked, and the check is asked again. */
  superseded?: boolean;
  /**
   * The set was started and this service did not come up healthy on its production image. The set is left up for the
   * check that asked: everything else is still probed (isolation, references, the other services), and the service's
   * own rows say what it answers. The check fails, and the set is taken down when it ends.
   */
  notHealthy?: string;
  /** The set that was started (src/beside.ts): its project, what it shares with the dev servers, where its router listens, what each step took. */
  set?: Record<string, unknown>;
}

/** The production set as a check's record names it: its containers, and the dev project's store containers it shared, by service name. */
export interface ProductionSet {
  containers: string[];
  stores: Record<string, string>;
  images?: Record<string, string>;
}

export interface BuildOutcome {
  ok: boolean;
  /** The build was abandoned at a safe point because a newer generation arrived: neither applied nor failed. */
  superseded?: boolean;
  /** On failure: which service, and the end of what was printed. */
  service?: string;
  lines?: string[];
  /** What the apply printed about each step and service, with its own durations: for whoever asks where the time went. */
  printed?: string[];
  /** After a thaw: the containers whose own health command passed, run by the daemon (src/docker.ts `healthBack`). */
  checked?: string[];
  /**
   * The generation was made live with no build and no apply (dev mode, decision edits-reach-a-dev-server): per
   * service name, how (its dev server's own reload seen, a restart, or served on the next request) and what it took.
   */
  synced?: Record<string, { how: string; confirmed: boolean; said: string; ms: number; printedAfterMs?: number; preDeploy?: string }>;
  /** A sync that could not be done as one (an install failed in a dev container) and was a build after all: why. */
  builtInstead?: string;
}

export { LINGER_MAX_MS, lingerMs } from "./alive.ts";

/** The longest explicit hold (`/keep`). The design bounds it "by the plan's maximum", which nothing in the sandbox knows: four hours until something does. */
export const KEEP_MAX_MINUTES = 240;
/** A command under the host's server holds the sandbox for at most this much of its life (design 4.6: a forgotten `sleep` does not hold one for ever). */
export const HOST_COMMAND_MAX_SEC = 2 * 3600;

export interface ProcessRow {
  pid: number;
  parent: number;
  ageSec: number;
  cpuSec: number;
  command: string;
  /** Exited and waiting to be reaped (state Z): not running, whatever its row says. */
  zombie?: boolean;
}

/** A process that has exited and only waits for its parent to reap it: by ps's state, or by how ps prints its command. */
const isZombie = (row: { command: string; zombie?: boolean }): boolean => row.zombie === true || /<defunct>\s*$/.test(row.command);

/** `[[dd-]hh:]mm:ss[.cc]`, as ps prints elapsed and CPU time, in seconds. */
export function psSeconds(text: string): number {
  const [days, rest] = text.includes("-") ? [Number(text.split("-")[0]), text.split("-")[1]!] : [0, text];
  return rest.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + days * 86_400;
}

/**
 * Every process, read from /proc with no child process (the daemon looks every few seconds, and on a small machine
 * a `ps` every few seconds is not free). Undefined where there is no /proc. `read` and `list` are for the tests.
 */
export function procTable(read: (path: string) => string = path => readFileSync(path, "utf8"), list: () => string[] = () => readdirSync("/proc")): ProcessRow[] | undefined {
  let uptime: number;
  try {
    uptime = Number(read("/proc/uptime").split(" ")[0]);
  } catch {
    return undefined;
  }
  if (!Number.isFinite(uptime)) return undefined;
  const rows: ProcessRow[] = [];
  for (const name of list()) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // "pid (comm) state ppid ... utime stime ... starttime": the command may hold spaces and brackets, so the fields are counted from the last ")".
      const stat = read(`/proc/${name}/stat`);
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const zombie = fields[0] === "Z";
      let command = "";
      try {
        command = read(`/proc/${name}/cmdline`).replace(/\0+$/, "").replaceAll("\0", " ");
      } catch {}
      // A kernel thread or a zombie has no command line: as ps prints them.
      if (!command) command = zombie ? `[${comm}] <defunct>` : `[${comm}]`;
      // Clock ticks are hundredths of a second in /proc on every Linux.
      rows.push({ pid: Number(name), parent: Number(fields[1]), ageSec: Math.max(0, Math.round(uptime - Number(fields[19]) / 100)), cpuSec: Math.round((Number(fields[11]) + Number(fields[12])) / 100), command, ...(zombie ? { zombie: true } : {}) });
    } catch {}
  }
  return rows.length ? rows : undefined;
}

/** Every process: from /proc where there is one, else as `ps` lists them (the same columns on Linux and macOS). */
export function processTable(): ProcessRow[] {
  const direct = procTable();
  if (direct) return direct;
  const listed = spawnSync("ps", ["-axo", "pid=,ppid=,stat=,etime=,time=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return (listed.stdout ?? "").split("\n").flatMap(line => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    return found ? [{ pid: Number(found[1]), parent: Number(found[2]), ageSec: psSeconds(found[4]!), cpuSec: psSeconds(found[5]!), command: found[6]!, ...(found[3]!.startsWith("Z") ? { zombie: true } : {}) }] : [];
  });
}

/** The processes descended from `pid`, itself not included. Pure. */
export function descendants<Row extends { pid: number; parent: number }>(table: Row[], pid: number): Row[] {
  const found: Row[] = [];
  const wanted = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of table) {
      if (wanted.has(row.parent) && !wanted.has(row.pid)) {
        wanted.add(row.pid);
        found.push(row);
        grew = true;
      }
    }
  }
  return found;
}

/** What was seen of each process under the host's server at the last lookings: its CPU time then. */
export type HostSeen = Map<number, Array<{ cpu: number; at: number }>>;
/** A process is working when it has used at least this much CPU within the window: a twentieth of a core, sustained. */
export const HOST_WORKING_CPU_SEC = 2;
export const HOST_WORKING_WINDOW_MS = 60_000;
/** A process started within this long of the provider process it descends from is that provider's own equipment. */
export const HOST_EQUIPMENT_SEC = 10;

/**
 * Work under the host's server (door A, design 4.6), judged from a process table and from nothing a registrant has
 * to know about the host's helpers. Pure. The registrant names the server's pid and how a provider's process is
 * recognised (`providers`: a word of its command line, such as "claude").
 *
 *  - A COMMAND is a process that is not a provider's, descends from a provider process, and was started more than
 *    HOST_EQUIPMENT_SEC after it. That is what a tool call does: the agent has to be asked, think and answer before
 *    it can start anything. A command counts while it runs, for at most HOST_COMMAND_MAX_SEC of its life (a build,
 *    a test run, a dev server; a forgotten `sleep` does not hold a sandbox for ever).
 *  - Everything else under the server is standing equipment: the server's own helpers (they descend from no
 *    provider), a provider process, and what a provider starts as it starts (its MCP servers, its watchdog). Existing
 *    is not work for any of them, however long they live. Each counts only while it is WORKING: at least
 *    HOST_WORKING_CPU_SEC of CPU within the last HOST_WORKING_WINDOW_MS. An idle process's occasional tick (a timer,
 *    a collection: `ps` counts whole seconds on Linux, so one tick reads as a second) is under that; an agent turn
 *    that streams, or a helper that does something, is over it within a looking or two.
 *
 *  - A registered TOOL SERVER (`host.servers`: the stdio servers the agent CLIs of this home are configured with,
 *    `toolServers` in src/hosts.ts) is equipment whenever it was started, and so is everything under it: an agent
 *    starts its tool servers again when a session is resumed or a server reconnects, long after its own start. It
 *    is recognised by its command line being the registered one (the command by its last path part, the arguments
 *    word for word). That is sound where a pipe to the agent is not: a tool call's shell has a pipe to the agent too.
 *    (An agent that ran its own tool server's exact command as a tool call would be missed; nothing does.)
 *
 * What this cannot see, and says so in docs/speed/loop.md: a provider that waits on the network using no CPU (a long
 * think; the turn in flight is what counts for it, `turnsInFlight`), and equipment that is no registered tool server
 * and that a provider starts again later in its life (it is then taken for a command, for at most its two hours).
 */
export function hostWorkOf(table: ProcessRow[], host: { pid: number; providers: string[]; servers?: string[][] }, before: HostSeen, now: number): { work: string[]; seen: HostSeen } {
  // A zombie is not a command running and uses no CPU: it counts neither way, however long its parent leaves it.
  const under = descendants(table, host.pid).filter(row => !isZombie(row));
  const byPid = new Map(table.map(row => [row.pid, row]));
  const isProvider = (row: ProcessRow) => host.providers.some(name => row.command.includes(name));
  /** The nearest provider process above `row`, below the server. */
  const providerAbove = (row: ProcessRow): ProcessRow | undefined => {
    for (let at = byPid.get(row.parent), hops = 0; at && at.pid !== host.pid && hops < 64; at = byPid.get(at.parent), hops += 1) if (isProvider(at)) return at;
    return undefined;
  };
  const words = (argv: string[]) => [argv[0]!.split("/").pop()!, ...argv.slice(1)].join(" ").trim().split(/\s+/).join(" ");
  const registered = new Set((host.servers ?? []).filter(argv => argv.length > 0 && argv[0]).map(words));
  const isServer = (row: ProcessRow) => registered.size > 0 && registered.has(words(row.command.trim().split(/\s+/)));
  /** A registered tool server, or a process under one, below the provider. */
  const ofServer = (row: ProcessRow): boolean => {
    for (let at: ProcessRow | undefined = row, hops = 0; at && at.pid !== host.pid && !isProvider(at) && hops < 64; at = byPid.get(at.parent), hops += 1) if (isServer(at)) return true;
    return false;
  };
  const commands: ProcessRow[] = [];
  const equipment: ProcessRow[] = [];
  for (const row of under) {
    const above = isProvider(row) ? undefined : providerAbove(row);
    if (above && above.ageSec - row.ageSec > HOST_EQUIPMENT_SEC && !ofServer(row)) {
      if (row.ageSec < HOST_COMMAND_MAX_SEC) commands.push(row);
    } else equipment.push(row);
  }
  const work: string[] = [];
  if (commands.length) work.push(`${commands.length === 1 ? "a command is" : `${commands.length} commands are`} running under the host's server (${commands.slice(0, 2).map(row => row.command.slice(0, 40)).join("; ")})`);
  const seen: HostSeen = new Map();
  const working: ProcessRow[] = [];
  for (const row of equipment) {
    const kept = (before.get(row.pid) ?? []).filter(sample => now - sample.at <= HOST_WORKING_WINDOW_MS && sample.cpu <= row.cpuSec);
    if (kept.length > 0 && row.cpuSec - kept[0]!.cpu >= HOST_WORKING_CPU_SEC) working.push(row);
    seen.set(row.pid, [...kept, { cpu: row.cpuSec, at: now }].slice(-32));
  }
  if (working.length) {
    const agents = working.filter(isProvider).length;
    const said = agents === working.length ? (agents === 1 ? "an agent process" : `${agents} agent processes`) : working.length === 1 ? "a process" : `${working.length} processes`;
    work.push(`${said} under the host's server ${working.length === 1 ? "is" : "are"} working (${working.slice(0, 2).map(row => row.command.slice(0, 40)).join("; ")})`);
  }
  return { work, seen };
}

/** One step of a seal, an unseal or the ready procedure, and how long it took. */
export interface StepTime {
  step: string;
  ms: number;
}

/** Returns a function that closes the step named and records its wall time (also as a timing mark, `workspace:<what>`). */
function stepTimer(what: string, steps: StepTime[]): (step: string) => void {
  let at = performance.now();
  return step => {
    const now = performance.now();
    steps.push({ step, ms: Math.round(now - at) });
    mark(`workspace:${what}`, { step, ms: Math.round(now - at) });
    at = now;
  };
}

/** verified.json: the last check's answer and the sandbox whose daemon ran it. `failed`: that check failed (or could not stand), and nothing is verified. */
interface VerifiedRecord {
  sandbox?: string;
  generation: number;
  head: string;
  tree: string;
  clean: boolean;
  uncommitted: string[];
  at: string;
  check?: CheckAnswer;
  /** The workload's container ids when the check passed. */
  containers?: string[];
  /** The production image each service ran when the check passed, by service name: what `verified` is of. */
  images?: Record<string, string>;
  /** The production set the check ran on, beside the dev servers: its containers, and the stores it shared with them. Absent: the project's own containers ran the production image. */
  production?: { containers: string[]; stores: Record<string, string> };
  failed?: true;
  failures?: string[];
}

/** One take of this disk that seals: a fork's, or a named save's. `token` names its manifest's file; `stores` are the data paths it vouches for (the asker's, or the daemon's own plan's when none are given). */
export interface Take {
  kind: "fork" | "named";
  token: string;
  stores?: string[];
}

/** A take as a request gives it, or why it is not one. The token is letters and digits only: it is the end of a file's name. */
export function takeOf(body: unknown): { take?: Take; error?: string } {
  const given = (body ?? {}) as { kind?: unknown; token?: unknown; stores?: unknown };
  if (given.kind !== "fork" && given.kind !== "named") return { error: "a take's kind is fork or named" };
  if (typeof given.token !== "string" || !/^[A-Za-z0-9]{1,80}$/.test(given.token)) return { error: "a take's token is 1 to 80 letters and digits" };
  if (given.stores !== undefined && !(Array.isArray(given.stores) && given.stores.length <= 50 && given.stores.every(path => typeof path === "string" && /^\/[^\0\n'"`$\\]{1,400}$/.test(path)))) return { error: "a take's stores are absolute paths" };
  return { take: { kind: given.kind, token: given.token, ...(given.stores ? { stores: given.stores as string[] } : {}) } };
}

/** The kernel's words for a filesystem it will not trust, as the engine or a command relays them. */
export const DISK_DAMAGE = /structure needs cleaning|input\/output error|read-only file system|bad message|filesystem (?:is )?corrupt/i;

/** A take's manifest by its time: the wait for a still disk, the syncs and the manifest, and the shell's own split of the latter when it prints one. */
export interface TakeMs {
  stillMs?: number;
  wholeMs?: number;
  totalMs: number;
  split?: Record<string, number>;
}

/** A seal's own marks, epoch ms on the daemon's clock, beside its counted steps. */
export interface SealMarks {
  enteredAt: number;
  sealingWaitMs: number;
  stepsMs: number;
  returnedAt: number;
}

/** The freeze's own parts, each in ms: the listing, the apps' pause, the stores' durable commands, the stores' pause. */
export type FreezeMs = { list: number; pauseApps?: number; durable?: number; pauseStores?: number };

/** What a check answers: how many passed and failed, the failures as sentences, and each check's row. */
export type CheckAnswer = { passed: number; failed: number; failures?: string[]; results?: Array<{ group: string; ok: boolean; subject: string; what: string; target: string; detail: string; ms?: number }>; /** What was probed when it was the production set beside the dev servers: what it shared with them, what ran only for the check, where its router answers. */ production?: Record<string, unknown> };

export interface RunRequest {
  command?: string;
  in?: { workspace?: boolean; service?: string };
  edit?: { operations: EditOperation[] };
  check?: boolean;
  /** With `check`: run every probe even where this generation and tree are already recorded as verified. */
  again?: boolean;
  once?: string;
  rerun?: boolean;
  name?: string;
  timeoutSec?: number;
  /** The least generation that must be applied before the command runs (the barrier's `needs`). */
  needs?: number;
  /**
   * The NAME of a look (src/docker.ts `LOOKS`) the caller wants taken on this machine once everything else in the
   * request is done (after a check's verdict): what runs here and what it mounts, for the caller's picture. Its
   * output comes back as `look`, so the caller needs no exchange of its own for it. The command is this daemon's own:
   * a name it does not know is refused and nothing is run. Never taken when the request ran nothing (a failed
   * generation, a refused edit).
   */
  look?: string;
}

/** The longest a caller's look (`RunRequest.look`, or `/state` with `look`) may take, and the most output it returns. */
export const LOOK_MS = 10_000;
const LOOK_BYTES = 512 * 1024;

/**
 * A look asked for by name: this daemon's own command for it is run, and a name it does not know is refused in words
 * with nothing run. A caller never sends a command: `/state` is a read, served while sealed, and is not a second /run.
 */
export function lookNamed(name: unknown, cwd: string, limitMs = LOOK_MS): Promise<{ output: string; exitCode?: number; ms: number; error?: string }> {
  const command = typeof name === "string" && Object.hasOwn(LOOKS, name) ? LOOKS[name] : undefined;
  if (!command) return Promise.resolve({ output: "", ms: 0, error: `no look is named ${JSON.stringify(String(name).slice(0, 60))}: this daemon takes ${Object.keys(LOOKS).join(", ")}. Nothing was run` });
  return runLook(command, cwd, limitMs);
}

/**
 * Runs one of this daemon's looks on this machine and returns what it printed. Never blocks the loop, never throws: a look that
 * could not be run or did not end in `LOOK_MS` says so in `error`, and the caller asks another way.
 */
export function runLook(command: string, cwd: string, limitMs = LOOK_MS): Promise<{ output: string; exitCode?: number; ms: number; error?: string }> {
  const began = Date.now();
  return new Promise(resolve => {
    let output = "";
    let done = false;
    const end = (extra: { exitCode?: number; error?: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ output, ms: Date.now() - began, ...extra });
    };
    const child = spawn("/bin/sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const take = (chunk: Buffer): void => {
      if (output.length < LOOK_BYTES) output += chunk.toString("utf8").slice(0, LOOK_BYTES - output.length);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      end({ error: `the look did not end in ${Math.round(limitMs / 1000)} s` });
    }, limitMs);
    child.on("error", error => end({ error: error.message }));
    child.on("close", code => end(code === null ? { error: "the look was stopped" } : { exitCode: code }));
  });
}

export interface CoreOptions {
  root: string;
  /** Where the generation, the flush sentinels and the kept replies live: outside the repository's content. */
  stateDir: string;
  /**
   * Builds and applies the workspace as it is now. Called one at a time. `signal` is aborted when a newer generation
   * arrives: a build that can still stop safely (an image build; nothing replaced yet) stops and answers `superseded`;
   * one that cannot (a pre-deploy command, a container mid-start) finishes.
   */
  build: (context: { signal: AbortSignal }) => Promise<BuildOutcome>;
  /**
   * Dev mode (decision edits-reach-a-dev-server). Asked by the pump before a build, with every path changed since
   * what is applied: a promise when the edit is already in every container it concerns (their source is mounted) and
   * nothing that forces a build changed, so the generation is made live by a reload or a restart; undefined when a
   * build is due. `at` is when the first of these changes was counted, `generations` how many it spans. It tells
   * `serviceReady` as each service is live, as an apply does, and answers `superseded` when `signal` aborted it
   * before anything was restarted.
   */
  syncEdit?: (paths: string[], context: { signal: AbortSignal; at: number; generations: number }) => Promise<BuildOutcome> | undefined;
  /**
   * Asked under a hold over a capture, where nothing is started: of `paths` (every path changed since what is
   * applied), the services whose dev server takes the change by itself (no install, no restart, no build, no
   * pre-deploy command). With `reloaded`, the router's hold passes a request for such a service once its reload is
   * seen, instead of holding it until the hold lifts.
   */
  reloadOnly?: (paths: string[]) => string[];
  /** Whether `service`'s dev server has taken `paths` by itself: read only (nothing started, nothing recorded). `at` is when the first of the changes was counted. */
  reloaded?: (service: string, paths: string[], context: { at: number; signal: AbortSignal }) => Promise<boolean>;
  /** Told of each generation made live, as /state's `lastLive` has it: by a build, or (`sync`) with none. */
  onLive?: (live: { generation: number; kind: "sync" | "build"; ms: number; at: string; synced?: BuildOutcome["synced"] }) => void;
  /** The plan edits are classified against, when an `up` chose it (src/applied-plan.ts): /state's `plan`. */
  plan?: () => object | undefined;
  /** What each service is running, by name: `dev server`, `restarts on edit` or `production image`, and how that was chosen. */
  modes?: () => Record<string, { key?: string; mode: string; chosen: string; command?: string; image?: string; reloadSeenAt?: string; failed?: { at: string; lines: string[] } }>;
  /**
   * The production gate (decisions edits-reach-a-dev-server, checks-run-beside-the-dev-servers). Starts the
   * production set of the tree as it is BESIDE the dev servers, which are not touched: a build when an image is
   * not of this tree, then every service on its image as built, started as production starts it (its pre-deploy
   * step included), in a project of its own on the same stores. Asked before a check, when a service is in dev
   * mode and no set of this generation is up. `signal`: a newer edit arrived; it answers `superseded`.
   */
  promote?: (context: { signal: AbortSignal }) => Promise<Promotion>;
  /**
   * The production set, for the daemon's own keeping of it: `down` takes it down (a newer generation is live, a
   * seal, a failed start); `now` is what a check's record names (undefined: none is up); `changed` says what, if
   * anything, happened to it since a record was written (as `workloadChanged` does for the project's own).
   */
  beside?: { down: () => Promise<unknown>; now: () => Promise<ProductionSet | undefined>; changed: (sinceMs: number, recorded: { containers: string[]; stores: Record<string, string> }) => Promise<string | undefined> };
  /**
   * Builds the production image of the tree as it is and starts nothing: run by the daemon itself once edits have
   * been quiet for `productionQuietMs`, one at a time, and stopped (`signal`) by a newer edit.
   */
  productionBuild?: (context: { signal: AbortSignal }) => Promise<{ ok: boolean; superseded?: boolean; built?: string[]; lines?: string[] }>;
  /** How long edits must have been quiet before the production image is built by itself; 0: never by itself, a check or a seal asks for it. And why, in words. */
  productionQuiet?: () => { ms: number; why: string };
  /**
   * `POST /images`: of what code each code service's running image is (src/build.ts `imageOfTree`, on what is applied
   * now). Asked by the automatic save before it takes the disk: a template is never saved from a sandbox where a code
   * service runs an image that is not built from the workspace, or where that cannot be told.
   */
  imagesOfTree?: () => Array<{ service: string; ok: boolean; image: string; detail: string }>;
  /** `POST /dev`: sets or clears a service's dev command, or forbids dev mode for it, in rlocal's own record; the service is then started that way. */
  setDev?: (asked: { service: string; command?: string; forbid?: boolean; clear?: boolean }) => Promise<Record<string, unknown>>;
  /** Told the generation that is live and the one pending (if any): for what the router says on public responses. */
  publish?: (applied: number, pending: number | undefined, services: Record<string, number>) => void;
  /** The command line that runs `sh -c <command>` where asked: in the workspace's directory (the default), or in a service's container. An `error` when it cannot. */
  runner?: (where: { workspace?: boolean; service?: string; container?: string }) => { argv: string[] } | { error: string };
  /**
   * Whether any container of a service is running now: the one to run in (`container`, a running replica), or why
   * none is. Asked for every command in a service. Undefined: not known, and the command is tried where the runner says.
   */
  serviceRunning?: (service: string) => Promise<{ running: boolean; container?: string; why?: string } | undefined>;
  /** Proves the wiring (`rlocal check`). */
  check?: (asked?: { groups?: string[] }) => Promise<CheckAnswer>;
  /**
   * Whether a workload container has died, started or been restarted since `sinceMs`, or is not healthy now (what,
   * when so): a check recorded before that is not answered from its record. A daemon given none knows of no change.
   */
  workloadChanged?: (sinceMs: number, recorded?: string[], probed?: string[]) => Promise<string | undefined>;
  /**
   * Whether every service of the plan runs and its own health command passes, asked while the daemon waits for a
   * caller's `up` to end (decision not-ready-until-the-callers-up-ends): the fallback for an `up` that never tells.
   */
  servicesUp?: () => Promise<boolean>;
  /** How long the daemon waits for a caller's `up` before it starts the services itself: one linger when not given. */
  callersUpMs?: () => number;
  /**
   * Of the containers named, those Docker does not call healthy now. Asked by /state after a thaw (decision
   * ready-after-thaw-is-own-probe): ready after a thaw means every container's own probe passed, run by the daemon,
   * and Docker's word follows at its next scheduled probe. While it is behind, /state says so as `health`.
   */
  healthBehind?: (names: string[]) => Promise<string[]>;
  /** The workload's container ids now: kept with a passing check's record, so that one gone later counts as a change. */
  workload?: () => Promise<string[]>;
  /** Which services a set of changed paths rebuilds. */
  rebuilds?: (paths: string[]) => string[];
  /**
   * Whether a change to these paths can change what runs (a service's source, or the project's own definition). A
   * generation whose every changed path cannot is applied by being counted: no apply is run for it. Absent: every
   * generation is applied by a build.
   */
  affects?: (paths: string[]) => boolean;
  /** False: a new generation starts no build by itself (the old path's follower asks for applies). */
  autoBuild?: boolean;
  quietMs?: number;
  sandbox?: { id: string; name?: string };
  fork?: string;
  /** Seal: stops the workload containers (reverse start order, their normal signal) and removes them. `container` names one that would not stop. */
  stopServices?: () => Promise<{ ok: boolean; container?: string; detail?: string }>;
  /**
   * A seal that freezes the workload containers after making the stores durable, in place of stopping and removing
   * them, when `sealKind` says "freeze"; and what thaws them. The daemon's default since decision seal-freeze-3
   * (RLOCAL_SEAL=stop is the switch back); a core given no `sealKind` stops.
   */
  sealKind?: () => "stop" | "freeze";
  /**
   * Where a seal's writes go (decision seal-quiet; no switch): a directory that is NOT on the disk a copy is taken
   * of and that outlives this process: in a sandbox a tmpfs, `/dev/shm/rlocal-<slug>`. While the workspace is
   * sealed, a reply that would be kept, and the lock file when a holder joins, renews or leaves a seal still held,
   * are written there and to the disk when the seal is lifted. A daemon that starts under such a seal takes the
   * lock from there when it is the newer one (every holder, its time and its renewals: the lapse rule holds) and
   * answers a repeated id from the replies there. With none given (a machine with no tmpfs) everything is written
   * to the disk as it always was. The flush sentinels are written there too, sealed or not.
   */
  quietDir?: string;
  /** The seal's sync, its last write (a test reads what is on the disk when it is called). Default: `sync`. */
  sync?: () => void;
  freezeServices?: () => Promise<{ ok: boolean; frozen?: string[]; durable?: string[]; notDurable?: string[]; container?: string; detail?: string; ms?: FreezeMs }>;
  /**
   * A sealing take's manifest, written by the daemon itself once the seal is taken or joined (decision
   * take-steps-in-the-daemon): the still-disk wait, the syncs and the manifest, into the take's own file. `frozen`
   * says whether the workload is frozen (the wait for a still disk may then be shorter).
   */
  writeTake?: (take: Take, context: { frozen: boolean }) => Promise<TakeWritten>;
  /** The source's after-check of a take: reads and removes that take's file only. */
  checkTake?: (take: Take) => Promise<TakeChecked>;
  thawServices?: () => Promise<{ ok: boolean; missing?: string[]; detail?: string }>;
  /**
   * After a thaw: resolves when no workload container fails or awaits a healthcheck any more (Docker's probes fail
   * while a container is frozen, and it reads `unhealthy` until its next probe passes; measured). The barrier is held
   * until then, as it is for a start. Not ok (the health did not come back): the services are started again.
   */
  healthBack?: () => Promise<BuildOutcome>;
  /**
   * The machine's own facts, read where the daemon runs (memory, swap, load, out-of-memory kills; `line` is them in
   * one sentence; `warning` is what the apply said before a build that may not fit). Reported in /state while a
   * build is in hand, so that whoever waits on it can print "memory 90 MB available of 2,200 MB" in place of nothing.
   */
  machine?: () => (Record<string, unknown> & { line: string; warning?: string }) | undefined;
  /** What the machine's size says of being an agent's home (src/build.ts `homeFitWarning`); asked only while a host is registered. */
  homeFit?: () => string | undefined;
  /**
   * What the restart supervisor left unstarted, and why (src/docker.ts): a container its policy would start that was
   * not started because the workspace was not open or this boot's guard is not verified by this daemon. In /state as
   * `notStarted`, the newest ten.
   */
  notStarted?: () => Array<{ at: number; container: string; why: string }>;
  /** What the disk says the data is (cli.ts gathers the stores; `dataFromDisk` decides): asked by a ready procedure whose caller did not say. */
  dataOnDisk?: () => { is: DataIs; why: string } | undefined;
  /** For the settle of a copied disk (src/hosts.ts): another home or another table of hosts than this machine's (tests). */
  carried?: { home?: string; hosts?: Host[] };
  /** Unseal: the services of this same workspace started again on the data they had at the seal. Absent: `startServices`. */
  restartServices?: () => Promise<BuildOutcome>;
  /** Unseal, and the ready procedure's last step: starts the services. Defaults to `build`. */
  startServices?: () => Promise<BuildOutcome>;
  /** Ready, step 1: removes every workload container without starting it. */
  removeContainers?: () => Promise<{ ok: boolean; detail?: string }>;
  /** Ready, step 2: installs the isolation guard and verifies it. */
  installGuard?: () => Promise<{ ok: boolean; detail?: string }>;
  /**
   * What the daemon's guard, installed and read back at its own start, said (decision guard-at-start): in /state as
   * `guard`, so a daemon that could not install it says so before anything asks.
   */
  guard?: () => { verified: boolean; state?: string; detail: string; at: number; attempts?: number; nextAt?: number } | undefined;
  /**
   * What the kernel's guard table holds now: a read, nothing installed (decision guard-state-reads-the-table). With
   * it, /state's `guard` says the table as read when asked (`state`, `detail`, `at` = the time of the read,
   * `read: true`) and keeps the daemon's last own install beside it as `installed`; `verified` stays the daemon's
   * own (what its supervisor's gate reads). One read serves the askings of a second.
   */
  guardTable?: () => Promise<{ state: string; detail: string } | undefined>;
  /** The commit this workspace was seeded from (the person's HEAD when the sandbox was made), when something recorded one. */
  base?: () => string | undefined;
  /**
   * Asks the router for a path that leaves a line with `token` in its access log (`observe` then gets `{ mark: token }`):
   * how the daemon knows it has read every request answered before now. Absent: the router's log is not being read.
   */
  mark?: (token: string) => void;
  /** The record of the last teardown prepare run on this disk, if one was (src/teardown.ts). */
  teardown?: () => unknown;
  /** The services the router has a route to: those whose generation is published for it. */
  services?: () => string[];
  /** The sandbox's idle timeout in minutes, as the platform was given it (the seed's record): what the linger is derived from. */
  idleTimeoutMinutes?: () => number | undefined;
  /** Whether the sandbox's counted session (`rlocal alive`, src/alive.ts) is running, and if not when and why it ended. Absent outside a sandbox. */
  session?: () => { running: boolean; ended?: { at: string; why: string } };
  /** Ready, step 8: true once the environment's variables have been handed over by a client. */
  haveVariables?: () => boolean;
}

/** What the daemon will do for a request (design 4.3). */
export type LockState = "preparing" | "failed" | "open" | "sealing" | "sealed" | "closing";

/** What the sandbox says of itself, written by the daemon only. */
/**
 * What a copy's data is to the commands that ran once on the source's: the same data, a copy of it, fresh, or
 * unknown where neither the caller nor the disk can tell (decisions ready-says-data, ready-data-unknown). Under
 * `unknown` once-claims STAND: a once command must not run twice on data it already ran on.
 */
export type DataIs = "same" | "copy" | "fresh" | "unknown";
const DATA_WORDS: readonly string[] = ["same", "copy", "fresh", "unknown"];

/** One data store of the plan, as the disk holds it now. `missing`: its volume or directory is not there at all. */
export interface StoreOnDisk {
  service: string;
  /** A volume of the platform's, mounted into the machine; otherwise Docker's own on the disk. */
  mounted: boolean;
  holds: "data" | "nothing" | "missing" | "unknown";
}

export interface DataOnDisk {
  /** Written by whoever staged this start (the client), when it did: which sandbox it staged and what it made of the data. */
  record?: { sandbox?: string; data?: string };
  sandboxId?: string;
  /** The kind of save this disk came from, by the save's own manifest: an automatic template vouches for no data. */
  savedAs?: string;
  stores: StoreOnDisk[];
}

/**
 * What the data is, read from the disk, for a ready procedure whose caller did not say (it cannot know: `rlocal up`
 * completing a copy whose client died). Pure. In order: the start's own record, if it is of this sandbox; no store
 * in the plan; a store that is not there (a start from an automatic template removes the stores the disk carried),
 * or a mounted volume that holds nothing (a resume without its data): fresh; an automatic template with a mounted
 * volume: UNKNOWN (such a start forks its volumes anew, or with `--template-data` stays on the template's own copy of
 * the data, and with no record of the start the disk cannot tell which); otherwise every store
 * holds what the disk was copied with. A store Docker keeps on the disk that is there and empty decides nothing: a
 * cache that never wrote is as empty on the source.
 */
export function dataFromDisk(disk: DataOnDisk): { is: DataIs; why: string } {
  const recorded = disk.record?.data;
  if (disk.record && disk.sandboxId && disk.record.sandbox === disk.sandboxId && recorded !== undefined && DATA_WORDS.includes(recorded)) return { is: recorded as DataIs, why: "the record of this sandbox's start says so" };
  if (disk.stores.length === 0) return { is: "same", why: "the project has no data store" };
  const gone = disk.stores.find(store => store.holds === "missing");
  if (gone) return { is: "fresh", why: `${gone.service}'s store is not on the disk: it starts empty` };
  const emptied = disk.stores.find(store => store.mounted && store.holds === "nothing");
  if (emptied) return { is: "fresh", why: `${emptied.service}'s mounted volume holds nothing` };
  const forked = disk.savedAs === "automatic" ? disk.stores.find(store => store.mounted) : undefined;
  if (forked) return { is: "unknown", why: `the disk is an automatic template's and no record of this sandbox's start says what ${forked.service}'s mounted volume holds: a volume forked anew, or the template's own copy of the data` };
  return { is: "copy", why: "every store holds the data the disk was copied with" };
}

/** Written into the daemon's state directory by whoever staged a start (the client), read by ready when its caller did not say: `{ "sandbox": "<this sandbox's id>", "data": "same" | "copy" | "fresh" }`. */
export const START_DATA_FILE = "start-data.json";

export function startRecord(stateDir: string): { record?: { sandbox?: string; data?: string } } {
  try {
    const read = JSON.parse(readFileSync(join(stateDir, START_DATA_FILE), "utf8")) as { sandbox?: string; data?: string };
    return read && typeof read === "object" ? { record: read } : {};
  } catch {
    return {};
  }
}

/**
 * The kind of take a disk came from, by the first line of the take's own manifest (`save <sandbox> <kind>`;
 * src/sandbox.ts). `file` is the old path, `template-whole`: the take's own file is beside it, named
 * `template-whole.<save|fork|capture>.<token>` (decision one-manifest-per-take). In a copy the client's first check
 * has removed every other take's, so one is left; should several be there, the one written last is this copy's (a
 * copy is taken after its own take's manifest is written). The old path is read only when no take has its own
 * file: a save made before there were any.
 */
export function savedAs(file: string): { savedAs?: string } {
  const kindOf = (path: string): string | undefined => {
    try {
      return /^save \S+ (\S+)/.exec(readFileSync(path, "utf8").split("\n")[0] ?? "")?.[1];
    } catch {
      return undefined;
    }
  };
  let own: Array<{ kind: string; at: number }> = [];
  try {
    const base = basename(file);
    own = readdirSync(dirname(file))
      .filter(name => name.startsWith(`${base}.`) && /^\.(save|fork|capture)\.[A-Za-z0-9]+$/.test(name.slice(base.length)))
      .flatMap(name => {
        const path = join(dirname(file), name);
        const kind = kindOf(path);
        return kind ? [{ kind, at: statSync(path).mtimeMs }] : [];
      })
      .sort((a, b) => b.at - a.at);
  } catch {}
  const kind = own[0]?.kind ?? kindOf(file);
  return kind ? { savedAs: kind } : {};
}

/** What a store's directory holds now. A Docker volume whose volumes directory is not there to be read (not this machine's Docker) is unknown, not missing. */
export function storeHolds(path: string, dockerVolume = false): StoreOnDisk["holds"] {
  try {
    return readdirSync(path).some(name => name !== "lost+found") ? "data" : "nothing";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "unknown";
    if (!dockerVolume) return "missing";
    // <volumes>/<name>/_data: the volume is missing only if the place volumes are kept is there.
    return existsSync(dirname(dirname(path))) ? "missing" : "unknown";
  }
}

/**
 * What the ready procedure takes the data to be: the caller's word when it gave one (`data`, or the older
 * `freshData`), otherwise what the disk says. Never a constant.
 */
export function dataAtReady(said: { data?: DataIs; freshData?: boolean }, disk: () => { is: DataIs; why: string } | undefined): { is: DataIs; by: "caller" | "disk"; why: string } {
  if (said.data !== undefined && DATA_WORDS.includes(said.data)) return { is: said.data, by: "caller", why: "the caller said so" };
  if (typeof said.freshData === "boolean") return { is: said.freshData ? "fresh" : "copy", by: "caller", why: "the caller said so" };
  let read: { is: DataIs; why: string } | undefined;
  try {
    read = disk();
  } catch {}
  // A daemon that was given no way to look (not one of a sandbox) has no stores to speak of.
  return { ...(read ?? { is: "same" as const, why: "this daemon was given no store to look at" }), by: "disk" };
}

export interface Manifest {
  sandboxId?: string;
  /** What the last ready procedure took the data to be, who said, and why. */
  data?: { is: DataIs; by: "caller" | "disk"; why: string };
  branch?: string;
  /** HEAD and the generation at the last seal. */
  head?: string;
  generation?: number;
  sealedAt?: string;
  /** Set while the ready procedure has begun and not finished: the daemon that replaces a killed one carries on. */
  preparing?: boolean;
  /** Set when a ready step could not be completed. Terminal. */
  failed?: { n: number; what: string; reason: string };
}

/** How long an edit or a run waits for a seal to be lifted before it is told "sealed". */
export const SEALED_WAIT_MS = 20_000;

/** The longest an /edit asked with `confirm` waits for its own generation to be made live with no build (a reload wait is 5 s, a late one 5 more, health 15). */
export const EDIT_WAIT_MS = 30_000;

/** The longest the router holds a request for a pending generation. */
export const HOLD_BOUND_MS = 60_000;

/** How many replies are kept for a caller that asks again with the same request id, and for how long. */
export const KEPT_REPLIES = { count: 400, ms: 60 * 60_000 };

/** Statuses whose reply is not kept under its request id: nothing was done, for a reason that can change. */
const NOT_KEPT = new Set([404, 423, 503]);

/** How long a request sent up waits for its answer, and how long for another stream once the one it was sent on has gone. */
export const UP_WAIT_MS = { answer: 120_000, stream: 15_000 };
/** The ready step that settles a copy; a failure of it is what /state calls "not claimed". */
const SETTLE_STEP = "settle what the copy carried";
/**
 * The route of the daemon's own ask up the held stream, "there is work in hand and no counted session is running:
 * start it" (the same word as src/connection.ts `SESSION_ROUTE`; the client's connection answers it itself).
 */
export const SESSION_ROUTE = "/session";
/** Whether to ask is looked at this often, and the ask is repeated at most this often while it stays true. */
const SESSION_CHECK_MS = 5000;
export const SESSION_ASK_EVERY_MS = 30_000;

/** The line of `packed-refs` that names this branch, or "". */
function readPacked(gitDir: string, branch: string): string {
  try {
    return readFileSync(join(gitDir, "packed-refs"), "utf8").split("\n").find(line => line.endsWith(` refs/heads/${branch}`)) ?? "";
  } catch {
    return "";
  }
}

/**
 * The lock a daemon left on this disk for this sandbox, if it is one that forbids starting the workload: for
 * `rlocal up`, which runs in its own process. `stateDir` is the workspace's state directory.
 */
export function lockOnDisk(stateDir: string, sandboxId = ""): { lock: "sealing" | "sealed" | "closing"; at?: string } | undefined {
  try {
    const kept = JSON.parse(readFileSync(join(stateDir, "lock.json"), "utf8")) as { sandbox?: string; lock?: string; at?: string };
    if ((kept.sandbox ?? "") !== sandboxId) return undefined;
    return kept.lock === "sealing" || kept.lock === "sealed" || kept.lock === "closing" ? { lock: kept.lock, ...(kept.at ? { at: kept.at } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

const safeId = (id: string): string | undefined => (/^[A-Za-z0-9._:-]{1,120}$/.test(id) ? id.replace(/[:.]/g, "_") : undefined);

export class WorkspaceCore {
  readonly workspace: Workspace;
  private readonly options: CoreOptions;
  private readonly stateFile: string;
  private readonly replies: string;
  /** The newest generation whose build finished and whose containers run. */
  applied = 0;
  private failure: { generation: number; service?: string; lines: string[] } | undefined;
  private building: Promise<void> | undefined;
  private buildingGeneration = 0;
  /** The work in hand makes its generation live with no build (a sync): what an /edit that waits may wait for. */
  private buildingSync = false;
  private wanted = 0;
  private waiters: Array<() => void> = [];
  /** Builds started, for tests of coalescing. */
  builds = 0;
  /** Builds abandoned for a newer generation. */
  superseded = 0;
  /** Generations applied without a build: nothing that runs is made from what changed. */
  unbuilt = 0;
  /** Generations made live with no build: the edit was already in the containers (dev mode). */
  syncs = 0;
  /** When the first path now pending was counted. */
  private pendingSince = 0;
  /** How the last generation that was made live got there: a build, or a sync and what each service did. */
  private lastLive: { generation: number; kind: "sync" | "build"; ms: number; at: string; synced?: BuildOutcome["synced"]; why?: string } | undefined;
  private abort: AbortController | undefined;

  // ---- the production gate: dev mode is live, never verified ----

  /** The generation whose production image is built (by the daemon itself after a quiet period, or by a promotion). */
  private production: { generation: number; at: string } | undefined;
  private productionTimer: NodeJS.Timeout | undefined;
  private productionRun: Promise<void> | undefined;
  private productionAbort: AbortController | undefined;
  private productionOf = 0;
  private productionFailed: { generation: number; lines: string[] } | undefined;
  /** Production builds the daemon started by itself, and those a newer edit stopped. */
  productionBuilds = 0;
  productionSuperseded = 0;
  private promoting: Promise<Promotion | undefined> | undefined;
  private promoteAbort: AbortController | undefined;
  private lastPromotion: (Promotion & { at: string; generation: number; why: string }) | undefined;
  /** The generation the production set that is up beside the dev servers is of. It never outlives it: see `endBeside`. */
  private besideOf: { generation: number; at: string } | undefined;
  private besideEnding: Promise<void> | undefined;
  /** Sets taken down: because a newer generation went live, at a seal, or after a start that failed. */
  besideEnded = 0;

  /**
   * Whether what a check of `generation` probes is the production image of that generation: no service is in dev
   * mode (the project's own containers run it), or the production set is up beside the dev servers and is of it.
   */
  private onProduction(generation: number): boolean {
    return this.devServices().length === 0 || this.besideOf?.generation === generation;
  }

  /**
   * Takes the production set down. Asked when a newer generation has been made live (after the edit's own sync or
   * build has ended: the edit never waits for this), at a seal (awaited there: Docker's state is not vouched for
   * in a copy), and after a start that failed. One at a time, and a start waits for the last one.
   */
  private endBeside(): Promise<void> {
    if (!this.options.beside) return Promise.resolve();
    this.besideOf = undefined;
    this.besideEnded += 1;
    const down = this.options.beside.down;
    const ending: Promise<void> = (this.besideEnding ?? Promise.resolve()).then(() => down()).then(() => undefined, () => undefined).finally(() => {
      if (this.besideEnding === ending) this.besideEnding = undefined;
    });
    this.besideEnding = ending;
    return ending;
  }

  /**
   * The plan this daemon goes by is another (an `up` applied another slice or other options and handed it over): a
   * production set that is up is of the plan before, with that plan's stores, so it is taken down, and the next check
   * starts one of the plan in force. Its generation may be the same: nothing else would end it.
   */
  planChanged(): void {
    this.recordOfPlanBefore = true;
    if (this.besideOf || this.besideEnding) void this.endBeside();
  }
  /** The last check's record is of the plan before the one in force: it answers no check until a check has run on this plan. */
  private recordOfPlanBefore = false;

  /** The services that run with their source mounted: what a promotion has to put on the production image. */
  private devServices(): string[] {
    const modes = this.options.modes?.() ?? {};
    return Object.keys(modes).filter(name => modes[name]!.mode !== "production image").sort();
  }

  /** After a sync: the production image of this generation is built once edits have been quiet, if this machine builds it by itself. */
  private scheduleProduction(): void {
    clearTimeout(this.productionTimer);
    const quiet = this.options.productionQuiet?.().ms ?? 0;
    if (!this.options.productionBuild || quiet <= 0) return;
    this.productionTimer = setTimeout(() => this.buildProduction(), quiet);
    this.productionTimer.unref();
  }

  /** A newer edit: the quiet period starts again, and a production build in flight is of a tree that is no longer the tree. */
  private supersedeProduction(): void {
    clearTimeout(this.productionTimer);
    this.productionTimer = undefined;
    this.productionAbort?.abort();
    // A check's own build or start of the production set is of a tree that is no longer the tree either.
    this.promoteAbort?.abort();
  }

  private buildProduction(): void {
    if (this.productionRun || this.building || this.promoting || this.held || this.lock !== "open" || this.down || this.failure) return;
    const generation = this.workspace.generation;
    if (this.applied !== generation || (this.production?.generation ?? 0) >= generation || this.devServices().length === 0) return;
    const abort = (this.productionAbort = new AbortController());
    this.productionOf = generation;
    this.productionBuilds += 1;
    this.productionRun = this.options.productionBuild!({ signal: abort.signal })
      .catch((error): { ok: boolean; superseded?: boolean; lines?: string[] } => ({ ok: false, lines: [error instanceof Error ? error.message : String(error)] }))
      .then(outcome => {
        this.productionRun = undefined;
        this.productionAbort = undefined;
        if (outcome.superseded || abort.signal.aborted) {
          this.productionSuperseded += 1;
          // The edit that stopped it may have gone quiet while this build was still ending (found live: the timer
          // fired, found this run in hand, and nothing asked again): the quiet period is counted anew from here.
          this.scheduleProduction();
        } else if (outcome.ok && this.workspace.generation === generation) {
          this.production = { generation, at: new Date().toISOString() };
          this.productionFailed = undefined;
        } else if (!outcome.ok) this.productionFailed = { generation, lines: (outcome.lines ?? []).slice(-12) };
        for (const waiter of this.waiters.splice(0)) waiter();
      });
  }

  /**
   * Before a check, and so before anything that writes `verified`: the production set of the tree as it is is
   * started beside the dev servers, which stay as they are (no mode changes, nothing of theirs is applied).
   * Nothing to do (undefined) when no service is in dev mode, or when the set that is up is of this generation. A
   * production build the daemon has in flight is of this very tree and is waited for, not stopped; the build or
   * sync in hand is waited for. A newer edit while the image is built or the set started stops it (`superseded`):
   * the tree it was of is no longer the tree, and whoever asked asks again. A start that fails or is superseded
   * leaves no set up.
   */
  private promote(why: string): Promise<Promotion | undefined> {
    if (!this.options.promote || this.devServices().length === 0) return Promise.resolve(undefined);
    if (this.promoting) return this.promoting;
    const run = (async (): Promise<Promotion | undefined> => {
      clearTimeout(this.productionTimer);
      await this.productionRun;
      await this.until(() => !this.building, 15 * 60_000);
      const generation = await this.workspace.flush();
      if (this.besideOf?.generation === generation) return undefined;
      await this.besideEnding;
      const abort = (this.promoteAbort = new AbortController());
      const began = Date.now();
      let promoted = await this.options.promote!({ signal: abort.signal }).catch((error): Promotion => ({ ok: false, ms: Date.now() - began, services: {}, lines: [error instanceof Error ? error.message : String(error)] }));
      this.promoteAbort = undefined;
      // An edit on the disk that the watcher has not counted yet is counted first: the set is of the tree as it was.
      const now = await this.workspace.flush();
      if (promoted.superseded || abort.signal.aborted || now !== generation) promoted = { ...promoted, ok: false, superseded: true, lines: [`superseded by an edit: generation ${now} arrived while the production image of generation ${generation} was being built or started. Ask again`] };
      const at = new Date().toISOString();
      if (promoted.ok) {
        this.production = { generation, at };
        this.besideOf = { generation, at };
      } else if (!promoted.notHealthy || promoted.superseded) void this.endBeside();
      // (A set with a service that is not healthy is left for the check that asked, which takes it down: `run`.)
      this.lastPromotion = { ...promoted, at, generation, why };
      for (const waiter of this.waiters.splice(0)) waiter();
      return promoted;
    })().finally(() => (this.promoting = undefined));
    this.promoting = run;
    return run;
  }

  /** /state: the generation whose production image is built beside the one that is live, whether this machine builds it by itself, and what the last promotion took. */
  private productionState(): Record<string, unknown> {
    if (!this.options.promote && !this.options.productionBuild) return {};
    const quiet = this.options.productionQuiet?.();
    return {
      production: {
        ...(this.production ? { generation: this.production.generation, at: this.production.at } : {}),
        live: this.applied,
        // A build an edit has stopped is not said to be building: it is of a tree that is no longer the tree, and
        // what is left of it is its process ending.
        ...(this.productionRun && !this.productionAbort?.signal.aborted ? { building: this.productionOf } : {}),
        byItself: Boolean(quiet && quiet.ms > 0),
        ...(quiet ? { quietMs: quiet.ms, why: quiet.why } : {}),
        builds: this.productionBuilds,
        superseded: this.productionSuperseded,
        ...(this.productionFailed ? { failed: this.productionFailed } : {}),
        ...(this.lastPromotion ? { lastPromotion: this.lastPromotion } : {}),
        // The production set that is up beside the dev servers, and the generation it is of (never another than `live`'s for longer than an edit's own sync).
        ...(this.besideOf ? { set: { generation: this.besideOf.generation, at: this.besideOf.at, ...(this.lastPromotion?.generation === this.besideOf.generation ? (this.lastPromotion.set ?? {}) : {}) } } : {}),
        ...(this.options.beside ? { setsEnded: this.besideEnded } : {}),
      },
    };
  }

  /** What the router's hold answered (design 4.2, "counted"): `stale` is a request passed to a service whose pending generation was not applied, which the hold makes zero by construction. */
  readonly holds = { passed: 0, held: 0, refused: 0, stale: 0, public: 0, reloaded: 0 };
  /** How long an edit or a run waits out a seal (tests shorten it). */
  sealedWaitMs = SEALED_WAIT_MS;
  /** Paths changed since the generation that is applied: what says which services a pending generation rebuilds. */
  private readonly pendingPaths = new Set<string>();
  /** For each pending path: the newest generation that changed it, and when that was counted. */
  private readonly pendingAt = new Map<string, { generation: number; at: number }>();

  private lagTimer: ReturnType<typeof setInterval> | undefined;
  private readonly lags: Array<{ at: number; ms: number; building: boolean }> = [];

  /** The event loop's lateness over the last five minutes: the worst, and the worst while a build ran. */
  loopLag(): { worstMs: number; worstWhileBuildingMs: number; samples: number } {
    return { worstMs: this.lags.reduce((most, row) => Math.max(most, row.ms), 0), worstWhileBuildingMs: this.lags.reduce((most, row) => (row.building ? Math.max(most, row.ms) : most), 0), samples: this.lags.length };
  }

  constructor(options: CoreOptions) {
    this.options = options;
    this.stateFile = join(options.stateDir, "applied.json");
    this.replies = join(options.stateDir, "replies");
    this.workspace = new Workspace({ root: options.root, stateDir: options.stateDir, ...(options.quietDir ? { flushDir: join(options.quietDir, "flush") } : {}), ...(options.quietMs ? { quietMs: options.quietMs } : {}), onGeneration: (generation, changed) => this.onGeneration(generation, changed) });
  }

  start(): this {
    mkdirSync(this.replies, { recursive: true });
    try {
      const kept = JSON.parse(readFileSync(this.stateFile, "utf8")) as { applied?: number; failure?: WorkspaceCore["failure"] };
      this.applied = Number(kept.applied) || 0;
      this.failure = kept.failure;
    } catch {}
    // A disk whose ready procedure was begun and not finished, or failed: this process starts where that one was.
    const manifest = this.manifest();
    if (manifest.failed) {
      this.lock = "failed";
      this.step = manifest.failed;
    } else if (manifest.preparing) {
      this.lock = "preparing";
      this.step = { n: 0, what: "the ready procedure was interrupted; the next /ready completes it" };
    } else if (this.options.sandbox && manifest.sandboxId && manifest.sandboxId !== this.options.sandbox.id) {
      // The manifest names another sandbox: this disk is a copy. Nothing is served until /ready has run.
      this.lock = "preparing";
      this.step = { n: 0, what: `this disk is a copy of ${manifest.sandboxId.slice(0, 8)}: waiting for the ready procedure` };
    } else if (this.options.sandbox && !manifest.sandboxId) {
      // A disk whose manifest names no sandbox (decision ready-data-unknown): this daemon names its own now, at its
      // first start, so that every later copy of the disk (a teardown capture of a sandbox that was never saved
      // or sealed too) names its source and comes up preparing. Unless the disk is already known to be another
      // sandbox's by its settle mark: then it is a copy that was never named, and it prepares.
      let marked = "";
      try {
        marked = readFileSync(join(this.options.stateDir, MARK_FILE), "utf8").trim();
      } catch {}
      if (marked && marked !== this.options.sandbox.id) {
        this.lock = "preparing";
        this.step = { n: 0, what: `this disk is a copy of ${marked.slice(0, 8)} (by its settle mark; its manifest named no sandbox): waiting for the ready procedure` };
      } else this.nameManifest();
    }
    // A copied disk is settled before this daemon does or answers anything (it is not listening yet).
    this.takeLock();
    // A settle that fails leaves the copy `failed`, with the reason: what it carried may act, and nothing is claimed
    // of it (docs/decisions.md "long-think-2", 7).
    if (this.options.sandbox && this.lock !== "failed") {
      try {
        this.settleNow(this.options.sandbox.id);
      } catch (error) {
        this.lock = "failed";
        this.step = { n: 0, what: SETTLE_STEP, reason: error instanceof Error ? error.message : String(error) };
        try {
          this.writeManifest({ ...this.manifest(), failed: this.step });
        } catch {}
      }
    }
    this.workspace.start();
    // How late this process's own timer fires: what tells a blocked event loop or a starved CPU from a route that waits.
    let due = Date.now() + LAG_EVERY_MS;
    this.lagTimer = setInterval(() => {
      const now = Date.now();
      const late = Math.max(0, now - due);
      due = now + LAG_EVERY_MS;
      this.lags.push({ at: now, ms: late, building: this.building !== undefined });
      while (this.lags.length > 0 && now - this.lags[0]!.at > LAG_WINDOW_MS) this.lags.shift();
    }, LAG_EVERY_MS);
    this.lagTimer.unref();
    this.sessionTimer = setInterval(() => this.tellSession(), SESSION_CHECK_MS);
    this.sessionTimer.unref();
    // What is on disk was applied by whoever brought the stack up, unless a change was made while nobody watched.
    if (this.applied === 0) this.settle(this.workspace.generation, { ok: true });
    else if (this.workspace.generation > this.applied) this.onGeneration(this.workspace.generation);
    // Down and open (an unseal's start, or an interrupted seal, that the daemon before this one did not finish): started again.
    if (this.down && this.lock === "open") {
      this.wanted = Math.max(this.wanted, this.workspace.generation);
      // A failure the daemon before this one left on record does not keep this one from making the start: a
      // workspace that is open and down with nobody starting it is a state nobody finishes. (Found live: a start
      // that failed, then a new daemon, and the workload stayed down with nothing in hand.)
      if (this.failure && this.failure.generation <= this.workspace.generation) this.failure = undefined;
      this.pump();
    }
    return this;
  }

  /** Stops watching (the process is going). Not the lock's `closing`: see `closing()`. */
  close(): void {
    clearTimeout(this.startTimer);
    clearTimeout(this.holdTimer);
    for (const watch of this.reloadWatches.values()) watch.abort.abort();
    clearTimeout(this.sealerTimer);
    clearInterval(this.lagTimer);
    clearInterval(this.awaitTimer);
    clearInterval(this.sessionTimer);
    this.workspace.close();
    for (const waiter of this.waiters.splice(0)) waiter();
    for (const id of [...this.ups.keys()]) this.settleUp(id, { status: 502, reply: { gone: true, error: "the daemon stopped before the client answered; whether the request was carried out is not known" } });
  }

  // ---- builds: one at a time, always of the latest generation ----

  private onGeneration(generation: number, changed: string[] = []): void {
    this.lastWork = Date.now();
    this.wanted = Math.max(this.wanted, generation);
    this.raised.push({ generation, at: Date.now(), ...(this.options.rebuilds ? { services: this.options.rebuilds(changed) } : {}) });
    if (this.raised.length > 500) this.raised.shift();
    // A build of an older generation is asked to stop where it safely can.
    if (this.building && generation > this.buildingGeneration) this.abort?.abort();
    this.supersedeProduction();
    this.relabel();
    this.options.publish?.(this.applied, generation > this.applied ? generation : undefined, Object.fromEntries(this.readyAt));
    if (changed.length && this.pendingPaths.size === 0) this.pendingSince = Date.now();
    for (const path of changed) {
      this.pendingPaths.add(path);
      this.pendingAt.set(path, { generation, at: Date.now() });
    }
    if (this.lock === "sealing" || this.lock === "sealed" || this.lock === "closing") {
      for (const path of changed) this.sinceSeal.add(path);
      if (changed.length) this.keepLock();
    }
    // The work in progress is snapshotted on every generation, off the path of whoever caused it; the latest wins.
    // One waits at most behind the one being taken: it is then of the tree as it is when its turn comes.
    if (!this.snapshotDue) {
      this.snapshotDue = true;
      void this.takeSnapshot(() => (this.snapshotDue = false));
    }
    if (this.options.autoBuild !== false) this.pump();
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /** The seal in force froze the workload instead of stopping it. Kept on disk with the lock, so a successor's unseal thaws. */
  private frozenNow = false;
  private get frozen(): boolean {
    return this.frozenNow;
  }
  private set frozen(next: boolean) {
    this.frozenNow = next;
    this.keepLock();
  }
  /** What the last freeze made durable, store by store, for the seal's reply and /state. */
  private durable: string[] = [];
  /** Why the last seal asked to freeze stopped instead, if it did. */
  private fellBack: string | undefined;
  /** Thawed, and Docker's health is not known to be back: the barrier is held as for services that are down. */
  private thawed = false;
  /**
   * Ready ended with the services left to the caller's own `up` (decision not-ready-until-the-callers-up-ends): until
   * that `up` says it ended (`/started`), the workspace is open for edits and NOT ready. `down` is set, so the
   * barrier and the router hold; /wait and /run are refused with the reason instead of held; nothing is started by
   * the daemon. It ends when the `up` tells (ok: ready; not ok: /state says the bring-up failed and why), when
   * every service of the plan is found running with its own probe passed (an `up` that never tells), or after one
   * linger, when the daemon starts the services itself as it does after a stop seal.
   */
  private awaitingUp: { since: number; failed?: string } | undefined;
  private awaitTimer: NodeJS.Timeout | undefined;
  private awaitUp(): void {
    this.down = true;
    this.awaitingUp = { since: Date.now() };
    const most = Math.max(1000, this.options.callersUpMs?.() ?? lingerMs(this.options.idleTimeoutMinutes?.()));
    clearInterval(this.awaitTimer);
    let asking = false;
    this.awaitTimer = setInterval(() => {
      const awaiting = this.awaitingUp;
      if (!awaiting) return void clearInterval(this.awaitTimer);
      // One linger and no word: the daemon starts the services itself (a caller that died, or one that never had an up).
      if (Date.now() - awaiting.since >= most) {
        this.awaitingUp = undefined;
        clearInterval(this.awaitTimer);
        this.failure = undefined;
        this.pump();
        return;
      }
      if (awaiting.failed || asking || !this.options.servicesUp) return;
      asking = true;
      void this.options
        .servicesUp()
        .catch(() => false)
        .then(up => {
          asking = false;
          if (up && this.awaitingUp === awaiting) this.callersUp({ ok: true, by: "found" });
        });
    }, Math.min(2000, Math.max(50, Math.round(most / 10))));
    this.awaitTimer.unref();
  }
  /** The caller's `up` ended, as it says (`/started`) or as found. Not awaited by anybody: answered with what it changed. */
  private callersUp(said: { ok: boolean; reason?: string; by?: string }): { awaited: boolean; ready?: boolean; failed?: string } {
    if (!this.awaitingUp) return { awaited: false };
    if (!said.ok) {
      this.awaitingUp.failed = (said.reason ?? "it gave no reason").split("\n")[0]!.slice(0, 300);
      return { awaited: true, ready: false, failed: this.awaitingUp.failed };
    }
    this.awaitingUp = undefined;
    clearInterval(this.awaitTimer);
    this.down = false;
    this.startFailed = undefined;
    this.lastWork = Date.now();
    for (const waiter of this.waiters.splice(0)) waiter();
    return { awaited: true, ready: true };
  }
  /** Why the workspace is not ready while a caller's `up` is awaited; undefined when none is. */
  private notUpYet(): string | undefined {
    const awaiting = this.awaitingUp;
    if (!awaiting) return undefined;
    return awaiting.failed
      ? `not ready: the bring-up of this sandbox's services failed (${awaiting.failed}). Run rlocal up here again; nothing is checked or run against services that did not come up`
      : `not ready: this sandbox's services are being started by its caller's own rlocal up, begun ${Math.round((Date.now() - awaiting.since) / 1000)} s ago; nothing is checked or run before that ends`;
  }
  /** After a thaw: when the daemon's own probes passed, and of which containers. Dropped once Docker's word has followed, at a seal, at any other start or build, and after two minutes. */
  private thawProbed: { at: number; names: string[] } | undefined;
  private lagRead: { at: number; pending: string[] } | undefined;
  private probedSinceThaw(): { at: number; names: string[] } | undefined {
    if (this.thawProbed && Date.now() - this.thawProbed.at > 120_000) this.thawProbed = undefined;
    return this.thawProbed;
  }
  /** /state's `health`: said only while Docker's word is behind the daemon's own probe after a thaw. */
  private async healthLag(): Promise<{ health?: { ownProbePassedAt: string; dockerPending: string[]; says: string } }> {
    const probed = this.probedSinceThaw();
    if (!probed || !probed.names.length || !this.options.healthBehind) return {};
    if (!this.lagRead || Date.now() - this.lagRead.at >= 1000) {
      const pending = await this.options.healthBehind(probed.names).catch(() => probed.names);
      this.lagRead = { at: Date.now(), pending };
    }
    if (!this.lagRead.pending.length) {
      if (this.thawProbed === probed) this.thawProbed = undefined;
      this.lagRead = undefined;
      return {};
    }
    const at = new Date(probed.at).toISOString();
    return { health: { ownProbePassedAt: at, dockerPending: [...this.lagRead.pending].sort(), says: `own probe passed at ${at.slice(11, 19)}, Docker's word pending` } };
  }

  /** The workload was stopped and removed by a seal and has not been started again since. Kept on disk with the lock. */
  private downNow = false;
  private get down(): boolean {
    return this.downNow;
  }
  private set down(next: boolean) {
    this.downNow = next;
    this.keepLock();
  }
  /** While down: the services the start in hand has brought up already. */
  private readonly upAgain = new Set<string>();
  /** How the last start after a seal ended. */
  private restarted: BuildOutcome | undefined;
  /** The start after a seal failed and the workload is down: what it failed on, for /state and whoever leads with it. */
  private startFailed: { generation: number; at: string; tries: number; service?: string; lines: string[]; againInMs?: number } | undefined;
  private startTries = 0;
  private startTimer: NodeJS.Timeout | undefined;

  // ---- the hold over a capture: no build and no apply starts while a save of this machine is being taken ----

  /** The hold in force: until when, since when, and for whom. Not kept on disk: a daemon that starts holds nothing. */
  private held: { until: number; since: number; by: string } | undefined;
  private holdTimer: NodeJS.Timeout | undefined;
  /** How the last hold ended ("released", or "its time ran out"). */
  private lastHoldEnd: string | undefined;

  /**
   * Takes the hold (`POST /hold`), for an automatic save's capture. The daemon waits, at most `waitMs`, for the build
   * in hand, a generation that is queued behind it and the edits in flight, so that what is held runs the tree as it
   * is (a stream of edits that never pauses is answered `held: false` with what it waited for, and the save is put
   * off by its caller); then nothing is built or applied until `/release`, or `forMs` have passed (it
   * lifts by itself: a client that died must not leave a machine that builds nothing). Edits are accepted and
   * answered at once throughout; their generation starts when the hold lifts. A `/run` is not refused: one that needs
   * nothing built runs as usual, one that needs a generation not yet built waits behind the hold as it waits behind
   * a build, and its answer says so. Refused on a daemon that is not open (sealed, sealing, preparing, failed,
   * closing): a save never holds a copy that is not ready. The one exception is a renewal by the hold's own holder
   * while a seal is in force.
   */
  async takeHold(options: { waitMs?: number; forMs?: number; by?: string } = {}): Promise<Record<string, unknown>> {
    const waitMs = Math.max(0, Math.min(options.waitMs ?? 20_000, 120_000));
    const forMs = Math.max(1000, Math.min(options.forMs ?? 30_000, HOLD_MAX_MS));
    // Under a seal (decision holds-and-seals-apart) the hold's own holder may renew it: a save in flight when a fork
    // seals keeps its hold, so no build starts between the fork's unseal and the save's release. A NEW hold, or
    // one asked by somebody else, is refused under a seal as before.
    const renewing = () => this.held !== undefined && (this.lock === "sealing" || this.lock === "sealed") && (options.by ?? this.held.by) === this.held.by;
    const refusal = () => (this.lock === "open" || renewing() ? undefined : `the workspace is ${this.lock}, not open`);
    if (refusal()) return { held: false, waitingFor: [refusal()!] };
    const queued = () => this.options.autoBuild !== false && !this.building && this.wanted > Math.max(this.applied, this.failure?.generation ?? 0);
    const inHand = () => [this.building ? `generation ${this.buildingGeneration} is being built and applied` : "", queued() ? `generation ${this.wanted} is about to be built` : "", this.inFlight - this.runsInFlight > 0 ? "an edit is being written" : ""].filter(Boolean);
    // An edit on the disk that the watcher has not counted yet is counted first.
    await this.workspace.flush();
    // Asked again by its holder while it holds: granted whatever has queued behind it (nothing is built under a
    // hold, so a generation queued since is the hold's own doing, not work in hand), with its time counted from now.
    const free = this.held !== undefined || (await this.until(() => inHand().length === 0 || refusal() !== undefined, waitMs));
    if (!free || refusal()) return { held: false, waitingFor: refusal() ? [refusal()!] : inHand() };
    const now = Date.now();
    const renewed = this.held !== undefined;
    // Asked again while held: the same hold, with its time counted from now.
    this.held = { until: now + forMs, since: this.held?.since ?? now, by: options.by ?? this.held?.by ?? "a save" };
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => this.release("its time ran out"), forMs);
    this.holdTimer.unref();
    const queuedBehind = this.wanted > Math.max(this.applied, this.failure?.generation ?? 0);
    return { held: true, ...(renewed ? { renewed: true } : {}), ...(queuedBehind ? { queued: true } : {}), until: new Date(this.held.until).toISOString(), forMs, generation: this.workspace.generation, applied: this.applied, ...(this.failure ? { buildFailed: this.failure.generation } : {}) };
  }

  /** Lifts the hold (`POST /release`, or its own time): the generations that waited are built now, as one. */
  release(why = "released"): Record<string, unknown> {
    if (this.held) this.lastHoldEnd = why;
    const was = this.held;
    clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
    this.held = undefined;
    const queued = this.wanted > Math.max(this.applied, this.failure?.generation ?? 0);
    if (this.options.autoBuild !== false) this.pump();
    for (const waiter of this.waiters.splice(0)) waiter();
    return { released: was !== undefined, ...(was ? { heldMs: Date.now() - was.since } : this.lastHoldEnd === "its time ran out" && why === "released" ? { note: "no hold was in force: the last one lifted by itself when its time ran out" } : {}), queued };
  }

  private pump(): void {
    if (this.lock !== "open" && this.lock !== "sealing") return;
    // Held for a capture: nothing starts. The hold's lifting pumps.
    if (this.held) return;
    // The caller's own up is bringing the services up: the daemon starts nothing beside it.
    if (this.awaitingUp) return;
    // Down (sealed, then unsealed): the services are started again though no generation is new, once; a start that
    // failed is not tried again until something changes.
    const restart = this.down && !this.failure;
    if (this.building || (this.wanted <= Math.max(this.applied, this.failure?.generation ?? 0) && !restart)) return;
    // The build is of the tree as it is when it starts: the generation current then, whatever asked for it.
    const generation = this.workspace.generation;
    // Everything changed since what is applied is known, and none of it is anything a service is made from: what
    // runs is already this generation. (A generation whose changes are not known, such as one found at start, is built.)
    if (this.options.affects && !this.down && !this.failure && this.pendingPaths.size > 0 && !this.options.affects([...this.pendingPaths])) {
      this.unbuilt += 1;
      this.settle(generation, { ok: true });
      return;
    }
    this.buildingGeneration = generation;
    this.abort = new AbortController();
    // Dev mode: every changed path is known and already in the containers it concerns, and none forces a build. No
    // image is built and nothing is planned; the generation is live when each service has reloaded or restarted.
    // Run as the build in hand, so the barrier, the hold and `serviceReady` are what they are for a replace. Not
    // after a failure (what failed may be a build) unless the changes since are themselves all of that kind, which
    // `syncEdit` decides from the same pending paths; never while down.
    const began = Date.now();
    const syncing = !this.down && this.pendingPaths.size > 0 ? this.options.syncEdit?.([...this.pendingPaths], { signal: this.abort.signal, at: this.pendingSince || began, generations: Math.max(1, generation - this.applied) }) : undefined;
    this.buildingSync = Boolean(syncing);
    if (syncing) this.syncs += 1;
    else this.builds += 1;
    const healing = this.down && this.thawed && Boolean(this.options.healthBack);
    const start = healing ? this.options.healthBack : this.down ? (this.options.restartServices ?? this.options.startServices) : undefined;
    // Anything but the wait for health after a thaw makes or replaces containers: what was probed then is not these.
    this.thawProbed = undefined;
    this.lagRead = undefined;
    this.building = (syncing ?? (start ? start() : this.options.build({ signal: this.abort.signal })))
      .catch((error): BuildOutcome => ({ ok: false, lines: [error instanceof Error ? error.message : String(error)] }))
      .then(outcome => {
        this.building = undefined;
        this.abort = undefined;
        this.thawed = false;
        if (healing && outcome.ok && outcome.checked?.length) this.thawProbed = { at: Date.now(), names: [...outcome.checked] };
        // The health did not come back after a thaw: the services are started again, as for a seal that stopped them.
        if (healing && !outcome.ok) return this.pump();
        const startAfterSeal = this.down && !outcome.superseded;
        if (startAfterSeal) this.restarted = outcome;
        if (outcome.ok) {
          this.down = false;
          this.startFailed = undefined;
          this.startTries = 0;
        }
        // Before the settle, which wakes whoever waits for this generation: they read how it was made live.
        if (outcome.ok && !outcome.superseded) this.lastLive = { generation, kind: syncing && !outcome.builtInstead ? "sync" : "build", ms: Date.now() - began, at: new Date().toISOString(), ...(outcome.synced ? { synced: outcome.synced } : {}), ...(outcome.builtInstead ? { why: outcome.builtInstead } : {}) };
        if (outcome.superseded) this.superseded += 1;
        else this.settle(generation, outcome);
        if (outcome.ok && syncing) this.scheduleProduction();
        // The state feed's changes document is made again from the repository as it is now (an edit made live with no
        // build runs no `up`, which is what writes it otherwise): a moment after this, never on the edit's way.
        if (outcome.ok) refreshChangesSoon(dirname(this.options.stateDir));
        if (outcome.ok && !outcome.superseded) {
          try {
            this.options.onLive?.(this.lastLive!);
          } catch {}
        }
        // A start after a seal that failed: said in /state, and tried again by itself (a workspace an unseal opened
        // is not left down for a reason that passes; found live: a base stayed down after every fork). After the
        // last try it stays down with the reason, until something changes.
        if (startAfterSeal && !outcome.ok) {
          this.startTries += 1;
          const again = START_AGAIN_MS[this.startTries - 1];
          this.startFailed = { generation, at: new Date().toISOString(), tries: this.startTries, ...(outcome.service ? { service: outcome.service } : {}), lines: (outcome.lines ?? []).slice(-6), ...(again !== undefined ? { againInMs: again } : {}) };
          if (again !== undefined) {
            clearTimeout(this.startTimer);
            this.startTimer = setTimeout(() => {
              if (!this.down || this.lock !== "open" || this.building) return;
              // The failure on record is this start's: cleared so that the pump tries again.
              if (this.failure && this.failure.generation <= generation) this.failure = undefined;
              this.pump();
            }, again);
            this.startTimer.unref();
          }
        }
        // Changes that arrived meanwhile are one more build, of the latest: never one per change.
        this.pump();
      });
  }

  /** Records how a build of `generation` ended. Also called by the apply route of the old path (`POST /apply`). */
  /**
   * Why this daemon's own id is not in the manifest, when the write at its first start failed. "Every copy comes up
   * preparing" rests on that write: while it is missing a copy of this disk names no source, so it is said in /state
   * (`manifestUnnamed`) and tried again at every settle (each time a build or an apply ends, whether it passed or
   * failed) until it holds.
   */
  private unnamed: string | undefined;
  private nameManifest(): void {
    if (!this.options.sandbox) return;
    try {
      const manifest = this.manifest();
      if (manifest.sandboxId) return void (this.unnamed = undefined);
      this.writeManifest({ ...manifest, sandboxId: this.options.sandbox.id });
      this.unnamed = undefined;
    } catch (error) {
      this.unnamed = `this sandbox's id could not be written into its manifest (${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200)}): a copy of this disk would name no source; tried again each time a build or an apply ends`;
    }
  }

  settle(generation: number, outcome: BuildOutcome): void {
    if (this.unnamed) this.nameManifest();
    // Whatever was applied, the stack a recorded check saw may not be the one that runs now: the next check is a real run.
    this.forgetCheck();
    // The production set never outlives its generation: a newer one has been made live (or has failed), and the
    // set is taken down now, after that edit's own sync or build has ended and without anybody waiting for it.
    if (this.besideOf && generation > this.besideOf.generation) void this.endBeside();
    if (outcome.ok) {
      // What the router saw of the version before is not this version's: errors are counted since it went live.
      if (generation > this.applied) {
        this.seenErrors.clear();
        this.appliedAt = Date.now();
      }
      this.applied = Math.max(this.applied, generation);
      // What was pending is applied, unless the tree moved on while it was being built.
      if (this.workspace.generation <= generation) {
        this.pendingPaths.clear();
        this.pendingAt.clear();
      } else {
        // The tree moved on: what this generation held is applied and is not done again with what came since (found
        // live: an install run for one edit was run again for the next, which had touched another file).
        for (const [path, raised] of this.pendingAt) {
          if (raised.generation > generation) continue;
          this.pendingAt.delete(path);
          this.pendingPaths.delete(path);
        }
        if (this.pendingAt.size) this.pendingSince = Math.min(...[...this.pendingAt.values()].map(raised => raised.at));
      }
      if (this.failure && this.failure.generation <= generation) this.failure = undefined;
    } else if (generation >= (this.failure?.generation ?? 0)) this.failure = { generation, ...(outcome.service ? { service: outcome.service } : {}), lines: (outcome.lines ?? []).slice(-40) };
    try {
      mkdirSync(this.options.stateDir, { recursive: true });
      const temp = `${this.stateFile}.tmp-${process.pid}`;
      writeFileSync(temp, `${JSON.stringify({ applied: this.applied, ...(this.failure ? { failure: this.failure } : {}) })}\n`);
      renameSync(temp, this.stateFile);
    } catch {}
    this.publishNow();
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /**
   * The lock (design 4.3). Reads are served in every state but `preparing` and `failed`.
   *
   * It is on disk as well as here, by construction (every assignment writes it): a daemon that takes this one's
   * place (rlocal's own code changed) or starts after this one crashed comes up in the state this one was in,
   * before it listens. `preparing` and `failed` are in the manifest; `sealing`, `sealed`, `closing` and "the
   * workload is down" are in `lock.json`, with the paths changed while sealed, under the sandbox's id (a copy of a
   * sealed disk is another sandbox: it is not sealed by the file, it is `preparing` by the manifest).
   */
  private lockNow: LockState = "open";
  get lock(): LockState {
    return this.lockNow;
  }
  set lock(next: LockState) {
    const was = this.lockNow;
    this.lockNow = next;
    this.keepLock(was !== next);
    if (next !== "sealed" && next !== "sealing" && was !== next && (this.heldReplies.size || this.options.quietDir)) this.writeHeldReplies();
  }
  private started = false;
  /** Whether the lock file already says "sealed" with a holder: under a quiet seal it is then not written again. */
  private sealedWritten = false;
  /** Set when this daemon found a seal that another daemon began and did not finish: what it did about it, for /state. */
  private interrupted: string | undefined;

  private lockFile(): string {
    return join(this.options.stateDir, "lock.json");
  }

  /** Writes the lock, "down" and what changed while sealed; removes the file when there is nothing a successor must know. */
  private keepLock(changed = false): void {
    if (!this.started) return;
    // Under a quiet seal only a change of the lock itself is written (the seal being taken, the seal taken): a
    // holder that joins or leaves a seal still held is in memory until the lock next changes.
    const aside = !changed && this.lockNow === "sealed" && this.sealedWritten && Boolean(this.options.quietDir);
    if (!aside) this.sealedWritten = this.lockNow === "sealed" && this.sealers.size > 0;
    try {
      const held = this.lockNow === "sealing" || this.lockNow === "sealed" || this.lockNow === "closing";
      // The lock is written to the disk again: what was kept aside under a quiet seal is no longer the newer word.
      if (!aside && this.options.quietDir) rmSync(join(this.options.quietDir, "lock.json"), { force: true });
      if (!held && !this.downNow && !this.frozenNow) return void rmSync(this.lockFile(), { force: true });
      const file = aside ? join(this.options.quietDir!, "lock.json") : this.lockFile();
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.tmp-${process.pid}`;
      writeFileSync(temp, `${JSON.stringify({ sandbox: this.options.sandbox?.id ?? "", lock: held ? this.lockNow : "open", down: this.downNow, ...(this.frozenNow ? { kind: "freeze", frozen: true, durable: this.durable } : {}), ...(this.sealers.size ? { holders: [...this.sealers].map(([token, holder]) => ({ token, ...holder })) } : {}), sinceSeal: [...this.sinceSeal].sort(), at: new Date().toISOString() })}\n`);
      renameSync(temp, file);
    } catch {}
  }

  /** At start, before anything is served: the state the daemon before this one was in. */
  private takeLock(): void {
    let kept: { sandbox?: string; lock?: LockState; down?: boolean; frozen?: boolean; durable?: string[]; sinceSeal?: string[]; holders?: Array<{ token?: string; by?: string; since?: number; until?: number }> } | undefined;
    try {
      kept = JSON.parse(readFileSync(this.lockFile(), "utf8")) as typeof kept;
    } catch {}
    // A quiet seal's lock, kept aside by the daemon before this one: the newer word on the same seal of the same
    // sandbox (its holders as they last were). Never taken over a disk that says anything but "sealed".
    if (this.options.quietDir && kept?.lock === "sealed") {
      try {
        const aside = JSON.parse(readFileSync(join(this.options.quietDir, "lock.json"), "utf8")) as NonNullable<typeof kept> & { at?: string };
        if (aside.lock === "sealed" && (aside.sandbox ?? "") === (kept.sandbox ?? "") && String(aside.at ?? "") >= String((kept as { at?: string }).at ?? "")) kept = aside;
      } catch {}
    }
    this.started = true;
    if (!kept) return;
    // Another sandbox's (this disk is a copy), or a state the manifest decides (`preparing`, `failed`): not taken.
    if ((kept.sandbox ?? "") !== (this.options.sandbox?.id ?? "") || this.lockNow !== "open") return void (this.lockNow === "open" ? rmSync(this.lockFile(), { force: true }) : undefined);
    for (const path of kept.sinceSeal ?? []) this.sinceSeal.add(path);
    this.downNow = kept.down === true;
    // Frozen containers stay frozen whatever becomes of the daemon: the successor knows, and its unseal thaws them.
    this.frozenNow = kept.frozen === true;
    // And what that freeze made durable, for the successor's /state.
    if (this.frozenNow && Array.isArray(kept.durable)) this.durable = kept.durable.map(String);
    if (kept.lock === "sealed" || kept.lock === "closing") this.lockNow = kept.lock;
    // The seal's holders, as the daemon before this one knew them: each still lifts its own, and one whose time has
    // passed lapses at once (the timer is armed at the first look).
    if (kept.lock === "sealed") {
      for (const holder of kept.holders ?? []) this.sealers.set(String(holder.token ?? ""), { by: String(holder.by ?? "a take"), since: Number(holder.since) || Date.now(), ...(Number(holder.until) > 0 ? { until: Number(holder.until) } : {}) });
      this.armSealers();
    }
    if (kept.lock === "sealing") {
      // A seal was begun and its daemon went before it ended: nobody was told "sealed", so it is not. Containers
      // may be stopped: the workspace is open and the services are started again, as after an unseal.
      this.downNow = true;
      this.interrupted = "a seal was in progress when the daemon before this one went: it was not completed, the workspace is open and its services are being started again";
    }
    this.keepLock();
  }
  /** While `preparing` or `failed`: the ready step in hand, and why it could not be completed. */
  step: { n: number; what: string; reason?: string; damaged?: true } | undefined;
  /** Paths whose content changed while sealed or closing: nothing stops a process in the machine writing a file. */
  private readonly sinceSeal = new Set<string>();
  private inFlight = 0;
  private runsInFlight = 0;
  /** While a seal waits before it can begin: since when. What it waits for is read when asked (`inHand`). */
  private sealWaitSince: number | undefined;

  /** What a seal has to wait for before it can begin, in words; undefined when nothing is in hand. */
  private inHand(): string | undefined {
    const edits = this.inFlight - this.runsInFlight;
    const parts = [
      this.building ? `generation ${this.buildingGeneration} is being built and applied` : "",
      this.runsInFlight > 0 ? `${this.runsInFlight} command${this.runsInFlight === 1 ? " is" : "s are"} running through /run (a call returns at its own time limit; the command goes on)` : "",
      edits > 0 ? `${edits} edit${edits === 1 ? " is" : "s are"} being answered` : "",
    ].filter(Boolean);
    return parts.length ? parts.join("; ") : undefined;
  }
  private headMoved: string | undefined;

  private manifestFile(): string {
    return join(this.options.stateDir, "manifest.json");
  }

  manifest(): Manifest {
    try {
      return JSON.parse(readFileSync(this.manifestFile(), "utf8")) as Manifest;
    } catch {
      return {};
    }
  }

  /**
   * A save that is not under a seal (the automatic one) is about to be taken of this disk: the manifest names this
   * sandbox, so a sandbox started from the save comes up `preparing` and the ready procedure is its one path to a
   * running container (decision copy-always-preparing). The daemon writes its own file: the saver asks, by this
   * route, before its last sync. Not answered by a copy that is not ready (503 before this is reached): its manifest
   * names its source and must go on doing so.
   */
  saved(): { ok: boolean; sandboxId?: string; reason?: string } {
    const id = this.options.sandbox?.id;
    if (!id) return { ok: false, reason: "this daemon is not one of a sandbox: it has no id to write" };
    try {
      const was = this.manifest();
      if (was.sandboxId !== id) this.writeManifest({ ...was, sandboxId: id });
      // The turns in flight now are the save's: a copy does not take them for orphans.
      recordTurnsAtSave(this.options.stateDir, id, this.options.carried ?? {});
      return { ok: true, sandboxId: id };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private writeManifest(next: Manifest): void {
    mkdirSync(this.options.stateDir, { recursive: true });
    const temp = `${this.manifestFile()}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(temp, this.manifestFile());
  }

  private git(args: string[]): { ok: boolean; out: string; err: string } {
    const ran = spawnSync("git", ["-C", this.options.root, ...args], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    return { ok: ran.status === 0, out: (ran.stdout ?? "").trim(), err: (ran.stderr ?? "").trim() };
  }

  private gitLocks(): string[] {
    const dir = join(this.options.root, ".git");
    const found: string[] = [];
    const walk = (directory: string, depth: number) => {
      let names: string[] = [];
      try {
        names = readdirSync(directory);
      } catch {
        return;
      }
      for (const name of names) {
        const path = join(directory, name);
        if (name.endsWith(".lock")) found.push(path);
        else if (depth < 6 && (name === "refs" || directory !== dir) && statSync(path, { throwIfNoEntry: false })?.isDirectory()) walk(path, depth + 1);
      }
    };
    walk(dir, 0);
    return found;
  }

  private async until(done: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (!done()) {
      if (Date.now() >= deadline) return false;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return true;
  }

  /**
   * `services`: for each routed service, the generation its live replicas run (what the router's hold labels its
   * answers with). While a generation is being applied, a service whose new replicas are up already, or that the
   * generation does not rebuild, is at it before the generation as a whole is "applied": tools can then say
   * "4 is building; api is at 4" and agree with the router.
   */
  private servicesState(): { services?: Record<string, number> } {
    const names = this.options.services?.() ?? [];
    return names.length ? { services: Object.fromEntries([...names].sort().map(name => [name, this.liveOf(name)])) } : {};
  }

  /**
   * Per service, what it runs (`modes`: "dev server", "restarts on edit" or "production image", how that was chosen,
   * and a dev server that failed after an edit with its last lines), and how the last generation was made live.
   */
  private modesState(): Record<string, unknown> {
    const modes = this.options.modes?.();
    const plan = this.options.plan?.();
    return { ...(plan ? { plan } : {}), ...(modes && Object.keys(modes).length ? { modes } : {}), ...(this.lastLive ? { lastLive: this.lastLive } : {}), ...this.productionState() };
  }

  /** The lock, the ready step in hand, the manifest, and what changed while sealed or closing. */
  state(): Record<string, unknown> {
    // What the last ready procedure took the data to be: said after ready too, not only in step 7's sentence.
    let data: Manifest["data"];
    try {
      data = this.manifest().data;
    } catch {}
    return { lock: this.lock, ...(data ? { data } : {}), ...(this.down ? { down: true } : {}), ...(this.awaitingUp ? (this.awaitingUp.failed ? { bringUpFailed: this.awaitingUp.failed, notReady: this.notUpYet() } : { awaitingUp: { since: new Date(this.awaitingUp.since).toISOString() }, notReady: this.notUpYet() }) : {}), ...(this.frozen ? { frozen: { durable: this.durable } } : {}), ...(this.sealers.size ? { sealHolders: this.sealersSaid() } : {}), ...(this.lapsed.length ? { sealLapsed: this.lapsed.map(row => ({ by: row.by, ...(row.token ? { token: row.token.slice(0, 12) } : {}), at: new Date(row.at).toISOString() })) } : {}), ...(this.fellBack && this.lock === "sealed" ? { sealFellBack: this.fellBack } : {}), ...this.notStartedState(), ...(this.unnamed ? { manifestUnnamed: this.unnamed } : {}), ...(this.recordLost ? { checkRecordLost: this.recordLost } : {}), ...this.guardState(), ...(this.lock === "sealing" && this.sealWaitSince !== undefined && this.inHand() ? { sealing: { waitingFor: this.inHand()!, forMs: Date.now() - this.sealWaitSince } } : {}), ...(this.down && this.startFailed ? { startFailed: this.startFailed } : {}), ...this.servicesState(), ...(this.held ? { hold: { until: new Date(this.held.until).toISOString(), by: this.held.by, forMs: Date.now() - this.held.since, queued: this.wanted > Math.max(this.applied, this.failure?.generation ?? 0) } } : {}), ...(this.interrupted ? { interrupted: this.interrupted } : {}), ...(this.carriedState() ? { carried: this.carriedState() } : {}), loop: { ...this.loopLag(), snapshotMs: this.snapshotMs, ...(slowSyncCalls().length ? { blocks: slowSyncCalls() } : {}) }, ...(this.options.session ? { alive: { session: this.options.session(), ...this.workInHand() } } : {}), clients: this.clients.length, ...(this.sessionAsks.asked ? { sessionAsks: this.sessionAsks } : {}), ...this.modesState(), builds: { started: this.builds, superseded: this.superseded, unbuilt: this.unbuilt, synced: this.syncs, ...(this.building ? { building: this.buildingGeneration } : {}) }, ...(this.building && this.options.machine?.() ? { machine: this.options.machine() } : {}), ...this.homeState(), holds: { ...this.holds }, ...(this.options.mark ? { router: { local: this.router.local, publicHeld: this.router.publicHeld, publicUnheld: this.router.publicUnheld, stale: this.router.stale, unheldWhilePending: this.router.unheldWhilePending, ...(this.router.daemonGone ? { daemonGone: this.router.daemonGone } : {}), ...(this.router.staleSamples.length ? { staleSamples: this.router.staleSamples } : {}), errors: [...this.seenErrors.values()].reduce((sum, row) => sum + row.count, 0) } } : {}), ...(this.step ? { step: this.step } : {}), manifest: this.manifest(), ...(this.lastSnapshot?.error ? { snapshotFailed: { generation: this.lastSnapshot.generation, error: this.lastSnapshot.error } } : {}), ...this.verifiedState(), ...(this.options.teardown?.() ? { teardown: this.options.teardown() } : {}), ...(this.headMoved ? { headMoved: this.headMoved } : {}), ...(this.sinceSeal.size ? { changedWhileSealed: [...this.sinceSeal].sort() } : {}) };
  }

  // ---- who holds the seal (decision one-manifest-per-take): takes of this disk may overlap ----

  /**
   * The seal's holders, by token ("" is the one holder of every asker that names no token: as before this, asking
   * again is the same holder and one unseal lifts it). The base stays sealed from the first holder taken to the
   * last one released: a seal asked while it is sealed JOINS, and one holder's unseal never thaws the base under
   * another. A holder with a token has a time (`until`): one whose client died lapses and is said, and if it was
   * the last the base is opened, so a dead client leaves neither a sealed machine nor a holder nobody can release.
   * Kept in lock.json with the lock, so a successor daemon knows them.
   */
  private readonly sealers = new Map<string, { by: string; since: number; until?: number }>();
  /** Holders whose time ran out, newest last (at most ten): a take whose holder lapsed was not sealed to its end. */
  private readonly lapsed: Array<{ token: string; by: string; at: number }> = [];
  private sealerTimer: NodeJS.Timeout | undefined;

  private holdSeal(options: { token?: string; by?: string; forMs?: number }, now = Date.now()): void {
    const token = safeId(options.token ?? "") ?? "";
    const was = this.sealers.get(token);
    const forMs = Math.max(1000, Math.min(options.forMs ?? SEAL_HOLDER_MS, SEAL_HOLDER_MAX_MS));
    // Asked again by the same holder: the same holder, its time counted from now.
    this.sealers.set(token, { by: options.by ?? was?.by ?? (token ? "a take" : "an asker that named no token"), since: was?.since ?? now, ...(token ? { until: now + forMs } : {}) });
    this.keepLock();
    this.armSealers();
  }

  private sealersSaid(): Array<{ by: string; token?: string; since: string; until?: string }> {
    return [...this.sealers].map(([token, holder]) => ({ by: holder.by, ...(token ? { token: token.slice(0, 12) } : {}), since: new Date(holder.since).toISOString(), ...(holder.until ? { until: new Date(holder.until).toISOString() } : {}) }));
  }

  private armSealers(): void {
    clearTimeout(this.sealerTimer);
    this.sealerTimer = undefined;
    const next = Math.min(Infinity, ...[...this.sealers.values()].map(holder => holder.until ?? Infinity));
    if (!Number.isFinite(next)) return;
    this.sealerTimer = setTimeout(() => void this.lapseSealers(), Math.max(0, next - Date.now()) + 5);
    this.sealerTimer.unref();
  }

  /** Holders whose time has run out go, and are said; the last one gone opens the base, as its own unseal would. */
  private async lapseSealers(now = Date.now()): Promise<void> {
    let gone = 0;
    for (const [token, holder] of [...this.sealers]) {
      if (holder.until === undefined || holder.until > now) continue;
      this.sealers.delete(token);
      this.lapsed.push({ token, by: holder.by, at: now });
      if (this.lapsed.length > 10) this.lapsed.shift();
      gone += 1;
    }
    this.armSealers();
    if (gone === 0) return;
    this.keepLock();
    if (this.sealers.size === 0 && this.lock === "sealed") await this.unseal({ lapse: true }).catch(() => undefined);
  }

  /** Writes a take's manifest under the seal in force. Never throws: what went wrong is the answer. */
  private async takeManifest(take: Take): Promise<TakeWritten> {
    if (!this.options.writeTake) return { ok: false, file: "", reason: "this daemon cannot write a take's manifest: run the shell as before", totalMs: 0, stillLookS: 1 };
    try {
      return await this.options.writeTake(take, { frozen: this.frozen });
    } catch (error) {
      return { ok: false, file: "", reason: (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200), totalMs: 0, stillLookS: 1 };
    }
  }

  /**
   * `POST /take-check { kind, token, stores? }`: the source's after-check of one take, once the platform has
   * acknowledged its capture. Nothing vouched moved since the take's mark and no container of a store ran
   * (`whole=ok`), or what did (`whole=<why>`): the client's own shell and words, run here. That take's file and
   * mark are removed whatever the answer; no other take's is read or touched. Answered at any lock.
   */
  private async takeCheck(body: unknown): Promise<Record<string, unknown>> {
    const { take, error } = takeOf(body);
    if (!take) return { ok: false, error };
    if (!this.options.checkTake) return { ok: false, error: "this daemon cannot check a take: run the shell as before" };
    try {
      return { ...(await this.options.checkTake(take)) };
    } catch (failed) {
      return { ok: false, error: (failed instanceof Error ? failed.message : String(failed)).split("\n")[0]!.slice(0, 200) };
    }
  }

  /**
   * Seal (design 4.4), for a fork or a save: requests in flight and the build are waited for, no git process is
   * running, the work in progress is committed, the workload containers are stopped and removed, HEAD, branch and
   * generation are recorded, and the disk is synced. If a container will not stop, the lock reopens and the answer
   * names it.
   */
  async seal(options: { waitMs?: number; kind?: "stop" | "freeze"; token?: string; by?: string; forMs?: number; take?: Take } = {}): Promise<{ ok: boolean; reason?: string; container?: string; manifest?: Manifest; snapshot?: SnapshotResult; frozen?: { durable: string[] }; fellBack?: string; steps?: StepTime[]; joined?: true; holders?: ReturnType<WorkspaceCore["sealersSaid"]>; take?: TakeWritten; parts?: { freeze?: FreezeMs; take?: TakeMs; seal?: SealMarks } }> {
    // The seal's own marks (epoch ms): entered, the wait for another seal being taken, the counted steps' sum, returned.
    const enteredAt = Date.now();
    const takeMs = (written: TakeWritten): TakeMs => ({ ...(written.stillMs !== undefined ? { stillMs: written.stillMs } : {}), ...(written.wholeMs !== undefined ? { wholeMs: written.wholeMs } : {}), totalMs: written.totalMs, ...(written.split ? { split: written.split } : {}) });
    // Another seal is being taken right now: this one waits for THAT seal to end and joins it (or, if it was given
    // up, takes its own). It never waits for the other holder to release.
    if (this.lock === "sealing") await this.until(() => this.lock !== "sealing", options.waitMs ?? 10 * 60_000);
    const sealingWaitMs = Date.now() - enteredAt;
    // Sealed already (by another take, or by this asker before): joined. The base is as that seal left it, whatever
    // kind this one asked for, and stays so until the last holder releases.
    if (this.lock === "sealed") {
      this.holdSeal(options);
      // A take that joins writes its own manifest too: the base is as still for it as for the take that sealed.
      const written = options.take ? await this.takeManifest(options.take) : undefined;
      return { ok: true, manifest: this.manifest(), joined: true, ...(this.frozen ? { frozen: { durable: this.durable } } : {}), ...(this.fellBack ? { fellBack: this.fellBack } : {}), holders: this.sealersSaid(), ...(written ? { take: written } : {}), parts: { ...(written ? { take: takeMs(written) } : {}), seal: { enteredAt, sealingWaitMs, stepsMs: 0, returnedAt: Date.now() } } };
    }
    if (this.lock !== "open") return { ok: false, reason: `the workspace is ${this.lock}` };
    this.sinceSeal.clear();
    this.lock = "sealing";
    const steps: StepTime[] = [];
    const did = stepTimer("seal", steps);
    const reopen = (reason: string, container?: string) => {
      this.lock = "open";
      for (const waiter of this.waiters.splice(0)) waiter();
      return { ok: false, reason, ...(container ? { container } : {}), steps };
    };
    // What is in hand is finished first, and said while it is waited for: /state answers during a seal, and a seal
    // that a person asked for is not silent (`sealing.waitingFor`). The step's line keeps what it waited for.
    const waitedFor = this.inHand();
    const waitMs = options.waitMs ?? 10 * 60_000;
    this.sealWaitSince = Date.now();
    const free = await this.until(() => this.inFlight === 0 && !this.building, waitMs);
    const stillInHand = this.inHand();
    this.sealWaitSince = undefined;
    if (!free) return reopen(`${stillInHand ?? "a request"} did not finish in ${Math.round(waitMs / 1000)} s: the seal was given up and the workspace is open`);
    did(`requests in flight and the build in hand${waitedFor ? ` (waited for: ${waitedFor})` : ""}`);
    // A seal builds nothing and changes no mode: the copy starts on its dev servers, as this workspace runs, and a
    // production image that is already built travels with the disk. The production set, if one is up beside the
    // dev servers, is taken down first: Docker's state is not vouched for in a copy, and the stores it shares are
    // about to be stopped or frozen. (So a check asked after the seal is a real run, not the record's.)
    await this.promoting?.catch(() => undefined);
    if (this.options.beside && (this.besideOf || this.besideEnding)) {
      await this.endBeside();
      did("the production set beside the dev servers taken down");
    }
    await this.workspace.flush();
    did("flush");
    if (!(await this.until(() => this.gitLocks().length === 0, 10_000))) return reopen(`a git process holds ${this.gitLocks()[0]?.replace(`${this.options.root}/`, "")}`);
    const taken = await this.takeSnapshot();
    did("snapshot");
    // A copy taken now would hold the work as files only, and its export would miss it: no seal over a failed snapshot.
    if (taken.error) return reopen(`the work in progress could not be committed (${taken.error})`);
    // What the snapshot holds is not "changed while sealed": only what is written from here on.
    this.sinceSeal.clear();
    // One seal may say its own kind (`/seal { kind }`: a measurement of the two on one base); otherwise the daemon's.
    let freeze = (options.kind ?? this.options.sealKind?.()) === "freeze" && this.options.freezeServices ? this.options.freezeServices : undefined;
    const stop = async (): Promise<{ ok: boolean; container?: string; detail?: string }> => (this.options.stopServices ? await this.options.stopServices().catch(error => ({ ok: false, container: String(error) })) : { ok: true });
    let stopped: { ok: boolean; container?: string; detail?: string; durable?: string[]; notDurable?: string[]; ms?: FreezeMs } = freeze ? await freeze().catch(error => ({ ok: false, container: String(error) })) : await stop();
    // Correct before fast: a store that could not be made durable (its command failed, or it is a store no
    // command is known for) is never frozen as it is. The whole workload is thawed and stopped cleanly, as a seal
    // under RLOCAL_SEAL=stop does, and the reply and /state say so.
    this.fellBack = undefined;
    if (freeze && stopped.notDurable?.length) {
      this.fellBack = `not frozen: ${stopped.notDurable.join("; ")}. The workload was stopped and removed instead, as a stop seal does`;
      did(`freeze: ${this.fellBack}`);
      await this.options.thawServices?.().catch(() => undefined);
      freeze = undefined;
      stopped = await stop();
    }
    did(freeze ? `freeze the workload containers (the stores made durable first: ${(stopped.durable ?? []).join("; ") || "none"})` : "stop and remove the workload containers");
    if (!stopped.ok) {
      const { container, detail } = stopped;
      // A freeze that did not take is undone: nothing is left frozen under an open lock.
      if (freeze) await this.options.thawServices?.().catch(() => undefined);
      return reopen(`${container ?? "a container"} would not ${freeze ? "freeze" : "stop"}${detail ? ` (${detail})` : ""}`, container);
    }
    this.durable = freeze ? (stopped.durable ?? []) : [];
    const head = this.git(["rev-parse", "-q", "--verify", "HEAD"]);
    const manifest: Manifest = { ...this.manifest(), ...(this.options.sandbox ? { sandboxId: this.options.sandbox.id } : {}), branch: taken.branch, ...(head.ok ? { head: head.out } : {}), generation: this.workspace.generation, sealedAt: new Date().toISOString() };
    this.writeManifest(manifest);
    // With it, the turns in flight at this moment (a save asked from inside catches its own): a copy's settle reads them.
    if (this.options.sandbox) recordTurnsAtSave(this.options.stateDir, this.options.sandbox.id, this.options.carried ?? {});
    did("manifest");
    // Before the lock says sealed, so that the file never says "sealed" without saying which kind.
    if (freeze) this.frozen = true;
    else this.down = true;
    this.forgetCheck();
    this.lock = "sealed";
    this.upAgain.clear();
    this.restarted = undefined;
    this.holdSeal(options);
    // The sync is the seal's LAST write of its own (decision seal-quiet): the lock file that says "sealed", its
    // kind and its holder, and the check record, are written before it, not after. They used to follow it, and
    // reached the disk only by whatever flushed next; a copy's daemon reads exactly those files.
    (this.options.sync ?? (() => void spawnSync("sync", [], { stdio: "ignore" })))();
    did("sync");
    // The take's own manifest, last, under the seal just taken (decision take-steps-in-the-daemon). A manifest that
    // could not be written does not undo the seal: the answer says so (`take.ok`), and its asker lifts its hold.
    let written: TakeWritten | undefined;
    if (options.take) {
      written = await this.takeManifest(options.take);
      did(`the take's manifest (${written.ok ? `${written.file.split("/").pop()}: still ${written.stillMs ?? "?"} ms, syncs and manifest ${written.wholeMs ?? "?"} ms` : `NOT written: ${written.reason}`})`);
    }
    // The seal's own parts for whoever splits its time: the freeze by its Docker calls, the take's manifest by its wait and its writing.
    // And the seal's marks: nothing is awaited between `enteredAt` and the first counted step but `sealingWaitMs`,
    // and nothing after the last one, so `enteredAt + sealingWaitMs + stepsMs` is `returnedAt` to the millisecond's rounding.
    const parts = { ...(freeze && stopped.ms ? { freeze: stopped.ms } : {}), ...(written ? { take: takeMs(written) } : {}), seal: { enteredAt, sealingWaitMs, stepsMs: steps.reduce((sum, step) => sum + step.ms, 0), returnedAt: Date.now() } };
    return { ok: true, manifest, snapshot: taken, ...(freeze ? { frozen: { durable: this.durable } } : {}), ...(this.fellBack ? { fellBack: this.fellBack } : {}), steps, holders: this.sealersSaid(), ...(written ? { take: written } : {}), parts };
  }

  /**
   * Lifts a seal: the workspace is open for edits at once, and what changed while sealed is listed. The services are
   * started again BEHIND the answer, as a build is: until they are up, whatever needs them waits exactly as it waits
   * for a pending generation (a run and a check at the barrier, a request at the router's hold, each service let go
   * as it comes up), and a start that fails is reported as a failed build is. `wait: true` answers only when the
   * start has ended, with how it ended.
   */
  async unseal(options: { wait?: boolean; token?: string; force?: boolean; lapse?: boolean } = {}): Promise<{ ok: boolean; reason?: string; changedWhileSealed?: string[]; started?: BuildOutcome & { pending?: boolean }; steps?: StepTime[]; stillSealed?: true; lapsed?: true; holders?: ReturnType<WorkspaceCore["sealersSaid"]> }> {
    const token = safeId(options.token ?? "") ?? "";
    // A holder whose time ran out is told so, whatever the lock is now: its take was not sealed to its end.
    const ranOut = token ? this.lapsed.find(row => row.token === token) : undefined;
    if (ranOut) return { ok: false, lapsed: true, reason: `this holder's time ran out at ${new Date(ranOut.at).toISOString()} and it was released then: the base may have been opened under its take since, which is not vouched for by this seal`, holders: this.sealersSaid() };
    if (this.lock !== "sealed") return { ok: false, reason: `the workspace is ${this.lock}, not sealed` };
    // One holder releases its own hold, never another's (`force`: a person's word lifts them all; `lapse`: the
    // last holder's time ran out, and nobody holds).
    if (options.force) this.sealers.clear();
    else if (!options.lapse && this.sealers.size > 0) {
      if (!this.sealers.has(token)) return { ok: false, reason: `the seal is held by ${this.sealers.size === 1 ? "another take" : `${this.sealers.size} other takes`} (${this.sealersSaid().map(holder => holder.by).join(", ")}): it is not this asker's to lift; each lifts its own, or its time runs out`, holders: this.sealersSaid() };
      this.sealers.delete(token);
    }
    this.armSealers();
    if (this.sealers.size > 0) {
      this.keepLock();
      return { ok: true, stillSealed: true, holders: this.sealersSaid() };
    }
    const steps: StepTime[] = [];
    const did = stepTimer("unseal", steps);
    // A frozen workload is thawed before the workspace opens. A container that is not running afterwards (it died
    // or was killed while frozen), or a thaw that failed, is handled as "down": the services are started again.
    if (this.frozen) {
      const thawed = this.options.thawServices ? await this.options.thawServices().catch(error => ({ ok: false, missing: [] as string[], detail: String(error) })) : { ok: true, missing: [] as string[] };
      did(`unfreeze the workload containers${thawed.missing?.length ? ` (not running afterwards: ${thawed.missing.join(", ")}: the services are started again)` : ""}${thawed.ok ? "" : ` (FAILED: ${thawed.detail ?? "unknown"}: the services are started again)`}`);
      // Thawed and all there: still "down" until Docker's health is back, so the barrier and the router's hold stay.
      this.thawed = thawed.ok && !thawed.missing?.length && Boolean(this.options.healthBack);
      if (!thawed.ok || thawed.missing?.length || this.thawed) this.down = true;
      this.frozen = false;
    }
    const changed = [...this.sinceSeal].sort();
    this.sinceSeal.clear();
    this.lock = "open";
    this.lastWork = Date.now();
    this.wanted = Math.max(this.wanted, this.workspace.generation);
    this.startTries = 0;
    this.startFailed = undefined;
    // A failure on record from before the seal is not this start's: it must not keep the start from being made.
    if (this.down && this.failure && this.failure.generation <= this.workspace.generation) this.failure = undefined;
    this.pump();
    for (const waiter of this.waiters.splice(0)) waiter();
    did("open");
    let started: BuildOutcome & { pending?: boolean } = { ok: false, pending: true };
    const healing = this.thawed;
    if (options.wait) {
      await this.until(() => !this.building && (!this.down || Boolean(this.failure)), 30 * 60_000);
      started = this.restarted ?? { ok: !this.down };
      did(healing ? "wait for the thawed containers' health" : "start services");
    }
    return { ok: true, started, ...(changed.length ? { changedWhileSealed: changed } : {}), steps };
  }

  /** Set by destroy, never left: edits and runs are refused, reads are served. */
  closing(): { lock: LockState } {
    this.sinceSeal.clear();
    this.lock = "closing";
    for (const waiter of this.waiters.splice(0)) waiter();
    return { lock: this.lock };
  }

  /**
   * The ready procedure (design 5.2), run when the sandbox id this daemon is given differs from the manifest's: this
   * disk is a copy. Every step can be run again (a daemon killed after any step is finished by the next caller); a
   * step that cannot be completed ends in `failed`, which is terminal. Nothing is served and nothing runs until it
   * is through: `preparing` refuses every request.
   */
  async ready(options: { kind?: "fork" | "restore"; id?: string; branch?: string; data?: DataIs; freshData?: boolean; start?: boolean } = {}): Promise<Record<string, unknown>> {
    const kind = options.kind ?? "fork";
    const id = options.id ?? this.options.sandbox?.id ?? "";
    const was = this.manifest();
    if (this.lock === "failed") return this.state();
    if (id && was.sandboxId === id && !was.preparing && this.lock !== "preparing") return this.state();
    this.lock = "preparing";
    // On disk before anything is done: a daemon killed mid-way is replaced by one that knows it is not ready.
    this.writeManifest({ ...was, preparing: true });
    const fail = (n: number, what: string, reason: string) => {
      this.lock = "failed";
      this.step = { n, what, reason };
      try {
        this.writeManifest({ ...this.manifest(), failed: { n, what, reason } });
      } catch {}
      return this.state();
    };
    const steps: StepTime[] = [];
    const did = stepTimer("ready", steps);
    // First of all, the settle (docs/decisions.md "copy-settle-2"): what the disk carried that can act or hold by
    // itself is cleared before anything else is done with it. The same step ran when this daemon started, so here
    // it usually finds the disk settled already and says what that settle cleared.
    try {
      const settled = this.settleNow(id);
      const earlier = settled.copy ? undefined : lastSettle(this.options.stateDir, id);
      did(`settle what the copy carried${earlier ? " (done when the daemon started)" : ""}: ${(settled.copy ? settled.cleared : (earlier?.cleared ?? [])).join("; ") || "nothing"}`);
    } catch (error) {
      return fail(0, SETTLE_STEP, error instanceof Error ? error.message : String(error));
    }
    // Naming a step closes the one before it.
    const at = (n: number, what: string) => {
      if (this.step && this.step.n < n) did(`${this.step.n}. ${this.step.what}`);
      this.step = { n, what };
    };
    this.step = undefined;
    at(1, "remove workload containers without starting them");
    const removed = this.options.removeContainers ? await this.options.removeContainers().catch(error => ({ ok: false, detail: String(error) })) : { ok: true };
    if (!removed.ok) {
      const detail = (removed as { detail?: string }).detail ?? "a container could not be removed";
      // The kernel's word for a filesystem it will not trust is not "a container could not be removed": this disk
      // is damaged, whatever was vouched of its trees, and it is said so. Still a failure: nothing here mends a disk.
      const damage = DISK_DAMAGE.exec(detail)?.[0]?.toLowerCase();
      if (!damage) return fail(1, this.step!.what, detail);
      const failed = fail(1, this.step!.what, `this disk's filesystem is damaged (the kernel says "${damage}" of the engine's own directory): it was not whole when it was taken, whatever its manifest vouches of the trees it names, and it cannot be made ready. Destroy this sandbox and start again without this capture; the work is in the exported branch. The engine said: ${detail}`);
      // For a caller that decides by a field, not by the words: the remedy is another disk, not another try.
      this.step = { ...this.step!, damaged: true };
      return { ...failed, step: this.step };
    }
    at(2, "install the isolation guard and verify it");
    const guard = this.options.installGuard ? await this.options.installGuard().catch(error => ({ ok: false, detail: String(error) })) : { ok: true };
    if (!guard.ok) return fail(2, this.step!.what, (guard as { detail?: string }).detail ?? "the guard could not be installed");
    at(3, "remove stale git lock files");
    try {
      for (const lock of this.gitLocks()) rmSync(lock, { force: true });
    } catch (error) {
      return fail(3, this.step!.what, String(error));
    }
    at(4, "git status succeeds and HEAD resolves");
    const status = this.git(["status", "--porcelain"]);
    const head = this.git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]);
    if (!status.ok || !head.ok) return fail(4, this.step!.what, (status.err || head.err || "the repository cannot be read").split("\n")[0]!.slice(0, 200));
    at(5, "compare HEAD with the HEAD recorded at the seal");
    this.headMoved = was.head && was.head !== head.out ? `HEAD moved after the seal: ${was.head.slice(0, 12)} → ${head.out.slice(0, 12)}` : undefined;
    at(6, kind === "fork" ? "create this fork's own branch at HEAD and switch to it" : "keep the branch");
    let branch = this.git(["symbolic-ref", "--short", "-q", "HEAD"]).out;
    if (kind === "fork") {
      const wanted = options.branch ?? `${was.branch || branch || "work"}-${(id || "fork").slice(0, 8)}`;
      if (branch !== wanted) {
        // `git switch -c` keeps modified and untracked files. Run again after a kill, the branch exists already: switch to it.
        const made = this.git(["switch", "-c", wanted]);
        const switched = made.ok ? made : this.git(["switch", wanted]);
        if (!switched.ok) return fail(6, this.step!.what, switched.err.split("\n")[0]!.slice(0, 200));
        branch = wanted;
      }
    }
    at(7, "write the manifest with this sandbox's id");
    try {
      // What the data is: the caller's word, or the disk's when the caller gave none (decision ready-says-data).
      const data = dataAtReady(options, () => this.options.dataOnDisk?.());
      this.writeManifest({ ...was, ...(id ? { sandboxId: id } : {}), branch, head: head.out, data, preparing: true });
      // Onto fresh data, whoever called: what ran once on the source's data has not run on this.
      if (data.is === "fresh") rmSync(join(this.options.stateDir, "runs"), { recursive: true, force: true });
// Said with the step: what the data was taken to be, and on whose word.
      this.step = { n: 7, what: `write the manifest with this sandbox's id; the data is ${data.is === "fresh" ? "fresh: once-claims are cleared" : data.is === "copy" ? "a copy of the source's: once-claims stand" : data.is === "unknown" ? "unknown: once-claims stand" : "the same: once-claims stand"} (${data.by === "caller" ? "said by the caller" : `read from the disk: ${data.why}`})` };
    } catch (error) {
      return fail(7, this.step!.what, String(error));
    }
    at(8, "receive the environment's variables from a client");
    if (this.options.haveVariables && !this.options.haveVariables()) return this.state();
    // `start: false`: the caller's own `rlocal up` follows at once, with this sandbox's own public addresses. Started
    // here, from the copied disk, the services would come up under the source's addresses and be started a second
    // time. The procedure then ends open with nothing running, which holds the sandbox for one linger and no longer
    // (the request was work; an open workspace with no build, run or service start in hand is not).
    const skip = options.start === false;
    at(9, skip ? "leave the services to the caller's own up" : "start services");
    const started: BuildOutcome & { skipped?: boolean } = skip ? { ok: false, skipped: true } : await (this.options.startServices ?? (() => this.options.build({ signal: new AbortController().signal })))().catch((error): BuildOutcome => ({ ok: false, lines: [String(error)] }));
    did(`9. ${this.step!.what}`);
    const { preparing: _done, ...settled } = this.manifest();
    this.writeManifest(settled);
    this.step = undefined;
    // Left to the caller's up: open for edits, and not ready until that up has ended.
    if (skip) this.awaitUp();
    this.lock = "open";
    for (const waiter of this.waiters.splice(0)) waiter();
    return { ...this.state(), started, steps };
  }

  private snapshotDue = false;
  /** What the last snapshot took (git runs beside this process). */
  private snapshotMs = 0;
  /** The last snapshot taken, and the generation it is of. */
  lastSnapshot: (SnapshotResult & { generation: number }) | undefined;

  private snapshotting: Promise<unknown> = Promise.resolve();

  /**
   * Takes the snapshot of the workspace as it is when its turn comes (src/workspace.ts `snapshotAsync`): one at a
   * time, in the order asked, and without holding this process (git runs beside it; requests are answered
   * meanwhile). Never throws. `starting` is called as its own git commands begin.
   */
  takeSnapshot(starting?: () => void): Promise<SnapshotResult & { generation: number }> {
    const taken = this.snapshotting.then(async () => {
      starting?.();
      const generation = this.workspace.generation;
      const began = Date.now();
      try {
        this.lastSnapshot = { ...(await snapshotAsync(this.options.root, { stateDir: this.options.stateDir, generation })), generation };
      } catch (error) {
        this.lastSnapshot = { branch: "", leftOut: [], dropped: [], branches: [], generation, error: error instanceof Error ? error.message : String(error) };
      }
      this.snapshotMs = Date.now() - began;
      return this.lastSnapshot;
    });
    this.snapshotting = taken;
    return taken;
  }

  /** The generation an apply started outside this class is building (the old path's `POST /apply`): flushes first. */
  async beginExternal(): Promise<number> {
    return this.workspace.flush();
  }

  /**
   * The flush barrier: resolves when what runs is at least the generation current after a flush (or `needs`), or
   * when that generation's build failed, which is returned and never papered over with an older result.
   */
  async barrier(needs = 0, timeoutMs = 15 * 60_000): Promise<{ generation: number; applied: number; buildFailed?: { generation: number; service?: string; lines: string[] }; timedOut?: boolean; heldMs?: number }> {
    const generation = Math.max(await this.workspace.flush(), needs);
    this.wanted = Math.max(this.wanted, generation);
    if (this.options.autoBuild !== false) this.pump();
    const deadline = Date.now() + timeoutMs;
    // How long of the wait the hold over a capture was in force: said to the caller, whose wait it lengthened.
    let heldMs = 0;
    const held = () => (heldMs > 0 ? { heldMs } : {});
    for (;;) {
      // Applied, and running: after a seal the services are down until their start has ended.
      if (this.applied >= generation && !this.down) return { generation, applied: this.applied, ...held() };
      // A failure of this generation or a later one, with nothing newer being built: that is the answer.
      if (this.failure && this.failure.generation >= generation && !this.building) return { generation, applied: this.applied, buildFailed: this.failure, ...held() };
      if (Date.now() >= deadline) return { generation, applied: this.applied, timedOut: true, ...held() };
      const from = Date.now();
      const wasHeld = this.held !== undefined && !this.building;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(1000, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (wasHeld) heldMs += Date.now() - from;
    }
  }

  /**
   * The router's question for a request from the machine's own shell to `service` (design 4.2): may it pass now? It is
   * held while a generation that rebuilds that service is pending, for at most `boundMs`, and then passed with the
   * generation that is live; or refused in words when the build failed, the bound passed, or the caller will not wait.
   * A service the pending generation does not rebuild is never held.
   */
  async hold(service: string, options: { wait?: boolean; boundMs?: number; public?: boolean } = {}): Promise<{ status: 200 | 503; headers: Record<string, string>; body: string }> {
    // Never work in hand, from wherever: a third party's monitor of a service must not keep a sandbox alive.
    if (options.public) this.holds.public += 1;
    const generation = await this.workspace.flush();
    // The generation this service is at: the applied one, or a later one whose apply has brought THIS service's new
    // replicas up already (the rest of that generation may still be starting).
    const live = () => this.liveOf(service);
    // Down after a seal: every service is on its way up, whatever changed; each is let go as it comes up.
    const up = () => (this.down ? this.upAgain.has(service) : live() >= generation);
    const touched = this.down ? !up() : generation > live() && (this.options.rebuilds ? this.options.rebuilds([...this.pendingPaths]).includes(service) : true);
    const pass = () => ({ status: 200 as const, headers: { "X-Rlocal-Generation": String(live()), ...(this.workspace.generation > live() ? { "X-Rlocal-Pending": String(this.workspace.generation) } : {}) }, body: "" });
    // Under a hold over a capture nothing is started, so no sync moves `live` until the hold lifts; a dev server
    // takes a file from the mounted tree all the same. A service whose reload of this generation (or a later one)
    // was seen, read only, is passed now, labelled with that generation: the request cannot get the version before.
    const reloaded = () => {
      const seen = this.reloadedHeld.get(service);
      return !this.down && seen !== undefined && seen.generation >= generation && seen.generation > live() ? seen : undefined;
    };
    const passReloaded = (seen: { generation: number }) => {
      this.holds.reloaded += 1;
      return { status: 200 as const, headers: { "X-Rlocal-Generation": String(seen.generation), "X-Rlocal-Reload": "seen" }, body: "" };
    };
    const refuse = (body: string) => ({ status: 503 as const, headers: { "Retry-After": "2", "X-Rlocal-Hold": "refused", "X-Rlocal-Generation": String(live()), "X-Rlocal-Pending": String(Math.max(generation, this.workspace.generation)), "Content-Type": "text/plain; charset=utf-8" }, body: `${body}\n` });
    if (!touched) {
      this.holds.passed += 1;
      return pass();
    }
    const already = reloaded();
    if (already) return passReloaded(already);
    this.holds.held += 1;
    const failed = () => (this.failure && this.failure.generation >= generation && !this.building ? refuse(`rlocal: generation ${this.failure.generation} failed to build: ${this.failure.lines.slice(-3).join(" | ") || "see railway_status"}; this is not your service answering`) : undefined);
    if (options.wait === false) this.holds.refused += 1;
    if (options.wait === false) return failed() ?? refuse(`rlocal: generation ${generation} is still building (${this.building ? "building" : "queued"}); this is not your service answering`);
    if (this.options.autoBuild !== false) {
      this.wanted = Math.max(this.wanted, generation);
      this.pump();
    }
    // Released as soon as this service is at the generation, not when every service of the generation is: a service
    // that asks a sibling while it starts must not wait for its own readiness (docs/decisions.md "public-hold-3").
    const boundMs = options.boundMs ?? HOLD_BOUND_MS;
    const deadline = Date.now() + boundMs;
    while (!up() && !reloaded() && !failed() && Date.now() < deadline) {
      this.watchReload(service);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(1000, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (up()) return pass();
    const seen = reloaded();
    if (seen) return passReloaded(seen);
    this.holds.refused += 1;
    return failed() ?? refuse(`rlocal: generation ${generation} is still building (${this.building ? "building" : "queued"}) after ${Math.round(boundMs / 1000)} s; this is not your service answering`);
  }

  /**
   * Service -> the generation its dev server was seen to take by itself while a hold over a capture was in force, and
   * when. In memory only and never `applied`: the sync that runs when the hold lifts is what confirms the generation
   * and records it. It lets the router's hold pass a request that would otherwise wait out a save it has no part in.
   */
  private readonly reloadedHeld = new Map<string, { generation: number; at: number }>();
  private readonly reloadWatches = new Map<string, { generation: number; abort: AbortController }>();

  /**
   * Whether the failure on record is of the tree as it is now. One of an older generation says nothing of what is
   * pending (found live: every bring-up's first daemon kept "launchpad is not running here any more" of generation 1
   * with generation 1 applied, and no edit under a hold was passed on its reload).
   */
  private failedPending(): boolean {
    return this.failure !== undefined && this.failure.generation >= this.workspace.generation;
  }

  /** Starts, once per service and generation, the read-only watch for a dev server's own reload under a hold. Starts nothing in the workload. */
  private watchReload(service: string): void {
    if (!this.held || this.down || this.failedPending() || this.lock !== "open" || this.building || !this.options.reloadOnly || !this.options.reloaded) return;
    const generation = this.workspace.generation;
    const paths = [...this.pendingPaths];
    // A generation whose changes are not known is not judged.
    if (generation <= this.liveOf(service) || paths.length === 0) return;
    const watching = this.reloadWatches.get(service);
    if (watching && watching.generation >= generation) return;
    watching?.abort.abort();
    let byItself = false;
    try {
      byItself = this.options.reloadOnly(paths).includes(service);
    } catch {}
    const abort = new AbortController();
    this.reloadWatches.set(service, { generation, abort });
    if (!byItself) return;
    void this.options
      .reloaded(service, paths, { at: this.pendingSince || Date.now(), signal: abort.signal })
      .catch(() => false)
      .then(seen => {
        // A newer edit arrived meanwhile: what was seen may be the reload of the one before.
        if (!seen || abort.signal.aborted || this.workspace.generation !== generation) return;
        this.reloadedHeld.set(service, { generation, at: Date.now() });
        for (const waiter of this.waiters.splice(0)) waiter();
      });
  }

  /** Service -> the newest generation whose apply has that service's own replicas up and ready. */
  private readonly readyAt = new Map<string, number>();

  /** The generation `service` is at: what is applied, or a later generation that has already brought this service up. */
  liveOf(service: string): number {
    return Math.max(this.applied, this.readyAt.get(service) ?? 0);
  }

  /**
   * Said by the apply in hand each time one service of its generation is ready (every replica new, running and
   * healthy; or left as it was because the generation does not change it). Requests held for that service go.
   */
  serviceReady(service: string): void {
    if (this.building && this.down && !this.upAgain.has(service)) {
      this.upAgain.add(service);
      for (const waiter of this.waiters.splice(0)) waiter();
    }
    if (!this.building || (this.readyAt.get(service) ?? 0) >= this.buildingGeneration) return;
    this.readyAt.set(service, this.buildingGeneration);
    this.publishNow();
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /**
   * A generation that does not rebuild a service makes that service ready at that generation at once: whoever asks
   * an untouched service after an edit sees the edit's generation on the answer. Walks the generations raised since
   * each service's own, in order, and stops at the first that rebuilds it. Returns whether any label moved.
   */
  private relabel(): boolean {
    let moved = false;
    for (const service of new Set([...(this.options.services?.() ?? []), ...this.readyAt.keys()])) {
      let live = this.liveOf(service);
      for (const raise of this.raised) {
        if (raise.generation <= live) continue;
        // Unknown what it rebuilds, a gap in what was raised, or it rebuilds this service: the label stays.
        if (!raise.services || raise.generation !== live + 1 || raise.services.includes(service)) break;
        live = raise.generation;
      }
      if (live > this.liveOf(service)) {
        this.readyAt.set(service, live);
        moved = true;
      }
    }
    return moved;
  }

  private publishNow(): void {
    this.relabel();
    this.options.publish?.(this.applied, this.workspace.generation > this.applied ? this.workspace.generation : undefined, Object.fromEntries(this.readyAt));
  }

  // ---- what the router saw (its access log): errors since the live generation went live, and stale reads ----

  private readonly seenErrors = new Map<string, { service: string; method: string; path: string; status: number; count: number; lastAt: number }>();
  private appliedAt = 0;
  private readonly raised: Array<{ generation: number; at: number; services?: string[] }> = [];
  private readonly marks = new Map<string, () => void>();
  private markCounter = 0;
  /** Requests to services the router logged, and those among the machine's own that were answered by a version older than a generation raised before they arrived. */
  readonly router = { local: 0, publicHeld: 0, publicUnheld: 0, stale: 0, unheldWhilePending: 0, daemonGone: 0, staleSamples: [] as string[] };

  /**
   * One line of the router's access log: a request to `service`, through the held site (`local`: the machine's own
   * shell) or the public one, or a mark. Counted twice over: a 5xx the service (or the router, for a service that is
   * down) answered since the live generation went live is an error a tool result names; and a local request that
   * reached the service with a generation older than one raised, for that service, before the request arrived is a
   * stale read, which the hold makes zero and this count proves from the router's side.
   */
  observe(entry: { mark: string } | { service: string; local: boolean; arrived: number; answered: number; method: string; path: string; status: number; generation?: number; refused?: boolean; held?: boolean; pending?: number; daemonGone?: boolean }): void {
    if ("mark" in entry) {
      const waiting = this.marks.get(entry.mark);
      this.marks.delete(entry.mark);
      return void waiting?.();
    }
    // The hold's own refusal is not the service answering, and says so itself.
    if (entry.refused) return;
    // A request the router held (every local one; a public one that is not a browser's) or did not.
    const held = entry.local || entry.held === true;
    this.router[entry.local ? "local" : held ? "publicHeld" : "publicUnheld"] += 1;
    if (entry.daemonGone) this.router.daemonGone += 1;
    // By design, not a fault: a browser was served the running version while a newer one was on its way.
    if (!held && entry.pending !== undefined) this.router.unheldWhilePending += 1;
    if (entry.status >= 500 && entry.answered >= this.appliedAt) {
      const key = `${entry.service} ${entry.method} ${entry.path} ${entry.status}`;
      const row = this.seenErrors.get(key) ?? { service: entry.service, method: entry.method, path: entry.path, status: entry.status, count: 0, lastAt: 0 };
      row.count += 1;
      row.lastAt = Math.max(row.lastAt, entry.answered);
      this.seenErrors.set(key, row);
      // Bounded: the routes with the most errors are the ones worth saying.
      if (this.seenErrors.size > 200) this.seenErrors.delete([...this.seenErrors.entries()].sort((a, b) => a[1].count - b[1].count)[0]![0]);
    }
    // A stale read: a held request answered under a generation older than one raised, for its service, before it
    // arrived. On a public site the label is the daemon's own file, not the replica's word, so there this proves that
    // the hold let nothing through early; it cannot prove which replica answered.
    if (held && !entry.daemonGone && entry.generation !== undefined) {
      let needed = 0;
      for (const raise of this.raised) if (raise.at <= entry.arrived && (!raise.services || raise.services.includes(entry.service))) needed = Math.max(needed, raise.generation);
      // Not stale: passed on the service's own reload of that generation, seen under a hold before it was answered
      // (a public site's label is the daemon's file, which is not written until the hold lifts).
      const reloaded = this.reloadedHeld.get(entry.service);
      if (entry.generation < needed && !(reloaded && reloaded.generation >= needed && reloaded.at <= entry.answered)) {
        this.router.stale += 1;
        if (this.router.staleSamples.length < 10) this.router.staleSamples.push(`${entry.method} ${entry.service}${entry.path} answered by generation ${entry.generation}; generation ${needed} was raised before it arrived`);
      }
    }
  }

  /** Resolves once every request the router answered before now has been observed (a mark through the router's log), or after a second. */
  private async drained(): Promise<void> {
    if (!this.options.mark) return;
    const token = `${process.pid}-${(this.markCounter += 1)}`;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.marks.delete(token);
        resolve();
      }, 1000);
      this.marks.set(token, () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.options.mark!(token);
      } catch {}
    });
  }

  /** What the router saw answered with a 5xx since the live generation went live: by service, method, path and status, the most frequent first. Absent when the router's log is not read. */
  /**
   * The 5xx answers the router has counted on the generation applied. Each says when it was last seen (`lastAt`),
   * and `beforeLastPass: true` when that was before this sandbox's last passing check (found live: a check that
   * failed because a store was down left its own probe's 503 in the count, and the next check, which passed,
   * still led with it): true of that generation, and not of the workload as the check last found it.
   */
  private async seen(): Promise<{ generation: number; errors: Array<{ service: string; method: string; path: string; status: number; count: number; lastAt: string; beforeLastPass?: true }> } | undefined> {
    if (!this.options.mark) return undefined;
    await this.drained();
    const passed = Date.parse(this.verified()?.at ?? "") || 0;
    return { generation: this.applied, errors: [...this.seenErrors.values()].sort((a, b) => b.count - a.count).slice(0, 20).map(({ lastAt, ...row }) => ({ ...row, lastAt: new Date(lastAt).toISOString(), ...(passed && lastAt <= passed ? { beforeLastPass: true as const } : {}) })) };
  }

  /**
   * The branch checked out, as `git rev-parse --abbrev-ref HEAD` says it ("HEAD" when detached, "" outside a
   * repository), read from the repository's own HEAD file: every reply carries it, and a child process per reply
   * held the event loop (208 ms once, traced in a loaded sandbox). Git is asked only if the file cannot be read as expected.
   */
  private branchNow(): string {
    try {
      const dir = join(this.options.root, ".git");
      const head = readFileSync(join(dir, "HEAD"), "utf8").trim();
      const ref = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
      if (ref && (existsSync(join(dir, "refs", "heads", ref)) || readPacked(dir, ref))) return ref;
      if (/^[0-9a-f]{40,64}$/.test(head)) return "HEAD";
    } catch {}
    // Anything else (a worktree, whose `.git` is a file; a branch with no commit; no repository here): git says.
    const head = spawnSync("git", ["-C", this.options.root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
    return head.status === 0 ? head.stdout.trim() : "";
  }

  where(): Where {
    const branch = this.branchNow();
    return {
      ...(this.options.sandbox ? { sandbox: this.options.sandbox } : {}),
      ...(this.options.fork ? { fork: this.options.fork } : {}),
      branch,
      generation: this.workspace.generation,
      applied: this.applied,
      ...(this.failure && this.failure.generation > this.applied ? { failed: { generation: this.failure.generation, ...(this.failure.service ? { service: this.failure.service } : {}) } } : {}),
      ...(this.options.session && !this.options.session().running ? { session: false as const } : {}),
    };
  }

  // ---- requests sent UP the held stream to the attached client (design 6.3) ----
  //
  // A tool run by an agent whose home is this sandbox, aimed at a fork or at Backboard, is carried out by the client on
  // the user's machine. That client holds a stream to this daemon whose command is the relay (src/apply-client.ts); the
  // relay keeps one request open here (`/attach`) for as long as it lives, and that is what "a client is attached"
  // means. A request goes up as ONE line, `{ "up": "<id>", "route": "…", "body": … }`, and its answer comes back as one
  // line, `{ "up": "<id>", "status": <n>, "reply": … }` (the format agreed with src/connection.ts `serve`).
  //
  //   - nobody attached: the caller is told so at once (503, `noClient`). Nothing waits for a client to appear;
  //   - the stream it went up on ends before the answer: it is sent again, under the same id, on another attached
  //     stream or the next one to attach (the client keeps its answers by id, so nothing is carried out twice); if
  //     none comes within `UP_WAIT_MS.stream`, the caller is told the client is gone and the outcome is not known (502);
  //   - a client that answers 501 has nobody serving: the next attached client is asked, and if there is none the
  //     answer is the same "no client attached".

  private readonly clients: Array<{ send: (line: string) => void }> = [];
  private readonly ups = new Map<string, { line: string; on?: { send: (line: string) => void }; declined: Set<unknown>; settle: (answer: { status: number; reply: unknown }) => void; orphaned?: NodeJS.Timeout }>();
  /** How long a request sent up waits (tests shorten them). */
  upWaitMs = { ...UP_WAIT_MS };

  /** A relay is here: lines written to `send` go up its stream. Returns what to call when it has gone. */
  attach(send: (line: string) => void): () => void {
    const client = { send };
    this.clients.push(client);
    // Requests whose stream went away are asked again on this one.
    for (const [id, entry] of this.ups) if (!entry.on) this.sendUp(id);
    return () => {
      const at = this.clients.indexOf(client);
      if (at < 0) return;
      this.clients.splice(at, 1);
      for (const [id, entry] of this.ups) {
        if (entry.on !== client) continue;
        entry.on = undefined;
        this.sendUp(id);
      }
    };
  }

  /** Writes a pending upward request to an attached client that has not declined it; with none, starts the wait for one. */
  private sendUp(id: string): void {
    const entry = this.ups.get(id);
    if (!entry) return;
    clearTimeout(entry.orphaned);
    const client = this.clients.find(candidate => !entry.declined.has(candidate));
    if (client) {
      entry.on = client;
      try {
        client.send(entry.line);
      } catch {}
      return;
    }
    // Everyone attached has said nobody is serving there: that is "no client", now.
    if (this.clients.length) return this.settleUp(id, NO_CLIENT());
    entry.orphaned = setTimeout(() => this.settleUp(id, { status: 502, reply: { gone: true, error: "the client on your machine went away before it answered; whether the request was carried out is not known" } }), this.upWaitMs.stream);
  }

  private settleUp(id: string, answer: { status: number; reply: unknown }): void {
    const entry = this.ups.get(id);
    if (!entry) return;
    this.ups.delete(id);
    clearTimeout(entry.orphaned);
    entry.settle(answer);
  }

  private sessionTimer: NodeJS.Timeout | undefined;
  private sessionAskedAt = 0;
  /** How many times the client was asked to start the session, and what the last answer was (for /state). */
  private sessionAsks: { asked: number; lastAt?: string; clients?: number; answers?: number[] } = { asked: 0 };
  private sessionAskId = "";

  /**
   * Tells an attached client that there is work in hand and no counted session is running, so that it starts one
   * (docs/decisions.md "long-think-2", 2): only a caller outside the sandbox can. One line up the held stream,
   * `{ "up": "<id>", "route": "/session", "body": { "session": false, "work": [...] } }`, to each open stream, at most every 30 s for as
   * long as it stays true. Said to nobody when no client holds a stream (a client holds one only while it serves or
   * has something to send: /state `clients` is how many do); such a client learns it from the reply to its next
   * request, which carries `session: false` in `where`. An open host with nothing in flight is no work: nothing is said.
   * Returns whether it asked.
   */
  tellSession(now = Date.now()): boolean {
    if (!this.options.session || this.clients.length === 0 || now - this.sessionAskedAt < SESSION_ASK_EVERY_MS) return false;
    if (this.options.session().running) return false;
    const { work } = this.workInHand(now);
    if (work.length === 0) return false;
    this.sessionAskedAt = now;
    // To each open stream: whichever client can start the session does (the client's own gate makes it one start);
    // one that cannot answers 501. Nothing waits for the answers; the last one is kept for /state.
    this.sessionAskId = randomUUID();
    this.sessionAsks = { asked: this.sessionAsks.asked + 1, lastAt: new Date(now).toISOString(), clients: this.clients.length };
    const line = `${JSON.stringify({ up: this.sessionAskId, route: SESSION_ROUTE, body: { session: false, work } })}\n`;
    for (const client of this.clients) {
      try {
        client.send(line);
      } catch {}
    }
    return true;
  }

  /** Sends one request up to the attached client and resolves with its answer: its status and reply, as they are. */
  up(route: string, body: unknown, options: { id?: string; timeoutMs?: number } = {}): Promise<{ status: number; reply: unknown }> {
    if (this.clients.length === 0) return Promise.resolve(NO_CLIENT());
    const id = (options.id && safeId(options.id)) || randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => this.settleUp(id, { status: 504, reply: { timedOut: true, error: `the client on your machine has not answered in ${Math.round((options.timeoutMs ?? this.upWaitMs.answer) / 1000)} s; whether the request was carried out is not known` } }), options.timeoutMs ?? this.upWaitMs.answer);
      this.ups.set(id, {
        line: `${JSON.stringify({ up: id, route, body: body ?? null })}\n`,
        declined: new Set(),
        settle: answer => {
          clearTimeout(timer);
          resolve(answer);
        },
      });
      this.sendUp(id);
    });
  }

  /** The client's answer to a request sent up. False when nothing here was waiting for it. */
  upReply(id: string, status: number, reply: unknown): boolean {
    if (id && id === this.sessionAskId) {
      this.sessionAsks.answers = [...(this.sessionAsks.answers ?? []), status];
      return true;
    }
    const entry = this.ups.get(id);
    if (!entry) return false;
    if (status === 501) {
      // Nobody serves on that stream: ask the next one.
      if (entry.on) entry.declined.add(entry.on);
      entry.on = undefined;
      this.sendUp(id);
      return true;
    }
    this.settleUp(id, { status: status || 502, reply });
    return true;
  }

  // ---- the routes ----

  /**
   * Answers one request. With an `id`, the reply is kept: the same id asked again (a caller whose connection dropped
   * before the answer arrived) gets the same reply, and nothing is done twice.
   */
  async handle(route: string, body: unknown, id?: string): Promise<{ status: number; reply: unknown }> {
    const key = id ? safeId(id) : undefined;
    if (!key) return this.answer(route, body, id);
    const held = this.heldReplies.get(key);
    if (held) return held;
    for (const dir of [this.replies, ...(this.options.quietDir ? [join(this.options.quietDir, "replies")] : [])]) {
      try {
        return JSON.parse(readFileSync(join(dir, `${key}.json`), "utf8")) as { status: number; reply: unknown };
      } catch {}
    }
    // Asked again while the first asking is still being answered (the caller's stream dropped mid-request): the same
    // answer, when it comes. Never a second run beside the first.
    const flying = this.answering.get(key);
    if (flying) return flying;
    // Begun by a daemon that is gone, and no answer kept: it stopped between carrying the request out and keeping
    // its reply. Whether it was carried out is not known, so it is not carried out again; the caller is told, and
    // looks (a read, a run's result) before it sends the request anew under another id.
    const began = join(this.options.stateDir, "began", key);
    const changes = route === "/edit" || (route === "/run" && !(body as { name?: unknown; once?: unknown } | undefined)?.name && !(body as { once?: unknown } | undefined)?.once);
    if (changes && existsSync(began)) return { status: 409, reply: { where: this.where(), interrupted: true, error: "rlocal's daemon restarted while this request was being carried out. Whether it was carried out is not known, and it has not been carried out again: read what it would have changed, then send it again as a new request if it is still wanted." } };
    if (changes) {
      try {
        mkdirSync(dirname(began), { recursive: true });
        writeFileSync(began, route);
      } catch {}
    }
    const answering = this.answer(route, body, id).then(answer => {
      // Kept: everything that did, or may have done, something. Not kept: an answer that says nothing was done because
      // of how things stand right now (no such route; preparing; sealed; no client attached), which must not outlive
      // the moment it was true.
      // Sealed, with a directory aside: kept there (and in memory), and written to the disk when the seal is lifted.
      if (!NOT_KEPT.has(answer.status) && this.quietNow()) {
        this.heldReplies.set(key, answer);
        if (this.options.quietDir) this.keepReply(key, answer, join(this.options.quietDir, "replies"));
      } else if (!NOT_KEPT.has(answer.status)) this.keepReply(key, answer);
      // Answered (kept, or nothing was done): no longer "begun and not known".
      if (changes) rmSync(began, { force: true });
      return answer;
    });
    this.answering.set(key, answering);
    void answering.finally(() => this.answering.delete(key));
    return answering;
  }
  private readonly answering = new Map<string, Promise<{ status: number; reply: unknown }>>();
  /** Replies answered under a quiet seal: asked again by the same id they are answered from here; written at the unseal. */
  private readonly heldReplies = new Map<string, { status: number; reply: unknown }>();
  /** Whether this daemon must write nothing to the disk right now: sealed (or being sealed), with a directory aside to write to. */
  private quietNow(): boolean {
    return (this.lockNow === "sealed" || this.lockNow === "sealing") && Boolean(this.options.quietDir);
  }
  private keepReply(key: string, answer: { status: number; reply: unknown }, dir = this.replies): void {
    try {
      const file = join(dir, `${key}.json`);
      if (dir !== this.replies) mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp-${process.pid}`, JSON.stringify(answer));
      renameSync(`${file}.tmp-${process.pid}`, file);
      if (dir === this.replies) this.prune();
    } catch {}
  }
  /** At the unseal: what was answered under the quiet seal (by this daemon, or by one before it) is written, as it would have been. */
  private writeHeldReplies(): void {
    const aside = this.options.quietDir ? join(this.options.quietDir, "replies") : undefined;
    if (aside) {
      try {
        for (const name of readdirSync(aside).filter(each => each.endsWith(".json"))) {
          const key = name.slice(0, -5);
          try {
            if (!this.heldReplies.has(key)) this.heldReplies.set(key, JSON.parse(readFileSync(join(aside, name), "utf8")) as { status: number; reply: unknown });
          } catch {}
        }
      } catch {}
    }
    for (const [key, answer] of this.heldReplies) this.keepReply(key, answer);
    this.heldReplies.clear();
    if (aside) rmSync(aside, { recursive: true, force: true });
  }

  // ---- lifetime (design 4.6): work in hand, as the daemon itself can see it ---------------------------------------

  /** When there was last work in hand: a request arriving or being answered, a file changing, a build or a run going. */
  private lastWork = Date.now();
  private lockSeen: LockState = "open";
  /** Requests being answered now, whatever the route (but the lifetime's own question). */
  private answeringNow = 0;

  /**
   * Is there work in hand, and if not, for how long there has been none. Work, each as this process sees it: a
   * request being answered; a build running or a generation waiting to be built; a run (named or `once`) whose
   * process is alive; a seal or a close in progress; an explicit keep; what runs under the host's server. A request,
   * a file change and entering a lock state count for one linger after: `idleMs` is counted from the last of them.
   * Only this question itself (`rlocal alive`'s) is not work; nor is a request the router held, whoever sent it.
   */
  workInHand(now = Date.now()): { work: string[]; idleMs: number; lingerMs: number } {
    const work: string[] = [];
    if (this.answeringNow > 0 || this.inFlight > 0) work.push("a request is being answered");
    if (this.building) work.push(`generation ${this.buildingGeneration} is being built`);
    // A generation waiting to be built is work only where a build can start: under a seal (a file written while
    // sealed), a close, or a copy not yet ready, nothing builds it, and it must not hold the sandbox for ever.
    else if (this.options.autoBuild !== false && (this.lock === "open" || this.lock === "sealing") && this.wanted > Math.max(this.applied, this.failure?.generation ?? 0)) work.push(`generation ${this.wanted} is waiting to be built`);
    // A seal or a close in progress ends by itself and is work until it does. The states that do not end by
    // themselves (`failed`; `preparing`, waiting for a client; `sealed`) are work at the moment they are entered and
    // for one linger after, like a request: an unvisited fork, or a base left sealed, idles out
    // (docs/decisions.md "lifetime-and-labels").
    if (this.lock !== this.lockSeen) {
      this.lockSeen = this.lock;
      this.lastWork = now;
    }
    if (this.lock === "sealing" || this.lock === "closing") work.push(`the workspace is ${this.lock}`);
    const running = this.runningRuns();
    if (running.length) work.push(`${running.length === 1 ? "a run is" : `${running.length} runs are`} going (${running.slice(0, 3).join(", ")})`);
    const kept = this.keep(now);
    if (kept) work.push(`kept until ${kept.until} (asked for ${kept.minutes} min)`);
    work.push(...this.hostWork(now));
    if (work.length) this.lastWork = now;
    return { work, idleMs: work.length ? 0 : Math.max(0, now - this.lastWork), lingerMs: lingerMs(this.options.idleTimeoutMinutes?.()) };
  }

  /** An explicit hold (`/keep { minutes }`): until when, if one is in force. On disk, so a daemon started again knows it. */
  keep(now = Date.now()): { until: string; minutes: number } | undefined {
    try {
      const kept = JSON.parse(readFileSync(join(this.options.stateDir, "keep.json"), "utf8")) as { until: string; minutes: number };
      return Date.parse(kept.until) > now ? kept : undefined;
    } catch {
      return undefined;
    }
  }

  /** Sets, replaces or (minutes 0) ends the explicit hold. Bounded by `KEEP_MAX_MINUTES`. */
  setKeep(minutes: number, now = Date.now()): { kept?: { until: string; minutes: number }; limit: number } {
    const file = join(this.options.stateDir, "keep.json");
    const asked = Math.min(KEEP_MAX_MINUTES, Math.max(0, Math.floor(Number(minutes) || 0)));
    if (asked === 0) {
      rmSync(file, { force: true });
      return { limit: KEEP_MAX_MINUTES };
    }
    const kept = { until: new Date(now + asked * 60_000).toISOString(), minutes: asked };
    mkdirSync(this.options.stateDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(kept)}\n`);
    return { kept, limit: KEEP_MAX_MINUTES };
  }

  // Door A (design 4.6): what runs under the host's server, as far as a process table can say. Whoever starts that
  // server tells the daemon its pid (`/host { pid, providers? }`); nothing is guessed from names of the daemon's own.
  private hostSeen: HostSeen = new Map();

  /** For /state: what this disk carried when this sandbox first met it, and the hosts still settled (version, and whether it is one the table claims). */
  private carriedState(): { from?: string; cleared: string[]; at?: string; hosts: Array<{ host: string; base: string; version?: string; claimed: boolean }>; unsettled?: Settled["unsettled"]; restored?: Settled["restored"]; failed?: string; claimed?: false } | undefined {
    const id = this.options.sandbox?.id;
    if (!id) return undefined;
    const last = lastSettle(this.options.stateDir, id);
    const hosts = settledHosts(this.options.stateDir, id);
    // The settle itself failed: what the disk carried may still act and hold, and nothing is claimed of this copy.
    const failed = this.lock === "failed" && this.step?.what === SETTLE_STEP ? { failed: `the settle of what this disk carried failed (${this.step.reason ?? "no reason given"}): what it carried may still act or hold here, and nothing is claimed of this copy`, claimed: false as const } : {};
    return last || hosts.length || "failed" in failed ? { ...(last?.from ? { from: last.from } : {}), cleared: last?.cleared ?? [], ...(last?.at ? { at: last.at } : {}), hosts, ...(last?.unsettled ? { unsettled: last.unsettled, claimed: false as const } : {}), ...(last?.restored ? { restored: last.restored } : {}), ...failed } : undefined;
  }

  private guardState(): { guard?: { verified: boolean; state?: string; detail: string; at: string; attempts?: number; nextAt?: string } } {
    try {
      const said = this.options.guard?.();
      return said ? { guard: { verified: said.verified, ...(said.state ? { state: said.state } : {}), detail: said.detail, at: new Date(said.at).toISOString(), ...(said.attempts ? { attempts: said.attempts } : {}), ...(said.nextAt ? { nextAt: new Date(said.nextAt).toISOString() } : {}) } } : {};
    } catch {
      return {};
    }
  }

  private tableRead: { at: number; said: { state: string; detail: string } | undefined; failed?: string } | undefined;
  /** /state's `guard`: the kernel's table as read now, the daemon's own last install kept beside it. */
  private async guardNow(): Promise<{ guard?: Record<string, unknown> }> {
    const own = this.guardState().guard;
    if (!own || !this.options.guardTable) return own ? { guard: own } : {};
    if (!this.tableRead || Date.now() - this.tableRead.at >= 1000) {
      try {
        this.tableRead = { at: Date.now(), said: await this.options.guardTable() };
      } catch (error) {
        this.tableRead = { at: Date.now(), said: undefined, failed: (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200) };
      }
    }
    const read = this.tableRead;
    // The table could not be read: the last own install is all there is to say, and that is said.
    if (!read.said) return { guard: { ...own, ...(read.failed ? { readFailed: read.failed } : {}) } };
    const { state: _state, detail, at, ...rest } = own;
    return { guard: { ...rest, state: read.said.state, detail: read.said.detail, at: new Date(read.at).toISOString(), read: true, installed: { ...(own.state ? { state: own.state } : {}), detail, at } } };
  }

  private notStartedState(): { notStarted?: Array<{ at: number; container: string; why: string }> } {
    let left: Array<{ at: number; container: string; why: string }> = [];
    try {
      left = (this.options.notStarted?.() ?? []).slice(-10);
    } catch {}
    return left.length ? { notStarted: left } : {};
  }

  private homeLooked: { at: number; said: { orphanedTurns?: string[]; homeFit?: string } } | undefined;

  /**
   * For /state, in a sandbox: turns a host's state shows in flight with no server of that host running (nothing
   * carries them out: the opener and the tools tell the person), and, while a host is registered, what the machine's
   * size says of being an agent's home. Looked at every 15 s at most (a query of the host's state each time).
   */
  private homeState(now = Date.now()): { orphanedTurns?: string[]; homeFit?: string } {
    if (!this.options.sandbox) return {};
    if (this.homeLooked && now - this.homeLooked.at < 15_000) return this.homeLooked.said;
    let orphaned: string[] = [];
    try {
      orphaned = turnsWithoutServer(processTable(), { ...(this.options.carried ?? {}), now, ended: turnsEndedOnSource(this.options.stateDir) });
    } catch {}
    const fit = this.host() ? this.options.homeFit?.() : undefined;
    this.homeLooked = { at: now, said: { ...(orphaned.length ? { orphanedTurns: orphaned } : {}), ...(fit ? { homeFit: fit } : {}) } };
    return this.homeLooked.said;
  }

  /** The one settle step (src/hosts.ts `settleCopy`) for this workspace; what a host tender needs to forget goes with it. */
  private settleNow(sandboxId: string): Settled {
    if (!sandboxId) return { copy: false, cleared: [] };
    const settled = settleCopy(this.options.stateDir, sandboxId, this.options.carried ?? {});
    if (settled.copy) this.hostSeen.clear();
    return settled;
  }

  /** The host's server as registered, if its process is alive. */
  host(): { pid: number; providers: string[] } | undefined {
    try {
      const host = JSON.parse(readFileSync(join(this.options.stateDir, "host.json"), "utf8")) as { pid: number; providers?: string[] };
      // Alive and not a zombie: a server that has exited and was not reaped is not a registered host.
      if (pidRuns(host.pid)) return { pid: host.pid, providers: host.providers ?? [] };
      // Found dead: the time is kept, once for that registration (decision record-limits-named).
      this.hostWasAlive(host.pid);
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The last time an agent host was known to be registered here: written when its registration goes or is replaced,
   * and when its process is first found dead (the finding's time: it lived until some moment before). A check
   * recorded before that is not answered from its record: the host's own shell ran what /run never saw.
   */
  private hostWasAlive(pid: number, now = Date.now()): void {
    try {
      const file = join(this.options.stateDir, "host-last-alive.json");
      let kept: { pid?: number; at?: number } = {};
      try {
        kept = JSON.parse(readFileSync(file, "utf8")) as typeof kept;
      } catch {}
      // The same dead registration is stamped once, or every look at it would move the time to now.
      if (kept.pid === pid && Number(kept.at) > 0 && !pidRuns(pid)) return;
      mkdirSync(this.options.stateDir, { recursive: true });
      writeFileSync(file, `${JSON.stringify({ pid, at: now })}\n`);
    } catch {}
  }
  private hostLastAlive(): number {
    try {
      return Number((JSON.parse(readFileSync(join(this.options.stateDir, "host-last-alive.json"), "utf8")) as { at?: number }).at) || 0;
    } catch {
      return 0;
    }
  }

  setHost(pid: number, providers: string[] = []): { host?: { pid: number; providers: string[] } } {
    const file = join(this.options.stateDir, "host.json");
    // The registration that goes, or is replaced by another process: it was alive until now.
    const was = this.host();
    if (was && was.pid !== pid) this.hostWasAlive(was.pid);
    if (!(pid > 0)) {
      rmSync(file, { force: true });
      return {};
    }
    mkdirSync(this.options.stateDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify({ pid, providers: providers.map(String).filter(Boolean).slice(0, 20) })}\n`);
    this.hostSeen.clear();
    this.homeLooked = undefined;
    const host = this.host();
    return host ? { host } : {};
  }

  private serversRead: { at: number; servers: string[][] } | undefined;

  /** Work under the host's server (`hostWorkOf`), from this machine's process table. */
  private hostWork(now: number): string[] {
    const host = this.host();
    if (!host) return [];
    const table = processTable();
    // The agents' registered tool servers, read from their own configuration every 15 s at most.
    if (!this.serversRead || now - this.serversRead.at >= 15_000 || now < this.serversRead.at) {
      let servers: string[][] = [];
      try {
        servers = toolServers(this.options.carried?.home ?? homedir(), [this.options.root]);
      } catch {}
      this.serversRead = { at: now, servers };
    }
    const judged = hostWorkOf(table, { ...host, servers: this.serversRead.servers }, this.hostSeen, now);
    this.hostSeen = judged.seen;
    // And what only the host's own state shows: a turn in flight (a long think uses no CPU and asks nothing).
    return [...judged.work, ...turnsInFlight(table, { ...(this.options.carried ?? {}), now })];
  }

  /** Names of the runs that have no result yet and whose process is alive. */
  private runningRuns(): string[] {
    let names: string[] = [];
    try {
      names = readdirSync(join(this.options.stateDir, "runs"));
    } catch {}
    return names.filter(name => {
      const dir = this.runDir(name);
      if (existsSync(join(dir, "status")) || existsSync(join(dir, "carried"))) return false;
      try {
        process.kill(Number(readFileSync(join(dir, "pid"), "utf8")) || -1, 0);
        return true;
      } catch {
        return false;
      }
    });
  }

  private async answer(route: string, body: unknown, id?: string): Promise<{ status: number; reply: unknown }> {
    if (route === "/alive") return { status: 200, reply: this.workInHand() };
    // A hold or a host with no counted session running has nothing to hold the sandbox through: said, not left to be found out.
    const noSession = this.options.session && !this.options.session().running ? { session: { running: false }, warning: "No counted session is running in this sandbox, so nothing here can keep it: it goes at its idle timeout after the last call from outside. Only a client outside can start the session (rlocal's client does with its next call); this request was recorded." } : {};
    if (route === "/keep") {
      const asked = (body ?? {}) as { minutes?: number };
      return { status: 200, reply: { where: this.where(), ...noSession, ...(asked.minutes === undefined ? { ...(this.keep() ? { kept: this.keep() } : {}), limit: KEEP_MAX_MINUTES } : this.setKeep(asked.minutes)) } };
    }
    if (route === "/host") {
      const asked = (body ?? {}) as { pid?: number; providers?: string[] };
      return { status: 200, reply: { where: this.where(), ...noSession, ...(asked.pid === undefined ? (this.host() ? { host: this.host() } : {}) : this.setHost(Number(asked.pid), Array.isArray(asked.providers) ? asked.providers : [])) } };
    }
    // A request is work when it arrives and when it is answered; the upward path's replies are another request's tail.
    const counts = route !== "/up/reply";
    if (counts) {
      this.lastWork = Date.now();
      this.answeringNow += 1;
    }
    try {
      return await this.routed(route, body, id);
    } finally {
      if (counts) {
        this.answeringNow -= 1;
        this.lastWork = Date.now();
      }
    }
  }

  private async routed(route: string, body: unknown, id?: string): Promise<{ status: number; reply: unknown }> {
    try {
      return await this.route(route, (body ?? {}) as Record<string, unknown>, id);
    } catch (error) {
      return { status: 500, reply: { where: this.where(), error: error instanceof Error ? error.message : String(error) } };
    }
  }

  private prune(): void {
    const names = readdirSync(this.replies);
    if (names.length <= KEPT_REPLIES.count) return;
    const aged = names.map(name => ({ name, at: statSync(join(this.replies, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => a.at - b.at);
    for (const entry of aged.slice(0, names.length - KEPT_REPLIES.count)) rmSync(join(this.replies, entry.name), { force: true });
  }

  private async route(route: string, body: Record<string, unknown>, id?: string): Promise<{ status: number; reply: unknown }> {
    const root = this.options.root;
    // The upward path is a relay, not an operation on this workspace: no lock state stops it.
    if (route === "/up") return this.up(String(body.route ?? ""), body.body, { ...(id ? { id } : {}), ...(Number(body.timeoutSec) > 0 ? { timeoutMs: Number(body.timeoutSec) * 1000 } : {}) });
    if (route === "/up/reply") return { status: 200, reply: { taken: this.upReply(String(body.up ?? ""), Number(body.status) || 0, body.reply) } };
    if (route === "/state") {
      // One exchange carries what a status needs. Asked for with `look`: what runs on this machine, by the NAME of one
      // of this daemon's own looks (the caller needs no exec of its own; nothing it writes is run). Asked for with `git`: the repository's facts and the last check's
      // standing, as `/git` gives them, when the workspace is in a state to be read.
      const asked = body as { look?: unknown; git?: unknown };
      const readable = this.lock !== "preparing" && this.lock !== "failed";
      const [look, git] = await Promise.all([
        asked.look !== undefined ? lookNamed(asked.look, this.options.root) : undefined,
        asked.git === true && readable ? this.workspace.flush().then(() => ({ ...this.gitFacts(), ...this.verifiedState() })).catch(() => undefined) : undefined,
      ]);
      return { status: 200, reply: { where: this.where(), ...this.state(), ...(await this.guardNow()), ...(await this.healthLag()), ...(look ? { look } : {}), ...(git ? { git } : {}) } };
    }
    if (route === "/ready") return { status: 200, reply: { where: this.where(), ...(await this.ready(body as { kind?: "fork" | "restore"; start?: boolean })) } };
    // A copied disk serves nothing until it is through the ready procedure; a failed one never does.
    if (this.lock === "preparing" || this.lock === "failed") return { status: 503, reply: { where: this.where(), error: this.lock === "failed" ? `this sandbox failed to become ready at step ${this.step?.n} (${this.step?.what}): ${this.step?.reason}. It can only be destroyed.` : `not ready: step ${this.step?.n ?? 0} (${this.step?.what ?? "starting"})`, ...this.state() } };
    // The caller's own `up` says it ended (src/cli.ts, at the end of an apply that is not the daemon's).
    if (route === "/started") return { status: 200, reply: { where: this.where(), ...this.callersUp({ ok: body.ok === true, ...(typeof body.reason === "string" ? { reason: body.reason } : {}) }) } };
    // Until it has: nothing waits on, checks or runs against services that are not up; said, not held.
    if ((route === "/wait" || route === "/run") && this.awaitingUp) return { status: 503, reply: { where: this.where(), error: this.notUpYet(), ...(this.awaitingUp.failed ? { bringUpFailed: this.awaitingUp.failed } : { awaitingUp: true }) } };
    if (route === "/saved") return { status: 200, reply: { where: this.where(), ...this.saved() } };
    // `waitSec`: how long the caller will have what is in hand waited for (a build, a command); ten minutes when it does not say.
    if (route === "/hold") {
      const taken = await this.takeHold({ ...(Number(body.waitSec) >= 0 && body.waitSec !== undefined ? { waitMs: Number(body.waitSec) * 1000 } : {}), ...(Number(body.forSec) > 0 ? { forMs: Number(body.forSec) * 1000 } : {}), ...(typeof body.by === "string" ? { by: body.by.slice(0, 80) } : {}) });
      return { status: taken.held ? 200 : 409, reply: { where: this.where(), ...taken } };
    }
    if (route === "/images") {
      if (!this.options.imagesOfTree) return { status: 200, reply: { where: this.where(), known: false } };
      let rows: Array<{ service: string; ok: boolean; image: string; detail: string }> | undefined;
      try {
        rows = this.options.imagesOfTree();
      } catch {}
      return { status: 200, reply: { where: this.where(), known: Boolean(rows), ...(rows ? { images: rows } : {}) } };
    }
    if (route === "/release") return { status: 200, reply: { where: this.where(), ...this.release() } };
    if (route === "/take-check") return { status: 200, reply: { where: this.where(), ...(await this.takeCheck(body)) } };
    if (route === "/seal") {
      // A take that is not one is refused before anything is sealed: its asker would wait for a manifest that never comes.
      if (body.take !== undefined && !takeOf(body.take).take) return { status: 200, reply: { where: this.where(), ok: false, reason: takeOf(body.take).error } };
    }
    if (route === "/seal") return { status: 200, reply: { where: this.where(), ...(await this.seal({ ...(body.take !== undefined ? { take: takeOf(body.take).take! } : {}), ...(Number(body.waitSec) > 0 ? { waitMs: Number(body.waitSec) * 1000 } : {}), ...(body.kind === "stop" || body.kind === "freeze" ? { kind: body.kind } : {}), ...(typeof body.token === "string" && body.token ? { token: body.token } : {}), ...(typeof body.by === "string" && body.by ? { by: body.by.slice(0, 80) } : {}), ...(Number(body.forSec) > 0 ? { forMs: Number(body.forSec) * 1000 } : {}) })) } };
    if (route === "/unseal") return { status: 200, reply: { where: this.where(), ...(await this.unseal({ wait: body.wait === true, ...(typeof body.token === "string" && body.token ? { token: body.token } : {}), ...(body.force === true ? { force: true } : {}) })) } };
    if (route === "/dev") {
      if (!this.options.setDev) return { status: 404, reply: { where: this.where(), error: "this daemon has no dev mode" } };
      if (this.lock !== "open") return { status: 423, reply: { where: this.where(), ok: false, error: `the workspace is ${this.lock}: a dev command is set when it is open`, lock: this.lock } };
      const service = typeof body.service === "string" ? body.service : "";
      if (!service) return { status: 200, reply: { where: this.where(), ...this.modesState() } };
      return { status: 200, reply: { where: this.where(), ...(await this.options.setDev({ service, ...(typeof body.command === "string" && body.command.trim() ? { command: body.command.trim() } : {}), ...(body.forbid === true ? { forbid: true } : {}), ...(body.clear === true ? { clear: true } : {}) })), ...this.modesState() } };
    }
    if (route === "/close") return { status: 200, reply: { where: this.where(), ...this.closing() } };
    if (route === "/edit" || route === "/run") {
      // Sealed for a fork or a save: wait, bounded, for it to be lifted; closing: refused at once. Reads go on.
      if (this.lock === "sealing" || this.lock === "sealed") await this.until(() => this.lock === "open" || this.lock === "closing", this.sealedWaitMs);
      if (this.lock !== "open") return { status: 423, reply: { where: this.where(), ok: false, error: this.lock === "closing" ? "this sandbox is being destroyed: nothing can be edited or run in it any more" : "sealed for fork/save: nothing can be edited or run until it is lifted", lock: this.lock } };
      this.inFlight += 1;
      if (route === "/run") this.runsInFlight += 1;
      let edited: Awaited<ReturnType<WorkspaceCore["edit"]>>;
      try {
        if (route === "/run") return { status: 200, reply: await this.run(body as RunRequest) };
        edited = await this.edit(Array.isArray(body.operations) ? (body.operations as EditOperation[]) : []);
      } finally {
        this.inFlight -= 1;
        if (route === "/run") this.runsInFlight -= 1;
        for (const waiter of this.waiters.splice(0)) waiter();
      }
      // `confirm` (or `wait`, the same): the reply is this edit's own confirmation, when it is made live with no build. Waited for after the
      // edit itself has ended (it is no longer "an edit being written" to a seal or a hold).
      const live = edited.ok && edited.generation !== undefined && (body.confirm === true || body.wait === true) ? await this.editLive(edited.generation, Number(body.waitMs) > 0 ? Number(body.waitMs) : EDIT_WAIT_MS) : {};
      return { status: 200, reply: { where: this.where(), ...edited, ...live } };
    }
    if (route === "/read") {
      const files = readFiles(root, Array.isArray(body.files) ? (body.files as Array<{ path: string; from?: number; to?: number }>) : []);
      await this.workspace.flush();
      return { status: 200, reply: { where: this.where(), files } };
    }
    if (route === "/list") {
      await this.workspace.flush();
      return { status: 200, reply: { where: this.where(), ...this.list(body) } };
    }
    if (route === "/search") {
      await this.workspace.flush();
      return { status: 200, reply: { where: this.where(), ...this.search(body) } };
    }
    if (route === "/git") {
      // Read-only facts of the repository, outside the barrier: they are wanted most when a build is failing.
      await this.workspace.flush();
      return { status: 200, reply: { where: this.where(), ...this.gitFacts(body as { diff?: boolean; paths?: string[]; diffBytes?: number }), ...this.verifiedState() } };
    }
    if (route === "/snapshot") {
      // For the exporter: the snapshot of the tree as it is after a flush, with every branch the repository has.
      await this.workspace.flush();
      // `ok: false` with git's reason when it could not be taken: an export must not call missing work complete.
      const taken = await this.takeSnapshot();
      return { status: 200, reply: { where: this.where(), ok: !taken.error, ...taken } };
    }
    if (route === "/wait") {
      const passed = await this.barrier(Number(body.needs) || 0, (Number(body.timeoutSec) || 900) * 1000);
      const seen = await this.seen();
      // How the generation waited for was made live (a sync says what each service did): beside the wait's own answer.
      return { status: 200, reply: { where: this.where(), ...passed, ...(this.lastLive && !passed.buildFailed ? { lastLive: this.lastLive } : {}), ...(seen ? { seen } : {}) } };
    }
    return { status: 404, reply: { error: `no route ${route}` } };
  }

  /**
   * What the repository says of itself (design 3.3: branch, commit and uncommitted changes are owned by the workspace's
   * git): branch, HEAD and its tree, the base it was seeded from, the commits since, what is uncommitted, and the stat
   * (and, asked for, the diff) of the working tree against the base, or against HEAD when no base is known. Nothing is
   * written: no index refresh, no lock taken.
   */
  gitFacts(options: { diff?: boolean; paths?: string[]; diffBytes?: number } = {}): Record<string, unknown> {
    const git = (args: string[]): { ok: boolean; out: string } => {
      const ran = spawnSync("git", ["-C", this.options.root, "-c", "core.quotePath=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 64 * 1024 * 1024 });
      return { ok: ran.status === 0, out: ran.stdout ?? "" };
    };
    const empty = { branch: "", head: "", tree: "", commits: [] as string[], uncommitted: [] as Array<{ code: string; path: string }>, stat: "" };
    if (git(["rev-parse", "--is-inside-work-tree"]).out.trim() !== "true") return { ...empty, error: "this workspace holds no git repository" };
    const head = git(["rev-parse", "-q", "--verify", "HEAD^{commit}"]).out.trim();
    const wanted = this.options.base?.() ?? "";
    const base = wanted && /^[0-9a-f]{7,64}$/.test(wanted) && git(["cat-file", "-e", `${wanted}^{commit}`]).ok ? wanted : "";
    const commits = base && head ? git(["log", "--format=%h %s", "-n", "50", `${base}..HEAD`]).out.split("\n").filter(Boolean) : [];
    // -z: paths as they are, whatever they hold; a rename or copy is followed by the path it came from.
    const fields = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]).out.split("\0");
    const uncommitted: Array<{ code: string; path: string }> = [];
    for (let at = 0; at < fields.length; at += 1) {
      const field = fields[at]!;
      if (field.length < 4) continue;
      uncommitted.push({ code: field.slice(0, 2), path: field.slice(3) });
      if (/[RC]/.test(field.slice(0, 2))) at += 1;
    }
    const paths = (options.paths ?? []).map(path => insidePath(String(path))).filter((path): path is string => Boolean(path));
    const against = base || (head ? "HEAD" : "");
    const stat = against ? git(["diff", "--stat=100", against, "--", ...paths]).out.trimEnd().split("\n").slice(-60).join("\n") : "";
    const limit = Math.max(1000, Math.min(400_000, Number(options.diffBytes) || 60_000));
    const diff = options.diff && against ? git(["diff", against, "--", ...paths]).out.replace(/\n$/, "") : undefined;
    return {
      branch: git(["symbolic-ref", "--short", "-q", "HEAD"]).out.trim() || (head ? "HEAD" : ""),
      head,
      tree: head ? git(["rev-parse", "HEAD^{tree}"]).out.trim() : "",
      ...(base ? { base } : {}),
      ...(commits.at(-1)?.endsWith("rlocal: uncommitted at seed") ? { seededUncommitted: true } : {}),
      commits,
      uncommitted: uncommitted.slice(0, 300),
      ...(uncommitted.length > 300 ? { uncommittedCut: uncommitted.length } : {}),
      stat,
      ...(diff === undefined ? {} : { diff: diff.slice(0, limit), ...(diff.length > limit ? { diffCut: true } : {}) }),
    };
  }

  /**
   * What the LAST check of this sandbox proved (decision verified-is-the-last-check): the generation it ran on, and
   * the commit and tree the repository was at. Undefined when the last check failed, when no check has run, and on a
   * copy whose record is its source's. On disk, so it outlives this process.
   */
  verified(): { generation: number; head: string; tree: string; clean: boolean; uncommitted: string[]; at: string } | undefined {
    const kept = this.verifiedRecord();
    if (!kept || kept.failed || !this.ownRecord(kept)) return undefined;
    const { check: _check, sandbox: _sandbox, failed: _failed, failures: _failures, containers: _containers, ...said } = kept;
    return said;
  }

  /**
   * For /state and /git, one of: `verified` (this sandbox's last check passed); `lastCheckFailed` (this sandbox's
   * last check failed: an earlier pass is withdrawn); `verifiedInSource` (the record came with the disk: the check
   * ran in the sandbox this is a copy of, and none has run here). Only the first lets a ship go.
   */
  private verifiedState(): Record<string, unknown> {
    const kept = this.verifiedRecord();
    if (!kept) return {};
    if (!this.ownRecord(kept)) return kept.failed ? {} : { verifiedInSource: { sandbox: kept.sandbox ?? "", at: kept.at, generation: kept.generation, head: kept.head, tree: kept.tree } };
    if (kept.failed) return { lastCheckFailed: { at: kept.at, generation: kept.generation, head: kept.head, tree: kept.tree, ...(kept.failures?.length ? { failures: kept.failures.slice(0, 20) } : {}) } };
    return { verified: this.verified() };
  }

  /** Whether a record is of a check THIS daemon's sandbox ran: it names its sandbox, and a copy of the disk carries its source's. */
  private ownRecord(kept: { sandbox?: string }): boolean {
    return (kept.sandbox ?? "") === (this.options.sandbox?.id ?? "");
  }

  /** The record whole: with the check's own answer, which a check asked again at the same generation and tree is answered from. */
  private verifiedRecord(): VerifiedRecord | undefined {
    if (this.recordLost) return undefined;
    try {
      return JSON.parse(readFileSync(this.verifiedFile(), "utf8")) as VerifiedRecord;
    } catch {
      return undefined;
    }
  }
  private verifiedFile(): string {
    return join(this.options.stateDir, "verified.json");
  }

  /**
   * A check asked at a generation and a tree already recorded as verified BY THIS SANDBOX: the record's answer, at
   * once, and no probe runs (`fromRecord`, and when it was verified). Only while nothing a probe could see has
   * happened since the record was written, as far as this daemon can know:
   * - no edit, apply or commit (the generation, the commit, the tree);
   * - no command of the daemon's own /run started, ended or still running, whichever door asked for it. SEEN: only
   *   those. NOT SEEN: anything run beside the daemon (an agent's own shell in the sandbox, a `docker exec`, an
   *   ssh session), which is why:
   * - no agent host is registered in this sandbox (decision record-repeat-needs-health-and-no-host): an agent
   *   working here runs commands /run never sees, so with one registered a repeated check is always a real run
     (alive now, or at any time since the record: the daemon keeps when a host was last alive);
   * - no workload container died, started or restarted, every one the record named is still there (none at all is
   *   not "no change"), and every one is healthy NOW by Docker's own word (a container up and unhealthy has not
   *   died, and is not as it was when the check passed).
   * A NAMED LIMIT (decision record-limits-named): a request through the sandbox's own address that writes data
   * (an HTTP call to a service that changes rows) is not seen by any of these.
   * Otherwise, and with `again: true`, the check is a real run. Never on a copy, never from a failure.
   */
  private async checkFromRecord(generation: number): Promise<(CheckAnswer & { fromRecord: true; verifiedAt: string }) | undefined> {
    const kept = this.verifiedRecord();
    if (!kept?.check || kept.failed || this.recordOfPlanBefore || !this.ownRecord(kept) || kept.generation !== generation || this.applied !== generation) return undefined;
    // A record answers only for the production image: a service in dev mode is live, never verified. So only
    // while the production set the check ran on is still up beside the dev servers, and is of this generation.
    if (!this.onProduction(generation)) return undefined;
    const facts = this.gitFacts() as { head: string; tree: string };
    if (!facts.head || facts.head !== kept.head || facts.tree !== kept.tree) return undefined;
    let written = 0;
    try {
      written = statSync(this.verifiedFile()).mtimeMs;
    } catch {
      return undefined;
    }
    // An agent host alive now, or at any time since the record (it may have exited since: its last-alive time says).
    if (this.commandSince(written) || this.host() || this.hostLastAlive() >= written) return undefined;
    // A daemon that knows its workload's containers answers only from a record that named them.
    if (this.options.workload && !kept.containers) return undefined;
    try {
      if (this.options.workloadChanged && (await this.options.workloadChanged(written, kept.containers, this.probedSinceThaw()?.names))) return undefined;
      // The production set is as the record names it: the same containers, none ended or started since, each well now.
      if (this.besideOf && this.devServices().length) {
        if (!kept.production || !this.options.beside || (await this.options.beside.changed(written, kept.production))) return undefined;
      }
    } catch {
      return undefined;
    }
    return { ...kept.check, fromRecord: true, verifiedAt: kept.at };
  }

  /**
   * A command of this daemon's /run that is running now, or that started or ended at or after `sinceMs`: its name.
   * A command can change what no generation or tree shows (a migration, a DELETE). Only /run's own commands are
   * seen here; what runs beside the daemon is not.
   */
  private commandSince(sinceMs: number): string | undefined {
    let names: string[] = [];
    try {
      names = readdirSync(join(this.options.stateDir, "runs"));
    } catch {}
    for (const name of names) {
      const dir = this.runDir(name);
      if (existsSync(join(dir, "carried"))) continue;
      for (const file of ["status", "pid"]) {
        try {
          if (statSync(join(dir, file)).mtimeMs >= sinceMs) return name;
        } catch {}
      }
      if (this.readRun(name).running) return name;
    }
    return undefined;
  }

  /**
   * The record keeps what was verified (a generation, a commit, a tree) and loses the check's own answer: after an
   * apply or a seal the containers a probe would see may be others, so a check is no longer answered from it.
   */
  private forgetCheck(): void {
    const kept = this.verifiedRecord();
    if (!kept?.check) return;
    const { check: _check, ...said } = kept;
    this.writeVerified(said);
  }

  /**
   * Why the last check's answer is not on disk, when writing it failed. What was there before is then NOT the last
   * check's: it is removed, and whether or not that worked this daemon reads no record until one is written
   * (`verifiedRecord`), and /state says so (`checkRecordLost`). Never an earlier pass left standing in silence.
   */
  private recordLost: string | undefined;
  private writeVerified(record: VerifiedRecord): void {
    const file = this.verifiedFile();
    try {
      writeFileSync(`${file}.tmp-${process.pid}`, `${JSON.stringify(record)}\n`);
      renameSync(`${file}.tmp-${process.pid}`, file);
      this.recordLost = undefined;
    } catch (error) {
      let removed = true;
      try {
        rmSync(file, { force: true });
      } catch {
        removed = false;
      }
      this.recordLost = `the last check's answer (${record.failed ? "it failed" : "it passed"}, generation ${record.generation}) could not be written (${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 160)}); ${removed ? "the record before it was removed" : "the record before it could not be removed either, and is not read by this daemon"}: nothing is verified until a check is recorded`;
    }
  }

  /** The last check's answer, whichever it was: a pass is what was verified; a failure withdraws any pass before it. */
  private async recordCheck(generation: number, check: CheckAnswer, passed: boolean): Promise<void> {
    this.recordOfPlanBefore = false;
    const facts = this.gitFacts() as { head: string; tree: string; uncommitted: Array<{ path: string }> };
    if (!facts.head) return void rmSync(this.verifiedFile(), { force: true });
    const base = { sandbox: this.options.sandbox?.id ?? "", generation, head: facts.head, tree: facts.tree, clean: facts.uncommitted.length === 0, uncommitted: facts.uncommitted.map(entry => entry.path), at: new Date().toISOString() };
    if (!passed) return this.writeVerified({ ...base, failed: true, failures: (check.failures ?? []).slice(0, 40) });
    // The workload's containers as the check saw them: one of them gone later is a change. Not known: the pass is
    // recorded with none named, and is not answered from.
    let containers: string[] | undefined;
    try {
      containers = await this.options.workload?.();
    } catch {}
    // What was verified is the production image each service ran: named, so that "verified" says of what. And where:
    // the production set beside the dev servers (its containers, the stores it shared), when that is what was probed.
    const set = this.besideOf?.generation === generation ? await this.options.beside?.now().catch(() => undefined) : undefined;
    const modes = this.options.modes?.() ?? {};
    const images = set?.images ?? Object.fromEntries(Object.entries(modes).flatMap(([name, each]) => (each.image ? [[name, each.image]] : [])));
    this.writeVerified({ ...base, check, ...(containers ? { containers } : {}), ...(Object.keys(images).length ? { images } : {}), ...(set ? { production: { containers: set.containers, stores: set.stores } } : {}) });
  }

  /**
   * For an /edit asked with `confirm`: how its generation was made live, when that takes no build. Resolves
   *   - with `lastLive` (of this generation, or of a later one that an edit made since took it into) once the sync has
   *     ended: the same record /state and /wait give;
   *   - with `buildFailed` when a dev server broke on it (the sync's failure, as /wait gives it);
   *   - at once with `building: true` when a build is what makes it live (no `lastLive`): /wait is how to wait for one;
   *   - at once with nothing when nothing that runs is made from what changed, or when nothing is started now (a hold,
   *     a seal, the services down): `where` says what is applied;
   *   - with `timedOut: true` at the bound, the sync still running.
   */
  private async editLive(generation: number, boundMs: number): Promise<{ lastLive?: NonNullable<WorkspaceCore["lastLive"]>; buildFailed?: { generation: number; service?: string; lines: string[] }; building?: true; timedOut?: true }> {
    const deadline = Date.now() + boundMs;
    for (;;) {
      if (this.failure && this.failure.generation >= generation && !this.building) return { buildFailed: this.failure };
      if (this.applied >= generation && !this.down) return this.lastLive && this.lastLive.generation >= generation ? { lastLive: this.lastLive } : {};
      if (!this.building) return {};
      if (!this.buildingSync) return { building: true };
      if (Date.now() >= deadline) return { timedOut: true };
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private async edit(operations: EditOperation[]): Promise<EditResult & { generation?: number; rebuilds?: string[] }> {
    const steps: StepTime[] = [];
    const did = stepTimer("edit", steps);
    const result = applyEdit(this.options.root, operations);
    did("check and write the files");
    if (!result.ok) return { ...result, steps } as EditResult;
    // The generation this edit is: the daemon wrote the files itself and they are whole, so the tree is counted now,
    // with no wait for the watcher's event or for a burst to go quiet (those are for writers the daemon cannot see).
    const generation = this.workspace.count();
    did("count the change");
    const rebuilds = this.options.rebuilds?.(Object.keys(result.hashes ?? {})) ?? [];
    // What each service the edit concerns is running: whether the edit reaches a dev server, a restart or a build.
    const said = this.options.modes?.() ?? {};
    // Only of the services this edit touches (those `rebuilds` names).
    // A service whose image is not made from this workspace is not rebuilt by any edit: said as that, never as a build
    // (found live: "api is rebuilt for it" of a service that ran the image its environment deployed).
    const modes = Object.fromEntries(Object.entries(said).flatMap(([name, each]) => (rebuilds.includes(each.key ?? name) ? [[name, /not built from this workspace/.test(each.chosen) ? NOT_REACHED : each.mode]] : [])));
    did("which services it rebuilds");
    // Under a hold nothing is started: the files are written, a dev server takes them from the mounted tree by itself,
    // and the router holds clients that are not browsers on the public address until the hold ends. Said, so that
    // the reply never reads as "building" (found live: 34 s behind an automatic save, with the dev server reloaded in one).
    // Which of them the hold does not keep from the public address: a service whose dev server takes everything
    // pending by itself is passed once its reload is seen (`passes`, and the watch starts now); one that needs an
    // install, a restart or a build waits for the hold's end (`waits`).
    const held = this.held && this.held.until > Date.now() ? this.held : undefined;
    const reached = Object.entries(modes).filter(([, mode]) => mode !== NOT_REACHED).map(([name]) => ({ name, key: said[name]?.key ?? name }));
    let split: { passes: string[]; waits: string[] } | undefined;
    if (held && this.options.reloadOnly && this.options.reloaded && !this.down && !this.failedPending() && this.lock === "open") {
      let byItself: string[] = [];
      try {
        byItself = this.options.reloadOnly([...this.pendingPaths]);
      } catch {}
      split = { passes: reached.filter(each => byItself.includes(each.key)).map(each => each.name), waits: reached.filter(each => !byItself.includes(each.key)).map(each => each.name) };
      for (const each of reached) if (byItself.includes(each.key)) this.watchReload(each.key);
    }
    const hold = held ? { hold: { by: held.by, until: new Date(held.until).toISOString(), ...(split ?? {}) } } : {};
    return { ...result, generation, rebuilds, ...(Object.keys(modes).length ? { modes } : {}), ...hold, steps } as EditResult & { generation: number; rebuilds: string[] };
  }

  private list(body: Record<string, unknown>): { entries: Array<{ path: string; type: "file" | "directory"; size?: number }>; truncated?: boolean } {
    const root = this.options.root;
    const files = workspaceFiles(root);
    const entries: Array<{ path: string; type: "file" | "directory"; size?: number }> = [];
    if (typeof body.glob === "string") {
      const match = globToRegExp(body.glob);
      for (const path of files) if (match.test(path)) entries.push({ path, type: "file", size: statSync(join(root, path), { throwIfNoEntry: false })?.size ?? 0 });
    } else {
      const directory = body.path === undefined || body.path === "" || body.path === "." ? "" : insidePath(String(body.path));
      if (directory === undefined) return { entries: [] };
      const prefix = directory ? `${directory}/` : "";
      const seen = new Set<string>();
      for (const path of files) {
        if (!path.startsWith(prefix)) continue;
        const [first, ...rest] = path.slice(prefix.length).split("/");
        if (seen.has(first!)) continue;
        seen.add(first!);
        entries.push(rest.length ? { path: `${prefix}${first}`, type: "directory" } : { path, type: "file", size: statSync(join(root, path), { throwIfNoEntry: false })?.size ?? 0 });
      }
    }
    const max = 2000;
    return { entries: entries.slice(0, max), ...(entries.length > max ? { truncated: true } : {}) };
  }

  private search(body: Record<string, unknown>): { matches: Array<{ path: string; line: number; text: string; before: string[]; after: string[] }>; truncated?: boolean; error?: string } {
    const root = this.options.root;
    let pattern: RegExp;
    try {
      pattern = new RegExp(String(body.pattern ?? ""));
    } catch (error) {
      return { matches: [], error: `not a pattern: ${error instanceof Error ? error.message : String(error)}` };
    }
    const globs = Array.isArray(body.globs) && body.globs.length ? (body.globs as string[]).map(globToRegExp) : undefined;
    const context = Math.max(0, Math.min(10, Number(body.context) || 0));
    const max = Math.max(1, Math.min(500, Number(body.max) || 100));
    const matches: Array<{ path: string; line: number; text: string; before: string[]; after: string[] }> = [];
    for (const path of workspaceFiles(root)) {
      if (globs && !globs.some(glob => glob.test(path))) continue;
      let content: Buffer;
      try {
        if ((statSync(join(root, path)).size ?? 0) > READ_LIMIT * 16) continue;
        content = readFileSync(join(root, path));
      } catch {
        continue;
      }
      if (content.subarray(0, 8000).includes(0)) continue;
      const lines = content.toString("utf8").split("\n");
      for (const [index, text] of lines.entries()) {
        if (!pattern.test(text)) continue;
        if (matches.length >= max) return { matches, truncated: true };
        matches.push({ path, line: index + 1, text: text.slice(0, 400), before: lines.slice(Math.max(0, index - context), index), after: lines.slice(index + 1, index + 1 + context) });
      }
    }
    return { matches };
  }

  // ---- runs: started detached, their output and exit status in files, so they outlive a call and this process ----

  private runDir(name: string): string {
    return join(this.options.stateDir, "runs", name);
  }

  /** What is known of a run by its files: finished (exit code), still running, or unknown (it has no result and no process). */
  private readRun(name: string): { exitCode?: number; output: string; running?: boolean; unknown?: boolean; name: string; ranOn?: number; carried?: string } {
    const dir = this.runDir(name);
    let output = "";
    try {
      const text = readFileSync(join(dir, "out"));
      output = text.subarray(Math.max(0, text.length - 512 * 1024)).toString("utf8");
    } catch {}
    let ranOn: number | undefined;
    try {
      ranOn = Number(readFileSync(join(dir, "ranOn"), "utf8")) || undefined;
    } catch {}
    // A run of the sandbox this disk was copied from: readable, and never this sandbox's own running one.
    let carried: string | undefined;
    try {
      carried = readFileSync(join(dir, "carried"), "utf8").trim() || "another sandbox";
    } catch {}
    const base = { name, output, ...(ranOn ? { ranOn } : {}), ...(carried ? { carried } : {}) };
    try {
      return { ...base, exitCode: Number(readFileSync(join(dir, "status"), "utf8").trim()) };
    } catch {}
    let pid = 0;
    try {
      pid = Number(readFileSync(join(dir, "pid"), "utf8")) || 0;
    } catch {}
    let alive = false;
    try {
      if (pid) {
        process.kill(pid, 0);
        alive = true;
      }
    } catch {}
    // No result and nothing running: it was started and how it ended is not known. Never "it did not run".
    return alive && !carried ? { ...base, running: true } : { ...base, unknown: true };
  }

  /** Starts `command` detached from this process (it holds no stdin and survives the daemon); resolves when it has started. */
  private startRun(name: string, command: string, where: { workspace?: boolean; service?: string; container?: string }, ranOn: number): { error?: string } {
    const runner = this.options.runner ? this.options.runner(where) : where.service ? { error: `no way to run in ${where.service} from here` } : { argv: ["sh", "-c"] };
    if ("error" in runner) return { error: runner.error };
    const dir = this.runDir(name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ranOn"), String(ranOn));
    writeFileSync(join(dir, "out"), "");
    // The wrapper writes the exit status only when the command has ended, in one rename.
    const wrapper = 'exec >"$RLOCAL_RUN_DIR/out" 2>&1 </dev/null; "$@"; code=$?; echo $code >"$RLOCAL_RUN_DIR/status.tmp"; mv "$RLOCAL_RUN_DIR/status.tmp" "$RLOCAL_RUN_DIR/status"';
    const child = spawn("sh", ["-c", wrapper, "rlocal-run", ...runner.argv, command], { cwd: this.options.root, detached: true, stdio: "ignore", env: { ...process.env, RLOCAL_RUN_DIR: dir } });
    child.on("error", () => {});
    child.unref();
    writeFileSync(join(dir, "pid"), String(child.pid ?? 0));
    return {};
  }

  private async run(request: RunRequest): Promise<Record<string, unknown>> {
    const given = request.name ?? request.once;
    const name = given ? safeId(given) : `run-${Date.now().toString(36)}-${(this.runCounter += 1)}`;
    if (!name) return { where: this.where(), output: "", error: "a run's name is letters, digits, dot, dash, underscore and colon" };
    const limitMs = Math.max(1, Math.min(3600, request.timeoutSec ?? 120)) * 1000;
    const settle = async (waitMs: number) => {
      await this.until(() => !this.readRun(name).running, waitMs);
      return this.readRun(name);
    };
    // Asked for by name with no command: how that run stands now (waiting up to the call's limit for it to end).
    if (!request.command && given && existsSync(this.runDir(name))) return { where: this.where(), ...(await settle(request.timeoutSec ? limitMs : 0)) };
    // A command marked `once` that was already started is reported, not started again (design 4.5): finished, still
    // running, or unknown if it has no result and no process.
    if (request.once && !request.rerun && existsSync(this.runDir(name))) return { where: this.where(), ...(await settle(0)), recorded: true };
    let edit: (EditResult & { generation?: number; rebuilds?: string[] }) | undefined;
    if (request.edit) {
      edit = await this.edit(request.edit.operations ?? []);
      // A refused edit runs nothing: the command would run on code the caller did not mean.
      if (!edit.ok) return { where: this.where(), edit, output: "" };
    }
    const passed = await this.barrier(Math.max(request.needs ?? 0, edit?.generation ?? 0));
    // A failed generation does not refuse a command (ruled on the debug loop: a migration failed and `psql` in db was
    // refused, which stops the very inspection that fixes it). The command runs wherever its service is running,
    // against what was running before the failed edit, and the reply says so first. Refused only: a check (there is
    // nothing to check), and a command in a service that is itself not running.
    let beside: { generation: number; service?: string; lines: string[]; said: string } | undefined;
    // A command in a service runs in whichever of its containers is running (a service may have several replicas),
    // and is refused only when none is. What is said is what is so: a container that has stopped is not started by
    // an edit that reloads; an apply starts it.
    const inService = request.command && !request.check ? request.in?.service : undefined;
    const state = inService ? await this.options.serviceRunning?.(inService).catch(() => undefined) : undefined;
    if (inService && state && !state.running) {
      const failed = passed.buildFailed;
      const said = `Nothing was run: no container of ${inService} is running${state.why ? ` (${state.why})` : ""}${failed ? `, and generation ${failed.generation} failed${failed.service ? ` in ${failed.service}` : ""}` : ""}. Its containers are started by the next edit to the service's own files (its dev server does not answer, so they are restarted) or by the next apply (rlocal up, or an edit that is built). Its last output is in its logs. A command in a service that is running, or in the workspace, still runs.`;
      return { where: this.where(), ...(edit ? { edit } : {}), output: "", ...(failed ? { buildFailed: failed } : {}), notRunning: { service: inService, said } };
    }
    if (passed.buildFailed) {
      const failed = passed.buildFailed;
      if (!request.command || request.check) return { where: this.where(), ...(edit ? { edit } : {}), output: "", buildFailed: failed };
      // Not as `buildFailed`: that field means nothing ran.
      beside = { generation: failed.generation, ...(failed.service ? { service: failed.service } : {}), lines: failed.lines, said: `Generation ${failed.generation} failed${failed.service ? ` in ${failed.service}` : ""}: this command ran against what was running before the failed edit (generation ${this.applied}).` };
    }
    if (passed.timedOut) return { where: this.where(), ...(edit ? { edit } : {}), output: "", error: "the build of this generation is still running" };
    const ranOn = this.applied;
    const waited = passed.heldMs ? { waitedBehindHold: { ms: passed.heldMs, why: "a save of this sandbox was being taken: the build this command needed started when it was done" } } : {};
    let result: ReturnType<WorkspaceCore["readRun"]> | undefined;
    if (request.command) {
      const started = this.startRun(name, request.command, inService && state?.container ? { service: inService, container: state.container } : (request.in ?? { workspace: true }), ranOn);
      if (started.error) return { where: this.where(), ...(edit ? { edit } : {}), exitCode: 127, output: started.error, ranOn };
      // It outlives the call's limit: reported as running, with the name to read it by later.
      result = await settle(limitMs);
    }
    // A command can write files: flush again, and say so.
    const after = await this.workspace.flush();
    let check: (CheckAnswer & { fromRecord?: true; verifiedAt?: string }) | undefined;
    let promotion: Promotion | undefined;
    // Set only when the probes were run by this request (not on an answer from the record): the reply's `checkMs`.
    let checkMs: number | undefined;
    if (request.check && this.options.check && !result?.running) {
      const at = await this.barrier(after);
      // A check runs on the production image of this generation, started as production starts it: the production
      // set is started beside the dev servers first, and what that took is said beside the check's answer.
      promotion = !at.buildFailed && !at.timedOut ? await this.promote("a check") : undefined;
      // Already verified at this generation and tree, and nothing was run by this request that could have changed
      // what a probe sees: the record answers. `again: true` asks for the probes all the same.
      const kept = !request.again && !request.command && !at.buildFailed && !at.timedOut ? await this.checkFromRecord(at.generation) : undefined;
      if (kept) check = kept;
      else if (promotion && !promotion.ok && !(promotion.notHealthy && !promotion.superseded)) {
        // A set that could not be started (its pre-deploy exits, as with a store left out of the slice) has nothing
        // of its own to probe. What does not depend on it is asked all the same, of what is running: in a sandbox,
        // that the environment cannot be reached, with each reference the slice leaves dead. The check fails either way.
        const beside = promotion.superseded ? undefined : await this.options.check({ groups: ["Isolation"] }).catch(() => undefined);
        const rows = beside?.results ?? [];
        const said = [`the production image of this generation could not be built or started${promotion.service ? ` (${promotion.service})` : ""}: ${rows.length ? "its services were not checked (isolation was, on what is running)" : "nothing was checked"}`, ...(promotion.lines ?? []).slice(-6)];
        check = promotion.superseded
          ? { passed: 0, failed: 1, failures: [...(promotion.lines ?? []), "nothing was checked"] }
          : { passed: rows.filter(row => row.ok).length, failed: 1 + (beside?.failed ?? 0), failures: [...said, ...(beside?.failures ?? [])], ...(rows.length ? { results: [...said.map(detail => ({ group: "Health", ok: false, subject: "production", what: "start", target: "the production set", detail })), ...rows] } : {}) };
        await this.recordCheck(at.generation, check, false);
      } else {
        let ran: CheckAnswer;
        try {
          // What the whole check took here (loading the project, the container list, every probe), beside each row's own `ms`.
          const began = Date.now();
          ran = await this.options.check();
          checkMs = Date.now() - began;
          // The set came up with a service that is not healthy: the rest was probed all the same, the check fails
          // whatever the rows say, and its first failure is that sentence.
          if (promotion?.notHealthy) {
            const said = `${promotion.notHealthy} did not come up healthy on its production image: the rest of the production set was checked beside it${(promotion.lines ?? []).length ? ` (${(promotion.lines ?? [])[0]})` : ""}`;
            ran = { ...ran, failed: Math.max(1, ran.failed), failures: [said, ...(ran.failures ?? [])] };
          }
        } catch (error) {
          if (promotion?.notHealthy) void this.endBeside();
          // A check that could not be run is the last check all the same: no earlier pass stands behind it.
          await this.recordCheck(at.generation, { passed: 0, failed: 1, failures: [`the check could not be run (${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200)})`] }, false);
          throw error;
        }
        check = ran;
        // The record is the LAST check's answer. A check that passed, on a tree nobody changed while it ran: that
        // commit and tree are what was verified. Any other real run withdraws what an earlier check proved: a
        // failure is recorded as one, and so is a pass that cannot stand (the build failed, or the tree moved).
        // And only of the production image: what was probed must have been the production set of this very
        // generation (or a project with no service in dev mode), still up when the check ends.
        const stands = ran.failed === 0 && !at.buildFailed && !at.timedOut && (await this.workspace.flush()) === at.generation && this.onProduction(at.generation);
        await this.recordCheck(at.generation, ran.failed === 0 && !stands ? { ...ran, failures: ["the check passed, but the build had failed, the tree changed while it ran (superseded by an edit: ask again), or what it probed was not the production set of this generation: nothing is verified by it"] } : ran, stands);
        // A set a check failed on is not kept: the next check starts one afresh (a container of it that died is
        // not what the next answer should be of).
        if (!stands && (this.besideOf || promotion?.notHealthy)) void this.endBeside();
      }
    }
    const seen = await this.seen();
    // With a check, the caller's picture comes in the same reply: its look at this machine (after the verdict, so it
    // sees what the check left running), and the repository's facts with the last check's standing, as `/git` gives them.
    const look = request.look !== undefined && request.check && !result?.running ? await lookNamed(request.look, this.options.root) : undefined;
    const git = request.check && check ? { ...this.gitFacts(), ...this.verifiedState() } : undefined;
    // For how long what runs has been what the check saw: since this generation went live, the last promotion ended
    // (the production set beside the dev servers came up), or this daemon started, whichever is latest. A caller that asked something else of the sandbox while this request
    // was in flight (its pages) knows by it whether that was answered by the stack that was checked: only when this is
    // longer than its own wait. A duration, so no two clocks are compared.
    const unchangedMs = request.check && check ? Date.now() - Math.max(this.appliedAt, Date.parse(this.lastPromotion?.at ?? "") || 0, Date.now() - Math.round(process.uptime() * 1000)) : undefined;
    return { where: this.where(), ...(look ? { look } : {}), ...(git ? { git } : {}), ...(unchangedMs === undefined ? {} : { unchangedMs }), ...(checkMs === undefined ? {} : { checkMs }), ...(beside ? { ranBesideFailure: beside } : {}), ...(result ? result : { output: "" }), ranOn, ...waited, ...(after > passed.generation ? { changedTo: after } : {}), ...(edit ? { edit } : {}), ...(check ? { check } : {}), ...(promotion ? { promotion } : {}), ...(this.lastLive ? { lastLive: this.lastLive } : {}), ...(seen ? { seen } : {}) };
  }
  private runCounter = 0;
}

/** After a start after a seal fails: when it is tried again by itself (ms after each failure); then it stays failed. */
export const START_AGAIN_MS = [10_000, 60_000];

/** A seal's holder that named a token holds for this long unless it says otherwise or asks again, and never longer than the second. */
export const SEAL_HOLDER_MS = 15 * 60_000;
export const SEAL_HOLDER_MAX_MS = 60 * 60_000;

/** The longest a hold over a capture lasts before it lifts by itself. */
export const HOLD_MAX_MS = 60_000;

/** A synchronous child process that held the event loop for 100 ms or more: how long, what, and from where. */
export interface SyncBlock {
  at: number;
  ms: number;
  /** The program and its first plain words (`docker compose version`): never a value, a path or a variable. */
  what: string;
  /** The first frame of rlocal's own code that called it (`src/isolation.ts:188`). */
  where: string;
}

const syncBlocks: SyncBlock[] = [];
const SYNC_BLOCK_MS = 100;
let syncWatched = false;

/** For /state: the synchronous child processes of the last five minutes that held the loop for 100 ms or more, the longest first. */
export const slowSyncCalls = (now = Date.now()): SyncBlock[] => syncBlocks.filter(row => now - row.at <= LAG_WINDOW_MS).sort((a, b) => b.ms - a.ms).slice(0, 8);

/**
 * The calls that held this process's loop (`SYNC_BLOCK_MS` or more each) and ended while a request was here, or in the
 * `beforeMs` before it arrived: a request that arrives while the loop is held is not seen to arrive until the call
 * ends, so its wait shows as a block just before `arrivedAt`. `at` is when the call ended. Pure but for the record it reads.
 */
export function requestBlocks(arrivedAt: number, answeredAt: number, beforeMs = 10_000, rows: SyncBlock[] = syncBlocks): { blocks?: SyncBlock[] } {
  const seen = rows.filter(row => row.at >= arrivedAt - beforeMs && row.at <= answeredAt);
  return seen.length ? { blocks: seen.slice(-12) } : {};
}

/** What is kept of a command line: the program's name and the words after it that are plain (letters and dashes), up to the first that is not. */
export function plainCommand(program: unknown, args: unknown): string {
  // execSync is given one string: only its first word is the program's.
  const words = [(String(program).trim().split(/\s+/)[0] ?? "").split("/").pop() ?? ""];
  for (const word of Array.isArray(args) ? args : []) {
    if (words.length >= 4 || typeof word !== "string" || !/^[a-z][a-z-]*$/.test(word)) break;
    words.push(word);
  }
  return words.join(" ");
}

/** The first frame of a stack that is in rlocal's own source, as `src/<file>:<line>`. */
export function ownFrame(stack: string): string {
  // The first line is the error's, the second the wrapper's own frame.
  const found = /\/(src\/[\w.-]+\.ts):(\d+)/.exec(stack.split("\n").slice(2).join("\n"));
  return found ? `${found[1]}:${found[2]}` : "";
}

/**
 * In the daemon: every synchronous child process is timed, and one that held the event loop for 100 ms or more is
 * kept for /state (`loop.blocks`). While such a call runs the daemon answers nothing: an edit waits behind it. The
 * lag figure says how long the loop was held; this says by what. Costs a clock reading per call.
 */
export function watchSyncCalls(record: (block: SyncBlock) => void = block => void syncBlocks.push(block)): void {
  if (syncWatched) return;
  syncWatched = true;
  const cp = createRequire(import.meta.url)("node:child_process") as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const real = cp[name]!;
    cp[name] = function (this: unknown, ...args: unknown[]) {
      const began = performance.now();
      try {
        return real.apply(this, args);
      } finally {
        const ms = Math.round(performance.now() - began);
        if (ms >= SYNC_BLOCK_MS) {
          record({ at: Date.now(), ms, what: plainCommand(args[0], args[1]), where: ownFrame(new Error().stack ?? "") });
          while (syncBlocks.length > 200) syncBlocks.shift();
        }
      }
    };
  }
  syncBuiltinESMExports();
}

// Four looks a second: a block of a quarter of a second or more is always seen. (At 50 ms the timer itself was the
// daemon's largest cost at rest on a one-CPU sandbox: profiled, about a third of its 4.5 %.)
const LAG_EVERY_MS = 250;
const LAG_WINDOW_MS = 5 * 60_000;
const NO_CLIENT = () => ({ status: 503, reply: { noClient: true, error: "no client attached" } });

/**
 * The daemon's HTTP side for everything but `/apply`: a workspace route is JSON in and JSON out (a request id, in the
 * header `X-Request-Id` or the body's `id`, makes it safe to ask again); `/attach` is a relay saying it is here, held
 * open, on which the lines of requests going up are written.
 */
export function answerHttp(core: WorkspaceCore, request: IncomingMessage, response: ServerResponse): void {
  if (request.url === "/attach") {
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.flushHeaders();
    request.resume();
    const detach = core.attach(line => void response.write(line));
    response.on("close", detach);
    request.on("error", detach);
    return;
  }
  // The request's own marks (epoch ms): its headers arrived, its body was read, its answer was written.
  const arrivedAt = Date.now();
  let text = "";
  request.on("data", chunk => (text += chunk));
  request.on("end", () => {
    const readAt = Date.now();
    let asked: unknown = {};
    try {
      asked = JSON.parse(text || "{}");
    } catch {}
    const id = String(request.headers["x-request-id"] ?? (asked as { id?: string }).id ?? "") || undefined;
    const began = Date.now();
    void core.handle(request.url ?? "", asked, id).then(answer => {
      // The daemon's own share of what the caller waits: the rest is the way here (an exec, a process started for it).
      // A reply that splits its own time (a seal, an unseal, a ready) also says when it arrived here and when it
      // left: what a caller waited beyond these is the way here, not this daemon.
      const answeredAt = Date.now();
      response.writeHead(answer.status, { "content-type": "application/json", "x-rlocal-ms": String(answeredAt - began) });
      response.end(JSON.stringify(withPart(answer.reply, "request", { arrivedAt, readAt, answeredAt, ...requestBlocks(arrivedAt, answeredAt) })));
    });
  });
}

/** A glob (`**`, `*`, `?`) as a pattern over workspace-relative paths. Pure. */
export function globToRegExp(glob: string): RegExp {
  const source = glob
    .replace(/^\.?\/+/, "")
    .split("/")
    .map(part => (part === "**" ? "\u0000" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")))
    .join("/")
    .replaceAll("\u0000/", "(?:.*/)?")
    .replaceAll("/\u0000", "(?:/.*)?")
    .replaceAll("\u0000", ".*");
  return new RegExp(`^${source}$`);
}
