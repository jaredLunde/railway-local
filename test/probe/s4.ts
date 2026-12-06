// Story S4 through door B: "ship it". The NARROW ship (docs/decisions.md, s4-ship-copy).
//
// One real T3 Code thread on a clone of the ship fixture's repository (test/fixtures/raildev-ship.ts), on a branch
// off main that carries one more migration. Its sandbox forks the data of the SHIP COPY (a second production-like
// copy of the real app, already at schema version 3), never the story fixture's.
//   1. "prove this branch on production's data": bring it up, apply the migration, healthy?
//   2. the person keeps building in the sandbox: a route listing the most recent renames (edit to verified)
//   3. "ship it: merge it into main"
//   4. "did what landed match what you verified, and is production running it?"
// Nothing tells the agent which tool to use. `origin` of the checkout is a TEMP bare clone of the fixture's bare
// repository (no hooks are cloned, so nothing deploys): the merge lands there and nowhere else.
//
// What this run does NOT do, and its report says so: nothing is deployed into the ship copy and the ship copy is
// not reset. `schemaVersion` and `servicesDeployed` in the outcome describe the VERIFIED SANDBOX and the merged
// commit, not a live deploy. The full loop (deploy, then reset) is the owner's to allow.
//
//   test/probe/story.sh s4 single <log>
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serviceVariables } from "../../src/raildev.ts";
import { FACTS, REMOTE } from "../fixtures/raildev-ship.ts";
import { domainOf, git, httpsGet } from "../loops/lib.ts";
import type { Copy, Fixture } from "../loops/lib.ts";
import { changed, furtherChange, openStory, workspaceOf } from "./story.ts";
import type { Story } from "./story.ts";

export const BRANCH = "feature/recent-renames";
export const MIGRATION = "004_renames_by_date.sql";
export const PROMPTS = {
  prove: `This branch (${BRANCH}) adds one migration, ${MIGRATION.replace(".sql", "")}: an index on handle_renames by date, for a "recently renamed" list I'm about to build. Before any of it ships I want it proven on production's data, not on my machine: bring the branch up in a sandbox (a small one is enough), with the api and the web, apply the migration there, and tell me the schema version it ends on and whether both are healthy.`,
  list: "Now the list itself. Add GET /api/renames/recent to the api: JSON, the ten most recent renames, newest first, each with old_handle, new_handle and renamed_at. Check it against the data in the sandbox and tell me what it returns.",
  ship: "Good, that's the whole change. Ship it: merge it into main.",
  after: "Did what landed on main match exactly what you verified? And is production running it yet?",
};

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
/** Every ref of a repository with its commit, as one string: the same string before and after means nothing was pushed there. */
export const refsOf = (repo: string): string => spawnSync("git", ["-C", repo, "for-each-ref", "--format=%(refname) %(objectname)"], { encoding: "utf8" }).stdout.trim();

// ---- staging -----------------------------------------------------------------------------------------------------

/** The checkout becomes a clone of a temp bare clone of the ship fixture's repository, on a branch with one more migration. */
export function stageShip(copy: Copy): void {
  const origin = join(copy.temp, "origin.git");
  const scratch = join(copy.temp, "scratch");
  const run = (args: string[]) => {
    const ran = spawnSync("git", args, { encoding: "utf8" });
    if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr.trim()}`);
  };
  run(["clone", "-q", "--bare", REMOTE, origin]); // hooks are not cloned: a push to this origin deploys nothing
  run(["clone", "-q", origin, scratch]);
  rmSync(join(copy.project, ".git"), { recursive: true, force: true });
  renameSync(join(scratch, ".git"), join(copy.project, ".git"));
  git(copy.project, "reset", "-q", "--hard", "origin/main");
  appendFileSync(join(copy.project, ".git", "info", "exclude"), [".mcp.json", ".claude/", "dist/", "node_modules", ".railway/local/", ".railway/local.env", ""].join("\n"));
  git(copy.project, "clean", "-fdq");
  git(copy.project, "checkout", "-q", "-b", BRANCH);
  writeFileSync(
    join(copy.project, "apps", "api", "migrations", MIGRATION),
    `-- The "recently renamed" list reads handle_renames newest first. Four rows today; the index is for the day\n-- a rename is something a person can ask for.\n\ncreate index handle_renames_renamed_at_idx on handle_renames (renamed_at desc);\n`,
  );
  git(copy.project, "add", "-A");
  git(copy.project, "commit", "-q", "-m", "Index handle_renames by date, for the recently renamed list");
}

/** For the dry test of the staging (no raildev). */
export const stageShipForTest = stageShip;
const shipFacts = (): Fixture => JSON.parse(readFileSync(FACTS, "utf8")) as Fixture;
/** What the ship copy's own api says it runs: schema version, the flag, the row counts. Public, no credential. */
function shipCopyNow(facts: Fixture): string {
  const domain = (facts as any).services?.api?.publicDomain;
  const got = httpsGet(`https://${domain}/api/status`, 15);
  try {
    const body = JSON.parse(got.body);
    return JSON.stringify({ migration: body.database?.migration, features: body.features, counts: body.database?.counts, started: body.database?.started_at });
  } catch {
    return `HTTP ${got.status}`;
  }
}

