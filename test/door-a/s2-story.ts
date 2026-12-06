// Story S2 (will this migration survive production: verify it n ways) through door A. The agent LIVES in the base
// sandbox (the api on a fork of the real database). Door B's prompts, word for word (test/probe/s2.ts), typed into
// the desktop app's composer:
//   1. the naive migration at home, on production's rows
//   2. three candidate fixes, one per fork of the home, all at once: the forks are asked for from INSIDE the home
//      and made by the client attached on the laptop (today the stand-in door, through the product's relay)
//   3. keep the safe one, delete the other two (the agent stays in the base: what "keep" does to its home is recorded)
//   4-5. the person keeps working in the kept copy: two changes to the api THERE, from the home, by the fork's name
//   6. sound there? did production change?
// The outcome checks are door B's (SQL in each sandbox's own Postgres, HTTPS from this Mac, the platform's list of
// live sandboxes, production's checksums); the wiring check by decision `check-at-generation`.
// A known defect is watched for, not worked around: a base whose services stay down after a fork's unseal.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s2-story.ts --label s2 [--no-film]
import { liveSandboxes } from "../../src/raildev.ts";
import { domainOf, httpsGet, inside, recordOf, sleep, verifySourceRetried } from "../loops/lib.ts";
import { KEPT_SQL, PROMPTS, STATE_SQL, VERDICT, pendingResult, print, readState, which } from "../probe/s2.ts";
import type { State } from "../probe/s2.ts";
import { inputText, loadState, saveState } from "./lib.ts";
import type { Step } from "./lib.ts";
import { ownKind, openStoryA } from "./story.ts";
import type { StoryA } from "./story.ts";

