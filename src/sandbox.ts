import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, findConfigFile } from "./evaluate.ts";
import { projectSlug } from "./graph.ts";
import type { EnvironmentFacts } from "./environment.ts";
import type { ProjectDefinition } from "./graph.ts";
import { hostname } from "node:os";
import { connectionTo, disconnect, disconnectAll, downloadFile, execOnce, sessionCommand, startSession, uploadFile } from "./connection.ts";
import type { SandboxTarget } from "./connection.ts";
import { exportForDestroy, exportOnce } from "./export.ts";
import type { Exported, Far } from "./export.ts";
import { git as gitIn, dropSeedRefs, inheritSeedScript, keepSeedRef, makeSeed, seedPath, seedRecordScript, seedScript, seedable } from "./seed.ts";
import type { Seed } from "./seed.ts";
import { COPY_BOOT_SHELL, HOLD_SHELL, RELEASE_SHELL } from "./isolation.ts";
import type { Loaded } from "./load.ts";
import { planLocal } from "./plan.ts";
import { AS_IS_HEADER, AS_IS_VALUE, dashboardOrigins } from "./preview-headers.ts";
import { PUBLIC_UNHELD } from "./compose.ts";
import type { LocalPlan, Slice } from "./plan.ts";
import { FORK_BUSY, NO_DATALESS_SAVE, cleanup, createProject, createSandbox, deleteTemplate, destroySandbox, environmentVolumes, heldToken, isUnchecked, leftoverUnchecked, listCaptures, listTemplates, listUnchecked, liveSandboxes, markPending, raildevCli, readSandbox, recordVm, renameTemplate, sandboxRoom, saveTemplate, templateExists, templateName, uncheckedName } from "./raildev.ts";
import type { SandboxCreate, SandboxFacts, TemplateFacts } from "./raildev.ts";
import { StateDir, readOverrides } from "./state.ts";
import { mark, remoteTimingEnv, shellMark, timingFile } from "./timing.ts";
import { createIgnore, excludedBy, manifestDigest, manifestOf as filesOf } from "./sync.ts";
import { c, duration, heading, out, sym, table } from "./ui.ts";

// `rlocal sandbox`: run the project in a Railway sandbox instead of on this
// machine, and reach it over the internet. A sandbox is a root Linux VM with
// a Docker engine, so the same `rlocal up` runs inside it unchanged. The only
// difference is the front door: each public service gets a domain the
// sandbox publishes (TLS at Railway's edge), passed in with --public-domain.
//
// Everything goes through the `railway` CLI the user is logged in with; this
// file never reads a token.
//
// `--target raildev` aims the same CLI at Railway's local development
// environment instead (src/raildev.ts). That sandbox is recorded in its own
// file, so a project can have one on each target. On raildev the sandbox is
// created through the API rather than the CLI, because only the API can ask
// for a size, mount forks of the environment's volumes (`--volume db=fork`)
// and fork a sandbox together with its volumes (`rlocal sandbox fork`).
//
// The working tree stays outside: every `sandbox up` syncs it in again, and
// sends only the files that changed since the last sync to that sandbox.

export type Target = "railway" | "raildev";

let backend: { target: Target; bin: string; env?: NodeJS.ProcessEnv } = { target: "railway", bin: "railway" };

export async function useTarget(target: Target): Promise<void> {
  backend = target === "raildev" ? { target, ...(await raildevCli()) } : { target, bin: "railway" };
}

export const currentTarget = (): Target => backend.target;

const TOOL_DIR = "/opt/rlocal";
const WORK_DIR = "/work";
/** Where a forked environment volume is mounted in the sandbox, by service name. */
const DATA_DIR = "/data";
/** Sandbox domains each need a port of their own; these are the router's. */
const FIRST_PORT = 8101;
/** The largest sandbox raildev places today (docs/ubersandbox-scope.md, B7), and the region that has room for it. */
const RAILDEV_SIZE = { cpu: 4, memoryGB: 8, region: "us-west2" };
/**
 * The sizes a sandbox can be asked for by name. "large" builds fastest; "small" is what many forks side by side should
 * be: a 2 GB fork costs its host about 0.7 GB running Postgres on real data, about 1.4 GB running an api slice (docs/ubersandbox-scope.md, O1 and O6;
 * measured when small was 1 vCPU / 2 GB). No size is 1 vCPU (decision smallest-sandbox-is-two-vcpu): on one the daemon never builds the production
 * image in the background. Small and medium have the same vCPUs, so a size is told by its memory (`sizeNameOf`), never by its vCPUs.
 */
export const SANDBOX_SIZES = { small: { cpu: 2, memoryGB: 2 }, medium: { cpu: 2, memoryGB: 4 }, large: { cpu: 4, memoryGB: 8 } } as const;
/**
 * A size by name, from what was asked for (GB) or what the machine reported (MB): under 3 GB is a small, under 6 a medium, more a large.
 * By memory, since small and medium have the same vCPUs; a sandbox made at 1 vCPU, when small was that, is a small whatever its memory. Pure.
 */
export function sizeNameOf(size: { cpu?: number; memoryGB?: number; memoryMb?: number } | undefined): SandboxSize | undefined {
  if (!size) return undefined;
  if (size.cpu !== undefined && size.cpu <= 1) return "small";
  const gb = size.memoryGB ?? (size.memoryMb !== undefined ? size.memoryMb / 1000 : undefined);
  return gb === undefined ? undefined : gb < 3 ? "small" : gb < 6 ? "medium" : "large";
}
/**
 * What a fork asks the platform for: the size named, else what its source was asked for, else what its source reported. A fork does not
 * inherit a size, so a source with no record of either is left to the platform. A source that is a small made at 1 vCPU asks for today's small. Pure.
 */
export function forkResources(named: SandboxSize | undefined, source: { requested?: { cpu: number; memoryGB: number }; size?: { cpu: number; memoryMb: number } }): { cpu: number; memoryGB: number } | undefined {
  if (named) return { ...SANDBOX_SIZES[named] };
  const known = source.requested ?? (source.size ? { cpu: source.size.cpu, memoryGB: Math.max(1, Math.round(source.size.memoryMb / 1000)) } : undefined);
  if (!known) return undefined;
  return known.cpu <= 1 ? { ...SANDBOX_SIZES.small } : known;
}
export type SandboxSize = keyof typeof SANDBOX_SIZES;
/**
 * What a create asks for next when the platform had no room for `asked`: the small size, once, when what was asked is larger than it.
 * Never the platform's own default (1 vCPU / 1 GB): no sandbox of ours runs on 1 vCPU (decision smallest-sandbox-is-two-vcpu). Pure.
 */
export function smallerAfterNoRoom(asked: { cpu: number; memoryGB: number }): { cpu: number; memoryGB: number } | undefined {
  const small = SANDBOX_SIZES.small;
  return asked.cpu > small.cpu || asked.memoryGB > small.memoryGB ? { ...small } : undefined;
}
/** The error of a create that found no room at any size rlocal asks for: what the platform said to each, and what to do. Pure. */
export function noRoomError(tried: { size: { cpu: number; memoryGB: number }; said: string }[]): string {
  const words = tried.map(({ size, said }) => `${size.cpu} vCPU / ${size.memoryGB} GB: ${said.split("\n")[0]}`).join("; ");
  return `No sandbox could be made at a size rlocal runs on (${words}). Nothing smaller was asked for: rlocal does not run on 1 vCPU. Free room first (rlocal sandbox status shows this checkout's sandboxes and forks; rlocal sandbox destroy removes one), or try again later. RLOCAL_SANDBOX_SIZE=default asks for the platform's own default size instead, by your choice: builds are slow on it and the production image is never built in the background.`;
}
/** The size words of a start's "running" line: what was asked for, or that the platform's default was asked for by name. Pure. */
export function askedSizeWords(requested: { cpu: number; memoryGB: number } | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (requested) return `${requested.cpu} vCPU / ${requested.memoryGB} GB`;
  return env.RLOCAL_SANDBOX_SIZE === "default" ? "the platform's default size (RLOCAL_SANDBOX_SIZE=default; what it has is said once it answers)" : "size unknown";
}
export function toSandboxSize(value: unknown): SandboxSize | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && value in SANDBOX_SIZES) return value as SandboxSize;
  throw new Error(`size must be one of ${Object.entries(SANDBOX_SIZES).map(([name, size]) => `"${name}" (${size.cpu} vCPU / ${size.memoryGB} GB)`).join(", ")}; got ${JSON.stringify(value)}.`);
}
/** The most forks one `sandbox fork` makes. The platform took 20 at once (O1); what really limits it is the memory of the host the base runs on. */
export const MAX_FORKS = 24;

interface SandboxInfo {
  id: string;
  status: string;
  region?: string;
  domains: Array<{ prefix: string; port: number; domain: string }>;
}

/** One sandbox: the one a project runs in, or a fork of it. */
export interface Box {
  id: string;
  /** The platform's name for it (`Sandbox.name`), given at create on the workspace path. Its workspace's branch has the same name. */
  name?: string;
  project?: string;
  environment?: string;
  /** Service name (or "canvas") -> `domain@port`. */
  domains: Record<string, string>;
  region?: string;
  /** What the machine reported from inside: vCPUs and megabytes of memory. */
  size?: { cpu: number; memoryMb: number };
  /** What was asked of the platform for it. A fork does not inherit a size, so this is what a fork asks for again. */
  requested?: { cpu: number; memoryGB: number };
  createdAt?: string;
  /** SHA-256 of the environment snapshot this machine was handed (or, for a fork, holds as a copy of its source's disk). Never the snapshot. */
  snapshot?: string;
  /**
   * With `template`: the volumes are forks of the ENVIRONMENT's volumes as they were when this sandbox was created, not of data saved in
   * the template (a start from an automatic template, which is taken for its built images). Absent with a template: the data is the template's.
   */
  environmentData?: true;
}

export interface MountedFork {
  /** Where the fork is mounted in the sandbox. */
  mountPath: string;
  /** The environment volume instance it was forked from. */
  source: string;
  /** The service that owns the source volume in the environment. */
  service: string;
  /** Names of the credentials taken over from the source service. Names only. */
  credentials: string[];
}

export interface ForkRecord extends Box {
  label: string;
  /** The sandbox it was forked from. */
  parent: string;
  /** The one kept by `sandbox destroy --keep`, when the others were destroyed. */
  kept?: boolean;
  /** Workspace path: the fork this one's disk was copied from, when that was not the base (the first fork of the request). */
  via?: string;
}

export interface Saved extends Box {
  /** raildev only: the record of the project rlocal created for this sandbox. */
  ledger?: string;
  /** Forks of the environment's volumes mounted in it, by service name. */
  volumes?: Record<string, MountedFork>;
  /** The arguments of the last `rlocal up` inside, so a fork brings the same slice up. */
  upArgs?: string[];
  forks?: ForkRecord[];
  /** Names of forks that were asked for and do not exist yet, so nothing else takes the same name. */
  forking?: string[];
  /** The template (`rlocal sandbox save`) this sandbox was started from, if it was. */
  template?: string;
  /** Workspace path: the fork that became home when it was kept (`sandbox destroy --keep`). A pointer; the fork's facts are the platform's and its own. */
  home?: string;
  /** `app` when `sandbox up --preview-headers app` asked for the apps' own frame headers; absent: the dashboard may frame them (src/preview-headers.ts). */
  previewHeaders?: "app";
}

/**
 * What a template is, beyond the platform's checkpoint: which project it holds,
 * which slice was running and on what data. One copy travels inside the
 * template (a file on its disk, with what was last synced there, so whoever
 * starts from it sends only what differs); another, without the file list, is
 * kept in the project's state so the checkout that saved it can list it.
 */
export interface TemplateRecord {
  name: string;
  savedAt: string;
  /** The sandbox it was saved from. */
  from: string;
  /** That sandbox's name (a save can be resumed by it: the platform's own list does not say what a save was taken from). */
  fromName?: string;
  project?: string;
  environment?: string;
  /** The project's directory name inside the sandbox. */
  slug: string;
  /** The `rlocal up` arguments it was running with (the slice), mounts left out. */
  upArgs: string[];
  /** Forks of the environment's volumes it holds, by service name. */
  volumes?: Record<string, MountedFork>;
  size?: { cpu: number; memoryMb: number };
  /** Milliseconds the platform took to save it. */
  savedInMs?: number;
  /** Saved by rlocal itself after a verified bring-up, under a name that says what its built images depend on (`autoTemplateName`). */
  automatic?: boolean;
  /** False when it was saved without the data: a sandbox started from it mounts fresh forks of the environment's volumes. */
  data?: boolean;
}

export interface SandboxFlags {
  project?: string;
  environment?: string;
  idleMinutes: number;
  /** `service -> "fork" | "new"`: which environment volumes to bring as copy-on-write forks. */
  volumes?: Record<string, string>;
  /** Act on this fork (by label or id) instead of the project's own sandbox. */
  box?: string;
  /** `sandbox fork`: how many, what to call them, and where each one's bring-up log goes. */
  count?: number;
  label?: string;
  /** `sandbox fork --labels a,b,c`: one fork per name, instead of a count. */
  labels?: string[];
  logDir?: string;
  /** `sandbox up` (when it creates the sandbox) and `sandbox fork`: small, medium or large. */
  size?: string;
  /** `sandbox destroy --keep <label>`: destroy every fork but this one; the base stays. */
  keep?: string;
  /** `sandbox down`: also delete the data volumes inside. */
  deleteVolumes?: boolean;
  /** `sandbox up --from-template <name>`: start the new sandbox from a saved template instead of from nothing. */
  template?: string;
  /** `sandbox templates --delete <name>`. */
  deleteTemplate?: string;
  /** `sandbox up --preview-headers app|dashboard`: whose frame headers the sandbox's addresses serve. Remembered. */
  previewHeaders?: "app" | "dashboard";
  /** Workspace path, `sandbox up` with no sandbox recorded: carry on in the sandbox of this name (or id). Running, else its capture or save, else what it exported here (`chooseResume`). */
  resume?: string;
  /** `sandbox up --no-auto-template`: neither start from an automatic template nor save one. Default: both. */
  autoTemplate?: boolean;
  /** `sandbox up --template-data`: when the automatic template carries data, start on the template's copy of it instead of fresh forks of the environment's volumes. Only ever by this explicit word. */
  templateData?: boolean;
}

function scope(saved: { project?: string; environment?: string }): string[] {
  return [...(saved.project ? ["--project", saved.project] : []), ...(saved.environment ? ["--environment", saved.environment] : [])];
}

function railway(args: string[], options: { input?: Buffer; cwd: string }): { status: number; stdout: string; stderr: string } {
  const began = performance.now();
  const result = spawnSync(backend.bin, args, { cwd: options.cwd, input: options.input, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: backend.env });
  // Blocking: nothing else in this process runs while it waits.
  mark("exec", { how: "blocking", verb: `${args[0]} ${args[1]}`, box: args[2] === "--id" ? args[3] : undefined, ms: Math.round(performance.now() - began), inBytes: options.input?.length ?? 0 });
  if (result.error) throw new Error(`Could not run the railway CLI: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

// The CLI prints a warning line before its JSON.
function parseJson<T>(text: string): T {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error(`Unexpected output from railway: ${text.trim().slice(0, 300)}`);
  return JSON.parse(text.slice(start)) as T;
}

const savedName = (target: Target = backend.target): string => (target === "raildev" ? "sandbox.raildev.json" : "sandbox.json");

function savedPath(loaded: Loaded): string {
  return loaded.state.path(savedName());
}

export function readSaved(loaded: Loaded): Saved | undefined {
  return readRecord(loaded.state.dir);
}

/** The sandbox recorded for a project, read from its state directory (`<root>/.railway/local`). */
export function readRecord(stateDir: string, target: Target = backend.target): Saved | undefined {
  try {
    return JSON.parse(readFileSync(join(stateDir, savedName(target)), "utf8")) as Saved;
  } catch {
    return undefined;
  }
}

function writeSaved(loaded: Loaded, saved: Saved): void {
  loaded.state.write(savedName(), `${JSON.stringify(saved, null, 2)}\n`);
}

/** Whether the record of some forked volume holds no credential names (a start that was cut off before it wrote them, or one made before they were written at the sync). Pure. */
export function lacksCredentialNames(saved: Pick<Saved, "volumes"> | undefined, forked: string[]): boolean {
  return forked.some(name => saved?.volumes?.[name] !== undefined && !(saved.volumes[name]!.credentials ?? []).length);
}

/**
 * Puts the NAMES of the credentials each forked volume's data was created with into the record, in memory and on disk, at once:
 * a status asked while the bring-up is still running (the daemon inside says ready before this side's `up` returns) reads the
 * record on disk. Only the record of the same sandbox is written, and only its volumes' names: whatever else was written to it
 * meanwhile is kept. Never a value.
 */
export function recordCredentialNames(loaded: Loaded, saved: Saved, names: Record<string, string[]>): void {
  for (const [name, list] of Object.entries(names)) if (saved.volumes?.[name]) saved.volumes[name]!.credentials = list;
  const disk = readSaved(loaded);
  if (!disk || disk.id !== saved.id || !disk.volumes) return;
  let changed = false;
  for (const [name, list] of Object.entries(names)) {
    const volume = disk.volumes[name];
    if (!volume || JSON.stringify(volume.credentials ?? []) === JSON.stringify(list)) continue;
    volume.credentials = list;
    changed = true;
  }
  if (changed) writeSaved(loaded, disk);
}

/**
 * Changes the record under a lock: forks are made at the same time, by one process or several, and each adds itself.
 * The lock is a directory (made atomically); one left behind by a process that died is taken over after 10 s.
 */
function updateSaved(loaded: Loaded, change: (saved: Saved) => Saved): Saved {
  const lock = `${savedPath(loaded)}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      let stale = attempt > 400;
      try {
        stale ||= Date.now() - statSync(lock).mtimeMs > 10_000;
      } catch {
        // Released in the meantime.
      }
      if (stale) {
        try {
          rmdirSync(lock);
        } catch {
          // Someone else took it over.
        }
      } else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    const now = readSaved(loaded);
    if (!now) throw new Error("The sandbox's record is gone (it was destroyed while this was running).");
    const next = change(now);
    const file = savedPath(loaded);
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    return next;
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Taken over as stale.
    }
  }
}

/** The fork named by label or id, or the project's own sandbox when no name is given. */
export function pickBox(saved: Saved, name?: string): Box {
  // After keep-one, home is the kept fork: a call that names no sandbox acts there. "base" still names the base.
  if (!name && saved.home && saved.forks?.some(fork => fork.id === saved.home)) name = saved.home;
  if (!name || name === "base" || name === saved.id) return saved;
  const fork = saved.forks?.find(candidate => candidate.label === name || candidate.id === name);
  if (!fork) throw new Error(`No fork named "${name}". Forks: ${saved.forks?.map(candidate => candidate.label).join(", ") || "none"}.`);
  return { ...fork, project: fork.project ?? saved.project, environment: fork.environment ?? saved.environment };
}

const WARNING = /^Warning: Railway sandboxes are experimental.*\n/m;

/** Runs a shell command in the sandbox, streaming its output. */
export function execStreaming(cwd: string, saved: Box, command: string, input?: Buffer, sink: (text: string) => void = text => void process.stdout.write(text), ended?: AbortSignal): Promise<number> {
  return new Promise(resolve => {
    const began = performance.now();
    const child = spawn(backend.bin, ["sandbox", "exec", "--id", saved.id, ...scope(saved), "--", command], { cwd, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env: backend.env });
    // Ended from here (a step that passed its bound): the process that holds the stream is killed; what ran in the sandbox is not.
    ended?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    child.on("close", () => mark("exec", { how: "streaming", verb: "sandbox exec", box: saved.id, ms: Math.round(performance.now() - began), inBytes: input?.length ?? 0 }));
    const forward = (chunk: Buffer) => {
      const text = chunk.toString().replace(WARNING, "");
      if (text) sink(text);
    };
    child.stdout.on("data", forward);
    child.stderr.on("data", forward);
    if (input) child.stdin!.end(input);
    child.on("close", code => resolve(code ?? 1));
  });
}

/**
 * Runs a shell command in the sandbox and returns what it printed, without
 * blocking this process: the MCP server calls it while it answers other tools.
 */
/** The daemon's own step times of a seal, as one line for a timing mark. */
const stepsSaid = (steps: Array<{ step: string; ms: number }> | undefined): string => (steps ?? []).map(each => `${each.step} ${each.ms}`).join("; ");

/**
 * What to do about the lock a re-opened sandbox's daemon reports: a seal with no fork of this checkout in flight
 * was left by a client that died between /seal and /unseal, and is lifted by /unseal (never by `rlocal up`).
 */
export const sealLeft = (lock: string | undefined, forking: string[]): "open" | "lift" | "busy" => (lock !== "sealed" && lock !== "sealing" ? "open" : forking.length ? "busy" : lock === "sealed" ? "lift" : "busy");

/**
 * The bring-up's one exec has steps, and each has a bound that fits it: no step waits without one.
 *
 * A bound is always on no progress, never on total time, and nothing here ends a stream that is still printing.
 *
 * - `reach`: from the exec being sent to the first line from a shell in the sandbox (until then nothing has been
 *   said at all, so the time since it was sent IS the time without progress). Normally about 3 s plus the
 *   time to send what it carries (measured: 0.6 s for 25 KB, 1.3 s for 100 KB). Bound: 45 s plus 1 s per 50 KB.
 *   Nothing has run there but `mkdir -p`, `mktemp -d` and an unpack into that new directory: safe to run again.
 * - `stage`: from that line to "staged" (the trees put in place, the seed taken, a copy's Docker awaited). Normally
 *   3 to 15 s; the copy's Docker wait alone is bounded at 60 s inside. Bound: 180 s with NO new line from the
 *   sandbox (never on the step's total time: a staging that is still saying things is not ended). Every stage
 *   script checks what is there before it changes it (a tree by its digest, a seed by its mark), so it is safe to
 *   run again.
 * - `up`: `rlocal up` in the sandbox, which builds: minutes, with its own bounds inside and its output streaming. It
 *   is not ended from here, and NOT run again by itself (a second `rlocal up` beside a first is not this side's to
 *   start); a silence is said, once a minute, and with it the caller ASKS the sandbox, by a short exec of its own,
 *   for the facts that explain a stall (`ask`, answered through `answered()`). A stream that prints is never ended.
 *   Only when the stream has been silent AND no such ask has been answered for `deafMs` (5 minutes: five separate
 *   10 s asks a minute apart, where the longest loss of the exec gateway seen was seconds and a machine that is
 *   only slow answers one of five) is the wait ended: the machine itself has stopped answering.
 *
 * `check()` is asked once a second: `hung` ends the exec; `tell` is a line for the person.
 */
export function stepWatch(inputBytes: number, now: () => number = () => performance.now(), bounds: { reachMs?: number; stageMs?: number; tellMs?: number; silenceMs?: number; deafMs?: number } = {}) {
  const deafMs = bounds.deafMs ?? 5 * 60_000;
  /** Since when no ask has been answered (undefined: the last one was, or the stream printed since). */
  let deafSince: number | undefined;
  const reachMs = bounds.reachMs ?? 45_000 + Math.ceil(inputBytes / 50_000) * 1000;
  const stageMs = bounds.stageMs ?? 180_000;
  const tellMs = bounds.tellMs ?? 10_000;
  const silenceMs = bounds.silenceMs ?? 60_000;
  let step: "reach" | "stage" | "up" = "reach";
  let began = now();
  let heard = now();
  let told = -Infinity;
  const seconds = (ms: number) => Math.round(ms / 1000);
  return {
    get step() {
      return step;
    },
    reached: (): void => void ((step = "stage"), (began = now()), (heard = now()), (told = -Infinity)),
    staged: (): void => void ((step = "up"), (began = now()), (heard = now()), (told = -Infinity)),
    output: (): void => void ((heard = now()), (deafSince = undefined)),
    /** What became of the ask that went with a silence line. */
    answered: (ok: boolean): void => void (deafSince = ok ? undefined : (deafSince ?? now())),
    check(): { hung?: { step: "reach" | "stage" | "up"; seconds: number; what: string }; tell?: string; ask?: true } {
      const waited = now() - began;
      if (step === "reach") {
        if (waited > reachMs) return { hung: { step, seconds: seconds(waited), what: "the sandbox did not answer the exec that carries rlocal and the workspace" } };
        if (waited > tellMs && told === -Infinity) return (told = now()), { tell: `waiting for the sandbox to answer its first exec (${seconds(waited)} s so far; it is ended and sent again after ${seconds(reachMs)} s)` };
      } else if (step === "stage") {
        if (now() - heard > stageMs) return { hung: { step, seconds: seconds(now() - heard), what: "the sandbox answered and then said nothing more while putting rlocal and the workspace in place" } };
        if (waited > 2 * tellMs && told === -Infinity) return (told = now()), { tell: `waiting for the sandbox to put rlocal and the workspace in place (${seconds(waited)} s so far; ended and tried again only after ${seconds(stageMs)} s with no new line from it)` };
      } else if (deafSince !== undefined && now() - deafSince > deafMs && now() - heard > deafMs) {
        return { hung: { step, seconds: seconds(now() - heard), what: "the sandbox stopped answering while rlocal up ran in it: nothing from the stream, and no answer to a separate short exec" } };
      } else if (now() - heard > silenceMs && now() - told > silenceMs) return (told = now()), { tell: `nothing from rlocal up in the sandbox for ${seconds(now() - heard)} s`, ask: true };
      return {};
    },
  };
}

/**
 * Shell: two lines about the CPU a machine is really getting, beside its load average. The first is the percent of
 * one second the hypervisor ran something else in place of this machine (steal, from /proc/stat); the second the
 * percent of the last ten seconds some task here waited for a CPU (/proc/pressure/cpu, `some avg10`). Measured on
 * one base within four minutes: steal 2% and then 24%, with the load average nearly the same. A time taken in a
 * sandbox says little without them.
 */
export const STEAL_SHELL = `st() { awk '/^cpu /{print $2+$3+$4+$5+$6+$7+$8+$9, $9}' /proc/stat; }; a=$(st); sleep 1; b=$(st); echo "$a $b" | awk '{ if ($3 > $1) printf "%d\\n", 100 * ($4 - $2) / ($3 - $1); else print -1 }'; sed -n 's/^some avg10=\\([0-9]*\\).*/\\1/p' /proc/pressure/cpu 2>/dev/null || echo -1`;

/** Percent of the CPU time between two `cpu` lines that the host took (steal); undefined when they say nothing. Pure. */
export function stealOver(before: { all: number; steal: number } | undefined, after: { all: number; steal: number } | undefined): number | undefined {
  if (!before || !after || !(after.all > before.all) || after.steal < before.steal) return undefined;
  return Math.round((1000 * (after.steal - before.steal)) / (after.all - before.all)) / 10;
}

/**
 * Shell: the few facts that explain a stall, for a machine that may barely be answering. Reads only; each line is
 * cheap, and Docker is asked last, under a bound of its own.
 */
export const STALL_SHELL = [
  `awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/{printf "%s %d MB\\n", $1, $2/1024}' /proc/meminfo`,
  `echo "load $(cut -d' ' -f1-3 /proc/loadavg)"`,
  // No sleep here (the ask is bounded at 10 s and an exec costs 2 to 3 of them): steal since the machine booted, and the last ten seconds' wait.
  `echo "cpu $(awk '/^cpu /{ all=$2+$3+$4+$5+$6+$7+$8+$9; printf "%d", all > 0 ? 100 * $9 / all : -1 }' /proc/stat) $(sed -n 's/^some avg10=\\([0-9]*\\).*/\\1/p' /proc/pressure/cpu 2>/dev/null || echo -1)"`,
  `dmesg 2>/dev/null | grep -iE 'out of memory|oom-kill|killed process' | tail -n 2 | sed 's/^/oom: /'`,
  `timeout 3 docker ps -a --format 'container {{.Names}} {{.State}}' 2>/dev/null | head -n 30`,
].join("\n");

/** What a stall's facts say, in one line, and whether they say the machine is out of memory. Pure. */
export function stallFacts(output: string): { line: string; outOfMemory: boolean } {
  const number = (name: string): number | undefined => {
    const found = new RegExp(`^${name}: (\\d+) MB$`, "m").exec(output);
    return found ? Number(found[1]) : undefined;
  };
  const [total, available, swapTotal, swapFree] = [number("MemTotal"), number("MemAvailable"), number("SwapTotal"), number("SwapFree")];
  const load = /^load (.+)$/m.exec(output)?.[1];
  const cpu = /^cpu (-?\d+) (-?\d+)/m.exec(output);
  const kills = [...output.matchAll(/^oom: (.+)$/gm)].map(match => match[1]!.replace(/^\[[^\]]*\]\s*/, "").trim());
  const states = new Map<string, string[]>();
  for (const match of output.matchAll(/^container (\S+) (\S+)$/gm)) states.set(match[2]!, [...(states.get(match[2]!) ?? []), match[1]!]);
  const outOfMemory = kills.length > 0 || (total !== undefined && available !== undefined && available < Math.max(64, total * 0.05));
  const parts = [
    total !== undefined && available !== undefined ? `memory ${available} MB available of ${total} MB` : "memory unread",
    swapTotal !== undefined ? (swapTotal ? `swap ${swapFree ?? "?"} MB free of ${swapTotal} MB` : "no swap") : undefined,
    load ? `load ${load}` : undefined,
    cpu ? `${cpu[1]}% of the CPU taken by the host since boot (steal), tasks waiting for a CPU ${cpu[2]}% of the last ten seconds` : undefined,
    kills.length ? `the kernel's last out-of-memory kills: ${kills.map(kill => kill.slice(0, 140)).join(" | ")}` : "no out-of-memory kill in the kernel's log",
    states.size ? `containers: ${[...states].map(([state, names]) => `${names.length} ${state}${state === "running" ? "" : ` (${names.slice(0, 4).join(", ")})`}`).join(", ")}` : "Docker did not answer in 3 s",
  ];
  return { line: parts.filter(Boolean).join("; "), outOfMemory };
}

/**
 * True when what an exec printed is the transport giving up, not the command's own failure: the CLI could not read
 * the platform's answer (a body that is not JSON, or cut) or the stream to the sandbox was reset. The command may or
 * may not have run.
 */
export const transportFailed = (result: { status: number; output: string }): boolean => result.status !== 0 && /error decoding response body|exec stream failed|Connection reset without closing handshake|connection closed before message completed/i.test(result.output);

/**
 * Runs an exec that is SAFE TO RUN TWICE again when the transport gave up (`transportFailed`), up to `again` more
 * times, a moment apart. A failure after the last try carries what every try printed, so the platform's words are
 * not lost. A command's own non-zero exit is returned as it is, never tried again.
 */
export async function execAgain(run: () => Promise<{ status: number; output: string }>, again: number, pauseMs = 1500): Promise<{ status: number; output: string; tries: number }> {
  const said: string[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const result = await run();
    if (!transportFailed(result) || attempt > again) return { status: result.status, output: said.length && result.status !== 0 ? [...said, `try ${attempt}: ${result.output.trim()}`].join("\n") : result.output, tries: attempt };
    said.push(`try ${attempt}: ${result.output.trim()}`);
    mark("exec:again", { attempt });
    await new Promise(resolve => setTimeout(resolve, pauseMs));
  }
}

/** One exec in the sandbox. `again`: for a command that is safe to run twice, how many more times to run it when the transport gave up (see `execAgain`). */
export function execIn(cwd: string, saved: Box, command: string, options: { input?: Buffer; timeoutMs?: number; again?: number } = {}): Promise<{ status: number; output: string }> {
  if (options.again) return execAgain(() => execIn(cwd, saved, command, { ...options, again: 0 }), options.again);
  return new Promise(resolve => {
    const began = performance.now();
    const child = spawn(backend.bin, ["sandbox", "exec", "--id", saved.id, ...scope(saved), "--", command], { cwd, stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"], env: backend.env });
    child.on("close", () => mark("exec", { how: "async", verb: "sandbox exec", box: saved.id, ms: Math.round(performance.now() - began), inBytes: options.input?.length ?? 0 }));
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ status: 124, output: `${output}\n(no answer from the sandbox in ${Math.round((options.timeoutMs ?? 60_000) / 1000)} s)` });
    }, options.timeoutMs ?? 60_000);
    child.stdout.on("data", chunk => (output += chunk));
    child.stderr.on("data", chunk => (output += chunk));
    if (options.input) child.stdin!.end(options.input);
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ status: 127, output: error.message });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, output: output.replace(WARNING, "") });
    });
  });
}

// ---- one exec carries everything ------------------------------------------------
//
// An exec into a sandbox costs about 2.3 s before its command runs (the CLI's
// session through Backboard to the VM), whatever the command. So a bring-up is
// ONE exec: its stdin is a tar of everything the sandbox lacks (the changed
// files of rlocal and of the project, the environment's snapshot), its script
// puts each part in place and then runs `rlocal up`, and what this side needs
// to learn on the way (the machine's size, that the parts are in place, that
// the sandbox did not hold what was assumed) comes back as marked lines in the
// output stream, taken out before anything is shown.

/**
 * In a sandbox: its size as the machine itself reports it, `{ kind: "rlocal.size", cpu, memoryMb }`, beside the seed
 * record. For the apply inside (a warning before a build the size may not carry); this side reads the `size` line.
 */
export const SIZE_FILE = "/work/.rlocal/size.json";

/** Starts a marked line. A control character no tool prints at the start of a line. */
const SIGNAL = "\u001e";
/** The shell fragment that prints one marked line. `words` is shell text (it may expand variables). */
const signal = (words: string): string => `printf '\\036%s\\n' "${words}"`;

/**
 * Shell: one marked line, `cpu <all jiffies> <steal jiffies>`, the machine's counters since it booted. Costs nothing;
 * two of them give the share of a step's time the host took from this machine (`stealOver`).
 */
export const CPU_LINE = signal(`cpu $(awk '/^cpu /{print $2+$3+$4+$5+$6+$7+$8+$9, $9}' /proc/stat)`);

/**
 * Splits a stream into marked lines (handed to `onSignal`, without the mark) and everything else (handed to `sink`
 * as it arrives, never held back unless it could be the start of a marked line). Returns the function to feed chunks
 * to, with `flush` for the end of the stream. Pure apart from the two callbacks; unit-tested.
 */
export function signalFilter(sink: (text: string) => void, onSignal: (line: string) => void): ((text: string) => void) & { flush: () => void } {
  let held = "";
  const feed = (text: string): void => {
    let rest = held + text;
    held = "";
    for (;;) {
      const at = rest.indexOf(SIGNAL);
      if (at === -1) {
        if (rest) sink(rest);
        return;
      }
      if (at > 0) sink(rest.slice(0, at));
      const end = rest.indexOf("\n", at);
      if (end === -1) {
        held = rest.slice(at);
        return;
      }
      onSignal(rest.slice(at + 1, end).replace(/\r$/, ""));
      rest = rest.slice(end + 1);
    }
  };
  return Object.assign(feed, {
    flush: () => {
      if (held) sink(held.replace(SIGNAL, ""));
      held = "";
    },
  });
}

/** A tar archive (ustar, uncompressed) of a few in-memory files: the parts one exec's stdin carries. Names are plain file names. */
export function packParts(parts: Array<{ name: string; data: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const part of parts) {
    if (!/^[A-Za-z0-9._-]{1,99}$/.test(part.name)) throw new Error(`"${part.name}" cannot name a part.`);
    const header = Buffer.alloc(512);
    header.write(part.name, 0, "utf8");
    header.write("0000600\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${part.data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write("0", 156, "ascii");
    header.write("ustar\0" + "00", 257, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header, part.data, Buffer.alloc((512 - (part.data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** The command line that runs rlocal inside the sandbox, from the project's directory there. */
export function remoteRlocal(slug: string, args: string[], env: Record<string, string> = {}): string {
  const vars = Object.entries({ NO_COLOR: "1", ...env }).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
  return `cd ${WORK_DIR}/${slug} && ${vars} ${TOOL_DIR}/bin/rlocal ${args.map(quote).join(" ")}`;
}

export const remoteProjectDir = (slug: string): string => `${WORK_DIR}/${slug}`;

/**
 * The workspace path (docs/design/workspace.md): the sandbox holds the workspace and its daemon builds each change.
 * The only path a sandbox has in this file: the one that sent a local tree into the sandbox is deleted. Sandboxes on
 * raildev only: the held connection is the SDK's, aimed there; target `railway` is refused (`noWorkspaceRefusal`)
 * before any command here runs.
 */
export const workspacePath = (): boolean => backend.target === "raildev";

/**
 * Decision no-workspace-means-refused: on target `railway` (the production platform, which this project never writes)
 * the workspace path cannot run, and nothing falls back to sending a local tree. Every
 * `rlocal sandbox` command aimed there is refused before anything is read or made, with what to name instead. Pure.
 */
export function noWorkspaceRefusal(target: Target): string | undefined {
  if (target === "raildev") return undefined;
  return 'Nothing was done: rlocal makes and reaches no sandbox on Railway\'s production platform (target "railway"). A sandbox holds the workspace, and that exists on Railway\'s development environment only, for now; production is never written. Name it: --target raildev, or RLOCAL_SANDBOX_TARGET=raildev.';
}

/**
 * What the daemon's durable session runs in a sandbox (docs/speed/loop.md, "Starting the daemon in a sandbox"): the
 * daemon in the foreground, reading nothing from stdin. It is the session, not a process `rlocal up` detaches,
 * because only a durable session's running process keeps the platform's reaper off the sandbox.
 */
/** The branch a sandbox's workspace is on: named for the sandbox. */
export const workBranch = (box: Pick<Box, "id" | "name">): string => box.name ?? `rlocal-${box.id.slice(0, 8)}`;

/** A name for a new sandbox: the project's, and four characters that make it this one. The platform keeps it unique among the environment's live sandboxes. */
export const sandboxName = (slug: string): string => `${slug.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 40) || "sandbox"}-${randomBytes(2).toString("hex")}`;

/**
 * Shell, in a copy, before `rlocal up`: waits until the copy's daemon says its workspace is open (the ready procedure
 * is through), asking through the relay with a new request id each time. A daemon that says `failed` ends it at once
 * (exit 48): a copy that could not be made ready runs nothing.
 */
export const untilOpen = (slug: string, bounds: { totalSec?: number; silentSec?: number; projectDir?: string; relay?: string } = {}): string => {
  const projectDir = bounds.projectDir ?? remoteProjectDir(slug);
  const relay = bounds.relay ?? `node --experimental-strip-types --disable-warning=ExperimentalWarning ${TOOL_DIR}/src/apply-client.ts --relay ${projectDir}`;
  const record = `${projectDir}/.railway/local/apply-server.json`;
  const starting = `${projectDir}/.railway/local/daemon.starting.json`;
  // What is on the disk about the daemon, in words: the record it wrote, whether that process lives, whether its socket is there.
  const found = [
    `found() { if [ ! -f ${record} ]; then echo "no daemon has recorded itself"; return; fi`,
    `  p=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' ${record} | head -1); k=$(sed -n 's/.*"socket": *"\\([^"]*\\)".*/\\1/p' ${record} | head -1)`,
    `  a="not running"; kill -0 "$p" 2>/dev/null && a="running"; x="does not exist"; [ -S "$k" ] && x="exists"`,
    `  echo "its record names process $p, which is $a, and the socket $k, which $x"; }`,
    // A daemon that is starting says what it waits for (src/cli.ts, daemon.starting.json): its pid if that process lives, and its words.
    `starter() { q=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' ${starting} 2>/dev/null | head -1); [ -n "$q" ] && kill -0 "$q" 2>/dev/null && echo "$q"; }`,
    `waits() { sed -n 's/.*"waits": *"\\([^"]*\\)".*/\\1/p' ${starting} 2>/dev/null | head -1 | cut -c1-200; }`,
  ];
  const total = bounds.totalSec ?? 600;
  const silent = bounds.silentSec ?? 20;
  return [
    ...found,
    // Bounded by the clock, not by a count of askings. While the daemon ANSWERS (it is preparing) the wait goes on to
    // the whole bound; each time it has not answered for `silent` seconds the caller is told what was found, and
    // starts its session again (three times at most). Not while a daemon is starting there: a second session beside
    // one that is still deciding adds a process and settles nothing, so that is only said ("daemon: …").
    `t0=$(date +%s); quiet=$t0; asks=0; i=0; lock=""; while :; do`,
    `  s=$(printf '{"id":"open-%s-%s","route":"/state","body":{}}\n' "$$" "$i" | ${relay} 2>/dev/null)`,
    `  now=$(date +%s); i=$((i+1))`,
    `  case "$s" in *'"lock":"open"'*) break;; *'"lock":"failed"'*) ${signal("failed the copy could not be made ready (its daemon says which step)")}; exit 48;; *'"lock":"'*) quiet=$now; lock=$(printf %s "$s" | sed -n 's/.*"lock":"\\([a-z]*\\)".*/\\1/p');; esac`,
    `  if [ $((now - quiet)) -ge ${silent} ] && [ "$asks" -lt 3 ]; then asks=$((asks+1)); quiet=$now; q=$(starter); if [ -n "$q" ]; then ${signal(`daemon: process $q is starting and waits: $(waits)`)}; else ${signal(`daemon? $(found)`)}; fi; fi`,
    `  if [ $((now - t0)) -ge ${total} ]; then ${signal(`failed the workspace's daemon did not say open in $((now - t0)) s: ${"$"}{lock:+it last answered that its lock is $lock; }$(found)`)}; exit 48; fi`,
    `  sleep 1`,
    `done`,
  ].join("\n");
};

/**
 * Asks a copy's daemon to run the ready procedure, as soon as it listens. Resolves when the workspace is open;
 * rejects with the step and reason when it ended `failed`.
 */
// `start: false`: the bring-up that asks runs `rlocal up` in the copy right after, with the copy's OWN arguments (its
// public addresses differ from its source's, which are what the copied disk remembers). A start by the ready
// procedure first is a start with the wrong addresses, done again seconds later (measured: 12.7 s per fork).
/**
 * What the daemon answered a save's `/hold`. Pure: the rule, unit-tested. Held: nothing is built or applied until it
 * is released (or its time runs out). Busy (409, or `held: false`): it has work in hand and holds nothing; the save is
 * put off. None: no answer, or a daemon that has no such route: the save goes on without a hold.
 */
export function holdSaid(answer: { status: number; reply?: { held?: boolean; generation?: number; waitingFor?: string[] } | null } | undefined): { how: "held"; generation?: number } | { how: "busy"; waitingFor: string[] } | { how: "none" } {
  const reply = answer?.reply ?? undefined;
  if (answer?.status === 200 && reply?.held === true) return { how: "held", ...(typeof reply.generation === "number" ? { generation: reply.generation } : {}) };
  if (answer?.status === 409 || reply?.held === false) return { how: "busy", waitingFor: Array.isArray(reply?.waitingFor) ? reply.waitingFor.map(String) : [] };
  return { how: "none" };
}

/**
 * What a copy's data is to the commands that ran once on the source's (decisions ready-says-data, ready-data-unknown):
 * the same data, a copy of it, fresh, or unknown where neither the caller nor the disk can tell.
 */
export type DataWord = "same" | "copy" | "fresh" | "unknown";
const DATA_WORDS: readonly string[] = ["same", "copy", "fresh", "unknown"];

/** What a ready request says the data is: the caller's word, else the old flag's meaning (fresh, or a copy). */
export const dataSaid = (ready: { data?: DataWord; freshData?: boolean }): DataWord => ready.data ?? (ready.freshData ? "fresh" : "copy");

/**
 * Whether what ran once on the source's data may run again on this data. Pure: the one place the client decides it.
 * Only `fresh`. `unknown` is NOT fresh: a once command must not run twice on data it may already have run on.
 */
export const dataIsFresh = (data: string | undefined): boolean => data === "fresh";

/**
 * What the daemon took the data to be, from its answer to `/ready` or `/state` (`data: { is, by, why }`). Pure. A
 * daemon that does not say (older code), or says a word this side does not know, is not guessed at: the word this
 * side sent stands, marked as this side's own; and with neither, `unknown`.
 */
export function readyDataOf(reply: { data?: unknown } | null | undefined, said?: DataWord): { is: DataWord; by: "caller" | "disk" | "not said by the daemon"; why?: string } {
  const data = reply?.data;
  if (data && typeof data === "object") {
    const { is, by, why } = data as { is?: unknown; by?: unknown; why?: unknown };
    if (typeof is === "string" && DATA_WORDS.includes(is)) return { is: is as DataWord, by: by === "disk" ? "disk" : "caller", ...(typeof why === "string" && why ? { why } : {}) };
  }
  return { is: said ?? "unknown", by: "not said by the daemon" };
}

/**
 * What the data of a new sandbox is, by how it began. Pure: the rule, unit-tested (decision ready-says-data). A fork
 * and a start from a named save run on their own copy of the source's data; a resume from a capture on the data
 * saved with it, or on a fresh fork when it kept none; a start from an automatic template on fresh data (its stores
 * are emptied, its volumes forked anew from the environment) unless the template's own data was asked for, which
 * the disk alone cannot tell when every store is a mounted volume: a copy.
 */
export function dataAtStart(began: { path: "fork" | "template" | "capture" | "automatic-template"; withData?: boolean; templateData?: boolean }): "copy" | "fresh" {
  if (began.path === "fork" || began.path === "template") return "copy";
  if (began.path === "capture") return began.withData ? "copy" : "fresh";
  return began.templateData ? "copy" : "fresh";
}

/** Shell that leaves the start's own record where the daemon reads it when its caller does not say (`rlocal up` completing a copy whose client died): temp, then rename. */
export const startDataShell = (slug: string, sandboxId: string, data: DataWord): string =>
  `D=${remoteProjectDir(slug)}/.railway/local/workspace; mkdir -p "$D" && printf '%s' ${quote(JSON.stringify({ sandbox: sandboxId, data }))} > "$D/start-data.json.tmp" && mv "$D/start-data.json.tmp" "$D/start-data.json"`;

/**
 * Which seal the daemon is asked for, when this side asks for one by name: `RLOCAL_SEAL=stop` or `=freeze` in the
 * client's environment is sent as `kind` with `/seal`; unset, nothing is sent and the daemon takes its own default
 * (the freeze, decision seal-freeze-3). Pure.
 */
export const sealAsked = (env: NodeJS.ProcessEnv = process.env): { kind?: "stop" | "freeze" } => {
  const asked = env.RLOCAL_SEAL?.trim();
  return asked === "stop" || asked === "freeze" ? { kind: asked } : {};
};

/**
 * Which seal the daemon says it TOOK, from its answer to `/seal`. Pure. `freeze`: it says what it froze (`frozen`).
 * `stop`: the workload stopped and removed; with `fellBack`, a freeze was meant and the daemon says why it stopped
 * instead. A time measured under a seal is of this kind, not of the kind that was asked for.
 */
export function sealTook(reply: { frozen?: unknown; fellBack?: unknown; sealFellBack?: unknown } | null | undefined): { seal: "freeze" | "stop"; fellBack?: string } {
  const fellBack = reply?.fellBack ?? reply?.sealFellBack;
  return { seal: reply?.frozen && !fellBack ? "freeze" : "stop", ...(typeof fellBack === "string" && fellBack ? { fellBack: fellBack.slice(0, 200) } : {}) };
}

/** The line a start prints when the disk check of a copy has passed. Pure. */
export const diskCheckedSaid = (ms: number): string => `  disk check passed in ${ms} ms: this copy's disk is the one that was saved (the save's manifest is whole, and every file it hashed that this copy has not written since is unchanged)`;
/** The line a start prints when a copy has been made ready, naming the side that asked. Pure. */
export const madeReadySaid = (ready: { kind: string; data: string; by?: string; why?: string }, lockBefore: string | undefined, ms: number): string =>
  `  made ready by this side's /ready (${ready.kind}, data ${ready.data}) in ${ms} ms; the daemon's lock before it was asked: ${lockBefore ?? "not read"}${
    // What the daemon itself took the data to be, when it read the disk for it or could not tell: never left as this side's word alone.
    ready.data === "unknown"
      ? `; the data is unknown${ready.why ? ` (${ready.by === "disk" ? "the daemon read the disk: " : ""}${ready.why})` : ""}: it is not taken as fresh, and what ran once on the source's data is not run again`
      : ready.by === "disk"
        ? `; the daemon read the data from the disk${ready.why ? `: ${ready.why}` : ""}`
        : ""
  }`;

async function makeReady(target: SandboxTarget, id: string, ready: NonNullable<BringUpOptions["ready"]>, say: (text: string) => void = () => {}): Promise<void> {
  const began = performance.now();
  let last = "the daemon did not answer";
  // The lock as this side found it, before it asked for anything: read from the daemon's first answer (the session
  // may not be up yet: the relay answers 503 with no lock word until it is), so that "the copy came up preparing"
  // is a fact of the record.
  let found: string | undefined;
  for (let attempt = 0; performance.now() - began < 120_000; attempt += 1) {
    try {
      if (found === undefined) {
        const state = await connectionTo(target).request<{ lock?: string }>("/state", {}, { timeoutMs: 8000 });
        if (state.status !== 200) throw new Error(`the daemon answered ${state.status} to /state`);
        found = state.reply?.lock ?? "no lock word";
        mark("copy:lock-before", { box: id, lock: found, ms: Math.round(performance.now() - began), attempt });
      }
      const answer = await connectionTo(target).request<{ lock?: string; step?: ReadyStepFailed; headMoved?: string; data?: unknown }>("/ready", { kind: ready.kind, id, ...(ready.branch ? { branch: ready.branch } : {}), ...(dataIsFresh(dataSaid(ready)) ? { freshData: true } : {}), data: dataSaid(ready), start: false }, { timeoutMs: 15 * 60_000 });
      if (answer.status === 200 && answer.reply.lock === "open") {
        // What the DAEMON took the data to be (it may have read the disk, and may answer `unknown`), beside what this side said.
        const data = readyDataOf(answer.reply, dataSaid(ready));
        mark("copy:ready", { box: id, kind: ready.kind, ms: Math.round(performance.now() - began), data: data.is, dataBy: data.by, dataSaid: dataSaid(ready), ...(answer.reply.headMoved ? { headMoved: answer.reply.headMoved } : {}), ...(Array.isArray((answer.reply as { steps?: unknown }).steps) ? { steps: stepsSaid((answer.reply as { steps: Array<{ step: string; ms: number }> }).steps) } : {}) });
        return void say((data.is === "unknown" ? (text: string) => `${sym.warn}${c.dim(text.slice(1))}` : c.dim)(madeReadySaid({ kind: ready.kind, data: data.is, by: data.by, ...(data.why ? { why: data.why } : {}) }, found, Math.round(performance.now() - began))));
      }
      if (answer.status === 200 && answer.reply.lock === "failed") {
        if (answer.reply.step?.damaged) mark("copy:disk-damaged", { box: id, step: answer.reply.step.n });
        throw Object.assign(new Error(readyFailedSaid(answer.reply.step)), { final: true });
      }
      last = `the daemon answered ${answer.status}${answer.reply.lock ? `, lock ${answer.reply.lock}` : ""}`;
    } catch (error) {
      if ((error as { final?: boolean }).final) throw error;
      last = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`the copy was not made ready: ${last}`);
}

/** The step of the daemon's ready procedure that failed, as `/ready` and `/state` say it. `damaged`: the kernel will not trust the disk's filesystem. */
export interface ReadyStepFailed {
  n: number;
  what: string;
  reason?: string;
  damaged?: boolean;
}

/**
 * What is said when the ready procedure failed. A step the daemon marks `damaged` (run 33-B2: Docker could not remove
 * a container on a disk resumed from a teardown capture, "structure needs cleaning") is not one to try again: the
 * remedy is another disk. The daemon's reason is given whole either way. Pure.
 */
export function readyFailedSaid(step: ReadyStepFailed | undefined): string {
  const said = `the ready procedure failed at step ${step?.n} (${step?.what}): ${step?.reason ?? "no reason given"}`;
  if (!step?.damaged) return said;
  return `${said}\n  This disk cannot be used, and another try on it will not help. Destroy this sandbox and start without the capture, from the branch it exported: what a manifest vouches for is rlocal's own tree, the home's files and the workspace, not Docker's own directory, which is where the damage is.`;
}

export const daemonCommand = (slug: string): string => sessionCommand(remoteProjectDir(slug), TOOL_DIR);

// ---- syncing the working tree in -------------------------------------------

/** Path -> a fingerprint of its content and mode. */
export type Manifest = Record<string, string>;

/** Tar-style exclusion (`./x` at the top only, `x/y` at any depth): src/sync.ts's, under the name this file has always exported. */
export const excluded = excludedBy;

/**
 * Which files of a tree are sent to a sandbox, fingerprinted. The rules are
 * the continuous sync's own (src/sync.ts): never rlocal's state, dependencies,
 * build output, the agent's configuration or anything .gitignore leaves out,
 * and never a file that by its name holds secrets (`.env` and its variants,
 * private keys, credential stores).
 *
 * One exception, on purpose: `.railway/local.env`. It is rlocal's own input,
 * the only place a `preserve()` variable or a shared variable gets a value
 * outside Railway, and the rlocal in the sandbox plans from it exactly as the
 * one here does; without it those variables are empty there. It goes only
 * with a sync that `rlocal sandbox up` runs, never with the follower's.
 */
export function manifestOf(directory: string, excludes: string[]): Manifest {
  const ignore = createIgnore(directory, { secrets: true, patterns: excludes });
  const mostly = filesOf(directory, (path, isDirectory) => ignore(path, isDirectory));
  const own = ".railway/local.env";
  if (!(own in mostly) && !excludedBy(own, excludes)) {
    try {
      const stat = lstatSync(join(directory, own));
      if (stat.isFile()) mostly[own] = `${(stat.mode & 0o777).toString(8)}:${createHash("sha1").update(readFileSync(join(directory, own))).digest("hex")}`;
    } catch {
      // The project has none.
    }
  }
  return mostly;
}

/** The archive a whole-tree sync sends: exactly the files of `manifestOf`, nothing tar found on its own. */
export function treeArchive(directory: string, excludes: string[]): Buffer {
  return tarball(directory, excludes, Object.keys(manifestOf(directory, excludes)).sort());
}

export { manifestDigest };

/**
 * What to send so the far side matches `current`, given what it was last sent.
 * Without a previous manifest everything is sent and the directory replaced.
 */
export function syncPlan(previous: Manifest | undefined, current: Manifest): { full: boolean; send: string[]; remove: string[] } {
  if (!previous) return { full: true, send: Object.keys(current).sort(), remove: [] };
  const send = Object.keys(current).filter(path => previous[path] !== current[path]).sort();
  const remove = Object.keys(previous).filter(path => !(path in current)).sort();
  return { full: false, send, remove };
}

interface SyncState {
  /** Sandbox id -> remote directory -> what was last sent there. */
  [sandbox: string]: Record<string, { digest: string; files: Manifest }>;
}

const syncFile = (loaded: Pick<Loaded, "state">): string => loaded.state.path(savedName().replace(/\.json$/, ".sync.json"));

function readSync(loaded: Pick<Loaded, "state">): SyncState {
  try {
    return JSON.parse(readFileSync(syncFile(loaded), "utf8")) as SyncState;
  } catch {
    return {};
  }
}

function tarball(directory: string, excludes: string[], only?: string[]): Buffer {
  // No extended attributes: macOS adds its own to every file, and the tar in the sandbox warns about each.
  const args = only ? ["--no-xattrs", "-czf", "-", "-C", directory, "--null", "-T", "-"] : ["--no-xattrs", "-czf", "-", ...excludes.flatMap(pattern => ["--exclude", pattern]), "--exclude", ".DS_Store", "-C", directory, "."];
  const result = spawnSync("tar", args, {
    maxBuffer: 512 * 1024 * 1024,
    ...(only ? { input: Buffer.from(only.join("\0")) } : {}),
    // Keep macOS resource forks and extended attributes out of the archive.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (result.status !== 0) throw new Error(`tar ${directory}: ${result.stderr?.toString()}`);
  return result.stdout;
}

const MARKER = ".rlocal-sync";

export interface Uploaded {
  bytes: number;
  ms: number;
  /** Files sent and removed; `full` when the whole tree was replaced. */
  sent: number;
  removed: number;
  full: boolean;
}

/** One tree's part of a bring-up: what to send, the shell that puts it in place, and what to remember once it is there. */
export interface StagedSync {
  /** The archive this sync sends in the exec's stdin, if it sends anything. */
  part?: { name: string; data: Buffer };
  /** Shell that makes the remote directory match. Exits 42, after saying `stale <name>`, when the sandbox does not hold what this side believed it did. */
  script: string;
  sent: number;
  removed: number;
  bytes: number;
  full: boolean;
  /** Records, on this machine, what the sandbox now holds. Called only once the sandbox said the script ran. */
  commit: () => void;
}

// Makes the remote directory match the local one, except for `.railway/local`:
// that is rlocal's state inside the sandbox (generated database passwords
// among it), and the data volumes there depend on it.
//
// The first sync to a sandbox replaces the directory. Later ones send only
// what changed since, and only if the sandbox still holds exactly what was
// sent last (a marker file there carries that sync's digest, and the script
// checks it before it touches anything); a sandbox that holds something else
// says so, and the caller stages the whole tree instead (`full`).
//
// Nothing here talks to the sandbox: the script and the archive ride in the
// one exec of the bring-up (see "one exec carries everything").
export function stageSync(loaded: Pick<Loaded, "state">, boxId: string, name: string, local: string, remote: string, excludes: string[], full = false): StagedSync {
  const current = manifestOf(local, excludes);
  const digest = manifestDigest(current);
  const last = full ? undefined : readSync(loaded)[boxId]?.[remote];
  const commit = () => {
    const next = readSync(loaded);
    (next[boxId] ??= {})[remote] = { digest, files: current };
    writeFileSync(syncFile(loaded), JSON.stringify(next));
  };
  const plan = syncPlan(last?.files, current);
  const file = `"$IN/${name}.tgz"`;
  if (!plan.full && last) {
    const archive = plan.send.length ? tarball(local, excludes, plan.send) : undefined;
    const removals = plan.remove.map(path => `${remote}/${path}`).map(quote).join(" ");
    // Three cases, by the digest of the tree the sandbox holds (a hash of every file's mode and content, never a
    // time): it is already this tree (another checkout of the same code sent it, or a copy inherited it): nothing
    // to do; it is the tree this checkout last sent: the difference is applied; anything else: refused, untouched,
    // and it says which tree it holds, so the caller can say why the whole tree travels next.
    const apply = [...(archive ? [`tar -xzf ${file} -C ${remote}`] : []), ...(removals ? [`rm -f ${removals}`] : []), ...(archive || removals ? [`printf %s ${digest} > ${remote}/${MARKER}`] : [])].join(" && ") || ":";
    const script = `{ m=$(cat ${remote}/${MARKER} 2>/dev/null); if [ "$m" = "${digest}" ]; then :; elif [ "$m" = "${last.digest}" ]; then ${apply}; else ${signal(`held ${name} $m`)}; ${signal(`stale ${name}`)}; exit 42; fi; }`;
    return { ...(archive ? { part: { name: `${name}.tgz`, data: archive } } : {}), script, sent: plan.send.length, removed: plan.remove.length, bytes: archive?.length ?? 0, full: false, commit: archive || removals ? commit : () => {} };
  }
  // By list, not by letting tar walk the tree: what is sent is what the rules above chose, secrets left behind.
  const archive = tarball(local, excludes, Object.keys(current).sort());
  const keep = `${remote}.state`;
  const replace = [
    `rm -rf ${keep}`,
    `if [ -d ${remote}/.railway/local ]; then mv ${remote}/.railway/local ${keep}; fi`,
    `rm -rf ${remote} && mkdir -p ${remote}`,
    `tar -xzf ${file} -C ${remote}`,
    `if [ -d ${keep} ]; then mkdir -p ${remote}/.railway && mv ${keep} ${remote}/.railway/local; fi`,
    `printf %s ${digest} > ${remote}/${MARKER}`,
  ].join(" && ");
  // A sandbox that already holds exactly this tree (by its digest) is left as it is.
  const script = `{ if [ "$(cat ${remote}/${MARKER} 2>/dev/null)" = "${digest}" ]; then ${signal(`same ${name}`)}; else ${replace}; fi; }`;
  return { part: { name: `${name}.tgz`, data: archive }, script, sent: Object.keys(current).length, removed: 0, bytes: archive.length, full: true, commit };
}

const TOOL_EXCLUDES = ["./node_modules", "./.git", "./demo", "./test", "./docs", ".railway/local"];
/** What the follower left out when it sent a tree's later changes. The follower is deleted (the sandbox holds the workspace) and nothing reads this now. */
export const PROJECT_EXCLUDES = ["node_modules", "./.git", ".railway/local", "__pycache__", ".venv", "./.mcp.json", "./.claude"];

/** Files that differ between what two sandboxes were last sent (the project tree only). */
export function treeDifference(loaded: Loaded, a: string, b: string): string[] | undefined {
  const state = readSync(loaded);
  const remote = remoteProjectDir(loaded.plan.slug);
  const left = state[a]?.[remote]?.files;
  const right = state[b]?.[remote]?.files;
  if (!left || !right) return undefined;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(path => left[path] !== right[path]).sort();
}

// ---- the plan as it is inside a sandbox --------------------------------------

/**
 * The plan rlocal makes inside a sandbox, computed here without touching this
 * machine's Docker or the project's local state: the same names, references,
 * volumes and public URLs. Generated secrets are placeholders, because the
 * real ones live in the sandbox and stay there.
 */
export function planInSandbox(project: ProjectDefinition, root: string, options: { domains?: Record<string, string>; slice?: Slice; environment?: string } = {}): LocalPlan {
  return planLocal(project, {
    root,
    environment: options.environment ?? "local",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: (_key, length) => "x".repeat(Math.max(8, length)),
    overrides: readOverrides(root),
    resolveRepo: repo => ({ directory: join(root, ".railway", "local", "sources", repo.replace(/[^a-zA-Z0-9._-]+/g, "-")), clone: true }),
    maxReplicas: 2,
    ...(options.domains && Object.keys(options.domains).length ? { publicDomains: options.domains } : {}),
    ...(options.slice && Object.keys(options.slice).length ? { slice: options.slice } : {}),
  });
}

/**
 * What the sandbox commands work from, made without asking this machine's
 * Docker anything: a sandbox run must not be refused because some other copy
 * of the project happens to be running locally, or need Docker here at all.
 */
export function loadForSandbox(options: { cwd: string; file?: string; instance?: string; environment?: string }): Loaded {
  const evaluated = evaluate(findConfigFile(options.cwd, options.file), { environment: options.environment ?? "local" });
  const plan = { ...planInSandbox(evaluated.project, evaluated.root), slug: projectSlug(evaluated.project.name, options.instance) };
  return { evaluated, plan, state: new StateDir(evaluated.root) } as unknown as Loaded;
}

/** One published domain per public service of the whole project (not of the current slice), plus the canvas. */
function domainPrefixes(loaded: Loaded): string[] {
  const whole = planInSandbox(loaded.evaluated.project, loaded.evaluated.root);
  return [...whole.services.filter(service => service.publicDomain).map(service => service.key).slice(0, 9), "canvas"];
}

/**
 * Whether a recorded sandbox still runs. "Gone" is only ever the platform's own
 * answer (no such sandbox, or a final state). When the platform cannot be asked
 * (it is restarting, the request timed out) this waits and asks again, and in
 * the end refuses to go on rather than forget a sandbox that may well be there.
 */
async function stillThere(id: string, environment: string): Promise<boolean> {
  let last: unknown;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      const found = await readSandbox(id, environment);
      if (!found || /DESTROY|FAILED|ERROR|STOPPED/.test(found.status)) return false;
      if (found.status === "RUNNING") return true;
      last = new Error(`it is ${found.status}`);
    } catch (error) {
      if (/not found/i.test(String(error))) return false;
      last = error;
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error(`Could not learn whether sandbox ${id} still runs: ${String(last instanceof Error ? last.message : last).split("\n")[0]}. Nothing was changed; the sandbox is still recorded. Try again in a moment.`);
}

async function waitRunning(id: string, environment: string, domains: number, timeoutMs: number): Promise<SandboxFacts> {
  const deadline = Date.now() + timeoutMs;
  let last: SandboxFacts | undefined;
  let seen = "";
  let polls = 0;
  while (Date.now() < deadline) {
    last = await readSandbox(id, environment).catch(() => last);
    polls += 1;
    const now = `${last?.status ?? "unread"}/${last?.domains.length ?? 0}`;
    if (now !== seen) mark("vm:status", { box: id, status: last?.status ?? "unread", domains: last?.domains.length ?? 0, volumes: last?.volumes.length ?? 0, polls });
    seen = now;
    if (last?.status === "RUNNING" && last.domains.length >= domains) return last;
    if (last && /FAILED|DESTROY|ERROR|STOPPED/.test(last.status)) throw new Error(`Sandbox ${id} is ${last.status}.`);
    // The read itself is the pace (it takes 50 ms to over a second); a short breath between two keeps a dozen waits from flooding the API.
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Sandbox ${id} did not reach RUNNING with its domains in ${Math.round(timeoutMs / 1000)} s (last seen ${last?.status ?? "nothing"}).`);
}

function domainsOf(loaded: Loaded, facts: { domains: Array<{ prefix: string; port: number; domain: string }> }): Record<string, string> {
  const whole = planInSandbox(loaded.evaluated.project, loaded.evaluated.root);
  const byKey = new Map(whole.services.map(service => [service.key, service.name]));
  const found: Record<string, string> = {};
  for (const domain of facts.domains) found[byKey.get(domain.prefix) ?? domain.prefix] = `${domain.domain}@${domain.port}`;
  return found;
}

const sizeWords = (size?: { cpu: number; memoryMb: number }): string => (size ? `${size.cpu} vCPU / ${(size.memoryMb / 1024).toFixed(size.memoryMb >= 10 * 1024 ? 0 : 1)} GB` : "size unknown");

/** The environment volumes to fork for `--volume <service>=fork`, by service name. */
async function resolveVolumes(loaded: Loaded, environment: string, wanted: Record<string, string>): Promise<Array<{ name: string; volumeInstanceId: string; mountPath: string; serviceId: string }>> {
  const forks = Object.entries(wanted).filter(([, how]) => how === "fork").map(([name]) => name);
  const unknown = Object.entries(wanted).find(([, how]) => how !== "fork" && how !== "new");
  if (unknown) throw new Error(`--volume ${unknown[0]}=${unknown[1]}: use "fork" (a copy-on-write fork of the environment's volume) or "new" (an empty volume).`);
  if (forks.length === 0) return [];
  if (backend.target !== "raildev") throw new Error("Forked volumes need the sandbox API; the railway CLI cannot ask for them yet. Use --target raildev.");
  const whole = planInSandbox(loaded.evaluated.project, loaded.evaluated.root);
  const available = await environmentVolumes(environment);
  return forks.map(name => {
    const service = whole.services.find(candidate => candidate.name === name);
    if (!service || service.volumes.length !== 1) throw new Error(`--volume ${name}=fork: "${name}" is not a service with one volume in .railway/railway.ts. Services with a volume: ${whole.services.filter(candidate => candidate.volumes.length).map(candidate => candidate.name).join(", ") || "none"}.`);
    const source = available.find(volume => volume.serviceName === name);
    if (!source) throw new Error(`--volume ${name}=fork: the Railway environment has no service named "${name}" with a volume. It has: ${available.map(volume => volume.serviceName ?? volume.volumeName).join(", ") || "no volumes"}.`);
    if (!source.forkable) throw new Error(`--volume ${name}=fork: the volume of "${name}" is not on the volume backend a sandbox can fork from yet (project feature flag "New volume backend").`);
    return { name, volumeInstanceId: source.id, mountPath: `${DATA_DIR}/${name}`, serviceId: source.serviceId! };
  });
}

/**
 * Where the environment snapshot is put in the sandbox: in memory (a tmpfs), never on the machine's disk. A fork or a
 * template is a copy of the DISK, so no copy of a sandbox carries the file; whoever starts one hands it over again.
 * `$SNAP` is set by the exec's script (`snapshotDirScript`) to a directory it has checked is memory-backed.
 */
const SNAPSHOT_NAME = "environment.snapshot.json";
/** Shell: sets SNAP to a 0700 directory on a tmpfs, or refuses (exit 45) on a machine that has none. Exported for its test. */
export const snapshotDirScript = (slug: string): string =>
  `SNAP=""; for d in /run /dev/shm; do if [ "$(stat -f -c %T "$d" 2>/dev/null)" = tmpfs ]; then SNAP="$d/rlocal/${slug}"; break; fi; done; ` +
  `{ [ -n "$SNAP" ] && mkdir -p "$SNAP" && chmod 700 "$SNAP"; } || { ${signal("failed no memory-backed directory for the environment's snapshot")}; exit 45; }`;

/** The snapshot as it was handed to a sandbox (or saved with a template), kept on THIS machine, mode 0600, so a copy of that sandbox can be handed the same one. */
interface Handed {
  sha256: string;
  /** The scoped facts (src/environment.ts, `scopeSnapshot`), as JSON text. Holds the mounted data's own credentials. */
  body: string;
}
const handedFile = (loaded: Pick<Loaded, "state">): string => loaded.state.path(savedName().replace(/\.json$/, ".handed.json"));
function readHanded(loaded: Pick<Loaded, "state">): Record<string, Handed> {
  try {
    return JSON.parse(readFileSync(handedFile(loaded), "utf8")) as Record<string, Handed>;
  } catch {
    return {};
  }
}
function writeHanded(loaded: Pick<Loaded, "state">, change: (now: Record<string, Handed>) => void): void {
  const now = readHanded(loaded);
  change(now);
  const file = handedFile(loaded);
  if (Object.keys(now).length === 0) return rmSync(file, { force: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(now), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/**
 * Forked data brings its own passwords: a Postgres volume keeps the one it was
 * initialised with. The rlocal inside learns them the way rlocal does anywhere
 * (`--from-environment`): the environment the data came from is read here,
 * where the token is, and handed over as a snapshot file, mode 0600, in the
 * bring-up's one exec. `--truth file` keeps the plan the project's own file;
 * only the mounted data's credentials come from the snapshot.
 *
 * Reading the environment is started as early as possible (while the machine
 * boots) and awaited only when the exec is assembled.
 */
export function readEnvironmentFor(saved: { project?: string; environment?: string; volumes?: Saved["volumes"] }): Promise<EnvironmentFacts> | undefined {
  if (Object.keys(saved.volumes ?? {}).length === 0 || !saved.environment || backend.target !== "raildev") return undefined;
  const reading = (async () => {
    const { clientFor, fetchEnvironment } = await import("./environment.ts");
    const { gql, endpoint } = await clientFor("raildev");
    return fetchEnvironment({ ...(saved.project ? { project: saved.project } : {}), environment: saved.environment! }, gql, endpoint);
  })();
  // Awaited later; a failure is reported there, not as an unhandled rejection in the meantime.
  reading.catch(() => {});
  return reading;
}

/** Per forked service, the NAMES of the credentials the environment supplies for the data. Never a value. */
async function adoptedCredentials(loaded: Loaded, facts: EnvironmentFacts, names: string[]): Promise<Record<string, string[]>> {
  const { toProject } = await import("./environment.ts");
  const whole = planInSandbox(loaded.evaluated.project, loaded.evaluated.root);
  const theirs = toProject(facts).credentials;
  const adopted: Record<string, string[]> = {};
  for (const name of names) {
    const generated = Object.entries(whole.services.find(candidate => candidate.name === name)?.env ?? {}).filter(([, entry]) => entry.origin === "generated").map(([variable]) => variable);
    adopted[name] = generated.filter(variable => typeof theirs[name]?.[variable] === "string" && theirs[name]![variable] !== "");
  }
  return adopted;
}

/** What a bring-up may be told beyond the slice. */
interface BringUpOptions {
  /** The environment's facts, being read since before the machine was up. Without it they are read when needed. */
  environment?: Promise<EnvironmentFacts> | undefined;
  /**
   * This machine's disk is a copy of one that was handed the snapshot with this SHA-256 (a fork of the base, or the
   * base itself on a later `up`), and its data is a copy of that machine's data: the snapshot it holds is the right
   * one, so it is checked in place (by its hash, in the same exec) instead of being read and sent again.
   */
  holdsSnapshot?: string | undefined;
  /**
   * This machine's data is a copy of the data of the sandbox (or template) recorded under this key in this checkout's
   * record of what was handed over: it is handed the same snapshot, from that record, without asking the environment
   * (whose credentials may have been rotated since that data was forked).
   */
  handedFrom?: string | undefined;
  /** Shell run in the exec before anything is synced (a template's identity check, waiting for Docker), with the parts it needs. Each must exit non-zero, after a `stale …` line, to refuse. */
  before?: { scripts: string[]; parts?: Array<{ name: string; data: Buffer }>; /** Run before everything else in the exec, whatever the order of the rest. */ first?: string };
  /** Told the machine's size as soon as it reports it (the first line the exec prints). */
  onSize?: (size: { cpu: number; memoryMb: number }) => void;
  /** Environment variables for the `rlocal up` inside (names and values this side chose; never a secret). */
  env?: Record<string, string>;
  /** Called with each line of `rlocal up`'s own output, as it arrives (after the marked lines are taken out). */
  onOutput?: (text: string) => void;
  /** Workspace path: the seed of a sandbox this call created, being made since before the machine was up. Without it a sandbox that turns out not to be seeded is seeded then. */
  seed?: Promise<Seed> | undefined;
  /** Workspace path: this machine is a copy of a seeded one (a fork). Its workspace came with its disk; it is never seeded. */
  copy?: boolean;
  /** This machine's disk is another sandbox's: an automatic template ("automatic"), or a named save, a capture or a fork's base ("named": the work is kept, the addresses and frame origins become this sandbox's). The records on it are settled before anything reads them (`templateRecordsShell`). */
  templateDisk?: "automatic" | "named";
  /** Workspace path: the idle timeout the sandbox was created with, written into its own seed record (the daemon's linger is half of it, at most ten minutes). */
  /** A resume: the id of the sandbox, now gone, that this copy carries on (written into the copy's own record as `continues`). */
  continues?: string;
  idleMinutes?: number;
  /**
   * Workspace path, a copy: the ready procedure (design 5.2) is asked of the copy's daemon as soon as it is started,
   * and `rlocal up` inside does not begin until the daemon says the workspace is open: on its own branch, behind a
   * verified guard. `restore` keeps the branch (a disk booted from a save or a capture) and may be on fresh data.
   */
  ready?: { kind: "fork" | "restore"; branch?: string; freshData?: boolean; /** What this copy's data is to the commands that ran once on the source's (decision ready-says-data); `freshData` is the same said the old way. */ data?: DataWord };
}

/** What a bring-up learned, beyond its exit status. */
export interface BroughtUp {
  status: number;
  /** The SHA-256 of the environment snapshot the machine holds, when it holds one. */
  snapshot?: string;
  size?: { cpu: number; memoryMb: number };
  /** `stale …` when the sandbox refused a `before` script: nothing was synced or started. */
  refused?: string;
  /** Workspace path: the commit the workspace's branch is at after staging, and whether this call seeded it. */
  workspace?: { head: string; seeded: boolean; leftOut: string[] };
}

/**
 * Syncs rlocal and the project into a sandbox and runs `rlocal up` there, in one exec (two when the sandbox turns
 * out not to hold what this machine believed it did: the first refuses before touching anything, the second sends
 * the whole of what was stale).
 */
async function bringUp(loaded: Loaded, box: Box, rlocalArgs: string[], sink?: (text: string) => void, saved?: Saved, options: BringUpOptions = {}): Promise<BroughtUp> {
  const cwd = loaded.evaluated.root;
  const say = sink ? (text = "") => sink(`${text}\n`) : out;
  const tool = join(dirname(fileURLToPath(import.meta.url)), "..");
  const slug = loaded.plan.slug;
  mark("bringup:start", { box: box.id });

  // The dashboard this sandbox is looked at from may frame its addresses, unless the app's own headers were asked for (src/preview-headers.ts).
  const framing = saved?.previewHeaders === "app" ? [] : dashboardOrigins(backend.target);
  const domains = [...Object.entries(box.domains).flatMap(([name, domain]) => ["--public-domain", `${name}=${domain}`]), "--frame-origin", framing.join(",") || "none"];
  // Dependencies of the config file itself; skipped once they are there and package.json has not changed since.
  // A project with no package.json of its own still imports the IaC SDK from its config file (here it is found in a parent
  // directory's node_modules; the sandbox has no parent). Give it the version this rlocal was built against.
  let sdk = "latest";
  try {
    sdk = String((JSON.parse(readFileSync(join(tool, "package.json"), "utf8")) as { devDependencies?: Record<string, string> }).devDependencies?.railway ?? "latest");
  } catch {
    // The published package's own default.
  }
  const install = existsSync(join(cwd, "package.json")) ? "{ [ node_modules -nt package.json ] || npm install --no-audit --no-fund --silent; } && " : `{ [ -d node_modules/railway ] || npm install --no-save --no-package-lock --no-audit --no-fund --silent ${quote(`railway@${sdk}`)}; } && `;
  // A small machine builds and starts slowly: give `up` proportionally longer to see each service ready.
  const scale = `$(n=$(nproc); if [ "$n" -ge 4 ]; then echo 2; elif [ "$n" -ge 2 ]; then echo 3; else echo 6; fi)`;

  const forked = Object.keys(saved?.volumes ?? {});
  const wantsSnapshot = forked.length > 0 && Boolean(saved?.environment) && backend.target === "raildev";
  // The file stays the truth and every code service is built from the working tree, as without a snapshot.
  const tree = planInSandbox(loaded.evaluated.project, loaded.evaluated.root).services.filter(service => service.build).map(service => service.name);
  // `$SNAP` is the shell's (see snapshotDirScript): the one argument that is not a literal.
  const environmentArgs = wantsSnapshot ? `--from-environment "$SNAP/${SNAPSHOT_NAME}" ${["--truth", "file", ...(tree.length ? ["--tree", tree.join(",")] : [])].map(quote).join(" ")} ` : "";

  // The daemon is the command of a durable session this side starts; `rlocal up` inside waits for it. Both are asked
  // of the sandbox's environment, which every sandbox this file makes has.
  if (!box.environment) {
    say(`${sym.fail} ${c.dim(`the record of sandbox ${box.id} names no environment, so its daemon cannot be reached. Nothing was started.`)}`);
    return { status: 1, refused: "failed the sandbox's record names no environment" };
  }
  const whole = new Set<string>();
  let trust = options.holdsSnapshot;
  let result: BroughtUp = { status: 1 };
  /** Workspace path: the seed in hand (given, or made when the sandbox said it holds none), and whether its refs here have been settled. */
  let seeding = options.seed;
  let seedSettled = false;
  const settleSeed = async (keep: boolean): Promise<void> => {
    const seed = await seeding?.catch(() => undefined);
    if (!seed || seedSettled) return;
    seedSettled = true;
    if (keep) keepSeedRef(cwd, seed, box.id);
    else dropSeedRefs(cwd, seed.refs);
    seed.dispose();
  };
  // A sandbox that already exists, brought up again: its workspace may have been left sealed by a fork or a save
  // whose client died between /seal and /unseal. `rlocal up` does not lift a seal (the daemon refuses, in words);
  // the seal is lifted here, by /unseal, unless a fork of this checkout is being taken right now.
  if (!options.copy && !options.seed) {
    const lock = await connectionTo(targetOf(box, slug)).request<{ lock?: string }>("/state", {}, { timeoutMs: 8000 }).then(answer => answer.reply.lock, () => undefined);
    const left = sealLeft(lock, readSaved(loaded)?.forking ?? []);
    if (left === "busy") {
      say(`${sym.fail} ${c.dim(`the workspace in sandbox ${box.id} is sealed for a fork that is being taken now (${(readSaved(loaded)?.forking ?? []).join(", ")}); it opens again by itself when the copy is taken. Nothing was started.`)}`);
      return { status: 1, refused: "failed the workspace is sealed for a fork in progress" };
    }
    if (left === "lift") {
      const lifted = await connectionTo(targetOf(box, slug)).request<{ ok?: boolean; reason?: string }>("/unseal", {}, { timeoutMs: 5 * 60_000 }).then(answer => (answer.status === 200 && answer.reply.ok ? undefined : (answer.reply.reason ?? `the daemon answered ${answer.status}`)), error => (error instanceof Error ? error.message : String(error)).split("\n")[0]);
      mark("seal:lifted", { box: box.id, ok: !lifted });
      say(lifted ? `${sym.fail} ${c.dim(`the workspace was left sealed by a fork or save that did not finish, and could not be unsealed: ${lifted}`)}` : c.dim("  the workspace was left sealed by a fork or save that did not finish; it is open again"));
      if (lifted) return { status: 1, refused: `failed the workspace is sealed and could not be unsealed: ${lifted}` };
    }
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const began = performance.now();
    const seed = !options.copy ? await seeding : undefined;
    const syncs = [
      stageSync(loaded, box.id, "tool", tool, TOOL_DIR, TOOL_EXCLUDES, whole.has("tool")),
      // The project is not synced: the workspace is a repository in the sandbox, seeded once.
      { script: options.copy ? inheritSeedScript({ projectDir: remoteProjectDir(slug), sandboxId: box.id, say: signal }) : seedScript({ projectDir: remoteProjectDir(slug), sandboxId: box.id, branch: workBranch(box), say: signal, ...(seed ? { seed } : {}) }), sent: 0, removed: 0, bytes: seed?.bytes ?? 0, full: false, commit: () => {} },
    ];
    const parts = [...(options.before?.parts ?? []), ...syncs.flatMap(sync => (sync.part ? [sync.part] : []))];
    // A copy on the workspace path: its disk holds rlocal and the workspace already, so the daemon's session is
    // started as soon as both are checked (the "session" line), while the copied machine's Docker is still coming up
    // and the boot check waits for it. `/ready` is still sent only after that check (the "deps" line, below).
    const early = Boolean(options.copy) && Boolean(options.ready);
    // The copied machine's dockerd is started by its first client (the platform activates it by its socket): asked
    // for at once, in the background, so it comes up while the trees are checked and the session starts.
    // A template's disk: what another bring-up recorded there is settled after the disk is checked as saved and before
    // the daemon's session is started or `rlocal up` plans anything.
    const records = options.templateDisk ? [templateRecordsShell(slug, options.templateDisk, { publicDomains: box.domains, frameOrigins: framing })] : [];
    const stage: string[] = [...(options.before?.first ? [options.before.first] : []), ...records, ...(early ? ["(docker info >/dev/null 2>&1 &)", ...syncs.map(sync => sync.script)] : [...(options.before?.scripts ?? []), ...syncs.map(sync => sync.script)])];
    // What this start made of the data, on the disk before the daemon is asked anything (ready-says-data).
    if (options.ready) stage.push(startDataShell(slug, box.id, dataSaid(options.ready)));
    /** The bundle goes through the Files API, beside the exec that waits for it. */
    let upload: Promise<string | undefined> | undefined;
    // A copy's record of itself: the copied one names the sandbox it came from, with that one's idle timeout.
    if (options.copy) stage.push(seedRecordScript(`${WORK_DIR}/.rlocal/seed.json`, { sandbox: box.id, ...(box.name ? { name: box.name } : {}), branch: workBranch(box), ...(options.idleMinutes ? { idleTimeoutMinutes: options.idleMinutes } : {}), ...(options.continues ? { continues: options.continues } : {}) }));
    if (early) stage.push(signal("session"), ...(options.before?.scripts ?? []));
    if (!options.copy) {
      // rlocal's own input, the one file of the project's that is not the repository's (see manifestOf): handed over as it is now.
      if (existsSync(join(cwd, ".railway", "local.env"))) {
        parts.push({ name: "local.env", data: readFileSync(join(cwd, ".railway", "local.env")) });
        stage.push(`mkdir -p ${remoteProjectDir(slug)}/.railway && (umask 077 && cp "$IN/local.env" ${remoteProjectDir(slug)}/.railway/local.env)`);
      }
      if (seed) {
        // What this sandbox was seeded from and where its work goes back to: the sandbox's own record, not this checkout's.
        parts.push({ name: "seed.json", data: Buffer.from(`${JSON.stringify({ kind: "rlocal.seed", sandbox: box.id, ...(box.name ? { name: box.name } : {}), branch: workBranch(box), projectDir: remoteProjectDir(slug), idleTimeoutMinutes: options.idleMinutes ?? null, head: seed.head, start: seed.start, uncommitted: seed.uncommitted, hostBranch: seed.branch, leftOut: seed.leftOut, target: { kind: "checkout", host: hostname(), path: cwd }, seededAt: new Date().toISOString() }, null, 2)}\n`) });
        stage.push(`mkdir -p ${WORK_DIR}/.rlocal && cp "$IN/seed.json" ${WORK_DIR}/.rlocal/seed.json`);
        const sending = performance.now();
        upload = uploadFile({ sandboxId: box.id, environmentId: box.environment! }, seedPath(seed.nonce), readFileSync(seed.file)).then(
          () => void mark("seed:uploaded", { box: box.id, bytes: seed.bytes, ms: Math.round(performance.now() - sending) }),
          error => (error instanceof Error ? error.message : String(error)).split("\n")[0],
        );
      }
    }
    let snapshot: string | undefined;
    let credentials: Record<string, string[]> | undefined;
    let handing: Handed | undefined;
    if (wantsSnapshot) stage.push(snapshotDirScript(slug));
    if (wantsSnapshot && trust) {
      // The same machine as last time, still running: checked where it lies (in memory), by its hash. Nothing is read from the environment, nothing sent.
      stage.push(`{ [ "$(sha256sum < "$SNAP/${SNAPSHOT_NAME}" 2>/dev/null | cut -d' ' -f1)" = "${trust}" ] || { ${signal("stale snapshot")}; exit 44; }; }`);
      snapshot = trust;
      // The snapshot is held, so nothing is read from the environment; a record that lacks the names takes them from what was handed last time (kept here).
      const handedBefore = lacksCredentialNames(saved, forked) ? readHanded(loaded)[box.id] : undefined;
      if (handedBefore) credentials = await adoptedCredentials(loaded, JSON.parse(handedBefore.body) as EnvironmentFacts, forked);
    } else if (wantsSnapshot) {
      handing = readHanded(loaded)[box.id] ?? (options.handedFrom ? readHanded(loaded)[options.handedFrom] : undefined);
      if (!handing) {
        const { scopeSnapshot } = await import("./environment.ts");
        // Only what the mounted data was initialised with leaves this machine; every other secret of the environment stays here.
        const scoped = scopeSnapshot(await (options.environment ?? readEnvironmentFor(saved!)!), forked);
        const body = JSON.stringify(scoped.facts);
        handing = { sha256: createHash("sha256").update(body).digest("hex"), body };
        mark("environment:read", { box: box.id, bytes: body.length, withheld: scoped.withheld });
      }
      snapshot = handing.sha256;
      credentials = await adoptedCredentials(loaded, JSON.parse(handing.body) as EnvironmentFacts, forked);
      parts.push({ name: "snapshot.json.gz", data: gzipSync(Buffer.from(handing.body)) });
      stage.push(`(umask 077 && gunzip -c "$IN/snapshot.json.gz" > "$SNAP/${SNAPSHOT_NAME}.tmp") && mv "$SNAP/${SNAPSHOT_NAME}.tmp" "$SNAP/${SNAPSHOT_NAME}"`);
      // An earlier rlocal put the snapshot under the project's state, on the disk: it is not left there.
      stage.push(`rm -f ${remoteProjectDir(slug)}/.railway/local/${SNAPSHOT_NAME}`);
    }
    const input = parts.length ? packParts(parts) : undefined;
    const command = [
      // A machine made from nothing has no ${WORK_DIR} yet.
      `mkdir -p ${WORK_DIR}`,
      shellMark("remote:shell").replace(/ && $/, ""),
      `IN=$(mktemp -d) || exit 1`,
      `trap 'rm -rf "$IN"' EXIT`,
      ...(input ? [`tar -xf - -C "$IN" || { ${signal("failed unpacking what was sent")}; exit 1; }`] : []),
      signal(`size $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)`),
      CPU_LINE,
      // The same two numbers, kept beside the seed record for whatever applies in this machine later (SIZE_FILE):
      // written by every bring-up's first exec, so a fork of another size holds its own.
      `mkdir -p ${WORK_DIR}/.rlocal && printf '{"kind":"rlocal.size","cpu":%s,"memoryMb":%s}\\n' "$(nproc)" "$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)" > ${SIZE_FILE}.tmp && mv ${SIZE_FILE}.tmp ${SIZE_FILE}`,
      ...stage.map(script => `${script} || exit $?`),
      `rm -rf "$IN"`,
      CPU_LINE,
      signal("staged"),
      ...(options.ready ? [`cd ${remoteProjectDir(slug)} && ${install}${signal("deps")}`, untilOpen(slug)] : []),
      `${shellMark("remote:staged")}cd ${remoteProjectDir(slug)} && ${install}${options.ready ? "" : `${signal("deps")} && `}${shellMark("remote:deps-ready")}${remoteTimingEnv()}${Object.entries({ ...options.env, RLOCAL_DAEMON: "external" }).map(([name, value]) => `${name}=${quote(value)} `).join("")}RLOCAL_START_TIMEOUT_SCALE=${scale} ${sink ? "NO_COLOR=1" : colour()} ${TOOL_DIR}/bin/rlocal up ${environmentArgs}${[...domains, ...rlocalArgs].map(quote).join(" ")}`,
      // The host's share of the CPU over `rlocal up`, said after it; the script still ends with rlocal up's own status.
      `rc=$?; ${CPU_LINE}; exit $rc`,
    ].filter(Boolean).join("\n");

    let recordsSettled = false;
    let staged = false;
    let reached = false;
    let stale: string | undefined;
    /** With `stale tool`: the digest of the tree the sandbox holds instead ("" when it holds none). */
    let held: string | undefined;
    /** Workspace path: the daemon's durable session, started from here once the machine holds rlocal and the project's dependencies. */
    let daemon: Promise<string | undefined> | undefined;
    /** The machine's CPU counters as last said (`cpu` lines: at the first line, when staged, after rlocal up). */
    let cpuBefore: { all: number; steal: number } | undefined;
    let cpuLines = 0;
    /** A copy's session, started before its Docker answered (the "session" line). */
    let session: Promise<unknown> | undefined;
    const what = (sync: StagedSync) => (sync.full ? `whole tree, ${kb(sync.bytes)}` : sync.sent + sync.removed === 0 ? "no changes" : `${sync.sent} changed, ${sync.removed} removed, ${kb(sync.bytes)}`);
    const onSignal = (line: string): void => {
      const size = /^size (\d+) (\d+)$/.exec(line);
      if (size) {
        reached = true;
        result.size = { cpu: Number(size[1]), memoryMb: Number(size[2]) };
        mark("vm:reachable", { box: box.id, ok: true });
        // A copy: its relay is started now, beside the wait for Docker that follows, so the first question to its
        // daemon (`makeReady`) does not wait for a Node process to start on a guest that is busy booting.
        if (options.ready) connectionTo(targetOf(box, slug)).warm();
        options.onSize?.(result.size);
      } else if (line.startsWith("boot ")) {
        // What a machine booted from a copy of a disk was doing when the first exec reached it: is the guard in the kernel, how many containers run.
        const seen = /^boot guard=(\w+) running=(\d+) stopped=(\d+)(?: router=(\d+))?/.exec(line);
        mark("boot:state", { box: box.id, guard: seen?.[1] ?? "?", running: Number(seen?.[2] ?? -1), stopped: Number(seen?.[3] ?? -1), router: Number(seen?.[4] ?? -1) });
        if (Number(seen?.[3] ?? 0) > 0) say(`${sym.warn} ${c.dim(`${seen![3]} container(s) were running in this copy before the isolation guard was in place (it was not copied by rlocal); they were stopped at once and are started again under the guard`)}`);
      } else if (line.startsWith("cpu ")) {
        // The machine's CPU counters at the end of a step: how much of that step's time the host took from it.
        const [all, steal] = line.slice(4).split(" ").map(Number);
        const now = { all: all ?? NaN, steal: steal ?? NaN };
        const step = ["reach", "stage", "up"][cpuLines] ?? "later";
        cpuLines += 1;
        const pct = stealOver(cpuBefore, now);
        if (pct !== undefined) mark("remote:cpu", { box: box.id, step, stealPct: pct, jiffies: now.all - cpuBefore!.all });
        cpuBefore = now;
      } else if (line.startsWith("disk-checked ")) {
        // What the check of a copy's disk against its save's manifest cost, inside the first exec.
        mark("disk:checked", { box: box.id, ms: Number(line.slice("disk-checked ".length)) });
        say(c.dim(diskCheckedSaid(Number(line.slice("disk-checked ".length)))));
      } else if (line === "prepare-record ignored") {
        // A teardown record on the capture's disk that is not of the sandbox it was taken of (decision resume-record-is-of-this-sandbox): the manifest decides.
        mark("resume:record-ignored", { box: box.id });
      } else if (line.startsWith("disk ")) {
        // A resume from a capture: whether its manifest vouches for the disk, or it is read as a crash image, whole or by tree (capture-one-take).
        const disk = captureDiskSaid(line);
        if (disk) {
          mark("capture:disk", { box: box.id, whole: disk.whole, ...(disk.tree ? { tree: disk.tree } : {}), ...(disk.why ? { why: disk.why } : {}) });
          say(`${disk.whole ? sym.ok : sym.warn} ${c.dim(disk.say)}`);
        }
      } else if (line.startsWith("template-records ")) {
        const records = /^template-records dropped=(\d+) state=(\S+)(?: unread=(\S+))?$/.exec(line);
        if (records) {
          recordsSettled = true;
          mark("template:records", { box: box.id, dropped: Number(records[1]), state: records[2]!, ...(records[3] ? { unread: records[3] } : {}) });
          // Never silently: a record that could not be read or written back still says what another bring-up said.
          if (records[3]) say(`${sym.warn} ${c.dim(templateRecordsUnread(records[3]))}`);
          if (options.templateDisk === "automatic") say(`${sym.ok} ${c.dim(`the template's disk is kept for its built images only: ${records[1]} record(s) of the bring-up it was saved from dropped${records[2] === "none" ? "" : ` (and its ${records[2]!.split(",").join(", ")})`}, so this bring-up plans from this checkout alone; each image is used only where its build record matches the code in the sandbox`)}`);
        }
      } else if (line.startsWith("data ")) {
        const cleared = /^data cleared=(\d+)$/.exec(line);
        if (cleared) {
          mark("template:data-cleared", { box: box.id, volumes: Number(cleared[1]) });
          if (Number(cleared[1]) > 0) say(`${sym.ok} ${c.dim(`${cleared[1]} data store(s) on the template's disk emptied: a service whose volume was not forked starts empty, as it does from nothing`)}`);
        } else {
          mark("template:data-kept", { box: box.id, volume: line.slice(10) });
          say(`${sym.warn} ${c.dim(`the template's copy of ${line.slice(10)} could not be removed: that store holds the data it was saved with`)}`);
        }
      } else if (line === "staged") {
        // Never silently: a template's disk whose records were not settled may still plan from another bring-up's.
        if (options.templateDisk && !recordsSettled) say(`${sym.warn} ${c.dim("the records another bring-up left on the template's disk could not be settled (the step said nothing): what is planned here may follow them; rlocal status in the sandbox says what each service runs")}`);
        staged = true;
        for (const sync of syncs) sync.commit();
        if (handing) writeHanded(loaded, now => void (now[box.id] = handing!));
        mark("remote:staged", { box: box.id, ms: Math.round(performance.now() - began), bytes: input?.length ?? 0, toolBytes: syncs[0]!.bytes, toolSent: syncs[0]!.sent, toolFull: syncs[0]!.full, projectSent: syncs[1]!.sent, projectFull: syncs[1]!.full, snapshot: wantsSnapshot ? (trust ? "held" : "sent") : "none" });
        say(`${sym.ok} synced rlocal ${c.dim(`(${what(syncs[0]!)}) in ${duration(performance.now() - began)}`)}`);
        for (const name of forked) {
          const names = credentials?.[name] ?? saved!.volumes![name]?.credentials ?? [];
          // In the record on disk now, not when this bring-up returns: the sandbox can be reported ready before that.
          if (credentials) recordCredentialNames(loaded, saved!, { [name]: names });
          say(names.length ? `${sym.ok} ${c.bold(name)} ${c.dim(`uses the credentials its data was created with (${names.join(", ")}, from the environment; values not shown)`)}` : `${sym.warn} ${c.bold(name)} ${c.dim("the environment's service has none of the generated credentials; the fork may refuse rlocal's own")}`);
        }
        say(framing.length ? `${sym.ok} preview ${c.dim(`framing allowed for the Railway dashboard (${framing.join(", ")}) on this sandbox's addresses, and for nothing else; --preview-headers app serves each app's own headers`)}` : `${sym.ok} preview ${c.dim("each app's own frame headers are served, as in production (--preview-headers app); --preview-headers dashboard lets the dashboard frame them")}`);
        say(c.dim(`  running rlocal up inside the sandbox`));
        say();
      } else if (line.startsWith("seed-over ")) {
        // The disk came with a repository (a template's, from another sandbox): how many refs it had; none is kept (src/seed.ts).
        mark("seed:over", { box: box.id, refs: Number(line.split(" ")[1]) || 0 });
      } else if (line === "seed anew") {
        // The repository the disk came with (a template's) could not take the seed; it was replaced by a new one.
        mark("seed:anew", { box: box.id });
      } else if (line.startsWith("seed ")) {
        const [, how = "", head = ""] = line.split(" ");
        result.workspace = { head, seeded: how === "done", leftOut: seed?.leftOut ?? [] };
        mark("seed:" + how, { box: box.id, head, ...(how === "done" && seed ? { bytes: seed.bytes, commits: seed.commits, uncommitted: seed.uncommitted, makeMs: seed.ms } : {}) });
        if (how === "done" && seed) {
          say(`${sym.ok} workspace ${c.dim(`${remoteProjectDir(slug)} is a clone of this repository: ${seed.commits} commit${seed.commits === 1 ? "" : "s"} at ${seed.head.slice(0, 8)}${seed.branch ? ` (${seed.branch})` : ""}${seed.uncommitted ? `, with your uncommitted changes as one commit on top (${seed.start.slice(0, 8)}, "rlocal: uncommitted at seed")` : ""}, on branch ${workBranch(box)}; ${kb(seed.bytes)} as a git bundle`)}`);
          for (const path of seed.leftOut) say(`${sym.warn} ${c.dim(`${path} was not sent: an untracked file that by its name holds secrets is never made into a commit`)}`);
          if (seed.submodules.length) say(`${sym.warn} ${c.dim(`submodules are not carried into a sandbox yet: ${seed.submodules.join(", ")}`)}`);
        } else say(`${sym.ok} workspace ${c.dim(`${remoteProjectDir(slug)} is this sandbox's own repository, at ${head.slice(0, 8)} on ${workBranch(box)}; nothing from this machine overwrites it`)}`);
      } else if (line === "session") {
        mark("session:early", { box: box.id });
        session = startSession(targetOf(box, slug), { force: true }).catch(() => undefined);
      } else if (line === "deps") {
        // Through the one gate of this process (startSession): the replies this bring-up gets while the daemon comes
        // up say "no session", and the connection must not start a second one beside this.
        daemon = (session ?? startSession(targetOf(box, slug), { force: true }))
          .then(() => (options.ready ? makeReady(targetOf(box, slug), box.id, options.ready, say) : undefined))
          .then(
            () => undefined,
            error => (error instanceof Error ? error.message : String(error)).split("\n")[0],
          );
      } else if (line.startsWith("daemon? ")) {
        // The script inside has had no answer from the daemon for a while and says what it found: start the session
        // again (a starting daemon replaces a record that names a socket nobody listens on).
        mark("daemon:unreachable", { box: box.id, found: line.slice(8) });
        say(c.dim(`  the daemon in the sandbox is not answering (${line.slice(8)}); starting its session again`));
        void startSession(targetOf(box, slug), { force: true }).catch(() => undefined);
      } else if (line.startsWith("daemon: ")) {
        // A daemon is starting there and says what it waits for: no second session is started beside it.
        mark("daemon:starting", { box: box.id, said: line.slice(8) });
        say(c.dim(`  the daemon in the sandbox is not answering yet: ${line.slice(8)}`));
      } else if (line.startsWith("held ")) held = line.split(" ")[2] ?? "";
      else if (line.startsWith("stale ") || line.startsWith("failed ")) stale = line;
    };
    const watch = stepWatch(input?.length ?? 0);
    const filter = signalFilter(text => {
      watch.output();
      (sink ?? (shown => void process.stdout.write(shown)))(text);
      options.onOutput?.(text);
    }, line => {
      watch.output();
      if (/^size \d+ \d+$/.test(line)) watch.reached();
      else if (line === "staged") watch.staged();
      onSignal(line);
    });
    mark("remote:exec-start", { box: box.id, attempt, bytes: input?.length ?? 0 });
    const ending = new AbortController();
    let hung: { step: "reach" | "stage" | "up"; seconds: number; what: string } | undefined;
    /** A silence of `rlocal up`: what the sandbox last said of itself when asked beside the stream, and whether an ask is out. */
    let lastFacts: { line: string; outOfMemory: boolean; at: number } | undefined;
    let asking = false;
    let saidDeaf = false;
    const ticking = setInterval(() => {
      const seen = watch.check();
      if (seen.tell && !seen.ask) say(c.dim(`  ${seen.tell}`));
      if (seen.ask && !asking) {
        asking = true;
        const silence = seen.tell!;
        void execIn(cwd, box, STALL_SHELL, { timeoutMs: 10_000 }).then(answer => {
          asking = false;
          const ok = answer.status === 0 && /^MemTotal: /m.test(answer.output);
          watch.answered(ok);
          mark("remote:stall-asked", { box: box.id, ok });
          if (ok) {
            const facts = stallFacts(answer.output);
            lastFacts = { ...facts, at: performance.now() };
            saidDeaf = false;
            say(`${facts.outOfMemory ? `  ${sym.warn} ` : "  "}${c.dim(`${silence}; the sandbox answers beside it: ${facts.line}${facts.outOfMemory ? ". It is out of memory: a larger size (--size) or fewer services (--only) is what helps" : ""}`)}`);
          } else {
            say(c.dim(`  ${silence}`));
            if (!saidDeaf) say(`  ${sym.warn} ${c.dim("the sandbox itself is not answering: a separate short exec got no answer in 10 s either. Waiting on; the wait ends after 5 minutes of this")}`);
            saidDeaf = true;
          }
        });
      }
      if (seen.hung && !hung) {
        hung = seen.hung;
        mark("remote:exec-hung", { box: box.id, attempt, step: hung.step, seconds: hung.seconds });
        ending.abort();
      }
    }, 1000);
    const status = await execStreaming(cwd, box, command, input, filter, ending.signal).finally(() => clearInterval(ticking));
    filter.flush();
    mark("remote:exec-end", { box: box.id, status, staged });
    result = { ...result, status };
    const uploadFailed = await upload;
    if (uploadFailed) say(`${sym.fail} ${c.dim(`the seed bundle could not be sent through the Files API: ${uploadFailed}`)}`);
    if (stale === "stale seed" && !options.copy && attempt < 3) {
      // Not seeded (a create that was interrupted before its seed, or the bundle never arrived): make one now and send it.
      if (seeding) await settleSeed(false);
      seedSettled = false;
      seeding = Promise.resolve().then(() => makeSeed(cwd));
      say(c.dim("  the sandbox's workspace is not seeded yet; sending this repository as a git bundle"));
      continue;
    }
    if (hung) {
      // Ended from here at its bound. Both steps are safe to run again (see stepWatch); after the last try the
      // sandbox is left as it is, for the caller to destroy or keep.
      if (attempt < 3 && hung.step !== "up") {
        say(c.dim(`  ${hung.what} in ${hung.seconds} s (try ${attempt} of 3); that exec is ended and sent again`));
        continue;
      }
      await settleSeed(false);
      if (hung.step === "up") {
        // Not run again: `rlocal up` may still be running there. The likely cause, from what the sandbox last said of itself.
        const cause = lastFacts?.outOfMemory
          ? `It was out of memory when it last answered (${lastFacts.line})`
          : lastFacts
            ? `When it last answered, ${Math.round((performance.now() - lastFacts.at) / 1000)} s ago: ${lastFacts.line}. A machine that stops answering during a build has most often run out of memory`
            : "It never answered beside the stream. A machine that stops answering during a build has most often run out of memory";
        const size = result.size ? ` It has ${result.size.cpu} vCPU and ${result.size.memoryMb} MB.` : "";
        say(`${sym.fail} ${c.dim(`${hung.what}, for ${hung.seconds} s: sandbox ${box.id}${box.name ? ` (${box.name})` : ""}. ${cause}.${size} Nothing more was done to it: the platform says whether it is RUNNING; rlocal sandbox destroy deletes it; a larger --size, or fewer services with --only, is what to try next.`)}`);
        return { ...result, status: 124, refused: `failed ${hung.what} in ${hung.seconds} s` };
      }
      say(`${sym.fail} ${c.dim(`${hung.what}: ${hung.seconds} s on the third try, sandbox ${box.id}${box.name ? ` (${box.name})` : ""}. The platform says whether it is RUNNING; nothing more was done to it. rlocal sandbox destroy deletes it; rlocal sandbox up tries this step again.`)}`);
      return { ...result, status: 124, refused: `failed ${hung.what} in ${hung.seconds} s` };
    }
    await settleSeed(Boolean(result.workspace?.seeded));
    const daemonFailed = await daemon;
    if (daemonFailed) say(`${sym.fail} ${c.dim(`rlocal's daemon could not be started in the sandbox as a durable session: ${daemonFailed}`)}`);
    if (staged) return { ...result, ...(daemonFailed && status === 0 ? { status: 1 } : {}), ...(snapshot ? { snapshot } : {}) };
    // Not staged: the sandbox was not touched beyond what a refused script does (nothing), or could not be reached.
    if (stale === "stale tool") {
      whole.add("tool");
      // Why the whole tree travels: this checkout's record of what the sandbox holds is not what it holds.
      mark("sync:resent", { box: box.id, tree: "tool", held: held ?? "" });
      say(c.dim(`  the sandbox's copy of rlocal is not the one this checkout last sent there (${held ? `it holds tree ${held.slice(0, 8)}, sent by another checkout or another version of rlocal` : "it holds none"}), and not this one either; sending the whole tree`));
      continue;
    }
    if (stale === "stale snapshot") {
      trust = undefined;
      say(c.dim("  the sandbox no longer holds the environment's snapshot (it is kept in memory only); handing it over again"));
      continue;
    }
    if (stale) return { ...result, refused: stale };
    // The exec never reached a shell in the machine (it is RUNNING but not answering yet, or the API dropped the session): nothing ran, so asking again is safe.
    if (!reached && attempt < 3) {
      say(c.dim(`  the sandbox did not answer (exit ${status}); asking again`));
      await new Promise(resolve => setTimeout(resolve, 2000));
      continue;
    }
    return result;
  }
  return result;
}

// ---- how a first bring-up begins: from nothing, or from what was already built ----------
//
// Nobody waits for a build that has already been done. After a bring-up is
// verified ready, the sandbox's disk (the synced tree, the images built there,
// the pulled images, rlocal's state) is saved as an AUTOMATIC template, by a
// process of its own that the bring-up does not wait for. Its name says what
// its built images depend on. The next first bring-up whose inputs give the
// same name starts from it, syncs the working tree as it is now and applies
// only the difference.
//
// The data is never the template's. An automatic template is saved WITHOUT the
// volumes (`saveTemplate(…, { includeVolumes: false })`); a sandbox started
// from it mounts fresh forks of the environment's volumes as they are now,
// exactly as a start from nothing does. One that does carry data (the platform
// could not save it without) is not started from unless `--template-data` says so.

/** How a sandbox began. Said in the output, and written beside the project for the state feed (`start` in ORIGIN_FILE). */
export type Began =
  | { path: "reused" }
  | { path: "capture"; template: string; kind: "teardown" | "save" }
  | { path: "cold"; reason?: string; saves?: string }
  | { path: "automatic-template"; template: string; data: "environment" | "template" | "none"; nearest?: true; /** The template is of a SMALLER slice: the services its disk has images for, and the ones this slice adds, which are built here. */ smaller?: { has: string[]; adds: string[] } }
  | { path: "template"; template: string };

/**
 * Whether a first bring-up starts from the environment's automatic template. Pure: the rule, unit-tested.
 * A template that carries data is started from only when the caller explicitly asked for the template's data.
 */
export function chooseStart(input: { automatic?: string | undefined; listed: Array<Pick<TemplateFacts, "name" | "volumeMountPaths"> & { createdAt?: string }>; wantsVolumes: boolean; templateData: boolean; nearest?: boolean; now?: Date; /** The smaller slices this one contains, nearest first (`smallerSlices`). */ smaller?: SmallerSlice[] }): Began {
  if (!input.automatic) return { path: "cold" };
  const match = input.listed.find(entry => entry.name === input.automatic);
  if (!match) {
    // No disk with exactly these build inputs: the latest one of the SAME SLICE that holds no data, if it is not too
    // old. Its images were built from other dependency files or recipes; the apply inside compares each service's
    // whole build context with the record of its image (src/build.ts, reuseBuild) and rebuilds the ones that differ,
    // on that disk's build cache. What is built there is then saved under this bring-up's own name.
    const slice = /^(.*-[0-9a-f]{8}-)[0-9a-f]{8}$/.exec(input.automatic)?.[1];
    const oldest = (input.now ?? new Date()).getTime() - AUTO_TEMPLATE_DAYS * 24 * 3600_000;
    const near = slice && input.nearest
      ? input.listed
        .filter(entry => entry.name.startsWith(slice) && /^[0-9a-f]{8}$/.test(entry.name.slice(slice.length)) && entry.volumeMountPaths.length === 0 && Date.parse(entry.createdAt ?? "") >= oldest)
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0]
      : undefined;
    if (near) return { path: "automatic-template", template: near.name, data: input.wantsVolumes ? "environment" : "none", nearest: true };
    // Nothing of this slice: the latest disk of a SMALLER slice this one contains (the nearest first: the most
    // services, then the most volumes). It holds the built images of the services both have; the apply inside reuses
    // each one whose build context is what its image was built from, and builds the services it does not have, on
    // that disk's build cache. Nothing of that disk's records decides what runs (`TEMPLATE_RECORDS`).
    if (input.nearest) {
      for (const candidate of input.smaller ?? []) {
        const of = input.listed
          .filter(entry => entry.name.startsWith(candidate.stem) && /^[0-9a-f]{8}$/.test(entry.name.slice(candidate.stem.length)) && entry.volumeMountPaths.length === 0 && Date.parse(entry.createdAt ?? "") >= oldest)
          .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
        if (of) return { path: "automatic-template", template: of.name, data: input.wantsVolumes ? "environment" : "none", nearest: true, smaller: { has: candidate.has, adds: candidate.adds } };
      }
    }
    return { path: "cold", reason: input.nearest ? "nothing built for this slice is saved yet" : "nothing built for this slice and these build inputs is saved yet", saves: input.automatic };
  }
  if (match.volumeMountPaths.length > 0) {
    if (input.templateData) return { path: "automatic-template", template: match.name, data: "template" };
    return { path: "cold", reason: `the automatic template ${match.name} carries a copy of the data as it was when it was saved, and a sandbox starts on the environment's data as it is now (--template-data starts on the template's)`, saves: input.automatic };
  }
  return { path: "automatic-template", template: match.name, data: input.wantsVolumes ? "environment" : "none" };
}

/**
 * What becomes of the workspace on the disk a sandbox is started from. Pure: the rule, unit-tested.
 *
 * A start from a NAMED save (a template a person saved, a capture, a resume) never writes over the workspace the
 * disk carries: that repository IS the work that was saved, uncommitted changes included, and it is inherited as
 * it lies (`inherit`). The checkout's code goes in only when the disk holds no workspace at all (`seedIfNone`: a
 * template saved before this path, or not by rlocal). An AUTOMATIC template is a disk taken for its built images:
 * its repository is another sandbox's and the checkout's seed replaces it (`seed`), as does a start from nothing.
 */
export function workspaceOnStart(start: { workspace: boolean; named: boolean; capture: boolean }): "inherit" | "seed" | "none" {
  if (!start.workspace) return "none";
  return start.named || start.capture ? "inherit" : "seed";
}

/**
 * Whether a start must first be shown a checkout it can be seeded from: on the workspace path, when this checkout
 * points at no sandbox (one is about to be made) and no sandbox is being resumed by name (a resume brings its own
 * workspace, or is refused in its own words). Asked before the first thing `sandbox up` creates. Pure.
 */
export const seedCheckedFirst = (start: { workspace: boolean; sandboxId?: string | undefined; resume?: string | undefined }): boolean => start.workspace && !start.sandboxId && !(start.resume ?? "").trim();

/** The disk of a named save held no workspace to inherit (what `inheritSeedScript` says): the one case its start is seeded. Pure. */
export const seedIfNone = (refused: string | undefined): boolean => /this copy holds no seeded workspace/.test(refused ?? "");

/**
 * The create request of a sandbox started from a template. Pure: the hard rule, unit-tested. From an AUTOMATIC
 * template the volumes are the ones a start from nothing would fork (`base.volumes`: the environment's volume
 * instances, read just now), unless the template's own data was explicitly asked for. A template named by the
 * person (`--from-template`) brings the data it was saved with: that is what naming it asks for.
 */
export function templateStartRequest(base: SandboxCreate, from?: { name: string; explicit: boolean; templateData: boolean }): SandboxCreate {
  if (!from) return base;
  if (from.explicit || from.templateData) return { ...base, volumes: [], template: from.name };
  return { ...base, template: from.name, ...(base.volumes?.length ? { environmentData: true as const } : {}) };
}

function beganLines(began: Began, restored: TemplateInside | undefined, mounted: Saved["volumes"]): string[] {
  const when = restored ? `saved ${restored.savedAt.slice(0, 16).replace("T", " ")} UTC from sandbox ${restored.from.slice(0, 8)}` : undefined;
  const volumes = Object.entries(mounted ?? {});
  if (began.path === "template") {
    return [
      `${sym.ok} started from template ${c.bold(began.template)} ${c.dim(when ? `(${when}): its disk, with the images already built there` : "(not saved by rlocal: its disk as it was, nothing known about what ran on it)")}`,
      ...volumes.map(([name, fork]) => `${sym.ok} volume ${c.bold(name)} ${c.dim(`forked from the template's copy of the data, mounted at ${fork.mountPath}; this sandbox's own fork, writes stay in it`)}`),
    ];
  }
  if (began.path === "automatic-template") {
    return [
      began.smaller
        ? `${sym.ok} started from the automatic template ${c.bold(began.template)} ${c.dim(`${when ? `(${when})` : ""}: the disk of a smaller slice of this project (${began.smaller.has.join(", ")}). Its built images are reused for those services, each one whose build context is what its image was built from; ${began.smaller.adds.join(", ")} ${began.smaller.adds.length === 1 ? "is" : "are"} not on that disk and ${began.smaller.adds.length === 1 ? "is" : "are"} built here on its build cache (pulled, when it runs a published image). What is built here is then saved as this slice's own (--no-auto-template starts from nothing)`)}`
        : began.nearest
        ? `${sym.ok} started from the automatic template ${c.bold(began.template)} ${c.dim(`${when ? `(${when})` : ""}: the latest disk of this slice. Its build inputs are not this checkout's: each service whose build context differs from what its image was built from is built again, on that disk's build cache, and the others are kept (--no-auto-template starts from nothing)`)}`
        : `${sym.ok} started from the automatic template ${c.bold(began.template)} ${c.dim(`${when ? `(${when})` : ""}: the disk of an earlier bring-up with the same build inputs, its images already built; the working tree is synced as it is now and only the difference applied (--no-auto-template starts from nothing)`)}`,
      ...volumes.map(([name, fork]) => (began.data === "template"
        ? `${sym.warn} volume ${c.bold(name)} ${c.dim(`forked from the TEMPLATE's copy of the data (--template-data), mounted at ${fork.mountPath}; not the environment's data as it is now`)}`
        : `${sym.ok} volume ${c.bold(name)} ${c.dim(`forked from the environment as it is now, mounted at ${fork.mountPath}; nothing of the data is the template's; writes stay in the sandbox`)}`)),
    ];
  }
  return [
    ...(began.path === "cold" && began.reason ? [`${sym.ok} starting from nothing ${c.dim(`(${began.reason})${began.saves ? "; what is built here is saved as an automatic template once it is ready" : ""}`)}`] : []),
    ...volumes.map(([name, fork]) => `${sym.ok} volume ${c.bold(name)} ${c.dim(`forked from the environment, mounted at ${fork.mountPath}; writes stay in the sandbox`)}`),
  ];
}

/** Files of a build context that decide its image beyond ordinary source: the build recipe, and what dependencies are installed. Top level of the context. */
const BUILD_INPUT = /^(Dockerfile.*|.*\.dockerfile|\.dockerignore|package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|bunfig\.toml|deno\.(json|jsonc|lock)|requirements.*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|mix\.(exs|lock)|railpack\.json|nixpacks\.toml|\.tool-versions|mise\.toml|\.nvmrc|\.node-version|\.python-version|\.ruby-version)$/;

/**
 * What decides whether a saved disk's built images are worth starting from, as a list of lines (hashed into the
 * automatic template's name). The slice and the volumes; per service of the Railway file, what it runs or how it is
 * built; per build context, its recipe and dependency files. Not ordinary source: that is synced and rebuilt on top.
 */
export function buildInputs(project: ProjectDefinition, root: string, slug: string, rlocalArgs: string[], volumes: string[]): string[] {
  const whole = planInSandbox(project, root);
  const lines = sliceLines(slug, rlocalArgs, volumes);
  for (const service of [...whole.services].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!service.build) {
      lines.push(`service ${service.name} image ${service.image}`);
      continue;
    }
    const context = service.build.context;
    lines.push(`service ${service.name} ${service.build.builder} context ${relativeTo(root, context)} dockerfile ${service.build.dockerfile ? relativeTo(root, service.build.dockerfile) : ""} build ${service.build.buildCommand ?? ""}${service.build.clone ? ` clone ${service.build.clone.repo}#${service.build.clone.branch ?? ""}` : ""}`);
    const files = new Set<string>();
    try {
      for (const entry of readdirSync(context, { withFileTypes: true })) if (entry.isFile() && BUILD_INPUT.test(entry.name)) files.add(join(context, entry.name));
    } catch {
      // A context that is not there (cloned inside the sandbox): its repository and branch are in the line above.
    }
    if (service.build.dockerfile) files.add(service.build.dockerfile.startsWith("/") ? service.build.dockerfile : join(context, service.build.dockerfile));
    for (const file of [...files].sort()) {
      try {
        lines.push(`file ${relativeTo(root, file)} ${createHash("sha256").update(readFileSync(file)).digest("hex")}`);
      } catch {
        lines.push(`file ${relativeTo(root, file)} missing`);
      }
    }
  }
  return lines;
}

const relativeTo = (root: string, path: string): string => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);

/** Marks a template as rlocal's own, so cleaning up old ones never touches a template a person saved. */
const AUTO_PREFIX = "auto-";
const autoStem = (slug: string): string => `${AUTO_PREFIX}${slug.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 32)}-`;

/**
 * Whether a template's name is one rlocal gives its automatic templates (`auto-<project>-<slice>-<inputs>`), whoever
 * asked for it: one named by hand with `--from-template` is the same disk, saved for its built images only, and its
 * records are another bring-up's all the same. Pure.
 */
export function automaticNamed(name: string | undefined): boolean {
  return name !== undefined && /^auto-.+-[0-9a-f]{8}-[0-9a-f]{8}$/.test(name);
}

const hex8 = (lines: string[]): string => createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8);

/**
 * The automatic template of this checkout's bring-up: `auto-<project>-<slice>-<inputs>`, eight hex digits each.
 * `slice` is what was asked for (the project, the slice arguments, the volumes forked); `inputs` is everything else
 * of `buildInputs` (each service's image or recipe, the dependency files). Same inputs, same name, from any checkout;
 * and the platform's list, which holds nothing but names and dates, says which templates are of one slice.
 */
export function autoTemplateName(loaded: Pick<Loaded, "evaluated" | "plan">, rlocalArgs: string[], volumes: string[]): string {
  const lines = buildInputs(loaded.evaluated.project, loaded.evaluated.root, loaded.plan.slug, rlocalArgs, volumes);
  return `${autoStem(loaded.plan.slug)}${hex8(lines.slice(0, 3))}-${hex8(lines.slice(3))}`;
}

/** The first three lines of `buildInputs`: what a slice is (the project, the slice arguments, the volumes forked). */
const sliceLines = (slug: string, rlocalArgs: string[], volumes: string[]): string[] => [`slug ${slug}`, `slice ${withoutMounts(rlocalArgs).filter(arg => arg !== "--no-watch").join(" ")}`, `volumes ${[...volumes].sort().join(",")}`];

/** `auto-<project>-<slice>-`: what every automatic template of one slice begins with, whatever its build inputs. Pure. */
export const sliceStem = (slug: string, rlocalArgs: string[], volumes: string[]): string => `${autoStem(slug)}${hex8(sliceLines(slug, rlocalArgs, volumes))}-`;

/** A smaller slice that a bring-up's slice contains: the stem its automatic templates have, the services it has and the ones the bring-up adds to it. */
export interface SmallerSlice {
  stem: string;
  has: string[];
  adds: string[];
}

/**
 * The smaller slices this bring-up's slice contains, nearest first: the same arguments with services taken out of
 * `--only` (their order kept, as an agent that adds a service to an earlier list gives them, and once sorted), the
 * same volumes or fewer. The platform's list holds names and dates and nothing else, so which saved disk is of a
 * smaller slice is told by computing the names those slices would have, not by reading what a disk holds. A
 * bring-up with no `--only` (the whole app) contains every slice and names none: no list. Bounded: every subset of
 * up to six services, one or two taken out beyond that; every subset of up to three volumes. Pure.
 */
export function smallerSlices(slug: string, rlocalArgs: string[], volumes: string[]): SmallerSlice[] {
  const at = rlocalArgs.findIndex(arg => arg === "--only" || arg.startsWith("--only="));
  if (at < 0 || rlocalArgs.filter(arg => arg === "--only" || arg.startsWith("--only=")).length !== 1) return [];
  const joined = rlocalArgs[at] === "--only" ? rlocalArgs[at + 1] ?? "" : rlocalArgs[at]!.slice("--only=".length);
  const names = joined.split(",").map(name => name.trim()).filter(Boolean);
  if (names.length < 2) return [];
  const argsWith = (kept: string[]): string[] => (rlocalArgs[at] === "--only" ? [...rlocalArgs.slice(0, at + 1), kept.join(","), ...rlocalArgs.slice(at + 2)] : [...rlocalArgs.slice(0, at), `--only=${kept.join(",")}`, ...rlocalArgs.slice(at + 1)]);
  const subsets = <T>(items: T[], least: number): T[][] => {
    const found: T[][] = [];
    for (let mask = (1 << items.length) - 1; mask >= 1; mask -= 1) {
      const kept = items.filter((_item, index) => mask & (1 << index));
      if (kept.length >= least) found.push(kept);
    }
    return found;
  };
  const serviceSets = subsets(names, names.length <= 6 ? 1 : names.length - 2).filter(kept => kept.length < names.length);
  const sorted = [...volumes].sort();
  const volumeSets = sorted.length <= 3 ? [sorted, ...subsets(sorted, 1).filter(kept => kept.length < sorted.length), ...(sorted.length ? [[] as string[]] : [])] : [sorted];
  const found: Array<SmallerSlice & { services: number; volumes: number; early: number }> = [];
  const seen = new Set<string>();
  for (const kept of serviceSets) {
    for (const forked of volumeSets) {
      for (const order of [kept, [...kept].sort()]) {
        const stem = sliceStem(slug, argsWith(order), forked);
        if (seen.has(stem)) continue;
        seen.add(stem);
        found.push({ stem, has: kept, adds: names.filter(name => !kept.includes(name)), services: kept.length, volumes: forked.length, early: kept.reduce((sum, name) => sum + names.indexOf(name), 0) });
      }
    }
  }
  // The most services first; of those, the ones named first (a service added to an earlier list comes last in it);
  // then the most volumes (the same ones before fewer). The sort is stable.
  return found.sort((a, b) => b.services - a.services || a.early - b.early || b.volumes - a.volumes).map(({ stem, has, adds }) => ({ stem, has, adds }));
}

/**
 * How many slices of one project keep an automatic template, and for how long one is kept unused. The cap is a
 * bound on what rlocal leaves on the platform by itself, nothing more: the platform's list has no size, each
 * template is one sandbox disk without its data volumes, and the platform already keeps a capture of every
 * sandbox's disk for seven days after its teardown. Three was too few for ordinary use (found in the counted runs:
 * four stories on four slices evicted one another, and a start took 189 to 275 s against 52 to 77 s warm).
 */
export const AUTO_TEMPLATE_SLICES = 8;
export const AUTO_TEMPLATE_DAYS = 14;

/**
 * Whether a verified bring-up saves its automatic template, and whether this checkout's record of that name is
 * dropped. Pure. The platform's listing decides, never the checkout's record (found live: a record of a template the
 * platform had since evicted kept every later start of the slice cold, after a line that promised a save).
 * `listed`: the environment's templates, undefined when they could not be read. Then a sandbox started here is saved
 * (the save job reads the listing itself and ends when the name is there), and one that was only reused, with a
 * record of the name, is left: nothing was promised.
 */
export function automaticSave(input: { automatic: string | undefined; began: Began; recorded: boolean; listed: Array<Pick<TemplateFacts, "name" | "volumeMountPaths">> | undefined }): { save: boolean; forget: boolean } {
  if (!input.automatic || (input.began.path === "automatic-template" && input.began.template === input.automatic)) return { save: false, forget: false };
  if (!input.listed) return { save: !(input.began.path === "reused" && input.recorded), forget: false };
  const there = input.listed.some(entry => entry.name === input.automatic && entry.volumeMountPaths.length === 0);
  return { save: !there, forget: input.recorded && !there };
}

/**
 * Whether a start from its own automatic template saves it again (a new date under the same name). The platform's
 * list has one date per template, the save's, and no record of use; what is evicted is the slice with the oldest
 * date. So a template that is USED is given a new date once it is at risk: when its slice is in the older half of
 * the slices kept, or its date is past half the age. A slice in use is then never the oldest of more than the cap,
 * and one nobody starts from is. Not saved again on every use: a save is a copy of the whole disk. Pure.
 */
export function touchWanted(listed: Array<Pick<TemplateFacts, "name" | "createdAt">>, slug: string, name: string, now: Date = new Date()): boolean {
  const stem = autoStem(slug);
  const sliceOf = (entry: string): string | undefined => /^([0-9a-f]{8})-[0-9a-f]{8}$/.exec(entry.slice(stem.length))?.[1];
  const mine = listed.find(entry => entry.name === name);
  if (!mine || !name.startsWith(stem) || !sliceOf(name)) return false;
  if (!(Date.parse(mine.createdAt) >= now.getTime() - (AUTO_TEMPLATE_DAYS / 2) * 24 * 3600_000)) return true;
  const slices: string[] = [];
  for (const entry of listed.filter(entry => entry.name.startsWith(stem)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const slice = sliceOf(entry.name);
    if (slice && !slices.includes(slice)) slices.push(slice);
  }
  return slices.indexOf(sliceOf(name)!) >= Math.floor(AUTO_TEMPLATE_SLICES / 2);
}

/**
 * The automatic templates of the same project that a newly saved one replaces. Pure. Kept: the new one, and the
 * latest of each other slice, for the `AUTO_TEMPLATE_SLICES - 1` slices saved most recently and no older than
 * `AUTO_TEMPLATE_DAYS`. Replaced: every other one of the new one's slice, older ones of any slice, a slice beyond
 * the cap, one past the age, and any under the earlier one-part name (no start asks for those names any more).
 * "Most recently" is by the template's date, which is its save's and, for one that is started from while at risk,
 * its last use's (`touchWanted`): the slice evicted is the one least recently used, not the one first saved.
 * Never a template a person named, nor another project's.
 */
export function supersededTemplates(listed: Array<Pick<TemplateFacts, "name" | "createdAt">>, slug: string, keep: string, now: Date = new Date()): string[] {
  const stem = autoStem(slug);
  const own = listed.filter(entry => entry.name !== keep && entry.name.startsWith(stem));
  const sliceOf = (name: string): string | undefined => /^([0-9a-f]{8})-[0-9a-f]{8}$/.exec(name.slice(stem.length))?.[1];
  const gone = own.filter(entry => /^[0-9a-f]{16}$/.test(entry.name.slice(stem.length))).map(entry => entry.name);
  const latest = new Map<string, Pick<TemplateFacts, "name" | "createdAt">>();
  for (const entry of [...own].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const slice = sliceOf(entry.name);
    if (!slice) continue;
    if (slice === sliceOf(keep) || latest.has(slice)) gone.push(entry.name);
    else latest.set(slice, entry);
  }
  const oldest = now.getTime() - AUTO_TEMPLATE_DAYS * 24 * 3600_000;
  [...latest.values()].forEach((entry, index) => {
    if (index >= AUTO_TEMPLATE_SLICES - 1 || !(Date.parse(entry.createdAt) >= oldest)) gone.push(entry.name);
  });
  return gone;
}

/**
 * Whether a bring-up with no template of exactly its build inputs starts from the latest one of its slice (decision
 * `fallback-default`): yes, since its live test passed on the api slice (run 19) and on api,web (run 22).
 * `RLOCAL_NEAREST_TEMPLATE=off` is the way out.
 */
export const nearestWanted = (env: NodeJS.ProcessEnv = process.env): boolean => env.RLOCAL_NEAREST_TEMPLATE !== "off";

/** Written LAST at a save, after the disk is synced: what the save vouches for (decision `save-vouched`). `<file>.at` beside it is the moment the disk was still: nothing vouched may be newer. */
export const WHOLE_FILE = `${WORK_DIR}/.rlocal/template-whole`;

/**
 * The manifest of ONE take of a disk (decision `one-manifest-per-take`): a save's is named by the name it is saved
 * under, which is all a start from it knows; a fork's by a token of the command that asks for the copies, which also
 * starts them. Each take's after-check reads and removes its own file only, so takes may overlap (run 30-D: a save
 * and a fork shared one file; the save's check removed the fork's manifest and had itself passed against it). A
 * teardown capture's is named by the sandbox it is of, which is what a resume from it knows (the teardown step
 * writes it, src/teardown.ts `captureManifestFile`: the same name). `WHOLE_FILE` itself is the one file every take
 * shared before: read only as the manifest of a named save or a capture made then.
 */
export const manifestFile = (kind: "save" | "fork" | "capture", token: string): string => `${WHOLE_FILE}.${kind}.${token.replace(/[^A-Za-z0-9]/g, "")}`;
/** Why a base's copies are not handed over, in the true words: a write seen, or the take's own manifest gone (which says nothing of a write). */
export const baseNotVouchedSaid = (moved: string): string =>
  moved.startsWith("the seal this take held ran out") ? `the base's disk is not vouched for: ${moved}` : moved.startsWith("the manifest of this take is not on the disk") ? `the base's disk could not be vouched for after it was copied: ${moved}. Nothing says the base was written to; nothing says it was not` : `the base was written to while its disk was copied (${moved})`;
/** A save's token: of the name it will be started from by (a save renamed on the platform by other means has none that fits). */
export const saveToken = (name: string): string => createHash("sha256").update(name).digest("hex").slice(0, 12);
/**
 * What a seal holder's `/unseal` answer means for its take (decision `holds-and-seals-apart`). The daemon counts seal
 * holders by token: `lapsed` says this holder's time ran out and it was released then, so the base may have been
 * opened under the take, which is then NEVER vouched (its copies are destroyed, its save is not kept), whatever the
 * after-check said. `stillSealed` only says another take holds the base still. Pure.
 */
export function sealEnded(answer: { status: number; reply: { ok?: boolean; reason?: string; lapsed?: boolean; stillSealed?: boolean } | null | undefined } | undefined): { ok: boolean; lapsed?: string; stillSealed: boolean } {
  const reply = answer?.reply ?? undefined;
  if (reply?.lapsed === true) return { ok: false, lapsed: `the seal this take held ran out before the take ended, so the base may have been opened under the copy (the daemon: ${(reply.reason ?? "it gave no more").slice(0, 200)})`, stillSealed: false };
  return { ok: answer?.status === 200 && reply?.ok === true, stillSealed: reply?.stillSealed === true };
}

/**
 * What becomes of a save taken under the seal once its hold of the seal has ended (decisions `holds-and-seals-apart`,
 * `named-save-never-neither`). Pure. It passed its after-check and is still under its unchecked name: not lapsed, it
 * is given its name now (an earlier save of that name moved aside first, deleted last); lapsed, it is removed by its
 * unchecked name and nothing under the name is touched, so the earlier save stands. Nothing checked: nothing to do.
 */
export function nameAfterSeal(input: { checkedAs?: string | undefined; lapsed?: string }): { name?: string; remove?: string } {
  if (!input.checkedAs) return {};
  return input.lapsed ? { remove: input.checkedAs } : { name: input.checkedAs };
}

/** What a person is told when an automatic template's disk is refused at a start. Pure. A template with no manifest of its own is said as that, with the likely cause. */
export const autoNotWholeSaid = (template: string, notWhole: string): string =>
  notWhole.startsWith("the manifest of this take is not on the disk")
    ? `the automatic template ${template} cannot be vouched for: its disk holds no manifest of its own save (it was saved by an rlocal from before each save had its own manifest, or the manifest is gone); it is deleted, this bring-up starts from nothing, and a new one is saved after it`
    : `the automatic template ${template} is not whole (${notWhole}); it is deleted, and this bring-up starts from nothing`;

/** A fork command's token: its own, new each time. */
export const forkToken = (): string => randomBytes(6).toString("hex");
/** Where an agent's home keeps its host state. */
const HOME_DIR = "/root";

/**
 * A home's host state that is vouched as files (not newer than the moment the disk was still; never hashed): the
 * login profile and its siblings, and the handover note. A path that is not there counts no files.
 */
export const HOME_FILES = [`${HOME_DIR}/.profile`, `${HOME_DIR}/.bash_profile`, `${HOME_DIR}/.bash_login`, `${WORK_DIR}/.rlocal/handover.md`];

/**
 * The live-writer class (measured on a live home during a turn that was calling save): the host server's state
 * (`.t3`: its SQLite databases in WAL mode, logs, attachments), the agent CLI's sessions and registration
 * (`.claude`, `.claude.json`, rewritten during a turn) and its caches (`.cache`: a log appended at every tool call,
 * the save call included). An agent that asks for a save is itself a turn that writes them, so they can never be
 * still: they are out of the stillness and newer-than tests entirely, synced like everything else, and named in the
 * manifest as CHECKED AT START: each by its own integrity (the databases by SQLite's check with the write-ahead log
 * present, the registration by parsing, a log's cut last line tolerated), by the daemon's settle, which says what
 * it kept and what it set aside. Nothing else under the home directory is vouched or checked: the image's own
 * files there are written by nothing of ours.
 */
export const HOME_LIVE = [`${HOME_DIR}/.t3`, `${HOME_DIR}/.claude`, `${HOME_DIR}/.claude.json`, `${HOME_DIR}/.cache`];

/** What a save vouches for. Everything else a start uses is rebuilt, emptied or reinstalled (`notVouched`). */
export interface Vouched {
  /** Trees whose every file is the one that was saved. */
  trees: string[];
  /** Data stores, vouched by having had no writer (the save is under a seal): mount paths and Docker's volume directory. */
  stores: string[];
}

/**
 * The vouched trees of a save, by kind. Pure: the rule, unit-tested. Always rlocal's own tree (with what is installed
 * beside it) and the home's profile files and handover note; Docker's images by id (in the manifest, not a tree). A named save
 * and a teardown capture also vouch for the workspace, which is the work, and for the data they carry. An automatic
 * template vouches for neither: its workspace is seeded again and its stores are emptied at the start.
 */
export function vouchedFor(slug: string, kind: "automatic" | "named" | "capture" | "fork", stores: string[] = []): Vouched {
  const own = kind !== "automatic";
  return { trees: [TOOL_DIR, ...HOME_FILES, ...(own ? [remoteProjectDir(slug)] : [])], stores: own ? stores : [] };
}

/** Where Docker keeps the volumes of stores that are on the disk itself (a cache, the bucket store). */
export const DOCKER_VOLUMES = "/var/lib/docker/volumes";

/**
 * Whether a named save may be taken, and of which stores. Pure: the rule, unit-tested. A save that carries data is
 * taken only under the daemon's seal (its stores stopped or paused); without one it is refused, never taken on trust.
 */
export function savedStores(input: { automatic: boolean; sealed: boolean; mounts: string[] }): { refuse?: string; stores: string[] } {
  if (input.automatic) return { stores: [] };
  if (input.mounts.length && !input.sealed) return { refuse: `this sandbox's data (${input.mounts.join(", ")}) can be saved only while nothing writes to it, which needs the workspace daemon's seal; this sandbox has none`, stores: [] };
  return { stores: input.sealed ? [...input.mounts, DOCKER_VOLUMES] : [] };
}

/** What a start from a save of this kind does NOT take from the disk, said in one line. */
export const notVouched = (kind: "automatic" | "named" | "capture"): string =>
  kind === "automatic" ? "the workspace is seeded again from this repository, the data stores are emptied and forked anew, the containers are made again" : "the containers are made again; rlocal's own state is settled by the ready procedure";

/** Shell functions both the save and the check use. `wf <tree or file> [find tests]`: the files vouched there, less rlocal's own state, which is nobody's work. */
const wholeLib = (file: string = WHOLE_FILE): string => [
  `M=${file}`,
  `wf() { t=$1; shift; find "$t" -xdev -type f ! -path '*/.railway/local/*' "$@" 2>/dev/null; }`,
  // One pass, stopped at the first file found: newer than the reference by content or by inode.
  `wnew() { wf "$1" \\( -newer "$2" -o -cnewer "$2" \\) -print -quit; }`,
  `wimg() { docker images -q --no-trunc 2>/dev/null | sort -u; }`,
  // The manifest's line for Docker's images, from ONE call to Docker, which also says whether Docker answers (it
  // fails when it does not): \`images <count> <sha256 of the sorted ids>\`, as three calls wrote it before.
  `wimgline() { i=$(docker images -q --no-trunc 2>/dev/null) || return 1; if [ -z "$i" ]; then echo "images 0 $(printf '' | sha256sum | cut -d' ' -f1)"; else i=$(printf '%s\\n' "$i" | sort -u); echo "images $(printf '%s\\n' "$i" | wc -l | tr -d ' ') $(printf '%s\\n' "$i" | sha256sum | cut -d' ' -f1)"; fi; }`,
  // Paths on stdin, one a line: \`hash <sha256> <path>\` for each, in the order given, from ONE sha256sum process (a
  // process a file was about 3 ms each in a guest, for 200 files and three times a fork). A file that cannot be read
  // has no line. sha256sum marks a name that holds a backslash by a leading one and doubles it: undone, so the line is the name.
  `whash() { tr '\\n' '\\0' | xargs -0 -r sha256sum 2>/dev/null | sed -e '/^\\\\/{s/^\\\\//;s/\\\\\\\\/\\\\/g;}' -e 's/^\\([0-9a-f]*\\)  /hash \\1 /'; }`,
  // The hashed files of the manifest that are not now what it says, one path a line: one hashing of them all, compared with the manifest's own lines.
  // A file with no line from the hashing (it cannot be read) differs: also when NONE could be read, which is why the
  // hashing's lines are read to their end first and the manifest second, by name, and not by which input comes first.
  `wdiff() { grep '^hash ' "$M" | cut -d' ' -f3- | whash | awk -v m="$M" 'BEGIN { while ((getline l) > 0) now[substr(l, 71)] = substr(l, 6, 64); while ((getline l < m) > 0) if (l ~ /^hash /) { p = substr(l, 71); if (now[p] != substr(l, 6, 64)) print p } }'; }`,
  // Nanoseconds now (seconds where date knows no %N), and the milliseconds since: what each step cost, printed as \`<name>_ms=\`.
  `wt() { date +%s%N | tr -d N; }`,
  `wms() { n=$(wt); if [ "\${#n}" -gt 12 ]; then echo $(( (n - $1) / 1000000 )); else echo $(( (n - $1) * 1000 )); fi; }`,
].join("\n");

/**
 * In a COPY: every manifest that is not the take's this copy came of (`$M`) is another take's, carried over because
 * it lay on the disk when the copy was taken. It is removed: never a vouch, never read again.
 */
const OTHERS_REMOVED = `for o in ${WHOLE_FILE} ${WHOLE_FILE}.at ${WHOLE_FILE}.save.* ${WHOLE_FILE}.fork.* ${WHOLE_FILE}.capture.*; do case "$o" in "$M"|"$M.at") ;; *) rm -f "$o" ;; esac; done`;

const quoted = (paths: string[]): string => paths.map(path => quote(path)).join(" ");

/**
 * Shell for a save, run last before the platform is asked for the capture (under the seal, when there is one). In
 * order: wait until the vouched trees and stores are still (a mark file is touched, a second passes, nothing is newer
 * than the mark by content or by inode: a single large file being written is seen, not only a count that moves; after
 * two minutes of movement nothing is saved, exit 47); that mark becomes `<manifest>.at`; `sync`, every filesystem, to
 * the end; the manifest (the sandbox and the kind, each tree with its file count, Docker's image ids, each store,
 * the 200 files written last with their hashes, a line that closes it); `sync` again. Prints `waited_s=` and
 * `whole_ms=` (what the syncs and the manifest cost).
 *
 * `stillS` is the length of one look for a still disk (one second; `TAKE_STILL_S` for a take under a seal). The mark
 * is touched BEFORE the look and becomes `<manifest>.at`, and the after-check refuses the take if anything vouched
 * is newer than that mark: so every write after the mark is caught there however long the look was, and the look
 * only decides whether a writer is noticed before the capture or after it. Never a wrong vouch.
 *
 * Why not a freeze held over the capture: the platform's capture freezes and thaws the guest's root itself, fails if
 * it finds it frozen, and the guest runs on while the blocks are claimed. So the disk is made whole BEFORE and proven
 * unmoved AFTER (wholeAfterShell); a save that moved is deleted.
 */
export function wholeWriteShell(sandboxId: string, kind: "automatic" | "named" | "capture" | "fork", vouched: Vouched, waitS = 120, file: string = WHOLE_FILE, stillS = 1): string {
  const all = quoted([...vouched.trees, ...vouched.stores]);
  // One look for a still disk, in seconds. Anything that is not a plain positive number of seconds is one second.
  const still = Number.isFinite(stillS) && stillS >= 0.05 && stillS <= 60 ? stillS : 1;
  return [
    wholeLib(file),
    `mkdir -p "$(dirname "$M")"; W0=$(date +%s)`,
    `while :; do touch "$M.mark"; sleep ${still}; moved=$(for t in ${all}; do wnew "$t" "$M.mark"; done | head -1); [ -z "$moved" ] && break; [ $(( $(date +%s) - W0 )) -ge ${waitS} ] && { rm -f "$M.mark"; echo "whole=moving $moved"; exit 47; }; done`,
    `mv "$M.mark" "$M.at"; echo "waited_s=$(( $(date +%s) - W0 ))"; T0=$(wt); T=$T0`,
    `sync`,
    `echo "sync_ms=$(wms $T)"; T=$(wt); exec 3>&1`,
    `{ echo "save ${sandboxId} ${kind}"`,
    // One walk of each tree serves its count and the list of its files (size, time, name): it was walked twice.
    `  : > "$M.walk"; for t in ${quoted(vouched.trees)}; do wf "$t" -printf '%s %T@ %p\\n' > "$M.w"; echo "tree $(wc -l < "$M.w" | tr -d ' ') $t"; cat "$M.w" >> "$M.walk"; done; rm -f "$M.w"`,
    `  echo "walk_ms=$(wms $T)" >&3; T=$(wt)`,
    `  wimgline`,
    `  echo "images_ms=$(wms $T)" >&3; T=$(wt)`,
    ...(vouched.stores.length ? [`  for s in ${quoted(vouched.stores)}; do echo "store $s"; done`] : []),
    ...HOME_LIVE.map(path => `  echo "checked-at-start ${path}"`),
    // Hashes only of the 200 files written last (those under 2048 KiB, as \`find -size -2048k\` counted them), as a second witness; everything is vouched by "not newer".
    `  awk '$1 <= 2096128 { sub(/^[0-9]+ /, ""); print }' "$M.walk" | sort -rn | head -200 | cut -d' ' -f2- | whash; rm -f "$M.walk"`,
    `  echo "hash_ms=$(wms $T)" >&3; T=$(wt)`,
    `} > "$M.tmp"`,
    `echo "end $(sha256sum < "$M.tmp" | cut -d' ' -f1)" >> "$M.tmp" && mv "$M.tmp" "$M" || exit 1`,
    `sync`,
    `echo "sync2_ms=$(wms $T)"`,
    `echo "whole_ms=$(wms $T0)"`,
  ].join("\n");
}

/**
 * Shell run BEFORE a seal: the trees a seal does not quiet are still (the same newer-than test against a mark, for
 * `waitS` seconds at most), or `whole=moving <file>` and exit 47. Nothing is written but the mark, which is removed.
 */
export function wholePrecheckShell(trees: string[], waitS = 10): string {
  return [
    wholeLib(),
    `mkdir -p "$(dirname "$M")"; W0=$(date +%s)`,
    `while :; do touch "$M.pre"; sleep 1; moved=$(for t in ${quoted(trees)}; do wnew "$t" "$M.pre"; done | head -1); [ -z "$moved" ] && break; [ $(( $(date +%s) - W0 )) -ge ${waitS} ] && { rm -f "$M.pre"; echo "whole=moving $moved"; exit 47; }; done`,
    `rm -f "$M.pre"`,
  ].join("\n");
}

/**
 * The check both sides share. `whole`: the manifest is there and closed; every vouched tree holds the count it held
 * and no file newer than the moment the disk was still (content or inode: an in-place rewrite and a name without its
 * contents are both seen); no store holds anything newer; the 200 hashed files are what they were. `whole_images`:
 * Docker holds the image ids that were saved (asked once Docker answers). Each prints why not, and fails.
 *
 * `whole` is the SOURCE's test (the after-check: the machine that was saved, still running). A copy is asked
 * `whole_copy`: by the time anything of ours runs in it, it has booted (Docker rewrites its volume directory, a
 * volume is mounted over a store's path), so "newer than the save" is true of the copy's own boot and says nothing of
 * the save. Nothing judged on a copy depends on the copy not having booted.
 */
const wholeTest = (file: string = WHOLE_FILE): string => [
  wholeLib(file),
  // Another take's manifest lying beside this one's place, named in a refusal so the reason given is the true one.
  `wothers() { o=$(ls ${WHOLE_FILE} ${WHOLE_FILE}.save.* ${WHOLE_FILE}.fork.* ${WHOLE_FILE}.capture.* 2>/dev/null | grep -vxF -- "$M" | grep -v '\\.at$' | sed 's|.*/||' | head -3 | tr '\\n' ' '); [ -z "$o" ] || printf '; another take is on it (%s), which vouches for nothing here' "\${o% }"; }`,
  `whole_closed() {`,
  // The true reason, by file: this take's own manifest is not there. Another take's lying beside it is said, and is no vouch.
  `  [ -s "$M" ] && [ -e "$M.at" ] || { if [ "$M" = ${WHOLE_FILE} ]; then echo "it holds no manifest of a save"; else echo "the manifest of this take is not on the disk ($(basename "$M"))$(wothers)"; fi; return 1; }`,
  `  [ "$(tail -n 1 "$M")" = "end $(head -n -1 "$M" | sha256sum | cut -d' ' -f1)" ] || { echo "the save's manifest is itself cut short"; return 1; }`,
  `}`,
  `whole_trees() {`,
  `  grep '^tree ' "$M" | while read -r _ n t; do now=$(wf "$t" | wc -l | tr -d ' '); [ "$now" = "$n" ] || { echo "$t held $n files at the save and holds $now"; exit 1; }; new=$(wnew "$t" "$M.at"); [ -z "$new" ] || { echo "$new was written after the disk was synced for the save"; exit 1; }; done || return 1`,
  `}`,
  // Every hashed file is what was saved: one hashing of them all (\`wdiff\`), the first that differs said.
  `whole_hashes() { wdiff | while IFS= read -r p; do echo "$p is not what was saved"; exit 1; done || return 1; }`,
  `whole_stores() {`,
  `  grep '^store ' "$M" | while read -r _ s; do new=$(find "$s" \\( -newer "$M.at" -o -cnewer "$M.at" \\) -print -quit 2>/dev/null); [ -z "$new" ] || { echo "the data store at $s was written after the disk was synced for the save ($new)"; exit 1; }; done || return 1`,
  `}`,
  `whole() { whole_closed && whole_trees && whole_hashes && whole_stores; }`,
  // The same question asked on a COPY, which has booted: the platform, Docker and rlocal's own daemon have already
  // written to it, so nothing here is judged by what is newer than the save. A file the copy itself wrote since (newer
  // than the save's mark, or gone from a directory that is) is the copy's own and is not judged; every hashed file the
  // copy has not touched must be what was saved. The stores are not read at all: the save vouched for them, under its
  // seal, on the source.
  `whole_copy() {`,
  `  whole_closed || return 1`,
  // Only the files that differ are looked at one by one (none, on a sound copy): each is the copy's own, or it is the refusal.
  `  wdiff | while IFS= read -r p; do`,
  `    if [ -e "$p" ]; then own=$(find "$p" -maxdepth 0 \\( -newer "$M.at" -o -cnewer "$M.at" \\) -print 2>/dev/null); else own=$(find "$(dirname "$p")" -maxdepth 0 \\( -newer "$M.at" -o -cnewer "$M.at" \\) -print 2>/dev/null); [ -e "$(dirname "$p")" ] || own=gone; fi`,
  `    [ -n "$own" ] || { echo "$p is not what was saved, and nothing wrote it since the save"; exit 1; }`,
  `  done || return 1`,
  `}`,
  `whole_images() { line=$(grep '^images ' "$M" 2>/dev/null); [ -z "$line" ] || [ "$line" = "$(wimgline)" ] || { echo "Docker's images are not the ones that were saved"; return 1; }; }`,
].join("\n");

/**
 * Shell run in the SOURCE once the platform has acknowledged the capture: nothing vouched moved between the sync and
 * the acknowledgement, and no container of a store ran (`whole=ok`); or what did (`whole=<why>`, exit 48).
 *
 * Then the manifest and its mark are REMOVED from the source, whatever the answer (decision `capture-one-take`): a
 * manifest vouches for the one take it was written for, which now holds its own copy of it. Left behind it would be
 * carried by a later teardown capture whose prepare never began, and read there as that capture's.
 */
export function wholeAfterShell(slug: string, vouched: Vouched, file: string = WHOLE_FILE): string {
  // The router is rlocal's own and holds requests through a seal; every other container of the project is workload.
  const ran = vouched.stores.length ? `ran=$(docker ps --filter status=running --filter label=com.docker.compose.project=${slug} --format '{{.Names}}' 2>/dev/null | grep -v -- '-railway-router-' | head -1); [ -z "$ran" ] || why="the container $ran was running while a disk with data was taken"\n` : "";
  // Only this take's own file is read and removed: another take's, in flight beside it, is not this check's to touch.
  // The same steps as \`whole\` and \`whole_images\`, in their order, each timed (\`<name>_ms=\`, on stderr: stdout is the verdict's alone); the first that fails is the answer.
  const steps = `[ -n "$why" ] || for s in closed trees hashes stores images; do T=$(wt); if why=$(whole_$s); then why=; echo "\${s}_ms=$(wms $T)" >&2; else echo "\${s}_ms=$(wms $T)" >&2; [ -n "$why" ] || why="the check of the disk ($s) failed without saying why"; break; fi; done`;
  return `${wholeTest(file)}\nwhy=\nT=$(wt)\n${ran}echo "ran_ms=$(wms $T)" >&2\n${steps}\nrm -f "$M" "$M.at"\n[ -z "$why" ] && echo "whole=ok" || { echo "whole=$why"; exit 48; }`;
}

/**
 * Shell run in a COPY in which nothing of ours has been started yet, when it is itself copied (the first fork of a
 * chain, once its siblings have been answered): its vouched trees against the manifest and mark it inherited from the
 * base. `whole=ok`, or `whole=<why>` and exit 48. Its stores are not asked: it has booted, and its Docker has written
 * its own directory. The manifest stays: this copy's own start checks it next.
 */
export const wholeTreesShell = (file: string = WHOLE_FILE): string => `${wholeTest(file)}\nwhy=$(whole_closed) && why=$(whole_trees) && why=$(whole_hashes) && echo "whole=ok" || { echo "whole=$why"; exit 48; }`;

/**
 * The first thing a sandbox started from a save does, before anything is sent to it: the disk is the one that was
 * saved. A disk that is not refuses with a `stale disk …` line (exit 45). `lenient`: a disk with no manifest at all
 * is let through (a save a person named before there was one is never thrown away on that ground).
 */
export const wholeCheckShell = (lenient = false, file: string = WHOLE_FILE): string =>
  [
    wholeTest(file),
    // A named save from before a take had its own file: its manifest is the one file there was, if that says it is a named save's.
    ...(lenient && file !== WHOLE_FILE ? [`[ -e "$M" ] || { case "$(head -n 1 ${WHOLE_FILE} 2>/dev/null)" in "save "*" named") M=${WHOLE_FILE} ;; esac; }`] : []),
    OTHERS_REMOVED,
    ...(lenient ? [`[ -e "$M" ] || whole_copy() { :; }`] : []),
    // Its own manifest stays under its own name: the daemon reads the kind of save from the take's own file (`savedAs`).
    `C0=$(date +%s%N); why=$(whole_copy) || { ${signal("stale disk $why")}; exit 45; }; ${signal("disk-checked $(( ($(date +%s%N) - C0) / 1000000 ))")}`,
  ].join("\n");
/** The same for Docker's images, once Docker answers (after the wait for it). */
export const wholeImagesShell = (): string => `why=$(whole_images) || { ${signal("stale disk $why")}; exit 45; }`;

/**
 * The first thing a resume from a teardown capture does. The capture is the platform's: this side only detects, and
 * no source was asked after it (decision `capture-one-take`).
 *
 *   1. The manifest must be THIS capture's: closed, and its first line `save <sandbox> capture` naming the sandbox the
 *      platform says the capture is of (the teardown step writes that line, `teardownWholeShell`). None, one cut
 *      short, a save's or a fork's left on the disk, another sandbox's, or a sandbox the platform does not name:
 *      `disk crash-image <why>`.
 *   2. The 200 hashed files the copy has not written since must be what was saved (`whole_copy`), or the same.
 *   3. Each vouched tree: a file newer than the manifest's mark (by content or by inode) was written after the
 *      prepare made the disk still, and may be a name without its contents: `disk crash-tree <tree> <file>`, for
 *      that tree. A tree the manifest does not name counts as one. If the copy's own boot wrote there it costs the
 *      remedy below, never a wrong answer.
 *
 * Nothing found: `disk whole trees=<n> hashes=<n>`. The remedies, by tree: rlocal's own tree loses its sync record
 * and what was installed beside it (both are put back by the bring-up); the workspace is put through `git fsck` and,
 * failing it, refused with `stale workspace` (exit 46): the caller rebuilds it from the exported branch and snapshot
 * ref, or says there is none; a home file is only said. A crash image has every remedy.
 */
export function captureCheckShell(slug: string, capturedFrom: string): string {
  const workspace = remoteProjectDir(slug);
  const reinstall = `rm -rf ${TOOL_DIR}/${MARKER} ${TOOL_DIR}/node_modules`;
  const first = `save ${capturedFrom} capture`;
  const tree = (path: string, remedy: string): string =>
    `new=$(if grep '^tree ' "$M" | cut -d' ' -f3- | grep -qxF -- ${quote(path)}; then wnew ${quote(path)} "$M.at"; else echo "not-vouched-by-the-manifest"; fi); [ -z "$new" ] || { crash=$((crash + 1)); ${signal(`disk crash-tree ${path} $new`)}; ${remedy}; }`;
  return [
    // The capture's own manifest, by the sandbox the platform says it is of; a capture made before a take had its own
    // file left the one file, which is then read as before (its first line must still say it is this capture's).
    wholeTest(capturedFrom ? manifestFile("capture", capturedFrom) : WHOLE_FILE),
    ...(capturedFrom ? [`[ -e "$M" ] || M=${WHOLE_FILE}`] : []),
    // A save's, a fork's or another capture's manifest that lay on the disk when the platform took it: another take's, ignored and removed.
    OTHERS_REMOVED,
    `fsck=0; crash=0`,
    // The teardown step's own record, when it is of this sandbox: it wins over whatever manifest is on the disk.
    ...(capturedFrom ? [prepareRecordShell(capturedFrom)] : []),
    capturedFrom
      ? `if { [ -z "$prep" ] || { why="$prep"; false; }; } && why=$(whole_closed) && { [ "$(head -n 1 "$M")" = ${quote(first)} ] || { why="its manifest is not this capture's: its first line is '$(head -n 1 "$M" | cut -c1-120)', and a capture of this sandbox by its teardown step says '${first}'"; false; }; } && why=$(whole_copy); then`
      : `if why="the platform does not say which sandbox this capture is of, so no manifest can be this capture's"; false; then`,
    ...vouchedFor(slug, "capture").trees.map(path => tree(path, path === TOOL_DIR ? reinstall : path === workspace ? "fsck=1" : ":")),
    `  [ "$crash" != 0 ] || ${signal(`disk whole trees=$(grep -c '^tree ' "$M") hashes=$(grep -c '^hash ' "$M")`)}`,
    `else ${signal("disk crash-image $why")}; ${reinstall}; fsck=1; fi`,
    `[ "$fsck" = 0 ] || git -C ${workspace} fsck --connectivity-only >/dev/null 2>&1 || { ${signal("stale workspace")}; exit 46; }`,
  ].join("\n");
}

/**
 * Shell: reads the teardown step's own record beside the manifest (`teardown.json`, src/teardown.ts) and sets
 * `prep` to why the capture is NOT vouched for by it, or to nothing. The rule (docs/speed/loop.md, the third slot):
 * the record wins. A record of this sandbox with a step that did not end well, or that was cut short (no
 * `finishedAt`, or fewer than its four steps): not vouched, and which step is said, whatever manifest is on the
 * disk. Four steps that ended well: nothing is set, the manifest is checked as ever, and nothing is said of a
 * failure. No record, or one that names another sandbox (a sandbox resumed from a capture carries its earlier
 * life's, and one written before the step knew its sandbox names none): nothing is set, and the manifest decides.
 * Each step is recorded as `{"step":…,"ok":…` in that order (src/teardown.ts).
 */
export function prepareRecordShell(capturedFrom: string): string {
  const order = ["snapshot", "containers", "sync", "whole"];
  return [
    `prep=; R="$(dirname "$M")/teardown.json"`,
    `if [ -f "$R" ]; then`,
    `  flat=$(tr -d ' \n\t' < "$R")`,
    `  if printf '%s' "$flat" | grep -qF -- ${quote(`"sandboxId":"${capturedFrom}"`)}; then`,
    `    bad=$(printf '%s' "$flat" | grep -o '"step":"[a-z]*","ok":false' | command head -n 1 | cut -d'"' -f4)`,
    `    good=$(printf '%s' "$flat" | grep -o '"step":"[a-z]*","ok":true' | wc -l | tr -d ' ')`,
    `    if [ -n "$bad" ]; then prep="its teardown step's own record says the $bad step did not end well, so nothing is vouched for whatever manifest is on the disk"`,
    `    elif [ "$good" -lt ${order.length} ] || ! printf '%s' "$flat" | grep -qF '"finishedAt":"'; then`,
    `      next=$(echo ${order.join(" ")} done | cut -d' ' -f$((good + 1)))`,
    `      prep="its teardown step's own record says it was cut short $([ "$next" = done ] && echo "after its last step, before it was closed" || echo "before its $next step ended"), so nothing is vouched for whatever manifest is on the disk"`,
    `    fi`,
    // Another sandbox's record, or one that names none: not this capture's word. Said once, as a mark; the manifest decides.
    `  else ${signal("prepare-record ignored")}`,
    `  fi`,
    `fi`,
  ].join("\n");
}

/** What a resume says of its capture's disk, from the check's lines (`disk …`). Pure. Says what was checked and what was not. */
export function captureDiskSaid(line: string): { whole: boolean; tree?: string; why?: string; say: string } | undefined {
  const whole = /^disk whole(?: trees=(\d+) hashes=(\d+))?$/.exec(line);
  if (whole)
    return {
      whole: true,
      say: `the capture's manifest is its own teardown step's: closed, of this sandbox, of the kind a teardown writes; no file in ${whole[1] ?? "its"} vouched trees (rlocal's own tree, the home's profile files and handover note, the workspace) is newer than the moment that step found the disk still, and the ${whole[2] ?? "last-written"} files it hashed are what it saved. Not checked: that nothing was written between that moment and the capture in a way that left no newer file; Docker's own directory (its containers' state and the engine's own files), which no manifest covers; and the data stores, which recover by themselves`,
    };
  const tree = /^disk crash-tree (\S+) (.*)$/.exec(line);
  if (tree) {
    const [, path, file] = tree as unknown as [string, string, string];
    const remedy = path === TOOL_DIR ? "rlocal's own tree is sent again and what was installed beside it is installed again" : HOME_FILES.includes(path) ? "it is used as the disk holds it" : "the workspace is kept only if git finds it whole";
    return { whole: false, tree: path, why: file, say: `this capture is a crash image for ${path} (${file === "not-vouched-by-the-manifest" ? "the capture's manifest does not vouch for it" : `${file} was written after the teardown step found the disk still`}): ${remedy}` };
  }
  const crash = /^disk crash-image (.*)$/.exec(line);
  if (crash) return { whole: false, why: crash[1]!, say: `this capture is a crash image, not a save (${crash[1]}): rlocal's own tree is sent again and what was installed beside it is installed again, the workspace is kept only if git finds it whole, the data stores recover by themselves or start fresh` };
  return undefined;
}

/** Shell for the platform's pre-teardown step to run LAST (src/teardown.ts): the same manifest a save writes, so a resume can tell a capture that was prepared from a crash image. The step has 30 s: the wait for stillness is 10 s at most. */
export const teardownWholeShell = (slug: string, sandboxId: string, stores: string[] = []): string => wholeWriteShell(sandboxId, "capture", vouchedFor(slug, "capture", stores), 10, manifestFile("capture", sandboxId));

/** What a start from a named save that is not whole says. Pure. The sandbox is destroyed (so the next bring-up starts clean); the save is a person's and is kept. */
export const notWholeSaid = (template: string, why: string, sandboxId: string, destroyed: boolean): string =>
  `Template ${template} cannot be started from: its disk is not what was saved (${why}). Nothing was started; ${destroyed ? `sandbox ${sandboxId} was destroyed, so the next \`rlocal sandbox up\` starts from nothing or from another save` : `sandbox ${sandboxId} could not be destroyed: run \`rlocal sandbox destroy\``}. The template itself is kept; save it again from a running sandbox to replace it.`;

/** The length an automatic save asks its hold for, how often it is asked again while the platform takes the disk, and after how long of that the save is given up. */
export const SAVE_HOLD_S = 60;
export const SAVE_HOLD_RENEW_MS = 20_000;
export const SAVE_HOLD_CEILING_MS = 240_000;

/**
 * What the daemon answered a hold asked again by its holder. Pure. `renewed`: the same hold, counted anew. `lost`:
 * it holds (or does not), but not as the same hold: the one this save took ended meanwhile (its time ran out), so a
 * build or an apply may have started under whatever the platform was taking. `unknown`: no answer; the next one tells.
 */
export function renewalSaid(answer: { status: number; reply?: { held?: boolean; renewed?: boolean } | null } | undefined): "renewed" | "lost" | "unknown" {
  if (!answer || answer.status !== 200 || !answer.reply) return "unknown";
  return answer.reply.held === true && answer.reply.renewed === true ? "renewed" : "lost";
}

/**
 * The platform's capture, with the hold kept for as long as it takes: the hold has a length (a client that died must
 * not leave a machine that builds nothing), and a capture has none, so the hold is asked again every `everyMs`, well
 * inside its length, from the moment the capture is asked until it is answered. Never without end: after `ceilingMs`
 * the save is given up (`ceiling`; the capture, still in flight, is the caller's to delete when it answers). `lost`:
 * a renewal found the hold was not the same hold any more, so the copy was not taken under it from end to end.
 * The clock is the caller's (`sleep`), so the rule is tested without waiting.
 */
export async function capturedUnderHold<T>(capture: () => Promise<T>, renew: () => Promise<"renewed" | "lost" | "unknown">, options: { everyMs?: number; ceilingMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ how: "taken"; taken: T; renewals: number; lost: boolean } | { how: "ceiling"; pending: Promise<T>; renewals: number; afterMs: number }> {
  const everyMs = options.everyMs ?? SAVE_HOLD_RENEW_MS;
  const ceilingMs = options.ceilingMs ?? SAVE_HOLD_CEILING_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref()));
  let ended: { taken: T } | { error: unknown } | undefined;
  const pending = capture();
  const watched = pending.then(taken => void (ended = { taken }), error => void (ended = { error }));
  let renewals = 0;
  let lost = false;
  for (let waited = 0; !ended; ) {
    await Promise.race([watched, sleep(everyMs)]);
    if (ended) break;
    waited += everyMs;
    if (waited >= ceilingMs) return { how: "ceiling", pending, renewals, afterMs: waited };
    renewals += 1;
    if ((await renew()) === "lost") lost = true;
  }
  if ("error" in ended!) throw ended.error;
  return { how: "taken", taken: ended!.taken, renewals, lost };
}

/**
 * What becomes of a copy the platform has just taken, by its after-check. Pure: the rule, unit-tested. One that passed
 * is kept and is then given its name. One whose sandbox moved while it was taken is never named: it is deleted under
 * its unchecked name, and then an automatic save is taken again while rounds remain, or given up; a save a person
 * asked for is refused, and says so.
 */
export function afterTake(input: { moved: string | undefined; automatic: boolean; round: number; rounds: number }): { keep: true } | { keep: false; then: "again" | "give-up" | "refuse" } {
  if (!input.moved) return { keep: true };
  return { keep: false, then: !input.automatic ? "refuse" : input.round < input.rounds ? "again" : "give-up" };
}

/** The name an earlier save is held under while the new one takes its place: `replaced.<when, base 36>.<name>`, 63 at most. Pure. */
export const replacedName = (name: string, now = Date.now()): string => `replaced.${now.toString(36)}.${name}`.slice(0, 63).replace(/[^A-Za-z0-9]+$/, "");

/** What `nameChecked` asks of the platform. */
export interface NamingOps {
  /** Whether a save stands under this name now, by the platform's own list (never by the words of an error). */
  exists(name: string): Promise<boolean>;
  /** Renames a save; rejects when the platform refuses. */
  rename(from: string, to: string): Promise<TemplateFacts>;
  remove(name: string): Promise<boolean>;
}

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

/**
 * Gives a save that passed its check the name that was asked for (decision `named-save-never-neither`). The earlier
 * save under that name is renamed aside FIRST, the new one is renamed to the name, and only then is the earlier one
 * deleted; a new one that cannot be renamed puts the earlier one back. So at every point a save a person can start
 * from stands under the name or under the aside name, and the error says which. The platform's calls are passed in:
 * the order is unit-tested.
 *
 * "Nothing under the name" is decided by the platform's LIST, not by the words of a refused rename (review round 19,
 * d2): raildev's Backboard answers a rename of a missing save with a NotFoundError whose message is `Sandbox
 * checkpoint not found` and whose response carries no code or type to match on (read: packages/backboard/src/
 * controllers/sandboxes/checkpoint.ts renameCheckpoint, constants/errors.ts; a delete of a missing save answers
 * false, no error). So a first save under a new name makes no rename that can be refused that way. One case is left
 * to those words, and it is harmless either way: a save that was listed and is gone by the time it is renamed
 * aside (somebody deleted it in between) reads as "nothing to replace" only on that message.
 */
export async function nameChecked(ops: NamingOps, taken: string, name: string, aside: string = replacedName(name)): Promise<{ facts: TemplateFacts; replaced: boolean; asideLeft?: string }> {
  const held = `it is held as ${taken}, which cannot be started from and is deleted at the next save`;
  // Asked first: is there an earlier save under the name at all? Not knowing is not "no": nothing is renamed on a guess.
  let replaced = await ops.exists(name).catch(error => {
    throw new Error(`The save was taken and checked, but the platform could not say whether a save named ${name} already exists (${firstLine(error)}), so nothing was renamed: an earlier save under that name, if there is one, stands as it was. The new one was not given the name; ${held}. Save again.`);
  });
  if (replaced) {
    try {
      await ops.rename(name, aside);
    } catch (error) {
      // Listed a moment ago and gone now (deleted in between): nothing to keep. Anything else: the earlier save was not moved and still stands.
      if (!/\bSandbox checkpoint not found\b/i.test(String(error))) throw new Error(`The save was taken and checked, but the earlier save named ${name} could not be moved aside for it (${firstLine(error)}), so nothing was replaced: ${name} is still the earlier save. The new one was not given the name; ${held}. Save again.`);
      replaced = false;
    }
  }
  let facts: TemplateFacts;
  try {
    facts = await ops.rename(taken, name);
  } catch (error) {
    const why = firstLine(error);
    if (!replaced) throw new Error(`The save was taken and checked, but could not be given the name ${name} (${why}); ${held}. Save again.`);
    const back = await ops.rename(aside, name).then(() => undefined, failed => firstLine(failed));
    throw new Error(
      back === undefined
        ? `The save was taken and checked, but could not be given the name ${name} (${why}). The earlier save was put back: ${name} is the earlier save, as before. The new one was not given the name; ${held}. Save again.`
        : `The save was taken and checked, but could not be given the name ${name} (${why}), and the earlier save could not be put back under it either (${back}): the earlier save is kept as ${aside} and can be started from under that name. The new one was not given the name; ${held}. Save again.`,
    );
  }
  if (!replaced) return { facts, replaced };
  // Only now does the earlier one go. One that cannot be deleted is kept under its aside name, and said.
  const gone = await ops.remove(aside).then(() => true, () => false);
  return { facts, replaced, ...(gone ? {} : { asideLeft: aside }) };
}

/**
 * The order n forks are copied in (decision `fork-copies-together`). Pure. `together`, the default: every fork is a
 * copy of the one sealed base. `chain`, only with `RLOCAL_FORKS_CHAIN=1`: the first fork is the base's one copy and
 * the others are copies of it. (`RLOCAL_FORKS_TOGETHER`, the earlier switch the other way, is no longer read.)
 */
export const forkOrder = (env: NodeJS.ProcessEnv = process.env): "together" | "chain" => (env.RLOCAL_FORKS_CHAIN === "1" ? "chain" : "together");

/** What a start from a save under its unchecked name says. Pure. */
export const uncheckedSaid = (name: string): string =>
  `${name} was taken but never checked: the save that took it ended before it had seen that the sandbox did not change while its disk was taken, so the copy could hold names without their contents. It cannot be started from, and is deleted at the next save. Save again from a running sandbox.`;

/**
 * The line printed at the moment the platform is asked for a disk (a save, or the copy a fork is), and the one printed
 * when it has answered. Pure. The tools read a client's output for these words to tell a take in progress from one
 * that never began or failed (mcp/remote.ts SAVE_ASKED): "asking the platform to <save|copy> the disk …".
 */
export const askingSaid = (what: "save" | "copy", sandboxId: string, as: string): string => `  asking the platform to ${what} the disk of sandbox ${sandboxId} as ${as}`;
export const answeredSaid = (what: "save" | "copy", then: string): string => `  the platform has answered: the disk is ${what === "save" ? "saved" : "copied"}; ${then}`;

/** Whether a refusal is the disk check's. */
export const diskNotWhole = (refused: string | undefined): string | undefined => (refused?.startsWith("stale disk ") ? refused.slice("stale disk ".length) : undefined);

/**
 * Waits for a copy's Docker engine to answer, for a minute at most. A copy is busiest just then (it had one vCPU when this was measured), and
 * `docker info` is a process started and a full report asked of an engine that is itself starting: asked four times a
 * second it was near the top of a fork's CPU while it staged. So the engine is asked once a second, with its cheapest
 * question, and only once its socket is there (a test the shell makes itself; where the platform starts the engine
 * by its socket the socket is there at once, and the first question is what starts it).
 */
export const DOCKER_WAIT = `for i in $(seq 1 240); do [ -S /var/run/docker.sock ] && break; sleep 0.25; done; for i in $(seq 1 60); do docker version --format '{{.Server.Version}}' >/dev/null 2>&1 && break; sleep 1; done`;

/** The first things the exec does in a sandbox started from a template. */
function templateChecks(restored: TemplateInside | undefined, whole = false): string[] {
  return [
    // The disk must be the template this side believes it is, before anything is sent on that belief.
    ...(restored ? [`{ grep -q ${quote(`"savedAt":"${restored.savedAt}"`)} ${TEMPLATE_FILE} 2>/dev/null || { ${signal("stale template")}; exit 43; }; }`] : []),
    // The machine was started from a disk image: its Docker engine takes a moment to answer.
    DOCKER_WAIT,
    // With the disk check's functions defined before it (`before.first`): Docker holds the images that were saved.
    ...(whole ? [wholeImagesShell()] : []),
    BOOT_STATE,
  ];
}

/**
 * What another bring-up left in the state directory of a template's disk, and what a start from that disk does with
 * each. The rule: nothing another bring-up recorded decides what this one runs. Pure: the lists, unit-tested.
 *
 * `sandboxBound` holds for every start from a disk that is not this sandbox's own (an automatic template, a named
 * save, a capture): the addresses and the frame origins are this sandbox's, so they are written into the state and
 * into the plan the daemon was last handed (`applied-up.json`) before the daemon is started, as this bring-up has
 * them. `dropped` and `stateKeys` hold for an AUTOMATIC template only, whose disk is taken for its built images and
 * nothing else: the link to an environment and its snapshot (found live: a disk whose lineage once forked a volume
 * made a later start, with none forked and no tree list, run the image the environment deployed in place of a build
 * of the code in the sandbox), the image decisions remembered about that link, the slice and its tree list, the
 * start timeout, the plan the daemon was handed, the dev commands another tree proved, the record of what was
 * verified there, the production set's files, and the feed's own record of routes and probes. A named save keeps
 * those: they are the work that was saved. KEPT on both, by design: the build records and their images (proven
 * against the tree by fingerprint, src/build.ts), the generated secrets and ports, the hold port and the feed's token.
 */
export const TEMPLATE_RECORDS = {
  sandboxBound: ["publicDomains", "frameOrigins"],
  stateKeys: ["environment", "images", "slice", "startTimeout"],
  dropped: ["applied-up.json", "environment.json", "dev.json", "feed.json", "probes.json", "changes-inputs.json", "compose.early.json", "workspace/verified.json", "beside"],
} as const;

/**
 * Shell: settles the records of a template's disk for this bring-up (`TEMPLATE_RECORDS`), before the daemon's session
 * is started and before `rlocal up` reads anything. Says `template-records dropped=<n> state=<keys>`; never fails the start
 * (a state file that cannot be read is left: the up inside writes its own).
 */
export function templateRecordsShell(slug: string, kind: "automatic" | "named", bound: { publicDomains: Record<string, string>; frameOrigins: string[] }, dir = `${remoteProjectDir(slug)}/.railway/local`): string {
  const script = [
    `const fs = require("fs"); const dir = ${JSON.stringify(dir)}; const kind = ${JSON.stringify(kind)}; const bound = ${JSON.stringify(bound)};`,
    `let dropped = 0; const keys = []; const unread = [];`,
    `if (kind === "automatic") for (const name of ${JSON.stringify(TEMPLATE_RECORDS.dropped)}) { try { if (fs.existsSync(dir + "/" + name)) { fs.rmSync(dir + "/" + name, { recursive: true, force: true }); dropped += 1; } } catch {} }`,
    `const settle = (file, at) => { try { const all = JSON.parse(fs.readFileSync(dir + "/" + file, "utf8")); const record = at ? all[at] : all; if (!record || typeof record !== "object") return;`,
    `  if (kind === "automatic" && !at) for (const key of ${JSON.stringify(TEMPLATE_RECORDS.stateKeys)}) if (key in record) { delete record[key]; keys.push(key); }`,
    `  if (Object.keys(bound.publicDomains).length) record.publicDomains = bound.publicDomains; else delete record.publicDomains;`,
    `  if (bound.frameOrigins.length) record.frameOrigins = bound.frameOrigins; else if (at) record.frameOrigins = []; else delete record.frameOrigins;`,
    `  const partial = dir + "/" + file + ".settling"; fs.writeFileSync(partial, JSON.stringify(all, null, 2) + "\\n", { mode: 0o600 }); fs.renameSync(partial, dir + "/" + file); } catch (error) { if (!error || error.code !== "ENOENT") unread.push(file); } };`,
    `settle("state.json"); if (kind === "named") settle("applied-up.json", "options");`,
    `console.log("template-records dropped=" + dropped + " state=" + (keys.join(",") || "none") + (unread.length ? " unread=" + unread.join(",") : ""));`,
  ].join(" ");
  return `r=$(node -e ${quote(script)} 2>/dev/null) && ${signal("$r")} || true`;
}

/** The warning for records of a template's disk that could not be read or written back (`unread`: their names, comma-separated). Pure. */
export function templateRecordsUnread(unread: string): string {
  const files = unread.split(",").filter(Boolean);
  return `${files.join(", ")} on the template's disk could not be read or written back, so ${files.length === 1 ? "it was" : "they were"} left as the bring-up it was saved from wrote ${files.length === 1 ? "it" : "them"}: the public addresses and what is planned here may follow that bring-up until this one writes its own; rlocal status in the sandbox says what each service runs`;
}

/**
 * Shell for a start from an AUTOMATIC template on the environment's data: every Docker volume of the project on the
 * template's disk is removed, with the containers that hold it (nothing runs yet: the hold). A data service whose
 * platform volume was not forked (a cache, the bucket store) keeps its data in such a volume, and the disk carries
 * what it held when the template was saved. A start from a template must give the data a start from nothing gives:
 * forks of the environment's volumes where asked, and empty stores everywhere else. Says how many it removed.
 */
export function templateDataShell(slug: string): string {
  return [
    `n=0; for v in $(docker volume ls -q --filter ${quote(`label=com.docker.compose.project=${slug}`)} 2>/dev/null); do`,
    `  c=$(docker ps -aq --filter "volume=$v" 2>/dev/null); if [ -n "$c" ]; then docker rm -f $c >/dev/null 2>&1; fi`,
    `  if docker volume rm "$v" >/dev/null 2>&1; then n=$((n + 1)); else ${signal("data kept=$v")}; fi`,
    `done; ${signal("data cleared=$n")}`,
  ].join("\n");
}

/**
 * Shell: the first thing done in a machine booted from a copy of a disk (src/isolation.ts, COPY_BOOT_SHELL), its
 * answer sent back as a marked line: nothing ran there before the guard, or what did was stopped.
 */
const BOOT_STATE = `printf '\\036boot %s\\n' "$(\n${COPY_BOOT_SHELL}\n)"`;

/** Where this checkout keeps what a template's disk was last synced (in the sync state, beside the sandboxes'). */
const templateSyncKey = (name: string, savedAt: string): string => `template:${name}@${savedAt}`;

/**
 * Whether an automatic template may be saved from a sandbox, given the daemon's answer to `/images` (undefined: it
 * did not answer): only when it says, of every code service, that the image it runs is built from the workspace.
 * A service on a foreign image (the one its environment deployed, one the slice names), a record that does not match,
 * a daemon that cannot say: no template, and one line that says why. Pure.
 */
export function automaticSaveRefused(answer: { known?: boolean; images?: Array<{ service: string; ok: boolean; image: string; detail: string }> } | undefined): string | undefined {
  if (!answer || answer.known !== true || !Array.isArray(answer.images)) return "it cannot be told whether each service's image is built from the code in the sandbox (the daemon there did not say)";
  const bad = answer.images.filter(row => !row.ok);
  return bad.length ? bad.map(row => row.detail).join("; ") : undefined;
}

/**
 * Saves the sandbox as the automatic template, in a process of its own (`rlocal sandbox save`, told it is this job).
 * Returns at once: nothing here is waited for, and its outcome is in `.railway/local/auto-template.log`.
 */
function saveAutomaticLater(loaded: Loaded, name: string, touch = false): void {
  try {
    const tool = join(dirname(fileURLToPath(import.meta.url)), "..");
    const log = loaded.state.path("auto-template.log");
    const fd = openSync(log, "w");
    const token = heldToken();
    const child = spawn(join(tool, "bin", "rlocal"), ["sandbox", "save", name, "--target", backend.target], {
      cwd: loaded.evaluated.root,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...process.env, NO_COLOR: "1", RLOCAL_AUTO_TEMPLATE_JOB: touch ? "touch" : "1", ...(token ? { RLOCAL_RAILDEV_TOKEN: token } : {}) },
    });
    child.unref();
    closeSync(fd);
    mark("auto-template:scheduled", { name, touch });
    out(c.dim(touch
      ? `  Saving this sandbox again as the automatic template ${name}, in the background: it was started from, so it is kept ahead of the slices nobody has used since (${AUTO_TEMPLATE_SLICES} slices are kept).`
      : `  Saving what was built here as the automatic template ${name}, in the background: the next first bring-up with the same build inputs starts from it.`));
  } catch (error) {
    out(c.dim(`  The automatic template could not be scheduled (${error instanceof Error ? error.message : String(error)}); nothing else is affected.`));
  }
}

export async function sandboxUp(loaded: Loaded, flags: SandboxFlags, rlocalArgs: string[]): Promise<number> {
  // A command that is done holds no stream to a sandbox: an open one would keep this process from ending.
  try {
    return await sandboxUpHeld(loaded, flags, rlocalArgs);
  } finally {
    disconnectAll();
  }
}

async function sandboxUpHeld(loaded: Loaded, flags: SandboxFlags, rlocalArgs: string[]): Promise<number> {
  const cwd = loaded.evaluated.root;
  let saved = readSaved(loaded);
  mark("sandbox-up:start");
  // Sandboxes of this checkout destroyed earlier and not yet seen gone: asked about beside this start, never waited for.
  void closeDestroyed(loaded).catch(() => undefined);

  if (flags.box) {
    // A fork that already exists: sync the tree into it and bring the slice up there.
    if (!saved?.id) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
    const box = pickBox(saved, flags.box);
    const args = forkUpArgs(saved, rlocalArgs);
    out(`${sym.ok} sandbox ${c.bold(box.id)} ${c.dim(`reused (${flags.box})`)}`);
    const probes = previewProbes(box, saved);
    const up = await bringUp(loaded, box, args, undefined, saved, { holdsSnapshot: box.snapshot, onOutput: probes.watch, copy: box.id !== saved.id });
    if (up.snapshot && up.snapshot !== box.snapshot && box.id !== saved.id) updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).map(fork => (fork.id === box.id ? { ...fork, snapshot: up.snapshot! } : fork)) }));
    if (up.status === 0) await reachable(box, flags.idleMinutes, probes);
    return up.status;
  }

  if (saved?.id) {
    const alive = backend.target === "raildev" && saved.environment ? await stillThere(saved.id, saved.environment) : listSandboxes(cwd, saved).some(sandbox => sandbox.id === saved!.id && sandbox.status === "RUNNING");
    mark("sandbox:alive-checked", { alive });
    if (!alive) {
      out(c.dim(`Sandbox ${saved.id} is gone; creating a new one.`));
      // On raildev the project is rlocal's own and outlives a sandbox.
      saved = saved.ledger || saved.project ? { id: "", ...(saved.project ? { project: saved.project } : {}), ...(saved.environment ? { environment: saved.environment } : {}), domains: {}, ...(saved.ledger ? { ledger: saved.ledger } : {}) } : undefined;
    }
  }

  if (flags.template && backend.target === "raildev" && !saved && !(flags.project && flags.environment)) {
    // The checkout that saved the template knows which environment holds it.
    const known = readTemplates(loaded)[flags.template.trim()];
    if (!known?.environment) throw new Error(`Template ${flags.template} was not saved from this checkout, so which environment holds it is not known here: pass --railway-project and --railway-environment.`);
    flags = { ...flags, ...(known.project ? { project: known.project } : {}), environment: known.environment };
  }

  // Refused before anything is created, on the platform or here: a checkout a sandbox cannot be seeded from. Asked
  // before the project below is made (it used to be asked after, and a refused start left a project and its ledger).
  if (seedCheckedFirst({ workspace: true, sandboxId: saved?.id, resume: flags.resume ?? process.env.RLOCAL_RESUME })) seedable(cwd);

  if (backend.target === "raildev" && !saved) {
    if (flags.project && flags.environment) {
      // An environment that already exists (it is where the volumes to fork live). Nothing but the sandbox is rlocal's there.
      saved = { id: "", project: flags.project, environment: flags.environment, domains: {} };
    } else {
      // No linked project there: make one, and record it before anything is put in it.
      const made = await createProject(loaded.plan.slug);
      saved = { id: "", project: made.project, environment: made.environment, domains: {}, ledger: made.ledger };
      out(`${sym.ok} raildev project ${c.bold(made.project)} ${c.dim(`created; ledger ${made.ledger}`)}`);
    }
    writeSaved(loaded, saved);
  }

  // Resume by name (design 5.3), when this checkout points at no sandbox: the three cases, in order; the output says which.
  const resumeName = !saved?.id ? (flags.resume ?? process.env.RLOCAL_RESUME ?? "").trim() : "";
  let resumed: Resume | undefined;
  if (resumeName) {
    const environment = saved?.environment ?? flags.environment;
    if (!environment) throw new Error(`Resuming ${resumeName} needs the environment it was in: pass --railway-project and --railway-environment.`);
    const [live, captures] = await Promise.all([liveSandboxes(environment), listCaptures(environment)]);
    const exported = gitIn(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/", "refs/rlocal/"], { allowFailure: true }).out.split("\n").filter(Boolean).map(line => ({ commit: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }));
    resumed = chooseResume(resumeName, live, withSources(captures, readTemplates(loaded)), exported);
    mark("resume:chosen", { how: resumed.how });
    if (resumed.how === "nothing") throw new Error(`Nothing named ${resumeName} can be resumed: no sandbox of that name is running in this environment, the platform holds no capture or save of one (a destroy whose work was verified as exported keeps none), and this repository holds no branch a sandbox of that name exported.${exportedNames(exported).length ? ` Exported here: ${exportedNames(exported).join(", ")}.` : " No sandbox has exported anything here."}`);
    if (resumed.how === "several") throw new Error(severalSaid(resumeName, resumed));
    if (resumed.how === "ambiguous") throw new Error(`More than one sandbox was named ${resumeName}. Say which by its id:\n${resumed.candidates.map(each => `  ${each.from}  captured ${each.capturedAt}  (${each.key})`).join("\n")}`);
    if (resumed.how === "running") {
      // Case 1: still running. This checkout's record becomes a pointer to it; everything else is the platform's and the sandbox's own.
      const facts = live.find(box => box.id === (resumed as { id: string }).id)!;
      saved = { ...(saved ?? { domains: {} }), id: facts.id, ...(facts.name ? { name: facts.name } : {}), ...(flags.project ?? saved?.project ? { project: flags.project ?? saved?.project } : {}), environment, domains: domainsOf(loaded, facts), region: facts.region, ...(facts.volumes.length ? { volumes: Object.fromEntries(facts.volumes.map(volume => [volume.mountPath.split("/").pop()!, { mountPath: volume.mountPath, source: volume.sourceVolumeInstanceId, service: volume.mountPath.split("/").pop()!, credentials: [] }])) } : {}) } as Saved;
      writeSaved(loaded, saved);
      out(`${sym.ok} resuming ${c.bold(resumed.name)} ${c.dim(`${facts.id}: it is still running. The same workspace, data and services.`)}`);
    } else if (resumed.how === "capture") {
      out(`${sym.ok} resuming ${c.bold(resumed.name)} ${c.dim(`from its ${resumed.kind === "teardown" ? "capture" : "save"} of ${resumed.capturedAt.slice(0, 16).replace("T", " ")} UTC (${resumed.key}): code, uncommitted changes and build cache as they were on its disk.`)} ${resumed.withData ? c.dim("Its data is the data saved with it.") : c.bold("Its data is gone: this is a fresh fork of the environment as it is now.")}`);
      // Whether its teardown step ended well is said once, below, from that step's own record on the disk and the
      // manifest it wrote (`captureCheckShell`): the record wins. What the platform's listing calls the step is kept
      // as a mark only; it is not said, because it can disagree with the record (it did, live: "failed" over a sound one).
      if (resumed.prepare) mark("resume:platform-prepare", { said: resumed.prepare });
    } else {
      out(`${sym.ok} resuming ${c.bold(resumed.branch)} ${c.dim(`from what it exported into this repository (refs/remotes/rlocal-${resumed.id8}/${resumed.branch} at ${resumed.commit.slice(0, 8)}${resumed.wip ? ", with its work in progress put back as uncommitted changes" : ""}): a new sandbox, everything rebuilt. Ignored files are not restored.`)} ${c.bold("Its data is gone: this is a fresh fork of the environment as it is now.")}`);
    }
  }
  const fromCapture = resumed?.how === "capture" ? resumed : undefined;
  const fromRefs = resumed?.how === "refs" ? resumed : undefined;

  const named = flags.template ? templateName(flags.template) : undefined;
  if (named && isUnchecked(named)) throw new Error(uncheckedSaid(named));
  if (named && saved?.id && saved.template !== named) {
    throw new Error(`This project already runs in sandbox ${saved.id}${saved.template ? `, started from template ${saved.template}` : ""}. A template starts a new sandbox: destroy this one first (rlocal sandbox destroy), or start from the template in another checkout.`);
  }
  if (named && !saved?.id) {
    if (backend.target !== "raildev") throw new Error("Starting from a template needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
    if (Object.keys(flags.volumes ?? {}).length) throw new Error(`Template ${named} brings the data it was saved with: each sandbox started from it gets its own fork of those volumes. --volume cannot be combined with it.`);
  }

  const wantedForks = Object.entries(flags.volumes ?? {}).filter(([, how]) => how === "fork").map(([name]) => name);
  /** The automatic template this bring-up would be saved as, and is started from when the environment holds it. */
  const automatic = backend.target === "raildev" && !named && !fromCapture && flags.autoTemplate !== false && process.env.RLOCAL_AUTO_TEMPLATE !== "off" ? autoTemplateName(loaded, rlocalArgs, wantedForks) : undefined;
  /** How this sandbox began, said in the output and written beside the project for the state feed. */
  let began: Began = { path: "reused" };
  /** The environment's templates as listed when this sandbox was started: whether the one it started from is saved again (`touchWanted`). */
  let listedAtStart: TemplateFacts[] | undefined;
  /** Shell and parts for the first exec of a sandbox started from a template. */
  let before: BringUpOptions["before"];
  let environmentFacts: Promise<EnvironmentFacts> | undefined;
  /** What the template says about itself (from this checkout's record, or read from its disk). */
  let restored: TemplateInside | undefined;
  /** A resume: what the sandbox's own state says was last applied there (read on the copy), which decides its slice. */
  let appliedThere: AppliedThere | undefined;
  /** Workspace path: the seed of a sandbox created here. */
  let seedMaking: Promise<Seed> | undefined;
  if (!saved?.id) {
    const home = saved ?? flags;
    // One published domain per public service, each on its own router port.
    const prefixes = domainPrefixes(loaded);
    const portOf = new Map(prefixes.map((prefix, index) => [prefix, FIRST_PORT + index]));
    const started = performance.now();
    let info: SandboxInfo;
    let mounted: Saved["volumes"];
    /** Started from a template, yet its volumes are fresh forks of the environment's (an automatic template: a disk taken for its built images). */
    let environmentData = false;
    let template = named;
    if (backend.target === "raildev") {
      const environment = home.environment!;
      // At once: which volumes to fork, and whether the environment holds this bring-up's automatic template.
      const [volumes, listing] = await Promise.all([
        named || fromCapture?.withData ? Promise.resolve([]) : resolveVolumes(loaded, environment, flags.volumes ?? {}),
        automatic ? listTemplates(environment).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const listed = listing ?? [];
      mark("volumes:resolved", { count: volumes.length });
      // The same-slice fallback is on unless switched off (decision fallback-default).
      const choice = chooseStart({ automatic, listed, wantsVolumes: volumes.length > 0, templateData: Boolean(flags.templateData), nearest: nearestWanted(), smaller: automatic ? smallerSlices(loaded.plan.slug, rlocalArgs, wantedForks) : [] });
      listedAtStart = listing;
      if (named) began = { path: "template", template: named };
      else if (fromCapture) began = { path: "capture", template: fromCapture.key, kind: fromCapture.kind };
      else began = choice;
      if (fromCapture) template = fromCapture.key;
      else if (choice.path === "automatic-template") template = choice.template;
      // Fresh forks of the environment's volumes need the environment's credentials for them: read while the machine boots.
      if (volumes.length && !(choice.path === "automatic-template" && choice.data === "template")) environmentFacts = readEnvironmentFor({ ...(home.project ? { project: home.project } : {}), environment, volumes: Object.fromEntries(volumes.map(volume => [volume.name, { mountPath: volume.mountPath, source: volume.volumeInstanceId, service: volume.name, credentials: [] }])) });
      // Workspace path: the platform holds the sandbox's name, and captures its disk before any teardown nobody declared safe.
      // A resumed sandbox takes the name it had (free again once the earlier one is gone).
      const naming = { name: fromCapture?.name ?? fromRefs?.branch ?? sandboxName(loaded.plan.slug), captureOnTeardown: true as const };
      const requestFor = (from: string | undefined): SandboxCreate => templateStartRequest({ ...naming, environmentId: environment, idleTimeoutMinutes: flags.idleMinutes, domains: prefixes.map(prefix => ({ prefix, port: portOf.get(prefix)! })), volumes: volumes.map(({ volumeInstanceId, mountPath }) => ({ volumeInstanceId, mountPath })) }, from ? { name: from, explicit: from === named || Boolean(fromCapture?.withData && from === fromCapture.key), templateData: Boolean(flags.templateData) } : undefined);
      const sized = toSandboxSize(flags.size);
      const size = sized ? { ...SANDBOX_SIZES[sized], region: RAILDEV_SIZE.region } : process.env.RLOCAL_SANDBOX_SIZE === "default" ? undefined : RAILDEV_SIZE;
      let asked: Box["requested"];
      const create = async (want: { cpu: number; memoryGB: number } | undefined): Promise<SandboxFacts> => {
        if (saved?.ledger) markPending(saved.ledger, true);
        let made: SandboxFacts | undefined;
        try {
          // The platform answers "Failed to create sandbox. Please try again." while one of its services restarts.
          // That is its own word that nothing was created, so asking again is safe; an error with no answer is not retried.
          for (let attempt = 1; !made; attempt += 1) {
            try {
              mark("create:request", { attempt, sized: Boolean(want), ...(want ? { cpu: want.cpu, memoryGB: want.memoryGB } : {}), from: template ? (template === named ? "template" : "automatic-template") : "nothing" });
              made = await createSandbox({ ...requestFor(template), ...(want && size ? { resources: { cpu: want.cpu, memoryGB: want.memoryGB }, region: size.region } : {}) });
              mark("create:answered", { box: made.id, status: made.status, volumes: made.volumes.length, domains: made.domains.length });
              asked = want && size ? { cpu: want.cpu, memoryGB: want.memoryGB } : undefined;
            } catch (error) {
              if (template && template !== named && /^raildev GraphQL/.test(error instanceof Error ? error.message : "") && !/please try again/i.test(String(error))) {
                // The platform's own word that it made nothing from the automatic template (gone, or it cannot be given these volumes): a cold start is always right.
                began = { path: "cold", reason: `the automatic template ${template} could not be started from (${String(error instanceof Error ? error.message : error).split("\n")[0]!.replace(/^raildev GraphQL \(\d+\): /, "")})`, ...(automatic ? { saves: automatic } : {}) };
                template = undefined;
                continue;
              }
              if (template && /checkpoint not found/i.test(String(error))) {
                const others = await listTemplates(environment).then(found => found.map(entry => entry.name)).catch(() => [] as string[]);
                throw new Error(`No template named "${template}" is saved in this environment. ${others.length ? `Saved there: ${others.join(", ")}.` : "None is saved there."} A template is made from a running sandbox with: rlocal sandbox save <name>`);
              }
              if (attempt >= 9 || !/please try again/i.test(String(error))) throw error;
              out(c.dim(`  the platform could not create a sandbox just now; trying again in 15 s (${attempt} of 8)`));
              await new Promise(resolve => setTimeout(resolve, 15_000));
            }
          }
        } finally {
          if (saved?.ledger) markPending(saved.ledger, false);
        }
        saved = { ...saved!, id: made.id, ...(made.name ? { name: made.name } : {}), ...(asked ? { requested: asked } : {}) };
        if (!asked) delete saved.requested;
        writeSaved(loaded, saved);
        // Beside the wait, not before it: the ledger's note of the VM is for a later cleanup.
        const noted = saved.ledger ? recordVm(saved.ledger, made.id) : undefined;
        const running = await waitRunning(made.id, environment, prefixes.length, 180_000);
        await noted;
        mark("vm:running", { box: made.id, volumes: running.volumes.length, domains: running.domains.length });
        return running;
      };
      let facts: SandboxFacts;
      // Workspace path: the seed is made while the platform makes the machine (the request is on its way by then).
      if (workspaceOnStart({ workspace: true, named: Boolean(named), capture: Boolean(fromCapture) }) === "seed") {
        seedMaking = new Promise<Seed>((resolve, reject) => setTimeout(() => {
          try {
            resolve(makeSeed(cwd, fromRefs ? { commit: fromRefs.commit, branch: fromRefs.branch, ...(fromRefs.wip ? { wip: fromRefs.wip } : {}) } : undefined));
          } catch (error) {
            reject(error);
          }
        }, 20));
        seedMaking.catch(() => {});
      }
      try {
        try {
          facts = await create(size);
        } catch (first) {
          // A sandbox that fails to boot while the platform redeploys a stacker says nothing about room: ask for the size once more before settling for less.
          if (!size || !/ is FAILED\.|did not reach RUNNING/.test(String(first))) throw first;
          out(c.dim(`  the sandbox did not start (${String(first instanceof Error ? first.message : first).split("\n")[0]}); asking once more`));
          if (saved?.id) await destroySandbox(saved.id, environment).catch(() => {});
          await new Promise(resolve => setTimeout(resolve, 10_000));
          facts = await create(size);
        }
      } catch (error) {
        // "Please try again" is the platform being away, not a lack of room: a smaller sandbox would not have been made either.
        if (!size || /please try again|No template named/i.test(String(error))) throw error;
        // No room for the size asked: the small size once, and no further. The platform's default is 1 vCPU, which no sandbox of ours runs on
        // (decision smallest-sandbox-is-two-vcpu); it is made only when asked for by name (RLOCAL_SANDBOX_SIZE=default, where `size` is undefined).
        const said = String(error instanceof Error ? error.message : error).split("\n")[0]!;
        const smaller = smallerAfterNoRoom(size);
        if (saved?.id) await destroySandbox(saved.id, environment).catch(() => {});
        if (!smaller) throw new Error(noRoomError([{ size, said }]), { cause: error });
        out(`${sym.warn} ${c.dim(`a ${size.cpu} vCPU / ${size.memoryGB} GB sandbox was not available (${said}); asking for ${smaller.cpu} vCPU / ${smaller.memoryGB} GB`)}`);
        try {
          facts = await create(smaller);
        } catch (second) {
          if (/please try again|No template named/i.test(String(second))) throw second;
          if (saved?.id) await destroySandbox(saved.id, environment).catch(() => {});
          throw new Error(noRoomError([{ size, said }, { size: smaller, said: String(second instanceof Error ? second.message : second) }]), { cause: second });
        }
      }
      info = facts;
      /** On the template's own copy of the data (a named template, or --template-data), not on fresh forks of the environment's. */
      const templatesData = Boolean(template) && (template === named || Boolean(fromCapture?.withData) || (began.path === "automatic-template" && began.data === "template"));
      environmentData = Boolean(template) && volumes.length > 0 && !templatesData;
      if (volumes.length && !templatesData) mounted = Object.fromEntries(volumes.map(volume => [volume.name, { mountPath: volume.mountPath, source: volume.volumeInstanceId, service: volume.name, credentials: [] }]));
      if (template) {
        const box: Box = { id: facts.id, ...(home.project ? { project: home.project } : {}), environment, domains: {} };
        // This checkout's own record of the template says what its disk holds; a template saved elsewhere is asked (one exec).
        const known = readTemplates(loaded)[template];
        const knownSync = known ? readSync(loaded)[templateSyncKey(template, known.savedAt)] : undefined;
        // A resume also asks the disk what was last applied there (beside the record's read, not after it).
        const there = fromCapture && rlocalArgs.every(arg => arg === "--no-watch") ? readAppliedThere(cwd, box, loaded.plan.slug) : undefined;
        restored = known && knownSync ? { ...known, sync: knownSync } : await readTemplateInside(cwd, box);
        mark("template:read", { box: facts.id, found: Boolean(restored), how: known && knownSync ? "record" : "exec" });
        appliedThere = await there;
        if (fromCapture) mark("resume:applied", { box: facts.id, found: Boolean(appliedThere), ...(appliedThere ? { slice: sliceArgs(appliedThere.slice).join(" ") || "the whole project" } : {}) });
        if (restored && restored.slug !== loaded.plan.slug) {
          await destroySandbox(facts.id, environment).catch(() => {});
          throw new Error(`Template ${template} holds the project "${restored.slug}", not this one ("${loaded.plan.slug}"). The sandbox made from it was destroyed again.`);
        }
        if (templatesData) {
          // The template's own data: only what the platform really mounted counts, each this sandbox's own fork of the volume the template holds.
          const paths = new Set(facts.volumes.map(volume => volume.mountPath));
          const carried = Object.entries(restored?.volumes ?? {}).filter(([, fork]) => paths.has(fork.mountPath));
          if (carried.length) mounted = Object.fromEntries(carried.map(([name, fork]) => [name, { ...fork, credentials: [] }]));
        }
        if (restored?.sync) {
          // The disk holds what was last synced into the sandbox the template was saved from: send only what differs from that.
          const sync = readSync(loaded);
          sync[info.id] = restored.sync;
          writeFileSync(syncFile(loaded), JSON.stringify(sync));
        }
        // An automatic template's disk is taken for its images, never for its data: the stores it carries are emptied before anything starts.
        // The disk is checked first (save-vouched): an automatic template strictly; a named save that has a manifest; a capture is the platform's and is read as it is.
        before = { first: fromCapture ? captureCheckShell(loaded.plan.slug, fromCapture.from) : wholeCheckShell(template === named, manifestFile("save", saveToken(template))), scripts: [...templateChecks(restored, !fromCapture), ...(template !== named && !fromCapture && !templatesData ? [templateDataShell(loaded.plan.slug)] : [])] };
      }
    } else {
      if (wantedForks.length) await resolveVolumes(loaded, "", flags.volumes ?? {});
      began = { path: "cold" };
      const created = railway(
        ["sandbox", "create", "--private-network", "--idle-timeout-minutes", String(flags.idleMinutes), ...prefixes.flatMap(prefix => ["--domain", `${prefix}:${portOf.get(prefix)}`]), "--json", ...scope(home)],
        { cwd },
      );
      if (created.status !== 0) throw new Error(`railway sandbox create failed:\n${created.stderr || created.stdout}`);
      const made = parseJson<SandboxInfo>(created.stdout);
      let running: SandboxInfo | undefined;
      for (let attempt = 0; attempt < 90 && !running; attempt += 1) {
        running = listSandboxes(cwd, home).find(sandbox => sandbox.id === made.id && sandbox.status === "RUNNING" && sandbox.domains.length >= prefixes.length);
        if (!running) await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (!running) throw new Error(`Sandbox ${made.id} did not reach RUNNING with its domains.`);
      info = running;
    }
    saved = {
      id: info.id,
      ...(saved?.name ? { name: saved.name } : {}),
      ...(home.project ? { project: home.project } : {}),
      ...(home.environment ? { environment: home.environment } : {}),
      domains: domainsOf(loaded, info),
      ...(info.region ? { region: info.region } : {}),
      createdAt: new Date().toISOString(),
      ...(saved?.ledger ? { ledger: saved.ledger } : {}),
      ...(saved?.requested ? { requested: saved.requested } : {}),
      ...(mounted ? { volumes: mounted } : {}),
      ...(template ? { template } : {}),
      ...(environmentData ? { environmentData: true as const } : {}),
    };
    writeSaved(loaded, saved);
    // The size in this line is the one asked for; what the machine itself reports is recorded when its first exec answers.
    const askedWords = askedSizeWords(saved.requested);
    out(`${sym.ok} sandbox ${c.bold(info.id)} ${c.dim(`running in ${info.region ?? "?"} after ${duration(performance.now() - started)}, ${askedWords}, ${info.domains.length} domains published`)}`);
    for (const line of beganLines(began, restored, mounted)) out(line);
    // For the state feed inside (src/state-feed.ts, ORIGIN_FILE): how this machine began, and what each volume began as.
    const origin = { kind: "rlocal.origin", start: began.path, ...(began.path === "cold" && began.reason ? { reason: began.reason } : {}), ...(template ? { template: { name: template, automatic: template !== named, data: template !== named && began.path === "automatic-template" ? began.data : "template", ...(restored ? { savedAt: restored.savedAt, from: restored.from } : {}), volumes: Object.fromEntries(Object.entries(mounted ?? {}).map(([name, fork]) => [name, { mountPath: fork.mountPath, source: fork.source }])) } } : {}) };
    before = { ...(before?.first ? { first: before.first } : {}), scripts: [...(before?.scripts ?? []), `cp "$IN/origin.json" ${WORK_DIR}/.rlocal-origin.json`], parts: [{ name: "origin.json", data: Buffer.from(JSON.stringify(origin)) }] };
  } else {
    const missing = wantedForks.filter(name => !saved!.volumes?.[name]);
    if (missing.length) throw new Error(`This sandbox was created without a fork of ${missing.join(", ")}: volumes are attached when a sandbox is created. Destroy it (rlocal sandbox destroy) and start again with the volumes you want.`);
    out(`${sym.ok} sandbox ${c.bold(saved.id)} ${c.dim(`reused, ${sizeWords(saved.size)}`)}`);
  }

  // Each stateful service on a fork reads the fork's directory in place of a new volume.
  const mounts = Object.entries(saved.volumes ?? {}).flatMap(([name, fork]) => ["--mount", `${name}=${fork.mountPath}`]);
  // Started from a template with no slice named: the slice the template was running. A resume: what was last applied
  // in that sandbox, by its own state (`resumeUpArgs`); the save's record only when the disk says nothing was applied.
  const carried = fromCapture ? resumeUpArgs(restored?.upArgs, appliedThere) : restored?.upArgs;
  if (fromCapture && appliedThere && rlocalArgs.every(arg => arg === "--no-watch")) out(c.dim(`  it comes back as it was last applied there: ${sliceArgs(appliedThere.slice).join(" ") || "the whole project"}`));
  const inner = carried && rlocalArgs.every(arg => arg === "--no-watch") ? [...carried, ...rlocalArgs] : rlocalArgs;
  const args = [...mounts, ...inner];
  saved.upArgs = args;
  if (flags.previewHeaders === "app") saved.previewHeaders = "app";
  else if (flags.previewHeaders === "dashboard") delete saved.previewHeaders;
  writeSaved(loaded, saved);

  const record = saved;
  const probes = previewProbes(record, record);
  /**
   * A start from an AUTOMATIC template on the workspace path: the disk names the sandbox it was saved from, so the
   * daemon comes up `preparing` and this side asks for the ready procedure (copy-always-preparing). The data is fresh: its
   * stores were emptied and its volumes are new forks of the environment, so what ran once on the source's data
   * (a pre-deploy's claim) has not run on this data and must run again. The workspace is seeded, not inherited.
   */
  const templateReady = began.path === "automatic-template" ? { ready: { kind: "restore" as const, data: dataAtStart({ path: "automatic-template", templateData: began.data === "template" }) } } : {};
  /** A disk that is not this sandbox's own: an automatic template, or a named save or capture started just now. */
  const templateDisk = began.path === "automatic-template" || (began.path === "template" && automaticNamed(named)) ? { templateDisk: "automatic" as const } : began.path === "template" || began.path === "capture" ? { templateDisk: "named" as const } : {};
  let up = await bringUp(loaded, record, args, undefined, record, {
    environment: environmentFacts,
    // A running sandbox that was handed the snapshot before still holds it (in memory), and its data is the data that snapshot is for.
    holdsSnapshot: began.path === "reused" ? record.snapshot : undefined,
    // On a template's own data: the snapshot that data came with, if this checkout saved the template (another checkout asks the environment).
    handedFrom: restored && !environmentFacts ? templateSyncKey(restored.name, restored.savedAt) : undefined,
    before,
    onSize: size => {
      record.size = size;
      // The platform's default size was asked for by name: the result says what was got.
      if (!record.requested) out(c.dim(`  the sandbox has ${sizeWords(size)} (the size the platform gave; none was asked for)`));
    },
    onOutput: probes.watch,
    seed: seedMaking,
    idleMinutes: flags.idleMinutes,
    // Booted from a capture or a save: a copy of that disk. Its workspace is kept as it lay, on its branch; what ran once on the old data has not run on this data.
    // A resume: the sandbox this disk was captured from is gone (a live one of that name is attached to instead), and this one carries it on.
    ...(fromCapture ? { copy: true, ready: { kind: "restore" as const, data: dataAtStart({ path: "capture", withData: fromCapture.withData }) }, ...(fromCapture.from ? { continues: fromCapture.from } : {}) } : {}),
    // Started just now from a template a person named: the same, on the template's own data. Its workspace is the work that was saved (workspaceOnStart).
    ...(!fromCapture && named && began.path === "template" ? { copy: true, ready: { kind: "restore" as const, data: dataAtStart({ path: "template" }) } } : {}),
    ...templateReady,
    ...templateDisk,
  });
  if (named && began.path === "template" && seedIfNone(up.refused)) {
    // The named template's disk holds no workspace (saved before this path, or not by rlocal): the one case the checkout's code goes in.
    out(c.dim("  the template's disk holds no workspace; sending this repository as a git bundle"));
    mark("template:no-workspace", { box: record.id });
    up = await bringUp(loaded, record, args, undefined, record, { environment: environmentFacts, handedFrom: restored && !environmentFacts ? templateSyncKey(restored.name, restored.savedAt) : undefined, ...(before ? { before: { scripts: before.scripts, ...(before.parts ? { parts: before.parts } : {}) } } : {}), onSize: size => void (record.size = size), onOutput: probes.watch, seed: Promise.resolve().then(() => makeSeed(cwd)), idleMinutes: flags.idleMinutes });
  }
  if (fromCapture && up.refused === "stale workspace") {
    // A crash image whose repository git does not find whole: the work is what was exported into this repository, if anything was.
    const exported = gitIn(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/remotes/", "refs/rlocal/"], { allowFailure: true }).out.split("\n").filter(Boolean).map(line => ({ commit: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }));
    const back = chooseResume(fromCapture.from || fromCapture.name, [], [], exported);
    const byName = back.how === "refs" ? back : chooseResume(fromCapture.name, [], [], exported);
    mark("capture:workspace", { box: record.id, fsck: false, rebuilt: byName.how === "refs" });
    if (byName.how !== "refs") throw new Error(`The capture of ${fromCapture.name} is a crash image and git does not find its repository whole; this repository holds no export of that sandbox to rebuild the workspace from. Nothing was started in sandbox ${record.id}.`);
    out(`${sym.warn} ${c.dim(`the capture's repository is not whole (git fsck); the workspace is rebuilt from what the sandbox exported here (refs/remotes/rlocal-${byName.id8}/${byName.branch} at ${byName.commit.slice(0, 8)}${byName.wip ? ", with its work in progress put back as uncommitted changes" : ""}); work that was never exported is lost`)}`);
    up = await bringUp(loaded, record, args, undefined, record, { environment: environmentFacts, onSize: size => void (record.size = size), onOutput: probes.watch, seed: Promise.resolve().then(() => makeSeed(cwd, { commit: byName.commit, branch: byName.branch, ...(byName.wip ? { wip: byName.wip } : {}) })), idleMinutes: flags.idleMinutes, ready: { kind: "restore" as const, data: dataAtStart({ path: "capture", withData: fromCapture.withData }) } });
  }
  const notWhole = diskNotWhole(up.refused);
  if (notWhole && record.template) {
    // The disk is not the one that was saved (a capture that took names without their contents): nothing was started on it.
    mark("template:not-whole", { box: record.id, template: record.template, why: notWhole, automatic: began.path === "automatic-template" });
    // Either way the sandbox is not left behind: a copy that was refused is one every later bring-up would refuse too.
    const automatic = began.path === "automatic-template";
    if (automatic) out(`${sym.warn} ${c.dim(autoNotWholeSaid(record.template, notWhole))}`);
    disconnect(targetOf(record, loaded.plan.slug));
    const destroyed = await destroySandbox(record.id, record.environment!, { discard: true }).then(() => true, () => false);
    if (automatic) {
      await deleteTemplate(record.environment!, record.template).catch(() => false);
      const { [record.template]: _gone, ...rest } = readTemplates(loaded);
      writeTemplates(loaded, rest);
    }
    forgetSync(loaded, Object.keys(readSync(loaded)).filter(key => key === record.id || (automatic && key.startsWith(`template:${record.template}@`))));
    const { id: _id, name: _name, template: _template, volumes: _volumes, domains: _domains, ...kept } = record as Saved & { template?: string };
    writeSaved(loaded, { ...kept, id: "", domains: {} } as Saved);
    if (!automatic) throw new Error(notWholeSaid(record.template, notWhole, record.id, destroyed));
    return sandboxUpHeld(loaded, flags, rlocalArgs);
  }
  if (up.refused === "stale template" && record.template) {
    // This checkout's record of the template is of an earlier save under the same name: ask the disk itself, and go again.
    restored = await readTemplateInside(cwd, record);
    mark("template:read", { box: record.id, found: Boolean(restored), how: "exec" });
    const sync = readSync(loaded);
    if (restored?.sync) sync[record.id] = restored.sync;
    else delete sync[record.id];
    writeFileSync(syncFile(loaded), JSON.stringify(sync));
    up = await bringUp(loaded, record, args, undefined, record, { environment: environmentFacts, handedFrom: restored && !environmentFacts ? templateSyncKey(restored.name, restored.savedAt) : undefined, before: { scripts: [...templateChecks(restored), ...(before?.scripts ?? []).filter(script => script.startsWith("cp "))], ...(before?.parts ? { parts: before.parts } : {}) }, onSize: size => void (record.size = size), onOutput: probes.watch, ...templateReady });
  }
  if (up.refused) throw new Error(`Sandbox ${record.id} is not what this checkout's record of template ${record.template ?? "?"} says (${up.refused}); nothing was started in it. Destroy it (rlocal sandbox destroy) and start again.`);
  // The names of the credentials taken over are part of the record (never a value).
  writeSaved(loaded, { ...(readSaved(loaded) ?? record), volumes: record.volumes, upArgs: args, ...(record.size ? { size: record.size } : {}), ...(up.snapshot ? { snapshot: up.snapshot } : {}) });
  if (up.status !== 0) return up.status;
  await reachable(record, flags.idleMinutes, probes);
  mark("preview:probed", { box: record.id });
  // Verified ready: what was built here is saved for the next first bring-up, by a process of its own that this one does not wait for.
  // The platform's listing decides (`automaticSave`), not this checkout's record: read now for a sandbox that was only
  // reused (a sandbox started here read it before it was created).
  const recorded = Boolean(automatic && readTemplates(loaded)[automatic]);
  if (automatic && began.path === "reused" && record.environment) listedAtStart = await listTemplates(record.environment).catch(() => undefined);
  const saving = automaticSave({ automatic, began, recorded, listed: listedAtStart });
  if (automatic && saving.forget) {
    // The record is of a template the platform no longer holds (evicted, or deleted elsewhere): dropped, with what was kept of its sync.
    const { [automatic]: _stale, ...rest } = readTemplates(loaded);
    writeTemplates(loaded, rest);
    forgetSync(loaded, Object.keys(readSync(loaded)).filter(key => key.startsWith(`template:${automatic}@`)));
    mark("auto-template:record-dropped", { name: automatic });
  }
  if (automatic && saving.save) saveAutomaticLater(loaded, automatic);
  // Started from its own template, which is at risk of being the one evicted: saved again, so that its date says it was used.
  else if (automatic && began.path === "automatic-template" && began.template === automatic && began.data !== "template" && touchWanted(listedAtStart ?? [], loaded.plan.slug, automatic)) saveAutomaticLater(loaded, automatic, true);
  return 0;
}

/**
 * What `rlocal up` is given inside a FORK. A fork mounts its own fork of every volume the base mounts, at the same
 * paths, so the mounts always come from the record, whatever slice the caller names: a start that named a slice and
 * so dropped them would put the database on a new empty Docker volume while everything still called it forked data.
 */
export function forkUpArgs(saved: Pick<Saved, "volumes" | "upArgs">, rlocalArgs: string[]): string[] {
  const mounts = Object.entries(saved.volumes ?? {}).flatMap(([name, fork]) => ["--mount", `${name}=${fork.mountPath}`]);
  const named = withoutMounts(rlocalArgs);
  const inner = named.some(arg => arg !== "--no-watch") ? named : [...withoutMounts(saved.upArgs ?? []), ...named.filter(arg => !(saved.upArgs ?? []).includes(arg))];
  return [...mounts, ...inner];
}

async function reachable(box: Box, idleMinutes: number, probes: PreviewProbes): Promise<void> {
  heading(backend.target === "raildev" ? "Reachable from this machine, through raildev" : "Reachable from the internet");
  out(table(Object.entries(box.domains).map(([name, domain]) => [c.bold(name), c.cyan(`https://${domain.split("@")[0]}`)])));
  for (const line of await probes.lines()) out(line);
  out();
  out(c.dim(`  rlocal sandbox exec <rlocal args>   run rlocal inside it      rlocal sandbox destroy   delete it`));
  out(c.dim(`  The sandbox is destroyed after ${idleMinutes} idle minutes.`));
}

interface PreviewProbes {
  /** Fed `rlocal up`'s output: the probes start the moment it says the slice is ready, while it finishes up. */
  watch: (text: string) => void;
  /** The lines, once every probe has answered or run out of time (all at once, 4 s each). */
  lines: () => Promise<string[]>;
}

/**
 * What each app says about frames, read from its own headers (a request the router answers without its replacement),
 * and what the sandbox serves in their place: "Preview: …; the app's own policy is …". Nothing for an app that
 * forbids nothing. Never throws; an address that does not answer in time is left out. Every address is asked at the
 * same time, and from the moment the slice is ready inside rather than after the exec has closed.
 */
function previewProbes(box: Box, saved: Pick<Saved, "previewHeaders">): PreviewProbes {
  const framing = saved.previewHeaders === "app" ? [] : dashboardOrigins(backend.target);
  const asked = new Map<string, Promise<string[]>>();
  const ask = (name: string, again = false): void => {
    const domain = box.domains[name];
    if (!domain || name === "canvas" || (asked.has(name) && !again)) return;
    const before = asked.get(name);
    asked.set(name, (async () => {
      // Asked the moment `up` says the service is healthy, which can be before the router serves this up's file:
      // an answer that is not the app's (nothing, or a 5xx) is asked for once more when the slice is ready.
      const early = before ? await before : undefined;
      if (early && !early.some(line => line.includes(PREVIEW_UNREAD))) return early;
      const line = previewLine(name, await headersOf(`https://${domain.split("@")[0]}/`), framing.length > 0);
      // An address this up did not name is of a service that is not in the slice: its 502 is the router's, and says nothing to say.
      return line.some(text => text.includes(PREVIEW_UNREAD)) && !named.has(name) ? [] : line;
    })());
  };
  /** The services whose address this up's output named (its plan lists the slice's): only those are owed a line. */
  const named = new Set<string>();
  let pending = "";
  return {
    watch: text => {
      // Line by line: a service is asked the moment `up` says it is healthy; whatever is left, when it says the slice is ready.
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        for (const [name, domain] of Object.entries(box.domains)) if (!named.has(name) && line.includes(domain.split("@")[0]!)) named.add(name);
        const healthy = /^\s*\S+\s+(\S+)\s+healthy at /.exec(line.replace(/\u001b\[[0-9;]*m/g, ""));
        if (healthy) ask(healthy[1]!);
        else if (/Ready in \d/.test(line)) for (const name of Object.keys(box.domains)) ask(name);
      }
    },
    lines: async () => {
      for (const name of Object.keys(box.domains)) ask(name, true);
      const found = (await Promise.all(Object.keys(box.domains).flatMap(name => asked.get(name) ?? []))).flat();
      mark("preview:answered", { box: box.id, count: asked.size });
      return found;
    },
  };
}

const PREVIEW_UNREAD = "could not be read just now";

/**
 * The bring-up's line for one app, from the header lines of its own answer. An app that answered and forbids nothing
 * has no line. One that did not answer as itself (no answer in time, or a 5xx standing in for it) is never left out
 * silently: its policy is not known, and the line says so and where it will be said. Pure.
 */
export function previewLine(name: string, headers: string[], framed: boolean): string[] {
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(headers.find(line => /^HTTP\//.test(line)) ?? "")?.[1] ?? 0);
  if (!status || status >= 500) return [`  ${c.dim(`Preview: ${name}'s own frame policy ${PREVIEW_UNREAD} (${status ? `its address answered ${status}` : "its address did not answer in 4 s"}); the sandbox's feed (the Preview tab reads it) says it once the app answers${framed ? ". The Railway dashboard may frame this sandbox's address either way" : ""}`)}`];
  const own = framePolicy(headers);
  if (!own) return [];
  return [framed ? `  ${c.dim(`Preview: ${name} may be framed by the Railway dashboard on this sandbox's address; the app's own policy is ${own}`)}` : `  ${c.dim(`Preview: ${name} serves its own policy, ${own}; the dashboard opens it in a tab of its own`)}`];
}

/** An app's own word on frames, from response header lines: its CSP `frame-ancestors` and its `X-Frame-Options`. Pure. */
export function framePolicy(headers: string[]): string {
  const policy = headers.filter(line => /^content-security-policy:/i.test(line)).flatMap(line => line.slice(line.indexOf(":") + 1).split(/[;,]/)).map(part => part.trim()).find(part => /^frame-ancestors(\s|$)/i.test(part));
  const options = headers.find(line => /^x-frame-options:/i.test(line))?.trim();
  return [policy, options].filter(Boolean).join(" and ");
}

/**
 * The response header lines of a GET that asks the router for the app's own headers. Empty when it does not answer in 4 s.
 * Sent as rlocal's feed is (its User-Agent): on a public address every other client that is not a browser is held by
 * the daemon while a generation is pending, and a held request has no answer within the 4 s.
 */
function headersOf(url: string): Promise<string[]> {
  return new Promise(resolve => {
    const child = spawn("curl", ["-sS", "-D", "-", "-o", "/dev/null", "--max-time", "4", "-A", PUBLIC_UNHELD.feed, "-H", `${AS_IS_HEADER}: ${AS_IS_VALUE}`, url], { stdio: ["ignore", "pipe", "ignore"] });
    let text = "";
    child.stdout.on("data", chunk => (text += chunk));
    child.on("error", () => resolve([]));
    child.on("close", () => resolve(text.split(/\r?\n/)));
  });
}

/** How one fork of a `sandbox fork` is coming along; written to `<logDir>/fork-<label>.json` for whatever follows it. */
export interface ForkProgress {
  label: string;
  /** The process making it: when it is gone and the step is not final, the fork was abandoned. */
  pid: number;
  /** queued: asked for, waiting its turn at the platform (one copy of a sandbox is taken at a time). booting: the copy exists. starting: the slice is being brought up in it. */
  step: "queued" | "booting" | "starting" | "ready" | "failed";
  id?: string;
  /** Times the platform answered "another fork is in progress; try again" before taking this one. */
  busy?: number;
  requestedAt: string;
  acceptedAt?: string;
  runningAt?: string;
  endedAt?: string;
  error?: string;
}

const forkLabel = (raw: string, max: number): string => raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max);

/** The labels a `sandbox fork` makes: the names given, or `count` numbered ones, never one that is taken. Pure. */
export function forkLabels(taken: Iterable<string>, flags: { count?: number; label?: string; labels?: string[] }): string[] {
  const used = new Set(taken);
  if (flags.labels?.length) {
    const labels = flags.labels.map(raw => forkLabel(raw, 48));
    if (labels.length > MAX_FORKS) throw new Error(`At most ${MAX_FORKS} forks are made at once; ${labels.length} were named. Fork in two rounds.`);
    const bad = flags.labels.find((_raw, index) => !labels[index]);
    if (bad !== undefined) throw new Error(`"${bad}" cannot be a fork's name: use letters, digits and dashes.`);
    const twice = labels.find((label, index) => labels.indexOf(label) !== index);
    if (twice) throw new Error(`Two forks would be named "${twice}". Give each its own name.`);
    const exists = labels.filter(label => used.has(label) || label === "base");
    if (exists.length) throw new Error(`${exists.length === 1 ? `A fork named "${exists[0]}" exists` : `Forks named ${exists.map(label => `"${label}"`).join(", ")} exist`} already. Delete ${exists.length === 1 ? "it" : "them"} first, or pick other names.`);
    return labels;
  }
  const asked = Math.round(flags.count ?? 1);
  if (asked > MAX_FORKS) throw new Error(`At most ${MAX_FORKS} forks are made at once; ${asked} were asked for. Fork in two rounds.`);
  const count = Math.max(1, asked);
  const stem = forkLabel(flags.label ?? "fork", 24) || "fork";
  const labels: string[] = [];
  for (let index = 1; labels.length < count; index += 1) {
    const label = count === 1 && flags.label && !used.has(stem) ? stem : `${stem}-${index}`;
    if (!used.has(label)) labels.push(label);
    used.add(label);
  }
  return labels;
}

/** How long one fork request keeps asking while the platform says another fork of the same sandbox is in progress. */
const FORK_WAIT_MS = 8 * 60_000;
const adopted = new Set<string>();

/**
 * Forks the project's running sandbox: each fork is a new sandbox with the
 * same disk and a copy-on-write fork of every volume the source mounts.
 *
 * All the forks are asked for at the same time. The platform takes one copy of
 * a sandbox at a time (about 2 s each) and queues the rest; a request it sends
 * back with "in progress; try again" made nothing and is sent again. Each fork
 * boots and has the slice brought up in it as soon as it exists, on its own
 * domains, without waiting for the others. With `logDir`, each fork's progress
 * is in `<logDir>/fork-<label>.json` and its bring-up in `fork-<label>.log`
 * (and `.exit`), for something that follows it. One fork failing does not stop
 * the others; the exit status says whether all came up.
 */
export async function sandboxFork(loaded: Loaded, flags: SandboxFlags): Promise<number> {
  // A command that is done holds no stream to a sandbox: an open one would keep this process from ending.
  try {
    return await sandboxForkHeld(loaded, flags);
  } finally {
    disconnectAll();
  }
}

async function sandboxForkHeld(loaded: Loaded, flags: SandboxFlags): Promise<number> {
  void closeDestroyed(loaded).catch(() => undefined);
  // This command's take of the base's disk has its own manifest (one-manifest-per-take): every fork of it carries it.
  const takeToken = forkToken();
  const forkManifest = manifestFile("fork", takeToken);
  // The same token holds the base's seal for this take (the daemon counts holders: another take's unseal never opens it under this one).
  // Its time is said, not left to the daemon's default: the seal is held by this token and the daemon's clock, never by
  // a stream (the stream may be one the MCP server lends, which outlives this command), so a command that dies leaves
  // the base sealed for at most this long.
  const sealHolder = { token: takeToken, by: "fork", forSec: FORK_SEAL_FOR_S };
  if (backend.target !== "raildev") throw new Error("Forking a sandbox with its volumes needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
  const saved = readSaved(loaded);
  if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project to fork. Create one with: rlocal sandbox up");
  const source = pickBox(saved, flags.box);
  const environment = saved.environment;
  const cwd = loaded.evaluated.root;
  const named = toSandboxSize(flags.size);
  // Size is not inherited by a fork: ask for the one named, else again for what the source was given.
  const resources = forkResources(named, source);
  // Names are taken under the record's lock, so two `sandbox fork` running at once never pick the same.
  let labels: string[] = [];
  updateSaved(loaded, now => {
    labels = forkLabels([...(now.forks ?? []).map(fork => fork.label), ...(now.forking ?? [])], flags);
    return { ...now, forking: [...(now.forking ?? []), ...labels] };
  });
  const release = (label: string) => updateSaved(loaded, now => ({ ...now, forking: (now.forking ?? []).filter(name => name !== label) }));
  if (flags.logDir) mkdirSync(flags.logDir, { recursive: true });
  const fileOf = (label: string, extension: string) => (flags.logDir ? join(flags.logDir, `fork-${label}.${extension}`) : undefined);
  const progress = new Map<string, ForkProgress>();
  const note = (label: string, patch: Partial<ForkProgress>) => {
    const next = { ...progress.get(label)!, ...patch };
    progress.set(label, next);
    const file = fileOf(label, "json");
    if (file) {
      writeFileSync(`${file}.tmp`, `${JSON.stringify(next)}\n`);
      renameSync(`${file}.tmp`, file);
    }
  };
  for (const label of labels) {
    for (const extension of ["log", "exit"]) rmSync(fileOf(label, extension) ?? "", { force: true });
    progress.set(label, { label, pid: process.pid, step: "queued", requestedAt: new Date().toISOString() });
    note(label, {});
  }
  const prefixes = domainPrefixes(loaded);
  const args = forkUpArgs(saved, []);
  const began = performance.now();
  out(`${sym.ok} asking for ${labels.length === 1 ? "1 fork" : `${labels.length} forks at once`} of ${c.bold(source.id)}${resources ? c.dim(`, each ${resources.cpu} vCPU / ${resources.memoryGB} GB`) : ""}`);
  if (saved.ledger) markPending(saved.ledger, true);

  // Workspace path (design 5.1, decision `fork-copies-together`): n forks are n copies of the ONE sealed base, asked
  // for together under one seal, with one after-check on the base once the last of them is answered.
  // The chain (the first fork is the only copy of the base, the others are copies of that fork, taken once it runs
  // and before anything is started in it) is kept behind RLOCAL_FORKS_CHAIN=1 so both orders can be measured. There
  // the first fork owes its copies what the base owes its own: `firstVouched`, below.
  const chain = forkOrder() === "chain";
  const slug = loaded.plan.slug;
  let firstRuns!: (id: string | undefined) => void;
  const firstRunning = new Promise<string | undefined>(resolve => (firstRuns = resolve));
  let siblingsLeft = Math.max(0, labels.length - 1);
  let siblingsDone!: () => void;
  const siblingsTaken = new Promise<void>(resolve => (siblingsDone = resolve));
  if (siblingsLeft === 0) siblingsDone();
  const siblingTaken = (): void => {
    siblingsLeft -= 1;
    if (siblingsLeft === 0) siblingsDone();
  };
  // The chain's second after-check: what moved in the first fork while its copies were taken, or undefined for nothing.
  let firstVouch!: (moved: string | undefined) => void;
  const firstVouched = new Promise<string | undefined>(resolve => (firstVouch = resolve));
  const baseName = source.name ?? `${slug}-${source.id.slice(0, 4)}`;
  const one = async (label: string, copyTaken: () => void): Promise<number> => {
    const isFirst = label === labels[0];
    let countedSibling = isFirst || !chain;
    const sibling = (): void => {
      if (!countedSibling) siblingTaken();
      countedSibling = true;
    };
    const log = fileOf(label, "log");
    const lines: string[] = [];
    const sink = (text: string) => {
      if (log) appendFileSync(log, text);
      else lines.push(text);
    };
    let recorded: ForkRecord | undefined;
    try {
      // The others wait for the first fork to run; if it never does, none of them is asked for.
      const from = chain && !isFirst ? await firstRunning : source.id;
      if (!from) throw new Error(`the first fork (${labels[0]}), which this one is copied from, was not made`);
      const forkName = `${baseName}-${label}`.slice(0, 63);
      const request = { name: forkName, captureOnTeardown: true as const, environmentId: environment, sourceSandboxId: from, idleTimeoutMinutes: flags.idleMinutes, domains: prefixes.map((prefix, index) => ({ prefix, port: FIRST_PORT + index })), ...(resources ? { resources } : {}) };
      let created: SandboxFacts | undefined;
      let busy = 0;
      while (!created) {
        try {
          mark("fork:request", { label, busy });
          if (busy === 0) out(c.dim(askingSaid("copy", from, `fork ${label}`)));
          created = await createSandbox(request);
          mark("fork:answered", { label, box: created.id, volumes: created.volumes.length });
          out(c.dim(answeredSaid("copy", `fork ${label} is sandbox ${created.id}`)));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const answered = /^raildev GraphQL/.test(message);
          // The platform's own word that nothing was made: the same request may be sent again.
          if (answered && FORK_BUSY.test(message) && performance.now() - began < FORK_WAIT_MS) {
            busy += 1;
            note(label, { busy });
            // The platform itself queued this request for up to a minute before refusing it: ask again at once (jittered, so twelve do not land together).
            await new Promise(resolve => setTimeout(resolve, 150 + Math.random() * 350));
            continue;
          }
          if (answered) throw error;
          // No answer at all: the platform may have made the fork anyway. One that names this source and nobody recorded is this request's.
          await new Promise(resolve => setTimeout(resolve, 5000));
          const known = new Set([...(readSaved(loaded)?.forks ?? []).map(fork => fork.id), ...adopted]);
          const stray = (await sandboxRoom(environment).catch(() => ({ live: [] }))).live.find(sandbox => sandbox.sourceSandboxId === from && !known.has(sandbox.id));
          if (!stray || adopted.has(stray.id)) throw error;
          adopted.add(stray.id);
          created = await readSandbox(stray.id, environment);
          if (!created) throw error;
        }
      }
      // The platform has answered: this fork's copy of the disk is taken.
      copyTaken();
      sibling();
      // Recorded as soon as it exists, so a destroy takes it along whatever happens next.
      const record: ForkRecord = { id: created.id, ...(created.name ? { name: created.name } : {}), label, parent: source.id, ...(from !== source.id ? { via: from } : {}), domains: {}, createdAt: new Date().toISOString(), ...(resources ? { requested: resources } : {}) };
      recorded = record;
      updateSaved(loaded, now => ({ ...now, forks: [...(now.forks ?? []), record], forking: (now.forking ?? []).filter(name => name !== label) }));
      if (saved.ledger) await recordVm(saved.ledger, created.id);
      note(label, { step: "booting", id: created.id, acceptedAt: new Date().toISOString(), ...(busy ? { busy } : {}) });
      const facts = await waitRunning(created.id, environment, prefixes.length, 300_000);
      mark("fork:running", { label, box: created.id, volumes: facts.volumes.length });
      // A copy of the base is handed over only if the base did not move while it was copied.
      const moved = from === source.id ? await baseVouched : undefined;
      if (moved) throw Object.assign(new Error(`${baseNotVouchedSaid(moved)}; this fork was destroyed, not handed over`), { notVouched: true });
      if (chain && isFirst) {
        // Running, and nothing started in it: now the others are copied from it, and only then is it brought up.
        firstRuns(created.id);
        await siblingsTaken;
        if (labels.length > 1) {
          // What the base owes its copy, this fork owes its own: its vouched trees did not move, against the mark it
          // inherited, between its boot and the last sibling's answer. The siblings are handed over only on this.
          const afterAt = performance.now();
          const after = await execIn(cwd, { ...record, project: saved.project, environment }, wholeTreesShell(forkManifest), { timeoutMs: 120_000 }).catch(error => ({ status: 1, output: String(error) }));
          const firstMoved = after.status === 0 ? undefined : (/^whole=(.*)$/m.exec(after.output)?.[1]?.trim() ?? `the check did not run (exit ${after.status})`);
          mark("fork:first-after", { box: created.id, ok: !firstMoved, execMs: Math.round(performance.now() - afterAt), ...(firstMoved ? { why: firstMoved } : {}) });
          firstVouch(firstMoved);
        }
      } else if (chain) {
        // A copy of the first fork is handed over only if that fork did not move while it was copied.
        const firstMoved = await firstVouched;
        if (firstMoved) throw Object.assign(new Error(`the first fork (${labels[0]}), which this one is a copy of, was written to while its disk was copied (${firstMoved}); this fork was destroyed, not handed over`), { notVouched: true });
      }
      record.domains = domainsOf(loaded, facts);
      record.region = facts.region;
      const box: Box = { ...record, project: saved.project, environment };
      // The fork's disk is the source's: it already holds what was last synced there, and the environment snapshot
      // the source was handed. Neither is sent or asked about on its own: the one exec below checks both where they
      // lie (the sync markers, the snapshot's hash) before it does anything, and says so if either is not as believed.
      const sync = readSync(loaded);
      if (sync[source.id]) {
        sync[record.id] = JSON.parse(JSON.stringify(sync[source.id])) as SyncState[string];
        writeFileSync(syncFile(loaded), JSON.stringify(sync));
      }
      updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).map(fork => (fork.id === record.id ? record : fork)) }));
      out(`${sym.ok} fork ${c.bold(label)} ${c.dim(`${created.id} running in ${facts.region} ${duration(performance.now() - began)} after the request${busy ? ` (the platform was busy ${busy} time${busy === 1 ? "" : "s"})` : ""}, ${facts.volumes.length} volume fork(s) carried`)}`);
      note(label, { step: "starting", runningAt: new Date().toISOString() });
      if (log) writeFileSync(log, "");
      const up = await bringUp(loaded, box, args, sink, saved, {
        // Its data is a copy of the source's data: the same snapshot, from this checkout's record of what the source was handed.
        handedFrom: source.id,
        // A machine booted from a copy of a disk: its Docker engine takes a moment to answer.
        // First of all the fork's own disk is checked against the manifest the base wrote under its seal (in the chain, a copy of the first fork too).
        before: { first: wholeCheckShell(false, forkManifest), scripts: [DOCKER_WAIT, wholeImagesShell(), BOOT_STATE] },
        // For the rlocal inside: this machine is a copy of one where this slice was up (see docs/speed/sandbox.md, "what a fork needs from `up`").
        env: { RLOCAL_COPY_OF: source.id },
        copy: true,
        // The fork's disk carries its base's records, with the base's addresses: its own are written in before its daemon starts.
        templateDisk: "named",
        idleMinutes: flags.idleMinutes,
        ready: { kind: "fork" as const, branch: workBranch(record), data: dataAtStart({ path: "fork" }) },
        onSize: size => {
          record.size = size;
          mark("fork:reachable", { label, box: created!.id, ok: true });
        },
      });
      const notWhole = diskNotWhole(up.refused);
      if (notWhole) throw Object.assign(new Error(`its disk is not the one the base vouched for (${notWhole}); this fork was destroyed, not handed over`), { notVouched: true });
      const status = up.status;
      if (up.snapshot) record.snapshot = up.snapshot;
      updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).map(fork => (fork.id === record.id ? record : fork)) }));
      mark("fork:up-end", { label, box: created.id, status });
      const exit = fileOf(label, "exit");
      if (exit) writeFileSync(exit, `${status}\n`);
      note(label, { step: status === 0 ? "ready" : "failed", endedAt: new Date().toISOString(), ...(status === 0 ? {} : { error: `rlocal up exited ${status} in the fork` }) });
      out(`${status === 0 ? sym.ok : sym.fail} fork ${c.bold(label)} ${c.dim(status === 0 ? `ready ${duration(performance.now() - began)} after the request` : `rlocal up exited ${status}`)}  ${c.cyan(Object.entries(record.domains).filter(([name]) => name !== "canvas").map(([, domain]) => `https://${domain.split("@")[0]}`)[0] ?? "")}`);
      if (status !== 0 && !log) out(lines.join("").split("\n").slice(-20).join("\n"));
      return status;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
      if ((error as { notVouched?: boolean }).notVouched && recorded) {
        // Never handed over: destroyed (nothing of anyone's is on it yet), and dropped from the record.
        const gone = recorded.id;
        mark("fork:not-vouched", { label, box: gone, why: message.slice(0, 200) });
        await destroySandbox(gone, environment, { discard: true }).catch(() => {});
        updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).filter(fork => fork.id !== gone) }));
      }
      if (chain && isFirst) {
        firstRuns(undefined);
        // Its copies, if any were taken, rest on a check that never ran (a second resolve is ignored).
        firstVouch(`the first fork (${labels[0]}) failed before it could be checked: ${message.slice(0, 160)}`);
      }
      sibling();
      if (!recorded) release(label);
      sink(`error ${message}\n`);
      const exit = fileOf(label, "exit");
      if (exit) writeFileSync(exit, "1\n");
      note(label, { step: "failed", endedAt: new Date().toISOString(), error: message });
      out(`${sym.fail} fork ${c.bold(label)} ${c.dim(recorded ? `${recorded.id}: ${message}` : `was not made: ${message}`)}`);
      return 1;
    }
  };

  // Nothing may run in a copy before the guard is in its kernel, so the source is not copied while its disk says
  // "restart these containers" (src/isolation.ts): held now, released when the last copy has been taken.
  // On the workspace path the one mechanism is the daemon's seal: under it no workload container runs (frozen in place, the default since seal-freeze-3, or stopped and removed).
  // A fork owes what a save owes (save-vouched): under the seal the base's disk is made still, synced to the end and
  // given its manifest before any copy is asked for; after the last copy of it is answered the same check runs there
  // (`baseVouched`), and each fork checks its own disk first. A fork whose disk is not vouched is destroyed, not handed over.
  const vouched = vouchedFor(slug, "fork", savedStores({ automatic: false, sealed: true, mounts: Object.values(saved.volumes ?? {}).map(mount => mount.mountPath) }).stores);
  /** This take as the base's daemon is given it: it writes the manifest as part of sealing, and answers the after-check (take-steps-in-the-daemon). */
  const takeAsked: TakeAsked = { kind: "fork", token: takeToken, stores: vouched.stores };
  let sealedSaid: SealTakeReply | undefined;
  const sealedAt = performance.now();
  const held = await connectionTo(targetOf(source, slug)).request<SealTakeReply & { ok?: boolean; reason?: string; container?: string; steps?: Array<{ step: string; ms: number }>; frozen?: unknown; fellBack?: unknown }>("/seal", { ...sealAsked(), ...sealHolder, take: takeAsked }, { timeoutMs: 11 * 60_000 }).then(
        answer => {
          mark("seal:steps", { steps: stepsSaid(answer.reply.steps), ...sealTook(answer.reply), ...(sealAsked().kind ? { asked: sealAsked().kind } : {}) });
          if (answer.status === 200 && answer.reply.ok) sealedSaid = { ...(answer.reply.take ? { take: answer.reply.take } : {}), ...(answer.reply.parts ? { parts: answer.reply.parts } : {}) };
          const parts = sealParts(answer.reply);
          if (parts) mark("seal:parts", { box: source.id, ...parts, all: JSON.stringify(answer.reply.parts) });
          return { status: answer.status === 200 && answer.reply.ok ? 0 : 1, output: answer.reply.reason ?? `the daemon answered ${answer.status}` };
        },
        error => ({ status: 1, output: (error instanceof Error ? error.message : String(error)).split("\n")[0]! }),
      );
  mark("copy:sealed", { box: source.id, ok: held.status === 0, ms: Math.round(performance.now() - sealedAt) });
  if (held.status !== 0) {
    for (const label of labels) {
      release(label);
      note(label, { step: "failed", endedAt: new Date().toISOString(), error: "the source could not be prepared for copying" });
    }
    if (saved.ledger) markPending(saved.ledger, false);
    throw new Error(`Sandbox ${source.id} could not be prepared for copying (its workspace could not be sealed), so no fork was asked for: a copy taken now would start its containers before the isolation guard. ${held.output.trim().split("\n").at(-1) ?? ""}`);
  }
  let vouch: (moved: string | undefined) => void = () => {};
  const baseVouched = new Promise<string | undefined>(resolve => (vouch = resolve));
  {
    // The daemon wrote the manifest as part of sealing: no exec. One that cannot says so (or is older and said nothing
    // of the take), and only then is the shell run through an exec as before. One that tried and failed: the seal
    // stands, this take's hold of it is lifted, and no copy is asked for.
    const byDaemon = takeSaid(sealedSaid);
    const wholeAt = performance.now();
    const whole =
      byDaemon.how === "written"
        ? { status: 0, output: "" }
        : byDaemon.how === "failed"
          ? { status: 1, output: `whole=moving ${takeNotWritten(byDaemon.reason)}` }
          : await execIn(cwd, source, wholeWriteShell(source.id, "fork", vouched, 120, forkManifest, TAKE_STILL_S), { timeoutMs: 300_000 }).catch(error => ({ status: 1, output: String(error) }));
    mark(
      "fork:whole",
      byDaemon.how === "written"
        ? { box: source.id, ok: true, by: "daemon", ms: byDaemon.wholeMs, stillMs: byDaemon.stillMs, totalMs: byDaemon.totalMs, stillLookS: byDaemon.stillLookS }
        : byDaemon.how === "failed"
          ? { box: source.id, ok: false, by: "daemon", why: byDaemon.reason.slice(0, 200) }
          : { box: source.id, ok: whole.status === 0, by: "exec", ms: Number(/^whole_ms=(\d+)$/m.exec(whole.output)?.[1] ?? -1), waitedS: Number(/^waited_s=(\d+)$/m.exec(whole.output)?.[1] ?? -1), execMs: Math.round(performance.now() - wholeAt) },
    );
    if (whole.status !== 0) {
      await connectionTo(targetOf(source, slug)).request("/unseal", { token: sealHolder.token }, { timeoutMs: 20 * 60_000 }).catch(() => undefined);
      for (const label of labels) {
        release(label);
        note(label, { step: "failed", endedAt: new Date().toISOString(), error: "the source was still being written to" });
      }
      if (saved.ledger) markPending(saved.ledger, false);
      throw new Error(
        byDaemon.how === "failed"
          ? `Sandbox ${source.id} could not be copied: ${takeNotWritten(byDaemon.reason)}, so no fork was asked for: a copy taken now could hold names without their contents. Fork again when what is writing there has finished.`
          : `Sandbox ${source.id} was still being written to after two minutes under its seal (${/^whole=moving (.*)$/m.exec(whole.output)?.[1]?.trim() ?? `exit ${whole.status}`}), so no fork was asked for: a copy taken now could hold names without their contents. Fork again when what is writing there has finished.`,
      );
    }
  }
  // Instrumentation only (with marks on): what the base is while its copies are taken. Its lock by /state, and its
  // daemon's process by the record on its disk; read once the seal has answered and again when the last copy has
  // been answered, so a run can show the base was sealed, by one daemon, throughout.
  const baseNow = async (when: string): Promise<void> => {
    if (!timingFile()) return;
    const [state, record] = await Promise.all([
      connectionTo(targetOf(source, slug)).request<{ lock?: string }>("/state", {}, { timeoutMs: 30_000 }).then(answer => answer.reply.lock ?? `status ${answer.status}`, () => "unreachable"),
      execOnce({ sandboxId: source.id, environmentId: environment }, `sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' ${remoteProjectDir(slug)}/.railway/local/apply-server.json; cut -d' ' -f1 /proc/loadavg; ${STEAL_SHELL}`, { timeoutSec: 30 }).then(ran => ran.output.trim().split("\n"), () => []),
    ]);
    mark("copy:base", { when, lock: state, daemon: Number(record[0] ?? 0), load: Number(record[1] ?? -1), stealPct: Number(record[2] ?? -1), cpuWaitPct: Number(record[3] ?? -1) });
  };
  void baseNow("sealed");
  let copies = labels.length;
  let released: Promise<unknown> | undefined;
  const copied = (): void => {
    copies -= 1;
    if (copies !== 0) return;
    // The last copy of the base is answered (in the chain: the one copy): after its check, its services come back.
    // The instrument's read of the base (an exec, with marks on only) runs beside the check, not before it: the
    // forks wait for the check, never for the instrument. Its ask of the lock goes out first, ahead of the check's.
    const looked = baseNow("copied").catch(() => undefined);
    released = Promise.resolve()
      .then(async () => {
        // Before the seal is lifted: nothing vouched moved while the copies were taken, and no workload container ran.
        // Asked of the base's daemon over the connection already held; the shell through an exec only when it cannot be asked.
        const checked = await takeAfter(connectionTo(targetOf(source, slug)), takeAsked, async () => {
          const after = await execIn(cwd, source, wholeAfterShell(slug, vouched, forkManifest), { timeoutMs: 120_000 }).catch(error => ({ status: 1, output: String(error) }));
          return after.status === 0 ? undefined : (/^whole=(.*)$/m.exec(after.output)?.[1]?.trim() ?? `the check did not run (exit ${after.status})`);
        });
        mark("fork:after", { box: source.id, ok: !checked.moved, by: checked.how, execMs: checked.ms, ...(checked.fellBack ? { fellBack: checked.fellBack } : {}), ...(checked.moved ? { why: checked.moved } : {}) });
        return checked.moved;
      })
      .then(async moved => {
        // The copies are vouched only once this take's hold of the seal has ended well: a holder whose time ran out was
        // released then, and the base may have been opened under the copies whatever the after-check found.
        const answer = await connectionTo(targetOf(source, slug)).request<{ ok?: boolean; reason?: string; lapsed?: boolean; stillSealed?: boolean; started?: { ok?: boolean; pending?: boolean }; changedWhileSealed?: string[] }>("/unseal", { token: sealHolder.token }, { timeoutMs: 20 * 60_000 }).catch(() => undefined);
        const ended = sealEnded(answer);
        vouch(moved ?? ended.lapsed);
        if (!answer) return void mark("copy:unsealed", { box: source.id, ok: false });
        // Open at once; its services start behind the reply (`started.pending`), as after a build: not a failure.
        mark("copy:unsealed", { box: source.id, ok: ended.ok, pending: answer.reply.started?.pending === true, ...(ended.stillSealed ? { stillSealed: true } : {}), ...(ended.lapsed ? { lapsed: true } : {}), ...(ended.ok ? {} : { status: answer.status, reason: (answer.reply.reason ?? "").slice(0, 120) }), sealedMs: Math.round(performance.now() - sealedAt) });
        if (ended.stillSealed) out(c.dim("  the base stays sealed: another take of it is still being made, and its services come back when that one ends"));
        else if (!ended.ok) out(`${sym.warn} ${c.dim(`the base's workspace did not say it is open again after the copy (${answer.reply.reason ?? `the daemon answered ${answer.status}`}); rlocal sandbox exec status shows it`)}`);
        if (answer.reply.changedWhileSealed?.length) out(`${sym.warn} ${c.dim(`files changed in the base while it was sealed for the fork (written straight to its disk): ${answer.reply.changedWhileSealed.join(", ")}`)}`);
      })
      .catch(() => (vouch("the base's check did not run"), void mark("copy:unsealed", { box: source.id, ok: false })))
      .then(() => looked);
  };
  // In the chain only the first fork is a copy of the base.
  if (chain) copies = 1;

  let results: number[];
  try {
    results = await Promise.all(labels.map(async label => {
      let counted = chain && label !== labels[0];
      const once = (): void => {
        if (!counted) copied();
        counted = true;
      };
      try {
        return await one(label, once);
      } finally {
        once();
      }
    }));
    await released;
  } finally {
    if (saved.ledger) markPending(saved.ledger, false);
  }
  const up = results.filter(status => status === 0).length;
  out(c.dim(`  ${up} of ${labels.length} fork${labels.length === 1 ? "" : "s"} ready ${duration(performance.now() - began)} after the request`));
  return up === labels.length ? 0 : 1;
}

// ---- templates ---------------------------------------------------------------------

/** The template's own description of itself, on its disk: the record, and what was last synced there. */
type TemplateInside = TemplateRecord & { sync?: SyncState[string] };


const TEMPLATE_FILE = `${WORK_DIR}/.rlocal-template.json`;
const templatesFile = (loaded: Loaded): string => loaded.state.path(savedName().replace(/^sandbox/, "templates"));

/** Templates this checkout saved, by name (`<root>/.railway/local/templates.raildev.json`). */
export function readTemplates(loaded: Loaded): Record<string, TemplateRecord> {
  return readTemplateRecords(loaded.state.dir);
}

export function readTemplateRecords(stateDir: string, target: Target = backend.target): Record<string, TemplateRecord> {
  try {
    return JSON.parse(readFileSync(join(stateDir, savedName(target).replace(/^sandbox/, "templates")), "utf8")) as Record<string, TemplateRecord>;
  } catch {
    return {};
  }
}

function writeTemplates(loaded: Loaded, records: Record<string, TemplateRecord>): void {
  if (Object.keys(records).length) writeFileSync(templatesFile(loaded), `${JSON.stringify(records, null, 2)}\n`);
  else rmSync(templatesFile(loaded), { force: true });
}

/** What a sandbox's own state says was last applied there: whether anything was, and the slice it was given (none: the whole project). */
export interface AppliedThere {
  applied: boolean;
  slice?: Slice;
}

/**
 * Shell: one line, what the project's own state on this disk says was last applied (`.railway/local/state.json`,
 * src/state.ts: `applied` is set by an `up`, `slice` is the slice given to the last one and is absent for the whole
 * project). Only those two are printed: the file also holds generated secrets, which never leave the sandbox.
 * `applied none` when there is no state, or it cannot be read.
 */
export const appliedThereShell = (slug: string): string =>
  `node -e ${quote(`try { const s = JSON.parse(require("fs").readFileSync(${JSON.stringify(`${remoteProjectDir(slug)}/.railway/local/state.json`)}, "utf8")); console.log("applied " + JSON.stringify({ applied: Boolean(s.applied && Object.keys(s.applied).length), ...(s.slice ? { slice: { only: s.slice.only, without: s.slice.without, images: s.slice.images, tree: s.slice.tree, attach: s.slice.attach } } : {}) })); } catch { console.log("applied none"); }`)} 2>/dev/null || echo "applied none"`;

/** Reads `appliedThereShell`'s line. Pure. Undefined when the sandbox said nothing was applied, or nothing readable. */
export function appliedThereOf(output: string): AppliedThere | undefined {
  const line = /^applied (\{.*\})$/m.exec(output)?.[1];
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line) as AppliedThere;
    return parsed.applied === true ? { applied: true, ...(parsed.slice && typeof parsed.slice === "object" ? { slice: parsed.slice } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** A slice as the arguments of `rlocal up` that give it (the mounts are the sandbox's own forks and are given apart). Pure. */
export function sliceArgs(slice: Slice | undefined): string[] {
  const list = (flag: string, names: string[] | undefined): string[] => (names?.length ? [flag, names.join(",")] : []);
  return [...list("--only", slice?.only), ...list("--without", slice?.without), ...list("--attach-private-network", slice?.attach), ...Object.entries(slice?.images ?? {}).flatMap(([name, image]) => ["--image", `${name}=${image}`]), ...list("--tree", slice?.tree)];
}

/** Arguments of `rlocal up` with everything that names a slice taken out (`--only`, `--without`, `--attach-private-network`, `--image`, `--tree`, `--all`; the mounts as `withoutMounts`). Pure. */
export function withoutSlice(args: string[]): string[] {
  const flags = ["--only", "--without", "--attach-private-network", "--image", "--tree", "--mount"];
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (flags.includes(arg)) index += 1;
    else if (arg !== "--all" && !flags.some(flag => arg.startsWith(`${flag}=`))) kept.push(arg);
  }
  return kept;
}

/**
 * The arguments a resume with no slice named brings a sandbox back with (decided: a resume brings back what was
 * last applied). The sandbox's own state says what that was: its slice replaces the one in the save's record,
 * which is written at a save only and is older than any apply since; the record's other arguments are kept. A
 * directory given with `--tree name=dir` is kept from the record for a name still in the slice. With no state on
 * the disk (nothing was applied there), the record as it is; with neither, nothing. Pure.
 */
export function resumeUpArgs(recordArgs: string[] | undefined, there: AppliedThere | undefined): string[] | undefined {
  if (!there) return recordArgs;
  const dirs = new Map<string, string>();
  const args = recordArgs ?? [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index] === "--tree" ? args[index + 1] : args[index]!.startsWith("--tree=") ? args[index]!.slice(7) : undefined;
    for (const item of (value ?? "").split(",").filter(Boolean)) if (item.includes("=")) dirs.set(item.slice(0, item.indexOf("=")), item);
  }
  const slice = there.slice ? { ...there.slice, ...(there.slice.tree ? { tree: there.slice.tree.map(name => dirs.get(name) ?? name) } : {}) } : undefined;
  return [...withoutSlice(args), ...sliceArgs(slice)];
}

async function readAppliedThere(cwd: string, box: Box, slug: string): Promise<AppliedThere | undefined> {
  const got = await execIn(cwd, box, appliedThereShell(slug), { timeoutMs: 120_000 }).catch(() => ({ status: 1, output: "" }));
  return appliedThereOf(got.output);
}

async function readTemplateInside(cwd: string, box: Box): Promise<TemplateInside | undefined> {
  const got = await execIn(cwd, box, `cat ${TEMPLATE_FILE} 2>/dev/null`, { timeoutMs: 120_000 });
  const start = got.output.indexOf("{");
  if (got.status !== 0 || start === -1) return undefined;
  try {
    const parsed = JSON.parse(got.output.slice(start)) as TemplateInside;
    return typeof parsed.name === "string" && typeof parsed.slug === "string" && Array.isArray(parsed.upArgs) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** `--mount name=path` pairs taken out: a sandbox started from a template derives them from what it really mounts. */
export function withoutMounts(args: string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--mount") index += 1;
    else if (!args[index]!.startsWith("--mount=")) kept.push(args[index]!);
  }
  return kept;
}

/** A template in a line of words: what was running, on what data. */
export function describeTemplate(record: Pick<TemplateRecord, "upArgs" | "volumes">): string {
  const only = record.upArgs.flatMap((arg, index) => (arg === "--only" ? [record.upArgs[index + 1] ?? ""] : arg.startsWith("--only=") ? [arg.slice(7)] : [])).join(",");
  const data = Object.keys(record.volumes ?? {});
  return `${only ? `slice ${only.split(",").filter(Boolean).join(", ")}` : "the whole project"}${data.length ? `, with its own copy of the data of ${data.join(", ")}` : ", no data volumes"}`;
}

/**
 * Takes a copy of a workspace's disk under the daemon's seal (design 4.4): the work in progress is committed, no git
 * process runs, the workload is frozen (or stopped: the daemon's answer says which), the disk is synced; then `take`; then the seal is lifted, whatever `take`
 * did. A seal that is refused takes nothing and says why. A save uses it because the repository on the saved disk
 * IS the work that a later resume returns to: a copy caught mid-snapshot can hold a ref without its object.
 */
/** One look for a still disk under a seal, freeze or stop, in seconds (decision take-steps-in-the-daemon): see `wholeWriteShell`. */
export const TAKE_STILL_S = 0.2;

/** A sealing take as `/seal` and `/take-check` are given it: `token` is exactly what `manifestFile` is passed, `stores` what the take vouches for. */
export interface TakeAsked {
  kind: "fork" | "named";
  token: string;
  stores: string[];
}

/** What the daemon says of a take's manifest in its `/seal` answer, and the seal's parts in ms. */
export interface SealTakeReply {
  take?: { ok?: boolean; file?: string; firstLine?: string; reason?: string; totalMs?: number; stillMs?: number; wholeMs?: number; stillLookS?: number };
  parts?: { freeze?: { list?: number; pauseApps?: number; durable?: number; pauseStores?: number }; take?: { stillMs?: number; wholeMs?: number; totalMs?: number } };
}

/** The daemon's words when it cannot write a take's manifest itself: the one answer after which the shell is run through `sandbox exec` as before. */
export const TAKE_NOT_DAEMONS = "this daemon cannot write a take's manifest: run the shell as before";

/**
 * What a `/seal` answer says of the take's manifest. Pure. `written`: the daemon wrote it. `shell`: this daemon
 * cannot (it says so in `TAKE_NOT_DAEMONS`, or it is older and answered with no `take` at all), so the client runs
 * its shell as before. `failed`: the daemon tried and the manifest is not there; the seal still stands, the asker
 * lifts its own hold and fails with the shell's reason.
 */
export function takeSaid(reply: SealTakeReply | null | undefined): { how: "written"; wholeMs: number; stillMs: number; totalMs: number; stillLookS: number } | { how: "shell" } | { how: "failed"; reason: string } {
  const take = reply?.take;
  if (!take || (take.ok !== true && take.reason === TAKE_NOT_DAEMONS)) return { how: "shell" };
  if (take.ok !== true) return { how: "failed", reason: take.reason || "the daemon did not say why" };
  return { how: "written", wholeMs: Number(take.wholeMs ?? -1), stillMs: Number(take.stillMs ?? -1), totalMs: Number(take.totalMs ?? -1), stillLookS: Number(take.stillLookS ?? -1) };
}

/** The seal's parts as one mark's fields, in ms, for whoever splits the seal's time. Pure. Nothing when the daemon gave none. */
export function sealParts(reply: SealTakeReply | null | undefined): { freezeMs?: number; durableMs?: number; stillMs?: number; wholeMs?: number } | undefined {
  const parts = reply?.parts;
  if (!parts || (!parts.freeze && !parts.take)) return undefined;
  const n = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);
  return {
    ...(parts.freeze ? { freezeMs: n(parts.freeze.list) + n(parts.freeze.pauseApps) + n(parts.freeze.pauseStores), durableMs: n(parts.freeze.durable) } : {}),
    ...(parts.take ? { stillMs: n(parts.take.stillMs), wholeMs: n(parts.take.wholeMs) } : {}),
  };
}

/** Why a take whose manifest the daemon could not write is refused, in the words a person reads. Pure. */
export const takeNotWritten = (reason: string): string => (/^the disk was still being written/.test(reason) ? `it was still being written to under its seal (${/\((.*)\)\s*$/.exec(reason)?.[1] ?? reason})` : `the manifest of this take could not be written under its seal (${reason})`);

type TakeChannel = { request<R>(route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<{ status: number; reply: R }> };

/**
 * The source's after-check of a sealing take, asked of its daemon (`POST /take-check`): the same shell, verdict and
 * words as through `sandbox exec`, with no new exec process. `moved` is undefined when nothing moved. `how` is
 * `exec` when the daemon could not be asked (it answered `error`, another status, or not at all): only then is
 * `byExec` run. The daemon removes the take's file whatever it answers; had it checked and its answer been lost,
 * the exec finds no manifest and refuses, so a lost answer is never a vouch.
 */
export async function takeAfter(channel: TakeChannel, take: TakeAsked, byExec: () => Promise<string | undefined>): Promise<{ moved: string | undefined; how: "daemon" | "exec"; ms: number; fellBack?: string }> {
  const began = performance.now();
  const answer = await channel.request<{ ok?: boolean; said?: string; why?: string; ms?: number; error?: string }>("/take-check", { ...take }, { timeoutMs: 150_000 }).then(
    got => got,
    error => ({ status: 0, reply: { error: (error instanceof Error ? error.message : String(error)).split("\n")[0]! } }),
  );
  const reply = answer.reply ?? {};
  if (answer.status !== 200 || typeof reply.error === "string" || (reply.ok !== true && typeof reply.said !== "string")) {
    const moved = await byExec();
    return { moved, how: "exec", ms: Math.round(performance.now() - began), fellBack: (reply.error ?? `the daemon answered ${answer.status}`).slice(0, 160) };
  }
  // Vouched only by the shell's own `whole=ok`; anything else is what moved, in the shell's words.
  const moved = reply.ok === true && reply.said === "whole=ok" ? undefined : (reply.why ?? (reply.said ?? "").replace(/^whole=/, "")) || "the check gave no verdict";
  return { moved, how: "daemon", ms: Math.round(performance.now() - began) };
}

/** How long a named save has what is in hand waited for before the seal is given up (the daemon's own default is ten minutes). */
export const SEAL_WAIT_S = 300;
/** How long a fork's holder keeps the base sealed if it is never heard of again: the wait for what was in hand, then the copies asked and the after-check, with room. The daemon's own default is fifteen minutes. */
export const FORK_SEAL_FOR_S = 600;

/** What a seal that is waiting says. Pure. Nothing when the daemon names nothing in hand. */
export const sealingSaid = (sealing: { waitingFor?: string; forMs?: number } | undefined): string | undefined =>
  sealing?.waitingFor ? `  sealing: waiting for ${sealing.waitingFor}${typeof sealing.forMs === "number" ? ` (${Math.round(sealing.forMs / 1000)} s so far)` : ""}` : undefined;

export async function underSeal<T>(channel: { request<R>(route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<{ status: number; reply: R }> }, take: (sealed: SealTakeReply) => Promise<T>, options: { waitSec?: number; said?: (line: string) => void; token?: string; by?: string; take?: TakeAsked } = {}): Promise<{ taken: T; sealMs: number; sealedMs: number; unsealed: boolean; changedWhileSealed: string[]; lapsed?: string; stillSealed?: boolean }> {
  // This take's own hold of the seal, when it names one (the daemon counts holders; without a token, the old shared seal).
  const holder = options.token ? { token: options.token, ...(options.by ? { by: options.by } : {}) } : {};
  const began = performance.now();
  // A seal finishes what is in hand first (a build, a command): after three seconds of that, what it waits for is said, and said again when it changes.
  let sealing = true;
  const watching = (async () => {
    let last = "";
    for (let waited = 0; sealing; waited += 500) {
      await new Promise(resolve => setTimeout(resolve, 500));
      if (!sealing || waited < 3000 || waited % 3000 !== 0) continue;
      const state = await channel.request<{ sealing?: { waitingFor?: string; forMs?: number } }>("/state", {}, { timeoutMs: 8000 }).catch(() => undefined);
      const line = sealingSaid(state?.reply?.sealing);
      if (sealing && line && state!.reply.sealing!.waitingFor !== last) {
        last = state!.reply.sealing!.waitingFor!;
        mark("seal:waiting", { for: last, ms: state!.reply.sealing!.forMs ?? -1 });
        options.said?.(line);
      }
    }
  })();
  const sealed = await channel.request<SealTakeReply & { ok?: boolean; reason?: string; steps?: Array<{ step: string; ms: number }>; frozen?: unknown; fellBack?: unknown }>("/seal", { ...(options.waitSec ? { waitSec: options.waitSec } : {}), ...sealAsked(), ...holder, ...(options.take ? { take: options.take } : {}) }, { timeoutMs: 11 * 60_000 }).finally(() => void (sealing = false));
  await watching;
  mark("seal:steps", { steps: stepsSaid(sealed.reply?.steps), ...sealTook(sealed.reply), ...(sealAsked().kind ? { asked: sealAsked().kind } : {}) });
  if (sealed.status !== 200 || !sealed.reply.ok) throw new Error(`the workspace could not be sealed (${sealed.reply?.reason ?? `the daemon answered ${sealed.status}`}); nothing was saved`);
  const parts = sealParts(sealed.reply);
  // `all`: every part the daemon gave, as it gave them (the request's, the seal's, the relay's, the manifest shell's own steps), kept for the evidence.
  if (parts) mark("seal:parts", { ...parts, all: JSON.stringify(sealed.reply.parts) });
  const sealMs = Math.round(performance.now() - began);
  let lifted: { status: number; reply: { ok?: boolean; reason?: string; lapsed?: boolean; stillSealed?: boolean; changedWhileSealed?: string[] } } | undefined;
  const lift = async (): Promise<void> => void (lifted = await channel.request<{ ok?: boolean; reason?: string; lapsed?: boolean; stillSealed?: boolean; changedWhileSealed?: string[] }>("/unseal", options.token ? { token: options.token } : {}, { timeoutMs: 20 * 60_000 }).catch(() => undefined));
  let taken: T;
  try {
    taken = await take({ ...(sealed.reply.take ? { take: sealed.reply.take } : {}), ...(sealed.reply.parts ? { parts: sealed.reply.parts } : {}) });
  } catch (error) {
    await lift();
    throw error;
  }
  await lift();
  const ended = sealEnded(lifted);
  return { taken, sealMs, sealedMs: Math.round(performance.now() - began), unsealed: ended.ok, changedWhileSealed: lifted?.reply?.changedWhileSealed ?? [], ...(ended.lapsed ? { lapsed: ended.lapsed } : {}), ...(ended.stillSealed ? { stillSealed: true } : {}) };
}

/**
 * Saves the running sandbox (or one fork of it) as a named template: its disk
 * as it is (the synced tree, the images built there, rlocal's state) and a
 * copy-on-write fork of every volume it mounts. Any number of sandboxes can be
 * started from it later (`rlocal sandbox up --from-template <name>`), each on
 * its own fork of that data, with nothing to build. The sandbox keeps running.
 */
export async function sandboxSave(loaded: Loaded, flags: Partial<SandboxFlags>, rawName: string | undefined): Promise<number> {
  // A command ends when it has its answer, failure included: a held connection left open keeps the process alive
  // (seen live: a save that threw was still running 1,039 s later, and the tool above took its silence for a save in progress).
  return closingAfter(() => sandboxSaveHeld(loaded, flags, rawName));
}

/** Runs a command's work and closes every held connection after it, whether it returned or threw. */
export async function closingAfter<T>(work: () => Promise<T>, close: () => void = disconnectAll): Promise<T> {
  try {
    return await work();
  } finally {
    close();
  }
}

async function sandboxSaveHeld(loaded: Loaded, flags: Partial<SandboxFlags>, rawName: string | undefined): Promise<number> {
  if (backend.target !== "raildev") throw new Error("Saving a sandbox as a template needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
  if (!rawName) throw new Error("Give the template a name: rlocal sandbox save <name>");
  const name = templateName(rawName);
  if (isUnchecked(name)) throw new Error(`A template cannot be named ${name}: names that begin with "unchecked." are those of saves that were taken and not yet checked.`);
  /** The job `sandbox up` leaves behind after a verified bring-up (`saveAutomaticLater`): the disk without the data, old ones replaced. */
  const touch = process.env.RLOCAL_AUTO_TEMPLATE_JOB === "touch";
  const automatic = process.env.RLOCAL_AUTO_TEMPLATE_JOB === "1" || touch;
  if (!automatic && name.startsWith(AUTO_PREFIX)) throw new Error(`Names that begin with "${AUTO_PREFIX}" are for the templates rlocal saves by itself; pick another.`);
  const saved = readSaved(loaded);
  if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project to save. Create one with: rlocal sandbox up");
  const box = pickBox(saved, flags.box);
  const cwd = loaded.evaluated.root;
  if (!saved.upArgs) out(`${sym.warn} ${c.dim("nothing was brought up in this sandbox yet; the template will hold the machine as it is")}`);
  const mounts = saved.volumes && Object.keys(saved.volumes).length ? saved.volumes : undefined;
  if (automatic) {
    // Of what code: a template is filed under this checkout's build inputs, so every image on it must be built from the
    // code in the sandbox (found live: a disk on the image an environment deployed, saved under a commit's own name).
    const images = await connectionTo(targetOf(box, loaded.plan.slug)).request<{ known?: boolean; images?: Array<{ service: string; ok: boolean; image: string; detail: string }> }>("/images", {}, { timeoutMs: 30_000 }).then(answer => (answer.status === 200 ? answer.reply : undefined), () => undefined);
    const refused = automaticSaveRefused(images);
    mark("save:images", { box: box.id, ok: !refused, services: images?.images?.length ?? 0 });
    if (refused) {
      out(`${sym.warn} No automatic template was saved from sandbox ${box.id}: ${refused}.`);
      return 0;
    }
    // Saved already (by another checkout with the same build inputs, or an earlier run of this job): nothing to do.
    // (A start from it that saves it again, for its date, is told so: `touchWanted`.)
    if (!touch && (await listTemplates(saved.environment).catch(() => [] as TemplateFacts[])).some(entry => entry.name === name && entry.volumeMountPaths.length === 0)) {
      out(c.dim(`The automatic template ${name} is saved already.`));
      return 0;
    }
  }
  const record: TemplateRecord = {
    name,
    savedAt: new Date().toISOString(),
    from: box.id,
    ...(box.name ? { fromName: box.name } : {}),
    ...(saved.project ? { project: saved.project } : {}),
    environment: saved.environment,
    slug: loaded.plan.slug,
    upArgs: withoutMounts(saved.upArgs ?? []).filter(arg => arg !== "--no-watch"),
    // An automatic template holds no data: nothing to say about volumes.
    ...(mounts && !automatic ? { volumes: mounts } : {}),
    ...(box.size ? { size: box.size } : {}),
    ...(automatic ? { automatic: true, data: false } : {}),
  };
  // Written to the disk that is about to be saved, and flushed: the platform copies the disk as it is.
  const held = readSync(loaded)[box.id];
  const insideCopy: TemplateInside = { ...record, ...(held ? { sync: held } : {}) };
  // In the same exec the containers are held (src/isolation.ts): a sandbox started from the template boots with nothing running, so nothing runs there before the guard.
  // A named save on the workspace path is taken under the daemon's seal instead (below): the repository on it is the work.
  // An automatic template stays on the hold: nothing of its repository is kept by the seed that goes onto it (src/seed.ts).
  const sealedSave = !automatic;
  const kept = savedStores({ automatic, sealed: sealedSave, mounts: Object.values(mounts ?? {}).map(mount => mount.mountPath) });
  if (kept.refuse) throw new Error(`Nothing was saved: ${kept.refuse}.`);
  const vouched = vouchedFor(loaded.plan.slug, automatic ? "automatic" : "named", kept.stores);
  const recordBytes = Buffer.from(JSON.stringify(insideCopy));
  const recordByExec = (): Promise<{ status: number; output: string }> => execIn(cwd, box, `cat > ${TEMPLATE_FILE}.tmp && mv ${TEMPLATE_FILE}.tmp ${TEMPLATE_FILE} || exit 1\n${sealedSave ? "sync" : HOLD_SHELL}`, { input: recordBytes, timeoutMs: 120_000 });
  // A sealed save starts no `sandbox exec` process (take-steps-in-the-daemon): the record goes through the Files API,
  // whole or not at all (written beside and renamed), and is flushed by the manifest's own syncs under the seal. The
  // exec only when the Files API did not take it.
  let recordBy: "files" | "exec" = sealedSave ? "files" : "exec";
  const wrote = sealedSave ? await uploadFile(targetOf(box, loaded.plan.slug), TEMPLATE_FILE, recordBytes).then(() => ({ status: 0, output: "" }), () => ((recordBy = "exec"), recordByExec())) : await recordByExec();
  // Which way it went, and what was sent: whoever reads the file on the disk can tell it is these bytes.
  mark("save:record-written", { box: box.id, by: recordBy, path: TEMPLATE_FILE, bytes: recordBytes.length, sha256: createHash("sha256").update(recordBytes).digest("hex") });
  if (wrote.status !== 0) throw new Error(`Could not reach sandbox ${box.id} to save it (exit ${wrote.status}): ${wrote.output.trim().split("\n").at(-1) ?? ""}`);
  if (automatic) {
    // copy-always-preparing: the daemon writes its own manifest with its own id (`/saved`, the one writer of that file),
    // before the save's last sync, so a sandbox started from this template comes up `preparing`. Without it nothing is saved.
    const target = targetOf(box, loaded.plan.slug);
    const unnamed = await connectionTo(target).request<{ ok?: boolean; sandboxId?: string; reason?: string }>("/saved", { kind: "automatic" }, { timeoutMs: 60_000 }).then(answer => (answer.status === 200 && answer.reply.ok === true && answer.reply.sandboxId === box.id ? undefined : (answer.reply.reason ?? `the daemon answered ${answer.status}${answer.reply.sandboxId ? ` for sandbox ${answer.reply.sandboxId}` : ""}`)), error => (error instanceof Error ? error.message : String(error)).split("\n")[0]);
    disconnect(target);
    mark("save:manifest-id", { box: box.id, ok: !unnamed, ...(unnamed ? { why: unnamed } : {}) });
    if (unnamed) {
      await execIn(cwd, box, RELEASE_SHELL, { timeoutMs: 120_000 }).catch(() => undefined);
      out(`${sym.warn} ${c.dim(`no automatic template was saved: the sandbox's daemon did not record this sandbox in its manifest (${unnamed}), and a copy of a disk that does not say whose it is would not come up preparing`)}`);
      return 0;
    }
  }
  const started = performance.now();
  let facts: TemplateFacts | undefined;
  let released = false;
  const letGo = async (): Promise<void> => {
    if (sealedSave || released) return;
    released = true;
    const done = await execIn(cwd, box, RELEASE_SHELL, { timeoutMs: 120_000 });
    mark("copy:released", { box: box.id, ok: done.status === 0 });
    if (done.status !== 0) out(`${sym.warn} ${c.dim(`the containers' restart policies could not be put back in sandbox ${box.id} (exit ${done.status}); the next rlocal sandbox up there does it`)}`);
  };
  // One checkpoint of a sandbox at a time: a fork or another save in flight makes the platform say so.
  /** Asks the platform for the checkpoint. True when an automatic save was refused and there is nothing more to do. */
  /** An automatic save whose disk moved while the platform took it is deleted and taken again, three more times at most (a build that ended meanwhile made a new image; the next round finds it still). */
  const AUTO_ROUNDS = 4;
  const takeCopy = async (sealed?: SealTakeReply): Promise<boolean> => {
    for (let round = 1; ; round += 1) {
      // The manifest the daemon wrote with its seal is the first round's; a later round writes its own.
      const taken = await takeOnce(round, round === 1 ? sealed : undefined);
      if (taken !== "again") return taken;
      facts = undefined;
      // A build in hand ends in a new image: given time to end before the next round looks.
      await new Promise(resolve => setTimeout(resolve, 15_000));
    }
  };
  /**
   * For the capture's window the daemon holds the start of builds and applies (`/hold`; edits are still answered at
   * once, their generation starts when the hold lifts), so Docker's images and rlocal's tree do not move while the
   * platform takes the disk: construction, where the retry alone was chance. The daemon busy (409): the save is put
   * off and asked again. A daemon without the route: no hold; the after-check and the retry are the guard.
   */
  // The hold has a length (a minute at most) and the wait for a still disk comes out of it: it is counted anew at the moment the platform is asked.
  let renewHold: (() => Promise<"renewed" | "lost" | "unknown">) | undefined;
  /** Lifts the hold, once: when the copy has been taken and checked (what follows is the platform's naming of it, which nothing in the sandbox has to wait for), and at the end of the round whatever happened. */
  let liftHold: (() => Promise<void>) | undefined;
  const takeOnce = async (round: number, sealed?: SealTakeReply): Promise<boolean | "again"> => {
    if (!automatic) return takeHeld(round, sealed);
    const target = targetOf(box, loaded.plan.slug);
    const hold = holdSaid(await connectionTo(target).request<{ held?: boolean; until?: string; generation?: number; waitingFor?: string[] }>("/hold", { waitSec: 20, forSec: SAVE_HOLD_S, by: "automatic save" }, { timeoutMs: 45_000 }).then(answer => ({ status: answer.status, reply: answer.reply }), () => undefined));
    mark("save:hold", { box: box.id, round, how: hold.how, ...(hold.how === "busy" ? { waitingFor: hold.waitingFor.join(", ") } : {}), ...(hold.how === "held" && hold.generation !== undefined ? { generation: hold.generation } : {}) });
    renewHold = hold.how === "held" ? () => connectionTo(target).request<{ held?: boolean; renewed?: boolean; queued?: boolean }>("/hold", { waitSec: 0, forSec: SAVE_HOLD_S, by: "automatic save" }, { timeoutMs: 15_000 }).then(answer => ({ status: answer.status, reply: answer.reply }), () => undefined).then(answer => {
      const said = renewalSaid(answer);
      mark("save:hold-renewed", { box: box.id, held: answer?.reply?.held === true, how: said, ...(answer?.reply?.queued ? { queued: true } : {}) });
      return said;
    }) : undefined;
    let lifted = false;
    liftHold = async () => {
      if (hold.how !== "held" || lifted) return;
      lifted = true;
      await connectionTo(target).request("/release", { by: "automatic save" }, { timeoutMs: 30_000 }).then(answer => mark("save:released", { box: box.id, status: answer.status, ...(typeof (answer.reply as { heldMs?: number } | null)?.heldMs === "number" ? { heldMs: (answer.reply as { heldMs: number }).heldMs } : {}) }), () => mark("save:released", { box: box.id, status: 0 }));
    };
    try {
      if (hold.how === "busy") {
        if (round < AUTO_ROUNDS) {
          out(c.dim(`  the sandbox's daemon has work in hand (${hold.waitingFor.join(", ") || "it did not say what"}); the save is put off and asked again (${round} of ${AUTO_ROUNDS - 1})`));
          return "again";
        }
        await letGo();
        out(`${sym.warn} ${c.dim(`no automatic template was saved: the sandbox's daemon had work in hand each time it was asked to hold (${hold.waitingFor.join(", ") || "it did not say what"})`)}`);
        return true;
      }
      return await takeHeld(round);
    } finally {
      await liftHold();
      disconnect(target);
    }
  };
  /** A sealed save that passed its after-check, still under its unchecked name. */
  let checkedAs: string | undefined;
  // Now it takes its name. An earlier save under it is moved aside first and deleted last (nameChecked).
  const giveName = async (from: string): Promise<void> => {
    const naming = performance.now();
    const named = await nameChecked({ exists: wanted => templateExists(saved.environment!, wanted), rename: (was, to) => renameTemplate(saved.environment!, was, to), remove: gone => deleteTemplate(saved.environment!, gone) }, from, name);
    facts = named.facts;
    if (named.asideLeft) out(`${sym.warn} ${c.dim(`the earlier save named ${name} was replaced, but could not be deleted: it is kept as ${named.asideLeft}; delete it with \`rlocal sandbox templates --delete ${named.asideLeft}\``)}`);
    mark("save:named", { box: box.id, from, as: facts.name, replaced: named.replaced, ...(named.asideLeft ? { asideLeft: named.asideLeft } : {}), ms: Math.round(performance.now() - naming) });
  };
  /** A take that is given up before its after-check leaves no manifest behind on the source (the after-check's own shell removes it, whatever it finds). */
  const dropManifest = (): Promise<unknown> => execIn(cwd, box, wholeAfterShell(loaded.plan.slug, vouched, manifestFile("save", saveToken(name))), { timeoutMs: 120_000 }).catch(() => undefined);
  const takeHeld = async (round: number, sealed?: SealTakeReply): Promise<boolean | "again"> => {
    // Last before the platform is asked (under the seal, when there is one): the disk still, synced to the end, the manifest written (wholeWriteShell).
    // Under a seal the daemon has written it already, as part of sealing (take-steps-in-the-daemon): no exec. A daemon
    // that cannot says so, and only then is the shell run here; one that tried and failed leaves the seal to be lifted.
    const byDaemon = sealedSave ? takeSaid(sealed) : ({ how: "shell" } as const);
    if (byDaemon.how === "failed") {
      mark("save:whole", { box: box.id, ok: false, by: "daemon", why: byDaemon.reason.slice(0, 200) });
      throw new Error(`Nothing was saved: sandbox ${box.id} could not be captured, ${takeNotWritten(byDaemon.reason)}. Save again when what is writing there has finished.`);
    }
    if (byDaemon.how === "written") mark("save:whole", { box: box.id, ok: true, by: "daemon", ms: byDaemon.wholeMs, stillMs: byDaemon.stillMs, totalMs: byDaemon.totalMs, stillLookS: byDaemon.stillLookS, trees: vouched.trees.length, stores: vouched.stores.length });
    const wholeAt = performance.now();
    const whole = byDaemon.how === "written" ? { status: 0, output: "" } : await execIn(cwd, box, wholeWriteShell(box.id, automatic ? "automatic" : "named", vouched, 120, manifestFile("save", saveToken(name)), sealedSave ? TAKE_STILL_S : 1), { timeoutMs: 300_000 });
    if (byDaemon.how !== "written") mark("save:whole", { box: box.id, ok: whole.status === 0, by: "exec", ms: Number(/^whole_ms=(\d+)$/m.exec(whole.output)?.[1] ?? -1), waitedS: Number(/^waited_s=(\d+)$/m.exec(whole.output)?.[1] ?? -1), execMs: Math.round(performance.now() - wholeAt), trees: vouched.trees.length, stores: vouched.stores.length });
    if (whole.status !== 0) {
      // Something was still being written after two minutes (or the manifest could not be written): a capture now could hold names without their contents.
      const moving = /^whole=moving (.*)$/m.exec(whole.output)?.[1]?.trim() ?? `exit ${whole.status}`;
      await letGo();
      if (!automatic) throw new Error(`Nothing was saved: sandbox ${box.id} was still being written to after two minutes (${moving}). Save again when what is writing there has finished.`);
      out(`${sym.warn} ${c.dim(`no automatic template was saved: the sandbox was still being written to after two minutes (${moving})`)}`);
      return true;
    }
    // Leftovers first: an unchecked save of this sandbox (an earlier save of it died), or one older than an hour.
    for (const left of leftoverUnchecked(await listUnchecked(saved.environment!).catch(() => []), box.id)) mark("save:leftover", { box: box.id, name: left, deleted: await deleteTemplate(saved.environment!, left).catch(() => false) });
    for (let attempt = 1; !facts; attempt += 1) {
    try {
      mark("save:request", { box: box.id, attempt, automatic, round });
      // Taken under an unchecked name: it has the name that was asked for only once the check below has passed.
      const pending = uncheckedName(box.id);
      // Counted anew at the moment the platform is asked. A hold that ended while the disk was made still (its time
      // ran out) is not this save's hold any more: nothing is asked of the platform, and the round is taken again.
      if ((await renewHold?.()) === "lost") {
        await dropManifest();
        if (round < AUTO_ROUNDS) {
          out(c.dim(`  the hold on the sandbox's builds ended before the platform was asked for the disk; the save is taken again (${round} of ${AUTO_ROUNDS - 1})`));
          return "again";
        }
        await letGo();
        out(`${sym.warn} ${c.dim("no automatic template was saved: the hold on the sandbox's builds ended each time before the platform was asked for the disk")}`);
        return true;
      }
      out(c.dim(askingSaid("save", box.id, pending)));
      // The hold is asked again, well inside its length, for as long as the platform takes (it never ends by its own
      // time under a capture in flight), and for no longer than the ceiling.
      const capture = async (): Promise<TemplateFacts> => await saveTemplate(saved.environment, box.id, pending, automatic && mounts ? { includeVolumes: false } : {});
      const under = renewHold ? await capturedUnderHold(capture, renewHold) : { how: "taken" as const, taken: await capture(), renewals: 0, lost: false };
      if (under.how === "ceiling") {
        // Given up: the hold is lifted now, and the copy, whenever the platform answers, is deleted by its unchecked name.
        mark("save:ceiling", { box: box.id, afterMs: under.afterMs, renewals: under.renewals });
        await liftHold?.();
        out(`${sym.warn} ${c.dim(`no automatic template was saved: the platform had not answered for the disk after ${Math.round(under.afterMs / 1000)} s, and the sandbox's builds are not held longer than that; the hold is lifted, and the copy is deleted when the platform answers`)}`);
        const late = await under.pending.then(taken => taken.name, () => undefined);
        if (late) mark("save:unchecked-deleted", { box: box.id, name: late, deleted: await deleteTemplate(saved.environment!, late).catch(() => false), then: "ceiling" });
        await dropManifest();
        await letGo();
        return true;
      }
      const taken = under.taken;
      if (under.renewals) mark("save:held-through", { box: box.id, renewals: under.renewals, lost: under.lost });
      mark("save:answered", { box: box.id, volumes: taken.volumeMountPaths.length, as: taken.name });
      out(c.dim(answeredSaid("save", `held as ${taken.name} until it is checked: it becomes ${name} once nothing is seen to have changed while it was taken`)));
      // The trees did not move between the sync and the platform's acknowledgement, or the save is not kept.
      const afterByExec = async (): Promise<string | undefined> => {
        const after = await execIn(cwd, box, wholeAfterShell(loaded.plan.slug, vouched, manifestFile("save", saveToken(name))), { timeoutMs: 120_000 });
        return after.status === 0 ? undefined : (/^whole=(.*)$/m.exec(after.output)?.[1]?.trim() ?? `the check did not run (exit ${after.status})`);
      };
      // A sealed save's check is asked of the daemon it is sealed by (`/take-check`); the shell through an exec only when that daemon cannot be asked.
      const checked = sealedSave ? await takeAfter(connectionTo(targetOf(box, loaded.plan.slug)), { kind: "named", token: saveToken(name), stores: vouched.stores }, afterByExec) : { moved: await afterByExec(), how: "exec" as const, ms: -1 };
      // A hold that was not the same hold from end to end vouches for nothing, whatever the check saw.
      const moved = under.lost ? `the hold on the sandbox's builds ended while the platform took the disk${checked.moved ? `, and ${checked.moved}` : ""}` : checked.moved;
      // The disk was still from the sync to the platform's answer, or it was not: either way the hold has done its work.
      await liftHold?.();
      mark("save:after", { box: box.id, ok: !moved, by: checked.how, ...(checked.ms >= 0 ? { ms: checked.ms } : {}), ...("fellBack" in checked && checked.fellBack ? { fellBack: checked.fellBack } : {}), ...(moved ? { why: moved } : {}) });
      const settled = afterTake({ moved, automatic, round, rounds: AUTO_ROUNDS });
      if (!settled.keep) {
        // Never under the name that was asked for: the copy that failed its check goes, by its unchecked name.
        mark("save:unchecked-deleted", { box: box.id, name: taken.name, deleted: await deleteTemplate(saved.environment!, taken.name).catch(() => false), then: settled.then });
        if (settled.then === "again") {
          out(c.dim(`  the sandbox changed while the platform took its disk (${moved}); that copy is deleted and the save is taken again (${round} of ${AUTO_ROUNDS - 1})`));
          return "again";
        }
        await letGo();
        if (!automatic) throw new Error(`Nothing was saved: files in sandbox ${box.id} changed while the platform took the disk (${moved}), so the copy could hold names without their contents; it was deleted. Save again when nothing is writing there.`);
        out(`${sym.warn} ${c.dim(`no automatic template was kept: files in the sandbox changed while the platform took the disk (${moved})`)}`);
        return true;
      }
      // Checked. A save under the seal takes its name only once its own hold of the seal has ended and not lapsed
      // (`nameAfterSeal`): until then it stays unchecked, and an earlier save of the name is not touched.
      if (sealedSave) {
        checkedAs = taken.name;
        break;
      }
      await giveName(taken.name);
    } catch (error) {
      if (automatic && NO_DATALESS_SAVE.test(String(error))) {
        // The hard rule first: a template that carried the data would start the next sandbox on a stale copy of it. Better none.
        mark("save:refused", { box: box.id, why: "no data-less save" });
        out(`${sym.warn} no automatic template was saved: this sandbox mounts ${Object.keys(mounts ?? {}).join(", ")}, and the platform cannot yet save a sandbox without its data. ${c.dim("The next first bring-up starts from nothing, on fresh forks of the environment's volumes, as this one did.")}`);
        await letGo();
        return true;
      }
      if (attempt >= 4 || !/in progress|try again|busy/i.test(String(error))) {
        await letGo();
        throw error;
      }
      out(c.dim(`  the platform is busy with this sandbox; trying again in ${automatic ? 2 : 10} s (${attempt} of 3)`));
      await new Promise(resolve => setTimeout(resolve, automatic ? 2000 : 10_000));
    }
  }
    return false;
  };
  if (sealedSave) {
    // What can be known before the seal is checked before it: the seal stops every service, and a save refused after
    // it has restarted them for nothing. The trees no seal quiets (rlocal's own, the home's files) must be still now.
    // The platform answers (a save it cannot take is not found out under the seal).
    await listTemplates(saved.environment);
    // Waited for as long as the save itself would wait (two minutes of movement): nothing is stopped while it waits, so an install that is finishing costs the services nothing.
    out(c.dim("  checking that nothing is writing beside the workspace (rlocal's own tree, the home's files) before the services are held"));
    // An exec on a socket of the connection's own (no `sandbox exec` process); the process only when that could not be opened.
    const precheck = wholePrecheckShell(vouchedFor(loaded.plan.slug, "automatic").trees, 120);
    const pre = await execOnce(targetOf(box, loaded.plan.slug), precheck, { timeoutSec: 240 }).catch(() => execIn(cwd, box, precheck, { timeoutMs: 240_000 }));
    mark("save:precheck", { box: box.id, ok: pre.status === 0 });
    if (pre.status !== 0) throw new Error(`Nothing was saved, and the services were not touched: sandbox ${box.id} was still being written to after two minutes (${/^whole=moving (.*)$/m.exec(pre.output)?.[1]?.trim() ?? `the check did not run, exit ${pre.status}`}). Save again when what is writing there has finished.`);
    const sealed = await underSeal(connectionTo(targetOf(box, loaded.plan.slug)), takeCopy, { waitSec: SEAL_WAIT_S, said: line => out(c.dim(line)), token: forkToken(), by: "named save", take: { kind: "named", token: saveToken(name), stores: vouched.stores } }).catch(error => {
      // Refused after the seal: the services were stopped and started again, and the person is told so.
      throw new Error(`${error instanceof Error ? error.message : String(error)} The workspace had been sealed for this save, so its services were held (frozen, or stopped) for that time and are running again; nothing else changed.`);
    });
    mark("save:sealed", { box: box.id, sealMs: sealed.sealMs, sealedMs: sealed.sealedMs, unsealed: sealed.unsealed, ...(sealed.lapsed ? { lapsed: true } : {}), ...(sealed.stillSealed ? { stillSealed: true } : {}) });
    const naming = nameAfterSeal({ checkedAs, ...(sealed.lapsed ? { lapsed: sealed.lapsed } : {}) });
    if (naming.remove) {
      // Never vouched (holds-and-seals-apart): it goes by its unchecked name; an earlier save of the name was never touched.
      const gone = await deleteTemplate(saved.environment!, naming.remove).catch(() => false);
      mark("save:unchecked-deleted", { box: box.id, name: naming.remove, deleted: gone, then: "lapsed" });
      throw new Error(`Nothing was saved under ${name}: ${sealed.lapsed}. The copy that was taken ${gone ? "was deleted" : `could not be deleted and is left as ${naming.remove}, which nothing starts from`}; an earlier save named ${name}, if there was one, is as it was.`);
    }
    if (naming.name) await giveName(naming.name);
    if (sealed.stillSealed) out(c.dim("  the sandbox stays sealed: another take of it is still being made, and its services come back when that one ends"));
    else if (!sealed.unsealed) out(`${sym.warn} ${c.dim("the seal could not be lifted; the next rlocal sandbox up there starts the services again")}`);
    if (sealed.changedWhileSealed.length) out(`${sym.warn} ${c.dim(`files changed in the sandbox while it was sealed (written straight to its disk) and may not be in the save: ${sealed.changedWhileSealed.join(", ")}`)}`);
    // This call's own use of the held connection is over; a command line that ends here must not be kept open by it.
    disconnect(targetOf(box, loaded.plan.slug));
  } else if (await takeCopy()) return 0;
  record.savedInMs = Math.round(performance.now() - started);
  await letGo();
  // What the template's disk was last synced, kept here too: a start from it by this checkout needs no exec to learn it.
  const sync = readSync(loaded);
  for (const key of Object.keys(sync)) if (key.startsWith(`template:${name}@`)) delete sync[key];
  if (held) sync[templateSyncKey(name, record.savedAt)] = held;
  writeFileSync(syncFile(loaded), JSON.stringify(sync));
  // And, for a template that carries data, the snapshot that data came with: a start from it by this checkout hands the same one over.
  writeHanded(loaded, now => {
    for (const key of Object.keys(now)) if (key.startsWith(`template:${name}@`)) delete now[key];
    if (!automatic && mounts && now[box.id]) now[templateSyncKey(name, record.savedAt)] = now[box.id]!;
  });
  let records = { ...readTemplates(loaded), [name]: record };
  if (automatic) {
    // The new one replaces the older automatic templates of its own slice; another slice keeps its latest (supersededTemplates).
    const old = supersededTemplates(await listTemplates(saved.environment).catch(() => [] as TemplateFacts[]), loaded.plan.slug, name);
    await Promise.all(old.map(async other => {
      const gone = await deleteTemplate(saved.environment!, other).catch(() => false);
      mark("auto-template:cleaned", { name: other, gone });
      if (gone) out(c.dim(`  older automatic template ${other} deleted`));
    }));
    records = Object.fromEntries(Object.entries(records).filter(([key]) => !old.includes(key)));
    forgetSync(loaded, Object.keys(readSync(loaded)).filter(key => old.some(other => key.startsWith(`template:${other}@`))));
  }
  writeTemplates(loaded, records);
  mark("save:end", { box: box.id, automatic });
  out(`${sym.ok} ${automatic ? "automatic template" : "template"} ${c.bold(name)} ${c.dim(`saved from sandbox ${box.id} in ${duration(record.savedInMs)}: its disk (the tree, the built images) and ${facts.volumeMountPaths.length ? `a fork of ${facts.volumeMountPaths.length === 1 ? "its volume" : `each of its ${facts.volumeMountPaths.length} volumes`} (${facts.volumeMountPaths.join(", ")})` : automatic && mounts ? "none of its data (a sandbox started from it forks the environment's volumes as they are then)" : "no data volumes"}`)}`);
  if (automatic) return 0;
  out(c.dim(`  ${describeTemplate(record)}. The sandbox keeps running; what it writes from now on is not in the template.`));
  out(c.dim(`  rlocal sandbox up --from-template ${name}   start a new sandbox from it      rlocal sandbox templates --delete ${name}   delete it`));
  return 0;
}

/** The templates saved in the environment, with what this checkout knows about each; or, with `deleteTemplate`, deletes one. */
export async function sandboxTemplates(loaded: Loaded, flags: Partial<SandboxFlags>, options: { json?: boolean } = {}): Promise<number> {
  if (backend.target !== "raildev") throw new Error("Templates need the sandbox API; the railway CLI cannot list them yet. Use --target raildev.");
  const known = readTemplates(loaded);
  const saved = readSaved(loaded);
  const environment = flags.environment ?? saved?.environment ?? (flags.deleteTemplate ? known[flags.deleteTemplate]?.environment : undefined) ?? Object.values(known)[0]?.environment;
  if (!environment) throw new Error("Which environment? No sandbox or template is recorded for this project: pass --railway-project and --railway-environment.");
  if (flags.deleteTemplate) {
    const name = templateName(flags.deleteTemplate);
    const deleted = await deleteTemplate(environment, name);
    const { [name]: _gone, ...rest } = known;
    writeTemplates(loaded, rest);
    forgetSync(loaded, Object.keys(readSync(loaded)).filter(key => key.startsWith(`template:${name}@`)));
    out(deleted ? `${sym.ok} template ${c.bold(name)} deleted, with the volume forks it held ${c.dim("(sandboxes already started from it keep their own)")}` : c.dim(`No template named ${name} in this environment.`));
    return 0;
  }
  const listed = await listTemplates(environment);
  if (options.json) {
    out(JSON.stringify(listed.map(entry => ({ ...entry, ...(known[entry.name] && known[entry.name]!.environment === environment ? { record: known[entry.name] } : {}) }))));
    return 0;
  }
  if (listed.length === 0) {
    out(c.dim("No templates saved in this environment. Save the running sandbox with: rlocal sandbox save <name>"));
    return 0;
  }
  out(table(listed.map(entry => {
    const record = known[entry.name]?.environment === environment ? known[entry.name] : undefined;
    return [c.bold(entry.name), c.dim(`saved ${entry.createdAt.slice(0, 16).replace("T", " ")} UTC`), record ? describeTemplate(record) : entry.volumeMountPaths.length ? `data at ${entry.volumeMountPaths.join(", ")}` : "no data volumes"];
  })));
  out(c.dim(`  rlocal sandbox up --from-template <name>   start a new sandbox from one`));
  return 0;
}

export async function sandboxExec(loaded: Loaded, rlocalArgs: string[], flags: Partial<SandboxFlags> = {}): Promise<number> {
  const saved = readSaved(loaded);
  if (!saved?.id) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
  return execStreaming(loaded.evaluated.root, pickBox(saved, flags.box), `cd ${WORK_DIR}/${loaded.plan.slug} && ${colour()} ${TOOL_DIR}/bin/rlocal ${rlocalArgs.map(quote).join(" ")}`);
}

/** Runs a shell command in the sandbox, from the project's directory there. */
export async function sandboxShell(loaded: Loaded, command: string, flags: Partial<SandboxFlags> = {}): Promise<number> {
  const saved = readSaved(loaded);
  if (!saved?.id) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
  return execStreaming(loaded.evaluated.root, pickBox(saved, flags.box), `cd ${WORK_DIR}/${loaded.plan.slug} && ${command}`);
}

function forgetSync(loaded: Loaded, ids: string[]): void {
  writeHanded(loaded, now => {
    for (const id of ids) delete now[id];
  });
  const sync = readSync(loaded);
  for (const id of ids) delete sync[id];
  if (Object.keys(sync).length) writeFileSync(syncFile(loaded), JSON.stringify(sync));
  else rmSync(syncFile(loaded), { force: true });
}

/**
 * Destroys the sandbox and every fork of it, or with `flags.box` one fork
 * only. Forked volumes are deleted with their sandbox; the environment's own
 * volumes are never touched.
 */
// ---- resume: carry on in a sandbox by its name (docs/design/workspace.md 5.3) -----------------------------------

/** What "resume <name>" finds, tried in this order; the result says which applied. */
export type Resume =
  | { how: "running"; id: string; name: string }
  | { how: "capture"; key: string; from: string; name: string; capturedAt: string; kind: "teardown" | "save"; prepare?: string; withData: boolean }
  | { how: "refs"; id8: string; branch: string; commit: string; wip?: string }
  | { how: "ambiguous"; candidates: Array<{ key: string; from: string; capturedAt: string }> }
  | { how: "several"; exports: Array<{ id8: string; branch: string; commit: string; seeded: boolean; wip: boolean; others: string[] }> }
  | { how: "nothing" };

/**
 * Which of resume's three cases applies. Pure: the rule, unit-tested. (1) A live sandbox with that name: the same
 * workspace, data and services. (2) Gone, with a capture or save of a sandbox of that name: a new sandbox from that
 * disk; if sandboxes that shared the name left several, the newest is NOT guessed: they are listed, and the id says
 * which. (3) Only refs exported into this repository: a new sandbox seeded from them. `wanted` is a name or an id.
 */
/**
 * The platform lists a named save with no source (a teardown capture has one). This checkout's own record of the save
 * says which sandbox it was taken from: filled in, so "resume <sandbox name>" finds the save. Automatic templates are
 * never a sandbox's saved state and are left as they are.
 */
export function withSources<Row extends { key: string; sourceSandboxId?: string | null; sourceSandboxName?: string | null }>(captures: Row[], templates: Record<string, Pick<TemplateRecord, "from" | "fromName" | "automatic">>): Row[] {
  return captures.map(row => {
    const known = templates[row.key];
    if (!known || known.automatic || row.sourceSandboxId || row.sourceSandboxName) return row;
    return { ...row, sourceSandboxId: known.from, ...(known.fromName ? { sourceSandboxName: known.fromName } : {}) };
  });
}

export function chooseResume(wanted: string, live: Array<{ id: string; name?: string | null; status: string }>, captures: Array<{ key: string; createdAt: string; sourceSandboxId?: string | null; sourceSandboxName?: string | null; teardownPrepare?: string | null; volumeMountPaths: string[] }>, refs: Array<{ ref: string; commit: string }>): Resume {
  const running = live.find(box => (box.name === wanted || box.id === wanted) && !/DESTROY|FAILED|ERROR|STOPPED/.test(box.status));
  if (running) return { how: "running", id: running.id, name: running.name ?? wanted };
  const fits = captures.filter(row => row.sourceSandboxName === wanted || row.sourceSandboxId === wanted || row.key === wanted || row.key === `teardown.${wanted}`).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const sources = new Set(fits.map(row => row.sourceSandboxId ?? row.key));
  if (sources.size > 1) return { how: "ambiguous", candidates: fits.map(row => ({ key: row.key, from: row.sourceSandboxId ?? "", capturedAt: row.createdAt })) };
  const capture = fits[0];
  if (capture) return { how: "capture", key: capture.key, from: capture.sourceSandboxId ?? "", name: capture.sourceSandboxName ?? wanted, capturedAt: capture.createdAt, kind: capture.key.startsWith("teardown.") ? "teardown" : "save", ...(capture.teardownPrepare ? { prepare: capture.teardownPrepare } : {}), withData: capture.volumeMountPaths.length > 0 };
  // Only what was exported: refs/remotes/rlocal-<id8>/<branch>, with its snapshot if one was in progress. A fork is a
  // copy of its base's disk, so it exports its own copy of the base's branch beside its own: several sandboxes hold a
  // ref that ends in the name. The name is the sandbox's that OWNED it: the one this repository seeded
  // (refs/rlocal/<id8>/seed; a fork is never seeded), else the only one that holds no other branch. Never a guess:
  // when neither says, the candidates are listed with what each is.
  const byId = wanted.replace(/-/g, "").slice(0, 8);
  const exported = refs.flatMap(entry => {
    const found = /^refs\/remotes\/rlocal-([0-9a-f]{8})\/(.+)$/.exec(entry.ref);
    return found ? [{ id8: found[1]!, branch: found[2]!, commit: entry.commit }] : [];
  });
  const seeded = (id: string) => refs.some(entry => entry.ref === `refs/rlocal/${id}/seed`);
  const others = (id: string, branch: string) => exported.filter(entry => entry.id8 === id && entry.branch !== branch).map(entry => entry.branch);
  const refsOf = (entry: { id8: string; branch: string; commit: string }): Resume => {
    const wip = refs.find(each => each.ref === `refs/rlocal/${entry.id8}/wip/${entry.branch}`)?.commit;
    return { how: "refs", id8: entry.id8, branch: entry.branch, commit: entry.commit, ...(wip ? { wip } : {}) };
  };
  const described = (list: typeof exported) => ({ how: "several" as const, exports: list.map(entry => ({ id8: entry.id8, branch: entry.branch, commit: entry.commit, seeded: seeded(entry.id8), wip: refs.some(each => each.ref === `refs/rlocal/${entry.id8}/wip/${entry.branch}`), others: others(entry.id8, entry.branch) })) });
  const named = exported.filter(entry => entry.branch === wanted);
  if (named.length === 1) return refsOf(named[0]!);
  if (named.length > 1) {
    const owners = named.filter(entry => seeded(entry.id8));
    if (owners.length === 1) return refsOf(owners[0]!);
    const alone = (owners.length ? owners : named).filter(entry => others(entry.id8, entry.branch).length === 0);
    if (alone.length === 1) return refsOf(alone[0]!);
    return described(named);
  }
  // By id: that sandbox's branches. One: it. Several (a fork holds its base's too): they are listed.
  const ofId = /^[0-9a-f]{8}$/.test(byId) ? exported.filter(entry => entry.id8 === byId) : [];
  if (ofId.length === 1) return refsOf(ofId[0]!);
  if (ofId.length > 1) return described(ofId);
  return { how: "nothing" };
}

/** The branches sandboxes exported into this repository, each once: what a refusal offers instead. */
export const exportedNames = (refs: Array<{ ref: string }>): string[] => [...new Set(refs.flatMap(entry => /^refs\/remotes\/rlocal-[0-9a-f]{8}\/(.+)$/.exec(entry.ref)?.[1] ?? []))].sort();

/** The refusal of a resume whose name several exported sandboxes hold: each candidate, and what it is. */
export function severalSaid(wanted: string, found: Extract<Resume, { how: "several" }>): string {
  return [
    `${wanted} cannot be resumed from this repository without saying which sandbox: ${found.exports.length} sandboxes exported a branch that fits, and none of them can be told to be the one that owned the name. Resume by the sandbox's id (its first eight characters are enough):`,
    ...found.exports.map(each => `  ${each.id8}  ${each.branch} at ${each.commit.slice(0, 8)}${each.wip ? ", with uncommitted work saved beside it" : ""}; ${each.seeded ? "started from this repository" : "a copy of another sandbox's disk (a fork, or a start from a save)"}${each.others.length ? `; also holds ${each.others.join(", ")}` : ""}`),
  ].join("\n");
}

// ---- work out: the sandbox's work, in the user's repository (src/export.ts) --------------------------------------

/** How this file reaches a sandbox's workspace: the platform's id, its environment, the directory inside. */
export const targetOf = (box: Pick<Box, "id" | "environment">, slug: string): SandboxTarget => ({ sandboxId: box.id, environmentId: box.environment!, projectDir: remoteProjectDir(slug) });

/** A bundle no larger than this comes back on an exec's own output; a larger one, or one that did not arrive whole, by the Files API. */
export const SMALL_BUNDLE_BYTES = 256 * 1024;

/**
 * The bytes of a file in a sandbox. The Files API takes 2.8 to 3.0 s for a 72 KB bundle (measured in three destroys,
 * the same with its connection already used), and an exec that prints the file takes 1.3 s, so a small file is read by
 * an exec: its SHA-256 on the first line, then its bytes in base64. What arrives is used only when it has that
 * checksum; anything else (too large, a failed exec, output cut short) is read by the Files API as before.
 */
export async function readSmall(run: (script: string) => Promise<{ status: number; output: string }>, read: (path: string) => Promise<Buffer>, path: string, limit = SMALL_BUNDLE_BYTES): Promise<Buffer> {
  const file = `'${path.replaceAll("'", `'\\''`)}'`;
  const began = performance.now();
  const said = (how: string, data: Buffer): Buffer => (mark("export:read", { how, bytes: data.length, ms: Math.round(performance.now() - began) }), data);
  try {
    const ran = await run(`[ "$(wc -c < ${file})" -le ${limit} ] || exit 7; sha256sum < ${file} | cut -d' ' -f1; base64 < ${file}`);
    if (ran.status === 0) {
      const at = ran.output.indexOf("\n");
      const data = Buffer.from(ran.output.slice(at + 1).replace(/\s+/g, ""), "base64");
      if (at > 0 && createHash("sha256").update(data).digest("hex") === ran.output.slice(0, at).trim()) return said("exec", data);
    }
  } catch {}
  return said("files", await read(path));
}

/** An export's three ways into a sandbox: the daemon on the held connection, one exec for the bundle, and for its bytes an exec when it is small, the Files API otherwise. */
export function farOf(box: Pick<Box, "id" | "environment">, slug: string): Far & { close(): Promise<void> } {
  const target = targetOf(box, slug);
  const ask = async <T>(route: string): Promise<T> => {
    const answer = await connectionTo(target).request<T>(route, {}, { timeoutMs: 60_000 });
    if (answer.status !== 200) throw new Error(`the sandbox's daemon answered ${route} with ${answer.status}`);
    return answer.reply;
  };
  return {
    sandboxId: box.id,
    async snapshot() {
      const reply = await ask<{ where: { generation: number }; leftOut?: string[] }>("/snapshot");
      return { generation: reply.where.generation, leftOut: reply.leftOut ?? [] };
    },
    run: script => execOnce(target, script, { cwd: target.projectDir }),
    read: path => readSmall(script => execOnce(target, script), path => downloadFile(target, path), path),
    close: async () => void (await ask("/close")),
  };
}

/**
 * A sandbox reached by its name alone (W13): no fact about it is read from a checkout. The platform says which
 * sandbox has the name; the sandbox's own seed record says where its workspace is. From any directory.
 */
export async function attachByName(environmentId: string, wanted: string): Promise<Attached> {
  const found = (await liveSandboxes(environmentId)).filter(box => box.name === wanted || box.id === wanted);
  if (found.length !== 1) throw new Error(found.length ? `More than one live sandbox answers to ${wanted}.` : `No sandbox named ${wanted} is running in this environment.`);
  return attachById(environmentId, found[0]!.id, found[0]!.name ?? wanted);
}

/** What attaching to a sandbox finds: where its workspace is, and what its seed recorded. */
export interface Attached {
  target: SandboxTarget;
  name: string;
  branch?: string;
  seededFrom?: { host: string; path: string };
}

/**
 * `attachByName` for a caller that already holds the sandbox's id (it has just listed the environment's sandboxes,
 * or was handed one): no query of the platform, only the one read of the sandbox's own record through the Files API.
 * `name` is what to call it in the answer and in an error; the id when none is given.
 */
export async function attachById(environmentId: string, sandboxId: string, name: string = sandboxId, read: typeof downloadFile = downloadFile): Promise<Attached> {
  const record = JSON.parse((await read({ sandboxId, environmentId }, `${WORK_DIR}/.rlocal/seed.json`)).toString("utf8")) as { projectDir?: string; branch?: string; target?: { host: string; path: string } };
  if (!record.projectDir) throw new Error(`Sandbox ${name} does not say where its workspace is (it was not seeded on the workspace path).`);
  return { target: { sandboxId, environmentId, projectDir: record.projectDir }, name, ...(record.branch ? { branch: record.branch } : {}), ...(record.target ? { seededFrom: record.target } : {}) };
}

/** What the daemon says of a command it ran in a workspace (`/run`; src/workspace-server.ts). */
export interface RunReply {
  name?: string;
  exitCode?: number;
  output: string;
  /** Still running when the call's limit passed: ask again by name. */
  running?: boolean;
  /** No result and no process: whether it ran to its end is not known. */
  unknown?: boolean;
  /** A `once` command that had already been started: this is that run's standing, nothing was started. */
  recorded?: boolean;
  ranOn?: number;
  error?: string;
  buildFailed?: unknown;
}

/**
 * Runs a command in a sandbox's workspace through its daemon, on the held connection. With `once`, the command is
 * started at most once under that name however often it is asked for: by a later call, by another process, or by
 * this connection sending the request again after its stream dropped (the request keeps its id, and the daemon
 * keeps the run by its name on the sandbox's disk). A second ask reports the first run and says `recorded`.
 */
export async function runIn(target: SandboxTarget, request: { command?: string; once?: string; name?: string; service?: string; timeoutSec?: number; rerun?: boolean }, via: Pick<ReturnType<typeof connectionTo>, "request"> = connectionTo(target)): Promise<RunReply> {
  const limit = request.timeoutSec ?? 120;
  const body = { ...(request.command ? { command: request.command } : {}), ...(request.once ? { once: request.once } : {}), ...(request.name ? { name: request.name } : {}), ...(request.rerun ? { rerun: true } : {}), in: request.service ? { service: request.service } : { workspace: true }, timeoutSec: limit };
  const answer = await via.request<RunReply>("/run", body, { timeoutMs: (limit + 60) * 1000 });
  if (answer.status !== 200) throw new Error(`the sandbox's daemon answered /run with ${answer.status}${(answer.reply as { error?: string } | undefined)?.error ? `: ${(answer.reply as { error?: string }).error}` : ""}`);
  return answer.reply;
}

/**
 * The arguments of `rlocal sandbox run [--once <name>] [--name <name>] [--service <key>] [--timeout <sec>] [--rerun] [--] <command>`,
 * as the CLI's sandbox verb leaves them (its own flags, `--box` among them, already taken out). The command is what
 * follows `--`, or what is left. One word is a shell line as given; several are quoted so that each stays one word.
 */
export function parseRunArgs(args: string[]): NonNullable<Parameters<typeof runIn>[1]> {
  const request: { command?: string; once?: string; name?: string; service?: string; timeoutSec?: number; rerun?: boolean } = {};
  const words: string[] = [];
  const value = (flag: string, at: number): string => {
    const given = args[at];
    if (given === undefined || given === "--") throw new Error(`${flag} takes a value`);
    return given;
  };
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "--once") request.once = value(arg, (index += 1));
    else if (arg === "--name") request.name = value(arg, (index += 1));
    else if (arg === "--service") request.service = value(arg, (index += 1));
    else if (arg === "--timeout") {
      const seconds = Number(value(arg, (index += 1)));
      if (!(seconds >= 1 && seconds <= 3600)) throw new Error("--timeout takes seconds, 1 to 3600");
      request.timeoutSec = seconds;
    } else if (arg === "--rerun") request.rerun = true;
    else if (arg.startsWith("--")) throw new Error(`Unknown option "${arg}" for sandbox run. Put the command after --.`);
    else words.push(arg);
  }
  words.push(...args.slice(index));
  const quote = (word: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
  if (words.length) request.command = words.length === 1 ? words[0]! : words.map(quote).join(" ");
  if (!request.command && !request.once && !request.name) throw new Error("sandbox run takes a command: rlocal sandbox run [--box <fork>] [--once <name>] -- <command>");
  return request;
}

/**
 * `runIn` for a command line (`rlocal sandbox run [--box <fork>] [--once <name>] -- <command>`): the command's
 * output is printed as it was, and the exit code is the command's (124 while it is still running at the limit, 125
 * when the daemon could not run it or cannot say how it ended). The held connections are closed.
 */
export async function sandboxRunCommand(loaded: Pick<Loaded, "state" | "plan">, flags: Partial<SandboxFlags>, request: Parameters<typeof runIn>[1]): Promise<number> {
  try {
    const saved = readRecord(loaded.state.dir);
    if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
    const box = pickBox(saved, flags.box);
    const reply = await runIn(targetOf(box, loaded.plan.slug), request);
    if (reply.output) process.stdout.write(reply.output.endsWith("\n") ? reply.output : `${reply.output}\n`);
    const called = c.bold(reply.name ?? request.once ?? request.name ?? "the command");
    if (reply.recorded) out(`${sym.ok} ${c.dim(`${called} was already started in ${box.name ?? box.id.slice(0, 8)}; it was not started again${reply.exitCode !== undefined ? ` (it exited ${reply.exitCode})` : ""}`)}`);
    if (reply.running) out(`${sym.warn} ${c.dim(`${called} is still running; ask again with the same name for its result`)}`);
    if (reply.error || reply.buildFailed) out(`${sym.warn} ${c.dim(reply.error ?? "the build of this generation failed; nothing was run")}`);
    if (reply.unknown) out(`${sym.warn} ${c.dim(`${called} has no result and no process: whether it ran to its end is not known`)}`);
    return reply.exitCode ?? (reply.running ? 124 : 125);
  } finally {
    disconnectAll();
  }
}

/**
 * Exports a sandbox's work into this checkout's repository, once, and says what moved. A library call: it leaves
 * the process's held connections as they are (a tool server calls it while its own requests are in flight on them,
 * and one that was relayed from inside the sandbox still has its reply to send). A command that ends after it
 * calls `sandboxExportCommand`.
 */
export async function sandboxExport(loaded: Pick<Loaded, "state" | "plan" | "evaluated">, flags: Partial<SandboxFlags> = {}, far: typeof farOf = farOf): Promise<Exported> {
  const saved = readRecord(loaded.state.dir);
  if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
  const box = pickBox(saved, flags.box);
  const exported = await exportOnce(far(box, loaded.plan.slug), loaded.evaluated.root);
  for (const line of exportLines(box, exported)) out(line);
  return exported;
}

/** `sandboxExport` for a command line: the process is done after it, so its held connections are closed. Exit 0 when complete. */
export async function sandboxExportCommand(loaded: Loaded, flags: Partial<SandboxFlags> = {}): Promise<number> {
  try {
    return (await sandboxExport(loaded, flags)).complete ? 0 : 1;
  } finally {
    disconnectAll();
  }
}

function exportLines(box: Pick<Box, "id" | "name">, exported: Exported): string[] {
  const refs = Object.keys(exported.updated);
  return [
    exported.complete
      ? `${sym.ok} work of sandbox ${c.bold(box.name ?? box.id.slice(0, 8))} is in this repository ${c.dim(`as of its generation ${exported.generation}${refs.length ? `: ${refs.join(", ")}` : " (nothing new)"}${exported.bytes ? `; ${kb(exported.bytes)} in ${duration(exported.ms)}` : ""}`)}`
      : `${sym.warn} work of sandbox ${c.bold(box.name ?? box.id.slice(0, 8))} could NOT be brought into this repository ${c.dim(`(${exported.why ?? "unknown"})`)}`,
    ...Object.entries(exported.moved).map(([from, to]) => `${sym.ok} ${c.dim(`${from} is no longer a branch of the sandbox (deleted, renamed or rewritten there); its last exported tip is kept at ${to}`)}`),
    ...exported.leftOut.map(path => `${sym.warn} ${c.dim(`${path} was not exported: an untracked file that by its name holds secrets is never made into a commit`)}`),
  ];
}

/**
 * Destroys one raildev sandbox. On the workspace path its work is exported first; the platform is told `discard`
 * (no capture of the disk) ONLY when that export is verified complete with nothing changed after the final snapshot.
 * Otherwise the destroy is sent without it, and the platform captures the disk before it tears the machine down
 * (kept 7 days; `captureOnTeardown` was set at create). Nothing is stranded either way.
 */
async function destroyBox(loaded: Loaded, box: Pick<Box, "id" | "name" | "environment">, options: { say?: boolean } = {}): Promise<void> {
  const began = performance.now();
  const safe = await exportForDestroy(farOf(box, loaded.plan.slug), loaded.evaluated.root).catch(error => ({ verified: false, complete: false, generation: 0, updated: {}, moved: {}, leftOut: [], bytes: 0, ms: 0, why: error instanceof Error ? error.message.split("\n")[0] : String(error) }) as Exported & { verified: boolean });
  mark("destroy:exported", { box: box.id, verified: safe.verified, ms: Math.round(performance.now() - began) });
  if (options.say !== false) {
    for (const line of exportLines(box, safe)) out(line);
    if (!safe.verified) out(`${sym.warn} ${c.dim(`not verified to be complete in this repository (${safe.why ?? "unknown"}): the platform captures the sandbox's disk before destroying it, and keeps the capture 7 days as teardown.${box.id}`)}`);
  }
  disconnect(targetOf(box, loaded.plan.slug));
  await destroySandbox(box.id, box.environment!, { discard: safe.verified });
}

export async function sandboxDestroy(loaded: Loaded, flags: Partial<SandboxFlags> = {}): Promise<void> {
  // A command that is done holds no stream to a sandbox: an open one would keep this process from ending.
  try {
    return await sandboxDestroyHeld(loaded, flags);
  } finally {
    disconnectAll();
  }
}

// ---- a destroyed sandbox's record is closed only when the sandbox is gone (invariant I5) ----------
//
// The platform acknowledges a destroy at once and can take minutes to act on it, so the destroy never waits. What it
// leaves is rlocal's own record of the sandbox, moved out of the checkout's record (which names what runs) into a
// list beside it, in the state "destroying". An entry is closed, which is the only way it leaves the list, when the
// platform says there is no such sandbox any more: asked once as the destroy ends, and again by every later
// `sandbox up`, `fork` and `destroy` of this checkout. A question that could not be asked closes nothing.

export interface Destroying {
  id: string;
  name?: string;
  label?: string;
  environment: string;
  askedAt: string;
}

const destroyingName = (target: Target = backend.target): string => savedName(target).replace(/\.json$/, ".destroying.json");

/** The sandboxes of a checkout whose destroy was acknowledged and that the platform has not yet been seen without. */
export function readDestroying(stateDir: string, target: Target = backend.target): Destroying[] {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, destroyingName(target)), "utf8")) as { destroying?: Destroying[] };
    return Array.isArray(parsed.destroying) ? parsed.destroying.filter(entry => entry && typeof entry.id === "string" && typeof entry.environment === "string") : [];
  } catch {
    return [];
  }
}

function writeDestroying(loaded: Loaded, list: Destroying[]): void {
  const file = loaded.state.path(destroyingName());
  if (list.length === 0) rmSync(file, { force: true });
  else loaded.state.write(destroyingName(), `${JSON.stringify({ kind: "rlocal.destroying", destroying: list }, null, 2)}\n`);
}

/**
 * Which entries may be closed, given what the platform said of each: `true` it has no such sandbox, `false` it still
 * has it, `undefined` it could not be asked. Only `true` closes. Pure.
 */
export function closeGone(list: Destroying[], gone: (id: string) => boolean | undefined): { open: Destroying[]; closed: Destroying[] } {
  const closed = list.filter(entry => gone(entry.id) === true);
  return { open: list.filter(entry => !closed.includes(entry)), closed };
}

/** Adds sandboxes whose destroy the platform has just acknowledged. Called before their entry leaves the checkout's record. */
function noteDestroying(loaded: Loaded, boxes: Array<Pick<Box, "id" | "name"> & { label?: string }>, environment: string): void {
  const now = readDestroying(loaded.state.dir);
  const askedAt = new Date().toISOString();
  for (const box of boxes) if (box.id && !now.some(entry => entry.id === box.id)) now.push({ id: box.id, ...(box.name ? { name: box.name } : {}), ...(box.label ? { label: box.label } : {}), environment, askedAt });
  writeDestroying(loaded, now);
}

/**
 * Asks the platform, once and for at most a few seconds, about every sandbox still listed as destroying, and closes
 * those it no longer has. Never throws and never waits for a teardown: what is still there stays listed.
 */
async function closeDestroyed(loaded: Loaded): Promise<{ open: Destroying[]; closed: Destroying[] }> {
  const list = readDestroying(loaded.state.dir);
  if (list.length === 0) return { open: [], closed: [] };
  const said = new Map<string, boolean | undefined>();
  await Promise.all(list.map(async entry => {
    const answer = await Promise.race([
      // Gone is the platform's own answer only: no such sandbox (said as nothing, or as "not found"), or a final state.
      readSandbox(entry.id, entry.environment).then(found => !found || /^(DESTROYED|DELETED)$/.test(found.status), error => (/not found/i.test(String(error)) ? true : undefined)),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 8000).unref()),
    ]);
    said.set(entry.id, answer);
  }));
  const result = closeGone(list, id => said.get(id));
  // Entries another process added meanwhile are kept: only what this call saw gone is taken out.
  writeDestroying(loaded, readDestroying(loaded.state.dir).filter(entry => !result.closed.some(closed => closed.id === entry.id)));
  mark("destroy:closed", { closed: result.closed.length, open: result.open.length });
  return result;
}

/** What a destroy says of its records once the platform has been asked. Pure. */
export function destroyingSaid(result: { open: Destroying[]; closed: Destroying[] }): string {
  const names = (list: Destroying[]) => list.map(entry => entry.label ?? entry.name ?? entry.id.slice(0, 8)).join(", ");
  if (result.open.length === 0) return result.closed.length ? `the platform no longer lists ${result.closed.length === 1 ? "it" : "them"}: ${result.closed.length === 1 ? "its record is" : "their records are"} closed` : "";
  return `the platform acknowledged the destroy and still lists ${names(result.open)} (a teardown can take minutes): ${result.open.length === 1 ? "its record is" : "their records are"} kept as "destroying" and closed when the platform no longer has ${result.open.length === 1 ? "it" : "them"}; the next rlocal sandbox command of this checkout asks again`;
}

/**
 * `--box` on a destroy names ONE fork. Naming the base there (the word, or the base's own id) used to fall through to
 * the branch that destroys the base and every fork and removes the record: asked for one thing, it took everything.
 * It is refused before anything is touched, with what would do that if it is what is wanted. Pure.
 */
export function destroyBoxRefusal(box: string | undefined, baseId: string | undefined): string | undefined {
  const asked = (box ?? "").trim();
  if (!asked || (asked !== "base" && asked !== baseId)) return undefined;
  return "Nothing was destroyed: the base is not a fork. --box names one fork to destroy; `rlocal sandbox destroy` with no --box destroys the base and its forks.";
}

async function sandboxDestroyHeld(loaded: Loaded, flags: Partial<SandboxFlags> = {}): Promise<void> {
  const saved = readSaved(loaded);
  if (!saved) {
    out(c.dim("No sandbox recorded for this project."));
    const left = destroyingSaid(await closeDestroyed(loaded));
    if (left) out(c.dim(`  Destroyed earlier: ${left}.`));
    return;
  }
  const said = async (): Promise<void> => {
    const left = destroyingSaid(await closeDestroyed(loaded));
    if (left) out(c.dim(`  ${left[0]!.toUpperCase()}${left.slice(1)}.`));
  };
  const refused = flags.keep ? undefined : destroyBoxRefusal(flags.box, saved.id);
  if (refused) throw new Error(refused);
  // Every sandbox this file makes is in an environment; a record without one cannot be acted on (nothing is asked of another platform).
  const environment = saved.environment;
  if (!environment) throw new Error("Nothing was destroyed: this checkout's record of its sandbox names no environment, so the platform cannot be asked. Remove the sandbox in the dashboard, then delete the record.");
  if (flags.keep) {
    // Keep one fork, destroy the others. Each destroy is asked for and acknowledged; none is waited for, because the
    // platform can take minutes to act on one (docs/ubersandbox-scope.md, O1) and the person has their answer already.
    const kept = pickBox(saved, flags.keep) as ForkRecord;
    if (kept.id === saved.id) throw new Error("--keep takes the fork to keep; the base sandbox is always kept.");
    const others = (saved.forks ?? []).filter(fork => fork.id !== kept.id);
    const failed: string[] = [];
    await Promise.all(others.map(async fork => {
      try {
        await destroyBox(loaded, { ...fork, environment });
      } catch (error) {
        failed.push(`${fork.label}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
      }
    }));
    const gone = others.filter(fork => !failed.some(line => line.startsWith(`${fork.label}:`)));
    noteDestroying(loaded, gone, environment);
    updateSaved(loaded, now => ({ ...now, home: kept.id, forks: (now.forks ?? []).filter(fork => !gone.some(other => other.id === fork.id)).map(fork => (fork.id === kept.id ? { ...fork, kept: true } : fork)) }));
    out(`${sym.ok} home is now ${c.bold(kept.name ?? kept.label)}: a call that names no sandbox acts there. ${c.dim(`Its work is on branch ${workBranch(kept)}; the base (${saved.name ?? saved.id.slice(0, 8)}) stays until it idles out.`)}`);
    forgetSync(loaded, gone.map(fork => fork.id));
    out(`${sym.ok} kept fork ${c.bold(kept.label)} ${c.dim(kept.id)}; ${gone.length} other fork(s) destroyed with their volume forks${gone.length ? c.dim(` (${gone.map(fork => fork.label).join(", ")})`) : ""}`);
    await said();
    if (failed.length) throw new Error(`Could not destroy ${failed.length} fork(s), which are still recorded:\n${failed.join("\n")}`);
    return;
  }
  if (flags.box) {
    const fork = pickBox(saved, flags.box) as ForkRecord;
    mark("destroy:request", { box: fork.id });
    await destroyBox(loaded, { ...fork, environment });
    mark("destroy:acknowledged", { count: 1 });
    noteDestroying(loaded, [fork], environment);
    writeSaved(loaded, { ...saved, forks: (saved.forks ?? []).filter(candidate => candidate.id !== fork.id) });
    forgetSync(loaded, [fork.id]);
    out(`${sym.ok} fork ${c.bold(fork.label)} ${c.dim(fork.id)} destroyed, with its volume forks`);
    await said();
    return;
  }
  const ids = [saved.id, ...(saved.forks ?? []).map(fork => fork.id)].filter(Boolean);
  if (saved.ledger) {
    // The project is rlocal's own: take the sandboxes and the project with it. Deleting an environment takes its captures
    // too, so on the workspace path each sandbox's work is exported first, and the deletion is refused if one could not be.
    if (saved.environment) {
      for (const box of [saved, ...(saved.forks ?? [])].filter(each => each.id)) {
        const exported = await exportOnce(farOf({ id: box.id, environment: saved.environment }, loaded.plan.slug), loaded.evaluated.root).catch(error => ({ complete: false, why: String(error instanceof Error ? error.message : error).split("\n")[0] }) as Exported);
        // A sandbox that is already gone has nothing more to give; one that runs and could not be exported is not deleted.
        if (!exported.complete && (await stillThere(box.id, saved.environment).catch(() => true))) throw new Error(`The work of sandbox ${box.name ?? box.id} could not be brought into this repository (${exported.why ?? "unknown"}), and deleting its project would delete it for good, captures included. Nothing was destroyed; try again.`);
        disconnect(targetOf({ id: box.id, environment: saved.environment }, loaded.plan.slug));
      }
    }
    const cleaned = await cleanup(saved.ledger);
    // The project is deleted with everything in it, and the listing that would show each sandbox gone went with it:
    // these records are closed on the acknowledgement of the project's deletion, and that is said.
    rmSync(savedPath(loaded), { force: true });
    forgetSync(loaded, ids);
    out(`${sym.ok} sandbox ${c.bold(saved.id || "(none)")} destroyed${saved.forks?.length ? ` with ${saved.forks.length} fork(s)` : ""}, raildev project ${c.bold(cleaned.project)} deleted`);
    out(c.dim("  Their records are closed on the project's deletion being acknowledged: the project and its listing are gone, so no later look can show each sandbox gone."));
    return;
  }
  // Every sandbox at once: each destroy is its own request and none waits on another.
  await Promise.all(ids.map(async id => {
    mark("destroy:request", { box: id });
    await destroyBox(loaded, { ...[saved, ...(saved.forks ?? [])].find(box => box.id === id)!, environment });
  }));
  mark("destroy:acknowledged", { count: ids.length });
  noteDestroying(loaded, [saved, ...(saved.forks ?? [])].filter(box => box.id), environment);
  rmSync(savedPath(loaded), { force: true });
  forgetSync(loaded, ids);
  out(`${sym.ok} sandbox ${c.bold(saved.id)} destroyed${saved.forks?.length ? ` with ${saved.forks.length} fork(s)` : ""}`);
  await said();
}

export function sandboxStatus(loaded: Loaded): void {
  const saved = readSaved(loaded);
  if (!saved) {
    out(c.dim("No sandbox recorded for this project. Create one with: rlocal sandbox up"));
    return;
  }
  const listed = listSandboxes(loaded.evaluated.root, saved);
  const info = listed.find(sandbox => sandbox.id === saved.id);
  out(`sandbox ${c.bold(saved.id)}  ${info ? c.green(info.status) : c.red("not found")}  ${c.dim(sizeWords(saved.size))}`);
  out(table(Object.entries(saved.domains).map(([name, domain]) => [c.bold(name), c.cyan(`https://${domain.split("@")[0]}`)])));
  for (const fork of saved.forks ?? []) {
    const state = listed.find(sandbox => sandbox.id === fork.id);
    out(`fork ${c.bold(fork.label)}  ${fork.id}  ${state ? c.green(state.status) : c.red("not found")}`);
    out(table(Object.entries(fork.domains).map(([name, domain]) => [c.bold(name), c.cyan(`https://${domain.split("@")[0]}`)])));
  }
}

function listSandboxes(cwd: string, saved: { project?: string; environment?: string }): SandboxInfo[] {
  const result = railway(["sandbox", "list", "--json", ...scope(saved)], { cwd });
  if (result.status !== 0) throw new Error(`railway sandbox list failed:\n${result.stderr || result.stdout}`);
  const parsed = parseJson<SandboxInfo[] | { sandboxes: SandboxInfo[] }>(result.stdout);
  return Array.isArray(parsed) ? parsed : parsed.sandboxes;
}

// The remote rlocal has no terminal, so say whether this one wants colour.
function colour(): string {
  return process.env.NO_COLOR || !process.stdout.isTTY ? "NO_COLOR=1" : "FORCE_COLOR=1";
}

function quote(arg: string): string {
  return /^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function kb(bytes: number): string {
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}
