// The pure half of working n ways at once: what a sandbox really has mounted
// (so a result never claims real data it is not on), how one command's outcome
// in one fork becomes a verdict, and how n of them read as a table. Nothing
// here talks to a sandbox; mcp/remote.ts and mcp/server.ts do, and call this.

// ---- what data a sandbox's services are really on ---------------------------------

export interface Mounted {
  /** Compose service key -> the mounts of its running container. */
  services: Record<string, Array<{ type: string; source: string; destination: string }>>;
  /** Directories under /data that are mounted volumes right now. */
  mountpoints: string[];
  /** Whether the sandbox can reach the environment it was made in, read from its kernel (src/isolation.ts). Absent when it did not say. */
  guard?: GuardTruth;
}

/**
 * on: the sandbox's network guard is in place (new connections to the environment's private network are rejected).
 * open: it sits on the environment's private network with no guard. none: it is not on that network at all.
 * `attached`: the environment's real services it was let through to by name (--attach-private-network).
 */
export interface GuardTruth {
  state: "on" | "open" | "none";
  attached: string[];
}

/**
 * One command that says, from inside a sandbox, what every running container
 * of the project mounts and which directories under /data are mounted volumes.
 * Its output ends with a marker so it can share an exec with another command.
 */
/**
 * The fields of a container listing this server reads, and no others. `{{json .}}` asks Docker for the whole row,
 * and the row's Size makes the engine measure every container's writable layer: one listing took 10 s in a busy guest
 * (found by the daemon owner, ac37dbb). The same five fields as src/docker.ts `PS_FORMAT`, written here: not a crossing.
 */
export const PS_ROW = '{"ID":{{json .ID}},"Names":{{json .Names}},"State":{{json .State}},"Status":{{json .Status}},"Labels":{{json .Labels}}}';
/** One listing of every container, a row per line in `PS_ROW`. */
export const PS_COMMAND = `docker ps -a --format '${PS_ROW}' 2>/dev/null`;

export const MOUNTED_COMMAND = `ids=$(docker ps -q 2>/dev/null); [ -n "$ids" ] && docker inspect --format '__ct|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{range .Mounts}}{{.Type}}>{{.Source}}>{{.Destination}};{{end}}' $ids 2>/dev/null; for d in /data/*; do mountpoint -q "$d" 2>/dev/null && echo "__mp|$d"; done; echo "__guard|$(grep -c 'railway\.internal' /etc/resolv.conf 2>/dev/null)|$(nft list table inet rlocal_guard 2>/dev/null | grep -c reject)|$(nft list table inet rlocal_guard 2>/dev/null | grep -o 'attached: [^"]*' | cut -c11- | sort -u | tr '\\n' ',')"; echo __mounted_done`;

/** Reads MOUNTED_COMMAND's output. Undefined when the command did not run to its end (the sandbox was not asked). */
export function parseMounted(output: string, project: string): Mounted | undefined {
  if (!output.includes("__mounted_done")) return undefined;
  const mounted: Mounted = { services: {}, mountpoints: [] };
  for (const line of output.split("\n")) {
    if (line.startsWith("__mp|")) mounted.mountpoints.push(line.slice(5).trim());
    if (line.startsWith("__guard|")) {
      const [, onPrivateNetwork = "", rejects = "", attached = ""] = line.trim().split("|");
      // Both private ranges rejected, or it is not a guard. Anything unreadable is left unsaid, never read as safe.
      if (/^\d+$/.test(onPrivateNetwork) && /^\d+$/.test(rejects)) mounted.guard = { state: Number(onPrivateNetwork) === 0 ? "none" : Number(rejects) >= 2 ? "on" : "open", attached: attached.split(",").map(name => name.trim()).filter(Boolean) };
    }
    if (!line.startsWith("__ct|")) continue;
    const [, owner = "", service = "", mounts = ""] = line.trim().split("|");
    if (owner !== project || !service) continue;
    mounted.services[service] = mounts.split(";").filter(Boolean).map(entry => {
      const [type = "", source = "", destination = ""] = entry.split(">");
      return { type, source, destination };
    });
  }
  return mounted;
}

export interface DataTruth {
  service: string;
  /**
   * fork: its container reads the mounted fork. new: it runs on a volume of its own although a fork is mounted in the
   * sandbox (or no fork was asked for). unmounted: its container reads the fork's directory, but no volume is mounted
   * there. stopped: no running container. unverified: the sandbox could not be asked.
   */
  on: "fork" | "new" | "unmounted" | "stopped" | "unverified";
  /** Where the fork is mounted in the sandbox, when one was asked for. */
  mountPath?: string;
  /** What the fork is of, in words. */
  of?: string;
  /** The environment volume instance the fork was made from, and when the sandbox that holds it was created. */
  source?: string;
  forkedAt?: string;
  /** The data came from a save (template): its name, and when that save was taken if it is known here. */
  save?: string;
  savedAt?: string;
  /** A fork of another sandbox's data (a fork of the base), not of the environment's volume or of a save. */
  ofBase?: boolean;
}

const minute = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/**
 * As of when the rows of a forked volume are: the one thing "real rows" alone does not say. Data from a save is as
 * old as the save (or older: the save's own sandbox forked the environment before that), never the environment's rows
 * now; data forked from the environment is as of the moment this sandbox forked it. Pure.
 */
export function rowsAsOf(entry: Pick<DataTruth, "forkedAt" | "save" | "savedAt" | "ofBase">): string {
  if (entry.save) return `rows as of the save "${entry.save}", ${entry.savedAt ? `taken ${minute(entry.savedAt)}` : "whose time is not known here (railway_status lists the saves with their times)"}: the environment's rows as they were when that save's sandbox forked them, at that time or before it, plus what was written there before the save. NOT the environment's rows now`;
  if (entry.ofBase) return `the base sandbox's rows as of ${entry.forkedAt ? minute(entry.forkedAt) : "the moment this fork was made"}, when this fork was made`;
  if (entry.forkedAt) return `the environment's real rows as of ${minute(entry.forkedAt)}, when this sandbox forked them; rows written to the environment since are not here`;
  return "the environment's real rows as of when this sandbox forked them (the time is not recorded here); rows written to the environment since are not here";
}

