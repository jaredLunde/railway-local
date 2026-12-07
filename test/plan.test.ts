import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { containerNetwork, execForm, isolatedDns, render } from "../src/compose.ts";
import { isolationResults } from "../src/check.ts";
import { ensureGuard, guardRules, guardState, privateNetwork } from "../src/isolation.ts";
import { diffApplied } from "../src/diff.ts";
import { evaluate } from "../src/evaluate.ts";
import type { ProjectDefinition, Resource } from "../src/graph.ts";
import { planLocal } from "../src/plan.ts";
import type { PlanInputs } from "../src/plan.ts";
import { parseGenerator } from "../src/state.ts";

// Offline: no Docker, no network. Evaluation spawns `node` on a fixture file;
// everything after it is pure.

const here = import.meta.dirname;
const demo = join(here, "..", "demo", ".railway", "railway.ts");

function inputs(overrides: Partial<PlanInputs> = {}): PlanInputs {
  return {
    root: "/project",
    environment: "local",
    routerPort: 80,
    hostPort: (_key, internal) => internal,
    secret: key => `secret-for-${key}`,
    overrides: {},
    resolveRepo: repo => ({ directory: `/clones/${repo}`, clone: true }),
    maxReplicas: 2,
    ...overrides,
  };
}

function demoPlan(overrides: Partial<PlanInputs> = {}) {
  const evaluated = evaluate(demo, { environment: "local" });
  return planLocal(evaluated.project, inputs({ root: evaluated.root, ...overrides }));
}

const service = (plan: ReturnType<typeof planLocal>, name: string) => {
  const found = plan.services.find(candidate => candidate.name === name);
  assert.ok(found, `service ${name}`);
  return found;
};

test("evaluates the demo file offline into its eight resources", () => {
  const evaluated = evaluate(demo, { environment: "local" });
  assert.equal(evaluated.project.name, "launchpad");
  assert.deepEqual(
    evaluated.project.resources.map(resource => resource.address).sort(),
    ["bucket.uploads", "database.cache", "database.db", "service.api", "service.heartbeat", "service.hello", "service.web", "service.worker"],
  );
});

test("the evaluation context reaches the file", () => {
  const file = join(here, "fixtures", "context.ts");
  const local = evaluate(file, { environment: "local" });
  const production = evaluate(file, { environment: "production" });
  assert.equal(local.project.resources[0]!.deploy?.numReplicas, 1);
  assert.equal(production.project.resources[0]!.deploy?.numReplicas, 4);
  assert.equal(local.project.resources[0]!.variables?.COMMAND?.type, "literal");
});

test("references resolve through the database's own variables", () => {
  const plan = demoPlan();
  const api = service(plan, "api");
  assert.equal(api.env.DATABASE_URL!.value, "postgresql://postgres:secret-for-db.POSTGRES_PASSWORD@db.railway.internal:5432/railway");
  assert.equal(api.env.DATABASE_URL!.detail, "db.DATABASE_URL");
  assert.match(api.env.DATABASE_URL!.masked!, /^postgresql:\/\/postgres:•••@db\.railway\.internal:5432\/railway$/);
  assert.equal(api.env.REDIS_URL!.value.startsWith("redis://default:"), true);
  assert.equal(api.env.HELLO_URL!.value, "http://hello.railway.internal:3000");
});

test("private domains keep Railway's name; public domains become local routes", () => {
  const plan = demoPlan();
  assert.equal(service(plan, "db").env.RAILWAY_PRIVATE_DOMAIN!.value, "db.railway.internal");
  assert.equal(service(plan, "api").publicDomain, "api.launchpad.localhost");
  assert.equal(service(plan, "worker").publicDomain, undefined);
  // https:// in the file is rewritten for local, plain-HTTP routes only.
  assert.equal(service(plan, "web").env.API_URL!.value, "http://api.launchpad.localhost");
  assert.equal(service(plan, "api").env.WEB_ORIGIN!.value, "http://web.launchpad.localhost");
});

test("a router port other than 80 shows up in every public URL", () => {
  const plan = demoPlan({ routerPort: 8080 });
  assert.equal(service(plan, "web").env.API_URL!.value, "http://api.launchpad.localhost:8080");
  assert.equal(service(plan, "api").env.RAILWAY_PUBLIC_DOMAIN!.value, "api.launchpad.localhost:8080");
});

