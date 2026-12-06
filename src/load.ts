import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { clientFor, differences, fetchEnvironment, isSnapshotPath, parseRef, readSnapshot, toProject, withTree } from "./environment.ts";
import type { ApiTarget, Converted, Difference, EnvironmentFacts } from "./environment.ts";
import { evaluateAsync, findConfigFile } from "./evaluate.ts";
import type { Evaluated } from "./evaluate.ts";
import { render } from "./compose.ts";
import type { Rendered } from "./compose.ts";
import { Compose, containersAsync, portFree } from "./docker.ts";
import { applyRemembered } from "./images.ts";
import { ROUTER_KEY, planLocal } from "./plan.ts";
import type { LocalPlan, Note, PlanInputs, Slice } from "./plan.ts";
import { startTimeoutOverride, stretchHealthchecks } from "./progress.ts";
import { StateDir, readOverrides } from "./state.ts";
import { projectSlug } from "./graph.ts";
import { mapTrees, readLink as readLinkRecord, removeLink, resolveSource, targetInUse, writeLink } from "./link.ts";
import type { Source, TreeMapping } from "./link.ts";

export interface Options {
  file?: string;
  environment: string;
  maxReplicas: number;
  cwd: string;
  instance?: string;
  /** `service=domain` pairs from --public-domain. */
  publicDomains?: Record<string, string>;
  /** A slice replaces the remembered one; `{}` goes back to the whole project. */
  slice?: Slice;
  /**
   * The live environment to plan from: `<projectId>/<environmentId>`, an
   * environment id, or the path of a snapshot file. Read again every time it
   * is given; remembered (with what was read) until `fromFile`.
   */
  fromEnvironment?: string;
  /** Which decides what runs when an IaC file exists too. Default: the environment. */
  truth?: "environment" | "file";
  /** Forget the environment; plan from the IaC file alone again. */
  fromFile?: boolean;
  /** Which API `fromEnvironment` ids are read from. */
  target?: ApiTarget;
  /** Seconds a service may take to become ready; 0 forgets a remembered value. */
  startTimeout?: number;
  /** --frame-origin: origins that may frame the published addresses; an empty list serves the app's headers as they are. */
  frameOrigins?: string[];
  /**
   * Leave every deployed image to be tried again instead of applying what the
   * last `up` found. `up` sets it: it is the command that finds out.
   */
  retryImages?: boolean;
  /**
   * No IaC file, and the directory's link names the environment: read it again
   * now instead of using what the last read left. `plan` and `up` set it; the
   * commands that only look at what runs (status, check, logs) do not.
   */
  refresh?: boolean;
  /** `--tree api=apps/api`: where a service's code is, when no IaC file says. Kept in the link record. */
  treeDirs?: Record<string, string>;
}

/** The live environment a plan was made from or beside. */
export interface LoadedEnvironment {
  project: { id: string; name: string };
  environment: { id: string; name: string };
  truth: "environment" | "file";
  endpoint: string;
  fetchedAt: string;
  /** Read from the API by this command, as opposed to the snapshot kept from an earlier one. */
  fresh: boolean;
  /** What differs between the IaC file and the environment; absent when there is no file. */
  differences?: Difference[];
  /** What reading the environment had to interpret. */
  notes: Note[];
  /** No IaC file: how the environment was found (src/link.ts), as one line for the user. */
  linked?: { how: Source["how"]; via: string; notice: string };
  /** No IaC file: the directory each --tree service is built from, and how it was arrived at. */
  trees?: TreeMapping[];
}

export const SNAPSHOT_FILE = "environment.json";

export interface Loaded {
  evaluated: Evaluated;
  plan: LocalPlan;
  rendered: Rendered;
  state: StateDir;
  compose: Compose;
  environment?: LoadedEnvironment;
}

const ROUTER_PORTS = [80, 8080, 8880, 18080, 28080];

