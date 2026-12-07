import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { CheckResult } from "../src/check.ts";
import { render } from "../src/compose.ts";
import type { Container } from "../src/docker.ts";
import { evaluate } from "../src/evaluate.ts";
import { planLocal } from "../src/plan.ts";
import type { PlanInputs } from "../src/plan.ts";
import { describe, factsOf, overallOf, secretsOf, serialize, withChecks, withRuntime } from "../src/state-feed.ts";
import type { FeedDocument, FeedPhase } from "../src/state-feed.ts";
import { scratchDir } from "./temp.ts";

// The live state feed's document builder. Offline: no Docker, no network.

const demo = join(import.meta.dirname, "..", "demo", ".railway", "railway.ts");
const evaluated = evaluate(demo, { environment: "local" });

function demoPlan(overrides: Partial<PlanInputs> = {}) {
  return planLocal(evaluated.project, {
    root: evaluated.root,
    environment: "local",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: key => `secret-for-${key}`,
    overrides: { PAYMENTS_API_KEY: "sk_test_payments_123456" },
    resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }),
    maxReplicas: 2,
    ...overrides,
  });
}

const NOW = new Date("2026-12-04T20:00:00.000Z");

function container(service: string, overrides: Partial<Container> = {}): Container {
  return { id: `${service}-id`, service, name: `launchpad-${service}-1`, state: "running", health: "", exitCode: 0, root: evaluated.root, ...overrides };
}

function live(plan: ReturnType<typeof demoPlan>, containers: Container[], phase: FeedPhase = "up", doc?: FeedDocument) {
  return withRuntime(doc ?? describe({ plan, resources: evaluated.project.resources }), factsOf(plan), containers, phase, NOW);
}

const named = (doc: FeedDocument, name: string) => {
  const found = doc.services.find(service => service.name === name);
  assert.ok(found, `service ${name}`);
  return found;
};

const allHealthy = (plan: ReturnType<typeof demoPlan>): Container[] => [
  ...plan.services.filter(service => !service.cron).flatMap(service => Array.from({ length: service.replicas }, (_unused, index) => container(service.key, { id: `${service.key}-${index}`, health: service.healthcheck ? "healthy" : "" }))),
  container("railway-storage", { health: "healthy" }),
  container("railway-router"),
];

test("describes the whole demo: every service, bucket, reference and volume", () => {
  const doc = describe({ plan: demoPlan(), resources: evaluated.project.resources });
  assert.equal(doc.kind, "rlocal.state");
  assert.equal(doc.project, "launchpad");
  assert.deepEqual(doc.services.map(service => service.name).sort(), ["api", "cache", "db", "heartbeat", "hello", "web", "worker"]);
  assert.deepEqual(doc.buckets.map(bucket => bucket.name), ["uploads"]);
  assert.deepEqual(doc.slice, { running: 7, total: 7, off: [] });

  const api = named(doc, "api");
  assert.equal(api.kind, "service");
  assert.equal(api.source, "railpack ./apps/api");
  assert.equal(api.healthcheck, "/health");
  assert.deepEqual(api.replicas, { wanted: 2, declared: 3, running: 0, healthy: 0 });
  assert.equal(api.publicUrl, "http://api.launchpad.localhost");
  assert.deepEqual(api.dependsOn.sort(), ["cache", "db"]);
  assert.ok(api.refs.some(reference => reference.target === "db" && reference.variable === "DATABASE_URL" && reference.output === "DATABASE_URL"));
  assert.ok(api.refs.some(reference => reference.target === "uploads"), "bucket references are kept");

  const db = named(doc, "db");
  assert.equal(db.kind, "database");
  assert.equal(db.engine, "postgres");
  assert.deepEqual(db.volumes.map(volume => [volume.mountPath, volume.source]), [["/var/lib/postgresql/data", "volume"]]);
  assert.equal(named(doc, "hello").kind, "function");
  assert.equal(named(doc, "heartbeat").cron, "*/5 * * * *");
});

test("a slice: what runs is counted, what is left out is kept as off with its kind", () => {
  const plan = demoPlan({ slice: { only: ["api"] } });
  const doc = describe({ plan, resources: evaluated.project.resources, slice: { only: ["api"] }, instance: "sidecar" });
  assert.deepEqual(doc.slice, { running: 3, total: 7, off: plan.off, only: ["api"] });
  assert.equal(doc.instance, "sidecar");
  assert.deepEqual(doc.services.filter(service => service.state !== "off").map(service => service.name).sort(), ["api", "cache", "db"]);
  const web = named(doc, "web");
  assert.equal(web.state, "off");
  assert.equal(web.kind, "service");
  assert.equal(named(doc, "hello").kind, "function");
  assert.equal(named(doc, "heartbeat").cron, "*/5 * * * *");
  // The running service still names the peers it points at, so the edge to an off service can be drawn.
  assert.ok(named(doc, "api").refs.some(reference => reference.target === "web"));
  // Off services stay off whatever Docker says.
  assert.equal(named(live(plan, allHealthy(plan)), "web").state, "off");
});

test("a mounted directory is told apart from a new volume, and a filesystem of its own is a fork", () => {
  const plan = demoPlan({ slice: { only: ["api"], mounts: { db: "/data/postgres", cache: "/srv/cache" } } });
  const doc = describe({ plan, resources: evaluated.project.resources, isMountPoint: path => path === "/data/postgres" });
  assert.deepEqual(named(doc, "db").volumes, [{ name: named(doc, "db").volumes[0]!.name, mountPath: "/var/lib/postgresql/data", source: "fork", hostPath: "/data/postgres" }]);
  assert.equal(named(doc, "cache").volumes[0]!.source, "directory");
  assert.equal(named(doc, "cache").volumes[0]!.hostPath, "/srv/cache");
});

test("runtime: building, waiting, starting, healthy, running", () => {
  const plan = demoPlan();
  const building = live(plan, [], "building");
  assert.equal(named(building, "api").state, "building");
  assert.equal(named(building, "db").state, "waiting", "an image service has nothing to build");
  assert.equal(building.overall, "building");
  assert.equal(building.phase, "building");
  assert.equal(building.updatedAt, NOW.toISOString());

  const starting = live(plan, [container("db", { health: "starting" }), container("api", { state: "created" })], "starting");
  assert.equal(named(starting, "db").state, "starting");
  assert.equal(named(starting, "api").state, "starting");
  assert.equal(named(starting, "web").state, "waiting");
  assert.equal(starting.overall, "starting");
  assert.equal(starting.buckets[0]!.state, "stopped");

  const up = live(plan, allHealthy(plan));
  assert.equal(named(up, "api").state, "healthy");
  assert.deepEqual(named(up, "api").replicas, { wanted: 2, declared: 3, running: 2, healthy: 2 });
  assert.equal(named(up, "db").state, "healthy");
  assert.equal(named(up, "worker").state, "running", "no healthcheck to ask");
  assert.equal(named(up, "heartbeat").state, "scheduled");
  assert.equal(up.buckets[0]!.state, "healthy");
  assert.equal(up.overall, "ready");
});

test("runtime: unhealthy, crashed, a replica short, stopped", () => {
  const plan = demoPlan();
  const base = allHealthy(plan);
  const swap = (key: string, rows: Container[]) => [...base.filter(row => row.service !== key), ...rows];

  const unhealthy = live(plan, swap("web", [container("web", { health: "unhealthy" })]));
  assert.equal(named(unhealthy, "web").state, "unhealthy");
  assert.equal(named(unhealthy, "web").detail, "healthcheck failing");
  assert.equal(unhealthy.overall, "degraded");

  const oneBad = live(plan, swap("api", [container("api", { id: "a", health: "healthy" }), container("api", { id: "b", health: "unhealthy" })]));
  assert.equal(named(oneBad, "api").state, "unhealthy");
  assert.equal(named(oneBad, "api").detail, "1/2 healthy");

  const crashed = live(plan, swap("worker", [container("worker", { state: "exited", exitCode: 137 })]));
  assert.equal(named(crashed, "worker").state, "crashed");
  assert.equal(named(crashed, "worker").detail, "exited 137");
  assert.equal(crashed.overall, "degraded");

  const looping = live(plan, swap("worker", [container("worker", { state: "restarting" })]));
  assert.equal(named(looping, "worker").state, "crashed");
  assert.equal(named(looping, "worker").detail, "keeps restarting");

  const short = live(plan, swap("api", [container("api", { health: "healthy" })]));
  assert.equal(named(short, "api").state, "starting");
  assert.equal(named(short, "api").detail, "1/2 ready");

  // Stopped by hand: the container is gone, the rest still runs.
  const stopped = live(plan, base.filter(row => row.service !== "web"));
  assert.equal(named(stopped, "web").state, "stopped");
  assert.equal(stopped.overall, "degraded");

  const cronFailed = live(plan, [...base, container("heartbeat", { state: "exited", exitCode: 1 })]);
  assert.equal(named(cronFailed, "heartbeat").state, "crashed");
  assert.equal(named(cronFailed, "heartbeat").detail, "last run exited 1");

  const down = live(plan, [], "stopped");
  assert.equal(down.overall, "stopped");
  assert.ok(down.services.every(service => service.state === "stopped"));
});

test("a later state clears the detail of an earlier one", () => {
  const plan = demoPlan();
  const base = allHealthy(plan);
  const bad = live(plan, [...base.filter(row => row.service !== "web"), container("web", { health: "unhealthy" })]);
  const recovered = live(plan, base, "up", bad);
  assert.equal(named(recovered, "web").state, "healthy");
  assert.equal(named(recovered, "web").detail, undefined);
  assert.equal(recovered.overall, "ready");
  assert.ok(!JSON.parse(serialize(recovered, [])).services.find((service: { name: string }) => service.name === "web").detail);
});

test("a failed up is degraded even when nothing has crashed yet", () => {
  const plan = demoPlan();
  assert.equal(overallOf(live(plan, [], "failed")), "degraded");
});

