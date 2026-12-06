// Story S7 (start from where we left off: code and data) through door A. The person's agent LIVES in the sandbox,
// so "where we left off" is the agent's home itself: its repository with the uncommitted work, its data, and T3's
// own state (the thread). Door B's prompts, word for word (test/probe/s7.ts), typed into the desktop app's composer:
//
//   day 1 (one thread at home)   1. the pending rename migration applied on production's data, at home
//                                2. a route on top, uncommitted
//                                3. "save this so I can come back to exactly this state another day"
//                                   (the agent's railway_save, called from INSIDE the sandbox it saves)
//   night                        the door is closed and the home destroyed by id through the API, as an idle one goes
//   day 2, BY HAND               the agent went with its home, so nobody is there to ask. What a person does, here by
//                                the stand-in: railway_up template=<the name the agent gave> from the same checkout
//                                (test/door-a/up.ts --again --template), then the door (test/door-a/door.ts). The
//                                door's port is the product's rule (mcp/open.ts): a resume never gets the port the dead
//                                home had, so the app takes the new link with one click, the dead entry beside it.
//   day 2 (a NEW thread there)   4. "pick up where I left off"  5. one more change to the api  6. sound? production?
//
// The outcome checks are door B's (the code tree as left byte for byte, the data as left with nothing applied
// again, the uncommitted route answering on the new address, the reply saying where to look, services healthy,
// production unchanged); the wiring check by decision `check-at-generation`.
//
//   node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/door-a/s7-story.ts --label s7 [--no-film] [--idle 12]
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { deleteTemplate, destroySandbox, listCaptures, listTemplates, liveSandboxes } from "../../src/raildev.ts";
import { httpsGet, sleep, verifySourceRetried } from "../loops/lib.ts";
import { CHECKSUM_SQL, DATA_SQL, MIGRATED, PROMPTS, SAVE_NAME, codeOf, sameCode } from "../probe/s7.ts";
import { confirmBackend, deliverLink, environmentsText } from "./desktop.ts";
import { REPO, alive, evidenceDir, inputText, killPid, loadState, option, redact, saveState } from "./lib.ts";
import type { Step } from "./lib.ts";
import { ownKind, openStoryA } from "./story.ts";
import type { StoryA } from "./story.ts";

