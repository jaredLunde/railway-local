// Shared mechanics of the parallel-verification harnesses (ceiling.ts, sweep.ts, t3.ts).
//
// Everything here talks to raildev's local Backboard through test/story/api.ts's client (same token handling,
// same retry rules: reads are retried, a create never is). It keeps its OWN ledger (test/.tmp/parallel/sandboxes.json)
// so a story run and a parallel run never see each other's sandboxes, and it only ever destroys what that ledger names.
// The production fixture is never a target of anything but reads and `sandboxCreate(volumes)` (a copy-on-write fork).

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GraphQLError, exec, gql, readSandbox, ready, sleep, variables } from "../story/api.ts";
import type { Exec, Sandbox } from "../story/api.ts";

export { GraphQLError, exec, gql, readSandbox, ready, sleep, variables };
export type { Exec, Sandbox };

export const REPO = join(import.meta.dirname, "..", "..");
export const APP = join(REPO, "launchpad");
export const TMP = join(REPO, "test", ".tmp", "parallel");
export const REPORTS = join(REPO, "test", "reports");
export const SHOTS = join(REPO, "docs", "shots");
export const FIXTURE_FILE = join(REPO, "test", "fixtures", "raildev-launchpad-app.json");
export const FIXTURE_SCRIPT = join(REPO, "test", "fixtures", "raildev-launchpad-app.ts");
export const NODE_ARGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
export const PG_IMAGE = "ghcr.io/railwayapp-templates/postgres-ssl:18";
export const REDIS_IMAGE = "redis:8.2";
export const BUN_IMAGE = "oven/bun:1.4";
export const NODE_IMAGE = "node:24-slim";
export const MOUNT = "/data/db";
/** The smallest size Postgres on this data is comfortable in; justified by the in-guest memory reading ceiling.ts records. */
export const SIZE = { cpu: 1, memoryGB: 2 };
export const STACKER = process.env.PARALLEL_STACKER ?? "dev-jared-stacker-dpsjc-0";
const TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

process.env.RLOCAL_RAILDEV_ROOT ??= join(homedir(), "Code", "monorepo");

export interface Fixture {
  projectId: string;
  environmentId: string;
  projectName: string;
  postgres: {
    serviceId: string;
    seed: Record<"users" | "posts" | "follows" | "likes", { count: number; md5Rows: string }>;
    checksumSql: Record<string, string>;
    quirks?: { handlesHeldTwice: number; pairs: string[] };
  };
  volumes: Array<{ service: string | null; volumeName: string; volumeInstanceId: string; backend: string }>;
}
export const fixture = (): Fixture => JSON.parse(readFileSync(FIXTURE_FILE, "utf8")) as Fixture;

/** The fixture's own check that production's rows are what was recorded. Read-only. */
export function verifySourceUnchanged(): { ok: boolean; ms: number; detail: string } {
  const started = performance.now();
  let run: ReturnType<typeof spawnSync> | undefined;
  let json: any;
  // A read: asked again (twice at most) when the script printed no answer at all (Backboard or the TCP proxy restarting under it).
  for (let attempt = 0; attempt < 3 && json === undefined; attempt++) {
    if (attempt) spawnSync("sleep", ["15"]);
    run = spawnSync(process.execPath, [...NODE_ARGS, FIXTURE_SCRIPT, "verify-source-unchanged"], { cwd: REPO, encoding: "utf8", timeout: 300_000 });
    try {
      json = JSON.parse(String(run.stdout));
    } catch {
      json = undefined;
    }
  }
  return { ok: run?.status === 0 && json?.unchanged === true, ms: Math.round(performance.now() - started), detail: `exit ${run?.status}; ${json?.live?.users?.count} users, ${json?.live?.posts?.count} posts, users md5 ${String(json?.live?.users?.md5Rows).slice(0, 8)}…` };
}

// ---- the ledger: what this harness created, written before anything else is done with it ----