test("preserve() takes its value from local.env and warns without one", () => {
  const missing = demoPlan();
  assert.equal(service(missing, "api").env.PAYMENTS_API_KEY!.origin, "missing");
  assert.ok(missing.warnings.some(note => note.subject === "api" && note.message.includes("PAYMENTS_API_KEY")));

  const set = demoPlan({ overrides: { PAYMENTS_API_KEY: "pk_local" } });
  assert.equal(service(set, "api").env.PAYMENTS_API_KEY!.value, "pk_local");
  assert.equal(service(set, "api").env.PAYMENTS_API_KEY!.origin, "override");
  assert.equal(set.warnings.length, 0);
});

test("service.NAME in local.env overrides one service only", () => {
  const plan = demoPlan({ overrides: { "worker.REDIS_URL": "redis://elsewhere:6379" } });
  assert.equal(service(plan, "worker").env.REDIS_URL!.value, "redis://elsewhere:6379");
  assert.notEqual(service(plan, "api").env.REDIS_URL!.value, "redis://elsewhere:6379");
});

test("replicas across regions collapse to a capped local count, and say so", () => {
  const plan = demoPlan();
  const api = service(plan, "api");
  assert.equal(api.declaredReplicas, 3);
  assert.equal(api.replicas, 2);
  assert.ok(plan.notEmulated.some(note => note.subject === "api" && note.message.includes("3 replicas")));
  assert.equal(service(demoPlan({ maxReplicas: 1 }), "api").replicas, 1);
});

test("start order waits on data, not on peer services", () => {
  const plan = demoPlan();
  assert.deepEqual(service(plan, "api").dependsOn.sort(), ["cache", "db", "railway-storage"]);
  assert.deepEqual(service(plan, "web").dependsOn, []);
});

test("bucket credentials point at the private storage endpoint", () => {
  const plan = demoPlan();
  const api = service(plan, "api");
  assert.equal(api.env.BUCKET_ENDPOINT!.value, "http://storage.railway.internal:7070");
  assert.equal(api.env.BUCKET_NAME!.value, "uploads-local");
  assert.equal(plan.storage!.hostEndpoint, "http://storage.launchpad.localhost");
});

