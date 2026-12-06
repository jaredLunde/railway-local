import { join } from "node:path";
import type { CheckResult } from "../../src/check.ts";
import type { Container } from "../../src/docker.ts";
import { evaluate } from "../../src/evaluate.ts";
import { STORAGE_KEY, planLocal } from "../../src/plan.ts";
import type { LocalPlan, PlanInputs, Slice } from "../../src/plan.ts";
import { buildCanvas } from "../../mcp/model.ts";
import type { Canvas, ForkTree, JobView, SandboxView } from "../../mcp/model.ts";

// Canvases built from the demo project with made-up containers: no Docker.
// The unit tests assert on them and the preview page draws them.

const demo = join(import.meta.dirname, "..", "..", "demo", ".railway", "railway.ts");

export function demoPlan(slice?: Slice, overrides: Partial<PlanInputs> = {}) {
  const evaluated = evaluate(demo, { environment: "local" });
  const plan = planLocal(evaluated.project, {
    root: evaluated.root,
    environment: "local",
    routerPort: 8080,
    hostPort: (_key, internal) => internal + 10000,
    secret: key => `secret-for-${key}`,
    overrides: { PAYMENTS_API_KEY: "sk_test_payments_0123456789" },
    resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }),
    maxReplicas: 2,
    instance: "t3",
    ...(slice ? { slice } : {}),
    ...overrides,
  });
  return { evaluated, plan };
}

/** One container per replica, all in the given state. */
export function containersFor(plan: LocalPlan, states: Record<string, Partial<Container> | "absent"> = {}): Container[] {
  const rows: Container[] = [];
  const row = (service: string, index: number, patch: Partial<Container> = {}): Container => ({ id: `${service}${index}`, service, name: `${plan.slug}-${service}-${index}`, state: "running", health: "", exitCode: 0, root: plan.root, ...patch });
  for (const service of plan.services) {
    const patch = states[service.name];
    if (patch === "absent") continue;
    if (service.cron) {
      rows.push(row(service.key, 1, { state: "created", ...patch }));
      continue;
    }
    for (let index = 1; index <= service.replicas; index += 1) rows.push(row(service.key, index, { health: service.healthcheck ? "healthy" : "", ...patch }));
  }
  if (plan.storage && states.uploads !== "absent") rows.push(row(STORAGE_KEY, 1, { health: "healthy", ...(states.uploads as Partial<Container> | undefined) }));
  return rows;
}

export const NOW = new Date("2026-12-04T20:15:42.000Z");

export function job(state: JobView["state"], progress: Partial<JobView["progress"]> = {}, elapsedMs = 14_000): JobView {
  return { id: "9a6e7a03", state, startedAt: new Date(NOW.getTime() - elapsedMs).toISOString(), elapsedMs, progress: { step: "build", built: [], buildFailed: [], started: [], builds: {}, predeploys: {}, starts: {}, ...progress } };
}

// A passing check whose answer is a sentence: what `rlocal check` says, word for word, about a public
// address it cannot reach from inside a sandbox. The row must stay a row (it once squeezed the test
// column to one letter per line).
const LONG_ANSWER: CheckResult = { group: "Reference", ok: true, subject: "web", what: "API_PUBLIC_URL", target: "api-production-1acbc9c5.up.railway-develop.app:443", detail: "the edge is not reachable from inside this network; the router behind it (port 8102) connected" };

// The Isolation rows of a real sandbox check on the Launchpad fixture, word for word (src/check.ts isolationResults):
// ten private addresses were tried, so the answer is a list several lines long. The row must stay a short row.
const ISOLATION: CheckResult[] = [
  { group: "Isolation", ok: true, subject: "production", what: "network guard", target: "this sandbox", detail: "on: the environment's private network is refused in the sandbox's kernel" },
  { group: "Isolation", ok: true, subject: "production", what: "10 private addresses", target: "refuse a connection from here", detail: "refused from the machine and from the slice's network: db fd12:5a1c:91e3:0:1000:55:b1c2:7a01:5432, db 10.209.14.3:5432, cache fd12:5a1c:91e3:0:1000:55:b1c2:7a02:6379, cache 10.209.14.4:6379, api fd12:5a1c:91e3:0:1000:55:b1c2:7a03:8080, api 10.209.14.5:8080, web fd12:5a1c:91e3:0:1000:55:b1c2:7a04:3000, web 10.209.14.6:3000, media fd12:5a1c:91e3:0:1000:55:b1c2:7a05:9000, media 10.209.14.7:9000" },
  { group: "Isolation", ok: true, subject: "production", what: "private names of services off in this slice", target: "do not resolve here", detail: "no such host: worker.railway.internal, unfurl.railway.internal, trending.railway.internal" },
];

