import { spawn, spawnSync } from "node:child_process";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, watch as fsWatch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckResult } from "./check.ts";
import { guardState } from "./isolation.ts";
import type { Container } from "./docker.ts";
import type { Resource } from "./graph.ts";
import { FULL_FEED_DIR, FULL_FEED_PREFIX, ROUTER_FILE_PATH, feedToken, routerFileId } from "./compose.ts";
import { ROUTER_KEY, STORAGE_KEY } from "./plan.ts";
import { AS_IS_HEADER, AS_IS_VALUE } from "./preview-headers.ts";
import type { LocalPlan, LocalService } from "./plan.ts";

// The live state feed: one JSON document, served by the router beside the
// canvas page at `/_rlocal/state.json`, that says what this project is running
// right now. A page elsewhere (Railway's dashboard, beside an agent) polls it
// and draws the stack without talking to Docker or to this machine's shell.
//
// It carries the plan (what runs, what the slice leaves out, how resources
// point at each other, which volumes are mounted from where) and the runtime
// state on top (per service: building, starting, healthy, unhealthy, crashed),
// plus the last `rlocal check`. It never carries a variable's value: only
// variable NAMES appear, and addresses are the masked form rlocal prints.
//
// The top half of this file is pure and unit-tested (test/state-feed.test.ts).
// The bottom half writes the file and keeps it fresh while a stack is up.

export const FEED_PATH = "/_rlocal/state.json";
/** Where the document lives under the state directory (the router serves `router/site`). */
export const FEED_FILE = "router/site/_rlocal/state.json";
/**
 * The whole document, with what must not be public (log lines, build output, check details, variable names): outside
 * the site's root, served by the router at FULL_FEED_PATH only to a request that carries the stack's token
 * (`Authorization: Bearer <token>`; the token is in src/compose.ts `FEED_TOKEN_FILE` in the state directory, mode 0600).
 */
export const FULL_FEED_FILE = `${FULL_FEED_DIR}/state.json`;
export const FULL_FEED_PATH = `${FULL_FEED_PREFIX}/state.json`;

/** What `up` is doing, or how it ended. The refresher derives the rest from Docker. */
export type FeedPhase = "building" | "starting" | "up" | "failed" | "stopped";

export type FeedServiceState =
  | "off" // left out of the slice
  | "building" // its image is being built
  | "waiting" // will start once the build and its dependencies are done
  | "starting" // container exists, not ready yet
  | "healthy" // running and its healthcheck passes
  | "running" // running, no healthcheck to ask
  | "unhealthy" // running, healthcheck fails
  | "crashed" // exited non-zero, or restarting in a loop
  | "completed" // ran to completion, exited 0, never restarted
  | "scheduled" // a cron service between runs
  | "stopped"; // nothing running

export type FeedOverall = "building" | "starting" | "ready" | "degraded" | "stopped";

export interface FeedVolume {
  name: string;
  mountPath: string;
  /**
   * `volume`: a new Docker volume. `directory`: a directory the slice mounted
   * in its place. `fork`: such a directory that is a filesystem of its own,
   * which is how a forked volume attached to the machine appears.
   */
  source: "volume" | "directory" | "fork";
  hostPath?: string;
  /**
   * Where the filesystem that holds `hostPath` is mounted in the machine, when
   * it is a filesystem of its own. In a sandbox this is the path a forked
   * volume was attached at (`Sandbox.volumes[].mountPath` in Railway's API),
   * which is how a reader ties this volume to the fork it runs on.
   */
  sandboxMountPath?: string;
  /** That filesystem's type as the machine reports it: "ext4". */
  filesystem?: string;
  /** Bytes in use on that filesystem and its capacity, as the machine reports them now. */
  usedBytes?: number;
  sizeBytes?: number;
}

/** What the machine says about the filesystem a directory lives on. */
export interface MountFacts {
  mountPoint: string;
  filesystem?: string;
  usedBytes?: number;
  sizeBytes?: number;
}

/** Where a build is, read from its log. Never a guess at how much is left. */
export interface FeedBuild {
  state: "building" | "built" | "failed";
  /** The step the builder is on, in its own words: "npm install". */
  stage?: string;
  /** How many steps the builder has started so far. */
  step?: number;
  /** The builder's last error line, when it failed. */
  error?: string;
  /** The end of the builder's log, when it failed: the lines that say why. Free text, blanked like `error`. */
  lastLines?: string[];
}

/**
 * What the router's neighbour heard when it last asked a public service for
 * its front page, through the router, as a browser would: that it answers, how
 * fast, and whether it lets a page on another site show it in a frame. A page
 * elsewhere cannot read another origin's response headers, so this is where a
 * reader learns that a frame of this service would stay blank.
 */
export interface FeedHttp {
  /** `pending`: not asked yet. `answered`: it answered (any status). `unreachable`: nothing answered in time. */
  state: "pending" | "answered" | "unreachable";
  /** When it was asked. */
  at?: string;
  /** The status of the page a browser ends up on (redirects on the same host followed). */
  status?: number;
  /** Milliseconds until that answer's headers arrived. */
  ms?: number;
  /** Why nothing answered: "timed out", "connection refused". */
  error?: string;
  /**
   * Whether a page on ANOTHER site may frame it. False when the service says
   * no outright (`frame-ancestors 'none'` or `'self'`, `X-Frame-Options`), and
   * also when it names the sites that may: `frameAncestors` then lists them
   * and the reader decides for its own origin.
   */
  frameable?: boolean;
  // `frameable` is absent when the app itself did not answer (nothing did, or a 5xx stood in for it): nothing is known yet.
  /** Which header forbids it. */
  frameBlockedBy?: "content-security-policy" | "x-frame-options";
  /** The sources of its `Content-Security-Policy: frame-ancestors`, as sent. */
  frameAncestors?: string[];
  /** Its `X-Frame-Options`, as sent. */
  xFrameOptions?: string;
  /**
   * True when the app itself forbids framing and this stack's router serves
   * its addresses with that relaxed for the dashboard the sandbox belongs to
   * (src/preview-headers.ts): `frameAncestors` is then what is served, and the
   * two fields below what the app sent.
   */
  frameRewritten?: boolean;
  /** The app's own `frame-ancestors` sources, when the router serves others in their place. */
  frameAncestorsOriginal?: string[];
  /** The app's own `X-Frame-Options`, when the router drops it. */
  xFrameOptionsOriginal?: string;
  /** The page carries a script that looks like it leaves a frame it finds itself in (a guess from its inline scripts): no header can allow framing that. */
  frameBusting?: boolean;
}

/** When the work on a service began and ended in the `up` that last touched it. */
export interface FeedSpan {
  startedAt: string;
  /** Absent while it is still going. */
  finishedAt?: string;
}

/** Per service: its image build and its deploy (pre-deploy command, container start, until ready or given up on). */
export interface FeedTiming {
  build?: FeedSpan;
  deploy?: FeedSpan;
}

/** The saved template (`rlocal sandbox save`) the machine this stack runs on was started from. */
export interface FeedTemplate {
  name: string;
  /** Saved by rlocal itself after a verified bring-up (as opposed to one a person saved and named). */
  automatic?: boolean;
  /** Whose data the machine came up on: the `template`'s own, or a fresh fork of the `environment`'s. */
  data?: "template" | "environment";
  savedAt?: string;
  /** The sandbox it was saved from. */
  from?: string;
  /** The data it brought: each volume, where it is mounted in the machine, and the environment volume it began as a fork of. */
  volumes: Array<{ service: string; mountPath: string; sourceVolumeInstanceId?: string }>;
}

export interface FeedService {
  name: string;
  key: string;
  kind: "service" | "database" | "function";
  engine?: string;
  /** One line on where it comes from: "railpack ./apps/api", an image name. */
  source: string;
  /** What it runs (decision edits-reach-a-dev-server): "dev server", "restarts on edit" or "production image". Absent on a plan no apply has decided it for. */
  mode?: "dev server" | "restarts on edit" | "production image";
  image?: string;
  cron?: string;
  state: FeedServiceState;
  /** A short human reason for the state: "exited 1", "1/2 healthy". */
  detail?: string;
  /** While `up` builds (and after a build that failed): where this service's build is. */
  build?: FeedBuild;
  /** What the container last printed, when `up` saw it crash, fail its healthcheck or run out of time. Free text, blanked like `detail`. */
  lastLines?: string[];
  /** When its build and its deploy began and ended, in the `up` that last built or started it. */
  timing?: FeedTiming;
  /** For a public service that runs: what its front page answered through the router, and whether it may be framed. */
  http?: FeedHttp;
  replicas: { wanted: number; declared: number; running: number; healthy: number };
  /** True when the service has a healthcheck, so "running" without one is not mistaken for unchecked health. */
  healthcheck?: string;
  publicUrl?: string;
  privateDomain?: string;
  /** Host address of a TCP proxy, credentials masked. */
  address?: string;
  volumes: FeedVolume[];
  /** Names of services that must be ready first. */
  dependsOn: string[];
  /** Variables that point at another resource. Names only, never values. */
  refs: Array<{ variable: string; target: string; output: string }>;
}

export interface FeedBucket {
  name: string;
  bucket: string;
  state: "starting" | "healthy" | "stopped";
}

export interface FeedCheck {
  group: CheckResult["group"];
  ok: boolean;
  /** The service the check ran as. */
  subject: string;
  what: string;
  target: string;
  detail: string;
  /** For a reference check: the resources at the far end. */
  to: string[];
}

export interface FeedDocument {
  version: 1;
  kind: "rlocal.state";
  updatedAt: string;
  project: string;
  instance?: string;
  slug: string;
  environment: string;
  phase: FeedPhase;
  overall: FeedOverall;
  /** When the `up` that set the phase began. */
  upStartedAt?: string;
  /** Set when the machine was started from a saved template: its name, when it was saved, and the data it brought. */
  template?: FeedTemplate;
  /** How the machine was first brought up, as recorded beside the project then: from nothing, or from which kind of template; and why from nothing. */
  start?: { how: "cold" | "automatic-template" | "template"; reason?: string };
  /** `running` of `total` services are in the slice; `off` names the rest. */
  slice: { running: number; total: number; off: string[]; only?: string[]; without?: string[] };
  services: FeedService[];
  buckets: FeedBucket[];
  canvasUrl: string;
  /**
   * Set when a changes document (`/_rlocal/changes.json`) sits beside this one:
   * when it was written and what it adds up to, so a reader fetches it only
   * when it has changed.
   */
  changes?: { updatedAt: string; available: boolean; files: number; additions: number; deletions: number; services: string[] };
  checks?: { at: string; passed: number; failed: number; results: FeedCheck[] };
  /**
   * What the machine itself said, each with the time it was read there: what every running container really has
   * mounted, and whether the network guard is in the kernel. A reader states them with their age, and asks the
   * machine itself when that is too old for what it is about to say.
   */
  machine?: FeedMachine;
  warnings: Array<{ subject: string; message: string }>;
}

/** One mount of one running container, as Docker reports it. */
export interface FeedMount {
  /** Compose service key, and the container's name. */
  service: string;
  container: string;
  /** Where it is mounted inside the container. */
  mountPath: string;
  /** `volume`: a Docker volume (named in `source`). `fork`: a directory that is a filesystem of its own (a forked volume attached to the machine). `directory`: any other directory of the machine. */
  kind: "volume" | "fork" | "directory";
  /** The volume's name, or the directory on the machine. */
  source: string;
  /** For a directory: where the filesystem that holds it is mounted in the machine, and its type. */
  sandboxMountPath?: string;
  filesystem?: string;
}

export interface FeedMachine {
  mounts: { readAt: string; containers: FeedMount[] };
  /** `on`: new connections to the environment's private network are rejected in the kernel. `open`: on that network with no guard. `none`: not on a private network at all (a laptop). */
  guard: { readAt: string; state: "on" | "open" | "none"; attached: string[]; detail: string };
}

/**
 * `docker inspect` lines (`service|name|<json of .Mounts>`) as the mounts of running containers. `mountOf` says
 * which filesystem a directory lives on. Docker's own socket and rlocal's own files are not data and are left out.
 * Pure.
 */
