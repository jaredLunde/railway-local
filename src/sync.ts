import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

// The pure half of "the running environment follows the working tree"
// (src/watch.ts is the half that runs). Three questions, answered the same
// way on a laptop and for a sandbox:
//
// 1. Which files count? Never rlocal's own state, dependencies, build output,
//    editor droppings or anything the project's .gitignore leaves out; and,
//    for what is sent to a sandbox, never a file that looks like it holds
//    secrets.
// 2. What changed? A manifest (path -> mode and content hash) is compared
//    with the last one: what to send, what to delete. A save that leaves the
//    content as it was is not a change.
// 3. When to act? A burst of saves is one change; two applies never overlap.
//
// Nothing here touches Docker, the network or a child process.

/** Path -> a fingerprint of its content and mode (the format src/sandbox.ts keeps per sandbox). */
export type Manifest = Record<string, string>;

// ---- which files count -------------------------------------------------------

/** rlocal's state, dependencies, version control, caches and build output: never watched, never sent. */
const NEVER_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  "dist", ".next", ".nuxt", ".output", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", ".vercel", "coverage", ".idea",
]);

/** What an editor or the OS writes beside the file being saved. */
const TEMP_FILE = /^(\.DS_Store|Thumbs\.db|4913|\.rlocal-sync|.*~|.*\.sw[a-p]|.*\.swx|\.#.*|#.*#|.*\.tmp|.*\.tmp-\d+|.*\.tmp\.\d+(\.\d+)?|.*___jb_(tmp|old)___|\.goutputstream-.*|.*\.crswap|.*\.orig|.*\.rej)$/;

/** True for a path (relative, `/`-separated) that is never part of the project, whatever .gitignore says. */
export function neverPart(path: string): boolean {
  const parts = path.split("/");
  if (path === ".railway/local" || path.startsWith(".railway/local/")) return true;
  // The project given to an agent carries the agent's own configuration; it is not the project.
  if (parts[0] === ".claude" || path === ".mcp.json") return true;
  if (parts.some(part => NEVER_DIRS.has(part))) return true;
  return TEMP_FILE.test(parts[parts.length - 1] ?? "");
}

/**
 * True for a file that is, by its name, a place secrets are kept: `.env` and
 * its variants, anything ending `.env` (rlocal's own `.railway/local.env`
 * among them), private keys and credential stores. Templates that are meant
 * to be committed (`.env.example`) are not. Such a file is never sent to a
 * sandbox by the continuous sync: a sandbox gets its values from the IaC file
 * and from the environment it was made from.
 */
export function secretFile(path: string): boolean {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  if (/^\.env(\..+)?$/.test(name) || /\.env$/.test(name) || /^\.envrc$/.test(name)) return !/\.(example|sample|template|dist|defaults)$/.test(name);
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(name)) return true;
  if (/^(id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.pgpass|credentials\.json|service-account.*\.json|\.htpasswd)$/.test(name)) return true;
  return path === ".aws/credentials" || path.endsWith("/.aws/credentials");
}

