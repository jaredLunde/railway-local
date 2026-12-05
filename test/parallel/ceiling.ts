// How many forks of one sandbox that holds a copy of production can be made at once, measured (API level, no LLM).
//
//   node --experimental-strip-types test/parallel/ceiling.ts                 ramp n = 1, 2, 4, 8, 12, 16
//   node --experimental-strip-types test/parallel/ceiling.ts --steps 2,4     chosen steps (--out <file> under test/reports, --no-queue-probe)
//   node --experimental-strip-types test/parallel/ceiling.ts cleanup         destroy what an interrupted run left
//
// One base sandbox (1 vCPU / 2 GB, private network) in the production fixture's environment with a copy-on-write fork of
// production's db volume, Postgres running on it. For each n the n fork requests are sent AT THE SAME TIME, none retried
// ("flat"). At the first n where the platform refuses a request the flat ramp stops, and the larger steps are tried once
// more with the one thing the platform's own message asks for ("…in progress; try again"): the refused request is sent again
// ("retry"). Each step records requests accepted/refused with the exact error, when each fork was RUNNING, when Postgres
// answered on each with production's users (count + checksum against the fixture's record), and what the stacker had left.
// Forks are destroyed after every step. A step is not started when it would leave the stacker under 8 GB of available
// memory (projected from the measured cost of a fork), under 4 idle CPUs by load, or under 8 GB of disk.
//
// Report: test/reports/parallel-ceiling.json.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUSY, MOUNT, PG_IMAGE, REPORTS, SIZE, createBase, destroy, destroyAll, exec, fanOut, fixture, liveBoxes, owned, pooled, rbsFaultsSince, ready, seconds, sleep, stackerFacts, startPostgres, verifySourceUnchanged, waitAllRunning } from "./lib.ts";
import type { ForkAttempt, PgStart, StackerFacts } from "./lib.ts";

const args = process.argv.slice(2);
const RUN = `ceiling-${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}`;
const flag = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const STEPS = (flag("--steps") ?? "1,2,4,8,12,16").split(",").map(Number).filter(n => n > 0);
const RESERVE_MB = 8192;
const RESERVE_CPUS = 4;
const RESERVE_DISK_MB = 8192;
// A fork is projected at what the last step measured per fork on the host, times this.
const SAFETY = Number(flag("--safety") ?? 1.15);
// Postgres is started in at most this many forks at a time: a start plus the checksum keeps one vCPU busy for a few seconds.
const PG_AT_ONCE = Number(flag("--pg-at-once") ?? 8);
const STEP_BUDGET_MS = Number(flag("--step-budget-s") ?? 420) * 1000;
const RUN_BUDGET_MS = Number(flag("--budget-min") ?? 50) * 60_000;
const startedAt = new Date();

if (args[0] === "cleanup") {
  await ready();
  const outcome = await destroyAll("asked");
  process.exit(outcome.left.length ? 1 : 0);
}

interface Step {
  n: number;
  mode: "flat" | "retry";
  nominal: { vcpus: number; memoryGB: number };
  requests: { sent: number; accepted: number; refused: number; errors: string[]; busyRefusals: number };
  /** Seconds from the moment the requests were sent. */
  firstAcceptedS: number | null;
  allAcceptedS: number | null;
  allRunningS: number | null;
  allAnsweringS: number | null;
  /** The request answers in the order they came: the gap between neighbours is how long one fork held the source. */
  answeredAtS: number[];
  secondsPerQueuedFork: number | null;
  runningAtS: number[];
  answeringAtS: number[];
  postgres: { answering: number; dataMatches: number; firstQueryMsMedian: number; firstQueryMsMax: number; recovered: number };
  stacker: { before: StackerFacts; allRunning: StackerFacts; allAnswering: StackerFacts; afterDestroy: StackerFacts };
  perFork: { hostMemoryMB: number; vmRssMB: number; hostDiskMB: number; depotMB: number; consistency: string[] };
  destroyS: number;
  destroyed: number;
  verdict: string;
  forks: Array<ForkAttempt & { pgAtMs?: number; pg?: Pick<PgStart, "ok" | "firstQueryMs" | "users" | "usersMd5" | "recovered"> }>;
}

