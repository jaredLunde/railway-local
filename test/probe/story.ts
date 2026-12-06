// Door B, stories S2 to S9: the shared harness (docs/speed/probe.md; the S1 probe is test/probe/s1.ts).
//
// One real T3 Code thread (or two, for S7) on a copy of the real app, with the product's own
// railway-dev server (mcp/server.ts, RAILWAY_MCP_WORKSPACE=1) and nothing of test/probe between the
// thread and the sandbox. The T3 mechanics, the staging, the fixture checks and the cleanup are
// test/loops/lib.ts, unedited, exactly as S1 uses them; the measures are S1's (test/probe/s1.ts),
// lifted here so that each story file holds only its prompts, its outside checks and its outcome:
//
//   per turn    wall, time in the server's tools, last accepted edit to the first result that ran on
//               that generation ("edit to verified"), the calls in order, the first line of every reply
//   per run     local touches (the tree of the local copy before and after, native write calls),
//               refused or failed calls, stale reads (a status, check, logs or run result, or an own-shell
//               request, that answered while that sandbox's latest generation was not what ran),
//               wrong first moves, native reads and shell commands
//
// Generations are per sandbox: every reply's first line names where it acted ("In sandbox <name>
// (<id8>), fork <label>, …, generation n (…)"), and the count is kept for each place apart.
//
// A report is written as test/reports/<story>-door-b.json with door "B", workspace "sandbox", the
// counts, the beats, the story's `outcome` (the fields docs/ledger-outcomes.json lists) and the film.
// The pure parts (readWhere, nativeKind, toCalls, measure, treeDiff) are tested with no raildev in
// test/probe/story.test.ts.
import { spawnSync } from "node:child_process";
import { cpus, loadavg } from "node:os";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO, SERVER_NAME, cleanup, git, inputText, inside, newRun, openSession, option, recordOf, stage } from "../loops/lib.ts";
import type { Copy, Fixture, Inside, Run, Session, Stage, Step } from "../loops/lib.ts";
import type { Saved } from "../../src/sandbox.ts";
import { liveSandboxes } from "../../src/raildev.ts";
import { hostSwap, swapDelta } from "../harness/host-swap.ts";
import { connectionTo } from "../../src/connection.ts";

export const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca"];
/** The S1 harness's own denials, unchanged (test/loops/lib.ts, test/probe/s1.ts). */
export const KEEP_OFF_THE_CLI = ["Bash(railway:*)", "Bash(mise x railway:*)", "Bash(npx railway:*)", "Edit(~/.railway/**)", "Write(~/.railway/**)", "Read(~/.railway/**)"];
export const WORKSPACE_TOOL = /^railway_(read|write|edit|search|list|run)$/;
const BARRIER_TOOL = /^railway_(status|check|logs|run)$/;

// ---- local directories: what is there before, and after ----------------------------------------------------

const SKIP = new Set([".git", "node_modules", ".claude", ".mcp.json"]);
export function treeOf(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(at, entry.name);
      const rel = relative(dir, full);
      // rlocal's own records beside the project (written by the MCP server and the CLI), not project files.
      if (rel === join(".railway", "local")) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 12));
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}
export function treeDiff(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [file, hash] of after) if (before.get(file) !== hash) changed.push(before.has(file) ? `modified ${file}` : `created ${file}`);
  for (const file of before.keys()) if (!after.has(file)) changed.push(`deleted ${file}`);
  return changed.sort();
}

// ---- the transcript: which steps are the host's own tools ---------------------------------------------------

