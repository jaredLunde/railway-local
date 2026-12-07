import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus as hostCpus, homedir, totalmem } from "node:os";
import { docker } from "./docker.ts";
import { dirname, join } from "node:path";
import { forcesBuild } from "./plan.ts";
import type { ImageFacts, LocalService } from "./plan.ts";
import type { StateDir } from "./state.ts";
import { createIgnore, manifestDigest, manifestOf } from "./sync.ts";

// Code services are built into images with Railpack, the builder Railway uses
// for a service with no Dockerfile, so the container that runs here is built
// the way the deployed one is. A service with a Dockerfile uses it instead.

export const RAILPACK_VERSION = "0.44.0";
const RAILPACK_FRONTEND = `ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`;

export interface BuildResult {
  key: string;
  ok: boolean;
  ms: number;
  log: string;
  /** The runtimes Railpack installed, e.g. "bun 1.3, node 22". */
  provider?: string;
  /** The build produced an image identical to the previous one. */
  cached?: boolean;
  /** Content-addressed tag of the built image. */
  image?: string;
  /** No build ran: nothing the build reads has changed since the image was built. */
  skipped?: boolean;
  /** No build ran: only the start command changed, and the image was given the new one. */
  restamped?: boolean;
}

/** Path to a railpack binary: one on PATH, else a pinned download. */
export async function ensureRailpack(): Promise<string> {
  if (process.env.RLOCAL_RAILPACK) return process.env.RLOCAL_RAILPACK;
  const onPath = spawnSync("railpack", ["--version"], { encoding: "utf8" });
  if (onPath.status === 0) return "railpack";

  const directory = join(homedir(), ".cache", "railway-local", "bin", `v${RAILPACK_VERSION}`);
  const binary = join(directory, "railpack");
  if (existsSync(binary)) return binary;

  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const os = process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl";
  const asset = `railpack-v${RAILPACK_VERSION}-${arch}-${os}.tar.gz`;
  const base = `https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}`;
  const [archive, checksums] = await Promise.all([
    fetch(`${base}/${asset}`).then(response => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`download ${asset}: HTTP ${response.status}`)))),
    fetch(`${base}/checksums.txt`).then(response => (response.ok ? response.text() : Promise.reject(new Error(`download checksums: HTTP ${response.status}`)))),
  ]);
  const expected = checksums.split("\n").find(line => line.endsWith(asset))?.split(/\s+/)[0];
  const actual = createHash("sha256").update(Buffer.from(archive)).digest("hex");
  if (!expected || expected !== actual) throw new Error(`railpack ${asset}: checksum mismatch`);

  mkdirSync(directory, { recursive: true });
  const extract = spawnSync("tar", ["-xzf", "-", "-C", directory], { input: Buffer.from(archive) });
  if (extract.status !== 0) {
    rmSync(directory, { recursive: true, force: true });
    throw new Error(`could not unpack ${asset}`);
  }
  chmodSync(binary, 0o755);
  return binary;
}

// Railpack's frontend merges layers with BuildKit's MergeOp. Docker's default
// builder only has it when the daemon uses the containerd image store (Docker
// Desktop and OrbStack do; a stock Linux daemon does not). Without it, build
// in a `docker-container` builder, which always has it.
let builderArgs: string[] | undefined;
/** Asked of Docker once per process, without holding the event loop (a daemon answers edits while it builds). */
export async function railpackBuilder(): Promise<string[]> {
  if (builderArgs) return builderArgs;
  const driver = (await docker(["info", "--format", "{{.DriverStatus}}"])).stdout;
  if (driver.includes("io.containerd.snapshotter")) return (builderArgs = []);
  const name = "rlocal";
  if ((await docker(["buildx", "inspect", name])).status !== 0) await docker(["buildx", "create", "--name", name, "--driver", "docker-container"]);
  return (builderArgs = ["--builder", name]);
}

// ---- the Railpack frontend, by digest ---------------------------------------------
//
// BuildKit resolves the frontend image by its tag on every build: a round trip to the registry (0.5 to 1.5 s) before
// anything is built. A release tag names one image, so once a build has resolved it, the digest BuildKit printed is kept,
// and the builds that re-apply an edit ask for that digest: the same frontend, found on this machine. A person's
// `rlocal up` still asks by tag, and refreshes what is kept.

const FRONTEND_FILE = "railpack-frontend.json";
const FRONTEND_DIGEST = new RegExp(`docker-image://${RAILPACK_FRONTEND.replace(/[.\\/]/g, "\\$&")}@(sha256:[0-9a-f]{64})`);

/** The digest a build's output says the frontend tag resolved to, if it says. */
export function frontendDigest(output: string): string | undefined {
  return FRONTEND_DIGEST.exec(output)?.[1];
}

/** The frontend reference to build with: by digest when one is known for this version and the caller may use it. */
export function frontendRef(known: { version?: string; digest?: string } | undefined, pinned: boolean): string {
  return pinned && known?.version === RAILPACK_VERSION && /^sha256:[0-9a-f]{64}$/.test(known.digest ?? "") ? `${RAILPACK_FRONTEND}@${known.digest}` : RAILPACK_FRONTEND;
}

function knownFrontend(state: StateDir): { version?: string; digest?: string } | undefined {
  try {
    return JSON.parse(readFileSync(state.path("build", FRONTEND_FILE), "utf8")) as { version?: string; digest?: string };
  } catch {
    return undefined;
  }
}