export function mountsOf(lines: string, mountOf: (path: string) => MountFacts | undefined, stateDir = ""): FeedMount[] {
  const mounts: FeedMount[] = [];
  for (const line of lines.split("\n")) {
    const [service = "", name = "", ...rest] = line.split("|");
    if (!service || !rest.length) continue;
    let listed: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }> = [];
    try {
      listed = JSON.parse(rest.join("|")) as typeof listed;
    } catch {
      continue;
    }
    for (const mount of listed ?? []) {
      if (!mount.Destination || !mount.Source) continue;
      if (mount.Source === "/var/run/docker.sock" || (stateDir && mount.Source.startsWith(stateDir))) continue;
      const base = { service, container: name.replace(/^\//, ""), mountPath: mount.Destination };
      if (mount.Type === "volume") {
        mounts.push({ ...base, kind: "volume", source: mount.Name ?? mount.Source });
        continue;
      }
      const on = mountOf(mount.Source);
      mounts.push({ ...base, kind: on ? "fork" : "directory", source: mount.Source, ...(on ? { sandboxMountPath: on.mountPoint, ...(on.filesystem ? { filesystem: on.filesystem } : {}) } : {}) });
    }
  }
  return mounts.sort((a, b) => (a.container + a.mountPath < b.container + b.mountPath ? -1 : 1));
}

/** Static facts the runtime half needs but a reader does not. */
interface Facts {
  cron: boolean;
  builds: boolean;
  runsOnce: boolean;
}

export interface DescribeInputs {
  plan: LocalPlan;
  /** Every resource in the file, so a service the slice leaves out can still be drawn. */
  resources?: Resource[];
  instance?: string;
  slice?: { only?: string[]; without?: string[] };
  /** Says whether a mounted directory is a filesystem of its own. */
  isMountPoint?: (path: string) => boolean;
  /** The filesystem a mounted directory lives on, when it is not the machine's root. */
  mountOf?: (path: string) => MountFacts | undefined;
}

// ---- pure: plan -> document ------------------------------------------------

/** The plan as a feed document, with nothing running yet. */
export function describe(inputs: DescribeInputs): FeedDocument {
  const { plan } = inputs;
  const nameOf = new Map(plan.services.map(service => [service.key, service.name]));
  const services: FeedService[] = plan.services.map(service => ({
    name: service.name,
    key: service.key,
    kind: feedKind(service.kind),
    ...(service.engine ? { engine: service.engine } : {}),
    source: sourceLine(service, plan.root),
    ...(service.mode ? { mode: service.mode } : {}),
    ...(service.build ? {} : { image: service.image }),
    ...(service.cron ? { cron: service.cron } : {}),
    state: "stopped",
    replicas: { wanted: service.cron ? 1 : service.replicas, declared: service.declaredReplicas, running: 0, healthy: 0 },
    ...(service.healthcheck ? { healthcheck: service.healthcheck.path ?? "ready probe" } : {}),
    ...(service.publicUrl ? { publicUrl: service.publicUrl } : {}),
    privateDomain: service.privateDomain,
    ...(address(service) ? { address: address(service) } : {}),
    volumes: service.volumes.map(volume => {
      const mount = volume.hostPath ? inputs.mountOf?.(volume.hostPath) : undefined;
      return {
        name: volume.volume,
        mountPath: volume.mountPath,
        source: volume.hostPath ? (mount || inputs.isMountPoint?.(volume.hostPath) ? "fork" : "directory") : "volume",
        ...(volume.hostPath ? { hostPath: volume.hostPath } : {}),
        ...(mount ? { sandboxMountPath: mount.mountPoint } : {}),
        ...(mount?.filesystem ? { filesystem: mount.filesystem } : {}),
        ...(mount?.usedBytes !== undefined && mount.sizeBytes !== undefined ? { usedBytes: mount.usedBytes, sizeBytes: mount.sizeBytes } : {}),
      };
    }),
    // Internal helpers (bucket storage) are not resources a reader knows by name.
    dependsOn: service.dependsOn.flatMap(key => (nameOf.has(key) ? [nameOf.get(key)!] : [])),
    refs: service.refs.map(reference => ({ variable: reference.variable, target: reference.target, output: reference.output })),
  }));

  const byName = new Map((inputs.resources ?? []).map(resource => [resource.name, resource]));
  for (const name of plan.off) {
    const resource = byName.get(name);
    services.push({
      name,
      key: name,
      kind: resource?.type === "database" ? "database" : resource?.kind === "function" ? "function" : "service",
      ...(resource?.engine ? { engine: resource.engine } : {}),
      source: resource?.source?.image ?? resource?.image ?? "",
      ...(resource?.deploy?.cronSchedule ? { cron: resource.deploy.cronSchedule } : {}),
      state: "off",
      replicas: { wanted: 0, declared: declaredReplicas(resource), running: 0, healthy: 0 },
      volumes: [],
      dependsOn: [],
      refs: [],
    });
  }

  return {
    version: 1,
    kind: "rlocal.state",
    updatedAt: new Date(0).toISOString(),
    project: plan.project,
    ...(inputs.instance ? { instance: inputs.instance } : {}),
    slug: plan.slug,
    environment: plan.environment,
    phase: "stopped",
    overall: "stopped",
    slice: {
      running: plan.services.length,
      total: plan.services.length + plan.off.length,
      off: [...plan.off],
      ...(inputs.slice?.only?.length ? { only: [...inputs.slice.only] } : {}),
      ...(inputs.slice?.without?.length ? { without: [...inputs.slice.without] } : {}),
    },
    services,
    buckets: plan.buckets.map(bucket => ({ name: bucket.name, bucket: bucket.bucket, state: "stopped" })),
    canvasUrl: plan.router.canvasUrl,
    warnings: plan.warnings.map(note => ({ subject: note.subject, message: note.message })),
  };
}

/** What `describe` cannot put in the public document but the runtime half reads. */
export function factsOf(plan: LocalPlan): Record<string, Facts> {
  return Object.fromEntries(plan.services.map(service => [service.key, { cron: Boolean(service.cron), builds: Boolean(service.build) && !service.prebuilt, runsOnce: service.restart === "no" }]));
}

function feedKind(kind: LocalService["kind"]): FeedService["kind"] {
  return kind === "database" ? "database" : kind === "function" ? "function" : "service";
}

function declaredReplicas(resource: Resource | undefined): number {
  const regions = Object.values(resource?.deploy?.multiRegionConfig ?? {});
  if (regions.length) return regions.reduce((sum, region) => sum + (region?.numReplicas ?? 0), 0);
  return resource?.deploy?.numReplicas ?? 1;
}

function sourceLine(service: LocalService, root: string): string {
  if (service.build?.clone) return `${service.build.builder} github.com/${service.build.clone.repo}`;
  if (service.build) {
    const relative = service.build.context.startsWith(root) ? service.build.context.slice(root.length).replace(/^\/+/, "") : service.build.context;
    return `${service.build.builder} ./${relative || "."}`;
  }
  return service.image;
}

// The same address `rlocal up` prints for a database: its public URL with the
// secret masked, or the host port.
function address(service: LocalService): string | undefined {
  if (service.kind === "database") {
    const publicUrl = Object.entries(service.env).find(([name]) => name.endsWith("_PUBLIC_URL"))?.[1];
    if (publicUrl) return publicUrl.masked ?? publicUrl.value;
  }
  return service.tcp.length ? `localhost:${service.tcp[0]!.host}` : undefined;
}

// ---- pure: document + containers -> document -------------------------------

/**
 * The document with its runtime half replaced by what Docker reports now.
 * Everything static (the plan, the last check) is kept as it was.
 */
export function withRuntime(doc: FeedDocument, facts: Record<string, Facts>, containers: Container[], phase: FeedPhase, now: Date, builds: Record<string, FeedBuild> = {}, preDeploy: Record<string, string> = {}, lastLines: Record<string, string[]> = {}, more: { timings?: Record<string, FeedTiming>; http?: Record<string, FeedHttp>; stages?: Record<string, Said> } = {}): FeedDocument {
  const services = doc.services.map(service => {
    if (service.state === "off") return service;
    const { build: _was, lastLines: _said, timing: _when, http: _heard, ...rest } = service;
    const state = serviceState(service, facts[service.key], containers.filter(row => row.service === service.key), phase, builds[service.key], fresh(more.stages?.[service.key], now.getTime()));
    // Its pre-deploy command (a migration) is running: more than waiting, and worth saying.
    const migrating = preDeploy[service.key] !== undefined && phase === "starting" && state.state === "waiting";
    // What `up` read from the container when it gave up on it: shown while the service is still down, gone once it is not.
    const said = lastLines[service.key];
    const down = state.state === "crashed" || state.state === "unhealthy" || (phase === "failed" && state.state !== "healthy" && state.state !== "running" && state.state !== "completed" && state.state !== "scheduled");
    const timing = more.timings?.[service.key];
    // Only a service with something running has a front page to ask.
    const heard = service.publicUrl && state.replicas.running > 0 ? more.http?.[service.key] : undefined;
    return {
      ...rest,
      ...state,
      ...(migrating ? { state: "starting" as const, detail: "running pre-deploy" } : {}),
      ...(said?.length && down && !state.build ? { lastLines: said } : {}),
      ...(timing && (timing.build || timing.deploy) ? { timing } : {}),
      ...(heard ? { http: heard } : {}),
    };
  });
  const storage = containers.find(row => row.service === STORAGE_KEY);
  const bucketState: FeedBucket["state"] = storage?.state === "running" ? (storage.health === "starting" ? "starting" : "healthy") : storage && (phase === "building" || phase === "starting") ? "starting" : "stopped";
  const next: FeedDocument = { ...doc, updatedAt: now.toISOString(), phase, services, buckets: doc.buckets.map(bucket => ({ ...bucket, state: bucketState })) };
  return { ...next, overall: overallOf(next) };
}

/** The last stage `up` reported for a service, and when. */
export interface Said {
  stage: string;
  at: string;
}

/** How long `up`'s own word about a container stands in for Docker's: Docker probes a starting container at least this often. */
export const SAID_FRESH_MS = 6000;

// What `up` saw is true of the moment it saw it; after that Docker's word is the only one.
function fresh(said: Said | undefined, now: number): string | undefined {
  if (!said) return undefined;
  const age = now - Date.parse(said.at);
  return age >= -1000 && age <= (said.stage === "crashed" ? CRASH_FRESH_MS : SAID_FRESH_MS) ? said.stage : undefined;
}

/** How long a container that exited non-zero and was restarted is still called crashed while it starts again (Docker's restart backoff grows to this and beyond). */
export const CRASH_FRESH_MS = 30_000;

/**
 * What the refresher has seen containers do, as stages a document can use: a
 * container that exited non-zero is `crashed` from that moment; one that
 * Docker then calls healthy (or that was replaced by a new start that stayed
 * up past `CRASH_FRESH_MS`) no longer is. Pure: events in, stages out.
 */
export function crashStages(was: Record<string, Said>, events: Array<{ action: string; service: string; exitCode?: number; at: number }>): Record<string, Said> {
  const next = { ...was };
  for (const event of events) {
    if (!event.service) continue;
    if (event.action === "die" && (event.exitCode ?? 0) !== 0) next[event.service] = { stage: "crashed", at: new Date(event.at).toISOString() };
    else if (event.action === "health_status: healthy" || event.action === "destroy") delete next[event.service];
  }
  return next;
}

/**
 * `said` is the last stage `up` reported for the service in its current run (src/progress.ts), when there is one. It
 * settles two things Docker's own word lags behind on: a new container whose healthcheck `up` asked itself and saw pass
 * is healthy although Docker has not probed it yet, and one that `up` saw exit non-zero is crashed although Docker has
 * restarted it and calls it starting again.
 */
function serviceState(service: FeedService, facts: Facts | undefined, mine: Container[], phase: FeedPhase, build?: FeedBuild, said?: string): Pick<FeedService, "state" | "detail" | "replicas" | "build"> {
  const running = mine.filter(row => row.state === "running");
  const healthy = running.filter(row => row.health === "healthy");
  const replicas = { ...service.replicas, running: running.length, healthy: healthy.length };
  // The build is part of the picture only while `up` is building, and after an `up` that a build broke.
  const shown = build && facts?.builds && (phase === "building" || (phase === "failed" && build.state === "failed")) ? build : undefined;
  const result = (state: FeedServiceState, detail?: string) => ({ state, ...(detail ? { detail } : { detail: undefined }), replicas, ...(shown ? { build: shown } : {}) });
  const pending = phase === "building" || phase === "starting";

  // A service that is already running while its next image builds keeps its running state; the build rides along.
  if (phase === "building" && facts?.builds && mine.length === 0) {
    if (build?.state === "built") return result("waiting", "image built");
    if (build?.state === "failed") return result("crashed", "build failed");
    return result("building", build?.stage);
  }
  if (phase === "failed" && shown && mine.length === 0) return result("crashed", "build failed");

  if (facts?.cron) {
    const last = mine[0];
    if (!last) return result(pending ? "waiting" : phase === "up" ? "scheduled" : "stopped");
    if (last.state === "running") return result("running", "running now");
    if (last.state === "exited" && last.exitCode !== 0) return result("crashed", `last run exited ${last.exitCode}`);
    return result("scheduled", last.state === "exited" ? "last run exited 0" : undefined);
  }

  if (mine.length === 0) {
    if (phase === "building" && facts?.builds) return result("building");
    if (pending) return result("waiting");
    return result("stopped", phase === "failed" ? "not started" : undefined);
  }

  if (running.length === 0) {
    const looping = mine.find(row => row.state === "restarting");
    if (looping) return result("crashed", "keeps restarting");
    const exited = mine.filter(row => row.state === "exited" || row.state === "dead");
    const failed = exited.find(row => row.exitCode !== 0);
    if (failed) return result("crashed", `exited ${failed.exitCode}`);
    if (exited.length === mine.length) return facts?.runsOnce ? result("completed", "exited 0") : result("stopped", "exited 0");
    return said === "crashed" ? result("crashed", "crashed on start") : result("starting");
  }

  const wanted = service.replicas.wanted;
  if (running.some(row => row.health === "unhealthy")) return result("unhealthy", wanted > 1 ? `${healthy.length}/${wanted} healthy` : "healthcheck failing");
  const dead = mine.find(row => row.state === "restarting" || ((row.state === "exited" || row.state === "dead") && row.exitCode !== 0));
  if (dead) return result("crashed", `${running.length}/${wanted} running`);
  if (said === "crashed" && healthy.length < wanted) return result("crashed", "crashed on start; restarting");
  const passed = (said === "healthy" || said === "ready") && running.length >= wanted;
  if (!passed && (running.some(row => row.health === "starting") || running.length < wanted)) return result("starting", wanted > 1 ? `${healthy.length}/${wanted} ready` : undefined);
  if (passed) replicas.healthy = Math.max(replicas.healthy, service.healthcheck ? running.length : replicas.healthy);
  return result(service.healthcheck || running.some(row => row.health === "healthy") ? "healthy" : "running");
}

/** One word for the whole stack, from its services and the phase `up` is in. */
export function overallOf(doc: Pick<FeedDocument, "phase" | "services" | "buckets">): FeedOverall {
  const live = doc.services.filter(service => service.state !== "off");
  const bad = live.some(service => service.state === "unhealthy" || service.state === "crashed");
  if (doc.phase === "failed" || bad) return "degraded";
  if (doc.phase === "building") return "building";
  if (doc.phase === "starting") return "starting";
  const settled = (state: FeedServiceState) => state === "healthy" || state === "running" || state === "completed" || state === "scheduled";
  if (live.length && live.every(service => service.state === "stopped") && doc.buckets.every(bucket => bucket.state === "stopped")) return "stopped";
  if (doc.phase === "stopped") return "stopped";
  if (live.some(service => service.state === "stopped")) return "degraded";
  return live.every(service => settled(service.state)) && doc.buckets.every(bucket => bucket.state === "healthy") ? "ready" : "starting";
}

/** The last `rlocal check`, with each reference check tied to the resources it reached. */
export function withChecks(doc: FeedDocument, plan: LocalPlan, results: CheckResult[], now: Date): FeedDocument {
  const mapped: FeedCheck[] = results.map(result => ({ group: result.group, ok: result.ok, subject: result.subject, what: result.what, target: result.target, detail: result.detail, to: result.group === "Reference" ? reached(plan, result) : [] }));
  const failed = mapped.filter(result => !result.ok).length;
  return { ...doc, checks: { at: now.toISOString(), passed: mapped.length - failed, failed, results: mapped } };
}

// A reference check names the endpoint it connected to. Tie it back to the
// resources the consuming service reads there, so a reader can mark the edge.
function reached(plan: LocalPlan, result: CheckResult): string[] {
  const consumer = plan.services.find(service => service.name === result.subject);
  if (!consumer) return [];
  const host = result.target.replace(/:\d+$/, "");
  const targets = new Set<string>();
  for (const reference of consumer.refs) {
    const target = plan.services.find(service => service.name === reference.target);
    if (target) {
      const route = plan.router.routes.find(candidate => candidate.upstream === target.key);
      if (target.privateDomain === host || route?.host === host) targets.add(target.name);
    } else if (host === "storage.railway.internal" && plan.buckets.some(bucket => bucket.name === reference.target)) {
      targets.add(reference.target);
    }
  }
  return [...targets];
}

/** Every value that must never appear in the document: generated secrets and any variable rlocal masks. */
export function secretsOf(plan: LocalPlan, stored: Record<string, string> = {}): string[] {
  const values = new Set<string>(Object.values(stored));
  if (plan.storage) {
    values.add(plan.storage.accessKey);
    values.add(plan.storage.secretKey);
  }
  for (const service of plan.services) {
    for (const entry of Object.values(service.env)) if (entry.masked !== undefined) values.add(entry.value);
  }
  return [...values].filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
}

// Fields that hold a name, an enum or an address the plan built from the
// file's own resource names: never a variable's value, so never a secret.
// They are written as they are. A secret that happens to equal one of them
// (a password "launchpad" in a project called launchpad) must not blank the
// name: a reader that cannot read the project's name draws nothing.
// Every other string, and any field added later, is free text and is blanked.
const IDENTIFIER_FIELDS = new Set([
  "kind", "updatedAt", "project", "instance", "slug", "environment", "phase", "overall", "upStartedAt", "canvasUrl",
  "off", "only", "without",
  "name", "key", "engine", "source", "image", "cron", "state", "healthcheck", "publicUrl", "privateDomain", "dependsOn",
  "mountPath", "hostPath", "sandboxMountPath", "filesystem",
  "refs", // variable NAMES, resource names and output names
  "bucket", "group", "subject", "to", "at", "services",
  "startedAt", "finishedAt", "savedAt", "from", "service", "sourceVolumeInstanceId", "frameBlockedBy", "frameAncestors", "frameAncestorsOriginal",
  "readAt", "container", "attached", "how", "data",
]);
// ...except these, which are free text wherever they sit (a service's `detail`, a build's `error`).
const FREE_TEXT_FIELDS = new Set(["detail", "error", "stage", "message", "what", "address", "patch"]);

function blank(value: unknown, secrets: string[], field?: string, inRefs = false): unknown {
  if (typeof value === "string") {
    if (inRefs || (field !== undefined && IDENTIFIER_FIELDS.has(field) && !FREE_TEXT_FIELDS.has(field))) return value;
    return secrets.reduce((text, secret) => (secret ? text.replaceAll(secret, "•••") : text), value);
  }
  // A list's strings are read as the field that holds the list: `dependsOn`, `off`.
  if (Array.isArray(value)) return value.map(item => blank(item, secrets, field, inRefs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, blank(item, secrets, key, inRefs || key === "refs")]));
  return value;
}

