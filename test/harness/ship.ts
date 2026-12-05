// The ship loop (storyboard S4), proven on raildev with real runs.
//
// On Railway, shipping is the merge: when `main` moves the platform deploys the
// services from the repository; the environment is synced from the IaC file by
// `railway config apply` (run by CI on merge: Backboard does not read .railway/
// on a push). raildev has no GitHub integration and cannot deploy an image it
// built, so here a `git push` to a local bare repository runs a test stand-in
// (test/harness/merge-trigger.ts) from the repository's post-receive hook.
//
//   node --experimental-strip-types test/harness/ship.ts            the whole proof (resets the ship environment first if it already shipped)
//   node --experimental-strip-types test/harness/ship.ts --reset    only put the ship environment back to `main` as first deployed
//
// Needs: raildev up, RLOCAL_RAILDEV_ROOT (defaults to ~/Code/monorepo), psql, the
// ship environment (test/fixtures/raildev-ship.ts create). Report: test/reports/ship.json.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clientFor, fetchEnvironment } from "../../src/environment.ts";
import type { EnvironmentFacts } from "../../src/environment.ts";
import * as app from "../fixtures/raildev-launchpad-app.ts";
import { BROKEN_BRANCH, CLONE, FACTS, FEATURE_BRANCH, FLAG, REMOTE, SHIP_TMP, buildRepo, git, useShipFixture } from "../fixtures/raildev-ship.ts";
import { Browser, findChrome } from "../t3/cdp.ts";
import { REPO, RLOCAL, Report, seconds } from "./lib.ts";
import { mergeTrigger, readData } from "./merge-trigger.ts";
import type { DataFacts, TriggerReport } from "./merge-trigger.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TRIGGER = join(HERE, "merge-trigger.ts");
const REPORTS = join(REPO, "test", "reports");
const SHOTS = join(REPO, "docs", "shots");
const HOOK_LOG = join(SHIP_TMP, "hook-runs.log");
const SNAPSHOT = join(SHIP_TMP, "snapshot-before.json");
const NODE = [process.execPath, "--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

useShipFixture();

interface Live {
  facts: EnvironmentFacts;
  deployments: Record<string, string | undefined>;
  /** Variable names per service, as the environment config has them. Names only. */
  variables: Record<string, string[]>;
}

async function readLive(target: app.Facts): Promise<Live> {
  const client = await clientFor("raildev");
  const facts = await fetchEnvironment({ project: target.projectId, environment: target.environmentId }, client.gql, client.endpoint);
  return {
    facts,
    deployments: Object.fromEntries(facts.services.map(service => [service.name, (service.latest ?? service.deployed)?.id])),
    variables: Object.fromEntries(facts.services.map(service => [service.name, Object.keys(service.config.variables ?? {}).sort()])),
  };
}

const json = (url: string): any => {
  const answer = app.httpGet(url);
  try {
    return { status: answer.status, body: JSON.parse(answer.body) };
  } catch {
    return { status: answer.status, body: null };
  }
};

/** The hook a push to `main` runs: the stand-in for the platform's push webhook. */
function installHook(): void {
  const hook = join(REMOTE, "hooks", "post-receive");
  writeFileSync(
    hook,
    `#!/bin/sh
# STAND-IN for Railway's push webhook (Backboard: POST /webhook/github -> handlePush -> deploy),
# plus the CI step that runs \`railway config apply\` on merge. See test/harness/merge-trigger.ts.
while read old new ref; do
  [ "$ref" = "refs/heads/main" ] || continue
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) post-receive $old $new" >> ${JSON.stringify(HOOK_LOG)}
  ${NODE.map(part => JSON.stringify(part)).join(" ")} ${JSON.stringify(TRIGGER)} --repo "$PWD" --before "$old" --after "$new" --report ${JSON.stringify(REPORTS)}/merge-trigger-"$new".json
  code=$?
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) exit $code $new" >> ${JSON.stringify(HOOK_LOG)}
done
`,
  );
  chmodSync(hook, 0o755);
}

function push(): { out: string; ms: number; status: number } {
  const started = performance.now();
  const run = spawnSync("git", ["push", "origin", "main"], { cwd: CLONE, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, maxBuffer: 64 * 1024 * 1024, timeout: 3_000_000 });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  process.stdout.write(out.replace(/^/gm, "      "));
  return { out, ms: performance.now() - started, status: run.status ?? 1 };
}

const triggerReport = (sha: string): TriggerReport | undefined => {
  const file = join(REPORTS, `merge-trigger-${sha}.json`);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as TriggerReport) : undefined;
};

