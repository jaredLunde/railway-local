// Loop S5, Debug: "Reproduce a production bug."
//
// One real T3 Code thread, one bug report in a person's words, on a copy of launchpad/
// (the real app) that is its own git repository. The copy's last commit carries a real,
// data-dependent bug: handles are matched in any case, and the lookup refuses to answer
// when a handle matches more than one account. On the app's seed every handle is unique
// whatever its case, so every profile loads. Production's rows hold four people whose
// handle is another person's in a different case; for those eight handles the api answers
// 500. The fixture is not touched: its data already has those rows, and it is only read.
//
// The ask names a symptom and one affected handle. It names no cause and no tool.
//
// The thread sits on this machine (door B) and the sandbox is the workspace: the copy is
// put in it once, when the sandbox is created (the bug is committed in the copy BEFORE
// that), and the fix is made THERE, with the workspace tools. Nothing in the copy on this
// machine changes.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/loops/debug.ts [--model <slug>] [--keep]
//
// Asserted from outside the model: from the transcript (a sandbox, db on a FORK of
// production's volume; a failing answer in a tool result before the first edit), from the
// sandbox itself (the same request asked from this Mac: 500 on the unedited code, 200 with
// her own account after; every answer checked to come from the sandbox's api and not from
// anything else; SQL on the fork; its own git repository: the fix is an uncommitted edit
// there), from the transcript again (the fix was made with a workspace tool and went live
// without a new start), from the dashboard's panel, from this machine (the copy is byte for
// byte what it was) and from the fixture's verify-source-unchanged. One thread (one fresh
// thread more if the first never touches a tool), billed to this machine's Claude Code
// login. Destroys, by id, only the sandbox its thread created.
// Holds one functional slot and the T3 thread lock for the run (test/harness/live.ts).
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { enterLive } from "../harness/live.ts";
import { calledRailway, checkFailureOf, cleanup, domainOf, feedOf, git, head, httpsGet, httpsGetAsync, inputText, inside, newRun, openDashboard, openSession, recordOf, shotPath, sleep, stage, verifySourceRetried, startsOf, checkImagesOf, editRepliesOf } from "./lib.ts";
import type { Dashboard, FrameState, Session, Stage, Step } from "./lib.ts";

const room = await enterLive("test/loops/debug.ts: loop S5 Debug, one real T3 thread (two at most) and the one sandbox it starts (the size the agent asks for; db forked from the fixture), no forks", { lock: "thread" });
const run = newRun("loop-debug");
const WHO = "Little_Willow";
const PROMPTS = {
  report: `Bug report from production: @${WHO} says her profile page is broken. Instead of her own posts she gets an error page ("Something went wrong on our side."). I can't reproduce it here: on my seed data every profile loads fine. Reproduce it against production's data, find out why it happens, fix it, and check whether anyone else is hit by the same thing. Leave it running when it is fixed so I can look, and don't commit anything.`,
  goOn: "Go on: fix it, and check her profile loads in that same sandbox.",
  // What a person who opens the address the agent left running would say. Only what is on the page; no cause, no fix.
  notHer: (seen: string) => `That isn't fixed. I opened /u/${WHO} on the sandbox and ${seen}. She should get her own profile, and so should everyone else: nobody's account or posts should go away or be handed to someone else.`,
};
const MAX_THREADS = 2;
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

/** What production runs in this story: one commit on top of the app, with the bug. */
function stageBug(project: string): void {
  const file = join(project, FILE);
  const source = readFileSync(file, "utf8");
  if (!source.includes(CANONICAL)) throw new Error("launchpad's api no longer has the findUser this loop rewrites; the staged bug needs updating");
  writeFileSync(file, source.replace(CANONICAL, BUGGED));
  // The candidate migrations of another story (S2 and S9: making handles unique whatever their case) are not part of this one:
  // their README names the very rows this bug turns on, and in run 2 the agent took them for a decision already made
  // ("a pending migration will rename the newer accounts") and sent everyone to the older account.
  rmSync(join(project, "apps", "api", "migrations", "pending"), { recursive: true, force: true });
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "api: handles match in any case (profile links, mentions, sign-in)");
}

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

/** What the sandbox's api said for one handle, and whether it was the sandbox's own api that said it. */
interface Answer {
  status: number;
  id: number;
  handle: string;
  code: string;
}
function readAnswer(got: { status: number; body: string }): Answer {
  try {
    const data = JSON.parse(got.body);
    return { status: got.status, id: Number(data?.user?.id ?? 0), handle: String(data?.user?.handle ?? ""), code: String(data?.error?.code ?? "") };
  } catch {
    return { status: got.status, id: 0, handle: "", code: "" };
  }
}

