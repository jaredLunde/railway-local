import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { removeWorkloadContainers } from "./docker.ts";
import { snapshot } from "./workspace.ts";

// The teardown prepare (docs/design/workspace.md, section 4.4): what a sandbox does for itself when the platform is
// about to delete it. Backboard runs `/etc/sandbox/pre-teardown`, if the file exists, for at most 30 s before it
// captures the disk; how it ends decides nothing there. So nothing here may refuse or hang: three steps, each with
// its own limit, each tried whatever became of the one before, and what was done is written down beside the workspace:
//
//   1. the work in progress is committed to refs/rlocal/wip/<branch> (10 s), so the capture holds it as a commit;
//   2. the workload containers are force-removed without waiting (10 s), so a disk booted from the capture has none
//      to start ahead of the guard;
//   3. `sync` (5 s).
//
// It never asks the daemon and never takes the lock: the daemon may be the thing that is hung. It uses an index of
// its own, so a snapshot the daemon is taking at the same moment is not in its way.
//
// The file is installed by the daemon when it starts in a sandbox (`installTeardownPrepare`, called from
// src/cli.ts `serve`): the daemon is what has work to lose, it is started at create, and a copy of the disk (a fork,
// a capture) carries the file and has it rewritten when its own daemon starts.

/** Where the platform looks. */
export const PRE_TEARDOWN_FILE = "/etc/sandbox/pre-teardown";

/** Each step's limit, and the whole prepare's: inside the platform's 30 s with room for this process to start. */
export const TEARDOWN_LIMITS_MS = { snapshot: 10_000, containers: 10_000, sync: 5_000 };

export interface TeardownStep {
  step: "snapshot" | "containers" | "sync";
  ok: boolean;
  ms: number;
  detail: string;
}

export interface TeardownRecord {
  kind: "rlocal.teardown";
  startedAt: string;
  /** Absent while the prepare runs: a record with no `finishedAt` is of a prepare that was cut short, and `steps` says how far it got. */
  finishedAt?: string;
  sandboxId?: string;
  generation?: number;
  branch?: string;
  /** The work-in-progress commit the capture holds, when there was work in progress. */
  commit?: string;
  leftOut?: string[];
  steps: TeardownStep[];
}

/** The record of the last teardown prepare run on this disk: `<workspace's parent>/.rlocal/teardown.json`. */
export const teardownFile = (root: string): string => join(dirname(resolve(root)), ".rlocal", "teardown.json");

export function readTeardown(root: string): TeardownRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(teardownFile(root), "utf8")) as TeardownRecord;
    return record?.kind === "rlocal.teardown" ? record : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the three steps on the workspace at `root`. Never throws; returns what it recorded. */