// file -> evaluated graph -> local plan -> compose. Read-only apart from the
// state directory: nothing is built or started here.
export async function load(options: Options): Promise<Loaded> {
  // An IaC file, a live environment, or both. With no file, the directory
  // rlocal was run in is the project's root.
  let file: string | undefined;
  let noFile: unknown;
  try {
    file = findConfigFile(options.cwd, options.file);
  } catch (error) {
    noFile = error;
  }
  const bare = resolve(options.cwd);
  if (options.fromFile && options.fromEnvironment) throw new Error("--from-file and --from-environment contradict each other.");
  // No file: the command, the directory's link, or the Railway CLI's link says which environment (src/link.ts).
  let source: Source | undefined;
  if (!file) {
    const kept = (dir: string) => existsSync(join(dir, ".railway", "local", SNAPSHOT_FILE));
    if (options.fromFile) {
      if (kept(bare)) await linkEnvironment(options, new StateDir(bare), false);
      removeLink(bare);
    }
    if (options.file || options.fromFile) throw noFile;
    source = resolveSource({ cwd: bare, ...(options.fromEnvironment ? { fromEnvironment: options.fromEnvironment } : {}), ...(options.target ? { target: options.target } : {}), kept });
  }
  const fromFile = file ? await evaluateAsync(file, { environment: options.environment }) : undefined;
  const root = fromFile?.root ?? source!.root;
  const state = new StateDir(root);
  // A link names the environment; what was read from it last time serves until `plan` or `up` asks again.
  let reading = options;
  if (source?.ref && !options.fromEnvironment) {
    const have = state.state.environment?.environment === source.ref.split("/")[1] && existsSync(state.path(SNAPSHOT_FILE));
    if (options.refresh || !have) reading = { ...options, fromEnvironment: source.ref, target: source.target };
  } else if (source && !options.target) {
    reading = { ...options, target: source.target };
  }
  const link = await linkEnvironment(reading, state, Boolean(file));
  // Naming an environment by its ids links the directory to it: the next command needs no flags.
  if (link?.fresh && options.fromEnvironment) {
    const before = source?.record ?? readLinkRecord(root);
    writeLink(root, {
      project: link.facts.project.id,
      environment: link.facts.environment.id,
      target: targetInUse(options.target),
      projectName: link.facts.project.name,
      environmentName: link.facts.environment.name,
      linkedAt: new Date().toISOString(),
      by: "--from-environment",
      ...(before?.environment === link.facts.environment.id && before.trees ? { trees: before.trees } : {}),
    });
  }
  if (options.slice) state.state.slice = Object.keys(options.slice).length ? options.slice : undefined;

  let evaluated: Evaluated;
  let environment: LoadedEnvironment | undefined;
  if (link) {
    const { facts, converted, truth, fresh, ms } = link;
    let live = truth === "environment" ? withTree(converted.project, fromFile?.project, state.state.slice?.tree ?? []) : undefined;
    // Services under edit that no IaC file describes: which directory is which (src/link.ts). Stops rather than guess.
    const tree = state.state.slice?.tree ?? [];
    let trees: TreeMapping[] | undefined;
    const treeNotes: Note[] = [];
    if (options.treeDirs && Object.keys(options.treeDirs).length && !live) throw new Error("--tree <service>=<directory> says where a service's code is when the environment decides what runs; with --truth file the IaC file says it.");
    if (live && (tree.length || options.treeDirs)) {
      const record = source?.record ?? readLinkRecord(root);
      const mapped = mapTrees({
        project: live,
        root,
        tree,
        described: (fromFile?.project.resources ?? []).filter(resource => resource.type === "service").map(resource => resource.name),
        ...(options.treeDirs ? { given: options.treeDirs } : {}),
        ...(record?.environment === facts.environment.id && record.trees ? { remembered: record.trees } : {}),
      });
      live = mapped.project;
      trees = mapped.mappings;
      treeNotes.push(...mapped.notes);
      const given = Object.fromEntries(mapped.mappings.filter(mapping => mapping.how === "flag").map(mapping => [mapping.service, mapping.directory]));
      if (Object.keys(given).length) {
        const base = record?.environment === facts.environment.id ? record : undefined;
        writeLink(root, {
          project: facts.project.id,
          environment: facts.environment.id,
          target: base?.target ?? source?.target ?? targetInUse(options.target),
          projectName: facts.project.name,
          environmentName: facts.environment.name,
          linkedAt: base?.linkedAt ?? new Date().toISOString(),
          // Only rlocal's own link decides the environment; beside the CLI's link or a snapshot file this just keeps the mapping.
          by: base?.by ?? (source?.how === "flag" && fresh ? "--from-environment" : source?.how === "rlocal-link" ? "rlocal link" : "mappings"),
          trees: { ...(base?.trees ?? {}), ...given },
        });
      }
    }
    evaluated = live ? { file: fromFile?.file ?? state.path(SNAPSHOT_FILE), root, project: live, ms } : fromFile!;
    environment = {
      project: facts.project,
      environment: facts.environment,
      truth,
      endpoint: facts.endpoint,
      fetchedAt: facts.fetchedAt,
      fresh,
      ...(fromFile ? { differences: differences(fromFile.project, converted.project) } : {}),
      notes: [...converted.notes, ...treeNotes],
      ...(source
        ? {
            linked: {
              how: source.how,
              via: source.via,
              notice:
                source.how === "flag"
                  ? `Planned from environment ${facts.environment.name} of ${facts.project.name}, named by --from-environment: no IaC file here. This directory is now linked to it, so later commands need no flags.`
                  : source.how === "kept"
                    ? `Planned from environment ${facts.environment.name} of ${facts.project.name}, kept from an earlier --from-environment: no IaC file here.`
                    : `Planned from the linked environment ${facts.environment.name} of ${facts.project.name}: no IaC file here (${source.via}).`,
            },
          }
        : {}),
      ...(trees?.length ? { trees } : {}),
    };
  } else {
    evaluated = fromFile!;
  }
  const slug = projectSlug(evaluated.project.name, options.instance);
  // Not the synchronous form: a daemon loads again for every apply, and answers edits meanwhile (1.5 s measured in a loaded sandbox).
  const existing = await containersAsync(slug);
  // Two checkouts of one project would share a Compose project and take
  // turns replacing each other's containers.
  const other = existing.find(container => container.root && container.root !== evaluated.root);
  if (other) {
    throw new Error(
      `A copy of "${evaluated.project.name}" from ${other.root} is already running as "${slug}". Stop it with rlocal down there, or run this one beside it with --instance <name>.`,
    );
  }
  const running = new Set(existing.filter(container => container.state === "running").map(container => container.service));

  // A port we already hold stays ours; anything else must be free now.
  const usable = async (name: string, port: number, holder: string) =>
    (state.state.ports[name] === port && running.has(holder)) || (await portFree(port));

  let routerPort = state.state.ports.router;
  if (!routerPort || !(await usable("router", routerPort, ROUTER_KEY))) {
    routerPort = undefined;
    for (const candidate of ROUTER_PORTS) {
      if (await portFree(candidate)) {
        routerPort = candidate;
        break;
      }
    }
    // Several copies on one machine (instances, forks, test runs) can hold
    // every preferred port; any free port above them serves just as well.
    for (let candidate = 28081; !routerPort && candidate < 28481; candidate += 1) {
      if (await portFree(candidate)) routerPort = candidate;
    }
    if (!routerPort) throw new Error(`None of the ports ${ROUTER_PORTS.join(", ")} or 28081-28480 is free for the local router.`);
    state.state.ports.router = routerPort;
  }

  if (options.publicDomains) state.state.publicDomains = options.publicDomains;
  if (options.startTimeout !== undefined) state.state.startTimeout = options.startTimeout > 0 ? options.startTimeout : undefined;
  if (options.frameOrigins !== undefined) {
    if (options.frameOrigins.length) state.state.frameOrigins = options.frameOrigins;
    else delete state.state.frameOrigins;
  }
  const requested = new Map<string, string>();
  const inputs: PlanInputs = {
    root: evaluated.root,
    environment: options.environment,
    routerPort,
    hostPort: (key: string, internal: number) => {
      const name = `${key}:${internal}`;
      requested.set(name, key);
      // First choice is the port developers expect (5432 for Postgres).
      return (state.state.ports[name] ??= internal);
    },
    secret: (key: string, length: number, alphabet: string) => state.secret(key, length, alphabet),
    overrides: readOverrides(evaluated.root),
    resolveRepo: (repo: string) => resolveRepo(repo, evaluated.root, state),
    maxReplicas: options.maxReplicas,
    ...(options.instance ? { instance: options.instance } : {}),
    ...(state.state.publicDomains && Object.keys(state.state.publicDomains).length ? { publicDomains: state.state.publicDomains } : {}),
    ...(state.state.slice ? { slice: state.state.slice } : {}),
    ...(link ? { deployed: link.converted.deployed, credentials: link.converted.credentials } : {}),
  };

  let plan = planLocal(evaluated.project, inputs);
  // Move any TCP port that something else holds, then plan again with the
  // new numbers so variables such as DATABASE_PUBLIC_URL agree.
  let moved = false;
  for (const [name, holder] of requested) {
    let port = state.state.ports[name]!;
    while (!(await usable(name, port, holder)) || portTaken(state, name, port)) {
      port = port < 10000 ? port + 10000 : port + 1;
      state.state.ports[name] = port;
      moved = true;
    }
  }
  if (moved) plan = planLocal(evaluated.project, inputs);
  state.save();
  if (environment) plan.notEmulated.push(...environment.notes.filter(note => note.subject === "shared" || plan.services.some(service => service.name === note.subject)));
  // What the last `up` learned about the deployed images, and how patient it was asked to be.
  if (!options.retryImages) applyRemembered(plan, state.state.images);
  stretchHealthchecks(plan, startTimeoutOverride(state.state.startTimeout));
  // Who may frame the published addresses, when this stack was told (a sandbox's dashboard; src/preview-headers.ts).
  if (state.state.frameOrigins?.length) plan.router.frameOrigins = state.state.frameOrigins;

  // Until `up` builds it, a code service's image is the one applied last, so
  // `plan` reports configuration changes and not a phantom image change.
  for (const service of plan.services) {
    const applied = (state.state.applied?.[service.key] as { image?: string } | undefined)?.image;
    if (service.build && applied) service.image = applied;
  }
  const rendered = render(plan, state.dir);
  return { evaluated, plan, rendered, state, compose: new Compose(plan.slug, state.path("compose.json")), ...(environment ? { environment } : {}) };
}

