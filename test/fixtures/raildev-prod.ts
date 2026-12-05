// A "production" environment on raildev for the UberSandbox proof ladder (rung 1):
// the demo project (demo/.railway/railway.ts) applied with the real CLI to a
// project whose volumes are RBS-backed, with known rows in Postgres.
//
//   node --experimental-strip-types test/fixtures/raildev-prod.ts create
//   node --experimental-strip-types test/fixtures/raildev-prod.ts status
//   node --experimental-strip-types test/fixtures/raildev-prod.ts verify-source-unchanged
//   node --experimental-strip-types test/fixtures/raildev-prod.ts quirks      (apply the data quirks to a fixture seeded before they existed)
//   node --experimental-strip-types test/fixtures/raildev-prod.ts destroy --yes
//
// Needs raildev running, and RLOCAL_RAILDEV_ROOT (default ~/Code/monorepo) or
// RLOCAL_RAILDEV_TOKEN=$(raildev token --workspace pro), as src/raildev.ts does.
// Non-secret facts are saved to test/fixtures/raildev-prod.json. No token or
// password is ever written or printed; the database password is read from the
// API each time it is needed and handed to psql in its environment.
//
// What differs from the demo file on raildev, and why (measured 12-04):
// - No bucket: raildev cannot provision one (Tigris answers 401), and a failed
//   bucket fails the whole apply.
// - api, web and worker run the demo's own source files on stock public images,
//   with the files carried in the start command (as Railway Functions do).
//   `railway up` builds and pushes fine, but the stacker's pull of a built image
//   from raildev's registry answers 400, so no built image can be deployed.
// - One api replica in us-west1, where raildev places the volumes.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { cleanup, raildevCli } from "../../src/raildev.ts";
import { CUSTOMERS, ORDERS, QUIRKS, QUIRKS_CHECK_SQL, QUIRKS_SQL, SEED_SQL } from "./raildev-prod-seed.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const DEMO = join(REPO, "demo");
const STAGE = join(REPO, "test", ".tmp", "raildev-prod", "launchpad");
const FACTS = join(HERE, "raildev-prod.json");
const ENDPOINT = process.env.RLOCAL_RAILDEV_GQL ?? "http://localhost:8082/graphql/internal";
const WORKSPACE = process.env.RLOCAL_RAILDEV_WORKSPACE ?? "dev-seed-pro-workspace";
const DASHBOARD = "https://railway-develop.com";
const REGION = "us-west1";
const IMAGES = { api: "oven/bun:1.4", web: "node:24-slim", worker: "python:3.13-slim" };
/** Services that must be running for the fixture to count as healthy. */
const CORE = ["db", "cache", "api", "web"];
const EXPECTED = [...CORE, "worker", "hello", "heartbeat"];

if (!process.env.RLOCAL_RAILDEV_ROOT && !process.env.RLOCAL_RAILDEV_TOKEN) {
  const guess = join(homedir(), "Code", "monorepo");
  if (existsSync(join(guess, "packages", "backboard"))) process.env.RLOCAL_RAILDEV_ROOT = guess;
}

interface Checksums {
  customers: { count: number; md5Rows: string };
  orders: { count: number; sumAmountCents: number; md5Ids: string; md5Rows: string };
  marker: string;
  seededAt: string;
}

interface Facts {
  note: string;
  endpoint: string;
  ledger: string;
  projectName: string;
  projectId: string;
  environmentId: string;
  dashboardUrl: string;
  createdAt: string;
  leftOut: string[];
  source: string;
  services?: Record<string, ServiceFacts>;
  volumes?: VolumeFacts[];
  postgres?: {
    serviceId: string;
    database: string;
    user: string;
    privateHost: string;
    tcpProxy: { host: string; port: number };
    credentials: string;
    seed: Checksums;
    /** Run this first in the session: the row checksums hash timestamps as text. */
    checksumSession: string;
    checksumSql: Record<string, string>;
    /** Rows that only the data knows about: what the story's migration trips on. */
    quirks?: QuirkFacts;
    /** Earlier recorded seeds, oldest first, each with when it stopped being true. */
    seedHistory?: Array<{ until: string; why: string; seed: Checksums }>;
  };
  verifiedAt?: string;
}

interface QuirkFacts {
  what: string;
  caseVariantEmails: Array<{ id: number; twinOf: number; email: string }>;
  addressesHeldTwice: number;
  ordersOwnedByTheNewerAccounts: number;
  checkSql: string;
  appliedAt: string;
}

interface ServiceFacts {
  id: string;
  image: string | null;
  region: string | null;
  deploymentId: string | null;
  deploymentStatus: string | null;
  publicDomain: string | null;
  privateHost: string;
}

