// What a copied disk carries of the hosts that ran on its source, and how each is settled (docs/decisions.md
// "copy-settle"). A host is a server an agent works through inside the sandbox (door A's T3). Its state is on the
// disk, so a fork, a start from a template and a resume all boot with the source's identity and with whatever turn
// was in flight when the copy was taken; left alone, the host would take the source's name and carry that turn on by
// itself. The ready procedure (src/workspace-server.ts) calls `settleHosts` before it ends open; `restoreHosts` puts
// back what was changed once the host has started here and its own recovery has run.
//
// Everything a host needs known about it is in the table below, and nowhere else: the workspace core knows only
// "settle" and "restore". "Carried or own" is told by the sandbox id in the stash this module writes, never by a name.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** One host's part of the table. `stash` is JSON the host's own `settle` wrote and its `restore` reads back. */
export interface Host {
  name: string;
  /** Where this host keeps its state on this machine: every place that exists. */
  bases(home: string): string[];
  /** Makes the carried state unable to act by itself. Returns what it cleared, in words, and what to put back later. */
  settle(base: string): { cleared: string[]; stash: unknown };
  /** Whether the host, started here, has finished its own startup recovery. Undefined: cannot be told. */
  recovered(base: string): boolean | undefined;
  /** Puts back what `settle` changed. Returns what it restored, in words. */
  restore(base: string, stash: unknown): string[];
}

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const writeJson = (file: string, value: unknown): void => {
  writeFileSync(`${file}.tmp-${process.pid}`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp-${process.pid}`, file);
};

/** What a T3 setting was before the settle: absent (T3's default is true), or its value. */
type Was = { absent: true } | { value: unknown };
const CONTINUE = "continueThreadsAfterServerUpdate";
const OVERRIDES = "projectSettingsOverrides";

/**
 * T3 0.1.x (read in 0.1.13's bundle and seen live by door A, test/door-a/runs/gate/).
 *  - Identity: `<base>/userdata/environment-id`. Removed, T3 mints a new one at its next start.
 *  - Turns in flight: at startup T3 reads `<base>/userdata/settings.json` ONCE, then cancels each run it finds
 *    running and continues it if `continueThreadsAfterServerUpdate` (default true when absent) holds for the
 *    thread's project: the server-wide key, or that project's own in `projectSettingsOverrides`. Settled: the key is
 *    false server-wide and in every override, each remembered as it was.
 *  - Recovery is done when no row of `orchestration_v2_projection_runs` (userdata/statev2.sqlite) has
 *    `completed_at` NULL. Asked with Node's own sqlite, read-only; where that cannot be had it cannot be told, and the
 *    caller waits a fixed time instead.
 *  - Restoring starts nothing (checked live 60 s after). Only the keys are put back, into the file as it then is, so
 *    a setting the user changed meanwhile is kept; a file that did not exist and holds nothing else is removed.
 */
export const T3: Host = {
  name: "t3",
  bases: home => [...new Set([process.env.T3CODE_HOME, join(home, ".t3"), "/root/.t3"].filter((base): base is string => Boolean(base)))].filter(base => existsSync(join(base, "userdata"))),
  settle: base => {
    const cleared: string[] = [];
    const identity = join(base, "userdata", "environment-id");
    if (existsSync(identity)) {
      rmSync(identity, { force: true });
      cleared.push("its identity (environment-id)");
    }
    const file = join(base, "userdata", "settings.json");
    const existed = existsSync(file);
    const settings = readJson(file) ?? {};
    const server: Was = CONTINUE in settings ? { value: settings[CONTINUE] } : { absent: true };
    const overrides: Record<string, Was> = {};
    const projects = settings[OVERRIDES];
    if (projects && typeof projects === "object" && !Array.isArray(projects)) {
      for (const [project, override] of Object.entries(projects as Record<string, unknown>)) {
        if (!override || typeof override !== "object") continue;
        const own = override as Record<string, unknown>;
        overrides[project] = CONTINUE in own ? { value: own[CONTINUE] } : { absent: true };
        own[CONTINUE] = false;
      }
    }
    settings[CONTINUE] = false;
    writeJson(file, settings);
    const on = [server, ...Object.values(overrides)].filter(was => "absent" in was || was.value !== false).length;
    cleared.push(`turns in flight will not continue by themselves (${CONTINUE} off server-wide${Object.keys(overrides).length ? ` and in ${Object.keys(overrides).length} project override${Object.keys(overrides).length === 1 ? "" : "s"}` : ""}; ${on} of them allowed it)`);
    return { cleared, stash: { existed, server, overrides } };
  },
  recovered: base => {
    const database = join(base, "userdata", "statev2.sqlite");
    if (!existsSync(database)) return undefined;
    try {
      // Node's own sqlite (22.5 and later); `require` so that a Node without it is "cannot be told", not a crash.
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => { prepare(sql: string): { get(): unknown }; close(): void } };
      const opened = new DatabaseSync(database, { readOnly: true });
      try {
        const row = opened.prepare("SELECT COUNT(*) AS open FROM orchestration_v2_projection_runs WHERE completed_at IS NULL").get() as { open?: number } | undefined;
        return Number(row?.open ?? 0) === 0;
      } finally {
        opened.close();
      }
    } catch {
      return undefined;
    }
  },
  restore: (base, stash) => {
    const kept = stash as { existed?: boolean; server?: Was; overrides?: Record<string, Was> };
    const file = join(base, "userdata", "settings.json");
    const settings = readJson(file) ?? {};
    const put = (target: Record<string, unknown>, was: Was | undefined) => {
      if (!was) return;
      if ("absent" in was) delete target[CONTINUE];
      else target[CONTINUE] = was.value;
    };
    put(settings, kept.server);
    const projects = settings[OVERRIDES];
    if (projects && typeof projects === "object" && !Array.isArray(projects)) {
      for (const [project, was] of Object.entries(kept.overrides ?? {})) {
        const own = (projects as Record<string, unknown>)[project];
        if (own && typeof own === "object") put(own as Record<string, unknown>, was);
      }
    }
    if (kept.existed === false && Object.keys(settings).length === 0) rmSync(file, { force: true });
    else writeJson(file, settings);
    return [`${CONTINUE} as it was (${kept.server && "value" in kept.server ? JSON.stringify(kept.server.value) : "absent"}${Object.keys(kept.overrides ?? {}).length ? `, ${Object.keys(kept.overrides ?? {}).length} project override${Object.keys(kept.overrides ?? {}).length === 1 ? "" : "s"}` : ""})`];
  },
};

/** Every host the daemon knows. A host that is not installed costs one `existsSync` per place it might be. */
export const HOSTS: Host[] = [T3];

interface Stash {
  /** The sandbox this was settled FOR: a stash naming another sandbox is itself carried, and is not this one's to restore. */
  sandbox: string;
  host: string;
  base: string;
  at: string;
  stash: unknown;
}

const stashDir = (stateDir: string): string => join(stateDir, "settled");
const stashFile = (stateDir: string, host: string, base: string): string => join(stashDir(stateDir), `${host}-${createHash("sha256").update(base).digest("hex").slice(0, 12)}.json`);

/**
 * Settles every known host's carried state, for the sandbox `sandboxId`. Run again (the ready procedure was killed
 * and is completed by the next caller) it settles nothing twice: a host already settled for this sandbox keeps the
 * first record of how things were. A stash left by the source (it was mid-settle when copied) is the source's and is
 * replaced. Returns what was cleared, for /ready's `steps`.
 */
export function settleHosts(stateDir: string, sandboxId: string, options: { home?: string; hosts?: Host[] } = {}): string[] {
  const cleared: string[] = [];
  for (const host of options.hosts ?? HOSTS) {
    for (const base of host.bases(options.home ?? homedir())) {
      const file = stashFile(stateDir, host.name, base);
      const before = readJson(file) as Stash | undefined;
      if (before?.sandbox === sandboxId) continue;
      // The source's own stash says how things were BEFORE the source was settled: that, not the settled state, is
      // what this copy puts back in its turn.
      const settled = host.settle(base);
      mkdirSync(stashDir(stateDir), { recursive: true });
      writeJson(file, { sandbox: sandboxId, host: host.name, base, at: new Date().toISOString(), stash: before && before.host === host.name ? mergeStash(before.stash, settled.stash) : settled.stash } satisfies Stash);
      cleared.push(...settled.cleared.map(what => `${host.name}: ${what}`));
    }
  }
  return cleared;
}

/** A copy of a disk that was itself settled and not yet restored: what "was" is the older record's, where it has one. */
function mergeStash(older: unknown, newer: unknown): unknown {
  if (!older || typeof older !== "object" || !newer || typeof newer !== "object") return newer;
  const was = older as { existed?: boolean; server?: Was; overrides?: Record<string, Was> };
  const now = newer as { existed?: boolean; server?: Was; overrides?: Record<string, Was> };
  return { existed: was.existed ?? now.existed, server: was.server ?? now.server, overrides: { ...now.overrides, ...was.overrides } };
}

/** The hosts settled for this sandbox and not yet restored. */
export function settledHosts(stateDir: string, sandboxId: string): Array<{ host: string; base: string }> {
  let names: string[] = [];
  try {
    names = readdirSync(stashDir(stateDir));
  } catch {}
  return names.flatMap(name => {
    const kept = readJson(join(stashDir(stateDir), name)) as Stash | undefined;
    return kept?.sandbox === sandboxId ? [{ host: kept.host, base: kept.base }] : [];
  });
}

/**
 * Restores each host settled for this sandbox whose recovery has run (`force`: whatever it says, for the caller whose
 * bounded wait is over). Returns what was restored; a host not yet recovered is left for the next call.
 */
export function restoreHosts(stateDir: string, sandboxId: string, options: { force?: boolean; hosts?: Host[] } = {}): { restored: string[]; waiting: string[] } {
  const restored: string[] = [];
  const waiting: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(stashDir(stateDir));
  } catch {}
  for (const name of names) {
    const file = join(stashDir(stateDir), name);
    const kept = readJson(file) as Stash | undefined;
    if (!kept || kept.sandbox !== sandboxId) continue;
    const host = (options.hosts ?? HOSTS).find(candidate => candidate.name === kept.host);
    if (!host) continue;
    const recovered = host.recovered(kept.base);
    if (!options.force && recovered !== true) {
      waiting.push(`${host.name}: ${recovered === false ? "its startup recovery has not finished" : "whether its startup recovery has run cannot be told"}`);
      continue;
    }
    restored.push(...host.restore(kept.base, kept.stash).map(what => `${host.name}: ${what}`));
    rmSync(file, { force: true });
  }
  return { restored, waiting };
}
