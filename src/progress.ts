import { closeSync, openSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { containerLogs } from "./docker.ts";
import type { Container } from "./docker.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY } from "./plan.ts";
import type { LocalPlan, LocalService } from "./plan.ts";

// Two things `up` owes whoever is watching it.
//
// 1. Events. `rlocal up --events <path|fd>` writes one JSON line per stage a
//    service passes through, so a UI follows a bring-up without parsing the
//    text meant for people. The text is unchanged.
//
// 2. Patience. How long a service may take to become ready comes from the
//    service itself (its healthcheck timeout), counted from the moment its
//    container exists, not from a fixed number that a slow host or a slow
//    image pull runs past.

export type Stage =
  | "up-start" // one per `up`: the services in the plan
  | "queued" // in the plan, nothing done yet
  | "image" // which image a service that is not built will run, and why
  | "building"
  | "built"
  | "build-failed"
  | "pre-deploy-start"
  | "pre-deploy-end"
  | "starting" // its container exists
  | "healthy" // its healthcheck passed
  | "ready" // done: healthy, or running with no healthcheck, or ran to completion
  | "unhealthy" // its healthcheck gave up
  | "crashed" // it exited, or keeps restarting
  | "timeout" // not ready within its start budget
  | "failed" // docker compose itself failed
  | "up-end" // one per `up`: ok or not, and how long
  | "edit-live"; // the daemon, after an `up`: an edit made live with no build (a reload or a restart); no service, no run of its own

export interface ProgressEvent {
  v: 1;
  /** ISO time. */
  ts: string;
  /** One id per `up` pass, so a file that holds several can be split. */
  run: string;
  seq: number;
  project: string;
  stage: Stage;
  /** Service name as the project spells it; "router", "scheduler" and bucket names for what rlocal adds. Absent on up-start and up-end. */
  service?: string;
  /** Compose service key, when it differs from the name or names a pre-deploy step. */
  key?: string;
  /** On `edit-live`: `sync`, how the edit was made live. */
  kind?: LocalService["kind"] | "router" | "scheduler" | "storage" | "sync";
  [detail: string]: unknown;
}

let sink: number | undefined;
let owned = false;
let run = "";
let seq = 0;
let project = "";
let scrub: (text: string) => string = text => text;

/** Where events go: a file path (appended to) or an already-open file descriptor number. Call once. */
export function openEvents(target: string | undefined): void {
  if (!target || sink !== undefined) return;
  if (/^\d+$/.test(target)) {
    sink = Number(target);
    return;
  }
  sink = openSync(target, "a", 0o600);
  owned = true;
  process.once("exit", () => {
    if (owned && sink !== undefined) closeSync(sink);
  });
}

export const eventsOpen = (): boolean => sink !== undefined;

/**
 * The event of an edit the daemon made live with no build: its generation, the services it reached, how each was
 * confirmed (`reload seen`, `restarted`, `served on request`, `not confirmed`) and how long it took. Pure.
 */
export function editLiveEvent(live: { generation: number; ms: number; synced?: Record<string, { how: string; confirmed: boolean; ms: number }> }): { stage: "edit-live"; kind: "sync"; generation: number; services: string[]; synced: Record<string, { how: string; confirmed: boolean; ms: number }>; confirmed: boolean; ms: number } {
  const synced = Object.fromEntries(Object.entries(live.synced ?? {}).map(([name, each]) => [name, { how: each.how, confirmed: each.confirmed, ms: Math.round(each.ms) }]));
  return { stage: "edit-live", kind: "sync", generation: live.generation, services: Object.keys(synced), synced, confirmed: Object.values(synced).every(each => each.confirmed), ms: Math.round(live.ms) };
}

/**
 * Writes that event to the events file of the last `up`, after its lines (never emptied here: a new `up` does
 * that). A daemon that has run no `up` of its own has no file open: it is opened to append.
 */
export function emitEditLive(file: string, live: Parameters<typeof editLiveEvent>[0]): void {
  try {
    if (sink === undefined) openEvents(file);
  } catch {
    return;
  }
  emit(editLiveEvent(live));
}

/** Starts a run. `secrets` are values that must never appear in an event, whatever a service logged. */
export function beginRun(plan: LocalPlan, secrets: string[]): void {
  run = randomUUID();
  seq = 0;
  project = plan.slug;
  const known = secrets.filter(value => value.length >= 6).sort((a, b) => b.length - a.length);
  scrub = text => known.reduce((current, value) => current.replaceAll(value, "•••"), text);
  emit({ stage: "up-start", services: plan.services.map(service => service.name), off: plan.off });
  for (const service of plan.services) {
    emit({ stage: "queued", service: service.name, kind: service.kind, ...(service.build ? { source: "build" } : { source: "image", image: service.deployed?.ref ?? service.image }) });
  }
}

export function emit(event: { stage: Stage; service?: string; key?: string; kind?: ProgressEvent["kind"]; [detail: string]: unknown }): void {
  if (sink === undefined) return;
  const line: ProgressEvent = { v: 1, ts: new Date().toISOString(), run, seq: (seq += 1), project, ...event };
  try {
    writeSync(sink, `${scrub(JSON.stringify(line))}\n`);
  } catch {
    // A reader that went away must not take the bring-up down with it.
    sink = undefined;
  }
}

/** The last lines a container wrote, repeats folded. Not yet safe to print: see `safeLines`. */
function rawLines(container: string, count = 12): string[] {
  return [...new Set(containerLogs(container, 60).split("\n").map(text => text.replace(/"t":\{[^}]*\},?/, "").trimEnd()))].filter(Boolean).slice(-count);
}

