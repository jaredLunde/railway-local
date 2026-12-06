import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, watch as fsWatch, writeFileSync } from "node:fs";
import type { FSWatcher } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { secretUntracked } from "./seed.ts";
import { createIgnore, manifestDigest, manifestOf } from "./sync.ts";
import type { StatCache } from "./sync.ts";

// The workspace core's first pieces (docs/design/workspace.md, sections 4.2 and 7.2), built beside the old path and
// used by nothing of it yet:
//
// - the watcher and the generation: a number that only goes up, raised once per burst of changes to the content of
//   the workspace, whoever made them (an edit through the tools, an editor, a terminal, a `git checkout`);
// - the flush barrier: "everything written before now has been counted";
// - `edit`: compare-and-replace on content hash across several files, all or none;
// - read, list and search, with the same idea of what is part of the workspace.
//
// Two facts measured before this was written (docs/speed/loop.md, section 10) shape it. Node's recursive
// `fs.watch` goes deaf on Linux to a file that git or an editor's atomic save has replaced, and on macOS it does not
// keep order with a second directory; one plain watch per directory does neither. So the tree is watched one
// directory at a time. And a burst of events is not a change: a generation is raised only when the content differs.

/** How a file's content is named between the daemon and its callers: the first 16 hex characters of its SHA-256. */
export const hashOf = (content: Buffer | string): string => createHash("sha256").update(content).digest("hex").slice(0, 16);

/** The most of one file a read returns, and the largest file an exact-string edit will open. */
export const READ_LIMIT = 256 * 1024;

const isBinary = (content: Buffer): boolean => content.subarray(0, 8000).includes(0);

