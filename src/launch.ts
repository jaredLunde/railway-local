// Project discovery by `launch` (github.com/beyondoss/launch, MIT): the public sibling of express-agent's magicpack.
// Given a directory it says, per service: language, framework, package manager, and the install, build, start and
// dev commands its rules find. This module finds the pinned binary, runs it, and reads its JSON. Nothing here guesses:
// where launch gives no dev command, `dev` is undefined and the caller decides (src/dev-command.ts has rlocal's own
// watch forms). The daemon runs it on each service's root when it plans how an edit goes live (src/dev-mode.ts).
//
//   launch <dir> --format json      one line of JSON on stdout: { services: [{ name, dir, runtimes: [...], ... }] }
//
// Two things the binary does that a caller must know (v0.3.2, run):
//   - a path that does not exist, or holds nothing it knows, prints {"services":[]} and exits 0: `discover` checks the
//     directory itself, and an empty list means "nothing found", never "failed";
//   - it has no --version: the version is the directory the binary was unpacked into.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LAUNCH_VERSION = "0.3.2";
const BASE = `https://github.com/beyondoss/launch/releases/download/v${LAUNCH_VERSION}`;

/**
 * The release's archives and their sha256, computed from the v0.3.2 assets as downloaded (the release publishes no
 * checksum file, so these are the pin). The Linux builds link glibc dynamically: x86_64 needs glibc 2.34 or newer,
 * aarch64 2.18. They do not run on musl (Alpine).
 */
export const LAUNCH_ASSETS: Record<string, { asset: string; sha256: string }> = {
  "darwin-arm64": { asset: "launch-aarch64-apple-darwin.tar.gz", sha256: "845dbbacbd90b06061ca998c50c32c6c5f2dc94460dd86ccd2dd56ae9fb7bce4" },
  "linux-arm64": { asset: "launch-aarch64-unknown-linux-gnu.tar.gz", sha256: "e53b137d682fd299e3947cb2a97de5102bc23e5ee704187100d439db0e05493e" },
  "linux-x64": { asset: "launch-x86_64-unknown-linux-gnu.tar.gz", sha256: "73e598ff98c81b8aa1133816c6ffa0c661bf8dbb12a0cd35877f949849b80ebb" },
};

/** Where the binary for a machine is kept: one directory per version and machine, so a cache copied to another machine is not run there. */
export function launchCachePath(target = `${process.platform}-${process.arch}`, home = homedir()): string {
  return join(home, ".cache", "railway-local", "bin", `launch-v${LAUNCH_VERSION}`, target, "launch");
}

/** The binary to run, if there is one: `RLOCAL_LAUNCH`, else the cached download. Never looked for on PATH (`launch` is anybody's name). */
export function findLaunch(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  const given = env.RLOCAL_LAUNCH?.trim();
  if (given) return existsSync(given) ? given : undefined;
  const cached = launchCachePath(undefined, home);
  return existsSync(cached) ? cached : undefined;
}

/**
 * Download the pinned archive for `target` into the cache, verified, and return the binary's path. `target` may be
 * another machine's ("linux-x64" from a Mac, to send into a sandbox). Throws when the machine has no build, the
 * download fails, or the bytes are not the pinned ones.
 */
