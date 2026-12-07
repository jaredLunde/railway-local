// Dev mode at run time (decisions edits-reach-a-dev-server, dev-command-is-found-not-asked): rlocal's own record of
// it in the workspace, which edits need no build, and what makes an edit live without one. The plan's side is
// src/plan.ts `planDev`; the rules that find a dev command are src/dev-command.ts; the daemon calls these from
// src/cli.ts and src/workspace-server.ts. Everything that asks Docker comes in through `SyncDeps`, so the rules are
// tested without it.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { detectDev, findDevCommand } from "./dev-command.ts";
import { forcesBuild, planDev, preDeployDue } from "./plan.ts";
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

/** Writes `dev`, `mode` and `modeChosen` on every service of the plan, from rlocal's record, the source and what is known of each image. */
export function annotateDev(plan: LocalPlan, stateDir: string, mode: "dev" | "production", image: (service: LocalService) => ImageFacts | undefined): LocalPlan {
  return planDev(plan, { mode, state: readDevState(stateDir), files: sourceFiles, find: findDevCommand, detect: detectDev, image, root: plan.root });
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
   * The detection's output, for choosing a command when the found one fails: what was read of the source
   * (language, framework, packageManager, scripts, entryPoints, start), every candidate command with the rule that
   * gave it (`by`: platform, ours, request), which one is `chosen`, and for each one tried and given up
   * `rejected`: why (one sentence), the port it did not answer on, its exit code when it had exited, its last lines.
   */
  found?: DevFound;
  /** When a reload of the dev command was last seen after an edit; absent until one is. */
  reloadSeenAt?: string;
  /** Its dev server failed after an edit (it exited, or what it printed reads as an error): when, and its last lines. */
  failed?: { at: string; lines: string[] };
}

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
  /** Run the pre-deploy command for this edit, and why it is or is not. */
  preDeploy: boolean;
  preDeploySaid?: string;
}

export interface EditClass {
  /** `sync`: no image is built and nothing is planned. `build`: the daemon's apply. `none`: nothing that runs is made from what changed. */
  kind: "sync" | "build" | "none";
  /** With `build`: the first reason. */
  why?: string;
  targets: EditTarget[];
}