test("check results are kept, counted, and tied to the resources they reached", () => {
  const plan = demoPlan();
  const results: CheckResult[] = [
    { group: "Reference", ok: true, subject: "api", what: "DATABASE_URL", target: "db.railway.internal:5432", detail: "logged in, select 1 returned" },
    { group: "Reference", ok: false, subject: "api", what: "BUCKET_NAME +3 more", target: "storage.railway.internal:9000", detail: "could not connect" },
    { group: "Reference", ok: true, subject: "api", what: "WEB_ORIGIN", target: "web.launchpad.localhost:80", detail: "resolved and connected" },
    { group: "Route", ok: true, subject: "api", what: "GET /health", target: "http://api.launchpad.localhost", detail: "HTTP 200 in 12ms" },
    { group: "Health", ok: true, subject: "api", what: "GET /health", target: "launchpad-api-1 ×2", detail: "2/2 healthy" },
  ];
  const doc = withChecks(live(plan, allHealthy(plan)), plan, results, NOW);
  assert.equal(doc.checks!.passed, 4);
  assert.equal(doc.checks!.failed, 1);
  assert.equal(doc.checks!.at, NOW.toISOString());
  assert.deepEqual(doc.checks!.results.map(result => result.to), [["db"], ["uploads"], ["web"], [], []]);
  // The runtime half is replaced on every refresh; the checks ride along.
  assert.equal(live(plan, allHealthy(plan), "up", doc).checks!.failed, 1);
});

test("the document carries no secret value", () => {
  const plan = demoPlan();
  const stored = { "db.POSTGRES_PASSWORD": "secret-for-db.POSTGRES_PASSWORD", "api.SESSION_SECRET": "secret-for-api.SESSION_SECRET" };
  const secrets = secretsOf(plan, stored);
  assert.ok(secrets.includes("sk_test_payments_123456"), "an override that rlocal masks is a secret");
  assert.ok(secrets.includes(plan.storage!.secretKey));
  const results: CheckResult[] = [
    // A probe's error line is free text and may quote the URL it was given.
    { group: "Reference", ok: false, subject: "api", what: "DATABASE_URL", target: "db.railway.internal:5432", detail: `could not connect to ${plan.services.find(service => service.name === "api")!.env.DATABASE_URL!.value}` },
  ];
  const text = serialize(withChecks(live(plan, allHealthy(plan)), plan, results, NOW), secrets);

  // Every value rlocal masks anywhere, and every stored secret, is absent.
  for (const service of plan.services) {
    for (const [name, entry] of Object.entries(service.env)) {
      if (entry.masked !== undefined) assert.ok(!text.includes(entry.value), `${service.name}.${name} leaked`);
    }
  }
  for (const value of Object.values(stored)) assert.ok(!text.includes(value), `${value} leaked`);
  assert.ok(!text.includes(plan.storage!.secretKey) && !text.includes(plan.storage!.accessKey), "bucket credentials leaked");
  assert.ok(!/secret-for-/.test(text), "a generated secret leaked");
  assert.ok(!/"env"|"value"/.test(text), "variable values are not part of the document");

  // A database's address is the masked URL rlocal prints at the end of `up`.
  const db = JSON.parse(text).services.find((service: { name: string }) => service.name === "db");
  const printed = Object.entries(plan.services.find(service => service.name === "db")!.env).find(([name]) => name.endsWith("_PUBLIC_URL"))![1];
  assert.equal(db.address, printed.masked);
  assert.match(db.address, /•••/);
});

test("the router serves the feed cross-origin and uncached, from the canvas site", () => {
  const plan = demoPlan({ publicDomains: { canvas: "canvas-abc.up.railway.app@8104" } });
  const { caddyfile } = render(plan, "/state");
  const site = caddyfile.slice(caddyfile.indexOf("http://launchpad.localhost:80, http://canvas-abc.up.railway.app:8104 {"));
  assert.ok(site.startsWith("http://launchpad.localhost:80,"), "the canvas site exists on the local and the published host");
  const block = site.slice(0, site.indexOf("\n}\n"));
  assert.match(block, /@feed path \/_rlocal\/\*/);
  assert.match(block, /header @feed Access-Control-Allow-Origin "\*"/);
  assert.match(block, /header @feed Cache-Control "no-store"/);
  assert.match(block, /respond @feedPreflight 204/);
  assert.match(block, /root \* \/etc\/caddy\/site\n/);
  assert.match(block, /\tfile_server$/);
});

test("commands record, the published file is rendered: a check survives later writes, a new up drops it", async () => {
  const { mkdtempSync, readFileSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, FULL_FEED_FILE } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const plan = demoPlan({ slice: { only: ["api"] }, instance: "sidecar" });
  const stored = { "db.POSTGRES_PASSWORD": "secret-for-db.POSTGRES_PASSWORD" };
  const source = { plan, evaluated, state: { dir, state: { secrets: stored, slice: { only: ["api"] } } }, compose: { ps: () => allHealthy(plan) } };
  const read = () => JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;

  publish(source, { phase: "up" });
  assert.equal(read().overall, "ready");
  assert.equal(read().instance, "sidecar");
  assert.deepEqual(read().slice, { running: 3, total: 7, off: plan.off, only: ["api"] });
  assert.equal(read().checks, undefined);

  publish(source, { checks: [{ group: "Reference", ok: false, subject: "api", what: "REDIS_URL", target: "cache.railway.internal:6379", detail: "could not connect" }] });
  assert.equal(read().checks!.failed, 1);
  assert.equal(read().phase, "up", "a command that sets no phase keeps the one recorded");
  // `rlocal status`, and every refresh, render from the record: the check is still there.
  publish(source, { containers: allHealthy(plan).filter(row => row.service !== "cache") });
  assert.equal(read().checks!.failed, 1);
  assert.equal(read().services.find(service => service.name === "cache")!.state, "stopped");
  // A later check replaces it.
  publish(source, { checks: [{ group: "Reference", ok: true, subject: "api", what: "REDIS_URL", target: "cache.railway.internal:6379", detail: "logged in, PING answered" }] });
  assert.deepEqual([read().checks!.passed, read().checks!.failed], [1, 0]);
  // A new `up` is a new stack to check.
  publish(source, { phase: "starting", containers: [] });
  assert.equal(read().checks, undefined);
  assert.equal(read().overall, "starting");

  const served = readFileSync(join(dir, FULL_FEED_FILE), "utf8");
  assert.ok(!served.includes("secret-for-"), "the served file holds no secret");
  assert.equal(statSync(join(dir, "feed.json")).mode & 0o077, 0, "the record beside the state is private to the user");
});

// ---- sidecar v2: build stages, mounts, changes ---------------------------------

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { buildProgress, changesInputs, changesOf, mountPointOf, servicesOfPath } from "../src/state-feed.ts";

test("a build's stage is read from the builder's log, with no total invented", () => {
  const started = "$ railpack prepare /work/apps/api --plan-out x\n$ docker buildx build --progress plain\n#0 building with \"default\" instance using docker driver\n\n#1 resolve image config for docker-image://ghcr.io/railwayapp/railpack-frontend:v0.44.0\n#1 DONE 0.6s\n";
  assert.deepEqual(buildProgress(started), { state: "building", stage: "Reading the source", step: 2 });
  const installing = `${started}\n#13 npm install\n#13 0.512 added 3 packages\n`;
  assert.deepEqual(buildProgress(installing), { state: "building", stage: "npm install", step: 3 });
  const exporting = `${installing}#13 DONE 4.1s\n\n#23 [railpack] merge $packages:mise, $build\n#23 DONE 0.1s\n\n#24 exporting to image\n#24 exporting layers done\n`;
  assert.equal(buildProgress(exporting).stage, "Exporting the image");
  assert.equal(buildProgress(exporting).state, "building");
  const built = `${exporting}#24 naming to docker.io/rlocal/launchpad-api:latest 0.0s done\n#24 DONE 0.3s\n`;
  assert.deepEqual(buildProgress(built), { state: "built", step: 5 });
  const failed = `${installing}#13 ERROR: process "npm install" did not complete successfully: exit code: 1\n------\nERROR: failed to solve: process "npm install" did not complete successfully: exit code: 1\n`;
  assert.equal(buildProgress(failed).state, "failed");
  assert.match(buildProgress(failed).error ?? "", /failed to solve/);
  assert.equal("total" in buildProgress(built), false);
});

test("while up builds, each service says where its build is; a built one waits; a failed one says so", () => {
  const plan = demoPlan();
  const doc = describe({ plan, resources: evaluated.project.resources });
  const builds = { api: { state: "building" as const, stage: "npm install", step: 13 }, web: { state: "built" as const, step: 24 }, worker: { state: "failed" as const, stage: "pip install", step: 9, error: "no matching distribution" } };
  const building = withRuntime(doc, factsOf(plan), [container("railway-router")], "building", NOW, builds);
  assert.deepEqual([named(building, "api").state, named(building, "api").detail, named(building, "api").build?.stage], ["building", "npm install", "npm install"]);
  assert.deepEqual([named(building, "web").state, named(building, "web").detail], ["waiting", "image built"]);
  assert.deepEqual([named(building, "worker").state, named(building, "worker").build?.error], ["crashed", "no matching distribution"]);
  assert.equal(named(building, "db").build, undefined);
  // once the stack is up, the build is no longer part of the picture
  const up = withRuntime(building, factsOf(plan), allHealthy(plan), "up", NOW, builds);
  assert.equal(up.services.some(service => service.build), false);
  // an up that a build broke keeps the reason on the service that broke it
  const broke = withRuntime(doc, factsOf(plan), [container("railway-router")], "failed", NOW, builds);
  assert.deepEqual([named(broke, "worker").state, named(broke, "worker").detail, named(broke, "worker").build?.state], ["crashed", "build failed", "failed"]);
  assert.equal(named(broke, "api").build, undefined);
  assert.equal(broke.overall, "degraded");
});

test("a mounted directory on a filesystem of its own carries where that filesystem is attached, and its real size", () => {
  const mountinfo = [
    "25 1 254:0 / / rw,relatime - ext4 /dev/vda rw",
    "30 25 0:22 / /proc rw - proc proc rw",
    "41 25 254:32 / /data/db rw,relatime - ext4 /dev/vdc rw",
    "42 25 254:48 / /data/my\\040cache rw - xfs /dev/vdd rw",
    "50 25 0:40 / /var/lib/docker/overlay2/x/merged rw - overlay overlay rw",
  ].join("\n");
  assert.deepEqual(mountPointOf(mountinfo, "/data/db"), { mountPoint: "/data/db", filesystem: "ext4" });
  assert.deepEqual(mountPointOf(mountinfo, "/data/db/pgdata"), { mountPoint: "/data/db", filesystem: "ext4" });
  assert.deepEqual(mountPointOf(mountinfo, "/data/my cache/x"), { mountPoint: "/data/my cache", filesystem: "xfs" });
  // the root filesystem, a sibling with a longer name and pseudo filesystems are not forks
  assert.equal(mountPointOf(mountinfo, "/data/dbx"), undefined);
  assert.equal(mountPointOf(mountinfo, "/srv/postgres"), undefined);
  assert.equal(mountPointOf(mountinfo, "/var/lib/docker/overlay2/x/merged/a"), undefined);

  const plan = demoPlan({ slice: { mounts: { db: "/data/db" } } });
  const mounted = describe({ plan, resources: evaluated.project.resources, mountOf: path => (path === "/data/db" ? { mountPoint: "/data/db", filesystem: "ext4", usedBytes: 70_582_272, sizeBytes: 5_800_000_000 } : undefined) });
  assert.deepEqual(named(mounted, "db").volumes, [{ name: named(mounted, "db").volumes[0]!.name, mountPath: "/var/lib/postgresql/data", source: "fork", hostPath: "/data/db", sandboxMountPath: "/data/db", filesystem: "ext4", usedBytes: 70_582_272, sizeBytes: 5_800_000_000 }]);
  // where the machine cannot say, nothing is claimed: no mount path, no size
  const unknown = describe({ plan, resources: evaluated.project.resources });
  assert.deepEqual(Object.keys(named(unknown, "db").volumes[0]!).sort(), ["hostPath", "mountPath", "name", "source"]);
  assert.equal(named(unknown, "db").volumes[0]!.source, "directory");
});

