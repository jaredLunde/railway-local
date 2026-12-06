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

/** Whose a second of a fork run is: rlocal's own (the client and the daemon), the platform's, or the workload's (its containers coming up). */
export type Owner = "ours" | "platform" | "workload";
export interface SplitStep {
  step: string;
  owner: Owner;
  /** Seconds after the fork command began. */
  start: number;
  end: number;
}
type Mark = Record<string, unknown> & { phase: string; ts?: unknown };

/**
 * "Four forks ready", split on ONE time line into ours, the platform's and the workload's: the critical path, which is
 * the path of the fork whose bring-up ended last (the four run side by side, so only that path is the run's time).
 * From the fork command's marks (this machine's clock) and that fork's own `rlocal up` marks (its clock: only
 * differences between them are used, laid back from the moment the client saw its up end). Every second between
 * the command's start and its exit is in exactly one step. A mark that is missing joins its stretch to the next
 * step, so the total is always the whole and a split is never invented.
 *   ours      the client's steps and the daemon's: connect, seal, the manifest, the wait for the base's after-check,
 *             the fork's disk check, /state and /ready, `rlocal up`'s own work outside its waves, the exit.
 *   platform  a copy asked to answered, the copy CREATING to RUNNING, the first exec reaching the guest, the wait
 *             for Docker's engine in the booted copy (in the chain: the first fork's own copy and boot).
 *   workload  `rlocal up`'s waves in the fork: the containers made and started, Postgres's recovery, the health probes.
 */
export function forkSplit(marks: Mark[], insideOf: (label: string) => string | undefined): { last: string; total: number; steps: SplitStep[]; ours: number; platform: number; workload: number; text: string } | undefined {
  const ts = (mark: Mark | undefined): number | undefined => (typeof mark?.ts === "number" ? mark.ts : undefined);
  const zero = ts(marks.find(mark => mark.phase === "cli:start"));
  const ended = [...marks].filter(mark => mark.phase === "fork:up-end" && typeof mark.ts === "number").sort((a, b) => Number(b.ts) - Number(a.ts))[0];
  if (zero === undefined || !ended) return undefined;
  const [label, box] = [String(ended.label), String(ended.box)];
  const exit = ts([...marks].reverse().find(mark => mark.phase === "cli:exit")) ?? ts(ended)!;
  const at = (found: Mark | undefined): number | undefined => (ts(found) === undefined ? undefined : (ts(found)! - zero) / 1000);
  const first = (phase: string, test: (mark: Mark) => boolean = () => true): number | undefined => at(marks.find(mark => mark.phase === phase && test(mark)));
  const mine = (mark: Mark): boolean => mark.box === box;
  const upEnd = at(ended)!;
  // The fork's own up, by its own marks: where its waves began and ended, measured back from its exit.
  const inside = [...(insideOf(label) ?? "").matchAll(/^\{.*"phase":"up:[a-z-]+".*\}$/gm)].flatMap(found => {
    try {
      return [JSON.parse(found[0]) as Mark];
    } catch {
      return [];
    }
  });
  const insideExit = ts([...inside].reverse().find(mark => mark.phase === "up:exit"));
  const waves = inside.filter(mark => mark.phase === "up:wave-start" || mark.phase === "up:wave-end").map(mark => ts(mark)).filter((each): each is number => each !== undefined);
  const back = (when: number): number => upEnd - (insideExit! - when) / 1000;
  const [wavesBegan, wavesEnded] = insideExit !== undefined && waves.length >= 2 ? [back(Math.min(...waves)), back(Math.max(...waves))] : [undefined, undefined];
  // The seal, by the daemon's own parts when it gave them (`seal:parts`, take-steps-in-the-daemon): the manifest is
  // written inside the seal's answer then, so the stretch up to `copy:sealed` is cut from its end backwards into the
  // manifest's writing, its look for a still disk, the stores made durable, the freeze, and what is left before them
  // (the request, what was in hand, the snapshot). Each part has the daemon's own length; their order is the seal's.
  const sealedAt = first("copy:sealed");
  const parts = marks.find(mark => mark.phase === "seal:parts");
  const ms = (key: string): number => (typeof parts?.[key] === "number" && (parts[key] as number) > 0 ? (parts[key] as number) / 1000 : 0);
  const sealRows: Array<{ step: string; owner: Owner; end: number | undefined }> = [];
  if (parts && sealedAt !== undefined) {
    const [whole, still, durable, freeze] = [ms("wholeMs"), ms("stillMs"), ms("durableMs"), ms("freezeMs")];
    sealRows.push(
      { step: "seal: the relay loads, the request reaches the daemon, what was in hand ends, the snapshot", owner: "ours", end: sealedAt - whole - still - durable - freeze },
      { step: "freeze: the containers listed and paused", owner: "ours", end: sealedAt - whole - still - durable },
      { step: "durable: the stores' data made durable before they are paused", owner: "ours", end: sealedAt - whole - still },
      { step: "manifest: the look for a still disk", owner: "ours", end: sealedAt - whole },
      { step: "manifest: two syncs and the manifest, written by the daemon", owner: "ours", end: sealedAt },
    );
    // A daemon that could not write the manifest: the client's exec did, after the seal answered.
    if ((first("fork:whole") ?? 0) - sealedAt >= 0.05) sealRows.push({ step: "the base's manifest by the client's shell (one exec: this daemon could not write it)", owner: "ours", end: first("fork:whole") });
  } else {
    sealRows.push(
      { step: "the daemon seals the base (requests drained, snapshot, stores made durable, containers frozen or stopped)", owner: "ours", end: sealedAt },
      { step: "the base's manifest: the wait for a still disk, two syncs, the manifest (one exec)", owner: "ours", end: first("fork:whole") },
    );
  }
  const relayMark = marks.find(mark => mark.phase === "stream:relay" && mark.route === "/seal" && typeof mark.startedAt === "number");
  const relayBegan = relayMark && sealedAt !== undefined && (Number(relayMark.startedAt) - zero) / 1000 <= sealedAt ? (Number(relayMark.startedAt) - zero) / 1000 : undefined;
  const bounds: Array<{ step: string; owner: Owner; end: number | undefined }> = [
    { step: "the client starts and opens its stream to the base", owner: "ours", end: first("stream:open") },
    // Decision exec-start-is-the-platforms: the stream is open, and the process it was opened to run (the relay) has
    // not begun in the guest. By the relay's own mark of when its process began (the sandbox's clock, which the
    // marks show agreeing with this machine's to about a tenth of a second). Without that mark the stretch stays in the seal's first row.
    { step: "platform: starting our process (the stream is open; the relay's process has not begun in the guest)", owner: "platform", end: relayBegan },
    ...sealRows,
    { step: "in the chain only: the first fork is copied and runs before this one is asked for", owner: "platform", end: first("fork:request", mark => mark.label === label) },
    { step: "the platform copies the disk: copy asked to answered", owner: "platform", end: first("fork:answered", mark => mark.label === label) },
    { step: "the platform starts the copy: CREATING to RUNNING", owner: "platform", end: first("fork:running", mark => mark.label === label) },
    { step: "waits for the base's after-check, which vouches for the copies (asked of the base's daemon, or one exec on the base, after the last copy is answered)", owner: "ours", end: first("bringup:start", mine) },
    { step: "the first exec reaches the copy's guest", owner: "platform", end: first("vm:reachable", mine) },
    { step: "the fork's own disk check against its take's manifest", owner: "ours", end: first("disk:checked", mine) },
    { step: "Docker's engine answers in the booted copy (the seed and the daemon's session are started beside this wait)", owner: "platform", end: first("boot:state", mine) },
    { step: "/state and /ready: the copy's daemon settles what it carried", owner: "ours", end: first("copy:ready", mine) },
    { step: "`rlocal up` in the fork, before its containers", owner: "ours", end: wavesBegan },
    { step: "the fork's containers come up: made, started, Postgres recovers, health probes pass", owner: "workload", end: wavesEnded },
    { step: "`rlocal up` in the fork, after its containers (state saved, the daemon asked, the feed)", owner: "ours", end: upEnd },
    { step: "the command gathers the forks' results and exits", owner: "ours", end: (exit - zero) / 1000 },
  ];
  const steps: SplitStep[] = [];
  let from = 0;
  for (const bound of bounds) {
    // A mark that is missing, or out of order, is not a step: its stretch goes to the next one that is there.
    if (bound.end === undefined || bound.end < from) continue;
    if (bound.end - from >= 0.05 || bound.owner !== "platform" || !bound.step.startsWith("in the chain")) steps.push({ step: bound.step, owner: bound.owner, start: from, end: bound.end });
    from = bound.end;
  }
  const sum = (owner: Owner): number => Math.round(steps.filter(step => step.owner === owner).reduce((total, step) => total + (step.end - step.start), 0) * 10) / 10;
  const total = Math.round(from * 10) / 10;
  const [ours, platform, workload] = [sum("ours"), sum("platform"), sum("workload")];
  const lastStep = steps.at(-2) ?? steps.at(-1);
  return { last: label, total, steps, ours, platform, workload, text: `ours ${ours} s, platform ${platform} s, workload ${workload} s of ${total} s (the path of fork ${label}, whose bring-up ended last, at ${upEnd.toFixed(1)} s${lastStep ? `; the last step on it before the exit: ${lastStep.step}` : ""})` };
}

