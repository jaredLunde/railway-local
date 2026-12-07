// The probe's MCP server (docs/design/workspace.md 7.3 item 4, build step 2). A PROTOTYPE, in
// test/: the real `railway-dev` server (mcp/server.ts, imported and not edited) with the model
// corrected around it.
//
// SUPERSEDED, and not expected to work on the product as it is now. It was written when the real
// server uploaded a local tree and left /work/<project> to this file: it seeds its own repository
// there and runs its own helper. The product now does both itself on every railway_up (its seed,
// its daemon, its six workspace tools), so under this server two seeds and two builders would meet
// in one directory. What it proved is proved on the product by `test/probe/s1.ts --server product`.
// It is kept only because test/probe/s1.ts (its default --server) and test/probe/smoke.ts still
// name it; retire it with them.
//
//   - The code lives in the sandbox as a git repository at /work/<project>. After the sandbox's
//     first READY this server seeds that repository from a `git bundle` of the seed checkout
//     (test/probe/workspace.ts) and starts the helper (test/probe/helper.cjs) over one held-open
//     exec stream (test/probe/stream.ts).
//   - Six workspace tools act there, one round trip each: railway_read, railway_write,
//     railway_edit, railway_search, railway_list, railway_run.
//   - The lifecycle tools are the real ones: railway_plan, railway_up, railway_status,
//     railway_check, railway_show, railway_logs, railway_env, railway_down. The real server is
//     pointed at the seed checkout (PROBE_SEED) and runs with RLOCAL_NO_WATCH=1, so no follower
//     ever syncs a local file into the sandbox. status, check and logs pass the helper's barrier
//     first; a railway_up after the workspace exists is answered by the helper (apply and wait)
//     and never reaches the old sync.
//   - Every result of a tool that touches the sandbox begins with where it acted; status, run and
//     check carry a plain note when a local project file changed during the session.
//   - Nothing blocks or intercepts the host's own tools.
//
// Environment: PROBE_SEED (the checkout the sandbox is seeded from; default: the working
// directory), PROBE_LOCAL (the local copy of the project the host sits in, if any; its changes are
// what the note reports), PROBE_TRACE (a JSONL file: one line per tool call and per helper event),
// PROBE_WORDING (the round of wording: 1, 2 or 3; test/probe/wording.ts).
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HelperStream } from "./stream.ts";
import type { HelperEvent } from "./stream.ts";
import { WORKSPACE_TOOLS, describeLifecycle, homeLine, instructions, localNote, skillText, whereLine } from "./wording.ts";
import { seedWorkspace } from "./workspace.ts";

const SEED = resolve(process.env.PROBE_SEED || process.cwd());
const LOCAL = process.env.PROBE_LOCAL ? resolve(process.env.PROBE_LOCAL) : undefined;
const ROUND = Number(process.env.PROBE_WORDING || 1);
process.env.RAILWAY_MCP_CWD = SEED;
process.env.RLOCAL_NO_WATCH = "1";

// Imported after the environment is set: mcp/server.ts reads RAILWAY_MCP_CWD when it loads.
const real = await import("../../mcp/server.ts");
const remote = await import("../../mcp/remote.ts");