test("paths belong to the services built from the directory that holds them", () => {
  const services = [{ name: "api", dir: "apps/api" }, { name: "web", dir: "./apps/web/" }, { name: "hello", function: true }, { name: "db" }];
  assert.deepEqual(servicesOfPath("apps/api/src/index.ts", services), ["api"]);
  assert.deepEqual(servicesOfPath("apps/web/index.html", services), ["web"]);
  assert.deepEqual(servicesOfPath("apps/apiary/x.ts", services), []);
  assert.deepEqual(servicesOfPath(".railway/functions/hello.ts", services), ["hello"]);
  assert.deepEqual(servicesOfPath(".railway/railway.ts", services), []);
  const inputs = changesInputs({ plan: demoPlan(), evaluated });
  assert.deepEqual(inputs.services.filter(service => service.dir).map(service => service.name).sort(), ["api", "web", "worker"]);
});

test("changes: the working tree against HEAD, per service, with no secret and nothing git ignores", () => {
  const root = scratchDir("rlocal-changes-");
  const run = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
  try {
    const empty = changesOf({ root, services: [] });
    assert.equal(empty.available, false);
    assert.match(empty.reason ?? "", /not a git checkout/);
    run("init", "-q", "-b", "main");
    assert.match(changesOf({ root, services: [] }).reason ?? "", /no commit yet/);
    mkdirSync(join(root, "apps/api/src"), { recursive: true });
    mkdirSync(join(root, "apps/web"), { recursive: true });
    mkdirSync(join(root, ".railway"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "node_modules\n.railway/local.env\nignored.txt\n");
    writeFileSync(join(root, "apps/api/src/index.ts"), "export const a = 1;\nexport const key = process.env.KEY;\n");
    writeFileSync(join(root, "apps/api/src/old.ts"), "export const old = true;\nexport const kept = 1;\nexport const more = 2;\n");
    writeFileSync(join(root, "apps/web/index.html"), "<h1>Launchpad</h1>\n");
    writeFileSync(join(root, "apps/web/gone.txt"), "bye\n");
    writeFileSync(join(root, ".railway/railway.ts"), "export default {};\n");
    writeFileSync(join(root, "apps/api/.env"), "TOKEN=committed-by-mistake-0001\n");
    run("add", "-A");
    run("commit", "-qm", "Launchpad as production runs it");
    const clean = changesOf({ root, services: [] });
    assert.deepEqual([clean.available, clean.totalFiles, clean.base?.subject, clean.base?.branch], [true, 0, "Launchpad as production runs it", "main"]);

    writeFileSync(join(root, "apps/api/src/index.ts"), "export const a = 2;\nexport const key = process.env.KEY;\nexport const pay = \"sk_live_SUPERSECRETVALUE\";\n");
    run("mv", "apps/api/src/old.ts", "apps/api/src/renamed.ts");
    rmSync(join(root, "apps/web/gone.txt"));
    writeFileSync(join(root, "apps/web/new.js"), "console.log(1);\nconsole.log(2);\n");
    writeFileSync(join(root, "apps/web/logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    writeFileSync(join(root, "apps/api/.env"), "TOKEN=hunter2-do-not-ship\n");
    writeFileSync(join(root, "apps/api/.env.local"), "OTHER=also-secret-value\n");
    writeFileSync(join(root, ".railway/local.env"), "PAYMENTS_API_KEY=ignored-by-git-secret\n");
    writeFileSync(join(root, "ignored.txt"), "never listed\n");
    mkdirSync(join(root, "node_modules/x"), { recursive: true });
    writeFileSync(join(root, "node_modules/x/index.js"), "ignored\n");
    writeFileSync(join(root, ".railway/railway.ts"), "export default { changed: true };\n");
    writeFileSync(join(root, "apps/web/huge.txt"), `${"line\n".repeat(40_000)}`);

    const doc = changesOf({ root, services: [{ name: "api", dir: join(root, "apps/api") }, { name: "web", dir: "apps/web" }], configFile: join(root, ".railway/railway.ts"), secrets: ["sk_live_SUPERSECRETVALUE"], limits: { fileBytes: 64 * 1024 } });
    const text = JSON.stringify(doc);
    const byPath = Object.fromEntries(doc.files.map(file => [file.path, file]));
    assert.deepEqual(Object.keys(byPath).sort(), [".railway/railway.ts", "apps/api/.env", "apps/api/.env.local", "apps/api/src/index.ts", "apps/api/src/renamed.ts", "apps/web/gone.txt", "apps/web/huge.txt", "apps/web/logo.bin", "apps/web/new.js"]);
    // git decides what is ignored
    assert.equal(/ignored\.txt|node_modules|local\.env"/.test(text), false);
    // dotenv-style files are listed without their content, tracked or not
    assert.deepEqual([byPath["apps/api/.env"]!.withheld, byPath["apps/api/.env"]!.patch, byPath["apps/api/.env.local"]!.withheld], ["secret", undefined, "secret"]);
    assert.equal(/hunter2|also-secret-value|ignored-by-git-secret|committed-by-mistake/.test(text), false);
    // a known secret value is blanked wherever it appears
    assert.equal(text.includes("sk_live_SUPERSECRETVALUE"), false);
    assert.match(byPath["apps/api/src/index.ts"]!.patch ?? "", /\+export const pay = "•••";/);
    assert.match(byPath["apps/api/src/index.ts"]!.patch ?? "", /^diff --git a\/apps\/api\/src\/index\.ts/);
    assert.deepEqual([byPath["apps/api/src/index.ts"]!.status, byPath["apps/api/src/index.ts"]!.additions, byPath["apps/api/src/index.ts"]!.deletions, byPath["apps/api/src/index.ts"]!.services], ["modified", 2, 1, ["api"]]);
    assert.deepEqual([byPath["apps/api/src/renamed.ts"]!.status, byPath["apps/api/src/renamed.ts"]!.prevPath], ["renamed", "apps/api/src/old.ts"]);
    assert.equal(byPath["apps/web/gone.txt"]!.status, "deleted");
    assert.deepEqual([byPath["apps/web/new.js"]!.status, byPath["apps/web/new.js"]!.additions], ["added", 2]);
    assert.match(byPath["apps/web/new.js"]!.patch ?? "", /@@ -0,0 \+1,2 @@\n\+console\.log\(1\);/);
    assert.deepEqual([byPath["apps/web/logo.bin"]!.binary, byPath["apps/web/logo.bin"]!.patch], [true, undefined]);
    assert.deepEqual([byPath["apps/web/huge.txt"]!.withheld, byPath["apps/web/huge.txt"]!.patch, byPath["apps/web/huge.txt"]!.additions], ["large", undefined, 40_000]);
    assert.deepEqual(doc.services.map(service => [service.name, service.files]), [["api", 4], ["web", 4]]);
    assert.equal(doc.config, true);
    assert.deepEqual(byPath[".railway/railway.ts"]!.services, []);
    // never the directory's full path
    assert.equal(text.includes(root), false);
    assert.equal(Buffer.byteLength(text) < 200 * 1024, true);
    // a total budget: later files go without their diff rather than the document growing
    const tight = changesOf({ root, services: [], limits: { totalBytes: 300 } });
    assert.equal(tight.files.some(file => file.withheld === "budget"), true);
    assert.equal(changesOf({ root, services: [], limits: { files: 2 } }).capped, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("up's own events say where a service is: the newest run, the last word per service, no secret passed on", async () => {
  const { eventsProgress } = await import("../src/state-feed.ts");
  const line = (event: Record<string, unknown>) => JSON.stringify({ v: 1, ts: "2026-12-04T20:00:00.000Z", project: "launchpad", ...event });
  const text = [
    line({ run: "old", seq: 1, stage: "up-start" }),
    line({ run: "old", seq: 2, stage: "ready", service: "api" }),
    line({ run: "new", seq: 1, stage: "up-start", services: ["api", "web", "worker"] }),
    line({ run: "new", seq: 2, stage: "queued", service: "api" }),
    line({ run: "new", seq: 3, stage: "building", service: "api" }),
    line({ run: "new", seq: 4, stage: "building", service: "web" }),
    line({ run: "new", seq: 5, stage: "built", service: "web", image: "x" }),
    line({ run: "new", seq: 6, stage: "build-failed", service: "worker", lastLines: ["#9 pip install", "#9 ERROR: no matching distribution found for nope", "------"] }),
    line({ run: "new", seq: 7, stage: "pre-deploy-start", service: "api", command: "bun run src/migrate.ts" }),
    "not json",
    "",
  ].join("\n");
  const read = eventsProgress(text);
  assert.equal(read.run, "new");
  assert.deepEqual(read.services.web, { stage: "built", at: "2026-12-04T20:00:00.000Z", timing: { build: { startedAt: "2026-12-04T20:00:00.000Z", finishedAt: "2026-12-04T20:00:00.000Z" } } });
  assert.deepEqual({ ...read.services.worker, timing: undefined, at: undefined }, { stage: "build-failed", timing: undefined, at: undefined, error: "ERROR: no matching distribution found for nope", lines: ["#9 pip install", "#9 ERROR: no matching distribution found for nope", "------"] });
  assert.deepEqual({ stage: read.services.api!.stage, command: read.services.api!.command }, { stage: "pre-deploy-start", command: "bun run src/migrate.ts" });
  assert.equal(read.ended, undefined);
  assert.equal(eventsProgress(`${text}${line({ run: "new", seq: 8, stage: "up-end", ok: false })}\n`).ended, false);
  assert.deepEqual(eventsProgress(""), { services: {} });

  // a service whose pre-deploy command is running is more than queued
  const plan = demoPlan();
  const doc = describe({ plan, resources: evaluated.project.resources });
  const starting = withRuntime(doc, factsOf(plan), [container("db", { health: "healthy" }), container("railway-router")], "starting", NOW, {}, { api: "bun run src/migrate.ts" });
  assert.deepEqual([named(starting, "api").state, named(starting, "api").detail], ["starting", "running pre-deploy"]);
  assert.equal(named(starting, "web").state, "waiting");
});

test("rlocal's router alone is not the project running: an up that died with only the router up has failed", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, routerAlone, FULL_FEED_FILE, EVENTS_FILE } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const plan = demoPlan();
  let rows: Container[] = [container("railway-router")];
  const source = { plan, evaluated, state: { dir, state: { secrets: {} } }, compose: { ps: () => rows } };
  const read = () => JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;
  publish(source, { phase: "building", fresh: true });
  writeFileSync(join(dir, EVENTS_FILE), `${JSON.stringify({ v: 1, run: "r", seq: 1, stage: "up-start" })}\n${JSON.stringify({ v: 1, run: "r", seq: 2, stage: "build-failed", service: "api", lastLines: ["ERROR: the build is broken on purpose"] })}\n`);
  publish(source, { phase: "failed" });
  assert.deepEqual([read().phase, read().overall], ["failed", "degraded"]);
  assert.deepEqual([named(read(), "api").state, named(read(), "api").detail, named(read(), "api").build?.error], ["crashed", "build failed", "ERROR: the build is broken on purpose"]);
  const said = routerAlone(source);
  assert.match(said?.[0] ?? "", /^Nothing of launchpad is running: the last up failed \(build of api\)\.$/);
  assert.match(said?.[1] ?? "", /Only rlocal's router is up, serving that state at .*\/_rlocal\/state\.json\. rlocal up tries again; rlocal down stops the router\./);
  // a later command keeps "failed": the router does not make it "up"
  publish(source);
  assert.equal(read().phase, "failed");
  // with a service of the project running, or with nothing at all, there is nothing to say
  rows = [container("railway-router"), container("db")];
  assert.equal(routerAlone(source), undefined);
  rows = [];
  assert.equal(routerAlone(source), undefined);
});

test("a secret that equals the project's name does not blank the names a reader needs", () => {
  // Launchpad's own case: DEMO_PASSWORD=launchpad in a project called launchpad.
  const plan = demoPlan({ overrides: { PAYMENTS_API_KEY: "launchpad" } });
  const secrets = secretsOf(plan, { "api.OTHER": "worker", "db.NAME": "production", "x.y": "healthy" });
  assert.ok(secrets.includes("launchpad"), "the password is still a secret");
  const results: CheckResult[] = [
    { group: "Reference", ok: false, subject: "api", what: "DATABASE_URL", target: "db.railway.internal:5432", detail: "password authentication failed: tried launchpad" },
    { group: "Reference", ok: true, subject: "worker", what: "REDIS_URL", target: "cache.railway.internal:6379", detail: "PONG" },
  ];
  const before = withChecks(live(plan, [...allHealthy(plan).filter(row => row.service !== "web"), container("web", { health: "unhealthy" })]), plan, results, NOW);
  const withWarning: FeedDocument = { ...before, warnings: [{ subject: "api", message: "PAYMENTS_API_KEY is launchpad here" }] };
  const doc = JSON.parse(serialize(withWarning, secrets)) as FeedDocument;

  // Names, identifiers and the addresses built from them are what they were.
  assert.equal(doc.project, "launchpad");
  assert.equal(doc.slug, before.slug);
  assert.equal(doc.environment, before.environment);
  assert.equal(doc.canvasUrl, before.canvasUrl);
  assert.equal(doc.overall, before.overall);
  assert.deepEqual(doc.services.map(service => [service.name, service.key, service.state, service.publicUrl, service.privateDomain, service.source, service.dependsOn, service.refs, service.volumes]),
    before.services.map(service => [service.name, service.key, service.state, service.publicUrl, service.privateDomain, service.source, service.dependsOn, service.refs, service.volumes]));
  assert.equal(named(doc, "api").publicUrl, "http://api.launchpad.localhost");
  assert.equal(named(doc, "worker").name, "worker", "a secret equal to a service's name leaves the name");
  assert.equal(named(doc, "web").state, "unhealthy");
  assert.deepEqual(doc.checks!.results.map(result => [result.subject, result.to]), [["api", ["db"]], ["worker", ["cache"]]]);

  // Free text is still blanked, wherever the same word turns up.
  assert.equal(doc.checks!.results[0]!.detail, "password authentication failed: tried •••");
  assert.equal(doc.warnings[0]!.message, "PAYMENTS_API_KEY is ••• here");
  assert.equal(doc.warnings[0]!.subject, "api");
});

test("blanking covers every free-text position, a quoted secret, and any field added later", () => {
  const plan = demoPlan();
  const secret = 'p"a\\ss word';
  const base = live(plan, allHealthy(plan), "failed");
  const doc = {
    ...base,
    services: base.services.map(service => (service.name === "api" ? { ...service, detail: `exited: ${secret}`, build: { state: "failed" as const, stage: `echo ${secret}`, error: `bad ${secret}` }, address: `postgres://u:${secret}@host/db`, somethingNew: secret } : service)),
    checks: { at: NOW.toISOString(), passed: 0, failed: 1, results: [{ group: "Reference" as const, ok: false, subject: "api", what: `X=${secret}`, target: `u:${secret}@db:5432`, detail: secret, to: [] }] },
    warnings: [{ subject: "api", message: secret }],
    laterField: { nested: [secret] },
  } as FeedDocument;
  const text = serialize(doc, [secret]);
  assert.ok(!text.includes(secret) && !text.includes(JSON.stringify(secret).slice(1, -1)), "the secret is nowhere in the text");
  const parsed = JSON.parse(text);
  const api = parsed.services.find((service: { name: string }) => service.name === "api");
  assert.deepEqual([api.detail, api.build.stage, api.build.error, api.address, api.somethingNew], ["exited: •••", "echo •••", "bad •••", "postgres://u:•••@host/db", "•••"]);
  assert.deepEqual(parsed.checks.results[0], { group: "Reference", ok: false, subject: "api", what: "X=•••", target: "u:•••@db:5432", detail: "•••", to: [] });
  assert.equal(parsed.warnings[0].message, "•••");
  assert.deepEqual(parsed.laterField, { nested: ["•••"] });
});

test("Launchpad itself: its local.env password is the project's name, and the feed still names the project", async () => {
  const { readOverrides } = await import("../src/state.ts");
  const launchpad = evaluate(join(import.meta.dirname, "..", "launchpad", ".railway", "railway.ts"), { environment: "local" });
  // The case this test is about, made here: a local.env whose password is the project's own name. Launchpad's own
  // file says the same but is not in the repository (`**/.railway/local.env` is ignored), so a clean checkout has
  // none; the file is written in a temp directory and read by the product's own reader, never into the tree.
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const home = scratchDir("rlocal-launchpad-env-");
  mkdirSync(join(home, ".railway"), { recursive: true });
  writeFileSync(join(home, ".railway", "local.env"), `# Every seeded account signs in with this password (synthetic data only).\nDEMO_PASSWORD=${launchpad.project.name}\n`);
  const overrides = readOverrides(home);
  assert.equal(overrides.DEMO_PASSWORD, launchpad.project.name, "the case this test is about: the password equals the project's name");
  const plan = planLocal(launchpad.project, { root: launchpad.root, environment: "local", routerPort: 80, hostPort: (_key, internal) => internal, secret: key => `secret-for-${key}`, overrides, resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }), maxReplicas: 1 });
  const secrets = [...secretsOf(plan), ...Object.values(overrides)];
  assert.ok(secrets.includes("launchpad"));
  const doc = describe({ plan, resources: launchpad.project.resources });
  const parsed = JSON.parse(serialize(doc, secrets)) as FeedDocument;
  assert.equal(parsed.project, "launchpad");
  assert.equal(parsed.slug, doc.slug);
  assert.deepEqual(parsed.services.map(service => [service.name, service.publicUrl, service.privateDomain]), doc.services.map(service => [service.name, service.publicUrl, service.privateDomain]));
  assert.ok(!/•••/.test(JSON.stringify(parsed.services.map(service => [service.name, service.key, service.publicUrl]))));
});

test("a real failure's own lines reach the feed: the builder's log tail on a failed build, the container's last lines on a crash, capped and blanked", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, FULL_FEED_FILE, EVENTS_FILE, LAST_LINES } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const plan = demoPlan();
  const secret = "secret-for-api.SESSION_SECRET";
  let rows: Container[] = [container("railway-router")];
  const source = { plan, evaluated, state: { dir, state: { secrets: { "api.SESSION_SECRET": secret } } }, compose: { ps: () => rows } };
  const read = () => JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;
  const text = () => readFileSync(join(dir, FULL_FEED_FILE), "utf8");
  const event = (fields: Record<string, unknown>) => JSON.stringify({ v: 1, run: "r", ...fields });

  // A build that failed: the decisive lines, in the builder's own words.
  const buildLog = ["#11 [build 3/3] RUN bun build src/server.ts", '#11 0.412 error: Could not resolve: "./handle.ts"', "#11 0.412     at /app/src/server.ts:4:43", `#11 0.500 SESSION_SECRET=${secret}`, "ERROR: failed to build: failed to solve: exit code: 1"];
  publish(source, { phase: "building", fresh: true });
  writeFileSync(join(dir, EVENTS_FILE), `${event({ seq: 1, stage: "up-start" })}\n${event({ seq: 2, stage: "build-failed", service: "api", lastLines: buildLog })}\n`);
  publish(source, { phase: "failed" });
  const api = named(read(), "api");
  assert.equal(api.build?.state, "failed");
  assert.deepEqual(api.build?.lastLines, buildLog.map(line => line.replace(secret, "•••")));
  assert.ok(api.build!.lastLines!.some(line => line.includes('Could not resolve: "./handle.ts"')));
  assert.equal(api.lastLines, undefined, "a build failure is the build's, not the container's");
  assert.ok(!text().includes(secret), "a secret in the builder's log is blanked");

  // A crash on start: what the container printed before it exited.
  const crashLog = ["Launchpad api starting", `using session secret ${secret}`, "error: HANDLE_SALT is not set; refusing to start"];
  publish(source, { phase: "starting", fresh: true });
  writeFileSync(join(dir, EVENTS_FILE), `${event({ seq: 1, stage: "up-start" })}\n${event({ seq: 2, stage: "built", service: "api" })}\n${event({ seq: 3, stage: "crashed", service: "api", reason: "exited 1", exitCode: 1, lastLines: crashLog })}\n${event({ seq: 4, stage: "ready", service: "web", lastLines: ["not a failure"] })}\n`);
  rows = [container("railway-router"), container("db", { health: "healthy" }), container("web", { health: "healthy" }), container("api", { state: "exited", exitCode: 1 })];
  publish(source, { phase: "failed" });
  const crashed = named(read(), "api");
  assert.deepEqual([crashed.state, crashed.detail], ["crashed", "exited 1"]);
  assert.deepEqual(crashed.lastLines, ["Launchpad api starting", "using session secret •••", "error: HANDLE_SALT is not set; refusing to start"]);
  assert.equal(crashed.build, undefined);
  assert.equal(named(read(), "web").lastLines, undefined, "only a failure carries lines");
  assert.ok(!text().includes(secret));

  // Capped: the last 60 lines, 400 characters each.
  const long = Array.from({ length: 90 }, (_unused, index) => `${index} ${"x".repeat(index === 89 ? 900 : 5)}`);
  writeFileSync(join(dir, EVENTS_FILE), `${event({ seq: 1, stage: "up-start" })}\n${event({ seq: 2, stage: "crashed", service: "api", reason: "exited 1", lastLines: long })}\n`);
  publish(source, { phase: "failed" });
  const capped = named(read(), "api").lastLines!;
  assert.equal(capped.length, LAST_LINES.count);
  assert.equal(capped[0], long[30]);
  assert.equal(capped.at(-1)!.length, LAST_LINES.chars);

  // Once it runs again the lines are gone.
  rows = rows.map(row => (row.service === "api" ? container("api", { health: "healthy" }) : row));
  publish(source, { phase: "up" });
  assert.equal(named(read(), "api").lastLines, undefined);
});

// ---- sidecar v4: the step that failed, per-service times, front pages, templates, a feed that stays current ----

test("a failed build names the step that failed, not the last one the builder started", () => {
  // Railpack runs steps side by side: the copy of mise's state started after `bun build` and was cancelled when it broke.
  const log = [
    "$ railpack prepare /work/launchpad/apps/api --plan-out x",
    "$ docker buildx build --progress plain -f plan.json /work/launchpad/apps/api",
    "#12 [railpack] bun install --frozen-lockfile",
    "#12 DONE 1.4s",
    "#13 [railpack] bun build src/server.ts --outdir dist --target bun",
    "#14 [railpack] copy /root/.local/state/mise",
    '#13 0.421 error: Could not resolve: "./handle.ts"',
    '#13 ERROR: process "/bin/sh -c bun build src/server.ts --outdir dist --target bun" did not complete successfully: exit code: 1',
    "#14 CANCELED",
    "------",
    " > [railpack] bun build src/server.ts --outdir dist --target bun:",
    '0.421 error: Could not resolve: "./handle.ts"',
    "------",
    'ERROR: failed to solve: process "/bin/sh -c bun build src/server.ts --outdir dist --target bun" did not complete successfully: exit code: 1',
  ].join("\n");
  const failed = buildProgress(log);
  assert.equal(failed.state, "failed");
  assert.equal(failed.stage, "bun build src/server.ts --outdir dist --target bun");
  // While it was still going, the stage was the last step started, as before.
  assert.equal(buildProgress(log.split("\n").slice(0, 6).join("\n")).stage, "copy /root/.local/state/mise");
  // A builder that never numbers the failing step still quotes it under the rule.
  const unnumbered = log.split("\n").filter(line => !line.startsWith("#13 ERROR")).join("\n");
  assert.equal(buildProgress(unnumbered).stage, "bun build src/server.ts --outdir dist --target bun");
  // A second run of the builder (the first one went away) starts the reading over.
  const again = `${log}\n\nThe builder stopped answering. Building once more.\n\n$ docker buildx build --progress plain\n#3 [railpack] npm ci\n`;
  assert.deepEqual(buildProgress(again), { state: "building", stage: "npm ci", step: 1 });
});

test("each service carries when its build and its deploy began and ended; a service an up left alone keeps its times", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, eventsProgress, FULL_FEED_FILE, EVENTS_FILE } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const plan = demoPlan();
  let rows: Container[] = [container("railway-router")];
  const source = { plan, evaluated, state: { dir, state: { secrets: {} } }, compose: { ps: () => rows } };
  const read = () => JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;
  const at = (seconds: number) => new Date(Date.parse("2026-12-04T20:00:00.000Z") + seconds * 1000).toISOString();
  const event = (seconds: number, fields: Record<string, unknown>) => JSON.stringify({ v: 1, run: "r1", ts: at(seconds), ...fields });

  publish(source, { phase: "building", fresh: true });
  const first = [
    event(0, { stage: "up-start" }),
    event(1, { stage: "building", service: "api" }),
    event(1, { stage: "building", service: "web" }),
    event(40, { stage: "built", service: "web" }),
  ];
  writeFileSync(join(dir, EVENTS_FILE), `${first.join("\n")}\n`);
  publish(source, { phase: "building" });
  assert.deepEqual(named(read(), "api").timing, { build: { startedAt: at(1) } }, "a build under way has a start and no end");
  assert.deepEqual(named(read(), "web").timing, { build: { startedAt: at(1), finishedAt: at(40) } });
  assert.equal(named(read(), "db").timing, undefined, "nothing is said of a service nothing was done to yet");

  const rest = [
    event(72, { stage: "built", service: "api" }),
    event(73, { stage: "pre-deploy-start", service: "api", command: "bun run src/migrate.ts" }),
    event(73, { stage: "starting", service: "db" }),
    event(80, { stage: "pre-deploy-end", service: "api", exitCode: 0 }),
    event(81, { stage: "starting", service: "api" }),
    event(81, { stage: "starting", service: "web" }),
    event(84, { stage: "healthy", service: "api" }),
    event(84, { stage: "ready", service: "api" }),
    event(86, { stage: "ready", service: "db" }),
    event(90, { stage: "crashed", service: "web", reason: "exited 1" }),
    event(91, { stage: "up-end", ok: false }),
  ];
  writeFileSync(join(dir, EVENTS_FILE), `${[...first, ...rest].join("\n")}\n`);
  rows = [container("railway-router"), container("db", { health: "healthy" }), container("api", { health: "healthy" }), container("web", { state: "exited", exitCode: 1 })];
  publish(source, { phase: "failed" });
  assert.deepEqual(named(read(), "api").timing, { build: { startedAt: at(1), finishedAt: at(72) }, deploy: { startedAt: at(73), finishedAt: at(84) } }, "a deploy counts from its pre-deploy command to ready");
  assert.deepEqual(named(read(), "db").timing, { deploy: { startedAt: at(73), finishedAt: at(86) } });
  assert.deepEqual(named(read(), "web").timing?.deploy, { startedAt: at(81), finishedAt: at(90) }, "a crash ends the deploy");

  // The next up rebuilds web only; api's build is skipped and its container is left as it is.
  const second = (seconds: number, fields: Record<string, unknown>) => JSON.stringify({ v: 1, run: "r2", ts: at(seconds), ...fields });
  publish(source, { phase: "building", fresh: true });
  writeFileSync(join(dir, EVENTS_FILE), `${[
    second(600, { stage: "up-start" }),
    second(600, { stage: "built", service: "api", skipped: true, cached: true }),
    second(601, { stage: "building", service: "web" }),
    second(630, { stage: "built", service: "web" }),
    second(631, { stage: "starting", service: "api", unchanged: true }),
    second(631, { stage: "ready", service: "api", unchanged: true }),
    second(631, { stage: "starting", service: "web" }),
  ].join("\n")}\n`);
  rows = rows.map(row => (row.service === "web" ? container("web", { health: "starting" }) : row));
  publish(source, { phase: "starting" });
  assert.deepEqual(named(read(), "api").timing, { build: { startedAt: at(1), finishedAt: at(72) }, deploy: { startedAt: at(73), finishedAt: at(84) } }, "left alone: the times of the up that built and started it");
  assert.deepEqual(named(read(), "web").timing, { build: { startedAt: at(601), finishedAt: at(630) }, deploy: { startedAt: at(631) } }, "rebuilt: this up's times, the deploy still going");

  // An up that ends while something was still going ends it.
  const ended = eventsProgress(`${second(0, { stage: "up-start" })}\n${second(1, { stage: "building", service: "api" })}\n${second(9, { stage: "up-end", ok: false })}\n`);
  assert.deepEqual(ended.services.api!.timing, { build: { startedAt: at(1), finishedAt: at(9) } });
});

test("whether another site may frame a page is read from its headers as a browser reads them", async () => {
  const { frameFacts } = await import("../src/state-feed.ts");
  assert.deepEqual(frameFacts({}), { frameable: true });
  // Launchpad's own header.
  assert.deepEqual(frameFacts({ csp: ["default-src 'self'; img-src 'self' data:; frame-ancestors 'none'"] }), { frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] });
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors 'self'"] }), { frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'self'"] });
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors"] }), { frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] }, "an empty list is 'none'");
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors *"] }), { frameable: true });
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors https:"] }), { frameable: true });
  // Named sites: not for any other site, and the list is passed on for the reader to match itself against.
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors 'self' https://*.railway.com"] }), { frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'self'", "https://*.railway.com"] });
  // Every policy must allow it; frame-ancestors wins over X-Frame-Options.
  assert.equal(frameFacts({ csp: ["frame-ancestors *", "frame-ancestors 'none'"] }).frameable, false);
  assert.equal(frameFacts({ csp: ["frame-ancestors *, frame-ancestors 'none'"] }).frameable, false, "two policies folded into one header");
  assert.deepEqual(frameFacts({ csp: ["frame-ancestors *"], xFrameOptions: "DENY" }), { frameable: true });
  assert.deepEqual(frameFacts({ csp: ["default-src 'self'"], xFrameOptions: "deny" }), { frameable: false, frameBlockedBy: "x-frame-options", xFrameOptions: "DENY" });
  assert.deepEqual(frameFacts({ xFrameOptions: "SAMEORIGIN" }), { frameable: false, frameBlockedBy: "x-frame-options", xFrameOptions: "SAMEORIGIN" });
  assert.deepEqual(frameFacts({ xFrameOptions: "ALLOW-FROM https://example.com" }), { frameable: true }, "browsers ignore ALLOW-FROM");
});

