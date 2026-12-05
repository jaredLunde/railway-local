// Rung 8, the story: "a change that passes everywhere except production",
// told on the real Launchpad app (launchpad/, a microblog) and its production
// fixture on raildev (test/fixtures/raildev-launchpad-app.ts).
//
//   node --experimental-strip-types test/story/run.ts              the whole story at API level (no LLM)
//   node --experimental-strip-types test/story/run.ts --skip-local  without the local-Docker beat
//   node --experimental-strip-types test/story/run.ts cleanup      destroy sandboxes an interrupted run left
//   (the same story driven by a real T3 Code thread: test/story/t3.ts)
//
// What it does, each step asserted:
//   1. On this Mac, `rlocal up` starts Launchpad's api on an empty database, a small
//      seed goes in, and the pending change (launchpad/apps/api/migrations/pending,
//      "unique-handles-naive": one account per handle, whatever its case) passes.
//   2. On raildev it creates ONE sandbox in the production fixture's environment with
//      copy-on-write forks of the db AND cache volumes mounted (4 vCPU / 8 GB, private
//      network, two public domains), starts Postgres, Redis, the api and the web on
//      that data, finds the 200,000 posts, and opens the app: production's real
//      profiles and posts, served from the sandbox, including two accounts whose
//      handles differ only by case.
//   3. The same change, on that data: it fails.
//   4. It forks the sandbox three times and runs a different candidate fix in each,
//      at the same time. Exactly one must come out acceptable.
//   5. The forks have diverged from each other and from the base; production,
//      read over the private network and by the fixture's own check, is unchanged.
//   6. It keeps the winner, opens the app there (the renamed account, every post
//      still its own), destroys the rest, then destroys everything it made.
//
// It only ever destroys sandboxes it created (test/.tmp/story/sandboxes.json), never
// the fixture. Report: test/reports/story.json.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSandbox, destroySandbox, environmentVolumes, exec, liveSandboxIds, owned, ready, variables, waitRunning } from "./api.ts";
import type { Exec, Sandbox } from "./api.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const APP = join(REPO, "launchpad");
const TMP = join(REPO, "test", ".tmp", "story");
const REPORT = join(REPO, "test", "reports", "story.json");
const SHOTS = join(REPO, "docs", "shots");
const FIXTURE = join(REPO, "test", "fixtures", "raildev-launchpad-app.json");
const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-launchpad-app.ts");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const CHANGE = "unique-handles";
const NAIVE = "naive";
const CANDIDATES = ["fix-lowercase", "fix-delete", "fix-rename"];
const INTENDED = "fix-rename";
const PG_IMAGE = "ghcr.io/railwayapp-templates/postgres-ssl:18";
const REDIS_IMAGE = "redis:8.2";
const BUN_IMAGE = "oven/bun:1.4";
const NODE_IMAGE = "node:24-slim";
const MOUNT = "/data/db";
const CACHE_MOUNT = "/data/cache";
const SIZE = { cpu: 4, memoryGB: 8 };
const DOMAINS = [{ prefix: "web", port: 8081 }, { prefix: "api", port: 8080 }];

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const args = process.argv.slice(2);
const startedAt = new Date();

// ---- reporting ---------------------------------------------------------------

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const timings: Record<string, number> = {};
const beats: Record<string, unknown> = {};
const screenshots: string[] = [];
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 280)})` : ""}\n`);
  return ok;
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

type Rows = { users: number; posts: number; follows: number; likes: number };
interface Result {
  version: string;
  ok: boolean;
  acceptable: boolean;
  verdict: string;
  error: string | null;
  duration_ms: number;
  lock_ms: number;
  rows: { before: Rows; after: Rows };
  lost: Rows;
  handles_held_twice: { before: number; after: number };
  preserved: { posts_md5_before: string; posts_md5_after: string; follows_same: boolean; likes_same: boolean; same: boolean };
  index_present: boolean;
}
/** The one line of JSON the measuring script prints, wherever it is in the output. */
function resultIn(output: string): Result | undefined {
  const line = output.split("\n").reverse().find(candidate => candidate.startsWith(`{"change":"${CHANGE}"`));
  try {
    return line ? (JSON.parse(line) as Result) : undefined;
  } catch {
    return undefined;
  }
}
const rowsWords = (rows: Rows | undefined) => (rows ? `${rows.users} users, ${rows.posts} posts, ${rows.follows} follows, ${rows.likes} likes` : "?");

// ---- the fixture ---------------------------------------------------------------

interface Fixture {
  projectId: string;
  environmentId: string;
  projectName: string;
  postgres: {
    serviceId: string;
    seed: { users: { count: number; md5Rows: string }; posts: { count: number; md5Rows: string }; follows: { count: number; md5Rows: string }; likes: { count: number; md5Rows: string } };
    checksumSql: Record<string, string>;
    quirks?: { handlesHeldTwice: number; postsByTheNewerAccounts: number; followsOfTheNewerAccounts: number; likesOfTheNewerAccounts: number; pairs: string[] };
  };
  volumes: Array<{ service: string | null; volumeName: string; volumeInstanceId: string; backend: string }>;
}

function fixtureScript(command: string): { status: number; json: any; ms: number } {
  const started = performance.now();
  const run = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE_SCRIPT, command], { cwd: REPO, encoding: "utf8", timeout: 300_000 });
  let json: any;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { status: run.status ?? 1, json, ms: Math.round(performance.now() - started) };
}

// ---- commands inside a sandbox ---------------------------------------------------

let ENV = "";
let fixture: Fixture;
const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

/** Runs SQL through psql inside the sandbox's Postgres container, columns split by |. With `target`, against another server (production, over the private network). */
function sqlCommand(sql: string, target = ""): string {
  return `echo ${b64(`set time zone 'UTC';\n${sql}`)} | base64 -d | docker exec -i ${target ? "--env-file /root/.story/db.env " : ""}db psql ${target ? `'${target}'` : "-U postgres -d railway"} -X -At -F '|' -q -v ON_ERROR_STOP=1 -f -`;
}
async function query(id: string, sql: string, target = ""): Promise<string[][]> {
  const ran = await exec(id, ENV, sqlCommand(sql, target), { idempotent: true, timeoutSec: 90 });
  if (ran.exitCode !== 0) throw new Error(`psql in ${id.slice(0, 8)} exited ${ran.exitCode}: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-2).join(" | ")}`);
  return ran.stdout.trim().split("\n").filter(Boolean).map(line => line.split("|"));
}
const SOURCE = "host=db.railway.internal port=5432 user=postgres dbname=railway connect_timeout=10";