/** The split as a table: step, owner, start, end, seconds. Every step is on the critical path (that is what the split is of). */
export const splitTable = (steps: SplitStep[]): string => ["| step | owner | start | end | seconds |", "|---|---|---|---|---|", ...steps.map(step => `| ${step.step} | ${step.owner} | ${step.start.toFixed(1)} | ${step.end.toFixed(1)} | ${(step.end - step.start).toFixed(1)} |`)].join("\n");

/** One copy's harm mark, as test/harness/fsmark.sh prints it (the daemon owner's script): the root filesystem's own counters, the kernel's words, a walk of the root, Docker. */
export interface FsMark {
  errors_count?: string;
  warning_count?: string;
  walked?: number;
  walkErrors?: string;
  ext4Words?: string;
  bootLines?: number;
  docker?: string;
}

/**
 * Whether a copy's harm mark says it is damaged, and why (run 33-B2: a root ext4 with no journal, thawed before the
 * copy's content is fixed, can hold damage nothing replays). Damaged: the filesystem's error count is not 0, the
 * walk of the root or the kernel said anything, or Docker did not list its containers. A mark that could not be
 * read is not counted as clean. Pure.
 */
export function fsDamaged(mark: FsMark | undefined): string | undefined {
  if (!mark) return "the mark could not be read";
  if (String(mark.errors_count ?? "").trim() !== "0") return `errors_count ${String(mark.errors_count ?? "unread").trim() || "empty"}`;
  if (mark.walkErrors) return `the walk: ${mark.walkErrors}`;
  if (mark.ext4Words) return `the kernel: ${mark.ext4Words}`;
  if (!/^\d+ containers listed$/.test(String(mark.docker ?? ""))) return `docker: ${mark.docker ?? "no answer"}`;
  return undefined;
}

