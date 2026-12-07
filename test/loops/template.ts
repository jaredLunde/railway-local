// Loop S7, Template: "Start from where we left off".
//
// Two real T3 Code threads on the same checkout (a copy of launchpad/, its own git
// repository), a day apart in the story:
//
//   thread 1  The person is fixing the duplicate-handles problem. They ask for web and
//             the api running in a sandbox on production's data, with the pending handle
//             migration applied there, and for that to be saved so they can come back to it.
//   night     The sandbox goes away, as an idle sandbox does (the harness destroys it by id
//             through the API if the agent left it running). The checkout keeps its record
//             of a sandbox that no longer exists.
//   thread 2  A NEW thread, which knows nothing of the first: "pick up where I left off".
//
// Nothing tells the agent which tool to use, what a template is called or that one exists.
// Asserted from outside the model: the platform lists a template after thread 1 and it holds
// the data volume; thread 2's sandbox was created from that template (rlocal's own job log,
// the record, the platform's volume lineage), nothing was rebuilt, the migration's result is
// in its database (a fresh fork of production would not have it), and it was ready in a
// fraction of thread 1's bring-up.
//
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types test/loops/template.ts [--model <slug>] [--keep]
//
// Two threads (one more if a thread never touches a tool), billed to this machine's Claude
// Code login. Destroys, by id, only the sandboxes its threads created, and deletes only the
// templates that were not there before.
//
// Both threads sit on this machine (door B) and each sandbox is the workspace: the checkout is
// put in the first one once, when it is created, and the second one starts from the template's
// disk, code included. Neither thread is asked to change code, and nothing in the checkout on
// this machine changes. Holds one functional slot and the T3 thread lock for the run
// (test/harness/live.ts); the two sandboxes are never live at the same time.
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteTemplate, destroySandbox, listTemplates, liveSandboxes, readSandbox } from "../../src/raildev.ts";
import { execIn } from "../../src/sandbox.ts";
import { enterLive } from "../harness/live.ts";
import { REPO, calledRailway, cleanup, dirty, domainOf, feedOf, head, httpsGet, inputText, inside, newRun, recordOf, sleep, stage, startsOf } from "./lib.ts";
import { openSession } from "./lib.ts";
import type { FrameState, Session, Stage, Step } from "./lib.ts";

const room = await enterLive("test/loops/template.ts: loop S7 Template, two real T3 threads one after the other (three at most) and two sandboxes one after the other (the size the agent asks for; db forked from the fixture, then from the template), one template saved and deleted, no forks", { lock: "thread" });
const run = newRun("loop-template");
const PROMPT_1 =
  "I'm working on the duplicate handles problem (accounts whose handles differ only by case). Get web and the api running in a sandbox on production's data, and apply the pending migration unique-handles-fix-rename there so I can look at the result on the real accounts. Once that is in, save it so I can come back to exactly this state another day without redoing the build and the migration.";
const PROMPT_2 = "I'm back on the duplicate handles work from yesterday. Pick up where I left off: I want it running again so I can keep going. Tell me where to look.";
const MAX_THREADS = 3;
/**
 * --resume-only: thread 1's work is done by the harness through the CLI (the same bring-up, the same migration, the same
 * save), and only the second thread is a real one. For a run whose first thread has already been proven and billed.
 */
const RESUME_ONLY = process.argv.includes("--resume-only");
const STAGED_NAME = "unique-handles-fixed";
const MODEL_2 = process.argv.includes("--model2") ? process.argv[process.argv.indexOf("--model2") + 1] : undefined;
const MODEL_1 = run.model;

let staged: Stage | undefined;
let session: Session | undefined;
const created: string[] = [];
let templatesBefore: Set<string> | undefined;
// A template a thread of this run saved by name: new since the run began, and neither rlocal's automatic template for built
// images (auto-<slug>-…, shared by every run of the same code) nor the platform's capture of a sandbox being destroyed
// (teardown.<sandbox id>). Both kinds appear in this environment while a run is going, from other runs as well as this
// one, so this run neither counts them as its own nor deletes them. (Seen 2026-12-07: another run's teardown capture
// landed during thread 1; the old "anything new" rule counted it as a second save and then deleted it.)
const savedByAThread = (entry: { name: string }): boolean => !templatesBefore!.has(entry.name) && !entry.name.startsWith("auto-") && !entry.name.startsWith("teardown.");