test("a public service's front page is asked through the router: status, time, and whether it may be framed", async () => {
  const { createServer } = await import("node:http");
  const { askFrontPage } = await import("../src/state-feed.ts");
  const hosts: string[] = [];
  const server = createServer((request, response) => {
    hosts.push(request.headers.host ?? "");
    const host = request.headers.host;
    if (host === "web.test" && request.url === "/") return void response.writeHead(302, { location: "/login" }).end();
    if (host === "web.test" && request.url === "/login") return void response.writeHead(200, { "content-security-policy": "default-src 'self'; frame-ancestors 'none'" }).end("<html>");
    if (host === "api.test") return void response.writeHead(404, { "content-type": "application/json" }).end("{}");
    if (host === "away.test") return void response.writeHead(302, { location: "https://elsewhere.example/" }).end();
    if (host === "starting.test") return void response.writeHead(502, { "x-frame-options": "DENY" }).end();
    if (host === "slow.test") return; // never answers
    response.writeHead(200, { "x-frame-options": "SAMEORIGIN" }).end("ok");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const web = await askFrontPage({ host: "web.test", port });
    assert.deepEqual({ ...web, at: undefined, ms: undefined }, { state: "answered", status: 200, at: undefined, ms: undefined, frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] }, "a front page that redirects on its own host is judged by where it lands");
    assert.ok(typeof web.ms === "number" && web.ms >= 0 && !Number.isNaN(Date.parse(web.at ?? "")));
    assert.deepEqual(hosts.slice(0, 2), ["web.test", "web.test"], "asked by the service's host name, as the router routes");
    const api = await askFrontPage({ host: "api.test", port });
    assert.deepEqual([api.state, api.status, api.frameable], ["answered", 404, true], "an API that answers 404 at / is alive, and nothing forbids a frame");
    const away = await askFrontPage({ host: "away.test", port });
    assert.deepEqual([away.state, away.status], ["answered", 302], "a redirect to another site is not followed");
    const framed = await askFrontPage({ host: "other.test", port });
    assert.deepEqual([framed.frameable, framed.frameBlockedBy, framed.xFrameOptions], [false, "x-frame-options", "SAMEORIGIN"]);
    const starting = await askFrontPage({ host: "starting.test", port });
    assert.deepEqual([starting.state, starting.status, "frameable" in starting, "frameBlockedBy" in starting], ["answered", 502, false, false], "a 5xx stands in for the app: nothing is said about framing it");
    const slow = await askFrontPage({ host: "slow.test", port }, { timeoutMs: 600 });
    assert.deepEqual([slow.state, slow.status, slow.error], ["unreachable", undefined, "no answer in 1s"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  const nobody = await askFrontPage({ host: "web.test", port }, { timeoutMs: 1000 });
  assert.deepEqual([nobody.state, nobody.error], ["unreachable", "connection refused"]);
  // An app that stops answering keeps what its own page last said about frames.
  const { rememberFrame } = await import("../src/state-feed.ts");
  const was = { state: "answered" as const, at: "2026-12-04T20:00:00.000Z", status: 200, ms: 40, frameable: false, frameBlockedBy: "content-security-policy" as const, frameAncestors: ["'none'"] };
  assert.deepEqual(rememberFrame(nobody, was), { ...nobody, frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] });
  assert.deepEqual(rememberFrame(nobody, undefined), nobody, "never heard from: nothing to remember");
  const now = { state: "answered" as const, at: "2026-12-04T20:01:00.000Z", status: 200, ms: 12, frameable: true };
  assert.deepEqual(rememberFrame(now, was), now, "a real answer replaces what was remembered");
});

test("the feed passes on what the front page answered only for a public service that runs, and says so while it has not been asked", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, FULL_FEED_FILE } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const plan = demoPlan();
  let rows = allHealthy(plan);
  const source = { plan, evaluated, state: { dir, state: { secrets: {} } }, compose: { ps: () => rows } };
  const read = () => JSON.parse(readFileSync(join(dir, FULL_FEED_FILE), "utf8")) as FeedDocument;
  const publics = plan.services.filter(service => service.publicUrl).map(service => service.name);
  assert.ok(publics.includes("web"));

  // Nobody is asking (no refresher): the feed says nothing, and a reader knows no better than to try a frame.
  publish(source, { phase: "up" });
  assert.equal(read().services.some(service => service.http), false);

  // A refresher is alive and has not asked yet: pending, so a reader waits a moment instead of framing blind.
  writeFileSync(join(dir, "feed.pid"), `${process.pid}\n`);
  publish(source, { phase: "up" });
  assert.deepEqual(named(read(), "web").http, { state: "pending" });
  assert.equal(named(read(), "db").http, undefined, "only a service with a public address has a front page");

  // It asked: the answer rides on the service.
  const web = plan.services.find(service => service.name === "web")!;
  const heard = { state: "answered", at: new Date().toISOString(), status: 200, ms: 41, frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ["'none'"] };
  writeFileSync(join(dir, "probes.json"), JSON.stringify({ [web.key]: heard }));
  publish(source, { phase: "up" });
  assert.deepEqual(named(read(), "web").http, heard);

  // An old answer is not passed on as if it were news.
  writeFileSync(join(dir, "probes.json"), JSON.stringify({ [web.key]: { ...heard, at: new Date(Date.now() - 5 * 60_000).toISOString() } }));
  publish(source, { phase: "up" });
  assert.deepEqual(named(read(), "web").http, { state: "pending" });

  // A service that is not running has no front page to speak of.
  writeFileSync(join(dir, "probes.json"), JSON.stringify({ [web.key]: heard }));
  rows = rows.filter(row => row.service !== web.key);
  publish(source, { phase: "up" });
  assert.equal(named(read(), "web").http, undefined);
});

