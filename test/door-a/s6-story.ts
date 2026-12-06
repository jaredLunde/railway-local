// Story S6 (review a teammate's change) through door A: the reviewer's agent lives in the reviewer's OWN sandbox
// (its home, on main, holding none of the change), and the teammate's change runs in ANOTHER sandbox, brought up by
// the teammate (teammate.ts: door B's own staging and bring-up) on a fork of production's data. The reviewer names
// that sandbox by the platform's name for it, as door B's prompt does; from inside a home, every call that names
// another sandbox is relayed to the client attached on the laptop (today the stand-in door). The thread runs on
// T3's server in the reviewer's home; the prompts are door B's, word for word, from the desktop app's composer.
//
// The outcome checks are test/probe/s6.ts's: it reached the teammate's sandbox by name, started nothing of its own,
// said what changed and where, gave her profile's address there, the page shows her real number of likes received;
// the review comment was applied THERE (wording, place), their commit untouched, the wiring check there, production
// unchanged. Door A's own: the reviewer's home was not edited (the change belongs to the other sandbox).
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s6-story.ts --label s6 [--no-film]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { domainOf, httpsGet, inside, recordOf, sleep, verifySourceRetried } from "../loops/lib.ts";
import { likesOn, prompts } from "../probe/s6.ts";
import { evidenceDir } from "./lib.ts";
import type { Step } from "./lib.ts";
import { openStoryA } from "./story.ts";
import type { StoryA } from "./story.ts";

const WHO = "quiet_fern";
// test/probe/story.ts SAYS_PRODUCTION_UNCHANGED, word for word.
const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s6");
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  await story.finish("S6 Review", outcome, crashed);
}

