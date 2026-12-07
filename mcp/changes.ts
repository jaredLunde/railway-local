// What changed in a workspace, read from the workspace's own git by its daemon (design 3.3: branch, commit and
// uncommitted changes are owned by the workspace's repository, in the sandbox). Nothing here looks at a checkout on
// this machine. One request: `POST /git`, which the daemon answers outside the build barrier, so it answers while a
// build is in flight and when one has failed (src/workspace-server.ts `gitFacts`).
import type { Channel, Where } from "./workspace.ts";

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

/** What the daemon recorded when it last ran a check that passed on an unchanged tree (src/workspace-server.ts `verified`). */
export interface DaemonVerified {
  generation: number;
  head: string;
  tree: string;
  clean: boolean;
  uncommitted: string[];
  at: string;
}

/** The sandbox's last real check failed (or passed while the build had failed or the tree moved): any earlier pass is withdrawn, and `verified` is absent. */
export interface DaemonCheckFailed {
  at: string;
  generation: number;
  head: string;
  tree: string;
  failures?: unknown[];
}
/** The record came with the disk: the check ran in the sandbox this one is a copy of (`sandbox`: its id, "" when an old record named none), and no check has run here. */
export interface DaemonVerifiedInSource {
  sandbox: string;
  at: string;
  generation: number;
  head: string;
  tree: string;
}
/** Exactly one of the three, or none when no check ever ran (decision verified-is-the-last-check). Only `verified` lets a ship go. */
export interface CheckStanding {
  verified?: DaemonVerified;
  lastCheckFailed?: DaemonCheckFailed;
  verifiedInSource?: DaemonVerifiedInSource;
}

const second = (iso: string): string => `${iso.slice(0, 19).replace("T", " ")} UTC`;

/**
 * Why a sandbox with no verified record has none, when its daemon says: its last check FAILED (an earlier pass does
 * not count: the last check is the answer), or it is a COPY whose record is its source's (verified there, not here).
 * "" when it has a verified record or no check ever ran. The same sentence in ship's refusal, status, plan and the
 * hand-over note. Pure.
 */
export function lastCheckSaid(standing: CheckStanding | undefined, who = "this sandbox"): string {
  if (!standing || standing.verified) return "";
  const failed = standing.lastCheckFailed;
  if (failed) return `The last check of ${who} FAILED at ${second(failed.at)} (generation ${failed.generation}, commit ${failed.head.slice(0, 8)}): not shippable until one passes. An earlier pass does not count: the last check is the answer. Fix what failed, railway_check, then ship.`;
  const source = standing.verifiedInSource;
  if (source) return `${who[0]!.toUpperCase()}${who.slice(1)} is a copy, and its record is its source's: verified in ${source.sandbox ? `sandbox ${source.sandbox.slice(0, 8)}` : "the sandbox it was copied from (the record names none)"} at ${second(source.at)} (generation ${source.generation}, commit ${source.head.slice(0, 8)}), not here. No check has run in this sandbox, on its own data: run railway_check in this sandbox first, then ship.`;
  return "";
}

export class NoChanges extends Error {}

/** Branch, commit, base, commits since, uncommitted changes and (asked for) the diff of one workspace: ONE request to its daemon. */
export async function changesOf(channel: Channel, options: { diff?: boolean; diffBytes?: number; paths?: string[] } = {}): Promise<Changes & CheckStanding> {
  return changesFrom(await channel.request("/git", { ...(options.diff ? { diff: true } : {}), ...(options.paths?.length ? { paths: options.paths } : {}), ...(options.diffBytes ? { diffBytes: options.diffBytes } : {}) }, { timeoutMs: 30_000 }));
}

/**
 * The same, out of what a daemon said of its repository: the reply of `/git`, or the `git` a check's reply and a
 * `/state` asked with `git` carry beside their own answer (with `where` put in), so those need no request of their
 * own for it. Throws `NoChanges` as `changesOf` does. Pure.
 */
export function changesFrom(said: unknown): Changes & CheckStanding {
  const reply = said as Partial<Changes> & { where: Where; error?: string } & CheckStanding;
  if (reply.error || !reply.head) throw new NoChanges(reply.error ? `${reply.error} (it was brought up before the workspace path), so it has no branch, commits or diff to show.` : "the workspace's repository has no commit yet.");
  return { where: reply.where, branch: reply.branch ?? "", head: reply.head, tree: reply.tree ?? "", ...(reply.base ? { base: reply.base } : {}), ...(reply.seededUncommitted ? { seededUncommitted: true } : {}), commits: reply.commits ?? [], uncommitted: reply.uncommitted ?? [], stat: reply.stat ?? "", ...(reply.diff === undefined ? {} : { diff: reply.diff, ...(reply.diffCut ? { diffCut: true } : {}) }), ...(reply.verified ? { verified: reply.verified } : !reply.verified && reply.lastCheckFailed ? { lastCheckFailed: reply.lastCheckFailed } : !reply.verified && reply.verifiedInSource ? { verifiedInSource: reply.verifiedInSource } : {}) };
}

/** What a `git diff` of one file says changed: from its first hunk on, "" when nothing did (the header names blobs and paths, which say nothing of the content). Pure. */
export const hunksOf = (diff: string | undefined): string => {
  const text = `\n${diff ?? ""}`;
  const at = text.indexOf("\n@@ ");
  return at < 0 ? "" : text.slice(at + 1).trimEnd();
};

/** The one line railway_plan carries when the sandbox's Railway file is not the checkout's (decision client-plans-from-the-checkouts-file). */
export const PLAN_FILE_DIFFERS = "This plan is drawn from the Railway file in your checkout. The sandbox plans from its own copy in the workspace, and that copy differs from yours: what runs there is what railway_status says.";