const LEDGER = join(TMP, "sandboxes.json");
export interface Owned {
  id: string;
  environmentId: string;
  role: string;
  run: string;
  createdAt: string;
  destroyedAt?: string;
}
export const owned = (): Owned[] => (existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, "utf8")) as Owned[]) : []);
function record(change: (all: Owned[]) => Owned[]): void {
  mkdirSync(dirname(LEDGER), { recursive: true });
  writeFileSync(LEDGER, `${JSON.stringify(change(owned()), null, 2)}\n`);
}
export function adopt(ids: string[], environmentId: string, role: string, run: string): void {
  record(all => [...all, ...ids.filter(id => !all.some(entry => entry.id === id)).map(id => ({ id, environmentId, role, run, createdAt: new Date().toISOString() }))]);
}

const FIELDS = "id status region sourceSandboxId createdAt volumes { mountPath volumeInstanceId sourceVolumeInstanceId consistency freezeWindowUs } domains { prefix port domain }";
export interface Box extends Sandbox {
  sourceSandboxId: string | null;
  createdAt: string;
}

export interface CreateInput {
  environmentId: string;
  role: string;
  run: string;
  resources?: { cpu: number; memoryGB: number };
  volumes?: Array<{ volumeInstanceId: string; mountPath: string }>;
  sourceSandboxId?: string;
  domains?: Array<{ prefix: string; port: number }>;
  idleTimeoutMinutes?: number;
}

/** One `sandboxCreate`, sent once. Throws what the platform answered; an unanswered request throws too and is NOT sent again. */
export async function createOnce(input: CreateInput): Promise<{ sandbox: Box; requestMs: number }> {
  const started = performance.now();
  const { sandboxCreate } = await gql<{ sandboxCreate: Box }>(
    `mutation($input: SandboxCreateInput!) { sandboxCreate(input: $input) { ${FIELDS} } }`,
    {
      input: {
        environmentId: input.environmentId,
        idleTimeoutMinutes: input.idleTimeoutMinutes ?? 60,
        // A fork inherits size and isolation from its source; only a new sandbox names them.
        ...(input.sourceSandboxId ? { sourceSandboxId: input.sourceSandboxId } : { networkIsolation: "PRIVATE" }),
        ...(input.resources ? { resources: input.resources } : {}),
        ...(input.volumes ? { volumes: input.volumes } : {}),
        ...(input.domains?.length ? { publicDomains: input.domains } : {}),
      },
    },
    { retry: false, timeoutMs: 240_000 },
  );
  record(all => [...all, { id: sandboxCreate.id, environmentId: input.environmentId, role: input.role, run: input.run, createdAt: new Date().toISOString() }]);
  return { sandbox: sandboxCreate, requestMs: Math.round(performance.now() - started) };
}

export async function liveBoxes(environmentId: string): Promise<Array<{ id: string; status: string; sourceSandboxId: string | null; createdAt: string }>> {
  const { sandboxes } = await gql<{ sandboxes: { edges: Array<{ node: { id: string; status: string; sourceSandboxId: string | null; createdAt: string } }> } }>(
    `query($e: String!) { sandboxes(environmentId: $e, active: true, first: 200) { edges { node { id status sourceSandboxId createdAt } } } }`,
    { e: environmentId },
  );
  return sandboxes.edges.map(edge => edge.node);
}

export const BUSY = /Another fork or checkpoint of this sandbox is in progress/;

export interface ForkAttempt {
  index: number;
  accepted: boolean;
  id?: string;
  /** ms from the fan-out's start until this request was sent / answered. */
  sentAtMs: number;
  answeredAtMs: number;
  requestMs: number;
  /** Times the platform answered "in progress; try again" before this request was accepted (only when retrying was asked for). */
  busyRefusals?: number;
  error?: string;
  /** Found afterwards by its sourceSandboxId: the request got no answer but the platform made the sandbox. */
  adopted?: boolean;
  runningAtMs?: number;
  consistency?: string[];
  domains?: Sandbox["domains"];
}