/**
 * For railway_ship: on what rows the check that is being shipped ran. A migration it exercised was proved on rows as
 * of that time, and the person is told so. Empty when the sandbox has no forked data. Pure.
 */
export function provedOnSaid(entries: Array<Pick<DataTruth, "service" | "forkedAt" | "save" | "savedAt" | "ofBase">>): string {
  if (entries.length === 0) return "";
  return `What the verified check ran on: ${entries.map(entry => `${entry.service} = ${rowsAsOf(entry)}`).join("; ")}. A migration or a query proved there is proved on rows AS OF THAT TIME, not on rows written to the environment since: say that time with the result, never "real rows" alone.`;
}

/**
 * The PRODUCTION line of a sandbox result: whether the environment the sandbox was made in was, or could have been,
 * touched from it, and how that is known. It claims only what was read in the sandbox just now (`guard`, from its
 * kernel) or tried there (`checks`, railway_check's Isolation rows); with neither it says so.
 */
export function productionLine(truth: DataTruth[], guard: GuardTruth | undefined, checks?: Array<{ group: string; ok: boolean; what: string; detail: string }>): string {
  const isolation = (checks ?? []).filter(row => row.group === "Isolation");
  const failed = isolation.filter(row => !row.ok);
  const attached = [...new Set([...(guard?.attached ?? []), ...isolation.filter(row => row.what === "ATTACHED").map(row => /REAL (\S+)/.exec(row.detail)?.[1] ?? "")])].filter(Boolean);
  if (attached.length) return `PRODUCTION IS REACHABLE FROM THIS SANDBOX: it is ATTACHED to the environment's real ${attached.join(", ")} (--attach-private-network). Anything here that talks to ${attached.join(", ")} talks to production, and a write there is real. Do NOT say production is untouched.`;
  if (guard?.state === "open") return "PRODUCTION IS REACHABLE FROM THIS SANDBOX: it is on the environment's private network with no network guard (read in the sandbox just now). Do NOT say production is untouched. railway_up puts the guard back; check this line again before running anything.";
  if (failed.length) return `PRODUCTION MAY BE REACHABLE FROM THIS SANDBOX: ${failed.map(row => `${row.what}: ${row.detail}`).join("; ").slice(0, 400)}. Do NOT say production is untouched.`;
  if (!guard) return "PRODUCTION: not verified just now (the sandbox could not be asked whether its network guard is in place).";
  const forks = truth.filter(entry => entry.on === "fork");
  const data = forks.length
    ? `${forks.map(entry => `${entry.service}'s data here is a copy-on-write fork${entry.source ? ` of volume instance ${entry.source}` : ""}${entry.forkedAt ? `, forked ${entry.forkedAt.slice(0, 16).replace("T", " ")} UTC` : ""}`).join("; ")}: writes land in the fork, never in the source volume. `
    : "";
  const tried = isolation.find(row => row.ok && /private address/.test(row.what));
  const network =
    guard.state === "none"
      ? "This sandbox is not on the environment's private network (read in the sandbox just now), so it cannot reach the environment's services."
      : `This sandbox cannot reach the environment's services: its network guard rejects every new connection to the environment's private network (read from the sandbox's kernel just now)${tried ? `, and this check tried production's own addresses from here (${tried.detail})` : "; railway_check tries production's own addresses from here and reports it as a check"}.`;
  return `PRODUCTION UNTOUCHED, and how that is known: ${data}${network}`;
}

/**
 * What each stateful service of the slice is really on, from what the sandbox reported. `wanted` is the record: the
 * forks the sandbox was created with. The record alone is never the answer: a service can be started beside its fork.
 */
export function dataTruth(stateful: Array<{ name: string; key: string }>, wanted: Record<string, { mountPath: string }>, of: (service: string) => string, mounted: Mounted | undefined): DataTruth[] {
  return stateful.map(service => {
    const fork = wanted[service.name];
    const facts = fork ? { mountPath: fork.mountPath, of: of(service.name) } : {};
    if (!mounted) return { service: service.name, on: fork ? ("unverified" as const) : ("new" as const), ...facts };
    const mounts = mounted.services[service.key];
    if (!mounts) return { service: service.name, on: "stopped" as const, ...facts };
    if (!fork) return { service: service.name, on: "new" as const };
    const reads = mounts.some(mount => mount.type === "bind" && (mount.source === fork.mountPath || mount.source.startsWith(`${fork.mountPath}/`)));
    if (!reads) return { service: service.name, on: "new" as const, ...facts };
    return { service: service.name, on: mounted.mountpoints.includes(fork.mountPath) ? ("fork" as const) : ("unmounted" as const), ...facts };
  });
}

/** The DATA line of a sandbox result: what a passing check or a query there proves, and what it does not. */
export function dataTruthLine(truth: DataTruth[]): string {
  if (truth.length === 0) return "";
  const parts = truth.map(entry => {
    switch (entry.on) {
      case "fork":
        return `${entry.service} = fork of ${entry.of} (${rowsAsOf(entry)}; checked in the sandbox: its container reads ${entry.mountPath}, a mounted volume)`;
      case "unverified":
        return `${entry.service} = planned on a fork of ${entry.of}, NOT VERIFIED just now (the sandbox could not be asked what is mounted)`;
      case "unmounted":
        return `${entry.service} = NOT THE REAL DATA: its container reads ${entry.mountPath}, but no volume is mounted there`;
      case "stopped":
        return `${entry.service} = not running`;
      default:
        return entry.mountPath
          ? `${entry.service} = NEW EMPTY volume, NOT THE REAL DATA: a fork of ${entry.of} is mounted at ${entry.mountPath} but ${entry.service} is not using it`
          : `${entry.service} = NEW EMPTY volume (not the environment's data)`;
    }
  });
  const wrong = truth.filter(entry => entry.on === "unmounted" || (entry.on === "new" && entry.mountPath));
  const forked = truth.filter(entry => entry.on === "fork");
  return (
    `DATA: ${parts.join("; ")}.` +
    (wrong.length ? ` STOP: ${wrong.map(entry => entry.service).join(", ")} should be on forked data and ${wrong.length === 1 ? "is" : "are"} not. Nothing measured here holds for the environment's data. Start the slice again with railway_up (it puts ${wrong.length === 1 ? "it" : "them"} back on the fork) and check this line before you run anything.` : " A result on an empty volume says nothing about real data: say which it was.") +
    (forked.length && !wrong.length ? ` A question about those rows themselves (which is the most, how many, does any row break this) is answered by a query over every row, in the database: railway_run with service=${forked[0]!.service} and its own client. The app's pages and API return one page at a time; the top of a page is not the top of the table.` : "")
  );
}

