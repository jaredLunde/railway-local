// Any sandbox of the environment, by name or id (docs/design/workspace.md 3.3, 6.4): the platform's sandbox id is the
// identity and `Sandbox.name` its name, so a tool call can name a sandbox this checkout never started, and a thread
// that arrives with no record of anything can ask what there is to pick up.
//
// Two halves. Pure: which sandbox a name means, its lineage, and the words. Impure, at the bottom: one query to
// Backboard for the environment's live sandboxes (`liveSandboxes`, src/raildev.ts) and, per sandbox, one request to
// its daemon on the held connection (`connectionTo`, src/connection.ts). No fact about a sandbox is read from this
// checkout except, for a sandbox this checkout did start, the label its fork was given here.
import { connectionTo } from "../src/connection.ts";
import { listCaptures, liveSandboxes } from "../src/raildev.ts";
import { attachById } from "../src/sandbox.ts";
import { lockedWords } from "./workspace.ts";
import type { Channel, Where } from "./workspace.ts";

// ---- pure ------------------------------------------------------------------------------------------------------

/** A sandbox as the platform lists it. */
export interface Listed {
  id: string;
  name?: string | null;
  /** The sandbox it was forked from. */
  sourceSandboxId?: string | null;
  status: string;
  domains?: Array<{ prefix: string; port: number; domain: string }>;
}

/** What a sandbox's own daemon said when asked (`/state`), or why it did not. */
export interface Doing {
  where?: Where & { failed?: { generation: number; service?: string } };
  /** preparing, open, sealing, sealed, closing, failed. */
  lock?: string;
  step?: { n?: number; what?: string; reason?: string };
  /** The daemon could not be asked, in its own words. */
  error?: string;
}

export interface Row extends Listed {
  doing: Doing;
  /** What this checkout calls it, when this checkout made it: "base", or a fork's label. */
  label?: string;
  /** This server's home workspace. */
  home?: boolean;
}

const id8 = (id: string): string => id.slice(0, 8);
/** "name (id8)", or the id8 alone for a sandbox with no name. */
export const nameOf = (sandbox: Pick<Listed, "id" | "name">): string => (sandbox.name ? `${sandbox.name} (${id8(sandbox.id)})` : id8(sandbox.id));

export class NoSuchSandbox extends Error {}

/**
 * The live sandbox a name means: its name, its id, or the first characters of its id when only one starts so. Names
 * are unique among an environment's live sandboxes (the platform keeps them so); a prefix that fits several is
 * refused with the candidates, never guessed. Pure.
 */
export function pick(asked: string, live: Listed[]): Listed {
  const wanted = asked.trim();
  const listing = live.length ? `Running in this environment: ${live.map(nameOf).join(", ")}.` : "No sandbox is running in this environment.";
  if (!wanted) throw new NoSuchSandbox(`sandbox needs a name or an id. ${listing}`);
  const exact = live.find(sandbox => sandbox.id === wanted) ?? live.find(sandbox => sandbox.name === wanted);
  if (exact) return exact;
  const starts = /^[0-9a-f-]{4,}$/i.test(wanted) ? live.filter(sandbox => sandbox.id.startsWith(wanted.toLowerCase())) : [];
  if (starts.length === 1) return starts[0]!;
  if (starts.length > 1) throw new NoSuchSandbox(`"${wanted}" is the start of ${starts.length} sandbox ids (${starts.map(nameOf).join(", ")}). Give the name or more of the id.`);
  throw new NoSuchSandbox(`No running sandbox is named "${wanted}" or has that id. ${listing}`);
}

/** A sandbox's line of descent among the live ones, oldest first, ending with itself. A source that is gone ends the line. Pure. */
export function lineage(live: Listed[], id: string): Listed[] {
  const line: Listed[] = [];
  const seen = new Set<string>();
  for (let at = live.find(sandbox => sandbox.id === id); at && !seen.has(at.id); at = at.sourceSandboxId ? live.find(sandbox => sandbox.id === at!.sourceSandboxId) : undefined) {
    seen.add(at.id);
    line.unshift(at);
  }
  return line;
}

