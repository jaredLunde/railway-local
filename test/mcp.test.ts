import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appDocument } from "../mcp/app/document.ts";
import { cardsCrossed, fitView, layoutGraph, roundedPath, simplify } from "../mcp/app/layout.js";
import { FRAME_TOOLS, buildCanvas, describeCanvas, framed, leanStatus, onScreen, parseDuration, parseUpLog, planSecrets, scrub, serviceState, statusOf, suggestions, verdictOf, viewMode, volumeWords, toOptions, toSlice, toUpArgs } from "../mcp/model.ts";
import { NOW, containersFor, demoPlan, job, passingChecks, scenes } from "./mcp/fixtures.ts";

// The MCP server's pure parts: tool input -> rlocal options, and
// plan -> canvas. Offline: no Docker, no MCP host.

const defaults = { cwd: "/work/project" };
const scene = (name: string) => scenes().find(candidate => candidate.name === name)!.canvas;
const node = (canvas: ReturnType<typeof scene>, name: string) => canvas.nodes.find(candidate => candidate.name === name)!;

test("tool input with no slice keeps the remembered one; all=true asks for the whole project", () => {
  assert.equal(toSlice({}), undefined);
  assert.deepEqual(toSlice({ all: true }), {});
  assert.deepEqual(toOptions({}, defaults), { environment: "local", maxReplicas: 2, cwd: "/work/project" });
});

test("tool input becomes a slice, accepting a list or a comma string", () => {
  assert.deepEqual(toSlice({ only: ["api", " worker "], without: "cache, ", images: { web: "ghcr.io/acme/web:1" }, mounts: { db: "/forks/db" } }), {
    only: ["api", "worker"],
    without: ["cache"],
    images: { web: "ghcr.io/acme/web:1" },
    mounts: { db: "/forks/db" },
  });
  // A named slice wins over all=true.
  assert.deepEqual(toSlice({ only: ["api"], all: true }), { only: ["api"] });
});

test("tool input is refused when a mount is relative, a map is not a map, or an instance is unusable", () => {
  assert.throws(() => toSlice({ mounts: { db: "forks/db" } }), /absolute directory/);
  assert.throws(() => toSlice({ images: ["web=x"] as never }), /must be an object/);
  assert.throws(() => toSlice({ images: { web: "" } }), /non-empty/);
  assert.throws(() => toOptions({ instance: "a b; rm" }, defaults), /instance must be/);
});

test("cwd and instance fall back to the server's defaults, and the call's own values win", () => {
  assert.equal(toOptions({}, { cwd: "/a", instance: "t3" }).instance, "t3");
  assert.equal(toOptions({ instance: "other", cwd: "/b" }, { cwd: "/a", instance: "t3" }).instance, "other");
  assert.equal(toOptions({ cwd: "/b" }, { cwd: "/a" }).cwd, "/b");
});

test("options become the rlocal up command line", () => {
  assert.deepEqual(toUpArgs(toOptions({ only: ["api"], without: ["cache"], images: { web: "img:1" }, mounts: { db: "/forks/db" }, instance: "t3" }, defaults)), [
    "up", "--only", "api", "--without", "cache", "--image", "web=img:1", "--mount", "db=/forks/db", "--instance", "t3",
  ]);
  assert.deepEqual(toUpArgs(toOptions({ all: true }, defaults)), ["up", "--all"]);
  assert.deepEqual(toUpArgs(toOptions({}, defaults)), ["up"]);
});

test("the up log is read back into progress", () => {
  const building = parseUpLog("launchpad  ·  .railway/railway.ts\n\nPlan\n  api  service\n\nBuild\n  ✓  api  railpack · bun  built in 12.1s\n");
  assert.deepEqual([building.step, building.built], ["build", ["api"]]);
  const ready = parseUpLog("Build\n  ✓  api  railpack  no change, 1.2s\n\nStart\n  ✓  db  accepting connections  2.0s\n  ✓  api  healthy at /health (2 replicas)  9.1s\n\nReady in 10.5s\n  api  http://x\n");
  assert.deepEqual([ready.step, ready.readyIn, ready.started], ["ready", "10.5s", ["db", "api"]]);
  const failedBuild = parseUpLog("Build\n  ✗  api  railpack  built in 3s\n\nBuild failed: api  (.railway/local/build/api.log)\n  boom\n");
  assert.deepEqual([failedBuild.step, failedBuild.buildFailed, failedBuild.error], ["failed", ["api"], "api: build failed"]);
  const crashed = parseUpLog("Start\n  ✓  db  accepting connections  2.0s\n  ✗  api  keeps crashing (restarted 3 times)\n    Error: no DATABASE_URL\n");
  assert.equal(crashed.error, "api: keeps crashing (restarted 3 times)");
  assert.equal(parseUpLog("error Docker is not running.\n").error, "Docker is not running.");
});

test("the up log also says how each stage went: builder, cached or not, pre-deploy, how long", () => {
  assert.deepEqual([parseDuration("812ms"), parseDuration("12.1s"), parseDuration("1m5s"), parseDuration("built in 3.5s"), parseDuration("unchanged")], [812, 12100, 65000, 3500, undefined]);
  const log = parseUpLog(["Build", "  ✓  api     railpack · bun                                    built in 12.1s", "  ✓  worker  railpack                                          no change, 1.2s", "", "Start", "  ✓  db      accepting connections                             2.0s", "  ✓  api     pre-deploy: bun run src/migrate.ts                3.1s", "  ✓  api     healthy at /health (2 replicas)                   9.1s", "  ✓  cache   accepting connections                             unchanged"].join("\n"));
  assert.deepEqual(log.builds, { api: { ok: true, builder: "railpack · bun", cached: false, ms: 12100 }, worker: { ok: true, builder: "railpack", cached: true, ms: 1200 } });
  assert.deepEqual(log.predeploys, { api: { ok: true, detail: "bun run src/migrate.ts", ms: 3100 } });
  assert.deepEqual(log.started, ["db", "api", "cache"]);
  assert.equal(log.starts!.cache!.unchanged, true);
  const crashed = parseUpLog("Start\n  ✓  db  accepting connections  2.0s\n  ✗  api  keeps crashing (restarted 3 times)\n    Error: no DATABASE_URL\n    at main (/app/server.ts:3)\n\n  rlocal logs api   for the full log\n");
  assert.deepEqual([crashed.failedService, crashed.failedStage, crashed.failLines], ["api", "deploy", ["Error: no DATABASE_URL", "at main (/app/server.ts:3)"]]);
  const build = parseUpLog("Build\n  ✗  api  railpack  built in 3s\n\nBuild failed: api  (.railway/local/build/api.log)\n  step 4 failed\n  exit code: 1\n");
  assert.deepEqual([build.failedService, build.failedStage, build.failLines], ["api", "build", ["step 4 failed", "exit code: 1"]]);
});

test("a plan canvas shows the slice against the whole project", () => {
  const canvas = scene("plan");
  assert.equal(canvas.phase, "planned");
  assert.equal(canvas.mode, "plan");
  assert.deepEqual(canvas.slice, { running: 4, total: 8, off: ["web", "worker", "hello", "heartbeat"], only: ["api"] });
  assert.deepEqual(canvas.nodes.map(entry => `${entry.name}:${entry.kind}:${entry.state}`), [
    "web:service:off", "api:service:planned", "worker:service:off", "hello:function:off", "heartbeat:function:off", "db:database:planned", "cache:database:planned", "uploads:bucket:planned",
  ]);
  assert.equal(node(canvas, "api").change?.kind, "add");
  assert.equal(node(canvas, "heartbeat").flavor, "cron function");
});

test("edges follow the plan's references; an edge that touches an off service is dead", () => {
  const canvas = scene("status-ready");
  const edge = (id: string) => canvas.edges.find(candidate => candidate.id === id);
  assert.deepEqual(edge("api->db"), { id: "api->db", from: "api", to: "db", variables: ["DATABASE_URL"], dead: false });
  assert.deepEqual(edge("api->uploads")?.variables, ["BUCKET_NAME", "BUCKET_ENDPOINT", "BUCKET_ACCESS_KEY_ID", "BUCKET_SECRET_ACCESS_KEY"]);
  assert.equal(edge("api->web")?.dead, true);
  // References of services that are off come from the evaluated file.
  assert.equal(edge("worker->db")?.dead, true);
  assert.equal(edge("web->api")?.dead, true);
  assert.equal(canvas.edges.filter(candidate => !candidate.dead).length, 3);
  assert.ok(scene("whole").edges.every(candidate => !candidate.dead));
});

test("container states become card states", () => {
  const { plan } = demoPlan({ only: ["api"] });
  const api = plan.services.find(service => service.name === "api")!;
  const rows = (patch: object) => containersFor(plan, { api: patch });
  assert.equal(serviceState(api, [], undefined, false).state, "planned");
  assert.equal(serviceState(api, rows({}), undefined, true).state, "healthy");
  assert.equal(serviceState(api, rows({ health: "starting" }), undefined, true).state, "starting");
  assert.equal(serviceState(api, rows({ health: "unhealthy" }), undefined, true).state, "unhealthy");
  assert.equal(serviceState(api, rows({ state: "exited", exitCode: 1, health: "" }), undefined, true).state, "crashed");
  assert.equal(serviceState(api, rows({ state: "restarting", health: "" }), undefined, true).state, "crashed");
  assert.equal(serviceState(api, rows({ state: "exited", exitCode: 0, health: "" }), undefined, true).state, "stopped");
  assert.equal(serviceState(api, [], undefined, true).state, "stopped");
  assert.equal(serviceState(api, [], job("running", { step: "build" }), true).state, "building");
  assert.equal(serviceState(api, [], job("running", { step: "start", built: ["api"] }), true).state, "starting");
  assert.equal(serviceState(api, [], job("failed", { step: "failed", buildFailed: ["api"] }), true).state, "failed");
  // One of two replicas up is not healthy once nothing is starting any more.
  assert.equal(serviceState(api, rows({}).filter(row => row.name !== `${plan.slug}-api-2`), undefined, true).state, "unhealthy");
  const whole = demoPlan().plan;
  const byName = (name: string) => whole.services.find(service => service.name === name)!;
  assert.equal(serviceState(byName("worker"), containersFor(whole), undefined, true).state, "running");
  assert.equal(serviceState(byName("heartbeat"), containersFor(whole), undefined, true).state, "scheduled");
});

test("the phase says whether the agent can stop polling", () => {
  assert.deepEqual([scene("up-starting").phase, scene("up-starting").ready], ["starting", false]);
  assert.equal(node(scene("up-starting"), "api").state, "building");
  assert.equal(node(scene("up-starting"), "db").state, "starting");
  assert.equal(scene("status-starting").phase, "starting");
  assert.deepEqual([scene("status-ready").phase, scene("status-ready").ready], ["ready", true]);
  assert.equal(scene("failed").phase, "failed");
  assert.equal(scene("check-fail").phase, "degraded");
  const { plan, evaluated } = demoPlan({ only: ["api"] });
  assert.equal(buildCanvas({ tool: "railway_status", plan, project: evaluated.project, cwd: plan.root, containers: [] }).phase, "stopped");
});

