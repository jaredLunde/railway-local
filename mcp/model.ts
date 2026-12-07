import type { CheckResult } from "../src/check.ts";
import type { Change } from "../src/diff.ts";
import type { Container } from "../src/docker.ts";
import type { ProjectDefinition, Resource } from "../src/graph.ts";
import type { Options } from "../src/load.ts";
import { CRON_KEY, ROUTER_KEY, STORAGE_KEY } from "../src/plan.ts";
import type { LocalPlan, LocalService, Slice } from "../src/plan.ts";

// The pure half of the MCP server: tool input -> rlocal options, and
// plan + containers + job + check results -> the canvas the app view draws.
// Nothing here touches Docker or the disk, so it is unit tested as is.

export interface SliceInput {
  cwd?: string;
  only?: string[] | string;
  without?: string[] | string;
  images?: Record<string, string>;
  mounts?: Record<string, string>;
  /** Services being edited: built from the working tree, not run from the deployed image. Names, or name -> directory when no Railway file says where a service's code is. */
  tree?: string[] | string | Record<string, string>;
  all?: boolean;
  instance?: string;
  /** Where it runs: on this machine, or in a Railway sandbox. Absent: where the last railway_up put it. */
  target?: string;
  /** Sandbox only: which of the environment's volumes to bring, by service: "fork" or "new". */
  volumes?: Record<string, string>;
  /** Sandbox only: act on this fork (its label) instead of the base sandbox. */
  fork?: string;
  /** Sandbox only, on the start that creates it: the saved template to start from. */
  template?: string;
  /** Sandbox only, on the start that creates it: small, medium or large. */
  size?: string;
}

export type TargetName = "local" | "sandbox";

/** The target a call names, if it names one. Anything but the two words is refused rather than guessed at. */
export function toTarget(value: unknown): TargetName | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "local" || value === "sandbox") return value;
  throw new Error(`target must be "local" (this machine) or "sandbox" (a Railway sandbox), got ${JSON.stringify(value)}.`);
}

/** `volumes` of a tool call: service -> "fork" | "new". */
export function toVolumes(value: unknown): Record<string, "fork" | "new"> {
  const given = pairs(value, "volumes");
  for (const [name, how] of Object.entries(given)) if (how !== "fork" && how !== "new") throw new Error(`volumes: "${name}" must be "fork" (a copy-on-write fork of the environment's volume) or "new" (an empty volume), got "${how}".`);
  return given as Record<string, "fork" | "new">;
}

/** The arguments of `rlocal sandbox up` for a request: the sandbox's own flags first, then what the rlocal inside is given. */
export function toSandboxUpArgs(options: Options, extra: { backend: string; idleMinutes?: number; volumes?: Record<string, string>; fork?: string; project?: string; environment?: string; template?: string; size?: string }): string[] {
  const inner = toUpArgs({ ...options, instance: undefined } as Options).slice(1);
  return [
    "sandbox", "up", "--target", extra.backend, "--idle-minutes", String(extra.idleMinutes ?? 120),
    ...(extra.project && extra.environment ? ["--railway-project", extra.project, "--railway-environment", extra.environment] : []),
    ...Object.entries(extra.volumes ?? {}).flatMap(([name, how]) => ["--volume", `${name}=${how}`]),
    ...(extra.template ? ["--from-template", extra.template] : []),
    ...(extra.fork ? ["--box", extra.fork] : []),
    ...(extra.size ? ["--size", extra.size] : []),
    ...inner,
  ];
}

export interface Defaults {
  cwd: string;
  instance?: string;
}

const names = (value: string[] | string | undefined): string[] =>
  (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).map(item => String(item).trim()).filter(Boolean);

const pairs = (value: unknown, what: string): Record<string, string> => {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`${what} must be an object such as {"name": "value"}.`);
  const out: Record<string, string> = {};
  for (const [name, target] of Object.entries(value as Record<string, unknown>)) {
    if (typeof target !== "string" || !target.trim() || !name.trim()) throw new Error(`${what}: "${name}" needs a non-empty string value.`);
    out[name.trim()] = target.trim();
  }
  return out;
};

/**
 * `tree` as given: service names (["api"], or "api=apps/api" as the command line takes it), or {"api": "apps/api"}.
 * An empty directory ("" or ".") means "the service by name only".
 */
export function toTree(value: SliceInput["tree"]): { names: string[]; dirs: Record<string, string> } {
  const dirs: Record<string, string> = {};
  const out: string[] = [];
  const add = (name: string, directory?: string): void => {
    if (!name) throw new Error('tree needs service names: ["api"], or {"api": "apps/api"} to say where a service\'s code is.');
    if (!out.includes(name)) out.push(name);
    if (directory) dirs[name] = directory;
  };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [name, directory] of Object.entries(value)) {
      if (typeof directory !== "string") throw new Error(`tree: "${name}" needs a directory (a string), or pass tree as a list of names.`);
      add(name.trim(), directory.trim());
    }
  } else for (const item of names(value as string[] | string | undefined)) add(item.split("=")[0]!.trim(), item.includes("=") ? item.slice(item.indexOf("=") + 1).trim() : undefined);
  return { names: out, dirs };
}

/** The slice a tool call asks for. `undefined` keeps the remembered one; `{}` is the whole project. */
export function toSlice(input: SliceInput): Slice | undefined {
  const only = names(input.only);
  const without = names(input.without);
  const images = pairs(input.images, "images");
  const mounts = pairs(input.mounts, "mounts");
  for (const [name, directory] of Object.entries(mounts)) {
    if (!directory.startsWith("/")) throw new Error(`mounts: "${name}" needs an absolute directory, got ${directory}.`);
  }
  const slice: Slice = {
    ...(only.length ? { only } : {}),
    ...(without.length ? { without } : {}),
    ...(Object.keys(images).length ? { images } : {}),
    ...(Object.keys(mounts).length ? { mounts } : {}),
    ...(toTree(input.tree).names.length ? { tree: toTree(input.tree).names } : {}),
  };
  if (Object.keys(slice).length) return slice;
  return input.all ? {} : undefined;
}

/** Tool input -> the options `load()` takes. */
export function toOptions(input: SliceInput, defaults: Defaults): Options {
  const instance = (input.instance ?? defaults.instance)?.trim();
  if (instance !== undefined && instance !== "" && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/.test(instance)) throw new Error(`instance must be a short name of letters, digits, "-" or "_", got "${instance}".`);
  const slice = toSlice(input);
  return {
    environment: "local",
    maxReplicas: 2,
    cwd: input.cwd?.trim() || defaults.cwd,
    ...(instance ? { instance } : {}),
    ...(slice ? { slice } : {}),
    ...(Object.keys(toTree(input.tree).dirs).length ? { treeDirs: toTree(input.tree).dirs } : {}),
  };
}

/** The same request as arguments for `rlocal up`. */
export function toUpArgs(options: Options): string[] {
  const args = ["up"];
  const slice = options.slice;
  if (slice && Object.keys(slice).length === 0) args.push("--all");
  if (slice?.only?.length) args.push("--only", slice.only.join(","));
  if (slice?.without?.length) args.push("--without", slice.without.join(","));
  for (const [name, image] of Object.entries(slice?.images ?? {})) args.push("--image", `${name}=${image}`);
  for (const [name, directory] of Object.entries(slice?.mounts ?? {})) args.push("--mount", `${name}=${directory}`);
  for (const name of slice?.tree ?? []) args.push("--tree", options.treeDirs?.[name] ? `${name}=${options.treeDirs[name]}` : name);
  if (options.instance) args.push("--instance", options.instance);
  return args;
}

// ---- the background `up` -------------------------------------------------

export interface BuildFact { ok: boolean; builder: string; cached: boolean; ms?: number }
export interface StepFact { ok: boolean; detail: string; ms?: number; unchanged?: boolean }

export interface JobProgress {
  step: "plan" | "build" | "start" | "ready" | "failed";
  /** Service names whose build finished, and those whose build failed. */
  built: string[];
  buildFailed: string[];
  /** Names `up` has reported ready. */
  started: string[];
  /** What each finished build said: the builder, whether the image was reused, how long it took. */
  builds?: Record<string, BuildFact>;
  /** Pre-deploy commands that finished, by service name. */
  predeploys?: Record<string, StepFact>;
  /** What each started service said when it became ready. */
  starts?: Record<string, StepFact>;
  /** The line that says why it failed, when it did. */
  error?: string;
  /** The service the failure belongs to, the stage it was in, and the log lines `up` printed under it. */
  failedService?: string;
  failedStage?: "build" | "pre-deploy" | "deploy";
  failLines?: string[];
  readyIn?: string;
}