/** Lines a service logged, with every known secret removed, whoever fetched them. */
const safeLines = (lines: string[]): string[] => lines.map(text => scrub(text.length > 300 ? `${text.slice(0, 297)}…` : text));

/** The last lines a container wrote, known secrets removed, repeats folded. */
export function lastLines(container: string, count = 12): string[] {
  return safeLines(rawLines(container, count));
}

// ---- patience --------------------------------------------------------------

export interface Budget {
  seconds: number;
  /** Where the number comes from, for the message when it runs out. */
  why: string;
}

/** A pre-deploy command (a migration) with no timeout of its own. */
export const PRE_DEPLOY_SECONDS = 900;
/** A service with no healthcheck only has to stay up; this covers pulling nothing and starting. */
export const NO_HEALTHCHECK_SECONDS = 120;
/** Slack on top of a healthcheck timeout: Docker's own probe interval and start period. */
export const GRACE_SECONDS = 60;
/** How long Compose may take to create a wave's containers, which is mostly pulling images. */
export const CREATE_SECONDS = 1800;

/**
 * How long one service may take from "its container exists" to "ready".
 * `override` (--start-timeout, RLOCAL_START_TIMEOUT) replaces the derived
 * number outright; `scale` (RLOCAL_START_TIMEOUT_SCALE) stretches it.
 */
export function startBudget(service: Pick<LocalService, "healthcheck"> | undefined, options: { oneShot?: boolean; override?: number; scale?: number } = {}): Budget {
  if (options.override && options.override > 0) return { seconds: options.override, why: `--start-timeout ${options.override}` };
  const scale = Math.max(1, options.scale || 1);
  const scaled = scale > 1 ? `, times ${scale} (RLOCAL_START_TIMEOUT_SCALE)` : "";
  if (options.oneShot) return { seconds: PRE_DEPLOY_SECONDS * scale, why: `the allowance for a pre-deploy command${scaled}` };
  if (service?.healthcheck) return { seconds: (service.healthcheck.timeoutSec + GRACE_SECONDS) * scale, why: `its healthcheck timeout of ${service.healthcheck.timeoutSec}s plus ${GRACE_SECONDS}s${scaled}` };
  return { seconds: NO_HEALTHCHECK_SECONDS * scale, why: `the allowance for a service with no healthcheck${scaled}` };
}

/** The seconds asked for with --start-timeout or RLOCAL_START_TIMEOUT, if any. */
export function startTimeoutOverride(stored: number | undefined, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const fromEnv = Number(env.RLOCAL_START_TIMEOUT);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return stored && stored > 0 ? stored : undefined;
}

/**
 * Docker's own healthcheck gives up after the service's healthcheck timeout.
 * Asking for more patience than that has to reach the healthcheck too, or
 * Docker calls the service unhealthy while rlocal is still willing to wait.
 */
export function stretchHealthchecks(plan: LocalPlan, override: number | undefined): void {
  if (!override) return;
  for (const service of plan.services) {
    if (service.healthcheck && service.healthcheck.timeoutSec < override) service.healthcheck = { ...service.healthcheck, timeoutSec: override };
  }
}

// ---- following one wave of `docker compose up` ------------------------------

interface Clock {
  now(): number;
}

/**
 * Watches one wave of containers come up: emits each stage once, and says
 * which service has run out of time. cli.ts feeds it what it sees on every
 * poll and decides what to print.
 */
export class WaveTracker {
  private readonly byKey: Map<string, LocalService>;
  private readonly seen = new Map<string, number>();
  private readonly healthy = new Set<string>();
  private readonly began: number;
  private readonly plan: LocalPlan;
  private readonly before: Set<string>;
  private readonly oneShot: boolean;
  private readonly options: { override?: number; scale?: number; clock?: Clock; logs?: (container: string) => string[] };

  constructor(plan: LocalPlan, before: Set<string>, oneShot: boolean, options: { override?: number; scale?: number; clock?: Clock; logs?: (container: string) => string[] } = {}) {
    this.plan = plan;
    this.before = before;
    this.oneShot = oneShot;
    this.options = options;
    this.byKey = new Map(plan.services.map(service => [service.key, service]));
    this.began = this.now();
  }

  private now(): number {
    return (this.options.clock ?? Date).now();
  }

  private owner(key: string): LocalService | undefined {
    return this.byKey.get(this.oneShot ? key.slice(0, -"-predeploy".length) : key);
  }