function trace(entry: Record<string, unknown>): void {
  if (!process.env.PROBE_TRACE) return;
  try {
    appendFileSync(process.env.PROBE_TRACE, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  } catch {
    // Tracing never breaks a call.
  }
}

// ---- the workspace: seeded once, then one held stream ------------------------------------------

interface Workspace {
  sandbox: string;
  environment: string;
  branch: string;
  dir: string;
  stream: HelperStream;
  /** What the helper last said. */
  generation: number;
  applied: number;
  building: number | null;
  failed: { generation: number; tail: string } | null;
  seedMs: number;
}
let workspace: Workspace | undefined;
let attaching: Promise<Workspace | undefined> | undefined;
let lastApplied: { generation: number; ms: number; summary: string } | undefined;

function onEvent(event: HelperEvent): void {
  trace({ helper: event.event, generation: event.generation, ms: event.ms, summary: event.summary, why: event.why, files: event.files });
  if (!workspace) return;
  if (event.event === "applied" && typeof event.generation === "number") {
    workspace.applied = Math.max(workspace.applied, event.generation);
    lastApplied = { generation: event.generation, ms: event.ms ?? 0, summary: event.summary ?? "" };
  }
  if (event.event === "generation" && typeof event.generation === "number") workspace.generation = Math.max(workspace.generation, event.generation);
}

function note(reply: any): void {
  if (!workspace || typeof reply?.generation !== "number") return;
  workspace.generation = reply.generation;
  workspace.applied = reply.applied;
  workspace.building = reply.building;
  workspace.failed = reply.failed;
  workspace.branch = reply.branch;
}

/** The sandbox this seed checkout's project runs in, when it is up. */
function sandboxRecord(): { id: string; environment: string } | undefined {
  try {
    const site = remote.siteFor({ cwd: SEED } as never);
    const saved = remote.record(site);
    return saved?.id ? { id: saved.id, environment: String(saved.environment ?? process.env.RLOCAL_RAILWAY_ENVIRONMENT ?? "") } : undefined;
  } catch {
    return undefined;
  }
}

async function attach(): Promise<Workspace | undefined> {
  if (workspace && !workspace.stream.closed) return workspace;
  attaching ??= (async () => {
    const record = sandboxRecord();
    if (!record) return undefined;
    const began = Date.now();
    await remote.connect();
    const site = remote.siteFor({ cwd: SEED } as never);
    const seeded = await seedWorkspace({ seed: SEED, slug: site.slug, sandbox: record.id, environment: record.environment, project: process.env.RLOCAL_RAILWAY_PROJECT });
    const seedMs = Date.now() - began;
    const stream = await HelperStream.open(record.environment, record.id, seeded.helperCommand, onEvent);
    const hello = await stream.call<any>({ op: "hello" });
    workspace = { sandbox: record.id, environment: record.environment, branch: hello.branch, dir: seeded.dir, stream, generation: hello.generation, applied: hello.applied, building: hello.building, failed: hello.failed, seedMs };
    trace({ attached: record.id, branch: hello.branch, seedMs, streamOpenMs: stream.openMs, seededCommit: seeded.commit, bundleBytes: seeded.bundleBytes, fresh: seeded.fresh, rg: hello.rg });
    baseline();
    return workspace;
  })().finally(() => (attaching = undefined));
  return attaching;
}

// ---- the local copy: a baseline at attach, compared after every call (7.3 item 3) ----------------

let base: Map<string, string> | undefined;
function localState(): Map<string, string> | undefined {
  if (!LOCAL || !existsSync(join(LOCAL, ".git"))) return undefined;
  const status = spawnSync("git", ["-C", LOCAL, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
  if (status.status !== 0) return undefined;
  const state = new Map<string, string>();
  state.set("HEAD", spawnSync("git", ["-C", LOCAL, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim());
  for (const line of status.stdout.split("\n").filter(Boolean)) {
    const file = line.slice(3).replace(/^"|"$/g, "");
    let hash = "gone";
    try {
      hash = createHash("sha256").update(readFileSync(join(LOCAL, file))).digest("hex").slice(0, 12);
    } catch {
      // Deleted.
    }
    state.set(file, hash);
  }
  return state;
}
function baseline(): void {
  base ??= localState();
}
/** Project files changed on this machine since the baseline. */
function localChanges(): string[] {
  if (!base) {
    baseline();
    return [];
  }
  const now = localState();
  if (!now) return [];
  const changed: string[] = [];
  for (const [file, hash] of now) if (file !== "HEAD" && base.get(file) !== hash) changed.push(file);
  for (const file of base.keys()) if (file !== "HEAD" && !now.has(file)) changed.push(file);
  if (now.get("HEAD") !== base.get("HEAD")) {
    const committed = spawnSync("git", ["-C", LOCAL!, "diff", "--name-only", base.get("HEAD")!, now.get("HEAD")!], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    changed.push(...committed);
  }
  return [...new Set(changed)].sort();
}

// ---- results ---------------------------------------------------------------------------------------

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}
const text = (body: string, isError = false): ToolResult => ({ content: [{ type: "text", text: body }], ...(isError ? { isError: true } : {}) });

const head = (): string => (workspace ? whereLine({ sandbox: workspace.sandbox, branch: workspace.branch, generation: workspace.generation, applied: workspace.applied, building: workspace.building, failed: workspace.failed, lastApplied }) : "");

/**
 * The old model's words for where the code is, where the real server still says them. Since the workspace became the only
 * path (decision workspace-is-the-only-path) the real server no longer says most of what this list once rewrote: the
 * follower's lines, "syncing your working tree" and the stage label "Sync working tree" are gone from mcp/ (the stage is
 * "Prepare sandbox" now, which needs no rewording), so their entries are gone from here. What is left is still in
 * mcp/server.ts (the plan's two sentences).
 */
const REWORDED: Array<[RegExp, string]> = [
  [/railway_up would sync your working tree into the existing sandbox ([0-9a-f-]+) and rebuild what changed\./g, "It runs in sandbox $1; the code is edited there with the workspace tools."],
  [/sync your working tree in and build there/g, "bring the code in and build there"],
  [/ Code services rebuild from the working tree on every railway_up\./g, ""],
];
function reword<T>(value: T): T {
  if (typeof value === "string") {
    let out: string = value;
    for (const [pattern, replacement] of REWORDED) out = out.replace(pattern, replacement);
    // The seed checkout is the client's own business: its path is not something the agent is shown.
    if (!LOCAL || SEED !== LOCAL) out = out.replaceAll(SEED, "(the workspace)");
    return out as T;
  }
  if (Array.isArray(value)) return value.map(reword) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, reword(entry)])) as T;
  return value;
}

/** Puts lines before (and a note after) the real server's result, in the text and in the summary the view's data carries. */
function frame(output: ToolResult, before: string[], after: string[] = []): ToolResult {
  const wrap = (body: string): string => [...before.filter(Boolean), body, ...after.filter(Boolean)].join("\n");
  const first = output.content[0];
  return {
    ...output,
    content: first ? [{ type: "text", text: wrap(first.text) }, ...output.content.slice(1)] : [{ type: "text", text: wrap("") }],
    ...(output.structuredContent ? { structuredContent: { ...output.structuredContent, summary: wrap(String(output.structuredContent.summary ?? "")) } } : {}),
  };
}

const NOT_YET = `There is no workspace yet. The code lives in a Railway sandbox, which has to be up first: call railway_up target="sandbox" (with the slice and the data the job needs), then railway_status once; when it says READY the workspace is there and these tools work in it.`;

// ---- the six workspace tools ----------------------------------------------------------------------

type Call = { roundTrips: number; helperMs: number };

async function ask(call: Call, request: Record<string, unknown>, timeoutMs?: number): Promise<any> {
  const began = performance.now();
  const reply = await workspace!.stream.call<any>(request, timeoutMs);
  call.roundTrips += 1;
  call.helperMs += Math.round(performance.now() - began);
  note(reply);
  return reply;
}

function describeEdit(reply: any): string {
  if (reply.refused) {
    const refused = reply.refused;
    const nearest = refused.nearest ? `\nThe file's nearest text, exactly as it is (lines ${refused.nearest.from} to ${refused.nearest.from + refused.nearest.lines.length - 1}); copy old from it:\n${numbered(refused.nearest.lines.join("\n"), refused.nearest.from)}` : "";
    return `REFUSED, nothing was changed (all or none). Operation ${refused.index + 1} (${refused.op} ${refused.path}): ${refused.why}.${refused.currentHash ? ` The file's hash is now ${refused.currentHash}.` : ""}${nearest}`;
  }
  const files = (reply.files as Array<{ path: string; hash?: string; bytes?: number; deleted?: boolean }>).map(file => (file.deleted ? `  ${file.path}: deleted` : `  ${file.path}: ${file.bytes} bytes, hash ${file.hash}`));
  if (reply.unchanged) return ["Nothing changed: the files already had exactly this content.", ...files].join("\n");
  return [`Changed in the workspace: generation ${reply.produced}. Its rebuild has started in the sandbox; railway_run, railway_check and railway_status wait for it by themselves and say which generation they saw.`, ...files].join("\n");
}

const WORKSPACE: Record<string, (args: any, call: Call) => Promise<string>> = {
  async railway_read(args, call) {
    const files = (Array.isArray(args.files) ? args.files : [args.files ?? args.path]).filter(Boolean);
    const reply = await ask(call, { op: "read", files });
    const parts = (reply.files as any[]).map(file => (file.error ? `--- ${file.path}: ${file.error}` : `--- ${file.path} (hash ${file.hash}, lines ${file.start}-${file.end} of ${file.lines})\n${numbered(file.content, file.start)}`));
    return [head(), ...parts].join("\n");
  },
  async railway_write(args, call) {
    const files = (Array.isArray(args.files) ? args.files : [{ path: args.path, content: args.content, hash: args.hash }]).filter((file: any) => file?.path);
    const reply = await ask(call, { op: "edit", nearest: ROUND >= 2, operations: files.map((file: any) => ({ op: "write", path: file.path, content: file.content, ...(file.hash ? { hash: file.hash } : {}) })) });
    return [head(), describeEdit(reply)].join("\n");
  },
  async railway_edit(args, call) {
    const operations = (Array.isArray(args.edits) ? args.edits : [args]).map((edit: any) => ({ op: edit.op ?? (edit.old !== undefined ? "replace" : edit.to ? "rename" : edit.content !== undefined ? "write" : "replace"), path: edit.path, old: edit.old, new: edit.new, all: edit.all, content: edit.content, to: edit.to, ...(edit.hash ? { hash: edit.hash } : {}) }));
    const reply = await ask(call, { op: "edit", nearest: ROUND >= 2, operations });
    return [head(), describeEdit(reply)].join("\n");
  },
  async railway_search(args, call) {
    const reply = await ask(call, { op: "search", pattern: args.pattern, globs: args.globs, context: args.context, fixed: args.fixed, ignore_case: args.ignore_case });
    return [head(), reply.error ? `search failed: ${reply.error}` : `${reply.matches} matching line(s)${reply.matches ? ", with context:" : "."}`, reply.text].filter(Boolean).join("\n");
  },
  async railway_list(args, call) {
    const reply = await ask(call, { op: "list", path: args.path, depth: args.depth });
    if (reply.error) return [head(), `list failed: ${reply.error}`].join("\n");
    return [head(), ...(reply.entries as any[]).map(entry => (entry.type === "dir" ? entry.path : `${entry.path}  ${entry.size} B`)), reply.more ? `… and ${reply.more} more` : ""].filter(Boolean).join("\n");
  },
  async railway_run(args, call) {
    const place = String(args.service ?? args.where ?? "workspace");
    const operations = Array.isArray(args.edits) ? args.edits.map((edit: any) => ({ op: edit.op ?? (edit.old !== undefined ? "replace" : "write"), path: edit.path, old: edit.old, new: edit.new, all: edit.all, content: edit.content, to: edit.to, ...(edit.hash ? { hash: edit.hash } : {}) })) : undefined;
    const seconds = Math.max(1, Math.min(900, Number(args.timeout_seconds) || 120));
    const reply = await ask(call, { op: "run", command: args.command, where: place, timeout_seconds: seconds, nearest: ROUND >= 2, ...(operations ? { operations } : {}) }, (seconds + 960) * 1000);
    const lines = [head()];
    if (reply.edited) lines.push(describeEdit(reply.edited));
    if (reply.notRun) lines.push(`NOT RUN: ${reply.notRun}.`, reply.barrier?.failed ? `The build's last lines:\n${reply.barrier.failed.tail}` : "");
    else {
      lines.push(`Ran in ${place === "workspace" ? "the workspace directory" : `the ${place} service's container`}, on generation ${reply.ranOn} (applied${reply.barrier?.waitedMs > 300 ? `; waited ${(reply.barrier.waitedMs / 1000).toFixed(1)} s for its build` : ""}): exit ${reply.exit} in ${(reply.ms / 1000).toFixed(1)} s.`);
      if (reply.barrier?.timedOut) lines.push(`Note: generation ${reply.generation} was still building when the wait ran out, so this ran on generation ${reply.ranOn}, an OLDER build.`);
      if (reply.produced) lines.push(`The command changed files in the workspace: generation ${reply.produced}; its rebuild has started.`);
      lines.push(reply.output?.trim() ? reply.output.replace(/\n+$/, "") : "(no output)");
    }
    const changed = localChanges();
    if (changed.length) lines.push(localNote(changed, ROUND));
    return lines.filter(Boolean).join("\n");
  },
};

function numbered(content: string, start: number): string {
  const lines = content.split("\n");
  const width = String(start + lines.length - 1).length;
  return lines.map((line, index) => `${String(start + index).padStart(width)}  ${line}`).join("\n");
}

// ---- the lifecycle tools: the real ones, with the model corrected around them ----------------------

const BARRIER = new Set(["railway_status", "railway_check", "railway_logs"]);
const NOTED = new Set(["railway_status", "railway_check"]);
const KEPT = ["railway_plan", "railway_up", "railway_status", "railway_check", "railway_show", "railway_logs", "railway_env", "railway_down"];

async function lifecycle(name: string, input: Record<string, unknown>, call: Call, notify?: (message: string) => void): Promise<ToolResult> {
  const args: Record<string, unknown> = { ...input, cwd: SEED };
  delete args.instance;
  const fromView = args.view === true || args.forks === true;
  // Once the workspace exists, railway_up never reaches the old sync: the code in the sandbox is the truth.
  if (name === "railway_up" && sandboxRecord()) {
    const ws = await attach().catch(() => undefined);
    if (ws) {
      const reply = await ask(call, { op: "apply", force: true, timeout_seconds: 900 }, 960_000);
      const failed = reply.barrier?.failed;
      return text([head(), failed ? `The build of generation ${failed.generation} FAILED:\n${failed.tail}` : `Already up in this sandbox; nothing is copied from this machine. The workspace as it is now (generation ${reply.generation}) is built and applied. An edit made with the workspace tools is rebuilt by itself: there is no need to call railway_up after one. (The slice and the data were chosen when the sandbox was created; this prototype cannot change them afterwards.)`].join("\n"));
    }
  }
  let barrier: any;
  if (!fromView && BARRIER.has(name) && workspace && !workspace.stream.closed) {
    const seconds = name === "railway_status" && typeof args.wait_seconds === "number" ? Math.max(0, args.wait_seconds) : 900;
    barrier = (await ask(call, { op: "wait", timeout_seconds: seconds }, (seconds + 60) * 1000)).barrier;
  }
  let output = reword((await real.callTool(name, args, notify)) as ToolResult);
  if (fromView) return output;
  // The sandbox's first READY: make the workspace (seed the repository, start the helper).
  if (name === "railway_status" && !workspace && /: READY\./.test(output.content[0]?.text ?? "")) {
    notify?.("seeding the workspace: the repository, on its own branch");
    await attach().catch(error => {
      trace({ attachFailed: String(error?.message ?? error) });
      output = frame(output, [], [`The workspace could not be prepared in the sandbox: ${String(error?.message ?? error)}. Call railway_status again.`]);
    });
  }
  if (name === "railway_down" && args.destroy === true && workspace) {
    workspace.stream.close();
    workspace = undefined;
  }
  if (!workspace) return output;
  const before = name === "railway_status" ? [homeLine({ sandbox: workspace.sandbox, branch: workspace.branch, generation: workspace.generation, applied: workspace.applied, building: workspace.building, failed: workspace.failed }, ROUND), head()] : [head()];
  if (barrier?.failed) before.push(`The build of generation ${barrier.failed.generation} FAILED, so what runs is generation ${workspace.applied}. Its last lines:\n${barrier.failed.tail}`);
  else if (barrier?.timedOut) before.push(`Generation ${workspace.generation} is still building; what follows describes generation ${workspace.applied}.`);
  else if (barrier?.waitedMs > 300) before.push(`Waited ${(barrier.waitedMs / 1000).toFixed(1)} s for generation ${workspace.generation} to be built and applied before looking.`);
  const after: string[] = [];
  if (NOTED.has(name)) {
    const changed = localChanges();
    if (changed.length) after.push(localNote(changed, ROUND));
  }
  return frame(output, before, after);
}

// ---- the server -------------------------------------------------------------------------------------

const server = real.createServer();
const internals = server as unknown as { _requestHandlers: Map<string, (request: any, extra: any) => Promise<any>>; _instructions?: string };

const realTools = ((await internals._requestHandlers.get("tools/list")!({ method: "tools/list", params: {} }, {})) as { tools: any[] }).tools;
const TOOLS = [
  ...KEPT.map(name => describeLifecycle(realTools.find(tool => tool.name === name), ROUND)),
  ...WORKSPACE_TOOLS(ROUND),
];
internals._requestHandlers.set("tools/list", async () => ({ tools: TOOLS }));

internals._requestHandlers.set("tools/call", async (request, extra) => {
  const name = String(request.params?.name ?? "");
  const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
  const token = request.params?._meta?.progressToken;
  const notify = token === undefined ? undefined : (message: string, done = 0, total?: number) => void extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: done, ...(total === undefined ? {} : { total }), message } }).catch(() => {});
  const began = Date.now();
  const call: Call = { roundTrips: 0, helperMs: 0 };
  const generationBefore = workspace?.generation;
  let output: ToolResult;
  try {
    if (WORKSPACE[name]) {
      const ws = workspace && !workspace.stream.closed ? workspace : await attach();
      output = ws ? text(await WORKSPACE[name](args, call)) : text(NOT_YET, true);
    } else if (KEPT.includes(name)) output = await lifecycle(name, args, call, notify);
    else output = text(`Unknown tool ${name}.`, true);
  } catch (error) {
    output = text(`${head() ? `${head()}\n` : ""}${error instanceof Error ? error.message : String(error)}`, true);
  }
  const body = output.content[0]?.text ?? "";
  trace({
    tool: name,
    arguments: args.view === true ? { view: true } : args,
    view: args.view === true || args.forks === true,
    ms: Date.now() - began,
    workspaceTool: Boolean(WORKSPACE[name]),
    roundTrips: call.roundTrips,
    helperMs: call.helperMs,
    isError: Boolean(output.isError),
    refused: /^REFUSED/m.test(body),
    generationBefore,
    generation: workspace?.generation,
    applied: workspace?.applied,
    localNote: /not in the workspace/.test(body),
    oldWording: /working tree/i.test(body),
    chars: body.length,
  });
  return output;
});

// The skill the real server carries is for the old model ("your edits stay in your own checkout"): the probe's is served in its place.
const readResource = internals._requestHandlers.get("resources/read")!;
internals._requestHandlers.set("resources/read", async (request, extra) => {
  const result = await readResource(request, extra);
  const uri = String(request.params?.uri ?? "");
  if (uri === "skill://railway/SKILL.md") {
    trace({ resource: uri });
    return { ...result, contents: result.contents.map((entry: any) => ({ ...entry, text: skillText(ROUND) })) };
  }
  if (uri.startsWith("skill://")) trace({ resource: uri });
  return result;
});
internals._instructions = instructions(internals._instructions ?? "", ROUND);

remote.warm();
await server.connect(new StdioServerTransport());