/** "812ms", "12.1s" or "1m5s", as `rlocal` prints a duration, in milliseconds. */
export function parseDuration(text: string): number | undefined {
  const match = /(?:(\d+)m)?(?:(\d+(?:\.\d+)?)(ms|s))?$/.exec(text.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return undefined;
  const minutes = Number(match[1] ?? 0);
  const rest = match[2] === undefined ? 0 : match[3] === "ms" ? Number(match[2]) : Number(match[2]) * 1000;
  return Math.round(minutes * 60_000 + rest);
}

/** Reads the progress `rlocal up` prints (with NO_COLOR) back into facts. */
export function parseUpLog(log: string): JobProgress {
  const progress: JobProgress = { step: "plan", built: [], buildFailed: [], started: [], builds: {}, predeploys: {}, starts: {}, failLines: [] };
  let section = "";
  // Indented lines under a failure are the log `up` printed for it.
  let collecting = false;
  for (const raw of log.split("\n")) {
    const line = raw.trimEnd();
    if (/^(Plan|Build|Start)$/.test(line)) {
      section = line;
      collecting = false;
      progress.step = line.toLowerCase() as JobProgress["step"];
      continue;
    }
    const ready = /^Ready in (.+)$/.exec(line);
    if (ready) {
      progress.step = "ready";
      progress.readyIn = tidyDuration(ready[1]!);
      section = "Ready";
      continue;
    }
    const mark = /^\s+([✓✗])\s+(\S+)\s*(.*)$/.exec(line);
    if (mark && (section === "Build" || section === "Start")) {
      const [, symbol, name, rest] = mark as unknown as [string, string, string, string];
      const ok = symbol === "✓";
      const pieces = rest.trim().split(/\s{2,}/);
      const tail = pieces.length > 1 ? pieces.at(-1)! : "";
      const detail = (pieces.length > 1 ? pieces.slice(0, -1) : pieces).join("  ");
      const ms = parseDuration(tail);
      if (section === "Build") {
        (ok ? progress.built : progress.buildFailed).push(name);
        progress.builds![name] = { ok, builder: detail, cached: /no change/.test(tail), ...(ms === undefined ? {} : { ms }) };
      } else if (/^pre-deploy:/.test(detail)) {
        if (ok) progress.predeploys![name] = { ok, detail: detail.replace(/^pre-deploy:\s*/, ""), ...(ms === undefined ? {} : { ms }) };
      } else if (ok) {
        progress.started.push(name);
        progress.starts![name] = { ok, detail, ...(ms === undefined ? {} : { ms }), ...(tail === "unchanged" ? { unchanged: true } : {}) };
      }
      if (!ok) {
        progress.step = "failed";
        progress.error ??= `${name}: ${rest.trim() || (section === "Build" ? "build failed" : "failed to start")}`;
        progress.failedService ??= name;
        progress.failedStage ??= section === "Build" ? "build" : "deploy";
        collecting = section === "Start";
      }
      continue;
    }
    const failed = /^Build failed: (\S+)/.exec(line);
    if (failed) {
      progress.step = "failed";
      progress.error = `${failed[1]}: build failed`;
      progress.failedService = failed[1]!;
      progress.failedStage = "build";
      progress.failLines = [];
      collecting = true;
      continue;
    }
    const error = /^error (.+)$/.exec(line);
    if (error) {
      progress.step = "failed";
      progress.error ??= error[1]!;
    }
    if (collecting) {
      if (/^\s{2,}\S/.test(line) && !/^\s+rlocal logs /.test(line)) progress.failLines!.push(line.trim().slice(0, 240));
      else if (line !== "" && !/^\s/.test(line)) collecting = false;
    }
  }
  progress.failLines = progress.failLines!.slice(-14);
  return progress;
}

/** What `rlocal sandbox up` printed before (and around) the `rlocal up` it runs inside the sandbox. */
export interface SandboxProgress {
  id?: string;
  reused: boolean;
  region?: string;
  /** "4 vCPU / 7.7 GB", as the machine reported it. */
  size?: string;
  domains?: number;
  createdIn?: string;
  /** Environment volumes forked into it, by service name. */
  volumes: string[];
  /** Services that took over the credentials their forked data was created with. */
  credentials: Record<string, string[]>;
  /** True once `rlocal up` was started inside. */
  inside: boolean;
  /** A larger size was asked for and not available. */
  sizeFallback?: string;
  /** The size asked for instead, when the first had no room (small; never the platform's 1 vCPU default). */
  sizeGot?: string;
  /** The saved template the sandbox was started from: its disk and built images, and its own fork of the template's data. */
  template?: string;
  step: "create" | "prepare" | "up";
}

/** Reads the lines `rlocal sandbox up` prints (with NO_COLOR) around the inner `rlocal up`. */
export function parseSandboxLog(log: string): SandboxProgress {
  const progress: SandboxProgress = { reused: false, volumes: [], credentials: {}, inside: false, step: "create" };
  for (const raw of log.split("\n")) {
    const line = raw.trimEnd();
    const running = /^✓ sandbox (\S+) running in (\S+) after ([^,]+), ([^,]+), (\d+) domains published/.exec(line);
    if (running) {
      Object.assign(progress, { id: running[1], region: running[2], createdIn: running[3], ...(running[4] === "size unknown" ? {} : { size: running[4] }), domains: Number(running[5]), step: "prepare" });
      continue;
    }
    const reused = /^✓ sandbox (\S+) reused(?:, ([^(]+?))?(?: \(.*\))?$/.exec(line);
    if (reused) {
      Object.assign(progress, { id: reused[1], reused: true, ...(reused[2] && reused[2] !== "size unknown" ? { size: reused[2].trim() } : {}), step: "prepare" });
      continue;
    }
    const volume = /^✓ volume (\S+) forked from the (?:environment|template)/.exec(line);
    if (volume) progress.volumes.push(volume[1]!);
    const template = /^✓ started from template (\S+)/.exec(line);
    if (template) progress.template = template[1]!;
    const credentials = /^✓ (\S+) uses the credentials its data was created with \(([^;)]*?), from the environment/.exec(line);
    if (credentials) progress.credentials[credentials[1]!] = credentials[2]!.split(", ");
    const fallback = /^! a (.+?) sandbox was not available(?:.*; asking for (.+))?$/.exec(line);
    if (fallback) Object.assign(progress, { sizeFallback: fallback[1]!, ...(fallback[2] ? { sizeGot: fallback[2] } : {}) });
    if (/^\s+running rlocal up inside the sandbox/.test(line)) Object.assign(progress, { inside: true, step: "up" });
  }
  return progress;
}

export interface JobView {
  id: string;
  state: "running" | "succeeded" | "failed";
  startedAt: string;
  elapsedMs: number;
  progress: JobProgress;
  exitCode?: number;
  /** Present when the job runs in a sandbox: how far the sandbox itself has come. */
  sandbox?: SandboxProgress;
}

// ---- the canvas ----------------------------------------------------------

export type NodeState = "building" | "starting" | "healthy" | "running" | "unhealthy" | "crashed" | "failed" | "stopped" | "scheduled" | "completed" | "planned" | "off";

/** Where a volume's data comes from. `fork` is only ever set when the caller knows it is one. */
export interface VolumeView {
  name: string;
  mountPath: string;
  source: "volume" | "directory" | "fork";
  hostPath?: string;
  /** For a named volume: whether it already exists on this machine. Absent when nobody looked. */
  exists?: boolean;
  /** For a fork: what it was forked from. */
  forkOf?: string;
}

export type Tone = "success" | "progress" | "danger" | "warn" | "neutral" | "info";

/** One stage of bringing a service up, as Railway names them. */
export interface StageStep {
  id: "build" | "predeploy" | "deploy";
  label: string;
  state: "todo" | "active" | "done" | "failed";
  ms?: number;
  note?: string;
}

export interface CanvasNode {
  id: string;
  name: string;
  /** What the card is: drives the icon and the rank it is drawn in. */
  kind: "service" | "database" | "bucket" | "function";
  /** "postgres", "redis", "railpack", "dockerfile", "image", "cron fn", ... */
  flavor: string;
  state: NodeState;
  /** The words Railway's own canvas uses for this state: "Online", "Building", "Crashed", ... */
  status: { label: string; tone: Tone; busy?: boolean };
  /** One short phrase behind the state, e.g. "2/2 healthy" or "exited 1". */
  detail: string;
  off: boolean;
  replicas?: { ready: number; wanted: number; declared: number };
  /** Public URL through the local router. */
  url?: string;
  /** host:port for a TCP proxy (a database from this machine). */
  tcp?: string;
  cron?: string;
  volumes: VolumeView[];
  /** Runs an image the slice named instead of building. */
  prebuilt?: string;
  change?: { kind: "add" | "change" | "remove"; fields: string[] };
  checks?: Array<{ ok: boolean; group: string; what: string; detail: string }>;
  /** Present while an `up` is known: what this service has been through and what it is doing. */
  stages?: StageStep[];
  /** Last log lines, only for a service that failed. */
  log?: string[];
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  variables: string[];
  /** One end is off in this slice: nothing answers there. */
  dead: boolean;
  check?: { ok: boolean; detail: string };
}

/** Which picture the app draws. One document, several views. */
export type ViewMode = "plan" | "progress" | "ready" | "failure" | "verify" | "canvas" | "idle" | "forks";

/** The sandbox a slice runs in, in the words a person needs: what it is, how big, where to look. */
export interface SandboxView {
  /** True on the workspace path: the code lives in the sandbox and is edited there. */
  workspace?: boolean;
  /** True when the agent that asked runs INSIDE this very sandbox: its own file tools and shell are how it edits here, never the workspace tools. */
  inside?: boolean;
  /** "raildev" (Railway's development environment) or "railway". */
  backend: string;
  /** Empty while it is being created. */
  id: string;
  /** "base", or a fork's label. */
  label: string;
  state: "creating" | "preparing" | "starting" | "running" | "gone";
  region?: string;
  size?: string;
  /** Create, sync, then the slice: the stages before and around the services' own. */
  steps: StageStep[];
  /** HTTPS addresses of the public services in the slice, the one asked about first. */
  previews: Array<{ name: string; url: string }>;
  /** The dashboard's panel for this sandbox (previews, terminal, architecture). */
  panelUrl?: string;
  /** Environment volumes forked into it. */
  volumes: Array<{ name: string; mountPath: string; credentials: string[] }>;
  /** The saved template it was started from, if it was: the volumes are then its own forks of the data the template was saved with, unless `environmentData`. */
  template?: string;
  /** With `template`: the volumes are forks of the environment's volumes as they were at this sandbox's creation (an automatic template holds no data that is used). */
  environmentData?: true;
  /** Workspace mode: what the sandbox's own git says of the work in it (mcp/changes.ts). Never read from a checkout on this machine. */
  changes?: { branch: string; head: string; base?: string; commits: number; uncommitted: number; files: string[] };
  /** Present while a follower sends working-tree edits in by itself: its own status lines. */
  idleMinutes?: number;
  note?: string;
}

/** One sandbox in a fork tree. */
export interface ForkView {
  label: string;
  id: string;
  state: "forking" | "starting" | "ready" | "failed" | "gone";
  /** One short phrase behind the state. */
  detail: string;
  /** The address to open: the first public service of the slice. */
  url?: string;
  previews: Array<{ name: string; url: string }>;
  panelUrl?: string;
  createdAt?: string;
  size?: string;
  /** What sets it apart from the base: code that differs, and data that diverges. */
  differs: string[];
  stages?: StageStep[];
  /** What was tried in it and how it came out (railway_sweep): the fork tree is then the comparison table. */
  result?: import("./fanout.ts").ForkResult;
  /** The one kept when the others were deleted (railway_down keep). */
  kept?: boolean;
}

export interface ForkTree {
  base: ForkView;
  forks: ForkView[];
  /** A railway_sweep is in flight in this server, from the moment it was asked for: how many candidates, since when, and how many verdicts have landed. */
  running?: { what: "sweep"; candidates: number; since: string; landed: number };
  /** The last railway_sweep over these forks: what was run, and the measurement taken in the base to compare with. */
  sweep?: { at: string; service: string; command: string; question?: string; measure?: { service: string; command: string; base: string }; wallMs: number; sumMs: number };
}

export interface Failure {
  /** The service it belongs to, when one is known. */
  service?: string;
  stage: "build" | "pre-deploy" | "deploy" | "healthcheck" | "run";
  /** One line: what broke. */
  title: string;
  reason: string;
  log: string[];
  /** Where the log lines came from. */
  logSource: string;
  /** What the agent could do next, most useful first. */
  tries: string[];
}

export interface PlanNotes {
  firstRun: boolean;
  create: string[];
  change: Array<{ name: string; fields: string[] }>;
  remove: string[];
  builds: Array<{ name: string; builder: string }>;
  prebuilt: Array<{ name: string; image: string }>;
  data: Array<VolumeView & { service: string }>;
  /** A running service reads a variable from a service the slice leaves off. */
  dangling: Array<{ from: string; to: string; variables: string[] }>;
}

export interface Evidence {
  /** "Page": a page a person would open, asked after the verdict (mcp/pages.ts); only a page that FAILED is a row. */
  group: "Reference" | "Route" | "Health" | "Isolation" | "Page";
  ok: boolean;
  subject: string;
  what: string;
  target: string;
  detail: string;
}

export interface Canvas {
  view: "railway-canvas";
  version: 2;
  tool: string;
  /** The picture this result asks for. */
  mode: ViewMode;
  project: string;
  instance?: string;
  slug: string;
  environment: string;
  cwd: string;
  capturedAt: string;
  /** planned: nothing asked to run. starting: an up is in flight. ready: every running resource is up. */
  phase: "planned" | "starting" | "ready" | "degraded" | "failed" | "stopped";
  ready: boolean;
  /** Where the slice runs. */
  target: TargetName;
  sandbox?: SandboxView;
  forkTree?: ForkTree;
  /** Sandbox only: what each stateful service is really on, asked in the sandbox (not assumed from the plan). */
  data?: import("./fanout.ts").DataTruth[];
  /** Sandbox only: whether it can reach the environment it was made in, read in the sandbox with `data`. */
  guard?: import("./fanout.ts").GuardTruth;
  /** What the view passes back when it refreshes itself, so it asks about the same place. */
  refresh?: { target?: TargetName; fork?: string; forks?: boolean };
  slice: { running: number; total: number; off: string[]; only?: string[]; without?: string[]; images?: Record<string, string>; mounts?: Record<string, string> };
  counts: Partial<Record<NodeState, number>>;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  job?: JobView;
  checks?: { passed: number; failed: number; total: number; verdict: string; failures: Array<{ group: string; subject: string; what: string; target: string; detail: string }>; results: Evidence[] };
  failure?: Failure;
  plan?: PlanNotes;
  canvasUrl: string;
  warnings: string[];
}

export interface CanvasInput {
  tool: string;
  plan: LocalPlan;
  /** The whole project as evaluated, so services the slice leaves out can be drawn. */
  project: ProjectDefinition;
  cwd: string;
  instance?: string;
  slice?: Slice;
  /** Absent for a plan: nothing is read from Docker. */
  containers?: Container[];
  job?: JobView;
  checks?: CheckResult[];
  changes?: Change[];
  /** True when nothing has ever been applied for this copy. */
  firstRun?: boolean;
  /** Names of the named volumes that already exist (without the project prefix). Absent when nobody looked. */
  existingVolumes?: string[];
  /** Volumes known to be forks, by volume name, with what they were forked from. */
  forks?: Record<string, string>;
  /** Last log lines per failing service, already scrubbed of secrets. */
  logs?: Record<string, { lines: string[]; source: string }>;
  now?: Date;
  /** The slice runs in a sandbox: addresses on this machine (database ports, the storage endpoint) mean nothing there. */
  sandbox?: SandboxView;
  forkTree?: ForkTree;
  fork?: string;
}

// ---- which view, and whether a frame is drawn at all -----------------------

/** The tools whose result a host draws as a frame. Everything else answers in text. */
export const FRAME_TOOLS = ["railway_plan", "railway_up", "railway_check", "railway_show", "railway_fork", "railway_sweep"] as const;
export const framed = (tool: string): boolean => (FRAME_TOOLS as readonly string[]).includes(tool);

/**
 * One picture per job. Planning draws the slice against the project; a
 * bring-up draws progress and ends in the URLs or in the failure; a check
 * draws its evidence; "show me" draws the architecture.
 */
export function viewMode(tool: string, phase: Canvas["phase"], checked: boolean): ViewMode {
  if (tool === "railway_plan") return "plan";
  if (tool === "railway_fork" || tool === "railway_sweep") return "forks";
  if (tool === "railway_show") return "canvas";
  if (tool === "railway_check" && checked) return "verify";
  switch (phase) {
    case "starting":
      return "progress";
    case "ready":
      return "ready";
    case "failed":
    case "degraded":
      return "failure";
    default:
      return "idle";
  }
}

/** What to tell the model about the frame its user is looking at, so it does not say it all again. */
export function onScreen(tool: string, mode: ViewMode): string {
  if (!framed(tool)) return "";
  switch (mode) {
    case "plan":
      return "On screen: the user sees this plan as a picture (the slice against the whole project, what is new, what is off and which references that leaves dangling, what data each database will use). Do not list it again; say only what they need to decide, or go on.";
    case "progress":
      return "On screen: the user is watching a live view of this bring-up. It follows every service to Online by itself and then shows the URLs, or the failing service's log if it fails. Do not narrate progress or list services and URLs in your reply.";
    case "ready":
      return "On screen: the bring-up view shows every service Online with its URL, ready to copy. Do not list them again.";
    case "failure":
      return "On screen: the user sees what failed, where, and the log tail. Do not paste the log; say what you will try.";
    case "verify":
      return "On screen: the user sees every check as evidence (what was tested, from where, the answer), failures first. Give the verdict in one sentence. Do not list the checks, the services or their URLs: all of it is already in front of them.";
    case "forks":
      if (tool === "railway_sweep") return "On screen: the comparison (every fork with the candidate that ran in it, its verdict, the measured difference and the numbers it reported), the base above them untouched. Do not repeat the table: say which candidate you would ship and why the others are out, in a few sentences.";
      return "On screen: the fork tree (the base sandbox and each fork, with its state, its own preview address and what differs). It follows the forks to ready by itself. Do not list the forks or their addresses again.";
    case "canvas":
      return "On screen: the architecture canvas (every service, its state, its references, what is off). Do not describe it in words. If this ends your task, close with one or two sentences (the outcome, and anything the user must decide), with no summary list of services, URLs, checks or what is off.";
    default:
      return "On screen: a one-line note that nothing is running.";
  }
}

const REFERENCE = /\$\{\{\s*([^.}\s]+)\s*\.\s*([^}\s]+)\s*\}\}/g;

