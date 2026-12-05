import assert from "node:assert/strict";
import { test } from "node:test";
import { drift } from "../src/drift.ts";
import type { Difference } from "../src/environment.ts";
import type { ProjectDefinition } from "../src/graph.ts";
import { facts } from "./fixtures/environment-facts.ts";
import { changedServices, compareData, dependencies, deployWaves, permanent, planMerge, renderPlan, serviceRoots } from "./harness/merge-trigger.ts";
import type { DataFacts } from "./harness/merge-trigger.ts";

// Offline: the pure half of the merge stand-in (test/harness/merge-trigger.ts)
// and of "production moved" (src/drift.ts). No network, no git.

const project: ProjectDefinition = {
  name: "launchpad",
  resources: [
    { address: "service.web", type: "service", name: "web", source: { type: "empty", rootDirectory: "apps/web" }, variables: { API_URL: { type: "literal", value: "http://${{api.RAILWAY_PRIVATE_DOMAIN}}:${{api.PORT}}" } } },
    {
      address: "service.api",
      type: "service",
      name: "api",
      source: { type: "empty", rootDirectory: "apps/api" },
      deploy: { preDeployCommand: ["bun run src/migrate.ts"] },
      variables: { DATABASE_URL: { type: "reference", resource: "database.db", output: "DATABASE_URL" }, WEB_ORIGIN: { type: "literal", value: "https://${{web.RAILWAY_PUBLIC_DOMAIN}}" } },
    },
    { address: "service.worker", type: "service", name: "worker", source: { type: "empty", rootDirectory: "/apps/worker/" }, variables: { DATABASE_URL: { type: "reference", resource: "database.db", output: "DATABASE_URL" } } },
    { address: "service.trending", type: "service", kind: "function", name: "trending", source: { type: "image", image: "ghcr.io/railwayapp/function-bun:1.4.0" } },
    { address: "database.db", type: "database", name: "db", engine: "postgres", image: "postgres:18" },
  ],
};
const roots = serviceRoots(project);
const live = ["web", "api", "worker", "trending", "db"];

test("service roots are the code services, by root directory", () => {
  assert.deepEqual(roots, { web: "apps/web", api: "apps/api", worker: "/apps/worker/" });
});

test("changed paths map to the services whose root holds them", () => {
  assert.deepEqual(changedServices(["apps/api/src/index.ts", "apps/api/migrations/003_x.sql", ".railway/railway.ts"], roots), ["api"]);
  assert.deepEqual(changedServices(["apps/web/views.js", "apps/worker/main.py"], roots), ["web", "worker"]);
  // A sibling whose name starts the same is not inside the root.
  assert.deepEqual(changedServices(["apps/api-docs/readme.md", "README.md"], roots), []);
  assert.deepEqual(changedServices(["anything"], { mono: "" }), ["mono"]);
});

test("dependencies read references and templates", () => {
  const reads = dependencies(project);
  assert.deepEqual(reads.web, ["api"]);
  assert.deepEqual(reads.api, ["db", "web"]);
  assert.deepEqual(reads.worker, ["db"]);
});

test("the service that migrates goes before the service that reads it, even in a cycle", () => {
  assert.deepEqual(deployWaves(project, ["web", "api"]), [["api"], ["web"]]);
  assert.deepEqual(deployWaves(project, ["web"]), [["web"]]);
  // worker reads only db (not deploying): it is ready at once, beside the api once the cycle is cut.
  const waves = deployWaves(project, ["worker", "web", "api"]);
  assert.ok(waves.flat().indexOf("api") < waves.flat().indexOf("web"));
  assert.deepEqual(waves.flat().sort(), ["api", "web", "worker"]);
  assert.deepEqual(deployWaves(project, []), []);
});

const config: Difference[] = [
  { resource: "handle-audit", field: "function", file: "declared" },
  { resource: "api", field: "variable HANDLE_RENAMES", file: "on" },
  { resource: "api", field: "start command", file: "sh -c …", environment: "sh -c …" },
  { resource: "api", field: "pre-deploy", file: "sh -c …", environment: "sh -c …" },
  { resource: "web", field: "start command", file: "sh -c …", environment: "sh -c …" },
];

test("a merge that changes the api, web and the IaC file", () => {
  const plan = planMerge({ before: "a".repeat(40), after: "b".repeat(40), file: project, roots, config, changed: ["apps/api/src/index.ts", "apps/web/views.js", ".railway/railway.ts", ".railway/functions/handle-audit.ts"], live });
  assert.deepEqual(plan.waves, [["api"], ["web"]]);
  assert.deepEqual(plan.added, ["handle-audit"]);
  assert.deepEqual(plan.untouched, ["db", "trending", "worker"]);
  assert.deepEqual(plan.source.map(entry => entry.service), ["api", "web"]);
  assert.equal(plan.nothingToShip, false);
  const text = renderPlan(plan, "prod");
  assert.match(text, /\+ handle-audit: function/);
  assert.match(text, /\+ api: variable HANDLE_RENAMES {2}= on/);
  assert.match(text, /1\. api\n\s+2\. web/);
  assert.match(text, /Left alone: db, trending, worker/);
});

test("a variable alone redeploys its service and nothing else", () => {
  const plan = planMerge({ before: "a", after: "b", file: project, roots, config: [{ resource: "worker", field: "variable BATCH", file: "50", environment: "20" }], changed: [".railway/railway.ts"], live });
  assert.deepEqual(plan.waves, [["worker"]]);
  assert.deepEqual(plan.untouched, ["api", "db", "trending", "web"]);
  assert.match(renderPlan(plan, "prod"), /~ worker: variable BATCH {2}20 -> 50/);
});