/**
 * The document as text, with any secret that slipped into free text (a probe's
 * error line, a check's endpoint) blanked. Names and identifiers are left
 * alone: see IDENTIFIER_FIELDS.
 */
export function serialize(doc: FeedDocument, secrets: string[]): string {
  return `${JSON.stringify(blank(doc, secrets), null, 2)}\n`;
}

// ---- pure: a build log -> where the build is --------------------------------

const QUIET_STEP = /^(resolve image config|docker-image:\/\/|load build definition|load \.dockerignore|load metadata|loading \.|transferring|building with|\[internal\])/;

/**
 * Where a BuildKit build is, from its `--progress plain` log: the last step it
 * started, how many it has started, and whether it has finished. The log has
 * no total to read, so none is reported.
 */
export function buildProgress(log: string): FeedBuild {
  let seen = new Set<string>();
  // What each step is, in the builder's words, by its number: an error names the step by number.
  let named = new Map<string, string>();
  let stage: string | undefined;
  let failedAt: string | undefined;
  let exported = false;
  let error: string | undefined;
  for (const line of log.split("\n")) {
    // The builder was run again (it went away the first time, src/build.ts): what the first run said no longer counts.
    if (/^\$ docker /.test(line) && seen.size) {
      seen = new Set();
      named = new Map();
      stage = failedAt = error = undefined;
      exported = false;
    }
    if (/^ERROR[: ]/.test(line) || /^#\d+ ERROR[: ]/.test(line)) error = line.replace(/^#\d+ /, "").replace(/^ERROR:? ?/, "").trim().slice(0, 200) || "build failed";
    const step = /^#(\d+) (.+)$/.exec(line);
    if (!step) {
      if (/^\$ .*railpack"? prepare /.test(line) || /^\$ .*railpack prepare /.test(line)) stage = "Reading the source";
      // BuildKit repeats the step that broke under a rule: " > [railpack] bun build …:". It is the failed step when no "#n ERROR" named one.
      const quoted = /^ > (.+):$/.exec(line);
      if (quoted && !failedAt) failedAt = stageName(quoted[1]!);
      continue;
    }
    const [, id, text] = step as unknown as [string, string, string];
    if (/^(naming to .* done|importing to docker.* done|writing image .* done)/.test(text)) exported = true;
    // The step that failed is the one the builder marks, not the last one it started: steps run side by side.
    if (/^ERROR[: ]/.test(text) && named.has(id)) failedAt = named.get(id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (/^(DONE|CACHED|ERROR|CANCELED|\.\.\.)/.test(text) || QUIET_STEP.test(text)) continue;
    stage = stageName(text);
    named.set(id, stage);
  }
  if (error) return { state: "failed", ...(failedAt ?? stage ? { stage: failedAt ?? stage } : {}), step: seen.size, error };
  if (exported) return { state: "built", step: seen.size };
  return { state: "building", ...(stage ? { stage } : {}), step: seen.size };
}

/** A build step as a reader wants it: the command, without the builder's own label in front. */
function stageName(text: string): string {
  return /^exporting to/.test(text) ? "Exporting the image" : text.replace(/^\[railpack\] /, "").replace(/^\[[^\]]*\] /, "").trim().slice(0, 80);
}

// ---- pure: `up`'s own events -> where each service is ------------------------

/** Where `up` writes its events (src/progress.ts) when nobody asked for them elsewhere, under the state directory. */
export const EVENTS_FILE = "events.ndjson";

/** The last thing `up` said about a service in its current run. */
export interface ServiceProgress {
  stage: string;
  /** The end of what the builder or the container printed, when the stage is a failure. */
  error?: string;
  command?: string;
  /** The event's own last lines, capped: the builder's log tail, or what the container printed. */
  lines?: string[];
  /** When this run began and ended the service's build and its deploy, from the events' own clocks. */
  timing?: FeedTiming;
  /** When the stage was reported. */
  at?: string;
}

const DEPLOY_ENDS = new Set(["ready", "crashed", "unhealthy", "timeout", "failed"]);

/** One event's place in a service's timing. A build that was skipped and a container left as it was took no time: neither is recorded. */
function timed(was: FeedTiming | undefined, event: { stage: string; ts?: unknown; skipped?: unknown; unchanged?: unknown; exitCode?: unknown }): FeedTiming | undefined {
  const at = typeof event.ts === "string" && !Number.isNaN(Date.parse(event.ts)) ? event.ts : undefined;
  if (!at) return was;
  const next: FeedTiming = { ...was };
  if (event.stage === "building") next.build = { startedAt: at };
  else if ((event.stage === "built" || event.stage === "build-failed") && next.build && !next.build.finishedAt && event.skipped !== true) next.build = { ...next.build, finishedAt: at };
  else if ((event.stage === "pre-deploy-start" || event.stage === "starting") && event.unchanged !== true) next.deploy = next.deploy && !next.deploy.finishedAt ? next.deploy : { startedAt: at };
  else if (next.deploy && !next.deploy.finishedAt && (DEPLOY_ENDS.has(event.stage) || (event.stage === "pre-deploy-end" && typeof event.exitCode === "number" && event.exitCode !== 0))) next.deploy = { ...next.deploy, finishedAt: at };
  return next.build || next.deploy ? next : undefined;
}

/** The most a feed carries of a log's end. */
export const LAST_LINES = { count: 60, chars: 400 };
const tail = (lines: string[]): string[] => lines.slice(-LAST_LINES.count).map(line => (line.length > LAST_LINES.chars ? `${line.slice(0, LAST_LINES.chars - 1)}…` : line));

/**
 * The newest run in an events file (one JSON line per stage, src/progress.ts),
 * as the last event per service name. Lines that are not events are skipped.
 */
export function eventsProgress(text: string): { run?: string; services: Record<string, ServiceProgress>; ended?: boolean } {
  let run: string | undefined;
  let services: Record<string, ServiceProgress> = {};
  let ended: boolean | undefined;
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: { stage?: unknown; run?: unknown; service?: unknown; key?: unknown; lastLines?: unknown; reason?: unknown; command?: unknown; ok?: unknown; ts?: unknown; skipped?: unknown; unchanged?: unknown; exitCode?: unknown };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (typeof event.stage !== "string" || typeof event.run !== "string") continue;
    // An edit made live with no build is the daemon's line after an `up`, not a step of one: it starts no run.
    if (event.stage === "edit-live") continue;
    if (event.stage === "up-start" || event.run !== run) {
      run = event.run;
      services = {};
      ended = undefined;
    }
    if (event.stage === "up-end") {
      ended = event.ok === true;
      // Whatever was still going when `up` ended, ended with it.
      const at = typeof event.ts === "string" ? event.ts : undefined;
      if (at) {
        for (const said of Object.values(services)) {
          for (const span of [said.timing?.build, said.timing?.deploy]) if (span && !span.finishedAt) span.finishedAt = at;
        }
      }
    }
    if (typeof event.service !== "string") continue;
    const lines = Array.isArray(event.lastLines) ? event.lastLines.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "") : [];
    const kept = tail(lines);
    const error = lines.filter(entry => /error|failed|not found|denied/i.test(entry)).pop() ?? lines.pop() ?? (typeof event.reason === "string" ? event.reason : undefined);
    const timing = timed(services[event.service]?.timing, event as { stage: string });
    services[event.service] = { stage: event.stage, ...(error ? { error: error.replace(/^#\d+ /, "").trim().slice(0, 200) } : {}), ...(typeof event.command === "string" ? { command: event.command.slice(0, 120) } : {}), ...(kept.length ? { lines: kept } : {}), ...(timing ? { timing } : {}), ...(typeof event.ts === "string" ? { at: event.ts } : {}) };
  }
  return { ...(run ? { run } : {}), services, ...(ended !== undefined ? { ended } : {}) };
}

// ---- pure: a front page's headers -> may another site frame it ----------------

/**
 * Whether a page on another site may show this response in a frame, as a
 * browser decides it. `Content-Security-Policy: frame-ancestors` wins over
 * `X-Frame-Options` when both are sent; every policy sent must allow it; a
 * report-only policy forbids nothing. A source list that names sites is
 * reported as not frameable with the list, for the reader to match itself
 * against: only it knows where it is served from.
 */
export function frameFacts(headers: { csp?: string[]; xFrameOptions?: string }): Pick<FeedHttp, "frameable" | "frameBlockedBy" | "frameAncestors" | "xFrameOptions"> {
  const lists: string[][] = [];
  for (const policy of (headers.csp ?? []).flatMap(value => value.split(","))) {
    for (const directive of policy.split(";")) {
      const [name, ...sources] = directive.trim().split(/\s+/);
      if (name?.toLowerCase() === "frame-ancestors") {
        lists.push(sources.map(source => source.slice(0, 120)).slice(0, 16));
        break; // a policy's first frame-ancestors is the one that counts
      }
    }
  }
  if (lists.length) {
    const open = (sources: string[]) => sources.some(source => source === "*" || /^https?:$/i.test(source));
    const ancestors = [...new Set(lists.flat())];
    return lists.every(open) ? { frameable: true } : { frameable: false, frameBlockedBy: "content-security-policy", frameAncestors: ancestors.length ? ancestors : ["'none'"] };
  }
  const xfo = headers.xFrameOptions?.split(",").map(value => value.trim().toUpperCase()).filter(Boolean) ?? [];
  // ALLOW-FROM is obsolete: browsers ignore it, so it forbids nothing.
  const forbids = xfo.find(value => value === "DENY" || value === "SAMEORIGIN");
  return forbids ? { frameable: false, frameBlockedBy: "x-frame-options", xFrameOptions: forbids } : { frameable: true };
}

// ---- pure: /proc/self/mountinfo -> the filesystem a path lives on -----------

const PSEUDO_FS = new Set(["proc", "sysfs", "tmpfs", "devtmpfs", "devpts", "overlay", "cgroup", "cgroup2", "mqueue", "nsfs", "securityfs", "debugfs", "tracefs", "bpf", "fusectl", "configfs", "pstore", "autofs", "hugetlbfs", "ramfs", "squashfs"]);

/** The mount (other than `/`) that holds `path`, from the text of `/proc/self/mountinfo`. */
export function mountPointOf(mountinfo: string, path: string): { mountPoint: string; filesystem: string } | undefined {
  let best: { mountPoint: string; filesystem: string } | undefined;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    const point = left?.split(" ")[4]?.replace(/\\(\d{3})/g, (_all, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
    const filesystem = right?.split(" ")[0];
    if (!point || !filesystem || point === "/" || PSEUDO_FS.has(filesystem)) continue;
    if (path !== point && !path.startsWith(`${point}/`)) continue;
    if (!best || point.length > best.mountPoint.length) best = { mountPoint: point, filesystem };
  }
  return best;
}

// ---- changes: the outside working tree against its git HEAD -----------------
//
// The agent edits outside and rlocal syncs the tree in, so the machine that
// runs the stack never sees git. This is computed where the tree is, at sync
// time, and travels with it: a summary of what differs from HEAD, a unified
// diff per file, and which services each path belongs to. Bounded in size;
// ignored files never appear (git decides); files that look like they hold
// secrets are listed without their content.

export const CHANGES_PATH = "/_rlocal/changes.json";
export const CHANGES_FILE = "router/site/_rlocal/changes.json";
/** The changes document with its file list and diffs: source code, so never in the public site. See FULL_FEED_FILE. */
export const FULL_CHANGES_FILE = `${FULL_FEED_DIR}/changes.json`;
export const FULL_CHANGES_PATH = `${FULL_FEED_PREFIX}/changes.json`;

export interface ChangedFile {
  path: string;
  prevPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  /** Names of the services built from a directory that holds this path. */
  services: string[];
  /** A unified diff against HEAD. Absent for a binary file and when `withheld` says why. */
  patch?: string;
  withheld?: "secret" | "large" | "budget";
}

export interface ChangesDocument {
  version: 1;
  kind: "rlocal.changes";
  generatedAt: string;
  /** False when there is nothing to compare against; `reason` says why. */
  available: boolean;
  reason?: string;
  /** The project directory's name. Never its full path. */
  root: string;
  /** What the tree is compared with: git's HEAD, or ("seed") the commit a sandbox's workspace was seeded from, when one was named and the repository holds it. */
  base?: { ref: "HEAD" | "seed"; commit: string; subject: string; branch?: string; committedAt?: string };
  files: ChangedFile[];
  totalFiles: number;
  capped: boolean;
  additions: number;
  deletions: number;
  /** Per service with at least one changed file. */
  services: Array<{ name: string; files: number; additions: number; deletions: number }>;
  /** The IaC file itself differs from HEAD. */
  config: boolean;
}

export interface ChangesInputs {
  root: string;
  /** Each service's source directory (absolute, or relative to `root`), and whether it is a function. */
  services: Array<{ name: string; dir?: string; function?: boolean }>;
  /** The IaC file, absolute or relative to `root`. */
  configFile?: string;
  /**
   * The commit to compare the working tree with instead of HEAD: in a sandbox, the commit its workspace was seeded
   * from (the user's HEAD then), so what was uncommitted at the seed and what was committed in the sandbox since are
   * both changes. Ignored when the repository does not hold it.
   */
  base?: string;
  /** Values to blank wherever they appear in a diff. */
  secrets?: string[];
  limits?: { files?: number; fileBytes?: number; totalBytes?: number };
  now?: Date;
}

const SECRET_PATH = /(^|\/)(\.env(\..+)?|local\.env|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa)|[^/]*\.(pem|key|p12|pfx|keystore)|credentials[^/]*\.json|secrets?\.[^/]+)$/i;
const CHANGES_LIMITS = { files: 300, fileBytes: 96 * 1024, totalBytes: 768 * 1024 };

function git(root: string, args: string[]): { ok: boolean; out: string } {
  const result = spawnSync("git", ["-C", root, "-c", "core.quotepath=off", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });
  return { ok: result.status === 0 && !result.error, out: result.stdout ?? "" };
}

/** Which services a path (relative to the project root) belongs to. */
export function servicesOfPath(path: string, services: Array<{ name: string; dir?: string; function?: boolean }>): string[] {
  const owners: string[] = [];
  for (const service of services) {
    const dir = service.dir?.replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (dir !== undefined && dir !== "" && dir !== "." && (path === dir || path.startsWith(`${dir}/`))) owners.push(service.name);
    else if (service.function && /(^|\/)\.railway\/functions\//.test(path) && basename(path).replace(/\.[^.]+$/, "") === service.name) owners.push(service.name);
  }
  return owners;
}

/** The working tree under `root` against its git HEAD, or against `inputs.base` when the repository holds that commit. Never throws. */
export function changesOf(inputs: ChangesInputs): ChangesDocument {
  const limits = { ...CHANGES_LIMITS, ...inputs.limits };
  const root = inputs.root;
  const empty = (reason: string): ChangesDocument => ({ version: 1, kind: "rlocal.changes", generatedAt: (inputs.now ?? new Date()).toISOString(), available: false, reason, root: basename(root), files: [], totalFiles: 0, capped: false, additions: 0, deletions: 0, services: [], config: false });
  try {
    if (!git(root, ["rev-parse", "--is-inside-work-tree"]).ok) return empty("This project is not a git checkout, so there is no commit to compare the working tree against.");
    const against = inputs.base && /^[0-9a-f]{7,64}$/i.test(inputs.base) && git(root, ["cat-file", "-e", `${inputs.base}^{commit}`]).ok ? inputs.base : "HEAD";
    const head = git(root, ["log", "-1", "--format=%H%x00%s%x00%cI", against]);
    if (!head.ok) return empty("This checkout has no commit yet, so there is nothing to compare the working tree against.");
    const [commit = "", subject = "", committedAt = ""] = head.out.trim().split("\0");
    const branch = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).out.trim();
    const rel = (path: string | undefined) => (path === undefined ? undefined : path.startsWith("/") ? relative(root, path) : path);
    const services = inputs.services.map(service => ({ ...service, ...(service.dir !== undefined ? { dir: rel(service.dir)! } : {}) }));
    const configFile = rel(inputs.configFile);

    // Tracked files that differ from HEAD (staged or not), renames followed.
    const files: ChangedFile[] = [];
    const status = git(root, ["diff", against, "--relative", "-M", "--name-status", "-z", "--", "."]).out.split("\0");
    const kinds = new Map<string, { status: ChangedFile["status"]; prevPath?: string }>();
    for (let index = 0; index < status.length - 1; index += 1) {
      const letter = status[index]!;
      if (letter.startsWith("R") || letter.startsWith("C")) {
        const from = status[(index += 1)]!;
        const to = status[(index += 1)]!;
        kinds.set(to, letter.startsWith("R") ? { status: "renamed", prevPath: from } : { status: "added" });
      } else {
        const path = status[(index += 1)]!;
        kinds.set(path, { status: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified" });
      }
    }
    const numstat = git(root, ["diff", against, "--relative", "-M", "--numstat", "-z", "--", "."]).out.split("\0");
    for (let index = 0; index < numstat.length; index += 1) {
      const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(numstat[index]!);
      if (!match) continue;
      let path = match[3]!;
      if (path === "") {
        index += 2;
        path = numstat[index]!;
      }
      const kind = kinds.get(path) ?? { status: "modified" as const };
      files.push({ path, ...(kind.prevPath ? { prevPath: kind.prevPath } : {}), status: kind.status, additions: Number(match[1]) || 0, deletions: Number(match[2]) || 0, binary: match[1] === "-", services: servicesOfPath(path, services) });
    }
    // New files git does not track yet, minus whatever .gitignore leaves out.
    for (const path of git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."]).out.split("\0").filter(Boolean)) {
      let additions = 0;
      let binary = false;
      try {
        const stat = statSync(join(root, path));
        if (!stat.isFile()) continue;
        if (stat.size > 4 * 1024 * 1024) binary = true;
        else {
          const content = readFileSync(join(root, path));
          binary = content.subarray(0, 8000).includes(0);
          if (!binary) additions = content.length === 0 ? 0 : content.toString("utf8").replace(/\n$/, "").split("\n").length;
        }
      } catch {
        continue;
      }
      files.push({ path, status: "added", additions, deletions: 0, binary, services: servicesOfPath(path, services) });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const totalFiles = files.length;
    const listed = files.slice(0, limits.files);
    const secrets = (inputs.secrets ?? []).filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
    let budget = limits.totalBytes;
    for (const file of listed) {
      if (file.binary) continue;
      if (SECRET_PATH.test(file.path) || (file.prevPath && SECRET_PATH.test(file.prevPath))) {
        file.withheld = "secret";
        continue;
      }
      const tracked = kinds.has(file.path);
      let patch = tracked
        ? git(root, ["diff", against, "--relative", "-M", "--no-color", "--no-ext-diff", "--unified=3", "--", file.path, ...(file.prevPath ? [file.prevPath] : [])]).out
        : untrackedPatch(root, file.path);
      for (const secret of secrets) patch = patch.replaceAll(secret, "•••");
      const bytes = Buffer.byteLength(patch);
      if (bytes > limits.fileBytes) file.withheld = "large";
      else if (bytes > budget) file.withheld = "budget";
      else if (patch) {
        file.patch = patch;
        budget -= bytes;
      }
    }

    const perService = new Map<string, { name: string; files: number; additions: number; deletions: number }>();
    for (const file of files) {
      for (const name of file.services) {
        const entry = perService.get(name) ?? { name, files: 0, additions: 0, deletions: 0 };
        entry.files += 1;
        entry.additions += file.additions;
        entry.deletions += file.deletions;
        perService.set(name, entry);
      }
    }
    return {
      version: 1,
      kind: "rlocal.changes",
      generatedAt: (inputs.now ?? new Date()).toISOString(),
      available: true,
      root: basename(root),
      base: { ref: against === "HEAD" ? "HEAD" : "seed", commit, subject: subject.slice(0, 200), ...(branch ? { branch } : {}), ...(committedAt ? { committedAt } : {}) },
      files: listed,
      totalFiles,
      capped: totalFiles > listed.length,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      services: [...perService.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
      config: configFile !== undefined && files.some(file => file.path === configFile),
    };
  } catch (error) {
    return empty(`The working tree could not be compared with git: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

// A file git does not track has no diff to ask for: it is all additions.
function untrackedPatch(root: string, path: string): string {
  const text = readFileSync(join(root, path), "utf8");
  if (text === "") return `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
  const lines = text.replace(/\n$/, "").split("\n");
  return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}`;
}

/** What `changesOf` needs from a loaded project (src/load.ts): each code service's source directory and the IaC file. */
export function changesInputs(source: { plan: LocalPlan; evaluated: { root?: string; file?: string } }, secrets: string[] = []): ChangesInputs {
  return {
    root: source.evaluated.root ?? source.plan.root,
    services: source.plan.services.map(service => ({ name: service.name, ...(service.build && !service.build.clone ? { dir: service.build.context } : {}), ...(service.kind === "function" ? { function: true } : {}) })),
    ...(source.evaluated.file ? { configFile: source.evaluated.file } : {}),
    secrets,
  };
}

// ---- writing: called from cli.ts -------------------------------------------

// What rlocal's commands know, kept beside the state (never served): the
// document without its runtime half, the phase `up` is in, and what the
// runtime half needs. The published document is always rendered from this
// plus what Docker reports, by whoever writes it (a command, or the
// refresher), so a refresh can never put back a plan or a check that a
// command has since replaced.
interface Private {
  doc: FeedDocument;
  phase: FeedPhase;
  facts: Record<string, Facts>;
  secrets: string[];
  /** The `rlocal up` that set the phase, so a refresher can tell when it died mid-way. */
  upPid?: number;
  /** Each public service's route through the router, for the refresher to ask its front page. */
  routes?: Array<{ key: string; host: string; port: number; framed?: string[] }>;
  /** The router's file as it was on disk when the routes were published (its id, and the port the router says its own on): a front page is asked once the router serves that file. */
  router?: { file: string; port: number };
}

/** The filesystem a directory lives on, when the machine can say (Linux) and it is not the root. */
function mountOf(path: string): MountFacts | undefined {
  try {
    const found = mountPointOf(readFileSync("/proc/self/mountinfo", "utf8"), path);
    if (!found) return undefined;
    try {
      const fs = statfsSync(found.mountPoint);
      return { ...found, sizeBytes: fs.blocks * fs.bsize, usedBytes: (fs.blocks - fs.bfree) * fs.bsize };
    } catch {
      return found;
    }
  } catch {
    return undefined;
  }
}

const MACHINE_FILE = "machine.json";

/** Asks Docker what the project's running containers have mounted. Undefined when it could not be asked. */
function readMounts(slug: string, stateDir: string): FeedMachine["mounts"] | undefined {
  try {
    const ids = spawnSync("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${slug}`], { encoding: "utf8" });
    if (ids.status !== 0) return undefined;
    const list = ids.stdout.split("\n").filter(Boolean);
    if (!list.length) return { readAt: new Date().toISOString(), containers: [] };
    const inspected = spawnSync("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.service"}}|{{.Name}}|{{json .Mounts}}', ...list], { encoding: "utf8" });
    if (inspected.status !== 0) return undefined;
    return { readAt: new Date().toISOString(), containers: mountsOf(inspected.stdout, mountOf, stateDir) };
  } catch {
    return undefined;
  }
}

/**
 * Reads the machine's own facts and keeps them beside the feed, each with the time it was read: `what` says which
 * are read anew (the mounts change only when a container starts or goes; the guard is asked again every few seconds).
 * What could not be read keeps its last reading and that reading's time: never a newer time than the fact has.
 */
export function readMachine(stateDir: string, slug: string, what: { mounts?: boolean; guard?: boolean } = { mounts: true, guard: true }): FeedMachine | undefined {
  const was = readJson<FeedMachine>(join(stateDir, MACHINE_FILE));
  let mounts = was?.mounts;
  let guard = was?.guard;
  if (what.mounts || !mounts) mounts = readMounts(slug, stateDir) ?? mounts;
  if (what.guard || !guard) {
    try {
      const now = guardState();
      guard = { readAt: new Date().toISOString(), state: now.state, attached: now.attached, detail: now.detail };
    } catch {}
  }
  if (!mounts || !guard) return was;
  const machine: FeedMachine = { mounts, guard };
  try {
    writeAtomic(join(stateDir, MACHINE_FILE), `${JSON.stringify(machine)}\n`, 0o600);
  } catch {}
  return machine;
}

/** The subset of `Loaded` (src/load.ts) the feed needs. */
export interface FeedSource {
  plan: LocalPlan;
  evaluated: { project: { resources: Resource[] } };
  state: { dir: string; state: { secrets: Record<string, string>; slice?: { only?: string[]; without?: string[] } } };
  compose: { ps(): Container[] };
  /** The render the routes belong to, when the caller has one: its router file's id goes into the feed's record with them. */
  rendered?: { caddyfile?: string };
}

const PRIVATE_FILE = "feed.json";
const PID_FILE = "feed.pid";
let current: FeedSource | undefined;

function writeAtomic(file: string, content: string, mode = 0o644): void {
  try {
    if (readFileSync(file, "utf8") === content) return;
  } catch {}
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isMountPoint(path: string): boolean {
  try {
    return statSync(path).dev !== statSync(dirname(path)).dev;
  } catch {
    return false;
  }
}

// Each building service's progress. `up`'s own events (src/progress.ts) say
// which stage a service is in; the builder's log (src/build.ts) says which
// step of the build that is. Without events (they went to a file the caller
// named), the log alone decides. Anything older than this `up` is the
// previous run's.
// The stages at which `up` gives up on a container and records what it last printed (src/progress.ts).
const FAILURE_STAGES = new Set(["crashed", "unhealthy", "timeout", "failed", "pre-deploy-end"]);

function readProgress(stateDir: string, saved: Private): { builds: Record<string, FeedBuild>; preDeploy: Record<string, string>; lastLines: Record<string, string[]>; timings: Record<string, FeedTiming>; stages: Record<string, Said> } {
  const stages: Record<string, Said> = {};
  const builds: Record<string, FeedBuild> = {};
  const preDeploy: Record<string, string> = {};
  const lastLines: Record<string, string[]> = {};
  const timings: Record<string, FeedTiming> = {};
  const since = Date.parse(saved.doc.upStartedAt ?? "") || 0;
  let events: Record<string, ServiceProgress> = {};
  try {
    const file = join(stateDir, EVENTS_FILE);
    if (statSync(file).mtimeMs + 1000 >= since) events = eventsProgress(readFileSync(file, "utf8")).services;
  } catch {}
  for (const service of saved.doc.services) {
    const said = events[service.name];
    if (saved.phase === "starting" && said?.stage === "pre-deploy-start") preDeploy[service.key] = said.command ?? "";
    if (said?.lines && FAILURE_STAGES.has(said.stage)) lastLines[service.key] = said.lines;
    if (said?.timing) timings[service.key] = said.timing;
    if (said?.stage && said.at) stages[service.key] = { stage: said.stage, at: said.at };
    if (saved.phase !== "building" && saved.phase !== "failed") continue;
    if (!saved.facts[service.key]?.builds) continue;
    let fromLog: FeedBuild | undefined;
    try {
      const file = join(stateDir, "build", `${service.key}.log`);
      if (statSync(file).mtimeMs + 1000 >= since) fromLog = buildProgress(readFileSync(file, "utf8"));
    } catch {}
    if (said?.stage === "built") builds[service.key] = { state: "built", ...(fromLog?.step ? { step: fromLog.step } : {}) };
    else if (said?.stage === "build-failed") builds[service.key] = { state: "failed", ...(fromLog?.stage ? { stage: fromLog.stage } : {}), ...(fromLog?.step ? { step: fromLog.step } : {}), error: said.error ?? fromLog?.error ?? "build failed", ...(said.lines ? { lastLines: said.lines } : {}) };
    else if (said?.stage === "building") builds[service.key] = { state: "building", ...(fromLog?.stage ? { stage: fromLog.stage } : {}), ...(fromLog?.step ? { step: fromLog.step } : {}) };
    else if (fromLog && !said) builds[service.key] = fromLog;
  }
  return { builds, preDeploy, lastLines, timings, stages };
}

/** The path `up` gives its events when the caller named none, emptied for a new run. */
export function eventsFile(stateDir: string): string {
  const file = join(stateDir, EVENTS_FILE);
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, "", { mode: 0o600 });
  } catch {}
  return file;
}

// rlocal's own router is not part of the project: a stack with nothing else is not up.
const ofProject = (containers: Container[]): Container[] => containers.filter(row => row.service !== ROUTER_KEY);

/**
 * After an `up` that failed before anything of the project started, the
 * router is still up: it was started first so the failure can be read by
 * whatever is watching (the canvas page, Railway's dashboard). Says so, for
 * `status` and for `up` itself; undefined when that is not the situation.
 */
export function routerAlone(source: FeedSource, containers: Container[] = source.compose.ps()): string[] | undefined {
  if (containers.length === 0 || ofProject(containers).length > 0) return undefined;
  const saved = readJson<Private>(join(source.state.dir, PRIVATE_FILE));
  const phase = saved?.doc?.slug === source.plan.slug ? effectivePhase(saved, containers) : undefined;
  const failed = phase === "failed" ? Object.entries(readProgress(source.state.dir, { ...saved!, phase }).builds).filter(([, build]) => build.state === "failed").map(([key]) => saved!.doc.services.find(service => service.key === key)?.name ?? key) : [];
  return [
    phase === "failed" ? `Nothing of ${source.plan.project} is running: the last up failed${failed.length ? ` (build of ${failed.join(", ")})` : ""}.` : phase === "building" || phase === "starting" ? `Nothing of ${source.plan.project} is running yet: an up is in progress.` : `Nothing of ${source.plan.project} is running.`,
    `Only rlocal's router is up, serving that state at ${source.plan.router.canvasUrl}${FEED_PATH}. rlocal up tries again; rlocal down stops the router.`,
  ];
}

let changesSeen: { mtimeMs: number; summary: NonNullable<FeedDocument["changes"]> } | undefined;

// The changes document's summary, re-read only when the file is rewritten.
function changesSummary(stateDir: string): FeedDocument["changes"] {
  try {
    const file = join(stateDir, FULL_CHANGES_FILE);
    const { mtimeMs } = statSync(file);
    if (changesSeen?.mtimeMs === mtimeMs) return changesSeen.summary;
    const doc = JSON.parse(readFileSync(file, "utf8")) as Partial<ChangesDocument>;
    if (doc.kind !== "rlocal.changes") return undefined;
    const summary = { updatedAt: doc.generatedAt ?? new Date(mtimeMs).toISOString(), available: doc.available === true, files: doc.totalFiles ?? 0, additions: doc.additions ?? 0, deletions: doc.deletions ?? 0, services: (doc.services ?? []).map(service => service.name) };
    changesSeen = { mtimeMs, summary };
    return summary;
  } catch {
    return undefined;
  }
}

/** What the refresher last heard from each public service's front page (never served as it is: the feed carries it). */
const PROBES_FILE = "probes.json";
/** How often each front page is asked, and how old an answer may be before it is no longer passed on. */
const PROBE_EVERY_MS = 10_000;
const PROBE_FRESH_MS = 60_000;

/**
 * What to say about each public service's front page: the last answer while
 * it is fresh; "pending" while a refresher is alive to ask and has not yet;
 * nothing when nobody is asking (a reader then knows no better than to try).
 */
function heardOf(stateDir: string, saved: Private, now: number): Record<string, FeedHttp> {
  const heard: Record<string, FeedHttp> = {};
  if (!saved.routes?.length) return heard;
  const known = readJson<Record<string, FeedHttp>>(join(stateDir, PROBES_FILE)) ?? {};
  let asking: boolean | undefined;
  for (const route of saved.routes) {
    const last = known[route.key];
    if (last?.at && now - Date.parse(last.at) <= PROBE_FRESH_MS) heard[route.key] = last;
    else if ((asking ??= alive(parseInt(readText(join(stateDir, PID_FILE)) ?? "", 10) || undefined))) heard[route.key] = { state: "pending" };
  }
  return heard;
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

// A service this `up` left as it was (nothing built, its container untouched) keeps the times of the `up` that did
// build and start it: they are read back from the document being replaced.
function keptTimings(stateDir: string, now: Record<string, FeedTiming>): Record<string, FeedTiming> {
  const before = readJson<Partial<FeedDocument>>(join(stateDir, FEED_FILE));
  const timings: Record<string, FeedTiming> = {};
  for (const service of before?.services ?? []) {
    const was = service.timing;
    const next = now[service.key];
    const merged: FeedTiming = { ...(next?.build ?? was?.build ? { build: next?.build ?? was!.build! } : {}), ...(next?.deploy ?? was?.deploy ? { deploy: next?.deploy ?? was!.deploy! } : {}) };
    if (merged.build || merged.deploy) timings[service.key] = merged;
  }
  return { ...now, ...timings };
}

function render(saved: Private, containers: Container[], phase: FeedPhase, stateDir: string, seen: { stages?: Record<string, Said>; lastLines?: Record<string, string[]> } = {}): void {
  const progress = readProgress(stateDir, { ...saved, phase });
  const now = new Date();
  // Whichever spoke last about a service: `up`'s events, or what the refresher saw the container do.
  const stages = { ...progress.stages };
  for (const [key, said] of Object.entries(seen.stages ?? {})) if (!stages[key] || Date.parse(said.at) >= Date.parse(stages[key]!.at)) stages[key] = said;
  const doc = withRuntime(saved.doc, saved.facts, containers, phase, now, progress.builds, progress.preDeploy, { ...seen.lastLines, ...progress.lastLines }, { timings: keptTimings(stateDir, progress.timings), http: heardOf(stateDir, saved, now.getTime()), stages });
  // The changes document first: the public one in the site is always the summary of the full one beside it.
  try {
    writeChanges(stateDir);
  } catch {}
  const changes = changesSummary(stateDir);
  const machine = readJson<FeedMachine>(join(stateDir, MACHINE_FILE));
  const whole: FeedDocument = { ...doc, ...(changes ? { changes } : {}), ...(machine?.mounts && machine.guard ? { machine } : {}) };
  writeAtomic(join(stateDir, FULL_FEED_FILE), serialize(whole, saved.secrets), 0o600);
  writeAtomic(join(stateDir, FEED_FILE), serialize(publicFeed(whole), saved.secrets));
}

/**
 * Writes the document for this project now. `phase` is set by `up` as it
 * moves; other commands leave it out and keep the phase already recorded.
 * Never throws: the feed is a convenience, and a command must not fail on it.
 */
export function publish(source: FeedSource, options: { phase?: FeedPhase; checks?: CheckResult[]; containers?: Container[]; fresh?: boolean } = {}): void {
  try {
    current = source;
    const { plan, state } = source;
    const previous = readJson<Private>(join(state.dir, PRIVATE_FILE));
    const sameStack = previous?.doc?.slug === plan.slug;
    const instance = plan.slug.startsWith(`${slugOf(plan.project)}-`) ? plan.slug.slice(slugOf(plan.project).length + 1) : undefined;
    let doc = describe({ plan, resources: source.evaluated.project.resources, ...(instance ? { instance } : {}), ...(state.state.slice ? { slice: state.state.slice } : {}), isMountPoint, mountOf });
    const startingOver = options.phase === "building" || options.phase === "starting";
    // A check describes the stack it ran against; a new `up` starts over.
    if (sameStack && previous?.doc.checks && !startingOver) doc = { ...doc, checks: previous.doc.checks };
    if (options.checks) doc = withChecks(doc, plan, options.checks, new Date());
    const template = templateOf(plan.root);
    if (template) doc = { ...doc, template };
    const start = startOf(plan.root);
    if (start) doc = { ...doc, start };
    const upStartedAt = startingOver && (options.fresh || !(sameStack && previous?.upPid === process.pid && previous.doc.upStartedAt)) ? new Date().toISOString() : sameStack ? previous?.doc.upStartedAt : undefined;
    if (upStartedAt) doc = { ...doc, upStartedAt };
    const containers = options.containers ?? source.compose.ps();
    const phase = options.phase ?? (sameStack && previous ? effectivePhase(previous, containers) : ofProject(containers).length ? "up" : "stopped");
    const upPid = startingOver ? process.pid : options.phase ? undefined : sameStack ? previous?.upPid : undefined;
    const nameOfKey = new Set(plan.services.filter(service => service.publicUrl).map(service => service.key));
    const routes = plan.router.routes.filter(route => nameOfKey.has(route.upstream)).map(route => ({ key: route.upstream, host: route.host, port: route.listen, ...(route.external && plan.router.frameOrigins?.length ? { framed: plan.router.frameOrigins } : {}) }));
    // The file these routes belong to: the caller's own render of this plan (the routes are published before an
    // apply writes the file: seen live, about a second apart), else the file on disk.
    const routerFile = (source.rendered?.caddyfile ? routerFileId(source.rendered.caddyfile) : undefined) ?? routerFileOnDisk(state.dir);
    const saved: Private = { doc, phase, facts: factsOf(plan), secrets: secretsOf(plan, state.state.secrets), ...(upPid ? { upPid } : {}), ...(routes.length ? { routes } : {}), ...(routerFile ? { router: { file: routerFile, port: plan.router.port } } : {}) };
    // Another router file than the one the answers on record were asked under: they are of the routes before (their
    // frame headers may be the other mode's), so nothing is known of a front page until it is asked under this one.
    if (routerFile && previous?.router && previous.router.file !== routerFile) {
      try {
        writeAtomic(join(state.dir, PROBES_FILE), "{}\n", 0o600);
      } catch {}
    }
    writeAtomic(join(state.dir, PRIVATE_FILE), `${JSON.stringify(saved)}\n`, 0o600);
    render(saved, containers, phase, state.dir);
  } catch {}
}

// ---- what anyone may read, and what only a reader with the token may --------------
//
// The router serves the canvas site on the stack's public address with no
// credentials. So the documents in that site carry status and nothing else: no
// line a service or a build printed, no check's error text, no variable name,
// no file path or diff of the working tree. Everything is still written, in
// full, outside the site (FULL_FEED_FILE, FULL_CHANGES_FILE), and the router
// hands those only to a request that presents the stack's token.

/** A `detail` that rlocal words itself, from a fixed vocabulary. Anything else (a build step's command line) is not public. */
const PUBLIC_DETAIL = /^(image built|build failed|running now|last run exited \d+|keeps restarting|exited \d+|not started|crashed on start(; restarting)?|running pre-deploy|healthcheck failing|\d+\/\d+ (healthy|ready|running))$/;

/** The state document as anyone may read it. Pure. */
export function publicFeed(doc: FeedDocument): FeedDocument & { redacted: true } {
  return {
    ...doc,
    redacted: true,
    services: doc.services.map(service => {
      const { lastLines: _lines, build, detail, address, ...rest } = service;
      return {
        ...rest,
        // Where it listens, without the user (and the masked password) a connection string carries.
        ...(address !== undefined ? { address: address.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1") } : {}),
        ...(detail !== undefined && PUBLIC_DETAIL.test(detail) ? { detail } : {}),
        ...(build ? { build: { state: build.state } } : {}),
        // That one resource reads another is the shape of the graph; the names of the variables it does so through are configuration.
        refs: service.refs.map(reference => ({ ...reference, variable: "", output: "" })),
      };
    }),
    ...(doc.checks ? { checks: { ...doc.checks, results: doc.checks.results.map(result => ({ group: result.group, ok: result.ok, subject: result.subject, what: "", target: "", detail: "", to: result.to })) } } : {}),
    warnings: doc.warnings.map(warning => ({ subject: warning.subject, message: "" })),
    ...(doc.machine ? { machine: { mounts: doc.machine.mounts, guard: { ...doc.machine.guard, detail: "" } } } : {}),
  };
}

/** The changes document as anyone may read it: how much changed and in which services. No path, no diff. Pure. */
export function publicChanges(doc: ChangesDocument): ChangesDocument & { redacted: true } {
  return {
    version: doc.version,
    kind: doc.kind,
    generatedAt: doc.generatedAt,
    available: doc.available,
    root: doc.root,
    ...(doc.base ? { base: { ref: doc.base.ref, commit: doc.base.commit, subject: "", ...(doc.base.branch ? { branch: doc.base.branch } : {}), ...(doc.base.committedAt ? { committedAt: doc.base.committedAt } : {}) } } : {}),
    files: [],
    totalFiles: doc.totalFiles,
    capped: doc.capped,
    additions: doc.additions,
    deletions: doc.deletions,
    services: doc.services,
    config: doc.config,
    redacted: true,
  };
}

// The stack's token for the full documents is src/compose.ts `feedToken` (read, or made on first use): the router's
// file is rendered with it there.
export { feedToken };

/**
 * Writes the changes document: in full where only a holder of the token reads it, and its public summary in the
 * site. Also what moves a document left in the site by an older rlocal (with diffs) out of it.
 */
function writeChanges(stateDir: string, doc?: ChangesDocument): void {
  let full = doc;
  if (!full) {
    full = readJson<ChangesDocument>(join(stateDir, FULL_CHANGES_FILE));
    const served = readJson<ChangesDocument & { redacted?: boolean }>(join(stateDir, CHANGES_FILE));
    if (!full && served?.kind === "rlocal.changes" && !served.redacted) full = served;
  }
  if (!full || full.kind !== "rlocal.changes") return;
  writeAtomic(join(stateDir, FULL_CHANGES_FILE), `${JSON.stringify(full)}\n`, 0o600);
  writeAtomic(join(stateDir, CHANGES_FILE), `${JSON.stringify(publicChanges(full))}\n`);
}

// ---- where this machine came from ------------------------------------------------

/** Beside the project's directory in a sandbox: what `rlocal sandbox up --from-template` recorded about the template (src/sandbox.ts). */
export const ORIGIN_FILE = ".rlocal-origin.json";

/** The template the machine was started from, read from the file beside the project; undefined on a machine that was not. Pure but for the read. */
export function templateOf(root: string, read: (file: string) => string | undefined = readText): FeedTemplate | undefined {
  try {
    const parsed = JSON.parse(read(process.env.RLOCAL_ORIGIN_FILE ?? join(dirname(root), ORIGIN_FILE)) ?? "null") as { kind?: unknown; template?: { name?: unknown; savedAt?: unknown; from?: unknown; volumes?: unknown; automatic?: unknown; data?: unknown } } | null;
    const template = parsed?.kind === "rlocal.origin" ? parsed.template : undefined;
    if (!template || typeof template.name !== "string" || !template.name) return undefined;
    const volumes = Object.entries(template.volumes && typeof template.volumes === "object" ? (template.volumes as Record<string, { mountPath?: unknown; source?: unknown }>) : {}).flatMap(([service, fork]) =>
      typeof fork?.mountPath === "string" ? [{ service, mountPath: fork.mountPath, ...(typeof fork.source === "string" && fork.source ? { sourceVolumeInstanceId: fork.source } : {}) }] : [],
    );
    return {
      name: template.name.slice(0, 64),
      ...(typeof template.automatic === "boolean" ? { automatic: template.automatic } : {}),
      ...(template.data === "template" || template.data === "environment" ? { data: template.data } : {}),
      ...(typeof template.savedAt === "string" && !Number.isNaN(Date.parse(template.savedAt)) ? { savedAt: template.savedAt } : {}),
      ...(typeof template.from === "string" && template.from ? { from: template.from.slice(0, 64) } : {}),
      volumes: volumes.slice(0, 16),
    };
  } catch {
    return undefined;
  }
}

/** How the machine was first brought up, from the same file; undefined when it does not say. Pure but for the read. */
export function startOf(root: string, read: (file: string) => string | undefined = readText): FeedDocument["start"] {
  try {
    const parsed = JSON.parse(read(process.env.RLOCAL_ORIGIN_FILE ?? join(dirname(root), ORIGIN_FILE)) ?? "null") as { kind?: unknown; start?: unknown; reason?: unknown } | null;
    if (parsed?.kind !== "rlocal.origin" || (parsed.start !== "cold" && parsed.start !== "automatic-template" && parsed.start !== "template")) return undefined;
    return { how: parsed.start, ...(typeof parsed.reason === "string" && parsed.reason ? { reason: parsed.reason.slice(0, 200) } : {}) };
  } catch {
    return undefined;
  }
}

/** `up` begins: record the plan, and keep the document fresh from here on. */
export function begin(source: FeedSource, containers?: Container[]): void {
  feedToken(source.state.dir);
  // The changes document is written when the apply is over (src/cli.ts): it is not what an apply waits on.
  publish(source, { phase: source.plan.services.some(service => service.build && !service.prebuilt) ? "building" : "starting", fresh: true, ...(containers ? { containers } : {}) });
  startRefresher(source.state.dir, source.plan.slug);
}

/**
 * Starts the router before anything is built, so the feed is reachable from
 * the first moment of a first `up` (the router is otherwise the last thing to
 * start). It serves the canvas site, which is where the feed lives; its routes
 * to services answer 502 until those exist. The later `compose up` finds the
 * same container and leaves it alone. Resolves when the router is up or the
 * attempt is over; never rejects, and gives up after a minute.
 */
export function serveEarly(source: FeedSource & { rendered: { compose: { name: string; services: Record<string, unknown> }; caddyfile: string }; state: { dir: string } }, site?: string, containers?: Container[]): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const { plan, state, rendered } = source;
      const key = plan.router.key;
      if ((containers ?? source.compose.ps()).some(row => row.service === key && row.state === "running")) return resolve(true);
      const router = rendered.compose.services[key];
      if (!router) return resolve(false);
      writeAtomic(join(state.dir, "router", "Caddyfile"), rendered.caddyfile, 0o600);
      if (site !== undefined && !existsSync(join(state.dir, "router", "site", "index.html"))) writeAtomic(join(state.dir, "router", "site", "index.html"), site);
      // `down` reads compose.json; on a first `up` it is not there until the builds finish.
      if (!existsSync(join(state.dir, "compose.json"))) writeAtomic(join(state.dir, "compose.json"), `${JSON.stringify(rendered.compose, null, 2)}\n`, 0o600);
      const early = join(state.dir, "compose.early.json");
      writeAtomic(early, `${JSON.stringify({ name: rendered.compose.name, services: { [key]: router } }, null, 2)}\n`, 0o600);
      const child = spawn("docker", ["compose", "-p", plan.slug, "-f", early, "up", "-d", "--no-deps", "--quiet-pull", key], { stdio: "ignore" });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(false);
      }, 60_000);
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("close", code => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Beside the state, never served: what a later refresh needs to make the changes document again without loading the project. */
const CHANGES_INPUTS_FILE = "changes-inputs.json";

/** The commit a sandbox's workspace was seeded from: the sandbox's own record beside the workspace (src/seed.ts). Undefined on a machine that is not one. */
function seedHead(root: string): string | undefined {
  const head = readJson<{ head?: unknown }>(join(dirname(root), ".rlocal", "seed.json"))?.head;
  return typeof head === "string" && head ? head : undefined;
}

/**
 * Writes the changes document for a project that runs on this machine: the
 * working tree is here. In a sandbox that is the workspace, the sandbox's own
 * repository, compared with the commit it was seeded from. What the document
 * was made from (never the secrets) is kept beside the state, so the daemon
 * can make it again when an edit goes live (refreshChanges).
 */
export function publishChanges(source: FeedSource & { evaluated: { root?: string; file?: string } }): void {
  try {
    const root = source.evaluated.root ?? source.plan.root;
    if (!git(root, ["rev-parse", "--is-inside-work-tree"]).ok) return;
    const { secrets, ...inputs } = changesInputs(source, secretsOf(source.plan, source.state.state.secrets));
    const base = seedHead(root);
    writeAtomic(join(source.state.dir, CHANGES_INPUTS_FILE), `${JSON.stringify(inputs)}\n`, 0o600);
    writeChanges(source.state.dir, changesOf({ ...inputs, ...(base ? { base } : {}), ...(secrets ? { secrets } : {}) }));
  } catch {}
}

/**
 * Makes the changes document again from the repository as it is now, for the daemon: an edit that goes live with no
 * build runs no `up`, so nothing else would write it. From what the last `up` kept (the services' directories) and
 * the feed's own secrets; nothing when no `up` has published here yet. Writes nothing under a seal (quietUnderSeal:
 * asked before the work and again before the write), and nothing when the document would say what it says already.
 * Returns the milliseconds it took when it wrote, undefined otherwise. Never throws.
 */
export function refreshChanges(stateDir: string, now: Date = new Date()): number | undefined {
  try {
    const began = Date.now();
    const inputs = readJson<Omit<ChangesInputs, "secrets">>(join(stateDir, CHANGES_INPUTS_FILE));
    if (!inputs?.root || !Array.isArray(inputs.services) || quietUnderSeal(stateDir)) return undefined;
    const secrets = readJson<Private>(join(stateDir, PRIVATE_FILE))?.secrets ?? [];
    const base = seedHead(inputs.root);
    const doc = changesOf({ ...inputs, ...(base ? { base } : {}), secrets, now });
    const { generatedAt: _was, ...before } = readJson<ChangesDocument>(join(stateDir, FULL_CHANGES_FILE)) ?? ({} as ChangesDocument);
    const { generatedAt: _is, ...after } = doc;
    if (JSON.stringify(before) === JSON.stringify(after) || quietUnderSeal(stateDir)) return undefined;
    writeChanges(stateDir, doc);
    return Date.now() - began;
  } catch {
    return undefined;
  }
}

let refreshingChanges: { timer?: NodeJS.Timeout; running?: boolean; again?: boolean } | undefined;

/**
 * refreshChanges a moment from now, once for any number of calls in that moment, in a process of its own: called by
 * the daemon when a generation has gone live (after it has said so: never on an edit's way to live), so a burst of
 * edits makes the document once and the daemon's event loop does none of the work. Measured in a 1 vCPU sandbox with
 * four changed files: the git calls take 30 to 54 ms, 174 ms the first time, which is too long to hold a daemon that
 * is answering edits. One child at a time; a call while one runs makes one more when it ends.
 */
export function refreshChangesSoon(stateDir: string, delayMs = 250): void {
  const state = (refreshingChanges ??= {});
  if (state.running) {
    state.again = true;
    return;
  }
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    try {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), "--refresh-changes", stateDir], { stdio: "ignore" });
      state.running = true;
      const ended = () => {
        if (!state.running) return;
        state.running = false;
        if (state.again) {
          state.again = false;
          refreshChangesSoon(stateDir, delayMs);
        }
      };
      child.once("exit", ended);
      child.once("error", ended);
      child.unref();
    } catch {}
  }, delayMs);
  state.timer.unref();
}

/**
 * Computes the changes document here, outside, and puts it in the project's
 * sandbox beside the state feed, so a page reading the sandbox can show what
 * the agent has edited. Called by `rlocal sandbox up` around the sync. Returns
 * the number of changed files, or undefined when nothing was shipped (no
 * sandbox yet, or it did not answer). Never throws.
 *
 * On the workspace path nothing is shipped: the sandbox holds the workspace and its git repository, and the `up` inside
 * writes the document from that (publishChanges). A document made from the tree on this machine would describe a copy
 * that is not what runs, and would overwrite the true one.
 */
export async function shipChanges(source: FeedSource & { evaluated: { root: string; file?: string } }, flags: { box?: string } = {}): Promise<number | undefined> {
  try {
    const { execIn, pickBox, planInSandbox, readSaved, remoteProjectDir, workspacePath } = await import("./sandbox.ts");
    if (workspacePath()) return undefined;
    const saved = readSaved(source as never);
    if (!saved?.id) return undefined;
    const box = pickBox(saved, flags.box);
    const { readOverrides } = await import("./state.ts");
    // Every service of the project, not only the slice that runs: an edit to a service left out is still an edit.
    const whole = (() => {
      try {
        return planInSandbox((source.evaluated as unknown as { project: Parameters<typeof planInSandbox>[0] }).project, source.evaluated.root);
      } catch {
        return source.plan;
      }
    })();
    const doc = changesOf(changesInputs({ plan: whole, evaluated: source.evaluated }, [...secretsOf(source.plan, source.state.state.secrets), ...Object.values(readOverrides(source.evaluated.root))]));
    // Only the full document travels, to where the router serves it to a holder of the token; the sandbox's own feed
    // writes the public summary into the site from it (render), within a moment.
    // What this process already sent there, it does not send again (the document before a sync and after it are usually one).
    const { generatedAt: _when, ...content } = doc;
    const digest = `${box.id}:${JSON.stringify(content)}`;
    if (shipped.has(digest)) return doc.totalFiles;
    const file = `${remoteProjectDir(source.plan.slug)}/.railway/local/${FULL_CHANGES_FILE}`;
    const result = await execIn(source.evaluated.root, box, `umask 077 && mkdir -p ${dirname(file)} && cat > ${file}.tmp && mv ${file}.tmp ${file}`, { input: Buffer.from(`${JSON.stringify(doc)}\n`), timeoutMs: 30_000 });
    if (result.status === 0) shipped.add(digest);
    return result.status === 0 ? doc.totalFiles : undefined;
  } catch {
    return undefined;
  }
}

const shipped = new Set<string>();

/** `up` moved on, or ended. Uses the project `begin` was given. */
export function phase(next: FeedPhase): void {
  if (current) publish(current, { phase: next });
}

function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "service";
}

