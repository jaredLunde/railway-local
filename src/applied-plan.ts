/**
 * The plan that was last applied, whoever asked for it.
 *
 * The daemon classifies an edit (made live in place, restarted, rebuilt, not this project's) against a plan. That
 * plan is the one last applied to the project, not the one the daemon happened to load when it started: an `up` that
 * applies another one (a slice, a tree, another environment) writes the arguments it planned with here, in rlocal's
 * state, and tells a running daemon, which loads the plan again from them and replaces its own. A daemon started
 * later reads the same record at its start. The daemon is not restarted for it: a restart loses the watch.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Options } from "./load.ts";

export const APPLIED_PLAN_FILE = "applied-up.json";

/** The arguments of an `up` that decide what is planned: what the daemon must plan with to see the same plan. */
export type PlanOptions = Pick<Options, "file" | "environment" | "maxReplicas" | "publicDomains" | "slice" | "treeDirs" | "fromEnvironment" | "fromFile" | "truth" | "target" | "startTimeout" | "frameOrigins">;

export interface AppliedPlan {
  at: string;
  options: PlanOptions;
}

const KEYS = ["file", "environment", "maxReplicas", "publicDomains", "slice", "treeDirs", "fromEnvironment", "fromFile", "truth", "target", "startTimeout", "frameOrigins"] as const;

export function planOptions(flags: Options): PlanOptions {
  const picked: Record<string, unknown> = {};
  for (const key of KEYS) if (flags[key] !== undefined) picked[key] = flags[key];
  return picked as PlanOptions;
}

/** Written by the `up` that applied, once its apply has succeeded. */
export function writeAppliedPlan(stateDir: string, options: PlanOptions, at = new Date().toISOString()): AppliedPlan {
  const record: AppliedPlan = { at, options };
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, APPLIED_PLAN_FILE);
  writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.${process.pid}.tmp`, file);
  return record;
}

export function readAppliedPlan(stateDir: string): AppliedPlan | undefined {
  try {
    const record = JSON.parse(readFileSync(join(stateDir, APPLIED_PLAN_FILE), "utf8")) as AppliedPlan;
    return record && typeof record.options === "object" && record.options ? record : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The flags a daemon plans and applies with: those it was started with, and from the last applied `up` what that one
 * chose that the daemon's own arguments do not carry. Always made from the started flags, so an `up` that names no
 * slice leaves the daemon naming none either (load's remembered one decides, as it did for that `up`). The environment is not named again: load remembers the one that was read with
 * what was read (and which is the truth), which is the plan that was applied; naming it would read it anew. The file,
 * the environment's name and the replica bound are the daemon's own arguments: an `up` with others starts another daemon.
 */
export function withAppliedPlan<F extends Options>(started: F, applied: AppliedPlan | undefined): F {
  if (!applied) return started;
  const { slice, treeDirs, publicDomains, startTimeout, frameOrigins } = applied.options;
  return {
    ...started,
    ...(slice ? { slice } : {}),
    ...(treeDirs && Object.keys(treeDirs).length ? { treeDirs } : {}),
    ...(publicDomains ? { publicDomains } : {}),
    ...(startTimeout !== undefined ? { startTimeout } : {}),
    ...(frameOrigins ? { frameOrigins } : {}),
  };
}

/** What /state says of it: when the plan in use was applied and with what, and when this daemon took it up. */
export interface PlanInUse {
  appliedAt: string;
  adoptedAt: string;
  /** "start": read when the daemon started. "up": handed over by an `up` while it ran. */
  how: "start" | "up";
  options: PlanOptions;
}

/**
 * The daemon's plan: loaded at its start from the last applied arguments, and loaded again, replacing what it holds,
 * each time an `up` says it has applied (`adopt`). `load` is the daemon's own (src/load.ts).
 */
export class DaemonPlan<F extends Options, L> {
  flags: F;
  current!: L;
  inUse: PlanInUse | undefined;
  private readonly stateDir: string;
  private readonly started: F;
  private readonly load: (flags: F) => Promise<L>;

  constructor(stateDir: string, started: F, load: (flags: F) => Promise<L>) {
    this.stateDir = stateDir;
    this.started = started;
    this.flags = started;
    this.load = load;
  }

  private async take(how: "start" | "up"): Promise<L> {
    const applied = readAppliedPlan(this.stateDir);
    const flags = withAppliedPlan(this.started, applied);
    // Loaded before anything is replaced: a plan that does not load leaves the one in use as it is.
    const loaded = await this.load(flags);
    this.flags = flags;
    this.current = loaded;
    this.inUse = applied ? { appliedAt: applied.at, adoptedAt: new Date().toISOString(), how, options: applied.options } : undefined;
    return loaded;
  }

  start(): Promise<L> {
    return this.take("start");
  }

  adopt(): Promise<L> {
    return this.take("up");
  }
}

/**
 * How the daemon takes a plan an `up` hands over: at once, and once more after whatever its queue holds. Never from
 * behind the queue: the `up` that asks still holds the apply lock, and an apply of the daemon's own, ahead in the
 * queue, is waiting for that lock, so an answer from behind it never comes and the `up` never ends (found live). The
 * second take is for an apply of the daemon's that was under way: it puts its own plan back when it ends.
 * `answered` is what the `up` waits for; `queue` is the daemon's queue from here.
 */
export function handOver(take: () => Promise<void>, queue: Promise<void>): { answered: Promise<void>; queue: Promise<void> } {
  const answered = take();
  return {
    answered,
    queue: queue.then(() =>
      answered.then(
        () => take().catch(() => undefined),
        () => undefined,
      ),
    ),
  };
}