/** A workspace-relative path, `/`-separated, that stays inside the workspace; undefined for anything else. Pure. */
export function insidePath(path: string): string | undefined {
  if (typeof path !== "string" || !path || path.includes("\0")) return undefined;
  const parts: string[] = [];
  for (const part of path.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  if (!parts.length || /^[A-Za-z]:$/.test(parts[0]!) || path.startsWith("/") || path.startsWith("\\")) return undefined;
  return parts[0] === ".git" ? undefined : parts.join("/");
}

/** True when `path` (inside `root`) is reached through no symbolic link that leaves `root`: a write there stays in the workspace. */
function staysInside(root: string, path: string): boolean {
  const realRoot = realpathSync(root);
  let at = join(root, path);
  // The file itself may not exist yet: the nearest thing that does decides.
  while (!existsSync(at) && at !== root) at = dirname(at);
  try {
    if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    const real = realpathSync(at);
    return real === realRoot || real.startsWith(`${realRoot}${sep}`);
  } catch {
    return false;
  }
}

// ---- edit: compare-and-replace, all or none ------------------------------------------------------------------

export interface EditOperation {
  op: "write" | "replace" | "delete" | "rename";
  path: string;
  /** write: the whole new content. */
  content?: string;
  /** replace: the exact text to find, and what to put in its place; `all` allows more than one match. */
  old?: string;
  new?: string;
  all?: boolean;
  /** rename: the new path. */
  to?: string;
  /** The hash of the file as the caller last saw it. Required to overwrite or delete a file that exists. */
  hash?: string;
}

export type RefusalReason = "stale" | "no-match" | "many-matches" | "missing" | "exists" | "outside" | "binary" | "too-large" | "invalid";

export interface EditResult {
  ok: boolean;
  /** path -> its new hash, or null when the edit removed it. */
  hashes?: Record<string, string | null>;
  /**
   * Why nothing was changed. Every operation on a file that exists (write over it, replace, rename, delete) must
   * carry the hash of the file as the caller last read it: one that carries none is refused as `stale` with
   * `hashRequired: true`, and one that carries another as `stale`; neither is told the file's hash (a read gives it). Several
   * operations on one file in one request all carry the hash the file had BEFORE the request. For a replace whose old text is not in the file (`no-match`): `near`, the stretch of the
   * file nearest to it, exactly as the file has it, so the next try can copy it with no read in between; absent when
   * nothing in the file resembles it. For one whose old text is there more than once (`many-matches`): `matches`,
   * how many, and `matchLines`, the line each begins on (the first `MATCH_LINES` of them).
   */
  /**
   * `message` is the refusal in words, whole: what was refused, why, what was left undone and what to do. It is the
   * daemon's to word (docs/decisions.md "long-think-2", 6); whoever shows a refusal shows it as given and adds only
   * the names of its own tools. The other fields are the same facts for a program.
   */
  refused?: { index: number; path: string; reason: RefusalReason; message?: string; currentHash?: string; hashRequired?: boolean; matches?: number; matchLines?: number[]; near?: Near };
  /**
   * For each write and replace, in the order asked: the edited region as it now stands in the file, with a few lines
   * around it (`from` and `to` are 1-based line numbers, inclusive), so the caller sees the result of its edit with
   * no second request. At most `AFTER_LINES` lines each; `cut` says how many lines of the region were left out.
   */
  after?: Array<{ path: string; from: number; to: number; text: string; cut?: number }>;
}

/** Where in a file the text a replace looked for most nearly is. */
export interface Near {
  /** 1-based line of the first line shown. */
  from: number;
  /** The file's own lines from there: as many as old has, at most `AFTER_LINES`. */
  lines: string[];
  /** Lines of the stretch left out when old is longer than is shown. */
  cut?: number;
  /** Every line of old is there, in order, differing only in whitespace at the lines' ends or beginnings. */
  whitespaceOnly: boolean;
  /** The first line that differs: its number in the file, what the file has, and what old has there. */
  firstDifferentLine?: { line: number; has: string; wanted: string };
}

/**
 * A refusal in words, whole (docs/decisions.md "long-think-2", 6). Names no tool: "read the file" is whichever tool
 * of the caller's reads through this daemon. Pure.
 */
export function refusalMessage(refused: { index: number; path: string; reason: RefusalReason; hashRequired?: boolean; matches?: number; matchLines?: number[]; near?: Near }, count: number): string {
  const show = (text: string): string => JSON.stringify(text.length > 160 ? `${text.slice(0, 157)}...` : text);
  const why = ((): string => {
    switch (refused.reason) {
      case "stale":
        return refused.hashRequired
          ? "it carries no hash, and the file exists. Every change to a file that exists must carry the hash that a read of it gave, so that a request sent twice cannot be applied twice. If this is a repeat of a request already sent, the change may ALREADY BE APPLIED. Read the file, look, and send the change with the hash that read gives"
          : "the file is not what the hash names: it changed since the read that hash came from. If this is a repeat of a request already sent, the change may ALREADY BE APPLIED. Read the file and look before deciding; only a read gives the hash a change needs, and this refusal does not";
      case "no-match": {
        const near = refused.near;
        if (!near) return "old was not found in the file, and nothing in the file resembles it. It must match exactly, whitespace included: check the path, or search for the text";
        const to = near.from + near.lines.length - 1;
        const differs = near.firstDifferentLine ? `${near.whitespaceOnly ? "It differs from old only in whitespace (indentation or line ends), first" : "First difference,"} at line ${near.firstDifferentLine.line}: the file has ${show(near.firstDifferentLine.has)}, old has ${show(near.firstDifferentLine.wanted)}` : near.whitespaceOnly ? "It differs from old only in whitespace (indentation or line ends)" : "old continues past what the file has there";
        return `old was not found in the file; it must match exactly, whitespace included. The nearest text is at line${near.lines.length === 1 ? "" : "s"} ${near.from}${to > near.from ? `-${to}` : ""}, exactly as the file has it:\n${near.lines.map((line, at) => `${near.from + at}: ${line}`).join("\n")}${near.cut ? `\n(${near.cut} more line${near.cut === 1 ? "" : "s"} not shown)` : ""}\n${differs}. Copy old from the lines above`;
      }
      case "many-matches":
        return `old occurs ${refused.matches ?? "more than once"}${refused.matches ? " times" : ""} in the file${refused.matchLines?.length ? `, at line${refused.matchLines.length === 1 ? "" : "s"} ${refused.matchLines.slice(0, 12).join(", ")}${(refused.matches ?? 0) > Math.min(12, refused.matchLines.length) ? ", …" : ""}` : ""}. Extend old with the line before or after the one meant so that it occurs once, or ask for every occurrence (all)`;
      case "missing":
        return "there is no such file";
      case "exists":
        return "a file is already there";
      case "outside":
        return "the path is outside the workspace";
      case "binary":
        return "the file is binary and cannot be changed as text";
      case "too-large":
        return "the file is too large to be changed by replacing text in it; write it whole instead";
      default:
        return "the operation is not one of write, replace, delete or rename with the fields each needs, or its path is a directory";
    }
  })();
  const others = count - 1;
  return `Nothing was changed (all or none): operation ${refused.index + 1} of ${count} (${refused.path}) was refused: ${why}.${others > 0 ? ` The other ${others} operation${others === 1 ? " was" : "s were"} not applied either: send the whole request again with operation ${refused.index + 1} corrected.` : ""}`;
}

/** How many of a refused replace's occurrences are named by line. */
export const MATCH_LINES = 50;

/** The lines (1-based) on which each occurrence of `old` in `content` begins. Pure. */
export function occurrenceLines(content: string, old: string): number[] {
  const lines: number[] = [];
  let line = 1;
  let counted = 0;
  for (let at = content.indexOf(old); at >= 0 && old; at = content.indexOf(old, at + old.length)) {
    for (; counted < at; counted += 1) if (content.charCodeAt(counted) === 10) line += 1;
    lines.push(line);
  }
  return lines;
}

/**
 * The stretch of a file nearest to a text that was not found in it: the window with the most lines equal to old's
 * once whitespace at their ends is ignored; failing any, the line sharing the most words with old's first line that
 * has words (at least half of them). Undefined when nothing in the file resembles it. Pure. (The same rule as the
 * tools' own `nearest`, mcp/workspace.ts, which this replaces a second request for.)
 */
export function nearestTo(content: string, old: string): Near | undefined {
  const file = content.split("\n");
  const wanted = old.replace(/\n$/, "").split("\n");
  const trimmed = wanted.map(line => line.trim());
  let best = { at: -1, score: 0 };
  // Only a line of the file that equals one of old's can begin or belong to a window that scores: the others are skipped.
  const known = new Set(trimmed.filter(Boolean));
  const fileTrimmed = file.map(line => line.trim());
  const starts = new Set<number>();
  fileTrimmed.forEach((line, at) => {
    if (!known.has(line)) return;
    for (let offset = 0; offset < trimmed.length && offset <= at; offset += 1) if (trimmed[offset] === line) starts.add(at - offset);
  });
  for (const at of [...starts].sort((one, two) => one - two)) {
    let score = 0;
    for (let offset = 0; offset < trimmed.length && at + offset < file.length; offset += 1) if (trimmed[offset] && fileTrimmed[at + offset] === trimmed[offset]) score += 1;
    if (score > best.score) best = { at, score };
  }
  if (best.score === 0) {
    const words = (line: string): string[] => line.split(/[^A-Za-z0-9_$]+/).filter(word => word.length > 1);
    const first = wanted.find(line => words(line).length) ?? "";
    const want = new Set(words(first));
    if (want.size === 0) return undefined;
    let shared = { at: -1, count: 0 };
    file.forEach((line, at) => {
      const count = new Set(words(line).filter(word => want.has(word))).size;
      if (count > shared.count) shared = { at, count };
    });
    if (shared.count < Math.max(1, Math.ceil(want.size / 2))) return undefined;
    best = { at: Math.max(0, shared.at - wanted.indexOf(first)), score: 0 };
  }
  const stretch = file.slice(best.at, best.at + wanted.length);
  const lines = stretch.slice(0, AFTER_LINES);
  const offset = stretch.findIndex((line, index) => line !== (wanted[index] ?? ""));
  const differs = offset >= 0 ? offset : stretch.length < wanted.length ? stretch.length : -1;
  const whitespaceOnly = stretch.length === wanted.length && stretch.every((line, index) => line.trim() === trimmed[index]);
  return {
    from: best.at + 1,
    lines,
    ...(stretch.length > lines.length ? { cut: stretch.length - lines.length } : {}),
    whitespaceOnly,
    ...(differs >= 0 ? { firstDifferentLine: { line: best.at + 1 + differs, has: (stretch[differs] ?? "").slice(0, 400), wanted: (wanted[differs] ?? "").slice(0, 400) } } : {}),
  };
}

/** How much of an edited region an edit's answer shows: lines per edit, lines of context each side, and edits per answer. */
export const AFTER_LINES = 40;
const AFTER_CONTEXT = 3;
const AFTER_EDITS = 20;

/** The lines `[start, end)` (character offsets) of `text` cover, with context, bounded. Pure. */
export function regionAfter(text: string, start: number, end: number): { from: number; to: number; text: string; cut?: number } {
  const lines = text.split("\n");
  const total = text.endsWith("\n") ? lines.length - 1 : lines.length;
  const lineOf = (offset: number) => text.slice(0, Math.max(0, Math.min(offset, text.length))).split("\n").length;
  const from = Math.max(1, lineOf(start) - AFTER_CONTEXT);
  // An edit that ends with a newline ends on the line before the one its end offset is on.
  const last = Math.min(Math.max(total, 1), lineOf(end > start && text[end - 1] === "\n" ? end - 1 : end) + AFTER_CONTEXT);
  const to = Math.min(last, from + AFTER_LINES - 1);
  return { from, to, text: lines.slice(from - 1, to).join("\n"), ...(last > to ? { cut: last - to } : {}) };
}

/**
 * Applies several operations to the files under `root`, all or none. Every operation is checked first against the
 * files as they are (each hash the caller sent against the content now; each exact string against its matches); only
 * if all hold is anything written, and then each file is written beside itself and renamed into place, so no reader
 * sees half a file. A file the caller did not show a hash for is never overwritten or deleted: a stale edit is
 * refused, never merged. Later operations see the result of earlier ones in the same request.
 */
export function applyEdit(root: string, operations: EditOperation[]): EditResult {
  // path -> the content it will have (null: gone). Read lazily from disk, then carried through the operations.
  const next = new Map<string, Buffer | null>();
  const original = new Map<string, Buffer | null>();
  // path -> the mode it takes with it (a renamed file keeps its own).
  const modes = new Map<string, number>();
  const current = (path: string): Buffer | null => {
    if (next.has(path)) return next.get(path)!;
    let content: Buffer | null = null;
    try {
      const stat = statSync(join(root, path), { throwIfNoEntry: false });
      if (stat?.isFile()) content = readFileSync(join(root, path));
      else if (stat) content = Buffer.alloc(0);
    } catch {}
    original.set(path, content);
    next.set(path, content);
    return content;
  };
  // What to show of each write and replace once everything is applied: where in its file the new text went.
  const shown: Array<{ path: string; start: number; text: string }> = [];
  const refuse = (index: number, path: string, reason: RefusalReason, extra: { currentHash?: string; hashRequired?: boolean; matches?: number; matchLines?: number[]; near?: Near } = {}): EditResult => ({ ok: false, refused: { index, path, reason, message: refusalMessage({ index, path, reason, ...extra }, operations.length), ...extra } });

  for (const [index, operation] of operations.entries()) {
    const path = insidePath(operation.path);
    if (!path || !staysInside(root, path)) return refuse(index, String(operation.path), "outside");
    if (statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() && !next.has(path)) return refuse(index, path, "invalid");
    const have = current(path);
    const seen = (): EditResult | undefined => {
      // The caller must have seen this exact content, unless an earlier operation of this same request made it.
      if (have === null || original.get(path) !== have) return undefined;
      if (operation.hash === hashOf(have)) return undefined;
      // No hash at all: the caller has not said what it saw. Refused like a stale one, and named, so that the same
      // request sent twice (a retry after a lost answer) cannot apply twice (docs/decisions.md "edit-hash-required").
      // The refusal does not give the file's hash: only a read does, so "read it first" cannot be skipped by
      // sending the refused request again with the hash it was told (docs/decisions.md "copy-settle-2", 6).
      return refuse(index, path, "stale", operation.hash === undefined ? { hashRequired: true } : {});
    };
    if (operation.op === "write") {
      if (typeof operation.content !== "string") return refuse(index, path, "invalid");
      if (have !== null) {
        const stale = seen();
        if (stale) return stale;
      } else if (operation.hash) return refuse(index, path, "missing");
      next.set(path, Buffer.from(operation.content));
      shown.push({ path, start: 0, text: operation.content });
    } else if (operation.op === "replace") {
      if (have === null) return refuse(index, path, "missing");
      if (typeof operation.old !== "string" || typeof operation.new !== "string" || !operation.old) return refuse(index, path, "invalid");
      if (have.length > READ_LIMIT * 16) return refuse(index, path, "too-large");
      if (isBinary(have)) return refuse(index, path, "binary");
      const stale = seen();
      if (stale) return stale;
      const text = have.toString("utf8");
      const matches = text.split(operation.old).length - 1;
      if (matches === 0) {
        const near = nearestTo(text, operation.old);
        return refuse(index, path, "no-match", { currentHash: hashOf(have), ...(near ? { near } : {}) });
      }
      if (matches > 1 && !operation.all) return refuse(index, path, "many-matches", { matches, matchLines: occurrenceLines(text, operation.old).slice(0, MATCH_LINES), currentHash: hashOf(have) });
      next.set(path, Buffer.from(operation.all ? text.split(operation.old).join(operation.new) : text.replace(operation.old, () => operation.new!)));
      shown.push({ path, start: text.indexOf(operation.old), text: operation.new });
    } else if (operation.op === "delete") {
      if (have === null) return refuse(index, path, "missing");
      const stale = seen();
      if (stale) return stale;
      next.set(path, null);
    } else if (operation.op === "rename") {
      const to = insidePath(operation.to ?? "");
      if (!to || !staysInside(root, to)) return refuse(index, String(operation.to ?? ""), "outside");
      if (have === null) return refuse(index, path, "missing");
      const stale = seen();
      if (stale) return stale;
      // A rename that only changes the case is the same file on a case-insensitive disk: not "exists".
      const sameFile = to.toLowerCase() === path.toLowerCase();
      if (!sameFile && current(to) !== null) return refuse(index, to, "exists");
      const mode = statSync(join(root, path), { throwIfNoEntry: false })?.mode ?? modes.get(path);
      if (mode !== undefined) modes.set(to, mode);
      next.set(path, null);
      next.set(to, have);
    } else return refuse(index, path, "invalid");
  }

  // Everything holds. Write what is new beside its place, then move each into place; then remove what goes.
  const written: Array<{ temp: string; file: string }> = [];
  const hashes: Record<string, string | null> = {};
  try {
    for (const [path, content] of next) {
      if (content === null || (original.get(path) !== undefined && original.get(path) !== null && original.get(path)!.equals(content) && existsSync(join(root, path)))) continue;
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      const temp = join(dirname(file), `.rlocal-edit-${process.pid}-${written.length}.tmp`);
      const mode = modes.get(path) ?? statSync(file, { throwIfNoEntry: false })?.mode;
      writeFileSync(temp, content, mode === undefined ? {} : { mode: mode & 0o777 });
      if (mode !== undefined) chmodSync(temp, mode & 0o777);
      written.push({ temp, file });
    }
  } catch {
    for (const entry of written) rmSync(entry.temp, { force: true });
    return { ok: false, refused: { index: -1, path: "", reason: "invalid", message: "Nothing was changed (all or none): the new contents could not be written beside their files (the disk is full or a directory cannot be written). No file was touched." } };
  }
  // Removals first, so a rename that only changes a name's case lands as the new name.
  for (const [path, content] of next) if (content === null && original.get(path) !== null) rmSync(join(root, path), { force: true });
  for (const entry of written) renameSync(entry.temp, entry.file);
  for (const [path, content] of next) hashes[path] = content === null ? null : hashOf(content);
  // The regions, from the files as they now are: a later operation of the same request may have moved or removed
  // what an earlier one put in, so each is looked for again where it went, then anywhere, and left out if it is gone.
  const after: NonNullable<EditResult["after"]> = [];
  for (const edit of shown.slice(0, AFTER_EDITS)) {
    const content = next.get(edit.path);
    if (!content || isBinary(content)) continue;
    const text = content.toString("utf8");
    const at = text.startsWith(edit.text, edit.start) ? edit.start : text.indexOf(edit.text);
    if (at < 0) continue;
    after.push({ path: edit.path, ...regionAfter(text, at, at + edit.text.length) });
  }
  return { ok: true, hashes, ...(after.length ? { after } : {}) };
}

// ---- read, list, search --------------------------------------------------------------------------------------

export interface ReadFile {
  path: string;
  content?: string;
  hash?: string;
  lines?: { from: number; to: number; total: number };
  error?: "missing" | "binary" | "too-large" | "outside" | "directory";
  size?: number;
}

/** Reads files (whole, or a range of lines): each with the hash of the WHOLE file, which is what an edit is checked against. */
export function readFiles(root: string, files: Array<{ path: string; from?: number; to?: number }>): ReadFile[] {
  return files.map(wanted => {
    const path = insidePath(wanted.path);
    if (!path || !staysInsideForRead(root, path)) return { path: String(wanted.path), error: "outside" as const };
    const stat = statSync(join(root, path), { throwIfNoEntry: false });
    if (!stat) return { path, error: "missing" as const };
    if (stat.isDirectory()) return { path, error: "directory" as const };
    const content = readFileSync(join(root, path));
    if (isBinary(content)) return { path, error: "binary" as const, size: stat.size, hash: hashOf(content) };
    const all = content.toString("utf8").split("\n");
    const total = content.length && content[content.length - 1] === 10 ? all.length - 1 : all.length;
    const from = Math.max(1, wanted.from ?? 1);
    const to = Math.min(total, wanted.to ?? total);
    const ranged = wanted.from !== undefined || wanted.to !== undefined;
    const text = ranged ? all.slice(from - 1, to).join("\n") : content.toString("utf8");
    if (Buffer.byteLength(text) > READ_LIMIT) return { path, error: "too-large" as const, size: stat.size, hash: hashOf(content), lines: { from: 1, to: total, total } };
    return { path, content: text, hash: hashOf(content), lines: { from: ranged ? from : 1, to: ranged ? to : total, total } };
  });
}

function staysInsideForRead(root: string, path: string): boolean {
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(join(root, path));
    return real === realRoot || real.startsWith(`${realRoot}${sep}`);
  } catch {
    // Not there at all: "missing" is the answer, not "outside".
    return true;
  }
}

