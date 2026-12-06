// What the SHIP COPY is right now, as one JSON object on stdout. Read-only: SQL selects, one GraphQL read, four HTTP
// GETs, two git reads. No variable VALUE is read into the output (names only).
//
// Its own process on purpose: the ship fixture's helpers set module-wide state (useShipFixture), and a door-B story
// uses the other fixture's helpers in the same process.
//
//   node --experimental-strip-types test/probe/s4-state.ts
import { spawnSync } from "node:child_process";
import { clientFor, fetchEnvironment } from "../../src/environment.ts";
import * as app from "../fixtures/raildev-launchpad-app.ts";
import { FLAG, REMOTE, useShipFixture } from "../fixtures/raildev-ship.ts";
import { readData } from "../harness/merge-trigger.ts";

/** The only project this story may deploy into and reset (docs/decisions.md, s4-ship-copy-2). */
export const SHIP_COPY_PROJECT = "dc52f5c7-2cc5-4916-aa60-9e5494b15675";

export interface ShipState {
  at: string;
  projectId: string;
  environmentId: string;
  migration: { version: number; name: string | null; count: number };
  counts: Record<string, number>;
  checksums: Record<string, string>;
  handlesHeldTwice: number;
  uniqueIndexes: string[];
  /** Rows of handle_renames; null when the table does not exist. */
  renames: number | null;
  services: string[];
  deployments: Record<string, string | null>;
  /** The services whose config names the flag. */
  flagOn: string[];
  handleAudit: boolean;
  /** What the running api says of itself. */
  status: { http: number; migration?: unknown; features?: unknown; renamed_accounts?: unknown };
  health: { api: number; web: number };
  repository: { main: string | null; mainTree: string | null };
}

if (import.meta.main && !process.env.NODE_TEST_CONTEXT) {
  useShipFixture();
  const target = app.readFacts();
  if (!target?.postgres) throw new Error("no seeded ship environment recorded");
  if (target.projectId !== SHIP_COPY_PROJECT) throw new Error(`the recorded ship environment is project ${target.projectId}, not the ship copy; refusing`);
  const data = await readData(target);
  const client = await clientFor("raildev");
  const facts = await fetchEnvironment({ project: target.projectId, environment: target.environmentId }, client.gql, client.endpoint);
  const api = `https://${target.services!.api!.publicDomain}`;
  const web = `https://${target.services!.web!.publicDomain}`;
  const got = app.httpGet(`${api}/api/status`);
  let body: any;
  try {
    body = JSON.parse(got.body);
  } catch {
    body = undefined;
  }
  const rev = (name: string) => {
    const ran = spawnSync("git", ["-C", REMOTE, "rev-parse", "--verify", "-q", name], { encoding: "utf8" });
    return ran.status === 0 ? ran.stdout.trim() : null;
  };
  const state: ShipState = {
    at: new Date().toISOString(),
    projectId: target.projectId,
    environmentId: target.environmentId,
    migration: data.migration,
    counts: { users: data.users.count, posts: data.posts.count, follows: data.follows.count, likes: data.likes.count },
    checksums: { users: data.users.md5Rows, posts: data.posts.md5Rows, follows: data.follows.md5Rows, likes: data.likes.md5Rows },
    handlesHeldTwice: data.handlesHeldTwice,
    uniqueIndexes: data.uniqueIndexes,
    renames: data.renames ? data.renames.length : null,
    services: facts.services.map(service => service.name).sort(),
    deployments: Object.fromEntries(facts.services.map(service => [service.name, (service.latest ?? service.deployed)?.id ?? null])),
    flagOn: facts.services.filter(service => Object.keys(service.config.variables ?? {}).includes(FLAG)).map(service => service.name).sort(),
    handleAudit: facts.services.some(service => service.name === "handle-audit"),
    status: { http: got.status, migration: body?.database?.migration, features: body?.features, ...(body && "renamed_accounts" in body ? { renamed_accounts: body.renamed_accounts } : {}) },
    health: { api: app.httpGet(`${api}/health`).status, web: app.httpGet(`${web}/health`).status },
    repository: { main: rev("refs/heads/main"), mainTree: rev("refs/heads/main^{tree}") },
  };
  console.log(JSON.stringify(state));
}