test("the DATA line calls a local volume NEW EMPTY only when it was looked for and is not there", async () => {
  const { dataLine } = await import("../mcp/server.ts");
  const of = (volumes: Array<Record<string, unknown>>, name = "db") => ({ nodes: [{ name, off: false, volumes }] }) as unknown as Parameters<typeof dataLine>[0];
  const named = { name: "db-data", mountPath: "/d", source: "volume" };
  // Looked for and not there: this start creates it empty.
  assert.match(dataLine(of([{ ...named, exists: false }])), /^DATA: db = NEW EMPTY volume \(not the environment's data\)\./);
  // It exists: it may hold rows from earlier runs here, or only this run's own. Not called new, not called empty.
  const kept = dataLine(of([{ ...named, exists: true }]));
  assert.match(kept, /^DATA: db = this machine's own volume, kept between runs \(not the environment's data: it holds only what runs here have written, and may not be empty\)\./);
  assert.doesNotMatch(kept, /NEW EMPTY|on an empty volume/);
  // Nobody looked: neither is claimed.
  const unknown = dataLine(of([named]));
  assert.match(unknown, /db = this machine's own volume \(not the environment's data; whether it already holds rows from runs here was not looked at\)/);
  assert.doesNotMatch(unknown, /NEW EMPTY/);
  // The closing sentence holds for all three, and the fork and the mounted directory keep their words.
  for (const line of [kept, unknown]) assert.match(line, /A result on a volume that is not the environment's data says nothing about real data: say which it was\./);
  assert.match(dataLine(of([{ ...named, source: "fork", forkOf: "db in production" }])), /^DATA: db = fork of db in production \(its real rows/);
  assert.match(dataLine(of([{ ...named, source: "directory", hostPath: "/mnt/x" }])), /^DATA: db = existing data in a mounted directory\./);
  // In a sandbox that could not be asked, the volume is the sandbox's own, and still not called new or empty.
  const there = dataLine({ ...of([named]), sandbox: {} } as unknown as Parameters<typeof dataLine>[0]);
  assert.match(there, /db = the sandbox's own volume \(not the environment's data; whether it already holds rows from runs there was not looked at\)/);
  assert.doesNotMatch(there, /this machine|NEW EMPTY/);
  assert.equal(dataLine({ nodes: [] }), "");
});

test("volumes say whether they are a new volume or a mounted directory", () => {
  const canvas = scene("fork");
  assert.deepEqual(node(canvas, "db").volumes, [{ name: "db-data", mountPath: "/var/lib/postgresql/data", source: "directory", hostPath: "/mnt/forks/prod-db-2026-12-04" }]);
  assert.deepEqual([node(canvas, "cache").volumes[0]!.source, node(canvas, "cache").volumes[0]!.exists], ["volume", false]);
  // A fork is only called one when the caller says it is.
  assert.deepEqual([node(canvas, "worker").volumes[0]!.source, node(canvas, "worker").volumes[0]!.forkOf], ["fork", "worker-journal in production"]);
  assert.equal(node(scene("fork-ready"), "worker").volumes[0]!.source, "directory");
  // Nobody looked at Docker: the volume is not called new, existing or empty.
  assert.equal(node(scene("check-pass"), "db").volumes[0]!.exists, undefined);
  assert.equal(volumeWords({ name: "db-data", mountPath: "/d", source: "volume" }), "volume db-data (named, kept between runs)");
  assert.match(volumeWords({ name: "db-data", mountPath: "/d", source: "volume", exists: false }), /new, created empty on first start/);
  // A volume that exists may be minutes old (this up made it): nothing is claimed of earlier runs, and it is said
  // not to be the environment's data, as the check's DATA line says of the same volume.
  const existing = volumeWords({ name: "db-data", mountPath: "/d", source: "volume", exists: true });
  assert.match(existing, /not the environment's data/);
  assert.match(existing, /kept between runs/);
  assert.doesNotMatch(existing, /earlier runs|empty/);
  for (const { canvas: any } of scenes()) assert.ok(!/starts empty|empty volume/.test(describeCanvas(any)));
  assert.equal(node(canvas, "api").prebuilt, "ghcr.io/acme/launchpad-api:7f3c2d1");
  assert.equal(node(canvas, "api").flavor, "image");
  assert.deepEqual(node(canvas, "api").replicas, { ready: 2, wanted: 2, declared: 3 });
});

test("check results land on the edges and nodes they proved", () => {
  const passed = scene("check-pass");
  assert.deepEqual(passed.checks && [passed.checks.passed, passed.checks.failed], [7, 0]);
  assert.deepEqual(passed.edges.filter(edge => !edge.dead).map(edge => [edge.id, edge.check?.ok]), [["api->db", true], ["api->cache", true], ["api->uploads", true]]);
  assert.ok(passed.edges.filter(edge => edge.dead).every(edge => edge.check === undefined));
  assert.ok(node(passed, "api").checks?.some(result => result.group === "Route" && result.ok));
  const failed = scene("check-fail");
  assert.equal(failed.edges.find(edge => edge.id === "api->cache")?.check?.ok, false);
  assert.equal(failed.edges.find(edge => edge.id === "api->db")?.check?.ok, true);
  assert.equal(failed.checks?.failures[0]?.subject, "api");
  assert.equal(node(failed, "cache").state, "crashed");
});

test("the text for the model leads with the verdict and names what is off", () => {
  const ready = describeCanvas(scene("status-ready"));
  assert.match(ready.split("\n")[0]!, /^launchpad \(instance t3\): READY\. slice of 4 of 8 resources; off: web, worker, hello, heartbeat\.$/);
  assert.match(ready, /api\s+healthy\s+railpack\s+2\/2 replicas\s+http:\/\/api\.launchpad-t3\.localhost:8080/);
  assert.match(describeCanvas(scene("up-starting")), /STARTING, not ready yet/);
  assert.match(describeCanvas(scene("failed")), /FAILED[\s\S]*api: build failed/);
  assert.match(describeCanvas(scene("check-fail")), /1 of 7 checks FAILED[\s\S]*FAIL reference api REDIS_URL/);
  assert.match(describeCanvas(scene("fork")), /db .*mounted directory \/mnt\/forks\/prod-db-2026-12-04/);
  assert.match(describeCanvas(scene("plan")), /Dangling: api reads WEB_ORIGIN from web, which is off/);
});

test("each job gets one view, and only six tools draw a frame", () => {
  assert.deepEqual([...FRAME_TOOLS], ["railway_plan", "railway_up", "railway_check", "railway_show", "railway_fork", "railway_sweep"]);
  assert.equal(viewMode("railway_fork", "ready", false), "forks");
  // A sweep draws the same tree, as the comparison.
  assert.equal(viewMode("railway_sweep", "ready", false), "forks");
  assert.deepEqual(["railway_status", "railway_logs", "railway_env", "railway_down"].map(framed), [false, false, false, false]);
  assert.equal(viewMode("railway_plan", "planned", false), "plan");
  assert.equal(viewMode("railway_show", "ready", false), "canvas");
  assert.equal(viewMode("railway_check", "ready", true), "verify");
  assert.equal(viewMode("railway_check", "degraded", true), "verify");
  // A check that could not run says why with the bring-up's own picture.
  assert.equal(viewMode("railway_check", "starting", false), "progress");
  assert.deepEqual((["starting", "ready", "failed", "degraded", "stopped"] as const).map(phase => viewMode("railway_up", phase, false)), ["progress", "ready", "failure", "failure", "idle"]);
  // The frame refreshes itself through railway_status, which asks for the same views.
  assert.deepEqual([scene("up-starting").mode, scene("status-starting").mode, scene("status-ready").mode, scene("failed").mode, scene("stopped").mode], ["progress", "progress", "ready", "failure", "idle"]);
  assert.deepEqual([scene("check-pass").mode, scene("check-fail").mode, scene("whole").mode], ["verify", "verify", "canvas"]);
  // The model is told what is on screen for a framed tool, and nothing for the others.
  assert.match(onScreen("railway_up", "progress"), /^On screen: .*live view.*Do not narrate/);
  assert.match(onScreen("railway_check", "verify"), /Do not list the checks/);
  assert.equal(onScreen("railway_status", "ready"), "");
  const lean = leanStatus(scene("status-ready"));
  assert.deepEqual(Object.keys(lean), ["phase", "ready", "project", "instance", "services", "off", "target", "job"]);
  assert.ok(JSON.stringify(lean).length < 700 && JSON.stringify(scene("status-ready")).length > 3000);
});

test("a service moves through Railway's stages, in Railway's words", () => {
  const stage = (name: string, id: string) => node(scene(name), id).stages!.map(step => `${step.id}:${step.state}`).join(" ");
  const label = (name: string, id: string) => node(scene(name), id).status.label;
  assert.deepEqual([label("building", "api"), stage("building", "api")], ["Building", "build:active predeploy:todo deploy:todo"]);
  assert.deepEqual([label("building", "db"), stage("building", "db")], ["Queued", "deploy:todo"]);
  assert.deepEqual([label("pre-deploy", "api"), stage("pre-deploy", "api")], ["Running pre-deploy", "build:done predeploy:active deploy:todo"]);
  assert.deepEqual([label("status-starting", "api"), stage("status-starting", "api")], ["Deploying", "build:done predeploy:done deploy:active"]);
  assert.deepEqual([label("status-ready", "api"), stage("status-ready", "api")], ["Online", "build:done predeploy:done deploy:done"]);
  assert.deepEqual(node(scene("status-ready"), "api").stages![0], { id: "build", label: "Build", state: "done", note: "railpack", ms: 12100 });
  assert.deepEqual([label("failed", "api"), stage("failed", "api")], ["Build failed", "build:failed predeploy:todo deploy:todo"]);
  assert.deepEqual([label("crashed", "api"), stage("crashed", "api")], ["Crashed", "build:done predeploy:done deploy:failed"]);
  assert.deepEqual([label("plan", "api"), label("plan", "uploads"), label("plan", "web"), label("plan-changed", "api"), label("plan-changed", "db")], ["Will be created", "Will be created", "Off in this slice", "Will redeploy", "No changes"]);
  assert.deepEqual([label("whole", "heartbeat"), label("stopped", "api")], ["Ready", "Service is offline"]);
  assert.deepEqual(statusOf("starting", []), { label: "Deploying", tone: "progress", busy: true });
});

test("a failure leads with what broke, where, the log and what to try", () => {
  const build = scene("failed").failure!;
  assert.deepEqual([build.service, build.stage, build.title, build.logSource], ["api", "build", "api failed to build", "build log"]);
  assert.match(build.log.at(-1)!, /failed to solve/);
  assert.match(build.tries[0]!, /railway_up again; only api is rebuilt/);
  assert.deepEqual(node(scene("failed"), "api").log, build.log);
  const crash = scene("crashed").failure!;
  assert.deepEqual([crash.service, crash.stage, crash.title, crash.reason], ["api", "deploy", "api crashed", "keeps crashing (restarted 3 times)"]);
  assert.match(crash.tries.join(" "), /railway_logs api.*railway_env api/);
  assert.equal(scene("check-fail").failure?.service, "cache");
  assert.equal(scene("status-ready").failure, undefined);
  assert.match(suggestions({ service: "db", stage: "deploy" }, { kind: "database", detail: "" }).join(" "), /railway_down volumes=true \(this deletes its data\)/);
  // Without logs from the server, the lines railway_up printed under the failure are used.
  const { plan, evaluated } = demoPlan({ only: ["api"] });
  const bare = buildCanvas({ tool: "railway_up", plan, project: evaluated.project, cwd: plan.root, containers: containersFor(plan, { api: "absent" }), job: job("failed", { step: "failed", buildFailed: ["api"], failedService: "api", failedStage: "build", failLines: ["boom"], error: "api: build failed" }) });
  assert.deepEqual([bare.failure!.log, bare.failure!.logSource], [["boom"], "railway_up output"]);
});

test("a railway_up that did not finish is never called ready, even when every service is up", () => {
  const { plan, evaluated } = demoPlan({ only: ["api"] });
  // Compose failed on the router's port; `up` put the error under the first service still pending.
  const error = "api: Error response from daemon: Bind for 0.0.0.0:18080 failed: port is already allocated";
  const canvas = buildCanvas({ tool: "railway_up", plan, project: evaluated.project, cwd: plan.root, containers: containersFor(plan), job: job("failed", { step: "failed", built: ["api"], started: ["db", "cache", "uploads"], failedService: "api", failedStage: "deploy", error }) });
  assert.deepEqual([canvas.phase, canvas.ready, canvas.mode], ["failed", false, "failure"]);
  assert.deepEqual([canvas.failure!.service, canvas.failure!.stage, canvas.failure!.title, canvas.failure!.reason], [undefined, "run", "The bring-up did not finish", error.replace("api: ", "")]);
  assert.match(canvas.failure!.tries.join(" "), /took a port.*railway_up again/);
  // api is up, so its own row does not claim it failed.
  assert.deepEqual(node(canvas, "api").stages!.map(step => step.state), ["done", "done", "done"]);
  assert.equal(node(canvas, "api").status.label, "Online");
  assert.match(describeCanvas(canvas), /: FAILED\./);
});

test("a plan says what is new, what data is used and which references dangle", () => {
  const first = scene("plan").plan!;
  assert.equal(first.firstRun, true);
  assert.deepEqual(first.builds, [{ name: "api", builder: "railpack" }]);
  assert.deepEqual(first.data.map(volume => `${volume.service}:${volume.name}:${volume.source}:${volume.exists}`), ["db:db-data:volume:false", "cache:cache-data:volume:false"]);
  assert.deepEqual(first.dangling, [{ from: "api", to: "web", variables: ["WEB_ORIGIN"] }, { from: "api", to: "hello", variables: ["HELLO_URL"] }]);
  const later = scene("plan-changed").plan!;
  assert.deepEqual([later.firstRun, later.create, later.change], [false, [], [{ name: "api", fields: ["environment.LOG_LEVEL", "healthcheck"] }]]);
  assert.ok(later.data.every(volume => volume.exists === true));
  assert.equal(scene("status-ready").plan, undefined);
});

test("the verdict is one line, and the evidence lists failures first", () => {
  assert.equal(scene("check-pass").checks!.verdict, "Wiring verified: 3 references, 1 route, 3 healthchecks");
  assert.equal(scene("check-fail").checks!.verdict, "1 of 7 checks failed");
  assert.deepEqual(scene("check-fail").checks!.results.map(result => result.ok), [false, true, true, true, true, true, true]);
  assert.equal(verdictOf([]), "Nothing to check");
});

const demoGraph = () => {
  const canvas = scene("whole");
  return { nodes: canvas.nodes.map(entry => ({ id: entry.id, h: 70 + (entry.volumes.length ? 24 : 0) })), edges: canvas.edges };
};

test("layout: consumers sit above what they read, and a layer too wide for the frame wraps", () => {
  const { nodes, edges } = demoGraph();
  const wide = layoutGraph(nodes, edges, { width: 644, minCard: 140 });
  assert.deepEqual(wide.rows.map(row => [...row].sort()), [["web"], ["api", "heartbeat", "worker"], ["cache", "db", "hello", "uploads"]]);
  for (const edge of edges) {
    if (edge.id === "api->web") continue; // Drawn as one line with web->api.
    assert.ok(wide.boxes[edge.from]!.y < wide.boxes[edge.to]!.y, edge.id);
  }
  assert.equal(wide.routes["web->api"]!.both, true);
  assert.equal(wide.routes["api->web"], undefined);
  assert.ok(wide.width <= 644 && wide.cardW >= 140);
  const narrow = layoutGraph(nodes, edges, { width: 380, minCard: 140 });
  assert.ok(narrow.rows.every(row => row.length <= 2));
  assert.ok(narrow.rows.length > wide.rows.length);
});

test("layout: every card is inside the drawing, none overlap, and no edge passes behind a card", () => {
  const { nodes, edges } = demoGraph();
  const many = Array.from({ length: 14 }, (_, at) => ({ id: `s${at}`, h: 70 }));
  const tangled = many.flatMap((entry, at) => [{ id: `${entry.id}->s${(at * 5 + 3) % 14}`, from: entry.id, to: `s${(at * 5 + 3) % 14}` }, { id: `${entry.id}->s${(at * 3 + 7) % 14}`, from: entry.id, to: `s${(at * 3 + 7) % 14}` }]).filter(edge => edge.from !== edge.to);
  for (const [graph, widths] of [[{ nodes, edges }, [320, 380, 644, 980, 1280]], [{ nodes: many, edges: tangled }, [380, 644, 1280]]] as const) {
    for (const width of widths) {
      const drawn = layoutGraph(graph.nodes, graph.edges, { width, minCard: 140 });
      const boxes = Object.entries(drawn.boxes);
      assert.equal(boxes.length, graph.nodes.length);
      for (const [id, box] of boxes) assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= drawn.width && box.y + box.h <= drawn.height, `${id} at ${width}`);
      for (const [a, one] of boxes) for (const [b, two] of boxes) if (a < b) assert.ok(one.x + one.w <= two.x || two.x + two.w <= one.x || one.y + one.h <= two.y || two.y + two.h <= one.y, `${a} overlaps ${b} at ${width}`);
      for (const route of Object.values(drawn.routes)) {
        const [from, to] = route.id.split("->") as [string, string];
        assert.deepEqual(cardsCrossed(route, drawn.boxes, [from, to]), [], `${route.id} at ${width}`);
        // It starts and ends on the two cards it joins, and only turns at right angles.
        for (let at = 0; at + 1 < route.points.length; at += 1) assert.ok(route.points[at]![0] === route.points[at + 1]![0] || route.points[at]![1] === route.points[at + 1]![1], `${route.id} is not orthogonal`);
        const ends = [route.points[0]!, route.points.at(-1)!];
        for (const [x, y] of ends) assert.ok([from, to].some(id => { const box = drawn.boxes[id]!; return x >= box.x && x <= box.x + box.w && (y === box.y || y === box.y + box.h); }), `${route.id} end`);
      }
    }
  }
});

test("layout: a cycle is drawn, a lone node is placed, paths round their corners and the view fits", () => {
  const ring = layoutGraph([{ id: "a", h: 70 }, { id: "b", h: 70 }, { id: "c", h: 70 }, { id: "alone", h: 70 }], [{ id: "a->b", from: "a", to: "b" }, { id: "b->c", from: "b", to: "c" }, { id: "c->a", from: "c", to: "a" }], { width: 644 });
  assert.equal(Object.keys(ring.routes).length, 3);
  assert.equal(Object.values(ring.routes).filter(route => route.reversed).length, 1);
  // The turned edge still points at what is read: its arrow enters the card from below.
  assert.equal(ring.routes["c->a"]!.to.dir, -1);
  assert.equal(ring.boxes.alone!.row, 0);
  assert.equal(layoutGraph([{ id: "only", h: 70 }], [], { width: 644 }).rows.length, 1);
  assert.deepEqual(simplify([[0, 0], [0, 0], [0, 5], [0, 9], [4, 9]]), [[0, 0], [0, 9], [4, 9]]);
  assert.equal(roundedPath([[0, 0], [0, 20], [30, 20]], 5), "M0,0 L0,15 Q0,20 5,20 L30,20");
  assert.deepEqual(fitView({ width: 644, height: 400 }, { width: 644, height: 400 }), { scale: 1, x: 0, y: 0 });
  assert.deepEqual(fitView({ width: 1000, height: 400 }, { width: 500, height: 400 }), { scale: 0.5, x: 0, y: 100 });
  assert.equal(fitView({ width: 760, height: 400 }, { width: 1280, height: 760 }, { max: 1.7 }).scale, 1280 / 760);
});

test("no canvas carries a secret, and log text is scrubbed of them", () => {
  const { plan } = demoPlan({ only: ["api"] });
  const secrets = planSecrets(plan, { "db.POSTGRES_PASSWORD": "secret-for-db.POSTGRES_PASSWORD" });
  assert.ok(secrets.includes("sk_test_payments_0123456789"));
  assert.ok(secrets.length >= 5);
  for (const { name, canvas } of scenes()) {
    const json = JSON.stringify(canvas);
    for (const secret of secrets.filter(value => value.length >= 8)) assert.ok(!json.includes(secret), `${name} leaks ${secret.slice(0, 4)}…`);
  }
  const databaseUrl = plan.services.find(service => service.name === "api")!.env.DATABASE_URL!.value;
  const scrubbed = scrub(`connecting to ${databaseUrl} with key sk_test_payments_0123456789`, secrets, () => "•••");
  assert.ok(!scrubbed.includes("sk_test_payments") && !scrubbed.includes(databaseUrl));
  assert.equal(scrub("nothing secret here", secrets, () => "•••"), "nothing secret here");
});

test("the canvas is captured at a stated time and stays small", () => {
  assert.equal(scene("status-ready").capturedAt, NOW.toISOString());
  assert.ok(JSON.stringify(scene("whole")).length < 14_000);
  assert.ok(passingChecks(demoPlan().plan).length > 7);
});

test("the app view is one self-contained document a sandboxed frame can run", () => {
  const html = appDocument();
  assert.ok(html.length < 300_000, `${html.length} bytes`);
  // The layout module is inlined, not linked.
  assert.ok(html.includes("function layoutGraph(") && !/^export /m.test(html) && !html.includes("/*@inline"));
  // No network: the host's CSP is default-src 'none'.
  assert.equal(html.match(/<(script|link|img|iframe)[^>]+(src|href)=/g), null);
  assert.equal(html.match(/url\(\s*["']?https?:/g), null);
  assert.equal(html.match(/@import|fetch\(|XMLHttpRequest|WebSocket\(/g), null);
  // The one font is Inter, inlined: the host allows font-src data: and nothing else.
  assert.deepEqual(html.match(/@font-face \{ font-family: "Inter";[^}]*src: url\(data:font\/woff2;base64,/g)?.length, 1);
  assert.equal(html.match(/url\((?!data:)/g), null);
  for (const method of ["ui/initialize", "ui/notifications/initialized", "ui/notifications/tool-result", "ui/notifications/size-changed", "tools/call", "ui/request-display-mode", "ui/open-link"]) assert.ok(html.includes(method), method);
  // Railway's status words and both themes are in the document; motion can be turned off.
  for (const word of ["prefers-reduced-motion", '[data-theme="light"]', "Wiring verified", "What to try"]) assert.ok(html.includes(word), word);
});

// ---- the sandbox target ------------------------------------------------------

import { describeSandbox, forkState, maskUrlPasswords, parseSandboxLog, toSandboxUpArgs, toTarget, toVolumes } from "../mcp/model.ts";
import { sliceOfArgs } from "../mcp/remote.ts";
import { panelUrl, sandboxCreateInput } from "../src/raildev.ts";
import { excluded, manifestDigest, pickBox, planInSandbox, remoteRlocal, syncPlan } from "../src/sandbox.ts";
import { forkTreeFixture, sandboxFacts } from "./mcp/fixtures.ts";

test("target is one of two words, or absent; volumes are fork or new", () => {
  assert.equal(toTarget(undefined), undefined);
  assert.equal(toTarget("sandbox"), "sandbox");
  assert.equal(toTarget("local"), "local");
  assert.throws(() => toTarget("raildev"), /"local".*"sandbox"/);
  assert.deepEqual(toVolumes({ db: "fork", cache: "new" }), { db: "fork", cache: "new" });
  assert.throws(() => toVolumes({ db: "copy" }), /"fork".*"new"/);
  assert.throws(() => toVolumes(["db"]), /must be an object/);
});

test("a sandbox up becomes `rlocal sandbox up`: the sandbox's flags, then the slice for the rlocal inside, never --instance", () => {
  const options = toOptions({ only: ["api"], images: { web: "img:1" }, instance: "t3" }, defaults);
  assert.deepEqual(toSandboxUpArgs(options, { backend: "raildev", volumes: { db: "fork" } }), ["sandbox", "up", "--target", "raildev", "--idle-minutes", "120", "--volume", "db=fork", "--only", "api", "--image", "web=img:1"]);
  assert.deepEqual(toSandboxUpArgs(toOptions({}, defaults), { backend: "railway", fork: "try-1", idleMinutes: 30 }), ["sandbox", "up", "--target", "railway", "--idle-minutes", "30", "--box", "try-1"]);
  assert.deepEqual(toSandboxUpArgs(toOptions({ all: true }, defaults), { backend: "raildev", project: "p", environment: "e" }).slice(4), ["--idle-minutes", "120", "--railway-project", "p", "--railway-environment", "e", "--all"]);
});

test("the lines around the inner up are read back: created, sized, forked data, credentials by name, the start inside", () => {
  const log = [
    "✓ raildev project 4fbc created; ledger /x.json",
    "✓ sandbox 8dac5221 running in us-west2 after 10.2s, 4 vCPU / 7.7 GB, 4 domains published",
    "✓ volume db forked from the environment, mounted at /data/db; writes stay in the sandbox",
    "✓ db uses the credentials its data was created with (POSTGRES_PASSWORD, from the environment; values not shown)",
    "✓ synced rlocal (whole tree, 220 KB) in 5.4s",
    "  running rlocal up inside the sandbox",
    "",
    "Plan",
    "Build",
    "  ✓  api  railpack · bun  built in 1m19s",
  ].join("\n");
  const sandbox = parseSandboxLog(log);
  assert.deepEqual([sandbox.id, sandbox.region, sandbox.size, sandbox.domains, sandbox.createdIn, sandbox.reused], ["8dac5221", "us-west2", "4 vCPU / 7.7 GB", 4, "10.2s", false]);
  assert.deepEqual([sandbox.volumes, sandbox.credentials, sandbox.inside, sandbox.step], [["db"], { db: ["POSTGRES_PASSWORD"] }, true, "up"]);
  // The same log still reads as the inner up's progress.
  assert.deepEqual([parseUpLog(log).step, parseUpLog(log).built], ["build", ["api"]]);
  const early = parseSandboxLog("✓ raildev project 4fbc created; ledger /x.json\n");
  assert.deepEqual([early.step, early.inside, early.id], ["create", false, undefined]);
  // Reached and rlocal sent, the start inside not yet begun: the sandbox is being prepared.
  const again = parseSandboxLog("✓ sandbox 8dac5221 reused, 4 vCPU / 7.7 GB\n✓ synced rlocal (no changes) in 2.9s\n");
  assert.deepEqual([again.reused, again.size, again.inside, again.step], [true, "4 vCPU / 7.7 GB", false, "prepare"]);
  const fellBack = parseSandboxLog("! a 4 vCPU / 8 GB sandbox was not available (no room); asking for 2 vCPU / 2 GB\n");
  assert.equal(fellBack.sizeFallback, "4 vCPU / 8 GB");
  assert.equal(fellBack.sizeGot, "2 vCPU / 2 GB");
});

test("the sync sends only what changed, and everything the first time", () => {
  assert.deepEqual(syncPlan(undefined, { a: "1", b: "2" }), { full: true, send: ["a", "b"], remove: [] });
  assert.deepEqual(syncPlan({ a: "1", b: "2", c: "3" }, { a: "1", b: "9", d: "4" }), { full: false, send: ["b", "d"], remove: ["c"] });
  assert.deepEqual(syncPlan({ a: "1" }, { a: "1" }), { full: false, send: [], remove: [] });
  assert.notEqual(manifestDigest({ a: "1" }), manifestDigest({ a: "2" }));
  assert.equal(manifestDigest({ a: "1", b: "2" }), manifestDigest({ b: "2", a: "1" }));
});

test("sync exclusions read like tar's: ./x at the top only, x/y at any depth", () => {
  const patterns = ["./node_modules", ".railway/local", "__pycache__", "./.mcp.json"];
  assert.ok(excluded("node_modules/a.js", patterns) && excluded(".railway/local/state.json", patterns) && excluded("apps/worker/__pycache__/x.pyc", patterns) && excluded(".mcp.json", patterns));
  assert.ok(!excluded("apps/api/node_modules/a.js", patterns) && !excluded(".railway/local.env", patterns) && !excluded("apps/.mcp.json", patterns) && !excluded(".railway/railway.ts", patterns));
});

test("sandboxCreate input follows the platform contract", () => {
  assert.deepEqual(sandboxCreateInput({ environmentId: "e", idleTimeoutMinutes: 60, domains: [{ prefix: "api", port: 8102 }], resources: { cpu: 4, memoryGB: 8 }, region: "us-west2" }), {
    environmentId: "e", networkIsolation: "PRIVATE", idleTimeoutMinutes: 60, publicDomains: [{ prefix: "api", port: 8102 }], resources: { cpu: 4, memoryGB: 8 }, region: "us-west2",
  });
  // The volumes decide the region, so none is sent with them.
  const withVolumes = sandboxCreateInput({ environmentId: "e", region: "us-west2", volumes: [{ volumeInstanceId: "v1", mountPath: "/data/db" }] });
  assert.deepEqual([withVolumes.volumes, "region" in withVolumes], [[{ volumeInstanceId: "v1", mountPath: "/data/db" }], false]);
  // A fork carries its source's volumes: it names the source and nothing else about data.
  const fork = sandboxCreateInput({ environmentId: "e", sourceSandboxId: "s1", resources: { cpu: 4, memoryGB: 8 }, region: "us-west2" });
  assert.deepEqual([fork.sourceSandboxId, "volumes" in fork, "region" in fork, fork.resources], ["s1", false, false, { cpu: 4, memoryGB: 8 }]);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", sourceSandboxId: "s1", volumes: [{ volumeInstanceId: "v1", mountPath: "/data/db" }] }), /cannot name volumes/);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", volumes: [{ volumeInstanceId: "v1", mountPath: "data/db" }] }), /absolute/);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", volumes: [{ volumeInstanceId: "v1", mountPath: "/data" }, { volumeInstanceId: "v2", mountPath: "/data/db" }] }), /must not contain one another/);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", volumes: Array.from({ length: 9 }, (_, index) => ({ volumeInstanceId: `v${index}`, mountPath: `/data/v${index}` })) }), /at most 8/);
  assert.equal(panelUrl("p", "e", "s", "terminal"), "https://railway-develop.com/project/p/sandboxes/s/panel?environmentId=e&tab=terminal");
});

test("the plan inside a sandbox has the sandbox's HTTPS addresses, the slice, forked data as mounts, and no real secret", () => {
  const { evaluated } = demoPlan();
  const plan = planInSandbox(evaluated.project, evaluated.root, { domains: { api: "api-abc.up.railway-develop.app@8102", canvas: "canvas-abc.up.railway-develop.app@8104" }, slice: { only: ["api"], mounts: { db: "/data/db" } } });
  assert.equal(plan.slug, "launchpad");
  assert.equal(plan.services.find(service => service.name === "api")!.publicUrl, "https://api-abc.up.railway-develop.app");
  assert.deepEqual(plan.services.map(service => service.name).sort(), ["api", "cache", "db"]);
  assert.equal(plan.services.find(service => service.name === "db")!.volumes[0]!.hostPath, "/data/db");
  assert.match(plan.services.find(service => service.name === "db")!.env.POSTGRES_PASSWORD!.value, /^x+$/);
});

test("a recorded up command line gives back its slice; a fork is found by label", () => {
  assert.deepEqual(sliceOfArgs(["--mount", "db=/data/db", "--only", "api,web", "--image", "web=img:1"]), { only: ["api", "web"], images: { web: "img:1" } });
  assert.equal(sliceOfArgs(["--all"]), undefined);
  assert.equal(sliceOfArgs(undefined), undefined);
  const saved = { id: "base-id", project: "p", environment: "e", domains: {}, forks: [{ id: "f1", label: "try-1", parent: "base-id", domains: { api: "api-x@8102" } }] };
  assert.equal(pickBox(saved).id, "base-id");
  assert.deepEqual([pickBox(saved, "try-1").id, pickBox(saved, "try-1").environment, pickBox(saved, "f1").id], ["f1", "e", "f1"]);
  assert.throws(() => pickBox(saved, "nope"), /No fork named "nope". Forks: try-1/);
  assert.equal(remoteRlocal("launchpad-t3", ["check", "--json"]), "cd /work/launchpad-t3 && NO_COLOR=1 /opt/rlocal/bin/rlocal check --json");
});

test("a fork's state comes from its own bring-up", () => {
  assert.equal(forkState({ created: false }).state, "forking");
  assert.equal(forkState({ created: true }).state, "starting");
  assert.deepEqual([forkState({ created: true, log: "Build\n" }).state, forkState({ created: true, log: "Build\n" }).detail], ["starting", "building"]);
  assert.deepEqual([forkState({ created: true, log: "Ready in 38.4s\n", exitCode: 0 }).state, forkState({ created: true, log: "Ready in 38.4s\n", exitCode: 0 }).detail], ["ready", "ready in 38.4s"]);
  assert.equal(forkState({ created: true, log: "Start\n  ✗  api  healthcheck failed\n", exitCode: 1 }).state, "failed");
  assert.equal(forkState({ created: true, log: "", exitCode: 0, gone: true }).state, "gone");
});

test("output that comes back from a sandbox has URL passwords masked by shape", () => {
  assert.equal(maskUrlPasswords("connecting to postgresql://postgres:hunter2secret@db.railway.internal:5432/railway ok"), "connecting to postgresql://postgres:•••••@db.railway.internal:5432/railway ok");
  assert.equal(maskUrlPasswords("GET https://api-abc.up.railway-develop.app/health 200"), "GET https://api-abc.up.railway-develop.app/health 200");
  assert.equal(maskUrlPasswords("redis://default:pw123456@cache:6379"), "redis://default:•••••@cache:6379");
});

test("sandbox canvases: where it runs, the HTTPS address, no addresses of this machine, and what the view passes back", () => {
  const ready = scene("sandbox-ready");
  assert.deepEqual([ready.target, ready.mode, ready.refresh], ["sandbox", "ready", { target: "sandbox" }]);
  assert.equal(node(ready, "api").url, "https://api-7187d3a0d37b9e74.up.railway-develop.app");
  assert.equal(node(ready, "db").tcp, undefined); // localhost:5432 would be this machine, not the sandbox.
  assert.equal(node(ready, "uploads").url, undefined);
  assert.deepEqual(node(ready, "db").volumes.map(volume => [volume.source, volume.forkOf]), [["fork", "the environment's db volume"]]);
  const words = describeCanvas(ready);
  assert.match(words, /Runs in sandbox 8dac5221-45df-4de6-90b4-f14fe97fa076 \(4 vCPU \/ 7\.7 GB, us-west2, Railway's development environment\)/);
  assert.match(words, /data: db runs on a copy-on-write fork of the environment's db volume, mounted at \/data\/db, with the credentials that data was created with \(POSTGRES_PASSWORD\)/);
  assert.match(words, /preview: api https:\/\/api-7187d3a0d37b9e74\.up\.railway-develop\.app/);
  assert.match(words, /dashboard panel: https:\/\/railway-develop\.com\/project\//);
  const lean = leanStatus(ready) as any;
  assert.deepEqual([lean.target, lean.sandbox.size, lean.sandbox.previews[0].name], ["sandbox", "4 vCPU / 7.7 GB", "api"]);
  assert.equal(scene("status-ready").target, "local");
  assert.equal(scene("status-ready").sandbox, undefined);
  const creating = scene("sandbox-creating");
  assert.match(describeCanvas(creating), /being created/);
  assert.match(describeCanvas(creating), /up job .*creating the sandbox/);
  assert.match(describeSandbox(sandboxFacts("running", { label: "try-1" })), /\(fork "try-1"\)/);
});

test("the fork tool draws the tree and tells the model so; status lists each fork with its address", () => {
  assert.ok(framed("railway_fork") && FRAME_TOOLS.includes("railway_fork" as never));
  const forking = scene("forks-forking");
  assert.deepEqual([forking.mode, forking.refresh], ["forks", { target: "sandbox", forks: true }]);
  assert.match(onScreen("railway_fork", "forks"), /fork tree/);
  const words = describeCanvas(forking);
  assert.match(words, /Forks of sandbox 8dac5221-45df-4de6-90b4-f14fe97fa076: 3\./);
  assert.match(words, /try-index-1 {2}READY {2}https:\/\/api-0c41be77a2d91f03\.up\.railway-develop\.app/);
  assert.match(words, /try-index-3 {2}FORKING/);
  assert.deepEqual((leanStatus(forking) as any).forks.map((fork: any) => fork.state), ["ready", "starting", "forking"]);
  // A status that draws no frame carries what sets each fork apart with its row (the code line read from the sandboxes' own repositories), and when the tree was read.
  const told = { ...scene("forks-forking"), forkTree: forkTreeFixture(["ready", "ready"]) };
  const leanForks = leanStatus(told) as any;
  assert.equal(leanForks.forks[1].differs[0], "code differs from base: launchpad-try-2 at 4c1d9e2, base at 9a0b7f3; 2 uncommitted files here");
  assert.equal(leanForks.forksReadAt, told.capturedAt);
  assert.equal((leanStatus(scene("status-ready")) as any).forksReadAt, undefined);
  assert.equal(forkTreeFixture(["ready", "ready"]).forks[1]!.differs[0], "code differs from base: launchpad-try-2 at 4c1d9e2, base at 9a0b7f3; 2 uncommitted files here");
});

test("the app draws the sandbox strip, the fork tree and passes its place back when it refreshes", () => {
  const page = appDocument();
  for (const marker of ["data-sandbox=", "data-sandbox-steps", "data-fork=", "data-panel=", "Open in dashboard", "data.refresh", "forks: true", "data-lead"]) assert.ok(page.includes(marker), marker);
});

test("in a sandbox nothing is drawn as building before the sandbox exists and the tree is in it", () => {
  const creating = scene("sandbox-creating");
  assert.deepEqual([node(creating, "api").state, node(creating, "api").status.label, node(creating, "api").stages!.map(step => step.state).join(",")], ["starting", "Queued", "todo,todo,todo"]);
  assert.equal(node(scene("sandbox-building"), "api").status.label, "Building");
  assert.equal(node(scene("up-starting"), "api").status.label, "Building"); // On this machine the build starts at once.
});

import { mkdirSync as mk, mkdtempSync as mkTemp, rmSync as rm, writeFileSync as put } from "node:fs";
import { spawnSync as run } from "node:child_process";
import { tmpdir as tmp } from "node:os";
import { manifestOf as sentTo, treeArchive } from "../src/sandbox.ts";
import { dropSeedRefs, makeSeed, secretUntracked } from "../src/seed.ts";

test("a whole-tree sync to a sandbox never carries a .env, a private key or the agent's configuration; rlocal's own local.env goes", () => {
  const root = mkTemp(join(tmp(), "rlocal-upload-"));
  try {
    for (const [path, body] of Object.entries({
      "src/app.ts": "export {}\n", ".env": "SECRET=1\n", ".env.production": "SECRET=2\n", "apps/api/.env.local": "SECRET=3\n", ".env.example": "SECRET=\n",
      "deploy/id_rsa": "-----BEGIN OPENSSH PRIVATE KEY-----\n", "certs/server.key": "k\n", "certs/server.pem": "p\n", ".railway/railway.ts": "export default 1\n",
      ".railway/local.env": "PAYMENTS_API_KEY=x\n", ".railway/local/state.json": "{}\n", ".mcp.json": "{}\n", ".claude/settings.local.json": "{}\n", "node_modules/x/index.js": "\n", ".gitignore": "ignored.txt\n", "ignored.txt": "\n",
    })) {
      mk(join(root, path, ".."), { recursive: true });
      put(join(root, path), body);
    }
    const excludes = ["node_modules", "./.git", ".railway/local", "__pycache__", ".venv", "./.mcp.json", "./.claude"];
    assert.deepEqual(Object.keys(sentTo(root, excludes)).sort(), [".env.example", ".gitignore", ".railway/local.env", ".railway/railway.ts", "src/app.ts"]);
    // And the archive itself, as tar lists it: nothing tar found on its own.
    const listed = run("tar", ["-tzf", "-"], { input: treeArchive(root, excludes), encoding: "utf8" }).stdout.split("\n").filter(Boolean).map(name => name.replace(/^\.\//, "")).sort();
    assert.deepEqual(listed, [".env.example", ".gitignore", ".railway/local.env", ".railway/railway.ts", "src/app.ts"]);
    // The workspace path sends no tree: a sandbox gets the SEED (src/seed.ts), a bundle of the checkout's commit and of
    // what is uncommitted in it. The same files, in a repository with one commit and everything else uncommitted; what
    // the bundle holds is read back out of the bundle itself, in a repository that has nothing else.
    const git = (cwd: string, ...args: string[]): string => {
      const ran = run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
      assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
      return ran.stdout;
    };
    // A private key by its content: the seed leaves a *.pem or *.key out only when it holds one (secretUntracked).
    put(join(root, "certs/real.key"), "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n");
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "src/app.ts", ".gitignore");
    git(root, "commit", "-q", "-m", "first");
    const seed = makeSeed(root);
    const far = mkTemp(join(tmp(), "rlocal-seed-read-"));
    try {
      git(far, "init", "-q");
      git(far, "fetch", "-q", seed.file, seed.refs.work);
      const carried = git(far, "ls-tree", "-r", "--name-only", "FETCH_HEAD").split("\n").filter(Boolean).sort();
      // No .env of any kind (rlocal's own local.env included: nothing of this machine's values travels in a seed), no
      // private key, nothing of the agent's configuration, nothing of rlocal's state, nothing ignored.
      assert.deepEqual(carried, [".env.example", ".gitignore", ".railway/railway.ts", "certs/server.key", "certs/server.pem", "src/app.ts"]);
      for (const path of [".env", ".env.production", "apps/api/.env.local", ".railway/local.env", "deploy/id_rsa", "certs/real.key"]) {
        assert.ok(secretUntracked(root, path), `${path} is a secret to the seed`);
        assert.ok(seed.leftOut.includes(path) && !carried.includes(path), `${path} is left out of the seed, and named`);
      }
      // A certificate that holds no private key travels (the one change the seed makes to the old rule).
      assert.ok(!secretUntracked(root, "certs/server.pem") && !seed.leftOut.includes("certs/server.pem"));
      assert.ok(!carried.some(path => path === ".mcp.json" || path.startsWith(".claude/") || path.startsWith(".railway/local/")));
      // By content too: no secret value is in any file of what was fetched.
      assert.equal(run("git", ["grep", "-c", "-e", "SECRET=[0-9]", "-e", "PRIVATE KEY", "-e", "PAYMENTS_API_KEY", "FETCH_HEAD"], { cwd: far, encoding: "utf8" }).stdout, "");
    } finally {
      dropSeedRefs(root, seed.refs);
      seed.dispose();
      rm(far, { recursive: true, force: true });
    }
  } finally {
    rm(root, { recursive: true, force: true });
  }
});

test("the server lists railway_run, and it is a text tool that may change things", async () => {
  const { createServer } = await import("../mcp/server.ts");
  // The default is the workspace path: railway_run takes a command with nothing else required, and the list holds the workspace tools.
  {
    const handlers = (createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
    const { tools } = await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {});
    const run = tools.find((tool: any) => tool.name === "railway_run");
    assert.deepEqual([run.inputSchema.required, run.annotations.readOnlyHint, run._meta], [[], false, undefined]);
    assert.equal(framed("railway_run"), false);
    for (const name of ["railway_read", "railway_search", "railway_list", "railway_edit", "railway_write", "railway_open", "railway_ship"]) assert.ok(tools.some((tool: any) => tool.name === name), name);
  }
});

// ---- templates: a sandbox saved by name, and started from again -----------------

import { templateName } from "../src/raildev.ts";
import { describeTemplate, withoutMounts } from "../src/sandbox.ts";
import { dataOrigin, templateLines } from "../mcp/remote.ts";

test("a template start asks the platform for the checkpoint by name, and never names volumes, a source or a region", () => {
  const input = sandboxCreateInput({ environmentId: "e", template: " pinned-posts ", idleTimeoutMinutes: 90, domains: [{ prefix: "api", port: 8102 }], resources: { cpu: 4, memoryGB: 8 }, region: "us-west2" });
  assert.deepEqual(input, { environmentId: "e", networkIsolation: "PRIVATE", idleTimeoutMinutes: 90, publicDomains: [{ prefix: "api", port: 8102 }], resources: { cpu: 4, memoryGB: 8 }, template: { name: "pinned-posts" } });
  assert.throws(() => sandboxCreateInput({ environmentId: "e", template: "t", volumes: [{ volumeInstanceId: "v", mountPath: "/data/db" }] }), /carries the volumes it was saved with/);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", template: "t", sourceSandboxId: "s" }), /not both/);
  assert.throws(() => sandboxCreateInput({ environmentId: "e", template: "  " }), /needs a name/);
  // Without a template nothing changes.
  assert.equal("template" in sandboxCreateInput({ environmentId: "e" }), false);
});

test("a template's name is something a person can type, and never the platform's own kind of key", () => {
  assert.equal(templateName(" pinned-posts "), "pinned-posts");
  assert.equal(templateName("v1.2_ok"), "v1.2_ok");
  for (const bad of ["", "two words", "-leading", "a/b", "x".repeat(64), "$(rm)"]) assert.throws(() => templateName(bad), /cannot name a template/, bad);
  assert.throws(() => templateName("a".repeat(63) + "b"), /cannot name a template/);
  // 64 hex digits is how the platform names a built template; the length rule already refuses it.
  assert.throws(() => templateName("0123456789abcdef".repeat(4)), /cannot name a template|64-character/);
});

test("a template remembers the slice and leaves the mounts to the sandbox that starts from it", () => {
  assert.deepEqual(withoutMounts(["--mount", "db=/data/db", "--only", "api", "--mount=cache=/data/cache", "--image", "web=x"]), ["--only", "api", "--image", "web=x"]);
  assert.deepEqual(withoutMounts([]), []);
  assert.equal(describeTemplate({ upArgs: ["--only", "api,web"], volumes: { db: { mountPath: "/data/db", source: "v", service: "db", credentials: [] } } }), "slice api, web, with its own copy of the data of db");
  assert.equal(describeTemplate({ upArgs: [] }), "the whole project, no data volumes");
  assert.deepEqual(sliceOfArgs(withoutMounts(["--mount", "db=/data/db", "--only", "api"])), { only: ["api"] });
});

test("starting from a template: the command line, the lines it prints, and what the model is told", () => {
  const options = toOptions({ only: ["api"] }, { cwd: "/x" });
  const args = toSandboxUpArgs(options, { backend: "raildev", project: "p", environment: "e", template: "pinned-posts" });
  assert.deepEqual(args.slice(0, 12), ["sandbox", "up", "--target", "raildev", "--idle-minutes", "120", "--railway-project", "p", "--railway-environment", "e", "--from-template", "pinned-posts"]);
  assert.ok(!args.includes("--volume"));
  const log = [
    "✓ sandbox 5b33c24a-c32b running in us-west1 after 14.2s, 4 vCPU / 7.7 GB, 4 domains published",
    "✓ started from template pinned-posts (saved 2026-12-05 04:14 UTC from sandbox 300521d0): its disk, with the images already built there",
    "✓ volume db forked from the template's copy of the data, mounted at /data/db; this sandbox's own fork, writes stay in it",
    "✓ synced rlocal (no changes) in 3.1s",
    "✓ db uses the credentials its data was created with (POSTGRES_PASSWORD, from the environment; values not shown)",
    "  running rlocal up inside the sandbox",
  ].join("\n");
  const progress = parseSandboxLog(log);
  assert.equal(progress.template, "pinned-posts");
  assert.deepEqual([progress.id, progress.volumes, progress.inside, progress.credentials.db], ["5b33c24a-c32b", ["db"], true, ["POSTGRES_PASSWORD"]]);
  assert.equal(parseSandboxLog("✓ volume db forked from the environment, mounted at /data/db; writes stay in the sandbox\n").template, undefined);
  const view = sandboxFacts("running", { template: "pinned-posts", volumes: [{ name: "db", mountPath: "/data/db", credentials: ["POSTGRES_PASSWORD"] }] });
  const words = describeSandbox(view);
  assert.match(words, /started from the saved template "pinned-posts"/);
  assert.match(words, /db runs on a copy-on-write fork of the db data saved in template "pinned-posts"/);
  assert.doesNotMatch(describeSandbox(sandboxFacts("running", { volumes: [{ name: "db", mountPath: "/data/db", credentials: [] }] })), /template/);
  // An automatic template is a disk taken for its images: the volumes are fresh forks of the environment's, and the data line says so
  // (found live on 12-07: it said "the db data saved in template … not the environment's rows now" of a fork of production's volume).
  const automatic = describeSandbox(sandboxFacts("running", { template: "auto-launchpad-dabd9526-173cc421", environmentData: true, volumes: [{ name: "db", mountPath: "/data/db", credentials: ["POSTGRES_PASSWORD"] }] }));
  assert.match(automatic, /started from the saved template "auto-launchpad-dabd9526-173cc421"/);
  assert.match(automatic, /db runs on a copy-on-write fork of the environment's db volume as it was when this sandbox was created \(nothing of the data is the template's\), mounted at \/data\/db, with the credentials that data was created with \(POSTGRES_PASSWORD\)/);
  assert.doesNotMatch(automatic, /data saved in template|not the environment's rows now/);
  {
    const site = { stateDir: mkdtempSync(join(tmpdir(), "rlocal-data-line-")) } as never;
    const fromEnvironment = { id: "box", domains: {}, template: "auto-launchpad-dabd9526-173cc421", environmentData: true as const, createdAt: "2026-12-07T08:00:00.000Z", volumes: { db: { mountPath: "/data/db", source: "vi-production-db", service: "db", credentials: [] } } };
    assert.deepEqual(dataOrigin(site, fromEnvironment), { forkedAt: "2026-12-07T08:00:00.000Z" });
    // The template's own data (a named template, or --template-data): the save is the origin, as before.
    const { environmentData: _dropped, ...fromTemplate } = fromEnvironment;
    assert.equal(dataOrigin(site, { ...fromTemplate, template: "pinned-posts" }).save, "pinned-posts");
    // The record says which it is, at the start: only a template start whose volumes were forked from the environment is marked.
    const source = readFileSync(join(import.meta.dirname, "..", "src", "sandbox.ts"), "utf8");
    assert.match(source, /environmentData = Boolean\(template\) && volumes\.length > 0 && !templatesData;/);
    assert.match(source, /\.\.\.\(environmentData \? \{ environmentData: true as const \} : \{\}\),/);
  }
  assert.deepEqual(templateLines([{ name: "pinned-posts", savedAt: "2026-12-05T04:14:09.000Z", what: "slice api, with its own copy of the data of db" }]), ['  "pinned-posts" (saved 2026-12-05 04:14 UTC: slice api, with its own copy of the data of db)']);
});

test("the server offers railway_save, a template on railway_up and a template to delete on railway_down", async () => {
  const { createServer, callTool } = await import("../mcp/server.ts");
  const handlers = (createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
  const { tools } = await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {});
  const save = tools.find((tool: any) => tool.name === "railway_save");
  assert.deepEqual([save.inputSchema.required, save.annotations.readOnlyHint, save.annotations.destructiveHint, save._meta], [["name"], false, false, undefined]);
  assert.equal(framed("railway_save"), false);
  const up = tools.find((tool: any) => tool.name === "railway_up");
  assert.equal(up.inputSchema.properties.template.type, "string");
  assert.match(up.description, /template="<name>"/);
  assert.equal(tools.find((tool: any) => tool.name === "railway_down").inputSchema.properties.template.type, "string");
  // On this machine there is nothing to save: the refusal says where a template comes from.
  const previous = process.env.RAILWAY_MCP_TARGET;
  delete process.env.RAILWAY_MCP_TARGET;
  try {
    // A checkout with no sandbox on any record (a new one: the demo's own directory holds whatever this machine last ran there,
    // and a call that names no target follows a sandbox the checkout has on record).
    const fresh = mkTemp(join(tmp(), "rlocal-nothing-to-save-"));
    mk(join(fresh, ".railway"), { recursive: true });
    put(join(fresh, ".railway", "railway.ts"), "export default {};\n");
    try {
      const refused = await callTool("railway_save", { cwd: fresh, name: "x", instance: "no-such-copy" });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0]!.text, /Only a sandbox can be saved as a template/);
    } finally {
      rm(fresh, { recursive: true, force: true });
    }
  } finally {
    if (previous !== undefined) process.env.RAILWAY_MCP_TARGET = previous;
  }
});

test("the skill says when to save a template and when to start from one, and no longer calls it unavailable", () => {
  const skill = readFileSync(join(import.meta.dirname, "..", "mcp", "skill", "railway", "SKILL.md"), "utf8");
  assert.match(skill, /\*\*Templates\.\*\* A sandbox can be saved under a name/);
  const more = readFileSync(join(import.meta.dirname, "..", "mcp", "skill", "railway", "references", "templates.md"), "utf8");
  assert.match(skill, /`references\/templates\.md`/);
  for (const heading of ["## When to save", "## When to start from one", "## When not to", "## Deleting"]) assert.ok(more.includes(heading), heading);
  assert.doesNotMatch(more, /railway_[a-z]+/, "tools are named only in SKILL.md's reference section");
  assert.match(skill, /\| Save as a template \| `railway_save` \|/);
  assert.match(skill, /`template: "<name>"` instead of `volumes`/);
  assert.doesNotMatch(skill, /Saving a set-up sandbox as a template to start from later/);
  // Tools are named only in the reference section.
  assert.ok(skill.indexOf("railway_save") > skill.indexOf("## Tool reference"));
});

test("a wiring probe that Docker could not run reports Docker's reason, not its pointer to --help", async () => {
  const { lastWord } = await import("../src/check.ts");
  assert.equal(lastWord("Unable to find image 'busybox:1.36' locally\ndocker: Error response from daemon: Get \"https://registry-1.docker.io/v2/\": net/http: TLS handshake timeout\n\nRun 'docker run --help' for more information\n"), 'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout');
  assert.equal(lastWord("docker: Error response from daemon: network launchpad_default not found.\nSee 'docker run --help'.\n"), "Error response from daemon: network launchpad_default not found.");
  assert.equal(lastWord("nc: bad address 'api.railway.internal'\n"), "nc: bad address 'api.railway.internal'");
  assert.equal(lastWord(""), "");
});

test("a build is tried once more only when the builder itself went away", async () => {
  const { builderWentAway } = await import("../src/build.ts");
  assert.ok(builderWentAway("#2 CACHED\nERROR: failed to build: failed to solve: frontend grpc server closed unexpectedly\n"));
  assert.ok(builderWentAway("ERROR: failed to build: failed to run Build function: frontend grpc server closed unexpectedly\n"));
  assert.ok(!builderWentAway('error: Could not resolve: "./handle.ts"\nERROR: failed to build: failed to solve: process "bun run build" did not complete successfully: exit code: 1\n'));
  assert.ok(!builderWentAway(""));
});

// ---- working n ways at once: fork fan-out, a sweep, keep one -------------------------

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { MAX_FORKS, forkLabels, forkUpArgs, toSandboxSize } from "../src/sandbox.ts";
import { FORK_BUSY } from "../src/raildev.ts";
import { MOUNTED_COMMAND, assign, dataTruth, dataTruthLine, dataTruthShort, describeSweep, measured, provedOnSaid, outputTail, parseMounted, productionLine, reportLine, verdictOf as sweepVerdict } from "../mcp/fanout.ts";
import { Unreachable, cancelUp, forksInFlight, readJob as readSandboxJob } from "../mcp/remote.ts";
import { sweepTreeFixture } from "./mcp/fixtures.ts";

test("starting a fork again never drops its data mounts, whatever slice the call names (the wrong-data bug of tracker O3 run 5)", () => {
  const saved = { volumes: { db: { mountPath: "/data/db", source: "v1", service: "db", credentials: [] } }, upArgs: ["--mount", "db=/data/db", "--only", "api", "--no-watch"] };
  // The MCP server sends the slice with every start: that used to REPLACE the recorded arguments, mounts and all,
  // and rlocal inside then put db on a new empty Docker volume.
  assert.deepEqual(forkUpArgs(saved, ["--only", "api", "--no-watch"]), ["--mount", "db=/data/db", "--only", "api", "--no-watch"]);
  assert.deepEqual(forkUpArgs(saved, ["--only", "api,web"]), ["--mount", "db=/data/db", "--only", "api,web"]);
  // No slice named: the slice the base runs, and still the mounts.
  assert.deepEqual(forkUpArgs(saved, []), ["--mount", "db=/data/db", "--only", "api", "--no-watch"]);
  assert.deepEqual(forkUpArgs(saved, ["--no-watch"]), ["--mount", "db=/data/db", "--only", "api", "--no-watch"]);
  // A mount the caller names for a fork is not theirs to choose: the record's wins, once.
  assert.deepEqual(forkUpArgs(saved, ["--mount", "db=/tmp/elsewhere", "--only", "api"]), ["--mount", "db=/data/db", "--only", "api"]);
  // Two volumes, both carried.
  assert.deepEqual(forkUpArgs({ volumes: { db: { mountPath: "/data/db" }, cache: { mountPath: "/data/cache" } } as any, upArgs: [] }, ["--only", "api"]).filter(arg => arg.includes("=")), ["db=/data/db", "cache=/data/cache"]);
});

test("the PRODUCTION line claims only what was read or tried in the sandbox, and says the opposite, loudly, when production is reachable", () => {
  const mountedWith = (guard: string) => parseMounted(`__ct|launchpad|db|bind>/data/db>/var/lib/postgresql/data;\n__mp|/data/db\n${guard}\n__mounted_done\n`, "launchpad");
  const fork = [{ service: "db", on: "fork" as const, mountPath: "/data/db", of: "the environment's db volume", source: "9f2c1d00-aaaa-4bbb-8ccc-000000000001", forkedAt: "2026-12-05T07:10:44.000Z" }];
  // What the sandbox prints: on a private network (1), both ranges rejected (2), nothing attached.
  const on = mountedWith("__guard|1|2|")!.guard;
  assert.deepEqual(on, { state: "on", attached: [] });
  assert.equal(
    productionLine(fork, on),
    "PRODUCTION UNTOUCHED, and how that is known: db's data here is a copy-on-write fork of volume instance 9f2c1d00-aaaa-4bbb-8ccc-000000000001, forked 2026-12-05 07:10 UTC: writes land in the fork, never in the source volume. This sandbox cannot reach the environment's services: its network guard rejects every new connection to the environment's private network (read from the sandbox's kernel just now); railway_check tries production's own addresses from here and reports it as a check.",
  );
  // After railway_check: the passed check is quoted, so the claim is the check's.
  const rows = [
    { group: "Isolation", ok: true, what: "network guard", detail: "new connections to the private network are rejected" },
    { group: "Isolation", ok: true, what: "2 private addresses", detail: "refused from the machine and from the slice's network: api 10.254.1.2:8102, db fd12::9:5432" },
  ];
  assert.match(productionLine(fork, on, rows), /^PRODUCTION UNTOUCHED.*and this check tried production's own addresses from here \(refused from the machine and from the slice's network: api 10\.254\.1\.2:8102, db fd12::9:5432\)\.$/);
  // No fork: nothing is said about data, only about the network.
  assert.match(productionLine([{ service: "db", on: "new" }], on), /^PRODUCTION UNTOUCHED, and how that is known: This sandbox cannot reach/);
  // An ISOLATED sandbox is not on the network at all.
  assert.deepEqual(mountedWith("__guard|0|0|")!.guard, { state: "none", attached: [] });
  assert.match(productionLine(fork, { state: "none", attached: [] }), /This sandbox is not on the environment's private network/);

  // The opposite, loudly: attached, unguarded, or a failed isolation check. None of them says "untouched" as a claim.
  const attached = mountedWith("__guard|1|2|db,")!.guard;
  assert.deepEqual(attached, { state: "on", attached: ["db"] });
  assert.match(productionLine(fork, attached), /^PRODUCTION IS REACHABLE FROM THIS SANDBOX: it is ATTACHED to the environment's real db \(--attach-private-network\).*a write there is real\. Do NOT say production is untouched\.$/);
  const open = mountedWith("__guard|1|0|")!.guard;
  assert.equal(open!.state, "open");
  assert.match(productionLine(fork, open), /^PRODUCTION IS REACHABLE FROM THIS SANDBOX: it is on the environment's private network with no network guard.*Do NOT say production is untouched/);
  assert.match(productionLine(fork, on, [{ group: "Isolation", ok: false, what: "1 private address", detail: "REACHABLE: 10.254.1.2:5432 from a container" }]), /^PRODUCTION MAY BE REACHABLE FROM THIS SANDBOX: 1 private address: REACHABLE: 10\.254\.1\.2:5432 from a container\. Do NOT say production is untouched\.$/);
  for (const loud of [productionLine(fork, attached), productionLine(fork, open)]) assert.doesNotMatch(loud, /PRODUCTION UNTOUCHED/);
  // Not asked, or an answer that cannot be read, is not a pass.
  assert.equal(mountedWith("")!.guard, undefined);
  assert.equal(mountedWith("__guard|||")!.guard, undefined);
  assert.equal(productionLine(fork, undefined), "PRODUCTION: not verified just now (the sandbox could not be asked whether its network guard is in place).");
  // The command that asks is part of what every sandbox result runs.
  assert.match(MOUNTED_COMMAND, /__guard\|.*nft list table inet rlocal_guard.*__mounted_done/);
  // The verdict of a check with isolation rows says so in its one line.
  assert.equal(verdictOf([{ group: "Reference", ok: true }, { group: "Isolation", ok: true }, { group: "Isolation", ok: true }] as never), "Wiring verified: 1 reference; production unreachable from here (2 isolation checks)");
});

test("the DATA line is what the sandbox says is mounted, not what the record hoped", () => {
  const inspect = (db: string) => `__ct|launchpad|api|\n__ct|launchpad|db|${db}\n__ct|other|db|bind>/data/db>/var/lib/postgresql/data;\n__mp|/data/db\n__mounted_done\n`;
  const stateful = [{ name: "db", key: "db" }];
  const of = (name: string) => `the environment's ${name} volume`;
  const wanted = { db: { mountPath: "/data/db" } };
  // On the fork: a bind mount from the fork's directory, and that directory is a mounted volume.
  const good = dataTruth(stateful, wanted, of, parseMounted(inspect("bind>/data/db>/var/lib/postgresql/data;"), "launchpad"));
  assert.deepEqual(good, [{ service: "db", on: "fork", mountPath: "/data/db", of: "the environment's db volume" }]);
  // data-line-says-when: never "real rows" alone. With no time on record it says so; with one, "as of" it; from a save, the save and its time.
  assert.match(dataTruthLine(good), /^DATA: db = fork of the environment's db volume \(the environment's real rows as of when this sandbox forked them \(the time is not recorded here\); rows written to the environment since are not here; checked in the sandbox/);
  assert.match(dataTruthLine([{ ...good[0]!, forkedAt: "2026-12-06T12:40:11.000Z" }]), /\(the environment's real rows as of 2026-12-06 12:40 UTC, when this sandbox forked them; rows written to the environment since are not here; checked/);
  const fromSave = dataTruthLine([{ ...good[0]!, of: "the db data saved in template before-migration", save: "before-migration", savedAt: "2026-12-01T09:00:00.000Z" }]);
  assert.match(fromSave, /^DATA: db = fork of the db data saved in template before-migration \(rows as of the save "before-migration", taken 2026-12-01 09:00 UTC: .* NOT the environment's rows now; checked/);
  assert.doesNotMatch(fromSave, /real rows/);
  assert.match(dataTruthLine([{ ...good[0]!, save: "s" }]), /rows as of the save "s", whose time is not known here/);
  assert.match(dataTruthLine([{ ...good[0]!, of: "base's db data", ofBase: true }]), /\(the base sandbox's rows as of the moment this fork was made, when this fork was made; checked/);
  // railway_ship's proof line: the migration was proved on rows as of that time.
  assert.equal(provedOnSaid([]), "");
  assert.equal(provedOnSaid([{ service: "db", forkedAt: "2026-12-06T12:40:11.000Z" }]), "What the verified check ran on: db = the environment's real rows as of 2026-12-06 12:40 UTC, when this sandbox forked them; rows written to the environment since are not here. A migration or a query proved there is proved on rows AS OF THAT TIME, not on rows written to the environment since: say that time with the result, never \"real rows\" alone.");
  assert.match(provedOnSaid([{ service: "db", save: "before-migration", savedAt: "2026-12-01T09:00:00.000Z" }]), /^What the verified check ran on: db = rows as of the save "before-migration", taken 2026-12-01 09:00 UTC: /);
  assert.match(dataTruthShort(good), /db is a fork of the environment's db volume \(checked: mounted from \/data\/db\)/);
  // The bug: the fork is mounted in the sandbox, but the service runs on a Docker volume of its own.
  const wrong = dataTruth(stateful, wanted, of, parseMounted(inspect("volume>/var/lib/docker/volumes/launchpad_db-data/_data>/var/lib/postgresql/data;"), "launchpad"));
  assert.equal(wrong[0]!.on, "new");
  assert.match(dataTruthLine(wrong), /db = NEW EMPTY volume, NOT THE REAL DATA.*STOP: db should be on forked data and is not\. Nothing measured here holds/);
  assert.doesNotMatch(dataTruthLine(wrong), /real rows/);
  assert.match(dataTruthShort(wrong), /db is on a NEW EMPTY volume, NOT the fork mounted at \/data\/db/);
  // The directory is there but nothing is mounted on it (a volume that did not attach): not real data either.
  const unmounted = dataTruth(stateful, wanted, of, parseMounted(inspect("bind>/data/db>/var/lib/postgresql/data;").replace("__mp|/data/db\n", ""), "launchpad"));
  assert.equal(unmounted[0]!.on, "unmounted");
  assert.match(dataTruthLine(unmounted), /NOT THE REAL DATA.*no volume is mounted there/);
  // The sandbox could not be asked: said, never assumed either way.
  assert.equal(parseMounted("Failed to fetch: error decoding response body", "launchpad"), undefined);
  assert.match(dataTruthLine(dataTruth(stateful, wanted, of, undefined)), /NOT VERIFIED just now/);
  // No fork asked for: plainly a new volume. Another project's container with the same service name is not ours.
  assert.match(dataTruthLine(dataTruth(stateful, {}, of, parseMounted(inspect("volume>x>y;"), "launchpad"))), /db = NEW EMPTY volume \(not the environment's data\)/);
  assert.equal(dataTruth(stateful, wanted, of, parseMounted("__ct|other|db|bind>/data/db>/x;\n__mounted_done", "launchpad"))[0]!.on, "stopped");
});

test("a fork still being brought up by railway_fork reads as a start in flight, and is never cancelled on its own", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-forks-"));
  const site = { stateDir, root: stateDir, slug: "launchpad", remoteProject: "launchpad" } as any;
  mkdirSync(join(stateDir, "mcp", "forks"), { recursive: true });
  const write = (label: string, progress: object) => writeFileSync(join(stateDir, "mcp", "forks", `fork-${label}.json`), JSON.stringify({ label, requestedAt: new Date(Date.now() - 20_000).toISOString(), ...progress }));
  write("a-1", { pid: process.pid, step: "starting", id: "sbx-1" });
  write("a-2", { pid: process.pid, step: "queued", busy: 2 });
  write("a-3", { pid: process.pid, step: "ready", id: "sbx-3", endedAt: new Date().toISOString() });
  write("a-4", { pid: 999_999_999, step: "booting", id: "sbx-4" });
  write("a-5", { pid: process.pid, step: "failed", error: "raildev GraphQL (200): no stacker has room", endedAt: new Date().toISOString() });
  writeFileSync(join(stateDir, "mcp", "forks", "fork-a-1.log"), "✓ synced rlocal (no changes) in 3.1s\n");
  // In flight: status says STARTING (not STOPPED), railway_up and railway_run wait instead of acting.
  const flying = readSandboxJob(site, "a-1")!;
  assert.deepEqual([flying.job.state, flying.file.shared, flying.job.sandbox?.inside], ["running", true, true]);
  assert.equal(readSandboxJob(site, "a-2")!.job.state, "running");
  assert.equal(cancelUp(site, "a-1"), false, "a bring-up that belongs to the whole fork job is not this fork's to kill");
  assert.equal(readSandboxJob(site, "a-3")!.job.state, "succeeded");
  // The job died with this fork half made: failed, in words.
  const dead = readSandboxJob(site, "a-4")!;
  assert.deepEqual([dead.job.state, dead.job.progress.error], ["failed", "the fork job ended before this fork was brought up"]);
  assert.equal(readSandboxJob(site, "a-5")!.job.progress.error, "raildev GraphQL (200): no stacker has room");
  assert.deepEqual(forksInFlight(site).map(entry => entry.label), ["a-1", "a-2"]);
  // A later railway_up into the same fork is the newer job and wins.
  writeFileSync(join(stateDir, "mcp", "sandbox-up-a-3.json"), JSON.stringify({ id: "j1", pid: process.pid, startedAt: new Date().toISOString(), args: [], log: join(stateDir, "none.log"), exit: join(stateDir, "none.exit") }));
  assert.deepEqual([readSandboxJob(site, "a-3")!.job.state, readSandboxJob(site, "a-3")!.file.shared], ["running", undefined]);
  // The base is never read from a fork's progress.
  assert.equal(readSandboxJob(site), undefined);
});

test("forks are named up front: a count up to the limit, or one per name; nothing taken twice", () => {
  assert.equal(MAX_FORKS, 24);
  assert.deepEqual(forkLabels([], { count: 3, label: "a" }), ["a-1", "a-2", "a-3"]);
  assert.deepEqual(forkLabels(["a-1", "a-3"], { count: 3, label: "a" }), ["a-2", "a-4", "a-5"]);
  assert.deepEqual(forkLabels([], { count: 1, label: "Try Index" }), ["try-index"]);
  assert.equal(forkLabels([], { count: 20 }).length, 20);
  assert.equal(forkLabels([], { count: 24 }).at(-1), "fork-24");
  assert.throws(() => forkLabels([], { count: 25 }), /At most 24 forks are made at once; 25 were asked for/);
  assert.deepEqual(forkLabels(["x"], { labels: ["sweep-01-plain-index", "Sweep 02 lowercase"] }), ["sweep-01-plain-index", "sweep-02-lowercase"]);
  assert.throws(() => forkLabels(["x"], { labels: ["x", "y"] }), /A fork named "x" exists already/);
  assert.throws(() => forkLabels([], { labels: ["a", "A"] }), /Two forks would be named "a"/);
  assert.throws(() => forkLabels([], { labels: ["base"] }), /exists already/);
  assert.throws(() => forkLabels([], { labels: ["??"] }), /cannot be a fork's name/);
  // The platform's "nothing was made, ask again" answers, and nothing else.
  assert.ok(FORK_BUSY.test("raildev GraphQL (200): Another fork or checkpoint of this sandbox is in progress; try again."));
  assert.ok(FORK_BUSY.test("raildev GraphQL (200): Failed to create sandbox. Please try again."));
  assert.ok(!FORK_BUSY.test("raildev GraphQL (200): Sandbox limit reached for this environment"));
  assert.equal(toSandboxSize("small"), "small");
  assert.equal(toSandboxSize(undefined), undefined);
  assert.throws(() => toSandboxSize("huge"), /size must be one of "small" \(2 vCPU \/ 2 GB\), "medium" \(2 vCPU \/ 4 GB\), "large" \(4 vCPU \/ 8 GB\)/);
});

test("a command's output arrives whole: a long line is not cut (one line of JSON must parse)", () => {
  const json = JSON.stringify({ ok: true, acceptable: false, reasons: ["x".repeat(900)], rows: { users: 5000 }, pad: "y".repeat(700) });
  assert.ok(json.length > 1600);
  const tail = outputTail(`starting\n${json}\n`);
  assert.equal(JSON.parse(tail.split("\n").at(-1)!).acceptable, false);
  // Only the total is bounded, from the front.
  const many = outputTail(Array.from({ length: 500 }, (_unused, index) => `line ${index}`).join("\n"));
  assert.match(many, /^\(first 300 lines cut\)\nline 300\n/);
  const huge = outputTail(`${"a".repeat(30_000)}\nlast`, 200, 1000);
  assert.ok(huge.startsWith("(earlier output cut)\n") && huge.endsWith("\nlast") && huge.length < 1100);
});

test("a candidate's verdict keeps three things apart: the exit code, the measurement against the base, the command's own report", () => {
  const base = "users 5000\nposts 200000\nlikes 600000";
  // Fails on the real rows.
  const failed = sweepVerdict({ candidate: "01", exitCode: 1, output: 'error: could not create unique index "users_handle_lower_key"\n', ms: 96 });
  assert.deepEqual([failed.verdict, failed.label, failed.note], ["fail", "Failed", 'error: could not create unique index "users_handle_lower_key"']);
  // Goes green and loses rows: the measurement says so, with both numbers. Not a pass.
  const lossy = sweepVerdict({ candidate: "03", exitCode: 0, output: '{"ok":true,"acceptable":true,"duration_ms":2463}\n', measure: { base, now: "users 4996\nposts 199870\nlikes 600000" } });
  assert.deepEqual([lossy.verdict, lossy.label], ["warn", "Changed data"]);
  assert.equal(lossy.note, "users 5000 → 4996, posts 200000 → 199870");
  assert.deepEqual(lossy.changed, [{ name: "users", base: "5000", now: "4996" }, { name: "posts", base: "200000", now: "199870" }]);
  // Goes green, measurement unchanged, and its own report says no: quoted.
  const wrongOwner = sweepVerdict({ candidate: "08", exitCode: 0, output: `noise\n${JSON.stringify({ ok: true, acceptable: false, verdict: "applied, but not acceptable", reasons: ["4 original holders were renamed"], lock_ms: 26, duration_ms: 185 })}\n`, measure: { base, now: base } });
  assert.deepEqual([wrongOwner.verdict, wrongOwner.label, wrongOwner.note], ["warn", "Not acceptable", "4 original holders were renamed"]);
  assert.deepEqual(wrongOwner.numbers, [{ name: "lock_ms", value: "26" }, { name: "duration_ms", value: "185" }]);
  // A pass says what it was compared with.
  const pass = sweepVerdict({ candidate: "12", exitCode: 0, output: '{"ok":true,"acceptable":true,"lock_ms":48}\n', measure: { base, now: base } });
  assert.deepEqual([pass.verdict, pass.label, pass.note], ["pass", "Passed", "same as the base"]);
  // Passed, but the measurement could not be taken there; and no exit code at all: neither is a verdict on the candidate.
  assert.equal(sweepVerdict({ candidate: "x", exitCode: 0, output: "", measure: { base, now: undefined } }).verdict, "error");
  assert.deepEqual([sweepVerdict({ candidate: "x", exitCode: undefined, output: "" }).verdict, sweepVerdict({ candidate: "x", exitCode: undefined, output: "" }).label], ["error", "Did not finish"]);
  // A failing command's JSON reason beats its last line; a non-JSON last line is quoted as is.
  assert.equal(sweepVerdict({ candidate: "x", exitCode: 1, output: '{"ok":false,"error":"duplicate key (little_willow)"}' }).note, "duplicate key (little_willow)");
  assert.equal(reportLine("a\n{not json}\n"), undefined);
  assert.deepEqual(measured("users|5000\nposts = 200000\nchecksum: abc\n5000"), [{ name: "users", value: "5000" }, { name: "posts", value: "200000" }, { name: "checksum", value: "abc" }, { name: "line 4", value: "5000" }]);
});

test("a sweep deals candidates to forks (a fork named after one takes it), refuses when there are too few, and reads as a table", () => {
  assert.deepEqual(assign(["a", "b", "c"], ["f-1", "b", "f-2"]), [{ candidate: "a", fork: "f-1" }, { candidate: "b", fork: "b" }, { candidate: "c", fork: "f-2" }]);
  // Seen in a real thread: forks named "01-plain-index" for candidates named "sweep-01-plain-index". Each goes to its own.
  assert.deepEqual(assign(["sweep-01-plain-index", "sweep-02-lowercase-all", "sweep-03-delete-newer"], ["03-delete-newer", "01-plain-index", "02-lowercase-all"]).map(pair => pair.fork), ["01-plain-index", "02-lowercase-all", "03-delete-newer"]);
  // An ambiguous name decides nothing.
  assert.deepEqual(assign(["x-index", "y-index"], ["index", "other"]).map(pair => pair.fork), ["index", "other"]);
  assert.throws(() => assign(["a", "b", "c"], ["f-1"]), /There are 3 candidates and only 1 fork that are ready and unused\. Make 2 more with railway_fork \(count=2\)/);
  const tree = sweepTreeFixture("results");
  const rows = tree.forks.map(fork => ({ fork: fork.label, sandbox: fork.id, result: fork.result! }));
  const lines = describeSweep({ at: "", service: "api", command: "x {candidate}", measure: tree.sweep!.measure!, rows, wallMs: 17_000, sumMs: 140_400 });
  assert.equal(lines[0], "12 candidates, one per fork, all at once in 17.0 s (140.4 s of runs): 6 passed, 3 passed but should not ship, 3 failed.");
  assert.match(lines[3]!, /^  WARN  sweep-03-delete-newer +fork try-3 +Changed data \(exit 0, 3363 ms\): users 5000 → 4996, posts 200000 → 199870/);
  assert.match(lines[12]!, /^  PASS  sweep-12-rename-one-by-one +fork try-12 +Passed .*\[lock_ms=48 duration_ms=346\]$/);
  assert.match(lines.at(-1)!, /railway_down keep=<fork> keeps that fork and deletes the others/);
  assert.match(lines.join("\n"), /against the same in the base \(which nothing was run in\): users 5000, posts 200000/);
});

test("the fork tree carries each fork's result: the text for the agent, the lean status, and the dense view's data", () => {
  const results = scene("sweep-results");
  assert.equal(results.mode, "forks");
  assert.match(onScreen("railway_sweep", "forks"), /^On screen: the comparison/);
  const words = describeCanvas(results);
  assert.match(words, /try-3 +READY .*ran sweep-03-delete-newer: Changed data \(users 5000 → 4996/);
  // What all twelve share is said once, not twelve times.
  assert.equal(words.split("same code as base").length - 1, 1);
  assert.match(words, /every fork: same code as base; db: its own fork of base's data/);
  const lean = leanStatus(scene("sweep-kept")) as any;
  assert.equal(lean.forks.length, 12);
  assert.deepEqual([lean.forks[11].kept, lean.forks[11].ran, lean.forks[11].verdict, lean.forks[0].state], [true, "sweep-12-rename-one-by-one", "pass", "gone"]);
  assert.match(describeCanvas(scene("sweep-kept")), /try-12 +KEPT READY/);
  // The view: one line per fork past four forks or once there are results; twenty forks are a table.
  const app = readFileSync(join(import.meta.dirname, "..", "mcp", "app", "canvas.html"), "utf8");
  for (const marker of ["data-dense", "data-verdict", "data-candidate", "data-kept", "tree.forks.length > 4", 'data.tool === "railway_fork" || data.tool === "railway_sweep"']) assert.ok(app.includes(marker), marker);
});

test("the tools for n-way work: fork takes a count to the limit, names and a size; sweep is framed; down keeps one; up takes a size", async () => {
  const { createServer } = await import("../mcp/server.ts");
  const handlers = (createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
  const { tools } = await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {});
  const tool = (name: string) => tools.find((candidate: any) => candidate.name === name);
  assert.deepEqual(Object.keys(tool("railway_fork").inputSchema.properties).sort(), ["count", "cwd", "instance", "label", "labels", "sandbox", "size"]);
  assert.match(tool("railway_fork").inputSchema.properties.count.description, /1 to 24/);
  assert.deepEqual(tool("railway_fork").inputSchema.properties.size.enum, ["small", "medium", "large"]);
  const sweep = tool("railway_sweep");
  assert.deepEqual([sweep.inputSchema.required, sweep.annotations.destructiveHint, Boolean(sweep._meta?.ui)], [["service", "candidates"], true, true]);
  assert.deepEqual(Object.keys(sweep.inputSchema.properties).sort(), ["candidates", "command", "cwd", "instance", "measure", "measure_service", "question", "sandbox", "service", "timeout_seconds"]);
  assert.ok(framed("railway_sweep"));
  assert.ok("keep" in tool("railway_down").inputSchema.properties && "size" in tool("railway_up").inputSchema.properties);
  assert.deepEqual(toUpArgs(toOptions({ only: ["api"] }, defaults)).slice(1), ["--only", "api"]);
  const { toSandboxUpArgs } = await import("../mcp/model.ts");
  assert.ok(toSandboxUpArgs(toOptions({ only: ["api"] }, defaults), { backend: "raildev", size: "small" }).join(" ").includes("--size small --only api"));
  // A sandbox that cannot be asked is an error in its own words, never "stopped".
  assert.match(new Unreachable({ id: "abc", domains: {} }, "Failed to fetch: error decoding response body").message, /could not be asked what is running: Failed to fetch.*not the slice stopping: nothing is known to have stopped/);
});

test("a checkout has one sandbox: a start under another instance name is recognised, so it can be refused with the way to fork", async () => {
  const { sandboxStartedAs, writeTarget } = await import("../mcp/remote.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "rlocal-instance-"));
  try {
    assert.equal(sandboxStartedAs(dir, "lowercase"), undefined); // Nothing started yet.
    writeTarget(dir, "story", { target: "local" });
    assert.equal(sandboxStartedAs(dir, "lowercase"), undefined); // A local start is another matter.
    writeTarget(dir, "story", { target: "sandbox" });
    assert.equal(sandboxStartedAs(dir, "story"), undefined); // The same instance starts its own sandbox again.
    assert.equal(sandboxStartedAs(dir, "lowercase"), "story"); // Another name would land in story's sandbox.
    assert.equal(sandboxStartedAs(dir, undefined), "story");
    writeTarget(dir, undefined, { target: "sandbox" });
    assert.equal(sandboxStartedAs(dir, "lowercase"), "default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- speed: one exec per call, waiting on the event, the check that still stands ------------------------------------

import { logsScript, parseRun, runScript } from "../mcp/fanout.ts";
import { LOOK_COMMAND, feedFailures, nextChange, noteLook, pendingOf, settle } from "../mcp/remote.ts";
import type { Site } from "../mcp/remote.ts";

test("a command goes to the sandbox as ONE script: mounts, the container by its labels, the guard, the command, the measurement", () => {
  const script = runScript({ project: "launchpad", service: "api", command: "echo 'it''s'", guard: [{ service: "db", mountPath: "/data/db" }], measure: { service: "db", command: "psql -c 1" }, before: true, look: true });
  assert.ok(script.includes(MOUNTED_COMMAND), "the mounts are read in the same exec");
  assert.ok(script.startsWith("docker ps -a"), "and, when asked, every container");
  assert.match(script, /--filter label=com\.docker\.compose\.service=api --filter status=running/);
  assert.ok(script.indexOf("__guard_fail") < script.indexOf("__run_begin"), "the guard is decided before anything runs");
  assert.ok(script.indexOf("__pre_begin") < script.indexOf("__run_begin"), "the measurement runs first, and a failure stops there");
  assert.equal(run("sh", ["-n", "-c", script]).status, 0, "it is valid shell");
  assert.equal(run("sh", ["-n", "-c", logsScript("launchpad", "api", 60, "/work/x/build/api.log")]).status, 0);
});

test("the one script's answer is taken apart: container, exit code, output whole, measurement before and after", () => {
  const raw = ["__ct|launchpad|api|;", "__mounted_done", "__ct_name|launchpad-api-1", "__pre_begin", "users 5000", "", "__pexit:0", "__run_begin", "line one", '{"ok":true}', "", "__exit:0", "", "__measure_begin", "users 4999", "__mexit:0", ""].join("\n");
  const answer = parseRun(raw);
  assert.deepEqual({ running: answer.running, container: answer.container, exitCode: answer.exitCode }, { running: true, container: "launchpad-api-1", exitCode: 0 });
  assert.equal(answer.output.trim(), 'line one\n{"ok":true}');
  assert.deepEqual([answer.before?.exitCode, answer.before?.output.trim(), answer.measure?.exitCode, answer.measure?.output.trim()], [0, "users 5000", 0, "users 4999"]);
  // No container, a refused guard, a measurement that cannot run, a command cut short: none of them is an exit code.
  assert.equal(parseRun("__mounted_done\n__norun\n__ps_done\n").running, false);
  assert.deepEqual(parseRun("__mounted_done\n__ct_name|x\n__guard_fail|db\n").guardFailed, ["db"]);
  const refused = parseRun("__mounted_done\n__ct_name|x\n__pre_begin\npsql: error\n\n__pexit:2\n");
  assert.deepEqual([refused.before?.exitCode, refused.exitCode], [2, undefined]);
  assert.equal(parseRun("__mounted_done\n__ct_name|x\n__run_begin\nhalf").exitCode, undefined);
  assert.equal(parseRun("__mounted_done\n__ct_name|x\n__run_begin\nnope\n\n__exit:3\n").exitCode, 3);
});

const speedSite = (): Site => {
  const stateDir = mkdtempSync(join(tmpdir(), "mcp-speed-"));
  mkdirSync(join(stateDir, "mcp"), { recursive: true });
  return { evaluated: {} as never, root: stateDir, stateDir, slug: "launchpad", remoteProject: "launchpad" };
};

test("one look answers both what runs and what it has mounted", () => {
  assert.ok(LOOK_COMMAND.includes("__ps_done") && LOOK_COMMAND.includes(MOUNTED_COMMAND));
  const site = speedSite();
  const row = JSON.stringify({ ID: "1", Names: "launchpad-api-1", State: "running", Status: "Up 3 minutes (healthy)", Labels: "com.docker.compose.project=launchpad,com.docker.compose.service=api" });
  const look = noteLook(site, { id: "box-1", domains: {} } as never, `${row}\n__ps_done\n__ct|launchpad|api|bind>/data/db>/var/lib;\n__mp|/data/db\n__guard|1|2|\n__mounted_done\n`);
  assert.deepEqual(look.rows?.map(entry => [entry.service, entry.state, entry.health]), [["api", "running", "healthy"]]);
  assert.deepEqual([look.mounted?.mountpoints, look.mounted?.guard?.state], [["/data/db"], "on"]);
  assert.deepEqual(noteLook(site, { id: "box-2", domains: {} } as never, "no markers"), {}, "an exec that did not run to its end teaches nothing");
});

test("waiting returns when the record changes, not on a timer; with nothing in flight it does not wait at all", async () => {
  const site = speedSite();
  assert.deepEqual(pendingOf(site), []);
  const began = Date.now();
  assert.deepEqual((await settle(site, undefined, Date.now() + 30_000)).pending, []);
  assert.ok(Date.now() - began < 500);
  // A bring-up in flight: this process stands in for it. Its exit file ends the wait at once.
  const exit = join(site.stateDir, "mcp", "sandbox-up-base-1.exit");
  writeFileSync(join(site.stateDir, "mcp", "sandbox-up-base.json"), JSON.stringify({ id: "1", pid: process.pid, startedAt: new Date().toISOString(), args: [], log: join(site.stateDir, "mcp", "none.log"), exit }));
  assert.deepEqual(pendingOf(site).map(entry => entry.kind), ["up"]);
  setTimeout(() => writeFileSync(exit, "0\n"), 150);
  const waited = await settle(site, undefined, Date.now() + 30_000, { failFast: false });
  assert.deepEqual(waited.pending, []);
  assert.ok(waited.waitedMs >= 100 && waited.waitedMs < 1500, `returned ${waited.waitedMs} ms after it began`);
  // And the deadline is kept when nothing ends.
  rm(exit);
  const capped = await settle(site, undefined, Date.now() + 300, { failFast: false });
  assert.deepEqual(capped.pending.map(entry => entry.kind), ["up"]);
  const t0 = Date.now();
  await nextChange(site, 50);
  assert.ok(Date.now() - t0 < 1000);
});

test("the feed says a bring-up will not come up by waiting: a failed build, a crashed container, of this up only", () => {
  const doc = (services: unknown[], upStartedAt = "2026-12-05T12:00:10.000Z") => ({ kind: "rlocal.state", updatedAt: "2026-12-05T12:00:20.000Z", upStartedAt, services }) as never;
  const since = Date.parse("2026-12-05T12:00:08.000Z");
  assert.deepEqual(feedFailures(doc([{ name: "api", state: "starting" }, { name: "db", state: "healthy" }]), since), []);
  assert.deepEqual(feedFailures(doc([{ name: "api", state: "crashed", detail: "exited 1", lastLines: ["boom"] }]), since), [{ service: "api", why: "crashed (exited 1)", lines: ["boom"] }]);
  assert.deepEqual(feedFailures(doc([{ name: "web", state: "waiting", build: { state: "failed", error: "tsc exited 2", lastLines: ["x.ts(1,1): error"] } }]), since)[0]?.why, "build failed: tsc exited 2");
  assert.deepEqual(feedFailures(doc([{ name: "api", state: "crashed" }], "2026-12-05T11:00:00.000Z"), since), [], "a crash the feed recorded for an earlier up is not this one's");
  assert.deepEqual(feedFailures(undefined, since), []);
});

test("status waits by default for what is in flight, up to a limit the hosts allow; read-only sandbox calls do not queue", async () => {
  const { createServer } = await import("../mcp/server.ts");
  const handlers = (createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
  const listed: any[] = (await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools;
  const status = listed.find(tool => tool.name === "railway_status")!;
  assert.match(String((status.inputSchema.properties as any).wait_seconds.description), /Leave it out: the call returns the moment/);
  assert.ok((listed.find(tool => tool.name === "railway_check")!.inputSchema.properties as any).fresh, "a check can be forced to run again");
  const source = readFileSync(join(import.meta.dirname, "..", "mcp", "server.ts"), "utf8");
  assert.doesNotMatch(source, /await sleep\(/, "no fixed sleep in the server");
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "..", "mcp", "remote.ts"), "utf8"), /setTimeout\(resolve, 2500/, "no fixed pause between looks");
});

// ---- the decisions of 2026-12-05 (docs/speed/mcp.md section 4), one test each ---------------------------------------

import { failingNow, forksToMake } from "../mcp/fanout.ts";
import { progressLine, readJob as jobOf, upVerified } from "../mcp/remote.ts";

test("decision 2: READY is never reported before the inner up's own result exists, and never over a failure in it", () => {
  const head = "✓ sandbox abc reused\n✓ synced rlocal (1 file) in 1.0s\n  running rlocal up inside the sandbox\n";
  const site = speedSite();
  const put = (log: string) => {
    writeFileSync(join(site.stateDir, "mcp", "up.log"), log);
    writeFileSync(join(site.stateDir, "mcp", "sandbox-up-base.json"), JSON.stringify({ id: "1", pid: process.pid, startedAt: new Date().toISOString(), args: [], log: join(site.stateDir, "mcp", "up.log"), exit: join(site.stateDir, "mcp", "up.exit") }));
    return jobOf(site)!.job.state;
  };
  assert.equal(put(`${head}Build\n  ✓ api  railpack  12.1s\nStart\n  ✓ db  healthy  2.0s\n`), "running", "every service started so far is up, and it is still not READY");
  assert.equal(put(`${head}Build\n  ✓ api  railpack  12.1s\nStart\n  ✓ db  healthy  2.0s\n  ✓ api  healthy  3.0s\nReady in 20.1s\n`), "succeeded", "the inner up reported its end");
  assert.equal(put(`${head}Build\n  ✗ api  railpack  build failed\nReady in 20.1s\n`), "running", "a report that holds a failure is not a verification");
  assert.equal(put("Start\n  ✓ api  healthy  3.0s\nReady in 20.1s\n"), "running", "nor a Ready line that did not come from inside the sandbox");
  assert.equal(upVerified({ step: "ready", built: [], buildFailed: [], started: [] }), false, "no result, no READY");
  const canvas = buildCanvas({ tool: "railway_status", plan: demoPlan().plan, project: demoPlan().evaluated.project, cwd: "/x", containers: containersFor(demoPlan().plan), job: job("running") });
  assert.notEqual(canvas.phase, "ready");
});

test("decision 3: a start seen failing while it still retries is told as what was seen, never as how it ended", () => {
  const words = failingNow([{ service: "api", why: "crashed (exited 1)", lines: ["Error: boom at postgres://u:secret@db/x"] }], ["2026-12-05T12:00:01.000Z", "2026-12-05T12:00:04.000Z"], maskUrlPasswords);
  assert.match(words, /^NOT COMING UP as of 12:00:04 UTC: api crashed \(exited 1\)/);
  assert.match(words, /twice in a row \(12:00:01 and 12:00:04 UTC\)/);
  assert.match(words, /still retrying and has not given up: this is what was seen, not how it ended/);
  assert.match(words, /says so if it recovered/);
  assert.doesNotMatch(words, /^FAILED|secret/m);
  const source = readFileSync(join(import.meta.dirname, "..", "mcp", "server.ts"), "utf8");
  assert.doesNotMatch(source, /phase: "failed", ready: false/, "the first line of such a status stays STARTING");
  assert.match(source, /did not last: the start recovered and ended READY/);
});

test("decision 4: a sweep makes exactly the forks it lacks", () => {
  assert.equal(forksToMake(3, 0, 0), 3);
  assert.equal(forksToMake(3, 1, 1), 1);
  assert.equal(forksToMake(3, 3, 0), 0);
  assert.equal(forksToMake(2, 5, 0), 0);
});

test("decision 5: the long wait says where it is, and ends at once when a fork fails or the start ends", async () => {
  const site = speedSite();
  mkdirSync(join(site.stateDir, "mcp", "forks"), { recursive: true });
  const fork = (label: string, step: string) => writeFileSync(join(site.stateDir, "mcp", "forks", `fork-${label}.json`), JSON.stringify({ label, pid: process.pid, step, requestedAt: new Date().toISOString() }));
  fork("a", "booting");
  fork("b", "booting");
  const said: string[] = [];
  setTimeout(() => fork("b", "failed"), 150);
  const waited = await settle(site, undefined, Date.now() + 30_000, { failFast: false, onProgress: message => said.push(message) });
  assert.deepEqual(waited.forkFailed, ["b"]);
  assert.ok(waited.waitedMs < 2500, `returned ${waited.waitedMs} ms in, with fork a still coming up`);
  assert.deepEqual(waited.pending.map(entry => entry.kind), ["forks"]);
  assert.match(said[0] ?? "", /forks: 0 ready, 0 failed, 2 coming up/);
  assert.equal(progressLine(site, undefined, waited.pending), "forks: 0 ready, 1 failed, 1 coming up");
  // The server passes MCP progress on when the host asked for it.
  assert.match(readFileSync(join(import.meta.dirname, "..", "mcp", "server.ts"), "utf8"), /notifications\/progress/);
});

import { parseFeed, withLines } from "../mcp/remote.ts";

test("the failure report still carries the last lines now that the public feed has none: they come from the full document, and no token does", () => {
  const since = Date.parse("2026-12-05T12:00:08.000Z");
  const base = { kind: "rlocal.state", updatedAt: "2026-12-05T12:00:20.000Z", upStartedAt: "2026-12-05T12:00:10.000Z" };
  // What the public URL serves: the state, no lines, no build error.
  const redacted = { ...base, services: [{ name: "api", state: "crashed" }, { name: "web", state: "waiting", build: { state: "failed" } }] } as never;
  // What the file in the sandbox holds.
  const whole = parseFeed(`noise before\n${JSON.stringify({ ...base, services: [{ name: "api", state: "crashed", detail: "exited 1", lastLines: ["TypeError: boom", "    at index.ts:3"] }, { name: "web", state: "waiting", build: { state: "failed", error: "tsc exited 2", lastLines: ["x.ts(1,1): error TS1005"] } }] })}\n`);
  const seen = feedFailures(redacted, since);
  assert.deepEqual(seen.map(failure => [failure.service, failure.lines.length]), [["api", 0], ["web", 0]], "the public document says that, not why");
  const told = withLines(seen, feedFailures(whole, since));
  const report = failingNow(told, ["2026-12-05T12:00:17.000Z", "2026-12-05T12:00:20.000Z"], maskUrlPasswords);
  assert.match(report, /Last lines of api:\n  TypeError: boom\n {6}at index\.ts:3/);
  assert.match(report, /web build failed: tsc exited 2/);
  assert.match(report, /Last lines of web:\n  x\.ts\(1,1\): error TS1005/);
  // When the full document cannot be read, what was seen is still reported, without lines.
  assert.deepEqual(withLines(seen, []), seen);
  assert.equal(parseFeed("cat: no such file"), undefined);
  const source = readFileSync(join(import.meta.dirname, "..", "mcp", "remote.ts"), "utf8");
  assert.doesNotMatch(source, /feed-token|Bearer|FEED_TOKEN/, "the MCP server never reads or carries the feed's token");
});

// ---- the workspace tools (docs/design/workspace.md section 7), against a stand-in daemon ----------------------------

import { StandInDaemon } from "./mcp/daemon.ts";
import { Seen, describeKeep, describeRun, describeShip, hashOf, homeLine, localChangeNote, mayMerge, whereLine } from "../mcp/workspace.ts";

const workspaceServer = async (daemon: StandInDaemon | undefined) => {
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../mcp/server.ts");
  server.setWorkspaceChannels(() => daemon);
  // (undefined here means: a provider that has no channel, not the server's own choice of one)
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const result = await server.callTool(name, { cwd: tmpdir(), ...input });
    return { text: result.content[0]!.text, isError: result.isError === true, structured: result.structuredContent as any };
  };
  return { server, call, done: () => (delete process.env.RAILWAY_MCP_WORKSPACE, server.setWorkspaceChannels(undefined)) };
};
/** The hash an agent would hold of a file: what railway_read printed for it, or the last edit's result. */
const h = (daemon: StandInDaemon, path: string): string => hashOf(daemon.files.get(path)!);
const tree = () => new StandInDaemon({ "apps/api/src/index.ts": "import { db } from './db';\nexport const title = 'Launchpad';\nexport const limit = 10;\n", "apps/api/src/db.ts": "export const db = 1;\n", "apps/web/page.tsx": "export const title = 'Launchpad';\n", "README.md": "# Launchpad\n\nline 3\nline 4\n" });

test("the file tools reach the sandbox: read several files and ranges, search with context, list, write, and edit across files all or none, one round trip each", async () => {
  const daemon = tree();
  const { call, done } = await workspaceServer(daemon);
  try {
    const read = await call("railway_read", { paths: ["apps/api/src/index.ts", { path: "README.md", from: 3, to: 4 }, "nope.ts"] });
    assert.match(read.text, /^In sandbox pinned-posts \(4aa004c5\), branch rlocal\/pinned-posts, generation 1 \(live\)\.\n/);
    assert.match(read.text, /--- apps\/api\/src\/index\.ts \(4 lines, hash [0-9a-f]{16}\) ---\nimport \{ db \}/);
    assert.match(read.text, /--- README\.md \(lines 3-4 of 5, hash [0-9a-f]{16}\) ---\nline 3\nline 4/);
    assert.match(read.text, /--- nope\.ts: no such file ---/);
    const found = await call("railway_search", { pattern: "title", context: 1 });
    assert.match(found.text, /2 matches for "title":\n--- apps\/api\/src\/index\.ts ---\n1- import \{ db \} from '\.\/db';\n2: export const title = 'Launchpad';\n3- export const limit = 10;/);
    assert.match((await call("railway_list", { path: "apps/api/src" })).text, /apps\/api\/src\/db\.ts {2}\d+\napps\/api\/src\/index\.ts/);
    // Several edits across files in one call.
    const edited = await call("railway_edit", { edits: [{ path: "apps/api/src/index.ts", old: "'Launchpad'", new: "'Pinned'", hash: h(daemon, "apps/api/src/index.ts") }, { path: "apps/web/page.tsx", old: "'Launchpad'", new: "'Pinned'", hash: h(daemon, "apps/web/page.tsx") }] });
    assert.match(edited.text, /Changed 2 files in the sandbox: apps\/api\/src\/index\.ts \(hash [0-9a-f]{16}\), apps\/web\/page\.tsx \(hash [0-9a-f]{16}\)\. That is generation 2\. Rebuilding api, web for it/);
    assert.equal(edited.structured.generation, 2);
    // All or none: the second edit does not match, so the first is not applied either.
    const refused = await call("railway_edit", { edits: [{ path: "apps/api/src/index.ts", old: "limit = 10", new: "limit = 20", hash: h(daemon, "apps/api/src/index.ts") }, { path: "apps/web/page.tsx", old: "not there", new: "x", hash: h(daemon, "apps/web/page.tsx") }] });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /Nothing was changed \(all or none\): operation 2 of 2 \(apps\/web\/page\.tsx\) was refused: old was not found/);
    assert.match(daemon.files.get("apps/api/src/index.ts")!, /limit = 10/);
    assert.equal(daemon.generation, 2);
    const written = await call("railway_write", { files: [{ path: "apps/api/migrations/003.sql", content: "alter table posts add pinned boolean;\n" }] });
    assert.match(written.text, /apps\/api\/migrations\/003\.sql \(hash [0-9a-f]{16}\)\. That is generation 3/);
    // One request per call: the hash of each edit is the caller's, so nothing is read to get one. The one exception: a
    // replacement refused for text that is not there reads the file once, to show what it really has.
    assert.deepEqual(daemon.requests.map(request => request.route), ["/read", "/search", "/list", "/edit", "/edit", "/read", "/edit"]);
    assert.match(refused.text, /The other 1 operation was not applied either: send the whole request again with operation 2 corrected\./);
  } finally {
    done();
  }
});

test("an edit in the sandbox never overwrites a change it has not seen: a file changed through the other door since the last read is refused, then read again", async () => {
  const daemon = tree();
  const { call, done } = await workspaceServer(daemon);
  try {
    const seen = /apps\/api\/src\/db\.ts \(\d+ lines?, hash ([0-9a-f]{16})\)/.exec((await call("railway_read", { path: "apps/api/src/db.ts" })).text)![1]!;
    daemon.nativeWrite("apps/api/src/db.ts", "export const db = 2; // changed in the sandbox by its own agent\n");
    const stale = await call("railway_edit", { path: "apps/api/src/db.ts", old: "db = 1", new: "db = 3", hash: seen });
    assert.match(stale.text, /Nothing was changed \(all or none\).*the file is not what the hash names: it changed since the read that hash came from.*only a read gives the hash a change needs, and this refusal does not/s);
    assert.match(stale.text, /the change may ALREADY BE APPLIED\. Read the file and look before deciding[^\n]*\nHere: railway_read reads the file and gives its hash; railway_edit \(or railway_write\) sends the change with it\./);
    assert.ok(!stale.text.includes(h(daemon, "apps/api/src/db.ts")) && !JSON.stringify(stale.structured).includes(h(daemon, "apps/api/src/db.ts")), "a refusal never gives the file's hash now, in words or in data");
    assert.match(daemon.files.get("apps/api/src/db.ts")!, /db = 2/);
    const again = /hash ([0-9a-f]{16})\)/.exec((await call("railway_read", { path: "apps/api/src/db.ts" })).text)![1]!;
    assert.equal((await call("railway_edit", { path: "apps/api/src/db.ts", old: "db = 2", new: "db = 3", hash: again })).isError, false);
    // A whole-file write over a file never read is refused the same way; and an ambiguous replace says how many.
    daemon.files.set("never-read.md", "someone's work\n");
    assert.match((await call("railway_write", { path: "never-read.md", content: "gone\n" })).text, /Nothing was changed \(all or none\).*it carries no hash, and the file exists/s);
    assert.equal(daemon.files.get("never-read.md"), "someone's work\n");
    daemon.files.set("twice.ts", "a\na\n");
    assert.match((await call("railway_edit", { path: "twice.ts", old: "a", new: "b", hash: h(daemon, "twice.ts") })).text, /old occurs 2 times in the file/);
  } finally {
    done();
  }
});

test("no tool answers on stale code: a run sent with or right after an edit waits for that edit's build and names the generation it ran on; a failed build is returned, never an older result", async () => {
  const daemon = tree();
  daemon.buildMs = 120;
  const { call, done } = await workspaceServer(daemon);
  try {
    await call("railway_read", { path: "apps/api/src/index.ts" });
    // Edit, then run at once: the command sees generation 2, not 1.
    await call("railway_edit", { path: "apps/api/src/index.ts", old: "limit = 10", new: "limit = 20", hash: h(daemon, "apps/api/src/index.ts") });
    assert.equal(daemon.applied, 1, "the build is still going when the run is sent");
    const ran = await call("railway_run", { service: "api", command: "bun test" });
    assert.match(ran.text, /generation 2 \(live\)\.\nexit 0, on generation 2\.\nran bun test on generation 2/);
    // The edit and the run in ONE call, with the check: one round trip, one generation.
    const before = daemon.requests.length;
    const both = await call("railway_run", { service: "api", command: "bun test", check: true, edits: [{ path: "apps/api/src/index.ts", old: "limit = 20", new: "limit = 30", hash: h(daemon, "apps/api/src/index.ts") }] });
    assert.equal(daemon.requests.length - before, 1);
    assert.match(both.text, /exit 0, on generation 3 \(your edit made it; the build was waited for\)\./);
    assert.match(both.text, /Check: all 17 passed, on the same generation\./);
    // A refused edit: nothing is run.
    const none = await call("railway_run", { service: "api", command: "bun test", edits: [{ path: "apps/api/src/index.ts", old: "no such text", new: "x", hash: h(daemon, "apps/api/src/index.ts") }] });
    assert.match(none.text, /Nothing was changed.*The command was NOT run\./s);
    assert.equal(none.structured.ran, false);
    // A build that fails: the failure, not the previous generation's answer.
    daemon.failBuild = generation => (generation === 4 ? ["src/index.ts(3,1): error TS1005: ';' expected."] : undefined);
    const broken = await call("railway_run", { service: "api", command: "bun test", edits: [{ path: "apps/api/src/index.ts", old: "limit = 30", new: "limit = 30 oops", hash: h(daemon, "apps/api/src/index.ts") }] });
    assert.match(broken.text, /NOT RUN: generation 4 failed to build \(api\).*error TS1005/s);
    assert.doesNotMatch(broken.text, /ran bun test/);
    assert.equal(broken.isError, true);
    // In the workspace itself, and a command that changes files reports the new generation.
    daemon.failBuild = () => undefined;
    daemon.exec = (command, place) => ({ exitCode: 0, output: `${place}: ${command}`, writes: { "apps/api/bun.lock": "x" } });
    const fixed = await call("railway_run", { where: "workspace", command: "bun install", edits: [{ path: "apps/api/src/index.ts", old: " oops", new: "", hash: h(daemon, "apps/api/src/index.ts") }] });
    assert.match(fixed.text, /exit 0, on generation 5.*The command changed files: the workspace is now at generation 6\.\nworkspace: bun install/s);
  } finally {
    done();
  }
});

test("a command that must not run twice does not: the second call returns the recorded result, and an unknown outcome is said, not re-run", async () => {
  const daemon = tree();
  const { call, done } = await workspaceServer(daemon);
  try {
    let runs = 0;
    daemon.exec = () => ({ exitCode: 0, output: `migrated ${(runs += 1)}` });
    assert.match((await call("railway_run", { service: "api", command: "bun migrate", once: "add-pinned" })).text, /exit 0.*migrated 1/s);
    assert.match((await call("railway_run", { service: "api", command: "bun migrate", once: "add-pinned" })).text, /"add-pinned" had already run .*it was not run again/);
    assert.equal(runs, 1);
    daemon.once.set("half", { command: "bun migrate", at: "2026-12-05T11:00:00.000Z", session: false });
    const unknown = await call("railway_run", { service: "api", command: "bun migrate", once: "half" });
    assert.match(unknown.text, /NOT RUN: "half" was started at 2026-12-05T11:00:00\.000Z and its outcome is not known/);
    assert.equal(runs, 1);
    assert.match(describeRun({ where: { branch: "b", generation: 3, applied: 3 }, output: "", running: { name: "r-1", since: "12:00" } }), /Still running as "r-1".*railway_run name="r-1"/s);
  } finally {
    done();
  }
});

test("with no channel attached the workspace tools say so and change nothing; outside workspace mode they are not offered", async () => {
  const { call, done, server } = await workspaceServer(undefined);
  try {
    const answer = await call("railway_edit", { path: "a", old: "b", new: "c", hash: "0000000000000000" });
    assert.equal(answer.isError, true);
    assert.match(answer.text, /none is attached\. Nothing was read or changed\./);
    const handlers = (server.createServer() as any)._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
    const names = (await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools.map((tool: any) => tool.name);
    for (const name of ["railway_read", "railway_write", "railway_edit", "railway_search", "railway_list", "railway_open", "railway_ship"]) assert.ok(names.includes(name), name);
    const run = (await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools.find((tool: any) => tool.name === "railway_run");
    for (const key of ["where", "edits", "check", "once", "rerun"]) assert.ok(run.inputSchema.properties[key], key);
    // The variable that asked for the old path is read nowhere: set to 0 it changes nothing, and nothing names it.
    process.env.RAILWAY_MCP_WORKSPACE = "0";
    assert.deepEqual((await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools.map((tool: any) => tool.name), names);
    const unknown = await server.callTool("railway_no_such_tool", {});
    assert.doesNotMatch(unknown.content[0]!.text, /RAILWAY_MCP_WORKSPACE/);
  } finally {
    done();
  }
});

test("every result says where it acted, and status gives the one instruction about the agent's home", () => {
  assert.equal(whereLine({ sandbox: { id: "4aa004c5-b4df", name: "pinned-posts" }, fork: "try-2", branch: "rlocal/try-2", generation: 7, applied: 6 }), "In sandbox pinned-posts (4aa004c5), fork try-2, branch rlocal/try-2, generation 7 (generation 6 is live; 7 is building).");
  assert.equal(whereLine({ branch: "main", generation: 3, applied: 3 }), "In local (this machine's directory), branch main, generation 3 (live).");
  assert.equal(whereLine({ sandbox: { id: "8b85f791-aa6c" }, branch: "", generation: 2, applied: 2 }), "In sandbox 8b85f791, no branch (this sandbox holds no git repository: its work is not being exported), generation 2 (live).");
  assert.match(homeLine({ kind: "sandbox-outside", name: "pinned-posts" }), /^Your workspace is sandbox pinned-posts: the code is in the sandbox\. Read and edit it there with the workspace tools/);
  assert.match(homeLine({ kind: "sandbox-inside", name: "pinned-posts" }), /edit it with your own file tools and shell\. Reach any other sandbox, and every fork, through the workspace tools/);
  assert.match(homeLine({ kind: "local", directory: "/code/app" }), /^Your workspace is \/code\/app on this machine: edit it with your own file tools\.$/);
});

test("the local-change note is information only: it names the files changed on this machine, says the sandbox did not see them, and blocks nothing", () => {
  const before = { head: "aaaaaaaa1", dirty: { "notes.md": "1" } };
  assert.equal(localChangeNote(before, before), "");
  assert.equal(localChangeNote(undefined, before), "", "not a git checkout: nothing to compare");
  const note = localChangeNote(before, { head: "aaaaaaaa1", dirty: { "notes.md": "1", "apps/api/src/index.ts": "9" } });
  assert.match(note, /^Note: 1 project file changed on this machine since this session attached \(apps\/api\/src\/index\.ts\)\. The sandbox is the workspace, so this result did not see those changes: they are not in the sandbox\./);
  assert.match(note, /Nothing was blocked\.$/);
  // Only what exists is offered: a sandbox started from a commit that holds the changes, or the same edit made there.
  assert.match(note, /The sandbox was started from this checkout's commit, and nothing made on this machine since then reaches it\. To work on them in a sandbox: if the person made them, commit them and start a new sandbox from this checkout; if you made them, make the edit in the sandbox with railway_edit\. Work leaves a sandbox by railway_ship \(when the person says so\), never by a copy written here\. Nothing was blocked\.$/);
  assert.doesNotMatch(note, /import|brought in|merge there/);
  const headOnly = localChangeNote(before, { head: "bbbbbbbb2", dirty: { "notes.md": "1" } });
  assert.match(headOnly, /did not see that: it is not in the sandbox\..*To work on it in a sandbox: start a sandbox from this checkout as it is now\. Nothing was blocked\.$/);
  assert.doesNotMatch(headOnly, /import|brought in|merge there/);
  assert.match(localChangeNote(before, { head: "bbbbbbbb2", dirty: { "notes.md": "1" } }), /this checkout's HEAD moved \(aaaaaaaa to bbbbbbbb\)/);
  assert.equal(new Seen().of("home/base", "x"), undefined);
  assert.equal(hashOf("a").length, 16);
});

test("keep-one in the workspace model: home moves to the kept fork, the preview address changes, the base stays and the result says how to remove it", () => {
  const words = describeKeep({ fork: "try-2", branch: "rlocal/try-2", preview: "https://api-222.up.railway-develop.app", ran: "sweep-02" }, { name: "pinned-posts", preview: "https://api-111.up.railway-develop.app", idleMinutes: 120, remove: 'railway_down sandbox="pinned-posts" destroy=true' }, [{ label: "try-1", branch: "rlocal/try-1", exported: true }, { label: "try-3", branch: "rlocal/try-3", exported: true, changedSinceExport: ["apps/api/x.ts"] }], false);
  assert.match(words, /^Kept try-2 \(it ran sweep-02\)\. Home is now try-2: its code and its data\./);
  assert.match(words, /The preview is now https:\/\/api-222\S+ The address you had open, https:\/\/api-111\S+, is the base and still shows the base\./);
  assert.match(words, /Their work is in your repository as branches: rlocal\/try-1, rlocal\/try-3\./);
  assert.match(words, /try-3 could be verified as exported \(changed after the last export: apps\/api\/x\.ts\): those were destroyed without discard, so the platform captured their disks first/);
  assert.match(words, /The base \(pinned-posts\) was not destroyed\..*railway_down sandbox="pinned-posts" destroy=true removes it now\./);
  assert.match(words, /To keep the data, railway_save data=true\./);
  // The two callers. Outside (door B): home moves to the kept fork, as above, and nothing is said of where an agent runs.
  const kept = { fork: "try-2", branch: "b", preview: "https://api-222.x" };
  const baseOf = { name: "launchpad-41c9", preview: "https://api-111.x", idleMinutes: 120 };
  const outside = describeKeep(kept, baseOf, [], false);
  assert.match(outside, /^Kept try-2\. Home is now try-2: its code and its data\. Every call that names no fork acts there from now on \(fork="base" reaches the base\)\./);
  assert.doesNotMatch(outside, /still running in|do not call it the home/);
  // Inside (door A: the agent's host runs in the base): "home" names ONE sandbox, the one the agent runs in, and a keep
  // does not move it. The kept fork is where the work continues and the sandbox to come back to, never home.
  const inside = describeKeep(kept, baseOf, [], true);
  assert.match(inside, /^Kept try-2\. try-2 is where the work continues: its code and its data, and this checkout's sandbox to come back to\. You are still running in launchpad-41c9: that did not move, and your own file tools and shell still act there\./);
  assert.doesNotMatch(inside, /Home is now|home is now|[Hh]ome moves|is now the home/, "the kept fork is never called home to a caller inside");
  assert.equal(inside.match(/You are still running in launchpad-41c9/g)?.length, 1, "said once");
  assert.match(inside, /To carry on in try-2 from here, name it on each call \(fork="try-2": each file operation is a relayed call\).*not offered yet\. When you tell the person, say the work continues in try-2; do not call it the home sandbox, which is launchpad-41c9, where you run\.$/s);
  // Everything else is the same for both: the preview, the base that stays, the data.
  for (const line of ["The preview is now https://api-222.x. The address you had open, https://api-111.x, is the base and still shows the base.", "Branch b is in your repository."]) assert.ok(outside.includes(line) && inside.includes(line), line);
  // The server gives the structured form the same way: home is the base to a caller inside, the kept fork is where the work continues.
  assert.match(readFileSync(new URL("../mcp/server.ts", import.meta.url), "utf8"), /fromInside \? \{ continuesIn: keep, home: "base" \} : \{ home: keep \}/);
  // Against forks made the old way nothing is claimed that is not so: no branches, and the base cannot go alone.
  const old = describeKeep({ fork: "try-2", preview: "https://api-222.x" }, { name: "4aa004c5", preview: "https://api-111.x", idleMinutes: 120 }, [{ label: "try-1" }], false);
  assert.match(old, /Their code was not exported as branches: these forks were made the old way/);
  assert.match(old, /It cannot be removed on its own yet: railway_down destroy=true would delete try-2 with it\./);
  assert.match(old, /To keep the data, railway_save fork="try-2"\./);
  assert.doesNotMatch(old, /is in your repository/);
});

test("ship: nothing merges on a tree that was not verified, and a merge needs the person's confirmation", () => {
  const verified = { commit: "c0ffee00c0ffee", tree: "tree-verified", base: "base0000" };
  assert.deepEqual(mayMerge({ verified, target: { branch: "main", head: "base0000" }, mergedTree: "tree-verified" }), { ok: true, why: "the merged tree equals the verified tree" });
  assert.equal(mayMerge({ verified, target: { branch: "main", head: "moved111" }, mergedTree: "tree-other", differs: ["docs/a.md"] }).ok, false);
  assert.match(mayMerge({ verified, target: { branch: "main", head: "moved111" } }).why, /would conflict: main moved from base0000 to moved111/);
  const pushed = { commit: verified.commit, branch: "pinned-posts", remote: "origin" };
  assert.match(describeShip({ pushed, askedMerge: false }), /^Pushed c0ffee00c0ff to pinned-posts on origin: this is the verified commit\./);
  assert.match(describeShip({ pushed, askedMerge: true, prediction: { verified, target: { branch: "main", head: "moved111" }, mergedTree: "tree-other", differs: ["docs/a.md"] } }), /NOT MERGED: the merged tree would not be the verified tree.*docs\/a\.md.*Nothing merges on a tree that was not verified/s);
  // What it offers is only what the tools can do: no route brings a branch into a running sandbox, and it says so.
  const notMerged = describeShip({ pushed, askedMerge: true, prediction: { verified, target: { branch: "main", head: "moved111" }, mergedTree: "tree-other", differs: ["docs/a.md"] } });
  assert.match(notMerged, /No tool brings main into a running sandbox\. To ship: merge main into the work in your checkout on this machine and commit, start a sandbox from that checkout, railway_check, then railway_ship\. Or leave the merge to the pull request \(pr=true opens one for the branch that was pushed\): what it merges is then checked by the hosting site, not by railway_check\.$/);
  assert.doesNotMatch(notMerged, /import|merge there/);
  const conflict = describeShip({ pushed, pr: "https://example.test/pull/1", askedMerge: true, prediction: { verified, target: { branch: "main", head: "moved111" } } });
  assert.match(conflict, /NOT MERGED: the merge would conflict.*No tool brings main into a running sandbox.*Or leave the merge to the pull request above:/s);
  assert.doesNotMatch(conflict, /import|merge there/);
  assert.match(describeShip({ pushed, askedMerge: true, confirmed: false, prediction: { verified, target: { branch: "main", head: "base0000" }, mergedTree: "tree-verified" } }), /NOT MERGED: the merge needs the person's confirmation/);
  assert.match(describeShip({ pushed, askedMerge: true, confirmed: true, merged: "squashed", prediction: { verified, target: { branch: "main", head: "base0000" }, mergedTree: "tree-verified" } }), /Merged, squashed: a different commit, the same tree as was verified\./);
});

import { createServer as httpServer } from "node:http";
import { SERVER_FILE } from "../src/apply-client.ts";

test("the local target: the six tools reach the daemon on this machine over its socket, one request with an id each, and wait for a daemon that is still starting", async () => {
  const project = mkdtempSync(join(tmpdir(), "mcp-ws-"));
  mkdirSync(join(project, ".railway", "local"), { recursive: true });
  writeFileSync(join(project, ".railway", "railway.ts"), "");
  const daemon = tree();
  daemon.where = { branch: "main" };
  const ids: string[] = [];
  const socket = join(tmpdir(), `mcp-ws-${process.pid}-${Date.now()}.sock`);
  const http = httpServer((request, response) => {
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", async () => {
      ids.push(String(request.headers["x-request-id"] ?? ""));
      try {
        response.end(JSON.stringify(await daemon.request(request.url!, JSON.parse(body))));
      } catch (error) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: String(error) }));
      }
    });
  });
  await new Promise<void>(resolve => http.listen(socket, resolve));
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  const server = await import("../mcp/server.ts");
  server.setWorkspaceChannels(undefined);
  const call = async (name: string, input: Record<string, unknown>) => (result => ({ text: result.content[0]!.text, isError: result.isError === true }))(await server.callTool(name, { cwd: project, target: "local", ...input }));
  try {
    // The record appears a moment after the first call: the call waits for it instead of failing.
    setTimeout(() => writeFileSync(join(project, ".railway", "local", SERVER_FILE), JSON.stringify({ pid: process.pid, socket, stamp: "x", startedAt: new Date().toISOString(), args: [], instance: "" })), 200);
    const read = await call("railway_read", { path: "apps/api/src/db.ts" });
    assert.match(read.text, /^In local \(this machine's directory\), branch main, generation 1 \(live\)\.\n--- apps\/api\/src\/db\.ts/);
    const edited = await call("railway_edit", { path: "apps/api/src/db.ts", old: "db = 1", new: "db = 2", hash: h(daemon, "apps/api/src/db.ts") });
    assert.match(edited.text, /Changed 1 file in this directory: apps\/api\/src\/db\.ts \(hash [0-9a-f]{16}\)\. That is generation 2/);
    assert.match((await call("railway_run", { service: "api", command: "bun test" })).text, /exit 0, on generation 2\./);
    assert.match((await call("railway_search", { pattern: "db = 2" })).text, /1 match/);
    assert.match((await call("railway_list", {})).text, /README\.md/);
    assert.match((await call("railway_write", { path: "new.md", content: "x\n" })).text, /new\.md/);
    assert.deepEqual(daemon.requests.map(request => request.route), ["/read", "/edit", "/run", "/search", "/list", "/edit"]);
    assert.ok(ids.every(id => /^[0-9a-f]{16}$/.test(id)) && new Set(ids).size === ids.length, "every request carries its own id, so a resend does nothing twice");
    // What the daemon refuses is told in its words.
    assert.match((await call("railway_run", { service: "api", command: "x", once: "n" }).then(() => call("railway_run", { service: "api", command: "y", once: "n" }))).text, /The workspace daemon refused \/run \(400\)/);
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
    http.close();
    rm(project, { recursive: true, force: true });
  }
});

test("railway_check never answers on stale code either: in workspace mode it passes the barrier first, and a failed build is returned instead of a check of the version before", async () => {
  const daemon = tree();
  daemon.buildMs = 60;
  daemon.failBuild = generation => (generation === 2 ? ["src/index.ts(2,1): error TS1128"] : undefined);
  const { call, done } = await workspaceServer(daemon);
  try {
    await call("railway_read", { path: "apps/api/src/index.ts" });
    await call("railway_edit", { path: "apps/api/src/index.ts", old: "limit = 10", new: "limit = }", hash: h(daemon, "apps/api/src/index.ts") });
    const checked = await call("railway_check", {});
    assert.equal(checked.isError, true);
    assert.match(checked.text, /^In sandbox pinned-posts .*\nNOT CHECKED: generation 2 failed to build \(api\), so there is no running code for it to check\. This is the build failing, not the wiring:\n {2}src\/index\.ts\(2,1\): error TS1128/);
    assert.equal(daemon.requests.at(-1)!.route, "/wait");
    const source = readFileSync(join(import.meta.dirname, "..", "mcp", "server.ts"), "utf8");
    assert.match(source, /The check below ran on generation \$\{waited\.where\.applied\}/, "a check that runs names the generation it proved");
    assert.match(source, /const note = remote_ \? localNote\(cwd\) : ""/, "and carries the local-change note when home is a sandbox");
  } finally {
    done();
  }
});

test("after keep-one in workspace mode home is the kept fork: a call that names no fork acts there, and fork=\"base\" still reaches the base", async () => {
  const source = readFileSync(join(import.meta.dirname, "..", "mcp", "server.ts"), "utf8");
  assert.match(source, /writeTarget\(site\.stateDir, site\.instance, \{ \.\.\.\(remote\.readTarget\(site\.stateDir, site\.instance\) \?\? \{ target: "sandbox" \}\), home: keep \}\)/);
  assert.match(source, /if \(home\) args\.fork = home;\n\s+else if \(args\.fork === "base"\) delete args\.fork;/);
  // The record: home is followed only while that fork exists in this checkout's sandbox.
  const { hasFork, writeTarget, readTarget } = await import("../mcp/remote.ts");
  const stateDir = mkdtempSync(join(tmpdir(), "mcp-home-"));
  writeTarget(stateDir, undefined, { target: "sandbox", home: "try-2" });
  assert.equal(readTarget(stateDir)?.home, "try-2");
  assert.equal(hasFork(stateDir, "try-2"), false, "no sandbox recorded: nothing to follow");
});

// ---- the wording: the workspace model's, and nothing of the old path's --------------------------------------------

import { existsSync, readdirSync } from "node:fs";
const OLD_WORDING = /synced (in|over)|as last synced|carries your edits over|edits stay in your own checkout|checkout is the only|you edit here|one working tree|fix in your checkout|edit (in )?(your|its) own (tree|checkout)/i;
const NEW_WORDING = /edit[^.\n]*\bin the sandbox|sandbox is the workspace/i;

test("the skill and the server's own text teach the workspace model: the sandbox is the workspace, and nothing tells an agent to edit locally for a sandbox", () => {
  const root = join(import.meta.dirname, "..", "mcp");
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
  for (const file of [...walk(join(root, "skill")), ...readdirSync(root).filter(name => name.endsWith(".ts")).map(name => join(root, name)), join(root, "app", "canvas.html")]) assert.doesNotMatch(readFileSync(file, "utf8"), OLD_WORDING, file);
  const skill = readFileSync(join(root, "skill", "railway", "SKILL.md"), "utf8");
  assert.match(skill, NEW_WORDING);
  assert.match(readFileSync(join(root, "server.ts"), "utf8"), NEW_WORDING);
  assert.ok(Buffer.byteLength(skill) < 15_500, `SKILL.md is ${Buffer.byteLength(skill)} bytes`);
  assert.match(skill, /Files on this machine\s+are not the workspace/);
  // The dev loop and who owns a workspace that does not work (the owner's question: is the agent told to fix it).
  assert.match(skill, /made live by itself:\s+a service's dev server reloads it, or the service restarts, or its image is\s+rebuilt\. Status says which for each service, and why/);
  assert.match(skill, /\*\*Live is not verified\.\*\* Only a check verifies, and it runs on the\s+production image, never on a dev server/);
  assert.match(skill, /\*\*A slow edit is yours to fix\.\*\* A service that restarts or rebuilds on\s+every edit when the project has a dev command should run a dev server:\s+read what detection found in status, choose a command, set it, and\s+confirm status says "dev server" and an edit reloads\. Undo: back to\s+what was found, or to the image as built/);
  assert.match(skill, /A dev\s+server that breaks on an edit sends its error lines back at once: fix the\s+code, and the next edit clears it/);
  assert.match(skill, /\*\*What is not working in the workspace is yours to fix\*\*: a service, a dev\s+server, a tool missing in the sandbox\. Diagnose it, fix it with the tools\s+you have, say what you changed\. Report it instead only when the cause is\s+outside the sandbox/);
  // The try-it-several-ways job rests on this: forks may differ in code, not only in the command run in them.
  assert.match(skill, /A fork is a workspace too: read, edit and run\s+in it with the same tools, naming the fork\. So alternatives may differ in\s+code as well as in the command you run\./);
  // After a save the edit's own result is read; status is not called after every save (the laptop baseline).
  assert.match(skill, /read the edit's result: it names its generation and says, per service,\s+whether the edit is live\. When it is, go on: do not call status after a\s+save\. Status is for starts, builds and failures\./);
  // The rule that was there stays: a start on forked data that fails is fixed or reported, never quietly swapped.
  assert.match(skill, /the start on forked data fails, fix it or say\s+it failed\. Do not quietly start on this machine or on new volumes instead/);
  // The argument is named in the reference section only, and in the words the tool's own description uses.
  assert.match(skill.slice(skill.indexOf("## Tool reference")), /`dev`: `"<command>"` \(run it as a dev server\), `"auto"` \(what was found\), `"image"` \(as built\)/);
  assert.doesNotMatch(skill.slice(0, skill.indexOf("## Tool reference")), /`dev`|dev=/);
  const failures = readFileSync(join(root, "skill", "railway", "references", "failures.md"), "utf8");
  assert.match(failures, /## When an edit does not go live/);
  assert.match(failures, /A dev server failed after an edit: its error lines come back with the edit's next result, at once/);
  assert.match(failures, /Live is not verified: a check runs on the production image/);
  assert.match(failures, /## When the workspace itself is not working/);
  assert.doesNotMatch(failures, /railway_[a-z]+/, "tools are named only in SKILL.md's reference section");
  assert.match(skill, /Status begins with one line that says where your\s+workspace is and how to edit it\. Follow it/);
  for (const tool of ["railway_search", "railway_read", "railway_list", "railway_edit", "railway_write", "railway_run", "railway_open", "railway_ship"]) assert.ok(skill.indexOf(`\`${tool}\``) > skill.indexOf("## Tool reference"), `${tool} is in the reference section, and only there`);
  // The old words went with the old path: its words file and its skill are gone, and nothing reads the follower.
  assert.equal(existsSync(join(root, "skill-local-edit")), false);
  assert.equal(existsSync(join(root, "words-local-edit.ts")), false);
  for (const name of readdirSync(root).filter(name => name.endsWith(".ts"))) assert.doesNotMatch(readFileSync(join(root, name), "utf8"), /src\/watch\.ts["']|localEditTools|staleCodeNote/, name);
});

test("in workspace mode nothing the server says is the old model: instructions, tool descriptions, the sandbox's status line, the skill it serves", async () => {
  const { createServer } = await import("../mcp/server.ts");
  const { describeSandbox: sandboxLine } = await import("../mcp/model.ts");
  const said = async () => {
    const server = createServer() as any;
    const handlers = server._requestHandlers as Map<string, (request: unknown, extra: unknown) => Promise<any>>;
    const tools = JSON.stringify((await handlers.get("tools/list")!({ method: "tools/list", params: {} }, {})).tools);
    const skill = (await handlers.get("resources/read")!({ method: "resources/read", params: { uri: "skill://railway/SKILL.md" } }, {})).contents[0].text as string;
    return { instructions: String(server._instructions), tools, skill };
  };
  const view = { backend: "raildev", id: "8b85f791-aa6c", label: "base", state: "running", steps: [], previews: [], volumes: [] } as never;
  process.env.RAILWAY_MCP_WORKSPACE = "1";
  try {
    const now = await said();
    for (const [name, words] of Object.entries(now)) assert.doesNotMatch(words, OLD_WORDING, `${name} in workspace mode`);
    assert.doesNotMatch(now.instructions, /Edit code in your own working tree/);
    assert.match(now.instructions, /the sandbox is the workspace: the code lives there\. Read, search and edit it in the sandbox with these tools/);
    assert.match(now.instructions, /files on this machine are not what runs\. Every edit is rebuilt there by itself; railway_run and railway_check wait for it\. railway_status begins with where your workspace is and how to edit it/);
    assert.ok(now.instructions.length < 2050, `instructions are ${now.instructions.length} characters`);
    assert.match(now.tools, /you then edit the code in the sandbox with the workspace tools/);
    assert.match(now.skill, /In a sandbox, the sandbox is the workspace/);
    const line = sandboxLine({ ...(view as object), workspace: true } as never);
    assert.match(line, /The sandbox is the workspace: the code is in it, and is read and edited there with the workspace tools\./);
    assert.doesNotMatch(line, OLD_WORDING);
    // Workspace mode is the default: with the variable absent the server says the same, word for word.
    delete process.env.RAILWAY_MCP_WORKSPACE;
    assert.deepEqual(await said(), now, "unset is workspace mode");
  } finally {
    delete process.env.RAILWAY_MCP_WORKSPACE;
  }
  // The line no longer depends on a flag: there is one model.
  assert.match(sandboxLine(view), /The sandbox is the workspace: the code is in it/);
});

// ---- experience invariant E3 (docs/ARCHITECTURE.md, section 8) ---------------------------------------------------------

test("every wait is told: a start, a fork, a save and an apply in flight each read as in flight, with the stage, never as done", async () => {
  const { editInFlight } = await import("../src/watch.ts");
  const { saveOutcome } = await import("../mcp/server.ts");
  // A start: every service of the slice is already up, the job has not ended. It is STARTING, at its stage; not READY.
  const { plan, evaluated } = demoPlan({ only: ["api"] });
  const starting = buildCanvas({ tool: "railway_status", plan, project: evaluated.project, cwd: plan.root, containers: containersFor(plan), job: job("running", { step: "start", built: ["api"], started: ["db"] }) });
  assert.deepEqual([starting.phase, starting.ready], ["starting", false]);
  assert.match(describeCanvas(starting), /: STARTING, not ready yet\./);
  assert.doesNotMatch(describeCanvas(starting), /: READY\./);

  // A fork: one being started and one still queued are jobs that run, each with its step; neither is counted as made.
  const stateDir = mkdtempSync(join(tmpdir(), "rlocal-waits-"));
  const site = { stateDir, root: stateDir, slug: "launchpad", remoteProject: "launchpad" } as any;
  mkdirSync(join(stateDir, "mcp", "forks"), { recursive: true });
  const write = (label: string, progress: object) => writeFileSync(join(stateDir, "mcp", "forks", `fork-${label}.json`), JSON.stringify({ label, pid: process.pid, requestedAt: new Date(Date.now() - 20_000).toISOString(), ...progress }));
  write("w-1", { step: "starting", id: "sbx-1" });
  write("w-2", { step: "queued", busy: 1 });
  write("w-3", { step: "ready", id: "sbx-3", endedAt: new Date().toISOString() });
  assert.deepEqual(forksInFlight(site).map(entry => [entry.label, entry.step]), [["w-1", "starting"], ["w-2", "queued"]]);
  assert.deepEqual(["w-1", "w-2", "w-3"].map(label => readSandboxJob(site, label)!.job.state), ["running", "running", "succeeded"]);

  // A save this tool stopped waiting for: not saved yet, with what the client was doing; the name is not given as a way back.
  for (const output of ["asking the platform to take the disk (attempt 1 of 3)\n", "  waiting for the sandbox to stop writing\n"]) {
    const save = saveOutcome({ name: "n", status: 0, timedOut: true, output, listed: false, limitSeconds: 280 });
    assert.equal(save.saved, false);
    assert.notEqual(save.state, "saved");
    assert.match(save.words, /^NOT SAVED/);
    assert.ok(save.words.includes(output.trim()), "the stage the client was at is in the words");
    assert.doesNotMatch(save.words, /Tell the person: saved/);
  }
  assert.equal(saveOutcome({ name: "n", status: 0, timedOut: true, output: "asking the platform to take the disk (attempt 1 of 3)\n", listed: false, limitSeconds: 280 }).state, "in-progress");

  // An apply: while the follower is applying a saved edit, a result that reads the running code leads with that.
  const follower = { v: 1, pid: 1, mode: "local", options: { root: "/p" }, slug: "p", startedAt: "2026-12-04T10:00:00.000Z", applies: 0, unchanged: 0, watching: ["apps/api"], alive: true } as any;
  assert.match(editInFlight({ ...follower, state: "applying" }, "railway_up"), /^NOT YET THE CODE YOU SAVED: an edit is being applied right now/);
  assert.equal(editInFlight({ ...follower, state: "watching" }, "railway_up"), "", "and says nothing once nothing is in flight");
});

// The tools built after the six: each in its own file beside this one, run as part of this file.
import "./mcp/sandboxes.test.ts";
import "./mcp/inside.test.ts";
import "./mcp/ship.test.ts";
import "./mcp/tools.test.ts";

test("the workspace tools' path evaluates the Railway file once, and again only when the file changes", async () => {
  const { mkdirSync: dir, mkdtempSync: scratch, rmSync: remove, writeFileSync: write, utimesSync, realpathSync } = await import("node:fs");
  const { siteFor, siteForChannel } = await import("../mcp/remote.ts");
  // A small Railway file, under this repository (test/.tmp, ignored) so that its import of the SDK resolves.
  dir(join(import.meta.dirname, ".tmp"), { recursive: true });
  const root = realpathSync(scratch(join(import.meta.dirname, ".tmp", "site-kept-")));
  process.on("exit", () => remove(root, { recursive: true, force: true }));
  dir(join(root, ".railway"), { recursive: true });
  const file = join(root, ".railway", "railway.ts");
  const source = 'import { defineRailway, project, redis } from "railway/iac";\n\nexport default defineRailway(() => project("kept", { resources: [redis("cache")] }));\n';
  write(file, source);
  const options = { cwd: root, environment: "local", maxReplicas: 2 };
  const first = siteForChannel(options as never);
  // The same file, unchanged: the very same evaluation, no child process.
  const began = performance.now();
  for (let turn = 0; turn < 20; turn += 1) assert.equal(siteForChannel(options as never), first);
  assert.ok(performance.now() - began < 200, `twenty kept answers took ${Math.round(performance.now() - began)} ms`);
  assert.deepEqual([first.slug, first.root, first.stateDir], [siteFor(options as never).slug, root, join(root, ".railway", "local")]);
  // Another instance of the same checkout is its own site.
  assert.notEqual(siteForChannel({ ...options, instance: "b" } as never).slug, first.slug);
  // The file changes (its size, or only its time): evaluated again.
  write(file, `${source}\n// edited\n`);
  const second = siteForChannel(options as never);
  assert.notEqual(second, first);
  utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.notEqual(siteForChannel(options as never), second);
  // siteFor itself keeps nothing: every other caller evaluates as before.
  assert.notEqual(siteFor(options as never), siteFor(options as never));
});