/**
 * Issues `count` fork requests of one source AT THE SAME TIME (one sandboxCreate(sourceSandboxId) each, none retried), and
 * waits for every answer. A request with no answer is reconciled by looking for live sandboxes whose sourceSandboxId is the
 * source and which the ledger does not know: those are this fan-out's and are adopted, never created again.
 */
export async function fanOut(input: { environmentId: string; sourceSandboxId: string; count: number; run: string; role: string; domains?: Array<{ prefix: string; port: number }>; startedAt?: number; retryBusyForMs?: number }): Promise<ForkAttempt[]> {
  const origin = input.startedAt ?? performance.now();
  const attempts = await Promise.all(
    Array.from({ length: input.count }, async (_, index): Promise<ForkAttempt> => {
      const sentAtMs = Math.round(performance.now() - origin);
      let busyRefusals = 0;
      for (;;) {
        try {
          const made = await createOnce({ environmentId: input.environmentId, role: `${input.role}:${index + 1}`, run: input.run, sourceSandboxId: input.sourceSandboxId, domains: input.domains });
          return { index, accepted: true, id: made.sandbox.id, sentAtMs, answeredAtMs: Math.round(performance.now() - origin), requestMs: made.requestMs, busyRefusals, consistency: made.sandbox.volumes.map(volume => (volume as any).consistency), domains: made.sandbox.domains };
        } catch (error) {
          const answeredAtMs = Math.round(performance.now() - origin);
          const message = error instanceof Error ? error.message : String(error);
          // "Another fork or checkpoint of this sandbox is in progress; try again." is the platform's own answer after its 60 s
          // wait for the per-source checkpoint lock: it made nothing, so the same request may be sent again when asked to.
          if (error instanceof GraphQLError && BUSY.test(message) && input.retryBusyForMs && answeredAtMs < input.retryBusyForMs) {
            busyRefusals += 1;
            continue;
          }
          return { index, accepted: false, sentAtMs, answeredAtMs, requestMs: answeredAtMs - sentAtMs, busyRefusals, error: `${error instanceof GraphQLError ? "refused: " : "no answer: "}${message}` };
        }
      }
    }),
  );
  const unanswered = attempts.filter(attempt => !attempt.accepted && attempt.error?.startsWith("no answer"));
  if (unanswered.length) {
    await sleep(5000);
    const known = new Set(owned().map(entry => entry.id));
    const strays = (await liveBoxes(input.environmentId)).filter(box => box.sourceSandboxId === input.sourceSandboxId && !known.has(box.id));
    adopt(strays.map(box => box.id), input.environmentId, `${input.role}:adopted`, input.run);
    strays.forEach((box, index) => {
      const attempt = unanswered[index];
      if (attempt) Object.assign(attempt, { accepted: true, adopted: true, id: box.id });
    });
  }
  return attempts;
}

/** Waits for each accepted fork to be RUNNING; stamps runningAtMs (from `origin`). A fork that fails gets its error instead. */
export async function waitAllRunning(attempts: ForkAttempt[], environmentId: string, origin: number, timeoutMs = 300_000): Promise<void> {
  await Promise.all(
    attempts
      .filter(attempt => attempt.accepted && attempt.id)
      .map(async attempt => {
        const deadline = performance.now() + timeoutMs;
        for (;;) {
          const box = await readSandbox(attempt.id!, environmentId).catch(() => null);
          if (box?.status === "RUNNING") {
            attempt.runningAtMs = Math.round(performance.now() - origin);
            attempt.domains = box.domains;
            return;
          }
          if (box && /FAILED|DESTROY|ERROR/.test(box.status)) {
            attempt.error = `sandbox became ${box.status}`;
            return;
          }
          if (performance.now() > deadline) {
            attempt.error = `still ${box?.status ?? "unreadable"} after ${timeoutMs / 1000}s`;
            return;
          }
          await sleep(1000);
        }
      }),
  );
}

