import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { projectSlug, slugify } from "./graph.ts";
import type { ProjectDefinition, Resource, VariableValue } from "./graph.ts";
import { DATABASE_RECIPES, httpHealthcheck } from "./recipes.ts";
import { ALPHANUMERIC, parseGenerator } from "./state.ts";

// graph -> local plan. Pure: every outside fact (free ports, stored secrets,
// local overrides, where a GitHub repo lives on disk) comes in through
// `PlanInputs`, so the same graph always plans the same way and the unit
// tests run without Docker.

export type Origin =
  | "railway" // provided by the platform (RAILWAY_*, PORT)
  | "database" // part of the database's variable set
  | "bucket" // bucket credentials
  | "config" // written in the IaC file
  | "generated" // secret(...) generator, generated once and kept
  | "override" // .railway/local.env
  | "environment" // read from the live environment this plan was made from
  | "missing"; // preserve() or shared variable with no local value

export interface VarEntry {
  value: string;
  origin: Origin;
  /** Where the value points, e.g. "db.DATABASE_URL". */
  detail?: string;
  /** The value with secrets hidden; set only when it holds one. */
  masked?: string;
}

export interface BuildSpec {
  context: string;
  builder: "railpack" | "dockerfile";
  dockerfile?: string;
  buildCommand?: string;
  startCommand?: string;
  tag: string;
  /** Set when the source is a GitHub repository other than this checkout. */
  clone?: { repo: string; branch?: string; directory: string };
}

export interface LocalService {
  key: string;
  name: string;
  address: string;
  kind: "database" | "code" | "image" | "function";
  engine?: string;
  image: string;
  build?: BuildSpec;
  /** Start command that replaces the image's own entrypoint. */
  start?: string;
  preDeploy: string[];
  cron?: string;
  port?: number;
  healthcheck?: { test: string; timeoutSec: number; path?: string };
  replicas: number;
  declaredReplicas: number;
  restart: string;
  user?: string;
  env: Record<string, VarEntry>;
  privateDomain: string;
  publicDomain?: string;
  /** Scheme and domain: http on a local route, https on a real domain. */
  publicUrl?: string;
  tcp: Array<{ internal: number; host: number }>;
  /** `hostPath` is set when the slice mounts a directory that already holds the data. */
  volumes: Array<{ volume: string; mountPath: string; hostPath?: string }>;
  /** Runs an image the slice named, in place of building the service's source. */
  prebuilt?: boolean;
  /**
   * Runs the image the environment's latest successful deployment ran. `ref`
   * is what is pulled: the image pinned to the deployment's digest when the
   * API gave one. `up` proves it can be pulled (src/images.ts) and says so
   * when it cannot.
   */
  deployed?: { image: string; ref: string; digest?: string; deploymentId?: string };
  /** What to build and run instead when the deployed image cannot be pulled. */
  fallback?: { build: BuildSpec; image: string; start?: string; preDeploy: string[] };
  /** Built from the working tree because the slice named it as under edit. */
  tree?: boolean;
  /** Keys of services that must be ready first. */
  dependsOn: string[];
  /** Variables that point at another resource. */
  refs: Array<{ variable: string; target: string; output: string }>;
  /**
   * How an edit reaches this service (decision edits-reach-a-dev-server): set by `planDev` after the plan is made.
   * With `dev`, the service's source directory is mounted read-only over the image's and no image is built on an
   * edit. Absent: the service runs its image as built, and an edit is a build.
   */
  dev?: DevSpec;
  /** What the service is running, in the words /state and the feed use. Absent on a plan `planDev` has not seen. */
  mode?: ServiceMode;
  /** How the mode was chosen: the rule that found the dev command, that it was set, or why there is none. */
  modeChosen?: string;
  /** What was read of its source to find a dev command, every candidate with its rule, and why each one tried was given up. */
  devFound?: DevFound;
}

/** What a service is running: a dev server that reloads by itself, its start command restarted on an edit, or the image as built. */
export type ServiceMode = "dev server" | "restarts on edit" | "production image";

export interface DevSpec {
  /** The dev command; absent: the production start command, on the mounted tree. */
  command?: string;
  /** What an edit needs of it (src/dev-command.ts): its own reload seen in its output, nothing, or a restart. */
  reload: "watches" | "on-request" | "none";
  /** Where the source is mounted in the container: the image's working directory. */
  mount: string;
  /** Directories under `mount` that stay the image's own (dependencies and build output), by name. */
  keep: string[];
  /**
   * The install a change to a manifest or a lockfile runs in the dev container (src/dev-command.ts
   * `installInPlace`); absent: such a change is a real image build.
   */
  install?: string;
}

export interface LocalBucket {
  name: string;
  bucket: string;
}

export interface Route {
  domain: string;
  host: string;
  upstream: string;
  port: number;
  /** A real domain supplied from outside, not a `*.localhost` name. */
  external: boolean;
  /** Port the router accepts this route on. */
  listen: number;
}

/** A service in the slice reads variables that point at a service the slice leaves out. */
export interface OffReference {
  service: string;
  target: string;
  variables: string[];
  /** The private name the variables hold, and the port when the target declares one. */
  host: string;
  port?: number;
  /** The target was named with --attach-private-network: in a sandbox this reference reaches the environment's real service. */
  attached?: boolean;
}

/** The words for a service a sandbox is attached to for real. Loud on purpose: it is the one way a sandbox writes production. */
export function attachedMessage(name: string): string {
  return `ATTACHED TO THE ENVIRONMENT'S REAL ${name} (--attach-private-network): in a sandbox, anything here that talks to ${name} talks to the running service and its real data. Writes there are NOT contained. Run without the option to detach.`;
}

/** The words for an off reference, the same in the plan, the check and the MCP results. */
export function offReferenceMessage(service: string, target: string, variables: string[]): string {
  return `${service} references ${target} (${variables.join(", ")}), which is off in this slice: add ${target} to the slice or it will not resolve. It never reaches the environment's real ${target}.`;
}

/** The references of `service` that do not resolve in this slice (their target is off, and not attached for real), each as the plan's own sentence. Pure. */
export function deadReferences(plan: { offRefs: Array<{ service: string; target: string; variables: string[]; attached?: boolean }> }, service: string): string[] {
  return plan.offRefs.filter(reference => reference.service === service && !reference.attached).map(reference => offReferenceMessage(reference.service, reference.target, reference.variables));
}

export interface Note {
  subject: string;
  message: string;
}

export interface LocalPlan {
  project: string;
  slug: string;
  root: string;
  environment: string;
  services: LocalService[];
  buckets: LocalBucket[];
  /** `endpoint` is what services get; `hostEndpoint` is the same server from this machine. */
  storage?: { key: string; port: number; accessKey: string; secretKey: string; endpoint: string; hostEndpoint: string };
  router: { key: string; port: number; routes: Route[]; canvasUrl: string; canvasSites: Array<{ host: string; listen: number; external: boolean }>; /** Origins allowed to frame the published addresses (src/preview-headers.ts); set by load.ts from the state, in a sandbox only. */ frameOrigins?: string[] };
  volumes: string[];
  /** Services the slice leaves out, by name. */
  off: string[];
  /** References from a service in the slice to one that is off: each is a dead address here, by design. */
  offRefs: OffReference[];
  /** Environment services a sandbox is attached to for real (--attach-private-network), with their private names. */
  attached: Array<{ name: string; host: string }>;
  /** Declared in the file, deliberately not reproduced locally. */
  notEmulated: Note[];
  warnings: Note[];
  /** Reasons `up` must refuse this plan: starting it could only fail, far from the cause. Also listed in `warnings`. */
  blocked?: Note[];
}

