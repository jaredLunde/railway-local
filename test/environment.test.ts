import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { databaseEngine, differences, fetchEnvironment, isSnapshotPath, looksSecret, parseRef, readSnapshot, scopeSnapshot, toProject, withTree } from "../src/environment.ts";
import type { EnvironmentFacts } from "../src/environment.ts";
import type { Gql } from "../src/environment.ts";
import { evaluate } from "../src/evaluate.ts";
import { applyRemembered, chooseImage, remember, resolveDeployed } from "../src/images.ts";
import type { Probe } from "../src/images.ts";
import { imageReference, planLocal } from "../src/plan.ts";
import type { LocalPlan, PlanInputs } from "../src/plan.ts";
import { WaveTracker, beginRun, emit, openEvents, startBudget, startTimeoutOverride, stretchHealthchecks } from "../src/progress.ts";
import { SECRETS, facts, service as serviceFacts } from "./fixtures/environment-facts.ts";

// Offline: no Docker, no network. The API is a canned answer; the CLI tests
// at the end run the real binary on a snapshot file (planning needs neither).

const here = import.meta.dirname;
const demo = join(here, "..", "demo", ".railway", "railway.ts");
const RLOCAL = join(here, "..", "bin", "rlocal");
const TMP = join(here, ".tmp");

function inputs(overrides: Partial<PlanInputs> = {}): PlanInputs & { generated: string[] } {
  const generated: string[] = [];
  return {
    root: "/project",
    environment: "local",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: key => {
      generated.push(key);
      return `generated-for-${key}`;
    },
    overrides: {},
    resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }),
    maxReplicas: 2,
    holdsData: () => true,
    generated,
    ...overrides,
  };
}

const find = (plan: LocalPlan, name: string) => {
  const found = plan.services.find(candidate => candidate.name === name);
  assert.ok(found, `service ${name}`);
  return found;
};

function livePlan(overrides: Partial<PlanInputs> = {}, options: Parameters<typeof facts>[0] = {}) {
  const converted = toProject(facts(options));
  const given = inputs({ deployed: converted.deployed, credentials: converted.credentials, ...overrides });
  return { converted, given, plan: planLocal(converted.project, given) };
}

// ---- H1: environment -> graph ----------------------------------------------

test("an environment converts to the kinds the planner knows", () => {
  const { project } = toProject(facts());
  const kinds = Object.fromEntries(project.resources.map(resource => [resource.address, resource.type === "database" ? resource.engine : resource.kind ?? resource.type]));
  assert.deepEqual(kinds, {
    "service.api": "image",
    "service.web": "image",
    "service.worker": "image",
    "service.hello": "function",
    "service.heartbeat": "function",
    "database.db": "postgres",
    "database.cache": "redis",
    "volume.db-volume": "volume",
    "volume.cache-volume": "volume",
    "volume.worker-journal": "volume",
    "bucket.uploads": "bucket",
  });
});

test("a repository source and a `railway up` source are code, with root directory, branch and builder", () => {
  const github = toProject(facts({ api: "github" })).project.resources.find(resource => resource.name === "api")!;
  assert.deepEqual(github.source, { type: "github", repo: "acme/launchpad", branch: "main", rootDirectory: "apps/api" });
  assert.equal(github.build?.builder, "RAILPACK");
  const up = toProject(facts({ api: "up" })).project.resources.find(resource => resource.name === "api")!;
  assert.deepEqual(up.source, { type: "empty", rootDirectory: "apps/api" });
  const plan = planLocal(toProject(facts({ api: "up" })).project, inputs());
  assert.equal(find(plan, "api").kind, "code");
  assert.equal(find(plan, "api").build?.context, "/project/apps/api");
});

test("deploy settings, volumes, domains and proxies carry over", () => {
  const { plan } = livePlan();
  assert.deepEqual(plan.services.map(service => service.name).sort(), ["api", "cache", "db", "heartbeat", "hello", "web", "worker"]);
  const api = find(plan, "api");
  assert.equal(api.port, 8080);
  assert.equal(api.healthcheck?.path, "/health");
  assert.equal(api.healthcheck?.timeoutSec, 45);
  assert.equal(api.preDeploy.length, 1);
  assert.equal(api.declaredReplicas, 3);
  assert.equal(api.replicas, 2);
  assert.equal(api.restart, "on-failure:10");
  assert.equal(find(plan, "heartbeat").cron, "*/5 * * * *");
  assert.equal(find(plan, "heartbeat").restart, "no");
  assert.equal(find(plan, "hello").port, 3000);
  assert.deepEqual(find(plan, "db").volumes, [{ volume: "db-volume", mountPath: "/var/lib/postgresql/data" }]);
  assert.deepEqual(find(plan, "cache").volumes, [{ volume: "cache-volume", mountPath: "/data" }]);
  assert.deepEqual(find(plan, "worker").volumes, [{ volume: "worker-journal", mountPath: "/data" }]);
  assert.deepEqual(find(plan, "db").tcp, [{ internal: 5432, host: 5432 }]);
  assert.deepEqual(plan.buckets, [{ name: "uploads", bucket: "uploads-local" }]);
  assert.ok(plan.notEmulated.some(note => note.subject === "web" && note.message.includes("www.example.com")));
  assert.deepEqual(plan.volumes, ["cache-volume", "db-volume", "worker-journal"]);
});

test("references keep their structure and are re-pointed at the local stack", () => {
  const { plan } = livePlan();
  const api = find(plan, "api");
  assert.equal(api.env.DATABASE_URL!.value, `postgresql://postgres:${SECRETS.postgres}@db.railway.internal:5432/railway`);
  assert.equal(api.env.DATABASE_URL!.detail, "db.DATABASE_URL");
  assert.equal(api.env.REDIS_URL!.value, `redis://default:${SECRETS.redis}@cache.railway.internal:6379`);
  assert.equal(api.env.WEB_ORIGIN!.value, "http://web.launchpad-prod.localhost");
  assert.equal(api.env.HELLO_URL!.value, "http://hello.railway.internal:3000");
  assert.equal(find(plan, "web").env.API_URL!.value, "http://api.launchpad-prod.localhost");
  assert.equal(api.env.BUCKET_NAME!.value, "uploads-local");
  assert.deepEqual(api.dependsOn.sort(), ["cache", "db", "railway-storage"]);
  assert.ok(api.refs.some(reference => reference.variable === "DATABASE_URL" && reference.target === "db" && reference.output === "DATABASE_URL"));
  // The database's own derived variables resolve through the environment's templates.
  assert.equal(find(plan, "db").env.PGPASSWORD!.value, SECRETS.postgres);
  assert.equal(find(plan, "db").env.DATABASE_PUBLIC_URL!.value, `postgresql://postgres:${SECRETS.postgres}@localhost:5432/railway`);
});

test("a domain or TCP proxy the environment spells out literally becomes the reference it stands for", () => {
  const { plan, converted } = livePlan();
  const api = find(plan, "api");
  assert.equal(api.env.WEB_CALLBACK!.value, "http://web.launchpad-prod.localhost/callback");
  assert.equal(api.env.DB_VIA_PROXY!.value, "postgresql://postgres@localhost:5432/railway");
  assert.ok(converted.notes.some(note => note.subject === "api" && note.message.includes("web-production.up.railway.app")));
  for (const entry of Object.values(api.env)) assert.ok(!entry.value.includes("up.railway.app") && !entry.value.includes("proxy.rlwy.net"), entry.value);
});