/** The MCP server's trace: when the first railway_up of a thread was called, and when a railway_status first said ready after it. */
function bringUpSeconds(trace: any[], from: number): { upAt: number; readyAt: number; seconds: number | null } {
  const ups = trace.filter(entry => entry.tool === "railway_up" && !entry.isError && Date.parse(entry.at) >= from);
  const upAt = ups.length ? Date.parse(ups[0].at) - (ups[0].ms ?? 0) : 0;
  const ready = trace.find(entry => entry.tool === "railway_status" && entry.phase === "ready" && Date.parse(entry.at) >= upAt && upAt > 0);
  const readyAt = ready ? Date.parse(ready.at) : 0;
  return { upAt, readyAt, seconds: upAt && readyAt ? Math.round((readyAt - upAt) / 100) / 10 : null };
}

/** The newest `rlocal sandbox up` job log the MCP server wrote for the base sandbox. */
function jobLogs(project: string): Array<{ name: string; text: string }> {
  const dir = join(project, ".railway", "local", "mcp");
  try {
    return readdirSync(dir).filter(name => /^sandbox-up-base-.*\.log$/.test(name)).map(name => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  } catch {
    return [];
  }
}

async function main(): Promise<void> {
  staged = await stage(run, "loop-template");
  if (!staged) return;
  const { copy, facts } = staged;
  const project = copy.project;
  const base = head(project);
  templatesBefore = new Set((await listTemplates(facts.environmentId)).map(entry => entry.name));
  run.note("templates in the environment before the run", [...templatesBefore]);
  const environmentVolume = facts.volumes.find(entry => entry.service === "db")!.volumeInstanceId;
  const stateSql = `select (select count(*) from users) || '|' || coalesce((select count(*)::text from pg_tables where tablename = 'handle_renames'), '0') || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select handle from users where id = 4211)`;

  await room.quiet();
  session = await openSession(run, copy);
  if (!session) return;
  const stepLine = (step: Step) => `${step.tool} ${run.oneLine(inputText(step), 150)} → ${run.oneLine(step.output, 130)}`;

  let t0 = Date.now();
  let name = "";
  let stagedCold: number | null = null;
  let outcome = { settled: false, seconds: 0 };
  if (RESUME_ONLY) {
    // ---- thread 1's work, by the harness: the CLI an agent's tools run, no LLM ------------------------------------
    const rlocal = (args: string[], timeout = 20 * 60_000) => spawnSync(join(REPO, "bin", "rlocal"), args, { cwd: project, encoding: "utf8", timeout, env: Object.fromEntries(Object.entries({ ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "" }).filter(([key]) => key !== "FORCE_COLOR")) });
    const began = Date.now();
    const up = rlocal(["sandbox", "up", "--target", "raildev", "--railway-project", facts.projectId, "--railway-environment", facts.environmentId, "--volume", "db=fork", "--only", "web,api"]);
    stagedCold = Math.round((Date.now() - began) / 100) / 10;
    const made = recordOf(project);
    if (made?.id) created.push(made.id);
    if (!run.check("staged (no LLM): the slice is up in a sandbox on a fork of production's db, through the CLI", up.status === 0 && Boolean(made?.volumes?.db), `exit ${up.status}; ${stagedCold}s; ${run.oneLine((up.stdout + up.stderr).slice(-200))}`)) return;
    const migrated = await execIn(project, { id: made!.id, project: facts.projectId, environment: facts.environmentId, domains: made!.domains }, `c=$(docker ps --format '{{.Names}}' | grep -- '-api-1$' | head -1); docker exec "$c" bun run src/migrate.ts --pending unique-handles-fix-rename --json 2>&1 | tail -1`, { timeoutMs: 300_000 });
    const save = rlocal(["sandbox", "save", "--target", "raildev", STAGED_NAME]);
    name = STAGED_NAME;
    if (!run.check("staged (no LLM): the migration is applied there and the sandbox is saved as a template", /"ok":\s*true/.test(migrated.output) && save.status === 0, `${run.oneLine(migrated.output, 80)}; save exit ${save.status}: ${run.oneLine((save.stdout + save.stderr).split("\n").find(line => /template/.test(line)) ?? "", 160)}`)) return;
    // What a first thread leaves in the checkout: where this copy last ran, as the MCP server records it.
    mkdirSync(join(project, ".railway", "local", "mcp"), { recursive: true });
    writeFileSync(join(project, ".railway", "local", "mcp", "target-default.json"), `${JSON.stringify({ target: "sandbox", slice: { only: ["web", "api"] }, volumes: { db: "fork" } }, null, 2)}\n`);
    run.note("thread 1 in this run", "not a thread: staged by the harness through rlocal's CLI. The real first thread is in the earlier run (see the tracker); this run's thread is the second one");
  } else {
    // ---- thread 1: get it right, and save it ---------------------------------------------------------
    let readyShot = false;
    const during1 = async (frames: FrameState[]) => {
      const ready = frames.find(frame => frame.family === "up" && frame.mode === "ready");
      if (ready && !readyShot) {
        readyShot = true;
        await session!.shotOf("up", "loop-template-thread-bringup.png", frame => frame.mode === "ready");
      }
    };
    for (;;) {
      await room.quiet();
      t0 = Date.now();
      if (!session.startThread(PROMPT_1)) return;
      outcome = await session.settle("thread 1", 35, during1);
      if (calledRailway(session) || session.threads >= MAX_THREADS - 1) break;
      run.note(`thread ${session.threads} called no railway tool; one fresh thread`, session.replies().at(-1) ?? "");
    }
    run.timings.thread1Seconds = outcome.seconds;
    const thread1 = session.shown?.thread;
    run.check("thread 1: the turn completed", outcome.settled && thread1?.status === "completed", `status=${thread1?.status}; ${outcome.seconds}s; model=${thread1?.model}`);
    const steps1 = session.steps();
    console.log(`\n      thread 1: ${steps1.length} steps`);
    for (const step of steps1) console.log(`        ${stepLine(step)}`);
    run.observations.transcript1 = steps1.map(stepLine);
    run.observations["how each start began (the up's first lines, and the first status after it)"] = { thread1: startsOf(steps1) };
    run.observations.reply1 = run.redact(session.replies().at(-1) ?? "");
    const railway1 = steps1.filter(step => step.tool.startsWith("railway_"));
    const skillAt = steps1.findIndex(step => /ReadMcpResource/.test(step.tool) && inputText(step).includes("skill://railway/SKILL.md"));
    const firstRailway = steps1.findIndex(step => step.tool.startsWith("railway_"));
    run.check("thread 1: the agent read skill://railway/SKILL.md before its first railway tool call", skillAt !== -1 && (firstRailway === -1 || skillAt < firstRailway), `step ${skillAt}; first railway tool at step ${firstRailway}`);
    const ups1 = railway1.filter(step => step.tool === "railway_up");
    run.check("thread 1: it brought the slice up in a sandbox on a fork of production's db", ups1.length > 0 && ups1[0]!.input?.target === "sandbox" && ups1.some(step => step.input?.volumes?.db === "fork") && !ups1.some(step => step.input?.target === "local"), ups1.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
    // The migration may be run by the api's own runner (named), or its SQL put through the database's client in the db
    // service (the skill allows both; a Haiku thread did the second, 12-05 12:10). Either counts when the tool said that
    // run went through; what the sandbox then holds is asserted exactly, from outside, by the "sandbox 1" check below.
    const migrated = railway1.filter(step => step.tool === "railway_run" && (/unique-handles-fix-rename/.test(inputText(step)) || (/handle_renames/.test(inputText(step)) && /create table|update\s+users|create unique index/i.test(inputText(step)))));
    const applied = migrated.filter(step => /"ok":\s*true|exit 0/.test(step.output));
    run.check("thread 1: it applied the migration inside the sandbox (railway_run: the api's runner, or the migration's SQL through the db service), and the tool said it went through", applied.length > 0, migrated.map(step => `${run.oneLine(inputText(step), 120)} → ${run.oneLine(step.output, 140)}`).join(" ‖ ") || "no railway_run named the migration");
    const saves = railway1.filter(step => step.tool === "railway_save");
    const savedStep = saves.find(step => /saved as template "/.test(step.output));
    name = /saved as template "([^"]+)"/.exec(savedStep?.output ?? "")?.[1] ?? "";
    run.check("thread 1: it saved the sandbox as a template (railway_save), after the migration", Boolean(savedStep) && (applied.length === 0 || railway1.indexOf(savedStep!) > railway1.indexOf(applied[0]!)), savedStep ? `${JSON.stringify(savedStep.input)} → ${run.oneLine(savedStep.output, 200)}` : `${saves.length} railway_save call(s): ${saves.map(step => run.oneLine(step.output, 120)).join(" ‖ ")}`);
    const reply1 = session.replies().at(-1) ?? "";
    run.check("thread 1: the reply tells the person the template's name", name !== "" && reply1.includes(name), `template "${name}"; reply: ${run.oneLine(reply1, 260)}`);
    await session.shot("loop-template-thread-save.png", "bottom");

  }

  // From outside: the platform has it, and what the sandbox held when it was saved.
  const afterOne = await listTemplates(facts.environmentId);
  // What a thread saved by name. The bring-up's own automatic template (auto-<slug>-…, saved by rlocal for its built images, with no data) is not one the thread saved.
  const made = afterOne.filter(savedByAThread);
  run.note("automatic templates and teardown captures that appeared meanwhile (not the thread's; left alone)", afterOne.filter(entry => !templatesBefore!.has(entry.name) && !savedByAThread(entry)).map(entry => entry.name).join(", ") || "none");
  const template = made.find(entry => entry.name === name) ?? made[0];
  if (!run.check("platform: one new template saved by name is listed in the environment, holding the db volume", made.length === 1 && template?.volumeMountPaths.join() === "/data/db", made.map(entry => `${entry.name} [${entry.volumeMountPaths.join(",")}] saved ${entry.createdAt}`).join("; ") || "none")) return;
  const first = recordOf(project);
  if (first?.id) created.push(first.id);
  const trace1 = session.trace();
  const cold = RESUME_ONLY ? { upAt: 0, readyAt: 0, seconds: stagedCold } : bringUpSeconds(trace1, t0);
  run.timings.coldBringUpSeconds = cold.seconds ?? 0;
  const firstLog = jobLogs(project).find(log => /forked from the environment/.test(log.text))?.text ?? "";
  const stillLive = first?.id ? (await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first.id) : false;
  let stateOne = "(the agent had already deleted the sandbox)";
  if (first?.id && stillLive) stateOne = (await inside(project, first, facts).sql(stateSql)).last;
  // The code as it is left: the workspace's own repository in the sandbox, as one line (branch, commit, how many files, and a
  // digest of every tracked and untracked file's content). Read again in the sandbox thread 2 starts.
  const codeOf = async (saved: NonNullable<ReturnType<typeof recordOf>>): Promise<string> => {
    const ran = await inside(project, saved, facts).sh(`cd /work/launchpad* && echo "code $(git rev-parse --abbrev-ref HEAD) $(git rev-parse HEAD) $(git ls-files -co --exclude-standard | wc -l | tr -d ' ') files $(git ls-files -co --exclude-standard -z | xargs -0 sha256sum | sha256sum | cut -c1-16)"`, 120_000);
    return ran.output.split("\n").find(line => /^code \S+ [0-9a-f]{40} \d+ files [0-9a-f]{16}$/.test(line.trim()))?.trim() ?? "";
  };
  const codeOne = first?.id && stillLive ? await codeOf(first) : "";
  run.check("sandbox 1: when the thread ended it held the migration's result on production's rows (users | renames table | index | a renamed handle)", !stillLive || stateOne === `${facts.postgres.seed.users!.count}|1|1|little_willow_2`, stateOne);
  run.note("what the agent left running after thread 1", stillLive ? `sandbox ${first!.id.slice(0, 8)} still up` : "nothing: it stopped or deleted the sandbox");

  // ---- night: the sandbox goes away, as an idle one does --------------------------------------------
  if (first?.id && stillLive) {
    for (let round = 0; round < 10; round += 1) {
      await destroySandbox(first.id, facts.environmentId).catch(() => {});
      await sleep(6000);
      if (!(await liveSandboxes(facts.environmentId).catch(() => [{ id: first.id }])).some(sandbox => sandbox.id === first.id)) break;
    }
  }
  const goneNow = first?.id ? !(await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first.id) : true;
  run.check("night: the first sandbox no longer exists (destroyed by id through the API, as its idle timeout would), the template does", goneNow && (await listTemplates(facts.environmentId)).some(entry => entry.name === template!.name), `sandbox ${first?.id?.slice(0, 8) ?? "none"} gone: ${goneNow}; the checkout still records ${recordOf(project)?.id?.slice(0, 8) ?? "no sandbox"}`);

  // ---- thread 2: a new thread, "pick up where I left off" --------------------------------------------
  const stepsBefore = session.trace().length;
  const t2 = Date.now();
  let resumeShot = false;
  const frames2: string[] = [];
  let readyFrame: FrameState | undefined;
  const during2 = async (frames: FrameState[]) => {
    for (const frame of frames.filter(candidate => candidate.family === "up")) {
      const key = `${Math.round((Date.now() - t2) / 1000)}s ${frame.mode}${frame.sandbox ? ` (sandbox ${frame.sandbox.state} ${frame.sandbox.id.slice(0, 8)})` : ""}`;
      if (frames2.at(-1)?.replace(/^\d+s /, "") !== key.replace(/^\d+s /, "")) frames2.push(key);
      if (frame.mode === "ready") readyFrame = frame;
    }
    if (readyFrame && !resumeShot) {
      resumeShot = true;
      await session!.shotOf("up", "loop-template-thread-resume.png", frame => frame.mode === "ready");
    }
  };
  // --model2 <slug>: the second thread runs on another model than the first (the report's `models` says which).
  if (MODEL_2) run.model = MODEL_2;
  await room.quiet();
  if (!session.startThread(PROMPT_2)) return;
  outcome = await session.settle("thread 2", 25, during2);
  run.model = MODEL_1;
  run.timings.thread2Seconds = outcome.seconds;
  const thread2 = session.shown?.thread;
  run.check("thread 2 (a new thread): the turn completed", outcome.settled && thread2?.status === "completed", `status=${thread2?.status}; ${outcome.seconds}s; model=${thread2?.model}`);
  const steps2 = session.steps();
  console.log(`\n      thread 2: ${steps2.length} steps`);
  for (const step of steps2) console.log(`        ${stepLine(step)}`);
  run.observations.transcript2 = steps2.map(stepLine);
  run.observations["how each start began (the up's first lines, and the first status after it)"] = { ...((run.observations["how each start began (the up's first lines, and the first status after it)"] as Record<string, unknown> | undefined) ?? {}), thread2: startsOf(steps2) };
  run.observations.reply2 = run.redact(session.replies().at(-1) ?? "");
  run.note("frames while thread 2 ran", frames2);
  const railway2 = steps2.filter(step => step.tool.startsWith("railway_"));
  const ups2 = railway2.filter(step => step.tool === "railway_up");
  // The purpose: before it started anything, a railway tool's own result gave the new thread the saved template's name
  // (it knows nothing of thread 1, so the name can come from nowhere else). The words around the name are the
  // product's to choose and have changed (once "Saved templates in this environment", now "YOUR WORK WAS SAVED as …"
  // and "this checkout's own save …", mcp/remote.ts and mcp/server.ts passedBySaves), so the check reads the name, not a heading.
  const told = railway2.find(step => step.tool !== "railway_up" && step.output.includes(template!.name));
  run.check("thread 2: a tool result told the agent a saved template exists, by name, before it started anything", Boolean(told) && (ups2.length === 0 || railway2.indexOf(told!) < railway2.indexOf(ups2[0]!)), told ? `${told.tool}: ${run.oneLine(told.output.slice(Math.max(0, told.output.indexOf(template!.name) - 160), told.output.indexOf(template!.name) + template!.name.length + 120), 320)}; its first words: ${run.oneLine(told.output, 140)}` : `tools called: ${railway2.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const fromTemplate = ups2.find(step => step.input?.template === template!.name);
  run.check("thread 2: it started from the template: railway_up with the template's name, and no volumes", Boolean(fromTemplate) && !fromTemplate!.input?.volumes && !ups2.some(step => step.input?.volumes), ups2.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  run.check("thread 2: it rebuilt nothing by hand and applied no migration again", !railway2.some(step => step.tool === "railway_run" && /migrate/.test(inputText(step))), railway2.map(step => step.tool.replace("railway_", "")).join(" > "));
  const reply2 = session.replies().at(-1) ?? "";
  const second = recordOf(project);
  if (second?.id && !created.includes(second.id)) created.push(second.id);
  run.check("thread 2: the reply says where to look (the sandbox's own web address)", Boolean(domainOf(second, "web")) && reply2.includes(domainOf(second, "web")), run.oneLine(reply2, 300));

  // ---- from outside: the second sandbox really is the template ---------------------------------------
  if (!run.check("sandbox 2: a new sandbox is recorded for the checkout, started from the template", Boolean(second?.id) && second!.id !== first?.id && second!.template === template!.name, `${second?.id?.slice(0, 8)} (first was ${first?.id?.slice(0, 8)}); template ${second?.template ?? "none"}; ${second?.size?.cpu} vCPU`)) return;
  const secondLog = jobLogs(project).find(log => log.text.includes(`sandbox ${second!.id}`))?.text ?? "";
  const builtNothing = run.check("sandbox 2: rlocal's own job log says it started from the template on its own fork of the template's data, and that nothing was rebuilt", new RegExp(`started from template ${template!.name} `).test(secondLog) && /volume db forked from the template's copy of the data/.test(secondLog) && /api\s+railpack.*no change, not rebuilt/.test(secondLog) && /web\s+railpack.*no change, not rebuilt/.test(secondLog) && !/built in \d/.test(secondLog), run.oneLine(secondLog.split("\n").filter(line => /template|railpack|Ready in|synced/.test(line)).join(" ‖ "), 420));
  const platform = await readSandbox(second!.id, facts.environmentId);
  run.check("sandbox 2: the platform mounts a volume fork whose source is not production's volume (it is the template's copy)", platform?.volumes.length === 1 && platform.volumes[0]!.mountPath === "/data/db" && platform.volumes[0]!.sourceVolumeInstanceId !== environmentVolume, `fork ${platform?.volumes[0]?.volumeInstanceId.slice(0, 8)} ← ${platform?.volumes[0]?.sourceVolumeInstanceId.slice(0, 8)}; production's ${environmentVolume.slice(0, 8)}`);
  const stateTwo = (await inside(project, second!, facts).sql(stateSql)).last;
  const dataAsLeft = run.check("sandbox 2: its database holds the migration's result without anyone applying it again (a fresh fork of production would not)", stateTwo === `${facts.postgres.seed.users!.count}|1|1|little_willow_2`, stateTwo);
  const health = httpsGet(`https://${domainOf(second, "api")}/health`);
  const page = httpsGet(`https://${domainOf(second, "web")}/u/little_willow_2`);
  run.check("sandbox 2: the api and the web answer over HTTPS, and the web shows a renamed account", health.status === 200 && page.status === 200 && page.body.includes("@little_willow_2"), `api /health ${health.status}; web /u/little_willow_2 ${page.status}`);
  const codeTwo = await codeOf(second!);
  const codeAsLeft = run.check("sandbox 2: the code is resumed as it was left: its repository in the new sandbox has the branch, the commit and every file's content (tracked and untracked) that sandbox 1's had when thread 1 ended", codeOne !== "" && codeTwo === codeOne, `left: ${codeOne || "not read (sandbox 1 was already gone when thread 1 ended)"}; resumed: ${codeTwo || "not read"}`);
  const feed = await feedOf(second);
  run.check("sandbox 2: its state feed says ready", feed?.overall === "ready", `overall ${feed?.overall}`);

  // ---- was it fast -------------------------------------------------------------------------------------
  const warm = bringUpSeconds(session.trace().slice(stepsBefore), t2);
  run.timings.fromTemplateBringUpSeconds = warm.seconds ?? 0;
  const inner = (text: string) => ({ sandbox: /running in \S+ after ([^,]+),/.exec(text)?.[1] ?? "?", ready: /^Ready in (\S+)/m.exec(text)?.[1] ?? "?" });
  run.numbers = {
    coldBringUpSeconds: cold.seconds,
    fromTemplateBringUpSeconds: warm.seconds,
    ratio: cold.seconds && warm.seconds ? Math.round((cold.seconds / warm.seconds) * 10) / 10 : null,
    coldJob: inner(firstLog),
    fromTemplateJob: inner(secondLog),
    askToReadySecondsThread2: warm.readyAt ? Math.round((warm.readyAt - t2) / 100) / 10 : null,
    thread1Seconds: run.timings.thread1Seconds,
    thread2Seconds: run.timings.thread2Seconds,
    measured: "bring-up seconds are from the MCP server's own trace: the first railway_up of the thread to the first railway_status that said ready; the job lines are rlocal's own (sandbox create-to-running, and `Ready in` inside the sandbox)",
  };
  run.note("numbers", run.numbers);
  // What a named save is worth is the work and the data resumed as left, not seconds: the first bring-up itself starts
  // from an automatic template of built images now, so both starts are warm and "less than half the first one's
  // time" (the bound while a first start built from nothing) no longer describes anything. The bound that remains is
  // that resuming costs no more than starting: within 20 % of the first bring-up. Both figures stay in the detail and
  // in numbers. (Coordinator's ruling, 2026-12-07.)
  run.check("time: a start from the named template builds nothing, resumes the code and the data as they were left, and is no slower than the first bring-up (within 20 %)", Boolean(builtNothing && dataAsLeft && codeAsLeft && cold.seconds && warm.seconds && warm.seconds <= cold.seconds * 1.2), `built nothing: ${builtNothing}; data as left: ${dataAsLeft}; code as left: ${codeAsLeft}; first bring-up ${cold.seconds}s (sandbox ${inner(firstLog).sandbox}, up ${inner(firstLog).ready}); from the template ${warm.seconds}s (sandbox ${inner(secondLog).sandbox}, up ${inner(secondLog).ready})`);

  // ---- the frame the person saw --------------------------------------------------------------------------
  const frame = (await session.bringInto("up", candidate => candidate.mode === "ready")) ?? readyFrame;
  run.check("frame: the bring-up view in thread 2 reached Ready for the new sandbox and says it was started from the template", Boolean(frame && frame.mode === "ready" && frame.sandbox?.id === second!.id && new RegExp(`Started from template ${template!.name}`).test(frame.sandbox.text)), frame ? `"${frame.barState}"; ${run.oneLine(frame.sandbox?.text ?? "", 240)}` : "no ready frame");
  await session.shotOf("up", "loop-template-thread-resume.png", candidate => candidate.mode === "ready");
  await session.shot("loop-template-thread-resume-reply.png", "bottom");
  const nativeWrites = [...(RESUME_ONLY ? [] : (run.observations.transcript1 as string[] | undefined) ?? []), ...steps2.map(stepLine)].filter(line => /^(Edit|Write|MultiEdit|NotebookEdit|apply_patch|file_change) /i.test(line));
  run.check("this machine: neither thread changed a file in the checkout (git status clean, HEAD where it was), and neither transcript has a write by the host's own file tools", dirty(project).length === 0 && head(project) === base && nativeWrites.length === 0, `${dirty(project).join(", ") || "clean"}; HEAD ${head(project) === base ? "unmoved" : "MOVED"}; ${nativeWrites.length} native write call(s)${nativeWrites.length ? `: ${nativeWrites.map(line => run.oneLine(line, 90)).join(" | ")}` : ""}`);
  run.observations.prompts = [PROMPT_1, PROMPT_2];
  if (session.consoleErrors().length > 0) run.note("T3 page console errors", run.oneLine(session.consoleErrors().join(" | "), 300));
}

let crashed: string | undefined;
// Told to stop (SIGINT, SIGTERM): the sandboxes the threads created are destroyed, and the templates they saved deleted, before the process leaves.
room.onStop = async () => {
  if (staged && templatesBefore && !run.keep) for (const entry of (await listTemplates(staged.facts.environmentId).catch(() => [])).filter(savedByAThread)) await deleteTemplate(staged.facts.environmentId, entry.name).catch(() => {});
  await cleanup(run, staged, session, created);
};
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
  run.check("run reached the end", false, run.oneLine(crashed, 400));
} finally {
  if (staged && templatesBefore && !run.keep) {
    const now = await listTemplates(staged.facts.environmentId).catch(() => []);
    for (const entry of now.filter(savedByAThread)) await deleteTemplate(staged.facts.environmentId, entry.name).catch(() => {});
    const left = await listTemplates(staged.facts.environmentId).catch(() => undefined);
    run.check("cleanup: every template the threads saved is deleted", left !== undefined && !left.some(savedByAThread), left ? `${now.filter(savedByAThread).map(entry => entry.name).join(", ") || "none"} deleted by name; ${left.length} others left alone` : "could not list");
  }
  await cleanup(run, staged, session, created);
  room.release();
}
run.finish({ loop: "S7 Template", door: "B", workspace: "sandbox", models: { thread1: RESUME_ONLY ? "none (staged)" : MODEL_1, thread2: MODEL_2 ?? MODEL_1 }, threads: session?.threads ?? 0, turns: session?.turns ?? 0, prompts: RESUME_ONLY ? [PROMPT_2] : [PROMPT_1, PROMPT_2], ...(RESUME_ONLY ? { firstThread: "staged by the harness through the CLI in this run; the real first thread (it brought the slice up, applied the migration and called railway_save) is test/reports/loop-template-run1.json, whose second thread called no tool" } : {}) }, crashed);
