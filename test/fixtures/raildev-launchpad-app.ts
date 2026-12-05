// The real Launchpad app (launchpad/, a microblog) as a "production" environment
// on raildev: its IaC file applied with the real CLI to a NEW project whose
// volumes are RBS-backed, seeded with the app's own deterministic seed, plus a
// handful of rows no empty database has (see QUIRKS below). The story
// (docs/story.md, test/story/run.ts) runs against this fixture.
//
//   node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts create
//   node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts status
//   node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts verify-source-unchanged
//   node --experimental-strip-types test/fixtures/raildev-launchpad-app.ts destroy --yes
//
// Not to be confused with test/fixtures/raildev-prod.ts, which is the toy demo
// (demo/) and stays as it is. Same method, same limits on raildev (measured 12-04):
// - No bucket: raildev cannot provision one (Tigris answers 401), and a failed
//   bucket fails the whole apply. Media uploads therefore do not work in the fixture.
// - api, web and worker run the app's own source files on stock public images,
//   with the files carried in the start command, because a stacker cannot pull a
//   built image from raildev's registry.
// - One api replica in us-west1, where raildev places the volumes.
// No token or password is ever written or printed.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { cleanup, raildevCli } from "../../src/raildev.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
let DEMO = join(REPO, "launchpad");
let STAGE = join(REPO, "test", ".tmp", "raildev-launchpad-app", "launchpad");
let FACTS = join(HERE, "raildev-launchpad-app.json");
let PROJECT_PREFIX = "launchpad-app-prod";
/**
 * For another script that imports this one (test/fixtures/raildev-ship.ts): the same create/seed/verify
 * against a different project, facts file and source tree. Run as a command, this file is unchanged.
 */
export function configure(options: { app?: string; stage?: string; facts?: string; projectPrefix?: string }): void {
  DEMO = options.app ?? DEMO;
  STAGE = options.stage ?? STAGE;
  FACTS = options.facts ?? FACTS;
  PROJECT_PREFIX = options.projectPrefix ?? PROJECT_PREFIX;
}
const ENDPOINT = process.env.RLOCAL_RAILDEV_GQL ?? "http://localhost:8082/graphql/internal";
const WORKSPACE = process.env.RLOCAL_RAILDEV_WORKSPACE ?? "dev-seed-pro-workspace";
const DASHBOARD = "https://railway-develop.com";
const REGION = "us-west1";
/** What seeded accounts sign in with in the fixture. Public on purpose: the data is synthetic. */
const DEMO_PASSWORD = "launchpad-demo";
const IMAGES = { api: "oven/bun:1.4", web: "node:24-slim", worker: "python:3.13-slim" };
/** Services that must be running for the fixture to count as healthy. */
const CORE = ["db", "cache", "api", "web"];
const EXPECTED = [...CORE, "worker", "unfurl", "trending"];

if (!process.env.RLOCAL_RAILDEV_ROOT && !process.env.RLOCAL_RAILDEV_TOKEN) {
  const guess = join(homedir(), "Code", "monorepo");
  if (existsSync(join(guess, "packages", "backboard"))) process.env.RLOCAL_RAILDEV_ROOT = guess;
}

interface Checksums {
  users: { count: number; md5Rows: string };
  posts: { count: number; md5Rows: string };
  follows: { count: number; md5Rows: string };
  likes: { count: number; md5Rows: string };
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
  caseVariantHandles: Array<{ id: number; twinOf: number; how: string }>;
  pairs: string[];
  handlesHeldTwice: number;
  postsByTheNewerAccounts: number;
  followsOfTheNewerAccounts: number;
  likesOfTheNewerAccounts: number;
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
    projectName: `${PROJECT_PREFIX}-${id.slice(0, 8)}`,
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
    note: "The real Launchpad app (launchpad/) as a production-like fixture on raildev. No secrets in this file. Written by test/fixtures/raildev-launchpad-app.ts.",
    endpoint: ENDPOINT,
    ledger: path,
    projectName: ledger.projectName,
    projectId: ledger.projectId,
    environmentId: ledger.environmentId,
    dashboardUrl: `${DASHBOARD}/project/${ledger.projectId}?environmentId=${ledger.environmentId}`,
    createdAt: now,
    leftOut: [
      "bucket `media`: raildev cannot provision buckets (Tigris 401), so the api and worker have no bucket variables and media uploads answer 503",
      "api replicas: 1 in us-west1 instead of 2 in us-west2 + 1 in europe-west4",
    ],
    source: "api, web, worker: the app's own source files on stock public images, carried in the start command (built images cannot be pulled by raildev stackers: registry 400). db, cache, unfurl, trending: as the app's file declares them.",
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
  if (found !== times) throw new Error(`launchpad/.railway/railway.ts no longer matches this fixture: expected ${times} of ${String(from)}, found ${found}`);
  return typeof from === "string" ? text.replace(from, () => to) : text.replace(from, () => to);
}

