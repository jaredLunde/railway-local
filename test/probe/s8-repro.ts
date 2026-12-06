// Reproduction of what S8 found, with no model and no T3: a no-IaC checkout linked to the fixture, the local target, the
// product server in workspace mode. up, check, one railway_edit, check again. Stops the slice and deletes its volumes.
//   RLOCAL_RAILDEV_ROOT=~/Code/monorepo node --experimental-strip-types --use-system-ca test/probe/s8-repro.ts
// A bare `node --test` runs every file under test/ as a test: this file is a live entry and must never start that way.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mintToken } from "../../src/raildev.ts";
import { REPO, fixture, git, prepareCopy, sleep } from "../loops/lib.ts";
const facts = fixture();
const INSTANCE = `s8r-${Date.now().toString(36).slice(-4)}`;
const token = await mintToken();
const copy = prepareCopy("s8-repro");
rmSync(join(copy.project, ".railway"), { recursive: true, force: true });
git(copy.project, "add", "-A"); git(copy.project, "commit", "-q", "-m", "No Railway file");
const rl = (list: string[]) => spawnSync(join(REPO, "bin", "rlocal"), list, { cwd: copy.project, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", RLOCAL_INSTANCE: INSTANCE, RLOCAL_NO_WATCH: "1", RLOCAL_RAILDEV_TOKEN: token } });
console.log("link:", rl(["link", `${facts.projectId}/${facts.environmentId}`, "--target", "raildev"]).status);
const { RLOCAL_RAILDEV_TOKEN: _t, RLOCAL_TARGET: _a, RLOCAL_SANDBOX_TARGET: _b, ...env } = process.env;
const connect = async () => { const transport = new StdioClientTransport({ command: process.execPath, args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--use-system-ca", join(REPO, "mcp", "server.ts")], cwd: copy.project, env: { ...(env as Record<string, string>), RAILWAY_MCP_WORKSPACE: "1", RLOCAL_INSTANCE: INSTANCE }, stderr: "inherit" });
const made = new Client({ name: "s8-repro", version: "1" });
await made.connect(transport); return made; };
let client = await connect();
const call = async (name: string, args: Record<string, unknown> = {}, show = 500): Promise<string> => {
  const began = Date.now();
  const result = (await client.callTool({ name, arguments: { cwd: copy.project, ...args } }, undefined, { timeout: 900_000 })) as any;
  const text = String(result.content?.[0]?.text ?? "");
  console.log(`\n=== ${new Date().toISOString().slice(11, 19)} ${name} ${JSON.stringify(args).slice(0, 200)} (${Date.now() - began} ms${result.isError ? ", ERROR" : ""})\n${text.slice(0, show)}`);
  return text;
};
const daemons = () => console.log("   daemon processes for the copy:", spawnSync("sh", ["-c", `pgrep -fl '${copy.temp}' | grep -v pgrep | cut -c1-200`], { encoding: "utf8" }).stdout.trim() || "none");
try {
  await call("railway_up", { only: ["api"], target: "local" });
  await call("railway_status", { wait_seconds: 120 }, 700);
  daemons();
  await call("railway_check", {}, 300);
  daemons();
  // The hash contract (2850922): an edit of a file that exists carries the hash railway_read printed for it.
  const hash = /hash ([0-9a-f]{16})/.exec(await call("railway_read", { path: "apps/api/src/index.ts", from: 433, to: 437 }, 200))?.[1];
  await call("railway_edit", { edits: [{ path: "apps/api/src/index.ts", hash, old: "  return json({ ok, ...checks, replica }, ok ? 200 : 503);", new: "  return json({ ok, ...checks, users: 0, replica }, ok ? 200 : 503);" }] }, 1700);
  daemons();
  await call("railway_check", {}, 300);
  if (process.argv.includes("--plan-from-another-shell")) {
    // What the S8 harness did between turns: the CLI's read-only plan, from another process, with RLOCAL_NO_WATCH=1.
    const plan = rl(["plan", "--json"]);
    console.log("\n   rlocal plan --json from another shell: exit", plan.status);
    daemons();
    await call("railway_check", {}, 300);
  }
  if (process.argv.includes("--restart-server")) {
    // What a host does between turns when it ends the agent's process: the MCP server exits and a new one starts.
    await client.close();
    await sleep(3000);
    daemons();
    client = await connect();
    await call("railway_check", {}, 300);
    await call("railway_status", { wait_seconds: 0 }, 300);
    await call("railway_check", {}, 300);
  } else if (process.argv.includes("--poll")) {
    // The harness's 90 s of polling after a turn: the CLI's plan every 3 s, then two idle minutes as between turns.
    for (let round = 0; round < 30; round += 1) { rl(["plan", "--json"]); await sleep(3000); }
    daemons();
    await call("railway_check", {}, 200);
    await sleep(60_000);
  } else
  await sleep(process.argv.includes("--plan-from-another-shell") ? 2_000 : 45_000);
  daemons();
  await call("railway_check", {}, 300);
  await call("railway_status", { wait_seconds: 0 }, 400);
} finally {
  await client.close().catch(() => {});
  const down = rl(["down", "--volumes"]);
  console.log("down:", down.status, (down.stdout + down.stderr).trim().split("\n").at(-1));
  console.log("left:", spawnSync("sh", ["-c", `docker ps -aq --filter name=${INSTANCE.toLowerCase()} | wc -l; docker volume ls -q | grep -c ${INSTANCE.toLowerCase()}`], { encoding: "utf8" }).stdout.replace(/\s+/g, " "));
  rmSync(copy.temp, { recursive: true, force: true });
}