/** The same, short, for the head of a command's result. */
export function dataTruthShort(truth: DataTruth[]): string {
  if (truth.length === 0) return "Data there: no stateful service in the slice";
  return `Data there: ${truth
    .map(entry =>
      entry.on === "fork"
        ? `${entry.service} is a fork of ${entry.of} (checked: mounted from ${entry.mountPath})`
        : entry.on === "unverified"
          ? `${entry.service} is planned on a fork of ${entry.of} (not verified this time)`
          : entry.on === "stopped"
            ? `${entry.service} is not running`
            : entry.on === "unmounted"
              ? `${entry.service} is NOT on real data (nothing is mounted at ${entry.mountPath})`
              : entry.mountPath
                ? `${entry.service} is on a NEW EMPTY volume, NOT the fork mounted at ${entry.mountPath}: a result here says nothing about real data; railway_up puts it back`
                : `${entry.service} is on a new empty volume, not the environment's data`,
    )
    .join("; ")}`;
}

// ---- one command's output ------------------------------------------------------------

/**
 * A command's output for the agent: the last `lines` lines, whole. A long line is kept (a script that reports in one
 * line of JSON must arrive intact); only the total is bounded, by cutting from the front, at a line break when one is near.
 */
export function outputTail(body: string, lines = 200, maxChars = 24_000): string {
  const all = body.trimEnd().split("\n");
  let kept = all.slice(-lines).join("\n");
  let cut = all.length > lines ? `(first ${all.length - lines} lines cut)\n` : "";
  if (kept.length > maxChars) {
    const from = kept.length - maxChars;
    const breakAt = kept.indexOf("\n", from);
    kept = kept.slice(breakAt !== -1 && breakAt - from < 2000 ? breakAt + 1 : from);
    cut = "(earlier output cut)\n";
  }
  return `${cut}${kept}`;
}

// ---- a sweep: one candidate per fork ---------------------------------------------------

export interface ForkResult {
  /** What was tried there. */
  candidate: string;
  /** pass: it ran and nothing says otherwise. fail: it did not run to the end. warn: it ran green, and the measurement or its own report says not to ship it. error: the fork could not be asked. */
  verdict: "pass" | "fail" | "warn" | "error";
  /** Two or three words for the verdict column: "Passed", "Failed", "Changed data", "Not acceptable". */
  label: string;
  /** Why, in one line: the measured difference, the command's own reason, or its last line of output. */
  note: string;
  exitCode?: number;
  ms?: number;
  /** Numbers the command reported about itself (its final line of JSON), a few. */
  numbers?: Array<{ name: string; value: string }>;
  /** Lines of the measurement that differ from the base's: what this candidate changed that the base still has. */
  changed?: Array<{ name: string; base: string; now: string }>;
  at: string;
}

/** The last line of output that is a JSON object, if the command ended with one. */
export function reportLine(output: string): Record<string, unknown> | undefined {
  const lines = output.trimEnd().split("\n").map(line => line.trim()).filter(Boolean);
  for (const line of lines.slice(-3).reverse()) {
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not a report.
    }
  }
  return undefined;
}

/** A measurement as named values: `name value`, `name=value`, `name: value` or `name|value` per line; a bare line is numbered. */
export function measured(output: string): Array<{ name: string; value: string }> {
  return output
    .trim()
    .split("\n")
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, 40)
    .map((line, index) => {
      const match = /^([A-Za-z_][\w .-]{0,40}?)\s*(?:[=:|]|\s)\s*(\S.*)$/.exec(line);
      return match ? { name: match[1]!.trim(), value: match[2]!.trim() } : { name: `line ${index + 1}`, value: line };
    });
}

const short = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const words = (value: unknown): string => (Array.isArray(value) ? value.map(item => String(item)).join("; ") : typeof value === "string" ? value : "");

/**
 * The verdict on one candidate, from three things kept apart: how the command ended (its exit code), what it said about
 * itself (a final line of JSON, when it prints one: `ok` / `acceptable` / `pass`, `verdict`, `reason(s)` / `why` / `error`,
 * and its numbers), and the measurement taken afterwards against the same one taken in the base (what must not change).
 * The measurement outranks the command's own word: green with rows gone is not a pass.
 */
export function verdictOf(input: { candidate: string; exitCode: number | undefined; output: string; ms?: number; measure?: { base: string; now: string | undefined }; at?: string }): ForkResult {
  const at = input.at ?? new Date().toISOString();
  const report = reportLine(input.output);
  const lastLine = input.output.trim().split("\n").filter(line => line.trim()).at(-1)?.trim() ?? "";
  const numbers = Object.entries(report ?? {})
    .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
    .slice(0, 6)
    .map(([name, value]) => ({ name, value: String(value) }));
  const facts = { candidate: input.candidate, ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }), ...(input.ms === undefined ? {} : { ms: input.ms }), ...(numbers.length ? { numbers } : {}), at };
  if (input.exitCode === undefined) return { ...facts, verdict: "error", label: "Did not finish", note: short(lastLine || "the command did not finish in time", 240) };
  const said = report ? (["acceptable", "pass", "passed", "ok", "success"].map(key => report[key]).find(value => typeof value === "boolean") as boolean | undefined) : undefined;
  const why = report ? words(report.reasons) || words(report.reason) || words(report.why) || words(report.error) || words(report.message) : "";
  if (input.exitCode !== 0) return { ...facts, verdict: "fail", label: "Failed", note: short(why || lastLine || `exit ${input.exitCode}`, 240) };
  let changed: ForkResult["changed"];
  if (input.measure) {
    if (input.measure.now === undefined) return { ...facts, verdict: "error", label: "Not measured", note: "the command passed, but the measurement could not be taken in this fork" };
    const base = measured(input.measure.base);
    const now = new Map(measured(input.measure.now).map(entry => [entry.name, entry.value]));
    changed = base.filter(entry => now.get(entry.name) !== entry.value).map(entry => ({ name: entry.name, base: entry.value, now: now.get(entry.name) ?? "(missing)" }));
  }
  if (changed?.length) {
    const delta = changed.slice(0, 4).map(entry => `${entry.name} ${entry.base} → ${entry.now}`).join(", ");
    return { ...facts, verdict: "warn", label: "Changed data", note: short(`${delta}${changed.length > 4 ? `, and ${changed.length - 4} more` : ""}${why ? `. ${why}` : ""}`, 280), changed };
  }
  if (said === false) return { ...facts, verdict: "warn", label: "Not acceptable", note: short(why || (typeof report?.verdict === "string" ? report.verdict : "the command's own report says not acceptable"), 280), ...(changed ? { changed } : {}) };
  return { ...facts, verdict: "pass", label: "Passed", note: short(input.measure ? "same as the base" : why || (report ? "" : lastLine), 200), ...(changed ? { changed } : {}) };
}

export interface SweepRow {
  /** The fork it ran in. */
  fork: string;
  sandbox: string;
  result: ForkResult;
  /** The generation of the fork's workspace that was running when the candidate's command ran (asked of the fork's own daemon after its build barrier). */
  generation?: number;
  /** The files this candidate's own edits changed in its fork, before its command. */
  edited?: string[];
}

/** One alternative of a sweep: the command to run in its fork and, when the alternative is a change to the code, the edits made in that fork first. */
export interface SweepCandidate {
  name: string;
  command: string;
  edits?: unknown[];
}

/**
 * The candidates as railway_sweep takes them: a list of names used with `command` and its {candidate}; or an object
 * of name -> command; or an object of name -> { command?, edits } where `edits` are railway_edit's (applied in that
 * candidate's fork only, built there, then the command runs) and a missing command is the shared `command`. Throws,
 * in words, on anything else. Pure.
 */
export function sweepCandidates(given: unknown, template: string): SweepCandidate[] {
  let candidates: SweepCandidate[];
  if (Array.isArray(given)) {
    const names = given.map(name => String(name).trim()).filter(Boolean);
    if (!template) throw new Error('With a list of candidate names, command is required: the command to run for each, with {candidate} where the name goes (for example "bun run try.ts {candidate}").');
    if (names.length > 1 && !template.includes("{candidate}")) throw new Error("command has no {candidate} in it, so every fork would run the same thing. Put {candidate} where each candidate's name goes, or give candidates as an object of name -> command (or name -> { edits, command } when each candidate is a different change to the code).");
    candidates = names.map(name => ({ name, command: template.replaceAll("{candidate}", name) }));
  } else if (given && typeof given === "object") {
    candidates = Object.entries(given as Record<string, unknown>).map(([name, value]) => {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const own = value as { command?: unknown; edits?: unknown };
        const edits = Array.isArray(own.edits) ? own.edits : [];
        const command = typeof own.command === "string" && own.command.trim() ? own.command.trim() : template.replaceAll("{candidate}", name.trim());
        return { name: name.trim(), command, ...(edits.length ? { edits } : {}) };
      }
      return { name: name.trim(), command: String(value ?? "").trim() };
    });
    if (candidates.some(candidate => !candidate.command)) throw new Error("Every candidate needs a command: its own, or the shared command (the same check for every way of doing it) when a candidate gives only edits.");
  } else throw new Error("candidates is required: a list of names (used with command and its {candidate}), an object of name -> command, or an object of name -> { edits, command } to try several changes to the code, one per fork.");
  if (candidates.length === 0) throw new Error("candidates is empty: name at least one.");
  if (new Set(candidates.map(candidate => candidate.name)).size !== candidates.length) throw new Error("Two candidates have the same name. Give each its own.");
  return candidates;
}

export interface Sweep {
  at: string;
  service: string;
  /** The command as asked, with its placeholder. */
  command: string;
  /** What is being decided, in the agent's words: the comparison view leads with it. */
  question?: string;
  measure?: { service: string; command: string; base: string };
  rows: SweepRow[];
  /** Wall time of all the runs together, and the sum of each one's own time. */
  wallMs: number;
  sumMs: number;
}

/** Which fork takes which candidate: forks named after a candidate take it; the rest are dealt out in order. Throws when there are too few. */
export function assign(candidates: string[], free: string[]): Array<{ candidate: string; fork: string }> {
  const left = [...free];
  const pairs = new Map<string, string>();
  const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  // A fork named after a candidate takes it: the same name, or the name without what all candidates share in front
  // ("01-plain-index" for "sweep-01-plain-index"). Only a match that is the one of its kind counts.
  const named = (candidate: string) => left.filter(label => label === candidate || label === plain(candidate) || (label.length >= 3 && (plain(candidate).endsWith(`-${label}`) || label.endsWith(`-${plain(candidate)}`))));
  for (const candidate of candidates) {
    const own = named(candidate);
    if (own.length === 1 && candidates.filter(other => named(other).includes(own[0]!)).length === 1) pairs.set(candidate, left.splice(left.indexOf(own[0]!), 1)[0]!);
  }
  for (const candidate of candidates) {
    if (pairs.has(candidate)) continue;
    const next = left.shift();
    if (!next) throw new Error(`There are ${candidates.length} candidates and only ${free.length} fork${free.length === 1 ? "" : "s"} that are ready and unused. Make ${candidates.length - free.length} more with railway_fork (count=${candidates.length - free.length}), wait for them with railway_status, then call railway_sweep again with the same arguments.`);
    pairs.set(candidate, next);
  }
  return candidates.map(candidate => ({ candidate, fork: pairs.get(candidate)! }));
}

const TONE = { pass: "PASS", fail: "FAIL", warn: "WARN", error: "ERROR" } as const;

/** The sweep as the agent reads it: one line per candidate, worst news not hidden, then what each line means. */
export function describeSweep(sweep: Sweep): string[] {
  const width = Math.max(...sweep.rows.map(row => row.result.candidate.length), 9);
  const forkWidth = Math.max(...sweep.rows.map(row => row.fork.length), 4);
  const count = (verdict: ForkResult["verdict"]) => sweep.rows.filter(row => row.result.verdict === verdict).length;
  const lines = [
    `${sweep.rows.length} candidates, one per fork, all at once in ${(sweep.wallMs / 1000).toFixed(1)} s (${(sweep.sumMs / 1000).toFixed(1)} s of runs): ${count("pass")} passed, ${count("warn")} passed but should not ship, ${count("fail")} failed${count("error") ? `, ${count("error")} could not be run` : ""}.`,
    ...sweep.rows.map(row => {
      const result = row.result;
      const numbers = (result.numbers ?? []).map(entry => `${entry.name}=${entry.value}`).join(" ");
      const under = row.generation === undefined ? "" : `on generation ${row.generation}${row.edited?.length ? ` (its edit: ${row.edited.slice(0, 3).join(", ")}${row.edited.length > 3 ? `, and ${row.edited.length - 3} more` : ""})` : ""}  `;
      return `  ${TONE[result.verdict].padEnd(5)} ${result.candidate.padEnd(width)}  fork ${row.fork.padEnd(forkWidth)}  ${under}${result.label}${result.exitCode === undefined ? "" : ` (exit ${result.exitCode}${result.ms === undefined ? "" : `, ${result.ms} ms`})`}${result.note ? `: ${result.note}` : ""}${numbers ? `  [${numbers}]` : ""}`;
    }),
  ];
  if (sweep.measure) lines.push(`Measured after each run with \`${short(sweep.measure.command, 120)}\` in ${sweep.measure.service}, against the same in the base (which nothing was run in): ${short(sweep.measure.base.trim().replace(/\s*\n\s*/g, ", "), 200)}.`);
  if (sweep.rows.some(row => row.generation !== undefined)) lines.push(`"on generation n" is the generation of that fork's code that was built and running when its command ran${sweep.rows.some(row => row.edited?.length) ? "; a candidate with edits was edited in its own fork, built there, and only then run" : ""}. Forks count their generations separately: the same number in two forks is not the same code.`);
  lines.push(
    "PASS = ran to the end and nothing measured differs. WARN = ran green but the measurement (or its own report) says data changed or it is not acceptable: read the note. FAIL = did not run to the end on this data.",
    "Each fork is now in the state its candidate left: look closer with railway_run fork=<fork>. The base is untouched. When you have chosen, railway_down keep=<fork> keeps that fork and deletes the others.",
  );
  return lines;
}