interface VolumeFacts {
  service: string | null;
  volumeName: string;
  volumeId: string;
  volumeInstanceId: string;
  externalId: string;
  /** Derived from the externalId: "rbsv_…" is RBS; the API has no backend field. */
  backend: "RBS" | "ZFS";
  mountPath: string;
  state: string;
  region: string | null;
  sizeMB: number | null;
}

const log = (line: string) => process.stderr.write(`${line}\n`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let cli: { bin: string; env: NodeJS.ProcessEnv } | undefined;
async function railway() {
  return (cli ??= await raildevCli());
}

/** Backboard restarts under us while other people edit it; a refused connection is retried. */
async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const { env } = await railway();
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.RAILWAY_API_TOKEN}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = (await response.json()) as { data?: T; errors?: Array<{ message?: string }> };
      if (body.errors?.length || !body.data) throw new GraphQLError(body.errors?.map(error => error.message).join("; ") ?? `HTTP ${response.status}, no data`);
      return body.data;
    } catch (error) {
      if (error instanceof GraphQLError || attempt >= 8) throw error;
      await sleep(5000);
    }
  }
}
class GraphQLError extends Error {}

function readFacts(): Facts | undefined {
  return existsSync(FACTS) ? (JSON.parse(readFileSync(FACTS, "utf8")) as Facts) : undefined;
}

function saveFacts(facts: Facts): void {
  writeFileSync(`${FACTS}.tmp`, `${JSON.stringify(facts, null, 2)}\n`);
  renameSync(`${FACTS}.tmp`, FACTS);
}

// ---------------------------------------------------------------- project

async function projectIsLive(id: string, name: string): Promise<boolean> {
  try {
    const { project } = await gql<{ project: { name: string; deletedAt: string | null } }>(`query($id: String!) { project(id: $id) { name deletedAt } }`, { id });
    return !project.deletedAt && project.name === name;
  } catch (error) {
    if (error instanceof GraphQLError && /not found/i.test(error.message)) return false;
    throw error;
  }
}

/** The ledger is on disk before the request is sent, in the shape src/raildev.ts and the monorepo's validator clean up from. */
async function createProject(): Promise<Facts> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const ledger = {
    version: 1,
    id,
    endpoint: ENDPOINT,
    projectName: `launchpad-prod-fixture-${id.slice(0, 8)}`,
    projectId: undefined as string | undefined,
    environmentId: undefined as string | undefined,
    workspaceId: WORKSPACE,
    pendingCreation: false,
    factoryVmIds: [] as string[],
    cleanup: { status: "creating", observedAt: now },
    status: "creating",
    updatedAt: now,
  };
  const path = join(process.env.RAILDEV_VALIDATION_DIR ?? join(homedir(), ".raildev", "validation"), `${id}.json`);
  const save = () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  };
  save();
  const { projectCreate } = await gql<{ projectCreate: { id: string; environments: { edges: Array<{ node: { id: string } }> } } }>(
    `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id environments { edges { node { id } } } } }`,
    { input: { name: ledger.projectName, workspaceId: WORKSPACE } },
  );
  ledger.projectId = projectCreate.id;
  ledger.environmentId = projectCreate.environments.edges[0]?.node.id;
  ledger.status = "running";
  ledger.cleanup = { status: "running", observedAt: new Date().toISOString() };
  ledger.updatedAt = ledger.cleanup.observedAt;
  save();
  if (!ledger.environmentId) throw new Error(`The new project has no environment; ledger: ${path}`);
  const facts: Facts = {
    note: "A production-like fixture on raildev. No secrets in this file. Written by test/fixtures/raildev-prod.ts.",
    endpoint: ENDPOINT,
    ledger: path,
    projectName: ledger.projectName,
    projectId: ledger.projectId,
    environmentId: ledger.environmentId,
    dashboardUrl: `${DASHBOARD}/project/${ledger.projectId}?environmentId=${ledger.environmentId}`,
    createdAt: now,
    leftOut: [
      "bucket `uploads`: raildev cannot provision buckets (Tigris 401), so the api's bucket variables are absent and POST /api/notes fails",
      "api replicas: 1 in us-west1 instead of 2 in us-west2 + 1 in europe-west4",
    ],
    source: "api, web, worker: the demo's source files on stock public images, carried in the start command (built images cannot be pulled by raildev stackers: registry 400). db, cache, hello, heartbeat: as the demo file declares them.",
  };
  saveFacts(facts);
  return facts;
}