// ---- the refresher: a small detached process per running stack ----------------

const INTERVAL_MS = 2500;
/**
 * Whether a change to a file of this name (in the state directory, its `build/` or the full documents' directory) is
 * something the refresher should publish for. Its own outputs are not: the documents, what it heard from the front
 * pages, the machine's facts, and any writer's temporary file. Pure.
 */
export function wakes(name: string): boolean {
  if (!name || /\.tmp-\d+$/.test(name)) return false;
  return name === EVENTS_FILE || name === PRIVATE_FILE || name === "changes.json" || name.endsWith(".log");
}

/** The least time between two documents from the refresher. */
const RENDER_GAP_MS = 250;
/** How often the refresher asks the kernel whether the network guard is in place, while something is going on. */
const GUARD_EVERY_MS = 5000;
/** A stack counts as at rest when Docker has reported nothing for this long and no `up` is at work. */
const REST_AFTER_MS = 20_000;
/**
 * At rest, Docker and the kernel are asked this often. Each asking is a child process, and on a one-CPU sandbox a
 * `docker ps` every 2.5 s and an `nft list` every 5 s were most of the refresher's quarter of the CPU (measured).
 * Docker's events say when a container starts, dies or changes health, at once; this is only what catches what the
 * events might miss.
 */
const REST_EVERY_MS = 30_000;