const report: Record<string, any> = { suite: "parallel-ceiling", level: "api", llm: "none", run: RUN, startedAt: startedAt.toISOString(), steps: [] as Step[], skipped: [] as Array<{ n: number; mode: string; why: string }> };
function writeReport(): void {
  mkdirSync(REPORTS, { recursive: true });
  // One line per step in the shape the ladder reads ({ name, result, detail }).
  const checks = [
    ...(report.steps as Step[]).map(entry => ({ name: `n=${entry.n} (${entry.mode}): ${entry.n} fork requests sent at once, every fork RUNNING with Postgres answering on production's users`, result: entry.requests.refused === 0 && entry.allAnsweringS !== null ? "PASS" : "FAIL", detail: `${entry.requests.accepted}/${entry.n} accepted in ${entry.allAcceptedS ?? "-"} s, all RUNNING after ${entry.allRunningS ?? "-"} s, all answering after ${entry.allAnsweringS ?? "-"} s; ${entry.requests.errors.join("; ")}` })),
    ...(report.cleanup ? [{ name: "every sandbox the run created is destroyed by id", result: report.cleanup.created === report.cleanup.destroyed ? "PASS" : "FAIL", detail: `${report.cleanup.destroyed}/${report.cleanup.created}` }] : []),
    ...(report.source ? [{ name: "production is unchanged afterwards (the fixture's own check)", result: report.source.unchangedAfter ? "PASS" : "FAIL", detail: report.source.detail }] : []),
  ];
  writeFileSync(join(REPORTS, flag("--out") ?? "parallel-ceiling.json"), `${JSON.stringify({ ...report, finishedAt: new Date().toISOString(), durationMs: Date.now() - startedAt.getTime(), checks }, null, 2)}\n`);
}
const say = (line: string) => process.stdout.write(`${new Date().toISOString().slice(11, 19)}  ${line}\n`);
const median = (values: number[]) => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! : NaN);
const round1 = (value: number) => Math.round(value * 10) / 10;

/** Least-squares slope of y over x. */
function slope(points: Array<[number, number]>): { slope: number; intercept: number; r2: number } | null {
  if (points.length < 2) return null;
  const mx = points.reduce((sum, [x]) => sum + x, 0) / points.length;
  const my = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
  const sxx = points.reduce((sum, [x]) => sum + (x - mx) ** 2, 0);
  const sxy = points.reduce((sum, [x, y]) => sum + (x - mx) * (y - my), 0);
  const syy = points.reduce((sum, [, y]) => sum + (y - my) ** 2, 0);
  if (sxx === 0) return null;
  return { slope: round1(sxy / sxx), intercept: round1(my - (sxy / sxx) * mx), r2: syy === 0 ? 1 : Math.round((sxy ** 2 / (sxx * syy)) * 1000) / 1000 };
}

let perForkMemoryMB = SIZE.memoryGB * 1024; // worst case until a step has measured it
async function gate(n: number): Promise<{ ok: boolean; why: string; facts: StackerFacts }> {
  let facts = await stackerFacts();
  // The last step's own boots and destroys are still in the one-minute load average: give it up to two minutes to settle.
  for (let waited = 0; facts.ok && facts.load1 > facts.cpus - RESERVE_CPUS - 1 && waited < 8; waited++) {
    await sleep(15_000);
    facts = await stackerFacts();
  }
  if (!facts.ok) return { ok: false, why: `the stacker's capacity could not be read (${facts.detail ?? "no output"})`, facts };
  const projected = Math.round(n * perForkMemoryMB);
  if (facts.memAvailableMB - projected < RESERVE_MB) return { ok: false, why: `capacity: ${facts.memAvailableMB} MB available on ${facts.cpus} vCPU / ${facts.memTotalMB} MB, ${n} forks are projected to take ${projected} MB (${Math.round(perForkMemoryMB)} MB each), which would leave less than the ${RESERVE_MB} MB kept free for the other agents`, facts };
  if (facts.load1 > facts.cpus - RESERVE_CPUS - 1) return { ok: false, why: `capacity: load ${facts.load1} on ${facts.cpus} vCPU leaves fewer than ${RESERVE_CPUS} idle`, facts };
  if (facts.rootAvailMB < RESERVE_DISK_MB) return { ok: false, why: `capacity: ${facts.rootAvailMB} MB of disk left on the stacker`, facts };
  return { ok: true, why: `${facts.memAvailableMB} MB available, load ${facts.load1}, ${facts.vms} VMs; ${n} forks projected at ${projected} MB`, facts };
}

