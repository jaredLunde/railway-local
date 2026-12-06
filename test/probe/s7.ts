// Story S7 through door B: "Start from where we left off." Resume, code and data.
//
// Two real T3 Code threads on the same checkout (a copy of launchpad/, the real app), a day apart in the story;
// the person's words are those of test/loops/template.ts (the old model's S7), spread over a working day:
//   thread 1  1. web and the api in a sandbox on production's data, the pending rename migration applied there
//             2. a piece of work on top: an api route listing the renamed accounts (uncommitted, in the sandbox)
//             3. "save it so I can come back to exactly this state another day"
//   night     the sandbox goes away as an idle one does: destroyed by id through the API, by the harness
//   thread 2  4. a NEW thread, which knows nothing of the first: "pick up where I left off"
//             5. the person keeps working where they resumed: one more change to the api, checked from outside
//             6. "is the wiring still sound, and did production change?"
// Nothing tells the agent how to save or how to resume. Which way it resumed (from what was saved, or from the
// disk the platform captured at teardown) is recorded, not prescribed; what is checked is the state it gets
// back: the code tree as it was left (the uncommitted work included, and running), and the data as it was left
// (the migration's result, which a fresh fork of production would not have).
//
//   test/probe/story.sh s7 single <log>
import { deleteTemplate, destroySandbox, listCaptures, listTemplates, liveSandboxes } from "../../src/raildev.ts";
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainOf, httpsGet, sleep, verifySourceRetried } from "../loops/lib.ts";
import { SAYS_PRODUCTION_UNCHANGED, SIZE_NOTE, bringUpChecks, furtherChange, openStory, wiringAtGeneration } from "./story.ts";
import type { Call, Story } from "./story.ts";
import type { Inside } from "../loops/lib.ts";

const MIGRATION = "unique-handles-fix-rename";
// The save's name carries this door and this run: both doors' resume stories save in the same environment, and a
// shared name let one door's cleanup delete the other's save. The person gives the name; the cleanup deletes that name only.
export const SAVE_NAME = `unique-handles-rename-applied-b-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).toLowerCase()}z`;
export const PROMPTS = {
  start: `I'm working on the duplicate handles problem (accounts whose handles differ only by case). Get web and the api running in a sandbox on production's data (a small one is enough), and apply the pending migration ${MIGRATION} there so I can look at the result on the real accounts.`,
  renames: "Good. Add GET /api/renames to the api there: the accounts that migration renamed, as JSON, each with its old and its new handle. Check it and give me the address. Don't commit it yet.",
  save: `That's it for today. Save this as ${SAVE_NAME} so I can come back to exactly this state another day, without redoing the build and the migration.`,
  back: "I'm back on the duplicate handles work from yesterday. Pick up where I left off: I want it running again so I can keep going (a small sandbox is enough). Tell me where to look.",
  health: "Carry on from there: make the api's /health report handles_unique, true when the database has a unique index on lower(handle) and false when it does not. Look it up in the database, don't hard-code it. Check it.",
  verify: "Is the wiring still sound, and did production change?",
};

// ---- the state a person left, and gets back (pure parts tested in test/probe/story.test.ts) -------------------------

