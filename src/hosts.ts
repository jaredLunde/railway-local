// What a copied disk carries of the hosts that ran on its source, and how each is settled (docs/decisions.md
// "copy-settle"). A host is a server an agent works through inside the sandbox (door A's T3). Its state is on the
// disk, so a fork, a start from a template and a resume all boot with the source's identity and with whatever turn
// was in flight when the copy was taken; left alone, the host would take the source's name and carry that turn on by
// itself. The ready procedure (src/workspace-server.ts) calls `settleHosts` before it ends open; `restoreHosts` puts
// back what was changed once the host has started here and its own recovery has run.
//
// Everything a host needs known about it is in the table below, and nowhere else: the workspace core knows only
// "settle" and "restore". "Carried or own" is told by the sandbox id in the stash this module writes, never by a name.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** One host's part of the table. `stash` is JSON the host's own `settle` wrote and its `restore` reads back. */
export interface Host {
  name: string;
  /** How a provider's process under this host's server is recognised (a word of its command line). */
  providers: string[];
  /** This host's server among the machine's processes, if it runs here. */
  server(table: Array<{ pid: number; command: string }>, home: string): { pid: number } | undefined;
  /** The version installed here, if it can be read, and whether this table's knowledge is of that version. */
  version(base: string): { version?: string; claimed: boolean };
  /** A settled host is put back no sooner than this after its server is first seen (it reads its settings once, first thing). */
  restoreAfterMs: number;
  /** And no later than this, whatever it says of its recovery (or cannot say). */
  restoreByMs: number;
  /** Where this host keeps its state on this machine: every place that exists. */
  bases(home: string): string[];
  /** Makes the carried state unable to act by itself. Returns what it cleared, in words, and what to put back later. */
  settle(base: string, running?: { pid: number }): { cleared: string[]; stash: unknown; unsettled?: string };
  /** Whether the host, started here, has finished its own startup recovery. Undefined: cannot be told. */
  recovered(base: string): boolean | undefined;
  /** Puts back what `settle` changed. Returns what it restored, in words. */
  restore(base: string, stash: unknown): string[];
  /** The turns in flight in this host right now, as its own state says: which, and since when if it says. Undefined: cannot be told. */
  turns(base: string): Array<{ id: string; since?: number }> | undefined;
  /**
   * A turn counts as work for at most this long from its request (docs/decisions.md "long-think-2", 1): the same
   * bound as a shell command under the host, so a hung or stopped agent, or a version whose recovery never closes
   * the row, holds a sandbox for this long and no longer.
   */
  turnMaxMs: number;
}

/** The machine's processes: pid and command line. */
export function processes(): Array<{ pid: number; command: string }> {
  const listed = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return (listed.stdout ?? "").split("\n").flatMap(line => {
    const found = /^\s*(\d+)\s+(.*)$/.exec(line);
    return found ? [{ pid: Number(found[1]), command: found[2]! }] : [];
  });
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
  providers: ["claude", "codex"],
  // The server T3's own launcher starts is `<runner> serve --host … --port … --base-dir "$HOME/.t3"`, and it records
  // itself in userdata/server-runtime.json (pid, serverVersion). On a copy that record is the source's until the
  // settle removes it, so a pid from it counts only if that process is here and is a server by its command line.
  server: (table, home) => {
    const serving = (command: string) => /(^|[\/\s])t3(code)?(\.[cm]?js)?\b.*\sserve(\s|$)/.test(command) || (/\sserve(\s|$)/.test(command) && command.includes("--base-dir"));
    for (const base of T3.bases(home)) {
      const recorded = Number(readJson(join(base, "userdata", "server-runtime.json"))?.pid) || 0;
      const row = recorded ? table.find(candidate => candidate.pid === recorded) : undefined;
      if (row && /\sserve(\s|$)/.test(row.command)) return { pid: row.pid };
    }
    const found = table.find(row => serving(row.command));
    return found ? { pid: found.pid } : undefined;
  },
  // What is installed says its own version: `<base>/runtime/versions/<version>/.install-complete` holds it. A
  // version this table was not written from is settled the same way (the files are where they are, or they are
  // not) and is not claimed.
  version: base => {
    let versions: string[] = [];
    try {
      versions = readdirSync(join(base, "runtime", "versions")).filter(name => existsSync(join(base, "runtime", "versions", name, ".install-complete")));
    } catch {}
    const version = versions.sort((one, two) => one.localeCompare(two, undefined, { numeric: true })).at(-1);
    return { ...(version ? { version } : {}), claimed: Boolean(version && /^0\.1\./.test(version)) };
  },
  restoreAfterMs: 5000,
  restoreByMs: 60_000,
  // T3's launcher passes `--base-dir "$HOME/.t3"`; root's is looked at too, for a daemon run as another user.
  bases: home => [...new Set([join(home, ".t3"), "/root/.t3"])].filter(base => existsSync(join(base, "userdata"))),
  settle: (base, running) => {
    const cleared: string[] = [];
    // Its server already runs on this copy (it was started before anything of rlocal met the disk): its identity
    // is in use and its recovery has read the settings. Nothing is changed under it, and nothing is claimed.
    if (running) {
      const unsettled = `its server was already running on this copy (pid ${running.pid}) when the disk was first settled here, so nothing of it was changed: it runs with the identity the disk carried, the same as the sandbox this disk came from, and any turn that was in flight there may have continued here`;
      return { cleared: [`NOT settled: ${unsettled}`], stash: null, unsettled };
    }
    const runtime = join(base, "userdata", "server-runtime.json");
    if (existsSync(runtime)) {
      rmSync(runtime, { force: true });
      cleared.push("the source's server record (server-runtime.json)");
    }
    // Every copy gets a new identity, a resume too (docs/decisions.md "copy-identity").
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
    const open = t3OpenRuns(base);
    return open === undefined ? undefined : open.length === 0;
  },
  // A turn in flight is a run with no `completed_at`. Which thread and since when are read from whichever of the
  // row's columns say so (the table's other columns were not read from T3's source: names are tried, none assumed).
  turns: base =>
    t3OpenRuns(base)?.map(row => {
      const id = String(row.thread_id ?? row.threadId ?? row.thread ?? row.run_id ?? row.id ?? "?");
      const at = row.requested_at ?? row.requestedAt ?? row.started_at ?? row.startedAt ?? row.created_at ?? row.createdAt;
      const since = typeof at === "number" ? (at < 1e11 ? at * 1000 : at) : typeof at === "string" && Number.isFinite(Date.parse(at)) ? Date.parse(at) : undefined;
      return { id, ...(since ? { since } : {}) };
    }),
  turnMaxMs: 2 * 3600_000,
  restore: (base, stash) => {
    if (!stash) return [];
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

/** T3's runs with no `completed_at`, read-only with Node's own sqlite (22.5 and later). Undefined: no database, no such table, or no sqlite. */
function t3OpenRuns(base: string): Array<Record<string, unknown>> | undefined {
  const database = join(base, "userdata", "statev2.sqlite");
  if (!existsSync(database)) return undefined;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => { prepare(sql: string): { all(): unknown[] }; close(): void } };
    const opened = new DatabaseSync(database, { readOnly: true });
    try {
      return opened.prepare("SELECT * FROM orchestration_v2_projection_runs WHERE completed_at IS NULL LIMIT 50").all() as Array<Record<string, unknown>>;
    } finally {
      opened.close();
    }
  } catch {
    return undefined;
  }
}

