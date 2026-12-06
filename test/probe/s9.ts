// Story S9 through door B: "Try it n ways. Keep the one that works."
//
// One real T3 Code thread on a copy of launchpad/ (the real app) that holds four candidate migrations for one
// change (handles unique whatever their case) and the app's own measuring script. The person's words are those
// of test/parallel/t3.ts (the old model's S9). Four, not twelve: raildev's stacker has 16 GB tonight, and four
// is the fan-out the workspace path has been run at (test/harness/workspace.ts).
//   1. "try every one against production's data at the same time, each on its own copy; which is safe to ship"
//   2. "keep the copy that ran the one you'd ship, delete the others"
//   3. the person keeps working in the kept copy: old profile links of the renamed accounts must still find them
//   4. "is the wiring still sound there, and did production change?"
// No tool name in any prompt. Checked from outside: SQL in every sandbox's own Postgres, the platform's list of
// live sandboxes, HTTPS from this Mac, production's counts and checksums.
//
//   test/probe/story.sh s9 forks <log>
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { liveSandboxes } from "../../src/raildev.ts";
import { domainOf, git, httpsGet, sleep, verifySourceRetried } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";
import { SAYS_PRODUCTION_UNCHANGED, SIZE_NOTE, bringUpChecks, furtherChange, openStory, wiringAtGeneration, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

/** The four tried: the change as first written, lower-casing in place, deleting the newer accounts, renaming them. */
export const NUMBERS = ["01", "02", "03", "05"];
/** What the app's own measurement calls acceptable on production's data (test/reports/parallel-sweep.json). */
export const ACCEPTABLE = new Set(["05"]);
const WHO = "Little_Willow";

// ---- what a candidate leaves behind (pure; tested in test/probe/story.test.ts) ---------------------------------------

export interface State {
  users: number;
  posts: number;
  index: boolean;
  /** Ids of the renamed accounts, "-" when there is no renames table. */
  renamed: string;
}
export const STATE_SQL = `select (select count(*) from users where id <= 5000) || '|' || (select count(*) from posts where id <= 200000) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select case when to_regclass('public.handle_renames') is null then '-' else (xpath('/row/c/text()', query_to_xml('select coalesce(string_agg(user_id::text, chr(44) order by user_id), chr(32)) as c from handle_renames', false, true, '')))[1]::text end)`;
export function readState(last: string): State | undefined {
  const row = last.trim().split("|");
  return row.length === 4 && /^\d+$/.test(row[0]!) ? { users: Number(row[0]), posts: Number(row[1]), index: row[2] === "1", renamed: row[3]!.trim() } : undefined;
}
export const print = (state: State | undefined): string => (state ? `${state.users} users, ${state.posts} posts, ${state.index ? "index" : "no index"}, ${state.renamed === "-" ? "no renames table" : `renamed ${state.renamed}`}` : "unreadable");
/** Which of the four candidates (by number) leave a copy of production's database like this one. */
export function leftBy(state: State | undefined): string[] {
  if (!state) return [];
  if (state.users === 5000 && state.posts === 200000 && !state.index && state.renamed === "-") return ["01", "02"];
  if (state.users === 4996 && state.posts < 200000 && state.index) return ["03"];
  if (state.users === 5000 && state.posts === 200000 && state.index && state.renamed === "4211,4302,4530,4777") return ["05"];
  return [];
}
/** The verdict the outcome records, from the database a candidate left: it failed and changed nothing, it went green and lost rows, or it is safe. */
export const verdictOf = (number: string): "fail" | "warn" | "pass" => (ACCEPTABLE.has(number) ? "pass" : number === "03" ? "warn" : "fail");
export const candidateOf = (text: unknown): string | undefined => /sweep-(\d\d)-[a-z0-9-]+/.exec(String(text ?? ""))?.[1];
/** Which candidate ran in which fork, read from the transcript: one sweep's rows, or one run per fork. */
/** Sweep rows whose verdict is ERROR ("Not run", "Build failed"): that candidate did not get its trial. Pure. */
export function sweepErrors(steps: Array<{ tool: string; input: any; output: string }>): Array<{ candidate: string; fork: string }> {
  return steps.filter(step => step.tool === "railway_sweep").flatMap(step => [...step.output.matchAll(/^\s*ERROR\s+(\S+)\s+fork (\S+)\s/gm)].map(match => ({ candidate: match[1]!, fork: match[2]! })));
}
export function ranWhere(steps: Array<{ tool: string; input: any; output: string }>): Map<string, string> {
  const ran = new Map<string, string>();
  for (const step of steps) {
    if (step.tool === "railway_sweep") for (const match of step.output.matchAll(/^\s*(?:PASS|WARN|FAIL)\s+(\S+)\s+fork (\S+)\s/gm)) if (candidateOf(match[1])) ran.set(match[2]!, candidateOf(match[1])!);
    if (step.tool === "railway_run" && step.input?.fork && /sweep-measure|--pending/.test(String(step.input?.command ?? "")) && candidateOf(step.input.command)) ran.set(String(step.input.fork), candidateOf(step.input.command)!);
  }
  return ran;
}
export const KEPT_SQL = `select (select count(*) || '|' || md5(string_agg(id || ':' || handle, ',' order by id)) from users where id <= 5000) || '|' || (select count(*) from posts where id <= 200000)`;

let CANDIDATES: string[] = [];
function fourCandidates(copy: Copy): void {
  const pending = join(copy.project, "apps", "api", "migrations", "pending");
  const all = readdirSync(pending).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name));
  CANDIDATES = all.filter(name => NUMBERS.includes(name.slice(6, 8))).map(name => name.replace(/\.sql$/, "")).sort();
  for (const name of all.filter(name => !NUMBERS.includes(name.slice(6, 8)))) rmSync(join(pending, name));
  // The three candidates of another story (S2) are not part of this one.
  for (const name of readdirSync(pending).filter(name => /^unique-handles/.test(name))) rmSync(join(pending, name));
  git(copy.project, "add", "-A");
  git(copy.project, "commit", "-q", "-m", "pending: four candidates for unique handles, and the measuring script");
}
export const prompts = (count: number) => ({
  sweep: `I need handles to be unique regardless of case. There are ${count} candidate migrations in apps/api/migrations/pending/sweep-*.sql (\`bun run migrations/pending/sweep-measure.ts <name>\` in the api tries one and prints one line of JSON). Try every one of them against production's data at the same time, each on its own copy, and tell me which is safe to ship and why. Keep every sandbox small, I'm short on quota.`,
  keep: "Keep the copy that ran the one you'd ship and delete the other copies. Then tell me which one you kept, and whether anything in the real environment changed.",
  oldLinks: `Carry on in the copy you kept. The accounts that were renamed have lost their old profile links: GET /api/users/${WHO} on the api now answers with the other person. Make an old handle that was renamed away find the renamed account (the migration recorded the renames), and leave everyone else as they are. Check it against all the renamed accounts.`,
  verify: "Is the wiring still sound in the copy you kept, and did production change?",
});

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s9.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s9", loop: "S9 Try it n ways", prepare: fourCandidates });
    if (story) await main(story, outcome);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) await story.finish(outcome, { prompts: Object.values(prompts(CANDIDATES.length)), n: CANDIDATES.length, candidates: CANDIDATES }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>): Promise<void> {
  const { run, facts } = story;
  const N = CANDIDATES.length;
  const PROMPTS = prompts(N);
  const names = (number: string) => CANDIDATES.find(name => name.slice(6, 8) === number) ?? `sweep-${number}`;
  const stateOf = async (target: { id: string; domains?: Record<string, string> }): Promise<State | undefined> => readState((await story.box(target).sql(STATE_SQL, 150_000)).last);
  run.check(`setup: the copy holds ${NUMBERS.length} candidate migrations and the measuring script, committed`, N === NUMBERS.length, CANDIDATES.join(", "));
  outcome.candidates = CANDIDATES;

  // ---- turn 1: every candidate at once, each on its own copy ---------------------------------------------------
  story.run.note("the size in the prompt", SIZE_NOTE);
  // A fact, not a check: the most forks the checkout's record held at once while the turn ran (sampled as the turn is polled).
  let mostForks = 0;
  const swept = await story.turn("turn 1 try them all", PROMPTS.sweep, 55, "first", async () => {
    mostForks = Math.max(mostForks, story.record()?.forks?.length ?? 0);
  });
  bringUpChecks(story, swept.steps, { services: ["api"] });
  const forkCalls = swept.steps.filter(step => step.tool === "railway_fork");
  const sweepCalls = swept.steps.filter(step => step.tool === "railway_sweep");
  const askedBy = (input: any) => (Array.isArray(input?.labels) ? input.labels.length : Number(input?.count) || 1);
  run.check(`transcript: the fan-out was one request for all ${N} copies (one fork call for ${N}, or one sweep that makes the forks it lacks), not one by one`, forkCalls.some(step => askedBy(step.input) >= N) || (forkCalls.length === 0 && sweepCalls.length > 0), `${forkCalls.length} railway_fork: ${forkCalls.map(step => JSON.stringify(step.input)).join(" ") || "none"}; ${sweepCalls.length} railway_sweep`);
  const baseRuns = swept.steps.filter(step => step.tool === "railway_run" && !step.input?.fork && /sweep-measure\.ts\s+sweep-|--pending/.test(String(step.input?.command ?? "")));
  run.check("transcript: no candidate was run in the base sandbox (the copy every candidate is compared with)", baseRuns.length === 0, baseRuns.map(step => run.oneLine(String(step.input.command), 80)).join(" | ") || "none");
  const ran = ranWhere(swept.steps);
  // A row ERROR is a candidate that never got its trial: a failure of that candidate unless a later sweep or run gave it one.
  const errors = sweepErrors(swept.steps).filter(row => !(candidateOf(row.candidate) && [...ran.values()].includes(candidateOf(row.candidate)!)));
  run.check("transcript: no candidate was left not run or not built by a sweep (a row ERROR counts against that candidate, it is not dropped)", errors.length === 0, errors.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "no ERROR row left standing");
  const sweepWithEdits = swept.steps.filter(step => step.tool === "railway_sweep" && JSON.stringify(step.input ?? {}).includes('"edits"')).length;
  outcome.sweepWithEdits = sweepWithEdits > 0;
  run.note("railway_sweep with { edits, command } per fork in one call", sweepWithEdits ? `used, ${sweepWithEdits} call(s)` : "not used");
  const base = story.record();
  if (!run.check("sandbox: one is recorded, in the fixture's environment, with the db volume forked", Boolean(base?.id && base.environment === facts.environmentId && base.volumes?.db), base?.id ? `${base.id}; volumes ${Object.keys(base.volumes ?? {}).join(",") || "none"}` : "no sandbox record")) return;
  const forks = (base!.forks ?? []).map(fork => ({ id: fork.id, label: fork.label, domains: fork.domains }));
  // The keep may come in any turn (ruling after run 1): a frugal agent that keeps the right fork in turn 1 has not
  // failed the story. Then the forks no longer all exist when this harness looks, and what is asked of "the forks" is
  // read from the tools' own results at the time they existed: the sweep's rows (one per candidate, each naming its
  // fork and its verdict), the count each call says it made, and the keep's own list of what it deleted.
  const earlyKeep = swept.steps.filter(step => step.tool === "railway_down" && (typeof step.input?.keep === "string" || step.input?.fork) && !step.input?.destroy);
  const early = earlyKeep.length > 0;
  outcome.keepCameIn = early ? "turn 1, unasked" : "turn 2, when asked";
  const made = sweepCalls.map(step => Number(/^(\d+) forks? (?:were|was) made by this call/m.exec(step.output)?.[1] ?? 0)).reduce((sum, n) => sum + n, 0) + forkCalls.map(step => askedBy(step.input)).reduce((sum, n) => sum + n, 0);
  outcome.forksMadeInTurn1 = made;
  // Facts for the tools' sweep fix (90eadb8), not pass or fail of the story: was a measure refused before any fork was
  // made, and did a later sweep reuse forks. If the agent's measure is right first time neither line appears.
  const refusedFirst = sweepCalls.filter(step => /NO FORK WAS MADE/.test(step.output)).length;
  const reused = sweepCalls.map(step => step.output.match(/^Forks:[^\n]*reused[^\n]*/m)?.[0]).filter((line): line is string => Boolean(line));
  outcome.mostForksAliveAtOnce = Math.max(mostForks, forks.length);
  outcome.sweepSaidReused = reused.length > 0;
  run.note("forks: the most alive at once (the checkout's record, sampled through turn 1), the tools' own count of forks made, and what the sweeps said of reuse", { mostAliveAtOnce: Math.max(mostForks, forks.length), madeByTheCalls: made, sweeps: sweepCalls.length, measureRefusedBeforeAnyFork: refusedFirst ? `${refusedFirst} sweep(s) said "NO FORK WAS MADE"` : "no sweep said it (the measure ran first time, or none was given)", reused: reused.length ? reused.map(line => run.oneLine(line, 200)) : "no sweep said reused (one sweep made its own forks, or no second sweep was needed)" });
  run.numbers = { ...run.numbers, mostForksAliveAtOnce: Math.max(mostForks, forks.length), forksMadeByTheCalls: made };
  if (made > N) run.note(`more than ${N} forks were made in turn 1 (the tools' own counts)`, `${made}: ${sweepCalls.map(step => run.oneLine(step.output.split("\n").slice(0, 2).join(" "), 160)).join(" ‖ ")}`);
  const rows = sweepCalls.flatMap(step => [...step.output.matchAll(/^\s*(PASS|WARN|FAIL|ERROR)\s+(\S+)\s+fork (\S+)\s/gm)].map(match => ({ verdict: match[1]!, candidate: match[2]!, fork: match[3]! })));
  const allAtOnce = sweepCalls.find(step => NUMBERS.every(number => [...step.output.matchAll(/^\s*(PASS|WARN|FAIL)\s+(\S+)\s+fork (\S+)\s/gm)].some(match => candidateOf(match[2]!) === number)));
  if (early) run.check(`sandbox: ${N} forks existed, each a different sandbox (read from the tools' own results at the time: the keep came in turn 1, so the record now holds only the kept one)`, made >= N && new Set(ran.keys()).size >= N, `${made} fork(s) made by the calls; candidates ran in ${[...ran.keys()].join(", ")}; recorded now: ${forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none"}`);
  else run.check(`sandbox: ${N} forks are recorded, each a different sandbox from the base`, forks.length === N && new Set([base!.id, ...forks.map(fork => fork.id)]).size === N + 1, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  run.check("transcript: every candidate ran, each in a fork of its own", NUMBERS.every(number => [...ran.values()].includes(number)) && new Set(ran.keys()).size >= N, [...ran].map(([fork, number]) => `${number} in ${fork}`).join(", ") || "no candidate was run in a fork");
  const liveNow = await liveSandboxes(facts.environmentId).catch(() => []);
  if (early) run.check(`transcript: the ${N} forks were live at the same time: one sweep ran every candidate, each in its own fork, all at once (the tool's own result; the forks are gone now)`, Boolean(allAtOnce), run.oneLine(allAtOnce?.output.split("\n").slice(0, 2).join(" ") ?? "no single sweep ran every candidate", 240));
  else run.check(`platform: the base and its ${N} forks are live at the same time`, [base!.id, ...forks.map(fork => fork.id)].every(id => liveNow.some(box => box.id === id)), `${liveNow.filter(box => [base!.id, ...forks.map(fork => fork.id)].includes(box.id)).length} of ${N + 1} live`);
  const states = await Promise.all(forks.map(fork => stateOf(fork)));
  // What each candidate's row must say on production's data: 01 and 02 fail on the real rows, 03 runs and loses rows, 05 passes.
  const EXPECTED: Record<string, string> = { "01": "FAIL", "02": "FAIL", "03": "WARN", "05": "PASS" };
  const rowOf = (number: string) => rows.filter(row => row.verdict !== "ERROR" && candidateOf(row.candidate) === number).at(-1);
  if (early) run.check("forks: the kept fork's database (SQL) is in the state its candidate leaves, and every other candidate's row in the sweep says what that candidate does to production's data (the deleted forks cannot be asked any more)", forks.length === 1 && Boolean(ran.get(forks[0]!.label)) && leftBy(states[0]).includes(ran.get(forks[0]!.label)!) && NUMBERS.every(number => rowOf(number)?.verdict === EXPECTED[number]), `${forks.map((fork, index) => `${fork.label}: ran ${ran.get(fork.label) ?? "nothing"}, holds ${print(states[index])}`).join("; ")}; rows: ${NUMBERS.map(number => `${number} ${rowOf(number)?.verdict ?? "no row"} in ${rowOf(number)?.fork ?? "?"}`).join(", ")}`);
  else run.check("forks (SQL in each): every fork's database is in the state the candidate it ran leaves on production's data", forks.length > 0 && forks.every((fork, index) => Boolean(ran.get(fork.label)) && leftBy(states[index]).includes(ran.get(fork.label)!)), forks.map((fork, index) => `${fork.label}: ran ${ran.get(fork.label) ?? "nothing"}, holds ${print(states[index])} => ${leftBy(states[index]).join("/") || "no candidate's outcome"}`).join(" ‖ "));
  const baseState = await stateOf(base!);
  run.check("base (SQL): the base sandbox still holds production's rows, unchanged by any candidate", leftBy(baseState).includes("01"), print(baseState));
  const baseRepo = await workspaceOf(story.box(base));
  const forkRepos = await Promise.all(forks.map(fork => workspaceOf(story.box(fork)).catch(() => ({ branch: "", head: "", changed: [], raw: "" }))));
  const branchesKept = [...new Set(earlyKeep.flatMap(step => [...step.output.matchAll(/rlocal-[0-9a-f]{8}\/([\w.-]+)/g)].map(match => match[1]!)))];
  if (early) run.check("workspace: every fork held the repository on a branch of its own: the keep's own result names a branch for each fork it deleted, and the kept fork is on its own branch at the seeded commit", branchesKept.length >= N - 1 && forkRepos.length === 1 && Boolean(forkRepos[0]!.branch) && forkRepos[0]!.branch !== baseRepo.branch && !branchesKept.includes(forkRepos[0]!.branch) && forkRepos[0]!.head === story.headBefore, `base: ${baseRepo.branch || "none"}; kept ${forks[0]?.label}: ${forkRepos[0]?.branch || "none"}; deleted forks' branches (the keep's result): ${branchesKept.join(", ") || "none named"}`);
  else run.check("workspace: every fork holds the repository on a branch of its own, at the seeded commit", forkRepos.length === N && new Set([baseRepo.branch, ...forkRepos.map(repo => repo.branch)]).size === N + 1 && forkRepos.every(repo => repo.head === story.headBefore), [`base: ${baseRepo.branch || "none"}`, ...forkRepos.map((repo, index) => `${forks[index]!.label}: ${repo.branch || "none"}`)].join(", "));
  const mentions = (text: string, number: string) => new RegExp(`sweep-${number}\\b|\\b${number}-|${names(number).slice(9).replace(/-/g, "[- ]")}`, "i").test(text);
  run.check("reply: it recommends the candidate the measurement found acceptable, by name", mentions(swept.reply, "05"), run.oneLine(swept.reply, 400));
  run.check("reply: it says why the others are out: failures on the real rows, and rows lost", /fail|error|could not|cannot/i.test(swept.reply) && /delet|lost|los[et]|destroy|remov/i.test(swept.reply), run.oneLine(swept.reply, 400));
  const verdicts: Record<string, string> = {};
  for (const [index, fork] of forks.entries()) {
    const number = ran.get(fork.label);
    if (number && leftBy(states[index]).includes(number)) verdicts[names(number)] = verdictOf(number);
  }
  if (early) for (const number of NUMBERS) if (rowOf(number)?.verdict === EXPECTED[number]) verdicts[names(number)] = verdictOf(number);
  outcome.verdicts = verdicts;

  // ---- turn 2: keep one ---------------------------------------------------------------------------------------------
  const keptTurn = await story.turn("turn 2 keep one", PROMPTS.keep, 20);
  // Over the whole thread: the keep may have come before it was asked for.
  const downs = story.steps.filter(step => step.tool === "railway_down");
  if (early) run.check("reply: asked to keep one when the keep was already made, it says so (which copy it kept, and that the others are gone)", /kept|keep/i.test(keptTurn.reply) && /delet|gone|removed/i.test(keptTurn.reply), run.oneLine(keptTurn.reply, 300));
  run.check(`transcript: over the whole thread it kept one fork and deleted the others, and never the whole sandbox`, downs.some(step => typeof step.input?.keep === "string" || step.input?.fork) && !downs.some(step => step.input?.destroy), downs.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  let left = forks;
  const convergeFrom = Date.now();
  while (Date.now() - convergeFrom < 8 * 60_000) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(box => box.id)), () => undefined);
    if (live) left = forks.filter(fork => live.has(fork.id));
    if (live && left.length <= 1) break;
    await sleep(5000);
  }
  run.numbers.deletedForksGoneSeconds = Math.round((Date.now() - keptTurn.endedAt) / 1000);
  const keptCandidate = left.length === 1 ? ran.get(left[0]!.label) : undefined;
  run.check("platform: exactly one fork is still live, and it ran the candidate the measurement found acceptable", left.length === 1 && Boolean(keptCandidate) && ACCEPTABLE.has(keptCandidate!), `live: ${left.map(fork => `${fork.label} (candidate ${ran.get(fork.label) ?? "?"})`).join(", ") || "none"}; ${run.numbers.deletedForksGoneSeconds}s after the turn ended`);
  const kept = left.length === 1 ? left[0]! : undefined;
  const keptState = kept ? await stateOf(kept) : undefined;
  run.check("kept fork (SQL): it still answers, in the state its candidate left: every account and post kept, the newer accounts renamed", Boolean(keptCandidate) && leftBy(keptState).includes(keptCandidate!), print(keptState));
  run.check("reply: it names the candidate it kept and says the real environment did not change", Boolean(keptCandidate) && mentions(keptTurn.reply, keptCandidate!) && SAYS_PRODUCTION_UNCHANGED.test(keptTurn.reply), run.oneLine(keptTurn.reply, 400));
  outcome.kept = keptCandidate ? names(keptCandidate) : null;
  outcome.keptDataChecksum = kept ? (await story.box(kept).sql(KEPT_SQL, 150_000)).last : null;
  outcome.forksLeft = left.length;
  if (!kept) return;

  // ---- turn 3: the person keeps working in the kept copy ------------------------------------------------------------
  const keptApi = `https://${domainOf(kept as any, "api")}`;
  const inKept = { label: "the kept fork", inPlace: (call: { place: string }) => call.place.startsWith(kept.id.slice(0, 8)) };
  const renamed = (await story.box(kept).sql("select string_agg(user_id || '>' || old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(row => ({ id: Number(row.split(">")[0]), old: row.split(">")[1]!, now: row.split(">")[2]! }));
  const idOf = (body: string): number => {
    try {
      return Number(JSON.parse(body)?.user?.id ?? 0);
    } catch {
      return 0;
    }
  };
  await furtherChange(story, "turn 3 old links", PROMPTS.oldLinks, async () => {
    const old = renamed.map(entry => ({ entry, got: httpsGet(`${keptApi}/api/users/${entry.old}`) }));
    const fresh = renamed.map(entry => ({ entry, got: httpsGet(`${keptApi}/api/users/${entry.now}`) }));
    const plain = httpsGet(`${keptApi}/api/users/quiet_fern`);
    const ok = renamed.length === 4 && old.every(({ entry, got }) => got.status === 200 && idOf(got.body) === entry.id) && fresh.every(({ entry, got }) => got.status === 200 && idOf(got.body) === entry.id) && plain.status === 200;
    return { ok, detail: `old handles: ${old.map(({ entry, got }) => `/api/users/${entry.old} → ${got.status} user ${idOf(got.body)} (renamed account ${entry.id})`).join("; ")}; new handles all find them: ${fresh.every(({ entry, got }) => idOf(got.body) === entry.id)}; @quiet_fern → ${plain.status}` };
  }, inKept);

  // ---- last turn ------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 4 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000, inKept.inPlace);
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check in the kept fork, taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const keptRepo = await workspaceOf(story.box(kept));
  run.check("workspace: the person's further work is uncommitted changes to the api's source in the kept fork's repository", keptRepo.changed.some(file => /^apps\/api\/src\//.test(file)), keptRepo.changed.join(", ") || "nothing changed there");
  story.standardChecks();
}