/**
 * Whether the sandbox's copy of one file differs from the checkout's, with no copy of either sent: each side's diff
 * of that file against the SAME commit (the one the sandbox was seeded from) is compared, and two working trees that
 * differ from one commit in the same way hold the same file. `sandbox` is the daemon's `/git` asked with `diff` and
 * that one path; `checkout` is this machine's diff against the base the daemon named. Undefined when it cannot be
 * told (no base, another base, a diff that was cut, a commit this checkout does not have): nothing is said then. Pure.
 */
export function fileDiffers(sandbox: { base?: string; diff?: string; diffCut?: boolean } | undefined, checkout: { base: string; diff: string } | undefined): boolean | undefined {
  if (!sandbox?.base || sandbox.diff === undefined || sandbox.diffCut || !checkout || checkout.base !== sandbox.base) return undefined;
  return hunksOf(sandbox.diff) !== hunksOf(checkout.diff);
}

/** `changesFrom`, or undefined where it would throw (a repository with no commit, a daemon with none). Pure. */
export function changesGiven(said: unknown): (Changes & CheckStanding) | undefined {
  try {
    return changesFrom(said);
  } catch {
    return undefined;
  }
}

/**
 * How a fork's code stands against the base's, from each one's own repository as its daemon reads it (never from a
 * record on this machine): "same code as base" only when both are at the same tree with nothing uncommitted. Undefined
 * when either one did not answer: nothing is said, not a guess. Pure.
 */
export function codeAgainstBase(base: Pick<Changes, "head" | "tree" | "uncommitted"> | undefined, fork: Pick<Changes, "branch" | "head" | "tree" | "uncommitted"> | undefined): string | undefined {
  if (!base?.head || !fork?.head || !base.tree || !fork.tree) return undefined;
  const dirty = (count: number, where: string): string => (count ? `${count} uncommitted file${count === 1 ? "" : "s"} ${where}` : "");
  const loose = [dirty(fork.uncommitted.length, "here"), dirty(base.uncommitted.length, "in base")].filter(Boolean).join(", ");
  if (fork.tree === base.tree) return loose ? `same commit as base (${fork.head.slice(0, 7)}); ${loose}` : "same code as base";
  return `code differs from base: ${fork.branch ? `${fork.branch} at ` : ""}${fork.head.slice(0, 7)}, base at ${base.head.slice(0, 7)}${loose ? `; ${loose}` : ""}`;
}

/** Two or three lines for a status result: branch and commit, what is committed since the base, what is not. Pure. */
export function describeChanges(changes: Changes & CheckStanding): string {
  const real = changes.seededUncommitted ? changes.commits.slice(0, -1) : changes.commits;
  const listed = (rows: string[], most: number): string => `${rows.slice(0, most).join("; ")}${rows.length > most ? `; and ${rows.length - most} more` : ""}`;
  return [
    `Changes: branch ${changes.branch} at ${changes.head.slice(0, 8)}${changes.base ? `, started from ${changes.base.slice(0, 8)}${changes.seededUncommitted ? " plus the uncommitted work the checkout had then (carried in as one commit)" : ""}` : ""}.`,
    changes.base ? (real.length ? `${real.length} commit${real.length === 1 ? "" : "s"} since: ${listed(real, 5)}.` : "No commit since.") : "",
    changes.uncommitted.length ? `${changes.uncommitted.length} uncommitted change${changes.uncommitted.length === 1 ? "" : "s"}: ${listed(changes.uncommitted.map(entry => `${entry.code.trim() || "?"} ${entry.path}`), 8)}.` : "Nothing uncommitted.",
  ].filter(Boolean).join(" ") + (lastCheckSaid(changes) ? `\n${lastCheckSaid(changes)}` : "");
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
/** A record in this server's shape from where a workspace is now (a fixture for tests; nothing the server writes: only the daemon's own record is one). */
export function verifiedOf(changes: Changes, sandbox: string, now = new Date()): VerifiedRecord {
  return { sandbox, branch: changes.branch, commit: changes.head, tree: changes.tree, base: changes.base ?? "", generation: changes.where.applied, at: now.toISOString(), uncommitted: changes.uncommitted.map(entry => entry.path) };
}

/**
 * The record ship, the production line and the hand-over note go by. The DAEMON's record is the one authority for
 * "verified": every railway_check against a sandbox is run by that sandbox's daemon, whoever asked it and through
 * whichever door, and what the daemon did not run is not a record. When the sandbox answers, its record is the answer,
 * and none is none. This checkout's own file (a copy of the daemon's record, kept when a check passed) is read ONLY
 * when the sandbox cannot be asked (`changes` undefined); `fromFile` says so, and the caller says it to the person. Pure.
 */
export function verifiedForShip(changes: (Changes & CheckStanding) | undefined, sandbox: string, kept: VerifiedRecord | undefined): (VerifiedRecord & { fromFile?: true }) | undefined {
  if (!changes) return kept ? { ...kept, fromFile: true } : undefined;
  const own = changes.verified;
  return own ? { sandbox, branch: changes.branch, commit: own.head, tree: own.tree, base: changes.base ?? "", generation: own.generation, at: own.at, uncommitted: own.uncommitted } : undefined;
}

/** In words: the record was read from this machine's copy because the sandbox did not answer. "" otherwise. Pure. */
export function fromFileSaid(record: { fromFile?: true; at: string; generation: number } | undefined, who: string): string {
  return record?.fromFile ? `${who} could not be asked about its repository, so what was verified is read from this machine's copy of its daemon's record (the check that passed at ${record.at.slice(0, 19).replace("T", " ")} UTC on generation ${record.generation}): it is not the sandbox's own answer now.` : "";
}