/**
 * The part of the project to run. An agent rarely needs everything: it picks
 * the services under test, the images to reuse and the data to bring.
 */
export interface Slice {
  /** Services to run, by name. The databases they read come along. Absent means all. */
  only?: string[];
  /** Services left out even when a running one reads them. */
  without?: string[];
  /** An existing image to run for a service, in place of building its source. */
  images?: Record<string, string>;
  /**
   * A directory that already holds a volume's data, by volume name, or by
   * service name when that service has one volume. Bound in place of a new,
   * empty Docker volume: this is how a forked production volume is used.
   */
  mounts?: Record<string, string>;
  /**
   * Services being edited: built from the working tree. Only means something
   * when the plan knows a live environment, where every other service runs
   * the image its last successful deployment ran.
   */
  tree?: string[];
  /**
   * Services of the ENVIRONMENT (left out of the slice) that a sandbox may reach for real, at their private
   * names. Asked for by name with --attach-private-network; nothing else of the environment is reachable
   * from a sandbox (src/isolation.ts). Means nothing on a laptop.
   */
  attach?: string[];
}

/** What a service's latest successful deployment in the live environment ran. */
export interface DeployedImage {
  image: string;
  digest?: string;
  deploymentId?: string;
  /** The commands that deployment ran with: an image goes with its own. */
  startCommand?: string | null;
  preDeployCommand?: string[] | null;
  /**
   * Where that deployment mounts its volumes, by volume name. The image and its
   * start command were written for these paths (an entrypoint that takes
   * ownership of its working directory, a `--dir`), so the volume goes there
   * here too, whatever path the file would have picked.
   */
  mounts?: Record<string, string>;
}

export interface PlanInputs {
  root: string;
  environment: string;
  /** First port the router may bind, already known to be free (or ours). */
  routerPort: number;
  /** Stable host port for a TCP proxy. */
  hostPort(key: string, internal: number): number;
  secret(key: string, length: number, alphabet: string): string;
  overrides: Record<string, string>;
  /** Local directory for a `github(owner/repo)` source, and whether it is a clone to fetch. */
  resolveRepo(repo: string): { directory: string; clone: boolean };
  /** Local replicas to run when a service declares more than one. */
  maxReplicas: number;
  /** Keeps this copy apart from another running copy of the same project. */
  instance?: string;
  /**
   * Real domains that already reach the router, by service name (and
   * "canvas"). Set when something in front terminates TLS and forwards to the
   * router's port, as a Railway sandbox's published domains do. A service
   * listed here gets `https://<domain>` instead of a `*.localhost` route.
   * `domain@port` names the router port that domain forwards to, for a front
   * door that gives every domain its own port.
   */
  publicDomains?: Record<string, string>;
  slice?: Slice;
  /**
   * From a live environment, by service name: the image each service's latest
   * successful deployment ran. A service the slice does not name as `tree`
   * runs it in place of a build.
   */
  deployed?: Record<string, DeployedImage>;
  /**
   * From a live environment, by service name: the variables that service runs
   * with there. Data that was initialised in that environment (a forked
   * Postgres volume) only accepts these, so a database whose volume the slice
   * mounts takes its credentials from here in place of generating them.
   */
  credentials?: Record<string, Record<string, string>>;
  /** Whether a directory the slice mounts already has files in it. Defaults to looking. */
  holdsData?(directory: string): boolean;
}

export const ROUTER_KEY = "railway-router";
export const STORAGE_KEY = "railway-storage";
export const CRON_KEY = "railway-cron";
export const STORAGE_PORT = 7070;
export const FUNCTION_PORT = 3000;
export const DEFAULT_PORT = 8080;

const TEMPLATE = /\$\{\{\s*([^}]+?)\s*\}\}/g;
const SECRET_NAME = /(PASSWORD|SECRET|TOKEN|PRIVATE_KEY|ACCESS_KEY|API_KEY)/;

interface RawVar {
  template: string;
  origin: Origin;
  detail?: string;
  secret?: boolean;
}

