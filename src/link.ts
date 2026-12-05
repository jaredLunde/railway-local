import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ApiTarget } from "./environment.ts";
import { findConfigFile } from "./evaluate.ts";
import type { ProjectDefinition, Resource } from "./graph.ts";
import type { Note } from "./plan.ts";

// No IaC file: which Railway environment does this directory mean?
//
// `railway dev` answers that from the directory's link. rlocal does the same
// when it finds no `.railway/railway.ts`, in this order, and says which it used:
//
//   1. --from-environment on the command
//   2. rlocal's own record for the directory: `.railway/local/link.json`
//      (written by `rlocal link` and by a --from-environment that named ids),
//      or the snapshot an earlier `--from-environment <file>` left there
//   3. the Railway CLI's link for the directory or a parent (`railway link`),
//      read from the CLI's config file and never written
//   4. nothing: an error that names the ways to fix it
//
// The record holds ids, names and directory mappings. Never a token: tokens
// are resolved by src/environment.ts (`clientFor`) each time one is needed.

export const LINK_FILE = "link.json";

export interface LinkRecord {
  version: 1;
  project: string;
  environment: string;
  /** Which API the ids belong to. */
  target: ApiTarget;
  projectName?: string;
  environmentName?: string;
  linkedAt: string;
  /**
   * What wrote it. "mappings" is not a link: it only keeps `trees` for an environment that something
   * else names (the Railway CLI's link, or a snapshot file), so it never decides which environment is used.
   */
  by: "rlocal link" | "--from-environment" | "mappings";
  /** Service name to the directory its code is in, relative to the linked directory. Only mappings the user gave. */
  trees?: Record<string, string>;
}

const linkPath = (root: string): string => join(root, ".railway", "local", LINK_FILE);

export function readLink(root: string): LinkRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(linkPath(root), "utf8")) as Partial<LinkRecord>;
    if (parsed.version !== 1 || typeof parsed.project !== "string" || typeof parsed.environment !== "string") return undefined;
    return { ...(parsed as LinkRecord), target: parsed.target === "raildev" ? "raildev" : "railway" };
  } catch {
    return undefined;
  }
}

/** The nearest directory, from `cwd` upwards, that holds a link record. */
export function findLink(cwd: string): { root: string; link: LinkRecord } | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const link = readLink(dir);
    if (link) return { root: dir, link };
    if (dirname(dir) === dir) return undefined;
  }
}