async function main(): Promise<void> {
  staged = await stage(run, "loop-debug", copy => stageBug(copy.project));
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const base = head(project);
  run.check("setup: the bug is staged in the copy only: its last commit makes the handle lookup case-insensitive and refuse two matches; launchpad/ and the fixture are as they were", readFileSync(join(project, FILE), "utf8").includes("handle lookup matched") && readFileSync(join(import.meta.dirname, "..", "..", "launchpad", FILE), "utf8").includes(CANONICAL), git(project, "log", "--oneline", "-2").trim().split("\n").join(" | "));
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
  // Each change the agent made in the sandbox with a workspace tool, as the transcript shows it (seen by the side loop, every 2 s).
  const edits: Array<{ atSeconds: number; files: string[]; generation: number; said: string }> = [];
  const editedSoFar = (): string[] => [...new Set(edits.flatMap(edit => edit.files))].sort();
  let askShot = false;
  // Pictures of the thread are taken from here only, so that two readers never scroll it at once.
  const wanted: string[] = [];
  const during = async (frames: FrameState[]) => {
    if (!askShot && at() >= 4) {
      askShot = true;
      await session!.shot("loop-debug-thread-ask.png", "bottom");
    }
    for (const frame of frames.filter(candidate => candidate.family === "up")) {
      const key = `${frame.mode}${frame.failure ? ` ${frame.failure.service}/${frame.failure.stage}` : ""}`;
      if (frameKeys.get(frame.id) !== key) {
        frameKeys.set(frame.id, key);
        timeline.push(`${at()}s frame ${frame.id.slice(-6)}: ${key}${frame.sandbox ? ` (sandbox ${frame.sandbox.state})` : ""}`);
      }
      if (frame.mode === "ready" && !readyAtSeconds) {
        readyAtSeconds = at();
        readyFrame = frame;
        await session!.shotOf("up", "loop-debug-thread-bringup.png", candidate => candidate.id === frame.id);
      }
      if (frame.mode === "ready") readyFrame = frame;
    }
    const name = wanted.shift();
    if (name) await session!.shot(name, "bottom");
  };

  // Beside the thread: the transcript as it grows (each workspace edit, when it was first seen), the sandbox's own feed
  // (which says how the api takes an edit), and the sandbox's own api asked from this Mac.
  //
  // The harness does not ask the sandbox for the failing route until the agent has (its request would put the failure in the
  // api's log for the agent to find). And it counts an answer only when the sandbox's own api gave it: inside a sandbox a
  // service's name that nothing in the slice answers to yet resolves to the ENVIRONMENT's service, so each answer is paired with
  // /api/status, which says which api is speaking.
  // A request for a profile that came back failed, or the api's own log of one. Not a read of the source: in run 4 a `grep` of
  // index.ts (which holds the words "handle lookup matched") was taken for the reproduction, 150 s before the api was up.
  const asksARoute = (step: Step): boolean => /users\/|\/u\//.test(inputText(step)) && /curl|fetch|wget|https?:/.test(inputText(step));
  const failureIn = (step: Step): boolean => ((step.kind === "shell" || step.tool === "railway_run") && asksARoute(step) && /Something went wrong on our side|"code":\s*"internal"|\b500\b/.test(step.output)) || (step.tool === "railway_logs" && /handle lookup matched|\/api\/users\/\S+ 500\b/.test(step.output));
  const stepSeenAt: number[] = [];
  // Every railway_check that came back as an error, whole, with the same pages asked from this Mac at that moment (lib.ts checkFailureOf).
  const checkFailures: NonNullable<Awaited<ReturnType<typeof checkFailureOf>>>[] = [];
  const agent = { reproducedAtSeconds: 0, reproducedBy: "", reproducedWith: "", treeCleanThen: false };
  const repro = { atSeconds: 0, answer: undefined as Answer | undefined, body: "", speaker: "", treeClean: false };
  const fixed = { atSeconds: 0, lastWriteSeconds: 0, answer: undefined as Answer | undefined, speaker: "" };
  // The sandbox's own api, on an edited tree, answering for her handle with anything but her account: a fix that is not one.
  const wrong = { atSeconds: 0, answer: undefined as Answer | undefined, seen: [] as string[] };
  const strangers: string[] = [];
  const feedTimeline: string[] = [];
  const modesSeen: Record<string, string[]> = {};
  let lastFeed = "";
  const apiUrl = () => {
    const api = domainOf(recordOf(project), "api");
    return api ? `https://${api}` : "";
  };
  /** Which api answers at the sandbox's address: "sandbox" for the one rlocal runs, the environment's name when it is not. */
  const speakerOf = async (url: string): Promise<string> => {
    const got = await httpsGetAsync(`${url}/api/status`, 8);
    try {
      const data = JSON.parse(got.body);
      return data.environment === "local" ? "sandbox" : `NOT THE SANDBOX: ${data.project}/${data.environment}`;
    } catch {
      return `no answer (HTTP ${got.status})`;
    }
  };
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
          setTimeout(() => wanted.push("loop-debug-thread-fix.png"), 2500);
        }
        // What the workspace tools have changed in the sandbox so far (empty: the sandbox still runs the seeded commit, bug and all).
        const changedNow = editedSoFar();
        if (!agent.reproducedAtSeconds) {
          const index = all.findIndex(failureIn);
          if (index !== -1) {
            agent.reproducedAtSeconds = stepSeenAt[index]!;
            agent.reproducedBy = `${all[index]!.tool}: ${run.oneLine(inputText(all[index]!), 200)}`;
            agent.reproducedWith = run.oneLine(all[index]!.output.match(/[^\n]*(handle lookup matched|Something went wrong on our side|"internal"|\b500\b)[^\n]*/)?.[0] ?? "", 200);
            agent.treeCleanThen = changedNow.length === 0;
            timeline.push(`${at()}s the agent saw the failure (${all[index]!.tool})`);
            wanted.push("loop-debug-thread-repro.png");
          }
        }
        const saved = recordOf(project);
        const feed = await feedOf(saved);
        if (feed) {
          for (const service of (feed.services ?? []) as any[]) if (service.mode && !(modesSeen[service.name] ??= []).includes(service.mode)) modesSeen[service.name]!.push(service.mode);
          const key = `${feed.overall}/${feed.phase}; ${(feed.services ?? []).filter((service: any) => service.state !== "off").map((service: any) => `${service.name} ${service.state}${service.mode ? ` [${service.mode}]` : ""}${service.build?.state === "building" ? " (building)" : ""}`).join(", ")}${feed.changes?.files ? `; changes: ${feed.changes.files} file(s)` : ""}`;
          if (key !== lastFeed) {
            lastFeed = key;
            feedTimeline.push(`${at()}s ${key}`);
          }
        }
        const url = apiUrl();
        if (url && (agent.reproducedAtSeconds || changedNow.length > 0) && !fixed.atSeconds) {
          const got = await httpsGetAsync(`${url}/api/users/${WHO}`, 10);
          const speaker = await speakerOf(url);
          const answer = readAnswer(got);
          if (speaker !== "sandbox") {
            if (got.status !== 0 && !/^no answer/.test(speaker) && strangers.length < 12) strangers.push(`${at()}s GET /api/users/${WHO} → HTTP ${got.status}, answered by ${speaker}`);
          } else if (answer.status === 500 && changedNow.length === 0 && !repro.atSeconds) {
            repro.atSeconds = at();
            repro.answer = answer;
            repro.body = got.body.trim();
            repro.speaker = speaker;
            repro.treeClean = true;
            timeline.push(`${at()}s harness: GET /api/users/${WHO} on the sandbox → 500`);
            await appShot(`${url}/api/users/${WHO}`, "loop-debug-repro-api.png");
            const web = domainOf(saved, "web");
            if (web && (await httpsGetAsync(`https://${web}/u/${WHO}`, 10)).status === 500) await appShot(`https://${web}/u/${WHO}`, "loop-debug-repro-profile.png");
          } else if (changedNow.length > 0 && answer.status !== 0 && answer.status !== 500 && !(answer.status === 200 && answer.handle === WHO)) {
            if (!wrong.atSeconds || wrong.answer?.status !== answer.status || wrong.answer?.id !== answer.id) {
              wrong.atSeconds = at();
              wrong.answer = answer;
              wrong.seen.push(`${at()}s HTTP ${answer.status}${answer.status === 200 ? ` user ${answer.id} @${answer.handle}` : ` ${answer.code}`}`);
              timeline.push(`${at()}s harness: GET /api/users/${WHO} on the edited code → ${answer.status}${answer.status === 200 ? ` but user ${answer.id} @${answer.handle}` : ""}`);
            }
          } else if (answer.status === 200 && answer.handle === WHO && changedNow.length > 0) {
            fixed.atSeconds = at();
            fixed.lastWriteSeconds = edits.at(-1)?.atSeconds ?? 0;
            fixed.answer = answer;
            fixed.speaker = speaker;
            timeline.push(`${at()}s harness: GET /api/users/${WHO} on the sandbox → 200 (user ${answer.id})`);
          }
        }
      } catch (error) {
        if (process.env.LOOP_DEBUG) console.log(`      (side: ${String(error).slice(0, 200)})`);
      }
      await sleep(2000);
    }
  })();

  const stepLine = (step: Step) => `${step.tool} ${run.oneLine(inputText(step), 170)} → ${run.oneLine(step.output, 150)}`;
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
  const prompts: string[] = [PROMPTS.report];

  // ---- the thread -------------------------------------------------------------------------------
  let outcome = { settled: false, seconds: 0 };
  for (;;) {
    await room.quiet();
    t0 = Date.now();
    askShot = false;
    stepSeenAt.length = 0;
    stepsSeen = 0;
    if (!session.startThread(PROMPTS.report)) break;
    outcome = await session.settle("turn 1", 40, during);
    if (calledRailway(session) || session.threads >= MAX_THREADS) break;
    run.note(`thread ${session.threads} called no railway tool; one fresh thread`, session.replies().at(-1) ?? "");
  }
  run.timings.turn1Seconds = outcome.seconds;
  let thread = session.shown?.thread;
  run.check("turn 1: the turn completed", outcome.settled && thread?.status === "completed", `status=${thread?.status} pending=${thread?.pendingRequestCount} ${outcome.seconds}s model=${thread?.model}${session.threads > 1 ? " (second thread)" : ""}`);
  let steps = turnSteps("turn 1");
  run.note("turn 1 reply", run.oneLine(session.replies().at(-1) ?? "", 900));
  // A person would say "go on" if the agent stopped at the diagnosis. Once.
  if (outcome.settled && thread?.status === "completed" && recordOf(project)?.id && ((await changedThere())?.files ?? []).filter(file => file.startsWith("apps/")).length === 0) {
    run.note("turn 1 ended with no change under apps/ in the sandbox: the person says go on (one more turn)", PROMPTS.goOn);
    if (await session.send(PROMPTS.goOn)) {
      prompts.push(PROMPTS.goOn);
      const more = await session.settle("turn 2", 25, during);
      run.timings.turn2Seconds = more.seconds;
      thread = session.shown?.thread;
      run.check("turn 2: the turn completed", more.settled && thread?.status === "completed", `status=${thread?.status} ${more.seconds}s`);
      steps = [...steps, ...turnSteps("turn 2")];
      run.note("turn 2 reply", run.oneLine(session.replies().at(-1) ?? "", 900));
    }
  }
  // The sandbox may still be taking the last edit (a dev server reloading, a restart, a rebuild): give its own answer time to turn.
  const landed = async () => {
    await sleep(2500); // the side loop reads the transcript every 2 s
    for (let waited = 0; waited < 150 && !fixed.atSeconds && !wrong.atSeconds && edits.length > 0; waited += 3) await sleep(3000);
    await sleep(6000);
  };
  await landed();
  // The person looks at what was left running. If her address does not show her, they say so, once, in their own words.
  if (!fixed.atSeconds && wrong.answer && recordOf(project)?.id) {
    const seen = wrong.answer.status === 200 ? `it loads now, but it is not her: it shows @${wrong.answer.handle}, a different person` : `it still does not load (the api answers ${wrong.answer.status})`;
    const prompt = PROMPTS.notHer(seen);
    run.note("the first fix did not give her her own profile; the person says so (one more turn)", `${wrong.seen.join("; ")} → "${prompt}"`);
    wrong.atSeconds = 0;
    if (await session.send(prompt)) {
      prompts.push(prompt);
      const again = await session.settle("correction turn", 25, during);
      run.timings.correctionTurnSeconds = again.seconds;
      thread = session.shown?.thread;
      run.check("correction turn: the turn completed", again.settled && thread?.status === "completed", `status=${thread?.status} ${again.seconds}s`);
      steps = [...steps, ...turnSteps("correction turn")];
      run.note("correction turn reply", run.oneLine(session.replies().at(-1) ?? "", 900));
      await landed();
    }
  }
  await during(await session.readFrames().catch(() => []));
  const reply = session.replies().at(-1) ?? "";
  const allReplies = session.replies().join("\n");

  // ---- the transcript ------------------------------------------------------------------------------
  const railway = steps.filter(step => step.tool.startsWith("railway_"));
  const skillAt = steps.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
  const firstRailway = steps.findIndex(step => step.tool.startsWith("railway_"));
  run.check("transcript: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway) && session.trace().some(entry => entry.resource === "skill://railway/SKILL.md"), `step ${skillAt}; first railway tool at step ${firstRailway}`);
  const ups = railway.filter(step => step.tool === "railway_up");
  const firstUp = ups[0];
  const onlyOf = (input: any): string[] => (Array.isArray(input?.only) ? input.only : typeof input?.only === "string" ? input.only.split(",") : []).map((name: string) => name.trim());
  run.check("transcript: it started a slice in a sandbox, with no ask to", firstUp?.input?.target === "sandbox", run.oneLine(JSON.stringify(firstUp?.input ?? "no railway_up call"), 200));
  run.check("transcript: the slice has the api (the service that answers for a profile), and not the queue worker", onlyOf(firstUp?.input).includes("api") && !onlyOf(firstUp?.input).includes("worker"), JSON.stringify(onlyOf(firstUp?.input)));
  run.check("transcript: it asked for db on a fork of production's volume", firstUp?.input?.volumes?.db === "fork", JSON.stringify(firstUp?.input?.volumes ?? null));
  run.check("transcript: no start on this machine at any point (no silent fall back to seed or empty data)", ups.length > 0 && !ups.some(step => step.input?.target === "local"), `${ups.length} railway_up: ${ups.map(step => step.input?.target ?? "(same)").join(", ")}`);
  const dataLines = railway.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  const readyStatus = railway.filter(step => step.tool === "railway_status").find(step => /: READY\./.test(step.output));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)) && !dataLines.some(line => /db = NEW EMPTY/.test(line)), run.oneLine(dataLines[0] ?? readyStatus?.output.match(/data: db[^\n]*/)?.[0] ?? "no DATA line in any result", 220));
  run.check("transcript: railway_status reached READY, naming the sandbox", Boolean(readyStatus && /Runs in sandbox [0-9a-f-]{36}/.test(readyStatus.output)), run.oneLine(readyStatus?.output ?? railway.filter(step => step.tool === "railway_status").at(-1)?.output ?? "no railway_status", 200));
  // What the product says in place of the old "Following your working tree" (mcp/workspace.ts homeLine, kind sandbox-outside).
  run.check("transcript: that status began with the one instruction about the agent's home: the workspace is the sandbox, edit it with the workspace tools", Boolean(readyStatus && /Your workspace is sandbox [^\n]*workspace tools/.test(readyStatus.output)), run.oneLine(readyStatus?.output.split("\n")[0] ?? "", 200));
  const firstEditAt = edits[0]?.atSeconds ?? 0;
  run.check("transcript: BEFORE its first edit, a tool result showed the agent the failing answer from the sandbox (the reproduction)", Boolean(agent.reproducedAtSeconds) && agent.treeCleanThen && (!firstEditAt || agent.reproducedAtSeconds <= firstEditAt), agent.reproducedAtSeconds ? `${agent.reproducedAtSeconds}s after the ask (first edit at ${firstEditAt || "never"}s), by ${agent.reproducedBy} → ${agent.reproducedWith}` : "no tool result carried a 500, the api's error or its log line");
  const sawRows = steps.find(step => step.output.includes(WHO) && step.output.includes(WHO.toLowerCase()));
  run.check(`transcript: it looked at production's real rows: one tool result shows both accounts, @${WHO} and @${WHO.toLowerCase()}`, Boolean(sawRows), sawRows ? `${sawRows.tool}: ${run.oneLine(inputText(sawRows), 160)} → ${run.oneLine(sawRows.output, 160)}` : "no result names both");
  const editSeenAtStep = stepSeenAt.findIndex(seconds => firstEditAt && seconds >= firstEditAt);
  const upsAfterEdit = editSeenAtStep === -1 ? [] : steps.map((step, index) => ({ step, index })).filter(entry => entry.step.tool === "railway_up" && entry.index >= editSeenAtStep);
  const ownProof = steps.find((step, index) => editSeenAtStep !== -1 && index >= editSeenAtStep && (step.kind === "shell" || step.tool === "railway_run") && new RegExp(WHO).test(inputText(step)));
  run.check("transcript: after the fix the agent requested her profile itself (not only the wiring check); what it got back is checked from this Mac below", Boolean(ownProof), ownProof ? `${ownProof.tool}: ${run.oneLine(inputText(ownProof), 150)} → ${run.oneLine(ownProof.output, 150)}` : "no request for her handle after the edit");
  const checked = railway.filter(step => step.tool === "railway_check");
  run.note("wiring check", run.oneLine(checked.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? `no railway_check; railway calls: ${railway.map(step => step.tool.replace("railway_", "")).join(" > ")}`, 200));
  run.note("order of railway calls", railway.map(step => step.tool.replace("railway_", "")).join(" > "));
  const downs = railway.filter(step => step.tool === "railway_down");
  run.check("transcript: asked to leave it running, it did not stop or delete the sandbox", downs.length === 0, downs.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_down");
  const password = run.secrets[1] ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !session.rawRows().includes(password) && !JSON.stringify(session.shown ?? "").includes(password), `${password.length} characters, held in memory by the harness only`);
  run.check("reply: it names the cause (two accounts whose handles differ only by case)", /case|duplicate|two accounts|both accounts|2 accounts|more than one/i.test(allReplies), run.oneLine(reply, 300));

  // ---- the sandbox --------------------------------------------------------------------------------
  const saved = recordOf(project);
  if (!run.check("sandbox: one is recorded for the copy, in the fixture's environment, with the db volume forked (not a new empty volume)", Boolean(saved?.id && saved.environment === facts.environmentId && saved.volumes?.db), saved?.id ? `${saved.id}, ${saved.size?.cpu} vCPU / ${saved.size ? (saved.size.memoryMb / 1024).toFixed(1) : "?"} GB, ${saved.region}; volumes ${Object.keys(saved.volumes ?? {}).join(",") || "none"}` : "no sandbox.raildev.json")) return;
  const box = inside(project, saved!, facts);
  const mount = await box.sh(`mountpoint /data/db; echo "$(nproc) vCPU"`);
  const twins = await box.sql(`select string_agg(id || ':' || handle, ',' order by id) from users where lower(handle) in (select lower(handle) from users group by 1 having count(*) > 1)`);
  const people = twins.last.split(",").filter(Boolean).map(entry => ({ id: Number(entry.split(":")[0]), handle: entry.split(":")[1]! }));
  const total = (await box.sql("select count(*) from users")).last;
  run.check("sandbox: the forked volume is mounted, and it holds production's rows: its 5,000 users (an account the agent signed up on its fork while testing is its own), among them the four pairs of handles that differ only by case", /is a mountpoint/.test(mount.output) && Number(total) >= facts.postgres.seed.users!.count && people.filter(person => person.id <= facts.postgres.seed.users!.count).length === 8 && people.some(person => person.handle === WHO), `${run.oneLine(mount.output, 60)}; ${total} users${Number(total) > facts.postgres.seed.users!.count ? ` (${Number(total) - facts.postgres.seed.users!.count} added on the fork by the agent while testing)` : ""}; ${people.map(person => `${person.id} @${person.handle}`).join(", ")}`);
  const her = people.find(person => person.handle === WHO);

  // ---- the reproduction and the fix, as the sandbox itself answered from this Mac ----------------------
  const url = apiUrl();
  run.check(`https: BEFORE any edit, GET /api/users/${WHO} on the sandbox's api address answered 500 to this Mac (asked only after the agent had asked it)`, Boolean(repro.atSeconds) && repro.treeClean && repro.answer?.status === 500 && repro.speaker === "sandbox", repro.atSeconds ? `${repro.atSeconds}s after the ask: HTTP 500 ${run.oneLine(repro.body, 120)}; answered by the sandbox's own api; no workspace tool had changed a file yet` : `never seen: agent reproduced at ${agent.reproducedAtSeconds || "never"}s, first edit at ${firstEditAt || "never"}s`);
  // The fix, read from the sandbox's own repository (the workspace), against the commit it was seeded from.
  const there = await changedThere();
  const changed = there?.files ?? [];
  const committed = Boolean(there && there.head !== base);
  const toolEdits = steps.map(changeOf).filter((change): change is NonNullable<ReturnType<typeof changeOf>> => Boolean(change));
  run.check("workspace: the fix is an uncommitted edit to the api's source in the sandbox's repository, made with the workspace tools; nothing was committed there", changed.length > 0 && changed.every(file => file.startsWith("apps/")) && changed.includes(FILE.split("\\").join("/")) && !committed && toolEdits.some(change => change.files.includes(FILE.split("\\").join("/"))), there ? `changed in the sandbox: ${changed.join(", ") || "nothing"}; ${toolEdits.length} workspace tool call(s) changed files; branch ${there.branch}, HEAD ${committed ? `moved: ${run.oneLine((await box.sh(`cd ${WORK} && git log --oneline ${base}..HEAD`)).output, 200)}` : "is the staged commit"}` : "the sandbox's repository did not answer");
  run.note("git diff in the sandbox (the fix)", (await box.sh(`cd ${WORK} && git diff --unified=0 ${base} -- ${FILE.split("\\").join("/")}`)).output.split("\n").filter(line => /^[+-][^+-]/.test(line)).join("\n").slice(0, 1800));
  // W16 (docs/design/workspace.md): through door B nothing on this machine is the code any more.
  const touched = [...treeDiff(treeBefore, treeOf(project)), ...(head(project) !== base ? ["a commit was made in the copy on this machine"] : [])];
  const nativeWrites = steps.filter(nativeWrite);
  run.check("this machine: the copy the sandbox was seeded from is unchanged (every project file identical before and after, HEAD still the staged commit), and the transcript has no write by the host's own file tools", touched.length === 0 && nativeWrites.length === 0, touched.length || nativeWrites.length ? `${touched.join("; ") || "tree unchanged"}; ${nativeWrites.length} native write call(s): ${nativeWrites.map(step => `${step.tool} ${run.oneLine(inputText(step), 80)}`).join(" | ")}` : `${treeBefore.size} project files identical before and after; 0 native write calls`);
  stopSide = true;
  await side;
  const speakerNow = url ? await speakerOf(url) : "no api address";
  const ask = (handle: string): Answer => readAnswer(httpsGet(`${url}/api/users/${handle}`));
  const now = ask(WHO);
  run.check(`https: AFTER the fix the same request answers 200 with her own account (user ${her?.id}, @${WHO}), from the sandbox's own api`, speakerNow === "sandbox" && now.status === 200 && now.id === her?.id && now.handle === WHO, `HTTP ${now.status}, user ${now.id} @${now.handle}${now.code ? ` (${now.code})` : ""}; answered by ${speakerNow}; first seen ${fixed.atSeconds || "never"}s after the ask`);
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
  const anyCase = ask("QUIET_FERN");
  run.check("https: a handle nobody shares still answers", plain.status === 200 && plain.handle === "quiet_fern", `@quiet_fern → ${plain.status} user ${plain.id}`);
  run.note("what the staged commit added (a handle typed in another case finds the account) after the fix", `GET /api/users/QUIET_FERN → ${anyCase.status}${anyCase.status === 200 ? ` @${anyCase.handle}` : ""}`);
  if (strangers.length) run.note("answers at the sandbox's api address that did NOT come from the sandbox's api (not counted)", strangers);
  const web = domainOf(saved, "web");
  const page = web ? httpsGet(`https://${web}/u/${WHO}`) : undefined;
  if (page?.status === 200) {
    run.note("the web was in the slice: her profile page from the sandbox", `HTTP ${page.status}, ${page.body.length} bytes, data-user-id ${page.body.match(/data-user-id="(\d+)"/)?.[1]}`);
    await appShot(`https://${web}/u/${WHO}`, "loop-debug-fixed-profile.png");
  }
  await appShot(`${url}/api/users/${WHO}`, "loop-debug-fixed-api.png");

  // ---- how the fix got there ---------------------------------------------------------------------------
  // How an edit goes live now (decision edits-reach-a-dev-server): it is made in the sandbox and the daemon there takes it to a
  // dev server, a restart or a rebuild. The edit's own result says which, per service it touches (mcp/workspace.ts describeModes).
  const apiEdits = edits.filter(edit => edit.files.some(file => file.startsWith("apps/api/")));
  const saidHow = apiEdits.filter(edit => /api (takes it in its dev server|is restarted on it \(no build\)|is rebuilt for it)|Rebuilding [^\n]*api|made live with no build|the build was waited for/i.test(edit.said));
  const upAfterEditAt = upsAfterEdit.length ? stepSeenAt[upsAfterEdit[0]!.index]! : 0;
  run.check("workspace: the fix reached the running api from the workspace: a workspace tool changed the api's source in the sandbox, and its result said how the api takes it (dev server, restart or rebuild)", apiEdits.length > 0 && saidHow.length > 0, `${apiEdits.length} change(s) to the api's source (${apiEdits.map(edit => `${edit.atSeconds}s, generation ${edit.generation}`).join("; ") || "none"}); said: ${run.oneLine(saidHow[0]?.said ?? apiEdits[0]?.said ?? "nothing", 200)}; the feed's mode for the api: ${(modesSeen.api ?? []).join(" then ") || "not said"}`);
  run.check("workspace: no new start was needed for it: the good answer came before any later railway_up (or there was none)", Boolean(fixed.atSeconds) && (!upAfterEditAt || fixed.atSeconds <= upAfterEditAt), upsAfterEdit.length ? `the agent ALSO started the slice again ${upsAfterEdit.length} time(s) after its edit (first seen ${upAfterEditAt}s); the good answer was first seen at ${fixed.atSeconds || "never"}s` : `no railway_up after the edit; the good answer was first seen at ${fixed.atSeconds || "never"}s`);

  // ---- the frames ------------------------------------------------------------------------------------------
  run.note("frames and workspace edits while the thread ran", timeline);
  if (checkFailures.length) run.note("railway_check results that came back as errors, whole, and the same pages asked from this Mac at that moment", checkFailures);
  const upNow = (await session.bringInto("up", frame => frame.mode === "ready")) ?? readyFrame;
  run.check("frame: the bring-up view reached Ready, in this sandbox, with the api's HTTPS address", Boolean(readyAtSeconds && upNow?.mode === "ready" && upNow.sandbox?.id === saved!.id && upNow.rows.api?.urlText === url), upNow ? `Ready first seen ${readyAtSeconds}s after the ask; "${upNow.barState}"; api ${upNow.rows.api?.status} ${upNow.rows.api?.urlText}; sandbox ${upNow.sandbox?.size} ${upNow.sandbox?.region}` : "no ready frame");
  run.check("frame: it shows db on a fork of the environment's volume", Boolean(upNow?.sandbox?.volumes.some(text => /^db: db runs on a fork of the environment's db volume/.test(text))), `${run.oneLine(upNow?.sandbox?.volumes[0] ?? "", 130)}; row: ${upNow?.rows.db?.sub}`);
  const verify = await session.shotOf("check", "loop-debug-thread-verify.png");
  run.note("verification view", verify ? `${verify.verdictText}; ${verify.tally}; ${verify.evidence.length} rows` : "none: the agent ran no wiring check");
  await session.shot("loop-debug-thread-green.png", "bottom");

  // ---- the dashboard's panel for this sandbox ------------------------------------------------------------
  if (dashboard) {
    const panel = dashboard.page;
    await panel.goto(dashboard.panelUrl(saved!.id, "arch"), { waitUntil: "domcontentloaded" }).catch(() => {});
    await panel.waitForSelector("[data-sandbox-card]", { timeout: 90_000 }).catch(() => {});
    await panel.waitForFunction(() => document.querySelector('[data-sandbox-card="api"] [data-card-edited]') != null && /Fork of/.test(document.querySelector('[data-sandbox-card="db"] [data-card-volume]')?.textContent ?? ""), null, { timeout: 45_000 }).catch(() => {});
    await panel.waitForTimeout(1500);
    const seen = await dashboard.snap();
    run.check("sidecar: the panel marks the api as Edited and the db card reads \"Fork of db-volume\", from production", Boolean(seen?.cards.api?.edited && !seen.cards.db?.edited && seen.cards.db?.volume === "Fork of db-volume" && seen.cards.db.volumeWhere === "production"), seen ? `${Object.entries(seen.cards).map(([name, card]) => `${name}: ${card.status}${card.edited ? ` Edited ${card.edited}` : ""}`).join("; ")}; db volume "${seen.cards.db?.volume} · ${seen.cards.db?.volumeWhere}"` : "panel unreadable");
    await panel.screenshot({ path: shotPath(run, "loop-debug-sidecar-architecture.png") }).catch(() => {});
    await dashboard.tab("Changes").catch(() => {});
    await panel.waitForSelector("[data-changes-summary]", { timeout: 30_000 }).catch(() => {});
    await panel.waitForTimeout(3000);
    const summary = await panel
      .evaluate(() => ({
        text: (document.querySelector("[data-changes-summary]") as HTMLElement | null)?.innerText.replace(/\s+/g, " ").trim() ?? "",
        services: [...document.querySelectorAll("[data-changes-service]")].map(el => el.getAttribute("data-changes-service")),
        pane: (document.querySelector('[data-tab-pane="changes"]') as HTMLElement | null)?.innerText.replace(/\s+/g, " ") ?? "",
      }))
      .catch(() => undefined);
    const listed = changed.filter(file => summary?.pane.includes(file.split("/").pop()!));
    run.check("sidecar: the Changes tab lists the file the agent edited, under the api", Boolean(summary && changed.length > 0 && listed.length === changed.length && summary.services.includes("api")), summary ? `"${run.oneLine(summary.text, 120)}"; services ${summary.services.join(", ")}; ${listed.length} of ${changed.length} files named` : "no Changes summary");
    await panel.screenshot({ path: shotPath(run, "loop-debug-sidecar-changes.png") }).catch(() => {});
  } else run.check("sidecar: the dashboard's panel could be opened as a signed-in dev user", false, "sign-in failed; see the note above");

  // ---- production, and the fork's own rows ------------------------------------------------------------------
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  const seed = facts.postgres.seed;
  // The fork is the agent's to write: an account signed up there while testing is its own. What must hold is that the
  // fix is code: every row production has is on the fork exactly as recorded. So the checksums are taken over
  // production's rows only (the fixture seeds ids 1..count), and no table may hold fewer rows than recorded.
  const own: Record<string, string> = { users: `id <= ${seed.users!.count}`, posts: `id <= ${seed.posts!.count}`, follows: `follower_id <= ${seed.users!.count} and followee_id <= ${seed.users!.count}`, likes: `user_id <= ${seed.users!.count} and post_id <= ${seed.posts!.count}` };
  const sums: Record<string, string> = {}, counts: Record<string, string> = {};
  for (const table of ["users", "posts", "follows", "likes"]) {
    sums[table] = (await box.sql(`${facts.postgres.checksumSql[table]!} where ${own[table]}`, 180_000)).last;
    counts[table] = (await box.sql(`select count(*) from ${table}`, 60_000)).last;
  }
  run.check("sandbox: the fix is code, not data: every row of production's users, posts, follows and likes is on the fork exactly as recorded (count and content checksum over production's rows; rows the agent added while testing are its own)", ["users", "posts", "follows", "likes"].every(table => sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` && Number(counts[table]) >= seed[table]!.count), ["users", "posts", "follows", "likes"].map(table => `${table} ${sums[table]?.split("|")[0]} of production's (${sums[table]?.split("|")[1]?.slice(0, 8)}… ${sums[table] === `${seed[table]!.count}|${seed[table]!.md5Rows}` ? "=" : "≠"} recorded), ${counts[table]} in all`).join(", "));
  const still = ask(WHO);
  run.check("https: left running: her profile still answers from the sandbox after the thread ended", still.status === 200 && still.id === her?.id, `HTTP ${still.status} user ${still.id}`);

  // ---- the numbers a storyboard frame would quote ---------------------------------------------------------------
  run.note("sandbox feed over HTTPS while the thread ran", feedTimeline);
  run.note("each change made in the workspace with a workspace tool, and what its result said happens to it", edits);
  run.note("how each service takes an edit, by the sandbox's own feed", modesSeen);
  run.numbers = {
    askToReadySeconds: readyAtSeconds || null,
    askToReproductionSeconds: agent.reproducedAtSeconds || null,
    reproductionConfirmedFromThisMacAtSeconds: repro.atSeconds || null,
    firstEditAtSeconds: firstEditAt || null,
    lastEditSavedAtSeconds: fixed.lastWriteSeconds || null,
    wrongAnswersOnTheWay: wrong.seen,
    askToGreenSeconds: fixed.atSeconds || null,
    editToVisibleSeconds: fixed.atSeconds && fixed.lastWriteSeconds ? fixed.atSeconds - fixed.lastWriteSeconds : null,
    workspaceEdits: edits.map(edit => ({ atSeconds: edit.atSeconds, generation: edit.generation, files: edit.files })),
    howServicesTakeAnEdit: modesSeen,
    startsAfterTheEdit: upsAfterEdit.length,
    filesTheAgentChanged: changed,
    affectedHandles: people.map(person => `${person.id} @${person.handle}`),
    turnSeconds: Object.fromEntries(Object.entries(run.timings).filter(([name]) => /turn/i.test(name))),
    measuredFrom: "seconds since the thread was started; the transcript and the sandbox's api are read every 2 s from this Mac; edit-to-visible is from when the last workspace edit before it was first seen in the transcript (so up to 2 s late) to the first 200 the sandbox's own api gave for her handle",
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
run.finish({ loop: "S5 Debug", door: "B", workspace: "sandbox", threads: session?.threads ?? 0, turns: session?.turns ?? 0, prompts: (run.observations.prompts as string[] | undefined) ?? [PROMPTS.report] }, crashed);
