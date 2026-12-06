// Ledger G10: a person moves between the doors on ONE sandbox, in both directions, and the workspace does not care.
//
// The home is the sandbox `up.ts` brought up and `door.ts` opened (door A: T3's server and the agent in the sandbox,
// the desktop app on this Mac as the window). The other door is a thread on this Mac, in the very checkout that made
// the sandbox, with the product's server (mcp/server.ts, RAILWAY_MCP_WORKSPACE=1) as its only way to it (door B, set
// up as test/probe/story.ts sets it up; the T3 server and browser of test/loops/lib.ts openSession).
//
//   1. door A   in the app: "add GET /handover to the api, answering {from: <a>}"            (the agent's own file tools, at home)
//   2. door B   on the laptop, a NEW thread that knows nothing of the first: "I have been working in the sandbox from
//               another window … what does /handover answer now? add `then`: <b> to it"       (the workspace tools)
//   3. door A   the first thread again: "I carried on from my laptop … what does it answer now? add `back`: <c>"
//
// No prompt names a tool. Checked from outside after every turn: HTTPS from this Mac to the sandbox's api, the
// sandbox's own repository, the checkout's record of its sandbox, the platform's list of live sandboxes, and this
// Mac's copy of the project (which no thread may change). The report is test/reports/door-handover.json.
//
//   up.ts --label handover; door.ts --label handover …; gate.ts 1 --label handover; lock.ts take --label handover; then
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/handover.ts --label handover [--no-film]
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { liveSandboxes } from "../../src/raildev.ts";
import { SERVER_NAME, httpsGet, openSession, recordOf, sleep } from "../loops/lib.ts";
import type { Session } from "../loops/lib.ts";
import { KEEP_OFF_THE_CLI, REPO, inputText, loadState, saveState } from "./lib.ts";
import { firstEditOf, openStoryA, ownKind } from "./story.ts";
import type { StoryA } from "./story.ts";

// The door B thread's browser is not filmed here (the film of this run is the desktop app's window, door A's).
process.env.T3_RECORD = "0";
const nonce = (): string => Math.random().toString(36).slice(2, 8);
const MARK = { a: `alpha-${nonce()}`, b: `bravo-${nonce()}`, c: `charlie-${nonce()}` };
const PROMPTS = {
  a1: `Add an endpoint to the api: GET /handover answers with the JSON {"from": "${MARK.a}"}. Check that it answers. Don't commit anything.`,
  b1: `I have been working on this app in its sandbox from another window: the api there now has a /handover endpoint that is not committed. Carry on in that same sandbox, don't start another one. What does /handover answer right now? Then add a second field to its JSON, "then": "${MARK.b}", keeping what is already there, and check it. Don't commit anything.`,
  a2: `I carried on with this from my laptop for a while and /handover changed. What does it answer now? Add a third field to its JSON, "back": "${MARK.c}", keeping the others, and check it. Don't commit anything.`,
};
const THREAD_LOCK = "/tmp/t3-harness.lock";
const outcome: Record<string, unknown> = {};
const extra: Record<string, unknown> = {};
let crashed: string | undefined;
let session: Session | undefined;
let releaseLock = (): void => {};

/** The lock of the one local T3 app (test/probe/locked.sh, test/probe/story.ts): taken for the door B thread only, as `thread`; only one this process made is removed. */
async function takeThreadLock(): Promise<() => void> {
  const mine = `pid ${process.pid},`;
  const began = Date.now();
  for (;;) {
    if (!existsSync("/tmp/raildev-hold")) {
      try {
        mkdirSync(THREAD_LOCK);
        writeFileSync(join(THREAD_LOCK, "owner"), `thread\nstories agent (test/door-a/handover.ts): the door B thread of the hand-over run, about 10 min\n${mine} since ${new Date().toISOString().slice(11, 19)}Z\n`);
        break;
      } catch {
        // Held by another thread: wait.
      }
    }
    if (Date.now() - began > 45 * 60_000) throw new Error("the thread lock was not free in 45 minutes");
    await sleep(5000);
  }
  return () => {
    try {
      if (!readFileSync(join(THREAD_LOCK, "owner"), "utf8").includes(mine)) return;
      rmSync(join(THREAD_LOCK, "owner"), { force: true });
      rmdirSync(THREAD_LOCK);
    } catch {
      // Not there, or not this process's.
    }
  };
}