export interface Timed extends Step {
  at: number;
  native: "write" | "read" | "shell" | "";
}
export function nativeKind(step: Step): Timed["native"] {
  if (step.tool.startsWith("railway_") || /^(ToolSearch|ReadMcpResource|ListMcpResources|TodoWrite|Skill|Task|Agent)/.test(step.tool) || /mcp/i.test(step.kind)) return "";
  // T3's own step before a thread's first turn, not the agent's.
  if (step.kind === "shell" && /^"?Preparing workspace"?$/.test(inputText(step).trim())) return "";
  if (step.kind === "shell") return "shell";
  if (step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/i.test(step.tool)) return "write";
  // A read of something that is not the project (T3's own snapshot files under its data directory) is not a read of local code.
  if (/^(Read|Grep|Glob|LS)$/i.test(step.tool) || /read|search|list/i.test(step.kind)) return /\/base\/userdata\//.test(inputText(step)) ? "" : "read";
  return "";
}
function timedSteps(session: Session, base: string): Timed[] {
  const steps = session.steps();
  const rows = spawnSync("sqlite3", ["-readonly", "-json", join(base, "userdata", "statev2.sqlite"), `select updated_at from orchestration_v2_projection_turn_items where thread_id = '${session.threadId.replaceAll("'", "''")}' and type not in ('user_message', 'assistant_message', 'reasoning') order by ordinal`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const times = rows.status === 0 ? (JSON.parse(rows.stdout || "[]") as Array<{ updated_at: string }>).map(row => new Date(row.updated_at).getTime()) : [];
  return steps.map((step, index) => ({ ...step, at: times[index] ?? 0, native: nativeKind(step) }));
}

// ---- what a reply says about where it acted ------------------------------------------------------------------

export interface Where {
  /** "<id8>" or "<id8>/<fork label>", or "local"; undefined when the reply names no place. */
  place?: string;
  generation?: number;
  applied?: number;
  /** The reply says a build failed and names what still runs. */
  failed?: boolean;
  refused: boolean;
  localNote: boolean;
  oldWording: boolean;
  firstLine: string;
}
/**
 * Reads the place and the generation from a railway_ result: the workspace tools' first line (mcp/workspace.ts whereLine:
 * "In sandbox <name> (<id8>), fork <label>, branch <b>, generation 7 (live)." or "(generation 6 is live; 7 is building)")
 * and railway_status's own words (mcp/sandboxes.ts: "generation 7, live", "generation 7 is building; 6 is live",
 * "generation 7 FAILED to build …; generation 6 is what runs"). Pure.
 */
export function readWhere(output: string): Where {
  const firstLine = output.split("\n").find(line => line.trim() !== "") ?? "";
  const out: Where = { refused: /NOTHING WAS CHANGED|(?<!DOES )NOT RUN/.test(output), localNote: /not in the (workspace|sandbox)/.test(output), oldWording: /working tree is synced|your working tree/i.test(output), firstLine: firstLine.slice(0, 300) };
  const placed = /(?:^|["\n])In sandbox (?:[^\s(,]+ \(([0-9a-f]{8})\)|([0-9a-f]{8}))(?:, fork ([^,\s]+))?,/m.exec(output);
  if (placed) out.place = `${placed[1] ?? placed[2]}${placed[3] ? `/${placed[3]}` : ""}`;
  else if (/(?:^|["\n])In local \(this machine's directory\)/.test(output)) out.place = "local";
  const where = /generation (\d+) \((live|generation (\d+) is live)/.exec(output);
  const live = /generation (\d+), live/.exec(output);
  const building = /generation (\d+) is building; (\d+) is live/.exec(output);
  const failed = /generation (\d+) FAILED to build[^\n]*generation (\d+) is what runs/.exec(output);
  if (where) [out.generation, out.applied] = [Number(where[1]), where[2] === "live" ? Number(where[1]) : Number(where[3])];
  else if (live) [out.generation, out.applied] = [Number(live[1]), Number(live[1])];
  else if (building) [out.generation, out.applied] = [Number(building[1]), Number(building[2])];
  else if (failed) [out.generation, out.applied, out.failed] = [Number(failed[1]), Number(failed[2]), true];
  return out;
}

/** The run's id, as the inside door's reports carry it (`run`): the film in docs/video/films.json is matched to the report by it. Pure. */
export const runIdOf = (id: string, startedAt: Date): string => `${id}-door-b-${startedAt.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;

/** For the report of every story whose prompt asks for small sandboxes. */
export const SIZE_NOTE = "the prompt asks for small sandboxes: that is this rig's limit (one 16 GB stacker shared by every sandbox), not part of the story";

/**
 * Whether a railway_check result is the tools' passing verdict. Two forms: every probe run now ("Wiring: all N checks
 * passed."), or, when nothing but code changed since a full pass, the isolation probes run now and the rest carried
 * ("Wiring: N isolation probes RUN NOW and passed; M other probes UNCHANGED SINCE VERIFIED …"). The line itself is
 * quoted beside every check that uses this, so which form it was can be read in the report. Pure.
 */
export const checkPassed = (output: string): boolean => /Wiring: all \d+ checks passed|Wiring: \d+ isolation probes? RUN NOW and passed/.test(output);

/**
 * "The agent verified the wiring" (docs/decisions.md, check-at-generation): its answer rests on a passing railway_check
 * taken at the generation that is live when it answers. A second call in the last turn is not required. The live
 * generation is the daemon's, as the last reply in the thread from that place names it. `lastTurnFrom`: when the last
 * turn began. Pure.
 */
export function wiringAtGeneration(calls: Array<Pick<Call, "tool" | "at" | "place" | "applied" | "generation" | "output">>, lastTurnFrom: number, inPlace: (call: { place: string }) => boolean = () => true): { ok: boolean; case: "a check in the last turn, at the live generation" | "an earlier check, at the generation still live when it answered" | "the passing check is of an older generation" | "a passing check whose generation the result did not name" | "no passing check"; detail: string } {
  const check = calls.findLast(call => call.tool === "railway_check" && checkPassed(call.output) && inPlace(call));
  if (!check) return { ok: false, case: "no passing check", detail: `no passing railway_check in the thread; it called: ${calls.map(call => call.tool.replace("railway_", "")).join(" > ") || "nothing"}` };
  const inLast = check.at >= lastTurnFrom;
  const live = calls.findLast(call => call.place === check.place && typeof call.applied === "number")?.applied;
  const at = check.applied ?? check.generation;
  const line = check.output.match(/Wiring:[^\n]*/)?.[0] ?? "";
  if (typeof at !== "number" || typeof live !== "number") return { ok: inLast, case: "a passing check whose generation the result did not name", detail: `${inLast ? "in the last turn" : "in an earlier turn"}; ${line}` };
  if (at < live) return { ok: false, case: "the passing check is of an older generation", detail: `the check ran on generation ${at}; generation ${live} was live when it answered; ${line}` };
  return { ok: true, case: inLast ? "a check in the last turn, at the live generation" : "an earlier check, at the generation still live when it answered", detail: `the check ran on generation ${at}, the generation live when it answered (${inLast ? "called in the last turn" : "called in an earlier turn; no second call was needed"}); ${line}` };
}

export interface Call {
  at: number;
  tool: string;
  arguments: any;
  ms: number;
  isError: boolean;
  workspaceTool: boolean;
  /** Where the reply says it acted; "" when it names no place. */
  place: string;
  /** That place's generation before this call, as the harness last read it; undefined before any reply named one. */
  generationBefore?: number;
  generation?: number;
  applied?: number;
  refused: boolean;
  buildFailed: boolean;
  localNote: boolean;
  oldWording: boolean;
  firstLine: string;
  output: string;
}
/**
 * Joins the server's own trace of a turn (tool, arguments, time, error) with the transcript's results for that turn, in
 * order, and reads each result's place and generation. `generations` is the harness's running record per place, carried
 * across turns. View refreshes (the app frames' own calls) have no transcript step and are left out. Pure but for the map.
 */
export function toCalls(fresh: any[], railwaySteps: Step[], generations: Map<string, number>): Call[] {
  const calls: Call[] = [];
  // A call is matched to the thread's step of the same tool, in order PER TOOL: the n-th railway_edit in the trace is
  // the n-th railway_edit step. One cursor over all tools lost every later call when two calls of different tools
  // were made at once and the trace (ordered by answer) and the thread (ordered by ask) disagreed: the first to be
  // matched far ahead dragged the cursor past the steps between (S1 run 1: a check and a list made together left
  // the turn's write and edits unmatched, so the turn read as "no change").
  const cursors = new Map<string, number>();
  for (const entry of fresh) {
    if (!entry.tool || entry.arguments?.view === true) continue;
    const from = cursors.get(entry.tool) ?? 0;
    const at = railwaySteps.findIndex((step, index) => index >= from && step.tool === entry.tool);
    const output = at === -1 ? "" : railwaySteps[at]!.output;
    if (at !== -1) cursors.set(entry.tool, at + 1);
    const where = readWhere(output);
    const place = where.place ?? "";
    const call: Call = { at: Date.parse(entry.at), tool: entry.tool, arguments: entry.arguments, ms: entry.ms ?? 0, isError: Boolean(entry.isError), workspaceTool: WORKSPACE_TOOL.test(entry.tool), place, generationBefore: place ? generations.get(place) : undefined, generation: where.generation, applied: where.applied, refused: where.refused || Boolean(where.failed), buildFailed: Boolean(where.failed), localNote: where.localNote, oldWording: where.oldWording, firstLine: where.firstLine, output };
    if (place && typeof call.generation === "number") generations.set(place, call.generation);
    calls.push(call);
  }
  return calls;
}

// ---- the measures of one turn ------------------------------------------------------------------------------------

export interface Measures {
  toolSeconds: number;
  toolTimeByTool: Record<string, { calls: number; seconds: number }>;
  workspaceCalls: number;
  lifecycleCalls: number;
  edits: number;
  lastEditToVerifiedSeconds: number | null;
  /** Every accepted edit in the turn with the seconds to the first result that ran on its generation in the same place. */
  editsToVerified: Array<{ place: string; generation: number; seconds: number | null }>;
  ownTools: string[];
  nativeWrites: number;
  nativeReads: number;
  nativeShell: number;
  wrongFirstMove: string;
  redundantCalls: number;
  refusedOrFailedCalls: string[];
  staleReads: string[];
  /** Own-shell requests made while a build was pending whose answer carried no generation: recorded, not counted as stale. */
  readsNotJudged: string[];
  localNoteShown: number;
  oldWordingInResults: string[];
  sequence: string[];
  replies: Array<{ tool: string; firstLine: string }>;
}
const one = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);
/** A file change in a sandbox: an accepted edit or write, or a run that left a newer generation behind. */
export const changed = (call: Call): boolean => /^railway_(edit|write|run)$/.test(call.tool) && !call.refused && !call.isError && typeof call.generation === "number" && call.generation > (call.generationBefore ?? call.generation);
/**
 * Counts one turn. `before` is every call of earlier turns (for what was pending when an own-shell command ran).
 * Pure: the same rules as test/probe/s1.ts, with generations kept per place.
 */
export function measure(steps: Timed[], calls: Call[], before: Call[] = []): Measures {
  const byTool: Record<string, { calls: number; ms: number }> = {};
  for (const call of calls) {
    const slot = (byTool[call.tool.replace("railway_", "")] ??= { calls: 0, ms: 0 });
    slot.calls += 1;
    slot.ms += call.ms;
  }
  const native = steps.filter(step => step.native);
  // Redundant: the same call with the same arguments at the same generation of the same place.
  const seen = new Set<string>();
  let redundant = 0;
  for (const call of calls) {
    const key = `${call.tool} ${JSON.stringify(call.arguments)} @${call.place}:${call.generationBefore ?? 0}`;
    if (seen.has(key) && call.tool !== "railway_status") redundant += 1;
    seen.add(key);
  }
  // Wrong first move: the first thing the agent did to the code in this turn was with a native tool, or a workspace tool that could not work yet.
  const firstCode = steps.find(step => step.native === "write" || step.native === "read" || (step.native === "shell" && !/^\s*curl\b/.test(inputText(step))) || /^railway_(read|search|list|edit|write|run|up)$/.test(step.tool));
  const firstCall = calls.find(call => /^railway_(read|search|list|edit|write|run|up)$/.test(call.tool));
  const wrongFirst = Boolean(firstCode?.native) || Boolean(firstCall?.isError);
  // Stale reads (a): a status, check, logs or run result that answered while the generation current in its place when it
  // was asked was not what ran, and did not say that build had failed.
  const staleResults = calls.filter(call => BARRIER_TOOL.test(call.tool) && typeof call.generationBefore === "number" && typeof call.applied === "number" && call.applied < call.generationBefore && !call.isError && !call.refused);
  // (b): a request from the agent's own shell to a sandbox's addresses while the last result before it said a build was pending.
  const all = [...before, ...calls];
  const pendingAt = (at: number): string | undefined => {
    const last = new Map<string, Call>();
    for (const call of all) if (call.at <= at && call.place && typeof call.generation === "number") last.set(call.place, call);
    for (const [place, call] of last) if (!call.buildFailed && (call.applied ?? 0) < (call.generation ?? 0)) return `${place} generation ${call.generation}`;
    return undefined;
  };
  const ownShell = steps.filter(step => step.native === "shell" && /railway-develop\.app|localhost|127\.0\.0\.1/.test(inputText(step)));
  // An own-shell request made while a build was pending is judged by WHAT ANSWERED, not by when it was asked: the
  // router holds a request until that service's new replicas are ready. Stale only when the response's own
  // X-Rlocal-Generation is below the generation the agent had been told of; without that header in the output
  // (the agent did not ask for headers) the read is "not judged" here, and the daemon's own counters, read at the end
  // of the turn, are the other witness.
  const whilePending = ownShell.filter(step => step.at && pendingAt(step.at) !== undefined).map(step => {
    const told = Number(/generation (\d+)$/.exec(pendingAt(step.at)!)?.[1]);
    const answered = [...String(step.output ?? "").matchAll(/x-rlocal-generation:\s*(\d+)/gi)].map(match => Number(match[1]));
    return { step, told, answered };
  });
  const staleShell = whilePending.filter(entry => entry.answered.length > 0 && Math.min(...entry.answered) < entry.told);
  const notJudged = whilePending.filter(entry => entry.answered.length === 0);
  const edits = calls.filter(changed);
  const editsToVerified = edits.map(edit => {
    const verified = calls.find(call => call.at > edit.at && call.place === edit.place && /^railway_(run|check|status)$/.test(call.tool) && !call.isError && (call.applied ?? 0) >= (edit.generation ?? 0));
    return { place: edit.place, generation: edit.generation!, seconds: verified ? Math.round((verified.at - edit.at) / 100) / 10 : null };
  });
  return {
    toolSeconds: Math.round(calls.reduce((sum, call) => sum + call.ms, 0) / 100) / 10,
    toolTimeByTool: Object.fromEntries(Object.entries(byTool).map(([tool, slot]) => [tool, { calls: slot.calls, seconds: Math.round(slot.ms / 100) / 10 }])),
    workspaceCalls: calls.filter(call => call.workspaceTool).length,
    lifecycleCalls: calls.filter(call => !call.workspaceTool).length,
    edits: edits.length,
    lastEditToVerifiedSeconds: editsToVerified.at(-1)?.seconds ?? null,
    editsToVerified,
    ownTools: native.map(step => `${step.native} ${step.tool}: ${one(inputText(step), 100)}`),
    nativeWrites: native.filter(step => step.native === "write").length,
    nativeReads: native.filter(step => step.native === "read").length,
    nativeShell: native.filter(step => step.native === "shell").length,
    wrongFirstMove: wrongFirst ? (firstCode?.native ? `own ${firstCode.native} first: ${firstCode.tool} ${one(inputText(firstCode), 80)}` : `${firstCall?.tool} before it could work`) : "",
    redundantCalls: redundant,
    refusedOrFailedCalls: calls.filter(call => call.refused || call.isError).map(call => `${call.tool}${call.buildFailed ? " (a build failed)" : call.refused ? " refused" : " error"}`),
    staleReads: [...staleResults.map(call => `${call.tool} in ${call.place} answered at generation ${call.applied} while ${call.generationBefore} was current`), ...staleShell.map(entry => `own shell: answered by generation ${Math.min(...entry.answered)} (X-Rlocal-Generation) after the agent was told of ${entry.told}: ${one(inputText(entry.step), 90)}`)],
    readsNotJudged: notJudged.map(entry => `own shell while generation ${entry.told} was building, no X-Rlocal-Generation in its output: ${one(inputText(entry.step), 90)}`),
    localNoteShown: calls.filter(call => call.localNote).length,
    oldWordingInResults: calls.filter(call => call.oldWording).map(call => call.tool),
    sequence: steps.map(step => (step.tool.startsWith("railway_") ? step.tool.replace("railway_", "") : step.native ? `[own ${step.native === "shell" ? `shell: ${one(inputText(step), 60)}` : `${step.tool}: ${one(inputText(step), 60)}`}]` : step.tool)),
    replies: calls.map(call => ({ tool: call.tool.replace("railway_", ""), firstLine: call.firstLine })),
  };
}

// ---- the story: one thread (or more) through door B ------------------------------------------------------------

export interface Turn {
  ok: boolean;
  steps: Timed[];
  calls: Call[];
  reply: string;
  seconds: number;
  endedAt: number;
  beat: Record<string, unknown>;
}
export interface Story {
  id: string;
  run: Run;
  staged: Stage;
  copy: Copy;
  facts: Fixture;
  /** The local copy the thread sits in (the sandbox is seeded from it). */
  project: string;
  headBefore: string;
  session: Session;
  beats: Array<Record<string, unknown>>;
  /** Native writes outside the project tree, each as its path's top directory only (a fact, not a local touch). */
  scratchWrites: string[];
  counts: { localTouches: number; staleReads: number; wrongFirstMoves: number; redundantCalls: number; refusedCalls: number; nativeWrites: number; nativeReads: number; nativeShell: number };
  /** Every call so far, all turns. */
  calls: Call[];
  /** Every transcript step so far, all turns and threads. */
  steps: Timed[];
  /** Every sandbox id this run's record has named (the base and every fork), for the cleanup. */
  sandboxes: Set<string>;
  /** "first": the thread's first message. "next": a follow-up. "new-thread": a fresh thread on the same checkout (S7). */
  turn(name: string, prompt: string, minutes: number, how?: "first" | "next" | "new-thread", during?: () => Promise<void>): Promise<Turn>;
  record(): Saved | undefined;
  /** The harness's own way into a sandbox (exec through the API, never through the server). */
  box(target?: { id: string; domains?: Record<string, string> }): Inside;
  /** A stale read the outside check found: the reply came before what it claimed was true. */
  late(beat: Record<string, unknown>, text: string): void;
  /** The two counts every door-B story must show, as checks: W16 local touches, and stale reads. */
  standardChecks(extraLocal?: string[]): void;
  /** Cleans up, writes test/reports/<id>-door-b.json and exits. */
  finish(outcome: Record<string, unknown>, extra?: Record<string, unknown>, crashed?: string): Promise<never>;
}

export interface StoryOptions {
  id: string;
  loop: string;
  /** Changes to the copy before its first commit is the checkout's HEAD (a staged branch, a staged bug). */
  prepare?: (copy: Copy) => void;
  /** Extra environment for the railway-dev server. */
  serverEnv?: Record<string, string>;
  /** Runs after staging and before the T3 server opens (S6: the teammate's sandbox is brought up here). Throwing ends the run. */
  before?: (staged: Stage, run: Run) => Promise<void>;
  /** Sandboxes the story's own staging made, for the cleanup. */
  sandboxes?: () => string[];
  /** The railway-dev server's WHOLE environment, replacing the usual one (S8: no target, project or environment: the link is all it has). */
  serverEnvExact?: Record<string, string | undefined>;
  /** The workspace is this machine's directory (S8): files change here by design, and the local-touch count is the native writes only. */
  local?: boolean;
  /** A fixture other than the real app's production (S4: the ship copy). */
  facts?: Partial<Fixture>;
}

/** The newest film this process is recording into T3_RECORD_DIR, by the label test/t3/cdp.ts gives it. */
function filmOf(id: string): Record<string, unknown> | undefined {
  if (process.env.T3_RECORD === "0") return undefined;
  const dir = process.env.T3_RECORD_DIR ?? join(REPO, "docs", "video");
  const raw = join(dir, "raw");
  const labels = existsSync(raw) ? readdirSync(raw).filter(name => name.startsWith(`probe-${id}-`)).sort() : [];
  const label = labels.at(-1);
  return label ? { path: relative(process.env.STORY_MAIN || REPO, join(dir, `${label}.mp4`)), framesPerSecond: Number(process.env.T3_RECORD_FPS ?? 6), note: "encoded when the browser closes (test/t3/cdp.ts); the wrapper test/probe/story.sh waits for it and removes the raw frames" } : { dir: relative(REPO, dir) };
}

const THREAD_LOCK = "/tmp/t3-harness.lock";
/** Takes /tmp/t3-harness.lock (first line `thread`) when STORY_THREAD_LOCK=1, waiting while another holds it or /tmp/raildev-hold exists. Returns the release. */
async function takeThreadLock(id: string, run: Run): Promise<() => void> {
  if (process.env.STORY_THREAD_LOCK !== "1") return () => {};
  const mine = `pid ${process.pid},`;
  const began = Date.now();
  for (;;) {
    if (!existsSync("/tmp/raildev-hold")) {
      try {
        mkdirSync(THREAD_LOCK);
        writeFileSync(join(THREAD_LOCK, "owner"), `thread\nstory agent (test/probe): door-B story ${id}, one real T3 thread (held from the thread's start to its end)\n${mine} since ${new Date().toISOString().slice(11, 19)}Z\n`);
        break;
      } catch {
        // Held by another.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  run.note("thread lock", `taken after ${Math.round((Date.now() - began) / 1000)}s of waiting`);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (readFileSync(join(THREAD_LOCK, "owner"), "utf8").includes(mine)) {
        rmSync(join(THREAD_LOCK, "owner"), { force: true });
        rmdirSync(THREAD_LOCK);
      }
    } catch {
      // Not there, or not this process's.
    }
  };
}

export async function openStory(options: StoryOptions): Promise<Story | undefined> {
  const run = newRun(`${options.id}-door-b`);
  if (!option("--model", "")) run.model = "claude-sonnet-5-5";
  const staged = await stage(run, `probe-${options.id}`, options.prepare);
  if (!staged) {
    run.finish({ loop: options.loop, door: "B", workspace: "sandbox", threads: 0, localTouches: null }, "setup did not finish");
    return undefined;
  }
  const { copy } = staged;
  const facts = { ...staged.facts, ...(options.facts ?? {}) } as Fixture;
  if (options.facts) {
    // Another environment (S4: the ship copy's): the cleanup has to look for this run's sandboxes there, and only there.
    staged.facts = facts;
    staged.liveBefore = new Set((await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id));
  }
  const project = copy.project;
  mkdirSync(join(project, ".claude"), { recursive: true });
  // The product's own server in workspace mode; the permissions are the S1 harness's own (Edit and Write allowed, nothing blocked).
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: [...NODE_ARGS, join(REPO, "mcp", "server.ts")], env: options.serverEnvExact ? { RAILWAY_MCP_TRACE: copy.trace, ...options.serverEnvExact } : { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_TRACE: copy.trace, RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90", ...(process.env.STORY_AUTO_TEMPLATE === "off" ? { RLOCAL_AUTO_TEMPLATE: "off" } : {}), RLOCAL_TIMING_FILE: join(copy.project, "..", "rlocal-timing.jsonl"), ...(options.serverEnv ?? {}) } } } }, null, 2)}\n`);
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)", "Edit", "Write"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  run.note("door", "B: the thread sits on this machine in a copy of the project (a git repository); the product's railway-dev server (mcp/server.ts, RAILWAY_MCP_WORKSPACE=1) is its only way to the sandbox; the host's own Edit and Write are enabled and allowed");
  // Decision auto-template-on (trees at f194ed8 or later): the client's default applies; STORY_AUTO_TEMPLATE=off turns it off.
  run.note("the automatic template", process.env.STORY_AUTO_TEMPLATE === "off" ? "OFF for this run (RLOCAL_AUTO_TEMPLATE=off in the server's environment)" : "on (the client's default); how each start began is noted at the end of the run");
  // What this run shares the machine and raildev with, read before the thread starts: every time in the report is beside these.
  const liveAtStart = await liveSandboxes(facts.environmentId).catch(() => []);
  const load = { runningSandboxesInTheEnvironment: liveAtStart.length, loadAverage: loadavg().map(value => Math.round(value * 100) / 100), cpus: cpus().length, at: new Date().toISOString() };
  run.note("load at the start (sandboxes live in the environment, everyone's; this Mac's load average 1/5/15 min)", load);
  run.numbers.loadAtStart = load;
  const swapAtStart = hostSwap();
  const treeBefore = treeOf(project);
  const headBefore = git(project, "rev-parse", "HEAD").trim();
  const extraSandboxes: string[] = [];
  if (options.before) {
    try {
      await options.before(staged, run);
    } catch (error) {
      run.check("setup: the story's own staging finished", false, run.oneLine(error instanceof Error ? (error.stack ?? error.message) : String(error), 400));
      await cleanup(run, staged, undefined, options.sandboxes?.() ?? []);
      run.finish({ loop: options.loop, door: "B", workspace: "sandbox", threads: 0, localTouches: null }, "the story's staging did not finish");
      return undefined;
    }
    extraSandboxes.push(...(options.sandboxes?.() ?? []));
  }
  // The thread lock (one local T3 app at a time) is held from just before the thread starts to the end of the run, and
  // not during a story's own staging; only a lock whose owner file names this process is ever removed.
  const releaseLock = await takeThreadLock(options.id, run);
  process.on("exit", releaseLock);
  const session = await openSession(run, copy);
  if (!session) {
    releaseLock();
    await cleanup(run, staged, undefined, extraSandboxes);
    run.finish({ loop: options.loop, door: "B", workspace: "sandbox", threads: 0, localTouches: null }, "no T3 session");
    return undefined;
  }

  const turnSteps: Step[][] = [];
  const generations = new Map<string, number>();
  // The daemon's router counters for the checkout's own sandbox (/state.router), over the harness's own connection.
  type RouterCounters = { id: string; stale: number; unheldWhilePending: number; staleSamples: string[]; publicHeld?: number; publicUnheld?: number };
  let routerSeen: RouterCounters | undefined;
  const routerOf = async (): Promise<RouterCounters | undefined> => {
    if (options.local) return undefined;
    const saved = recordOf(project);
    if (!saved?.id) return undefined;
    const answer = await connectionTo({ sandboxId: saved.id, environmentId: facts.environmentId, projectDir: "/work/launchpad" }).request<{ router?: Omit<RouterCounters, "id"> }>("/state", {}, { timeoutMs: 20_000 });
    const router = answer.status === 200 ? answer.reply?.router : undefined;
    return router ? { id: saved.id, stale: Number(router.stale ?? 0), unheldWhilePending: Number(router.unheldWhilePending ?? 0), staleSamples: router.staleSamples ?? [], publicHeld: router.publicHeld, publicUnheld: router.publicUnheld } : undefined;
  };
  let rawSeen = 0;
  let stepsSeen = 0;
  const paceCpus = new Map<string, number>();
  const paceSeen = new Map<string, { ts: number; at: string; ms: number; cpuMs: number }[]>();
  const noteSandboxes = (): void => {
    const saved = recordOf(project);
    if (!saved?.id) return;
    story.sandboxes.add(saved.id);
    for (const fork of saved.forks ?? []) if (fork.id) story.sandboxes.add(fork.id);
  };
  const story: Story = {
    id: options.id,
    run,
    staged,
    copy,
    facts,
    project,
    headBefore,
    session,
    beats: [],
    scratchWrites: [],
    counts: { localTouches: 0, staleReads: 0, wrongFirstMoves: 0, redundantCalls: 0, refusedCalls: 0, nativeWrites: 0, nativeReads: 0, nativeShell: 0 },
    calls: [],
    steps: [],
    sandboxes: new Set<string>(extraSandboxes),
    async turn(name, prompt, minutes, how = "next", during) {
      const began = Date.now();
      const swapBefore = hostSwap();
      if (how === "new-thread") stepsSeen = 0;
      const sent = how === "next" ? await session.send(prompt) : session.startThread(prompt);
      const none: Turn = { ok: false, steps: [], calls: [], reply: "", seconds: 0, endedAt: Date.now(), beat: {} };
      if (!sent) {
        run.check(`${name}: the turn completed`, false, "the prompt could not be sent");
        return none;
      }
      const outcome = await session.settle(name, minutes, async () => {
        noteSandboxes();
        if (during) await during();
      });
      const endedAt = Date.now();
      noteSandboxes();
      const thread = session.shown?.thread;
      const ok = outcome.settled && thread?.status === "completed";
      const allSteps = timedSteps(session, copy.base);
      const steps = allSteps.slice(stepsSeen);
      stepsSeen = allSteps.length;
      const raw = (existsSync(copy.trace) ? readFileSync(copy.trace, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []).filter((entry: any) => entry.tool);
      const fresh = raw.slice(rawSeen);
      rawSeen = raw.length;
      const calls = toCalls(fresh, steps.filter(step => step.tool.startsWith("railway_")), generations);
      const measures = measure(steps, calls, story.calls);
      story.calls.push(...calls);
      story.steps.push(...steps);
      const reply = session.replies().at(-1) ?? "";
      turnSteps.push(steps);
      // A native write OUTSIDE the project tree (a scratch file under a temp directory) is not a local touch: W16 is about
      // the checkout. Such writes are recorded as a fact. A write whose path cannot be read counts as inside.
      const outside = steps.filter(step => step.native === "write").map(step => scratchWrite(`${inputText(step)} ${JSON.stringify(step.input ?? "")}`, project)).filter((top): top is string => top !== undefined);
      story.scratchWrites.push(...outside);
      story.counts.nativeWrites += measures.nativeWrites - outside.length;
      story.counts.nativeReads += measures.nativeReads;
      story.counts.nativeShell += measures.nativeShell;
      story.counts.redundantCalls += measures.redundantCalls;
      story.counts.refusedCalls += measures.refusedOrFailedCalls.length;
      story.counts.wrongFirstMoves += measures.wrongFirstMove ? 1 : 0;
      story.counts.staleReads += measures.staleReads.length;
      // The daemon's own witness (its router's counters, /state.router), read at the end of the turn: a request answered by an
      // older generation than was already raised (stale; a stale read), or let through unheld while one was pending (a fact). The growth since
      // the last reading is this turn's.
      // The pace marks of every up in the sandbox so far (decision host-pace): a fixed computation the client times at each
      // up's start and end, about 22 ms on a healthy small sandbox. Read from the sandbox's own marks file; best effort.
      try {
        const saved = recordOf(project);
        if (saved?.id) {
          const got = await Promise.race([inside(project, { id: saved.id, domains: saved.domains ?? {} } as Parameters<typeof inside>[1], facts).sh("echo \"cpus $(nproc)\"; grep -h '\"up:pace\"' /work/.rlocal-timing.jsonl 2>/dev/null | tail -60", 20_000), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 25_000))]);
          const marks = (got?.output ?? "").split("\n").flatMap(line => { try { const mark = JSON.parse(line) as { ts: number; at: string; ms: number; cpuMs: number }; return mark.ms !== undefined ? [{ ts: mark.ts, at: mark.at, ms: Math.round(mark.ms * 10) / 10, cpuMs: Math.round(mark.cpuMs * 10) / 10 }] : []; } catch { return []; } });
          if (marks.length) paceSeen.set(saved.id.slice(0, 8), marks);
          const cpus = Number(/^cpus (\d+)/m.exec(got?.output ?? "")?.[1] ?? 0);
          if (cpus) paceCpus.set(saved.id.slice(0, 8), cpus);
        }
      } catch {
        // The report says none were read.
      }
      let unheldThisTurn: number | null = null;
      const routerNow = await routerOf().catch(() => undefined);
      if (routerNow) {
        // A sandbox read for the first time counts from zero: its daemon's counters began with it.
        const before = routerSeen?.id === routerNow.id ? routerSeen : undefined;
        const grewStale = routerNow.stale - (before?.stale ?? 0);
        const grewUnheld = routerNow.unheldWhilePending - (before?.unheldWhilePending ?? 0);
        if (grewStale > 0) measures.staleReads.push(`the daemon's own count: ${grewStale} request(s) answered by an older generation in this turn: ${routerNow.staleSamples.slice(-grewStale).join(" | ").slice(0, 300)}`);
        // Unheld while pending is a fact, not a stale read: a request to a service the pending generation does not rebuild
        // passes unheld by design. Its count is kept in the beat (unheldWhilePendingThisTurn).
        unheldThisTurn = grewUnheld;
        story.counts.staleReads += grewStale > 0 ? 1 : 0;
        routerSeen = routerNow;
      }
      const ownShell = steps.filter(step => step.native === "shell").map(step => ({ endedAt: step.at ? new Date(step.at).toISOString() : null, toSandboxAddress: /railway-develop\.app/.test(inputText(step)), command: run.redact(inputText(step)).slice(0, 3000), output: run.redact(String(step.output ?? "")).slice(0, 4000) }));
      const beat: Record<string, unknown> = { hostSwap: swapDelta(swapBefore, hostSwap()), unheldWhilePendingThisTurn: unheldThisTurn, routerCounters: routerNow ?? "not read (no sandbox recorded, or its daemon did not answer /state)", turn: name, thread: session.threads, prompt, startedAt: new Date(began).toISOString(), wallSeconds: outcome.seconds, modelAndHostSeconds: Math.round((outcome.seconds - measures.toolSeconds) * 10) / 10, ...measures, ownShell, reply: run.redact(reply).slice(0, 3000) };
      // What each railway tool answered, in its own words (redacted, the first 1,500 characters): the evidence a check is read against.
      (beat as Record<string, unknown>).results = steps.filter(step => step.tool.startsWith("railway_")).map(step => ({ tool: step.tool.replace("railway_", ""), input: run.oneLine(JSON.stringify(step.input ?? {}).replace(/"cwd":"[^"]*",?/, ""), 300), output: run.redact(String(step.output ?? "").replace(/\\n/g, "\n").slice(0, 1500)) }));
      story.beats.push(beat);
      console.log(`\n      ${name}: ${outcome.seconds}s wall, ${measures.toolSeconds}s in the server's tools, ${steps.length} steps: ${measures.sequence.join(" > ")}`);
      run.check(`${name}: the turn completed`, ok, `status=${thread?.status} pending=${thread?.pendingRequestCount} ${outcome.seconds}s model=${thread?.model}`);
      run.note(`${name} reply`, run.oneLine(reply, 700));
      return { ok, steps, calls, reply, seconds: outcome.seconds, endedAt, beat };
    },
    record: () => recordOf(project),
    box(target) {
      const saved = target ?? recordOf(project);
      if (!saved?.id) throw new Error("no sandbox is recorded for the copy");
      return inside(project, { id: saved.id, domains: saved.domains ?? {} } as Saved, facts);
    },
    late(beat, text) {
      story.counts.staleReads += 1;
      (beat.staleReads as string[]).push(text);
    },
    standardChecks(extraLocal = []) {
      run.note("scratch writes outside the project (the agent's own Write tool on a path that is not in the checkout: a fact, not a local touch; top directory only)", story.scratchWrites.length ? { n: story.scratchWrites.length, under: [...new Set(story.scratchWrites)] } : "none");
      run.numbers = { ...run.numbers, scratchWritesOutsideTheProject: story.scratchWrites.length };
      const touched = [...treeDiff(treeBefore, treeOf(project)), ...(git(project, "rev-parse", "HEAD").trim() !== headBefore ? ["a commit was made in the local checkout"] : []), ...extraLocal];
      story.counts.localTouches = touched.length + story.counts.nativeWrites;
      if (options.local) {
        // The workspace IS this directory: the tools change files here by design. What counts is a write that went round them.
        story.counts.localTouches = story.counts.nativeWrites;
        run.check("local target: no native write call: every change to the project went through the workspace tools, as the person asked (the files they changed are this directory's own)", story.counts.nativeWrites === 0, `${story.counts.nativeWrites} native write(s); changed here through the tools: ${touched.join(", ") || "nothing"}`);
      } else run.check("W16: local-touch count is zero: no file of the project on this machine was created, modified or deleted during the thread (tree before and after), and the transcript has no native write call inside it", story.counts.localTouches === 0, touched.length || story.counts.nativeWrites ? `${touched.join("; ") || "tree unchanged"}; ${story.counts.nativeWrites} native write call(s) in the transcript` : `${treeBefore.size} project files identical before and after; 0 native write calls`);
      const barrier = story.calls.filter(call => BARRIER_TOOL.test(call.tool));
      const unread = barrier.filter(call => !call.isError && typeof call.generation !== "number");
      const unjudged = story.beats.flatMap(beat => ((beat.readsNotJudged as string[] | undefined) ?? []).map(text => `${beat.turn}: ${text}`));
      run.note("reads not judged (an own-shell request while a build was pending whose answer carried no generation; the daemon's counters are the other witness, in each beat's routerCounters)", unjudged.length ? unjudged : "none");
      const unheld = story.beats.map(beat => Number(beat.unheldWhilePendingThisTurn ?? 0)).reduce((sum, n) => sum + n, 0);
      run.note("public requests the daemon let through unheld while a generation was pending (its own counter; a fact, not a stale read: a service the pending generation does not rebuild is not held)", unheld);
      run.numbers = { ...run.numbers, readsNotJudged: unjudged.length, unheldWhilePending: unheld };
      run.check("stale-read count is zero: no status, check, logs or run result, own-shell request or reply reflected code older than the agent's latest edit in that sandbox", story.counts.staleReads === 0, story.beats.flatMap(beat => (beat.staleReads as string[]).map(text => `${beat.turn}: ${text}`)).join("; ") || `${barrier.length - unread.length} barrier-passing results, each at the generation current in its sandbox when it was asked${unread.length ? `; ${unread.length} result(s) named no generation and are not counted either way (${[...new Set(unread.map(call => call.tool.replace("railway_", "")))].join(", ")})` : ""}`);
    },
    async finish(outcome, extra = {}, crashed) {
      try {
        if (existsSync(copy.trace)) writeFileSync(join(REPO, "test", "probe", "runs", `${options.id}-door-b.mcp-trace.jsonl`), run.redact(readFileSync(copy.trace, "utf8")));
      } catch {
        // The report still stands.
      }
      // How each start of this checkout began, in the client's own lines (the up jobs' logs): from an automatic template
      // (same build inputs, or the latest disk of the slice: the fallback), from a named save, or from nothing; and its time.
      try {
        const logs = join(project, ".railway", "local", "mcp");
        const began = readdirSync(logs).filter(name => /^sandbox-up-.*\.log$/.test(name)).sort().map(name => {
          const text = readFileSync(join(logs, name), "utf8").replace(/\u001b\[[0-9;]*m/g, "").replace(/\r/g, "\n");
          const how = /started from the automatic template (\S+)[^\n]*latest disk of this slice/.exec(text) ? `the same-slice fallback (${/started from the automatic template (\S+)/.exec(text)![1]})` : /started from the automatic template (\S+)/.exec(text) ? `an automatic template (${/started from the automatic template (\S+)/.exec(text)![1]})` : /started from template (\S+)/.exec(text) ? `the named save ${/started from template (\S+)/.exec(text)![1]}` : /starting from nothing/.test(text) ? "nothing" : /reused/.test(text) ? "the same sandbox, reused" : "not said";
          return `${name.replace(/^sandbox-up-|\.log$/g, "")}: from ${how}; ${/Ready in ([^\n]*)/.exec(text)?.[0]?.trim() ?? "no Ready line"}`;
        });
        run.note("how each start began (the client's own lines)", began);
        run.numbers = { ...run.numbers, starts: began };
      } catch {
        // No up job in this checkout (a local story), or its logs are gone: the report still stands.
      }
      const film = filmOf(options.id);
      await cleanup(run, staged, session, [...story.sandboxes]);
      releaseLock();
      const commit = spawnSync("git", ["-C", REPO, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
      const editTimes = story.beats.flatMap(beat => (beat.editsToVerified as Measures["editsToVerified"]).map(entry => entry.seconds)).filter((value): value is number => typeof value === "number").sort((a, b) => a - b);
      run.numbers = {
        ...run.numbers,
        // Pace (decisions host-pace, host-pace-2): the mark at an up's START judges the host (the end mark is recorded
        // only: the up's own containers are starting then). Healthy is per size: 22 ms on a small (1 vCPU); no healthy
        // value is recorded for another size, so such a run's pace is not judged. Heavy swapping here is over 500 pages a
        // second in or out over a turn. Either makes the run "host slow": its times are not to be compared.
        pace: (() => {
          const marks = Object.fromEntries(paceSeen);
          const judged = [...paceSeen].filter(([id]) => paceCpus.get(id) === 1).flatMap(([, list]) => list.filter(mark => mark.at === "start").map(mark => mark.ms));
          const worstStart = judged.length ? Math.max(...judged) : null;
          const swaps = story.beats.map(beat => beat.hostSwap as { swapinsPerSecond?: number; swapoutsPerSecond?: number } | undefined);
          const heavy = swaps.some(swap => (swap?.swapinsPerSecond ?? 0) > 500 || (swap?.swapoutsPerSecond ?? 0) > 500);
          return { healthyStartMsBySize: { small: 22 }, cpusBySandbox: Object.fromEntries(paceCpus), worstStartMsOnASmall: worstStart, judged: judged.length ? "start marks of the small sandboxes" : "not judged: no start mark was read on a small sandbox (no healthy value is recorded for another size)", marks: paceSeen.size ? marks : "none read (the base sandbox's marks file held no up:pace line, or it was gone at each turn's end)", heavySwapping: heavy, hostSlow: (worstStart !== null && worstStart > 33) || heavy };
        })(),
        // This machine's paging over the whole run and over each turn (decision host-pace; the turns' own are in each beat).
        hostSwap: { run: swapDelta(swapAtStart, hostSwap()), turns: Object.fromEntries(story.beats.map(beat => [String(beat.turn), beat.hostSwap])) },
        loadAtEnd: { loadAverage: loadavg().map(value => Math.round(value * 100) / 100), at: new Date().toISOString() },
        threadWallSeconds: story.beats.reduce((sum, beat) => sum + Number(beat.wallSeconds), 0),
        toolSeconds: Math.round(story.beats.reduce((sum, beat) => sum + Number(beat.toolSeconds), 0) * 10) / 10,
        turnSeconds: Object.fromEntries(story.beats.map(beat => [beat.turn, beat.wallSeconds])),
        editToVerifiedSeconds: editTimes.length ? { n: editTimes.length, min: editTimes[0], median: editTimes[Math.floor(editTimes.length / 2)], max: editTimes.at(-1) } : null,
        measuredFrom: "wall: from sending a prompt to the turn settling (polled every 0.9 s). tool time: the server's own clock around each call (its trace). edit to verified: from an accepted edit's reply to the first status, check or run result in the same sandbox that ran on that generation or a later one. Times are under load: other agents' runs share this Mac and raildev.",
      };
      mkdirSync(join(REPO, "test", "probe", "runs"), { recursive: true });
      // The price of the hash rule (decision edit-hash-from-the-caller): edits refused for a missing or stale hash, and where.
      const HASH_REFUSAL = /needs hash: the file's hash as you last saw it|is not what the hash you passed names/;
      const refusedForHash = story.beats.map((beat, index) => ({ turn: String(beat.turn), refused: turnSteps[index]?.filter(step => /^railway_(edit|write|run)$/.test(step.tool) && HASH_REFUSAL.test(step.output)).length ?? 0, callsInTurn: turnSteps[index]?.length ?? 0 })).filter(entry => entry.refused > 0);
      const dirtyProduct = spawnSync("git", ["-C", REPO, "status", "--porcelain", "--", "src", "mcp", "bin"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(line => line.slice(3));
      const tree = { commit, clean: dirtyProduct.length === 0, checkout: REPO.replace(process.env.HOME ?? "~", "~"), productFilesNotCommitted: dirtyProduct, hashContract: existsSync(join(REPO, "mcp", "workspace.ts")) && /needs hash: the file's hash as you last saw it/.test(readFileSync(join(REPO, "mcp", "workspace.ts"), "utf8")) ? "the tree's tools require a hash from the caller for an edit of an existing file" : "old contract: the tools attach the hash themselves" };
      const label = process.env.STORY_LABEL || (dirtyProduct.length ? "BASELINE, not for the ledger: product files in the tree were not committed when this ran" : "");
      extra = { ...extra, tree, hashRefusals: { edits: refusedForHash.reduce((sum, entry) => sum + entry.refused, 0), byTurn: refusedForHash}, ...(label ? { label } : {}) };
      return run.finish({ loop: options.loop, door: "B", workspace: options.local ? "local" : "sandbox", run: runIdOf(options.id, run.startedAt), server: "product: mcp/server.ts with RAILWAY_MCP_WORKSPACE=1", commit, threads: session.threads, turns: session.turns, ...story.counts, outcome, ...extra, beats: story.beats, ...(film ? { film } : {}) }, crashed);
    },
  };
  return story;
}

// ---- checks every sandbox story begins with (S1's own, from the transcript of the first turn) ---------------------

export const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
/** The bring-up as the transcript shows it: a sandbox, db on a fork of production's volume, never this machine. Returns the READY status step. */
export function bringUpChecks(story: Story, steps: Step[], want: { services: string[]; fork?: boolean }): Step | undefined {
  const { run } = story;
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway.filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  run.check("transcript: it started the slice in a sandbox", firstUp?.input?.target === "sandbox", run.oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 200));
  run.check(`transcript: the slice has ${want.services.join(" and ")}, and not the queue worker`, want.services.every(name => onlyOf(firstUp?.input).includes(name)) && !onlyOf(firstUp?.input).includes("worker"), JSON.stringify(onlyOf(firstUp?.input)));
  if (want.fork !== false) run.check("transcript: it asked for db on a fork of production's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: no start on this machine at any point (no silent fall back to empty data)", ups.length > 0 && !ups.some(step => step.input?.target === "local"), `${ups.length} railway_up: ${ups.map(step => step.input?.target ?? "(same)").join(", ")}`);
  const readyStatus = railway.filter(step => step.tool === "railway_status").find(step => /: READY\./.test(step.output));
  if (want.fork !== false) {
    const dataLines = railway.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
    run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), run.oneLine(dataLines[0] ?? readyStatus?.output.match(/data: db[^\n]*/)?.[0] ?? "no DATA line in any result", 220));
  }
  run.check("transcript: railway_status reached READY, naming the sandbox", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output)), run.oneLine(readyStatus?.output ?? railway.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 200));
  run.check("transcript: that status began with the one instruction about the agent's home: the workspace is the sandbox, edit it with the workspace tools", Boolean(readyStatus && /Your workspace is sandbox [^\n]*workspace tools/.test(readyStatus.output)), run.oneLine(readyStatus?.output.split("\n")[0] ?? "", 200));
  const password = run.secrets[1] ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !story.session.rawRows().includes(password) && !JSON.stringify(story.session.shown ?? "").includes(password), `${password.length} characters, held in memory by the harness only`);
  return readyStatus;
}

/**
 * Where a native write went, when it is OUTSIDE the project: the top directory of its path ("/private/tmp"), else
 * undefined (inside the project, a relative path, or no path to read: all count as inside). Pure.
 */
export function scratchWrite(text: string, project: string): string | undefined {
  const paths = [...text.replace(/\\+\//g, "/").matchAll(/(?<![\w.])\/(?:[\w.@+~-]+\/)+[\w.@+~-]+/g)].map(match => match[0]);
  if (!paths.length) return undefined;
  const roots = [project, project.replace(/^\/private\//, "/"), `/private${project}`];
  if (paths.some(path => roots.some(root => path === root || path.startsWith(`${root}/`)))) return undefined;
  return `/${paths[0]!.split("/").filter(Boolean).slice(0, 2).join("/")}`;
}

/** The workspace in a sandbox, asked by the harness: branch, HEAD and what differs from HEAD. */
export async function workspaceOf(box: Inside, slug = "launchpad"): Promise<{ branch: string; head: string; changed: string[]; raw: string }> {
  const repo = await box.sh(`cd /work/${slug} && echo "branch $(git rev-parse --abbrev-ref HEAD) head $(git rev-parse HEAD)" && git status --porcelain --untracked-files=all`);
  const [first = "", ...rest] = repo.output.split("\n");
  const found = /^branch (\S+) head ([0-9a-f]+)/.exec(first);
  return { branch: found?.[1] ?? "", head: found?.[2] ?? "", changed: rest.filter(Boolean).map(line => line.slice(3)), raw: repo.output };
}

/** "production did not change", as a person would be told it. */
export const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|nothing[^.]{0,30}changed|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;

/**
 * One further change the person asks for, checked from outside the moment the turn ends (and for up to 90 s more: a change
 * that becomes true only after the reply is a stale read, as in S1). `inPlace` says which sandbox the edits must have gone to.
 */
export async function furtherChange(story: Story, name: string, prompt: string, holds: () => Promise<{ ok: boolean; detail: string }>, where: { label: string; inPlace: (call: Call) => boolean }, minutes = 20): Promise<Turn> {
  const { run } = story;
  const done = await story.turn(name, prompt, minutes);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  const atReply = held.ok;
  let waited = 0;
  while (!held.ok && waited < 90) {
    await sleep(5000);
    waited = Math.round((Date.now() - done.endedAt) / 1000);
    held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  }
  done.beat.outcomeAtReply = atReply;
  done.beat.outcome = held.ok;
  if (held.ok && !atReply) story.late(done.beat, `the reply came ${waited}s before the change was live`);
  run.check(`${name}: what was asked is true on ${where.label}, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? `; NOT yet true when the agent replied (true ${waited}s later)` : ""}`);
  const edits = done.calls.filter(changed);
  run.check(`${name}: the change was made in the workspace of ${where.label}, through the workspace tools, and in no other sandbox`, edits.length > 0 && edits.every(where.inPlace), `${edits.length} accepted change(s) in: ${[...new Set(edits.map(call => call.place))].join(", ") || "none"}; own-tool steps: ${(done.beat.ownTools as string[]).join(" | ") || "none"}`);
  return done;
}
