// What changed in a workspace, read from the workspace's own git through its daemon (design 3.3: branch, commit and
// uncommitted changes are owned by the workspace's repository, in the sandbox). Nothing here looks at a checkout on
// this machine.
//
// One request. SEAM(daemon owner): there is no read-only git route yet, so this is a `/run` in the workspace, which
// passes the flush barrier first: while a build is in flight the answer waits for it, and when the newest generation
// failed to build nothing is run and there is no answer (said as such). A `/git` route outside the barrier is asked
// for in docs/speed/mcp.md; when it exists only `changesOf` changes.
import type { Channel, RunReply, Where } from "./workspace.ts";

export interface Changes {
  where: Where;
  branch: string;
  /** HEAD and its tree. */
  head: string;
  tree: string;
  /** The commit the workspace was seeded from (the person's HEAD when the sandbox was created), when the sandbox recorded one. */
  base?: string;
  /** True when the first commit after the base is the person's uncommitted work carried in at the seed. */
  seededUncommitted?: boolean;
  /** Commits since the base, newest first: "abc1234 subject". */
  commits: string[];
  /** Uncommitted changes: git's two status letters and the path. */
  uncommitted: Array<{ code: string; path: string }>;
  /** `git diff --stat` of the working tree against the base (or against HEAD when there is no base). */
  stat: string;
  /** The diff itself, when asked for; cut at `diffBytes`. */
  diff?: string;
  diffCut?: boolean;
}

const SEED_RECORD = "/work/.rlocal/seed.json";

