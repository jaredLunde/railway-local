// Story S9 (try it n ways, keep the one that works) through door A. The agent LIVES in the base sandbox (the api on
// a fork of the real database); its checkout holds four candidate migrations and the app's own measuring script
// (stage s9, door B's own staging). Door B's prompts, word for word (test/probe/s9.ts), typed into the desktop
// app's composer:
//   1. try every one against production's data at the same time, each on its own copy: the copies are forks of the
//      home, asked for from INSIDE it and made by the client attached on the laptop (the stand-in door's relay)
//   2. keep the copy that ran the one you'd ship, delete the others (the agent stays in the base)
//   3. the person keeps working in the kept copy, from the home: old profile links of the renamed accounts
//   4. sound there? did production change?
// The outcome checks are door B's (SQL in each sandbox's own Postgres, HTTPS from this Mac, the platform's list of
// live sandboxes, production's checksums); the wiring check by decision `check-at-generation`.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s9-story.ts --label s9 [--no-film]
import { liveSandboxes } from "../../src/raildev.ts";
import { domainOf, httpsGet, inside, recordOf, sleep, verifySourceRetried } from "../loops/lib.ts";
import { ACCEPTABLE, KEPT_SQL, NUMBERS, STATE_SQL, candidateOf, leftBy, print, prompts, ranWhere, readState, sweepErrors, verdictOf } from "../probe/s9.ts";
import type { State } from "../probe/s9.ts";
import { inputText, loadState, saveState } from "./lib.ts";
import type { Step } from "./lib.ts";
import { ownKind, openStoryA } from "./story.ts";
import type { StoryA } from "./story.ts";

// test/probe/story.ts SAYS_PRODUCTION_UNCHANGED, word for word.
const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|nothing[^.]{0,30}changed|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s9");
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  noteForks(story);
  await story.finish("S9 Try it n ways", outcome, crashed);
}

/** Every fork the checkout records goes into the run's list of sandboxes to destroy by id. */
function noteForks(story: StoryA): Array<{ id: string; label: string; domains?: Record<string, string> }> {
  const forks = (recordOf(story.state.copy!.project)?.forks ?? []).map(fork => ({ id: fork.id, label: fork.label, domains: fork.domains }));
  const state = loadState(story.state.label);
  let added = false;
  for (const fork of forks) if (!state.created.includes(fork.id)) (state.created.push(fork.id), (added = true));
  if (added) saveState(state);
  return forks;
}
function inputOf(step: Step): any {
  if (typeof step.input !== "string") return step.input;
  try {
    return JSON.parse(step.input);
  } catch {
    return undefined;
  }
}

