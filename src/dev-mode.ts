// Dev mode at run time (decisions edits-reach-a-dev-server, dev-command-is-found-not-asked): rlocal's own record of
// it in the workspace, which edits need no build, and what makes an edit live without one. The plan's side is
// src/plan.ts `planDev`; the rules that find a dev command are src/dev-command.ts; the daemon calls these from
// src/cli.ts and src/workspace-server.ts. Everything that asks Docker comes in through `SyncDeps`, so the rules are
// tested without it.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { detectDev, installInPlace } from "./dev-command.ts";
import type { LaunchSaid } from "./dev-command.ts";
import { LAUNCH_VERSION, discover, ensureLaunch, findLaunch, serviceAt } from "./launch.ts";
import { dependencyManifest, forcesBuild, planDev, preDeployDue } from "./plan.ts";
import type { DevFound, DevRejected, DevState, ImageFacts, LocalPlan, LocalService, ServiceMode } from "./plan.ts";

const DEV_FILE = "dev.json";

/** rlocal's record of dev mode, in its own state directory in the workspace: on the disk, so a fork, a save and a resume carry it. */
export function readDevState(stateDir: string): DevState {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, DEV_FILE), "utf8")) as DevState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeDevState(stateDir: string, next: DevState): void {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, DEV_FILE);
  writeFileSync(`${file}.tmp-${process.pid}`, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(`${file}.tmp-${process.pid}`, file);
}

/** Changes the record and writes it. */
export function updateDevState(stateDir: string, change: (state: DevState) => void): DevState {
  const state = readDevState(stateDir);
  change(state);
  writeDevState(stateDir, state);
  return state;
}

/** Records that a dev command was tried for a service and given up: the mode's reason (`fellBack`) and the history a chooser reads (`rejected`, six at most, one per command). */
export function recordRejected(stateDir: string, service: string, rejected: DevRejected): DevState {
  return updateDevState(stateDir, record => {
    (record.fellBack ??= {})[service] = { command: rejected.command, why: rejected.why, at: rejected.at };
    const rows = ((record.rejected ??= {})[service] ?? []).filter(row => row.command !== rejected.command);
    record.rejected[service] = [...rows, rejected].slice(-6);
  });
}

/** A service's source directory, as `planDev` and the rules read it. */
export function sourceFiles(context: string): { exists(path: string): boolean; read(path: string): string | undefined; entries(): string[] } {
  return {
    exists: path => existsSync(join(context, path)),
    read: path => {
      try {
        const file = join(context, path);
        return statSync(file).size <= 1024 * 1024 ? readFileSync(file, "utf8") : undefined;
      } catch {
        return undefined;
      }
    },
    entries: () => {
      try {
        return readdirSync(context);
      } catch {
        return [];
      }
    },
  };
}

let launchFetch: { at: number; failed?: string } | undefined;

/**
 * In a sandbox, on first use: the pinned launch binary is fetched into this user's cache, checksum verified, as
 * src/bootstrap.ts fetches the Compose and buildx plugins (the sandbox's image is x86_64 glibc, which launch's Linux
 * build runs on). Never throws: a failure is remembered and said in each service's `chosen`, and it is tried again
 * after ten minutes. On a developer's own machine nothing is fetched: launch is used when it is already there
 * (`RLOCAL_LAUNCH`, or the cache).
 */
export async function ensureLaunchHere(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.RLOCAL_LAUNCH?.trim() || findLaunch(env) || !env.RAILWAY_SANDBOX_ID || process.platform !== "linux") return;
  if (launchFetch && Date.now() - launchFetch.at < 10 * 60_000) return;
  launchFetch = { at: Date.now() };
  try {
    await ensureLaunch(undefined, { fetch: ((url: string | URL | Request, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) })) as typeof fetch });
  } catch (error) {
    launchFetch.failed = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
  }
}

const launchMemo = new Map<string, { at: number; said: LaunchSaid }>();

/**
 * launch run on one service's root (a few milliseconds; kept for two seconds, because one apply asks several
 * times), or why there is no answer. No binary or a failure means no second rule set: the reason is one sentence.
 */
export function launchAt(context: string): LaunchSaid {
  const known = launchMemo.get(context);
  if (known && Date.now() - known.at < 2000) return known.said;
  const ran = discover(context);
  const said: LaunchSaid = ran.ok
    ? { ok: true, service: serviceAt(ran.discovery, "."), ms: ran.ms }
    : { ok: false, reason: ran.reason === "no-binary" ? `launch v${LAUNCH_VERSION} is not installed here${launchFetch?.failed ? ` (its download failed: ${launchFetch.failed})` : ""}, so only rlocal's own watch form was looked for` : `launch could not read this service's root (${ran.reason === "not-a-directory" ? "it is not a directory" : ran.detail.slice(0, 200)}), so only rlocal's own watch form was looked for` };
  launchMemo.set(context, { at: Date.now(), said });
  return said;
}

/** Writes `dev`, `mode`, `modeChosen` and `devFound` on every service of the plan, from rlocal's record, launch's answer for each service's root, the source and what is known of each image. */
export function annotateDev(plan: LocalPlan, stateDir: string, mode: "dev" | "production", image: (service: LocalService) => ImageFacts | undefined, launch: (context: string) => LaunchSaid = launchAt): LocalPlan {
  return planDev(plan, { mode, state: readDevState(stateDir), files: sourceFiles, detect: (context, files, start) => detectDev(launch(context), files, start), installInPlace, image, root: plan.root });
}

