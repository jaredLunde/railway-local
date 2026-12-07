import { connect } from "node:net";

// A follower's own asking of a new container's health, from this process: a connection to the container's address,
// no `docker exec`. Why: each exec is a process tree through dockerd, containerd and runc; on a one-CPU sandbox that
// is starting its containers, dockerd and containerd used about a third of the CPU for the whole start (measured on
// one fork, docs/speed/loop.md section 14), and what drives them then is the asking.
//
// "Healthy" means what the container's own check means:
//   - a service with a health path answers a 2xx status line to `GET <path>` on its port (the check's own request,
//     sent to the container's address instead of 127.0.0.1 inside it);
//   - Postgres accepts connections as `pg_isready` judges it: a startup packet is answered, and not with "the
//     database system is starting up" (57P03). Listening is not enough: it listens before it accepts;
//   - Redis answers PONG to PING after AUTH with its password, as `redis-cli -a … ping | grep PONG` does (a server
//     that is loading answers LOADING, and is not healthy).
// Any other check (another store, a test with no path) has no asking of this kind: `directProbe` returns undefined
// and the caller runs the check in the container as before. So does a container whose address cannot be reached
// from here (Docker in a VM, a service that listens on 127.0.0.1 only): `unreachable` in the answer says so.

export type ProbeAnswer = "healthy" | "not-yet" | "unreachable";

export interface ProbeTarget {
  /** The container's address on the project's network. */
  host: string;
  /** What kind of service it is: the engine of a database (`postgres`, `redis`, …), undefined for a service of code. */
  engine?: string;
  /** The service's variables as planned (PORT, POSTGRES_USER, POSTGRES_DB, REDIS_PASSWORD). */
  env: Record<string, string | undefined>;
  /** The service's health path, when it declares one. */
  path?: string;
}