interface Link {
  facts: EnvironmentFacts;
  converted: Converted;
  truth: "environment" | "file";
  fresh: boolean;
  ms: number;
}

// Reads the environment when the command names one, and otherwise the
// snapshot kept from the last time. What was read holds the environment's
// secrets, so it lives in the state directory with mode 0600 and nowhere
// else; state.json keeps only ids and names.
async function linkEnvironment(options: Options, state: StateDir, hasFile: boolean): Promise<Link | undefined> {
  const started = performance.now();
  if (options.fromFile) {
    state.state.environment = undefined;
    state.state.images = undefined;
    rmSync(state.path(SNAPSHOT_FILE), { force: true });
    state.save();
    return undefined;
  }
  let facts: EnvironmentFacts | undefined;
  let fresh = false;
  if (options.fromEnvironment) {
    if (isSnapshotPath(options.fromEnvironment, options.cwd)) {
      facts = readSnapshot(isAbsolute(options.fromEnvironment) ? options.fromEnvironment : resolve(options.cwd, options.fromEnvironment));
    } else {
      const ref = parseRef(options.fromEnvironment);
      const named = options.target ?? process.env.RLOCAL_TARGET ?? process.env.RLOCAL_SANDBOX_TARGET ?? "";
      if (named && named !== "railway" && named !== "raildev") throw new Error(`Unknown target "${named}". Use railway or raildev.`);
      // As before, plus what the Railway CLI itself goes by: RAILWAY_ENV=dev means raildev.
      const target: ApiTarget = targetInUse(options.target);
      const client = await clientFor(target);
      facts = await fetchEnvironment(ref, client.gql, client.endpoint);
      fresh = true;
    }
    state.write(SNAPSHOT_FILE, `${JSON.stringify(facts, null, 2)}\n`, 0o600);
  } else if (state.state.environment && existsSync(state.path(SNAPSHOT_FILE))) {
    facts = readSnapshot(state.path(SNAPSHOT_FILE));
  } else if (!hasFile) {
    throw new Error("No .railway/railway.ts here, and no environment to plan from. Pass --from-environment <projectId>/<environmentId>.");
  }
  if (!facts) {
    if (options.truth) throw new Error("--truth chooses between an IaC file and a live environment; name the environment with --from-environment.");
    return undefined;
  }
  const same = state.state.environment?.environment === facts.environment.id;
  if (!same) state.state.images = undefined;
  const truth = options.truth ?? (same ? state.state.environment?.truth : undefined) ?? "environment";
  if (truth === "file" && !hasFile) throw new Error("--truth file needs an IaC file, and there is no .railway/railway.ts here.");
  state.state.environment = {
    project: facts.project.id,
    environment: facts.environment.id,
    projectName: facts.project.name,
    environmentName: facts.environment.name,
    truth,
    endpoint: facts.endpoint,
    fetchedAt: facts.fetchedAt,
  };
  return { facts, converted: toProject(facts), truth, fresh, ms: performance.now() - started };
}

function portTaken(state: StateDir, name: string, port: number): boolean {
  return Object.entries(state.state.ports).some(([other, value]) => other !== name && value === port);
}

// `github("owner/repo")` means "the code in that repository". When the config
// lives in a checkout of it, that is this working tree, uncommitted changes
// included. Otherwise it is a clone in the state directory, which `up` makes
// on first use (see `build.ts`); planning never touches the network.
function resolveRepo(repo: string, root: string, state: StateDir): { directory: string; clone: boolean } {
  const origin = spawnSync("git", ["-C", root, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).stdout?.trim() ?? "";
  const normalized = origin.replace(/\.git$/, "").toLowerCase();
  if (normalized.endsWith(`/${repo.toLowerCase()}`) || normalized.endsWith(`:${repo.toLowerCase()}`)) {
    return { directory: spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() || root, clone: false };
  }
  return { directory: state.path("sources", repo.replace(/[^a-zA-Z0-9._-]+/g, "-")), clone: true };
}