  /** How an event names a compose key. */
  identity(key: string): { service: string; key?: string; kind: ProgressEvent["kind"] } {
    if (key === ROUTER_KEY) return { service: "router", key, kind: "router" };
    if (key === CRON_KEY) return { service: "scheduler", key, kind: "scheduler" };
    if (key === STORAGE_KEY) return { service: this.plan.buckets.map(bucket => bucket.name).join(", ") || "storage", key, kind: "storage" };
    const service = this.owner(key);
    return { service: service?.name ?? key, ...(service?.name !== key ? { key } : {}), kind: service?.kind };
  }

  budget(key: string): Budget {
    return startBudget(this.owner(key), { oneShot: this.oneShot, ...(this.options.override ? { override: this.options.override } : {}), ...(this.options.scale ? { scale: this.options.scale } : {}) });
  }

  begin(expected: string[]): void {
    if (!this.oneShot) return;
    for (const key of expected) emit({ stage: "pre-deploy-start", ...this.identity(key), command: this.owner(key)?.preDeploy.join(" && ") });
  }

  /** Call on every poll. `settled` is true once `docker compose up` has exited. */
  observe(expected: string[], rows: Container[], settled: boolean): void {
    for (const key of expected) {
      const mine = rows.filter(row => row.service === key);
      // A container left from the previous run may be about to be replaced.
      const current = settled ? mine : mine.filter(row => !this.before.has(row.id) || this.oneShot);
      if (current.length === 0) continue;
      if (!this.seen.has(key)) {
        this.seen.set(key, this.now());
        if (!this.oneShot) emit({ stage: "starting", ...this.identity(key), ...(mine.every(row => this.before.has(row.id)) ? { unchanged: true } : {}) });
      }
      if (!this.oneShot && !this.healthy.has(key) && current.every(row => row.health === "healthy")) {
        this.healthy.add(key);
        emit({ stage: "healthy", ...this.identity(key), ms: this.now() - this.seen.get(key)! });
      }
    }
  }

  ready(key: string, detail: { ms: number; unchanged?: boolean; ranToCompletion?: boolean }): void {
    if (this.oneShot) emit({ stage: "pre-deploy-end", ...this.identity(key), exitCode: 0, ms: Math.round(detail.ms) });
    else emit({ stage: "ready", ...this.identity(key), ms: Math.round(detail.ms), ...(detail.unchanged ? { unchanged: true } : {}), ...(detail.ranToCompletion ? { ranToCompletion: true } : {}) });
  }

  failed(key: string, container: Container | undefined, reason: string): void {
    const lines = container ? safeLines((this.options.logs ?? rawLines)(container.name)) : [];
    const exit = reason.match(/exited (\d+)/);
    const base = { ...this.identity(key), reason, ...(container ? { exitCode: container.exitCode } : {}), lastLines: lines };
    // Order matters: a timeout's message mentions the healthcheck it was derived from.
    if (/did not become ready within|did not finish within|has not created/.test(reason)) emit({ stage: "timeout", ...base });
    else if (this.oneShot && exit) emit({ stage: "pre-deploy-end", ...base, exitCode: Number(exit[1]) });
    else if (/^healthcheck failed/.test(reason)) emit({ stage: "unhealthy", ...base });
    else if (exit || /keeps crashing/.test(reason)) emit({ stage: "crashed", ...base, ...(exit ? { exitCode: Number(exit[1]) } : {}) });
    else emit({ stage: "failed", ...base });
  }

  /**
   * The first service that has used up its time, with a message that names
   * it, says where the limit came from and quotes the last thing it logged.
   */
  overdue(expected: string[], done: Set<string>, rows: Container[], settled: boolean): { key: string; reason: string } | undefined {
    const now = this.now();
    for (const key of expected) {
      if (done.has(key)) continue;
      const since = this.seen.get(key);
      if (since === undefined) continue;
      const budget = this.budget(key);
      if (now - since <= budget.seconds * 1000) continue;
      const container = rows.find(row => row.service === key);
      const last = container ? safeLines((this.options.logs ?? rawLines)(container.name)).pop() : undefined;
      const what = this.oneShot ? `${this.identity(key).service}'s pre-deploy command did not finish` : "did not become ready";
      return {
        key,
        reason: `${what} within ${budget.seconds}s (${budget.why}). Give it longer with --start-timeout <seconds> or RLOCAL_START_TIMEOUT. ${last ? `Last thing it logged: ${last.length > 160 ? `${last.slice(0, 157)}…` : last}` : "It logged nothing."}`,
      };
    }
    // Nothing created yet: Compose is still pulling images (or stuck).
    const scale = Math.max(1, this.options.scale || 1);
    const pending = expected.find(key => !done.has(key) && !this.seen.has(key));
    if (pending && !settled && now - this.began > CREATE_SECONDS * scale * 1000) {
      return { key: pending, reason: `docker compose has not created its container after ${CREATE_SECONDS * scale}s (still pulling its image?)` };
    }
    return undefined;
  }
}
