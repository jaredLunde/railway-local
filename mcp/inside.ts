// The tools from inside a sandbox (docs/design/workspace.md 6.2, 6.3): the same MCP server, running in the base
// sandbox beside the agent. Home is the sandbox it runs in, and there the agent uses its own file tools; every call
// that concerns another sandbox, a fork, or the platform is RELAYED to the client attached on the person's machine,
// which runs the same tool there and sends its result back.
//
// What travels is the tool call itself: `{ tool, arguments }` up, the tool's result down. So a tool means one thing
// from either home (the attached client runs the very same handler a door-B thread would), and the count is the
// design's: one message up to the client, one from the client to the fork's daemon.
//
// The carrier is the daemon's: `POST /up { route, body }` on the local daemon's socket goes up the stream the attached
// client already holds, and that client's `Connection.serve` handler answers it (src/workspace-server.ts `up`,
// src/connection.ts `serve`). This file is the two ends' words, without the transport:
//   inside   `travels` (does this call stay home?), `sendUp` (ask the daemon to send it up, read the answer)
//   outside  `answerUp` (the handler: route "/tool" runs the tool)
import { existsSync, readFileSync } from "node:fs";
import { lockedWords } from "./workspace.ts";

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
 * The sandbox this server is running in, or undefined on a person's machine. WHICH sandbox is read here, at run time,
 * from the sandbox's own identity: RAILWAY_SANDBOX_ID, which the platform sets in every session of a sandbox, or
 * failing that the record on its disk (`seed.json`, whose `sandbox` a copy's ready procedure rewrites to the copy's
 * own id). The value this server was REGISTERED with (RAILWAY_MCP_INSIDE, written into the agent CLI's configuration
 * by railway_open) says only "I am inside": a fork, a start from a template and a resume all carry that file from
 * the sandbox it was written in, so as an id it names the base (decision copy-settle). It is used as the id only
 * when the sandbox says nothing of itself. The name is the platform's (`Sandbox.name`): the record's when the record
 * is this sandbox's, the registered one only when the registration was made for this very sandbox.
 */
