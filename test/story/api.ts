// The story harness's own client for raildev's sandbox API: the operations in
// docs/ubersandbox-scope.md ("Backboard half: done / client operations"), and
// nothing else. Raildev only. The token is minted once, held in memory and
// never printed or written.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const ENDPOINT = process.env.RLOCAL_RAILDEV_GQL ?? "http://localhost:8082/graphql/internal";
const ROOT = process.env.RLOCAL_RAILDEV_ROOT ?? join(homedir(), "Code", "monorepo");

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

if (!["localhost", "127.0.0.1"].includes(new URL(ENDPOINT).hostname)) throw new Error(`${ENDPOINT} is not raildev's local Backboard; the story harness only ever talks to raildev.`);

let token: Promise<string> | undefined;
function mint(): Promise<string> {
  const given = process.env.RLOCAL_RAILDEV_TOKEN?.trim();
  if (given) return Promise.resolve(given);
  return (token ??= new Promise<string>((resolve, reject) => {
    // Read-only use of the monorepo: `raildev token` prints the token alone on stdout.
    const child = spawn("raildev", ["token", "--expires", "4h"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", error => reject(new Error(`raildev token: ${error.message}`)));
    child.on("close", code => (code === 0 && /^\S+$/.test(stdout.trim()) ? resolve(stdout.trim()) : reject(new Error(`raildev token failed in ${ROOT}: ${stderr.trim().split("\n").slice(-2).join(" | ")}`))));
  }));
}
export const ready = async (): Promise<void> => void (await mint());

export class GraphQLError extends Error {}

/**
 * One GraphQL request. `retry` says whether a request that got no answer may be sent again:
 * true for reads and for idempotent mutations, false for a create (whose outcome is then unknown).
 * An answer with `errors` is never retried here.
 */
export async function gql<T>(query: string, variables: Record<string, unknown>, options: { retry: boolean; timeoutMs?: number } = { retry: true }): Promise<T> {
  const bearer = await mint();
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
      });
      const body = (await response.json()) as { data?: T; errors?: Array<{ message?: string }> };
      if (body.errors?.length || !body.data) throw new GraphQLError(body.errors?.map(error => error.message).join("; ") ?? `HTTP ${response.status}, no data`);
      return body.data;
    } catch (error) {
      if (error instanceof GraphQLError || !options.retry || attempt >= 10) throw error;
      await sleep(4000);
    }
  }
}

export interface Sandbox {
  id: string;
  status: string;
  region: string | null;
  volumes: Array<{ mountPath: string; volumeInstanceId: string; sourceVolumeInstanceId: string }>;
  domains: Array<{ prefix: string; port: number; domain: string }>;
}
const FIELDS = "id status region volumes { mountPath volumeInstanceId sourceVolumeInstanceId } domains { prefix port domain }";

// ---- what this run created, on disk before anything else is done with it ----

const LEDGER = join(import.meta.dirname, "..", ".tmp", "story", "sandboxes.json");
interface Owned {
  id: string;
  environmentId: string;
  role: string;
  createdAt: string;
  destroyedAt?: string;
}
export function owned(): Owned[] {
  return existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, "utf8")) as Owned[]) : [];
}
function record(change: (all: Owned[]) => Owned[]): void {
  mkdirSync(dirname(LEDGER), { recursive: true });
  writeFileSync(LEDGER, `${JSON.stringify(change(owned()), null, 2)}\n`);
}

/** Records sandboxes this run's own T3 thread created through the MCP server (read from the run's project record), so they can be destroyed by id like the rest. */
export function adopt(ids: string[], environmentId: string, role: string): void {
  record(all => [...all, ...ids.filter(id => !all.some(entry => entry.id === id)).map(id => ({ id, environmentId, role, createdAt: new Date().toISOString() }))]);
}

export interface CreateInput {
  environmentId: string;
  role: string;
  resources?: { cpu: number; memoryGB: number };
  volumes?: Array<{ volumeInstanceId: string; mountPath: string }>;
  sourceSandboxId?: string;
  /** Public HTTPS domains: one per port a person should be able to open. */
  domains?: Array<{ prefix: string; port: number }>;
}

const TRANSIENT = /Failed to create sandbox|try again|UNAVAILABLE|ECONNREFUSED|No connection established/i;

/**
 * `sandboxCreate`. A request that got no answer is never sent again (its outcome is unknown). One that the
 * server answered with an explicit, transient failure ("Failed to create sandbox. Please try again.": seen when
 * the orchestrator restarts under it) made no sandbox, so it is sent again, at most twice, 20 s apart.
 * Returns the sandbox as created (status CREATING), how long the successful request took, and how many attempts it needed.
 */
export async function createSandbox(input: CreateInput): Promise<{ sandbox: Sandbox; requestMs: number; attempts: number }> {
  for (let attempt = 1; ; attempt++) {
    const started = performance.now();
    try {
      const { sandboxCreate } = await gql<{ sandboxCreate: Sandbox }>(
        `mutation($input: SandboxCreateInput!) { sandboxCreate(input: $input) { ${FIELDS} } }`,
        {
          input: {
            environmentId: input.environmentId,
            networkIsolation: "PRIVATE",
            idleTimeoutMinutes: 45,
            ...(input.resources ? { resources: input.resources } : {}),
            ...(input.volumes ? { volumes: input.volumes } : {}),
            ...(input.sourceSandboxId ? { sourceSandboxId: input.sourceSandboxId } : {}),
            ...(input.domains?.length ? { publicDomains: input.domains } : {}),
          },
        },
        { retry: false, timeoutMs: 180_000 },
      );
      const requestMs = Math.round(performance.now() - started);
      record(all => [...all, { id: sandboxCreate.id, environmentId: input.environmentId, role: input.role, createdAt: new Date().toISOString() }]);
      return { sandbox: sandboxCreate, requestMs, attempts: attempt };
    } catch (error) {
      if (!(error instanceof GraphQLError) || !TRANSIENT.test(error.message) || attempt >= 3) throw error;
      process.stdout.write(`      (sandboxCreate for ${input.role} was refused: ${error.message}; trying again in 20 s, attempt ${attempt + 1} of 3)\n`);
      await sleep(20_000);
    }
  }
}