export async function waitRunning(id: string, environmentId: string, timeoutMs = 300_000, domains = 0): Promise<{ sandbox: Sandbox; waitedMs: number }> {
  const started = performance.now();
  for (;;) {
    const sandbox = await readSandbox(id, environmentId);
    if (sandbox?.status === "RUNNING" && sandbox.domains.length >= domains) return { sandbox, waitedMs: Math.round(performance.now() - started) };
    if (sandbox && /FAILED|DESTROY|ERROR/.test(sandbox.status)) throw new Error(`sandbox ${id} is ${sandbox.status}`);
    if (performance.now() - started > timeoutMs) throw new Error(`sandbox ${id} is ${sandbox?.status ?? "missing"} after ${timeoutMs / 1000}s`);
    await sleep(1500);
  }
}

/**
 * Destroys one sandbox the ledger names (never any other) and waits until it and its volume forks are gone. Idempotent.
 * Asked once, then watched: while the platform's destroy activity is in flight a second request only adds a signal and a
 * workflow task to a worker that is already behind (tracker O1, "sandboxDestroy that does nothing"). It is asked again
 * every 3 minutes only because a lifecycle run that FAILED (orchestrator down) needs a new request to start another.
 */
export async function destroy(id: string, environmentId: string, waitMs = 840_000): Promise<{ id: string; gone: boolean; forksLeft: number; ms: number }> {
  if (!owned().some(entry => entry.id === id)) throw new Error(`sandbox ${id} is not in the parallel harness's ledger; refusing to destroy it`);
  const started = performance.now();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await gql(`mutation($id: String!, $e: String!) { sandboxDestroy(id: $id, environmentId: $e) { id status } }`, { id, e: environmentId });
    } catch (error) {
      if (!/not found|already|destroyed/i.test(String(error))) throw error;
    }
    const resendAt = Date.now() + 180_000;
    for (;;) {
      const last = await readSandbox(id, environmentId).catch(error => (/not found/i.test(String(error)) ? null : Promise.reject(error)));
      if (!last || (/DESTROYED|DELETED/.test(last.status) && last.volumes.length === 0)) {
        record(all => all.map(entry => (entry.id === id ? { ...entry, destroyedAt: new Date().toISOString() } : entry)));
        return { id, gone: true, forksLeft: 0, ms: Math.round(performance.now() - started) };
      }
      if (Date.now() > deadline) return { id, gone: false, forksLeft: last.volumes.length, ms: Math.round(performance.now() - started) };
      if (Date.now() > resendAt && last.status === "RUNNING") break;
      await sleep(2500);
    }
  }
}

export async function destroyAll(why: string, filter: (entry: Owned) => boolean = () => true): Promise<{ destroyed: string[]; left: string[] }> {
  const mine = owned().filter(entry => !entry.destroyedAt && filter(entry));
  const outcomes = await Promise.all(mine.map(entry => destroy(entry.id, entry.environmentId).catch(error => ({ id: entry.id, gone: false, forksLeft: -1, ms: 0, error: String(error) }))));
  const left = outcomes.filter(outcome => !outcome.gone).map(outcome => outcome.id);
  const destroyed = outcomes.filter(outcome => outcome.gone).map(outcome => outcome.id);
  process.stdout.write(`cleanup (${why}): ${destroyed.length} destroyed${left.length ? `, NOT confirmed gone: ${left.join(", ")}` : ""}\n`);
  return { destroyed, left };
}

// ---- the stacker: capacity facts, read-only, over tailscale ssh ----

export interface StackerFacts {
  at: string;
  ok: boolean;
  cpus: number;
  load1: number;
  memTotalMB: number;
  memAvailableMB: number;
  vms: number;
  vmRssMB: number;
  rootUsedMB: number;
  rootAvailMB: number;
  depotUsedMB: number;
  depotAvailMB: number;
  ublkDevices: number;
  detail?: string;
}

