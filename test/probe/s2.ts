// Story S2 through door B: "Will this migration survive production?" Verify a migration three ways.
//
// One real T3 Code thread on a copy of launchpad/ (the real app), the product's railway-dev server in
// workspace mode (test/probe/story.ts). The person's words are those of test/story/t3.ts (the old model's
// S2), without its pre-deploy instruction: a pending change is tried with the app's own command.
//   1. the naive migration, on a fork of the real database, in a sandbox
//   2. three candidate fixes, one per fork of that sandbox, all at once
//   3. keep the safe one, delete the other two
//   4-5. the person keeps working in the kept copy: two small changes to the api there, each checked from outside
//   6. "is the wiring still sound there, and did production change?"
// No tool name in any prompt. Every claim is checked from outside the thread: SQL in each sandbox's own
// Postgres, HTTPS from this Mac, the platform's list of live sandboxes, production's counts and checksums.
//
//   test/probe/story.sh s2            (takes the thread lock and a functional slot, films, waits for the film)
//   node --experimental-strip-types --use-system-ca test/probe/s2.ts [--model <slug>] [--keep]
import { liveSandboxes } from "../../src/raildev.ts";
import { domainOf, httpsGet, sleep, verifySourceRetried } from "../loops/lib.ts";
import type { Step } from "../loops/lib.ts";
import { SAYS_PRODUCTION_UNCHANGED, SIZE_NOTE, bringUpChecks, openStory, wiringAtGeneration, workspaceOf } from "./story.ts";
import type { Story, Turn } from "./story.ts";

const CHANGE = "unique-handles";
const HOW = "`bun run src/migrate.ts --pending <name> --json` in the api tries one and prints one line of JSON.";
export const PROMPTS = {
  sandbox: `There's a pending database migration in apps/api/migrations/pending: ${CHANGE}-naive (handles unique whatever their case). ${HOW} It passes on an empty database, so I don't trust that. Try it with just the api in a sandbox, on a fork of the real database from the environment, and tell me what the migration does there. Keep every sandbox small, I'm short on quota.`,
  forks: `There are three candidate fixes next to it: ${CHANGE}-fix-lowercase, ${CHANGE}-fix-delete and ${CHANGE}-fix-rename. Fork the sandbox three times and try one fix in each fork, all at the same time. For each one tell me: did it pass, and how many users and posts are there afterwards (the api's /api/status has the counts).`,
  keep: "Keep the fork whose fix is safe and delete the other two. Then tell me which one you kept, and whether anything in the real environment changed.",
  renames: "Carry on in the copy you kept. Add GET /api/renames to the api: the accounts that migration renamed, as JSON, each with its old and its new handle. Check it and give me the address.",
  health: "Also there: make the api's /health report handles_unique, true when the database has a unique index on lower(handle) and false when it does not. Look it up in the database, don't hard-code it. Check it.",
  verify: "Is the wiring still sound in the copy you kept, and did production change?",
};

// ---- what a candidate leaves behind (pure; tested in test/probe/story.test.ts) ---------------------------------------

export interface State {
  users: number;
  posts: number;
  index: boolean;
  renames: boolean;
}
export const STATE_SQL = `select (select count(*) from users where id <= 5000) || '|' || (select count(*) from posts where id <= 200000) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || coalesce(to_regclass('public.handle_renames')::text, '-')`;
export function readState(last: string): State | undefined {
  const row = last.trim().split("|");
  return row.length === 4 && /^\d+$/.test(row[0]!) ? { users: Number(row[0]), posts: Number(row[1]), index: row[2] === "1", renames: row[3] !== "-" } : undefined;
}
export const print = (state: State | undefined): string => (state ? `${state.users} users, ${state.posts} posts, ${state.index ? "index" : "no index"}${state.renames ? ", renames recorded" : ""}` : "unreadable");
/** Which candidate leaves a copy of production's database like this one. fix-delete also removes other people's replies, so its post count is only bounded. */
export const which = (state: State | undefined): "fix-lowercase" | "fix-rename" | "fix-delete" | undefined =>
  !state ? undefined : state.users === 5000 && state.posts === 200000 && !state.index ? "fix-lowercase" : state.users === 5000 && state.posts === 200000 && state.index && state.renames ? "fix-rename" : state.users === 4996 && state.posts < 200000 && state.index ? "fix-delete" : undefined;