/** `options.pinFrontend`: this build re-applies an edit, and may use the frontend digest an earlier build resolved. */
export async function buildService(service: LocalService, state: StateDir, railpack: string | undefined, options: { pinFrontend?: boolean; abort?: AbortSignal } = {}): Promise<BuildResult> {
  const build = service.build!;
  const started = performance.now();
  const logFile = state.path("build", `${service.key}.log`);
  mkdirSync(join(logFile, ".."), { recursive: true });
  const log = createWriteStream(logFile);
  const finish = async (ok: boolean, extra: Partial<BuildResult> = {}): Promise<BuildResult> => {
    log.end();
    const pinned = ok ? await pinAsync(build.tag, previousImage(service, state)) : undefined;
    // The image's working directory is read once per image: the same image as before keeps what was read then.
    if (pinned) rememberBuild(service, state, pinned.image, (pinned.existed ? imageFacts(service, state) : undefined) ?? (await readImageFacts(pinned.image).catch(() => undefined)));
    return {
      key: service.key,
      ok: ok && Boolean(pinned),
      ms: performance.now() - started,
      log: logFile,
      ...extra,
      ...(pinned ? { image: pinned.image, cached: pinned.existed } : {}),
    };
  };

  if (build.clone && !existsSync(build.clone.directory)) {
    const { repo, branch, directory } = build.clone;
    mkdirSync(join(directory, ".."), { recursive: true });
    const args = ["clone", "--depth", "1", ...(branch ? ["--branch", branch] : []), `https://github.com/${repo}.git`, directory];
    if ((await run("git", args, { ...process.env, GIT_TERMINAL_PROMPT: "0" }, log)) !== 0) {
      log.write(`\ngithub("${repo}") is not this checkout and could not be cloned. Run rlocal from a checkout of it.\n`);
      return finish(false);
    }
  }
  if (!existsSync(build.context)) {
    log.write(`Build directory does not exist: ${build.context}\n`);
    return finish(false);
  }

  // Railway makes a service's variables available to its build.
  const env = Object.fromEntries(Object.entries(service.env).map(([name, entry]) => [name, entry.value]));

  if (build.builder === "dockerfile") {
    const args = ["buildx", "build", "--load", "--provenance=false", "--progress", "plain", "-t", build.tag, "-f", join(build.context, build.dockerfile ?? "Dockerfile")];
    for (const name of Object.keys(env)) args.push("--build-arg", name);
    args.push(build.context);
    const code = await run("docker", args, { ...process.env, ...env }, log, undefined, undefined, options.abort);
    return finish(code === 0, { provider: "dockerfile" });
  }

  const planFile = state.path("build", `${service.key}.railpack-plan.json`);
  const infoFile = state.path("build", `${service.key}.railpack-info.json`);
  const prepare = ["prepare", build.context, "--plan-out", planFile, "--info-out", infoFile, "--hide-pretty-plan"];
  if (build.buildCommand) prepare.push("--build-cmd", build.buildCommand);
  if (build.startCommand) prepare.push("--start-cmd", build.startCommand);
  for (const [name, value] of Object.entries(env)) prepare.push("--env", `${name}=${value}`);
  if ((await run(railpack ?? "railpack", prepare, process.env, log, undefined, undefined, options.abort)) !== 0) return finish(false);

  let provider: string | undefined;
  try {
    const info = JSON.parse(readFileSync(infoFile, "utf8")) as { detectedProviders?: string[]; resolvedPackages?: Record<string, { resolvedVersion?: string }> };
    // The runtimes Railpack installs, e.g. "bun 1.3, node 22".
    const packages = Object.entries(info.resolvedPackages ?? {}).map(([name, pkg]) => `${name} ${(pkg.resolvedVersion ?? "").split(".").slice(0, 2).join(".")}`.trim());
    provider = packages.join(", ") || info.detectedProviders?.[0];
  } catch {}

  // Variables reach the build as BuildKit secrets, never as image layers. The
  // hash is what makes BuildKit run the steps that read secrets again, so it
  // covers the variables the build reads (buildVariables), not every variable
  // the service has: a new runtime variable must not redo the install.
  const inputs = buildInputs(service);
  const secretsHash = createHash("sha256").update(JSON.stringify(inputs.variables.map(name => [name, env[name] ?? ""]))).digest("hex");
  const frontend = frontendRef(knownFrontend(state), Boolean(options.pinFrontend));
  const builder = await railpackBuilder();
  const argsWith = (syntax: string) => {
    const list = [
      "buildx", "build", ...builder, "--load", "--provenance=false", "--progress", "plain",
      "--build-arg", `BUILDKIT_SYNTAX=${syntax}`,
      "--build-arg", `secrets-hash=${secretsHash}`,
      "--build-arg", `cache-key=${service.build!.tag}`,
      "-f", planFile,
      "-t", build.tag,
    ];
    for (const name of Object.keys(env)) list.push("--secret", `id=${name},env=${name}`);
    list.push(build.context);
    return list;
  };
  let args = argsWith(frontend);
  const seen: string[] = [];
  let resolved: string | undefined;
  const scan = (text: string) => (resolved ??= frontendDigest(text));
  let code = await run("docker", args, { ...process.env, ...env }, log, seen, scan, options.abort);
  // A digest this machine no longer has (its cache was pruned) and cannot fetch says nothing about the code: ask by tag.
  // Not for a build that was stopped: its output ends where the frontend is named, and building it once more, with
  // nothing to stop it, is what kept a superseded production build running beside the edits (found live on 2 CPUs).
  if (code !== 0 && !options.abort?.aborted && frontend !== RAILPACK_FRONTEND && /railpack-frontend/.test(seen.join("").slice(-4000))) {
    log.write("\nThe frontend could not be had by its digest. Building once more, asking for it by tag.\n\n");
    args = argsWith(RAILPACK_FRONTEND);
    code = await run("docker", args, { ...process.env, ...env }, log, seen, scan, options.abort);
  }
  if (resolved && frontend === RAILPACK_FRONTEND) {
    try {
      writeFileSync(state.path("build", FRONTEND_FILE), `${JSON.stringify({ version: RAILPACK_VERSION, digest: resolved })}\n`);
    } catch {}
  }
  // The builder's own process going away (a starved or freshly started machine) says nothing about the code: build once more.
  if (code !== 0 && !options.abort?.aborted && builderWentAway(seen.join(""))) {
    log.write("\nThe builder stopped answering before it built anything (not an error in this service). Building once more.\n\n");
    await new Promise(resolve => setTimeout(resolve, 3000));
    code = await run("docker", args, { ...process.env, ...env }, log, undefined, undefined, options.abort);
  }
  return finish(code === 0, provider ? { provider } : {});
}