export function teardownPrepare(root: string, limits: { snapshot: number; containers: number; sync: number } = TEARDOWN_LIMITS_MS): TeardownRecord {
  const stateDir = join(root, ".railway", "local", "workspace");
  const record: TeardownRecord = { kind: "rlocal.teardown", startedAt: new Date().toISOString(), ...(process.env.RAILWAY_SANDBOX_ID ? { sandboxId: process.env.RAILWAY_SANDBOX_ID } : {}), steps: [] };
  const write = (durable = false) => {
    try {
      const file = teardownFile(root);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, `${JSON.stringify(record, null, 2)}\n`);
      if (durable) {
        const handle = openSync(`${file}.tmp`, "r");
        fsyncSync(handle);
        closeSync(handle);
      }
      renameSync(`${file}.tmp`, file);
    } catch {}
  };
  const step = (name: TeardownStep["step"], run: () => { ok: boolean; detail: string }) => {
    const began = Date.now();
    let outcome: { ok: boolean; detail: string };
    try {
      outcome = run();
    } catch (error) {
      outcome = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    record.steps.push({ step: name, ok: outcome.ok, ms: Date.now() - began, detail: outcome.detail.slice(0, 300) });
    write();
  };
  // On disk before anything is tried: a prepare that is cut short has still said that it began.
  write();
  step("snapshot", () => {
    try {
      record.generation = Number((JSON.parse(readFileSync(join(stateDir, "workspace.json"), "utf8")) as { generation?: number }).generation) || undefined;
    } catch {}
    if (record.generation === undefined) delete record.generation;
    const deadline = Date.now() + limits.snapshot;
    const taken = snapshot(root, { stateDir, index: "teardown.index", deadline, ...(record.generation ? { generation: record.generation } : {}) });
    if (taken.branch) record.branch = taken.branch;
    if (taken.commit) record.commit = taken.commit;
    if (taken.leftOut.length) record.leftOut = taken.leftOut;
    if (taken.error) return { ok: false, detail: `${Date.now() >= deadline ? `not finished in ${Math.round(limits.snapshot / 1000)} s` : taken.error}; the files are on the disk as files` };
    if (Date.now() >= deadline) return { ok: false, detail: `not finished in ${Math.round(limits.snapshot / 1000)} s; the files are on the disk as files` };
    if (!taken.branch) return { ok: false, detail: "no branch is checked out here (not a repository, or a detached HEAD): nothing was committed; the files are on the disk as files" };
    return { ok: true, detail: taken.commit ? `work in progress on ${taken.branch} is ${taken.commit.slice(0, 12)} at ${taken.ref}` : `nothing in progress on ${taken.branch}: its commits say it all` };
  });
  step("containers", () => {
    const removed = removeWorkloadContainers(resolve(root), limits.containers);
    return removed.ok ? { ok: true, detail: removed.removed.length ? `removed ${removed.removed.join(", ")}` : "none to remove" } : { ok: false, detail: removed.detail ?? "could not be removed" };
  });
  // What the record says of `sync` has to be on the disk before it: written with the step's outcome assumed, then corrected.
  const began = Date.now();
  record.steps.push({ step: "sync", ok: true, ms: 0, detail: "synced" });
  record.finishedAt = new Date().toISOString();
  write(true);
  const synced = spawnSync("sync", [], { stdio: "ignore", timeout: limits.sync, killSignal: "SIGKILL" });
  record.steps[record.steps.length - 1]!.ms = Date.now() - began;
  if (synced.status !== 0) {
    record.steps[record.steps.length - 1] = { step: "sync", ok: false, ms: Date.now() - began, detail: synced.error ? `not finished in ${Math.round(limits.sync / 1000)} s` : `sync exited ${synced.status}` };
    write(true);
  }
  return record;
}

/** The file the platform runs: this module as a script, on the workspace at `root`. `sh`, because that is all the caller promises. */
export function preTeardownScript(root: string): string {
  const self = fileURLToPath(import.meta.url);
  return [
    "#!/bin/sh",
    "# Written by rlocal's daemon (src/teardown.ts). The platform runs this for at most 30 s before it captures the disk of a",
    "# sandbox it is about to delete: the work in progress is committed, workload containers are removed, the disk is synced.",
    "# Best effort; what was done is in the workspace's parent, .rlocal/teardown.json.",
    `exec ${quote(process.execPath)} --experimental-strip-types --disable-warning=ExperimentalWarning ${quote(self)} ${quote(resolve(root))}`,
    "",
  ].join("\n");
}

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** Writes the platform's pre-teardown file for the workspace at `root`. Returns false (and changes nothing) where it cannot. */
export function installTeardownPrepare(root: string, file = PRE_TEARDOWN_FILE): boolean {
  try {
    const script = preTeardownScript(root);
    try {
      if (readFileSync(file, "utf8") === script) return true;
    } catch {}
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp-${process.pid}`, script, { mode: 0o755 });
    chmodSync(`${file}.tmp-${process.pid}`, 0o755);
    renameSync(`${file}.tmp-${process.pid}`, file);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const limits = (process.env.RLOCAL_TEARDOWN_LIMITS_MS ?? "").split(",").map(Number);
  // Whatever happens below, this process is gone inside the platform's limit.
  setTimeout(() => process.exit(1), 28_000).unref();
  const record = teardownPrepare(process.argv[2] ?? process.cwd(), limits.length === 3 && limits.every(value => value > 0) ? { snapshot: limits[0]!, containers: limits[1]!, sync: limits[2]! } : TEARDOWN_LIMITS_MS);
  for (const each of record.steps) process.stdout.write(`${each.ok ? "ok" : "FAILED"} ${each.step} (${each.ms} ms): ${each.detail}\n`);
  process.exit(record.steps.every(each => each.ok) ? 0 : 1);
}