/** Names a resource's variables point at, read from the evaluated graph. */
export function referencedNames(resource: Resource, byAddress: Map<string, Resource>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (target: string, variable: string) => found.set(target, [...(found.get(target) ?? []), variable]);
  for (const [variable, value] of Object.entries(resource.variables ?? {})) {
    if (value.type === "reference") {
      const target = byAddress.get(value.resource);
      if (target) add(target.name, variable);
      continue;
    }
    const text = value.type === "literal" ? value.value : value.type === "raw" ? value.value?.value : undefined;
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(REFERENCE)) add(match[1]!, variable);
  }
  return found;
}

function flavor(service: LocalService): string {
  if (service.kind === "database") return service.engine ?? "database";
  if (service.kind === "function") return service.cron ? "cron function" : "function";
  if (service.prebuilt) return "image";
  if (service.build) return service.cron ? `cron · ${service.build.builder}` : service.build.builder;
  return service.cron ? "cron · image" : "image";
}

function offFlavor(resource: Resource): string {
  if (resource.type === "database") return resource.engine ?? "database";
  if (isFunction(resource)) return resource.deploy?.cronSchedule ? "cron function" : "function";
  return resource.deploy?.cronSchedule ? "cron" : resource.source?.image ? "image" : "service";
}

const isFunction = (resource: Resource): boolean => resource.kind === "function";