interface Rule {
  /** Directory the .gitignore lives in, relative, "" for the root. */
  base: string;
  match: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

function globToRegex(glob: string): string {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        // `**/` any number of directories, `/**` everything below, `**` anything.
        if (glob[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 2;
        } else {
          out += ".*";
          index += 1;
        }
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "[") {
      const close = glob.indexOf("]", index + 2);
      if (close < 0) out += "\\[";
      else {
        const body = glob.slice(index + 1, close);
        out += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        index = close;
      }
    } else if (char === "\\" && index + 1 < glob.length) {
      out += glob[(index += 1)]!.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else out += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return out;
}

/** The rules of one .gitignore file. `base` is the directory it is in, relative to the root. */
export function parseGitignore(text: string, base = ""): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1);
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    if (!line) continue;
    // A slash anywhere but the end ties the pattern to the .gitignore's own directory.
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    rules.push({ base, match: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${globToRegex(line)}$`), negate, dirOnly });
  }
  return rules;
}

export interface IgnoreOptions {
  /** Also leave out files that look like they hold secrets (what is sent to a sandbox). */
  secrets?: boolean;
  /** Leave .gitignore out of it (a build context: an ignored file can still be part of an image). */
  gitignore?: boolean;
  /** Extra tar-style patterns from the caller: `./x` anchored at the top, `x` or `x/y` at any depth. */
  patterns?: string[];
  /** Paths that count even when .gitignore lists them (rlocal reads `.railway/local.env` itself). */
  keep?: string[];
  /** Reads a .gitignore; the default reads from disk. For tests. */
  read?: (path: string) => string | undefined;
}

/** True when a path is left out by a tar-style pattern list (the form src/sandbox.ts uses). */
export function excludedBy(path: string, patterns: string[]): boolean {
  const parts = path.split("/");
  return patterns.some(pattern => {
    if (pattern.startsWith("./")) return path === pattern.slice(2) || path.startsWith(`${pattern.slice(2)}/`);
    const want = pattern.split("/");
    for (let at = 0; at + want.length <= parts.length; at += 1) if (want.every((piece, index) => parts[at + index] === piece)) return true;
    return false;
  });
}

/**
 * Answers "is this path left out?" for one project root: the fixed rules
 * above, then every .gitignore from the root down to the path, with git's
 * semantics (the last matching rule wins, `!` re-includes, nothing inside an
 * ignored directory can be re-included). Paths are relative and
 * `/`-separated; the file need not exist (a deleted file is asked about too).
 */
export function createIgnore(root: string, options: IgnoreOptions = {}): (path: string, isDirectory?: boolean) => boolean {
  const read = options.read ?? ((path: string) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  });
  const files = new Map<string, Rule[]>();
  const rulesIn = (directory: string): Rule[] => {
    let rules = files.get(directory);
    if (!rules) {
      const text = options.gitignore === false ? undefined : read(directory ? `${directory}/.gitignore` : ".gitignore");
      rules = text ? parseGitignore(text, directory) : [];
      files.set(directory, rules);
    }
    return rules;
  };
  const keep = new Set(options.keep ?? []);
  const verdicts = new Map<string, boolean>();
  const gitIgnored = (path: string, isDirectory: boolean): boolean => {
    let ignored = false;
    const parts = path.split("/");
    for (let depth = 0; depth < parts.length; depth += 1) {
      const base = parts.slice(0, depth).join("/");
      const relative = parts.slice(depth).join("/");
      for (const rule of rulesIn(base)) {
        if (rule.dirOnly && !isDirectory) continue;
        if (rule.match.test(relative)) ignored = !rule.negate;
      }
    }
    return ignored;
  };
  return (path, isDirectory = false) => {
    if (!path || path === ".") return false;
    if (neverPart(path)) return true;
    if (options.patterns?.length && excludedBy(path, options.patterns)) return true;
    if (keep.has(path)) return options.secrets ? secretFile(path) : false;
    if (options.secrets && !isDirectory && secretFile(path)) return true;
    // An ignored directory hides everything below it.
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = parts.slice(0, depth).join("/");
      const asDirectory = depth < parts.length || isDirectory;
      const cacheKey = `${asDirectory ? "d" : "f"}:${prefix}`;
      let verdict = verdicts.get(cacheKey);
      if (verdict === undefined) {
        verdict = gitIgnored(prefix, asDirectory);
        verdicts.set(cacheKey, verdict);
      }
      if (verdict) return !(depth === parts.length && keep.has(path));
    }
    return false;
  };
}

// ---- what changed ----------------------------------------------------------------

/** What a scan remembers about a file so the next scan does not read it again. */
export type StatCache = Map<string, { mtimeMs: number; size: number; mode: number; entry: string }>;

/**
 * Every file and link under `root` that is not left out, fingerprinted.
 * `under` limits the walk to those directories (relative). With a cache, a
 * file whose size, mode and modification time are unchanged is not re-read.
 */
export function manifestOf(root: string, ignored: (path: string, isDirectory?: boolean) => boolean, options: { cache?: StatCache; under?: string[] } = {}): Manifest {
  const manifest: Manifest = {};
  const walk = (relative: string) => {
    let names: string[];
    try {
      names = readdirSync(join(root, relative)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = relative ? `${relative}/${name}` : name;
      let stat;
      try {
        stat = lstatSync(join(root, path));
      } catch {
        continue;
      }
      if (ignored(path, stat.isDirectory())) continue;
      if (stat.isDirectory()) walk(path);
      else if (stat.isSymbolicLink()) {
        try {
          manifest[path] = `link:${readlinkSync(join(root, path))}`;
        } catch {}
      } else if (stat.isFile()) {
        const mode = stat.mode & 0o777;
        const known = options.cache?.get(path);
        if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size && known.mode === mode) {
          manifest[path] = known.entry;
          continue;
        }
        try {
          const entry = `${mode.toString(8)}:${createHash("sha1").update(readFileSync(join(root, path))).digest("hex")}`;
          manifest[path] = entry;
          options.cache?.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, mode, entry });
        } catch {}
      }
    }
  };
  if (options.under?.length) for (const directory of [...new Set(options.under)].sort()) walk(directory.replace(/^\.\/?|\/+$/g, ""));
  else walk("");
  return manifest;
}

export const manifestDigest = (manifest: Manifest): string => createHash("sha1").update(JSON.stringify(Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : 1)))).digest("hex");

export interface ManifestDiff {
  /** Added or changed: content, mode or link target differs. */
  send: string[];
  /** Gone from the working tree. */
  remove: string[];
}

/**
 * What it takes to turn `previous` into `current`. `mine` says which of the
 * previous paths this differ is responsible for: a path it would never have
 * listed (a secret file, an ignored file that an earlier whole-tree upload put
 * there) is not deleted just because it is absent from `current`.
 */
export function diffManifests(previous: Manifest, current: Manifest, mine: (path: string) => boolean = () => true): ManifestDiff {
  const send = Object.keys(current).filter(path => previous[path] !== current[path]).sort();
  const remove = Object.keys(previous).filter(path => !(path in current) && mine(path)).sort();
  return { send, remove };
}

/** The far side's manifest after a diff was applied there: `current`, plus what the differ is not responsible for. */
export function mergeManifest(previous: Manifest, current: Manifest, mine: (path: string) => boolean = () => true): Manifest {
  const merged: Manifest = { ...current };
  for (const [path, entry] of Object.entries(previous)) if (!(path in current) && !mine(path)) merged[path] = entry;
  return merged;
}

// ---- what kind of change -----------------------------------------------------

export interface Scope {
  /** Directory of the IaC file, relative to the root (".railway"). */
  iac: string;
  /** Service name -> the directory its image is built from, relative to the root ("" is the root itself). */
  contexts: Record<string, string>;
}

export interface PathClass {
  /** The IaC file, or something beside it (a function's code file, local.env). */
  iac: string[];
  /** Service name -> its changed source files. */
  services: Record<string, string[]>;
  /** In the tree, but not something any running service is made from. */
  other: string[];
}

/** Sorts changed paths into what they can affect. */
export function classifyPaths(paths: string[], scope: Scope): PathClass {
  const result: PathClass = { iac: [], services: {}, other: [] };
  const iac = scope.iac.replace(/\/+$/, "");
  for (const path of [...new Set(paths)].sort()) {
    if (path === iac || path.startsWith(`${iac}/`)) {
      result.iac.push(path);
      continue;
    }
    const owners = Object.entries(scope.contexts).filter(([, directory]) => directory === "" || directory === "." || path === directory || path.startsWith(`${directory.replace(/\/+$/, "")}/`));
    if (owners.length === 0) result.other.push(path);
    for (const [name] of owners) (result.services[name] ??= []).push(path);
  }
  return result;
}

/** True when a change to these paths can change what runs: an apply is due. */
export const affectsStack = (changed: PathClass): boolean => changed.iac.length > 0 || Object.keys(changed.services).length > 0;

export function describePaths(changed: PathClass): string {
  const parts: string[] = [];
  if (changed.iac.length) parts.push(changed.iac.length === 1 ? changed.iac[0]! : `${changed.iac.length} files in ${changed.iac[0]!.split("/")[0]}`);
  for (const [name, files] of Object.entries(changed.services)) parts.push(`${name} source (${files.length === 1 ? files[0] : `${files.length} files`})`);
  if (changed.other.length && parts.length === 0) parts.push(`${changed.other.length} file${changed.other.length === 1 ? "" : "s"} no service is made from`);
  return parts.join(", ");
}

// ---- when to act ---------------------------------------------------------------

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: handle => clearTimeout(handle as NodeJS.Timeout) };

/**
 * Turns a stream of "this path changed" into calls of `run`, such that:
 * - a burst is one call: `run` waits until nothing has changed for `quietMs`
 *   (and no longer than `maxWaitMs` after the first change of the burst);
 * - calls never overlap: what changes while `run` is at work is kept, and
 *   becomes one more call after it;
 * - a `run` that throws does not stop the next one.
 */
export class Coalescer {
  /** How many times `run` was called. */
  runs = 0;
  private pending = new Set<string>();
  private timer: unknown;
  private firstAt: number | undefined;
  private running = false;
  private closed = false;
  private waiters: Array<() => void> = [];
  private readonly run: (paths: string[]) => Promise<void> | void;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly timers: Timers;
  private readonly now: () => number;

  constructor(run: (paths: string[]) => Promise<void> | void, options: { quietMs?: number; maxWaitMs?: number; timers?: Timers; now?: () => number } = {}) {
    this.run = run;
    this.quietMs = options.quietMs ?? 250;
    this.maxWaitMs = options.maxWaitMs ?? 2000;
    this.timers = options.timers ?? realTimers;
    this.now = options.now ?? Date.now;
  }

  touch(path: string): void {
    if (this.closed) return;
    this.pending.add(path);
    this.firstAt ??= this.now();
    if (!this.running) this.arm();
  }

  private arm(): void {
    this.timers.clear(this.timer);
    const waited = this.now() - (this.firstAt ?? this.now());
    this.timer = this.timers.set(() => void this.fire(), Math.max(0, Math.min(this.quietMs, this.maxWaitMs - waited)));
  }

  private async fire(): Promise<void> {
    if (this.running || this.closed || this.pending.size === 0) return;
    this.running = true;
    const paths = [...this.pending].sort();
    this.pending = new Set();
    this.firstAt = undefined;
    this.runs += 1;
    try {
      await this.run(paths);
    } catch {
      // The caller reports its own failures; the next change still gets its turn.
    }
    this.running = false;
    if (this.pending.size && !this.closed) this.arm();
    else for (const done of this.waiters.splice(0)) done();
  }

  /** True while a call is running or one is due. */
  get busy(): boolean {
    return this.running || this.pending.size > 0;
  }

  /** Resolves when nothing is running and nothing is waiting. */
  idle(): Promise<void> {
    return this.busy ? new Promise(resolve => this.waiters.push(resolve)) : Promise.resolve();
  }

  close(): void {
    this.closed = true;
    this.timers.clear(this.timer);
    this.pending.clear();
  }
}
