import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { mark } from "./timing.ts";

// `rlocal sandbox --target raildev`: the sandbox is created on Railway's local
// development environment instead of production.
//
// The sandbox itself is still driven by the `railway` CLI, which talks to
// raildev when RAILWAY_ENV=dev (it then dials backboard.railway-develop.com,
// which raildev's resolver points at this machine). What differs:
//
// - There is no login. A short-lived token for the developer's seeded user
//   comes from `raildev token` (or RLOCAL_RAILDEV_TOKEN). It is held in
//   memory, handed to the CLI in its environment, and never written anywhere.
// - There is no linked project. rlocal creates one of its own for the sandbox
//   and deletes it again on destroy. Ownership is recorded first, in a ledger
//   file with the same shape and location as the monorepo's validation runs
//   (~/.raildev/validation/<id>.json), so an interrupted cleanup can be
//   resumed, by `rlocal sandbox destroy --target raildev` or by the monorepo's
//   own `run-live.ts cleanup <ledger>`.

/** The local backboard. Only raildev hosts are accepted; see assertRaildev. */
const ENDPOINT = process.env.RLOCAL_RAILDEV_GQL ?? "http://localhost:8082/graphql/internal";
const WORKSPACE = process.env.RLOCAL_RAILDEV_WORKSPACE ?? "dev-seed-pro-workspace";
/** Where the CLI goes with RAILWAY_ENV=dev. On raildev it resolves to this machine. */
const CLI_HOST = "backboard.railway-develop.com";
const RAILDEV_HOSTS = ["localhost", "127.0.0.1", "backboard.raildev", CLI_HOST];

export interface Ledger {
  version: 1;
  id: string;
  endpoint: string;
  projectName: string;
  projectId?: string;
  environmentId?: string;
  workspaceId: string;
  /** True while a create request is in flight; its outcome is then unknown. */
  pendingCreation: boolean;
  factoryVmIds: string[];
  cleanup: { status: string; observedAt: string };
  status: string;
  updatedAt: string;
}

function assertRaildev(endpoint: string): void {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !RAILDEV_HOSTS.includes(url.hostname)) {
    throw new Error(`${endpoint} is not a raildev backboard. --target raildev only ever talks to the local development environment.`);
  }
}

/** Refuses to continue unless the CLI's dev host is this machine's raildev. */
async function assertCliGoesToRaildev(): Promise<void> {
  const addresses = await lookup(CLI_HOST, { all: true }).catch(() => []);
  if (addresses.length === 0 || !addresses.every(entry => /^(127\.|::1$)/.test(entry.address))) {
    throw new Error(`${CLI_HOST} resolves to ${addresses.map(entry => entry.address).join(", ") || "nothing"}, not to this machine. Is raildev running (raildev status)?`);
  }
}

let cachedToken: string | undefined;

function token(): string {
  if (cachedToken) return cachedToken;
  const given = process.env.RLOCAL_RAILDEV_TOKEN?.trim();
  if (given) return (cachedToken = given);
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  if (!root) {
    throw new Error("--target raildev needs a token for your raildev user. Set RLOCAL_RAILDEV_ROOT to your monorepo checkout (rlocal then runs `raildev token` there), or RLOCAL_RAILDEV_TOKEN=$(raildev token).");
  }
  // stdout is the token alone; everything else raildev prints goes to stderr.
  const minted = spawnSync("raildev", ["token", "--expires", "4h"], { cwd: root, encoding: "utf8" });
  const value = minted.stdout?.trim() ?? "";
  if (minted.error || minted.status !== 0 || !/^\S+$/.test(value)) {
    throw new Error(`raildev token failed in ${root}: ${minted.error?.message ?? minted.stderr?.trim().split("\n").slice(-3).join(" | ")}`);
  }
  return (cachedToken = value);
}

/**
 * Mints the token without blocking the event loop (`raildev token` takes about
 * 20 s). A long-lived caller, such as the MCP server, awaits this once; every
 * later `token()` is then answered from memory.
 */