/** "fork of web-ab12 (1f2e3d4c)", "fork of 9a8b7c6d (gone)", or "" for a sandbox that was not forked. Pure. */
export function lineageWords(live: Listed[], sandbox: Listed): string {
  if (!sandbox.sourceSandboxId) return "";
  const line = lineage(live, sandbox.id);
  const source = live.find(candidate => candidate.id === sandbox.sourceSandboxId);
  if (!source) return `fork of ${id8(sandbox.sourceSandboxId)} (gone)`;
  // A fork of a fork: the whole line is said, so the base is never mistaken for the intermediate.
  return line.length > 2 ? `fork of ${nameOf(source)}, in the line ${line.slice(0, -1).map(nameOf).join(" -> ")}` : `fork of ${nameOf(source)}`;
}

/** What a sandbox is doing, from the platform's status and its daemon's own answer. Only what was read is said. Pure. */
export function doingWords(row: Pick<Row, "status" | "doing">): string {
  const { where, lock, step, error } = row.doing;
  if (row.status !== "RUNNING") return `${row.status.toLowerCase()} (the platform's word; it was not asked anything)`;
  // A daemon that answered with its lock is not one that did not answer.
  if (!where && error && /\banswers, but its lock is\b/.test(error)) return `its workspace daemon answers, but ${/answers, but (its lock is [^\n]*?): it did not serve/.exec(error)?.[1] ?? "its lock is not open"}`;
  if (!where) return error ? `its workspace daemon did not answer (${error.split("\n")[0]!.slice(0, 160)})` : "its workspace daemon was not asked";
  const branch = where.branch ? `branch ${where.branch}` : "no branch (it holds no git repository: brought up the old way)";
  const generation =
    where.failed && where.failed.generation >= where.generation
      ? `generation ${where.generation} FAILED to build${where.failed.service ? ` (${where.failed.service})` : ""}; generation ${where.applied} is what runs`
      : where.applied >= where.generation
        ? `generation ${where.generation}, live`
        : `generation ${where.generation} is building; ${where.applied} is live`;
  const state =
    lock === "preparing"
      ? `not ready yet: step ${step?.n ?? 0} (${step?.what ?? "starting"})`
      : lock === "failed"
        ? `FAILED to become ready at step ${step?.n ?? "?"} (${step?.what ?? "?"}${step?.reason ? `: ${step.reason}` : ""}); it can only be destroyed`
        : lock === "sealing" || lock === "sealed"
          ? "sealed for a fork or a save; reads are served, edits and runs wait"
          : lock === "closing"
            ? "being destroyed"
            : "";
  return [branch, generation, state].filter(Boolean).join(", ");
}

/**
 * The environment's sandboxes for a thread that has just arrived: one line each with its name, where it came from,
 * its branch and generation and what it is doing, then the one way to reach any of them. Forks are listed under
 * their source. Pure.
 */
export function describeRows(rows: Row[], options: { inside?: boolean } = {}): string {
  if (rows.length === 0) return "No sandbox is running in this environment.";
  const byId = new Map(rows.map(row => [row.id, row]));
  const depth = (row: Row): number => lineage(rows, row.id).length - 1;
  // Each line of descent together, roots first; a fork whose source is gone stands as a root and says so.
  const ordered: Row[] = [];
  const place = (row: Row): void => {
    ordered.push(row);
    for (const child of rows.filter(candidate => candidate.sourceSandboxId === row.id)) place(child);
  };
  for (const root of rows.filter(row => !row.sourceSandboxId || !byId.has(row.sourceSandboxId))) place(root);
  const lines = ordered.map(row => {
    const marks = [row.home ? "your home" : "", row.label && row.label !== "base" ? `fork "${row.label}" of this checkout` : row.label === "base" ? "started from this checkout" : ""].filter(Boolean).join("; ");
    const from = lineageWords(rows, row);
    return `${"  ".repeat(depth(row) + 1)}${nameOf(row)}${marks ? ` [${marks}]` : ""}: ${[from, doingWords(row)].filter(Boolean).join("; ")}`;
  });
  const example = ordered.find(row => !row.home) ?? ordered[0]!;
  return [
    `${rows.length} sandbox${rows.length === 1 ? " is" : "es are"} running in this environment:`,
    ...lines,
    `Any of them is reached by name with the workspace tools, from any machine: sandbox="${example.name ?? id8(example.id)}" on railway_read, railway_search, railway_list, railway_edit, railway_write, railway_run and railway_status. The code, the data and the results are in the sandbox; nothing has to be on this machine to carry on there.${options.inside ? " From inside a sandbox those calls travel through the client attached on the person's machine." : ""}`,
  ].join("\n");
}