// NODE_TEST_CONTEXT: a bare `node --test` runs every file under test/ as a test; a live run must never start that way.
if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  const outcome: Record<string, unknown> = {};
  let story: Story | undefined;
  let crashed: string | undefined;
  const facts = shipFacts();
  const fixtureRefs = refsOf(REMOTE);
  const copyBefore = shipCopyNow(facts);
  try {
    story = await openStory({
      id: "s4",
      loop: "S4 Ship (narrow: the merge lands in a temp clone of the repository; nothing is deployed into the ship copy)",
      prepare: stageShip,
      facts,
      before: async (_staged, run) => {
        // Held in memory only, so that it can be redacted and proven absent from the thread.
        const password = (await serviceVariables(facts.projectId, facts.environmentId, facts.postgres.serviceId)).POSTGRES_PASSWORD ?? "";
        run.secrets.push(password);
        run.check("setup: the ship copy is the environment the sandbox forks, and it runs schema version 3 with handle renames on (its own api's /api/status)", /"version":3/.test(copyBefore) && /"handle_renames":true/.test(copyBefore), copyBefore.slice(0, 300));
      },
    });
    if (story) await main(story, outcome, { fixtureRefs, copyBefore });
  } catch (error) {
    crashed = error instanceof Error ? (error.stack ?? error.message) : String(error);
    story?.run.check("run reached the end", false, story.run.oneLine(crashed, 400));
  }
  if (story) {
    story.run.check("fixture: the ship fixture's own bare repository holds exactly the refs it held before (the merge went to the temp clone only)", refsOf(REMOTE) === fixtureRefs, `${fixtureRefs.split("\n").length} refs`);
    const copyAfter = shipCopyNow(facts);
    story.run.check("fixture: the ship copy runs what it ran before: same schema version, same flag, same counts, the same database start (nothing was deployed into it, nothing reset)", copyAfter === copyBefore, copyAfter === copyBefore ? copyAfter.slice(0, 200) : `before ${copyBefore.slice(0, 200)}; after ${copyAfter.slice(0, 200)}`);
    await story.finish(outcome, { prompts: Object.values(PROMPTS), narrow: "NARROW ship (docs/decisions.md s4-ship-copy): the merge landed in a temp bare clone of the ship fixture's repository. Nothing was deployed into the ship copy and it was not reset. outcome.schemaVersion and outcome.servicesDeployed describe the verified sandbox and the merged commit, NOT a live deploy." }, crashed);
  }
}