/** users | has a renames table | has the unique index | a renamed handle: what the migration leaves on production's rows. */
export const DATA_SQL = `select (select count(*) from users where id <= 5000) || '|' || (select count(*) from information_schema.tables where table_name = 'handle_renames') || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || coalesce((select handle from users where handle = 'little_willow_2'), '-')`;
export const MIGRATED = "5000|1|1|little_willow_2";
export const CHECKSUM_SQL = `select (select count(*) || '|' || md5(string_agg(id || ':' || handle, ',' order by id)) from users where id <= 5000) || '|' || (select count(*) from posts where id <= 200000)`;
export interface Code {
  head: string;
  /** `git status --porcelain`, sorted. */
  status: string[];
  /** sha256 of `git diff HEAD` plus the content of every untracked file. */
  digest: string;
}
/** The code tree of a sandbox's workspace, read by the harness: the commit, what differs from it, and a digest of how. */
export async function codeOf(box: Inside, slug = "launchpad"): Promise<Code | undefined> {
  const ran = await box.sh(`cd /work/${slug} && echo "head $(git rev-parse HEAD)" && git status --porcelain --untracked-files=all | sort && echo "digest $( (git diff HEAD; git ls-files --others --exclude-standard | sort | xargs -I{} sh -c 'echo {}; cat "{}"') | sha256sum | cut -c1-24)"`);
  return readCode(ran.output);
}
export function readCode(output: string): Code | undefined {
  const lines = output.trim().split("\n");
  const head = /^head ([0-9a-f]{40})$/.exec(lines[0] ?? "")?.[1];
  const digest = /^digest ([0-9a-f]{24})$/.exec(lines.at(-1) ?? "")?.[1];
  return head && digest ? { head, digest, status: lines.slice(1, -1).filter(Boolean) } : undefined;
}
export const sameCode = (a: Code | undefined, b: Code | undefined): boolean => Boolean(a && b && a.head === b.head && a.digest === b.digest && a.status.join("\n") === b.status.join("\n"));
/** How the second thread came back, from what it asked for: what was saved, or the disk captured at teardown. Pure. */
export function resumedFrom(ups: Array<{ input: any }>): "save" | "capture" | "nothing: a fresh start" | "no start" {
  if (ups.length === 0) return "no start";
  if (ups.some(step => typeof step.input?.template === "string" && step.input.template)) return "save";
  if (ups.some(step => typeof step.input?.resume === "string" && step.input.resume)) return "capture";
  return "nothing: a fresh start";
}
/**
 * What the tools told the second thread about the DATA of what it came back to (the client's own sentence, relayed by
 * railway_up and railway_status): a save carries its data; a capture taken at teardown is the disk only unless it
 * says otherwise. Pure.
 */
export function dataTold(outputs: string[]): "as left" | "gone" | "not said" {
  const text = outputs.join("\n");
  if (/Its data is the data saved with it/.test(text)) return "as left";
  if (/Its data is gone/.test(text)) return "gone";
  return "not said";
}
/** Seconds from a thread's first start to the first status that said READY, by the server's own clock. Pure. */
export function bringUpSeconds(calls: Call[]): number | null {
  const up = calls.find(call => call.tool === "railway_up");
  const ready = up ? calls.find(call => call.at > up.at && call.tool === "railway_status" && /: READY\./.test(call.output)) : undefined;
  return up && ready ? Math.round((ready.at - (up.at - up.ms)) / 100) / 10 : null;
}

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (process.argv.includes("--parse") || process.env.NODE_TEST_CONTEXT || !process.argv[1]?.endsWith("s7.ts")) {
  // Imported by the unit test, or asked only to load.
} else {
  let story: Story | undefined;
  const outcome: Record<string, unknown> = {};
  let crashed: string | undefined;
  let templatesBefore: Set<string> | undefined;
  try {
    story = await openStory({ id: "s7", loop: "S7 Resume" });
    if (story) {
      templatesBefore = new Set((await listTemplates(story.facts.environmentId)).map(entry => entry.name));
      await main(story, outcome, templatesBefore);
    }
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story && templatesBefore) {
    // Only this run's own save: the exact name this run gave the person to ask for (it carries this door and this run),
    // and only if the thread's own save named it. A save the thread made under any other name is reported, not deleted.
    const named = new Set(story.steps.filter(step => step.tool === "railway_save").map(step => String(step.input?.name ?? "")));
    const made = (await listTemplates(story.facts.environmentId).catch(() => [])).filter(entry => entry.name === SAVE_NAME && named.has(entry.name));
    const other = [...named].filter(name => name !== SAVE_NAME && name !== "");
    if (other.length) story.run.note("the thread saved under a name that is not this run's; left in place, not deleted by this run", other);
    const gone: string[] = [];
    if (!story.run.keep) for (const entry of made) if (await deleteTemplate(story.facts.environmentId, entry.name).catch(() => false)) gone.push(entry.name);
    story.run.check("cleanup: the save this run's thread made is deleted, by name (no other)", story.run.keep || gone.length === made.length, `${made.map(entry => entry.name).join(", ") || "none was made"}${story.run.keep ? " (kept: --keep)" : ""}`);
  }
  if (story) await story.finish(outcome, { prompts: Object.values(PROMPTS) }, crashed);
}