/**
 * What an edit of `paths` (relative to the root) needs, against the plan as last applied. A build when a path is
 * the project's definition or beside it (`iac`: its directory; undefined when everything is beside it), when it is
 * in the source of a service that runs its image as built, or when it forces a build (a manifest, a lockfile, the
 * builder's own inputs, `.dockerignore`). Otherwise the edit is already in every mounted container: a sync. Pure.
 */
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
      if (forcesBuild(inside)) {
        build ??= `${path} changes what ${service.name}'s image is built from (a manifest, a lockfile or the builder's own input)`;
        continue;
      }
      const target = targets.get(service.key) ?? { key: service.key, name: service.name, paths: [], reload: service.dev.reload, ...(service.dev.command ? { command: service.dev.command } : {}), preDeploy: false };
      target.paths.push(inside);
      targets.set(service.key, target);
    }
  }
  if (build) return { kind: "build", why: build, targets: [] };
  for (const target of targets.values()) {
    const service = plan.services.find(each => each.key === target.key)!;
    if (!service.preDeploy.length || service.cron) continue;
    const due = target.paths.find(path => preDeployDue(path, service.preDeploy));
    target.preDeploy = due !== undefined;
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
  /**
   * A broken save is known as fast as a good one: whether a container of `names` is not running, or has printed
   * what reads as an error since `sinceMs` (its lines). Asked while a reloaded service is not yet healthy.
   */
  broken?(names: string[], sinceMs: number): Promise<{ why: string; lines: string[]; exited?: boolean } | undefined>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface Synced {
  /** How the edit became live. */
  how: "reload seen" | "restarted" | "served on request" | "not confirmed";
  /** False for "served on request" (the command's rule says the next request sees the files) and "not confirmed" (a watching server printed nothing after the write and is healthy): no reload was seen. */
  confirmed: boolean;
  /** In words, for a tool's result. */
  said: string;
  ms: number;
  /** For "reload seen": how long after the write the dev server's output was timed by Docker (its own reload), of `ms`. */
  printedAfterMs?: number;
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
}

export const RELOAD_WAIT_MS = 5000;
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
      const done = (how: Synced["how"], confirmed: boolean, said: string, printedAfterMs?: number) => {
        outcome.synced[target.name] = { how, confirmed, said, ms: deps.now() - began, ...(printedAfterMs !== undefined ? { printedAfterMs } : {}), ...(target.preDeploySaid ? { preDeploy: target.preDeploySaid } : {}) };
        options.onReady?.(target.key);
      };
      if (target.preDeploy) {
        const ran = await deps.preDeploy(target.key);
        if (!ran.ok) return fail(target.name, [`${target.name}'s pre-deploy command failed on this edit`, ...ran.lines.slice(-12)]);
      }
      const names = await deps.containers(target.key);
      if (names.length === 0) return fail(target.name, [`${target.name} has no running container to reach with this edit`]);
      if (target.reload === "on-request") {
        if ((await untilHealthy(target.key, names, options.healthMs ?? RELOAD_HEALTH_MS)) !== true) return fail(target.name, [`${target.name} is not healthy after the edit`, ...(await deps.lastLines(names[0]!))]);
        return done("served on request", false, "synced, reload not confirmed: its dev command serves the next request from the files as they are");
      }
      if (target.reload === "watches") {
        const at = await deps.outputSince(names, options.since(target.key), { timeoutMs: options.reloadMs ?? RELOAD_WAIT_MS, settleMs: options.overlap ? 300 : 0, ...(options.signal ? { signal: options.signal } : {}) });
        if (at !== undefined) {
          const up = await untilHealthy(target.key, names, options.healthMs ?? RELOAD_HEALTH_MS, options.since(target.key));
          if (up !== true) return fail(target.name, up ? [`${target.name}'s dev server failed after the edit: ${up.why}`, ...up.lines.slice(-12)] : [`${target.name}'s dev server reloaded and is not healthy after the edit`, ...(await deps.lastLines(names[0]!))]);
          outcome.seen[target.name] = at;
          return done("reload seen", true, "the dev server's own reload was seen in its output after the write, and it is healthy", Math.max(0, Math.round(at - options.since(target.key))));
        }
        // A newer edit arrived while its reload was waited for: nothing was restarted, and the next sync waits anew.
        if (options.signal?.aborted) return void (outcome.superseded = true);
        outcome.notSeen.push(target.name);
        // No reload seen and the service is healthy: nothing is restarted. Saving a file the server does not load (a
        // README, a test) reloads nothing on a laptop either, and bouncing the service for it would be an outage
        // for nothing. It is said as what it is: synced, not confirmed. Only a dev process that has exited or is
        // not healthy is restarted.
        const unconfirmed = () => done("not confirmed", false, `synced, reload not confirmed: its dev server printed nothing in ${Math.round((options.reloadMs ?? RELOAD_WAIT_MS) / 1000)} s after the write and is healthy (a file it does not load reloads nothing)`);
        if (await deps.healthy(target.key, names).catch(() => false)) return unconfirmed();
        // Not healthy at the bound, and its process has not exited: a reload that began late is what this looks
        // like (measured on one loaded CPU: a watcher that restarted its process 7.5 s after the write). It is
        // given as long again to answer before anything is restarted; what it printed says which it was.
        const late = await untilHealthy(target.key, names, options.lateMs ?? RELOAD_LATE_MS, options.since(target.key));
        if (late === true) {
          const at = await deps.outputSince(names, options.since(target.key), { timeoutMs: 0, settleMs: 0 });
          if (at === undefined) return unconfirmed();
          outcome.seen[target.name] = at;
          outcome.notSeen.pop();
          return done("reload seen", true, "the dev server's own reload was seen in its output after the write (late), and it is healthy", Math.max(0, Math.round(at - options.since(target.key))));
        }
        if (late && !late.exited) return fail(target.name, [`${target.name}'s dev server failed after the edit: ${late.why}`, ...late.lines.slice(-12)]);
      }
      const restarted = await deps.restart(names);
      if (!restarted.ok) return fail(target.name, [`${target.name} could not be restarted${restarted.detail ? `: ${restarted.detail}` : ""}`]);
      const restartedAt = restarted.at ?? deps.now();
      const back = await untilHealthy(target.key, names, options.startMs?.(target.key) ?? 60_000, restartedAt);
      if (back !== true) return fail(target.name, back ? [`${target.name} failed after it was restarted on the edit: ${back.why}`, ...back.lines.slice(-12)] : [`${target.name} did not come back healthy after it was restarted on the edit`, ...(await deps.lastLines(names[0]!))]);
      done("restarted", true, target.reload === "watches" ? "its dev server was not healthy after the edit and no reload was seen, so its containers were restarted and are healthy" : "its containers were restarted on the edit and are healthy");
    }),
  );
  if (!outcome.ok) delete outcome.superseded;
  return outcome;
}

/**
 * When the daemon builds the production image by itself: after edits have been quiet this long, on a machine with
 * two CPUs or more. On one CPU a build in flight takes the dev server's reload with it (measured: docs/speed/loop.md),
 * so there the image is built when a check or a seal asks for it. `RLOCAL_PRODUCTION_BUILD=background|check` says
 * otherwise; `RLOCAL_PRODUCTION_QUIET_MS` the quiet period.
 */
export function productionQuiet(env: NodeJS.ProcessEnv, cpus: number): { ms: number; why: string } {
  const quiet = Number(env.RLOCAL_PRODUCTION_QUIET_MS) > 0 ? Number(env.RLOCAL_PRODUCTION_QUIET_MS) : 10_000;
  if (env.RLOCAL_PRODUCTION_BUILD === "check") return { ms: 0, why: "RLOCAL_PRODUCTION_BUILD=check: the production image is built when a check, a fork or a save asks for it" };
  if (env.RLOCAL_PRODUCTION_BUILD === "background") return { ms: quiet, why: `RLOCAL_PRODUCTION_BUILD=background: built by itself once edits have been quiet for ${quiet / 1000} s` };
  if (cpus >= 2) return { ms: quiet, why: `this machine has ${cpus} CPUs: built by itself once edits have been quiet for ${quiet / 1000} s` };
  return { ms: 0, why: `this machine has ${cpus || "one"} CPU${cpus > 1 ? "s" : ""}: a build beside a dev server would slow its reloads, so the production image is built when a check, a fork or a save asks for it` };
}
