import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLIENTS_WORK, NO_CLIENT, TOOL_ROUTE, answerUp, atHome, clientAttached, holdRelay, selfOf, sendUp, travels } from "../../mcp/inside.ts";
import type { AskDaemon, ToolResult } from "../../mcp/inside.ts";

// The tools from inside a sandbox (design 6.3, W21): which calls stay home, what goes up through the daemon's /up and
// what the attached client's handler does with it. The daemon and the held connection are their owners' (tested in
// test/workspace.test.ts and test/connection.test.ts); here the daemon is a function with the same answers.

const SELF = { id: "1f2e3d4c-0000-4000-8000-000000000001", name: "launchpad-da73" };
const scratch = () => mkdtempSync(join(tmpdir(), "rlocal-inside-"));
const said = (result: ToolResult): string => result.content[0]?.text ?? "";

/** A daemon with a client attached that serves `handler`, as src/workspace-server.ts `up` answers: the client's status and reply, as they are. */
const attachedDaemon = (handler: ReturnType<typeof answerUp>, seen: Array<{ route: string; body: unknown }> = []): AskDaemon => async (route, body) => {
  if (route === "/state") return { status: 200, reply: { clients: 1 } };
  seen.push({ route, body });
  const asked = body as { route: string; body: unknown };
  return handler(asked.route, asked.body);
};
const NOBODY: AskDaemon = async route => (route === "/state" ? { status: 200, reply: { clients: 0 } } : { status: 503, reply: { noClient: true, error: "no client attached" } });

test("tools from inside: this server knows which sandbox it is in from the session's environment, and its name from its own seed record only", () => {
  const dir = scratch();
  try {
    assert.equal(selfOf({}), undefined);
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: SELF.id }, join(dir, "none.json")), { id: SELF.id });
    // Registered for this very sandbox (railway_open wrote the entry here): the registered name is this sandbox's.
    assert.deepEqual(selfOf({ RAILWAY_MCP_INSIDE: SELF.id, RAILWAY_SANDBOX_ID: SELF.id, RAILWAY_MCP_SANDBOX_NAME: "given" }, join(dir, "none.json")), { id: SELF.id, name: "given" });
    assert.deepEqual(selfOf({ RAILWAY_MCP_INSIDE: SELF.id, RAILWAY_MCP_SANDBOX_NAME: "given" }, join(dir, "none.json")), { id: SELF.id, name: "given" }, "nothing of its own to read: the registration is all there is");
    const record = join(dir, "seed.json");
    writeFileSync(record, JSON.stringify({ sandbox: SELF.id, name: SELF.name }));
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: SELF.id }, record), SELF);
    // A fork's disk holds its source's record: that name is not this sandbox's.
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: "another-id" }, record), { id: "another-id" });
    // copy-settle: a COPY (a fork, a start from a template, a resume) carries the agent CLI's configuration from the base, so
    // the registered id and name are the BASE's. Home is the sandbox's own identity, read now; the registration says only "inside".
    const base = { RAILWAY_MCP_INSIDE: SELF.id, RAILWAY_MCP_SANDBOX_NAME: SELF.name };
    assert.deepEqual(selfOf({ ...base, RAILWAY_SANDBOX_ID: "fork-id" }, join(dir, "none.json")), { id: "fork-id" }, "the session's own id wins; the base's name is not taken");
    assert.deepEqual(selfOf({ ...base, RAILWAY_SANDBOX_ID: "fork-id" }, record), { id: "fork-id" }, "a record still naming the source gives no name either");
    const settled = join(dir, "settled.json");
    writeFileSync(settled, JSON.stringify({ sandbox: "fork-id", name: "fork-name" }));
    assert.deepEqual(selfOf({ ...base, RAILWAY_SANDBOX_ID: "fork-id" }, settled), { id: "fork-id", name: "fork-name" });
    assert.deepEqual(selfOf(base, settled), { id: "fork-id", name: "fork-name" }, "no id in the environment (a server the host's launcher started): the record the copy's ready rewrote is its identity");
    // Read at run time, not once: the same process answers with the new identity as soon as the record says it.
    writeFileSync(settled, JSON.stringify({ sandbox: "resumed-id", name: "resumed-name" }));
    assert.deepEqual(selfOf(base, settled), { id: "resumed-id", name: "resumed-name" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: home stays home (files, status, check, logs, run), and a fork, any other sandbox and the client's own work travel", () => {
  for (const tool of ["railway_status", "railway_check", "railway_logs", "railway_run", "railway_read", "railway_search", "railway_list", "railway_edit", "railway_write", "railway_env", "railway_show", "railway_plan"]) {
    assert.equal(travels(tool, {}, SELF), false, `${tool} on home`);
    assert.equal(travels(tool, { sandbox: SELF.name }, SELF), false, `${tool} naming this sandbox by name`);
    assert.equal(travels(tool, { sandbox: SELF.id }, SELF), false);
    assert.equal(travels(tool, { sandbox: "1f2e3d" }, SELF), false);
    assert.equal(travels(tool, { fork: "try-1" }, SELF), true, `${tool} in a fork`);
    // The base is a label of the person's checkout: only the attached client knows which sandbox it is.
    assert.equal(travels(tool, { fork: "base" }, SELF), true);
    assert.equal(travels(tool, { sandbox: "teammate-box" }, SELF), true, `${tool} in another sandbox`);
    assert.equal(travels(tool, { sandbox: "9b00" }, SELF), true);
  }
  for (const tool of CLIENTS_WORK) assert.equal(travels(tool, {}, SELF), true, `${tool} is the client's work`);
  assert.deepEqual([...CLIENTS_WORK].sort(), ["railway_down", "railway_fork", "railway_open", "railway_save", "railway_ship", "railway_sweep", "railway_up"]);
  assert.deepEqual(atHome({ sandbox: SELF.name, path: "a.ts" }), { path: "a.ts" });
});