// ---- one exec per call: the scripts a sandbox is sent ---------------------------------------------
// An exec session into a sandbox costs about the same whatever it runs, so a tool call sends ONE script that finds
// the container, reads what is mounted and does the work, and the answer is taken apart here. Pure: strings in,
// strings out.

const sq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const labelFilter = (project: string, service: string): string => `--filter label=com.docker.compose.project=${project} --filter label=com.docker.compose.service=${service}`;

export interface RunScript {
  /** The Compose project the rlocal inside runs the slice as. */
  project: string;
  /** Compose service key of the container the command runs in. */
  service: string;
  command: string;
  /** Forks that must really be what their service reads before anything is run: service key and where the fork is mounted. */
  guard?: Array<{ service: string; mountPath: string }>;
  /** A second command, run after the first exited 0, in its own service's container. */
  measure?: { service: string; command: string };
  /** Run the measurement before the command too, and run nothing when it fails: a measurement that cannot run must not use the fork up. */
  before?: boolean;
  /** Also list every container (the caller draws the sandbox from it). */
  look?: boolean;
}

/**
 * One script: what is mounted (MOUNTED_COMMAND), the container found by its labels (no earlier `docker ps` from
 * outside), the guard decided in the sandbox, the command, its exit code, and the measurement after it.
 */
