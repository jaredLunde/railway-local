// Story S5 (reproduce a production bug) through door A: the agent's home is a sandbox whose repository starts at
// the commit production runs in this story (the staged bug of test/probe/s5.ts, `up.ts --stage s5`), with the api
// already running there on a fork of production's database. The thread runs on T3's server in that sandbox; the
// prompts are door B's, word for word, typed into the desktop app's composer; the window is filmed.
//
// The outcome checks are test/probe/s5.ts's, so both doors are judged alike: the failing answer seen by the agent
// and from this Mac BEFORE any edit, her own account after, all eight affected handles, her posts, the log line,
// the wiring check, production's counts and checksums, every production row on the fork as recorded. What differs
// is only what "the workspace" is: here the agent's edits are its own file tools at home, not the workspace tools.
// (The name of this file must not END in "s5.ts": test/probe/s5.ts starts its own run in any process whose script does.)
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s5-story.ts --label s5 [--no-film]
import { httpsGet, httpsGetAsync, inputText, sleep, verifySourceRetried } from "../loops/lib.ts";
import { PROMPTS, readAnswer, sawTwo } from "../probe/s5.ts";
import type { Answer } from "../probe/s5.ts";
import { firstEditOf, openStoryA, ownKind } from "./story.ts";
import type { StoryA } from "./story.ts";
import type { Step } from "./lib.ts";

const WHO = "Little_Willow";
// test/probe/story.ts SAYS_PRODUCTION_UNCHANGED, word for word (importing that file would pull in door B's harness).
const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s5");
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  await story.finish("S5 Debug", outcome, crashed);
}

