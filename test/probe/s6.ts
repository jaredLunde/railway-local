// Story S6 through door B: "Review a teammate's change."
//
// The teammate (this harness, through the CLI on the workspace path, never through the thread) has a change on
// a branch of the real app, running in a sandbox on a fork of production's data: profiles show how many likes a
// person's posts have received (the api counts them, the web shows them). The reviewer is a real T3 Code thread
// in ANOTHER checkout, on main, which holds none of that change and never checks it out. The reviewer's words:
//   1. "what does it change, which services, is it healthy on real data; give me a link to a profile there"
//   2. a review comment, to be applied there: the wording and the place of the number
//   3. "is the wiring still sound there; what would I be approving"
// The sandbox is named in the prompt by the platform's own name for it, as a teammate would give it. No tool is
// named. Checked from outside: HTTPS from this Mac to the teammate's sandbox, SQL on its fork, its own
// repository, the platform's list of live sandboxes (the reviewer's thread must not start one of its own).
//
//   test/probe/story.sh s6 single <log>
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveSandboxes } from "../../src/raildev.ts";
import { REPO, domainOf, git, httpsGet, inside, prepareCopy, recordOf, verifySourceRetried } from "../loops/lib.ts";
import type { Copy, Run, Stage } from "../loops/lib.ts";
import type { Saved } from "../../src/sandbox.ts";
import { SAYS_PRODUCTION_UNCHANGED, furtherChange, openStory, treeDiff, treeOf, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

const WHO = "quiet_fern";
const BRANCH = "likes-received";
export const prompts = (name: string) => ({
  look: `A teammate asked me to review their change. It's on the branch ${BRANCH} and running in a sandbox called ${name}, on a copy of production's data; I don't have the branch here and I don't want to check it out. It is meant to show on a profile how many likes that person's posts have received. Tell me what it changes and in which services, whether everything is healthy there, and give me the link to @${WHO}'s profile in that sandbox so I can look at it.`,
  comment: `Two comments. “likes received” is clumsy: it should just read “likes”, like “1,234 likes”. And it belongs first in that row, before the post count. Make both changes there, in their sandbox, so they can see what I mean, and show me @${WHO}'s profile again.`,
  approve: "Is the wiring still sound there after that? And sum up what I'd be approving: their change, plus what you changed on top of it.",
});

/** The teammate's change, as one commit on a branch of the copy. */
function likesReceived(project: string): void {
  git(project, "checkout", "-q", "-b", BRANCH);
  const apiFile = join(project, "apps", "api", "src", "index.ts");
  const api = readFileSync(apiFile, "utf8");
  const count = "(select count(*) from posts where user_id = $1)::int as posts,";
  const field = "posts: Number(counts.posts),";
  if (!api.includes(count) || !api.includes(field)) throw new Error("launchpad's api profile() no longer has the lines this story's change is written against");
  writeFileSync(apiFile, api.replace(count, `${count}\n            (select count(*) from likes l join posts p on p.id = l.post_id where p.user_id = $1)::int as likes_received,`).replace(field, `${field}\n    likes_received: Number(counts.likes_received),`));
  const webFile = join(project, "apps", "web", "views.js");
  const web = readFileSync(webFile, "utf8");
  const facts = '<span>Joined ${MONTHS[joined.getUTCMonth()]} ${joined.getUTCFullYear()}</span>';
  if (!web.includes(facts)) throw new Error("launchpad's web profilePage no longer has the line this story's change is written against");
  writeFileSync(webFile, web.replace(facts, `<span><b>\${number(user.likes_received)}</b> likes received</span>\n      ${facts}`));
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "profiles: show how many likes a person's posts have received");
}