test("a machine started from a template says so: its name, when it was saved, and what each volume began as", async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, templateOf, FULL_FEED_FILE, ORIGIN_FILE } = await import("../src/state-feed.ts");
  const dir = scratchDir("rlocal-feed-");
  const origin = { kind: "rlocal.origin", template: { name: "unique-handles-fixed", savedAt: "2026-12-05T04:31:10.000Z", from: "3d434f00-aaaa-4bbb-8ccc-000000000001", volumes: { db: { mountPath: "/data/db", source: "vol-inst-production-db", service: "db", credentials: ["POSTGRES_PASSWORD"] }, cache: { mountPath: "/data/cache" } } } };
  // Beside the project's directory, where `rlocal sandbox up --from-template` writes it.
  writeFileSync(join(dir, ORIGIN_FILE), JSON.stringify(origin));
  const expected = { name: "unique-handles-fixed", savedAt: "2026-12-05T04:31:10.000Z", from: "3d434f00-aaaa-4bbb-8ccc-000000000001", volumes: [{ service: "db", mountPath: "/data/db", sourceVolumeInstanceId: "vol-inst-production-db" }, { service: "cache", mountPath: "/data/cache" }] };
  assert.deepEqual(templateOf(join(dir, "launchpad")), expected);
  assert.equal(templateOf(join(dir, "nested", "launchpad")), undefined, "no file, no template");
  assert.equal(templateOf("/x/launchpad", () => JSON.stringify({ kind: "something.else", template: { name: "x" } })), undefined);
  assert.equal(templateOf("/x/launchpad", () => "not json"), undefined);
  assert.deepEqual(templateOf("/x/launchpad", () => JSON.stringify({ kind: "rlocal.origin", template: { name: "bare" } })), { name: "bare", volumes: [] }, "a template rlocal did not save: its name alone");

  const plan = demoPlan();
  const state = scratchDir("rlocal-feed-");
  const source = { plan, evaluated, state: { dir: state, state: { secrets: { "db.POSTGRES_PASSWORD": "unique-handles" } } }, compose: { ps: () => allHealthy(plan) } };
  process.env.RLOCAL_ORIGIN_FILE = join(dir, ORIGIN_FILE);
  try {
    publish(source, { phase: "up" });
  } finally {
    delete process.env.RLOCAL_ORIGIN_FILE;
  }
  const served = JSON.parse(readFileSync(join(state, FULL_FEED_FILE), "utf8")) as FeedDocument;
  assert.deepEqual(served.template, expected, "the template's name is a name: a secret that resembles it does not blank it");
  publish(source, { phase: "up" });
  assert.equal((JSON.parse(readFileSync(join(state, FULL_FEED_FILE), "utf8")) as FeedDocument).template, undefined, "a machine with no such file was not started from one");
});

