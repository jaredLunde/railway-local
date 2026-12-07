// What every live harness does before it starts anything on raildev, in one place (docs/DIRECTIVES.md, "Running on
// raildev"; the same behaviour as test/mcp/down-base-live.ts, which carries its own copy):
//
//   - nothing is started while the coordinator's /tmp/raildev-hold exists;
//   - nothing is started while /tmp/raildev-quiet exists and is another's (a timed run of someone else's is in flight);
//     the file is created only when absent, never overwritten, and removed only when its content is this process's;
//   - one functional slot (/tmp/raildev-slot-N, a directory with an `owner` file) is held for the whole run, never
//     more than one, and never taken while /tmp/t3-harness.lock is held by a timing run;
//   - a real T3 thread also holds /tmp/t3-harness.lock (owner's first line `thread`), a timing run holds it as `timing`;
//   - everything held is released when the process exits, and only what this process took.
//
// This module starts nothing by being imported. The line that keeps a live harness out of a bare `node --test` stays
// in each harness, as its first statement:
//
//   if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOLD = "/tmp/raildev-hold";

/** The commit a run was made on (the checkout's HEAD), for its report: the ledger believes no report that records none. */
/**
 * Asked in a sandbox after a bring-up (shake-out of 2026-12-07: a start from a template was found running an image not
 * built from the checkout's code, with a check passing on it): for every running container, its image and when that
 * image was created against when the container started; and for each service with code, whether the source file in
 * the container is the one in the sandbox's workspace. Prints lines; reads only.
 */
export const IMAGE_PROVENANCE = `cd /work/launchpad* 2>/dev/null; echo "now $(date -u +%FT%TZ) head $(git rev-parse --short HEAD 2>/dev/null) dirty $(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"; for c in $(docker ps --format '{{.Names}}'); do i=$(docker inspect -f '{{.Image}}' "$c"); echo "container $c image $(docker inspect -f '{{.Config.Image}}' "$c") imageCreated $(docker inspect -f '{{.Created}}' "$i" | cut -c1-19)Z started $(docker inspect -f '{{.State.StartedAt}}' "$c" | cut -c1-19)Z"; done; for pair in api:src/index.ts web:views.js web:server.js web:index.html web:src/index.ts hello:src/index.ts hello:index.ts worker:src/index.ts; do s=\${pair%%:*}; f=\${pair#*:}; [ -f "apps/$s/$f" ] || continue; w=$(sha256sum < "apps/$s/$f" | cut -c1-12); for c in $(docker ps --format '{{.Names}}' | grep -E -- "-$s-[0-9]+$"); do h=$(docker exec "$c" sh -c "cat /app/$f 2>/dev/null || cat $f 2>/dev/null" | sha256sum | cut -c1-12); echo "code $c $f container=$h workspace=$w $([ "$h" = "$w" ] && echo SAME || echo DIFFERENT)"; done; done`;