/**
 * The directories a mounted service keeps from its image must exist in the source directory: the mount is
 * read-only, and the container cannot make its own mount point there (measured: it fails to start). Each is made
 * empty when it is missing. Returns the ones made.
 */
export function makeKeptMountPoints(plan: LocalPlan): string[] {
  const made: string[] = [];
  for (const service of plan.services) {
    if (!service.dev || !service.build) continue;
    for (const name of service.dev.keep) {
      const directory = join(service.build.context, name);
      if (existsSync(directory)) continue;
      try {
        mkdirSync(directory, { recursive: true });
        made.push(relative(plan.root, directory));
      } catch {}
    }
  }
  return made;
}

/** What /state and the feed say of each service's mode, by service name. */
export interface ModeSaid {
  /** The service's key (what `rebuilds` names it by). */
  key: string;
  mode: ServiceMode;
  chosen: string;
  command?: string;
  /** The image its containers are made from: in dev mode the one its source is mounted over, else the image it runs as built. */
  image?: string;
  /**
   * The detection's output, for choosing a command when the found one fails: `launch`, launch's whole answer for
   * the service's root (language, framework, packageManager, install, build, start, dev, runtimes, env names,
   * detectedBy; or `launchSaid`, why there is none), `start` (the declared start command), and `candidates`:
   * every command with the rule that gave it (`by`: launch, ours, request), which one is `chosen`, and for each
   * one tried and given up `rejected`: why (one sentence), the port it did not answer on, its exit code when it
   * had exited, its last lines.
   */
  found?: DevFound;
  /** When a reload of the dev command was last seen after an edit; absent until one is. */
  reloadSeenAt?: string;
  /** Its dev server failed after an edit (it exited, or what it printed reads as an error): when, and its last lines. */
  failed?: { at: string; lines: string[] };
  /** While an edit is being made live in it with no build: what is being done now (`SYNC_STEP`'s words), and since when. Absent otherwise. */
  doing?: { what: string; since: string };
}

/** What a sync is doing in a service, in the words /state says while it does it. */
export const SYNC_STEP = {
  preDeploy: "running the pre-deploy command",
  install: "installing dependencies in the dev container",
  reload: "waiting for the dev server to reload",
  restart: "restarting on the edit",
} as const;

export function modesOf(plan: LocalPlan, state: DevState): Record<string, ModeSaid> {
  const said: Record<string, ModeSaid> = {};
  for (const service of plan.services) {
    if (!service.mode || service.kind === "database") continue;
    const seen = state.seen?.[service.name];
    said[service.name] = { key: service.key, mode: service.mode, chosen: service.modeChosen ?? "", ...(service.dev?.command ? { command: service.dev.command } : {}), ...(service.build && service.image ? { image: service.image } : {}), ...(service.devFound ? { found: service.devFound } : {}), ...(seen && seen.command === service.dev?.command ? { reloadSeenAt: seen.at } : {}) };
  }
  return said;
}

/**
 * `rlocal status`: how an edit reaches each service, a row each: its name, its mode in /state's own three terms
 * ("dev server", "restarts on edit", "production image"), and why (the `chosen` sentence), with a dev server that
 * failed after an edit said first. Pure.
 */
export function modeRows(modes: Record<string, Pick<ModeSaid, "mode" | "chosen" | "failed">>): string[][] {
  return Object.entries(modes).map(([name, said]) => [name, said.mode, `${said.failed ? `FAILED after an edit at ${said.failed.at} (rlocal logs ${name}); ` : ""}${said.chosen}`]);
}

/**
 * The modes as the applied Compose file has them (`applied`: src/compose.ts `appliedModes`), for when no daemon
 * is there to ask: a service whose containers were started on the image as built is that, whatever it could have,
 * and one the applied slice leaves out is not said. Writes the modes on the plan, as `annotateDev` does.
 */
export function modesApplied(plan: LocalPlan, stateDir: string, applied: Record<string, "dev" | "production">, image: (service: LocalService) => ImageFacts | undefined): Record<string, ModeSaid> {
  annotateDev(plan, stateDir, Object.values(applied).includes("dev") ? "dev" : "production", image);
  for (const service of plan.services) {
    if (!service.dev || applied[service.key] === "dev") continue;
    delete service.dev;
    service.mode = "production image";
    service.modeChosen = "its containers run the image as built";
  }
  const said = modesOf(plan, readDevState(stateDir));
  for (const service of plan.services) if (!(service.key in applied)) delete said[service.name];
  return said;
}

// ---- which edits need no build ----

export interface EditTarget {
  key: string;
  name: string;
  /** The changed paths in this service's source, relative to it. */
  paths: string[];
  reload: "watches" | "on-request" | "none";
  command?: string;
  /** The command is a runtime's own watch form (`ownWatchForm`): it follows the files it imports, and no others. */
  own?: boolean;
  /** Run the pre-deploy command for this edit, and why it is or is not. */
  preDeploy: boolean;
  preDeploySaid?: string;
  /** A manifest or a lockfile changed: this install is run in the service's dev containers, and they are restarted. */
  install?: string;
  /** Every changed path is one the pre-deploy command is run for (a migration, the command's own file): the first of them. No server loads such a file, so no reload is waited for. */
  onlyPreDeploy?: string;
}