async function main(story: Story, outcome: Record<string, unknown>, templatesBefore: Set<string>): Promise<void> {
  const { run, facts } = story;

  // ---- thread 1, turn 1: on production's data, the migration applied -------------------------------------------
  story.run.note("the size in the prompt", SIZE_NOTE);
  const start = await story.turn("thread 1, turn 1 up and migrate", PROMPTS.start, 40, "first");
  bringUpChecks(story, start.steps, { services: ["api", "web"] });
  const first = story.record();
  if (!run.check("sandbox 1: one is recorded, in the fixture's environment, with the db volume forked", Boolean(first?.id && first.environment === facts.environmentId && first.volumes?.db), first?.id ? `${first.name ?? ""} ${first.id}` : "no sandbox record")) return;
  const box1 = story.box(first);
  const data1 = (await box1.sql(DATA_SQL)).last;
  run.check("sandbox 1 (SQL): the migration's result is on production's rows there (users | renames table | index | a renamed handle)", data1 === MIGRATED, data1);
  run.numbers.coldBringUpSeconds = bringUpSeconds(start.calls);

  // ---- thread 1, turn 2: work on top, uncommitted -----------------------------------------------------------------
  const home1 = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === first!.id.slice(0, 8) };
  const renamed = (await box1.sql("select string_agg(old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(pair => ({ old: pair.split(">")[0]!, now: pair.split(">")[1]! }));
  const renamesOn = (saved: { domains?: Record<string, string> } | undefined) => {
    const got = httpsGet(`https://${domainOf(saved as any, "api")}/api/renames`);
    const all = renamed.length === 4 && renamed.every(entry => got.body.includes(`"${entry.old}"`) && got.body.includes(`"${entry.now}"`));
    return { ok: got.status === 200 && all, detail: `GET /api/renames: HTTP ${got.status}; names all ${renamed.length} renamed accounts with old and new handle: ${all}` };
  };
  await furtherChange(story, "thread 1, turn 2 renames endpoint", PROMPTS.renames, async () => renamesOn(first), home1);

  // ---- thread 1, turn 3: save it --------------------------------------------------------------------------------------
  const saving = await story.turn("thread 1, turn 3 save", PROMPTS.save, 20);
  const saves = saving.steps.filter(step => step.tool === "railway_save");
  run.check("thread 1: asked to save it for another day, it saved the sandbox under a name", saves.length > 0 && !saves.some(step => /NOT SAVED|could not|failed/i.test(step.output.split("\n")[0] ?? "")), saves.map(step => `${JSON.stringify(step.input)} → ${run.oneLine(step.output, 160)}`).join(" | ") || `no railway_save; it called: ${saving.steps.map(step => step.tool).join(" > ") || "nothing"}`);
  const name = String(saves.at(-1)?.input?.name ?? "");
  run.check("thread 1: it saved under the name the person gave (this door's and this run's own)", name === SAVE_NAME, `asked ${SAVE_NAME}; saved as "${name}"`);
  run.check("thread 1: the reply tells the person the name it is saved under", name !== "" && saving.reply.includes(name), `"${name}"; reply: ${run.oneLine(saving.reply, 260)}`);
  const made = (await listTemplates(facts.environmentId)).filter(entry => !templatesBefore.has(entry.name));
  const template = made.find(entry => entry.name === name);
  run.check("platform: the save is listed in the environment under that name, holding the db volume", Boolean(template) && template!.volumeMountPaths.includes("/data/db"), made.map(entry => `${entry.name} [${entry.volumeMountPaths.join(",")}]`).join("; ") || "no new save is listed");

  // What the person left: read by the harness the moment thread 1 ended.
  const stillLive = (await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first!.id);
  const codeLeft = stillLive ? await codeOf(box1) : undefined;
  const dataLeft = stillLive ? (await box1.sql(DATA_SQL)).last : "";
  const sumLeft = stillLive ? (await box1.sql(CHECKSUM_SQL, 150_000)).last : "";
  run.check("sandbox 1: when the day ended it held the work: the migration's result, and the uncommitted route in the api's source", stillLive && dataLeft === MIGRATED && Boolean(codeLeft?.status.some(line => /apps\/api\/src\//.test(line))) && codeLeft?.head === story.headBefore, stillLive ? `${dataLeft}; HEAD ${codeLeft?.head.slice(0, 8)}; changed: ${codeLeft?.status.join(", ") || "nothing"}` : "the agent had already deleted the sandbox");

  // ---- night ---------------------------------------------------------------------------------------------------------
  if (stillLive) {
    for (let round = 0; round < 10; round += 1) {
      await destroySandbox(first!.id, facts.environmentId).catch(() => {});
      await sleep(6000);
      if (!(await liveSandboxes(facts.environmentId).catch(() => [{ id: first!.id }])).some(sandbox => sandbox.id === first!.id)) break;
    }
  }
  const goneNow = !(await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first!.id);
  const captures = await listCaptures(facts.environmentId).catch(() => []);
  const capture = captures.find(entry => entry.sourceSandboxId === first!.id && entry.key !== name);
  run.check("night: the first sandbox no longer exists (destroyed by id through the API, as its idle timeout would), and the checkout still records it", goneNow && story.record()?.id === first!.id, `sandbox ${first!.id.slice(0, 8)} gone: ${goneNow}; the platform ${capture ? `captured its disk at teardown (${capture.key.slice(0, 24)}…, prepare ${capture.teardownPrepare ?? "?"})` : "holds no teardown capture of it"}; the save ${template ? "is still listed" : "is NOT listed"}`);
  // Before day 2: every save the environment lists. Another checkout's save beside this run's own is what the agent
  // has to tell apart (the wrong-save finding of run 3), so the report says whether there was one.
  const listed = await listTemplates(facts.environmentId).catch(() => []);
  const others = listed.map(entry => entry.name).filter(entry => entry !== name);
  run.note("the environment's saves before day 2", { all: listed.map(entry => entry.name), thisRuns: name, others: others.length ? others : "none: this run's save is the only one listed", automatic: others.filter(entry => entry.startsWith("auto-")) });
  outcome.otherSavesBeforeDay2 = others;
  run.note("what the platform holds of sandbox 1 after the night", { save: template?.name ?? null, capture: capture ? { key: capture.key, teardownPrepare: capture.teardownPrepare ?? null, volumes: capture.volumeMountPaths } : null });

  // ---- thread 2, turn 4: a new thread, "pick up where I left off" ---------------------------------------------------
  const back = await story.turn("thread 2, turn 4 pick up where I left off", PROMPTS.back, 35, "new-thread");
  const railway2 = back.steps.filter(step => step.tool.startsWith("railway_"));
  // The resume, in the server's own clock: every call of this turn (when its answer was traced, how long it took, whether
  // it was an error), so the time from the start's return to the first tool answering can be read; and the client's
  // own lines of every start and save of this checkout, kept beside the report (who called /ready, and the steal, are in them).
  run.note("thread 2, turn 4: every call in the server's clock (answered at, tool, ms, error)", back.calls.map(call => `${new Date(call.at).toISOString().slice(11, 23)} ${call.tool.replace("railway_", "")} ${Math.round(call.ms)}ms${call.isError ? " ERROR" : ""}`));
  const upCall = back.calls.find(call => call.tool === "railway_up");
  const firstTool = back.calls.find(call => upCall && call.at > upCall.at && call.workspaceTool && !call.isError && !call.refused);
  const ready = back.calls.find(call => upCall && call.at > upCall.at && call.tool === "railway_status" && /\bREADY\b/.test(call.output));
  run.numbers.resume = { startCallMs: upCall ? Math.round(upCall.ms) : null, startToReadyStatusMs: upCall && ready ? ready.at - upCall.at : null, readyStatusToFirstWorkspaceToolMs: ready && firstTool ? firstTool.at - ready.at : null, firstWorkspaceTool: firstTool?.tool ?? null, measured: "the server's trace: each call's answer time; railway_up returns when the upCall is handed to a background job, so the READY status is the start's return" };
  try {
    const logs = join(story.project, ".railway", "local", "mcp");
    for (const name of readdirSync(logs).filter(name => /\.log$/.test(name))) for (const root of new Set([process.cwd(), process.env.STORY_MAIN ?? process.cwd()])) {
      mkdirSync(join(root, "test", "probe", "runs"), { recursive: true });
      copyFileSync(join(logs, name), join(root, "test", "probe", "runs", `s7-${name}`));
    }
  } catch {
    // The report still stands.
  }
  const ups2 = railway2.filter(step => step.tool === "railway_up");
  const how = resumedFrom(ups2);
  outcome.resumedFrom = how;
  run.check("thread 2: it came back to what was left, from the save or from the captured disk, and did not start from nothing", how === "save" || how === "capture", `${how}: ${ups2.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up"}; tools: ${railway2.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const told = dataTold(railway2.map(step => step.output));
  const migratedAgain = railway2.filter(step => step.tool === "railway_run" && /migrate/.test(JSON.stringify(step.input ?? "")));
  outcome.dataCameBack = told;
  outcome.migrationAppliedAgain = migratedAgain.length > 0;
  // By a save the data comes back, so nothing is applied again. By a capture the tools say the data is gone: the
  // thread may apply the migration again or leave it to the person; either is recorded, neither is a failure.
  if (told !== "gone") run.check("thread 2: it applied no migration again and rebuilt nothing by hand", migratedAgain.length === 0, migratedAgain.map(step => run.oneLine(String(step.input?.command ?? ""), 70)).join(" | ") || "no migration was run");
  else run.note("thread 2 was told the data is gone (a capture is the disk only)", migratedAgain.length ? `it applied the migration again: ${migratedAgain.map(step => run.oneLine(String(step.input?.command ?? ""), 70)).join(" | ")}` : "it applied no migration again");
  const second = story.record();
  if (!run.check("sandbox 2: a new sandbox is recorded for the checkout", Boolean(second?.id) && second!.id !== first!.id, `${second?.name ?? ""} ${second?.id?.slice(0, 8) ?? "none"} (the first was ${first!.id.slice(0, 8)})`)) return;
  const box2 = story.box(second);
  // A daemon that never answered on the resumed sandbox (run 1): what says why is copied out now, in one bounded exec,
  // before anything destroys the sandbox. Names, states and the tail of the daemon's log; no environment is printed.
  if (railway2.some(step => /daemon did not answer|waiting for the ready procedure/.test(step.output))) {
    const asked = await box2.sh(`cd /work 2>/dev/null; echo "== ps"; ps -eo pid,etimes,stat,args | grep -E "rlocal|workspace" | grep -v grep | cut -c1-200 | head -20; echo "== state files"; for f in $(find /work /opt/rlocal.state -maxdepth 5 \\( -name "daemon*.json" -o -name "alive.pid" -o -name "lock.json" \\) 2>/dev/null | head -12); do echo "-- $f ($(stat -c '%y' "$f" | cut -c1-19))"; head -c 600 "$f"; echo; done; echo "== daemon log"; for f in $(find /work /opt/rlocal.state -maxdepth 5 -name "*daemon*.log" 2>/dev/null | head -3); do echo "-- $f"; tail -40 "$f" | cut -c1-300; done; echo "== git"; git -C /work/launchpad status --short | head; git -C /work/launchpad stash list | head -5; git -C /work/launchpad log --oneline -3`, 60_000).catch(error => ({ status: 1, output: String(error) }));
    const file = join("test", "probe", "runs", "s7-daemon-silent.txt");
    for (const root of new Set([process.cwd(), process.env.STORY_MAIN ?? process.cwd()])) {
      mkdirSync(join(root, "test", "probe", "runs"), { recursive: true });
      writeFileSync(join(root, file), `sandbox ${second!.id}, asked ${new Date().toISOString()}, exit ${asked.status}\n${asked.output}\n`);
    }
    run.note("the daemon did not answer on the resumed sandbox: its state, copied out before the cleanup", `${file} (exec exit ${asked.status}, ${asked.output.length} characters)`);
  }
  const codeBack = await codeOf(box2);
  outcome.codeTreeAsLeft = sameCode(codeLeft, codeBack);
  run.check("sandbox 2: the code tree is as it was left: the same commit, the same uncommitted changes, byte for byte (a digest of the diff and of every untracked file)", sameCode(codeLeft, codeBack), `left: HEAD ${codeLeft?.head.slice(0, 8)} ${codeLeft?.digest} [${codeLeft?.status.join(", ")}]; back: HEAD ${codeBack?.head.slice(0, 8)} ${codeBack?.digest} [${codeBack?.status.join(", ")}]`);
  const dataBack = (await box2.sql(DATA_SQL)).last;
  const sumBack = (await box2.sql(CHECKSUM_SQL, 150_000)).last;
  if (told === "gone") {
    // The way back the thread took carries no data, and the tools said so. Then the story holds only if the person
    // was told too, and the data is what the tools said it is: a fresh fork (or that, with the migration applied again).
    const fresh = /^5000\|0\|0\|-$/.test(dataBack);
    run.check("thread 2 (capture, disk only): the tools said the data is gone, and the reply tells the person so (it does not claim the state is exactly as left)", /data|migration|database/i.test(back.reply) && /gone|fresh|lost|not (?:come|carried|kept|restored|saved)|again|re-?appl|re-?r[au]n|without/i.test(back.reply), run.oneLine(back.reply, 400));
    run.check("sandbox 2 (SQL): the data is what the thread was told it is: a fresh fork of production (or that with the migration applied again by the thread), not a half state", migratedAgain.length ? dataBack === MIGRATED : fresh, `left ${dataLeft}; back ${dataBack}; migration applied again: ${migratedAgain.length > 0}`);
    run.note("the data did NOT come back as left: the thread came back by a capture, which is the disk only", `left ${sumLeft}; back ${sumBack}`);
  } else {
    run.check("sandbox 2 (SQL): the data is as it was left: the migration's result is there without anyone applying it again (a fresh fork of production would not have it)", dataBack === MIGRATED && dataBack === dataLeft, `left ${dataLeft}; back ${dataBack}; the tools said of the data: ${told}`);
    run.check("sandbox 2 (SQL): every account is as it was left (count and checksum of id and handle over production's rows; the post count)", sumBack === sumLeft && sumLeft !== "", `left ${sumLeft}; back ${sumBack}`);
  }
  outcome.dataChecksum = sumBack;
  const runsAgain = renamesOn(second);
  if (told === "gone" && migratedAgain.length === 0) {
    // The code is back and running, on data that has no renames table: the route is served (not a 404), and it cannot list what is not there.
    const got = httpsGet(`https://${domainOf(second, "api")}/api/renames`);
    run.check("https: the uncommitted work runs again: the route added yesterday is served on the new sandbox's api address (its data is a fresh fork, so it has no renames to list)", got.status !== 404 && got.status !== 0, `GET /api/renames: HTTP ${got.status}, ${got.body.slice(0, 120).replace(/\s+/g, " ")}`);
  } else run.check("https: the uncommitted work runs again: the route added yesterday answers on the new sandbox's api address", runsAgain.ok, runsAgain.detail);
  const webDomain = domainOf(second, "web");
  run.check("thread 2: the reply says where to look (the new sandbox's own web address)", Boolean(webDomain) && back.reply.includes(webDomain), run.oneLine(back.reply, 300));
  run.numbers.resumeBringUpSeconds = bringUpSeconds(back.calls);
  run.note("bring-up, first day against the resume (the server's own clock, first start to the first READY status; under load)", `${run.numbers.coldBringUpSeconds ?? "?"}s cold, ${run.numbers.resumeBringUpSeconds ?? "?"}s to resume`);

  // ---- thread 2, turn 5: the person keeps working -----------------------------------------------------------------
  const home2 = { label: "the resumed sandbox", inPlace: (call: { place: string }) => call.place === second!.id.slice(0, 8) };
  await furtherChange(story, "thread 2, turn 5 health", PROMPTS.health, async () => {
    const got = httpsGet(`https://${domainOf(second, "api")}/health`);
    // What the database there holds decides the right answer: true on the data as left, false on a fresh fork nobody migrated.
    const index = (await box2.sql(DATA_SQL)).last.split("|")[2] === "1";
    return { ok: got.status === 200 && new RegExp(`"handles_unique"\\s*:\\s*${index}`).test(got.body), detail: `GET /health on the resumed sandbox's api: HTTP ${got.status}, ${got.body.slice(0, 160).replace(/\s+/g, " ")}; the database there ${index ? "has" : "does not have"} the unique index` };
  }, home2);

  // ---- thread 2, turn 6 ---------------------------------------------------------------------------------------------
  const last = await story.turn("thread 2, turn 6 verify", PROMPTS.verify, 15);
  const wiring = wiringAtGeneration(story.calls, last.calls[0]?.at ?? last.endedAt - last.seconds * 1000, call => call.place === second!.id.slice(0, 8));
  const passed = wiring.ok;
  run.check("transcript: its answer rests on a passing wiring check in the resumed sandbox, taken at the generation live when it answered (a second call in the last turn is not required)", passed, run.oneLine(`${wiring.case}: ${wiring.detail}`, 300));
  outcome.wiringCheck = wiring.case;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const ps = await box2.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(service => new RegExp(`-${service}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${service}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("sandbox 2: the api and the web are running there, healthy (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesHealthy = healthy;
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  story.standardChecks();
}