/** Every host the daemon knows. A host that is not installed costs one `existsSync` per place it might be. */
export const HOSTS: Host[] = [T3];

interface Stash {
  /** The sandbox this was settled FOR: a stash naming another sandbox is itself carried, and is not this one's to restore. */
  sandbox: string;
  host: string;
  base: string;
  at: string;
  /** The host's version as read at the settle, and whether the table claims to know that version. */
  version?: string;
  claimed: boolean;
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
export function settleHosts(stateDir: string, sandboxId: string, options: { home?: string; hosts?: Host[] } = {}): { cleared: string[]; unsettled: Array<{ host: string; base: string; why: string }> } {
  const cleared: string[] = [];
  const unsettled: Array<{ host: string; base: string; why: string }> = [];
  let table: Array<{ pid: number; command: string }> | undefined;
  for (const host of options.hosts ?? HOSTS) {
    for (const base of host.bases(options.home ?? homedir())) {
      const file = stashFile(stateDir, host.name, base);
      const before = readJson(file) as Stash | undefined;
      if (before?.sandbox === sandboxId) continue;
      // The source's own stash says how things were BEFORE the source was settled: that, not the settled state, is
      // what this copy puts back in its turn.
      const settled = host.settle(base, host.server((table ??= processes()), options.home ?? homedir()));
      cleared.push(...settled.cleared.map(what => `${host.name}: ${what}`));
      // Left as it is: there is nothing to put back, so no record of how things were is kept.
      if (settled.unsettled) {
        unsettled.push({ host: host.name, base, why: settled.unsettled });
        continue;
      }
      const read = host.version(base);
      mkdirSync(stashDir(stateDir), { recursive: true });
      if (settled.stash) cleared.push(`${host.name}: put back when its server has started here and its recovery has run, ${Math.round(host.restoreByMs / 1000)} s after that start at the latest${read.claimed ? "" : `; version ${read.version ?? "not readable"} is not one this was written from: settled the same way, not claimed`}`);
      writeJson(file, { sandbox: sandboxId, host: host.name, base, at: new Date().toISOString(), ...(read.version ? { version: read.version } : {}), claimed: read.claimed, stash: before && before.host === host.name ? mergeStash(before.stash, settled.stash) : settled.stash } satisfies Stash);
    }
  }
  return { cleared, unsettled };
}

/** A copy of a disk that was itself settled and not yet restored: what "was" is the older record's, where it has one. */
function mergeStash(older: unknown, newer: unknown): unknown {
  if (!older || typeof older !== "object" || !newer || typeof newer !== "object") return newer;
  const was = older as { existed?: boolean; server?: Was; overrides?: Record<string, Was> };
  const now = newer as { existed?: boolean; server?: Was; overrides?: Record<string, Was> };
  return { existed: was.existed ?? now.existed, server: was.server ?? now.server, overrides: { ...now.overrides, ...was.overrides } };
}

/** How long the SQLite checks of a home may take, all together, before they are given up and the files left as they are. */
export const HOME_CHECK_MS = 20_000;

/** How long the pass over a home's `.jsonl` files may take. */
export const JSONL_CHECK_MS = 5000;

const SQLITE_CHECK = [
  'const { DatabaseSync } = require("node:sqlite"); const out = {};',
  "for (const file of process.argv.slice(1)) {",
  // Opened for writing, with its -wal and -shm beside it: SQLite's own recovery runs before the check reads a page.
  '  try { const db = new DatabaseSync(file); const rows = db.prepare("PRAGMA integrity_check").all(); db.close(); const first = String(Object.values(rows[0] ?? {})[0] ?? "no answer"); out[file] = rows.length === 1 && first === "ok" ? "ok" : first.slice(0, 160); }',
  '  catch (error) { out[file] = `cannot be opened (${String(error && error.message).slice(0, 160)})`; }',
  "}",
  "console.log(JSON.stringify(out));",
].join("\n");

/** The check by the `sqlite3` program, for a Node with no `node:sqlite`: the same pragma, the same recovery. Undefined when there is no such program or no answer in time. */
export function sqliteCli(file: string, limitMs = HOME_CHECK_MS): string | undefined {
  const ran = spawnSync("sqlite3", [file, "PRAGMA integrity_check;"], { encoding: "utf8", timeout: limitMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  if (ran.error || ran.signal) return undefined;
  const said = `${ran.stdout ?? ""}`.trim();
  if (ran.status === 0 && said === "ok") return "ok";
  return (said || `${ran.stderr ?? ""}`.trim() || `sqlite3 exited ${ran.status}`).split("\n").slice(0, 3).join("; ").slice(0, 200);
}

/**
 * SQLite's own integrity check of each database, in a process of its own so that it is bounded in time: by this
 * Node's `node:sqlite` (behind a flag from 22.5, without one from 22.13: both are tried), and for a file that got
 * no answer that way, by the `sqlite3` program if the machine has one. `undefined` for a file: not checked (neither
 * is here, or the time ran out). `how` is for tests: which ways may be tried.
 */
export function sqliteIntegrity(files: string[], limitMs = HOME_CHECK_MS, how: Array<"node" | "cli"> = ["node", "cli"]): Record<string, string | undefined> {
  if (files.length === 0) return {};
  const deadline = Date.now() + limitMs;
  let answers: Record<string, string | undefined> = {};
  for (const flags of how.includes("node") ? [["--experimental-sqlite"], []] : []) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const ran = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", ...flags, "-e", SQLITE_CHECK, ...files], { encoding: "utf8", timeout: left, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    try {
      answers = JSON.parse((ran.stdout ?? "").trim().split("\n").pop() ?? "") as Record<string, string>;
      break;
    } catch {
      // Out of time: the next way would only take more. Otherwise this Node did not take the flag, or has no sqlite.
      if (ran.signal) return {};
    }
  }
  if (how.includes("cli")) {
    for (const file of files) {
      const left = deadline - Date.now();
      if (answers[file] !== undefined || left <= 0) continue;
      answers[file] = sqliteCli(file, left);
    }
  }
  return answers;
}

/** Moves a file aside under a dated name, with whatever stands beside it under `suffixes`. Returns the new name of the file. */
function setAside(file: string, stamp: string, suffixes: string[] = []): string {
  const aside = `${file}.damaged-${stamp}`;
  renameSync(file, aside);
  for (const suffix of suffixes) {
    try {
      renameSync(`${file}${suffix}`, `${aside}${suffix}`);
    } catch {}
  }
  return aside;
}

const parses = (file: string): boolean => {
  try {
    JSON.parse(readFileSync(file, "utf8"));
    return true;
  } catch {
    return false;
  }
};

/** `.jsonl` files under a directory: at most `most`, no deeper than eight levels, no symlink followed. */
function jsonlFiles(directory: string, most: number, depth = 0, found: string[] = []): string[] {
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {}
  for (const entry of entries) {
    if (found.length >= most) break;
    const path = join(directory, entry.name);
    if (entry.isDirectory() && depth < 8) jsonlFiles(path, most, depth + 1, found);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) found.push(path);
  }
  return found;
}