export interface EditClass {
  /** `sync`: no image is built and nothing is planned. `build`: the daemon's apply. `none`: nothing that runs is made from what changed. */
  kind: "sync" | "build" | "none";
  /** With `build`: the first reason. */
  why?: string;
  targets: EditTarget[];
}

/**
 * Whether a dev command is a runtime's own watch form of a start command (rlocal's rule, src/dev-command.ts
 * `watchForm`: `node --watch <file>`, `bun --watch run <file>`, `deno run --watch <file>`). Such a watcher follows
 * the modules the entry point imports and nothing else: a file the program reads (a page, a template, a data file)
 * is not followed, and saving it reloads nothing. A framework's dev server follows its own project. Pure.
 */
export function ownWatchForm(command: string | undefined): boolean {
  return /^(?:node --watch |bun --watch run |deno run --watch )/.test(command ?? "");
}

/**
 * A path no running service loads, whatever reads files: a test (`*.test.*`, `*.spec.*`, under `test/`, `tests/`,
 * `__tests__/`, `spec/`) or one of a repository's own papers (README, CHANGELOG, LICENSE, CONTRIBUTING). Other
 * Markdown is not here: a site may read its content from it at start. Pure.
 */
export function neverLoaded(path: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?|spec)\//.test(path) || /\.(?:test|spec)\.[^/]+$/.test(path) || /(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING)(?:\.[^/]*)?$/i.test(path);
}

/**
 * What an edit of `paths` (relative to the root) needs, against the plan as last applied. A build when a path is
 * the project's definition or beside it (`iac`: its directory; undefined when everything is beside it), when it is
 * in the source of a service that runs its image as built, or when it forces a build (a manifest, a lockfile, the
 * builder's own inputs, `.dockerignore`). Otherwise the edit is already in every mounted container: a sync. Pure.
 */
/**
 * A file no runtime imports as code: prose. Narrow on purpose (decision of the S1 measurements: a note beside the
 * source cost 5 s and a restart of the service). A site may still read such a file at start, which is why the sync
 * also asks whether a source file of the service names it (`SyncDeps.named`) before saying "not loaded". Pure.
 */
export function cannotImport(path: string): boolean {
  return /\.(?:md|markdown|rst|adoc)$/i.test(path);
}

const LOCKFILE_OF: Record<string, string> = { "package-lock.json": "npm", "npm-shrinkwrap.json": "npm", "yarn.lock": "yarn", "pnpm-lock.yaml": "pnpm", "bun.lock": "bun", "bun.lockb": "bun" };

/** The lockfile's name when `path` is one (at any depth). Pure. */
export function lockfileNamed(path: string): string | undefined {
  const name = path.split("/").pop() ?? "";
  return name in LOCKFILE_OF ? name : undefined;
}

/**
 * When `path` is the lockfile of a package manager other than the one the service's in-place install runs
 * (`install`, src/dev-command.ts `installInPlace`): which manager the lockfile is of and which one installs. A
 * service that installs with bun is left out: bun installs from another manager's manifest by design. Pure.
 */
export function otherManagersLockfile(path: string, install: string | undefined): { lockfile: string; installs: string } | undefined {
  const name = lockfileNamed(path);
  const installs = /^(npm|pnpm|yarn)\b/.exec(install ?? "")?.[1];
  if (!name || !installs) return undefined;
  const lockfile = LOCKFILE_OF[name]!;
  return lockfile === installs ? undefined : { lockfile, installs };
}