test("the feed is kept current for as long as the router serves it: a settled failure is not a machine gone quiet", async () => {
  const { refresherIsDone } = await import("../src/state-feed.ts");
  assert.equal(refresherIsDone(0, true), false);
  assert.equal(refresherIsDone(5, true), false, "nothing of the project runs, but the router still serves the document: keep writing");
  assert.equal(refresherIsDone(1, false), false, "one empty look may be a restart");
  assert.equal(refresherIsDone(2, false), true, "the stack and the router are gone: the last write was the last");
});

test("the apply's own word settles what Docker's lags on, and only for a moment: healthy the instant its probe passed, crashed the instant it exited", async () => {
  const { crashStages, CRASH_FRESH_MS, SAID_FRESH_MS } = await import("../src/state-feed.ts");
  const plan = demoPlan();
  const doc = describe({ plan, resources: evaluated.project.resources });
  const facts = factsOf(plan);
  const wanted = named(doc, "api").replicas.wanted;
  const rows = (health: string) => [container("db", { health: "healthy" }), ...Array.from({ length: wanted }, (_, index) => container("api", { health, id: `api-${index}` })), container("railway-router")];
  const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
  const state = (health: string, stages: Record<string, { stage: string; at: string }>, phase: FeedPhase = "up") => named(withRuntime(doc, facts, rows(health), phase, NOW, {}, {}, {}, { stages }), "api").state;

  // Docker has not probed the new container yet; `up` asked its healthcheck itself and it passed.
  assert.equal(state("starting", {}), "starting");
  assert.equal(state("starting", { api: { stage: "ready", at: at(200) } }), "healthy");
  // ...but that word is about that moment: later, only Docker's counts (a container that restarted is starting again).
  assert.equal(state("starting", { api: { stage: "ready", at: at(SAID_FRESH_MS + 1000) } }), "starting");
  // It never overrules Docker saying the opposite.
  assert.equal(state("unhealthy", { api: { stage: "ready", at: at(200) } }), "unhealthy");

  // A container that exited non-zero and was restarted is running again, "starting" to Docker: it crashed.
  const crashed = named(withRuntime(doc, facts, rows("starting"), "starting", NOW, {}, {}, { api: ["Error: boom"] }, { stages: { api: { stage: "crashed", at: at(1000) } } }), "api");
  assert.deepEqual([crashed.state, crashed.detail, crashed.lastLines], ["crashed", "crashed on start; restarting", ["Error: boom"]]);
  assert.equal(state("starting", { api: { stage: "crashed", at: at(CRASH_FRESH_MS + 1000) } }), "starting");
  // Healthy by Docker's own word ends it.
  assert.equal(state("healthy", { api: { stage: "crashed", at: at(1000) } }), "healthy");

  // What the refresher keeps from Docker's events: a non-zero exit is a crash until the service is healthy or replaced.
  const t = NOW.getTime();
  let seen = crashStages({}, [{ action: "die", service: "api", exitCode: 1, at: t }, { action: "die", service: "web", exitCode: 0, at: t }, { action: "start", service: "api", at: t + 100 }]);
  assert.deepEqual(seen, { api: { stage: "crashed", at: NOW.toISOString() } });
  seen = crashStages(seen, [{ action: "health_status: healthy", service: "api", at: t + 900 }]);
  assert.deepEqual(seen, {});
});