test("shared variables come with the environment; sealed ones are asked for like preserve()", () => {
  const { plan } = livePlan();
  const api = find(plan, "api");
  assert.equal(api.env.TEAM_TOKEN!.value, SECRETS.shared);
  assert.equal(api.env.TEAM_TOKEN!.detail, "shared.TEAM_TOKEN");
  assert.equal(api.env.PAYMENTS_API_KEY!.origin, "missing");
  assert.ok(plan.warnings.some(note => note.subject === "api" && note.message.includes("PAYMENTS_API_KEY")));
  const withLocal = livePlan({ overrides: { PAYMENTS_API_KEY: "local-key", TEAM_TOKEN: "mine" } }).plan;
  assert.equal(find(withLocal, "api").env.PAYMENTS_API_KEY!.value, "local-key");
  assert.equal(find(withLocal, "api").env.TEAM_TOKEN!.value, "mine");
});

test("the environment's secrets are used as they are: nothing is generated in their place", () => {
  const { plan, given } = livePlan();
  assert.equal(find(plan, "db").env.POSTGRES_PASSWORD!.value, SECRETS.postgres);
  assert.equal(find(plan, "db").env.POSTGRES_PASSWORD!.origin, "environment");
  assert.equal(find(plan, "cache").env.REDIS_PASSWORD!.value, SECRETS.redis);
  assert.equal(find(plan, "api").env.SESSION_SECRET!.value, SECRETS.session);
  // Only the local bucket server's credentials are made here.
  assert.deepEqual(given.generated.sort(), ["storage.ACCESS_KEY_ID", "storage.SECRET_ACCESS_KEY"]);
});

test("every value that holds a secret has a masked form that does not", () => {
  const { plan } = livePlan();
  const all = Object.values(SECRETS);
  let masked = 0;
  for (const service of plan.services) {
    for (const [name, entry] of Object.entries(service.env)) {
      const holds = all.filter(secret => entry.value.includes(secret));
      if (holds.length === 0) continue;
      masked += 1;
      assert.ok(entry.masked !== undefined, `${service.name}.${name} has no masked form`);
      for (const secret of holds) assert.ok(!entry.masked!.includes(secret), `${service.name}.${name} masked form leaks`);
    }
  }
  assert.ok(masked >= 12, `only ${masked} masked entries`);
  const api = find(plan, "api");
  assert.equal(api.env.DATABASE_URL!.masked, "postgresql://postgres:•••@db.railway.internal:5432/railway");
  assert.equal(api.env.STRIPE!.masked, "•••");
  assert.equal(api.env.REPLICA_DSN!.masked, "•••");
  assert.equal(api.env.LOG_LEVEL!.masked, undefined);
  assert.equal(find(plan, "db").env.PGPORT!.masked, undefined);
});