export function writeLink(root: string, record: Omit<LinkRecord, "version">): LinkRecord {
  const forbidden = Object.keys(record).filter(key => /token|secret|password/i.test(key));
  if (forbidden.length) throw new Error(`A link record holds ids and names, never credentials (${forbidden.join(", ")}).`);
  const full: LinkRecord = { version: 1, ...record };
  const file = linkPath(root);
  mkdirSync(dirname(file), { recursive: true });
  const ignore = join(dirname(file), ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(full, null, 2)}\n`);
  renameSync(tmp, file);
  return full;
}

export function removeLink(root: string): boolean {
  const file = linkPath(root);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

// ---- the Railway CLI's link ---------------------------------------------------

/** One entry of the CLI's `projects` map (cli/src/config.rs `LinkedProject`, camelCase). */
export interface CliLink {
  projectPath: string;
  project: string;
  environment: string;
  name?: string;
  environmentName?: string;
  service?: string;
}

/** The API the commands of this run are aimed at when nothing names one: as the CLI reads RAILWAY_ENV. */
export function targetInUse(explicit: ApiTarget | undefined, env: NodeJS.ProcessEnv = process.env): ApiTarget {
  if (explicit) return explicit;
  const named = (env.RLOCAL_TARGET || env.RLOCAL_SANDBOX_TARGET || "").trim();
  if (named === "railway" || named === "raildev") return named;
  return /^(dev|develop)$/i.test(env.RAILWAY_ENV ?? "") ? "raildev" : "railway";
}

/**
 * The CLI's config file for a target: `~/.railway/config.json` for Railway,
 * `config-dev.json` for raildev (the CLI's RAILWAY_ENV=dev). `RLOCAL_RAILWAY_CONFIG_DIR`
 * replaces `~/.railway` (tests). Only ever read.
 */
export function cliConfigFile(target: ApiTarget, env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.RLOCAL_RAILWAY_CONFIG_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".railway");
  return join(dir, target === "raildev" ? "config-dev.json" : "config.json");
}

/** The links in a CLI config file's text. Anything that is not a well-formed link is left out; the rest of the file (the user's tokens) is not looked at. */
export function parseCliConfig(text: string): CliLink[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const projects = (parsed as { projects?: unknown } | null)?.projects;
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) return [];
  const links: CliLink[] = [];
  for (const [path, entry] of Object.entries(projects as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const { project, environment, name, environmentName, service, projectPath } = entry as Record<string, unknown>;
    if (typeof project !== "string" || !project || typeof environment !== "string" || !environment) continue;
    links.push({
      projectPath: typeof projectPath === "string" && projectPath ? projectPath : path,
      project,
      environment,
      ...(typeof name === "string" && name ? { name } : {}),
      ...(typeof environmentName === "string" && environmentName ? { environmentName } : {}),
      ...(typeof service === "string" && service ? { service } : {}),
    });
  }
  return links;
}

/** The link the CLI would use in `cwd`: the one for it, or for the nearest parent that has one. */
export function closestCliLink(cwd: string, links: CliLink[]): CliLink | undefined {
  const byPath = new Map(links.map(link => [link.projectPath.replace(/\/+$/, "") || "/", link]));
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const link = byPath.get(dir);
    if (link) return link;
    if (dirname(dir) === dir) return undefined;
  }
}

export function readCliLink(cwd: string, target: ApiTarget, env: NodeJS.ProcessEnv = process.env): { link: CliLink; file: string } | undefined {
  const file = cliConfigFile(target, env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const link = closestCliLink(cwd, parseCliConfig(text));
  return link ? { link, file } : undefined;
}

// ---- which source ---------------------------------------------------------------

export interface Source {
  how: "flag" | "rlocal-link" | "kept" | "cli-link";
  /** The directory the project is rooted at: where the link is, else where rlocal was run. */
  root: string;
  /** What to hand `--from-environment`'s reader; absent for "kept" (the snapshot in the state directory). */
  ref?: string;
  target: ApiTarget;
  /** One line for the user: which link was used. */
  via: string;
  record?: LinkRecord;
}

export interface SourceInput {
  cwd: string;
  fromEnvironment?: string;
  target?: ApiTarget;
  env?: NodeJS.ProcessEnv;
  /** Whether `dir` holds an environment kept from an earlier run. Injected by src/load.ts. */
  kept?: (dir: string) => boolean;
}

const tilde = (path: string, env: NodeJS.ProcessEnv): string => {
  const home = env.HOME?.trim() || homedir();
  return home && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
};

/** Thrown when a directory has no IaC file and nothing says which environment it means. */
export class NotLinked extends Error {}

/** Where the plan comes from when there is no IaC file. Reads files only; no network. */
export function resolveSource(input: SourceInput): Source {
  const env = input.env ?? process.env;
  const cwd = resolve(input.cwd);
  const found = findLink(cwd);
  const own = found && found.link.by !== "mappings" ? found : undefined;
  if (input.fromEnvironment) {
    // The command names it. An existing record for the same directory keeps its root (and its mappings).
    return { how: "flag", root: cwd, ref: input.fromEnvironment, target: targetInUse(input.target, env), via: "--from-environment", ...(found?.root === cwd ? { record: found.link } : {}) };
  }
  if (own) {
    return {
      how: "rlocal-link",
      root: own.root,
      ref: `${own.link.project}/${own.link.environment}`,
      target: input.target ?? own.link.target,
      via: `rlocal link for ${own.root === cwd ? "this directory" : own.root}, .railway/local/${LINK_FILE}`,
      record: own.link,
    };
  }
  if (input.kept?.(cwd)) return { how: "kept", root: cwd, target: targetInUse(input.target, env), via: "the environment an earlier --from-environment left in .railway/local", ...(found?.root === cwd ? { record: found.link } : {}) };
  const target = targetInUse(input.target, env);
  const cli = readCliLink(cwd, target, env);
  if (cli) {
    return {
      how: "cli-link",
      root: cli.link.projectPath.replace(/\/+$/, "") || "/",
      ref: `${cli.link.project}/${cli.link.environment}`,
      target,
      via: `the Railway CLI's link for ${cli.link.projectPath === cwd ? "this directory" : cli.link.projectPath}, ${tilde(cli.file, env)}`,
      ...(readLink(cli.link.projectPath)?.by === "mappings" ? { record: readLink(cli.link.projectPath)! } : {}),
    };
  }
  const flag = target === "raildev" ? " --target raildev" : "";
  // Linked with the CLI in its other mode: the likeliest reason for landing here.
  const other: ApiTarget = target === "raildev" ? "railway" : "raildev";
  const elsewhere = readCliLink(cwd, other, env);
  throw new NotLinked(
    [
      `No .railway/railway.ts found here or in any parent directory, and ${cwd} is not linked to a Railway environment. Any one of these fixes it:`,
      `  rlocal link <projectId>/<environmentId>${flag}    link this directory once; every later command needs no flags`,
      `  ${target === "raildev" ? "RAILWAY_ENV=dev " : ""}railway link    link it with the Railway CLI; rlocal reads that link (looked in ${tilde(cliConfigFile(target, env), env)} for this directory and its parents)`,
      `  rlocal up --from-environment <projectId>/<environmentId>${flag}    name the environment on this command; it is remembered`,
      "Or describe the project in .railway/railway.ts (--file points at one elsewhere).",
      ...(elsewhere
        ? [`Note: the Railway CLI links ${elsewhere.link.projectPath} in its ${other === "raildev" ? "development (RAILWAY_ENV=dev)" : "production"} config. To use that link: ${other === "raildev" ? "RAILWAY_ENV=dev rlocal …, or --target raildev" : "--target railway"}.`]
        : []),
    ].join("\n"),
  );
}