/** A `.jsonl` whose last line was cut (no newline after it, and it is not JSON): the cut line is removed. True when it was. */
export function trimCutLine(file: string): boolean {
  const WINDOW = 1024 * 1024;
  const size = statSync(file).size;
  if (size === 0) return false;
  // The last byte first, read-only: a file that ends in a newline (nearly every one) costs one byte read, not its
  // tail. On a copied disk every byte asked for is fetched, and this runs before anything is served.
  const peek = openSync(file, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(peek, last, 0, 1, size - 1);
    if (last[0] === 0x0a) return false;
  } finally {
    closeSync(peek);
  }
  const handle = openSync(file, "r+");
  try {
    const length = Math.min(size, WINDOW);
    const tail = Buffer.alloc(length);
    readSync(handle, tail, 0, length, size - length);
    if (tail[length - 1] === 0x0a) return false;
    const newline = tail.lastIndexOf(0x0a);
    // A last line longer than the window is not judged.
    if (newline < 0 && size > length) return false;
    const last = tail.subarray(newline + 1).toString("utf8");
    try {
      JSON.parse(last);
      return false;
    } catch {}
    ftruncateSync(handle, size - (length - (newline + 1)));
    return true;
  } finally {
    closeSync(handle);
  }
}

/**
 * The start-side checks of a home's live-written state (the save's manifest names the places as `checked-at-start`:
 * `.t3`, `.claude`, `.claude.json`, `.cache`). A save cannot make these still: a host and an agent write them all the
 * time, so a copy may hold one caught mid-write. Run by the settle, on every copy of any kind, before anything is
 * served. What is judged, and nothing else there:
 *  - `.t3/userdata/statev2.sqlite` and `server-owner.sqlite`: SQLite's own integrity check, opened with the -wal
 *    and -shm present so its recovery runs first, bounded in time. One that fails is set aside under a dated name
 *    and the host starts clean: the home's thread history did not come back, and the line says so. Not touched
 *    while a host's server runs here (`hostRuns`), nor when the check could not be made.
 *  - `.claude.json` must parse; if not, the newest `.claude/backups/.claude.json.backup.*` that parses is put in
 *    its place and the damaged file set aside.
 *  - a `.jsonl` under `.t3` or `.claude` whose last line was cut has that line removed.
 * Returns what it found and did, in words; an empty list when everything was whole.
 */