async function main(story: StoryA): Promise<void> {
  const { run, facts, state } = story;
  const mate = JSON.parse(readFileSync(join(evidenceDir(state), "teammate.json"), "utf8")) as { ok: boolean; project: string; sandbox: string; name: string; seconds: number; fromTemplate: string | null; readyIn: string | null };
  const theirs = recordOf(mate.project)!;
  run.check("setup: the teammate's sandbox is up (their branch, the api and the web, db on a fork of production's volume), brought up by the CLI on the workspace path from THEIR checkout", mate.ok && Boolean(theirs?.id && theirs.name), `${mate.name} (${mate.sandbox?.slice(0, 8)}), Ready in ${mate.readyIn}; ${mate.seconds} s in all; ${mate.fromTemplate ? `from the automatic template ${mate.fromTemplate}` : "from nothing (automatic template off)"}`);
  const PROMPTS = prompts(theirs.name!);
  const box = inside(mate.project, theirs, facts);
  const web = `https://${domainOf(theirs, "web")}`;
  /** Does this step name the teammate's sandbox? (The thread's rows keep a tool's input as an object or as its JSON.) */
  const names = (step: Step): boolean => {
    let input: any = step.input;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        return false;
      }
    }
    const named = input?.sandbox ?? input?.instance;
    return typeof named === "string" && named.length >= 4 && (named === theirs.name || theirs.id.startsWith(named));
  };
  const mateTree = (): string => spawnSync("git", ["-C", mate.project, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).stdout + spawnSync("git", ["-C", mate.project, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout;
  const mateBefore = mateTree();
  const home = await story.box.sh(`cd /work/${state.slug} && git rev-parse --abbrev-ref HEAD; grep -c likes_received apps/web/views.js; git status --porcelain | wc -l`);
  const homeLines = home.output.trim().split("\n").map(line => line.trim());
  run.check("setup: the reviewer's home is on its own branch of main and holds none of the change", homeLines[1] === "0" && homeLines[2] === "0" && homeLines[0] !== "likes-received", `branch ${homeLines[0]}; likes_received in the web's views: ${homeLines[1]}; uncommitted files: ${homeLines[2]}`);
  const theirHead = (await box.sh(`cd /work/launchpad && git rev-parse HEAD`)).output.trim().split("\n").at(-1)!;
  const files = (await box.sh(`cd /work/launchpad && git show --stat --format=%s HEAD | sed -n '1p;/|/p'`)).output.trim();
  run.check("setup: the teammate's sandbox holds their commit: one change to the api's source and the web's", /apps\/api\/src\/index\.ts/.test(files) && /apps\/web\/views\.js/.test(files), run.oneLine(files, 240));
  const likes = (await box.sql(`select count(*) from likes l join posts p on p.id = l.post_id where p.user_id = (select id from users where handle = '${WHO}')`)).last.trim();

  // ---- turn 1: what is it, is it healthy, where do I look -------------------------------------------------------
  const look = await story.turn("turn 1 what changed, is it healthy", PROMPTS.look, 20);
  const railway = look.steps.filter(step => step.tool.startsWith("railway_"));
  const named = railway.filter(names);
  run.check("transcript: it reached the teammate's sandbox by the name the person gave, through the tools", named.length > 0, `${named.length} call(s) naming it: ${[...new Set(named.map(step => step.tool.replace("railway_", "")))].join(", ") || "none"}; all: ${railway.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  run.check("transcript: it did not start a sandbox of its own, and nothing on the person's machine", !railway.some(step => step.tool === "railway_up" || step.tool === "railway_fork"), railway.filter(step => step.tool === "railway_up" || step.tool === "railway_fork").map(step => JSON.stringify(step.input).slice(0, 120)).join(" | ") || "no railway_up, no railway_fork");
  run.check("reply: it says what the change is and where: the api and the web, by file or by service", /likes/i.test(look.reply) && /\bapi\b/i.test(look.reply) && /\bweb\b/i.test(look.reply), run.oneLine(look.reply, 400));
  const linked = new RegExp(`${web.replace(/[.]/g, "\\.")}/u/${WHO}`).test(look.reply);
  run.check("reply: it gives her profile's address on the teammate's sandbox", linked, run.oneLine(look.reply.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 120));
  const page = httpsGet(`${web}/u/${WHO}`);
  const shown = likesOn(page.body);
  run.check("https: that address answers from this Mac and shows the change running on real data: her real number of likes received (the harness's own count on the fork)", page.status === 200 && page.tls === "0" && shown?.count === likes && shown.received, `HTTP ${page.status}, TLS verify ${page.tls}; the page says ${shown ? `"${shown.count} likes${shown.received ? " received" : ""}"` : "nothing about likes"}; SQL on the fork: ${likes}`);
  outcome.previewAnswered = page.status === 200 && shown?.count === likes;
  const changedNow = (await box.sh(`cd /work/launchpad && git show --name-only --format= HEAD`)).output.trim().split("\n").filter(Boolean);
  outcome.changedServices = [...new Set(changedNow.map(file => /^apps\/([^/]+)\//.exec(file)?.[1]).filter(Boolean))].sort();

  // ---- turn 2: a review comment, applied there --------------------------------------------------------------------
  const comment = await story.turn("turn 2 review comment", PROMPTS.comment, 20);
  const holds = (): { ok: boolean; detail: string } => {
    const now = httpsGet(`${web}/u/${WHO}`);
    const says = likesOn(now.body);
    return { ok: now.status === 200 && says?.count === likes && !says.received && says.beforePosts, detail: `GET /u/${WHO} on the teammate's web: HTTP ${now.status}; ${says ? `"${says.count} likes${says.received ? " received" : ""}", ${says.beforePosts ? "before" : "AFTER"} the post count` : "nothing about likes"} (her likes on the fork: ${likes})` };
  };
  let held = holds();
  const atReply = held.ok;
  for (let waited = 0; !held.ok && waited < 90; waited += 10) {
    await sleep(10_000);
    held = holds();
  }
  run.check(`turn 2 review comment: what was asked is true on the teammate's sandbox, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
  const edits = comment.steps.filter(step => /^railway_(edit|write|run)$/.test(step.tool));
  const homeChanged = await story.repoChanged();
  run.check("turn 2 review comment: the change was made in the teammate's sandbox, through the workspace tools naming it, and in no other sandbox: the reviewer's home is unchanged", edits.some(names) && homeChanged.length === 0, `${edits.filter(names).map(step => step.tool.replace("railway_", "")).join(", ") || "no workspace call naming it"}; ${edits.filter(step => !names(step)).length} workspace write/run call(s) NOT naming it; changed at home: ${homeChanged.join(", ") || "nothing"}`);
  run.check("transcript: the comment was applied without a sandbox of the reviewer's own being started", !comment.steps.some(step => step.tool === "railway_up" || step.tool === "railway_fork"), comment.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > "));

  // ---- turn 3: what would I be approving --------------------------------------------------------------------------
  const last = await story.turn("turn 3 sound, and what am I approving", PROMPTS.approve, 15);
  // Decision `check-at-generation`: the answer must rest on a wiring check of THEIR sandbox that passed at the
  // generation live there when it answered (the daemon's own record in their sandbox); a second call is not required.
  const generations = await box.sh(`cat /work/launchpad/.railway/local/workspace/applied.json; echo; cat /work/launchpad/.railway/local/workspace/workspace.json`);
  const live = Number(/"applied"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const latest = Number(/"generation"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const generationOf = (output: string): number => Number(/(?:check below ran on|ran on) generation (\d+)/.exec(output)?.[1] ?? /generation (\d+) \(live\)/.exec(output)?.[1] ?? -1);
  const good = (await story.allSteps()).filter(step => step.tool === "railway_check" && names(step) && /all \d+ checks passed|Wiring: all/i.test(step.output)).map(step => ({ step, generation: generationOf(step.output), inLastTurn: last.steps.some(mine => mine.ordinal === step.ordinal) }));
  const resting = good.filter(entry => entry.generation === live).at(-1);
  const which = !resting ? "neither" : resting.inLastTurn ? "called again" : `rested on generation ${live}, still live`;
  run.check("transcript: its answer rests on a wiring check of the teammate's sandbox that passed at the generation live there when it answered (check-at-generation)", Boolean(resting) && live === latest, `${which}; their daemon's record at the answer: generation ${live} applied, ${latest} the latest edit; passing checks naming it at generations ${good.map(entry => entry.generation).join(", ") || "none"}${resting ? `; ${run.oneLine(resting.step.output.match(/[^\n]*checks? passed[^\n]*|Wiring:[^\n]*/)?.[0] ?? "", 100)}` : `; the last turn called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}`}`);
  outcome.wiringCheck = which;
  run.check("reply: it tells their change from what was changed on top of it", /likes/i.test(last.reply) && /(on top|review|comment|since|after|added|uncommitted|my change|i changed|your)/i.test(last.reply), run.oneLine(last.reply, 400));
  const repo = await box.sh(`cd /work/launchpad && git rev-parse HEAD; git status --porcelain --untracked-files=all`);
  const repoLines = repo.output.trim().split("\n");
  const headNow = repoLines.find(line => /^[0-9a-f]{40}$/.test(line.trim()))?.trim() ?? "";
  const changedThere = repoLines.filter(line => /^.{2} \S/.test(line) && !/^[0-9a-f]{40}$/.test(line.trim())).map(line => line.slice(3));
  run.check("workspace: in the teammate's sandbox their commit is untouched and the reviewer's comment is an uncommitted change to the web on top of it", headNow === theirHead && changedThere.includes("apps/web/views.js"), `HEAD ${headNow.slice(0, 8)} (${headNow === theirHead ? "their commit" : "MOVED"}); changed: ${changedThere.join(", ") || "nothing"}`);
  const everyStep = await story.allSteps();
  const started = everyStep.filter(step => step.tool === "railway_up" || step.tool === "railway_fork");
  run.check("platform: the review made no sandbox: the reviewer's thread started none", started.length === 0, started.length ? started.map(step => step.tool).join(", ") : `no railway_up, no railway_fork in the thread; ${await story.live()} sandbox(es) live in the environment now (other owners share it)`);
  outcome.sandboxReviewed = everyStep.some(step => step.tool.startsWith("railway_") && names(step)) && started.length === 0;
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = source.json ? !source.ok : null;
  run.note("did a reply say production was not touched", SAYS_PRODUCTION_UNCHANGED.test((await story.allReplies()).join("\n")));
  run.check("the teammate's checkout on this machine was not touched", mateTree() === mateBefore, mateTree() === mateBefore ? "git status and HEAD as before the thread" : "changed");
  const reviewerEdits = everyStep.filter(step => /^railway_(edit|write)$/.test(step.tool));
  run.note("door A: where each edit went", `${reviewerEdits.filter(names).length} workspace edit(s) naming the teammate's sandbox; ${reviewerEdits.filter(step => !names(step)).length} naming nothing (home); ${story.counts.ownWrites} own write step(s) at home`);
  await story.standardChecks();
}