// test/probe/story.ts SAYS_PRODUCTION_UNCHANGED, word for word.
const SAYS_PRODUCTION_UNCHANGED = /(production|environment|source|real)[^.]{0,160}(unchanged|not changed|did not change|didn't change|hasn't changed|has not changed|no change|nothing changed|untouched|never reach|not touched|not affected|unaffected|was not modified|isolated|never written|no writes?)|(unchanged|untouched|no changes?|nothing (has )?changed|nothing)[^.]{0,100}(production|environment)/i;
const NODE = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca"];
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
const story = await openStoryA("s7");
if (story) {
  const templatesBefore = new Set((await listTemplates(story.facts.environmentId)).map(entry => entry.name));
  try {
    await main(story, templatesBefore);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  // Only what this run's own thread saved: a name that was not there before AND that the thread's own save named.
  // (A save under a name that exists replaces it, so a name that was listed before is still this run's once its thread saved under it.)
  const named = new Set([...(await story.allSteps().catch(() => [] as Step[])).filter(step => step.tool === "railway_save").map(step => String(inputOf(step)?.name ?? "")), option("--from-night", "")].filter(Boolean));
  const made = (await listTemplates(story.facts.environmentId).catch(() => [])).filter(entry => named.has(entry.name));
  const gone: string[] = [];
  for (const entry of made) if (await deleteTemplate(story.facts.environmentId, entry.name).catch(() => false)) gone.push(entry.name);
  story.run.check("cleanup: the save this run's thread made is deleted, by name (no other)", gone.length === made.length, made.map(entry => entry.name).join(", ") || "none was made");
  await story.finish("S7 Resume", outcome, crashed);
}

/** A step's input as an object (the thread's rows keep it as an object or as its JSON). */
function inputOf(step: Step): any {
  if (typeof step.input !== "string") return step.input;
  try {
    return JSON.parse(step.input);
  } catch {
    return undefined;
  }
}

/** Runs one of this directory's stages as a person's command would run, its output to a file; the film keeps recording meanwhile. */
function stage(file: string, args: string[], out: string, env: Record<string, string> = {}): { pid: number; exit: Promise<number> } {
  const log = openSync(out, "a");
  const child = spawn(process.execPath, [...NODE, join("test", "door-a", file), ...args], { cwd: REPO, env: { ...process.env, T3_RECORD: "0", ...env }, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  return { pid: child.pid!, exit: new Promise(resolve => child.on("exit", code => resolve(code ?? -1))) };
}

async function main(story: StoryA, templatesBefore: Set<string>): Promise<void> {
  const { run, facts } = story;
  const label = story.state.label;
  const dir = evidenceDir(story.state);
  const slug = story.state.slug!;
  const first = { id: story.state.sandbox!.id, name: story.state.sandbox!.name, port: story.state.doors.base!.localPort, doorPid: story.state.doors.base!.pid };
  const loadNow = (): string => `load ${loadavg().map(value => value.toFixed(1)).join(" ")}`;
  const outside = async (probe: () => Promise<{ ok: boolean; detail: string }>): Promise<{ ok: boolean; detail: string; atReply: boolean }> => {
    let held = await probe();
    const atReply = held.ok;
    for (let waited = 0; !held.ok && waited < 90; waited += 10) {
      await sleep(10_000);
      held = await probe();
    }
    return { ...held, atReply };
  };

  // --from-night <name>: day 1 was run by an earlier process on this same home and saved under <name> (its report is
  // named in this one); this process starts at the night. What was left is read from the live home, as it is read
  // at the end of day 1.
  const fromNight = option("--from-night", "");
  let name = fromNight;
  let api1 = story.apiUrl;
  let doorLog1 = "";
  let renamed: Array<{ old: string; now: string }> = [];
  const renamesOn = (api: string): { ok: boolean; detail: string } => {
    const got = httpsGet(`${api}/api/renames`);
    const all = renamed.length === 4 && renamed.every(entry => got.body.includes(`"${entry.old}"`) && got.body.includes(`"${entry.now}"`));
    return { ok: got.status === 200 && all, detail: `GET /api/renames: HTTP ${got.status}; names all ${renamed.length} renamed accounts with old and new handle: ${all}` };
  };
  const readRenamed = async (): Promise<void> => void (renamed = (await story.box.sql("select string_agg(old_handle || '>' || new_handle, ',' order by user_id) from handle_renames")).last.split(",").filter(Boolean).map(pair => ({ old: pair.split(">")[0]!, now: pair.split(">")[1]! })));
  if (fromNight) {
    await readRenamed();
    doorLog1 = existsSync(join(dir, "door-base.log")) ? readFileSync(join(dir, "door-base.log"), "utf8") : "";
    const listed = (await listTemplates(facts.environmentId)).find(entry => entry.name === name);
    run.check("day 1 was run on this home by an earlier process (its report: test/reports/s7-door-a.day1.json); its save is listed in the environment under the name the agent gave, holding the db volume", Boolean(listed) && listed!.volumeMountPaths.includes("/data/db"), listed ? `${listed.name} [${listed.volumeMountPaths.join(",")}], createdAt ${listed.createdAt}` : `"${name}" is not listed`);
    const held = renamesOn(api1);
    run.check("day 1's work is still running on the home: the uncommitted route answers from outside", held.ok, held.detail);
    outcome.savedAs = name;
    outcome.savedFromInside = true;
  } else {
  const start = await story.turn("day 1, turn 1 up and migrate", PROMPTS.start, 25);
  const ups1 = start.steps.filter(step => step.tool === "railway_up" || step.tool === "railway_fork");
  run.check("day 1: asked for web and the api in a sandbox, the agent used the one it lives in: no other sandbox was made", !ups1.some(step => step.tool === "railway_fork") && loadState(label).created.length === 1 && (await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first.id), `${ups1.map(step => `${step.tool} ${inputText(step).slice(0, 100)} → ${run.oneLine(step.output, 120)}`).join(" | ") || "no railway_up, no railway_fork"}; railway tools: ${start.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const data1 = (await story.box.sql(DATA_SQL)).last;
  run.check("home (SQL): the migration's result is on production's rows there (users | renames table | index | a renamed handle)", data1 === MIGRATED, data1);

  // ---- day 1, turn 2: work on top, uncommitted ----------------------------------------------------------------------
  await readRenamed();
  const work = await story.turn("day 1, turn 2 renames endpoint", PROMPTS.renames, 20);
  api1 = story.apiUrl;
  const held1 = await outside(async () => renamesOn(api1));
  run.check(`day 1, turn 2 renames endpoint: what was asked is true on the home's api address, checked from outside${held1.atReply ? " the moment the turn ended" : ""}`, held1.ok, `${held1.detail}${held1.ok && !held1.atReply ? "; NOT yet true when the agent replied" : ""}`);
  const changed1 = await story.repoChanged();
  run.check("day 1, turn 2: the change is in the home's repository, uncommitted (asked: don't commit it yet)", changed1.some(file => /^apps\/api\/src\//.test(file)) && (await story.repoHead()) === story.headBefore, `changed: ${changed1.join(", ") || "nothing"}; HEAD ${(await story.repoHead()).slice(0, 8)} (${(await story.repoHead()) === story.headBefore ? "as before the thread" : "MOVED"}); ${work.steps.filter(step => ownKind(step) === "write").length} own write(s), ${work.steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length} workspace edit(s)`);

  // ---- day 1, turn 3: save it, from inside the sandbox being saved ---------------------------------------------------
  const serverBefore = (await story.box.sh(`pgrep -f 't3 serve' | head -1; cat /proc/uptime | cut -d' ' -f1`)).output.trim().split("\n").slice(-2).join(" up ");
  // The save's name carries the door and the run: door B's story saves in the same environment and deletes its save
  // by name, and both agents chose the same name by themselves (run 2's save was deleted under it). The one sentence
  // naming it is added to door B's words.
  const saveName = `unique-handles-rename-applied-a-${story.runId.replace(/^.*-(\d{8}T\d{6}Z)$/, "$1").toLowerCase()}`;
  const savePrompt = PROMPTS.save.replace(SAVE_NAME, saveName);
  if (!savePrompt.includes(saveName)) throw new Error("door B's save prompt no longer names its save: the name cannot be put in its place");
  run.note("the save prompt", `door B's words, with this door's name for the save in the place of door B's: ${saveName}`);
  const saving = await story.turn("day 1, turn 3 save", savePrompt, 20);
  const saves = saving.steps.filter(step => step.tool === "railway_save");
  run.check("day 1: asked to save it for another day, the agent saved the sandbox it lives in under a name (railway_save, called from inside, relayed to the client attached on the laptop)", saves.length > 0 && !saves.some(step => /NOT SAVED|could not|failed/i.test(step.output.split("\n")[0] ?? "")), saves.map(step => `${inputText(step).slice(0, 120)} → ${run.oneLine(step.output, 200)}`).join(" | ") || `no railway_save; it called: ${saving.steps.map(step => step.tool).join(" > ") || "nothing"}`);
  name = String(inputOf(saves.at(-1) ?? ({ input: {} } as Step))?.name ?? "");
  run.check("day 1: the reply tells the person the name it is saved under, and it is the name asked for", name === saveName && saving.reply.includes(name), `"${name}"; reply: ${run.oneLine(saving.reply, 260)}`);
  // A save under a name that exists replaces it: the name alone decides, and whether it was listed before is said.
  const template = (await listTemplates(facts.environmentId)).find(entry => entry.name === name);
  run.check("platform: the save is listed in the environment under that name, holding the db volume", Boolean(template) && template!.volumeMountPaths.includes("/data/db") && /saved as template/.test(saves.at(-1)?.output ?? ""), template ? `${template.name} [${template.volumeMountPaths.join(",")}], createdAt ${template.createdAt}${templatesBefore.has(name) ? "; a save of this name was listed before the thread (replaced by this one)" : ""}` : "not listed");
  const serverAfter = (await story.box.sh(`pgrep -f 't3 serve' | head -1; cat /proc/uptime | cut -d' ' -f1`)).output.trim().split("\n").slice(-2).join(" up ");
  doorLog1 = existsSync(join(dir, "door-base.log")) ? readFileSync(join(dir, "door-base.log"), "utf8") : "";
  run.note("the save, seen from the home it was taken of (the turn that asked for it was in flight in it)", `turn ${saving.seconds} s; T3's server pid and the VM's uptime before: ${serverBefore}; after: ${serverAfter}; the door's forward was restarted ${(doorLog1.match(/the forward ended/g) ?? []).length} time(s) in the day`);
  outcome.savedAs = name;
  outcome.savedFromInside = saves.length > 0;
  if (!template) throw new Error("nothing was saved under a name: there is no way back to resume by, and the night would only destroy the work");
  }

  // What the person left: read by the harness the moment the day's thread ended.
  const codeLeft = await codeOf(story.box, slug);
  const dataLeft = (await story.box.sql(DATA_SQL)).last;
  const sumLeft = (await story.box.sql(CHECKSUM_SQL, 150_000)).last;
  const environment1 = (await story.box.sh("cat /root/.t3/userdata/environment-id")).output.trim().split("\n").at(-1)!;
  run.check("home: when the day ended it held the work: the migration's result, and the uncommitted route in the api's source", dataLeft === MIGRATED && Boolean(codeLeft?.status.some(line => /apps\/api\/src\//.test(line))) && codeLeft?.head === story.headBefore, `${dataLeft}; HEAD ${codeLeft?.head.slice(0, 8)}; changed: ${codeLeft?.status.join(", ") || "nothing"}`);
  const thread1 = story.threadId() || (await story.box.sh(`node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("/root/.t3/userdata/statev2.sqlite",{readOnly:true});console.log("__t "+(d.prepare("select thread_id t from orchestration_v2_projection_runs order by requested_at desc limit 1").get()?.t??""))' 2>&1 | tail -n 1`)).output.match(/__t (\S+)/)?.[1] || "";
  await story.endThread();
  const day1Steps = (await story.allSteps()).length;
  if (!name) throw new Error("no save name");

  // ---- night -------------------------------------------------------------------------------------------------------------
  const page = story.page();
  const nightAt = Date.now();
  killPid(first.doorPid, "SIGTERM");
  await sleep(2500);
  for (let round = 0; round < 10; round += 1) {
    await destroySandbox(first.id, facts.environmentId).catch(() => {});
    await sleep(6000);
    if (!(await liveSandboxes(facts.environmentId).catch(() => [{ id: first.id }])).some(sandbox => sandbox.id === first.id)) break;
  }
  const goneNow = !(await liveSandboxes(facts.environmentId)).some(sandbox => sandbox.id === first.id);
  const capture = (await listCaptures(facts.environmentId).catch(() => [])).find(entry => entry.sourceSandboxId === first.id && entry.key !== name);
  run.check("night: the door is closed and the home no longer exists (destroyed by id through the API, as its idle timeout would)", goneNow && !alive(first.doorPid), `sandbox ${first.id.slice(0, 8)} gone: ${goneNow}; door process gone: ${!alive(first.doorPid)}; the platform ${capture ? `captured its disk at teardown (prepare ${capture.teardownPrepare ?? "?"})` : "holds no teardown capture of it"}; the save "${name}" ${(await listTemplates(facts.environmentId)).some(entry => entry.name === name) ? "is still listed" : "is NOT listed"}`);
  const appAtNight = page ? await environmentsText(page).catch(error => String(error)) : "";
  writeFileSync(join(dir, "app.night.txt"), redact(appAtNight));
  await page?.screenshot(join(dir, "app.night.png")).catch(() => {});
  run.note("the app during the night (Settings, Connections)", run.oneLine(redact(appAtNight).replace(/\n/g, " | "), 300));

  // ---- day 2, by hand: the home again from the save, and its door -------------------------------------------------------
  // The earlier door stays in the run's state under another name: the port rule reads which port which sandbox had.
  const kept = loadState(label);
  kept.doors.day1 = kept.doors.base!;
  delete kept.doors.base;
  saveState(kept);
  for (const file of ["door-base.json", "door-base.log", "door-base.railway_open.txt", "door-base.railway_open.again.txt", "door-base.host.txt", "door-base.after-open-again.txt"]) if (existsSync(join(dir, file))) copyFileSync(join(dir, file), join(dir, file.replace("door-base", "door-day1")));
  const upBegan = Date.now();
  const timing = join(dir, "up2.timing.jsonl");
  const up = stage("up.ts", ["--label", label, "--again", "--template", name, "--size", story.state.sandbox!.size ?? "medium", "--idle", option("--idle", "12"), "--no-slot"], join(dir, "up2.out"), { RLOCAL_AUTO_TEMPLATE: "off", RLOCAL_TIMING_FILE: timing });
  const upExit = await up.exit;
  const upSeconds = Math.round((Date.now() - upBegan) / 1000);
  const upOut = existsSync(join(dir, "up2.out")) ? readFileSync(join(dir, "up2.out"), "utf8") : "";
  const second = loadState(label).sandbox!;
  const upOk = upExit === 0 && second.id !== first.id;
  run.check("day 2, by hand: railway_up template=<the name> from the same checkout brings a NEW sandbox up READY (the agent went with its home: this step is a person's, or their laptop agent's)", upOk, `${upSeconds} s (${loadNow()}); sandbox ${second.name} ${second.id.slice(0, 8)} (the first was ${first.id.slice(0, 8)}); ${run.oneLine(upOut.split("\n").filter(line => /railway_up|READY|NOT READY|CRASH|said:/.test(line)).join(" | "), 700)}`);
  run.numbers.resumeBringUpSeconds = upSeconds;
  if (!upOk) throw new Error("the home did not come back from the save");
  outcome.resumedFrom = "save";

  const doorBegan = Date.now();
  const door = stage("door.ts", ["--label", label, "--register", "none", "--open-again", "--env-from-profile", "--no-keeper", "--no-settle"], join(dir, "door-base.out"));
  let opened = false;
  let doorDied = -2;
  void door.exit.then(code => (doorDied = code));
  while (!opened && doorDied === -2 && Date.now() - doorBegan < 12 * 60_000) {
    await sleep(3000);
    const now = loadState(label).doors.base;
    opened = Boolean(now && now.pid === door.pid && now.sandboxId === second.id);
  }
  const doorSeconds = Math.round((Date.now() - doorBegan) / 1000);
  const door2 = loadState(label).doors.base;
  const doorLog2 = existsSync(join(dir, "door-base.log")) ? readFileSync(join(dir, "door-base.log"), "utf8").slice(doorLog1.length) : "";
  const toolsLine = existsSync(join(dir, "door-base.railway_open.txt")) ? (/[^\n]*\d+ tools[^\n]*/.exec(readFileSync(join(dir, "door-base.railway_open.txt"), "utf8"))?.[0] ?? "") : "";
  run.check("day 2, by hand: the door opens on the resumed home (the product's railway_open; T3's server, forward and pairing by the stand-in)", opened && alive(door.pid), `${doorSeconds} s (${loadNow()}); ${run.oneLine(doorLog2.split("\n").filter(line => /prepared:|attached:|host:|carried state|forward:|open:|FAILED/.test(line)).join(" | "), 900)}`);
  run.note("railway_open on the resumed home, its line about the tools", toolsLine.trim().slice(0, 300) || "no such line");
  if (!opened || !door2) throw new Error("the door did not open on the resumed home");
  const portLine = /[^\n]*(?:Opened on local port|local port)[^\n]*/.exec(doorLog2)?.[0]?.replace(/^\[[^\]]*\]\s*/, "") ?? "";
  run.check("port rule on a resume (mcp/open.ts): the resumed home's door is on a port the dead home never had", door2.localPort !== first.port, `day 1: 127.0.0.1:${first.port} (sandbox ${first.id.slice(0, 8)}); day 2: 127.0.0.1:${door2.localPort} (sandbox ${second.id.slice(0, 8)}); the rule said: ${portLine.slice(0, 260)}`);
  outcome.doorPorts = { day1: first.port, day2: door2.localPort };
  await story.rehome();

  // Who made the copy ready: the client on the laptop (src/sandbox.ts makeReady, mark copy:ready) or the up inside the
  // sandbox (src/cli.ts, marks up:lock-before and up:made-ready, "nobody has asked for it"). Names and numbers only.
  const marksHere = existsSync(timing) ? readFileSync(timing, "utf8").split("\n").filter(line => /"phase":"(copy:ready|up:untrusted-removed)/.test(line)) : [];
  const inside = await story.box.sh(`echo "__marks $(grep -E '"phase":"up:(lock-before|made-ready)' /work/.rlocal-timing.jsonl 2>/dev/null | tr '\\n' ' ' | cut -c1-600)"; echo "__manifest $(node -e 'const m=JSON.parse(require("fs").readFileSync("/work/${slug}/.railway/local/workspace/manifest.json","utf8"));console.log(JSON.stringify({sandboxId:(m.sandboxId||"").slice(0,8),data:m.data,preparing:m.preparing,failed:m.failed,sealedAt:m.sealedAt}))' 2>&1 | tail -n 1)"; echo "__settled $(head -c 3000 /work/${slug}/.railway/local/workspace/settled.json 2>/dev/null | tr '\\n' ' ')"; echo "__node $(node --version) (the shell's); $(ls /root/.local/share/mise/installs/node 2>/dev/null | tr '\\n' ' ')"; echo "__mark $(cat /work/${slug}/.railway/local/workspace/settled-for 2>/dev/null | cut -c1-8)"; echo "__env $(cat /root/.t3/userdata/environment-id)"; echo "__host $(hostname)"`, 60_000);
  const said = (key: string): string => new RegExp(`^__${key}(?: (.*))?$`, "m").exec(inside.output)?.[1]?.trim() ?? "";
  writeFileSync(join(dir, "resume.who-made-it-ready.txt"), redact(`# sandbox ${second.id}, read ${new Date().toISOString()}\n## marks written on this Mac by the up (RLOCAL_TIMING_FILE; instrumentation only)\n${marksHere.join("\n") || "(no copy:ready mark)"}\n## in the sandbox\n${inside.output}\n`));
  const byClient = marksHere.some(line => /copy:ready/.test(line));
  const byInside = /"action":"ready"/.test(said("marks")) || /up:made-ready/.test(said("marks"));
  const who = byClient && byInside ? "both: the client asked and the up inside asked too" : byClient ? "the client on the laptop (src/sandbox.ts makeReady: kind restore, start false)" : byInside ? "the up inside the sandbox (src/cli.ts: nobody had asked, so it made the copy ready itself)" : "neither left a mark";
  outcome.readyAskedBy = who;
  run.check("the resumed copy was made ready, and it is on record which side asked for the ready procedure", (byClient || byInside) && /"data"/.test(said("manifest")) && !/"failed":\{/.test(said("manifest")), `${who}; marks on this Mac: ${marksHere.length ? marksHere.map(line => run.oneLine(line, 160)).join(" ") : "none"}; marks inside: ${said("marks") || "none"}; the daemon's manifest: ${said("manifest")}`);
  const environment2 = said("env");
  run.check("the resumed home was settled as a copy: the settle mark names the new sandbox and T3's server there has a new identity", said("mark") === second.id.slice(0, 8) && environment2 !== "" && environment2 !== environment1, `mark ${said("mark")}; T3 environment id day 1 ${environment1.slice(0, 8)}, day 2 ${environment2.slice(0, 8)}; node in the home: ${said("node")}`);
  // The settle's own lines about the host's files that a save no longer vouches for (its databases, the agent's files).
  const settledText = said("settled");
  const hostLines = settledText.match(/[^.;,{}\[\]"]*(?:sqlite|database|integrity|wal|\.claude\.json|jsonl|set aside|could not be checked)[^;{}\[\]"]*/gi) ?? [];
  run.note("day 2: what the settle said of the home's databases and the agent's files (settled.json, the daemon's own words)", hostLines.length ? [...new Set(hostLines.map(line => line.trim()))].join(" | ").slice(0, 1500) : `no line about them; settled.json: ${settledText.slice(0, 900) || "absent"}`);
  outcome.settleOfHostFiles = hostLines.length ? "said" : "not said";
  outcome.nodeInTheHome = said("node");

  // ---- day 2: the app -----------------------------------------------------------------------------------------------------
  if (page) {
    const before = await environmentsText(page).catch(error => String(error));
    writeFileSync(join(dir, "app.resume.1-before-link.txt"), redact(before));
    await page.screenshot(join(dir, "app.resume.1-before-link.png")).catch(() => {});
    deliverLink(loadState(label), readFileSync(door2.linkFile, "utf8").trim());
    const asked = await confirmBackend(page, `http://127.0.0.1:${door2.localPort}`, slug).catch(error => ({ question: String(error), buttons: [] as string[], askedMs: -1, connectedMs: -1, connected: false, welcomed: false }));
    await sleep(8000);
    const after = await environmentsText(page).catch(error => String(error));
    writeFileSync(join(dir, "app.resume.2-after-link.txt"), redact(after));
    await page.screenshot(join(dir, "app.resume.2-after-link.png")).catch(() => {});
    const hostname = said("host");
    // T3 lists a connected environment by its hostname with no word beside it; one it cannot reach says "Reconnecting…" (or Offline, Retry) on the next line.
    const newConnected = asked.connected && after.includes(hostname) && !/^\s*(Reconnecting|Offline|Retry|Connection failed)/i.test(after.slice(after.indexOf(hostname) + hostname.length).replace(/^\s*\n/, "")) && !before.includes(hostname);
    run.check("day 2, in the app: given the resumed home's link, one question and one click add it as a new environment; the dead entry was not removed first and is listed beside it", /Add the backend at/.test(asked.question) && asked.question.includes(`127.0.0.1:${door2.localPort}`) && newConnected, `${asked.question}; buttons ${JSON.stringify(asked.buttons)}; asked after ${asked.askedMs} ms, in the sidebar ${asked.connectedMs} ms after the click; Connections then: ${run.oneLine(redact(after).replace(/\n/g, " | "), 420)}`);
    outcome.appAfterResume = { oneClick: /Add the backend at/.test(asked.question) && newConnected, removedTheDeadEntryFirst: false };
    // The thread of day 1 came with the disk: is it there under the new environment?
    await page.evaluate(`location.hash = ${JSON.stringify(`#/${environment2}/${thread1}`)}`);
    await sleep(6000);
    const carried = (await page.text()).replace(/\s+/g, " ");
    await page.screenshot(join(dir, "app.resume.3-carried-thread.png")).catch(() => {});
    run.note("door A's own: yesterday's thread came back with the disk", `under the new environment the app ${carried.includes("/api/renames") || carried.includes("renames") ? "shows" : "does NOT show"} day 1's thread (${thread1.slice(0, 8)}); the story still starts a NEW thread, as door B's does`);
    outcome.yesterdaysThreadCameBack = carried.includes("renames");
  }
  run.note("the night, in all", `${Math.round((Date.now() - nightAt) / 1000)} s from the door closing to the app holding the resumed home: up ${upSeconds} s, door ${doorSeconds} s; ${loadNow()}`);

  // ---- day 2, turn 4: a new thread, "pick up where I left off" -------------------------------------------------------
  const back = await story.turn("day 2, turn 4 pick up where I left off", PROMPTS.back, 25);
  run.note("day 2: which New thread button was the resumed home's", story.newThreadTried() || "one button");
  const railway2 = back.steps.filter(step => step.tool.startsWith("railway_"));
  const started2 = railway2.filter(step => step.tool === "railway_fork" || (step.tool === "railway_up" && /creating a sandbox|from the saved template/i.test(step.output)));
  run.check("day 2: asked to pick up, the agent found the work running where it is and started no other sandbox", started2.length === 0 && loadState(label).created.length === 2, `${started2.map(step => `${step.tool} ${inputText(step).slice(0, 100)}`).join(" | ") || "no sandbox started by the thread"}; tools: ${railway2.map(step => step.tool.replace("railway_", "")).join(" > ") || "none"}`);
  const migratedAgain = back.steps.filter(step => (step.tool === "railway_run" || ownKind(step) === "shell") && /migrate/.test(inputText(step)) && !/status|--list|ls |cat |grep /.test(inputText(step)));
  outcome.migrationAppliedAgain = migratedAgain.length > 0;
  run.check("day 2: it applied no migration again and rebuilt nothing by hand", migratedAgain.length === 0, migratedAgain.map(step => run.oneLine(inputText(step), 90)).join(" | ") || "no migration was run");
  const codeBack = await codeOf(story.box, slug);
  outcome.codeTreeAsLeft = sameCode(codeLeft, codeBack);
  run.check("resumed home: the code tree is as it was left: the same commit, the same uncommitted changes, byte for byte (a digest of the diff and of every untracked file)", sameCode(codeLeft, codeBack), `left: HEAD ${codeLeft?.head.slice(0, 8)} ${codeLeft?.digest} [${codeLeft?.status.join(", ")}]; back: HEAD ${codeBack?.head.slice(0, 8)} ${codeBack?.digest} [${codeBack?.status.join(", ")}]`);
  const dataBack = (await story.box.sql(DATA_SQL)).last;
  const sumBack = (await story.box.sql(CHECKSUM_SQL, 150_000)).last;
  outcome.dataCameBack = dataBack === dataLeft ? "as left" : "not as left";
  run.check("resumed home (SQL): the data is as it was left: the migration's result is there without anyone applying it again (a fresh fork of production would not have it)", dataBack === MIGRATED && dataBack === dataLeft, `left ${dataLeft}; back ${dataBack}; the daemon took the data to be: ${/"data":\{[^}]*\}/.exec(said("manifest"))?.[0] ?? "not said"}`);
  run.check("resumed home (SQL): every account is as it was left (count and checksum of id and handle over production's rows; the post count)", sumBack === sumLeft && sumLeft !== "", `left ${sumLeft}; back ${sumBack}`);
  outcome.dataChecksum = sumBack;
  const api2 = story.apiUrl;
  const runsAgain = await outside(async () => renamesOn(api2));
  run.check("https: the uncommitted work runs again: the route added yesterday answers on the resumed home's api address", runsAgain.ok && api2 !== api1, `${runsAgain.detail}; ${api2 === api1 ? "the SAME address as day 1" : "a new address"}`);
  const webDomain = story.webUrl.replace("https://", "");
  run.check("day 2: the reply says where to look (the resumed home's own web address)", Boolean(webDomain) && back.reply.includes(webDomain), run.oneLine(back.reply, 300));

  // ---- day 2, turn 5: the person keeps working ---------------------------------------------------------------------------
  await story.turn("day 2, turn 5 health", PROMPTS.health, 20);
  const health = await outside(async () => {
    const got = httpsGet(`${api2}/health`);
    const index = (await story.box.sql(DATA_SQL)).last.split("|")[2] === "1";
    return { ok: got.status === 200 && new RegExp(`"handles_unique"\\s*:\\s*${index}`).test(got.body), detail: `GET /health on the resumed home's api: HTTP ${got.status}, ${got.body.slice(0, 160).replace(/\s+/g, " ")}; the database there ${index ? "has" : "does not have"} the unique index` };
  });
  run.check(`day 2, turn 5 health: what was asked is true on the resumed home's api address, checked from outside${health.atReply ? " the moment the turn ended" : ""}`, health.ok, `${health.detail}${health.ok && !health.atReply ? "; NOT yet true when the agent replied" : ""}`);

  // ---- day 2, turn 6 ---------------------------------------------------------------------------------------------------------
  const last = await story.turn("day 2, turn 6 verify", PROMPTS.verify, 15);
  // Decision `check-at-generation`: the answer rests on a wiring check that passed at the generation live when it answered.
  const generations = await story.box.sh(`cat /work/${slug}/.railway/local/workspace/applied.json; echo; cat /work/${slug}/.railway/local/workspace/workspace.json`);
  const live = Number(/"applied"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const latest = Number(/"generation"\s*:\s*(\d+)/.exec(generations.output)?.[1] ?? -1);
  const generationOf = (output: string): number => Number(/(?:check below ran on|ran on) generation (\d+)/.exec(output)?.[1] ?? /generation (\d+) \(live\)/.exec(output)?.[1] ?? -1);
  const day2 = (await story.allSteps()).slice(day1Steps);
  const good = day2.filter(step => step.tool === "railway_check" && /all \d+ checks passed|Wiring: all/i.test(step.output)).map(step => ({ step, generation: generationOf(step.output), inLastTurn: last.steps.some(mine => mine.ordinal === step.ordinal) }));
  const resting = good.filter(entry => entry.generation === live).at(-1);
  const which = !resting ? "neither" : resting.inLastTurn ? "called again" : `rested on generation ${live}, still live`;
  run.check("transcript: its answer rests on a wiring check that passed at the generation live in the resumed home when it answered (check-at-generation)", Boolean(resting) && live === latest, `${which}; the daemon's record at the answer: generation ${live} applied, ${latest} the latest edit; passing checks at generations ${good.map(entry => entry.generation).join(", ") || "none"}${resting ? `; ${run.oneLine(resting.step.output.match(/[^\n]*checks? passed[^\n]*|Wiring:[^\n]*/)?.[0] ?? "", 100)}` : `; the last turn called: ${last.steps.map(step => step.tool).join(" > ") || "nothing"}`}`);
  outcome.wiringCheck = which;
  run.check("reply: it says production did not change", SAYS_PRODUCTION_UNCHANGED.test(last.reply), run.oneLine(last.reply, 300));
  const ps = await story.box.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(service => new RegExp(`-${service}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${service}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("resumed home: the api and the web are running there, healthy (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesHealthy = healthy;
  const source = await verifySourceRetried();
  run.check("fixture: production's counts and checksums are exactly what was recorded (verify-source-unchanged)", source.ok, source.detail);
  outcome.productionChanged = source.json ? !source.ok : null;
  await story.standardChecks({ mayStartSandboxes: true });
}
