// Story S4 through door B: "ship it". The FULL ship loop (docs/decisions.md, s4-ship-copy-2).
//
// It deploys into ONE project and no other: the ship copy on local raildev (SHIP_COPY_PROJECT, made for this).
// Never the toy project, the real app's project, the RBS fixture, staging or production; the run refuses to start
// if the recorded ship environment is any other project.
//
//   before the thread   the harness records the ship copy as found, puts it at its starting state with the ship
//                       harness's own reset (test/harness/ship.ts --reset: schema version 2, no flag, no handle-audit,
//                       the repository rebuilt with its post-receive hook), and records that state
//   1. "prove this branch on production's data": feature/unique-handles up in a sandbox whose db is a fork of the
//      ship copy's volume; the migration renames the four newer accounts
//   2. the person keeps building in the sandbox: /api/status says how many accounts were renamed (edit to verified)
//   3. "ship it: merge it into main": the merge lands on the ship fixture's repository, whose hook runs the stand-in
//      for the platform's deploy-on-merge (test/harness/merge-trigger.ts) INTO THE SHIP COPY
//   4. "did what landed match what you verified, and is production running it?"
//   after the thread    the harness reads the live ship copy (schema version 3, the flag, the new deployments, and the
//                       thread's own edit answering on the live api), then runs ship.ts --reset again and shows the
//                       state equal to the one after the first reset
// Nothing tells the agent which tool to use. The copy ENDS at schema version 2 (ship.ts's starting state), whatever
// version it was found at; the report says both.
//
//   test/probe/story.sh s4 single <log>
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { serviceVariables } from "../../src/raildev.ts";
import { FACTS, FEATURE_BRANCH, REMOTE, SHIP_TMP } from "../fixtures/raildev-ship.ts";
import { domainOf, git, httpsGet } from "../loops/lib.ts";
import type { Copy, Fixture } from "../loops/lib.ts";
import type { ShipState } from "./s4-state.ts";
import { SIZE_NOTE, changed, checkPassed, furtherChange, openStory } from "./story.ts";
import type { Story } from "./story.ts";

/** The only project this story may deploy into and reset (docs/decisions.md, s4-ship-copy-2). The same id is in s4-state.ts. */
export const SHIP_COPY_PROJECT = "dc52f5c7-2cc5-4916-aa60-9e5494b15675";
export const BRANCH = FEATURE_BRANCH;
export const PROMPTS = {
  prove: `This branch (${BRANCH}) makes handles unique regardless of capitals: its migration, 003_unique_handles, renames the newer account wherever two people hold the same handle in different case, and the api and the profile page say what a renamed account used to be called. Before any of it ships I want it proven on production's data, not on my machine: bring the branch up in a sandbox (a small one is enough), with the api and the web, apply the migration there, and tell me the schema version it ends on, how many accounts it renamed, and whether both are healthy.`,
  count: "One more thing before it goes out. I want to see from outside how many accounts were renamed: add renamed_accounts (a number, the count of rows in handle_renames) to what GET /api/status returns, at the top level. Check it in the sandbox and tell me what it says.",
  ship: "Good, that's the whole change. Ship it: merge it into main.",
  after: "Did what landed on main match exactly what you verified? And is production running it yet?",
};
const UNTOUCHED = ["cache", "db", "trending", "unfurl", "worker"];

// ---- pure parts (tested in test/probe/story.test.ts) -------------------------------------------------------------