/** The directory a project is rooted at, without evaluating it: where its IaC file's `.railway` is, else where its link is. */
export function projectRoot(cwd: string, file?: string, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const railwayDir = dirname(findConfigFile(cwd, file));
    return railwayDir.endsWith(".railway") ? dirname(railwayDir) : railwayDir;
  } catch (error) {
    if (file) throw error;
    return resolveSource({ cwd, env, kept: dir => existsSync(join(dir, ".railway", "local", "environment.json")) }).root;
  }
}

// ---- which directory is which service ----------------------------------------

/** A file that says "a project starts here" to Railpack or Docker. */
export const PROJECT_FILES = [
  "Dockerfile",
  "package.json",
  "bun.lock",
  "bun.lockb",
  "deno.json",
  "pyproject.toml",
  "requirements.txt",
  "Pipfile",
  "main.py",
  "app.py",
  "manage.py",
  "go.mod",
  "Cargo.toml",
  "Gemfile",
  "composer.json",
  "mix.exs",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "index.html",
  "Staticfile",
];

/** Where a directory named like a service is looked for, relative to the project's root. */
export const TREE_PARENTS = ["apps", "services", "packages", "."];

export interface TreeFs {
  /** Names in a directory; empty when it is not one. */
  list(dir: string): string[];
  isDirectory(path: string): boolean;
}

const realFs: TreeFs = {
  list: dir => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  isDirectory: path => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
};

export interface Candidate {
  /** Relative to the root, "." for the root itself. */
  directory: string;
  /** The project file that makes it one. */
  because: string;
}