test("compose: pre-deploy, cron, replicas, aliases and routes", () => {
  const plan = demoPlan({ overrides: { PAYMENTS_API_KEY: "x" } });
  const { compose, caddyfile, crontab, longRunning, oneShot, cron } = render(plan, "/state");

  assert.deepEqual(oneShot, ["api-predeploy"]);
  assert.deepEqual(cron, ["heartbeat"]);
  assert.ok(!longRunning.includes("heartbeat"));
  assert.deepEqual(compose.services["api-predeploy"]!.entrypoint, ["/bin/sh", "-c", "exec bun run src/migrate.ts"]);
  assert.equal(compose.services.api!.depends_on!["api-predeploy"]!.condition, "service_completed_successfully");
  assert.equal(compose.services.api!.depends_on!.db!.condition, "service_healthy");
  assert.equal(compose.services.api!.deploy!.replicas, 2);
  assert.deepEqual(compose.services.api!.networks!.default!.aliases, ["api.railway.internal"]);
  assert.deepEqual(compose.services.heartbeat!.profiles, ["cron"]);
  assert.equal(crontab, "*/5 * * * * docker start launchpad-heartbeat-1 >/dev/null 2>&1\n");
  assert.deepEqual(compose.services.db!.ports, ["127.0.0.1:5432:5432"]);
  assert.deepEqual(compose.services.db!.volumes, ["db-data:/var/lib/postgresql/data"]);
  assert.deepEqual(compose.services.worker!.volumes, ["worker-journal:/data"]);
  assert.match(caddyfile, /http:\/\/api\.launchpad\.localhost:80 \{/);
  assert.deepEqual(compose.services["railway-router"]!.networks!.default!.aliases.sort(), [
    "api.launchpad.localhost",
    "hello.launchpad.localhost",
    "storage.launchpad.localhost",
    "web.launchpad.localhost",
  ]);
  // A function keeps Railway's shape: the function image and a base64 start command.
  assert.equal(compose.services.hello!.image, "ghcr.io/railwayapp/function-bun:1.4.0");
  assert.match(compose.services.hello!.entrypoint![2]!, /^exec \.\/run\.sh [A-Za-z0-9+/=]+$/);
});

test("compose: dollar signs in values are not interpolated", () => {
  const project: ProjectDefinition = {
    name: "money",
    resources: [
      {
        address: "service.shop",
        type: "service",
        name: "shop",
        source: { type: "image", image: "busybox" },
        deploy: { startCommand: "echo $HOME" },
        variables: { PRICE: { type: "literal", value: "costs $5" } },
      } as Resource,
    ],
  };
  const { compose } = render(planLocal(project, inputs()), "/state");
  assert.equal(compose.services.shop!.environment!.PRICE, "costs $$5");
  assert.deepEqual(compose.services.shop!.entrypoint, ["/bin/sh", "-c", "echo $$HOME"]);
});

test("unresolvable references and self-references warn instead of throwing", () => {
  const project: ProjectDefinition = {
    name: "broken",
    resources: [
      {
        address: "service.a",
        type: "service",
        name: "a",
        source: { type: "image", image: "busybox" },
        variables: {
          GHOST: { type: "literal", value: "${{nobody.URL}}" },
          LOOP: { type: "literal", value: "${{LOOP}}" },
          TEAM: { type: "sharedReference", name: "TEAM_TOKEN" },
        },
      } as Resource,
    ],
  };
  const plan = planLocal(project, inputs());
  assert.equal(plan.services[0]!.env.GHOST!.value, "");
  assert.ok(plan.warnings.some(note => note.message.includes("no resource named nobody")));
  assert.ok(plan.warnings.some(note => note.message.includes("references itself")));
  assert.ok(plan.warnings.some(note => note.message.includes("shared variable TEAM_TOKEN")));
  const withShared = planLocal(project, inputs({ overrides: { TEAM_TOKEN: "t0k" } }));
  assert.equal(withShared.services[0]!.env.TEAM!.value, "t0k");
});

test("a github() source builds from this checkout or from a clone", () => {
  const project: ProjectDefinition = {
    name: "sources",
    resources: [
      { address: "service.web", type: "service", name: "web", kind: "github", source: { type: "github", repo: "acme/web", branch: "main", rootDirectory: "apps/web" } } as Resource,
    ],
  };
  const cloned = planLocal(project, inputs());
  assert.equal(cloned.services[0]!.build!.context, "/clones/acme/web/apps/web");
  assert.deepEqual(cloned.services[0]!.build!.clone, { repo: "acme/web", branch: "main", directory: "/clones/acme/web" });
  const local = planLocal(project, inputs({ resolveRepo: () => ({ directory: "/project", clone: false }) }));
  assert.equal(local.services[0]!.build!.context, "/project/apps/web");
  assert.equal(local.services[0]!.build!.clone, undefined);
});

test("every SDK example plans", () => {
  for (const name of ["minimal", "todo-list", "api-postgres-bucket", "workers", "function"]) {
    const evaluated = evaluate(join(here, "fixtures", "sdk-examples", `${name}.ts`), { environment: "local" });
    const plan = planLocal(evaluated.project, inputs({ root: evaluated.root }));
    assert.ok(plan.services.length > 0, name);
    render(plan, "/state");
  }
});

test("diff reports configuration changes by service", () => {
  const before = render(demoPlan(), "/state").compose.services as Record<string, unknown>;
  const after = render(demoPlan({ maxReplicas: 1, overrides: { "web.FEATURE": "on" } }), "/state").compose.services as Record<string, unknown>;
  const changes = diffApplied(before, after).filter(change => change.kind !== "same");
  assert.deepEqual(
    changes.map(change => [change.service, change.fields]).sort(),
    [
      ["api", ["replicas 2 -> 1"]],
      ["web", ["+FEATURE"]],
    ],
  );
  assert.deepEqual(diffApplied(before, {}).map(change => change.kind), Array(Object.keys(before).length).fill("remove"));
});

test("secret(...) generators parse like Railway's", () => {
  assert.deepEqual(parseGenerator("secret(32)"), { length: 32, alphabet: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" });
  assert.deepEqual(parseGenerator('secret(8, "ab")'), { length: 8, alphabet: "ab" });
  assert.equal(parseGenerator("${{secret()}}")?.length, 32);
});

// ---- features added for sandboxes and for running copies side by side ----

const image = (name: string, extra: Partial<Resource> = {}): Resource =>
  ({ address: `service.${name}`, type: "service", name, source: { type: "image", image: "busybox:1.36" }, ...extra }) as Resource;
const database = (name: string, engine: string): Resource =>
  ({ address: `database.${name}`, type: "database", kind: "database", name, engine, image: `${engine}:latest`, source: { type: "image", image: `${engine}:latest` }, defaultMountPath: "/data" }) as Resource;

test("a real public domain keeps https and gets its own router port", () => {
  const plan = demoPlan({ publicDomains: { web: "web-abc.up.railway.app@8101", api: "api-abc.up.railway.app@8102", canvas: "canvas-abc.up.railway.app@8104" } });
  const web = service(plan, "web");
  assert.equal(web.publicUrl, "https://web-abc.up.railway.app");
  assert.equal(web.env.API_URL!.value, "https://api-abc.up.railway.app");
  assert.equal(service(plan, "api").env.RAILWAY_PUBLIC_DOMAIN!.value, "api-abc.up.railway.app");
  // hello was not given one, so it stays a local route over plain http.
  assert.equal(service(plan, "hello").publicUrl, "http://hello.launchpad.localhost");
  assert.equal(plan.router.canvasUrl, "https://canvas-abc.up.railway.app");
  // No caveat about *.localhost applies to a real domain.
  assert.ok(!plan.notEmulated.some(note => note.subject === "public URLs"));

  const { compose, caddyfile } = render(plan, "/state");
  const router = compose.services["railway-router"]!;
  assert.deepEqual(router.ports, ["127.0.0.1:80:80", "8101:8101", "8102:8102", "8104:8104"]);
  assert.deepEqual(router.networks!.default!.aliases.sort(), ["hello.launchpad.localhost", "storage.launchpad.localhost"]);
  assert.match(caddyfile, /http:\/\/web-abc\.up\.railway\.app:8101 \{/);
  assert.match(caddyfile, /http:\/\/launchpad\.localhost:80, http:\/\/canvas-abc\.up\.railway\.app:8104 \{/);
});

test("an instance name separates everything a second copy would share", () => {
  const plan = demoPlan({ instance: "pr-42" });
  assert.equal(plan.slug, "launchpad-pr-42");
  assert.equal(service(plan, "api").publicDomain, "api.launchpad-pr-42.localhost");
  assert.equal(service(plan, "api").build!.tag, "rlocal/launchpad-pr-42-api:latest");
  assert.equal(render(plan, "/state").compose.name, "launchpad-pr-42");
  // Names inside the project do not change: code sees the same hosts.
  assert.equal(service(plan, "api").env.DATABASE_URL!.value.includes("@db.railway.internal:5432"), true);
  assert.equal(service(plan, "api").env.RAILWAY_PROJECT_NAME!.value, "launchpad");
});

test("every database engine gets its variables, port, volume and readiness probe", () => {
  const project: ProjectDefinition = { name: "data", resources: ["postgres", "redis", "mysql", "mongo"].map(engine => database(engine, engine)) };
  const plan = planLocal(project, inputs());
  const url = (name: string, variable: string) => service(plan, name).env[variable]!.value;
  assert.equal(url("postgres", "DATABASE_URL"), "postgresql://postgres:secret-for-postgres.POSTGRES_PASSWORD@postgres.railway.internal:5432/railway");
  assert.equal(url("redis", "REDIS_URL"), "redis://default:secret-for-redis.REDIS_PASSWORD@redis.railway.internal:6379");
  assert.equal(url("mysql", "MYSQL_URL"), "mysql://root:secret-for-mysql.MYSQL_ROOT_PASSWORD@mysql.railway.internal:3306/railway");
  assert.equal(url("mongo", "MONGO_URL"), "mongodb://mongo:secret-for-mongo.MONGO_INITDB_ROOT_PASSWORD@mongo.railway.internal:27017");
  assert.equal(url("postgres", "DATABASE_PUBLIC_URL"), "postgresql://postgres:secret-for-postgres.POSTGRES_PASSWORD@localhost:5432/railway");
  for (const [name, port] of [["postgres", 5432], ["redis", 6379], ["mysql", 3306], ["mongo", 27017]] as const) {
    const db = service(plan, name);
    assert.deepEqual(db.tcp, [{ internal: port, host: port }]);
    assert.deepEqual(db.volumes, [{ volume: `${name}-data`, mountPath: "/data" }]);
    assert.ok(db.healthcheck?.test, `${name} has a readiness probe`);
    assert.equal(db.env.PORT, undefined, "a database is not given PORT");
  }
});

test("restart policy, run-once and cron map to compose restart and profiles", () => {
  const project: ProjectDefinition = {
    name: "policies",
    resources: [
      image("default"),
      image("always", { deploy: { restartPolicyType: "ALWAYS" } }),
      image("capped", { deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 4 } }),
      image("once", { deploy: { restartPolicyType: "NEVER" } }),
      image("nightly", { deploy: { cronSchedule: "0 2 * * *", preDeployCommand: ["echo never runs for cron"], numReplicas: 3 } }),
    ],
  };
  const { compose, cron, oneShot, longRunning } = render(planLocal(project, inputs()), "/state");
  assert.equal(compose.services.default!.restart, "on-failure");
  assert.equal(compose.services.always!.restart, "always");
  assert.equal(compose.services.capped!.restart, "on-failure:4");
  assert.equal(compose.services.once!.restart, "no");
  assert.equal(compose.services.nightly!.restart, "no");
  assert.deepEqual(cron, ["nightly"]);
  assert.deepEqual(oneShot, [], "a cron service has no separate pre-deploy container");
  assert.equal(compose.services.nightly!.deploy, undefined, "a cron service runs as one container");
  assert.ok(longRunning.includes("railway-cron"), "the scheduler exists when something is scheduled");
  assert.ok(!render(planLocal({ name: "plain", resources: [image("a")] }, inputs()), "/state").longRunning.includes("railway-cron"), "and not otherwise");
});

test("ports: PORT in the file wins, then a domain's port, then the default", () => {
  const project: ProjectDefinition = {
    name: "ports",
    resources: [
      image("explicit", { variables: { PORT: { type: "literal", value: "3000" } }, deploy: { healthcheckPath: "/" } }),
      image("domain", { networking: { customDomains: { "a.example.com": { port: 9000 } } } }),
      image("plain", { deploy: { healthcheckPath: "/" } }),
      image("fn", { kind: "function", deploy: { startCommand: "./run.sh abc" } }),
      image("tcp", { networking: { tcpProxies: { "7777": {} } } }),
    ],
  };
  const plan = planLocal(project, inputs());
  assert.equal(service(plan, "explicit").port, 3000);
  assert.equal(service(plan, "domain").port, 9000);
  assert.equal(service(plan, "plain").port, 8080);
  assert.equal(service(plan, "plain").env.PORT!.value, "8080");
  assert.equal(service(plan, "fn").port, 3000);
  assert.deepEqual(service(plan, "tcp").tcp, [{ internal: 7777, host: 7777 }]);
  assert.equal(service(plan, "tcp").env.RAILWAY_TCP_PROXY_PORT!.value, "7777");
  assert.equal(service(plan, "tcp").publicDomain, undefined, "a TCP proxy alone does not make a service public");
});

test("names that slug to the same key stay distinct", () => {
  const project: ProjectDefinition = { name: "Names", resources: [image("My API"), image("my-api"), image("railway-router")] };
  const plan = planLocal(project, inputs());
  assert.deepEqual(plan.services.map(candidate => candidate.key), ["my-api", "my-api-2", "railway-router-2"]);
  assert.equal(service(plan, "My API").env.RAILWAY_SERVICE_NAME!.value, "My API");
  // References use the name as written, not the key.
  const linked: ProjectDefinition = {
    name: "Names",
    resources: [image("My API", { variables: { PORT: { type: "literal", value: "80" } } }), image("web", { variables: { API: { type: "literal", value: "http://${{My API.RAILWAY_PRIVATE_DOMAIN}}:${{My API.PORT}}" } } })],
  };
  assert.equal(service(planLocal(linked, inputs()), "web").env.API!.value, "http://my-api.railway.internal:80");
});

test("volumes: attachments, raw mounts and the variables Railway sets for them", () => {
  const project: ProjectDefinition = {
    name: "vols",
    resources: [
      { address: "volume.uploads", type: "volume", name: "uploads" } as Resource,
      image("attached", { volumeAttachments: { uploads: { volume: "volume.uploads", mountPath: "/srv/uploads" } }, deploy: { numReplicas: 3 } }),
      image("raw", { volumeMounts: { cache: { mountPath: "/var/cache" } } }),
    ],
  };
  const plan = planLocal(project, inputs());
  const attached = service(plan, "attached");
  assert.deepEqual(attached.volumes, [{ volume: "uploads", mountPath: "/srv/uploads" }]);
  assert.equal(attached.env.RAILWAY_VOLUME_MOUNT_PATH!.value, "/srv/uploads");
  assert.equal(attached.replicas, 1, "a service with a volume runs as one container");
  assert.deepEqual(service(plan, "raw").volumes, [{ volume: "cache", mountPath: "/var/cache" }]);
  assert.deepEqual(plan.volumes, ["cache", "uploads"]);
});

test("stable ids: the same project plans the same identifiers every time", () => {
  const first = demoPlan();
  const second = demoPlan();
  for (const name of ["RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID", "RAILWAY_ENVIRONMENT_ID", "RAILWAY_DEPLOYMENT_ID"]) {
    assert.equal(service(first, "api").env[name]!.value, service(second, "api").env[name]!.value);
    assert.match(service(first, "api").env[name]!.value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.notEqual(service(first, "api").env.RAILWAY_SERVICE_ID!.value, service(first, "web").env.RAILWAY_SERVICE_ID!.value);
  assert.deepEqual(render(first, "/state").compose, render(second, "/state").compose, "and the same compose file");
});

test("evaluation errors name the file and the cause", () => {
  assert.throws(() => evaluate(join(here, "fixtures", "scenarios", "broken-file", ".railway", "railway.ts"), { environment: "local" }), /railway\.ts[\s\S]*boom from the config file/);
});

test("a slice runs the chosen services and the databases they read", () => {
  const plan = demoPlan({ slice: { only: ["api"] } });
  assert.deepEqual(plan.services.map(item => item.name).sort(), ["api", "cache", "db"]);
  assert.deepEqual(plan.off.sort(), ["heartbeat", "hello", "web", "worker"]);
  assert.deepEqual(plan.router.routes.map(route => route.upstream).filter(key => key !== "railway-storage"), ["api"]);
  const compose = render(plan, "/state").compose;
  assert.ok(!("web" in compose.services));
});

test("a slice can leave out a database a running service reads, and says so", () => {
  const plan = demoPlan({ slice: { without: ["cache"] } });
  const api = service(plan, "api");
  assert.ok(!api.dependsOn.includes("cache"));
  // Said where a reader acts on it, in words that name the fix and what it never does.
  const note = plan.warnings.find(entry => entry.subject === "api" && entry.message.includes("cache"));
  assert.match(note!.message, /^api references cache \(.+\), which is off in this slice: add cache to the slice or it will not resolve\. It never reaches the environment's real cache\.$/);
  const reference = plan.offRefs.find(entry => entry.service === "api" && entry.target === "cache")!;
  assert.equal(reference.host, "cache.railway.internal");
  assert.ok(reference.port && reference.variables.length > 0 && !reference.attached);
  assert.deepEqual(demoPlan({}).offRefs, []);
});

test("attaching a sandbox to a real service of the environment is asked for by name, only for a service the slice leaves out, and is loud", () => {
  const plan = demoPlan({ slice: { without: ["cache"], attach: ["cache"] } });
  assert.deepEqual(plan.attached, [{ name: "cache", host: "cache.railway.internal" }]);
  assert.ok(plan.offRefs.find(entry => entry.target === "cache")!.attached);
  const loud = plan.warnings.find(entry => entry.subject === "cache")!;
  assert.match(loud.message, /^ATTACHED TO THE ENVIRONMENT'S REAL cache \(--attach-private-network\).*Writes there are NOT contained/);
  assert.ok(!plan.warnings.some(entry => /will not resolve/.test(entry.message)), "an attached reference is not called dead");
  assert.throws(() => demoPlan({ slice: { attach: ["cache"] } }), /runs in this slice.*--without cache/s);
  assert.throws(() => demoPlan({ slice: { attach: ["nope"] } }), /no such service/);
  assert.deepEqual(demoPlan({}).attached, []);

  // Only the attached name gets an address; every container still uses the isolated resolvers.
  const services = render(plan, "/state", containerNetwork(plan, [{ name: "cache", addresses: ["fd12::1:2", "10.254.1.9"] }], ["8.8.8.8", "1.1.1.1"])).compose.services;
  for (const [name, entry] of Object.entries(services)) {
    assert.deepEqual(entry.extra_hosts, ["cache.railway.internal:10.254.1.9"], name);
    assert.deepEqual(entry.dns, ["8.8.8.8", "1.1.1.1"], name);
  }
  assert.deepEqual(containerNetwork(plan, [{ name: "cache", addresses: [] }], undefined), {}, "a name that did not resolve is attached to nothing");
  assert.deepEqual(containerNetwork(plan, [{ name: "db", addresses: ["10.0.0.1"] }], undefined), {}, "only what the slice named");
});

test("the guard: new connections to the private network are rejected for the machine and every container; replies, the machine's own DNS and attached services pass", async () => {
  const inSandbox = "# Generated by Railway\nsearch\tinternal railway.internal\nnameserver\tfd12::10\n";
  assert.deepEqual(privateNetwork(inSandbox), { nameservers: ["fd12::10"] });
  assert.equal(privateNetwork("nameserver 8.8.8.8\nnameserver 1.1.1.1\n"), undefined, "an ISOLATED sandbox, or a laptop");
  assert.equal(privateNetwork(undefined), undefined);

  const rules = guardRules({ nameservers: ["fd12::10"] });
  assert.match(rules, /^table inet rlocal_guard\ndelete table inet rlocal_guard\ntable inet rlocal_guard \{/, "replaced in one step");
  const chain = (name: string) => new RegExp(`chain ${name} \\{([^}]*)\\}`).exec(rules.replace(/\{ ([^{}\n]*) \}/g, (_, inner: string) => inner.replace(/, /g, "+")))![1]!.trim().split("\n").map(line => line.trim());
  // DNS to the machine's own resolver (it lives on the private network) is the one exception, and only port 53: an image build resolves public names through it.
  assert.deepEqual(chain("private"), ["ct state established,related accept", "ip6 daddr fd12::10 meta l4proto tcp+udp th dport 53 accept", "icmpv6 type nd-neighbor-solicit+nd-neighbor-advert+nd-router-solicit+nd-router-advert accept", "ip6 daddr fd12::/16 counter reject with icmpx admin-prohibited", "ip daddr 10.0.0.0/8 counter reject with icmpx admin-prohibited"]);
  assert.deepEqual(chain("output"), ["type filter hook output priority filter; policy accept;", 'oifname "lo" accept', "jump private"]);
  // Containers go through forward, ahead of Docker's own chain.
  assert.deepEqual(chain("forward"), ["type filter hook forward priority filter - 10; policy accept;", "jump private"]);

  const attached = guardRules({ nameservers: ["fd12::10", "8.8.8.8"], attached: [{ name: "db", addresses: ["10.254.111.232", "fd12:4014::1", "$(reboot)"] }] });
  const lines = attached.split("\n").map(line => line.trim());
  assert.ok(lines.indexOf('ip daddr 10.254.111.232 counter accept comment "attached: db"') < lines.indexOf("ip6 daddr fd12::/16 counter reject with icmpx admin-prohibited"));
  assert.ok(lines.includes('ip6 daddr fd12:4014::1 counter accept comment "attached: db"'));
  assert.ok(!attached.includes("reboot") && !attached.includes("8.8.8.8"), "only addresses; a public resolver needs no exception");

  // Off a private network there is nothing to guard and nothing is run.
  assert.equal((await ensureGuard([], "nameserver 192.168.1.1\n", {})).state, "none");
  assert.equal(guardState("nameserver 192.168.1.1\n").state, "none");
});

test("check: the isolation rows say what was tried from the sandbox and what answered", () => {
  const plan = demoPlan({ slice: { without: ["cache"] } });
  const reference = plan.offRefs.find(entry => entry.service === "api")!;
  const probes = [{ name: "api", address: "10.254.1.2", port: 8102 }, { name: "cache", address: "fd12::9", port: 6379 }];
  const on = { state: "on" as const, attached: [], detail: "new connections to the private network are rejected" };
  const clean = isolationResults(plan, { guard: on, probes, openFromMachine: [], openFromContainer: [], names: ["cache.railway.internal"], resolved: [], asked: true });
  assert.ok(clean.every(row => row.ok && row.group === "Isolation"));
  assert.deepEqual(clean.map(row => `${row.subject} ${row.what} -> ${row.target}`).slice(0, 3), ["production network guard -> this sandbox", "production 2 private addresses -> refuse a connection from here", "production private names of services off in this slice -> do not resolve here"]);
  assert.equal(clean[1]!.detail, "refused from the machine and from the slice's network: api 10.254.1.2:8102, cache fd12::9:6379");
  const dead = clean.find(row => row.subject === "api")!;
  assert.equal(dead.target, `cache.railway.internal:${reference.port}`);
  assert.match(dead.detail, /^api references cache, which is off in this slice: add it or it will not resolve/);

  // Anything that answered is a failure, in words nobody can skim past.
  const leak = isolationResults(plan, { guard: { state: "open", attached: [], detail: "on the environment's private network with no guard" }, probes, openFromMachine: ["10.254.1.2:8102"], openFromContainer: ["fd12::9:6379"], names: ["cache.railway.internal"], resolved: ["cache.railway.internal"], asked: true });
  assert.ok(leak.length >= 4 && leak.every(row => !row.ok));
  assert.match(leak[0]!.detail, /^NOT ISOLATED/);
  assert.match(leak[1]!.detail, /^REACHABLE: 10\.254\.1\.2:8102 from the machine, fd12::9:6379 from a container/);
  // Not asked is not a pass.
  assert.equal(isolationResults(plan, { guard: on, probes, openFromMachine: [], openFromContainer: [], names: [], resolved: [], asked: false })[1]!.ok, false);

  const attachedPlan = demoPlan({ slice: { without: ["cache"], attach: ["cache"] } });
  const attached = isolationResults(attachedPlan, { guard: { ...on, attached: ["cache"] }, probes: [probes[0]!], openFromMachine: [], openFromContainer: [], names: [], resolved: [], asked: true });
  assert.ok(attached.some(row => row.what === "ATTACHED" && row.target === "cache" && /REAL cache/.test(row.detail)));
  assert.ok(!attached.some(row => row.subject === "api"), "an attached reference is not reported as dead");
});

test("a slice mounts a directory that already holds a volume's data", () => {
  const plan = demoPlan({ slice: { mounts: { db: "/data/postgres" } } });
  const db = service(plan, "db");
  assert.equal(db.volumes[0]!.hostPath, "/data/postgres");
  const compose = render(plan, "/state").compose;
  assert.deepEqual((compose.services.db as { volumes: string[] }).volumes, [`/data/postgres:${db.volumes[0]!.mountPath}`]);
  assert.ok(!(db.volumes[0]!.volume in compose.volumes));
  assert.ok(demoPlan({ slice: { mounts: { nope: "/x" } } }).warnings.some(note => note.subject === "nope"));
});

test("a slice runs an existing image in place of a build", () => {
  const plan = demoPlan({ slice: { images: { web: "registry.example/web:abc123" } } });
  const web = service(plan, "web");
  assert.equal(web.image, "registry.example/web:abc123");
  assert.equal(web.build, undefined);
  assert.equal(web.prebuilt, true);
  assert.ok(service(plan, "api").build);
});

test("a slice that names a service the project lacks is refused", () => {
  assert.throws(() => demoPlan({ slice: { only: ["apii"] } }), /no such service.*It has: /s);
});

test("compose: on a Railway private network no container resolves names through the machine's resolver", () => {
  // A sandbox in an environment: the machine's resolver knows the environment's own api.railway.internal.
  const inSandbox = "# Generated by Railway\nsearch\tinternal railway.internal\nnameserver\tfd12::10\n";
  // The resolvers the platform gives an ISOLATED sandbox (vm-init's defaults), in its order.
  assert.deepEqual(isolatedDns(inSandbox, undefined), ["8.8.8.8", "1.1.1.1"]);
  assert.equal(isolatedDns("nameserver 192.168.1.1\nsearch lan\n", undefined), undefined);
  assert.equal(isolatedDns("# search railway.internal\nnameserver 10.0.0.2\n", undefined), undefined);
  assert.equal(isolatedDns(undefined, undefined), undefined);
  assert.deepEqual(isolatedDns("nameserver 192.168.1.1\n", "9.9.9.9, 149.112.112.112"), ["9.9.9.9", "149.112.112.112"]);
  assert.equal(isolatedDns(inSandbox, "host"), undefined);

  const plan = demoPlan({ overrides: { PAYMENTS_API_KEY: "x" } });
  const isolated = render(plan, "/state", { dns: isolatedDns(inSandbox, undefined) }).compose.services;
  // Every container, the router and the pre-deploy step included: the router is what served production's api at the sandbox's address.
  assert.ok(Object.keys(isolated).length > 5);
  for (const [name, service] of Object.entries(isolated)) assert.deepEqual(service.dns, ["8.8.8.8", "1.1.1.1"], name);
  assert.deepEqual(isolated.api!.networks!.default!.aliases, ["api.railway.internal"]);
  for (const service of Object.values(render(plan, "/state", {}).compose.services)) assert.equal(service.dns, undefined);
});

test("every command rlocal renders is exec'd when it is one simple command, so the command gets the stop signal itself; a compound command, a builtin and one already exec'd are left as they are", () => {
  assert.equal(execForm("node server.js"), "exec node server.js");
  assert.equal(execForm("  bun run src/index.ts "), "exec bun run src/index.ts");
  assert.equal(execForm("NODE_ENV=production PORT=3000 node server.js"), "NODE_ENV=production PORT=3000 exec node server.js");
  assert.equal(execForm('GREETING="hello there" ./run.sh'), 'GREETING="hello there" exec ./run.sh');
  assert.equal(execForm("uvicorn main:app --port ${PORT:-8000}"), "exec uvicorn main:app --port ${PORT:-8000}");
  for (const left of ["npm run migrate && node server.js", "a; b", "a | b", "node server.js > out.log", "node server.js &", "echo $(date)", "echo `date`", "(cd app; node x)", "exec node server.js", "cd app", "echo $HOME", "if true", "a\nb", ""]) assert.equal(execForm(left), left, left);
});