/** Every file of the workspace (what the watcher counts as part of it), sorted. */
export function workspaceFiles(root: string): string[] {
  const ignored = createIgnore(root);
  const found: string[] = [];
  const walk = (directory: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, directory)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = directory ? `${directory}/${name}` : name;
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (!ignored(path, true)) walk(path);
      } else if (!ignored(path)) found.push(path);
    }
  };
  walk("");
  return found;
}

/** A digest of the workspace's content: paths, modes' executable bit and bytes. Two trees with one digest are the same code. */
export function workspaceDigest(root: string): string {
  const hash = createHash("sha256");
  for (const path of workspaceFiles(root)) {
    try {
      const stat = lstatSync(join(root, path));
      hash.update(`${path}\0${stat.isSymbolicLink() ? "l" : stat.mode & 0o111 ? "x" : "-"}\0`);
      if (stat.isFile()) hash.update(readFileSync(join(root, path)));
      hash.update("\0");
    } catch {}
  }
  return hash.digest("hex");
}

// ---- the watcher, the generation, the flush barrier -----------------------------------------------------------

export interface WorkspaceOptions {
  /** The repository's working tree. */
  root: string;
  /** Where the generation is kept and the flush sentinels are written: outside the repository. */
  stateDir: string;
  /**
   * Where the flush sentinels are written instead of `<stateDir>/flush`: in a sandbox a tmpfs, so that a read asked
   * under a seal writes nothing to the disk a copy is taken of (measured: the sentinel was the daemon's one write
   * there). After its sentinel a flush looks at the tree itself, so nothing depends on which filesystem holds it.
   */
  flushDir?: string;
  /** How long without an event ends a burst. */
  quietMs?: number;
  /** Called when a generation is raised, with the paths whose content changed since the one before. */
  onGeneration?: (generation: number, changed: string[]) => void;
}