export function passingChecks(plan: LocalPlan): CheckResult[] {
  const results: CheckResult[] = [];
  for (const service of plan.services) {
    const seen = new Set<string>();
    for (const reference of service.refs) {
      if (seen.has(reference.target) || plan.off.includes(reference.target)) continue;
      seen.add(reference.target);
      const variables = service.refs.filter(other => other.target === reference.target).map(other => other.variable);
      const unique = [...new Set(variables)];
      results.push({ group: "Reference", ok: true, subject: service.name, what: unique.length > 2 ? `${unique[0]} +${unique.length - 1} more` : unique.join(", "), target: plan.buckets.some(bucket => bucket.name === reference.target) ? "storage.railway.internal:9000" : `${reference.target}.railway.internal:${plan.services.find(other => other.name === reference.target)?.port ?? 80}`, detail: plan.buckets.some(bucket => bucket.name === reference.target) ? "resolved and connected" : reference.target === "cache" ? "logged in, PING answered PONG" : "logged in, select 1 returned" });
    }
    if (service.publicUrl) results.push({ group: "Route", ok: true, subject: service.name, what: `GET ${service.healthcheck?.path ?? "/"}`, target: service.publicUrl, detail: "HTTP 200 in 8ms" });
    if (service.healthcheck && !service.cron) results.push({ group: "Health", ok: true, subject: service.name, what: "ready probe", target: `${plan.slug}-${service.key}-1`, detail: `${service.replicas}/${service.replicas} healthy` });
  }
  return results;
}

export interface Scene {
  name: string;
  title: string;
  canvas: Canvas;
}

const BUILD_LOG = [
  "#9 [stage-0 5/7] RUN bun install --frozen-lockfile",
  "#9 0.412 bun install v1.2.4 (fd9a5ea6)",
  "#9 1.871 error: lockfile had changes, but lockfile is frozen",
  "#9 1.872 note: try re-running without --frozen-lockfile and commit the updated lockfile",
  "#9 ERROR: process \"/bin/sh -c bun install --frozen-lockfile\" did not complete successfully: exit code: 1",
  "------",
  " > [stage-0 5/7] RUN bun install --frozen-lockfile:",
  "ERROR: failed to solve: process \"/bin/sh -c bun install --frozen-lockfile\" did not complete successfully: exit code: 1",
];
const CRASH_LOG = ["$ bun run src/server.ts", "connecting to postgres at db.railway.internal:5432", "error: PAYMENTS_API_KEY is required", "      at loadConfig (/app/src/config.ts:14:11)", "      at /app/src/server.ts:3:16", "Bun v1.2.4 (Linux arm64)"];