/**
 * How long since the last asking before Docker (or the kernel) is asked again with nothing reported: `busyMs` while
 * something is going on (an `up` at work, or an event in the last `REST_AFTER_MS`), `REST_EVERY_MS` at rest. Pure.
 */
/**
 * How long the refresher's loop waits when nothing wakes it. Each turn reads the stack's records and writes the
 * documents again (measured on a one-CPU sandbox at rest: a tenth of the CPU at a turn every 2.5 s). At rest a turn
 * every ten seconds keeps the document's time moving; anything that happens still wakes the loop at once.
 */
export const REST_TICK_MS = 10_000;
export const restTick = (quietForMs: number, working: boolean): number => (working || quietForMs < REST_AFTER_MS ? INTERVAL_MS : REST_TICK_MS);

export function askEvery(busyMs: number, quietForMs: number, working: boolean): number {
  return working || quietForMs < REST_AFTER_MS ? busyMs : REST_EVERY_MS;
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// An `up` that was interrupted never reports how it ended; Docker still knows what runs.
function effectivePhase(saved: Private, containers: Container[]): FeedPhase {
  if ((saved.phase === "building" || saved.phase === "starting") && !alive(saved.upPid)) return ofProject(containers).length ? "up" : "failed";
  return saved.phase;
}

/** What the refresher's own code looks like now: one started from older code is replaced. */
function refresherStamp(): string {
  try {
    return String(statSync(fileURLToPath(import.meta.url)).mtimeMs);
  } catch {
    return "";
  }
}

/**
 * Whether the refresher must write nothing right now (decision seal-quiet; no switch: a status feed does not write
 * the disk under a seal): the daemon's lock file says the workspace is being sealed or is sealed. Measured on a
 * sandbox: under a freezing seal this process was the one writer of the root (two documents renamed into place
 * every few seconds, 3.7 MB in 40 s), on a filesystem with no journal that the platform copies while it is
 * written; with this, 0 bytes and no file newer than the seal in 40 s. The documents stand as they were at the
 * seal until it is lifted. `stateDir` is `<root>/.railway/local`.
 */
export function quietUnderSeal(stateDir: string): boolean {
  const lock = readJson<{ lock?: string }>(join(stateDir, "workspace", "lock.json"))?.lock;
  return lock === "sealing" || lock === "sealed";
}

function startRefresher(stateDir: string, slug: string): void {
  const stamp = refresherStamp();
  try {
    const [pid, was] = readFileSync(join(stateDir, PID_FILE), "utf8").split("\n");
    if (alive(Number(pid) || undefined)) {
      if ((was ?? "") === stamp) return;
      // From older code: the one started below takes over (the old one sees the pid file change and goes).
    }
  } catch {}
  try {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), "--refresh", stateDir, slug], { detached: true, stdio: "ignore" });
    child.unref();
    if (child.pid) writeAtomic(join(stateDir, PID_FILE), `${child.pid}\n${stamp}\n`, 0o600);
  } catch {}
}