test("nothing but status is public: no log line, build output, check detail, variable name, file path, diff or secret in any document the site serves", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { publish, publishChanges, publicChanges, publicFeed, feedToken, FEED_FILE, FULL_FEED_FILE, CHANGES_FILE, FULL_CHANGES_FILE, EVENTS_FILE } = await import("../src/state-feed.ts");
  const { caddyfile, render: renderStack, FEED_TOKEN_FILE, FULL_FEED_DIR, FULL_FEED_PREFIX } = await import("../src/compose.ts");
  const { spawnSync } = await import("node:child_process");
  const root = scratchDir("rlocal-public-");
  const dir = join(root, ".railway", "local");
  mkdirSync(dir, { recursive: true });
  const plan = demoPlan();
  const secret = "sk_live_51NotARealKeyButShapedLikeOne";
  const logLine = "TypeError: cannot read properties of undefined (reading 'handle') at /app/src/server.ts:41:7";
  const buildLine = '#11 0.412 error: Could not resolve: "./handle.ts"';
  const source = { plan: { ...plan, root }, evaluated: { ...evaluated, root }, state: { dir, state: { secrets: { "api.SESSION_SECRET": secret } } }, compose: { ps: () => [container("railway-router"), container("db", { health: "healthy" }), container("api", { state: "exited", exitCode: 1 })] } };
  const event = (fields: Record<string, unknown>) => JSON.stringify({ v: 1, run: "r", ts: new Date().toISOString(), ...fields });

  // A working tree with an edit, so there is a diff to leak.
  const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  mkdirSync(join(root, "apps", "api", "src"), { recursive: true });
  writeFileSync(join(root, "apps", "api", "src", "server.ts"), "export const answer = 41;\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(root, "apps", "api", "src", "server.ts"), "export const answer = 42; // the very line of source\n");

  // A failed build, a crashed service, a check with error text: everything sensitive the feed ever carries.
  publish(source, { phase: "starting", fresh: true });
  writeFileSync(join(dir, EVENTS_FILE), `${event({ seq: 1, stage: "up-start" })}\n${event({ seq: 2, stage: "build-failed", service: "web", lastLines: [buildLine, `KEY=${secret}`] })}\n${event({ seq: 3, stage: "crashed", service: "api", reason: "exited 1", exitCode: 1, lastLines: [logLine, `token ${secret}`] })}\n`);
  const checks: CheckResult[] = [{ group: "Reference", ok: false, subject: "api", what: "DATABASE_URL", target: "db.railway.internal:5432", detail: `psql: FATAL: password authentication failed for user "postgres" (${secret})` }];
  publish(source, { phase: "failed", checks });
  publishChanges(source as never);
  publish(source, { phase: "failed" });

  // The full documents hold it all (that is what they are for), outside the site, readable by the owner only.
  const full = readFileSync(join(dir, FULL_FEED_FILE), "utf8");
  assert.ok(full.includes(logLine) && full.includes("password authentication failed") && full.includes("DATABASE_URL"));
  const fullChanges = readFileSync(join(dir, FULL_CHANGES_FILE), "utf8");
  assert.ok(fullChanges.includes("the very line of source"), "the diff is in the full changes document");
  assert.ok(!FULL_FEED_FILE.startsWith("router/site/") && !FULL_CHANGES_FILE.startsWith("router/site/"));
  assert.equal(statSync(join(dir, FULL_FEED_FILE)).mode & 0o077, 0);
  assert.equal(statSync(join(dir, FULL_CHANGES_FILE)).mode & 0o077, 0);

  // Every file in the site, whatever it is called: none of it.
  const site = join(dir, "router", "site");
  const served: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else served.push(path);
    }
  };
  walk(site);
  assert.ok(served.some(path => path.endsWith(FEED_FILE.replace("router/site/", ""))) && served.some(path => path.endsWith(CHANGES_FILE.replace("router/site/", ""))));
  for (const path of served) {
    const text = readFileSync(path, "utf8");
    for (const [what, needle] of [["a log line", "cannot read properties"], ["a log line's file", "server.ts:41"], ["build output", "Could not resolve"], ["a check's error", "password authentication failed"], ["a variable name", "DATABASE_URL"], ["a secret", secret], ["a diff", "the very line of source"], ["a diff header", "diff --git"], ["a hunk", "@@ -"], ["a changed file's path", "apps/api/src/server.ts"]] as const) {
      assert.ok(!text.includes(needle), `${path} serves ${what}: ${text.slice(Math.max(0, text.indexOf(needle) - 160), text.indexOf(needle) + 60)}`);
    }
    // Nothing shaped like a credential, whatever its value.
    assert.doesNotMatch(text, /sk_(live|test)_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?:\/\/[^\s"]*:[^\s"@]+@|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, `${path} serves something shaped like a secret`);
  }

  // What stays public is the status a panel draws: states, counts, the fixed words rlocal chooses itself.
  const open = JSON.parse(readFileSync(join(dir, FEED_FILE), "utf8")) as FeedDocument & { redacted?: boolean };
  assert.equal(open.redacted, true);
  assert.deepEqual([named(open, "api").state, named(open, "api").detail, named(open, "api").lastLines], ["crashed", "exited 1", undefined]);
  assert.deepEqual(named(open, "web").build, { state: "failed" });
  assert.deepEqual([open.checks?.failed, open.checks?.results[0]?.subject, open.checks?.results[0]?.detail], [1, "api", ""]);
  assert.ok(named(open, "api").refs.length > 0 && named(open, "api").refs.every(reference => reference.variable === "" && reference.target), "the graph's edges stay; the variables' names do not");
  const openChanges = JSON.parse(readFileSync(join(dir, CHANGES_FILE), "utf8"));
  assert.deepEqual([openChanges.redacted, openChanges.files, openChanges.totalFiles >= 1, openChanges.additions >= 1], [true, [], true, true]);
  assert.equal(open.changes?.files, openChanges.totalFiles);

  // The projections never pass through a field they were not written for: a detail in free text is dropped.
  const building = publicFeed({ ...open, services: [{ ...named(open, "web"), state: "building", detail: "RUN npm run build -- --token=abc", build: { state: "building", stage: "RUN npm run build", step: "#12 npm run build" } }] });
  assert.deepEqual([building.services[0]!.detail, building.services[0]!.build], [undefined, { state: "building" }]);
  assert.deepEqual(publicChanges(JSON.parse(fullChanges)).files, []);

  // A document an older rlocal left in the site, diffs and all, is moved out the next time anything is published.
  writeFileSync(join(dir, CHANGES_FILE), fullChanges);
  publish(source, { phase: "failed" });
  assert.ok(!readFileSync(join(dir, CHANGES_FILE), "utf8").includes("the very line of source"));

  // The router: the full documents only to a request that carries the token, and a refusal for everyone else.
  const token = feedToken(dir)!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(feedToken(dir), token, "one token per stack");
  assert.equal(statSync(join(dir, FEED_TOKEN_FILE)).mode & 0o077, 0);
  assert.ok(existsSync(join(dir, FULL_FEED_DIR)));
  const caddy = caddyfile(plan, token);
  assert.ok(caddy.includes(`header Authorization "Bearer ${token}"`) && caddy.includes(`path ${FULL_FEED_PREFIX}/*`));
  assert.match(caddy, /root \* \/etc\/caddy\/site\n/);
  assert.match(caddy, /respond @fullRefused 401/);
  // The preflight of a read that carries the token may be kept ten minutes: said on the preflight's answer, before it is answered.
  assert.match(caddy, /@feedPreflight \{\n\t\tmethod OPTIONS\n\t\tpath \/_rlocal\/\*\n\t\}\n\theader @feedPreflight Access-Control-Max-Age "600"\n\trespond @feedPreflight 204\n/);
  assert.equal(caddyfile(plan).match(/Access-Control-Max-Age/g)?.length, 1, "with no token too: one preflight rule, one max age");
  // The router's file is rendered with the token whichever came first, the render or the feed: a first up rendered
  // it before the feed began, and the full documents answered 401 to their own token (found live, a failed first up).
  const first = mkdtempSync(join(tmpdir(), "rlocal-first-up-"));
  try {
    assert.ok(!existsSync(join(first, FEED_TOKEN_FILE)));
    const rendered = renderStack(plan, first).caddyfile;
    const made = readFileSync(join(first, FEED_TOKEN_FILE), "utf8").trim();
    assert.match(made, /^[0-9a-f]{64}$/);
    assert.equal(statSync(join(first, FEED_TOKEN_FILE)).mode & 0o077, 0);
    assert.ok(rendered.includes(`header Authorization "Bearer ${made}"`), "the render made the token and gates the full documents with it");
    assert.equal(feedToken(first), made, "and the feed reads the same one");
    // No state directory: nothing is made, and the full documents are refused to everyone, as before.
    const nowhere = join(first, "not-there");
    assert.ok(!renderStack(plan, nowhere).caddyfile.includes("Bearer") && !existsSync(nowhere));
  } finally {
    rmSync(first, { recursive: true, force: true });
  }
  const without = caddyfile(plan);
  assert.ok(!without.includes("@fullAllowed") && without.includes("respond @fullRefused 401"), "with no token nothing serves the full documents at all");
  for (const text of served.map(path => readFileSync(path, "utf8"))) assert.ok(!text.includes(token), "the token is never in the site");
});