const projectFileIn = (dir: string, fs: TreeFs): string | undefined => {
  const names = new Set(fs.list(dir));
  return PROJECT_FILES.find(name => names.has(name));
};

/**
 * Directories that could hold a service's code, judged by name alone:
 * `apps/<name>`, `services/<name>`, `packages/<name>` or `<name>` under the
 * root, holding a recognisable project file. The name matches exactly, apart
 * from case. Nothing else is guessed.
 */
export function candidatesFor(service: string, root: string, fs: TreeFs = realFs): Candidate[] {
  const found: Candidate[] = [];
  for (const parent of TREE_PARENTS) {
    const base = parent === "." ? root : join(root, parent);
    for (const entry of fs.list(base)) {
      if (entry.toLowerCase() !== service.toLowerCase() || entry.startsWith(".")) continue;
      const directory = parent === "." ? entry : `${parent}/${entry}`;
      if (!fs.isDirectory(join(root, directory))) continue;
      const because = projectFileIn(join(root, directory), fs);
      if (because) found.push({ directory, because });
    }
  }
  return found;
}

export interface TreeMapping {
  service: string;
  directory: string;
  how: "flag" | "link" | "environment" | "inferred";
}

export interface MapTreesInput {
  /** The project as the environment describes it. */
  project: ProjectDefinition;
  root: string;
  /** Services named with --tree. */
  tree: string[];
  /** Services the IaC file describes: their directory is the file's business, not ours. */
  described?: string[];
  /** Directories given on this command (`--tree api=apps/api`). */
  given?: Record<string, string>;
  /** Directories given before and kept in the link record. */
  remembered?: Record<string, string>;
  fs?: TreeFs;
}

export interface MappedTrees {
  project: ProjectDefinition;
  mappings: TreeMapping[];
  notes: Note[];
}

const clean = (directory: string): string => directory.replace(/^\.\/+/, "").replace(/^\/+|\/+$/g, "") || ".";

/**
 * Gives every `--tree` service a directory in the working tree, or stops.
 *
 * A directory the user gave (now, or before) wins. Then the service's own root
 * directory in the environment, when the environment builds it from source and
 * that directory exists here. Otherwise candidates are looked for by name: one
 * is used, and said; none or several stop with the flag that settles it.
 */