/**
 * Stops the stack's status refresher and waits until it is gone (`rlocal down`). It is a process of its own that
 * outlives the command that started it and writes `machine.json` and the state documents on every container event:
 * left to notice by itself that the stack is gone, it wrote them once more after a `down --volumes` had returned
 * (found live: into a project directory that had been removed meanwhile, which made the directory again). Only a
 * process that is this stack's refresher is told to go: the pid file may be a copy's, or name a pid since reused.
 * `command` reads a process's command line. Returns whether one was stopped.
 */
export function stopRefresher(stateDir: string, options: { waitMs?: number; command?: (pid: number) => string; kill?: (pid: number, signal: NodeJS.Signals) => void; alive?: (pid: number) => boolean } = {}): boolean {
  const file = join(stateDir, PID_FILE);
  const pid = parseInt(readText(file) ?? "", 10) || undefined;
  const isAlive = options.alive ?? alive;
  const command = options.command ?? (id => spawnSync("ps", ["-p", String(id), "-o", "command="], { encoding: "utf8" }).stdout ?? "");
  const kill = options.kill ?? ((id, signal) => process.kill(id, signal));
  let stopped = false;
  if (pid && pid !== process.pid && isAlive(pid)) {
    const said = command(pid);
    if (said.includes("--refresh") && said.includes(stateDir)) {
      try {
        kill(pid, "SIGTERM");
      } catch {}
      const deadline = Date.now() + (options.waitMs ?? 3000);
      while (isAlive(pid) && Date.now() < deadline) spawnSync("sleep", ["0.05"]);
      if (isAlive(pid)) {
        try {
          kill(pid, "SIGKILL");
        } catch {}
        const last = Date.now() + 1000;
        while (isAlive(pid) && Date.now() < last) spawnSync("sleep", ["0.05"]);
      }
      stopped = true;
    }
  }
  try {
    if (pid && (stopped || !isAlive(pid))) rmSync(file, { force: true });
  } catch {}
  return stopped;
}