test("the same merge again: nothing to ship", () => {
  // The environment already runs the commit: no config difference, and the sources are what runs.
  const plan = planMerge({ before: "a", after: "b", file: project, roots, config: [], changed: ["apps/api/src/index.ts", "apps/web/views.js"], live, alreadyLive: ["api", "web", "worker"] });
  assert.equal(plan.nothingToShip, true);
  assert.deepEqual(plan.waves, []);
  assert.match(renderPlan(plan, "prod"), /Nothing to ship/);
});

test("a removed service is neither deployed nor counted as left alone", () => {
  const plan = planMerge({ before: "a", after: "b", file: project, roots, config: [{ resource: "old-cron", field: "function", environment: "exists" }], changed: [], live: [...live, "old-cron"] });
  assert.deepEqual(plan.removed, ["old-cron"]);
  assert.equal(plan.nothingToShip, false);
  assert.ok(!plan.untouched.includes("old-cron"));
});

test("what the platform gives a database is not a difference a merge made", () => {
  assert.equal(permanent({ resource: "db", field: "variable RAILWAY_DEPLOYMENT_DRAINING_SECONDS", environment: "60" }, project), true);
  assert.equal(permanent({ resource: "db", field: "start command", environment: "docker-entrypoint.sh" }, project), true);
  // A variable the file sets on a database, and anything on a service, still counts.
  assert.equal(permanent({ resource: "db", field: "variable POSTGRES_DB", file: "app", environment: "railway" }, project), false);
  assert.equal(permanent({ resource: "api", field: "start command", environment: "x" }, project), false);
});

const data = (overrides: Partial<DataFacts> = {}): DataFacts => ({
  migration: { version: 2, name: "002_credentials", count: 2 },
  users: { count: 3, md5Rows: "u1" },
  posts: { count: 10, md5Rows: "p" },
  follows: { count: 5, md5Rows: "f" },
  likes: { count: 7, md5Rows: "l" },
  handlesHeldTwice: 1,
  uniqueIndexes: ["users_handle_key"],
  renames: null,
  handles: { "1": "fern", "2": "moss", "3": "Fern" },
  ...overrides,
});

test("data: a recorded rename is the only change allowed to users", () => {
  const after = data({ migration: { version: 3, name: "003_unique_handles", count: 3 }, users: { count: 3, md5Rows: "u2" }, handlesHeldTwice: 0, handles: { "1": "fern", "2": "moss", "3": "fern_2" }, renames: [{ userId: 3, oldHandle: "Fern", newHandle: "fern_2" }] });
  const result = compareData(data(), after);
  assert.equal(result.ok, true);
  assert.deepEqual(result.renamed, [{ userId: 3, from: "Fern", to: "fern_2" }]);
});

test("data: an unrecorded rename, a lost user or a changed post fails", () => {
  assert.equal(compareData(data(), data({ handles: { "1": "fern", "2": "moss", "3": "fern_2" }, renames: [] })).ok, false);
  assert.equal(compareData(data(), data({ users: { count: 2, md5Rows: "u3" }, handles: { "1": "fern", "2": "moss" } })).ok, false);
  assert.equal(compareData(data(), data({ posts: { count: 10, md5Rows: "other" } })).ok, false);
  assert.equal(compareData(data(), data({ likes: { count: 6, md5Rows: "l" } })).ok, false);
  assert.equal(compareData(data(), data()).ok, true);
});

test("drift: an unchanged environment is not behind", () => {
  const result = drift(facts(), facts());
  assert.equal(result.behind, false);
  assert.deepEqual(result.config, []);
  assert.deepEqual(result.deployments, []);
});

test("drift: a ship after the snapshot names the variable, the new service and the deployments", () => {
  const then = facts();
  const now = facts();
  const api = now.services.find(service => service.name === "api")!;
  api.config = { ...api.config, variables: { ...(api.config.variables ?? {}), HANDLE_RENAMES: { value: "on" } } };
  api.deployed = { ...api.deployed!, id: "dep-api-2" };
  const web = now.services.find(service => service.name === "web")!;
  web.deployed = { ...web.deployed!, id: "dep-web-2" };
  now.services.push({ ...now.services.find(service => service.name === "hello")!, id: "id-audit", name: "handle-audit", deployed: { id: "dep-audit", status: "SUCCESS" } });
  const result = drift(then, now);
  assert.equal(result.behind, true);
  assert.deepEqual(result.config.find(change => change.field === "variable HANDLE_RENAMES"), { resource: "api", field: "variable HANDLE_RENAMES", now: "on" });
  assert.ok(result.config.some(change => change.resource === "handle-audit" && change.now === "exists"));
  assert.deepEqual(result.deployments, [
    { service: "api", was: "dep-api", now: "dep-api-2" },
    { service: "handle-audit", now: "dep-audit" },
    { service: "web", was: "dep-web", now: "dep-web-2" },
  ]);
  assert.ok(result.summary.some(line => /api: variable HANDLE_RENAMES is new/.test(line)));
  // Never a value of a secret.
  assert.ok(!JSON.stringify(result).includes("postgres://"));
});

test("drift: a start command that differs only past the printed cut is told apart by a fingerprint", () => {
  const then = facts();
  const now = facts();
  const long = `sh -c '${"x".repeat(200)}`;
  then.services.find(service => service.name === "web")!.config.deploy = { startCommand: `${long}a'` };
  now.services.find(service => service.name === "web")!.config.deploy = { startCommand: `${long}b'` };
  const change = drift(then, now).config.find(entry => entry.resource === "web" && entry.field === "start command")!;
  assert.match(change.was!, /^sha256:/);
  assert.notEqual(change.was, change.now);
});
