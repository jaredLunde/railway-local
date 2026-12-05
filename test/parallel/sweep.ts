// One job, fanned out: "handles must be unique whatever their case", tried n ways at once on n forks of one sandbox that
// holds a copy of production (API level, no LLM).
//
//   node --experimental-strip-types test/parallel/sweep.ts [--n 12] [--keep-winner]
//   node --experimental-strip-types test/parallel/sweep.ts cleanup
//
// 1. ONE base sandbox (1 vCPU / 2 GB) in the production fixture's environment with a copy-on-write fork of production's
//    db volume; Postgres started on it; the app's source synced in from the working tree outside.
// 2. n fork requests of that sandbox sent at the same time; each fork gets its own fork of the data.
// 3. One candidate migration per fork (launchpad/apps/api/migrations/pending/sweep-NN-*.sql), all started at the same
//    time, each through the same measuring script (sweep-measure.ts): one JSON line each.
// 4. The acceptable ones are ranked (no table rewrite, then the longest blocked write in 50 ms steps, then duration).
//    The winner's fork is kept and the app is opened on it; the base and every other fork are destroyed.
// 5. Checked independently of the script's own JSON: each fork's database is in the state its candidate leaves; no fork
//    holds another's marker; the base still holds production's rows; production (the fixture's own check) is unchanged.
//
// It only ever destroys sandboxes in its own ledger. Report: test/reports/parallel-sweep.json.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP, BUN_IMAGE, NODE_IMAGE, PG_IMAGE, REDIS_IMAGE, REPORTS, SHOTS, SIZE, createBase, destroy, destroyAll, exec, fanOut, fixture, owned, query, rbsFaultsSince, ready, seconds, stackerFacts, startPostgres, verifySourceUnchanged, waitAllRunning } from "./lib.ts";
import type { ForkAttempt } from "./lib.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const RUN = `sweep-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
const PENDING = join(APP, "apps", "api", "migrations", "pending");
const ALL = readdirSync(PENDING).filter(name => /^sweep-\d\d-[a-z0-9-]+\.sql$/.test(name)).sort().map(name => name.replace(/\.sql$/, ""));
// With fewer forks than candidates, the ones that differ most from each other go first.
const ORDER = ["01", "03", "05", "02", "08", "10", "04", "07", "11", "09", "06", "12"];
const N = Math.min(Number(flag("--n") ?? ALL.length), ALL.length);
const CANDIDATES = ORDER.map(prefix => ALL.find(name => name.startsWith(`sweep-${prefix}-`))!).filter(Boolean).slice(0, N).sort();
const describe = (name: string) => /^-- sweep: (.+)$/m.exec(readFileSync(join(PENDING, `${name}.sql`), "utf8"))?.[1]?.trim() ?? "";
const DOMAINS = [{ prefix: "web", port: 8081 }, { prefix: "api", port: 8080 }];
const DB_URL = `postgres://postgres:\${PGPASSWORD}@127.0.0.1:5432/railway`;
const WITH_SECRET = `set -a; . /root/.parallel/db.env; set +a`;
const RESERVE_MB = 8192;
const startedAt = new Date();