let minting: Promise<string> | undefined;
export function mintToken(): Promise<string> {
  if (cachedToken) return Promise.resolve(cachedToken);
  const given = process.env.RLOCAL_RAILDEV_TOKEN?.trim();
  if (given) return Promise.resolve((cachedToken = given));
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  if (!root) return Promise.reject(new Error("A raildev sandbox needs a token for your raildev user. Set RLOCAL_RAILDEV_ROOT to your monorepo checkout, or RLOCAL_RAILDEV_TOKEN=$(raildev token)."));
  minting ??= new Promise<string>((resolve, reject) => {
    const child = spawn("raildev", ["token", "--expires", "4h"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => reject(new Error(`raildev token failed in ${root}: ${error.message}`)));
    child.on("close", code => {
      const value = stdout.trim();
      if (code === 0 && /^\S+$/.test(value)) resolve((cachedToken = value));
      else reject(new Error(`raildev token failed in ${root}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`));
    });
  }).finally(() => (minting = undefined));
  return minting;
}

/** The token in memory, if there is one. For handing to a child process's environment, never for printing. */
export const heldToken = (): string | undefined => cachedToken ?? (process.env.RLOCAL_RAILDEV_TOKEN?.trim() || undefined);

/** The environment and binary for a `railway` CLI aimed at raildev. */
export async function raildevCli(): Promise<{ bin: string; env: NodeJS.ProcessEnv }> {
  assertRaildev(ENDPOINT);
  await assertCliGoesToRaildev();
  // A project token or a production API token must not leak into the dev CLI.
  const { RAILWAY_TOKEN: _project, ...rest } = process.env;
  return { bin: railwayBinary(), env: { ...rest, RAILWAY_ENV: "dev", RAILWAY_API_TOKEN: token() } };
}

// `railway` is often a mise shim that only resolves inside a directory whose
// mise config selects it, which the monorepo's does and a project's may not.
function railwayBinary(): string {
  if (process.env.RLOCAL_RAILWAY_BIN) return process.env.RLOCAL_RAILWAY_BIN;
  if (spawnSync("railway", ["--version"], { stdio: "ignore" }).status === 0) return "railway";
  const root = process.env.RLOCAL_RAILDEV_ROOT;
  const found = root ? spawnSync("mise", ["which", "railway"], { cwd: root, encoding: "utf8" }) : undefined;
  if (found?.status === 0 && found.stdout.trim()) return found.stdout.trim();
  throw new Error("The railway CLI does not run from this directory. Set RLOCAL_RAILWAY_BIN to its path.");
}

async function gql<T>(query: string, variables: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
  assertRaildev(ENDPOINT);
  const began = performance.now();
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await response.json()) as { data?: T; errors?: Array<{ message?: string }> };
  // The operation's first field only (sandboxCreate, sandbox, sandboxes, …): never a variable.
  mark("gql", { op: /\{\s*(\w+)/.exec(query)?.[1] ?? "?", ms: Math.round(performance.now() - began), ok: response.ok && !body.errors?.length });
  if (!response.ok || body.errors?.length || !body.data) {
    throw new Error(`raildev GraphQL (${response.status}): ${body.errors?.map(error => error.message).join("; ") ?? "no data"}`);
  }
  return body.data;
}

function saveLedger(path: string, ledger: Ledger, status = ledger.status): void {
  const now = new Date().toISOString();
  if (status !== ledger.status) ledger.cleanup = { status, observedAt: now };
  ledger.status = status;
  ledger.updatedAt = now;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

function readLedger(path: string): Ledger {
  const ledger = JSON.parse(readFileSync(path, "utf8")) as Ledger;
  assertRaildev(ledger.endpoint);
  if (ledger.version !== 1 || typeof ledger.id !== "string" || !ledger.projectName?.endsWith(`-${ledger.id.slice(0, 8)}`)) {
    throw new Error(`${path} is not a ledger rlocal wrote; refusing to clean up from it.`);
  }
  return ledger;
}

/** Creates the project a sandbox will live in. The ledger is on disk before the request is sent. */
export async function createProject(slug: string): Promise<{ project: string; environment: string; ledger: string }> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const ledger: Ledger = {
    version: 1,
    id,
    endpoint: ENDPOINT,
    projectName: `${`rlocal-${slug}`.slice(0, 23).replace(/-+$/, "")}-${id.slice(0, 8)}`,
    workspaceId: WORKSPACE,
    pendingCreation: false,
    factoryVmIds: [],
    cleanup: { status: "creating", observedAt: now },
    status: "creating",
    updatedAt: now,
  };
  const path = join(process.env.RAILDEV_VALIDATION_DIR ?? join(homedir(), ".raildev", "validation"), `${id}.json`);
  saveLedger(path, ledger);
  const { projectCreate } = await gql<{ projectCreate: { id: string; environments: { edges: Array<{ node: { id: string } }> } } }>(
    `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id environments { edges { node { id } } } } }`,
    { input: { name: ledger.projectName, workspaceId: WORKSPACE } },
  );
  ledger.projectId = projectCreate.id;
  ledger.environmentId = projectCreate.environments.edges[0]?.node.id;
  saveLedger(path, ledger, "running");
  if (!ledger.environmentId) throw new Error(`The new raildev project has no environment; ledger: ${path}`);
  return { project: ledger.projectId, environment: ledger.environmentId, ledger: path };
}

/** Marks a sandbox create as in flight (true) or answered (false), as the validator does. */
export function markPending(path: string, pending: boolean): void {
  const ledger = readLedger(path);
  ledger.pendingCreation = pending;
  saveLedger(path, ledger);
}

/** Records the VM behind a sandbox so a resumed cleanup can prove it is gone. Best effort. */
export async function recordVm(path: string, sandboxId: string): Promise<void> {
  const ledger = readLedger(path);
  try {
    const { sandbox } = await gql<{ sandbox: { adminVmInfo: { factoryVmId: string } | null } | null }>(
      `query($id: String!, $e: String!) { sandbox(id: $id, environmentId: $e) { adminVmInfo { factoryVmId } } }`,
      { id: sandboxId, e: ledger.environmentId },
    );
    const vm = sandbox?.adminVmInfo?.factoryVmId;
    if (vm && !ledger.factoryVmIds.includes(vm)) {
      ledger.factoryVmIds.push(vm);
      saveLedger(path, ledger);
    }
  } catch {
    // Only staff tokens may read the VM; the cleanup below does not depend on it.
  }
}

async function poll(done: () => Promise<boolean>, what: string, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() >= deadline) throw new Error(`${what} after ${timeoutMs / 1000}s`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

/**
 * Destroys every sandbox in the ledger's project, waits for them to be gone,
 * then deletes the project and waits for that too. Only ever touches the one
 * project the ledger names, and only while it still carries the ledger's name.
 */
export async function cleanup(path: string): Promise<{ sandboxes: number; project: string }> {
  const ledger = readLedger(path);
  if (ledger.status === "cleaned") return { sandboxes: 0, project: ledger.projectName };
  try {
    if (ledger.pendingCreation) throw new Error("a sandbox create was interrupted and its outcome is unknown; check the project by hand, set pendingCreation to false in the ledger, then retry");
    if (!ledger.projectId || !ledger.environmentId) throw new Error("the project create was interrupted and its outcome is unknown");
    const projectId = ledger.projectId;
    const environmentId = ledger.environmentId;
    const gone = (error: unknown) => /not found/i.test(String(error));
    let project: { name: string; deletedAt: string | null } | undefined;
    try {
      project = (await gql<{ project: { name: string; deletedAt: string | null } }>(`query($id: String!) { project(id: $id) { name deletedAt } }`, { id: projectId })).project;
    } catch (error) {
      if (!gone(error)) throw error;
    }
    let destroyed = 0;
    if (project && !project.deletedAt) {
      if (project.name !== ledger.projectName) throw new Error(`project ${projectId} is now named "${project.name}", not "${ledger.projectName}"`);
      saveLedger(path, ledger, "cleaning");
      const live = async () =>
        (
          await gql<{ sandboxes: { edges: Array<{ node: { id: string; status: string } }> } }>(`query($e: String!) { sandboxes(environmentId: $e, active: true) { edges { node { id status } } } }`, { e: environmentId })
        ).sandboxes.edges.map(edge => edge.node);
      // All at once: each destroy is its own request, and none waits on another.
      await Promise.all((await live()).map(async sandbox => {
        await gql(`mutation($id: String!, $e: String!) { sandboxDestroy(id: $id, environmentId: $e) { id } }`, { id: sandbox.id, e: environmentId });
        destroyed += 1;
      }));
      // sandboxDestroy acknowledges a signal; the VM is gone when the sandbox stops being listed as live.
      await poll(async () => (await live()).length === 0, "sandboxes were still being torn down");
      saveLedger(path, ledger, "deleting_project");
      await gql(`mutation($id: String!) { projectDelete(id: $id) }`, { id: projectId });
    }
    await poll(async () => {
      try {
        return Boolean((await gql<{ project: { deletedAt: string | null } }>(`query($id: String!) { project(id: $id) { deletedAt } }`, { id: projectId })).project.deletedAt);
      } catch (error) {
        if (gone(error)) return true;
        throw error;
      }
    }, "the project was still being deleted");
    saveLedger(path, ledger, "cleaned");
    return { sandboxes: destroyed, project: ledger.projectName };
  } catch (error) {
    saveLedger(path, ledger, ledger.status === "deleting_project" ? "deleting_project" : "cleanup_failed");
    throw new Error(`raildev cleanup failed: ${error instanceof Error ? error.message : String(error)}\n  The ledger is kept at ${path}; run rlocal sandbox destroy --target raildev again to retry.`);
  }
}

// ---- sandboxes through the API ---------------------------------------------
//
// The `railway` CLI can create a sandbox but cannot yet ask for a size, mount
// forks of the environment's volumes or pass both to a fork, so on raildev the
// sandbox is created with `sandboxCreate` directly. Commands still run through
// the CLI (`railway sandbox exec --id`), which streams.

export interface SandboxVolumeFact {
  mountPath: string;
  /** The fork this sandbox holds. */
  volumeInstanceId: string;
  /** What it was forked from: an environment volume instance, or the source sandbox's fork. */
  sourceVolumeInstanceId: string;
}

export interface SandboxFacts {
  id: string;
  /** The platform's name for it, when it was given one at create. */
  name?: string | null;
  /** The sandbox it was forked from. */
  sourceSandboxId?: string | null;
  status: string;
  region: string;
  domains: Array<{ prefix: string; port: number; domain: string }>;
  volumes: SandboxVolumeFact[];
}

export interface SandboxCreate {
  environmentId: string;
  idleTimeoutMinutes?: number;
  domains?: Array<{ prefix: string; port: number }>;
  resources?: { cpu: number; memoryGB: number };
  region?: string;
  /** Environment volumes to fork and mount. Not allowed together with `sourceSandboxId`. */
  volumes?: Array<{ volumeInstanceId: string; mountPath: string }>;
  /** Fork this running sandbox: its disk, and a fork of each volume it mounts. */
  sourceSandboxId?: string;
  /** Start from the saved template (a named checkpoint) of this environment: its disk, and a fork of each volume it recorded. */
  template?: string;
  /**
   * With `template` and `volumes`: the template is one saved WITHOUT data (`saveTemplate(…, { includeVolumes: false })`),
   * and the sandbox mounts fresh forks of the environment's volumes named here, exactly as a start from nothing does.
   * Said outright because the two together are otherwise a mistake: a template that carries data cannot be given volumes.
   */
  environmentData?: true;
  /** The sandbox's name: unique among the environment's live sandboxes, fixed at create. */
  name?: string;
  /** Before any teardown that was not sent with `discard`, the platform captures the disk (kept 7 days). */
  captureOnTeardown?: true;
}

const SANDBOX_FIELDS = "id name sourceSandboxId status region domains { prefix port domain } volumes { mountPath volumeInstanceId sourceVolumeInstanceId }";

/** The `sandboxCreate` input for a request. Pure: the contract in docs/ubersandbox-scope.md, unit-tested. */
export function sandboxCreateInput(request: SandboxCreate): Record<string, unknown> {
  if (request.sourceSandboxId && request.volumes?.length) throw new Error("A fork carries its source's volumes; it cannot name volumes of its own.");
  if (request.template !== undefined && !request.template.trim()) throw new Error("A template needs a name.");
  if (request.template && request.volumes?.length && !request.environmentData) throw new Error("A template carries the volumes it was saved with; it cannot name volumes of its own.");
  if (request.template && request.sourceSandboxId) throw new Error("A sandbox starts from a template or as a fork of another sandbox, not both.");
  for (const volume of request.volumes ?? []) {
    if (!/^\/[^/]/.test(volume.mountPath) || volume.mountPath !== volume.mountPath.replace(/\/+$/, "") || /\/\.\.?(\/|$)|\/\//.test(volume.mountPath)) throw new Error(`A volume's mount path must be absolute and normalized, got ${volume.mountPath}.`);
  }
  if ((request.volumes?.length ?? 0) > 8) throw new Error("A sandbox mounts at most 8 volumes.");
  const paths = (request.volumes ?? []).map(volume => volume.mountPath);
  if (paths.some((path, index) => paths.some((other, at) => at !== index && (other === path || other.startsWith(`${path}/`))))) throw new Error("Volume mount paths must be unique and must not contain one another.");
  return {
    environmentId: request.environmentId,
    // PRIVATE because the platform refuses public domains on an ISOLATED sandbox (edge routes are derived from private
    // network routes), not because anything here talks to the environment. It puts the machine on the environment's
    // private network; the guard `rlocal up` installs inside (src/isolation.ts) is what keeps it off the environment's services.
    networkIsolation: "PRIVATE",
    ...(request.idleTimeoutMinutes ? { idleTimeoutMinutes: request.idleTimeoutMinutes } : {}),
    ...(request.domains?.length ? { publicDomains: request.domains.map(({ prefix, port }) => ({ prefix, port })) } : {}),
    ...(request.resources ? { resources: { cpu: request.resources.cpu, memoryGB: request.resources.memoryGB } } : {}),
    // The volumes decide the region: a sandbox runs where its forks are.
    // A template's too: its checkpoint and its volume forks live in the region it was saved in.
    ...(request.region && !request.volumes?.length && !request.sourceSandboxId && !request.template ? { region: request.region } : {}),
    ...(request.template ? { template: { name: request.template.trim() } } : {}),
    ...(request.volumes?.length ? { volumes: request.volumes.map(({ volumeInstanceId, mountPath }) => ({ volumeInstanceId, mountPath })) } : {}),
    ...(request.sourceSandboxId ? { sourceSandboxId: request.sourceSandboxId } : {}),
    ...(request.name ? { name: request.name } : {}),
    ...(request.captureOnTeardown ? { captureOnTeardown: true } : {}),
  };
}

export async function createSandbox(request: SandboxCreate): Promise<SandboxFacts> {
  const { sandboxCreate } = await gql<{ sandboxCreate: SandboxFacts }>(`mutation($input: SandboxCreateInput!) { sandboxCreate(input: $input) { ${SANDBOX_FIELDS} } }`, { input: sandboxCreateInput(request) }, 120_000);
  return sandboxCreate;
}

export async function readSandbox(id: string, environmentId: string): Promise<SandboxFacts | undefined> {
  const { sandbox } = await gql<{ sandbox: SandboxFacts | null }>(`query($id: String!, $e: String!) { sandbox(id: $id, environmentId: $e) { ${SANDBOX_FIELDS} } }`, { id, e: environmentId });
  return sandbox ?? undefined;
}

export async function liveSandboxes(environmentId: string): Promise<SandboxFacts[]> {
  const { sandboxes } = await gql<{ sandboxes: { edges: Array<{ node: SandboxFacts }> } }>(`query($e: String!) { sandboxes(environmentId: $e, active: true) { edges { node { ${SANDBOX_FIELDS} } } } }`, { e: environmentId });
  return sandboxes.edges.map(edge => edge.node);
}

/** The platform's answer while another fork or checkpoint of the same sandbox holds its lock: nothing was made, so the request may be sent again. */
export const FORK_BUSY = /Another fork or checkpoint of this sandbox is in progress|try again/i;

/**
 * What is live in an environment (each sandbox with what it was forked from), and how many the plan lets run there
 * at once (`undefined` when the platform does not say). The plan's count is of every live sandbox in the environment,
 * whoever made it.
 */
export async function sandboxRoom(environmentId: string, projectId?: string): Promise<{ live: Array<{ id: string; status: string; sourceSandboxId: string | null }>; limit?: number }> {
  const { sandboxes } = await gql<{ sandboxes: { edges: Array<{ node: { id: string; status: string; sourceSandboxId: string | null } }> } }>(`query($e: String!) { sandboxes(environmentId: $e, active: true, first: 200) { edges { node { id status sourceSandboxId } } } }`, { e: environmentId });
  let limit: number | undefined;
  if (projectId) {
    try {
      const { project } = await gql<{ project: { subscriptionPlanLimit?: { sandboxes?: { maxRunningPerEnvironment?: number } } } }>(`query($p: String!) { project(id: $p) { subscriptionPlanLimit } }`, { p: projectId });
      const value = project.subscriptionPlanLimit?.sandboxes?.maxRunningPerEnvironment;
      if (typeof value === "number" && Number.isFinite(value)) limit = value;
    } catch {
      // The plan's limit is a courtesy; the platform enforces it either way.
    }
  }
  return { live: sandboxes.edges.map(edge => edge.node), ...(limit === undefined ? {} : { limit }) };
}

/** Asks for the sandbox to be destroyed. Its volume forks are deleted with it. Already gone counts as done. */
export async function destroySandbox(id: string, environmentId: string, options: { discard?: boolean } = {}): Promise<void> {
  try {
    // `discard` says no capture is needed. Sent in two cases (src/sandbox.ts): once the sandbox's work is verified to be in
    // the user's repository; and, with no export, for a copy that was refused before anything was started on it (a start
    // from a template or capture whose disk is not whole, a fork whose disk is not vouched), which holds nothing its
    // source does not.
    await gql(`mutation($id: String!, $e: String!) { sandboxDestroy(id: $id, environmentId: $e${options.discard ? ", discard: true" : ""}) { id } }`, { id, e: environmentId });
  } catch (error) {
    if (!/not found|already|destroyed/i.test(String(error))) throw error;
  }
}

// ---- templates: a sandbox saved by name, with its data ------------------------
//
// The platform calls it a checkpoint: the sandbox's disk and a copy-on-write
// fork of every volume it mounts, kept under a name in the environment. A
// sandbox created from it gets its own fork of each of those volumes.

export interface TemplateFacts {
  /** The name it was saved under: its identity in the environment. */
  name: string;
  createdAt: string;
  /** Where the volumes saved with it are mounted in a sandbox started from it. */
  volumeMountPaths: string[];
}

const TEMPLATE_FIELDS = "key createdAt volumeMountPaths";
const templateOf = (row: { key: string; createdAt: string; volumeMountPaths: string[] }): TemplateFacts => ({ name: row.key, createdAt: row.createdAt, volumeMountPaths: row.volumeMountPaths ?? [] });

/** A name the platform accepts and a person can type: letters, digits, dots, dashes, underscores; not a 64-digit hash (the platform keeps those for built templates). */
export function templateName(raw: string): string {
  const name = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) throw new Error(`"${raw}" cannot name a template: use letters, digits, dots, dashes and underscores (at most 63, starting with a letter or digit), for example pinned-posts.`);
  if (/^[0-9a-f]{64}$/.test(name)) throw new Error("A template's name cannot be a 64-character hex string.");
  return name;
}

/** The platform's answer when it does not know `includeVolumes` yet: nothing was saved. */
export const NO_DATALESS_SAVE = /includeVolumes/;

/**
 * Saves a running sandbox under a name. Synchronous on the platform: the disk first, then one fork per volume.
 * Saving under a name that exists replaces it. With `includeVolumes: false` the disk alone is saved: the template
 * holds no data, and a sandbox started from it is given volumes like one started from nothing. A platform that does
 * not know the argument refuses the request (`NO_DATALESS_SAVE`) and saves nothing.
 */
export async function saveTemplate(environmentId: string, sandboxId: string, name: string, options: { includeVolumes?: boolean } = {}): Promise<TemplateFacts> {
  const dataless = options.includeVolumes === false;
  const { sandboxCheckpointCreate } = await gql<{ sandboxCheckpointCreate: { key: string; createdAt: string; volumeMountPaths: string[] } }>(
    `mutation($e: String!, $s: String!, $n: String!) { sandboxCheckpointCreate(environmentId: $e, sandboxId: $s, name: $n${dataless ? ", includeVolumes: false" : ""}) { ${TEMPLATE_FIELDS} } }`,
    { e: environmentId, s: sandboxId, n: templateName(name) },
    300_000,
  );
  const saved = templateOf(sandboxCheckpointCreate);
  // The one thing a data-less save must never do quietly.
  if (dataless && saved.volumeMountPaths.length) throw new Error(`The platform saved template ${saved.name} WITH ${saved.volumeMountPaths.length} volume(s) although it was asked not to.`);
  return saved;
}

/**
 * The name a save is taken under until this side has checked it (decision save-vouched): the platform's capture is
 * taken first and checked after, so a save is under its own name only once the check has passed. Whoever dies in
 * between leaves a save nobody can start by the name that was asked for.
 */
export const UNCHECKED = "unchecked.";
export const isUnchecked = (key: string): boolean => key.startsWith(UNCHECKED);
/** `unchecked.<sandbox id8>.<when, base 36>`: names the sandbox it is of, never the name asked for (which may be 63 long). */
export const uncheckedName = (sandboxId: string, now = Date.now()): string => `${UNCHECKED}${sandboxId.slice(0, 8)}.${now.toString(36)}`;
/**
 * Which unchecked saves are left over and may be deleted. Pure: the rule, unit-tested. One of the sandbox now being
 * saved (its earlier save died: a sandbox is saved by one at a time, under its seal or its hold), and any older than an
 * hour (the platform's own bound on a save is minutes). Never a young one of another sandbox: that is someone's save in flight.
 */
export function leftoverUnchecked(listed: Array<{ key: string; createdAt: string }>, sandboxId: string | undefined, now = Date.now()): string[] {
  return listed.filter(row => isUnchecked(row.key) && ((sandboxId !== undefined && row.key.startsWith(`${UNCHECKED}${sandboxId.slice(0, 8)}.`)) || now - Date.parse(row.createdAt) > 3_600_000)).map(row => row.key);
}

/** Gives a save its name. Refused by the platform when the name is taken. */
export async function renameTemplate(environmentId: string, from: string, to: string): Promise<TemplateFacts> {
  const { sandboxCheckpointRename } = await gql<{ sandboxCheckpointRename: { key: string; createdAt: string; volumeMountPaths: string[] } }>(
    `mutation($e: String!, $id: ID!, $n: String!) { sandboxCheckpointRename(environmentId: $e, id: $id, name: $n) { ${TEMPLATE_FIELDS} } }`,
    { e: environmentId, id: from, n: templateName(to) },
    120_000,
  );
  return templateOf(sandboxCheckpointRename);
}

/** Whether a save stands under exactly this name now, by the platform's own list of the environment's checkpoints (every key: nothing is filtered). */
export async function templateExists(environmentId: string, name: string): Promise<boolean> {
  const { sandboxCheckpoints } = await gql<{ sandboxCheckpoints: Array<{ key: string }> }>(`query($e: String!) { sandboxCheckpoints(environmentId: $e) { key } }`, { e: environmentId });
  return sandboxCheckpoints.some(row => row.key === name);
}

/** The unchecked saves of an environment (never listed as templates or captures). */
export async function listUnchecked(environmentId: string): Promise<Array<{ key: string; createdAt: string }>> {
  const { sandboxCheckpoints } = await gql<{ sandboxCheckpoints: Array<{ key: string; createdAt: string }> }>(`query($e: String!) { sandboxCheckpoints(environmentId: $e) { key createdAt } }`, { e: environmentId });
  return sandboxCheckpoints.filter(row => isUnchecked(row.key));
}

export async function listTemplates(environmentId: string): Promise<TemplateFacts[]> {
  const { sandboxCheckpoints } = await gql<{ sandboxCheckpoints: Array<{ key: string; createdAt: string; volumeMountPaths: string[] }> }>(`query($e: String!) { sandboxCheckpoints(environmentId: $e) { ${TEMPLATE_FIELDS} } }`, { e: environmentId });
  // Built templates (a recipe's content hash) are not something a person saved.
  // Nor is a save that was taken and never checked something to start from.
  return sandboxCheckpoints.filter(row => !/^[0-9a-f]{64}$/.test(row.key) && !isUnchecked(row.key)).map(templateOf);
}

/** A disk the platform holds that a sandbox can be booted from again: a teardown capture or a save, with the sandbox it came from. */
export interface CaptureFacts {
  /** The checkpoint's key: `teardown.<sandbox id>` for a capture, the name it was saved under for a save. */
  key: string;
  createdAt: string;
  expiresAt?: string | null;
  sourceSandboxId?: string | null;
  sourceSandboxName?: string | null;
  /** How the sandbox's own pre-teardown step ended: `ok`, `failed`, `timed_out`, `absent`. Only on a capture. */
  teardownPrepare?: string | null;
  volumeMountPaths: string[];
}

/** Every capture and save of an environment, newest first. One query; no sandbox is booted or reached. */
export async function listCaptures(environmentId: string): Promise<CaptureFacts[]> {
  const { sandboxCheckpoints } = await gql<{ sandboxCheckpoints: CaptureFacts[] }>(`query($e: String!) { sandboxCheckpoints(environmentId: $e) { key createdAt expiresAt sourceSandboxId sourceSandboxName teardownPrepare volumeMountPaths } }`, { e: environmentId });
  return sandboxCheckpoints.filter(row => !/^[0-9a-f]{64}$/.test(row.key) && !isUnchecked(row.key)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Deletes a template and the volume forks it holds. Sandboxes already started from it keep their own forks. Already gone counts as done. */
export async function deleteTemplate(environmentId: string, name: string): Promise<boolean> {
  try {
    const { sandboxCheckpointDelete } = await gql<{ sandboxCheckpointDelete: boolean }>(`mutation($e: String!, $id: ID!) { sandboxCheckpointDelete(environmentId: $e, id: $id) }`, { e: environmentId, id: name }, 120_000);
    return sandboxCheckpointDelete;
  } catch (error) {
    if (/not found/i.test(String(error))) return false;
    throw error;
  }
}

export interface EnvironmentVolume {
  /** The volume instance: what `sandboxCreate.volumes` takes. */
  id: string;
  /** `rbsv_…` when it lives on the backend a sandbox can fork from. */
  externalId: string;
  mountPath: string;
  serviceId: string | null;
  serviceName: string | null;
  volumeName: string;
  forkable: boolean;
}

/** The volumes of an environment, each with the service that mounts it. */
export async function environmentVolumes(environmentId: string): Promise<EnvironmentVolume[]> {
  const { environment } = await gql<{
    environment: {
      volumeInstances: { edges: Array<{ node: { id: string; externalId: string | null; mountPath: string; state: string | null; serviceId: string | null; volume: { name: string } } }> };
      serviceInstances: { edges: Array<{ node: { serviceId: string; serviceName: string } }> };
    };
  }>(
    `query($id: String!) { environment(id: $id) { volumeInstances { edges { node { id externalId mountPath state serviceId volume { name } } } } serviceInstances { edges { node { serviceId serviceName } } } } }`,
    { id: environmentId },
  );
  const names = new Map(environment.serviceInstances.edges.map(edge => [edge.node.serviceId, edge.node.serviceName]));
  return environment.volumeInstances.edges.map(({ node }) => ({
    id: node.id,
    externalId: node.externalId ?? "",
    mountPath: node.mountPath,
    serviceId: node.serviceId,
    serviceName: node.serviceId ? (names.get(node.serviceId) ?? null) : null,
    volumeName: node.volume.name,
    forkable: (node.externalId ?? "").startsWith("rbsv_"),
  }));
}

/**
 * The variables a service runs with in its environment. Forked data brings
 * its own credentials (a Postgres volume keeps the password it was
 * initialised with), so whoever runs on the fork needs these. The values are
 * secrets: callers hand them on over stdin and never print them.
 */
export async function serviceVariables(projectId: string, environmentId: string, serviceId: string): Promise<Record<string, string>> {
  const { variables } = await gql<{ variables: Record<string, string> }>(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, { p: projectId, e: environmentId, s: serviceId });
  return variables ?? {};
}

/** The project an environment belongs to: needed to read a service's variables. */
export async function projectOfEnvironment(environmentId: string): Promise<string> {
  const { environment } = await gql<{ environment: { projectId: string } }>(`query($id: String!) { environment(id: $id) { projectId } }`, { id: environmentId });
  return environment.projectId;
}

/**
 * Makes this process trust what the machine trusts. raildev's gateway (`ssh.railway-develop.com`) presents a
 * certificate signed by raildev's local CA, which `raildev tls setup` puts in the system's trust store; Node verifies
 * against its bundled roots only and refuses it ("unable to verify the first certificate"), which the SDK reports as
 * "tcp-proxy exec WebSocket connection failed". Verification stays on: the system's roots are added to Node's, once.
 * A Node too old to do that in process (before 22.19) is started with `--use-system-ca` or `NODE_EXTRA_CA_CERTS`.
 */
let trusted = false;
export function trustSystemCertificates(): void {
  if (trusted) return;
  trusted = true;
  const { getCACertificates, setDefaultCACertificates } = tls as typeof tls & { getCACertificates?: (kind: "default" | "system") => string[]; setDefaultCACertificates?: (certificates: string[]) => void };
  if (typeof getCACertificates !== "function" || typeof setDefaultCACertificates !== "function") return;
  const began = performance.now();
  const now = getCACertificates("default");
  const added = getCACertificates("system").filter(certificate => !now.includes(certificate));
  if (added.length) setDefaultCACertificates([...now, ...added]);
  mark("trust:system", { added: added.length, ms: Math.round(performance.now() - began) });
}

/**
 * What the public SDK needs to reach a raildev sandbox (src/connection.ts): this machine's Backboard, the developer's
 * token, and raildev's exec endpoint (the Files API's is derived from it). Refuses, like every request here, an
 * endpoint that is not raildev.
 */
export async function streamOptions(): Promise<{ token: string; endpoint: string; tcpProxyWsEndpoint: string }> {
  assertRaildev(ENDPOINT);
  trustSystemCertificates();
  return { token: await mintToken(), endpoint: `${new URL(ENDPOINT).origin}/graphql/v2`, tcpProxyWsEndpoint: process.env.RLOCAL_RAILDEV_EXEC_WS ?? "wss://ssh.railway-develop.com:2226/ws/exec" };
}

/** Raw access for the harness's fixture (a project with a database on a forkable volume). Raildev only, like everything here. */
export const raildevGql = gql;

/** The dashboard's panel for one sandbox: previews, terminal and architecture beside the agent. */
export function panelUrl(projectId: string, environmentId: string, sandboxId: string, tab: "preview" | "arch" | "terminal" = "preview"): string {
  const base = (process.env.RLOCAL_RAILDEV_DASHBOARD ?? "https://railway-develop.com").replace(/\/+$/, "");
  return `${base}/project/${projectId}/sandboxes/${sandboxId}/panel?environmentId=${environmentId}&tab=${tab}`;
}