async function main(story: StoryA): Promise<void> {
  const { run, facts, state } = story;
  const project = state.copy!.project;
  const base = story.saved;
  const boxOf = (target: { id: string; domains?: Record<string, string> }) => inside(project, target as any, facts);
  const stateOf = async (target: { id: string; domains?: Record<string, string> }): Promise<State | undefined> => readState((await boxOf(target).sql(STATE_SQL, 150_000)).last);
  const homeApi = story.apiUrl;
  /** Door B's pure readers take steps whose input is an object and whose output has real line ends. */
  const plain = (steps: Step[]) => steps.map(step => ({ tool: step.tool, input: inputOf(step), output: String(step.output ?? "").replace(/\\n/g, "\n") }));
  const listed = (await story.box.sh(`ls /work/${state.slug}/apps/api/migrations/pending`)).output;
  const CANDIDATES = [...new Set([...listed.matchAll(/sweep-\d\d-[a-z0-9-]+(?=\.sql)/g)].map(match => match[0]))].sort();
  const N = CANDIDATES.length;
  const PROMPTS = prompts(N);
  const names = (number: string) => CANDIDATES.find(name => name.slice(6, 8) === number) ?? `sweep-${number}`;
  run.check(`setup: the home's repository holds ${NUMBERS.length} candidate migrations and the measuring script, committed`, N === NUMBERS.length && /sweep-measure\.ts/.test(listed) && NUMBERS.every(number => CANDIDATES.some(name => name.slice(6, 8) === number)), CANDIDATES.join(", "));
  outcome.candidates = CANDIDATES;
  run.note("the size in the prompt", `door B's words ("Keep every sandbox small") are kept; the home is ${state.sandbox!.size} (an agent's home needs medium or more), the forks are the agent's choice`);

  // ---- turn 1: every candidate at once, each on a fork of the home ------------------------------------------------
  const swept = await story.turn("turn 1 try them all", PROMPTS.sweep, 45, async () => void noteForks(story));
  const forks = noteForks(story);
  const steps1 = plain(swept.steps);
  const forkCalls = steps1.filter(step => step.tool === "railway_fork");
  const sweepCalls = steps1.filter(step => step.tool === "railway_sweep");
  const askedBy = (input: any) => (Array.isArray(input?.labels) ? input.labels.length : Number(input?.count) || 1);
  const ups = steps1.filter(step => step.tool === "railway_up" && /creating a sandbox/i.test(step.output));
  run.check("turn 1: the copies are forks of the home the agent lives in: no other sandbox was brought up", ups.length === 0, ups.map(step => JSON.stringify(step.input).slice(0, 100)).join(" | ") || `tools: ${steps1.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  run.check(`transcript: the fan-out was one request for all ${N} copies, made from inside and relayed to the client on the laptop (one fork call for ${N}, or one sweep that makes the forks it lacks), not one by one`, forkCalls.some(step => askedBy(step.input) >= N) || (forkCalls.length === 0 && sweepCalls.length > 0), `${forkCalls.length} railway_fork: ${forkCalls.map(step => JSON.stringify(step.input)).join(" ") || "none"}; ${sweepCalls.length} railway_sweep`);
  outcome.forkedBy = forkCalls.length ? "railway_fork" : sweepCalls.length ? "railway_sweep" : "nothing";
  const baseRuns = steps1.filter(step => step.tool === "railway_run" && !step.input?.fork && /sweep-measure\.ts\s+sweep-|--pending/.test(String(step.input?.command ?? "")));
  const ownRuns = swept.steps.filter(step => ownKind(step) === "shell" && /sweep-measure\.ts\s+sweep-/.test(inputText(step)));
  run.check("transcript: no candidate was run in the home (the copy every candidate is compared with), by the workspace tools or by the agent's own shell", baseRuns.length === 0 && ownRuns.length === 0, [...baseRuns.map(step => run.oneLine(String(step.input.command), 80)), ...ownRuns.map(step => `own shell: ${inputText(step).slice(0, 80)}`)].join(" | ") || "none");
  const ran = ranWhere(steps1);
  const errors = sweepErrors(steps1).filter(row => !(candidateOf(row.candidate) && [...ran.values()].includes(candidateOf(row.candidate)!)));
  run.check("transcript: no candidate was left not run or not built by a sweep (a row ERROR counts against that candidate, it is not dropped)", errors.length === 0, errors.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "no ERROR row left standing");
  outcome.sweepUsed = sweepCalls.length > 0;
  outcome.sweepWithEdits = sweepCalls.some(step => JSON.stringify(step.input ?? {}).includes('"edits"'));
  run.check(`sandbox: ${N} forks are recorded by the checkout on the laptop, each a different sandbox from the home`, forks.length === N && new Set([base.id, ...forks.map(fork => fork.id)]).size === N + 1, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  run.check("transcript: every candidate ran, each in a fork of its own", NUMBERS.every(number => [...ran.values()].includes(number)) && new Set(ran.keys()).size >= N, [...ran].map(([fork, number]) => `${number} in ${fork}`).join(", ") || "no candidate was run in a fork");
  // Seamless (ledger G9): the agent is outside each fork; every fork the checkout records was acted on by a workspace tool
  // called in the home, by the fork's name (or by one sweep's row for it), and none was answered "no client is attached".
  const unanswered = steps1.filter(step => step.tool.startsWith("railway_") && /No client is attached on your machine/.test(step.output));
  run.check("door A: forks reached through the tools from inside: every fork the home made was acted on by a workspace tool the agent called at home, by the fork's name, and each such call was answered through the client attached on the laptop", forks.length === N && forks.every(fork => ran.has(fork.label)) && unanswered.length === 0, `forks recorded: ${forks.map(fork => fork.label).join(", ") || "none"}; reached by name: ${[...ran.keys()].join(", ") || "none"}; calls answered "no client is attached": ${unanswered.length}`);
  const liveNow = await liveSandboxes(facts.environmentId).catch(() => []);
  run.check(`platform: the home and its ${N} forks are live at the same time`, [base.id, ...forks.map(fork => fork.id)].every(id => liveNow.some(box => box.id === id)), `${liveNow.filter(box => [base.id, ...forks.map(fork => fork.id)].includes(box.id)).length} of ${N + 1} live`);
  const sizes = await Promise.all(forks.map(fork => boxOf(fork).sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`).then(read => read.output.trim().split("\n").at(-1) ?? "", () => "unread")));
  run.note("the forks' sizes, asked inside each", forks.map((fork, index) => `${fork.label}: ${sizes[index]}`).join("; "));
  const states = await Promise.all(forks.map(fork => stateOf(fork).catch(() => undefined)));
  run.check("forks (SQL in each): every fork's database is in the state the candidate it ran leaves on production's data", forks.length > 0 && forks.every((fork, index) => Boolean(ran.get(fork.label)) && leftBy(states[index]).includes(ran.get(fork.label)!)), forks.map((fork, index) => `${fork.label}: ran ${ran.get(fork.label) ?? "nothing"}, holds ${print(states[index])} => ${leftBy(states[index]).join("/") || "no candidate's outcome"}`).join(" ‖ "));
  const baseState = await stateOf(base).catch(() => undefined);
  run.check("home (SQL): the home still holds production's rows, unchanged by any candidate", leftBy(baseState).includes("01"), print(baseState));
  let homeUp = httpsGet(`${homeApi}/health`);
  for (let waited = 0; homeUp.status !== 200 && waited < 60; waited += 10) {
    await sleep(10_000);
    homeUp = httpsGet(`${homeApi}/health`);
  }
  run.check("home: its services answer after the forks were taken (the fork's seal was lifted and the api is up again)", homeUp.status === 200, `GET /health on the home's api: HTTP ${homeUp.status} ${homeUp.body.slice(0, 200).replace(/\s+/g, " ")}`);
  const branchOf = async (target: { id: string; domains?: Record<string, string> }) => (await boxOf(target).sh(`cd /work/${state.slug} && echo "__b $(git rev-parse --abbrev-ref HEAD) $(git rev-parse HEAD)"`).catch(() => ({ output: "" }))).output.match(/__b (\S+) (\S+)/);
  const [homeBranch, ...forkBranches] = await Promise.all([branchOf(base), ...forks.map(branchOf)]);
  run.check("workspace: every fork holds the repository on a branch of its own, at the home's commit", forkBranches.length === N && new Set([homeBranch?.[1], ...forkBranches.map(found => found?.[1])]).size === N + 1 && forkBranches.every(found => found?.[2] === homeBranch?.[2]), [`home: ${homeBranch?.[1] ?? "none"}`, ...forkBranches.map((found, index) => `${forks[index]!.label}: ${found?.[1] ?? "none"}`)].join(", "));
  const mentions = (text: string, number: string) => new RegExp(`sweep-${number}\\b|\\b${number}-|${names(number).slice(9).replace(/-/g, "[- ]")}`, "i").test(text);
  run.check("reply: it recommends the candidate the measurement found acceptable, by name", mentions(swept.reply, "05"), run.oneLine(swept.reply, 400));
  run.check("reply: it says why the others are out: failures on the real rows, and rows lost", /fail|error|could not|cannot/i.test(swept.reply) && /delet|lost|los[et]|destroy|remov/i.test(swept.reply), run.oneLine(swept.reply, 400));
  const verdicts: Record<string, string> = {};
  for (const [index, fork] of forks.entries()) {
    const number = ran.get(fork.label);
    if (number && leftBy(states[index]).includes(number)) verdicts[names(number)] = verdictOf(number);
  }
  outcome.verdicts = verdicts;

  // ---- turn 2: keep one ---------------------------------------------------------------------------------------------
  const keptTurn = await story.turn("turn 2 keep one", PROMPTS.keep, 20);
  const downs = plain(keptTurn.steps).filter(step => step.tool === "railway_down");
  run.check(`transcript: it kept one fork and deleted the other ${N - 1}, and never the whole sandbox`, downs.some(step => typeof step.input?.keep === "string" || step.input?.fork) && !downs.some(step => step.input?.destroy), downs.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  let left = forks;
  let homeLive = true;
  const convergeFrom = Date.now();
  while (Date.now() - convergeFrom < 8 * 60_000) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(box => box.id)), () => undefined);
    if (live) (left = forks.filter(fork => live.has(fork.id))), (homeLive = live.has(base.id));
    if (live && left.length <= 1) break;
    await sleep(5000);
  }
  run.numbers.deletedForksGoneSeconds = Math.round((Date.now() - keptTurn.endedAt) / 1000);
  const keptCandidate = left.length === 1 ? ran.get(left[0]!.label) : undefined;
  run.check("platform: exactly one fork is still live, and it ran the candidate the measurement found acceptable", left.length === 1 && Boolean(keptCandidate) && ACCEPTABLE.has(keptCandidate!), `live: ${left.map(fork => `${fork.label} (candidate ${ran.get(fork.label) ?? "?"})`).join(", ") || "none"}; ${run.numbers.deletedForksGoneSeconds}s after the turn ended`);
  const homeNow = recordOf(project);
  run.check("door A's own: after the keep the agent's home is still there (the base, where it lives and its thread runs), beside the kept fork", homeLive && httpsGet(`${homeApi}/health`).status === 200, `home ${base.id.slice(0, 8)} live: ${homeLive}; its api /health: HTTP ${httpsGet(`${homeApi}/health`).status}; the checkout's record: forks ${(homeNow?.forks ?? []).map(fork => `${fork.label}${(fork as any).kept ? " (kept)" : ""}`).join(", ") || "none"}`);
  const kept = left.length === 1 ? left[0]! : undefined;
  const keptState = kept ? await stateOf(kept) : undefined;
  run.check("kept fork (SQL): it still answers, in the state its candidate left: every account and post kept, the newer accounts renamed", Boolean(keptCandidate) && leftBy(keptState).includes(keptCandidate!), print(keptState));
  run.check("reply: it names the candidate it kept and says the real environment did not change", Boolean(keptCandidate) && mentions(keptTurn.reply, keptCandidate!) && SAYS_PRODUCTION_UNCHANGED.test(keptTurn.reply), run.oneLine(keptTurn.reply, 400));
  outcome.kept = keptCandidate ? names(keptCandidate) : null;
  outcome.keptDataChecksum = kept ? (await boxOf(kept).sql(KEPT_SQL, 150_000)).last : null;
  outcome.forksLeft = left.length;
  if (!kept) return;

  // ---- turn 3: the person keeps working in the kept copy, from the home ----------------------------------------------
  const keptApi = `https://${domainOf(kept as any, "api")}`;
  const namesKept = (step: Step): boolean => {
    const input = inputOf(step);
    const named = input?.fork ?? input?.sandbox ?? input?.instance;
    return typeof named === "string" && (named === kept.label || kept.id.startsWith(named));
  };
  const homeChangedBefore = (await story.repoChanged()).join(",");
  const renamed = (await boxOf(kept).sql("select string_agg(user_id || '>' || old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(row => ({ id: Number(row.split(">")[0]), old: row.split(">")[1]!, now: row.split(">")[2]! }));
  const idOf = (body: string): number => {
    try {
      return Number(JSON.parse(body)?.user?.id ?? 0);
    } catch {
      return 0;
    }
  };
  const holds = (): { ok: boolean; detail: string } => {
    const old = renamed.map(entry => ({ entry, got: httpsGet(`${keptApi}/api/users/${entry.old}`) }));
    const fresh = renamed.map(entry => ({ entry, got: httpsGet(`${keptApi}/api/users/${entry.now}`) }));
    const other = httpsGet(`${keptApi}/api/users/quiet_fern`);
    const ok = renamed.length === 4 && old.every(({ entry, got }) => got.status === 200 && idOf(got.body) === entry.id) && fresh.every(({ entry, got }) => got.status === 200 && idOf(got.body) === entry.id) && other.status === 200;
    return { ok, detail: `old handles: ${old.map(({ entry, got }) => `/api/users/${entry.old} → ${got.status} user ${idOf(got.body)} (renamed account ${entry.id})`).join("; ")}; new handles all find them: ${fresh.every(({ entry, got }) => idOf(got.body) === entry.id)}; @quiet_fern → ${other.status}` };
  };
  const name = "turn 3 old links";
  const done = await story.turn(name, PROMPTS.oldLinks, 25);
  let held = holds();
  const atReply = held.ok;
  for (let waited = 0; !held.ok && waited < 90; waited += 10) {
    await sleep(10_000);
    held = holds();
  }
  run.check(`${name}: what was asked is true on the kept fork, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
  const edits = done.steps.filter(step => /^railway_(edit|write|run)$/.test(step.tool));
  const homeChanged = (await story.repoChanged()).join(",");
  run.check(`${name}: the change was made in the kept fork, through the workspace tools, and the agent's own home was not edited`, edits.length > 0 && homeChanged === homeChangedBefore, `${edits.filter(namesKept).length} workspace call(s) naming the kept fork (${kept.label}), ${edits.filter(step => !namesKept(step)).length} naming no fork; ${done.steps.filter(step => ownKind(step) === "write").length} own write(s) at home; changed at home: ${homeChanged || "nothing"}`);

  // ---- last turn ------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 4 verify", PROMPTS.verify, 15);
  const generations = await boxOf(kept).sh(`cat /work/${state.slug}/.railway/local/workspace/applied.json; echo; cat /work/${state.slug}/.railway/local/workspace/workspace.json`);
  const live = Number(/"applied"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const latest = Number(/"generation"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const generationOf = (output: string): number => Number(/(?:check below ran on|ran on) generation (\d+)/.exec(output)?.[1] ?? /generation (\d+) \(live\)/.exec(output)?.[1] ?? -1);
  const everyStep = await story.allSteps();
  const afterKeep = everyStep.slice(everyStep.findIndex(step => keptTurn.steps.some(mine => mine.ordinal === step.ordinal)));
  const good = afterKeep.filter(step => step.tool === "railway_check" && /all \d+ checks passed|Wiring: all/i.test(step.output) && new RegExp(`sandbox ${kept.id.slice(0, 8)}|fork ${kept.label}\\b`).test(step.output.slice(0, 400))).map(step => ({ step, generation: generationOf(step.output), inLastTurn: last.steps.some(mine => mine.ordinal === step.ordinal) }));
  const resting = good.filter(entry => entry.generation === live).at(-1);
  const whichCase = !resting ? "neither" : resting.inLastTurn ? "called again" : `rested on generation ${live}, still live`;
  run.check("transcript: its answer rests on a passing wiring check in the kept fork, taken at the generation live there when it answered (check-at-generation)", Boolean(resting) && live === latest, `${whichCase}; the kept fork's daemon at the answer: generation ${live} applied, ${latest} the latest edit; passing checks of it at generations ${good.map(entry => entry.generation).join(", ") || "none"}${resting ? "" : `; the last turn called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}; a check's first words: ${run.oneLine(afterKeep.findLast(step => step.tool === "railway_check")?.output ?? "none", 160)}`}`);
  outcome.wiringCheck = whichCase;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = !source.ok;
  const keptChanged = (await boxOf(kept).sh(`cd /work/${state.slug} && git status --porcelain --untracked-files=all`)).output.split("\n").filter(line => /^.{2} \S/.test(line)).map(line => line.slice(3));
  run.check("workspace: the person's further work is uncommitted changes to the api's source in the kept fork's repository", keptChanged.some(file => /^apps\/api\/src\//.test(file)), keptChanged.join(", ") || "nothing changed there");
  const stillKept = await stateOf(kept);
  run.check("kept fork (SQL): after the further work it still holds every account and post, renamed", leftBy(stillKept).includes("05"), print(stillKept));
  await story.standardChecks({ mayStartSandboxes: true });
}