/** The lines of IMAGE_PROVENANCE as a record for a report, with the verdict on each image against the run's start. */
export function provenanceOf(output: string, runStartedAt: Date, template: string | undefined): { template: string; containers: string[]; code: string[]; builtBeforeTheRun: string[]; differentCode: string[] } {
  const lines = output.split("\n").map(line => line.trim()).filter(Boolean);
  const containers = lines.filter(line => line.startsWith("container "));
  const code = lines.filter(line => line.startsWith("code "));
  const builtBeforeTheRun = containers.filter(line => / image rlocal\//.test(line) && Date.parse(/imageCreated (\S+)/.exec(line)?.[1] ?? "") < runStartedAt.getTime()).map(line => line.split(" ")[1]!);
  return { template: template ?? "none: not started from a template", containers, code, builtBeforeTheRun, differentCode: code.filter(line => / DIFFERENT$/.test(line)) };
}

export const repoCommit = (repo: string): string => spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

/**
 * A worktree made for a frozen commit has no `demo/node_modules`: git does not track it, and without it the copy of
 * the demo a harness makes cannot evaluate `.railway/railway.ts` ("imports railway/iac, but the package is not
 * installed"), so the agent stops at the plan and every later check fails for a reason that is not the product's.
 * (Found 2026-12-07: test/t3/uber.ts from a fresh worktree, 21 of 46.) A harness that copies the demo calls this
 * first and stops on what it returns: one line saying what to do, or undefined when the packages are there.
 */
export function demoPackagesMissing(repo: string): string | undefined {
  if (existsSync(join(repo, "demo", "node_modules", "railway"))) return undefined;
  return `${join(repo, "demo", "node_modules")} has no railway package: this checkout (a new worktree?) was never installed. Run \`npm install\` in ${join(repo, "demo")}, or link an installed checkout's: ln -s <main checkout>/demo/node_modules ${join(repo, "demo", "node_modules")}. Nothing was started.`;
}
const QUIET_FILE = "/tmp/raildev-quiet";
const LOCK = "/tmp/t3-harness.lock";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface Room {
  /** The slot this run holds (its path). */
  slot: string;
  /** Waits while another's quiet file exists. Call it before each thing that starts a sandbox, a fork or a browser. */
  quiet(): Promise<void>;
  /** Makes the quiet file this run's own (waiting for another's to go first): for a timed stretch only. */
  takeQuiet(what: string): Promise<void>;
  /** Removes the quiet file when, and only when, it is this run's. */
  releaseQuiet(): void;
  /** Releases the quiet file, the lock and the slot, if this run holds them. Also runs when the process exits. */
  release(): void;
  /** Set this to what must be undone when the run is told to stop (SIGINT, SIGTERM): it is awaited, then the process exits. */
  onStop: () => Promise<void>;
}

export interface RoomOptions {
  /** Slot numbers to try, in order. Default 1 and 2 (LIVE_SLOTS=2,1 overrides). Slot 3 is only for a run of exactly one small sandbox and no forks. */
  slots?: number[];
  /** `thread`: the run drives a real T3 thread (one T3 window at a time). `timing`: the run's numbers will be quoted, so nothing else may run meanwhile. */
  lock?: "thread" | "timing";
}

/**
 * Takes what a live run must hold, waiting for as long as that takes, and says what it holds.
 * `who` is one line for the `owner` files: the harness's path and what it will start (how many sandboxes, what size).
 */
export async function enterLive(who: string, options: RoomOptions = {}): Promise<Room> {
  const mine = `pid ${process.pid},`;
  const owner = (first = ""): string => `${first ? `${first}\n` : ""}${who}\n${mine} since ${new Date().toISOString().slice(11, 19)}Z\n`;
  const ownerOf = (dir: string): string | undefined => {
    try {
      return readFileSync(join(dir, "owner"), "utf8");
    } catch {
      return undefined;
    }
  };
  const quietIsMine = (): boolean => {
    try {
      return readFileSync(QUIET_FILE, "utf8").includes(mine);
    } catch {
      return false;
    }
  };
  const quiet = async (): Promise<void> => {
    for (let waited = 0; existsSync(QUIET_FILE) && !quietIsMine(); waited += 5) {
      if (waited % 60 === 0) console.log(`      waiting: ${QUIET_FILE} is another's (${waited} s)`);
      await sleep(5000);
    }
  };
  /** A timing run holds the lock: a lock directory whose owner file is absent, or whose first line is `timing`. */
  const timingRuns = (): boolean => existsSync(LOCK) && (ownerOf(LOCK) === undefined || ownerOf(LOCK)!.split("\n")[0]!.trim() === "timing");

  let slot: string | undefined;
  let lock = false;
  const release = (): void => {
    if (quietIsMine()) rmSync(QUIET_FILE, { force: true });
    for (const held of [lock ? LOCK : undefined, slot]) {
      // Never one this process does not hold.
      if (!held || !ownerOf(held)?.includes(mine)) continue;
      rmSync(join(held, "owner"), { force: true });
      try {
        rmdirSync(held);
      } catch {
        // Not empty: not this run's to force.
      }
    }
    lock = false;
    slot = undefined;
  };
  process.on("exit", release);

  const candidates = (process.env.LIVE_SLOTS ? process.env.LIVE_SLOTS.split(",").map(Number) : (options.slots ?? [1, 2])).map(n => `/tmp/raildev-slot-${n}`);
  const began = Date.now();
  for (let waited = 0; !slot; waited += 5) {
    await quiet();
    if (!existsSync(HOLD) && !timingRuns()) {
      for (const candidate of candidates) {
        try {
          mkdirSync(candidate);
          writeFileSync(join(candidate, "owner"), owner());
          slot = candidate;
          break;
        } catch {
          // Held by someone else.
        }
      }
    }
    if (slot) break;
    if (waited % 60 === 0) console.log(`      waiting: ${existsSync(HOLD) ? `${HOLD} exists` : timingRuns() ? `${LOCK} is held by a timing run` : `${candidates.join(", ")} held`} (${waited} s)`);
    await sleep(5000);
  }
  for (let waited = 0; options.lock && !lock; waited += 5) {
    if (!existsSync(HOLD)) {
      try {
        mkdirSync(LOCK);
        writeFileSync(join(LOCK, "owner"), owner(options.lock));
        lock = true;
        break;
      } catch {
        // Held by another thread or a timing run.
      }
    }
    if (waited % 60 === 0) console.log(`      waiting: ${LOCK} is held (${waited} s): ${(ownerOf(LOCK) ?? "no owner file").split("\n").slice(0, 2).join("; ")}`);
    await sleep(5000);
  }
  console.log(`      holding ${slot}${lock ? ` and ${LOCK} (${options.lock})` : ""} after ${Math.round((Date.now() - began) / 1000)} s`);

  const room: Room = {
    slot: slot!,
    quiet,
    async takeQuiet(what) {
      for (;;) {
        await quiet();
        try {
          writeFileSync(QUIET_FILE, `${who} ${mine} ${what} ${new Date().toISOString()}\n`, { flag: "wx" });
          return;
        } catch {
          // Made by another between the look and the write: wait for it.
        }
      }
    },
    releaseQuiet() {
      if (quietIsMine()) rmSync(QUIET_FILE, { force: true });
    },
    release,
    onStop: async () => {},
  };
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    process.on(signal, () => {
      void room.onStop().catch(() => {}).finally(() => process.exit(code));
    });
  }
  return room;
}
