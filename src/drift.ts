import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { clientFor, differences, fetchEnvironment, readSnapshot, toProject } from "./environment.ts";
import type { ApiTarget, EnvironmentFacts } from "./environment.ts";

// "Production moved."
//
// A sandbox or slice started `--from-environment` is a copy of the environment
// as it was when it was read. When something ships to that environment
// afterwards (a merge: new deployments, a changed variable, a new service), the
// copy is behind. This file states that as a fact: the snapshot the copy
// started from, compared with the environment now.
//
//   drift(snapshot, live)   pure
//   readDrift(...)          reads the kept snapshot and the live environment
//
// Nothing here prints or returns a variable's value: config differences come
// from `differences`, which compares secrets by presence only.

export interface DriftChange {
  /** Service (or other resource) name. */
  resource: string;
  /** "variable NAME", "start command", "function", "replicas", ... as `differences` names them. */
  field: string;
  /** As the snapshot had it; absent when it did not exist then. */
  was?: string;
  /** As the environment has it now; absent when it no longer exists. */
  now?: string;
}

export interface DriftDeployment {
  service: string;
  /** The deployment that was running when the snapshot was read. */
  was?: string;
  /** The deployment running now. */
  now?: string;
}

export interface Drift {
  /** True when the environment changed after the snapshot was read. */
  behind: boolean;
  project: { id: string; name: string };
  environment: { id: string; name: string };
  /** When the copy's snapshot was read, and when the environment was read for this comparison. */
  snapshotAt: string;
  liveAt: string;
  /** Config that differs: variables (by name), commands, services added or removed, replicas, ... */
  config: DriftChange[];
  /** Services whose running deployment is not the one the snapshot saw. */
  deployments: DriftDeployment[];
  /** One line per fact, for a person. */
  summary: string[];
}

const fingerprint = (text: string | null | undefined) => (text ? `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 12)}` : undefined);

/** What changed in the environment since `snapshot` was read. Pure. */
export function drift(snapshot: EnvironmentFacts, live: EnvironmentFacts): Drift {
  const then = toProject(snapshot).project;
  const now = toProject(live).project;
  const command = (project: typeof then, name: string, field: string) => {
    const deploy = project.resources.find(resource => resource.name === name && (resource.type === "service" || resource.type === "database"))?.deploy;
    return field === "start command" ? deploy?.startCommand : (deploy?.preDeployCommand ?? []).join(" && ");
  };
  // `differences(file, environment)`: the snapshot stands where the file does.
  const config: DriftChange[] = differences(then, now).map(difference => {
    let [was, is] = [difference.file, difference.environment];
    // Long commands are shortened for print; two that differ past the cut are told apart by a fingerprint.
    if (was !== undefined && was === is && (difference.field === "start command" || difference.field === "pre-deploy")) {
      was = fingerprint(command(then, difference.resource, difference.field));
      is = fingerprint(command(now, difference.resource, difference.field));
    }
    return { resource: difference.resource, field: difference.field, ...(was !== undefined ? { was } : {}), ...(is !== undefined ? { now: is } : {}) };
  });

  const deployments: DriftDeployment[] = [];
  const before = new Map(snapshot.services.map(service => [service.name, service.deployed?.id]));
  const after = new Map(live.services.map(service => [service.name, service.deployed?.id]));
  for (const service of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const [was, is] = [before.get(service), after.get(service)];
    if (was !== is) deployments.push({ service, ...(was ? { was } : {}), ...(is ? { now: is } : {}) });
  }

  const summary = [
    ...config.map(change =>
      change.was === undefined ? `${change.resource}: ${change.field} is new` : change.now === undefined ? `${change.resource}: ${change.field} is gone` : `${change.resource}: ${change.field} changed`,
    ),
    ...deployments.map(deployment => (deployment.was && deployment.now ? `${deployment.service}: a newer deployment is running (${deployment.now.slice(0, 8)}, was ${deployment.was.slice(0, 8)})` : deployment.now ? `${deployment.service}: deployed since (${deployment.now.slice(0, 8)})` : `${deployment.service}: no longer deployed`)),
  ];
  return {
    behind: config.length > 0 || deployments.length > 0,
    project: live.project,
    environment: live.environment,
    snapshotAt: snapshot.fetchedAt,
    liveAt: live.fetchedAt,
    config,
    deployments,
    summary,
  };
}

/**
 * Compares a kept snapshot with its environment as it is now. `snapshot` is a
 * snapshot file, or a project directory whose state holds one
 * (`.railway/local/environment.json`, written by `--from-environment`).
 */
export async function readDrift(snapshot: string, target: ApiTarget, cwd = process.cwd()): Promise<Drift> {
  let file = isAbsolute(snapshot) ? snapshot : resolve(cwd, snapshot);
  if (!/\.json$/.test(file)) file = join(file, ".railway", "local", "environment.json");
  if (!existsSync(file)) throw new Error(`No environment snapshot at ${file}. A project started with --from-environment keeps one in .railway/local/environment.json.`);
  const then = readSnapshot(file);
  const client = await clientFor(target);
  const live = await fetchEnvironment({ project: then.project.id, environment: then.environment.id }, client.gql, client.endpoint);
  return drift(then, live);
}
