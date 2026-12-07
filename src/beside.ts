// Verification runs beside the dev servers (decision checks-run-beside-the-dev-servers). The dev servers are what an
// edit reaches and are never taken down for a check; what a check, and through it a ship, judges is the PRODUCTION
// image of the same generation, started as production starts it in a second Compose project `<slug>-v` on a network
// of its own, with the dev project's stores joined to that network under their private names. The pure rendering
// is src/compose.ts `renderBeside`; this file starts, stops and describes the set; the daemon (src/cli.ts,
// src/workspace-server.ts) decides when.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BESIDE_DIR, appliedModes, besideProject, predeployHolds } from "./compose.ts";
import type { BesideRendered } from "./compose.ts";
import { Compose, containerLogs, containersAsync, docker, ownCheckPasses } from "./docker.ts";
import type { Container, DockerRun } from "./docker.ts";
import { ROUTER_KEY } from "./plan.ts";
import type { LocalPlan } from "./plan.ts";

/**
 * What an apply runs each service as. Said (`RLOCAL_MODE=dev|production`) it is that. The start after a seal comes
 * back as it was last applied. Anything else on the workspace path is dev mode: an edit, a first up, and a copy of
 * another machine (a fork starts on its dev servers, so its first edit is an edit and not a switch of modes; what
 * is verified runs beside them). Off the workspace path there is no daemon to reach a dev server with, and every
 * service runs its image. Pure.
 */
export function applyMode(env: { RLOCAL_MODE?: string; RLOCAL_SAME_DATA?: string }, workspacePath: boolean, applied: Record<string, unknown> | undefined): "dev" | "production" {
  const asked = env.RLOCAL_MODE;
  if (asked === "dev" || asked === "production") return asked;
  if (!workspacePath) return "production";
  if (env.RLOCAL_SAME_DATA) {
    const modes = Object.values(appliedModes(applied));
    return modes.length && !modes.includes("dev") ? "production" : "dev";
  }
  return "dev";
}

// ---- starting, stopping and describing the production set ----


