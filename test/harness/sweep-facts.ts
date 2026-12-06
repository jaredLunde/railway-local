// What the sweep harness makes of what it read (test/harness/store-facts.mjs, the client's marks, the platform's
// list). Pure, so each rule is unit-tested (in test/sandbox.test.ts) before a live run rests on it.

export interface StoreFacts {
  db?: { absent?: boolean; answers?: string; marker?: string; dump?: string; started?: string; proofRows?: string };
  cache?: { absent?: boolean; answers?: string; marker?: string; sum?: string; keys?: string };
  bucket?: { absent?: boolean; marker?: string; sum?: string; files?: string };
  git?: { fsck?: string; status?: string; head?: string; branch?: string };
  containers?: string;
  daemon?: { pid?: number; sealInEnv?: string[]; error?: string };
  check?: string;
  checkAt?: string;
  checkEndedAt?: string;
  checkAgain?: string;
  checkAgainAt?: string;
}

/** The one JSON line the script printed, or undefined (an exec that failed prints none). */
export function factsOf(output: string): StoreFacts | undefined {
  for (const line of output.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line) as StoreFacts;
    } catch {}
  }
  return undefined;
}

/** The first 16 of sha256 of nothing: a "sum" of no keys or no files, which is a sum that read nothing. */
export const SUM_OF_NOTHING = "e3b0c44298fc1c14";
const failed = (text: string | undefined): boolean => text === undefined || text.startsWith("FAILED") || text === SUM_OF_NOTHING || text.startsWith("not read");

/**
 * Whether a fork's stores hold what the base's held: the marker written just before the seal is in every store the
 * base has, and the dump's checksum and insert count, the cache's sum and the bucket's sum equal the base's (read
 * after the marker was written). A store the base does not have must be absent in the fork too. A value that could
 * not be read is never equal to anything.
 */
export function sameStores(base: StoreFacts | undefined, fork: StoreFacts | undefined): { ok: boolean; text: string } {
  if (!base || !fork) return { ok: false, text: `${!base ? "the base" : "the fork"} was not read` };
  const said: string[] = [];
  let ok = true;
  const no = (text: string): void => {
    ok = false;
    said.push(`NOT ${text}`);
  };
  if (base.db?.absent) fork.db?.absent ? said.push("no database in the slice") : no("the base has no database and the fork has one");
  else {
    if (failed(fork.db?.marker) || fork.db?.marker !== "1") no(`the marker row (${fork.db?.marker ?? "not read"})`);
    else said.push("marker row there");
    if (failed(base.db?.dump) || failed(fork.db?.dump) || base.db?.dump !== fork.db?.dump) no(`the dump: base ${base.db?.dump ?? "not read"}, fork ${fork.db?.dump ?? "not read"}`);
    else said.push(`dump ${fork.db!.dump}`);
  }
  if (base.cache?.absent) fork.cache?.absent ? said.push("no cache in the slice") : no("the base has no cache and the fork has one");
  else {
    if (failed(fork.cache?.marker) || fork.cache?.marker !== "written-just-before-the-seal") no(`the cache's marker key (${fork.cache?.marker ?? "not read"})`);
    else if (failed(base.cache?.sum) || base.cache?.sum !== fork.cache?.sum) no(`the cache's sum: base ${base.cache?.sum ?? "not read"}, fork ${fork.cache?.sum ?? "not read"}`);
    else said.push(`cache key there, sum ${fork.cache!.sum}`);
  }
  if (base.bucket?.absent) fork.bucket?.absent ? said.push("no bucket in the slice") : no("the base has no bucket and the fork has one");
  else {
    if (failed(fork.bucket?.marker) || fork.bucket?.marker !== "1") no(`the bucket's marker object (${fork.bucket?.marker ?? "not read"})`);
    else if (failed(base.bucket?.sum) || base.bucket?.sum !== fork.bucket?.sum) no(`the bucket's sum: base ${base.bucket?.sum ?? "not read"}, fork ${fork.bucket?.sum ?? "not read"}`);
    else said.push(`bucket object there, sum ${fork.bucket!.sum}`);
  }
  return { ok, text: said.join("; ") };
}

/**
 * How a copy's Postgres started, by its own log lines. After a FREEZE the database was never shut down: the log must
 * say it was interrupted (or not properly shut down, or in automatic recovery) and then that it accepts connections.
 * After a STOP it was shut down cleanly: it must only accept connections, and a recovery there is said (not failed:
 * a stop is allowed to be unclean, it is the freeze that owes the recovery). `redo` is what the log said of the redo,
 * recorded and not judged: an empty redo is not something these lines can prove.
 */