export function classifyEdit(paths: string[], plan: Pick<LocalPlan, "root" | "services">, iac: string | undefined): EditClass {
  if (iac === undefined) return { kind: "build", why: "the project's definition is at the root of the tree: any change may be a change to it", targets: [] };
  const definition = iac.replace(/\/+$/, "");
  const targets = new Map<string, EditTarget>();
  let build: string | undefined;
  for (const path of [...new Set(paths)].sort()) {
    if (path === definition || path.startsWith(`${definition}/`)) {
      build ??= `${path} is the project's definition or beside it`;
      continue;
    }
    for (const service of plan.services) {
      const context = service.build?.context ?? service.fallback?.build.context;
      if (!context) continue;
      const directory = relative(plan.root, context);
      if (directory.startsWith("..")) continue;
      const inside = directory === "" ? path : path === directory ? "" : path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : undefined;
      if (inside === undefined) continue;
      if (!service.dev) {
        build ??= `${service.name} runs its image as built (${service.modeChosen ?? "no dev mode"})`;
        continue;
      }
      // A directory that stays the image's own in the container: what is under it in the tree is not what runs.
      if (service.dev.keep.some(name => inside === name || inside.startsWith(`${name}/`))) continue;
      if (forcesBuild(inside) && !(service.dev.install && dependencyManifest(inside))) {
        build ??= `${path} changes what ${service.name}'s image is built from (a manifest, a lockfile or the builder's own input)`;
        continue;
      }
      // Another package manager's lockfile (found live: pnpm-lock.yaml added to a service detected as npm was
      // installed with npm's form, and pnpm was neither detected nor in the container until the next apply). The
      // manager is what the image is built with: the edit is a build, and detection is made anew by it.
      const other = otherManagersLockfile(inside, service.dev.install);
      if (other) {
        build ??= `${path} is ${other.lockfile}'s lockfile and ${service.name} was built with ${other.installs}: its image is built with ${other.lockfile}, which the dev container does not have`;
        continue;
      }
      const target = targets.get(service.key) ?? { key: service.key, name: service.name, paths: [], reload: service.dev.reload, ...(service.dev.command ? { command: service.dev.command } : {}), ...(service.dev.reload === "watches" && ownWatchForm(service.dev.command) ? { own: true } : {}), preDeploy: false };
      target.paths.push(inside);
      if (forcesBuild(inside)) target.install = service.dev.install!;
      targets.set(service.key, target);
    }
  }
  if (build) return { kind: "build", why: build, targets: [] };
  for (const target of targets.values()) {
    const service = plan.services.find(each => each.key === target.key)!;
    if (!service.preDeploy.length || service.cron) continue;
    const due = target.paths.find(path => preDeployDue(path, service.preDeploy));
    target.preDeploy = due !== undefined;
    if (due !== undefined && !target.install && target.paths.every(path => preDeployDue(path, service.preDeploy))) target.onlyPreDeploy = due;
    target.preDeploySaid = due !== undefined ? `run: ${due} changed` : `skipped: no migration path and not the command's own file changed (${target.paths.slice(0, 3).join(", ")}${target.paths.length > 3 ? ", ..." : ""})`;
  }
  return { kind: targets.size ? "sync" : "none", targets: [...targets.values()] };
}

// ---- making an edit live without a build ----

