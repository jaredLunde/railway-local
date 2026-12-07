// What every story through door A shares (S1's own file, s1.ts, keeps its copy: its run is on record as it was):
// the agent's home is the sandbox `up.ts` brought up and `door.ts` opened, the thread runs on T3's server there, and
// each prompt is typed into the real desktop app's composer, whose window is filmed. A story file opens one of
// these, sends its turns, checks the outcome from outside with the door B story's own checks, and finishes: the
// report is test/reports/<id>-door-a.json, the film docs/video/<id>-door-a.mp4, listed in docs/video/films.json.
//
// Each turn records this Mac's load and how many sandboxes were live in the fixture's environment. From S5 on a
// door A thread holds its own lock (/tmp/t3-door-a.lock), so a door B thread may have been running beside it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { domainOf, fixture, inside, newRun, recordOf } from "../loops/lib.ts";
import type { Fixture, Inside, Run } from "../loops/lib.ts";
import { Page, sleep, waitFor } from "./cdp.ts";
import { newThreadButtons, newThreadInApp, openDesktop, sendInApp } from "./desktop.ts";
import { REPO, TOKEN_FILE, aimAtRaildev, alive, evidenceDir, execInSandbox, flag, inputText, loadState, option, repliesOf, threadSend, threadSettle, threadShow, threadStart, threadSteps, treeFacts } from "./lib.ts";
import type { DoorState, Step } from "./lib.ts";
import { hostSwap, swapDelta } from "../harness/host-swap.ts";

/** What kind of step of the agent's OWN tools this is (not a railway tool, not the host's bookkeeping). */
export const ownKind = (step: Step): "write" | "read" | "shell" | "" => {
  if (step.tool.startsWith("railway_") || /^(ToolSearch|ReadMcpResource|ListMcpResources|TodoWrite|Skill|Task|Agent)/.test(step.tool) || /mcp/i.test(step.kind)) return "";
  if (step.kind === "shell" && /^"?Preparing workspace"?$/.test(inputText(step).trim())) return "";
  if (step.kind === "shell") return "shell";
  if (step.kind === "file_change" || /^(Edit|Write|MultiEdit|NotebookEdit)$/i.test(step.tool)) return "write";
  if (/^(Read|Grep|Glob|LS)$/i.test(step.tool)) return "read";
  return "";
};
export const sequenceOf = (steps: Step[]): string => steps.map(step => (step.tool.startsWith("railway_") ? step.tool : ownKind(step) ? `[own ${ownKind(step)}]` : step.tool)).join(" > ");
/** The first step that changed a file at home: an own write, or a shell step that rewrites a file under apps/. */
export const firstEditOf = (steps: Step[]): Step | undefined => steps.find(step => ownKind(step) === "write" || (ownKind(step) === "shell" && /(sed\s+-i|perl\s+-[a-z]*i|>\s*\S*apps\/|tee\s+\S*apps\/|git apply|patch\s+-p|writeFileSync)/.test(inputText(step))));

export interface TurnResult {
  ok: boolean;
  steps: Step[];
  reply: string;
  seconds: number;
  sentAt: number;
  endedAt: number;
}
export interface StoryA {
  id: string;
  run: Run;
  runId: string;
  state: DoorState;
  facts: Fixture;
  box: Inside;
  saved: NonNullable<ReturnType<typeof recordOf>>;
  webUrl: string;
  apiUrl: string;
  headBefore: string;
  beats: Array<Record<string, unknown>>;
  counts: { localTouches: number; ownWrites: number; ownReads: number; ownShells: number; workspaceEditCalls: number; railwayCalls: number };
  prompts: string[];
  threadId: () => string;
  allSteps: () => Promise<Step[]>;
  allReplies: () => Promise<string[]>;
  /** A story with a night in it: the current thread is over (its steps and replies are kept); the next turn starts a new one. */
  endThread: () => Promise<void>;
  /** After the home was replaced (state.json names the new sandbox and its door): everything from here on is asked of the new one. */
  rehome: () => Promise<void>;
  page: () => Page | undefined;
  newThreadTried: () => string;
  repoChanged: () => Promise<string[]>;
  repoHead: () => Promise<string>;
  live: () => Promise<number>;
  turn: (name: string, prompt: string, minutes: number, during?: () => Promise<void>) => Promise<TurnResult>;
  /** The checks every door A story ends with: nothing on this machine changed; the agent stayed at home unless the story sent it out. */
  standardChecks: (options?: { mayStartSandboxes?: boolean }) => Promise<void>;
  /** `extra`: fields a harness adds to the report or states itself (a run with a thread through the other door counts its threads). */
  finish: (loop: string, outcome: Record<string, unknown>, crashed?: string, extra?: Record<string, unknown>) => Promise<never>;
}