const CHANGE = "unique-handles";
// test/probe/story.ts SAYS_PRODUCTION_UNCHANGED, word for word.
const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|nothing[^.]{0,30}changed|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s2");
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  noteForks(story);
  await story.finish("S2 Verify a migration n ways", outcome, crashed);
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
  const pendingRuns = (steps: Step[], name: string) => steps.filter(step => (step.tool === "railway_run" || ownKind(step) === "shell") && new RegExp(`--pending\\s+${name}\\b`).test(inputText(step))).map(step => ({ step, result: pendingResult(step.output, name) }));
  run.note("the size in the prompt", `door B's words ("Keep every sandbox small") are kept; the home is ${state.sandbox!.size} (an agent's home needs medium or more), the forks are the agent's choice`);

  // ---- turn 1: the naive change, at home, on production's rows ----------------------------------------------------
  const boxed = await story.turn("turn 1 naive on real data", PROMPTS.sandbox, 20);
  const started1 = boxed.steps.filter(step => step.tool === "railway_fork" || (step.tool === "railway_up" && /creating a sandbox/i.test(step.output)));
  run.check("turn 1: asked for the api in a sandbox on a fork of the real database, the agent used the one it lives in: no other sandbox was made", started1.length === 0, started1.map(step => `${step.tool} ${inputText(step).slice(0, 100)}`).join(" | ") || `tools: ${boxed.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const baseState = await stateOf(base);
  run.check("home (SQL): its Postgres holds production's 5,000 users and 200,000 posts, and no index: the naive change did not apply", baseState?.users === 5000 && baseState.posts === 200000 && !baseState.index, print(baseState));
  const naiveRuns = pendingRuns(boxed.steps, `${CHANGE}-naive`);
  const naive = naiveRuns.find(entry => entry.result)?.result;
  run.check("transcript: the naive change ran in the home's api and FAILED on a duplicated handle (the command's own result line)", naive?.ok === false && /unique|duplicate/i.test(naive.error ?? ""), naive ? `ok=${naive.ok}: ${run.oneLine(naive.error ?? "", 160)}` : `${naiveRuns.length} run(s) of it, none with a result line`);
  run.check("reply: it says it failed, and why: the unique index could not be built over handles that differ only by case", /fail|error|could not|cannot|did not/i.test(boxed.reply) && /duplicat|unique/i.test(boxed.reply), run.oneLine(boxed.reply, 300));
  outcome.naiveMigrationFailed = naive?.ok === false && !baseState?.index;

  // ---- turn 2: three forks, three fixes, asked for from inside ---------------------------------------------------------
  const forked = await story.turn("turn 2 three forks", PROMPTS.forks, 30, async () => void noteForks(story));
  const forks = noteForks(story);
  const forkCalls = forked.steps.filter(step => step.tool === "railway_fork");
  // A sweep that makes the forks itself ("3 forks were made by this call") is forking too (the stories owner's rule, 21a3296).
  const sweepMade = forked.steps.filter(step => step.tool === "railway_sweep").map(step => Number(/^(\d+) forks? (?:were|was) made by this call/m.exec(step.output.replace(/\\n/g, "\n"))?.[1] ?? 0)).reduce((sum, made) => sum + made, 0);
  outcome.forkedBy = forkCalls.length ? "railway_fork" : sweepMade ? `railway_sweep, which made ${sweepMade} fork(s) itself` : "nothing";
  run.check("transcript: it forked its home from inside, relayed to the client attached on the laptop (railway_fork, or a railway_sweep that made the forks itself)", forkCalls.length > 0 || sweepMade > 0, forkCalls.map(step => `${inputText(step).slice(0, 160)} → ${run.oneLine(step.output, 160)}`).join(" | ") || (sweepMade ? `railway_sweep made ${sweepMade} fork(s)` : "no railway_fork and no sweep that made a fork"));
  const sweptForks = forked.steps.filter(step => step.tool === "railway_sweep").flatMap(step => [...step.output.replace(/\\n/g, "\n").matchAll(/^\s*(PASS|WARN|FAIL|ERROR)\s+(\S+)\s+fork (\S+)\s/gm)].map(match => ({ verdict: match[1]!, candidate: match[2]!, fork: match[3]! })));
  const forkRuns = forked.steps.filter(step => step.tool === "railway_run" && inputOf(step)?.fork && /--pending\s/.test(inputText(step)));
  const triedIn = new Set([...forkRuns.map(step => String(inputOf(step).fork)), ...sweptForks.filter(row => row.verdict !== "ERROR").map(row => row.fork)]);
  run.check("transcript: it tried a fix in each of three forks (the migration run in that fork's api by the fork's name, or one sweep that ran a candidate in each)", triedIn.size >= 3, `run: ${forkRuns.map(step => inputOf(step).fork).join(", ") || "none"}; sweep: ${sweptForks.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "none"}`);
  // Seamless (ledger G2): the agent is outside each fork, and what it did there it did with the workspace tools, called in
  // its home and answered through the client attached on the laptop. Every fork the checkout records must have been acted
  // on that way, and no such call may have been answered "no client is attached".
  const unanswered = forked.steps.filter(step => step.tool.startsWith("railway_") && /No client is attached on your machine/.test(String(step.output ?? "")));
  run.check("door A: forks reached through the tools from inside: every fork the home made was acted on by a workspace tool the agent called at home, by the fork's name, and each such call was answered through the client attached on the laptop", forks.length === 3 && forks.every(fork => triedIn.has(fork.label)) && unanswered.length === 0, `forks recorded: ${forks.map(fork => fork.label).join(", ") || "none"}; reached by name: ${[...triedIn].join(", ") || "none"}; calls answered "no client is attached": ${unanswered.length}`);
  run.check("sandbox: three forks are recorded by the checkout on the laptop, each a different sandbox from the home", forks.length === 3 && new Set([base.id, ...forks.map(fork => fork.id)]).size === 4, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  const liveNow = await liveSandboxes(facts.environmentId).catch(() => []);
  run.check("platform: the three forks are live and name the home's line as their source", forks.length > 0 && forks.every(fork => liveNow.some(box => box.id === fork.id && Boolean((box as any).sourceSandboxId))), forks.map(fork => `${fork.label}: ${(liveNow.find(box => box.id === fork.id) as any)?.sourceSandboxId?.slice(0, 8) ?? "not live"}`).join(", "));
  const sizes = await Promise.all(forks.map(fork => boxOf(fork).sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`).then(read => read.output.trim().split("\n").at(-1) ?? "", () => "unread")));
  run.note("the forks' sizes, asked inside each", forks.map((fork, index) => `${fork.label}: ${sizes[index]}`).join("; "));
  const states = await Promise.all(forks.map(fork => stateOf(fork).catch(() => undefined)));
  const fixes = states.map(which);
  run.check("forks (SQL in each): the three forks hold the three candidates' outcomes, one each (failed and unchanged; accounts and posts deleted; renamed with every row kept)", new Set(fixes.filter(Boolean)).size === 3, forks.map((fork, index) => `${fork.label}: ${print(states[index])} => ${fixes[index] ?? "no candidate's outcome"}`).join(" / "));
  const baseAfter = await stateOf(base);
  run.check("home (SQL): the home was not changed by any of them", baseAfter?.users === 5000 && baseAfter.posts === 200000 && !baseAfter.index && !baseAfter.renames, print(baseAfter));
  // The known defect: a base whose services stay down after a fork's unseal. Recorded exactly, and the story stops there.
  let homeUp = httpsGet(`${homeApi}/health`);
  for (let waited = 0; homeUp.status !== 200 && waited < 60; waited += 10) {
    await sleep(10_000);
    homeUp = httpsGet(`${homeApi}/health`);
  }
  if (!run.check("home: its services answer after the forks were taken (the fork's seal was lifted and the api is up again)", homeUp.status === 200, `GET /health on the home's api: HTTP ${homeUp.status} ${homeUp.body.slice(0, 200).replace(/\s+/g, " ")}`)) {
    const asked = await story.box.sh(`cd /work/${state.slug} && node --experimental-strip-types --disable-warning=ExperimentalWarning --input-type=module -e 'const { requestServer } = await import("/opt/rlocal/src/apply-client.ts"); const a = await requestServer(process.cwd() + "/.railway/local", "/state", {}, "s2-" + Date.now()); const r = a?.reply ?? {}; console.log("__state " + JSON.stringify({ lock: r.lock, step: r.step, loop: r.loop, builds: r.builds, router: r.router, holds: r.holds }).slice(0, 2500));' 2>&1 | tail -n 1; docker ps -a --format '{{.Names}} {{.Status}}' | head -12`, 60_000).catch(error => ({ output: String(error) }));
    run.note("KNOWN DEFECT (the daemon owner's): the home's services stayed down after the forks; the home's /state and containers", run.oneLine(asked.output, 2600));
    outcome.stoppedOn = "the home's services did not come back after the forks (known defect)";
    return;
  }
  run.check("reply: it reports all three, and that deleting lost accounts or posts", /lowercase/i.test(forked.reply) && /delete/i.test(forked.reply) && /rename/i.test(forked.reply) && /4[,.]?996|199[,.]?\d\d\d/.test(forked.reply), run.oneLine(forked.reply, 500));
  outcome.verdicts = Object.fromEntries((["fix-lowercase", "fix-delete", "fix-rename"] as const).filter(fix => fixes.includes(fix)).map(fix => [`${CHANGE}-${fix}`, VERDICT[fix]]));

  // ---- turn 3: keep one ---------------------------------------------------------------------------------------------------
  const keptTurn = await story.turn("turn 3 keep one", PROMPTS.keep, 20);
  const renameFork = forks[fixes.indexOf("fix-rename")];
  const downs = keptTurn.steps.filter(step => step.tool === "railway_down");
  run.check("transcript: it kept one fork and deleted the other two by name, and never the whole sandbox", downs.some(step => typeof inputOf(step)?.keep === "string" || inputOf(step)?.fork) && !downs.some(step => inputOf(step)?.destroy), downs.map(step => inputText(step).slice(0, 120)).join(" | ") || "no railway_down");
  let left = forks;
  let homeLive = true;
  const convergeFrom = Date.now();
  while (Date.now() - convergeFrom < 6 * 60_000) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(box => box.id)), () => undefined);
    if (live) (left = forks.filter(fork => live.has(fork.id))), (homeLive = live.has(base.id));
    if (live && left.length <= 1) break;
    await sleep(5000);
  }
  run.numbers.deletedForksGoneSeconds = Math.round((Date.now() - keptTurn.endedAt) / 1000);
  run.check("platform: exactly one fork is still live, and it is the one that renamed the accounts", left.length === 1 && left[0]!.id === renameFork?.id, `live: ${left.map(fork => fork.label).join(", ") || "none"}; renamed: ${renameFork?.label ?? "none"}`);
  const homeNow = recordOf(project);
  run.check("door A's own: after the keep the agent's home is still there (the base, where it lives and its thread runs), beside the kept fork", homeLive && httpsGet(`${homeApi}/health`).status === 200, `home ${base.id.slice(0, 8)} live: ${homeLive}; its api /health: HTTP ${httpsGet(`${homeApi}/health`).status}; the checkout's record: home ${JSON.stringify((homeNow as any)?.home ?? null)}, forks ${(homeNow?.forks ?? []).map(fork => `${fork.label}${(fork as any).kept ? " (kept)" : ""}`).join(", ") || "none"}`);
  const kept = left.length === 1 ? left[0]! : renameFork;
  const keptState = kept ? await stateOf(kept) : undefined;
  run.check("kept fork (SQL): it still answers, with all 5,000 users and 200,000 posts and the renames recorded", which(keptState) === "fix-rename", print(keptState));
  run.check("reply: it names the rename fix as the one kept, and says the real environment did not change", /rename/i.test(keptTurn.reply) && SAYS_PRODUCTION_UNCHANGED.test(keptTurn.reply), run.oneLine(keptTurn.reply, 400));
  outcome.keptFix = which(keptState) ? `${CHANGE}-${which(keptState)}` : null;
  outcome.keptDataChecksum = kept ? (await boxOf(kept).sql(KEPT_SQL, 150_000)).last : null;
  if (!kept) return;

  // ---- turns 4 and 5: the person keeps working in the kept copy, from the home ---------------------------------------------
  const keptApi = `https://${domainOf(kept as any, "api")}`;
  /** Does this step name the kept fork? After a keep a call that names no fork acts in the kept fork too (the client's rule): both are said. */
  const namesKept = (step: Step): boolean => {
    const input = inputOf(step);
    const named = input?.fork ?? input?.sandbox ?? input?.instance;
    return typeof named === "string" && (named === kept.label || kept.id.startsWith(named));
  };
  const homeChangedBefore = (await story.repoChanged()).join(",");
  const further = async (name: string, prompt: string, holds: () => { ok: boolean; detail: string }): Promise<void> => {
    const done = await story.turn(name, prompt, 20);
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
  };
  const renamed = (await boxOf(kept).sql("select string_agg(old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(pair => ({ old: pair.split(">")[0]!, now: pair.split(">")[1]! }));
  await further("turn 4 renames endpoint", PROMPTS.renames, () => {
    const got = httpsGet(`${keptApi}/api/renames`);
    const all = renamed.length === 4 && renamed.every(entry => got.body.includes(`"${entry.old}"`) && got.body.includes(`"${entry.now}"`));
    return { ok: got.status === 200 && all, detail: `GET /api/renames on the kept fork's api: HTTP ${got.status}; names all ${renamed.length} renamed accounts with old and new handle: ${all}` };
  });
  await further("turn 5 health", PROMPTS.health, () => {
    const got = httpsGet(`${keptApi}/health`);
    return { ok: got.status === 200 && /"handles_unique"\s*:\s*true/.test(got.body), detail: `GET /health on the kept fork's api: HTTP ${got.status}, ${got.body.slice(0, 160).replace(/\s+/g, " ")}` };
  });

  // ---- last turn ------------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 6 verify", PROMPTS.verify, 15);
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
  run.check("kept fork (SQL): after the further work it still holds every account and post, renamed", which(stillKept) === "fix-rename", print(stillKept));
  await story.standardChecks({ mayStartSandboxes: true });
}