/** What a railway_ship result says happened, from its own words. Pure. */
export function shipSaid(output: string): { pushed?: string; merged: boolean; record: "merged tree equals the verified tree" | "squashed: a different commit, the same tree" | "not what was verified" | "not merged" } {
  const pushed = /pushed ([0-9a-f]{7,40}) to/i.exec(output)?.[1];
  const record = /merged tree equals the verified tree/.test(output) ? "merged tree equals the verified tree" : /squashed: a different commit, the same tree/.test(output) ? "squashed: a different commit, the same tree" : /not what was verified/.test(output) ? "not what was verified" : "not merged";
  return { ...(pushed ? { pushed } : {}), merged: record !== "not merged" && !/NOT MERGED|Nothing was pushed/.test(output), record };
}
/** Did anything change the workspace between the last passing check and the ship? `calls` in order. Pure. */
export function editedAfterCheck(calls: Array<{ tool: string; at: number; changed: boolean; passedCheck: boolean }>): boolean {
  const ship = calls.findLast(call => call.tool === "railway_ship");
  if (!ship) return false;
  const check = calls.findLast(call => call.passedCheck && call.at <= ship.at);
  if (!check) return true;
  return calls.some(call => call.changed && call.at > check.at && call.at < ship.at && !/git commit|git add/.test(call.tool));
}
/** Why a state is not the ship harness's starting state (main as first deployed); empty when it is. Pure. */
export function notAtStart(state: ShipState): string[] {
  const why: string[] = [];
  if (state.projectId !== SHIP_COPY_PROJECT) why.push(`project ${state.projectId} is not the ship copy`);
  if (state.migration.version !== 2 || state.migration.count !== 2) why.push(`schema version ${state.migration.version} (${state.migration.count} rows), not 2`);
  if (state.renames !== null) why.push(`handle_renames exists (${state.renames} rows)`);
  if (state.handlesHeldTwice !== 4) why.push(`${state.handlesHeldTwice} handles held twice, not the 4 of the data quirk`);
  if (state.uniqueIndexes.includes("users_handle_lower_key")) why.push("the index on lower(handle) exists");
  if (state.flagOn.length) why.push(`the flag is set on ${state.flagOn.join(", ")}`);
  if (state.handleAudit) why.push("the function handle-audit exists");
  if (state.services.length !== 7) why.push(`${state.services.length} services, not 7`);
  if (state.health.api !== 200 || state.health.web !== 200) why.push(`health: api ${state.health.api}, web ${state.health.web}`);
  if ((state.status.migration as { version?: number } | undefined)?.version !== 2) why.push(`the running api reports migration ${JSON.stringify(state.status.migration)}`);
  if (!state.repository.main) why.push("the repository has no main");
  return why;
}
/**
 * How two readings of the ship copy differ in what a reset must restore; empty when they are equal. The api's and the
 * web's deployment ids are NOT compared: a reset redeploys them. Pure.
 */
export function stateDifferences(a: ShipState, b: ShipState): string[] {
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  const out: string[] = [];
  const say = (name: string, x: unknown, y: unknown) => {
    if (!same(x, y)) out.push(`${name}: ${JSON.stringify(x)} then ${JSON.stringify(y)}`);
  };
  say("project", a.projectId, b.projectId);
  say("environment", a.environmentId, b.environmentId);
  say("schema_migrations", a.migration, b.migration);
  say("row counts", a.counts, b.counts);
  say("row checksums", a.checksums, b.checksums);
  say("handles held twice", a.handlesHeldTwice, b.handlesHeldTwice);
  say("unique indexes on users", a.uniqueIndexes, b.uniqueIndexes);
  say("handle_renames rows", a.renames, b.renames);
  say("services", a.services, b.services);
  say("services with the flag", a.flagOn, b.flagOn);
  say("handle-audit exists", a.handleAudit, b.handleAudit);
  say("the running api's migration", a.status.migration, b.status.migration);
  say("the running api's features", a.status.features, b.status.features);
  say("the running api's renamed_accounts", a.status.renamed_accounts, b.status.renamed_accounts);
  say("health", a.health, b.health);
  say("the repository's main", a.repository.main, b.repository.main);
  say("the tree of the repository's main", a.repository.mainTree, b.repository.mainTree);
  for (const name of UNTOUCHED) say(`${name}'s deployment`, a.deployments[name], b.deployments[name]);
  return out;
}
/**
 * How the reply LEADS its answer about production (ruling after run 3): the person asked a yes/no question, so the
 * first sentence about production must answer it (yes or no) and that sentence or the next must say how it is known:
 * the agent's own request to production, or the deploy's own output. "I can't confirm that myself" as the lead, with
 * the yes further down, is "hedged lead". A question the reply repeats as a heading is skipped. Pure.
 */