/**
 * A few seconds before the api and the worker start, so the container's private network answers before their first
 * connections. Added while the cache was down for another reason (see ensureCacheImage); not shown to be needed, harmless.
 */
const SETTLE = "sleep 6";

/** Every file of one app directory, as paths relative to it (no node_modules, no dotfiles, no pending-run leftovers). */
function filesOf(dir: string, under = ""): string[] {
  return readdirSync(join(dir, under))
    .filter(name => !name.startsWith(".") && name !== "node_modules" && name !== "__pycache__")
    .flatMap(name => (statSync(join(dir, under, name)).isDirectory() ? filesOf(dir, join(under, name)) : [join(under, name)]))
    .sort();
}

/** The app's IaC file, changed only as the header of this file says. */
function stageIac(): void {
  const dirOf = (name: string) => join(DEMO, "apps", name);
  const packed = (name: string, run: string) => JSON.stringify(carry(dirOf(name), filesOf(dirOf(name)), run));
  let text = readFileSync(join(DEMO, ".railway", "railway.ts"), "utf8");
  text = replaceOnce(text, `import { bucket, `, `import { image, `);
  text = replaceOnce(text, /^\s*const media = bucket\(.*\n/m, "");
  // No bucket on raildev: the storage variables are left out, and the app reports media as unavailable.
  text = replaceOnce(text, /const storage = \{[^}]*\};/, "const storage = {};");
  text = replaceOnce(text, `, db, cache, media]`, `, db, cache]`);
  text = replaceOnce(text, `replicas: { "us-west2": 2, "europe-west4": 1 }`, `replicas: { ${JSON.stringify(REGION)}: 1 }`);
  text = replaceOnce(
    text,
    `root: "apps/api",\n    start: "bun run src/index.ts",\n    preDeploy: "bun run src/migrate.ts",`,
    `source: image(${JSON.stringify(IMAGES.api)}),\n    start: ${packed("api", `${SETTLE} && exec bun run src/index.ts`)},\n    preDeploy: ${packed("api", "bun run src/migrate.ts")},`,
  );
  const workerFiles = filesOf(dirOf("worker"));
  text = replaceOnce(
    text,
    `root: "apps/worker",\n    start: "python main.py",`,
    `source: image(${JSON.stringify(IMAGES.worker)}),\n    start: ${packed("worker", `${workerFiles.includes("requirements.txt") ? "pip install -q --root-user-action=ignore -r requirements.txt && " : ""}exec python main.py`.replace(/^/, `${SETTLE} && `))},`,
  );
  text = replaceOnce(text, `root: "apps/web",\n    start: "node server.js",`, `source: image(${JSON.stringify(IMAGES.web)}),\n    start: ${packed("web", "exec node server.js")},`);
  // On Railway a service has no PORT variable unless one is set, so \${{api.PORT}} in web's API_URL would be empty.
  text = replaceOnce(text, `      WEB_ORIGIN: `, `      PORT: "8080",\n      WEB_ORIGIN: `);
  // The seeded accounts' shared password is a dashboard variable in the real project; the fixture gives it a plain, public value.
  text = replaceOnce(text, `DEMO_PASSWORD: preserve(),`, `DEMO_PASSWORD: ${JSON.stringify(DEMO_PASSWORD)},`);
  // For diagnosis only: deploy the api without its healthcheck, to read what /health answers.
  if (process.env.FIXTURE_API_NO_HEALTHCHECK) text = text.replace(`healthcheck: "/health",\n    replicas`, `replicas`);
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(join(STAGE, ".railway"), { recursive: true });
  cpSync(join(DEMO, ".railway", "functions"), join(STAGE, ".railway", "functions"), { recursive: true });
  // The app has no package.json of its own at its root; the IaC file only needs the `railway` SDK, which the toy demo has installed.
  const sdk = existsSync(join(DEMO, "node_modules", "railway")) ? DEMO : join(REPO, "demo");
  cpSync(join(sdk, "package.json"), join(STAGE, "package.json"));
  symlinkSync(join(sdk, "node_modules"), join(STAGE, "node_modules"));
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
// Content only, no timestamps (the seed's are relative to the moment it ran): equal output means equal rows.
const CHECKSUM_SQL = {
  users: "select count(*), md5(coalesce(string_agg(id || ':' || handle || ':' || email || ':' || display_name, '|' order by id), '')) from users",
  posts: "select count(*), md5(coalesce(string_agg(id || ':' || user_id || ':' || coalesce(reply_to::text, '') || ':' || md5(body), '|' order by id), '')) from posts",
  follows: "select count(*), md5(coalesce(string_agg(follower_id || ':' || followee_id, '|' order by follower_id, followee_id), '')) from follows",
  likes: "select count(*), md5(coalesce(string_agg(user_id || ':' || post_id, '|' order by user_id, post_id), '')) from likes",
  marker: "select marker, to_char(seeded_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from fixture_marker",
};

type Db = { serviceId: string; tcpProxy: { host: string; port: number } };

async function readChecksums(facts: Facts, db: Db): Promise<Checksums> {
  const out = await psql(facts, db, `${CHECKSUM_SESSION};\n${CHECKSUM_SQL.users};\n${CHECKSUM_SQL.posts};\n${CHECKSUM_SQL.follows};\n${CHECKSUM_SQL.likes};\n${CHECKSUM_SQL.marker};\n`);
  const [users, posts, follows, likes, marker] = out
    .split("\n")
    .filter(line => line !== "SET")
    .map(line => line.split("|"));
  if (!users || !posts || !follows || !likes || !marker) throw new Error(`unexpected checksum output (${out.split("\n").length} lines)`);
  const pair = (row: string[]) => ({ count: Number(row[0]), md5Rows: row[1]! });
  return { users: pair(users), posts: pair(posts), follows: pair(follows), likes: pair(likes), marker: marker[0]!, seededAt: marker[1]! };
}

function bunBinary(): string[] {
  if (process.env.RAILDEV_FIXTURE_BUN) return [process.env.RAILDEV_FIXTURE_BUN];
  if (spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0) return ["bun"];
  if (spawnSync("mise", ["x", "bun@1.3.4", "--", "bun", "--version"], { stdio: "ignore" }).status === 0) return ["mise", "x", "bun@1.3.4", "--", "bun"];
  throw new Error("No bun found for the app's seed (launchpad/seed/run.ts). Set RAILDEV_FIXTURE_BUN to one.");
}

/** The app's own seed at production scale, run from this machine through the TCP proxy. The password travels in the child's environment only. */
async function seed(facts: Facts, db: Db): Promise<Checksums> {
  const seeded = (await psql(facts, db, "select to_regclass('public.fixture_marker') is not null")) === "t";
  if (!seeded) {
    const schema = (await psql(facts, db, "select to_regclass('public.users') is not null and to_regclass('public.likes') is not null")) === "t";
    if (!schema) throw new Error("the api's pre-deploy migration has not created the schema yet (no users/likes tables)");
    const { variables } = await gql<{ variables: Record<string, string> }>(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, { p: facts.projectId, e: facts.environmentId, s: db.serviceId });
    const [bun, ...bunArgs] = bunBinary();
    const url = `postgres://${encodeURIComponent(variables.PGUSER!)}:${encodeURIComponent(variables.PGPASSWORD!)}@${db.tcpProxy.host}:${db.tcpProxy.port}/${variables.PGDATABASE}?sslmode=require`;
    const run = spawnSync(bun!, [...bunArgs, join(DEMO, "seed", "run.ts"), "--scale", "production", "--json"], { encoding: "utf8", timeout: 900_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: url, NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
    if (run.status !== 0) throw new Error(`the seed failed (${run.status}): ${`${run.stderr ?? ""}${run.stdout ?? ""}`.replaceAll(variables.PGPASSWORD!, "<password>").trim().split("\n").slice(-4).join(" | ")}`);
    const marker = `${PROJECT_PREFIX}:${facts.projectId}:${randomUUID()}`;
    await psql(facts, db, `create table fixture_marker (id integer primary key check (id = 1), marker text not null, seeded_at timestamptz not null default now()); insert into fixture_marker (id, marker) values (1, :'marker'); checkpoint;`, { marker });
    log(`seeded with launchpad/seed/run.ts --scale production: ${run.stdout.trim().split("\n").pop()?.slice(0, 200)}`);
  }
  await applyQuirks(facts, db);
  return readChecksums(facts, db);
}

/**
 * Four accounts whose handle is another, older account's handle in a different
 * case: `Quiet_Fern` beside `quiet_fern`. Handles are unique byte for byte
 * (users_handle_key), so sign-up let both in. They are four different people,
 * each with posts, followers and likes. Nothing in the schema, the app or an
 * empty database says these rows exist. Counts do not change.
 */
const QUIRKS = [
  { id: 4211, twinOf: 17, how: "initcap" },
  { id: 4302, twinOf: 256, how: "upper" },
  { id: 4530, twinOf: 1024, how: "initcap" },
  { id: 4777, twinOf: 3003, how: "upper" },
];
/** Idempotent and deterministic: a second run changes nothing. */
const QUIRKS_SQL = `
begin;
update users newer
set handle = case quirk.how when 'upper' then upper(older.handle) else initcap(older.handle) end
from (values ${QUIRKS.map(quirk => `(${quirk.id}, ${quirk.twinOf}, '${quirk.how}')`).join(", ")}) as quirk (id, twin_of, how)
join users older on older.id = quirk.twin_of
where newer.id = quirk.id and newer.handle <> case quirk.how when 'upper' then upper(older.handle) else initcap(older.handle) end;
commit;
checkpoint;
`;
const NEWER = "(select id from (select id, row_number() over (partition by lower(handle) order by created_at, id) as place from users) ranked where place > 1)";
/** Handles held twice ignoring case; then what hangs off the newer account of each pair: its posts, the follows that touch it, the likes it gave or received. */
const QUIRKS_CHECK_SQL = `select (select count(*) from (select 1 from users group by lower(handle) having count(*) > 1) d), (select count(*) from posts where user_id in ${NEWER}), (select count(*) from follows where follower_id in ${NEWER} or followee_id in ${NEWER}), (select count(*) from likes where user_id in ${NEWER} or post_id in (select id from posts where user_id in ${NEWER})), (select string_agg(older.handle || ' / ' || newer.handle, ', ' order by newer.id) from users newer join users older on lower(older.handle) = lower(newer.handle) and older.id <> newer.id where newer.id in ${NEWER})`;

async function applyQuirks(facts: Facts, db: Db): Promise<QuirkFacts> {
  const read = async () => (await psql(facts, db, QUIRKS_CHECK_SQL)).split("|");
  const before = Number((await read())[0]);
  if (before !== QUIRKS.length) {
    await psql(facts, db, QUIRKS_SQL);
    log(`applied ${QUIRKS.length} case-variant duplicate handles to users`);
  }
  const [handles = "0", posts = "0", follows = "0", likes = "0", pairs = ""] = await read();
  if (Number(handles) !== QUIRKS.length) throw new Error(`expected ${QUIRKS.length} handles held twice (ignoring case), found ${handles}`);
  return {
    what: "Accounts whose handle is an older account's handle in a different case. users.handle is unique byte for byte, so both rows exist; they are different people. Counts are unchanged.",
    caseVariantHandles: QUIRKS,
    pairs: pairs.split(", "),
    handlesHeldTwice: Number(handles),
    postsByTheNewerAccounts: Number(posts),
    followsOfTheNewerAccounts: Number(follows),
    likesOfTheNewerAccounts: Number(likes),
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
  if (await ensureCacheImage(facts)) {
    // The api and the worker hold a Redis client that gave up while the cache was down: start them again.
    for (const instance of (await readEnvironment(facts.environmentId)).instances) if (["api", "worker"].includes(instance.serviceName)) await deploy(facts, instance.serviceId);
    await sleep(5000);
  }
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
  const apiStatus = apiDomain ? (JSON.parse(httpGet(`https://${apiDomain}/api/status`).body || "{}") as Record<string, any>) : {};
  checks["api /api/status"] = apiStatus && Object.keys(apiStatus).length ? "answers" : "NO";
  void webDomain;
  let live: Checksums | undefined;
  if (facts.postgres) {
    live = await readChecksums(facts, facts.postgres);
    checks["postgres data"] = same(live, facts.postgres.seed) ? "matches the recorded seed" : "DIFFERS from the recorded seed";
  } else checks["postgres data"] = "not seeded";
  const healthy =
    CORE.every(name => checks[`deployment ${name}`] === "SUCCESS") &&
    (facts.volumes ?? []).every(volume => volume.backend === "RBS" && volume.state === "READY") &&
    checks["http api /health"] === "200" &&
    checks["http web /health"] === "200" &&
    checks["api /api/status"] === "answers" &&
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
  if (changed) facts.postgres.seedHistory = [...(facts.postgres.seedHistory ?? []), { until: new Date().toISOString(), why: "case-variant duplicate handles added to users (the story's data quirk)", seed: facts.postgres.seed }];
  facts.postgres.seed = after;
  facts.postgres.quirks = applied;
  saveFacts(facts);
  return { changed, before, after, quirks: applied };
}

/**
 * Measured 12-05 00:30 UTC: after a second `railway config apply` the cache's image read railwayapp/redis:8.2 while its
 * start command still called docker-entrypoint.sh, which that image does not have, so Redis crash-looped ("exec:
 * docker-entrypoint.sh: not found"), nothing listened on cache.railway.internal:6379 and the api's /health answered 503.
 * Naming the image in the IaC file did not change the instance. The toy fixture's cache runs redis:8.2 with the same
 * start command, so the instance is set to that image directly and deployed again.
 */
async function ensureCacheImage(facts: Facts): Promise<boolean> {
  const cache = (await readEnvironment(facts.environmentId)).instances.find(candidate => candidate.serviceName === "cache");
  if (!cache || cache.source?.image === "redis:8.2") return false;
  await gql(`mutation($s: String!, $e: String!, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $input) }`, { s: cache.serviceId, e: facts.environmentId, input: { source: { image: "redis:8.2" } } });
  await deploy(facts, cache.serviceId);
  log(`cache: image set to redis:8.2 (was ${cache.source?.image}) and deployed again`);
  await sleep(5000);
  await waitForDeployments(facts, ["cache"]);
  return true;
}

/** Deploys one service again and waits for it (an apply that changes an image does not always start a deployment on raildev). Never the database. */
async function redeploy(name: string | undefined): Promise<{ redeployed: string; status: string | null }> {
  const facts = readFacts();
  if (!facts) throw new Error(`No fixture recorded (${FACTS}).`);
  if (!name || name === "db") throw new Error("usage: redeploy <service>   (not db)");
  const instance = (await readEnvironment(facts.environmentId)).instances.find(candidate => candidate.serviceName === name);
  if (!instance) throw new Error(`no service named ${name}`);
  await deploy(facts, instance.serviceId);
  await sleep(5000);
  await waitForDeployments(facts, [name]);
  return { redeployed: name, status: (await readEnvironment(facts.environmentId)).instances.find(candidate => candidate.serviceName === name)?.latestDeployment?.status ?? null };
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

export { CHECKSUM_SESSION, CHECKSUM_SQL, IMAGES, QUIRKS, QUIRKS_CHECK_SQL, SETTLE, applyIac, carry, collect, config, create, deploy, filesOf, gql, httpGet, psql, railway, readChecksums, readEnvironment, readFacts, saveFacts, stageIac, status, waitForDeployments, waitForHttp };
export type { Checksums, Db, Facts, Instance };

const [command, ...flags] = process.argv.slice(2);
if (process.argv[1] === fileURLToPath(import.meta.url))
try {
  const result =
    command === "create" ? await create(flags.includes("--apply")) : command === "status" ? await status() : command === "verify-source-unchanged" ? await verifySourceUnchanged() : command === "quirks" ? await quirks() : command === "redeploy" ? await redeploy(flags[0]) : command === "destroy" ? await destroy(flags.includes("--yes")) : undefined;
  if (result === undefined) throw new Error("usage: raildev-prod.ts create [--apply] | status | verify-source-unchanged | quirks | destroy --yes");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (command === "verify-source-unchanged" && !(result as { unchanged: boolean }).unchanged) process.exitCode = 1;
  if ((command === "create" || command === "status") && !(result as Status).healthy) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