/** The script: plain git, sections marked, nothing written. */
export function changesScript(options: { diff?: boolean; diffBytes?: number; paths?: string[] } = {}): string {
  const paths = (options.paths ?? []).map(path => `'${path.replaceAll("'", `'\\''`)}'`).join(" ");
  return [
    "export GIT_OPTIONAL_LOCKS=0",
    'echo "__branch $(git rev-parse --abbrev-ref HEAD 2>/dev/null)"',
    'echo "__head $(git rev-parse HEAD 2>/dev/null) $(git rev-parse \'HEAD^{tree}\' 2>/dev/null)"',
    // The seed's record is the sandbox's own, and only its own: a fork's disk carries it too, and the base is the same commit.
    `B=$(sed -n 's/.*"head": *"\\([0-9a-f]\\{7,64\\}\\)".*/\\1/p' ${SEED_RECORD} 2>/dev/null | head -1)`,
    'git cat-file -e "$B^{commit}" 2>/dev/null || B=""',
    'echo "__base $B"',
    "echo __commits",
    '[ -n "$B" ] && git log --format="%h %s" -n 50 "$B..HEAD" 2>/dev/null',
    "echo __status",
    "git -c core.quotePath=false status --porcelain=v1 --untracked-files=all 2>/dev/null | head -300",
    "echo __stat",
    `git diff --stat=100 \${B:-HEAD} -- ${paths} 2>/dev/null | tail -60`,
    ...(options.diff ? ["echo __diff", `git diff \${B:-HEAD} -- ${paths} 2>/dev/null | head -c ${Math.max(1000, Math.min(400_000, options.diffBytes ?? 60_000)) + 1}`] : []),
    "echo; echo __end",
  ].join("\n");
}

/** The script's output, taken apart. Undefined when it is not the script's output (the command did not run). Pure. */
export function parseChanges(output: string, where: Where, diffBytes = 60_000): Changes | undefined {
  if (!output.includes("__branch ") || !output.includes("__end")) return undefined;
  const section = (name: string, next: string): string => {
    const from = output.indexOf(`\n${name}\n`);
    if (from < 0) return "";
    // An empty section ends at the very newline that ended its own marker.
    const start = from + name.length + 2;
    const to = output.indexOf(`\n${next}`, start - 1);
    return to < 0 ? output.slice(start) : output.slice(start, Math.max(start, to));
  };
  const line = (name: string): string => new RegExp(`^${name} (.*)$`, "m").exec(output)?.[1]?.trim() ?? "";
  const [head = "", tree = ""] = line("__head").split(" ");
  const base = line("__base");
  const commits = section("__commits", "__status").split("\n").filter(Boolean);
  const diff = output.includes("\n__diff\n") ? section("__diff", "\n__end").replace(/\n$/, "") : undefined;
  return {
    where,
    branch: line("__branch"),
    head,
    tree,
    ...(base ? { base } : {}),
    ...(commits.at(-1)?.endsWith("rlocal: uncommitted at seed") ? { seededUncommitted: true } : {}),
    commits,
    uncommitted: section("__status", "__stat").split("\n").filter(Boolean).map(row => ({ code: row.slice(0, 2), path: unquoted(row.slice(3)) })),
    stat: section("__stat", output.includes("\n__diff\n") ? "__diff" : "\n__end").trimEnd(),
    ...(diff === undefined ? {} : { diff: diff.slice(0, diffBytes), ...(diff.length > diffBytes ? { diffCut: true } : {}) }),
  };
}

/** git quotes a path that holds a space or a quote, C style: the path itself is what is shown. */
function unquoted(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  try {
    return JSON.parse(path) as string;
  } catch {
    return path.slice(1, -1);
  }
}

export class NoChanges extends Error {}

/** Branch, commit, base, commits since, uncommitted changes and the diff of one workspace: ONE request to its daemon. */
export async function changesOf(channel: Channel, options: { diff?: boolean; diffBytes?: number; paths?: string[] } = {}): Promise<Changes> {
  const reply = (await channel.request("/run", { command: changesScript(options), in: { workspace: true }, timeoutSec: 30 }, { timeoutMs: 16 * 60_000 })) as RunReply;
  if (reply.buildFailed) throw new NoChanges(`generation ${reply.buildFailed.generation} failed to build, and until the daemon can answer about git without a build its changes cannot be read through the tools. railway_run cannot run either; railway_read and railway_search still work.`);
  if (!reply.where?.branch) throw new NoChanges("this workspace holds no git repository (it was brought up before the workspace path), so it has no branch, commits or diff to show.");
  const parsed = parseChanges(reply.output ?? "", reply.where, options.diffBytes);
  if (!parsed) throw new NoChanges(`git did not answer in the workspace${reply.running ? " in time" : ""}.`);
  return parsed;
}

/** Two or three lines for a status result: branch and commit, what is committed since the base, what is not. Pure. */
export function describeChanges(changes: Changes): string {
  const real = changes.seededUncommitted ? changes.commits.slice(0, -1) : changes.commits;
  const listed = (rows: string[], most: number): string => `${rows.slice(0, most).join("; ")}${rows.length > most ? `; and ${rows.length - most} more` : ""}`;
  return [
    `Changes: branch ${changes.branch} at ${changes.head.slice(0, 8)}${changes.base ? `, started from ${changes.base.slice(0, 8)}${changes.seededUncommitted ? " plus the uncommitted work the checkout had then (carried in as one commit)" : ""}` : ""}.`,
    changes.base ? (real.length ? `${real.length} commit${real.length === 1 ? "" : "s"} since: ${listed(real, 5)}.` : "No commit since.") : "",
    changes.uncommitted.length ? `${changes.uncommitted.length} uncommitted change${changes.uncommitted.length === 1 ? "" : "s"}: ${listed(changes.uncommitted.map(entry => `${entry.code.trim() || "?"} ${entry.path}`), 8)}.` : "Nothing uncommitted.",
  ].filter(Boolean).join(" ");
}

/** The whole answer of the changes tool: the summary, the stat, and the diff when asked. Pure. */
export function describeDiff(changes: Changes): string {
  return [describeChanges(changes), changes.stat ? `Against ${changes.base ? `the base (${changes.base.slice(0, 8)})` : "HEAD"}, working tree included:\n${changes.stat}` : "No difference from the base.", changes.diff ? `${changes.diff}${changes.diffCut ? "\n(the diff was cut here: name paths to see the rest)" : ""}` : ""].filter(Boolean).join("\n");
}

/** What a check verified, for ship (design 6.5): only a clean tree is a commit that can be pushed as "the verified commit". */
export interface VerifiedRecord {
  sandbox: string;
  branch: string;
  commit: string;
  tree: string;
  base: string;
  generation: number;
  at: string;
  /** Uncommitted paths at the check: the check proved a tree that is not a commit. */
  uncommitted: string[];
}
export function verifiedOf(changes: Changes, sandbox: string, now = new Date()): VerifiedRecord {
  return { sandbox, branch: changes.branch, commit: changes.head, tree: changes.tree, base: changes.base ?? "", generation: changes.where.applied, at: now.toISOString(), uncommitted: changes.uncommitted.map(entry => entry.path) };
}