const IDENTITY = { GIT_AUTHOR_NAME: "Mara Lindqvist", GIT_AUTHOR_EMAIL: "mara@launchpad.example", GIT_COMMITTER_NAME: "Mara Lindqvist", GIT_COMMITTER_EMAIL: "mara@launchpad.example" };

/**
 * Puts the ship environment back to what `main` first deployed, so the proof can run again: the migration's
 * effects are reversed from its own record (handle_renames), then the base commit's IaC file is applied.
 */
async function reset(target: app.Facts, base: string): Promise<string> {
  const data = await readData(target);
  const steps: string[] = [];
  if (data.migration.version >= 3 || data.renames) {
    await app.psql(
      target,
      target.postgres!,
      `begin;
       drop index if exists users_handle_lower_key;
       update users set handle = renames.old_handle from handle_renames renames where users.id = renames.user_id;
       drop table if exists handle_renames;
       delete from schema_migrations where version >= 3;
       commit;`,
    );
    steps.push("reversed migration 003 from handle_renames");
  }
  const result = await mergeTrigger({ repo: REMOTE, before: base, after: base });
  steps.push(`applied the base commit's IaC file: ${result.outcome}`);
  return steps.join("; ");
}

async function screenshot(browser: Browser, url: string, file: string): Promise<string> {
  await browser.goto(url);
  await sleep(1500);
  const text = await browser.evaluate<string>(`document.querySelector("main")?.innerText ?? document.body.innerText`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await browser.screenshot());
  return text;
}

