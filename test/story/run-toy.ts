// The first telling of the story, on the toy demo (demo/, customers and orders), kept as a
// regression of the mechanics. The story itself now runs on the real Launchpad app: test/story/run.ts.
//
// Rung 8, the story: "a change that passes everywhere except production".
//
//   node --experimental-strip-types test/story/run-toy.ts              the whole story at API level (no LLM)
//   node --experimental-strip-types test/story/run-toy.ts --skip-local  without the local-Docker beat
//   node --experimental-strip-types test/story/run-toy.ts cleanup      destroy sandboxes an interrupted run left
//   (the same story driven by a real T3 Code thread: test/story/t3.ts)
//
// What it does, each step asserted:
//   1. On this Mac, `rlocal up` on an empty database applies the pending change
//      (demo/apps/api/changes/case-insensitive-email, version "naive"): it passes.
//   2. On raildev it creates ONE sandbox in the prod fixture's environment with a
//      copy-on-write fork of the db volume mounted (4 vCPU / 8 GB, private network),
//      starts Postgres on that data and finds the 20,000 orders and the three
//      addresses held twice.
//   3. The same change, on that data: it fails.
//   4. It forks the sandbox three times and runs a different candidate fix in each,
//      at the same time. Exactly one must come out acceptable.
//   5. The forks have diverged from each other and from the base; production,
//      read over the private network and by the fixture's own check, is unchanged.
//   6. It keeps the winner, destroys the rest, then destroys everything it made.
//
// It only ever destroys sandboxes it created (test/.tmp/story/sandboxes.json), never
// the fixture. Report: test/reports/story.json.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSandbox, destroySandbox, environmentVolumes, exec, liveSandboxIds, owned, ready, variables, waitRunning } from "./api.ts";
import type { Exec } from "./api.ts";

const HERE = import.meta.dirname;
const REPO = join(HERE, "..", "..");
const DEMO = join(REPO, "demo");
const TMP = join(REPO, "test", ".tmp", "story");
const REPORT = join(REPO, "test", "reports", "story-toy.json");
const FIXTURE = join(REPO, "test", "fixtures", "raildev-prod.json");
const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const CHANGE = "case-insensitive-email";
const NAIVE = "naive";
const CANDIDATES = ["fix-lowercase-in-place", "fix-delete-duplicates", "fix-merge-accounts"];
const INTENDED = "fix-merge-accounts";
const PG_IMAGE = "ghcr.io/railwayapp-templates/postgres-ssl:18";
const BUN_IMAGE = "oven/bun:1.4";
const MOUNT = "/data/db";
const SIZE = { cpu: 4, memoryGB: 8 };

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");
const args = process.argv.slice(2);
const startedAt = new Date();

// ---- reporting ---------------------------------------------------------------

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const timings: Record<string, number> = {};
const beats: Record<string, unknown> = {};
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 260)})` : ""}\n`);
  return ok;
}
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

interface Result {
  variant: string;
  ok: boolean;
  acceptable: boolean;
  verdict: string;
  error: string | null;
  duration_ms: number;
  lock_ms: number;
  rows: { before: { customers: number; orders: number }; after: { customers: number; orders: number } };
  amount_cents: { before: number; after: number };
  addresses_held_twice: { before: number; after: number };
  preserved: { orders_md5_before: string; orders_md5_after: string; same: boolean };
  index_present: boolean;
}
/** The one line of JSON a run of the change prints, wherever it is in the output. */
function resultIn(output: string): Result | undefined {
  const line = output.split("\n").reverse().find(candidate => candidate.startsWith(`{"change":"${CHANGE}"`));
  try {
    return line ? (JSON.parse(line) as Result) : undefined;
  } catch {
    return undefined;
  }
}

// ---- the fixture ---------------------------------------------------------------