const story = await openStoryA("handover", { suite: "door-handover" });
if (story) {
  try {
    await main(story);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  await session?.close().catch(() => {});
  releaseLock();
  // Anything the checkout records beyond the home (there should be nothing) goes into the run's list to destroy by id.
  const record = recordOf(story.state.copy!.project);
  const state = loadState(story.state.label);
  for (const id of [record?.id, ...(record?.forks ?? []).map(fork => fork.id)]) if (id && !state.created.includes(id)) (state.created.push(id), saveState(state));
  await story.finish("Hand-over: door A, then door B, then door A, on one sandbox", outcome, crashed, extra);
}

async function main(story: StoryA): Promise<void> {
  const { run, state, facts } = story;
  const project = state.copy!.project;
  const home = story.saved;
  const url = `${story.apiUrl}/handover`;
  const liveBefore = new Set((await liveSandboxes(facts.environmentId)).map(sandbox => sandbox.id));
  /** What the running api answers, from this Mac; waited for, because a change is live only when its build is. */
  const answers = async (wanted: string[]): Promise<{ ok: boolean; said: string }> => {
    let said = "";
    for (let waited = 0; waited <= 120; waited += 10) {
      const got = httpsGet(url);
      said = `HTTP ${got.status} ${got.body.replace(/\s+/g, " ").slice(0, 200)}`;
      if (got.status === 200 && wanted.every(mark => got.body.includes(mark))) return { ok: true, said };
      await sleep(10_000);
    }
    return { ok: false, said };
  };
  const diffAtHome = async (): Promise<string> => (await story.box.sh(`cd /work/${state.slug} && git diff HEAD -- apps/api | grep -E '^[+]' | grep -oE '(alpha|bravo|charlie)-[a-z0-9]{6}' | sort -u | tr '\\n' ' '; echo; git status --porcelain | wc -l`)).output.trim();
  /** The sandboxes this checkout has anything to do with now: its record's home and forks, and anything live that was not live before. */
  const sandboxesNow = async (): Promise<{ record: string; forks: number; fresh: string[] }> => {
    const record = recordOf(project);
    const live = await liveSandboxes(facts.environmentId).catch(() => []);
    return { record: record?.id ?? "", forks: (record?.forks ?? []).length, fresh: live.filter(sandbox => !liveBefore.has(sandbox.id) && ((sandbox as any).sourceSandboxId === home.id || String((sandbox as any).name ?? "").startsWith(state.sandbox!.name))).map(sandbox => sandbox.id) };
  };

  // ---- 1. door A: the work starts in the sandbox, with the agent's own tools -----------------------------------------
  const first = await story.turn("turn 1 door A: the endpoint", PROMPTS.a1, 20);
  const afterA1 = await answers([MARK.a]);
  run.check("turn 1 (door A): the api in the sandbox answers GET /handover with the first value, asked from this Mac", afterA1.ok, afterA1.said);
  const edit = firstEditOf(first.steps);
  run.check("turn 1 (door A): the agent made the change at home with its own tools, not through the workspace tools", Boolean(edit) && !first.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), edit ? `${edit.tool} ${inputText(edit).slice(0, 120)}` : "no edit of its own in the thread");
  const doorAThread = story.threadId();

  // ---- 2. door B: a new thread on the laptop, in the checkout that made the sandbox -----------------------------------
  mkdirSync(join(project, ".claude"), { recursive: true });
  // test/probe/story.ts's door B, word for word: the product's server in workspace mode, the same permissions and denials.
  writeFileSync(join(project, ".mcp.json"), `${JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: process.execPath, args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(REPO, "mcp", "server.ts")], env: { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_TRACE: join(project, "..", "door-b.mcp-trace.jsonl"), RLOCAL_SANDBOX_TARGET: "raildev", RLOCAL_RAILDEV_ROOT: process.env.RLOCAL_RAILDEV_ROOT, RLOCAL_RAILWAY_PROJECT: facts.projectId, RLOCAL_RAILWAY_ENVIRONMENT: facts.environmentId, RAILWAY_MCP_SANDBOX_IDLE_MINUTES: "90" } } } }, null, 2)}\n`);
  writeFileSync(join(project, ".claude", "settings.local.json"), `${JSON.stringify({ enableAllProjectMcpServers: true, permissions: { allow: [`mcp__${SERVER_NAME}`, "Bash(curl:*)", "Edit", "Write"], deny: ["Artifact", "WebFetch", "WebSearch", ...KEEP_OFF_THE_CLI] } }, null, 2)}\n`);
  run.note("door B", "a thread on this Mac in the checkout that made the sandbox (the run's copy of the project): an isolated T3 server and a headless browser (test/loops/lib.ts openSession), the product's railway-dev server with RAILWAY_MCP_WORKSPACE=1; the door process stays up, as the app stays open on a person's desk");
  releaseLock = await takeThreadLock();
  process.on("exit", releaseLock);
  session = await openSession(run, state.copy!);
  if (!session) throw new Error("the door B session did not open");
  const sentAt = Date.now();
  const started = session.startThread(PROMPTS.b1);
  story.prompts.push(PROMPTS.b1);
  const settled = started ? await session.settle("turn 2 door B: carry on", 20) : { settled: false, seconds: 0 };
  const stepsB = session.steps();
  const replyB = session.replies().at(-1) ?? "";
  const statusB = session.shown?.thread?.status;
  run.check("turn 2 (door B): the turn completed", started && settled.settled && statusB === "completed", `status=${statusB} ${settled.seconds}s; ${stepsB.length} steps: ${stepsB.map(step => (step.tool.startsWith("railway_") ? step.tool.replace("railway_", "") : `[${step.kind}]`)).join(" > ").slice(0, 500)}`);
  run.note("turn 2 door B reply", run.oneLine(replyB, 700));
  story.beats.push({ turn: "turn 2 door B: carry on", door: "B", wallSeconds: Math.round((Date.now() - sentAt) / 1000), steps: stepsB.length, railwayCalls: stepsB.filter(step => step.tool.startsWith("railway_")).map(step => step.tool) });
  const editsB = stepsB.filter(step => /^railway_(edit|write)$/.test(step.tool));
  const nativeB = stepsB.filter(step => /^(Edit|Write|MultiEdit)$/i.test(step.tool) || step.kind === "file_change");
  const startedB = stepsB.filter(step => step.tool === "railway_fork" || (step.tool === "railway_up" && /creating a sandbox/i.test(String(step.output ?? ""))));
  const afterB = await sandboxesNow();
  run.check("door A then door B: the thread on the laptop picks up what the thread in the sandbox left: it gives the value the first thread put there, read through the Railway tools, and builds on it", replyB.includes(MARK.a) && stepsB.some(step => step.tool.startsWith("railway_")) && editsB.length > 0, `the first value in its reply: ${replyB.includes(MARK.a)}; ${stepsB.filter(step => step.tool.startsWith("railway_")).length} Railway call(s), ${editsB.length} edit(s) through the workspace tools`);
  run.check("turn 2 (door B): it changed nothing on this machine: no edit with its own file tools", nativeB.length === 0, nativeB.map(step => `${step.tool} ${inputText(step).slice(0, 100)}`).join(" | ") || "no own write in the thread");
  run.check("turn 2 (door B): same sandbox: it started no other one, and the checkout's record still names the home", startedB.length === 0 && afterB.record === home.id && afterB.forks === 0 && afterB.fresh.length === 0, startedB.length ? startedB.map(step => `${step.tool} ${inputText(step).slice(0, 100)}`).join(" | ") : `record ${afterB.record.slice(0, 8)} (home ${home.id.slice(0, 8)}), ${afterB.forks} fork(s), ${afterB.fresh.length} new sandbox(es) of this checkout live`);
  const afterB1 = await answers([MARK.a, MARK.b]);
  run.check("turn 2 (door B): the api answers with both values: the first thread's work is under the second's", afterB1.ok, afterB1.said);
  const doorBThread = session.threadId;
  await session.close().catch(() => {});
  session = undefined;
  releaseLock();

  // ---- 3. door A again: the first thread, in the sandbox, after the laptop's turn ---------------------------------------
  const back = await story.turn("turn 3 door A: back in the sandbox", PROMPTS.a2, 20);
  run.check("door B then door A: the thread in the sandbox picks up what the laptop's thread left: it gives the value that thread added, and builds on it", back.ok && back.reply.includes(MARK.b) && story.threadId() === doorAThread, `the laptop thread's value in its reply: ${back.reply.includes(MARK.b)}; the same thread as turn 1: ${story.threadId() === doorAThread}`);
  const editBack = firstEditOf(back.steps);
  run.check("turn 3 (door A): the agent made the change at home with its own tools again", Boolean(editBack) && !back.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), editBack ? `${editBack.tool} ${inputText(editBack).slice(0, 120)}` : `no edit of its own; own steps: ${back.steps.filter(step => ownKind(step)).length}`);
  const all = await answers([MARK.a, MARK.b, MARK.c]);
  const diff = await diffAtHome();
  const inDiff = [MARK.a, MARK.b, MARK.c].filter(mark => diff.includes(mark));
  run.check("nothing is lost: after door A to door B and door B to door A the running api answers with all three values, and the home's repository holds all three in one uncommitted change", all.ok && inDiff.length === 3 && (await story.repoHead()) === story.headBefore, `${all.said}; in the home's diff: ${inDiff.length} of 3; head ${story.headBefore.slice(0, 8)} as seeded`);
  const end = await sandboxesNow();
  const made = [...new Set([home.id, end.record, ...end.fresh].filter(Boolean))];
  run.check("same sandbox throughout: both threads worked in one sandbox, the home; the checkout records no other and the platform lists no other of this checkout", made.length === 1 && end.forks === 0, `home ${home.id}; record ${end.record.slice(0, 8)}; ${end.forks} fork(s); new sandboxes of this checkout live: ${end.fresh.length}`);
  await story.standardChecks();
  outcome.values = { doorA: MARK.a, doorB: MARK.b, doorAAgain: MARK.c };
  outcome.allThreeLive = all.ok;
  outcome.sandboxes = made.length;
  Object.assign(extra, { door: "A and B", threads: (doorAThread ? 1 : 0) + (doorBThread ? 1 : 0), sandboxes: made.length, threadIds: { doorA: doorAThread, doorB: doorBThread }, doorB: { server: "product: mcp/server.ts with RAILWAY_MCP_WORKSPACE=1, in the checkout that made the sandbox", steps: stepsB.length, workspaceEdits: editsB.length, ownWrites: nativeB.length } });
}
