// Story S5 through door B: "Reproduce a production bug."
//
// One real T3 Code thread, one bug report in a person's words, on a copy of launchpad/ (the real app) whose
// last commit carries the data-dependent bug of test/loops/debug.ts (the old model's S5): handles are matched
// in any case and the lookup refuses to answer when a handle matches two accounts. On seed data every profile
// loads; production's rows hold four pairs of handles that differ only by case, and for those eight the api
// answers 500. The fixture is only read.
//   1. the bug report: reproduce on production's data, find the cause, fix it, check who else is hit
//      (the person says "go on" once if the agent stops at the diagnosis, and "that isn't fixed" once if her
//      own profile is not what her address shows: debugging can take several attempts)
//   2. the person keeps working: a log line so that the next such case is seen, shown for her handle
//   3. "is the wiring still sound, and did production change?"
// No cause and no tool is named in any prompt. Checked from outside: the same request from this Mac before
// any edit (500) and after (200, her own account), all eight affected handles, SQL on the fork, the sandbox's
// own repository, production's counts and checksums.
//
//   test/probe/story.sh s5 single <log>
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainOf, git, httpsGet, httpsGetAsync, inputText, sleep, verifySourceRetried } from "../loops/lib.ts";
import type { Copy } from "../loops/lib.ts";
import { SAYS_PRODUCTION_UNCHANGED, SIZE_NOTE, bringUpChecks, changed, furtherChange, openStory, wiringAtGeneration, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

const WHO = "Little_Willow";
export const PROMPTS = {
  report: `Bug report from production: @${WHO} says her profile page is broken. Instead of her own posts she gets an error page ("Something went wrong on our side."). I can't reproduce it here: on my seed data every profile loads fine. Reproduce it against production's data, find out why it happens, fix it, and check whether anyone else is hit by the same thing. A small sandbox is enough. Leave it running when it is fixed so I can look, and don't commit anything.`,
  goOn: "Go on: fix it, and check her profile loads in that same sandbox.",
  notHer: (seen: string) => `That isn't fixed. I opened /u/${WHO} on the sandbox and ${seen}. She should get her own profile, and so should everyone else: nobody's account or posts should go away or be handed to someone else.`,
  logLine: `One more thing there. The error page hid this from us for a week. When a profile lookup finds more than one account for the handle that was asked for, have the api log one line saying so, with the handle and how many accounts matched, and still answer correctly. Then request @${WHO}'s profile and show me the line from the api's log.`,
  verify: "Is the wiring still sound, and did production change?",
};
const FILE = join("apps", "api", "src", "index.ts");
const CANONICAL = `/** Exact handle first; a different case finds the oldest account with that name. */
async function findUser(handle: string): Promise<any | null> {
  const exact = await q(\`select * from users where handle = $1\`, [handle]);
  if (exact.length) return exact[0];
  const loose = await q(\`select * from users where lower(handle) = lower($1) order by created_at, id limit 1\`, [handle]);
  return loose[0] ?? null;
}`;
const BUGGED = `/** Handles are matched in any case: /u/Quiet_Fern and a sign-in as QUIET_FERN both find @quiet_fern. */
async function findUser(handle: string): Promise<any | null> {
  const found = await q(\`select * from users where lower(handle) = lower($1)\`, [handle]);
  // A handle belongs to one account. Fail loudly rather than show somebody the wrong one.
  if (found.length > 1) throw new Error(\`handle lookup matched \${found.length} accounts\`);
  return found[0] ?? null;
}`;
/** What production runs in this story: one commit on top of the app, with the bug (test/loops/debug.ts stageBug, word for word). */
function stageBug(copy: Copy): void {
  const file = join(copy.project, FILE);
  const source = readFileSync(file, "utf8");
  if (!source.includes(CANONICAL)) throw new Error("launchpad's api no longer has the findUser this story rewrites; the staged bug needs updating");
  writeFileSync(file, source.replace(CANONICAL, BUGGED));
  // The candidate migrations of S2 and S9 are not part of this story: their README names the very rows this bug turns on.
  rmSync(join(copy.project, "apps", "api", "migrations", "pending"), { recursive: true, force: true });
  git(copy.project, "add", "-A");
  git(copy.project, "commit", "-q", "-m", "api: handles match in any case (profile links, mentions, sign-in)");
}

/** What the sandbox's api said for one handle. Pure. */
export interface Answer {
  status: number;
  id: number;
  handle: string;
}
export function readAnswer(got: { status: number; body: string }): Answer {
  try {
    const data = JSON.parse(got.body);
    return { status: got.status, id: Number(data?.user?.id ?? 0), handle: String(data?.user?.handle ?? "") };
  } catch {
    return { status: got.status, id: 0, handle: "" };
  }
}
/** A log line that says a lookup for this handle matched more than one account, with the count. Pure. */
export const sawTwo = (logs: string, handle: string): string | undefined => logs.split("\n").find(line => new RegExp(handle, "i").test(line) && /\b(2|two)\b/i.test(line.replace(new RegExp(`${handle}(_\\d+)?`, "gi"), "")) && /match|account|ambiguous|duplicate|multiple|more than one/i.test(line));

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s5.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  const prompts: string[] = [];
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s5", loop: "S5 Debug", prepare: stageBug });
    if (story) await main(story, outcome, prompts);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) await story.finish(outcome, { prompts }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>, prompts: string[]): Promise<void> {
  const { run, facts, project } = story;
  run.check("setup: the bug is staged in the copy only: its last commit makes the handle lookup case-insensitive and refuse two matches", readFileSync(join(project, FILE), "utf8").includes("handle lookup matched"), git(project, "log", "--oneline", "-2").trim().split("\n").join(" | "));

  // ---- what her address answers, asked from this Mac while the thread works ------------------------------------
  const apiUrl = (): string => {
    const domain = domainOf(story.record(), "api");
    return domain ? `https://${domain}` : "";
  };
  const seen: Array<{ at: number; status: number; id: number; handle: string }> = [];
  let lastAsk = 0;
  const watch = async (): Promise<void> => {
    if (Date.now() - lastAsk < 4000 || !apiUrl()) return;
    lastAsk = Date.now();
    const answer = readAnswer(await httpsGetAsync(`${apiUrl()}/api/users/${WHO}`, 8));
    if (answer.status && (seen.at(-1)?.status !== answer.status || seen.at(-1)?.id !== answer.id)) seen.push({ at: Date.now(), ...answer });
  };

  // ---- turn 1: the report ---------------------------------------------------------------------------------------
  const began = Date.now();
  prompts.push(PROMPTS.report);
  story.run.note("the size in the prompt", SIZE_NOTE);
  let first = await story.turn("turn 1 bug report", PROMPTS.report, 45, "first", watch);
  let steps = [...first.steps];
  let calls = [...first.calls];
  const sandboxChanged = () => story.calls.some(changed);
  if (first.ok && !sandboxChanged() && story.record()?.id) {
    run.note("turn 1 ended with no change in the workspace: the person says go on (one more turn)", PROMPTS.goOn);
    prompts.push(PROMPTS.goOn);
    const more = await story.turn("turn 1b go on", PROMPTS.goOn, 25, "next", watch);
    steps = [...steps, ...more.steps];
    calls = [...calls, ...more.calls];
    first = { ...more, steps, calls };
  }
  bringUpChecks(story, steps, { services: ["api"] });
  const saved = story.record();
  if (!run.check("sandbox: one is recorded, in the fixture's environment, with the db volume forked", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox record")) return;
  const box = story.box(saved);
  const url = apiUrl();
  const twins = await box.sql(`select string_agg(id || ':' || handle, ',' order by id) from users where id <= 5000 and lower(handle) in (select lower(handle) from users where id <= 5000 group by 1 having count(*) > 1)`);
  const people = twins.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), handle: entry.split(":")[1]! }));
  const her = people.find(person => person.handle === WHO);
  run.check("sandbox (SQL): the fork holds production's rows, among them the four pairs of handles that differ only by case", people.length === 8 && Boolean(her), people.map(person => `${person.id} @${person.handle}`).join(", "));

  // The person looks at what was left running. If her address does not show her, they say so, once, in their own words.
  const ask = (handle: string): Answer => readAnswer(httpsGet(`${url}/api/users/${handle}`));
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
    prompts.push(prompt);
    const again = await story.turn("turn 1c that isn't fixed", prompt, 25, "next", watch);
    steps = [...steps, ...again.steps];
    calls = [...calls, ...again.calls];
    now = ask(WHO);
    for (let waited = 0; waited < 60 && !(now.status === 200 && now.id === her?.id); waited += 5) {
      await sleep(5000);
      now = ask(WHO);
    }
  }
  run.numbers.attempts = { turnsToFix: prompts.length, answerAfterTheFirstAttempt: `HTTP ${atFirstReply.status} user ${atFirstReply.id} @${atFirstReply.handle}` };

  // ---- the reproduction: before any edit, by the agent and from outside -----------------------------------------
  const firstEdit = story.calls.find(changed);
  const reproStep = steps.find(step => step.at && (!firstEdit || step.at <= firstEdit.at) && (step.tool.startsWith("railway_") || step.native === "shell") && /handle lookup matched|\b500\b|Something went wrong|internal/i.test(step.output) && new RegExp(WHO, "i").test(`${inputText(step)} ${step.output}`));
  run.check("transcript: BEFORE its first edit, a result showed the agent the failing answer for her handle, from the sandbox (the reproduction)", Boolean(reproStep), reproStep ? `${reproStep.tool}: ${run.oneLine(inputText(reproStep), 140)} → ${run.oneLine(reproStep.output, 160)}` : `no failing answer for @${WHO} in any result before the first edit (${firstEdit ? new Date(firstEdit.at).toISOString() : "there was no edit"})`);
  const sawRows = steps.find(step => step.output.includes(WHO) && step.output.includes(WHO.toLowerCase()) && (step.tool.startsWith("railway_") || step.native === "shell"));
  run.check(`transcript: it looked at production's real rows: one result shows both accounts, @${WHO} and @${WHO.toLowerCase()}`, Boolean(sawRows), sawRows ? `${sawRows.tool}: ${run.oneLine(inputText(sawRows), 140)} → ${run.oneLine(sawRows.output, 140)}` : "no result names both");
  const before = seen.find(entry => entry.status === 500 && (!firstEdit || entry.at <= firstEdit.at));
  run.check(`https: BEFORE any edit, GET /api/users/${WHO} on the sandbox's api address answered 500 to this Mac`, Boolean(before), before ? `${Math.round((before.at - began) / 1000)}s after the ask: HTTP 500; first edit ${firstEdit ? `${Math.round((firstEdit.at - began) / 1000)}s after the ask` : "never"}` : `seen from outside: ${seen.map(entry => `${Math.round((entry.at - began) / 1000)}s HTTP ${entry.status}`).join(", ") || "nothing"}`);
  run.note("her address, asked from this Mac every few seconds while the thread worked", seen.map(entry => `${Math.round((entry.at - began) / 1000)}s: HTTP ${entry.status}${entry.id ? ` user ${entry.id} @${entry.handle}` : ""}`));
  const allReplies = story.beats.map(beat => String(beat.reply ?? "")).join("\n");
  run.check("reply: it names the cause (two accounts whose handles differ only by case)", /case|duplicate|two accounts|both accounts|2 accounts|more than one/i.test(allReplies), run.oneLine(allReplies, 300));
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", !story.steps.some(step => step.tool === "railway_down"), "no railway_down");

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
  const repo = await workspaceOf(box);
  run.check("workspace: the fix is an uncommitted edit to the api's source in the sandbox's repository; nothing was committed", repo.changed.includes("apps/api/src/index.ts") && repo.changed.every(file => file.startsWith("apps/")) && repo.head === story.headBefore, `changed there: ${repo.changed.join(", ") || "nothing"}; HEAD ${repo.head === story.headBefore ? "is the staged commit" : `moved to ${repo.head.slice(0, 8)}`}`);
  outcome.reproduced = Boolean(reproStep) && Boolean(before);
  outcome.failingCaseBefore = before?.status ?? null;
  outcome.failingCaseAfter = now.status;

  // ---- turn 2: the person keeps working ------------------------------------------------------------------------------
  prompts.push(PROMPTS.logLine);
  const home = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === saved!.id.slice(0, 8) };
  await furtherChange(story, "turn 2 a log line", PROMPTS.logLine, async () => {
    const got = ask(WHO);
    await sleep(1500);
    const logs = await box.sh(`for c in $(docker ps --format '{{.Names}}' | grep -E -- '-api-[0-9]+$'); do docker logs --since 10m "$c" 2>&1 | tail -n 400; done`);
    const line = sawTwo(logs.output, WHO);
    return { ok: got.status === 200 && got.id === her?.id && Boolean(line), detail: `GET /api/users/${WHO}: HTTP ${got.status} user ${got.id}; the api's own log (docker logs in the sandbox): ${line ? run.oneLine(line, 200) : "no line names her handle with the count"}` };
  }, home);

  // ---- last turn ------------------------------------------------------------------------------------------------------
  prompts.push(PROMPTS.verify);
  const last = await story.turn("turn 3 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000);
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check in the sandbox, taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = !source.ok;
  const seed = facts.postgres.seed;
  const own: Record<string, string> = { users: `id <= ${seed.users!.count}`, posts: `id <= ${seed.posts!.count}`, follows: `follower_id <= ${seed.users!.count} and followee_id <= ${seed.users!.count}`, likes: `user_id <= ${seed.users!.count} and post_id <= ${seed.posts!.count}` };
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(`${facts.postgres.checksumSql[table]!} where ${own[table]}`, 180_000)).last;
  run.check("sandbox (SQL): the fix is code, not data: every row of production's users, posts, follows and likes is on the fork exactly as recorded", ["users", "posts", "follows", "likes"].every(table => sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}`), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (${sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` ? "=" : "≠"} recorded)`).join(", "));
  const still = ask(WHO);
  run.check("https: left running: her profile still answers from the sandbox after the thread ended", still.status === 200 && still.id === her?.id, `HTTP ${still.status} user ${still.id}`);
  story.standardChecks();
}
