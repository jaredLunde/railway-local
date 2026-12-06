// A TEST STAND-IN for what Railway does when a connected branch moves.
//
// On Railway, shipping is the merge: the platform deploys each service from the
// repository when `main` moves, and the environment is synced from the IaC file.
// raildev cannot do that tonight (no GitHub webhook reaches a laptop, and a
// stacker cannot pull an image raildev's builder pushed), so the scratch
// repository's post-receive hook runs this file instead. It is not a product
// command and is not in rlocal's CLI.
//
// Every step is something the platform does on a merge:
//   1. plan    evaluate the merged commit's IaC file and compare it with the LIVE
//              environment (`differences`); work out which services' source
//              changed between the two commits (by service root directory).
//   2. apply   `railway config apply` (the platform's own change-set mechanism).
//              Applying a service's changed config is what deploys it; the api's
//              pre-deploy command runs its migrations.
//   3. wait    for each new deployment to succeed; a failure prints its logs.
//   4. verify  health routes, the schema version, and that the rows a deploy must
//              not touch are the same rows.
//
// What is raildev-only is in ONE function, `packageForRaildev`: a service's
// source travels gzip+base64 in its start command on a public base image, so a
// source change reaches the platform as a changed start command. On Railway
// that step is the ordinary build-from-repository deploy of the pushed commit.
//
// Order and failure. `railway config apply` applies a whole file and deploys
// every service it changed at once; the platform has no "this service first".
// The stand-in therefore applies in waves: the IaC file of the merged commit
// with only the first wave's sources (a service that others reference goes
// first, so the api's migration runs before web's new code exists anywhere),
// then the rest. If a deployment fails, production is still serving the previous
// deployment (a pre-deploy command runs before the old instances are stopped),
// and the previous commit's file is applied again, so the environment's config
// is what `main` said before the merge: nothing is left half-applied. A migration
// that committed before a later failure is NOT undone; that is reported.
//
//   node --experimental-strip-types test/harness/merge-trigger.ts --repo <checkout or bare repo> --before <sha> --after <sha> [--dry-run] [--json] [--report <file>]

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clientFor, differences, fetchEnvironment, toProject } from "../../src/environment.ts";
import type { Difference } from "../../src/environment.ts";
import { evaluate } from "../../src/evaluate.ts";
import type { ProjectDefinition, Resource } from "../../src/graph.ts";
import * as app from "../fixtures/raildev-launchpad-app.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const TMP = join(REPO, "test", ".tmp", "ship");
const FACTS = join(REPO, "test", "fixtures", "raildev-ship.json");
const STAGE = join(TMP, "stage", "launchpad");

// ================================================================ pure planning

/** Services whose source directory holds one of the changed paths. `roots`: service name -> root directory in the repository. */
export function changedServices(paths: string[], roots: Record<string, string>): string[] {
  const clean = (path: string) => path.replace(/^\.?\/+|\/+$/g, "");
  return Object.entries(roots)
    .filter(([, root]) => {
      const dir = clean(root);
      return paths.some(path => dir === "" || clean(path) === dir || clean(path).startsWith(`${dir}/`));
    })
    .map(([name]) => name)
    .sort();
}

/** Root directory of every code service of an IaC project (as written in the repository's file). */
export function serviceRoots(project: ProjectDefinition): Record<string, string> {
  const roots: Record<string, string> = {};
  for (const resource of project.resources) {
    if (resource.type !== "service" || resource.source?.image || resource.image || resource.kind === "function") continue;
    if (resource.source?.rootDirectory) roots[resource.name] = resource.source.rootDirectory;
  }
  return roots;
}

