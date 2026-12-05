// The tools from inside a sandbox (docs/design/workspace.md 6.2, 6.3): the same MCP server, running in the base
// sandbox beside the agent. Home is the sandbox it runs in, and there the agent uses its own file tools; every call
// that concerns another sandbox, a fork, or the platform is RELAYED to the client attached on the person's machine,
// which runs the same tool there and sends its result back.
//
// What travels is the tool call itself: `{ tool, arguments }` up, the tool's result down. So a tool means one thing
// from either home (the attached client runs the very same handler a door-B thread would), and the count is the
// design's: one message up to the client, one from the client to the fork's daemon.
//
// This file is both ends of that, without the carrier:
//   inside   `travels` (does this call stay home?), `sendUp` (hand it to the carrier, wait for the result)
//   outside  `serveUp` (take calls off the carrier, run each with the handler given, answer)
// The carrier today is mcp/uplink.ts on a stream of its own, a stand-in for the daemon's upward path (see there).
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";

export type ToolResult = { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
export interface UpCall {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** Design 6.3, word for word: what a tool that needs the attached client says when there is none. */
export const NO_CLIENT = "No client is attached on your machine; this needs it. Your work here is safe on this sandbox's disk and is not yet in your repository.";

// ---- inside: which sandbox am I in, and which calls leave it -----------------------------------------------------------

export interface Self {
  id: string;
  /** The platform's name for this sandbox, when the seed's record (or whoever started the server) gave it. */
  name?: string;
}

/**
 * The sandbox this server is running in, or undefined on a person's machine. The platform sets RAILWAY_SANDBOX_ID in
 * every session of a sandbox; RAILWAY_MCP_INSIDE says it outright for a process started some other way. The name is
 * the platform's (`Sandbox.name`), which the sandbox itself only knows from the record its seed left on its disk.
 */
export function selfOf(env: NodeJS.ProcessEnv = process.env, seedRecord = "/work/.rlocal/seed.json"): Self | undefined {
  const id = (env.RAILWAY_MCP_INSIDE || env.RAILWAY_SANDBOX_ID || "").trim();
  if (!id) return undefined;
  let name = env.RAILWAY_MCP_SANDBOX_NAME?.trim() || undefined;
  if (!name && existsSync(seedRecord)) {
    try {
      const seeded = JSON.parse(readFileSync(seedRecord, "utf8")) as { sandbox?: string; name?: string };
      // A fork's disk carries its source's record: the name there is the source's, not this sandbox's.
      if (seeded.sandbox === id && typeof seeded.name === "string") name = seeded.name;
    } catch {
      // No name, then.
    }
  }
  return { id, ...(name ? { name } : {}) };
}

/** Tools that are the client's work wherever they are called from: they talk to the platform, or to the person's repository. */
export const CLIENTS_WORK = new Set(["railway_fork", "railway_sweep", "railway_save", "railway_down", "railway_up", "railway_ship", "railway_open"]);

const names = (self: Self, asked: string): boolean => asked === self.id || asked === self.name || (/^[0-9a-f-]{4,}$/i.test(asked) && self.id.startsWith(asked.toLowerCase()));

/**
 * Does this call leave the sandbox it was made in? Home stays: its files, its builds, the barrier, status, check,
 * logs and run on home are the local daemon's (design 6.3, "still works" with no client). Everything that names
 * another sandbox or any fork travels, and so does the client's own work. Pure.
 */
export function travels(tool: string, args: Record<string, unknown>, self: Self): boolean {
  if (CLIENTS_WORK.has(tool)) return true;
  // A fork is by definition a sandbox the agent is not in; its label is the attached client's to resolve.
  if (typeof args.fork === "string" && args.fork.trim()) return true;
  const sandbox = typeof args.sandbox === "string" ? args.sandbox.trim() : "";
  return Boolean(sandbox) && !names(self, sandbox);
}

/** The arguments a home call runs with: `sandbox` named this very sandbox, which here is simply home. Pure. */
export function atHome(args: Record<string, unknown>): Record<string, unknown> {
  const { sandbox: _self, ...rest } = args;
  return rest;
}

const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/**
 * Hands one tool call to the carrier and resolves with the attached client's result. No carrier (no socket, or
 * nothing listening on it) is "no client attached", said in the design's words and never thrown: the agent's home
 * tools still work. A client that goes away mid-call leaves the outcome unknown, and that is what is said.
 */
export function sendUp(call: { tool: string; arguments: Record<string, unknown> }, options: { socket: string; timeoutMs?: number }): Promise<ToolResult> {
  return new Promise(resolve => {
    const id = randomUUID();
    let buffer = "";
    let settled = false;
    const settle = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const unknown = (why: string) => failed(`${call.tool}: ${why} Whether it was carried out is not known: railway_status says what is true now, once a client is attached again.`);
    const socket = createConnection(options.socket);
    const timer = setTimeout(() => settle(unknown(`the client on your machine did not answer in ${Math.round((options.timeoutMs ?? 0) / 1000)} s.`)), options.timeoutMs ?? 2 ** 31 - 1);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${JSON.stringify({ id, tool: call.tool, arguments: call.arguments })}\n`));
    socket.on("data", chunk => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const answer = JSON.parse(buffer.slice(0, end)) as { result?: ToolResult; gone?: boolean; error?: string };
        if (answer.gone) return settle(unknown("the client on your machine went away before it answered."));
        if (answer.error || !answer.result || !Array.isArray(answer.result.content)) return settle(failed(`${call.tool}: the relay refused the call (${answer.error ?? "no result came back"}). Nothing was done.`));
        settle(answer.result);
      } catch {
        settle(unknown("the answer that came back could not be read."));
      }
    });
    // Before the call was written there is nothing to be unsure about: nobody is attached.
    socket.once("error", () => settle(buffer || socket.bytesWritten > 0 ? unknown("the connection to the client on your machine broke.") : failed(`${call.tool}: ${NO_CLIENT}`)));
    socket.once("close", () => settle(socket.bytesWritten > 0 ? unknown("the client on your machine went away before it answered.") : failed(`${call.tool}: ${NO_CLIENT}`)));
  });
}

// ---- outside: the attached client answers ---------------------------------------------------------------------------

/** One open stream to the carrier's sandbox end: lines go in, text comes out, and it ends. (The shape of src/connection.ts `Stream`.) */
export interface UpStream {
  write(line: string): Promise<void> | void;
  readonly ended: Promise<void>;
  close(): void;
}

export interface Serving {
  /** Resolves once the sandbox end has said it is listening (true), or that another client already answers there (false). */
  readonly attached: Promise<boolean>;
  /** "connecting", "attached", "busy" (another client on this sandbox answers the relay), "stopped". */
  state(): "connecting" | "attached" | "busy" | "stopped";
  /** Calls answered so far. */
  answered(): number;
  stop(): void;
}

/**
 * The attached client's side of the relay: takes each call that comes up, runs it with `handler`, sends the result
 * down. Calls are answered as they finish, in any order. When the stream ends (the laptop slept, the gateway
 * restarted) a new one is opened, for as long as this is not stopped; when another client already answers for this
 * sandbox this one stands by and tries again, so one client answers and the other takes over if it leaves.
 */
export function serveUp(open: (onText: (text: string) => void) => Promise<UpStream>, handler: (call: UpCall) => Promise<ToolResult>, options: { retryMs?: number; busyRetryMs?: number } = {}): Serving {
  let state: ReturnType<Serving["state"]> = "connecting";
  let stream: UpStream | undefined;
  let count = 0;
  let first: ((attached: boolean) => void) | undefined;
  const attached = new Promise<boolean>(resolve => (first = resolve));
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref());
  void (async () => {
    while (state !== "stopped") {
      let buffer = "";
      let busy = false;
      let mine: UpStream | undefined;
      const onLine = (line: string) => {
        let message: { ready?: boolean; busy?: boolean; up?: UpCall };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          return;
        }
        if (message.busy) {
          busy = true;
          if (state !== "stopped") state = "busy";
          first?.(false);
        } else if (message.ready) {
          if (state !== "stopped") state = "attached";
          first?.(true);
        } else if (message.up && typeof message.up.id === "string" && typeof message.up.tool === "string") {
          const call = message.up;
          void handler({ id: call.id, tool: call.tool, arguments: call.arguments && typeof call.arguments === "object" ? call.arguments : {} })
            .catch((error): ToolResult => failed(error instanceof Error ? error.message : String(error)))
            .then(async result => {
              count += 1;
              // Answered on the stream it arrived on only: a caller on a stream that has ended was already told the client went away.
              if (mine && stream === mine) await mine.write(`${JSON.stringify({ id: call.id, result })}\n`);
            })
            .catch(() => {});
        }
      };
      try {
        mine = stream = await open(text => {
          buffer += text;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) if (line.trim()) onLine(line);
        });
        if ((state as string) === "stopped") mine.close();
        await mine.ended;
      } catch {
        // Could not be opened (the sandbox is gone, the platform is not answering): tried again below.
      }
      if (stream === mine) stream = undefined;
      if (state === "stopped") break;
      state = busy ? "busy" : "connecting";
      await sleep(busy ? (options.busyRetryMs ?? 10_000) : (options.retryMs ?? 2000));
    }
  })();
  return {
    attached,
    state: () => state,
    answered: () => count,
    stop() {
      state = "stopped";
      first?.(false);
      stream?.close();
    },
  };
}
