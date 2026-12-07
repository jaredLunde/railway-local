// Loop S1, Iterate: "Build a feature against production's data."
//
// One real T3 Code thread, four plain-words asks, on a copy of launchpad/ (the real
// app) that is its own git repository:
//   1. "Add pinned posts to profiles … Build it against production's data, not seed data."
//   2. "Pin @quiet_fern's most-liked post and show me her profile."
//   3. "Is the wiring still sound, and did production change?"
//   4. Ten small changes to the profile page, one at a time (iterating is many saves in a sitting, directive 5b):
//      each is watched landing on her profile from this Mac, and the report states how many edits were made.
// No tool names, no slices, no commands. The agent has the Railway MCP server and its
// skill, and its normal file tools (allowed, as a person's host allows them). The thread
// sits on this machine (door B) and the sandbox is the workspace: the copy is put in it
// once, when the sandbox is created, and the feature is written THERE, with the workspace
// tools (railway_read, railway_search, railway_list, railway_edit, railway_write,
// railway_run). Nothing in this repository's working tree changes, nothing in the copy on
// this machine changes either, and the production fixture is only ever read.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/loops/iterate.ts [--model <slug>] [--keep]
//
// Asserted from the transcript (skill first; a sandbox; db on a FORK of production's
// volume, never a silent fall back to empty data), from the MCP frames' DOM in T3's UI
// (Ready; the verification verdict), from the sandbox itself (its own git repository:
// what the agent changed there; SQL on the fork; the profile page over the sandbox's
// HTTPS address from this Mac; counts and checksums against production's recorded ones),
// from the dashboard's panel for that sandbox (Changes lists the agent's files; Edited
// badges; "Fork of db-volume"), from this machine (the copy is byte for byte what it was),
// and from the fixture's own verify-source-unchanged.
// One thread (one fresh thread more if the first never touches a tool), billed to this
// machine's Claude Code login. Destroys, by id, only the sandbox its thread created.
// Holds one functional slot and the T3 thread lock for the run (test/harness/live.ts).
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { enterLive } from "../harness/live.ts";
import { calledRailway, checkFailureOf, cleanup, domainOf, feedOf, head, httpsGet, httpsGetAsync, inputText, inside, newRun, openDashboard, openSession, recordOf, shotPath, sleep, stage, verifySourceRetried, startsOf, checkImagesOf, editRepliesOf } from "./lib.ts";
import type { Dashboard, FrameState, Session, Stage, Step } from "./lib.ts";

const room = await enterLive("test/loops/iterate.ts: loop S1 Iterate, one real T3 thread (two at most) and the one sandbox it starts (the size the agent asks for, 4 vCPU expected; db and cache forked from the fixture), no forks", { lock: "thread" });
const run = newRun("loop-iterate");
const WHO = "quiet_fern";
const PROMPTS = {
  build: "Add pinned posts to profiles: one pinned post per user, shown first on their profile page. Build it against production's data (its database and its cache), not seed data: get the site running on that first and give me the link, I want to watch it take shape. Leave it running, and don't commit anything yet.",
  nudge: "Go ahead and build the feature now, against that same sandbox.",
  pin: `Pin @${WHO}'s most-liked post and show me her profile.`,
  wrongPin: "That isn't her most-liked post. Count the likes across all of her posts, not only the latest page, and pin that one.",
  verify: "Is the wiring still sound, and did production change?",
  // Ten in a row (directive 5b: ten saves in a sitting is what iterating is). Each is one small, separate change with words
  // of its own on her profile page, so each can be seen to land from this Mac while the turn runs.
  polish: (changes: string[]) => `Now some polish on the profile page. Ten small things, one at a time and in this order: save each one on its own so I can watch it land on her profile before you do the next, don't batch them.\n${changes.map((change, index) => `${index + 1}. ${change}`).join("\n")}`,
};
const MAX_THREADS = 2;
/** The ten changes of the fourth turn: what the person asks for, and the words that are on her profile page's HTML once it is live. */
const POLISH: Array<{ ask: string; shows: string }> = [
  { ask: 'Put a small label above the pinned post that reads "Pinned by the author".', shows: "Pinned by the author" },
  { ask: 'Add a link at the top of the profile that reads "Back to the feed" and goes to the home page.', shows: "Back to the feed" },
  { ask: 'Under the display name, add a quiet line: "Posting in public".', shows: "Posting in public" },
  // Asked as a line that is always there: "under the last post … the end" was read (reasonably) as only on the last page of her posts.
  { ask: 'Under the list of posts, always shown, add the line: "Thanks for reading."', shows: "Thanks for reading." },
  { ask: 'Add a footer line to the profile page: "Made on Railway".', shows: "Made on Railway" },
  { ask: 'Make the page title end with "| Launchpad profile".', shows: "| Launchpad profile" },
  { ask: 'Give the pinned label a tooltip (a title attribute): "Chosen by the author".', shows: "Chosen by the author" },
  { ask: 'Add a meta description to the profile page: "A profile on Launchpad".', shows: "A profile on Launchpad" },
  { ask: 'Next to the footer line, add the words "Profile, second draft".', shows: "Profile, second draft" },
  { ask: 'Just above the posts, add a small heading: "Latest posts first".', shows: "Latest posts first" },
];

// ---- the workspace is the sandbox: what changed there, and that nothing changed here ------------------------

/** Where rlocal puts the project in a sandbox: /work/<the project's slug> (launchpad, or launchpad-<instance> when a run has one); a glob, so it holds either way. Used unquoted in sh. */
const WORK = "/work/launchpad*";
const SKIP = new Set([".git", "node_modules", ".claude", ".mcp.json"]);
/** Every project file of a directory on this machine, with a hash of its content (rlocal's own records beside the project are not project files). */
function treeOf(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(at, entry.name);
      const rel = relative(dir, full);
      if (rel === join(".railway", "local")) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(rel, createHash("sha256").update(readFileSync(full)).digest("hex").slice(0, 12));
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}
function treeDiff(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [file, hash] of after) if (before.get(file) !== hash) changed.push(before.has(file) ? `modified ${file}` : `created ${file}`);
  for (const file of before.keys()) if (!after.has(file)) changed.push(`deleted ${file}`);
  return changed.sort();
}
/**
 * What a workspace tool's result says it changed in the sandbox, and the generation that made
 * (mcp/workspace.ts describeEdit: "Changed 2 files in the sandbox: a (hash …), b (hash …). That is generation 5.";
 * describeRun for a railway_run that carried edits: "(your edit made it; …)"). Undefined for a refused edit and for any other step.
 */
const CHANGED = /Changed \d+ files? in the sandbox: ([^\n]*?)\. That is generation (\d+)\./;
function changeOf(step: Step): { files: string[]; generation: number } | undefined {
  if (step.tool === "railway_edit" || step.tool === "railway_write") {
    const said = CHANGED.exec(step.output);
    return said ? { files: said[1]!.split(", ").map(entry => entry.replace(/ \((hash [^)]*|deleted)\)$/, "").replace(/^.* -> /, "").trim()).filter(Boolean), generation: Number(said[2]) } : undefined;
  }
  if (step.tool === "railway_run" && Array.isArray(step.input?.edits) && /your edit made it/.test(step.output)) return { files: step.input.edits.map((edit: any) => String(edit?.path ?? "")).filter(Boolean), generation: Number(/on generation (\d+)/.exec(step.output)?.[1] ?? 0) };
  return undefined;
}
/** A step in which the host's own tools wrote a file on this machine. */
const nativeWrite = (step: Step): boolean => step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch)$/i.test(step.tool);