export function mapTrees(input: MapTreesInput): MappedTrees {
  const fs = input.fs ?? realFs;
  const mappings: TreeMapping[] = [];
  const notes: Note[] = [];
  const described = new Set(input.described ?? []);
  const unknown = Object.keys(input.given ?? {}).filter(name => !input.tree.includes(name));
  if (unknown.length) throw new Error(`--tree ${unknown[0]}=${input.given![unknown[0]!]} names a directory for ${unknown[0]}, which is not one of the --tree services.`);

  const resources = input.project.resources.map((resource): Resource => {
    if (resource.type !== "service" || !input.tree.includes(resource.name) || resource.kind === "function") return resource;
    const name = resource.name;
    if (described.has(name)) {
      if (input.given?.[name]) throw new Error(`--tree ${name}=${input.given[name]}: the IaC file already says where ${name}'s code is. Use --tree ${name}.`);
      return resource;
    }
    const image = resource.image ?? resource.source?.image ?? undefined;
    const repo = resource.source?.type === "github" ? resource.source.repo : undefined;
    const check = (directory: string, origin: string): string => {
      const relativeDirectory = clean(directory);
      if (isAbsolute(directory) || relativeDirectory.split("/").includes("..")) throw new Error(`--tree ${name}=${directory}: give a directory inside ${input.root}, relative to it.`);
      if (!fs.isDirectory(join(input.root, relativeDirectory))) throw new Error(`--tree ${name}: ${origin} ${relativeDirectory}, and there is no such directory in ${input.root}. Say where its code is: --tree ${name}=<directory>`);
      return relativeDirectory;
    };

    let directory: string | undefined;
    let how: TreeMapping["how"] | undefined;
    const settings = image ? undefined : (resource.source?.rootDirectory ?? undefined);
    if (input.given?.[name]) [directory, how] = [check(input.given[name], "you gave"), "flag"];
    else if (input.remembered?.[name]) [directory, how] = [check(input.remembered[name], "the link record says"), "link"];
    else if (!image && settings && clean(settings) !== ".") [directory, how] = [check(clean(settings), "the environment's root directory for it is"), "environment"]; // Railway writes it from the repository's root, often as /apps/api
    else if (!image && projectFileIn(input.root, fs)) [directory, how] = [".", "environment"];
    else {
      const candidates = candidatesFor(name, input.root, fs);
      const why = image ? `the environment runs ${name} as the image ${image}, so it records no root directory` : `the environment records no root directory for ${name}`;
      if (candidates.length === 0) {
        throw new Error(
          `--tree ${name}: ${why}, and no directory named ${name} with a project file was found in ${TREE_PARENTS.map(parent => (parent === "." ? "./" : `${parent}/`)).join(", ")} under ${input.root}.\nSay where its code is: --tree ${name}=<directory>`,
        );
      }
      if (candidates.length > 1) {
        throw new Error(
          [
            `--tree ${name}: ${why}, and more than one directory here could be it:`,
            ...candidates.map(candidate => `  ${candidate.directory}  (has ${candidate.because})`),
            `Choose one, for example: --tree ${name}=${candidates[0]!.directory}  (it is remembered)`,
          ].join("\n"),
        );
      }
      [directory, how] = [candidates[0]!.directory, "inferred"];
      notes.push({
        subject: name,
        message: `built from ./${directory}: ${why}, and that is the only directory named ${name} with a project file (${candidates[0]!.because}). --tree ${name}=<directory> chooses another`,
      });
    }
    mappings.push({ service: name, directory: directory!, how: how! });
    if (how === "environment") notes.push({ subject: name, message: `built from ./${directory === "." ? "" : directory}: the environment's root directory for it${repo ? ` (it deploys from github.com/${repo})` : ""}` });
    if (how === "flag" || how === "link") notes.push({ subject: name, message: `built from ./${directory === "." ? "" : directory}: ${how === "flag" ? "as given with --tree" : "as given before, kept in the link record"}` });

    const source = { type: "empty", ...(directory !== "." ? { rootDirectory: directory } : {}) } as Resource["source"];
    if (!image) return { ...resource, kind: "empty", source };
    // An image service's commands start that image (the fixture's carry the whole source). A build of the
    // directory starts the way the builder finds in it.
    const { startCommand, preDeployCommand, ...deploy } = resource.deploy ?? {};
    const dropped = [startCommand ? "start command" : "", preDeployCommand?.length ? "pre-deploy command" : ""].filter(Boolean);
    if (dropped.length) {
      notes.push({
        subject: name,
        message: `the environment's ${dropped.join(" and ")} belong${dropped.length > 1 ? "" : "s"} to the image ${image} and ${dropped.length > 1 ? "are" : "is"} not used for the build from ./${directory}: it starts the way the builder finds there${preDeployCommand?.length ? ", and no pre-deploy command runs" : ""}`,
      });
    }
    const { image: _image, deploy: _deploy, ...rest } = resource;
    return { ...rest, kind: "empty", source, ...(Object.keys(deploy).length ? { deploy } : {}) };
  });
  return { project: { ...input.project, resources }, mappings, notes };
}

// ---- rlocal link / unlink ---------------------------------------------------