export function scenes(): Scene[] {
  const sliced = demoPlan({ only: ["api"] });
  const whole = demoPlan();
  const three = demoPlan({ only: ["api"], without: ["cache"] });
  const forked = demoPlan({ only: ["api", "worker"], mounts: { db: "/mnt/forks/prod-db-2026-12-04", "worker-journal": "/mnt/forks/worker-journal" }, images: { api: "ghcr.io/acme/launchpad-api:7f3c2d1" } });
  const base = (tool: string, source: ReturnType<typeof demoPlan>, slice: Slice | undefined) => ({ tool, plan: source.plan, project: source.evaluated.project, cwd: source.plan.root, instance: "t3", ...(slice ? { slice } : {}), now: NOW });
  const failing = passingChecks(sliced.plan).map(result => (result.group === "Reference" && result.what.startsWith("REDIS_URL") ? { ...result, ok: false, detail: "Could not connect to Redis at cache.railway.internal:6379: Connection refused" } : result));
  const built = { api: { ok: true, builder: "railpack · bun", cached: false, ms: 12_100 } };
  const dataUp = { db: { ok: true, detail: "accepting connections", ms: 2_000 }, cache: { ok: true, detail: "accepting connections", ms: 2_300 }, uploads: { ok: true, detail: "bucket storage ready", ms: 2_900 } };
  const started = ["db", "cache", "uploads"];
  return [
    { name: "plan", title: "railway_plan, slice of api, first start", canvas: buildCanvas({ ...base("railway_plan", sliced, { only: ["api"] }), firstRun: true, existingVolumes: [], changes: [{ service: "api", kind: "add", fields: ["rlocal/launchpad-t3-api:latest"] }, { service: "db", kind: "add", fields: ["postgres"] }, { service: "cache", kind: "add", fields: ["redis"] }] }) },
    { name: "plan-changed", title: "railway_plan, after a change, data kept", canvas: buildCanvas({ ...base("railway_plan", sliced, { only: ["api"] }), firstRun: false, existingVolumes: ["db-data", "cache-data"], changes: [{ service: "api", kind: "change", fields: ["environment.LOG_LEVEL", "healthcheck"] }] }) },
    {
      name: "up-starting",
      title: "railway_up, just started",
      canvas: buildCanvas({ ...base("railway_up", sliced, { only: ["api"] }), containers: [], job: job("running", { step: "plan" }, 1_200) }),
    },
    {
      name: "building",
      title: "bring-up, api building, data queued",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: [], job: job("running", { step: "build" }, 9_000) }),
    },
    {
      name: "pre-deploy",
      title: "bring-up, data online, api running its pre-deploy command",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: containersFor(sliced.plan, { api: "absent" }), job: job("running", { step: "start", built: ["api"], builds: built, started, starts: dataUp }, 17_000) }),
    },
    {
      name: "status-starting",
      title: "bring-up, data online, api deploying",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: containersFor(sliced.plan, { api: { health: "starting" } }), job: job("running", { step: "start", built: ["api"], builds: built, started, starts: dataUp, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 3_100 } } }, 21_000) }),
    },
    {
      name: "status-ready",
      title: "bring-up, ready",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), existingVolumes: ["db-data", "cache-data"], containers: containersFor(sliced.plan), job: job("succeeded", { step: "ready", readyIn: "41.2s", built: ["api"], builds: built, started: [...started, "api"], starts: { ...dataUp, api: { ok: true, detail: "healthy at /health (2 replicas)", ms: 9_100 } }, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 3_100 } } }, 41_200) }),
    },
    { name: "check-pass", title: "railway_check, all passed", canvas: buildCanvas({ ...base("railway_check", sliced, { only: ["api"] }), containers: containersFor(sliced.plan), checks: passingChecks(sliced.plan) }) },
    { name: "check-fail", title: "railway_check, cache unreachable", canvas: buildCanvas({ ...base("railway_check", sliced, { only: ["api"] }), containers: containersFor(sliced.plan, { cache: { state: "exited", exitCode: 1, health: "" } }), checks: failing }) },
    { name: "whole", title: "railway_show, whole project", canvas: buildCanvas({ ...base("railway_show", whole, undefined), existingVolumes: ["db-data", "cache-data", "worker-journal"], containers: containersFor(whole.plan) }) },
    { name: "slice", title: "railway_show, a three-service slice", canvas: buildCanvas({ ...base("railway_show", three, { only: ["api"], without: ["cache"] }), existingVolumes: ["db-data"], containers: containersFor(three.plan) }) },
    { name: "fork", title: "railway_show, a mounted directory, a known fork and a prebuilt image", canvas: buildCanvas({ ...base("railway_show", forked, { only: ["api", "worker"] }), existingVolumes: [], forks: { "worker-journal": "worker-journal in production" }, containers: containersFor(forked.plan) }) },
    { name: "fork-ready", title: "bring-up ready on a mounted directory and a prebuilt image", canvas: buildCanvas({ ...base("railway_up", forked, { only: ["api", "worker"] }), existingVolumes: [], containers: containersFor(forked.plan), job: job("succeeded", { step: "ready", readyIn: "8.4s", started: ["db", "cache", "uploads", "api", "worker"] }, 8_400) }) },
    {
      name: "failed",
      title: "bring-up, build failed",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: containersFor(sliced.plan, { api: "absent" }), logs: { api: { lines: BUILD_LOG, source: "build log" } }, job: { ...job("failed", { step: "failed", buildFailed: ["api"], builds: { api: { ok: false, builder: "railpack", cached: false, ms: 31_000 } }, error: "api: build failed", failedService: "api", failedStage: "build" }, 33_000), exitCode: 1 } }),
    },
    {
      name: "crashed",
      title: "bring-up, api crashes on start",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: containersFor(sliced.plan, { api: { state: "restarting", health: "" } }), logs: { api: { lines: CRASH_LOG, source: "log of launchpad-t3-api-1" } }, job: { ...job("failed", { step: "failed", built: ["api"], builds: built, started, starts: dataUp, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 3_100 } }, error: "api: keeps crashing (restarted 3 times)", failedService: "api", failedStage: "deploy" }, 52_000), exitCode: 1 } }),
    },
    {
      name: "port-taken",
      title: "bring-up did not finish though every service is up",
      canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: containersFor(sliced.plan), job: { ...job("failed", { step: "failed", built: ["api"], builds: built, started, starts: dataUp, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 3_100 } }, error: "api: Error response from daemon: Bind for 127.0.0.1:18080 failed: port is already allocated", failedService: "api", failedStage: "deploy" }, 24_000), exitCode: 1 } }),
    },
    ...sandboxScenes(),
    { name: "stopped", title: "bring-up frame after everything was stopped", canvas: buildCanvas({ ...base("railway_status", sliced, { only: ["api"] }), containers: [] }) },
  ];
}

