import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// A machine with only the Docker engine and CLI (a Railway sandbox, a bare
// Linux box) lacks the Compose and buildx plugins rlocal drives. They are
// single static binaries, so fetch the pinned release, verify its checksum
// and drop it in the user's CLI plugin directory. Docker Desktop and OrbStack
// ship both, so nothing happens there.

const PLUGINS = [
  {
    name: "compose",
    probe: ["compose", "version"],
    version: "v5.8.1",
    asset: (arch: string) => `docker-compose-linux-${arch === "arm64" ? "aarch64" : "x86_64"}`,
    base: (version: string) => `https://github.com/docker/compose/releases/download/${version}`,
    file: "docker-compose",
  },
  {
    name: "buildx",
    probe: ["buildx", "version"],
    version: "v0.39.1",
    asset: (arch: string, version: string) => `buildx-${version}.linux-${arch === "arm64" ? "arm64" : "amd64"}`,
    base: (version: string) => `https://github.com/docker/buildx/releases/download/${version}`,
    file: "docker-buildx",
  },
];

/** Names of the plugins that were installed by this call. */
export async function ensureDockerPlugins(): Promise<string[]> {
  const installed: string[] = [];
  for (const plugin of PLUGINS) {
    if (spawnSync("docker", plugin.probe, { stdio: "ignore" }).status === 0) continue;
    if (process.platform !== "linux") {
      throw new Error(`docker ${plugin.name} is not available. Install Docker Desktop or OrbStack, which include it.`);
    }
    const asset = plugin.asset(process.arch, plugin.version);
    const base = plugin.base(plugin.version);
    const [binary, checksums] = await Promise.all([
      fetch(`${base}/${asset}`).then(response => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`download ${asset}: HTTP ${response.status}`)))),
      fetch(`${base}/checksums.txt`).then(response => (response.ok ? response.text() : Promise.reject(new Error(`download ${plugin.name} checksums: HTTP ${response.status}`)))),
    ]);
    const expected = checksums.split("\n").find(line => line.trim().endsWith(asset))?.trim().split(/\s+/)[0];
    const actual = createHash("sha256").update(Buffer.from(binary)).digest("hex");
    if (!expected || expected !== actual) throw new Error(`docker ${plugin.name} ${plugin.version}: checksum mismatch for ${asset}`);
    const directory = join(homedir(), ".docker", "cli-plugins");
    mkdirSync(directory, { recursive: true });
    const target = join(directory, plugin.file);
    writeFileSync(`${target}.tmp`, Buffer.from(binary));
    chmodSync(`${target}.tmp`, 0o755);
    renameSync(`${target}.tmp`, target);
    installed.push(`${plugin.name} ${plugin.version}`);
  }
  return installed;
}
