// The workspace tools (docs/design/workspace.md v5, section 7): how an agent reaches a sandbox it is not running in.
// read, write, edit, search, list and run, each ONE request to the workspace's daemon and one reply.
//
// This file is the MCP side only, and it is pure but for the channel it is handed: the tool definitions, the
// request each call becomes, and the words each reply becomes. It holds no transport. A `Channel` is the held
// connection to one workspace's daemon (the sandbox-client owner builds it in src/; the daemon owner builds the
// routes). Until those exist the tools answer that no channel
// is attached; the unit tests run them against a stand-in daemon (test/mcp/daemon.ts) that keeps this contract.
//
// The contract with the daemon, as this file assumes it (section "Contract" of docs/speed/mcp.md):
//   POST /read    { files: [{ path, from?, to? }] }                     -> { where, files: [FileRead] }
//   POST /edit    { operations: [Operation] }                           -> { where, ok, generation?, hashes?, rebuilds?, modes?, refused? }
//   POST /search  { pattern, globs?, context?, max? }                   -> { where, matches: [Match], truncated? }
//   POST /list    { path?, glob? }                                      -> { where, entries: [Entry], truncated? }
//   POST /run     { command, in, edit?, check?, once?, rerun?, timeoutSec?, needs? } -> RunReply
// Every reply carries `where`: the sandbox, the branch, and the generation the reply reflects.
import { createHash } from "node:crypto";
import { seenSaid } from "./pages.ts";

// ---- the contract ----------------------------------------------------------------------------------------------

/** Where a reply acted, and what it reflects. The first line of every result is made from this. */
export interface Where {
  /** Absent for the local target: the workspace is the user's own directory. */
  sandbox?: { id: string; name?: string };
  /** Set when the sandbox is a fork: its label. */
  fork?: string;
  branch: string;
  /** The newest generation of the workspace when the daemon answered. */
  generation: number;
  /** The newest generation whose build finished and whose containers run. */
  applied: number;
}

export interface Channel {
  /** One request to the daemon, one reply. Rejects when the daemon could not be reached. */
  request(route: string, body: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>;
}

export interface FileRead {
  path: string;
  content?: string;
  /** The hash of the whole file, which an edit of it must carry. */
  hash?: string;
  /** The lines returned, and how many the file has. */
  lines?: { from: number; to: number; total: number };
  /** Why there is no content. */
  error?: "missing" | "binary" | "too-large" | "outside" | "directory";
  size?: number;
}

export type Operation =
  | { op: "write"; path: string; content: string; hash?: string }
  | { op: "replace"; path: string; old: string; new: string; all?: boolean; hash?: string }
  | { op: "delete"; path: string; hash?: string }
  | { op: "rename"; path: string; to: string; hash?: string };

export interface EditReply {
  where: Where;
  ok: boolean;
  /** The generation these operations produced, when they were applied. */
  generation?: number;
  hashes?: Record<string, string | null>;
  /** The services the daemon is rebuilding for this generation. */
  rebuilds?: string[];
  /** How each service this edit touches takes it (the daemon's dev loop): "dev server", "restarts on edit" or "production image". */
  modes?: Record<string, string>;
  /** The daemon's confirmation for THIS edit's generation, when it was made live with no build: the reply waited for it. */
  lastLive?: LastLive;
  /** A dev server that broke on this edit: its first line is the daemon's sentence. */
  buildFailed?: { generation: number; service?: string; lines?: string[] };
  /** The edit starts a build, or one is already in hand: the reply did not wait (/wait does). */
  building?: boolean;
  /** A hold was in force when the edit was written (the automatic save's): nothing is started until it ends. */
  hold?: { by: string; until: string; passes?: string[]; waits?: string[] };
  /** Still being made live when the reply's own bound ran out. */
  timedOut?: boolean;
  /** What each write and replace made, in the order asked: the region as the file now stands, with context (1-based, inclusive). */
  after?: After[];
  /** Why nothing was changed: the operation (0-based) and what the daemon found. */
  refused?: { index: number; path: string; reason: "stale" | "no-match" | "many-matches" | "missing" | "exists" | "outside" | "binary"; message?: string; currentHash?: string; matches?: number };
}

export interface Match {
  path: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
}

export interface Entry {
  path: string;
  type: "file" | "directory" | "link";
  size?: number;
}

export interface CheckSummary {
  passed: number;
  failed: number;
  /** Every probe, when the daemon returns them (asked of the daemon owner): what the per-probe view is drawn from. */
  results?: Array<{ group: string; subject: string; what: string; target: string; ok: boolean; detail: string; ms?: number }>;
  /** The sandbox's daemon sends each failure as ONE STRING ("group: subject what -> target: detail", src/cli.ts); an object is taken too. */
  failures?: Array<string | { group?: string; subject?: string; what?: string; target?: string; detail?: string }>;
  /** The daemon answered from its record (the same generation and commit it had already verified): no probe was run for this call. */
  fromRecord?: boolean;
  /** When the record it answered from was made. */
  verifiedAt?: string;
}

/**
 * Which it was, in words: the sandbox's daemon ran every probe for this call, or it answered from its own record of
 * the same generation and commit (and how to have them run again). The daemon is the one that decides. Pure.
 */
export function checkRanSaid(summary: CheckSummary, generation: number | undefined, again: boolean): string {
  const on = generation === undefined ? "" : ` at generation ${generation}`;
  if (summary.fromRecord) {
    const at = summary.verifiedAt ? `${summary.verifiedAt.slice(0, 19).replace("T", " ")} UTC` : "an earlier time";
    return `NOT RUN AGAIN: the sandbox's daemon answered from its own record, verified at ${at}${on}. Nothing has changed there since (no edit, no commit, no apply), so the rows are that check's. railway_check fresh=true runs every probe again.`;
  }
  return `Every probe was RUN NOW by the sandbox's own daemon${on}${again ? " (fresh=true asked for it)" : ""}, which records what passed (the generation, the commit and the tree): that record is what railway_ship goes by, from any door.`;
}

/**
 * The per-probe rows of a check the sandbox's daemon ran, for the view and the lines of the result: the daemon's own
 * rows when it returns them; until it does, each failure as it named it and one row per probe that passed, which says
 * that the daemon gave a count and no detail. The counts are always the daemon's. Pure.
 */
/**
 * Where a check's time went in the daemon, for whoever measures it (docs/speed/loop.md, bring-up item 3): what the
 * whole check took, and for each probe when its answer was in, counted from the check's start (probes run side by
 * side and several share a container, so rows of one batch end together). Undefined when the probes were not run by
 * this call (an answer from the record) or the daemon does not say. Pure.
 */
export function probeTiming(summary: CheckSummary | undefined, checkMs: number | undefined): { checkMs?: number; probes: Array<{ group: string; subject: string; what: string; ms: number }> } | undefined {
  if (!summary || summary.fromRecord) return undefined;
  const probes = (summary.results ?? []).filter(row => typeof row.ms === "number").map(row => ({ group: String(row.group ?? ""), subject: String(row.subject ?? ""), what: String(row.what ?? ""), ms: row.ms! }));
  return checkMs === undefined && probes.length === 0 ? undefined : { ...(checkMs === undefined ? {} : { checkMs }), probes };
}

export function probesOf(summary: CheckSummary): Array<{ group: string; subject: string; what: string; target: string; ok: boolean; detail: string }> {
  if (Array.isArray(summary.results) && summary.results.length) return summary.results.map(row => ({ group: String(row.group ?? ""), subject: String(row.subject ?? ""), what: String(row.what ?? ""), target: String(row.target ?? ""), ok: row.ok === true, detail: String(row.detail ?? "") }));
  const failed = (summary.failures ?? []).map(failure => {
    if (typeof failure !== "string") return { group: String(failure?.group ?? "Check"), subject: String(failure?.subject ?? ""), what: String(failure?.what ?? ""), target: String(failure?.target ?? ""), ok: false, detail: String(failure?.detail ?? "") };
    // "group: subject what -> target: detail" (src/cli.ts).
    const parts = /^([^:]+): (\S+) (.*?) -> (.*?): ([\s\S]*)$/.exec(failure);
    return parts ? { group: parts[1]!, subject: parts[2]!, what: parts[3]!, target: parts[4]!, ok: false, detail: parts[5]! } : { group: "Check", subject: "", what: "", target: "", ok: false, detail: failure };
  });
  const passed = Array.from({ length: Math.max(0, summary.passed) }, (_, index) => ({ group: "Passed", subject: `probe ${index + 1} of ${summary.passed}`, what: "passed", target: "run by the sandbox's daemon", ok: true, detail: "the daemon returned its count of passing probes, not each one's detail" }));
  return [...failed, ...passed];
}

/** One failed probe as a line, whichever of the two shapes it came in. Never throws on a field that is missing. Pure. */
export function failureLine(failure: string | { group?: string; subject?: string; what?: string; target?: string; detail?: string }): string {
  if (typeof failure === "string") return `  FAIL ${failure}`;
  return `  FAIL ${[String(failure?.group ?? "").toLowerCase(), failure?.subject, failure?.what].filter(Boolean).join(" ")}${failure?.target ? ` -> ${failure.target}` : ""}${failure?.detail ? `: ${failure.detail}` : ""}`;
}

/**
 * The verdict of a check the sandbox's own daemon ran (a sandbox reached by name), in the SAME words as the check on
 * this machine and the check by this directory's record: "Wiring: all N checks passed." or "Wiring: F of N checks
 * FAILED." with each failure under it. Pure.
 */
export function checkVerdict(check: CheckSummary): string {
  const total = check.passed + check.failed;
  return [check.failed ? `Wiring: ${check.failed} of ${total} checks FAILED.` : `Wiring: all ${total} checks passed.`, ...(check.failures ?? []).map(failureLine)].join("\n");
}

/** The errors that are a fault in this tool's own code, never a refusal it worded. */
const isFault = (error: unknown): boolean => error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError;

/**
 * What a tool answers when it failed: its own refusal as it worded it, or, for a fault in the tool's own code (a
 * TypeError and the like), what was being done, that the fault is the tool's and not the project's or the call's,
 * what is and is not known, and the message after. No raw exception is ever the whole answer (S6: "Cannot read
 * properties of undefined (reading 'toLowerCase')"). Pure.
 */
export function failureWords(tool: string, input: unknown, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!isFault(error)) return message;
  const given = input && typeof input === "object" ? Object.entries(input as Record<string, unknown>).filter(([key]) => ["sandbox", "fork", "target", "where", "service", "fresh", "path", "instance"].includes(key)).map(([key, value]) => `${key}=${JSON.stringify(value)}`.slice(0, 80)).join(" ") : "";
  return [
    `${tool}${given ? ` (${given})` : ""} FAILED INSIDE THE TOOL: this is a fault in the tool's own code, not in your project and not in how you called it.`,
    `The tool stopped part way, so what it asked for may or may not have been done or run: this is NOT a verdict about your code or its wiring, in either direction. railway_status says what runs; calling ${tool} again is safe for a tool that only reads or checks.`,
    `Tell the person, with this line: ${error instanceof Error ? error.name : "Error"}: ${message.split("\n")[0]!.slice(0, 300)}`,
  ].join("\n");
}

export interface RunReply {
  where: Where;
  /** Absent while the command is still running (`running`), or when its outcome is not known (`unknown`). */
  exitCode?: number;
  output: string;
  /** The generation the command ran on: the barrier let it start only once this was applied. */
  ranOn?: number;
  /** Set when the command itself changed files. */
  changedTo?: number;
  /** The command outlived the call: read it later by this name. */
  running?: { name: string; since: string };
  /** A `once` command that was started earlier and whose end nobody recorded. It was NOT run again. */
  unknown?: { name: string; startedAt: string };
  /** A `once` command that had already run: this is its recorded result, not a new run. */
  recorded?: { name: string; at: string };
  /** The edit that went first, when the call carried one. A refused edit means nothing was run. */
  edit?: EditReply;
  /** The build of the generation the command needed failed: nothing was run, and this is why. */
  buildFailed?: { generation: number; service: string; lines: string[] };
  /** The generation is failed and the command RAN, against what was running before the failed edit (`ranOn`). Never with `buildFailed`. */
  ranBesideFailure?: { generation: number; service?: string; lines?: string[]; said?: string };
  /** Nothing ran because no container of the service asked for is running: beside `buildFailed` when a generation failed, alone when none did. The daemon's sentence, shown as given. */
  notRunning?: { service?: string; said?: string };
  check?: CheckSummary;
  /** What the sandbox's router answered on the generation that is live, when the daemon counts it (mcp/pages.ts `Seen`). */
  seen?: { generation: number; errors: Array<{ service?: string; method?: string; path: string; status: number; count: number; lastAt?: string; beforeLastPass?: boolean }> };
  /** The last generation made live, and how (the daemon's dev loop). It is this run's only when its generation is `ranOn`. */
  lastLive?: LastLive;
  /** A check's own first step, when a service was in dev mode: it was put on its production image, and this is what that took. */
  promotion?: Promotion;
  /** Asked for with `look` beside a check: what that command printed on the sandbox's machine, after the verdict. `error` when it did not run to its end. */
  look?: { output?: string; exitCode?: number; ms?: number; error?: string };
  /** With a check: the repository's facts and the check's standing, as `/git` gives them (mcp/changes.ts `changesFrom`). */
  git?: Record<string, unknown>;
  /** With a check: for how long, in ms, what runs had been what the check saw when the daemon answered (mcp/pages.ts `standingPages`). */
  unchangedMs?: number;
  /** With a check whose probes were run now: what the whole check took in the daemon, in ms. Each row of `check.results` has its own `ms`. */
  checkMs?: number;
}

/** What putting the dev-mode services on their production images took (the daemon's `promotion`). */
export interface Promotion {
  ok: boolean;
  ms: number;
  services: Record<string, { image: string; built: boolean }>;
  service?: string;
  lines?: string[];
}

// ---- what the server remembers per workspace ---------------------------------------------------------------------

/**
 * What this server has seen of each file, per workspace. NOT a source of the hash an edit carries (decision
 * edit-hash-from-the-caller: that hash is the agent's, passed in the call): nothing reads it for that. Kept for what a
 * result may say about files (which the caller has been shown).
 */
export class Seen {
  private readonly hashes = new Map<string, string>();
  note(target: string, path: string, hash: string | null | undefined): void {
    if (hash) this.hashes.set(`${target}\n${path}`, hash);
    else if (hash === null) this.hashes.delete(`${target}\n${path}`);
  }
  of(target: string, path: string): string | undefined {
    return this.hashes.get(`${target}\n${path}`);
  }
}

/** The same hash the daemon gives a file's content. */
export const hashOf = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex").slice(0, 16);

// ---- the first line of every result ------------------------------------------------------------------------------

/** "In sandbox <name> (<id8>), fork <label>, branch <b>, generation <n>." Every result begins with it. Pure. */
export function whereLine(where: Where): string {
  const place = where.sandbox ? `sandbox ${where.sandbox.name ? `${where.sandbox.name} (${where.sandbox.id.slice(0, 8)})` : where.sandbox.id.slice(0, 8)}${where.fork ? `, fork ${where.fork}` : ""}` : "local (this machine's directory)";
  const live = where.applied >= where.generation ? "live" : `generation ${where.applied} is live; ${where.generation} is building`;
  // A sandbox brought up the old way holds uploaded code and no repository: that is said, not shown as an empty branch.
  return `In ${place}, ${where.branch ? `branch ${where.branch}` : "no branch (this sandbox holds no git repository: its work is not being exported)"}, generation ${where.generation} (${live}).`;
}