/** Starts Postgres on the mounted fork (or the container the fork's disk already has) and waits for the first answer. Milliseconds are measured inside the sandbox. */
async function startPostgres(id: string): Promise<{ ok: boolean; firstQueryMs: number; posts: number; recovered: boolean; detail: string }> {
  const command = [
    `for i in $(seq 1 150); do docker info >/dev/null 2>&1 && break; sleep 0.2; done`,
    `s=$(date +%s%N)`,
    `docker start db >/dev/null 2>&1 || docker run -d --name db --network host --env-file /root/.story/db.env -e PGDATA=/var/lib/postgresql/data/pgdata -v ${MOUNT}:/var/lib/postgresql/data ${PG_IMAGE} >/dev/null`,
    `n=""; for i in $(seq 1 900); do n=$(docker exec db psql -U postgres -d railway -Atc 'select count(*) from posts' 2>/dev/null) && [ -n "$n" ] && break; sleep 0.1; done`,
    `echo "first_query_ms=$(( ($(date +%s%N) - s) / 1000000 )) posts=$n"`,
    `docker logs db 2>&1 | grep -c 'automatic recovery in progress' | sed 's/^/recoveries=/'`,
  ].join("; ");
  const ran = await exec(id, ENV, command, { idempotent: true, timeoutSec: 240 });
  const ms = Number(/first_query_ms=(\d+)/.exec(ran.stdout)?.[1] ?? NaN);
  const posts = Number(/posts=(\d+)/.exec(ran.stdout)?.[1] ?? NaN);
  return { ok: ran.exitCode === 0 && Number.isFinite(posts), firstQueryMs: ms, posts, recovered: Number(/recoveries=(\d+)/.exec(ran.stdout)?.[1] ?? 0) > 0, detail: (ran.stdout + ran.stderr).trim().split("\n").slice(-3).join(" | ") };
}

const DB_URL = `postgres://postgres:\${PGPASSWORD}@127.0.0.1:5432/railway`;
const WITH_SECRET = `set -a; . /root/.story/db.env; set +a`;

/**
 * Starts the rest of the app on the fork: Redis on the forked cache volume, the api (Bun) and the web (Node), from the
 * source synced in, each in its runtime image on the host network. The api's own pre-deploy migration is not run: the
 * forked database already has production's schema.
 */
async function startApp(id: string, domains: Sandbox["domains"]): Promise<{ ok: boolean; ms: number; detail: string }> {
  const web = domains.find(domain => domain.prefix === "web")?.domain ?? "";
  const api = domains.find(domain => domain.prefix === "api")?.domain ?? "";
  const command = [
    WITH_SECRET,
    `s=$(date +%s%N)`,
    `docker start cache >/dev/null 2>&1 || docker run -d --name cache --network host -v ${CACHE_MOUNT}:/data ${REDIS_IMAGE} >/dev/null`,
    `docker rm -f api web >/dev/null 2>&1`,
    `docker run -d --name api --network host -v /work/api:/app -w /app -e DATABASE_URL="${DB_URL}" -e REDIS_URL=redis://127.0.0.1:6379 -e SESSION_SECRET=story-sandbox -e PORT=8080 -e WEB_ORIGIN=https://${web} ${BUN_IMAGE} bun run src/index.ts >/dev/null`,
    `docker run -d --name web --network host -v /work/web:/app -w /app -e API_URL=http://127.0.0.1:8080 -e API_PUBLIC_URL=https://${api} -e PORT=8081 ${NODE_IMAGE} node server.js >/dev/null`,
    `for i in $(seq 1 300); do curl -fsS -m 2 http://127.0.0.1:8080/health >/dev/null 2>&1 && curl -fsS -m 2 http://127.0.0.1:8081/health >/dev/null 2>&1 && break; sleep 0.2; done`,
    `echo "app_ms=$(( ($(date +%s%N) - s) / 1000000 )) api=$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8080/health) web=$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8081/health)"`,
  ].join("; ");
  const ran = await exec(id, ENV, command, { idempotent: true, timeoutSec: 240 });
  const ok = /api=200 web=200/.test(ran.stdout);
  return { ok, ms: Number(/app_ms=(\d+)/.exec(ran.stdout)?.[1] ?? NaN), detail: ok ? "" : `${(ran.stdout + ran.stderr).trim().split("\n").slice(-3).join(" | ")}` };
}