/** What the set is asked of Docker with: given by the daemon (src/cli.ts), or by a test. */
export interface BesideDeps {
  /** One `docker` command. */
  run: DockerRun;
  /** One `docker compose` command on the production set's own project and file. */
  compose(args: string[]): Promise<{ status: number; output: string }>;
  /** Every container of a Compose project, by its label. */
  rows(project: string): Promise<Container[]>;
  /** A file of the set's own directory (`<state>/beside`), written whole; and read back (undefined: not there). */
  write(path: string, text: string): void;
  read(path: string): string | undefined;
  /** Whether a container's own health command passes now. */
  ownCheck(name: string): Promise<boolean>;
  lastLines(name: string): Promise<string[]>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface BesideUp {
  ok: boolean;
  ms: number;
  /** A newer edit arrived while it was being started: it was taken down, and nothing is known of it. */
  superseded?: boolean;
  /** On failure: which service, and the end of what was printed. */
  service?: string;
  lines?: string[];
  /** A failure of one kind: everything was started and this service did not come up healthy in time. The set is up as it is, and can be probed. */
  notHealthy?: string;
  project: string;
  network: string;
  /** Every container of the set, by id, as Docker lists them. */
  containers: string[];
  /** The dev project's stores the set uses, by service name: the container that is shared. */
  stores: Record<string, { id: string; container: string }>;
  /** The loopback port each of the router's listen ports is published on. */
  ports: Record<number, number>;
  /** Per service with a pre-deploy command: that it ran (and when), or why it was held. */
  preDeploy: Record<string, string>;
  /** Services that only consume, running for the length of the check: by name, with when each started. */
  consumers: Record<string, { key: string; startedAt: number }>;
  /** Jobs on a schedule: created from the production image, never run here. */
  cron: string[];
  /** Services that got a fresh volume of the set's own. */
  freshVolumes: Record<string, string[]>;
  /** What each step took. */
  steps: Array<{ step: string; ms: number }>;
}

const PREDEPLOY_FILE = "predeploy.json";
interface PredeployRecord {
  /** The step and its service as they were rendered when the step last ended with 0, by Compose key. */
  ran: Record<string, { image?: string; entrypoint?: string[] }>;
  at: Record<string, string>;
}

function predeployRecord(deps: Pick<BesideDeps, "read">): PredeployRecord {
  try {
    const parsed = JSON.parse(deps.read(PREDEPLOY_FILE) ?? "") as PredeployRecord;
    return { ran: parsed.ran ?? {}, at: parsed.at ?? {} };
  } catch {
    return { ran: {}, at: {} };
  }
}

const last = (text: string, count: number): string[] => text.trim().split("\n").map(line => line.trimEnd()).filter(Boolean).slice(-count);

/**
 * Takes the production set down, whatever is left of it: its containers removed without a wait (nothing of theirs
 * is kept: a volume of the set is fresh each time), the shared stores taken off its network (a network with a
 * container on it is not removed, measured), then the network and the set's volumes. Everything is found by the
 * set's own project label and its network's name, never by a file: a set left by another daemon, or by a disk this
 * one is a copy of, goes the same way. Nothing of the dev project is stopped or changed but that one attachment.
 */
export async function besideDown(slug: string, deps: Pick<BesideDeps, "run" | "now">): Promise<{ ok: boolean; removed: number; ms: number; detail?: string }> {
  const began = deps.now();
  const project = besideProject(slug);
  const network = `${project}_default`;
  const label = `label=com.docker.compose.project=${project}`;
  const listed = await deps.run(["ps", "-aq", "--filter", label]);
  if (listed.status !== 0) return { ok: false, removed: 0, ms: deps.now() - began, detail: last(listed.stderr, 1)[0] ?? "Docker did not answer" };
  const ids = listed.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  let detail: string | undefined;
  if (ids.length) {
    const removed = await deps.run(["rm", "--force", "--volumes", ...ids]);
    if (removed.status !== 0) detail = last(removed.stderr, 1)[0];
  }
  const attached = await deps.run(["network", "inspect", network, "--format", "{{range .Containers}}{{.Name}} {{end}}"]);
  if (attached.status === 0) {
    for (const name of attached.stdout.split(/\s+/).filter(Boolean)) await deps.run(["network", "disconnect", "--force", network, name]);
    const gone = await deps.run(["network", "rm", network]);
    if (gone.status !== 0) detail ??= last(gone.stderr, 1)[0];
  }
  const volumes = (await deps.run(["volume", "ls", "-q", "--filter", label])).stdout.split("\n").map(line => line.trim()).filter(Boolean);
  if (volumes.length) await deps.run(["volume", "rm", "--force", ...volumes]);
  return { ok: detail === undefined, removed: ids.length, ms: deps.now() - began, ...(detail ? { detail } : {}) };
}

/**
 * Joins each of the dev project's stores to the set's network under its private names. Check, then connect: a
 * store already on the network is left as it is (a second connect is an error, measured), and one whose container
 * is another than before (the dev project recreated it: a new container is on its own network only, and its name
 * no longer resolves in the set, measured) is joined again. Asked when the set starts and before every check of
 * a set that is already up. Returns the container each store is now.
 */
export async function joinStores(slug: string, stores: BesideRendered["stores"], network: string, deps: Pick<BesideDeps, "run" | "rows">): Promise<{ ok: true; stores: BesideUp["stores"]; joined: string[] } | { ok: false; service: string; lines: string[] }> {
  const dev = await deps.rows(slug);
  const there = await deps.run(["network", "inspect", network, "--format", "{{range $id, $each := .Containers}}{{$id}} {{end}}"]);
  if (there.status !== 0) return { ok: false, service: stores[0]?.name ?? "", lines: [`the production set's network (${network}) is not there`] };
  const attached = there.stdout.split(/\s+/).filter(Boolean);
  const found: BesideUp["stores"] = {};
  const joined: string[] = [];
  // Side by side: each connect is its own round trip to the engine.
  const failures = await Promise.all(
    stores.map(async store => {
      const mine = dev.filter(row => row.service === store.key && row.state === "running");
      if (mine.length === 0) return { service: store.name, lines: [`${store.name} is not running beside the dev servers: the production set has no store to share`] };
      for (const row of mine) {
        if (attached.some(id => id.startsWith(row.id) || row.id.startsWith(id))) continue;
        const ran = await deps.run(["network", "connect", ...store.aliases.flatMap(alias => ["--alias", alias]), network, row.id]);
        if (ran.status !== 0 && !/already exists/.test(ran.stderr)) return { service: store.name, lines: [`${store.name} could not be joined to the production set's network`, ...last(ran.stderr, 3)] };
        joined.push(store.name);
      }
      found[store.name] = { id: mine[0]!.id, container: mine[0]!.name };
      return undefined;
    }),
  );
  const failed = failures.find(Boolean);
  if (failed) return { ok: false, ...failed };
  return { ok: true, stores: found, joined };
}

export interface BesideUpOptions {
  signal?: AbortSignal;
  /** How long the set may take to come up healthy once started. */
  startMs?: number;
}

/**
 * Starts the production set of `plan` beside its dev servers, from `rendered` (src/compose.ts `renderBeside`; the
 * images it names are built already). In order: what is left of an earlier set is taken down; the set's own file
 * and its router's are written; every container is created (which makes the network); the dev project's stores are
 * joined to that network under their private names; each pre-deploy command runs against the shared data, unless
 * the very same step (image and command, its service's too) last ended well here; the services and the router are
 * started and waited healthy. A job on a schedule is created and never started. Aborted (a newer edit): the set
 * is taken down and the answer is `superseded`. A failure carries the lines of what failed and leaves the set as it
 * failed: whoever asked takes it down (the daemon does, at once).
 */
export async function besideUp(plan: LocalPlan, rendered: BesideRendered, deps: BesideDeps, options: BesideUpOptions = {}): Promise<BesideUp> {
  const began = deps.now();
  const project = rendered.compose.name;
  const network = rendered.network;
  const steps: BesideUp["steps"] = [];
  let mark = began;
  const did = (step: string) => {
    steps.push({ step, ms: deps.now() - mark });
    mark = deps.now();
  };
  const nameOf = (key: string): string => plan.services.find(service => service.key === key)?.name ?? key;
  const base = { project, network, containers: [] as string[], stores: {} as BesideUp["stores"], ports: {} as BesideUp["ports"], preDeploy: {} as BesideUp["preDeploy"], consumers: {} as BesideUp["consumers"], cron: rendered.cron.map(nameOf), freshVolumes: {} as BesideUp["freshVolumes"] };
  const fail = (lines: string[], service?: string): BesideUp => ({ ok: false, ms: deps.now() - began, ...(service ? { service } : {}), lines, ...base, steps });
  const superseded = async (): Promise<BesideUp> => {
    await besideDown(plan.slug, deps);
    return { ok: false, superseded: true, ms: deps.now() - began, ...base, steps };
  };
  for (const service of plan.services) if (service.kind !== "database" && service.volumes.length) base.freshVolumes[service.name] = service.volumes.map(volume => `${project}_${volume.volume}`);

  const cleared = await besideDown(plan.slug, deps);
  if (!cleared.ok) return fail([`what was left of an earlier production set could not be removed (${cleared.detail ?? "no reason given"})`]);
  did("remove what was left of an earlier set");
  deps.write("compose.json", `${JSON.stringify(rendered.compose, null, 2)}\n`);
  deps.write(join("router", "Caddyfile"), rendered.caddyfile);
  if (options.signal?.aborted) return superseded();

  const scale = plan.services.flatMap(service => (service.kind !== "database" && !service.cron && service.key in rendered.compose.services ? ["--scale", `${service.key}=${service.replicas}`] : []));
  const created = await deps.compose(["create", "--quiet-pull", ...scale]);
  if (created.status !== 0) return fail(["the production set's containers could not be created", ...last(created.output, 12)]);
  did("create the containers and the network");
  if (options.signal?.aborted) return superseded();

  // The stores: one set, the dev project's. Each is given its private names on this set's network.
  const joined = await joinStores(plan.slug, rendered.stores, network, deps);
  if (!joined.ok) return fail(joined.lines, joined.service);
  base.stores = joined.stores;
  did("join the shared stores to its network");
  if (options.signal?.aborted) return superseded();

  // Pre-deploy: against the shared data, and only when the step is not the one that last ended well here.
  const record = predeployRecord(deps);
  for (const key of rendered.oneShot) {
    const owner = key.slice(0, -"-predeploy".length);
    const name = nameOf(owner);
    if (predeployHolds(record.ran, rendered.compose.services as Record<string, unknown>, key)) {
      base.preDeploy[name] = `held: the same command from the same image last ran on this data at ${record.at[key] ?? "an earlier check"}`;
      continue;
    }
    const ran = await deps.compose(["up", "--no-deps", "--exit-code-from", key, key]);
    if (ran.status !== 0) return fail([`${name}'s pre-deploy command failed on the production image`, ...last(ran.output, 12)], name);
    const at = new Date(deps.now()).toISOString();
    const pick = (each: string) => ({ image: rendered.compose.services[each]?.image, ...(rendered.compose.services[each]?.entrypoint ? { entrypoint: rendered.compose.services[each]!.entrypoint } : {}) });
    record.ran[key] = pick(key);
    record.ran[owner] = pick(owner);
    record.at[key] = at;
    deps.write(PREDEPLOY_FILE, `${JSON.stringify(record, null, 2)}\n`);
    base.preDeploy[name] = `ran at ${at}`;
    if (options.signal?.aborted) return superseded();
  }
  if (rendered.oneShot.length) did("pre-deploy");

  const started = await deps.compose(["up", "-d", "--no-deps", "--quiet-pull", ...scale, ...rendered.longRunning]);
  if (started.status !== 0) return fail(["the production set could not be started", ...last(started.output, 12)]);
  const startedAt = deps.now();
  did("start the services and the router");

  const readPorts = async (): Promise<void> => {
    const router = rows.find(row => row.service === ROUTER_KEY);
    if (!router) return;
    const ports = await deps.run(["port", router.name]);
    for (const line of ports.stdout.split("\n")) {
      const found = /^(\d+)\/tcp -> 127\.0\.0\.1:(\d+)$/.exec(line.trim());
      if (found) base.ports[Number(found[1])] = Number(found[2]);
    }
  };
  // Healthy: every replica running, and its own health command passing where it has one (asked now: Docker's word
  // is as old as its last probe); a service with none, running for a second.
  const deadline = startedAt + (options.startMs ?? 120_000);
  const replicas = (key: string) => plan.services.find(service => service.key === key)?.replicas ?? 1;
  const runningSince = new Map<string, number>();
  let rows: Container[] = [];
  for (let wait = 100; ; wait = Math.min(500, wait * 2)) {
    if (options.signal?.aborted) return superseded();
    rows = await deps.rows(project);
    let waiting: string | undefined;
    for (const key of rendered.longRunning) {
      const mine = rows.filter(row => row.service === key);
      const dead = mine.find(row => row.state === "exited" || row.state === "dead");
      if (dead) return fail([`${nameOf(key)} exited on its production image (code ${dead.exitCode})`, ...(await deps.lastLines(dead.name))], nameOf(key));
      if (mine.length < replicas(key) || mine.some(row => row.state !== "running")) {
        waiting ??= key;
        continue;
      }
      for (const row of mine) {
        if (!runningSince.has(row.name)) runningSince.set(row.name, deps.now());
        const probed = rendered.compose.services[key]?.healthcheck !== undefined;
        const well = probed ? row.health === "healthy" || (await deps.ownCheck(row.name).catch(() => false)) : deps.now() - runningSince.get(row.name)! >= 1000;
        if (!well) waiting ??= key;
      }
    }
    if (!waiting) break;
    if (deps.now() >= deadline) {
      // Not healthy in time: said as that, with the set left as it stands and described (its containers, its
      // router's ports), so that a check can still probe the rest of it.
      const row = rows.find(each => each.service === waiting);
      await readPorts();
      base.containers = rows.map(each => each.id).sort();
      return { ...fail([`${nameOf(waiting)} did not come up healthy on its production image in ${Math.round((deadline - startedAt) / 1000)} s`, ...(row ? await deps.lastLines(row.name) : [])], nameOf(waiting)), notHealthy: nameOf(waiting) };
    }
    await deps.sleep(wait);
  }
  did("wait for every service to be healthy");

  await readPorts();
  const missing = rendered.listens.filter(listen => !base.ports[listen]);
  if (missing.length) return fail([`the production router's port ${missing.join(", ")} is not published on this machine`]);
  for (const key of rendered.consumers) base.consumers[nameOf(key)] = { key, startedAt };
  base.containers = rows.map(row => row.id).sort();
  did("read the router's ports");
  return { ok: true, ms: deps.now() - began, ...base, steps };
}

/**
 * Ends the services that only consume, once the check's probes are done and before its record is written: removed,
 * so that the set a record names holds nothing that ended (a stopped container reads as one that died). Returns how
 * long each ran, and the set's containers as they are now.
 */
export async function endConsumers(up: BesideUp, deps: Pick<BesideDeps, "run" | "rows" | "now">): Promise<{ ran: Record<string, number>; containers: string[] }> {
  const keys = new Set(Object.values(up.consumers).map(each => each.key));
  const rows = await deps.rows(up.project);
  const mine = rows.filter(row => keys.has(row.service));
  if (mine.length) await deps.run(["rm", "--force", "--volumes", ...mine.map(row => row.id)]);
  const ended = deps.now();
  return { ran: Object.fromEntries(Object.entries(up.consumers).map(([name, each]) => [name, Math.max(0, ended - each.startedAt)])), containers: rows.filter(row => !keys.has(row.service)).map(row => row.id).sort() };
}

/** What a check's result says of the set it ran on, one sentence each: what was shared, what ran only for the check, what was not run, what was fresh. Pure. */
export function besideSaid(up: BesideUp, consumersRan: Record<string, number> = {}): string[] {
  return [
    ...Object.keys(up.stores).sort().map(name => `${name}: shared with the dev servers`),
    ...(Object.keys(up.stores).length ? ["while the production set is up, a shared store is on both networks and resolves a service's private name to the PRODUCTION container: a store that calls a service by name reaches the production one until the set is taken down"] : []),
    ...Object.keys(up.consumers).sort().map(name => `${name} ran beside the dev ${name} for ${Math.round((consumersRan[name] ?? 0) / 1000)} s on the same stores`),
    ...[...up.cron].sort().map(name => `${name}: created from its production image, not run (a job on a schedule)`),
    ...Object.entries(up.preDeploy).sort().map(([name, said]) => `${name} pre-deploy: ${said}`),
    ...Object.entries(up.freshVolumes).sort().map(([name, volumes]) => `${name}: a fresh volume of the production set's own (${volumes.join(", ")}), not the dev one`),
  ];
}

/** Where a check looks for the set (src/check.ts `CheckOn`): its containers and the shared stores' rows, its network, its router's ports. */
export async function besideCheckOn(slug: string, up: BesideUp, deps: Pick<BesideDeps, "rows">): Promise<{ rows: Container[]; network: string; port: (listen: number) => number | undefined }> {
  const [mine, dev] = await Promise.all([deps.rows(up.project), deps.rows(slug)]);
  const shared = new Set(Object.values(up.stores).map(store => store.id));
  return { rows: [...mine, ...dev.filter(row => shared.has(row.id))], network: up.network, port: listen => up.ports[listen] };
}

/** The set's own directory in the state directory. */
export const besideDir = (stateDir: string): string => join(stateDir, BESIDE_DIR);

/** The set asked of the real Docker: its files under `<state>/beside` (written whole, readable by their owner only: the Compose file holds variables). */
export function besideDeps(stateDir: string, slug: string): BesideDeps {
  const dir = besideDir(stateDir);
  const compose = new Compose(besideProject(slug), join(dir, "compose.json"));
  return {
    run: docker,
    compose: args => compose.start(args),
    rows: containersAsync,
    write: (path, text) => {
      const file = join(dir, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp-${process.pid}`, text, { mode: 0o600 });
      renameSync(`${file}.tmp-${process.pid}`, file);
    },
    read: path => {
      try {
        return readFileSync(join(dir, path), "utf8");
      } catch {
        return undefined;
      }
    },
    ownCheck: ownCheckPasses,
    lastLines: async name => containerLogs(name, 12).split("\n").map(line => line.trimEnd()).filter(Boolean).slice(-12),
    now: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  };
}