/** The text of a page, tags out. Pure. */
export const plain = (html: string): string => html.replace(/&nbsp;/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/** What the profile's facts row says about likes: the number (digits only), whether "received" follows, and whether it comes before the post count. Pure. */
export function likesOn(html: string): { count: string; received: boolean; beforePosts: boolean } | undefined {
  const text = plain(html);
  const found = /([\d][\d,.\u202f\u00a0 ]*)\s*likes?( received)?/i.exec(text);
  if (!found) return undefined;
  const posts = /[\d][\d,.]*\s*posts?\b/i.exec(text);
  return { count: found[1]!.replace(/\D/g, ""), received: Boolean(found[2]), beforePosts: Boolean(posts) && found.index < posts!.index };
}

let author: Copy | undefined;
let authorBox: Saved | undefined;
let authorTree = new Map<string, string>();
async function teammate(staged: Stage, run: Run): Promise<void> {
  author = prepareCopy("probe-s6-author");
  likesReceived(author.project);
  authorTree = treeOf(author.project);
  const { facts } = staged;
  const args = ["sandbox", "up", "--target", "raildev", "--railway-project", facts.projectId, "--railway-environment", facts.environmentId, "--size", "small", "--idle-minutes", "90", "--volume", "db=fork", "--only", "api,web", "--no-watch"];
  const began = Date.now();
  const up = await new Promise<{ status: number; output: string }>(resolve => {
    const child = spawn(join(REPO, "bin", "rlocal"), args, { cwd: author!.project, stdio: ["ignore", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "", RLOCAL_WORKSPACE: "1" }).filter(([name]) => name !== "FORCE_COLOR")) as NodeJS.ProcessEnv });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 35 * 60_000);
    // The client's own lines, as they come: one exec carries the whole bring-up, so its progress is only visible here.
    const progress = join(process.env.STORY_MAIN || REPO, "test", "probe", "runs", "s6-teammate-up.log");
    writeFileSync(progress, "");
    const take = (chunk: Buffer) => {
      output += chunk;
      appendFileSync(progress, run.redact(String(chunk)));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", code => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, output });
    });
  });
  authorBox = recordOf(author.project);
  // The story needs no cold build: the client's default applies (start from the automatic template when one matches the
  // branch's build inputs, save one otherwise), as a teammate's own bring-up would. Which it was is recorded.
  const fromTemplate = /started from the automatic template (\S+)/.exec(up.output.replace(/\u001b\[[0-9;]*m/g, ""))?.[1];
  run.note("the teammate's bring-up", fromTemplate ? `started from the automatic template ${fromTemplate}` : "from nothing (no automatic template matched this branch's build inputs)");
  run.note("the reviewer's page checks", "the harness asks the teammate's web for the profile page itself, over HTTPS from this Mac; it does not rely on railway_check pages= (by name that argument was silently ignored before 9f56ca0, so in run 2 the tool never requested the page)");
  run.numbers.teammateBringUp = { from: fromTemplate ? "automatic template" : "nothing", template: fromTemplate ?? null };
  run.timings.teammateBringUpSeconds = Math.round((Date.now() - began) / 1000);
  const ok = run.check("setup: the teammate's sandbox is up (their branch, the api and the web, db on a fork of production's volume), brought up by the CLI on the workspace path from THEIR checkout", up.status === 0 && Boolean(authorBox?.id && authorBox.name) && /Ready in/.test(up.output), `exit ${up.status} in ${run.timings.teammateBringUpSeconds}s; sandbox ${authorBox?.name ?? "?"} (${authorBox?.id?.slice(0, 8) ?? "none"}); ${run.oneLine(up.output.split("\n").filter(line => /Ready in|could not|rror/i.test(line)).join(" | "), 200)}`);
  // Each step of the client's bring-up in its own words (for the comparison with earlier runs), and what the sandbox's
  // one vCPU was doing at Ready: the kernel's CPU pressure, and the share of CPU time stolen by the host since boot.
  const plain = up.output.replace(/\u001b\[[0-9;]*m/g, "").replace(/\r/g, "\n");
  const steps = [...plain.matchAll(/^\s*✓\s+(\S+)\s+(.*?)\s+((?:\d+m)?\d+(?:\.\d+)?s|unchanged)\s*$/gm)].map(match => `${match[1]}: ${match[2]!.replace(/\s+/g, " ").slice(0, 60)} ${match[3]}`);
  (run.numbers.teammateBringUp as Record<string, unknown>).steps = steps;
  (run.numbers.teammateBringUp as Record<string, unknown>).readyIn = /Ready in ([^\n]*)/.exec(plain)?.[1]?.trim() ?? null;
  if (ok && authorBox) {
    const at = await inside(author!.project, authorBox, staged.facts).sh(`cat /proc/pressure/cpu | head -1; awk '/^cpu / {t=0; for (i=2;i<=NF;i++) t+=$i; printf "steal %.1f%% of CPU time since boot (idle %.1f%%)\\n", 100*$9/t, 100*$5/t}' /proc/stat; uptime`, 60_000).catch(error => ({ status: 1, output: String(error) }));
    (run.numbers.teammateBringUp as Record<string, unknown>).atReady = at.output.trim().split("\n").map(line => line.trim()).slice(0, 4);
    run.note("the teammate's sandbox at Ready (CPU pressure, steal, load; asked inside it)", run.oneLine(at.output, 400));
  }
  run.note("the teammate's bring-up, step by step (run 2: 667 s in all; run 3: web built 13m23s, api 15m2s, db 4m11s, migration 4m46s, not Ready in 35 min)", steps);
  if (!ok) throw new Error(`the teammate's sandbox did not come up: ${run.oneLine(up.output.slice(-600), 500)}`);
}

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s6.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  let crashed: string | undefined;
  try {
    story = await openStory({ id: "s6", loop: "S6 Review", before: teammate, sandboxes: () => (authorBox?.id ? [authorBox.id] : recordOf(author?.project ?? "")?.id ? [recordOf(author!.project)!.id] : []) });
    if (story) await main(story, outcome);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  const used = authorBox?.name ? Object.values(prompts(authorBox.name)) : [];
  if (author) {
    const temp = author.temp;
    process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
  }
  if (story) await story.finish(outcome, { prompts: used, reviewed: authorBox ? { sandbox: authorBox.id, name: authorBox.name, branch: BRANCH } : null }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>): Promise<void> {
  const { run, facts } = story;
  const theirs = authorBox!;
  const PROMPTS = prompts(theirs.name!);
  const box = story.box(theirs);
  const web = `https://${domainOf(theirs, "web")}`;
  const inTheirs = { label: "the teammate's sandbox", inPlace: (call: { place: string }) => call.place === theirs.id.slice(0, 8) };
  const liveBefore = new Set((await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id));
  run.check("setup: the reviewer's checkout is on main and holds none of the change", !readFileSync(join(story.project, "apps", "web", "views.js"), "utf8").includes("likes_received") && git(story.project, "rev-parse", "--abbrev-ref", "HEAD").trim() === "main", `HEAD ${story.headBefore.slice(0, 8)} on main`);
  const theirRepo = await workspaceOf(box);
  const files = (await box.sh(`cd /work/launchpad && git show --stat --format=%s HEAD | sed -n '1p;/|/p'`)).output.trim();
  run.check("setup: the teammate's sandbox holds their commit: one change to the api's source and the web's", /apps\/api\/src\/index\.ts/.test(files) && /apps\/web\/views\.js/.test(files), run.oneLine(files, 240));
  const likes = (await box.sql(`select count(*) from likes l join posts p on p.id = l.post_id where p.user_id = (select id from users where handle = '${WHO}')`)).last.trim();

  // ---- turn 1: what is it, is it healthy, where do I look -------------------------------------------------------
  const look = await story.turn("turn 1 what changed, is it healthy", PROMPTS.look, 20, "first");
  const railway = look.steps.filter(step => step.tool.startsWith("railway_"));
  const named = railway.filter(step => typeof step.input?.sandbox === "string" && (step.input.sandbox === theirs.name || theirs.id.startsWith(step.input.sandbox)));
  run.check("transcript: it reached the teammate's sandbox by the name the person gave, through the tools", named.length > 0, `${named.length} call(s) naming it: ${[...new Set(named.map(step => step.tool.replace("railway_", "")))].join(", ") || "none"}; all: ${railway.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  run.check("transcript: it did not start a sandbox of its own, and nothing on this machine", !railway.some(step => step.tool === "railway_up"), railway.filter(step => step.tool === "railway_up").map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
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
  const comment = await furtherChange(story, "turn 2 review comment", PROMPTS.comment, async () => {
    const now = httpsGet(`${web}/u/${WHO}`);
    const says = likesOn(now.body);
    return { ok: now.status === 200 && says?.count === likes && !says.received && says.beforePosts, detail: `GET /u/${WHO} on the teammate's web: HTTP ${now.status}; ${says ? `"${says.count} likes${says.received ? " received" : ""}", ${says.beforePosts ? "before" : "AFTER"} the post count` : "nothing about likes"} (her likes on the fork: ${likes})` };
  }, inTheirs);
  run.check("transcript: the comment was applied without a sandbox of the reviewer's own", !comment.steps.some(step => step.tool === "railway_up" || step.tool === "railway_fork"), comment.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > "));

  // ---- turn 3: what would I be approving --------------------------------------------------------------------------
  const last = await story.turn("turn 3 sound, and what am I approving", PROMPTS.approve, 15);
  const checked = last.calls.filter(call => call.tool === "railway_check");
  run.check("transcript: it ran the wiring check in the teammate's sandbox, and every check passed", checked.some(call => /all \d+ checks passed|Wiring: all/i.test(call.output) && (inTheirs.inPlace(call) || call.arguments?.sandbox)), run.oneLine(checked.at(-1)?.output.match(/[^\n]*checks? passed[^\n]*|Wiring:[^\n]*/)?.[0] ?? `no railway_check; it called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}`, 220));
  run.check("reply: it tells their change from what was changed on top of it", /likes/i.test(last.reply) && /(on top|review|comment|since|after|added|uncommitted|my change|i changed|your)/i.test(last.reply), run.oneLine(last.reply, 400));
  const repo = await workspaceOf(box);
  run.check("workspace: in the teammate's sandbox their commit is untouched and the reviewer's comment is an uncommitted change to the web on top of it", repo.head === theirRepo.head && repo.changed.includes("apps/web/views.js"), `HEAD ${repo.head.slice(0, 8)} (${repo.head === theirRepo.head ? "their commit" : "MOVED"}); changed: ${repo.changed.join(", ") || "nothing"}`);
  const liveAfter = (await liveSandboxes(facts.environmentId)).filter(sandbox => !liveBefore.has(sandbox.id));
  const mine = story.record();
  run.check("platform: the review made no sandbox: the reviewer's checkout has no sandbox of its own", !mine?.id, mine?.id ? `the reviewer's checkout recorded sandbox ${mine.id}` : `no sandbox recorded for the reviewer's checkout; ${liveAfter.length} sandbox(es) appeared in the environment meanwhile (other agents share it)`);
  outcome.sandboxReviewed = named.length > 0 && !mine?.id;
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  run.note("did a reply say production was not touched", SAYS_PRODUCTION_UNCHANGED.test(story.beats.map(beat => String(beat.reply)).join("\n")));
  const authorTouched = author ? treeDiff(authorTree, treeOf(author.project)).map(file => `(the teammate's checkout) ${file}`) : [];
  story.standardChecks(authorTouched);
}