export function runScript(input: RunScript): string {
  const find = (service: string) => `$(docker ps -q ${labelFilter(input.project, service)} --filter status=running | head -n 1)`;
  const guard = (input.guard ?? [])
    .map(entry => `g=${find(entry.service)}; if [ -n "$g" ]; then { docker inspect --format '{{range .Mounts}}{{.Type}}>{{.Source}}{{"\\n"}}{{end}}' "$g" | grep -Eq ${sq(`^bind>${entry.mountPath}(/|$)`)} && mountpoint -q ${sq(entry.mountPath)}; } || { echo "__guard_fail|${entry.service}"; exit 0; }; fi`)
    .join("; ");
  const measure = input.measure ? `; if [ "$rc" = 0 ]; then m=${find(input.measure.service)}; echo; echo __measure_begin; if [ -n "$m" ]; then docker exec "$m" sh -c ${sq(input.measure.command)} 2>&1; echo "__mexit:$?"; else echo "__mexit:125"; fi; fi` : "";
  const before = input.measure && input.before ? `m=${find(input.measure.service)}; echo __pre_begin; if [ -n "$m" ]; then docker exec "$m" sh -c ${sq(input.measure.command)} 2>&1; prc=$?; else prc=125; fi; echo; echo "__pexit:$prc"; if [ "$prc" != 0 ]; then exit 0; fi` : "";
  return [
    ...(input.look ? [`${PS_COMMAND}; echo __ps_done`] : []),
    MOUNTED_COMMAND,
    `c=${find(input.service)}`,
    `if [ -z "$c" ]; then echo __norun; ${PS_COMMAND}; echo __ps_done; exit 0; fi`,
    `echo "__ct_name|$(docker inspect --format '{{.Name}}' "$c" | sed 's#^/##')"`,
    ...(guard ? [guard] : []),
    ...(before ? [before] : []),
    `echo __run_begin; docker exec "$c" sh -c ${sq(input.command)} 2>&1; rc=$?; echo; echo "__exit:$rc"${measure}`,
  ].join("; ");
}

