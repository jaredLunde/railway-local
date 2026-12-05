import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, findConfigFile } from "./evaluate.ts";
import { projectSlug } from "./graph.ts";
import type { ProjectDefinition } from "./graph.ts";
import type { Loaded } from "./load.ts";
import { planLocal } from "./plan.ts";
import { AS_IS_HEADER, AS_IS_VALUE, dashboardOrigins } from "./preview-headers.ts";
import type { LocalPlan, Slice } from "./plan.ts";
import { FORK_BUSY, cleanup, createProject, createSandbox, deleteTemplate, destroySandbox, environmentVolumes, listTemplates, markPending, raildevCli, readSandbox, recordVm, sandboxRoom, saveTemplate, templateName } from "./raildev.ts";
import type { SandboxFacts, TemplateFacts } from "./raildev.ts";
import { StateDir, readOverrides } from "./state.ts";
import { mark, remoteTimingEnv, shellMark } from "./timing.ts";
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
 * be: a 1 vCPU / 2 GB fork costs its host about 0.7 GB running Postgres on real data, about 1.4 GB running an api slice (docs/ubersandbox-scope.md, O1 and O6).
 */
export const SANDBOX_SIZES = { small: { cpu: 1, memoryGB: 2 }, medium: { cpu: 2, memoryGB: 4 }, large: { cpu: 4, memoryGB: 8 } } as const;
export type SandboxSize = keyof typeof SANDBOX_SIZES;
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
  if (!name || name === "base" || name === saved.id) return saved;
  const fork = saved.forks?.find(candidate => candidate.label === name || candidate.id === name);
  if (!fork) throw new Error(`No fork named "${name}". Forks: ${saved.forks?.map(candidate => candidate.label).join(", ") || "none"}.`);
  return { ...fork, project: fork.project ?? saved.project, environment: fork.environment ?? saved.environment };
}

const WARNING = /^Warning: Railway sandboxes are experimental.*\n/m;