export async function readSandbox(id: string, environmentId: string): Promise<Sandbox | null> {
  return (await gql<{ sandbox: Sandbox | null }>(`query($id: String!, $e: String!) { sandbox(id: $id, environmentId: $e) { ${FIELDS} } }`, { id, e: environmentId })).sandbox;
}

export async function waitRunning(id: string, environmentId: string, timeoutMs = 240_000, domains = 0): Promise<{ sandbox: Sandbox; waitedMs: number }> {
  const started = performance.now();
  for (;;) {
    const sandbox = await readSandbox(id, environmentId);
    if (sandbox?.status === "RUNNING" && sandbox.domains.length >= domains) return { sandbox, waitedMs: Math.round(performance.now() - started) };
    if (sandbox && /FAILED|DESTROY|ERROR/.test(sandbox.status)) throw new Error(`sandbox ${id} is ${sandbox.status}`);
    if (performance.now() - started > timeoutMs) throw new Error(`sandbox ${id} is ${sandbox?.status ?? "missing"} after ${timeoutMs / 1000}s`);
    await sleep(1500);
  }
}

export interface Exec {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

/** `sandboxExec`. Retried only when the request got no answer and `idempotent` says running it twice is harmless. */
export async function exec(id: string, environmentId: string, command: string, options: { timeoutSec?: number; idempotent?: boolean } = {}): Promise<Exec> {
  const started = performance.now();
  const timeoutSec = options.timeoutSec ?? 120;
  const { sandboxExec } = await gql<{ sandboxExec: { exitCode: number; stdout: string; stderr: string; timedOut: boolean } }>(
    `mutation($id: String!, $e: String!, $c: String!, $t: Int!) { sandboxExec(id: $id, environmentId: $e, command: $c, timeoutSec: $t) { exitCode stdout stderr timedOut truncated } }`,
    { id, e: environmentId, c: command, t: timeoutSec },
    { retry: options.idempotent ?? false, timeoutMs: (timeoutSec + 30) * 1000 },
  );
  return { ...sandboxExec, ms: Math.round(performance.now() - started) };
}

/**
 * Destroys one sandbox this run created (never any other), and waits until it is no longer live. Already gone counts as done.
 * The request is idempotent and is sent again every 30 s until the sandbox is gone: a destroy that arrives while the
 * orchestrator is restarting is given up on by the platform after a few seconds and the sandbox stays RUNNING (seen 12-04).
 */
export async function destroySandbox(id: string, environmentId: string, waitMs = 420_000): Promise<{ gone: boolean; forksLeft: number; requests: number }> {
  if (!owned().some(entry => entry.id === id)) throw new Error(`sandbox ${id} was not created by the story harness; refusing to destroy it`);
  const deadline = Date.now() + waitMs;
  let last: Sandbox | null = null;
  let requests = 0;
  for (;;) {
    try {
      await gql(`mutation($id: String!, $e: String!) { sandboxDestroy(id: $id, environmentId: $e) { id status } }`, { id, e: environmentId });
      requests += 1;
    } catch (error) {
      if (!/not found|already|destroyed/i.test(String(error))) throw error;
    }
    const resendAt = Date.now() + 30_000;
    for (;;) {
      last = await readSandbox(id, environmentId).catch(error => (/not found/i.test(String(error)) ? null : Promise.reject(error)));
      const gone = !last || (/DESTROYED|DELETED/.test(last.status) && last.volumes.length === 0);
      if (gone) {
        record(all => all.map(entry => (entry.id === id ? { ...entry, destroyedAt: new Date().toISOString() } : entry)));
        return { gone: true, forksLeft: 0, requests };
      }
      if (Date.now() > deadline) return { gone: false, forksLeft: last?.volumes.length ?? 0, requests };
      if (Date.now() > resendAt && last?.status === "RUNNING") break;
      await sleep(2500);
    }
  }
}

export async function liveSandboxIds(environmentId: string): Promise<string[]> {
  const { sandboxes } = await gql<{ sandboxes: { edges: Array<{ node: { id: string } }> } }>(`query($e: String!) { sandboxes(environmentId: $e, active: true) { edges { node { id } } } }`, { e: environmentId });
  return sandboxes.edges.map(edge => edge.node.id);
}

export async function variables(projectId: string, environmentId: string, serviceId: string): Promise<Record<string, string>> {
  return (await gql<{ variables: Record<string, string> }>(`query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s) }`, { p: projectId, e: environmentId, s: serviceId })).variables ?? {};
}

export async function environmentVolumes(environmentId: string): Promise<Array<{ id: string; externalId: string; mountPath: string; state: string; serviceId: string | null; volume: { id: string; name: string } }>> {
  const { environment } = await gql<{ environment: { volumeInstances: { edges: Array<{ node: { id: string; externalId: string; mountPath: string; state: string; serviceId: string | null; volume: { id: string; name: string } } }> } } }>(
    `query($id: String!) { environment(id: $id) { volumeInstances { edges { node { id externalId mountPath state serviceId volume { id name } } } } } }`,
    { id: environmentId },
  );
  return environment.volumeInstances.edges.map(edge => edge.node);
}
