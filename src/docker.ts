import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";

export interface Container {
  id: string;
  service: string;
  name: string;
  state: string;
  health: string;
  exitCode: number;
  /** Project directory the container was started from. */
  root: string;
}

export class Compose {
  readonly project: string;
  readonly file: string;

  constructor(project: string, file: string) {
    this.project = project;
    this.file = file;
  }

  private base(): string[] {
    return ["compose", "-p", this.project, "-f", this.file, "--profile", "cron"];
  }

  run(args: string[], options: { inherit?: boolean } = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("docker", [...this.base(), ...args], {
      encoding: "utf8",
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  start(args: string[]): Promise<{ status: number; output: string }> {
    return new Promise(resolve => {
      const child = spawn("docker", [...this.base(), ...args], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => (output += chunk));
      child.stderr.on("data", chunk => (output += chunk));
      child.on("error", error => resolve({ status: 127, output: error.message }));
      child.on("close", code => resolve({ status: code ?? 1, output }));
    });
  }

  ps(): Container[] {
    return containers(this.project);
  }
}

// Reads containers by Compose label rather than through `docker compose ps`,
// so it also works before the compose file has been written.
export function containers(project: string): Container[] {
  const result = spawnSync(
    "docker",
    ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{json .}}"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return [];
  const rows: Container[] = [];
  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { ID: string; Names: string; State: string; Status: string; Labels: string };
      const label = (name: string) => row.Labels.split(",").find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
      const health = row.Status.match(/\((healthy|unhealthy|health: starting)\)/)?.[1]?.replace("health: ", "") ?? "";
      const exit = row.Status.match(/Exited \((\d+)\)/)?.[1];
      rows.push({ id: row.ID, service: label("com.docker.compose.service"), name: row.Names, state: row.State, health, exitCode: exit ? Number(exit) : 0, root: label("dev.railway.local.root") });
    } catch {}
  }
  return rows;
}

export function dockerAvailable(): string | undefined {
  const result = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export function restartCount(name: string): number {
  const result = spawnSync("docker", ["inspect", name, "--format", "{{.RestartCount}}"], { encoding: "utf8" });
  return Number(result.stdout?.trim()) || 0;
}

export function containerLogs(name: string, lines: number): string {
  const result = spawnSync("docker", ["logs", "--tail", String(lines), name], { encoding: "utf8" });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd();
}

// Free means free on the wildcard address and on loopback: a listener on
// either one blocks Docker from publishing the port.
export async function portFree(port: number): Promise<boolean> {
  for (const host of ["0.0.0.0", "127.0.0.1"]) {
    const free = await new Promise<boolean>(resolve => {
      const server = createServer();
      // EACCES is this process lacking the right to bind a low port, which
      // says nothing about the port; Docker publishes it regardless.
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EACCES"));
      server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- container events: react when Docker says something changed, instead of asking on a timer ----

export interface ContainerEvent {
  /** start, die, create, destroy, or `health_status: healthy` / `health_status: unhealthy`. */
  action: string;
  service: string;
  name: string;
  id: string;
  /** For `die`. */
  exitCode?: number;
  /** ms since the epoch, Docker's clock. */
  at: number;
}

const WATCHED_EVENTS = ["create", "start", "die", "destroy", "health_status"];

/**
 * The container events of one Compose project, as they happen (`docker events`).
 * `wait(ms)` resolves at the next event, or after `ms` if none comes: a reader
 * that used to sleep between looks sleeps until there is something to look at.
 * If the stream cannot be had, `wait` is a plain sleep and nothing else changes.
 */
export class ContainerEvents {
  private child: ReturnType<typeof spawn> | undefined;
  private waiters: Array<() => void> = [];
  private queue: ContainerEvent[] = [];
  private pending = false;

  constructor(project: string) {
    try {
      const args = ["events", "--filter", `label=com.docker.compose.project=${project}`, "--filter", "type=container", ...WATCHED_EVENTS.flatMap(event => ["--filter", `event=${event}`]), "--format", "{{json .}}"];
      const child = spawn("docker", args, { stdio: ["ignore", "pipe", "ignore"] });
      this.child = child;
      let buffer = "";
      child.stdout!.on("data", chunk => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const event = parseContainerEvent(line);
          if (event) this.queue.push(event);
        }
        this.wake();
      });
      child.on("error", () => (this.child = undefined));
      child.on("close", () => {
        this.child = undefined;
        this.wake();
      });
    } catch {
      this.child = undefined;
    }
  }

  private wake(): void {
    this.pending = true;
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  /** Resolves at the next event (at once when one came since the last wait), or after `ms`. */
  wait(ms: number): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.pending = false;
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(waiter => waiter !== done);
        resolve();
      }, ms);
      this.waiters.push(done);
    });
  }

  /** The events since the last call, oldest first. */
  drain(): ContainerEvent[] {
    return this.queue.splice(0);
  }

  close(): void {
    this.child?.kill("SIGKILL");
    this.child = undefined;
    for (const waiter of this.waiters.splice(0)) waiter();
  }
}

/** One line of `docker events --format '{{json .}}'` as a container event; undefined for anything else. */
export function parseContainerEvent(line: string): ContainerEvent | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const raw = JSON.parse(line) as { Action?: string; status?: string; timeNano?: number; time?: number; Actor?: { ID?: string; Attributes?: Record<string, string> } };
    const action = raw.Action ?? raw.status ?? "";
    const attributes = raw.Actor?.Attributes ?? {};
    if (!action || action.startsWith("exec_")) return undefined;
    const exit = attributes.exitCode;
    return {
      action,
      service: attributes["com.docker.compose.service"] ?? "",
      name: attributes.name ?? "",
      id: (raw.Actor?.ID ?? "").slice(0, 12),
      ...(exit !== undefined && exit !== "" ? { exitCode: Number(exit) } : {}),
      at: raw.timeNano ? Math.round(raw.timeNano / 1e6) : (raw.time ?? 0) * 1000,
    };
  } catch {
    return undefined;
  }
}

/** Runs a command in a running container; resolves true when it exits 0. Never rejects. */
export function execOk(container: string, command: string[], timeoutMs = 5000): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn("docker", ["exec", container, ...command], { stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}