/** A disk the platform holds of a sandbox that is gone (src/raildev.ts `CaptureFacts`). */
export interface Capture {
  key: string;
  createdAt: string;
  expiresAt?: string | null;
  sourceSandboxId?: string | null;
  sourceSandboxName?: string | null;
  teardownPrepare?: string | null;
  volumeMountPaths: string[];
}

/**
 * What to say of a sandbox that is not running any more, by its id or its name: gone; the newest capture or save the
 * platform holds of it (a teardown capture is kept seven days), until when, and whether its own prepare step
 * finished; and that its data is gone unless the disk was saved with data. Pure.
 */
export function goneWords(sandbox: { id?: string; name?: string | null }, captures: Capture[]): string {
  const fits = captures.filter(entry => (sandbox.id && (entry.sourceSandboxId === sandbox.id || entry.key === `teardown.${sandbox.id}`)) || (sandbox.name && entry.sourceSandboxName === sandbox.name)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const capture = fits[0];
  const several = new Set(fits.map(entry => entry.sourceSandboxId ?? entry.key)).size > 1;
  const withData = fits.find(entry => !entry.key.startsWith("teardown.") && entry.volumeMountPaths.length > 0);
  const when = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const who = sandbox.id ? nameOf({ id: sandbox.id, name: sandbox.name }) : String(sandbox.name);
  return [
    `Sandbox ${who} is not running any more (it idled out, or it was destroyed).`,
    capture
      ? `Its disk was ${capture.key.startsWith("teardown.") ? "captured before the teardown" : "saved"} at ${when(capture.createdAt)} as "${capture.key}"${capture.expiresAt ? `, kept until ${when(capture.expiresAt)}` : ""}: the code, the uncommitted changes and the build cache as they were${capture.teardownPrepare && capture.teardownPrepare !== "ok" ? ` (its last snapshot step before the teardown was ${capture.teardownPrepare.replace("_", " ")}: uncommitted files are on the disk as files)` : ""}.${several ? ` ${fits.length} disks of sandboxes of that name are held; this is the newest.` : ""}`
      : "No capture of its disk is listed in the environment (none was taken, or it has expired). What it exported is still in the repository it exported to, as branches rlocal-<id8>/<branch>.",
    capture?.volumeMountPaths.length ? "That disk was saved with its data." : "Its data is gone with it: a sandbox started again gets a fresh fork of the environment's data as it is now.",
    // S7: a save made on purpose (railway_save) carries the data; resume= takes the newest disk, which a teardown capture is, without it.
    withData && withData !== capture ? `A save of it WITH its data exists ("${withData.key}", ${when(withData.createdAt)}): railway_up target="sandbox" template="${withData.key}" brings the data back as it was saved; resume= does not (it takes the newer disk above, on a fresh fork of the data).` : "",
  ].filter(Boolean).join(" ");
}

/**
 * What a named sandbox is to the checkout a call was made from: its base, one of its forks (by the label given
 * here), or a sandbox it did not start. Pure.
 */
export type Aim = { kind: "base" } | { kind: "fork"; label: string } | { kind: "other" };
export function aimOf(sandbox: Pick<Listed, "id">, saved: { id?: string; forks?: Array<{ id: string; label: string }> } | undefined): Aim {
  if (saved?.id === sandbox.id) return { kind: "base" };
  const fork = saved?.forks?.find(candidate => candidate.id === sandbox.id);
  return fork ? { kind: "fork", label: fork.label } : { kind: "other" };
}

/** Tools that read one sandbox and so reach any sandbox of the environment, and tools that act through this checkout's record of its base and forks. */
/**
 * The public addresses of a sandbox as the platform lists them, in the shape the page requests take: one per domain,
 * named by the domain's prefix (the service's key in the project that made the sandbox). This is how a sandbox this
 * directory has no record of can still have its pages requested: the platform's listing names its addresses. Pure.
 */
export function previewsOfDomains(domains: Listed["domains"]): Array<{ name: string; url: string }> {
  return (domains ?? []).filter(domain => domain && typeof domain.domain === "string" && domain.domain).map(domain => ({ name: String(domain.prefix ?? ""), url: `https://${domain.domain}` }));
}

/**
 * The pages that belong to a check: a public address belongs only if its service is in the sandbox's slice. `feed` is
 * the sandbox's own state document (its `slice.off` and the services it marks off name what was left out by design);
 * undefined when it could not be read, and then nothing is known (`known: false`) and nothing is dropped. An address
 * whose prefix names no service at all (the panel's own) stays. Pure.
 */
export function pagesInSlice(previews: Array<{ name: string; url: string }>, feed: { slice?: { off?: string[] }; services?: Array<{ name?: string; key?: string; state?: string }> } | undefined): { previews: Array<{ name: string; url: string }>; out: string[]; known: boolean } {
  if (!feed) return { previews, out: [], known: false };
  const plain = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const off = new Set<string>();
  for (const name of feed.slice?.off ?? []) off.add(plain(String(name)));
  for (const service of feed.services ?? []) if (service?.state === "off") for (const name of [service.name, service.key]) if (name) off.add(plain(String(name)));
  const out = previews.filter(preview => off.has(plain(preview.name)));
  return { previews: previews.filter(preview => !off.has(plain(preview.name))), out: out.map(preview => preview.name), known: true };
}

/** The one line that lists what a check left out because the sandbox does not run it. "" when nothing was. Pure. */
export function notInSandboxLine(out: string[]): string {
  return out.length ? `Not in this sandbox (left out of its slice by design, so ${out.length === 1 ? "its address was" : "their addresses were"} not requested and ${out.length === 1 ? "is" : "are"} no failure): ${out.join(", ")}.` : "";
}

/** railway_fork given `sandbox=` that the by-name step did not resolve to this directory's own base: said, never a fork of the home in silence. Pure. */
export function forkNamedRefusal(asked: string, inside: boolean): string {
  return [
    `Nothing was forked. You named sandbox "${asked}", but railway_fork does not take a sandbox by name: it forks ${inside ? "the sandbox you are in" : "the sandbox this directory records as its own (its home)"}, and forking that because another was named would be a fork of the wrong thing.`,
    `To fork ${inside ? "the one you are in" : "this directory's own"}, call railway_fork without sandbox. To fork "${asked}": railway_up target="sandbox" resume="${asked}" in a directory that has no sandbox of its own points that directory at it without restarting it, and railway_fork there forks it; or an agent working inside "${asked}" calls railway_fork itself. There is no way to fork a named sandbox in one call from here.`,
  ].join(" ");
}

export const READS_ANY = new Set(["railway_logs", "railway_env", "railway_show"]);
export const ACTS_ON_OWN = new Set(["railway_save", "railway_fork", "railway_sweep", "railway_down"]);

/**
 * `sandbox=` on the tools that are not the six: the arguments the tool's own handler takes (no `sandbox`; `fork` set
 * for a fork of this checkout), or `other` when the handler cannot be used because the sandbox was not started here,
 * or a refusal in words. Nothing is guessed: a tool that acts through this checkout's record says so of a sandbox
 * that is not in it, and how to bring it in. Pure.
 */
export function namedArguments(tool: string, args: Record<string, unknown>, sandbox: Pick<Listed, "id" | "name">, aim: Aim): { args: Record<string, unknown> } | { other: true } | { refusal: string } {
  const { sandbox: _named, ...rest } = args;
  if (typeof args.fork === "string" && args.fork.trim()) return { refusal: "Give sandbox (any sandbox of the environment, by its name or id) or fork (a fork of your home, by its label), not both. Nothing was changed." };
  const who = nameOf(sandbox);
  // After a keep, calls that name no fork follow home to the kept one: the base is then said outright, on the tools that follow home.
  if (aim.kind === "base") return { args: ACTS_ON_OWN.has(tool) && tool !== "railway_save" ? rest : { ...rest, fork: "base" } };
  if (aim.kind === "fork") {
    if (tool === "railway_fork" || tool === "railway_sweep") return { refusal: `Sandbox ${who} is fork "${aim.label}" of your sandbox, and ${tool} works from the base: forks are made of the base, and a sweep runs in the base's forks. Leave sandbox out. Nothing was changed.` };
    return { args: { ...rest, fork: aim.label } };
  }
  if (READS_ANY.has(tool)) return { other: true };
  return { refusal: `Sandbox ${who} is running, but it was not started from this directory, and ${tool} acts through this directory's own record of its sandbox and forks. railway_up target="sandbox" resume="${sandbox.name ?? sandbox.id}" points this directory at it without restarting it; then call ${tool} again. Reading, editing, running, checking, its logs and its variables need none of that: name it with sandbox= on those. Nothing was changed.` };
}

/**
 * Where a sandbox's workspace is inside it. A sandbox this checkout started is where this checkout put it; any other
 * says so itself, in the record its seed left on its disk (the client's `attachById`, since the id is already held: one read through the Files
 * API, kept for the life of this process, since a workspace does not move). Never assumed from this checkout's name.
 */
type Locate = (environment: string, id: string) => Promise<string>;
const LOCATE_MS = 8000;
// By id: the caller has just listed the environment's sandboxes or was handed one, so the platform's list is not asked again (it was, once per sandbox: 0.5 s each).
const locateById: Locate = async (environment, id) => (await attachById(environment, id)).target.projectDir;
let locate: Locate = locateById;
export const setLocate = (next: Locate | undefined): void => void ((locate = next ?? locateById), located.clear());
const located = new Map<string, Promise<string>>();
export function projectDirOf(environment: string, id: string, own?: string, fallback?: string, withinMs = LOCATE_MS): Promise<string> {
  if (own) return Promise.resolve(own);
  // A sandbox with no seed record (brought up before the workspace path) says nothing: the caller's own project is then the only candidate.
  // The same when it does not say within LOCATE_MS (measured: 6 s the first time, under 2 s after): a listing is not held up by one sandbox that is slow to read; the answer is kept when it arrives and used by the next call.
  if (fallback) return Promise.race([projectDirOf(environment, id).catch(() => fallback), new Promise<string>(resolve => setTimeout(() => resolve(fallback), withinMs).unref?.())]);
  let found = located.get(id);
  if (!found) {
    found = locate(environment, id);
    located.set(id, found);
    found.catch(() => located.get(id) === found && located.delete(id));
  }
  return found;
}

// ---- reaching one --------------------------------------------------------------------------------------------------

/** The daemon's answer as a tool result needs it: the reply, or an error in words. A refusal is never returned as a reply. */
function answerOf(route: string, answer: { status: number; reply: unknown }, who: string): unknown {
  const said = (answer.reply as { error?: unknown } | null)?.error;
  // The relay's own 503 (no daemon on the other side of it) is told apart from the daemon's (not ready, failed): the daemon's carries its lock.
  if (answer.status === 503 && (answer.reply as { lock?: unknown } | null)?.lock === undefined) throw new Error(`No workspace daemon answers in sandbox ${who}. It is started by the bring-up (railway_up); a sandbox brought up before the workspace path has none.`);
  // A daemon that answers and does not serve (its lock is not open) is said as that, never as silent or as a bare refusal.
  const locked = answer.status !== 200 ? lockedWords(`in sandbox ${who}`, route, answer.reply) : undefined;
  if (locked) throw new Error(locked);
  if (answer.status !== 200) throw new Error(`Sandbox ${who} refused ${route}${said ? `: ${String(said).slice(0, 400)}` : ` (${answer.status}): ${JSON.stringify(answer.reply).slice(0, 300)}`}`);
  return answer.reply;
}

/**
 * The channel to one sandbox's daemon: one request, one round trip on the connection held to it. The daemon knows its
 * own id; the name is the platform's and the fork's label is this checkout's, so those two are added to `where` here.
 */
export function channelOf(target: { sandboxId: string; environmentId: string; projectDir: string }, known: { name?: string | null; fork?: string } = {}, before: () => Promise<void> = async () => {}): Channel & { sandboxId: string } {
  const who = known.name ? `${known.name} (${id8(target.sandboxId)})` : id8(target.sandboxId);
  return {
    sandboxId: target.sandboxId,
    async request(route, body, options) {
      await before();
      const reply = answerOf(route, await connectionTo(target).request(route, body, { ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) }), who) as { where?: Where } | null;
      if (reply?.where) reply.where = { ...reply.where, sandbox: { id: target.sandboxId, ...(known.name ? { name: known.name } : reply.where.sandbox?.name ? { name: reply.where.sandbox.name } : {}) }, ...(known.fork && !reply.where.fork ? { fork: known.fork } : {}) };
      return reply;
    },
  };
}

