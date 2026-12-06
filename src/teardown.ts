import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
//   3. `sync` (5 s);
//   4. the save's manifest (what is left of the budget, 15 s at most): the shell a save runs last (the client's
//      `teardownWholeShell`, src/sandbox.ts; the daemon writes it beside the record when it installs this file), so
//      a resume can tell a capture that was prepared from a crash image. The manifest of an earlier save is removed
//      FIRST, before step 1: if the prepare is cut anywhere, or step 4 has no time left or is cut, the capture holds
//      no manifest and its resume reads it as a crash image (checked and reinstalled: slower, and it says so). The
//      work is not at stake in step 4: steps 1 and 3 have already put it on the disk.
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

/** The whole prepare, from its start: step 4 gets what is left of this, and is not begun with less than two seconds. */
export const TEARDOWN_BUDGET_MS = 26_000;
const WHOLE_MOST_MS = 15_000;
const WHOLE_LEAST_MS = 2_000;

/** The shell step 4 runs, written by the daemon: `<workspace's parent>/.rlocal/teardown-whole.sh`. */
export const teardownWholeFile = (root: string): string => join(dirname(resolve(root)), ".rlocal", "teardown-whole.sh");

/** The manifest a save writes last (src/sandbox.ts `WHOLE_FILE`), and the mark beside it: `<workspace's parent>/.rlocal/template-whole`. */
export const savedManifestFile = (root: string): string => join(dirname(resolve(root)), ".rlocal", "template-whole");

/**
 * The manifest of ONE teardown capture (decision `one-manifest-per-take`): `template-whole.capture.<token>`, the
 * token being the sandbox's id with only its letters and digits (the same narrowing the client's `manifestFile` does
 * for a save's and a fork's, src/sandbox.ts), which is what a resume knows of the capture it starts from. The
 * prepare writes, checks and removes this file only; a save's or a fork's manifest on the disk is another take's.
 */
export const captureToken = (sandboxId: string): string => sandboxId.replace(/[^A-Za-z0-9]/g, "") || "unknown";
export const captureManifestFile = (root: string, sandboxId: string): string => `${savedManifestFile(root)}.capture.${captureToken(sandboxId)}`;

