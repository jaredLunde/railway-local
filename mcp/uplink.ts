#!/usr/bin/env node
// The sandbox end of the relay's carrier (docs/design/workspace.md 6.3), as a STAND-IN.
//
// The design: a tool call made inside a sandbox that concerns Backboard or another sandbox goes up the stream the
// attached client already holds to this sandbox's daemon, and the client answers it. The daemon cannot send a request
// up that stream yet (asked of the daemon's owner: `POST /up` on its socket; and of the client's owner: a handler on
// `Connection`). Until it can, this process carries the same messages on a stream of its own: the attached client
// starts it in the sandbox with stdin held open, exactly as it starts the daemon's relay.
//
//   in the sandbox                         this process                         the attached client
//   MCP server --(unix socket: one line)--> prints {"up":{id,tool,arguments}} --(stream stdout)-->  runs the tool
//   MCP server <--(the result, one line)--- reads  {"id","result"}            <--(stream stdin)---  answers
//
// It holds nothing. When its input ends (the client's connection dropped, the laptop slept) every caller waiting is
// told the client went away, the socket is removed, and it exits: a caller that finds no socket is told that no
// client is attached. One per sandbox: a second one, started by a second client, says "busy" and exits, so one
// client answers the relay (design 3.2, "one exporter per target").
//
//   node --experimental-strip-types mcp/uplink.ts [socket path]
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { dirname } from "node:path";

/** Where the sandbox end listens. Outside the workspace's repository, so it is in no snapshot and raises no generation. */
export const UPLINK_SOCKET = "/work/.rlocal/uplink.sock";

/** True when something answers on the socket: another client is already attached. */
function answered(path: string): Promise<boolean> {
  return new Promise(resolve => {
    if (!existsSync(path)) return resolve(false);
    const probe = createConnection(path);
    const done = (alive: boolean) => {
      probe.destroy();
      resolve(alive);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    setTimeout(() => done(false), 1000).unref();
  });
}

export async function serve(path: string, input: NodeJS.ReadableStream = process.stdin, output: (line: string) => void = line => void process.stdout.write(line)): Promise<"busy" | "ended"> {
  if (await answered(path)) {
    output(`${JSON.stringify({ busy: true })}\n`);
    return "busy";
  }
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true });
  const waiting = new Map<string, Socket>();
  const open = new Set<Socket>();
  const server = createServer(socket => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    let buffer = "";
    let id: string | undefined;
    socket.setEncoding("utf8");
    socket.on("data", chunk => {
      if (id !== undefined) return;
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const call = JSON.parse(buffer.slice(0, end)) as { id?: unknown; tool?: unknown; arguments?: unknown };
        if (typeof call.id !== "string" || typeof call.tool !== "string" || waiting.has(call.id)) throw new Error("a call needs a new id and a tool");
        id = call.id;
        waiting.set(id, socket);
        output(`${JSON.stringify({ up: { id, tool: call.tool, arguments: call.arguments ?? {} } })}\n`);
      } catch (error) {
        socket.end(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`);
      }
    });
    // A caller that gave up (its own time ran out) is forgotten; the client's answer, if it comes, has nowhere to go.
    const forget = () => void (id !== undefined && waiting.get(id) === socket && waiting.delete(id));
    socket.on("close", forget);
    socket.on("error", forget);
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  output(`${JSON.stringify({ ready: true })}\n`);
  let buffer = "";
  for await (const chunk of input) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let answer: { id?: unknown; result?: unknown };
      try {
        answer = JSON.parse(line) as typeof answer;
      } catch {
        continue;
      }
      const socket = typeof answer.id === "string" ? waiting.get(answer.id) : undefined;
      if (!socket) continue;
      waiting.delete(answer.id as string);
      socket.end(`${JSON.stringify({ result: answer.result })}\n`);
    }
  }
  // The client is gone. Whoever is still waiting is told so: whether its call was carried out is not known here.
  for (const socket of waiting.values()) socket.end(`${JSON.stringify({ gone: true })}\n`);
  waiting.clear();
  // A caller that connected and has not asked yet is not waited for.
  for (const socket of open) if (!socket.writableEnded) socket.destroy();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(path, { force: true });
  return "ended";
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const ended = await serve(process.argv[2] ?? process.env.RLOCAL_UPLINK ?? UPLINK_SOCKET);
  process.exit(ended === "busy" ? 75 : 0);
}