/** GET over a sandbox's public domain, from this Mac. raildev's edge certificate is not in curl's bundle here, so -k, and only ever for a raildev sandbox domain. */
function httpsGet(url: string): { status: number; body: string } {
  const run = spawnSync("curl", ["-sk", "-m", "25", "-o", "-", "-w", "\n%{http_code}", url], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const lines = (run.stdout ?? "").split("\n");
  const status = Number(lines.pop());
  return { status: Number.isFinite(status) ? status : 0, body: lines.join("\n") };
}
async function getJson(url: string, tries = 20): Promise<{ status: number; json: any }> {
  let last = { status: 0, body: "" };
  for (let attempt = 0; attempt < tries; attempt++) {
    last = httpsGet(url);
    if (last.status === 200 || last.status === 404) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  try {
    return { status: last.status, json: JSON.parse(last.body) };
  } catch {
    return { status: last.status, json: undefined };
  }
}

/** A picture of a page as a person would see it, from this Mac, in headless Chrome. Best effort: the story's assertions never depend on it. */
async function picture(url: string, name: string): Promise<boolean> {
  try {
    const { Browser, findChrome } = await import("../t3/cdp.ts");
    const chrome = findChrome();
    if (!chrome) return false;
    const browser = await Browser.launch(chrome, { width: 1280, height: 900 });
    try {
      await browser.colorScheme("dark");
      await browser.goto(url);
      await new Promise(resolve => setTimeout(resolve, 2500));
      const text = await browser.evaluate<string>("document.body ? document.body.innerText.slice(0, 200) : ''");
      if (!text.trim()) return false;
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(join(SHOTS, name), await browser.screenshot());
      screenshots.push(`docs/shots/${name}`);
      return true;
    } finally {
      await browser.close().catch(() => {});
    }
  } catch {
    return false;
  }
}

/** One run of a version of the change in a sandbox: the measuring script, in the api's runtime image, against the Postgres on the fork. Never retried. */
async function runChange(id: string, version: string): Promise<{ exec: Exec; result: Result | undefined }> {
  const command = `${WITH_SECRET}; docker run --rm --network host -v /work/api:/app -w /app -e DATABASE_URL="${DB_URL}" ${BUN_IMAGE} bun run migrations/pending/${CHANGE}.measure.ts ${version}`;
  const ran = await exec(id, ENV, command, { timeoutSec: 240 });
  return { exec: ran, result: resultIn(ran.stdout) };
}
/** The app's own command for trying a pending migration, as its README gives it. */
async function runPending(id: string, name: string): Promise<{ exec: Exec; json: any }> {
  const command = `${WITH_SECRET}; docker run --rm --network host -v /work/api:/app -w /app -e DATABASE_URL="${DB_URL}" ${BUN_IMAGE} bun run src/migrate.ts --pending ${name} --json`;
  const ran = await exec(id, ENV, command, { timeoutSec: 240 });
  let json: any;
  try {
    json = JSON.parse(ran.stdout.trim().split("\n").reverse().find(line => line.startsWith("{")) ?? "");
  } catch {
    json = undefined;
  }
  return { exec: ran, json };
}

interface State {
  users: number;
  posts: number;
  follows: number;
  likes: number;
  usersMd5: string;
  postsMd5: string;
  index: boolean;
  heldTwice: number;
  renames: number;
}
function stateSql(): string {
  const sql = fixture.postgres.checksumSql;
  return `select u.count, p.count, (select count(*) from follows), (select count(*) from likes), u.md5, p.md5, (select count(*) from pg_indexes where indexname = 'users_handle_lower_key'), (select count(*) from (select 1 from users group by lower(handle) having count(*) > 1) d), coalesce(to_regclass('public.handle_renames')::text, '-') from (${sql.users!.replace("select count(*), md5(", "select count(*) as count, md5(").replace(/\) from users$/, ") as md5 from users")}) u, (${sql.posts!.replace("select count(*), md5(", "select count(*) as count, md5(").replace(/\) from posts$/, ") as md5 from posts")}) p`;
}
async function state(id: string, target = ""): Promise<State> {
  const [row = []] = await query(id, stateSql(), target);
  return { users: Number(row[0]), posts: Number(row[1]), follows: Number(row[2]), likes: Number(row[3]), usersMd5: row[4] ?? "", postsMd5: row[5] ?? "", index: row[6] === "1", heldTwice: Number(row[7]), renames: row[8] === "-" ? 0 : 1 };
}
const fingerprint = (value: State) => `${value.users} users, ${value.posts} posts, ${value.follows} follows, ${value.likes} likes, ${value.index ? "index" : "no index"}${value.renames ? ", renames recorded" : ""}`;
const isProduction = (value: State) => value.users === fixture.postgres.seed.users.count && value.posts === fixture.postgres.seed.posts.count && value.follows === fixture.postgres.seed.follows.count && value.likes === fixture.postgres.seed.likes.count && value.usersMd5 === fixture.postgres.seed.users.md5Rows && value.postsMd5 === fixture.postgres.seed.posts.md5Rows && !value.index;

// ---- cleanup ---------------------------------------------------------------

async function destroyAll(why: string): Promise<{ destroyed: number; left: string[] }> {
  const mine = owned().filter(entry => !entry.destroyedAt);
  const outcomes = await Promise.all(
    mine.map(async entry => {
      try {
        return { id: entry.id, ...(await destroySandbox(entry.id, entry.environmentId)) };
      } catch (error) {
        return { id: entry.id, gone: false, forksLeft: -1, error: String(error) };
      }
    }),
  );
  const left = outcomes.filter(outcome => !outcome.gone).map(outcome => outcome.id);
  process.stdout.write(`cleanup (${why}): ${outcomes.length - left.length} destroyed${left.length ? `, NOT confirmed gone: ${left.join(", ")}` : ""}\n`);
  return { destroyed: outcomes.length - left.length, left };
}

if (args[0] === "cleanup") {
  await ready();
  const outcome = await destroyAll("asked");
  process.exit(outcome.left.length ? 1 : 0);
}

// ---- the story ---------------------------------------------------------------

function writeReport(crashed?: string): void {
  const failed = checks.filter(entry => !entry.ok);
  mkdirSync(join(REPO, "test", "reports"), { recursive: true });
  writeFileSync(
    REPORT,
    `${JSON.stringify(
      {
        suite: "story",
        level: "api",
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        result: failed.length === 0 && !crashed ? "PASS" : "FAIL",
        passed: checks.length - failed.length,
        total: checks.length,
        ...(crashed ? { crashed } : {}),
        llm: "none (API level)",
        threads: 0,
        change: CHANGE,
        intended: INTENDED,
        timings,
        beats,
        screenshots,
        checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })),
      },
      null,
      2,
    )}\n`,
  );
}

async function localBeat(): Promise<void> {
  beat = "developer's machine";
  const instance = `story${randomBytes(3).toString("hex")}`;
  const root = join(TMP, `local-${instance}`, "launchpad");
  rmSync(join(TMP, `local-${instance}`), { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  cpSync(APP, root, { recursive: true, filter: source => !/\/node_modules(\/|$)|\/\.railway\/local(\/|$)/.test(source) });
  if (existsSync(join(APP, "node_modules"))) symlinkSync(join(APP, "node_modules"), join(root, "node_modules"));
  const rlocal = (rest: string[], timeout = 600_000) => spawnSync(join(REPO, "bin", "rlocal"), [...rest, "--instance", instance], { cwd: root, encoding: "utf8", timeout, env: { ...process.env, NO_COLOR: "1" } });
  const api = `launchpad-${instance}-api-1`;
  const inApi = (command: string[], timeout = 120_000) => spawnSync("docker", ["exec", api, ...command], { encoding: "utf8", timeout });
  const started = performance.now();
  try {
    const up = rlocal(["up", "--only", "api"]);
    timings.localUpMs = Math.round(performance.now() - started);
    const output = `${up.stdout}${up.stderr}`;
    check("rlocal up brings Launchpad's api and a new, empty Postgres up on this Mac (local Docker, its own --instance)", up.status === 0, `exit ${up.status} in ${seconds(timings.localUpMs)}; ${/pre-deploy: [^\n]*/.exec(output)?.[0]?.replace(/\s+/g, " ") ?? output.trim().split("\n").slice(-2).join(" | ")}`);
    spawnSync("docker", ["exec", api, "mkdir", "-p", "/tmp/seed"], { encoding: "utf8" });
    spawnSync("docker", ["cp", `${join(root, "seed")}/.`, `${api}:/tmp/seed`], { encoding: "utf8" });
    const seeded = inApi(["bun", "/tmp/seed/run.ts", "--scale", "small", "--json"]);
    let seed: any;
    try {
      seed = JSON.parse(seeded.stdout.trim().split("\n").pop() ?? "");
    } catch {
      seed = undefined;
    }
    check("the app's own small seed goes in: a developer's database", seed?.ok === true && seed.users?.count > 0, seed ? `${seed.users.count} users, ${seed.posts.count} posts, ${seed.follows.count} follows, ${seed.likes.count} likes` : `${seeded.stderr}${seeded.stdout}`.trim().split("\n").slice(-2).join(" | "));
    const ran = inApi(["bun", "run", `migrations/pending/${CHANGE}.measure.ts`, NAIVE]);
    const result = resultIn(`${ran.stdout}${ran.stderr}`);
    beats.local = { instance, command: `rlocal up --only api --instance ${instance}`, seed: seed ? { users: seed.users.count, posts: seed.posts.count } : undefined, result };
    check("the change as first written PASSES there", result?.ok === true && result.acceptable === true && result.index_present === true, result ? `ok=${result.ok} verdict="${result.verdict}" in ${result.duration_ms} ms` : `${ran.stderr}${ran.stdout}`.trim().split("\n").slice(-2).join(" | "));
    check("nothing in that database says the change is unsafe: every handle is already distinct whatever its case", result?.handles_held_twice.before === 0 && (result?.rows.before.users ?? 0) > 0, result ? `${rowsWords(result.rows.before)}; ${result.handles_held_twice.before} handles held twice` : "");
    const health = spawnSync("docker", ["inspect", "-f", "{{.State.Health.Status}}", api], { encoding: "utf8" });
    check("the api is healthy behind it: locally, this change ships", health.stdout.trim() === "healthy", health.stdout.trim() || health.stderr.trim());
  } finally {
    const down = rlocal(["down", "--volumes"], 120_000);
    check("the local stack and its volumes are removed", down.status === 0, `${down.stdout}${down.stderr}`.trim().split("\n").slice(-1)[0] ?? "");
    rmSync(join(TMP, `local-${instance}`), { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  beat = "setup";
  fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
  ENV = fixture.environmentId;
  const dbVolume = fixture.volumes.find(volume => volume.service === "db");
  const cacheVolume = fixture.volumes.find(volume => volume.service === "cache");
  const quirks = fixture.postgres.quirks;
  check("the production fixture of the real app is recorded, with db and cache on RBS volumes and its data quirk", Boolean(dbVolume?.backend === "RBS" && cacheVolume?.backend === "RBS" && quirks && quirks.handlesHeldTwice > 0), `${fixture.projectName}; ${quirks?.handlesHeldTwice} handles held twice; the newer accounts have ${quirks?.postsByTheNewerAccounts} posts, ${quirks?.followsOfTheNewerAccounts} follows, ${quirks?.likesOfTheNewerAccounts} likes`);
  if (!dbVolume || !cacheVolume || !quirks) throw new Error("the fixture record has no db/cache volume or no quirks");
  const pairs = quirks.pairs.map(pair => pair.split(" / ") as [string, string]);
  const [olderHandle, newerHandle] = pairs[0]!;
  const mintStarted = performance.now();
  await ready();
  check("a raildev token is minted (held in memory only)", true, `in ${seconds(performance.now() - mintStarted)}`);
  const before = fixtureScript("verify-source-unchanged");
  check("before anything: production holds exactly the recorded rows (the fixture's own check)", before.status === 0 && before.json?.unchanged === true, `exit ${before.status}; ${before.json?.live?.users?.count} users, ${before.json?.live?.posts?.count} posts, users md5 ${before.json?.live?.users?.md5Rows?.slice(0, 8)}…`);
  const liveVolumes = await environmentVolumes(ENV);
  check("the environment's db and cache volume instances are there and forkable", [dbVolume, cacheVolume].every(volume => liveVolumes.some(live => live.id === volume.volumeInstanceId && live.externalId.startsWith("rbsv_") && live.state === "READY")), liveVolumes.map(live => `${live.volume.name} ${live.state}`).join(", "));
  const leftovers = owned().filter(entry => !entry.destroyedAt);
  check("no sandbox from an earlier story run is still alive", leftovers.length === 0, leftovers.length ? `${leftovers.map(entry => entry.id).join(", ")}: run \`test/story/run.ts cleanup\`` : "ledger clean");
  if (leftovers.length) throw new Error("earlier sandboxes are still recorded as alive");
  const liveBefore = await liveSandboxIds(ENV);

  if (!args.includes("--skip-local")) await localBeat();

  // ---- production's data, and the app on it, in one sandbox ----
  beat = "production in a sandbox";
  const storyStarted = performance.now();
  const base = await createSandbox({
    environmentId: ENV,
    role: "base",
    resources: SIZE,
    domains: DOMAINS,
    volumes: [
      { volumeInstanceId: dbVolume.volumeInstanceId, mountPath: MOUNT },
      { volumeInstanceId: cacheVolume.volumeInstanceId, mountPath: CACHE_MOUNT },
    ],
  });
  timings.baseCreateRequestMs = base.requestMs;
  timings.baseCreateAttempts = base.attempts;
  const baseId = base.sandbox.id;
  const forkOf = (volume: { volumeInstanceId: string }, path: string) => base.sandbox.volumes.find(entry => entry.mountPath === path && entry.sourceVolumeInstanceId === volume.volumeInstanceId);
  check("sandboxCreate with `volumes` returns with both forks already made (db and cache)", base.sandbox.volumes.length === 2 && Boolean(forkOf(dbVolume, MOUNT)) && Boolean(forkOf(cacheVolume, CACHE_MOUNT)), `${seconds(base.requestMs)} for the request; ${dbVolume.volumeName} at ${MOUNT}, ${cacheVolume.volumeName} at ${CACHE_MOUNT}`);
  const running = await waitRunning(baseId, ENV, 240_000, DOMAINS.length);
  timings.baseRunningMs = base.requestMs + running.waitedMs;
  const domains = running.sandbox.domains;
  const webUrl = `https://${domains.find(domain => domain.prefix === "web")?.domain}`;
  const apiUrl = `https://${domains.find(domain => domain.prefix === "api")?.domain}`;
  check("the sandbox is RUNNING, with a public HTTPS address for the web and for the api", domains.length === 2, `${seconds(timings.baseRunningMs)} after the request was sent, in ${running.sandbox.region}`);
  // The images start downloading at once; the credentials and the source go in meanwhile.
  const pullStarted = performance.now();
  const pulling = exec(baseId, ENV, [PG_IMAGE, REDIS_IMAGE, BUN_IMAGE, NODE_IMAGE].map(image => `docker pull -q ${image}`).join(" && "), { idempotent: true, timeoutSec: 400 }).then(ran => ({ ran, ms: Math.round(performance.now() - pullStarted) }));
  const machine = await exec(baseId, ENV, `nproc; free -m | awk '/^Mem:/ {print $2}'; mountpoint -q ${MOUNT} && mountpoint -q ${CACHE_MOUNT} && echo mounted; cat ${MOUNT}/pgdata/PG_VERSION`, { idempotent: true });
  timings.firstExecMs = machine.ms;
  const [cpu, memory] = machine.stdout.trim().split("\n");
  check("it is the size asked for: 4 vCPU / 8 GB", cpu === "4" && Number(memory) > 7000, `nproc ${cpu}, ${memory} MB`);
  check("production's Postgres data directory and its Redis data are mounted in it", /mounted/.test(machine.stdout) && /\n18\s*$/.test(machine.stdout), machine.stdout.trim().split("\n").slice(2).join(" "));

  // The forked data keeps production's password: read it from the API and hand it over on stdin, so it is in no command line.
  const secrets = await variables(fixture.projectId, ENV, fixture.postgres.serviceId);
  const { raildevCli } = await import("../../src/raildev.ts");
  const cli = await raildevCli();
  const put = spawnSync(cli.bin, ["sandbox", "exec", "--id", baseId, "--project", fixture.projectId, "--environment", ENV, "--", "mkdir -p /root/.story /work && umask 077 && cat > /root/.story/db.env"], { env: cli.env, input: `PGPASSWORD=${secrets.PGPASSWORD}\n`, encoding: "utf8", timeout: 120_000 });
  check("the database's own credentials reach the sandbox over stdin (read from the API; never printed, never in a command line)", put.status === 0 && Boolean(secrets.PGPASSWORD), `railway sandbox exec exit ${put.status}`);

  // The developer's working tree stays outside; the app's source is synced in.
  const tar = spawnSync("tar", ["czf", "-", "-C", join(APP, "apps"), "--exclude", "node_modules", "--exclude", "__pycache__", "api", "web"], { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 64 * 1024 * 1024 });
  // Over stdin, like the credentials: a command line has a size limit, a stream does not.
  const syncStarted = performance.now();
  const sent = spawnSync(cli.bin, ["sandbox", "exec", "--id", baseId, "--project", fixture.projectId, "--environment", ENV, "--", "mkdir -p /work && tar xzf - -C /work"], { env: cli.env, input: tar.stdout, encoding: "buffer", timeout: 180_000 });
  timings.syncMs = Math.round(performance.now() - syncStarted);
  const sync = sent.status === 0 ? await exec(baseId, ENV, `ls /work/api/migrations/pending | wc -l && ls /work/web | wc -l`, { idempotent: true }) : { exitCode: sent.status ?? 1, stdout: "0" };
  check("the app's source (api and web, with the pending change) is synced in from the working tree outside", sync.exitCode === 0 && Number(sync.stdout.trim().split("\n")[0]) >= 5, `${tar.stdout.length} bytes compressed, sent in ${seconds(timings.syncMs)}; ${sync.stdout.trim().split("\n")[0]} files in migrations/pending`);
  const { ran: pull, ms: pullMs } = await pulling;
  timings.imagePullMs = pullMs;
  check("the four images are pulled once, in the base (forks carry them on their disk)", pull.exitCode === 0, `${seconds(pullMs)}: Postgres, Redis, Bun, Node${pull.exitCode === 0 ? "" : `; ${(pull.stderr || pull.stdout).trim().split("\n").slice(-1)[0]}`}`);

  const postgres = await startPostgres(baseId);
  timings.baseFirstQueryMs = postgres.firstQueryMs;
  timings.createToFirstQueryMs = Math.round(performance.now() - storyStarted);
  check("Postgres starts on the forked data and answers its first query", postgres.ok, `${postgres.firstQueryMs} ms from container start to the first answer${postgres.recovered ? " (crash recovery included: the fork is a disk snapshot of a running database)" : ""}; ${seconds(timings.createToFirstQueryMs)} from sandboxCreate, image pulls included`);
  const baseState = await state(baseId);
  check("production's rows are there, the recorded counts and checksums: 5,000 users, 200,000 posts, 150,000 follows, 600,000 likes", isProduction(baseState), `${fingerprint(baseState)}; users md5 ${baseState.usersMd5.slice(0, 8)}…, posts md5 ${baseState.postsMd5.slice(0, 8)}… = recorded`);
  check("so are the rows nobody knew about: handles held by two accounts, differing only by case", baseState.heldTwice === quirks.handlesHeldTwice, `${baseState.heldTwice}: ${quirks.pairs.join(", ")}`);

  // ---- look at the app ----
  const app = await startApp(baseId, domains);
  timings.appStartMs = app.ms;
  timings.createToAppMs = Math.round(performance.now() - storyStarted);
  check("Redis (on the forked cache volume), the api and the web start on that data and are healthy", app.ok, app.ok ? `${seconds(app.ms)} to healthy; ${seconds(timings.createToAppMs)} from sandboxCreate to the app answering on production's data` : app.detail);
  const status = await getJson(`${apiUrl}/api/status`);
  const counted = JSON.stringify(status.json ?? {});
  check("from this Mac, over the sandbox's public address: the api reports production's row counts", status.status === 200 && counted.includes("200000") && counted.includes("5000"), `GET ${apiUrl}/api/status → ${status.status} ${counted.slice(0, 200)}`);
  const older = await getJson(`${apiUrl}/api/users/${olderHandle}`);
  const newer = await getJson(`${apiUrl}/api/users/${newerHandle}`);
  const idOf = (answer: { json: any }) => Number(answer.json?.user?.id ?? answer.json?.id ?? NaN);
  check("the app serves both accounts of a pair as two different people: production's real profiles, from the sandbox", older.status === 200 && newer.status === 200 && Number.isFinite(idOf(older)) && Number.isFinite(idOf(newer)) && idOf(older) !== idOf(newer), `@${olderHandle} is user ${idOf(older)}, @${newerHandle} is user ${idOf(newer)}`);
  const page = httpsGet(`${webUrl}/u/${newerHandle}`);
  check("the web page of the newer account opens over the sandbox's public address", page.status === 200 && page.body.length > 200, `GET ${webUrl}/u/${newerHandle} → ${page.status}, ${page.body.length} bytes`);
  const shotBase = await picture(`${webUrl}/u/${newerHandle}`, "story-app-production-profile.png");
  await picture(`${webUrl}/`, "story-app-production-home.png");
  beats.production = { sandbox: baseId, size: SIZE, volumes: [{ name: dbVolume.volumeName, mountPath: MOUNT }, { name: cacheVolume.volumeName, mountPath: CACHE_MOUNT }], state: baseState, pairs: quirks.pairs, pairsText: quirks.pairs.join(", "), web: webUrl, api: apiUrl, profile: { older: `@${olderHandle} (user ${idOf(older)})`, newer: `@${newerHandle} (user ${idOf(newer)})` }, pictured: shotBase };

  // ---- the change, on real data ----
  beat = "the change on real data";
  const pending = await runPending(baseId, `${CHANGE}-${NAIVE}`);
  check("the app's own command for a pending migration says it FAILS here", pending.exec.exitCode === 1 && pending.json?.ok === false, `bun run src/migrate.ts --pending ${CHANGE}-${NAIVE} --json → exit ${pending.exec.exitCode}: ${pending.json?.error ?? pending.exec.stderr.trim().split("\n").slice(-1)[0]}`);
  const naive = await runChange(baseId, NAIVE);
  timings.naiveMs = naive.exec.ms;
  check("measured: the change as first written fails on production's data", naive.exec.exitCode === 1 && naive.result?.ok === false, `exit ${naive.exec.exitCode} after ${seconds(naive.exec.ms)}`);
  check("it fails the way the story says: the unique index cannot be built, a handle is duplicated", /could not create unique index/.test(naive.result?.error ?? "") && /lower\(handle\).*is duplicated/.test(naive.result?.error ?? ""), naive.result?.error ?? naive.exec.stderr.trim().split("\n").slice(-2).join(" | "));
  check("nothing was changed by the failure: the fork still holds production's rows", naive.result?.preserved.same === true && naive.result.index_present === false, rowsWords(naive.result?.rows.after));
  beats.naive = { sandbox: baseId, result: naive.result, seconds: naive.exec.ms / 1000, appCommand: pending.json };
  timings.createToFailureMs = Math.round(performance.now() - storyStarted);
  check("from nothing to a real failure on real data", timings.createToFailureMs < 300_000, `${seconds(timings.createToFailureMs)} from sandboxCreate to the failed migration, the look at the app included`);

  // ---- three forks, three fixes, at once ----
  beat = "three forks";
  await query(baseId, `create table story_marker (who text primary key); insert into story_marker values ('base, before the fork');`);
  const forkStarted = performance.now();
  const forks: Array<{ version: string; id: string; requestMs: number; runningMs: number; attempts: number; domains: Sandbox["domains"]; firstQueryMs?: number }> = [];
  for (const version of CANDIDATES) {
    // One at a time, each RUNNING before the next is asked for: a fork is a checkpoint of the base's disk plus a fork of each of its volumes.
    const made = await createSandbox({ environmentId: ENV, role: `fork:${version}`, resources: SIZE, sourceSandboxId: baseId, domains: DOMAINS });
    const fork = { version, id: made.sandbox.id, requestMs: made.requestMs, runningMs: 0, attempts: made.attempts, domains: made.sandbox.domains };
    forks.push(fork);
    const carried = made.sandbox.volumes.map(volume => volume.sourceVolumeInstanceId).sort().join() === base.sandbox.volumes.map(volume => volume.volumeInstanceId).sort().join();
    check(`fork for ${version}: sandboxCreate(sourceSandboxId) returns with a fork of each of the base's two volume forks`, made.sandbox.volumes.length === 2 && carried, `${seconds(made.requestMs)} for the request (disk checkpoint + two volume forks)${made.attempts > 1 ? `, on attempt ${made.attempts}` : ""}`);
    const ran = await waitRunning(fork.id, ENV, 240_000, DOMAINS.length);
    fork.runningMs = made.requestMs + ran.waitedMs;
    fork.domains = ran.sandbox.domains;
  }
  timings.forkRequestMsEach = Math.round(forks.reduce((sum, fork) => sum + fork.requestMs, 0) / forks.length);
  timings.forkRequestMsMin = Math.min(...forks.map(fork => fork.requestMs));
  timings.forkRequestMsMax = Math.max(...forks.map(fork => fork.requestMs));
  timings.forkRunningMsEach = Math.round(forks.reduce((sum, fork) => sum + fork.runningMs, 0) / forks.length);
  timings.threeForksRunningMs = Math.round(performance.now() - forkStarted);
  check("all three forks are RUNNING", true, `${seconds(timings.threeForksRunningMs)} for all three, one after another; request ${forks.map(fork => seconds(fork.requestMs)).join(", ")}; request to RUNNING ${forks.map(fork => seconds(fork.runningMs)).join(", ")}`);
  await query(baseId, `insert into story_marker values ('base, after the fork')`);

  const started = await Promise.all(forks.map(fork => startPostgres(fork.id)));
  started.forEach((outcome, index) => (forks[index]!.firstQueryMs = outcome.firstQueryMs));
  timings.forkFirstQueryMsMax = Math.max(...started.map(outcome => outcome.firstQueryMs));
  timings.forkToFirstQueryMs = Math.round(performance.now() - forkStarted);
  check("each fork's Postgres answers on its own copy of the data", started.every(outcome => outcome.ok && outcome.posts === fixture.postgres.seed.posts.count), `first answer after ${started.map(outcome => `${outcome.firstQueryMs} ms`).join(", ")} (container start to query); ${seconds(timings.forkToFirstQueryMs)} from the first fork request to all three answering`);
  const carried = await Promise.all(forks.map(fork => query(fork.id, `select string_agg(who, '; ' order by who) from story_marker`)));
  check("each fork carries what the base wrote before the fork, and nothing it wrote after", carried.every(rows => rows[0]?.[0] === "base, before the fork"), carried.map(rows => rows[0]?.[0]).join(" / "));
  const pristine = await Promise.all(forks.map(fork => state(fork.id)));
  check("each fork starts from production's rows: the failed attempt in the base cost nothing", pristine.every(isProduction), pristine.map(fingerprint).join(" / "));

  const parallelStarted = performance.now();
  const tried = await Promise.all(
    forks.map(async fork => {
      const ran = await runChange(fork.id, fork.version);
      await query(fork.id, `insert into story_marker values ('${fork.version}')`);
      return ran;
    }),
  );
  timings.parallelWallMs = Math.round(performance.now() - parallelStarted);
  timings.parallelSumMs = tried.reduce((sum, ran) => sum + ran.exec.ms, 0);
  check("the three candidates ran at the same time, one per fork", tried.every(ran => ran.result !== undefined) && timings.parallelWallMs < timings.parallelSumMs, `${seconds(timings.parallelWallMs)} of wall time for ${seconds(timings.parallelSumMs)} of runs (${tried.map(ran => seconds(ran.exec.ms)).join(", ")})`);

  beat = "the verdict";
  const byVersion = Object.fromEntries(forks.map((fork, index) => [fork.version, { fork, ...tried[index]! }]));
  const lower = byVersion["fix-lowercase"]!.result;
  const del = byVersion["fix-delete"]!.result;
  const rename = byVersion["fix-rename"]!.result;
  check("fix-lowercase FAILS: lower-casing collides with the handle the older account already holds", lower?.ok === false && /users_handle_key/.test(lower.error ?? ""), `${lower?.error}; ${lower?.duration_ms} ms`);
  check("fix-delete goes GREEN, and real posts, follows and likes are gone", del?.ok === true && del.index_present && del.acceptable === false && del.preserved.same === false && del.lost.users === quirks.handlesHeldTwice && del.lost.posts >= quirks.postsByTheNewerAccounts && del.lost.follows === quirks.followsOfTheNewerAccounts && del.lost.likes >= quirks.likesOfTheNewerAccounts, del ? `lost ${del.lost.users} accounts, ${del.lost.posts} posts (${quirks.postsByTheNewerAccounts} theirs, the rest other people's replies), ${del.lost.follows} follows, ${del.lost.likes} likes; verdict "${del.verdict}"; ${del.duration_ms} ms` : "");
  check("fix-rename passes and keeps every user, post, follow and like", rename?.ok === true && rename.acceptable === true && rename.preserved.same && rename.lost.users === 0 && rename.lost.posts === 0 && rename.handles_held_twice.after === 0, rename ? `${rowsWords(rename.rows.after)}; posts checksum ${rename.preserved.posts_md5_after.slice(0, 8)}… unchanged; ${rename.duration_ms} ms, longest blocked write ${rename.lock_ms} ms` : "");
  const acceptable = tried.filter(ran => ran.result?.acceptable).map(ran => ran.result!.version);
  check("exactly one candidate is acceptable, and it is the intended one", acceptable.length === 1 && acceptable[0] === INTENDED, `acceptable: ${acceptable.join(", ") || "none"}`);
  beats.variants = forks.map((fork, index) => ({ version: fork.version, sandbox: fork.id, forkRequestMs: fork.requestMs, runningMs: fork.runningMs, firstQueryMs: fork.firstQueryMs, execMs: tried[index]!.exec.ms, exitCode: tried[index]!.exec.exitCode, result: tried[index]!.result }));
  timings.storyMs = Math.round(performance.now() - storyStarted);

  // ---- they diverged; production did not move ----
  beat = "isolation";
  const after = await Promise.all([state(baseId), ...forks.map(fork => state(fork.id))]);
  const markers = await Promise.all([baseId, ...forks.map(fork => fork.id)].map(id => query(id, `select string_agg(who, '; ' order by who) from story_marker`)));
  check("the base saw none of it: production's rows, no index, only its own markers", isProduction(after[0]!) && markers[0]![0]?.[0] === "base, after the fork; base, before the fork", `${fingerprint(after[0]!)}; markers: ${markers[0]![0]?.[0]}`);
  check("each fork holds its own writes and no other fork's", forks.every((fork, index) => markers[index + 1]![0]?.[0] === ["base, before the fork", fork.version].sort().join("; ")), markers.slice(1).map(rows => rows[0]?.[0]).join(" / "));
  check("the three forks ended in three different states", new Set(after.slice(1).map(value => JSON.stringify([value.users, value.posts, value.index, value.renames, value.usersMd5]))).size === 3, forks.map((fork, index) => `${fork.version}: ${fingerprint(after[index + 1]!)}`).join(" / "));
  const source = await state(baseId, SOURCE);
  const [sourceMarker = []] = await query(baseId, `select coalesce(to_regclass('public.story_marker')::text, '-')`, SOURCE);
  check("production itself, read from the sandbox over the private network (db.railway.internal), is untouched", isProduction(source) && source.renames === 0 && source.heldTwice === quirks.handlesHeldTwice && sourceMarker[0] === "-", `${fingerprint(source)}; users md5 ${source.usersMd5.slice(0, 8)}… = recorded; no story_marker table`);
  beats.isolation = { base: after[0], forks: Object.fromEntries(forks.map((fork, index) => [fork.version, after[index + 1]])), source };

  // ---- keep one ----
  beat = "keep one";
  const winner = byVersion[INTENDED]!.fork;
  const losers = [baseId, ...forks.filter(fork => fork.id !== winner.id).map(fork => fork.id)];
  const destroyStarted = performance.now();
  const destroyed = await Promise.all(losers.map(id => destroySandbox(id, ENV)));
  timings.destroyLosersMs = Math.round(performance.now() - destroyStarted);
  check("the base and the two losing forks are destroyed, with their volume forks", destroyed.every(outcome => outcome.gone), `${seconds(timings.destroyLosersMs)}; ${destroyed.map(outcome => (outcome.gone ? "gone" : `${outcome.forksLeft} fork(s) left`)).join(", ")}`);
  const kept = await state(winner.id);
  const [renames = []] = await query(winner.id, `select count(*), string_agg(old_handle || ' -> ' || new_handle, ', ' order by user_id) from handle_renames`);
  check("the winner outlives them: its sandbox still answers, every row kept, the newer accounts renamed", kept.users === fixture.postgres.seed.users.count && kept.postsMd5 === fixture.postgres.seed.posts.md5Rows && kept.index && Number(renames[0]) === quirks.handlesHeldTwice, `${fingerprint(kept)}; ${renames[1]}`);
  const winnerApp = await startApp(winner.id, winner.domains);
  const winnerApi = `https://${winner.domains.find(domain => domain.prefix === "api")?.domain}`;
  const winnerWeb = `https://${winner.domains.find(domain => domain.prefix === "web")?.domain}`;
  const renamedHandle = `${olderHandle}_2`;
  const renamed = winnerApp.ok ? await getJson(`${winnerApi}/api/users/${renamedHandle}`) : { status: 0, json: undefined };
  const stillOlder = winnerApp.ok ? await getJson(`${winnerApi}/api/users/${olderHandle}`) : { status: 0, json: undefined };
  check("the app on the kept fork: the newer account answers under its new handle, the older one under its own, both the same people as before", winnerApp.ok && idOf(renamed) === idOf(newer) && idOf(stillOlder) === idOf(older), winnerApp.ok ? `@${renamedHandle} is user ${idOf(renamed)} (was @${newerHandle}); @${olderHandle} is still user ${idOf(stillOlder)}` : winnerApp.detail);
  const shotKept = winnerApp.ok ? await picture(`${winnerWeb}/u/${renamedHandle}`, "story-app-kept-profile.png") : false;
  beats.kept = { sandbox: winner.id, version: INTENDED, state: kept, renames: Number(renames[0]), renamesText: renames[1], web: winnerWeb, profile: `@${renamedHandle} (user ${idOf(renamed)})`, pictured: shotKept };
  const unchanged = fixtureScript("verify-source-unchanged");
  check("after everything: production's counts and checksums are exactly what they were (the fixture's own check)", unchanged.status === 0 && unchanged.json?.unchanged === true, `exit ${unchanged.status}; ${unchanged.json?.live?.users?.count} users, ${unchanged.json?.live?.posts?.count} posts, users md5 ${unchanged.json?.live?.users?.md5Rows?.slice(0, 8)}…`);
  beats.source = { recorded: unchanged.json?.recorded, live: unchanged.json?.live };

  // An RBS volume on raildev can lose writes under a large burst (tracker G13): the stacker's rbs-ublkd logs Segment(Poisoned)
  // and reads come back different. Every variant above was read back and checksummed after it ran; this says whether the
  // storage reported that fault at all while the story ran, so a changed byte is never mistaken for a migration's result.
  const stacker = spawnSync("raildev", ["logs", "stacker", "-n", "400"], { cwd: process.env.RLOCAL_RAILDEV_ROOT, encoding: "utf8", timeout: 60_000 });
  const poisoned = stacker.status === 0 ? (stacker.stdout.match(/poison/gi) ?? []).length : -1;
  beats.storage = { poisonedLinesInStackerLog: poisoned };
  check("the storage layer reported no lost write while the story ran (no `Poisoned` in the stacker's last 400 log lines)", poisoned === 0, poisoned === -1 ? "could not read the stacker's log" : `${poisoned} line(s)`);

  // ---- leave nothing ----
  beat = "cleanup";
  const last = await destroySandbox(winner.id, ENV);
  check("the kept sandbox is destroyed too: the harness leaves nothing behind", last.gone, last.gone ? "gone, volume forks deleted" : `${last.forksLeft} fork(s) left`);
  const mine = new Set(owned().map(entry => entry.id));
  const liveAfter = await liveSandboxIds(ENV);
  check("none of this run's sandboxes is still live in the environment", liveAfter.every(id => !mine.has(id)), `${liveAfter.length} live sandbox(es) in the environment, none of them this run's (${liveBefore.length} before the run)`);
  const made = owned().filter(entry => entry.createdAt >= startedAt.toISOString());
  check("only sandboxes this run created were destroyed, each by its id: the fixture project was never a target", made.length === 4 && made.every(entry => entry.destroyedAt), `${made.length} created (1 base + 3 forks), ${made.filter(entry => entry.destroyedAt).length} destroyed`);
}

let crashed: string | undefined;
try {
  await main();
} catch (error) {
  crashed = error instanceof Error ? error.message : String(error);
  process.stdout.write(`CRASH  ${beat}: ${crashed}\n`);
} finally {
  if (!args.includes("--keep")) {
    const left = await destroyAll("end of run").catch(error => ({ destroyed: 0, left: [String(error)] }));
    if (left.left.length) crashed = `${crashed ? `${crashed}; ` : ""}not confirmed destroyed: ${left.left.join(", ")}`;
  }
  writeReport(crashed);
}
const failed = checks.filter(entry => !entry.ok);
process.stdout.write(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${seconds(Date.now() - startedAt.getTime())}${crashed ? `; crashed: ${crashed}` : ""}\nreport: test/reports/story.json\n`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