export function startedSaid(started: string | undefined, seal: "freeze" | "stop"): { ok: boolean; recovered: boolean; redo: string; text: string } {
  const text = started ?? "";
  const recovered = /database system was interrupted|not properly shut down|automatic recovery/i.test(text);
  const ready = /ready to accept/i.test(text);
  const redo = /redo is not required/i.test(text) ? "not required" : /redo starts/i.test(text) ? (/redo done/i.test(text) ? "ran and ended" : "started") : "not mentioned";
  return { ok: !failed(started) && ready && (seal === "freeze" ? recovered : true), recovered, redo, text: `${recovered ? "recovered" : "no recovery"}, ${ready ? "accepting connections" : "NOT accepting connections"}, redo ${redo}` };
}

/** `git fsck --full` passed and `git status` could be read: `<exit>\n<lines>` each, as the script prints them. */
export function gitSound(git: StoreFacts["git"]): { ok: boolean; text: string } {
  const [fsckExit, ...fsckSaid] = (git?.fsck ?? "not read").split("\n");
  const [statusExit, lines, sum] = (git?.status ?? "not read").split("\n");
  return { ok: fsckExit === "0" && statusExit === "0", text: `fsck --full exit ${fsckExit}${fsckSaid.length ? ` (${fsckSaid.join(" | ").slice(0, 160)})` : ""}; status exit ${statusExit}, ${lines ?? "?"} line(s), sum ${sum ?? "?"}; ${git?.branch ?? "?"} at ${git?.head ?? "?"}` };
}

/** `name status startedAt pid [job];…` -> name -> the process it is. A fifth word `job` marks one run to completion by a schedule. */
const processesOf = (containers: string | undefined): Map<string, { said: string; started: string; job: boolean }> =>
  new Map(
    (containers ?? "")
      .split(";")
      .filter(Boolean)
      .map(row => row.trim().split(" "))
      .filter(parts => parts.length >= 4)
      .map(([name, status, started, pid, kind]) => [name!, { said: `${status} since ${started} pid ${pid}`, started: started!, job: kind === "job" }]),
  );

/**
 * Whether the base's workload is the SAME processes after the unseal as before the seal (a freeze thaws them: start
 * time and pid unchanged), and which are not. Under a stop every one is a new process; that is what a stop is. A JOB
 * container (run to completion by a schedule) is not part of "the same processes": one that started in between is
 * listed apart, in `jobs`, with its start time, since when it started is the fact that matters (`jobsSaid`).
 */