/**
 * The last line of a result returned while a generation is building or being applied: which generation the addresses
 * still answer, and how to ask so that the answer is the new one. "" when the newest generation is live, or its build
 * failed (that is said as the failure). Pure.
 */
export function buildingLine(where: Where | undefined, services?: Record<string, number>): string {
  if (!where || !(where.applied < where.generation)) return "";
  const failed = (where as { failed?: { generation?: number } }).failed;
  if (failed?.generation !== undefined && failed.generation >= where.generation) return "";
  const addresses = where.sandbox ? "public addresses" : "addresses";
  const ask = "Ask through railway_run (it waits for the build) or wait with railway_status, then look. Any answer's X-Rlocal-Generation header (curl -i) says which generation gave it.";
  // The daemon says which generation each routed service's live replicas run: the same number the router stamps on that service's answers.
  const each = Object.entries(services ?? {}).filter(([, generation]) => Number.isInteger(generation)).sort(([a], [b]) => (a < b ? -1 : 1));
  if (each.length) {
    const behind = each.filter(([, generation]) => generation < where.generation).map(([name]) => name);
    const at = each.map(([name, generation]) => `${name} is at ${generation}`).join(", ");
    if (!behind.length) return `Generation ${where.generation} is building; ${at}: every routed service already answers generation ${where.generation}, and the generation is live once the rest of it is applied. ${ask}`;
    return `Generation ${where.generation} is building; ${at}. ${behind.join(", ")} still answer${behind.length === 1 ? "s" : ""} the OLD code at ${behind.length === 1 ? "its" : "their"} ${addresses.replace(/es$/, behind.length === 1 ? "" : "es")} until ${behind.length === 1 ? "it is" : "they are"} at ${where.generation}, so a request you make yourself now (curl, a browser) to ${behind.length === 1 ? "it" : "one of them"} reads the old code. ${ask}`;
  }
  return `Generation ${where.generation} is building: the ${addresses} still answer generation ${where.applied} until it is live, so a request you make yourself now (curl, a browser) reads the OLD code. ${ask}`;
}

/** What the daemon's flush barrier (`/wait`) answers. */
export interface Passed {
  where: Where;
  buildFailed?: { generation: number; service?: string; lines?: string[] };
  timedOut?: boolean;
  /** The last generation made live, and how: the wait's own when its generation is `where.applied`. */
  lastLive?: LastLive;
}

/**
 * The first line of railway_logs once the barrier was asked: which generation the lines below belong to. Lines are
 * read from the containers that run now, so they are the live generation's; when the newest generation did not get
 * there (its build failed, or it is still building) that is said first, in capitals, because the lines are then NOT
 * the latest edit's. Pure.
 */
export function logsLead(passed: Passed): string {
  const { where } = passed;
  const head = whereLine({ ...where, applied: where.applied });
  if (passed.buildFailed && devFailure(passed.buildFailed)) return [`${head} ${devFailure(passed.buildFailed)}`, `So nothing runs generation ${passed.buildFailed.generation}: the lines below are generation ${where.applied}'s, the last that runs, NOT your latest edit's. What the dev server printed:`, ...(passed.buildFailed.lines ?? []).slice(1).slice(-8).map(line => `  ${line}`), `Generation ${where.applied}'s lines:`].join("\n");
  if (passed.buildFailed) return [`${head} Generation ${passed.buildFailed.generation} FAILED TO BUILD${passed.buildFailed.service ? ` (${passed.buildFailed.service})` : ""}, so nothing runs it: the lines below are generation ${where.applied}'s, the last that runs, NOT your latest edit's. The end of the failed build:`, ...(passed.buildFailed.lines ?? []).slice(-8).map(line => `  ${line}`), `Generation ${where.applied}'s lines:`].join("\n");
  if (passed.timedOut) return `${head} Generation ${where.generation} was STILL BUILDING when the wait for it ran out: the lines below are generation ${where.applied}'s, NOT your latest edit's. Call railway_logs again, or railway_run, which waits for the build.`;
  const live = liveSaid(passed.lastLive, where.applied);
  if (live) return `${head} Every edit saved before this call is live: generation ${where.applied} was made live with no build (${live}). The lines below are from the containers running it (a dev server goes on in the same log; nothing was restarted for a build).`;
  return `${head} Every edit saved before this call was built and started first: the lines below are from the containers running generation ${where.applied} (a service rebuilt for it starts its log at that start; one it did not touch keeps its earlier lines).`;
}

/** A service's address from a shell INSIDE the machine that runs it: the router's loopback name (src/compose.ts `localHoldHost`). */
export interface InsideAddress {
  service: string;
  url: string;
}

/** The in-VM addresses of the services the router routes to. Pure. */
export function insideAddresses(plan: { services: Array<{ key: string; name: string }>; router: { port: number; routes: Array<{ upstream: string }> } }): InsideAddress[] {
  const routed = new Set(plan.router.routes.map(route => route.upstream));
  return plan.services.filter(service => routed.has(service.key)).map(service => ({ service: service.name, url: `http://${service.key}.localhost${plan.router.port === 80 ? "" : `:${plan.router.port}`}` }));
}

/**
 * For an agent whose shell is inside a sandbox: which address to verify at. Measured on Railway's development
 * environment: from inside, a sandbox's public address (its own or a fork's) does not connect at all (curl exit 7)
 * while it answers a person outside, so an agent that tries it reports a failure that is not one. `other` names
 * another sandbox (a fork): its in-VM addresses exist only in it, so the request is run there. Pure.
 */
export function verifyInside(addresses: InsideAddress[], other?: { name: string; naming: string }): string {
  const list = addresses.length ? addresses.map(each => `${each.service} ${each.url}`).join(", ") : "http://<service>.localhost";
  const first = addresses[0]?.url ?? "http://<service>.localhost";
  const publicNote = "The public https addresses in this result are for the PERSON to open; from a shell inside a sandbox they may not connect at all (curl: exit 7), and that says nothing about the service.";
  if (other) return `To verify in ${other.name}, make the request THERE, at its in-VM address: railway_run ${other.naming} command="curl -s ${first}/<path>" (in it: ${list}). ${publicNote}`;
  return `To verify from your shell here, use the in-VM addresses: ${list} (for example curl -s ${first}/<path>; a request there waits for a build in flight). ${publicNote}`;
}

/** The one instruction about the agent's home, which every railway_status result begins with (design rule 9). Pure. */
export function homeLine(home: { kind: "sandbox-outside"; name: string } | { kind: "sandbox-inside"; name: string } | { kind: "sandbox-inside-other"; name: string; other: string; naming: string; kept?: boolean } | { kind: "local"; directory: string }): string {
  // Asked from inside one sandbox about another (a fork, usually): home has not moved, and the other is reached by name.
  // After a keep the other is the kept fork: where the work continues, and still not where the caller runs, so never "home".
  if (home.kind === "sandbox-inside-other") return `Your workspace is still the sandbox you are in (${home.name}): edit it with your own file tools and shell. What follows is ANOTHER sandbox, ${home.other}${home.kept ? ", the fork that was kept: it is where the work continues, and this status describes it because a call that names no fork now goes there" : ""}: you are outside it, and your own file tools and shell do not reach it. Read, edit and run in it with the workspace tools, naming it (${home.naming}).`;
  if (home.kind === "sandbox-outside") return `Your workspace is sandbox ${home.name}: the code is in the sandbox. Read and edit it there with the workspace tools (railway_read, railway_search, railway_list, railway_edit, railway_write, railway_run), not with your own file tools: files on this machine are not what runs.`;
  if (home.kind === "sandbox-inside") return `Your workspace is this sandbox (${home.name}): edit it with your own file tools and shell. Reach any other sandbox, and every fork, through the workspace tools, naming it.`;
  return `Your workspace is ${home.directory} on this machine: edit it with your own file tools.`;
}

/**
 * Inside a home, a store kept on a volume the platform mounted into the sandbox is real data that came with the
 * sandbox (a copy-on-write fork of the environment's volume taken at its start, or the copy a save held), never "a
 * mounted directory" as on a person's machine. Which of the plan's volumes are such: the ones whose host path is a
 * mount point. volume name -> what it is a fork of, for the DATA line. Pure but for `isMount`.
 */
export function mountedForks(services: Array<{ name: string; volumes: Array<{ volume: string; hostPath?: string }> }>, isMount: (path: string) => boolean): Record<string, string> {
  const forks: Record<string, string> = {};
  for (const service of services) for (const volume of service.volumes) if (volume.hostPath && isMount(volume.hostPath)) forks[volume.volume] = `the ${service.name} data this sandbox was started with (a volume the platform mounted at ${volume.hostPath}: forked from the environment's, or from the save it was started from)`;
  return forks;
}

/**
 * The line of a status asked BY NAME about one of the environment's sandboxes: whether it is the asker's home. For a
 * caller inside a sandbox (door A) home is the one sandbox it runs in, whatever a keep made of this checkout's record:
 * its own sandbox named is its home; the kept fork is where the work continues, not its home. Pure.
 */
export function namedHomeLine(asked: { name: string; id: string; call: string }, home: boolean, caller?: { id: string; name: string }): string {
  if (caller) {
    if (caller.id === asked.id) return `Sandbox ${asked.name} is the sandbox you are running in: your home. Edit it with your own file tools and shell.`;
    if (home) return `Sandbox ${asked.name} is the fork that was kept: it is where the work continues, and what a call from the person's machine that names no sandbox reaches. It is not where you run (that is ${caller.name}): read, edit and run in it with the workspace tools, naming it on each call: ${asked.call}.`;
    return `Sandbox ${asked.name} is not the sandbox you run in (that is ${caller.name}): you are outside it. Read, edit and run in it with the workspace tools, naming it on each call: ${asked.call}.`;
  }
  return home ? `Sandbox ${asked.name} is your home workspace: calls that name no sandbox act there.` : `Sandbox ${asked.name} is not your home: you are outside it. Read, edit and run in it with the workspace tools, naming it on each call: ${asked.call}.`;
}

// ---- the local-change note (7.3): information only ---------------------------------------------------------------

export interface Baseline {
  head: string;
  /** Path -> hash of each file `git status` listed as changed when the baseline was taken. */
  dirty: Record<string, string>;
}

/**
 * The project files changed on this machine since the baseline, when the workspace is a sandbox: the note says
 * which, that the sandbox did not see them, and the two ways that exist to work on them there (the person's: a
 * sandbox started from a commit that holds them; the agent's own: the same edit made in the sandbox), and that a
 * copy written here is not how work leaves a sandbox (seen in real threads: the agent wrote the sandbox's fix into
 * the checkout by hand). No route imports a local change into a running sandbox, so none is promised. Empty when nothing changed. Nothing is ever refused because of it. Pure.
 */
export function localChangeNote(before: Baseline | undefined, now: Baseline | undefined): string {
  if (!before || !now) return "";
  const changed = [...new Set([...Object.keys(now.dirty), ...Object.keys(before.dirty)])].filter(path => now.dirty[path] !== before.dirty[path]).sort();
  const moved = before.head !== now.head;
  if (!changed.length && !moved) return "";
  const what = [changed.length ? `${changed.length} project file${changed.length === 1 ? "" : "s"} changed on this machine since this session attached (${changed.slice(0, 6).join(", ")}${changed.length > 6 ? ", …" : ""})` : "", moved ? `this checkout's HEAD moved (${before.head.slice(0, 8)} to ${now.head.slice(0, 8)})` : ""].filter(Boolean).join("; and ");
  return `Note: ${what}. The sandbox is the workspace, so this result did not see ${changed.length ? "those changes: they are" : "that: it is"} not in the sandbox. The sandbox was started from this checkout's commit, and nothing made on this machine since then reaches it. To work on ${changed.length ? "them in a sandbox: if the person made them, commit them and start a new sandbox from this checkout; if you made them, make the edit in the sandbox with railway_edit. Work leaves a sandbox by railway_ship (when the person says so), never by a copy written here" : "it in a sandbox: start a sandbox from this checkout as it is now"}. Nothing was blocked.`;
}

// ---- the copy on this machine, when home is a sandbox (7.3): which of its files are now old ------------------------
//
// Seen in two real threads (docs/speed/probe.md, product-sonnet-local-1 and -2): with a copy of the project on this
// machine, the agent reads code from it with its own shell, and edits in the sandbox. That is right until the first
// sandbox edit of a file; from then on a local read of that file is a read of old code, and nothing said so. Nothing
// is blocked and nothing is written to the person's files: the result of each edit, and each status, name the files.

/** The paths an edit call changed, from its arguments (edit, write, or a run that carries edits). Pure. */
export function pathsOf(input: { path?: unknown; files?: unknown; edits?: unknown }): string[] {
  const paths: string[] = [];
  if (text(input.path).trim()) paths.push(text(input.path).trim());
  for (const entry of [...list<{ path?: unknown; rename_to?: unknown }>(input.files), ...list<{ path?: unknown; rename_to?: unknown }>(input.edits)]) {
    if (text(entry?.path).trim()) paths.push(text(entry.path).trim());
    if (text(entry?.rename_to).trim()) paths.push(text(entry.rename_to).trim());
  }
  return [...new Set(paths)];
}

/** The file names of a `git diff --stat` (the changes since the base), whole names only: a name git shortened is left out. Pure. */
export function statPaths(stat: string): string[] {
  return stat
    .split("\n")
    .map(line => /^ (.+?)\s+\|\s/.exec(line)?.[1]?.trim() ?? "")
    .filter(name => name && !name.includes("...") && !name.includes(" => "));
}

const named = (paths: string[], most: number): string => `${paths.slice(0, most).join(", ")}${paths.length > most ? `, and ${paths.length - most} more` : ""}`;

/**
 * After an edit in the sandbox: the copies on this machine of the files it changed are now old. `changed` are this
 * call's files that exist on this machine; `behind` every file known to be old here. Empty when this machine holds
 * none of them. It says where the work is and how it leaves, so the old copy is not "brought up to date" by hand;
 * the branch only when the workspace has one (a sandbox with no repository exports nothing). Pure.
 */
/**
 * What status says of a sandbox that removed itself when idle: its data forks went with it, and its disk did not (the
 * client asks for a capture on teardown at every create, src/sandbox.ts): resume= carries on from it, or from what the sandbox exported, and says which, so nothing is
 * promised of a capture this call did not look for. Pure.
 */
/**
 * The idle timeout this server asks for when it creates a sandbox (the one figure the code holds: this checkout's
 * record keeps none, and a sandbox made by another client may have another). Said as that, never as the sandbox's own.
 */
export const idleAsked = (): number => Number(process.env.RAILWAY_MCP_SANDBOX_IDLE_MINUTES) || 120;
/** How long the platform keeps a capture: no constant and no platform read here backs a figure, so it is said as a reading. */
export const CAPTURE_KEPT = "kept for a limited time (7 days by rlocal's reading)";

export function idledOut(sandbox: { id: string; name?: string | null }, asked = idleAsked()): string {
  return `Sandbox ${sandbox.id} no longer exists: a sandbox removes itself when idle (this server asks for ${asked} idle minutes when it creates one), with the data forks it held. Nothing is running. The platform captures its disk when it removes it (code and uncommitted work, ${CAPTURE_KEPT}): railway_up target="sandbox" resume="${sandbox.name ?? sandbox.id}" carries on from it, on a fresh fork of the data (railway_status then says what it resumed from). Without resume, railway_up target="sandbox" makes a new one from this checkout.`;
}