// ---- the sandbox target ---------------------------------------------------

const HASH = "7187d3a0d37b9e74";
const SANDBOX_ID = "8dac5221-45df-4de6-90b4-f14fe97fa076";
const PANEL = `https://railway-develop.com/project/4fbc7a6c-e6a1-42a4-aefd-22301683b78d/sandboxes/${SANDBOX_ID}/panel?environmentId=2c6a52ec-1c66-4323-8d34-544f5e9753fe&tab=preview`;

export function sandboxPlan(slice: Slice = { only: ["api"] }, hash = HASH) {
  return demoPlan(slice, { instance: undefined, routerPort: 80, publicDomains: { web: `web-${hash}.up.railway-develop.app@8101`, api: `api-${hash}.up.railway-develop.app@8102`, hello: `hello-${hash}.up.railway-develop.app@8103`, canvas: `canvas-${hash}.up.railway-develop.app@8104` } } as Partial<PlanInputs>);
}

export function sandboxFacts(state: SandboxView["state"], extra: Partial<SandboxView> = {}): SandboxView {
  const done = (id: "build" | "predeploy" | "deploy", label: string, at: number, note?: string) => {
    const reached = { creating: 0, syncing: 1, starting: 2, running: 3, gone: 3 }[state];
    return { id, label, state: reached > at ? ("done" as const) : reached === at ? ("active" as const) : ("todo" as const), ...(note ? { note } : {}) };
  };
  return {
    backend: "raildev",
    id: state === "creating" ? "" : SANDBOX_ID,
    label: "base",
    state,
    ...(state === "creating" ? {} : { region: "us-west2", size: "4 vCPU / 7.7 GB" }),
    steps: [done("build", "Create sandbox", 0, "ready in 10.2s"), done("predeploy", "Sync working tree", 1, "whole tree, 10 KB"), done("deploy", "Start slice", 2)],
    previews: state === "creating" ? [] : [{ name: "api", url: `https://api-${HASH}.up.railway-develop.app` }],
    ...(state === "creating" ? {} : { panelUrl: PANEL }),
    volumes: [],
    idleMinutes: 120,
    ...extra,
  };
}

