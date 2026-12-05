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