/** One service's state from its containers and the `up` in flight. */
export function serviceState(service: LocalService, rows: Container[], job: JobView | undefined, live: boolean): { state: NodeState; detail: string; ready: number } {
  if (!live) return { state: "planned", detail: "not started", ready: 0 };
  const jobRunning = job?.state === "running";
  const progress = job?.progress;
  const mine = rows.filter(row => row.service === service.key);
  const running = mine.filter(row => row.state === "running");
  const ready = running.filter(row => row.health === "" || row.health === "healthy").length;

  if (progress?.buildFailed.includes(service.name) || progress?.buildFailed.includes(service.key)) return { state: "failed", detail: "build failed", ready };
  // In a sandbox nothing builds until the sandbox exists and the tree is in it.
  const outside = Boolean(job?.sandbox && !job.sandbox.inside);
  if (jobRunning && outside && mine.length === 0) return { state: "starting", detail: "waiting for the sandbox", ready };
  if (jobRunning && !outside && service.build && (progress!.step === "plan" || progress!.step === "build") && !progress!.built.includes(service.name)) {
    return { state: "building", detail: `building with ${service.build.builder}`, ready };
  }
  if (service.cron) {
    if (running.length) return { state: "running", detail: "running now", ready };
    if (mine.length === 0) return jobRunning ? { state: "starting", detail: "waiting to be created", ready } : { state: "stopped", detail: "not created", ready };
    const last = mine[0]!;
    if (last.state === "exited" && last.exitCode !== 0) return { state: "crashed", detail: `last run exited ${last.exitCode}`, ready };
    return { state: "scheduled", detail: `runs ${service.cron} UTC`, ready };
  }
  if (mine.length === 0) return jobRunning ? { state: "starting", detail: "waiting to start", ready } : { state: "stopped", detail: "not started", ready };
  const unhealthy = running.filter(row => row.health === "unhealthy").length;
  if (unhealthy) return { state: "unhealthy", detail: `healthcheck failing on ${unhealthy} of ${mine.length}`, ready };
  if (running.length === 0) {
    const first = mine[0]!;
    if (mine.some(row => row.state === "restarting")) return { state: "crashed", detail: "keeps restarting", ready };
    if (mine.every(row => row.state === "created")) return jobRunning ? { state: "starting", detail: "created", ready } : { state: "stopped", detail: "created, not started", ready };
    const bad = mine.find(row => row.exitCode !== 0);
    if (bad) return { state: "crashed", detail: `exited ${bad.exitCode}`, ready };
    if (service.restart === "no") return { state: "completed", detail: "ran to completion", ready };
    return { state: "stopped", detail: first.state === "exited" ? "stopped" : first.state, ready };
  }
  if (mine.some(row => row.state === "restarting")) return { state: "crashed", detail: "a replica keeps restarting", ready };
  if (running.some(row => row.health === "starting")) return { state: "starting", detail: service.healthcheck?.path ? `waiting for ${service.healthcheck.path}` : "waiting for the ready probe", ready };
  if (ready < service.replicas) return jobRunning ? { state: "starting", detail: `${ready}/${service.replicas} replicas up`, ready } : { state: "unhealthy", detail: `${ready}/${service.replicas} replicas up`, ready };
  if (running.every(row => row.health === "healthy")) {
    return { state: "healthy", detail: service.healthcheck?.path ? `healthy at ${service.healthcheck.path}` : "accepting connections", ready };
  }
  return { state: "running", detail: "running, no healthcheck", ready };
}

const UP_STATES: NodeState[] = ["healthy", "running", "scheduled", "completed"];

/**
 * The stages one service goes through in an `up`, read from what `up` has
 * printed so far: build (code services), pre-deploy (when it has a command),
 * deploy. Data is deployed before any pre-deploy command, and those before
 * the services.
 */