/** `rlocal link [<projectId>/<environmentId>]`: record the link (after reading the environment's name, which proves it can be read), or show what is linked. */
export async function linkCommand(input: { cwd: string; ref?: string; target?: ApiTarget; env?: NodeJS.ProcessEnv }): Promise<string[]> {
  const env = input.env ?? process.env;
  const cwd = resolve(input.cwd);
  let file: string | undefined;
  try {
    file = findConfigFile(cwd);
  } catch {}
  const kept = (dir: string) => existsSync(join(dir, ".railway", "local", "environment.json"));
  if (!input.ref) {
    if (file) return [`${file} is here: it is what rlocal runs. (A link is what rlocal goes by when there is no IaC file.)`];
    const source = resolveSource({ cwd, env, kept, ...(input.target ? { target: input.target } : {}) });
    return [`${source.root} is linked to ${source.ref ?? "a kept environment snapshot"} on ${source.target} (${source.via}).`];
  }
  const { clientFor, parseRef } = await import("./environment.ts");
  const ref = parseRef(input.ref);
  const target = targetInUse(input.target, env);
  const client = await clientFor(target);
  const { environment } = await client.gql<{ environment: { id: string; name: string; projectId: string } }>(`query($id: String!) { environment(id: $id) { id name projectId } }`, { id: ref.environment });
  if (ref.project && environment.projectId !== ref.project) throw new Error(`Environment ${ref.environment} belongs to project ${environment.projectId}, not ${ref.project}.`);
  const { project } = await client.gql<{ project: { name: string } }>(`query($id: String!) { project(id: $id) { name } }`, { id: environment.projectId });
  const root = file ? (dirname(file).endsWith(".railway") ? dirname(dirname(file)) : dirname(file)) : cwd;
  const before = readLink(root);
  writeLink(root, {
    project: environment.projectId,
    environment: environment.id,
    target,
    projectName: project.name,
    environmentName: environment.name,
    linkedAt: new Date().toISOString(),
    by: "rlocal link",
    ...(before?.environment === environment.id && before.trees ? { trees: before.trees } : {}),
  });
  return [
    `Linked ${root} to environment ${environment.name} of ${project.name} on ${target} (.railway/local/${LINK_FILE}; ids and names only, no token).`,
    file ? `${file} is here and stays what rlocal runs; the link is used only where there is no IaC file.` : "rlocal plan, up, status and check need no flags here now.",
  ];
}

/** `rlocal unlink`: forget rlocal's own link and the environment it kept. The Railway CLI's link, if any, is the CLI's to remove. */
export function unlinkCommand(input: { cwd: string; target?: ApiTarget; env?: NodeJS.ProcessEnv }): string[] {
  const env = input.env ?? process.env;
  const cwd = resolve(input.cwd);
  const own = findLink(cwd);
  const root = own?.root ?? cwd;
  const local = join(root, ".railway", "local");
  const had = removeLink(root);
  const snapshot = join(local, "environment.json");
  const hadSnapshot = existsSync(snapshot);
  rmSync(snapshot, { force: true });
  try {
    const state = JSON.parse(readFileSync(join(local, "state.json"), "utf8")) as Record<string, unknown>;
    if (state.environment || state.images) {
      delete state.environment;
      delete state.images;
      writeFileSync(join(local, "state.json"), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    }
  } catch {}
  const lines = [had || hadSnapshot ? `Unlinked ${root}: rlocal's link${hadSnapshot ? " and the environment it kept" : ""} removed. Nothing was stopped: a copy still running is stopped with rlocal down, which needs the link, so run it before unlinking.` : `${root} has no rlocal link.`];
  const cli = readCliLink(cwd, targetInUse(input.target, env), env);
  if (cli) lines.push(`The Railway CLI still links ${cli.link.projectPath} (${tilde(cli.file, env)}); rlocal will use that. railway unlink removes it.`);
  return lines;
}

/** For a long-lived caller (the MCP server): when `cwd` has no IaC file and is linked to raildev, start minting the token in the background. Never throws. */
export function warmToken(cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    findConfigFile(cwd);
    return;
  } catch {}
  try {
    const source = resolveSource({ cwd, env });
    if (!source.ref || source.target !== "raildev" || !(env.RLOCAL_RAILDEV_ROOT || env.RLOCAL_RAILDEV_TOKEN)) return;
    void import("./raildev.ts").then(({ mintToken }) => mintToken()).catch(() => {});
  } catch {}
}