/** BuildKit lost its frontend or its daemon connection: an infrastructure failure, never the build's own. */
export function builderWentAway(output: string): boolean {
  return /frontend grpc server closed unexpectedly|rpc error: code = Unavailable|error reading from server: EOF|buildkit.*connection (refused|reset)/i.test(output.slice(-4000));
}

// ---- building only when something the build reads has changed -----------------
//
// A build is a function of the files in its context, the build settings and
// the variables the build reads. Those are fingerprinted when an image is
// built; while the fingerprint holds and the image is still here, the next
// `up` runs that image without building. So a change to a runtime variable, a
// healthcheck or a replica count restarts the service and builds nothing, and
// a change to one service's source builds that service only.
//
// Which variables does a build read? Railway hands a build every variable of
// its service, so "all of them" is always correct and always wasteful. Here a
// variable counts as a build input when the build declares it or plausibly
// reads it:
// - Dockerfile: it is named by an `ARG` (the only way a Dockerfile build
//   sees it).
// - Railpack: its name configures the builder or a package manager
//   (RAILPACK_*, NIXPACKS_*, NODE_*, NPM_*, PIP_*, CI, ...); or it is named in
//   the build command, in package.json's install/build scripts or in
//   railpack.json; or the service has a build step (a build command, or a
//   package.json "build" script) and the name appears anywhere in its source
//   (a bundler inlines such variables: NEXT_PUBLIC_*, VITE_*).
// A service that only interprets its source at run time (no build step) reads
// its variables at run time. RLOCAL_ALWAYS_BUILD=1 builds on every `up`, as
// before.