/**
 * Asks one public service for its front page through the router, as a browser
 * would arrive: the router's port on this machine, the service's host name.
 * Redirects that stay on the host are followed (a front page that sends you to
 * /login is judged by /login). Only headers are read. Never rejects.
 */
export function askFrontPage(route: { host: string; port: number }, options: { timeoutMs?: number; address?: string; asIs?: boolean; scan?: boolean } = {}): Promise<FeedHttp> {
  const began = performance.now();
  const at = new Date().toISOString();
  const timeoutMs = options.timeoutMs ?? 4000;
  const ask = (path: string, hops: number): Promise<FeedHttp> =>
    new Promise(resolve => {
      const done = (result: Omit<FeedHttp, "at">) => resolve({ ...result, at });
      const request = httpRequest({ host: options.address ?? "127.0.0.1", port: route.port, path, method: "GET", headers: { host: route.host, accept: "text/html,*/*;q=0.8", "user-agent": "rlocal-feed", ...(options.asIs ? { [AS_IS_HEADER]: AS_IS_VALUE } : {}) }, timeout: Math.max(500, timeoutMs - (performance.now() - began)) }, response => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        const page = options.scan && status >= 200 && status < 300 && /html/i.test(String(response.headers["content-type"] ?? ""));
        if (!page) response.destroy();
        if (status >= 300 && status < 400 && location && hops < 3) {
          let next: URL | undefined;
          try {
            next = new URL(location, `http://${route.host}${path}`);
          } catch {}
          if (next && next.hostname === route.host.replace(/:\d+$/, "")) return void ask(`${next.pathname}${next.search}`, hops + 1).then(resolve);
        }
        const csp = response.headers["content-security-policy"];
        const xfo = response.headers["x-frame-options"];
        // A 5xx is the router (or the app failing) answering in the app's place: its headers say nothing about the app's own page.
        const frame = status >= 500 ? {} : frameFacts({ csp: csp === undefined ? [] : Array.isArray(csp) ? csp : [csp], ...(xfo !== undefined ? { xFrameOptions: Array.isArray(xfo) ? xfo.join(",") : xfo } : {}) });
        const answer = { state: "answered" as const, status, ms: Math.round(performance.now() - began), ...frame };
        if (!page) return done(answer);
        // The start of the page itself, for a script that would leave the frame: read, never kept.
        let html = "";
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          response.destroy();
          done({ ...answer, ...(looksFrameBusting(html) ? { frameBusting: true } : {}) });
        };
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          html += chunk;
          if (html.length >= 64 * 1024) finish();
        });
        response.on("end", finish);
        response.on("error", finish);
        response.on("close", finish);
      });
      request.on("timeout", () => request.destroy(new Error("timed out")));
      request.on("error", error => done({ state: "unreachable", error: /timed out/.test(error.message) ? `no answer in ${Math.round(timeoutMs / 1000)}s` : (error as NodeJS.ErrnoException).code === "ECONNREFUSED" ? "connection refused" : error.message.slice(0, 80) }));
      request.end();
    });
  return ask("/", 0);
}

/**
 * Whether a page's own inline script looks like it leaves a frame it finds
 * itself in ("frame busting"): it compares itself with `top` and sends `top`
 * elsewhere. A guess from the page's text, and only from scripts in the page
 * itself; a script loaded from a file is not read.
 */