async function ensureRbsFlag(projectId: string): Promise<void> {
  const { project } = await gql<{ project: { featureFlags: string[] } }>(`query($id: String!) { project(id: $id) { featureFlags } }`, { id: projectId });
  if (project.featureFlags.includes("RBS_VOLUMES")) return;
  await gql(`mutation($input: ProjectFeatureFlagToggleInput!) { projectFeatureFlagAdd(input: $input) }`, { input: { projectId, flag: "RBS_VOLUMES" } });
  log("project flag RBS_VOLUMES added (before any volume exists)");
}

// ---------------------------------------------------------------- the IaC file

/** A start command that writes the given files (unchanged) under /app and runs `run` there. */
function carry(dir: string, files: string[], run: string): string {
  const writes = files.map(file => `mkdir -p ${dirname(file)} && echo ${gzipSync(readFileSync(join(dir, file)), { level: 9 }).toString("base64")} | base64 -d | gunzip > ${file}`);
  return `sh -c '${["mkdir -p /app", "cd /app", ...writes, run].join(" && ")}'`;
}

function replaceOnce(text: string, from: string | RegExp, to: string, times = 1): string {
  const found = typeof from === "string" ? text.split(from).length - 1 : (text.match(from) ?? []).length;
  if (found !== times) throw new Error(`demo/.railway/railway.ts no longer matches this fixture: expected ${times} of ${String(from)}, found ${found}`);
  return typeof from === "string" ? text.replace(from, () => to) : text.replace(from, () => to);
}