export const workIsThere = (branch?: string): string => (branch ? `the work is in the sandbox, on branch ${branch}, and leaves it by railway_ship (when the person says so)` : "the work is in the sandbox");

export function behindAfterEdit(changed: string[], behind: string[], branch?: string): string {
  if (changed.length === 0) return "";
  const others = behind.filter(path => !changed.includes(path)).length;
  return `On this machine ${named(changed, 6)} ${changed.length === 1 ? "is" : "are"} now OLD: the copy here is the code as it was when the sandbox was created, and it stays so. Do not write the change here: ${workIsThere(branch)}. Read ${changed.length === 1 ? "it" : "them"} with railway_read or railway_search, not from disk${others ? ` (${others} other file${others === 1 ? "" : "s"} here ${others === 1 ? "is" : "are"} old too: railway_status lists them)` : ""}.`;
}

/** In a status result: what the copy on this machine is, and which of its files the sandbox has moved past. Empty when none has. Pure. */
export function behindInStatus(behind: string[], branch?: string): string {
  if (behind.length === 0) return "";
  return `The copy of the project on this machine is the code as it was when the sandbox was created. ${behind.length} file${behind.length === 1 ? " has" : "s have"} changed in the sandbox since, so on this machine ${behind.length === 1 ? "it is" : "they are"} OLD: ${named(behind, 12)}. Read ${behind.length === 1 ? "it" : "them"} with railway_read or railway_search; a read from disk shows the old code. Do not write the changes here: ${workIsThere(branch)}.`;
}

// ---- requests ----------------------------------------------------------------------------------------------------

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** railway_read's arguments as the daemon's request. A path is a string, or { path, from, to } for a range of lines. */
export function readRequest(input: { path?: unknown; paths?: unknown; from?: unknown; to?: unknown }): { files: Array<{ path: string; from?: number; to?: number }> } {
  const one = text(input.path).trim();
  const files = [...(one ? [{ path: one, from: input.from, to: input.to }] : []), ...list<unknown>(input.paths).map(entry => (typeof entry === "string" ? { path: entry } : (entry as { path?: unknown; from?: unknown; to?: unknown })))]
    .map(entry => ({ path: text(entry.path).trim(), ...(Number.isInteger(entry.from) ? { from: entry.from as number } : {}), ...(Number.isInteger(entry.to) ? { to: entry.to as number } : {}) }))
    .filter(entry => entry.path);
  if (files.length === 0) throw new Error('paths is required: the files to read, e.g. ["apps/api/src/index.ts", {"path": "README.md", "from": 1, "to": 40}].');
  if (files.length > 40) throw new Error("At most 40 files per call. Search first, then read what matters.");
  return { files };
}

/** railway_write's and railway_edit's arguments as one list of operations, each carrying the hash this server last saw. */
/** The sentence an edit with no hash is refused with, before anything is sent. One contract with the hosted tools (sandbox-edit). */
export const needsHash = (path: string): string =>
  `The edit of ${path} needs hash: the file's hash as you last saw it. railway_read returns it, and so does the result of each edit (for the file as that edit left it), so a chain of edits needs no read between them. Nothing was changed.`;

/**
 * The operations of an edit or a write, each carrying the hash THE CALLER passed (decision edit-hash-from-the-caller):
 * the agent holds the hash it was given by its last read, or by its last edit's result, and passes it back. This server
 * attaches nothing from a memory of its own and reads nothing to get one: a memory that moves on with each edit would
 * make the same call sent twice apply twice. A replace, a rename or a delete with no hash is refused here, before
 * anything is sent. A write needs one only to overwrite a file that exists; the daemon refuses that without it.
 */
export function editOperations(input: { path?: unknown; content?: unknown; files?: unknown; old?: unknown; new?: unknown; all?: unknown; hash?: unknown; edits?: unknown }): Operation[] {
  const operations: Operation[] = [];
  const hashed = <T extends Operation>(operation: T, hash: unknown): T => (text(hash).trim() ? { ...operation, hash: text(hash).trim() } : operation);
  const path = text(input.path).trim();
  if (path && typeof input.content === "string") operations.push(hashed({ op: "write", path, content: input.content }, input.hash));
  for (const file of list<{ path?: unknown; content?: unknown; hash?: unknown }>(input.files)) if (text(file.path).trim() && typeof file.content === "string") operations.push(hashed({ op: "write", path: text(file.path).trim(), content: file.content }, file.hash));
  const edits = [...(path && typeof input.old === "string" ? [{ path, old: input.old, new: input.new, all: input.all, hash: input.hash }] : []), ...list<Record<string, unknown>>(input.edits)];
  for (const edit of edits) {
    const where = text(edit.path).trim();
    if (!where) throw new Error("Every edit needs a path.");
    const changes = edit.delete === true || Boolean(text(edit.rename_to).trim()) || (typeof edit.old === "string" && edit.old !== "");
    if (!changes) throw new Error(`The edit of ${where} needs old (the exact text to replace) and new, or delete=true, or rename_to.`);
    if (!text(edit.hash).trim()) throw new Error(needsHash(where));
    if (edit.delete === true) operations.push(hashed({ op: "delete", path: where }, edit.hash));
    else if (text(edit.rename_to).trim()) operations.push(hashed({ op: "rename", path: where, to: text(edit.rename_to).trim() }, edit.hash));
    else operations.push(hashed({ op: "replace", path: where, old: edit.old as string, new: text(edit.new), ...(edit.all === true ? { all: true } : {}) }, edit.hash));
  }
  if (operations.length === 0) throw new Error("Nothing to change: pass edits (path, old, new, hash), or files (path, content).");
  if (operations.length > 100) throw new Error("At most 100 operations per call.");
  return operations;
}

// ---- replies, in words -------------------------------------------------------------------------------------------

const WHY: Record<NonNullable<FileRead["error"]>, string> = {
  missing: "no such file",
  binary: "a binary file; not shown",
  "too-large": "over 256 KiB; read a range of lines (from, to) or search it",
  outside: "outside the workspace",
  directory: "a directory; use railway_list",
};

/** What railway_read returns: where it acted, then each file whole, or why not. */
export function describeRead(reply: { where: Where; files: FileRead[] }): string {
  const parts = reply.files.map(file => {
    if (file.error) return `--- ${file.path}: ${WHY[file.error]}${file.size !== undefined && file.error === "too-large" ? ` (${file.size} bytes)` : ""} ---`;
    const range = file.lines && (file.lines.from > 1 || file.lines.to < file.lines.total) ? `lines ${file.lines.from}-${file.lines.to} of ${file.lines.total}` : file.lines ? `${file.lines.total} lines` : "";
    // The hash is the whole file's, whatever range was asked for: an edit of the file must carry it.
    const facts = [range, file.hash ? `hash ${file.hash}` : ""].filter(Boolean);
    return `--- ${file.path}${facts.length ? ` (${facts.join(", ")})` : ""} ---\n${file.content ?? ""}`;
  });
  return [whereLine(reply.where), ...parts].join("\n");
}

const REFUSED: Record<NonNullable<EditReply["refused"]>["reason"], string> = {
  stale: "the file is not what the hash you passed names: it changed since the read that hash came from (or you passed no hash for a file that exists). If you were repeating an edit, it may ALREADY BE APPLIED. Read the file with railway_read and look before deciding: only a read gives the hash an edit needs",
  "no-match": "old was not found in the file. It must match exactly, whitespace included: read the file and copy the text",
  "many-matches": "old occurs more than once. Give more of the surrounding text so it matches once, or pass all=true",
  missing: "no such file",
  exists: "a file is already there",
  outside: "the path is outside the workspace",
  binary: "a binary file cannot be edited as text",
};

/** Where in a file the text an edit looked for most nearly is: what to copy for the retry. */
export interface Near {
  /** 1-based line of the first line shown. */
  from: number;
  lines: string[];
  /** Every line of old is there, differing only in leading or trailing whitespace. */
  whitespaceOnly: boolean;
  /** The first line that differs: what the file has, and what old has there. */
  differs?: { line: number; has: string; wanted: string };
}

/**
 * The stretch of a file nearest to a text that was not found in it: the window with the most lines equal to old's
 * once whitespace at the ends is ignored; failing any, the line sharing the most words with old's first line.
 * Undefined when nothing in the file resembles it. Pure.
 */
export function nearest(content: string, old: string): Near | undefined {
  const file = content.split("\n");
  const wanted = old.replace(/\n$/, "").split("\n");
  const squeeze = (line: string): string => line.trim();
  let best = { at: -1, score: 0 };
  for (let at = 0; at < file.length; at += 1) {
    let score = 0;
    for (let offset = 0; offset < wanted.length && at + offset < file.length; offset += 1) if (squeeze(wanted[offset]!) && squeeze(file[at + offset]!) === squeeze(wanted[offset]!)) score += 1;
    if (score > best.score) best = { at, score };
  }
  if (best.score === 0) {
    // No whole line agrees: the line that shares the most words with old's first line that has any.
    const words = (line: string): string[] => line.split(/[^A-Za-z0-9_$]+/).filter(word => word.length > 1);
    const first = wanted.find(line => words(line).length) ?? "";
    const want = new Set(words(first));
    if (want.size === 0) return undefined;
    let shared = { at: -1, count: 0 };
    file.forEach((line, at) => {
      const count = new Set(words(line).filter(word => want.has(word))).size;
      if (count > shared.count) shared = { at, count };
    });
    if (shared.count < Math.max(1, Math.ceil(want.size / 2))) return undefined;
    best = { at: Math.max(0, shared.at - wanted.indexOf(first)), score: 0 };
  }
  const lines = file.slice(best.at, best.at + Math.min(wanted.length, 12));
  const offset = lines.findIndex((line, index) => line !== (wanted[index] ?? ""));
  const whitespaceOnly = wanted.length <= 12 && lines.length === wanted.length && lines.every((line, index) => squeeze(line) === squeeze(wanted[index]!));
  return { from: best.at + 1, lines, whitespaceOnly, ...(offset >= 0 ? { differs: { line: best.at + 1 + offset, has: lines[offset]!, wanted: wanted[offset] ?? "" } } : {}) };
}

/**
 * An old text that is in the file except for its whitespace: every line equal once leading and trailing whitespace
 * is ignored, in exactly ONE place, and indented by one constant amount more or less than the file (or differing
 * only at line ends). Returns the file's own text for that place and `new` shifted by the same amount, so the edit
 * can be applied to what is really there. Anything less certain (two places, a fragment of a line, an indentation
 * that differs line by line, a `new` that cannot be shifted) is undefined: the refusal stands. Pure.
 *
 * Seen in a real thread (Haiku): seven edits in a row refused because old was indented two spaces deeper than the
 * file, after which the model stopped using the edit tool.
 */
export function whitespaceMatch(content: string, old: string, replacement: string): { old: string; new: string; from: number; to: number; how: string } | undefined {
  const file = content.split("\n");
  const closed = old.endsWith("\n");
  const wanted = (closed ? old.slice(0, -1) : old).split("\n");
  if (!wanted.some(line => line.trim())) return undefined;
  const places: number[] = [];
  for (let at = 0; at + wanted.length <= file.length; at += 1) if (wanted.every((line, offset) => file[at + offset]!.trim() === line.trim())) places.push(at);
  if (places.length !== 1) return undefined;
  const at = places[0]!;
  const lead = (line: string): string => /^[ \t]*/.exec(line)![0];
  // One shift for every line that has text: old deeper than the file by `extra`, or shallower by it.
  let shift: { deeper: boolean; extra: string } | undefined;
  for (const [offset, line] of wanted.entries()) {
    if (!line.trim()) continue;
    const has = lead(file[at + offset]!);
    const asked = lead(line);
    const here = asked.endsWith(has) ? { deeper: true, extra: asked.slice(0, asked.length - has.length) } : has.endsWith(asked) ? { deeper: false, extra: has.slice(0, has.length - asked.length) } : undefined;
    if (!here) return undefined;
    if (shift && here.extra && (shift.deeper !== here.deeper || shift.extra !== here.extra)) return undefined;
    if (shift && !here.extra && shift.extra) return undefined;
    shift ??= here;
  }
  const extra = shift?.extra ?? "";
  const shifted: string[] = [];
  for (const line of replacement.split("\n")) {
    if (!line.trim() || !extra) shifted.push(line);
    else if (!shift!.deeper) shifted.push(extra + line);
    else if (line.startsWith(extra)) shifted.push(line.slice(extra.length));
    else return undefined;
  }
  const amount = extra ? `${extra.length} ${/^\t+$/.test(extra) ? "tab" : /^ +$/.test(extra) ? "space" : "whitespace character"}${extra.length === 1 ? "" : "s"}` : "";
  return {
    old: file.slice(at, at + wanted.length).join("\n") + (closed && at + wanted.length < file.length ? "\n" : ""),
    new: shifted.join("\n"),
    from: at + 1,
    to: at + wanted.length,
    how: extra ? `old was indented ${amount} ${shift!.deeper ? "deeper" : "less"} than the file; new was shifted by the same` : "old differed from the file only in whitespace at line ends",
  };
}

/** The lines (1-based) at which a text occurs in a file. Pure. */
export function occurrences(content: string, old: string): number[] {
  const lines: number[] = [];
  for (let at = content.indexOf(old); at >= 0 && old; at = content.indexOf(old, at + old.length)) lines.push(content.slice(0, at).split("\n").length);
  return lines;
}

/** For a replacement that was refused because its old text is not there, or is there several times: what the file really has, so the next try can copy it. Pure. */
export function refusalHelp(refused: NonNullable<EditReply["refused"]>, operation: Operation | undefined, content: string | undefined): string {
  if (!operation || operation.op !== "replace" || content === undefined) return "";
  const show = (text: string): string => JSON.stringify(text.length > 160 ? `${text.slice(0, 157)}...` : text);
  if (refused.reason === "many-matches") {
    const at = occurrences(content, operation.old);
    return at.length ? `old occurs at lines ${at.slice(0, 12).join(", ")}${at.length > 12 ? ", …" : ""} of ${refused.path}. Extend old with the line before or after the one you mean so it is unique, or pass all=true to change every one.` : "";
  }
  if (refused.reason !== "no-match") return "";
  const near = nearest(content, operation.old);
  if (!near) return `Nothing in ${refused.path} resembles old: check the path (railway_search finds where the text is).`;
  const shown = near.lines.map((line, index) => `${near.from + index}: ${line}`).join("\n");
  const why = near.whitespaceOnly
    ? `It differs from old only in whitespace (indentation or line ends)${near.differs ? `, first at line ${near.differs.line}: the file has ${show(near.differs.has)}, old has ${show(near.differs.wanted)}` : ""}.`
    : near.differs
      ? `First difference, at line ${near.differs.line}: the file has ${show(near.differs.has)}, old has ${show(near.differs.wanted)}.`
      : "old continues past what the file has there.";
  return `The nearest text in ${refused.path}, at line${near.lines.length === 1 ? "" : "s"} ${near.from}${near.lines.length === 1 ? "" : `-${near.from + near.lines.length - 1}`}, exactly as the file has it:\n${shown}\n${why} Copy old from the lines above (without the line numbers).`;
}