export function sameProcesses(before: string | undefined, after: string | undefined): { same: boolean; count: number; changed: string[]; jobs: Array<{ name: string; started: string }> } {
  const [was, now] = [processesOf(before), processesOf(after)];
  const isJob = (name: string): boolean => Boolean(was.get(name)?.job || now.get(name)?.job);
  const kept = [...was].filter(([name]) => !isJob(name));
  const changed = kept.filter(([name, process]) => now.get(name)?.said !== process.said).map(([name, process]) => `${name.replace(/^\//, "")}: ${process.said} -> ${now.get(name)?.said ?? "gone"}`);
  const jobs = [...now].filter(([name, process]) => isJob(name) && was.get(name)?.said !== process.said).map(([name, process]) => ({ name: name.replace(/^\//, ""), started: process.started }));
  return { same: kept.length > 0 && changed.length === 0 && [...now].filter(([name]) => !isJob(name)).length === kept.length, count: kept.length, changed, jobs };
}

/**
 * Where each job that started falls against the seal: before it was asked, between the ask and the unseal's answer
 * (`inside`), or after. The job's time is the sandbox's clock and the seal's are this machine's, so a few hundred
 * milliseconds either side of an edge is not decided by this; the times are printed for that reason.
 */
export function jobsSaid(jobs: Array<{ name: string; started: string }>, sealAskedMs: number | undefined, unsealAnsweredMs: number | undefined): { inside: number; text: string } {
  if (!jobs.length) return { inside: 0, text: "no job started" };
  let inside = 0;
  const said = jobs.map(job => {
    const at = Date.parse(job.started);
    if (!Number.isFinite(at) || sealAskedMs === undefined || unsealAnsweredMs === undefined) return `${job.name} started ${job.started} (the seal's times were not read)`;
    if (at < sealAskedMs) return `${job.name} started ${job.started}, ${sealAskedMs - at} ms BEFORE the seal was asked`;
    if (at > unsealAnsweredMs) return `${job.name} started ${job.started}, ${at - unsealAnsweredMs} ms AFTER the unseal answered`;
    inside += 1;
    return `${job.name} started ${job.started}, INSIDE the seal: ${at - sealAskedMs} ms after it was asked, ${unsealAnsweredMs - at} ms before the unseal answered`;
  });
  return { inside, text: said.join("; ") };
}

/** How long after its up returned a fork's check was asked, and what a second ask 30 s later said if the first failed. */
export function checkTold(facts: StoreFacts | undefined, upEndedMs: number | undefined): { ok: boolean; text: string } {
  const first = checkCount(facts?.check);
  const asked = facts?.checkAt ? Date.parse(facts.checkAt) : Number.NaN;
  const since = Number.isFinite(asked) && upEndedMs !== undefined ? `asked ${((asked - upEndedMs) / 1000).toFixed(1)} s after its up returned` : "asked at a time not read";
  if (first.ok || facts?.checkAgain === undefined) return { ok: first.ok, text: `${first.text}, ${since}` };
  const second = checkCount(facts.checkAgain);
  return { ok: false, text: `${first.text}, ${since}; asked again 30 s later: ${second.text}` };
}

/** `rlocal check`'s own count: `n of n checks passed`, or how many failed. */
export function checkCount(text: string | undefined): { ok: boolean; text: string } {
  const passed = /(\d+) of (\d+) checks passed/.exec(text ?? "");
  if (passed && passed[1] === passed[2] && Number(passed[1]) > 0 && !/✗/.test(text!)) return { ok: true, text: `check ${passed[1]} of ${passed[2]}` };
  const bad = /(\d+) of (\d+) checks failed/.exec(text ?? "");
  return { ok: false, text: bad ? `check: ${bad[1]} of ${bad[2]} FAILED` : `check: no count read (${(text ?? "not run").slice(0, 120) || "nothing printed"})` };
}

/**
 * Sandboxes the platform made that nobody received. A fork request the platform never answered is counted as taken
 * after a short look (review round 19), so the platform may still be making a copy no record names: any live sandbox
 * whose source is this run's base or one of its forks, and which is neither, is one.
 */
export function leftBehind(live: Array<{ id: string; status?: string; sourceSandboxId: string | null }>, base: string, received: string[]): Array<{ id: string; status?: string; from: string }> {
  const ours = new Set([base, ...received]);
  return live.filter(sandbox => sandbox.sourceSandboxId !== null && ours.has(sandbox.sourceSandboxId) && !ours.has(sandbox.id)).map(sandbox => ({ id: sandbox.id, ...(sandbox.status ? { status: sandbox.status } : {}), from: sandbox.sourceSandboxId! }));
}

/**
 * Whether a pass's seal is the one the pass is about, by the record. A DEFAULT pass (no seal asked for by name) must
 * have no RLOCAL_SEAL in the client's environment nor the daemon's, and the daemon's answer must say frozen with no
 * fall back. A pass that asks for a seal by name must have been answered with that seal. `mark` is the client's
 * `seal:steps` mark.
 */
export function sealShown(input: { asked?: "stop" | "freeze"; clientEnv: string | undefined; daemonEnv: string[] | undefined; mark: { seal?: unknown; asked?: unknown; fellBack?: unknown } | undefined }): { ok: boolean; text: string } {
  const { asked, clientEnv, daemonEnv, mark } = input;
  const took = typeof mark?.seal === "string" ? mark.seal : undefined;
  const fell = typeof mark?.fellBack === "string" ? mark.fellBack : undefined;
  const text = `the daemon says it took: ${took ?? "nothing recorded"}${fell ? ` (fell back: ${fell})` : ""}; RLOCAL_SEAL in the client's environment: ${clientEnv ?? "unset"}; in the daemon's: ${daemonEnv === undefined ? "not read" : daemonEnv.length ? daemonEnv.join(",") : "unset"}`;
  if (asked) return { ok: took === asked && !fell && clientEnv === asked, text };
  return { ok: took === "freeze" && !fell && clientEnv === undefined && daemonEnv !== undefined && daemonEnv.length === 0 && mark?.asked === undefined, text };
}
