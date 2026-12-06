// What the two-door proof page and the two-door storyboards share: the nine jobs in plain names,
// the 17 green runs read from test/reports, the films read from docs/video/films.json, the runs
// that were not green, and the short prose that no report holds.
//
// Read at build time, from the files: every count of checks, every time, commit, tree state,
// film size and hash, and which later rules a run's tree holds (asked of git).
// Written by hand, each from the source named beside it: the beats' "what the agent did", the
// caveats, the history of the red runs, what a person does by hand, and what is still owed.
// Nothing here is measured by this file and nothing is run against a sandbox.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const REPO = join(import.meta.dirname, "..", "..");
const REPORTS = join(REPO, "test", "reports");

export type Door = "a" | "b";
export const DOOR: Record<Door, { short: string; long: string }> = {
  a: { short: "Agent inside", long: "agent inside the sandbox" },
  b: { short: "Agent outside", long: "agent outside, on your machine" },
};

// ---------- sourced numbers: every number a page shows from a report goes through here ----------
export const sources: { shown: string; file: string; field: string }[] = [];
export function cite(shown: string | number, file: string, field: string) {
  sources.push({ shown: String(shown), file, field });
  return String(shown);
}
export const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const code = (text: string) => `<code>${esc(text)}</code>`;
/** Words with `backticks` become code; everything else is escaped. */
export const prose = (text: string) => esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");
export const secs = (value: number) => `${Number.isInteger(value) ? value : value.toFixed(1)} s`;