/** What Docker is asked while an edit is synced: each given by the daemon (src/cli.ts), or by a test. */
export interface SyncDeps {
  /** The running containers of a service, by name. */
  containers(key: string): Promise<string[]>;
  /**
   * Resolves with the time (epoch ms) of the last output EVERY one of `names` wrote at or after `sinceMs`, once
   * each has written and none has written for `settleMs`; or undefined when one has written nothing by `timeoutMs`
   * or the signal is aborted. One clock: `sinceMs` and the answer are times of `now()`'s clock (when the output
   * reached the daemon), never the stamp Docker wrote, which may be another machine's (src/docker.ts `OutputWatch`).
   */
  outputSince(names: string[], sinceMs: number, options: { timeoutMs: number; settleMs: number; signal?: AbortSignal }): Promise<number | undefined>;
  /** One asking: whether every container of the service passes its own health check now (for a service that has none: running, and for a second since it last started). */
  healthy(key: string, names: string[]): Promise<boolean>;
  /** `at`: a time of `now()`'s clock from which everything the restarted containers print is read (taken before their output is followed); without it, the time the restart returned. */
  restart(names: string[]): Promise<{ ok: boolean; detail?: string; at?: number }>;
  /** Runs the service's pre-deploy command on the mounted tree, to its end. */
  preDeploy(key: string): Promise<{ ok: boolean; lines: string[] }>;
  lastLines(name: string): Promise<string[]>;
  /** Runs an install in every container of the service, at the mounted source (its dependency directory is the container's own). */
  install?(key: string, names: string[], command: string): Promise<{ ok: boolean; lines: string[] }>;
  /** The name of a lockfile in the service's source directory, when there is one. */
  lockfile?(key: string): Promise<string | undefined>;
  /**
   * A broken save is known as fast as a good one: whether a container of `names` is not running, or has printed
   * what reads as an error since `sinceMs` (its lines). Asked while a reloaded service is not yet healthy.
   */
  broken?(names: string[], sinceMs: number): Promise<{ why: string; lines: string[]; exited?: boolean } | undefined>;
  /**
   * Whether a source file of the service names one of `paths` (by its file name), the paths themselves and other
   * prose aside. Undefined when it cannot be told; then nothing is said "not loaded".
   */
  named?(key: string, paths: string[]): Promise<boolean | undefined>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface Synced {
  /** How the edit became live. */
  how: "reload seen" | "restarted" | "served on request" | "not confirmed" | "installed" | "pre-deploy run" | "not loaded";
  /** "not loaded": prose no source file of the service names; nothing was waited for or restarted. */
  /** False for "served on request" (the command's rule says the next request sees the files) and "not confirmed" (a watching server printed nothing after the write and is healthy): no reload was seen. */
  confirmed: boolean;
  /** In words, for a tool's result. */
  said: string;
  ms: number;
  /** For "reload seen": how long after the write the dev server's output was timed by Docker (its own reload), of `ms`. */
  printedAfterMs?: number;
  /** For "installed": the service's lockfile, when the edit did not change it (the image's build installs from it frozen). */
  lockfileNotChanged?: string;
  preDeploy?: string;
}

export interface SyncOutcome {
  ok: boolean;
  superseded?: boolean;
  service?: string;
  lines?: string[];
  synced: Record<string, Synced>;
  /** Services whose dev command watches and whose reload was not seen in its output: left running when healthy, restarted when not. */
  notSeen: string[];
  /** Services whose reload was seen, and when (the output's own time). */
  seen: Record<string, number>;
  /** An install could not be run in a dev container: the edit is a real image build after all, and this says why. Nothing was restarted for it. */
  buildInstead?: string;
}

export interface SyncOptions {
  /** Per service key: output older than this is not this edit's (the write's own time, and never older than the last evidence used). */
  since: (key: string) => number;
  signal?: AbortSignal;
  /** How long a watcher's own reload is waited for. */
  reloadMs?: number;
  /** How long a service that is not healthy at that bound (and has not exited) is given to answer before it is restarted. */
  lateMs?: number;
  /** How long a service may take to pass its health check after a reload was seen. */
  healthMs?: number;
  /** How long a restarted service may take to come up (its start bound). */
  startMs?: (key: string) => number;
  /** Edits arrived close together: a reload seen may be of the edit before, so output must also have gone quiet. */
  overlap?: boolean;
  onReady?: (key: string) => void;
  /** Told what is being done in a service as it begins (`SYNC_STEP`), and undefined when the service is done or has failed. */
  onStep?: (key: string, what: string | undefined) => void;
  /**
   * The services whose dev server has been seen to reload since its containers last started (a Set does). The short
   * wait of a runtime's own watch form is for these only: the first reload after a start is slow (measured on
   * 2 CPUs: 2.2 s for a first reload, 0.4 s for the next), and a restart at 1.5 s made it 6.7 s. Kept here as
   * reloads are seen and as containers are restarted; absent, every service counts as seen.
   */
  reloads?: { has(key: string): boolean; add(key: string): void; delete(key: string): void };
}

export const RELOAD_WAIT_MS = 5000;
/** How long the reload of a runtime's own watch form is waited for before its service is restarted (it prints at once when it follows the file). */
export const OWN_RELOAD_WAIT_MS = 1500;
export const RELOAD_LATE_MS = 5000;
export const RELOAD_HEALTH_MS = 15_000;
/** How long a reloaded or restarted service may be unhealthy before its output is read for an error. */
export const BROKEN_AFTER_MS = 500;

/** A line a dev server or a runtime prints when the code it was given does not load or crashes. */
const ERROR_LINE = /\b(?:error|exception|traceback|panic|fatal|cannot find|could not resolve|failed to (?:compile|load|resolve|start)|unhandled|segmentation fault)\b|(?:Syntax|Type|Reference|Range|Module|Import|Name)Error\b|\berror\[|^\s+at .+:\d+:\d+/i;

/** Whether lines a container printed since an edit read as the code failing to load or crashing. Pure. */
export function readsAsBroken(lines: string[]): boolean {
  return lines.some(line => ERROR_LINE.test(line));
}

/**
 * Makes an edit live in each target without a build. In order, per service (the services side by side): its
 * pre-deploy command when the edit calls for it; then, for a command that watches, its own reload is waited for in
 * its output and its health asked; none seen in `reloadMs` and it is healthy: left as it is, "synced, reload not
 * confirmed"; none seen and it is not healthy (or has exited), or a command that does not reload by itself, and its
 * containers are restarted and waited healthy; a command that serves each request from the files needs nothing but
 * health. A service that is not healthy afterwards is a failure with its last lines: the edit broke it, and that is
 * what whoever waits is told. Aborted (a newer edit arrived) before anything was restarted: `superseded`.
 */
export async function syncEdit(targets: EditTarget[], deps: SyncDeps, options: SyncOptions): Promise<SyncOutcome> {
  const outcome: SyncOutcome = { ok: true, synced: {}, notSeen: [], seen: {} };
  const fail = (service: string, lines: string[]) => {
    if (outcome.ok) Object.assign(outcome, { ok: false, service, lines });
  };
  const step = (key: string, what: string | undefined) => {
    try {
      options.onStep?.(key, what);
    } catch {}
  };
  /** True when healthy; false at the bound; the reason when the service is seen broken first (asked from `BROKEN_AFTER_MS` on). */
  const untilHealthy = async (key: string, names: string[], ms: number, since?: number): Promise<true | false | { why: string; lines: string[]; exited?: boolean }> => {
    const began = deps.now();
    for (let wait = 25; ; wait = Math.min(250, wait * 2)) {
      if (await deps.healthy(key, names).catch(() => false)) return true;
      if (deps.now() - began >= ms) return false;
      if (since !== undefined && deps.broken && deps.now() - began >= BROKEN_AFTER_MS) {
        const broken = await deps.broken(names, since).catch(() => undefined);
        // Asked once more: a server that printed a warning and came up is not broken.
        if (broken) return (await deps.healthy(key, names).catch(() => false)) ? true : broken;
      }
      await deps.sleep(wait);
    }
  };
  await Promise.all(
    targets.map(async target => {
      const began = deps.now();
      const done = (how: Synced["how"], confirmed: boolean, said: string, printedAfterMs?: number, lockfileNotChanged?: string) => {
        outcome.synced[target.name] = { how, confirmed, said, ms: deps.now() - began, ...(printedAfterMs !== undefined ? { printedAfterMs } : {}), ...(lockfileNotChanged ? { lockfileNotChanged } : {}), ...(target.preDeploySaid ? { preDeploy: target.preDeploySaid } : {}) };
        options.onReady?.(target.key);
      };
      if (target.preDeploy) {
        step(target.key, SYNC_STEP.preDeploy);
        const ran = await deps.preDeploy(target.key);
        if (!ran.ok) return fail(target.name, [`${target.name}'s pre-deploy command failed on this edit`, ...ran.lines.slice(-12)]);
      }
      const names = await deps.containers(target.key);
      if (names.length === 0) return fail(target.name, [`${target.name} has no running container to reach with this edit`]);
      // Only migration-like paths changed: the pre-deploy command has run to its end on them, and that is the whole
      // of it. No server loads such a file, so there is no reload to wait for (found on the S1 board: every new
      // migration waited the 5 s out and was said "not confirmed").
      if (target.onlyPreDeploy !== undefined) return done("pre-deploy run", true, `pre-deploy run: ${target.onlyPreDeploy}`);
      // Prose that no source file of the service names: no running service loads it. Answered at once, with no wait
      // and no restart (measured on 2 CPUs: a note beside the source waited 1.5 s and restarted both replicas, 5.1 s).
      if (!target.install && target.paths.length > 0 && target.paths.every(cannotImport) && (await deps.named?.(target.key, target.paths).catch(() => undefined)) === false) {
        const files = target.paths.map(path => path.split("/").pop()!);
        return done("not loaded", false, `not loaded: no running service loads ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""} (not a file ${target.name}'s runtime imports, and no source file of ${target.name} names ${files.length > 1 ? "them" : "it"}); nothing was waited for or restarted`);
      }
      if (target.install) {
        // A manifest or a lockfile changed: the same install, in the dev containers' own dependency directory, then a
        // restart (a watcher does not watch its dependencies). The production image is of the old manifest until it
        // is built, which the gate does before a check, a fork or a save (and the quiet period, where it builds).
        step(target.key, SYNC_STEP.install);
        const installed = deps.install ? await deps.install(target.key, names, target.install) : { ok: false, lines: ["this daemon cannot run an install in a container"] };
        if (!installed.ok) return void (outcome.buildInstead ??= `${target.name}: \`${target.install}\` did not succeed in its dev container (${installed.lines.slice(-1)[0] ?? "no output"}), so its image is built`);
        options.reloads?.delete(target.key);
        const bounced = await deps.restart(names);
        if (!bounced.ok) return fail(target.name, [`${target.name} could not be restarted after the install${bounced.detail ? `: ${bounced.detail}` : ""}`]);
        const at = deps.now();
        const up = await untilHealthy(target.key, names, options.startMs?.(target.key) ?? 60_000, at);
        if (up !== true) return fail(target.name, up ? [`${target.name} failed after its dependencies were installed: ${up.why}`, ...up.lines.slice(-12)] : [`${target.name} did not come back healthy after its dependencies were installed`, ...(await deps.lastLines(names[0]!))]);
        // The install in place writes no lockfile, and the image's build installs from the lockfile as it is
        // (frozen). A manifest changed without it (found live with pnpm and yarn: the dev server had the module and
        // the next build of the image refused the lockfile) is said here, at the edit, not found at the check.
        const stale = target.paths.some(path => lockfileNamed(path)) ? undefined : await deps.lockfile?.(target.key).catch(() => undefined);
        return done("installed", true, `dependencies installed in the dev container; the production image is rebuilt before a check${stale ? `. ${stale} was not changed by this edit: if the edit changed the dependencies, the image's build, which installs from the lockfile as it is (frozen), will refuse it, as production's would. Update ${stale} in the same tree` : ""}`, undefined, stale);
      }
      if (target.reload === "on-request") {
        if ((await untilHealthy(target.key, names, options.healthMs ?? RELOAD_HEALTH_MS)) !== true) return fail(target.name, [`${target.name} is not healthy after the edit`, ...(await deps.lastLines(names[0]!))]);
        return done("served on request", false, "synced, reload not confirmed: its dev command serves the next request from the files as they are");
      }
      // A runtime's own watch form follows the files it imports: a file the program reads and does not import is
      // not followed. Its reload is waited for a shorter while, and when none is seen the service is restarted
      // (the edit is in its mounted tree already). Not for a file no running service loads (a test, a README):
      // that is said "not confirmed" as before, after the same shorter wait.
      const own = target.reload === "watches" && target.own === true;
      const unfollowed = own && target.paths.some(path => !neverLoaded(path));
      const reloadMs = own && (options.reloads?.has(target.key) ?? true) ? Math.min(options.reloadMs ?? RELOAD_WAIT_MS, OWN_RELOAD_WAIT_MS) : options.reloadMs ?? RELOAD_WAIT_MS;
      let restartedFor: string | undefined;
      if (target.reload === "watches") {
        step(target.key, SYNC_STEP.reload);
        const at = await deps.outputSince(names, options.since(target.key), { timeoutMs: reloadMs, settleMs: options.overlap ? 300 : 0, ...(options.signal ? { signal: options.signal } : {}) });
        if (at !== undefined) {
          const up = await untilHealthy(target.key, names, options.healthMs ?? RELOAD_HEALTH_MS, options.since(target.key));
          if (up !== true) return fail(target.name, up ? [`${target.name}'s dev server failed after the edit: ${up.why}`, ...up.lines.slice(-12)] : [`${target.name}'s dev server reloaded and is not healthy after the edit`, ...(await deps.lastLines(names[0]!))]);
          outcome.seen[target.name] = at;
          options.reloads?.add(target.key);
          return done("reload seen", true, "the dev server's own reload was seen in its output after the write, and it is healthy", Math.max(0, Math.round(at - options.since(target.key))));
        }
        // A newer edit arrived while its reload was waited for: nothing was restarted, and the next sync waits anew.
        if (options.signal?.aborted) return void (outcome.superseded = true);
        outcome.notSeen.push(target.name);
        // No reload seen and the service is healthy: nothing is restarted. Saving a file the server does not load (a
        // README, a test) reloads nothing on a laptop either, and bouncing the service for it would be an outage
        // for nothing. It is said as what it is: synced, not confirmed. Only a dev process that has exited or is
        // not healthy is restarted.
        const unconfirmed = () => done("not confirmed", false, `synced, reload not confirmed: its dev server printed nothing in ${Math.round(reloadMs / 100) / 10} s after the write and is healthy (a file it does not load reloads nothing)`);
        if (await deps.healthy(target.key, names).catch(() => false)) {
          if (!unfollowed) return unconfirmed();
          restartedFor = `restarted: the file is not one the watcher follows (${target.command} follows the files it imports, and printed nothing in ${Math.round(reloadMs / 100) / 10} s after the write); its containers were restarted and are healthy`;
          outcome.notSeen.pop();
        }
        // Not healthy at the bound, and its process has not exited: a reload that began late is what this looks
        // like (measured on one loaded CPU: a watcher that restarted its process 7.5 s after the write). It is
        // given as long again to answer before anything is restarted; what it printed says which it was.
        const late = restartedFor ? undefined : await untilHealthy(target.key, names, options.lateMs ?? RELOAD_LATE_MS, options.since(target.key));
        if (late === true) {
          // Healthy again, so a reload happened; its line may not have reached this process yet (measured on a
          // starved 2-CPU guest: both replicas printed 2.6 s and 4.4 s after the write and the answer was "not
          // confirmed"). The line is watched for until RELOAD_WAIT_MS after the write, a second at least, before
          // that is said: the wait falls on the slow tail only, and what is answered is the reload's real time.
          const left = Math.max(1000, (options.reloadMs ?? RELOAD_WAIT_MS) - (deps.now() - options.since(target.key)));
          const at = await deps.outputSince(names, options.since(target.key), { timeoutMs: left, settleMs: 0, ...(options.signal ? { signal: options.signal } : {}) });
          if (options.signal?.aborted) return void (outcome.superseded = true);
          if (at === undefined) return unconfirmed();
          outcome.seen[target.name] = at;
          options.reloads?.add(target.key);
          outcome.notSeen.pop();
          return done("reload seen", true, "the dev server's own reload was seen in its output after the write (late), and it is healthy", Math.max(0, Math.round(at - options.since(target.key))));
        }
        if (late && !late.exited) return fail(target.name, [`${target.name}'s dev server failed after the edit: ${late.why}`, ...late.lines.slice(-12)]);
      }
      step(target.key, SYNC_STEP.restart);
      options.reloads?.delete(target.key);
      const restarted = await deps.restart(names);
      if (!restarted.ok) return fail(target.name, [`${target.name} could not be restarted${restarted.detail ? `: ${restarted.detail}` : ""}`]);
      const restartedAt = restarted.at ?? deps.now();
      const back = await untilHealthy(target.key, names, options.startMs?.(target.key) ?? 60_000, restartedAt);
      if (back !== true) return fail(target.name, back ? [`${target.name} failed after it was restarted on the edit: ${back.why}`, ...back.lines.slice(-12)] : [`${target.name} did not come back healthy after it was restarted on the edit`, ...(await deps.lastLines(names[0]!))]);
      done("restarted", true, restartedFor ? restartedFor : target.reload === "watches" ? "its dev server was not healthy after the edit and no reload was seen, so its containers were restarted and are healthy" : "its containers were restarted on the edit and are healthy");
    }),
  );
  for (const target of targets) step(target.key, undefined);
  if (!outcome.ok) delete outcome.superseded;
  return outcome;
}

/**
 * The targets of an edit that their dev server takes by itself: nothing is installed, no pre-deploy command is run
 * and no restart is the rule (a command that watches, or one that serves each request from the files). An edit that
 * is a build has none. Pure.
 */
export function takenByItself(edit: EditClass): EditTarget[] {
  return edit.kind === "sync" ? edit.targets.filter(target => !target.install && !target.preDeploy && target.reload !== "none") : [];
}

/**
 * Whether a service's dev server has taken an edit by itself, asked while nothing may be started (a hold over a
 * capture): read only. It reads the containers' output and asks their health; it restarts nothing, installs nothing,
 * runs nothing and records nothing, so it is `syncEdit`'s judgement with every step that acts left out. True when
 * the reload was seen and the service is healthy, when its command serves each request from the files and it is
 * healthy, when no running service loads what changed, or when a watching server printed nothing and is healthy and
 * the file is not one it must be restarted for (what `syncEdit` calls "not confirmed" and leaves as it is). False
 * whenever `syncEdit` would act (a restart is due) or the service is not healthy: then the sync at the hold's end
 * decides. Only for a target of `takenByItself`.
 */
export async function reloadWatched(target: EditTarget, deps: Pick<SyncDeps, "containers" | "outputSince" | "healthy" | "broken" | "named" | "now" | "sleep">, options: { since: number; signal?: AbortSignal; reloadMs?: number; healthMs?: number }): Promise<boolean> {
  if (target.install || target.preDeploy || target.reload === "none") return false;
  const names = await deps.containers(target.key);
  if (names.length === 0) return false;
  if (target.paths.length > 0 && target.paths.every(cannotImport) && (await deps.named?.(target.key, target.paths).catch(() => undefined)) === false) return true;
  const healthy = async (since?: number): Promise<boolean> => {
    const began = deps.now();
    for (let wait = 25; ; wait = Math.min(250, wait * 2)) {
      if (options.signal?.aborted) return false;
      if (await deps.healthy(target.key, names).catch(() => false)) return true;
      if (deps.now() - began >= (options.healthMs ?? RELOAD_HEALTH_MS)) return false;
      if (since !== undefined && deps.broken && deps.now() - began >= BROKEN_AFTER_MS && (await deps.broken(names, since).catch(() => undefined))) return deps.healthy(target.key, names).catch(() => false);
      await deps.sleep(wait);
    }
  };
  if (target.reload === "on-request") return healthy();
  const at = await deps.outputSince(names, options.since, { timeoutMs: options.reloadMs ?? RELOAD_WAIT_MS, settleMs: 0, ...(options.signal ? { signal: options.signal } : {}) });
  if (options.signal?.aborted) return false;
  if (at !== undefined) return healthy(options.since);
  // Nothing printed: a file the server does not load is left as it is when the service is healthy; a file a runtime's
  // own watch form does not follow is a restart, which is the sync's to make.
  if (target.own === true && target.paths.some(path => !neverLoaded(path))) return false;
  return deps.healthy(target.key, names).catch(() => false);
}

/**
 * How long a dev command that has never come up may run without answering before it is given up (it has not exited
 * and printed nothing that reads as an error). A command that has come up once is no longer on trial and has the
 * service's own start bound. `RLOCAL_DEV_TRIAL_MS` says otherwise.
 */
export const DEV_TRIAL_MS = Number(process.env.RLOCAL_DEV_TRIAL_MS) > 0 ? Number(process.env.RLOCAL_DEV_TRIAL_MS) : 30_000;
/** How long output that reads as an error may stand, the service not answering, before the trial is over. */
export const DEV_TRIAL_BROKEN_MS = 2000;

/**
 * A dev command on trial (it has not come up healthy before): why it is given up now, or undefined to go on
 * waiting. It exited; or what it printed has read as an error for `DEV_TRIAL_BROKEN_MS` and it does not answer
 * (a watcher that stays up on a broken entry point); or it has run `limitMs` without answering. The service is
 * then started on its production start command at once, so a guess never leaves a service down for minutes. Pure.
 */
export function devTrialVerdict(seen: { crashed: number; exitCode?: number; runningMs: number; brokenMs?: number }, limitMs: number = DEV_TRIAL_MS): string | undefined {
  if (seen.crashed >= 1) return `its dev command exited ${seen.exitCode ?? 1}`;
  if (seen.brokenMs !== undefined && seen.brokenMs >= DEV_TRIAL_BROKEN_MS) return "its dev command printed an error and does not answer";
  if (seen.runningMs >= limitMs) return `its dev command did not answer in ${Math.round(limitMs / 1000)} s`;
  return undefined;
}

/**
 * When the daemon builds the production image by itself: after edits have been quiet this long, on a machine with
 * two CPUs or more. On one CPU a build in flight takes the dev server's reload with it (measured: docs/speed/loop.md),
 * so there the image is built when a check asks for it (a seal, and so a fork or a save, neither promotes nor builds). `RLOCAL_PRODUCTION_BUILD=background|check` says
 * otherwise; `RLOCAL_PRODUCTION_QUIET_MS` the quiet period.
 */
export function productionQuiet(env: NodeJS.ProcessEnv, cpus: number): { ms: number; why: string } {
  const quiet = Number(env.RLOCAL_PRODUCTION_QUIET_MS) > 0 ? Number(env.RLOCAL_PRODUCTION_QUIET_MS) : 10_000;
  if (env.RLOCAL_PRODUCTION_BUILD === "check") return { ms: 0, why: "RLOCAL_PRODUCTION_BUILD=check: the production image is built when a check asks for it" };
  if (env.RLOCAL_PRODUCTION_BUILD === "background") return { ms: quiet, why: `RLOCAL_PRODUCTION_BUILD=background: built by itself once edits have been quiet for ${quiet / 1000} s` };
  if (cpus >= 2) return { ms: quiet, why: `this machine has ${cpus} CPUs: built by itself once edits have been quiet for ${quiet / 1000} s` };
  return { ms: 0, why: `this machine has ${cpus || "one"} CPU${cpus > 1 ? "s" : ""}: a build beside a dev server would slow its reloads, so the production image is built when a check asks for it` };
}