interface Fixture {
  projectId: string;
  environmentId: string;
  projectName: string;
  postgres: { serviceId: string; seed: { customers: { count: number; md5Rows: string }; orders: { count: number; sumAmountCents: number; md5Ids: string } }; quirks?: { addressesHeldTwice: number; ordersOwnedByTheNewerAccounts: number } };
  volumes: Array<{ service: string | null; volumeName: string; volumeInstanceId: string; backend: string }>;
}

function fixtureScript(command: string): { status: number; json: any; ms: number } {
  const started = performance.now();
  const run = spawnSync(process.execPath, [...NODE_ARGS, join(REPO, "test", "fixtures", "raildev-prod.ts"), command], { cwd: REPO, encoding: "utf8", timeout: 300_000 });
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
const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

/** Runs SQL through psql inside the sandbox's Postgres container (local socket), one value per line, columns split by |. */
function sqlCommand(sql: string, target = ""): string {
  return `echo ${b64(`set time zone 'UTC';\n${sql}`)} | base64 -d | docker exec -i ${target ? "--env-file /root/.story/db.env " : ""}db psql ${target ? `'${target}'` : "-U postgres -d railway"} -X -At -F '|' -q -v ON_ERROR_STOP=1 -f -`;
}
async function query(id: string, sql: string, target = ""): Promise<string[][]> {
  const ran = await exec(id, ENV, sqlCommand(sql, target), { idempotent: true, timeoutSec: 60 });
  if (ran.exitCode !== 0) throw new Error(`psql in ${id.slice(0, 8)} exited ${ran.exitCode}: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-2).join(" | ")}`);
  return ran.stdout.trim().split("\n").filter(Boolean).map(line => line.split("|"));
}
const SOURCE = "host=db.railway.internal port=5432 user=postgres dbname=railway connect_timeout=10";

/** Starts Postgres on the mounted fork (or starts the container the fork's disk already has) and waits for the first answer. Milliseconds are measured inside the sandbox. */
async function startPostgres(id: string): Promise<{ ok: boolean; firstQueryMs: number; orders: number; recovered: boolean; detail: string }> {
  const command = [
    `for i in $(seq 1 150); do docker info >/dev/null 2>&1 && break; sleep 0.2; done`,
    `s=$(date +%s%N)`,
    `docker start db >/dev/null 2>&1 || docker run -d --name db --network host --env-file /root/.story/db.env -e PGDATA=/var/lib/postgresql/data/pgdata -v ${MOUNT}:/var/lib/postgresql/data ${PG_IMAGE} >/dev/null`,
    `n=""; for i in $(seq 1 600); do n=$(docker exec db psql -U postgres -d railway -Atc 'select count(*) from orders' 2>/dev/null) && [ -n "$n" ] && break; sleep 0.1; done`,
    `echo "first_query_ms=$(( ($(date +%s%N) - s) / 1000000 )) orders=$n"`,
    `docker logs db 2>&1 | grep -c 'automatic recovery in progress' | sed 's/^/recoveries=/'`,
  ].join("; ");
  const ran = await exec(id, ENV, command, { idempotent: true, timeoutSec: 180 });
  const ms = Number(/first_query_ms=(\d+)/.exec(ran.stdout)?.[1] ?? NaN);
  const orders = Number(/orders=(\d+)/.exec(ran.stdout)?.[1] ?? NaN);
  return { ok: ran.exitCode === 0 && Number.isFinite(orders), firstQueryMs: ms, orders, recovered: Number(/recoveries=(\d+)/.exec(ran.stdout)?.[1] ?? 0) > 0, detail: (ran.stdout + ran.stderr).trim().split("\n").slice(-3).join(" | ") };
}

/** One run of the change in a sandbox: the developer's own command, in the api's runtime image, against the Postgres on the fork. Never retried. */
async function runChange(id: string, variant: string): Promise<{ exec: Exec; result: Result | undefined }> {
  const command = `set -a; . /root/.story/db.env; set +a; docker run --rm --network host -v /work/api:/app -w /app -e DATABASE_URL="postgres://postgres:\${PGPASSWORD}@127.0.0.1:5432/railway" ${BUN_IMAGE} bun run changes/${CHANGE}/run.ts ${variant}`;
  const ran = await exec(id, ENV, command, { timeoutSec: 180 });
  return { exec: ran, result: resultIn(ran.stdout) };
}

const STATE_SQL = `select (select count(*) from customers), (select count(*) from orders), (select coalesce(sum(amount_cents), 0) from orders), (select md5(string_agg(c::text, '|' order by id)) from customers c), (select count(*) from pg_indexes where indexname = 'customers_email_lower_key'), (select count(*) from (select 1 from customers group by lower(email) having count(*) > 1) d), coalesce(to_regclass('public.customer_merges')::text, '-')`;
interface State {
  customers: number;
  orders: number;
  amountCents: number;
  customersMd5: string;
  index: boolean;
  heldTwice: number;
  mergesTable: boolean;
}
async function state(id: string, target = ""): Promise<State> {
  const [row = []] = await query(id, STATE_SQL, target);
  return { customers: Number(row[0]), orders: Number(row[1]), amountCents: Number(row[2]), customersMd5: row[3] ?? "", index: row[4] === "1", heldTwice: Number(row[5]), mergesTable: row[6] !== "-" };
}
const fingerprint = (value: State) => `${value.customers} customers, ${value.orders} orders, ${value.index ? "index" : "no index"}${value.mergesTable ? ", merges recorded" : ""}`;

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
        suite: "story-toy",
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
        checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })),
      },
      null,
      2,
    )}\n`,
  );
}

async function localBeat(): Promise<void> {
  beat = "empty database";
  const instance = `story${randomBytes(3).toString("hex")}`;
  const root = join(TMP, `local-${instance}`, "launchpad");
  rmSync(join(TMP, `local-${instance}`), { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  cpSync(DEMO, root, { recursive: true, filter: source => !/\/node_modules(\/|$)|\/\.railway\/local(\/|$)/.test(source) });
  symlinkSync(join(DEMO, "node_modules"), join(root, "node_modules"));
  // The selector the story introduces: the pre-deploy applies this version of the pending change.
  writeFileSync(join(root, "apps", "api", "changes", "ACTIVE"), `${CHANGE} ${NAIVE} --dev-seed\n`);
  const rlocal = (rest: string[], timeout = 600_000) => spawnSync(join(REPO, "bin", "rlocal"), [...rest, "--instance", instance], { cwd: root, encoding: "utf8", timeout, env: { ...process.env, NO_COLOR: "1" } });
  const started = performance.now();
  try {
    const up = rlocal(["up", "--only", "api"]);
    timings.localUpMs = Math.round(performance.now() - started);
    const output = `${up.stdout}${up.stderr}`;
    check("rlocal up brings the api and a new, empty Postgres up on this Mac (local Docker, its own --instance)", up.status === 0, `exit ${up.status} in ${seconds(timings.localUpMs)}; ${/pre-deploy: [^\n]*/.exec(output)?.[0]?.replace(/\s+/g, " ") ?? output.trim().split("\n").slice(-2).join(" | ")}`);
    const logs = spawnSync("docker", ["logs", `launchpad-${instance}-api-predeploy-1`], { encoding: "utf8" });
    const result = resultIn(`${logs.stdout}${logs.stderr}`);
    beats.local = { instance, command: `rlocal up --only api --instance ${instance}`, result };
    check("the pre-deploy applied the change as first written and it PASSED", result?.ok === true && result.acceptable === true && result.index_present === true, result ? `ok=${result.ok} verdict="${result.verdict}" in ${result.duration_ms} ms` : "no result line in the pre-deploy's log");
    check("that database held only a developer's tidy rows: nothing in it says the change is unsafe", result?.rows.before.customers === 5 && result.addresses_held_twice.before === 0, result ? `${result.rows.before.customers} customers, ${result.rows.before.orders} orders, ${result.addresses_held_twice.before} addresses held twice` : "");
    const health = spawnSync("docker", ["inspect", "-f", "{{.State.Health.Status}}", `launchpad-${instance}-api-1`], { encoding: "utf8" });
    check("the api started behind it and is healthy: locally, this change ships", health.stdout.trim() === "healthy", health.stdout.trim() || health.stderr.trim());
  } finally {
    const down = rlocal(["down", "--volumes"], 120_000);
    check("the local stack and its volume are removed", down.status === 0, `${down.stdout}${down.stderr}`.trim().split("\n").slice(-1)[0] ?? "");
    rmSync(join(TMP, `local-${instance}`), { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  beat = "setup";
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;
  ENV = fixture.environmentId;
  const dbVolume = fixture.volumes.find(volume => volume.service === "db");
  check("the prod fixture is recorded, with db on an RBS volume and its data quirk", Boolean(dbVolume && dbVolume.backend === "RBS" && fixture.postgres.quirks?.addressesHeldTwice === 3), `${fixture.projectName}; db volume instance ${dbVolume?.volumeInstanceId.slice(0, 8)}; ${fixture.postgres.quirks?.addressesHeldTwice} addresses held twice, ${fixture.postgres.quirks?.ordersOwnedByTheNewerAccounts} orders on the newer accounts`);
  if (!dbVolume) throw new Error("no db volume in the fixture record");
  const mintStarted = performance.now();
  await ready();
  check("a raildev token is minted (held in memory only)", true, `in ${seconds(performance.now() - mintStarted)}`);
  const before = fixtureScript("verify-source-unchanged");
  check("before anything: production holds exactly the recorded rows (the fixture's own check)", before.status === 0 && before.json?.unchanged === true, `exit ${before.status}; customers md5 ${before.json?.live?.customers?.md5Rows?.slice(0, 8)}…, ${before.json?.live?.orders?.count} orders`);
  const live = (await environmentVolumes(ENV)).find(volume => volume.id === dbVolume.volumeInstanceId);
  check("the environment's db volume instance is there and forkable", Boolean(live?.externalId.startsWith("rbsv_") && live.state === "READY"), `${live?.volume.name} ${live?.state} ${live?.externalId.slice(0, 5)}…`);
  const leftovers = owned().filter(entry => !entry.destroyedAt);
  check("no sandbox from an earlier story run is still alive", leftovers.length === 0, leftovers.length ? `${leftovers.map(entry => entry.id).join(", ")}: run \`test/story/run-toy.ts cleanup\`` : "ledger clean");
  if (leftovers.length) throw new Error("earlier sandboxes are still recorded as alive");
  const liveBefore = await liveSandboxIds(ENV);

  if (!args.includes("--skip-local")) await localBeat();

  // ---- production's data in one sandbox ----
  beat = "production in a sandbox";
  const storyStarted = performance.now();
  const base = await createSandbox({ environmentId: ENV, role: "base", resources: SIZE, volumes: [{ volumeInstanceId: dbVolume.volumeInstanceId, mountPath: MOUNT }] });
  timings.baseCreateRequestMs = base.requestMs;
  const baseId = base.sandbox.id;
  check("sandboxCreate with `volumes` returns with the fork already made", base.sandbox.volumes.length === 1 && base.sandbox.volumes[0]!.sourceVolumeInstanceId === dbVolume.volumeInstanceId && base.sandbox.volumes[0]!.mountPath === MOUNT, `${seconds(base.requestMs)} for the request; fork of ${dbVolume.volumeName} at ${MOUNT}`);
  const running = await waitRunning(baseId, ENV);
  timings.baseRunningMs = base.requestMs + running.waitedMs;
  timings.baseCreateAttempts = base.attempts;
  check("the sandbox is RUNNING", true, `${seconds(timings.baseRunningMs)} after the request was sent, in ${running.sandbox.region}`);
  // The images start downloading at once; the credentials and the source go in meanwhile.
  const pullStarted = performance.now();
  const pulling = exec(baseId, ENV, `docker pull -q ${PG_IMAGE} && docker pull -q ${BUN_IMAGE}`, { idempotent: true, timeoutSec: 300 }).then(ran => ({ ran, ms: Math.round(performance.now() - pullStarted) }));
  const machine = await exec(baseId, ENV, `nproc; free -m | awk '/^Mem:/ {print $2}'; mountpoint -q ${MOUNT} && echo mounted; ls ${MOUNT}/pgdata/PG_VERSION && cat ${MOUNT}/pgdata/PG_VERSION`, { idempotent: true });
  timings.firstExecMs = machine.ms;
  const [cpu, memory] = machine.stdout.trim().split("\n");
  check("it is the size asked for: 4 vCPU / 8 GB", cpu === "4" && Number(memory) > 7000, `nproc ${cpu}, ${memory} MB`);
  check("production's Postgres data directory is mounted in it", /mounted/.test(machine.stdout) && /\n18\s*$/.test(machine.stdout), machine.stdout.trim().split("\n").slice(2).join(" "));

  // The forked data keeps production's password: read it from the API and hand it over on stdin, so it is in no command line.
  const secrets = await variables(fixture.projectId, ENV, fixture.postgres.serviceId);
  const { raildevCli } = await import("../../src/raildev.ts");
  const cli = await raildevCli();
  const put = spawnSync(cli.bin, ["sandbox", "exec", "--id", baseId, "--project", fixture.projectId, "--environment", ENV, "--", "mkdir -p /root/.story /work && umask 077 && cat > /root/.story/db.env"], { env: cli.env, input: `PGPASSWORD=${secrets.PGPASSWORD}\n`, encoding: "utf8", timeout: 120_000 });
  check("the database's own credentials reach the sandbox over stdin (read from the API; never printed, never in a command line)", put.status === 0 && Boolean(secrets.PGPASSWORD), `railway sandbox exec exit ${put.status}`);

  // The developer's working tree stays outside; the api's files are synced in.
  const tar = spawnSync("tar", ["czf", "-", "-C", join(DEMO, "apps", "api"), "--exclude", "ACTIVE", "package.json", "src", "changes"], { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 16 * 1024 * 1024 });
  const sync = await exec(baseId, ENV, `mkdir -p /work/api && echo ${tar.stdout.toString("base64")} | base64 -d | tar xzf - -C /work/api && ls /work/api/changes/${CHANGE} | wc -l`, { idempotent: true });
  check("the api's source, with the pending change, is synced in from the working tree outside", sync.exitCode === 0 && Number(sync.stdout.trim()) >= 6, `${tar.stdout.length} bytes compressed; ${sync.stdout.trim()} files in the change`);
  const { ran: pull, ms: pullMs } = await pulling;
  timings.imagePullMs = pullMs;
  check("the two images are pulled once, in the base (forks carry them on their disk)", pull.exitCode === 0, `${seconds(timings.imagePullMs)}: ${PG_IMAGE}, ${BUN_IMAGE}`);

  const postgres = await startPostgres(baseId);
  timings.baseFirstQueryMs = postgres.firstQueryMs;
  timings.createToFirstQueryMs = Math.round(performance.now() - storyStarted);
  check("Postgres starts on the forked data and answers its first query", postgres.ok, `${postgres.firstQueryMs} ms from container start to the first answer${postgres.recovered ? " (crash recovery included: the fork is a disk snapshot of a running database)" : ""}; ${seconds(timings.createToFirstQueryMs)} from sandboxCreate, image pulls included`);
  const baseState = await state(baseId);
  check("the 20,000 orders and 2,000 customers are there, byte for byte the recorded rows", baseState.orders === 20000 && baseState.customers === 2000 && baseState.amountCents === fixture.postgres.seed.orders.sumAmountCents && baseState.customersMd5 === fixture.postgres.seed.customers.md5Rows, `${fingerprint(baseState)}; customers md5 ${baseState.customersMd5.slice(0, 8)}… = recorded`);
  const [quirk = []] = await query(baseId, `select count(*), string_agg(email, ', ' order by id) from customers where id in (1187, 1542, 1903) and email <> lower(email)`);
  check("so are the rows nobody knew about: three addresses held by two accounts each", baseState.heldTwice === 3 && quirk[0] === "3", `${quirk[1]}`);
  beats.production = { sandbox: baseId, size: SIZE, volume: { name: dbVolume.volumeName, mountPath: MOUNT }, state: baseState, caseVariantEmails: quirk[1] };

  // ---- the change, on real data ----
  beat = "the change on real data";
  const naive = await runChange(baseId, NAIVE);
  timings.naiveMs = naive.exec.ms;
  check("the change as first written FAILS on production's data", naive.exec.exitCode === 1 && naive.result?.ok === false, `exit ${naive.exec.exitCode} after ${seconds(naive.exec.ms)}`);
  check("it fails the way the story says: the unique index cannot be built, an address is duplicated", /could not create unique index/.test(naive.result?.error ?? "") && /lower\(email\).*is duplicated/.test(naive.result?.error ?? ""), naive.result?.error ?? naive.exec.stderr.trim().split("\n").slice(-2).join(" | "));
  check("nothing was changed by the failure: the fork still holds production's rows", naive.result?.preserved.same === true && naive.result.rows.after.orders === 20000 && naive.result.index_present === false, naive.result ? `${naive.result.rows.after.customers} customers, ${naive.result.rows.after.orders} orders, index absent` : "");
  beats.naive = { sandbox: baseId, result: naive.result, seconds: naive.exec.ms / 1000 };
  timings.createToFailureMs = Math.round(performance.now() - storyStarted);
  check("from nothing to a real failure on real data", timings.createToFailureMs < 180_000, `${seconds(timings.createToFailureMs)} from sandboxCreate to the failed migration`);

  // ---- three forks, three fixes, at once ----
  beat = "three forks";
  await query(baseId, `create table story_marker (who text primary key); insert into story_marker values ('base, before the fork');`);
  const forkStarted = performance.now();
  const forks: Array<{ variant: string; id: string; requestMs: number; runningMs: number; attempts: number; firstQueryMs?: number }> = [];
  for (const variant of CANDIDATES) {
    // One at a time, each RUNNING before the next is asked for: a fork is a checkpoint of the base's disk plus a fork of its volume.
    const made = await createSandbox({ environmentId: ENV, role: `fork:${variant}`, resources: SIZE, sourceSandboxId: baseId });
    const fork = { variant, id: made.sandbox.id, requestMs: made.requestMs, runningMs: 0, attempts: made.attempts };
    forks.push(fork);
    check(`fork for ${variant}: sandboxCreate(sourceSandboxId) returns with a fork of the base's volume fork`, made.sandbox.volumes.length === 1 && made.sandbox.volumes[0]!.sourceVolumeInstanceId === base.sandbox.volumes[0]!.volumeInstanceId && made.sandbox.volumes[0]!.volumeInstanceId !== base.sandbox.volumes[0]!.volumeInstanceId, `${seconds(made.requestMs)} for the request (disk checkpoint + volume fork)${made.attempts > 1 ? `, on attempt ${made.attempts}` : ""}`);
    fork.runningMs = made.requestMs + (await waitRunning(fork.id, ENV)).waitedMs;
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
  check("each fork's Postgres answers on its own copy of the data", started.every(outcome => outcome.ok && outcome.orders === 20000), `first answer after ${started.map(outcome => `${outcome.firstQueryMs} ms`).join(", ")} (container start to query); ${seconds(timings.forkToFirstQueryMs)} from the first fork request to all three answering`);
  const carried = await Promise.all(forks.map(fork => query(fork.id, `select string_agg(who, '; ' order by who) from story_marker`)));
  check("each fork carries what the base wrote before the fork, and nothing it wrote after", carried.every(rows => rows[0]?.[0] === "base, before the fork"), carried.map(rows => rows[0]?.[0]).join(" / "));
  const pristine = await Promise.all(forks.map(fork => state(fork.id)));
  check("each fork starts from production's rows: the failed attempt in the base cost nothing", pristine.every(value => value.customersMd5 === fixture.postgres.seed.customers.md5Rows && value.orders === 20000 && !value.index), pristine.map(fingerprint).join(" / "));

  const parallelStarted = performance.now();
  const tried = await Promise.all(
    forks.map(async fork => {
      const ran = await runChange(fork.id, fork.variant);
      await query(fork.id, `insert into story_marker values ('${fork.variant}')`);
      return ran;
    }),
  );
  timings.parallelWallMs = Math.round(performance.now() - parallelStarted);
  timings.parallelSumMs = tried.reduce((sum, ran) => sum + ran.exec.ms, 0);
  check("the three candidates ran at the same time, one per fork", tried.every(ran => ran.result !== undefined) && timings.parallelWallMs < timings.parallelSumMs, `${seconds(timings.parallelWallMs)} of wall time for ${seconds(timings.parallelSumMs)} of runs (${tried.map(ran => seconds(ran.exec.ms)).join(", ")})`);

  beat = "the verdict";
  const byVariant = Object.fromEntries(forks.map((fork, index) => [fork.variant, { fork, ...tried[index]! }]));
  const lower = byVariant["fix-lowercase-in-place"]!.result;
  const del = byVariant["fix-delete-duplicates"]!.result;
  const merge = byVariant["fix-merge-accounts"]!.result;
  check("fix-lowercase-in-place FAILS: lower-casing collides with the address its twin already holds", lower?.ok === false && /customers_email_key/.test(lower.error ?? ""), `${lower?.error}; ${lower?.duration_ms} ms`);
  check("fix-delete-duplicates goes GREEN, and 30 real orders are gone", del?.ok === true && del.index_present && del.rows.after.orders === 19970 && del.rows.after.customers === 1997 && del.preserved.same === false && del.acceptable === false, del ? `orders ${del.rows.before.orders} -> ${del.rows.after.orders}, ${((del.amount_cents.before - del.amount_cents.after) / 100).toFixed(2)} of order value deleted; verdict "${del.verdict}"; ${del.duration_ms} ms` : "");
  check("fix-merge-accounts passes and keeps every order with the same person", merge?.ok === true && merge.acceptable === true && merge.rows.after.orders === 20000 && merge.rows.after.customers === 1997 && merge.amount_cents.after === merge.amount_cents.before && merge.preserved.same && merge.addresses_held_twice.after === 0, merge ? `customers ${merge.rows.before.customers} -> ${merge.rows.after.customers}, orders ${merge.rows.after.orders}, order checksum ${merge.preserved.orders_md5_after.slice(0, 8)}… unchanged; ${merge.duration_ms} ms, longest blocked write ${merge.lock_ms} ms` : "");
  const acceptable = tried.filter(ran => ran.result?.acceptable).map(ran => ran.result!.variant);
  check("exactly one candidate is acceptable, and it is the intended one", acceptable.length === 1 && acceptable[0] === INTENDED, `acceptable: ${acceptable.join(", ") || "none"}`);
  beats.variants = forks.map((fork, index) => ({ variant: fork.variant, sandbox: fork.id, forkRequestMs: fork.requestMs, runningMs: fork.runningMs, firstQueryMs: fork.firstQueryMs, execMs: tried[index]!.exec.ms, exitCode: tried[index]!.exec.exitCode, result: tried[index]!.result }));
  timings.storyMs = Math.round(performance.now() - storyStarted);

  // ---- they diverged; production did not move ----
  beat = "isolation";
  const after = await Promise.all([state(baseId), ...forks.map(fork => state(fork.id))]);
  const markers = await Promise.all([baseId, ...forks.map(fork => fork.id)].map(id => query(id, `select string_agg(who, '; ' order by who) from story_marker`)));
  check("the base saw none of it: production's rows, no index, only its own markers", after[0]!.customersMd5 === fixture.postgres.seed.customers.md5Rows && after[0]!.orders === 20000 && !after[0]!.index && markers[0]![0]?.[0] === "base, after the fork; base, before the fork", `${fingerprint(after[0]!)}; markers: ${markers[0]![0]?.[0]}`);
  check("each fork holds its own writes and no other fork's", forks.every((fork, index) => markers[index + 1]![0]?.[0] === ["base, before the fork", fork.variant].sort().join("; ")), markers.slice(1).map(rows => rows[0]?.[0]).join(" / "));
  const prints = forks.map((fork, index) => `${fork.variant}: ${fingerprint(after[index + 1]!)}`);
  check("the three forks ended in three different states", new Set(after.slice(1).map(value => JSON.stringify([value.customers, value.orders, value.index, value.mergesTable]))).size === 3, prints.join(" / "));
  const source = await state(baseId, SOURCE);
  const [sourceMarker = []] = await query(baseId, `select coalesce(to_regclass('public.story_marker')::text, '-')`, SOURCE);
  check("production itself, read from the sandbox over the private network (db.railway.internal), is untouched", source.customersMd5 === fixture.postgres.seed.customers.md5Rows && source.orders === 20000 && source.customers === 2000 && !source.index && !source.mergesTable && source.heldTwice === 3 && sourceMarker[0] === "-", `${fingerprint(source)}; customers md5 ${source.customersMd5.slice(0, 8)}… = recorded; no story_marker table`);
  beats.isolation = { base: after[0], forks: Object.fromEntries(forks.map((fork, index) => [fork.variant, after[index + 1]])), source };

  // ---- keep one ----
  beat = "keep one";
  const winner = byVariant[INTENDED]!.fork;
  const losers = [baseId, ...forks.filter(fork => fork.id !== winner.id).map(fork => fork.id)];
  const destroyStarted = performance.now();
  const destroyed = await Promise.all(losers.map(id => destroySandbox(id, ENV)));
  timings.destroyLosersMs = Math.round(performance.now() - destroyStarted);
  check("the base and the two losing forks are destroyed, with their volume forks", destroyed.every(outcome => outcome.gone), `${seconds(timings.destroyLosersMs)}; ${destroyed.map(outcome => (outcome.gone ? "gone" : `${outcome.forksLeft} fork(s) left`)).join(", ")}`);
  const kept = await state(winner.id);
  const [merges = []] = await query(winner.id, `select count(*), sum(orders_moved) from customer_merges`);
  check("the winner outlives them: its sandbox still answers, with the merged accounts and all 20,000 orders", kept.orders === 20000 && kept.customers === 1997 && kept.index && merges[0] === "3" && merges[1] === "30", `${fingerprint(kept)}; ${merges[0]} merges recorded, ${merges[1]} orders moved`);
  beats.kept = { sandbox: winner.id, variant: INTENDED, state: kept, merges: Number(merges[0]), ordersMoved: Number(merges[1]) };
  const unchanged = fixtureScript("verify-source-unchanged");
  check("after everything: production's counts and checksums are exactly what they were (the fixture's own check)", unchanged.status === 0 && unchanged.json?.unchanged === true, `exit ${unchanged.status}; customers md5 ${unchanged.json?.live?.customers?.md5Rows?.slice(0, 8)}…, ${unchanged.json?.live?.orders?.count} orders, sum ${unchanged.json?.live?.orders?.sumAmountCents}`);
  beats.source = { recorded: unchanged.json?.recorded, live: unchanged.json?.live };

  // ---- leave nothing ----
  beat = "cleanup";
  const last = await destroySandbox(winner.id, ENV);
  check("the kept sandbox is destroyed too: the harness leaves nothing behind", last.gone, last.gone ? "gone, volume fork deleted" : `${last.forksLeft} fork(s) left`);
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
process.stdout.write(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${seconds(Date.now() - startedAt.getTime())}${crashed ? `; crashed: ${crashed}` : ""}\nreport: test/reports/story-toy.json\n`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