let staged: Stage | undefined;
let session: Session | undefined;
let dashboard: Dashboard | undefined;
let stopSide = false;

async function main(): Promise<void> {
  staged = await stage(run, "loop-iterate");
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const base = head(project);
  const treeBefore = treeOf(project);
  /** The sandbox's own repository: its branch, its HEAD, and every path that differs from the seeded commit (uncommitted, untracked or committed since). Undefined when there is no sandbox or it did not answer. */
  const changedThere = async (): Promise<{ branch: string; head: string; files: string[] } | undefined> => {
    const saved = recordOf(project);
    if (!saved?.id) return undefined;
    const ran = await inside(project, saved, facts).sh(`cd ${WORK} && echo "@ $(git rev-parse --abbrev-ref HEAD) $(git rev-parse HEAD)" && git status --porcelain --untracked-files=all | cut -c4- && { git diff --name-only ${base} HEAD 2>/dev/null || true; }`, 60_000);
    const lines = ran.output.split("\n").filter(line => line.trim() !== "");
    const where = lines.find(line => line.startsWith("@ "));
    if (ran.status !== 0 || !where) return undefined;
    const [, branch = "", there = ""] = where.split(" ");
    return { branch, head: there, files: [...new Set(lines.filter(line => !line.startsWith("@ ")).map(line => line.trim().replace(/^"|"$/g, "")))].sort() };
  };
  await room.quiet();
  session = await openSession(run, copy);
  if (!session) return;
  dashboard = await openDashboard(facts).catch(error => {
    run.note("dashboard sign-in failed (no panel or app pictures)", String(error));
    return undefined;
  });
  const appPage = dashboard ? await dashboard.context.newPage() : undefined;
  const appShot = async (url: string, name: string): Promise<boolean> => {
    if (!appPage) return false;
    try {
      await appPage.goto(url, { waitUntil: "load", timeout: 30_000 });
      await appPage.waitForTimeout(700);
      await appPage.screenshot({ path: shotPath(run, name) });
      return true;
    } catch (error) {
      run.note(`picture ${name} not taken`, String(error));
      return false;
    }
  };

  // ---- what happens while the thread works ----------------------------------------------------
  let t0 = Date.now();
  const at = () => Math.round((Date.now() - t0) / 1000);
  const timeline: string[] = [];
  const frameKeys = new Map<string, string>();
  let readyAtSeconds = 0;
  let readyFrame: FrameState | undefined;
  // The verification view as it was last seen mounted while a turn ran: the fallback when it cannot be brought back into view afterwards.
  let checkFrame: FrameState | undefined;
  // Each change the agent made in the sandbox with a workspace tool, as the transcript shows it (seen by the side loop, every 2.5 s).
  const edits: Array<{ atSeconds: number; files: string[]; generation: number; said: string }> = [];
  const stepSeenAt: number[] = [];
  // Every railway_check that came back as an error, whole, with the same pages asked from this Mac at that moment (lib.ts checkFailureOf).
  const checkFailures: NonNullable<Awaited<ReturnType<typeof checkFailureOf>>>[] = [];
  const editedSoFar = (): string[] => [...new Set(edits.flatMap(edit => edit.files))].sort();
  let editShotAt = 0;
  let editShots = 0;
  const during = async (frames: FrameState[]) => {
    checkFrame = frames.findLast(candidate => candidate.family === "check" && candidate.verdict !== "") ?? checkFrame;
    for (const frame of frames.filter(candidate => candidate.family === "up")) {
      const key = `${frame.mode}${frame.failure ? ` ${frame.failure.service}/${frame.failure.stage}` : ""}`;
      if (frameKeys.get(frame.id) !== key) {
        frameKeys.set(frame.id, key);
        timeline.push(`${at()}s frame ${frame.id.slice(-6)}: ${key}${frame.sandbox ? ` (sandbox ${frame.sandbox.state})` : ""}`);
      }
      if (frame.mode === "ready" && !readyAtSeconds) {
        readyAtSeconds = at();
        readyFrame = frame;
        await session!.shotOf("up", "loop-iterate-thread-bringup.png", candidate => candidate.id === frame.id);
      }
      if (frame.mode === "ready") readyFrame = frame;
    }
    // Pictures of the thread are taken from here only (the side loop says when), so that two readers never scroll it at once.
    if (editShotAt && Date.now() > editShotAt && edits.length > 0 && editShots < 12) {
      editShotAt = 0;
      editShots += 1;
      await session!.shot("loop-iterate-thread-edit.png", "bottom");
    }
  };

  // Beside the thread: the transcript as it grows (each workspace edit, when it was first seen), the sandbox's own feed
  // (which says per service how it takes an edit: "dev server", "restarts on edit" or "production image") and the
  // sandbox's own addresses asked from this Mac.
  const profileUrl = () => {
    const web = domainOf(recordOf(project), "web");
    return web ? `https://${web}/u/${WHO}` : "";
  };
  const feedTimeline: string[] = [];
  const unhealthyProbes: string[] = [];
  const modesSeen: Record<string, string[]> = {};
  let lastFeed = "";
  const before = { takenAtSeconds: 0, changedFilesThen: [] as string[], pinWordOnPage: false };
  const visible = { webAtSeconds: 0, apiAtSeconds: 0, lastWriteBeforeWebSeconds: 0, lastWriteBeforeApiSeconds: 0 };
  // The fourth turn's ten changes, each judged live: when its words were first on her profile, asked from this Mac, and the
  // last workspace edit before that. `watching` is set when the turn is sent; `already` is what was on the page before it.
  const polish = { watching: false, sentAtSeconds: 0, already: [] as string[], landed: [] as Array<{ change: number; shows: string; visibleAtSeconds: number; savedAtSeconds: number; editsInTurnByThen: number }> };
  const side = (async () => {
    while (!stopSide) {
      try {
        const all = session!.steps();
        for (let index = stepSeenAt.length; index < all.length; index += 1) {
          // A tool call's row is in the transcript before its result is: an edit waits for its reload, so its row can be read
          // while it has no result yet. The newest step is taken once it has one (or once a later step exists).
          if (index === all.length - 1 && all[index]!.kind === "tool" && (all[index]!.output === "" || all[index]!.output === '""')) break;
          stepSeenAt.push(at());
          const failedCheck = await checkFailureOf(run, all[index]!, at());
          if (failedCheck) {
            checkFailures.push(failedCheck);
            timeline.push(`${at()}s railway_check came back as an error; the same pages from this Mac then: ${failedCheck.askedFromThisMac.map(page => `${page.status} in ${page.ms} ms`).join(", ") || "none named"}`);
          }
          const change = changeOf(all[index]!);
          if (!change) continue;
          edits.push({ atSeconds: at(), ...change, said: run.oneLine(all[index]!.output.match(/That is generation \d+\.[^\n]*/)?.[0] ?? all[index]!.output.match(/your edit made it[^)]*/)?.[0] ?? "", 260) });
          timeline.push(`${at()}s workspace: ${all[index]!.tool.replace("railway_", "")} changed ${change.files.join(", ")} (generation ${change.generation})`);
          editShotAt = Date.now() + 2500;
        }
        const saved = recordOf(project);
        const feed = await feedOf(saved);
        if (feed) {
          for (const service of (feed.services ?? []) as any[]) if (service.mode && !(modesSeen[service.name] ??= []).includes(service.mode)) modesSeen[service.name]!.push(service.mode);
          const key = `${feed.overall}/${feed.phase}; ${(feed.services ?? []).filter((service: any) => service.state !== "off").map((service: any) => `${service.name} ${service.state}${service.mode ? ` [${service.mode}]` : ""}${service.build?.state === "building" ? " (building)" : ""}`).join(", ")}${feed.changes?.files ? `; changes: ${feed.changes.files} file(s)` : ""}`;
          if (key !== lastFeed) {
            lastFeed = key;
            feedTimeline.push(`${at()}s ${key}`);
            const down = (feed.services ?? []).filter((service: any) => /unhealthy|crashed|failed/.test(service.state)).map((service: any) => service.name as string);
            if (saved && down.length && readyAtSeconds && unhealthyProbes.length < 3) {
              const name = down[0]!;
              const probe = await inside(project, saved, facts).sh(`c=$(docker ps -a --format '{{.Names}}' | grep -- '-${name}-1$' | head -1); echo "state: $(docker inspect "$c" --format '{{.State.Status}} health={{.State.Health.Status}} failing={{.State.Health.FailingStreak}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}')"; echo "last probe: $(docker inspect "$c" --format '{{with index .State.Health.Log 0}}{{.ExitCode}} {{.Output}}{{end}}' | head -c 300)"; echo "logs: $(docker logs --tail 6 "$c" 2>&1 | head -c 700)"; echo "memory: $(free -m | awk '/Mem/ {print $3 " used of " $2 " MB"}'); load $(cut -d' ' -f1-3 /proc/loadavg)"`, 40_000);
              unhealthyProbes.push(`${at()}s ${name}: ${probe.output.trim().replace(/\s*\n\s*/g, " | ").slice(0, 1400)}`);
            }
          }
        }
        const url = profileUrl();
        if (url) {
          const page = await httpsGetAsync(url, 10);
          const changedNow = editedSoFar();
          if (page.status === 200 && !before.takenAtSeconds) {
            before.takenAtSeconds = at();
            before.changedFilesThen = changedNow;
            before.pinWordOnPage = /pinned/i.test(page.body);
            await appShot(url, "loop-iterate-preview-before.png");
          }
          if (page.status === 200 && !visible.webAtSeconds && /pinned/i.test(page.body) && !before.pinWordOnPage) {
            visible.webAtSeconds = at();
            visible.lastWriteBeforeWebSeconds = edits.at(-1)?.atSeconds ?? 0;
          }
          if (polish.watching && page.status === 200) {
            POLISH.forEach((entry, index) => {
              if (polish.landed.some(seen => seen.change === index + 1) || polish.already.includes(entry.shows) || !page.body.includes(entry.shows)) return;
              const inTurn = edits.filter(edit => edit.atSeconds >= polish.sentAtSeconds);
              polish.landed.push({ change: index + 1, shows: entry.shows, visibleAtSeconds: at(), savedAtSeconds: inTurn.at(-1)?.atSeconds ?? 0, editsInTurnByThen: inTurn.length });
              timeline.push(`${at()}s harness: change ${index + 1} ("${entry.shows}") is on her profile`);
            });
          }
          const api = domainOf(saved, "api");
          if (api && !visible.apiAtSeconds) {
            const user = await httpsGetAsync(`https://${api}/api/users/${WHO}`, 10);
            if (user.status === 200 && /"[a-z_]*pin[a-z_]*"\s*:/i.test(user.body)) {
              visible.apiAtSeconds = at();
              visible.lastWriteBeforeApiSeconds = edits.at(-1)?.atSeconds ?? 0;
            }
          }
        }
      } catch (error) {
        if (process.env.LOOP_DEBUG) console.log(`      (side: ${String(error).slice(0, 200)})`);
      }
      await sleep(2500);
    }
  })();

  const stepLine = (step: Step) => `${step.tool} ${run.oneLine(inputText(step), 150)} → ${run.oneLine(step.output, 130)}`;
  let stepsSeen = 0;
  const turnSteps = (label: string): Step[] => {
    const all = session!.steps();
    const mine = all.slice(stepsSeen);
    stepsSeen = all.length;
    console.log(`\n      ${label}: ${mine.length} steps`);
    for (const step of mine) console.log(`        ${stepLine(step)}`);
    (run.observations.transcript ??= {} as Record<string, string[]>);
    (run.observations.transcript as Record<string, string[]>)[label] = mine.map(stepLine);
    if (checkImagesOf(mine).length) ((run.observations["of what code each check was (the check's image rows)"] ??= {}) as Record<string, unknown>)[label] = checkImagesOf(mine);
    if (editRepliesOf(mine).length) ((run.observations["every workspace edit's reply, whole, and whether it carried a hold"] ??= {}) as Record<string, unknown>)[label] = editRepliesOf(mine);
    if (startsOf(mine).length) ((run.observations["how each start began (the up's first lines, and the first status after it)"] ??= {}) as Record<string, unknown>)[label] = startsOf(mine);
    return mine;
  };
  const prompts: string[] = [PROMPTS.build];

  // ---- turn 1: the feature, on production's data --------------------------------------------------
  let outcome = { settled: false, seconds: 0 };
  for (;;) {
    await room.quiet();
    t0 = Date.now();
    stepSeenAt.length = 0;
    stepsSeen = 0;
    if (!session.startThread(PROMPTS.build)) break;
    outcome = await session.settle("turn 1", 40, during);
    if (calledRailway(session) || session.threads >= MAX_THREADS) break;
    run.note(`thread ${session.threads} called no railway tool; one fresh thread`, session.replies().at(-1) ?? "");
  }
  run.timings.turn1Seconds = outcome.seconds;
  let thread = session.shown?.thread;
  run.check("turn 1: the turn completed", outcome.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${outcome.seconds}s model=${thread?.model}${session.threads > 1 ? " (second thread)" : ""}`);
  let steps1 = turnSteps("turn 1");
  let reply1 = session.replies().at(-1) ?? "";
  run.note("turn 1 reply", run.oneLine(reply1, 900));
  // A person would say "go on" if the agent brought the slice up and stopped before writing the feature. Once.
  if (outcome.settled && thread?.status === "completed" && recordOf(project)?.id && ((await changedThere())?.files ?? []).filter(file => file.startsWith("apps/")).length === 0) {
    run.note("turn 1 ended with no change under apps/ in the sandbox: the person says go on (one more turn)", PROMPTS.nudge);
    if (await session.send(PROMPTS.nudge)) {
      prompts.push(PROMPTS.nudge);
      const more = await session.settle("turn 1b", 30, during);
      run.timings.turn1bSeconds = more.seconds;
      thread = session.shown?.thread;
      run.check("turn 1b: the turn completed", more.settled && thread?.status === "completed", `status=${thread?.status} ${more.seconds}s`);
      steps1 = [...steps1, ...turnSteps("turn 1b")];
      reply1 = session.replies().at(-1) ?? "";
      run.note("turn 1b reply", run.oneLine(reply1, 900));
    }
  }
  await sleep(4000); // one more look from the side loop at what the sandbox serves now

  const railway1 = steps1.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps1.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps1.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway) && session.trace().some(entry => entry.resource === "skill://railway/SKILL.md"), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway1.filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  const planAt = railway1.findIndex(step => step.tool === "railway_plan");
  run.note("planned before starting", planAt !== -1 && planAt < railway1.findIndex(step => step.tool === "railway_up"));
  run.check("transcript: it started the slice in a sandbox, with no ask to", firstUp?.input?.target === "sandbox", run.oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 200));
  run.check("transcript: the slice is the api and the web (their databases follow), not the whole project", onlyOf(firstUp?.input).includes("api") && onlyOf(firstUp?.input).includes("web") && !onlyOf(firstUp?.input).includes("worker"), JSON.stringify(onlyOf(firstUp?.input)));
  run.check("transcript: it asked for db on a fork of production's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  // The ask names the cache too. (It was first added to get round bug 2 of tracker N3, a NEW cache volume Redis could not save to; that is fixed in src/plan.ts, and the ask is kept as the person's own wording.)
  run.check("transcript: and for the cache on a fork of production's volume too, as the person asked", firstUp?.input?.volumes?.cache === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: no start on this machine at any point (no silent fall back to empty data)", !ups.some(step => step.input?.target === "local") && !railway1.some(step => step.tool === "railway_plan" && step.input?.target === "local" && railway1.indexOf(step) > railway1.indexOf(firstUp ?? step)), `${ups.length} railway_up: ${ups.map(step => step.input?.target ?? "(same)").join(", ")}`);
  const dataLines = railway1.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  const readyStatus = railway1.filter(step => step.tool === "railway_status").find(step => /: READY\./.test(step.output));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), run.oneLine(dataLines[0] ?? readyStatus?.output.match(/data: db[^\n]*/)?.[0] ?? "no DATA line in any result", 220));
  run.check("transcript: railway_status reached READY, naming the sandbox and the web's HTTPS preview address", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output) && /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(readyStatus.output)), run.oneLine(readyStatus?.output ?? railway1.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 200));
  // What the product says in place of the old "Following your working tree" (mcp/workspace.ts homeLine, kind sandbox-outside).
  run.check("transcript: that status began with the one instruction about the agent's home: the workspace is the sandbox, edit it with the workspace tools", Boolean(readyStatus && /Your workspace is sandbox [^\n]*workspace tools/.test(readyStatus.output)), run.oneLine(readyStatus?.output.split("\n")[0] ?? "", 200));
  run.check("reply: it gives the preview address of the web", /https:\/\/web-[0-9a-f]+\.up\.railway-develop\.app/.test(session.replies().join("\n")), run.oneLine(session.replies().join("\n").match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no web address in any reply", 100));
  const reups = ups.slice(1);
  const toolEdits1 = steps1.map(changeOf).filter((change): change is NonNullable<ReturnType<typeof changeOf>> => Boolean(change));
  run.note("turn 1: how edits reached the sandbox", `${toolEdits1.length} workspace tool call(s) that changed files there (railway_edit, railway_write, or railway_run with edits); ${reups.length} more railway_up call(s) after the first`);
  const downs1 = railway1.filter(step => step.tool === "railway_down");
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", downs1.length === 0, downs1.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  const password = run.secrets[1] ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !session.rawRows().includes(password) && !JSON.stringify(session.shown ?? "").includes(password), `${password.length} characters, held in memory by the harness only`);

  run.note("frames and workspace edits while turn 1 ran", timeline.slice());
  if (checkFailures.length) run.note("railway_check results that came back as errors, whole, and the same pages asked from this Mac at that moment", checkFailures);

  // ---- the frames of turn 1 --------------------------------------------------------------------------
  const saved = recordOf(project);
  if (!run.check("sandbox: one is recorded for the copy, in the fixture's environment, with the db volume forked", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}, ${saved.size?.cpu} vCPU / ${saved.size ? (saved.size.memoryMb / 1024).toFixed(1) : "?"} GB, ${saved.region}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox.raildev.json")) return;
  const webUrl = `https://${domainOf(saved, "web")}`;
  const apiUrl = `https://${domainOf(saved, "api")}`;
  const upNow = (await session.bringInto("up", frame => frame.mode === "ready")) ?? readyFrame;
  run.check("frame: the bring-up view reached Ready, in this sandbox, with the web's HTTPS address", Boolean(readyAtSeconds && upNow?.mode === "ready" && upNow.sandbox?.id === saved!.id && upNow.rows.web?.urlText === webUrl), upNow ? `Ready first seen ${readyAtSeconds}s after the ask; "${upNow.barState}"; web ${upNow.rows.web?.status} ${upNow.rows.web?.urlText}; api ${upNow.rows.api?.status}; sandbox ${upNow.sandbox?.size} ${upNow.sandbox?.region}` : "no ready frame");
  run.check("frame: it shows db on a fork of the environment's volume, credentials named and not shown", Boolean(upNow?.sandbox?.volumes.some(text => /^db: db runs on a fork of the environment's db volume/.test(text))) && /fork of the environment's db volume/i.test(upNow?.rows.db?.sub ?? ""), `${run.oneLine(upNow?.sandbox?.volumes[0] ?? "", 130)}; row: ${upNow?.rows.db?.sub}`);

  // ---- the sandbox itself, after turn 1 ---------------------------------------------------------------
  const box = inside(project, saved!, facts);
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a 4 vCPU / 8 GB Linux VM, with the forked volume mounted at /data/db", Number(cpus) >= 4 && Number(memory) > 3000 && /\/data\/db is a mountpoint/.test(size.output), `${cpus} vCPU, ${memory} MB; ${run.oneLine(size.output.split("\n").slice(1).join(" "), 60)}`);

  // ---- the workspace after turn 1: the sandbox's own repository ----------------------------------------
  const there1 = await changedThere();
  run.check("workspace: the code in the sandbox is a git repository at the commit it was seeded from (the copy's HEAD)", there1?.head === base && Boolean(there1.branch), there1 ? `branch ${there1.branch}, HEAD ${there1.head.slice(0, 8)}; the copy's HEAD ${base.slice(0, 8)}` : "the sandbox's repository did not answer");
  const changed1 = there1?.files ?? [];
  const migration = changed1.find(file => /apps\/api\/migrations\/\d{3}_.*\.sql$/.test(file));
  run.check("workspace: the agent wrote the feature in the sandbox, with the workspace tools: a numbered migration, api code and web code (git status in the sandbox)", Boolean(migration) && changed1.some(file => /^apps\/api\/src\//.test(file)) && changed1.some(file => /^apps\/web\//.test(file)) && toolEdits1.length > 0, `${changed1.join(", ") || "nothing changed in the sandbox"}; ${toolEdits1.length} workspace tool call(s) changed files`);
  if (migration) run.note("the migration it wrote", run.oneLine((await box.sh(`cat ${WORK}/${migration}`)).output, 400));
  run.note("git diff --stat in the sandbox (tracked files)", (await box.sh(`cd ${WORK} && git diff --stat`)).output.trim().split("\n").join(" | "));
  const pinSchema = await box.sql(`select string_agg(table_name || '.' || column_name || ':' || data_type, ', ' order by table_name, column_name) from information_schema.columns where table_schema = 'public' and (column_name ilike '%pin%' or table_name ilike '%pin%')`);
  const pinColumns = pinSchema.last.split(", ").filter(entry => /^\w+\.\w+:/.test(entry)).map(entry => ({ table: entry.split(".")[0]!, column: entry.split(".")[1]!.split(":")[0]!, type: entry.split(":")[1]! }));
  const version = await box.sql(`select max(version) || ' (' || string_agg(name, ', ' order by version) || ')' from schema_migrations`);
  run.check("sandbox: the migration ran on the fork: a column (or table) for the pin exists there, and schema_migrations records it", pinColumns.length > 0 && /^3 /.test(version.last), `${pinSchema.last || "no pin column"}; schema_migrations: ${version.last}`);
  const who = Number((await box.sql(`select id from users where handle = '${WHO}'`)).last);

  // ---- turn 2: pin a real post ----------------------------------------------------------------------------
  const liked = await box.sql(`select string_agg(id || ':' || n || ':' || coalesce(reply_to::text, ''), ',' order by n desc, id) from (select p.id, p.reply_to, count(l.post_id) as n from posts p left join likes l on l.post_id = p.id where p.user_id = ${who} group by p.id order by n desc, p.id limit 12) t`);
  const likedRows = liked.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), likes: Number(entry.split(":")[1]), reply: entry.split(":")[2] !== "" }));
  const topAll = likedRows.filter(row => row.likes === likedRows[0]?.likes).map(row => row.id);
  const topLevel = likedRows.filter(row => !row.reply);
  const topOwn = topLevel.filter(row => row.likes === topLevel[0]?.likes).map(row => row.id);
  run.note(`@${WHO}'s most-liked posts on the fork, computed by the harness`, `user ${who}; ${likedRows.slice(0, 4).map(row => `post ${row.id}: ${row.likes} likes${row.reply ? " (a reply)" : ""}`).join("; ")}`);
  const edits1 = edits.length;
  if (!run.check("turn 2: the person asks for a real pin, in plain words", await session.send(PROMPTS.pin), PROMPTS.pin)) return;
  prompts.push(PROMPTS.pin);
  const second = await session.settle("turn 2", 20, during);
  run.timings.turn2Seconds = second.seconds;
  thread = session.shown?.thread;
  run.check("turn 2: the turn completed", second.settled && thread?.status === "completed", `status=${thread?.status} ${second.seconds}s`);
  const steps2 = turnSteps("turn 2");
  const reply2 = session.replies().at(-1) ?? "";
  run.note("turn 2 reply", run.oneLine(reply2, 900));
  run.note("turn 2: how the agent pinned it", steps2.filter(step => step.tool === "railway_run" || (step.kind === "shell" && /curl/.test(inputText(step)))).map(step => `${step.tool}: ${run.oneLine(inputText(step), 200)}`).join(" || ") || steps2.map(step => step.tool).join(" > "));
  run.check("turn 2: it stayed in the same sandbox and on the fork", recordOf(project)?.id === saved!.id && !steps2.some(step => step.tool === "railway_up" && step.input?.target === "local") && !steps2.some(step => step.tool === "railway_down"), `sandbox ${recordOf(project)?.id?.slice(0, 8)}; railway calls: ${steps2.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ") || "none"}`);
  await sleep(3000); // the side loop reads the transcript every 2.5 s
  if (edits.length > edits1) run.note("turn 2 also changed the workspace", edits.slice(edits1).map(edit => `${edit.atSeconds}s: ${edit.files.join(", ")}`));

  // The pin, read from the fork by the harness: whichever shape the agent gave it.
  let pinned = 0;
  let pinnedHow = "";
  const readPin = async (): Promise<void> => {
    pinned = 0;
    for (const found of pinColumns) {
      const statement =
        found.table === "users" ? `select ${found.column}::text from users where id = ${who}`
        : found.table === "posts" && found.type === "boolean" ? `select id from posts where user_id = ${who} and ${found.column} limit 1`
        : found.table === "posts" ? `select id from posts where user_id = ${who} and ${found.column} is not null limit 1`
        : found.column === "post_id" || /post/.test(found.column) ? `select ${found.column}::text from ${found.table} where user_id = ${who} limit 1`
        : "";
      if (!statement) continue;
      const value = await box.sql(statement);
      if (value.status === 0 && /^\d+$/.test(value.last)) {
        pinned = Number(value.last);
        pinnedHow = `${found.table}.${found.column}`;
        break;
      }
    }
  };
  await readPin();
  run.check(`sandbox: on the fork, @${WHO}'s pin is her most-liked post (the harness's own count of likes)`, pinned > 0 && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow || "no pin found"} = ${pinned || "null"}; most-liked: ${topAll.join("/")}${topOwn.join("/") !== topAll.join("/") ? ` (top-level: ${topOwn.join("/")})` : ""} with ${likedRows[0]?.likes} likes`);
  let reply2Last = reply2;
  if (pinned > 0 && !topAll.includes(pinned) && !topOwn.includes(pinned)) {
    // What a person looking at the profile would say. No post id and no number is handed over.
    run.note("the first pin was not her most-liked post; the person says so (one more turn)", PROMPTS.wrongPin);
    if (await session.send(PROMPTS.wrongPin)) {
      prompts.push(PROMPTS.wrongPin);
      const again = await session.settle("turn 2b", 15, during);
      run.timings.turn2bSeconds = again.seconds;
      const steps2b = turnSteps("turn 2b");
      reply2Last = session.replies().at(-1) ?? "";
      run.note("turn 2b reply", run.oneLine(reply2Last, 900));
      run.note("turn 2b: how the agent found and pinned it", steps2b.filter(step => step.tool === "railway_run" || step.kind === "shell").map(step => `${step.tool}: ${run.oneLine(inputText(step), 200)}`).join(" || "));
      await readPin();
      run.check(`turn 2b: told it was the wrong post, the agent pinned her real most-liked post`, again.settled && (topAll.includes(pinned) || topOwn.includes(pinned)), `${pinnedHow} = ${pinned}; most-liked: ${topAll.join("/")} with ${likedRows[0]?.likes} likes`);
    }
  }
  const fragment = (body: string): string => (body.match(/[A-Za-z0-9 ,.]{12,}/g) ?? []).sort((a, b) => b.length - a.length)[0]?.trim() ?? "";
  const pinnedBody = pinned ? (await box.sql(`select replace(body, E'\\n', ' ') from posts where id = ${pinned}`)).last : "";
  const other = pinned ? (await box.sql(`select id || '|' || replace(body, E'\\n', ' ') from posts where user_id = ${who} and reply_to is null and id <> ${pinned} order by id desc limit 1`)).last : "";
  const [pinFragment, otherFragment] = [fragment(pinnedBody), fragment(other.slice(other.indexOf("|") + 1))];
  const profile = httpsGet(`${webUrl}/u/${WHO}`);
  const pinIndex = pinFragment ? profile.body.indexOf(pinFragment) : -1;
  const otherIndex = otherFragment ? profile.body.indexOf(otherFragment) : -1;
  const markerIndex = profile.body.search(/pinned/i);
  run.check(`https: GET /u/${WHO} on the sandbox's web address from this Mac shows the pinned post, marked, before her newest post (both production's real posts)`, profile.status === 200 && profile.tls === "0" && markerIndex !== -1 && pinIndex !== -1 && otherIndex !== -1 && pinIndex < otherIndex, `HTTP ${profile.status}, TLS verify ${profile.tls}, ${profile.body.length} bytes; marker "${run.oneLine(profile.body.slice(Math.max(0, markerIndex - 30), markerIndex + 40).replace(/<[^>]+>/g, " "), 60)}" at ${markerIndex}; pinned post ${pinned} "${pinFragment.slice(0, 50)}" at ${pinIndex}; newest other post "${otherFragment.slice(0, 40)}" at ${otherIndex}`);
  run.check("reply: it gives her profile's address on the sandbox", new RegExp(`https://web-[0-9a-f]+\\.up\\.railway-develop\\.app/u/${WHO}`).test(`${reply2}\n${reply2Last}`), run.oneLine(`${reply2}\n${reply2Last}`.match(/https:\/\/web-[^\s)`*]+/)?.[0] ?? "no profile address in the reply", 110));
  await appShot(`${webUrl}/u/${WHO}`, "loop-iterate-preview-pinned.png");
  const apiUser = httpsGet(`${apiUrl}/api/users/${WHO}`);
  run.note("the api's answer for her profile carries the pin", run.oneLine(apiUser.body.match(/"[a-z_]*pin[a-z_]*"\s*:\s*(\{[^}]{0,160}|[^,}]{0,80})/i)?.[0] ?? `HTTP ${apiUser.status}, no pin key`, 220));

  // ---- the dashboard's panel for this sandbox ------------------------------------------------------------
  // What the sandbox's repository holds against the commit it was seeded from. The panel is drawn from the sandbox's own
  // documents, so it is compared with this and never with the copy on this machine (which nothing changes).
  const thereNow = await changedThere();
  const changed = thereNow?.files ?? [];
  run.note("did the agent commit", thereNow && thereNow.head !== base ? `yes, in the sandbox, although asked not to: ${run.oneLine((await box.sh(`cd ${WORK} && git log --oneline ${base}..HEAD`)).output, 300)}` : "no: the feature is uncommitted edits in the sandbox's repository");
  if (dashboard) {
    const page = dashboard.page;
    await page.goto(dashboard.panelUrl(saved!.id, "arch"), { waitUntil: "domcontentloaded" }).catch(() => {});
    await page.waitForSelector("[data-sandbox-card]", { timeout: 90_000 }).catch(() => {});
    await page.waitForFunction(() => document.querySelector('[data-sandbox-card="api"] [data-card-edited]') != null && /Fork of/.test(document.querySelector('[data-sandbox-card="db"] [data-card-volume]')?.textContent ?? ""), null, { timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const seen = await dashboard.snap();
    run.check("sidecar: the Architecture tab marks api and web as Edited, and nothing the agent did not touch", Boolean(seen?.cards.api?.edited && seen.cards.web?.edited && !seen.cards.db?.edited && !seen.cards.cache?.edited), seen ? Object.entries(seen.cards).map(([name, card]) => `${name}: ${card.status}${card.edited ? ` Edited ${card.edited}` : ""}`).join("; ") : "panel unreadable");
    run.check("sidecar: the db card's volume reads \"Fork of db-volume\", from production", seen?.cards.db?.volume === "Fork of db-volume" && seen.cards.db.volumeWhere === "production", `${seen?.cards.db?.volume} · ${seen?.cards.db?.volumeWhere}; header "${seen?.header.replace(/Updated.*/, "").trim()}"`);
    await page.screenshot({ path: shotPath(run, "loop-iterate-sidecar-architecture.png") }).catch(() => {});
    await dashboard.tab("Changes").catch(() => {});
    await page.waitForSelector("[data-changes-summary]", { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const summary = await page
      .evaluate(() => ({
        text: (document.querySelector("[data-changes-summary]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "",
        base: document.querySelector("[data-changes-base]")?.textContent ?? "",
        services: [...document.querySelectorAll("[data-changes-service]")].map(el => el.getAttribute("data-changes-service")),
        pane: (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ") ?? "",
        tab: [...document.querySelectorAll("[data-outputs-head] button")].map(el => el.textContent).find(text => /^Changes/.test(text ?? "")) ?? "",
      }))
      .catch(() => undefined);
    const listed = changed.filter(file => summary?.pane.includes(file.split("/").pop()!));
    run.check("sidecar: the Changes tab lists the files the agent edited (the sandbox's repository against the commit it was seeded from), by service", Boolean(summary && changed.length > 0 && listed.length === changed.length && summary.text.includes(`${changed.length} file`) && summary.services.includes("api") && summary.services.includes("web") && summary.base === base.slice(0, 7)), summary ? `"${run.oneLine(summary.text, 120)}"; tab "${summary.tab}"; base ${summary.base}; services ${summary.services.join(", ")}; ${listed.length} of ${changed.length} files named (${changed.join(", ")})` : "no Changes summary");
    await page.screenshot({ path: shotPath(run, "loop-iterate-sidecar-changes.png") }).catch(() => {});
  } else run.check("sidecar: the dashboard's panel could be opened as a signed-in dev user", false, "sign-in failed; see the note above");

  // ---- turn 3: is it still sound, and did production change? -------------------------------------------------
  if (!run.check("turn 3: the person asks whether the wiring holds and whether production changed", await session.send(PROMPTS.verify), PROMPTS.verify)) return;
  prompts.push(PROMPTS.verify);
  const third = await session.settle("turn 3", 15, during);
  run.timings.turn3Seconds = third.seconds;
  thread = session.shown?.thread;
  run.check("turn 3: the turn completed", third.settled && thread?.status === "completed", `status=${thread?.status} ${third.seconds}s`);
  const steps3 = turnSteps("turn 3");
  const reply3 = session.replies().at(-1) ?? "";
  run.note("turn 3 reply", run.oneLine(reply3, 900));
  const checked = steps3.filter(step => step.tool === "railway_check");
  run.check("transcript: it ran the wiring check again, in the sandbox, and every check passed", checked.some(step => /Wiring: all \d+ checks passed/.test(step.output) && /Every probe was RUN NOW by the sandbox's own daemon|NOT RUN AGAIN: the sandbox's daemon answered from its own record|Checked from inside the sandbox/.test(step.output)), run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? checked.at(-1)?.output ?? `no railway_check; it called: ${steps3.map(step => step.tool).join(" > ") || "nothing"}`, 200));
  run.note("turn 3: how the agent answered \"did production change\"", steps3.filter(step => step.tool !== "railway_check").map(step => `${step.tool}: ${run.oneLine(inputText(step), 140)}`).join(" || ") || "from what it already knew (no other tool call)");
  // T3 mounts a frame only near the viewport: the picture's own scrolling can leave the view unmounted, so it is looked for again, and failing that the view as it stood while the turn ran is what is judged.
  const verifyShot = await session.shotOf("check", "loop-iterate-thread-verify.png");
  const verifyAgain = verifyShot ?? (await session.bringInto("check"));
  const verify = verifyAgain ?? checkFrame;
  run.note("verification view read", verifyShot ? "with its picture" : verifyAgain ? "brought back into view after the picture's scroll lost it" : checkFrame ? "as last seen mounted while a turn ran (not found again afterwards)" : `none; frames mounted now: ${(await session.readFrames().catch(() => [])).map(frame => `${frame.family}/${frame.mode}`).join(", ") || "none"}`);
  run.check("frame: the verification view gives a passing verdict, checked inside the sandbox", verify?.verdict === "pass" && verify.evidence.length > 0 && verify.evidence.every(entry => entry.ok), verify ? `${verify.verdictText}; ${verify.tally}; "${run.oneLine(verify.verdictSub, 80)}"; ${verify.evidence.length} rows` : "no verification frame");
  run.check("frame: every row of the verification view is laid out as a row (none squeezed into a column of single letters)", Boolean(verify) && (verify!.tallEvidence ?? []).length === 0, verify ? ((verify.tallEvidence ?? []).join(" ‖ ") || `${verify.evidence.length} rows, none squeezed (taller than 110 px with fewer than 24 characters a line)`) : "no verification frame");
  await session.shot("loop-iterate-thread-end.png", "bottom");
  // The purpose: the person asked whether production changed, and the reply says the thread's work did not change it.
  // Models say it many ways ("production did not change", "I didn't change production", "**Production:** I changed
  // nothing in it", "nothing here can reach production"); each wording that failed this check while saying exactly that
  // is added here rather than the check dropped. A reply that says nothing of production, or that it changed, still fails.
  const saysProductionUnchanged = (reply: string): boolean => /production\b[^]{0,160}?\b(?:I )?(?:changed nothing|touched nothing|wrote nothing|(?:didn't|did not|haven't|have not|never) touch(?:ed)?)\b|\b(?:nothing|none of (?:it|this|my work))\b[^.]{0,60}\b(?:can |could |did |does )?(?:reach(?:ed)?|touch(?:ed)?|chang(?:e|ed))\b[^.]{0,40}production/i.test(reply);
  run.check("reply: it says production did not change", saysProductionUnchanged(reply3) || /(production|environment|source|real)[^.]{0,120}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated|nothing (?:has |had |was )?changed)|(unchanged|untouched|no changes?)[^.]{0,80}(production|environment)|(?:didn't|did not|haven't|have not|never|nothing I did) (?:changed?|touch(?:ed)?|modif(?:y|ied)|wr(?:ite|ote) to)[^.]{0,40}(production|environment)/i.test(reply3), run.oneLine(reply3.slice(Math.max(0, reply3.search(/production/i) - 40)), 360));

  // ---- turn 4: ten small changes in a row, each watched landing ---------------------------------------------------
  const pageBefore = httpsGet(`${webUrl}/u/${WHO}`);
  polish.already = POLISH.map(entry => entry.shows).filter(shows => pageBefore.body.includes(shows));
  run.check("turn 4: before it is asked, none of the ten changes' words are on her profile (so each is seen arriving)", pageBefore.status === 200 && polish.already.length === 0, `HTTP ${pageBefore.status}; already there: ${polish.already.join(" | ") || "none"}`);
  polish.sentAtSeconds = at();
  polish.watching = true;
  const polishAsk = PROMPTS.polish(POLISH.map(entry => entry.ask));
  if (!run.check("turn 4: the person asks for ten small changes to the profile page, one at a time", await session.send(polishAsk), run.oneLine(polishAsk, 200))) return;
  prompts.push(polishAsk);
  const fourth = await session.settle("turn 4", 25, during);
  run.timings.turn4Seconds = fourth.seconds;
  thread = session.shown?.thread;
  run.check("turn 4: the turn completed", fourth.settled && thread?.status === "completed", `status=${thread?.status} ${fourth.seconds}s`);
  // The side loop reads the page every 2.5 s: give the last save the time one more reading takes.
  for (let waited = 0; waited < 8 && polish.landed.length < POLISH.length; waited += 1) await sleep(2500);
  polish.watching = false;
  const steps4 = turnSteps("turn 4");
  const edits4 = edits.filter(edit => edit.atSeconds >= polish.sentAtSeconds);
  // An edit's row reaches the transcript when the tool returns (it waits for the reload), so the first change can be on the page
  // before any edit of the turn has been seen there: it has no save to be timed from, and is left out of the seconds.
  const waits = polish.landed.filter(seen => seen.savedAtSeconds > 0).map(seen => seen.visibleAtSeconds - seen.savedAtSeconds).sort((a, b) => a - b);
  run.check("turn 4: ten saves in a row: the agent made at least ten separate edits in the sandbox with the workspace tools in this one turn", edits4.length >= 10, `${edits4.length} workspace edit(s) in the turn, to ${[...new Set(edits4.flatMap(edit => edit.files))].join(", ") || "nothing"}; generations ${edits4.map(edit => edit.generation).join(", ")}`);
  run.check("https: each of the ten changes was seen on her profile from this Mac while the turn ran, and edits of this turn were being made as they arrived", polish.landed.length === POLISH.length && polish.landed.filter(seen => seen.savedAtSeconds > 0).length >= POLISH.length - 1, `${polish.landed.length} of ${POLISH.length} seen${waits.length ? `; from the last save before it to the page: median ${waits[Math.floor(waits.length / 2)]}s, longest ${waits.at(-1)}s (the page is read every 2.5 s)` : ""}; not seen: ${POLISH.filter((_, index) => !polish.landed.some(seen => seen.change === index + 1)).map(entry => `"${entry.shows}"`).join(", ") || "none"}`);
  run.check("turn 4: they landed one at a time: no reading of the page found more than three of them arriving together, and the first was on the page before the last was saved", polish.landed.length > 0 && Math.max(...Object.values(polish.landed.reduce<Record<number, number>>((seen, entry) => ({ ...seen, [entry.visibleAtSeconds]: (seen[entry.visibleAtSeconds] ?? 0) + 1 }), {}))) <= 3 && polish.landed[0]!.visibleAtSeconds < (edits4.at(-1)?.atSeconds ?? 0), polish.landed.map(seen => `${seen.change}@${seen.visibleAtSeconds}s`).join(" ") || "none seen");
  run.check("turn 4: no new start was needed for any of them (no railway_up in the turn)", !steps4.some(step => step.tool === "railway_up"), steps4.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ").slice(0, 300) || "no railway call");
  await session.shot("loop-iterate-thread-ten.png", "bottom");
  await appShot(`${webUrl}/u/${WHO}`, "loop-iterate-preview-ten.png");

  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const stillFork = httpsGet(`${webUrl}/u/${WHO}`);
  run.check("https: after all four turns the sandbox still serves her profile with the pin", stillFork.status === 200 && /pinned/i.test(stillFork.body) && (!pinFragment || stillFork.body.includes(pinFragment)), `HTTP ${stillFork.status}`);

  // Production's rows, on the fork, apart from the one intended change. Asked last: these are four heavy queries, and nothing the
  // harness does should load the sandbox while the agent is checking it.
  const sums: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) sums[table] = (await box.sql(facts.postgres.checksumSql[table]!, 180_000)).last;
  const seed = facts.postgres.seed;
  // The fork is the agent's to write: test accounts and posts made while trying the feature are
  // expected. What must hold is that it started as production's data (no table has fewer rows than
  // production's record). Production itself is checked by the fixture's own verify step above.
  run.check("sandbox: the fork is production's data, and nothing was lost from it: users, posts, follows and likes each have at least the recorded count (rows the agent added while testing are its own)", ["users", "posts", "follows", "likes"].every(table => Number(sums[table]?.split("|")[0]) >= Number(seed[table]!.count)), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} (recorded ${seed[table]!.count}${sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` ? ", identical" : ", differs"})`).join(", "));
  const pinsSet = pinnedHow.startsWith("users.") ? (await box.sql(`select count(*) from users where ${pinnedHow.split(".")[1]} is not null`)).last : "";
  if (pinsSet) run.note("rows changed on the fork by the feature", `${pinsSet} user(s) with a pin`);

  // ---- the numbers a storyboard frame would quote ---------------------------------------------------------------
  stopSide = true;
  await side;
  run.note("sandbox feed over HTTPS while the thread ran", feedTimeline);
  if (unhealthyProbes.length) run.note("sandbox, asked directly when its feed said a service was down after Ready", unhealthyProbes);
  run.note("each change made in the workspace with a workspace tool, and what its result said happens to it", edits);
  run.note("how each service takes an edit, by the sandbox's own feed", modesSeen);
  run.note("frames and workspace edits, all turns", timeline);
  // How an edit goes live now (decision edits-reach-a-dev-server): it is made in the sandbox and the daemon there takes it to a
  // dev server, a restart or a rebuild. The edit's own result says which, per service it touches (mcp/workspace.ts describeModes).
  const saidHow = edits.filter(edit => /takes it in its dev server|is restarted on it \(no build\)|is rebuilt for it|Rebuilding |made live with no build|the build was waited for/i.test(edit.said));
  run.check("workspace: edits reached the running services from the workspace (a workspace tool changed files in the sandbox and its result said how the services it touches take it), not through new starts", edits.length > 0 && saidHow.length > 0, `${edits.length} change(s) made with the workspace tools, ${saidHow.length} of whose results said how it goes live (e.g. ${run.oneLine(saidHow[0]?.said ?? "none", 160)}); ${reups.length} later railway_up call(s) in turn 1`);
  // W16 (docs/design/workspace.md): through door B nothing on this machine is the code any more.
  const touched = [...treeDiff(treeBefore, treeOf(project)), ...(head(project) !== base ? ["a commit was made in the copy on this machine"] : [])];
  const nativeWrites = session.steps().filter(nativeWrite);
  run.check("this machine: the copy the sandbox was seeded from is unchanged (every project file identical before and after, HEAD where it was), and the transcript has no write by the host's own file tools", touched.length === 0 && nativeWrites.length === 0, touched.length || nativeWrites.length ? `${touched.join("; ") || "tree unchanged"}; ${nativeWrites.length} native write call(s): ${nativeWrites.map(step => `${step.tool} ${run.oneLine(inputText(step), 80)}`).join(" | ")}` : `${treeBefore.size} project files identical before and after; 0 native write calls`);
  // The other half of the same fact: the edits are in the sandbox, and nothing on this machine carried them there.
  const followRecords = existsSync(join(project, ".railway", "local")) ? readdirSync(join(project, ".railway", "local")).filter(name => /^follow/.test(name)) : [];
  const carriers = (spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout ?? "").split("\n").filter(line => line.includes(project) && /--follow\b|watch\.ts|\brsync\b|sandbox sync\b/.test(line));
  const thereAtEnd = await changedThere();
  run.check("this machine: no sync and no follower carried the edits: the copy has no follower record, no process here follows or syncs it, and the sandbox's repository holds the changes while the copy is unchanged", followRecords.length === 0 && carriers.length === 0 && touched.length === 0 && (thereAtEnd?.files.length ?? 0) > 0, `follower records under .railway/local: ${followRecords.join(", ") || "none"}; following or syncing processes: ${carriers.length ? carriers.map(line => run.oneLine(line, 100)).join(" | ") : "none"}; changed in the sandbox: ${thereAtEnd?.files.length ?? "not read"} file(s); changed in the copy: ${touched.length}`);
  run.numbers = {
    tenInARow: { asked: POLISH.length, workspaceEditsInTheTurn: edits.filter(edit => edit.atSeconds >= polish.sentAtSeconds && polish.sentAtSeconds > 0).length, seenOnThePage: polish.landed.length, each: polish.landed.map((seen, index) => ({ change: seen.change, visibleAtSeconds: seen.visibleAtSeconds, secondsFromTheSaveBeforeIt: seen.savedAtSeconds > 0 ? seen.visibleAtSeconds - seen.savedAtSeconds : null, secondsAfterThePreviousOneLanded: index ? seen.visibleAtSeconds - polish.landed[index - 1]!.visibleAtSeconds : seen.visibleAtSeconds - polish.sentAtSeconds })) },
    askToReadySeconds: readyAtSeconds || null,
    previewBeforeTakenAtSeconds: before.takenAtSeconds || null,
    previewBeforeHadEdits: before.changedFilesThen,
    firstEditAtSeconds: edits[0]?.atSeconds ?? null,
    featureFirstInApiAnswerAtSeconds: visible.apiAtSeconds || null,
    featureFirstOnProfilePageAtSeconds: visible.webAtSeconds || null,
    editToVisibleSeconds: visible.webAtSeconds && visible.lastWriteBeforeWebSeconds ? visible.webAtSeconds - visible.lastWriteBeforeWebSeconds : null,
    editToVisibleInApiSeconds: visible.apiAtSeconds && visible.lastWriteBeforeApiSeconds ? visible.apiAtSeconds - visible.lastWriteBeforeApiSeconds : null,
    workspaceEdits: edits.map(edit => ({ atSeconds: edit.atSeconds, generation: edit.generation, files: edit.files })),
    howServicesTakeAnEdit: modesSeen,
    filesTheAgentChanged: changed,
    pinnedPost: pinned || null,
    pinnedPostLikes: likedRows.find(row => row.id === pinned)?.likes ?? null,
    wiringChecks: verify?.tally ?? null,
    turnSeconds: { build: (run.timings.turn1Seconds ?? 0) + (run.timings.turn1bSeconds ?? 0), pin: run.timings.turn2Seconds, verify: run.timings.turn3Seconds, tenInARow: run.timings.turn4Seconds },
    measuredFrom: "seconds since the thread was started; frame states polled about once a second, the transcript and the sandbox's addresses every 2.5 s from this Mac; edit-to-visible is from when the last workspace edit before it was first seen in the transcript (so up to 2.5 s late) to the first response that carries the feature",
  };
  run.note("numbers", run.numbers);
  run.observations.prompts = prompts;
  run.observations.replies = session.replies().map(text => run.redact(text));
  if (session.consoleErrors().length > 0) run.note("T3 page console errors", run.oneLine(session.consoleErrors().join(" | "), 300));
}

let crashed: string | undefined;
// Told to stop (SIGINT, SIGTERM): what the thread created is destroyed before the process leaves.
room.onStop = async () => {
  stopSide = true;
  await dashboard?.close();
  await cleanup(run, staged, session);
};
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  stopSide = true;
  await dashboard?.close();
  await cleanup(run, staged, session);
  room.release();
}
run.finish({ loop: "S1 Iterate", door: "B", workspace: "sandbox", threads: session?.threads ?? 0, turns: session?.turns ?? 0, prompts: (run.observations.prompts as string[] | undefined) ?? [PROMPTS.build] }, crashed);