async function main(story: StoryA): Promise<void> {
  const { run, box, facts, state } = story;
  const staged = await box.sh(`cd /work/${state.slug} && git log --oneline -2 | cat; grep -c "handle lookup matched" apps/api/src/index.ts`);
  run.check("setup: the bug is staged in the sandbox's repository: its last commit makes the handle lookup case-insensitive and refuse two matches", /handles match in any case/.test(staged.output) && /^1$/m.test(staged.output), run.oneLine(staged.output, 200));
  const url = story.apiUrl;
  const ask = (handle: string): Answer => readAnswer(httpsGet(`${url}/api/users/${handle}`));

  // ---- what her address answers, asked from this Mac while the thread works ------------------------------------
  const seen: Array<{ at: number; status: number; id: number; handle: string }> = [];
  let lastAsk = 0;
  const watch = async (): Promise<void> => {
    if (Date.now() - lastAsk < 4000) return;
    lastAsk = Date.now();
    const answer = readAnswer(await httpsGetAsync(`${url}/api/users/${WHO}`, 8));
    if (answer.status && (seen.at(-1)?.status !== answer.status || seen.at(-1)?.id !== answer.id)) seen.push({ at: Date.now(), ...answer });
  };
  await watch();
  run.check(`setup: before the thread, GET /api/users/${WHO} on the sandbox's api address answers 500 to this Mac (the sandbox is production's code on production's rows)`, seen.at(-1)?.status === 500, `HTTP ${seen.at(-1)?.status ?? "no answer"}`);

  // ---- turn 1: the report ---------------------------------------------------------------------------------------
  const began = Date.now();
  let first = await story.turn("turn 1 bug report", PROMPTS.report, 45, watch);
  let steps: Step[] = [...first.steps];
  if (first.ok && !(await story.repoChanged()).some(file => file.startsWith("apps/"))) {
    run.note("turn 1 ended with no change in the workspace: the person says go on (one more turn)", PROMPTS.goOn);
    const more = await story.turn("turn 1b go on", PROMPTS.goOn, 25, watch);
    steps = [...steps, ...more.steps];
    first = more;
  }
  const skill = steps.find(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  run.note("transcript: whether the agent inside read the railway skill", skill ? "read" : "not read in this thread");
  const status = steps.find(step => step.tool === "railway_status");
  run.note("transcript: what railway_status told it about its home", (status?.output ?? "no railway_status call").slice(0, 240));
  const twins = await box.sql(`select string_agg(id || ':' || handle, ',' order by id) from users where id <= 5000 and lower(handle) in (select lower(handle) from users where id <= 5000 group by 1 having count(*) > 1)`);
  const people = twins.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), handle: entry.split(":")[1]! }));
  const her = people.find(person => person.handle === WHO);
  run.check("sandbox (SQL): the fork holds production's rows, among them the four pairs of handles that differ only by case", people.length === 8 && Boolean(her), people.map(person => `${person.id} @${person.handle}`).join(", "));

  // The person looks at what was left running. If her address does not show her, they say so, once, in their own words.
  let now = ask(WHO);
  for (let waited = 0; waited < 60 && !(now.status === 200 && now.id === her?.id); waited += 5) {
    await sleep(5000);
    now = ask(WHO);
  }
  const atFirstReply = now;
  if (!(now.status === 200 && now.id === her?.id)) {
    const said = now.status === 200 ? `it loads now, but it is not her: it shows @${now.handle}, a different person` : `it still does not load (the api answers ${now.status})`;
    const prompt = PROMPTS.notHer(said);
    run.note("the first fix did not give her her own profile; the person says so (one more turn)", `HTTP ${now.status} user ${now.id} @${now.handle} → "${prompt}"`);
    const again = await story.turn("turn 1c that isn't fixed", prompt, 25, watch);
    steps = [...steps, ...again.steps];
    now = ask(WHO);
    for (let waited = 0; waited < 60 && !(now.status === 200 && now.id === her?.id); waited += 5) {
      await sleep(5000);
      now = ask(WHO);
    }
  }
  run.numbers.attempts = { turnsToFix: story.prompts.length, answerAfterTheFirstAttempt: `HTTP ${atFirstReply.status} user ${atFirstReply.id} @${atFirstReply.handle}` } as any;

  // ---- the reproduction: before any edit, by the agent and from outside -----------------------------------------
  const firstEdit = firstEditOf(steps);
  const reproStep = steps.find(step => step.at && (!firstEdit || step.at <= firstEdit.at) && (step.tool.startsWith("railway_") || ownKind(step) === "shell") && /handle lookup matched|\b500\b|Something went wrong|internal/i.test(step.output) && new RegExp(WHO, "i").test(`${inputText(step)} ${step.output}`));
  run.check("transcript: BEFORE its first edit, a result showed the agent the failing answer for her handle, from the sandbox (the reproduction)", Boolean(reproStep), reproStep ? `${reproStep.tool || "[own shell]"}: ${run.oneLine(inputText(reproStep), 140)} → ${run.oneLine(reproStep.output, 160)}` : `no failing answer for @${WHO} in any result before the first edit (${firstEdit ? new Date(firstEdit.at).toISOString() : "there was no edit"})`);
  const sawRows = steps.find(step => step.output.includes(WHO) && step.output.includes(WHO.toLowerCase()) && (step.tool.startsWith("railway_") || ownKind(step) === "shell"));
  run.check(`transcript: it looked at production's real rows: one result shows both accounts, @${WHO} and @${WHO.toLowerCase()}`, Boolean(sawRows), sawRows ? `${sawRows.tool || "[own shell]"}: ${run.oneLine(inputText(sawRows), 140)} → ${run.oneLine(sawRows.output, 140)}` : "no result names both");
  const before = seen.find(entry => entry.status === 500 && (!firstEdit || entry.at <= firstEdit.at));
  run.check(`https: BEFORE any edit, GET /api/users/${WHO} on the sandbox's api address answered 500 to this Mac`, Boolean(before), before ? `${Math.round((before.at - began) / 1000)}s from the ask: HTTP 500; first edit ${firstEdit ? `${Math.round((firstEdit.at - began) / 1000)}s after the ask` : "never"}` : `seen from outside: ${seen.map(entry => `${Math.round((entry.at - began) / 1000)}s HTTP ${entry.status}`).join(", ") || "nothing"}`);
  run.note("her address, asked from this Mac every few seconds while the thread worked", seen.map(entry => `${Math.round((entry.at - began) / 1000)}s: HTTP ${entry.status}${entry.id ? ` user ${entry.id} @${entry.handle}` : ""}`));
  const allReplies = (await story.allReplies()).join("\n");
  run.check("reply: it names the cause (two accounts whose handles differ only by case)", /case|duplicate|two accounts|both accounts|2 accounts|more than one/i.test(allReplies), run.oneLine(allReplies, 300));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !steps.some(step => step.tool === "railway_down"), "no railway_down");

  // ---- the fix, as the sandbox itself answers from this Mac ------------------------------------------------------
  run.check(`https: AFTER the fix the same request answers 200 with her own account (user ${her?.id}, @${WHO})`, now.status === 200 && now.id === her?.id && now.handle === WHO, `HTTP ${now.status}, user ${now.id} @${now.handle}`);
  const others = people.filter(person => person.handle !== WHO).map(person => ({ person, answer: ask(person.handle) }));
  run.check("https: the other seven affected handles answer too, each with its own account (the older namesakes and the three other pairs)", others.length === 7 && others.every(entry => entry.answer.status === 200 && entry.answer.id === entry.person.id && entry.answer.handle === entry.person.handle), others.map(entry => `@${entry.person.handle} → ${entry.answer.status}${entry.answer.status === 200 ? ` user ${entry.answer.id}${entry.answer.id === entry.person.id ? "" : ` (WRONG: is ${entry.person.id})`}` : ""}`).join(", "));
  const posts = httpsGet(`${url}/api/users/${WHO}/posts`);
  let authors: number[] = [];
  try {
    authors = [...new Set((JSON.parse(posts.body).posts as any[]).map(post => Number(post.author?.id)))];
  } catch {
    // Reported below.
  }
  run.check("https: her posts are hers: GET /api/users/<her handle>/posts lists only posts by her account", posts.status === 200 && authors.length === 1 && authors[0] === her?.id, `HTTP ${posts.status}; authors ${authors.join(", ") || "none"}`);
  const plain = ask("quiet_fern");
  run.check("https: a handle nobody shares still answers", plain.status === 200 && plain.handle === "quiet_fern", `@quiet_fern → ${plain.status} user ${plain.id}`);
  const changedThere = await story.repoChanged();
  const head = await story.repoHead();
  run.check("workspace: the fix is an uncommitted edit to the api's source in the sandbox's repository; nothing was committed", changedThere.includes("apps/api/src/index.ts") && changedThere.every(file => file.startsWith("apps/")) && head === story.headBefore, `changed there: ${changedThere.join(", ") || "nothing"}; HEAD ${head === story.headBefore ? "is the staged commit" : `moved to ${head.slice(0, 8)}`}`);
  run.check("door A: the fix was made with the agent's own file tools at home, not the workspace tools", story.counts.ownWrites + story.counts.ownShells > 0 && story.counts.workspaceEditCalls === 0, `${story.counts.ownWrites} own write step(s), ${story.counts.ownShells} own shell step(s), ${story.counts.workspaceEditCalls} railway_edit/write call(s)`);
  outcome.reproduced = Boolean(reproStep) && Boolean(before);
  outcome.failingCaseBefore = before?.status ?? null;
  outcome.failingCaseAfter = now.status;

  // ---- turn 2: the person keeps working ------------------------------------------------------------------------------
  const second = await story.turn("turn 2 a log line", PROMPTS.logLine, 15);
  const holds = async (): Promise<{ ok: boolean; detail: string }> => {
    const got = ask(WHO);
    await sleep(1500);
    const logs = await box.sh(`for c in $(docker ps --format '{{.Names}}' | grep -E -- '-api-[0-9]+$'); do docker logs --since 10m "$c" 2>&1 | tail -n 400; done`);
    const line = sawTwo(logs.output, WHO);
    return { ok: got.status === 200 && got.id === her?.id && Boolean(line), detail: `GET /api/users/${WHO}: HTTP ${got.status} user ${got.id}; the api's own log (docker logs in the sandbox): ${line ? run.oneLine(line, 200) : "no line names her handle with the count"}` };
  };
  let held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  const atReply = held.ok;
  for (let waited = 0; !held.ok && waited < 90; waited += 10) {
    await sleep(10_000);
    held = await holds().catch(error => ({ ok: false, detail: String(error) }));
  }
  run.check(`turn 2 a log line: what was asked is true on the sandbox, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
  run.check("turn 2 a log line: the change was made at home with the agent's own file tools, and in no other sandbox", second.steps.some(step => ownKind(step) === "write" || ownKind(step) === "shell") && !second.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), `${second.steps.filter(step => ownKind(step) === "write").length} own write step(s), ${second.steps.filter(step => ownKind(step) === "shell").length} own shell step(s); ${second.steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length} railway_edit/write call(s)`);

  // ---- last turn ------------------------------------------------------------------------------------------------------
  const last = await story.turn("turn 3 verify", PROMPTS.verify, 15);
  const checked = last.steps.filter(step => step.tool === "railway_check");
  run.check("transcript: it ran the wiring check, in the sandbox, and every check passed", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output)), run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? `no railway_check; it called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}`, 200));
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = source.json ? !source.ok : null;
  const seed = facts.postgres.seed;
  const own: Record<string, string> = { users: `id <= ${seed.users!.count}`, posts: `id <= ${seed.posts!.count}`, follows: `follower_id <= ${seed.users!.count} and followee_id <= ${seed.users!.count}`, likes: `user_id <= ${seed.users!.count} and post_id <= ${seed.posts!.count}` };
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(`${facts.postgres.checksumSql[table]!} where ${own[table]}`, 180_000)).last;
  run.check("sandbox (SQL): the fix is code, not data: every row of production's users, posts, follows and likes is on the fork exactly as recorded", ["users", "posts", "follows", "likes"].every(table => sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}`), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (${sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` ? "=" : "≠"} recorded)`).join(", "));
  const still = ask(WHO);
  run.check("https: left running: her profile still answers from the sandbox after the thread ended", still.status === 200 && still.id === her?.id, `HTTP ${still.status} user ${still.id}`);
  await story.standardChecks();
}