export function forkTreeFixture(states: Array<ForkTree["forks"][number]["state"]> = ["ready", "ready"]): ForkTree {
  const hashes = ["0c41be77a2d91f03", "e58a01c3b7742d6f", "91d2f6aa03c8e5b4"];
  return {
    base: { label: "base", id: SANDBOX_ID, state: "ready", detail: "data: db forked from the environment", url: `https://api-${HASH}.up.railway-develop.app`, previews: [{ name: "api", url: `https://api-${HASH}.up.railway-develop.app` }], panelUrl: PANEL, size: "4 vCPU / 7.7 GB", differs: [] },
    forks: states.map((state, index) => ({
      label: `try-index-${index + 1}`,
      id: state === "forking" ? "" : `${["3f9c1e52", "a70b44d9", "c2e8f013"][index]}-45df-4de6-90b4-f14fe97fa076`,
      state,
      detail: state === "ready" ? "ready in 38.4s" : state === "starting" ? "starting services" : state === "forking" ? (index === states.indexOf("forking") ? "taking a copy of the disk and volumes" : "waiting its turn") : state === "failed" ? "api: healthcheck failed" : "destroyed",
      ...(state === "forking" ? {} : { url: `https://api-${hashes[index]}.up.railway-develop.app`, previews: [{ name: "api", url: `https://api-${hashes[index]}.up.railway-develop.app` }], panelUrl: PANEL.replace(SANDBOX_ID, "fork"), size: "4 vCPU / 7.7 GB" }),
      ...(state === "forking" ? { previews: [] } : {}),
      differs: state === "forking" ? [] : [index === 1 && state === "ready" ? "2 files differ from base: apps/api/src/index.ts, apps/api/src/migrate.ts" : "same code as base", "db: its own fork of base's data, diverging since the fork"],
    })) as ForkTree["forks"],
  };
}

/**
 * Twelve forks of one sandbox on production's data, as a sweep leaves them (the numbers are the API-level run's,
 * docs/ubersandbox-scope.md O2). `stage`: the fan-out under way, every candidate run, or the winner kept and the rest deleted.
 */
export function sweepTreeFixture(stage: "fanout" | "results" | "kept", untimed = false): ForkTree {
  const rows: Array<[string, "pass" | "warn" | "fail", string, string, number, number]> = [
    ["sweep-01-plain-index", "fail", "Failed", "could not create unique index \"users_handle_lower_key\": Key (lower(handle))=(hollow_birch) is duplicated", 64, 96],
    ["sweep-02-lowercase-all", "fail", "Failed", "duplicate key value violates unique constraint \"users_handle_key\": Key (handle)=(little_willow) already exists", 29, 21],
    ["sweep-03-delete-newer", "warn", "Changed data", "users 5000 → 4996, posts 200000 → 199870, follows 150000 → 149819, likes 600000 → 599168", 66, 2463],
    ["sweep-04-merge-into-older", "warn", "Changed data", "users 5000 → 4996, follows 150000 → 149993, likes 600000 → 599999", 77, 3274],
    ["sweep-05-rename-newer-suffix", "pass", "Passed", "same as the base", 93, 1377],
    ["sweep-06-rename-newer-plain-index", "pass", "Passed", "same as the base", 101, 1371],
    ["sweep-07-rename-newer-id", "pass", "Passed", "same as the base", 76, 269],
    ["sweep-08-rename-older", "warn", "Not acceptable", "the 4 original holders of a contested handle were renamed (@little_willow → @little_willow_17, …)", 26, 185],
    ["sweep-09-rename-then-constraint", "fail", "Failed", "index \"users_handle_lower_key\" contains expressions", 46, 1410],
    ["sweep-10-rename-then-citext", "pass", "Passed", "same as the base", 113, 1492],
    ["sweep-11-rename-then-generated-column", "pass", "Passed", "same as the base", 88, 1495],
    ["sweep-12-rename-one-by-one", "pass", "Passed", "same as the base", 48, 346],
  ];
  const hex = (index: number) => (0x3f9c1e52 + index * 0x1111111).toString(16).slice(0, 8);
  const shared = ["same code as base", "db: its own fork of base's data, diverging since the fork"];
  const forks = rows.map(([candidate, verdict, label, note, lock, ms], index) => {
    const state = stage === "fanout" ? (index < 5 ? "ready" : index < 9 ? "starting" : "forking") : stage === "kept" && index !== 11 ? "gone" : "ready";
    const made = state !== "forking";
    const changed = /→/.test(note) && verdict === "warn" && /users/.test(note) ? note.split(", ").map(part => /^(\S+) (\S+) → (\S+)$/.exec(part)!).map(match => ({ name: match[1]!, base: match[2]!, now: match[3]! })) : undefined;
    return {
      label: `try-${index + 1}`,
      id: made ? `${hex(index)}-45df-4de6-90b4-f14fe97fa076` : "",
      state,
      detail: state === "ready" ? `ready in ${(31 + index * 1.7).toFixed(1)}s` : state === "starting" ? (index % 2 ? "starting services" : "syncing and planning") : state === "forking" ? "queued: the platform copies one sandbox at a time" : "deleted",
      ...(made && state !== "gone" ? { url: `https://api-${hex(index)}a2d91f03.up.railway-develop.app`, panelUrl: PANEL.replace(SANDBOX_ID, "fork"), size: "1 vCPU / 1.9 GB" } : {}),
      previews: made && state !== "gone" ? [{ name: "api", url: `https://api-${hex(index)}a2d91f03.up.railway-develop.app` }] : [],
      differs: made && state !== "gone" ? shared : [],
      ...(stage === "fanout" ? {} : { result: { candidate, verdict, label, note, exitCode: verdict === "fail" ? 1 : 0, ms: ms + 900, numbers: untimed ? [{ name: "rows_rewritten", value: String(lock * 53) }] : [{ name: "lock_ms", value: String(lock) }, { name: "duration_ms", value: String(ms) }], ...(changed ? { changed } : {}), at: NOW.toISOString() } }),
      ...(stage === "kept" && index === 11 ? { kept: true } : {}),
    };
  }) as ForkTree["forks"];
  return {
    base: { label: "base", id: SANDBOX_ID, state: "ready", detail: "data: db forked from the environment", url: `https://api-${HASH}.up.railway-develop.app`, previews: [{ name: "api", url: `https://api-${HASH}.up.railway-develop.app` }], panelUrl: PANEL, size: "4 vCPU / 7.7 GB", differs: [] },
    forks,
    ...(stage === "fanout" ? {} : { sweep: { at: NOW.toISOString(), service: "api", command: "bun run migrations/pending/sweep-measure.ts {candidate}", question: "Which migration makes handles unique without losing rows?", measure: { service: "db", command: "psql -U postgres -d railway -Atc '…'", base: "users 5000\nposts 200000\nfollows 150000\nlikes 600000" }, wallMs: 17_000, sumMs: 140_400 } }),
  };
}