/** The environment's live sandboxes, asked of the platform at most once every two seconds per environment. */
const asked = new Map<string, { at: number; list: Promise<Listed[]> }>();
export function liveIn(environment: string, maxAgeMs = 2000): Promise<Listed[]> {
  const held = asked.get(environment);
  if (held && Date.now() - held.at < maxAgeMs) return held.list;
  const list = liveSandboxes(environment);
  asked.set(environment, { at: Date.now(), list });
  list.catch(() => asked.get(environment)?.list === list && asked.delete(environment));
  return list;
}
export const forgetLive = (): void => asked.clear();

/** Asks each running sandbox's daemon what it is doing, all at once: a sandbox that does not answer in time is listed with why, never left out. */
export async function survey(live: Listed[], environment: string, ownProjectDir: string, options: { timeoutMs?: number; locateMs?: number; labels?: Record<string, string>; home?: string; timed?: (row: { id: string; locateMs: number; stateMs?: number }) => void; state?: (sandbox: Listed, projectDir: string, timeoutMs: number) => Promise<unknown> } = {}): Promise<Row[]> {
  const stateMs = options.timeoutMs ?? 12_000;
  const locateMs = options.locateMs ?? LOCATE_MS;
  const ask = options.state ?? ((sandbox: Listed, projectDir: string, timeoutMs: number) => channelOf({ sandboxId: sandbox.id, environmentId: environment, projectDir }, { name: sandbox.name ?? undefined }).request("/state", {}, { timeoutMs }));
  return Promise.all(
    live.map(async (sandbox): Promise<Row> => {
      const marks = { ...(options.labels?.[sandbox.id] ? { label: options.labels[sandbox.id]! } : {}), ...(options.home === sandbox.id ? { home: true } : {}) };
      if (sandbox.status !== "RUNNING") return { ...sandbox, ...marks, doing: {} };
      // Each sandbox has its own time, whatever the read or the connection does with theirs: one that does not answer in
      // it is a row that says so, by name, and never holds the others' answers back or drops out of the list.
      const silent = new Promise<Row>(resolve => setTimeout(() => resolve({ ...sandbox, ...marks, doing: { error: `no answer within ${Math.round((locateMs + stateMs) / 1000)} s` } }), locateMs + stateMs).unref?.());
      return Promise.race([row(sandbox, marks), silent]);
    }),
  );
  async function row(sandbox: Listed, marks: { label?: string; home?: boolean }): Promise<Row> {
    {
      const began = Date.now();
      let tookLocate = 0;
      try {
        type State = { where: Where; lock?: string; step?: Doing["step"] };
        const said = (state: State): Row => ({ ...sandbox, ...marks, doing: { where: state.where, ...(state.lock ? { lock: state.lock } : {}), ...(state.step ? { step: state.step } : {}) } });
        // A sandbox this checkout started is where this checkout put it; any other says where its workspace is.
        const own = options.labels?.[sandbox.id] ? ownProjectDir : undefined;
        const locating = projectDirOf(environment, sandbox.id, own, ownProjectDir, locateMs);
        // The read that locates another's workspace and the question to its daemon are asked AT ONCE, the question at
        // the directory a sandbox of this project has (measured: a server's first listing waited the read's whole 3 s
        // for every sandbox, then 2 to 3.4 s for each daemon's first answer, one after the other: 7.1 of a 7.3 s status).
        // A daemon that answers there is that sandbox's own, whatever the read says later; one that does not is asked
        // again only where the read says its workspace is, when that is somewhere else. The read is kept for later calls.
        // Its bound is the row's whole time (nothing is waited for before it now): a daemon's first answer on a new
        // connection took up to 3.7 s by itself, and over 4 s once with the read going beside it.
        const guessed = own ? undefined : ask(sandbox, ownProjectDir, locateMs + stateMs).then(state => ({ state: state as State }), (error: unknown) => ({ error }));
        const first = guessed ? await guessed : undefined;
        if (first && "state" in first) {
          options.timed?.({ id: sandbox.id, locateMs: 0, stateMs: Date.now() - began });
          return said(first.state);
        }
        const projectDir = await locating;
        tookLocate = Date.now() - began;
        if (first && projectDir === ownProjectDir) throw first.error;
        const state = (await ask(sandbox, projectDir, stateMs)) as State;
        options.timed?.({ id: sandbox.id, locateMs: tookLocate, stateMs: Date.now() - began - tookLocate });
        return said(state);
      } catch (error) {
        options.timed?.({ id: sandbox.id, locateMs: tookLocate || Date.now() - began });
        return { ...sandbox, ...marks, doing: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
  }
}

/** The captures and saves the environment holds, for what to say of a sandbox that is gone. Empty when the platform cannot say. */
export const capturesIn = (environment: string): Promise<Capture[]> => listCaptures(environment).catch(() => []);