export async function ensureLaunch(target = `${process.platform}-${process.arch}`, options: { home?: string; fetch?: typeof fetch } = {}): Promise<string> {
  const binary = launchCachePath(target, options.home);
  if (existsSync(binary)) return binary;
  const pinned = LAUNCH_ASSETS[target];
  if (!pinned) throw new Error(`launch v${LAUNCH_VERSION} has no build for ${target}`);
  const response = await (options.fetch ?? fetch)(`${BASE}/${pinned.asset}`);
  if (!response.ok) throw new Error(`download ${pinned.asset}: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== pinned.sha256) throw new Error(`launch ${pinned.asset}: checksum mismatch (got ${actual})`);
  const directory = join(binary, "..");
  const unpack = `${directory}.tmp-${process.pid}`;
  mkdirSync(unpack, { recursive: true });
  const extract = spawnSync("tar", ["-xzf", "-", "-C", unpack], { input: archive });
  if (extract.status !== 0 || !existsSync(join(unpack, "launch"))) {
    rmSync(unpack, { recursive: true, force: true });
    throw new Error(`could not unpack ${pinned.asset}`);
  }
  chmodSync(join(unpack, "launch"), 0o755);
  rmSync(directory, { recursive: true, force: true });
  renameSync(unpack, directory);
  return binary;
}

/** One language runtime of a service, as launch prints it (a Rails + React service has two). */
export interface LaunchRuntime {
  language: string;
  name: string;
  version?: string;
  package_manager?: { name: string; version?: string };
  framework?: string;
  output_dir?: string;
  install?: string;
  build?: string;
  start?: string;
  dev?: string;
}

export interface LaunchService {
  name: string;
  /** Relative to the directory discovered; "." is that directory itself. */
  dir: string;
  runtimes: LaunchRuntime[];
  /** The first runtime's language; the rest are each the first runtime that has one (launch's own `Service` accessors). */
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

export interface LaunchDiscovery {
  services: LaunchService[];
  warnings: string[];
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** launch's stdout, read. Throws on anything that is not its shape; unknown fields are ignored (a newer launch adds some). */
export function parseLaunch(stdout: string): LaunchDiscovery {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("launch: output is not JSON");
  }
  if (!Array.isArray(record(parsed).services)) throw new Error("launch: output has no services list");
  const services = list(record(parsed).services).map((raw): LaunchService => {
    const service = record(raw);
    const runtimes = list(service.runtimes).map((each): LaunchRuntime => {
      const runtime = record(each);
      const manager = record(runtime.package_manager);
      const out: LaunchRuntime = { language: text(runtime.language) ?? "", name: text(runtime.name) ?? "" };
      for (const key of ["version", "framework", "output_dir", "install", "build", "start", "dev"] as const) {
        const value = text(runtime[key]);
        if (value) out[key] = value;
      }
      if (text(manager.name)) out.package_manager = { name: text(manager.name)!, ...(text(manager.version) ? { version: text(manager.version)! } : {}) };
      return out;
    });
    const first = <T>(pick: (runtime: LaunchRuntime) => T | undefined): T | undefined => {
      for (const runtime of runtimes) {
        const value = pick(runtime);
        if (value !== undefined) return value;
      }
      return undefined;
    };
    const health = record(service.healthcheck);
    const out: LaunchService = {
      name: text(service.name) ?? "",
      dir: text(service.dir) ?? ".",
      runtimes,
      env: list(service.env).map(each => text(record(each).key)).filter((key): key is string => key !== undefined),
      detectedBy: list(service.detected_by).filter((each): each is string => typeof each === "string"),
    };
    const found = {
      language: text(runtimes[0]?.language),
      framework: first(runtime => runtime.framework),
      packageManager: first(runtime => runtime.package_manager?.name),
      install: first(runtime => runtime.install),
      build: first(runtime => runtime.build),
      start: first(runtime => runtime.start),
      dev: first(runtime => runtime.dev),
      dockerfile: text(service.dockerfile),
      image: text(service.image),
      healthcheck: text(health.path) ? { path: text(health.path)! } : text(health.command) ? { command: text(health.command)! } : undefined,
    };
    for (const [key, value] of Object.entries(found)) if (value !== undefined) (out as unknown as Record<string, unknown>)[key] = value;
    return out;
  });
  return { services, warnings: list(record(parsed).warnings).filter((each): each is string => typeof each === "string") };
}

export type LaunchResult = { ok: true; discovery: LaunchDiscovery; ms: number } | { ok: false; reason: "no-binary" | "not-a-directory" | "failed"; detail: string };

/**
 * Run launch on a directory. Never throws: a missing binary, a missing directory, a crash, a timeout or output that
 * is not launch's all come back as `ok: false` with the reason, so the caller can say why it is not guessing.
 */
export function discover(dir: string, options: { binary?: string; timeoutMs?: number } = {}): LaunchResult {
  const binary = options.binary ?? findLaunch();
  if (!binary) return { ok: false, reason: "no-binary", detail: `launch v${LAUNCH_VERSION} is not installed (${launchCachePath()})` };
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, reason: "not-a-directory", detail: dir };
  const began = performance.now();
  const ran = spawnSync(binary, [dir, "--format", "json"], { encoding: "utf8", timeout: options.timeoutMs ?? 10_000, maxBuffer: 32 * 1024 * 1024 });
  if (ran.error || ran.status !== 0) return { ok: false, reason: "failed", detail: (ran.error?.message ?? ran.stderr ?? "").trim().split("\n")[0] || `exit ${ran.status}` };
  try {
    return { ok: true, discovery: parseLaunch(ran.stdout), ms: Math.round(performance.now() - began) };
  } catch (error) {
    return { ok: false, reason: "failed", detail: (error as Error).message };
  }
}

/** The service launch found at `dir` of the directory it was run on ("." when it was run on the service's own root). */
export function serviceAt(discovery: LaunchDiscovery, dir = "."): LaunchService | undefined {
  const wanted = dir.replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  return discovery.services.find(service => service.dir === wanted);
}