async function step(baseId: string, n: number, mode: "flat" | "retry", before: StackerFacts): Promise<Step> {
  const fx = fixture();
  const env = fx.environmentId;
  const origin = performance.now();
  const attempts: Step["forks"] = await fanOut({ environmentId: env, sourceSandboxId: baseId, count: n, run: RUN, role: `fork:n${n}:${mode}`, startedAt: origin, ...(mode === "retry" ? { retryBusyForMs: STEP_BUDGET_MS } : {}) });
  const accepted = attempts.filter(attempt => attempt.accepted);
  const refused = attempts.filter(attempt => !attempt.accepted);
  say(`n=${n} ${mode}: ${accepted.length} accepted, ${refused.length} refused; answers at ${attempts.map(attempt => (attempt.answeredAtMs / 1000).toFixed(1)).sort((a, b) => Number(a) - Number(b)).join(", ")} s${refused.length ? `; ${refused[0]!.error}` : ""}`);
  await waitAllRunning(attempts, env, origin, STEP_BUDGET_MS);
  const running = accepted.filter(attempt => attempt.runningAtMs !== undefined);
  const allRunning = await stackerFacts();
  await pooled(running, PG_AT_ONCE, async attempt => {
      const pg = await startPostgres(attempt.id!, env, fx.postgres.checksumSql.users!).catch(error => ({ ok: false, firstQueryMs: NaN, users: NaN, usersMd5: "", recovered: false, detail: String(error) }) as PgStart);
      attempt.pgAtMs = Math.round(performance.now() - origin);
      attempt.pg = { ok: pg.ok, firstQueryMs: pg.firstQueryMs, users: pg.users, usersMd5: pg.usersMd5, recovered: pg.recovered };
      if (!pg.ok) attempt.error = `postgres did not answer: ${pg.detail}`;
  });
  const answering = running.filter(attempt => attempt.pg?.ok);
  const matches = answering.filter(attempt => attempt.pg!.users === fx.postgres.seed.users.count && attempt.pg!.usersMd5 === fx.postgres.seed.users.md5Rows);
  const allAnswering = await stackerFacts();
  const destroyStarted = performance.now();
  const destroyed = await Promise.all(accepted.filter(attempt => attempt.id).map(attempt => destroy(attempt.id!, env).catch(() => ({ gone: false }))));
  const destroyS = round1((performance.now() - destroyStarted) / 1000);
  await sleep(3000);
  const afterDestroy = await stackerFacts();
  const sortedAnswers = accepted.map(attempt => attempt.answeredAtMs / 1000).sort((a, b) => a - b);
  const queue = slope(sortedAnswers.map((at, rank) => [rank + 1, at]));
  const count = Math.max(1, running.length);
  const memoryEach = (before.memAvailableMB - allAnswering.memAvailableMB) / count;
  if (running.length && Number.isFinite(memoryEach) && memoryEach > 0) perForkMemoryMB = Math.max(256, memoryEach * SAFETY);
  const complete = refused.length === 0 && matches.length === n;
  return {
    n,
    mode,
    nominal: { vcpus: (n + 1) * SIZE.cpu, memoryGB: (n + 1) * SIZE.memoryGB },
    requests: { sent: n, accepted: accepted.length, refused: refused.length, errors: [...new Set(refused.map(attempt => attempt.error ?? ""))], busyRefusals: attempts.reduce((sum, attempt) => sum + (attempt.busyRefusals ?? 0), 0) },
    firstAcceptedS: sortedAnswers.length ? round1(sortedAnswers[0]!) : null,
    allAcceptedS: accepted.length === n ? round1(sortedAnswers.at(-1)!) : null,
    allRunningS: running.length === n ? round1(Math.max(...running.map(attempt => attempt.runningAtMs!)) / 1000) : null,
    allAnsweringS: matches.length === n ? round1(Math.max(...matches.map(attempt => attempt.pgAtMs!)) / 1000) : null,
    answeredAtS: sortedAnswers.map(round1),
    secondsPerQueuedFork: queue?.slope ?? null,
    runningAtS: running.map(attempt => round1(attempt.runningAtMs! / 1000)).sort((a, b) => a - b),
    answeringAtS: answering.map(attempt => round1(attempt.pgAtMs! / 1000)).sort((a, b) => a - b),
    postgres: { answering: answering.length, dataMatches: matches.length, firstQueryMsMedian: median(answering.map(attempt => attempt.pg!.firstQueryMs)), firstQueryMsMax: Math.max(0, ...answering.map(attempt => attempt.pg!.firstQueryMs)), recovered: answering.filter(attempt => attempt.pg!.recovered).length },
    stacker: { before, allRunning, allAnswering, afterDestroy },
    perFork: {
      hostMemoryMB: Math.round(memoryEach),
      vmRssMB: Math.round((allAnswering.vmRssMB - before.vmRssMB) / count),
      hostDiskMB: Math.round((allAnswering.rootUsedMB - before.rootUsedMB) / count),
      depotMB: round1((allAnswering.depotUsedMB - before.depotUsedMB) / count),
      consistency: [...new Set(accepted.flatMap(attempt => attempt.consistency ?? []))].map(String),
    },
    destroyS,
    destroyed: destroyed.filter(outcome => outcome.gone).length,
    verdict: complete ? "all forks made, running and answering with production's data" : refused.length ? `${refused.length} of ${n} requests refused` : `${n - matches.length} of ${n} forks did not come up with the data`,
    forks: attempts,
  };
}