export interface TeardownStep {
  step: "snapshot" | "containers" | "sync" | "whole";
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

/** Runs the steps on the workspace at `root`. Never throws; returns what it recorded. */
export function teardownPrepare(root: string, limits: { snapshot: number; containers: number; sync: number; budget?: number } = TEARDOWN_LIMITS_MS, deps: { removeContainers?: typeof removeWorkloadContainers } = {}): TeardownRecord {
  const startedMs = Date.now();
  // This take's own manifest from an earlier prepare is no longer what this disk is: a capture cut short must not
  // carry it. So is the one file there was before a take had its own (the old path, which a resume that predates
  // this still reads): it is nobody's take now. A save's or a fork's own file is another take's and is left.
  const own = captureManifestFile(root, process.env.RAILWAY_SANDBOX_ID ?? "");
  for (const stale of [own, `${own}.at`, `${own}.mark`, `${own}.tmp`, savedManifestFile(root), `${savedManifestFile(root)}.at`, `${savedManifestFile(root)}.tmp`]) {
    try {
      rmSync(stale, { force: true });
    } catch {}
  }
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
    const removed = (deps.removeContainers ?? removeWorkloadContainers)(resolve(root), limits.containers);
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
  // Step 4, when the daemon left its shell: the save's manifest, last, so the capture is one a resume can vouch for.
  const shell = teardownWholeFile(root);
  // A manifest vouches for the stores by "nothing was writing" and for a disk a resume can start from as it is.
  // After a container step or a sync that did not end well neither is known: no manifest is written, so the
  // capture's resume reads a crash image, never "vouched" beside "the teardown step failed" (found live under the
  // freezing seal: the removal timed out and the manifest was written all the same).
  const unsound = record.steps.find(each => (each.step === "containers" || each.step === "sync") && !each.ok);
  if (existsSync(shell) && unsound) {
    record.steps.push({ step: "whole", ok: false, ms: 0, detail: `not written: the ${unsound.step} step did not end well (${unsound.detail.slice(0, 120)}), so nothing is vouched for; the capture holds no manifest: its resume reads it as a crash image (checked and reinstalled, slower)` });
    write(true);
  } else if (existsSync(shell)) {
    const left = Math.min(WHOLE_MOST_MS, (limits.budget ?? TEARDOWN_BUDGET_MS) - (Date.now() - startedMs));
    const unread = "the capture holds no manifest: its resume reads it as a crash image (checked and reinstalled, slower)";
    if (left < WHOLE_LEAST_MS) {
      record.steps.push({ step: "whole", ok: false, ms: 0, detail: `not begun: ${Math.max(0, Math.round(left / 100) / 10)} s were left of the prepare's time; ${unread}` });
      write(true);
    } else {
      // On disk before it runs: a prepare cut inside this step has said so.
      const wholeBegan = Date.now();
      record.steps.push({ step: "whole", ok: false, ms: 0, detail: `begun and not finished; ${unread}` });
      write(true);
      const ran = spawnSync("sh", [shell], { encoding: "utf8", timeout: left, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
      const said = `${ran.stdout ?? ""}`.trim().split("\n").filter(Boolean).join(", ").slice(0, 200);
      const ok = ran.status === 0 && existsSync(own);
      record.steps[record.steps.length - 1] = {
        step: "whole",
        ok,
        ms: Date.now() - wholeBegan,
        detail: ok ? `the capture's manifest is written (${said})` : `${ran.error ? `not finished in ${Math.round(left / 100) / 10} s` : ran.status === 47 ? `the disk was still being written (${said})` : `exit ${ran.status} (${(said || `${ran.stderr ?? ""}`.trim().split("\n").pop() || "").slice(0, 200)})`}; ${unread}`,
      };
      // A manifest that is there after a step that did not end well is not one to trust.
      if (!ok) for (const file of [own, `${own}.at`, savedManifestFile(root), `${savedManifestFile(root)}.at`]) rmSync(file, { force: true });
      write(true);
    }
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
export function installTeardownPrepare(root: string, file = PRE_TEARDOWN_FILE, whole?: string): boolean {
  try {
    // Step 4's shell, when the caller has one (the daemon in a sandbox): beside the record, rewritten when it changed.
    if (whole !== undefined) {
      const shell = teardownWholeFile(root);
      let same = false;
      try {
        same = readFileSync(shell, "utf8") === whole;
      } catch {}
      if (!same) {
        mkdirSync(dirname(shell), { recursive: true });
        writeFileSync(`${shell}.tmp-${process.pid}`, whole, { mode: 0o700 });
        renameSync(`${shell}.tmp-${process.pid}`, shell);
      }
    }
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

// ---- a take's manifest and its after-check, run by the daemon (decision take-steps-in-the-daemon) ----
//
// The shells are the client's own (src/sandbox.ts `wholeWriteShell`, `wholeAfterShell`), so the manifest, the verdict
// and the words are what they were when the client ran them through `sandbox exec`. What changes is who starts the
// shell: the daemon, over the connection the client already holds, with no new exec process on a fork's path.

/** What writing a take's manifest came to. `stillMs` is the wait for a still disk; `wholeMs` the syncs and the manifest (the shell's own figure). */
export interface TakeWritten {
  ok: boolean;
  file: string;
  /** The manifest's first line as written (`save <sandbox> <kind>`). */
  firstLine?: string;
  /** Why not, in the shell's words: `the disk was still being written (<file>)` after its wait, or how it ended. */
  reason?: string;
  totalMs: number;
  stillMs?: number;
  wholeMs?: number;
  /** The length of one look for a still disk, in seconds (1, or the shorter one taken under a freeze). */
  stillLookS: number;
}

/** What the source's after-check of a take said: `whole=ok`, or `whole=<why>` (the client's words, unchanged). The take's file is removed either way. */
export interface TakeChecked {
  ok: boolean;
  said: string;
  why?: string;
  ms: number;
}

/** One look for a still disk under a freeze, in seconds: see `shorterStill`. */
export const TAKE_STILL_FROZEN_S = 0.2;

/**
 * The client's manifest shell with a shorter look for a still disk. The shell touches a mark, waits ONE SECOND, and
 * asks whether anything vouched is newer than the mark; then the mark becomes `<manifest>.at`, and the after-check
 * refuses the take if anything vouched is newer than it. So what vouches is the after-check against a mark taken
 * BEFORE the wait: every write after the mark is caught there, however long the wait was. The wait only decides how
 * early a writer is noticed (before the capture instead of after it), and it must outlast the clock's tick so that
 * "newer than the mark" can be true of a write that follows it (the kernel's coarse clock: 10 ms at most).
 *
 * Under a freeze the stores have no writer at all (their containers are frozen), so the one thing the second waits
 * for there is somebody writing the workspace, the home or rlocal's own tree beside the daemon, which the
 * after-check catches all the same. The wait is cut to `seconds` under a freeze only; under a stop seal, and for a
 * take with no seal, it stays one second. Returns the shell unchanged when its wait is not found exactly once.
 */
export function shorterStill(shell: string, seconds: number): { shell: string; changed: boolean } {
  const wait = "sleep 1; moved=";
  if (!(seconds > 0 && seconds < 1) || shell.split(wait).length !== 2) return { shell, changed: false };
  return { shell: shell.replace(wait, "sleep " + seconds + "; moved="), changed: true };
}

/** Runs one shell, awaited (the daemon answers meanwhile), bounded: its exit, what it printed, how long it took. */
export function runTakeShell(script: string, timeoutMs: number): Promise<{ status: number; out: string; ms: number; timedOut?: boolean }> {
  return new Promise(done => {
    const began = performance.now();
    let out = "";
    let timedOut = false;
    const child = spawn("sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", chunk => (out += chunk));
    child.stderr.on("data", chunk => (out += chunk));
    child.on("error", error => {
      clearTimeout(timer);
      done({ status: 127, out: String(error), ms: Math.round(performance.now() - began) });
    });
    child.on("close", code => {
      clearTimeout(timer);
      done({ status: code ?? 1, out, ms: Math.round(performance.now() - began), ...(timedOut ? { timedOut } : {}) });
    });
  });
}

/** What the manifest shell's run came to (`waited_s=`, `whole_ms=`; `whole=moving <file>` and exit 47 when the disk never stood still). */
export function takeWritten(ran: { status: number; out: string; ms: number; timedOut?: boolean }, file: string, stillLookS: number): TakeWritten {
  const wholeMs = Number(/(?:^|\n)whole_ms=(\d+)/.exec(ran.out)?.[1]);
  const moving = /(?:^|\n)whole=moving (.*)/.exec(ran.out)?.[1];
  let firstLine: string | undefined;
  try {
    firstLine = readFileSync(file, "utf8").split("\n")[0];
  } catch {}
  const ok = ran.status === 0 && Number.isFinite(wholeMs) && Boolean(firstLine) && existsSync(`${file}.at`);
  const last = ran.out.trim().split("\n").filter(Boolean).pop() ?? "";
  return {
    ok,
    file,
    ...(ok ? { firstLine } : { reason: ran.timedOut ? "not finished in its time" : ran.status === 47 ? `the disk was still being written (${moving ?? last})` : ran.status === 0 ? "the shell ended well and the manifest is not there" : `exit ${ran.status}${last ? ` (${last.slice(0, 200)})` : ""}` }),
    totalMs: ran.ms,
    ...(Number.isFinite(wholeMs) ? { wholeMs, stillMs: Math.max(0, ran.ms - wholeMs) } : {}),
    stillLookS,
  };
}

/** What the after-check's run came to: the shell's last `whole=` line is the verdict, word for word. */
export function takeChecked(ran: { status: number; out: string; ms: number; timedOut?: boolean }): TakeChecked {
  const said = ran.out.trim().split("\n").filter(line => line.startsWith("whole=")).pop() ?? "";
  if (ran.status === 0 && said === "whole=ok") return { ok: true, said, ms: ran.ms };
  const why = said.startsWith("whole=") && said !== "whole=ok" ? said.slice("whole=".length) : ran.timedOut ? "the check did not finish in its time" : `the check ended with ${ran.status} and no verdict${ran.out.trim() ? ` (${ran.out.trim().split("\n").pop().slice(0, 200)})` : ""}`;
  return { ok: false, said: said && said !== "whole=ok" ? said : `whole=${why}`, why, ms: ran.ms };
}