/** The demo's IaC file, changed only as the header of this file says. */
function stageIac(): void {
  const api = join(DEMO, "apps", "api");
  const apiFiles = ["package.json", "src/index.ts", "src/migrate.ts"];
  let text = readFileSync(join(DEMO, ".railway", "railway.ts"), "utf8");
  text = replaceOnce(text, `import { bucket, `, `import { bucket, image, `);
  text = replaceOnce(text, /^\s*const uploads = bucket\(.*\n/m, "");
  text = replaceOnce(text, /^\s*BUCKET_\w+: .*\n/gm, "", 4);
  text = replaceOnce(text, `, db, cache, uploads]`, `, db, cache]`);
  text = replaceOnce(text, `replicas: { "us-west2": 2, "europe-west4": 1 }`, `replicas: { ${JSON.stringify(REGION)}: 1 }`);
  text = replaceOnce(
    text,
    `root: "apps/api",\n    start: "bun run src/index.ts",\n    preDeploy: "bun run src/migrate.ts",`,
    `source: image(${JSON.stringify(IMAGES.api)}),\n    start: ${JSON.stringify(carry(api, apiFiles, "exec bun run src/index.ts"))},\n    preDeploy: ${JSON.stringify(carry(api, apiFiles, "bun run src/migrate.ts"))},`,
  );
  text = replaceOnce(
    text,
    `root: "apps/worker",\n    start: "python main.py",`,
    `source: image(${JSON.stringify(IMAGES.worker)}),\n    start: ${JSON.stringify(carry(join(DEMO, "apps", "worker"), ["requirements.txt", "main.py"], "pip install -q --root-user-action=ignore -r requirements.txt && exec python main.py"))},`,
  );
  text = replaceOnce(
    text,
    `root: "apps/web",\n    start: "node server.js",`,
    `source: image(${JSON.stringify(IMAGES.web)}),\n    start: ${JSON.stringify(carry(join(DEMO, "apps", "web"), ["package.json", "server.js", "index.html"], "exec node server.js"))},`,
  );
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(join(STAGE, ".railway"), { recursive: true });
  cpSync(join(DEMO, ".railway", "functions"), join(STAGE, ".railway", "functions"), { recursive: true });
  cpSync(join(DEMO, "package.json"), join(STAGE, "package.json"));
  symlinkSync(join(DEMO, "node_modules"), join(STAGE, "node_modules"));
  writeFileSync(join(STAGE, ".railway", "railway.ts"), text);
}

async function config(facts: Facts, args: string[]): Promise<{ status: number; output: string }> {
  const { bin, env } = await railway();
  const run = spawnSync(bin, ["config", ...args], {
    cwd: STAGE,
    encoding: "utf8",
    // `_` is what the SDK's CLI-version gate reads when the CLI is not started from a shell.
    env: { ...env, _: bin, CI: "true", RAILWAY_PROJECT_ID: facts.projectId, RAILWAY_ENVIRONMENT_ID: facts.environmentId },
    timeout: 600_000,
  });
  return { status: run.status ?? 1, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

async function applyIac(facts: Facts): Promise<void> {
  stageIac();
  const plan = await config(facts, ["plan", "--detailed-exit-code"]);
  if (plan.status === 0) return log("railway config plan: no changes");
  if (plan.status !== 2) throw new Error(`railway config plan failed (${plan.status}):\n${plan.output}`);
  log(plan.output.trim());
  const apply = await config(facts, ["apply", "--yes", "--confirm-destructive"]);
  if (apply.status !== 0) throw new Error(`railway config apply failed (${apply.status}):\n${apply.output}`);
  log(apply.output.trim());
}

// ---------------------------------------------------------------- reading the environment

interface Instance {
  serviceId: string;
  serviceName: string;
  region: string | null;
  source: { image: string | null } | null;
  latestDeployment: { id: string; status: string } | null;
  domains: { serviceDomains: Array<{ domain: string }> };
}
interface VolumeInstance {
  id: string;
  externalId: string;
  mountPath: string;
  state: string;
  region: string | null;
  sizeMB: number | null;
  serviceId: string | null;
  volume: { id: string; name: string };
}

async function readEnvironment(environmentId: string): Promise<{ instances: Instance[]; volumes: VolumeInstance[] }> {
  const { environment } = await gql<{ environment: { serviceInstances: { edges: Array<{ node: Instance }> }; volumeInstances: { edges: Array<{ node: VolumeInstance }> } } }>(
    `query($e: String!) { environment(id: $e) {
       serviceInstances { edges { node { serviceId serviceName region source { image } latestDeployment { id status } domains { serviceDomains { domain } } } } }
       volumeInstances { edges { node { id externalId mountPath state region sizeMB serviceId volume { id name } } } }
     } }`,
    { e: environmentId },
  );
  return { instances: environment.serviceInstances.edges.map(edge => edge.node), volumes: environment.volumeInstances.edges.map(edge => edge.node) };
}

/** Makes the public domains the demo's variables refer to. True when one had to be created. */
async function ensureDomains(facts: Facts): Promise<boolean> {
  const { instances } = await readEnvironment(facts.environmentId);
  let created = false;
  for (const name of ["api", "web"]) {
    const instance = instances.find(candidate => candidate.serviceName === name);
    if (!instance) throw new Error(`service ${name} is missing after apply`);
    if (instance.domains.serviceDomains.length > 0) continue;
    await gql(`mutation($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { domain } }`, {
      input: { environmentId: facts.environmentId, serviceId: instance.serviceId, targetPort: 8080 },
    });
    log(`public domain created for ${name}`);
    created = true;
  }
  return created;
}

async function deploy(facts: Facts, serviceId: string): Promise<void> {
  await gql(`mutation($s: String!, $e: String!) { serviceInstanceDeployV2(serviceId: $s, environmentId: $e) }`, { s: serviceId, e: facts.environmentId });
}

async function tcpProxy(facts: Facts, serviceId: string, create: boolean): Promise<{ host: string; port: number } | undefined> {
  const read = async () =>
    (await gql<{ tcpProxies: Array<{ domain: string; proxyPort: number; applicationPort: number }> }>(`query($e: String!, $s: String!) { tcpProxies(environmentId: $e, serviceId: $s) { domain proxyPort applicationPort } }`, { e: facts.environmentId, s: serviceId })).tcpProxies.find(
      proxy => proxy.applicationPort === 5432,
    );
  let proxy = await read();
  if (!proxy && create) {
    await gql(`mutation($input: TCPProxyCreateInput!) { tcpProxyCreate(input: $input) { id } }`, { input: { environmentId: facts.environmentId, serviceId, applicationPort: 5432 } });
    log("TCP proxy created for db:5432 (how this script and a later test reach Postgres from the Mac)");
    proxy = await read();
  }
  return proxy ? { host: proxy.domain, port: proxy.proxyPort } : undefined;
}

const SETTLED_BAD = ["FAILED", "CRASHED", "REMOVED", "SKIPPED"];

/** A deployment that sits in INITIALIZING this long lost its workflow (seen when Backboard restarts mid pre-deploy). */
const STALLED_MS = 300_000;

/** Waits for every service's latest deployment to succeed; a failed or stalled one is deployed again, twice at most. */
async function waitForDeployments(facts: Facts, names: string[], timeoutMs = 900_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const retries = new Map<string, number>();
  const initializing = new Map<string, number>();
  let last = "";
  for (;;) {
    const { instances } = await readEnvironment(facts.environmentId);
    const wanted = names.map(name => instances.find(instance => instance.serviceName === name));
    const line = names.map((name, index) => `${name}=${wanted[index]?.latestDeployment?.status ?? "none"}`).join(" ");
    if (line !== last) log(`deployments: ${(last = line)}`);
    if (wanted.every(instance => instance?.latestDeployment?.status === "SUCCESS")) return;
    for (const instance of wanted) {
      const status = instance?.latestDeployment?.status;
      if (!instance) continue;
      const key = `${instance.latestDeployment?.id}:${status}`;
      if (status === "INITIALIZING" && !initializing.has(key)) initializing.set(key, Date.now());
      const stalled = status === "INITIALIZING" && Date.now() - (initializing.get(key) ?? Date.now()) > STALLED_MS;
      if (status && !SETTLED_BAD.includes(status) && !stalled) continue;
      const tried = retries.get(instance.serviceName) ?? 0;
      if (tried >= 2) throw new Error(`${instance.serviceName}: deployment ${instance.latestDeployment?.id} is ${status} after ${tried} redeploys`);
      retries.set(instance.serviceName, tried + 1);
      log(`${instance.serviceName}: ${stalled ? "stalled in INITIALIZING" : (status ?? "no deployment")}; deploying again`);
      await deploy(facts, instance.serviceId);
    }
    if (Date.now() >= deadline) throw new Error(`deployments did not settle in ${timeoutMs / 1000}s: ${line}`);
    await sleep(5000);
  }
}

/** GET over a raildev public domain. raildev's edge certificate is not in Node's trust store, so curl -k, and only for a name that is this machine. */
function httpGet(url: string): { status: number; body: string } {
  const run = spawnSync("curl", ["-sk", "-m", "20", "-o", "-", "-w", "\n%{http_code}", url], { encoding: "utf8" });
  const lines = (run.stdout ?? "").split("\n");
  const status = Number(lines.pop());
  return { status: Number.isFinite(status) ? status : 0, body: lines.join("\n") };
}

async function waitForHttp(url: string, what: string, timeoutMs = 180_000): Promise<{ status: number; body: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = httpGet(url);
    if (answer.status === 200) return answer;
    if (Date.now() >= deadline) throw new Error(`${what}: ${url} answered ${answer.status} for ${timeoutMs / 1000}s`);
    await sleep(4000);
  }
}

// ---------------------------------------------------------------- postgres

function psqlBinary(): string {
  if (process.env.RAILDEV_PROD_PSQL) return process.env.RAILDEV_PROD_PSQL;
  if (spawnSync("psql", ["--version"], { stdio: "ignore" }).status === 0) return "psql";
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  const found = root ? spawnSync("mise", ["which", "psql"], { cwd: root, encoding: "utf8" }) : undefined;
  if (found?.status === 0 && found.stdout.trim()) return found.stdout.trim();
  throw new Error("No psql found. Set RAILDEV_PROD_PSQL to one (the monorepo's mise config provides it: `mise which psql` there).");
}

const CREDENTIALS = [
  "query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }",
  "with p = projectId, e = environmentId, s = postgres.serviceId, against the endpoint above.",
  "It returns the db service's variables: PGUSER, PGPASSWORD, PGDATABASE, DATABASE_URL (private network, db.railway.internal:5432).",
  "From the Mac use postgres.tcpProxy host and port with that user and password, sslmode=require.",
  "A fork of this volume keeps the same password.",
].join(" ");

async function psql(facts: Facts, db: { serviceId: string; tcpProxy: { host: string; port: number } }, sql: string, vars: Record<string, string> = {}): Promise<string> {
  const { variables } = await gql<{ variables: Record<string, string> }>(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, {
    p: facts.projectId,
    e: facts.environmentId,
    s: db.serviceId,
  });
  const args = ["-X", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", ...Object.entries(vars).flatMap(([name, value]) => ["-v", `${name}=${value}`]), "-f", "-"];
  const run = spawnSync(psqlBinary(), args, {
    input: sql,
    encoding: "utf8",
    timeout: 300_000,
    env: {
      PATH: process.env.PATH,
      PGHOST: db.tcpProxy.host,
      PGPORT: String(db.tcpProxy.port),
      PGUSER: variables.PGUSER,
      PGPASSWORD: variables.PGPASSWORD,
      PGDATABASE: variables.PGDATABASE,
      PGSSLMODE: "require",
      PGCONNECT_TIMEOUT: "15",
    },
  });
  if (run.status !== 0) throw new Error(`psql failed (${run.status}): ${(run.stderr ?? "").trim().split("\n").slice(-4).join(" | ")}`);
  return run.stdout.trim();
}

const CHECKSUM_SESSION = "set time zone 'UTC'";
const CHECKSUM_SQL = {
  orders: "select count(*), sum(amount_cents), md5(string_agg(id::text, ',' order by id)), md5(string_agg(o::text, '|' order by id)) from orders o",
  customers: "select count(*), md5(string_agg(c::text, '|' order by id)) from customers c",
  marker: "select marker, to_char(seeded_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from fixture_marker",
};

async function readChecksums(facts: Facts, db: { serviceId: string; tcpProxy: { host: string; port: number } }): Promise<Checksums> {
  // One session with a fixed time zone, so the row text (and its md5) does not depend on the client.
  const out = await psql(facts, db, `${CHECKSUM_SESSION};\n${CHECKSUM_SQL.orders};\n${CHECKSUM_SQL.customers};\n${CHECKSUM_SQL.marker};\n`);
  const [orders, customers, marker] = out
    .split("\n")
    .filter(line => line !== "SET")
    .map(line => line.split("|"));
  if (!orders || !customers || !marker) throw new Error(`unexpected checksum output (${out.split("\n").length} lines)`);
  return {
    customers: { count: Number(customers[0]), md5Rows: customers[1] },
    orders: { count: Number(orders[0]), sumAmountCents: Number(orders[1]), md5Ids: orders[2], md5Rows: orders[3] },
    marker: marker[0],
    seededAt: marker[1],
  };
}

async function seed(facts: Facts, db: { serviceId: string; tcpProxy: { host: string; port: number } }): Promise<Checksums> {
  const seeded = (await psql(facts, db, "select to_regclass('public.fixture_marker') is not null")) === "t";
  if (!seeded) {
    const marker = `launchpad-prod-fixture:${facts.projectId}:${randomUUID()}`;
    await psql(facts, db, SEED_SQL, { marker });
    log(`seeded customers (${CUSTOMERS}), orders (${ORDERS}) and fixture_marker`);
  }
  await applyQuirks(facts, db);
  return readChecksums(facts, db);
}

/** The few rows no empty database has (see raildev-prod-seed.ts). One transaction; a second run changes nothing. */
async function applyQuirks(facts: Facts, db: { serviceId: string; tcpProxy: { host: string; port: number } }): Promise<QuirkFacts> {
  const read = async () => (await psql(facts, db, QUIRKS_CHECK_SQL)).split("|").map(Number);
  const [before = 0] = await read();
  if (before !== QUIRKS.length) {
    await psql(facts, db, QUIRKS_SQL);
    log(`applied ${QUIRKS.length} case-variant duplicate addresses to customers`);
  }
  const [addresses = 0, orders = 0] = await read();
  if (addresses !== QUIRKS.length) throw new Error(`expected ${QUIRKS.length} addresses held twice (ignoring case), found ${addresses}`);
  return {
    what: "Customers who signed up twice with the same address in a different case. customers.email is unique byte for byte, so both rows exist. Counts are unchanged (2,000 and 20,000).",
    caseVariantEmails: QUIRKS,
    addressesHeldTwice: addresses,
    ordersOwnedByTheNewerAccounts: orders,
    checkSql: QUIRKS_CHECK_SQL,
    appliedAt: before !== QUIRKS.length ? new Date().toISOString() : (facts.postgres?.quirks?.appliedAt ?? new Date().toISOString()),
  };
}

// ---------------------------------------------------------------- commands

async function collect(facts: Facts): Promise<Facts> {
  const { instances, volumes } = await readEnvironment(facts.environmentId);
  facts.services = Object.fromEntries(
    instances
      .sort((a, b) => a.serviceName.localeCompare(b.serviceName))
      .map(instance => [
        instance.serviceName,
        {
          id: instance.serviceId,
          image: instance.source?.image ?? null,
          region: instance.region,
          deploymentId: instance.latestDeployment?.id ?? null,
          deploymentStatus: instance.latestDeployment?.status ?? null,
          publicDomain: instance.domains.serviceDomains[0]?.domain ?? null,
          privateHost: `${instance.serviceName}.railway.internal`,
        },
      ]),
  );
  facts.volumes = volumes
    .map(volume => ({
      service: instances.find(instance => instance.serviceId === volume.serviceId)?.serviceName ?? null,
      volumeName: volume.volume.name,
      volumeId: volume.volume.id,
      volumeInstanceId: volume.id,
      externalId: volume.externalId,
      backend: volume.externalId.startsWith("rbsv_") ? ("RBS" as const) : ("ZFS" as const),
      mountPath: volume.mountPath,
      state: volume.state,
      region: volume.region,
      sizeMB: volume.sizeMB,
    }))
    .sort((a, b) => a.volumeName.localeCompare(b.volumeName));
  return facts;
}

async function create(reapply: boolean): Promise<Facts> {
  let facts = readFacts();
  if (facts && !(await projectIsLive(facts.projectId, facts.projectName))) {
    log(`recorded project ${facts.projectId} is gone; creating a new one`);
    facts = undefined;
  }
  if (facts) log(`reusing project ${facts.projectName} (${facts.projectId})`);
  else {
    facts = await createProject();
    log(`created project ${facts.projectName} (${facts.projectId}); ledger ${facts.ledger}`);
  }
  await ensureRbsFlag(facts.projectId);
  // The plan is never empty (a generated secret and the volume's defaults always show as changes, and
  // applying them redeploys the api), so an environment that already has every service is left alone
  // unless --apply is given.
  const before = (await readEnvironment(facts.environmentId)).instances;
  const complete = EXPECTED.every(name => before.some(instance => instance.serviceName === name && instance.latestDeployment));
  if (!complete || reapply) await applyIac(facts);
  else log("every service is already deployed; not applying again (pass --apply to force)");
  if (await ensureDomains(facts)) {
    // api and web were first deployed before their domains existed, so ${{web.RAILWAY_PUBLIC_DOMAIN}}
    // and ${{api.RAILWAY_PUBLIC_DOMAIN}} resolved to nothing. Deploy both again with the domains in place.
    await waitForDeployments(facts, ["db", "cache"]);
    for (const instance of (await readEnvironment(facts.environmentId)).instances) if (["api", "web"].includes(instance.serviceName)) await deploy(facts, instance.serviceId);
    await sleep(5000);
  }
  await waitForDeployments(facts, ["db", "cache"]);
  const all = (await readEnvironment(facts.environmentId)).instances.map(instance => instance.serviceName);
  await waitForDeployments(facts, all.filter(name => CORE.includes(name)));
  // The rest is wanted but not required: report what did not come up instead of failing the fixture.
  const extras = all.filter(name => !CORE.includes(name));
  await waitForDeployments(facts, extras, 420_000).catch(error => log(`not healthy outside the core: ${error instanceof Error ? error.message : error}`));
  await collect(facts);
  saveFacts(facts);

  const badVolume = facts.volumes?.find(volume => volume.backend !== "RBS" || volume.state !== "READY");
  if (badVolume) throw new Error(`volume ${badVolume.volumeName} is ${badVolume.backend}/${badVolume.state}, not RBS/READY (${badVolume.externalId.slice(0, 5)}…)`);
  for (const name of ["db", "cache"]) if (!facts.volumes?.some(volume => volume.service === name)) throw new Error(`${name} has no volume instance`);

  for (const name of ["api", "web"]) {
    const domain = facts.services?.[name]?.publicDomain;
    if (!domain) throw new Error(`${name} has no public domain`);
    await waitForHttp(`https://${domain}/health`, `${name} health`);
    log(`${name}: https://${domain}/health → 200`);
  }

  const dbService = facts.services?.db;
  if (!dbService) throw new Error("no db service");
  const proxy = await tcpProxy(facts, dbService.id, true);
  if (!proxy) throw new Error("no TCP proxy for db");
  const db = { serviceId: dbService.id, tcpProxy: proxy };
  // The proxy route appears a few seconds after it is created.
  for (let attempt = 1; ; attempt++) {
    try {
      await psql(facts, db, "select 1");
      break;
    } catch (error) {
      if (attempt >= 20) throw error;
      await sleep(3000);
    }
  }
  const checksums = await seed(facts, db);
  const quirks = await applyQuirks(facts, db);
  facts.postgres = { ...facts.postgres, serviceId: dbService.id, database: "railway", user: "postgres", privateHost: "db.railway.internal:5432", tcpProxy: proxy, credentials: CREDENTIALS, seed: checksums, checksumSession: CHECKSUM_SESSION, checksumSql: CHECKSUM_SQL, quirks };
  saveFacts(facts);
  return status();
}

interface Status extends Facts {
  healthy: boolean;
  checks: Record<string, string>;
  live?: Checksums;
}

async function status(): Promise<Status> {
  const facts = readFacts();
  if (!facts) throw new Error(`No fixture recorded (${FACTS}); run create.`);
  if (!(await projectIsLive(facts.projectId, facts.projectName))) throw new Error(`Recorded project ${facts.projectId} no longer exists; run create.`);
  await collect(facts);
  const checks: Record<string, string> = {};
  for (const name of Object.keys(facts.services ?? {})) checks[`deployment ${name}`] = facts.services?.[name].deploymentStatus ?? "none";
  for (const volume of facts.volumes ?? []) checks[`volume ${volume.volumeName}`] = `${volume.backend} ${volume.state}`;
  for (const name of ["api", "web"]) {
    const domain = facts.services?.[name]?.publicDomain;
    checks[`http ${name} /health`] = domain ? String(httpGet(`https://${domain}/health`).status) : "no domain";
  }
  const apiDomain = facts.services?.api?.publicDomain;
  const webDomain = facts.services?.web?.publicDomain;
  checks["web page calls the api"] = apiDomain && webDomain && httpGet(`https://${webDomain}/`).body.includes(`https://${apiDomain}`) ? "yes" : "NO";
  let live: Checksums | undefined;
  if (facts.postgres) {
    live = await readChecksums(facts, facts.postgres);
    checks["postgres data"] = same(live, facts.postgres.seed) ? "matches the recorded seed" : "DIFFERS from the recorded seed";
    const api = facts.services?.api?.publicDomain;
    const migrations = api ? (JSON.parse(httpGet(`https://${api}/api/status`).body || "{}") as { migrations?: { ok?: boolean; runs?: number } }).migrations : undefined;
    checks["api migrations"] = migrations?.ok ? `${migrations.runs} run(s) recorded in the migrations table` : "not confirmed";
  } else checks["postgres data"] = "not seeded";
  const healthy =
    CORE.every(name => checks[`deployment ${name}`] === "SUCCESS") &&
    (facts.volumes ?? []).every(volume => volume.backend === "RBS" && volume.state === "READY") &&
    checks["http api /health"] === "200" &&
    checks["http web /health"] === "200" &&
    checks["web page calls the api"] === "yes" &&
    checks["postgres data"] === "matches the recorded seed";
  facts.verifiedAt = new Date().toISOString();
  saveFacts(facts);
  return { ...facts, healthy, checks, live };
}

const same = (a: Checksums, b: Checksums) => JSON.stringify(a) === JSON.stringify(b);

async function verifySourceUnchanged(): Promise<{ unchanged: boolean; recorded: Checksums; live: Checksums }> {
  const facts = readFacts();
  if (!facts?.postgres) throw new Error(`No seeded fixture recorded (${FACTS}); run create.`);
  const live = await readChecksums(facts, facts.postgres);
  return { unchanged: same(live, facts.postgres.seed), recorded: facts.postgres.seed, live };
}

/**
 * Applies the data quirks to the fixture that is already running and re-records its checksums.
 * The old record is kept in seedHistory. Safe to run twice.
 */
async function quirks(): Promise<{ changed: boolean; before: Checksums; after: Checksums; quirks: QuirkFacts }> {
  const facts = readFacts();
  if (!facts?.postgres) throw new Error(`No seeded fixture recorded (${FACTS}); run create.`);
  const before = await readChecksums(facts, facts.postgres);
  const applied = await applyQuirks(facts, facts.postgres);
  const after = await readChecksums(facts, facts.postgres);
  const changed = !same(after, facts.postgres.seed);
  if (changed) facts.postgres.seedHistory = [...(facts.postgres.seedHistory ?? []), { until: new Date().toISOString(), why: "case-variant duplicate addresses added to customers (the story's data quirk)", seed: facts.postgres.seed }];
  facts.postgres.seed = after;
  facts.postgres.quirks = applied;
  saveFacts(facts);
  return { changed, before, after, quirks: applied };
}

async function destroy(confirmed: boolean): Promise<unknown> {
  const facts = readFacts();
  if (!facts) throw new Error(`No fixture recorded (${FACTS}); nothing to destroy.`);
  if (!confirmed) throw new Error(`This deletes project ${facts.projectName} (${facts.projectId}) and its volumes. Other people may be using it: run destroy --yes to go ahead.`);
  // Deletes only the project the ledger names, only while it still has the ledger's name, and waits until it is gone.
  const result = await cleanup(facts.ledger);
  renameSync(FACTS, `${FACTS}.destroyed`);
  return { destroyed: facts.projectId, ...result, ledger: facts.ledger };
}

const [command, ...flags] = process.argv.slice(2);
try {
  const result =
    command === "create" ? await create(flags.includes("--apply")) : command === "status" ? await status() : command === "verify-source-unchanged" ? await verifySourceUnchanged() : command === "quirks" ? await quirks() : command === "destroy" ? await destroy(flags.includes("--yes")) : undefined;
  if (result === undefined) throw new Error("usage: raildev-prod.ts create [--apply] | status | verify-source-unchanged | quirks | destroy --yes");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (command === "verify-source-unchanged" && !(result as { unchanged: boolean }).unchanged) process.exitCode = 1;
  if ((command === "create" || command === "status") && !(result as Status).healthy) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
