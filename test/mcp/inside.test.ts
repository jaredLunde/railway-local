import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { CLIENTS_WORK, NO_CLIENT, atHome, selfOf, sendUp, serveUp, travels } from "../../mcp/inside.ts";
import type { ToolResult, UpCall, UpStream } from "../../mcp/inside.ts";
import { serve } from "../../mcp/uplink.ts";

// The tools from inside a sandbox (design 6.3, W21): which calls stay home, and the relay's two ends over the real
// carrier process (mcp/uplink.ts) on a real Unix socket. No sandbox here: the stream is a pair of pipes.

const SELF = { id: "1f2e3d4c-0000-4000-8000-000000000001", name: "launchpad-da73" };
const scratch = () => mkdtempSync(join(tmpdir(), "rlocal-uplink-"));
const said = (result: ToolResult): string => result.content[0]?.text ?? "";
const until = async (what: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

/** The carrier's sandbox end in this process, and the stream a client would hold to it. `drop` is the client's connection going away. */
function carrier(socket: string): { open: (onText: (text: string) => void) => Promise<UpStream>; drop: () => void; opened: () => number } {
  let current: PassThrough | undefined;
  let opened = 0;
  return {
    opened: () => opened,
    drop: () => current?.end(),
    open: async onText => {
      opened += 1;
      const input = (current = new PassThrough());
      const ended = serve(socket, input, onText).then(() => {});
      return { write: line => void input.write(line), ended, close: () => input.end() };
    },
  };
}

test("tools from inside: this server knows which sandbox it is in from the session's environment, and its name from its own seed record only", () => {
  const dir = scratch();
  try {
    assert.equal(selfOf({}), undefined);
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: SELF.id }, join(dir, "none.json")), { id: SELF.id });
    assert.deepEqual(selfOf({ RAILWAY_MCP_INSIDE: "abc", RAILWAY_SANDBOX_ID: SELF.id, RAILWAY_MCP_SANDBOX_NAME: "given" }, join(dir, "none.json")), { id: "abc", name: "given" });
    const record = join(dir, "seed.json");
    writeFileSync(record, JSON.stringify({ sandbox: SELF.id, name: SELF.name }));
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: SELF.id }, record), SELF);
    // A fork's disk holds its source's record: that name is not this sandbox's.
    assert.deepEqual(selfOf({ RAILWAY_SANDBOX_ID: "another-id" }, record), { id: "another-id" });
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
  const dir = scratch();
  try {
    const result = await sendUp({ tool: "railway_fork", arguments: { count: 2 } }, { socket: join(dir, "uplink.sock") });
    assert.equal(result.isError, true);
    assert.equal(said(result), `railway_fork: ${NO_CLIENT}`);
    assert.match(NO_CLIENT, /^No client is attached on your machine; this needs it\. Your work here is safe on this sandbox's disk and is not yet in your repository\.$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: a call goes up as { tool, arguments } and the attached client's result comes back whole; calls in flight together are answered each to its own caller (W15: one message up per call)", async () => {
  const dir = scratch();
  const socket = join(dir, "uplink.sock");
  const link = carrier(socket);
  const seen: UpCall[] = [];
  const serving = serveUp(link.open, async call => {
    if (call.tool === "railway_boom") throw new Error("no such tool here");
    seen.push(call);
    // The slower call is answered last: answers are matched by id, not by order.
    await new Promise(resolve => setTimeout(resolve, call.tool === "railway_read" ? 60 : 5));
    return { content: [{ type: "text", text: `ran ${call.tool} ${JSON.stringify(call.arguments)}` }], structuredContent: { tool: call.tool }, ...(call.tool === "railway_edit" ? { isError: true } : {}) };
  });
  try {
    assert.equal(await serving.attached, true);
    assert.equal(serving.state(), "attached");
    const [read, edit, fork] = await Promise.all([
      sendUp({ tool: "railway_read", arguments: { fork: "try-1", paths: ["a.ts"] } }, { socket }),
      sendUp({ tool: "railway_edit", arguments: { fork: "try-2", path: "a.ts", old: "x", new: "y" } }, { socket }),
      sendUp({ tool: "railway_fork", arguments: { labels: ["try-1", "try-2"] } }, { socket }),
    ]);
    assert.equal(said(read), 'ran railway_read {"fork":"try-1","paths":["a.ts"]}');
    assert.deepEqual(read.structuredContent, { tool: "railway_read" });
    assert.equal(edit.isError, true, "an error result is carried as it is");
    assert.equal(said(fork), 'ran railway_fork {"labels":["try-1","try-2"]}');
    assert.equal(seen.length, 3, "three calls, three messages up");
    assert.equal(new Set(seen.map(call => call.id)).size, 3);
    assert.equal(serving.answered(), 3);
    // A handler that throws is an error result for its caller, and the relay goes on.
    const thrown = await sendUp({ tool: "railway_boom", arguments: {} }, { socket });
    assert.deepEqual([thrown.isError, said(thrown)], [true, "no such tool here"]);
    assert.equal(said(await sendUp({ tool: "railway_list", arguments: { fork: "try-1" } }, { socket })), 'ran railway_list {"fork":"try-1"}');
  } finally {
    serving.stop();
    await until(() => !existsSync(socket));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: when the client's connection drops mid-call the caller is told the outcome is not known; the client reconnects and the next call is answered", async () => {
  const dir = scratch();
  const socket = join(dir, "uplink.sock");
  const link = carrier(socket);
  let release: (() => void) | undefined;
  const serving = serveUp(
    link.open,
    async call => {
      if (call.arguments.slow) await new Promise<void>(resolve => (release = resolve));
      return { content: [{ type: "text", text: `done ${String(call.arguments.n)}` }] };
    },
    { retryMs: 20 },
  );
  try {
    await serving.attached;
    const hanging = sendUp({ tool: "railway_sweep", arguments: { slow: true, n: 1 } }, { socket });
    await until(() => release !== undefined);
    link.drop();
    const lost = await hanging;
    assert.equal(lost.isError, true);
    assert.match(said(lost), /^railway_sweep: the client on your machine went away before it answered\. Whether it was carried out is not known/);
    release!();
    // A new stream, a new sandbox end, the same socket path.
    await until(() => link.opened() === 2 && serving.state() === "attached" && existsSync(socket));
    assert.equal(said(await sendUp({ tool: "railway_status", arguments: { fork: "x", n: 2 } }, { socket })), "done 2");
  } finally {
    serving.stop();
    await until(() => !existsSync(socket));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: two clients attached to one sandbox, one answers the relay; when it leaves the other takes over", async () => {
  const dir = scratch();
  const socket = join(dir, "uplink.sock");
  const one = carrier(socket);
  const two = carrier(socket);
  const first = serveUp(one.open, async () => ({ content: [{ type: "text", text: "first" }] }), { retryMs: 20, busyRetryMs: 20 });
  assert.equal(await first.attached, true);
  const second = serveUp(two.open, async () => ({ content: [{ type: "text", text: "second" }] }), { retryMs: 20, busyRetryMs: 20 });
  try {
    assert.equal(await second.attached, false);
    assert.equal(second.state(), "busy");
    assert.equal(said(await sendUp({ tool: "railway_fork", arguments: {} }, { socket })), "first");
    first.stop();
    await until(() => second.state() === "attached");
    assert.equal(said(await sendUp({ tool: "railway_fork", arguments: {} }, { socket })), "second");
  } finally {
    first.stop();
    second.stop();
    await until(() => !existsSync(socket));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: the carrier as the process a held stream runs: ready on stdout, a call up, the answer down, and gone when its stdin ends", async () => {
  const dir = scratch();
  const socket = join(dir, "uplink.sock");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "..", "mcp", "uplink.ts"), socket], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise<number | null>(resolve => child.on("close", resolve));
  try {
    const serving = serveUp(
      async onText => {
        child.stdout.setEncoding("utf8").on("data", onText);
        return { write: line => void child.stdin.write(line), ended: exited.then(() => {}), close: () => child.stdin.end() };
      },
      async call => ({ content: [{ type: "text", text: `relayed ${call.tool}` }] }),
    );
    assert.equal(await serving.attached, true);
    assert.equal(said(await sendUp({ tool: "railway_down", arguments: { keep: "try-2" } }, { socket })), "relayed railway_down");
    serving.stop();
    assert.equal(await exited, 0);
    assert.equal(existsSync(socket), false, "the socket is removed, so the next caller is told no client is attached");
    assert.equal(said(await sendUp({ tool: "railway_down", arguments: {} }, { socket })), `railway_down: ${NO_CLIENT}`);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools from inside: in the server itself, a call on home is answered by the local daemon with or without a client; a fork, another sandbox and railway_fork go up, and with no client say so", async () => {
  const { StandInDaemon } = await import("./daemon.ts");
  const server = await import("../../mcp/server.ts");
  const dir = scratch();
  const socket = join(dir, "uplink.sock");
  const daemon = new StandInDaemon({ "apps/api/src/index.ts": "export const title = 'Launchpad';\n" });
  const before = { ...process.env };
  Object.assign(process.env, { RAILWAY_MCP_WORKSPACE: "1", RAILWAY_MCP_INSIDE: SELF.id, RAILWAY_MCP_SANDBOX_NAME: SELF.name, RLOCAL_UPLINK: socket, RAILWAY_MCP_SKILL: "0" });
  server.setWorkspaceChannels(() => daemon);
  const went: UpCall[] = [];
  let serving: ReturnType<typeof serveUp> | undefined;
  try {
    // No client attached: home works, the rest waits for one and says so.
    const home = await server.callTool("railway_read", { paths: ["apps/api/src/index.ts"] });
    assert.match(said(home as ToolResult), /--- apps\/api\/src\/index\.ts/);
    const self = await server.callTool("railway_edit", { sandbox: SELF.name, path: "apps/api/src/index.ts", old: "'Launchpad'", new: "'Pinned'" });
    assert.match(said(self as ToolResult), /Changed 1 file/);
    assert.equal(daemon.files.get("apps/api/src/index.ts"), "export const title = 'Pinned';\n");
    for (const [tool, args] of [["railway_fork", { count: 2 }], ["railway_read", { fork: "try-1", paths: ["a.ts"] }], ["railway_run", { sandbox: "teammate-box", command: "true" }], ["railway_down", { keep: "try-1" }], ["railway_ship", {}]] as const) {
      const waits = (await server.callTool(tool, args)) as ToolResult;
      assert.deepEqual([waits.isError, said(waits)], [true, `${tool}: ${NO_CLIENT}`], tool);
    }
    assert.equal(daemon.requests.length, 2, "nothing but the two home calls reached the local daemon");
    // A client attaches: the same calls arrive there as { tool, arguments }, one message each, without this machine's directory.
    serving = serveUp(carrier(socket).open, async call => (went.push(call), { content: [{ type: "text", text: `client ran ${call.tool}` }] }));
    await serving.attached;
    assert.equal(said((await server.callTool("railway_fork", { labels: ["try-1", "try-2"], cwd: "/work/launchpad" })) as ToolResult), "client ran railway_fork");
    assert.equal(said((await server.callTool("railway_edit", { fork: "try-1", path: "a.ts", old: "x", new: "y" })) as ToolResult), "client ran railway_edit");
    assert.equal(said((await server.callTool("railway_run", { fork: "try-1", command: "bun test" })) as ToolResult), "client ran railway_run");
    assert.equal(said((await server.callTool("railway_down", { keep: "try-2" })) as ToolResult), "client ran railway_down");
    assert.deepEqual(went.map(call => [call.tool, call.arguments]), [["railway_fork", { labels: ["try-1", "try-2"] }], ["railway_edit", { fork: "try-1", path: "a.ts", old: "x", new: "y" }], ["railway_run", { fork: "try-1", command: "bun test" }], ["railway_down", { keep: "try-2" }]]);
    // Status is how an agent waits for forks: with a client attached it is the client's answer.
    assert.equal(said((await server.callTool("railway_status", {})) as ToolResult), "client ran railway_status");
    // Home is still home.
    await server.callTool("railway_list", { path: "apps" });
    assert.equal(daemon.requests.length, 3);
    assert.equal(went.length, 5);
  } finally {
    serving?.stop();
    server.setWorkspaceChannels(undefined);
    for (const key of ["RAILWAY_MCP_WORKSPACE", "RAILWAY_MCP_INSIDE", "RAILWAY_MCP_SANDBOX_NAME", "RLOCAL_UPLINK", "RAILWAY_MCP_SKILL"]) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    await until(() => !existsSync(socket));
    rmSync(dir, { recursive: true, force: true });
  }
});