function sandboxScenes(): Scene[] {
  const plain = sandboxPlan();
  const onFork = sandboxPlan({ only: ["api"], mounts: { db: "/data/db" } });
  const base = (tool: string, source: ReturnType<typeof demoPlan>, slice: Slice | undefined) => ({ tool, plan: source.plan, project: source.evaluated.project, cwd: source.plan.root, ...(slice ? { slice } : {}), now: NOW });
  const progress = (step: "create" | "sync" | "up", extra: object = {}) => ({ reused: false, volumes: [], credentials: {}, inside: step === "up", step, ...extra });
  const built = { api: { ok: true, builder: "railpack · bun 1.4, node 26.13", cached: false, ms: 79_000 } };
  const dataUp = { db: { ok: true, detail: "accepting connections", ms: 32_600 }, cache: { ok: true, detail: "accepting connections", ms: 25_400 }, uploads: { ok: true, detail: "bucket storage ready", ms: 25_500 } };
  const forkVolume = [{ name: "db", mountPath: "/data/db", credentials: ["POSTGRES_PASSWORD"] }];
  return [
    { name: "sandbox-plan", title: "railway_plan target=sandbox, db on a fork of the environment's volume", canvas: buildCanvas({ ...base("railway_plan", onFork, { only: ["api"] }), firstRun: true, forks: { "db-data": "the environment's db volume" }, sandbox: sandboxFacts("creating", { state: "gone", steps: [] }) }) },
    { name: "sandbox-creating", title: "railway_up target=sandbox, the sandbox is being created", canvas: buildCanvas({ ...base("railway_up", plain, { only: ["api"] }), containers: [], job: { ...job("running", { step: "plan" }, 4_000), sandbox: progress("create") }, sandbox: sandboxFacts("creating") }) },
    { name: "sandbox-building", title: "bring-up in a sandbox, api building there", canvas: buildCanvas({ ...base("railway_status", plain, { only: ["api"] }), containers: [], job: { ...job("running", { step: "build" }, 48_000), sandbox: progress("up", { id: SANDBOX_ID }) }, sandbox: sandboxFacts("starting") }) },
    {
      name: "sandbox-ready",
      title: "bring-up in a sandbox, ready, db on forked data",
      canvas: buildCanvas({ ...base("railway_status", onFork, { only: ["api"] }), forks: { "db-data": "the environment's db volume" }, containers: containersFor(onFork.plan), job: { ...job("succeeded", { step: "ready", readyIn: "2m8s", built: ["api"], builds: built, started: ["db", "cache", "uploads", "api"], starts: { ...dataUp, api: { ok: true, detail: "healthy at /health (2 replicas)", ms: 45_100 } }, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 35_900 } } }, 128_000), sandbox: progress("up", { id: SANDBOX_ID, synced: "whole tree, 10 KB" }) }, sandbox: sandboxFacts("running", { volumes: forkVolume, synced: "2 changed, 0 removed, 1 KB" }) }),
    },
    {
      name: "sandbox-template",
      title: "bring-up in a sandbox started from a saved template: nothing rebuilt, its own fork of the saved data",
      canvas: buildCanvas({ ...base("railway_status", onFork, { only: ["api"] }), forks: { "db-data": "the db data saved in template handles-fixed" }, containers: containersFor(onFork.plan), job: { ...job("succeeded", { step: "ready", readyIn: "31.4s", built: [], builds: {}, started: ["db", "cache", "uploads", "api"], starts: { ...dataUp, api: { ok: true, detail: "healthy at /health (2 replicas)", ms: 21_300 } }, predeploys: { api: { ok: true, detail: "bun run src/migrate.ts", ms: 4_200 } } }, 52_000), sandbox: progress("up", { id: SANDBOX_ID, synced: "no changes", template: "handles-fixed" }) }, sandbox: sandboxFacts("running", { volumes: forkVolume, synced: "no changes", template: "handles-fixed" }) }),
    },
    { name: "sandbox-check", title: "railway_check in a sandbox", canvas: buildCanvas({ ...base("railway_check", onFork, { only: ["api"] }), forks: { "db-data": "the environment's db volume" }, containers: containersFor(onFork.plan), checks: [...passingChecks(onFork.plan), LONG_ANSWER, ...ISOLATION], sandbox: sandboxFacts("running", { volumes: forkVolume }) }) },
    { name: "sandbox-show", title: "railway_show in a sandbox", canvas: buildCanvas({ ...base("railway_show", onFork, { only: ["api"] }), forks: { "db-data": "the environment's db volume" }, containers: containersFor(onFork.plan), sandbox: sandboxFacts("running", { volumes: forkVolume }) }) },
    { name: "forks-forking", title: "railway_fork count=3, one up, one starting, one being taken", canvas: buildCanvas({ ...base("railway_fork", onFork, { only: ["api"] }), containers: containersFor(onFork.plan), sandbox: sandboxFacts("running", { volumes: forkVolume }), forkTree: forkTreeFixture(["ready", "starting", "forking"]) }) },
    ...(["fanout", "results", "kept"] as const).map(stage => ({ name: `sweep-${stage}`, title: `twelve forks of one sandbox: ${stage}`, canvas: buildCanvas({ ...base(stage === "fanout" ? "railway_fork" : "railway_sweep", onFork, { only: ["api"] }), containers: containersFor(onFork.plan), sandbox: sandboxFacts("running", { volumes: forkVolume }), forkTree: sweepTreeFixture(stage) }) })),
    { name: "sweep-untimed", title: "twelve candidates whose reported number is not a time: no order can be claimed", canvas: buildCanvas({ ...base("railway_sweep", onFork, { only: ["api"] }), containers: containersFor(onFork.plan), sandbox: sandboxFacts("running", { volumes: forkVolume }), forkTree: sweepTreeFixture("results", true) }) },
    { name: "forks-ready", title: "fork tree, both ready, one with different code", canvas: buildCanvas({ ...base("railway_fork", onFork, { only: ["api"] }), containers: containersFor(onFork.plan), sandbox: sandboxFacts("running", { volumes: forkVolume }), forkTree: forkTreeFixture(["ready", "ready"]) }) },
  ];
}