test("what counts as a secret among an environment's variables", () => {
  const yes: Array<[string, string]> = [
    ["POSTGRES_PASSWORD", "hunter2hunter2"],
    ["STRIPE", "sk_live_abcdefghijklmnop"],
    ["GH", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc"],
    ["ANYTHING", "9f8e7d6c5b4a39281706f5e4d3c2b1a0"],
    ["DSN", "https://abc123@o1.ingest.sentry.io/1"],
    ["REPLICA", "postgres://user:pass@host/db"],
    ["API_KEY", "short"],
    ["SIGNING_KEY", "abc"],
    ["CERT", "-----BEGIN PRIVATE KEY-----\nabc"],
  ];
  const no: Array<[string, string]> = [
    ["PORT", "8080"],
    ["PGPORT", "5432"],
    ["SSL_CERT_DAYS", "820"],
    ["LOG_LEVEL", "info"],
    ["DATABASE_URL", "${{db.DATABASE_URL}}"],
    ["URL", "postgresql://${{PGUSER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/x"],
    ["PGDATA", "/var/lib/postgresql/data/pgdata"],
    ["FEATURE", "true"],
    ["REGION", "us-west1"],
    ["IMAGE", "release-candidate-build-2026-12-04"],
    ["EMPTY", ""],
    ["TOKEN_TTL", "3600"],
  ];
  for (const [name, value] of yes) assert.equal(looksSecret(name, value), true, `${name}=${value}`);
  for (const [name, value] of no) assert.equal(looksSecret(name, value), false, `${name}=${value}`);
});

test("a database is told by its image, backed by a volume or its variables", () => {
  assert.equal(databaseEngine("ghcr.io/railwayapp-templates/postgres-ssl:18", [], true), "postgres");
  assert.equal(databaseEngine("postgres:17", ["POSTGRES_PASSWORD"], false), "postgres");
  assert.equal(databaseEngine("pgvector/pgvector:pg17", [], true), "postgres");
  assert.equal(databaseEngine("redis:8.2", [], true), "redis");
  assert.equal(databaseEngine("railwayapp/redis:8.2", ["REDIS_PASSWORD"], false), "redis");
  assert.equal(databaseEngine("mysql:9", [], true), "mysql");
  assert.equal(databaseEngine("mongo:8", [], true), "mongo");
  assert.equal(databaseEngine("mongo-express:1", [], true), undefined);
  assert.equal(databaseEngine("redis:8.2", [], false), undefined, "a bare redis image with no volume and no credentials is just an image");
  assert.equal(databaseEngine("acme/postgres-exporter:1", [], true), undefined);
  assert.equal(databaseEngine(undefined, ["POSTGRES_PASSWORD"], true), undefined);
});

test("references to the environment: ids, a snapshot path, or an error", () => {
  const p = "66436068-b2c0-4411-8be8-3af7be28991d";
  const e = "13840efe-6535-4262-b40c-5de86683560d";
  assert.deepEqual(parseRef(`${p}/${e}`), { project: p, environment: e });
  assert.deepEqual(parseRef(e), { environment: e });
  assert.throws(() => parseRef("production"), /takes <projectId>\/<environmentId>/);
  assert.equal(isSnapshotPath(`${p}/${e}`, here), false);
  assert.equal(isSnapshotPath("fixtures/cli-postgres-variables.json", here), true);
  assert.equal(isSnapshotPath("fixtures/nope.json", here), false);
  assert.throws(() => readSnapshot(join(here, "fixtures", "cli-postgres-variables.json")), /not an environment snapshot/);
});

test("fetching asks only queries, checks the project, and picks the deployment that runs", async () => {
  const asked: string[] = [];
  const environment = "13840efe-6535-4262-b40c-5de86683560d";
  const gql: Gql = async <T>(query: string, variables: Record<string, unknown> = {}) => {
    asked.push(query);
    assert.ok(!/\bmutation\b/.test(query), "a mutation was sent");
    if (query.includes("serviceInstances")) {
      return {
        environment: {
          id: environment,
          name: "production",
          projectId: "p-1",
          config: {
            services: { "s-api": { variables: { A: { value: "${{db.DATABASE_URL}}" } }, networking: { tcpProxies: { "5432": {} } } }, "s-old": {} },
            sharedVariables: { S: { value: "x" } },
            volumes: { "v-1": { sizeMB: 5000, region: "us-west1" } },
          },
          serviceInstances: {
            edges: [
              { node: { serviceId: "s-api", serviceName: "api", builder: "RAILPACK", latestDeployment: { id: "d-3", status: "FAILED", meta: {} }, activeDeployments: [{ id: "d-2", status: "SUCCESS", meta: { image: "img:2", imageDigest: "sha256:22" } }], domains: { serviceDomains: [{ domain: "api.example", targetPort: 8080 }], customDomains: [] } } },
              { node: { serviceId: "s-old", serviceName: "old", builder: "RAILPACK", latestDeployment: { id: "d-9", status: "CRASHED", meta: {} }, activeDeployments: [], domains: null } },
            ],
          },
          volumeInstances: { edges: [{ node: { id: "vi-1", externalId: "rbsv_1", mountPath: "/data", state: "READY", serviceId: "s-api", volume: { id: "v-1", name: "data" } } }] },
          bucketInstances: { edges: [{ node: { region: "sjc", bucket: { id: "b-1", name: "uploads" } } }] },
          deploymentTriggers: { edges: [{ node: { serviceId: "s-api", branch: "main", repository: "acme/x" } }] },
          variables: { edges: [{ node: { name: "A", serviceId: "s-api", isSealed: false } }, { node: { name: "KEY", serviceId: "s-api", isSealed: true } }] },
        },
      } as T;
    }
    // The second request: the project's name, every service's variables and the proxied services' TCP proxies, in one document.
    if (query.includes("v0: variables(")) {
      assert.match(query, /project\(id: \$p\) \{ name \}/);
      assert.match(query, /v1: variables\(/);
      assert.match(query, /t0: tcpProxies\(/);
      assert.ok(!/t1: tcpProxies\(/.test(query), "TCP proxies were asked for a service that has none");
      assert.deepEqual(variables, { p: "p-1", e: environment, s0: "s-api", s1: "s-old" });
      return { project: { name: "acme" }, v0: { A: "rendered" }, v1: { A: "rendered" }, t0: [{ domain: "proxy.example", proxyPort: 1234, applicationPort: 5432 }] } as T;
    }
    if (query.includes("project(id")) return { project: { name: "acme" } } as T;
    if (query.includes("tcpProxies(")) return { tcpProxies: [{ domain: "proxy.example", proxyPort: 1234, applicationPort: 5432 }] } as T;
    if (query.includes("deployments(")) return { deployments: { edges: variables.input && (variables.input as { serviceId: string }).serviceId === "s-old" ? [{ node: { id: "d-7", status: "SUCCESS", meta: { image: "old:7" } } }] : [] } } as T;
    if (query.includes("variables(")) return { variables: { A: "rendered" } } as T;
    throw new Error(`unexpected query ${query}`);
  };
  const read = await fetchEnvironment({ environment }, gql, "test");
  assert.equal(read.project.name, "acme");
  const api = read.services.find(service => service.name === "api")!;
  assert.deepEqual(api.deployed, { id: "d-2", status: "SUCCESS", image: "img:2", imageDigest: "sha256:22" });
  assert.deepEqual(api.latest, { id: "d-3", status: "FAILED" });
  assert.equal(api.branch, "main");
  assert.deepEqual(api.sealed, ["KEY"]);
  assert.deepEqual(api.rendered, { A: "rendered" });
  assert.deepEqual(api.tcpProxies, [{ domain: "proxy.example", proxyPort: 1234, applicationPort: 5432 }]);
  // No active deployment: the newest successful one is looked up.
  assert.deepEqual(read.services.find(service => service.name === "old")!.deployed, { id: "d-7", status: "SUCCESS", image: "old:7" });
  assert.deepEqual(read.volumes, [{ id: "v-1", name: "data", instanceId: "vi-1", externalId: "rbsv_1", mountPath: "/data", serviceId: "s-api", sizeMB: 5000, region: "us-west1", state: "READY" }]);
  assert.deepEqual(read.buckets, [{ id: "b-1", name: "uploads", region: "sjc" }]);
  // Two requests for the whole environment, and one more only for the service with no active successful deployment.
  assert.equal(asked.length, 3);
  assert.equal(asked.filter(query => query.includes("deployments(")).length, 1);
  await assert.rejects(() => fetchEnvironment({ project: "someone-else", environment }, gql, "test"), /belongs to project p-1/);

  // An API that refuses the combined document is asked piece by piece, with the same result.
  const pieces: Gql = async <T>(query: string, variables: Record<string, unknown> = {}) => {
    if (query.includes("v0: variables(")) throw new Error("Railway GraphQL (400): query is too complex");
    return gql<T>(query, variables);
  };
  assert.deepEqual({ ...(await fetchEnvironment({ environment }, pieces, "test")), fetchedAt: "" }, { ...read, fetchedAt: "" });
});

// ---- the file and the environment side by side -----------------------------

test("differences between the IaC file and the environment name what differs and never a secret", () => {
  const file = evaluate(demo, { environment: "local" }).project;
  const live = toProject(facts()).project;
  const rows = differences(file, live);
  const has = (resource: string, field: string) => rows.find(row => row.resource === resource && row.field === field);
  assert.deepEqual(has("api", "source"), { resource: "api", field: "source", file: "code in ./apps/api", environment: "image oven/bun:1.4" });
  assert.ok(has("api", "start command"));
  assert.ok(has("api", "pre-deploy"));
  assert.equal(has("api", "replicas"), undefined, "three replicas in the same regions is not a difference");
  assert.equal(has("web", "replicas"), undefined, "one replica is one replica");
  assert.deepEqual(has("web", "custom domains"), { resource: "web", field: "custom domains", environment: "www.example.com" });
  assert.deepEqual(has("api", "variable STRIPE"), { resource: "api", field: "variable STRIPE", environment: "(secret)" });
  assert.deepEqual(has("api", "variable LOG_LEVEL"), { resource: "api", field: "variable LOG_LEVEL", environment: "info" });
  assert.equal(has("api", "variable SESSION_SECRET"), undefined, "a generated secret in the file and its value in the environment are the same thing");
  assert.equal(has("api", "variable PAYMENTS_API_KEY"), undefined);
  assert.equal(has("api", "variable DATABASE_URL"), undefined, "a reference in the file and the same template in the environment are equal");
  assert.equal(has("db", "variable POSTGRES_PASSWORD"), undefined, "a database's standard variables are implied by the file");
  assert.equal(has("db", "volume mounted at"), undefined);
  assert.deepEqual(has("cache", "volume mounted at"), { resource: "cache", field: "volume mounted at", file: "/bitnami", environment: "/data" });
  assert.deepEqual(has("cache", "source"), { resource: "cache", field: "source", file: "image railwayapp/redis:8.2", environment: "image redis:8.2" });
  const text = JSON.stringify(rows);
  for (const secret of Object.values(SECRETS)) assert.ok(!text.includes(secret), "a secret value is in the differences");

  const without = toProject({ ...facts(), buckets: [], services: facts().services.filter(service => service.name !== "hello").concat(serviceFacts("extra", { config: { source: { image: "nginx:1" } } })) }).project;
  const second = differences(file, without);
  assert.ok(second.some(row => row.resource === "uploads" && row.field === "bucket" && row.file === "declared" && row.environment === undefined));
  assert.ok(second.some(row => row.resource === "hello" && row.field === "function" && row.file === "declared"));
  assert.ok(second.some(row => row.resource === "extra" && row.field === "service" && row.environment === "exists"));
  assert.deepEqual(differences(live, live), []);
});

// ---- H2: what is already built ---------------------------------------------

test("every service runs the image its deployment ran, pinned to the digest", () => {
  const { plan } = livePlan();
  const api = find(plan, "api");
  assert.equal(api.image, `oven/bun@sha256:${"a".repeat(64)}`);
  assert.deepEqual(api.deployed, { image: "oven/bun:1.4", ref: `oven/bun@sha256:${"a".repeat(64)}`, digest: `sha256:${"a".repeat(64)}`, deploymentId: "dep-api" });
  assert.equal(api.build, undefined);
  assert.equal(find(plan, "db").image, `ghcr.io/railwayapp-templates/postgres-ssl@sha256:${"e".repeat(64)}`);
  assert.equal(imageReference("localhost:5000/team/app:v1", "sha256:1"), "localhost:5000/team/app@sha256:1");
  assert.equal(imageReference("localhost:5000/app", "sha256:1"), "localhost:5000/app@sha256:1");
  assert.equal(imageReference("app:v1"), "app:v1");
  assert.equal(imageReference("app@sha256:9", "sha256:1"), "app@sha256:9");
});

test("a code service not under edit runs its deployed image and keeps a build to fall back on", () => {
  const { plan } = livePlan({}, { api: "github" });
  const api = find(plan, "api");
  assert.equal(api.kind, "code");
  assert.equal(api.build, undefined);
  assert.equal(api.image, `registry.railway.internal/4e445fcc@sha256:${"a".repeat(64)}`);
  assert.equal(api.start, "bun run src/index.ts");
  assert.equal(api.fallback?.build.context, "/clones/acme/launchpad/apps/api");
  assert.equal(api.fallback?.build.builder, "railpack");
  assert.equal(api.fallback?.image, "rlocal/launchpad-prod-api:latest");
  assert.deepEqual(api.fallback?.preDeploy, ["bun run src/migrate.ts"]);
});

test("`tree` builds the named service from the working tree; the rest stay deployed", () => {
  const { plan } = livePlan({ slice: { tree: ["api"] } }, { api: "github" });
  const api = find(plan, "api");
  assert.equal(api.tree, true);
  assert.equal(api.deployed, undefined);
  assert.equal(api.build?.context, "/clones/acme/launchpad/apps/api");
  assert.equal(api.image, "rlocal/launchpad-prod-api:latest");
  assert.ok(find(plan, "db").deployed);
  assert.ok(find(plan, "web").deployed);
});

test("an explicit image wins over the deployed one; tree and image together are refused; unknown names are refused", () => {
  const { plan } = livePlan({ slice: { images: { api: "mine/api:dev" } } }, { api: "github" });
  assert.equal(find(plan, "api").image, "mine/api:dev");
  assert.equal(find(plan, "api").deployed, undefined);
  assert.throws(() => livePlan({ slice: { images: { api: "mine/api:dev" }, tree: ["api"] } }, { api: "github" }), /both tree and image/);
  assert.throws(() => livePlan({ slice: { tree: ["nope"] } }), /nope \(tree\)/);
});

test("`tree` on a service that is only an image says what is missing, unless the IaC file describes its code", () => {
  assert.throws(() => livePlan({ slice: { tree: ["api"] } }), /api as tree, but nothing here says where its code is: it runs the image oven\/bun:1\.4/);
  const converted = toProject(facts());
  const file = evaluate(demo, { environment: "local" });
  const merged = withTree(converted.project, file.project, ["api"]);
  const plan = planLocal(merged, inputs({ root: file.root, deployed: converted.deployed, credentials: converted.credentials, slice: { tree: ["api"] } }));
  const api = find(plan, "api");
  assert.equal(api.kind, "code");
  assert.equal(api.build?.context, join(file.root, "apps", "api"));
  assert.equal(api.build?.startCommand, "bun run src/index.ts");
  assert.deepEqual(api.preDeploy, ["bun run src/migrate.ts"]);
  // Its variables are still the environment's.
  assert.equal(api.env.SESSION_SECRET!.value, SECRETS.session);
  assert.equal(api.env.LOG_LEVEL!.value, "info");
  // Untouched: no file, no tree, or a service the file does not have.
  assert.equal(withTree(converted.project, undefined, ["api"]), converted.project);
  assert.equal(withTree(converted.project, file.project, []), converted.project);
});

test("planning from the file beside an environment: deployed images with the commands they were deployed with", () => {
  const converted = toProject(facts());
  const file = evaluate(demo, { environment: "local" });
  const plan = planLocal(file.project, inputs({ root: file.root, deployed: converted.deployed, credentials: converted.credentials, slice: { tree: ["web"] } }));
  const api = find(plan, "api");
  assert.equal(api.deployed?.image, "oven/bun:1.4");
  assert.ok(api.start?.includes("PACKED"), "the deployed image runs with the environment's start command");
  assert.ok(api.preDeploy[0]!.includes("PACKED"));
  assert.equal(api.fallback?.build.startCommand, "bun run src/index.ts");
  assert.equal(find(plan, "web").build?.context, join(file.root, "apps", "web"));
  assert.ok(plan.notEmulated.some(note => note.subject === "cache" && note.message.includes("railwayapp/redis:8.2") && note.message.includes("redis:8.2")));
  // The deployed image runs where its deployment mounts the volume. The file's redis would sit at /bitnami, a path
  // redis:8.2 never prepares: a NEW volume there is root's, and the server (uid 999 after its entrypoint) cannot save.
  const cache = find(plan, "cache");
  assert.deepEqual(cache.volumes, [{ volume: "cache-data", mountPath: "/data" }]);
  assert.equal(cache.env.RAILWAY_VOLUME_MOUNT_PATH!.value, "/data");
  assert.ok(plan.notEmulated.some(note => note.subject === "cache" && note.message.includes("/bitnami") && note.message.includes("/data")));
  // A forked volume is mounted at that path too.
  const forked = planLocal(file.project, inputs({ root: file.root, deployed: converted.deployed, credentials: converted.credentials, slice: { mounts: { cache: "/forks/cache" } } }));
  assert.deepEqual(find(forked, "cache").volumes, [{ volume: "cache-data", mountPath: "/data", hostPath: "/forks/cache" }]);
  // Without an environment the file's own image keeps the file's own path.
  assert.equal(find(planLocal(file.project, inputs({ root: file.root })), "cache").volumes[0]!.mountPath, "/bitnami");
  // No mounted data: the file's own generated credentials stand.
  assert.equal(find(plan, "db").env.POSTGRES_PASSWORD!.origin, "generated");
});

test("choosing an image: deployed, the tag, a build, or a clear stop", () => {
  const deployed = { image: "team/app:v1", ref: "team/app@sha256:1", digest: "sha256:1" };
  const ok = (ref: string, arch = "arm64"): Probe => ({ ref, ok: true, arch });
  const bad = (ref: string, error = "Error response from daemon: Head \"https://registry/v2/team/app/manifests/sha256:1\": denied: not authorized"): Probe => ({ ref, ok: false, error });
  assert.deepEqual(chooseImage(deployed, [ok(deployed.ref)], "arm64", true), { use: "deployed", image: deployed.ref });
  const emulated = chooseImage(deployed, [ok(deployed.ref, "amd64"), ok(deployed.image, "amd64")], "arm64", true);
  assert.equal(emulated.use, "deployed");
  assert.match(emulated.reason!, /built for linux\/amd64; it runs emulated/);
  const otherCpu = chooseImage(deployed, [ok(deployed.ref, "amd64"), ok(deployed.image, "arm64")], "arm64", true);
  assert.equal(otherCpu.use, "tag");
  assert.equal(otherCpu.image, "team/app:v1");
  assert.match(otherCpu.reason!, /built for linux\/amd64 and this machine is linux\/arm64/);
  const tagOnly = chooseImage(deployed, [bad(deployed.ref), ok(deployed.image)], "arm64", true);
  assert.equal(tagOnly.use, "tag");
  assert.match(tagOnly.reason!, /cannot be pulled here \(.*denied: not authorized\).*may be newer/);
  const build = chooseImage(deployed, [bad(deployed.ref), bad(deployed.image)], "arm64", true);
  assert.equal(build.use, "build");
  assert.match(build.reason!, /team\/app@sha256:1\) cannot be pulled here: .*denied: not authorized\. Built from the working tree instead/);
  const noisy = chooseImage(deployed, [bad(deployed.ref, 'Error response from daemon: failed to resolve reference "team/app@sha256:1": failed to do request: Head "https://registry.example/v2/team/app/manifests/sha256:1": Bad Gateway'), bad(deployed.image)], "arm64", true);
  assert.match(noisy.reason!, /cannot be pulled here: Head https:\/\/registry\.example: Bad Gateway\. Built/);
  const stop = chooseImage(deployed, [bad(deployed.ref), bad(deployed.image)], "arm64", false);
  assert.equal(stop.use, "fail");
  assert.match(stop.reason!, /no code for it in this directory.*--image/);
  // No digest: the tag is the deployed reference; there is nothing second to try.
  const untagged = { image: "team/app:v1", ref: "team/app:v1" };
  assert.equal(chooseImage(untagged, [bad("team/app:v1")], "arm64", true).use, "build");
  assert.equal(chooseImage(untagged, [ok("team/app:v1")], "arm64", false).use, "deployed");
});

test("resolving deployed images rewrites the plan, says why, and is remembered", async () => {
  const { plan } = livePlan({}, { api: "github" });
  const tried: string[] = [];
  const prober = async (ref: string): Promise<Probe> => {
    tried.push(ref);
    if (ref.startsWith("registry.railway.internal/")) return { ref, ok: false, error: "Error response from daemon: Get \"https://registry.railway.internal/v2/\": dial tcp: lookup registry.railway.internal: no such host" };
    return { ref, ok: true, arch: "arm64" };
  };
  const results = await resolveDeployed(plan, prober, "arm64");
  const api = find(plan, "api");
  assert.equal(results.find(result => result.service === "api")!.decision.use, "build");
  assert.equal(api.deployed, undefined);
  assert.equal(api.build?.context, "/clones/acme/launchpad/apps/api");
  assert.equal(api.image, "rlocal/launchpad-prod-api:latest");
  assert.equal(api.start, undefined, "railpack bakes the start command in");
  assert.ok(plan.warnings.some(note => note.subject === "api" && /cannot be pulled here: .*no such host\. Built from the working tree instead/.test(note.message)));
  assert.equal(find(plan, "db").image, `ghcr.io/railwayapp-templates/postgres-ssl@sha256:${"e".repeat(64)}`);
  // The tag is only tried when the pinned reference was not enough.
  assert.ok(tried.includes("registry.railway.internal/4e445fcc:2c3020d5"));
  assert.ok(!tried.includes("redis:8.2"));

  const kept = remember(results);
  assert.equal(kept.api!.use, "build");
  assert.equal(kept.db!.use, "deployed");
  const later = livePlan({}, { api: "github" }).plan;
  applyRemembered(later, kept);
  assert.equal(find(later, "api").build?.context, "/clones/acme/launchpad/apps/api");
  assert.ok(later.warnings.some(note => note.subject === "api"));
  // A new deployment is a new question.
  const redeployed = livePlan({}, { api: "github", apiImage: "registry.railway.internal/4e445fcc:next", apiDigest: `sha256:${"9".repeat(64)}` }).plan;
  applyRemembered(redeployed, kept);
  assert.ok(find(redeployed, "api").deployed);
});

// ---- H3: data brings its own credentials -----------------------------------

function filePlan(overrides: Partial<PlanInputs> = {}) {
  const file = evaluate(demo, { environment: "local" });
  const given = inputs({ root: file.root, ...overrides });
  return { given, plan: planLocal(file.project, given) };
}

test("a mounted database takes the source environment's credentials, and every dependent variable agrees", () => {
  const { credentials } = toProject(facts());
  const { plan, given } = filePlan({ credentials, slice: { mounts: { db: "/forks/db", cache: "/forks/cache" } } });
  const db = find(plan, "db");
  assert.equal(db.env.POSTGRES_PASSWORD!.value, SECRETS.postgres);
  assert.equal(db.env.POSTGRES_PASSWORD!.origin, "environment");
  assert.equal(db.env.POSTGRES_PASSWORD!.masked, "•••");
  assert.equal(db.env.PGPASSWORD!.value, SECRETS.postgres);
  assert.equal(db.env.DATABASE_URL!.value, `postgresql://postgres:${SECRETS.postgres}@db.railway.internal:5432/railway`);
  assert.equal(db.env.DATABASE_PUBLIC_URL!.value, `postgresql://postgres:${SECRETS.postgres}@localhost:5432/railway`);
  assert.equal(find(plan, "api").env.DATABASE_URL!.value, `postgresql://postgres:${SECRETS.postgres}@db.railway.internal:5432/railway`);
  assert.equal(find(plan, "api").env.DATABASE_URL!.masked, "postgresql://postgres:•••@db.railway.internal:5432/railway");
  assert.equal(find(plan, "worker").env.DATABASE_URL!.value, find(plan, "api").env.DATABASE_URL!.value);
  const cache = find(plan, "cache");
  assert.equal(cache.env.REDIS_PASSWORD!.value, SECRETS.redis);
  assert.equal(cache.env.REDISPASSWORD!.value, SECRETS.redis);
  assert.equal(find(plan, "api").env.REDIS_URL!.value, `redis://default:${SECRETS.redis}@cache.railway.internal:6379`);
  assert.ok(!given.generated.includes("db.POSTGRES_PASSWORD") && !given.generated.includes("cache.REDIS_PASSWORD"), "nothing was generated for mounted data");
  assert.equal(plan.blocked, undefined);
  assert.deepEqual(db.volumes, [{ volume: "db-data", mountPath: "/var/lib/postgresql/data", hostPath: "/forks/db" }]);
});

test("the source's user, database name and data directory come along too", () => {
  const { credentials } = toProject(facts());
  credentials.db = { ...credentials.db!, POSTGRES_USER: "app", POSTGRES_DB: "orders", PGDATA: "/var/lib/postgresql/data/custom", PGHOST: "elsewhere.example" };
  const { plan } = filePlan({ credentials, slice: { mounts: { db: "/forks/db" } } });
  const db = find(plan, "db");
  assert.equal(db.env.POSTGRES_USER!.value, "app");
  assert.equal(db.env.PGDATA!.value, "/var/lib/postgresql/data/custom");
  assert.equal(db.env.DATABASE_URL!.value, `postgresql://app:${SECRETS.postgres}@db.railway.internal:5432/orders`);
  // A derived variable keeps pointing at the local stack, whatever it resolved to over there.
  assert.equal(db.env.PGHOST!.value, "db.railway.internal");
});

test("without a mount the same file keeps generating its own credentials", () => {
  const { credentials } = toProject(facts());
  const { plan, given } = filePlan({ credentials });
  assert.equal(find(plan, "db").env.POSTGRES_PASSWORD!.value, "generated-for-db.POSTGRES_PASSWORD");
  assert.equal(find(plan, "db").env.POSTGRES_PASSWORD!.origin, "generated");
  assert.ok(given.generated.includes("db.POSTGRES_PASSWORD"));
  // Only the mounted one switches.
  const one = filePlan({ credentials, slice: { mounts: { db: "/forks/db" } } }).plan;
  assert.equal(find(one, "db").env.POSTGRES_PASSWORD!.value, SECRETS.postgres);
  assert.equal(find(one, "cache").env.REDIS_PASSWORD!.value, "generated-for-cache.REDIS_PASSWORD");
});

test("mounted data with no known credentials blocks `up` and says how to supply them", () => {
  const { plan } = filePlan({ slice: { mounts: { db: "/forks/db" } } });
  assert.equal(plan.blocked?.length, 1);
  assert.equal(plan.blocked![0]!.subject, "db");
  assert.match(plan.blocked![0]!.message, /\/forks\/db already holds this database's data.*POSTGRES_PASSWORD.*--from-environment.*db\.POSTGRES_PASSWORD=/);
  assert.ok(plan.warnings.some(note => note.subject === "db"));
  // An empty directory is new data: generating is right.
  assert.equal(filePlan({ slice: { mounts: { db: "/forks/db" } }, holdsData: () => false }).plan.blocked, undefined);
  // local.env still decides when it speaks.
  const overridden = filePlan({ slice: { mounts: { db: "/forks/db" } }, overrides: { "db.POSTGRES_PASSWORD": "from-local-env" } }).plan;
  assert.equal(overridden.blocked, undefined);
  assert.equal(find(overridden, "db").env.POSTGRES_PASSWORD!.value, "from-local-env");
  // A database the slice leaves out blocks nothing.
  assert.equal(filePlan({ slice: { only: ["web"], mounts: { db: "/forks/db" } } }).plan.blocked, undefined);
  // local.env wins over the environment as well.
  const { credentials } = toProject(facts());
  assert.equal(find(filePlan({ credentials, slice: { mounts: { db: "/forks/db" } }, overrides: { "db.POSTGRES_PASSWORD": "from-local-env" } }).plan, "db").env.POSTGRES_PASSWORD!.value, "from-local-env");
});

test("planned from the environment, a mount changes nothing about the credentials: they were already the source's", () => {
  const plain = livePlan().plan;
  const mounted = livePlan({ slice: { mounts: { "db-volume": "/forks/db" } } }).plan;
  assert.equal(find(mounted, "db").env.POSTGRES_PASSWORD!.value, find(plain, "db").env.POSTGRES_PASSWORD!.value);
  assert.equal(find(mounted, "db").volumes[0]!.hostPath, "/forks/db");
  assert.equal(mounted.blocked, undefined);
  assert.deepEqual(mounted.volumes, ["cache-volume", "worker-journal"]);
});

// ---- H4: progress and patience ----------------------------------------------

test("how long a service may take comes from its own healthcheck timeout, and can be replaced", () => {
  assert.deepEqual(startBudget({ healthcheck: { test: "x", timeoutSec: 300 } }), { seconds: 360, why: "its healthcheck timeout of 300s plus 60s" });
  assert.equal(startBudget({ healthcheck: { test: "x", timeoutSec: 6 } }).seconds, 66);
  assert.equal(startBudget({}).seconds, 120);
  assert.equal(startBudget(undefined, { oneShot: true }).seconds, 900);
  assert.deepEqual(startBudget({ healthcheck: { test: "x", timeoutSec: 300 } }, { override: 5 }), { seconds: 5, why: "--start-timeout 5" });
  assert.equal(startBudget({ healthcheck: { test: "x", timeoutSec: 30 } }, { scale: 4 }).seconds, 360);
  assert.match(startBudget({ healthcheck: { test: "x", timeoutSec: 30 } }, { scale: 4 }).why, /times 4 \(RLOCAL_START_TIMEOUT_SCALE\)/);
  assert.equal(startBudget({}, { scale: 0.2 }).seconds, 120, "a scale below one never shortens");
  assert.equal(startTimeoutOverride(40, {}), 40);
  assert.equal(startTimeoutOverride(40, { RLOCAL_START_TIMEOUT: "900" }), 900);
  assert.equal(startTimeoutOverride(undefined, { RLOCAL_START_TIMEOUT: "soon" }), undefined);
  const { plan } = livePlan();
  stretchHealthchecks(plan, 600);
  assert.equal(find(plan, "api").healthcheck?.timeoutSec, 600, "Docker's own healthcheck must wait as long");
  assert.equal(find(plan, "db").healthcheck?.timeoutSec, 600);
  stretchHealthchecks(plan, 10);
  assert.equal(find(plan, "api").healthcheck?.timeoutSec, 600, "never shortened");
});

test("events: one JSON line per stage, no secret in any of them, and a timeout that names the service and its last words", () => {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, "events-"));
  try {
    const file = join(dir, "events.jsonl");
    const { plan } = livePlan({ slice: { only: ["api"] } });
    openEvents(file);
    beginRun(plan, [SECRETS.postgres, SECRETS.session]);
    let now = 1_000_000;
    const logs = () => ["listening soon", `connecting with ${SECRETS.postgres}`];
    const row = (service: string, id: string, state: string, health: string, exitCode = 0) => ({ id, service, name: `p-${service}-1`, state, health, exitCode, root: "/project" });
    const data = new WaveTracker(plan, new Set(["old-db"]), false, { clock: { now: () => now }, logs });
    data.observe(["db", "cache"], [row("db", "old-db", "running", "healthy")], false);
    data.observe(["db", "cache"], [row("db", "new-db", "running", "starting"), row("cache", "c1", "running", "starting")], false);
    now += 4000;
    data.observe(["db", "cache"], [row("db", "new-db", "running", "healthy"), row("cache", "c1", "running", "starting")], false);
    data.ready("db", { ms: 4000 });
    assert.equal(data.overdue(["db", "cache"], new Set(["db"]), [], false), undefined);
    now += 180_000;
    const late = data.overdue(["db", "cache"], new Set(["db"]), [row("cache", "c1", "running", "starting")], false);
    assert.equal(late?.key, "cache");
    assert.match(late!.reason, /did not become ready within 180s \(its healthcheck timeout of 120s plus 60s\)\. Give it longer with --start-timeout <seconds> or RLOCAL_START_TIMEOUT\. Last thing it logged: connecting with •••$/);
    data.failed("cache", row("cache", "c1", "running", "starting"), late!.reason);

    const pre = new WaveTracker(plan, new Set(), true, { clock: { now: () => now }, logs });
    pre.begin(["api-predeploy"]);
    pre.failed("api-predeploy", row("api-predeploy", "p1", "exited", "", 7), "exited 7");
    const api = new WaveTracker(plan, new Set(), false, { override: 5, clock: { now: () => now }, logs: () => [] });
    api.observe(["api"], [row("api", "a1", "running", "starting")], false);
    api.failed("api", row("api", "a1", "running", "unhealthy"), "healthcheck failed");
    api.failed("api", row("api", "a1", "exited", "", 137), "exited 137");
    now += 6000;
    assert.match(api.overdue(["api"], new Set(), [row("api", "a1", "running", "starting")], false)!.reason, /within 5s \(--start-timeout 5\)\. Give it longer.* It logged nothing\.$/);
    // Nothing created and Compose still working: only the long pull allowance applies.
    const pulling = new WaveTracker(plan, new Set(), false, { clock: { now: () => now } });
    now += 600_000;
    assert.equal(pulling.overdue(["api"], new Set(), [], false), undefined);
    now += 1_300_000;
    assert.match(pulling.overdue(["api"], new Set(), [], false)!.reason, /has not created its container after 1800s/);
    emit({ stage: "up-end", ok: false, ms: 1 });

    const text = readFileSync(file, "utf8");
    const events = text.trim().split("\n").map(line => JSON.parse(line) as { stage: string; service?: string; seq: number; run: string; [key: string]: unknown });
    assert.ok(!text.includes(SECRETS.postgres) && !text.includes(SECRETS.session), "a secret is in the events file");
    assert.deepEqual(events.map(event => event.seq), events.map((_event, index) => index + 1));
    assert.equal(new Set(events.map(event => event.run)).size, 1);
    const stages = events.map(event => `${event.stage}${event.service ? `:${event.service}` : ""}`);
    assert.deepEqual(stages, [
      "up-start", "queued:api", "queued:db", "queued:cache",
      "starting:db", "starting:cache", "healthy:db", "ready:db", "timeout:cache",
      "pre-deploy-start:api", "pre-deploy-end:api",
      "starting:api", "unhealthy:api", "crashed:api", "up-end",
    ]);
    const end = events.find(event => event.stage === "pre-deploy-end")!;
    assert.equal(end.exitCode, 7);
    assert.equal(end.key, "api-predeploy");
    assert.deepEqual(end.lastLines, ["listening soon", "connecting with •••"]);
    assert.equal(events.find(event => event.stage === "crashed")!.exitCode, 137);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- secrets, through the real CLI ------------------------------------------

function scratch(name: string, withFile: boolean): string {
  mkdirSync(TMP, { recursive: true });
  const dir = mkdtempSync(join(TMP, `${name}-`));
  if (withFile) {
    const source = join(here, "..", "demo", ".railway");
    cpSync(source, join(dir, ".railway"), { recursive: true, filter: path => !path.slice(source.length).startsWith("/local") });
  }
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(facts()), { mode: 0o600 });
  return dir;
}

function rlocal(dir: string, ...args: string[]): { status: number; out: string } {
  const result = spawnSync(RLOCAL, args, { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: "unit-secrets" } });
  return { status: result.status ?? 1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const leaked = (text: string) => Object.entries(SECRETS).filter(([, value]) => text.includes(value)).map(([name]) => name);

test("no secret from the environment is printed by plan or env, in text or JSON, unless --show-values asks", () => {
  const dir = scratch("secrets", false);
  try {
    const plan = rlocal(dir, "plan", "--from-environment", "snapshot.json");
    assert.equal(plan.status, 0, plan.out);
    assert.match(plan.out, /environment production of launchpad-prod/);
    assert.deepEqual(leaked(plan.out), []);
    const json = rlocal(dir, "plan", "--json");
    assert.equal(json.status, 0, json.out);
    assert.deepEqual(leaked(json.out), [], "plan --json leaks");
    const parsed = JSON.parse(json.out) as { plan: LocalPlan; compose?: unknown; environment: { truth: string; notes: unknown[] } };
    assert.equal(parsed.compose, undefined);
    assert.equal(parsed.environment.truth, "environment");
    assert.equal(parsed.plan.services.length, 7);
    assert.equal(find(parsed.plan, "api").env.DATABASE_URL!.value, "postgresql://postgres:•••@db.railway.internal:5432/railway");
    for (const name of ["api", "db", "cache"]) {
      const text = rlocal(dir, "env", name);
      assert.equal(text.status, 0, text.out);
      assert.deepEqual(leaked(text.out), [], `env ${name} leaks`);
      assert.deepEqual(leaked(rlocal(dir, "env", name, "--json").out), [], `env ${name} --json leaks`);
    }
    // The tests above have teeth: the values are there when asked for.
    assert.deepEqual(leaked(rlocal(dir, "plan", "--json", "--show-values").out).sort(), ["postgres", "redis", "session", "shared", "stripe", "url"]);
    assert.ok(leaked(rlocal(dir, "env", "api", "--show-values").out).includes("session"));
    assert.ok(leaked(rlocal(dir, "env", "db", "--json", "--show-values").out).includes("postgres"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what was read is kept like generated secrets: mode 0600, and only ids in state.json", () => {
  const dir = scratch("kept", false);
  try {
    assert.equal(rlocal(dir, "plan", "--from-environment", "snapshot.json").status, 0);
    const local = join(dir, ".railway", "local");
    assert.equal(statSync(join(local, "environment.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(local, "state.json")).mode & 0o777, 0o600);
    const state = readFileSync(join(local, "state.json"), "utf8");
    assert.deepEqual(leaked(state), [], "state.json holds an environment secret");
    assert.equal(JSON.parse(state).environment.environment, "13840efe-6535-4262-b40c-5de86683560d");
    assert.equal(readFileSync(join(local, ".gitignore"), "utf8"), "*\n");
    // Remembered: the next command needs no flag. Forgotten on --from-file.
    assert.equal(rlocal(dir, "plan").status, 0);
    const forgot = rlocal(dir, "plan", "--from-file");
    assert.equal(forgot.status, 1);
    assert.match(forgot.out, /No \.railway\/railway\.ts found/);
    assert.throws(() => statSync(join(local, "environment.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with an IaC file too: plan shows the differences without a secret, and --truth picks who decides", () => {
  const dir = scratch("both", true);
  try {
    const live = rlocal(dir, "plan", "--from-environment", "snapshot.json");
    assert.equal(live.status, 0, live.out);
    assert.match(live.out, /The IaC file differs from environment production of launchpad-prod/);
    assert.match(live.out, /api\s+source\s+file\s+code in \.\/apps\/api\s+environment\s+image oven\/bun:1\.4/);
    assert.match(live.out, /This plan follows the environment\. --truth file follows the other\./);
    assert.deepEqual(leaked(live.out), []);
    const json = JSON.parse(rlocal(dir, "plan", "--json").out) as { plan: LocalPlan; environment: { truth: string; differences: Array<{ resource: string; field: string }> } };
    assert.equal(json.plan.project, "launchpad-prod");
    assert.ok(json.environment.differences.some(row => row.resource === "api" && row.field === "source"));

    const file = rlocal(dir, "plan", "--truth", "file", "--json");
    assert.equal(file.status, 0, file.out);
    assert.deepEqual(leaked(file.out), []);
    const fromFile = JSON.parse(file.out) as { plan: LocalPlan; environment: { truth: string } };
    assert.equal(fromFile.environment.truth, "file");
    assert.equal(fromFile.plan.project, "launchpad");
    assert.equal(find(fromFile.plan, "api").deployed?.image, "oven/bun:1.4");
    // The choice is remembered, and the text says which way round it is.
    const again = rlocal(dir, "plan");
    assert.match(again.out, /Differs from environment production of launchpad-prod/);
    assert.match(again.out, /This plan follows the file\./);
    // --tree under the environment's truth takes the service's code from the file.
    const tree = JSON.parse(rlocal(dir, "plan", "--truth", "environment", "--tree", "api", "--json").out) as { plan: LocalPlan };
    assert.equal(find(tree.plan, "api").build?.context, join(dir, "apps", "api"));
    assert.equal(find(tree.plan, "web").deployed?.image, "node:24-slim");
    // Back to the file alone.
    const alone = JSON.parse(rlocal(dir, "plan", "--from-file", "--all", "--json").out) as { plan: LocalPlan; environment?: unknown };
    assert.equal(alone.environment, undefined);
    assert.equal(find(alone.plan, "api").deployed, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flags that cannot mean anything are refused with the reason", () => {
  const dir = scratch("flags", false);
  try {
    assert.match(rlocal(dir, "plan").out, /No \.railway\/railway\.ts found/);
    assert.match(rlocal(dir, "plan", "--from-environment", "snapshot.json", "--truth", "file").out, /--truth file needs an IaC file/);
    assert.match(rlocal(dir, "plan", "--from-environment", "production").out, /takes <projectId>\/<environmentId>/);
    assert.match(rlocal(dir, "plan", "--from-environment", "snapshot.json", "--from-file").out, /contradict/);
    assert.match(rlocal(dir, "plan", "--truth", "both").out, /--truth takes environment or file/);
    assert.match(rlocal(dir, "plan", "--start-timeout", "soon").out, /--start-timeout takes a number of seconds/);
    const noToken = spawnSync(RLOCAL, ["plan", "--from-environment", "13840efe-6535-4262-b40c-5de86683560d", "--target", "railway"], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RAILWAY_API_TOKEN: "" } });
    assert.match(noToken.stderr, /needs RAILWAY_API_TOKEN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- what a sandbox is handed ------------------------------------------------------------------------------------

test("a sandbox is handed the mounted data's own credentials and no other secret of the environment", () => {
  const service = (name: string, more: Partial<EnvironmentFacts["services"][number]>): EnvironmentFacts["services"][number] => ({ id: `s-${name}`, name, config: {}, instance: {}, serviceDomains: [], customDomains: [], tcpProxies: [], rendered: {}, sealed: [], ...more });
  const facts: EnvironmentFacts = {
    version: 1,
    fetchedAt: "2026-12-05T00:00:00.000Z",
    endpoint: "test",
    project: { id: "p", name: "acme" },
    environment: { id: "e", name: "production" },
    services: [
      service("api", {
        config: { variables: { STRIPE_SECRET_KEY: { value: "sk_live_THIRDPARTY" }, LOG_LEVEL: { value: "info" }, DATABASE_URL: { value: "${{db.DATABASE_URL}}" }, LEGACY_DB: { value: "postgres://app:INLINEPASSWORD@10.0.0.9:5432/x" }, SESSION_SECRET: { value: "GENERATEDSESSION", generator: "${{ secret(32) }}" }, SEALED_ONE: {} } },
        rendered: { STRIPE_SECRET_KEY: "sk_live_THIRDPARTY", LOG_LEVEL: "info", DATABASE_URL: "postgresql://postgres:DBPASSWORD@db.railway.internal:5432/railway", SESSION_SECRET: "GENERATEDSESSION" },
        sealed: ["SEALED_ONE"],
        deployed: { id: "d-1", status: "SUCCESS", image: "img:1" },
      }),
      service("db", {
        config: { source: { image: "ghcr.io/railwayapp-templates/postgres-ssl:18" }, variables: { POSTGRES_PASSWORD: { value: "DBPASSWORD", generator: "${{ secret(32) }}" }, POSTGRES_DB: { value: "railway" } } },
        rendered: { POSTGRES_PASSWORD: "DBPASSWORD", POSTGRES_USER: "postgres", POSTGRES_DB: "railway", PGDATA: "/var/lib/postgresql/data/pgdata", PGPASSWORD: "DBPASSWORD", DATABASE_URL: "postgresql://postgres:DBPASSWORD@db.railway.internal:5432/railway", DATABASE_PUBLIC_URL: "postgresql://postgres:DBPASSWORD@proxy.example:31337/railway" },
        tcpProxies: [{ domain: "proxy.example", proxyPort: 31337, applicationPort: 5432 }],
      }),
      service("cache", { config: { source: { image: "redis:8.2" } }, rendered: { REDIS_PASSWORD: "CACHEPASSWORD", REDIS_URL: "redis://default:CACHEPASSWORD@cache.railway.internal:6379" } }),
    ],
    volumes: [{ id: "v-1", name: "db-volume", instanceId: "vi-1", mountPath: "/var/lib/postgresql/data", serviceId: "s-db" }],
    buckets: [],
    sharedVariables: { SHARED_API_TOKEN: { value: "SHAREDTOKENVALUE" }, REGION: { value: "us-west1" } },
  };
  const scoped = scopeSnapshot(facts, ["db"]);
  const text = JSON.stringify(scoped.facts);
  // Every secret that is not the mounted data's own stays on the machine that read it: third-party keys, other
  // services' passwords, generated secrets, credentials inside URLs, shared secrets.
  for (const secret of ["sk_live_THIRDPARTY", "INLINEPASSWORD", "GENERATEDSESSION", "CACHEPASSWORD", "SHAREDTOKENVALUE"]) assert.ok(!text.includes(secret), `${secret} would be handed to the sandbox`);
  // The data's own: what the volume was initialised with, and nothing that carries an address of the environment.
  const db = scoped.facts.services.find(candidate => candidate.name === "db")!;
  assert.deepEqual(db.rendered, { PGDATA: "/var/lib/postgresql/data/pgdata", POSTGRES_DB: "railway", POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "DBPASSWORD" });
  assert.ok(!text.includes("proxy.example:31337/railway"), "the public URL of production's database would be handed to the sandbox");
  assert.equal(text.split("DBPASSWORD").length - 1, 1, "the data's password appears once, as POSTGRES_PASSWORD");
  assert.deepEqual(scoped.kept, { db: ["PGDATA", "POSTGRES_DB", "POSTGRES_PASSWORD", "POSTGRES_USER"] });
  assert.ok(scoped.withheld >= 12);
  // What is withheld reads as "kept on Railway", like a sealed variable; what is not a secret is still there to compare.
  const api = scoped.facts.services.find(candidate => candidate.name === "api")!;
  assert.deepEqual(api.rendered, {});
  assert.deepEqual([...api.sealed].sort(), ["LEGACY_DB", "SEALED_ONE", "SESSION_SECRET", "STRIPE_SECRET_KEY"]);
  assert.deepEqual(Object.keys(api.config.variables ?? {}).sort(), ["DATABASE_URL", "LOG_LEVEL", "SEALED_ONE"]);
  assert.deepEqual(scoped.facts.sharedVariables, { REGION: { value: "us-west1" } });
  // The plan the sandbox makes from it still gets the data's credentials, and the same shape of project.
  const converted = toProject(scoped.facts);
  assert.equal(converted.credentials.db?.POSTGRES_PASSWORD, "DBPASSWORD");
  assert.deepEqual(converted.project.resources.map(resource => resource.address).sort(), toProject(facts).project.resources.map(resource => resource.address).sort());
  assert.deepEqual(converted.deployed, toProject(facts).deployed);
  // Nothing was changed in what was read.
  assert.equal(facts.services[0]!.rendered.STRIPE_SECRET_KEY, "sk_live_THIRDPARTY");
  // A service that is not a database the recipes know keeps nothing.
  assert.deepEqual(scopeSnapshot(facts, ["api"]).facts.services.find(candidate => candidate.name === "api")!.rendered, {});
});