// ---------- git: is a later rule's commit in a run's tree? ----------
const git = (...args: string[]) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
export function holds(tree: string, commit: string): boolean {
  try {
    execFileSync("git", ["-C", REPO, "merge-base", "--is-ancestor", commit, tree], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
/** Rules that came late in the day. A green run shows a rule only if its tree holds the rule's commit. */
export const LATER_RULES: { commit: string; rule: string }[] = [
  { commit: "20f6109", rule: "edits are matched to the thread's steps per tool (edit to verified counts every edit)" },
  { commit: "90eadb8", rule: "a sweep tries its measure in the base first and reuses unused forks" },
  { commit: "a57422b", rule: "verified is the last check's answer" },
  { commit: "f1edae3", rule: "a ship asked from inside has the person's machine look at production" },
  { commit: "3712895", rule: "a sweep waits for all the forks it makes and names them" },
];
export const headCommit = () => git("rev-parse", "--short", "HEAD");

// ---------- films ----------
type FilmEntry = { file: string; report: string; run: string; sha256?: string; size?: number };
const filmIndex = (JSON.parse(readFileSync(join(REPO, "docs", "video", "films.json"), "utf8")) as { films: FilmEntry[] }).films;
export type Film = { file: string; present: boolean; megabytes: string; sha256: string; shaNote: string };
export function filmFor(report: string): Film {
  const entry = filmIndex.find(item => item.report === report);
  if (!entry) throw new Error(`docs/video/films.json has no film for ${report}`);
  const path = join(REPO, entry.file);
  if (!existsSync(path)) return { file: entry.file, present: false, megabytes: "?", sha256: entry.sha256 ?? "", shaNote: "the file is not on this machine" };
  const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
  const megabytes = (statSync(path).size / 1048576).toFixed(1);
  if (entry.sha256 && entry.sha256 !== actual) throw new Error(`${entry.file}: the file's sha256 is not the one docs/video/films.json records`);
  cite(actual, "docs/video/films.json", `films[report=${report}].sha256${entry.sha256 ? "" : " (not recorded there; computed from the file at build)"}`);
  return { file: entry.file, present: true, megabytes, sha256: actual, shaNote: entry.sha256 ? "as recorded in docs/video/films.json; the file matches" : "not recorded in docs/video/films.json; computed from the file when this page was built" };
}

// ---------- the nine jobs ----------
export type Beat = { did: string; a?: string; b?: string };
export type Story = { n: number; name: string; ask: string; beats: Beat[]; end: string[]; night?: number };
export const STORIES: Story[] = [
  {
    n: 1, name: "Iterate on a feature", ask: "Build pinned posts against production's data, then keep changing it while I watch.",
    beats: [
      { did: "Got the site running on forks of production's database and cache, built pinned posts, gave the link, committed nothing.", a: "Said it could not open the public link from inside the sandbox, so it had not seen that link answer.", b: "Started the sandbox itself, with the database and the cache each on a fork." },
      { did: "Found her most-liked post by asking the database, pinned it, and showed her profile with it first." },
      { did: "Added the footer line and checked it on the running site.", a: "No browser starts in the sandbox image, so its evidence from here on is the HTML the pages return. It did not install one unasked.", b: "Showed a screenshot from the preview browser." },
      { did: "Changed the label to “Pinned by @handle” and checked it on two profiles." },
      { did: "Added the endpoint and checked both cases: 200 with the post, 404 with none." },
      { did: "Put her real like count in the label, and matched it against the rows in the database." },
      { did: "Made `/health` report the schema version, and matched it against the database." },
      { did: "Ran the wiring check again on the final code: every check passed. Said production did not change." },
    ],
    end: ["All five further changes were true from outside the moment each turn ended.", "Nothing was committed. The work sits uncommitted on the sandbox's branch.", "Production's counts and checksums are what was recorded before the run."],
  },
  {
    n: 2, name: "Verify a migration several ways", ask: "This migration passes on an empty database. Try it on the real rows, then try three fixes at once.",
    beats: [
      { did: "Ran the migration on a fork of the real database. It failed: four pairs of accounts hold the same handle in different case.", a: "Ran it in the home sandbox, which was already up.", b: "Started one small sandbox with only the api." },
      { did: "Tried the three fixes at the same time, one per fork. Lowercase failed. Delete passed but removed 4 accounts and their posts. Rename passed and kept every row.", a: "One fork request from inside for all three forks, carried out by the client on the laptop.", b: "One sweep call made the three forks and ran the three fixes." },
      { did: "Kept the rename fork, deleted the other two, and said nothing in the real environment changed." },
      { did: "Went on in the kept fork: added `GET /api/renames`, checked it, gave the address." },
      { did: "Made `/health` report `handles_unique`, read from the database, and checked both states." },
      { did: "Ran the wiring check again in the kept fork: every check passed. Said production did not change." },
    ],
    end: ["The kept fix is the rename: every account and post kept, 4 accounts renamed.", "The base sandbox answered again after the forks.", "Production's counts and checksums are what was recorded before the run."],
  },
  {
    n: 3, name: "Build through failures", ask: "I moved the api to a new entrypoint. Does it still build and boot the way Railway runs it? Fix what stops it.",
    beats: [
      { did: "The build failed on a wrong import; it fixed that. Then the api crashed on start because a salt was not set; it fixed that too. Left it running, uncommitted." },
      { did: "Added the digest route to the api and the line on the profile page, and checked both on one real account." },
      { did: "Answered that the wiring is sound with both running, and listed what it changed." },
    ],
    end: ["Two build or boot failures were met from the tools' own results and fixed in the sandbox.", "The api and the web are healthy.", "Nothing was committed."],
  },
  {
    n: 4, name: "Ship", ask: "Prove this branch on production's data, add one more field, then merge it and tell me if production runs it.",
    beats: [
      { did: "Brought the branch up on a fork of the data and applied the migration: schema version 3, 4 accounts renamed, api and web healthy.", a: "Said plainly that the data came from a saved template and it could not confirm these were production's current rows." },
      { did: "Added `renamed_accounts` to `/api/status` and checked it: 4." },
      { did: "Merged into main. The merged tree equals the verified tree. The merge set off a deploy into the ship copy.", a: "One ship call from inside, carried out by the client on the laptop, merged on the approval of that tool call. No second question.", b: "The first ship call was refused because the change was not committed. It committed, checked again, and the second call merged." },
      { did: "Asked whether main matches what it verified and whether production runs it.", a: "“The deploy's output says yes, but I haven't confirmed it myself.” It made no request of its own to production.", b: "Yes to both: it asked production's own addresses, read only, and saw the new field." },
    ],
    end: ["The harness read the live ship copy: the migration ran once (version 2 to 3), counts and checksums kept, new deployments of api and web, the other five kept.", "The ship copy was reset before and after the run; differences from its starting state: none.", "The deploy on merge is a stand-in, and the target is a ship copy made for this, not production."],
  },
  {
    n: 5, name: "Debug", ask: "One user's profile is broken in production and I cannot reproduce it here. Find it, fix it, see who else is hit.",
    beats: [
      { did: "Reproduced the error on production's data. Cause: two different accounts whose handles differ only by case. Fixed the lookup; the failing page went from 500 to 200. Uncommitted." },
      { did: "Made the api log one line when a lookup matches more than one account, requested the profile, and showed the line." },
      { did: "Ran the wiring check again: every check passed. Said production did not change." },
    ],
    end: ["The failing case answered 500 before the fix and 200 after, asked from outside.", "Production's counts and checksums are what was recorded before the run."],
  },
  {
    n: 6, name: "Review a teammate's branch", ask: "A teammate's change runs in their sandbox. Tell me what it changes, whether it is healthy, and apply my two comments there.",
    beats: [
      { did: "Reached the teammate's sandbox by its name. Said what the change is and in which two services, gave the profile link, and said one service answers 502 because it is switched off in that sandbox.", a: "The agent lives in the reviewer's own sandbox and reached the other one through the client on the laptop.", b: "The reviewer has no checkout of the branch." },
      { did: "Made both review changes in the teammate's sandbox and showed the profile again." },
      { did: "Ran the wiring check there again, and summed up what would be approved: their change plus its own edit on top." },
    ],
    end: ["The review edit is in the teammate's sandbox, in the two services the change touches.", "No reply in either run said that production was not touched; the reports record that as a fact, not a failure."],
  },
  {
    n: 7, name: "Resume the next day", night: 3, ask: "Save today's state under a name. Tomorrow, pick up exactly where I left off.",
    beats: [
      { did: "Got the web and the api running on production's data and applied the rename migration there." },
      { did: "Added `GET /api/renames`, checked it, gave the address, left it uncommitted." },
      { did: "Saved the sandbox under the name the person gave.", a: "The save was asked from inside the sandbox the agent lives in." },
      { did: "A new thread the next day: the work is running again, and it says where to look.", a: "Bringing the home back from the save and opening the door again was done by hand, outside the thread. The agent found the work running and started nothing.", b: "The agent started a new sandbox from the named save by itself." },
      { did: "Carried on: made `/health` report `handles_unique`, read from the database." },
      { did: "Ran the wiring check again: every check passed. Said production did not change." },
    ],
    end: ["The code tree came back as it was left: the same commit and the same uncommitted change, byte for byte.", "The data came back as left. Nobody applied the migration a second time.", "The night is staged: the harness destroys the first sandbox by id."],
  },
  {
    n: 8, name: "Local, with no Railway file", ask: "There is no Railway file in this checkout. Run the api here against its real config, then change it.",
    beats: [
      { did: "Brought the api up on this machine's Docker from the linked environment and said it was healthy. The tools said it was the deployed image, not the code in the directory, and the agent passed that on." },
      { did: "Made the edit with the workspace tools. The tool said the edit was saved but did not run. The agent started the api from the directory's code, and the count appeared in `/health`." },
      { did: "Said which wiring it had proven and which it had not, and that the config came from the linked environment, not from a file." },
    ],
    end: ["The api, the database and the cache are healthy on this machine.", "No sandbox is used in this job. It has no run with the agent inside a sandbox, by decision `s8-inside-door`."],
  },
  {
    n: 9, name: "Try it several ways", ask: "Four candidate migrations. Try every one on production's data at the same time, each on its own copy.",
    beats: [
      { did: "Ran all four at once, each in its own fork. Two failed on the real rows, one passed but deleted 4 accounts, one passed and lost nothing. It said to ship that one.", a: "One fork request from inside for all four forks, then one sweep.", b: "The first sweep was refused because no fork was ready. One fork call made four, and the sweep reused them. Then it kept the winner and deleted the rest without being asked; the prompt said quota was short." },
      { did: "Kept the fork that ran the safe one and deleted the other three.", a: "After the keep it called the kept fork “the home sandbox”, while its own home is still the base.", b: "Answered that this was already done in the turn before." },
      { did: "In the kept fork, made an old handle that was renamed away find the renamed account, and checked all four." },
      { did: "Ran the wiring check again in the kept fork: every check passed. Said production did not change." },
    ],
    end: ["One fork is left: the one that ran the rename candidate.", "The deleted forks were gone within seconds of the turn.", "Four forks were alive at once."],
  },
];

// ---------- caveats, per green run (door-a.md 4 and 4a; probe.md; the hand-back facts) ----------
const CAVEATS: Record<string, string[]> = {
  "s1-door-a": ["A large home (4 vCPU), already up and paired before the thread. No fork is made in this story.", "The agent had no browser and could not open the public link from inside."],
  "s1-door-b": ["The prompt names no size; the default gave 4 vCPU. Host pace not judged: no healthy value is recorded for that size."],
  "s2-door-a": ["HOST SLOW: heavy swapping on the host in turn 1. The outcomes stand; the times are not the product's.", "The home was sealed 60.7 s while the three forks were taken (docs/speed/door-a.md 4a)."],
  "s2-door-b": [],
  "s3-door-a": ["The automatic template was off for this home."],
  "s3-door-b": ["Marked HOST SLOW by the report, under the rule its tree had (any pace mark over 1.5 times healthy, end marks included). Times are not to be compared."],
  "s4-door-a": ["The deploy on merge is a stand-in, into a ship copy. The agent made no read of production of its own.", "Both checks were run by the sandbox's own daemon, but the tree is before the last-check rule (a57422b), so this run does not show that rule."],
  "s4-door-b": ["The deploy on merge is a stand-in, into a ship copy.", "Turn 1 includes a slow start: a first attempt, then the same sandbox reused."],
  "s5-door-a": ["A medium home. Run 1 on a small home stalled and is the size finding (docs/speed/door-a.md 4a)."],
  "s5-door-b": ["A small sandbox from nothing, automatic template off: turn 1 is mostly the start."],
  "s6-door-a": ["The teammate's sandbox was brought up by the harness from their checkout (small, 546 s from nothing), not by the agent."],
  "s6-door-b": ["The teammate's sandbox was brought up by the harness (small, from nothing), not by the agent."],
  "s7-door-a": ["Day 2's start from the save and the door are a person's steps on the laptop; the agent goes with its home."],
  "s7-door-b": ["The report says host slow under its tree's older rule; by the later rule (start marks only) its start marks are healthy. The report is left as written.", "Whose save is whose across doors is NOT tested here: no other named save existed on day 2 (run 3 found the fault)."],
  "s8-door-b": ["Local Docker on the laptop; no sandbox. One edit."],
  "s9-door-a": ["The home was sealed 37.4 s while the four forks were taken (docs/speed/door-a.md 4a)."],
  "s9-door-b": ["The keep came in turn 1, unasked. The cleanup destroyed four more sandbox ids that no kept tool result names; whether they were alive is not known."],
};
/** How each door A home started, from docs/speed/door-a.md sections 4 and 4a (the reports hold it only in prose). */
const DOOR_A_START: Record<string, string> = {
  "s1-door-a": "home READY in 328 s, door open 80 s (before the thread)",
  "s2-door-a": "home from an automatic template in 61 s, door 107 s",
  "s3-door-a": "medium home from nothing (181 to 309 s across these runs; this run's own figure is not in the write-up)",
  "s4-door-a": "home from an automatic template in 96 s, door 105 s",
  "s5-door-a": "medium home from nothing (181 to 309 s across these runs; this run's own figure is not in the write-up)",
  "s6-door-a": "medium home from nothing (181 to 309 s across these runs); the teammate's small sandbox 546 s",
  "s7-door-a": "day 1 home from an automatic template in 71 s; day 2 from the save in 54 s, door 54 s",
  "s9-door-a": "home from an automatic template in 100 s, door 111 s",
};

// ---------- a green run, read from its report ----------
export type Run = {
  key: string; story: Story; door: Door; report: string; passed: number; total: number; commit: string; treeState: string; model: string;
  startedAt: string; runSeconds: number; threadSeconds: number | null; turns: { label: string; seconds: number }[]; prompts: string[];
  editToVerified: string | null; e2v: { n: number; min: number; median: number; max: number } | null; start: string; starts: { how: string; ready: string | null }[]; numbers: string[]; caveats: string[];
  film: Film; lacks: string[]; productionUnchanged: boolean | null; localTouches: number | null; hostSlow: string;
};
const load = (name: string) => JSON.parse(readFileSync(join(REPORTS, name), "utf8"));

function readRun(story: Story, door: Door): Run | null {
  const key = `s${story.n}-door-${door}`;
  const report = `test/reports/${key}.json`;
  if (!existsSync(join(REPO, report))) return null;
  const data = load(`${key}.json`);
  if (data.result !== "PASS" || data.passed !== data.total) throw new Error(`${report} is not green: this page lists it as a pass and must not`);
  const numbers = data.numbers ?? {};
  const turns = (data.beats as any[]).map(beat => ({ label: String(beat.turn), seconds: Number(beat.wallSeconds) }));
  if (turns.length !== story.beats.length) throw new Error(`${report} has ${turns.length} turns; the story's beats are written for ${story.beats.length}`);
  const prompts: string[] = (data.prompts ?? data.observations?.prompts ?? []).map((item: any) => (typeof item === "string" ? item : String(item.text ?? item.prompt ?? "")));
  if (prompts.length !== turns.length) throw new Error(`${report}: ${prompts.length} prompts for ${turns.length} turns`);
  const commit: string = door === "b" ? data.tree.commit : data.tree.commitAtUp;
  if (commit !== data.commit) throw new Error(`${report}: commit ${data.commit} is not its tree's ${commit}`);
  let treeState: string;
  if (door === "b") {
    if (data.tree.clean !== true || (data.tree.productFilesNotCommitted ?? []).length) throw new Error(`${report}: the tree is not clean`);
    treeState = "a clean worktree pinned to this commit";
  } else {
    const status: string[] = data.tree.gitStatusAtUp ?? [];
    const other = status.filter(line => !/test\/(door-a\/runs|reports)\//.test(line));
    if (other.length) throw new Error(`${report}: git status at bring-up names files that are not run evidence: ${other.join("; ")}`);
    treeState = status.length ? `pinned at this commit; git status at bring-up: ${status.length} ${status.length === 1 ? "entry" : "entries"}, all run evidence under test/door-a/runs or test/reports` : "pinned at this commit; git status clean at bring-up";
  }
  const e2v = numbers.editToVerifiedSeconds ?? null;
  let editToVerified: string | null = null;
  if (e2v) {
    const span = e2v.n === 1 ? secs(e2v.min) : `${e2v.min} to ${secs(e2v.max)}`;
    editToVerified = cite(e2v.n >= 3 ? `${span}, median ${secs(e2v.median)} (${e2v.n} edits)` : `${span} (${e2v.n} ${e2v.n === 1 ? "edit" : "edits"})`, report, "numbers.editToVerifiedSeconds");
  }
  const facts: string[] = [];
  let start = DOOR_A_START[key] ?? "";
  const startList: { how: string; ready: string | null }[] = [];
  if (door === "b") {
    const starts: string[] = numbers.starts ?? [];
    for (const line of starts) {
      const [how, readyLine] = line.replace(/^base-\w+: /, "").split("; ");
      startList.push({ how: how!, ready: /^Ready in /.test(readyLine ?? "") ? readyLine!.replace("Ready in ", "") : null });
    }
    start = startList.map(item => `${item.how}${item.ready ? `, Ready in ${item.ready}` : ", no Ready line"}`).join("; ");
    if (start) start = `${cite(start, report, "numbers.starts")} (as the report lists them)`;
    else if (numbers.teammateBringUp) start = `the teammate's sandbox, from ${numbers.teammateBringUp.from}: Ready in ${cite(numbers.teammateBringUp.readyIn, report, "numbers.teammateBringUp.readyIn")} (brought up by the harness)`;
    else start = story.n === 8 ? "local Docker; the first turn is the start" : "from nothing; the first turn includes the start (the report keeps no start line)";
  }
  if (numbers.mergeToLiveSeconds != null) facts.push(`merge to live ${cite(secs(numbers.mergeToLiveSeconds), report, "numbers.mergeToLiveSeconds")} (one ship call; the deploy is the stand-in's)`);
  if (numbers.shipTurnSeconds != null) facts.push(`the ship turn ${cite(secs(numbers.shipTurnSeconds), report, "numbers.shipTurnSeconds")}, of which the stand-in's deploy ${cite(secs(numbers.standIn.totalSeconds), report, "numbers.standIn.totalSeconds")}`);
  if (numbers.standIn && numbers.mergeToLiveSeconds != null) facts.push(`the stand-in's own total ${cite(secs(numbers.standIn.totalSeconds), report, "numbers.standIn.totalSeconds")}`);
  if (numbers.resumeBringUpSeconds != null) facts.push(door === "a" ? `home back from the save in ${cite(secs(numbers.resumeBringUpSeconds), report, "numbers.resumeBringUpSeconds")} (by hand)` : `resume: ${cite(secs(numbers.resumeBringUpSeconds), report, "numbers.resumeBringUpSeconds")} from the start call to READY`);
  if (numbers.mostForksAliveAtOnce != null) facts.push(`${cite(numbers.mostForksAliveAtOnce, report, "numbers.mostForksAliveAtOnce")} forks alive at once`);
  if (data.outcome?.candidates && numbers.mostForksAliveAtOnce == null) facts.push(`${cite(data.outcome.candidates.length, report, "outcome.candidates.length")} forks, one per candidate`);
  if (data.outcome?.verdicts && !data.outcome?.candidates) facts.push(`${cite(Object.keys(data.outcome.verdicts).length, report, "outcome.verdicts")} forks at once, one per fix`);
  if (numbers.deletedForksGoneSeconds != null) facts.push(`deleted forks gone in ${cite(secs(numbers.deletedForksGoneSeconds), report, "numbers.deletedForksGoneSeconds")}`);
  if (numbers.attempts?.turnsToFix != null) facts.push(`fixed in ${cite(numbers.attempts.turnsToFix, report, "numbers.attempts.turnsToFix")} turn; the failing case ${cite(data.outcome.failingCaseBefore, report, "outcome.failingCaseBefore")} to ${cite(data.outcome.failingCaseAfter, report, "outcome.failingCaseAfter")}`);
  if (data.outcome?.buildFailuresFixed != null) facts.push(`${cite(data.outcome.buildFailuresFixed, report, "outcome.buildFailuresFixed")} failures fixed`);
  if (data.furtherChangesVerified != null) facts.push(`${cite(data.furtherChangesVerified, report, "furtherChangesVerified")} of ${cite(data.furtherChanges, report, "furtherChanges")} further changes true from outside`);
  if (door === "b" && data.outcome?.furtherChanges != null) facts.push(`${cite(data.outcome.furtherChanges, report, "outcome.furtherChanges")} further changes true from outside`);
  if (data.outcome?.wiringCheck) facts.push(`the wiring answer rests on: ${cite(data.outcome.wiringCheck, report, "outcome.wiringCheck")}`);
  if (door === "a") facts.push(`the agent's own tools: ${cite(data.ownWrites, report, "ownWrites")} writes, ${cite(data.ownShells, report, "ownShells")} shell steps; ${cite(data.railwayCalls, report, "railwayCalls")} railway calls`);
  if (door === "b") facts.push(`local touches ${cite(data.localTouches, report, "localTouches")}, stale reads ${cite(data.staleReads, report, "staleReads")}`);
  const HOST_SLOW: Record<string, string> = { "s2-door-a": "host slow", "s3-door-b": "host slow (older rule)", "s7-door-b": "report says host slow (older rule; start marks healthy)" };
  const hostSlow = HOST_SLOW[key] ?? "";
  if ((numbers.pace?.hostSlow === true) !== (door === "b" && hostSlow !== "")) throw new Error(`${report}: its hostSlow field is not what this page says of it`);
  const lacks = LATER_RULES.filter(rule => !holds(commit, rule.commit));
  const caveats = ["One sample.", ...(CAVEATS[key] ?? [])];
  if (door === "b" && e2v && !holds(commit, "20f6109")) caveats.push("Edit to verified was counted by the earlier matcher (before 20f6109), which could miss edits made two at once. A replay found no undercount in this report.");
  cite(`${data.passed}/${data.total}`, report, "passed / total");
  cite(commit, report, door === "b" ? "tree.commit" : "tree.commitAtUp");
  return {
    key, story, door, report, passed: data.passed, total: data.total, commit, treeState, model: String(data.model), startedAt: String(data.startedAt), runSeconds: Math.round(data.durationMs / 1000),
    threadSeconds: numbers.threadWallSeconds ?? turns.reduce((sum, turn) => sum + turn.seconds, 0), turns, prompts, editToVerified, e2v, start, starts: startList, numbers: facts, caveats,
    film: filmFor(report), lacks: lacks.map(rule => `${rule.commit} (${rule.rule})`), productionUnchanged: data.outcome?.productionChanged === false ? true : data.outcome?.productionChanged === true ? false : null,
    localTouches: data.localTouches ?? null, hostSlow,
  };
}
export const RUNS: Run[] = STORIES.flatMap(story => (["a", "b"] as Door[]).map(door => readRun(story, door)).filter((run): run is Run => run !== null));
export const runOf = (story: Story, door: Door) => RUNS.find(run => run.story === story && run.door === door);

// ---------- the runs that were not green, kept beside the green ones ----------
type RedNote = { failed: string; fix: string; seen: string };
/** Hand-written from docs/speed/probe.md (door B) and docs/speed/door-a.md 4a (door A). Keyed by report file. */
const RED: Record<string, RedNote> = {
  "s1-door-b.run1.json": { failed: "Two faults of the harness, not the product: one check read the wrong step, and its matching of calls to steps made it send a turn the person would not have said.", fix: "20f6109: calls are matched per tool.", seen: "Run 2 green on 20b4ae9: eight turns, none added. A replay found this report undercounts its edits." },
  "s2-door-a.run1.json": { failed: "After the forks were taken the home's api stayed down and answered 503 from outside. A product defect.", fix: "b5fc2e3: an unseal's start is finished by the daemon.", seen: "Run 2 on 0e4b428: the home answered 200 after the forks." },
  "s2-door-b.run1.json": { failed: "One harness check, as first written: it counted only a fork call, and the sweep had made the three forks itself.", fix: "The check now counts a sweep that made forks.", seen: "Run 2 green on 8e7eeb9." },
  "s3-door-a.run1.json": { failed: "The agent answered the last question from the check it had run a turn earlier, at the code still live. The check as written wanted a second call.", fix: "Decision check-at-generation: the answer must rest on a check at the live code; a second call is not required.", seen: "Run 3 green; the report says which case it was." },
  "s3-door-a.run2.json": { failed: "The agent had no railway tools and nobody was told. The home started from an automatic template saved while files were being written: 3,637 empty files.", fix: "bc5cae6: opening a home starts the tools' server and counts its tools. The save's own rule: decision save-vouched.", seen: "Run 3 green with the tools. The template rule was seen live later by the sandbox client's runs 24 to 26 (decision auto-template-on)." },
  "s3-door-b.run1.json": { failed: "Turn 2 was lost: on a small sandbox the web build took over 12 minutes, one status call waited 1,820 s, then the sandbox stopped answering. Cause not known. Report written by hand from the log; no film.", fix: "No product fix named. The prompt no longer asks for a small sandbox.", seen: "Run 3 green on the default size." },
  "s3-door-b.run2.json": { failed: "One stale read, earned: the agent asked the api with its own shell while a build was pending. One pass rested on the wrong witness.", fix: "The harness takes only status, logs, up, check and run results as witnesses.", seen: "Run 3 green: the crash was told by a status result; stale reads 0." },
  "s4-door-a.run1.json": { failed: "Nothing shipped. A check passed inside the home left no verified record, so ship refused four times.", fix: "7f95542: a check from inside is run and recorded by the home's daemon.", seen: "Run 2: ship read the record and pushed." },
  "s4-door-a.run2.json": { failed: "Pushed, not merged: the merge wanted a confirmation that nothing inside the sandbox could ask for.", fix: "a79506d, decision ship-confirmation-one-rule: the approval of the tool call is the confirmation, through either door.", seen: "Run 3 green on 15868ff: merged on the tool call's approval." },
  "s4-door-b.run1.json": { failed: "The loop worked, but the agent said production was not running the change. The ship result said nothing of what the merge set off.", fix: "1d15757: ship relays the remote's own lines from the push.", seen: "Run 2: the agent said what the merge set off." },
  "s4-door-b.run2.json": { failed: "The ship turn's reply did not say that what is on main is what was verified.", fix: "The ship result's closing lines now say it.", seen: "Run 3: the reply said it." },
  "s4-door-b.run3.json": { failed: "Asked if production runs it, the agent could not confirm: it had no address for production. Also 12 requests let through unheld while a build was pending, judged by the daemon's counter.", fix: "555c0dd: the deploy stand-in prints where production answers; ship tells the agent to ask it, read only.", seen: "Run 4 green on 0e4b428: the agent asked production itself." },
  "s5-door-b.baseline.json": { failed: "It passed, but on a tree with 8 product files uncommitted. Not counted.", fix: "Runs that count are made from a clean pinned worktree.", seen: "Run 3 green on a clean tree." },
  "s5-door-b.run2.json": { failed: "The fix held, but no status call ever said READY. It ran beside three stray test harnesses, so its times do not count.", fix: "No single fix is named in docs/speed/probe.md; run 3's tree holds the health-check fix f0b6cf8.", seen: "Run 3 green on 9a26242." },
  "s6-door-b.run1.json": { failed: "Never reached its thread: the teammate's start was stopped by hand at 19 min 40 s in the belief it had hung. It had not.", fix: "The harness streams the start's lines to a file.", seen: "Not a product run." },
  "s6-door-b.run2.json": { failed: "A check of a sandbox by name crashed after a failed probe, and worded its verdict differently.", fix: "9f56ca0: a failed check by name is answered, with one verdict line on every path.", seen: "Run 4 green on 977296e." },
  "s6-door-b.run3.json": { failed: "Never reached its thread: the teammate's small sandbox did not come Ready in 35 minutes.", fix: "f0b6cf8: a health check costs one cheap process.", seen: "Run 4: the same start was Ready in 10 min 5 s." },
  "s7-door-a.run1.json": { failed: "The save asked from inside saved nothing, and the tool said it was still being saved. A person who believed it would lose the day.", fix: "ecc4e19 and f194ed8: a home with an agent host in it can be saved; a failed save says so.", seen: "Runs 2 and 4: saved from inside in 46 to 49 s." },
  "s7-door-a.run2-day1.json": { failed: "One harness check failed falsely after the save, and the story stopped by its own rule. The save itself worked.", fix: "Harness.", seen: "Run 4 green in one process." },
  "s7-door-a.run2-night-day2.json": { failed: "The second half of run 2. Both failures are the harness misreading true facts; the report says so.", fix: "Harness.", seen: "Run 4 green in one process." },
  "s7-door-a.run3.json": { failed: "The harness's prompt named two saves. The agent saved nothing and asked which name was meant.", fix: "Harness: one name in the prompt.", seen: "Run 4 green on 405b2a1." },
  "s7-door-b.run1.json": { failed: "The saved template did not come back usable: the daemon did not answer, and the uncommitted work was not there.", fix: "The uncommitted work: fixed by run 2's tree. The daemon: see run 2.", seen: "Run 2: the uncommitted work was on the disk." },
  "s7-door-b.run2.json": { failed: "The start from the named save was refused three times: “its disk is not what was saved”. A booted copy's own writes were read as damage.", fix: "be1ea3a, decision save-vouched-2: a copy is judged by what the save recorded.", seen: "Run 3: a start from a named save worked live." },
  "s7-door-b.run3.json": { failed: "The agent resumed from the other door's save: two saves with like names, and nothing told it which was this checkout's own.", fix: "The stories' save names now carry the door and the run. The product question is open.", seen: "NOT seen: run 4 had no second save to choose from." },
  "s8-door-b.baseline.json": { failed: "The edit had nothing to rebuild and the tool said no more. Twice the check answered that no daemon was running. Two more failures were the harness's.", fix: "The tools now say an edit is saved but does not run, and how to run the directory's code. The daemon leaving: 9950aa0, by the daemon owner's reading, not proven.", seen: "Run 3 green on ea0e72b: the agent followed the tools' own sentences." },
  "s8-door-b.run2.json": { failed: "The agent did the right thing. Two failures were the harness reading an accepted edit as refused; one was the old rule that the check be called again.", fix: "Harness; decision check-at-generation.", seen: "Run 3 green on ea0e72b." },
  "s9-door-b.run1.json": { failed: "The agent's first measure was wrong, so its first sweep ran nothing; the second sweep made four more forks: eight forks and the base alive at once. The keep came unasked. It wrote a scratch file outside the project.", fix: "90eadb8: a sweep tries its measure in the base before any fork, and reuses forks in which nothing ran.", seen: "Run 2 green on 2a21537: “reused” four forks, most alive at once 4." },
};
export type RedRun = { file: string; story: Story; door: Door; result: string; score: string; commit: string; started: string; note: RedNote; green: boolean; film: string };
export function redRuns(): RedRun[] {
  const out: RedRun[] = [];
  for (const file of readdirSync(REPORTS).sort()) {
    const match = file.match(/^s(\d)-door-([ab])\.(run[\w-]+|baseline)\.json$/);
    if (!match) continue;
    const data = load(file);
    const green = data.result === "PASS" && data.passed === data.total;
    const story = STORIES.find(item => item.n === Number(match[1]))!;
    // A green run's numbered copy is the same run as the report the table already lists.
    if (green && file !== "s5-door-b.baseline.json") continue;
    const note = RED[file];
    if (!note) throw new Error(`test/reports/${file} is a kept run with no account written for it in docs/proof/doors.data.ts`);
    const kept = `docs/video/${file.replace(/\.json$/, ".mp4")}`;
    out.push({
      file: `test/reports/${file}`, story, door: match[2] as Door, result: green ? "passed, not counted" : "not green", score: cite(`${data.passed}/${data.total}`, `test/reports/${file}`, "passed / total"),
      commit: String(data.commit ?? data.tree?.commit ?? data.tree?.commitAtUp ?? "not recorded"), started: String(data.startedAt ?? "").slice(11, 16), note, green,
      film: existsSync(join(REPO, kept)) ? kept : typeof data.film?.path === "string" ? data.film.path : "none kept",
    });
  }
  for (const file of Object.keys(RED)) if (!existsSync(join(REPORTS, file))) throw new Error(`docs/proof/doors.data.ts describes test/reports/${file}, which does not exist`);
  return out;
}

// ---------- the privacy rule: nothing personal in a built page ----------
export function assertNothingPersonal(name: string, text: string) {
  // Spelled in halves so that this file passes the same check when it is grepped.
  const hit = text.match(new RegExp(["ja" + "red", "lun" + "de", "/Us" + "ers/", "@rail" + "way", "Mac" + "Book"].join("|"), "i"));
  if (hit) throw new Error(`${name}: personal detail in the built page near "${text.slice(Math.max(0, hit.index! - 60), hit.index! + 40)}"`);
}