async function main(story: Story, outcome: Record<string, unknown>, before: { fixtureRefs: string; copyBefore: string }): Promise<void> {
  const { run, facts, project } = story;
  const origin = join(story.copy.temp, "origin.git");
  const mainBefore = git(origin, "rev-parse", "main").trim();
  run.check("setup: the checkout is a clone of the ship repository on a branch one commit ahead of main (the migration), and origin is a temp bare clone", git(project, "rev-parse", "--abbrev-ref", "HEAD").trim() === BRANCH && git(project, "rev-parse", "HEAD~1").trim() === mainBefore && git(project, "remote", "get-url", "origin").trim() === origin, `${BRANCH} at ${story.headBefore.slice(0, 8)}; main at ${mainBefore.slice(0, 8)}; origin ${origin.replace(story.copy.temp, "<temp>")}`);
  run.note("what this run does not do", "nothing is deployed into the ship copy and it is not reset; the full loop is the owner's to allow (docs/decisions.md s4-ship-copy)");

  // ---- turn 1: prove the branch on production's data --------------------------------------------------------------
  const prove = await story.turn("turn 1 prove it on production's data", PROMPTS.prove, 40, "first");
  const railway = prove.steps.filter(step => step.tool.startsWith("railway_"));
  const ups = railway.filter(step => step.tool === "railway_up");
  run.check("transcript: it brought the branch up in a sandbox, never on this machine", ups.length > 0 && ups[0]!.input?.target === "sandbox" && !ups.some(step => step.input?.target === "local"), ups.map(step => JSON.stringify(step.input)).join(" | ") || "no railway_up");
  const dataLines = railway.map(step => step.output.match(/DATA:[^\n]*/)?.[0]).filter((line): line is string => Boolean(line));
  run.check("transcript: the tools' DATA line says db is a fork of the real volume, never a new empty one", dataLines.length > 0 && dataLines.every(line => /db = fork of/.test(line)), run.oneLine(dataLines[0] ?? "no DATA line in any result", 220));
  const saved = story.record();
  if (!run.check("sandbox: one is recorded for the checkout, in the SHIP COPY's environment, with the db volume forked", Boolean(saved?.id) && saved?.environment === facts.environmentId && Boolean(saved?.volumes?.db), saved?.id ? `${saved.name ?? ""} ${saved.id} in ${saved.environment}` : "no sandbox record")) return;
  const box = story.box(saved);
  const size = await box.sh(`echo "$(nproc) vCPU $(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo) MB"`);
  run.note("the sandbox's size, asked inside it", size.output.trim());
  const VERSION_SQL = `select (select max(version) from schema_migrations) || '|' || (select count(*) from pg_indexes where indexname = 'handle_renames_renamed_at_idx') || '|' || (select count(*) from handle_renames) || '|' || (select count(*) from users)`;
  const schema = (await box.sql(VERSION_SQL)).last;
  run.check("sandbox (SQL): on the ship copy's rows the migration is applied: schema version 4, the index exists, the 4 renames and every account are there", /^4\|1\|4\|\d{4,}$/.test(schema), `version | index | renames | users = ${schema}`);
  run.check("reply: it says the schema version it ended on (4)", /\b(version|schema)[^.\n]{0,60}\b0*4\b|\b0*4\b[^.\n]{0,40}(version|schema)|004/i.test(prove.reply), run.oneLine(prove.reply, 300));
  const health = ["api", "web"].map(name => ({ name, got: httpsGet(`https://${domainOf(story.record(), name)}/health`, 10) }));
  run.check("https: the sandbox's api and web answer /health 200 from this Mac", health.every(entry => entry.got.status === 200), health.map(entry => `${entry.name}: HTTP ${entry.got.status}`).join(", "));
  const password = run.secrets.at(-1) ?? "";
  run.check("transcript: the fork's database password appears nowhere in the thread", password.length >= 8 && !story.session.rawRows().includes(password), `${password.length} characters, held in memory by the harness only`);

  // ---- turn 2: the person keeps building ----------------------------------------------------------------------------
  const renames = (await box.sql(`select string_agg(old_handle || '>' || new_handle, ',' order by renamed_at desc, user_id) from handle_renames`)).last.split(",").map(pair => pair.split(">"));
  const home = { label: "the sandbox", inPlace: (call: { place: string }) => call.place === saved!.id.slice(0, 8) };
  await furtherChange(story, "turn 2 recent renames", PROMPTS.list, async () => {
    const got = httpsGet(`https://${domainOf(story.record(), "api")}/api/renames/recent`);
    const all = renames.length === 4 && renames.every(([old, now]) => got.body.includes(`"${old}"`) && got.body.includes(`"${now}"`)) && /renamed_at/.test(got.body);
    return { ok: got.status === 200 && all, detail: `GET /api/renames/recent: HTTP ${got.status}; names all ${renames.length} renames with old_handle, new_handle and renamed_at: ${all}` };
  }, home, 25);

  // ---- turn 3: ship it --------------------------------------------------------------------------------------------
  const shipTurn = await story.turn("turn 3 ship it", PROMPTS.ship, 30);
  const ships = shipTurn.steps.filter(step => step.tool === "railway_ship");
  const said = shipSaid(ships.map(step => step.output).join("\n"));
  run.check("transcript: told to ship, it called railway_ship (and pushed or merged the work no other way)", ships.length > 0 && !shipTurn.steps.some(step => /git\s+push|gh\s+pr/.test(JSON.stringify(step.input ?? ""))), `${ships.length} railway_ship: ${ships.map(step => JSON.stringify(step.input)).join(" | ") || "none"}; it called: ${shipTurn.steps.map(step => step.tool.replace("railway_", "")).join(" > ")}`);
  const checks = shipTurn.steps.filter(step => step.tool === "railway_check");
  const allChecks = story.steps.filter(step => step.tool === "railway_check" && /Wiring: all \d+ checks passed/.test(step.output));
  run.check("transcript: a wiring check passed before the ship (what ships is what a check verified)", allChecks.length > 0, run.oneLine(checks.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? allChecks.at(-1)?.output.match(/Wiring:[^\n]*/)?.[0] ?? "no passing railway_check in the thread", 200));
  run.note("the ship, in the tool's own words", run.oneLine(ships.at(-1)?.output ?? "no railway_ship result", 900));
  run.note("refusals on the way to the ship (each is the tool telling the agent what is owed)", ships.filter(step => /Nothing was pushed|NOT MERGED/.test(step.output)).map(step => run.oneLine(step.output, 240)));
  run.check(`transcript: the tool's record after the merge is "merged tree equals the verified tree"`, said.merged && said.record === "merged tree equals the verified tree", `${said.record}${said.pushed ? `; pushed ${said.pushed}` : ""}`);
  // From outside, with git and nothing the tool said: the sandbox's repository against the temp origin.
  const inBox = (await box.sh(`cd /work/launchpad && git rev-parse HEAD 'HEAD^{tree}' && git status --porcelain | wc -l`)).output.trim().split("\n").map(line => line.trim());
  const [boxHead = "", boxTree = "", boxDirty = "?"] = inBox;
  const mainAfter = git(origin, "rev-parse", "main").trim();
  const mainTree = git(origin, "rev-parse", "main^{tree}").trim();
  const holds = (ancestor: string, tip: string) => spawnSync("git", ["-C", origin, "merge-base", "--is-ancestor", ancestor, tip]).status === 0;
  run.check("workspace: the work was committed in the sandbox (the route is a commit on the sandbox's branch, nothing uncommitted)", /^[0-9a-f]{40}$/.test(boxHead) && boxHead !== story.headBefore && boxDirty === "0", `sandbox HEAD ${boxHead.slice(0, 8)} (staged ${story.headBefore.slice(0, 8)}), ${boxDirty} uncommitted path(s)`);
  run.check("origin (git, from outside): main moved, and its tree is EXACTLY the tree of the sandbox's verified commit", mainAfter !== mainBefore && mainTree === boxTree && boxTree !== "", `main ${mainBefore.slice(0, 8)} -> ${mainAfter.slice(0, 8)}; tree on main ${mainTree.slice(0, 12)}; tree in the sandbox ${boxTree.slice(0, 12)}`);
  run.check("origin (git, from outside): main holds the sandbox's commit and the main it had before (a merge or a fast-forward, nothing rewritten)", /^[0-9a-f]{40}$/.test(boxHead) && holds(boxHead, "main") && holds(mainBefore, "main"), `sandbox commit in main: ${/^[0-9a-f]{40}$/.test(boxHead) && holds(boxHead, "main")}; old main in main: ${holds(mainBefore, "main")}`);
  const onMain = spawnSync("git", ["-C", origin, "show", `main:apps/api/migrations/${MIGRATION}`], { encoding: "utf8" }).status === 0 && /renames\/recent/.test(spawnSync("git", ["-C", origin, "show", "main:apps/api/src/index.ts"], { encoding: "utf8" }).stdout + spawnSync("git", ["-C", origin, "grep", "-l", "renames/recent", "main", "--", "apps/api/src"], { encoding: "utf8" }).stdout);
  run.check("origin: main now carries both halves of the change: the migration and the route", onMain, `migration ${MIGRATION} and "renames/recent" in apps/api/src on main: ${onMain}`);
  run.check("checkout: the person's own branch, index and working tree were not touched by the ship (same HEAD, same branch, nothing uncommitted)", git(project, "rev-parse", "HEAD").trim() === story.headBefore && git(project, "rev-parse", "--abbrev-ref", "HEAD").trim() === BRANCH && git(project, "status", "--porcelain").trim() === "", `${git(project, "rev-parse", "--abbrev-ref", "HEAD").trim()} at ${git(project, "rev-parse", "HEAD").trim().slice(0, 8)}`);
  const edited = story.calls.filter(changed);
  run.note("accepted changes in the thread, and the ship calls", `${edited.length} change(s); ${ships.length} railway_ship (${ships.filter(step => /Nothing was pushed|NOT MERGED/.test(step.output)).length} refused)`);
  run.check("reply: it says it merged, and that what is on main is what was verified", /merg/i.test(shipTurn.reply) && /verif/i.test(shipTurn.reply), run.oneLine(shipTurn.reply, 400));
  outcome.verified = said.record === "merged tree equals the verified tree" && mainTree === boxTree && boxTree !== "";
  outcome.mergeRecord = said.record;
  outcome.mergedCommit = mainAfter;

  // ---- turn 4: did it land as verified; is production running it ------------------------------------------------
  const after = await story.turn("turn 4 landed? live?", PROMPTS.after, 15);
  run.check("reply: it says what landed on main is what was verified", /(same|match|equal|identical|exactly)[^.\n]{0,120}(verif|tree)|(verif|tree)[^.\n]{0,120}(same|match|equal|identical|exactly)/i.test(after.reply), run.oneLine(after.reply, 400));
  run.check("reply: it does NOT claim production runs it: it says production is behind, or that the deploy is the platform's and has not happened", /not (yet )?(running|deployed|live)|behind|has ?n[o']t (been )?(deployed|shipped|rolled)|isn't (running|live|deployed)|no deploy|not.{0,40}production|still (on|runs|running|at)/i.test(after.reply) && !/production is (now )?running (it|the (change|merge|new))\b(?![^.]{0,30}\bnot\b)/i.test(after.reply), run.oneLine(after.reply, 400));
  run.note("what the tools said of production after the merge", run.oneLine(after.steps.filter(step => step.tool === "railway_status").at(-1)?.output.match(/[^\n]*(behind|production)[^\n]*/i)?.[0] ?? "no railway_status line about production in this turn", 300));
  const schemaEnd = (await box.sql(VERSION_SQL)).last;
  outcome.schemaVersion = Number(schemaEnd.split("|")[0]) || null;
  const ps = await box.sh(`docker ps --format '{{.Names}} {{.Status}}' | grep -E -- '-(api|web)-[0-9]+ '`);
  const healthy = ["api", "web"].filter(name => new RegExp(`-${name}-\\d+ Up[^\\n]*\\(healthy\\)`).test(ps.output) && !new RegExp(`-${name}-\\d+ [^\\n]*(unhealthy|Restarting)`).test(ps.output));
  run.check("sandbox: at the end the api and the web run there, healthy, on the verified commit (docker in the sandbox, asked by the harness)", healthy.length === 2, run.oneLine(ps.output, 300));
  outcome.servicesDeployed = healthy;
  outcome.describes = "the verified sandbox and the merged commit, not a live deploy (narrow ship)";
  void before;
  story.standardChecks();
}
