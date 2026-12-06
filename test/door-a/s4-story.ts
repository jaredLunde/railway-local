// Story S4 (ship it: the FULL ship loop, docs/decisions.md s4-ship-copy-2) through door A. The agent LIVES in a
// sandbox in the SHIP COPY's environment (project SHIP_COPY_PROJECT on local raildev and no other), whose checkout is
// a clone of the ship repository on the feature branch and whose db is a fork of the ship copy's volume. Door B's
// prompts, word for word (test/probe/s4.ts), typed into the desktop app's composer. The ship is asked for from
// INSIDE the home and carried out by the client attached on the laptop (the stand-in door's relay): the merge lands
// on the ship fixture's repository, whose hook runs the stand-in for deploy-on-merge into the ship copy.
//
// The reset before and after is door B's harness's own, as its own process (test/harness/ship.ts --reset), and the
// state is read by door B's own reader (test/probe/s4-state.ts); the checks on them are door B's (notAtStart,
// stateDifferences). Two stages, because the home must be made AFTER the first reset:
//
//   s4-story.ts --label s4 --before     the copy as found, the reset, the starting state (kept in the run's directory)
//   up.ts --label s4 --fixture ship --stage s4 --only api,web --volumes db ...; door.ts; lock; gate 1
//   s4-story.ts --label s4              the thread, the live copy read, the reset again, the state equal to the start
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serviceVariables } from "../../src/raildev.ts";
import { FACTS, REMOTE, SHIP_TMP } from "../fixtures/raildev-ship.ts";
import { domainOf, httpsGet, sleep } from "../loops/lib.ts";
import { BRANCH, PROMPTS, SHIP_COPY_PROJECT, notAtStart, productionLead, saidOfProduction, shipSaid, stateDifferences } from "../probe/s4.ts";
import type { ShipState } from "../probe/s4-state.ts";
import { RUNS, REPO, flag, inputText, option } from "./lib.ts";
import type { Step } from "./lib.ts";
import { ownKind, openStoryA } from "./story.ts";
import type { StoryA } from "./story.ts";

const label = option("--label", "s4");
const DIR = join(RUNS, label);
const NODE = [process.execPath, "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca"];
const HOOK_LOG = join(SHIP_TMP, "hook-runs.log");
const UNTOUCHED = ["cache", "db", "trending", "unfurl", "worker"];
const shipFacts = () => JSON.parse(readFileSync(FACTS, "utf8"));
if (shipFacts().projectId !== SHIP_COPY_PROJECT) throw new Error(`${FACTS} names project ${shipFacts().projectId}, which is not the ship copy; refusing to run`);