/**
 * Watches a workspace and counts its generations. One plain watch per directory that is part of the workspace, added
 * as directories appear; a second on the flush directory, which is outside the repository. `flush()` writes a
 * sentinel there and waits for its own event, lets the burst in hand settle, and then looks at the tree itself: so
 * `generation` counts every change written before the call, whether or not its event has arrived.
 */
export class Workspace {
  readonly root: string;
  private readonly stateFile: string;
  private readonly flushDir: string;
  private readonly quietMs: number;
  private readonly onGeneration: ((generation: number, changed: string[]) => void) | undefined;
  private manifest: Record<string, string> = {};
  private readonly watches = new Map<string, FSWatcher>();
  private flushWatch: FSWatcher | undefined;
  private ignored: (path: string, isDirectory?: boolean) => boolean;
  private timer: NodeJS.Timeout | undefined;
  private settled: Array<() => void> = [];
  private sentinels = new Map<string, () => void>();
  private counter = 0;
  private digest = "";
  private readonly cache: StatCache = new Map();

  /** The content of the workspace as one digest; a file whose size and time have not moved is not read again. */
  private scan(): string {
    const now = manifestOf(this.root, this.ignored, { cache: this.cache });
    this.changed = [...new Set([...Object.keys(now), ...Object.keys(this.manifest)])].filter(path => now[path] !== this.manifest[path]).sort();
    this.manifest = now;
    return manifestDigest(now);
  }
  private changed: string[] = [];
  generation = 0;