export function selfOf(env: NodeJS.ProcessEnv = process.env, seedRecord = "/work/.rlocal/seed.json"): Self | undefined {
  const registered = (env.RAILWAY_MCP_INSIDE || "").trim();
  const own = (env.RAILWAY_SANDBOX_ID || "").trim();
  if (!registered && !own) return undefined;
  let seeded: { sandbox?: unknown; name?: unknown } = {};
  if (existsSync(seedRecord)) {
    try {
      seeded = JSON.parse(readFileSync(seedRecord, "utf8")) as typeof seeded;
    } catch {
      // No record, then.
    }
  }
  const recorded = typeof seeded.sandbox === "string" ? seeded.sandbox.trim() : "";
  const id = own || recorded || registered;
  const name = recorded === id && typeof seeded.name === "string" && seeded.name ? seeded.name : registered === id ? env.RAILWAY_MCP_SANDBOX_NAME?.trim() || undefined : undefined;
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

/**
 * The arguments a home call runs with: `sandbox` named this very sandbox, which here is simply home, and
 * `target: "sandbox"` likewise means here (door A, S4: railway_check { sandbox: <the home's own id>, target: "sandbox" }
 * from inside answered "There is no sandbox for this project", because inside its home the project runs on this machine
 * and no record of a sandbox is kept here). Pure.
 */
export function atHome(args: Record<string, unknown>): Record<string, unknown> {
  const { sandbox: _self, ...rest } = args;
  if (rest.target === "sandbox") delete rest.target;
  return rest;
}

const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** The route a relayed tool call travels on, and how long the daemon may wait for the client's answer (a sweep or a status that waits can take this long). */
export const TOOL_ROUTE = "/tool";
const UP_SECONDS = 3600;

/** One request to the local daemon: its HTTP-like status and reply, or undefined when no daemon answers here. */
export type AskDaemon = (route: string, body: Record<string, unknown>) => Promise<{ status: number; reply: unknown } | undefined>;

/**
 * Sends one tool call up to the attached client and resolves with its result. Never throws. No client attached
 * (the daemon says so at once) is said in the design's words; a client that goes away before answering leaves the
 * outcome unknown, and that is what is said.
 */
export async function sendUp(call: { tool: string; arguments: Record<string, unknown> }, ask: AskDaemon): Promise<ToolResult> {
  const unknown = (why: string): ToolResult => failed(`${call.tool}: ${why} Whether it was carried out is not known: railway_status says what is true now, once a client is attached again.`);
  let answer: { status: number; reply: unknown } | undefined;
  try {
    answer = await ask("/up", { route: TOOL_ROUTE, body: { tool: call.tool, arguments: call.arguments }, timeoutSec: UP_SECONDS });
  } catch (error) {
    return unknown(`the request to this sandbox's daemon broke (${error instanceof Error ? error.message.split("\n")[0] : String(error)}).`);
  }
  if (!answer) return failed(`${call.tool}: this sandbox's workspace daemon is not answering, so the call could not be sent to your machine. Nothing was done.`);
  const reply = answer.reply as { noClient?: boolean; gone?: boolean; error?: unknown; content?: unknown } | null;
  // 503 from the daemon: nobody attached. 501 from a client: attached, but nothing there serves tool calls.
  if (reply?.noClient || answer.status === 501) return failed(`${call.tool}: ${NO_CLIENT}`);
  if (reply?.gone || answer.status === 502) return unknown("the client on your machine went away before it answered.");
  const locked = answer.status !== 200 ? lockedWords("of this sandbox", "the call to your machine", answer.reply) : undefined;
  if (locked) return failed(`${call.tool}: ${locked}`);
  if (answer.status !== 200 || !reply || !Array.isArray(reply.content)) return failed(`${call.tool}: the relay refused the call (${String(reply?.error ?? `status ${answer.status}`).slice(0, 300)}). Nothing was done.`);
  return reply as unknown as ToolResult;
}

/** True when a client is attached to this sandbox's daemon (its `/state` counts the streams held to it). */
export async function clientAttached(ask: AskDaemon): Promise<boolean> {
  try {
    return Number(((await ask("/state", {}))?.reply as { clients?: unknown } | null)?.clients) > 0;
  } catch {
    return false;
  }
}

// ---- outside: the attached client answers ---------------------------------------------------------------------------

/** The handler the attached client serves on its held connection: route "/tool" runs the tool as the caller inside; anything else is said not to be served. */
export function answerUp(run: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>): (route: string, body: unknown) => Promise<{ status: number; reply: unknown }> {
  return async (route, body) => {
    const call = body as { tool?: unknown; arguments?: unknown } | null;
    if (route !== TOOL_ROUTE || typeof call?.tool !== "string") return { status: 404, reply: { error: `the client on this machine answers ${TOOL_ROUTE} { tool, arguments }, not ${route}` } };
    try {
      return { status: 200, reply: await run(call.tool, call.arguments && typeof call.arguments === "object" ? (call.arguments as Record<string, unknown>) : {}) };
    } catch (error) {
      return { status: 200, reply: failed(error instanceof Error ? error.message : String(error)) };
    }
  };
}

/** The held connection as the relay's client end needs it (src/connection.ts `Connection`): serve what comes up, ask once. */
export interface Held {
  serve(handler: ((route: string, body: unknown) => Promise<{ status: number; reply: unknown }>) | undefined): void;
  request(route: string, body?: unknown, options?: { timeoutMs?: number }): Promise<{ status: number }>;
}

/** This server as the client attached to one sandbox: it serves the requests that sandbox's daemon sends up. */
export interface Serving {
  /** Resolves true once the daemon has answered on the held stream (so a relay is attached there), false if it could not be reached. */
  readonly attached: Promise<boolean>;
  /** Tool calls from inside answered so far. */
  answered(): number;
  /** Stops serving and closes the connection: a serving connection holds a live socket, and reopens it for as long as it serves. */
  stop(): void;
}

/**
 * Serves tool calls on a held connection until stopped. The connection keeps its own stream open while a handler is
 * set (src/connection.ts `serve`), so nothing here asks again on a timer: one request says whether the daemon is
 * reachable now. `close` is the connection's own end (`disconnect(target)`): stopping without it would leave the
 * socket open, and the daemon counting a client that answers nothing.
 */
export function holdRelay(connection: Held, close: () => void, run: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>): Serving {
  let count = 0;
  let stopped = false;
  connection.serve(answerUp((tool, args) => ((count += 1), run(tool, args))));
  return {
    attached: connection.request("/state", {}, { timeoutMs: 12_000 }).then(answer => answer.status === 200, () => false),
    answered: () => count,
    stop() {
      if (stopped) return;
      stopped = true;
      connection.serve(undefined);
      close();
    },
  };
}