if (args[0] === "cleanup") {
  await ready();
  const outcome = await destroyAll("asked");
  process.exit(outcome.left.length ? 1 : 0);
}

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const timings: Record<string, number> = {};
const report: Record<string, any> = { suite: "parallel-sweep", level: "api", llm: "none", run: RUN, n: N, startedAt: startedAt.toISOString() };
let beat = "setup";
function check(name: string, ok: boolean, detail = ""): boolean {
  checks.push({ name: `${beat}: ${name}`, ok, detail });
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${beat}: ${name}${detail ? `  (${detail.replace(/\s+/g, " ").slice(0, 300)})` : ""}\n`);
  return ok;
}
function writeReport(crashed?: string): void {
  const failed = checks.filter(entry => !entry.ok);
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(join(REPORTS, "parallel-sweep.json"), `${JSON.stringify({ ...report, finishedAt: new Date().toISOString(), durationMs: Date.now() - startedAt.getTime(), result: failed.length === 0 && !crashed ? "PASS" : "FAIL", passed: checks.length - failed.length, total: checks.length, ...(crashed ? { crashed } : {}), timings, checks: checks.map(entry => ({ name: entry.name, result: entry.ok ? "PASS" : "FAIL", detail: entry.detail })) }, null, 2)}\n`);
}

interface Result {
  candidate: string;
  description: string;
  ok: boolean;
  acceptable: boolean;
  verdict: string;
  reasons: string[];
  error: string | null;
  enforced: boolean;
  duration_ms: number;
  lock_ms: number;
  lock_limit_ms: number;
  rows: { before: Record<string, number>; after: Record<string, number> };
  lost: { users: number; posts: number; follows: number; likes: number };
  handles_held_twice: { before: number; after: number };
  handles_changed: number;
  owners_renamed: number;
  table_rewritten: boolean;
  preserved: { same: boolean };
  handles_md5: { before: string; after: string };
  index_present: boolean;
}
const resultIn = (output: string): Result | undefined => {
  const line = output.split("\n").reverse().find(candidate => candidate.startsWith(`{"change":"unique-handles"`));
  try {
    return line ? (JSON.parse(line) as Result) : undefined;
  } catch {
    return undefined;
  }
};

/** What a fork's database looks like, read by this harness with psql (not by the measuring script). */
interface State {
  users: number;
  posts: number;
  follows: number;
  likes: number;
  handlesMd5: string;
  heldTwice: number;
  index: boolean;
  renames: number;
  handleType: string;
  generatedColumn: boolean;
  markers: string;
}
const STATE_SQL = `select (select count(*) from users), (select count(*) from posts), (select count(*) from follows), (select count(*) from likes),
  (select md5(coalesce(string_agg(id || ':' || handle::text, '|' order by id), '')) from users),
  (select count(*) from (select 1 from users group by lower(handle::text) having count(*) > 1) d),
  (select count(*) from pg_indexes where indexname = 'users_handle_lower_key'),
  (select case when to_regclass('public.handle_renames') is null then -1 else (xpath('/row/c/text()', query_to_xml('select count(*) as c from handle_renames', false, true, '')))[1]::text::int end),
  (select format_type(atttypid, atttypmod) from pg_attribute where attrelid = 'public.users'::regclass and attname = 'handle'),
  (select count(*) from pg_attribute where attrelid = 'public.users'::regclass and attname = 'handle_lower' and not attisdropped),
  (select coalesce(string_agg(who, '; ' order by who), '') from sweep_marker)`;
async function state(id: string, env: string): Promise<State> {
  const [row = []] = await query(id, env, STATE_SQL);
  return { users: Number(row[0]), posts: Number(row[1]), follows: Number(row[2]), likes: Number(row[3]), handlesMd5: row[4] ?? "", heldTwice: Number(row[5]), index: row[6] === "1", renames: Number(row[7]), handleType: row[8] ?? "", generatedColumn: row[9] === "1", markers: row[10] ?? "" };
}
const fingerprint = (value: State) => `${value.users}/${value.posts}/${value.follows}/${value.likes} handles ${value.handlesMd5.slice(0, 8)} ${value.index ? "index" : "no-index"} renames ${value.renames} ${value.handleType}${value.generatedColumn ? " +handle_lower" : ""}`;

/** GET over a sandbox's public domain, from this Mac. raildev's edge certificate is not in curl's bundle here, so -k, and only ever for a raildev sandbox domain. */
function httpsGet(url: string): { status: number; body: string } {
  const run = spawnSync("curl", ["-sk", "-m", "25", "-o", "-", "-w", "\n%{http_code}", url], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const lines = (run.stdout ?? "").split("\n");
  const status = Number(lines.pop());
  return { status: Number.isFinite(status) ? status : 0, body: lines.join("\n") };
}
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
      return true;
    } finally {
      await browser.close().catch(() => {});
    }
  } catch {
    return false;
  }
}

let crashed: string | undefined;
let keptId: string | undefined;
try {
  const fx = fixture();
  const env = fx.environmentId;
  const seed = fx.postgres.seed;
  await ready();
  check(`${N} candidates of one change, each a small SQL file with a one-line description`, CANDIDATES.length === N && CANDIDATES.every(name => describe(name).length > 20), CANDIDATES.join(", "));
  const leftovers = owned().filter(entry => !entry.destroyedAt);
  if (!check("no sandbox from an earlier parallel run is still alive", leftovers.length === 0, leftovers.map(entry => entry.id).join(", ") || "ledger clean")) throw new Error("earlier sandboxes are still recorded as alive: run `test/parallel/sweep.ts cleanup`");
  const before = verifySourceUnchanged();
  if (!check("before anything: production holds exactly the recorded rows (the fixture's own check)", before.ok, before.detail)) throw new Error("the fixture does not match its record");
  const capacity = await stackerFacts();
  const projected = (N + 1) * 700;
  report.stackerBefore = capacity;
  if (!check(`the stacker has room for ${N + 1} sandboxes of ${SIZE.cpu} vCPU / ${SIZE.memoryGB} GB with ${RESERVE_MB} MB left for the other agents`, capacity.ok && capacity.memAvailableMB - projected >= RESERVE_MB, `${capacity.memAvailableMB} MB available, load ${capacity.load1}, ${capacity.vms} VMs; projected ${projected} MB (700 MB each, measured by ceiling.ts)`)) throw new Error("not enough room on the stacker right now");

  // ---- cold start: production in one sandbox ----
  beat = "production in one sandbox";
  const cold = performance.now();
  const base = await createBase({ run: RUN, images: [PG_IMAGE, BUN_IMAGE], source: true });
  timings.baseRunningMs = base.runningMs;
  timings.baseReadyMs = Math.round(performance.now() - cold);
  check("one sandbox on a copy-on-write fork of production's db volume; Postgres answers on it", base.postgres.ok, `RUNNING after ${seconds(base.runningMs)}, ready (images pulled, source synced, Postgres answering) after ${seconds(timings.baseReadyMs)}; ${base.nproc} vCPU / ${base.memoryMB} MB`);
  check("it holds production's users: the recorded count and checksum", base.postgres.users === seed.users.count && base.postgres.usersMd5 === seed.users.md5Rows, `${base.postgres.users} users, md5 ${base.postgres.usersMd5.slice(0, 8)}…`);
  await query(base.id, env, `create table sweep_marker (who text primary key); insert into sweep_marker values ('base, before the fan-out');`);
  const pristine = await state(base.id, env);
  check("and the rows nobody knew about: handles held by two accounts, differing only by case", pristine.heldTwice === fx.postgres.quirks?.handlesHeldTwice, `${pristine.heldTwice}: ${fx.postgres.quirks?.pairs.join(", ")}`);

  // ---- fan out ----
  beat = "fan-out";
  const fanStarted = performance.now();
  const attempts = (await fanOut({ environmentId: env, sourceSandboxId: base.id, count: N, run: RUN, role: "fork", domains: DOMAINS, startedAt: fanStarted, retryBusyForMs: 300_000 })) as Array<ForkAttempt & { candidate?: string }>;
  const accepted = attempts.filter(attempt => attempt.accepted);
  timings.fanOutAcceptedMs = Math.max(0, ...accepted.map(attempt => attempt.answeredAtMs));
  check(`${N} fork requests sent at the same time are all accepted`, accepted.length === N, `answers after ${attempts.map(attempt => (attempt.answeredAtMs / 1000).toFixed(1)).sort((a, b) => Number(a) - Number(b)).join(", ")} s; ${attempts.reduce((sum, attempt) => sum + (attempt.busyRefusals ?? 0), 0)} "in progress; try again" answers resent${accepted.length === N ? "" : `; ${attempts.find(attempt => !attempt.accepted)?.error}`}`);
  await query(base.id, env, `insert into sweep_marker values ('base, after the fan-out')`);
  await waitAllRunning(attempts, env, fanStarted);
  const running = accepted.filter(attempt => attempt.runningAtMs !== undefined);
  timings.fanOutRunningMs = Math.max(0, ...running.map(attempt => attempt.runningAtMs!));
  check(`all ${N} forks are RUNNING`, running.length === N, `${seconds(timings.fanOutRunningMs)} after the requests were sent`);
  const started = await Promise.all(running.map(attempt => startPostgres(attempt.id!, env, fx.postgres.checksumSql.users!)));
  timings.fanOutAnsweringMs = Math.round(performance.now() - fanStarted);
  check("Postgres answers on every fork with production's users (count and checksum)", started.every(outcome => outcome.ok && outcome.users === seed.users.count && outcome.usersMd5 === seed.users.md5Rows), `${seconds(timings.fanOutAnsweringMs)} from the fan-out to the last answer; container start to first query ${Math.min(...started.map(outcome => outcome.firstQueryMs))}–${Math.max(...started.map(outcome => outcome.firstQueryMs))} ms`);
  const inForks = await Promise.all(running.map(attempt => state(attempt.id!, env)));
  check("every fork carries what the base wrote before the fan-out and nothing after", inForks.every(value => value.markers === "base, before the fan-out"), [...new Set(inForks.map(value => value.markers))].join(" / "));
  running.forEach((attempt, index) => (attempt.candidate = CANDIDATES[index]));
  report.stackerAtPeak = await stackerFacts();
  const live = running.length + 1;
  check(`${live} sandboxes of this run exist at the same time (the base and ${running.length} forks)`, live === N + 1, `stacker: ${report.stackerAtPeak.vms} VMs, ${report.stackerAtPeak.memAvailableMB} MB available, load ${report.stackerAtPeak.load1}`);

  // ---- n candidates at once ----
  beat = "the sweep";
  const sweepStarted = performance.now();
  const tried = await Promise.all(
    running.map(async attempt => {
      const command = `${WITH_SECRET}; docker run --rm --network host -v /work/api:/app -w /app -e DATABASE_URL="${DB_URL}" ${BUN_IMAGE} bun run migrations/pending/sweep-measure.ts ${attempt.candidate}`;
      const ran = await exec(attempt.id!, env, command, { timeoutSec: 300 }); // never retried: it changes the fork
      await query(attempt.id!, env, `insert into sweep_marker values ('${attempt.candidate}')`);
      return { attempt, exec: ran, result: resultIn(ran.stdout) };
    }),
  );
  timings.sweepWallMs = Math.round(performance.now() - sweepStarted);
  timings.sweepSumMs = tried.reduce((sum, ran) => sum + ran.exec.ms, 0);
  timings.speedUp = Math.round((timings.sweepSumMs / timings.sweepWallMs) * 10) / 10;
  timings.coldStartToVerdictMs = Math.round(performance.now() - cold);
  timings.fanOutToVerdictMs = Math.round(performance.now() - fanStarted);
  check(`${N} candidates ran at the same time, one per fork, each printing one result line`, tried.every(ran => ran.result?.candidate === ran.attempt.candidate), `${seconds(timings.sweepWallMs)} of wall time for ${seconds(timings.sweepSumMs)} of runs: ${timings.speedUp}x; runs took ${tried.map(ran => seconds(ran.exec.ms)).join(", ")}`);
  check("from a cold start (no sandbox) to a verdict on every candidate", timings.coldStartToVerdictMs < 600_000, `${seconds(timings.coldStartToVerdictMs)}; ${seconds(timings.fanOutToVerdictMs)} of it from the fan-out`);

  // ---- the verdict ----
  beat = "the verdict";
  const acceptable = tried.filter(ran => ran.result?.acceptable);
  const bucket = (ms: number) => Math.floor(ms / 50);
  const ranked = [...acceptable].sort((a, b) => Number(a.result!.table_rewritten) - Number(b.result!.table_rewritten) || bucket(a.result!.lock_ms) - bucket(b.result!.lock_ms) || a.result!.duration_ms - b.result!.duration_ms || a.attempt.candidate!.localeCompare(b.attempt.candidate!));
  const winner = ranked[0];
  report.criterion = "acceptable = the SQL ran to the end, a second account differing only by case is really refused afterwards, no account deleted, every post/follow/like unchanged (count and md5), no original holder of a handle renamed, longest blocked concurrent write within 2000 ms. Ranked by: no rewrite of the users table, then the longest blocked write in 50 ms steps, then duration, then name.";
  report.results = tried
    .map(ran => ({
      candidate: ran.attempt.candidate,
      description: describe(ran.attempt.candidate!),
      sandbox: ran.attempt.id,
      ok: ran.result?.ok ?? null,
      acceptable: ran.result?.acceptable ?? false,
      rank: ran.result?.acceptable ? ranked.indexOf(ran) + 1 : null,
      why: ran.result ? (ran.result.acceptable ? "acceptable" : ran.result.reasons.join("; ")) : `no result line (exit ${ran.exec.exitCode}): ${(ran.exec.stderr || ran.exec.stdout).trim().split("\n").slice(-1)[0]}`,
      enforced: ran.result?.enforced ?? null,
      duration_ms: ran.result?.duration_ms ?? null,
      lock_ms: ran.result?.lock_ms ?? null,
      table_rewritten: ran.result?.table_rewritten ?? null,
      lost: ran.result?.lost ?? null,
      handles_changed: ran.result?.handles_changed ?? null,
      owners_renamed: ran.result?.owners_renamed ?? null,
      rows_after: ran.result?.rows.after ?? null,
      exec_ms: ran.exec.ms,
      exit: ran.exec.exitCode,
      fork: { requestMs: ran.attempt.requestMs, acceptedAtMs: ran.attempt.answeredAtMs, runningAtMs: ran.attempt.runningAtMs, busyRefusals: ran.attempt.busyRefusals ?? 0 },
    }))
    .sort((a, b) => a.candidate!.localeCompare(b.candidate!));
  for (const row of report.results) process.stdout.write(`      ${row.candidate}: ${row.acceptable ? `ACCEPTABLE (rank ${row.rank}; lock ${row.lock_ms} ms, ${row.duration_ms} ms${row.table_rewritten ? ", table rewritten" : ""})` : `not acceptable: ${row.why}`}\n`);
  check("the sweep separates the candidates: some are acceptable, some are not, and every rejection has a reason", acceptable.length > 0 && acceptable.length < N && tried.every(ran => ran.result && (ran.result.acceptable || ran.result.reasons.length > 0)), `${acceptable.length} of ${N} acceptable: ${acceptable.map(ran => ran.attempt.candidate).join(", ")}`);
  const kinds = { failed: tried.filter(ran => ran.result && !ran.result.ok).length, lostRows: tried.filter(ran => ran.result?.ok && (ran.result.lost.users > 0 || !ran.result.preserved.same)).length, wrongOwner: tried.filter(ran => ran.result?.ok && ran.result.owners_renamed > 0).length };
  check("the rejections are of different kinds: SQL that fails on the real rows, SQL that goes green and destroys or rewrites rows, SQL that renames the wrong account", (N < 8 || (kinds.failed > 0 && kinds.lostRows > 0 && kinds.wrongOwner > 0)), `${kinds.failed} failed, ${kinds.lostRows} lost or changed rows, ${kinds.wrongOwner} renamed an original holder`);
  if (!check("there is a winner", Boolean(winner), winner ? `${winner.attempt.candidate}: lock ${winner.result!.lock_ms} ms, ${winner.result!.duration_ms} ms, table rewritten: ${winner.result!.table_rewritten}` : "none acceptable")) throw new Error("no acceptable candidate");
  report.winner = { candidate: winner!.attempt.candidate, sandbox: winner!.attempt.id, why: `rank 1 of ${acceptable.length} acceptable: ${winner!.result!.table_rewritten ? "table rewritten" : "no table rewrite"}, longest blocked write ${winner!.result!.lock_ms} ms, ${winner!.result!.duration_ms} ms`, runnersUp: ranked.slice(1).map(ran => `${ran.attempt.candidate} (lock ${ran.result!.lock_ms} ms, ${ran.result!.duration_ms} ms${ran.result!.table_rewritten ? ", table rewritten" : ""})`) };
  report.acceptable = acceptable.length;

  // ---- each fork holds its own candidate's outcome ----
  beat = "isolation";
  const after = await Promise.all(tried.map(ran => state(ran.attempt.id!, env)));
  const baseAfter = await state(base.id, env);
  report.states = { base: fingerprint(baseAfter), forks: Object.fromEntries(tried.map((ran, index) => [ran.attempt.candidate, fingerprint(after[index]!)])) };
  check("independently (psql in each fork): every fork's database is in the state its own candidate reported", tried.every((ran, index) => ran.result && after[index]!.users === ran.result.rows.after.users && after[index]!.posts === ran.result.rows.after.posts && after[index]!.follows === ran.result.rows.after.follows && after[index]!.likes === ran.result.rows.after.likes && after[index]!.handlesMd5 === ran.result.handles_md5.after && after[index]!.index === ran.result.index_present), tried.map((ran, index) => `${ran.attempt.candidate!.slice(6, 8)}: ${fingerprint(after[index]!)}`).join(" | "));
  check("every fork holds its own marker and no other fork's", tried.every((ran, index) => after[index]!.markers === ["base, before the fan-out", ran.attempt.candidate].sort().join("; ")), `${new Set(after.map(value => value.markers)).size} different marker sets in ${N} forks`);
  const changed = tried.filter(ran => ran.result && (ran.result.handles_changed > 0 || ran.result.lost.users > 0 || ran.result.index_present));
  check("every fork whose candidate changed anything has diverged from the base", changed.every(ran => fingerprint(after[tried.indexOf(ran)]!) !== fingerprint(baseAfter)), `${changed.length} forks changed; ${new Set(after.map(fingerprint)).size} distinct end states among the ${N} forks`);
  check("the base saw none of it: production's rows, no index, only its own markers", baseAfter.users === seed.users.count && baseAfter.handlesMd5 === pristine.handlesMd5 && !baseAfter.index && baseAfter.renames === -1 && baseAfter.markers === "base, after the fan-out; base, before the fan-out", `${fingerprint(baseAfter)}; markers: ${baseAfter.markers}`);
  report.distinctEndStates = new Set(after.map(fingerprint)).size;

  // ---- keep the winner, destroy the rest ----
  beat = "keep one";
  keptId = winner!.attempt.id!;
  const losers = [base.id, ...tried.filter(ran => ran !== winner).map(ran => ran.attempt.id!)];
  const destroyStarted = performance.now();
  const destroyed = await Promise.all(losers.map(id => destroy(id, env)));
  timings.destroyLosersMs = Math.round(performance.now() - destroyStarted);
  check(`the base and the ${losers.length - 1} other forks are destroyed, with their volume forks`, destroyed.every(outcome => outcome.gone), `${seconds(timings.destroyLosersMs)}; ${destroyed.filter(outcome => outcome.gone).length} of ${losers.length} gone`);
  const kept = await state(keptId, env);
  check("the winner outlives them: its fork still answers, in the state its candidate left", fingerprint(kept) === fingerprint(after[tried.indexOf(winner!)]!), fingerprint(kept));
  const [renamed = []] = await query(keptId, env, `select new_handle, old_handle, user_id from handle_renames order by user_id limit 1`).catch(() => [[]]);
  // The app on the kept fork, opened from outside: the web and the api from the synced source, Redis empty (timelines are rebuilt from Postgres).
  const web = winner!.attempt.domains?.find(domain => domain.prefix === "web")?.domain;
  const api = winner!.attempt.domains?.find(domain => domain.prefix === "api")?.domain;
  const appStarted = performance.now();
  const app = await exec(
    keptId,
    env,
    [
      WITH_SECRET,
      `docker pull -q ${REDIS_IMAGE} >/dev/null && docker pull -q ${NODE_IMAGE} >/dev/null`,
      `docker rm -f cache api web >/dev/null 2>&1`,
      `docker run -d --name cache --network host ${REDIS_IMAGE} >/dev/null`,
      `docker run -d --name api --network host -v /work/api:/app -w /app -e DATABASE_URL="${DB_URL}" -e REDIS_URL=redis://127.0.0.1:6379 -e SESSION_SECRET=parallel-sandbox -e PORT=8080 -e WEB_ORIGIN=https://${web} ${BUN_IMAGE} bun run src/index.ts >/dev/null`,
      `docker run -d --name web --network host -v /work/web:/app -w /app -e API_URL=http://127.0.0.1:8080 -e API_PUBLIC_URL=https://${api} -e PORT=8081 ${NODE_IMAGE} node server.js >/dev/null`,
      `for i in $(seq 1 300); do curl -fsS -m 2 http://127.0.0.1:8080/health >/dev/null 2>&1 && curl -fsS -m 2 http://127.0.0.1:8081/health >/dev/null 2>&1 && break; sleep 0.2; done`,
      `echo "api=$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8080/health) web=$(curl -s -o /dev/null -w '%{http_code}' -m 3 http://127.0.0.1:8081/health)"`,
    ].join("; "),
    { idempotent: true, timeoutSec: 400 },
  );
  timings.winnerAppMs = Math.round(performance.now() - appStarted);
  const appOk = /api=200 web=200/.test(app.stdout);
  check("the app (api and web, from the working tree's source) starts on the kept fork's data", appOk, appOk ? `${seconds(timings.winnerAppMs)}, two more images pulled` : (app.stdout + app.stderr).trim().split("\n").slice(-2).join(" | "));
  if (appOk && web && renamed[0]) {
    let page = { status: 0, body: "" };
    for (let attempt = 0; attempt < 20 && page.status !== 200; attempt++) {
      page = httpsGet(`https://${web}/u/${renamed[0]}`);
      if (page.status !== 200) await new Promise(resolve => setTimeout(resolve, 2000));
    }
    check("from this Mac, over the kept fork's public address: the renamed account's profile page opens under its new handle", page.status === 200 && page.body.includes(String(renamed[0])), `GET https://${web}/u/${renamed[0]} → ${page.status}, ${page.body.length} bytes (was @${renamed[1]}, user ${renamed[2]})`);
    const shot = await picture(`https://${web}/u/${renamed[0]}`, "parallel-winner-preview.png");
    report.winner.preview = { url: `https://${web}/u/${renamed[0]}`, was: renamed[1], user: Number(renamed[2]), pictured: shot ? "docs/shots/parallel-winner-preview.png" : null };
  }

  // ---- production did not move ----
  beat = "production";
  const unchanged = verifySourceUnchanged();
  check("after everything: production's counts and checksums are exactly what they were (the fixture's own check)", unchanged.ok, unchanged.detail);
  const faults = rbsFaultsSince(startedAt.toISOString());
  report.storage = { poisonedOrTooLargeLinesInStackerJournal: faults.lines, sample: faults.sample };
  check("the storage layer reported no lost write while the sweep ran (no `Poisoned`/`TooLarge` in the stacker's journal: tracker G13)", faults.lines === 0, faults.lines === -1 ? "the stacker's journal could not be read" : `${faults.lines} line(s)${faults.sample.length ? `: ${faults.sample[0]}` : ""}`);
} catch (error) {
  crashed = error instanceof Error ? error.message : String(error);
  process.stdout.write(`CRASH  ${beat}: ${crashed}\n`);
} finally {
  beat = "cleanup";
  const keep = args.includes("--keep-winner") && keptId;
  const left = await destroyAll("end of run", entry => !(keep && entry.id === keptId)).catch(error => ({ destroyed: [] as string[], left: [String(error)] }));
  const mine = owned().filter(entry => entry.run === RUN);
  check(keep ? "everything this run created is destroyed by id, except the kept winner" : "everything this run created is destroyed by id, the kept winner included once it has been looked at", left.left.length === 0 && mine.filter(entry => !entry.destroyedAt).length === (keep ? 1 : 0), `${mine.length} created (1 base + ${mine.length - 1} forks), ${mine.filter(entry => entry.destroyedAt).length} destroyed${keep ? `; kept: ${keptId}` : ""}`);
  report.cleanup = { created: mine.length, destroyed: mine.filter(entry => entry.destroyedAt).length, ids: mine.map(entry => entry.id), kept: keep ? keptId : null };
  report.stackerAfter = await stackerFacts();
  writeReport(crashed);
}
const failed = checks.filter(entry => !entry.ok);
process.stdout.write(`\n${failed.length === 0 && !crashed ? "PASS" : "FAIL"}: ${checks.length - failed.length}/${checks.length} checks in ${seconds(Date.now() - startedAt.getTime())}${crashed ? `; crashed: ${crashed}` : ""}\nreport: test/reports/parallel-sweep.json\n`);
process.exit(failed.length === 0 && !crashed ? 0 : 1);