  constructor(options: WorkspaceOptions) {
    this.root = resolve(options.root);
    this.stateFile = join(options.stateDir, "workspace.json");
    this.flushDir = options.flushDir ?? join(options.stateDir, "flush");
    this.quietMs = options.quietMs ?? 100;
    this.onGeneration = options.onGeneration;
    this.ignored = createIgnore(this.root);
  }

  /** Starts watching. A change made while nothing was watching (the process was replaced) is one generation, found here. */
  start(): this {
    mkdirSync(this.flushDir, { recursive: true });
    for (const name of readdirSync(this.flushDir)) rmSync(join(this.flushDir, name), { force: true });
    let kept: { generation?: number; digest?: string } = {};
    try {
      kept = JSON.parse(readFileSync(this.stateFile, "utf8")) as typeof kept;
    } catch {}
    this.generation = Number(kept.generation) || 0;
    this.digest = this.scan();
    if (kept.digest !== this.digest) this.raise();
    this.flushWatch = fsWatch(this.flushDir, (_event, name) => {
      const waiting = this.sentinels.get(String(name ?? ""));
      if (waiting) {
        this.sentinels.delete(String(name ?? ""));
        waiting();
      }
    });
    this.add("");
    return this;
  }

  close(): void {
    clearTimeout(this.timer);
    for (const handle of this.watches.values()) handle.close();
    this.watches.clear();
    this.flushWatch?.close();
    for (const done of this.settled.splice(0)) done();
  }