export interface RunAnswer {
  /** The command's container, when one was running. */
  container?: string;
  /** False when the sandbox answered that the service has no running container. */
  running: boolean;
  /** The guard refused: these services are not on their forks. Nothing was run. */
  guardFailed?: string[];
  exitCode?: number;
  output: string;
  measure?: { exitCode?: number; output: string };
  /** The measurement before the command, when it was asked for. A non-zero exit means the command was not run. */
  before?: { exitCode?: number; output: string };
}

/** Takes runScript's output apart. `output` is the command's own, with nothing of ours in it. */
export function parseRun(raw: string): RunAnswer {
  const container = /^__ct_name\|(.+)$/m.exec(raw)?.[1]?.trim();
  if (/^__norun$/m.test(raw)) return { running: false, output: "" };
  const guardFailed = [...raw.matchAll(/^__guard_fail\|(.+)$/gm)].map(match => match[1]!.trim());
  if (guardFailed.length) return { running: true, ...(container ? { container } : {}), guardFailed, output: "" };
  let before: RunAnswer["before"];
  const pre = raw.indexOf("__pre_begin\n");
  if (pre !== -1) {
    const exit = /\n?\n?__pexit:(\d+)[ \t]*\n/.exec(raw.slice(pre));
    before = { ...(exit ? { exitCode: Number(exit[1]) } : {}), output: raw.slice(pre + "__pre_begin\n".length, exit ? pre + exit.index : undefined) };
  }
  const begin = raw.indexOf("__run_begin\n");
  if (begin === -1) return { running: true, ...(container ? { container } : {}), output: "", ...(before ? { before } : {}) };
  let own = raw.slice(begin + "__run_begin\n".length);
  let measure: RunAnswer["measure"];
  const split = own.lastIndexOf("\n__measure_begin\n");
  if (split !== -1) {
    const tail = own.slice(split + "\n__measure_begin\n".length);
    own = own.slice(0, split);
    const exit = /\n?__mexit:(\d+)\s*$/.exec(tail);
    measure = { ...(exit ? { exitCode: Number(exit[1]) } : {}), output: tail.replace(/\n?__mexit:\d+\s*$/, "") };
  }
  const exit = /\n?\n?__exit:(\d+)\s*$/.exec(own);
  return { running: true, ...(container ? { container } : {}), ...(exit ? { exitCode: Number(exit[1]) } : {}), output: own.replace(/\n?\n?__exit:\d+\s*$/, ""), ...(measure ? { measure } : {}), ...(before ? { before } : {}) };
}

/** One script for railway_logs: each container of a service (and its pre-deploy step) with its state and its last lines, or the build log when there is none. */
export function logsScript(project: string, service: string, lines: number, buildLog: string): string {
  return [
    `ids="$(docker ps -aq ${labelFilter(project, service)}) $(docker ps -aq ${labelFilter(project, `${service}-predeploy`)})"`,
    `if [ -z "$(echo $ids)" ]; then echo __nocontainer; tail -n ${lines} ${sq(buildLog)} 2>/dev/null; else for c in $ids; do echo "--- $(docker inspect --format '{{.Name}} ({{.State.Status}}{{if eq .State.Status "exited"}} {{.State.ExitCode}}{{end}})' "$c" | sed 's#^/##') ---"; docker logs --tail ${lines} "$c" 2>&1; done; fi`,
    "echo __logs_done",
  ].join("; ");
}

// ---- words for a start that is failing while it still retries ---------------------------------------

/**
 * What the sandbox's feed showed, twice, while `up` has not given up: stated as what was seen and when, with the
 * start still retrying. Never a final verdict: the next status says how it ended, or that it recovered.
 */
export function failingNow(failures: Array<{ service: string; why: string; lines: string[] }>, seenAt: [string, string] | undefined, mask: (text: string) => string = text => text): string {
  const clock = (iso: string) => iso.slice(11, 19);
  return [
    `NOT COMING UP as of ${seenAt ? `${clock(seenAt[1])} UTC` : "now"}: ${failures.map(failure => `${failure.service} ${failure.why}`).join("; ")}. Seen in the sandbox's own state feed twice in a row${seenAt ? ` (${clock(seenAt[0])} and ${clock(seenAt[1])} UTC)` : ""}. The start is still retrying and has not given up: this is what was seen, not how it ended.`,
    ...failures.flatMap(failure => (failure.lines.length ? [`Last lines of ${failure.service}:`, ...failure.lines.map(line => `  ${mask(line).slice(0, 240)}`)] : [])),
    "If those lines are a fault in the code or the Railway file, fix it and call railway_up again (it replaces the start still in flight). Otherwise call railway_status again: it returns when the start ends, and says so if it recovered.",
  ].join("\n");
}

/** What small is, said wherever a size is chosen or a small sandbox struggles: as asked for, and as the machine reports itself. */
export const SMALL_IS = "small is 2 vCPU / 2 GB as asked for (the machine itself reports about 2.2 GB)";
/**
 * True when a size as said ("2 vCPU / 2.2 GB", as the machine reported it or as it was asked for) is a small: under
 * 3 GB. By memory, since small and medium have the same vCPUs; one made at 1 vCPU, when small was that, is a small too. Pure.
 */