/** `suite`: the report's name when it is not `<id>-door-a` (a harness that is not one of the nine stories). */
export async function openStoryA(id: string, options: { suite?: string } = {}): Promise<StoryA | undefined> {
  const suite = options.suite ?? `${id}-door-a`;
  const label = option("--label", id);
  const model = option("--model", "claude-sonnet-5-5");
  const filming = !flag("--no-film");
  let state = loadState(label);
  const run = newRun(suite);
  run.model = model;
  const runId = `${id}-door-a-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`;
  const facts = state.fixture === "ship" ? (JSON.parse(readFileSync((await import("../fixtures/raildev-ship.ts")).FACTS, "utf8")) as Fixture) : fixture();
  const modelName = model.replace(/^claude-/, "").replace(/^(\w)(\w+)-(\d+)-(\d+)$/, (_all, a: string, b: string, major: string, minor: string) => `${a.toUpperCase()}${b} ${major}.${minor}`);
  await aimAtRaildev();
  const { liveSandboxes } = await import("../../src/raildev.ts");
  const live = async (): Promise<number> => (await liveSandboxes(facts.environmentId).catch(() => [])).length;
  const door = state.doors.base;
  const copy = state.copy!;
  let saved = recordOf(copy.project);
  run.note("run", runId);
  run.note("tree", { commitAtUp: state.commit, gitStatusAtUp: state.gitStatus, now: treeFacts() });
  run.note("beside this run", `door A's threads hold their own lock (/tmp/t3-door-a.lock), so a door B thread may have been running at the same time; at the start: load ${loadavg().map(value => value.toFixed(1)).join(" ")}, ${await live()} sandbox(es) live in the fixture's environment`);
  run.note("where the agent is", `T3's server ${state.host!.version} in sandbox ${state.sandbox!.name} (${state.sandbox!.id}, ${state.sandbox!.size}), as root, in /work/${state.slug}; the desktop app on this Mac shows it as a remote environment through the door's forward on 127.0.0.1:${door?.localPort}`);
  if (!run.check("door A: the sandbox is up and its door is open (the product's railway_up and railway_open; T3's server started and forwarded by the stand-in door)", Boolean(door) && alive(door!.pid) && Boolean(saved?.id), door ? `door pid ${door.pid}; sandbox ${saved?.id}` : "no door")) {
    run.finish({ door: "A", workspace: "sandbox", run: runId, threads: 0, localTouches: 0, outcome: {} }, "no door");
  }
  run.check("the agent has a login where it runs", existsSync(TOKEN_FILE), `given to the server's environment only; ${Math.round((Date.now() - statSync(TOKEN_FILE).mtimeMs) / 60_000)} min old`);
  let box = inside(copy.project, saved!, facts);
  const localState = (): string => spawnSync("git", ["-C", copy.project, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }).stdout + spawnSync("git", ["-C", copy.project, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout;
  const localBefore = localState();
  const liveBefore = await live();
  const liveIdsBefore = new Set((await liveSandboxes(facts.environmentId).catch(() => [])).map(sandbox => sandbox.id));
  const repoHead = async (): Promise<string> => (await box.sh(`cd /work/${state.slug} && git rev-parse HEAD`)).output.trim().split("\n").at(-1)!;
  const repoChanged = async (): Promise<string[]> => (await box.sh(`cd /work/${state.slug} && git status --porcelain --untracked-files=all`)).output.split("\n").filter(line => /^.{2} \S/.test(line)).map(line => line.slice(3));
  const headBefore = await repoHead();
  /** Inside the home: the three pressures (/proc/pressure, the "some" line), memory available, steal and load. Run 1 of S5 lost a small home to CPU and memory pressure. */
  const cpuInside = async (): Promise<string> => {
    const read = await box.sh(`for k in cpu memory io; do printf "%s %s; " "$k" "$(grep some /proc/pressure/$k 2>/dev/null | cut -d' ' -f2-4)"; done; awk '/MemAvailable/ {a=$2} /MemTotal/ {t=$2} END {printf "memory available %d of %d MB; ", a/1024, t/1024}' /proc/meminfo; awk '/^cpu / {printf "steal %.1f%% of all jiffies since boot; load ", 100*$9/($2+$3+$4+$5+$6+$7+$8+$9)}' /proc/stat; cut -d' ' -f1-3 /proc/loadavg; s=$(date +%s%N); i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo "; pace $(( ($(date +%s%N) - s) / 1000000 )) ms"`, 30_000).catch(() => ({ output: "" }));
    // The pace mark (decision host-pace) is this harness's own until the shared helper exists: 20,000 iterations of an empty dash loop, in the home.
    return read.output.trim().split("\n").slice(-2).join("").replace(/\s+;/, ";");
  };
  const size = await box.sh(`echo "$(uname -s) $(nproc) $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"; mountpoint /data/db`);
  const [, cpus = "0", memory = "0"] = /Linux (\d+) (\d+)/.exec(size.output) ?? [];
  run.check("sandbox: a Linux VM with the forked volume mounted at /data/db", Number(cpus) >= 1 && /\/data\/db is a mountpoint/.test(size.output), `${state.sandbox!.size}: ${cpus} vCPU, ${memory} MB`);

  const sqlite = async (query: string): Promise<string> => (await execInSandbox(state, `node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});const r=d.prepare(process.argv[1]).get();console.log("__v "+Object.values(r??{})[0])' ${JSON.stringify(query)} 2>&1 | tail -n 1`, 30_000)).output.match(/__v (.*)/)?.[1]?.trim() ?? "";
  const runCount = async (): Promise<number> => Number(await sqlite("select count(*) from orchestration_v2_projection_runs")) || 0;
  const latestThread = async (): Promise<string> => sqlite("select thread_id from orchestration_v2_projection_runs order by requested_at desc limit 1");
  let environmentId = (await execInSandbox(state, "cat /root/.t3/userdata/environment-id", 30_000)).output.trim().split("\n").at(-1)!;
  /** Threads that ended on a home that is gone (a story with a night in it): their steps and replies, read before the home went. */
  const past: { threads: string[]; steps: Step[]; replies: string[] } = { threads: [], steps: [], replies: [] };
  let newThreadTried = "";
  let rehomed = false;
  let page: Page | undefined;
  let threadId = "";
  const sentBy: string[] = [];
  const beats: Array<Record<string, unknown>> = [];
  const counts = { localTouches: 0, ownWrites: 0, ownReads: 0, ownShells: 0, workspaceEditCalls: 0, railwayCalls: 0 };
  const prompts: string[] = [];
  if (state.desktop && alive(state.desktop.pid)) {
    page = (await openDesktop(state)).page;
    const text = await page.text();
    run.check("the desktop app has the sandbox as an environment (paired through the door with one click)", text.includes(state.slug!), text.replace(/\s+/g, " ").slice(0, 160));
    if (filming) await page.startRecording(join(REPO, "docs", "video"), runId, 4);
  } else run.check("the desktop app is open on the environment", false, "no desktop instance for this run: run gate 1 with this label first");

  const turn = async (name: string, prompt: string, minutes: number, during?: () => Promise<void>): Promise<TurnResult> => {
    console.log(`\n== ${name}: ${prompt.slice(0, 110)}`);
    prompts.push(prompt);
    const before = threadId ? await threadSteps(state, threadId) : [];
    const last = before.at(-1)?.ordinal ?? -1;
    const sentAt = Date.now();
    const loadAtStart = loadavg()[0]!;
    const swapAtStart = hostSwap();
    const paceAtStart = Number(/pace (\d+) ms/.exec(await cpuInside())?.[1] ?? NaN);
    // Sent the way a person sends it: typed into the desktop app's composer and submitted with its button. If the
    // window cannot be driven, T3's own CLI on the server in the sandbox sends it, and the beat says so.
    let sentWith = "the desktop app's composer";
    const runsBefore = await runCount();
    try {
      if (!page) throw new Error("no window");
      if (!threadId) {
        // With two environments in the app that both hold the project (a home resumed after a night: the dead entry stays),
        // the button of THIS home's environment is the one whose draft's address names its environment id.
        let chosen = "";
        const many = past.threads.length > 0 || rehomed ? await newThreadButtons(page, state.slug!) : 1;
        for (const index of many > 1 ? [...Array(many).keys()].reverse() : [0]) {
          chosen = await newThreadInApp(page, state.slug!, modelName, index);
          const at = await page.evaluate<string>("location.hash");
          newThreadTried += `${newThreadTried ? "; " : ""}button ${index + 1} of ${many}: ${at.includes(environmentId) ? "this home's environment" : /#\/[0-9a-f-]{36}/.test(at) ? "another environment" : `address ${at.slice(0, 40)}`}`;
          if (many === 1 || at.includes(environmentId)) break;
        }
        if (!chosen.startsWith(modelName)) throw new Error(`the composer's model reads "${chosen}"`);
      }
      await sendInApp(page, prompt);
      await waitFor("the server in the sandbox to have the new run", 45_000, async () => (await runCount()) > runsBefore, 1500);
      if (!threadId) threadId = await latestThread();
    } catch (error) {
      sentWith = `T3's CLI in the sandbox (the window could not be driven: ${error instanceof Error ? error.message : String(error)})`;
      if ((await runCount()) > runsBefore) {
        sentWith = "the desktop app's composer";
        if (!threadId) threadId = await latestThread();
      } else if (!threadId) {
        const started = await threadStart(state, model, prompt);
        threadId = started.threadId;
        if (!threadId) throw new Error(`thread start failed: ${started.raw.slice(0, 300)}`);
        await page?.evaluate(`location.hash = ${JSON.stringify(`#/${environmentId}/${threadId}`)}`).catch(() => {});
      } else {
        const sent = await threadSend(state, threadId, prompt);
        if (!sent.ok) throw new Error(`thread send failed: ${sent.raw.slice(0, 300)}`);
      }
    }
    sentBy.push(sentWith);
    console.log(`   sent with ${sentWith}`);
    await sleep(3000);
    const settled = await threadSettle(state, threadId, minutes, state.sandbox!.id, during ? async () => during().catch(() => {}) : undefined);
    const endedAt = Date.now();
    const steps = await threadSteps(state, threadId, last);
    const thread = settled.shown?.thread;
    const ok = settled.settled && thread?.status === "completed";
    const reply = repliesOf(settled.shown).at(-1) ?? "";
    const kinds = steps.map(ownKind);
    const beat = { turn: name, wallSeconds: Math.round((endedAt - sentAt) / 1000), load: [Number(loadAtStart.toFixed(1)), Number(loadavg()[0]!.toFixed(1))], liveSandboxes: await live(), cpuInTheSandbox: await cpuInside(), paceMsAtStart: paceAtStart, hostSwap: swapDelta(swapAtStart, hostSwap()), steps: steps.length, ownWrites: kinds.filter(kind => kind === "write").length, ownReads: kinds.filter(kind => kind === "read").length, ownShells: kinds.filter(kind => kind === "shell").length, railwayCalls: steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool), sequence: sequenceOf(steps).slice(0, 900) };
    beats.push(beat);
    counts.ownWrites += beat.ownWrites;
    counts.ownReads += beat.ownReads;
    counts.ownShells += beat.ownShells;
    counts.railwayCalls += beat.railwayCalls.length;
    counts.workspaceEditCalls += steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length;
    console.log(`   ${beat.wallSeconds}s (load ${beat.load.join(" to ")}, ${beat.liveSandboxes} live; in the sandbox: ${beat.cpuInTheSandbox}), ${steps.length} steps: ${beat.sequence.slice(0, 500)}`);
    run.check(`${name}: the turn completed`, ok, `status=${thread?.status} ${beat.wallSeconds}s model=${thread?.model}; load ${beat.load.join(" to ")}, ${beat.liveSandboxes} sandbox(es) live; in the sandbox at the end: ${beat.cpuInTheSandbox}`);
    run.note(`${name} reply`, run.oneLine(reply, 700));
    return { ok, steps, reply, seconds: beat.wallSeconds, sentAt, endedAt };
  };

  const story: StoryA = {
    id,
    run,
    runId,
    state,
    facts,
    box,
    saved: saved!,
    webUrl: domainOf(saved, "web") ? `https://${domainOf(saved, "web")}` : "",
    apiUrl: domainOf(saved, "api") ? `https://${domainOf(saved, "api")}` : "",
    headBefore,
    beats,
    counts,
    prompts,
    threadId: () => threadId,
    allSteps: async () => [...past.steps, ...(threadId ? await threadSteps(state, threadId) : [])],
    allReplies: async () => [...past.replies, ...(threadId ? repliesOf(await threadShow(state, threadId)) : [])],
    endThread: async () => {
      if (!threadId) return;
      past.steps.push(...(await threadSteps(state, threadId)));
      past.replies.push(...repliesOf(await threadShow(state, threadId).catch(() => undefined)));
      past.threads.push(threadId);
      threadId = "";
    },
    rehome: async () => {
      rehomed = true;
      state = loadState(label);
      saved = recordOf(copy.project);
      box = inside(copy.project, saved!, facts);
      environmentId = (await execInSandbox(state, "cat /root/.t3/userdata/environment-id", 30_000)).output.trim().split("\n").at(-1)!;
      Object.assign(story, { state, box, saved: saved!, webUrl: domainOf(saved, "web") ? `https://${domainOf(saved, "web")}` : "", apiUrl: domainOf(saved, "api") ? `https://${domainOf(saved, "api")}` : "" });
      run.note("where the agent is after the night", `T3's server in sandbox ${state.sandbox!.name} (${state.sandbox!.id}, ${state.sandbox!.size}); its environment id there ${environmentId.slice(0, 8)}; the app reaches it through the door's forward on 127.0.0.1:${state.doors.base?.localPort}`);
    },
    page: () => page,
    newThreadTried: () => newThreadTried,
    repoChanged,
    repoHead,
    live,
    turn,
    standardChecks: async (options = {}) => {
      const localAfter = localState();
      counts.localTouches = localAfter === localBefore ? 0 : localAfter.split("\n").filter(line => !localBefore.split("\n").includes(line)).length;
      run.check("local-touch count is zero: no file of the checkout on this machine was created, modified or deleted during the thread", counts.localTouches === 0, counts.localTouches === 0 ? "git status and HEAD of the seed checkout are as before the thread" : localAfter.slice(0, 300));
      const steps = await story.allSteps();
      // A railway_up from inside that names the home's own shape applies there, or is refused ("exists already"): it starts
      // nothing. Only a call that made a sandbox counts (S4 run 1 was misjudged by the older rule).
      const started = steps.filter(step => step.tool === "railway_fork" || (step.tool === "railway_up" && /creating a sandbox/i.test(String(step.output ?? ""))));
      const liveNow = await live();
      // The fixture's environment is shared: other owners' sandboxes come and go during a thread. What counts against
      // this thread is a sandbox that is new since it began AND is this home's (forked from it, or named after it).
      const fresh = (await liveSandboxes(facts.environmentId).catch(() => [])).filter(sandbox => !liveIdsBefore.has(sandbox.id));
      const ours = fresh.filter(sandbox => (sandbox as any).sourceSandboxId === state.sandbox!.id || String((sandbox as any).name ?? "").startsWith(state.sandbox!.name));
      if (!options.mayStartSandboxes) run.check("door A: the agent worked at home: it started no other sandbox and no local stack", started.length === 0 && ours.length === 0, started.length ? started.map(step => `${step.tool} ${inputText(step).slice(0, 120)}`).join(" | ") : `no railway_up, no railway_fork; sandboxes live in the environment: ${liveBefore} before, ${liveNow} after; new since the thread began: ${fresh.length}, of which forked from this home or named after it: ${ours.length}${ours.length ? ` (${ours.map(sandbox => sandbox.id).join(", ")})` : ""} (the rest are other owners' runs, which come and go)`);
    },
    finish: async (loop, outcome, crashed, extra = {}) => {
      let filmFile = "";
      if (page && filming) {
        try {
          await sleep(2000);
          const made = await page.stopRecording();
          if (made && existsSync(made.out)) {
            filmFile = join("docs", "video", `${id}-door-a.mp4`);
            // The film's file time is later than the run's start, which is what the ledger's film check asks.
            copyFileSync(made.out, join(REPO, filmFile));
            run.note("film", `${made.frames} frames over ${made.seconds} s; ${made.out.replace(`${REPO}/`, "")} copied to ${filmFile}`);
            const listFile = join(REPO, "docs", "video", "films.json");
            // The ledger's film check reads the film's hash and size from this record (films are not in git).
            const bytes = readFileSync(join(REPO, filmFile));
            const list: { films: Array<{ file: string; report: string; run: string; sha256?: string; size?: number }> } = existsSync(listFile) ? JSON.parse(readFileSync(listFile, "utf8")) : { films: [] };
            list.films = [...list.films.filter(film => film.file !== filmFile), { file: filmFile, report: `test/reports/${suite}.json`, run: runId, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }];
            writeFileSync(listFile, `${JSON.stringify(list, null, 2)}\n`);
          }
        } catch (error) {
          run.note("film", `not made: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      page?.close();
      writeFileSync(join(evidenceDir(state), `${id}.thread`), [...past.threads, threadId].filter(Boolean).join("\n"));
      run.numbers = {
        ...(run.numbers as Record<string, unknown>),
        threadWallSeconds: beats.reduce((sum, beat) => sum + Number(beat.wallSeconds), 0),
        turns: beats.length,
        measuredFrom: "wall: from the prompt being submitted (the app's composer; see promptsSentWith) to the thread reading settled, polled through the platform's exec every 2.5 s; includes the exec round trips; one run; each beat has this Mac's load at its start and end and the count of live sandboxes; a door B thread may have been running",
      } as any;
      // The host's pace (decisions host-pace, host-pace-2): the daemon's own `up:pace` marks, read from each sandbox's marks
      // file (written when RLOCAL_TIMING_FILE was set for the bring-up and for the door). The mark at an up's START judges
      // the host, healthy by size; a size with no recorded healthy value is not judged. This harness's own dash-loop mark
      // (paceMsAtStart and "pace N ms" in each beat) is recorded only.
      const HEALTHY_START_MS: Record<string, number> = { small: 22 };
      const hostPace: Array<Record<string, unknown>> = [];
      // The list is read again from the run's state file: a story notes its forks there while it runs.
      const homeMarks = new Set<string>();
      for (const id of [...new Set([state.sandbox!.id, ...state.created, ...loadState(label).created])]) {
        const got = await Promise.race([execInSandbox(state, `echo "cpus $(nproc)"; grep -h '"up:pace"' /work/.rlocal-timing.jsonl 2>/dev/null | tail -40`, 25_000, id).catch(() => undefined), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 30_000))]);
        if (!got) continue;
        // A fork's disk is a copy of its base's, so its marks file starts with the base's own marks: those are dropped.
        const marks = got.output.split("\n").flatMap(line => { try { const mark = JSON.parse(line) as { at?: string; ms?: number; ts?: number; pid?: number }; const key = `${mark.ts}:${mark.pid}:${mark.at}`; if (id === state.sandbox!.id) homeMarks.add(key); else if (homeMarks.has(key)) return []; return mark.ms !== undefined ? [{ at: String(mark.at), ms: Math.round(Number(mark.ms) * 10) / 10 }] : []; } catch { return []; } });
        const cpus = Number(/^cpus (\d+)/m.exec(got.output)?.[1] ?? 0);
        const size = id === state.sandbox!.id ? (state.sandbox!.size ?? "?") : cpus === 1 ? "small" : `${cpus} vCPU`;
        const starts = marks.filter(mark => mark.at === "start").map(mark => mark.ms);
        const healthy = HEALTHY_START_MS[size];
        hostPace.push({ sandbox: id.slice(0, 8), home: id === state.sandbox!.id, size, cpus, startMs: starts, endMsRecordedOnly: marks.filter(mark => mark.at === "end").map(mark => mark.ms), judged: !starts.length ? "no up:pace mark" : healthy === undefined ? `not judged: no healthy value recorded for ${size}` : starts.some(ms => ms > healthy * 1.5) ? `HOST SLOW: a start mark over ${healthy * 1.5} ms (healthy about ${healthy} for ${size})` : `healthy: every start mark at or under ${healthy * 1.5} ms` });
      }
      run.observations.hostPace = { marks: hostPace, least: { medium: hostPace.filter(one => one.size === "medium").flatMap(one => one.startMs as number[]).sort((a, b) => a - b)[0] ?? null, small: hostPace.filter(one => one.size === "small").flatMap(one => one.startMs as number[]).sort((a, b) => a - b)[0] ?? null }, hostSlow: hostPace.some(one => String(one.judged).startsWith("HOST SLOW")), heavySwap: beats.some(beat => { const swap = beat.hostSwap as { swapinsPerSecond?: number; swapoutsPerSecond?: number } | undefined; return Math.max(swap?.swapinsPerSecond ?? 0, swap?.swapoutsPerSecond ?? 0) >= 500; }), rule: "the daemon's up:pace mark at an up's START judges the host (healthy by size: small 22 ms, slow over 1.5 times; a size with no healthy value is not judged); the end mark and this harness's own dash-loop mark in each beat are recorded only; swap from test/harness/host-swap.ts, heavy at 500 pages a second" };
      // The two lines a start prints about a copy's disk, kept from every bring-up's and door's output and every tool result.
      const startLines = [...new Set([...(existsSync(evidenceDir(state)) ? readdirSync(evidenceDir(state)).filter(name => /\.(out|txt|log)$/.test(name) && name !== "desktop.log").map(name => { try { return readFileSync(join(evidenceDir(state), name), "utf8"); } catch { return ""; } }) : []), JSON.stringify(await story.allSteps().catch(() => [])).replaceAll("\\n", "\n")].flatMap(text => [...text.matchAll(/(disk check passed in \d+ ms|made ready by this side's \/ready \([^)]*\) in \d+ ms)[^\n"\\]*/g)].map(found => found[0].slice(0, 260))))];
      // The printed lines do not reach the outputs kept here; the marks written on this Mac say the same (RLOCAL_TIMING_FILE).
      const marksFile = join(evidenceDir(state), "marks.jsonl");
      const startMarks = existsSync(marksFile) ? readFileSync(marksFile, "utf8").split("\n").flatMap(line => { try { const mark = JSON.parse(line) as Record<string, unknown>; return /^(disk:checked|copy:ready|copy:lock-before|template:read|copy:unsealed)$/.test(String(mark.phase)) ? [Object.fromEntries(Object.entries(mark).filter(([key]) => key !== "pid" && key !== "ts").map(([key, value]) => [key, key === "box" ? String(value).slice(0, 8) : value]))] : []; } catch { return []; } }) : [];
      run.observations.startLines = { printed: startLines, marks: startMarks };
      run.observations.prompts = prompts;
      run.observations.replies = [...past.replies, ...(threadId ? repliesOf(await threadShow(state, threadId).catch(() => undefined)) : [])].map(text => run.redact(text));
      return run.finish(
        {
          loop,
          door: "A",
          workspace: "sandbox",
          run: runId,
          server: "product: mcp/server.ts in the sandbox's image (RAILWAY_MCP_INSIDE), registered by railway_open; T3's server started by the stand-in door (test/door-a/door.ts)",
          host: `T3 Code ${state.host!.version}: its server in the sandbox, the desktop app on this machine as the window`,
          promptsSentWith: sentBy,
          label,
          commit: treeFacts().commit,
          tree: { commitAtUp: state.commit, gitStatusAtUp: state.gitStatus },
          sandbox: state.sandbox,
          threads: past.threads.length + (threadId ? 1 : 0),
          turns: beats.length,
          ...counts,
          outcome,
          ...extra,
          beats,
          ...(filmFile ? { film: { file: filmFile, of: "the isolated T3 Code desktop app's window (DevTools screencast), the whole thread" } } : {}),
        },
        crashed,
      );
    },
  };
  return story;
}