async function main(): Promise<void> {
  const report = new Report("raildev");
  const target = app.readFacts();
  if (!target?.postgres) throw new Error(`No seeded ship environment recorded (${FACTS}); run: node --experimental-strip-types test/fixtures/raildev-ship.ts create`);
  const api = `https://${target.services!.api!.publicDomain}`;
  const web = `https://${target.services!.web!.publicDomain}`;
  const timings: Record<string, unknown> = {};
  const story: Record<string, unknown> = { target: { project: target.projectName, projectId: target.projectId, environmentId: target.environmentId, api, web } };

  // ------------------------------------------------------------ a real git history
  rmSync(HOOK_LOG, { force: true });
  const repo = buildRepo();
  installHook();
  story.repository = repo;

  const already = await readData(target);
  const liveNow = await readLive(target);
  if (process.argv.includes("--reset") || already.migration.version !== 2 || liveNow.variables.api?.includes(FLAG) || "handle-audit" in liveNow.deployments) {
    console.log(`\nThe ship environment is not at main's first deploy (schema version ${already.migration.version}); resetting it`);
    console.log(`  ${await reset(target, repo.base)}`);
    if (process.argv.includes("--reset")) return;
  }

  const chrome = findChrome();
  const browser = chrome ? await Browser.launch(chrome, { width: 1180, height: 820 }) : undefined;
  if (browser) await browser.send("Security.setIgnoreCertificateErrors", { ignore: true }).catch(() => undefined);

  let before!: Live;
  let dataBefore!: DataFacts;
  let quirks: Array<{ id: number; handle: string }> = [];

  await report.scenario("Before: production as main first deployed it", async () => {
    before = await readLive(target);
    writeFileSync(SNAPSHOT, `${JSON.stringify(before.facts, null, 2)}\n`, { mode: 0o600 });
    dataBefore = await readData(target);
    quirks = (target.postgres!.quirks?.caseVariantHandles ?? []).map(quirk => ({ id: quirk.id, handle: dataBefore.handles[String(quirk.id)]! }));
    story.before = { deployments: before.deployments, variables: before.variables, migration: dataBefore.migration, counts: { users: dataBefore.users.count, posts: dataBefore.posts.count, follows: dataBefore.follows.count, likes: dataBefore.likes.count }, checksums: { users: dataBefore.users.md5Rows, posts: dataBefore.posts.md5Rows, follows: dataBefore.follows.md5Rows, likes: dataBefore.likes.md5Rows }, quirkHandles: quirks, uniqueIndexes: dataBefore.uniqueIndexes };
    report.check("7 services deployed; api and web answer /health 200", Object.keys(before.deployments).length === 7 && app.httpGet(`${api}/health`).status === 200 && app.httpGet(`${web}/health`).status === 200, Object.keys(before.deployments).sort().join(", "));
    report.check("users = 5,000; schema at version 2", dataBefore.users.count === 5000 && dataBefore.migration.version === 2, `${dataBefore.users.count} users, version ${dataBefore.migration.version} (${dataBefore.migration.name})`);
    report.check("4 handles are held twice ignoring case (the data quirk)", dataBefore.handlesHeldTwice === 4 && quirks.length === 4, quirks.map(quirk => `${quirk.id}=${quirk.handle}`).join(", "));
    report.check(`the api has no ${FLAG}; there is no handle-audit function; no index on lower(handle)`, !before.variables.api!.includes(FLAG) && !("handle-audit" in before.deployments) && !dataBefore.uniqueIndexes.includes("users_handle_lower_key"), dataBefore.uniqueIndexes.join(", "));
    const profile = json(`${api}/api/users/${encodeURIComponent(quirks[0]!.handle)}`);
    report.check("API: the quirk account's profile has no renamed_from", profile.status === 200 && profile.body?.user?.id === quirks[0]!.id && !("renamed_from" in profile.body.user), `GET /api/users/${quirks[0]!.handle} → ${profile.status}, id ${profile.body?.user?.id}, handle ${profile.body?.user?.handle}`);
    if (browser) {
      const text = await screenshot(browser, `${web}/u/${encodeURIComponent(quirks[0]!.handle)}`, join(SHOTS, "ship-before.png"));
      report.check("browser: the profile page shows no rename notice (docs/shots/ship-before.png)", text.includes(`@${quirks[0]!.handle}`) && !/Formerly/.test(text), text.split("\n").slice(0, 3).join(" / "));
    } else report.check("browser: a headless Chrome was found", false, "no chrome-headless-shell under ~/.t3/tools");
  });

  // ------------------------------------------------------------ the failure path, on a branch nobody verified
  let afterFailure!: Live;
  await report.scenario("A merge whose migration cannot pass on production's rows", async () => {
    git(CLONE, ["merge", "--no-ff", "-q", "-m", `Merge branch '${BROKEN_BRANCH}'`, BROKEN_BRANCH], IDENTITY);
    const merged = git(CLONE, ["rev-parse", "HEAD"]);
    const pushed = push();
    const ran = triggerReport(merged);
    story.failure = { merge: merged, pushSeconds: Number(seconds(pushed.ms).replace("s", "")), report: ran };
    report.check("the push ran the stand-in through the repository's post-receive hook", existsSync(HOOK_LOG) && readFileSync(HOOK_LOG, "utf8").includes(`post-receive ${repo.base} ${merged}`) && Boolean(ran), `hook log: ${readFileSync(HOOK_LOG, "utf8").trim().split("\n").slice(-2).join(" | ")}`);
    if (!ran) return;
    const error = (ran.failure?.error ?? []).join(" | ");
    report.check("the api's deployment FAILED in its pre-deploy step", ran.failure?.service === "api" && ran.failure.status === "FAILED", `${ran.failure?.service} ${ran.failure?.deploymentId} ${ran.failure?.status}`);
    report.check("the database's own error is shown (in the report and in the push output)", /003_unique_handles failed/.test(error) && /unique|duplicate/i.test(error) && /003_unique_handles failed/.test(pushed.out), error.slice(0, 260));
    report.check("web was never deployed: the api goes first", !ran.applied.some(wave => wave.services.includes("web")), ran.applied.map(wave => `wave ${wave.wave}: ${wave.services.join(",")}`).join("; "));
    afterFailure = await readLive(target);
    const data = await readData(target);
    const status = json(`${api}/api/status`);
    report.check("production still serves: api and web /health 200", app.httpGet(`${api}/health`).status === 200 && app.httpGet(`${web}/health`).status === 200, JSON.stringify(ran.health.after));
    report.check("schema version unchanged (2), by SQL and by the running api", data.migration.version === 2 && status.body?.database?.migration?.version === 2, `SQL ${data.migration.version}; /api/status ${status.body?.database?.migration?.version}`);
    report.check("no index, no rows changed: all four tables' counts and checksums identical", !data.uniqueIndexes.includes("users_handle_lower_key") && (["users", "posts", "follows", "likes"] as const).every(table => data[table].count === dataBefore[table].count && data[table].md5Rows === dataBefore[table].md5Rows), ran.data?.lines.filter(line => /^(ok|FAIL)/.test(line)).length + " invariants checked by the stand-in");
    report.check(`config is not left half-applied: the api has no ${FLAG} again, and the environment matches the previous commit's file`, !afterFailure.variables.api!.includes(FLAG) && ran.failure?.restored.configMatchesPreviousCommit === true && ran.outcome === "failed-and-restored", ran.failure?.restored.note ?? "");
    const others = ["db", "cache", "worker", "web", "unfurl", "trending"];
    report.check("db, cache, worker, web and the functions kept their deployments", others.every(name => afterFailure.deployments[name] === before.deployments[name]), others.filter(name => afterFailure.deployments[name] !== before.deployments[name]).join(", ") || "all 6 unchanged");
    report.check("the report says what was and was not applied", /^NOT SHIPPED/.test(ran.verdict), ran.verdict.slice(0, 300));

    // The fix on a real team: revert the merge. That push has nothing to ship.
    git(CLONE, ["revert", "-m", "1", "--no-edit", "HEAD"], IDENTITY);
    const reverted = git(CLONE, ["rev-parse", "HEAD"]);
    const again = push();
    const noop = triggerReport(reverted);
    const afterRevert = await readLive(target);
    report.check("reverting the merge and pushing: nothing to ship, nothing changed", noop?.outcome === "nothing-to-ship" && /Nothing to ship/.test(again.out) && Object.keys(afterFailure.deployments).every(name => afterRevert.deployments[name] === afterFailure.deployments[name]), `${noop?.outcome} in ${seconds(again.ms)}`);
    (story.failure as Record<string, unknown>).revert = { commit: reverted, outcome: noop?.outcome, seconds: noop?.timings.totalSeconds };
  });

  // ------------------------------------------------------------ dry run
  const mainBefore = git(CLONE, ["rev-parse", "main"]);
  await report.scenario("Dry run of the feature branch: the plan, and nothing changed", async () => {
    const preLive = await readLive(target);
    const run = spawnSync(NODE[0]!, [...NODE.slice(1), TRIGGER, "--repo", CLONE, "--before", mainBefore, "--after", repo.feature.head, "--dry-run", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const dry = JSON.parse(run.stdout) as TriggerReport;
    story.dryRun = { plan: dry.plan, text: run.stderr, seconds: dry.timings.totalSeconds };
    timings.planSeconds = dry.timings.planSeconds;
    console.log(run.stderr.replace(/^/gm, "      "));
    report.check(`plan: + api variable ${FLAG}, and on no other service`, dry.plan.config.filter(difference => difference.field === `variable ${FLAG}`).map(difference => difference.resource).join() === "api", dry.plan.config.filter(difference => /variable/.test(difference.field)).map(difference => `${difference.resource} ${difference.field}`).join("; "));
    report.check("plan: + function handle-audit (the structural change)", dry.plan.added.join() === "handle-audit", dry.plan.added.join(", "));
    report.check("plan: source changed in api and web, by root directory", dry.plan.source.map(entry => entry.service).join() === "api,web", dry.plan.source.map(entry => `${entry.service}: ${entry.paths.length} files`).join("; "));
    report.check("plan: api deploys first (its pre-deploy migrates), then web", JSON.stringify(dry.plan.waves) === JSON.stringify([["api"], ["web"]]), JSON.stringify(dry.plan.waves));
    report.check("plan: db, cache, worker, trending and unfurl are left alone", dry.plan.untouched.join() === "cache,db,trending,unfurl,worker", dry.plan.untouched.join(", "));
    const post = await readLive(target);
    const data = await readData(target);
    report.check("the dry run changed nothing: same deployments, same variables, same schema version", dry.outcome === "planned" && JSON.stringify(post.deployments) === JSON.stringify(preLive.deployments) && JSON.stringify(post.variables) === JSON.stringify(preLive.variables) && data.migration.version === 2, `planned in ${dry.timings.planSeconds}s`);
  });

  // ------------------------------------------------------------ the merge
  let shipped: TriggerReport | undefined;
  let after!: Live;
  let dataAfter!: DataFacts;
  let preShip!: Live;
  await report.scenario("git merge feature/unique-handles → push → production", async () => {
    preShip = await readLive(target);
    git(CLONE, ["merge", "--no-ff", "-q", "-m", `Merge branch '${FEATURE_BRANCH}': handles are unique regardless of case`, FEATURE_BRANCH], IDENTITY);
    const merged = git(CLONE, ["rev-parse", "HEAD"]);
    const parents = git(CLONE, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ").length - 1;
    report.check("a real merge commit on main (two parents)", parents === 2 && git(CLONE, ["rev-parse", "--abbrev-ref", "HEAD"]) === "main", `${merged.slice(0, 7)} ${git(CLONE, ["log", "-1", "--format=%s"])}`);
    const pushed = push();
    shipped = triggerReport(merged);
    story.ship = { merge: merged, mergeToLiveSeconds: Number((pushed.ms / 1000).toFixed(1)), report: shipped };
    report.check("the push ran the stand-in through the post-receive hook, and it finished", readFileSync(HOOK_LOG, "utf8").includes(`post-receive ${mainBefore} ${merged}`) && readFileSync(HOOK_LOG, "utf8").includes(`exit 0 ${merged}`) && shipped?.outcome === "shipped", `${shipped?.verdict.slice(0, 200)}`);
    if (!shipped) return;
    timings.applySeconds = shipped.timings.applySeconds;
    timings.deploySeconds = shipped.timings.deploySeconds;
    timings.verifySeconds = shipped.timings.verifySeconds;
    timings.standInTotalSeconds = shipped.timings.totalSeconds;
    timings.mergeToLiveSeconds = Number((pushed.ms / 1000).toFixed(1));

    after = await readLive(target);
    dataAfter = await readData(target);
    story.after = { deployments: after.deployments, variables: after.variables, migration: dataAfter.migration, checksums: { users: dataAfter.users.md5Rows, posts: dataAfter.posts.md5Rows, follows: dataAfter.follows.md5Rows, likes: dataAfter.likes.md5Rows }, renames: dataAfter.renames, uniqueIndexes: dataAfter.uniqueIndexes };
    const holders = Object.entries(after.variables).filter(([, names]) => names.includes(FLAG)).map(([name]) => name);
    report.check(`live: ${FLAG} exists on the api and nowhere else`, holders.join() === "api" && after.facts.services.find(service => service.name === "api")!.rendered[FLAG] === "on", `on: ${holders.join(", ")}`);
    const audit = after.facts.services.find(service => service.name === "handle-audit");
    report.check("live: the function handle-audit exists, on its cron schedule, deployed", Boolean(audit) && audit!.instance.cronSchedule === "*/10 * * * *" && Boolean(after.deployments["handle-audit"]), `cron ${audit?.instance.cronSchedule}, deployment ${after.deployments["handle-audit"]?.slice(0, 8)}`);
    report.check("api and web have new deployments, both SUCCESS", ["api", "web"].every(name => after.deployments[name] !== preShip.deployments[name] && after.facts.services.find(service => service.name === name)?.deployed?.id === after.deployments[name]), ["api", "web"].map(name => `${name} ${preShip.deployments[name]?.slice(0, 8)} → ${after.deployments[name]?.slice(0, 8)}`).join("; "));
    const kept = ["db", "cache", "worker", "trending", "unfurl"];
    report.check("db, cache, worker, trending and unfurl kept the deployment they had before any of this", kept.every(name => after.deployments[name] === before.deployments[name]), kept.map(name => `${name} ${after.deployments[name]?.slice(0, 8)}`).join(", "));
    report.check("the stand-in asserted the same about untouched services", Object.values(shipped.untouched).every(entry => entry.same) && Object.keys(shipped.untouched).sort().join() === "cache,db,trending,unfurl,worker", Object.keys(shipped.untouched).join(", "));
    report.check("health: api and web /health 200 over their public raildev URLs", app.httpGet(`${api}/health`).status === 200 && app.httpGet(`${web}/health`).status === 200, `${api}/health, ${web}/health`);

    report.check("the migration ran exactly once: version 2 → 3, one row for version 3", dataAfter.migration.version === 3 && dataAfter.migration.count === 3 && dataAfter.migration.name === "003_unique_handles", `${dataBefore.migration.version} → ${dataAfter.migration.version} (${dataAfter.migration.name}), ${dataAfter.migration.count} rows in schema_migrations`);
    report.check("the unique index on lower(handle) exists; no handle is held twice", dataAfter.uniqueIndexes.includes("users_handle_lower_key") && dataAfter.handlesHeldTwice === 0, dataAfter.uniqueIndexes.join(", "));
    report.check("users = 5,000 before and after", dataBefore.users.count === 5000 && dataAfter.users.count === 5000, `${dataBefore.users.count} → ${dataAfter.users.count}`);
    for (const table of ["posts", "follows", "likes"] as const) report.check(`${table}: count and checksum identical`, dataAfter[table].count === dataBefore[table].count && dataAfter[table].md5Rows === dataBefore[table].md5Rows, `${dataAfter[table].count} rows, ${dataAfter[table].md5Rows}`);
    const changed = Object.keys(dataAfter.handles).filter(id => dataAfter.handles[id] !== dataBefore.handles[id]).map(Number).sort((a, b) => a - b);
    const renames = dataAfter.renames ?? [];
    report.check("exactly the 4 expected accounts were renamed, and each rename is recorded", changed.join() === quirks.map(quirk => quirk.id).sort((a, b) => a - b).join() && renames.length === 4 && quirks.every(quirk => renames.some(row => row.userId === quirk.id && row.oldHandle === quirk.handle && row.newHandle === `${quirk.handle.toLowerCase()}_2`)), renames.map(row => `${row.userId}: ${row.oldHandle} → ${row.newHandle}`).join(", "));
    report.check("the stand-in's own data verdict agrees", shipped.data?.ok === true && shipped.data.renamed.length === 4, shipped.data?.lines.at(-1)?.trim() ?? "");

    const status = json(`${api}/api/status`);
    report.check("the running api reports the flag on and schema version 3", status.body?.features?.handle_renames === true && status.body?.database?.migration?.version === 3, `features ${JSON.stringify(status.body?.features)}, migration ${JSON.stringify(status.body?.database?.migration)}`);
    const old = json(`${api}/api/users/${encodeURIComponent(quirks[0]!.handle)}`);
    report.check("API: the old spelling finds the renamed account, which says what it was called", old.body?.user?.id === quirks[0]!.id && old.body.user.handle === `${quirks[0]!.handle.toLowerCase()}_2` && old.body.user.renamed_from === quirks[0]!.handle, `GET /api/users/${quirks[0]!.handle} → id ${old.body?.user?.id}, handle ${old.body?.user?.handle}, renamed_from ${old.body?.user?.renamed_from}`);
    const page = app.httpGet(`${web}/u/${encodeURIComponent(quirks[0]!.handle)}`);
    report.check("web: the profile page carries the notice (HTML over the public URL)", page.status === 200 && page.body.includes(`data-renamed-from="${quirks[0]!.handle}"`) && page.body.includes("Formerly"), `GET ${web}/u/${quirks[0]!.handle} → ${page.status}`);
    if (browser) {
      const text = await screenshot(browser, `${web}/u/${encodeURIComponent(quirks[0]!.handle)}`, join(SHOTS, "ship-after.png"));
      report.check("browser: the notice is on the page (docs/shots/ship-after.png)", new RegExp(`Formerly\\s+@${quirks[0]!.handle}`).test(text) && text.includes(`@${quirks[0]!.handle.toLowerCase()}_2`), text.split("\n").filter(line => /Formerly|@/.test(line)).slice(0, 3).join(" / "));
    }
  });

  // ------------------------------------------------------------ again, and drift
  await report.scenario("The same merge again is a no-op", async () => {
    if (!shipped) throw new Error("the ship did not run");
    const run = spawnSync(NODE[0]!, [...NODE.slice(1), TRIGGER, "--repo", CLONE, "--before", shipped.before, "--after", shipped.after, "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const again = JSON.parse(run.stdout) as TriggerReport;
    const post = await readLive(target);
    const data = await readData(target);
    story.again = { outcome: again.outcome, seconds: again.timings.totalSeconds };
    report.check("the stand-in says there is nothing to ship", again.outcome === "nothing-to-ship" && again.applied.length === 0, `${again.verdict} (${again.timings.totalSeconds}s)`);
    report.check("no deployment changed, schema still at 3 with 3 rows, data identical", JSON.stringify(post.deployments) === JSON.stringify(after.deployments) && data.migration.version === 3 && data.migration.count === 3 && data.users.md5Rows === dataAfter.users.md5Rows, `${Object.keys(post.deployments).length} deployments unchanged`);
  });

  await report.scenario("Production moved: a copy taken before the merge is behind", async () => {
    const run = spawnSync(RLOCAL, ["drift", SNAPSHOT, "--target", "raildev", "--json"], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" }, maxBuffer: 64 * 1024 * 1024 });
    const drift = JSON.parse(run.stdout || "{}") as { behind?: boolean; config?: Array<{ resource: string; field: string; was?: string; now?: string }>; deployments?: Array<{ service: string; was?: string; now?: string }>; summary?: string[] };
    story.drift = drift;
    report.check("rlocal drift <snapshot> --json: behind is true", run.status === 0 && drift.behind === true, (run.stderr || "").trim().split("\n").slice(-1)[0] ?? "");
    report.check(`it names the variable: api ${FLAG}`, Boolean(drift.config?.some(change => change.resource === "api" && change.field === `variable ${FLAG}` && change.was === undefined)), (drift.config ?? []).map(change => `${change.resource} ${change.field}`).join("; ").slice(0, 300));
    report.check("it names the new function", Boolean(drift.config?.some(change => change.resource === "handle-audit")), "");
    const moved = (drift.deployments ?? []).map(entry => entry.service).sort();
    report.check("it names the deployments that moved: api, web and handle-audit, and no other", moved.join() === "api,handle-audit,web", (drift.deployments ?? []).map(entry => `${entry.service} ${entry.was?.slice(0, 8) ?? "none"} → ${entry.now?.slice(0, 8)}`).join("; "));
    report.check("no variable value is in the output", !run.stdout.includes(after?.facts.services.find(service => service.name === "db")?.rendered.PGPASSWORD ?? "\u0000"), `${run.stdout.length} bytes`);
    const fresh = join(SHIP_TMP, "snapshot-after.json");
    writeFileSync(fresh, `${JSON.stringify((await readLive(target)).facts, null, 2)}\n`, { mode: 0o600 });
    const now = JSON.parse(spawnSync(RLOCAL, ["drift", fresh, "--target", "raildev", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout || "{}") as { behind?: boolean };
    report.check("a copy taken after the merge is not behind", now.behind === false, "");
  });

  await browser?.close();
  report.write(join(REPORTS, "ship.json"));
  // The storyboard's facts, beside the checks.
  const written = JSON.parse(readFileSync(join(REPORTS, "ship.json"), "utf8"));
  writeFileSync(
    join(REPORTS, "ship.json"),
    `${JSON.stringify({ ...written, onRailway: "merge → the platform deploys the services from the repository (push webhook). The IaC file reaches the environment through `railway config apply`, which CI runs on merge; Backboard does not read .railway/ on a push.", provenHere: "git merge + git push to a local bare repository, whose post-receive hook runs a test stand-in (test/harness/merge-trigger.ts): `railway config apply` against raildev, the platform deploys what the apply changed, the api's pre-deploy runs the migration. Sources travel packed in start commands because raildev cannot deploy built images.", timings, story }, null, 2)}\n`,
  );
  console.log(`\n${report.checks.length - report.failed.length} passed, ${report.failed.length} failed  →  test/reports/ship.json`);
  console.log(`timings: ${JSON.stringify(timings)}`);
  if (report.failed.length) process.exitCode = 1;
}

await main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