test("the refresher publishes for what others write, never for its own writes (or each document would ask for the next)", async () => {
  const { wakes, EVENTS_FILE } = await import("../src/state-feed.ts");
  for (const name of [EVENTS_FILE, "feed.json", "changes.json", "api.log"]) assert.equal(wakes(name), true, name);
  for (const name of ["state.json", "machine.json", "probes.json", "feed.pid", "state.json.tmp-123", "feed.json.tmp-9", "changes.json.tmp-9", "follow.json", "", "api.inputs.json"]) assert.equal(wakes(name), false, name);
});

test("the changes document after an edit in a sandbox's workspace: made again from the sandbox's own repository against the commit it was seeded from, never under a seal", async () => {
  const { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } = await import("node:fs");
  const { publishChanges, refreshChanges, changesOf, CHANGES_FILE, FULL_CHANGES_FILE } = await import("../src/state-feed.ts");
  const { spawnSync } = await import("node:child_process");
  // As in a sandbox: the workspace is /work/<project>, its seed record beside it in /work/.rlocal/seed.json.
  const work = scratchDir("rlocal-feed-changes-");
  const root = join(work, "launchpad");
  const dir = join(root, ".railway", "local");
  mkdirSync(join(root, "apps", "api", "src"), { recursive: true });
  mkdirSync(join(root, "apps", "web"), { recursive: true });
  mkdirSync(join(dir, "workspace"), { recursive: true });
  const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  writeFileSync(join(root, ".gitignore"), ".railway/local\n");
  writeFileSync(join(root, "apps", "api", "src", "index.ts"), "export const answer = 41;\n");
  writeFileSync(join(root, "apps", "web", "views.js"), "export const title = 'Launchpad';\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "what the user had committed");
  const seed = git("rev-parse", "HEAD").stdout.trim();
  mkdirSync(join(work, ".rlocal"), { recursive: true });
  writeFileSync(join(work, ".rlocal", "seed.json"), JSON.stringify({ head: seed }));
  const plan = demoPlan();
  const services = [
    { ...plan.services[0]!, name: "api", key: "api", build: { context: join(root, "apps", "api"), tag: "t:1" } },
    { ...plan.services[0]!, name: "web", key: "web", build: { context: join(root, "apps", "web"), tag: "t:2" } },
  ];
  const secret = "sk_live_51NotARealKeyButShapedLikeOne";
  const source = { plan: { ...plan, root, services }, evaluated: { ...evaluated, root }, state: { dir, state: { secrets: { "api.SESSION_SECRET": secret } } }, compose: { ps: () => [] } };
  const full = () => JSON.parse(readFileSync(join(dir, FULL_CHANGES_FILE), "utf8")) as ReturnType<typeof changesOf>;

  // Before any `up` has published here there is nothing to make the document from: nothing is written.
  assert.equal(refreshChanges(dir), undefined);
  // The start's `up`: a clean workspace, no changed file.
  publishChanges(source as never);
  assert.equal(full().totalFiles, 0);
  assert.equal(full().base?.ref, "seed");
  // What it keeps for a later refresh holds no secret.
  assert.ok(!readFileSync(join(dir, "changes-inputs.json"), "utf8").includes(secret));
  assert.equal(statSync(join(dir, "changes-inputs.json")).mode & 0o077, 0);

  // An edit made live with no build runs no `up`: the daemon's refresh makes the document again.
  writeFileSync(join(root, "apps", "api", "src", "index.ts"), "export const answer = 42; // edited in the sandbox\n");
  writeFileSync(join(root, "apps", "web", "views.js"), "export const title = 'Launchpad, edited';\n");
  assert.equal(typeof refreshChanges(dir), "number");
  let doc = full();
  assert.deepEqual(doc.files.map(file => [file.path, file.status, file.services.join()]), [["apps/api/src/index.ts", "modified", "api"], ["apps/web/views.js", "modified", "web"]]);
  assert.deepEqual(doc.services.map(service => [service.name, service.files]), [["api", 1], ["web", 1]]);
  assert.ok(doc.files[0]!.patch?.includes("+export const answer = 42; // edited in the sandbox"), "the diff the panel's Changes tab reads");
  const served = JSON.parse(readFileSync(join(dir, CHANGES_FILE), "utf8"));
  assert.equal(served.redacted, true);
  assert.ok(!JSON.stringify(served).includes("edited in the sandbox"), "the site serves the summary, never the diff");
  // Asked again with nothing changed: nothing is written.
  assert.equal(refreshChanges(dir), undefined);

  // A commit made in the sandbox moves HEAD, not the base: what changed since the seed is still the change.
  git("add", "-A");
  git("commit", "-q", "-m", "committed in the sandbox");
  writeFileSync(join(root, "apps", "api", "src", "extra.ts"), "export const extra = true;\n");
  assert.equal(typeof refreshChanges(dir), "number");
  doc = full();
  assert.equal(doc.base?.commit, seed);
  assert.deepEqual(doc.files.map(file => `${file.status} ${file.path}`), ["added apps/api/src/extra.ts", "modified apps/api/src/index.ts", "modified apps/web/views.js"]);

  // Under a seal nothing is written (the refresher's rule), and the first refresh after it catches up.
  for (const lock of ["sealing", "sealed"]) {
    writeFileSync(join(dir, "workspace", "lock.json"), JSON.stringify({ lock }));
    rmSync(join(root, "apps", "api", "src", "extra.ts"), { force: true });
    const before = readFileSync(join(dir, FULL_CHANGES_FILE), "utf8");
    assert.equal(refreshChanges(dir), undefined, lock);
    assert.equal(readFileSync(join(dir, FULL_CHANGES_FILE), "utf8"), before, lock);
  }
  rmSync(join(dir, "workspace", "lock.json"));
  assert.equal(typeof refreshChanges(dir), "number");
  assert.equal(full().totalFiles, 2);

  // With no seed record (a project on this machine) the base is HEAD, as before.
  rmSync(join(work, ".rlocal"), { recursive: true });
  assert.equal(typeof refreshChanges(dir), "number");
  assert.equal(full().base?.ref, "HEAD");
  assert.equal(full().totalFiles, 0);
});

test("the daemon makes the changes document again when a generation goes live with no build, a moment after it is live", async () => {
  const { mkdirSync, readFileSync, writeFileSync, existsSync } = await import("node:fs");
  const { FULL_CHANGES_FILE } = await import("../src/state-feed.ts");
  const { WorkspaceCore } = await import("../src/workspace-server.ts");
  const { spawnSync } = await import("node:child_process");
  const work = scratchDir("rlocal-feed-daemon-");
  const root = join(work, "launchpad");
  const dir = join(root, ".railway", "local");
  mkdirSync(join(root, "api", "src"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".railway/local\n");
  writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 0;\n");
  const git = (...args: string[]) => spawnSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  // What the start's `up` keeps for the refresh (publishChanges).
  writeFileSync(join(dir, "changes-inputs.json"), JSON.stringify({ root, services: [{ name: "api", dir: join(root, "api") }] }));
  const did: string[] = [];
  // The daemon's state is `<project state>/workspace`, as src/cli.ts starts it.
  const core = new WorkspaceCore({ root, stateDir: join(dir, "workspace"), quietMs: 20, build: async () => (did.push("build"), { ok: true }), syncEdit: () => (did.push("sync"), Promise.resolve({ ok: true, synced: {} })), services: () => ["api"] } as never).start();
  try {
    writeFileSync(join(root, "api", "src", "index.ts"), "export const v = 1; // through the daemon\n");
    await core.barrier();
    assert.ok(did.includes("sync") && !did.includes("build"), `made live with no build: ${did.join()}`);
    // Not on the edit's way: the document is written a moment after the generation is live.
    const by = Date.now() + 5000;
    while (!existsSync(join(dir, FULL_CHANGES_FILE)) && Date.now() < by) await new Promise(resolve => setTimeout(resolve, 25));
    const doc = JSON.parse(readFileSync(join(dir, FULL_CHANGES_FILE), "utf8")) as { files: Array<{ path: string; services: string[]; patch?: string }> };
    assert.deepEqual(doc.files.map(file => [file.path, file.services.join()]), [["api/src/index.ts", "api"]]);
    assert.ok(doc.files[0]!.patch?.includes("+export const v = 1; // through the daemon"));
  } finally {
    core.close();
  }
});

test("rlocal down stops the status refresher and waits until it is gone: nothing writes the project's state after down returns; a pid that is not this stack's refresher is never signalled", async () => {
  const { stopRefresher } = await import("../src/state-feed.ts");
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rlocal-refresher-")));
  const stateDir = join(base, "project", ".railway", "local");
  mkdirSync(stateDir, { recursive: true });
  try {
    // A process that does what the refresher did after a down: it writes machine.json (making its directory again)
    // a moment later, unless it has been stopped. Its command line carries `--refresh <stateDir>`, as the refresher's does.
    const script = `const fs = require("node:fs"); const dir = process.argv[2]; setTimeout(() => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + "/machine.json", "{}"); }, 400); setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["-e", script, "--", "--refresh", stateDir], { stdio: "ignore" });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    writeFileSync(join(stateDir, "feed.pid"), `${child.pid}\nstamp\n`);
    assert.equal(stopRefresher(stateDir), true);
    await exited;
    assert.equal(existsSync(join(stateDir, "feed.pid")), false, "its pid file goes with it");
    rmSync(join(base, "project"), { recursive: true, force: true });
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(existsSync(join(base, "project")), false, "nothing made the removed project again");
    // A pid file that names some other live process (a copied disk, a reused pid): not signalled.
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "feed.pid"), `4242\nstamp\n`);
    const signalled: string[] = [];
    assert.equal(stopRefresher(stateDir, { alive: () => true, command: () => "node /somewhere/else.js --refresh /another/project/.railway/local slug", kill: (pid, signal) => void signalled.push(`${pid} ${signal}`) }), false);
    assert.deepEqual(signalled, []);
    assert.equal(existsSync(join(stateDir, "feed.pid")), true);
    // None running, or no pid file: nothing to do.
    assert.equal(stopRefresher(stateDir, { alive: () => false }), false);
    rmSync(join(stateDir, "feed.pid"), { force: true });
    assert.equal(stopRefresher(stateDir), false);
    // One that ignores SIGTERM is killed after the wait.
    writeFileSync(join(stateDir, "feed.pid"), `4343\nstamp\n`);
    let gone = false;
    assert.equal(stopRefresher(stateDir, { waitMs: 100, alive: () => !gone, command: () => `node state-feed.ts --refresh ${stateDir} slug`, kill: (pid, signal) => { signalled.push(`${pid} ${signal}`); if (signal === "SIGKILL") gone = true; } }), true);
    assert.deepEqual(signalled, ["4343 SIGTERM", "4343 SIGKILL"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