export function stagesOf(service: LocalService, state: NodeState, job: JobView | undefined, dataReady: boolean): StageStep[] {
  if (!job) return [];
  const progress = job.progress;
  const running = job.state === "running";
  const steps: StageStep[] = [];
  const failedHere = progress.failedService === service.name || progress.failedService === service.key;
  const build = progress.builds?.[service.name];
  const buildFailed = progress.buildFailed.includes(service.name) || progress.buildFailed.includes(service.key);
  const up = UP_STATES.includes(state);
  const built = !service.build || progress.built.includes(service.name) || (up && !running);
  if (service.build) {
    steps.push({
      id: "build",
      label: "Build",
      state: buildFailed ? "failed" : built ? "done" : running && !(job.sandbox && !job.sandbox.inside) ? "active" : "todo",
      note: build?.cached ? `${service.build.builder}, cached` : service.build.builder,
      ...(build?.ms === undefined ? {} : { ms: build.ms }),
    });
  }
  const inStart = progress.step === "start" || progress.step === "ready" || (progress.step === "failed" && progress.failedStage !== "build");
  const predeploy = progress.predeploys?.[service.name];
  const started = progress.starts?.[service.name];
  const isData = service.kind === "database";
  // `up` prints a failed pre-deploy command under the service's own name.
  const predeployFailed = failedHere && !buildFailed && service.preDeploy.length > 0 && !predeploy && !started && !up && state !== "crashed" && state !== "unhealthy";
  if (service.preDeploy.length > 0) {
    steps.push({
      id: "predeploy",
      label: "Pre-deploy",
      state: predeployFailed ? "failed" : predeploy || started || up ? "done" : running && built && inStart && dataReady ? "active" : "todo",
      // Cut short: a command read from a live environment can carry a whole source tree (the fixture's do), and this note travels in every result.
      note: (text => (text.length > 200 ? `${text.slice(0, 199)}…` : text))(service.preDeploy.join(" && ")),
      ...(predeploy?.ms === undefined ? {} : { ms: predeploy.ms }),
    });
  }
  const before = steps.every(step => step.state === "done");
  // `up` names the first service still pending when Compose itself fails (a port already taken, say); one that is up did not fail.
  const deployFailed = !buildFailed && !predeployFailed && (state === "crashed" || state === "unhealthy" || (failedHere && progress.failedStage === "deploy" && !up));
  steps.push({
    id: "deploy",
    label: "Deploy",
    state: deployFailed ? "failed" : started || up ? "done" : running && before && inStart && (isData || dataReady) ? "active" : "todo",
    ...(started?.detail ? { note: started.detail } : {}),
    ...(started?.ms === undefined ? {} : { ms: started.ms }),
  });
  return steps;
}

/** Railway's own words for a state, as its project canvas and deployment list use them. */
export function statusOf(state: NodeState, stages: StageStep[], extra: { cron?: string; change?: CanvasNode["change"]; detail?: string } = {}): CanvasNode["status"] {
  const active = stages.find(step => step.state === "active");
  switch (state) {
    case "healthy":
    case "running":
      return { label: "Online", tone: "success" };
    case "completed":
      return { label: "Completed", tone: "success" };
    case "scheduled":
      return { label: "Ready", tone: "neutral" };
    case "building":
      return { label: "Building", tone: "progress", busy: true };
    case "starting":
      if (active?.id === "predeploy") return { label: "Running pre-deploy", tone: "progress", busy: true };
      if (active?.id === "deploy") return { label: "Deploying", tone: "progress", busy: true };
      return stages.length ? { label: "Queued", tone: "neutral" } : { label: "Deploying", tone: "progress", busy: true };
    case "failed":
      return { label: "Build failed", tone: "danger" };
    case "crashed":
      return { label: "Crashed", tone: "danger" };
    case "unhealthy":
      return { label: "Healthcheck failing", tone: "danger" };
    case "stopped":
      return stages.some(step => step.state === "failed") ? { label: "Failed", tone: "danger" } : { label: "Service is offline", tone: "neutral" };
    case "planned":
      return extra.change?.kind === "add" ? { label: "Will be created", tone: "success" } : extra.change?.kind === "change" ? { label: "Will redeploy", tone: "info" } : { label: "No changes", tone: "neutral" };
    default:
      return { label: "Off in this slice", tone: "neutral" };
  }
}

/** What the agent could do about a failure, most useful first. Plain words, tool names included. */
export function suggestions(failure: Pick<Failure, "service" | "stage"> & { reason?: string }, node?: Pick<CanvasNode, "kind" | "detail">): string[] {
  const name = failure.service ?? "the service";
  if (/port is already allocated|address already in use/i.test(failure.reason ?? "")) {
    return ["Another program took a port this copy needs between planning and starting.", "Call railway_up again: it picks a free port and leaves what is already running alone.", "If it repeats, railway_down and then railway_up."];
  }
  switch (failure.stage) {
    case "build":
      return [`Fix the build error in ${name}'s source, then call railway_up again; only ${name} is rebuilt.`, `railway_logs ${name} returns the full build log.`, `If ${name} is not what you are changing, run a prebuilt image for it: images={"${name}": "<image>"}.`];
    case "pre-deploy":
      return [`${name}'s pre-deploy command exited non-zero: read its output with railway_logs ${name}.`, `railway_env ${name} shows the variables the command ran with, such as its database URL.`, "Fix the command or what it needs, then call railway_up again."];
    case "healthcheck":
      return [`${name} runs but its healthcheck does not pass (${node?.detail ?? "no 200 in time"}): railway_logs ${name} shows whether it is listening.`, `It must listen on the port in its PORT variable: railway_env ${name}.`, "Fix it, then call railway_up again."];
    case "deploy":
      return node?.kind === "database"
        ? [`railway_logs ${name} shows why the database did not start.`, "If its data volume belongs to an earlier, different setup, start clean with railway_down volumes=true (this deletes its data)."]
        : [`${name} exits right after it starts: railway_logs ${name} has the full output.`, `A missing or wrong variable is the usual cause: railway_env ${name}.`, "Fix it, then call railway_up again; nothing else is restarted."];
    default:
      return ["The line above is what railway_up printed last; railway_status has more of its output.", "Call railway_up again once the cause is fixed: what is already running is left alone."];
  }
}