/** One conversation: connect, send, read until `done` says the answer, or the time is up. Never rejects. */
function converse(host: string, port: number, send: Buffer | string, done: (read: Buffer) => ProbeAnswer | undefined, timeoutMs: number): Promise<ProbeAnswer> {
  return new Promise(resolve => {
    let read = Buffer.alloc(0);
    let settled = false;
    const finish = (answer: ProbeAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(answer);
    };
    const socket = connect({ host, port });
    // No answer in time from an address that took the connection is "not yet"; one that never connected is unreachable.
    let connected = false;
    const timer = setTimeout(() => finish(connected ? "not-yet" : "unreachable"), timeoutMs);
    socket.on("connect", () => {
      connected = true;
      socket.write(send);
    });
    socket.on("data", chunk => {
      read = Buffer.concat([read, chunk]);
      const answer = done(read);
      if (answer) finish(answer);
      else if (read.length > 65_536) finish("not-yet");
    });
    socket.on("end", () => finish(done(read) ?? "not-yet"));
    // Refused or reset: nothing listens there yet. Anything else (no route, prohibited, unreachable): not ours to reach.
    socket.on("error", error => finish(["ECONNREFUSED", "ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code ?? "") ? "not-yet" : "unreachable"));
  });
}

/** `GET <path>` as the container's own check sends it; healthy on a 2xx status line. No redirect is followed. */
export function httpProbe(host: string, port: number, path: string, timeoutMs = 4000, answered?: () => void): Promise<ProbeAnswer> {
  const request = `GET ${path.startsWith("/") ? path : `/${path}`} HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n`;
  return converse(host, port, request, read => {
    const end = read.indexOf("\n");
    if (end < 0) return undefined;
    const status = read.subarray(0, end).toString("latin1");
    if (/^HTTP\/\d(\.\d)? 2\d\d/.test(status)) return "healthy";
    // A status line that is not a success: the server is there and said no (`answered`), which a refused connection
    // or a listener that says nothing is not.
    if (/^HTTP\/\d(\.\d)? \d\d\d/.test(status)) answered?.();
    return "not-yet";
  }, timeoutMs);
}

/** The startup packet `pg_isready` sends (protocol 3.0, the user and the database). */
export function postgresStartup(user: string, database: string): Buffer {
  const body = Buffer.concat([Buffer.from([0, 3, 0, 0]), Buffer.from(`user\0${user}\0database\0${database}\0\0`, "utf8")]);
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([length, body]);
}

/**
 * What a Postgres server's first answer to a startup packet says, as libpq's ping reads it: any answer but "cannot
 * connect now" (57P03: starting up, shutting down, in recovery without hot standby) is a server that accepts
 * connections, a refusal of this user included. Undefined while the answer is not all there.
 */
export function postgresAnswer(read: Buffer): ProbeAnswer | undefined {
  if (read.length < 5) return undefined;
  const type = String.fromCharCode(read[0]!);
  if (type !== "E") return type === "R" || type === "S" || type === "N" ? "healthy" : "not-yet";
  const length = read.readInt32BE(1);
  if (read.length < 1 + length) return undefined;
  const fields = read.subarray(5, 1 + length).toString("utf8").split("\0");
  const code = fields.find(field => field.startsWith("C"))?.slice(1);
  return code === "57P03" ? "not-yet" : "healthy";
}

export function postgresProbe(host: string, port: number, user: string, database: string, timeoutMs = 3000): Promise<ProbeAnswer> {
  return converse(host, port, postgresStartup(user, database), postgresAnswer, timeoutMs);
}

/** PING after AUTH: healthy on PONG. `-LOADING`, a wrong password with a password required, or silence: not yet. */
export function redisAnswer(read: Buffer, authSent: boolean): ProbeAnswer | undefined {
  const lines = read.toString("latin1").split("\r\n");
  // One line an answer: AUTH's (when sent), then PING's.
  const needed = authSent ? 2 : 1;
  if (lines.length <= needed) return undefined;
  return lines[needed - 1] === "+PONG" ? "healthy" : "not-yet";
}

export function redisProbe(host: string, port: number, password: string | undefined, timeoutMs = 3000): Promise<ProbeAnswer> {
  const auth = password ? `*2\r\n$4\r\nAUTH\r\n$${Buffer.byteLength(password)}\r\n${password}\r\n` : "";
  return converse(host, port, `${auth}*1\r\n$4\r\nPING\r\n`, read => redisAnswer(read, Boolean(password)), timeoutMs);
}

/**
 * The asking for one container, or undefined when its check has no asking of this kind (the caller runs the check in
 * the container). Pure in what it chooses; the returned function does the asking.
 */
export function directProbe(target: ProbeTarget, answered?: () => void): (() => Promise<ProbeAnswer>) | undefined {
  if (!target.host) return undefined;
  if (target.engine === "postgres") {
    const user = target.env.POSTGRES_USER;
    const database = target.env.POSTGRES_DB;
    return user && database ? () => postgresProbe(target.host, 5432, user, database) : undefined;
  }
  if (target.engine === "redis") return () => redisProbe(target.host, 6379, target.env.REDIS_PASSWORD);
  if (target.engine) return undefined;
  const port = Number(target.env.PORT);
  // The same paths the container's own check asks by its shell; any other is left to that check.
  if (!target.path || !Number.isInteger(port) || port <= 0 || !/^[A-Za-z0-9/_.~?&=%:@,+-]+$/.test(target.path)) return undefined;
  const path = target.path;
  return () => httpProbe(target.host, port, path, undefined, answered);
}

/**
 * Since when a container's health request has been ANSWERED and failed without a break: the server replied with a
 * status that is not a success. A success, a refused connection, no listener or no reply ends the run (undefined).
 * Only an HTTP asking from this process can tell the two apart: the check run in the container exits 1 for both
 * and says nothing, so an answer of that kind (`direct` false) leaves the run as it was. Pure.
 */
export function failingSince(before: number | undefined, asked: { direct: boolean; answer: ProbeAnswer; answered: boolean }, now: number): number | undefined {
  if (asked.answer === "healthy") return undefined;
  if (!asked.direct) return before;
  return asked.answered ? before ?? now : undefined;
}

/** For how long an address that does not answer as healthy is asked before the check is run in the container instead: a service that listens on 127.0.0.1 only would otherwise wait for Docker's own check. */
export const DIRECT_GIVE_UP_MS = 5000;