/** Which services each service reads from: a reference value, or a `${{name.X}}` template in a literal. */
export function dependencies(project: ProjectDefinition): Record<string, string[]> {
  const byAddress = new Map(project.resources.map(resource => [resource.address, resource.name]));
  const names = new Set(project.resources.filter(resource => resource.type === "service" || resource.type === "database").map(resource => resource.name));
  const out: Record<string, string[]> = {};
  for (const resource of project.resources) {
    if (resource.type !== "service" && resource.type !== "database") continue;
    const reads = new Set<string>();
    for (const value of Object.values(resource.variables ?? {})) {
      if (value.type === "reference") {
        const name = byAddress.get(value.resource);
        if (name) reads.add(name);
      }
      const text = value.type === "literal" ? (value.value ?? "") : value.type === "raw" ? (value.value.value ?? "") : "";
      for (const match of text.matchAll(/\$\{\{\s*([A-Za-z0-9_-]+)\./g)) if (names.has(match[1]!)) reads.add(match[1]!);
    }
    reads.delete(resource.name);
    out[resource.name] = [...reads].sort();
  }
  return out;
}

/**
 * The services to deploy, grouped into waves: a service is in a later wave than
 * every service it reads from that is also being deployed. A cycle (web reads
 * the api's address, the api reads web's origin) is cut in favour of the service
 * with a pre-deploy command, then by name, so the order is stable.
 */
export function deployWaves(project: ProjectDefinition, deploying: string[]): string[][] {
  const reads = dependencies(project);
  const migrates = new Set(project.resources.filter(resource => (resource.deploy?.preDeployCommand ?? []).length > 0).map(resource => resource.name));
  let left = [...new Set(deploying)].sort((a, b) => Number(migrates.has(b)) - Number(migrates.has(a)) || a.localeCompare(b));
  const waves: string[][] = [];
  while (left.length) {
    let ready = left.filter(name => !(reads[name] ?? []).some(other => left.includes(other)));
    // Everything left waits on something left: a cycle. Take the first by the order above.
    if (!ready.length) ready = [left[0]!];
    waves.push(ready.sort());
    left = left.filter(name => !ready.includes(name));
  }
  return waves;
}

export interface MergePlan {
  before: string;
  after: string;
  /** What the merged commit's IaC file says that the live environment does not, resource by resource. */
  config: Difference[];
  /** Services whose source changed between the two commits, with the paths. */
  source: Array<{ service: string; paths: string[] }>;
  /** Resources the file adds to, or removes from, the environment. */
  added: string[];
  removed: string[];
  /** Existing services that will get a new deployment, in waves. */
  waves: string[][];
  /** Existing services that must keep the deployment they have. */
  untouched: string[];
  nothingToShip: boolean;
}

const WHOLE_RESOURCE = ["service", "function", "postgres", "redis", "mysql", "mongo", "database", "bucket", "volume"];

/**
 * The plan for one merge. `config` is `differences(file, live)` with the
 * known, permanent differences of the target already removed; `changed` are the
 * repository paths that differ between the commits; `live` names the services
 * the environment has now.
 */
export function planMerge(input: { before: string; after: string; file: ProjectDefinition; roots: Record<string, string>; config: Difference[]; changed: string[]; live: string[]; alreadyLive?: string[] }): MergePlan {
  const added = input.config.filter(difference => WHOLE_RESOURCE.includes(difference.field) && difference.file === "declared").map(difference => difference.resource);
  const removed = input.config.filter(difference => WHOLE_RESOURCE.includes(difference.field) && difference.environment === "exists").map(difference => difference.resource);
  const sourceChanged = changedServices(input.changed, input.roots).filter(name => !(input.alreadyLive ?? []).includes(name));
  const configChanged = [...new Set(input.config.filter(difference => !WHOLE_RESOURCE.includes(difference.field)).map(difference => difference.resource))];
  const deploying = [...new Set([...sourceChanged, ...configChanged])].filter(name => input.live.includes(name));
  const waves = deployWaves(input.file, deploying);
  const clean = (root: string) => root.replace(/^\.?\/+|\/+$/g, "");
  return {
    before: input.before,
    after: input.after,
    config: input.config,
    source: sourceChanged.map(service => ({ service, paths: input.changed.filter(path => path === clean(input.roots[service]!) || path.startsWith(`${clean(input.roots[service]!)}/`)) })),
    added,
    removed,
    waves,
    untouched: input.live.filter(name => !deploying.includes(name) && !removed.includes(name)).sort(),
    nothingToShip: deploying.length === 0 && added.length === 0 && removed.length === 0,
  };
}

export function renderPlan(plan: MergePlan, target: string): string {
  const lines = [`Merge ${plan.before.slice(0, 7)}..${plan.after.slice(0, 7)} -> ${target}`];
  if (plan.nothingToShip) return [...lines, "  Nothing to ship: the environment already matches this commit."].join("\n");
  if (plan.config.length) {
    lines.push("", "  IaC file vs the live environment:");
    for (const difference of plan.config) {
      const sign = difference.environment === undefined ? "+" : difference.file === undefined ? "-" : "~";
      const packed = /^(start command|pre-deploy)$/.test(difference.field) && plan.source.some(entry => entry.service === difference.resource);
      lines.push(`    ${sign} ${difference.resource}: ${difference.field}${packed ? "  (its source changed; on raildev the source travels in this command)" : difference.file !== undefined && difference.file === difference.environment ? "  (differs past what is printed)" : difference.file !== undefined && difference.environment !== undefined ? `  ${difference.environment} -> ${difference.file}` : difference.file !== undefined && !WHOLE_RESOURCE.includes(difference.field) ? `  = ${difference.file}` : ""}`);
    }
  }
  if (plan.source.length) {
    lines.push("", "  Source changed:");
    for (const entry of plan.source) lines.push(`    ${entry.service}: ${entry.paths.length} file${entry.paths.length === 1 ? "" : "s"} (${entry.paths.slice(0, 4).join(", ")}${entry.paths.length > 4 ? ", …" : ""})`);
  }
  lines.push("", "  Deploys:");
  plan.waves.forEach((wave, index) => lines.push(`    ${index + 1}. ${wave.join(", ")}`));
  if (plan.added.length) lines.push(`    new: ${plan.added.join(", ")}`);
  if (plan.removed.length) lines.push(`    removed: ${plan.removed.join(", ")}`);
  lines.push(`  Left alone: ${plan.untouched.join(", ") || "nothing"}`);
  return lines.join("\n");
}

// ================================================================ the target (raildev)

const log = (line: string) => process.stderr.write(`${line}\n`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const seconds = (ms: number) => Math.round(ms / 100) / 10;

function git(repo: string, args: string[]): string {
  const run = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, maxBuffer: 256 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(run.stderr || run.stdout).trim()}`);
  return run.stdout.trim();
}

/** A plain copy of one commit's tree. */
function exportTree(repo: string, sha: string): string {
  const dir = join(TMP, "trees", sha.slice(0, 12));
  if (existsSync(join(dir, ".railway", "railway.ts"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const run = spawnSync("sh", ["-c", `git archive ${sha} | tar -x -C ${JSON.stringify(dir)}`], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (run.status !== 0) throw new Error(`could not export ${sha}: ${run.stderr}`);
  return dir;
}

/**
 * RAILDEV ONLY. Turns a tree of the repository into the IaC file raildev can
 * run: each code service's files packed into its start command on a public
 * base image (test/fixtures/raildev-launchpad-app.ts `stageIac`: no bucket, one
 * replica in us-west1). `sourcesFrom` gives, per service, another tree to take
 * that service's source from (a service whose wave has not come yet keeps the
 * previous commit's source). On Railway there is no such step: the platform
 * builds each service from the pushed commit.
 */
export function packageForRaildev(tree: string, sourcesFrom: Record<string, string> = {}, roots: Record<string, string> = {}): string {
  let from = tree;
  if (Object.keys(sourcesFrom).length) {
    from = join(TMP, "trees", "wave");
    rmSync(from, { recursive: true, force: true });
    cpSync(tree, from, { recursive: true });
    for (const [service, other] of Object.entries(sourcesFrom)) {
      const root = roots[service];
      if (!root) throw new Error(`no root directory known for ${service}`);
      rmSync(join(from, root), { recursive: true, force: true });
      cpSync(join(other, root), join(from, root), { recursive: true });
    }
  }
  app.configure({ app: from, stage: STAGE, facts: FACTS, projectPrefix: "launchpad-app-ship" });
  app.stageIac();
  const staged = join(STAGE, ".railway", "railway.ts");
  // Measured 12-05 with CLI 5.77.1 on raildev: a `{ generator: "secret(32)" }` variable shows as "Update variable" in
  // every plan, so every apply would give the api a new session secret and a new deployment, whatever the merge changed.
  // The secret this environment already has is kept instead.
  const text = readFileSync(staged, "utf8");
  const kept = text.replace(/SESSION_SECRET: \{ generator: "secret\(32\)" \},/, "SESSION_SECRET: preserve(),");
  if (kept === text || !/import \{[^}]*\bpreserve\b/.test(text)) throw new Error("the staged IaC file no longer has the generated SESSION_SECRET this stand-in keeps");
  writeFileSync(staged, kept);
  return staged;
}

const evaluated = (file: string): ProjectDefinition => evaluate(file, { environment: "production", command: "apply" }).project;

async function liveProject(facts: app.Facts) {
  const client = await clientFor("raildev");
  const live = await fetchEnvironment({ project: facts.projectId, environment: facts.environmentId }, client.gql, client.endpoint);
  return { facts: live, project: toProject(live).project };
}

/**
 * Differences that are how this raildev environment is kept, not something a
 * merge changes (each measured: see the tracker, K2): the cache's image is set
 * on the instance, and the variables the platform adds to a database.
 */
export function permanent(difference: Difference, file: ProjectDefinition): boolean {
  const database = file.resources.some(resource => resource.type === "database" && resource.name === difference.resource);
  // A database in a file is one line; its image, start command and the variables the platform gives it are the platform's.
  if (database && (difference.field === "source" || difference.field === "start command" || (difference.field.startsWith("variable ") && difference.file === undefined))) return true;
  if (difference.field === "volume mounted at") return true;
  return false;
}

export interface DataFacts {
  migration: { version: number; name: string | null; count: number };
  users: { count: number; md5Rows: string };
  posts: { count: number; md5Rows: string };
  follows: { count: number; md5Rows: string };
  likes: { count: number; md5Rows: string };
  /** Handles held by more than one account, ignoring case. */
  handlesHeldTwice: number;
  /** Unique indexes on users. */
  uniqueIndexes: string[];
  /** Rows of handle_renames, when the table exists. */
  renames: Array<{ userId: number; oldHandle: string; newHandle: string }> | null;
  /** id:handle of every user, hashed per row, so two readings can be compared row by row. */
  handles: Record<string, string>;
}

export async function readData(facts: app.Facts): Promise<DataFacts> {
  const db = facts.postgres;
  if (!db) throw new Error("the ship environment has no recorded Postgres (run test/fixtures/raildev-ship.ts create)");
  const sums = await app.readChecksums(facts, db);
  const out = await app.psql(
    facts,
    db,
    `select coalesce(max(version), 0), (select name from schema_migrations order by version desc limit 1), count(*) from schema_migrations;
     select count(*) from (select 1 from users group by lower(handle) having count(*) > 1) held;
     select coalesce(string_agg(indexname, ',' order by indexname), '') from pg_indexes where tablename = 'users' and indexdef ilike 'create unique index%';
     select to_regclass('public.handle_renames') is not null;
     select coalesce(string_agg(id || ':' || handle, ',' order by id), '') from users;`,
  );
  const [migration = "", held = "0", indexes = "", hasRenames = "f", handles = ""] = out.split("\n");
  const [version = "0", name = "", count = "0"] = migration.split("|");
  const renames =
    hasRenames === "t"
      ? (await app.psql(facts, db, `select user_id, old_handle, new_handle from handle_renames order by user_id`))
          .split("\n")
          .filter(Boolean)
          .map(line => line.split("|"))
          .map(([userId, oldHandle, newHandle]) => ({ userId: Number(userId), oldHandle: oldHandle!, newHandle: newHandle! }))
      : null;
  return {
    migration: { version: Number(version), name: name || null, count: Number(count) },
    users: sums.users,
    posts: sums.posts,
    follows: sums.follows,
    likes: sums.likes,
    handlesHeldTwice: Number(held),
    uniqueIndexes: indexes.split(",").filter(Boolean),
    renames,
    handles: Object.fromEntries(handles.split(",").filter(Boolean).map(pair => pair.split(":") as [string, string])),
  };
}

/** What a deploy must not change, and what this one did change. Pure. */
export function compareData(before: DataFacts, after: DataFacts): { ok: boolean; lines: string[]; renamed: Array<{ userId: number; from: string; to: string }> } {
  const lines: string[] = [];
  let ok = true;
  const must = (what: string, pass: boolean, detail: string) => {
    lines.push(`${pass ? "ok  " : "FAIL"} ${what}: ${detail}`);
    if (!pass) ok = false;
  };
  must("users count", before.users.count === after.users.count, `${before.users.count} -> ${after.users.count}`);
  for (const table of ["posts", "follows", "likes"] as const) {
    must(`${table} count and checksum`, before[table].count === after[table].count && before[table].md5Rows === after[table].md5Rows, `${before[table].count} rows ${before[table].md5Rows.slice(0, 8)} -> ${after[table].count} rows ${after[table].md5Rows.slice(0, 8)}`);
  }
  const renamed = Object.keys(after.handles)
    .filter(id => before.handles[id] !== undefined && before.handles[id] !== after.handles[id])
    .map(id => ({ userId: Number(id), from: before.handles[id]!, to: after.handles[id]! }))
    .sort((a, b) => a.userId - b.userId);
  const sameIds = Object.keys(before.handles).length === Object.keys(after.handles).length && Object.keys(before.handles).every(id => id in after.handles);
  must("same user ids", sameIds, `${Object.keys(before.handles).length} -> ${Object.keys(after.handles).length}`);
  if (renamed.length) {
    // A handle may change only if the change is on record.
    const recorded = new Map((after.renames ?? []).map(row => [row.userId, row]));
    const all = renamed.every(row => recorded.get(row.userId)?.oldHandle === row.from && recorded.get(row.userId)?.newHandle === row.to) && recorded.size === renamed.length;
    must("every changed handle is recorded in handle_renames, and nothing else is", all, `${renamed.length} changed, ${recorded.size} recorded`);
  } else must("users checksum", before.users.md5Rows === after.users.md5Rows, `${before.users.md5Rows.slice(0, 8)} -> ${after.users.md5Rows.slice(0, 8)}`);
  lines.push(`     schema version ${before.migration.version} -> ${after.migration.version}${after.migration.name ? ` (${after.migration.name})` : ""}; handles held twice ignoring case ${before.handlesHeldTwice} -> ${after.handlesHeldTwice}; unique indexes on users: ${after.uniqueIndexes.join(", ")}`);
  return { ok, lines, renamed };
}

interface Running {
  serviceId: string;
  deploymentId: string | null;
  status: string | null;
  domain: string | null;
}

async function running(facts: app.Facts): Promise<Record<string, Running>> {
  const { instances } = await app.readEnvironment(facts.environmentId);
  return Object.fromEntries(instances.map(instance => [instance.serviceName, { serviceId: instance.serviceId, deploymentId: instance.latestDeployment?.id ?? null, status: instance.latestDeployment?.status ?? null, domain: instance.domains.serviceDomains[0]?.domain ?? null }]));
}

async function deploymentLogs(deploymentId: string): Promise<string[]> {
  const lines: string[] = [];
  for (const field of ["deploymentLogs", "buildLogs"]) {
    try {
      const data = await app.gql<Record<string, Array<{ message: string }>>>(`query($id: String!) { ${field}(deploymentId: $id, limit: 400) { message } }`, { id: deploymentId });
      lines.push(...(data[field] ?? []).map(entry => entry.message));
    } catch {
      // Logs are best effort: the failure is reported either way.
    }
  }
  return lines;
}

const BAD = ["FAILED", "CRASHED", "REMOVED", "SKIPPED"];

export interface DeployResult {
  service: string;
  from: string | null;
  to: string | null;
  status: string;
  seconds: number;
  retried: boolean;
  logs?: string[];
}

/** Waits for each named service to have a NEW deployment that succeeded. A deployment that never leaves INITIALIZING (the shared cluster restarted under it) is deployed again once. */
async function waitForNew(facts: app.Facts, before: Record<string, Running>, names: string[], started: number, timeoutMs = 900_000): Promise<DeployResult[]> {
  const results = new Map<string, DeployResult>();
  const retried = new Set<string>();
  const stuck = new Map<string, number>();
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (results.size < names.length) {
    const now = await running(facts);
    const line = names.map(name => `${name}=${now[name]?.deploymentId === before[name]?.deploymentId ? "(not yet)" : now[name]?.status}`).join(" ");
    if (line !== last) log(`  deployments: ${(last = line)}`);
    for (const name of names) {
      if (results.has(name)) continue;
      const current = now[name];
      const from = before[name]?.deploymentId ?? null;
      if (!current?.deploymentId || current.deploymentId === from) continue;
      const done = (status: string, logs?: string[]) => results.set(name, { service: name, from, to: current.deploymentId, status, seconds: seconds(Date.now() - started), retried: retried.has(name), ...(logs ? { logs } : {}) });
      if (current.status === "SUCCESS") done("SUCCESS");
      else if (current.status && BAD.includes(current.status)) done(current.status, await deploymentLogs(current.deploymentId));
      else if (current.status === "INITIALIZING") {
        const key = `${name}:${current.deploymentId}`;
        if (!stuck.has(key)) stuck.set(key, Date.now());
        if (Date.now() - stuck.get(key)! > 300_000 && !retried.has(name)) {
          retried.add(name);
          log(`  ${name}: stalled in INITIALIZING for five minutes; deploying again, once`);
          await app.deploy(facts, current.serviceId);
        }
      }
    }
    if (results.size < names.length) {
      if (Date.now() >= deadline) {
        for (const name of names) if (!results.has(name)) results.set(name, { service: name, from: before[name]?.deploymentId ?? null, to: now[name]?.deploymentId ?? null, status: `TIMEOUT (${now[name]?.status ?? "no deployment"})`, seconds: seconds(Date.now() - started), retried: retried.has(name) });
        break;
      }
      await sleep(4000);
    }
  }
  return names.map(name => results.get(name)!);
}

async function apply(facts: app.Facts, what: string): Promise<{ seconds: number; output: string }> {
  const started = Date.now();
  // An apply that lands while Backboard restarts fails before it changes anything; it is safe to send again.
  for (let attempt = 1; ; attempt++) {
    const run = await app.config(facts, ["apply", "--yes", "--confirm-destructive"]);
    if (run.status === 0) return { seconds: seconds(Date.now() - started), output: run.output };
    if (attempt >= 2 || !/ECONNREFUSED|connection refused|error sending request|502|503|timed out/i.test(run.output)) throw new Error(`railway config apply (${what}) failed (${run.status}):\n${run.output.trim().split("\n").slice(-12).join("\n")}`);
    log(`  railway config apply could not reach the platform; trying once more in 15 s`);
    await sleep(15_000);
  }
}

async function health(now: Record<string, Running>, project: ProjectDefinition): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const resource of project.resources) {
    const path = resource.deploy?.healthcheckPath;
    const domain = now[resource.name]?.domain;
    if (resource.type !== "service" || !path || !domain) continue;
    out[`${resource.name} ${path}`] = app.httpGet(`https://${domain}${path}`).status;
  }
  return out;
}

export interface TriggerReport {
  what: string;
  target: { project: string; projectId: string; environmentId: string };
  before: string;
  after: string;
  startedAt: string;
  finishedAt?: string;
  dryRun: boolean;
  plan: MergePlan;
  /** What `railway config plan` said about the same file. */
  platformPlan: { changes: boolean; lines: string[] };
  outcome: "nothing-to-ship" | "planned" | "shipped" | "failed-and-restored" | "failed";
  applied: Array<{ wave: number; services: string[]; applySeconds: number; deployments: DeployResult[] }>;
  failure?: { service: string; deploymentId: string | null; status: string; error: string[]; restored: { applied: boolean; applySeconds?: number; deployments?: DeployResult[]; configMatchesPreviousCommit?: boolean; note: string } };
  untouched: Record<string, { before: string | null; after: string | null; same: boolean }>;
  health: { before: Record<string, number>; after: Record<string, number> };
  data?: { before: DataFacts["migration"]; after: DataFacts["migration"]; ok: boolean; lines: string[]; renamed: Array<{ userId: number; from: string; to: string }> };
  timings: { planSeconds: number; applySeconds: number; deploySeconds: Record<string, number>; verifySeconds: number; totalSeconds: number };
  verdict: string;
}

export async function mergeTrigger(options: { repo: string; before: string; after: string; dryRun?: boolean }): Promise<TriggerReport> {
  const t0 = Date.now();
  app.configure({ stage: STAGE, facts: FACTS, projectPrefix: "launchpad-app-ship" });
  const facts = app.readFacts();
  if (!facts) throw new Error(`No ship environment recorded (${FACTS}); run test/fixtures/raildev-ship.ts create.`);
  if (!facts.projectName.startsWith("launchpad-app-ship-")) throw new Error(`${FACTS} names ${facts.projectName}; this stand-in only ever ships to its own environment.`);
  const target = `${facts.projectName} / production (raildev)`;

  // ---- 1. plan
  const afterTree = exportTree(options.repo, options.after);
  const beforeTree = exportTree(options.repo, options.before);
  const authored = evaluated(join(afterTree, ".railway", "railway.ts"));
  const roots = serviceRoots(authored);
  const changed = options.before === options.after ? [] : git(options.repo, ["diff", "--name-only", options.before, options.after]).split("\n").filter(Boolean);
  const file = evaluated(packageForRaildev(afterTree));
  const live = await liveProject(facts);
  const config = differences(file, live.project).filter(difference => !permanent(difference, file));
  // On raildev a service whose packed source is already what runs has been shipped.
  const alreadyLive = Object.keys(roots).filter(name => !config.some(difference => difference.resource === name && /^(start command|pre-deploy)$/.test(difference.field)));
  const plan = planMerge({ before: options.before, after: options.after, file, roots, config, changed, live: live.facts.services.map(service => service.name), alreadyLive });
  // The platform's own answer to the same question: `railway config plan` on the same file (exit 0: up to date; 2: changes).
  const cli = await app.config(facts, ["plan", "--detailed-exit-code"]);
  if (cli.status !== 0 && cli.status !== 2) throw new Error(`railway config plan failed (${cli.status}):\n${cli.output.trim().split("\n").slice(-8).join("\n")}`);
  const platformPlan = { changes: cli.status === 2, lines: cli.output.split("\n").filter(line => /^\s*(Plan:|[+~-] |✓)/.test(line)).map(line => line.trim().replace(/[A-Za-z0-9+/=]{60,}/g, "<packed>")) };
  if (platformPlan.changes) plan.nothingToShip = false;
  const planSeconds = seconds(Date.now() - t0);
  log(renderPlan(plan, target));
  log(`\n  railway config plan: ${platformPlan.lines.join(" | ") || (platformPlan.changes ? "changes" : "up to date")}`);

  const start = await running(facts);
  const report: TriggerReport = {
    what: "What Railway does when a connected branch moves (deploy from the repository + sync the environment from the IaC file), performed by a test stand-in because raildev has no GitHub integration and cannot deploy built images.",
    target: { project: facts.projectName, projectId: facts.projectId, environmentId: facts.environmentId },
    before: options.before,
    after: options.after,
    startedAt: new Date(t0).toISOString(),
    dryRun: Boolean(options.dryRun),
    plan,
    platformPlan,
    outcome: plan.nothingToShip ? "nothing-to-ship" : "planned",
    applied: [],
    untouched: {},
    health: { before: await health(start, file), after: {} },
    timings: { planSeconds, applySeconds: 0, deploySeconds: {}, verifySeconds: 0, totalSeconds: 0 },
    verdict: "",
  };
  const finish = (verdict: string) => {
    report.verdict = verdict;
    report.finishedAt = new Date().toISOString();
    report.timings.totalSeconds = seconds(Date.now() - t0);
    log(`\n${verdict}`);
    return report;
  };
  if (plan.nothingToShip) return finish("Nothing to ship. Nothing was changed.");
  if (options.dryRun) return finish("Dry run: planned only. Nothing was changed.");

  // ---- 2 + 3. apply and deploy, wave by wave
  const dataBefore = await readData(facts);
  // Waves hold a later service back on the PREVIOUS commit's source. With no previous commit to hold it on
  // (before = after: syncing the environment to one commit), everything goes in one apply.
  if (options.before === options.after && plan.waves.length > 1) plan.waves = [plan.waves.flat().sort()];
  const waves = plan.waves.length ? plan.waves : [[]];
  let failed: DeployResult | undefined;
  for (let index = 0; index < waves.length && !failed; index++) {
    const later = waves.slice(index + 1).flat().filter(name => name in roots);
    packageForRaildev(afterTree, Object.fromEntries(later.map(name => [name, beforeTree])), roots);
    const startedWave = Date.now();
    const beforeWave = await running(facts);
    log(`\nWave ${index + 1} of ${waves.length}: ${waves[index]!.join(", ") || "config only"}${index === 0 ? " (with the IaC file's changes)" : ""}`);
    const applied = await apply(facts, `wave ${index + 1}`);
    log(`  railway config apply: done in ${applied.seconds}s`);
    const deployments = await waitForNew(facts, beforeWave, waves[index]!, startedWave);
    report.applied.push({ wave: index + 1, services: waves[index]!, applySeconds: applied.seconds, deployments });
    report.timings.applySeconds = seconds((report.timings.applySeconds + applied.seconds) * 1000);
    for (const deployment of deployments) report.timings.deploySeconds[deployment.service] = deployment.seconds;
    failed = deployments.find(deployment => deployment.status !== "SUCCESS");
  }

  // ---- failure: say what failed, put the config back
  if (failed) {
    const error = (failed.logs ?? []).filter(line => /fail|error|duplicate|violat|could not|denied|exception/i.test(line)).slice(-12);
    log(`\n${failed.service}: deployment ${failed.to} is ${failed.status}`);
    for (const line of (failed.logs ?? []).slice(-25)) log(`    | ${line}`);
    report.failure = { service: failed.service, deploymentId: failed.to, status: failed.status, error: error.length ? error : (failed.logs ?? []).slice(-12), restored: { applied: false, note: "" } };
    report.outcome = "failed";
    try {
      log(`\nApplying the previous commit's IaC file (${options.before.slice(0, 7)}) again, so the environment's config is what main said before the merge`);
      packageForRaildev(beforeTree);
      const beforeRestore = await running(facts);
      const startedRestore = Date.now();
      const restored = await apply(facts, "restore");
      // Every service the failed attempt gave new config gets a deployment of the previous config; anything that never changed does not.
      const touched = report.applied.flatMap(wave => wave.services);
      const deployments = await waitForNew(facts, beforeRestore, touched, startedRestore);
      const previous = evaluated(join(STAGE, ".railway", "railway.ts"));
      const left = differences(previous, (await liveProject(facts)).project).filter(difference => !permanent(difference, previous));
      report.failure.restored = {
        applied: true,
        applySeconds: restored.seconds,
        deployments,
        configMatchesPreviousCommit: left.length === 0,
        note: left.length === 0 ? "The environment's config matches the previous commit's IaC file again." : `Still different from the previous commit's file: ${left.map(difference => `${difference.resource} ${difference.field}`).join("; ")}`,
      };
      if (left.length === 0 && deployments.every(deployment => deployment.status === "SUCCESS")) report.outcome = "failed-and-restored";
    } catch (caught) {
      report.failure.restored.note = `Could not restore: ${caught instanceof Error ? caught.message : String(caught)}`;
    }
  }

  // ---- 4. verify production
  const verifyStarted = Date.now();
  const end = await running(facts);
  for (const name of plan.untouched) report.untouched[name] = { before: start[name]?.deploymentId ?? null, after: end[name]?.deploymentId ?? null, same: start[name]?.deploymentId === end[name]?.deploymentId };
  for (const [name, state] of Object.entries(end)) {
    const path = file.resources.find(resource => resource.name === name)?.deploy?.healthcheckPath;
    if (state.domain && path) await app.waitForHttp(`https://${state.domain}${path}`, `${name} health`, 120_000).catch(() => undefined);
  }
  report.health.after = await health(end, file);
  // Where production answers, in the stand-in's own lines: for each service whose health was asked, the address that was
  // really asked and the status it really gave (`api https://<domain>/health 200`). A deploy's output is the only place
  // a person at the push learns production's address; nothing here is invented.
  for (const [name, state] of Object.entries(end)) {
    const path = file.resources.find(resource => resource.name === name)?.deploy?.healthcheckPath;
    const status = path ? report.health.after[`${name} ${path}`] : undefined;
    if (state.domain && path && status !== undefined) log(`  ${name} https://${state.domain}${path} ${status}`);
  }
  const dataAfter = await readData(facts);
  const data = compareData(dataBefore, dataAfter);
  report.data = { before: dataBefore.migration, after: dataAfter.migration, ...data };
  report.timings.verifySeconds = seconds(Date.now() - verifyStarted);
  for (const line of data.lines) log(`  ${line}`);

  const healthy = Object.values(report.health.after).every(status => status === 200);
  const leftAlone = Object.values(report.untouched).every(entry => entry.same);
  if (failed) {
    const migrated = dataAfter.migration.version !== dataBefore.migration.version;
    return finish(
      `NOT SHIPPED. ${failed.service}'s deployment ${failed.status}. Production ${healthy ? "is serving (health 200)" : "IS NOT HEALTHY"} at schema version ${dataAfter.migration.version}${migrated ? ` (was ${dataBefore.migration.version}: a migration committed before the failure and was NOT undone)` : " (unchanged)"}; data ${data.ok ? "unchanged" : "CHANGED"}. ${report.failure!.restored.note}`,
    );
  }
  report.outcome = "shipped";
  const ok = healthy && leftAlone && data.ok;
  return finish(`${ok ? "SHIPPED" : "SHIPPED WITH PROBLEMS"} ${options.after.slice(0, 7)}: ${report.applied.flatMap(wave => wave.deployments).map(deployment => `${deployment.service} in ${deployment.seconds}s`).join(", ")}; health ${healthy ? "200" : JSON.stringify(report.health.after)}; untouched services ${leftAlone ? "kept their deployments" : "CHANGED"}; data invariants ${data.ok ? "hold" : "BROKEN"}.`);
}

// ================================================================ command

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const repo = flag("--repo");
  const before = flag("--before");
  const after = flag("--after");
  try {
    if (!repo || !before || !after) throw new Error("usage: merge-trigger.ts --repo <repository> --before <sha> --after <sha> [--dry-run] [--json] [--report <file>]");
    const report = await mergeTrigger({ repo, before: git(repo, ["rev-parse", before]), after: git(repo, ["rev-parse", after]), dryRun: args.includes("--dry-run") });
    const file = flag("--report");
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    }
    if (args.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.outcome === "failed" || report.outcome === "failed-and-restored" || /PROBLEMS/.test(report.verdict)) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`merge trigger: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

export type { Resource };