export const smallSaid = (size: string | undefined): boolean => {
  if (!size) return false;
  const gb = /\/ ([\d.]+) GB/.exec(size)?.[1];
  return /^1 vCPU/.test(size) || (gb !== undefined && Number(gb) < 3);
};
/** Seen once, live (story S3): what did not fit in a small sandbox. Said as what was seen, not as a rule. */
export const SMALL_SEEN = "Seen once in a small sandbox: building a web front end while the other services were running took over 12 minutes, the start then printed nothing more, and the whole sandbox stopped answering";

/** Where a size is chosen, before a home exists: what a sandbox an agent will live in needs. Seen once, said as that. */
export const HOME_NEEDS = "A sandbox that an agent runs inside (opened with railway_open) needs medium or more: seen once, a small (then 1 vCPU / 2.2 GB) with T3's server, the agent and a five-service slice ran out of memory and CPU, and everything in it was killed";

/**
 * A start that has gone quiet, for the caller that was waiting on it: how long since its last own line, at which step,
 * its last lines, which services are not up, and what to do. Never a verdict: the start is still running, and the same
 * call again keeps waiting (and returns after another bound of silence, or when the start ends). Pure.
 */
export function quietWords(quiet: { seconds: number; bound: number; step: string; lines: string[]; beside?: string }, notReady: Array<{ name: string; state: string; detail?: string }>, size?: string): string {
  const small = smallSaid(size);
  const first = notReady[0]?.name;
  return [
    `RETURNED BECAUSE THE START HAS GONE QUIET, not because it ended: it has printed nothing new for at least ${quiet.seconds} s (step: ${quiet.step}; a wait returns after ${quiet.bound} s of silence ${quiet.step === "build" ? "during a build" : "once the builds are over"}). The start is still running; this is what is known, not how it ends.`,
    notReady.length ? `Not up yet: ${notReady.map(node => `${node.name} (${node.state}${node.detail ? `: ${node.detail}` : ""})`).join("; ")}.` : "",
    quiet.beside ? `The sandbox itself still answered beside it, as of the client's last look: ${quiet.beside}.` : "",
    quiet.lines.length ? ["Its last lines:", ...quiet.lines.map(line => `  ${line}`)].join("\n") : "It has printed no line of its own yet.",
    `Next: ${first ? `railway_logs service="${first}" shows what that service is doing (if the sandbox does not answer that either, the sandbox itself is in trouble, not one service). ` : ""}${small ? `This sandbox is small (${size}); ${SMALL_SEEN.charAt(0).toLowerCase()}${SMALL_SEEN.slice(1)}. If that is what this looks like, the remedy is a larger sandbox, not more waiting: tell the person. ` : size ? `The sandbox is ${size}. ` : ""}Calling railway_status again keeps waiting: it returns when the start ends, or after another ${quiet.bound} s without a new line.`,
  ].filter(Boolean).join("\n");
}

/**
 * The sandbox does not answer an exec AND none of its public addresses gives an HTTP answer: said as ONE fact, the
 * sandbox itself, not one service. With what the platform says of it, what is and is not saved, and what the person
 * can do. When an address does answer, the fact is the other one: the services run, only the exec did not answer. Pure.
 */
export function silentWords(given: { who: string; exec: string; addresses: Array<{ name: string; url: string; status?: number; error?: string }>; listed?: string; size?: string; captures?: Array<{ key: string; createdAt: string }>; job?: string }): string {
  const answered = given.addresses.filter(address => address.status !== undefined);
  if (!given.addresses.length) return "";
  if (answered.length) return `Sandbox ${given.who} did not answer the request to look inside it (${given.exec}), but its addresses do answer (${answered.map(address => `${address.name} ${address.status}`).join(", ")}): the services are running, and it is the platform's exec or the connection that did not answer. Nothing is known to have stopped. Call the same tool again in a few seconds.`;
  const small = smallSaid(given.size);
  const when = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  return [
    `THE SANDBOX ITSELF HAS STOPPED ANSWERING, not one service: sandbox ${given.who} did not answer the request to look inside it (${given.exec}), and none of its ${given.addresses.length} public address${given.addresses.length === 1 ? "" : "es"} gave any HTTP answer (${given.addresses.map(address => `${address.name}: ${address.error ?? "no answer"}`).join("; ").slice(0, 400)}).`,
    given.listed === undefined ? "Whether the platform still lists it could not be asked just now." : given.listed === "" ? "The platform no longer lists it: it is gone." : `The platform still lists it as ${given.listed}: it exists, and is not answering.`,
    `${given.job === "running" ? "A start was running in it. " : ""}${small ? `It is small (${given.size}); ${SMALL_SEEN.charAt(0).toLowerCase()}${SMALL_SEEN.slice(1)}. Running out of memory is the likely cause here; that was not read from the machine, which cannot be asked.` : given.size ? `It is ${given.size}. Why it stopped is not known: the machine cannot be asked.` : "Why it stopped is not known: the machine cannot be asked."}`,
    `What is saved: commits already exported from it (branches rlocal-<id8>/<branch> in the repository it exports to) and ${given.captures === undefined ? "any save or capture the environment holds (they could not be listed just now)" : given.captures.length ? `the disk${given.captures.length === 1 ? "" : "s"} the environment holds of it: ${given.captures.slice(0, 3).map(capture => `"${capture.key}" (${when(capture.createdAt)})`).join(", ")}` : "nothing else: the environment lists no save or capture of it"}. What is NOT known to be saved: edits and commits made in it since, and its data. Destroying it asks the platform to capture its disk first, but a sandbox that does not answer may not finish its part of that, so do not count on it.`,
    `What the person can do: wait and call railway_status again (a sandbox short of memory sometimes comes back); or, if it stays silent, railway_down and then railway_up target="sandbox" size="${small ? "medium" : "large"}"${small ? ' (or "large", the default)' : ""}, which starts a new one from the code this directory records and a fresh fork of the data. Ask the person before destroying it: they may have shared its address, and what is not saved goes with it.`,
  ].join("\n");
}