let crashed: string | undefined;
try {
  await ready();
  const fx = fixture();
  const env = fx.environmentId;
  const leftovers = owned().filter(entry => !entry.destroyedAt);
  if (leftovers.length) throw new Error(`sandboxes from an earlier parallel run are still recorded as alive (${leftovers.map(entry => entry.id).join(", ")}): run \`test/parallel/ceiling.ts cleanup\``);
  const sourceBefore = verifySourceUnchanged();
  say(`production before: ${sourceBefore.ok ? "unchanged" : "DIFFERS"} (${sourceBefore.detail})`);
  if (!sourceBefore.ok) throw new Error("the fixture does not match its record before the run");
  const others = await liveBoxes(env);
  const stackerAtStart = await stackerFacts();
  report.environment = { projectId: fx.projectId, environmentId: env, liveSandboxesOfOthersAtStart: others.length, planLimit: { name: "sandboxes.maxRunningPerEnvironment", value: 100, where: "common/javascript/pricing/src/limits.ts proLimitsV1 (the fixture's workspace is dev-seed-pro-workspace); counted as live sandbox rows in the environment, everyone's included" } };
  report.stacker = { host: "dev-jared-stacker-dpsjc-0", region: "us-west1/us-west2", atStart: stackerAtStart, reserve: { memoryMB: RESERVE_MB, cpus: RESERVE_CPUS, diskMB: RESERVE_DISK_MB }, projection: `a step of n forks starts only if MemAvailable - n x (host memory per fork measured by the last step x ${SAFETY}) >= ${RESERVE_MB} MB, load <= cpus - ${RESERVE_CPUS + 1}, disk >= ${RESERVE_DISK_MB} MB` };
  say(`stacker: ${stackerAtStart.cpus} vCPU, ${stackerAtStart.memTotalMB} MB, ${stackerAtStart.memAvailableMB} MB available, load ${stackerAtStart.load1}, ${stackerAtStart.vms} VMs running; ${others.length} live sandbox(es) of others in the environment`);

  const baseStarted = performance.now();
  const base = await createBase({ run: RUN, images: [PG_IMAGE], source: false });
  const dataOk = base.postgres.users === fx.postgres.seed.users.count && base.postgres.usersMd5 === fx.postgres.seed.users.md5Rows;
  // The heaviest read the sweep does (an md5 over every post, follow and like) run once in the base, to see what the size leaves.
  const heavy = await exec(base.id, env, `docker exec db psql -U postgres -d railway -Atc "select md5(string_agg(user_id || ':' || post_id, '|' order by user_id, post_id)) from likes" >/dev/null; awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo; docker exec db psql -U postgres -d railway -Atc "select pg_size_pretty(pg_database_size('railway'))"; df -m --output=used ${MOUNT} | tail -1`, { idempotent: true, timeoutSec: 180 });
  const [availableAfterHeavy, databaseSize, volumeUsedMB] = heavy.stdout.trim().split("\n");
  report.base = {
    sandbox: base.id,
    size: SIZE,
    why: `1 vCPU / 2 GB: the guest reports ${base.memoryMB} MB; with dockerd and Postgres 18 running on production's data (${databaseSize}) ${base.postgres.guestMemAvailableMB} MB is still available, and ${availableAfterHeavy} MB after an md5 over all 600,000 likes. 1 GB (the dev default) would leave too little once the page cache holds the database; 4 vCPU / 8 GB (the story's size) would let this stacker hold a quarter as many.`,
    volume: { name: "db-volume", mountPath: MOUNT, usedMB: Number(volumeUsedMB), consistency: (base.volumes[0] as any)?.consistency },
    createRequestS: round1(base.requestMs / 1000),
    runningS: round1(base.runningMs / 1000),
    imagePullS: round1(base.pullMs / 1000),
    postgresFirstQueryMs: base.postgres.firstQueryMs,
    readyS: round1((performance.now() - baseStarted) / 1000),
    users: base.postgres.users,
    usersMd5: base.postgres.usersMd5,
    dataMatchesRecord: dataOk,
    guest: { nproc: base.nproc, memoryMB: base.memoryMB, availableAfterPostgresMB: base.postgres.guestMemAvailableMB, availableAfterHeavyQueryMB: Number(availableAfterHeavy) },
  };
  say(`base ${base.id.slice(0, 8)}: RUNNING after ${seconds(base.runningMs)}, Postgres answered ${base.postgres.firstQueryMs} ms after its container started; ${base.postgres.users} users, md5 ${base.postgres.usersMd5.slice(0, 8)}… ${dataOk ? "= record" : "DIFFERS from the record"}; guest ${base.nproc} vCPU / ${base.memoryMB} MB, ${base.postgres.guestMemAvailableMB} MB available`);
  if (!dataOk) throw new Error("the base does not hold production's users");
  writeReport();

  let mode: "flat" | "retry" = "flat";
  for (let at = 0; at < STEPS.length; at++) {
    const n = STEPS[at]!;
    if (Date.now() - startedAt.getTime() > RUN_BUDGET_MS) {
      report.skipped.push({ n, mode, why: `time budget of ${RUN_BUDGET_MS / 60_000} min for the run` });
      say(`n=${n}: skipped, time budget`);
      continue;
    }
    const allowed = await gate(n);
    if (!allowed.ok) {
      report.skipped.push({ n, mode, why: allowed.why });
      say(`n=${n}: NOT started. ${allowed.why}`);
      break;
    }
    say(`n=${n} ${mode}: starting (${allowed.why})`);
    const done = await step(base.id, n, mode, allowed.facts);
    report.steps.push(done);
    writeReport();
    say(`n=${n} ${mode}: ${done.verdict}; all accepted ${done.allAcceptedS ?? "-"} s, all RUNNING ${done.allRunningS ?? "-"} s, all answering ${done.allAnsweringS ?? "-"} s; ${done.secondsPerQueuedFork ?? "-"} s per queued fork; per fork ${done.perFork.hostMemoryMB} MB host memory, ${done.perFork.hostDiskMB} MB disk; destroyed ${done.destroyed} in ${done.destroyS} s`);
    if (mode === "flat" && done.requests.refused > 0) {
      const busy = done.requests.errors.every(error => BUSY.test(error));
      report.flatLimit = { n, accepted: done.requests.accepted, refused: done.requests.refused, errors: done.requests.errors, isSourceCheckpointLock: busy };
      if (!busy) break;
      // The same n again, this time doing what the message says.
      mode = "retry";
      at -= 1;
      continue;
    }
    if (done.requests.refused > 0 || done.postgres.dataMatches < done.requests.accepted) {
      report.hardLimit = { n, mode, errors: [...done.requests.errors, ...done.forks.filter(fork => fork.accepted && fork.error).map(fork => fork.error!)] };
      break;
    }
  }

  // ---- how deep can the queue behind the source's checkpoint lock get? ----
  // Capacity stops the ramp before the lock does, so the lock is probed on its own: more requests than 60 s of queue can
  // hold, sent at once, none retried, and every fork destroyed the moment it is accepted (so only a few exist at a time).
  const measured = (report.steps as Step[]).filter(entry => entry.requests.accepted >= 4 && entry.secondsPerQueuedFork).map(entry => entry.secondsPerQueuedFork!);
  if (!report.flatLimit && !report.hardLimit && measured.length && !args.includes("--no-queue-probe") && Date.now() - startedAt.getTime() < RUN_BUDGET_MS) {
    const perFork = median(measured);
    const predicted = Math.floor(60 / perFork) + 1;
    const count = Math.min(40, Number(flag("--queue-probe") ?? Math.ceil(predicted * 1.35)));
    const allowed = await gate(6);
    if (allowed.ok) {
      say(`queue probe: ${count} requests at once (${perFork} s per queued fork predicts the ${predicted + 1}th waits past 60 s)`);
      const origin = performance.now();
      const destroying: Array<Promise<unknown>> = [];
      let peak = 0;
      let alive = 0;
      const attempts = await Promise.all(
        Array.from({ length: count }, async (_, index) => {
          const made = await fanOut({ environmentId: env, sourceSandboxId: base.id, count: 1, run: RUN, role: `queue-probe:${index + 1}`, startedAt: origin });
          const attempt = made[0]!;
          if (attempt.accepted && attempt.id) {
            alive += 1;
            peak = Math.max(peak, alive);
            destroying.push(destroy(attempt.id, env).catch(() => undefined).finally(() => (alive -= 1)));
          }
          return attempt;
        }),
      );
      await Promise.all(destroying);
      const accepted = attempts.filter(attempt => attempt.accepted).sort((a, b) => a.answeredAtMs - b.answeredAtMs);
      const refused = attempts.filter(attempt => !attempt.accepted).sort((a, b) => a.answeredAtMs - b.answeredAtMs);
      report.queueProbe = {
        what: "requests sent at the same time, none retried; each accepted fork destroyed at once",
        sent: count,
        accepted: accepted.length,
        refused: refused.length,
        errors: [...new Set(refused.map(attempt => attempt.error))],
        lastAcceptedAtS: accepted.length ? round1(accepted.at(-1)!.answeredAtMs / 1000) : null,
        refusedAtS: refused.map(attempt => round1(attempt.answeredAtMs / 1000)),
        acceptedAtS: accepted.map(attempt => round1(attempt.answeredAtMs / 1000)),
        secondsPerQueuedFork: slope(accepted.map((attempt, rank) => [rank + 1, attempt.answeredAtMs / 1000]))?.slope ?? null,
        predictedAccepted: predicted,
        peakAlive: peak,
      };
      if (refused.length) report.flatLimit = { n: count, accepted: accepted.length, refused: refused.length, errors: report.queueProbe.errors, isSourceCheckpointLock: refused.every(attempt => BUSY.test(attempt.error ?? "")), from: "queue probe" };
      say(`queue probe: ${accepted.length} accepted (last at ${report.queueProbe.lastAcceptedAtS} s), ${refused.length} refused${refused.length ? ` at ${report.queueProbe.refusedAtS.slice(0, 3).join(", ")}… s: ${refused[0]!.error}` : ""}`);
      writeReport();
    } else say(`queue probe: NOT started. ${allowed.why}`);
  }

  // ---- what the numbers say ----
  const steps = report.steps as Step[];
  const whole = steps.filter(entry => entry.requests.refused === 0 && entry.allAnsweringS !== null);
  const perQueued = steps.filter(entry => entry.requests.accepted >= 2 && entry.secondsPerQueuedFork !== null).map(entry => entry.secondsPerQueuedFork!);
  report.analysis = {
    largestCompleteN: Math.max(0, ...whole.map(entry => entry.n)),
    largestCompleteFlatN: Math.max(0, ...whole.filter(entry => entry.mode === "flat").map(entry => entry.n)),
    allRunningSecondsByN: Object.fromEntries(whole.map(entry => [`${entry.n}${entry.mode === "retry" ? " (retry)" : ""}`, entry.allRunningS])),
    allAnsweringSecondsByN: Object.fromEntries(whole.map(entry => [`${entry.n}${entry.mode === "retry" ? " (retry)" : ""}`, entry.allAnsweringS])),
    // The first fork of a new base pays for the base's first full checkpoint; the fits leave that step out.
    coldFirstForkAcceptedS: steps[0]?.n === 1 ? steps[0].allAcceptedS : null,
    fitAllAcceptedOverN: slope(whole.slice(steps[0]?.n === 1 ? 1 : 0).map(entry => [entry.n, entry.allAcceptedS!])),
    fitAllRunningOverN: slope(whole.slice(steps[0]?.n === 1 ? 1 : 0).map(entry => [entry.n, entry.allRunningS!])),
    fitAllAnsweringOverN: slope(whole.slice(steps[0]?.n === 1 ? 1 : 0).map(entry => [entry.n, entry.allAnsweringS!])),
    postgresStartsAtOnce: PG_AT_ONCE,
    secondsPerQueuedForkByStep: Object.fromEntries(steps.map(entry => [`${entry.n} ${entry.mode}`, entry.secondsPerQueuedFork])),
    secondsPerQueuedForkMedian: perQueued.length ? median(perQueued) : null,
    sourceLock: { waitSeconds: 60, where: "packages/backboard/src/controllers/sandboxes/checkpoint.ts SOURCE_CHECKPOINT_LOCK_WAIT_MS; message SOURCE_CHECKPOINT_BUSY_MESSAGE" },
  };
  const faults = rbsFaultsSince(startedAt.toISOString());
  report.storage = { poisonedOrTooLargeLinesInStackerJournal: faults.lines, sample: faults.sample };
} catch (error) {
  crashed = error instanceof Error ? error.message : String(error);
  say(`CRASH: ${crashed}`);
} finally {
  const left = await destroyAll("end of run").catch(error => ({ destroyed: [] as string[], left: [String(error)] }));
  const sourceAfter = verifySourceUnchanged();
  const mine = owned().filter(entry => entry.run === RUN);
  report.cleanup = { created: mine.length, destroyed: mine.filter(entry => entry.destroyedAt).length, ids: mine.map(entry => entry.id), notConfirmedGone: left.left };
  report.source = { unchangedAfter: sourceAfter.ok, detail: sourceAfter.detail };
  report.stackerAtEnd = await stackerFacts();
  if (crashed) report.crashed = crashed;
  report.result = !crashed && left.left.length === 0 && sourceAfter.ok ? "MEASURED" : "INCOMPLETE";
  writeReport();
  say(`production after: ${sourceAfter.ok ? "unchanged" : "DIFFERS"}; ${report.cleanup.destroyed}/${report.cleanup.created} sandboxes destroyed; report: test/reports/parallel-ceiling.json`);
}
process.exit(report.result === "MEASURED" ? 0 : 1);