  private raise(): void {
    this.generation += 1;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const temp = `${this.stateFile}.tmp-${process.pid}`;
    writeFileSync(temp, `${JSON.stringify({ generation: this.generation, digest: this.digest })}\n`);
    renameSync(temp, this.stateFile);
    this.onGeneration?.(this.generation, this.changed);
  }

  private add(directory: string): void {
    if (this.watches.has(directory) || (directory && this.ignored(directory, true))) return;
    let handle: FSWatcher;
    try {
      handle = fsWatch(join(this.root, directory), (_event, name) => this.seen(directory ? `${directory}/${String(name ?? "")}` : String(name ?? "")));
    } catch {
      return;
    }
    handle.on("error", () => {
      handle.close();
      this.watches.delete(directory);
    });
    this.watches.set(directory, handle);
    let names: string[] = [];
    try {
      names = readdirSync(join(this.root, directory));
    } catch {}
    for (const name of names) {
      const path = directory ? `${directory}/${name}` : name;
      if (lstatSync(join(this.root, path), { throwIfNoEntry: false })?.isDirectory()) this.add(path);
    }
  }

  private seen(path: string): void {
    if (!path || path === ".git" || path.startsWith(".git/")) return;
    const stat = lstatSync(join(this.root, path), { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      // A directory that appeared: watch it, and count what was put in it before the watch was there.
      this.add(path);
    } else if (!stat) {
      const gone = this.watches.get(path);
      if (gone) {
        gone.close();
        this.watches.delete(path);
      }
    }
    // The ignore rules themselves may have changed.
    if (path.endsWith(".gitignore")) this.ignored = createIgnore(this.root);
    else if (this.ignored(path, Boolean(stat?.isDirectory()))) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settle(), this.quietMs);
  }

  private settle(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = this.scan();
    if (now !== this.digest) {
      this.digest = now;
      this.raise();
    }
    for (const done of this.settled.splice(0)) done();
  }

  /**
   * The flush barrier's first half: resolves, with the generation, once every change written before this call has
   * been counted. Raises no generation itself, and writes nothing into the repository.
   */
  async flush(): Promise<number> {
    const name = `s-${process.pid}-${(this.counter += 1)}`;
    const delivered = new Promise<void>(resolvePromise => this.sentinels.set(name, resolvePromise));
    writeFileSync(join(this.flushDir, name), "");
    // The sentinel's own event; a watcher that never delivers it must not hold a caller for ever.
    await Promise.race([delivered, new Promise<void>(resolvePromise => setTimeout(resolvePromise, 5000))]);
    this.sentinels.delete(name);
    rmSync(join(this.flushDir, name), { force: true });
    // Changes delivered before the sentinel are in a burst that may not have settled: wait for it.
    if (this.timer) await new Promise<void>(resolvePromise => this.settled.push(resolvePromise));
    // The order of events across two directories holds on Linux (one inotify queue) and was measured to fail now and
    // then on macOS (separate streams). So the barrier does not rest on it alone: it looks at the tree itself, which
    // costs a stat per file, and counts a change whose event has not arrived yet.
    this.settle();
    return this.generation;
  }