export function looksFrameBusting(html: string): boolean {
  for (const [, script = ""] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    const compares = /\b(top|parent)\s*!==?\s*(self|window)\b|\b(self|window)\s*!==?\s*(top|parent)\b|\b(top|parent)\.location\s*!==?\s*(self\.|window\.|document\.)?location/.test(script);
    const leaves = /\b(top|parent)\.location(\.href)?\s*=[^=]|\b(top|parent)\.location\.(replace|assign)\(/.test(script);
    if (compares && leaves) return true;
  }
  return false;
}

/**
 * What to say of a service whose address the router serves with the frame
 * headers relaxed for `origins`: `served` is what a browser gets, `own` what
 * the app itself sent (asked for with AS_IS_HEADER). When the app forbade
 * framing and what is served now names only those origins, the service is
 * frameable there, rewritten, with the app's own policy beside it.
 */
export function framedAnswer(served: FeedHttp, own: FeedHttp | undefined, origins: string[]): FeedHttp {
  if (served.state !== "answered" || served.frameable === undefined || own?.frameable !== false) return served;
  const allowed = served.frameable === true || (served.frameBlockedBy === "content-security-policy" && (served.frameAncestors ?? []).length > 0 && (served.frameAncestors ?? []).every(source => origins.includes(source)));
  if (!allowed) return served;
  const { frameBlockedBy: _by, xFrameOptions: _xfo, ...rest } = served;
  return {
    ...rest,
    frameable: true,
    frameRewritten: true,
    ...(served.frameAncestors ? { frameAncestors: served.frameAncestors } : {}),
    ...(own.frameAncestors ? { frameAncestorsOriginal: own.frameAncestors } : {}),
    ...(own.xFrameOptions ? { xFrameOptionsOriginal: own.xFrameOptions } : {}),
  };
}

/** The id of the router's file on disk (src/compose.ts `routerFileId`), when it has one. */
function routerFileOnDisk(stateDir: string): string | undefined {
  try {
    return routerFileId(readFileSync(join(stateDir, "router", "Caddyfile"), "utf8"));
  } catch {
    return undefined;
  }
}

/** The id of the file the router is serving, asked of the router on its own port; undefined when it does not say (it is starting, or its file has none). Never rejects. */
export function routerServing(port: number, timeoutMs = 1500, address = "127.0.0.1"): Promise<string | undefined> {
  return new Promise(resolve => {
    const request = httpRequest({ host: address, port, path: ROUTER_FILE_PATH, method: "GET", headers: { host: `127.0.0.1:${port}`, "user-agent": "rlocal-feed" }, timeout: timeoutMs }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text.length < 64 ? (text += chunk) : undefined));
      response.on("end", () => resolve(response.statusCode === 200 && /^[0-9a-f]{12}$/.test(text.trim()) ? text.trim() : undefined));
      response.on("error", () => resolve(undefined));
    });
    request.on("timeout", () => request.destroy(new Error("timed out")));
    request.on("error", () => resolve(undefined));
    request.end();
  });
}

/**
 * Waits until the router serves the file with this id: what an apply does after it has written the router's file and
 * before it says anything is ready or live. A router whose file did not change answers at once. Never rejects; after
 * `timeoutMs` it says what the router last said instead.
 */
export async function routerTookUp(port: number, file: string, timeoutMs = 15_000, ask: (port: number) => Promise<string | undefined> = routerServing): Promise<{ ok: boolean; ms: number; serving?: string }> {
  const began = Date.now();
  for (;;) {
    const serving = await ask(port);
    const ms = Date.now() - began;
    if (serving === file) return { ok: true, ms };
    if (ms >= timeoutMs) return { ok: false, ms, ...(serving ? { serving } : {}) };
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

/** For how long the feed holds its probes back for a router that does not serve the file the routes were published with; after it, what is served is asked all the same (the answer is then of the router as it is). */
export const ROUTER_FILE_WAIT_MS = 20_000;

/**
 * Whether the front pages are asked this turn, and whether at once. The routes say what the router's file does to
 * the frame headers (`framed`), so an answer is judged rightly only when the router serves that file: asked before
 * the router has taken it up, a page reads as the mode before (found live: after --preview-headers app the feed said
 * "not frameable" with the dashboard as the only ancestor). `wanted` is the file the routes were published with,
 * `serving` what the router says, `probedUnder` the file the answers on record were taken under. Pure.
 */
export function probeTurn(input: { wanted?: string; serving?: string; probedUnder?: string; waitedMs: number; sinceAskedMs: number; unknown: boolean }): { ask: boolean; again: boolean } {
  const inStep = !input.wanted || input.serving === input.wanted || input.waitedMs >= ROUTER_FILE_WAIT_MS;
  if (!inStep) return { ask: false, again: true };
  return { ask: input.sinceAskedMs >= PROBE_EVERY_MS || input.unknown || (input.wanted !== undefined && input.probedUnder !== input.wanted), again: false };
}

/** One route's front page as the feed reports it: asked as a browser would, and, where the router relaxes the frame headers, once more for the app's own. */
async function askRoute(route: { host: string; port: number; framed?: string[] }): Promise<FeedHttp> {
  if (!route.framed?.length) return askFrontPage(route);
  const [served, own] = await Promise.all([askFrontPage(route, { scan: true }), askFrontPage(route, { asIs: true })]);
  return framedAnswer(served, own, route.framed);
}

/**
 * An app that stops answering has not changed its mind about frames: what its
 * own page last said about them is kept beside the new answer, so a reader
 * that knew not to frame it still knows.
 */
export function rememberFrame(answer: FeedHttp, last: FeedHttp | undefined): FeedHttp {
  if (answer.frameable !== undefined || last?.frameable === undefined) return answer;
  return {
    ...answer,
    frameable: last.frameable,
    ...(last.frameBlockedBy ? { frameBlockedBy: last.frameBlockedBy } : {}),
    ...(last.frameAncestors ? { frameAncestors: last.frameAncestors } : {}),
    ...(last.xFrameOptions ? { xFrameOptions: last.xFrameOptions } : {}),
    ...(last.frameRewritten ? { frameRewritten: true } : {}),
    ...(last.frameAncestorsOriginal ? { frameAncestorsOriginal: last.frameAncestorsOriginal } : {}),
    ...(last.xFrameOptionsOriginal ? { xFrameOptionsOriginal: last.xFrameOptionsOriginal } : {}),
    ...(last.frameBusting ? { frameBusting: true } : {}),
  };
}

/**
 * Whether the refresher has made its last write: nothing of the project has
 * run for two looks, and the router that serves the document is gone too.
 * While the router is up the document is still being read, so it is still
 * being written.
 */
export function refresherIsDone(idleLooks: number, routerRuns: boolean): boolean {
  return idleLooks >= 2 && !routerRuns;
}

// Publishes the document again whenever something it describes changes: a
// container starts, dies or turns healthy (Docker's own events), or `up`
// reports a stage (its events file grows). So a reader sees FAILED, or
// healthy, when it happens, not at the next tick; with nothing happening it
// still looks every INTERVAL_MS, which is what catches anything the events
// missed. It knows nothing about the IaC file: the plan and the last check
// are whatever the last rlocal command recorded. It lives as long as anything
// of the stack does, the router included: while the router serves the
// document, the document is kept current, so a reader can tell a stack that
// settled (a failed up, with only the router left) from a machine that went
// away.
async function refresh(stateDir: string, slug: string): Promise<void> {
  const { ContainerEvents, containerLogs, containersAsync } = await import("./docker.ts");
  const events = new ContainerEvents(slug);
  // `up`'s stages and the builder's logs land in files: a change to either is something to show.
  let wake: (() => void) | undefined;
  let dirty = false;
  const watchers: FSWatcher[] = [];
  const watchFile = (path: string) => {
    try {
      watchers.push(
        fsWatch(path, (_event, name) => {
          // Only what others write: `up`'s events, a build log, the private document a command just published, a changes
          // document that just arrived. Never this process's own writes, or every document it wrote would ask for the next.
          if (!wakes(String(name ?? ""))) return;
          dirty = true;
          wake?.();
        }),
      );
    } catch {}
  };
  watchFile(stateDir);
  watchFile(join(stateDir, "build"));
  watchFile(join(stateDir, FULL_FEED_DIR));
  const done = () => {
    events.close();
    for (const watcher of watchers) watcher.close();
  };
  let empty = 0;
  let asked = 0;
  // The router's file the answers on record were asked under, and since when the one now wanted has been waited for.
  let probedUnder: string | undefined;
  let waitingFor: string | undefined;
  let waitingSince = Date.now();
  let last = 0;
  let crashed: Record<string, Said> = {};
  const crashLines: Record<string, string[]> = {};
  // The machine's own facts: mounts when a container starts or goes, the guard every few seconds; both at once to begin with.
  let guardReadAt = 0;
  let firstLook = true;
  let rows: Container[] | undefined;
  let askedDocker = 0;
  // When Docker last reported anything: at rest it is asked far less often.
  let lastEventAt = Date.now();
  // How long the loop waits when nothing wakes it (a Docker event and a file of `up`'s always do, at once).
  let tick = INTERVAL_MS;
  for (;;) {
    // At most four documents a second, however fast things happen (a container event still gets its document within 250 ms).
    const since = Date.now() - last;
    if (since < RENDER_GAP_MS) await new Promise(resolve => setTimeout(resolve, RENDER_GAP_MS - since));
    else if (!dirty) await Promise.race([events.wait(tick), new Promise<void>(resolve => (wake = resolve))]);
    wake = undefined;
    // Sealed, with the seal-quiet switch on: nothing is read from Docker and nothing is written; what woke the loop
    // is kept for the first turn after the seal.
    if (quietUnderSeal(stateDir)) {
      await new Promise(resolve => setTimeout(resolve, 500));
      dirty = true;
      continue;
    }
    dirty = false;
    last = Date.now();
    const saved = readJson<Private>(join(stateDir, PRIVATE_FILE));
    if (!saved?.doc || saved.doc.slug !== slug) return done();
    try {
      // Another refresher has taken over this stack.
      if (parseInt(readFileSync(join(stateDir, PID_FILE), "utf8"), 10) !== process.pid) return done();
    } catch {}
    // A container that exits non-zero has crashed, whatever its restart policy then does: said from that moment, with what it last printed.
    const happened = events.drain();
    crashed = crashStages(crashed, happened);
    for (const event of happened) {
      if (event.action !== "die" || (event.exitCode ?? 0) === 0 || !event.service || !event.name) continue;
      try {
        const lines = [...new Set(containerLogs(event.name, 60).split("\n").map(text => text.trimEnd()))].filter(Boolean).slice(-12);
        if (lines.length) crashLines[event.service] = lines;
      } catch {}
    }
    for (const key of Object.keys(crashLines)) if (!crashed[key]) delete crashLines[key];
    const moved = firstLook || happened.some(event => event.action === "start" || event.action === "destroy" || event.action === "die");
    if (happened.length) lastEventAt = Date.now();
    const working = saved.phase === "building" || saved.phase === "starting";
    tick = restTick(Date.now() - lastEventAt, working);
    const guardDue = Date.now() - guardReadAt >= askEvery(GUARD_EVERY_MS, Date.now() - lastEventAt, working);
    if (moved || guardDue) {
      readMachine(stateDir, slug, { mounts: moved, guard: guardDue });
      if (guardDue) guardReadAt = Date.now();
      firstLook = false;
    }
    // Docker is asked only when it said something happened, or the fallback interval has passed: a build that prints
    // a hundred lines a second moves the document's build step, not the containers.
    if (happened.length || !rows || Date.now() - askedDocker >= askEvery(INTERVAL_MS, Date.now() - lastEventAt, working)) {
      rows = await containersAsync(slug);
      askedDocker = Date.now();
    }
    const now = effectivePhase(saved, rows);
    // Nothing of the project runs and no `up` is at work.
    const idle = ofProject(rows).length === 0 && now !== "building" && now !== "starting";
    empty = idle ? empty + 1 : 0;
    // The router is what serves the document: while it runs, somebody may be reading.
    const served = rows.some(row => row.service === ROUTER_KEY && row.state === "running");
    // Each public service that runs is asked for its front page, at once when it first runs and every few seconds after.
    const running = new Set(rows.filter(row => row.state === "running").map(row => row.service));
    const routes = (saved.routes ?? []).filter(route => running.has(route.key));
    const known = readJson<Record<string, FeedHttp>>(join(stateDir, PROBES_FILE)) ?? {};
    // ...and on every look while one has yet to give a real answer (it is still starting): a reader waits on that word.
    // ...and only of a router that serves the file these routes were published with (`probeTurn`).
    const wantedFile = saved.router?.file;
    const due = Date.now() - asked >= PROBE_EVERY_MS || routes.some(route => known[route.key]?.frameable === undefined) || (wantedFile !== undefined && probedUnder !== wantedFile);
    const serving = routes.length && due && saved.router ? await routerServing(saved.router.port) : undefined;
    if (wantedFile !== waitingFor) [waitingFor, waitingSince] = [wantedFile, Date.now()];
    const turn = probeTurn({ ...(wantedFile ? { wanted: wantedFile } : {}), ...(serving ? { serving } : {}), ...(probedUnder ? { probedUnder } : {}), waitedMs: Date.now() - waitingSince, sinceAskedMs: Date.now() - asked, unknown: routes.some(route => known[route.key]?.frameable === undefined) });
    if (routes.length && due && turn.again) dirty = true;
    if (routes.length && due && turn.ask) {
      asked = Date.now();
      probedUnder = wantedFile;
      try {
        const answers = await Promise.all(routes.map(async route => [route.key, rememberFrame(await askRoute(route), known[route.key])] as const));
        // The routes moved to another file while the pages were asked (an apply published meanwhile, and dropped the
        // answers on record): these are of the routes before, and are not written over that (seen live: one such
        // answer stood for two seconds). The next turn asks under the new file.
        if (readJson<Private>(join(stateDir, PRIVATE_FILE))?.router?.file !== wantedFile) {
          probedUnder = undefined;
          dirty = true;
        } else writeAtomic(join(stateDir, PROBES_FILE), `${JSON.stringify(Object.fromEntries(answers))}\n`, 0o600);
      } catch {}
    } else if (!routes.length && Object.keys(known).length) {
      try {
        writeAtomic(join(stateDir, PROBES_FILE), "{}\n", 0o600);
      } catch {}
    }
    try {
      // A failed up stays failed for whoever reads it next; only a stack that is gone is stopped.
      render(saved, rows, empty >= 2 && now !== "failed" ? "stopped" : now, stateDir, { stages: crashed, lastLines: crashLines });
    } catch {}
    if (refresherIsDone(empty, served)) return done();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--refresh" && process.argv[3] && process.argv[4]) {
  void refresh(process.argv[3], process.argv[4]);
}
// The daemon's refresh of the changes document, in a process of its own (refreshChangesSoon).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv[2] === "--refresh-changes" && process.argv[3]) {
  refreshChanges(process.argv[3]);
}