export function buildCanvas(input: CanvasInput): Canvas {
  const { plan, project, containers, job, checks } = input;
  const live = containers !== undefined;
  const rows = containers ?? [];
  const byAddress = new Map(project.resources.map(resource => [resource.address, resource]));
  const changeOf = new Map((input.changes ?? []).filter(change => change.kind !== "same" && !change.service.endsWith("-predeploy")).map(change => [change.service, change]));
  const nodes: CanvasNode[] = [];
  const edges = new Map<string, CanvasEdge>();
  const off = new Set(plan.off);
  const existing = input.existingVolumes ? new Set(input.existingVolumes) : undefined;
  const addEdge = (from: string, to: string, variable: string) => {
    const id = `${from}->${to}`;
    const edge = edges.get(id) ?? { id, from, to, variables: [], dead: false };
    if (!edge.variables.includes(variable)) edge.variables.push(variable);
    edges.set(id, edge);
  };
  const changeView = (key: string): CanvasNode["change"] | undefined => {
    const change = changeOf.get(key);
    // On a first start everything is new, whatever the diff happened to list.
    if (!change && input.firstRun) return { kind: "add", fields: [] };
    return change ? { kind: change.kind as "add" | "change" | "remove", fields: change.fields.slice(0, 6) } : undefined;
  };
  // Databases and bucket storage are deployed first; a service's own stages wait for them.
  const dataNames = [...plan.services.filter(service => service.kind === "database").map(service => service.name), ...(plan.buckets.length ? [plan.buckets.map(bucket => bucket.name).join(", ")] : [])];
  const dataReady = job ? dataNames.every(name => job.progress.started.includes(name)) || job.progress.step === "ready" : false;

  // Resources in the order the file declares them, running or not.
  const running = new Map(plan.services.map(service => [service.name, service]));
  const bucketNames = new Set(plan.buckets.map(bucket => bucket.name));
  for (const resource of project.resources) {
    if (resource.type === "service" || resource.type === "database") {
      const service = running.get(resource.name);
      if (service) {
        const { state, detail, ready } = serviceState(service, rows, job, live);
        const change = changeView(service.key);
        const mine = (checks ?? []).filter(result => result.subject === service.name && result.group !== "Reference");
        const stages = live ? stagesOf(service, state, job, dataReady) : [];
        const log = input.logs?.[service.name];
        nodes.push({
          id: service.name,
          name: service.name,
          kind: service.kind === "database" ? "database" : service.kind === "function" ? "function" : "service",
          flavor: flavor(service),
          state,
          status: statusOf(state, stages, { ...(service.cron ? { cron: service.cron } : {}), ...(change ? { change } : {}) }),
          detail,
          off: false,
          ...(service.cron ? {} : { replicas: { ready, wanted: service.replicas, declared: service.declaredReplicas } }),
          ...(service.publicUrl ? { url: service.publicUrl } : {}),
          ...(service.tcp.length && !input.sandbox ? { tcp: `localhost:${service.tcp[0]!.host}` } : {}),
          ...(service.cron ? { cron: service.cron } : {}),
          volumes: service.volumes.map(volume => {
            const forkOf = input.forks?.[volume.volume];
            if (forkOf) return { name: volume.volume, mountPath: volume.mountPath, source: "fork" as const, forkOf, ...(volume.hostPath ? { hostPath: volume.hostPath } : {}) };
            if (volume.hostPath) return { name: volume.volume, mountPath: volume.mountPath, source: "directory" as const, hostPath: volume.hostPath };
            return { name: volume.volume, mountPath: volume.mountPath, source: "volume" as const, ...(existing ? { exists: existing.has(volume.volume) } : {}) };
          }),
          ...(service.prebuilt ? { prebuilt: service.image } : {}),
          ...(change ? { change } : {}),
          ...(mine.length ? { checks: mine.map(result => ({ ok: result.ok, group: result.group, what: result.what, detail: result.detail })) } : {}),
          ...(stages.length ? { stages } : {}),
          ...(log?.lines.length ? { log: log.lines } : {}),
        });
        for (const reference of service.refs) addEdge(service.name, reference.target, reference.variable);
      } else {
        nodes.push({
          id: resource.name,
          name: resource.name,
          kind: resource.type === "database" ? "database" : isFunction(resource) ? "function" : "service",
          flavor: offFlavor(resource),
          state: "off",
          status: statusOf("off", []),
          detail: "off in this slice",
          off: true,
          ...(resource.deploy?.cronSchedule ? { cron: resource.deploy.cronSchedule } : {}),
          volumes: [],
        });
        for (const [target, variables] of referencedNames(resource, byAddress)) for (const variable of variables) addEdge(resource.name, target, variable);
      }
    } else if (resource.type === "bucket" && bucketNames.has(resource.name)) {
      const storage = rows.filter(row => row.service === STORAGE_KEY);
      const up = storage.find(row => row.state === "running");
      const state: NodeState = !live ? "planned" : up ? (up.health === "starting" ? "starting" : up.health === "unhealthy" ? "unhealthy" : "healthy") : storage.length ? (job?.state === "running" ? "starting" : "stopped") : job?.state === "running" ? "starting" : "stopped";
      const change = changeView(STORAGE_KEY);
      const mine = (checks ?? []).filter(result => result.group === "Route" && result.subject.split(", ").includes(resource.name));
      const started = job?.progress.starts?.[plan.buckets.map(bucket => bucket.name).join(", ")];
      const stages: StageStep[] = live && job ? [{ id: "deploy", label: "Deploy", state: state === "healthy" ? "done" : state === "unhealthy" ? "failed" : job.state === "running" && job.progress.step !== "plan" && job.progress.step !== "build" ? "active" : "todo", ...(started?.ms === undefined ? {} : { ms: started.ms }) }] : [];
      nodes.push({
        id: resource.name,
        name: resource.name,
        kind: "bucket",
        flavor: "S3-compatible",
        state,
        status: statusOf(state, stages, change ? { change } : {}),
        detail: state === "healthy" ? "bucket storage ready" : state === "planned" ? "not started" : state,
        off: false,
        ...(plan.storage && !input.sandbox ? { url: plan.storage.hostEndpoint } : {}),
        volumes: [],
        ...(change ? { change } : {}),
        ...(mine.length ? { checks: mine.map(result => ({ ok: result.ok, group: result.group, what: result.what, detail: result.detail })) } : {}),
        ...(stages.length ? { stages } : {}),
      });
    }
  }

  const known = new Set(nodes.map(node => node.id));
  const list = [...edges.values()].filter(edge => known.has(edge.from) && known.has(edge.to) && edge.from !== edge.to);
  for (const edge of list) edge.dead = off.has(edge.from) || off.has(edge.to);

  // A reference check names its service and the variables it covers; that is
  // enough to find the edge it proved.
  for (const result of checks ?? []) {
    if (result.group !== "Reference") continue;
    const first = result.what.split(/,| \+/)[0]!.trim();
    const edge = list.find(candidate => candidate.from === result.subject && candidate.variables.includes(first));
    if (!edge) continue;
    edge.check = edge.check ? { ok: edge.check.ok && result.ok, detail: `${edge.check.detail}; ${result.detail}` } : { ok: result.ok, detail: result.detail };
  }

  const counts: Canvas["counts"] = {};
  for (const node of nodes) counts[node.state] = (counts[node.state] ?? 0) + 1;
  const active = nodes.filter(node => !node.off);
  const allUp = active.length > 0 && active.every(node => UP_STATES.includes(node.state));
  const phase: Canvas["phase"] = !live
    ? "planned"
    : job?.state === "running"
      ? "starting"
      : job?.state === "failed"
        ? // The last railway_up did not finish, whatever happens to be running: saying "ready" here would be a lie.
          "failed"
        : allUp
          ? "ready"
          : active.every(node => node.state === "stopped")
            ? "stopped"
            : active.some(node => node.state === "starting" || node.state === "building")
              ? "starting"
              : "degraded";

  const failures = (checks ?? []).filter(result => !result.ok);
  const slice = input.slice ?? {};
  const mode = viewMode(input.tool, phase, checks !== undefined);

  // What broke, where: the job's own account first, then any service that is down.
  let failure: Failure | undefined;
  if (phase === "failed" || phase === "degraded") {
    const progress = job?.state === "failed" ? job.progress : undefined;
    const named = active.find(node => node.name === progress?.failedService);
    const broken = (named && !UP_STATES.includes(named.state) ? named : undefined) ?? active.find(node => ["failed", "crashed", "unhealthy"].includes(node.state));
    const failedStep = broken?.stages?.find(step => step.state === "failed");
    const stage: Failure["stage"] = broken?.state === "failed" || failedStep?.id === "build" ? "build" : failedStep?.id === "predeploy" ? "pre-deploy" : broken?.state === "unhealthy" ? "healthcheck" : broken ? "deploy" : "run";
    const given = broken ? input.logs?.[broken.name] : undefined;
    const lines = given?.lines.length ? given.lines : (progress?.failLines ?? []);
    const reason = broken ? (stage === "build" ? "The build exited with an error" : stage === "pre-deploy" ? `Its pre-deploy command exited non-zero: ${broken.stages?.find(step => step.id === "predeploy")?.note ?? ""}`.trim() : stage === "healthcheck" ? broken.detail : (progress?.error?.replace(`${broken.name}: `, "") ?? broken.detail)) : ((named ? progress?.error?.replace(`${named.name}: `, "") : progress?.error) ?? "The last railway_up did not finish");
    const title = broken ? (stage === "build" ? `${broken.name} failed to build` : stage === "pre-deploy" ? `${broken.name}'s pre-deploy command failed` : stage === "healthcheck" ? `${broken.name} is not passing its healthcheck` : `${broken.name} crashed`) : "The bring-up did not finish";
    failure = {
      ...(broken ? { service: broken.name } : {}),
      stage,
      title,
      reason,
      log: lines.slice(-14),
      logSource: given?.source ?? (lines.length ? "railway_up output" : ""),
      tries: suggestions({ ...(broken ? { service: broken.name } : {}), stage, reason }, broken),
    };
    if (broken && !broken.log && lines.length) broken.log = lines.slice(-14);
    // The start said this service failed, and its row is caught between two tries (its container is up for a moment, or
    // not there yet): the row says what the failure says, never "Queued" or "Deploying" beside a failure of its own.
    if (broken && !["failed", "crashed", "unhealthy", "stopped"].includes(broken.state)) broken.status = stage === "build" ? { label: "Build failed", tone: "danger" } : stage === "pre-deploy" ? { label: "Pre-deploy failed", tone: "danger" } : { label: "Crashed", tone: "danger" };
  }

  // The plan in words a person can decide on.
  let notes: PlanNotes | undefined;
  if (mode === "plan") {
    const byKey = new Map(plan.services.map(service => [service.key, service]));
    const named = (key: string) => (key === STORAGE_KEY ? plan.buckets.map(bucket => bucket.name).join(", ") : (byKey.get(key)?.name ?? key));
    const visible = [...changeOf.values()].filter(change => byKey.has(change.service) || change.service === STORAGE_KEY || change.kind === "remove").filter(change => change.service !== ROUTER_KEY && change.service !== CRON_KEY);
    notes = {
      firstRun: input.firstRun ?? false,
      create: visible.filter(change => change.kind === "add").map(change => named(change.service)),
      change: visible.filter(change => change.kind === "change").map(change => ({ name: named(change.service), fields: change.fields.slice(0, 4) })),
      remove: visible.filter(change => change.kind === "remove").map(change => named(change.service)),
      builds: plan.services.filter(service => service.build).map(service => ({ name: service.name, builder: service.build!.builder })),
      prebuilt: plan.services.filter(service => service.prebuilt).map(service => ({ name: service.name, image: service.image })),
      data: nodes.flatMap(node => node.volumes.map(volume => ({ service: node.name, ...volume }))),
      dangling: list.filter(edge => edge.dead && !off.has(edge.from) && off.has(edge.to)).map(edge => ({ from: edge.from, to: edge.to, variables: edge.variables })),
    };
  }

  const results: Evidence[] = (checks ?? []).map(({ group, ok, subject, what, target, detail }) => ({ group, ok, subject, what, target, detail })).sort((a, b) => Number(a.ok) - Number(b.ok));
  return {
    view: "railway-canvas",
    version: 2,
    tool: input.tool,
    mode,
    project: plan.project,
    ...(input.instance ? { instance: input.instance } : {}),
    slug: plan.slug,
    environment: plan.environment,
    cwd: input.cwd,
    capturedAt: (input.now ?? new Date()).toISOString(),
    phase,
    ready: phase === "ready",
    target: input.sandbox ? "sandbox" : "local",
    ...(input.sandbox ? { sandbox: input.sandbox } : {}),
    ...(input.forkTree ? { forkTree: input.forkTree } : {}),
    ...(input.sandbox || input.forkTree ? { refresh: { target: "sandbox" as const, ...(input.fork ? { fork: input.fork } : {}), ...(mode === "forks" ? { forks: true } : {}) } } : {}),
    slice: {
      running: active.length,
      total: nodes.length,
      off: plan.off,
      ...(slice.only?.length ? { only: slice.only } : {}),
      ...(slice.without?.length ? { without: slice.without } : {}),
      ...(slice.images && Object.keys(slice.images).length ? { images: slice.images } : {}),
      ...(slice.mounts && Object.keys(slice.mounts).length ? { mounts: slice.mounts } : {}),
    },
    counts,
    nodes,
    edges: list,
    ...(job ? { job } : {}),
    ...(checks ? { checks: { passed: checks.length - failures.length, failed: failures.length, total: checks.length, verdict: verdictOf(checks), failures: failures.map(({ group, subject, what, target, detail }) => ({ group, subject, what, target, detail })), results } } : {}),
    ...(failure ? { failure } : {}),
    ...(notes ? { plan: notes } : {}),
    canvasUrl: plan.router.canvasUrl,
    warnings: plan.warnings.map(note => `${note.subject}: ${note.message}`),
  };
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** One line a person can trust: what was proven, or what was not. */
export function verdictOf(checks: Array<Pick<CheckResult, "group" | "ok">>): string {
  const of = (group: string) => checks.filter(result => result.group === group);
  const parts = [of("Reference").length ? plural(of("Reference").length, "reference") : "", of("Route").length ? plural(of("Route").length, "route") : "", of("Health").length ? plural(of("Health").length, "healthcheck") : ""].filter(Boolean);
  const failed = checks.filter(result => !result.ok).length;
  if (checks.length === 0) return "Nothing to check";
  // Isolation rows exist only in a sandbox, and only pass when the environment it was made in refused it.
  if (failed === 0) return `Wiring verified: ${parts.join(", ")}${of("Isolation").length ? `; production unreachable from here (${plural(of("Isolation").length, "isolation check")})` : ""}`;
  return `${failed} of ${checks.length} checks failed`;
}

/**
 * How a volume's data is described, to a person or to the model. Never "empty" unless that is known.
 * A volume that exists is not said to hold "data from earlier runs": after a first `up` it exists because that `up`
 * made it, and the sentence then contradicted the check's DATA line ("NEW EMPTY volume (not the environment's data)")
 * in the same turn (found live, test/t3/uber.ts, 2026-12-07: the agent reported the two as disagreeing). What is known
 * is whose it is and that it is kept; both lines now say it is not the environment's data.
 */
export function volumeWords(volume: VolumeView): string {
  if (volume.source === "fork") return `fork of ${volume.forkOf ?? "an existing volume"}`;
  if (volume.source === "directory") return `mounted directory ${volume.hostPath ?? ""}`.trim();
  if (volume.exists === true) return `volume ${volume.name} (this machine's own volume, not the environment's data: it holds only what runs here have written, and is kept between runs)`;
  if (volume.exists === false) return `volume ${volume.name} (new, created empty on first start)`;
  return `volume ${volume.name} (named, kept between runs)`;
}

// ---- text for the model --------------------------------------------------

const pad = (text: string, size: number) => text + " ".repeat(Math.max(0, size - text.length));

/** The canvas as a few plain lines: what the model reads. */
export function describeCanvas(canvas: Canvas): string {
  const lines: string[] = [];
  const where = canvas.instance ? `${canvas.project} (instance ${canvas.instance})` : canvas.project;
  const sliceText = canvas.slice.off.length ? `slice of ${canvas.slice.running} of ${canvas.slice.total} resources; off: ${canvas.slice.off.join(", ")}` : `all ${canvas.slice.total} resources`;
  const headline: Record<Canvas["phase"], string> = {
    planned: "PLAN (nothing started by this call)",
    starting: "STARTING, not ready yet",
    ready: "READY",
    degraded: "NOT HEALTHY",
    failed: "FAILED",
    stopped: "STOPPED (nothing is running)",
  };
  lines.push(`${where}: ${headline[canvas.phase]}. ${sliceText}.`);
  if (canvas.sandbox) lines.push(describeSandbox(canvas.sandbox));
  const nameWidth = Math.max(...canvas.nodes.map(node => node.name.length));
  for (const node of canvas.nodes) {
    if (node.off) continue;
    const parts = [pad(node.name, nameWidth), pad(node.state, 9), pad(node.flavor, 13)];
    if (node.replicas && node.replicas.wanted > 1) parts.push(`${node.replicas.ready}/${node.replicas.wanted} replicas`);
    if (node.url) parts.push(node.url);
    else if (node.tcp) parts.push(node.tcp);
    for (const volume of node.volumes) parts.push(`data: ${volumeWords(volume)}`);
    if (node.change) parts.push(`[${node.change.kind}${node.change.fields.length ? `: ${node.change.fields.join(", ")}` : ""}]`);
    if (!["healthy", "running", "planned"].includes(node.state)) parts.push(`(${node.detail})`);
    lines.push(`  ${parts.join("  ").trimEnd()}`);
  }
  if (canvas.job) {
    const seconds = Math.round(canvas.job.elapsedMs / 1000);
    const where = canvas.job.sandbox && !canvas.job.sandbox.inside ? (canvas.job.sandbox.step === "create" ? (canvas.sandbox?.id ? "reaching the sandbox" : "creating the sandbox") : "preparing the sandbox") : `step "${canvas.job.progress.step}"`;
    if (canvas.job.state === "running") lines.push(`up job ${canvas.job.id}: running for ${seconds}s, ${where}.`);
    else if (canvas.job.state === "failed") lines.push(`up job ${canvas.job.id}: FAILED after ${seconds}s. ${canvas.job.progress.error ?? ""}`.trimEnd());
    else lines.push(`up job ${canvas.job.id}: finished in ${canvas.job.progress.readyIn ?? `${seconds}s`}.`);
  }
  if (canvas.plan?.dangling.length) lines.push(`Dangling: ${canvas.plan.dangling.map(entry => `${entry.from} reads ${entry.variables.join(", ")} from ${entry.to}, which is off`).join("; ")}.`);
  if (canvas.checks) {
    lines.push(canvas.checks.failed ? `Wiring: ${canvas.checks.failed} of ${canvas.checks.total} checks FAILED.` : `Wiring: all ${canvas.checks.total} checks passed.`);
    for (const failure of canvas.checks.failures) lines.push(`  FAIL ${failure.group.toLowerCase()} ${failure.subject} ${failure.what} -> ${failure.target}: ${failure.detail}`);
  }
  if (canvas.forkTree) lines.push(...describeForks(canvas.forkTree));
  for (const warning of canvas.warnings.slice(0, 4)) lines.push(`note: ${warning}`);
  return lines.join("\n");
}

/** A sandbox in one or two lines: what the model needs to tell the person where to look. */
export function describeSandbox(sandbox: SandboxView): string {
  const facts = [sandbox.size, sandbox.region, sandbox.backend === "raildev" ? "Railway's development environment" : ""].filter(Boolean).join(", ");
  if (!sandbox.id && sandbox.state === "gone") return "Target: a Railway sandbox. None exists for this project right now.";
  const head = sandbox.id ? `Runs in sandbox ${sandbox.id}${sandbox.label !== "base" ? ` (fork "${sandbox.label}")` : ""}${facts ? ` (${facts})` : ""}` : "Runs in a Railway sandbox that is being created";
  // The code is in the sandbox.
  const parts = [sandbox.inside ? `${head}. You are inside it: the code is here, and is read and edited with your own file tools and shell.` : `${head}. The sandbox is the workspace: the code is in it, and is read and edited there with the workspace tools.`];
  if (sandbox.template) parts.push(`  started from the saved template "${sandbox.template}": its disk with the images already built there, nothing rebuilt unless the code is changed.`);
  // A template's name alone does not say whose data: a start from an automatic template forks the environment's volumes as they are now (environmentData).
  for (const volume of sandbox.volumes) parts.push(`  data: ${volume.name} runs on a copy-on-write fork of ${sandbox.template && !sandbox.environmentData ? `the ${volume.name} data saved in template "${sandbox.template}" (rows as of that save: the environment's as they were when the save's sandbox forked them, plus what was written before the save; not the environment's rows now)` : `the environment's ${volume.name} volume${sandbox.template ? " as it was when this sandbox was created (nothing of the data is the template's)" : ""}`}, mounted at ${volume.mountPath}${volume.credentials.length ? `, with the credentials that data was created with (${volume.credentials.join(", ")})` : ""}. Writes stay in the sandbox.`);
  if (sandbox.previews.length) parts.push(`  preview: ${sandbox.previews.map(preview => `${preview.name} ${preview.url}`).join("  ")}`);
  if (sandbox.panelUrl) parts.push(`  dashboard panel: ${sandbox.panelUrl}`);
  if (sandbox.note) parts.push(`  ${sandbox.note}`);
  return parts.join("\n");
}

export function describeForks(tree: ForkTree): string[] {
  if (tree.forks.length === 0) return [];
  const lines = [`Forks of sandbox ${tree.base.id}: ${tree.forks.length}.`];
  // What every fork shares is said once; with many forks a line each would bury the states.
  const shared = tree.forks.length > 1 ? (tree.forks[0]?.differs ?? []).filter(text => tree.forks.every(fork => fork.differs.includes(text))) : [];
  for (const fork of tree.forks) {
    const own = fork.differs.filter(text => !shared.includes(text));
    const result = fork.result ? `  ran ${fork.result.candidate}: ${fork.result.label}${fork.result.note ? ` (${fork.result.note})` : ""}` : "";
    lines.push(`  ${fork.label}  ${fork.kept ? "KEPT " : ""}${fork.state.toUpperCase()}  ${fork.url ?? ""}  ${fork.detail}${result}${own.length ? `  [${own.join("; ")}]` : ""}`.replace(/ {3,}/g, "  ").trimEnd());
  }
  if (shared.length) lines.push(`  every fork: ${shared.join("; ")}`);
  return lines;
}

/** A fork's state from its own bring-up: the log `rlocal sandbox fork` writes for it, and how it ended. */
export function forkState(input: { created: boolean; log?: string; exitCode?: number; gone?: boolean }): { state: ForkView["state"]; detail: string; progress?: JobProgress } {
  if (input.gone) return { state: "gone", detail: "destroyed" };
  if (!input.created) return { state: "forking", detail: "taking a copy of the disk and volumes" };
  if (input.log === undefined) return { state: "starting", detail: "booting from the copy" };
  const progress = parseUpLog(input.log);
  if (input.exitCode === undefined) return { state: "starting", detail: progress.step === "plan" ? "planning" : progress.step === "build" ? "building" : "starting services", progress };
  if (input.exitCode === 0) return { state: "ready", detail: progress.readyIn ? `ready in ${progress.readyIn}` : "ready", progress };
  return { state: "failed", detail: progress.error ?? `rlocal up exited ${input.exitCode}`, progress };
}

/** Masks the password of any URL in free text: for output that comes back from a sandbox, whose secrets this process never holds. */
export function maskUrlPasswords(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@"']*):([^\s@/"']{3,})@/gi, (_all, head: string) => `${head}:•••••@`);
}

/**
 * A duration as rlocal printed it, with a minute's worth of seconds carried: its own rounding (src/ui.ts `duration`:
 * the minutes floored, the seconds rounded) prints 179.6 s as "2m60s", and the rlocal inside a sandbox made from an
 * older save prints it so whatever this checkout's does. Pure.
 */
export const tidyDuration = (said: string): string => said.replace(/\b(\d+)m60s\b/, (_all, minutes: string) => `${Number(minutes) + 1}m0s`);

/** What a tool that draws no frame hands the model: the facts, without the drawing data. */
export function leanStatus(canvas: Canvas): Record<string, unknown> {
  return {
    phase: canvas.phase,
    ready: canvas.ready,
    project: canvas.project,
    ...(canvas.instance ? { instance: canvas.instance } : {}),
    services: canvas.nodes.filter(node => !node.off).map(node => ({ name: node.name, state: node.state, ...(node.url ? { url: node.url } : node.tcp ? { address: node.tcp } : {}) })),
    off: canvas.slice.off,
    target: canvas.target,
    ...(canvas.sandbox ? { sandbox: { id: canvas.sandbox.id, state: canvas.sandbox.state, ...(canvas.sandbox.size ? { size: canvas.sandbox.size } : {}), ...(canvas.sandbox.region ? { region: canvas.sandbox.region } : {}), previews: canvas.sandbox.previews, ...(canvas.sandbox.panelUrl ? { panel: canvas.sandbox.panelUrl } : {}) } } : {}),
    // What sets each fork apart (its code against the base's, from the sandboxes' own repositories; its data) goes with
    // the row, as the words say it, and with when the tree was read: a status that draws no frame said it in words only.
    ...(canvas.forkTree?.forks.length ? { forksReadAt: canvas.capturedAt } : {}),
    ...(canvas.forkTree?.forks.length ? { forks: canvas.forkTree.forks.map(fork => ({ label: fork.label, id: fork.id, state: fork.state, ...(fork.url ? { url: fork.url } : {}), ...(fork.kept ? { kept: true } : {}), ...(fork.differs.length ? { differs: fork.differs } : {}), ...(fork.result ? { ran: fork.result.candidate, verdict: fork.result.verdict, result: fork.result.label, ...(fork.result.note ? { note: fork.result.note } : {}) } : {}) })) } : {}),
    ...(canvas.job ? { job: { id: canvas.job.id, state: canvas.job.state, seconds: Math.round(canvas.job.elapsedMs / 1000), ...(canvas.job.progress.error ? { error: canvas.job.progress.error } : {}) } } : {}),
    ...(canvas.failure ? { failure: { service: canvas.failure.service, stage: canvas.failure.stage, reason: canvas.failure.reason } } : {}),
  };
}

/** Hides every known secret value in free text such as logs. */
export function scrub(text: string, secrets: Iterable<string>, mask: (value: string) => string): string {
  let out = text;
  for (const secret of [...new Set(secrets)].filter(value => value.length >= 6).sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(secret, mask(secret));
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.replaceAll(encoded, mask(secret));
  }
  return out;
}

/** Every secret a plan holds: values that carry a mask, and the storage keys. */
export function planSecrets(plan: LocalPlan, stored: Record<string, string> = {}): string[] {
  const found = new Set<string>(Object.values(stored));
  for (const service of plan.services) {
    for (const entry of Object.values(service.env)) {
      if (entry.masked === undefined) continue;
      found.add(entry.value);
      // A URL that embeds a password: hide the password wherever it shows up alone.
      const password = /:\/\/[^:/@]*:([^@]+)@/.exec(entry.value)?.[1];
      if (password) found.add(decodeURIComponent(password));
    }
  }
  if (plan.storage) {
    found.add(plan.storage.accessKey);
    found.add(plan.storage.secretKey);
  }
  return [...found].filter(Boolean);
}