/** A row that left its fork unused: no candidate's command ran there and no edit was made (a measure that could not run, a fork with no daemon). Pure. */
export const ranNothing = (row: SweepRow): boolean => row.result.label === "Not run" && !row.edited?.length;

/**
 * The forks a sweep may take, of the forks this checkout has: ready, with no candidate run or edit made in them by a
 * sweep (a row that ran nothing does not use a fork up), and, when both generations could be read, still at the
 * base's generation (a fork whose code moved, or whose base moved, is not what the candidates should be compared on).
 * `moved` are the ones left out for that. Pure.
 */
export function sweepForks(forks: Array<{ label: string; id: string; ready: boolean; generation?: number }>, rows: SweepRow[], baseGeneration?: number): { free: string[]; moved: Array<{ label: string; generation: number }> } {
  const used = new Set(rows.filter(row => !ranNothing(row)).map(row => row.sandbox));
  const open = forks.filter(fork => fork.ready && !used.has(fork.id));
  const moved = open.filter(fork => baseGeneration !== undefined && fork.generation !== undefined && fork.generation !== baseGeneration).map(fork => ({ label: fork.label, generation: fork.generation! }));
  return { free: open.filter(fork => !moved.some(each => each.label === fork.label)).map(fork => fork.label), moved };
}

/**
 * The measure, tried once in the base before any fork is made (it only reads): `ok` with the base's answer; not ok
 * with the refusal a sweep answers and makes no fork; `unknown` when the base could not be asked at all (no exit
 * code), in which case it is tried in ONE fork before the rest are made. Pure.
 */
export function measureTried(ran: { exitCode?: number; output: string; problem?: string } | undefined, service: string): { state: "ok"; base: string } | { state: "failed"; said: string } | { state: "unknown"; why: string } {
  if (!ran || ran.exitCode === undefined) return { state: "unknown", why: (ran?.problem ?? "the base did not answer").replace(/\s+/g, " ").slice(0, 200) };
  if (ran.exitCode === 0) return { state: "ok", base: ran.output.trim() };
  const tail = ran.output.trim().split("\n").slice(-3).join(" ").replace(/\s+/g, " ").slice(0, 400);
  return { state: "failed", said: `NO FORK WAS MADE and no candidate was run. The measure command was tried once first, in the base (it only reads), and it did not run there (exit ${ran.exitCode}): ${tail || "(no output)"}\nFix the measure (try it with railway_run service="${service}" until it prints what you want compared), then sweep again. Forks this checkout already has are as they were: unused ones are reused by the next sweep.` };
}

/** Which forks a sweep took and where each came from: reused (this checkout already had it, with no candidate run in it) or made by this call; and the ones not reused because their code moved. Pure. */
export function sweepForksSaid(given: { taken: string[]; made: string[]; moved?: Array<{ label: string; generation: number }>; baseGeneration?: number }): string {
  if (given.taken.length === 0) return "";
  const reused = given.taken.filter(label => !given.made.includes(label));
  const lines = [`Forks: ${given.taken.map(label => `${label} ${given.made.includes(label) ? "made by this call" : "reused"}`).join(", ")}.${reused.length ? ` Reused = a fork this checkout already had in which no candidate has run (a sweep whose candidates did not run leaves its forks unused).` : ""}${given.made.length ? ` ${given.made.length} made: one per candidate that had no unused fork.` : " No fork was made by this call."}`];
  if (given.moved?.length) lines.push(`Not reused: ${given.moved.map(each => `${each.label} (its code is at generation ${each.generation}, the base's at ${given.baseGeneration}: changed since the fork was made)`).join(", ")}. railway_down fork=<name> removes one.`);
  return lines.join("\n");
}

/**
 * Every fork a call made, by name, with the sandbox it is and how it stands: a fork this checkout made is always named
 * in the result of the call that made it, whatever happened next, with what becomes of it (reused, or how to remove
 * it). `taken`: the ones a candidate was given. "" when the call made none. Pure.
 */
export function forksMadeSaid(made: Array<{ label: string; id?: string; step: string; error?: string }>, taken: string[] = []): string {
  if (made.length === 0) return "";
  const row = (fork: { label: string; id?: string; step: string; error?: string }): string => {
    const which = `${fork.label}${fork.id ? ` (sandbox ${fork.id.slice(0, 8)})` : ""}`;
    if (taken.includes(fork.label)) return `${which} given a candidate`;
    if (fork.step === "ready") return `${which} ready and unused: the next sweep reuses it`;
    if (fork.step === "failed") return `${which} FAILED${fork.error ? ` (${fork.error.replace(/\s+/g, " ").slice(0, 160)})` : ""}: ${fork.id ? `it exists; railway_down fork="${fork.label}" removes it` : "it was never made"}`;
    return `${which} still coming up (${fork.step}): railway_status waits for it; the next sweep reuses it once it is ready`;
  };
  return `Forks this call made: ${made.map(row).join("; ")}.`;
}

/**
 * A sweep that could not get an unused fork for every candidate, after making what it lacked and waiting: what it
 * has, every fork it made and how each stands, and that calling again makes only what is still missing. No candidate
 * was run. Pure.
 */
export function forksShortSaid(given: { wanted: number; ready: string[]; made: Array<{ label: string; id?: string; step: string; error?: string }> }): string {
  return [
    `NO CANDIDATE WAS RUN: the sweep needs ${given.wanted} unused fork${given.wanted === 1 ? "" : "s"} that are ready and has ${given.ready.length}${given.ready.length ? ` (${given.ready.join(", ")})` : ""}, after making the ones it lacked and waiting for them.`,
    forksMadeSaid(given.made) || "This call made no fork.",
    "Call railway_sweep again with the same arguments: it reuses every unused fork that is ready and makes only what is still missing. Do not call railway_fork for it.",
  ].join("\n");
}

/** How many forks a sweep must make itself: one per candidate that has neither a free fork nor one already coming up. Pure. */
export function forksToMake(candidates: number, free: number, coming: number): number {
  return Math.max(0, candidates - free - coming);
}