test("tools from inside: with no client attached a relayed tool says so in the design's words, and nothing is thrown", async () => {
  const result = await sendUp({ tool: "railway_fork", arguments: { count: 2 } }, NOBODY);
  assert.deepEqual([result.isError, said(result)], [true, `railway_fork: ${NO_CLIENT}`]);
  assert.match(NO_CLIENT, /^No client is attached on your machine; this needs it\. Your work here is safe on this sandbox's disk and is not yet in your repository\.$/);
  assert.equal(await clientAttached(NOBODY), false);
  // A client is attached but serves nothing (501 from its connection): the same words.
  assert.equal(said(await sendUp({ tool: "railway_fork", arguments: {} }, async () => ({ status: 501, reply: { error: "no client on your machine is serving requests from this sandbox" } }))), `railway_fork: ${NO_CLIENT}`);
  // No daemon here at all, and a daemon that cannot be asked: said, never thrown.
  assert.match(said(await sendUp({ tool: "railway_fork", arguments: {} }, async () => undefined)), /this sandbox's workspace daemon is not answering.*Nothing was done\./);
  assert.match(said(await sendUp({ tool: "railway_fork", arguments: {} }, async () => { throw new Error("socket hang up"); })), /the request to this sandbox's daemon broke \(socket hang up\)\. Whether it was carried out is not known/);
});

test("tools from inside: a call goes up as ONE request, /up { route: /tool, body: { tool, arguments } }, and the attached client's result comes back whole (W15: one message up per call)", async () => {
  const seen: Array<{ route: string; body: unknown }> = [];
  const ran: Array<[string, Record<string, unknown>]> = [];
  const daemon = attachedDaemon(answerUp(async (tool, args) => {
    if (tool === "railway_boom") throw new Error("no such tool here");
    ran.push([tool, args]);
    return { content: [{ type: "text", text: `ran ${tool} ${JSON.stringify(args)}` }], structuredContent: { tool }, ...(tool === "railway_edit" ? { isError: true } : {}) };
  }), seen);
  assert.equal(await clientAttached(daemon), true);
  const read = await sendUp({ tool: "railway_read", arguments: { fork: "try-1", paths: ["a.ts"] } }, daemon);
  assert.equal(said(read), 'ran railway_read {"fork":"try-1","paths":["a.ts"]}');
  assert.deepEqual(read.structuredContent, { tool: "railway_read" });
  assert.equal((await sendUp({ tool: "railway_edit", arguments: { fork: "try-2" } }, daemon)).isError, true, "an error result is carried as it is");
  assert.deepEqual(seen[0], { route: "/up", body: { route: TOOL_ROUTE, body: { tool: "railway_read", arguments: { fork: "try-1", paths: ["a.ts"] } }, timeoutSec: 3600 } });
  assert.equal(seen.length, 2, "two calls, two requests to the daemon");
  // A handler that throws is an error result for its caller.
  const thrown = await sendUp({ tool: "railway_boom", arguments: {} }, daemon);
  assert.deepEqual([thrown.isError, said(thrown)], [true, "no such tool here"]);
  // A route the client does not serve is refused, and nothing is run.
  assert.equal((await answerUp(async () => ({ content: [] }))("/other", {})).status, 404);
  assert.equal(ran.length, 2);
});

test("tools from inside: a client that goes away before it answers leaves the outcome unknown, and that is what is said", async () => {
  const gone = await sendUp({ tool: "railway_sweep", arguments: {} }, async () => ({ status: 502, reply: { gone: true, error: "the client on your machine went away before it answered" } }));
  assert.equal(gone.isError, true);
  assert.match(said(gone), /^railway_sweep: the client on your machine went away before it answered\. Whether it was carried out is not known/);
  const odd = await sendUp({ tool: "railway_sweep", arguments: {} }, async () => ({ status: 500, reply: { error: "boom" } }));
  assert.match(said(odd), /the relay refused the call \(boom\)\. Nothing was done\./);
});

test("tools from inside: in the server itself, a call on home is answered by the local daemon with or without a client; a fork, another sandbox and railway_fork go up, and with no client say so", async () => {
  const { StandInDaemon } = await import("./daemon.ts");
  const server = await import("../../mcp/server.ts");
  const daemon = new StandInDaemon({ "apps/api/src/index.ts": "export const title = 'Launchpad';\n" });
  const before = { ...process.env };
  Object.assign(process.env, { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_INSIDE: SELF.id, RAILWAY_MCP_SANDBOX_NAME: SELF.name, RAILWAY_MCP_SKILL: "0" });
  server.setWorkspaceChannels(() => daemon);
  server.setDaemonHere(NOBODY);
  const went: Array<[string, Record<string, unknown>]> = [];
  try {
    // No client attached: home works, the rest waits for one and says so.
    const home = await server.callTool("railway_read", { paths: ["apps/api/src/index.ts"] });
    assert.match(said(home as ToolResult), /--- apps\/api\/src\/index\.ts/);
    const self = await server.callTool("railway_edit", { sandbox: SELF.name, path: "apps/api/src/index.ts", old: "'Launchpad'", new: "'Pinned'", hash: /hash ([0-9a-f]{16})\)/.exec(said(home as ToolResult))![1]! });
    assert.match(said(self as ToolResult), /Changed 1 file/);
    assert.equal(daemon.files.get("apps/api/src/index.ts"), "export const title = 'Pinned';\n");
    for (const [tool, args] of [["railway_fork", { count: 2 }], ["railway_read", { fork: "try-1", paths: ["a.ts"] }], ["railway_run", { sandbox: "teammate-box", command: "true" }], ["railway_down", { keep: "try-1" }], ["railway_ship", {}]] as const) {
      const waits = (await server.callTool(tool, args)) as ToolResult;
      assert.deepEqual([waits.isError, said(waits)], [true, `${tool}: ${NO_CLIENT}`], tool);
    }
    assert.equal(daemon.requests.length, 2, "nothing but the two home calls reached the local daemon's file routes");
    // A client attaches: the same calls arrive there as { tool, arguments }, without this machine's directory.
    server.setDaemonHere(attachedDaemon(answerUp(async (tool, args) => (went.push([tool, args]), { content: [{ type: "text", text: `client ran ${tool}` }] }))));
    assert.equal(said((await server.callTool("railway_fork", { labels: ["try-1", "try-2"], cwd: "/work/launchpad" })) as ToolResult), "client ran railway_fork");
    assert.equal(said((await server.callTool("railway_edit", { fork: "try-1", path: "a.ts", old: "x", new: "y" })) as ToolResult), "client ran railway_edit");
    assert.equal(said((await server.callTool("railway_run", { fork: "try-1", command: "bun test" })) as ToolResult), "client ran railway_run");
    assert.equal(said((await server.callTool("railway_down", { keep: "try-2" })) as ToolResult), "client ran railway_down");
    assert.deepEqual(went, [["railway_fork", { labels: ["try-1", "try-2"] }], ["railway_edit", { fork: "try-1", path: "a.ts", old: "x", new: "y" }], ["railway_run", { fork: "try-1", command: "bun test" }], ["railway_down", { keep: "try-2" }]]);
    // Status is how an agent waits for forks: with a client attached it is the client's answer.
    assert.equal(said((await server.callTool("railway_status", {})) as ToolResult), "client ran railway_status");
    // Home is still home.
    await server.callTool("railway_list", { path: "apps" });
    assert.equal(daemon.requests.length, 3);
    assert.equal(went.length, 5);
  } finally {
    server.setWorkspaceChannels(undefined);
    server.setDaemonHere(undefined);
    for (const key of ["RAILWAY_MCP_WORKSPACE", "RAILWAY_MCP_INSIDE", "RAILWAY_MCP_SANDBOX_NAME", "RAILWAY_MCP_SKILL"]) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
  }
});

test("tools from inside: the attached client serves on the held connection with no timer, asks the daemon once, and stopping closes the connection", async () => {
  const log: string[] = [];
  let handler: ((route: string, body: unknown) => Promise<{ status: number; reply: unknown }>) | undefined;
  const connection = {
    serve(next: typeof handler) {
      handler = next;
      log.push(next ? "serve" : "unserve");
    },
    async request(route: string) {
      log.push(`request ${route}`);
      return { status: 200 };
    },
  };
  const timers = setInterval;
  let intervals = 0;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => ((intervals += 1), timers(...args))) as typeof setInterval;
  try {
    const serving = holdRelay(connection, () => log.push("disconnect"), async (tool, args) => ({ content: [{ type: "text", text: `${tool} ${JSON.stringify(args)}` }] }));
    assert.equal(await serving.attached, true);
    // The connection keeps its own stream open while it serves: nothing here asks again.
    assert.equal(intervals, 0);
    assert.deepEqual(log, ["serve", "request /state"]);
    const answer = await handler!(TOOL_ROUTE, { tool: "railway_read", arguments: { fork: "a" } });
    assert.equal(answer.status, 200);
    assert.equal(said(answer.reply as ToolResult), 'railway_read {"fork":"a"}');
    assert.equal(serving.answered(), 1);
    // A serving process holds a live socket: stopping ends it, once.
    serving.stop();
    serving.stop();
    assert.deepEqual(log, ["serve", "request /state", "unserve", "disconnect"]);
    assert.equal(handler, undefined);
  } finally {
    globalThis.setInterval = timers;
  }
  // A daemon that cannot be reached: attached is false, never a throw.
  const unreachable = holdRelay({ serve() {}, request: async () => Promise.reject(new Error("no stream")) }, () => {}, async () => ({ content: [] }));
  assert.equal(await unreachable.attached, false);
});

test("tools from inside: the skill served inside a sandbox teaches the inside method (home with the agent's own file tools, everything else through the same tools), within the size the skill is held to", async () => {
  const { readFileSync } = await import("node:fs");
  const { insideSkill, insideRewrite } = await import("../../mcp/skill-inside.ts");
  const source = readFileSync(join(import.meta.dirname, "..", "..", "mcp", "skill", "railway", "SKILL.md"), "utf8");
  const inside = insideSkill(source);
  // The limit test/mcp.test.ts holds the skill to, for the rewritten one too.
  assert.ok(Buffer.byteLength(inside) < 15_500, `the inside skill is ${Buffer.byteLength(inside)} bytes`);
  assert.match(inside, /You are running inside the sandbox\. This directory\s+is the workspace/);
  assert.match(inside, /Read, search and edit the code here with your\s+own file tools and shell/);
  assert.match(inside, /A fork, or any other\s+sandbox, is a workspace you are outside of: read, edit and run in it with\s+the workspace tools, naming it/);
  assert.match(inside, /carried out by the client attached on the person's machine/);
  assert.match(inside, /This repository has no remote/);
  // Door B's instruction is not given to an agent it is false for.
  assert.doesNotMatch(inside, /Files on this machine\s+are not the workspace/);
  assert.doesNotMatch(inside, /not with your own file tools/);
  assert.doesNotMatch(inside, /\| \*\*This machine\*\* \(the default\)/);
  assert.match(inside, /\| Edit code there \(home: your own editor\) \| `railway_edit` \|/);
  // The same method otherwise: every section of the skill is still there, and the frontmatter is untouched.
  for (const heading of source.match(/^## .*$/gm) ?? []) assert.ok(inside.includes(heading), heading);
  assert.equal(inside.slice(0, inside.indexOf("# Developing")), source.slice(0, source.indexOf("# Developing")));
  // Tool names stay in the reference section, as the skill's own rule has it.
  for (const tool of ["railway_search", "railway_read", "railway_edit", "railway_ship", "railway_fork"]) assert.ok(inside.indexOf(`\`${tool}\``) > inside.indexOf("## Tool reference"), tool);
  // Only SKILL.md is rewritten; a passage that is gone fails loudly instead of serving door B's words inside.
  assert.equal(new TextDecoder().decode(insideRewrite("references/slices.md", new TextEncoder().encode("x"))), "x");
  assert.throws(() => insideSkill(source.replace("**Where the code is.**", "**Where.**")), /no longer has the passage/);
});

test("tools from inside: the server started inside a sandbox serves the inside skill at the skill's own address; started on a person's machine, door B's", async () => {
  const { createServer } = await import("../../mcp/server.ts");
  const read = async (): Promise<string> => {
    const server = createServer() as unknown as { _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<{ contents: Array<{ text: string }> }>> };
    return (await server._requestHandlers.get("resources/read")!({ method: "resources/read", params: { uri: "skill://railway/SKILL.md" } }, {})).contents[0]!.text;
  };
  const before = { ...process.env };
  try {
    Object.assign(process.env, { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_SKILL: "1" });
    delete process.env.RAILWAY_MCP_INSIDE;
    delete process.env.RAILWAY_SANDBOX_ID;
    assert.match(await read(), /Files on this machine\s+are not the workspace/);
    process.env.RAILWAY_MCP_INSIDE = SELF.id;
    const inside = await read();
    assert.match(inside, /You are running inside the sandbox/);
    assert.doesNotMatch(inside, /Files on this machine\s+are not the workspace/);
  } finally {
    for (const key of ["RAILWAY_MCP_WORKSPACE", "RAILWAY_MCP_SKILL", "RAILWAY_MCP_INSIDE", "RAILWAY_SANDBOX_ID"]) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});