const BUILDER_VARIABLE = /^(RAILPACK_|NIXPACKS_|NODE_|NPM_|YARN_|PNPM_|BUN_|COREPACK_|PIP_|UV_|POETRY_|PYTHON|BUNDLE_|GEM_|CARGO_|RUST|GO[A-Z]*$|MAVEN_|GRADLE_|JAVA_|COMPOSER_|MIX_|HEX_|DENO_|CI$|GITHUB_TOKEN$)/;
const BUILD_SCRIPTS = ["preinstall", "install", "postinstall", "prepare", "prebuild", "build", "postbuild"];
const names = (text: string, candidates: string[]): string[] => candidates.filter(name => new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[^A-Za-z0-9_]/g, "\\$&")}([^A-Za-z0-9_]|$)`).test(text));

/** The variables of a service that its build reads, by name, sorted. `files` is the build context: path -> text ("" for a file not read). */
export function buildVariables(build: { builder: string; dockerfile?: string; buildCommand?: string }, variables: string[], files: Record<string, string | undefined>): string[] {
  const found = new Set<string>();
  if (build.builder === "dockerfile") {
    const dockerfile = files[build.dockerfile ?? "Dockerfile"] ?? "";
    const declared = new Set([...dockerfile.matchAll(/^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)/gim)].map(match => match[1]!));
    for (const name of variables) if (declared.has(name)) found.add(name);
    return [...found].sort();
  }
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(files["package.json"] ?? "{}") as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {}
  const declared = [build.buildCommand ?? "", ...BUILD_SCRIPTS.map(script => scripts[script] ?? ""), files["railpack.json"] ?? ""].join("\n");
  const hasBuildStep = Boolean(build.buildCommand || scripts.build);
  const source = hasBuildStep ? Object.values(files).join("\n") : "";
  for (const name of variables) if (BUILDER_VARIABLE.test(name)) found.add(name);
  for (const name of names(`${declared}\n${source}`, variables)) found.add(name);
  return [...found].sort();
}

interface BuildInputs {
  fingerprint: string;
  /** The same, over only what forces a build in dev mode (src/plan.ts `forcesBuild`): manifests, lockfiles, the builder's own inputs. */
  devFingerprint: string;
  /** Names of the variables the build reads. Never a value. */
  variables: string[];
}

interface BuildRecord extends BuildInputs {
  image: string;
  /** The start command a Railpack image was built with (it is part of the image, not of the build). */
  start?: string;
  /** For whoever follows the project: what this service is made from. */
  service: string;
  context: string;
  /** The image's working directory and its entries, read once when it was built: what dev mode mounts over and keeps. */
  app?: ImageFacts;
}

const recordFile = (state: StateDir, key: string): string => state.path("build", `${key}.inputs.json`);
const computed = new Map<string, BuildInputs>();

/**
 * Which paths a `.dockerignore` keeps out of the build context, so out of the image: a change to one of them is not a
 * change to the build (Docker leaves them out for a Dockerfile; Railpack reads the same file into its plan's
 * `exclude`). Deliberately narrower than Docker's own matcher, and never wider: a path is left out only when a pattern
 * names it or a directory above it, anchored at the context's root, with `*`, `?` and `**` as Docker reads them. A file
 * with any `!` exception is not interpreted at all (nothing is left out): rebuilding when it was not needed costs
 * seconds; not rebuilding when it was needed runs the wrong code. The Dockerfile and `.dockerignore` themselves are
 * always part of a build. Pure.
 */
export function contextExcludes(dockerignore: string | undefined, always: string[] = []): (path: string) => boolean {
  const lines = (dockerignore ?? "").split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (lines.length === 0 || lines.some(line => line.startsWith("!"))) return () => false;
  const patterns = lines.map(line => {
    const cleaned = line.replace(/^\.?\/+/, "").replace(/\/+$/, "");
    const source = cleaned
      .split("/")
      .map(part => (part === "**" ? "\u0000" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")))
      .join("/")
      .replaceAll("\u0000/", "(?:.*/)?")
      .replaceAll("/\u0000", "(?:/.*)?")
      .replaceAll("\u0000", ".*");
    return new RegExp(`^${source}(?:/|$)`);
  });
  const kept = new Set([".dockerignore", ...always]);
  return path => !kept.has(path) && patterns.some(pattern => pattern.test(path));
}

/** Fingerprints what the build of a service reads, as it is on disk now. Computed once per process and service. */
function buildInputs(service: LocalService): BuildInputs {
  const build = service.build!;
  const known = computed.get(service.key);
  if (known) return known;
  // The whole context, .gitignore or not: an ignored file can still be copied into an image.
  const ignored = createIgnore(build.context, { gitignore: false });
  const all = manifestOf(build.context, ignored);
  // What `.dockerignore` keeps out of the context cannot reach the image (a Dockerfile's own ignore file wins over the shared one).
  const dockerfile = build.dockerfile ?? "Dockerfile";
  const read = (name: string): string | undefined => {
    try {
      return readFileSync(join(build.context, name), "utf8");
    } catch {
      return undefined;
    }
  };
  const left = contextExcludes(build.builder === "dockerfile" ? (read(`${dockerfile}.dockerignore`) ?? read(".dockerignore")) : read(".dockerignore"), [dockerfile, `${dockerfile}.dockerignore`]);
  const manifest = Object.fromEntries(Object.entries(all).filter(([path]) => !left(path)));
  const files: Record<string, string | undefined> = {};
  for (const path of Object.keys(manifest)) {
    // Text a build could read a variable's name from; large and binary files are not searched.
    try {
      if (statSync(join(build.context, path)).size <= 512 * 1024) files[path] = readFileSync(join(build.context, path), "utf8");
    } catch {}
  }
  const variables = buildVariables(build, Object.keys(service.env), files);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([RAILPACK_VERSION, build.builder, build.dockerfile ?? "", build.buildCommand ?? "", build.tag, manifestDigest(manifest), variables.map(name => [name, service.env[name]?.value ?? ""])]))
    .digest("hex");
  const forced = Object.fromEntries(Object.entries(manifest).filter(([path]) => forcesBuild(path)));
  const devFingerprint = createHash("sha256")
    .update(JSON.stringify([RAILPACK_VERSION, build.builder, build.dockerfile ?? "", build.buildCommand ?? "", build.tag, manifestDigest(forced), variables.map(name => [name, service.env[name]?.value ?? ""])]))
    .digest("hex");
  const inputs = { fingerprint, devFingerprint, variables };
  computed.set(service.key, inputs);
  return inputs;
}

/** The image the last build of this service recorded, if any. */
function previousImage(service: LocalService, state: StateDir): string | undefined {
  try {
    return (JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord).image;
  } catch {
    return undefined;
  }
}

/** What the last build of this service recorded of its image's working directory (dev mode mounts the source over it). */
export function imageFacts(service: LocalService, state: StateDir): ImageFacts | undefined {
  try {
    return (JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord).app;
  } catch {
    return undefined;
  }
}

/** The image the last build of this service made, as its record names it (the pinned tag). Reads one small file; hashes nothing. */
export function recordedImage(service: LocalService, state: StateDir): string | undefined {
  try {
    return (JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord).image || undefined;
  } catch {
    return undefined;
  }
}

/** The image the last build of this service made, and whether it is of the tree as it is now (every file the build reads). */
export function builtImage(service: LocalService, state: StateDir): { image: string; current: boolean; devCurrent: boolean } | undefined {
  try {
    const record = JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord;
    computed.delete(service.key);
    if (!record.image) return undefined;
    const inputs = buildInputs(service);
    // `devCurrent`: nothing that FORCES a build has changed since (a manifest, a lockfile, the builder's inputs): what a
    // service whose source is mounted over its image goes by (`reuseBuild` with `dev`).
    return { image: record.image, current: record.fingerprint === inputs.fingerprint, devCurrent: record.devFingerprint ? record.devFingerprint === inputs.devFingerprint : record.fingerprint === inputs.fingerprint };
  } catch {
    return undefined;
  }
}

/**
 * Whether the image a check probed for a service is of the code in the workspace: the row a check adds for it. Pure.
 *
 * A service built here passes only when its build record says the image was built from the tree as it is (the
 * record's fingerprint is the tree's) and that image is the one probed; with no record, or no word on which image
 * was probed, it cannot be told, and that fails. A service whose code is in the workspace of a sandbox and which
 * runs another image (the one its environment deployed, or one the slice names) fails: nothing of this workspace was checked for it (found
 * live: a commit that could not build passed a check on the environment's image). Undefined: no row (a store, a
 * service that is an image by its definition, or, outside a sandbox, a service the slice leaves on its deployed image).
 */
export function imageOfTree(service: { name: string; builds: boolean; codeHere: boolean; inSandbox: boolean; /** Why it does not build: the slice names an image for it (`--image`). Otherwise its environment's deployed image. */ named?: boolean; /** Its source is mounted over the image (a dev server, a restart on edit): the image stands until something that forces a build changes, and `devCurrent` is what says so. */ dev?: boolean; record?: { image: string; current: boolean; devCurrent?: boolean } | undefined; probed?: string | undefined }): { ok: boolean; detail: string; target: string } | undefined {
  if (!service.builds) {
    if (!service.codeHere || !service.inSandbox) return undefined;
    return { ok: false, target: service.probed ?? "its image", detail: `${service.name} runs ${service.probed ?? "an image"}, which ${service.named ? "the slice names for it (--image)" : "its environment deployed"}: it is not built from the code in this workspace, so nothing in this workspace was checked for ${service.name}` };
  }
  if (!service.record) return { ok: false, target: service.probed ?? "its image", detail: `it cannot be told whether ${service.probed ?? "the image that was probed"} is built from the code in this workspace: there is no build record for ${service.name}` };
  if (!service.probed) return { ok: false, target: service.record.image, detail: `it cannot be told which image of ${service.name} was probed, so not whether it is built from the code in this workspace` };
  if (service.dev && service.record.image === service.probed && (service.record.devCurrent ?? service.record.current)) return { ok: true, target: service.probed, detail: "the image its dev server runs on, with the workspace's source mounted over it: nothing that forces a build has changed since it was built" };
  if (!service.record.current) return { ok: false, target: service.probed, detail: `${service.probed} was not built from the code in this workspace as it is now: the files its build reads have changed since (${service.record.image} is the last build)` };
  if (service.record.image !== service.probed) return { ok: false, target: service.probed, detail: `${service.probed} was probed, and the image built from the code in this workspace is ${service.record.image}` };
  return { ok: true, target: service.probed, detail: "built from the code in this workspace as it is (the build record's fingerprint is the tree's)" };
}

/** Reads an image's working directory and its entries (one short container, no network): undefined when it cannot be read. */
export async function readImageFacts(image: string, run: (args: string[]) => Promise<{ status: number; stdout: string }> = docker): Promise<ImageFacts | undefined> {
  const inspected = await run(["image", "inspect", image, "--format", "{{.Config.WorkingDir}}"]);
  const dir = inspected.status === 0 ? inspected.stdout.trim() : "";
  if (!dir || dir === "/") return undefined;
  const listed = await run(["run", "--rm", "--network", "none", "--entrypoint", "/bin/sh", image, "-c", "ls -A1p"]);
  return listed.status === 0 ? { dir, entries: listed.stdout.split("\n").map(line => line.trim()).filter(Boolean) } : undefined;
}

/** The facts of the image the record names, read now and kept when the record has none (an image built before they were read). */
export async function ensureImageFacts(service: LocalService, state: StateDir, image: string): Promise<ImageFacts | undefined> {
  const known = imageFacts(service, state);
  if (known) return known;
  const read = await readImageFacts(image).catch(() => undefined);
  if (!read) return undefined;
  try {
    const record = JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord;
    if (record.image === image) writeFileSync(recordFile(state, service.key), `${JSON.stringify({ ...record, app: read }, null, 2)}\n`);
  } catch {}
  return read;
}

function rememberBuild(service: LocalService, state: StateDir, image: string, app?: ImageFacts): void {
  try {
    const build = service.build!;
    const record: BuildRecord = { ...buildInputs(service), image, ...(build.startCommand ? { start: build.startCommand } : {}), service: service.name, context: build.context, ...(app ? { app } : {}) };
    writeFileSync(recordFile(state, service.key), `${JSON.stringify(record, null, 2)}\n`);
  } catch {}
}

/**
 * The image this service already has, when nothing its build reads has
 * changed since that image was built; undefined when a build is due. Writes
 * nothing to the build log: an untouched log is the proof that no build ran.
 */
export async function reuseBuild(service: LocalService, state: StateDir, options: { dev?: boolean } = {}): Promise<BuildResult | undefined> {
  const build = service.build!;
  // One process can apply many times (up --watch): look at the files again.
  computed.delete(service.key);
  if (process.env.RLOCAL_ALWAYS_BUILD === "1" || !existsSync(build.context)) return undefined;
  const started = performance.now();
  let record: BuildRecord;
  try {
    record = JSON.parse(readFileSync(recordFile(state, service.key), "utf8")) as BuildRecord;
  } catch {
    return undefined;
  }
  let inputs: BuildInputs;
  try {
    inputs = buildInputs(service);
  } catch {
    return undefined;
  }
  // In dev mode the source is mounted over the image's: the image stands until something that FORCES a build changes
  // (a manifest, a lockfile, the builder's own inputs), whatever else of the source did.
  const same = options.dev && record.devFingerprint ? record.devFingerprint === inputs.devFingerprint : record.fingerprint === inputs.fingerprint;
  if (!same || !record.image) return undefined;
  if ((await docker(["image", "inspect", record.image, "--format", "{{.Id}}"])).status !== 0) return undefined;
  const done = (image: string, extra: Partial<BuildResult> = {}): BuildResult => ({ key: service.key, ok: true, ms: performance.now() - started, log: state.path("build", `${service.key}.log`), cached: true, skipped: true, image, ...extra });
  if (build.builder !== "railpack" || (record.start ?? "") === (build.startCommand ?? "")) return done(record.image);
  // Railpack keeps the start command in the image's own configuration. A new
  // one is a new configuration on the same layers: no build, a new tag.
  if (!build.startCommand) return undefined;
  const stamped = spawnSync("docker", ["buildx", "build", "--load", "--provenance=false", "-t", build.tag, "-"], { input: `FROM ${record.image}\nCMD [${JSON.stringify(build.startCommand)}]\n`, encoding: "utf8" });
  const pinned = stamped.status === 0 ? await pin(build.tag) : undefined;
  if (!pinned) return undefined;
  rememberBuild(service, state, pinned.image, record.app);
  return done(pinned.image, { cached: false, restamped: true });
}

// Every build produces a new image ID, even when all layers come from cache
// (the image config carries a build timestamp), and Compose recreates a
// container whenever its image ID changes. So the image is tagged by what is
// in it. Unchanged source resolves to the tag, and the image, that is already
// running, and `up` leaves that container alone.
// Awaited, not synchronous: it runs at the end of every build, in the daemon, while edits are being answered.
async function pin(tag: string, previous?: string): Promise<{ image: string; existed: boolean } | undefined> {
  const inspect = await docker(["image", "inspect", tag, "--format", PIN_FORMAT]);
  if (inspect.status !== 0) return undefined;
  const pinned = pinnedTag(tag, inspect.stdout);
  // Tagging is idempotent, so the tag is simply made; "identical to the previous one" is read from what the last build recorded.
  if ((await docker(["tag", tag, pinned])).status !== 0) return undefined;
  return { image: pinned, existed: previous === pinned };
}

/** `pin` for a build inside a process that serves requests meanwhile (the daemon): the same two commands, not blocking it. */
async function pinAsync(tag: string, previous?: string): Promise<{ image: string; existed: boolean } | undefined> {
  const inspect = await docker(["image", "inspect", tag, "--format", PIN_FORMAT]);
  if (inspect.status !== 0) return undefined;
  const pinned = pinnedTag(tag, inspect.stdout);
  if ((await docker(["tag", tag, pinned])).status !== 0) return undefined;
  return { image: pinned, existed: previous === pinned };
}

const PIN_FORMAT = "{{json .RootFS.Layers}}\n{{json .Config}}";

function pinnedTag(tag: string, inspected: string): string {
  const [layers, rawConfig] = inspected.split("\n");
  const config = JSON.parse(rawConfig ?? "{}") as { Env?: string[]; Entrypoint?: unknown; Cmd?: unknown; WorkingDir?: string; User?: string };
  // RAILPACK_BUILT_AT is the build time; everything else describes the image.
  const env = (config.Env ?? []).filter(entry => !entry.startsWith("RAILPACK_BUILT_AT="));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([layers, env, config.Entrypoint, config.Cmd, config.WorkingDir, config.User]))
    .digest("hex")
    .slice(0, 12);
  return `${tag.replace(/:[^:/]+$/, "")}:${fingerprint}`;
}

/** `pruneImages`, not blocking this process (an `rmi` of a large image takes seconds on a slow disk). */
export async function pruneImagesAsync(repository: string, keep: string | string[]): Promise<void> {
  const kept = new Set(Array.isArray(keep) ? keep : [keep]);
  const listed = await docker(["images", repository, "--format", "{{.Repository}}:{{.Tag}}"]);
  for (const tag of listed.stdout.split("\n")) {
    if (tag && !kept.has(tag) && !tag.endsWith(":latest") && !tag.endsWith(":<none>")) await docker(["rmi", tag]);
  }
}

/** Drops this service's image tags from earlier builds. */
export function pruneImages(repository: string, keep: string): void {
  const listed = spawnSync("docker", ["images", repository, "--format", "{{.Repository}}:{{.Tag}}"], { encoding: "utf8" });
  for (const tag of (listed.stdout ?? "").split("\n")) {
    if (tag && tag !== keep && !tag.endsWith(":latest") && !tag.endsWith(":<none>")) spawnSync("docker", ["rmi", tag], { stdio: "ignore" });
  }
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, log: NodeJS.WritableStream, seen?: string[], scan?: (text: string) => void, abort?: AbortSignal): Promise<number> {
  return new Promise(resolve => {
    if (abort?.aborted) return resolve(130);
    // Variable values stay out of the build log.
    const shown = args.map((arg, index) => (args[index - 1] === "--env" ? `${arg.split("=")[0]}=…` : /\s/.test(arg) ? JSON.stringify(arg) : arg));
    log.write(`$ ${command} ${shown.join(" ")}\n`);
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    // A build for a generation that is no longer the latest is stopped: an image build changes nothing that runs.
    const stop = () => child.kill("SIGTERM");
    abort?.addEventListener("abort", stop, { once: true });
    child.on("close", () => abort?.removeEventListener("abort", stop));
    child.stdout.on("data", chunk => log.write(chunk));
    child.stderr.on("data", chunk => {
      log.write(chunk);
      scan?.(String(chunk));
      // Kept short: only the end of what the builder said is ever looked at.
      if (seen) {
        seen.push(String(chunk));
        if (seen.length > 60) seen.splice(0, seen.length - 60);
      }
    });
    child.on("error", error => {
      log.write(`${error.message}\n`);
      resolve(127);
    });
    child.on("close", code => resolve(code ?? 1));
  });
}

export function tail(file: string, lines: number): string {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

// ---- will a build fit in this machine ------------------------------------------------------
//
// A Railpack build of a web app beside running services has run a 1 vCPU / 2.2 GB sandbox out of memory (probe S3:
// the machine stopped answering); the same build with nothing else running finished (S6). Nothing is refused: the
// apply says so before it builds, and a daemon reports the machine's memory while a build is in hand.

/** What the machine says of itself, read from /proc (no child process). */
export interface MachineFacts {
  memoryMb: number;
  availableMb: number;
  swapMb: number;
  swapFreeMb: number;
  cpus: number;
  /** The three load averages. */
  load: string;
  /** Processes the kernel has killed for want of memory since boot (/proc/vmstat `oom_kill`), where it is counted. */
  oomKills?: number;
  /** Where there is no /proc: whose size this is ("Docker's VM, by docker info" or "this machine"). What is free there and its load are not read. */
  of?: string;
}

/**
 * The size of the machine the containers run on, where this process has no /proc to read it from (macOS, Windows).
 * Docker's own word first (`docker info`: NCPU and MemTotal): with Docker Desktop the builds and the services run
 * in a VM that has what its settings give it, not what the laptop has, and that is what a build competes for. A
 * Docker that does not answer: this machine's own count. Asked once a minute at most (one child process).
 */
export function machineElsewhere(run: () => string = () => spawnSync("docker", ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], { encoding: "utf8", timeout: 5000 }).stdout ?? "", host: () => { cpus: number; bytes: number } = () => ({ cpus: hostCpus().length, bytes: totalmem() })): MachineFacts | undefined {
  let said = "";
  try {
    said = run();
  } catch {}
  const [cpus, bytes] = said.trim().split(/\s+/).map(Number);
  const sized = (count: number, memory: number, of: string): MachineFacts => ({ memoryMb: Math.round(memory / 1024 / 1024), availableMb: 0, swapMb: 0, swapFreeMb: 0, cpus: count, load: "", of });
  if (cpus && bytes && cpus > 0 && bytes > 0) return sized(cpus, bytes, "Docker's VM, by docker info");
  const own = host();
  return own.cpus > 0 && own.bytes > 0 ? sized(own.cpus, own.bytes, "this machine (Docker did not say what it has)") : undefined;
}

let elsewhere: { at: number; facts: MachineFacts | undefined } | undefined;

/**
 * The size is the machine's own word, read now; nothing is passed in. From /proc where there is one (Linux: the
 * daemon and Docker are the same machine). Where there is none, `elsewhere` says (by default, and only when
 * `read` is the real one: `machineElsewhere`); with neither, undefined.
 */
export function machineFacts(read?: (path: string) => string, other?: () => MachineFacts | undefined): MachineFacts | undefined {
  const fallback = (): MachineFacts | undefined => {
    if (other) return other();
    if (read) return undefined;
    if (!elsewhere || Date.now() - elsewhere.at > 60_000) elsewhere = { at: Date.now(), facts: machineElsewhere() };
    return elsewhere.facts;
  };
  const file = read ?? ((path: string) => readFileSync(path, "utf8"));
  return machineFromProc(file) ?? fallback();
}

function machineFromProc(read: (path: string) => string): MachineFacts | undefined {
  try {
    const meminfo = read("/proc/meminfo");
    const mb = (name: string): number => Math.round(Number(new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(meminfo)?.[1] ?? 0) / 1024);
    if (!mb("MemTotal")) return undefined;
    let load = "";
    let cpus = 0;
    let oomKills: number | undefined;
    try {
      load = read("/proc/loadavg").split(" ").slice(0, 3).join(" ");
    } catch {}
    try {
      cpus = (read("/proc/stat").match(/^cpu\d+ /gm) ?? []).length;
    } catch {}
    try {
      const kills = /^oom_kill (\d+)$/m.exec(read("/proc/vmstat"))?.[1];
      if (kills !== undefined) oomKills = Number(kills);
    } catch {}
    return { memoryMb: mb("MemTotal"), availableMb: mb("MemAvailable"), swapMb: mb("SwapTotal"), swapFreeMb: mb("SwapFree"), cpus, load, ...(oomKills !== undefined ? { oomKills } : {}) };
  } catch {
    return undefined;
  }
}

/** The facts in one line, for a status that waits on a build: "memory 90 MB available of 2,200 MB; no swap; load 11.2 8.9 6.1; ...". Pure. */
export function machineLine(facts: MachineFacts): string {
  const n = (value: number) => value.toLocaleString("en-US");
  if (facts.of) return `${n(facts.memoryMb)} MB and ${facts.cpus} CPU${facts.cpus === 1 ? "" : "s"} (${facts.of}); what is free there is not read`;
  return [
    `memory ${n(facts.availableMb)} MB available of ${n(facts.memoryMb)} MB`,
    facts.swapMb ? `swap ${n(facts.swapFreeMb)} MB free of ${n(facts.swapMb)} MB` : "no swap",
    facts.load ? `load ${facts.load}${facts.cpus ? ` on ${facts.cpus} CPU${facts.cpus === 1 ? "" : "s"}` : ""}` : undefined,
    facts.oomKills === undefined ? undefined : facts.oomKills ? `${facts.oomKills} process${facts.oomKills === 1 ? "" : "es"} killed for want of memory since boot` : "no out-of-memory kill since boot",
  ].filter(Boolean).join("; ");
}

/**
 * The pace of this machine now: a fixed small computation (ten million steps of a shift-and-xor, about 20 ms on an
 * unloaded core), timed. `ms` is the wall time; `cpuMs` is the CPU time the machine itself counts for it. Why
 * (decision host-pace): a sandbox whose host pages its memory does a fraction of the work per second and counts the
 * time as its own, so neither steal nor load says it; two timed steps are like for like only when their pace is.
 */
export function paceMs(steps = 10_000_000): { ms: number; cpuMs: number } {
  const cpu = process.cpuUsage();
  const began = process.hrtime.bigint();
  let x = 0x9e3779b9 | 0;
  for (let i = 0; i < steps; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  const used = process.cpuUsage(cpu);
  const ms = Math.round(Number(process.hrtime.bigint() - began) / 1e5) / 10;
  // The loop's result decides nothing but is read, so the loop is not removed.
  return { ms: x === 0 ? 0 : ms, cpuMs: Math.round((used.user + used.system) / 100) / 10 };
}

/**
 * Under this much memory a build beside running services is warned about, and a machine is too small to be an agent's
 * home. By what the sizes REPORT, not their nominal figure: a small sandbox (2 GB) reads 2,259 MB of MemTotal and a
 * medium (4 GB) reads 4,051 MB, so a floor of 4,096 called every medium too small; a resumed medium read 3,539 MB, 39 MB
 * above a floor of 3,500. The floor is 3,000: between what a small and a medium have been seen to report.
 */
export const SMALL_MACHINE_MB = 3000;

/** The platform's own record of a sandbox's size, written beside the workspace when the sandbox was made (`/work/.rlocal/size.json`). */
export interface SizeRecord {
  cpu?: number;
  memoryMb?: number;
}

/** That record for the workspace at `root`, or undefined when there is none (not a sandbox, or one made before it was written). */
export function sizeRecord(root: string, read: (path: string) => string = path => readFileSync(path, "utf8")): SizeRecord | undefined {
  try {
    const record = JSON.parse(read(join(dirname(root), ".rlocal", "size.json"))) as { kind?: unknown; cpu?: unknown; memoryMb?: unknown };
    if (record.kind !== "rlocal.size") return undefined;
    return { ...(typeof record.cpu === "number" ? { cpu: record.cpu } : {}), ...(typeof record.memoryMb === "number" ? { memoryMb: record.memoryMb } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * A sandbox's size by name, told by MEMORY: a small and a medium both have 2 vCPUs (decision
 * smallest-sandbox-is-two-vcpu), so the vCPUs do not tell them apart. From the memory in the sandbox's own record when
 * there is one, else from the memory it reports now (small 2,259 MB, medium 3,539 to 4,051 MB; large is 8 GB). The
 * memory a size reports moves (a resumed medium read 3,539 MB), the record does not. A sandbox whose record says
 * 1 vCPU was made when small was that: it is a small.
 */
export const sandboxSizeOf = (memoryMb: number, size?: SizeRecord): "small" | "medium" | "large" => {
  if (size?.cpu !== undefined && size.cpu <= 1) return "small";
  const mb = size?.memoryMb ?? memoryMb;
  return mb < SMALL_MACHINE_MB ? "small" : mb < 6000 ? "medium" : "large";
};

/** "this small sandbox" in a sandbox (the size by name, so the advice never names the size it has); "this machine" elsewhere. */
const sized = (where: string, memoryMb: number, size?: SizeRecord): string => (where === "sandbox" ? `this ${sandboxSizeOf(memoryMb, size)} sandbox` : `this ${where}`);
/** What is large enough, in the words of where this is. */
const enough = (where: string): string => (where === "sandbox" ? "a medium sandbox (2 vCPU / 4 GB) or larger" : "about 4 GB of memory or more");

/**
 * The warning said BEFORE a build that may not fit: the machine reports under 3,000 MB (a small sandbox) and two or more services are already
 * running. Never a refusal. Undefined when there is nothing to say. Pure.
 */
export function buildFitWarning(memoryMb: number | undefined, running: number, where = process.env.RAILWAY_SANDBOX_ID ? "sandbox" : "machine", host = false, size?: SizeRecord): string | undefined {
  if (!memoryMb || memoryMb >= SMALL_MACHINE_MB) return undefined;
  // With an agent's host in the machine the floor is higher: its server and the agent are there before any service is.
  if (host) return `${sized(where, memoryMb, size)} has ${memoryMb.toLocaleString("en-US")} MB and carries an agent's host and ${running} service${running === 1 ? "" : "s"}; a home of 2,259 MB with a host, an agent and five services ran out of memory with no build at all (everything in it was killed); a build here may do the same; ${enough(where)} avoids it`;
  if (running < 2) return undefined;
  return `${sized(where, memoryMb, size)} has ${memoryMb.toLocaleString("en-US")} MB and ${running} services running; a build here has run the machine out of memory before; ${enough(where)}, or stopping services first, avoids it`;
}

/**
 * What a machine that is an agent's home (a host's server is registered) says of its size, build or no build: under
 * 3,000 MB reported (a small sandbox; a medium reports 3,539 to 4,051) is under the floor. From one run (door A, 1 vCPU / 2,259 MB: the host's server, an agent, api x2, db, cache,
 * storage, router): memory pressure avg300 84 %, load 52, then every process killed. Never a refusal. Pure.
 */
export function homeFitWarning(memoryMb: number | undefined, where = process.env.RAILWAY_SANDBOX_ID ? "sandbox" : "machine", size?: SizeRecord): string | undefined {
  if (!memoryMb || memoryMb >= SMALL_MACHINE_MB) return undefined;
  return `${sized(where, memoryMb, size)} has ${memoryMb.toLocaleString("en-US")} MB and an agent lives in it; a home of 2,259 MB carrying a host's server, an agent and a project's services ran out of memory and had every process in it killed; a home needs ${enough(where)}`;
}