export interface After {
  path: string;
  from: number;
  to: number;
  text: string;
  /** Lines of the region left out when it was longer than the daemon shows. */
  cut?: number;
}

/** The whole text an edit's result may spend on showing what it made; regions past it are counted, not shown. */
const AFTER_BYTES = 8000;

/**
 * What the edit made, as the daemon read it back from what it wrote: each region with the file's own line numbers,
 * so nothing has to be read again, from the sandbox or from a copy elsewhere. Empty when the daemon sent none. Pure.
 */
export function describeAfter(after: After[] | undefined): string {
  if (!after?.length) return "";
  const blocks: string[] = [];
  let spent = 0;
  let shown = 0;
  for (const region of after) {
    const lines = region.text.replace(/\n$/, "").split("\n");
    const block = [`--- ${region.path}, lines ${region.from}-${region.to} ---`, ...lines.map((line, index) => `${region.from + index}: ${line}`), ...(region.cut ? [`(${region.cut} more line${region.cut === 1 ? "" : "s"} of this region not shown)`] : [])].join("\n");
    if (shown > 0 && spent + block.length > AFTER_BYTES) break;
    blocks.push(block);
    spent += block.length;
    shown += 1;
  }
  const rest = after.length - shown;
  return [`As the file${shown === 1 ? "" : "s"} now stand${shown === 1 ? "s" : ""} (read back from what was written, so there is no need to read ${shown === 1 ? "it" : "them"} again):`, ...blocks, rest > 0 ? `(${rest} more edited region${rest === 1 ? "" : "s"} not shown: railway_read shows ${rest === 1 ? "it" : "them"})` : ""].filter(Boolean).join("\n");
}

/**
 * Where an edit goes, per service it touches, from the daemon's `modes`: to a dev server, to a restart, or to a build.
 * It says what will happen, never that it has: "live" and "verified" are railway_run's and railway_check's to say. Pure.
 */
export function describeModes(modes: Record<string, string> | undefined): string {
  const said = Object.entries(modes ?? {}).map(([name, mode]) =>
    mode === "dev server" ? `${name} takes it in its dev server, which reloads by itself (no build)` : mode === "restarts on edit" ? `${name} is restarted on it (no build)` : mode === "production image" ? `${name} is rebuilt for it (it runs its production image)` : `${name}: ${mode}`,
  );
  return said.length ? `${said.join("; ")}. railway_run and railway_check wait for that, so verify next.` : "";
}

/**
 * A dev server that broke on an edit arrives as `buildFailed` whose first line is the daemon's sentence ("<service>'s
 * dev server failed after the edit: …"). That line, when it is one; undefined for a build that failed. Pure.
 */
export function devFailure(failed: { lines?: string[] } | undefined): string | undefined {
  const first = failed?.lines?.[0]?.trim();
  return first && /'s dev server failed after /.test(first) ? first : undefined;
}

/** The daemon's own sentence for a generation that failed without a build failing: a dev server that broke, or a pre-deploy command that failed. Pure. */
export function daemonFailure(failed: { lines?: string[] } | undefined): string | undefined {
  const first = failed?.lines?.[0]?.trim();
  return first && /'s (dev server|pre-deploy command) failed\b/.test(first) ? first.replace(/[.:]\s*$/, "") : undefined;
}

/** What a refusal on a failed generation says was not done: a check, or a command asked for with one, is never run on it; a command by itself still runs beside it. */
const NOT_ON_IT = "nothing was checked or run on it (a command with no check still runs, in the workspace or in a service that is running, against what ran before the failed edit)";