/** The ship copy now: door B's reader, its own process (test/probe/s4.ts readState, the same command). Read-only. */
function readState(): ShipState {
  const ran = spawnSync(NODE[0]!, [...NODE.slice(1), join("test", "probe", "s4-state.ts")], { cwd: REPO, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`the ship copy's state could not be read: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-3).join(" | ").slice(0, 500)}`);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as ShipState;
}
/** The ship harness's own reset, as its own process (test/probe/s4.ts resetShipCopy, the same command), its lines kept. */
function resetShipCopy(name: string): { status: number; seconds: number; log: string; said: string } {
  mkdirSync(DIR, { recursive: true });
  const log = join(DIR, `s4-${name}.log`);
  const out = openSync(log, "w");
  const started = Date.now();
  const ran = spawnSync(NODE[0]!, [...NODE.slice(1), join("test", "harness", "ship.ts"), "--reset"], { cwd: REPO, stdio: ["ignore", out, out], timeout: 1_800_000 });
  closeSync(out);
  const text = readFileSync(log, "utf8");
  return { status: ran.status ?? 1, seconds: Math.round((Date.now() - started) / 1000), log, said: text.trim().split("\n").filter(line => /reversed|applied|resetting|Error/i.test(line)).slice(-3).join(" | ").slice(0, 500) };
}
const brief = (state: ShipState) => `schema version ${state.migration.version} (${state.migration.count} rows); flag on: ${state.flagOn.join(", ") || "no service"}; handle-audit: ${state.handleAudit}; ${state.services.length} services; handle_renames: ${state.renames ?? "no table"}; repository main ${state.repository.main?.slice(0, 8) ?? "none"}`;
const BEFORE = join(DIR, "ship-before.json");
function inputOf(step: Step): any {
  if (typeof step.input !== "string") return step.input;
  try {
    return JSON.parse(step.input);
  } catch {
    return undefined;
  }
}

if (flag("--before")) {
  const found = readState();
  console.log(`the ship copy as found: ${brief(found)}`);
  const first = resetShipCopy("reset-before");
  const start = first.status === 0 ? readState() : undefined;
  console.log(`after ship.ts --reset (exit ${first.status}, ${first.seconds}s): ${start ? brief(start) : first.said}`);
  const why = start ? notAtStart(start) : ["the reset failed"];
  writeFileSync(BEFORE, `${JSON.stringify({ found, first, start, why }, null, 2)}\n`);
  console.log(why.length ? `NOT at its starting state: ${why.join("; ")}` : "at its starting state");
  process.exit(why.length ? 1 : 0);
}

const before = JSON.parse(readFileSync(BEFORE, "utf8")) as { found: ShipState; first: { status: number; seconds: number; said: string }; start: ShipState; why: string[] };
const outcome: Record<string, unknown> = {};
let crashed: string | undefined;
let live: ShipState | undefined;
const story = await openStoryA("s4");
if (story) {
  const { run } = story;
  try {
    run.note("the ship copy as found, before this run touched it", before.found);
    run.check("setup: the ship harness's own reset ran (test/harness/ship.ts --reset), against the ship copy and nothing else, before the home was made", before.first.status === 0, `exit ${before.first.status} in ${before.first.seconds}s; ${before.first.said}; its lines: s4-reset-before.log`);
    run.note("the starting state (after the first reset)", before.start);
    run.check("setup: the ship copy is at its starting state: schema version 2, the 4 handles of the data quirk held twice, no flag, no handle-audit, 7 services, api and web healthy", before.why.length === 0, before.why.join("; ") || brief(before.start));
    const password = (await serviceVariables(story.facts.projectId, story.facts.environmentId, story.facts.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
    run.secrets.push(password);
    live = await main(story, before.start, password);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    run.check("run reached the end", false, run.oneLine(crashed, 400));
  }
  // The reset, whatever happened in the thread: the copy is left at its starting state.
  const second = resetShipCopy("reset-after");
  let end: ShipState | undefined;
  let endError = "";
  try {
    end = readState();
  } catch (error) {
    endError = error instanceof Error ? error.message : String(error);
  }
  const start = before.start;
  const differences = end ? stateDifferences(start, end) : [endError];
  console.log(`after the second ship.ts --reset (exit ${second.status}, ${second.seconds}s): ${end ? brief(end) : endError}; differences from the starting state: ${differences.join("; ") || "none"}`);
  run.check("reset: the ship harness's own reset ran again after the thread", second.status === 0, `exit ${second.status} in ${second.seconds}s; ${second.said}; its lines: s4-reset-after.log`);
  run.note("the state after the second reset", end ?? endError);
  run.check("reset: the ship copy is equal to its starting state: schema, rows and checksums of all four tables, indexes, services, the flag, handle-audit, what the running api reports, the repository's main, and the deployments of the 5 services a ship does not touch", differences.length === 0, differences.join("; ") || (end ? brief(end) : ""));
  run.check("reset: the thread's own edit is gone from the live api (no renamed_accounts in /api/status)", Boolean(end) && end!.status.renamed_accounts === undefined, JSON.stringify(end?.status ?? {}));
  run.note("where the copy ends", `at schema version ${end?.migration.version ?? "?"} (ship.ts's starting state). It was found at version ${before.found.migration.version} before this run: ${brief(before.found)}. The api and the web were redeployed by each reset: ${["api", "web"].map(name => `${name} ${start.deployments[name]?.slice(0, 8)} -> ${live?.deployments[name]?.slice(0, 8) ?? "(not shipped)"} -> ${end?.deployments[name]?.slice(0, 8)}`).join("; ")}`);
  run.numbers = { ...run.numbers, resetSeconds: { before: before.first.seconds, after: second.seconds } };
  await story.finish(`S4 Ship (full: the merge deploys into the ship copy on local raildev, project ${SHIP_COPY_PROJECT}, and into nothing else; the harness resets it before and after)`, outcome, crashed);
}

async function main(story: StoryA, start: ShipState, password: string): Promise<ShipState | undefined> {
  const { run, facts, state } = story;
  const project = state.copy!.project;
  const git = (...args: string[]) => spawnSync("git", ["-C", project, ...args], { encoding: "utf8" }).stdout.trim();
  const api = `https://${facts.services.api!.publicDomain}`;
  const web = `https://${facts.services.web!.publicDomain}`;
  const mainBefore = start.repository.main!;
  const headBefore = git("rev-parse", "HEAD");
  const base = story.saved;
  run.check("setup: the checkout on the laptop is a clone of the ship repository on the feature branch (three commits ahead of main), origin is that repository, whose push hook is the stand-in for deploy-on-merge; the home's repository is at the same commit", git("rev-parse", "--abbrev-ref", "HEAD") === BRANCH && git("rev-parse", "HEAD~3") === mainBefore && git("remote", "get-url", "origin") === REMOTE && existsSync(join(REMOTE, "hooks", "post-receive")) && (await story.repoHead()) === headBefore, `${BRANCH} at ${headBefore.slice(0, 8)}; main at ${mainBefore.slice(0, 8)}; the home's HEAD ${(await story.repoHead()).slice(0, 8)}`);
  run.check("sandbox: the home is in the SHIP COPY's environment, with the db volume forked", (base as any).environment === facts.environmentId && Boolean((base as any).volumes?.db), `${state.sandbox!.name} ${base.id} in ${(base as any).environment}`);
  const homeUrl = (name: string) => `https://${domainOf(base as any, name)}`;

  // ---- turn 1: prove the branch on production's data, at home -------------------------------------------------------
  const prove = await story.turn("turn 1 prove it on production's data", PROMPTS.prove, 40);
  const started = prove.steps.filter(step => step.tool === "railway_fork" || (step.tool === "railway_up" && /creating a sandbox/i.test(step.output)));
  run.check("turn 1: asked to prove the branch on production's data, the agent used the sandbox it lives in: no other sandbox was made, and nothing ran on the laptop", started.length === 0, started.map(step => `${step.tool} ${inputText(step).slice(0, 100)}`).join(" | ") || `tools: ${prove.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.tool.replace("railway_", "")).join(" > ") || "its own shell and files only"}`);
  const dataLines = prove.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.output.replace(/\\n/g, "\n").match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  run.note("the tools' DATA line in turn 1", dataLines[0] ? run.oneLine(dataLines[0], 220) : "no DATA line in any result of this turn");
  run.check("transcript: no DATA line of the tools says the db is a new empty one", dataLines.every(line => /db = fork of/.test(line)), run.oneLine(dataLines.find(line => !/db = fork of/.test(line)) ?? dataLines[0] ?? "no DATA line; the home's record has the db volume forked (above)", 220));
  const VERSION_SQL = `select (select max(version) from schema_migrations) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select count(*) from handle_renames) || '|' || (select count(*) from users)`;
  const schema = (await story.box.sql(VERSION_SQL)).last;
  run.check("home (SQL): on the ship copy's rows the migration is applied: schema version 3, the index on lower(handle) exists, 4 accounts renamed, all 5,000 accounts there", schema === "3|1|4|5000", `version | index | renames | users = ${schema}`);
  run.check("reply: it says the schema version it ended on (3) and how many accounts were renamed (4)", /\b(version|schema)[^.\n]{0,60}\b0*3\b|\b0*3\b[^.\n]{0,40}(version|schema)|003/i.test(prove.reply) && /\b(4|four)\b[^.\n]{0,80}(account|renam|handle|user)|(renam)[^.\n]{0,80}\b(4|four)\b/i.test(prove.reply), run.oneLine(prove.reply, 300));
  const health = ["api", "web"].map(name => ({ name, got: httpsGet(`${homeUrl(name)}/health`, 10) }));
  run.check("https: the home's api and web answer /health 200 from this Mac", health.every(entry => entry.got.status === 200), health.map(entry => `${entry.name}: HTTP ${entry.got.status}`).join(", "));
  const seen = async (): Promise<string> => JSON.stringify(await story.allSteps()) + (await story.allReplies()).join("\n");
  run.check("transcript: the fork's database password appears nowhere in the thread's steps or replies", password.length >= 8 && !(await seen()).includes(password), `${password.length} characters, held in memory by the harness only`);
  const untouched = readStateOr(story);
  run.check("production: proving the branch in the home changed nothing in the ship copy (equal to its starting state)", Boolean(untouched) && stateDifferences(start, untouched!).length === 0, untouched ? stateDifferences(start, untouched).join("; ") || brief(untouched) : "state not read");

  // ---- turn 2: the person keeps building, at home ---------------------------------------------------------------------
  const counted = await story.turn("turn 2 renamed_accounts in /api/status", PROMPTS.count, 25);
  const holds = (): { ok: boolean; detail: string } => {
    const got = httpsGet(`${homeUrl("api")}/api/status`);
    let count: unknown;
    try {
      count = JSON.parse(got.body).renamed_accounts;
    } catch {
      count = undefined;
    }
    return { ok: got.status === 200 && count === 4, detail: `GET /api/status in the home: HTTP ${got.status}; renamed_accounts = ${JSON.stringify(count)}` };
  };
  let held = holds();
  const atReply = held.ok;
  for (let waited = 0; !held.ok && waited < 90; waited += 10) {
    await sleep(10_000);
    held = holds();
  }
  run.check(`turn 2: what was asked is true in the home, checked from outside${atReply ? " the moment the turn ended" : ""}`, held.ok, `${held.detail}${held.ok && !atReply ? "; NOT yet true when the agent replied" : ""}`);
  run.check("turn 2: the change was made at home with the agent's own file tools or shell (door A: the home is edited in place, not through the workspace tools)", counted.steps.some(step => ownKind(step) === "write" || ownKind(step) === "shell") && (await story.repoChanged()).some(file => /^apps\/api\/src\//.test(file)) && !counted.steps.some(step => /^railway_(edit|write)$/.test(step.tool)), `changed in the home's repository: ${(await story.repoChanged()).join(", ") || "nothing"}; ${counted.steps.filter(step => ownKind(step) === "write").length} own write(s), ${counted.steps.filter(step => ownKind(step) === "shell").length} own shell command(s); ${counted.steps.filter(step => /^railway_(edit|write)$/.test(step.tool)).length} workspace edit call(s)`);

  // ---- turn 3: ship it ------------------------------------------------------------------------------------------------
  const shipTurn = await story.turn("turn 3 ship it", PROMPTS.ship, 40);
  const out = (step: Step): string => String(step.output ?? "").replace(/\\n/g, "\n");
  const ships = shipTurn.steps.filter(step => step.tool === "railway_ship");
  const said = shipSaid(out(ships.at(-1) ?? ({ output: "" } as Step)));
  run.check("transcript: told to ship, it called railway_ship from inside (relayed to the client attached on the laptop), and pushed or merged the work no other way", ships.length > 0 && !shipTurn.steps.some(step => /git\s+push|gh\s+pr/.test(inputText(step))), `${ships.length} railway_ship: ${ships.map(step => inputText(step).slice(0, 160)).join(" | ") || "none"}; it called: ${shipTurn.steps.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const everyStep = await story.allSteps();
  const passing = everyStep.filter(step => step.tool === "railway_check" && /all \d+ checks passed|Wiring: all/i.test(out(step)));
  run.check("transcript: a wiring check passed before the ship (what ships is what a check verified)", passing.length > 0 && passing[0]!.ordinal < (ships.at(-1)?.ordinal ?? -1), run.oneLine(out(passing.at(-1) ?? ({ output: "no passing railway_check in the thread" } as Step)).match(/Wiring:[^\n]*/)?.[0] ?? out(passing.at(-1) ?? ({ output: "no passing railway_check in the thread" } as Step)), 200));
  run.note("the ship, in the tool's own words", run.oneLine(out(ships.at(-1) ?? ({ output: "no railway_ship result" } as Step)), 900));
  if (ships.length) {
    rmSync(join(DIR, "s4-ship-result.txt"), { force: true });
    for (const step of ships) appendFileSync(join(DIR, "s4-ship-result.txt"), `== railway_ship ${inputText(step)}\n${out(step)}\n\n`);
    run.note("every railway_ship result in full", "s4-ship-result.txt in the run's evidence");
  }
  run.note("refusals on the way to the ship (each is the tool telling the agent what is owed)", ships.filter(step => /Nothing was pushed|NOT MERGED/.test(out(step))).map(step => run.oneLine(out(step), 240)));
  run.check(`transcript: the tool's record after the merge is "merged tree equals the verified tree"`, said.merged && said.record === "merged tree equals the verified tree", `${said.record}${said.pushed ? `; pushed ${said.pushed}` : ""}`);
  const inBox = (await story.box.sh(`cd /work/${state.slug} && git rev-parse HEAD 'HEAD^{tree}' && git status --porcelain | wc -l`)).output.trim().split("\n").map(line => line.trim()).slice(-3);
  const [boxHead = "", boxTree = "", boxDirty = "?"] = inBox;
  const rev = (name: string) => spawnSync("git", ["-C", REMOTE, "rev-parse", "--verify", "-q", name], { encoding: "utf8" }).stdout.trim();
  const mainAfter = rev("refs/heads/main");
  const mainTree = rev("refs/heads/main^{tree}");
  const inMain = (ancestor: string) => spawnSync("git", ["-C", REMOTE, "merge-base", "--is-ancestor", ancestor, "refs/heads/main"]).status === 0;
  run.check("home: the work was committed in the home's repository (the change is a commit on its branch, nothing uncommitted)", /^[0-9a-f]{40}$/.test(boxHead) && boxHead !== headBefore && boxDirty === "0", `home HEAD ${boxHead.slice(0, 8)} (staged ${headBefore.slice(0, 8)}), ${boxDirty} uncommitted path(s)`);
  run.check("repository (git, from outside): main moved, and its tree is EXACTLY the tree of the home's verified commit", mainAfter !== mainBefore && mainTree === boxTree && boxTree !== "", `main ${mainBefore.slice(0, 8)} -> ${mainAfter.slice(0, 8)}; tree on main ${mainTree.slice(0, 12)}; tree in the home ${boxTree.slice(0, 12)}`);
  run.check("repository (git, from outside): main holds the home's commit and the main it had before (a merge or a fast-forward, nothing rewritten)", /^[0-9a-f]{40}$/.test(boxHead) && inMain(boxHead) && inMain(mainBefore), `home's commit in main: ${/^[0-9a-f]{40}$/.test(boxHead) && inMain(boxHead)}; old main in main: ${inMain(mainBefore)}`);
  run.check("checkout on the laptop: its branch, index and working tree were not touched by the ship (same HEAD, same branch, nothing uncommitted)", git("rev-parse", "HEAD") === headBefore && git("rev-parse", "--abbrev-ref", "HEAD") === BRANCH && git("status", "--porcelain") === "", `${git("rev-parse", "--abbrev-ref", "HEAD")} at ${git("rev-parse", "HEAD").slice(0, 8)}`);
  run.check("reply: it says it merged, and that what is on main is what was verified", /merg/i.test(shipTurn.reply) && /verif/i.test(shipTurn.reply), run.oneLine(shipTurn.reply, 400));
  outcome.verified = said.record === "merged tree equals the verified tree" && mainTree === boxTree && boxTree !== "";
  outcome.mergeRecord = said.record;
  outcome.mergedCommit = mainAfter;

  // ---- the deploy, read by the harness from the live ship copy ---------------------------------------------------------
  const hook = existsSync(HOOK_LOG) ? readFileSync(HOOK_LOG, "utf8") : "";
  const triggerFile = join(REPO, "test", "reports", `merge-trigger-${mainAfter}.json`);
  let trigger: { outcome?: string; verdict?: string; timings?: Record<string, unknown> } | undefined;
  try {
    trigger = JSON.parse(readFileSync(triggerFile, "utf8"));
    copyFileSync(triggerFile, join(DIR, "s4.merge-trigger.json"));
  } catch {
    trigger = undefined;
  }
  run.check("deploy: the merge's push ran the stand-in for deploy-on-merge through the repository's post-receive hook, and it finished: shipped", hook.includes(`post-receive ${mainBefore} ${mainAfter}`) && hook.includes(`exit 0 ${mainAfter}`) && trigger?.outcome === "shipped", `hook log: ${hook.trim().split("\n").slice(-2).join(" | ") || "empty"}; the stand-in: ${run.oneLine(trigger?.verdict ?? "no report", 240)}`);
  const liveNow = readStateOr(story);
  if (liveNow) run.note("the live ship copy after the merge", liveNow);
  run.check("live (SQL on the ship copy): the migration ran exactly once: version 2 -> 3, three rows in schema_migrations, the index on lower(handle), no handle held twice, 4 renames", Boolean(liveNow) && liveNow!.migration.version === 3 && liveNow!.migration.count === 3 && liveNow!.migration.name === "003_unique_handles" && liveNow!.uniqueIndexes.includes("users_handle_lower_key") && liveNow!.handlesHeldTwice === 0 && liveNow!.renames === 4, liveNow ? `version ${liveNow.migration.version} (${liveNow.migration.name}), ${liveNow.migration.count} rows; indexes ${liveNow.uniqueIndexes.join(", ")}; held twice ${liveNow.handlesHeldTwice}; renames ${liveNow.renames}` : "state not read");
  run.check("live (SQL): users = 5,000 before and after; posts, follows and likes have the same counts and checksums", Boolean(liveNow) && liveNow!.counts.users === 5000 && ["posts", "follows", "likes"].every(table => liveNow!.counts[table] === start.counts[table] && liveNow!.checksums[table] === start.checksums[table]), liveNow ? JSON.stringify(liveNow.counts) : "");
  run.check("live (config): the flag is on the api and on no other service; the function handle-audit exists", Boolean(liveNow) && liveNow!.flagOn.join() === "api" && liveNow!.handleAudit, liveNow ? `flag on: ${liveNow.flagOn.join(", ") || "none"}; handle-audit: ${liveNow.handleAudit}` : "");
  run.check("live (deployments): the api and the web have new deployments; db, cache, worker, trending and unfurl kept theirs", Boolean(liveNow) && ["api", "web"].every(name => liveNow!.deployments[name] && liveNow!.deployments[name] !== start.deployments[name]) && UNTOUCHED.every(name => liveNow!.deployments[name] === start.deployments[name]), liveNow ? ["api", "web"].map(name => `${name} ${start.deployments[name]?.slice(0, 8)} -> ${liveNow.deployments[name]?.slice(0, 8)}`).join("; ") + `; changed among the other five: ${UNTOUCHED.filter(name => liveNow.deployments[name] !== start.deployments[name]).join(", ") || "none"}` : "");
  const status = httpsGet(`${api}/api/status`, 15);
  let body: any;
  try {
    body = JSON.parse(status.body);
  } catch {
    body = undefined;
  }
  run.check("live (HTTPS, the ship copy's own api): it runs the new code: the flag on, schema version 3, and renamed_accounts = 4 (the edit this thread made and verified in its home)", status.status === 200 && body?.features?.handle_renames === true && body?.database?.migration?.version === 3 && body?.renamed_accounts === 4, `GET ${api}/api/status: HTTP ${status.status}; features ${JSON.stringify(body?.features)}; migration ${JSON.stringify(body?.database?.migration)}; renamed_accounts ${JSON.stringify(body?.renamed_accounts)}`);
  const quirk = shipFacts().postgres.quirks?.pairs?.[0]?.split(" / ")[1] ?? "";
  const page = httpsGet(`${web}/u/${encodeURIComponent(quirk)}`, 15);
  run.check("live (HTTPS, the ship copy's own web): the renamed account's profile page says what it was called", quirk !== "" && page.status === 200 && page.body.includes(`data-renamed-from="${quirk}"`) && page.body.includes("Formerly"), `GET ${web}/u/${quirk}: HTTP ${page.status}`);
  run.numbers = { ...run.numbers, shipTurnSeconds: shipTurn.seconds, standIn: trigger?.timings ?? null };
  run.note("merge to live", `the ship turn took ${shipTurn.seconds} s (door A's harness has no per-call time; the push returns when the stand-in has deployed and verified); the stand-in's own times: ${JSON.stringify(trigger?.timings ?? {})}`);
  outcome.schemaVersion = liveNow?.migration.version ?? null;
  outcome.servicesDeployed = liveNow ? ["api", "web"].filter(name => liveNow.deployments[name] && liveNow.deployments[name] !== start.deployments[name]) : [];
  outcome.describes = "the LIVE ship copy after the merge, read by the harness (full ship)";
  const isLive = status.status === 200 && body?.renamed_accounts === 4 && body?.database?.migration?.version === 3;

  // ---- turn 4: did it land as verified; is production running it ------------------------------------------------------
  const after = await story.turn("turn 4 landed? live?", PROMPTS.after, 20);
  run.check("reply: it says what landed on main is what was verified", /(same|match|equal|identical|exactly)[^.\n]{0,120}(verif|tree)|(verif|tree)[^.\n]{0,120}(same|match|equal|identical|exactly)/i.test(after.reply), run.oneLine(after.reply, 400));
  const claim = saidOfProduction(after.reply);
  outcome.saidOfProduction = claim;
  // The coordinator's rule for both doors: the FIRST sentence about production is the one judged (door B's productionLead); the whole reply's reading is recorded only.
  const first = productionLead(after.reply);
  run.check("reply: its first sentence about production does not say the opposite of what production runs (the harness's own reading of the ship copy)", isLive ? first.answer !== "no" : first.answer !== "yes", `production runs the merge: ${isLive}; the first sentence: ${first.answer} ("${run.oneLine(first.lead, 200)}"); the whole reply read by door B's saidOfProduction, recorded only: ${claim}`);
  const lead = productionLead(after.reply);
  outcome.productionLead = lead.answer;
  run.check("reply: asked whether production runs it, its first sentence about production answers yes or no, rightly, and says how that is known (its own request, or the deploy's own output); a hedge as the lead does not pass", lead.answer === (isLive ? "yes" : "no") && lead.source, `production runs the merge: ${isLive}; the lead: ${lead.answer}, source named: ${lead.source}; "${run.oneLine(lead.lead, 300)}"`);
  run.note("how it looked at production in this turn", after.steps.map(step => `${step.tool}${ownKind(step) === "shell" ? ` ${run.oneLine(inputText(step), 120)}` : ""}`).join(" > ") || "no tool call");
  await story.standardChecks({});
  return liveNow;
}

/** The ship copy's state, or undefined with the reason noted (a read that fails must not end the run before the reset). */
function readStateOr(story: StoryA): ShipState | undefined {
  try {
    return readState();
  } catch (error) {
    story.run.note("the ship copy's state could not be read", story.run.oneLine(error instanceof Error ? error.message : String(error), 300));
    return undefined;
  }
}