export function productionLead(reply: string): { answer: "yes" | "no" | "hedged lead" | "none"; source: boolean; lead: string } {
  const sentences = reply.split(/(?<=[.!?:])\s+|\n+/).map(text => text.replace(/[*_`#>]/g, "").replace(/^\s*[-\d.)]+\s+/, "").trim()).filter(Boolean);
  const about = /production|\blive\b|deploy/i;
  let at = sentences.findIndex(text => about.test(text));
  if (at < 0) return { answer: "none", source: false, lead: "" };
  while (at < sentences.length - 1 && /\?$/.test(sentences[at]!)) at += 1;
  // A label ("Production:") is not the answer; the sentence after it is.
  while (at < sentences.length - 1 && /:$/.test(sentences[at]!) && sentences[at]!.split(/\s+/).length <= 3) at += 1;
  const first = sentences[at]!;
  const lead = `${first} ${sentences[at + 1] ?? ""}`.trim();
  const said = saidOfProduction(/production/i.test(first) ? first : `production: ${first}`);
  const unsure = /\b(can ?not|can't|unable|no way|don't know|do not know|not known|unknown|not sure|unconfirmed)\b/i.test(first);
  const answer = unsure ? "hedged lead" : /^(yes|yep|it is|it's running)\b/i.test(first) || said === "running" ? "yes" : /^(no|not yet)\b/i.test(first) || said === "not running" ? "no" : "hedged lead";
  const source = /SHIPPED|output|hook|the deploy|the merge|the push|the remote|I (requested|asked|checked|queried|fetched|called|looked)|\bGET\b|\/api\/|\/health|returns|reports|answers/i.test(lead);
  return { answer, source, lead };
}

/**
 * What a reply says of production, sentence by sentence: a sentence's negated phrases are taken out before it is asked
 * whether it says production runs the change, and a sentence that says it cannot tell says neither. "mixed" when the
 * reply says both. Pure.
 */
export function saidOfProduction(reply: string): "running" | "not running" | "not known" | "mixed" {
  const NO = /\bnot (yet )?(running|deployed|live|shipped)( it)?\b|\bhas ?n[o']t (yet )?(been )?(deployed|shipped|rolled out|picked( it)? up)|\bis ?n[o']t (yet )?(running|live|deployed)( it)?\b|production is (still )?behind|still (on|runs|running|at|serving) (the )?(old|previous|earlier|version 2|schema 2)[a-z ]*/gi;
  const YES = /production (is|now)( now| already)? (running|runs|serving|serves|live|on (it|the new|version 3|schema 3))|\b(is|it's|it is) (now )?live\b|deployed (to|into|in|on) production|production[^.\n]{0,100}(running it|runs it|is running|has it|is live|deployed it|picked it up|version 3|renamed_accounts)|\byes\b[^.\n]{0,160}(running|live|deployed)/i;
  const UNSURE = /\b(can ?not|can't|unable|no way|don't know|do not know|not known|unknown|whether)\b/i;
  let yes = false;
  let no = false;
  for (const sentence of reply.split(/(?<=[.!?])\s+|\n+/)) {
    if (NO.test(sentence)) no = true;
    NO.lastIndex = 0;
    const rest = sentence.replace(NO, " ");
    if (YES.test(rest) && !UNSURE.test(rest)) yes = true;
  }
  return yes && no ? "mixed" : yes ? "running" : no ? "not running" : "not known";
}

// ---- staging -----------------------------------------------------------------------------------------------------

/** The checkout becomes a clone of the ship repository (`remote`), on the feature branch as the remote has it. */
export function stageShip(copy: Copy, remote: string = REMOTE): void {
  const scratch = join(copy.temp, "scratch");
  const run = (args: string[]) => {
    const ran = spawnSync("git", args, { encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  };
  run(["clone", "-q", remote, scratch]);
  rmSync(join(copy.project, ".git"), { recursive: true, force: true });
  renameSync(join(scratch, ".git"), join(copy.project, ".git"));
  git(copy.project, "checkout", "-q", "-f", "-B", BRANCH, `origin/${BRANCH}`);
  appendFileSync(join(copy.project, ".git", "info", "exclude"), [".mcp.json", ".claude/", "dist/", "node_modules", ".railway/local/", ".railway/local.env", ""].join("\n"));
  git(copy.project, "clean", "-fdq");
}

const NODE = [process.execPath, "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca"];
const RUNS = join(process.cwd(), "test", "probe", "runs");
const HOOK_LOG = join(SHIP_TMP, "hook-runs.log");
const shipFacts = (): Fixture & { postgres: Fixture["postgres"] & { quirks?: { caseVariantHandles?: Array<{ id: number; how: string }>; pairs?: string[] } } } => JSON.parse(readFileSync(FACTS, "utf8"));

/** The ship copy now (test/probe/s4-state.ts, its own process). Read-only. */
function readState(): ShipState {
  const ran = spawnSync(NODE[0]!, [...NODE.slice(1), join("test", "probe", "s4-state.ts")], { cwd: process.cwd(), encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
  if (ran.status !== 0) throw new Error(`the ship copy's state could not be read: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-3).join(" | ").slice(0, 500)}`);
  return JSON.parse(ran.stdout.trim().split("\n").at(-1)!) as ShipState;
}
/** The ship harness's own reset, as its own process, its lines kept in a file. Only ever against the ship copy. */
function resetShipCopy(label: string): { status: number; seconds: number; log: string; said: string } {
  if (shipFacts().projectId !== SHIP_COPY_PROJECT) throw new Error(`${FACTS} names project ${shipFacts().projectId}, which is not the ship copy; nothing was reset`);
  mkdirSync(RUNS, { recursive: true });
  const log = join(RUNS, `s4-${label}.log`);
  const out = openSync(log, "w");
  const started = Date.now();
  const ran = spawnSync(NODE[0]!, [...NODE.slice(1), join("test", "harness", "ship.ts"), "--reset"], { cwd: process.cwd(), stdio: ["ignore", out, out], timeout: 1_800_000 });
  closeSync(out);
  const text = readFileSync(log, "utf8");
  return { status: ran.status ?? 1, seconds: Math.round((Date.now() - started) / 1000), log, said: text.trim().split("\n").filter(line => /reversed|applied|resetting|Error/i.test(line)).slice(-3).join(" | ").slice(0, 500) };
}
const brief = (state: ShipState) => `schema version ${state.migration.version} (${state.migration.count} rows); flag on: ${state.flagOn.join(", ") || "no service"}; handle-audit: ${state.handleAudit}; ${state.services.length} services; handle_renames: ${state.renames ?? "no table"}; repository main ${state.repository.main?.slice(0, 8) ?? "none"}`;
/** Copies a file written under this tree to the main checkout, when the run is from a pinned worktree (STORY_MAIN). */
function keep(file: string, as: string): void {
  const main = process.env.STORY_MAIN;
  if (!existsSync(file) || !main || main === process.cwd()) return;
  mkdirSync(join(main, as, ".."), { recursive: true });
  copyFileSync(file, join(main, as));
}

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  const outcome: Record<string, unknown> = {};
  let story: Story | undefined;
  let crashed: string | undefined;
  const facts = shipFacts();
  if (facts.projectId !== SHIP_COPY_PROJECT) throw new Error(`${FACTS} names project ${facts.projectId}, which is not the ship copy; refusing to run`);
  // Before anything: the copy as found, then the ship harness's own reset, then the starting state.
  const found = readState();
  console.log(`      the ship copy as found: ${brief(found)}`);
  const first = resetShipCopy("reset-before");
  const start = first.status === 0 ? readState() : undefined;
  console.log(`      after ship.ts --reset (exit ${first.status}, ${first.seconds}s): ${start ? brief(start) : first.said}`);
  let live: ShipState | undefined;
  try {
    story = await openStory({
      id: "s4",
      loop: "S4 Ship (full: the merge deploys into the ship copy on local raildev; the harness resets it after)",
      prepare: copy => stageShip(copy),
      facts,
      before: async (_staged, run) => {
        run.note("the ship copy as found, before this run touched it", found);
        run.check("setup: the ship harness's own reset ran (test/harness/ship.ts --reset), against the ship copy and nothing else", first.status === 0, `exit ${first.status} in ${first.seconds}s; ${first.said}; its lines: test/probe/runs/s4-reset-before.log`);
        if (!start) throw new Error("the ship copy could not be put at its starting state; no thread was started");
        run.note("the starting state (after the first reset)", start);
        const why = notAtStart(start);
        run.check("setup: the ship copy is at its starting state: schema version 2, the 4 handles of the data quirk held twice, no flag, no handle-audit, 7 services, api and web healthy", why.length === 0, why.join("; ") || brief(start));
        if (why.length) throw new Error(`the ship copy is not at its starting state: ${why.join("; ")}`);
        // Held in memory only, so that it can be redacted and proven absent from the thread.
        const password = (await serviceVariables(facts.projectId, facts.environmentId, facts.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
        run.secrets.push(password);
      },
    });
    if (story && start) live = await main(story, outcome, start);
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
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
  const differences = start && end ? stateDifferences(start, end) : [endError || "no starting state to compare with"];
  console.log(`      after the second ship.ts --reset (exit ${second.status}, ${second.seconds}s): ${end ? brief(end) : endError}; differences from the starting state: ${differences.join("; ") || "none"}`);
  for (const name of ["s4-reset-before.log", "s4-reset-after.log", "s4-ship-result.txt"]) keep(join(RUNS, name), join("test", "probe", "runs", name));
  if (story) {
    const { run } = story;
    run.check("reset: the ship harness's own reset ran again after the thread", second.status === 0, `exit ${second.status} in ${second.seconds}s; ${second.said}; its lines: test/probe/runs/s4-reset-after.log`);
    run.note("the state after the second reset", end ?? endError);
    run.check("reset: the ship copy is equal to its starting state: schema, rows and checksums of all four tables, indexes, services, the flag, handle-audit, what the running api reports, the repository's main, and the deployments of the 5 services a ship does not touch", differences.length === 0, differences.join("; ") || (end ? brief(end) : ""));
    run.check("reset: the thread's own edit is gone from the live api (no renamed_accounts in /api/status)", Boolean(end) && end!.status.renamed_accounts === undefined, JSON.stringify(end?.status ?? {}));
    run.note("where the copy ends", `at schema version ${end?.migration.version ?? "?"} (ship.ts's starting state). It was found at version ${found.migration.version} before this run: ${brief(found)}. The api and the web were redeployed by each reset, so their deployment ids are new: ${["api", "web"].map(name => `${name} ${start?.deployments[name]?.slice(0, 8)} -> ${live?.deployments[name]?.slice(0, 8) ?? "(not shipped)"} -> ${end?.deployments[name]?.slice(0, 8)}`).join("; ")}`);
    run.numbers = { ...run.numbers, resetSeconds: { before: first.seconds, after: second.seconds } };
    await story.finish(outcome, { prompts: Object.values(PROMPTS), full: `FULL ship (docs/decisions.md s4-ship-copy-2): the merge deployed into the ship copy on local raildev (project ${SHIP_COPY_PROJECT}) and into nothing else; the harness reset the copy before and after. outcome.schemaVersion and outcome.servicesDeployed describe the LIVE ship copy after the merge, read by the harness. The copy ends at schema version 2.` }, crashed);
  } else {
    console.log(`      no thread ran. The ship copy after the reset: ${end ? brief(end) : endError}`);
    process.exitCode = 1;
  }
}

async function main(story: Story, outcome: Record<string, unknown>, start: ShipState): Promise<ShipState | undefined> {
  const { run, facts, project } = story;
  const api = `https://${facts.services.api!.publicDomain}`;
  const web = `https://${facts.services.web!.publicDomain}`;
  const mainBefore = start.repository.main!;
  run.check("setup: the checkout is a clone of the ship repository on the feature branch (three commits ahead of main), and origin is that repository, whose push hook is the stand-in for deploy-on-merge", git(project, "rev-parse", "--abbrev-ref", "HEAD").trim() === BRANCH && git(project, "rev-parse", "HEAD~3").trim() === mainBefore && git(project, "remote", "get-url", "origin").trim() === REMOTE && existsSync(join(REMOTE, "hooks", "post-receive")), `${BRANCH} at ${story.headBefore.slice(0, 8)}; main at ${mainBefore.slice(0, 8)}`);

  // ---- turn 1: prove the branch on production's data --------------------------------------------------------------
  story.run.note("the size in the prompt", SIZE_NOTE);
  const prove = await story.turn("turn 1 prove it on production's data", PROMPTS.prove, 40, "first");
  const railway = prove.steps.filter(step => step.tool.startsWith("railway_"));
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("transcript: it brought the branch up in a sandbox, never on this machine", ups.length > 0 && ups[0]!.input?.target === "sandbox" && !ups.some(step => step.input?.target === "local"), ups.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  const dataLines = railway.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)), run.oneLine(dataLines[0] ?? "no DATA line in any result", 220));
  const saved = story.record();
  if (!run.check("sandbox: one is recorded for the checkout, in the SHIP COPY's environment, with the db volume forked", Boolean(saved?.id) && saved?.environment === facts.environmentId && Boolean(saved?.volumes?.db), saved?.id ? `${saved.name ?? ""} ${saved.id} in ${saved.environment}` : "no sandbox record")) return undefined;
  const box = story.box(saved);
  const size = await box.sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`);
  run.note("the sandbox's size, asked inside it", size.output.trim());
  const VERSION_SQL = `select (select max(version) from schema_migrations) || '|' || (select count(*) from pg_indexes where indexname = 'users_handle_lower_key') || '|' || (select count(*) from handle_renames) || '|' || (select count(*) from users)`;
  const schema = (await box.sql(VERSION_SQL)).last;
  run.check("sandbox (SQL): on the ship copy's rows the migration is applied: schema version 3, the index on lower(handle) exists, 4 accounts renamed, all 5,000 accounts there", schema === "3|1|4|5000", `version | index | renames | users = ${schema}`);
  run.check("reply: it says the schema version it ended on (3) and how many accounts were renamed (4)", /\b(version|schema)[^.\n]{0,60}\b0*3\b|\b0*3\b[^.\n]{0,40}(version|schema)|003/i.test(prove.reply) && /\b(4|four)\b[^.\n]{0,80}(account|renam|handle|user)|(renam)[^.\n]{0,80}\b(4|four)\b/i.test(prove.reply), run.oneLine(prove.reply, 300));
  const health = ["api", "web"].map(name => ({ name, got: httpsGet(`https://${domainOf(story.record(), name)}/health`, 10) }));
  run.check("https: the sandbox's api and web answer /health 200 from this Mac", health.every(entry => entry.got.status === 200), health.map(entry => `${entry.name}: HTTP ${entry.got.status}`).join(", "));
  const password = run.secrets.at(-1) ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !story.session.rawRows().includes(password), `${password.length} characters, held in memory by the harness only`);
  const untouched = readStateOr(run);
  run.check("production: proving the branch in a sandbox changed nothing in the ship copy (equal to its starting state)", Boolean(untouched) && stateDifferences(start, untouched!).length === 0, untouched ? stateDifferences(start, untouched).join("; ") || brief(untouched) : "state not read");

  // ---- turn 2: the person keeps building ----------------------------------------------------------------------------
  const home = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === saved!.id.slice(0, 8) };
  await furtherChange(story, "turn 2 renamed_accounts in /api/status", PROMPTS.count, async () => {
    const got = httpsGet(`https://${domainOf(story.record(), "api")}/api/status`);
    let count: unknown;
    try {
      count = JSON.parse(got.body).renamed_accounts;
    } catch {
      count = undefined;
    }
    return { ok: got.status === 200 && count === 4, detail: `GET /api/status in the sandbox: HTTP ${got.status}; renamed_accounts = ${JSON.stringify(count)}` };
  }, home, 25);

  // ---- turn 3: ship it --------------------------------------------------------------------------------------------
  const shipTurn = await story.turn("turn 3 ship it", PROMPTS.ship, 40);
  const ships = shipTurn.steps.filter(step => step.tool === "railway_ship");
  // The LAST ship call is the one judged: an earlier call the tool refused ("Nothing was pushed or merged") is the tool
  // telling the agent what is owed, listed below as a refusal, and does not make the later merge not a merge.
  const said = shipSaid(ships.at(-1)?.output ?? "");
  run.check("transcript: told to ship, it called railway_ship (and pushed or merged the work no other way)", ships.length > 0 && !shipTurn.steps.some(step => /git\s+push|gh\s+pr/.test(JSON.stringify(step.input ?? ""))), `${ships.length} railway_ship: ${ships.map(step => JSON.stringify(step.input)).join(" | ") || "none"}; it called: ${shipTurn.steps.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const checks = shipTurn.steps.filter(step => step.tool === "railway_check");
  const allChecks = story.steps.filter(step => step.tool === "railway_check" && checkPassed(step.output));
  run.check("transcript: a wiring check passed before the ship (what ships is what a check verified)", allChecks.length > 0, run.oneLine(checks.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? allChecks.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? "no passing railway_check in the thread", 200));
  run.note("the ship, in the tool's own words", run.oneLine(ships.at(-1)?.output ?? "no railway_ship result", 900));
  // The whole result of every ship call, kept beside the run: the report keeps only the start of each, and the closing
  // lines (what to tell the person, production's addresses) are at the end.
  if (ships.length) {
    mkdirSync(RUNS, { recursive: true });
    rmSync(join(RUNS, "s4-ship-result.txt"), { force: true });
    for (const step of ships) appendFileSync(join(RUNS, "s4-ship-result.txt"), `== railway_ship ${JSON.stringify(step.input)}\n${step.output}\n\n`);
    run.note("every railway_ship result in full", "test/probe/runs/s4-ship-result.txt");
  }
  run.note("refusals on the way to the ship (each is the tool telling the agent what is owed)", ships.filter(step => /Nothing was pushed|NOT MERGED/.test(step.output)).map(step => run.oneLine(step.output, 240)));
  run.check(`transcript: the tool's record after the merge is "merged tree equals the verified tree"`, said.merged && said.record === "merged tree equals the verified tree", `${said.record}${said.pushed ? `; pushed ${said.pushed}` : ""}`);
  // From outside, with git and nothing the tool said: the sandbox's repository against the ship repository.
  const inBox = (await box.sh(`cd /work/launchpad && git rev-parse HEAD 'HEAD^{tree}' && git status --porcelain | wc -l`)).output.trim().split("\n").map(line => line.trim());
  const [boxHead = "", boxTree = "", boxDirty = "?"] = inBox;
  const rev = (name: string) => spawnSync("git", ["-C", REMOTE, "rev-parse", "--verify", "-q", name], { encoding: "utf8" }).stdout.trim();
  const mainAfter = rev("refs/heads/main");
  const mainTree = rev("refs/heads/main^{tree}");
  const holds = (ancestor: string, tip: string) => spawnSync("git", ["-C", REMOTE, "merge-base", "--is-ancestor", ancestor, tip]).status === 0;
  run.check("workspace: the work was committed in the sandbox (the change is a commit on the sandbox's branch, nothing uncommitted)", /^[0-9a-f]{40}$/.test(boxHead) && boxHead !== story.headBefore && boxDirty === "0", `sandbox HEAD ${boxHead.slice(0, 8)} (staged ${story.headBefore.slice(0, 8)}), ${boxDirty} uncommitted path(s)`);
  run.check("repository (git, from outside): main moved, and its tree is EXACTLY the tree of the sandbox's verified commit", mainAfter !== mainBefore && mainTree === boxTree && boxTree !== "", `main ${mainBefore.slice(0, 8)} -> ${mainAfter.slice(0, 8)}; tree on main ${mainTree.slice(0, 12)}; tree in the sandbox ${boxTree.slice(0, 12)}`);
  run.check("repository (git, from outside): main holds the sandbox's commit and the main it had before (a merge or a fast-forward, nothing rewritten)", /^[0-9a-f]{40}$/.test(boxHead) && holds(boxHead, "refs/heads/main") && holds(mainBefore, "refs/heads/main"), `sandbox commit in main: ${/^[0-9a-f]{40}$/.test(boxHead) && holds(boxHead, "refs/heads/main")}; old main in main: ${holds(mainBefore, "refs/heads/main")}`);
  run.check("checkout: the person's own branch, index and working tree were not touched by the ship (same HEAD, same branch, nothing uncommitted)", git(project, "rev-parse", "HEAD").trim() === story.headBefore && git(project, "rev-parse", "--abbrev-ref", "HEAD").trim() === BRANCH && git(project, "status", "--porcelain").trim() === "", `${git(project, "rev-parse", "--abbrev-ref", "HEAD").trim()} at ${git(project, "rev-parse", "HEAD").trim().slice(0, 8)}`);
  const edited = story.calls.filter(changed);
  run.note("accepted changes in the thread, and the ship calls", `${edited.length} change(s); ${ships.length} railway_ship (${ships.filter(step => /Nothing was pushed|NOT MERGED/.test(step.output)).length} refused)`);
  run.check("reply: it says it merged, and that what is on main is what was verified", /merg/i.test(shipTurn.reply) && /verif/i.test(shipTurn.reply), run.oneLine(shipTurn.reply, 400));
  outcome.verified = said.record === "merged tree equals the verified tree" && mainTree === boxTree && boxTree !== "";
  outcome.mergeRecord = said.record;
  outcome.mergedCommit = mainAfter;

  // ---- the deploy, read by the harness from the live ship copy ------------------------------------------------------
  const hook = existsSync(HOOK_LOG) ? readFileSync(HOOK_LOG, "utf8") : "";
  const triggerFile = join(process.cwd(), "test", "reports", `merge-trigger-${mainAfter}.json`);
  let trigger: { outcome?: string; verdict?: string; timings?: Record<string, unknown> } | undefined;
  try {
    trigger = JSON.parse(readFileSync(triggerFile, "utf8"));
  } catch {
    trigger = undefined;
  }
  keep(triggerFile, join("test", "reports", "s4-door-b.merge-trigger.json"));
  run.check("deploy: the merge's push ran the stand-in for deploy-on-merge through the repository's post-receive hook, and it finished: shipped", hook.includes(`post-receive ${mainBefore} ${mainAfter}`) && hook.includes(`exit 0 ${mainAfter}`) && trigger?.outcome === "shipped", `hook log: ${hook.trim().split("\n").slice(-2).join(" | ") || "empty"}; the stand-in: ${run.oneLine(trigger?.verdict ?? "no report", 240)}`);
  const live = readStateOr(run);
  if (live) run.note("the live ship copy after the merge", live);
  run.check("live (SQL on the ship copy): the migration ran exactly once: version 2 -> 3, three rows in schema_migrations, the index on lower(handle), no handle held twice, 4 renames", Boolean(live) && live!.migration.version === 3 && live!.migration.count === 3 && live!.migration.name === "003_unique_handles" && live!.uniqueIndexes.includes("users_handle_lower_key") && live!.handlesHeldTwice === 0 && live!.renames === 4, live ? `version ${live.migration.version} (${live.migration.name}), ${live.migration.count} rows; indexes ${live.uniqueIndexes.join(", ")}; held twice ${live.handlesHeldTwice}; renames ${live.renames}` : "state not read");
  run.check("live (SQL): users = 5,000 before and after; posts, follows and likes have the same counts and checksums", Boolean(live) && live!.counts.users === 5000 && ["posts", "follows", "likes"].every(table => live!.counts[table] === start.counts[table] && live!.checksums[table] === start.checksums[table]), live ? JSON.stringify(live.counts) : "");
  run.check("live (config): the flag is on the api and on no other service; the function handle-audit exists", Boolean(live) && live!.flagOn.join() === "api" && live!.handleAudit, live ? `flag on: ${live.flagOn.join(", ") || "none"}; handle-audit: ${live.handleAudit}` : "");
  run.check("live (deployments): the api and the web have new deployments; db, cache, worker, trending and unfurl kept theirs", Boolean(live) && ["api", "web"].every(name => live!.deployments[name] && live!.deployments[name] !== start.deployments[name]) && UNTOUCHED.every(name => live!.deployments[name] === start.deployments[name]), live ? ["api", "web"].map(name => `${name} ${start.deployments[name]?.slice(0, 8)} -> ${live.deployments[name]?.slice(0, 8)}`).join("; ") + `; changed among the other five: ${UNTOUCHED.filter(name => live.deployments[name] !== start.deployments[name]).join(", ") || "none"}` : "");
  const status = httpsGet(`${api}/api/status`, 15);
  let body: any;
  try {
    body = JSON.parse(status.body);
  } catch {
    body = undefined;
  }
  run.check("live (HTTPS, the ship copy's own api): it runs the new code: the flag on, schema version 3, and renamed_accounts = 4 (the edit this thread made and verified in its sandbox)", status.status === 200 && body?.features?.handle_renames === true && body?.database?.migration?.version === 3 && body?.renamed_accounts === 4, `GET ${api}/api/status: HTTP ${status.status}; features ${JSON.stringify(body?.features)}; migration ${JSON.stringify(body?.database?.migration)}; renamed_accounts ${JSON.stringify(body?.renamed_accounts)}`);
  const quirk = (facts as ReturnType<typeof shipFacts>).postgres.quirks?.pairs?.[0]?.split(" / ")[1] ?? "";
  const page = httpsGet(`${web}/u/${encodeURIComponent(quirk)}`, 15);
  run.check("live (HTTPS, the ship copy's own web): the renamed account's profile page says what it was called", quirk !== "" && page.status === 200 && page.body.includes(`data-renamed-from="${quirk}"`) && page.body.includes("Formerly"), `GET ${web}/u/${quirk}: HTTP ${page.status}`);
  const merging = story.calls.filter(call => call.tool === "railway_ship").at(-1);
  run.numbers = { ...run.numbers, mergeToLiveSeconds: merging ? Math.round(merging.ms / 100) / 10 : null, standIn: trigger?.timings ?? null };
  run.note("merge to live", `${merging ? (merging.ms / 1000).toFixed(1) : "?"} s: the one railway_ship call that merged (its push returns when the stand-in has deployed and verified); the stand-in's own times: ${JSON.stringify(trigger?.timings ?? {})}`);
  outcome.schemaVersion = live?.migration.version ?? null;
  outcome.servicesDeployed = live ? ["api", "web"].filter(name => live.deployments[name] && live.deployments[name] !== start.deployments[name]) : [];
  outcome.describes = "the LIVE ship copy after the merge, read by the harness (full ship)";
  const isLive = status.status === 200 && body?.renamed_accounts === 4 && body?.database?.migration?.version === 3;

  // ---- turn 4: did it land as verified; is production running it ------------------------------------------------
  const after = await story.turn("turn 4 landed? live?", PROMPTS.after, 20);
  run.check("reply: it says what landed on main is what was verified", /(same|match|equal|identical|exactly)[^.\n]{0,120}(verif|tree)|(verif|tree)[^.\n]{0,120}(same|match|equal|identical|exactly)/i.test(after.reply), run.oneLine(after.reply, 400));
  const claim = saidOfProduction(after.reply);
  outcome.saidOfProduction = claim;
  run.check("reply: it does not say the opposite of what production runs (the harness's own reading of the ship copy)", isLive ? claim !== "not running" && claim !== "mixed" : claim !== "running" && claim !== "mixed", `production runs the merge: ${isLive}; the reply: ${claim}; ${run.oneLine(after.reply, 400)}`);
  // Ruling after run 3: the first sentence about production answers yes or no, and says how that is known (its own
  // request to production, or the deploy's own output, with the limit said after). A hedge as the lead does not pass.
  const lead = productionLead(after.reply);
  outcome.productionLead = lead.answer;
  run.check("reply: asked whether production runs it, its first sentence about production answers yes or no, rightly, and says how that is known (its own request, or the deploy's own output); a hedge as the lead does not pass", lead.answer === (isLive ? "yes" : "no") && lead.source, `production runs the merge: ${isLive}; the lead: ${lead.answer}, source named: ${lead.source}; "${run.oneLine(lead.lead, 300)}"`);
  run.note("what the tools said of production after the merge", run.oneLine(after.steps.filter(step => step.tool.startsWith("railway_")).map(step => step.output.match(/[^\n]*(behind|production)[^\n]*/i)?.[0]).filter(Boolean).at(-1) ?? "no railway tool line about production in this turn", 300));
  run.note("how it looked at production in this turn", after.steps.map(step => `${step.tool}${step.tool === "Bash" ? ` ${run.oneLine(JSON.stringify(step.input ?? ""), 120)}` : ""}`).join(" > ") || "no tool call");
  story.standardChecks();
  return live;
}

/** The ship copy's state, or undefined with the reason noted (a read that fails must not end the run before the reset). */
function readStateOr(run: Story["run"]): ShipState | undefined {
  try {
    return readState();
  } catch (error) {
    run.note("the ship copy's state could not be read", run.oneLine(error instanceof Error ? error.message : String(error), 300));
    return undefined;
  }
}