/** Runs a shell command in the sandbox, streaming its output. */
export function execStreaming(cwd: string, saved: Box, command: string, input?: Buffer, sink: (text: string) => void = text => void process.stdout.write(text)): Promise<number> {
  return new Promise(resolve => {
    const began = performance.now();
    const child = spawn(backend.bin, ["sandbox", "exec", "--id", saved.id, ...scope(saved), "--", command], { cwd, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], env: backend.env });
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
export function execIn(cwd: string, saved: Box, command: string, options: { input?: Buffer; timeoutMs?: number } = {}): Promise<{ status: number; output: string }> {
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

/** The command line that runs rlocal inside the sandbox, from the project's directory there. */
export function remoteRlocal(slug: string, args: string[], env: Record<string, string> = {}): string {
  const vars = Object.entries({ NO_COLOR: "1", ...env }).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
  return `cd ${WORK_DIR}/${slug} && ${vars} ${TOOL_DIR}/bin/rlocal ${args.map(quote).join(" ")}`;
}

export const remoteProjectDir = (slug: string): string => `${WORK_DIR}/${slug}`;

function execCapture(cwd: string, saved: Box, command: string, input?: Buffer): { status: number; output: string } {
  const result = railway(["sandbox", "exec", "--id", saved.id, ...scope(saved), "--", command], { cwd, input });
  return { status: result.status, output: `${result.stdout}${result.stderr}`.replace(WARNING, "") };
}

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

const syncFile = (loaded: Loaded): string => loaded.state.path(savedName().replace(/\.json$/, ".sync.json"));

function readSync(loaded: Loaded): SyncState {
  try {
    return JSON.parse(readFileSync(syncFile(loaded), "utf8")) as SyncState;
  } catch {
    return {};
  }
}

function tarball(directory: string, excludes: string[], only?: string[]): Buffer {
  const args = only ? ["-czf", "-", "-C", directory, "--null", "-T", "-"] : ["-czf", "-", ...excludes.flatMap(pattern => ["--exclude", pattern]), "--exclude", ".DS_Store", "-C", directory, "."];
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

// Makes the remote directory match the local one, except for `.railway/local`:
// that is rlocal's state inside the sandbox (generated database passwords
// among it), and the data volumes there depend on it.
//
// The first sync to a sandbox replaces the directory. Later ones send only
// what changed since, and only if the sandbox still holds exactly what was
// sent last (a marker file there carries that sync's digest); anything else
// falls back to replacing the directory.
function upload(loaded: Loaded, saved: Box, local: string, remote: string, excludes: string[]): Uploaded {
  const cwd = loaded.evaluated.root;
  const started = performance.now();
  const state = readSync(loaded);
  const current = manifestOf(local, excludes);
  const digest = manifestDigest(current);
  const last = state[saved.id]?.[remote];
  const remember = () => {
    const next = readSync(loaded);
    (next[saved.id] ??= {})[remote] = { digest, files: current };
    writeFileSync(syncFile(loaded), JSON.stringify(next));
  };
  const plan = syncPlan(last?.files, current);
  if (!plan.full && last) {
    if (plan.send.length === 0 && plan.remove.length === 0) {
      const same = execCapture(cwd, saved, `[ "$(cat ${remote}/${MARKER} 2>/dev/null)" = "${last.digest}" ]`);
      if (same.status === 0) return { bytes: 0, ms: performance.now() - started, sent: 0, removed: 0, full: false };
    } else {
      const archive = plan.send.length ? tarball(local, excludes, plan.send) : Buffer.alloc(0);
      const removals = plan.remove.map(path => `${remote}/${path}`).map(quote).join(" ");
      const script = [
        `[ "$(cat ${remote}/${MARKER} 2>/dev/null)" = "${last.digest}" ] || exit 42`,
        ...(plan.send.length ? [`tar -xzf - -C ${remote}`] : []),
        ...(removals ? [`rm -f ${removals}`] : []),
        `printf %s ${digest} > ${remote}/${MARKER}`,
      ].join(" && ");
      const result = execCapture(cwd, saved, script, plan.send.length ? archive : undefined);
      if (result.status === 0) {
        remember();
        return { bytes: archive.length, ms: performance.now() - started, sent: plan.send.length, removed: plan.remove.length, full: false };
      }
      if (result.status !== 42) throw new Error(`Sync to ${remote} failed:\n${result.output}`);
    }
  }
  // By list, not by letting tar walk the tree: what is sent is what the rules above chose, secrets left behind.
  const archive = tarball(local, excludes, Object.keys(current).sort());
  const keep = `${remote}.state`;
  const script = [
    `rm -rf ${keep}`,
    `if [ -d ${remote}/.railway/local ]; then mv ${remote}/.railway/local ${keep}; fi`,
    `rm -rf ${remote} && mkdir -p ${remote}`,
    `tar -xzf - -C ${remote}`,
    `if [ -d ${keep} ]; then mkdir -p ${remote}/.railway && mv ${keep} ${remote}/.railway/local; fi`,
    `printf %s ${digest} > ${remote}/${MARKER}`,
  ].join(" && ");
  const result = execCapture(cwd, saved, script, archive);
  if (result.status !== 0) throw new Error(`Upload to ${remote} failed:\n${result.output}`);
  remember();
  return { bytes: archive.length, ms: performance.now() - started, sent: Object.keys(current).length, removed: 0, full: true };
}

const TOOL_EXCLUDES = ["./node_modules", "./.git", "./demo", "./test", "./docs", ".railway/local"];
/** Exported for the follower (src/watch.ts), which sends later changes with the same exclusions. */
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
    await new Promise(resolve => setTimeout(resolve, 1000));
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

/** What the machine says it is, from inside. */
function measure(cwd: string, box: Box): { cpu: number; memoryMb: number } | undefined {
  const facts = execCapture(cwd, box, `echo "$(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"`);
  const match = /(\d+) (\d+)\s*$/.exec(facts.output.trim());
  return facts.status === 0 && match ? { cpu: Number(match[1]), memoryMb: Number(match[2]) } : undefined;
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

/** Where the environment snapshot is kept in the sandbox: under rlocal's state, which a sync never replaces. */
const snapshotPath = (slug: string): string => `${remoteProjectDir(slug)}/.railway/local/environment.snapshot.json`;

/**
 * Forked data brings its own passwords: a Postgres volume keeps the one it was
 * initialised with. The rlocal inside learns them the way rlocal does anywhere
 * (`--from-environment`): the environment the data came from is read here,
 * where the token is, and handed over as a snapshot file, over stdin, mode
 * 0600. `--truth file` keeps the plan the project's own file; only the mounted
 * data's credentials come from the snapshot. Returns, per forked service, the
 * NAMES of the credentials the environment supplies. Never a value.
 */
async function handOverEnvironment(loaded: Loaded, saved: Saved, box: Box): Promise<Record<string, string[]> | undefined> {
  const names = Object.keys(saved.volumes ?? {});
  if (names.length === 0 || !saved.environment || backend.target !== "raildev") return undefined;
  const { clientFor, fetchEnvironment, toProject } = await import("./environment.ts");
  const { gql, endpoint } = await clientFor("raildev");
  const facts = await fetchEnvironment({ ...(saved.project ? { project: saved.project } : {}), environment: saved.environment }, gql, endpoint);
  const file = snapshotPath(loaded.plan.slug);
  const result = execCapture(loaded.evaluated.root, box, `mkdir -p ${dirname(file)} && umask 077 && cat > ${file} && chmod 600 ${file}`, Buffer.from(JSON.stringify(facts)));
  if (result.status !== 0) throw new Error(`Could not hand the environment's snapshot to rlocal in the sandbox (exit ${result.status}).`);
  const whole = planInSandbox(loaded.evaluated.project, loaded.evaluated.root);
  const theirs = toProject(facts).credentials;
  const adopted: Record<string, string[]> = {};
  for (const name of names) {
    const generated = Object.entries(whole.services.find(candidate => candidate.name === name)?.env ?? {}).filter(([, entry]) => entry.origin === "generated").map(([variable]) => variable);
    adopted[name] = generated.filter(variable => typeof theirs[name]?.[variable] === "string" && theirs[name]![variable] !== "");
  }
  return adopted;
}

/** Syncs rlocal and the project into a sandbox and runs `rlocal up` there. */
async function bringUp(loaded: Loaded, box: Box, rlocalArgs: string[], sink?: (text: string) => void, saved?: Saved): Promise<number> {
  const cwd = loaded.evaluated.root;
  const say = sink ? (text = "") => sink(`${text}\n`) : out;
  const tool = join(dirname(fileURLToPath(import.meta.url)), "..");
  mark("bringup:start", { box: box.id });
  const toolUpload = upload(loaded, box, tool, TOOL_DIR, TOOL_EXCLUDES);
  mark("sync:tool", { box: box.id, ms: Math.round(toolUpload.ms), bytes: toolUpload.bytes, sent: toolUpload.sent, full: toolUpload.full });
  const projectUpload = upload(loaded, box, cwd, remoteProjectDir(loaded.plan.slug), PROJECT_EXCLUDES);
  mark("sync:project", { box: box.id, ms: Math.round(projectUpload.ms), bytes: projectUpload.bytes, sent: projectUpload.sent, full: projectUpload.full });
  const what = (sync: Uploaded) => (sync.full ? `whole tree, ${kb(sync.bytes)}` : sync.sent + sync.removed === 0 ? "no changes" : `${sync.sent} changed, ${sync.removed} removed, ${kb(sync.bytes)}`);
  say(`${sym.ok} synced rlocal ${c.dim(`(${what(toolUpload)})`)} and the project ${c.dim(`(${what(projectUpload)}) in ${duration(toolUpload.ms + projectUpload.ms)}`)}`);
  let environmentArgs: string[] = [];
  if (saved?.volumes && Object.keys(saved.volumes).length) {
    const adopted = await handOverEnvironment(loaded, saved, box);
    mark("environment:handed-over", { box: box.id });
    if (adopted) {
      // The file stays the truth and every code service is built from the working tree, as without a snapshot.
      const tree = planInSandbox(loaded.evaluated.project, loaded.evaluated.root).services.filter(service => service.build).map(service => service.name);
      environmentArgs = ["--from-environment", snapshotPath(loaded.plan.slug), "--truth", "file", ...(tree.length ? ["--tree", tree.join(",")] : [])];
      for (const [name, names] of Object.entries(adopted)) {
        if (saved.volumes[name]) saved.volumes[name]!.credentials = names;
        say(names.length ? `${sym.ok} ${c.bold(name)} ${c.dim(`uses the credentials its data was created with (${names.join(", ")}, from the environment; values not shown)`)}` : `${sym.warn} ${c.bold(name)} ${c.dim("the environment's service has none of the generated credentials; the fork may refuse rlocal's own")}`);
      }
    }
  }

  // The dashboard this sandbox is looked at from may frame its addresses, unless the app's own headers were asked for (src/preview-headers.ts).
  const framing = saved?.previewHeaders === "app" ? [] : dashboardOrigins(backend.target);
  say(framing.length ? `${sym.ok} preview ${c.dim(`framing allowed for the Railway dashboard (${framing.join(", ")}) on this sandbox's addresses, and for nothing else; --preview-headers app serves each app's own headers`)}` : `${sym.ok} preview ${c.dim("each app's own frame headers are served, as in production (--preview-headers app); --preview-headers dashboard lets the dashboard frame them")}`);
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
  const scale = box.size && box.size.cpu >= 4 ? 2 : box.size && box.size.cpu >= 2 ? 3 : 6;
  const command = `${shellMark("remote:shell")}cd ${remoteProjectDir(loaded.plan.slug)} && ${install}${shellMark("remote:deps-ready")}${remoteTimingEnv()}RLOCAL_START_TIMEOUT_SCALE=${scale} ${sink ? "NO_COLOR=1" : colour()} ${TOOL_DIR}/bin/rlocal up ${[...domains, ...environmentArgs, ...rlocalArgs].map(quote).join(" ")}`;
  say(c.dim(`  running rlocal up inside the sandbox`));
  say();
  mark("remote:exec-start", { box: box.id });
  const status = await execStreaming(cwd, box, command, undefined, sink);
  mark("remote:exec-end", { box: box.id, status });
  return status;
}

export async function sandboxUp(loaded: Loaded, flags: SandboxFlags, rlocalArgs: string[]): Promise<number> {
  const cwd = loaded.evaluated.root;
  let saved = readSaved(loaded);
  mark("sandbox-up:start");

  if (flags.box) {
    // A fork that already exists: sync the tree into it and bring the slice up there.
    if (!saved?.id) throw new Error("No sandbox for this project. Create one with: rlocal sandbox up");
    const box = pickBox(saved, flags.box);
    const args = forkUpArgs(saved, rlocalArgs);
    out(`${sym.ok} sandbox ${c.bold(box.id)} ${c.dim(`reused (${flags.box})`)}`);
    const status = await bringUp(loaded, box, args, undefined, saved);
    if (status === 0) reachable(box, flags.idleMinutes);
    return status;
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

  const template = flags.template ? templateName(flags.template) : undefined;
  if (template && saved?.id && saved.template !== template) {
    throw new Error(`This project already runs in sandbox ${saved.id}${saved.template ? `, started from template ${saved.template}` : ""}. A template starts a new sandbox: destroy this one first (rlocal sandbox destroy), or start from the template in another checkout.`);
  }
  if (template && !saved?.id) {
    if (backend.target !== "raildev") throw new Error("Starting from a template needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
    if (Object.keys(flags.volumes ?? {}).length) throw new Error(`Template ${template} brings the data it was saved with: each sandbox started from it gets its own fork of those volumes. --volume cannot be combined with it.`);
  }

  const wantedForks = Object.entries(flags.volumes ?? {}).filter(([, how]) => how === "fork").map(([name]) => name);
  /** What the template says about itself, once a sandbox started from it can be asked. */
  let restored: TemplateInside | undefined;
  if (!saved?.id) {
    const home = saved ?? flags;
    // One published domain per public service, each on its own router port.
    const prefixes = domainPrefixes(loaded);
    const portOf = new Map(prefixes.map((prefix, index) => [prefix, FIRST_PORT + index]));
    const started = performance.now();
    let info: SandboxInfo;
    let mounted: Saved["volumes"];
    if (backend.target === "raildev") {
      const environment = home.environment!;
      const volumes = template ? [] : await resolveVolumes(loaded, environment, flags.volumes ?? {});
      mark("volumes:resolved", { count: volumes.length });
      const request = { environmentId: environment, idleTimeoutMinutes: flags.idleMinutes, domains: prefixes.map(prefix => ({ prefix, port: portOf.get(prefix)! })), volumes: volumes.map(({ volumeInstanceId, mountPath }) => ({ volumeInstanceId, mountPath })), ...(template ? { template } : {}) };
      const named = toSandboxSize(flags.size);
      const size = named ? { ...SANDBOX_SIZES[named], region: RAILDEV_SIZE.region } : process.env.RLOCAL_SANDBOX_SIZE === "default" ? undefined : RAILDEV_SIZE;
      let asked: Box["requested"];
      const create = async (sized: boolean): Promise<SandboxFacts> => {
        if (saved?.ledger) markPending(saved.ledger, true);
        let made: SandboxFacts | undefined;
        try {
          // The platform answers "Failed to create sandbox. Please try again." while one of its services restarts.
          // That is its own word that nothing was created, so asking again is safe; an error with no answer is not retried.
          for (let attempt = 1; !made; attempt += 1) {
            try {
              mark("create:request", { attempt, sized });
              made = await createSandbox({ ...request, ...(sized && size ? { resources: { cpu: size.cpu, memoryGB: size.memoryGB }, region: size.region } : {}) });
              mark("create:answered", { box: made.id, status: made.status, volumes: made.volumes.length, domains: made.domains.length });
              asked = sized && size ? { cpu: size.cpu, memoryGB: size.memoryGB } : undefined;
            } catch (error) {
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
        saved = { ...saved!, id: made.id, ...(asked ? { requested: asked } : {}) };
        if (!asked) delete saved.requested;
        writeSaved(loaded, saved);
        if (saved.ledger) await recordVm(saved.ledger, made.id);
        const running = await waitRunning(made.id, environment, prefixes.length, 180_000);
        mark("vm:running", { box: made.id, volumes: running.volumes.length, domains: running.domains.length });
        return running;
      };
      let facts: SandboxFacts;
      try {
        try {
          facts = await create(true);
        } catch (first) {
          // A sandbox that fails to boot while the platform redeploys a stacker says nothing about room: ask for the size once more before settling for less.
          if (!size || !/ is FAILED\.|did not reach RUNNING/.test(String(first))) throw first;
          out(c.dim(`  the sandbox did not start (${String(first instanceof Error ? first.message : first).split("\n")[0]}); asking once more`));
          if (saved?.id) await destroySandbox(saved.id, environment).catch(() => {});
          await new Promise(resolve => setTimeout(resolve, 10_000));
          facts = await create(true);
        }
      } catch (error) {
        // "Please try again" is the platform being away, not a lack of room: a smaller sandbox would not have been made either.
        if (!size || /please try again|No template named/i.test(String(error))) throw error;
        // The larger size is a dev-only allowance and needs a stacker with room: fall back to the plan's default.
        out(`${sym.warn} ${c.dim(`a ${size.cpu} vCPU / ${size.memoryGB} GB sandbox was not available (${String(error instanceof Error ? error.message : error).split("\n")[0]}); using the default size`)}`);
        if (saved?.id) await destroySandbox(saved.id, environment).catch(() => {});
        facts = await create(false);
      }
      info = facts;
      if (volumes.length) mounted = Object.fromEntries(volumes.map(volume => [volume.name, { mountPath: volume.mountPath, source: volume.volumeInstanceId, service: volume.name, credentials: [] }]));
      if (template) {
        restored = readTemplateInside(cwd, { id: facts.id, ...(home.project ? { project: home.project } : {}), environment, domains: {} });
        mark("template:read", { box: facts.id, found: Boolean(restored) });
        if (restored && restored.slug !== loaded.plan.slug) {
          await destroySandbox(facts.id, environment).catch(() => {});
          throw new Error(`Template ${template} holds the project "${restored.slug}", not this one ("${loaded.plan.slug}"). The sandbox made from it was destroyed again.`);
        }
        // Only what the platform really mounted counts: each is this sandbox's own fork of the volume the template holds.
        const paths = new Set(facts.volumes.map(volume => volume.mountPath));
        const carried = Object.entries(restored?.volumes ?? {}).filter(([, fork]) => paths.has(fork.mountPath));
        if (carried.length) mounted = Object.fromEntries(carried.map(([name, fork]) => [name, { ...fork, credentials: [] }]));
      }
    } else {
      if (wantedForks.length) await resolveVolumes(loaded, "", flags.volumes ?? {});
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
      ...(home.project ? { project: home.project } : {}),
      ...(home.environment ? { environment: home.environment } : {}),
      domains: domainsOf(loaded, info),
      ...(info.region ? { region: info.region } : {}),
      createdAt: new Date().toISOString(),
      ...(saved?.ledger ? { ledger: saved.ledger } : {}),
      ...(saved?.requested ? { requested: saved.requested } : {}),
      ...(mounted ? { volumes: mounted } : {}),
      ...(template ? { template } : {}),
    };
    const size = measure(cwd, saved);
    mark("vm:reachable", { box: info.id, ok: Boolean(size) });
    if (size) saved.size = size;
    writeSaved(loaded, saved);
    out(`${sym.ok} sandbox ${c.bold(info.id)} ${c.dim(`running in ${info.region ?? "?"} after ${duration(performance.now() - started)}, ${sizeWords(size)}, ${info.domains.length} domains published`)}`);
    if (template) {
      out(`${sym.ok} started from template ${c.bold(template)} ${c.dim(restored ? `(saved ${restored.savedAt.slice(0, 16).replace("T", " ")} UTC from sandbox ${restored.from.slice(0, 8)}): its disk, with the images already built there` : "(not saved by rlocal: its disk as it was, nothing known about what ran on it)")}`);
      for (const [name, fork] of Object.entries(mounted ?? {})) out(`${sym.ok} volume ${c.bold(name)} ${c.dim(`forked from the template's copy of the data, mounted at ${fork.mountPath}; this sandbox's own fork, writes stay in it`)}`);
      // For the state feed inside (src/state-feed.ts, ORIGIN_FILE): which template this machine came from, and what each volume began as.
      execCapture(cwd, saved, `cat > ${WORK_DIR}/.rlocal-origin.json`, Buffer.from(JSON.stringify({ kind: "rlocal.origin", template: { name: template, ...(restored ? { savedAt: restored.savedAt, from: restored.from } : {}), volumes: Object.fromEntries(Object.entries(mounted ?? {}).map(([name, fork]) => [name, { mountPath: fork.mountPath, source: fork.source }])) } })));
      if (restored?.sync) {
        // The disk holds what was last synced into the sandbox the template was saved from: send only what differs from that.
        const sync = readSync(loaded);
        sync[info.id] = restored.sync;
        writeFileSync(syncFile(loaded), JSON.stringify(sync));
      }
      // The machine was started from a disk image: its Docker engine takes a moment to answer.
      mark("template:origin-written", { box: info.id });
      execCapture(cwd, saved, `for i in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 1; done`);
      mark("docker:ready", { box: info.id });
    } else for (const [name, fork] of Object.entries(mounted ?? {})) out(`${sym.ok} volume ${c.bold(name)} ${c.dim(`forked from the environment, mounted at ${fork.mountPath}; writes stay in the sandbox`)}`);
  } else {
    const missing = wantedForks.filter(name => !saved!.volumes?.[name]);
    if (missing.length) throw new Error(`This sandbox was created without a fork of ${missing.join(", ")}: volumes are attached when a sandbox is created. Destroy it (rlocal sandbox destroy) and start again with the volumes you want.`);
    out(`${sym.ok} sandbox ${c.bold(saved.id)} ${c.dim(`reused, ${sizeWords(saved.size)}`)}`);
  }

  // Each stateful service on a fork reads the fork's directory in place of a new volume.
  const mounts = Object.entries(saved.volumes ?? {}).flatMap(([name, fork]) => ["--mount", `${name}=${fork.mountPath}`]);
  // Started from a template with no slice named: the slice the template was running.
  const inner = restored && rlocalArgs.every(arg => arg === "--no-watch") ? [...restored.upArgs, ...rlocalArgs] : rlocalArgs;
  const args = [...mounts, ...inner];
  saved.upArgs = args;
  if (flags.previewHeaders === "app") saved.previewHeaders = "app";
  else if (flags.previewHeaders === "dashboard") delete saved.previewHeaders;
  writeSaved(loaded, saved);

  const status = await bringUp(loaded, saved, args, undefined, saved);
  // The names of the credentials taken over are part of the record (never a value).
  writeSaved(loaded, { ...(readSaved(loaded) ?? saved), volumes: saved.volumes, upArgs: args });
  if (status !== 0) return status;
  reachable(saved, flags.idleMinutes);
  mark("preview:probed", { box: saved.id });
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

function reachable(box: Box, idleMinutes: number): void {
  heading(backend.target === "raildev" ? "Reachable from this machine, through raildev" : "Reachable from the internet");
  out(table(Object.entries(box.domains).map(([name, domain]) => [c.bold(name), c.cyan(`https://${domain.split("@")[0]}`)])));
  for (const line of previewLines(box)) out(line);
  out();
  out(c.dim(`  rlocal sandbox exec <rlocal args>   run rlocal inside it      rlocal sandbox destroy   delete it`));
  out(c.dim(`  The sandbox is destroyed after ${idleMinutes} idle minutes.`));
}

/**
 * What each app says about frames, read from its own headers (a request the router answers without its replacement),
 * and what the sandbox serves in their place: "Preview: …; the app's own policy is …". Nothing for an app that
 * forbids nothing. Never throws; an address that does not answer in time is left out.
 */
function previewLines(box: Box): string[] {
  const saved = box as Saved;
  const framing = saved.previewHeaders === "app" ? [] : dashboardOrigins(backend.target);
  const lines: string[] = [];
  for (const [name, domain] of Object.entries(box.domains)) {
    if (name === "canvas") continue;
    try {
      const got = spawnSync("curl", ["-sS", "-D", "-", "-o", "/dev/null", "--max-time", "6", "-H", `${AS_IS_HEADER}: ${AS_IS_VALUE}`, `https://${domain.split("@")[0]}/`], { encoding: "utf8" });
      const headers = (got.stdout ?? "").split(/\r?\n/);
      const policy = headers.filter(line => /^content-security-policy:/i.test(line)).flatMap(line => line.slice(line.indexOf(":") + 1).split(/[;,]/)).map(part => part.trim()).find(part => /^frame-ancestors(\s|$)/i.test(part));
      const options = headers.find(line => /^x-frame-options:/i.test(line))?.trim();
      const own = [policy, options].filter(Boolean).join(" and ");
      if (!own) continue;
      lines.push(framing.length ? `  ${c.dim(`Preview: ${name} may be framed by the Railway dashboard on this sandbox's address; the app's own policy is ${own}`)}` : `  ${c.dim(`Preview: ${name} serves its own policy, ${own}; the dashboard opens it in a tab of its own`)}`);
    } catch {
      // Said nothing: nothing to report.
    }
  }
  return lines;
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
  if (backend.target !== "raildev") throw new Error("Forking a sandbox with its volumes needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
  const saved = readSaved(loaded);
  if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project to fork. Create one with: rlocal sandbox up");
  const source = pickBox(saved, flags.box);
  const environment = saved.environment;
  const cwd = loaded.evaluated.root;
  const named = toSandboxSize(flags.size);
  // Size is not inherited by a fork: ask for the one named, else again for what the source was given.
  const resources = named ? { ...SANDBOX_SIZES[named] } : (source.requested ?? (source.size && source.size.cpu > 1 ? { cpu: source.size.cpu, memoryGB: Math.max(1, Math.round(source.size.memoryMb / 1000)) } : undefined));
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

  const one = async (label: string): Promise<number> => {
    const log = fileOf(label, "log");
    const lines: string[] = [];
    const sink = (text: string) => {
      if (log) appendFileSync(log, text);
      else lines.push(text);
    };
    let recorded: ForkRecord | undefined;
    try {
      const request = { environmentId: environment, sourceSandboxId: source.id, idleTimeoutMinutes: flags.idleMinutes, domains: prefixes.map((prefix, index) => ({ prefix, port: FIRST_PORT + index })), ...(resources ? { resources } : {}) };
      let created: SandboxFacts | undefined;
      let busy = 0;
      while (!created) {
        try {
          mark("fork:request", { label, busy });
          created = await createSandbox(request);
          mark("fork:answered", { label, box: created.id, volumes: created.volumes.length });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const answered = /^raildev GraphQL/.test(message);
          // The platform's own word that nothing was made: the same request may be sent again.
          if (answered && FORK_BUSY.test(message) && performance.now() - began < FORK_WAIT_MS) {
            busy += 1;
            note(label, { busy });
            await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 2000));
            continue;
          }
          if (answered) throw error;
          // No answer at all: the platform may have made the fork anyway. One that names this source and nobody recorded is this request's.
          await new Promise(resolve => setTimeout(resolve, 5000));
          const known = new Set([...(readSaved(loaded)?.forks ?? []).map(fork => fork.id), ...adopted]);
          const stray = (await sandboxRoom(environment).catch(() => ({ live: [] }))).live.find(sandbox => sandbox.sourceSandboxId === source.id && !known.has(sandbox.id));
          if (!stray || adopted.has(stray.id)) throw error;
          adopted.add(stray.id);
          created = await readSandbox(stray.id, environment);
          if (!created) throw error;
        }
      }
      // Recorded as soon as it exists, so a destroy takes it along whatever happens next.
      const record: ForkRecord = { id: created.id, label, parent: source.id, domains: {}, createdAt: new Date().toISOString(), ...(resources ? { requested: resources } : {}) };
      recorded = record;
      updateSaved(loaded, now => ({ ...now, forks: [...(now.forks ?? []), record], forking: (now.forking ?? []).filter(name => name !== label) }));
      if (saved.ledger) await recordVm(saved.ledger, created.id);
      note(label, { step: "booting", id: created.id, acceptedAt: new Date().toISOString(), ...(busy ? { busy } : {}) });
      const facts = await waitRunning(created.id, environment, prefixes.length, 300_000);
      mark("fork:running", { label, box: created.id, volumes: facts.volumes.length });
      record.domains = domainsOf(loaded, facts);
      record.region = facts.region;
      const box: Box = { ...record, project: saved.project, environment };
      const size = await measureLater(cwd, box);
      mark("fork:reachable", { label, box: created.id, ok: Boolean(size) });
      if (size) record.size = size;
      updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).map(fork => (fork.id === record.id ? record : fork)) }));
      // The fork's disk is the source's: it already holds what was last synced there.
      const sync = readSync(loaded);
      if (sync[source.id]) {
        sync[record.id] = JSON.parse(JSON.stringify(sync[source.id])) as SyncState[string];
        writeFileSync(syncFile(loaded), JSON.stringify(sync));
      }
      out(`${sym.ok} fork ${c.bold(label)} ${c.dim(`${created.id} running in ${facts.region} ${duration(performance.now() - began)} after the request${busy ? ` (the platform was busy ${busy} time${busy === 1 ? "" : "s"})` : ""}, ${sizeWords(size)}, ${facts.volumes.length} volume fork(s) carried`)}`);
      note(label, { step: "starting", runningAt: new Date().toISOString() });
      if (log) writeFileSync(log, "");
      const status = await bringUp(loaded, box, args, sink, saved);
      mark("fork:up-end", { label, box: created.id, status });
      const exit = fileOf(label, "exit");
      if (exit) writeFileSync(exit, `${status}\n`);
      note(label, { step: status === 0 ? "ready" : "failed", endedAt: new Date().toISOString(), ...(status === 0 ? {} : { error: `rlocal up exited ${status} in the fork` }) });
      out(`${status === 0 ? sym.ok : sym.fail} fork ${c.bold(label)} ${c.dim(status === 0 ? `ready ${duration(performance.now() - began)} after the request` : `rlocal up exited ${status}`)}  ${c.cyan(Object.entries(record.domains).filter(([name]) => name !== "canvas").map(([, domain]) => `https://${domain.split("@")[0]}`)[0] ?? "")}`);
      if (status !== 0 && !log) out(lines.join("").split("\n").slice(-20).join("\n"));
      return status;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
      if (!recorded) release(label);
      sink(`error ${message}\n`);
      const exit = fileOf(label, "exit");
      if (exit) writeFileSync(exit, "1\n");
      note(label, { step: "failed", endedAt: new Date().toISOString(), error: message });
      out(`${sym.fail} fork ${c.bold(label)} ${c.dim(recorded ? `${recorded.id}: ${message}` : `was not made: ${message}`)}`);
      return 1;
    }
  };

  let results: number[];
  try {
    results = await Promise.all(labels.map(one));
  } finally {
    if (saved.ledger) markPending(saved.ledger, false);
  }
  const up = results.filter(status => status === 0).length;
  out(c.dim(`  ${up} of ${labels.length} fork${labels.length === 1 ? "" : "s"} ready ${duration(performance.now() - began)} after the request`));
  return up === labels.length ? 0 : 1;
}

/** `measure`, without holding this process up: forks are measured while others are still being made. */
async function measureLater(cwd: string, box: Box): Promise<{ cpu: number; memoryMb: number } | undefined> {
  const facts = await execIn(cwd, box, `echo "$(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"`, { timeoutMs: 60_000 });
  const match = /(\d+) (\d+)\s*$/.exec(facts.output.trim());
  return facts.status === 0 && match ? { cpu: Number(match[1]), memoryMb: Number(match[2]) } : undefined;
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

function readTemplateInside(cwd: string, box: Box): TemplateInside | undefined {
  const got = execCapture(cwd, box, `cat ${TEMPLATE_FILE} 2>/dev/null`);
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
 * Saves the running sandbox (or one fork of it) as a named template: its disk
 * as it is (the synced tree, the images built there, rlocal's state) and a
 * copy-on-write fork of every volume it mounts. Any number of sandboxes can be
 * started from it later (`rlocal sandbox up --from-template <name>`), each on
 * its own fork of that data, with nothing to build. The sandbox keeps running.
 */
export async function sandboxSave(loaded: Loaded, flags: Partial<SandboxFlags>, rawName: string | undefined): Promise<number> {
  if (backend.target !== "raildev") throw new Error("Saving a sandbox as a template needs the sandbox API; the railway CLI cannot do it yet. Use --target raildev.");
  if (!rawName) throw new Error("Give the template a name: rlocal sandbox save <name>");
  const name = templateName(rawName);
  const saved = readSaved(loaded);
  if (!saved?.id || !saved.environment) throw new Error("No sandbox for this project to save. Create one with: rlocal sandbox up");
  const box = pickBox(saved, flags.box);
  const cwd = loaded.evaluated.root;
  if (!saved.upArgs) out(`${sym.warn} ${c.dim("nothing was brought up in this sandbox yet; the template will hold the machine as it is")}`);
  const record: TemplateRecord = {
    name,
    savedAt: new Date().toISOString(),
    from: box.id,
    ...(saved.project ? { project: saved.project } : {}),
    environment: saved.environment,
    slug: loaded.plan.slug,
    upArgs: withoutMounts(saved.upArgs ?? []).filter(arg => arg !== "--no-watch"),
    ...(saved.volumes && Object.keys(saved.volumes).length ? { volumes: saved.volumes } : {}),
    ...(box.size ? { size: box.size } : {}),
  };
  // Written to the disk that is about to be saved, and flushed: the platform copies the disk as it is.
  const insideCopy: TemplateInside = { ...record, ...(readSync(loaded)[box.id] ? { sync: readSync(loaded)[box.id]! } : {}) };
  const wrote = execCapture(cwd, box, `cat > ${TEMPLATE_FILE}.tmp && mv ${TEMPLATE_FILE}.tmp ${TEMPLATE_FILE} && sync`, Buffer.from(JSON.stringify(insideCopy)));
  mark("save:record-written", { box: box.id });
  if (wrote.status !== 0) throw new Error(`Could not reach sandbox ${box.id} to save it (exit ${wrote.status}): ${wrote.output.trim().split("\n").at(-1) ?? ""}`);
  const started = performance.now();
  let facts: TemplateFacts | undefined;
  // One checkpoint of a sandbox at a time: a fork or another save in flight makes the platform say so.
  for (let attempt = 1; !facts; attempt += 1) {
    try {
      mark("save:request", { box: box.id, attempt });
      facts = await saveTemplate(saved.environment, box.id, name);
      mark("save:answered", { box: box.id, volumes: facts.volumeMountPaths.length });
    } catch (error) {
      if (attempt >= 4 || !/in progress|try again|busy/i.test(String(error))) throw error;
      out(c.dim(`  the platform is busy with this sandbox; trying again in 10 s (${attempt} of 3)`));
      await new Promise(resolve => setTimeout(resolve, 10_000));
    }
  }
  record.savedInMs = Math.round(performance.now() - started);
  writeTemplates(loaded, { ...readTemplates(loaded), [name]: record });
  out(`${sym.ok} template ${c.bold(name)} ${c.dim(`saved from sandbox ${box.id} in ${duration(record.savedInMs)}: its disk (the tree, the built images) and ${facts.volumeMountPaths.length ? `a fork of ${facts.volumeMountPaths.length === 1 ? "its volume" : `each of its ${facts.volumeMountPaths.length} volumes`} (${facts.volumeMountPaths.join(", ")})` : "no data volumes"}`)}`);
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
export async function sandboxDestroy(loaded: Loaded, flags: Partial<SandboxFlags> = {}): Promise<void> {
  const saved = readSaved(loaded);
  if (!saved) {
    out(c.dim("No sandbox recorded for this project."));
    return;
  }
  if (flags.keep) {
    // Keep one fork, destroy the others. Each destroy is asked for and acknowledged; none is waited for, because the
    // platform can take minutes to act on one (docs/ubersandbox-scope.md, O1) and the person has their answer already.
    const kept = pickBox(saved, flags.keep) as ForkRecord;
    if (kept.id === saved.id) throw new Error("--keep takes the fork to keep; the base sandbox is always kept.");
    const others = (saved.forks ?? []).filter(fork => fork.id !== kept.id);
    const failed: string[] = [];
    await Promise.all(others.map(async fork => {
      try {
        if (backend.target === "raildev" && saved.environment) await destroySandbox(fork.id, saved.environment);
        else railway(["sandbox", "destroy", fork.id, ...scope(saved)], { cwd: loaded.evaluated.root });
      } catch (error) {
        failed.push(`${fork.label}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
      }
    }));
    const gone = others.filter(fork => !failed.some(line => line.startsWith(`${fork.label}:`)));
    updateSaved(loaded, now => ({ ...now, forks: (now.forks ?? []).filter(fork => !gone.some(other => other.id === fork.id)).map(fork => (fork.id === kept.id ? { ...fork, kept: true } : fork)) }));
    forgetSync(loaded, gone.map(fork => fork.id));
    out(`${sym.ok} kept fork ${c.bold(kept.label)} ${c.dim(kept.id)}; ${gone.length} other fork(s) destroyed with their volume forks${gone.length ? c.dim(` (${gone.map(fork => fork.label).join(", ")})`) : ""}`);
    if (failed.length) throw new Error(`Could not destroy ${failed.length} fork(s), which are still recorded:\n${failed.join("\n")}`);
    return;
  }
  if (flags.box && flags.box !== "base" && flags.box !== saved.id) {
    const fork = pickBox(saved, flags.box) as ForkRecord;
    mark("destroy:request", { box: fork.id });
    if (backend.target === "raildev" && saved.environment) await destroySandbox(fork.id, saved.environment);
    else railway(["sandbox", "destroy", fork.id, ...scope(saved)], { cwd: loaded.evaluated.root });
    mark("destroy:acknowledged", { count: 1 });
    writeSaved(loaded, { ...saved, forks: (saved.forks ?? []).filter(candidate => candidate.id !== fork.id) });
    forgetSync(loaded, [fork.id]);
    out(`${sym.ok} fork ${c.bold(fork.label)} ${c.dim(fork.id)} destroyed, with its volume forks`);
    return;
  }
  const ids = [saved.id, ...(saved.forks ?? []).map(fork => fork.id)].filter(Boolean);
  if (saved.ledger) {
    // The project is rlocal's own: take the sandboxes and the project with it.
    const cleaned = await cleanup(saved.ledger);
    rmSync(savedPath(loaded), { force: true });
    forgetSync(loaded, ids);
    out(`${sym.ok} sandbox ${c.bold(saved.id || "(none)")} destroyed${saved.forks?.length ? ` with ${saved.forks.length} fork(s)` : ""}, raildev project ${c.bold(cleaned.project)} deleted`);
    return;
  }
  for (const id of ids) {
    mark("destroy:request", { box: id });
    if (backend.target === "raildev" && saved.environment) await destroySandbox(id, saved.environment);
    else {
      const result = railway(["sandbox", "destroy", id, ...scope(saved)], { cwd: loaded.evaluated.root });
      if (result.status !== 0 && !/not found|already/i.test(result.stderr + result.stdout)) throw new Error(`railway sandbox destroy failed:\n${result.stderr || result.stdout}`);
    }
  }
  mark("destroy:acknowledged", { count: ids.length });
  rmSync(savedPath(loaded), { force: true });
  forgetSync(loaded, ids);
  out(`${sym.ok} sandbox ${c.bold(saved.id)} destroyed${saved.forks?.length ? ` with ${saved.forks.length} fork(s)` : ""}`);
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