export function planLocal(project: ProjectDefinition, inputs: PlanInputs): LocalPlan {
  const slug = projectSlug(project.name, inputs.instance);
  const warnings: Note[] = [];
  const notEmulated: Note[] = [];
  const blocked: Note[] = [];
  const baseDomain = `${slug}.localhost`;
  const portSuffix = inputs.routerPort === 80 ? "" : `:${inputs.routerPort}`;
  const external: Record<string, string> = {};
  const externalPort: Record<string, number> = {};
  for (const [name, value] of Object.entries(inputs.publicDomains ?? {})) {
    const [domain, port] = value.split("@");
    external[name] = domain!;
    if (port) externalPort[name] = Number(port);
  }
  const domainFor = (name: string, key: string) => external[name] ?? `${key}.${baseDomain}${portSuffix}`;

  const serviceResources = project.resources.filter(resource => resource.type === "service" || resource.type === "database");
  const bucketResources = project.resources.filter(resource => resource.type === "bucket");
  const byAddress = new Map(project.resources.map(resource => [resource.address, resource]));

  // 1. Names. A Railway service is addressed by name in `${{name.VAR}}` and by
  //    a slug of it on the private network.
  const keys = new Map<string, string>();
  const used = new Set([ROUTER_KEY, STORAGE_KEY, CRON_KEY]);
  for (const resource of serviceResources) {
    let key = slugify(resource.name);
    for (let suffix = 2; used.has(key); suffix += 1) key = `${slugify(resource.name)}-${suffix}`;
    used.add(key);
    keys.set(resource.address, key);
  }

  // 2. Which services are public. IaC declares custom domains only (Railway
  //    generates service domains), so a service also counts as public when
  //    another variable reads its RAILWAY_PUBLIC_DOMAIN or it has an HTTP
  //    healthcheck.
  const publicNames = new Set<string>();
  for (const resource of serviceResources) {
    const networking = resource.networking ?? {};
    if (Object.keys(networking.customDomains ?? {}).length || Object.keys(networking.serviceDomains ?? {}).length) {
      publicNames.add(resource.name);
    }
    if (resource.type === "service" && resource.deploy?.healthcheckPath && !resource.deploy.cronSchedule) publicNames.add(resource.name);
    if (resource.kind === "function" && !resource.deploy?.cronSchedule) publicNames.add(resource.name);
    for (const value of Object.values(resource.variables ?? {})) {
      if (value.type === "reference" && value.output === "RAILWAY_PUBLIC_DOMAIN") {
        const target = byAddress.get(value.resource);
        if (target) publicNames.add(target.name);
      }
      const text = literalText(value);
      for (const match of text.matchAll(TEMPLATE)) {
        const { namespace, name } = splitReference(match[1]!);
        if (name === "RAILWAY_PUBLIC_DOMAIN") publicNames.add(namespace ?? resource.name);
      }
    }
  }

  // 3. Buckets share one S3-compatible server.
  const buckets: LocalBucket[] = bucketResources.map(resource => ({ name: resource.name, bucket: `${slugify(resource.name)}-local` }));
  const storage = buckets.length
    ? {
        key: STORAGE_KEY,
        port: STORAGE_PORT,
        accessKey: inputs.secret("storage.ACCESS_KEY_ID", 20, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"),
        secretKey: inputs.secret("storage.SECRET_ACCESS_KEY", 40, ALPHANUMERIC),
        // Credentials point at the private name: every runtime resolves it,
        // while `*.localhost` is loopback to some (see the note on public domains).
        endpoint: `http://storage.railway.internal:${STORAGE_PORT}`,
        hostEndpoint: `http://storage.${baseDomain}${portSuffix}`,
      }
    : undefined;

  // 4. Raw variables per namespace, still holding `${{...}}` templates.
  const raw = new Map<string, Record<string, RawVar>>();
  let services: LocalService[] = [];
  const slice = inputs.slice ?? {};
  const names = new Set(serviceResources.map(resource => resource.name));
  for (const [option, listed] of [["only", slice.only ?? []], ["without", slice.without ?? []], ["image", Object.keys(slice.images ?? {})], ["tree", slice.tree ?? []], ["attach-private-network", slice.attach ?? []]] as const) {
    const unknown = listed.filter(name => !names.has(name));
    if (unknown.length) throw new Error(`Slice names ${unknown.join(", ")} (${option}), but the project has no such service. It has: ${[...names].join(", ")}.`);
  }
  const both = (slice.tree ?? []).filter(name => slice.images?.[name]);
  if (both.length) throw new Error(`Slice names ${both.join(", ")} as both tree and image. A service is built from the working tree or runs an image, not both.`);
  const mountsUsed = new Set<string>();

  for (const resource of serviceResources) {
    const key = keys.get(resource.address)!;
    const deploy = resource.deploy ?? {};
    const isDatabase = resource.type === "database";
    const recipe = isDatabase ? DATABASE_RECIPES[resource.engine ?? ""] : undefined;
    const kind: LocalService["kind"] = isDatabase
      ? "database"
      : resource.kind === "function"
        ? "function"
        : resource.source?.type === "image" || resource.source?.image
          ? "image"
          : "code";

    if (resource.kind === "template" || resource.source?.type === "template") {
      warnings.push({ subject: resource.name, message: "template sources have no local equivalent; skipped" });
      continue;
    }
    if (isDatabase && !recipe) {
      warnings.push({ subject: resource.name, message: `database engine "${resource.engine}" has no variable recipe; it runs with the variables in the file only` });
    }

    const vars: Record<string, RawVar> = {};
    const declared = resource.variables ?? {};
    const privateDomain = `${key}.railway.internal`;
    const isPublic = publicNames.has(resource.name);
    const cron = deploy.cronSchedule ?? undefined;

    // Port the service listens on: its own PORT variable, then a declared
    // domain's port, then the platform default.
    const declaredPort = Number(literalText(declared.PORT));
    const domainPort = firstDomainPort(resource);
    const port = isDatabase
      ? recipe?.port
      : Number.isInteger(declaredPort) && declaredPort > 0
        ? declaredPort
        : kind === "function"
          ? FUNCTION_PORT
          : domainPort ?? DEFAULT_PORT;

    const tcpPorts = new Set<number>(Object.keys(resource.networking?.tcpProxies ?? {}).map(Number).filter(Number.isInteger));
    if (recipe) tcpPorts.add(recipe.port);
    const tcp = [...tcpPorts].map(internal => ({ internal, host: inputs.hostPort(key, internal) }));

    const serviceVolumes: LocalService["volumes"] = [];
    for (const attachment of Object.values(resource.volumeAttachments ?? {})) {
      const volume = byAddress.get(attachment.volume);
      serviceVolumes.push({ volume: slugify(volume?.name ?? attachment.volume.split(".").slice(1).join(".")), mountPath: attachment.mountPath });
    }
    for (const [name, mount] of Object.entries(resource.volumeMounts ?? {})) {
      if (mount?.mountPath) serviceVolumes.push({ volume: slugify(name), mountPath: mount.mountPath });
    }
    if (isDatabase && resource.defaultMountPath && serviceVolumes.length === 0) {
      serviceVolumes.push({ volume: `${key}-data`, mountPath: resource.defaultMountPath });
    }
    // A service that runs the environment's image runs it where that image
    // has its volume. Otherwise a NEW volume sits at a path the image never
    // prepared: root's, and closed to the user the entrypoint drops to
    // (redis:8.2 takes ownership of /data, not of the file's /bitnami).
    const ownImage = slice.tree?.includes(resource.name) || (kind === "code" && slice.images?.[resource.name] !== undefined);
    const ran = ownImage ? undefined : inputs.deployed?.[resource.name];
    if (ran?.image && ran.mounts) {
      const paths = Object.entries(ran.mounts);
      for (const volume of serviceVolumes) {
        const path = paths.find(([name]) => slugify(name) === volume.volume)?.[1] ?? (serviceVolumes.length === 1 && paths.length === 1 ? paths[0]![1] : undefined);
        if (!path || path === volume.mountPath) continue;
        notEmulated.push({ subject: resource.name, message: `the file mounts its volume at ${volume.mountPath}; mounted at ${path}, where the environment's deployment has it` });
        volume.mountPath = path;
      }
    }
    for (const volume of serviceVolumes) {
      const named = slice.mounts?.[volume.volume] !== undefined ? volume.volume : serviceVolumes.length === 1 && slice.mounts?.[resource.name] !== undefined ? resource.name : undefined;
      if (named === undefined) continue;
      volume.hostPath = slice.mounts![named]!;
      mountsUsed.add(named);
    }

    const provided: Record<string, string | undefined> = {
      RAILWAY_ENVIRONMENT: inputs.environment,
      RAILWAY_ENVIRONMENT_NAME: inputs.environment,
      RAILWAY_ENVIRONMENT_ID: stableId(slug, "environment", inputs.environment),
      RAILWAY_PROJECT_NAME: project.name,
      RAILWAY_PROJECT_ID: stableId(slug, "project"),
      RAILWAY_SERVICE_NAME: resource.name,
      RAILWAY_SERVICE_ID: stableId(slug, "service", resource.name),
      RAILWAY_DEPLOYMENT_ID: stableId(slug, "deployment", resource.name),
      RAILWAY_PRIVATE_DOMAIN: privateDomain,
      RAILWAY_PUBLIC_DOMAIN: isPublic ? domainFor(resource.name, key) : undefined,
      RAILWAY_TCP_PROXY_DOMAIN: tcp.length ? "localhost" : undefined,
      RAILWAY_TCP_PROXY_PORT: tcp.length ? String(tcp[0]!.host) : undefined,
      RAILWAY_TCP_APPLICATION_PORT: tcp.length ? String(tcp[0]!.internal) : undefined,
      RAILWAY_VOLUME_NAME: serviceVolumes[0]?.volume,
      RAILWAY_VOLUME_MOUNT_PATH: serviceVolumes[0]?.mountPath,
      PORT: !isDatabase && port ? String(port) : undefined,
    };
    for (const [name, value] of Object.entries(provided)) {
      if (value !== undefined) vars[name] = { template: value, origin: "railway" };
    }

    // Data brings its own credentials. A mounted directory was initialised
    // somewhere else, with that place's users and passwords; a new password
    // generated here would never be accepted. So the recipe's own values
    // (the generated secret, the user and database names, the data
    // directory) come from the source environment, and everything derived
    // from them (DATABASE_URL, PGPASSWORD, a consumer's reference) follows.
    const mounted = serviceVolumes.find(volume => volume.hostPath);
    const source = mounted ? inputs.credentials?.[resource.name] : undefined;
    const unknown: string[] = [];
    for (const [name, entry] of Object.entries(recipe?.variables ?? {})) {
      // A plan made from the environment already carries the value; generating
      // (and storing) one that is then discarded would be a lie in the state file.
      const given = declared[name];
      if (entry.generator && given?.type === "literal" && given.from === "environment" && given.value) continue;
      const own = entry.generator !== undefined || !(entry.value ?? "").includes("${{");
      if (source?.[name] !== undefined && own) {
        vars[name] = { template: source[name]!, origin: "environment", detail: "the mounted data's own", ...(entry.generator ? { secret: true } : {}) };
        continue;
      }
      if (mounted && entry.generator) unknown.push(name);
      vars[name] = entry.generator
        ? { template: generate(inputs, `${resource.name}.${name}`, entry.generator), origin: "generated", secret: true }
        : { template: entry.value ?? "", origin: "database" };
    }

    for (const [name, value] of Object.entries(declared)) {
      // The source environment's credential stands, whatever the file generates.
      if (vars[name]?.origin === "environment") continue;
      const translated = translateVariable(value, name, resource, byAddress, inputs, warnings);
      if (translated) vars[name] = translated;
      const at = unknown.indexOf(name);
      if (at >= 0 && translated && translated.origin !== "generated") unknown.splice(at, 1);
    }
    const stillUnknown = unknown.filter(name => inputs.overrides[`${resource.name}.${name}`] === undefined);
    if (mounted && stillUnknown.length && (inputs.holdsData ?? holdsData)(mounted.hostPath!)) {
      blocked.push({
        subject: resource.name,
        message: `${mounted.hostPath} already holds this database's data, but nothing says which credentials it was initialised with: ${stillUnknown.join(", ")} would be generated here and never accepted. Plan from the environment the data came from (--from-environment), or set ${resource.name}.${stillUnknown[0]}=... in .railway/local.env`,
      });
    }

    // `service.NAME=value` in .railway/local.env wins over everything.
    for (const [name, value] of Object.entries(inputs.overrides)) {
      const prefix = `${resource.name}.`;
      if (name.startsWith(prefix)) vars[name.slice(prefix.length)] = { template: value, origin: "override", secret: true };
    }

    raw.set(resource.name, vars);

    // Replicas: regions collapse into one count; more than one is capped so
    // load-balancing bugs still show without N copies of the service.
    const regional = Object.values(deploy.multiRegionConfig ?? {}).reduce((sum, region) => sum + (region?.numReplicas ?? 0), 0);
    const declaredReplicas = Math.max(1, regional || deploy.numReplicas || 1);
    const replicas = isDatabase || cron || serviceVolumes.length ? 1 : Math.min(declaredReplicas, inputs.maxReplicas);
    if (declaredReplicas > replicas || Object.keys(deploy.multiRegionConfig ?? {}).length > 1) {
      const regions = Object.keys(deploy.multiRegionConfig ?? {});
      notEmulated.push({
        subject: resource.name,
        message: `${declaredReplicas} replicas${regions.length > 1 ? ` across ${regions.join(", ")}` : ""}: running ${replicas} here, behind the same load-balanced route`,
      });
    }

    let build: BuildSpec | undefined;
    let image = resource.image ?? resource.source?.image ?? "";
    let start: string | undefined = deploy.startCommand ?? undefined;
    let preDeploy: string[] = deploy.preDeployCommand ?? [];
    const prebuilt = kind === "code" ? slice.images?.[resource.name] : undefined;
    if (slice.images?.[resource.name] && kind !== "code") {
      warnings.push({ subject: resource.name, message: `the slice names an image for ${resource.name}, but it is not built from source; ignored` });
    }
    const tree = slice.tree?.includes(resource.name) ?? false;
    if (tree && kind !== "code") {
      throw new Error(
        `Slice names ${resource.name} as tree, but nothing here says where its code is: it runs the image ${image || "(none)"}. Describe it in .railway/railway.ts (a service named ${resource.name} with a root directory) and it is built from there.`,
      );
    }
    // What the environment already built. Every service the slice does not
    // name as under edit (or give an image of its own) runs it.
    const live = !tree && !prebuilt ? inputs.deployed?.[resource.name] : undefined;
    let deployed: LocalService["deployed"];
    let fallback: LocalService["fallback"];
    if (prebuilt) {
      image = prebuilt;
    } else if (kind === "code") {
      const repo = resource.source?.type === "github" && resource.source.repo ? resource.source.repo : undefined;
      const resolved = repo ? inputs.resolveRepo(repo) : { directory: inputs.root, clone: false };
      const context = join(resolved.directory, (resource.source?.rootDirectory ?? "").replace(/^\/+/, ""));
      const dockerfilePath = resource.build?.dockerfilePath ?? undefined;
      const builder = resource.build?.builder === "DOCKERFILE" || dockerfilePath || existsSync(join(context, "Dockerfile")) ? "dockerfile" : "railpack";
      image = `rlocal/${slug}-${key}:latest`;
      build = {
        context,
        builder,
        ...(builder === "dockerfile" ? { dockerfile: dockerfilePath ?? "Dockerfile" } : {}),
        ...(resource.build?.buildCommand ? { buildCommand: resource.build.buildCommand } : {}),
        ...(start ? { startCommand: start } : {}),
        tag: image,
        ...(repo && resolved.clone ? { clone: { repo, ...(resource.source?.branch ? { branch: resource.source.branch } : {}), directory: resolved.directory } } : {}),
      };
      // railpack bakes the start command into the image; a Dockerfile build
      // keeps it as an entrypoint override, as Railway does.
      if (builder === "railpack") start = undefined;
    }
    if (live?.image) {
      // An image goes with the commands its deployment ran, which are the
      // resource's own unless the plan was made from a file.
      const liveStart = live.startCommand === undefined ? (deploy.startCommand ?? undefined) : (live.startCommand ?? undefined);
      const livePreDeploy = live.preDeployCommand === undefined ? preDeploy : (live.preDeployCommand ?? []);
      if (build) fallback = { build, image, ...(start ? { start } : {}), preDeploy };
      else if (image && image !== live.image) notEmulated.push({ subject: resource.name, message: `the file says ${image}; running ${live.image}, which is what the environment deployed` });
      const ref = imageReference(live.image, live.digest);
      deployed = { image: live.image, ref, ...(live.digest ? { digest: live.digest } : {}), ...(live.deploymentId ? { deploymentId: live.deploymentId } : {}) };
      image = ref;
      build = undefined;
      start = liveStart;
      preDeploy = livePreDeploy;
    }

    const healthPath = !isDatabase && deploy.healthcheckPath ? deploy.healthcheckPath : undefined;
    const healthcheck = recipe
      ? { test: recipe.healthcheck, timeoutSec: 120 }
      : healthPath && !cron
        ? { test: httpHealthcheck(healthPath), timeoutSec: deploy.healthcheckTimeout ?? 300, path: healthPath }
        : undefined;

    const restart = cron || deploy.restartPolicyType === "NEVER"
      ? "no"
      : deploy.restartPolicyType === "ALWAYS"
        ? "always"
        : `on-failure${deploy.restartPolicyMaxRetries ? `:${deploy.restartPolicyMaxRetries}` : ""}`;

    for (const [feature, present] of [
      ["CDN caching", resource.cdn],
      ["tracing", resource.tracing],
      ["serverless sleep", deploy.sleepApplication],
      ["image auto-updates", (resource.source as { autoUpdates?: unknown } | undefined)?.autoUpdates],
    ] as const) {
      if (present) notEmulated.push({ subject: resource.name, message: `${feature} is a platform feature; ignored locally` });
    }
    const customDomains = Object.keys(resource.networking?.customDomains ?? {});
    if (customDomains.length) {
      notEmulated.push({ subject: resource.name, message: `custom domain ${customDomains.join(", ")} is served at ${domainFor(resource.name, key)} here` });
    }

    services.push({
      key,
      name: resource.name,
      address: resource.address,
      kind,
      ...(resource.engine ? { engine: resource.engine } : {}),
      image,
      ...(build ? { build } : {}),
      ...(start ? { start } : {}),
      preDeploy,
      ...(cron ? { cron } : {}),
      ...(port ? { port } : {}),
      ...(healthcheck ? { healthcheck } : {}),
      replicas,
      declaredReplicas,
      restart,
      ...(recipe?.user ? { user: recipe.user } : {}),
      env: {},
      privateDomain,
      ...(isPublic ? { publicDomain: domainFor(resource.name, key), publicUrl: `${external[resource.name] ? "https" : "http"}://${domainFor(resource.name, key)}` } : {}),
      tcp,
      volumes: serviceVolumes,
      ...(prebuilt ? { prebuilt: true } : {}),
      ...(deployed ? { deployed } : {}),
      ...(fallback ? { fallback } : {}),
      ...(tree ? { tree: true } : {}),
      dependsOn: [],
      refs: [],
    });
  }

  for (const bucket of buckets) {
    raw.set(bucket.name, {
      BUCKET: { template: bucket.bucket, origin: "bucket" },
      ENDPOINT: { template: storage!.endpoint, origin: "bucket" },
      REGION: { template: "auto", origin: "bucket" },
      ACCESS_KEY_ID: { template: storage!.accessKey, origin: "bucket", secret: true },
      SECRET_ACCESS_KEY: { template: storage!.secretKey, origin: "bucket", secret: true },
    });
  }

  // Shared variables live outside the file; their local values come from
  // `NAME=value` lines in .railway/local.env.
  const shared: Record<string, RawVar> = {};
  for (const [name, value] of Object.entries(project.sharedVariables ?? {})) {
    if (value.type !== "literal") continue;
    shared[name] = { template: value.value ?? "", origin: value.from === "environment" ? "environment" : "config", ...(value.secret ? { secret: true } : {}) };
  }
  for (const [name, value] of Object.entries(inputs.overrides)) {
    if (!name.includes(".")) shared[name] = { template: value, origin: "override", secret: true };
  }
  raw.set("shared", shared);

  // 5. Resolve templates. `${{NAME}}` reads the service's own variable,
  //    `${{service.NAME}}` another resource's.
  // Only local routes are plain HTTP; a real domain keeps the scheme the file wrote.
  const publicDomains = services.flatMap(service => (service.publicDomain && !external[service.name] ? [service.publicDomain] : []));
  const secrets = new Set<string>();
  for (const vars of raw.values()) {
    // A short value (a port someone put in local.env) would otherwise be
    // blanked out of every URL that happens to contain the same digits.
    for (const entry of Object.values(vars)) if (entry.secret && entry.template.length >= 6 && !entry.template.includes("${{")) secrets.add(entry.template);
  }

  const resolve = (namespace: string, name: string, stack: string[]): string | undefined => {
    const entry = raw.get(namespace)?.[name];
    if (!entry) return undefined;
    const id = `${namespace}.${name}`;
    if (stack.includes(id)) {
      warnings.push({ subject: namespace, message: `${name} references itself through ${stack.join(" -> ")}` });
      return "";
    }
    return entry.template.replace(TEMPLATE, (_match, inner: string) => {
      const reference = splitReference(inner);
      const target = reference.namespace ?? namespace;
      const value = resolve(target, reference.name, [...stack, id]);
      if (value === undefined) {
        warnings.push({
          subject: stack[0]?.split(".")[0] ?? namespace,
          message: target === "shared"
            ? `shared variable ${reference.name} has no local value; add ${reference.name}=... to .railway/local.env`
            : `\${{${inner}}} does not resolve: ${raw.has(target) ? `${target} has no variable ${reference.name}` : `no resource named ${target}`}`,
        });
        return "";
      }
      return value;
    });
  };

  const byName = new Map(services.map(service => [service.name, service]));
  const publicReads: string[] = [];
  for (const service of services) {
    const vars = raw.get(service.name)!;
    for (const [name, entry] of Object.entries(vars)) {
      let value = resolve(service.name, name, []) ?? "";
      // Local routes are plain HTTP, so a URL the file spells with https://
      // would not connect. Only our own local domains are rewritten.
      for (const domain of publicDomains) {
        value = value.replaceAll(`https://${domain}`, `http://${domain}`).replaceAll(`wss://${domain}`, `ws://${domain}`);
      }
      const targets = new Map<string, { target: string; output: string }>();
      for (const match of entry.template.matchAll(TEMPLATE)) {
        const reference = splitReference(match[1]!);
        if (reference.namespace && reference.namespace !== service.name) {
          targets.set(`${reference.namespace}.${reference.name}`, { target: reference.namespace, output: reference.name });
        }
      }
      for (const reference of targets.values()) service.refs.push({ variable: name, ...reference });
      const detail = entry.detail ?? ([...targets.keys()].join(", ") || undefined);
      // What to print: the value with every known secret inside it hidden, so
      // a database URL still shows its host and port.
      let masked = value;
      for (const candidate of secrets) masked = masked.replaceAll(candidate, "•••");
      if (masked === value && value && (entry.secret || SECRET_NAME.test(name))) masked = "•••";
      service.env[name] = {
        value,
        origin: entry.origin,
        ...(detail ? { detail } : {}),
        ...(masked !== value ? { masked } : {}),
      };
    }
    for (const reference of service.refs) {
      if (reference.output === "RAILWAY_PUBLIC_DOMAIN" && byName.get(reference.target)?.publicDomain && !external[reference.target]) publicReads.push(`${service.name}.${reference.variable}`);
    }
    // Start order: wait for the data a service reads, not for its peers
    // (web and api may point at each other, and neither needs the other to boot).
    const deps = new Set<string>();
    for (const reference of service.refs) {
      const target = byName.get(reference.target);
      if (target?.kind === "database") deps.add(target.key);
      if (buckets.some(bucket => bucket.name === reference.target)) deps.add(STORAGE_KEY);
    }
    service.dependsOn = [...deps];
  }

  if (publicReads.length) {
    notEmulated.push({
      subject: "public URLs",
      message: `${publicReads.join(", ")} point at local routes: plain http on *.localhost. Browsers, Node and Python reach them. Bun's fetch and curl resolve *.localhost to the container itself, so server code should call RAILWAY_PRIVATE_DOMAIN, as it should on Railway`,
    });
  }

  for (const name of Object.keys(slice.mounts ?? {})) {
    if (!mountsUsed.has(name)) warnings.push({ subject: name, message: `the slice mounts ${slice.mounts![name]} for "${name}", but no volume or single-volume service has that name` });
  }

  // 6. The slice. Chosen services bring the databases they read, and nothing
  //    else: a peer that is off is a dead address, which is what the slice asked for.
  const without = new Set(slice.without ?? []);
  let keep = new Set(services.map(service => service.name));
  if (slice.only?.length) {
    keep = new Set(slice.only);
    for (let grew = true; grew; ) {
      grew = false;
      for (const service of services) {
        if (!keep.has(service.name)) continue;
        for (const reference of service.refs) {
          if (byName.get(reference.target)?.kind === "database" && !keep.has(reference.target)) {
            keep.add(reference.target);
            grew = true;
          }
        }
      }
    }
  }
  for (const name of without) keep.delete(name);
  const off = services.filter(service => !keep.has(service.name));
  const offRefs: OffReference[] = [];
  const attachedHere = (slice.attach ?? []).filter(name => keep.has(name));
  if (attachedHere.length) throw new Error(`--attach-private-network names ${attachedHere.join(", ")}, which ${attachedHere.length === 1 ? "runs" : "run"} in this slice. A sandbox attaches to the environment's real service only in place of one it leaves out: add --without ${attachedHere.join(",")}, or drop the option.`);
  const attached = [...new Set(slice.attach ?? [])].map(name => ({ name, host: byName.get(name)!.privateDomain }));
  for (const { name } of attached) warnings.push({ subject: name, message: attachedMessage(name) });
  if (off.length) {
    const offKeys = new Set(off.map(service => service.key));
    services = services.filter(service => keep.has(service.name));
    for (const service of services) {
      service.dependsOn = service.dependsOn.filter(key => !offKeys.has(key));
      // A reference to a service that is off fails closed: its name answers nowhere here, and never at the
      // environment's real service (src/isolation.ts). Said per target, so the plan names what to add.
      const dead = new Map<string, string[]>();
      for (const reference of service.refs) {
        if (keep.has(reference.target) || !byName.has(reference.target)) continue;
        const variables = dead.get(reference.target) ?? [];
        if (!variables.includes(reference.variable)) variables.push(reference.variable);
        dead.set(reference.target, variables);
      }
      for (const [target, variables] of dead) {
        const peer = byName.get(target)!;
        const real = attached.some(entry => entry.name === target);
        offRefs.push({ service: service.name, target, variables, host: peer.privateDomain, ...(peer.port ? { port: peer.port } : {}), ...(real ? { attached: true } : {}) });
        if (!real) warnings.push({ subject: service.name, message: offReferenceMessage(service.name, target, variables) });
      }
    }
  }
  const volumes = new Set(services.flatMap(service => service.volumes.filter(volume => !volume.hostPath).map(volume => volume.volume)));

  const routes: Route[] = services
    .filter(service => service.publicDomain && service.port)
    .map(service => ({ domain: service.publicDomain!, host: service.publicDomain!.replace(/:\d+$/, ""), upstream: service.key, port: service.port!, external: Boolean(external[service.name]), listen: externalPort[service.name] ?? inputs.routerPort }));
  if (storage) {
    const domain = storage.hostEndpoint.replace(/^http:\/\//, "");
    routes.push({ domain, host: domain.replace(/:\d+$/, ""), upstream: STORAGE_KEY, port: STORAGE_PORT, external: false, listen: inputs.routerPort });
  }

  return {
    project: project.name,
    slug,
    root: inputs.root,
    environment: inputs.environment,
    services,
    buckets,
    ...(storage ? { storage } : {}),
    router: {
      key: ROUTER_KEY,
      port: inputs.routerPort,
      routes,
      canvasUrl: external.canvas ? `https://${external.canvas}` : `http://${baseDomain}${portSuffix}`,
      canvasSites: [
        { host: baseDomain, listen: inputs.routerPort, external: false },
        ...(external.canvas ? [{ host: external.canvas, listen: externalPort.canvas ?? inputs.routerPort, external: true }] : []),
      ],
    },
    volumes: [...volumes].sort(),
    off: off.map(service => service.name),
    offRefs,
    attached,
    notEmulated: dedupe(notEmulated),
    warnings: dedupe([...blocked.filter(note => services.some(service => service.name === note.subject)), ...warnings]),
    ...(blocked.some(note => services.some(service => service.name === note.subject)) ? { blocked: blocked.filter(note => services.some(service => service.name === note.subject)) } : {}),
  };
}

function translateVariable(
  value: VariableValue,
  name: string,
  resource: Resource,
  byAddress: Map<string, Resource>,
  inputs: PlanInputs,
  warnings: Note[],
): RawVar | undefined {
  switch (value.type) {
    case "reference": {
      const target = byAddress.get(value.resource);
      if (!target) {
        warnings.push({ subject: resource.name, message: `${name} references ${value.resource}, which is not in the project` });
        return { template: "", origin: "missing" };
      }
      return { template: `\${{${target.name}.${value.output}}}`, origin: "config" };
    }
    case "sharedReference":
      return { template: `\${{shared.${value.name}}}`, origin: "config", detail: `shared.${value.name}` };
    case "preserve": {
      // The value exists only on Railway. Locally it comes from local.env.
      const local = inputs.overrides[`${resource.name}.${name}`] ?? inputs.overrides[name];
      if (local !== undefined) return { template: local, origin: "override", secret: true };
      warnings.push({ subject: resource.name, message: `${name} is preserve(): its value lives on Railway. Set ${name}=... in .railway/local.env (empty for now)` });
      return { template: "", origin: "missing" };
    }
    case "raw":
    case "literal": {
      const config = value.type === "raw" ? value.value : value;
      const live = value.type === "literal" && value.from === "environment";
      // A live environment gives the generator and the value it produced there: the value is the fact.
      if (config.generator && !(live && config.value)) return { template: generate(inputs, `${resource.name}.${name}`, config.generator), origin: "generated", secret: true };
      return {
        template: config.value ?? config.defaultValue ?? "",
        origin: live ? "environment" : "config",
        ...(value.type === "literal" && value.secret ? { secret: true } : {}),
      };
    }
    default:
      return undefined;
  }
}

function generate(inputs: PlanInputs, key: string, generator: string): string {
  const parsed = parseGenerator(generator) ?? { length: 32, alphabet: ALPHANUMERIC };
  return inputs.secret(key, parsed.length, parsed.alphabet);
}

function literalText(value: VariableValue | undefined): string {
  if (!value) return "";
  if (value.type === "literal") return value.value ?? "";
  if (value.type === "raw") return value.value.value ?? "";
  return "";
}

function splitReference(inner: string): { namespace?: string; name: string } {
  const dot = inner.lastIndexOf(".");
  if (dot < 0) return { name: inner.trim() };
  return { namespace: inner.slice(0, dot).trim(), name: inner.slice(dot + 1).trim() };
}

function firstDomainPort(resource: Resource): number | undefined {
  const service = Object.values(resource.networking?.serviceDomains ?? {}).find(domain => domain?.port)?.port;
  if (service) return service;
  // A string custom domain compiles to port 8080 (the SDK's default), which is
  // also DEFAULT_PORT, so reading it here cannot pick a wrong port.
  return Object.values(resource.networking?.customDomains ?? {}).find(domain => domain?.port)?.port ?? undefined;
}

function holdsData(directory: string): boolean {
  try {
    return readdirSync(directory).some(name => name !== "lost+found");
  } catch {
    return false;
  }
}

/** `repo:tag` pinned to a digest is `repo@digest`: the tag is what moves. */
export function imageReference(image: string, digest?: string): string {
  if (!digest || image.includes("@")) return image;
  const slash = image.lastIndexOf("/");
  const colon = image.lastIndexOf(":");
  return `${colon > slash ? image.slice(0, colon) : image}@${digest}`;
}

// Stand-ins for Railway's UUIDs: stable for a given project, so nothing
// changes between runs.
export function stableId(...parts: string[]): string {
  const hex = createHash("sha256").update(parts.join("\0")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function dedupe(notes: Note[]): Note[] {
  const seen = new Set<string>();
  return notes.filter(note => {
    const id = `${note.subject}\0${note.message}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// ---- dev mode: how an edit reaches a service without a build (decisions edits-reach-a-dev-server, dev-command-is-found-not-asked) ----

/** What rlocal keeps about dev mode in its own state in the workspace (`.railway/local/dev.json`): it is on the disk, so a fork, a save and a resume carry it. */
export interface DevState {
  /** Set by a request to the daemon, per service name: a dev command, or that dev mode is forbidden. Wins over what is found. */
  set?: Record<string, { command?: string; forbid?: true; at?: string }>;
  /** A dev command (found, or set) that was tried and did not come up healthy: not tried again while it is the one wanted. */
  fellBack?: Record<string, { command: string; why: string; at: string }>;
  /** The dev command of a service that has come up healthy once: it is not on trial at its next start (a trial is given up in seconds, not at the start bound). */
  proven?: Record<string, string>;
  /** Every dev command that was tried for a service and given up, the latest last (six at most): what whoever sets one next reads. */
  rejected?: Record<string, DevRejected[]>;
  /** Not written any more (a reload not seen demotes nothing: there is no cheap evidence that a watcher is broken). Read by nothing. */
  notSeen?: Record<string, { command: string; at: string; misses?: number }>;
  /** When a reload of the service's dev command was last seen after an edit. */
  seen?: Record<string, { command: string; at: string }>;
}

/** A dev command that was tried and given up: why, and what was seen of it. */
export interface DevRejected {
  command: string;
  /** One sentence: "did not answer on port 8080 (...)". */
  why: string;
  at: string;
  port?: number;
  /** Its container's exit code, when it had exited. */
  exitCode?: number;
  /** The last lines it printed (secrets rlocal knows removed). */
  lines?: string[];
}

/** One command a rule gives (src/dev-command.ts `DevCommand`), or one set by a request, as /state says it. */
export interface DevCandidate {
  command: string;
  rule: string;
  /** Whose: `launch`, `ours` (rlocal's watch form of the declared start command) or `request`. */
  by: string;
  reload: DevSpec["reload"];
  /** The one the service runs now. */
  chosen?: true;
  rejected?: Omit<DevRejected, "command">;
}

/** launch's answer for one service root, as src/launch.ts reads it (`LaunchService`): kept whole, so whoever chooses a command sees what the rules saw. */
export interface DevLaunch {
  name: string;
  dir: string;
  runtimes: Array<Record<string, unknown>>;
  language?: string;
  framework?: string;
  packageManager?: string;
  install?: string;
  build?: string;
  start?: string;
  dev?: string;
  dockerfile?: string;
  image?: string;
  healthcheck?: { path: string } | { command: string };
  /** Names of the environment variables the source reads. Names only. */
  env: string[];
  detectedBy: string[];
}

/** The detection's output, for whoever must choose a command when the found one fails (src/dev-command.ts `DevDetection`, with what was tried). */
export interface DevFound {
  /** launch's whole answer for the service's root; absent when there is none. */
  launch?: DevLaunch;
  /** Why there is no answer of launch's (not installed, failed, no service at this root). */
  launchSaid?: string;
  /** The declared start command (the definition's): what rlocal's watch form is made from. */
  start?: string;
  candidates: DevCandidate[];
}

/** What is known of a built image's working directory: where it is and its entries (directories end with `/`). */
export interface ImageFacts {
  dir: string;
  entries: string[];
}

/** Directory names that are a runtime's dependencies: kept from the image even when the source tree has one of its own. */
const DEPENDENCY_DIRS = new Set(["node_modules", ".venv", "venv", "vendor", ".bundle", "__pypackages__", "deps", "_build", "target"]);

/**
 * The directories of the image's working directory that stay the image's own under the mounted source: every
 * dependency directory the image has, and every directory the image has that the source does not (build output).
 * `source` is the source directory's own entries, by name. Pure.
 */
export function keptDirectories(facts: ImageFacts | undefined, source: string[]): string[] {
  const mine = new Set(source);
  return (facts?.entries ?? []).filter(entry => entry.endsWith("/")).map(entry => entry.slice(0, -1)).filter(name => DEPENDENCY_DIRS.has(name) || !mine.has(name)).sort();
}

export interface DevInputs {
  /** `production`: every service runs its image as built. `dev`: each service is given the best it can have. */
  mode: "dev" | "production";
  state: DevState;
  /** Reads a service's source directory (src/dev-command.ts `DevFiles`), and lists its top-level entries. */
  files: (context: string) => { exists(path: string): boolean; read(path: string): string | undefined; entries(): string[] };
  /**
   * What is found for the service whose source is at `context` and whose declared start command is `start`:
   * launch's answer for that root and the candidates, the preferred first (src/dev-command.ts `detectDev`, with
   * launch run by src/dev-mode.ts).
   */
  detect: (context: string, files: { exists(path: string): boolean; read(path: string): string | undefined }, start: string | undefined) => Omit<DevFound, "candidates"> & { candidates: Array<{ command: string; reload: DevSpec["reload"]; rule: string; by: string }>; install?: string };
  /** The form of an install that can run in a dev container (src/dev-command.ts `installInPlace`): launch's install, and the command the service runs. */
  installInPlace?: (install: string | undefined, runs: string | undefined) => string | undefined;
  /** What is known of the service's built image; undefined before its first build. */
  image: (service: LocalService) => ImageFacts | undefined;
  /** The project's root: only a service whose source is under it is mounted. */
  root: string;
}

/** How a code service is said to run when its image is not made from this workspace (the image its environment deployed, or one the slice names). */
export const NOT_BUILT_HERE = "it runs an image that is not built from this workspace";

/** The words /state says for a service that restarts on edit or runs its image: how a dev command can be given. */
export const DEV_HINT = "a dev command can be given for it (the daemon's /dev request; the railway tools offer it)";

/**
 * Decides, for every service of a plan, how an edit reaches it, and writes `dev`, `mode` and `modeChosen` on it.
 * In order: production mode, or a service not built from source under the root, runs its image. A service the
 * state forbids runs its image. A command set by a request wins. Else the command found from the source, unless it
 * was tried and fell back. With a command the source is mounted and the command runs; with none, a service whose
 * image is the source and its dependencies (no build step) runs its production start command on the mounted tree
 * and is restarted on an edit; one with a build step and no command runs its image and an edit is a build, because
 * the tree alone is not what it runs. Mutates and returns the plan. No Docker, no network: pure but for `inputs`.
 */
export function planDev(plan: LocalPlan, inputs: DevInputs): LocalPlan {
  for (const service of plan.services) {
    delete service.dev;
    delete service.devFound;
    service.mode = "production image";
    const build = service.build;
    if (!build) {
      service.modeChosen = service.kind === "code" || service.kind === "function" ? NOT_BUILT_HERE : "it is not built from source";
      continue;
    }
    if (inputs.mode === "production") {
      service.modeChosen = "the production image of this generation was asked for (a check, a fork or a save runs on it)";
      continue;
    }
    const inside = build.context === inputs.root || build.context.startsWith(`${inputs.root.replace(/\/+$/, "")}/`);
    if (!inside || build.clone) {
      service.modeChosen = "its source is not in this workspace";
      continue;
    }
    const set = inputs.state.set?.[service.name];
    if (set?.forbid) {
      service.modeChosen = "dev mode was forbidden for it by a request";
      continue;
    }
    const files = inputs.files(build.context);
    const detection = inputs.detect(build.context, files, build.startCommand ?? service.start);
    const found = set?.command ? undefined : detection.candidates[0];
    const fell = inputs.state.fellBack?.[service.name];
    const wanted = set?.command ?? found?.command;
    const tried = Boolean(wanted && fell && fell.command === wanted);
    const command = tried ? undefined : wanted;
    {
      const given: DevCandidate[] = [...(set?.command ? [{ command: set.command, rule: "set by a request", by: "request", reload: "watches" as const }] : []), ...detection.candidates.filter(each => each.command !== set?.command)];
      const rejected = inputs.state.rejected?.[service.name] ?? [];
      // A command tried before that no rule gives now (one a request set, since replaced): still said, with why it was given up.
      for (const each of rejected) if (!given.some(known => known.command === each.command)) given.push({ command: each.command, rule: "tried before", by: "request", reload: "watches" });
      const { install: _install, ...said } = detection;
      service.devFound = {
        ...said,
        candidates: given.map(each => {
          const { command: _command, ...why } = rejected.find(row => row.command === each.command) ?? ({} as DevRejected);
          return { ...each, ...(why.why ? { rejected: why } : {}) };
        }),
      };
    }
    const facts = inputs.image(service);
    // A Dockerfile says where its source goes, and rlocal does not read it: mounted only with a command, at the image's own working directory.
    const mount = facts?.dir || (build.builder === "railpack" ? "/app" : "");
    let scripts: Record<string, unknown> = {};
    try {
      scripts = (JSON.parse(files.read("package.json") ?? "{}") as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {}
    const buildStep = build.builder === "dockerfile" ? "a Dockerfile" : build.buildCommand ? `the build command ${build.buildCommand}` : typeof scripts.build === "string" ? "package.json's build script" : undefined;
    if (!command && buildStep) {
      service.modeChosen = `${tried ? `${fell!.why}; ` : ""}its image is made by ${buildStep} and no dev command is known for it, so an edit is built; ${DEV_HINT}`;
      continue;
    }
    if (!mount) {
      service.modeChosen = `where its image keeps the source is not known until it is built once; ${DEV_HINT}`;
      continue;
    }
    const reload: DevSpec["reload"] = !command ? "none" : set?.command ? "watches" : found!.reload;
    // A reload not seen after an edit changes no mode: the service is left running when healthy and said "synced,
    // reload not confirmed"; whether its watcher is broken cannot be shown cheaply, so nothing is demoted on it.
    const unseen = false;
    // A Dockerfile says how its dependencies are installed, and rlocal does not read it: there a manifest change is a build.
    const install = build.builder === "dockerfile" ? undefined : inputs.installInPlace?.(detection.install, command ?? build.startCommand ?? service.start);
    service.dev = { ...(command ? { command } : {}), reload: unseen ? "none" : reload, mount, keep: keptDirectories(facts, files.entries()), ...(install ? { install } : {}) };
    // Chosen: the one the service is started with (none when it runs its start command, or its image).
    for (const each of service.devFound?.candidates ?? []) if (each.command === command) each.chosen = true;
    service.mode = command && reload !== "none" && !unseen ? "dev server" : "restarts on edit";
    service.modeChosen = set?.command && command
      ? `set by a request: ${command}${unseen ? "; no reload was seen after an edit, so it is restarted on an edit" : ""}`
      : command
        ? `found: ${found!.rule} (${found!.by === "ours" ? "rlocal's rule" : "launch"}): ${command}${unseen ? "; no reload was seen after an edit, so it is restarted on an edit" : reload === "none" ? "; it does not reload by itself, so it is restarted on an edit" : ""}`
        : `${tried ? `${fell!.why}; ` : "no dev command was found for it: "}its start command runs on the mounted tree and it is restarted on an edit; ${DEV_HINT}`;
    if (detection.launchSaid && !set?.command) service.modeChosen += `; ${detection.launchSaid}`;
  }
  return plan;
}

const FORCES_BUILD = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|deno\.lock|deno\.jsonc?|requirements[^/]*\.txt|constraints[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|setup\.(?:py|cfg)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|go\.(?:mod|sum|work)|Cargo\.(?:toml|lock)|mix\.(?:exs|lock)|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|Dockerfile(?:\.[^/]*)?|[^/]*\.dockerfile|\.dockerignore|railpack\.json|nixpacks\.toml|Procfile|mise\.toml|\.mise\.toml|\.tool-versions|\.nvmrc|\.node-version|\.bun-version|\.python-version|\.ruby-version|runtime\.txt|\.npmrc|\.yarnrc(?:\.yml)?)$/;

const DEPENDENCY_MANIFEST = /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|constraints[^/]*\.txt)$/;

/**
 * Whether `path` (relative to a service's source directory) is a manifest or a lockfile of the dependencies, of
 * the kinds an install in the dev container can follow: such a change is installed there at once and the
 * production image is built before the next check, instead of a build on the save. Everything else that
 * `forcesBuild` (a Dockerfile, the builder's inputs, a runtime's version file) is still a real build. Pure.
 */
export function dependencyManifest(path: string): boolean {
  return DEPENDENCY_MANIFEST.test(path.split("/").pop() ?? "");
}

/**
 * Whether a change to `path` (relative to a service's source directory) forces a real build of its image even in
 * dev mode: a manifest or lockfile (the dependencies), the Dockerfile or what Railpack reads to plan the build, and
 * `.dockerignore`. At any depth: a workspace's inner package.json counts. No configuration. Pure.
 */
export function forcesBuild(path: string): boolean {
  return FORCES_BUILD.test(path.split("/").pop() ?? "");
}

const MIGRATIONS_DIR = /(^|\/)(?:migrations?|migrate|db\/migrate|prisma|drizzle|alembic|schema|seeds?)(\/|$)/i;

/**
 * Whether an edit of `path` (relative to a service's source directory) is one its pre-deploy command must run for:
 * a path under a migrations-like directory, or a file the command itself names (its entry file). Everything else
 * leaves the pre-deploy command out of an edit. No configuration. Pure.
 */
export function preDeployDue(path: string, preDeploy: string[]): boolean {
  if (MIGRATIONS_DIR.test(path)) return true;
  const named = preDeploy.flatMap(command => command.split(/\s+/)).map(word => word.replace(/^\.\//, "").replace(/^["']|["']$/g, ""));
  return named.includes(path);
}