  /**
   * Counts the tree as it is now and returns the generation: for a caller that made its change itself, in this
   * process, and knows it is complete. One stat per file; raises a generation if anything differs.
   */
  count(): number {
    this.settle();
    return this.generation;
  }

  /** Where a path is, relative to the workspace: for callers that hold an absolute path. */
  relative(path: string): string {
    return relative(this.root, path).split(sep).join("/");
  }
}

// ---- snapshots: the work in progress, as a commit nothing else in the repository can see ---------------------------

/** Where a branch's work-in-progress commit is kept in the workspace's own repository. No branch name can enter this namespace. */
export const WIP_PREFIX = "refs/rlocal/wip/";

export interface SnapshotResult {
  /** The branch checked out ("" when HEAD is detached or the directory is not a repository: nothing is snapshotted). */
  branch: string;
  /** The work-in-progress commit, when the tree differs from HEAD; absent when there is nothing in progress. */
  commit?: string;
  ref?: string;
  /** Untracked files left out because their names say they hold secrets. Named, never read. */
  leftOut: string[];
  /** Snapshot refs removed because their branch no longer exists. */
  dropped: string[];
  /** Every branch of the repository: what an export sends with each bundle. */
  branches: string[];
  /** Set when the snapshot could not be taken: which git step failed, and what git said. The work is then in no commit. */
  error?: string;
}

/**
 * Takes the snapshot of the workspace as it is: one commit of everything git would track (tracked files as they are
 * now, and untracked files that are not ignored and not secret-named), with HEAD as its parent, at
 * `refs/rlocal/wip/<branch>`. Built with an index of its own, by `git commit-tree`: the user's index and working tree
 * are not touched, no hook runs, and no configuration is read for an identity. Snapshots of branches that no longer
 * exist are dropped FIRST (a branch `wip` cannot be snapshotted while `wip/main`'s snapshot is in the way; the other
 * order fails with "cannot lock ref"). With nothing in progress the branch has no snapshot.
 */
type GitCall = { args: string[]; own: boolean };
type GitRan = { ok: boolean; out: string; err: string };
const call = (args: string[], own = true): GitCall => ({ args, own });

/** The environment of the snapshot's own git processes: an index of its own, an identity of its own, no optional locks. */
function snapshotEnv(options: { stateDir: string; now?: Date; index?: string }): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // An index of its own; a caller that must not meet the daemon's snapshot (the teardown prepare) names another.
    GIT_INDEX_FILE: join(resolve(options.stateDir), options.index ?? "snapshot.index"),
    GIT_AUTHOR_NAME: "rlocal",
    GIT_AUTHOR_EMAIL: "rlocal@localhost",
    GIT_COMMITTER_NAME: "rlocal",
    GIT_COMMITTER_EMAIL: "rlocal@localhost",
    GIT_OPTIONAL_LOCKS: "0",
    ...(options.now ? { GIT_AUTHOR_DATE: options.now.toISOString(), GIT_COMMITTER_DATE: options.now.toISOString() } : {}),
  };
}

/**
 * The snapshot, as the git commands it runs one after another: each `yield` is one git process, and what it is sent
 * back is how that process ended. Written once and driven two ways: `snapshot` runs each to its end before the next
 * line of this process (a seal, the teardown prepare), `snapshotAsync` lets the process answer requests meanwhile.
 */