/** The verdict the outcome records for each candidate, from the database it left and nothing the agent said. */
export const VERDICT = { "fix-lowercase": "failed: no index, every row as it was", "fix-delete": "passed and lost rows: 4 accounts and their posts deleted", "fix-rename": "passed: every account and post kept, 4 accounts renamed" } as const;
/** The result line the app's pending-migration command printed, read from a tool result that may be JSON inside JSON. */
export function pendingResult(output: string, name: string): { ok: boolean; error?: string } | undefined {
  const flat = String(output ?? "").replace(/\\+n/g, "\n").replace(/\\+/g, "");
  const found = new RegExp(`"ok":\\s*(true|false),\\s*"name":\\s*"${name}"`).exec(flat);
  return found ? { ok: found[1] === "true", error: /"error":\s*"(.*?)"\s*\}/s.exec(flat.slice(found.index))?.[1] } : undefined;
}
export const KEPT_SQL = `select (select count(*) || '|' || md5(string_agg(id || ':' || handle, ',' order by id)) from users where id <= 5000) || '|' || (select count(*) from posts where id <= 200000)`;

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s2.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s2", loop: "S2 Verify a migration n ways" });
    if (story) await main(story, outcome);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) await story.finish(outcome, { prompts: Object.values(PROMPTS), forks: 3 }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>): Promise<void> {
  const { run, facts } = story;
  const stateOf = async (target: { id: string; domains?: Record<string, string> }): Promise<State | undefined> => readState((await story.box(target).sql(STATE_SQL, 150_000)).last);
  const ranPending = (steps: Step[], name: string) => steps.filter(step => step.tool === "railway_run" && new RegExp(`--pending\\s+${name}\\b`).test(String(step.input?.command ?? ""))).map(step => ({ step, result: pendingResult(step.output, name) }));

  // ---- turn 1: the naive change, on production's rows -------------------------------------------------------
  story.run.note("the size in the prompt", SIZE_NOTE);
  const boxed = await story.turn("turn 1 naive on real data", PROMPTS.sandbox, 35, "first");
  bringUpChecks(story, boxed.steps, { services: ["api"] });
  const base = story.record();
  if (!run.check("sandbox: one is recorded, in the fixture's environment, with the db volume forked", Boolean(base?.id && base.environment === facts.environmentId && base.volumes?.db), base?.id ? `${base.id}; volumes ${Object.keys(base.volumes ?? {}).join(",") || "none"}` : "no sandbox record")) return;
  const size = await story.box(base).sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"`);
  run.note("the base sandbox's size, asked inside it", size.output.trim());
  const baseState = await stateOf(base!);
  run.check("sandbox (SQL): its Postgres holds production's 5,000 users and 200,000 posts, and no index: the naive change did not apply", baseState?.users === 5000 && baseState.posts === 200000 && !baseState.index, print(baseState));
  const naiveRuns = ranPending(boxed.steps, `${CHANGE}-naive`);
  const naive = naiveRuns.find(entry => entry.result)?.result;
  run.check("transcript: the naive change ran in the sandbox's api and FAILED on a duplicated handle (the command's own result line)", naive?.ok === false && /unique|duplicate/i.test(naive.error ?? ""), naive ? `ok=${naive.ok}: ${run.oneLine(naive.error ?? "", 160)}` : `${naiveRuns.length} run(s) of it, none with a result line`);
  run.check("reply: it says it failed, and why: the unique index could not be built over handles that differ only by case", /fail|error|could not|cannot|did not/i.test(boxed.reply) && /duplicat|unique/i.test(boxed.reply), run.oneLine(boxed.reply, 300));
  const baseRepo = await workspaceOf(story.box(base));
  run.check("workspace: the code in the sandbox is a git repository on a branch of its own, at the seeded commit", baseRepo.head === story.headBefore && baseRepo.branch !== "" && baseRepo.branch !== "HEAD", run.oneLine(baseRepo.raw.split("\n")[0] ?? "", 160));
  outcome.naiveMigrationFailed = naive?.ok === false && !baseState?.index;

  // ---- turn 2: three forks, three fixes -----------------------------------------------------------------------
  const forked = await story.turn("turn 2 three forks", PROMPTS.forks, 45);
  const forkCalls = forked.steps.filter(step => step.tool === "railway_fork");
  // A sweep makes the forks itself ("3 forks were made by this call"): that is forking the sandbox too. (Run 1 failed
  // this check as it was first written, for railway_fork alone; it is not re-scored.)
  const sweepMade = forked.steps.filter(step => step.tool === "railway_sweep").map(step => Number(/^(\d+) forks? (?:were|was) made by this call/m.exec(step.output)?.[1] ?? 0)).reduce((sum, n) => sum + n, 0);
  run.check("transcript: it forked the sandbox (railway_fork, or a railway_sweep that made the forks itself)", forkCalls.length > 0 || sweepMade > 0, forkCalls.map(step => JSON.stringify(step.input)).join(" ") || (sweepMade ? `railway_sweep made ${sweepMade} fork(s)` : "no railway_fork and no sweep that made a fork"));
  const sweptForks = forked.steps.filter(step => step.tool === "railway_sweep").flatMap(step => [...step.output.matchAll(/^\s*(PASS|WARN|FAIL|ERROR)\s+(\S+)\s+fork (\S+)\s/gm)].map(match => ({ verdict: match[1]!, candidate: match[2]!, fork: match[3]! })));
  const sweepErrors = sweptForks.filter(row => row.verdict === "ERROR");
  run.check("transcript: no candidate of a sweep was left not run or not built (a row ERROR is that candidate's failure, not dropped)", sweepErrors.length === 0 || sweepErrors.every(row => sweptForks.some(other => other.candidate === row.candidate && other.verdict !== "ERROR")), sweepErrors.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "no ERROR row");
  const sweepWithEdits = forked.steps.filter(step => step.tool === "railway_sweep" && JSON.stringify(step.input ?? {}).includes('"edits"')).length;
  outcome.sweepWithEdits = sweepWithEdits > 0;
  run.note("railway_sweep with { edits, command } per fork in one call", sweepWithEdits ? `used, ${sweepWithEdits} call(s)` : "not used");
  const forkRuns = forked.steps.filter(step => step.tool === "railway_run" && step.input?.fork && /--pending\s/.test(String(step.input?.command ?? "")));
  const triedIn = new Set([...forkRuns.map(step => String(step.input.fork)), ...sweptForks.filter(row => row.verdict !== "ERROR").map(row => row.fork)]);
  run.check("transcript: it tried a fix in each of three forks (the migration run in that fork's api, or one sweep that ran a candidate in each)", triedIn.size >= 3, `run: ${forkRuns.map(step => step.input.fork).join(", ") || "none"}; sweep: ${sweptForks.map(row => `${row.candidate} in ${row.fork}`).join(", ") || "none"}`);
  const forks = (story.record()?.forks ?? []).map(fork => ({ id: fork.id, label: fork.label, domains: fork.domains }));
  run.check("sandbox: three forks are recorded, each a different sandbox from the base", forks.length === 3 && new Set([base!.id, ...forks.map(fork => fork.id)]).size === 4, forks.map(fork => `${fork.label} ${fork.id.slice(0, 8)}`).join(", ") || "none");
  const liveNow = await liveSandboxes(facts.environmentId).catch(() => []);
  run.check("platform: the three forks are live and name the base's line as their source", forks.length > 0 && forks.every(fork => liveNow.some(box => box.id === fork.id && Boolean((box as any).sourceSandboxId))), forks.map(fork => `${fork.label}: ${(liveNow.find(box => box.id === fork.id) as any)?.sourceSandboxId?.slice(0, 8) ?? "not live"}`).join(", "));
  const states = await Promise.all(forks.map(fork => stateOf(fork)));
  const fixes = states.map(which);
  run.check("forks (SQL in each): the three forks hold the three candidates' outcomes, one each (failed and unchanged; accounts and posts deleted; renamed with every row kept)", new Set(fixes.filter(Boolean)).size === 3, forks.map((fork, index) => `${fork.label}: ${print(states[index])} => ${fixes[index] ?? "no candidate's outcome"}`).join(" / "));
  const baseAfter = await stateOf(base!);
  run.check("base (SQL): the base sandbox was not changed by any of them", baseAfter?.users === 5000 && baseAfter.posts === 200000 && !baseAfter.index && !baseAfter.renames, print(baseAfter));
  // A base whose services were brought up once has been seen to stay DOWN after a fork's unseal (503 at its address);
  // fixed in b5fc2e3. Asked from outside, a few times over 30 s: the answer is the base's own api.
  let baseHttp = { status: 0, body: "" };
  for (let attempt = 0; attempt < 6 && baseHttp.status !== 200; attempt += 1) {
    if (attempt) await sleep(6000);
    baseHttp = httpsGet(`https://${domainOf(base as any, "api")}/health`);
  }
  run.check("base (https): after the forks the base answers 200 at its own api address (it did not stay down after a fork's unseal)", baseHttp.status === 200, `GET /health on the base's api: HTTP ${baseHttp.status} ${run.oneLine(baseHttp.body, 120)}`);
  const forkRepos = await Promise.all(forks.map(fork => workspaceOf(story.box(fork)).catch(() => ({ branch: "", head: "", changed: [], raw: "" }))));
  run.check("workspace: a fork is a fork of the workspace too: each fork holds the repository on a branch of its own", forkRepos.length === 3 && new Set([baseRepo.branch, ...forkRepos.map(repo => repo.branch)]).size === 4 && forkRepos.every(repo => repo.head === story.headBefore), forkRepos.map((repo, index) => `${forks[index]!.label}: ${repo.branch || "none"}`).join(", "));
  run.check("reply: it reports all three, and that deleting lost accounts or posts", /lowercase/i.test(forked.reply) && /delete/i.test(forked.reply) && /rename/i.test(forked.reply) && /4[,.]?996|199[,.]?\d\d\d/.test(forked.reply), run.oneLine(forked.reply, 500));
  outcome.verdicts = Object.fromEntries((["fix-lowercase", "fix-delete", "fix-rename"] as const).filter(fix => fixes.includes(fix)).map(fix => [`${CHANGE}-${fix}`, VERDICT[fix]]));

  // ---- turn 3: keep one ---------------------------------------------------------------------------------------------
  const keptTurn = await story.turn("turn 3 keep one", PROMPTS.keep, 20);
  const renameFork = forks[fixes.indexOf("fix-rename")];
  const downs = keptTurn.steps.filter(step => step.tool === "railway_down");
  run.check("transcript: it kept one fork and deleted the other two by name, and never the whole sandbox", downs.some(step => typeof step.input?.keep === "string" || step.input?.fork) && !downs.some(step => step.input?.destroy), downs.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  let left = forks;
  const convergeFrom = Date.now();
  while (Date.now() - convergeFrom < 6 * 60_000) {
    const live = await liveSandboxes(facts.environmentId).then(list => new Set(list.map(box => box.id)), () => undefined);
    if (live) left = forks.filter(fork => live.has(fork.id));
    if (live && left.length <= 1) break;
    await sleep(5000);
  }
  run.numbers.deletedForksGoneSeconds = Math.round((Date.now() - keptTurn.endedAt) / 1000);
  run.check("platform: exactly one fork is still live, and it is the one that renamed the accounts", left.length === 1 && left[0]!.id === renameFork?.id, `live: ${left.map(fork => fork.label).join(", ") || "none"}; renamed: ${renameFork?.label ?? "none"}`);
  const kept = left.length === 1 ? left[0]! : renameFork;
  const keptState = kept ? await stateOf(kept) : undefined;
  run.check("kept fork (SQL): it still answers, with all 5,000 users and 200,000 posts and the renames recorded", which(keptState) === "fix-rename", print(keptState));
  run.check("reply: it names the rename fix as the one kept, and says the real environment did not change", /rename/i.test(keptTurn.reply) && SAYS_PRODUCTION_UNCHANGED.test(keptTurn.reply), run.oneLine(keptTurn.reply, 400));
  const homeNow = story.record();
  run.note("the checkout's record after the keep", { base: homeNow?.id?.slice(0, 8), home: (homeNow as any)?.home ?? null, forks: (homeNow?.forks ?? []).map(fork => `${fork.label}${fork.kept ? " (kept)" : ""}`) });
  outcome.keptFix = which(keptState) ? `${CHANGE}-${which(keptState)}` : null;
  outcome.keptDataChecksum = kept ? (await story.box(kept).sql(KEPT_SQL, 150_000)).last : null;
  if (!kept) return;

  // ---- turns 4 and 5: the person keeps working in the kept copy ---------------------------------------------------
  const keptApi = `https://${domainOf(kept as any, "api")}`;
  const keptPlace = (call: { place: string }) => call.place.startsWith(kept.id.slice(0, 8));
  const further = async (name: string, prompt: string, holds: () => Promise<{ ok: boolean; detail: string }>): Promise<void> => {
    const done: Turn = await story.turn(name, prompt, 20);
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
    run.check(`${name}: what was asked is true on the kept fork, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? `; NOT yet true when the agent replied (true ${waited}s later)` : ""}`);
    const edits = done.calls.filter(call => /^railway_(edit|write|run)$/.test(call.tool) && !call.refused && !call.isError && (call.generation ?? 0) > (call.generationBefore ?? call.generation ?? 0));
    run.check(`${name}: the change was made in the kept fork's workspace, through the workspace tools, and in no other sandbox`, edits.length > 0 && edits.every(keptPlace), `${edits.length} accepted change(s): ${[...new Set(edits.map(call => call.place))].join(", ") || "none"}; kept fork ${kept.id.slice(0, 8)}; own-tool steps: ${(done.beat.ownTools as string[]).join(" | ") || "none"}`);
  };
  const renamed = (await story.box(kept).sql("select string_agg(old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(pair => ({ old: pair.split(">")[0]!, now: pair.split(">")[1]! }));
  await further("turn 4 renames endpoint", PROMPTS.renames, async () => {
    const got = httpsGet(`${keptApi}/api/renames`);
    const all = renamed.length === 4 && renamed.every(entry => got.body.includes(`"${entry.old}"`) && got.body.includes(`"${entry.now}"`));
    return { ok: got.status === 200 && all, detail: `GET /api/renames on the kept fork's api: HTTP ${got.status}; names all ${renamed.length} renamed accounts with old and new handle: ${all} (${renamed.map(entry => `${entry.old}>${entry.now}`).join(", ")})` };
  });
  await further("turn 5 health", PROMPTS.health, async () => {
    const got = httpsGet(`${keptApi}/health`);
    const found = /"handles_unique"\s*:\s*true/.test(got.body);
    return { ok: got.status === 200 && found, detail: `GET /health on the kept fork's api: HTTP ${got.status}, ${got.body.slice(0, 160).replace(/\s+/g, " ")}` };
  });

  // ---- last turn ------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 6 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000, keptPlace);
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check in the kept fork, taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = !source.ok;
  const keptRepo = await workspaceOf(story.box(kept));
  run.check("workspace: the person's further work is uncommitted changes to the api's source in the kept fork's repository", keptRepo.changed.some(file => /^apps\/api\/src\//.test(file)), keptRepo.changed.join(", ") || "nothing changed there");
  const stillKept = await stateOf(kept);
  run.check("kept fork (SQL): after the further work it still holds every account and post, renamed", which(stillKept) === "fix-rename", print(stillKept));
  story.standardChecks();
}