/** The first line of why, whole: the first of the output's lines that reads as an error, else its last line. "" when there is none. Pure. */
export function whyOf(lines: string[]): string {
  const kept = lines.map(line => line.trim()).filter(Boolean);
  return (kept.find(line => /error|fail|fatal|exception|denied|not found|cannot|can't|unable|already exists|does not exist|invalid|refused/i.test(line)) ?? kept.at(-1) ?? "").replace(/[.:]\s*$/, "");
}

/**
 * An HTTP request to the machine's own loopback, in the forms an agent tries first in a service: curl, wget, or node
 * (fetch, or the http module). `path` is what it asked for ("" when it cannot be read); `plain` is true when it is a
 * request that can be repeated with curl as it stands (curl itself, or a GET with nothing else said). Pure.
 */
export function localRequestOf(command: string): { tool: "curl" | "wget" | "node"; path: string; plain: boolean } | undefined {
  const tool = /(^|[\s;&|(])curl\s/.test(command) ? "curl" : /(^|[\s;&|(])wget\s/.test(command) ? "wget" : /\b(node|bun|deno)\b/.test(command) && /\bfetch\s*\(|require\(\s*['"`](node:)?https?['"`]\s*\)|from\s+['"`](node:)?https?['"`]/.test(command) ? "node" : undefined;
  if (!tool) return undefined;
  const url = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(\/[^\s"'`\\)]*)?/.exec(command);
  const host = /\b(?:hostname|host)\s*:\s*['"`](?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1)['"`]/.test(command);
  if (!url && !host) return undefined;
  const path = url ? (url[1] ?? "/") : (/\bpath\s*:\s*['"`]([^'"`]+)['"`]/.exec(command)?.[1] ?? "");
  const plain = tool === "curl" || (tool === "wget" ? !/--post|--method|--body/.test(command) : !/\bmethod\s*:|\bbody\s*:|\.request\s*\(/.test(command));
  return { tool, path, plain };
}

/**
 * The same request as a command that works: from the sandbox itself (where curl is), at the service's in-VM address.
 * curl keeps everything it was given, with the loopback address replaced; anything else becomes one curl GET. Undefined when the path cannot be read. Pure.
 */
export function requestFromWorkspace(command: string, address: string): string | undefined {
  const local = localRequestOf(command);
  if (!local) return undefined;
  const base = address.replace(/\/+$/, "");
  if (local.tool === "curl") return command.replace(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?/g, base);
  return local.path ? `curl -s -i "${base}${local.path}"` : undefined;
}

/** What a request made inside a service's container prints when it did not get there: no such program in the image, or nothing answered. */
const REQUEST_DID_NOT_ARRIVE = /: not found|command not found|fetch failed|ECONNREFUSED|EADDRNOTAVAIL|ENOTFOUND|Connection refused|Couldn't connect|Failed to connect|can't connect|bad address/i;

/** A service's dev mode, as the daemon's /state gives it under `modes` (the names are the daemon's). */
export interface DevMode {
  mode: string;
  /** A full sentence: how the mode was chosen. */
  chosen?: string;
  command?: string;
  reloadSeenAt?: string;
  failed?: { at?: string; lines?: string[] };
  /** While an edit is being made live in the service, what the daemon is doing for it and since when; absent otherwise. */
  doing?: { what?: string; since?: string };
  /** What detection found for the service: the public program `launch`'s whole answer, and the candidates tried. */
  found?: Found;
}
/** A service's `found` (decision detection-is-launch): the names are the daemon's. */
export interface Found {
  launch?: Record<string, unknown>;
  /** One sentence when launch gave no answer. */
  launchSaid?: string;
  /** The declared start command rlocal's own watch form is made from. */
  start?: string;
  candidates?: Array<{ command?: string; rule?: string; by?: string; reload?: string; chosen?: boolean; rejected?: { why?: string; at?: string; port?: number; exitCode?: number; lines?: string[] } }>;
}

/**
 * What detection found for one service, for a status: what launch said of its root (or the sentence that it said
 * nothing), the declared start command, and each candidate in order with who proposed it, how it reloads, which was
 * chosen, and why a rejected one was given up, with its last lines. This is what an agent reads before it sets a dev
 * command. [] when the daemon sent none. Pure.
 */
export function describeFound(found: Found | undefined): string[] {
  if (!found) return [];
  const lines: string[] = [];
  const launch = found.launch;
  if (launch) {
    const said = (["framework", "language", "packageManager", "install", "build", "start", "dev", "dockerfile", "image", "healthcheck"] as const).flatMap(key => (typeof launch[key] === "string" && launch[key] ? [`${key} ${launch[key]}`] : []));
    const by = Array.isArray(launch.detectedBy) && launch.detectedBy.length ? ` (detected by ${launch.detectedBy.slice(0, 4).join(", ")})` : "";
    lines.push(`    launch found${typeof launch.dir === "string" && launch.dir ? ` in ${launch.dir}` : ""}: ${said.length ? said.join("; ") : "a service, with no command"}${by}.`);
  } else if (found.launchSaid?.trim()) lines.push(`    launch: ${found.launchSaid.trim()}`);
  if (found.start) lines.push(`    declared start command: ${found.start}`);
  (found.candidates ?? []).slice(0, 6).forEach((each, at) => {
    const about = [each.rule, each.by ? `by ${each.by}` : "", each.reload ? `reload: ${each.reload}` : ""].filter(Boolean).join("; ");
    const rejected = each.rejected ? ` REJECTED: ${each.rejected.why ?? "no reason given"}${each.rejected.exitCode === undefined ? "" : ` (exit ${each.rejected.exitCode})`}` : "";
    lines.push(`    candidate ${at + 1}${each.chosen ? " (CHOSEN)" : ""}: ${each.command ?? "(no command)"}${about ? ` (${about})` : ""}.${rejected}`);
    for (const line of (each.rejected?.lines ?? []).slice(-3)) lines.push(`      ${line}`);
  });
  return lines;
}

/** The sentence a status says of the last edit made live with no build; "" for a build, or none. Pure. */
export function lastLiveLine(lastLive: LastLive | undefined): string {
  const synced = lastLive?.kind === "sync" ? Object.entries(lastLive.synced ?? {}).filter(([, row]) => row.said) : [];
  return synced.length ? `The last edit${lastLive!.generation === undefined ? "" : ` (generation ${lastLive!.generation})`} was made live with no build${typeof lastLive!.ms === "number" ? ` in ${lastLive!.ms} ms` : ""}: ${synced.map(([name, row]) => `${name}: ${row.said}`).join("; ")}.` : "";
}
/** The last edit made live, as /state gives it under `lastLive`. */
export interface LastLive {
  generation?: number;
  kind?: string;
  ms?: number;
  at?: string;
  synced?: Record<string, { how?: string; confirmed?: boolean; said?: string; ms?: number; preDeploy?: string; lockfileNotChanged?: string }>;
}

/** `modes` and `lastLive` out of a /state or /dev reply, whatever else it holds; absent from a daemon without a dev loop. Pure. */
export function devOf(reply: unknown): { modes?: Record<string, DevMode>; lastLive?: LastLive } {
  const read = (reply ?? {}) as { modes?: unknown; lastLive?: unknown };
  const rows = read.modes && typeof read.modes === "object" ? Object.entries(read.modes as Record<string, unknown>).filter((row): row is [string, DevMode] => Boolean(row[1]) && typeof (row[1] as { mode?: unknown }).mode === "string") : [];
  const last = read.lastLive && typeof read.lastLive === "object" ? (read.lastLive as LastLive) : undefined;
  return { ...(rows.length ? { modes: Object.fromEntries(rows) } : {}), ...(last ? { lastLive: last } : {}) };
}

/**
 * How each service takes an edit, for a status: its mode and the daemon's own sentence on how it was chosen, a dev
 * server that failed with its lines, and what the last edit made live without a build said of itself. A reload seen
 * is "live", in the daemon's words; it is never called verified here: only a check verifies. "" without modes. Pure.
 */
export function describeDev(dev: { modes?: Record<string, DevMode>; lastLive?: LastLive }): string {
  const rows = Object.entries(dev.modes ?? {});
  if (rows.length === 0) return "";
  const lines = ["How each service takes an edit (this is not a check: only railway_check verifies):"];
  for (const [name, row] of rows) {
    lines.push(`  ${name}: ${row.mode}${row.command ? ` (${row.command})` : ""}.${row.chosen ? ` ${row.chosen.trim()}` : ""}`);
    // An edit being made live right now: said under the service, in the daemon's words, with when it began.
    if (row.doing?.what) lines.push(`    RIGHT NOW: ${row.doing.what}${row.doing.since ? ` (since ${row.doing.since.slice(11, 19)} UTC)` : ""}. An edit is being made live here: railway_run and railway_check wait for it.`);
    lines.push(...describeFound(row.found));
    if (row.failed) lines.push(`  ${name}'s DEV SERVER FAILED${row.failed.at ? ` at ${row.failed.at.slice(11, 19)} UTC` : ""}:`, ...(row.failed.lines ?? []).slice(0, 12).map(line => `    ${line}`));
  }
  const last = lastLiveLine(dev.lastLive);
  if (last) lines.push(last);
  return lines.join("\n");
}

/**
 * What an edit made live with no build said of itself, per service, when `lastLive` is about `generation` (it is the
 * LAST generation made live, not necessarily the one a reply is about). "" for a build, another generation, or none. Pure.
 */
export function liveSaid(lastLive: LastLive | undefined, generation: number | undefined): string {
  if (!lastLive || lastLive.kind !== "sync" || generation === undefined || lastLive.generation !== generation) return "";
  return Object.entries(lastLive.synced ?? {}).filter(([, row]) => row.said).map(([name, row]) => `${name}: ${row.said}`).join("; ");
}

/**
 * The check's own first step, said before its verdict: the services that ran as dev servers were put on their
 * production images, how long that took, and which images were built now or were already built. What passes after it
 * is verified on those images. "" when there was none (nothing was in dev mode) or it failed (promotionFailure). Pure.
 */
export function describePromotion(promotion: Promotion | undefined): string {
  const rows = Object.entries(promotion?.services ?? {});
  if (!promotion?.ok || rows.length === 0) return "";
  return `Before the probes, as the check's own step (${promotion.ms} ms): ${rows.map(([name, row]) => `${name} was put on its production image ${row.image} (${row.built ? "built now" : "already built, reused"})`).join("; ")}. What passed is verified on ${rows.length === 1 ? "that image" : "those images"}, not on a dev server.`;
}

/**
 * A promotion that failed: nothing was checked, and the daemon's own sentence says so (the first of the check's
 * `failures`), with the lines it gave. Undefined when the promotion did not fail. Pure.
 */
export function promotionFailure(promotion: Promotion | undefined, check: { failures?: unknown[] } | undefined): string | undefined {
  if (!promotion || promotion.ok) return undefined;
  const given = (check?.failures ?? []).filter((each): each is string => typeof each === "string");
  const sentence = given[0] ?? `the production image of this generation could not be built or started${promotion.service ? ` (${promotion.service})` : ""}: nothing was checked`;
  const lines = given.length > 1 ? given.slice(1) : (promotion.lines ?? []);
  return [`NOT CHECKED: ${sentence}`, `That was the check's first step (${promotion.ms} ms): a check runs on the production image, never on a dev server. This is the image failing to build or start, not the wiring:`, ...lines.slice(-14).map(line => `  ${line}`), "Fix it; the next check builds the production image again."].join("\n");
}

/** The production gate, as /state gives it under `production` (the names are the daemon's). */
export interface ProductionState {
  /** The generation whose production image is built. */
  generation?: number;
  /** The generation that is live. */
  live?: number;
  /** A production build in flight, and of which generation. */
  building?: number;
  /** Whether this machine builds the production image by itself after a quiet period. */
  byItself?: boolean;
  quietMs?: number;
  /** The daemon's sentence on why it does or does not. */
  why?: string;
  failed?: { generation?: number; lines?: string[] };
}

/** `production` out of a /state reply; undefined from a daemon without the gate. Pure. */
export function productionGateOf(reply: unknown): ProductionState | undefined {
  const read = (reply as { production?: unknown } | null | undefined)?.production;
  return read && typeof read === "object" ? (read as ProductionState) : undefined;
}

/**
 * Where the production image stands against what is live, for a status: built for the live generation, being built,
 * built by itself after a quiet period, or waiting for a check (the daemon's `why` says which, and why: a machine with
 * one CPU does not build beside a dev server). It is about images, never a verdict: only railway_check verifies. Pure.
 */
export function describeProductionGate(production: ProductionState | undefined): string {
  if (!production || production.live === undefined) return "";
  const why = production.why?.trim() ? ` ${production.why.trim()}` : "";
  const failed = production.failed ? [`THE PRODUCTION IMAGE${production.failed.generation === undefined ? "" : ` OF GENERATION ${production.failed.generation}`} FAILED TO BUILD (what is live is not touched by this; a check would fail on it):`, ...(production.failed.lines ?? []).slice(-8).map(line => `  ${line}`)] : [];
  const state =
    production.building !== undefined
      ? `Production image: a build of generation ${production.building} is in flight${production.generation !== undefined ? ` (the last one built is generation ${production.generation}'s)` : ""}; generation ${production.live} is live.`
      : production.generation === production.live
        ? `Production image: built for generation ${production.live}, the one that is live. Built is not checked: railway_check runs on it.`
        : production.byItself
          ? `Production image: not yet built for generation ${production.live}, which is live${production.generation !== undefined ? ` (the last one built is generation ${production.generation}'s)` : ""}. It is built by itself once edits have been quiet for ${Math.round((production.quietMs ?? 0) / 1000)} s.${why}`
          : `Production image: not built for generation ${production.live}, which is live${production.generation !== undefined ? ` (the last one built is generation ${production.generation}'s)` : ""}. It waits for a check: railway_check builds it as its first step.${why}`;
  return [state, ...failed].join("\n");
}

/**
 * A /dev request the daemon did not serve, for an agent: what to do next, in one sentence. A workspace that is not
 * open (423) and a daemon with no dev mode (404); any other failure is returned as it came. Pure.
 */
export function devRefusal(message: string): string {
  if (/\(404\)|\b404\b/.test(message)) return "The dev command was not set: this sandbox's daemon has no dev mode (it was started before there was one), so every edit there is built. Start the slice again with railway_up to get a daemon that has it, then set the dev command.";
  if (/did not serve \/dev|\(423\)|\b423\b/.test(message)) return `The dev command was not set: the workspace is not open right now. Call railway_status (it waits and says when it is open), then send the same railway_run dev= call again.\n${message}`;
  return message;
}

/** What `dev` on railway_run asks of the daemon's /dev: a command, "image" (run the image as built) or "auto" (what rlocal finds). Pure. */
export function devRequest(service: string, dev: string): { service: string; command?: string; forbid?: true; clear?: true } {
  const asked = dev.trim();
  return asked === "image" ? { service, forbid: true } : asked === "auto" || asked === "" ? { service, clear: true } : { service, command: asked };
}

/** What setting a dev command came to: the mode the service is in now, and the fall-back said whole when the command did not come up. Pure. */
export function describeDevSet(service: string, asked: ReturnType<typeof devRequest>, reply: { ok?: boolean; fellBack?: string; lines?: string[]; error?: string } & Record<string, unknown>): string {
  // The /dev reply says the service's row at its top level too (mode, chosen, command, found): read that when `modes` has no row for it.
  const top = typeof reply.mode === "string" ? ({ mode: reply.mode, ...(typeof reply.command === "string" ? { command: reply.command } : {}), ...(typeof reply.chosen === "string" ? { chosen: reply.chosen } : {}), ...(reply.found && typeof reply.found === "object" ? { found: reply.found as Found } : {}) } as DevMode) : undefined;
  const row = devOf(reply).modes?.[service];
  const now = row ? { ...row, ...(row.found ? {} : top?.found ? { found: top.found } : {}) } : top;
  const what = asked.forbid ? `${service} runs its image as built: no dev command.` : asked.clear ? `${service}'s dev command is what rlocal finds again.` : `${service}'s dev command is set: ${asked.command}`;
  const head = reply.ok === false ? `NOT SET: ${reply.error ?? "the daemon refused it"}` : reply.fellBack ? `THE COMMAND DID NOT COME UP HEALTHY. ${reply.fellBack.trim()}` : what;
  return [head, ...(reply.fellBack || reply.ok === false ? (reply.lines ?? []).slice(0, 12).map(line => `  ${line}`) : []), now ? `${service} is now: ${now.mode}${now.command ? ` (${now.command})` : ""}.${now.chosen ? ` ${now.chosen.trim()}` : ""}` : "", ...describeFound(now?.found)].filter(Boolean).join("\n");
}

/** What an edit's result says of its own generation, and what it hands back as structured content. */
export interface EditOutcome {
  /** "live": every service it touches is confirmed live. "unconfirmed": made live, not all confirmed. "failed": a dev server broke on it. "building": a build was started. "syncing": still being made live when the wait ran out. "none": nothing is said (no service, or a daemon that does not confirm). */
  state: "live" | "unconfirmed" | "failed" | "building" | "syncing" | "none";
  /** The sentence after "That is generation N." */
  how: string;
  /** The result's last line: whether a status call is needed. "" when nothing is known. */
  last: string;
  /** Per service, for structuredContent.live. */
  live?: Record<string, { how: string; confirmed: boolean; ms?: number; said?: string; lockfileNotChanged?: string }>;
}

/**
 * An edit answers for its OWN generation (the laptop baseline: nobody asks for status after a save). When the daemon
 * made it live with no build, its reply carries `lastLive` for that generation and each service says how: a reload
 * seen, a restart, served on the next request, or not confirmed in the daemon's bound. A dev server that broke says so
 * with its lines. A build that was started is not waited for: the result ends, as before, with the line that the generation is building and what waits for it (buildingLine). "Live" here is never
 * "verified": only a check verifies. Pure.
 */
/** Where a lockfile is brought up to date: where the manifest was edited, never a copy elsewhere. Pure. */
export const lockfileWhere = (sandbox: boolean): string => (sandbox ? 'in the sandbox (railway_run where="workspace", or railway_edit)' : "in this directory");

/**
 * The daemon's word that an in-place install left the service's lockfile unchanged (`lockfileNotChanged`, src/dev-mode.ts),
 * as the edit's own text says it: the dev container has the new dependencies and the production image's build will not. Pure.
 */
export const lockfileLeft = (lockfile: string): string => `${lockfile} was NOT changed by this edit: if the edit changed the dependencies, the production image's build, which installs from the lockfile as it is (frozen), will refuse it, as production's would. Update ${lockfile}`;

export function editOutcome(reply: EditReply): EditOutcome {
  const broke = devFailure(reply.buildFailed);
  if (broke) return { state: "failed", how: [`THE EDIT IS SAVED BUT NOT LIVE: ${broke}`, ...(reply.buildFailed!.lines ?? []).slice(1).slice(-14).map(line => `  ${line}`)].join("\n"), last: "Fix the code with another edit: the next edit clears it, and its result says whether it is live. No railway_status call is needed for this." };
  // The record is this edit's when it is of its generation or a LATER one (another edit arrived and one sync took both); an older one is not.
  const synced = reply.lastLive?.kind === "sync" && reply.generation !== undefined && (reply.lastLive.generation ?? -1) >= reply.generation ? Object.entries(reply.lastLive.synced ?? {}) : [];
  if (synced.length) {
    const said = synced.map(([name, row]) => {
      const took = typeof row.ms === "number" ? ` in ${row.ms} ms` : "";
      // No running service loads the file (documentation): nothing was waited for or restarted, and the daemon's sentence is shown as it is.
      if (row.how === "not loaded") return `${name}: ${row.said ?? "not loaded: no running service loads the file; nothing was waited for or restarted"}`;
      if (row.confirmed === false || row.how === "not confirmed") return `${name}: NOT CONFIRMED live${took} (the file may not be one the server loads)`;
      return row.how === "reload seen"
        ? `${name}: live, reload seen${took}`
        : row.how === "restarted"
          ? `${name}: live, restarted${took}`
          : row.how === "served on request"
            ? `${name}: live, served on the next request (nothing to reload)`
            : row.how === "installed"
              ? `${name}: live, dependencies installed in its dev container and restarted${took} (the production image is rebuilt before a check)${row.lockfileNotChanged ? `. ${lockfileLeft(row.lockfileNotChanged)} ${lockfileWhere(Boolean(reply.where.sandbox))}` : ""}`
              : row.how === "pre-deploy run"
                ? `${name}: ${row.said ?? "pre-deploy run"}, to its end${took} (no reload to wait for)`
                : `${name}: ${row.said ?? row.how ?? "live"}`;
    });
    const live = Object.fromEntries(synced.map(([name, row]) => [name, { how: row.how ?? "", confirmed: row.confirmed !== false && row.how !== "not confirmed", ...(typeof row.ms === "number" ? { ms: row.ms } : {}), ...(row.said ? { said: row.said } : {}), ...(row.lockfileNotChanged ? { lockfileNotChanged: row.lockfileNotChanged } : {}) }]));
    // A file no service loads has nothing to confirm: it does not make the edit unconfirmed, and by itself it is not "live" either.
    const loaded = Object.values(live).filter(row => row.how !== "not loaded");
    const all = loaded.every(row => row.confirmed);
    // A lockfile the edit left behind is said again in the last line: "no railway_status call is needed" must not read as "nothing more to do".
    const left = Object.entries(live).filter(([, row]) => row.lockfileNotChanged).map(([name, row]) => `${row.lockfileNotChanged} (${name})`);
    const owed = left.length ? ` Before railway_check: update ${left.join(", ")} ${lockfileWhere(Boolean(reply.where.sandbox))}, or the production image's build will refuse the dependencies as they now are.` : "";
    if (!loaded.length) return { state: "live", how: `Saved; nothing had to reload: ${said.join("; ")}.`, last: "No running service loads what this edit changed, so there is nothing to request and no railway_status call is needed.", live };
    return {
      state: all ? "live" : "unconfirmed",
      how: `Made live with no build: ${said.join("; ")}.`,
      last: all ? `Generation ${reply.lastLive!.generation ?? reply.generation} is live in every service this edit touches: no railway_status call is needed.${owed} Request what you changed now; live is not verified, only railway_check verifies.` : `Not everything is confirmed live: request what you changed and read the answer (railway_logs shows the dev server's own output). A railway_status call would not tell you more.${owed}`,
      live,
    };
  }
  if (reply.timedOut) return { state: "syncing", how: `${describeModes(reply.modes)} It was STILL BEING MADE LIVE when this call's wait ran out.`.trim(), last: "Not live yet when this call returned: railway_run and railway_check wait for it; one railway_status call waits for it too." };
  const builds = Object.entries(reply.modes ?? {}).filter(([, mode]) => mode === "production image").map(([name]) => name);
  if (reply.building || builds.length || (!reply.modes && reply.rebuilds?.length)) return { state: "building", how: describeModes(reply.modes) || (reply.rebuilds?.length ? `Rebuilding ${reply.rebuilds.join(", ")} for it: railway_run and railway_check wait for that build, so verify next.` : "A build is in hand for it: railway_run and railway_check wait for that build, so verify next."), last: "" };
  return { state: "none", how: describeModes(reply.modes) || "No service is built from these files, so nothing is rebuilt.", last: "" };
}

/** What railway_edit and railway_write return: the generation produced and what rebuilds, or exactly why nothing was changed. */
export function describeEdit(reply: EditReply, operations: Operation[], help = ""): string {
  if (!reply.ok && reply.refused?.message) {
    // The refusal's sentence is the daemon's, whole, shown as given (decision long-think-2, 6): the daemon, the hosted tools and
    // this server then say the same words. Added here: only the names of this server's own tools.
    const tools = reply.refused.reason === "stale" ? "Here: railway_read reads the file and gives its hash; railway_edit (or railway_write) sends the change with it." : reply.refused.reason === "no-match" ? "Here: railway_search finds where a text is; railway_read shows the file." : "";
    return [whereLine(reply.where), reply.refused.message, tools].filter(Boolean).join("\n");
  }
  if (!reply.ok) {
    const refused = reply.refused;
    const which = refused ? `operation ${refused.index + 1} of ${operations.length} (${refused.path})` : "an operation";
    const rest = refused && operations.length > 1 ? ` The other ${operations.length - 1} operation${operations.length === 2 ? " was" : "s were"} not applied either: send the whole call again with operation ${refused.index + 1} corrected.` : "";
    // A stale refusal never names the file's hash now (decision copy-settle-2, 6): with it, a refused repeat would land on the third call.
    return [whereLine(reply.where), `NOTHING WAS CHANGED (all or none): ${which} was refused: ${refused ? REFUSED[refused.reason] : "the daemon gave no reason"}${refused?.matches ? ` (${refused.matches} matches)` : ""}.${rest}`, help].filter(Boolean).join("\n");
  }
  // Each changed file with the hash it has NOW: the next edit of it carries that, so a chain of edits needs no read between them.
  const hashNow = (path: string): string => (typeof reply.hashes?.[path] === "string" ? ` (hash ${reply.hashes[path]})` : "");
  const paths = [...new Set(operations.map(operation => (operation.op === "rename" ? `${operation.path} -> ${operation.to}${hashNow(operation.to)}` : operation.op === "delete" ? `${operation.path} (deleted)` : `${operation.path}${hashNow(operation.path)}`)))];
  const building = editOutcome(reply).how;
  // Under a hold the generation is written, not building: the one sentence that says so (the daemon owner's, 2026-12-07).
  if (reply.hold) {
    const seconds = Math.max(1, Math.ceil((Date.parse(reply.hold.until) - Date.now()) / 1000));
    const changed = `Changed ${paths.length} file${paths.length === 1 ? "" : "s"} ${reply.where.sandbox ? "in the sandbox" : "in this directory"}: ${paths.join(", ")}. That is generation ${reply.generation}.`;
    const first = whereLine(reply.where).replace(/; (\d+) is building\)/, "; $1 is written and waits for a hold)");
    const list = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? ""));
    // The daemon says which services the hold does not keep from the public address (`passes`: the dev server takes
    // the change by itself, and a request passes once its reload is seen) and which wait for its end (`waits`).
    if (reply.hold.passes || reply.hold.waits) {
      const passes = reply.hold.passes ?? [];
      const waits = reply.hold.waits ?? [];
      const others = Object.entries(reply.modes ?? {}).filter(([name]) => !passes.includes(name) && !waits.includes(name)).map(([name, mode]) => `${name}: ${mode}.`);
      const held = [
        `Written, not building: the ${reply.hold.by} holds every build, install and restart until it ends (its hold runs ${seconds} s more unless it is renewed).`,
        passes.length ? `${list(passes)} take${passes.length === 1 ? "s" : ""} it in ${passes.length === 1 ? "its" : "their"} dev server, which reloads by itself from the file: the public address answers clients that are not browsers with it once that reload is seen (a second or so), without waiting for the ${reply.hold.by}.` : "",
        waits.length ? `${list(waits)} need${waits.length === 1 ? "s" : ""} an install, a restart or a build for it, which starts when the ${reply.hold.by} ends: until then the public address holds clients that are not browsers for ${waits.length === 1 ? "it" : "them"}.` : "",
        ...others,
        !passes.length && !waits.length && !others.length ? "No running service is made from these files." : "",
        `railway_run and railway_check wait for the ${reply.hold.by} to end.`,
      ];
      return [first, changed, held.filter(Boolean).join(" "), describeAfter(reply.after)].filter(Boolean).join("\n");
    }
    // A daemon that does not say which: one truth all the same. Nothing is being rebuilt under a hold, so the
    // sentence of a build in hand ("Rebuilding <service> for it", "A build is in hand") is not printed before this one.
    const inHand = editOutcome(reply).state === "building" && !reply.modes;
    const made = inHand && reply.rebuilds?.length ? ` ${list(reply.rebuilds)} ${reply.rebuilds.length === 1 ? "is" : "are"} made from what changed.` : "";
    const held = `Written, not building: a dev server reloads by itself from the file, and the public address holds clients that are not browsers until the ${reply.hold.by} ends (its hold runs ${seconds} s more unless it is renewed); a build, if this edit needs one, starts then.`;
    return [first, `${changed}${inHand ? made : ` ${building}`}`, held, describeAfter(reply.after)].filter(Boolean).join("\n");
  }
  return [whereLine(reply.where), `Changed ${paths.length} file${paths.length === 1 ? "" : "s"} ${reply.where.sandbox ? "in the sandbox" : "in this directory"}: ${paths.join(", ")}. That is generation ${reply.generation}. ${building}`, describeAfter(reply.after)].filter(Boolean).join("\n");
}

/** What railway_search returns: each match with its context, so no read has to follow. */
export function describeSearch(reply: { where: Where; matches: Match[]; truncated?: boolean }, pattern: string): string {
  if (reply.matches.length === 0) return [whereLine(reply.where), `No match for ${JSON.stringify(pattern)}.`].join("\n");
  const blocks: string[] = [];
  let file = "";
  for (const match of reply.matches) {
    if (match.path !== file) blocks.push(`--- ${(file = match.path)} ---`);
    const first = match.line - (match.before?.length ?? 0);
    for (const [index, line] of (match.before ?? []).entries()) blocks.push(`${first + index}- ${line}`);
    blocks.push(`${match.line}: ${match.text}`);
    for (const [index, line] of (match.after ?? []).entries()) blocks.push(`${match.line + 1 + index}- ${line}`);
  }
  return [whereLine(reply.where), `${reply.matches.length} match${reply.matches.length === 1 ? "" : "es"} for ${JSON.stringify(pattern)}${reply.truncated ? " (more were cut: narrow the pattern or the globs)" : ""}:`, ...blocks].join("\n");
}

/** What railway_list returns. */
export function describeList(reply: { where: Where; entries: Entry[]; truncated?: boolean }): string {
  const rows = reply.entries.map(entry => (entry.type === "directory" ? `${entry.path}/` : `${entry.path}${entry.size === undefined ? "" : `  ${entry.size}`}`));
  return [whereLine(reply.where), rows.length ? rows.join("\n") : "(nothing there)", reply.truncated ? "(more were cut: list a subdirectory or pass a glob)" : ""].filter(Boolean).join("\n");
}

/**
 * What railway_run returns in the workspace model: where, the generation it ran on, the exit code and the output,
 * the check when one was asked for. A command that was not run says so in its first words.
 */
export function describeRun(reply: RunReply, tail: (output: string) => string = output => output): string {
  const lines = [whereLine(reply.where)];
  if (reply.edit && !reply.edit.ok) return [describeEdit(reply.edit, []), "The command was NOT run."].join("\n");
  // The refusal's own line carries all of it (a reader that keeps one line still has why and what to do): what failed, the first line of why, whole, and the remedy.
  const said = daemonFailure(reply.buildFailed);
  if (reply.buildFailed && said) {
    const what = /'s pre-deploy command failed/.test(said) ? "pre-deploy command" : "dev server";
    const why = /: \S/.test(said) ? "" : whyOf(reply.buildFailed.lines.slice(1));
    return [...lines, `NOT RUN: ${said}${why ? `: ${why}` : ""}. ${reply.notRunning?.said ? `${reply.notRunning.said.trim()} Fix it with railway_edit` : `Generation ${reply.buildFailed.generation} is not running, so ${NOT_ON_IT}: fix it with railway_edit`} (${what === "pre-deploy command" ? "the file it ran, or what it needs" : "the code it could not start on"}) and run this again.`, `This is the ${what} failing, not your command:`, ...reply.buildFailed.lines.slice(1).slice(-14).map(line => `  ${line}`), "Fix it with railway_edit; the next run waits for it."].join("\n");
  }
  if (reply.buildFailed) {
    const why = whyOf(reply.buildFailed.lines);
    return [...lines, `NOT RUN: generation ${reply.buildFailed.generation} failed to build (${reply.buildFailed.service})${why ? `: ${why}` : ""}. ${reply.notRunning?.said ? `${reply.notRunning.said.trim()} Fix` : `There is no running code for it, so ${NOT_ON_IT}: fix`} the code with railway_edit and run this again.`, "This is the build failing, not your command:", ...reply.buildFailed.lines.slice(-14).map(line => `  ${line}`), "Fix it with railway_edit; the next run waits for the new build."].join("\n");
  }
  // No failed generation on record, and still nothing ran: no container of the service is running. The daemon's own sentence says which, and what starts it.
  if (reply.notRunning) return [...lines, `NOT RUN: ${reply.notRunning.service ?? "the service"} is not running. ${(reply.notRunning.said ?? "Nothing was run: none of its containers is running.").trim()}`].join("\n");
  if (reply.unknown) return [...lines, `NOT RUN: "${reply.unknown.name}" was started at ${reply.unknown.startedAt} and its outcome is not known (no session, no recorded result). It may have run in part. Look at what it changed before deciding; it runs again only with rerun="${reply.unknown.name}", and only when the person says so.`].join("\n");
  if (reply.running) return [...lines, `Still running as "${reply.running.name}" (since ${reply.running.since}); this call's time ran out, the command did not stop. Read it later: railway_run name="${reply.running.name}".`, tail(reply.output) || "(no output yet)"].join("\n");
  // The generation is failed and the command ran all the same, against what was running before it: the daemon's sentence first, with the first line of why.
  if (reply.ranBesideFailure) {
    const why = whyOf(daemonFailure(reply.ranBesideFailure) ? (reply.ranBesideFailure.lines ?? []).slice(1) : (reply.ranBesideFailure.lines ?? []));
    lines.push(`${(reply.ranBesideFailure.said ?? `Generation ${reply.ranBesideFailure.generation} failed${reply.ranBesideFailure.service ? ` in ${reply.ranBesideFailure.service}` : ""}: this command ran against what was running before the failed edit.`).trim()}${why ? ` Why it failed: ${why}.` : ""} Fix it with railway_edit; a check is refused until it is.`);
  }
  const head = reply.recorded ? `"${reply.recorded.name}" had already run (at ${reply.recorded.at}); it was not run again. Its recorded result: exit ${reply.exitCode}` : `exit ${reply.exitCode}`;
  lines.push(`${head}, on generation ${reply.ranOn ?? reply.where.applied}${reply.edit?.ok ? (liveSaid(reply.lastLive, reply.ranOn) ? ` (your edit made it; it was made live with no build: ${liveSaid(reply.lastLive, reply.ranOn)})` : ` (your edit made it; the build was waited for)`) : liveSaid(reply.lastLive, reply.ranOn) ? ` (made live with no build: ${liveSaid(reply.lastLive, reply.ranOn)})` : ""}.${reply.changedTo ? ` The command changed files: the workspace is now at generation ${reply.changedTo}.` : ""}`);
  lines.push(tail(reply.output) || "(no output)");
  if (reply.edit?.ok && reply.edit.after?.length) lines.push(describeAfter(reply.edit.after));
  // Counted by the sandbox's router, when its daemon reports it: a 5xx on the live generation is said with the result.
  // A route last seen failing before the last passing check is history: said last, never as a failure.
  const failing = (reply.seen?.errors ?? []).filter(entry => entry.status >= 500 && !entry.beforeLastPass);
  if (reply.seen && failing.length) lines.push(`REQUESTS FAILED on generation ${reply.seen.generation}, by the sandbox's own router's count: ${failing.slice(0, 8).map(entry => `${entry.method ?? "GET"} ${entry.service ? `${entry.service} ` : ""}${entry.path} answered ${entry.status} (${entry.count} time${entry.count === 1 ? "" : "s"})`).join("; ")}. Look before you report.`);
  if (reply.check && promotionFailure(reply.promotion, reply.check)) return [...lines, promotionFailure(reply.promotion, reply.check)!].join("\n");
  if (reply.check && describePromotion(reply.promotion)) lines.push(describePromotion(reply.promotion));
  if (reply.check) {
    lines.push(reply.check.failed ? `Check: ${reply.check.failed} of ${reply.check.passed + reply.check.failed} FAILED.` : `Check: all ${reply.check.passed} passed, on the same generation.`);
    for (const failure of reply.check.failures ?? []) lines.push(failureLine(failure));
  }
  if (seenSaid(reply.seen).before) lines.push(seenSaid(reply.seen).before);
  return lines.join("\n");
}

// ---- after keep-one, and ship ------------------------------------------------------------------------------------

/**
 * What rlocal said of each destroyed fork's work when it destroyed it (`rlocal sandbox destroy --keep`, which exports
 * before it destroys on the workspace path): in the repository, or not, per fork. A fork rlocal said nothing about gets
 * no branch here, so nothing is claimed for it. The branch is where the exporter puts it: `rlocal-<id8>/<branch>`,
 * the branch being the sandbox's name. Pure.
 */
export function exportsSaid(output: string, forks: Array<{ id: string; label: string; name?: string | null }>): Array<{ label: string; branch?: string; exported?: boolean }> {
  const plain = output.replace(/\u001b\[[0-9;]*m/g, "");
  return forks.map(fork => {
    const who = fork.name ?? fork.id.slice(0, 8);
    const line = plain.split("\n").find(candidate => candidate.includes(`work of sandbox ${who} `));
    if (!line) return { label: fork.label };
    return { label: fork.label, branch: `rlocal-${fork.id.slice(0, 8)}/${fork.name ?? `rlocal-${fork.id.slice(0, 8)}`}`, exported: line.includes("is in this repository") && !line.includes("could NOT") };
  });
}

/**
 * Where the work of sandboxes that were just deleted is, in the words of railway_down's result: each one's branch in
 * the person's repository when the client said it was exported, and plainly when it did not. Empty when nothing was
 * said of any of them (a sandbox made before the workspace path holds no repository). Pure.
 */
/** Where the exporter puts the uncommitted work of a branch `rlocal-<id8>/<name>`: `refs/rlocal/<id8>/wip/<name>` (src/export.ts). Pure. */
export const wipRef = (branch: string): string => branch.replace(/^rlocal-([0-9a-f]{8})\//, "refs/rlocal/$1/wip/");

export function describeLeft(said: Array<{ label: string; branch?: string; exported?: boolean }>): string {
  const known = said.filter(each => each.branch);
  if (!known.length) return "";
  const safe = known.filter(each => each.exported);
  const not = known.filter(each => !each.exported);
  const which = (each: { label: string; branch?: string }) => (each.label === "base" ? each.branch! : `${each.branch} (fork ${each.label})`);
  return [
    safe.length ? `The work is in your repository as ${safe.length === 1 ? "the branch" : "branches"} ${safe.map(which).join(", ")}: remote-tracking branches, exported before the delete (git log ${safe[0]!.branch}). A branch holds the COMMITS made there; what was changed and NOT committed is not on it: it is one snapshot commit beside it, ${safe.map(each => wipRef(each.branch!)).join(", ")} (git diff ${safe[0]!.branch} ${wipRef(safe[0]!.branch!)} shows it; there is no such ref when nothing was uncommitted). Nothing was merged into your own branches or files.` : "",
    not.length ? `NOT everything of ${not.map(which).join(", ")} could be verified as exported before the delete: what is in your repository under ${not.length === 1 ? "that name" : "those names"} may be older than the sandbox was.` : "",
  ].filter(Boolean).join(" ");
}

/**
 * Which of resume's three cases a bring-up took, read from the client's own line in the job's log ("resuming …"): it
 * is the client that chose, and its sentence says what came back and what did not. Empty when the start was not a
 * resume. Pure.
 */
export function resumeSaid(log: string): string {
  const line = log.replace(/\u001b\[[0-9;]*m/g, "").split("\n").find(candidate => /^\S* ?resuming /.test(candidate.trim()));
  if (!line) return "";
  const said = line.trim().replace(/^\S+ resuming /, "");
  const which = /it is still running/.test(said) ? "it was still running (case 1 of 3): this checkout now points at the same sandbox" : /from its (capture|save) of/.test(said) ? "from the disk the platform held (case 2 of 3): a new sandbox on that disk" : /from what it exported into this repository/.test(said) ? "from the branch it had exported into this repository (case 3 of 3): a new sandbox seeded from it" : "";
  if (!which) return "";
  return `This sandbox was RESUMED, ${which}. The client's own words: resuming ${said}`;
}

/**
 * The result of railway_down keep=<fork> in the workspace model (6.6): home moves, the address changes, the base stays
 * and how to remove it. What is not known is not said: a fork with no branch (the old fork machinery keeps no
 * repository in a sandbox) gets no line about branches, and says so.
 *
 * Asked from INSIDE a home (door A: the agent's host runs in the base), "home" names one sandbox only, the one the
 * agent runs in, and a keep does not move it: the kept fork is where the work continues and the sandbox to come back
 * to, never "home", and one sentence says the agent is still running in the base. (Seen: the agent inside told the
 * person the kept fork "is now the home sandbox" while it went on living in the base.) Pure.
 */
export function describeKeep(kept: { fork: string; branch?: string; preview?: string; ran?: string }, base: { name: string; preview?: string; idleMinutes: number; remove?: string }, others: Array<{ label: string; branch?: string; exported?: boolean; changedSinceExport?: string[] }>, inside: boolean): string {
  const branches = others.filter(other => other.branch);
  const unsafe = others.filter(other => other.branch && (!other.exported || other.changedSinceExport?.length));
  const missing = branches.filter(other => other.exported === false);
  return [
    inside
      ? `Kept ${kept.fork}${kept.ran ? ` (it ran ${kept.ran})` : ""}. ${kept.fork} is where the work continues: its code and its data, and this checkout's sandbox to come back to. You are still running in ${base.name}: that did not move, and your own file tools and shell still act there.`
      : `Kept ${kept.fork}${kept.ran ? ` (it ran ${kept.ran})` : ""}. Home is now ${kept.fork}: its code and its data. Every call that names no fork acts there from now on (fork="base" reaches the base).`,
    kept.preview ? `The preview is now ${kept.preview}.${base.preview ? ` The address you had open, ${base.preview}, is the base and still shows the base.` : ""}` : "",
    others.length ? `${others.length} other fork${others.length === 1 ? "" : "s"} deleted (${others.map(other => other.label).join(", ")}).${branches.length !== others.length ? " Their code was not exported as branches: these forks were made the old way and hold no repository of their own." : missing.length === 0 ? ` Their work is in your repository as branches: ${branches.map(other => other.branch).join(", ")}.` : `${missing.length < branches.length ? ` In your repository as branches: ${branches.filter(other => other.exported !== false).map(other => other.branch).join(", ")}.` : ""} NOT in your repository: the work of ${missing.map(other => other.label).join(", ")} could not be exported before the delete.`}` : "",
    unsafe.length ? `Not everything in ${unsafe.map(other => other.label).join(", ")} could be verified as exported${unsafe.some(other => other.changedSinceExport?.length) ? ` (changed after the last export: ${unsafe.flatMap(other => other.changedSinceExport ?? []).slice(0, 6).join(", ")})` : ""}: those were destroyed without discard, so the platform captured their disks first.` : "",
    kept.branch ? `Branch ${kept.branch} is in your repository.` : "",
    `The base (${base.name}) was not destroyed. Untouched, it removes itself when idle (this server asks for ${base.idleMinutes} idle minutes when it creates one). ${base.remove ? `${base.remove} removes it now.` : `It cannot be removed on its own yet: railway_down destroy=true would delete ${kept.fork} with it.`}`,
    `${kept.fork}'s data lasts as long as it runs: an idle-out discards the volumes. To keep the data, railway_save ${kept.branch ? "data=true" : `fork="${kept.fork}"`}.`,
    inside ? `To carry on in ${kept.fork} from here, name it on each call (fork="${kept.fork}": each file operation is a relayed call), or the person can continue from their machine, where calls that name no fork now act in ${kept.fork}. Opening ${kept.fork} as its own environment is not offered yet. When you tell the person, say the work continues in ${kept.fork}; do not call it the home sandbox, which is ${base.name}, where you run.` : "",
  ].filter(Boolean).join("\n");
}

export interface ShipPrediction {
  /** The commit the last green check recorded, and its tree. */
  verified: { commit: string; tree: string; base: string };
  /** The target branch's head now. */
  target: { branch: string; head: string };
  /** The tree a merge would produce, or undefined when it would conflict. */
  mergedTree?: string;
  /** Paths that differ between the predicted tree and the verified tree. */
  differs?: string[];
}

/** May the merge go ahead? Only when the tree it would produce is the tree that was verified. Pure. */
export function mayMerge(prediction: ShipPrediction): { ok: boolean; why: string } {
  if (prediction.mergedTree === undefined) return { ok: false, why: `the merge would conflict: ${prediction.target.branch} moved from ${prediction.verified.base.slice(0, 8)} to ${prediction.target.head.slice(0, 8)} in the same lines` };
  if (prediction.mergedTree !== prediction.verified.tree) return { ok: false, why: `the merged tree would not be the verified tree: ${prediction.target.branch} moved from ${prediction.verified.base.slice(0, 8)} to ${prediction.target.head.slice(0, 8)}${prediction.differs?.length ? `, and these paths differ: ${prediction.differs.slice(0, 8).join(", ")}` : ""}` };
  return { ok: true, why: "the merged tree equals the verified tree" };
}

/** railway_ship's one statement (6.5). Pure. */
export function describeShip(input: { pushed?: { commit: string; branch: string; remote: string }; pr?: string; prediction?: ShipPrediction; merged?: "merged" | "squashed"; confirmed?: boolean; askedMerge: boolean }): string {
  const lines: string[] = [];
  if (input.pushed) lines.push(`Pushed ${input.pushed.commit.slice(0, 12)} to ${input.pushed.branch} on ${input.pushed.remote}: this is the verified commit. Your own branch, index and uncommitted changes were not touched.`);
  if (input.pr) lines.push(`Pull request: ${input.pr}`);
  if (input.askedMerge && input.prediction) {
    const verdict = mayMerge(input.prediction);
    if (!verdict.ok) lines.push(`NOT MERGED: ${verdict.why}. Nothing merges on a tree that was not verified. No tool brings ${input.prediction.target.branch} into a running sandbox. To ship: merge ${input.prediction.target.branch} into the work in your checkout on this machine and commit, start a sandbox from that checkout, railway_check, then railway_ship. Or leave the merge to the pull request${input.pr ? " above" : " (pr=true opens one for the branch that was pushed)"}: what it merges is then checked by the hosting site, not by railway_check.`);
    else if (input.confirmed === false) lines.push("NOT MERGED: the merge needs the person's confirmation on their machine, and it could not be asked for here. The pull request above is the way to merge it.");
    else if (input.merged) lines.push(input.merged === "squashed" ? "Merged, squashed: a different commit, the same tree as was verified." : "Merged: the merged tree equals the verified tree.");
  }
  return lines.join("\n") || "Nothing was shipped.";
}

// ---- the tools ---------------------------------------------------------------------------------------------------

/** What railway_run gains in the workspace model. */
/** What the hash on an edit is, in the words of the hosted tools (one contract in both homes). */
export const HASH_PARAM = "REQUIRED: the file's hash as you last saw it, from railway_read or from the result of your last edit of it. The edit is refused if the file is not that";
export const HASH_RULE = "Every edit REQUIRES hash: the file's hash as you last saw it, which railway_read returns and which the result of each edit returns for the file as it left it (so a chain of edits needs no read between them). The edit is refused, never merged, if the file is not that, so an edit sent twice cannot apply twice. All operations of a call apply or none does.";
/** One edit, as railway_edit, railway_run and a sweep's candidate take it. */
export const EDIT_ITEM = { type: "object", properties: { path: { type: "string" }, old: { type: "string", description: "The exact text to replace, whitespace included." }, new: { type: "string" }, hash: { type: "string", description: HASH_PARAM }, all: { type: "boolean", description: "Replace every occurrence." }, delete: { type: "boolean", description: "Delete the file." }, rename_to: { type: "string", description: "Rename the file to this path." } }, required: ["path", "hash"] } as const;

export const RUN_PROPERTIES = {
  where: { type: "string", description: 'Where the command runs. "workspace": in the sandbox itself, in the project\'s repository (tests, git, a script). A service name (e.g. "api", "db"): inside that service\'s container. Default: service when given, else "workspace". To request a route, a service\'s image often has no curl: a curl, wget or node fetch to localhost that does not get there from a service is made again for you from the sandbox itself, at the service\'s in-VM address, and the result gives that command.' },
  edits: { type: "array", description: "Edits to apply first, exactly as in railway_edit (each with path, old, new and hash: the file's hash as you last saw it), in the same call: the command runs on the code they produce, after its build. If an edit is refused, nothing is run.", items: EDIT_ITEM },
  check: { type: "boolean", description: "Also run the wiring check on the same generation and return its result." },
  once: { type: "string", description: 'For a command that must not run twice (a migration): a name for it. A second call with the same name returns the first run\'s result, or reattaches to it; it never runs it again.' },
  rerun: { type: "string", description: "Run a once-command again by its name. Only when the person says so." },
  name: { type: "string", description: "Read a command that was still running when its call returned, by the name that result gave." },
  dev: { type: "string", description: 'Instead of running a command: set how `service` takes an edit. A dev command (e.g. "bun --hot src/index.ts") runs it as a dev server that reloads on an edit; "image" makes it run its image as built; "auto" returns to what was found. railway_status says each service\'s mode. No file is written for this.' },
} as const;

/** Where a tool call is aimed, as a key for what this server remembers about that workspace. */
export const targetKey = (input: { sandbox?: unknown; fork?: unknown }): string => `${text(input.sandbox) || "home"}/${text(input.fork) || "base"}`;

/**
 * A service that runs the image its environment deployed, not the code in the workspace (a project read from a linked
 * Railway environment: every service does, until it is named in `tree`), with what is known of where its code is.
 * `directory` and `how` are the core's own answer (src/link.ts `mapTrees`); `candidates` when more than one directory
 * could be it and none is assumed.
 */
export interface ImageRun {
  service: string;
  image?: string;
  directory?: string;
  how?: "flag" | "link" | "environment" | "inferred";
  candidates?: string[];
}

const HOW_SURE: Record<NonNullable<ImageRun["how"]>, string> = {
  flag: "as you gave it",
  link: "as given before and kept in this directory's link",
  environment: "the environment's own root directory for it: sure",
  inferred: "the only directory of that name with a project file: a guess by name, not a fact",
};
const shortImage = (image: string | undefined): string => (image ? ` (${image.length > 48 ? `${image.slice(0, 45)}...` : image})` : "");
const within = (path: string, directory: string): boolean => directory === "." || path === directory || path.startsWith(`${directory}/`);

/** The exact next call that makes a service run the workspace's code: railway_up's own argument, with the slice that runs now. Pure. */
export function treeCall(service: string, directory: string, at: { target: "local" | "sandbox"; only?: string[] }): string {
  return `railway_up target="${at.target}"${at.only?.length ? ` only=${JSON.stringify(at.only)}` : ""} tree=${JSON.stringify({ [service]: directory })}`;
}

/** railway_up's and railway_status's lines: per service that runs a deployed image and has (or may have) code here. Pure. */
export function describeImageRuns(runs: ImageRun[], at: { target: "local" | "sandbox"; only?: string[] }): string {
  return runs
    .map(run => {
      const head = `${run.service} runs the DEPLOYED IMAGE${shortImage(run.image)}, not the code in ${at.target === "sandbox" ? "the sandbox's workspace" : "this directory"}`;
      if (run.directory) return `${head}: your edits to ${run.directory === "." ? "the project" : run.directory} will NOT run until ${treeCall(run.service, run.directory, at)} builds ${run.service} from there (${run.directory === "." ? "the project's root" : run.directory} is taken for its code: ${HOW_SURE[run.how ?? "inferred"]}; tree={"${run.service}": "<directory>"} names another).`;
      if (run.candidates?.length) return `${head}: edits to its code will NOT run. More than one directory could be its code (${run.candidates.join(", ")}), so none is assumed: to run your edits, say which, e.g. ${treeCall(run.service, run.candidates[0]!, at)}.`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * After an edit: the files it changed that lie in the code of a service running a deployed image. The edit is saved
 * and is NOT what runs; the line says so, how sure the mapping is, and the exact call that makes it run. Where two
 * directories could be the service's code and the edit is in one of them, it stops short of choosing. Pure.
 */
export function imageRunNote(paths: string[], runs: ImageRun[], at: { target: "local" | "sandbox"; only?: string[] }): string {
  const lines: string[] = [];
  for (const run of runs) {
    if (run.directory) {
      const hit = paths.filter(path => within(path, run.directory!));
      if (hit.length) lines.push(`THIS EDIT IS SAVED BUT DOES NOT RUN: ${hit.slice(0, 4).join(", ")}${hit.length > 4 ? ` and ${hit.length - 4} more` : ""} ${hit.length === 1 ? "is" : "are"} under ${run.directory === "." ? "the project's root" : run.directory}, taken for the code of ${run.service} (${HOW_SURE[run.how ?? "inferred"]}), and ${run.service} runs the DEPLOYED IMAGE${shortImage(run.image)}, not this code. Checking it now checks the old code. To run the edit: ${treeCall(run.service, run.directory, at)} (it builds ${run.service} from ${run.directory === "." ? "the project's root" : run.directory}); then railway_check.`);
      continue;
    }
    const maybe = (run.candidates ?? []).filter(candidate => paths.some(path => within(path, candidate)));
    if (maybe.length) lines.push(`THIS EDIT MAY NOT RUN: ${run.service} runs the DEPLOYED IMAGE${shortImage(run.image)}, and more than one directory could be its code (${run.candidates!.join(", ")}); your edit is in ${maybe.join(", ")}. Nothing is assumed. If that is ${run.service}'s code, make it run with ${treeCall(run.service, maybe[0]!, at)}; then railway_check.`);
  }
  return lines.join("\n");
}

/**
 * Said when the daemon of the local workspace does not answer (no record of one in the project's state directory, or
 * nothing listening on the socket its record names; waited for). It must not read as "nothing runs": the services
 * are Docker's and outlive the daemon (seen in story S8: railway_status said READY, from Docker, between two of these),
 * and an agent told only "railway_up starts it" rightly would not restart a healthy slice to answer a question.
 */
/** What a daemon's reply says of its lock, in the client's own form ("its lock is preparing (step 2: …)"; src/apply-client.ts `lockLine`). Undefined when it is open or says none. Pure. */
export function lockWords(reply: unknown): string | undefined {
  const seen = (reply ?? {}) as { lock?: unknown; step?: { n?: number; what?: string; reason?: string } | null };
  if (typeof seen.lock !== "string" || !seen.lock || seen.lock === "open") return undefined;
  const step = seen.step && typeof seen.step.what === "string" ? ` (${seen.step.n ? `step ${seen.step.n}: ` : ""}${seen.step.what}${seen.step.reason ? `: ${seen.step.reason}` : ""})` : "";
  return `its lock is ${seen.lock}${step}`;
}

/**
 * A daemon that ANSWERS and does not serve: never said as "not answering". Who, that it answers, what its lock is and
 * why, that nothing was done, and what lifts it. Undefined when the reply carries no lock (the caller's own words
 * stand). Pure.
 */
export function lockedWords(who: string, route: string, reply: unknown): string | undefined {
  const line = lockWords(reply);
  if (!line) return undefined;
  const lock = (reply as { lock: string }).lock;
  const lifted =
    lock === "preparing"
      ? "It is being made ready and opens by itself when that ends: call again shortly (railway_status says when it is open)."
      : lock === "failed"
        ? "A sandbox that failed to become ready is not used: it can only be destroyed, and another started."
        : lock === "sealing" || lock === "sealed"
          ? "It is sealed for a fork or a save, and whoever sealed it lifts it when that ends: call again shortly."
          : lock === "closing"
            ? "It is being destroyed: closing is final."
            : "It is lifted by whoever set it.";
  return `The workspace daemon ${who} answers, but ${line}: it did not serve ${route}, and nothing was read, changed or run. ${lifted}`;
}

/**
 * A result about the sandbox the asking agent runs IN, with every sentence that sends it to the workspace tools for
 * its own code said for where it is: it edits here with its own file tools and shell (door A, from inside: one status
 * said both). Sentences about ANOTHER sandbox or a fork (fork=, sandbox=) are right as they are and are not touched. Pure.
 */
export function forInsideHome(text: string): string {
  return text
    .replace("Fix it with railway_edit; the next run waits for the new build.", "Fix it with your own file tools; the next run waits for the new build.")
    .replace("The sandbox is the workspace: the code is in it, and is read and edited there with the workspace tools.", "You are inside it: the code is here, and is read and edited with your own file tools and shell.")
    .replace(" After that the sandbox is the workspace: edit the code in the sandbox with the workspace tools.", "");
}

/**
 * The core's refusal when a slice of the same name already runs on this machine from ANOTHER directory (src/load.ts),
 * said for the directory that asked: nothing of it runs, the other slice is somebody's and is left alone, and how to
 * run this one beside it. Never advice to stop the other (story S5: a first railway_status in an unrelated checkout
 * told the agent to stop a slice that was real and not its own). Any other message is returned as it is. Pure.
 */
export function otherCopyWords(message: string): string {
  const found = /A copy of "([^"]+)" from (.+?) is already running as "([^"]+)"/.exec(message);
  if (!found) return message;
  const [, name, root, slug] = found;
  return [
    `Nothing of this directory runs on this machine. A slice named "${name}" does run here, started from another directory (${root}, as "${slug}"): it is not this directory's, so nothing is said about its state here, and it is left alone (do not stop it).`,
    `Because it holds the name, this directory cannot be started or looked at on this machine under that name: pass instance="<a short name>" to railway_up and to every later call (railway_status, railway_run, railway_down) to run this one beside it. A sandbox is separate and needs no instance (target="sandbox").`,
  ].join("\n");
}

/**
 * When the start itself has ended well but not every service is up: which are not, and why, one by one. Empty when
 * the start is still running, did not succeed, or everything wanted is up. Pure.
 */
export function notReadyWords(job: string | undefined, nodes: Array<{ name: string; state: string; detail: string; off: boolean }>, waited?: { seconds: number; limit: boolean }): string {
  if (job !== "succeeded") return "";
  const up = ["healthy", "running", "scheduled", "completed"];
  const wanted = nodes.filter(node => !node.off);
  const not = wanted.filter(node => !up.includes(node.state));
  if (!not.length) return "";
  const starting = not.some(node => node.state === "starting" || node.state === "building");
  return [
    `The start itself finished (job succeeded), but ${not.length} of ${wanted.length} service${wanted.length === 1 ? "" : "s"} ${not.length === 1 ? "is" : "are"} NOT READY: ${not.map(node => `${node.name} is ${node.state}${node.detail ? ` (${node.detail})` : ""}`).join("; ")}.`,
    waited?.limit ? `Waited ${waited.seconds} s, the whole of the wait asked for, and that did not change.` : "",
    starting ? `A service that is "starting" after the start ended is a container inside its health check's start period (it was started or restarted and has not passed its ready probe yet). Call railway_status again: it waits until that changes or its limit; railway_logs service="<name>" shows what it is doing.` : `railway_logs service="<name>" shows why.`,
  ].filter(Boolean).join(" ");
}

export const NO_LOCAL_DAEMON =
  "The workspace daemon for this directory is not answering (waited 15 s): it has stopped, or was replaced and the new one is not up. That is the daemon only: the SERVICES may all still be running (railway_status says; it reads Docker, not the daemon), but this tool works through the daemon and did nothing. To get it back, call railway_up with the same arguments as before: it starts the daemon and applies the slice as it is, and a service whose inputs have not changed is left running, not restarted. Then make this call again.";

/** A refusal as a result carries it: never with the file's hash now, in words or in data (only a read gives a hash). */
const quiet = ({ currentHash: _hash, ...rest }: NonNullable<EditReply["refused"]>): Omit<NonNullable<EditReply["refused"]>, "currentHash"> => rest;

/** `last`: a line that must end the result, after every note the server adds (an edit's word on whether a status call is needed). */
export type ToolText = { text: string; structured: Record<string, unknown>; isError?: boolean; last?: string };

/**
 * The five file tools, each one request on the channel and one reply. `seen` is this server's memory of file
 * hashes; a read or an edit updates it from the reply.
 */
export async function fileTool(name: string, input: Record<string, unknown>, channel: Channel, seen: Seen): Promise<ToolText> {
  const key = targetKey(input);
  if (name === "railway_read") {
    const reply = (await channel.request("/read", readRequest(input))) as { where: Where; files: FileRead[] };
    for (const file of reply.files) seen.note(key, file.path, file.error === "missing" ? null : file.hash);
    return { text: describeRead(reply), structured: { where: reply.where, files: reply.files.map(({ content, ...rest }) => ({ ...rest, ...(content === undefined ? {} : { bytes: Buffer.byteLength(content) }) })) } };
  }
  if (name === "railway_search") {
    const pattern = text(input.pattern);
    if (!pattern) throw new Error("pattern is required: the regular expression to search for.");
    const reply = (await channel.request("/search", { pattern, ...(Array.isArray(input.globs) ? { globs: input.globs } : {}), context: Math.max(0, Math.min(10, typeof input.context === "number" ? Math.round(input.context) : 2)), max: Math.max(1, Math.min(500, typeof input.max === "number" ? Math.round(input.max) : 100)) })) as { where: Where; matches: Match[]; truncated?: boolean };
    return { text: describeSearch(reply, pattern), structured: { where: reply.where, matches: reply.matches.length, files: [...new Set(reply.matches.map(match => match.path))], ...(reply.truncated ? { truncated: true } : {}) } };
  }
  if (name === "railway_list") {
    const reply = (await channel.request("/list", { ...(text(input.glob) ? { glob: text(input.glob) } : { path: text(input.path) || "." }) })) as { where: Where; entries: Entry[]; truncated?: boolean };
    return { text: describeList(reply), structured: { where: reply.where, entries: reply.entries.length, ...(reply.truncated ? { truncated: true } : {}) } };
  }
  if (name === "railway_edit" || name === "railway_write") {
    const operations = editOperations(name === "railway_write" ? { path: input.path, content: input.content, hash: input.hash, files: input.files } : { path: input.path, old: input.old, new: input.new, all: input.all, hash: input.hash, edits: input.edits });
    const settled = await settleEdit(operations, channel, async sent => {
      // wait: the daemon answers for this edit's own generation (made live and confirmed, or its dev server's failure) in the one
      // reply, within its own bound (30 s by default); an edit that starts a build is answered at once.
      const answer = (await channel.request("/edit", { operations: sent, wait: true }, { timeoutMs: 45_000 })) as EditReply;
      return { edit: answer, whole: answer };
    });
    const reply = settled.whole;
    noteEdit(seen, key, reply);
    const outcome = reply.ok ? editOutcome(reply) : undefined;
    return { text: [describeEdit(reply, settled.operations, settled.help), ...(reply.ok ? settled.notes : [])].filter(Boolean).join("\n"), ...(outcome?.last ? { last: outcome.last } : {}), structured: { where: reply.where, ok: reply.ok, ...(reply.generation === undefined ? {} : { generation: reply.generation }), ...(reply.rebuilds ? { rebuilds: reply.rebuilds } : {}), ...(reply.modes ? { modes: reply.modes } : {}), ...(outcome && outcome.state !== "none" ? { edit: outcome.state } : {}), ...(outcome?.live ? { live: outcome.live } : {}), ...(reply.ok && reply.lastLive ? { lastLive: reply.lastLive } : {}), ...(reply.ok && reply.buildFailed ? { buildFailed: reply.buildFailed } : {}), ...(reply.refused ? { refused: quiet(reply.refused) } : {}) }, ...(reply.ok ? {} : { isError: true }) };
  }
  throw new Error(`Not a workspace file tool: ${name}`);
}

/**
 * Sends an edit and, when a replacement is refused only because of its whitespace (`whitespaceMatch`), sends it
 * again against the file's own text, carrying the hash of the file as it was just read: still compare-and-replace,
 * still all or none, still one place only. Each such correction is said in the result. `send` is the request that
 * carries the operations (an `/edit`, or a `/run` with its edit); it returns the edit's reply and its own.
 */
export async function settleEdit<T>(operations: Operation[], channel: Channel, send: (operations: Operation[]) => Promise<{ edit: EditReply | undefined; whole: T }>): Promise<{ whole: T; edit: EditReply | undefined; operations: Operation[]; notes: string[]; help: string }> {
  const notes: string[] = [];
  let current = operations;
  for (let round = 0; ; round += 1) {
    const { edit, whole } = await send(current);
    const refused = edit?.refused;
    const operation = refused ? current[refused.index] : undefined;
    if (!edit || edit.ok || !refused || (refused.reason !== "no-match" && refused.reason !== "many-matches")) return { whole, edit, operations: current, notes, help: "" };
    let file: FileRead | undefined;
    try {
      file = ((await channel.request("/read", { files: [{ path: refused.path }] })) as { files: FileRead[] }).files[0];
    } catch {
      return { whole, edit, operations: current, notes, help: "" };
    }
    const fixed = refused.reason === "no-match" && operation?.op === "replace" && !operation.all && file?.content !== undefined && round < 8 ? whitespaceMatch(file.content, operation.old, operation.new) : undefined;
    // The corrected edit is sent with the hash the CALLER passed, not the one of the file as just read: if the file is no longer that, it is refused as stale.
    if (!fixed || !operation?.hash) return { whole, edit, operations: current, notes, help: refusalHelp(refused, operation, file?.content) };
    notes.push(`Operation ${refused.index + 1} (${refused.path}): old matched lines ${fixed.from}${fixed.to > fixed.from ? `-${fixed.to}` : ""} once whitespace was set aside, in that one place only (${fixed.how}). It was applied to the file's own text there.`);
    current = current.map((entry, index) => (index === refused.index ? { op: "replace", path: entry.path, old: fixed.old, new: fixed.new, hash: operation.hash! } : entry));
  }
}

function noteEdit(seen: Seen, key: string, reply: EditReply): void {
  for (const [path, hash] of Object.entries(reply.hashes ?? {})) seen.note(key, path, hash);
  // A stale refusal tells the current hash: it is NOT taken as seen. The agent must read the file to edit it.
}

/** railway_run in the workspace model: one request (the edits, the barrier, the command and the check all happen behind it). */
export async function runTool(input: Record<string, unknown>, channel: Channel, seen: Seen, tail?: (output: string) => string, addresses: () => InsideAddress[] = () => []): Promise<ToolText> {
  const key = targetKey(input);
  // dev: not a run. One request sets how a service takes an edit, and the daemon's answer is said whole.
  if (typeof input.dev === "string") {
    const of = text(input.service).trim();
    if (!of) throw new Error('dev needs service: the service whose dev command it is (railway_run service="api" dev="<command>").');
    if (text(input.command).trim()) throw new Error("Give dev or command, not both: dev sets how the service takes an edit; a command is run. Nothing was done.");
    const asked = devRequest(of, input.dev);
    const reply = (await channel.request("/dev", asked, { timeoutMs: 120_000 }).catch(error => {
      throw new Error(devRefusal(error instanceof Error ? error.message : String(error)));
    })) as Record<string, unknown>;
    const dev = devOf(reply);
    return { text: describeDevSet(of, asked, reply), structured: { ok: reply.ok !== false, service: of, ...(typeof reply.fellBack === "string" ? { fellBack: reply.fellBack } : {}), ...(dev.modes ? { modes: dev.modes } : {}), ...(dev.lastLive ? { lastLive: dev.lastLive } : {}) }, ...(reply.ok === false ? { isError: true } : {}) };
  }
  const named = text(input.name).trim();
  const command = text(input.command).trim();
  if (!command && !named && !text(input.rerun).trim()) throw new Error("command is required: the shell command to run.");
  const service = text(input.service).trim();
  const where = text(input.where).trim() || service || "workspace";
  const operations = Array.isArray(input.edits) && input.edits.length ? editOperations({ edits: input.edits }) : undefined;
  const seconds = Math.max(1, Math.min(600, typeof input.timeout_seconds === "number" ? Math.round(input.timeout_seconds) : 120));
  const ask = (sent: Operation[] | undefined): Promise<RunReply> => channel.request(
    "/run",
    { ...(command ? { command } : {}), in: where === "workspace" ? { workspace: true } : { service: where }, ...(sent ? { edit: { operations: sent } } : {}), ...(input.check === true ? { check: true } : {}), ...(text(input.once).trim() ? { once: text(input.once).trim() } : {}), ...(text(input.rerun).trim() ? { rerun: text(input.rerun).trim() } : {}), ...(named ? { name: named } : {}), timeoutSec: seconds },
    { timeoutMs: (seconds + 30) * 1000 },
  ) as Promise<RunReply>;
  // A refused edit runs nothing, so sending it again corrected (whitespace only, one place) runs the command once.
  const settled = operations ? await settleEdit(operations, channel, async sent => { const answer = await ask(sent); return { edit: answer.edit, whole: answer }; }) : undefined;
  const reply = settled?.whole ?? (await ask(undefined));
  if (reply.edit) noteEdit(seen, key, reply.edit);
  const notRun = Boolean((reply.edit && !reply.edit.ok) || reply.buildFailed || reply.notRunning || reply.unknown);
  const refusedEdit = reply.edit && !reply.edit.ok;
  // A request to the service's own loopback, made in its container, that did not get there (its image has no curl, or
  // nothing answers on that port there): the same request is made from the sandbox itself, at the service's in-VM
  // address, and the result says so with the command. One that cannot be repeated as it stands is given, not run.
  const asked = where !== "workspace" && !notRun && !reply.running && reply.exitCode !== undefined && REQUEST_DID_NOT_ARRIVE.test(reply.output) ? localRequestOf(command) : undefined;
  // Only then is the project read for the service's address; a service the router does not route to has none, and nothing is added.
  const address = asked ? addresses().find(each => each.service === where)?.url : undefined;
  const local = address ? asked : undefined;
  const instead = local ? requestFromWorkspace(command, address!) : undefined;
  let again: RunReply | undefined;
  if (local?.plain && instead) again = (await channel.request("/run", { command: instead, in: { workspace: true }, timeoutSec: seconds }, { timeoutMs: (seconds + 30) * 1000 }).catch(() => undefined)) as RunReply | undefined;
  const naming = `railway_run where="workspace" command=${JSON.stringify(instead ?? `curl -s -i "${(address ?? "").replace(/\/+$/, "")}/<path>"`)}`;
  const requestSaid = !local
    ? []
    : again && again.exitCode !== undefined
      ? [`THAT REQUEST WAS MADE INSIDE ${where}'s CONTAINER AND DID NOT GET THERE (its image may have no curl, and nothing may answer on that port inside it). The same request was made from the sandbox itself, where curl is, at ${where}'s in-VM address (${address}). To ask again: ${naming}`, `exit ${again.exitCode}.`, (tail ?? (output => output))(again.output) || "(no output)"]
      : [`THAT REQUEST WAS MADE INSIDE ${where}'s CONTAINER AND DID NOT GET THERE (its image may have no curl, and nothing may answer on that port inside it). Make it from the sandbox itself, where curl is, at ${where}'s in-VM address (${address}): ${naming}${local.plain ? "" : " (add the method, headers and body your request had: -X, -H, -d)"}`];
  return {
    text: refusedEdit ? [describeEdit(reply.edit!, settled?.operations ?? [], settled?.help ?? ""), "The command was NOT run."].join("\n") : [describeRun(reply, tail), ...requestSaid, ...(settled?.notes ?? [])].join("\n"),
    structured: {
      ...(reply.ranBesideFailure ? { ranBesideFailure: { generation: reply.ranBesideFailure.generation, ...(reply.ranBesideFailure.service ? { service: reply.ranBesideFailure.service } : {}) } } : {}),
      ...(reply.notRunning?.service ? { notRunning: reply.notRunning.service } : {}),
      ...(local ? { requestInstead: { where: "workspace", command: instead ?? null, address, ...(again && again.exitCode !== undefined ? { exitCode: again.exitCode } : {}) } } : {}), where: reply.where, ...(reply.exitCode === undefined ? {} : { exitCode: reply.exitCode }), ...(reply.ranOn === undefined ? {} : { ranOn: reply.ranOn }), ...(reply.changedTo ? { changedTo: reply.changedTo } : {}), ...(reply.running ? { running: reply.running } : {}), ...(reply.unknown ? { unknown: reply.unknown } : {}), ...(reply.check ? { check: { passed: reply.check.passed, failed: reply.check.failed, ...(reply.check.failures?.length ? { failures: reply.check.failures } : {}) } } : {}), ...(notRun ? { ran: false } : {}) },
    ...(notRun ? { isError: true } : {}),
  };
}

/** What a workspace tool answers while no channel to the workspace's daemon exists (the connection is not built yet, or no client is attached). */
export const NO_CHANNEL = "The workspace tools need the held connection to the sandbox's daemon, and none is attached. Nothing was read or changed.";