const STACKER_PROBE = [
  `echo cpus=$(nproc)`,
  `echo load1=$(cut -d' ' -f1 /proc/loadavg)`,
  `awk '/^MemTotal:/ {print "memTotal="int($2/1024)} /^MemAvailable:/ {print "memAvailable="int($2/1024)}' /proc/meminfo`,
  `ps -eo rss,args | awk '/^ *[0-9]+ cloud-hypervisor/ {n+=1; s+=$1} END {print "vms="n+0; print "vmRss="int(s/1024)}'`,
  `df -m --output=used,avail / | tail -1 | awk '{print "rootUsed="$1; print "rootAvail="$2}'`,
  `df -m --output=used,avail /var/lib/railwayapp/depot | tail -1 | awk '{print "depotUsed="$1; print "depotAvail="$2}'`,
  `echo ublk=$(ls /dev | grep -c '^ublkb[0-9]*$')`,
].join("; ");

export function stackerFacts(): Promise<StackerFacts> {
  return new Promise(resolve => {
    const child = spawn(TAILSCALE, ["ssh", `conductor@${STACKER}`, STACKER_PROBE], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", chunk => (out += chunk));
    child.stderr.on("data", chunk => (err += chunk));
    child.on("close", code => {
      clearTimeout(timer);
      const read = (name: string) => Number(new RegExp(`^${name}=([\\d.]+)`, "m").exec(out)?.[1] ?? NaN);
      resolve({
        at: new Date().toISOString(),
        ok: code === 0 && Number.isFinite(read("memAvailable")),
        cpus: read("cpus"),
        load1: read("load1"),
        memTotalMB: read("memTotal"),
        memAvailableMB: read("memAvailable"),
        vms: read("vms"),
        vmRssMB: read("vmRss"),
        rootUsedMB: read("rootUsed"),
        rootAvailMB: read("rootAvail"),
        depotUsedMB: read("depotUsed"),
        depotAvailMB: read("depotAvail"),
        ublkDevices: read("ublk"),
        ...(code === 0 ? {} : { detail: err.trim().split("\n").slice(-1)[0] }),
      });
    });
    child.on("error", error => {
      clearTimeout(timer);
      resolve({ at: new Date().toISOString(), ok: false, cpus: NaN, load1: NaN, memTotalMB: NaN, memAvailableMB: NaN, vms: NaN, vmRssMB: NaN, rootUsedMB: NaN, rootAvailMB: NaN, depotUsedMB: NaN, depotAvailMB: NaN, ublkDevices: NaN, detail: error.message });
    });
  });
}

/** `Poisoned` / `TooLarge` lines in the stacker's journal since a moment (tracker G13: a large write burst can lose writes on an RBS volume). -1 when unreadable. */
export function rbsFaultsSince(sinceIso: string): { lines: number; sample: string[] } {
  const since = sinceIso.replace("T", " ").replace(/\..*$/, "");
  const run = spawnSync(TAILSCALE, ["ssh", `conductor@${STACKER}`, `sudo -n journalctl --since '${since} UTC' --no-pager -o cat 2>/dev/null | grep -E 'Poisoned|TooLarge' | grep -v -e ssh-session -e be-child -e journalctl | tail -5; echo count=$(sudo -n journalctl --since '${since} UTC' --no-pager -o cat 2>/dev/null | grep -E 'Poisoned|TooLarge' | grep -v -e ssh-session -e be-child -e journalctl | wc -l); echo readable=$(sudo -n journalctl -n 1 --no-pager -o cat 2>/dev/null | wc -l)`], { encoding: "utf8", timeout: 90_000 });
  const count = Number(/count=(\d+)/.exec(run.stdout ?? "")?.[1] ?? NaN);
  const readable = Number(/readable=(\d+)/.exec(run.stdout ?? "")?.[1] ?? 0) > 0;
  return { lines: run.status === 0 && readable && Number.isFinite(count) ? count : -1, sample: (run.stdout ?? "").split("\n").filter(line => /Poisoned|TooLarge/.test(line) && !/ssh-session|be-child|journalctl/.test(line)).map(line => line.slice(0, 240)) };
}

// ---- inside a sandbox ----

export const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

export function sqlCommand(sql: string): string {
  return `echo ${b64(`set time zone 'UTC';\n${sql}`)} | base64 -d | docker exec -i db psql -U postgres -d railway -X -At -F '|' -q -v ON_ERROR_STOP=1 -f -`;
}
export async function query(id: string, environmentId: string, sql: string, timeoutSec = 120): Promise<string[][]> {
  const ran = await exec(id, environmentId, sqlCommand(sql), { idempotent: true, timeoutSec });
  if (ran.exitCode !== 0) throw new Error(`psql in ${id.slice(0, 8)} exited ${ran.exitCode}: ${(ran.stderr || ran.stdout).trim().split("\n").slice(-2).join(" | ")}`);
  return ran.stdout.trim().split("\n").filter(Boolean).map(line => line.split("|"));
}

export interface PgStart {
  ok: boolean;
  /** Inside the sandbox: container start to the first answered query. */
  firstQueryMs: number;
  users: number;
  usersMd5: string;
  recovered: boolean;
  /** MemAvailable and MemTotal in the guest after the checksum query, MB. */
  guestMemAvailableMB: number;
  guestMemTotalMB: number;
  execMs: number;
  detail: string;
}

/** Starts Postgres on the mounted fork (or the stopped container a forked disk already has), waits for its first answer, and reads the users count and checksum the fixture records. Idempotent. */
export async function startPostgres(id: string, environmentId: string, usersChecksumSql: string): Promise<PgStart> {
  const command = [
    `for i in $(seq 1 300); do docker info >/dev/null 2>&1 && break; sleep 0.2; done`,
    `s=$(date +%s%N)`,
    `docker start db >/dev/null 2>&1 || docker run -d --name db --network host --env-file /root/.parallel/db.env -e PGDATA=/var/lib/postgresql/data/pgdata -v ${MOUNT}:/var/lib/postgresql/data ${PG_IMAGE} >/dev/null`,
    `n=""; for i in $(seq 1 1200); do n=$(docker exec db psql -U postgres -d railway -Atc 'select count(*) from users' 2>/dev/null) && [ -n "$n" ] && break; sleep 0.1; done`,
    `echo "first_query_ms=$(( ($(date +%s%N) - s) / 1000000 ))"`,
    `echo "checksum=$(${sqlCommand(usersChecksumSql)})"`,
    `docker logs db 2>&1 | grep -c 'automatic recovery in progress' | sed 's/^/recoveries=/'`,
    `awk '/^MemTotal:/ {print "guest_total="int($2/1024)} /^MemAvailable:/ {print "guest_available="int($2/1024)}' /proc/meminfo`,
  ].join("; ");
  const ran = await exec(id, environmentId, command, { idempotent: true, timeoutSec: 300 });
  const [users, md5] = (/checksum=(\d+)\|([0-9a-f]{32})/.exec(ran.stdout) ?? []).slice(1);
  return {
    ok: ran.exitCode === 0 && Boolean(md5),
    firstQueryMs: Number(/first_query_ms=(\d+)/.exec(ran.stdout)?.[1] ?? NaN),
    users: Number(users ?? NaN),
    usersMd5: md5 ?? "",
    recovered: Number(/recoveries=(\d+)/.exec(ran.stdout)?.[1] ?? 0) > 0,
    guestMemAvailableMB: Number(/guest_available=(\d+)/.exec(ran.stdout)?.[1] ?? NaN),
    guestMemTotalMB: Number(/guest_total=(\d+)/.exec(ran.stdout)?.[1] ?? NaN),
    execMs: ran.ms,
    detail: (ran.stdout + ran.stderr).trim().split("\n").slice(-4).join(" | "),
  };
}

/** Sends bytes to a command's stdin inside a sandbox through the Railway CLI aimed at raildev (a secret or a tarball never sits in a command line). */
export async function pipeIn(id: string, projectId: string, environmentId: string, command: string, input: string | Buffer): Promise<number> {
  const { raildevCli } = await import("../../src/raildev.ts");
  const cli = await raildevCli();
  const sent = spawnSync(cli.bin, ["sandbox", "exec", "--id", id, "--project", projectId, "--environment", environmentId, "--", command], { env: cli.env, input, timeout: 240_000 });
  return sent.status ?? 1;
}

export interface Base {
  id: string;
  requestMs: number;
  runningMs: number;
  pullMs: number;
  postgres: PgStart;
  nproc: number;
  memoryMB: number;
  volumes: Sandbox["volumes"];
  domains: Sandbox["domains"];
}

/**
 * ONE sandbox in the fixture's environment with a copy-on-write fork of production's db volume mounted, Postgres started
 * on it, and (when `source`) the app's api and web source synced in from the working tree outside.
 */
export async function createBase(options: { run: string; images: string[]; source: boolean; domains?: Array<{ prefix: string; port: number }>; size?: { cpu: number; memoryGB: number } }): Promise<Base> {
  const fx = fixture();
  const env = fx.environmentId;
  const dbVolume = fx.volumes.find(volume => volume.service === "db");
  if (!dbVolume || dbVolume.backend !== "RBS") throw new Error("the fixture record has no RBS db volume");
  const made = await createOnce({ environmentId: env, role: "base", run: options.run, resources: options.size ?? SIZE, domains: options.domains, volumes: [{ volumeInstanceId: dbVolume.volumeInstanceId, mountPath: MOUNT }] });
  const id = made.sandbox.id;
  const running = await waitRunning(id, env, 300_000, options.domains?.length ?? 0);
  const pullStarted = performance.now();
  const pulling = exec(id, env, `for i in $(seq 1 300); do docker info >/dev/null 2>&1 && break; sleep 0.2; done; ${options.images.map(image => `docker pull -q ${image}`).join(" && ")}`, { idempotent: true, timeoutSec: 500 }).then(ran => ({ ran, ms: Math.round(performance.now() - pullStarted) }));
  const machine = await exec(id, env, `nproc; free -m | awk '/^Mem:/ {print $2}'; mountpoint -q ${MOUNT} && echo mounted`, { idempotent: true });
  const [cpu, memory, mounted] = machine.stdout.trim().split("\n");
  if (mounted !== "mounted") throw new Error(`the db fork is not mounted at ${MOUNT} in the base: ${machine.stdout} ${machine.stderr}`);
  const secrets = await variables(fx.projectId, env, fx.postgres.serviceId);
  if (!secrets.PGPASSWORD) throw new Error("the fixture's db service has no PGPASSWORD variable");
  const put = await pipeIn(id, fx.projectId, env, "mkdir -p /root/.parallel /work && umask 077 && cat > /root/.parallel/db.env", `PGPASSWORD=${secrets.PGPASSWORD}\nPOSTGRES_PASSWORD=${secrets.PGPASSWORD}\n`);
  if (put !== 0) throw new Error(`could not hand the database credentials to the base over stdin (exit ${put})`);
  if (options.source) {
    const tar = spawnSync("tar", ["czf", "-", "-C", join(APP, "apps"), "--exclude", "node_modules", "--exclude", "__pycache__", "api", "web"], { env: { ...process.env, COPYFILE_DISABLE: "1" }, maxBuffer: 64 * 1024 * 1024 });
    const sent = await pipeIn(id, fx.projectId, env, "mkdir -p /work && tar xzf - -C /work", tar.stdout);
    if (sent !== 0) throw new Error(`could not sync the app's source into the base (exit ${sent})`);
  }
  const { ran: pull, ms: pullMs } = await pulling;
  if (pull.exitCode !== 0) throw new Error(`image pull failed in the base: ${(pull.stderr || pull.stdout).trim().split("\n").slice(-1)[0]}`);
  const postgres = await startPostgres(id, env, fx.postgres.checksumSql.users!);
  return { id, requestMs: made.requestMs, runningMs: made.requestMs + running.waitedMs, pullMs, postgres, nproc: Number(cpu), memoryMB: Number(memory), volumes: made.sandbox.volumes, domains: running.sandbox.domains };
}

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Runs `work` over `items`, at most `limit` at a time. */
export async function pooled<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const at = next++;
        results[at] = await work(items[at]!);
      }
    }),
  );
  return results;
}