function* snapshotSteps(root: string, options: { stateDir: string; generation?: number }, env: NodeJS.ProcessEnv): Generator<GitCall, SnapshotResult, GitRan> {
  const result: SnapshotResult = { branch: "", leftOut: [], dropped: [], branches: [] };
  // A snapshot that could not be taken says so, with git's own words: never an answer that reads as "nothing in progress".
  const failed = (what: string, ran: { err: string }): SnapshotResult => ({ ...result, error: `${what} failed: ${ran.err.split("\n").filter(Boolean).slice(0, 3).join(" | ").slice(0, 400) || "no reason given"}` });
  if (!(yield call(["rev-parse", "--is-inside-work-tree"], false)).ok) return result;
  result.branches = (yield call(["for-each-ref", "--format=%(refname:short)", "refs/heads"], false)).out.split("\n").filter(Boolean);
  // First: snapshots whose branch is gone. Their names may be in the way of the ones about to be written.
  const branches = new Set(result.branches);
  for (const ref of (yield call(["for-each-ref", "--format=%(refname)", WIP_PREFIX], false)).out.split("\n").filter(Boolean)) {
    if (!branches.has(ref.slice(WIP_PREFIX.length)) && (yield call(["update-ref", "-d", ref], false)).ok) result.dropped.push(ref);
  }
  result.branch = (yield call(["symbolic-ref", "--short", "-q", "HEAD"], false)).out;
  if (!result.branch) return result;
  const head = (yield call(["rev-parse", "-q", "--verify", "HEAD^{commit}"], false));
  mkdirSync(resolve(options.stateDir), { recursive: true });
  rmSync(env.GIT_INDEX_FILE!, { force: true });
  const read = head.ok ? (yield call(["read-tree", "HEAD"])) : undefined;
  if (read && !read.ok) return failed("git read-tree HEAD", read);
  // Untracked, not ignored, and secret by name: left out and named. One rule with the seed's (src/seed.ts).
  result.leftOut = (yield call(["ls-files", "--others", "--exclude-standard", "-z"], false)).out.split("\0").filter(path => path && secretUntracked(root, path)).sort();
  const added = (yield call(["add", "-A", "--", ".", ...result.leftOut.map(path => `:(exclude,literal)${path}`)]));
  if (!added.ok) return failed("git add", added);
  // rlocal's own state is never part of the work, whether or not the repository ignores it. Taken out of this index
  // after the add, not excluded by pathspec: git refuses a pathspec that names a path it already ignores (exit 1,
  // "paths are ignored by one of your .gitignore files"), which is exactly what a seeded sandbox's info/exclude makes it.
  const own = (yield call(["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", "--", ".railway/local"]));
  if (!own.ok) return failed("git rm --cached .railway/local", own);
  const tree = (yield call(["write-tree"]));
  rmSync(env.GIT_INDEX_FILE!, { force: true });
  if (!tree.ok) return failed("git write-tree", tree);
  const ref = `${WIP_PREFIX}${result.branch}`;
  if (head.ok && (yield call(["rev-parse", "HEAD^{tree}"], false)).out === tree.out) {
    // Nothing in progress: the branch's commits say it all.
    if ((yield call(["rev-parse", "-q", "--verify", ref], false)).ok) (yield call(["update-ref", "-d", ref], false));
    return result;
  }
  const was = (yield call(["rev-parse", "-q", "--verify", `${ref}^{tree}`], false));
  const wasParent = (yield call(["rev-parse", "-q", "--verify", `${ref}^`], false));
  if (was.ok && was.out === tree.out && (!head.ok || wasParent.out === head.out)) return { ...result, commit: (yield call(["rev-parse", ref], false)).out, ref };
  const commit = (yield call(["commit-tree", tree.out, ...(head.ok ? ["-p", head.out] : []), "-m", `rlocal: work in progress on ${result.branch}${options.generation ? ` (generation ${options.generation})` : ""}`]));
  if (!commit.ok) return failed("git commit-tree", commit);
  const updated = (yield call(["update-ref", ref, commit.out], false));
  if (!updated.ok) return failed(`git update-ref ${ref}`, updated);
  return { ...result, commit: commit.out, ref };
}

const gitArgs = (root: string, args: string[]): string[] => ["-C", root, "-c", "core.hooksPath=/dev/null", ...args];
const SNAPSHOT_BUFFER = 256 * 1024 * 1024;

export function snapshot(root: string, options: { stateDir: string; generation?: number; now?: Date; index?: string; deadline?: number }): SnapshotResult {
  const env = snapshotEnv(options);
  const steps = snapshotSteps(root, options, env);
  for (let step = steps.next(); ; ) {
    if (step.done) return step.value;
    // With a deadline, no git process outlives it: a snapshot cut short writes no ref (the ref is the last step).
    const ran = spawnSync("git", gitArgs(root, step.value.args), { encoding: "utf8", env: step.value.own ? env : { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: SNAPSHOT_BUFFER, ...(options.deadline ? { timeout: Math.max(1, options.deadline - Date.now()), killSignal: "SIGKILL" as const } : {}) });
    step = steps.next({ ok: ran.status === 0, out: (ran.stdout ?? "").trim(), err: ran.error ? ran.error.message : (ran.stderr ?? "").trim() });
  }
}

/**
 * The same snapshot, taken without holding this process: each git process is waited for off the event loop. The
 * caller sees to it that two are never taken at once on one index (the daemon takes one at a time).
 */
export async function snapshotAsync(root: string, options: { stateDir: string; generation?: number; now?: Date; index?: string }): Promise<SnapshotResult> {
  const env = snapshotEnv(options);
  const steps = snapshotSteps(root, options, env);
  for (let step = steps.next(); ; ) {
    if (step.done) return step.value;
    const { args, own } = step.value;
    const ran = await new Promise<GitRan>(done => {
      const child = spawn("git", gitArgs(root, args), { env: own ? env : { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.setEncoding("utf8").on("data", chunk => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", chunk => (err += chunk));
      child.on("error", error => done({ ok: false, out: "", err: error.message }));
      child.on("close", code => done({ ok: code === 0, out: out.trim(), err: err.trim() }));
    });
    step = steps.next(ran);
  }
}