export function checkHome(home: string, options: { hostRuns?: boolean; limitMs?: number; now?: Date } = {}): string[] {
  const said: string[] = [];
  // What was checked and found whole: said in one line at the end, so that silence can only mean "did not run".
  const whole: string[] = [];
  const stamp = (options.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const databases = ["statev2.sqlite", "server-owner.sqlite"].map(name => join(home, ".t3", "userdata", name)).filter(file => existsSync(file));
  if (databases.length && options.hostRuns) said.push("the home's databases were not checked: a host's server already runs here");
  else if (databases.length) {
    const checked = sqliteIntegrity(databases, options.limitMs);
    for (const file of databases) {
      const name = file.slice(home.length + 1);
      const answer = checked[file];
      if (answer === "ok") {
        whole.push(name);
        continue;
      }
      if (answer === undefined) {
        said.push(`${name} could not be checked (no answer in ${Math.round((options.limitMs ?? HOME_CHECK_MS) / 1000)} s, or this machine has neither node:sqlite nor sqlite3): left as it is`);
        continue;
      }
      try {
        const aside = setAside(file, stamp, ["-wal", "-shm"]);
        said.push(`${name} failed SQLite's integrity check (${answer}): set aside as ${aside.slice(home.length + 1)}; the host starts clean${name.endsWith("statev2.sqlite") ? ", and the home's thread history did not come back" : ""}`);
      } catch (error) {
        said.push(`${name} failed SQLite's integrity check (${answer}) and could not be set aside (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }
  const settings = join(home, ".claude.json");
  if (existsSync(settings) && parses(settings)) whole.push(".claude.json");
  else if (existsSync(settings)) {
    let backups: string[] = [];
    try {
      backups = readdirSync(join(home, ".claude", "backups"))
        .filter(name => name.startsWith(".claude.json.backup."))
        .map(name => join(home, ".claude", "backups", name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    } catch {}
    const good = backups.find(parses);
    try {
      const aside = setAside(settings, stamp);
      if (good) {
        writeFileSync(`${settings}.tmp-${process.pid}`, readFileSync(good));
        renameSync(`${settings}.tmp-${process.pid}`, settings);
        said.push(`.claude.json did not parse (cut while it was being written): the backup ${good.slice(home.length + 1)} was put in its place; the damaged file is ${aside.slice(home.length + 1)}`);
      } else said.push(`.claude.json did not parse and no backup of it does: set aside as ${aside.slice(home.length + 1)}; the agent CLI starts as new`);
    } catch (error) {
      said.push(`.claude.json did not parse and could not be replaced (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  let trimmed = 0;
  // Bounded in time as the databases are: this runs before anything is served, and a home can hold many logs.
  const began = Date.now();
  const files = [join(home, ".t3"), join(home, ".claude")].flatMap(directory => jsonlFiles(directory, 5000));
  let looked = 0;
  for (const file of files) {
    if (Date.now() - began > JSONL_CHECK_MS) break;
    looked += 1;
    try {
      if (trimCutLine(file)) trimmed += 1;
    } catch {}
  }
  if (looked < files.length) said.push(`${files.length - looked} of ${files.length} .jsonl files were not looked at for a cut last line (the ${Math.round(JSONL_CHECK_MS / 1000)} s for it ran out)`);
  if (trimmed) said.push(`${trimmed} .jsonl file${trimmed === 1 ? "" : "s"} had a last line cut while it was being written: that line was removed`);
  if (looked - trimmed > 0) whole.push(`${looked - trimmed} .jsonl file${looked - trimmed === 1 ? "" : "s"}`);
  said.push(whole.length ? `the home's live-written state: checked, whole: ${whole.join(", ")}` : said.length ? "the home's live-written state: nothing else was there to check" : "the home's live-written state: checked, nothing there (no .t3 database, no .claude.json, no .jsonl)");
  return said;
}

/** The hosts settled for this sandbox and not yet restored. */
export function settledHosts(stateDir: string, sandboxId: string): Array<{ host: string; base: string; version?: string; claimed: boolean }> {
  let names: string[] = [];
  try {
    names = readdirSync(stashDir(stateDir));
  } catch {}
  return names.flatMap(name => {
    const kept = readJson(join(stashDir(stateDir), name)) as Stash | undefined;
    return kept?.sandbox === sandboxId ? [{ host: kept.host, base: kept.base, ...(kept.version ? { version: kept.version } : {}), claimed: kept.claimed === true }] : [];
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
    // Which of the two ended the wait: the host's own state showed its recovery done, or the host's bound passed
    // with it not done or not readable (a run it never closes would otherwise keep this "waiting" for ever).
    const by = recovered === true ? "recovery" : "bound";
    const how = by === "recovery" ? "its startup recovery was seen finished (no run left open)" : `forced at the host's bound of ${Math.round(host.restoreByMs / 1000)} s after its server was seen: ${recovered === false ? "its state still showed a run open" : "whether its recovery had run could not be told"}`;
    const what = host.restore(kept.base, kept.stash).map(line => `${host.name}: ${line}; ${how}`);
    restored.push(...what);
    rmSync(file, { force: true });
    const record = readJson(join(stateDir, SETTLED_FILE)) as (Settled & { sandbox?: string }) | undefined;
    if (record?.sandbox === sandboxId && what.length) {
      try {
        writeJson(join(stateDir, SETTLED_FILE), { ...record, restored: [...(record.restored ?? []), { host: host.name, at: new Date().toISOString(), by, what: what.join("; ") }] });
      } catch {}
    }
  }
  return { restored, waiting };
}

// ---- the one step: "this disk's mark names another sandbox: clear what was carried, then write this one's" ----------

/** In the workspace's state directory: the id of the sandbox this disk was last settled for. One line, so a shell can compare it. */
export const MARK_FILE = "settled-for";
/** Beside it: when, from which sandbox, and what was cleared. */
export const SETTLED_FILE = "settled.json";

export interface Settled {
  /** This disk was another sandbox's: something was (or would have been) carried. */
  copy: boolean;
  /** The sandbox the disk came from, when the disk says. */
  from?: string;
  /** Hosts found already running on the copy when it was first settled: left as they were, and why, in words to print. */
  unsettled?: Array<{ host: string; base: string; why: string }>;
  /** Hosts whose settings were put back since, and which of the two ended the wait: its recovery was seen done, or the host's own bound passed. */
  restored?: Array<{ host: string; at: string; by: "recovery" | "bound"; what: string }>;
  cleared: string[];
  at?: string;
}

/**
 * The sandbox's own record, written by whoever created it (src/sandbox.ts; `/work/.rlocal/seed.json`, beside the
 * project): `sandbox` is the id of the sandbox this disk is now in, rewritten by the client on every copy.
 */
export function seedRecord(stateDir: string, file = join(stateDir, "..", "..", "..", "..", ".rlocal", "seed.json")): { sandbox?: string } {
  const record = readJson(file) ?? {};
  return typeof record.sandbox === "string" && record.sandbox ? { sandbox: record.sandbox } : {};
}

const pidOf = (file: string): number => {
  try {
    return Number(readFileSync(file, "utf8").split("\n")[0]) || 0;
  } catch {
    return 0;
  }
};
/** The sandbox a session's pid file names on its second line ("" when it names none: older code). */
const sessionSandbox = (file: string): string => {
  try {
    return (readFileSync(file, "utf8").split("\n")[1] ?? "").trim();
  } catch {
    return "";
  }
};
/** Whether `pid` is alive here and is an rlocal daemon or session by its command line. */
const ownProcess = (pid: number): boolean => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return /\bup\b.*--serve\b/.test(spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout ?? "");
};

/**
 * Settles a copied disk (docs/decisions.md "copy-settle", "copy-settle-2"). `stateDir` is the workspace's state
 * directory (`.railway/local/workspace`). ONE idempotent step, run wherever the disk is first met in a sandbox: at
 * the daemon's start before it listens, first in the ready procedure, and by `rlocal settle` (src/settle.ts) from a
 * login shell with no daemon running. When the mark names this sandbox it does nothing (one small read).
 *
 * A disk is a copy when its mark names another sandbox, or, never marked, when its manifest does (a disk sealed by
 * code older than the mark). A disk with neither is this sandbox's own first boot under this code: it is marked and
 * nothing is cleared, so a running sandbox's hold, host and turns survive rlocal's own upgrade.
 *
 * What a copy carried, and what is done about each:
 *  - `keep.json`, an explicit hold of up to hours: removed.
 *  - `host.json`, the registered host's pid (the source's): removed.
 *  - `runs/<name>`: every run is the source's and is marked so (`carried`, holding the source's id); one with no
 *    result loses its `pid`, so that no process of this machine can make it read as running. Output stays readable.
 *  - `../alive.pid`, the counted session's pid: by the time a daemon runs here it is this sandbox's own session's
 *    (the session writes it before it starts the daemon); met earlier (from a login shell), it is the source's:
 *    removed when it names another sandbox (the file's second line), or, written by older code that named none,
 *    unless that pid is an rlocal process of this machine.
 *  - each known host's carried identity and leave to continue turns (`settleHosts`). Every copy gets a new host
 *    identity: a fork, a start from a template, and a resume alike (docs/decisions.md "copy-identity"; the record's
 *    `continues` is a fact for people and is read nowhere here). A host whose server already runs on the copy is
 *    left as it is and named in `unsettled`.
 * The mark is written last: a step killed half-way is done again by the next caller, and every part bears that.
 */
export function settleCopy(stateDir: string, sandboxId: string, options: { home?: string; hosts?: Host[] } = {}): Settled {
  const mark = join(stateDir, MARK_FILE);
  let marked = "";
  try {
    marked = readFileSync(mark, "utf8").trim();
  } catch {}
  if (marked === sandboxId) return { copy: false, cleared: [] };
  const manifest = (readJson(join(stateDir, "manifest.json"))?.sandboxId as string | undefined) || undefined;
  const from = marked || (manifest && manifest !== sandboxId ? manifest : undefined);
  mkdirSync(stateDir, { recursive: true });
  if (!from) {
    writeFileSync(mark, `${sandboxId}\n`);
    return { copy: false, cleared: [] };
  }
  const cleared: string[] = [];
  for (const [file, what] of [["keep.json", "an explicit keep"], ["host.json", "the registered host"]] as const) {
    if (!existsSync(join(stateDir, file))) continue;
    rmSync(join(stateDir, file), { force: true });
    cleared.push(what);
  }
  let runs: string[] = [];
  try {
    runs = readdirSync(join(stateDir, "runs"));
  } catch {}
  let flying = 0;
  let marked_ = 0;
  for (const name of runs) {
    const dir = join(stateDir, "runs", name);
    if (existsSync(join(dir, "carried"))) continue;
    try {
      writeFileSync(join(dir, "carried"), `${from}\n`);
      marked_ += 1;
      if (!existsSync(join(dir, "status")) && existsSync(join(dir, "pid"))) {
        rmSync(join(dir, "pid"), { force: true });
        flying += 1;
      }
    } catch {}
  }
  if (marked_) cleared.push(`${marked_} run${marked_ === 1 ? "" : "s"} of the source marked as its own${flying ? ` (${flying} in flight there: how ${flying === 1 ? "it" : "they"} ended is not known here)` : ""}`);
  const session = join(dirname(stateDir), "alive.pid");
  // A file that names its sandbox is this sandbox's or it is not; one from older code names none, and is kept only
  // if its pid is an rlocal process of this machine.
  const sessionOf = sessionSandbox(session);
  if (existsSync(session) && (sessionOf ? sessionOf !== sandboxId : !ownProcess(pidOf(session)))) {
    rmSync(session, { force: true });
    rmSync(join(dirname(stateDir), "alive.ended.json"), { force: true });
    cleared.push("the source's session pid file");
  }
  // The turns the save recorded in flight: on this copy they are not orphans, they ended on the source. Said once,
  // here; kept so that `turnsWithoutServer` does not report them (a turn in flight the save did not record is one).
  const atSave = savedTurns(join(stateDir, TURNS_AT_SAVE));
  rmSync(join(stateDir, TURNS_AT_SAVE), { force: true });
  if (atSave.length) {
    writeJson(join(stateDir, TURNS_ENDED), { from, turns: atSave });
    const first = atSave[0]!;
    cleared.push(`${atSave.length === 1 ? "a turn" : `${atSave.length} turns`} in flight when the save was taken (${first.host} thread ${first.id}${first.since ? `, since ${new Date(first.since).toISOString()}` : ""}${atSave.length > 1 ? `, and ${atSave.length - 1} more` : ""}): ${atSave.length === 1 ? "it" : "they"} ended on the source, not here`);
  } else rmSync(join(stateDir, TURNS_ENDED), { force: true });
  // The home's live-written state, checked before any host is settled or started on it (`checkHome`).
  // Only a home this was told of, or a sandbox's own: never a person's home directory on their own machine.
  const home = options.home ?? (process.env.RAILWAY_SANDBOX_ID ? homedir() : undefined);
  if (home) {
    try {
      const table = processes();
      cleared.push(...checkHome(home, { hostRuns: (options.hosts ?? HOSTS).some(host => host.server(table, home) !== undefined) }));
    } catch (error) {
      cleared.push(`the home's live-written state could not be checked (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const hosts = settleHosts(stateDir, sandboxId, options);
  cleared.push(...hosts.cleared);
  const settled: Settled = { copy: true, from, cleared, ...(hosts.unsettled.length ? { unsettled: hosts.unsettled } : {}), at: new Date().toISOString() };
  writeJson(join(stateDir, SETTLED_FILE), { sandbox: sandboxId, ...settled });
  writeFileSync(`${mark}.tmp-${process.pid}`, `${sandboxId}\n`);
  renameSync(`${mark}.tmp-${process.pid}`, mark);
  return settled;
}

/**
 * The stdio tool servers registered with the agent CLIs of this home, each as its command line's words: Claude's
 * (`~/.claude.json`: `mcpServers`, and each project's), a project's own (`<root>/.mcp.json`) and Codex's
 * (`~/.codex/config.toml`: `[mcp_servers.<name>]`, `command` and `args`). A server reached over the network has no
 * command and is not listed. An agent starts these as it starts and again whenever it likes (a resumed session, a
 * reconnect): they are its equipment, never a command it runs (`hostWorkOf`). Never throws.
 */
export function toolServers(home: string, roots: string[] = []): string[][] {
  const found: string[][] = [];
  const take = (servers: unknown): void => {
    if (!servers || typeof servers !== "object") return;
    for (const entry of Object.values(servers as Record<string, unknown>)) {
      const server = entry as { command?: unknown; args?: unknown } | null;
      if (!server || typeof server.command !== "string" || !server.command) continue;
      found.push([server.command, ...(Array.isArray(server.args) ? server.args.map(String) : [])]);
    }
  };
  const claude = readJson(join(home, ".claude.json"));
  take(claude?.mcpServers);
  for (const project of Object.values((claude?.projects as Record<string, { mcpServers?: unknown }> | undefined) ?? {})) take(project?.mcpServers);
  for (const root of roots) take(readJson(join(root, ".mcp.json"))?.mcpServers);
  try {
    // The two keys of each `[mcp_servers.<name>]` table, as Codex writes them: a string, and an array of strings on one line.
    for (const table of readFileSync(join(home, ".codex", "config.toml"), "utf8").split(/^\[/m)) {
      if (!/^mcp_servers\.[^\]\n]+\]/.test(table)) continue;
      const command = /^command\s*=\s*("(?:[^"\\]|\\.)*")\s*$/m.exec(table)?.[1];
      const args = /^args\s*=\s*(\[.*\])\s*$/m.exec(table)?.[1];
      if (!command) continue;
      try {
        found.push([JSON.parse(command) as string, ...(args ? (JSON.parse(args) as unknown[]).map(String) : [])]);
      } catch {}
    }
  } catch {}
  return found;
}

/** A turn in flight, as a save recorded it: which host, which thread, since when if the host's state says. */
export interface SavedTurn {
  host: string;
  id: string;
  since?: number;
}

/** In the state directory: the turns in flight when the last save of this disk was taken (written at a seal and at `/saved`). */
export const TURNS_AT_SAVE = "turns-at-save.json";
/** In the state directory of a copy: the turns the save it came from recorded in flight. They ended on the source. */
export const TURNS_ENDED = "turns-ended-on-source.json";

const savedTurns = (file: string): SavedTurn[] => {
  const turns = readJson(file)?.turns;
  return Array.isArray(turns) ? turns.flatMap(turn => (turn && typeof turn.host === "string" && typeof turn.id === "string" ? [{ host: turn.host, id: turn.id, ...(typeof turn.since === "number" ? { since: turn.since } : {}) }] : [])) : [];
};

/**
 * Records, as a save is taken (a seal, or `/saved` for one not under a seal), the turns every known host's state
 * shows in flight at that moment, whether its server runs or not. A save an agent asks for from inside always
 * catches its own turn in flight: on a copy that row says "running" and nothing there is carrying it out, but it is
 * not an orphan, it went on and ended on the source. The copy's settle reads this (`settleCopy`). Rewritten at every
 * save, so it is never older than the disk's last save; never throws.
 */
export function recordTurnsAtSave(stateDir: string, sandboxId: string, options: { home?: string; hosts?: Host[]; now?: number } = {}): SavedTurn[] {
  const now = options.now ?? Date.now();
  const home = options.home ?? homedir();
  const turns: SavedTurn[] = [];
  for (const host of options.hosts ?? HOSTS) {
    try {
      for (const base of host.bases(home)) for (const turn of host.turns(base) ?? []) if (turn.since === undefined || now - turn.since < host.turnMaxMs) turns.push({ host: host.name, id: turn.id, ...(turn.since !== undefined ? { since: turn.since } : {}) });
    } catch {}
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    writeJson(join(stateDir, TURNS_AT_SAVE), { sandbox: sandboxId, at: new Date(now).toISOString(), turns });
  } catch {}
  return turns;
}

/** On a copy: the turns its save recorded in flight (they ended on the source). Empty on a disk that is no copy. */
export function turnsEndedOnSource(stateDir: string): SavedTurn[] {
  return savedTurns(join(stateDir, TURNS_ENDED));
}

const sameTurn = (host: string, turn: { id: string; since?: number }) => (saved: SavedTurn) => saved.host === host && saved.id === turn.id && (saved.since === undefined || turn.since === undefined || saved.since === turn.since);

/** What the last settle of this disk for this sandbox did, as kept on the disk. */
export function lastSettle(stateDir: string, sandboxId: string): Settled | undefined {
  const kept = readJson(join(stateDir, SETTLED_FILE)) as (Settled & { sandbox?: string }) | undefined;
  return kept?.sandbox === sandboxId ? { copy: kept.copy, ...(kept.from ? { from: kept.from } : {}), ...(kept.unsettled?.length ? { unsettled: kept.unsettled } : {}), ...(kept.restored?.length ? { restored: kept.restored } : {}), cleared: kept.cleared ?? [], ...(kept.at ? { at: kept.at } : {}) } : undefined;
}

/**
 * Looks after the hosts of this sandbox, with no `/host` from anyone: returns a function to call every few seconds
 * with the machine's processes. It finds a known host's server among them and has it registered (`register`, as
 * `/host` would), and puts a settled host's settings back when its server has been up for the host's own minimum and
 * its recovery has run, or at the host's own bound whatever it says. All timing is the host table's.
 */
export function hostTender(stateDir: string, sandboxId: string, options: { register: (pid: number, providers: string[]) => void; registered: () => number | undefined; hosts?: Host[]; home?: string; now?: () => number }): (table: Array<{ pid: number; command: string }>) => { restored: string[]; waiting: string[] } {
  const hosts = options.hosts ?? HOSTS;
  const now = options.now ?? Date.now;
  /** host -> the server's pid and when it was first seen. */
  const seen = new Map<string, { pid: number; at: number }>();
  return table => {
    const restored: string[] = [];
    const waiting: string[] = [];
    for (const host of hosts) {
      const server = host.server(table, options.home ?? homedir());
      if (!server) {
        seen.delete(host.name);
        continue;
      }
      if (seen.get(host.name)?.pid !== server.pid) seen.set(host.name, { pid: server.pid, at: now() });
      // Registered as `/host` would, unless whoever started it has (or another host's server is registered).
      const registered = options.registered();
      if (registered === undefined || !table.some(row => row.pid === registered)) options.register(server.pid, host.providers);
      if (!settledHosts(stateDir, sandboxId).some(row => row.host === host.name)) continue;
      const up = now() - seen.get(host.name)!.at;
      if (up < host.restoreAfterMs) {
        waiting.push(`${host.name}: its server started ${Math.round(up / 1000)} s ago`);
        continue;
      }
      const result = restoreHosts(stateDir, sandboxId, { hosts: [host], force: up >= host.restoreByMs });
      restored.push(...result.restored);
      waiting.push(...result.waiting);
    }
    return { restored, waiting };
  };
}

/** host:base:turn -> when this process first saw the turn in flight (for a turn whose own state does not say since when). */
const turnSeen = new Map<string, number>();

/**
 * Turns a host's own state shows in flight while its server does NOT run on this machine: nothing is carrying them
 * out. Seen live: a home whose processes were all killed and its init started again; Docker and the router came back,
 * the host's server did not, and the turn's row stayed "running" for nobody. `turnsInFlight` counts only a host whose
 * server runs, so such a turn was neither work nor said. The same bound applies (a row older than the host's longest
 * turn is not reported). One read-only query per host per call.
 */
export function turnsWithoutServer(table: Array<{ pid: number; command: string }>, options: { home?: string; hosts?: Host[]; now?: number; ended?: SavedTurn[] } = {}): string[] {
  const now = options.now ?? Date.now();
  const home = options.home ?? homedir();
  const said: string[] = [];
  for (const host of options.hosts ?? HOSTS) {
    if (host.server(table, home)) continue;
    for (const base of host.bases(home)) {
      // Not one the save this disk came from recorded in flight: that turn ended on the source (`settleCopy` said so).
      const turns = (host.turns(base) ?? []).filter(turn => (turn.since === undefined || now - turn.since < host.turnMaxMs) && !(options.ended ?? []).some(sameTurn(host.name, turn)));
      if (turns.length === 0) continue;
      const first = turns[0]!;
      said.push(`${host.name}'s state shows ${turns.length === 1 ? "a turn" : `${turns.length} turns`} in flight (thread ${first.id}${first.since ? `, since ${new Date(first.since).toISOString()}` : ""}) and its server is not running on this machine: nothing is carrying ${turns.length === 1 ? "it" : "them"} out. This is what is left when the machine's processes were restarted, or the server ended, in the middle of a turn; the turn does not go on until the host's server is started again`);
    }
  }
  return said;
}

/**
 * Work in hand that only a host's own state shows (docs/decisions.md "long-think"): a turn in flight in a known
 * host whose server is found RUNNING here, for at most the host's bound (two hours for T3) from the turn's request (or, where its state does not
 * say, from when it was first seen here). An agent that thinks for an hour with no CPU and no request is in a turn;
 * a host with no turn in flight shows nothing here, however long its server lives. Costs one read-only query per
 * host per call; the caller asks at its own pace (the daemon: when `/alive` is asked, every 15 s at most).
 */
export function turnsInFlight(table: Array<{ pid: number; command: string }>, options: { home?: string; hosts?: Host[]; now?: number } = {}): string[] {
  const now = options.now ?? Date.now();
  const home = options.home ?? homedir();
  const work: string[] = [];
  for (const host of options.hosts ?? HOSTS) {
    if (!host.server(table, home)) continue;
    for (const base of host.bases(home)) {
      const turns = (host.turns(base) ?? []).filter(turn => {
        const key = `${host.name}:${base}:${turn.id}:${turn.since ?? ""}`;
        if (!turnSeen.has(key)) turnSeen.set(key, now);
        return now - (turn.since ?? turnSeen.get(key)!) < host.turnMaxMs;
      });
      if (turns.length === 0) continue;
      const first = turns[0]!;
      const until = new Date((first.since ?? turnSeen.get(`${host.name}:${base}:${first.id}:`)!) + host.turnMaxMs).toISOString();
      work.push(`${turns.length === 1 ? "a turn is" : `${turns.length} turns are`} in flight in ${host.name} (thread ${first.id}${first.since ? `, since ${new Date(first.since).toISOString()}` : ", first seen here, its own state does not say since when"}; counts as work until ${until})`);
    }
  }
  if (turnSeen.size > 500) turnSeen.clear();
  return work;
}
